import { Terminal, Disposable, ThemeIcon } from 'vscode';
import { ChildProcess, spawn as spawnChildProcess } from "child_process";
import { Host, host, LongRunningUIOptions, ProcessTerminalExecution, ProcessTerminalOptions } from './host';
import { FS } from './fs';
import { Shell, ShellResult } from './shell';
import * as binutil from './binutil';
import { Errorable } from './errorable';
import { parseLineOutput } from './outputUtils';
import * as compatibility from './components/kubectl/compatibility';
import { getActiveKubeconfig, getToolPath, affectsUs, getUseWsl, KubectlVersioning, suppressKubectlNotFound } from './components/config/config';
import { ensureSuitableKubectl, findCachedKubectl } from './components/kubectl/autoversion';
import { clusterAccess } from './components/clusteraccess/cluster-access';
import { invokeForResult, invokeForResultArgs, ExternalBinary, FindBinaryStatus, ExecResult, ExecSucceeded, discardFailureInteractive, logText, parseJSON, findBinary, showErrorMessageWithInstallPrompt, parseTable, ExecBinNotFound, invokeTracking, FailedExecResult, ParsedExecResult, parseLinedText, BackgroundExecResult, invokeBackground, RunningProcess, ArgsBackgroundExecResult, invokeBackgroundArgs } from './binutilplusplus';
import { updateYAMLSchema } from './yaml-support/yaml-schema';
import { Dictionary } from './utils/dictionary';
import { getWindowsSystemExecutable } from './wsl';

const KUBECTL_OUTPUT_COLUMN_SEPARATOR = /\s\s+/g;

export interface Kubectl {
    // entangledly shouty but retained for API backcompat
    legacyInvokeAsync(command: string, stdin?: string): Promise<ShellResult | undefined>;
    legacySpawnAsChild(command: string[]): Promise<ChildProcess | undefined>;

    invokeInNewTerminal(command: string, terminalName: string, onClose?: (e: Terminal) => any, pipeTo?: string, iconPath?: ThemeIcon): Promise<Disposable>;
    invokeInSharedTerminal(command: string): Promise<void>;
    runAsTerminal(command: string[], terminalName: string): Promise<void>;
    invokeArgsInNewTerminal(args: readonly string[], terminalName: string, onClose?: (e: Terminal) => any, iconPath?: ThemeIcon): Promise<Disposable>;
    invokeArgsInOutputTerminal(args: readonly string[], terminalName: string): Promise<void>;

    // TODO: analyse uses for these and convert these over
    asLines(command: string): Promise<Errorable<string[]>>;
    asJson<T>(command: string): Promise<Errorable<T>>;
    asJsonArgs<T>(args: readonly string[]): Promise<Errorable<T>>;

    // silent (unless you explicitly ask it to be shouty)
    ensurePresent(options: EnsurePresentOptions): Promise<boolean>;
    invokeCommand(command: string, stdin?: string): Promise<ExecResult>;
    invokeCommandArgs(args: readonly string[], stdin?: string): Promise<ExecResult>;
    invokeCommandThen<T>(command: string, fn: (execResult: ExecResult) => T): Promise<T>;
    observeCommand(args: string[]): Promise<RunningProcess>;
    spawnCommand(args: string[]): Promise<BackgroundExecResult>;
    spawnCommandArgs(args: readonly string[]): Promise<ArgsBackgroundExecResult>;

    // transiently shouty
    invokeCommandWithFeedback(command: string, uiOptions: string | LongRunningUIOptions): Promise<ExecResult>;
    invokeCommandArgsWithFeedback(args: readonly string[], uiOptions: string | LongRunningUIOptions): Promise<ExecResult>;
    invokeCommandWithFeedbackThen<T>(command: string, uiOptions: string | LongRunningUIOptions, fn: (execResult: ExecResult) => T): Promise<T>;

