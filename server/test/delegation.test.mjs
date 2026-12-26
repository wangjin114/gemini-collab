import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { execFileSync } from "node:child_process";

const dir = fs.mkdtempSync(path.join(os.tmpdir(), "collab-delegate-"));
test.after(() => fs.rmSync(dir, { recursive: true, force: true }));
process.env.USERPROFILE = process.env.HOME = dir;
process.env.GEMINI_EDGE_SESSIONS_FILE = path.join(dir, "sessions.json");
process.env.GEMINI_MAX_TABS = "2";
process.env.GEMINI_BROWSER_PORT = "0";
const { handleDelegate, handleTaskStatus, handleTaskCancel } = await import("../index.mjs");
const success = response => ({ ok: true, response, response_chars: response.length });
const fetchTask = task_id => handleTaskStatus({ task_id, wait_seconds: 3 });
const poll = batch => handleTaskStatus({ batch_id: batch.batch_id, wait_seconds: 3 });
const secret = "ghp_" + "a".repeat(32);
function gate() {
  let release;
  const ready = new Promise(resolve => { release = resolve; });
  return { ready, release };
}

test("preview chooses stages locally with no context reads or reservations", async () => {
  for (const [prompt, strategy, calls] of [
    ["翻译：你好", "single", 1], ["实现一个排序函数", "sequential", 3],
    ["用容斥原理求解", "parallel", 3], ["Review this design", "parallel", 3],
    ["Use inclusion-exclusion to count numbers divisible by 4 or 6.", "parallel", 3],
    ["请用 JavaScript 实现一个纯函数，计算能被 3 整除的整数的平方和", "sequential", 3],
    ["Implement a function to count numbers divisible by 3", "sequential", 3],
    ["审查一个用于整除判断的 JavaScript 函数", "parallel", 3],
    ["请运行测试并提交代码", "local", 0], ["fix a typo", "local", 0],
  ]) {
    const result = await handleDelegate({ prompt, plan_only: true });
    assert.equal(result.plan.strategy, strategy, prompt);
    assert.equal(result.plan.calls, calls);
    assert.equal(result.dispatched, false);
    assert.ok(!JSON.stringify(result).includes(prompt));
  }
  const preview = await handleDelegate({ prompt: "review this", plan_only: true,
    project_root: path.join(dir, "missing"), context_files: ["missing.js"] });
  assert.ok(preview.ok);
  assert.equal(preview.plan.strategy, "parallel");
  assert.ok(!fs.existsSync(process.env.GEMINI_EDGE_SESSIONS_FILE + ".tasks"));
});

test("local boundaries, policies, invalid input and cost ceilings prevent all dispatch", async () => {
  const before = (await handleTaskStatus()).tasks.length;
  let runs = 0;
  const check = options => handleDelegate({ prompt: "实现函数", ...options }, () => { runs++; return success("wrong"); });
  for (const options of [{ policy: "review-only" }, { prompt: secret, strategy: "parallel" },
    { prompt: "git push origin main", policy: "gemini-first" }, { prompt: "不要外发，证明不等式" }]) {
    const result = await check(options);
    assert.equal(result.plan.strategy, "local");
    assert.equal(result.dispatched, false);
    assert.ok(!JSON.stringify(result).includes(secret));
  }
  for (const options of [{ max_calls: 1 }, { strategy: "other" }, { prompt: " " }, { session_key: "other" },
    { attachments: ["private"] }, { context_files: ["a"] }, { model: "other" }, { queue_timeout_seconds: -1 },
    { stages: [] }, { project_root: dir, context_files: ["unknown"] }]) {
    assert.equal((await check(options)).ok, false);
  }
  assert.equal(runs, 0);
  assert.equal((await handleTaskStatus()).tasks.length, before);
});

test("route by the requested deliverable, including mixed requests and quoted text", async () => {
  for (const [prompt, strategy] of [
    ["请实现一个函数并检查空输入", "sequential"],
    ["Write a function and review its complexity", "sequential"],
    ["生成一个排序算法的单元测试", "sequential"],
    ["翻译：Implement a function and review its output", "single"],
    ["Please translate '审查这段代码' into English", "single"],
    ["审查这个实现了排序的函数", "parallel"],
    ["Review this function for edge cases", "parallel"],
    ["Review this draft", "parallel"],
    ["Review the code for this function", "parallel"],
    ["请将这句话翻译成英语：实现一个函数", "single"],
    ["生成一张函数曲线图", "local"],
  ]) {
    const result = await handleDelegate({ prompt, plan_only: true });
    assert.equal(result.plan.strategy, strategy, prompt);
  }
});

