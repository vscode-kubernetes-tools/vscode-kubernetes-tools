import * as vscode from 'vscode';
import { HelmV1 } from "../../contract/helm/v1";
import { EnsureMode, legacyHelmCommand } from "../../../helm.exec";
import { executeLegacyShellCommand } from '../legacy-shell';
import { monitorForAuthPrompt } from '../../../shell';

export function impl(): HelmV1 {
    return new HelmV1Impl();
}

export async function invokeHelmV1Command(command: string): Promise<HelmV1.ShellResult | undefined> {
    return new HelmV1Impl().invokeCommand(command);
}

class HelmV1Impl implements HelmV1 {
    async invokeCommand(command: string): Promise<HelmV1.ShellResult | undefined> {
        const resolved = await legacyHelmCommand(EnsureMode.Alert);
        if (!resolved) {
            return { code: -1, stdout: '', stderr: '' };
        }
        try {
            return await executeLegacyShellCommand(resolved.prefix, command, { ...resolved.options, onSpawn: monitorForAuthPrompt });
        } catch (error) {
            void Promise.resolve(vscode.window.showErrorMessage(String(error))).catch((notificationError) => {
                console.error(`Unable to show Helm v1 failure: ${String(notificationError)}`);
            });
            return undefined;
        }
    }
}
