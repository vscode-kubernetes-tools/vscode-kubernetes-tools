import { Terminal, Disposable, ThemeIcon } from 'vscode';
import type { ChildProcess } from "./process";
import { terminateProcessTree } from './process';
import { Host, host, LongRunningUIOptions, ProcessTerminalExecution, ProcessTerminalOptions } from './host';
import { FS } from './fs';
import { Shell } from './shell';
import * as binutil from './binutil';
import { Errorable } from './errorable';
import { parseLineOutput } from './outputUtils';
import * as compatibility from './components/kubectl/compatibility';
import { getActiveKubeconfig, getToolPath, getUseWsl, KubectlVersioning, suppressKubectlNotFound } from './components/config/config';
import { ensureSuitableKubectl } from './components/kubectl/autoversion';
import { invokeForResultArgs, ExternalBinary, FindBinaryStatus, ExecResult, ExecSucceeded, discardFailureInteractive, logText, parseJSON, findBinary, showErrorMessageWithInstallPrompt, ExecBinNotFound, FailedExecResult, ParsedExecResult, ArgsBackgroundExecResult, invokeBackgroundArgs } from './binutilplusplus';
import { updateYAMLSchema } from './yaml-support/yaml-schema';
import { Dictionary } from './utils/dictionary';
import { getWindowsSystemExecutable, wslTerminalEnvironment } from './wsl';

const KUBECTL_OUTPUT_COLUMN_SEPARATOR = /\s\s+/g;

export interface Kubectl {
    invokeArgsInNewTerminal(args: readonly string[], terminalName: string, onClose?: (e: Terminal) => any, iconPath?: ThemeIcon): Promise<Disposable>;
    invokeArgsInOutputTerminal(args: readonly string[], terminalName: string): Promise<void>;

    asJsonArgs<T>(args: readonly string[]): Promise<Errorable<T>>;

    // silent (unless you explicitly ask it to be shouty)
    ensurePresent(options: EnsurePresentOptions): Promise<boolean>;
    invokeCommandArgs(args: readonly string[], stdin?: string, signal?: AbortSignal): Promise<ExecResult>;
    spawnCommandArgs(args: readonly string[], onAuthPrompt?: () => void, ownProcessGroup?: boolean, signal?: AbortSignal): Promise<ArgsBackgroundExecResult>;

    // transiently shouty
    invokeCommandArgsWithFeedback(args: readonly string[], uiOptions: string | LongRunningUIOptions): Promise<ExecResult>;

    // proper shouty
    reportResult(execResult: ExecResult, options: ReportResultOptions): Promise<ExecSucceeded | undefined>;
    reportFailure(execResult: FailedExecResult, options: ReportResultOptions): Promise<void>;
    // consider something of the form: succeedOrNotify(execResult: ExecResult, options: ReportResultOptions): execResult is ExecSucceeded;
    promptInstallDependencies(execResult: ExecBinNotFound, message: string): Promise<void>;
    // checkPossibleIncompatibility(): Promise<void>;

    // TODO: can we get rid of these?
    // silent
    parseJSON<T>(execResult: ExecResult): Errorable<T>;
    readTableArgs(args: readonly string[]): Promise<ParsedExecResult<Dictionary<string>[]>>;

    resolveLegacyCommand(): Promise<{ readonly prefix: readonly string[]; readonly cwd?: string; readonly env?: NodeJS.ProcessEnv; readonly wslExecutable?: string } | undefined>;

    dispose(): void;
}

// TODO: move this out of the reporting layer and into the application layer
export interface ReportResultOptions {
    readonly whatFailed?: string;
    readonly updateSchemasOnSuccess?: boolean;
}

export type EnsurePresentOptions = {
    readonly silent?: false;
    readonly warningIfNotPresent: string;
} | {
    readonly silent: true;
};

interface Context {
    readonly host: Host;
    readonly fs: FS;
    readonly shell: Shell;
    readonly pathfinder: ((signal?: AbortSignal) => Promise<string>) | undefined;
    binFound: boolean;
    binPath: string;
    binaryRevision: number;
    readonly binary: ExternalBinary;
    status: FindBinaryStatus | undefined;
}

const KUBECTL_BINARY: ExternalBinary = {
    binBaseName: 'kubectl',
    configKeyName: 'kubectl',
    displayName: 'Kubectl',
    offersInstall: true,
};

// TODO: invalidate this when the context changes or if we know kubectl has changed (e.g. config)
let checkedCompatibility = false;  // We don't want to spam the user (or CPU!) repeatedly running the version check

