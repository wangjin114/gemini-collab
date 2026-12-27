import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { chooseRoute, chooseThinking, classifyTaskType, RequestMetrics } from "../performance.mjs";

test("queue failures stay out of startup groups before and after a metrics reload", async t => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "collab-startup-"));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const persistFile = path.join(dir, "metrics.json");
  const m = new RequestMetrics({ persistFile });
  m.record({ ok: false, error: "QUEUE_TIMEOUT", failure: { stage: "queued", submission: "not_attempted" } });
  m.record({ ok: false, error: "QUEUE_FULL", failure: { stage: "queued" } });
  m.record({ ok: true, cold_start: false });
  await m.flush();
  for (const { startup, failed, failures } of [m.snapshot(), new RequestMetrics({ persistFile }).snapshot()]) {
    assert.equal(startup.warm.requests, 1);
    assert.equal(startup.cold.requests, 0);
    assert.equal(failed, 2);
    assert.equal(failures.by_stage.queued, 2);
  }
});

test("auto selects locally only for Neon chat and leaves explicit choices alone", () => {
  const select = (prompt, extra) => chooseThinking({ prompt, model: "neon", uiMode: "chat",
    requested: "auto", ...extra });
  assert.equal(select("翻译成英文：欢迎回来"), "low");
  assert.equal(select("What is JSON?"), "low");
  assert.equal(select("写一个排序函数"), "medium");
  assert.equal(select("Explain this", { context_files: ["file.js"] }), "medium");
  assert.equal(select("证明这个不等式"), "high");
  assert.equal(select("Check this", { preset: "review_structured" }), "high");
  assert.equal(select("Review the architecture", { requested: "low" }), "low");
  assert.equal(select("hi", { uiMode: "task" }), null);
  assert.equal(select("hi", { model: "helium" }), null);
});

test("metrics use nearest ranks, successful samples only and a bounded anonymous window", () => {
  const m = new RequestMetrics();
  assert.equal(m.snapshot().success_rate, null);
  assert.equal(m.snapshot().timing.first_text_ms.p50, null);
  for (let i = 1; i <= 20; i++) m.record({ ok: true, timing: {
    first_text_ms: i, generation_ms: 20, total_ms: i + 30, finalize_ms: 8, queue_ms: 1,
  }, active_model: "Gemini Neon", thinking_level: "task", reconnect_count: i === 1 ? 1 : 0,
  response: "private", context_packing: { mode: "incremental",
    reused_files: ["private"], included_files: ["private", "private"] } });
  m.record({ ok: false, error: "RECONNECT_FAILED", timing: { first_text_ms: 10000 } });
  m.record({ ok: false, error: "CANCELLED" });
  const s = m.snapshot();
  assert.deepEqual(s.timing.first_text_ms, { count: 20, p50: 10, p95: 19 });
  assert.equal(s.timing.overhead_ms.p50, 10);
  assert.equal(s.success_rate, 20 / 21);
  assert.equal(s.reconnect_success_rate, 0.5);
  assert.equal(s.incremental.reuse_rate, 1 / 3);
  assert.equal(s.models.neon, 20);
  assert.equal(s.thinking.task, 20);
  for (let i = 0; i < s.capacity; i++) m.record({ ok: true, active_model: "private",
    thinking_level: "private", timing: { first_text_ms: null, total_ms: -1 } });
  const after = m.snapshot();
  assert.equal(after.requests, 100);
  assert.equal(after.timing.first_text_ms.count, 0);
  assert.equal(after.timing.overhead_ms.count, 0);
  assert.equal(after.incremental.reuse_rate, null);
  assert.doesNotMatch(JSON.stringify([s, after]), /private/);
});

