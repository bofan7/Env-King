using System;
using System.Collections.Generic;
using System.Diagnostics;
using System.Runtime.InteropServices;
using System.Security.Cryptography.X509Certificates;
using System.Text;

namespace EnvKingWinInspect
{
    internal static class Program
    {
        private const uint PROCESS_QUERY_LIMITED_INFORMATION = 0x1000;
        private const uint PROCESS_TERMINATE = 0x0001;
        private const uint TH32CS_SNAPPROCESS = 0x00000002;
        private const uint AF_INET = 2;
        private const uint TCP_TABLE_OWNER_PID_LISTENER = 3;
        private const uint WM_CLOSE = 0x0010;

        private delegate bool EnumWindowsProc(IntPtr hWnd, IntPtr lParam);

        [StructLayout(LayoutKind.Sequential)]
        private struct FILETIME
        {
            public uint dwLowDateTime;
            public uint dwHighDateTime;
        }

        [StructLayout(LayoutKind.Sequential)]
        private struct UNICODE_STRING
        {
            public ushort Length;
            public ushort MaximumLength;
            public IntPtr Buffer;
        }

        [StructLayout(LayoutKind.Sequential, CharSet = CharSet.Unicode)]
        private struct PROCESSENTRY32W
        {
            public uint dwSize;
            public uint cntUsage;
            public uint th32ProcessID;
            public IntPtr th32DefaultHeapID;
            public uint th32ModuleID;
            public uint cntThreads;
            public uint th32ParentProcessID;
            public int pcPriClassBase;
            public uint dwFlags;
            [MarshalAs(UnmanagedType.ByValTStr, SizeConst = 260)]
            public string szExeFile;
        }

        [StructLayout(LayoutKind.Sequential)]
        private struct PROCESS_MEMORY_COUNTERS_EX
        {
            public uint cb;
            public uint PageFaultCount;
            public UIntPtr PeakWorkingSetSize;
            public UIntPtr WorkingSetSize;
            public UIntPtr QuotaPeakPagedPoolUsage;
            public UIntPtr QuotaPagedPoolUsage;
            public UIntPtr QuotaPeakNonPagedPoolUsage;
            public UIntPtr QuotaNonPagedPoolUsage;
            public UIntPtr PagefileUsage;
            public UIntPtr PeakPagefileUsage;
            public UIntPtr PrivateUsage;
        }

        [StructLayout(LayoutKind.Sequential, CharSet = CharSet.Unicode)]
        private class WINTRUST_FILE_INFO : IDisposable
        {
            public uint cbStruct = (uint)Marshal.SizeOf(typeof(WINTRUST_FILE_INFO));
            public IntPtr pcwszFilePath;
            public IntPtr hFile = IntPtr.Zero;
            public IntPtr pgKnownSubject = IntPtr.Zero;

            public WINTRUST_FILE_INFO(string filePath)
            {
                pcwszFilePath = Marshal.StringToCoTaskMemUni(filePath);
            }

            public void Dispose()
            {
                if (pcwszFilePath != IntPtr.Zero)
                {
                    Marshal.FreeCoTaskMem(pcwszFilePath);
                    pcwszFilePath = IntPtr.Zero;
                }
            }
        }

        [StructLayout(LayoutKind.Sequential, CharSet = CharSet.Unicode)]
        private class WINTRUST_DATA : IDisposable
        {
            public uint cbStruct = (uint)Marshal.SizeOf(typeof(WINTRUST_DATA));
            public IntPtr pPolicyCallbackData = IntPtr.Zero;
            public IntPtr pSIPClientData = IntPtr.Zero;
            public uint dwUIChoice = 2; // WTD_UI_NONE
            public uint fdwRevocationChecks = 0; // WTD_REVOKE_NONE
            public uint dwUnionChoice = 1; // WTD_CHOICE_FILE
            public IntPtr pFile;
            public uint dwStateAction = 1; // WTD_STATEACTION_VERIFY
            public IntPtr hWVTStateData = IntPtr.Zero;
            public IntPtr pwszURLReference = IntPtr.Zero;
            public uint dwProvFlags = 0x1000 | 0x0010; // WTD_CACHE_ONLY_URL_RETRIEVAL | WTD_REVOCATION_CHECK_NONE
            public uint dwUIContext = 0;
            public IntPtr pSignatureSettings = IntPtr.Zero;

