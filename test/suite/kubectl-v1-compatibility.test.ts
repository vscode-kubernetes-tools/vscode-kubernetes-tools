import * as assert from 'assert';
import * as sinon from 'sinon';
import * as vscode from 'vscode';
import { EventEmitter } from 'events';
import { PassThrough } from 'stream';
import { impl } from '../../src/api/implementation/kubectl/v1';
import { KubectlV1 } from '../../src/api/contract/kubectl/v1';
import type { Kubectl } from '../../src/kubectl';
import { PortForwardStatusBarManager } from '../../src/components/kubectl/port-forward-ui';
import { monitorForAuthPrompt } from '../../src/shell';
import type { ChildProcess } from '../../src/process';
import { kubeChannel } from '../../src/kubeChannel';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { spawnCommand, terminateProcessTree } from '../../src/process';
import { create, createOnBinary } from '../../src/kubectl';
import * as config from '../../src/components/config/config';
import * as autoversion from '../../src/components/kubectl/autoversion';
import * as processes from '../../src/process';
import type { FS } from '../../src/fs';
import type { Host } from '../../src/host';
import { Platform, Shell } from '../../src/shell';
import { fs as extensionFs } from '../../src/fs';
import * as downloads from '../../src/components/download/download';
import * as installer from '../../src/components/installer/installer';
import { shell as realShell } from '../../src/shell';
import * as wsl from '../../src/wsl';

