import { spawn, spawnSync } from 'child_process';
import type { ChildProcess, SpawnOptions, SpawnSyncOptionsWithStringEncoding } from 'child_process';
import * as path from 'path';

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
    readonly maxBufferBytes?: number;
    readonly stdio?: 'ignore' | 'pipe';
}

const MAX_BUFFER_BYTES = 20 * 1024 * 1024;

export function renderArgsForDisplay(args: readonly string[]): string {
    return args.map((arg) => JSON.stringify(arg)).join(' ');
}

type OwnedProcessTree =
    { readonly kind: 'posix-group'; readonly pid: number } |
    { readonly kind: 'windows-tree'; readonly pid: number; readonly environment: NodeJS.ProcessEnv };

const ownedTrees = new WeakMap<ChildProcess, OwnedProcessTree>();
const terminations = new WeakMap<ChildProcess, Promise<void>>();

export function spawnCommand(invocation: CommandInvocation, ownProcessTree = false): ChildProcess {
    const options: SpawnOptions = {
        argv0: invocation.argv0,
        cwd: invocation.cwd,
        env: invocation.env,
        shell: false,
        windowsHide: true,
        ...(ownProcessTree && process.platform !== 'win32' ? { detached: true } : {}),
    };
    const child = spawn(invocation.executable, [...invocation.args], options);
    if (ownProcessTree && child.pid && Number.isSafeInteger(child.pid) && child.pid > 0) {
        ownedTrees.set(child, process.platform === 'win32' ?
            { kind: 'windows-tree', pid: child.pid, environment: invocation.env || process.env } :
            { kind: 'posix-group', pid: child.pid });
    }
    return child;
}

// Only signal negative PIDs for groups created above. A leader's exit or pipe
// closure does not mean its credential helpers have exited too.
export function terminateProcessTree(child: ChildProcess): Promise<void> {
    const existing = terminations.get(child);
    if (existing) {
        return existing;
    }
    const tree = ownedTrees.get(child);
    const termination = tree?.kind === 'posix-group' ? terminateGroup(tree.pid) :
        tree?.kind === 'windows-tree' ? terminateWindowsTree(child, tree.pid, tree.environment) :
        terminateChild(child);
    terminations.set(child, termination);
    return termination;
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

async function terminateWindowsTree(child: ChildProcess, pid: number, environment: NodeJS.ProcessEnv): Promise<void> {
    // taskkill uses numeric PIDs, not retained process handles. Never retry an exited root.
    if (child.exitCode !== null || child.signalCode !== null) {
        return;
    }
    const taskkill = windowsSystemExecutable('taskkill.exe', environment);
    if (!taskkill) {
        console.error('Unable to locate taskkill.exe; Windows descendant cleanup is incomplete.');
        await terminateChild(child);
        return;
    }
    await new Promise<void>((resolve, reject) => {
        let settled = false;
        let terminator: ChildProcess;
        try {
            terminator = spawn(taskkill, ['/PID', String(pid), '/T', '/F'], {
                env: environment,
                shell: false,
                stdio: 'ignore',
                windowsHide: true,
            });
        } catch (error) {
            console.error(`Unable to start taskkill.exe; Windows descendant cleanup is incomplete: ${String(error)}`);
            void terminateChild(child).then(resolve, reject);
            return;
        }
        const finish = (error?: string) => {
            if (settled) {
                return;
            }
            settled = true;
            clearTimeout(timer);
            if (!error) {
                // taskkill completion can arrive before Node observes the target's exit.
                void waitForChildExit(child).then(resolve, reject);
                return;
            }
            console.error(`Windows descendant cleanup is incomplete: ${error}`);
            void terminateChild(child).then(resolve, reject);
        };
        const timer = setTimeout(() => {
            terminator.kill();
            finish('taskkill.exe timed out.');
        }, 5000);
        timer.unref();
        terminator.once('error', (error) => finish(String(error)));
        terminator.once('close', (code) => finish(code === 0 ? undefined : `taskkill.exe exited with code ${String(code)}.`));
    });
}

async function waitForChildExit(child: ChildProcess): Promise<void> {
    if (child.exitCode !== null || child.signalCode !== null) {
        return;
    }
    await new Promise<void>((resolve, reject) => {
        const onExit = () => {
            clearTimeout(timer);
            resolve();
        };
        const timer = setTimeout(() => {
            child.off('exit', onExit);
            reject(new Error('Timed out waiting for the Windows process to exit after taskkill.'));
        }, 5000);
        timer.unref();
        child.once('exit', onExit);
    });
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
    if (child.exitCode !== null || child.signalCode !== null) {
        return;
    }
    await new Promise<void>((resolve) => {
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
        child.kill();
    });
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
    };
    const result = spawnSync(invocation.executable, [...invocation.args], options);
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
        const destination = spawnCommand(destinationInvocation, !!signal);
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
