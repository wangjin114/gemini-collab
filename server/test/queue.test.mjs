import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import os from "node:os";
import { randomUUID } from "node:crypto";
import { TaskQueue } from "../task-queue.mjs";

process.env.GEMINI_MAX_TABS = "2";
process.env.GEMINI_BROWSER_PORT = "0";
const dir = fs.mkdtempSync(path.join(os.tmpdir(), "collab-queue-"));
test.after(() => fs.rmSync(dir, { recursive: true, force: true }));
process.env.USERPROFILE = process.env.HOME = dir;
process.env.GEMINI_EDGE_SESSIONS_FILE = path.join(dir, "sessions.json");
const api = await import("../index.mjs");
const store = await import("../session-store.mjs");
const tick = () => new Promise((resolve) => setImmediate(resolve));

function gate() {
  let release;
  const ready = new Promise((resolve) => { release = resolve; });
  return { ready, release };
}

test("independent servers cannot simultaneously start the same unbound session", async () => {
  const client = await import("../index.mjs?other");
  const hold = gate();
  const ready = gate();
  const pending = api.withSession("new-key", () => { ready.release(); return hold.ready; });
  try {
    await ready.ready;
    await assert.rejects(client.withSession("new-key", () => "ran"), /SESSION_BUSY/);
    assert.equal(await client.withSession("independent", () => "ok"), "ok");
  } finally {
    hold.release();
    await pending;
  }
  assert.equal(await client.withSession("new-key", () => "ok"), "ok");
});

test("a synchronous deadline hands off the original turn without running another worker", async () => {
  const hold = gate();
  const details = {
    completion_method: "verified_actions", requested_thinking: "auto", selected_thinking: null,
    review: { summary: "clean", findings: [] },
    ui_mode: "task", thinking_level: "task", input_method: "bulk",
    timing: { queue_ms: 0, first_text_ms: 100, total_ms: 1800200 },
    context_packing: { included_files: ["sample.txt"], skipped_files: [], secrets_redacted: 1,
      git_diff: { truncated: true } },
    attachments_summary: { uploaded: ["notes.txt"], rejected: [] },
    session_warning: "SESSION_WRITE_FAILED", fallback_reason: "model unavailable",
  };
  let sends = 0;
  const result = await api.handleAsk({ prompt: "offline" }, async ({ handoff }) => {
    sends++;
    handoff({ wait_reason: "generating", waiting_ms: 1800100, is_generating: true, timeout_reached: true, response_chars: 3 });
    await hold.ready;
    return { ok: true, response: "done", response_chars: 4, ...details };
  });
  assert.equal(result.status, "running");
  assert.equal(result.queued_ms, 0);
  assert.equal(result.wait_reason, "generating");
  assert.equal(result.response_chars, 3);
  hold.release();
  const done = await api.handleTaskStatus({ task_id: result.task_id, wait_seconds: 1 });
  assert.equal(done.status, "completed");
  assert.equal(done.is_generating, false);
  assert.equal(done.wait_reason, null);
  assert.equal(done.response, "done");
  for (const [key, value] of Object.entries(details)) assert.deepEqual(done[key], value, key);
  const summary = store.listTaskSummaries().find(t => t.task_id === result.task_id);
  assert.equal(summary.attachments_summary, undefined);
  assert.equal(summary.context_packing, undefined);
  assert.equal(summary.review, undefined);
  assert.equal(sends, 1);
});

test("cold-start failures survive polling without disclosing diagnostic data in lists", async () => {
  const opts = { prompt: "offline", auto_launch: false, wait_seconds: 3 };
  const task = await api.handleTaskStart(opts);
  assert.equal(task.error, "EDGE_NOT_RUNNING");
  assert.equal(task.phase, "failed");
  assert.equal(task.failure?.stage, "browser_probe");
  assert.equal(task.failure.submission, "not_attempted");
  assert.ok(task.failure.stage_ms >= 0 && task.failure.elapsed_ms >= task.failure.stage_ms);
  const polled = await api.handleTaskStatus({ task_id: task.task_id });
  assert.deepEqual(polled.failure, task.failure);
  assert.equal(store.listTaskSummaries().find(t => t.task_id === task.task_id).failure, undefined);
  const sync = await api.handleAsk({ ...opts, mode: "sync" });
  assert.equal(sync.failure.stage, task.failure.stage);
});

