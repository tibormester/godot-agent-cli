$ErrorActionPreference = 'Stop'

# Windows keeps descendants in the job even when their immediate parent exits.
# This PowerShell process owns the only job handle. Its exit ends the whole job.
Add-Type -TypeDefinition @'
using System;
using System.ComponentModel;
using System.Runtime.InteropServices;

public static class BenchmarkAgentJob {
    [StructLayout(LayoutKind.Sequential)]
    struct BasicLimits {
        public long PerProcessUserTime, PerJobUserTime;
        public uint LimitFlags;
        public UIntPtr MinWorkingSet, MaxWorkingSet;
        public uint ActiveProcessLimit;
        public UIntPtr Affinity;
        public uint PriorityClass, SchedulingClass;
    }

    [StructLayout(LayoutKind.Sequential)]
    struct IoCounters {
        public ulong ReadOperation, WriteOperation, OtherOperation;
        public ulong ReadTransfer, WriteTransfer, OtherTransfer;
    }

    [StructLayout(LayoutKind.Sequential)]
    struct ExtendedLimits {
        public BasicLimits Basic;
        public IoCounters Io;
        public UIntPtr ProcessMemory, JobMemory, PeakProcessMemory, PeakJobMemory;
    }

    [DllImport("kernel32.dll", SetLastError = true)]
    static extern IntPtr CreateJobObject(IntPtr attributes, string name);
    [DllImport("kernel32.dll", SetLastError = true)]
    static extern bool SetInformationJobObject(IntPtr job, int type, ref ExtendedLimits limits, uint size);
    [DllImport("kernel32.dll", SetLastError = true)]
    static extern bool AssignProcessToJobObject(IntPtr job, IntPtr process);
    [DllImport("kernel32.dll")]
    static extern IntPtr GetCurrentProcess();
    [DllImport("kernel32.dll")]
    static extern bool CloseHandle(IntPtr handle);

    public static void Attach() {
        const uint KillOnJobClose = 0x2000;
        const int ExtendedLimitInformation = 9;
        IntPtr job = CreateJobObject(IntPtr.Zero, null);
        if (job == IntPtr.Zero) throw new Win32Exception(Marshal.GetLastWin32Error(), "Create benchmark agent job");
        var limits = new ExtendedLimits();
        limits.Basic.LimitFlags = KillOnJobClose;
        if (SetInformationJobObject(job, ExtendedLimitInformation, ref limits, (uint)Marshal.SizeOf(limits)) &&
            AssignProcessToJobObject(job, GetCurrentProcess())) return;
        var error = new Win32Exception(Marshal.GetLastWin32Error(), "Configure benchmark agent job");
        CloseHandle(job);
        throw error;
    }
}
'@

[BenchmarkAgentJob]::Attach()
# Forward arguments through Node so Windows PowerShell does not re-quote Codex's JSON or prompt.
$launch = "eval(Buffer.from(process.env.GDLI_BENCHMARK_LAUNCHER,'base64').toString())"
& $env:GDLI_BENCHMARK_NODE -e $launch
exit $LASTEXITCODE
