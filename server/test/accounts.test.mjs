import test from "node:test";
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { once } from "node:events";
import { createInterface } from "node:readline";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { validateSafeFilePath, validateSafeScreenshotPath } from "../context-packer.mjs";
import { validateSafeAssetDir } from "../asset-extractor.mjs";
import { accountCatalog } from "../accounts.mjs";

async function start(t, config = "work:49762,study:49763") {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), "collab-accounts-"));
  const sessions = path.join(home, "sessions.json");
  const root = path.join(home, ".gemini", "collab-accounts");
  fs.writeFileSync(sessions, JSON.stringify({ same: { conversation_url: "https://gemini.google.com/app/main" } }));
  const proc = spawn(process.execPath, [fileURLToPath(new URL("../index.mjs", import.meta.url))], {
    windowsHide: true, stdio: ["pipe", "pipe", "inherit"],
    env: { ...process.env, HOME: home, USERPROFILE: home, GEMINI_ACCOUNTS: config,
      GEMINI_BROWSER_PORT: "49761", GEMINI_BROWSER: "edge", GEMINI_EDGE_SESSIONS_FILE: sessions,
      GEMINI_BROWSER_PROFILE: path.join(home, "default"), GEMINI_METRICS_FILE: path.join(home, "metrics.json") },
  });
  const pending = new Map(), progress = [];
  t.after(async () => {
    const closed = once(proc, "exit");
    proc.stdin.end();
    const timer = setTimeout(() => proc.kill(), 12000);
    if (proc.exitCode === null && !proc.signalCode) await closed;
    clearTimeout(timer);
    fs.rmSync(home, { recursive: true, force: true, maxRetries: 5 });
    assert.equal(proc.exitCode, 0);
  });
  createInterface({ input: proc.stdout }).on("line", line => {
    const m = JSON.parse(line);
    if (m.method === "notifications/progress") progress.push(m.params);
    else pending.get(m.id)?.(m);
  });
  let seq = 0;
  function request(method, params) {
    const id = ++seq;
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error("timeout " + method)), 30000);
      pending.set(id, m => {
        clearTimeout(timer);
        pending.delete(id);
        if (m.error) reject(new Error(m.error.message));
        else resolve(m.result);
      });
      proc.stdin.write(JSON.stringify({ jsonrpc: "2.0", id, method, params }) + "\n");
    });
  }
  await request("initialize", { protocolVersion: "2025-11-25", capabilities: {}, clientInfo: { name: "accounts", version: "1" } });
  proc.stdin.write('{"jsonrpc":"2.0","method":"notifications/initialized"}\n');
  async function call(tool, args = {}, progressToken) {
    const res = await request("tools/call", { name: "gemini_web_" + tool, arguments: args, _meta: { progressToken } });
    const result = JSON.parse(res.content[0].text);
    assert.equal(!!res.isError, result.ok === false);
    return result;
  }
  return { root, sessions, progress, call, request };
}

test("account discovery and explicit routing isolate sessions, task IDs, cancellation and progress", async t => {
  const { root, call, request, progress, sessions } = await start(t);
  const { tools } = await request("tools/list", {});
  assert.equal(tools.length, 18);
  const ids = ["default", "work", "study"];
  for (const tool of tools.filter(x => x.name !== "gemini_web_accounts")) {
    assert.deepEqual(tool.inputSchema.properties.account.enum, ids, tool.name);
  }
  const catalog = await call("accounts");
  assert.deepEqual(catalog.accounts.map(a => a.account), ids);
  assert.ok(!fs.existsSync(root));
  for (const account of [null, "", "Work", "../work", "unknown", 3, "constructor"]) {
    assert.equal((await call("task_start", { account, prompt: "never send", auto_launch: false })).error, "UNKNOWN_ACCOUNT");
  }
  assert.ok(!fs.existsSync(root));
  const other = path.join(root, "work", "edge");
  fs.mkdirSync(other, { recursive: true });
  fs.writeFileSync(path.join(other, "sessions.json"), JSON.stringify({ same: {}, second: {} }));
  const states = await Promise.all(ids.map(account => call("status", { account })));
  assert.deepEqual(states.map(a => a.account), ids);
  assert.deepEqual(states.map(a => a.saved_sessions), [1, 2, 0]);
  assert.deepEqual(states.map(a => a.cdp_endpoint), ids.map((_, i) => "http://127.0.0.1:" + (49761 + i)));
  assert.equal(states[1].profile_dir, path.join(other, "profile"));
  assert.equal(new Set(states.map(a => a.profile_dir)).size, 3);
  const implicit = await call("status");
  assert.equal(implicit.profile_dir, states[0].profile_dir);
  assert.equal(implicit.account, undefined);
  const jobs = await Promise.all(ids.map(account => call("task_start",
    { account, prompt: "private-" + account, auto_launch: false, wait_seconds: 2 }, "token-" + account)));
  for (const [i, job] of jobs.entries()) {
    const account = ids[i], other = ids[(i + 1) % 3];
    assert.ok(job.task_id, JSON.stringify(job));
    assert.equal(job.account, account);
    assert.ok(progress.some(p => p.progressToken === "token-" + account));
    assert.equal((await call("task_status", { account, task_id: job.task_id })).task_id, job.task_id);
    assert.equal((await call("task_cancel", { account: other, task_id: job.task_id })).error, "TASK_NOT_FOUND");
    assert.deepEqual((await call("task_status", { account })).tasks.map(x => x.task_id), [job.task_id]);
  }
  assert.doesNotMatch(JSON.stringify(progress), /private-/);
  assert.equal((await call("batch_start", { account: "work", tasks: [
    { id: "a", prompt: "test", account: "study" }, { id: "b", prompt: "test" },
  ] })).error, "INVALID_BATCH");
  assert.equal((await call("delegate", { account: "work", plan_only: true, prompt: "Review this design" })).ok, true);
  assert.equal((await call("research", { account: "study", action: "confirm" })).error, "INVALID_RESEARCH_REQUEST");
  const probe = await call("accounts", { probe: true });
  assert.deepEqual(probe.accounts.map(a => a.ready), [false, false, false]);
  assert.deepEqual(probe.accounts.map(a => [a.running_tasks, a.queued_tasks]), [[0, 0], [0, 0], [0, 0]]);
  assert.equal((await call("launch", { account: "work", browser: "chrome" })).error, "BROWSER_BRAND_MISMATCH");
  assert.match(states[1].next_step, /work/);
  assert.doesNotMatch(JSON.stringify(probe), /private-|session_key|conversation_url|profile_dir/);
  assert.deepEqual(Object.keys(JSON.parse(fs.readFileSync(sessions))), ["same"]);
});