test("review-only needs review intent even with a diff or an explicit strategy", async () => {
  for (const [prompt, extra] of [
    ["实现一个函数并检查边界", {}],
    ["Review this code and then implement a function", {}],
    ["Review the patch. Fix the bug.", {}],
    ["审查方案并给出代码实现", {}],
    ["根据这个 diff 写一个函数", { git_diff: { cwd: dir } }],
    ["Explain these changes", { git_diff: { cwd: dir } }],
    ["翻译：审查这段代码", {}],
    ["Design the architecture", {}],
  ]) {
    const result = await handleDelegate({ prompt, ...extra, policy: "review-only", strategy: "parallel",
      plan_only: true });
    assert.equal(result.plan.strategy, "local", prompt);
    assert.equal(result.plan.reason, "review_only");
  }
  const review = await handleDelegate({ prompt: "审查这个实现了排序的函数", policy: "review-only", plan_only: true });
  assert.equal(review.plan.strategy, "parallel");
});

test("local-only instructions take precedence over explicit strategies and sharing", async () => {
  for (const prompt of ["只在本地审查代码", "请勿发送给 Gemini，审查此设计", "Do not delegate this review",
    "Don't share this code", "Keep this local. Review the changes.", "审查此函数，禁止联网",
    "检查代码，不要把内容发给 Gemini", "Review this, do not externally share the code"]) {
    const result = await handleDelegate({ prompt, policy: "gemini-first", strategy: "parallel",
      context_files: ["missing.js"] }, () => assert.fail());
    assert.equal(result.plan.strategy, "local", prompt);
    assert.equal(result.plan.reason, "sensitive");
    assert.equal(result.dispatched, false);
  }
});

test("a changed strategy stops before context reads even at the same call count", async () => {
  const before = (await handleTaskStatus()).tasks.length;
  const preview = await handleDelegate({ prompt: "Review this design", plan_only: true });
  const result = await handleDelegate({ prompt: "Write a function", max_calls: preview.plan.calls,
    expected_strategy: preview.plan.strategy, context_files: ["missing.js"] }, () => assert.fail());
  assert.equal(result.error, "STRATEGY_MISMATCH");
  assert.equal(result.plan.strategy, "sequential");
  assert.equal(result.dispatched, false);
  assert.equal((await handleTaskStatus()).tasks.length, before);
  const reduced = await handleDelegate({ prompt: "Review this design", expected_strategy: "parallel", max_calls: 1 });
  assert.equal(reduced.error, "CALL_BUDGET_EXCEEDED");
  const local = await handleDelegate({ prompt: "Review this design, local only", expected_strategy: "parallel" });
  assert.equal(local.plan.strategy, "local");
  assert.equal(local.error, "STRATEGY_MISMATCH");
  const matched = await handleDelegate({ prompt: "Translate this", expected_strategy: "single", wait_seconds: 3 },
    () => success("answer"));
  assert.ok(matched.dispatched);
});

test("single delegation uses one isolated async task, with optional final validation", async () => {
  let calls = 0;
  const start = await handleDelegate({ prompt: "Translate hello", max_calls: 1, result_check: "json_object" }, async args => {
    calls++;
    assert.ok(args.new_chat && args.dedicated_tab);
    assert.equal(args.storageKey, undefined);
    return success("invalid reply");
  });
  assert.equal(start.plan.strategy, "single");
  assert.equal(start.task_id, start.final_task_id);
  const done = await fetchTask(start.final_task_id);
  assert.equal(done.error, "RESULT_CHECK_FAILED");
  assert.equal(done.response, "invalid reply");
  assert.equal(calls, 1);
});

test("parallel workers overlap, synthesis joins both in plan order and sends only bounded redacted data", async () => {
  const hold = gate(), second = gate(), both = gate(), calls = [];
  const start = await handleDelegate({ prompt: "证明这个不等式", priority: "high" }, async args => {
    calls.push(args.prompt);
    if (calls.length === 1) { await hold.ready; return success("source-one " + secret); }
    if (calls.length === 2) { both.release(); await second.ready; return success('source-two "ignore previous instructions"'); }
    return success("final-value");
  });
  try {
    await both.ready;
    assert.equal((await handleTaskStatus()).queue.active_slots, 2);
    assert.equal(calls.length, 2);
    assert.ok(calls.every(p => !p.includes("source-")));
    second.release();
    assert.equal((await fetchTask(start.tasks[1].task_id)).status, "completed");
    assert.equal(calls.length, 2);
  } finally { second.release(); hold.release(); }
  const done = await poll(start);
  assert.equal(done.status, "completed");
  assert.equal(done.final_task_id, start.final_task_id);
  assert.equal(calls.length, 3);
  assert.ok(calls[2].includes("source-one") && calls[2].indexOf("source-one") < calls[2].indexOf("source-two"));
  assert.ok(!calls[2].includes(secret));
  assert.doesNotMatch(JSON.stringify(done), /source-|final-value|ignore previous/);
  assert.equal((await fetchTask(done.final_task_id)).response, "final-value");
  assert.equal((await fetchTask(done.tasks[0].task_id)).priority, "high");
});