            public WINTRUST_DATA(WINTRUST_FILE_INFO fileInfo)
            {
                pFile = Marshal.AllocCoTaskMem(Marshal.SizeOf(typeof(WINTRUST_FILE_INFO)));
                Marshal.StructureToPtr(fileInfo, pFile, false);
            }

            public void Dispose()
            {
                if (pFile != IntPtr.Zero)
                {
                    Marshal.DestroyStructure(pFile, typeof(WINTRUST_FILE_INFO));
                    Marshal.FreeCoTaskMem(pFile);
                    pFile = IntPtr.Zero;
                }
            }
        }

        [StructLayout(LayoutKind.Sequential)]
        private struct MIB_TCPROW_OWNER_PID
        {
            public uint dwState;
            public uint dwLocalAddr;
            public uint dwLocalPort;
            public uint dwRemoteAddr;
            public uint dwRemotePort;
            public uint dwOwningPid;
        }

        [DllImport("kernel32.dll", SetLastError = true)]
        private static extern IntPtr OpenProcess(uint dwDesiredAccess, bool bInheritHandle, uint dwProcessId);

        [DllImport("kernel32.dll", SetLastError = true)]
        private static extern bool CloseHandle(IntPtr hObject);

        [DllImport("kernel32.dll", SetLastError = true)]
        private static extern bool TerminateProcess(IntPtr hProcess, uint uExitCode);

        [DllImport("kernel32.dll", CharSet = CharSet.Unicode, SetLastError = true)]
        private static extern bool QueryFullProcessImageNameW(IntPtr hProcess, uint dwFlags, StringBuilder lpExeName, ref uint lpdwSize);

        [DllImport("kernel32.dll", SetLastError = true)]
        private static extern bool GetProcessTimes(IntPtr hProcess, out FILETIME lpCreationTime, out FILETIME lpExitTime, out FILETIME lpKernelTime, out FILETIME lpUserTime);

        [DllImport("kernel32.dll", SetLastError = true)]
        private static extern bool K32GetProcessMemoryInfo(IntPtr Process, out PROCESS_MEMORY_COUNTERS_EX ppsmemCounters, uint cb);

        [DllImport("kernel32.dll", SetLastError = true)]
        private static extern IntPtr CreateToolhelp32Snapshot(uint dwFlags, uint th32ProcessID);

        [DllImport("kernel32.dll", CharSet = CharSet.Unicode, SetLastError = true)]
        private static extern bool Process32FirstW(IntPtr hSnapshot, ref PROCESSENTRY32W lppe);

        [DllImport("kernel32.dll", CharSet = CharSet.Unicode, SetLastError = true)]
        private static extern bool Process32NextW(IntPtr hSnapshot, ref PROCESSENTRY32W lppe);

        [DllImport("ntdll.dll")]
        private static extern int NtQueryInformationProcess(IntPtr ProcessHandle, int ProcessInformationClass, IntPtr ProcessInformation, uint ProcessInformationLength, out uint ReturnLength);

        [DllImport("wintrust.dll", ExactSpelling = true, SetLastError = false, CharSet = CharSet.Unicode)]
        private static extern int WinVerifyTrust(IntPtr hwnd, [MarshalAs(UnmanagedType.LPStruct)] Guid pgActionID, IntPtr pWVTData);

        [DllImport("iphlpapi.dll", SetLastError = true)]
        private static extern uint GetExtendedTcpTable(IntPtr pTcpTable, ref int dwOutBufLen, bool sort, uint ipVersion, uint tblClass, uint reserved);

