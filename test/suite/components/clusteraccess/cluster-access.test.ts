import * as assert from 'assert';
import * as sinon from 'sinon';
import * as path from 'path';
import * as nativeFs from 'fs';
import * as os from 'os';
import * as vscode from 'vscode';
import { EventEmitter as NodeEventEmitter } from 'events';
import { PassThrough } from 'stream';
import type { ChildProcess } from 'child_process';
import {
    CONNECT_CLUSTER_COMMAND, ClusterAccess, RELOAD_ACTION, clusterAccess, connectToCluster, onClusterConnectionSettingChanged
} from '../../../../src/components/clusteraccess/cluster-access';
import { ActiveValueTracker } from '../../../../src/components/contextmanager/active-value-tracker';
import { recommendExtensions } from '../../../../src/components/recommender/extension-recommender';
import * as config from '../../../../src/components/config/config';
import * as kubectlUtils from '../../../../src/kubectlUtils';
import * as explorer from '../../../../src/components/clusterexplorer/explorer';
import { ResourceFolderNode } from '../../../../src/components/clusterexplorer/node.folder.resource';
import { allKinds } from '../../../../src/kuberesources';
import * as shellModule from '../../../../src/shell';
import * as telemetry from '../../../../src/telemetry';
import { invalidateClusterType, telemetrise } from '../../../../src/telemetry-helper';
import { Kubectl, create as createKubectl, createOnBinary } from '../../../../src/kubectl';
import { Host } from '../../../../src/host';
import { fs } from '../../../../src/fs';
import * as binutil from '../../../../src/binutil';
import * as installer from '../../../../src/components/installer/installer';
import { formatBin, vsKubernetesFolder } from '../../../../src/components/installer/installationlayout';
import * as processes from '../../../../src/process';
import { FileBacked } from '../../../../src/utils/filebacked';
import { KubernetesClusterSchemaHolder } from '../../../../src/yaml-support/schema-holder';
import { registerYamlSchemaSupport } from '../../../../src/yaml-support/yaml-schema';
import * as helm from '../../../../src/helm.exec';
import { apiVersion as helmApi } from '../../../../src/api/implementation/helm/versions';
import { apiVersion as kubectlApi } from '../../../../src/api/implementation/kubectl/versions';
import { PortForwardStatusBarManager } from '../../../../src/components/kubectl/port-forward-ui';

const settled = () => new Promise((resolve) => setImmediate(resolve));

