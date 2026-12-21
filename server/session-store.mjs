import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import crypto from "node:crypto";

const SESSIONS_FILE =
  process.env.GEMINI_EDGE_SESSIONS_FILE ||
  path.join(os.homedir(), ".gemini", "edge-gemini-sessions.json");

const MAX_TASKS_RETAINED = 30;
const tasks = new Map();

function loadSessionsRaw() {
  try {
    if (!fs.existsSync(SESSIONS_FILE)) return {};
    const raw = fs.readFileSync(SESSIONS_FILE, "utf8");
    const parsed = JSON.parse(raw);
    return parsed && typeof parsed === "object" ? parsed : {};
  } catch {
    return {};
  }
}

function saveSessionsRaw(data) {
  try {
    fs.mkdirSync(path.dirname(SESSIONS_FILE), { recursive: true });
    const tmp = `${SESSIONS_FILE}.tmp.${process.pid}`;
    fs.writeFileSync(tmp, JSON.stringify(data, null, 2), "utf8");
    fs.renameSync(tmp, SESSIONS_FILE);
  } catch {
    // Non-fatal persistence error
  }
}

export function getSession(sessionKey) {
  if (!sessionKey) return null;
  const all = loadSessionsRaw();
  return all[String(sessionKey)] || null;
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
  if (key in all) {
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
  const id = `gw_${Date.now().toString(36)}_${crypto
    .randomBytes(3)
    .toString("hex")}`;
  const task = {
    task_id: id,
    status: "queued",
    created_at: new Date().toISOString(),
    updated_at: new Date().toISOString(),
    started_ms: Date.now(),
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
    message: "",
    cancelRequested: false,
    cancelHook: null,
    donePromise: null,
  };

  tasks.set(id, task);
  // Prune oldest completed tasks beyond retention cap
  if (tasks.size > MAX_TASKS_RETAINED) {
    for (const [k, v] of tasks) {
      if (tasks.size <= MAX_TASKS_RETAINED) break;
      if (v.status !== "running" && v.status !== "queued") {
        tasks.delete(k);
      }
    }
  }
  return task;
}

export function updateTask(taskId, patch) {
  const t = tasks.get(taskId);
  if (!t) return null;
  Object.assign(t, patch, { updated_at: new Date().toISOString() });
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
    elapsed_ms: Date.now() - t.started_ms,
    session_key: t.session_key,
    preset: t.preset,
    requested_model: t.requested_model,
    requested_thinking: t.requested_thinking,
    effective_model: t.effective_model,
    fallback_used: t.fallback_used,
    conversation_url: t.conversation_url,
    prompt_preview: t.prompt_preview,
    response_chars: t.response_chars,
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
    if (t.status === "running" || t.status === "queued") n++;
  }
  return n;
}
