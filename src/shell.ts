'use strict';

import * as vscode from 'vscode';
import * as nativeFs from 'fs';
import * as path from 'path';
import { getToolPath, getUseWsl } from './components/config/config';
import { host } from './host';
import type { ChildProcess } from './process';
import { getKubeconfigPath, getKubeconfigPathAsync, KubeconfigPath } from './components/kubectl/kubeconfig';
import { ExecResult } from './binutilplusplus';
import { execWsl, execWslSync, normalizeWslPath } from './wsl';
import { kubeChannel } from './kubeChannel';

export enum Platform {
    Windows,
    MacOS,
    Linux,
    Unsupported,  // shouldn't happen!
}

export type ExecCallback = (code: number, stdout: string, stderr: string) => void;

export interface Shell {
    isWindows(): boolean;
    isUnix(): boolean;
    platform(): Platform;
    home(): string;
    homeAsync?(signal?: AbortSignal): Promise<string>;
    combinePath(basePath: string, relativePath: string): string;
    fileUri(filePath: string): vscode.Uri;
    execOpts(): any;
    execOptsAsync?(signal?: AbortSignal): Promise<any>;
    which(bin: string): string | null;
    cat(path: string): string;
    ls(path: string): string[];
}

export const shell: Shell = {
    isWindows : isWindows,
    isUnix : isUnix,
    platform : platform,
    home : home,
    homeAsync,
    combinePath : combinePath,
    fileUri : fileUri,
    execOpts : execOpts,
    execOptsAsync,
    which: which,
    cat: cat,
    ls: ls,
};

const WINDOWS: string = 'win32';

export interface ShellResult {
    readonly code: number;
    readonly stdout: string;
    readonly stderr: string;
}

function isWindows(): boolean {
    return (process.platform === WINDOWS) && !getUseWsl();
}

function isUnix(): boolean {
    return !isWindows();
}

function platform(): Platform {
    if (getUseWsl()) {
        return Platform.Linux;
    }
    switch (process.platform) {
        case 'win32': return Platform.Windows;
        case 'darwin': return Platform.MacOS;
        case 'linux': return Platform.Linux;
        default: return Platform.Unsupported;
    }
}

function concatIfSafe(homeDrive: string | undefined, homePath: string | undefined): string | undefined {
    if (homeDrive && homePath) {
        const safe = !homePath.toLowerCase().startsWith('\\windows\\system32');
        if (safe) {
            return homeDrive.concat(homePath);
        }
    }

    return undefined;
}

async function homeAsync(signal?: AbortSignal): Promise<string> {
    if (!getUseWsl()) { return home(); }
    const result = await execWsl(['printenv', 'HOME'], signal);
    if (result.code !== 0) { throw new Error(result.stderr); }
    return result.stdout.replace(/\r?\n$/, '');
}

function home(): string {
    if (getUseWsl()) {
        const result = execWslSync(['printenv', 'HOME'], 5000);
        if (result.code !== 0) {
            throw new Error(result.stderr);
        }
        return result.stdout.replace(/\r?\n$/, '');
    }
    return process.env['HOME'] ||
        concatIfSafe(process.env['HOMEDRIVE'], process.env['HOMEPATH']) ||
        process.env['USERPROFILE'] ||
        '';
}

