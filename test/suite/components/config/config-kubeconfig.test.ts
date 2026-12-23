import * as assert from 'assert';
import * as os from 'os';
import * as sinon from 'sinon';
import * as vscode from 'vscode';
import * as config from '../../../../src/components/config/config';

interface MockScopeStore {
    globalValue?: Record<string, any>;
    workspaceValue?: Record<string, any>;
    workspaceFolderValue?: Record<string, any>;
}

function stubVsKubernetesConfig(sandbox: sinon.SinonSandbox, store: MockScopeStore) {
    const updateCalls: Array<{ value: Record<string, any>; target: vscode.ConfigurationTarget }> = [];

    const readMerged = (): Record<string, any> => ({
        ...(store.globalValue || {}),
        ...(store.workspaceValue || {}),
        ...(store.workspaceFolderValue || {}),
    });

    sandbox.stub(vscode.workspace, 'getConfiguration').callsFake((section?: string) => {
        if (section === 'vs-kubernetes') {
            return readMerged() as unknown as vscode.WorkspaceConfiguration;
        }
        return {
            inspect: (key: string) => key === 'vs-kubernetes' ? {
                key,
                globalValue: store.globalValue,
                workspaceValue: store.workspaceValue,
                workspaceFolderValue: store.workspaceFolderValue,
            } : undefined,
            update: async (key: string, value: any, target?: vscode.ConfigurationTarget) => {
                assert.strictEqual(key, 'vs-kubernetes');
                updateCalls.push({ value, target: target! });
                if (target === vscode.ConfigurationTarget.Global) {
                    store.globalValue = value;
                } else if (target === vscode.ConfigurationTarget.Workspace) {
                    store.workspaceValue = value;
                } else if (target === vscode.ConfigurationTarget.WorkspaceFolder) {
                    store.workspaceFolderValue = value;
                }
            },
            get: (_key: string, defaultValue?: any) => defaultValue,
        } as unknown as vscode.WorkspaceConfiguration;
    });

    return { updateCalls };
}

suite("Config kubeconfig settings", () => {
    let sandbox: sinon.SinonSandbox;

    setup(() => {
        sandbox = sinon.createSandbox();
    });

    teardown(() => {
        sandbox.restore();
    });

    test("getKnownKubeconfigs labels entries with resolved paths without mutating settings", () => {
        const entries = ['${userHome}/.kube/dev', '/etc/kube/prod'];
        stubVsKubernetesConfig(sandbox, { globalValue: { 'vs-kubernetes.knownKubeconfigs': entries } });

        assert.deepStrictEqual(config.getKnownKubeconfigs(), [
            { label: `${os.homedir()}/.kube/dev`, entry: '${userHome}/.kube/dev' },
            { label: '/etc/kube/prod', entry: '/etc/kube/prod' },
        ]);
        assert.deepStrictEqual(entries, ['${userHome}/.kube/dev', '/etc/kube/prod']);
    });

    test("adding and removing known kubeconfigs preserves other entries and skips scopes without the setting", async () => {
        const entries = ['${userHome}/.kube/keep', '${userHome}/.kube/remove'];
        const store: MockScopeStore = {
            globalValue: { 'vs-kubernetes.knownKubeconfigs': entries },
            workspaceValue: { 'vs-kubernetes.outputFormat': 'json' },
        };
        const { updateCalls } = stubVsKubernetesConfig(sandbox, store);

        await config.addKnownKubeconfig('/etc/kube/new');
        await config.removeKnownKubeconfig('${userHome}/.kube/remove');

        assert.deepStrictEqual(store.globalValue!['vs-kubernetes.knownKubeconfigs'], ['${userHome}/.kube/keep', '/etc/kube/new']);
        assert.deepStrictEqual(entries, ['${userHome}/.kube/keep', '${userHome}/.kube/remove']);
        assert.deepStrictEqual(updateCalls.map((call) => call.target), [vscode.ConfigurationTarget.Global, vscode.ConfigurationTarget.Global]);
    });

    test("setActiveKubeconfig updates workspace scope even when workspace value is empty string", async () => {
        const store: MockScopeStore = {
            globalValue: { 'vs-kubernetes.kubeconfig': '/old/global' },
            workspaceValue: { 'vs-kubernetes.kubeconfig': '' },
        };
        stubVsKubernetesConfig(sandbox, store);

        await config.setActiveKubeconfig('/new/active');
        assert.strictEqual(store.globalValue!['vs-kubernetes.kubeconfig'], '/new/active');
        assert.strictEqual(store.workspaceValue!['vs-kubernetes.kubeconfig'], '/new/active');
        assert.strictEqual(config.getActiveKubeconfig(), '/new/active');

        await config.setActiveKubeconfig('');
        assert.strictEqual(store.globalValue!['vs-kubernetes.kubeconfig'], '');
        assert.strictEqual(store.workspaceValue!['vs-kubernetes.kubeconfig'], '');
        assert.strictEqual(config.getActiveKubeconfig(), '');
    });
});
