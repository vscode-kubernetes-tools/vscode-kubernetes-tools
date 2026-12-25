import * as rx from 'rxjs';
import type { ChildProcess } from "./process";
import { Host } from './host';
import { FS } from './fs';
import { Shell, getExecOptions } from './shell';
import { getEnableSnapFlag, getToolPath, getUseWsl } from './components/config/config';
import { Errorable } from './errorable';
import { monitorForAuthPrompt } from './shell';
import { CommandInvocation, executeCommand, executeCommandPiped, renderArgsForDisplay, snapPipeInvocation, spawnCommand, terminateProcessTree } from './process';
import { execPath, findBinaryPath, isWindowsCommandScript, wslBinaryPathExists } from './binutil';
import { getWindowsSystemExecutable, wslTerminalEnvironment } from './wsl';

export interface ExternalBinary {
    readonly displayName: string;
    readonly binBaseName: string;
    readonly configKeyName: string;
    readonly offersInstall: boolean;
}

export interface ExecBinNotFound {
    readonly resultKind: 'exec-bin-not-found';
    readonly execProgram: ExternalBinary;
    readonly command: string;
    readonly findResult: FindBinaryStatus;
}

export interface ExecFailed {
    readonly resultKind: 'exec-failed';
    readonly execProgram: ExternalBinary;
    readonly command: string;
    readonly error?: string;
}

export interface ExecSucceeded {
    readonly resultKind: 'exec-succeeded';
    readonly execProgram: ExternalBinary;
    readonly command: string;
    readonly stdout: string;
}

export interface ParsedExecSucceeded<T> {
    readonly resultKind: 'exec-succeeded';
    readonly execProgram: ExternalBinary;
    readonly command: string;
    readonly result: T;
}

export interface ExecErrored {
    readonly resultKind: 'exec-errored';
    readonly execProgram: ExternalBinary;
    readonly command: string;
    readonly code: number;
    readonly stderr: string;
}


export interface ExecChildProcessStarted {
    readonly resultKind: 'exec-child-process-started';
    readonly execProgram: ExternalBinary;
    readonly command: string;
    readonly childProcess: ChildProcess;
}

export type ParsedExecResult<T> = ExecBinNotFound | ExecFailed | ParsedExecSucceeded<T> | ExecErrored;
export type ExecResult = ExecBinNotFound | ExecFailed | ExecSucceeded | ExecErrored;
export type FailedExecResult = ExecBinNotFound | ExecFailed | ExecErrored;
export type BackgroundExecResult = ExecBinNotFound | ExecChildProcessStarted;
export type ArgsBackgroundExecResult = BackgroundExecResult | ExecFailed;

export interface FailureMessageOptions {
    readonly whatFailed?: string;
}

export namespace ExecResult {
    export function tryMap<T>(execResult: ExecResult, fn: (output: string) => T): Errorable<T> {
        if (execResult.resultKind === 'exec-bin-not-found') {
            return { succeeded: false, error: [`${execResult.execProgram.displayName} command failed trying to run '${execResult.command}': ${execResult.execProgram.binBaseName} not found`] };
        }
        if (execResult.resultKind === 'exec-failed') {
            return { succeeded: false, error: [`${execResult.execProgram.displayName} command failed trying to run '${execResult.command}': ${execResult.error || `unable to run ${execResult.execProgram.binBaseName}`}`] };
        }

        if (execResult.resultKind === 'exec-succeeded') {
            return { succeeded: true, result: fn(execResult.stdout.trim()) };
        }

        return { succeeded: false, error: [ execResult.stderr ] };
    }

    export function map<T>(execResult: ExecResult, fn: (output: string) => T): ParsedExecResult<T> {
        if (ExecResult.failed(execResult)) {
            return execResult;
        }

        return {
            resultKind: execResult.resultKind,
            execProgram: execResult.execProgram,
            command: execResult.command,
            result: fn(execResult.stdout.trim())
        };
    }

    export function failureMessage(execResult: FailedExecResult, options: FailureMessageOptions): string {
        const err = ExecResult.tryMap(execResult, (s) => s);
        if (Errorable.failed(err)) {
            const prefix = options.whatFailed ?
                `${options.whatFailed}: ` :
                '';
            return prefix + err.error[0];
        }
        return '';
    }

    export function failed<T>(execResult: ExecResult | ParsedExecResult<T>): execResult is FailedExecResult {
        return execResult.resultKind !== 'exec-succeeded';
    }

