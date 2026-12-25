import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import { TaskRecovery } from "../task-recovery.mjs";
import { summarizeBatch } from "../batch.mjs";
import { randomUUID } from "node:crypto";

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
    'console.log(JSON.stringify({ batch_id: batch.batch_id, ids: [running.task_id, waiting.task_id, ...batch.tasks.map(t => t.task_id)] }));',
    'process.exitCode = 7;',
  ].join("\n")], options);
  assert.equal(child.status, 7, child.stderr);
  const { ids, batch_id } = JSON.parse(child.stdout);
  const recovery = new TaskRecovery(file);
  const now = new Date().toISOString();
  recovery.save({ task_id: "gw_live_aaaaaa", phase: "waiting", created_at: now, updated_at: now, started_at: now });
  const names = fs.readdirSync(recovery.dir);
  assert.equal(names.length, 5);
  for (const name of names) {
    const marker = fs.readFileSync(path.join(recovery.dir, name), "utf8");
    assert.doesNotMatch(marker, /private|hidden|prompt|session_key|attachments|conversation_url|response|depends_on|item_id/);
  }
  fs.writeFileSync(path.join(recovery.dir, "gw_corrupt_aaaaaa.json"), "{");
  const messages = [
    { id: 1, method: "initialize", params: {
      protocolVersion: "2025-03-26", capabilities: {}, clientInfo: { name: "restart", version: "1" },
    } },
    { method: "notifications/initialized", params: {} },
    { id: 2, method: "tools/call", params: { name: "gemini_web_task_status", arguments: {} } },
    { id: 3, method: "tools/call", params: { name: "gemini_web_task_status", arguments: { batch_id } } },
  ];
  const restarted = spawnSync(process.execPath, ["index.mjs"], {
    ...options, input: messages.map((m) => JSON.stringify({ jsonrpc: "2.0", ...m })).join("\n") + "\n",
  });
  assert.equal(restarted.status, 0, restarted.stderr);
  const reply = restarted.stdout.trim().split("\n").map((line) => JSON.parse(line)).find((r) => r.id === 2);
  const report = JSON.parse(reply.result.content[0].text);
  assert.equal(report.running_count + report.queued_count, 0);
  assert.deepEqual(report.tasks.map((t) => t.task_id).sort(), [...ids].sort());
  const group = restarted.stdout.trim().split("\n").map(line => JSON.parse(line)).find(r => r.id === 3);
  const batch = JSON.parse(group.result.content[0].text);
  assert.equal(batch.status, "interrupted");
  assert.equal(batch.ok, false);
  assert.equal(batch.counts.interrupted, 2);
  assert.deepEqual(batch.tasks.map(t => t.task_id), ids.slice(2));
  assert.deepEqual(batch.tasks.map(t => t.batch_index), [1, 2]);
  assert.equal(batch.batch_size, 2);
  assert.equal(batch.partial, false);
  assert.deepEqual(report.tasks.map((t) => t.phase).sort(), ["queued", "queued", "submitting", "waiting_dependencies"]);
  for (const task of report.tasks) {
    assert.equal(task.status, "interrupted");
    assert.equal(task.error, "SERVER_INTERRUPTED");
  }
});

test("interrupted groups retain their order, survive missing siblings and never split at the cap", t => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "collab-groups-"));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const recovery = new TaskRecovery(path.join(dir, "sessions.json"));
  fs.mkdirSync(recovery.dir);
  const ended = spawnSync(process.execPath, ["-e", ""], { windowsHide: true });
  assert.equal(ended.status, 0);
  const batch_id = "gwb_" + randomUUID();
  const write = (n, meta) => {
    const time = new Date(n * 1000).toISOString();
    const task_id = "gw_" + n + "_abc123";
    fs.writeFileSync(path.join(recovery.dir, task_id + ".json"), JSON.stringify({
      task_id, pid: ended.pid, phase: "queued", created_at: time, updated_at: time, started_at: null, ...meta,
    }));
  };
  write(1, { batch_id, batch_index: 1, batch_size: 3 });
  write(2, {});
  write(3, { batch_id, batch_index: 3, batch_size: 3 });
  const group = recovery.interrupted(2);
  assert.deepEqual(group.map(t => t.batch_index), [1, 3]);
  assert.equal(summarizeBatch(group).partial, true);
  write(4, { batch_id: "sensitive", batch_index: 1, batch_size: 2 });
  const retained = recovery.interrupted(2);
  assert.equal(retained.length, 1);
  assert.equal(retained[0].batch_id, undefined);
  assert.equal(fs.readdirSync(recovery.dir).length, 1);
  write(5, { batch_id, batch_index: 1, batch_size: 2 });
  write(6, { batch_id, batch_index: 1, batch_size: 2 });
  assert.ok(recovery.interrupted(30).every(t => !t.batch_id));
});