test("classifyTaskType and chooseRoute support opt-in smart routing while locking bound session ui_mode", () => {
  assert.equal(classifyTaskType({ prompt: "翻译成英文：早上好" }), "simple_qa");
  assert.equal(classifyTaskType({ prompt: "将这句话翻译成英文：独立进程共享锁，避免并发冲突。" }), "simple_qa");
  assert.equal(classifyTaskType({ prompt: "What is HTTP 204?" }), "simple_qa");
  assert.equal(classifyTaskType({ prompt: "Why did this fail?", git_diff: { cwd: "." } }), "review_or_arch");
  assert.equal(classifyTaskType({ prompt: "Check", attachments: ["ui.png"] }), "review_or_arch");
  assert.equal(classifyTaskType({ prompt: "Explain", context_files: ["a.mjs"] }), "coding");
  assert.equal(classifyTaskType({ prompt: "写一个二分查找函数并附一句时间复杂度说明" }), "coding");
  assert.equal(classifyTaskType({ prompt: "求圆桌上 10 选 4 互不相邻的概率并证明" }), "math_or_algo");
  assert.equal(classifyTaskType({ prompt: "Hero banner", preset: "generate_image" }), "image");

  // Default manual routing preserves task + neon defaults
  const manual = chooseRoute({ prompt: "翻译成英文：早上好" });
  assert.equal(manual.routing_mode, "manual");
  assert.equal(manual.ui_mode, "task");
  assert.equal(manual.model, "neon");

  // Auto routing on fresh unbound turns
  const qa = chooseRoute({ routingMode: "auto", fresh: true, prompt: "翻译成英文：早上好" });
  assert.equal(qa.ui_mode, "chat");
  assert.equal(qa.model, "helium");
  assert.equal(qa.thinking_level, null);
  assert.equal(qa.task_type, "simple_qa");

  const coding = chooseRoute({ routingMode: "auto", fresh: true, prompt: "写一个防抖函数并附单元测试" });
  assert.equal(coding.ui_mode, "task");
  assert.equal(coding.model, "neon");
  assert.equal(coding.thinking_level, null);
  assert.equal(coding.task_type, "coding");

  const codingChat = chooseRoute({
    routingMode: "auto", fresh: true, requestedUiMode: "chat", prompt: "写一个防抖函数并附单元测试",
  });
  assert.equal(codingChat.ui_mode, "chat");
  assert.equal(codingChat.model, "neon");
  assert.equal(codingChat.thinking_level, "medium");

  const mathTask = chooseRoute({ routingMode: "auto", fresh: true, prompt: "证明容斥原理并求组合数上界" });
  assert.equal(mathTask.ui_mode, "task");
  assert.equal(mathTask.model, "neon");
  assert.equal(mathTask.task_type, "math_or_algo");

  // Explicit caller overrides always win over smart router
  const mathChat = chooseRoute({
    routingMode: "auto", fresh: true, requestedUiMode: "chat",
    prompt: "证明容斥原理并求组合数上界",
  });
  assert.equal(mathChat.ui_mode, "chat");
  assert.equal(mathChat.model, "neon");
  assert.equal(mathChat.thinking_level, "high");

  const explicitAutoModel = chooseRoute({
    routingMode: "auto", fresh: true, requestedUiMode: "chat", requestedModel: "auto",
    prompt: "写一个排序函数",
  });
  assert.equal(explicitAutoModel.model, "auto");
  assert.equal(explicitAutoModel.thinking_level, null);

  // Bound session locks ui_mode and rejects conflicting explicit ui_mode without new_chat
  const boundTask = { conversation_url: "https://gemini.google.com/app/abc123", ui_mode: "task", model: "neon" };
  const followTask = chooseRoute({
    routingMode: "auto", fresh: false, boundSession: boundTask, prompt: "翻译上面第一句",
  });
  assert.equal(followTask.ui_mode, "task");
  assert.equal(followTask.model, "neon");
  assert.equal(followTask.constrained_by, "bound_session_ui_mode");
  assert.throws(
    () => chooseRoute({
      routingMode: "auto", fresh: false, boundSession: boundTask, requestedUiMode: "chat", prompt: "hi",
    }),
    /UI_MODE_LOCKED_BY_SESSION/
  );

  const boundChat = { conversation_url: "https://gemini.google.com/app/chat99", ui_mode: "chat", model: "neon", thinking_level: "medium" };
  const followChatQa = chooseRoute({
    routingMode: "auto", fresh: false, boundSession: boundChat, prompt: "翻译成英文：谢谢",
  });
  assert.equal(followChatQa.ui_mode, "chat");
  assert.equal(followChatQa.model, "helium");
  assert.equal(followChatQa.constrained_by, "bound_session_ui_mode");
});

