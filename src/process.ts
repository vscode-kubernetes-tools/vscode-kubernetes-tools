import { spawn, spawnSync } from 'child_process';
import type { ChildProcess, SpawnOptions, SpawnSyncOptionsWithStringEncoding } from 'child_process';
import * as path from 'path';
import * as fs from 'fs';
import { WINDOWS_JOB_LAUNCHER } from './windows-process';

export type { ChildProcess };

export interface CommandInvocation {
    readonly executable: string;
    readonly args: readonly string[];
    readonly argv0?: string;
    readonly cwd?: string;
    readonly env?: NodeJS.ProcessEnv;
}

export interface ProcessResult {
    readonly code: number;
    readonly stdout: string;
    readonly stderr: string;
}

export interface SyncCommandInvocation extends CommandInvocation {
    readonly timeoutMs?: number;
    readonly maxBufferBytes?: number;
    readonly stdio?: 'ignore' | 'pipe';
}

const MAX_BUFFER_BYTES = 20 * 1024 * 1024;

export function renderArgsForDisplay(args: readonly string[]): string {
    return args.map((arg) => JSON.stringify(arg)).join(' ');
}

type OwnedProcessTree =
    { readonly kind: 'posix-group'; readonly pid: number } |
    { readonly kind: 'windows-job' };

const ownedTrees = new WeakMap<ChildProcess, OwnedProcessTree>();
const terminations = new WeakMap<ChildProcess, Promise<void>>();
const closedChildren = new WeakSet<ChildProcess>();

function trackClose(child: ChildProcess): ChildProcess {
    child.once('close', () => closedChildren.add(child));
    return child;
}

export function spawnCommand(invocation: CommandInvocation, ownProcessTree = false): ChildProcess {
    if (ownProcessTree && process.platform === 'win32') {
        return spawnWindowsJob(invocation);
    }
    const options: SpawnOptions = {
        argv0: invocation.argv0,
        cwd: invocation.cwd,
        env: invocation.env,
        shell: false,
        windowsHide: true,
        ...(ownProcessTree && process.platform !== 'win32' ? { detached: true } : {}),
    };
    const child = spawn(invocation.executable, [...invocation.args], { ...options, shell: false });
    if (ownProcessTree && child.pid && Number.isSafeInteger(child.pid) && child.pid > 0) {
        ownedTrees.set(child, { kind: 'posix-group', pid: child.pid });
    }
    return trackClose(child);
}

// The returned child is a supervisor whose non-inheritable job handle owns the
// target and descendants. Killing that exact ChildProcess closes the job handle,
// even when the target exited first. Never fall back to an uncontained launch.
export function spawnWindowsJob(invocation: CommandInvocation, windowsVerbatimArguments = false, completion: 'target-exit' | 'legacy-output' = 'target-exit'): ChildProcess {
    const launcher = windowsSystemExecutable('WindowsPowerShell\\v1.0\\powershell.exe', process.env);
    if (!launcher) { throw new Error('Unable to locate the Windows Job Object launcher.'); }
    const environment = invocation.env || process.env;
    if ([invocation.executable, ...invocation.args, invocation.argv0 || '', invocation.cwd || '',
        ...Object.keys(environment), ...Object.values(environment)].some((value) => value?.includes('\0'))) {
        throw new Error('Process launch values must not contain null bytes.');
    }
    const keys = Object.keys(environment).sort();
    const seen = new Set<string>();
    const entries = keys.filter((key) => {
        if (environment[key] === undefined || seen.has(key.toUpperCase())) { return false; }
        seen.add(key.toUpperCase());
        return true;
    }).map((key) => `${key}=${environment[key]}`);
    const config = {
        executable: resolveWindowsJobExecutable(invocation.executable, invocation.cwd, environment),
        args: invocation.args,
        argv0: invocation.argv0 || invocation.executable,
        cwd: invocation.cwd,
        environment: entries.join('\0') + '\0\0',
        verbatim: windowsVerbatimArguments,
        retainDescendantOutput: completion === 'legacy-output',
    };
    const payload = Buffer.from(JSON.stringify(config)).toString('base64');
    const launcherEnvironment = { ...process.env };
    const chunks = Math.ceil(payload.length / 16000);
    launcherEnvironment.VSCODE_KUBERNETES_JOB_CHUNKS = String(chunks);
    for (let i = 0; i < chunks; i++) {
        launcherEnvironment[`VSCODE_KUBERNETES_JOB_CONFIG_${i}`] = payload.slice(i * 16000, (i + 1) * 16000);
    }
    const child = spawn(launcher, ['-NoLogo', '-NoProfile', '-NonInteractive', '-EncodedCommand', Buffer.from(WINDOWS_JOB_LAUNCHER, 'utf16le').toString('base64')], {
        env: launcherEnvironment,
        windowsHide: true,
        shell: false,
    });
    ownedTrees.set(child, { kind: 'windows-job' });
    return trackClose(child);
}