    export function succeeded(execResult: ExecResult): execResult is ExecSucceeded {
        return execResult.resultKind === 'exec-succeeded';
    }

    export function asErrorable<T>(execResult: ParsedExecResult<T>, options: FailureMessageOptions): Errorable<T> {
        if (failed(execResult)) {
            return { succeeded: false, error: [failureMessage(execResult, options)] };
        }
        return { succeeded: true, result: execResult.result };
    }
}

export interface BinaryFound {
    readonly found: true;
    readonly how: 'config' | 'path';
    readonly where: string;
}

export interface BinaryPathfinderProvided {
    readonly found: true;
    readonly how: 'pathfinder';
}

export interface ConfiguredBinaryNotFound {
    readonly found: false;
    readonly how: 'config';
    readonly where: string;
}

export interface UnconfiguredBinaryNotFound {
    readonly found: false;
    readonly how: 'path';
}

export type FindBinaryStatus = BinaryFound | BinaryPathfinderProvided | ConfiguredBinaryNotFound | UnconfiguredBinaryNotFound;

export interface Context {
    readonly host: Host;
    readonly fs: FS;
    readonly shell: Shell;
    readonly pathfinder: ((signal?: AbortSignal) => Promise<string>) | undefined;
    readonly binary: ExternalBinary;
    status: FindBinaryStatus | undefined;
    readonly binaryRevision?: number;
}

async function executablePath(context: Context, signal?: AbortSignal): Promise<string> {
    if (context.pathfinder) {
        return await context.pathfinder(signal);
    }
    if (context.status && context.status.found && context.status.how !== 'pathfinder') {
        return context.status.where;
    }
    return context.binary.binBaseName;
}

async function commandInvocation(context: Context, args: readonly string[], signal?: AbortSignal): Promise<CommandInvocation> {
    const executable = await executablePath(context, signal);
    if (isWindowsCommandScript(context.shell, executable)) {
        throw new Error(`Configured ${context.binary.displayName} path '${executable}' is a command script; configure an .exe path for shell-free execution.`);
    }
    const execOpts = await getExecOptions(context.shell, signal);
    if (getUseWsl()) {
        const environment = wslTerminalEnvironment(execOpts.env || process.env);
        const wsl = getWindowsSystemExecutable('wsl.exe', environment);
        if (!wsl) {
            throw new Error('Unable to find the Windows system WSL executable.');
        }
        return {
            executable: wsl,
            args: ['--exec', executable, ...args],
            cwd: execOpts.cwd,
            env: environment,
        };
    }
    return {
        executable: execPath(context.shell, executable),
        args: [...args],
        cwd: execOpts.cwd,
        env: execOpts.env,
    };
}

type CommandResolution =
    { readonly found: false; readonly findResult: FindBinaryStatus } |
    { readonly found: true; readonly invocation: CommandInvocation; readonly revision: number | undefined };

async function resolveCommandInvocation(context: Context, args: readonly string[], signal?: AbortSignal): Promise<CommandResolution> {
    while (true) {
        throwIfAborted(signal);
        const revision = context.binaryRevision;
        const findResult = await findBinary(context, signal);
        throwIfAborted(signal);
        if (revision !== context.binaryRevision) {
            continue;
        }
        if (!findResult.found) {
            return { found: false, findResult };
        }
        const invocation = await commandInvocation(context, args, signal);
        throwIfAborted(signal);
        if (revision === context.binaryRevision) {
            return { found: true, invocation, revision };
        }
    }
}

// This is silent - just caching over findBinaryCore
export async function findBinary(context: Context, signal?: AbortSignal): Promise<FindBinaryStatus> {
    while (true) {
        throwIfAborted(signal);
        if (context.status && context.status.found) {
            return context.status;
        }

        const revision = context.binaryRevision;
        const fbr = await findBinaryCore(context, signal);
        throwIfAborted(signal);
        if (revision !== context.binaryRevision) {
            continue;
        }

        context.status = fbr;

        return fbr;
    }
}

