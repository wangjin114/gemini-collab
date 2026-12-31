import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { spawnSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import { fileURLToPath } from "node:url";
import { openClient } from "../test-support/stdio-client.mjs";

const serverDir = fileURLToPath(new URL("..", import.meta.url));
const homeUrl = "https://gemini.google.com/app";

// --- Fix 1: Cold-start chat & image hydration ---

test("waitForChatHydrated waits for delayed turns + stability, detects not-found banners, and avoids false ok:true on empty timeout", async () => {
  const edge = await import("../edge-browser.mjs");
  assert.equal(typeof edge.waitForChatHydrated, "function", "expected waitForChatHydrated export");

  const makePage = (ticks, urlFn = () => homeUrl + "/abc123") => {
    let i = 0;
    return {
      url: urlFn,
      title: async () => "Google Gemini",
      async evaluate() {
        const snap = ticks[Math.min(i, ticks.length - 1)];
        i++;
        return snap;
      },
    };
  };

  // 1) Editor mounts first (empty turns), then turns appear and stabilize across 2 ticks
  const delayed = makePage([
    { hasEditor: true, isLoggedOut: false, captchaFound: false, userCount: 0, responseCount: 0, lastTextLen: 0, isGenerating: false, notFoundBanner: false, totalImgs: 0, loadedLargeImgs: 0, pendingImgs: 0 },
    { hasEditor: true, isLoggedOut: false, captchaFound: false, userCount: 1, responseCount: 1, lastTextLen: 0, isGenerating: false, notFoundBanner: false, totalImgs: 0, loadedLargeImgs: 0, pendingImgs: 0 },
    { hasEditor: true, isLoggedOut: false, captchaFound: false, userCount: 1, responseCount: 1, lastTextLen: 8, isGenerating: false, notFoundBanner: false, totalImgs: 0, loadedLargeImgs: 0, pendingImgs: 0 },
    { hasEditor: true, isLoggedOut: false, captchaFound: false, userCount: 1, responseCount: 1, lastTextLen: 8, isGenerating: false, notFoundBanner: false, totalImgs: 0, loadedLargeImgs: 0, pendingImgs: 0 },
  ]);
  const r1 = await edge.waitForChatHydrated(delayed, homeUrl + "/abc123", { timeoutMs: 2000, pause: async () => {} });
  assert.equal(r1.status, "ready");

  // 2) Missing/deleted chat shows error banner with 0 turns -> fails fast as not_found
  let bannerPolls = 0;
  const missingPage = {
    url: () => homeUrl + "/deleted1",
    title: async () => "Google Gemini",
    async evaluate() {
      bannerPolls++;
      return { hasEditor: true, isLoggedOut: false, captchaFound: false, userCount: 0, responseCount: 0, lastTextLen: 0, isGenerating: false, notFoundBanner: true, totalImgs: 0, loadedLargeImgs: 0, pendingImgs: 0 };
    },
  };
  const r2 = await edge.waitForChatHydrated(missingPage, homeUrl + "/deleted1", { timeoutMs: 5000, pause: async () => {} });
  assert.equal(r2.status, "not_found");
  assert.ok(bannerPolls <= 3, `should fail fast on not_found banner, polled ${bannerPolls} times`);

  // 3) Redirect off target conversation fails fast with CONVERSATION_MISMATCH
  let redirectTick = 0;
  const redirectedPage = makePage(
    [{ hasEditor: true, isLoggedOut: false, captchaFound: false, userCount: 0, responseCount: 0, lastTextLen: 0, isGenerating: false, notFoundBanner: false, totalImgs: 0, loadedLargeImgs: 0, pendingImgs: 0 }],
    () => (redirectTick++ === 0 ? homeUrl + "/gone1" : homeUrl)
  );
  await assert.rejects(
    edge.waitForChatHydrated(redirectedPage, homeUrl + "/gone1", { timeoutMs: 2000, pause: async () => {} }),
    /CONVERSATION_MISMATCH/
  );

  // 4) Persistent empty shell on /app/<id> until deadline -> timeout_empty (never false ok:true)
  let clock = 0;
  const emptyPage = makePage([
    { hasEditor: true, isLoggedOut: false, captchaFound: false, userCount: 0, responseCount: 0, lastTextLen: 0, isGenerating: false, notFoundBanner: false, totalImgs: 0, loadedLargeImgs: 0, pendingImgs: 0 },
  ], () => homeUrl + "/slow1");
  const r4 = await edge.waitForChatHydrated(emptyPage, homeUrl + "/slow1", {
    timeoutMs: 1000, nowFn: () => clock, pause: async (ms) => { clock += ms; },
  });
  assert.equal(r4.status, "timeout_empty");

  // 5) User query hydrated with 0 model responses (stopped/failed turn) -> ready, NOT timeout_empty
  clock = 0;
  const userOnly = makePage([
    { hasEditor: true, isLoggedOut: false, captchaFound: false, userCount: 1, responseCount: 0, lastTextLen: 0, isGenerating: false, notFoundBanner: false, totalImgs: 0, loadedLargeImgs: 0, pendingImgs: 0 },
  ], () => homeUrl + "/stopped1");
  const r5 = await edge.waitForChatHydrated(userOnly, homeUrl + "/stopped1", {
    timeoutMs: 600, nowFn: () => clock, pause: async (ms) => { clock += ms; },
  });
  assert.equal(r5.status, "ready");

  // 6) requireImages waits for all pending images to finish loading & stabilize
  const imgTicks = [
    { hasEditor: true, isLoggedOut: false, captchaFound: false, userCount: 1, responseCount: 1, lastTextLen: 0, isGenerating: false, notFoundBanner: false, totalImgs: 2, loadedLargeImgs: 1, pendingImgs: 1 },
    { hasEditor: true, isLoggedOut: false, captchaFound: false, userCount: 1, responseCount: 1, lastTextLen: 0, isGenerating: false, notFoundBanner: false, totalImgs: 2, loadedLargeImgs: 2, pendingImgs: 0 },
    { hasEditor: true, isLoggedOut: false, captchaFound: false, userCount: 1, responseCount: 1, lastTextLen: 0, isGenerating: false, notFoundBanner: false, totalImgs: 2, loadedLargeImgs: 2, pendingImgs: 0 },
  ];
  let imgIdx = 0;
  const imgPage = {
    url: () => homeUrl + "/imgs1",
    title: async () => "Google Gemini",
    async evaluate() { return imgTicks[Math.min(imgIdx++, imgTicks.length - 1)]; },
  };
  const r6 = await edge.waitForChatHydrated(imgPage, homeUrl + "/imgs1", { timeoutMs: 2000, requireImages: true, pause: async () => {} });
  assert.equal(r6.status, "ready");
  assert.ok(imgIdx >= 3, `must wait for second image to load and stabilize, saw ${imgIdx} polls`);

  // 7) requireImages fast-exits on text-only reply even when small icons (<128x128) are present
  let iconPolls = 0;
  const iconOnlyPage = {
    url: () => homeUrl + "/icononly",
    title: async () => "Google Gemini",
    async evaluate() {
      iconPolls++;
      return { hasEditor: true, isLoggedOut: false, captchaFound: false, userCount: 1, responseCount: 1, lastTextLen: 20, isGenerating: false, notFoundBanner: false, totalImgs: 2, loadedLargeImgs: 0, pendingImgs: 0 };
    },
  };
  const r7 = await edge.waitForChatHydrated(iconOnlyPage, homeUrl + "/icononly", { timeoutMs: 5000, requireImages: true, pause: async () => {} });
  assert.equal(r7.status, "ready");
  assert.equal(iconPolls, 2);

  // 8) Mid-poll destroyed execution context during redirect retries and detects auth_gate cleanly
  let navStep = 0;
  const navRedirectPage = {
    url: () => (navStep < 2 ? homeUrl + "/reauth" : "https://accounts.google.com/ServiceLogin"),
    title: async () => "Sign in",
    async evaluate() {
      navStep++;
      if (navStep === 1) throw new Error("Execution context was destroyed, most likely because of a navigation");
      return { hasEditor: false, isLoggedOut: true, captchaFound: false, userCount: 0, responseCount: 0, lastTextLen: 0, isGenerating: false, notFoundBanner: false, totalImgs: 0, loadedLargeImgs: 0, pendingImgs: 0 };
    },
  };
  const r8 = await edge.waitForChatHydrated(navRedirectPage, homeUrl + "/reauth", { timeoutMs: 2000, pause: async () => {} });
  assert.equal(r8.status, "auth_gate");
});

// --- Fix 2: Windows Job Object breakaway launch ---

test("quoteWindowsArg preserves spaces, quotes and backslashes for CreateProcessW", async () => {
  const { quoteWindowsArg } = await import("../windows-process.mjs");
  assert.equal(quoteWindowsArg("plain"), "plain");
  assert.equal(quoteWindowsArg(""), '""');
  assert.equal(quoteWindowsArg('--user-data-dir=C:\\My Dir\\profile'), '"--user-data-dir=C:\\My Dir\\profile"');
  assert.equal(quoteWindowsArg('C:\\Trailing Space\\'), '"C:\\Trailing Space\\\\"');
  assert.equal(quoteWindowsArg('a"b\\c\\"d'), '"a\\"b\\c\\\\\\"d"');
});

test("Windows breakaway launcher detaches child when BREAKAWAY_OK is set and falls back cleanly when disallowed", { skip: process.platform !== "win32", timeout: 60000 }, async (t) => {
  const { spawnDetachedWindowsBrowser } = await import("../windows-process.mjs");
  assert.equal(typeof spawnDetachedWindowsBrowser, "function");

  const runInJob = (allowBreakaway) => {
    const winModUrl = new URL("../windows-process.mjs", import.meta.url).href;
    const childCode = `
      import { spawnDetachedWindowsBrowser } from ${JSON.stringify(winModUrl)};
      const res = await spawnDetachedWindowsBrowser(process.execPath, ["-e", "setTimeout(() => {}, 35000)"], { timeoutMs: 25000 });
      console.log(JSON.stringify(res));
      setTimeout(() => {}, 35000);
    `;
    const ps = `
Add-Type -TypeDefinition @"
using System;
using System.Runtime.InteropServices;
public class JobHarness {
  [StructLayout(LayoutKind.Sequential)] public struct JOBOBJECT_BASIC_LIMIT_INFORMATION {
    public long PerProcessUserTimeLimit; public long PerJobUserTimeLimit; public uint LimitFlags;
    public UIntPtr MinimumWorkingSetSize; public UIntPtr MaximumWorkingSetSize; public uint ActiveProcessLimit;
    public UIntPtr Affinity; public uint PriorityClass; public uint SchedulingClass;
  }
  [StructLayout(LayoutKind.Sequential)] public struct IO_COUNTERS {
    public ulong a,b,c,d,e,f;
  }
  [StructLayout(LayoutKind.Sequential)] public struct JOBOBJECT_EXTENDED_LIMIT_INFORMATION {
    public JOBOBJECT_BASIC_LIMIT_INFORMATION BasicLimitInformation;
    public IO_COUNTERS IoInfo;
    public UIntPtr g,h,i,j;
  }
  [DllImport("kernel32.dll", SetLastError=true, CharSet=CharSet.Unicode)] public static extern IntPtr CreateJobObjectW(IntPtr attrs, string name);
  [DllImport("kernel32.dll", SetLastError=true)] public static extern bool SetInformationJobObject(IntPtr job, int infoClass, ref JOBOBJECT_EXTENDED_LIMIT_INFORMATION info, int len);
  [DllImport("kernel32.dll", SetLastError=true)] public static extern bool AssignProcessToJobObject(IntPtr job, IntPtr proc);
  [DllImport("kernel32.dll", SetLastError=true)] public static extern bool CloseHandle(IntPtr h);
  [DllImport("kernel32.dll", SetLastError=true)] public static extern IntPtr OpenProcess(uint access, bool inherit, int pid);
  [DllImport("kernel32.dll", SetLastError=true)] public static extern bool IsProcessInJob(IntPtr proc, IntPtr job, out bool result);
  public static bool SetFlags(IntPtr job, uint flags) {
    JOBOBJECT_EXTENDED_LIMIT_INFORMATION info = new JOBOBJECT_EXTENDED_LIMIT_INFORMATION();
    info.BasicLimitInformation.LimitFlags = flags;
    return SetInformationJobObject(job, 9, ref info, Marshal.SizeOf(typeof(JOBOBJECT_EXTENDED_LIMIT_INFORMATION)));
  }
  public static string InJob(int pid, IntPtr job) {
    IntPtr h = OpenProcess(0x1000, false, pid);
    if (h == IntPtr.Zero) return "open_failed";
    bool res = false;
    IsProcessInJob(h, job, out res);
    CloseHandle(h);
    return res ? "true" : "false";
  }
}
"@
$job = [JobHarness]::CreateJobObjectW([IntPtr]::Zero, $null)
$setOk = [JobHarness]::SetFlags($job, ${allowBreakaway ? "0x2800" : "0x2000"})
$psi = New-Object System.Diagnostics.ProcessStartInfo
$psi.FileName = $env:TEST_NODE_EXE
$psi.Arguments = '--input-type=module -e ' + $env:TEST_CHILD_ARG
$psi.UseShellExecute = $false
$psi.RedirectStandardOutput = $true
$psi.RedirectStandardError = $true
$psi.CreateNoWindow = $true
$p = [System.Diagnostics.Process]::Start($psi)
$assignOk = [JobHarness]::AssignProcessToJobObject($job, $p.Handle)
$line = $p.StandardOutput.ReadLine()
$parsed = $line | ConvertFrom-Json
$grandPid = [int]$parsed.pid
$beforeAlive = $null -ne (Get-Process -Id $grandPid -ErrorAction SilentlyContinue)
$inOurJob = [JobHarness]::InJob($grandPid, $job)
[void][JobHarness]::CloseHandle($job)
Start-Sleep -Milliseconds 300
$parentAlive = $null -ne (Get-Process -Id $p.Id -ErrorAction SilentlyContinue)
$grandAlive = $null -ne (Get-Process -Id $grandPid -ErrorAction SilentlyContinue)
[pscustomobject]@{ setOk = $setOk; assignOk = $assignOk; res = $parsed; beforeAlive = $beforeAlive; inOurJob = $inOurJob; parentAlive = $parentAlive; grandAlive = $grandAlive; grandPid = $grandPid } | ConvertTo-Json -Compress
`;
    const quoted = `"${childCode.replace(/\\/g, "\\\\").replace(/"/g, '\\"').replace(/\r?\n/g, " ")}"`;
    const out = spawnSync("powershell.exe", ["-NoProfile", "-NonInteractive", "-Command", ps], {
      encoding: "utf8", windowsHide: true, timeout: 30000,
      env: { ...process.env, TEST_NODE_EXE: process.execPath, TEST_CHILD_ARG: quoted },
    });
    assert.equal(out.status, 0, out.stderr || out.stdout);
    const data = JSON.parse(out.stdout.trim());
    t.after(() => { try { if (data.grandPid > 0) process.kill(data.grandPid); } catch {} });
    return data;
  };

  // Case A: BREAKAWAY_OK enabled -> parent killed by job close, browser child survives outside the job!
  const allowed = runInJob(true);
  assert.equal(allowed.setOk, true);
  assert.equal(allowed.assignOk, true);
  assert.equal(allowed.beforeAlive, true);
  assert.equal(allowed.res.breakaway_requested, true);
  assert.equal(allowed.inOurJob, "false");
  assert.equal(allowed.parentAlive, false);
  assert.equal(allowed.grandAlive, true);

  // Case B: BREAKAWAY_OK disabled -> never bypasses restrictive job, child stays inside host job and terminates with it!
  const denied = runInJob(false);
  assert.equal(denied.setOk, true);
  assert.equal(denied.assignOk, true);
  assert.equal(denied.beforeAlive, true);
  assert.equal(denied.inOurJob, "true");
  assert.equal(denied.parentAlive, false);
  assert.equal(denied.grandAlive, false);
});

// --- Fix 3: Persisted bounded terminal task/batch history across MCP restarts ---

test("completed multi-account tasks and batches survive MCP restart with null response, privacy filtering, and mixed crash-window recovery", async (t) => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), "collab-history-"));
  t.after(() => fs.rmSync(home, { recursive: true, force: true, maxRetries: 5 }));
  const sessions = path.join(home, "sessions.json");
  const root = path.join(home, ".gemini", "collab-accounts");
  const env = {
    ...process.env, HOME: home, USERPROFILE: home, GEMINI_ACCOUNTS: "work:49772,study:49773",
    GEMINI_BROWSER_PORT: "49771", GEMINI_BROWSER: "edge", GEMINI_EDGE_SESSIONS_FILE: sessions,
    GEMINI_BROWSER_PROFILE: path.join(home, "default"), GEMINI_METRICS_FILE: "",
  };

  // 1) Seed a multi-account terminal batch across default + work using TaskRecovery directly (simulating finished tasks before restart)
  const { TaskRecovery } = await import("../task-recovery.mjs");
  assert.equal(typeof TaskRecovery.prototype.saveHistory, "function", "expected TaskRecovery.saveHistory");
  const batchId = "gwb_" + randomUUID();
  const now = new Date().toISOString();
  const defRec = new TaskRecovery(sessions);
  const workSessions = path.join(root, "work", "edge", "sessions.json");
  fs.mkdirSync(path.dirname(workSessions), { recursive: true });
  const workRec = new TaskRecovery(workSessions);

  // Sibling 1 (default): completed AND simulate crash-window stale active marker from dead server still in .tasks
  const ended = spawnSync(process.execPath, ["-e", ""], { windowsHide: true });
  const t1 = {
    task_id: "gw_hist01_aaaaaa", status: "completed", phase: "completed", error: null,
    batch_id: batchId, batch_index: 1, batch_size: 3,
    created_at: now, started_at: now, updated_at: now, finished_ms: Date.now(),
    response_chars: 42, effective_model: "Neon", ui_mode: "task",
    conversation_url: "https://gemini.google.com/app/chatdefault1?hl=en",
    session_key: "shared-key", prompt_preview: "SECRET_PROMPT_DO_NOT_SAVE", response: "SECRET_REPLY_DO_NOT_SAVE",
  };
  fs.mkdirSync(defRec.dir, { recursive: true });
  fs.writeFileSync(path.join(defRec.dir, t1.task_id + ".json"), JSON.stringify({
    task_id: t1.task_id, pid: ended.pid, phase: "waiting",
    batch_id: batchId, batch_index: 1, batch_size: 3,
    created_at: now, started_at: now, updated_at: now,
  }));
  defRec.saveHistory(t1, 30);

  // Sibling 2 (work): completed cleanly
  const t2 = {
    task_id: "gw_hist02_bbbbbb", status: "completed", phase: "completed", error: null,
    batch_id: batchId, batch_index: 2, batch_size: 3,
    created_at: now, started_at: now, updated_at: now, finished_ms: Date.now(),
    response_chars: 88, effective_model: "Neon High", ui_mode: "chat",
    conversation_url: "https://gemini.google.com/app/chatwork2",
    session_key: "shared-key", prompt_preview: "SECRET_WORK_PROMPT", response: "SECRET_WORK_REPLY",
  };
  workRec.saveHistory(t2, 30);

  // Sibling 3 (work): interrupted in-flight marker in .tasks (never finished)
  fs.mkdirSync(workRec.dir, { recursive: true });
  fs.writeFileSync(path.join(workRec.dir, "gw_hist03_cccccc.json"), JSON.stringify({
    task_id: "gw_hist03_cccccc", pid: ended.pid, phase: "waiting",
    batch_id: batchId, batch_index: 3, batch_size: 3,
    created_at: now, started_at: now, updated_at: now,
  }));

  // Verify privacy on disk: NO prompt, NO response, NO query string in URL!
  for (const dir of [defRec.historyDir, workRec.historyDir]) {
    for (const file of fs.readdirSync(dir)) {
      const raw = fs.readFileSync(path.join(dir, file), "utf8");
      assert.doesNotMatch(raw, /SECRET_PROMPT|SECRET_REPLY|SECRET_WORK|prompt_preview|"response"|\?hl=en/);
    }
  }

  // 2) Start a fresh stdio MCP server and query by task_id, batch_id, and all_accounts
  const client = await openClient(env);
  t.after(() => client.close());

  // Sibling 1 resolves on default as completed (history beats stale .tasks marker & cleans it up!)
  const r1 = await client.call("task_status", { task_id: t1.task_id });
  assert.equal(r1.ok, true, JSON.stringify(r1));
  assert.equal(r1.account, "default");
  assert.equal(r1.status, "completed");
  assert.equal(r1.recovered_from_history, true);
  assert.equal(r1.response_cached, false);
  assert.equal(r1.response, null);
  assert.equal(r1.response_chars, 42);
  assert.equal(r1.conversation_url, "https://gemini.google.com/app/chatdefault1");
  assert.equal(r1.session_key, "shared-key");
  assert.equal(fs.existsSync(path.join(defRec.dir, t1.task_id + ".json")), false, "stale .tasks marker should be cleaned up");

  // Sibling 2 resolves on work WITHOUT specifying account
  const r2 = await client.call("task_status", { task_id: t2.task_id });
  assert.equal(r2.ok, true, JSON.stringify(r2));
  assert.equal(r2.account, "work");
  assert.equal(r2.status, "completed");
  assert.equal(r2.recovered_from_history, true);
  assert.equal(r2.response_cached, false);
  assert.equal(r2.response, null);
  assert.equal(r2.conversation_url, "https://gemini.google.com/app/chatwork2");

  // Mixed batch (2 completed + 1 interrupted across 2 accounts) reconstructs accurately!
  const batch = await client.call("task_status", { batch_id: batchId });
  assert.equal(batch.ok, false);
  assert.equal(batch.status, "interrupted");
  assert.equal(batch.batch_size, 3);
  assert.equal(batch.counts.completed, 2);
  assert.equal(batch.counts.interrupted, 1);
  assert.deepEqual(batch.tasks.map(x => [x.batch_index, x.account, x.status]), [
    [1, "default", "completed"],
    [2, "work", "completed"],
    [3, "work", "interrupted"],
  ]);

  // all_accounts remains privacy-filtered (no session_key, no conversation_url, no response)
  const all = await client.call("task_status", { all_accounts: true });
  assert.equal(all.tasks.length, 3);
  assert.doesNotMatch(JSON.stringify(all), /shared-key|chatdefault1|chatwork2|"response"/);

  // Unknown task_id does NOT touch or spawn study account storage
  const miss = await client.call("task_status", { task_id: "gw_unknown_999999" });
  assert.equal(miss.error, "TASK_NOT_FOUND");
  assert.equal(fs.existsSync(path.join(root, "study")), false);

  // Symlinked .history directory is rejected as UNSAFE_ACCOUNT_STORAGE
  const studyDir = path.join(root, "study", "edge");
  fs.mkdirSync(studyDir, { recursive: true });
  fs.symlinkSync(home, path.join(studyDir, "sessions.json.history"), "junction");
  assert.equal((await client.call("metrics", { account: "study" })).error, "UNSAFE_ACCOUNT_STORAGE");
});

