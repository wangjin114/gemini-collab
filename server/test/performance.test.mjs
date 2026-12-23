import test from "node:test";
import assert from "node:assert/strict";
import { chooseThinking, RequestMetrics } from "../performance.mjs";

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