// This is silent: tells us whether we can find the required binary
async function findBinaryCore(context: Context, signal?: AbortSignal): Promise<FindBinaryStatus> {
    if (context.pathfinder) {
        return { found: true, how: 'pathfinder' };
    }

    // Do we have a configured location?
    const configuredPath = getToolPath(context.host, context.shell, context.binary.configKeyName);
    if (configuredPath) {
        // Does the file exist?
        if (getUseWsl()) {
            const found = await wslBinaryPathExists(context.shell, configuredPath, undefined, signal);
            return { found, how: 'config', where: configuredPath };
        } else {
            const found = await context.fs.existsAsync(configuredPath);
            return { found, how: 'config', where: configuredPath };
        }
    }

    // No config so look on the system PATH.
    const resolvedPath = await findBinaryPath(context.shell, context.binary.binBaseName, undefined, signal);
    return resolvedPath ? { found: true, how: 'path', where: resolvedPath } : { found: false, how: 'path' };
}

export async function invokeForResultArgs(context: Context, args: readonly string[], stdin: string | undefined, signal?: AbortSignal): Promise<ExecResult> {
    const command = renderArgsForDisplay(args);
    try {
        while (true) {
            const resolution = await resolveCommandInvocation(context, args, signal);
            if (!resolution.found) {
                return { resultKind: 'exec-bin-not-found', execProgram: context.binary, command, findResult: resolution.findResult };
            }
            if (resolution.revision !== context.binaryRevision) {
                continue;
            }
            const invocation = resolution.invocation;
            const result = getEnableSnapFlag() && context.shell.isUnix() ?
                await executeForegroundPipeline(invocation, stdin, signal) :
                await executeForegroundCommand(invocation, stdin, signal);
            if (result.code === 0) {
                return { resultKind: 'exec-succeeded', execProgram: context.binary, command, stdout: result.stdout };
            }
            return { resultKind: 'exec-errored', execProgram: context.binary, command, code: result.code, stderr: result.stderr };
        }
    } catch (err) {
        const error = err instanceof Error ? err.message : String(err);
        return { resultKind: 'exec-failed', execProgram: context.binary, command, error };
    }
}

function executeForegroundCommand(invocation: CommandInvocation, stdin: string | undefined, signal?: AbortSignal) {
    return signal ? executeCommand(invocation, stdin, monitorForAuthPrompt, signal) :
        executeCommand(invocation, stdin, monitorForAuthPrompt);
}

function executeForegroundPipeline(invocation: CommandInvocation, stdin: string | undefined, signal?: AbortSignal) {
    const destination = snapPipeInvocation(invocation, getUseWsl(), invocation.executable);
    return signal ? executeCommandPiped(invocation, destination, stdin, monitorForAuthPrompt, signal) :
        executeCommandPiped(invocation, destination, stdin, monitorForAuthPrompt);
}

export interface RunningProcess {
    readonly lines: rx.Observable<string>;
    terminate(): void;
}

export async function invokeBackgroundArgs(context: Context, args: readonly string[], signal?: AbortSignal, onAuthPrompt?: () => void, ownProcessGroup = false): Promise<ArgsBackgroundExecResult> {
    const command = renderArgsForDisplay(args);
    try {
        if (signal?.aborted) {
            throw new Error('Command cancelled.');
        }
        let childProcess: ChildProcess;
        while (true) {
            const resolution = await resolveCommandInvocation(context, args, signal);
            if (!resolution.found) {
                return { resultKind: 'exec-bin-not-found', execProgram: context.binary, command, findResult: resolution.findResult };
            }
            if (signal?.aborted) {
                throw new Error('Command cancelled.');
            }
            if (resolution.revision !== context.binaryRevision) {
                continue;
            }
            childProcess = ownProcessGroup ? spawnCommand(resolution.invocation, true) : spawnCommand(resolution.invocation);
            break;
        }
        monitorForAuthPrompt(childProcess, onAuthPrompt);
        return await new Promise<ArgsBackgroundExecResult>((resolve) => {
            let spawned = false;
            let aborted = false;
            let settled = false;
            const finish = (result: ArgsBackgroundExecResult) => {
                if (settled) { return; }
                settled = true;
                signal?.removeEventListener('abort', cancel);
                resolve(result);
            };
            const cancel = () => {
                aborted = true;
                if (spawned && childProcess.pid && childProcess.pid > 0) {
                    if (ownProcessGroup) {
                        void terminateProcessTree(childProcess).then(() => {
                            finish({ resultKind: 'exec-failed', execProgram: context.binary, command, error: 'Command cancelled.' });
                        }, (error) => {
                            finish({ resultKind: 'exec-failed', execProgram: context.binary, command, error: String(error) });
                        });
                    } else {
                        childProcess.kill();
                    }
                }
            };
            signal?.addEventListener('abort', cancel, { once: true });
            childProcess.once('error', (error: Error) => {
                if (!aborted || (ownProcessGroup && !spawned)) {
                    finish({ resultKind: 'exec-failed', execProgram: context.binary, command, error: error.message });
                }
            });
            childProcess.once('close', () => {
                if (aborted && !ownProcessGroup) {
                    finish({ resultKind: 'exec-failed', execProgram: context.binary, command, error: 'Command cancelled.' });
                }
            });
            childProcess.once('spawn', () => {
                spawned = true;
                if (aborted || signal?.aborted) {
                    cancel();
                } else {
                    finish({ resultKind: 'exec-child-process-started', execProgram: context.binary, command, childProcess });
                }
            });
            if (signal?.aborted) { cancel(); }
        });
    } catch (error) {
        return { resultKind: 'exec-failed', execProgram: context.binary, command, error: String(error) };
    }
}