function resolveWindowsJobExecutable(executable: string, cwd: string | undefined, environment: NodeJS.ProcessEnv): string {
    if (path.win32.isAbsolute(executable)) { return executable; }
    const directory = cwd || process.cwd();
    const pathKey = Object.keys(environment).sort().find((key) => key.toUpperCase() === 'PATH');
    const directories = /[\\/]/.test(executable) ? [directory] :
        [directory, ...(pathKey ? environment[pathKey] || '' : '').split(';')];
    for (const entry of directories) {
        const base = path.win32.resolve(directory, entry.replace(/^"|"$/g, ''), executable);
        for (const candidate of path.win32.extname(base) ? [base] : [base + '.exe', base]) {
            try { if (fs.statSync(candidate).isFile()) { return candidate; } } catch { /* continue searching */ }
        }
    }
    throw new Error(`Unable to resolve Windows executable '${executable}'.`);
}

// Only signal negative PIDs for groups created above. A leader's exit or pipe
// closure does not mean its credential helpers have exited too.
export function terminateProcessTree(child: ChildProcess): Promise<void> {
    const existing = terminations.get(child);
    if (existing) {
        return existing;
    }
    const tree = ownedTrees.get(child);
    const termination = tree?.kind === 'posix-group' ? terminateOwnedGroup(child, tree.pid) : terminateChild(child);
    terminations.set(child, termination);
    return termination;
}

// Listen before signalling: close can race with both TERM and KILL. The bounded
// wait starts after signalling finishes, allowing exited leaders' pipes to drain.
async function awaitCloseDuring(child: ChildProcess, terminate: () => Promise<void>): Promise<void> {
    let closed = closedChildren.has(child);
    let complete!: () => void;
    const completion = new Promise<void>((resolve) => { complete = resolve; });
    const onClose = () => { closed = true; complete(); };
    child.once('close', onClose);
    let timer: NodeJS.Timeout | undefined;
    try {
        await terminate();
        if (closed) { return; }
        await Promise.race([
            completion,
            new Promise<never>((_resolve, reject) => {
                timer = setTimeout(() => reject(new Error('Process cleanup timed out waiting for close.')), 2000);
            }),
        ]);
    } finally {
        if (timer) { clearTimeout(timer); }
        child.off('close', onClose);
    }
}

async function terminateOwnedGroup(child: ChildProcess, group: number): Promise<void> {
    await awaitCloseDuring(child, async () => {
        await terminateGroup(group);
    });
}

async function terminateGroup(group: number): Promise<void> {
    const signal = (name: NodeJS.Signals | 0): boolean => {
        try {
            process.kill(-group, name);
            return true;
        } catch (error) {
            if ((error as NodeJS.ErrnoException).code === 'ESRCH') {
                return false;
            }
            throw error;
        }
    };
    if (!signal('SIGTERM')) {
        return; // Do not arm a later negative-PID kill after the group is gone.
    }
    const deadline = Date.now() + 2000;
    while (signal(0)) {
        if (Date.now() >= deadline) {
            signal('SIGKILL');
            return;
        }
        await new Promise<void>((resolve) => setTimeout(resolve, 25));
    }
}

function windowsSystemExecutable(filename: string, environment: NodeJS.ProcessEnv): string | undefined {
    const key = Object.keys(environment).find((name) => name.toLowerCase() === 'systemroot') ||
        Object.keys(environment).find((name) => name.toLowerCase() === 'windir');
    const windowsDirectory = key ? environment[key] : undefined;
    return windowsDirectory && path.win32.isAbsolute(windowsDirectory) ?
        path.win32.join(windowsDirectory, 'System32', filename) :
        undefined;
}

