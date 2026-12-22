import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import crypto from "node:crypto";
import { TaskRecovery } from "./task-recovery.mjs";

const SESSIONS_FILE =
  process.env.GEMINI_EDGE_SESSIONS_FILE ||
  path.join(os.homedir(), ".gemini", "edge-gemini-sessions.json");

const MAX_TASKS_RETAINED = 30;
const tasks = new Map();
const recovery = new TaskRecovery(SESSIONS_FILE);
let recoveryWarning = null;

export function recoverInterruptedTasks() {
  try {
    for (const item of recovery.interrupted(MAX_TASKS_RETAINED)) {
      if (!tasks.has(item.task_id)) tasks.set(item.task_id, {
        ...item, started_ms: Date.parse(item.created_at), finished_ms: Date.parse(item.updated_at),
        response: "", response_chars: 0, queue_position: null,
      });
    }
  } catch {
    recoveryWarning = "TASK_RECOVERY_READ_FAILED";
  }
}

function pruneHistory() {
  const finished = Array.from(tasks.values())
    .filter((task) => task.finished_ms != null)
    .sort((a, b) => b.finished_ms - a.finished_ms);
  for (const record of finished.slice(MAX_TASKS_RETAINED)) tasks.delete(record.task_id);
}

function loadSessionsRaw() {
  try {
    const raw = fs.readFileSync(SESSIONS_FILE, "utf8");
    const parsed = JSON.parse(raw);
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
      throw new Error("Invalid session data");
    }
    return Object.assign(Object.create(null), parsed);
  } catch (err) {
    if (err.code === "ENOENT") return Object.create(null);
    throw new Error("SESSION_READ_FAILED");
  }
}

function saveSessionsRaw(data) {
  try {
    fs.mkdirSync(path.dirname(SESSIONS_FILE), { recursive: true });
    const tmp = `${SESSIONS_FILE}.tmp.${process.pid}`;
    fs.writeFileSync(tmp, JSON.stringify(data, null, 2), "utf8");
    fs.renameSync(tmp, SESSIONS_FILE);
  } catch {
    throw new Error("SESSION_WRITE_FAILED");
  }
}

export function getSession(sessionKey) {
  if (!sessionKey) return null;
  const all = loadSessionsRaw();
  return Object.hasOwn(all, String(sessionKey)) ? all[String(sessionKey)] : null;
}

export function upsertSession(sessionKey, patch) {
  if (!sessionKey) return null;
  const key = String(sessionKey);
  const all = loadSessionsRaw();
  const prev = all[key] || { turns: 0 };
  const next = {
    ...prev,
    ...patch,
    updated_at: new Date().toISOString(),
  };
  all[key] = next;
  saveSessionsRaw(all);
  return next;
}

export function clearSession(sessionKey) {
  if (!sessionKey) return false;
  const key = String(sessionKey);
  const all = loadSessionsRaw();
  if (Object.hasOwn(all, key)) {
    delete all[key];
    saveSessionsRaw(all);
    return true;
  }
  return false;
}

export function listSessions() {
  return loadSessionsRaw();
}

export function createTask(meta = {}) {
  const now = Date.now();
  const id = `gw_${now.toString(36)}_${crypto
    .randomBytes(3)
    .toString("hex")}`;
  const task = {
    task_id: id,
    status: "queued",
    phase: "queued",
    priority: meta.priority || "normal",
    queue_position: null,
    started_at: null,
    finished_ms: null,
    track: Boolean(meta.track),
    created_at: new Date(now).toISOString(),
    updated_at: new Date(now).toISOString(),
    started_ms: now,
    session_key: meta.session_key || null,
    preset: meta.preset || null,
    requested_model: meta.model || null,
    requested_thinking: meta.thinking_level || null,
    effective_model: null,
    fallback_used: false,
    conversation_url: meta.conversation_url || null,
    prompt_preview: String(meta.prompt || "").slice(0, 140),
    response: "",
    response_chars: 0,
    error: null,
    message: meta.message || "",
    cancelRequested: false,
    donePromise: null,
  };

  if (task.track) {
    try {
      recovery.save(task);
    } catch {
      throw new Error("TASK_RECOVERY_WRITE_FAILED");
    }
  }
  tasks.set(id, task);
  return task;
}

export function updateTask(taskId, patch) {
  const t = tasks.get(taskId);
  if (!t || t.finished_ms != null) return t || null;
  Object.assign(t, patch, { updated_at: new Date().toISOString() });
  if (t.status !== "queued" && t.status !== "running") {
    t.is_generating = false;
    t.finished_ms = Date.now();
    t.queue_position = null;
    t.phase = t.status;
    pruneHistory();
  }
  if (t.track) {
    try {
      if (t.finished_ms != null) recovery.finish(t.task_id);
      else if (patch.phase) recovery.save(t);
    } catch {
      t.recovery_warning = "TASK_RECOVERY_WRITE_FAILED";
    }
  }
  return t;
}

export function getTask(taskId) {
  return tasks.get(taskId) || null;
}

export function serializeTask(t, { includeResponse = true } = {}) {
  if (!t) return null;
  const out = {
    task_id: t.task_id,
    status: t.status,
    created_at: t.created_at,
    updated_at: t.updated_at,
    phase: t.phase,
    priority: t.priority,
    queue_position: t.queue_position,
    started_at: t.started_at,
    elapsed_ms: (t.finished_ms ?? Date.now()) - t.started_ms,
    queued_ms: (t.started_at ? Date.parse(t.started_at) : t.finished_ms ?? Date.now()) - t.started_ms,
    recovery_warning: t.recovery_warning,
    session_key: t.session_key,
    preset: t.preset,
    requested_model: t.requested_model,
    requested_thinking: t.requested_thinking,
    effective_model: t.effective_model,
    fallback_used: t.fallback_used,
    conversation_url: t.conversation_url,
    prompt_preview: t.prompt_preview,
    response_chars: t.response_chars,
    waiting_ms: t.waiting_ms ?? 0,
    is_generating: Boolean(t.is_generating),
    timeout_reached: Boolean(t.timeout_reached),
    slow_response: Boolean(t.slow_response),
    error: t.error,
    message: t.message,
  };
  if (includeResponse) {
    out.response = t.response;
  }
  return out;
}

export function listTaskSummaries() {
  return Array.from(tasks.values())
    .sort((a, b) => b.started_ms - a.started_ms)
    .map((t) => serializeTask(t, { includeResponse: false }));
}

export function countRunningTasks() {
  let n = 0;
  for (const t of tasks.values()) {
    if (t.status === "running") n++;
  }
  return n;
}

export function queueSummary() {
  let queued_count = 0;
  for (const task of tasks.values()) if (task.status === "queued") queued_count++;
  return { running_count: countRunningTasks(), queued_count, recovery_warning: recoveryWarning };
}
