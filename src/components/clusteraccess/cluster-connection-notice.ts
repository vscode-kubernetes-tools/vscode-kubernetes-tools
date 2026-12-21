import * as vscode from 'vscode';
import { createLocal } from '../../kubectl';
import { currentContextUsesCredentialPlugin } from '../../kubectlUtils';
import { host } from '../../host';
import { fs } from '../../fs';
import { shell } from '../../shell';
import { CLUSTER_CONNECTION_SETTING, isClusterConnectionConfigured, setOnDemandClusterConnection } from '../config/config';

const NOTICE_SHOWN_KEY = 'vscode-kubernetes.clusterConnectionNoticeShown';
export const SWITCH_ACTION = 'Use On-Demand';
export const OPEN_SETTING_ACTION = 'Open Setting';

// Shows a one-time notice if the current context uses a credential plugin.
export async function showClusterConnectionNotice(context: vscode.ExtensionContext): Promise<void> {
    if (context.globalState.get<boolean>(NOTICE_SHOWN_KEY) || isClusterConnectionConfigured()) {
        return;
    }

    const kubectl = createLocal(host, fs, shell);
    const usesCredentialPlugin = await currentContextUsesCredentialPlugin(kubectl).finally(() => kubectl.dispose());
    if (!usesCredentialPlugin || isClusterConnectionConfigured() || context.globalState.get<boolean>(NOTICE_SHOWN_KEY)) {
        return;
    }

    const notice = vscode.window.showInformationMessage(
        'Your current cluster signs in with a credential plugin. Kubernetes Tools connects to it in the background, which can start a sign-in. Switch to on-demand to wait until you connect or successfully query the cluster.',
        SWITCH_ACTION,
        OPEN_SETTING_ACTION);
    await context.globalState.update(NOTICE_SHOWN_KEY, true);
    const choice = await notice;
    if (choice === SWITCH_ACTION) {
        await setOnDemandClusterConnection();
    } else if (choice === OPEN_SETTING_ACTION) {
        await vscode.commands.executeCommand('workbench.action.openSettings', CLUSTER_CONNECTION_SETTING);
    }
}