test("aliases have unique local ports, fixed brands and bounded names", () => {
  const parse = config => accountCatalog(9333, "edge", config);
  assert.deepEqual(parse("office:9444:chrome").accounts[1], { account: "office", browser: "chrome", port: 9444 });
  for (const bad of ["default:9444", "work:9444,work:9445", "a:9444,b:9444", "x:9333", "x:65536",
    "x:1023", "../escape:9444", "x:9444:firefox", "aux:9444", "a:9444,", "work:9444,secret",
    Array.from({ length: 8 }, (_, i) => "name" + i + ":" + (9450 + i)).join(",")]) {
    const catalog = parse(bad);
    assert.equal(catalog.error, "INVALID_ACCOUNT_CONFIG");
    assert.deepEqual(catalog.accounts.map(a => a.account), ["default"]);
    assert.ok(!JSON.stringify(catalog).includes("secret"));
  }
});

test("interruption rejects the in-flight IPC call and never replays on default", async t => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "collab-interrupt-"));
  const previous = { HOME: process.env.HOME, USERPROFILE: process.env.USERPROFILE };
  process.env.HOME = process.env.USERPROFILE = dir;
  t.after(() => {
    for (const [k, v] of Object.entries(previous)) {
      if (v === undefined) delete process.env[k]; else process.env[k] = v;
    }
    fs.rmSync(dir, { recursive: true, force: true, maxRetries: 5 });
  });
  const { AccountRouter: Router } = await import("../accounts.mjs?temporary-home");
  const router = new Router(accountCatalog(9333, "edge", "work:49762"), () => assert.fail("no fallback"));
  const pending = router.call("gemini_web_metrics", { account: "work" });
  await router.close();
  assert.equal((await pending).error, "ACCOUNT_WORKER_INTERRUPTED");
  assert.equal((await router.call("gemini_web_metrics", {})).error, "ACCOUNT_WORKER_INTERRUPTED");
});

test("duplicate endpoints disable extra accounts without breaking legacy defaults", async t => {
  const { call, root } = await start(t, "work:49761");
  assert.equal((await call("accounts")).error, "INVALID_ACCOUNT_CONFIG");
  assert.equal((await call("metrics", { account: "work" })).error, "INVALID_ACCOUNT_CONFIG");
  assert.equal((await call("metrics")).ok, true);
  assert.ok(!fs.existsSync(root));
});

test("built-in accounts need no setup, linked storage and file export into account data are refused", async t => {
  const { call, root } = await start(t, "");
  const result = await call("accounts");
  assert.deepEqual(result.accounts.map(x => x.account), ["default", "account2", "account3", "account4"]);
  fs.mkdirSync(root, { recursive: true });
  const file = path.join(root, "data.txt");
  fs.writeFileSync(file, "untouchable");
  assert.equal(validateSafeFilePath(file).safe, false);
  assert.throws(() => validateSafeScreenshotPath(path.join(root, "demo.png")));
  assert.throws(() => validateSafeAssetDir(root));
  assert.equal((await call("quota", { output_html: path.join(root, "dash.html") })).error, "INVALID_QUOTA_HTML_PATH");
  fs.symlinkSync(path.dirname(root), path.join(root, "account2"), "junction");
  assert.equal((await call("metrics", { account: "account2" })).error, "UNSAFE_ACCOUNT_STORAGE");
});