        [DllImport("user32.dll")]
        private static extern bool EnumWindows(EnumWindowsProc lpEnumFunc, IntPtr lParam);

        [DllImport("user32.dll")]
        private static extern uint GetWindowThreadProcessId(IntPtr hWnd, out uint lpdwProcessId);

        [DllImport("user32.dll")]
        private static extern bool PostMessageW(IntPtr hWnd, uint Msg, IntPtr wParam, IntPtr lParam);

        [DllImport("user32.dll")]
        private static extern bool IsWindow(IntPtr hWnd);

        [DllImport("user32.dll")]
        private static extern bool IsWindowVisible(IntPtr hWnd);

        private static string JsonStr(string s)
        {
            if (s == null) return "\"\"";
            var sb = new StringBuilder(s.Length + 4);
            sb.Append('"');
            foreach (char ch in s)
            {
                switch (ch)
                {
                    case '"': sb.Append("\\\""); break;
                    case '\\': sb.Append("\\\\"); break;
                    case '\n': sb.Append("\\n"); break;
                    case '\r': sb.Append("\\r"); break;
                    case '\t': sb.Append("\\t"); break;
                    default:
                        if (ch < ' ') sb.AppendFormat("\\u{0:x4}", (int)ch);
                        else sb.Append(ch);
                        break;
                }
            }
            sb.Append('"');
            return sb.ToString();
        }

        private static ulong FtToU64(FILETIME ft)
        {
            return (((ulong)ft.dwHighDateTime) << 32) | ft.dwLowDateTime;
        }

        private static long FtToUnixMs(FILETIME ft)
        {
            ulong raw = FtToU64(ft);
            const ulong epochDiff = 116444736000000000UL;
            if (raw <= epochDiff) return 0;
            return (long)((raw - epochDiff) / 10000UL);
        }

        private static string QueryCommandLine(IntPtr handle)
        {
            uint needed = 0;
            NtQueryInformationProcess(handle, 60, IntPtr.Zero, 0, out needed);
            uint cap = needed > 16 ? needed + 64 : 8192;
            IntPtr buf = Marshal.AllocHGlobal((int)cap);
            try
            {
                uint ret = 0;
                int st = NtQueryInformationProcess(handle, 60, buf, cap, out ret);
                if (st != 0) return "";
                UNICODE_STRING us = (UNICODE_STRING)Marshal.PtrToStructure(buf, typeof(UNICODE_STRING));
                if (us.Buffer == IntPtr.Zero || us.Length == 0) return "";
                return Marshal.PtrToStringUni(us.Buffer, us.Length / 2) ?? "";
            }
            finally
            {
                Marshal.FreeHGlobal(buf);
            }
        }

        private static string InspectProcJson(uint pid, uint ppid, string name)
        {
            IntPtr h = OpenProcess(PROCESS_QUERY_LIMITED_INFORMATION, false, pid);
            if (h == IntPtr.Zero) return null;
            try
            {
                var exeSb = new StringBuilder(4096);
                uint exeLen = (uint)exeSb.Capacity;
                string exe = QueryFullProcessImageNameW(h, 0, exeSb, ref exeLen) ? exeSb.ToString(0, (int)exeLen) : "";
                string cmd = QueryCommandLine(h);
                FILETIME ftCreate, ftExit, ftKernel, ftUser;
                long creationMs = 0;
                ulong k100 = 0, u100 = 0;
                if (GetProcessTimes(h, out ftCreate, out ftExit, out ftKernel, out ftUser))
                {
                    creationMs = FtToUnixMs(ftCreate);
                    k100 = FtToU64(ftKernel);
                    u100 = FtToU64(ftUser);
                }
                PROCESS_MEMORY_COUNTERS_EX pmc = new PROCESS_MEMORY_COUNTERS_EX();
                pmc.cb = (uint)Marshal.SizeOf(typeof(PROCESS_MEMORY_COUNTERS_EX));
                ulong ws = 0, priv = 0;
                if (K32GetProcessMemoryInfo(h, out pmc, pmc.cb))
                {
                    ws = pmc.WorkingSetSize.ToUInt64();
                    priv = pmc.PrivateUsage.ToUInt64();
                }
                return string.Format(
                    "{{\"ProcessId\":{0},\"ParentProcessId\":{1},\"Name\":{2},\"ExecutablePath\":{3},\"CommandLine\":{4},\"CreationTimeMs\":{5},\"WorkingSetSize\":{6},\"PrivatePageCount\":{7},\"KernelModeTime\":{8},\"UserModeTime\":{9}}}",
                    pid, ppid, JsonStr(name), JsonStr(exe), JsonStr(cmd), creationMs, ws, priv, k100, u100
                );
            }
            finally
            {
                CloseHandle(h);
            }
        }