class KubectlImpl implements Kubectl {
    constructor(
        host: Host,
        fs: FS,
        shell: Shell,
        pathfinder: ((signal?: AbortSignal) => Promise<string>) | undefined,
        kubectlFound: false, // TODO: this is now safe to remove
        watchExecutionConfiguration: boolean,
        watchActiveKubeconfig: boolean,
        private readonly ownedKubectl?: Kubectl
    ) {
        this.context = {
            host : host,
            fs : fs,
            shell : shell,
            pathfinder: pathfinder,
            binFound : kubectlFound,
            binPath : 'kubectl',
            binaryRevision: 0,
            binary: KUBECTL_BINARY,
            status: undefined
        };
        if (watchExecutionConfiguration && host.onDidChangeConfiguration) {
            let executionConfiguration = kubectlExecutionConfiguration(this.context, watchActiveKubeconfig);
            this.configurationChangeDisposable = host.onDidChangeConfiguration((change) => {
                if (!affectsKubectlExecutionConfiguration(change)) {
                    return;
                }
                const nextExecutionConfiguration = kubectlExecutionConfiguration(this.context, watchActiveKubeconfig);
                if (nextExecutionConfiguration === executionConfiguration) {
                    return;
                }
                executionConfiguration = nextExecutionConfiguration;
                this.context.binaryRevision++;
                this.context.binFound = false;
                this.context.binPath = KUBECTL_BINARY.binBaseName;
                this.context.status = undefined;
                checkedCompatibility = false;
                this.terminateOutputTerminals();
            });
        }
    }

    private readonly context: Context;
    private readonly configurationChangeDisposable: Disposable | undefined;
    private childProcesses: ChildProcess[] = [];
    private readonly outputTerminalExecutions = new Set<ProcessTerminalExecution>();
    private readonly pendingOutputTerminalLaunches = new Set<AbortController>();
    private disposed = false;
    private readonly backgroundCancellation = new AbortController();

    checkPresent(errorMessageMode: CheckPresentMessageMode): Promise<boolean> {
        return checkPresent(this.context, errorMessageMode);
    }
    async invokeArgsInNewTerminal(args: readonly string[], terminalName: string, onClose?: (e: Terminal) => any, iconPath?: ThemeIcon): Promise<Disposable> {
        const terminal = await runAsTerminal(this.context, args, terminalName, iconPath);
        if (!terminal) {
            return new Disposable(() => {});
        }
        const disposable = this.context.host.onDidCloseTerminal((closedTerminal) => {
            if (closedTerminal === terminal) {
                onClose?.(closedTerminal);
                disposable.dispose();
            }
        });
        return disposable;
    }
    async invokeArgsInOutputTerminal(args: readonly string[], terminalName: string): Promise<void> {
        const invocation = await resolveTerminalInvocation(this.context, args);
        if (!invocation) {
            return;
        }
        const { revision, ...processOptions } = invocation;
        if (this.disposed || revision !== this.context.binaryRevision) {
            return;
        }
        const cancellation = new AbortController();
        this.pendingOutputTerminalLaunches.add(cancellation);
        try {
            const execution = await this.context.host.runProcessInTerminal(
                { name: terminalName, ...processOptions },
                cancellation.signal
            );
            if (this.disposed || revision !== this.context.binaryRevision) {
                execution.terminate();
                return;
            }
            this.outputTerminalExecutions.add(execution);
            void execution.completed.finally(() => this.outputTerminalExecutions.delete(execution));
        } catch (error) {
            if (!cancellation.signal.aborted && !this.disposed && revision === this.context.binaryRevision) {
                await this.context.host.showErrorMessage(`Unable to start kubectl output terminal: ${String(error)}`);
            }
        } finally {
            this.pendingOutputTerminalLaunches.delete(cancellation);
        }
    }
    async asJsonArgs<T>(args: readonly string[]): Promise<Errorable<T>> {
        try {
            return this.parseJSON<T>(await this.invokeCommandArgs(args));
        } catch (_err) {
            return { succeeded: false, error: ['Kubectl returned invalid JSON.'] };
        }
    }
    async checkPossibleIncompatibility(afterError: ExecResult): Promise<void> {
        if (checkedCompatibility) {
            return;
        }
        if (afterError.resultKind === 'exec-bin-not-found') {
            return;
        }

        checkedCompatibility = true;
        const kubectl = this;
        async function kubectlLoadJSON(args: readonly string[]): Promise<Errorable<compatibility.Version>> {
            const json = ExecResult.map<compatibility.Version>(await kubectl.invokeCommandArgs(args), JSON.parse);
            return ExecResult.asErrorable(json, {});
        }
        const compat = await compatibility.check(kubectlLoadJSON);
        if (!compatibility.isGuaranteedCompatible(compat) && compat.didCheck) {
            const versionAlert = `kubectl version ${compat.clientVersion} may be incompatible with cluster Kubernetes version ${compat.serverVersion}`;
            await this.context.host.showWarningMessage(versionAlert);
        }
    }