    // proper shouty
    reportResult(execResult: ExecResult, options: ReportResultOptions): Promise<ExecSucceeded | undefined>;
    reportFailure(execResult: FailedExecResult, options: ReportResultOptions): Promise<void>;
    // consider something of the form: succeedOrNotify(execResult: ExecResult, options: ReportResultOptions): execResult is ExecSucceeded;
    promptInstallDependencies(execResult: ExecBinNotFound, message: string): Promise<void>;
    // checkPossibleIncompatibility(): Promise<void>;

    // TODO: can we get rid of these?
    // silent
    parseJSON<T>(execResult: ExecResult): Errorable<T>;
    parseTable(execResult: ExecResult): Errorable<Dictionary<string>[]>;

    // readXxx = invokeCommand + parseXxx
    // silent
    readJSON<T>(command: string): Promise<ParsedExecResult<T>>;
    readTable(command: string): Promise<ParsedExecResult<Dictionary<string>[]>>;
    readTableArgs(args: readonly string[]): Promise<ParsedExecResult<Dictionary<string>[]>>;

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
    readonly pathfinder: (() => Promise<string | undefined>) | undefined;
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
        pathfinder: Context['pathfinder'],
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
                if (affectsUs(change)) {
                    this.disposeSharedTerminal();
                }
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
                this.disposeSharedTerminal();
                this.terminateOutputTerminals();
            });
        }
    }

    private readonly context: Context;
    private readonly configurationChangeDisposable: Disposable | undefined;
    private sharedTerminal: Terminal | null = null;
    private sharedTerminalConfigurationDisposable: Disposable | undefined;
    private sharedTerminalCloseDisposable: Disposable | undefined;
    private childProcesses: ChildProcess[] = [];
    private readonly outputTerminalExecutions = new Set<ProcessTerminalExecution>();
    private readonly pendingOutputTerminalLaunches = new Set<AbortController>();
    private disposed = false;
    private readonly backgroundCancellation = new AbortController();

    checkPresent(errorMessageMode: CheckPresentMessageMode): Promise<boolean> {
        return checkPresent(this.context, errorMessageMode);
    }
    legacyInvokeAsync(command: string, stdin?: string, callback?: (proc: ChildProcess) => void): Promise<ShellResult | undefined> {
        return invokeAsync(this.context, command, stdin, callback);
    }
    legacySpawnAsChild(command: string[]): Promise<ChildProcess | undefined> {
        return spawnAsChild(this.context, command, (child) => {
            if (child) {
                this.childProcesses.push(child);
            }
        });
    }
    async invokeInNewTerminal(command: string, terminalName: string, onClose?: (e: Terminal) => any, pipeTo?: string, iconPath?: ThemeIcon): Promise<Disposable> {
        const terminal = await createLegacyTerminal(this.context, command, pipeTo, terminalName, iconPath);
        if (!terminal) {
            return new Disposable(() => {});
        }
        const disposable = this.context.host.onDidCloseTerminal(onClose ? onClose : onCloseDefault(terminal.processId));
        return disposable;
    }
    async invokeInSharedTerminal(command: string): Promise<void> {
        const revision = this.context.binaryRevision;
        if (!await checkPresent(this.context, CheckPresentMessageMode.Command)) {
            return;
        }
        if (revision !== this.context.binaryRevision) {
            return this.invokeInSharedTerminal(command);
        }
        const terminal = this.getSharedTerminal();
        sendToTerminal(command, undefined, terminal);
    }
    async runAsTerminal(command: string[], terminalName: string): Promise<void> {
        await runAsTerminal(this.context, command, terminalName);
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
            void execution.completed.then((code) => {
                this.outputTerminalExecutions.delete(execution);
                if (code === 0 && !this.disposed && revision === this.context.binaryRevision) {
                    clusterAccess.requestSucceeded(args[0]);
                }
            });
        } catch (error) {
            if (!cancellation.signal.aborted && !this.disposed && revision === this.context.binaryRevision) {
                await this.context.host.showErrorMessage(`Unable to start kubectl output terminal: ${String(error)}`);
            }
        } finally {
            this.pendingOutputTerminalLaunches.delete(cancellation);
        }
    }
    asLines(command: string): Promise<Errorable<string[]>> {
        return asLines(this.context, command);
    }
    fromLines(command: string): Promise<Errorable<{ [key: string]: string }[]>> {
        return fromLines(this.context, command);
    }
    asJson<T>(command: string): Promise<Errorable<T>> {
        return asJson(this.context, command);
    }
    async asJsonArgs<T>(args: readonly string[]): Promise<Errorable<T>> {
        try {
            return this.parseJSON<T>(await this.invokeCommandArgs(args));
        } catch (_err) {
            return { succeeded: false, error: ['Kubectl returned invalid JSON.'] };
        }
    }
    private getSharedTerminal(): Terminal {
        if (!this.sharedTerminal) {
            this.sharedTerminal = this.context.host.createTerminal('kubectl');
            this.sharedTerminalCloseDisposable = this.context.host.onDidCloseTerminal((terminal) => {
                if (terminal === this.sharedTerminal) {
                    this.sharedTerminal = null;
                    this.sharedTerminalCloseDisposable?.dispose();
                    this.sharedTerminalCloseDisposable = undefined;
                }
            });
            if (!this.configurationChangeDisposable) {
                this.sharedTerminalConfigurationDisposable ??= this.context.host.onDidChangeConfiguration((change) => {
                    if (affectsUs(change)) {
                        this.disposeSharedTerminal();
                    }
                });
            }
        }
        return this.sharedTerminal;
    }

    private disposeSharedTerminal(): void {
        const terminal = this.sharedTerminal;
        this.sharedTerminal = null;
        this.sharedTerminalCloseDisposable?.dispose();
        this.sharedTerminalCloseDisposable = undefined;
        terminal?.dispose();
    }

    async checkPossibleIncompatibility(afterError: ExecResult): Promise<void> {
        if (checkedCompatibility || !clusterAccess.isAllowed()) {
            return;
        }
        if (afterError.resultKind === 'exec-bin-not-found') {
            return;
        }

        checkedCompatibility = true;
        const kubectl = this;
        async function kubectlLoadJSON(cmd: string): Promise<Errorable<compatibility.Version>> {
            const json = await kubectl.readJSON<compatibility.Version>(cmd);
            return ExecResult.asErrorable(json, {});
        }
        const compat = await compatibility.check(kubectlLoadJSON);
        if (!compatibility.isGuaranteedCompatible(compat) && compat.didCheck) {
            const versionAlert = `kubectl version ${compat.clientVersion} may be incompatible with cluster Kubernetes version ${compat.serverVersion}`;
            this.context.host.showWarningMessage(versionAlert);
        }
    }

    async localPath(): Promise<string | undefined> {
        const status = await findBinary(this.context);
        if (status.found && status.how !== 'pathfinder') {
            return binutil.isFullyQualifiedPathEntry(status.where, this.context.shell.isWindows()) ? status.where : undefined;
        }
        return getUseWsl() ? undefined : findCachedKubectl(this.context.shell);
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

    async invokeCommand(command: string, stdin?: string): Promise<ExecResult> {
        const result = await invokeForResult(this.context, command, stdin);
        if (ExecResult.succeeded(result)) {
            clusterAccess.requestSucceeded(command);
        }
        return result;
    }

    async invokeCommandArgs(args: readonly string[], stdin?: string): Promise<ExecResult> {
        const result = await invokeForResultArgs(this.context, args, stdin);
        if (ExecResult.succeeded(result)) {
            clusterAccess.requestSucceeded(args[0]);
        }
        return result;
    }

    async invokeCommandThen<T>(command: string, fn: (execResult: ExecResult) => T): Promise<T> {
        const er = await this.invokeCommand(command);
        const result = fn(er);
        return result;
    }

    async observeCommand(args: string[]): Promise<RunningProcess> {
        return await invokeTracking(this.context, args);
    }

    async spawnCommand(args: string[]): Promise<BackgroundExecResult> {
        const execResult = await invokeBackground(this.context, args);
        if (execResult.resultKind === 'exec-child-process-started') {
            this.childProcesses.push(execResult.childProcess);
        }
        return execResult;
    }

    async spawnCommandArgs(args: readonly string[]): Promise<ArgsBackgroundExecResult> {
        const result = await invokeBackgroundArgs(this.context, args, this.backgroundCancellation.signal);
        if (result.resultKind === 'exec-child-process-started') {
            const child = result.childProcess;
            if (this.backgroundCancellation.signal.aborted) {
                if (child.exitCode === null && child.signalCode === null) {
                    const closed = new Promise<void>((resolve) => child.once('close', () => resolve()));
                    child.kill();
                    await closed;
                }
                return { resultKind: 'exec-failed', execProgram: result.execProgram, command: result.command, error: 'Command cancelled.' };
            }
            this.childProcesses.push(child);
            child.once('close', () => {
                this.childProcesses = this.childProcesses.filter((process) => process !== child);
            });
        }
        return result;
    }

    async invokeCommandWithFeedback(command: string, uiOptions: string | LongRunningUIOptions): Promise<ExecResult> {
        return await this.context.host.longRunning(uiOptions, () =>
            this.invokeCommand(command)
        );
    }

    async invokeCommandArgsWithFeedback(args: readonly string[], uiOptions: string | LongRunningUIOptions): Promise<ExecResult> {
        return await this.context.host.longRunning(uiOptions, () =>
            this.invokeCommandArgs(args)
        );
    }

    async invokeCommandWithFeedbackThen<T>(command: string, uiOptions: string | LongRunningUIOptions, fn: (execResult: ExecResult) => T): Promise<T> {
        const er = await this.context.host.longRunning(uiOptions, () =>
            this.invokeCommand(command)
        );
        const result = fn(er);
        return result;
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
            this.checkPossibleIncompatibility(execResult);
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
        this.checkPossibleIncompatibility(execResult);
    }

    async promptInstallDependencies(execResult: ExecBinNotFound, message: string): Promise<void> {
        await showErrorMessageWithInstallPrompt(this.context, execResult.findResult, message);
    }

    parseJSON<T>(execResult: ExecResult): Errorable<T> {
        return parseJSON<T>(execResult);
    }

    parseTable(execResult: ExecResult): Errorable<Dictionary<string>[]> {
        return parseTable(execResult, KUBECTL_OUTPUT_COLUMN_SEPARATOR);
    }

    async readJSON<T>(command: string): Promise<ParsedExecResult<T>> {
        const er = await this.invokeCommand(command);
        return ExecResult.map(er, (s) => JSON.parse(s) as T);
    }

    async readTable(command: string): Promise<ParsedExecResult<Dictionary<string>[]>> {
        const er = await this.invokeCommand(command);
        return ExecResult.map(er, (s) => parseLinedText(s, KUBECTL_OUTPUT_COLUMN_SEPARATOR));
    }

    async readTableArgs(args: readonly string[]): Promise<ParsedExecResult<Dictionary<string>[]>> {
        const er = await this.invokeCommandArgs(args);
        return ExecResult.map(er, (s) => parseLinedText(s, KUBECTL_OUTPUT_COLUMN_SEPARATOR));
    }

    dispose() {
        this.disposed = true;
        this.configurationChangeDisposable?.dispose();
        this.sharedTerminalConfigurationDisposable?.dispose();
        this.disposeSharedTerminal();
        this.ownedKubectl?.dispose();
        this.backgroundCancellation.abort();
        this.terminateOutputTerminals();
        this.childProcesses.forEach((child) => {
            if (!child.killed) {
                child.kill();
            }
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

function onCloseDefault(processId: Thenable<number | undefined>): (e: Terminal) => any {
    return async (t) => {
        if (t.exitStatus
            && t.exitStatus.code) {
            return;
        }
        const terminalProcessId = await processId;
        const eventProcessId = await t.processId;
        if (eventProcessId !== terminalProcessId) {
            return;
        }
        t.dispose();
    };
}

export function create(versioning: KubectlVersioning, host: Host, fs: FS, shell: Shell): Kubectl {
    if (versioning === KubectlVersioning.Infer) {
        return createAutoVersioned(host, fs, shell);
    }
    return createSingleVersion(host, fs, shell);
}

function createSingleVersion(host: Host, fs: FS, shell: Shell): KubectlImpl {
    return new KubectlImpl(host, fs, shell, undefined, false, true, true);
}

function createAutoVersioned(host: Host, fs: FS, shell: Shell): Kubectl {
    const bootstrapper = createSingleVersion(host, fs, shell);
    const pathfinder = async () => {
        const isAllowed = clusterAccess.captureAccess();
        if (!isAllowed()) {
            return bootstrapper.localPath();
        }
        const inferred = await ensureSuitableKubectl(bootstrapper, shell, host, isAllowed);
        if (!isAllowed()) {
            return undefined;
        }
        const bin = inferred ?? await bootstrapper.localPath();
        return isAllowed() ? bin : undefined;
    };
    return new KubectlImpl(host, fs, shell, pathfinder, false, true, true, bootstrapper);
}

export function createLocal(host: Host, fs: FS, shell: Shell): Kubectl {
    const bootstrapper = createSingleVersion(host, fs, shell);
    return new KubectlImpl(host, fs, shell, () => bootstrapper.localPath(), false, true, true, bootstrapper);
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

async function invokeAsync(context: Context, command: string, stdin?: string, callback?: (proc: ChildProcess) => void): Promise<ShellResult | undefined> {
    const bin = await resolveKubectlPath(context, CheckPresentMessageMode.Command, baseKubectlPath);
    if (bin) {
        const cmd = `${bin} ${command}`;
        let sr: ShellResult | undefined;
        if (stdin) {
            sr = await context.shell.exec(cmd, stdin);
        } else {
            sr = await context.shell.execStreaming(cmd, callback);
        }
        if (sr?.code === 0) {
            clusterAccess.requestSucceeded(command);
        } else if (sr) {
            checkPossibleIncompatibilityLegacy(context);
        }
        return sr;
    } else {
        return { code: -1, stdout: '', stderr: '' };
    }
}

async function checkPossibleIncompatibilityLegacy(context: Context): Promise<void> {
    if (checkedCompatibility || !clusterAccess.isAllowed()) {
        return;
    }
    checkedCompatibility = true;
    const compat = await compatibility.check((cmd) => asJson<compatibility.Version>(context, cmd));
    if (!compatibility.isGuaranteedCompatible(compat) && compat.didCheck) {
        const versionAlert = `kubectl version ${compat.clientVersion} may be incompatible with cluster Kubernetes version ${compat.serverVersion}`;
        context.host.showWarningMessage(versionAlert);
    }
}

async function spawnAsChild(context: Context, command: string[], callback?: (proc: ChildProcess) => void): Promise<ChildProcess | undefined> {
    const executable = await resolveKubectlPath(context, CheckPresentMessageMode.Command, path);
    if (executable) {
        const child = await spawnChildProcess(executable, command, context.shell.execOpts());
        if (callback) {
            callback(child);
        }
        return child;
    }
    return undefined;
}

function sendToTerminal(command: string, pipeTo: string | undefined, terminal: Terminal): void {
    // This legacy API runs in the user's configured terminal shell. Feature migrations replace it with direct argv terminals.
    const kubectlCommand = `kubectl ${command}`;
    terminal.sendText(pipeTo ? `${kubectlCommand} | ${pipeTo}` : kubectlCommand);
    terminal.show();
}

async function createLegacyTerminal(
    context: Context,
    command: string,
    pipeTo: string | undefined,
    terminalName: string,
    iconPath?: ThemeIcon
): Promise<Terminal | undefined> {
    while (true) {
        const revision = context.binaryRevision;
        if (!await checkPresent(context, CheckPresentMessageMode.Command)) {
            if (revision !== context.binaryRevision) {
                continue;
            }
            return undefined;
        }
        if (revision !== context.binaryRevision) {
            continue;
        }
        const terminal = context.host.createTerminal(terminalName, undefined, undefined, iconPath);
        if (revision !== context.binaryRevision) {
            terminal.dispose();
            continue;
        }
        sendToTerminal(command, pipeTo, terminal);
        return terminal;
    }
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

function wslTerminalEnvironment(environment: NodeJS.ProcessEnv): NodeJS.ProcessEnv {
    const shared = (environment.WSLENV || '')
        .split(':')
        .filter((entry) => entry.length > 0 && entry.split('/')[0] !== 'KUBECONFIG');
    shared.push('KUBECONFIG/u');
    return { ...environment, WSLENV: shared.join(':') };
}

async function resolveKubectlPath(
    context: Context,
    errorMessageMode: CheckPresentMessageMode,
    resolvePath: (context: Context) => Promise<string | undefined>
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

async function unquotedBaseKubectlPath(context: Context): Promise<string | undefined> {
    if (context.pathfinder) {
        return await context.pathfinder();
    }
    let bin = getToolPath(context.host, context.shell, 'kubectl');
    if (!bin) {
        bin = 'kubectl';
    }
    return bin;
}

async function baseKubectlPath(context: Context): Promise<string | undefined> {
    let bin = await unquotedBaseKubectlPath(context);
    if (bin && bin.includes(' ')) {
        bin = `"${bin}"`;
    }
    return bin;
}

async function asLines(context: Context, command: string): Promise<Errorable<string[]>> {
    const shellResult = await invokeAsync(context, command, undefined, killProcessCallback);
    if (!shellResult) {
        return { succeeded: false, error: [`Unable to run command (${command})`] };
    }

    if (shellResult.code === 0) {
        let lines = shellResult.stdout.split('\n');
        lines.shift();
        lines = lines.filter((l) => l.length > 0);
        return { succeeded: true, result: lines };

    }
    return { succeeded: false, error: [ shellResult.stderr ] };
}

async function fromLines(context: Context, command: string): Promise<Errorable<{ [key: string]: string }[]>> {
    const shellResult = await invokeAsync(context, command, undefined, killProcessCallback);
    if (!shellResult) {
        return { succeeded: false, error: [`Unable to run command (${command})`] };
    }

    if (shellResult.code === 0) {
        let lines = shellResult.stdout.split('\n');
        lines = lines.filter((l) => l.length > 0);
        const parsedOutput = parseLineOutput(lines, KUBECTL_OUTPUT_COLUMN_SEPARATOR);
        return { succeeded: true, result: parsedOutput };
    }
    return { succeeded: false, error: [ shellResult.stderr ] };
}

async function asJson<T>(context: Context, command: string): Promise<Errorable<T>> {
    const shellResult = await invokeAsync(context, command, undefined, killProcessCallback);
    if (!shellResult) {
        return { succeeded: false, error: [`Unable to run command (${command})`] };
    }

    if (shellResult.code === 0) {
        return { succeeded: true, result: JSON.parse(shellResult.stdout.trim()) as T };

    }
    return { succeeded: false, error: [ shellResult.stderr ] };
}

function killProcessCallback(): (process: ChildProcess) => void {
    return (process: ChildProcess) => {
        if (!process.killed) {
            process.kill();
        }
    };
}

async function path(context: Context): Promise<string | undefined> {
    const bin = context.pathfinder ? await context.pathfinder() :
        (context.binFound ? context.binPath : await unquotedBaseKubectlPath(context));
    return bin && binutil.execPath(context.shell, bin);
}
