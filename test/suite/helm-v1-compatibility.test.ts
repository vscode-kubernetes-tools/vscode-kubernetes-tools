import * as assert from 'assert';
import childProcesses = require('child_process');
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import * as sinon from 'sinon';
import { EventEmitter } from 'events';
import { PassThrough } from 'stream';
import { apiVersion } from '../../src/api/implementation/helm/versions';
import { HelmV1 } from '../../src/api/contract/helm/v1';
import { executeLegacyShellCommand } from '../../src/api/implementation/legacy-shell';

suite('Helm v1 compatibility', () => {
    test('preserves the public command-string contract', async () => {
        const api = apiVersion('v1');
        assert.strictEqual(api.available, true);
        assert.strictEqual(typeof (api.api as HelmV1).invokeCommand, 'function');
    });

    test('bounds and returns output from the isolated compatibility shell', async () => {
        const result = await executeLegacyShellCommand([process.execPath], `-p 1+1 && ${JSON.stringify(process.execPath)} -p 2+2`, {
            env: { ...process.env, ELECTRON_RUN_AS_NODE: '1' },
        });
        assert.deepStrictEqual(result, { code: 0, stdout: '2\n4\n', stderr: '' });
    });

    test('preserves a validated launcher alias as argv0', async () => {
        const result = await executeLegacyShellCommand([process.execPath, '-p', 'process.argv0'], '', {
            argv0: 'validated-helm-alias',
            env: { ...process.env, ELECTRON_RUN_AS_NODE: '1' },
        });

        assert.strictEqual(result.code, 0);
        assert.strictEqual(result.stdout.trim(), 'validated-helm-alias');
    });

    test('quotes the complete pinned cmd.exe command without Node escaping', async () => {
        const sandbox = sinon.createSandbox();
        const child = Object.assign(new EventEmitter(), {
            stdout: new PassThrough(),
            stderr: new PassThrough(),
            stdin: new PassThrough(),
            pid: 123,
            exitCode: null,
            signalCode: null,
            kill: sinon.stub().returns(true),
        });
        sandbox.stub(process, 'platform').value('win32');
        const spawn = sandbox.stub(childProcesses, 'spawn').returns(child as unknown as childProcesses.ChildProcess);

        try {
            const resultPromise = executeLegacyShellCommand(['C:\\Program Files\\Helm\\helm.exe'], 'version && echo ok', {
                env: { SystemRoot: 'C:\\Windows' },
            });
            child.emit('close', 0);

            assert.deepStrictEqual(await resultPromise, { code: 0, stdout: '', stderr: '' });
            assert.strictEqual(spawn.firstCall.args[0], 'C:\\Windows\\System32\\cmd.exe');
            assert.deepStrictEqual(spawn.firstCall.args[1], [
                '/d', '/v:off', '/s', '/c', '""%VSCODE_KUBERNETES_V1_ARG_0%" version && echo ok"',
            ]);
            assert.strictEqual(spawn.firstCall.args[2]?.env?.VSCODE_KUBERNETES_V1_ARG_0, 'C:\\Program Files\\Helm\\helm.exe');
            assert.strictEqual(spawn.firstCall.args[2]?.shell, false);
            assert.strictEqual(spawn.firstCall.args[2]?.windowsVerbatimArguments, true);
        } finally {
            sandbox.restore();
        }
    });

    test('escalates cleanup after the shell exits with a resistant descendant', async function () {
        if (process.platform === 'win32') {
            this.skip();
        }
        this.timeout(15000);
        const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'helm-v1-cleanup-'));
        const marker = path.join(directory, 'helper.pid');
        let helperPid: number | undefined;

        try {
            await assert.rejects(
                executeLegacyShellCommand(
                    [process.execPath],
                    `${JSON.stringify(require.resolve('./fixtures/legacy-shell-process-tree'))} ${JSON.stringify(marker)}`,
                    { env: { ...process.env, ELECTRON_RUN_AS_NODE: '1' } }
                ),
                /output exceeded/
            );
            helperPid = Number(fs.readFileSync(marker, 'utf8'));
            assert.ok(Number.isInteger(helperPid) && helperPid > 0);
            await waitForProcessExit(helperPid);
        } finally {
            if (helperPid && isProcessRunning(helperPid)) {
                process.kill(helperPid, 'SIGKILL');
            }
            fs.rmSync(directory, { recursive: true, force: true });
        }
    });

    test('does not escalate after an exited POSIX process group is gone', async function () {
        if (process.platform === 'win32') {
            this.skip();
        }
        const sandbox = sinon.createSandbox();
        const clock = sandbox.useFakeTimers({ shouldClearNativeTimers: true });
        const child = Object.assign(new EventEmitter(), {
            stdout: new PassThrough(),
            stderr: new PassThrough(),
            stdin: new PassThrough(),
            pid: 424242,
            exitCode: 0,
            signalCode: null,
            kill: sinon.stub().returns(false),
        });
        sandbox.stub(childProcesses, 'spawn').returns(child as unknown as childProcesses.ChildProcess);
        const kill = sandbox.stub(process, 'kill');
        kill.withArgs(-child.pid, 'SIGTERM').throws(Object.assign(new Error('missing process group'), { code: 'ESRCH' }));

        try {
            const result = executeLegacyShellCommand(['/bin/true'], '', { env: process.env });
            child.stdout.write(Buffer.alloc(20 * 1024 * 1024 + 1));
            await clock.tickAsync(5001);

            await assert.rejects(result, /output exceeded/);
            sinon.assert.calledOnceWithExactly(kill, -child.pid, 'SIGTERM');
            sinon.assert.notCalled(child.kill);
        } finally {
            sandbox.restore();
        }
    });
});

async function waitForProcessExit(pid: number): Promise<void> {
    const deadline = Date.now() + 5000;
    while (isProcessRunning(pid)) {
        if (Date.now() >= deadline) {
            throw new Error(`Timed out waiting for legacy helper process ${pid} to exit.`);
        }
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
