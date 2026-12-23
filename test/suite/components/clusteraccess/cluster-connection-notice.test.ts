import * as sinon from 'sinon';
import * as vscode from 'vscode';
import { KubeConfig } from '@kubernetes/client-node';
import {
    OPEN_SETTING_ACTION, SWITCH_ACTION, showClusterConnectionNotice
} from '../../../../src/components/clusteraccess/cluster-connection-notice';
import * as config from '../../../../src/components/config/config';
import * as kubeconfig from '../../../../src/components/kubectl/kubeconfig';

function kubeconfigWithUser(user: object): KubeConfig {
    const result = new KubeConfig();
    result.loadFromString(JSON.stringify({
        'current-context': 'dev',
        clusters: [{ name: 'dev-cluster', cluster: { server: 'https://dev.example' } }],
        contexts: [{ name: 'dev', context: { cluster: 'dev-cluster', user: 'dev-user' } }],
        users: [{ name: 'dev-user', user }],
    }));
    return result;
}

const EXEC_USER = { exec: { command: 'kubelogin', args: ['get-token'] } };
const TOKEN_USER = { token: 'REDACTED' };

suite('On-demand cluster connection: one-time notice', () => {
    let sandbox: sinon.SinonSandbox;
    let state: Map<string, unknown>;
    let context: vscode.ExtensionContext;
    let loadKubeconfig: sinon.SinonStub;
    let info: sinon.SinonStub;
    let setOnDemand: sinon.SinonStub;
    let executeCommand: sinon.SinonStub;

    async function run(): Promise<void> {
        await showClusterConnectionNotice(context);
    }

    setup(() => {
        sandbox = sinon.createSandbox();
        state = new Map();
        context = {
            globalState: {
                get: (key: string) => state.get(key),
                update: async (key: string, value: unknown) => { state.set(key, value); },
                setKeysForSync: sandbox.stub(),
            },
        } as unknown as vscode.ExtensionContext;
        loadKubeconfig = sandbox.stub(kubeconfig, 'loadKubeconfig');
        info = sandbox.stub(vscode.window, 'showInformationMessage').resolves(undefined);
        setOnDemand = sandbox.stub(config, 'setOnDemandClusterConnection').resolves();
        executeCommand = sandbox.stub(vscode.commands, 'executeCommand').resolves();
        sandbox.stub(config, 'isClusterConnectionConfigured').returns(false);
    });
    teardown(() => sandbox.restore());

    test('shows once when the current context signs in with a credential plugin', async () => {
        loadKubeconfig.resolves(kubeconfigWithUser(EXEC_USER));

        await run();
        await run();

        sinon.assert.calledOnce(loadKubeconfig);
        sinon.assert.calledOnceWithExactly(info, sinon.match.string, SWITCH_ACTION, OPEN_SETTING_ACTION);
        sinon.assert.notCalled(context.globalState.setKeysForSync as sinon.SinonStub);
    });

    test('switches to on-demand when chosen', async () => {
        loadKubeconfig.resolves(kubeconfigWithUser(EXEC_USER));
        info.resolves(SWITCH_ACTION);

        await run();

        sinon.assert.calledOnce(setOnDemand);
        sinon.assert.notCalled(executeCommand);
    });

    test('opens the setting when chosen', async () => {
        loadKubeconfig.resolves(kubeconfigWithUser(EXEC_USER));
        info.resolves(OPEN_SETTING_ACTION);

        await run();

        sinon.assert.calledOnceWithExactly(executeCommand, 'workbench.action.openSettings', config.CLUSTER_CONNECTION_SETTING);
        sinon.assert.notCalled(setOnDemand);
    });

    test('still offers the notice after switching from token to exec authentication', async () => {
        loadKubeconfig.resolves(kubeconfigWithUser(TOKEN_USER));

        await run();
        sinon.assert.notCalled(info);
        loadKubeconfig.resolves(kubeconfigWithUser(EXEC_USER));
        await run();
        sinon.assert.calledOnce(info);
    });

    test('does nothing when the user has already chosen a cluster connection mode', async () => {
        (config.isClusterConnectionConfigured as sinon.SinonStub).returns(true);

        await run();

        sinon.assert.notCalled(loadKubeconfig);
        sinon.assert.notCalled(info);
    });

    test('checks again next time if the kubeconfig cannot be read', async () => {
        loadKubeconfig.rejects(new Error('unreadable'));
        await run().catch(() => undefined);
        loadKubeconfig.resolves(kubeconfigWithUser(EXEC_USER));
        await run();

        sinon.assert.calledOnce(info);
    });
});
