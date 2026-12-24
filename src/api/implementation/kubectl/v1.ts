import * as vscode from 'vscode';

import { KubectlV1 } from "../../contract/kubectl/v1";
import { Kubectl } from "../../../kubectl";
import type { ChildProcess } from '../../../process';
import { terminateProcessTree } from '../../../process';
import { PortForwardStatusBarManager } from '../../../components/kubectl/port-forward-ui';
import { executeLegacyShellCommand } from '../legacy-shell';
import { monitorForAuthPrompt } from '../../../shell';
import { isSafeNamespace, isSafeResourceType } from '../../../components/kubectl/resource-commands';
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
        if (!isValidForwardTarget(podName) || (podNamespace !== undefined && podNamespace !== '' && !isSafeNamespace(podNamespace)) ||
            !isValidLocalPort(localPort) || !isValidRemotePort(remotePort)) {
            return undefined;
        }
        const nsarg = podNamespace ? ['--namespace', podNamespace] : [];
        const cmd = ['port-forward', podName, `${localPort}:${remotePort}`, ...nsarg];
        const started = await vscode.window.withProgress({
            location: vscode.ProgressLocation.Notification,
            title: `Starting port forwarding to ${podName}:${remotePort}. Complete cluster sign-in if prompted.`,
            cancellable: true,
        }, async (_progress, cancellation) => {
            const startup = new AbortController();
            const cancelListener = cancellation.onCancellationRequested(() => startup.abort());
            const timer = setTimeout(() => startup.abort(), STARTUP_TIMEOUT_MS);
            timer.unref();
            if (cancellation.isCancellationRequested) {
                startup.abort();
            }
            try {
                const result = await this.kubectl.spawnCommandArgs(cmd, undefined, true, startup.signal);
                if (result.resultKind !== 'exec-child-process-started') {
                    if (!startup.signal.aborted) {
                        void this.kubectl.reportFailure(result, { whatFailed: 'Failed to start port forwarding' }).catch((reportingError) => {
                            console.error(`Unable to report kubectl v1 port-forward failure: ${String(reportingError)}`);
                        });
                    }
                    return undefined;
                }
                const pfProcess = result.childProcess;
                if (startup.signal.aborted) {
                    await terminateProcessTree(pfProcess);
                    return undefined;
                }
                const targetType = podName.split('/')[0].toLowerCase();
                const serviceTarget = podName.includes('/') && ['svc', 'service', 'services'].includes(targetType);
                const boundPort = await waitForForwarding(pfProcess, localPort, remotePort, startup.signal, serviceTarget);
                if (boundPort === undefined || startup.signal.aborted) {
                    await terminateProcessTree(pfProcess);
                    return undefined;
                }
                return { pfProcess, boundPort };
            } finally {
                clearTimeout(timer);
                cancelListener.dispose();
            }
        });

        if (started) {
            const { pfProcess, boundPort } = started;
            const onTerminate: (() => void)[] = [ () => {
                void terminateProcessTree(pfProcess).catch((error) => console.error(`Unable to stop port forwarding: ${String(error)}`));
            } ];
            let terminated = false;
            const dispose = () => {
                if (terminated) { return; }
                terminated = true;
                pfProcess.off('exit', dispose);
                pfProcess.off('close', dispose);
                for (const action of onTerminate) { action(); }
            };
            const terminator = { dispose };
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
            pfProcess.once('exit', dispose);
            pfProcess.once('close', dispose);
            // The process may exit between readiness and progress completion.
            if (pfProcess.exitCode !== null || pfProcess.signalCode !== null) {
                dispose();
            }
            return vscode.Disposable.from(terminator);
        }

        return undefined;
    }
}

function isValidForwardTarget(target: string): boolean {
    const parts = target.split('/');
    return parts.length === 1 ? isValidPodName(target) :
        parts.length === 2 && isSafeResourceType(parts[0]) && isValidPodName(parts[1]);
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

function waitForForwarding(process: ChildProcess, localPort: number, remotePort: number, signal: AbortSignal, serviceTarget = false): Promise<number | undefined> {
    if (signal.aborted || process.exitCode !== null || process.signalCode !== null) {
        return Promise.resolve(undefined);
    }
    return new Promise<number | undefined>((resolve) => {
        let output = '';
        let settled = false;
        const finish = (port: number | undefined) => {
            if (settled) {
                return;
            }
            settled = true;
            signal.removeEventListener('abort', onCancel);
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
                const targetPort = Number(match[2]);
                if (isValidRemotePort(port) && (localPort === 0 || port === localPort) &&
                    isValidRemotePort(targetPort) && (serviceTarget || targetPort === remotePort)) {
                    finish(port);
                    return;
                }
            }
            output = candidate.slice(-4096);
        };
        const onClose = () => finish(undefined);
        const onError = () => finish(undefined);
        const onCancel = () => finish(undefined);
        process.stdout?.on('data', onData);
        process.once('close', onClose);
        process.once('error', onError);
        signal.addEventListener('abort', onCancel, { once: true });
        if (signal.aborted) {
            onCancel();
        }
    });
}