suite('Kubectl v1 compatibility', () => {
    let sandbox: sinon.SinonSandbox;
    let cancellation: vscode.CancellationTokenSource;

    setup(() => {
        sandbox = sinon.createSandbox();
        sandbox.stub(vscode.window, 'showErrorMessage').resolves(undefined);
        cancellation = new vscode.CancellationTokenSource();
        sandbox.stub(vscode.window, 'withProgress').callsFake(async (_options, task) => task({ report: () => {} }, cancellation.token));
    });

    teardown(() => { cancellation.dispose(); sandbox.restore(); });

    test('preserves the missing-binary failure sentinel', async () => {
        const api = impl({ resolveLegacyCommand: sinon.stub().resolves(undefined) } as unknown as Kubectl, {} as PortForwardStatusBarManager);
        assert.deepStrictEqual(await api.invokeCommand('version'), { code: -1, stdout: '', stderr: '' });
    });

    test('preserves the public command-string contract through the isolated adapter', async () => {
        const command = `-p 1+1 | ${JSON.stringify(process.execPath)} -e "process.stdin.pipe(process.stdout)"`;
        const resolveLegacyCommand = sinon.stub().resolves({ prefix: [process.execPath], env: { ...process.env, ELECTRON_RUN_AS_NODE: '1' } });
        const kubectl = { resolveLegacyCommand } as unknown as Kubectl;
        const api = impl(kubectl, {} as PortForwardStatusBarManager);

        const result = await api.invokeCommand(command);

        sinon.assert.calledOnce(resolveLegacyCommand);
        assert.strictEqual(result?.code, 0);
        assert.strictEqual(result?.stdout.trim(), '2');
        assert.strictEqual(result?.stderr, '');
    });

    test('returns immediately after reporting invoke failures', async () => {
        const reportError = new Promise<string | undefined>(() => {});
        (vscode.window.showErrorMessage as sinon.SinonStub).returns(reportError);
        const api = impl({
            resolveLegacyCommand: sinon.stub().resolves({ prefix: [], env: process.env }),
        } as unknown as Kubectl, {} as PortForwardStatusBarManager);

        const result = await Promise.race([
            api.invokeCommand('version'),
            new Promise<'pending'>((resolve) => setImmediate(() => resolve('pending'))),
        ]);

        assert.strictEqual(result, undefined);
        sinon.assert.calledOnce(vscode.window.showErrorMessage as sinon.SinonStub);
    });

    test('rejects hostile port-forward values before process launch', async () => {
        const spawnCommandArgs = sinon.stub();
        const api = impl({ spawnCommandArgs } as unknown as Kubectl, {} as PortForwardStatusBarManager);

        for (const [pod, namespace, local, remote] of [
            ['pod;$(marker)', 'default', 9000, 80],
            ['pod', 'bad namespace', 9000, 80],
            ['pod', 'default', -1, 80],
            ['pod', 'default', 9000, 0],
            ['pod', 'default', 9000, 65536],
            ['pod/api/extra', 'default', 9000, 80],
            ['--pod/api', 'default', 9000, 80],
            ['svc/api;marker', 'default', 9000, 80],
            ['svc/', 'default', 9000, 80],
        ] as const) {
            assert.strictEqual(await (api as KubectlV1).portForward(pod, namespace, local, remote), undefined);
        }

        sinon.assert.notCalled(spawnCommandArgs);
    });

    for (const target of ['pod/api-0', 'svc/api', 'deployment/api']) {
        test(`preserves the v1 resource target ${target} as one argument`, async () => {
            const child = childProcess();
            const spawnCommandArgs = sandbox.stub().resolves({ resultKind: 'exec-child-process-started', childProcess: child });
            const result = impl({ spawnCommandArgs } as unknown as Kubectl, {} as PortForwardStatusBarManager).portForward(target, 'default', 8080, 80);
            child.stdout.write('Forwarding from 127.0.0.1:8080 -> 80\n');
            assert.ok(await result);
            assert.deepStrictEqual(spawnCommandArgs.firstCall.args[0], ['port-forward', target, '8080:80', '--namespace', 'default']);
        });
    }

    test('reports startup failures without waiting for notification dismissal', async () => {
        const failure = {
            resultKind: 'exec-failed' as const,
            execProgram: { binBaseName: 'kubectl', configKeyName: 'kubectl', displayName: 'Kubectl', offersInstall: true },
            command: 'port-forward',
            error: 'spawn failed',
        };
        const reportError = new Promise<void>(() => {});
        const reportFailure = sinon.stub().returns(reportError);
        const api = impl({
            spawnCommandArgs: sinon.stub().resolves(failure),
            reportFailure,
        } as unknown as Kubectl, {} as PortForwardStatusBarManager);

        const result = await Promise.race([
            api.portForward('api-0', 'default', 9000, 80),
            new Promise<'pending'>((resolve) => setImmediate(() => resolve('pending'))),
        ]);

        assert.strictEqual(result, undefined);
        sinon.assert.calledOnceWithExactly(reportFailure, failure, { whatFailed: 'Failed to start port forwarding' });
    });

    for (const type of ['svc', 'service', 'services']) {
        test(`accepts a mapped targetPort for ${type} while enforcing loopback and local port`, async () => {
            const child = childProcess();
            const api = impl({ spawnCommandArgs: sandbox.stub().resolves({ resultKind: 'exec-child-process-started', childProcess: child }) } as unknown as Kubectl, {} as PortForwardStatusBarManager);
            let ready = false;
            const pending = api.portForward(`${type}/api`, 'default', 9000, 80).then((value) => { ready = true; return value; });
            child.stdout.write('Forwarding from 0.0.0.0:9000 -> 8080\nForwarding from 127.0.0.1:9001 -> 8080\nForwarding from 127.0.0.1:9000 -> 0\n');
            await new Promise<void>((resolve) => setImmediate(resolve));
            assert.strictEqual(ready, false);
            child.stdout.write('Forwarding from [::1]:9000 -> 8080\n');
            assert.ok(await pending);
            sinon.assert.notCalled(child.kill);
        });
    }

    test('passes valid port-forward values as exact arguments', async () => {
        const child = childProcess();
        const spawnCommandArgs = sinon.stub().resolves({ resultKind: 'exec-child-process-started', childProcess: child });
        const api = impl({ spawnCommandArgs } as unknown as Kubectl, {} as PortForwardStatusBarManager);
        const result = api.portForward('api-0', 'team-a', 9000, 80);
        child.stdout.write('Forwarding from 127.0.');
        child.stdout.write('0.1:9000 -> 80\n');

        assert.ok(await result);
        sinon.assert.calledOnceWithExactly(spawnCommandArgs, ['port-forward', 'api-0', '9000:80', '--namespace', 'team-a'], undefined, true, sinon.match.has('aborted', false));
    });

    test('recognizes readiness before truncating a large output chunk', async () => {
        const clock = sandbox.useFakeTimers({ shouldClearNativeTimers: true });
        const child = childProcess();
        const spawnCommandArgs = sinon.stub().resolves({ resultKind: 'exec-child-process-started', childProcess: child });
        const api = impl({ spawnCommandArgs } as unknown as Kubectl, {} as PortForwardStatusBarManager);
        const result = api.portForward('api-0', 'team-a', 9000, 80);
        child.stdout.write('Forwarding from 127.0.0.1:9000 -> 80\n' + 'x'.repeat(8192));
        await clock.tickAsync(15001);

        assert.ok(await result);
        sinon.assert.notCalled(child.kill);
    });

    test('recognizes IPv6-only readiness split across chunks without timing out', async () => {
        const clock = sandbox.useFakeTimers({ shouldClearNativeTimers: true });
        const child = childProcess();
        const spawnCommandArgs = sinon.stub().resolves({ resultKind: 'exec-child-process-started', childProcess: child });
        const api = impl({ spawnCommandArgs } as unknown as Kubectl, {} as PortForwardStatusBarManager);
        const result = api.portForward('api-0', 'default', 9000, 80);
        child.stdout.write('Forwarding from [::');
        child.stdout.write('1]:9000 -> 80\n');

        await clock.tickAsync(15001);

        const forwarding = await result;
        assert.ok(forwarding);
        sinon.assert.notCalled(child.kill);
        assert.strictEqual(child.stdout.listenerCount('data'), 0);
        forwarding.dispose();
        sinon.assert.calledOnce(child.kill);
    });

    test('preserves an empty namespace as omitted', async () => {
        const child = childProcess();
        const spawnCommandArgs = sinon.stub().resolves({ resultKind: 'exec-child-process-started', childProcess: child });
        const api = impl({ spawnCommandArgs } as unknown as Kubectl, {} as PortForwardStatusBarManager);
        const result = api.portForward('api-0', '', 9000, 80);
        child.stdout.write('Forwarding from 127.0.0.1:9000 -> 80\n');

        assert.ok(await result);
        sinon.assert.calledOnceWithExactly(spawnCommandArgs, ['port-forward', 'api-0', '9000:80'], undefined, true, sinon.match.has('aborted', false));
    });

    test('preserves local port zero for automatic allocation', async () => {
        const child = childProcess();
        const spawnCommandArgs = sinon.stub().resolves({ resultKind: 'exec-child-process-started', childProcess: child });
        const api = impl({ spawnCommandArgs } as unknown as Kubectl, {} as PortForwardStatusBarManager);
        const result = api.portForward('api-0', 'default', 0, 80);
        child.stdout.write('Forwarding from 127.0.0.1:49152 -> 80\n');

        assert.ok(await result);
        sinon.assert.calledOnceWithExactly(spawnCommandArgs, ['port-forward', 'api-0', '0:80', '--namespace', 'default'], undefined, true, sinon.match.has('aborted', false));
    });

    test('allows silent browser authentication to finish after the old startup deadline', async () => {
        const clock = sandbox.useFakeTimers({ shouldClearNativeTimers: true });
        const child = childProcess();
        const spawnCommandArgs = sinon.stub().resolves({ resultKind: 'exec-child-process-started', childProcess: child });
        const api = impl({ spawnCommandArgs } as unknown as Kubectl, {} as PortForwardStatusBarManager);
        const result = api.portForward('api-0', 'default', 9000, 80);

        await clock.tickAsync(60000);
        sinon.assert.notCalled(child.kill);
        child.stdout.write('Forwarding from [::1]:9000 -> 80\n');
        const forwarding = await result;
        assert.ok(forwarding);
        forwarding.dispose();
    });

    test('terminates a port-forward process that never becomes ready', async () => {
        const clock = sandbox.useFakeTimers({ shouldClearNativeTimers: true });
        const child = childProcess();
        child.kill.callsFake(() => { child.emit('close', null); return true; });
        const spawnCommandArgs = sinon.stub().resolves({ resultKind: 'exec-child-process-started', childProcess: child });
        const api = impl({ spawnCommandArgs } as unknown as Kubectl, {} as PortForwardStatusBarManager);
        const result = api.portForward('api-0', 'team-a', 9000, 80);

        await clock.tickAsync(15 * 60 * 1000 - 1);
        sinon.assert.notCalled(child.kill);
        await clock.tickAsync(1);

        assert.strictEqual(await result, undefined);
        sinon.assert.calledOnce(child.kill);
    });

    for (const url of ['http://localhost:8000', 'https://login.example.com/authorize']) {
        test(`allows bounded authentication grace for ${url}`, async () => {
            const clock = sandbox.useFakeTimers({ shouldClearNativeTimers: true });
            sandbox.stub(vscode.window, 'showWarningMessage').resolves(undefined);
            sandbox.stub(kubeChannel, 'showOutput');
            const child = childProcess();
            child.kill.callsFake(() => { child.emit('close', null); return true; });
            const spawnCommandArgs = sinon.stub().callsFake(async (_args, onAuthPrompt?: () => void) => {
                monitorForAuthPrompt(child as unknown as ChildProcess, onAuthPrompt);
                return { resultKind: 'exec-child-process-started', childProcess: child };
            });
            const api = impl({ spawnCommandArgs } as unknown as Kubectl, {} as PortForwardStatusBarManager);
            const result = api.portForward('api-0', 'default', 9000, 80);
            await clock.tickAsync(10000);
            child.stderr.write('Please visit the following URL in your browser: ');
            child.stderr.write(`${url}\n`);
            await clock.tickAsync(5001);
            sinon.assert.notCalled(child.kill);
            // Repeated prompts must not reset the bounded authentication deadline.
            child.stderr.write(`Please visit the following URL in your browser: ${url}\n`);
            await clock.tickAsync(15 * 60 * 1000 - 15001);
            assert.strictEqual(await result, undefined);
            sinon.assert.calledOnce(child.kill);
        });
    }

    test('cancels a silent authentication wait and removes readiness listeners', async () => {
        const clock = sandbox.useFakeTimers({ shouldClearNativeTimers: true });
        const child = childProcess();
        child.kill.callsFake(() => { child.emit('close', null); return true; });
        const api = impl({ spawnCommandArgs: sinon.stub().resolves({ resultKind: 'exec-child-process-started', childProcess: child }) } as unknown as Kubectl, {} as PortForwardStatusBarManager);
        const result = api.portForward('api-0', 'default', 9000, 80);
        await clock.tickAsync(30000);
        cancellation.cancel();
        assert.strictEqual(await result, undefined);
        sinon.assert.calledOnce(child.kill);
        assert.strictEqual(child.stdout.listenerCount('data'), 0);
        assert.strictEqual(child.listenerCount('close'), 0);
        assert.strictEqual(child.listenerCount('error'), 0);
        await clock.tickAsync(15 * 60 * 1000);
        sinon.assert.calledOnce(child.kill);
    });

    test('cancels a pending inferred-version probe without launching port-forward', async () => {
        sandbox.stub(config, 'getUseWsl').returns(false);
        let probeSignal: AbortSignal | undefined;
        sandbox.stub(autoversion, 'ensureSuitableKubectl').callsFake(async (_kubectl, _shell, _host, signal) => {
            probeSignal = signal;
            await new Promise<void>((resolve) => signal?.addEventListener('abort', () => resolve(), { once: true }));
            throw new Error('Command cancelled.');
        });
        const spawn = sandbox.stub(processes, 'spawnCommand');
        const kubectl = create(config.KubectlVersioning.Infer, {} as Host, {} as FS, fakeShell(false));
        const reportFailure = sandbox.spy(kubectl, 'reportFailure');
        const api = impl(kubectl, {} as PortForwardStatusBarManager);
        try {
            const result = api.portForward('api-0', 'default', 9000, 80);
            await new Promise<void>((resolve) => setImmediate(resolve));
            assert.ok(probeSignal);
            assert.strictEqual(probeSignal.aborted, false);

            cancellation.cancel();

            assert.strictEqual(await result, undefined);
            assert.strictEqual(probeSignal.aborted, true);
            sinon.assert.notCalled(spawn);
            sinon.assert.notCalled(reportFailure);
        } finally {
            kubectl.dispose();
        }
    });

    for (const timeout of [false, true]) {
        test(`${timeout ? 'deadline' : 'Cancel'} aborts default WSL kubeconfig lookup during real command setup`, async () => {
            const clock = sandbox.useFakeTimers({ shouldClearNativeTimers: true });
            sandbox.stub(config, 'getUseWsl').returns(true);
            sandbox.stub(config, 'getActiveKubeconfig').returns(undefined);
            sandbox.stub(config, 'getToolPath').returns('/usr/bin/kubectl');
            const synchronous = sandbox.stub(wsl, 'execWslSync').throws(new Error('Startup must not invoke synchronous WSL'));
            let probeSignal: AbortSignal | undefined;
            const probe = sandbox.stub(wsl, 'execWsl').callsFake(async (args, signal) => {
                assert.deepStrictEqual(args, ['sh', '-c', 'printf "%s" "${KUBECONFIG:-$HOME/.kube/config}"']);
                probeSignal = signal;
                return new Promise((_resolve, reject) => signal!.addEventListener('abort', () => reject(new Error('Command cancelled.')), { once: true }));
            });
            const spawn = sandbox.stub(processes, 'spawnCommand');
            const kubectl = create(config.KubectlVersioning.UserProvided, {} as Host, {} as FS, realShell);
            const report = sandbox.stub(kubectl, 'reportFailure').resolves();
            try {
                const pending = impl(kubectl, {} as PortForwardStatusBarManager).portForward('api', 'default', 9000, 80);
                await clock.tickAsync(0);
                assert.ok(probeSignal && !probeSignal.aborted);
                if (timeout) { await clock.tickAsync(15 * 60 * 1000); }
                else { cancellation.cancel(); }
                assert.strictEqual(await pending, undefined);
                assert.strictEqual(probeSignal.aborted, true);
                sinon.assert.calledOnce(probe);
                sinon.assert.notCalled(synchronous);
                sinon.assert.notCalled(spawn);
                sinon.assert.notCalled(report);
            } finally { kubectl.dispose(); }
        });
    }

    test('starts the fixed startup deadline before executable resolution', async () => {
        const clock = sandbox.useFakeTimers({ shouldClearNativeTimers: true });
        let startupSignal: AbortSignal | undefined;
        const failure = {
            resultKind: 'exec-failed' as const,
            execProgram: { binBaseName: 'kubectl', configKeyName: 'kubectl', displayName: 'Kubectl', offersInstall: true },
            command: 'port-forward',
            error: 'Command cancelled.',
        };
        const spawnCommandArgs = sandbox.stub().callsFake(async (_args, _onAuthPrompt, _owned, signal?: AbortSignal) => {
            startupSignal = signal;
            await new Promise<void>((resolve) => signal?.addEventListener('abort', () => resolve(), { once: true }));
            return failure;
        });
        const reportFailure = sandbox.stub();
        const api = impl({ spawnCommandArgs, reportFailure } as unknown as Kubectl, {} as PortForwardStatusBarManager);
        const result = api.portForward('api-0', 'default', 9000, 80);

        await clock.tickAsync(15 * 60 * 1000 - 1);
        assert.strictEqual(startupSignal?.aborted, false);
        await clock.tickAsync(1);

        assert.strictEqual(startupSignal?.aborted, true);
        assert.strictEqual(await result, undefined);
        sinon.assert.notCalled(reportFailure);
    });

    test('cancels inferred-version WSL HOME resolution without synchronous startup probes', async () => {
        sandbox.stub(config, 'getUseWsl').returns(true);
        sandbox.stub(config, 'getActiveKubeconfig').returns(undefined);
        sandbox.stub(config, 'getToolPath').returns('/usr/bin/kubectl');
        const sync = sandbox.stub(wsl, 'execWslSync').throws(new Error('unexpected synchronous WSL'));
        let probeSignal: AbortSignal | undefined;
        let began!: () => void;
        const started = new Promise<void>((resolve) => { began = resolve; });
        sandbox.stub(wsl, 'execWsl').callsFake(async (args, signal) => {
            assert.deepStrictEqual(args, ['printenv', 'HOME']);
            probeSignal = signal;
            began();
            return new Promise((_resolve, reject) => signal!.addEventListener('abort', () => reject(new Error('Command cancelled.')), { once: true }));
        });
        const spawn = sandbox.stub(processes, 'spawnCommand');
        const kubectl = create(config.KubectlVersioning.Infer, {} as Host, {} as FS, realShell);
        const report = sandbox.stub(kubectl, 'reportFailure').resolves();
        try {
            const pending = impl(kubectl, {} as PortForwardStatusBarManager).portForward('api', 'default', 9000, 80);
            await started;
            cancellation.cancel();
            assert.strictEqual(await pending, undefined);
            assert.strictEqual(probeSignal?.aborted, true);
            sinon.assert.notCalled(sync);
            sinon.assert.notCalled(spawn);
            sinon.assert.notCalled(report);
        } finally { kubectl.dispose(); }
    });

    test('does not launch a forward when cancelled resolution later succeeds', async () => {
        sandbox.stub(config, 'getUseWsl').returns(false);
        let resolvePath!: (value: string) => void;
        sandbox.stub(autoversion, 'ensureSuitableKubectl').returns(new Promise<string>((resolve) => { resolvePath = resolve; }));
        const spawn = sandbox.stub(processes, 'spawnCommand');
        const kubectl = create(config.KubectlVersioning.Infer, {} as Host, {} as FS, fakeShell(false));
        const reportFailure = sandbox.stub(kubectl, 'reportFailure').resolves();
        try {
            const result = impl(kubectl, {} as PortForwardStatusBarManager).portForward('api-0', 'default', 9000, 80);
            await new Promise<void>((resolve) => setImmediate(resolve));
            cancellation.cancel();
            resolvePath('/selected/kubectl');
            assert.strictEqual(await result, undefined);
            sinon.assert.notCalled(spawn);
            sinon.assert.notCalled(reportFailure);
        } finally {
            kubectl.dispose();
        }
    });

    test('passes cancellation to the uncached server-version probe', async () => {
        sandbox.stub(config, 'getUseWsl').returns(false);
        sandbox.stub(config, 'getActiveKubeconfig').returns('/missing/cancellation-test-kubeconfig');
        sandbox.stub(extensionFs, 'existsAsync').callsFake(async (filename) => filename !== '/missing/cancellation-test-kubeconfig');
        sandbox.stub(extensionFs, 'writeTextFile').resolves();
        const controller = new AbortController();
        let probeSignal: AbortSignal | undefined;
        let probeStarted!: () => void;
        const started = new Promise<void>((resolve) => { probeStarted = resolve; });
        const invokeCommandArgs = sandbox.stub().callsFake(async (args: readonly string[], _stdin?: string, signal?: AbortSignal) => {
            if (args[0] === 'config') {
                return {
                    resultKind: 'exec-succeeded',
                    stdout: JSON.stringify({
                        apiVersion: 'v1',
                        'current-context': 'cancellation-test',
                        clusters: [{ name: 'cluster', cluster: { server: 'https://example.invalid' } }],
                        contexts: [{ name: 'cancellation-test', context: { cluster: 'cluster', user: 'user' } }],
                        users: [{ name: 'user', user: {} }],
                    }),
                };
            }
            assert.deepStrictEqual(args, ['version', '-o', 'json']);
            probeSignal = signal;
            probeStarted();
            await new Promise<void>((resolve) => signal?.addEventListener('abort', () => resolve(), { once: true }));
            return { resultKind: 'exec-failed', error: 'Command cancelled.' };
        });
        const kubectl = {
            ensurePresent: sandbox.stub().resolves(true),
            invokeCommandArgs,
            reportFailure: sandbox.stub(),
        } as unknown as Kubectl;
        const inference = autoversion.ensureSuitableKubectl(kubectl, fakeShell(false), {} as Host, controller.signal);
        await started;

        assert.strictEqual(probeSignal, controller.signal);
        controller.abort();

        await assert.rejects(inference, /Command cancelled/);
        sinon.assert.calledTwice(invokeCommandArgs);
    });

    for (const bootstrap of [false, true]) {
        test(`cancels the ${bootstrap ? 'bootstrap installation' : 'version download'} waiter while shared work remains pending`, async () => {
            sandbox.stub(config, 'getUseWsl').returns(false);
            sandbox.stub(config, 'getActiveKubeconfig').returns('/missing/download-cancellation-config');
            sandbox.stub(extensionFs, 'existsAsync').callsFake(async (filename) => filename.endsWith('autoversion'));
            sandbox.stub(extensionFs, 'writeTextFile').resolves();
            sandbox.stub(extensionFs, 'chmod').resolves();
            sandbox.stub(extensionFs, 'dirSync').returns([]);
            let finishDownload!: (result: any) => void;
            let downloadStarted!: () => void;
            const started = new Promise<void>((resolve) => { downloadStarted = resolve; });
            const shared = new Promise<any>((resolve) => { finishDownload = resolve; });
            const begin = () => { downloadStarted(); return shared; };
            if (bootstrap) { sandbox.stub(installer, 'installKubectl').callsFake(begin); }
            else { sandbox.stub(downloads, 'once').callsFake(begin); }
            const controller = new AbortController();
            const kubectl = {
                ensurePresent: sandbox.stub().resolves(!bootstrap),
                invokeCommandArgs: sandbox.stub().callsFake(async (args) => ({
                    resultKind: 'exec-succeeded',
                    stdout: JSON.stringify(args[0] === 'version' ? { serverVersion: { gitVersion: 'v1.30.0' } } : {
                        'current-context': 'download-test',
                        contexts: [{ name: 'download-test', context: { cluster: 'cluster', user: 'user' } }],
                    }),
                })),
            } as unknown as Kubectl;
            const host = { longRunning: async (_options: unknown, action: () => Promise<unknown>) => action() } as Host;
            const inference = autoversion.ensureSuitableKubectl(kubectl, fakeShell(false), host, controller.signal);
            const cancelled = assert.rejects(inference, /Command cancelled/);
            await started;
            controller.abort();
            await cancelled; // No need to complete the transfer to close progress.
            finishDownload({ succeeded: true, result: null });
            assert.deepStrictEqual(await shared, { succeeded: true, result: null });
            await new Promise<void>((resolve) => setImmediate(resolve));
        });
    }

    test('shares the selected guest kubeconfig with WSL port-forward while preserving WSLENV', async () => {
        sandbox.stub(config, 'getUseWsl').returns(true);
        const child = childProcess();
        const spawn = sandbox.stub(processes, 'spawnCommand').callsFake(() => {
            queueMicrotask(() => child.emit('spawn'));
            return child as unknown as ChildProcess;
        });
        const kubectl = createOnBinary({} as Host, {} as FS, fakeShell(false, {
            SystemRoot: 'C:\\Windows',
            KUBECONFIG: '/home/user/.kube/selected',
            WSLENV: 'EXISTING/u:KUBECONFIG/p:OTHER',
        }), '/usr/local/bin/kubectl');
        const api = impl(kubectl, {} as PortForwardStatusBarManager);
        try {
            const result = api.portForward('api-0', 'team-a', 9000, 80);
            await new Promise<void>((resolve) => setImmediate(resolve));
            child.stdout.write('Forwarding from 127.0.0.1:9000 -> 80\n');
            const forwarding = await result;
            assert.ok(forwarding);
            assert.deepStrictEqual(spawn.firstCall.args[0], {
                executable: 'C:\\Windows\\System32\\wsl.exe',
                args: ['--exec', '/usr/local/bin/kubectl', 'port-forward', 'api-0', '9000:80', '--namespace', 'team-a'],
                cwd: 'C:\\workspace',
                env: {
                    SystemRoot: 'C:\\Windows',
                    KUBECONFIG: '/home/user/.kube/selected',
                    WSLENV: 'EXISTING/u:OTHER:KUBECONFIG/u',
                },
            });
            assert.strictEqual(spawn.firstCall.args[1], true);
            forwarding.dispose();
        } finally {
            child.emit('close', 0);
            kubectl.dispose();
        }
    });

    test('registers concurrent automatic allocations separately using their actual ports', async () => {
        const status = { show: sandbox.stub(), hide: sandbox.stub(), text: '', tooltip: '', command: '' };
        const manager = PortForwardStatusBarManager.init(status as unknown as vscode.StatusBarItem);
        const register = sandbox.spy(manager, 'registerPortForward');
        const first = childProcess();
        const second = childProcess();
        const spawn = sinon.stub();
        spawn.onFirstCall().resolves({ resultKind: 'exec-child-process-started', childProcess: first });
        spawn.onSecondCall().resolves({ resultKind: 'exec-child-process-started', childProcess: second });
        const api = impl({ spawnCommandArgs: spawn } as unknown as Kubectl, manager);
        const options = { showInUI: { location: 'status-bar' as const } };
        const a = api.portForward('api-0', 'default', 0, 80, options);
        const b = api.portForward('api-0', 'default', 0, 80, options);
        first.stdout.write('Forwarding from 127.0.0.1:491');
        first.stdout.write('52 -> 80\n');
        second.stdout.write('Forwarding from [::1]:49153 -> 80\r\n');
        const [forwardA, forwardB] = await Promise.all([a, b]);
        assert.ok(forwardA && forwardB);
        assert.deepStrictEqual(register.getCalls().map((call) => call.args[0].localPort).sort(), [49152, 49153]);
        assert.notStrictEqual(register.firstCall.returnValue, register.secondCall.returnValue);
        assert.ok(status.tooltip.includes('2 port forwarding'));
        forwardA.dispose();
        assert.ok(status.tooltip.includes('1 port forwarding'));
        sinon.assert.notCalled(second.kill);
        forwardB.dispose();
        sinon.assert.calledOnce(first.kill);
        sinon.assert.calledOnce(second.kill);
    });

    for (const event of ['exit', 'close', 'dispose']) {
        test(`removes a ready status-bar session exactly once on ${event}`, async () => {
            const child = childProcess();
            const stop = sandbox.stub(processes, 'terminateProcessTree').resolves();
            const manager = { registerPortForward: sandbox.stub().returns('session'), unregisterPortForward: sandbox.stub() };
            const api = impl({ spawnCommandArgs: sandbox.stub().resolves({ resultKind: 'exec-child-process-started', childProcess: child }) } as unknown as Kubectl, manager as unknown as PortForwardStatusBarManager);
            const pending = api.portForward('api', 'default', 9000, 80, { showInUI: { location: 'status-bar' } });
            child.stdout.write('Forwarding from 127.0.0.1:9000 -> 80\n');
            const forwarding = await pending;
            assert.ok(forwarding);
            if (event === 'dispose') { forwarding.dispose(); }
            else { child.emit(event, 1); }
            child.emit('exit', 1);
            child.emit('close', 1);
            forwarding.dispose();
            sinon.assert.calledOnceWithExactly(manager.unregisterPortForward, 'session');
            sinon.assert.calledOnce(stop);
            assert.strictEqual(child.listenerCount('exit'), 0);
            assert.strictEqual(child.listenerCount('close'), 0);
        });
    }

    test('handles exit between readiness and UI registration without repeating onCancel', async () => {
        const child = childProcess();
        sandbox.stub(processes, 'terminateProcessTree').resolves();
        const status = { show: sandbox.stub(), hide: sandbox.stub(), text: '', tooltip: '', command: '' };
        const manager = PortForwardStatusBarManager.init(status as unknown as vscode.StatusBarItem);
        const unregister = sandbox.spy(manager, 'unregisterPortForward');
        const onCancel = sandbox.stub();
        (vscode.window.withProgress as sinon.SinonStub).callsFake(async (_options, task) => {
            const result = await task({ report: () => {} }, cancellation.token);
            Object.assign(child, { exitCode: 1 });
            child.emit('exit', 1);
            return result;
        });
        const api = impl({ spawnCommandArgs: sandbox.stub().resolves({ resultKind: 'exec-child-process-started', childProcess: child }) } as unknown as Kubectl, manager);
        const result = api.portForward('api', 'default', 9000, 80, { showInUI: { location: 'status-bar', onCancel } });
        child.stdout.write('Forwarding from 127.0.0.1:9000 -> 80\n');
        const forwarding = await result;
        assert.ok(forwarding);
        forwarding.dispose();
        child.emit('close', 1);
        sinon.assert.calledOnce(unregister);
        sinon.assert.calledOnce(onCancel);
        sinon.assert.calledTwice(status.hide); // Initial empty state and removal.
    });

    test('ignores malformed, partial, and unrelated readiness ports', async () => {
        const clock = sandbox.useFakeTimers({ shouldClearNativeTimers: true });
        const child = childProcess();
        const manager = { registerPortForward: sandbox.stub().returns('session'), unregisterPortForward: sandbox.stub() };
        const api = impl({ spawnCommandArgs: sinon.stub().resolves({ resultKind: 'exec-child-process-started', childProcess: child }) } as unknown as Kubectl, manager as unknown as PortForwardStatusBarManager);
        const result = api.portForward('api-0', 'default', 0, 80, { showInUI: { location: 'status-bar' } });
        child.stdout.write('Forwarding from 127.0.0.1:0 -> 80\nForwarding from 127.0.0.1:65536 -> 80\nForwarding from 127.0.0.1:49152 -> 81\nForwarding from 127.0.0.1:491');
        await clock.tickAsync(1);
        sinon.assert.notCalled(manager.registerPortForward);
        child.stdout.write('52 -> 80\n');
        const forwarding = await result;
        assert.ok(forwarding);
        assert.strictEqual(manager.registerPortForward.firstCall.args[0].localPort, 49152);
        forwarding.dispose();
    });

    test('escalates cancellation when the authenticating process ignores termination', async () => {
        const clock = sandbox.useFakeTimers({ shouldClearNativeTimers: true });
        const child = childProcess();
        child.kill.withArgs('SIGKILL').callsFake(() => { child.emit('close', null, 'SIGKILL'); return true; });
        const api = impl({ spawnCommandArgs: sinon.stub().resolves({ resultKind: 'exec-child-process-started', childProcess: child }) } as unknown as Kubectl, {} as PortForwardStatusBarManager);
        const result = api.portForward('api-0', 'default', 9000, 80);
        await clock.tickAsync(1);
        cancellation.cancel();
        await clock.tickAsync(2000);
        assert.strictEqual(await result, undefined);
        assert.deepStrictEqual(child.kill.getCalls().map((call) => call.args), [[], ['SIGKILL']]);
    });

    for (const leaderExitsFirst of [false, true]) {
        test(`terminates a resistant credential helper ${leaderExitsFirst ? 'after its parent exits' : 'on port-forward cancellation'}`, async function () {
            if (process.platform === 'win32') {
                this.skip();
            }
            this.timeout(15000);
            const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'port-forward-tree-'));
            const marker = path.join(directory, 'helper.pid');
            let child: ChildProcess | undefined;
            let helperPid: number | undefined;
            const spawnCommandArgs = sandbox.stub().callsFake(async (_args, _onAuthPrompt, owned) => {
                assert.strictEqual(owned, true);
                child = spawnCommand({
                    executable: process.execPath,
                    args: [require.resolve('./fixtures/port-forward-process-tree'), marker, leaderExitsFirst ? 'exit' : 'wait'],
                    env: { ...process.env, ELECTRON_RUN_AS_NODE: '1' },
                }, owned);
                await new Promise<void>((resolve, reject) => { child!.once('spawn', resolve); child!.once('error', reject); });
                return { resultKind: 'exec-child-process-started', childProcess: child };
            });
            const api = impl({ spawnCommandArgs } as unknown as Kubectl, {} as PortForwardStatusBarManager);
            const result = api.portForward('api-0', 'default', 9000, 80);
            try {
                const deadline = Date.now() + 5000;
                while (!fs.existsSync(marker) || (leaderExitsFirst && child?.exitCode === null)) {
                    assert.ok(Date.now() < deadline, 'helper did not become ready');
                    await new Promise((resolve) => setTimeout(resolve, 20));
                }
                helperPid = Number(fs.readFileSync(marker, 'utf8'));
                assert.ok(Number.isSafeInteger(helperPid) && helperPid > 0);
                process.kill(helperPid, 0);
                const closed = new Promise<void>((resolve) => child!.once('close', () => resolve()));
                cancellation.cancel();
                assert.strictEqual(await result, undefined);
                await closed; // The surviving helper inherited stdout/stderr.
                // Repeated disposal must not send another signal to a recycled group ID.
                await terminateProcessTree(child!);
            } finally {
                if (child) {
                    await terminateProcessTree(child);
                }
                if (helperPid) {
                    try { process.kill(helperPid, 'SIGKILL'); } catch { /* already gone */ }
                }
                fs.rmSync(directory, { recursive: true, force: true });
            }
        });
    }

    for (const mode of ['authenticate', 'authenticate-exit', 'ready-exit']) {
    test(`terminates the Windows credential helper (${mode})`, async function () {
        if (process.platform !== 'win32') {
            this.skip();
        }
        this.timeout(15000);
        const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'port-forward-windows-tree-'));
        const marker = path.join(directory, 'helper.pid');
        const leaderMarker = path.join(directory, 'leader.pid');
        const authentication = path.join(directory, 'authentication.ready');
        const launcher = path.join(directory, 'port-forward');
        fs.copyFileSync(require.resolve('./fixtures/port-forward-process-tree'), launcher);
        let leaderPid: number | undefined;
        let helperPid: number | undefined;
        const spawn = sandbox.spy(processes, 'spawnCommand');
        sandbox.stub(config, 'getUseWsl').returns(false);
        const kubectl = createOnBinary({} as Host, {} as FS, fakeShell(true, {
            ...process.env,
            ELECTRON_RUN_AS_NODE: '1',
            VSCODE_KUBERNETES_TEST_HELPER_MARKER: marker,
            VSCODE_KUBERNETES_TEST_LEADER_MARKER: leaderMarker,
            VSCODE_KUBERNETES_TEST_AUTH_MARKER: authentication,
            VSCODE_KUBERNETES_TEST_TREE_MODE: mode,
        }, directory), process.execPath);
        const api = impl(kubectl, {} as PortForwardStatusBarManager);
        const result = api.portForward('api-0', 'default', 9000, 80);
        try {
            await waitForFile(marker);
            await waitForFile(leaderMarker);
            if (mode !== 'ready-exit') { await waitForFile(authentication); }
            leaderPid = Number(fs.readFileSync(leaderMarker, 'utf8'));
            helperPid = Number(fs.readFileSync(marker, 'utf8'));
            assert.ok(leaderPid > 0 && helperPid > 0);
            if (mode === 'ready-exit') {
                const forwarding = await result;
                assert.ok(forwarding, 'forward must become ready before target exit');
                process.kill(helperPid, 0);
                // Exit the target naturally, without cancelling or disposing the forward.
                spawn.firstCall.returnValue.stdin!.end('exit');
                await waitForProcessExit(leaderPid);
                await waitForProcessExit(helperPid);
                await waitForProcessExit(spawn.firstCall.returnValue.pid!);
                forwarding.dispose();
            } else if (mode === 'authenticate-exit') {
                assert.strictEqual(await result, undefined);
                await waitForProcessExit(leaderPid);
                await waitForProcessExit(helperPid);
            } else {
                process.kill(leaderPid, 0);
                process.kill(helperPid, 0);
                cancellation.cancel();
                assert.strictEqual(await result, undefined);
                await waitForProcessExit(leaderPid);
                await waitForProcessExit(helperPid);
            }
        } finally {
            cancellation.cancel();
            kubectl.dispose();
            await result.catch(() => undefined);
            const supervisor = spawn.firstCall?.returnValue;
            if (supervisor) {
                await terminateProcessTree(supervisor);
                if (supervisor.pid) { await waitForProcessExit(supervisor.pid); }
            }
            if (!leaderPid && fs.existsSync(leaderMarker)) { leaderPid = Number(fs.readFileSync(leaderMarker, 'utf8')); }
            if (!helperPid && fs.existsSync(marker)) { helperPid = Number(fs.readFileSync(marker, 'utf8')); }
            if (leaderPid && isProcessRunning(leaderPid)) {
                try { process.kill(leaderPid, 'SIGKILL'); } catch { /* already gone */ }
                await waitForProcessExit(leaderPid);
            }
            if (helperPid && isProcessRunning(helperPid)) {
                try { process.kill(helperPid, 'SIGKILL'); } catch { /* already gone */ }
                await waitForProcessExit(helperPid);
            }
            await fs.promises.rm(directory, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
        }
    });
    }
});

