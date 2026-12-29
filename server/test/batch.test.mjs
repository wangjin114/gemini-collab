import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

const dir = fs.mkdtempSync(path.join(os.tmpdir(), "collab-batch-"));
test.after(() => fs.rmSync(dir, { recursive: true, force: true, maxRetries: 5 }));
process.env.USERPROFILE = process.env.HOME = dir;
process.env.GEMINI_EDGE_SESSIONS_FILE = path.join(dir, "sessions.json");
process.env.GEMINI_BROWSER_PORT = "0";
process.env.GEMINI_MAX_TABS = "2";
const { handleBatchStart, handleTaskStatus, handleTaskCancel, withSession } = await import("../index.mjs");
const store = await import("../session-store.mjs");
const task = (id, depends_on = [], extra = {}) => ({ id, prompt: "prompt-" + id, depends_on, ...extra });
const success = response => ({ ok: true, response, response_chars: response.length });
const poll = batch => handleTaskStatus({ batch_id: batch.batch_id, wait_seconds: 2 });
const tick = () => new Promise(resolve => setImmediate(resolve));
function gate() {
  let release;
  const ready = new Promise(resolve => { release = resolve; });
  return { ready, release };
}

test("preflight rejects every invalid batch before creating or dispatching any task", async () => {
  const before = store.listTaskSummaries().length;
  let calls = 0;
  for (const tasks of [
    [], [task("a")], Array.from({ length: 11 }, (_, i) => task("t" + i)),
    [task("a"), task("a")], [task("a"), task("b", ["b"])], [task("a", ["b"]), task("b", ["a"])],
    [task("a"), task("b", ["missing"])], [task("a"), task("b", ["a", "a"])],
    ...[{ prompt: "   " }, { session_key: "project:" + "a".repeat(64) },
      { conversation_url: "https://example.invalid/private" }, { result_check: "verified_review" },
      { context_files: [1] }, { model: "wrong" }, { priority: "other" }, { wait_seconds: 5 },
      { storageKey: "private" }, { git_diff: { cwd: ".", command: "other" } }].map(
      extra => [task("a"), task("b", [], extra)]),
  ]) {
    const r = await handleBatchStart({ tasks }, async () => { calls++; return success("oops"); });
    assert.equal(r.ok, false);
    assert.doesNotMatch(JSON.stringify(r), /prompt-|private/);
  }
  assert.equal(calls, 0);
  assert.equal(store.listTaskSummaries().length, before);
});

test("blocked work uses no slot, joins all parents and never injects their replies", async () => {
  const hold = gate(), started = [];
  const tasks = [task("a"), task("b", ["a"]), task("c"), task("d", ["b", "c"])];
  const batch = await handleBatchStart({ tasks }, async ({ prompt }) => {
    started.push(prompt);
    if (prompt === "prompt-a") await hold.ready;
    return success("reply-secret");
  });
  try {
    await tick();
    assert.deepEqual(started, ["prompt-a", "prompt-c"]);
    assert.equal(batch.tasks[1].phase, "waiting_dependencies");
    assert.equal((await handleTaskStatus()).queue.active_slots, 1);
    assert.doesNotMatch(JSON.stringify(batch), /prompt-|reply-secret/);
    // Inspect the committed records by ID. Directory listings can include
    // transient files created during an atomic replacement on Windows.
    const marker = t => path.join(dir, "sessions.json.tasks", t.task_id + ".json");
    assert.equal(fs.existsSync(marker(batch.tasks[2])), false);
    for (const index of [0, 1, 3]) {
      const current = batch.tasks[index];
      const raw = fs.readFileSync(marker(current), "utf8");
      const saved = JSON.parse(raw);
      assert.equal(saved.task_id, current.task_id);
      assert.equal(saved.phase, index === 0 ? "preparing" : "waiting_dependencies");
      assert.equal(saved.batch_id, batch.batch_id);
      assert.equal(saved.batch_index, index + 1);
      assert.equal(saved.batch_size, tasks.length);
      assert.doesNotMatch(raw, /prompt-|reply-secret|item_id|depends_on/);
    }
  } finally { hold.release(); }
  const done = await poll(batch);
  assert.equal(done.status, "completed");
  assert.deepEqual(started, ["prompt-a", "prompt-c", "prompt-b", "prompt-d"]);
  assert.deepEqual(done.tasks.map(t => t.id), ["a", "b", "c", "d"]);
  assert.equal(done.counts.completed, 4);
  assert.doesNotMatch(JSON.stringify(done), /reply-secret/);
  assert.equal((await handleTaskStatus({ task_id: done.tasks[3].task_id })).response, "reply-secret");
});