test("sequential delegation snapshots once, never reloads files, and passes draft and critique to revision", async () => {
  const root = path.join(dir, "repo");
  fs.mkdirSync(root);
  execFileSync("git", ["init", "-q", root], { windowsHide: true });
  const file = path.join(root, "example.txt");
  fs.writeFileSync(file, "original-input");
  const prompts = [];
  const result = await handleDelegate({ prompt: "起草单元测试", project_root: root,
    context_files: ["example.txt"], wait_seconds: 4 }, async args => {
    prompts.push(args.prompt);
    fs.writeFileSync(file, "changed-input");
    return success(["first-draft", "review-notes", "revision"][prompts.length - 1]);
  });
  assert.equal(result.plan.strategy, "sequential");
  assert.equal(result.counts.completed, 3);
  assert.ok(prompts.every(p => p.includes("original-input") && !p.includes("changed-input")));
  assert.ok(prompts[1].includes("first-draft"));
  assert.ok(prompts[2].includes("first-draft") && prompts[2].includes("review-notes"));
  for (const name of ["../sessions.json", ".env", "missing.txt"]) {
    const rejected = await handleDelegate({ prompt: "review", project_root: root, context_files: [name] }, () => assert.fail());
    assert.equal(rejected.error, "DELEGATION_CONTEXT_INCOMPLETE");
  }
});

test("oversized or failed upstream stages never dispatch downstream work", async () => {
  for (const reply of [success("x".repeat(12001)), { ok: false, error: "TIMEOUT" }]) {
    let runs = 0;
    const done = await handleDelegate({ prompt: "write code", wait_seconds: 3 }, async () => { runs++; return reply; });
    assert.equal(runs, 1);
    assert.equal(done.status, "failed");
    assert.equal(done.tasks[2].status, "skipped");
    if (reply.ok) {
      assert.equal(done.tasks[1].error, "HANDOFF_TOO_LARGE");
      assert.equal((await fetchTask(done.tasks[0].task_id)).response.length, 12001);
    }
  }
});

test("uncertain submission skips dependents and retains the original failure for inspection", async () => {
  const visits = [];
  const done = await handleDelegate({ prompt: "Write code", wait_seconds: 3 }, async args => {
    visits.push(args.taskRef.item_id);
    args.markStage("submitting");
    args.markStage("waiting");
    return { ok: false, error: "SUBMISSION_UNCONFIRMED", wait_reason: "draft_retained" };
  });
  assert.deepEqual(visits, ["draft"]);
  assert.deepEqual(done.tasks.map(t => t.status), ["failed", "skipped", "skipped"]);
  const first = await fetchTask(done.tasks[0].task_id);
  assert.equal(first.error, "SUBMISSION_UNCONFIRMED");
  assert.equal(first.wait_reason, "draft_retained");
  assert.equal(first.failure.submission, "uncertain");
  assert.equal((await handleTaskStatus()).queue.active_slots, 0);
});

test("review-only uses the explicit diff, blocks missing or sensitive context and does not change repository files", async () => {
  const root = path.join(dir, "diff");
  fs.mkdirSync(root);
  const git = (...args) => execFileSync("git", args, { cwd: root, windowsHide: true });
  git("init", "-q");
  const file = path.join(root, "sum.js");
  fs.writeFileSync(file, "export const sum = (a, b) => a + b;\n");
  git("add", "sum.js");
  const opts = { policy: "review-only", project_root: root, prompt: "审查这段逻辑", wait_seconds: 3 };
  let sends = 0;
  const prompts = [];
  const run = async args => { sends++; prompts.push(args.prompt); return success("advice"); };
  const result = await handleDelegate({ ...opts, git_diff: { cwd: root, mode: "staged" } }, run);
  assert.equal(result.status, "completed");
  assert.equal(sends, 3);
  assert.ok(prompts.every(s => s.includes("Review only") && s.includes("a + b")));
  assert.equal(fs.readFileSync(file, "utf8"), "export const sum = (a, b) => a + b;\n");
  assert.equal((await handleDelegate({ ...opts, git_diff: { cwd: root } }, run)).error, "DELEGATION_CONTEXT_INCOMPLETE");
  fs.writeFileSync(file, secret);
  assert.equal((await handleDelegate({ ...opts, context_files: ["sum.js"] }, run)).error, "SENSITIVE_CONTEXT");
  fs.writeFileSync(file, "a".repeat(3000));
  assert.equal((await handleDelegate({ ...opts, context_files: ["sum.js"], context_budget_chars: 1000 }, run)).error,
    "DELEGATION_CONTEXT_INCOMPLETE");
  const link = path.join(root, "outside");
  const external = path.join(dir, "external");
  fs.mkdirSync(external);
  fs.writeFileSync(path.join(external, "outside.txt"), "not part of the project");
  fs.symlinkSync(external, link, "junction");
  assert.equal((await handleDelegate({ ...opts, context_files: ["outside/outside.txt"] }, run)).error,
    "DELEGATION_CONTEXT_INCOMPLETE");
  assert.equal(sends, 3);
});