    async ensurePresent(options: EnsurePresentOptions): Promise<boolean> {
        if (this.context.pathfinder) {
            return true;
        }

        const status = await findBinary(this.context);
        if (status.found) {
            return true;
        }

        if (!options.silent && !suppressKubectlNotFound()) {
            showErrorMessageWithInstallPrompt(this.context, status, options.warningIfNotPresent);
        }

        return false;
    }

    async invokeCommandArgs(args: readonly string[], stdin?: string, signal?: AbortSignal): Promise<ExecResult> {
        return await invokeForResultArgs(this.context, args, stdin, signal);
    }

    async spawnCommandArgs(args: readonly string[], onAuthPrompt?: () => void, ownProcessGroup = false, signal?: AbortSignal): Promise<ArgsBackgroundExecResult> {
        const linked = linkAbortSignals(this.backgroundCancellation.signal, signal);
        let result: ArgsBackgroundExecResult;
        try {
            result = await invokeBackgroundArgs(this.context, args, linked.signal, onAuthPrompt, ownProcessGroup);
        } finally {
            linked.dispose();
        }
        if (result.resultKind === 'exec-child-process-started') {
            const child = result.childProcess;
            if (this.backgroundCancellation.signal.aborted || signal?.aborted) {
                if (ownProcessGroup) {
                    await terminateProcessTree(child);
                } else if (child.exitCode === null && child.signalCode === null) {
                    const closed = new Promise<void>((resolve) => child.once('close', () => resolve()));
                    child.kill();
                    await closed;
                }
                return { resultKind: 'exec-failed', execProgram: result.execProgram, command: result.command, error: 'Command cancelled.' };
            }
            this.childProcesses.push(child);
            if (ownProcessGroup) {
                const cleanup = () => {
                    void terminateProcessTree(child).catch((error) => console.error(`Unable to terminate kubectl process group: ${String(error)}`));
                };
                this.backgroundCancellation.signal.addEventListener('abort', cleanup, { once: true });
                signal?.addEventListener('abort', cleanup, { once: true });
                // taskkill /T needs the live root; do not target a potentially recycled Windows PID after exit.
                if (process.platform !== 'win32') {
                    child.once('exit', cleanup);
                }
                child.once('close', () => {
                    this.backgroundCancellation.signal.removeEventListener('abort', cleanup);
                    signal?.removeEventListener('abort', cleanup);
                });
            }
            child.once('close', () => {
                this.childProcesses = this.childProcesses.filter((process) => process !== child);
            });
        }
        return result;
    }

    async invokeCommandArgsWithFeedback(args: readonly string[], uiOptions: string | LongRunningUIOptions): Promise<ExecResult> {
        return await this.context.host.longRunning(uiOptions, () =>
            this.invokeCommandArgs(args)
        );
    }

    async reportResult(execResult: ExecResult, options: ReportResultOptions): Promise<ExecSucceeded | undefined> {
        const discardFailureOptions = { whatFailed: options.whatFailed };
        const success = await discardFailureInteractive(this.context, execResult, discardFailureOptions);
        if (success) {
            if (options.updateSchemasOnSuccess) {
                updateYAMLSchema();  // TODO: boo - move to higher level
            }
            host.showInformationMessage(success.stdout);
        } else {
            console.log(logText(this.context, execResult));
            void this.checkPossibleIncompatibility(execResult).catch((error) => {
                console.error(`Unable to check kubectl compatibility after a failure: ${String(error)}`);
            });
        }
        return success;
    }

    async reportFailure(execResult: FailedExecResult, options: ReportResultOptions): Promise<void> {
        const discardFailureOptions = { whatFailed: options.whatFailed };
        const allowInteractive = !(execResult.resultKind === 'exec-bin-not-found' && suppressKubectlNotFound());
        if (allowInteractive) {
            await discardFailureInteractive(this.context, execResult, discardFailureOptions);
        }
        console.log(logText(this.context, execResult));
        void this.checkPossibleIncompatibility(execResult).catch((error) => {
            console.error(`Unable to check kubectl compatibility after a failure: ${String(error)}`);
        });
    }