async function terminateChild(child: ChildProcess): Promise<void> {
    if (closedChildren.has(child) || child.exitCode !== null || child.signalCode !== null) {
        return;
    }
    await awaitCloseDuring(child, () => new Promise<void>((resolve) => {
        const complete = () => {
            clearTimeout(timer);
            child.off('close', complete);
            resolve();
        };
        const timer = setTimeout(() => {
            if (child.exitCode === null && child.signalCode === null) {
                child.kill('SIGKILL');
            }
            complete();
        }, 2000);
        timer.unref();
        child.once('close', complete);
        if (child.exitCode === null && child.signalCode === null) { child.kill(); }
        else { complete(); }
    }));
}

export function executeCommandSync(invocation: SyncCommandInvocation): ProcessResult {
    const options: SpawnSyncOptionsWithStringEncoding = {
        argv0: invocation.argv0,
        cwd: invocation.cwd,
        env: invocation.env,
        encoding: 'utf8',
        shell: false,
        windowsHide: true,
        maxBuffer: invocation.maxBufferBytes || MAX_BUFFER_BYTES,
        stdio: invocation.stdio || 'pipe',
        ...(invocation.timeoutMs === undefined ? {} : { timeout: invocation.timeoutMs }),
    };
    const result = spawnSync(invocation.executable, [...invocation.args], { ...options, shell: false });
    if (result.error) {
        throw result.error;
    }
    return {
        code: result.status === null ? -1 : result.status,
        stdout: result.stdout || '',
        stderr: result.stderr || '',
    };
}

export function executeCommand(
    invocation: CommandInvocation,
    stdin?: string,
    onSpawn?: (process: ChildProcess) => void,
    signal?: AbortSignal
): Promise<ProcessResult> {
    if (signal?.aborted) {
        return Promise.reject(new Error('Command cancelled.'));
    }
    return new Promise<ProcessResult>((resolve, reject) => {
        const childProcess = spawnCommand(invocation, !!signal);
        const stdout: Buffer[] = [];
        const stderr: Buffer[] = [];
        let stdoutBytes = 0;
        let stderrBytes = 0;
        let settled = false;

        const cleanup = () => signal?.removeEventListener('abort', cancel);

        const fail = (error: Error) => {
            if (settled) {
                return;
            }
            settled = true;
            cleanup();
            if (signal) {
                void terminateProcessTree(childProcess).then(() => reject(error), reject);
            } else {
                childProcess.kill();
                reject(error);
            }
        };
        const cancel = () => fail(new Error('Command cancelled.'));

        childProcess.stdout?.on('data', (data: Buffer | string) => {
            const chunk = Buffer.isBuffer(data) ? data : Buffer.from(data);
            stdoutBytes += chunk.length;
            if (stdoutBytes > MAX_BUFFER_BYTES) {
                fail(new Error(`Process stdout exceeded the ${MAX_BUFFER_BYTES} byte limit.`));
                return;
            }
            stdout.push(chunk);
        });
        childProcess.stderr?.on('data', (data: Buffer | string) => {
            const chunk = Buffer.isBuffer(data) ? data : Buffer.from(data);
            stderrBytes += chunk.length;
            if (stderrBytes > MAX_BUFFER_BYTES) {
                fail(new Error(`Process stderr exceeded the ${MAX_BUFFER_BYTES} byte limit.`));
                return;
            }
            stderr.push(chunk);
        });
        childProcess.stdin?.on('error', (error: NodeJS.ErrnoException) => {
            if (error.code !== 'EPIPE') {
                fail(error);
            }
        });
        childProcess.once('error', fail);
        childProcess.once('close', (code) => {
            if (settled) {
                return;
            }
            settled = true;
            cleanup();
            resolve({
                code: code === null ? -1 : code,
                stdout: Buffer.concat(stdout).toString('utf8'),
                stderr: Buffer.concat(stderr).toString('utf8'),
            });
        });
        signal?.addEventListener('abort', cancel, { once: true });

        onSpawn?.(childProcess);
        if (signal?.aborted) {
            cancel();
        } else if (stdin !== undefined && childProcess.stdin) {
            childProcess.stdin.end(stdin);
        } else {
            childProcess.stdin?.end();
        }
    });
}