test("metrics track cold vs warm, task breakdowns, slow/timeout rates, failure stages and anonymous persistence", async (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "collab-metrics-"));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const file = path.join(dir, "metrics.json");

  const m1 = new RequestMetrics({ persistFile: file, capacity: 10 });
  m1.record({
    ok: true,
    cold_start: true,
    slow_response: true,
    ui_mode: "task",
    task_type: "math_or_algo",
    active_model: "Gemini Neon",
    thinking_level: "task",
    completion_method: "verified_actions",
    prompt: "SECRET_PROMPT_MARKER",
    conversation_url: "https://gemini.google.com/app/secret_id",
    timing: {
      browser_ready_ms: 1800, model_switch_ms: 400, input_ms: 60, submit_ms: 50,
      first_text_ms: 76000, generation_ms: 4000, finalize_ms: 800, total_ms: 83110,
    },
  });
  m1.record({
    ok: true,
    cold_start: false,
    slow_response: false,
    ui_mode: "chat",
    task_type: "simple_qa",
    active_model: "氦",
    thinking_level: null,
    timing: {
      browser_ready_ms: 5, model_switch_ms: 20, input_ms: 45, submit_ms: 40,
      first_text_ms: 1200, generation_ms: 300, finalize_ms: 800, total_ms: 2410,
    },
  });
  m1.record({
    ok: false,
    cold_start: false,
    slow_response: true,
    ui_mode: "task",
    task_type: "review_or_arch",
    requested_model: "neon",
    error: "TIMEOUT",
    failure: { stage: "waiting", cause: "timeout" },
    message: "Sensitive path C:\\Users\\private\\token.txt",
    timing: { first_text_ms: null },
  });
  await m1.flush();

  const m2 = new RequestMetrics({ persistFile: file, capacity: 10 });
  m2.record({
    ok: false,
    cold_start: true,
    ui_mode: "task",
    task_type: "coding",
    requested_model: "neon",
    error: "EDGE_NOT_RUNNING",
    failure: { stage: "browser_probe", cause: "reported_error" },
  });
  // Pre-submission timeout (e.g. ui_mode click timeout) must NOT count as first_text_timeout
  m2.record({
    ok: false,
    cold_start: true,
    ui_mode: "task",
    task_type: "coding",
    requested_model: "neon",
    error: "TASK_EXCEPTION",
    failure: { stage: "ui_mode", cause: "timeout" },
    timing: { first_text_ms: null },
  });
  await m2.flush();

  const snap = m2.snapshot();
  assert.equal(snap.requests, 5);
  assert.equal(snap.completed, 2);
  assert.equal(snap.failed, 3);
  assert.equal(snap.rates.slow_response_requests, 2);
  assert.equal(snap.rates.slow_response_rate, 2 / 5);
  assert.equal(snap.rates.first_text_timeout_requests, 1);
  assert.equal(snap.rates.first_text_timeout_rate, 1 / 5);
  assert.equal(snap.startup.cold.requests, 3);
  assert.equal(snap.startup.cold.completed, 1);
  assert.equal(snap.startup.warm.requests, 2);
  assert.equal(snap.startup.warm.input_ms.p50, 45);
  assert.equal(snap.breakdowns.by_model.neon.requests, 4);
  assert.equal(snap.breakdowns.by_model.helium.completed, 1);
  assert.equal(snap.breakdowns.by_ui_mode.task.requests, 4);
  assert.equal(snap.breakdowns.by_task_type.math_or_algo.completed, 1);
  assert.equal(snap.failures.by_stage.waiting, 1);
  assert.equal(snap.failures.by_stage.browser_probe, 1);
  assert.equal(snap.failures.by_stage.ui_mode, 1);
  assert.equal(snap.failures.by_cause.timeout, 2);
  assert.equal(snap.failures.by_error.TIMEOUT, 1);
  assert.equal(snap.failures.by_error.EDGE_NOT_RUNNING, 1);
  assert.equal(snap.persistence.enabled, true);
  assert.equal(snap.persistence.persisted_records, 5);
  assert.equal(snap.persistence.warning, null);

  // Cross-process ring-buffer eviction: older rows in m1 must not overwrite newer rows flushed by m2
  const ringFile = path.join(dir, "ring.json");
  const a = new RequestMetrics({ persistFile: ringFile, capacity: 3 });
  for (const ms of [10, 20, 30]) {
    a.record({ ok: true, active_model: "helium", timing: { first_text_ms: ms, generation_ms: 1, total_ms: ms + 2 } });
  }
  await a.flush();
  const b = new RequestMetrics({ persistFile: ringFile, capacity: 3 });
  for (const ms of [40, 50, 60]) {
    b.record({ ok: true, active_model: "helium", timing: { first_text_ms: ms, generation_ms: 1, total_ms: ms + 2 } });
  }
  await b.flush();
  // Now 'a' still had [10, 20, 30] in memory before flushing one new record [70]; disk must hold [50, 60, 70], never resurrecting [10, 20, 30]!
  a.record({ ok: true, active_model: "helium", timing: { first_text_ms: 70, generation_ms: 1, total_ms: 72 } });
  await a.flush();
  const c = new RequestMetrics({ persistFile: ringFile, capacity: 3 });
  assert.deepEqual(c.snapshot().timing.first_text_ms, { count: 3, p50: 60, p95: 70 });

  const rawDisk = fs.readFileSync(file, "utf8");
  assert.doesNotMatch(rawDisk, /SECRET_PROMPT_MARKER|secret_id|private|token\.txt|metrics\.json/);
  assert.doesNotMatch(JSON.stringify(snap), /SECRET_PROMPT_MARKER|secret_id|private|token\.txt|metrics\.json/);

  // Corrupt persistence file degrades gracefully without crashing
  const corrupt = path.join(dir, "corrupt.json");
  fs.writeFileSync(corrupt, "{not-json");
  const mCorrupt = new RequestMetrics({ persistFile: corrupt });
  assert.equal(mCorrupt.snapshot().persistence.warning, "METRICS_READ_FAILED");

  // Track result_check_failures and submission_unconfirmed rates across persistence, and block ancestor junctions.
  const rateFile = path.join(dir, "rates.json");
  const mr = new RequestMetrics({ persistFile: rateFile, capacity: 10 });
  mr.record({ ok: false, error: "RESULT_CHECK_FAILED", failure: { stage: "finalizing", cause: "reported_error" } });
  mr.record({ ok: false, error: "SUBMISSION_UNCONFIRMED", failure: { stage: "waiting", cause: "reported_error" } });
  mr.record({ ok: true, active_model: "neon", timing: { first_text_ms: 100, generation_ms: 50, total_ms: 200 } });
  await mr.flush();
  const mrReload = new RequestMetrics({ persistFile: rateFile, capacity: 10 }).snapshot();
  assert.equal(mrReload.rates.result_check_failures, 1);
  assert.equal(mrReload.rates.result_check_failure_rate, 1 / 3);
  assert.equal(mrReload.rates.submission_unconfirmed_requests, 1);
  assert.equal(mrReload.rates.submission_unconfirmed_rate, 1 / 3);

  const realTarget = path.join(dir, "real-metrics-dir");
  const junctionParent = path.join(dir, "junction-metrics-dir");
  fs.mkdirSync(realTarget, { recursive: true });
  fs.symlinkSync(realTarget, junctionParent, "junction");
  const mj = new RequestMetrics({ persistFile: path.join(junctionParent, "nested", "m.json") });
  mj.record({ ok: true, active_model: "neon" });
  const flushRes = await mj.flush();
  assert.equal(flushRes.ok, false);
  assert.equal(flushRes.warning, "METRICS_WRITE_FAILED");
  assert.deepEqual(fs.readdirSync(realTarget), [], "lock acquisition must not create directories through junctions");
  fs.copyFileSync(rateFile, path.join(realTarget, "other.json"));
  const viaLink = new RequestMetrics({ persistFile: path.join(junctionParent, "other.json") });
  assert.equal(viaLink.snapshot().persistence.warning, "METRICS_READ_FAILED");

  // Anonymous Deep Research counters persist cleanly without leaking topics, titles, or URLs.
  const researchFile = path.join(dir, "research-metrics.json");
  const r1 = new RequestMetrics({ persistFile: researchFile, capacity: 10 });
  r1.recordResearch("plan", { ok: true, phase: "awaiting_confirmation", topic: "SECRET_RESEARCH_TOPIC" });
  r1.recordResearch("status", { ok: true, phase: "researching", conversation_url: "https://gemini.google.com/app/secret_chat" });
  r1.recordResearch("confirm", { ok: false, error: "RESEARCH_PLAN_CHANGED" });
  r1.recordResearch("report", { ok: true, phase: "completed", title: "SECRET_REPORT_TITLE", response: "SECRET_BODY" });
  await r1.flush();
  const r2 = new RequestMetrics({ persistFile: researchFile, capacity: 10 });
  const rSnap = r2.snapshot();
  assert.deepEqual(rSnap.research, {
    actions: { plan: 1, status: 1, confirm: 1, report: 1 },
    completed_reports: 1,
    errors: { RESEARCH_PLAN_CHANGED: 1 },
  });
  const rawResearchDisk = fs.readFileSync(researchFile, "utf8");
  assert.doesNotMatch(rawResearchDisk, /SECRET_RESEARCH_TOPIC|secret_chat|SECRET_REPORT_TITLE|SECRET_BODY/);
  assert.doesNotMatch(JSON.stringify(rSnap), /SECRET_RESEARCH_TOPIC|secret_chat|SECRET_REPORT_TITLE|SECRET_BODY/);
});