function combinePath(basePath: string, relativePath: string) {
    let separator = '/';
    if (isWindows()) {
        relativePath = relativePath.replace(/\//g, '\\');
        separator = '\\';
    }
    return basePath + separator + relativePath;
}

function isWindowsFilePath(filePath: string) {
    return filePath[1] === ':' && filePath[2] === '\\';
}

function fileUri(filePath: string): vscode.Uri {
    if (isWindowsFilePath(filePath)) {
        return vscode.Uri.parse('file:///' + filePath.replace(/\\/g, '/'));
    }
    return vscode.Uri.parse('file://' + filePath);
}

function execOpts(): any {
    let env = process.env;
    if (isWindows()) {
        env = Object.assign({ }, env, { HOME: home() });
    }
    env = shellEnvironment(env);
    const opts = {
        cwd: vscode.workspace.rootPath,
        env: env,
        async: true
    };
    return opts;
}

async function execOptsAsync(signal?: AbortSignal): Promise<any> {
    if (!getUseWsl()) { return shell.execOpts(); }
    const kubeconfig = await getKubeconfigPathAsync(signal);
    return { cwd: vscode.workspace.rootPath, env: shellEnvironment(process.env, kubeconfig), async: true };
}

export async function getExecOptions(shell: Shell, signal?: AbortSignal): Promise<any> {
    if (signal?.aborted) { throw new Error('Command cancelled.'); }
    return shell.execOptsAsync ? shell.execOptsAsync(signal) : shell.execOpts();
}

// Pattern to detect Azure AD device login prompts (covers multiple URL variants)
// Known URLs: microsoft.com/devicelogin, login.microsoft.com/device, login.microsoftonline.com/.../oauth2/deviceauth
// Requires https:// prefix to avoid matching substrings in unrelated URLs
const AUTH_PROMPT_PATTERN = /https:\/\/(?:[a-z0-9-]+\.)?microsoft(?:online)?\.com\/(?:device|devicelogin|common\/oauth2\/deviceauth)/i;
// OIDC credential plugins may use localhost or a provider-specific login URL.
// Require browser instructions rather than treating arbitrary stderr URLs as authentication.
const BROWSER_AUTH_PROMPT_PATTERN = /\b(?:open|visit|navigate\s+to)\b[^\r\n]{0,512}\bbrowser\b[^\r\n]{0,128}https?:\/\/[^\s]+/i;

let authNotificationShown = false;

export function monitorForAuthPrompt(proc: ChildProcess, onAuthPrompt?: () => void): void {
    if (!proc.stderr) {
        return;
    }

    let authPromptDetected = false;
    let authPromptLinePending = false;
    let stderrBuffer = '';
    const inspect = (text: string, completeLine: boolean) => {
        // Detect authentication immediately to extend startup deadlines, but keep
        // displaying the prompt as later chunks supply the device code.
        if (authPromptLinePending) {
            kubeChannel.showOutput(text.slice(-4096), 'Authentication Required');
            authPromptLinePending = !completeLine;
            return;
        }
        const microsoftIndex = text.search(AUTH_PROMPT_PATTERN);
        const matchIndex = microsoftIndex >= 0 ? microsoftIndex : text.search(BROWSER_AUTH_PROMPT_PATTERN);
        if (matchIndex < 0 || authPromptDetected) {
            return;
        }
        authPromptDetected = true;
        authPromptLinePending = !completeLine;
        onAuthPrompt?.();
        const start = Math.max(0, matchIndex - 1024);
        kubeChannel.showOutput(text.slice(start, start + 4096), 'Authentication Required');
        if (!authNotificationShown) {
            authNotificationShown = true;
            vscode.window.showWarningMessage('Authentication required. See Kubernetes output for instructions.');
            setTimeout(() => { authNotificationShown = false; }, 1000);
        }
    };

    proc.stderr.on('data', (data: Buffer | string) => {
        stderrBuffer += data.toString();

        // Process complete lines to detect full auth prompts
        let newlineIndex = stderrBuffer.indexOf('\n');
        while (newlineIndex !== -1) {
            const line = stderrBuffer.slice(0, newlineIndex + 1);
            stderrBuffer = stderrBuffer.slice(newlineIndex + 1);

            inspect(line, true);

            newlineIndex = stderrBuffer.indexOf('\n');
        }
        if (stderrBuffer) {
            inspect(stderrBuffer, false);
        }
        stderrBuffer = stderrBuffer.slice(-4096);
    });

    // Notify user when auth completes successfully
    proc.on('exit', (code) => {
        if (authPromptDetected && code === 0) {
            vscode.window.showInformationMessage('Authentication successful. You may need to refresh or retry your last action.');
        }
    });
}

export function shellEnvironment(baseEnvironment: any, resolvedKubeconfig?: KubeconfigPath): any {
    const env = Object.assign({}, baseEnvironment);
    const pathVariable = pathVariableName(env);
    for (const tool of ['kubectl', 'helm', 'minikube']) {
        const toolPath = getToolPath(host, shell, tool);
        if (toolPath) {
            const toolDirectory = path.dirname(toolPath);
            const currentPath = env[pathVariable];
            env[pathVariable] = toolDirectory + (currentPath ? `${pathEntrySeparator()}${currentPath}` : '');
        }
    }

    const kubeconfigPath = resolvedKubeconfig || getKubeconfigPath();
    env['KUBECONFIG'] = kubeconfigPath.pathType === "host" ? kubeconfigPath.hostPath : kubeconfigPath.wslPath;
    return env;
}

function pathVariableName(env: any): string {
    if (isWindows()) {
        for (const v of Object.keys(env)) {
            if (v.toLowerCase() === "path") {
                return v;
            }
        }
    }
    return "PATH";
}

function pathEntrySeparator() {
    return isWindows() ? ';' : ':';
}

function which(bin: string): string | null {
    if (getUseWsl()) {
        // Match legacy execution's default-shell PATH without evaluating the tool name.
        const result = execWslSync(['sh', '-c', 'exec env VSCODE_KUBERNETES_TOOL="$1" "${SHELL:-/bin/sh}" -c \'which -- "$VSCODE_KUBERNETES_TOOL"\'', 'vscode-kubernetes-which', bin]);
        if (result.code !== 0) {
            throw new Error(result.stderr);
        }
        return result.stdout;
    }
    const environment = process.env;
    const windows = isWindows();
    const pathKey = windows ? Object.keys(environment).find((key) => key.toLowerCase() === 'path') : 'PATH';
    const pathValue = pathKey ? environment[pathKey] : undefined;
    if (!pathValue) {
        return null;
    }
    const pathApi = windows ? path.win32 : path;
    const pathExtKey = windows ? Object.keys(environment).find((key) => key.toLowerCase() === 'pathext') : undefined;
    const pathExt = pathExtKey ? environment[pathExtKey] : undefined;
    const extensions = windows && !path.extname(bin) ? (pathExt || '.COM;.EXE;.BAT;.CMD').split(';') : [''];
    for (const rawEntry of pathValue.split(windows ? ';' : path.delimiter)) {
        const entry = windows && rawEntry.startsWith('"') && rawEntry.endsWith('"') ? rawEntry.slice(1, -1) : rawEntry;
        if (!entry || !pathApi.isAbsolute(entry)) {
            continue;
        }
        for (const extension of extensions) {
            const candidate = pathApi.join(entry, `${bin}${extension.toLowerCase()}`);
            try {
                if (!nativeFs.statSync(candidate).isFile()) {
                    continue;
                }
                if (!windows) {
                    nativeFs.accessSync(candidate, nativeFs.constants.X_OK);
                }
                return candidate;
            } catch (_err) {
                // Continue to the next PATH candidate.
            }
        }
    }
    return null;
}

function cat(path: string): string {
    if (getUseWsl()) {
        const result = execWslSync(['cat', '--', normalizeWslPath(path)]);
        if (result.code !== 0) {
            throw new Error(result.stderr);
        }
        return result.stdout;
    }
    return nativeFs.readFileSync(path, 'utf8');
}

function ls(path: string): string[] {
    if (getUseWsl()) {
        const result = execWslSync(['ls', '-1', '--', normalizeWslPath(path)]);
        if (result.code !== 0) {
            throw new Error(result.stderr);
        }
        const output = result.stdout.trim();
        return output ? output.split(/\r?\n/) : [];
    }
    return nativeFs.readdirSync(path).filter((entry) => !entry.startsWith('.')).sort();
}

export function shellMessage(er: ExecResult, invocationFailureMessage: string): string {
    if (er.resultKind === 'exec-bin-not-found' || er.resultKind === 'exec-failed') {
        return invocationFailureMessage;
    }
    return er.resultKind === 'exec-succeeded' ? er.stdout : er.stderr;
}