suite('On-demand cluster connection', () => {
    let sandbox: sinon.SinonSandbox;
    let access: ClusterAccess;

    // Points the shared instance at a fresh one, so allowing access doesn't leak between tests.
    function useAccess(onDemand: boolean): void {
        access = new ClusterAccess(onDemand);
        sandbox.stub(clusterAccess, 'isAllowed').callsFake(() => access.isAllowed());
        sandbox.stub(clusterAccess, 'allow').callsFake(() => access.allow());
        sandbox.replace(clusterAccess, 'whenAllowed', access.whenAllowed);
    }

    setup(() => {
        sandbox = sinon.createSandbox();
    });
    teardown(() => sandbox.restore());

    suite('access', () => {
        test('is allowed from the start in automatic mode', async () => {
            const automatic = new ClusterAccess(false);
            assert.strictEqual(automatic.isAllowed(), true);
            await automatic.whenAllowed;
        });

        function settingChanged(setting = config.CLUSTER_CONNECTION_SETTING): Promise<void> {
            return onClusterConnectionSettingChanged({ affectsConfiguration: (section) => section === setting });
        }

        test('is allowed as soon as the setting changes to automatic', async () => {
            useAccess(true);
            sandbox.stub(config, 'isOnDemandClusterConnection').returns(false);

            await settingChanged('vscode-kubernetes.kubectl-path');
            assert.strictEqual(access.isAllowed(), false);
            await settingChanged();
            assert.strictEqual(access.isAllowed(), true);
        });

        test('offers a reload when the setting changes to on-demand after background work started', async () => {
            useAccess(false);
            sandbox.stub(config, 'isOnDemandClusterConnection').returns(true);
            const info = sandbox.stub(vscode.window, 'showInformationMessage') as unknown as sinon.SinonStub;
            const executeCommand = sandbox.stub(vscode.commands, 'executeCommand').resolves();

            info.resolves(undefined);
            await settingChanged();
            sinon.assert.notCalled(executeCommand);

            info.resolves(RELOAD_ACTION);
            await settingChanged();
            sinon.assert.calledOnceWithExactly(executeCommand, 'workbench.action.reloadWindow');
        });
    });

    suite('Connect to Cluster', () => {
        let request: sinon.SinonStub;
        let reportFailure: sinon.SinonStub;
        let kubectl: Kubectl;

        setup(() => {
            useAccess(true);
            request = sandbox.stub();
            reportFailure = sandbox.stub().returns(new Promise(() => undefined));
            kubectl = { invokeCommandArgsWithFeedback: request, reportFailure } as unknown as Kubectl;
        });

        test('sends one request and allows background work only after it succeeds', async () => {
            let respond!: (result: object) => void;
            request.returns(new Promise((resolve) => { respond = resolve; }));

            const attempts = Promise.all([connectToCluster(kubectl), connectToCluster(kubectl)]);
            assert.strictEqual(access.isAllowed(), false);
            respond({ resultKind: 'exec-succeeded', stdout: '' });
            await attempts;

            sinon.assert.calledOnceWithExactly(request, ['version'], sinon.match.string);
            assert.strictEqual(access.isAllowed(), true);
        });

        test('reports a failed sign-in, stays disconnected and can be retried before the error is dismissed', async () => {
            request.onFirstCall().resolves({ resultKind: 'exec-errored', code: 1, stderr: 'sign-in cancelled' });
            request.onSecondCall().resolves({ resultKind: 'exec-succeeded', stdout: '' });

            await connectToCluster(kubectl);
            sinon.assert.calledOnce(reportFailure);
            assert.strictEqual(access.isAllowed(), false);

            await connectToCluster(kubectl);
            assert.strictEqual(access.isAllowed(), true);
        });
    });

    test('blocks the kubectl and Helm APIs until connected', async () => {
        useAccess(true);
        const client = { legacyInvokeAsync: sandbox.stub(), legacySpawnAsChild: sandbox.stub() };
        const exec = sandbox.stub(helm, 'helmExecAsync').resolves(undefined);
        const k = kubectlApi(client as unknown as Kubectl, {} as PortForwardStatusBarManager, 'v1');
        const h = helmApi('v1');
        assert.ok(k.available && h.available);

        for (const expectedCalls of [0, 1]) {
            await k.api.invokeCommand('get pods');
            await k.api.portForward('pod', 'default', 8080, 80);
            await h.api.invokeCommand('list');
            for (const call of [client.legacyInvokeAsync, client.legacySpawnAsChild, exec]) {
                assert.strictEqual(call.callCount, expectedCalls);
            }
            access.allow();
        }
    });

    test('shows Connect to cluster and local contexts without querying resources until connected', async () => {
        useAccess(true);
        const events = new vscode.EventEmitter<any>();
        sandbox.stub(vscode.window, 'createTreeView').returns({
            onDidCollapseElement: events.event, onDidExpandElement: events.event, dispose: () => undefined,
        } as unknown as vscode.TreeView<unknown>);
        sandbox.stub(kubectlUtils, 'getContexts').resolves([
            { contextName: 'dev', clusterName: 'dev', userName: 'dev', active: true, provider: '' },
        ]);
        const host = { onDidChangeConfiguration: () => ({ dispose: () => undefined }) } as unknown as Host;
        const tree = explorer.create({} as Kubectl, host);
        const folder = ResourceFolderNode.create(allKinds.pod);
        const read = sandbox.stub(folder, 'getChildren').resolves([]);
        const contributed = sandbox.stub().resolves([]);
        const customize = sandbox.stub().returns(true);
        sandbox.stub(tree, 'queueRefresh');
        tree.registerExtender({ contributesChildren: (parent) => parent === folder, getChildren: contributed });
        tree.registerUICustomiser({ customize });
        const refresh = sandbox.spy();
        tree.onDidChangeTreeData(refresh);
        const view = tree.initialize();

        const roots = await tree.getChildren();
        assert.deepStrictEqual(roots?.map((node) => node.nodeType), ['error', 'context']);
        assert.strictEqual((await tree.getTreeItem(roots![0])).command?.command, CONNECT_CLUSTER_COMMAND);
        await tree.getTreeItem(roots![1]);
        const restored = await tree.getChildren(folder);
        assert.strictEqual((await tree.getTreeItem(restored![0])).command?.command, CONNECT_CLUSTER_COMMAND);
        for (const call of [read, contributed, customize, refresh]) {
            sinon.assert.notCalled(call);
        }

        access.allow();
        await settled();
        sinon.assert.calledOnce(refresh);
        assert.deepStrictEqual((await tree.getChildren())?.map((node) => node.nodeType), ['context']);
        await tree.getChildren(folder);
        sinon.assert.calledOnce(read);
        sinon.assert.calledOnce(contributed);
        view.dispose();
    });

    test('serves the built-in YAML schema until connected, then fetches the cluster schema once', async () => {
        useAccess(true);
        const schemaHolder = (source: string) => ({ lookup: () => ({ source }) }) as unknown as KubernetesClusterSchemaHolder;
        sandbox.stub(KubernetesClusterSchemaHolder, 'fallback').returns(schemaHolder('built-in'));
        const fetch = sandbox.stub(KubernetesClusterSchemaHolder, 'fromActiveCluster').resolves(schemaHolder('cluster'));
        const registerContributor = sandbox.stub();
        sandbox.stub(vscode.extensions, 'getExtension').returns({
            activate: async () => ({ registerContributor }), packageJSON: { version: '1.0.0' },
        } as unknown as vscode.Extension<unknown>);
        const contextChanged = new vscode.EventEmitter<string | null>();
        let context = 'dev';
        const tracker = { activeChanged: contextChanged.event, active: () => context } as unknown as ActiveValueTracker<string | null>;

        await registerYamlSchemaSupport(tracker, {} as Kubectl);
        const servedSchema = () => JSON.parse(registerContributor.firstCall.args[2]('kubernetes://schema/v1%40Pod')).source;
        context = 'prod';
        contextChanged.fire(context);
        assert.strictEqual(servedSchema(), 'built-in');
        sinon.assert.notCalled(fetch);

        access.allow();
        await settled();
        assert.strictEqual(servedSchema(), 'cluster');
        sinon.assert.calledOnce(fetch);
    });

    test('checks for recommended extensions once connected', async () => {
        useAccess(true);
        sandbox.stub(config, 'ignoreK8sRecommendations').returns(false);
        const invokeCommand = sandbox.stub().resolves({ resultKind: 'exec-succeeded', stdout: 'v1\n' });
        const context = { extensionPath: path.resolve(__dirname, '../../../../..') } as unknown as vscode.ExtensionContext;

        const recommendation = recommendExtensions({ invokeCommand } as unknown as Kubectl, context);
        await settled();
        sinon.assert.notCalled(invokeCommand);

        access.allow();
        await recommendation;
        sinon.assert.calledOnceWithExactly(invokeCommand, 'api-versions');
    });

    test('reports telemetry as indeterminate without contacting the cluster until connected', async () => {
        useAccess(true);
        const telemetryExports = telemetry as unknown as { reporter: unknown };
        const originalReporter = telemetryExports.reporter;
        const sendTelemetryEvent = sandbox.stub();
        telemetryExports.reporter = { sendTelemetryEvent };
        const invokeCommandArgs = sandbox.stub().resolves({ resultKind: 'exec-errored', stderr: '' });
        const kubectl = { invokeCommandArgs } as unknown as Kubectl;
        try {
            invalidateClusterType('on-demand-test', kubectl);
            assert.strictEqual(telemetrise('extension.vsKubernetesGet', kubectl, () => 'result')('arg'), 'result');
            await settled();

            sinon.assert.notCalled(invokeCommandArgs);
            sinon.assert.calledOnceWithExactly(sendTelemetryEvent, 'command', {
                command: 'extension.vsKubernetesGet', clusterType: 'indeterminate', nonDeterminationReason: sinon.match.string
            });

            access.allow();
            invalidateClusterType('on-demand-test', kubectl);
            await settled();
            sinon.assert.calledWithExactly(invokeCommandArgs, ['cluster-info']);
        } finally {
            telemetryExports.reporter = originalReporter;
        }
    });

    suite('inferred kubectl version', () => {
        const shellExec = sinon.stub();
        const shell = { ...shellModule.shell, exec: shellExec, execStreaming: shellExec, home: () => '/home/user', isWindows: () => false, isUnix: () => true, platform: () => shellModule.Platform.Linux, execOpts: () => ({ env: { SystemRoot: 'C:\\Windows' } }) };
        const cacheDir = path.join(vsKubernetesFolder(shell), 'tools', 'kubectl', 'autoversion');
        const binary = (version: string) => path.join(cacheDir, version, formatBin('kubectl', shell.platform())!);
        let configuredPath: sinon.SinonStub;
        let pathLookup: sinon.SinonStub;
        let downloaded: sinon.SinonStub;
        let execute: sinon.SinonStub;
        let kubectl: Kubectl;

        async function commandRun(): Promise<readonly string[]> {
            await kubectl.invokeCommandArgs(['get', 'pods']);
            const { executable, args } = execute.lastCall.args[0];
            return [executable, ...args];
        }

        setup(() => {
            shellExec.reset();
            sandbox.stub(config, 'getUseWsl').returns(false);
            sandbox.stub(config, 'getEnableSnapFlag').returns(false);
            configuredPath = sandbox.stub(config, 'getToolPath').returns(undefined);
            pathLookup = sandbox.stub(binutil, 'findBinaryPath').resolves(undefined);
            sandbox.stub(fs, 'existsAsync').resolves(true);
            downloaded = sandbox.stub(fs, 'dirSync').withArgs(cacheDir).returns([]);
            execute = sandbox.stub(processes, 'executeCommand').resolves({ code: 0, stdout: '', stderr: '' });
            const host = { longRunning: (_options: unknown, action: () => Promise<unknown>) => action() } as unknown as Host;
            kubectl = createKubectl(config.KubectlVersioning.Infer, host, fs, shell);
        });
        teardown(() => kubectl.dispose());

        test('uses the configured, PATH or downloaded kubectl without asking the server until connected', async () => {
            useAccess(true);
            sandbox.stub(fs, 'statSync').returns({ isDirectory: () => true } as any);
            sandbox.stub(fs, 'existsSync').callThrough().withArgs(binary('v1.32.0')).returns(true);

            downloaded.returns(['v1.32.0']);
            assert.deepStrictEqual(await commandRun(), [binary('v1.32.0'), 'get', 'pods']);
            pathLookup.resolves('/path/kubectl');
            assert.deepStrictEqual(await commandRun(), ['/path/kubectl', 'get', 'pods']);
            configuredPath.returns('/configured/kubectl');
            assert.deepStrictEqual(await commandRun(), ['/configured/kubectl', 'get', 'pods']);

            sinon.assert.notCalled(shellExec);
        });

        test('does not run shell syntax from the PATH directory of a local kubectl', async function () {
            if (process.platform === 'win32') {
                this.skip();
            }
            useAccess(true);
            const cwd = nativeFs.mkdtempSync(path.join(os.tmpdir(), 'kubectl-quoting-'));
            const local = path.join(cwd, 'a b;$(touch ran)`touch ran`"&', 'kubectl');
            nativeFs.mkdirSync(path.dirname(local));
            nativeFs.writeFileSync(local, '#!/bin/sh\necho "$@"\n', { mode: 0o755 });
            pathLookup.resolves(local);
            shellExec.callsFake((command: string) => shellModule.shell.execCore(command, { cwd, async: true }));
            try {
                const result = await kubectl.invokeCommand('get pods');
                assert.strictEqual(result.resultKind === 'exec-succeeded' && result.stdout.trim(), 'get pods');
                assert.strictEqual((await kubectl.legacyInvokeAsync('get nodes'))?.stdout.trim(), 'get nodes');
                assert.deepStrictEqual(nativeFs.readdirSync(cwd), [path.basename(path.dirname(local))]);
            } finally {
                nativeFs.rmSync(cwd, { recursive: true, force: true });
            }
        });

        test('installs kubectl for a command run before connecting when there is no local copy', async () => {
            useAccess(true);
            sandbox.stub(installer, 'installKubectl').callsFake(async () => {
                configuredPath.returns('/installed/kubectl');
                return { succeeded: true, result: null };
            });

            assert.deepStrictEqual(await commandRun(), ['/installed/kubectl', 'get', 'pods']);
        });

        test('uses a WSL kubectl until connected', async () => {
            useAccess(true);
            (config.getUseWsl as sinon.SinonStub).returns(true);
            pathLookup.resolves('/usr/bin/kubectl');

            assert.deepStrictEqual(await commandRun(), ['C:\\Windows\\System32\\wsl.exe', '--exec', '/usr/bin/kubectl', 'get', 'pods']);
        });

        test('matches the server version once connected, and keeps the local kubectl if that fails', async () => {
            useAccess(false);
            pathLookup.resolves('/path/kubectl');
            sandbox.stub(kubectlUtils, 'getCurrentContext').resolves({
                contextName: 'dev', clusterName: 'dev', userName: 'dev', active: true, provider: '',
            });
            sandbox.stub(FileBacked.prototype, 'get').callsFake(async () => ({ derivedFromKubeconfig: undefined, versions: {} }));
            sandbox.stub(FileBacked.prototype, 'update').resolves();
            shellExec.resolves({ code: 1, stdout: '', stderr: 'unreachable' });
            assert.deepStrictEqual(await commandRun(), ['/path/kubectl', 'get', 'pods']);
            shellExec.resolves({ code: 0, stdout: '{"serverVersion":{"gitVersion":"v1.33.0"}}', stderr: '' });
            assert.deepStrictEqual(await commandRun(), [binary('v1.33.0'), 'get', 'pods']);
            sinon.assert.alwaysCalledWith(shellExec, 'kubectl version -o json');
        });
    });

    test('does not follow a failed command with a version check until connected', async () => {
        useAccess(true);
        const client = createOnBinary({ showErrorMessage: async () => undefined } as unknown as Host, fs, shellModule.shell, '/kubectl');
        const readJSON = sandbox.stub(client, 'readJSON');
        try {
            await client.reportFailure({
                resultKind: 'exec-errored',
                execProgram: { binBaseName: 'kubectl', configKeyName: 'kubectl', displayName: 'Kubectl', offersInstall: true },
                code: 1,
                stderr: 'sign-in cancelled',
                command: 'kubectl get pods',
            }, {});
            sinon.assert.notCalled(readJSON);
        } finally {
            client.dispose();
        }
    });

    suite('authentication warning', () => {
        let warning: sinon.SinonStub;
        let setOnDemand: sinon.SinonStub;
        let clock: sinon.SinonFakeTimers;

        async function promptForSignIn(): Promise<void> {
            const child = Object.assign(new NodeEventEmitter(), { stderr: new PassThrough() });
            shellModule.monitorForAuthPrompt(child as unknown as ChildProcess);
            child.stderr.write('To sign in, use a web browser to open https://microsoft.com/devicelogin\n');
            await settled();
        }

        setup(() => {
            clock = sandbox.useFakeTimers({ toFake: ['setTimeout'] });
            warning = sandbox.stub(vscode.window, 'showWarningMessage') as unknown as sinon.SinonStub;
            setOnDemand = sandbox.stub(config, 'setOnDemandClusterConnection').resolves();
        });
        teardown(() => clock.tick(1000));

        test('offers to switch to on-demand and applies it only when chosen', async () => {
            sandbox.stub(config, 'isOnDemandClusterConnection').returns(false);

            warning.resolves(undefined);
            await promptForSignIn();
            sinon.assert.calledOnceWithExactly(warning, sinon.match.string, shellModule.CONNECT_ON_DEMAND_ACTION);
            sinon.assert.notCalled(setOnDemand);
            clock.tick(1000);

            warning.resolves(shellModule.CONNECT_ON_DEMAND_ACTION);
            await promptForSignIn();
            sinon.assert.calledOnce(setOnDemand);
        });

        test('does not offer the switch when already on-demand', async () => {
            sandbox.stub(config, 'isOnDemandClusterConnection').returns(true);
            warning.resolves(undefined);

            await promptForSignIn();

            sinon.assert.calledOnceWithExactly(warning, sinon.match.string);
        });
    });
});