    async promptInstallDependencies(execResult: ExecBinNotFound, message: string): Promise<void> {
        await showErrorMessageWithInstallPrompt(this.context, execResult.findResult, message);
    }

    parseJSON<T>(execResult: ExecResult): Errorable<T> {
        return parseJSON<T>(execResult);
    }

    async readTableArgs(args: readonly string[]): Promise<ParsedExecResult<Dictionary<string>[]>> {
        const er = await this.invokeCommandArgs(args);
        return ExecResult.map(er, (s) => parseLineOutput(s.split('\n').filter((line) => line.length > 0), KUBECTL_OUTPUT_COLUMN_SEPARATOR));
    }

    async resolveLegacyCommand(): Promise<{ readonly prefix: readonly string[]; readonly cwd?: string; readonly env?: NodeJS.ProcessEnv; readonly wslExecutable?: string } | undefined> {
        while (true) {
            const revision = this.context.binaryRevision;
            const executable = await resolveKubectlPath(this.context, CheckPresentMessageMode.Command, path);
            if (!executable) {
                return undefined;
            }
            const options = this.context.shell.execOpts();
            let prefix: readonly string[];
            let environment = options.env;
            let wslExecutable: string | undefined;
            if (getUseWsl()) {
                const wsl = getWindowsSystemExecutable('wsl.exe', environment || process.env);
                if (!wsl) {
                    return undefined;
                }
                prefix = [executable];
                wslExecutable = wsl;
                environment = wslTerminalEnvironment(environment || process.env);
            } else {
                prefix = [executable];
            }
            if (revision === this.context.binaryRevision) {
                return { prefix, cwd: options.cwd, env: environment, ...(wslExecutable ? { wslExecutable } : {}) };
            }
        }
    }

    dispose() {
        this.disposed = true;
        this.configurationChangeDisposable?.dispose();
        this.ownedKubectl?.dispose();
        this.backgroundCancellation.abort();
        this.terminateOutputTerminals();
        this.childProcesses.forEach((child) => {
            void terminateProcessTree(child).catch((error) => console.error(`Unable to terminate kubectl background process: ${String(error)}`));
        });
    }

    private terminateOutputTerminals(): void {
        const pending = [...this.pendingOutputTerminalLaunches];
        this.pendingOutputTerminalLaunches.clear();
        pending.forEach((cancellation) => cancellation.abort());
        const executions = [...this.outputTerminalExecutions];
        this.outputTerminalExecutions.clear();
        executions.forEach((execution) => execution.terminate());
    }
}

function kubectlExecutionConfiguration(context: Context, includeActiveKubeconfig: boolean): string {
    return JSON.stringify({
        useWsl: !!getUseWsl(),
        configuredPath: getToolPath(context.host, context.shell, KUBECTL_BINARY.configKeyName),
        ...(includeActiveKubeconfig ? { activeKubeconfig: getActiveKubeconfig() } : {}),
    });
}

function affectsKubectlExecutionConfiguration(change: { affectsConfiguration(section: string): boolean }): boolean {
    return [
        'vs-kubernetes',
        'vscode-kubernetes.kubectl-path',
        'vscode-kubernetes.kubectl-path-windows',
        'vscode-kubernetes.kubectl-path-mac',
        'vscode-kubernetes.kubectl-path-linux',
    ].some((section) => change.affectsConfiguration(section));
}

export function create(versioning: KubectlVersioning, host: Host, fs: FS, shell: Shell): Kubectl {
    if (versioning === KubectlVersioning.Infer) {
        return createAutoVersioned(host, fs, shell);
    }
    return createSingleVersion(host, fs, shell);
}

function createSingleVersion(host: Host, fs: FS, shell: Shell): Kubectl {
    return new KubectlImpl(host, fs, shell, undefined, false, true, true);
}

function createAutoVersioned(host: Host, fs: FS, shell: Shell): Kubectl {
    const bootstrapper = createSingleVersion(host, fs, shell);
    const pathfinder = async (signal?: AbortSignal) => (await ensureSuitableKubectl(bootstrapper, shell, host, signal)) || 'kubectl';
    return new KubectlImpl(host, fs, shell, pathfinder, false, true, true, bootstrapper);
}

function linkAbortSignals(...signals: Array<AbortSignal | undefined>): { readonly signal: AbortSignal; dispose(): void } {
    const controller = new AbortController();
    const abort = () => controller.abort();
    for (const signal of signals) {
        if (signal?.aborted) {
            controller.abort();
        } else {
            signal?.addEventListener('abort', abort, { once: true });
        }
    }
    return {
        signal: controller.signal,
        dispose: () => signals.forEach((signal) => signal?.removeEventListener('abort', abort)),
    };
}

