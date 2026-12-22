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
        ] as const) {
            assert.strictEqual(await (api as KubectlV1).portForward(pod, namespace, local, remote), undefined);
        }

        sinon.assert.notCalled(spawnCommandArgs);
    });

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

    test('passes valid port-forward values as exact arguments', async () => {
        const child = childProcess();
        const spawnCommandArgs = sinon.stub().resolves({ resultKind: 'exec-child-process-started', childProcess: child });
        const api = impl({ spawnCommandArgs } as unknown as Kubectl, {} as PortForwardStatusBarManager);
        const result = api.portForward('api-0', 'team-a', 9000, 80);
        child.stdout.write('Forwarding from 127.0.');
        child.stdout.write('0.1:9000 -> 80\n');

        assert.ok(await result);
        sinon.assert.calledOnceWithExactly(spawnCommandArgs, ['port-forward', 'api-0', '9000:80', '--namespace', 'team-a'], undefined, true);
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
        sinon.assert.calledOnceWithExactly(spawnCommandArgs, ['port-forward', 'api-0', '9000:80'], undefined, true);
    });

    test('preserves local port zero for automatic allocation', async () => {
        const child = childProcess();
        const spawnCommandArgs = sinon.stub().resolves({ resultKind: 'exec-child-process-started', childProcess: child });
        const api = impl({ spawnCommandArgs } as unknown as Kubectl, {} as PortForwardStatusBarManager);
        const result = api.portForward('api-0', 'default', 0, 80);
        child.stdout.write('Forwarding from 127.0.0.1:49152 -> 80\n');

        assert.ok(await result);
        sinon.assert.calledOnceWithExactly(spawnCommandArgs, ['port-forward', 'api-0', '0:80', '--namespace', 'default'], undefined, true);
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
