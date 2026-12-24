import type { ShellResult } from './shell';
import * as path from 'path';
import { executeCommand, executeCommandSync } from './process';

export function getWindowsSystemExecutable(filename: string, environment: NodeJS.ProcessEnv): string | undefined {
    const key = Object.keys(environment).find((name) => name.toLowerCase() === 'systemroot') ||
        Object.keys(environment).find((name) => name.toLowerCase() === 'windir');
    const windowsDirectory = key ? environment[key] : undefined;
    return windowsDirectory && path.win32.isAbsolute(windowsDirectory) ?
        path.win32.join(windowsDirectory, 'System32', filename) :
        undefined;
}

export function wslTerminalEnvironment(environment: NodeJS.ProcessEnv): NodeJS.ProcessEnv {
    const key = Object.keys(environment).find((name) => name.toLowerCase() === 'wslenv');
    const shared = (key ? environment[key] || '' : '')
        .split(':')
        .filter((entry) => entry.length > 0 && entry.split('/')[0].toUpperCase() !== 'KUBECONFIG');
    shared.push('KUBECONFIG/u');
    const result = { ...environment };
    for (const name of Object.keys(result)) {
        if (name.toLowerCase() === 'wslenv') {
            delete result[name];
        }
    }
    result.WSLENV = shared.join(':');
    return result;
}

export function normalizeWslPath(filePath: string): string {
    // Backslashes are filename characters in absolute guest paths.
    return filePath.startsWith('/') ? filePath : filePath.replace(/\\/g, '/');
}

export async function execWsl(args: readonly string[], signal?: AbortSignal): Promise<ShellResult> {
    const executable = getWindowsSystemExecutable('wsl.exe', process.env);
    if (!executable) {
        throw new Error('Unable to find the Windows system WSL executable.');
    }
    return executeCommand({ executable, args: ['--exec', ...args], env: process.env }, undefined, undefined, signal);
}

export function execWslSync(args: readonly string[], timeoutMs?: number): ShellResult {
    const executable = getWindowsSystemExecutable('wsl.exe', process.env);
    if (!executable) {
        throw new Error('Unable to find the Windows system WSL executable.');
    }
    try {
        return executeCommandSync({ executable, args: ['--exec', ...args], timeoutMs });
    } catch (error) {
        throw new Error(`Unable to run WSL: ${error instanceof Error ? error.message : String(error)}`);
    }
}
