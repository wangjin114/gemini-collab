import { openClient } from "../test-support/stdio-client.mjs";
import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { validateSafeFilePath, validateSafeScreenshotPath } from "../context-packer.mjs";
import { validateSafeAssetDir } from "../asset-extractor.mjs";
import { accountCatalog } from "../accounts.mjs";
import { AjvJsonSchemaValidator } from "@modelcontextprotocol/sdk/validation/ajv";
import { randomUUID } from "node:crypto";

async function start(t, config = "work:49762,study:49763", overrides = {}) {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), "collab-accounts-"));
  const sessions = path.join(home, "sessions.json");
  const root = path.join(home, ".gemini", "collab-accounts");
  fs.writeFileSync(sessions, JSON.stringify({ same: { conversation_url: "https://gemini.google.com/app/main" } }));
  const client = await openClient({ ...process.env, HOME: home, USERPROFILE: home, GEMINI_ACCOUNTS: config,
    GEMINI_BROWSER_PORT: "49761", GEMINI_BROWSER: "edge", GEMINI_EDGE_SESSIONS_FILE: sessions,
    GEMINI_BROWSER_PROFILE: path.join(home, "default"), GEMINI_METRICS_FILE: path.join(home, "metrics.json"), ...overrides });
  t.after(async () => {
    try { await client.close(); }
    finally { fs.rmSync(home, { recursive: true, force: true, maxRetries: 5 }); }
  });
  return { root, sessions, ...client };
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

test("task IDs route follow-ups without reading a different account or leaking previews", async t => {
  const { call } = await start(t);
  const job = await call("task_start", { account: "work", prompt: "private-prompt", auto_launch: false, wait_seconds: 0 });
  assert.ok(job.task_id);
  const id = { task_id: job.task_id };
  const result = await call("task_status", { ...id, wait_seconds: 3 });
  assert.equal(result.task_id, job.task_id);
  assert.equal(result.account, "work");
  assert.equal((await call("task_status", { account: "default", ...id })).error, "TASK_NOT_FOUND");
  assert.equal((await call("task_cancel", { account: "study", ...id })).error, "TASK_NOT_FOUND");
  assert.equal((await call("task_cancel", id)).account, "work");
  assert.deepEqual((await call("task_status")).tasks, []);
  const all = await call("task_status", { all_accounts: true });
  assert.deepEqual(all.tasks.map(x => [x.account, x.task_id]), [["work", job.task_id]]);
  assert.doesNotMatch(JSON.stringify(all), /private-prompt|session_key|prompt_preview|conversation_url|"response"/);
  for (const args of [{ all_accounts: "true" }, { all_accounts: true, ...id }, { account: "work", all_accounts: true }]) {
    assert.equal((await call("task_status", args)).ok, false);
  }
  assert.equal((await call("task_cancel", { account: "work" })).ok, false);
  assert.equal((await call("task_status", { task_id: "" })).ok, false);
});

test("strict MCP clients accept explicit account + cancel ID, but never two IDs", async t => {
  const { request } = await start(t);
  const { tools } = await request("tools/list", {});
  const schema = name => tools.find(tool => tool.name === "gemini_web_" + name).inputSchema;
  const validate = new AjvJsonSchemaValidator().getValidator(schema("task_cancel"));
  for (const args of [{ account: "work", task_id: "t" }, { account: "study", batch_id: "b" }, { task_id: "t" }]) {
    assert.equal(validate(args).valid, true);
  }
  assert.equal(validate({ account: "work" }).valid, false);
  assert.equal(validate({ batch_id: "b", task_id: "t" }).valid, false);
  for (const name of ["task_status", "task_cancel", "batch_start"]) {
    assert.equal(schema(name).properties.account.default, undefined);
  }
  assert.deepEqual(schema("batch_start").properties.tasks.items.properties.account.enum, ["default", "work", "study"]);
  assert.equal(schema("task_status").properties.all_accounts.type, "boolean");
});

