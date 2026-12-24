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
import { invokeHelmV1Command } from '../../src/api/implementation/helm/v1';
import { executeLegacyShellCommand } from '../../src/api/implementation/legacy-shell';
import * as helmExec from '../../src/helm.exec';
import * as vscode from 'vscode';
import * as helmExecutable from '../../src/components/helm/executable';
import * as config from '../../src/components/config/config';
import { shell } from '../../src/shell';
import { terminateProcessTree } from '../../src/process';

suite('Helm v1 compatibility', () => {
    for (const rejectedNotification of [false, true]) {
        test(`returns the failure sentinel after WSL discovery fails with a ${rejectedNotification ? 'rejected' : 'pending'} notification`, async () => {
            const sandbox = sinon.createSandbox();
            sandbox.stub(config, 'getUseWsl').returns(true);
            sandbox.stub(config, 'getToolPath').returns('/usr/bin/helm');
            sandbox.stub(helmExecutable, 'resolveHelmExecutableForExecution').rejects(new Error('WSL resolution failed'));
            const showError = sandbox.stub(vscode.window, 'showErrorMessage');
            if (rejectedNotification) {
                showError.rejects(new Error('notification failed'));
            } else {
                showError.returns(new Promise<vscode.MessageItem | undefined>(() => {}));
            }
            try {
                const result = await Promise.race([
                    invokeHelmV1Command('version'),
                    new Promise<'pending'>((resolve) => setImmediate(() => resolve('pending'))),
                ]);
                assert.deepStrictEqual(result, { code: -1, stdout: '', stderr: '' });
                sinon.assert.calledOnce(showError);
                assert.deepStrictEqual(showError.firstCall.args, ['Error: WSL resolution failed']);
            } finally {
                sandbox.restore();
            }
        });
    }

    test('preserves the public command-string contract', async () => {
        const api = apiVersion('v1');
        assert.strictEqual(api.available, true);
        assert.strictEqual(typeof (api.api as HelmV1).invokeCommand, 'function');
    });

    test('shares the selected guest kubeconfig with WSL Helm v1 while preserving WSLENV', async () => {
        const sandbox = sinon.createSandbox();
        sandbox.stub(config, 'getUseWsl').returns(true);
        sandbox.stub(config, 'getToolPath').returns('/usr/bin/helm');
        sandbox.stub(helmExecutable, 'resolveHelmExecutableForExecution').resolves({ path: '/usr/bin/helm' });
        sandbox.stub(shell, 'execOpts').returns({
            cwd: 'C:\\workspace',
            env: {
                SystemRoot: 'C:\\Windows',
                KUBECONFIG: '/home/user/.kube/selected',
                WSLENV: 'EXISTING/u:KUBECONFIG/p:OTHER',
            },
        });
        try {
            assert.deepStrictEqual(await helmExec.legacyHelmCommand(helmExec.EnsureMode.Silent), {
                prefix: ['/usr/bin/helm'],
                options: {
                    cwd: 'C:\\workspace',
                    env: {
                        SystemRoot: 'C:\\Windows',
                        KUBECONFIG: '/home/user/.kube/selected',
                        WSLENV: 'EXISTING/u:OTHER:KUBECONFIG/u',
                    },
                    wslExecutable: 'C:\\Windows\\System32\\wsl.exe',
                },
            });
        } finally {
            sandbox.restore();
        }
    });

    test('bounds and returns output from the isolated compatibility shell', async () => {
        const result = await executeLegacyShellCommand([process.execPath], `-p 1+1 && ${JSON.stringify(process.execPath)} -p 2+2`, {
            env: { ...process.env, ELECTRON_RUN_AS_NODE: '1' },
        });
        assert.deepStrictEqual(result, { code: 0, stdout: '2\n4\n', stderr: '' });
    });

    test('preserves a validated launcher alias as argv0 on POSIX', async function () {
        if (process.platform === 'win32') {
            this.skip();
        }
        const result = await executeLegacyShellCommand([process.execPath, '-p', 'process.argv0'], '', {
            argv0: 'validated-helm-alias',
            env: { ...process.env, ELECTRON_RUN_AS_NODE: '1' },
        });

        assert.strictEqual(result.code, 0);
        assert.strictEqual(result.stdout.trim(), 'validated-helm-alias');
    });

    test('keeps hostile POSIX launcher paths positional rather than shell syntax', async function () {
        if (process.platform === 'win32') { this.skip(); }
        const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'legacy-path-boundary-'));
        const executable = path.join(directory, 'node $(touch injected); \'" & literal');
        fs.symlinkSync(process.execPath, executable);
        try {
            const result = await executeLegacyShellCommand([executable, '-p', 'process.argv[1]'], '"literal value"', {
                cwd: directory,
                env: { ...process.env, ELECTRON_RUN_AS_NODE: '1' },
            });
            assert.strictEqual(result.code, 0, result.stderr);
            assert.strictEqual(result.stdout.trim(), 'literal value');
            assert.strictEqual(fs.existsSync(path.join(directory, 'injected')), false);
        } finally {
            fs.rmSync(directory, { recursive: true, force: true });
        }
    });

    test('does not leak shim environment changes into shell suffixes', async () => {
        const node = process.env.npm_node_execpath;
        assert.ok(node && path.isAbsolute(node));
        const environment = { ...process.env };
        delete environment.ELECTRON_RUN_AS_NODE;
        const expression = `process.env.ELECTRON_RUN_AS_NODE || 'unset'`;
        const suffixExecutable = process.platform === 'win32' ? `"${node}"` : JSON.stringify(node);
        const result = await executeLegacyShellCommand(
            [node, '-p', expression],
            `&& ${suffixExecutable} -p ${JSON.stringify(expression)}`,
            { argv0: 'validated-helm-alias', env: environment }
        );

        assert.strictEqual(result.code, 0);
        assert.deepStrictEqual(result.stdout.trim().split(/\r?\n/), ['unset', 'unset']);
    });

    test('parses escaped caller arguments only once for a Windows alias', async function () {
        if (process.platform !== 'win32') {
            this.skip();
        }
        const result = await executeLegacyShellCommand(
            [process.execPath, '-p', 'JSON.stringify(process.argv.slice(1))'],
            '-- --set url=a^&b pipe=a^|b redir=a^>b caret=a^^b',
            { argv0: 'validated-helm-alias', env: { ...process.env, ELECTRON_RUN_AS_NODE: '1' } }
        );
        assert.strictEqual(result.code, 0, result.stderr);
        assert.deepStrictEqual(JSON.parse(result.stdout), ['--set', 'url=a&b', 'pipe=a|b', 'redir=a>b', 'caret=a^b']);
    });

    test('preserves guest-shell interpretation for WSL command strings', async function () {
        if (process.platform === 'win32') {
            this.skip();
        }
        const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'legacy-wsl-'));
        const wsl = path.join(directory, 'wsl');
        fs.writeFileSync(wsl, '#!/bin/sh\n[ "$1" = "--exec" ] || exit 2\nshift\nexec "$@"\n', { mode: 0o755 });
        try {
            const result = await executeLegacyShellCommand(
                ['/usr/bin/printf', '<%s>\\n'],
                `get pods --namespace='team-a' --selector='app in (api,worker)'`,
                { env: process.env, wslExecutable: wsl }
            );

            assert.strictEqual(result.code, 0);
            assert.deepStrictEqual(result.stdout.trim().split('\n'), [
                '<get>', '<pods>', '<--namespace=team-a>', '<--selector=app in (api,worker)>',
            ]);
        } finally {
            fs.rmSync(directory, { recursive: true, force: true });
        }
    });

    test('fails closed for unsupported WSL guest shells', async function () {
        if (process.platform === 'win32') {
            this.skip();
        }
        const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'legacy-wsl-shell-'));
        const wsl = path.join(directory, 'wsl');
        const unsupported = path.join(directory, 'fish');
        const marker = path.join(directory, 'launched');
        fs.writeFileSync(wsl, '#!/bin/sh\n[ "$1" = "--exec" ] || exit 2\nshift\nexec "$@"\n', { mode: 0o755 });
        fs.writeFileSync(unsupported, `#!/bin/sh\ntouch ${JSON.stringify(marker)}\n`, { mode: 0o755 });
        try {
            const result = await executeLegacyShellCommand(
                ['/usr/bin/printf', '<%s>\\n'],
                'version',
                { env: { ...process.env, SHELL: unsupported }, wslExecutable: wsl }
            );

            assert.strictEqual(result.code, 126);
            assert.match(result.stderr, /Unsupported WSL shell/);
            assert.strictEqual(fs.existsSync(marker), false);
        } finally {
            fs.rmSync(directory, { recursive: true, force: true });
        }
    });

    test('returns immediately after reporting invoke failures', async () => {
        const sandbox = sinon.createSandbox();
        sandbox.stub(helmExec, 'legacyHelmCommand').resolves({ prefix: [], options: {} });
        const reportError = new Promise<vscode.MessageItem | undefined>(() => {});
        const showError = sandbox.stub(vscode.window, 'showErrorMessage').returns(reportError);
        try {
            const result = await Promise.race([
                invokeHelmV1Command('version'),
                new Promise<'pending'>((resolve) => setImmediate(() => resolve('pending'))),
            ]);
            assert.strictEqual(result, undefined);
            sinon.assert.calledOnce(showError);
        } finally {
            sandbox.restore();
        }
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
        sandbox.stub(process, 'env').value({ SystemRoot: 'C:\\Windows' });
        const spawn = sandbox.stub(childProcesses, 'spawn').returns(child as unknown as childProcesses.ChildProcess);

        try {
            const resultPromise = executeLegacyShellCommand(['C:\\Program Files\\Helm\\helm.exe'], 'version && echo ok', {
                env: { SystemRoot: 'C:\\Windows' },
                argv0: 'C:\\Tools\\helm-alias.exe',
            });
            child.emit('close', 0);

            assert.deepStrictEqual(await resultPromise, { code: 0, stdout: '', stderr: '' });
            const launch = JSON.parse(Buffer.from(spawn.firstCall.args[2]!.env!.VSCODE_KUBERNETES_JOB_CONFIG_0!, 'base64').toString());
            assert.strictEqual(launch.executable, 'C:\\Windows\\System32\\cmd.exe');
            assert.deepStrictEqual(launch.args, [
                '/d', '/v:off', '/s', '/c', '""%VSCODE_KUBERNETES_V1_ARG_0%" version && echo ok"',
            ]);
            assert.ok(launch.environment.includes('VSCODE_KUBERNETES_V1_ARG_0=C:\\Program Files\\Helm\\helm.exe\0'));
            assert.strictEqual(spawn.firstCall.args[2]?.shell, false);
            assert.strictEqual(launch.verbatim, true);
            assert.strictEqual(launch.retainDescendantOutput, true);
        } finally {
            sandbox.restore();
        }
    });

    test('escalates cleanup after the shell exits with a resistant descendant', async function () {
        this.timeout(15000);
        const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'helm-v1-cleanup-'));
        const marker = path.join(directory, 'helper.pid');
        let helperPid: number | undefined;
        let supervisor: childProcesses.ChildProcess | undefined;
        const operation = executeLegacyShellCommand(
            [process.execPath],
            process.platform === 'win32' ? `"${require.resolve('./fixtures/legacy-shell-process-tree')}" "${marker}"` :
                `${JSON.stringify(require.resolve('./fixtures/legacy-shell-process-tree'))} ${JSON.stringify(marker)}`,
            { env: { ...process.env, ELECTRON_RUN_AS_NODE: '1' }, onSpawn: (child) => { supervisor = child; } }
        );
        // Attach rejection handling immediately, including during the hand-off.
        const outcome = operation.then((result) => ({ result, error: undefined }), (error: unknown) => ({ result: undefined, error }));

        try {
            const deadline = Date.now() + 5000;
            while (!fs.existsSync(marker) || !fs.existsSync(marker + '.parent')) {
                assert.ok(Date.now() < deadline, 'legacy helper did not complete startup hand-off');
                await new Promise((resolve) => setTimeout(resolve, 20));
            }
            helperPid = Number(fs.readFileSync(marker, 'utf8'));
            assert.ok(Number.isInteger(helperPid) && helperPid > 0);
            await waitForProcessExit(Number(fs.readFileSync(marker + '.parent', 'utf8')));
            fs.writeFileSync(marker + '.release', 'emit');
            let timer: NodeJS.Timeout | undefined;
            try {
                const finished = await Promise.race([outcome, new Promise<never>((_resolve, reject) => {
                    timer = setTimeout(() => reject(new Error('Legacy output-limit cleanup did not complete.')), 5000);
                })]);
                assert.match(String(finished.error), /output exceeded/);
            } finally { if (timer) { clearTimeout(timer); } }
            await waitForProcessExit(helperPid);
        } finally {
            if (supervisor) { await terminateProcessTree(supervisor); }
            if (!helperPid && fs.existsSync(marker)) { helperPid = Number(fs.readFileSync(marker, 'utf8')); }
            if (helperPid && isProcessRunning(helperPid)) {
                process.kill(helperPid, 'SIGKILL');
                await waitForProcessExit(helperPid);
            }
            await outcome;
            await fs.promises.rm(directory, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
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
