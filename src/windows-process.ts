// Fixed launcher code only. Executable, argv, cwd and environment travel as JSON
// data, never as PowerShell source. The Job Object is assigned atomically at
// CreateProcess via PROC_THREAD_ATTRIBUTE_JOB_LIST (Windows 10+).
export const WINDOWS_JOB_LAUNCHER = String.raw`
$ErrorActionPreference = 'Stop'
$ProgressPreference = 'SilentlyContinue'
try {
    $payload = ''
    for ($i = 0; $i -lt [int]$env:VSCODE_KUBERNETES_JOB_CHUNKS; $i++) {
        $payload += [Environment]::GetEnvironmentVariable('VSCODE_KUBERNETES_JOB_CONFIG_' + $i)
    }
    $config = [Text.Encoding]::UTF8.GetString([Convert]::FromBase64String($payload)) | ConvertFrom-Json
    Add-Type -TypeDefinition @'
using System;
using System.Text;
using System.Runtime.InteropServices;
using System.ComponentModel;
using System.IO;
using System.Threading.Tasks;
using Microsoft.Win32.SafeHandles;
public static class KubernetesJob {
    [StructLayout(LayoutKind.Sequential)] struct SecurityAttributes {
        public int length; public IntPtr descriptor; public int inherit;
    }
    [StructLayout(LayoutKind.Sequential)] struct StartupInfo {
        public int cb; public IntPtr reserved, desktop, title;
        public int x, y, width, height, charsX, charsY, fill, flags;
        public short show, reservedSize;
        public IntPtr reservedBytes, stdin, stdout, stderr;
    }
    [StructLayout(LayoutKind.Sequential)] struct StartupInfoEx {
        public StartupInfo info; public IntPtr attributes;
    }
    [StructLayout(LayoutKind.Sequential)] struct ProcessInfo {
        public IntPtr process, thread; public int pid, tid;
    }
    [StructLayout(LayoutKind.Sequential)] struct BasicLimits {
        public long processTime, jobTime; public uint flags;
        public UIntPtr minWorkingSet, maxWorkingSet;
        public uint activeLimit; public UIntPtr affinity;
        public uint priority, scheduling;
    }
    [StructLayout(LayoutKind.Sequential)] struct IoCounters {
        public ulong readOps, writeOps, otherOps, readBytes, writeBytes, otherBytes;
    }
    [StructLayout(LayoutKind.Sequential)] struct ExtendedLimits {
        public BasicLimits basic; public IoCounters io;
        public UIntPtr processMemory, jobMemory, peakProcessMemory, peakJobMemory;
    }
    [DllImport("kernel32.dll", CharSet=CharSet.Unicode, SetLastError=true)] static extern IntPtr CreateJobObject(IntPtr security, string name);
    [DllImport("kernel32.dll", SetLastError=true)] static extern bool SetInformationJobObject(IntPtr job, int kind, ref ExtendedLimits limits, int size);
    [DllImport("kernel32.dll", SetLastError=true)] static extern bool InitializeProcThreadAttributeList(IntPtr list, int count, int flags, ref IntPtr size);
    [DllImport("kernel32.dll", SetLastError=true)] static extern bool UpdateProcThreadAttribute(IntPtr list, uint flags, IntPtr attribute, IntPtr value, IntPtr size, IntPtr previous, IntPtr returned);
    [DllImport("kernel32.dll")] static extern void DeleteProcThreadAttributeList(IntPtr list);
    [DllImport("kernel32.dll", CharSet=CharSet.Unicode, SetLastError=true)] static extern bool CreateProcess(string application, StringBuilder command, IntPtr processSecurity, IntPtr threadSecurity, bool inherit, uint flags, IntPtr environment, string cwd, ref StartupInfoEx startup, out ProcessInfo process);
    [DllImport("kernel32.dll")] static extern IntPtr GetStdHandle(int kind);
    [DllImport("kernel32.dll", SetLastError=true)] static extern bool CreatePipe(out IntPtr read, out IntPtr write, ref SecurityAttributes security, uint size);
    [DllImport("kernel32.dll", SetLastError=true)] static extern bool SetHandleInformation(IntPtr handle, uint mask, uint flags);
    [DllImport("kernel32.dll", SetLastError=true)] static extern uint WaitForSingleObject(IntPtr handle, uint timeout);
    [DllImport("kernel32.dll", SetLastError=true)] static extern bool GetExitCodeProcess(IntPtr process, out uint code);
    [DllImport("kernel32.dll")] static extern bool CloseHandle(IntPtr handle);
    static void Check(bool ok) { if (!ok) throw new Win32Exception(Marshal.GetLastWin32Error()); }
    static void Pipe(out IntPtr read, out IntPtr write) {
        var security = new SecurityAttributes(); security.length = Marshal.SizeOf(security); security.inherit = 1;
        Check(CreatePipe(out read, out write, ref security, 0));
        Check(SetHandleInformation(read, 1, 0));
    }
    static Task Drain(IntPtr handle, Stream destination) {
        return Task.Run(() => {
            using (var source = new FileStream(new SafeFileHandle(handle, true), FileAccess.Read)) {
                source.CopyTo(destination); destination.Flush();
            }
        });
    }
    static string Quote(string value) {
        var result = new StringBuilder("\""); int slashes = 0;
        foreach (char c in value) {
            if (c == '\\') { slashes++; continue; }
            if (c == '"') { result.Append('\\', slashes * 2 + 1); result.Append(c); }
            else { result.Append('\\', slashes); result.Append(c); }
            slashes = 0;
        }
        result.Append('\\', slashes * 2); result.Append('"'); return result.ToString();
    }
    public static int Run(string executable, string[] args, string argv0, string cwd, string environment, bool verbatim, bool retainDescendantOutput) {
        IntPtr job = CreateJobObject(IntPtr.Zero, null);
        if (job == IntPtr.Zero) throw new Win32Exception(Marshal.GetLastWin32Error());
        IntPtr attributes = IntPtr.Zero, jobValue = IntPtr.Zero, env = IntPtr.Zero;
        IntPtr stdoutRead = IntPtr.Zero, stdoutWrite = IntPtr.Zero, stderrRead = IntPtr.Zero, stderrWrite = IntPtr.Zero;
        ProcessInfo child = new ProcessInfo(); bool initialized = false;
        try {
            var limits = new ExtendedLimits(); limits.basic.flags = 0x2000; // KILL_ON_JOB_CLOSE, no breakaway
            Check(SetInformationJobObject(job, 9, ref limits, Marshal.SizeOf(limits)));
            IntPtr size = IntPtr.Zero;
            InitializeProcThreadAttributeList(IntPtr.Zero, 1, 0, ref size);
            attributes = Marshal.AllocHGlobal(size);
            Check(InitializeProcThreadAttributeList(attributes, 1, 0, ref size)); initialized = true;
            jobValue = Marshal.AllocHGlobal(IntPtr.Size); Marshal.WriteIntPtr(jobValue, job);
            Check(UpdateProcThreadAttribute(attributes, 0, new IntPtr(0x2000D), jobValue, new IntPtr(IntPtr.Size), IntPtr.Zero, IntPtr.Zero));
            var startup = new StartupInfoEx(); startup.info.cb = Marshal.SizeOf(startup);
            startup.attributes = attributes; startup.info.flags = 0x100;
            Pipe(out stdoutRead, out stdoutWrite); Pipe(out stderrRead, out stderrWrite);
            startup.info.stdin = GetStdHandle(-10); startup.info.stdout = stdoutWrite; startup.info.stderr = stderrWrite;
            var command = new StringBuilder(verbatim ? argv0 : Quote(argv0));
            foreach (string arg in args) { command.Append(' '); command.Append(verbatim ? arg : Quote(arg)); }
            env = Marshal.StringToHGlobalUni(environment);
            Check(CreateProcess(executable, command, IntPtr.Zero, IntPtr.Zero, true, 0x08080400, env, String.IsNullOrEmpty(cwd) ? null : cwd, ref startup, out child));
            CloseHandle(stdoutWrite); stdoutWrite = IntPtr.Zero;
            CloseHandle(stderrWrite); stderrWrite = IntPtr.Zero;
            var output = Drain(stdoutRead, Console.OpenStandardOutput()); stdoutRead = IntPtr.Zero;
            var errors = Drain(stderrRead, Console.OpenStandardError()); stderrRead = IntPtr.Zero;
            Check(WaitForSingleObject(child.process, 0xFFFFFFFF) == 0);
            uint code; Check(GetExitCodeProcess(child.process, out code));
            // Normal commands own their helpers only for the target lifetime.
            // Kill remaining writers before draining so EOF cannot depend on a
            // helper exiting voluntarily. Only v1 shells retain descendant output.
            if (!retainDescendantOutput) {
                Check(CloseHandle(job)); job = IntPtr.Zero;
            }
            Task.WaitAll(output, errors);
            return unchecked((int)code);
        } finally {
            if (job != IntPtr.Zero) CloseHandle(job);
            if (stdoutRead != IntPtr.Zero) CloseHandle(stdoutRead);
            if (stdoutWrite != IntPtr.Zero) CloseHandle(stdoutWrite);
            if (stderrRead != IntPtr.Zero) CloseHandle(stderrRead);
            if (stderrWrite != IntPtr.Zero) CloseHandle(stderrWrite);
            if (child.thread != IntPtr.Zero) CloseHandle(child.thread);
            if (child.process != IntPtr.Zero) CloseHandle(child.process);
            if (initialized) DeleteProcThreadAttributeList(attributes);
            if (attributes != IntPtr.Zero) Marshal.FreeHGlobal(attributes);
            if (jobValue != IntPtr.Zero) Marshal.FreeHGlobal(jobValue);
            if (env != IntPtr.Zero) Marshal.FreeHGlobal(env);
        }
    }
}
'@
    $code = [KubernetesJob]::Run($config.executable, [string[]]$config.args, $config.argv0, $config.cwd, $config.environment, $config.verbatim, $config.retainDescendantOutput)
    exit $code
} catch {
    [Console]::Error.WriteLine($_.Exception.ToString())
    exit 127
}
`;