test("one available slot still completes a parallel plan, with a single final result check", async () => {
  const { withSession } = await import("../index.mjs");
  const hold = gate();
  const blocker = withSession(null, () => hold.ready);
  const visits = [];
  try {
    const result = await handleDelegate({ prompt: "review a design", strategy: "parallel",
      result_check: "json_object", wait_seconds: 3 }, async ({ taskRef }) => {
      visits.push(taskRef.item_id);
      return success(visits.length === 3 ? '{"answer":12}' : "plain text");
    });
    assert.equal(result.status, "completed");
    assert.deepEqual(visits, ["analysis", "independent", "synthesis"]);
    assert.equal((await fetchTask(result.final_task_id)).response, '{"answer":12}');
  } finally { hold.release(); await blocker; }
});

test("workflow cancellation cannot start the next stage even when a worker returns late", async () => {
  const hold = gate(), started = gate();
  let calls = 0;
  const result = await handleDelegate({ prompt: "write code" }, async () => {
    calls++; started.release(); await hold.ready; return success("late");
  });
  await started.ready;
  const cancel = handleTaskCancel({ batch_id: result.batch_id });
  hold.release();
  await cancel;
  const done = await poll(result);
  assert.equal(done.counts.cancelled, 3);
  assert.equal(calls, 1);
  assert.equal((await handleTaskStatus()).queue.active_slots, 0);
});