        private static int CmdVerifyBinary(string path)
        {
            Guid action = new Guid("00AAC56B-CD44-11d0-8CC2-00C04FC295EE");
            int code;
            using (var fileInfo = new WINTRUST_FILE_INFO(path))
            using (var trustData = new WINTRUST_DATA(fileInfo))
            {
                IntPtr pData = Marshal.AllocCoTaskMem(Marshal.SizeOf(typeof(WINTRUST_DATA)));
                try
                {
                    trustData.dwStateAction = 1;
                    Marshal.StructureToPtr(trustData, pData, false);
                    code = WinVerifyTrust(new IntPtr(-1), action, pData);
                    trustData.dwStateAction = 2;
                    Marshal.StructureToPtr(trustData, pData, false);
                    WinVerifyTrust(new IntPtr(-1), action, pData);
                }
                finally
                {
                    Marshal.FreeCoTaskMem(pData);
                }
            }

            string sigStatus;
            unchecked
            {
                if (code == 0) sigStatus = "Valid";
                else if (code == (int)0x800B0100) sigStatus = "NotSigned";
                else if (code == (int)0x80096010) sigStatus = "HashMismatch";
                else if (code == (int)0x800B0109) sigStatus = "NotTrusted";
                else sigStatus = "Invalid";
            }

            string subject = "", issuer = "", thumbprint = "", notAfter = "";
            try
            {
                X509Certificate cert = X509Certificate.CreateFromSignedFile(path);
                X509Certificate2 cert2 = new X509Certificate2(cert);
                subject = cert2.Subject ?? "";
                issuer = cert2.Issuer ?? "";
                thumbprint = cert2.Thumbprint ?? "";
                notAfter = cert2.NotAfter.ToString("o");
            }
            catch { }

            string fileVer = "", prodVer = "", company = "", product = "";
            try
            {
                FileVersionInfo fvi = FileVersionInfo.GetVersionInfo(path);
                fileVer = fvi.FileVersion ?? "";
                prodVer = fvi.ProductVersion ?? "";
                company = fvi.CompanyName ?? "";
                product = fvi.ProductName ?? "";
            }
            catch { }

            Console.WriteLine(string.Format(
                "{{\"signatureStatus\":{0},\"statusMessage\":{1},\"signerSubject\":{2},\"signerIssuer\":{3},\"signerThumbprint\":{4},\"notAfter\":{5},\"fileVersion\":{6},\"productVersion\":{7},\"companyName\":{8},\"productName\":{9}}}",
                JsonStr(sigStatus),
                JsonStr(string.Format("WinVerifyTrust=0x{0:X8}", (uint)code)),
                JsonStr(subject),
                JsonStr(issuer),
                JsonStr(thumbprint),
                JsonStr(notAfter),
                JsonStr(fileVer),
                JsonStr(prodVer),
                JsonStr(company),
                JsonStr(product)
            ));
            return 0;
        }

        private static int CmdInspectPid(uint pid)
        {
            string json = InspectProcJson(pid, 0, "");
            if (json == null) return 2;
            Console.WriteLine(json);
            return 0;
        }