test("failed checks preserve replies, skip descendants and leave siblings runnable", async () => {
  const tasks = [task("a", [], { result_check: "json_object" }), task("b", ["a"]),
    task("c", ["b"]), task("d", [], { result_check: "json_object" })];
  const visited = [];
  const batch = await handleBatchStart({ tasks, wait_seconds: 2 }, async ({ prompt }) => {
    visited.push(prompt);
    return success(prompt === "prompt-a" ? "[]" : '{"answer":42}');
  });
  assert.deepEqual(visited, ["prompt-a", "prompt-d"]);
  assert.equal(batch.status, "failed");
  assert.deepEqual(batch.tasks.map(t => t.status), ["failed", "skipped", "skipped", "completed"]);
  assert.equal(batch.tasks[0].error, "RESULT_CHECK_FAILED");
  assert.equal(batch.tasks[1].error, "DEPENDENCY_FAILED");
  assert.equal(batch.tasks[1].started_at, null);
  const original = await handleTaskStatus({ task_id: batch.tasks[0].task_id });
  assert.equal(original.response, "[]");
  assert.equal(original.result_check, "json_object");
});

test("verified_review requires parsed findings with verified locations", async () => {
  const extra = { preset: "review_structured", result_check: "verified_review" };
  const tasks = [task("a", [], extra), task("b", [], extra), task("c", [], extra)];
  const result = await handleBatchStart({ tasks, wait_seconds: 2 }, async ({ prompt }) => ({
    ...success("review"), review: prompt.endsWith("a") ? undefined :
      { findings: [{ location_verified: prompt.endsWith("c") }] },
  }));
  assert.deepEqual(result.tasks.map(t => t.status), ["failed", "failed", "completed"]);
});

test("batch cancellation covers active, ready and dependency-waiting items without new sends", async () => {
  const hold = gate(), visited = [];
  const batch = await handleBatchStart({ tasks: [task("a"), task("b"), task("c"), task("d", ["a"])] },
    async ({ prompt }) => { visited.push(prompt); await hold.ready; return success("late"); });
  await tick();
  const cancel = handleTaskCancel({ batch_id: batch.batch_id });
  hold.release();
  await cancel;
  const final = await poll(batch);
  assert.equal(final.status, "cancelled");
  assert.equal(final.counts.cancelled, 4);
  assert.deepEqual(visited, ["prompt-a", "prompt-b"]);
  assert.equal((await handleTaskStatus()).queued_count, 0);
});

test("cancellation wins over a late invalid reply and releases the session", async () => {
  const started = gate(), hold = gate(), visits = [];
  const key = "cancel-late";
  const batch = await handleBatchStart({ tasks: [
    task("parent", [], { result_check: "json_object", session_key: key }),
    task("child", ["parent"], { session_key: key }),
  ] }, async ({ prompt }) => {
    visits.push(prompt);
    started.release();
    await hold.ready;
    return success("invalid");
  });
  await started.ready;
  const id = { task_id: batch.tasks[0].task_id };
  const cancel = handleTaskCancel(id);
  hold.release();
  await cancel;
  const done = await poll(batch);
  assert.deepEqual(done.tasks.map(t => t.status), ["cancelled", "skipped"]);
  const parent = await handleTaskStatus(id);
  assert.equal(parent.error, "CANCELLED");
  assert.doesNotMatch(parent.message, /retained|invalid/i);
  assert.equal((await handleTaskCancel(id)).status, "cancelled");
  assert.deepEqual(visits, ["prompt-parent"]);
  assert.equal(await withSession(key, () => "available"), "available");
});

test("whole batch admission respects queue capacity before any member can run", async () => {
  const hold = gate();
  const jobs = Array.from({ length: 101 }, () => withSession(null, () => hold.ready));
  try {
    const r = await handleBatchStart({ tasks: [task("a"), task("b")] });
    assert.equal(r.error, "QUEUE_FULL");
    assert.equal((await handleTaskStatus()).queue.waiting, 99);
  } finally { hold.release(); await Promise.all(jobs); }
});

test("session warnings stop a dependent turn even when the parent returned an answer", async () => {
  const tasks = [task("a", [], { session_key: "shared" }), task("b", ["a"], { session_key: "shared" })];
  let runs = 0;
  const batch = await handleBatchStart({ tasks, wait_seconds: 2 }, async () => {
    runs++;
    return { ...success("saved answer"), session_warning: "SESSION_CHANGED" };
  });
  assert.equal(runs, 1);
  assert.equal(batch.tasks[0].session_warning, "SESSION_CHANGED");
  assert.equal(batch.tasks[1].status, "skipped");
  assert.equal((await handleTaskStatus({ task_id: batch.tasks[1].task_id })).failure.submission, "not_attempted");
});

