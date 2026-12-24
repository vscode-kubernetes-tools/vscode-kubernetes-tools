import * as assert from 'assert';
import { executeCommand, executeCommandPiped, snapPipeInvocation, spawnCommand, terminateProcessTree } from '../../src/process';
import * as sinon from 'sinon';
import childProcesses = require('child_process');
import { EventEmitter } from 'events';

suite('Process security', () => {
    test('only signals owned groups and stops escalation once the group is gone', async () => {
        const sandbox = sinon.createSandbox();
        const clock = sandbox.useFakeTimers({ shouldClearNativeTimers: true });
        const child = Object.assign(new EventEmitter(), { pid: 424242, exitCode: 0, signalCode: null, kill: sandbox.stub() });
        sandbox.stub(process, 'platform').value('linux');
        const spawn = sandbox.stub(childProcesses, 'spawn').returns(child as unknown as childProcesses.ChildProcess);
        const kill = sandbox.stub(process, 'kill').throws(Object.assign(new Error('gone'), { code: 'ESRCH' }));
        try {
            spawnCommand({ executable: '/bin/true', args: [] }, true);
            assert.strictEqual(spawn.firstCall.args[2]?.detached, true);
            await terminateProcessTree(child as unknown as childProcesses.ChildProcess);
            await clock.tickAsync(5000);
            await terminateProcessTree(child as unknown as childProcesses.ChildProcess);
            sinon.assert.calledOnceWithExactly(kill, -424242, 'SIGTERM');
            sinon.assert.notCalled(child.kill);
            const unowned = Object.assign(new EventEmitter(), { pid: 12345, exitCode: 0, signalCode: null, kill: sandbox.stub() });
            await terminateProcessTree(unowned as unknown as childProcesses.ChildProcess);
            sinon.assert.calledOnce(kill);
        } finally {
            sandbox.restore();
        }
    });

    test('uses the pinned taskkill executable for owned Windows trees', async () => {
        const sandbox = sinon.createSandbox();
        const child = Object.assign(new EventEmitter(), { pid: 424242, exitCode: null, signalCode: null, kill: sandbox.stub() });
        const terminator = Object.assign(new EventEmitter(), { kill: sandbox.stub() });
        sandbox.stub(process, 'platform').value('win32');
        const spawn = sandbox.stub(childProcesses, 'spawn');
        spawn.onFirstCall().returns(child as unknown as childProcesses.ChildProcess);
        spawn.onSecondCall().returns(terminator as unknown as childProcesses.ChildProcess);
        try {
            spawnCommand({ executable: 'C:\\Tools\\kubectl.exe', args: [], env: { SystemRoot: 'C:\\Windows' } }, true);
            const cleanup = terminateProcessTree(child as unknown as childProcesses.ChildProcess);
            let completed = false;
            void cleanup.then(() => { completed = true; });
            terminator.emit('close', 0);
            await new Promise<void>((resolve) => setImmediate(resolve));
            assert.strictEqual(completed, false, 'taskkill completion must not substitute for target exit');
            child.emit('exit', 1, null);
            await cleanup;
            await terminateProcessTree(child as unknown as childProcesses.ChildProcess);
            assert.strictEqual(child.listenerCount('exit'), 0);

            assert.strictEqual(spawn.firstCall.args[2]?.detached, undefined);
            assert.strictEqual(spawn.secondCall.args[0], 'C:\\Windows\\System32\\taskkill.exe');
            assert.deepStrictEqual(spawn.secondCall.args[1], ['/PID', '424242', '/T', '/F']);
            assert.deepStrictEqual(spawn.secondCall.args[2], {
                env: { SystemRoot: 'C:\\Windows' },
                shell: false,
                stdio: 'ignore',
                windowsHide: true,
            });
            sinon.assert.notCalled(child.kill);
            sinon.assert.calledTwice(spawn);
        } finally {
            sandbox.restore();
        }
    });

    for (const exited of [true, false]) {
        test(`Windows cleanup ${exited ? 'accepts an already observed target exit' : 'bounds the wait for a missing target exit'}`, async () => {
            const sandbox = sinon.createSandbox();
            const clock = sandbox.useFakeTimers();
            const child = Object.assign(new EventEmitter(), { pid: 424242, exitCode: null as number | null, signalCode: null, kill: sandbox.stub() });
            const terminator = Object.assign(new EventEmitter(), { kill: sandbox.stub() });
            sandbox.stub(process, 'platform').value('win32');
            const spawn = sandbox.stub(childProcesses, 'spawn');
            spawn.onFirstCall().returns(child as unknown as childProcesses.ChildProcess);
            spawn.onSecondCall().returns(terminator as unknown as childProcesses.ChildProcess);
            try {
                spawnCommand({ executable: 'C:\\Tools\\kubectl.exe', args: [], env: { SystemRoot: 'C:\\Windows' } }, true);
                const cleanup = terminateProcessTree(child as unknown as childProcesses.ChildProcess);
                if (exited) {
                    child.exitCode = 1;
                    child.emit('exit', 1, null);
                }
                const checked = exited ? cleanup : assert.rejects(cleanup, /Timed out waiting for the Windows process/);
                terminator.emit('close', 0);
                await clock.tickAsync(5000);
                await checked;
                assert.strictEqual(child.listenerCount('exit'), 0);
                sinon.assert.notCalled(child.kill);
                sinon.assert.calledTwice(spawn);
            } finally {
                sandbox.restore();
            }
        });
    }

    test('passes hostile values as exact arguments without a shell', async () => {
        const values = [
            'plain value',
            '$(printf substituted)',
            '`printf substituted`',
            '; printf semicolon',
            '&& printf and',
            '| printf pipe',
            '> local-file',
            '%PATH%',
            '!COMSPEC!',
            'quote"single\'backslash\\',
            'line\ncarriage\rreturn',
        ];
        const result = await executeCommand({
            executable: process.execPath,
            args: ['-e', 'process.stdout.write(JSON.stringify(process.argv.slice(1)))', '--', ...values],
        });

        assert.strictEqual(result.code, 0);
        assert.strictEqual(result.stderr, '');
        assert.deepStrictEqual(JSON.parse(result.stdout), values);
    });

    test('cancels a running foreground probe and waits for process cleanup', async () => {
        const controller = new AbortController();
        let child: childProcesses.ChildProcess | undefined;
        const result = executeCommand({
            executable: process.execPath,
            args: ['-e', 'process.stdout.write("ready");setInterval(()=>{},1000)'],
            env: { ...process.env, ELECTRON_RUN_AS_NODE: '1' },
        }, undefined, (process) => {
            child = process;
            process.stdout!.once('data', () => controller.abort());
        }, controller.signal);
        try {
            await assert.rejects(result, /Command cancelled/);
            assert.ok(child);
            assert.ok(child.exitCode !== null || child.signalCode !== null);
        } finally {
            if (child) { await terminateProcessTree(child); }
        }
    });

    test('does not spawn a foreground probe or pipeline after cancellation', async () => {
        const controller = new AbortController();
        controller.abort();
        const spawn = sinon.stub(childProcesses, 'spawn');
        try {
            const invocation = { executable: process.execPath, args: [] };
            await assert.rejects(executeCommand(invocation, undefined, undefined, controller.signal), /Command cancelled/);
            await assert.rejects(executeCommandPiped(invocation, invocation, undefined, undefined, controller.signal), /Command cancelled/);
            sinon.assert.notCalled(spawn);
        } finally {
            spawn.restore();
        }
    });

    test('passes stdin as data', async () => {
        const input = 'stdin; $(marker) & %PATH%\n';
        const result = await executeCommand({
            executable: process.execPath,
            args: ['-e', 'let value="";process.stdin.on("data",c=>value+=c);process.stdin.on("end",()=>process.stdout.write(value))'],
        }, input);

        assert.strictEqual(result.stdout, input);
    });

    test('preserves an executable alias through argv0', async () => {
        const child = spawnCommand({
            executable: process.execPath,
            argv0: '/external/bin/git',
            args: ['-e', 'process.stdout.write(process.argv0)'],
        });
        const output: Buffer[] = [];
        child.stdout?.on('data', (data: Buffer) => output.push(data));
        await new Promise<void>((resolve, reject) => {
            child.once('error', reject);
            child.once('close', (code) => code === 0 ? resolve() : reject(new Error(`Exited with ${code}`)));
        });

        assert.strictEqual(Buffer.concat(output).toString('utf8'), '/external/bin/git');
    });

    test('does not report a signal-terminated pipeline source as successful', async () => {
        const result = await executeCommandPiped(
            {
                executable: process.execPath,
                args: ['-e', 'process.kill(process.pid, "SIGTERM")'],
            },
            {
                executable: process.execPath,
                args: ['-e', 'process.stdin.pipe(process.stdout)'],
            }
        );

        assert.notStrictEqual(result.code, 0);
    });

    test('keeps the Snap pipeline destination inside WSL', () => {
        assert.deepStrictEqual(snapPipeInvocation({
            executable: 'C:\\Windows\\System32\\wsl.exe',
            args: ['--exec', '/usr/bin/kubectl', 'get', 'pods'],
            cwd: '/workspace',
            env: { PATH: '/usr/bin' },
        }, true, 'C:\\Windows\\System32\\wsl.exe'), {
            executable: 'C:\\Windows\\System32\\wsl.exe',
            args: ['--exec', 'cat'],
            cwd: '/workspace',
            env: { PATH: '/usr/bin' },
        });
    });
});
