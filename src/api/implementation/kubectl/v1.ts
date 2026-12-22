import * as vscode from 'vscode';

import { KubectlV1 } from "../../contract/kubectl/v1";
import { Kubectl } from "../../../kubectl";
import type { ChildProcess } from '../../../process';
import { PortForwardStatusBarManager } from '../../../components/kubectl/port-forward-ui';
import { executeLegacyShellCommand } from '../legacy-shell';
import { monitorForAuthPrompt } from '../../../shell';
import { isSafeNamespace } from '../../../components/kubectl/resource-commands';
import { isValidPodName } from '../../../components/kubectl/pod-commands';

export function impl(kubectl: Kubectl, portForwardStatusBarManager: PortForwardStatusBarManager): KubectlV1 {
    return new KubectlV1Impl(kubectl, portForwardStatusBarManager);
}

class KubectlV1Impl implements KubectlV1 {
    constructor(private readonly kubectl: Kubectl, private readonly portForwardStatusBarManager: PortForwardStatusBarManager) {}

    async invokeCommand(command: string): Promise<KubectlV1.ShellResult | undefined> {
        const resolved = await this.kubectl.resolveLegacyCommand();
        if (!resolved) {
            return { code: -1, stdout: '', stderr: '' };
        }
        try {
            return await executeLegacyShellCommand(resolved.prefix, command, {
                cwd: resolved.cwd,
                env: resolved.env,
                wslExecutable: resolved.wslExecutable,
                onSpawn: monitorForAuthPrompt,
            });
        } catch (error) {
            void Promise.resolve(vscode.window.showErrorMessage(String(error))).catch((notificationError) => {
                console.error(`Unable to show kubectl v1 failure: ${String(notificationError)}`);
            });
            return undefined;
        }
    }

    // TODO: move into core kubectl module
    // And/or convert to invokeBackground API and make portForward a wrapper over that
    async portForward(podName: string, podNamespace: string | undefined, localPort: number, remotePort: number, options: KubectlV1.PortForwardOptions): Promise<vscode.Disposable | undefined> {
        if (!isValidPodName(podName) || (podNamespace !== undefined && podNamespace !== '' && !isSafeNamespace(podNamespace)) ||
            !isValidLocalPort(localPort) || !isValidRemotePort(remotePort)) {
            return undefined;
        }
        const nsarg = podNamespace ? ['--namespace', podNamespace] : [];
        const cmd = ['port-forward', podName, `${localPort}:${remotePort}`, ...nsarg];
        const result = await this.kubectl.spawnCommandArgs(cmd);
        if (result.resultKind !== 'exec-child-process-started') {
            void this.kubectl.reportFailure(result, { whatFailed: 'Failed to start port forwarding' }).catch((reportingError) => {
                console.error(`Unable to report kubectl v1 port-forward failure: ${String(reportingError)}`);
            });
            return undefined;
        }
        const pfProcess = result.childProcess;

        const boundPort = await vscode.window.withProgress({
            location: vscode.ProgressLocation.Notification,
            title: `Starting port forwarding to ${podName}:${remotePort}. Complete cluster sign-in if prompted.`,
            cancellable: true,
        }, async (_progress, cancellation) => {
            const port = await waitForForwarding(pfProcess, localPort, remotePort, cancellation);
            if (port === undefined) {
                await terminateChild(pfProcess);
            }
            return port;
        });

        if (boundPort !== undefined) {
            const onTerminate: (() => (void | boolean))[] = [ () => pfProcess.kill() ];
            const terminator = { dispose: () => { for (const action of onTerminate) { action(); } } };
            if (options && options.showInUI && options.showInUI.location === 'status-bar') {
                const session = {
                    podName,
                    podNamespace,
                    localPort: boundPort,
                    remotePort,
                    terminator: terminator,
                    description: options.showInUI.description,
                    onCancel: options.showInUI.onCancel
                };
                const cookie = this.portForwardStatusBarManager.registerPortForward(session);
                const removeFromUI = () => this.portForwardStatusBarManager.unregisterPortForward(cookie);
                onTerminate.push(removeFromUI);
            }
            return vscode.Disposable.from(terminator);
        }

        return undefined;
    }
}

function isValidLocalPort(port: number): boolean {
    return Number.isInteger(port) && port >= 0 && port <= 65535;
}

function isValidRemotePort(port: number): boolean {
    return Number.isInteger(port) && port >= 1 && port <= 65535;
}

// Credential plugins may silently open a browser. Give every startup time for
// interactive sign-in, with cancellation and a fixed deadline independent of output.
const STARTUP_TIMEOUT_MS = 15 * 60 * 1000;

function waitForForwarding(process: ChildProcess, localPort: number, remotePort: number, cancellation: vscode.CancellationToken): Promise<number | undefined> {
    if (cancellation.isCancellationRequested || process.exitCode !== null || process.signalCode !== null) {
        return Promise.resolve(undefined);
    }
    return new Promise<number | undefined>((resolve) => {
        let output = '';
        let settled = false;
        const timer = setTimeout(() => finish(undefined), STARTUP_TIMEOUT_MS);
        timer.unref();
        const finish = (port: number | undefined) => {
            if (settled) {
                return;
            }
            settled = true;
            clearTimeout(timer);
            cancelListener.dispose();
            process.stdout?.off('data', onData);
            process.off('close', onClose);
            process.off('error', onError);
            resolve(port);
        };
        const onData = (data: Buffer | string) => {
            const candidate = output + data.toString();
            // Require a complete line so a split port number is never published.
            const pattern = /(?:^|\n)Forwarding[ \t]+from[ \t]+(?:127\.0\.0\.1|\[::1\]):(\d+)[ \t]+->[ \t]+(\d+)[ \t]*(?=\r?\n)/g;
            let match: RegExpExecArray | null;
            while ((match = pattern.exec(candidate)) !== null) {
                const port = Number(match[1]);
                if (isValidRemotePort(port) && (localPort === 0 || port === localPort) && Number(match[2]) === remotePort) {
                    finish(port);
                    return;
                }
            }
            output = candidate.slice(-4096);
        };
        const onClose = () => finish(undefined);
        const onError = () => finish(undefined);
        process.stdout?.on('data', onData);
        process.once('close', onClose);
        process.once('error', onError);
        const cancelListener = cancellation.onCancellationRequested(() => finish(undefined));
    });
}

async function terminateChild(process: ChildProcess): Promise<void> {
    if (process.exitCode !== null || process.signalCode !== null) {
        return;
    }
    await new Promise<void>((resolve) => {
        let settled = false;
        const complete = () => {
            if (settled) {
                return;
            }
            settled = true;
            clearTimeout(timer);
            process.off('close', complete);
            resolve();
        };
        process.once('close', complete);
        const timer = setTimeout(() => {
            if (process.exitCode === null && process.signalCode === null) {
                process.kill('SIGKILL');
            }
            complete();
        }, 2000);
        timer.unref();
        process.kill();
    });
}
