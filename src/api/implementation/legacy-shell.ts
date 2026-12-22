'use strict';

import { spawn } from 'child_process';
import type { ChildProcess, SpawnOptions } from 'child_process';
import * as path from 'path';
import type { ShellResult } from '../../shell';

const MAX_BUFFER_BYTES = 20 * 1024 * 1024;
const CONTROL_CHARACTERS = /[\u0000-\u001f\u007f]/;

export interface LegacyShellOptions {
    readonly cwd?: string;
    readonly env?: NodeJS.ProcessEnv;
    readonly stdin?: string;
    readonly argv0?: string;
    readonly wslExecutable?: string;
    readonly onSpawn?: (process: ChildProcess) => void;
}

// The released Helm and kubectl v1 APIs accept shell command strings. Keep that
// compatibility boundary isolated here; extension-owned execution must use argv.
export function executeLegacyShellCommand(prefix: readonly string[], command: string, options: LegacyShellOptions): Promise<ShellResult> {
    return new Promise<ShellResult>((resolve, reject) => {
        const shell = legacyShellInvocation(prefix, command, options.env || process.env, options.argv0, options.wslExecutable);
        const spawnOptions: SpawnOptions = {
            cwd: options.cwd,
            env: shell.env,
            detached: process.platform !== 'win32',
            shell: false,
            windowsVerbatimArguments: shell.windowsVerbatimArguments,
            windowsHide: true,
        };
        const child = spawn(shell.executable, shell.args, spawnOptions);
        const stdout: Buffer[] = [];
        const stderr: Buffer[] = [];
        let outputBytes = 0;
        let settled = false;
        let failure: Error | undefined;
        let cleanupTimer: NodeJS.Timeout | undefined;
        let cancelTreeEscalation: (() => void) | undefined;

        const fail = (error: Error) => {
            if (settled || failure) {
                return;
            }
            failure = error;
            cancelTreeEscalation = terminateProcessTree(child, shell.env);
            cleanupTimer ??= setTimeout(() => {
                if (!settled) {
                    settled = true;
                    reject(error);
                }
            }, 5000);
            cleanupTimer.unref();
        };
        const collect = (target: Buffer[], data: Buffer | string) => {
            const chunk = Buffer.isBuffer(data) ? data : Buffer.from(data);
            outputBytes += chunk.length;
            if (outputBytes > MAX_BUFFER_BYTES) {
                fail(new Error(`Legacy command output exceeded the ${MAX_BUFFER_BYTES} byte limit.`));
                return;
            }
            target.push(chunk);
        };

        child.stdout?.on('data', (data) => collect(stdout, data));
        child.stderr?.on('data', (data) => collect(stderr, data));
        child.stdin?.on('error', (error: NodeJS.ErrnoException) => {
            if (error.code !== 'EPIPE') {
                fail(error);
            }
        });
        child.once('error', fail);
        child.once('close', (code) => {
            if (settled) {
                return;
            }
            settled = true;
            if (cleanupTimer) {
                clearTimeout(cleanupTimer);
            }
            if (!failure || !child.pid || !processGroupExists(child.pid)) {
                cancelTreeEscalation?.();
            }
            if (failure) {
                reject(failure);
                return;
            }
            resolve({
                code: code === null ? -1 : code,
                stdout: Buffer.concat(stdout).toString('utf8'),
                stderr: Buffer.concat(stderr).toString('utf8'),
            });
        });

        options.onSpawn?.(child);
        if (options.stdin !== undefined) {
            child.stdin?.end(options.stdin);
        } else {
            child.stdin?.end();
        }
    });
}

function terminateProcessTree(child: ChildProcess, environment: NodeJS.ProcessEnv): () => void {
    if (!child.pid) {
        return () => {};
    }
    if (process.platform === 'win32') {
        if (child.exitCode !== null || child.signalCode !== null) {
            return () => {};
        }
        const key = Object.keys(environment).find((name) => name.toLowerCase() === 'systemroot') ||
            Object.keys(environment).find((name) => name.toLowerCase() === 'windir');
        const systemRoot = key ? environment[key] : undefined;
        if (systemRoot && path.win32.isAbsolute(systemRoot)) {
            const terminator = spawn(path.win32.join(systemRoot, 'System32', 'taskkill.exe'), ['/pid', String(child.pid), '/t', '/f'], {
                env: environment,
                shell: false,
                stdio: 'ignore',
                windowsHide: true,
            });
            terminator.once('error', () => child.kill());
            terminator.once('close', (code) => {
                if (code !== 0 && child.exitCode === null && child.signalCode === null) {
                    child.kill();
                }
            });
            return () => {};
        }
        child.kill();
        return () => {};
    }
    try {
        process.kill(-child.pid, 'SIGTERM');
    } catch (_err) {
        if (child.exitCode === null && child.signalCode === null) {
            child.kill();
        }
        return () => {};
    }
    const timer = setTimeout(() => {
        try {
            process.kill(-child.pid!, 'SIGKILL');
        } catch (_err) {
            // The process group already exited.
        }
    }, 2000);
    timer.unref();
    return () => clearTimeout(timer);
}

