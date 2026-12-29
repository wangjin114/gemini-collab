import test from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

test("MCP initialization, tool inventory and rejected destinations", (t) => {
  const dir = mkdtempSync(join(tmpdir(), "collab-stdio-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const request = (id, method, params) => ({ jsonrpc: "2.0", id, method, params });
  const messages = [
    request(1, "initialize", {
      protocolVersion: "2025-03-26", capabilities: {}, clientInfo: { name: "offline", version: "1" },
    }),
    request(undefined, "notifications/initialized", {}),
    request(2, "tools/list", {}),
    request(17, "tools/call", { name: "gemini_web_research", arguments: {
      action: "confirm", conversation_url: "https://gemini.google.com/app/example",
    } }),
    request(18, "tools/call", { name: "gemini_web_research", arguments: {
      action: "status", conversation_url: "https://example.org/app/example",
    } }),
    request(19, "tools/call", { name: "gemini_web_research", arguments: {
      action: "report", conversation_url: "https://gemini.google.com/app/example", refresh: true,
    } }),
    request(20, "tools/call", { name: "gemini_web_launch", arguments: { browser: "safari" } }),
    request(4, "tools/call", { name: "gemini_web_metrics", arguments: {} }),
    request(5, "tools/call", { name: "gemini_web_ask",
      arguments: { prompt: "test", mode: "sync", thinking_level: "other", auto_launch: false } }),
    request(6, "tools/call", { name: "gemini_web_ask",
      arguments: { prompt: "test", routing_mode: "invalid_mode", auto_launch: false } }),
    request(7, "tools/call", { name: "gemini_web_batch_start", arguments: {
      tasks: [{ id: "first", prompt: "offline" }, { id: "next", prompt: "offline", depends_on: ["absent"] }],
    } }),
    request(8, "tools/call", { name: "gemini_web_task_status", arguments: { batch_id: "unknown" } }),
    request(9, "tools/call", { name: "gemini_web_task_cancel", arguments: { batch_id: "unknown" } }),
    request(10, "tools/call", { name: "gemini_web_delegate", arguments: {
      prompt: "Review this design", plan_only: true,
    } }),
    request(11, "tools/call", { name: "gemini_web_delegate", arguments: {
      prompt: "git push", strategy: "single",
    } }),
    request(12, "tools/call", { name: "gemini_web_delegate", arguments: {
      prompt: "Write a function and check edge cases", expected_strategy: "parallel",
    } }),
    request(13, "tools/call", { name: "gemini_web_delegate", arguments: {
      prompt: "Review this patch", result_check: "verified_review",
    } }),
    request(14, "tools/call", { name: "gemini_web_list_chats", arguments: {
      project_root: join(dir, "missing-repo"),
    } }),
    request(15, "tools/call", { name: "gemini_web_status", arguments: {
      screenshot_path: join(dir, "not-png.json"),
    } }),
    request(16, "tools/call", { name: "gemini_web_task_start", arguments: {
      prompt: "review", result_check: "verified_review",
    } }),
    request(3, "tools/call", {
      name: "gemini_web_ask",
      arguments: { prompt: "test", conversation_url: "https://example.invalid/app", auto_launch: false },
    }),
  ];
  const entry = fileURLToPath(new URL("../index.mjs", import.meta.url));
  const result = spawnSync(process.execPath, [entry], {
    input: messages.map((m) => JSON.stringify(m)).join("\n") + "\n",
    encoding: "utf8", timeout: 15000, windowsHide: true,
    env: {
      ...process.env, HOME: dir, USERPROFILE: dir, GEMINI_BROWSER_PORT: "0",
      GEMINI_EDGE_SESSIONS_FILE: join(dir, "sessions.json"),
    },
  });
  assert.equal(result.status, 0, result.stderr);
  const replies = new Map(result.stdout.trim().split("\n").map((line) => {
    const reply = JSON.parse(line);
    return [reply.id, reply.result];
  }));
  const version = replies.get(1).serverInfo.version;
  for (const file of ["../../plugin.json", "../package.json"]) {
    assert.equal(JSON.parse(readFileSync(new URL(file, import.meta.url), "utf8")).version, version);
  }
  const tools = replies.get(2).tools;
  assert.equal(new Set(tools.map((tool) => tool.name)).size, 18);
  assert.ok(tools.every(t => t.annotations && typeof t.annotations.readOnlyHint === "boolean"));
  assert.ok(tools.some(t => t.name === "gemini_web_save_assets"));
  assert.ok(tools.some(t => t.name === "gemini_web_quota"));
  assert.deepEqual(tools.find(t => t.name === "gemini_web_research").inputSchema.properties.action.enum,
    ["plan", "status", "confirm", "report"]);
  assert.equal(tools.find(t => t.name === "gemini_web_research").inputSchema.properties.refresh.type, "boolean");
  for (const id of [17, 18, 19]) assert.equal(JSON.parse(replies.get(id).content[0].text).error, "INVALID_RESEARCH_REQUEST");
  assert.equal(replies.get(20).isError, true);
  assert.equal(JSON.parse(replies.get(20).content[0].text).error, "INVALID_BROWSER");
  const delegate = tools.find(tool => tool.name === "gemini_web_delegate").inputSchema;
  assert.equal(delegate.properties.max_calls.maximum, 3);
  assert.equal(JSON.parse(replies.get(10).content[0].text).plan.strategy, "parallel");
  assert.equal(JSON.parse(replies.get(11).content[0].text).plan.strategy, "local");
  assert.deepEqual(delegate.properties.expected_strategy.enum, ["local", "single", "parallel", "sequential"]);
  assert.deepEqual(delegate.properties.result_check.enum, ["json_object", "verified_review", "verified_patch"]);
  assert.deepEqual(delegate.properties.context_mode.enum, ["full", "smart"]);
  const mismatch = JSON.parse(replies.get(12).content[0].text);
  assert.equal(mismatch.error, "STRATEGY_MISMATCH");
  assert.equal(mismatch.plan.strategy, "sequential");
  assert.equal(mismatch.dispatched, false);
  assert.equal(replies.get(13).isError, true);
  assert.equal(JSON.parse(replies.get(13).content[0].text).error, "INVALID_RESULT_CHECK");
  assert.equal(replies.get(14).isError, true);
  assert.equal(JSON.parse(replies.get(14).content[0].text).error, "INVALID_PROJECT_ROOT");
  assert.equal(replies.get(15).isError, true);
  assert.equal(JSON.parse(replies.get(15).content[0].text).error, "INVALID_SCREENSHOT_PATH");
  assert.equal(replies.get(16).isError, true);
  assert.equal(JSON.parse(replies.get(16).content[0].text).error, "INVALID_RESULT_CHECK");
  const batch = tools.find(t => t.name === "gemini_web_batch_start").inputSchema;
  assert.equal(batch.properties.tasks.maxItems, 10);
  assert.deepEqual(batch.properties.tasks.items.properties.result_check.enum, ["json_object", "verified_review", "verified_patch"]);
  assert.equal(JSON.parse(replies.get(7).content[0].text).error, "INVALID_DEPENDENCY");
  for (const id of [8, 9]) assert.equal(JSON.parse(replies.get(id).content[0].text).error, "BATCH_NOT_FOUND");
  assert.ok(tools.some(tool => tool.name === "gemini_web_metrics"));
  const metricsPayload = JSON.parse(replies.get(4).content[0].text);
  assert.equal(metricsPayload.requests, 0);
  assert.equal(metricsPayload.persistence.enabled, false);
  assert.deepEqual(metricsPayload.startup.warm.requests, 0);
  assert.deepEqual(metricsPayload.research, {
    actions: { plan: 0, status: 0, confirm: 0, report: 0 },
    completed_reports: 0,
    errors: {},
  });
  assert.equal(JSON.parse(replies.get(5).content[0].text).error, "INVALID_THINKING_LEVEL");
  assert.equal(JSON.parse(replies.get(6).content[0].text).error, "INVALID_ROUTING_MODE");
  const schema = tools.find((tool) => tool.name === "gemini_web_task_start").inputSchema;
  assert.deepEqual(schema.properties.priority.enum, ["low", "normal", "high"]);
  assert.equal(schema.properties.queue_timeout_seconds.default, 0);
  const askSchema = tools.find((tool) => tool.name === "gemini_web_ask").inputSchema;
  assert.equal(askSchema.properties.mode.default, "task");
  assert.deepEqual(askSchema.properties.mode.enum, ["task", "sync"]);
  assert.equal(askSchema.properties.wait_seconds.default, 5);
  assert.ok(
    tools.findIndex((t) => t.name === "gemini_web_task_start") <
      tools.findIndex((t) => t.name === "gemini_web_ask")
  );
  for (const name of ["gemini_web_task_start", "gemini_web_ask"]) {
    const props = tools.find(t => t.name === name).inputSchema.properties;
    assert.deepEqual(props.result_check.enum, ["json_object", "verified_review", "verified_patch"]);
    assert.equal(props.git_diff.properties.include_untracked.type, "boolean");
    assert.equal(props.git_diff.properties.paths.type, "array");
    assert.equal(props.git_diff.properties.paths.maxItems, 50);
    assert.deepEqual(props.thinking_level.enum, ["low", "medium", "high", "auto"]);
    assert.deepEqual(props.routing_mode.enum, ["manual", "auto"]);
    assert.equal(props.routing_mode.default, "manual");
    assert.deepEqual(props.context_mode.enum, ["full", "smart", "incremental"]);
    assert.equal(props.context_mode.default, "full");
    assert.ok(props.preset.enum.includes("review_structured"));
    assert.ok(props.preset.enum.includes("patch_structured"));
    assert.equal(props.custom_template.maxLength, 4000);
    assert.equal(props.context_budget_chars.maximum, 48000);
    const { timeout_seconds, ui_mode } = tools.find(t => t.name === name).inputSchema.properties;
    assert.equal(timeout_seconds.default, 1800);
    assert.equal(timeout_seconds.minimum, 0);
    assert.equal(ui_mode.default, "task");
    assert.deepEqual(ui_mode.enum, ["task", "chat"]);
  }
  for (const name of ["gemini_web_ask", "gemini_web_task_start", "gemini_web_list_chats", "gemini_web_read_chat", "gemini_web_save_assets", "gemini_web_new_chat"]) {
    assert.equal(tools.find(t => t.name === name).inputSchema.properties.project_root.type, "string");
  }
  assert.equal(tools.find(t => t.name === "gemini_web_read_chat").inputSchema.properties.research_report.type, "boolean");
  assert.equal(tools.find(t => t.name === "gemini_web_read_chat").inputSchema.properties.canvas_artifact.type, "boolean");
  assert.equal(replies.get(3).isError, true);
  assert.equal(JSON.parse(replies.get(3).content[0].text).error, "UNTRUSTED_GEMINI_URL");
});