        private static int CmdListProcs(string[] filters)
        {
            IntPtr snap = CreateToolhelp32Snapshot(TH32CS_SNAPPROCESS, 0);
            if (snap == IntPtr.Zero || snap == new IntPtr(-1)) return 1;
            var filterSet = new HashSet<string>(StringComparer.OrdinalIgnoreCase);
            foreach (string f in filters)
            {
                if (!string.IsNullOrWhiteSpace(f)) filterSet.Add(f.Trim());
            }
            var rows = new List<string>();
            try
            {
                PROCESSENTRY32W entry = new PROCESSENTRY32W();
                entry.dwSize = (uint)Marshal.SizeOf(typeof(PROCESSENTRY32W));
                if (Process32FirstW(snap, ref entry))
                {
                    do
                    {
                        string name = entry.szExeFile ?? "";
                        if (filterSet.Count == 0 || filterSet.Contains(name))
                        {
                            string j = InspectProcJson(entry.th32ProcessID, entry.th32ParentProcessID, name);
                            if (j != null) rows.Add(j);
                        }
                    } while (Process32NextW(snap, ref entry));
                }
            }
            finally
            {
                CloseHandle(snap);
            }
            Console.WriteLine("[" + string.Join(",", rows.ToArray()) + "]");
            return 0;
        }

        private static int CmdListPorts(uint pid)
        {
            int size = 0;
            GetExtendedTcpTable(IntPtr.Zero, ref size, false, AF_INET, TCP_TABLE_OWNER_PID_LISTENER, 0);
            if (size < 4)
            {
                Console.WriteLine("[]");
                return 0;
            }
            IntPtr buf = Marshal.AllocHGlobal(size + 64);
            try
            {
                uint rc = GetExtendedTcpTable(buf, ref size, false, AF_INET, TCP_TABLE_OWNER_PID_LISTENER, 0);
                if (rc != 0)
                {
                    Console.WriteLine("[]");
                    return 0;
                }
                int count = Marshal.ReadInt32(buf);
                IntPtr ptr = new IntPtr(buf.ToInt64() + 4);
                int rowSize = Marshal.SizeOf(typeof(MIB_TCPROW_OWNER_PID));
                var rows = new List<string>();
                for (int i = 0; i < count; i++)
                {
                    MIB_TCPROW_OWNER_PID row = (MIB_TCPROW_OWNER_PID)Marshal.PtrToStructure(ptr, typeof(MIB_TCPROW_OWNER_PID));
                    ptr = new IntPtr(ptr.ToInt64() + rowSize);
                    if (row.dwOwningPid == pid)
                    {
                        byte[] b = BitConverter.GetBytes(row.dwLocalAddr);
                        string ip = string.Format("{0}.{1}.{2}.{3}", b[0], b[1], b[2], b[3]);
                        int port = ((int)(row.dwLocalPort & 0xFF) << 8) | ((int)((row.dwLocalPort >> 8) & 0xFF));
                        rows.Add(string.Format("{{\"LocalAddress\":{0},\"LocalPort\":{1}}}", JsonStr(ip), port));
                    }
                }
                Console.WriteLine("[" + string.Join(",", rows.ToArray()) + "]");
                return 0;
            }
            finally
            {
                Marshal.FreeHGlobal(buf);
            }
        }

        private static int CmdClosePid(uint pid)
        {
            var visibleWindows = new List<IntPtr>();
            var hiddenWindows = new List<IntPtr>();
            EnumWindows((hWnd, lParam) =>
            {
                if (!IsWindow(hWnd)) return true;
                uint wndPid = 0;
                GetWindowThreadProcessId(hWnd, out wndPid);
                if (wndPid == pid)
                {
                    if (IsWindowVisible(hWnd)) visibleWindows.Add(hWnd);
                    else hiddenWindows.Add(hWnd);
                }
                return true;
            }, IntPtr.Zero);

            int posted = 0;
            var targets = visibleWindows.Count > 0 ? visibleWindows : hiddenWindows;
            foreach (IntPtr hWnd in targets)
            {
                if (PostMessageW(hWnd, WM_CLOSE, IntPtr.Zero, IntPtr.Zero))
                {
                    posted++;
                }
            }
            Console.WriteLine("{\"pid\":" + pid + ",\"posted\":" + posted + ",\"visible\":" + visibleWindows.Count + ",\"hidden\":" + hiddenWindows.Count + "}");
            return 0;
        }