test("diagnostics isolate timeouts, uncertain sends and lost connections without replay", async () => {
  for (const [stage, submission, cause] of [
    ["model_selection", "not_attempted", "timeout"],
    ["submitting", "uncertain", "timeout"],
    ["waiting", "action_completed", "disconnected"],
    ["reconnecting", "action_completed", "disconnected"],
  ]) {
    let runs = 0;
    const result = await api.runGeminiRequest({ prompt: "offline" }, async ({ markStage }) => {
      runs++;
      if (submission === "action_completed") markStage("waiting");
      markStage(stage);
      const message = cause === "timeout" ? "locator.click: Timeout 2500ms exceeded" : "Connection closed";
      throw new Error(message + " at https://example.invalid/private?token=DO_NOT_COPY");
    });
    assert.equal(runs, 1);
    assert.equal(result.error, "TASK_EXCEPTION");
    assert.equal(result.failure.stage, stage);
    assert.equal(result.failure.submission, submission);
    assert.equal(result.failure.cause, cause);
    assert.doesNotMatch(JSON.stringify(result), /private|DO_NOT_COPY|example\.invalid/);
  }
});

test("async attachment rejection gives the caller the reason without contacting Gemini", async () => {
  const result = await api.handleTaskStart({ prompt: "offline", attachments: [path.join(dir, ".env")] });
  assert.equal(result.error, "ATTACHMENTS_REJECTED");
  assert.equal(result.rejected_attachments?.length, 1);
  const polled = await api.handleTaskStatus({ task_id: result.task_id });
  assert.deepEqual(polled.rejected_attachments, result.rejected_attachments);
  assert.equal(store.listTaskSummaries().find(t => t.task_id === result.task_id).rejected_attachments, undefined);
});

test("new context options are checked before queueing or launching a browser", async () => {
  for (const options of [{ context_mode: "bad" }, { context_mode: "incremental" },
    { context_budget_chars: 0 }, { custom_template: "   " }, { custom_template: "x".repeat(4001) }]) {
    for (const mode of ["sync", "task"]) {
      await assert.rejects(api.handleAsk({ prompt: "offline", mode, ...options }), /INVALID_CONTEXT_OPTIONS/);
    }
  }
});

test("all tab users share the same concurrency cap, and failure releases a slot", async () => {
  const hold = gate();
  const order = [];
  const jobs = ["a", "b", "c"].map((key) => api.withSession(key, async () => {
    order.push(key);
    await hold.ready;
    if (key === "a") throw new Error("simulated failure");
  }));
  const done = Promise.allSettled(jobs);
  await tick();
  try { assert.deepEqual(order, ["a", "b"]); }
  finally { hold.release(); await done; }
  assert.deepEqual(order, ["a", "b", "c"]);
});

test("high priority can pass independent work, never its own predecessor", async () => {
  const hold = gate();
  const order = [];
  const jobs = ["a", "b"].map((key) => api.withSession(key, () => hold.ready));
  for (const [key, priority, label] of [["x","low","first"], ["x","high","second"], ["y","high","other"]]) {
    jobs.push(api.withSession(key, () => order.push(label), { priority }));
  }
  hold.release();
  await Promise.all(jobs);
  assert.deepEqual(order, ["other", "first", "second"]);
});