function throwIfAborted(signal?: AbortSignal): void {
    if (signal?.aborted) {
        throw new Error('Command cancelled.');
    }
}

// This is noisy - handles failure UI for an interactive command that performs an invokeForResult
export async function discardFailureInteractive(context: Context, result: ExecResult, options: FailureMessageOptions): Promise<ExecSucceeded | undefined> {
    const prefix = options.whatFailed ?
        `${options.whatFailed}: ` :
        '';
    const announcement = `${prefix}${result.execProgram.displayName} command failed`;
    switch (result.resultKind) {
        case 'exec-bin-not-found':
            await showErrorMessageWithInstallPrompt(context, result.findResult, `${announcement}: ${result.execProgram.binBaseName} not found`);
            return undefined;
        case 'exec-failed':
            await context.host.showErrorMessage(`${announcement}: ${result.error || `unable to run ${result.execProgram.binBaseName}`}`);
            return undefined;
        case 'exec-errored':
            await context.host.showErrorMessage(`${announcement}: ${result.stderr}`);
            return undefined;
        case 'exec-succeeded':
            return result;
    }
}

export async function showErrorMessageWithInstallPrompt(context: Context, findResult: FindBinaryStatus, message: string): Promise<void> {
    const binary = context.binary;
    switch (findResult.how) {
        case 'path':
            return showErrorMessageWithInstallPromptForSystemPath(context, message, binary);
        case 'config':
            return showErrorMessageWithInstallPromptForConfiguredBinPath(context, message);
    }
}

async function showErrorMessageWithInstallPromptForSystemPath(context: Context, message: string, binary: ExternalBinary) {
    const choice = await context.host.showErrorMessage(message, 'Install dependencies', 'Learn more');
    switch (choice) {
        case 'Learn more':
            context.host.showInformationMessage(`Add '${binary.binBaseName}' directory to path, or set "vs-kubernetes.${binary.configKeyName}-path" config to ${binary.binBaseName} binary.`);
            break;
        case 'Install dependencies':
            void import('./components/installer/installdependencies').then((installer) => installer.installDependencies());
            break;
    }
}

async function showErrorMessageWithInstallPromptForConfiguredBinPath(context: Context, message: string) {
    const choice = await context.host.showErrorMessage(message, 'Install dependencies');
    if (choice === 'Install dependencies') {
        void import('./components/installer/installdependencies').then((installer) => installer.installDependencies());
    }
}

export function logText(context: Context, execResult: ExecResult): string {
    switch (execResult.resultKind) {
        case 'exec-bin-not-found':
            return `*** ${context.binary.binBaseName} binary not found (using ${context.status ? context.status.how : '(unknown strategy)'})`;
        case 'exec-failed':
            return `*** failed to invoke ${context.binary.binBaseName}: ${execResult.error || 'unknown invocation error'} (from ${context.status ? (context.status.how === 'config' ? context.status.where : 'path') : '(unknown strategy)'})`;
        case 'exec-errored':
            return `${context.binary.binBaseName} exited with code ${execResult.code}\n${execResult.stderr}`;
        case 'exec-succeeded':
            return '';
    }
}

export function parseJSON<T>(execResult: ExecResult): Errorable<T> {
    return ExecResult.tryMap<T>(execResult, (text) => JSON.parse(text) as T);
}
