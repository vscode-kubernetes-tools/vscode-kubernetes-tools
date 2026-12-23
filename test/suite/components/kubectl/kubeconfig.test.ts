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
    getKubeconfigFiles,
    getKubeconfigPath,
    hasExistingKubeconfigFile,
    onDidChangeKubeconfigSettings,
    warnIfKubeconfigMissing,
} from '../../../../src/components/kubectl/kubeconfig';
import { getKubeconfigPathHash } from '../../../../src/components/kubectl/autoversion';

suite("Kubeconfig path resolution, validation, and change tracking", () => {
    const messages: { showWarningMessage(message: string, ...items: string[]): Thenable<string | undefined> } = vscode.window;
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

    test("hasExistingKubeconfigFile checks host and WSL files asynchronously and stops after the first match", async () => {
        const existingFile = path.join(tempDir, 'existing');
        const missingFile = path.join(tempDir, 'missing');
        fsNode.writeFileSync(existingFile, 'apiVersion: v1\n');

        assert.strictEqual(
            await hasExistingKubeconfigFile({ pathType: 'host', hostPath: `${missingFile}${path.delimiter}${existingFile}` }),
            true
        );
        assert.strictEqual(
            await hasExistingKubeconfigFile({ pathType: 'host', hostPath: missingFile }),
            false
        );

        const execStub = sandbox.stub(wsl, 'execWsl');
        execStub.withArgs(['test', '-e', '/wsl/missing']).resolves({ code: 1, stdout: '', stderr: 'launcher warning' });
        execStub.withArgs(['test', '-e', '/wsl/first']).resolves({ code: 0, stdout: '', stderr: '' });
        execStub.withArgs(['test', '-e', '/wsl/second']).resolves({ code: 0, stdout: '', stderr: '' });

        assert.strictEqual(
            await hasExistingKubeconfigFile({ pathType: 'wsl', wslPath: '/wsl/missing:/wsl/first:/wsl/second' }),
            true
        );
        sinon.assert.calledTwice(execStub);
        sinon.assert.calledWithExactly(execStub.firstCall, ['test', '-e', '/wsl/missing']);
        sinon.assert.calledWithExactly(execStub.secondCall, ['test', '-e', '/wsl/first']);

        execStub.resetBehavior();
        execStub.resolves({ code: 127, stdout: '', stderr: 'test unavailable' });
        await assert.rejects(hasExistingKubeconfigFile({ pathType: 'wsl', wslPath: '/wsl/first' }), /test unavailable/);
        execStub.rejects(new Error('wsl unavailable'));
        await assert.rejects(hasExistingKubeconfigFile({ pathType: 'wsl', wslPath: '/wsl/first' }), /wsl unavailable/);
    });

    test("WSL existence checks use the same filename that is loaded", async () => {
        const execStub = sandbox.stub(wsl, 'execWsl').resolves({ code: 0, stdout: '', stderr: '' });
        await hasExistingKubeconfigFile({ pathType: 'wsl', wslPath: 'configs\\dev' });
        sinon.assert.calledOnceWithExactly(execStub, ['test', '-e', 'configs\\dev']);
    });

    test("settings changes notify once per selected kubeconfig without starting WSL", () => {
        const onConfiguration = sandbox.stub(vscode.workspace, 'onDidChangeConfiguration').returns(new vscode.Disposable(() => {}));
        const active = sandbox.stub(config, 'getActiveKubeconfig').returns('');
        const execSync = sandbox.stub(wsl, 'execWslSync').throws(new Error('wsl unavailable'));
        const changed = sandbox.spy();
        onDidChangeKubeconfigSettings(changed);
        const configurationChanged = () => onConfiguration.firstCall.args[0]({ affectsConfiguration: () => true });

        configurationChanged();
        sinon.assert.notCalled(changed);
        active.returns('/kc/a');
        configurationChanged();
        configurationChanged();
        sinon.assert.calledOnce(changed);
        active.returns('');
        (config.getUseWsl as sinon.SinonStub).returns(true);
        configurationChanged();
        sinon.assert.calledTwice(changed);
        sinon.assert.notCalled(execSync);
    });

    test("missing kubeconfig warning offers Add only when no configured file exists", async () => {
        const existingFile = path.join(tempDir, 'valid');
        const missingFile = path.join(tempDir, 'missing');
        fsNode.writeFileSync(existingFile, 'apiVersion: v1\n');
        const suppress = sandbox.stub(config, 'suppressKubeconfigNotFound').returns(false);
        const active = sandbox.stub(config, 'getActiveKubeconfig').returns(`${missingFile}${path.delimiter}${existingFile}`);
        const warn = sandbox.stub(messages, 'showWarningMessage').resolves('Add');
        const add = sandbox.stub().resolves();

        await warnIfKubeconfigMissing(add);
        suppress.returns(true);
        active.returns(missingFile);
        await warnIfKubeconfigMissing(add);
        sinon.assert.notCalled(warn);

        suppress.returns(false);
        await warnIfKubeconfigMissing(add);
        sinon.assert.calledOnceWithExactly(warn, `Kubeconfig not found at: ${missingFile}. Add a new one?`, 'Add', 'Cancel');
        sinon.assert.calledOnce(add);
    });

    test("missing kubeconfig warning is dropped when the kubeconfig changes during the check or the prompt", async () => {
        (config.getUseWsl as sinon.SinonStub).returns(true);
        const active = sandbox.stub(config, 'getActiveKubeconfig').returns('/old');
        sandbox.stub(config, 'suppressKubeconfigNotFound').returns(false);
        const exec = sandbox.stub(wsl, 'execWsl').resolves({ code: 1, stdout: '', stderr: '' });
        exec.onFirstCall().callsFake(async () => {
            active.returns('/new');
            return { code: 1, stdout: '', stderr: '' };
        });
        const warn = sandbox.stub(messages, 'showWarningMessage').callsFake(async () => {
            active.returns('/newer');
            return 'Add';
        });
        const add = sandbox.stub().resolves();

        await warnIfKubeconfigMissing(add);
        sinon.assert.notCalled(warn);
        await warnIfKubeconfigMissing(add);
        sinon.assert.calledOnce(warn);
        sinon.assert.notCalled(add);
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
        const multiWsl = '/wsl/missing:/wsl/present:/wsl/skipped';
        activeStub.returns(multiWsl);
        const execStub = sandbox.stub(wsl, 'execWsl');
        execStub.withArgs(['test', '-e', '/wsl/missing']).resolves({ code: 1, stdout: '', stderr: '' });
        execStub.withArgs(['test', '-e', '/wsl/present']).resolves({ code: 0, stdout: '', stderr: '' });

        const expectedWslHash = crypto.createHash('sha256').update(Buffer.from(multiWsl)).digest('hex');
        assert.strictEqual(await getKubeconfigPathHash(), expectedWslHash);
        sinon.assert.calledTwice(execStub);
        assert.deepStrictEqual(getKubeconfigFiles({ pathType: 'wsl', wslPath: multiWsl }), ['/wsl/missing', '/wsl/present', '/wsl/skipped']);
    });
});

function restoreEnv(name: string, value: string | undefined): void {
    if (value === undefined) {
        delete process.env[name];
    } else {
        process.env[name] = value;
    }
}