test("a waiting task can be cancelled immediately without touching the browser", async () => {
  const key = randomUUID();
  const hold = gate();
  const running = api.withSession(key, () => hold.ready);
  try {
    const task = await api.handleTaskStart({
      session_key: key, prompt: "offline", wait_seconds: 0, auto_launch: false,
    });
    assert.equal(task.status, "queued");
    assert.equal(task.queue_position, 1);
    const summary = await api.handleTaskStatus();
    assert.equal(summary.running_count, 0);
    assert.equal(summary.queued_count, 1);
    const poll = api.handleTaskStatus({ task_id: task.task_id, wait_seconds: 2 });
    const cancelled = await api.handleTaskCancel(task);
    assert.equal(cancelled.status, "cancelled");
    assert.equal((await poll).status, "cancelled");
    assert.equal(store.getTask(task.task_id).started_at, null);
    assert.equal((await api.handleTaskStatus()).queued_count, 0);
  } finally { hold.release(); await running; }
});

test("aliases of the same chat serialize without blocking an unrelated chat", async () => {
  const hold = gate();
  const order = [];
  const chat = "https://gemini.google.com/app/abc";
  const jobs = [
    api.withSession("k1", () => hold.ready, { target: chat }),
    api.withSession("k2", () => order.push(2), { target: chat + "?hl=en" }),
    api.withSession("k3", () => order.push(1)),
  ];
  await tick();
  try { assert.deepEqual(order, [1]); }
  finally { hold.release(); await Promise.all(jobs); }
  assert.deepEqual(order, [1, 2]);
});

test("queue expiry and overflow do not run work and leave slots usable", async () => {
  const hold = gate();
  const q = new TaskQueue(1, 1);
  const active = q.run(() => hold.ready);
  const expired = q.run(() => assert.fail("expired task ran"), { timeoutMs: 20 });
  await assert.rejects(q.run(() => assert.fail("overflow ran")), /QUEUE_FULL/);
  await assert.rejects(expired, /QUEUE_TIMEOUT/);
  assert.equal(q.stats.waiting, 0);
  hold.release();
  await active;
  assert.equal(await q.run(() => 42), 42);
  assert.equal(q.stats.active_slots, 0);
});

test("client disconnect never dispatches a pending send", async () => {
  const q = new TaskQueue(1);
  const hold = gate();
  const running = q.run(() => hold.ready);
  let sent = false;
  q.run(() => { sent = true; });
  q.stop();
  hold.release();
  await running;
  await assert.rejects(q.run(() => { sent = true; }), /SERVER_INTERRUPTED/);
  assert.equal(sent, false);
});

test("older low-priority work eventually passes newer urgent work", async (t) => {
  let now = 0;
  t.mock.method(Date, "now", () => now);
  const q = new TaskQueue(1);
  const hold = gate();
  const order = [];
  const first = q.run(() => hold.ready);
  const old = q.run(() => order.push("old"), { priority: "low" });
  now += 90000;
  const recent = q.run(() => order.push("new"), { priority: "high" });
  hold.release();
  await Promise.all([first, old, recent]);
  assert.deepEqual(order, ["old", "new"]);
});

test("sync asks expire without dispatch and prioritize independent requests", async () => {
  const hold = gate(), order = [];
  const blockers = [1, 2].map(() => api.withSession(null, () => hold.ready));
  const ask = (prompt, priority, queue_timeout_seconds = 0) =>
    api.handleAsk({ prompt, mode: "sync", priority, queue_timeout_seconds }, args =>
      api.runGeminiRequest(args, async () => { order.push(prompt); return { ok: true }; }));
  const jobs = [ask("expire", "normal", 1), ask("low", "low"), ask("high", "high")];
  await new Promise(resolve => setTimeout(resolve, 1100));
  hold.release();
  const [expired] = await Promise.all([...jobs, ...blockers]);
  assert.equal(expired.error, "QUEUE_TIMEOUT");
  assert.equal(expired.failure.submission, "not_attempted");
  assert.deepEqual(order, ["high", "low"]);
});

