import * as assert from 'assert';
import * as crypto from 'crypto';
import * as fsNode from 'fs';
import * as os from 'os';
import * as path from 'path';
import * as sinon from 'sinon';
import * as vscode from 'vscode';
import * as config from '../../../../src/components/config/config';
import * as wsl from '../../../../src/wsl';
import {
    expandHostKubeconfigPath,
    getExistingKubeconfigFiles,
    getKubeconfigFiles,
    getKubeconfigPath,
    getPrimaryKubeconfigFile,
    KubeconfigChangeTracker,
    KubeconfigPath,
    kubeconfigPathsEqual,
    toKubeconfigPath,
    validateKubeconfigPath,
} from '../../../../src/components/kubectl/kubeconfig';
import { getKubeconfigPathHash } from '../../../../src/components/kubectl/autoversion';

suite("Kubeconfig path resolution, validation, and change tracking", () => {
    let sandbox: sinon.SinonSandbox;
    let tempDir: string;
    let originalKubeconfig: string | undefined;
    let originalHome: string | undefined;
    let originalUserProfile: string | undefined;

    setup(() => {
        sandbox = sinon.createSandbox();
        tempDir = fsNode.mkdtempSync(path.join(os.tmpdir(), 'kubeconfig-core-test-'));
        originalKubeconfig = process.env['KUBECONFIG'];
        originalHome = process.env['HOME'];
        originalUserProfile = process.env['USERPROFILE'];
        sandbox.stub(config, 'getUseWsl').returns(false);
    });

    teardown(() => {
        sandbox.restore();
        restoreEnv('KUBECONFIG', originalKubeconfig);
        restoreEnv('HOME', originalHome);
        restoreEnv('USERPROFILE', originalUserProfile);
        fsNode.rmSync(tempDir, { recursive: true, force: true });
    });

    test("getKubeconfigPath prefers active setting, then KUBECONFIG env, then default path", () => {
        const activeStub = sandbox.stub(config, 'getActiveKubeconfig').returns('/active/config');
        process.env['KUBECONFIG'] = '/env/config';
        assert.deepStrictEqual(getKubeconfigPath(), { pathType: 'host', hostPath: '/active/config' });

        activeStub.returns('');
        assert.deepStrictEqual(getKubeconfigPath(), { pathType: 'host', hostPath: '/env/config' });

        delete process.env['KUBECONFIG'];
        process.env['HOME'] = tempDir;
        assert.deepStrictEqual(getKubeconfigPath(), {
            pathType: 'host',
            hostPath: path.join(tempDir, '.kube', 'config'),
        });
    });

    test("getKubeconfigPath expands leading tilde across single and multi-path host configs", () => {
        sandbox.stub(config, 'getActiveKubeconfig').returns(undefined);
        process.env['KUBECONFIG'] = `~/.kube/a${path.delimiter}~/.kube/b`;

        const expected = `${path.join(os.homedir(), '.kube/a')}${path.delimiter}${path.join(os.homedir(), '.kube/b')}`;
        assert.deepStrictEqual(getKubeconfigPath(), { pathType: 'host', hostPath: expected });
    });

    test("expandHostKubeconfigPath preserves empty segments and non-tilde segments", () => {
        const raw = `${path.delimiter}~/.kube/one${path.delimiter}/abs/two${path.delimiter}`;
        const expected = `${path.delimiter}${path.join('/fake/home', '.kube/one')}${path.delimiter}/abs/two${path.delimiter}`;
        assert.strictEqual(expandHostKubeconfigPath(raw, '/fake/home'), expected);
    });

    test("getPrimaryKubeconfigFile skips empty delimiter segments and returns undefined when empty", () => {
        assert.strictEqual(
            getPrimaryKubeconfigFile({ pathType: 'host', hostPath: `${path.delimiter}/first${path.delimiter}/second` }),
            '/first'
        );
        assert.strictEqual(
            getPrimaryKubeconfigFile({ pathType: 'wsl', wslPath: '::/wsl/first:/wsl/second' }),
            '/wsl/first'
        );
        assert.strictEqual(
            getPrimaryKubeconfigFile({ pathType: 'host', hostPath: `${path.delimiter}${path.delimiter}` }),
            undefined
        );
    });

    test("toKubeconfigPath interpolates variables and expands tilde on host, but preserves WSL paths", () => {
        const envVar = 'VSCODE_K8S_TO_PATH_TEST';
        const previous = process.env[envVar];
        process.env[envVar] = '/var/kube';
        try {
            assert.deepStrictEqual(toKubeconfigPath(`\${env:${envVar}}/a${path.delimiter}~/.kube/b`), {
                pathType: 'host',
                hostPath: `/var/kube/a${path.delimiter}${path.join(os.homedir(), '.kube/b')}`,
            });

            (config.getUseWsl as sinon.SinonStub).returns(true);
            assert.deepStrictEqual(toKubeconfigPath('~/.kube/wsl-config'), {
                pathType: 'wsl',
                wslPath: '~/.kube/wsl-config',
            });
        } finally {
            restoreEnv(envVar, previous);
        }
    });

    test("getExistingKubeconfigFiles filters missing entries on host and uses WSL test -e in WSL mode", () => {
        const existingFile = path.join(tempDir, 'existing');
        const missingFile = path.join(tempDir, 'missing');
        fsNode.writeFileSync(existingFile, 'apiVersion: v1\n');

        assert.deepStrictEqual(
            getExistingKubeconfigFiles({ pathType: 'host', hostPath: `${missingFile}${path.delimiter}${existingFile}` }),
            [existingFile]
        );

        const execStub = sandbox.stub(wsl, 'execWslSync');
        execStub.withArgs(['test', '-e', '/wsl/missing']).returns({ code: 1, stdout: '', stderr: '' });
        execStub.withArgs(['test', '-e', '/wsl/present']).returns({ code: 0, stdout: '', stderr: '' });
        assert.deepStrictEqual(
            getExistingKubeconfigFiles({ pathType: 'wsl', wslPath: '/wsl/missing:/wsl/present' }),
            ['/wsl/present']
        );

        execStub.resetBehavior();
        execStub.throws(new Error('wsl unavailable'));
        assert.deepStrictEqual(
            getExistingKubeconfigFiles({ pathType: 'wsl', wslPath: '/wsl/present' }),
            []
        );
    });

    test("validateKubeconfigPath stays silent when at least one multi-path file exists", async () => {
        const existingFile = path.join(tempDir, 'valid');
        const missingFile = path.join(tempDir, 'missing');
        fsNode.writeFileSync(existingFile, 'apiVersion: v1\n');
        sandbox.stub(config, 'getActiveKubeconfig').returns(`${missingFile}${path.delimiter}${existingFile}`);
        sandbox.stub(config, 'suppressKubeconfigNotFound').returns(false);
        const warnStub = sandbox.stub(vscode.window, 'showWarningMessage');
        const addSpy = sandbox.spy();

        await validateKubeconfigPath(async () => { addSpy(); });

        sinon.assert.notCalled(warnStub);
        sinon.assert.notCalled(addSpy);
    });

    test("validateKubeconfigPath warns when no files exist and runs callback on Add", async () => {
        const missingFile = path.join(tempDir, 'does-not-exist');
        sandbox.stub(config, 'getActiveKubeconfig').returns(missingFile);
        sandbox.stub(config, 'suppressKubeconfigNotFound').returns(false);
        const warnStub = sandbox.stub(vscode.window, 'showWarningMessage').resolves('Add' as any);
        const addSpy = sandbox.spy();

        await validateKubeconfigPath(async () => { addSpy(); });

        sinon.assert.calledOnce(warnStub);
        assert.deepStrictEqual(warnStub.firstCall.args, [
            `Kubeconfig not found at: ${missingFile}. Add a new one?`,
            'Add',
            'Cancel',
        ]);
        sinon.assert.calledOnce(addSpy);
    });

    test("validateKubeconfigPath respects suppress-kubeconfig-not-found-alerts", async () => {
        sandbox.stub(config, 'getActiveKubeconfig').returns(path.join(tempDir, 'missing'));
        sandbox.stub(config, 'suppressKubeconfigNotFound').returns(true);
        const warnStub = sandbox.stub(vscode.window, 'showWarningMessage');

        await validateKubeconfigPath(async () => {});

        sinon.assert.notCalled(warnStub);
    });

    test("validateKubeconfigPath uses WSL existence check without host fs errors", async () => {
        (config.getUseWsl as sinon.SinonStub).returns(true);
        sandbox.stub(config, 'getActiveKubeconfig').returns('/wsl/missing:/wsl/valid');
        sandbox.stub(config, 'suppressKubeconfigNotFound').returns(false);
        const execStub = sandbox.stub(wsl, 'execWslSync');
        execStub.withArgs(['test', '-e', '/wsl/missing']).returns({ code: 1, stdout: '', stderr: '' });
        execStub.withArgs(['test', '-e', '/wsl/valid']).returns({ code: 0, stdout: '', stderr: '' });
        const warnStub = sandbox.stub(vscode.window, 'showWarningMessage');

        await validateKubeconfigPath(async () => {});

        sinon.assert.notCalled(warnStub);
        sinon.assert.calledWithExactly(execStub, ['test', '-e', '/wsl/missing']);
        sinon.assert.calledWithExactly(execStub, ['test', '-e', '/wsl/valid']);
    });

    test("KubeconfigChangeTracker fires once per effective path change and ignores unrelated changes", () => {
        let current: KubeconfigPath = { pathType: 'host', hostPath: '/kc/a' };
        const tracker = new KubeconfigChangeTracker(() => current);
        tracker.sync();

        const observed: KubeconfigPath[] = [];
        assert.strictEqual(tracker.notifyIfChanged((p) => observed.push(p)), false);

        current = { pathType: 'host', hostPath: '/kc/a:/kc/b' };
        assert.strictEqual(tracker.notifyIfChanged((p) => observed.push(p)), true);
        assert.strictEqual(tracker.notifyIfChanged((p) => observed.push(p)), false);

        current = { pathType: 'wsl', wslPath: '/kc/a:/kc/b' };
        assert.strictEqual(tracker.notifyIfChanged((p) => observed.push(p)), true);

        assert.deepStrictEqual(observed, [
            { pathType: 'host', hostPath: '/kc/a:/kc/b' },
            { pathType: 'wsl', wslPath: '/kc/a:/kc/b' },
        ]);
        assert.strictEqual(kubeconfigPathsEqual(observed[0], observed[1]), false);
    });

    test("KubeconfigChangeTracker does not throw when reading path fails", () => {
        const tracker = new KubeconfigChangeTracker(() => { throw new Error('wsl failed'); });
        tracker.sync();
        const onChange = sandbox.spy();
        assert.strictEqual(tracker.notifyIfChanged(onChange), false);
        sinon.assert.notCalled(onChange);
    });

    test("getKubeconfigPathHash handles multi-path host and WSL kubeconfigs", async () => {
        const validFile = path.join(tempDir, 'kc1');
        const missingFile = path.join(tempDir, 'kc-missing');
        fsNode.writeFileSync(validFile, 'apiVersion: v1\n');

        const multiHost = `${missingFile}${path.delimiter}${validFile}`;
        const activeStub = sandbox.stub(config, 'getActiveKubeconfig').returns(multiHost);
        const expectedHostHash = crypto.createHash('sha256').update(Buffer.from(multiHost)).digest('hex');
        assert.strictEqual(await getKubeconfigPathHash(), expectedHostHash);

        activeStub.returns(missingFile);
        assert.strictEqual(await getKubeconfigPathHash(), undefined);

        (config.getUseWsl as sinon.SinonStub).returns(true);
        const multiWsl = '/wsl/missing:/wsl/present';
        activeStub.returns(multiWsl);
        const execStub = sandbox.stub(wsl, 'execWslSync');
        execStub.withArgs(['test', '-e', '/wsl/missing']).returns({ code: 1, stdout: '', stderr: '' });
        execStub.withArgs(['test', '-e', '/wsl/present']).returns({ code: 0, stdout: '', stderr: '' });

        const expectedWslHash = crypto.createHash('sha256').update(Buffer.from(multiWsl)).digest('hex');
        assert.strictEqual(await getKubeconfigPathHash(), expectedWslHash);
        assert.deepStrictEqual(getKubeconfigFiles({ pathType: 'wsl', wslPath: multiWsl }), ['/wsl/missing', '/wsl/present']);
    });
});

function restoreEnv(name: string, value: string | undefined): void {
    if (value === undefined) {
        delete process.env[name];
    } else {
        process.env[name] = value;
    }
}