function childProcess() {
    return Object.assign(new EventEmitter(), {
        stdout: new PassThrough(),
        stderr: new PassThrough(),
        kill: sinon.stub().returns(true),
        exitCode: null,
        signalCode: null,
    });
}

function fakeShell(windows: boolean, env: NodeJS.ProcessEnv = {}, cwd = 'C:\\workspace'): Shell {
    return {
        isWindows: () => windows,
        isUnix: () => !windows,
        platform: () => windows ? Platform.Windows : Platform.Linux,
        home: () => '',
        combinePath: () => '',
        fileUri: () => { throw new Error('unused'); },
        execOpts: () => ({ cwd, env }),
        which: () => null,
        cat: () => '',
        ls: () => [],
    };
}

async function waitForFile(filename: string): Promise<void> {
    const deadline = Date.now() + 5000;
    while (!fs.existsSync(filename)) {
        assert.ok(Date.now() < deadline, `Timed out waiting for ${filename}.`);
        await new Promise((resolve) => setTimeout(resolve, 20));
    }
}

async function waitForProcessExit(pid: number): Promise<void> {
    const deadline = Date.now() + 5000;
    while (isProcessRunning(pid)) {
        assert.ok(Date.now() < deadline, `Timed out waiting for process ${pid} to exit.`);
        await new Promise((resolve) => setTimeout(resolve, 20));
    }
}

function isProcessRunning(pid: number): boolean {
    try {
        process.kill(pid, 0);
        return true;
    } catch (error) {
        return (error as NodeJS.ErrnoException).code === 'EPERM';
    }
}