test("sync asks reject invalid queue options before preparing any work", async () => {
  for (const options of [{ priority: "urgent" }, { queue_timeout_seconds: -1 },
    { queue_timeout_seconds: 0.5 }, { queue_timeout_seconds: 3601 }]) {
    const result = await api.handleAsk({ prompt: "test", mode: "sync", ...options }, () => ({ ok: true }));
    assert.equal(result.error, "INVALID_QUEUE_OPTIONS");
  }
});

test("invalid queue options are rejected before creating any task", async () => {
  const before = store.listTaskSummaries().length;
  for (const options of [
    { priority: "urgent" },
    { queue_timeout_seconds: -1 },
    { queue_timeout_seconds: 3601 },
    { prompt: "   " },
    { timeout_seconds: -2 },
  ]) {
    const result = await api.handleTaskStart({ prompt: "invalid", ...options, auto_launch: false });
    assert.equal(result.ok, false);
  }
  assert.equal((await api.handleAsk({ prompt: "invalid", mode: "unknown" })).error, "INVALID_CALL_MODE");
  assert.equal(store.listTaskSummaries().length, before);
});

test("handleAsk defaults to non-blocking task mode when mode is omitted", async () => {
  const key = randomUUID();
  const hold = gate();
  const blocker = api.withSession(key, () => hold.ready);
  try {
    const started = await api.handleAsk({
      session_key: key,
      prompt: "default task mode check",
      wait_seconds: 0,
      auto_launch: false,
    });
    assert.equal(started.ok, true);
    assert.equal(started.status, "queued");
    assert.match(started.task_id, /^gw_/);
    const cancelled = await api.handleTaskCancel({ task_id: started.task_id });
    assert.equal(cancelled.status, "cancelled");
  } finally {
    hold.release();
    await blocker;
  }
});

test("queue wait is separate from generation timeout and terminal timings freeze", async () => {
  const hold = gate();
  const running = api.withSession("expiry", () => hold.ready);
  try {
    const task = await api.handleTaskStart({
      session_key: "expiry", prompt: "offline", wait_seconds: 0, auto_launch: false,
      priority: "high", queue_timeout_seconds: 1,
    });
    assert.equal(task.status, "queued");
    const done = await api.handleTaskStatus({ task_id: task.task_id, wait_seconds: 3 });
    assert.equal(done.status, "failed");
    assert.equal(done.error, "QUEUE_TIMEOUT");
    assert.equal(done.started_at, null);
    assert.equal(done.queued_ms, done.elapsed_ms);
    assert.equal(done.priority, "high");
    assert.equal((await api.handleTaskStatus(task)).elapsed_ms, done.elapsed_ms);
    assert.deepEqual(fs.readdirSync(process.env.GEMINI_EDGE_SESSIONS_FILE + ".tasks"), []);
  } finally { hold.release(); await running; }
});

test("stress: mixed sessions respect FIFO and the slot cap across worker exceptions", async () => {
  const q = new TaskQueue(3);
  const active = new Set();
  const last = new Map();
  let peak = 0;
  const jobs = Array.from({ length: 90 }, (_, i) => q.run(async () => {
    const id = i % 7;
    assert.ok(!active.has(id));
    assert.ok((last.get(id) ?? -1) < i);
    last.set(id, i);
    active.add(id);
    peak = Math.max(peak, active.size);
    await tick();
    active.delete(id);
    if (i % 10 === 0) throw new Error("simulated");
  }, { keys: () => [i % 7], priority: ["normal", "high", "low"][i % 3] }));
  const results = await Promise.allSettled(jobs);
  const errors = results.filter((r) => r.status === "rejected");
  assert.equal(errors.length, 9);
  assert.ok(errors.every((r) => r.reason.message === "simulated"));
  assert.equal(peak, 3);
  assert.equal(q.stats.active_slots + q.stats.waiting, 0);
});
