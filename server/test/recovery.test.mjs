import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import { TaskRecovery } from "../task-recovery.mjs";

const cwd = fileURLToPath(new URL("..", import.meta.url));

test("a new stdio server reports abandoned tasks without replaying or storing payloads", (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "collab-restart-"));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const file = path.join(dir, "sessions.json");
  const options = {
    cwd, windowsHide: true, encoding: "utf8", timeout: 15000,
    env: { ...process.env, HOME: dir, USERPROFILE: dir, GEMINI_EDGE_SESSIONS_FILE: file, GEMINI_BROWSER_PORT: "0", GEMINI_MAX_TABS: "1" },
  };
  const child = spawnSync(process.execPath, ["--input-type=module", "-e", [
    'import { handleBatchStart, handleTaskStart, withSession } from "./index.mjs";',
    'import { createTask, updateTask } from "./session-store.mjs";',
    'const running = createTask({ track: true, prompt: "private_sample" });',
    'updateTask(running.task_id, { status: "running", started_at: new Date().toISOString(), phase: "submitting" });',
    'withSession("blocker", () => new Promise(() => {}));',
    'const waiting = await handleTaskStart({ prompt: "private_sample", session_key: "private_session", attachments: ["private.pdf"], wait_seconds: 0, auto_launch: false });',
    'const batch = await handleBatchStart({ tasks: [{ id: "private_a", prompt: "hidden" }, { id: "private_b", prompt: "hidden", depends_on: ["private_a"] }] });',
    'console.log(JSON.stringify([running.task_id, waiting.task_id, ...batch.tasks.map(t => t.task_id)]));',
    'process.exitCode = 7;',
  ].join("\n")], options);
  assert.equal(child.status, 7, child.stderr);
  const ids = JSON.parse(child.stdout);
  const recovery = new TaskRecovery(file);
  const now = new Date().toISOString();
  recovery.save({ task_id: "gw_live_aaaaaa", phase: "waiting", created_at: now, updated_at: now, started_at: now });
  const names = fs.readdirSync(recovery.dir);
  assert.equal(names.length, 5);
  for (const name of names) {
    const marker = fs.readFileSync(path.join(recovery.dir, name), "utf8");
    assert.doesNotMatch(marker, /private|hidden|prompt|session_key|attachments|conversation_url|response|depends_on|batch_id/);
  }
  fs.writeFileSync(path.join(recovery.dir, "gw_corrupt_aaaaaa.json"), "{");
  const messages = [
    { id: 1, method: "initialize", params: {
      protocolVersion: "2025-03-26", capabilities: {}, clientInfo: { name: "restart", version: "1" },
    } },
    { method: "notifications/initialized", params: {} },
    { id: 2, method: "tools/call", params: { name: "gemini_web_task_status", arguments: {} } },
  ];
  const restarted = spawnSync(process.execPath, ["index.mjs"], {
    ...options, input: messages.map((m) => JSON.stringify({ jsonrpc: "2.0", ...m })).join("\n") + "\n",
  });
  assert.equal(restarted.status, 0, restarted.stderr);
  const reply = restarted.stdout.trim().split("\n").map((line) => JSON.parse(line)).find((r) => r.id === 2);
  const report = JSON.parse(reply.result.content[0].text);
  assert.equal(report.running_count + report.queued_count, 0);
  assert.deepEqual(report.tasks.map((t) => t.task_id).sort(), ids.sort());
  assert.deepEqual(report.tasks.map((t) => t.phase).sort(), ["queued", "queued", "submitting", "waiting_dependencies"]);
  for (const task of report.tasks) {
    assert.equal(task.status, "interrupted");
    assert.equal(task.error, "SERVER_INTERRUPTED");
  }
});