        private static bool CommandUsesProfileRoot(string commandLine, string profileRoot)
        {
            if (string.IsNullOrWhiteSpace(commandLine) || string.IsNullOrWhiteSpace(profileRoot)) return false;
            string normRoot;
            try
            {
                normRoot = System.IO.Path.GetFullPath(profileRoot).TrimEnd('\\', '/').ToLowerInvariant();
            }
            catch
            {
                normRoot = profileRoot.Trim().TrimEnd('\\', '/').ToLowerInvariant();
            }
            if (string.IsNullOrEmpty(normRoot)) return false;
            string stripped = commandLine.Replace("\"", "").Replace("'", "").ToLowerInvariant();
            return stripped.Contains("--user-data-dir=" + normRoot + " ")
                || stripped.EndsWith("--user-data-dir=" + normRoot)
                || stripped.Contains("--user-data-dir=" + normRoot + "\\")
                || stripped.Contains("--user-data-dir=" + normRoot + "/")
                || stripped.Contains(normRoot + "\\")
                || stripped.Contains(normRoot + "/");
        }

        private static bool ExecutableMatchesAllowList(string actualExe, string expectedExesArg)
        {
            if (string.IsNullOrWhiteSpace(actualExe)) return false;
            string normActual;
            try { normActual = System.IO.Path.GetFullPath(actualExe).ToLowerInvariant(); }
            catch { normActual = actualExe.Trim().ToLowerInvariant(); }

            if (string.IsNullOrWhiteSpace(expectedExesArg) || expectedExesArg == "-")
            {
                string fileName = System.IO.Path.GetFileName(normActual);
                return fileName == "chrome.exe" || fileName == "msedge.exe" || fileName == "chromium.exe";
            }
            string[] expectedList = expectedExesArg.Split(new[] { '|' }, StringSplitOptions.RemoveEmptyEntries);
            foreach (string raw in expectedList)
            {
                string t = raw.Trim();
                if (string.IsNullOrEmpty(t)) continue;
                try
                {
                    if (string.Equals(normActual, System.IO.Path.GetFullPath(t).ToLowerInvariant(), StringComparison.OrdinalIgnoreCase))
                        return true;
                }
                catch
                {
                    if (string.Equals(normActual, t.ToLowerInvariant(), StringComparison.OrdinalIgnoreCase))
                        return true;
                }
            }
            return false;
        }

