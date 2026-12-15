import * as assert from 'assert';
import * as os from 'os';
import * as path from 'path';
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

    test("getKnownKubeconfigs interpolates and expands tilde without mutating raw config array", () => {
        const rawArray = ['${userHome}/.kube/dev', '~/.kube/prod'];
        stubVsKubernetesConfig(sandbox, {
            globalValue: { 'vs-kubernetes.knownKubeconfigs': rawArray },
        });

        const resolved = config.getKnownKubeconfigs();
        const home = os.homedir();

        assert.deepStrictEqual(resolved, [
            `${home}/.kube/dev`,
            path.join(home, '.kube/prod'),
        ]);
        assert.deepStrictEqual(rawArray, ['${userHome}/.kube/dev', '~/.kube/prod']);
        assert.deepStrictEqual(config.getRawKnownKubeconfigs(), ['${userHome}/.kube/dev', '~/.kube/prod']);
    });

    test("getKnownKubeconfigs and getActiveKubeconfig skip host tilde expansion in WSL mode", () => {
        stubVsKubernetesConfig(sandbox, {
            globalValue: {
                'use-wsl': true,
                'vs-kubernetes.kubeconfig': '~/.kube/wsl-active',
                'vs-kubernetes.knownKubeconfigs': ['~/.kube/wsl-known'],
            },
        });

        assert.strictEqual(config.getActiveKubeconfig(), '~/.kube/wsl-active');
        assert.deepStrictEqual(config.getKnownKubeconfigs(), ['~/.kube/wsl-known']);
    });

    test("getActiveKubeconfig expands tilde across multi-path host settings", () => {
        stubVsKubernetesConfig(sandbox, {
            globalValue: {
                'vs-kubernetes.kubeconfig': `~/.kube/a${path.delimiter}~/.kube/b`,
            },
        });

        assert.strictEqual(
            config.getActiveKubeconfig(),
            `${path.join(os.homedir(), '.kube/a')}${path.delimiter}${path.join(os.homedir(), '.kube/b')}`
        );
    });

    test("addKnownKubeconfig deduplicates exact and resolved-equivalent entries without mutating existing array", async () => {
        const initial = ['${userHome}/.kube/dev'];
        const store: MockScopeStore = {
            globalValue: { 'vs-kubernetes.knownKubeconfigs': initial },
        };
        const { updateCalls } = stubVsKubernetesConfig(sandbox, store);

        await config.addKnownKubeconfig(`${os.homedir()}/.kube/dev`);
        assert.strictEqual(updateCalls.length, 0);

        await config.addKnownKubeconfig('/etc/kube/stage');
        assert.strictEqual(updateCalls.length, 1);
        assert.deepStrictEqual(initial, ['${userHome}/.kube/dev']);
        assert.deepStrictEqual(store.globalValue!['vs-kubernetes.knownKubeconfigs'], [
            '${userHome}/.kube/dev',
            '/etc/kube/stage',
        ]);
    });

    test("removeKnownKubeconfig removes matched entry while preserving raw variables in remaining entries", async () => {
        const store: MockScopeStore = {
            globalValue: {
                'vs-kubernetes.knownKubeconfigs': [
                    '${userHome}/.kube/keep-me',
                    '~/.kube/remove-me',
                    '/abs/also-keep',
                ],
            },
            workspaceValue: {
                'vs-kubernetes.outputFormat': 'json',
            },
        };
        const { updateCalls } = stubVsKubernetesConfig(sandbox, store);

        await config.removeKnownKubeconfig(path.join(os.homedir(), '.kube/remove-me'));

        assert.strictEqual(updateCalls.length, 1);
        assert.strictEqual(updateCalls[0].target, vscode.ConfigurationTarget.Global);
        assert.deepStrictEqual(store.globalValue!['vs-kubernetes.knownKubeconfigs'], [
            '${userHome}/.kube/keep-me',
            '/abs/also-keep',
        ]);
        assert.strictEqual('vs-kubernetes.knownKubeconfigs' in store.workspaceValue!, false);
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
