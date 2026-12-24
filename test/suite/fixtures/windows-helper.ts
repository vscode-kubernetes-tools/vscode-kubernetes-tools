import { spawn } from 'child_process';
import * as path from 'path';

// Launch through .NET rather than Node's per-child libuv job. Otherwise exiting
// the Node fixture can itself kill the helper, masking the extension's ownership.
// The helper remains in the enclosing extension-owned job.
export function startWindowsHelper(args: string[]): void {
    const script = String.raw`
$ErrorActionPreference = 'Stop'
$ProgressPreference = 'SilentlyContinue'
$info = New-Object System.Diagnostics.ProcessStartInfo
$info.FileName = $env:TEST_HELPER_EXECUTABLE
$info.Arguments = $env:TEST_HELPER_ARGUMENTS
$info.UseShellExecute = $false
$info.CreateNoWindow = $true
if ($env:TEST_HELPER_REDIRECT -eq '1') {
    $info.RedirectStandardOutput = $true
    $info.RedirectStandardError = $true
    $info.RedirectStandardInput = $true
}
$child = [System.Diagnostics.Process]::Start($info)
$child.Dispose()
`;
    const quote = (arg: string) => '"' + arg.replace(/(\\*)"/g, '$1$1\\"').replace(/(\\+)$/, '$1$1') + '"';
    const child = spawn(path.win32.join(process.env.SystemRoot!, 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe'),
        ['-NoLogo', '-NoProfile', '-NonInteractive', '-EncodedCommand', Buffer.from(script, 'utf16le').toString('base64')], {
            env: { ...process.env, TEST_HELPER_EXECUTABLE: process.execPath, TEST_HELPER_ARGUMENTS: args.map(quote).join(' ') },
            stdio: 'inherit', shell: false, windowsHide: true, detached: true,
        });
    child.on('error', (error) => { throw error; });
    child.on('exit', (code) => { if (code !== 0) { throw new Error(`Helper launcher exited with ${code}`); } });
    child.unref();
}