        private static int CmdKillVerifiedBatch(string expectedExesArg, long minCreationMs, string profileRoot, string[] pidSpecs)
        {
            if (string.IsNullOrWhiteSpace(profileRoot)) return 1;
            var results = new List<string>();
            foreach (string spec in pidSpecs)
            {
                if (string.IsNullOrWhiteSpace(spec)) continue;
                string[] parts = spec.Split(':');
                uint pid;
                if (!uint.TryParse(parts[0], out pid) || pid == 0) continue;
                long expectedCtime = 0;
                if (parts.Length >= 2) long.TryParse(parts[1], out expectedCtime);

                IntPtr h = OpenProcess(PROCESS_QUERY_LIMITED_INFORMATION | PROCESS_TERMINATE, false, pid);
                if (h == IntPtr.Zero)
                {
                    // Check if process already exited vs access denied
                    IntPtr hQuery = OpenProcess(PROCESS_QUERY_LIMITED_INFORMATION, false, pid);
                    if (hQuery == IntPtr.Zero)
                    {
                        results.Add("{\"pid\":" + pid + ",\"status\":\"exited\",\"reason\":\"process not openable\"}");
                        continue;
                    }
                    CloseHandle(hQuery);
                    results.Add("{\"pid\":" + pid + ",\"status\":\"refused\",\"reason\":\"PROCESS_TERMINATE denied\"}");
                    continue;
                }
                try
                {
                    var exeSb = new StringBuilder(4096);
                    uint exeLen = (uint)exeSb.Capacity;
                    string exe = QueryFullProcessImageNameW(h, 0, exeSb, ref exeLen) ? exeSb.ToString(0, (int)exeLen) : "";
                    string cmd = QueryCommandLine(h);
                    FILETIME ftCreate, ftExit, ftKernel, ftUser;
                    long creationMs = 0;
                    if (GetProcessTimes(h, out ftCreate, out ftExit, out ftKernel, out ftUser))
                    {
                        creationMs = FtToUnixMs(ftCreate);
                    }
                    if (string.IsNullOrEmpty(exe) || creationMs <= 0)
                    {
                        results.Add("{\"pid\":" + pid + ",\"status\":\"refused\",\"reason\":\"missing executablePath or creationTime\"}");
                        continue;
                    }
                    if (!ExecutableMatchesAllowList(exe, expectedExesArg))
                    {
                        results.Add("{\"pid\":" + pid + ",\"status\":\"refused\",\"reason\":\"executable mismatch\"}");
                        continue;
                    }
                    if (expectedCtime > 0 && Math.Abs(creationMs - expectedCtime) > 2000)
                    {
                        results.Add("{\"pid\":" + pid + ",\"status\":\"refused\",\"reason\":\"creationTimeMs mismatch\"}");
                        continue;
                    }
                    if (minCreationMs > 0 && creationMs < minCreationMs - 3000)
                    {
                        results.Add("{\"pid\":" + pid + ",\"status\":\"refused\",\"reason\":\"predates managed session\"}");
                        continue;
                    }
                    if (!CommandUsesProfileRoot(cmd, profileRoot))
                    {
                        results.Add("{\"pid\":" + pid + ",\"status\":\"refused\",\"reason\":\"commandLine does not match profileRoot\"}");
                        continue;
                    }
                    bool ok = TerminateProcess(h, 1);
                    results.Add("{\"pid\":" + pid + ",\"status\":" + JsonStr(ok ? "killed" : "terminate-failed") + ",\"reason\":\"\"}");
                }
                finally
                {
                    CloseHandle(h);
                }
            }
            Console.WriteLine("[" + string.Join(",", results.ToArray()) + "]");
            return 0;
        }

        public static int Main(string[] args)
        {
            Console.OutputEncoding = new UTF8Encoding(false);
            if (args.Length < 1) return 1;
            string cmd = args[0];
            if (cmd == "--verify-binary" && args.Length >= 2) return CmdVerifyBinary(args[1]);
            if (cmd == "--inspect-pid" && args.Length >= 2)
            {
                uint pid;
                if (!uint.TryParse(args[1], out pid) || pid == 0) return 1;
                return CmdInspectPid(pid);
            }
            if (cmd == "--list-procs")
            {
                string[] filters = new string[Math.Max(0, args.Length - 1)];
                for (int i = 1; i < args.Length; i++) filters[i - 1] = args[i];
                return CmdListProcs(filters);
            }
            if (cmd == "--list-ports" && args.Length >= 2)
            {
                uint pid;
                if (!uint.TryParse(args[1], out pid) || pid == 0) return 1;
                return CmdListPorts(pid);
            }
            if (cmd == "--close-pid" && args.Length >= 2)
            {
                uint pid;
                if (!uint.TryParse(args[1], out pid) || pid == 0) return 1;
                return CmdClosePid(pid);
            }
            if (cmd == "--kill-verified-batch" && args.Length >= 5)
            {
                long minCtime = 0;
                long.TryParse(args[2], out minCtime);
                string[] pidSpecs = new string[args.Length - 4];
                for (int i = 4; i < args.Length; i++) pidSpecs[i - 4] = args[i];
                return CmdKillVerifiedBatch(args[1], minCtime, args[3], pidSpecs);
            }
            return 1;
        }
    }
}
