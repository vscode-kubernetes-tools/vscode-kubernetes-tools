import * as assert from 'assert';
import * as kubernetes from '@kubernetes/client-node';
import * as sinon from 'sinon';
import * as kubeconfig from '../../../../src/components/kubectl/kubeconfig';
import { WatchManager } from '../../../../src/components/kubectl/watch';

suite('WatchManager', () => {
    const sandbox = sinon.createSandbox();
    teardown(() => sandbox.restore());

    test('a manually selected watch remains retryable after load and connection failures', async () => {
        const load = sandbox.stub(kubeconfig, 'loadKubeconfig').resolves(new kubernetes.KubeConfig());
        const watch = sandbox.stub(kubernetes.Watch.prototype, 'watch').callsFake(async () => new AbortController());
        const manager = new WatchManager();
        const start = () => manager.addWatch('pods', async () => '/pods', sinon.spy());
        await start();
        manager.removeWatch('pods');

        load.onSecondCall().rejects(new Error('load failed'));
        await start();
        assert.ok(manager.existsWatch('pods'));

        await start();
        watch.secondCall.args[3](new Error('connection failed'));
        assert.ok(manager.existsWatch('pods'));
        await start();
        sinon.assert.calledThrice(watch);
        manager.clear();
        assert.strictEqual(manager.existsWatch('pods'), false);
    });

    test('clear cancels a watch that is still resolving its API URI', async () => {
        const load = sandbox.stub(kubeconfig, 'loadKubeconfig').resolves(new kubernetes.KubeConfig());
        const uri = sinon.promise<string>();
        const manager = new WatchManager();
        const pending = manager.addWatch('pods', () => uri, sinon.spy());
        manager.clear();
        uri.resolve('/old-namespace/pods');
        await pending;
        sinon.assert.notCalled(load);
    });

    test('clear prevents a pending kubeconfig load from starting a watch', async () => {
        const started = sinon.promise<void>();
        const load = sinon.promise<kubernetes.KubeConfig>();
        sandbox.stub(kubeconfig, 'loadKubeconfig').callsFake(() => {
            started.resolve(undefined);
            return load;
        });
        const watch = sandbox.stub(kubernetes.Watch.prototype, 'watch');
        const manager = new WatchManager();
        const pending = manager.addWatch('pods', async () => '/pods', sinon.spy());
        await started;
        manager.clear();
        load.resolve(new kubernetes.KubeConfig());
        await pending;
        sinon.assert.notCalled(watch);
        assert.strictEqual(manager.existsWatch('pods'), false);
    });

    test('clear aborts a late request without disturbing its replacement', async () => {
        sandbox.stub(kubeconfig, 'loadKubeconfig').resolves(new kubernetes.KubeConfig());
        const started = sinon.promise<void>();
        const pending = sinon.promise<AbortController>();
        const watch = sandbox.stub(kubernetes.Watch.prototype, 'watch');
        watch.onFirstCall().callsFake(() => {
            started.resolve(undefined);
            return pending;
        });
        const replacement = new AbortController();
        watch.onSecondCall().resolves(replacement);
        const manager = new WatchManager();
        const callback = sinon.spy();
        const first = manager.addWatch('pods', async () => '/pods', callback);
        await started;
        manager.clear();
        await manager.addWatch('pods', async () => '/pods', callback);
        watch.firstCall.args[2]('ADDED', {});
        watch.firstCall.args[3]({ name: 'ECONNRESET' });
        const stale = new AbortController();
        pending.resolve(stale);
        await first;
        sinon.assert.notCalled(callback);
        sinon.assert.calledTwice(watch);
        assert.ok(stale.signal.aborted);
        assert.ok(!replacement.signal.aborted);
        manager.clear();
        assert.ok(replacement.signal.aborted);
    });
});