test("a waiting dependency can expire or be cancelled independently", async () => {
  const hold = gate(), visited = [];
  const tasks = [task("a"), task("b", ["a"], { queue_timeout_seconds: 1 }),
    task("c", ["a"]), task("d", ["c"])];
  const batch = await handleBatchStart({ tasks }, async ({ prompt }) => {
    visited.push(prompt);
    await hold.ready;
    return success("finished");
  });
  try {
    const cancelled = await handleTaskCancel({ task_id: batch.tasks[2].task_id });
    assert.equal(cancelled.status, "cancelled");
    const expired = await handleTaskStatus({ task_id: batch.tasks[1].task_id, wait_seconds: 3 });
    assert.equal(expired.error, "QUEUE_TIMEOUT");
    assert.equal(expired.started_at, null);
  } finally { hold.release(); }
  const final = await poll(batch);
  assert.deepEqual(final.tasks.map(t => t.status), ["completed", "failed", "cancelled", "skipped"]);
  assert.deepEqual(visited, ["prompt-a"]);
});

test("partial recovery marker creation never starts a worker or strands a marker", async t => {
  const before = store.listTaskSummaries();
  const original = fs.writeFileSync;
  let writes = 0, runs = 0;
  t.mock.method(fs, "writeFileSync", (file, ...rest) => {
    if (String(file).includes("sessions.json.tasks") && ++writes === 2) throw new Error("private");
    return original(file, ...rest);
  });
  const result = await handleBatchStart({ tasks: [task("a"), task("b")] }, async () => { runs++; });
  assert.equal(result.error, "TASK_RECOVERY_WRITE_FAILED");
  assert.equal(runs, 0);
  assert.deepEqual(fs.readdirSync(dir + "/sessions.json.tasks"), []);
  assert.equal(store.queueSummary().queued_count, 0);
  assert.deepEqual(store.listTaskSummaries().map(t => t.task_id), before.map(t => t.task_id));
});

test("an expired parent skips its branch, and a late cancel cannot replace a committed reply", async () => {
  const hold = gate(), visits = [];
  const blockers = [1, 2].map(() => withSession(null, () => hold.ready));
  const tasks = [
    task("parent", [], { priority: "low", queue_timeout_seconds: 1 }),
    task("child", ["parent"]), task("grandchild", ["child"]),
    task("independent", [], { priority: "high" }),
  ];
  const batch = await handleBatchStart({ tasks }, async ({ prompt }) => {
    visits.push(prompt);
    return success("confirmed");
  });
  try {
    const blocked = await handleTaskStatus({ task_id: batch.tasks[2].task_id, wait_seconds: 4 });
    assert.equal(blocked.status, "skipped");
    assert.equal(blocked.failure.submission, "not_attempted");
    assert.deepEqual(visits, []);
  } finally {
    hold.release();
    await Promise.all(blockers);
  }
  const done = await poll(batch);
  assert.equal(done.tasks[0].error, "QUEUE_TIMEOUT");
  assert.deepEqual(done.tasks.map(t => t.status), ["failed", "skipped", "skipped", "completed"]);
  assert.deepEqual(visits, ["prompt-independent"]);
  const id = { task_id: done.tasks[3].task_id };
  assert.equal((await handleTaskCancel(id)).status, "completed");
  assert.equal((await handleTaskStatus(id)).response, "confirmed");
});

test("history retention keeps an active batch whole and evicts finished batches together", async () => {
  const hold = gate();
  const batch = await handleBatchStart({ tasks: [task("a"), task("b")] }, async ({ prompt }) => {
    if (prompt === "prompt-b") await hold.ready;
    return success("ok");
  });
  const churn = () => {
    for (let i = 0; i < 35; i++) {
      const t = store.createTask();
      store.updateTask(t.task_id, { status: "completed" });
    }
  };
  try {
    await tick();
    churn();
    assert.equal((await handleTaskStatus({ batch_id: batch.batch_id })).tasks.length, 2);
  } finally { hold.release(); }
  assert.equal((await poll(batch)).counts.completed, 2);
  await new Promise(resolve => setTimeout(resolve, 10));
  churn();
  assert.equal((await poll(batch)).error, "BATCH_NOT_FOUND");
  for (const t of batch.tasks) assert.equal(store.getTask(t.task_id), null);
});