test("multi-account batch preflights all items, preserves order and supports ID-only batch and task polling", async t => {
  const { call, progress } = await start(t);
  const tasks = ["work", "default", "study"].map((account, i) => ({
    account, id: "item" + i, prompt: "private-" + i, auto_launch: false, session_key: "same",
  }));
  for (const patch of [{ account: "bad" }, { account: undefined }, { depends_on: ["item0"] },
    { prompt: "" }, { project_root: "not-absolute" }, { result_check: "verified_review" }]) {
    assert.equal((await call("batch_start", { tasks: [tasks[0], { ...tasks[1], ...patch }] })).ok, false);
  }
  assert.equal((await call("batch_start", { account: "work", tasks })).ok, false);
  const all = () => call("task_status", { all_accounts: true });
  assert.deepEqual((await all()).tasks, []);
  const batch = await call("batch_start", { tasks }, "across");
  assert.ok(batch.batch_id, JSON.stringify(batch));
  assert.deepEqual(batch.tasks.map(x => [x.id, x.account]), tasks.map(x => [x.id, x.account]));
  assert.ok(progress.length >= 3);
  assert.deepEqual(progress.map(p => p.progress), progress.map((_, i) => i + 1));
  assert.ok(progress.every(p => p.progressToken === "across" && /^(work|default|study) /.test(p.message)));
  assert.doesNotMatch(JSON.stringify(batch), /private-|session_key|prompt_preview|conversation_url|"response"/);
  const done = await call("task_status", { batch_id: batch.batch_id, wait_seconds: 4 });
  assert.equal(done.counts.failed, 3);
  assert.deepEqual(done.tasks.map(x => x.task_id), batch.tasks.map(x => x.task_id));
  for (const item of done.tasks) {
    const reply = await call("task_status", { task_id: item.task_id });
    assert.equal(reply.account, item.account);
    assert.equal(reply.batch_id, batch.batch_id);
    assert.equal(reply.error, "EDGE_NOT_RUNNING");
  }
  assert.equal((await call("task_cancel", { batch_id: batch.batch_id })).tasks.length, 3);
  const scoped = await call("task_status", { batch_id: batch.batch_id, account: "work" });
  assert.equal(scoped.tasks.length, 1);
  const single = await call("batch_start", { account: "study", tasks: tasks.slice(0, 2).map(({ account, ...rest }) => rest) });
  assert.ok(single.batch_id);
  assert.equal((await call("task_status", { batch_id: single.batch_id })).account, "study");
  assert.equal((await all()).tasks.length, 5);
});

test("cold multi-account discovery recovers fragments, rejects duplicate IDs and never replays", async t => {
  const { call, root } = await start(t);
  const now = new Date().toISOString(), batch_id = "gwb_" + randomUUID();
  for (const [i, name] of ["work", "study"].entries()) {
    const dir = path.join(root, name, "edge", "sessions.json.tasks");
    fs.mkdirSync(dir, { recursive: true });
    for (const task_id of ["gw_duplicate_123456", "gw_partial_" + (100000 + i)]) {
      const marker = { task_id, pid: 2147483647, phase: "waiting", created_at: now, updated_at: now, started_at: now,
        ...(task_id.includes("partial") && { batch_id, batch_size: 3, batch_index: i + 1 }) };
      fs.writeFileSync(path.join(dir, task_id + ".json"), JSON.stringify(marker));
    }
  }
  const recovered = await call("task_status", { batch_id });
  assert.equal(recovered.partial, true);
  assert.equal(recovered.ok, false);
  assert.equal(recovered.status, "interrupted");
  assert.deepEqual(recovered.tasks.map(t => t.account), ["work", "study"]);
  for (const name of ["task_status", "task_cancel"]) {
    assert.equal((await call(name, { task_id: "gw_duplicate_123456" })).error, "AMBIGUOUS_TASK_ID");
  }
  assert.equal((await call("task_status", { task_id: "gw_partial_100000" })).account, "work");
  assert.ok((await call("task_status", { all_accounts: true })).tasks.every(t => t.status === "interrupted"));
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

test("a default Edge executable does not override an explicitly named Chrome worker", async t => {
  const { call } = await start(t, "other:49762:chrome,same:49763:edge", { GEMINI_BROWSER_PATH: process.execPath });
  const same = await call("status", { account: "same" });
  assert.equal(same.edge_executable, process.execPath);
  const other = await call("status", { account: "other" });
  assert.equal(other.selected_browser, "chrome");
  assert.notEqual(other.edge_executable, process.execPath);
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