export function executeCommandPiped(
    sourceInvocation: CommandInvocation,
    destinationInvocation: CommandInvocation,
    stdin?: string,
    onSourceSpawn?: (process: ChildProcess) => void,
    signal?: AbortSignal
): Promise<ProcessResult> {
    if (signal?.aborted) {
        return Promise.reject(new Error('Command cancelled.'));
    }
    return new Promise<ProcessResult>((resolve, reject) => {
        const source = spawnCommand(sourceInvocation, !!signal);
        // Own asynchronous source errors even if the next spawn throws before
        // pipeline listeners can be attached.
        const sourceLaunchError = () => {};
        source.on('error', sourceLaunchError);
        let destination: ChildProcess;
        try {
            destination = spawnCommand(destinationInvocation, !!signal);
        } catch (error) {
            void terminateProcessTree(source).then(() => reject(error), (cleanupError) => {
                reject(new Error(`${String(error)}; source cleanup failed: ${String(cleanupError)}`));
            });
            return;
        }
        const stdout: Buffer[] = [];
        const stderr: Buffer[] = [];
        let outputBytes = 0;
        let sourceCode: number | undefined;
        let destinationCode: number | undefined;
        let settled = false;

        const cleanup = () => signal?.removeEventListener('abort', cancel);

        const fail = (error: Error) => {
            if (settled) {
                return;
            }
            settled = true;
            cleanup();
            if (signal) {
                void Promise.all([terminateProcessTree(source), terminateProcessTree(destination)]).then(() => reject(error), reject);
            } else {
                source.kill();
                destination.kill();
                reject(error);
            }
        };
        const cancel = () => fail(new Error('Command cancelled.'));
        const collect = (target: Buffer[], data: Buffer | string) => {
            const chunk = Buffer.isBuffer(data) ? data : Buffer.from(data);
            outputBytes += chunk.length;
            if (outputBytes > MAX_BUFFER_BYTES) {
                fail(new Error(`Process output exceeded the ${MAX_BUFFER_BYTES} byte limit.`));
                return;
            }
            target.push(chunk);
        };
        const complete = () => {
            if (settled || sourceCode === undefined || destinationCode === undefined) {
                return;
            }
            settled = true;
            cleanup();
            resolve({
                code: sourceCode || destinationCode || 0,
                stdout: Buffer.concat(stdout).toString('utf8'),
                stderr: Buffer.concat(stderr).toString('utf8'),
            });
        };

        source.stdout?.pipe(destination.stdin!);
        destination.stdin?.on('error', (error: NodeJS.ErrnoException) => {
            if (error.code !== 'EPIPE') {
                fail(error);
            }
        });
        source.stderr?.on('data', (data) => collect(stderr, data));
        destination.stdout?.on('data', (data) => collect(stdout, data));
        destination.stderr?.on('data', (data) => collect(stderr, data));
        source.once('error', fail);
        source.off('error', sourceLaunchError);
        destination.once('error', fail);
        source.once('close', (code) => {
            sourceCode = code === null ? -1 : code;
            complete();
        });
        destination.once('close', (code) => {
            destinationCode = code === null ? -1 : code;
            complete();
        });
        source.stdin?.on('error', (error: NodeJS.ErrnoException) => {
            if (error.code !== 'EPIPE') {
                fail(error);
            }
        });
        signal?.addEventListener('abort', cancel, { once: true });
        onSourceSpawn?.(source);
        if (signal?.aborted) {
            cancel();
        } else if (stdin !== undefined && source.stdin) {
            source.stdin.end(stdin);
        } else {
            source.stdin?.end();
        }
    });
}

export function snapPipeInvocation(
    invocation: CommandInvocation,
    useWsl: boolean,
    wslExecutable = 'wsl.exe'
): CommandInvocation {
    return useWsl ? {
        executable: wslExecutable,
        args: ['--exec', 'cat'],
        cwd: invocation.cwd,
        env: invocation.env,
    } : {
        executable: 'cat',
        args: [],
        cwd: invocation.cwd,
        env: invocation.env,
    };
}