function legacyShellInvocation(prefix: readonly string[], command: string, environment: NodeJS.ProcessEnv, argv0?: string, wslExecutable?: string): { readonly executable: string; readonly args: string[]; readonly env: NodeJS.ProcessEnv; readonly windowsVerbatimArguments?: boolean } {
    if (prefix.length === 0 || prefix.some((value) => CONTROL_CHARACTERS.test(value))) {
        throw new Error('Legacy command launcher is invalid.');
    }
    if (wslExecutable) {
        if (argv0 || CONTROL_CHARACTERS.test(wslExecutable) ||
            (!path.win32.isAbsolute(wslExecutable) && !path.isAbsolute(wslExecutable))) {
            throw new Error('Legacy WSL command launcher is invalid.');
        }
        return {
            executable: wslExecutable,
            args: [
                '--exec', '/bin/sh', '-c',
                'shell=${SHELL:-/bin/sh}; case ${shell##*/} in sh|ash|dash|bash|zsh|ksh) ;; *) printf "%s\\n" "Unsupported WSL shell for the v1 command API: $shell" >&2; exit 126;; esac; script=$1; shift; exec "$shell" -c "$script" "$@"',
                'vscode-kubernetes-wsl-v1', `"$@" ${command}`, 'vscode-kubernetes-v1', ...prefix,
            ],
            env: environment,
        };
    }
    let commandPrefix = prefix;
    let usesArgv0Launcher = false;
    // The argv0 shim is POSIX-only. Wrapping it in another cmd.exe on Windows
    // parses caller text twice, turning escaped metacharacters into operators.
    if (process.platform !== 'win32' && argv0 && argv0 !== prefix[0]) {
        if (CONTROL_CHARACTERS.test(argv0)) {
            throw new Error('Legacy command launcher is invalid.');
        }
        usesArgv0Launcher = true;
        commandPrefix = [
            process.execPath,
            '-e',
            LEGACY_ARGV0_LAUNCHER,
            prefix[0],
            argv0,
            environment.ELECTRON_RUN_AS_NODE === undefined ? '0' : '1',
            environment.ELECTRON_RUN_AS_NODE || '',
            ...prefix.slice(1),
        ];
    }
    if (process.platform !== 'win32') {
        return {
            executable: '/bin/sh',
            args: ['-c', `${usesArgv0Launcher ? 'ELECTRON_RUN_AS_NODE=1 ' : ''}"$@" ${command}`, 'vscode-kubernetes-v1', ...commandPrefix],
            env: environment,
        };
    }

    if (commandPrefix.some((value) => value.includes('"') || value.includes('%'))) {
        throw new Error('Legacy command launcher contains a character unsupported by cmd.exe.');
    }
    const systemRootKey = Object.keys(environment).find((key) => key.toLowerCase() === 'systemroot') ||
        Object.keys(environment).find((key) => key.toLowerCase() === 'windir');
    const systemRoot = systemRootKey ? environment[systemRootKey] : undefined;
    if (!systemRoot || !path.win32.isAbsolute(systemRoot)) {
        throw new Error('Unable to find the Windows system command interpreter.');
    }
    const env = { ...environment };
    const renderedPrefix = commandPrefix.map((value, index) => {
        const key = `VSCODE_KUBERNETES_V1_ARG_${index}`;
        env[key] = value;
        return `"%${key}%"`;
    }).join(' ');
    return {
        executable: path.win32.join(systemRoot, 'System32', 'cmd.exe'),
        args: ['/d', '/v:off', '/s', '/c', `"${renderedPrefix} ${command}"`],
        env,
        windowsVerbatimArguments: true,
    };
}

function processGroupExists(pid: number): boolean {
    if (process.platform === 'win32') {
        return false;
    }
    try {
        process.kill(-pid, 0);
        return true;
    } catch (error) {
        return (error as NodeJS.ErrnoException).code === 'EPERM';
    }
}

const LEGACY_ARGV0_LAUNCHER = [
    'const {spawnSync}=require(\'child_process\');',
    'const [target,argv0,definedFlag,original,...args]=process.argv.slice(1);',
    'const env={...process.env};const defined=definedFlag===\'1\';',
    'if(defined)env.ELECTRON_RUN_AS_NODE=original;else delete env.ELECTRON_RUN_AS_NODE;',
    'const result=spawnSync(target,args,{argv0,env,stdio:\'inherit\',shell:false,windowsHide:true});',
    'if(result.error){console.error(result.error.message);process.exitCode=127;}',
    'else if(result.signal)process.kill(process.pid,result.signal);',
    'else process.exitCode=result.status??1;',
].join('');