test("TaskRecovery history prunes whole batches without splitting siblings at cap and respects strict recency", (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "collab-hist-cap-"));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  return import("../task-recovery.mjs").then(({ TaskRecovery, hasCandidateDiskTask }) => {
    const sessionsFile = path.join(dir, "sessions.json");
    const rec = new TaskRecovery(sessionsFile);
    const b1 = "gwb_" + randomUUID();
    const b2 = "gwb_" + randomUUID();
    const mk = (id, ms, batch) => ({
      task_id: id, status: "completed", phase: "completed", error: null,
      created_at: new Date(ms).toISOString(), started_at: new Date(ms).toISOString(),
      updated_at: new Date(ms).toISOString(), finished_ms: ms, response_chars: 5, ...batch,
    });
    // Old single item (t=500), newer batch b1 (t=1000..2000), newest batch b2 (t=3000..4000)
    // Cap = 3: b2 (size 2) fits; b1 (size 2) exceeds cap -> both b1 AND older single item must be evicted!
    rec.saveHistory(mk("gw_s0_000000", 500, {}), 10);
    rec.saveHistory(mk("gw_a1_000001", 1000, { batch_id: b1, batch_index: 1, batch_size: 2 }), 10);
    rec.saveHistory(mk("gw_a2_000002", 2000, { batch_id: b1, batch_index: 2, batch_size: 2 }), 10);
    rec.saveHistory(mk("gw_b1_000003", 3000, { batch_id: b2, batch_index: 1, batch_size: 2 }), 10);
    rec.saveHistory(mk("gw_b2_000004", 4000, { batch_id: b2, batch_index: 2, batch_size: 2 }), 3);
    const items = rec.history(3);
    assert.deepEqual(items.map(x => x.task_id).sort(), ["gw_b1_000003", "gw_b2_000004"]);
    assert.equal(fs.readdirSync(rec.historyDir).length, 2);
    // null task_id (serialized optional parameter) falls through to directory-level discovery for batch_id
    assert.equal(hasCandidateDiskTask(sessionsFile, { task_id: null, batch_id: b2 }), true);
    assert.equal(hasCandidateDiskTask(sessionsFile, { task_id: "gw_b1_000003" }), true);
    assert.equal(hasCandidateDiskTask(sessionsFile, { task_id: "gw_missing_999999" }), false);
  });
});
