import * as vscode from 'vscode';
import { ExecResult } from '../../binutilplusplus';
import { Kubectl } from '../../kubectl';
import { CLUSTER_CONNECTION_SETTING, isOnDemandClusterConnection } from '../config/config';

export const CONNECT_CLUSTER_COMMAND = 'extension.vsKubernetesConnect';
export const RELOAD_ACTION = 'Reload Window';

// Tracks whether background work may contact the cluster. Once allowed, it stays allowed until the window reloads.
export class ClusterAccess {
    private allowed = false;
    private resolveAllowed!: () => void;
    readonly whenAllowed = new Promise<void>((resolve) => { this.resolveAllowed = resolve; });

    constructor(onDemand: boolean) {
        if (!onDemand) {
            this.allow();
        }
    }

    isAllowed(): boolean {
        return this.allowed;
    }

    allow(): void {
        this.allowed = true;
        this.resolveAllowed();
    }
}

export const clusterAccess = new ClusterAccess(isOnDemandClusterConnection());

let connecting: Promise<void> | undefined;

// Signs in with a single request, then allows background work if it succeeds.
export function connectToCluster(kubectl: Kubectl): Promise<void> {
    return connecting ??= requestAccess(kubectl).finally(() => { connecting = undefined; });
}

async function requestAccess(kubectl: Kubectl): Promise<void> {
    const result = await kubectl.invokeCommandArgsWithFeedback(['version'], 'Connecting to cluster...');
    if (ExecResult.failed(result)) {
        // Not awaited because it waits for the user to dismiss the error, which would block a retry.
        kubectl.reportFailure(result, { whatFailed: 'Failed to connect to cluster' });
        return;
    }
    clusterAccess.allow();
}

export async function onClusterConnectionSettingChanged(change: vscode.ConfigurationChangeEvent): Promise<void> {
    if (!change.affectsConfiguration(CLUSTER_CONNECTION_SETTING)) {
        return;
    }
    if (!isOnDemandClusterConnection()) {
        clusterAccess.allow();
    } else if (clusterAccess.isAllowed()) {
        const choice = await vscode.window.showInformationMessage('Reload the window to stop background cluster connections.', RELOAD_ACTION);
        if (choice === RELOAD_ACTION) {
            await vscode.commands.executeCommand('workbench.action.reloadWindow');
        }
    }
}