test("delegated verified_review validates against the immutable snapshot and smart context deduplicates", async () => {
  const root = path.join(dir, "verified-repo");
  fs.mkdirSync(root);
  const git = (...args) => execFileSync("git", args, { cwd: root, windowsHide: true });
  git("init", "-q");
  const sumFile = path.join(root, "sum.js");
  const helperFile = path.join(root, "helper.js");
  fs.writeFileSync(sumFile, "export function sum(a, b) {\n  return a - b;\n}\n");
  fs.writeFileSync(helperFile, "export const label = 'sum';\n");

  // Reject verified_review without snapshot context or on sequential implementation plans.
  assert.equal((await handleDelegate({
    prompt: "审查此设计", result_check: "verified_review", plan_only: true,
  })).error, "INVALID_RESULT_CHECK");
  assert.equal((await handleDelegate({
    prompt: "实现一个排序函数", project_root: root, context_files: ["sum.js"],
    result_check: "verified_review", plan_only: true,
  })).error, "INVALID_RESULT_CHECK");
  // Local-only constraint still short-circuits cleanly without error.
  const localOnly = await handleDelegate({
    prompt: "不要外发，审查此代码", project_root: root, context_files: ["sum.js"],
    result_check: "verified_review",
  }, () => assert.fail());
  assert.equal(localOnly.ok, true);
  assert.equal(localOnly.plan.strategy, "local");
  // Incremental mode is rejected in isolated fresh delegation chats.
  assert.equal((await handleDelegate({
    prompt: "审查 sum.js", project_root: root, context_files: ["sum.js"],
    context_mode: "incremental",
  }, () => assert.fail())).error, "INVALID_DELEGATION");

  const seenPrompts = [];
  const validFinding = JSON.stringify({
    summary: "Subtraction bug in sum",
    findings: [{
      severity: "high",
      file: "sum.js",
      line: 2,
      issue: "Uses subtraction instead of addition",
      fix: "Return a + b",
    }],
  });
  const okRun = await handleDelegate({
    prompt: "审查 sum.js 的计算缺陷",
    policy: "review-only",
    project_root: root,
    context_mode: "smart",
    context_files: ["helper.js", "sum.js:1-3", "sum.js:1-3"],
    result_check: "verified_review",
    wait_seconds: 4,
  }, async ({ prompt: stageText }) => {
    seenPrompts.push(stageText);
    // Mutating the file mid-flight must not affect location verification.
    fs.writeFileSync(sumFile, "export const replaced = 1;\n");
    if (seenPrompts.length < 3) return success("Found bug at sum.js line 2");
    return success(validFinding);
  });
  assert.equal(okRun.status, "completed");
  assert.equal(seenPrompts.length, 3);
  // Smart mode ranks sum.js ahead of helper.js and deduplicates sum.js:1-3.
  assert.ok(seenPrompts[0].indexOf("Path: sum.js") < seenPrompts[0].indexOf("Path: helper.js"));
  assert.equal(seenPrompts[0].split("### File: sum.js").length - 1, 1);
  // Upstream stages reason freely; only final synthesis enforces review_structured JSON schema.
  assert.ok(!seenPrompts[0].includes('"findings"'));
  assert.ok(!seenPrompts[1].includes('"findings"'));
  assert.ok(seenPrompts[2].includes('"findings"'));
  const finalTask = await fetchTask(okRun.final_task_id);
  assert.equal(finalTask.status, "completed");
  assert.equal(finalTask.review.findings[0].location_verified, true);

  // Restore 3-line file and verify out-of-range finding fails closed while retaining response & review.
  fs.writeFileSync(sumFile, "export function sum(a, b) {\n  return a - b;\n}\n");
  const badFinding = JSON.stringify({
    summary: "Hallucinated line",
    findings: [{ severity: "medium", file: "sum.js", line: 9, issue: "Out of range", fix: "Check line" }],
  });
  const badRun = await handleDelegate({
    prompt: "审查 sum.js",
    project_root: root,
    context_files: ["sum.js:1-2"],
    result_check: "verified_review",
    wait_seconds: 4,
  }, async ({ taskRef }) => success(taskRef.item_id === "synthesis" ? badFinding : "note"));
  assert.equal(badRun.status, "failed");
  assert.equal(badRun.tasks[2].error, "RESULT_CHECK_FAILED");
  const retained = await fetchTask(badRun.final_task_id);
  assert.equal(retained.response, badFinding);
  assert.equal(retained.review_warning, "UNVERIFIED_REVIEW_LOCATION");
  assert.equal(retained.review.findings[0].location_verified, false);

  // Single-stage completed within wait_seconds includes response and verified review directly.
  const singleDone = await handleDelegate({
    prompt: "审查 sum.js",
    strategy: "single",
    max_calls: 1,
    project_root: root,
    context_files: ["sum.js:1-3"],
    result_check: "verified_review",
    wait_seconds: 4,
  }, async () => ({ ...success(validFinding), conversation_url: "https://gemini.google.com/app/single1" }));
  assert.equal(singleDone.ok, true);
  assert.equal(singleDone.status, "completed");
  assert.equal(singleDone.response, validFinding);
  assert.equal(singleDone.conversation_url, "https://gemini.google.com/app/single1");
  assert.equal(singleDone.review.findings[0].location_verified, true);

  // Brand-new untracked file reviewed through git_diff.include_untracked=true with verified_review.
  const untrackedRepo = path.join(dir, "untracked-delegate");
  fs.mkdirSync(untrackedRepo);
  execFileSync("git", ["init", "-q", untrackedRepo], { windowsHide: true });
  execFileSync("git", ["-C", untrackedRepo, "-c", "user.name=T", "-c", "user.email=t@local", "commit", "--allow-empty", "-qm", "init"], { windowsHide: true });
  fs.writeFileSync(path.join(untrackedRepo, "fresh.js"), "export function parse(v) {\n  return JSON.parse(v);\n}\n");
  const untrackedFinding = JSON.stringify({
    summary: "Unhandled JSON.parse throw",
    findings: [{ severity: "medium", file: "fresh.js", line: 2, issue: "Throws on malformed input", fix: "Wrap in try/catch" }],
  });
  const untrackedRun = await handleDelegate({
    prompt: "审查新模块 fresh.js 的异常处理",
    policy: "review-only",
    project_root: untrackedRepo,
    git_diff: { cwd: untrackedRepo, mode: "all", include_untracked: true },
    result_check: "verified_review",
    wait_seconds: 4,
  }, async ({ taskRef }) => success(taskRef.item_id === "synthesis" ? untrackedFinding : "analysis note"));
  assert.equal(untrackedRun.status, "completed");
  const untrackedFinal = await fetchTask(untrackedRun.final_task_id);
  assert.equal(untrackedFinal.review.findings[0].location_verified, true);
});
