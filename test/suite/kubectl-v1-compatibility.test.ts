import * as assert from 'assert';
import * as sinon from 'sinon';
import * as vscode from 'vscode';
import { EventEmitter } from 'events';
import { PassThrough } from 'stream';
import { impl } from '../../src/api/implementation/kubectl/v1';
import { KubectlV1 } from '../../src/api/contract/kubectl/v1';
import type { Kubectl } from '../../src/kubectl';
import type { PortForwardStatusBarManager } from '../../src/components/kubectl/port-forward-ui';
import { monitorForAuthPrompt } from '../../src/shell';
import type { ChildProcess } from '../../src/process';
import { kubeChannel } from '../../src/kubeChannel';

suite('Kubectl v1 compatibility', () => {
    let sandbox: sinon.SinonSandbox;

    setup(() => {
        sandbox = sinon.createSandbox();
        sandbox.stub(vscode.window, 'showErrorMessage').resolves(undefined);
    });

    teardown(() => sandbox.restore());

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
        sinon.assert.calledOnceWithExactly(spawnCommandArgs, ['port-forward', 'api-0', '9000:80', '--namespace', 'team-a'], sinon.match.func);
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
        sinon.assert.calledOnceWithExactly(spawnCommandArgs, ['port-forward', 'api-0', '9000:80'], sinon.match.func);
    });

    test('preserves local port zero for automatic allocation', async () => {
        const child = childProcess();
        const spawnCommandArgs = sinon.stub().resolves({ resultKind: 'exec-child-process-started', childProcess: child });
        const api = impl({ spawnCommandArgs } as unknown as Kubectl, {} as PortForwardStatusBarManager);
        const result = api.portForward('api-0', 'default', 0, 80);
        child.stdout.write('Forwarding from 127.0.0.1:49152 -> 80\n');

        assert.ok(await result);
        sinon.assert.calledOnceWithExactly(spawnCommandArgs, ['port-forward', 'api-0', '0:80', '--namespace', 'default'], sinon.match.func);
    });

    test('uses a bounded device-code authentication deadline', async () => {
        const clock = sandbox.useFakeTimers({ shouldClearNativeTimers: true });
        const child = childProcess();
        let reportAuthPrompt: (() => void) | undefined;
        const spawnCommandArgs = sinon.stub().callsFake(async (_args, onAuthPrompt?: () => void) => {
            reportAuthPrompt = onAuthPrompt;
            return { resultKind: 'exec-child-process-started', childProcess: child };
        });
        const api = impl({ spawnCommandArgs } as unknown as Kubectl, {} as PortForwardStatusBarManager);
        const result = api.portForward('api-0', 'default', 9000, 80);

        await clock.tickAsync(10000);
        assert.ok(reportAuthPrompt);
        reportAuthPrompt();
        await clock.tickAsync(5001);
        sinon.assert.notCalled(child.kill);
        await clock.tickAsync(15 * 60 * 1000 - 5002);
        sinon.assert.notCalled(child.kill);
        child.kill.callsFake(() => { child.emit('close', null); return true; });
        await clock.tickAsync(1);

        assert.strictEqual(await result, undefined);
        sinon.assert.calledOnce(child.kill);
    });

    test('terminates a port-forward process that never becomes ready', async () => {
        const clock = sandbox.useFakeTimers({ shouldClearNativeTimers: true });
        const child = childProcess();
        child.kill.callsFake(() => { child.emit('close', null); return true; });
        const spawnCommandArgs = sinon.stub().resolves({ resultKind: 'exec-child-process-started', childProcess: child });
        const api = impl({ spawnCommandArgs } as unknown as Kubectl, {} as PortForwardStatusBarManager);
        const result = api.portForward('api-0', 'team-a', 9000, 80);

        await clock.tickAsync(15001);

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
            await clock.tickAsync(15 * 60 * 1000 - 5001);
            assert.strictEqual(await result, undefined);
            sinon.assert.calledOnce(child.kill);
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
