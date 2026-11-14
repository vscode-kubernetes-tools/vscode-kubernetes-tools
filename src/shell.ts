'use strict';

import * as vscode from 'vscode';
import * as shelljs from 'shelljs';
import * as path from 'path';
import { getToolPath, getUseWsl, isOnDemandClusterConnection, setOnDemandClusterConnection } from './components/config/config';
import { host } from './host';
import { ChildProcess } from 'child_process';
import { getKubeconfigPath } from './components/kubectl/kubeconfig';
import { ExecResult } from './binutilplusplus';
import { execWslSync, normalizeWslPath } from './wsl';
import { kubeChannel } from './kubeChannel';

export enum Platform {
    Windows,
    MacOS,
    Linux,
    Unsupported,  // shouldn't happen!
}

export interface ExecCallback extends shelljs.ExecCallback {}

export interface Shell {
    isWindows(): boolean;
    isUnix(): boolean;
    platform(): Platform;
    home(): string;
    combinePath(basePath: string, relativePath: string): string;
    fileUri(filePath: string): vscode.Uri;
    execOpts(): any;
    exec(cmd: string, stdin?: string): Promise<ShellResult | undefined>;
    execStreaming(cmd: string, callback: ((proc: ChildProcess) => void) | undefined): Promise<ShellResult | undefined>;
    execCore(cmd: string, opts: any, callback?: (proc: ChildProcess) => void, stdin?: string): Promise<ShellResult>;
    unquotedPath(path: string): string;
    which(bin: string): string | null;
    cat(path: string): string;
    ls(path: string): string[];
}

export const shell: Shell = {
    isWindows : isWindows,
    isUnix : isUnix,
    platform : platform,
    home : home,
    combinePath : combinePath,
    fileUri : fileUri,
    execOpts : execOpts,
    exec : exec,
    execStreaming: execStreaming,
    execCore : execCore,
    unquotedPath : unquotedPath,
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

export type ShellHandler = (code: number, stdout: string, stderr: string) => void;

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

function home(): string {
    if (getUseWsl()) {
        const result = execWslSync(['printenv', 'HOME']);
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

async function exec(cmd: string, stdin?: string): Promise<ShellResult | undefined> {
    try {
        return await execCore(cmd, execOpts(), null, stdin);
    } catch (ex) {
        vscode.window.showErrorMessage(String(ex));
        return undefined;
    }
}

async function execStreaming(cmd: string, callback: (proc: ChildProcess) => void): Promise<ShellResult | undefined> {
    try {
        return await execCore(cmd, execOpts(), callback);
    } catch (ex) {
        vscode.window.showErrorMessage(String(ex));
        return undefined;
    }
}

function execCore(cmd: string, opts: any, callback?: ((proc: ChildProcess) => void) | null, stdin?: string): Promise<ShellResult> {
    return new Promise<ShellResult>((resolve) => {
        if (getUseWsl()) {
            cmd = 'wsl ' + cmd;
        }
        opts['silent'] = true;
        const proc = shelljs.exec(cmd, opts, (code, stdout, stderr) => resolve({code : code, stdout : stdout, stderr : stderr}));
        if (stdin) {
            proc.stdin?.end(stdin);
        }
        if (callback) {
            callback(proc);
        }
        // Monitor stderr for authentication prompts (Azure AD device login)
        monitorForAuthPrompt(proc);
    });
}

// Pattern to detect Azure AD device login prompts (covers multiple URL variants)
// Known URLs: microsoft.com/devicelogin, login.microsoft.com/device, login.microsoftonline.com/.../oauth2/deviceauth
// Requires https:// prefix to avoid matching substrings in unrelated URLs
const AUTH_PROMPT_PATTERN = /https:\/\/(?:[a-z0-9-]+\.)?microsoft(?:online)?\.com\/(?:device|devicelogin|common\/oauth2\/deviceauth)/i;

let authNotificationShown = false;

export const CONNECT_ON_DEMAND_ACTION = 'Only Connect On Demand';

export function monitorForAuthPrompt(proc: ChildProcess): void {
    if (!proc.stderr) {
        return;
    }

    let authPromptDetected = false;
    let stderrBuffer = '';
    const inspect = (text: string) => {
        if (AUTH_PROMPT_PATTERN.test(text) && !authNotificationShown && !authPromptDetected) {
            authNotificationShown = true;
            authPromptDetected = true;
            const start = Math.max(0, text.search(AUTH_PROMPT_PATTERN) - 1024);
            kubeChannel.showOutput(text.slice(start, start + 4096), 'Authentication Required');
            const actions = isOnDemandClusterConnection() ? [] : [CONNECT_ON_DEMAND_ACTION];
            vscode.window.showWarningMessage('Authentication required. See Kubernetes output for instructions.', ...actions).then((choice) => {
                if (choice === CONNECT_ON_DEMAND_ACTION) {
                    setOnDemandClusterConnection().catch((err) => console.log(`Failed to update cluster connection setting: ${err}`));
                }
            });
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

            inspect(line);

            newlineIndex = stderrBuffer.indexOf('\n');
        }
        inspect(stderrBuffer);
        stderrBuffer = stderrBuffer.slice(-4096);
    });

    // Notify user when auth completes successfully
    proc.on('exit', (code) => {
        if (authPromptDetected && code === 0) {
            vscode.window.showInformationMessage('Authentication successful. You may need to refresh or retry your last action.');
        }
    });
}

function unquotedPath(path: string): string {
    if (isWindows() && path && path.length > 1 && path.startsWith('"') && path.endsWith('"')) {
        return path.substring(1, path.length - 1);
    }
    return path;
}

export function shellEnvironment(baseEnvironment: any): any {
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

    const kubeconfigPath = getKubeconfigPath();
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
    return shelljs.which(bin);
}

function cat(path: string): string {
    if (getUseWsl()) {
        const result = execWslSync(['cat', '--', normalizeWslPath(path)]);
        if (result.code !== 0) {
            throw new Error(result.stderr);
        }
        return result.stdout;
    }
    return shelljs.cat(path);
}

function ls(path: string): string[] {
    if (getUseWsl()) {
        const result = execWslSync(['ls', '-1', '--', normalizeWslPath(path)]);
        if (result.code !== 0) {
            throw new Error(result.stderr);
        }
        return result.stdout.trim().split('\n');
    }
    return shelljs.ls(path);
}

export function shellMessage(er: ExecResult, invocationFailureMessage: string): string {
    if (er.resultKind === 'exec-bin-not-found' || er.resultKind === 'exec-failed') {
        return invocationFailureMessage;
    }
    return er.resultKind === 'exec-succeeded' ? er.stdout : er.stderr;
}

const SAFE_CHARS_REGEX = /^[-,._+:@%/\w]*$/;

export function isSafe(s: string): boolean {
    return SAFE_CHARS_REGEX.test(s);
}
