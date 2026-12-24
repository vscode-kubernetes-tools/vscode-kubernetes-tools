import * as assert from 'assert';
import { executeCommand, executeCommandPiped, snapPipeInvocation, spawnCommand, terminateProcessTree } from '../../src/process';
import * as sinon from 'sinon';
import childProcesses = require('child_process');
import { EventEmitter } from 'events';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';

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
            child.emit('close', 0);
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

    test('owns a Windows job supervisor and keeps target values out of launcher source', async () => {
        const sandbox = sinon.createSandbox();
        const child = Object.assign(new EventEmitter(), { pid: 424242, exitCode: null, signalCode: null, kill: sandbox.stub() });
        sandbox.stub(process, 'platform').value('win32');
        sandbox.stub(process, 'env').value({ SystemRoot: 'C:\\Windows' });
        const spawn = sandbox.stub(childProcesses, 'spawn').returns(child as unknown as childProcesses.ChildProcess);
        try {
            const args = ['$(marker); & hostile', 'quote"', 'trailing\\'];
            spawnCommand({ executable: 'C:\\Tools\\kubectl.exe', args, env: { KUBECONFIG: 'selected' } }, true);
            const cleanup = terminateProcessTree(child as unknown as childProcesses.ChildProcess);
            let completed = false;
            void cleanup.then(() => { completed = true; });
            await new Promise<void>((resolve) => setImmediate(resolve));
            assert.strictEqual(completed, false);
            child.emit('close', 1, null);
            await cleanup;
            await terminateProcessTree(child as unknown as childProcesses.ChildProcess);
            assert.strictEqual(spawn.firstCall.args[0], 'C:\\Windows\\System32\\WindowsPowerShell\\v1.0\\powershell.exe');
            const source = Buffer.from((spawn.firstCall.args[1] as string[])[4], 'base64').toString('utf16le');
            assert.ok(!source.includes(args[0]));
            const config = JSON.parse(Buffer.from(spawn.firstCall.args[2]!.env!.VSCODE_KUBERNETES_JOB_CONFIG_0!, 'base64').toString());
            assert.deepStrictEqual(config.args, args);
            assert.strictEqual(config.environment, 'KUBECONFIG=selected\0\0');
            assert.strictEqual(config.retainDescendantOutput, false);
            assert.strictEqual(spawn.firstCall.args[2]?.shell, false);
            sinon.assert.calledOnce(child.kill);
            sinon.assert.calledOnce(spawn);
        } finally {
            sandbox.restore();
        }
    });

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

    test('owned POSIX escalation waits for close after SIGKILL', async () => {
        const sandbox = sinon.createSandbox();
        const clock = sandbox.useFakeTimers();
        const child = Object.assign(new EventEmitter(), { pid: 424242, exitCode: null, signalCode: null, kill: sandbox.stub() });
        sandbox.stub(process, 'platform').value('linux');
        sandbox.stub(childProcesses, 'spawn').returns(child as unknown as childProcesses.ChildProcess);
        const kill = sandbox.stub(process, 'kill').returns(true);
        try {
            const owned = spawnCommand({ executable: '/tool', args: [] }, true);
            let completed = false;
            const cleanup = terminateProcessTree(owned).then(() => { completed = true; });
            await clock.tickAsync(2000);
            sinon.assert.calledWithExactly(kill, -424242, 'SIGKILL');
            assert.strictEqual(completed, false);
            child.emit('close', null, 'SIGKILL');
            await cleanup;
            assert.strictEqual(child.listenerCount('close'), 0);
        } finally { sandbox.restore(); }
    });

    test('pipeline destination throw waits for source cleanup and owns pending source errors', async () => {
        const sandbox = sinon.createSandbox();
        const source = Object.assign(new EventEmitter(), { exitCode: null, signalCode: null, kill: sandbox.stub().returns(true) });
        sandbox.stub(process, 'platform').value('linux');
        const spawn = sandbox.stub(childProcesses, 'spawn');
        spawn.onFirstCall().returns(source as unknown as childProcesses.ChildProcess);
        spawn.onSecondCall().throws(new Error('destination launch failed'));
        try {
            let settled = false;
            const outcome = executeCommandPiped({ executable: '/source', args: [] }, { executable: '/destination', args: [] }, undefined, undefined, new AbortController().signal)
                .then(() => { settled = true; return undefined; }, (error: Error) => { settled = true; return error; });
            source.emit('error', new Error('late source failure'));
            await new Promise<void>((resolve) => setImmediate(resolve));
            assert.strictEqual(settled, false);
            source.emit('close', null);
            assert.match((await outcome)!.message, /destination launch failed/);
            sinon.assert.calledOnce(source.kill);
        } finally { sandbox.restore(); }
    });

    test('reports incomplete group cleanup when an exited leader never closes its pipes', async () => {
        const sandbox = sinon.createSandbox();
        const clock = sandbox.useFakeTimers();
        const child = Object.assign(new EventEmitter(), { pid: 424242, exitCode: 0, signalCode: null, kill: sandbox.stub() });
        sandbox.stub(process, 'platform').value('linux');
        sandbox.stub(childProcesses, 'spawn').returns(child as unknown as childProcesses.ChildProcess);
        const kill = sandbox.stub(process, 'kill').throws(Object.assign(new Error('gone'), { code: 'ESRCH' }));
        try {
            const owned = spawnCommand({ executable: '/tool', args: [] }, true);
            const cleanup = terminateProcessTree(owned);
            const checked = assert.rejects(cleanup, /cleanup timed out waiting for close/);
            await clock.tickAsync(2000);
            await checked;
            assert.strictEqual(terminateProcessTree(owned), cleanup);
            sinon.assert.calledOnceWithExactly(kill, -424242, 'SIGTERM');
            child.emit('close', 0);
            assert.strictEqual(child.listenerCount('close'), 0);
        } finally { sandbox.restore(); }
    });

    test('Windows pipeline resolution failure terminates the already started supervisor', async function () {
        if (process.platform !== 'win32') { this.skip(); }
        this.timeout(15000);
        const spawn = sinon.spy(childProcesses, 'spawn');
        try {
            await assert.rejects(executeCommandPiped({
                executable: process.execPath,
                args: ['-e', 'setInterval(()=>{},1000)'],
                env: { ...process.env, ELECTRON_RUN_AS_NODE: '1' },
            }, { executable: `missing-pipeline-target-${process.pid}`, args: [], env: { PATH: '' } },
            undefined, undefined, new AbortController().signal), /Unable to resolve Windows executable/);
            const source = spawn.firstCall.returnValue;
            assert.ok(source.exitCode !== null || source.signalCode !== null);
            sinon.assert.calledOnce(spawn);
        } finally {
            if (spawn.firstCall) { await terminateProcessTree(spawn.firstCall.returnValue); }
            spawn.restore();
        }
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

    test('preserves argv, stdin and environment through an owned launcher', async function () {
        this.timeout(15000);
        const args = ['space value', '', 'quote"and\\', 'trailing\\', '$(literal);&%PATH%'];
        const input = 'stdin\n"$literal"';
        const result = await executeCommand({
            executable: process.execPath,
            args: ['-e', 'let s="";process.stdin.on("data",c=>s+=c);process.stdin.on("end",()=>console.log(JSON.stringify({args:process.argv.slice(1),input:s,env:process.env.JOB_TEST_VALUE})))', '--', ...args],
            env: { ...process.env, ELECTRON_RUN_AS_NODE: '1', JOB_TEST_VALUE: 'literal & value' },
        }, input, undefined, new AbortController().signal);
        assert.strictEqual(result.code, 0, result.stderr);
        assert.strictEqual(result.stderr, '', 'supervisor progress must not pollute target stderr');
        assert.deepStrictEqual(JSON.parse(result.stdout), { args, input, env: 'literal & value' });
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

    for (const mode of ['redirect-exit', 'pipe-exit']) {
    test(`Windows target completion does not wait for a persistent helper (${mode})`, async function () {
        if (process.platform !== 'win32') { this.skip(); }
        this.timeout(15000);
        const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'job-output-completion-'));
        const marker = path.join(directory, 'helper.pid');
        const cancellation = new AbortController();
        const timer = setTimeout(() => cancellation.abort(), 10000);
        let helper: number | undefined;
        try {
            const result = await executeCommand({
                executable: process.execPath,
                args: [require.resolve('./fixtures/port-forward-process-tree'), marker, mode],
                env: { ...process.env, ELECTRON_RUN_AS_NODE: '1' },
            }, undefined, undefined, cancellation.signal);
            assert.strictEqual(result.code, 7, result.stderr);
            assert.strictEqual(result.stdout, 'target complete\n');
            assert.strictEqual(result.stderr, '');
            helper = Number(fs.readFileSync(marker, 'utf8'));
            const deadline = Date.now() + 3000;
            while (true) {
                try { process.kill(helper, 0); } catch (error) {
                    assert.strictEqual((error as NodeJS.ErrnoException).code, 'ESRCH');
                    break;
                }
                assert.ok(Date.now() < deadline, 'owned helper survived target/output completion');
                await new Promise((resolve) => setTimeout(resolve, 20));
            }
        } finally {
            clearTimeout(timer);
            cancellation.abort();
            if (!helper && fs.existsSync(marker)) { helper = Number(fs.readFileSync(marker, 'utf8')); }
            if (helper) { try { process.kill(helper, 'SIGKILL'); } catch { /* already gone */ } }
            fs.rmSync(directory, { recursive: true, force: true });
        }
    });
    }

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