export function createOnBinary(host: Host, fs: FS, shell: Shell, bin: string): Kubectl {
    const pathfinder = async () => bin;
    return new KubectlImpl(host, fs, shell, pathfinder, false, false, false);
}

export enum CheckPresentMessageMode {
    Command,
    Silent,
}

async function checkPresent(context: Context, errorMessageMode: CheckPresentMessageMode): Promise<boolean> {
    while (true) {
        if (context.binFound || context.pathfinder) {
            return true;
        }

        const revision = context.binaryRevision;
        const present = await checkForKubectlInternal(context, errorMessageMode);
        if (revision === context.binaryRevision) {
            return present;
        }
    }
}

async function checkForKubectlInternal(context: Context, errorMessageMode: CheckPresentMessageMode): Promise<boolean> {
    const binName = 'kubectl';
    const bin = getToolPath(context.host, context.shell, binName);

    const contextMessage = getCheckKubectlContextMessage(errorMessageMode);
    const inferFailedMessage = `Could not find "${binName}" binary.${contextMessage}`;
    const configuredFileMissingMessage = `${bin} does not exist! ${contextMessage}`;

    return await binutil.checkForBinary(context, bin, binName, inferFailedMessage, configuredFileMissingMessage, errorMessageMode !== CheckPresentMessageMode.Silent);
}

function getCheckKubectlContextMessage(errorMessageMode: CheckPresentMessageMode): string {
    if (errorMessageMode === CheckPresentMessageMode.Command) {
        return ' Cannot execute command.';
    }
    return '';
}

async function runAsTerminal(context: Context, command: readonly string[], terminalName: string, iconPath?: ThemeIcon): Promise<Terminal | undefined> {
    const invocation = await resolveTerminalInvocation(context, command);
    if (!invocation) {
        return undefined;
    }
    const terminal = context.host.createTerminal(terminalName, invocation.executable, [...invocation.args], iconPath);
    terminal.show();
    return terminal;
}

type ResolvedTerminalInvocation = Omit<ProcessTerminalOptions, 'name'> & { readonly revision: number };

async function resolveTerminalInvocation(context: Context, args: readonly string[]): Promise<ResolvedTerminalInvocation | undefined> {
    while (true) {
        const revision = context.binaryRevision;
        const executable = await resolveKubectlPath(context, CheckPresentMessageMode.Command, path);
        if (!executable) {
            return undefined;
        }
        const execOpts = context.shell.execOpts();
        let invocation: Omit<ProcessTerminalOptions, 'name'>;
        if (getUseWsl()) {
            const environment = wslTerminalEnvironment(execOpts.env || process.env);
            const wsl = getWindowsSystemExecutable('wsl.exe', environment);
            if (!wsl) {
                await context.host.showErrorMessage('Unable to find the Windows system WSL executable.');
                return undefined;
            }
            invocation = {
                executable: wsl,
                args: ['--exec', executable, ...args],
                cwd: execOpts.cwd,
                env: environment,
            };
        } else {
            if (binutil.isWindowsCommandScript(context.shell, executable)) {
                await context.host.showErrorMessage(`Cannot launch configured kubectl command script '${executable}' without a shell. Configure a kubectl.exe path instead.`);
                return undefined;
            }
            invocation = {
                executable,
                args: [...args],
                cwd: execOpts.cwd,
                env: execOpts.env,
            };
        }
        if (revision === context.binaryRevision) {
            return { ...invocation, revision };
        }
    }
}

async function resolveKubectlPath(
    context: Context,
    errorMessageMode: CheckPresentMessageMode,
    resolvePath: (context: Context) => Promise<string>
): Promise<string | undefined> {
    while (true) {
        const revision = context.binaryRevision;
        if (!await checkPresent(context, errorMessageMode)) {
            if (revision !== context.binaryRevision) {
                continue;
            }
            return undefined;
        }
        const executable = await resolvePath(context);
        if (revision === context.binaryRevision) {
            return executable;
        }
    }
}

async function unquotedBaseKubectlPath(context: Context): Promise<string> {
    if (context.pathfinder) {
        return await context.pathfinder();
    }
    let bin = getToolPath(context.host, context.shell, 'kubectl');
    if (!bin) {
        bin = 'kubectl';
    }
    return bin;
}

async function path(context: Context): Promise<string> {
    const bin = context.pathfinder ? await context.pathfinder() :
        (context.binFound ? context.binPath : await unquotedBaseKubectlPath(context));
    return binutil.execPath(context.shell, bin);
}
