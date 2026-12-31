import { spawn } from "node:child_process";

// Cache per-process Windows Job Object breakaway capability so we never pay
// PowerShell overhead when breakaway is unnecessary or disallowed by the host.
let cachedJobMode = null;

// Microsoft CommandLineToArgvW escaping rules for CreateProcessW lpCommandLine.
export function quoteWindowsArg(arg) {
  const s = String(arg ?? "");
  if (s.length === 0) return '""';
  if (!/[\s"\t\n\v]/.test(s)) return s;
  let out = '"';
  let backslashes = 0;
  for (let i = 0; i < s.length; i++) {
    const ch = s[i];
    if (ch === "\\") {
      backslashes++;
    } else if (ch === '"') {
      out += "\\".repeat(backslashes * 2 + 1) + '"';
      backslashes = 0;
    } else {
      if (backslashes) {
        out += "\\".repeat(backslashes);
        backslashes = 0;
      }
      out += ch;
    }
  }
  if (backslashes) out += "\\".repeat(backslashes * 2);
  return out + '"';
}

export function buildWindowsCommandLine(executable, args = []) {
  return [executable, ...args].map(quoteWindowsArg).join(" ");
}

const WINDOWS_BREAKAWAY_SCRIPT = [
  "$ErrorActionPreference = 'Stop'",
  "Add-Type -TypeDefinition @'",
  "using System;",
  "using System.Runtime.InteropServices;",
  "public static class GeminiJobLauncher {",
  "  [StructLayout(LayoutKind.Sequential, CharSet = CharSet.Unicode)] public struct STARTUPINFO {",
  "    public int cb; public string lpReserved; public string lpDesktop; public string lpTitle;",
  "    public int dwX, dwY, dwXSize, dwYSize, dwXCountChars, dwYCountChars, dwFillAttribute, dwFlags;",
  "    public short wShowWindow, cbReserved2; public IntPtr lpReserved2, hStdInput, hStdOutput, hStdError;",
  "  }",
  "  [StructLayout(LayoutKind.Sequential)] public struct PROCESS_INFORMATION {",
  "    public IntPtr hProcess; public IntPtr hThread; public int dwProcessId; public int dwThreadId;",
  "  }",
  "  [DllImport(\"kernel32.dll\")] public static extern IntPtr GetCurrentProcess();",
  "  [DllImport(\"kernel32.dll\", SetLastError = true)] public static extern bool IsProcessInJob(IntPtr process, IntPtr job, out bool result);",
  "  [DllImport(\"kernel32.dll\", SetLastError = true, CharSet = CharSet.Unicode)] public static extern bool CreateProcessW(string app, string cmdLine, IntPtr procAttrs, IntPtr threadAttrs, bool inheritHandles, uint creationFlags, IntPtr env, string currentDir, ref STARTUPINFO si, out PROCESS_INFORMATION pi);",
  "  [DllImport(\"kernel32.dll\", SetLastError = true)] public static extern bool CloseHandle(IntPtr handle);",
  "  public static string Launch(string exe, string cmdLine) {",
  "    bool inJob = false;",
  "    if (!IsProcessInJob(GetCurrentProcess(), IntPtr.Zero, out inJob) || !inJob) return \"{\\\"mode\\\":\\\"not_needed\\\"}\";",
  "    STARTUPINFO si = new STARTUPINFO();",
  "    si.cb = Marshal.SizeOf(typeof(STARTUPINFO));",
  "    // Explicit null std handles prevent inheriting the MCP server stdio JSON-RPC pipes.",
  "    si.dwFlags = 0x00000100;",
  "    si.hStdInput = IntPtr.Zero;",
  "    si.hStdOutput = IntPtr.Zero;",
  "    si.hStdError = IntPtr.Zero;",
  "    PROCESS_INFORMATION pi;",
  "    // Let the Windows kernel enforce breakaway across the active job hierarchy:",
  "    // CREATE_BREAKAWAY_FROM_JOB (0x01000000) | CREATE_NEW_PROCESS_GROUP (0x00000200) | DETACHED_PROCESS (0x00000008).",
  "    bool ok = CreateProcessW(exe, cmdLine, IntPtr.Zero, IntPtr.Zero, false, 0x01000208u, IntPtr.Zero, null, ref si, out pi);",
  "    if (!ok) {",
  "      int err = Marshal.GetLastWin32Error();",
  "      return \"{\\\"mode\\\":\\\"\" + (err == 5 ? \"disallowed\" : \"failed\") + \"\\\",\\\"launched\\\":false,\\\"error\\\":\" + err + \"}\";",
  "    }",
  "    bool childInAnyJob = false;",
  "    IsProcessInJob(pi.hProcess, IntPtr.Zero, out childInAnyJob);",
  "    int pid = pi.dwProcessId;",
  "    CloseHandle(pi.hThread);",
  "    CloseHandle(pi.hProcess);",
  "    return \"{\\\"mode\\\":\\\"breakaway_ok\\\",\\\"launched\\\":true,\\\"pid\\\":\" + pid + \",\\\"in_any_job\\\":\" + (childInAnyJob ? \"true\" : \"false\") + \"}\";",
  "  }",
  "}",
  "'@",
  "[GeminiJobLauncher]::Launch($env:GEMINI_LAUNCH_EXE, $env:GEMINI_LAUNCH_CMDLINE)",
].join("\n");

function runBreakawayHelper(executable, args, timeoutMs) {
  return new Promise((resolve) => {
    const child = spawn(
      "powershell.exe",
      ["-NoProfile", "-NonInteractive", "-Command", WINDOWS_BREAKAWAY_SCRIPT],
      {
        windowsHide: true,
        stdio: ["ignore", "pipe", "ignore"],
        env: {
          ...process.env,
          GEMINI_LAUNCH_EXE: String(executable),
          GEMINI_LAUNCH_CMDLINE: buildWindowsCommandLine(executable, args),
        },
      }
    );
    let stdout = "";
    let settled = false;
    const finish = (value) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      resolve(value);
    };
    const timer = setTimeout(() => {
      try { child.kill(); } catch {}
      finish(null);
    }, timeoutMs);
    child.stdout.setEncoding("utf8");
    child.stdout.on("data", (chunk) => {
      if (stdout.length < 4096) stdout += chunk;
    });
    child.once("error", () => finish(null));
    child.once("close", (code) => {
      if (code !== 0) return finish(null);
      try {
        const trimmed = stdout.trim();
        finish(trimmed ? JSON.parse(trimmed) : null);
      } catch {
        finish(null);
      }
    });
  });
}

// Launch a dedicated browser detached from the MCP server. On Windows, use
// documented CreateProcessW + CREATE_BREAKAWAY_FROM_JOB ONLY when the host Job
// Object permits breakaway. Never circumvent a restrictive Job Object; fall
// back cleanly to Node spawn if disallowed or unavailable.
export async function spawnDetachedWindowsBrowser(
  executable,
  args = [],
  { platform = process.platform, fallbackSpawn = spawn, timeoutMs = 15000 } = {}
) {
  const runFallback = (inAnyJob) => {
    const child = fallbackSpawn(executable, args, {
      detached: true,
      stdio: "ignore",
      windowsHide: false,
    });
    child.unref?.();
    return { pid: child.pid ?? null, breakaway_requested: false, in_any_job: inAnyJob };
  };

  if (platform !== "win32") return runFallback(false);
  if (cachedJobMode === "not_needed") return runFallback(false);
  if (cachedJobMode === "disallowed") return runFallback(true);

  const parsed = await runBreakawayHelper(executable, args, timeoutMs);
  if (parsed?.mode === "not_needed") {
    cachedJobMode = "not_needed";
    return runFallback(false);
  }
  if (parsed?.mode === "disallowed") {
    cachedJobMode = "disallowed";
    return runFallback(true);
  }
  if (parsed?.launched === true && Number.isSafeInteger(parsed.pid) && parsed.pid > 0) {
    cachedJobMode = "breakaway_ok";
    return {
      pid: parsed.pid,
      breakaway_requested: true,
      in_any_job: Boolean(parsed.in_any_job),
    };
  }
  return runFallback(true);
}

export function resetJobModeCache() {
  cachedJobMode = null;
}
