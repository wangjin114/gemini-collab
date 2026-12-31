import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import crypto from "node:crypto";
import { TaskRecovery } from "./task-recovery.mjs";
import { acquireDirectoryLock } from "./directory-lock.mjs";

const SESSIONS_FILE =
  process.env.GEMINI_EDGE_SESSIONS_FILE ||
  path.join(os.homedir(), ".gemini", "edge-gemini-sessions.json");

const MAX_TASKS_RETAINED = 30;
const tasks = new Map();
const taskListeners = new Map();
const recovery = new TaskRecovery(SESSIONS_FILE);
let recoveryWarning = null;

export function subscribeTaskProgress(taskId, listener) {
  if (!taskId || typeof listener !== "function") return () => {};
  let set = taskListeners.get(taskId);
  if (!set) {
    set = new Set();
    taskListeners.set(taskId, set);
  }
  set.add(listener);
  return () => {
    set.delete(listener);
    if (!set.size) taskListeners.delete(taskId);
  };
}

function notifyTaskListeners(task) {
  const set = taskListeners.get(task.task_id);
  if (!set?.size) return;
  for (const listener of [...set]) {
    try { listener(task); } catch {}
  }
  if (task.finished_ms != null) taskListeners.delete(task.task_id);
}

export function recoverInterruptedTasks() {
  try {
    for (const item of recovery.history(MAX_TASKS_RETAINED)) {
      if (!tasks.has(item.task_id)) {
        const msg = item.conversation_url || item.session_key
          ? "Task finished in a previous MCP process. Reply text is not cached on disk. Call gemini_web_read_chat on this account with conversation_url or session_key without resending."
          : "Task finished in a previous MCP process. Reply text is not cached on disk. Check this account's chat history before retrying. Do not resend automatically.";
        tasks.set(item.task_id, {
          ...item,
          started_ms: Date.parse(item.created_at),
          finished_ms: Date.parse(item.finished_at || item.updated_at),
          response: null,
          response_cached: false,
          recovered_from_history: true,
          prompt_preview: "",
          queue_position: null,
          message: msg,
        });
      }
    }
    for (const item of recovery.interrupted(MAX_TASKS_RETAINED)) {
      if (tasks.has(item.task_id)) {
        // Terminal receipt won a crash-window collision; remove stale active marker.
        try { recovery.finish(item.task_id); } catch {}
        continue;
      }
      tasks.set(item.task_id, {
        ...item, started_ms: Date.parse(item.created_at), finished_ms: Date.parse(item.updated_at),
        response: "", response_chars: 0, queue_position: null,
      });
    }
  } catch {
    recoveryWarning = "TASK_RECOVERY_READ_FAILED";
  }
}

function pruneHistory() {
  // Retain or evict a batch as one unit, including early siblings of a slow task.
  const groups = new Map();
  for (const task of tasks.values()) {
    const key = task.batch_id ?? task.task_id;
    if (!groups.has(key)) groups.set(key, { last: 0, ids: [] });
    const group = groups.get(key);
    group.ids.push(task.task_id);
    group.last = Math.max(group.last, task.finished_ms ?? Infinity);
  }
  let retained = 0;
  for (const group of [...groups.values()].reverse().sort((a, b) => b.last - a.last)) {
    if (!Number.isFinite(group.last)) continue;
    retained += group.ids.length;
    if (retained > MAX_TASKS_RETAINED) for (const id of group.ids) tasks.delete(id);
  }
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
  const tmp = `${SESSIONS_FILE}.tmp.${process.pid}`;
  let created = false;
  try {
    const fd = fs.openSync(tmp, "wx", 0o600);
    created = true;
    try {
      fs.writeFileSync(fd, JSON.stringify(data, null, 2), "utf8");
    } finally {
      fs.closeSync(fd);
    }
    fs.renameSync(tmp, SESSIONS_FILE);
  } catch {
    if (created) try { fs.unlinkSync(tmp); } catch {}
    throw new Error("SESSION_WRITE_FAILED");
  }
}

async function mutateSessions(change) {
  try {
    const release = await acquireDirectoryLock(SESSIONS_FILE + ".lock", 3000);
    if (!release) throw new Error("SESSION_BUSY");
    try {
      return change(loadSessionsRaw());
    } finally {
      await release();
    }
  } catch (err) {
    if (["SESSION_CHANGED", "SESSION_READ_FAILED", "SESSION_BUSY"].includes(err.message)) throw err;
    throw new Error("SESSION_WRITE_FAILED");
  }
}

export function getSession(sessionKey) {
  if (!sessionKey) return null;
  const all = loadSessionsRaw();
  return Object.hasOwn(all, String(sessionKey)) ? all[String(sessionKey)] : null;
}

export function upsertSession(sessionKey, patch, { expectedUrl, increment = false } = {}) {
  if (!sessionKey) return null;
  const key = String(sessionKey);
  return mutateSessions(all => {
    const prev = all[key] || { turns: 0 };
    const current = prev.conversation_url ?? null;
    if (expectedUrl !== undefined && current !== expectedUrl && current !== patch.conversation_url) {
      throw new Error("SESSION_CHANGED");
    }
    const next = { ...prev, ...patch, updated_at: new Date().toISOString() };
    if (increment) next.turns = (current === patch.conversation_url ? prev.turns || 0 : 0) + 1;
    all[key] = next;
    saveSessionsRaw(all);
    return next;
  });
}

export function clearSession(sessionKey, expectedUrl) {
  if (!sessionKey) return false;
  const key = String(sessionKey);
  return mutateSessions(all => {
    if (!Object.hasOwn(all, key)) return false;
    if (expectedUrl !== undefined && (all[key]?.conversation_url ?? null) !== expectedUrl) {
      throw new Error("SESSION_CHANGED");
    }
    delete all[key];
    saveSessionsRaw(all);
    return true;
  });
}

export function listSessions() {
  return loadSessionsRaw();
}

function sanitizeSessionEntry(entry) {
  if (!entry || typeof entry !== "object") return entry;
  const { project_scope, session_alias, ...publicFields } = entry;
  return publicFields;
}

export function listScopedSessions(project = null) {
  const all = loadSessionsRaw();
  const sessions = Object.create(null);
  let projectScopedCount = 0;
  for (const key of Object.keys(all)) {
    const entry = all[key];
    const isProjectKey = key.startsWith("project:");
    if (isProjectKey) projectScopedCount++;
    if (!project) {
      if (!isProjectKey) sessions[key] = sanitizeSessionEntry(entry);
      continue;
    }
    if (!isProjectKey) continue;
    if (entry?.project_scope === project.scope) {
      const alias = typeof entry.session_alias === "string" && entry.session_alias
        ? entry.session_alias
        : key === project.defaultKey ? "default" : null;
      if (alias) sessions[alias] = sanitizeSessionEntry(entry);
    } else if (!entry?.project_scope && key === project.defaultKey) {
      sessions.default = sanitizeSessionEntry(entry);
    }
  }
  return { sessions, project_scoped_count: projectScopedCount };
}

export function createTask(meta = {}, batch) {
  const now = Date.now();
  const id = `gw_${now.toString(36)}_${crypto
    .randomBytes(3)
    .toString("hex")}`;
  const task = {
    task_id: id,
    status: "queued",
    phase: batch?.depends_on.length ? "waiting_dependencies" : "queued",
    ...(meta.result_check ? { result_check: meta.result_check } : {}),
    ...batch,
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
    if (t.status === "completed" || t.status === "cancelled") {
      t.wait_reason = null;
      t.slow_response = false;
      t.no_text_change_ms = 0;
    }
    t.finished_ms = Date.now();
    t.queue_position = null;
    t.phase = t.status;
    pruneHistory();
  }
  if (t.track) {
    try {
      if (t.finished_ms != null) {
        // Persist terminal receipt BEFORE deleting the active marker so a crash
        // between the two operations never drops the task across restarts.
        recovery.saveHistory(t, MAX_TASKS_RETAINED);
        recovery.finish(t.task_id);
      } else if (patch.phase) {
        recovery.save(t);
      }
    } catch {
      t.recovery_warning = "TASK_RECOVERY_WRITE_FAILED";
    }
  }
  notifyTaskListeners(t);
  return t;
}

// Called only while reserving a batch, before any worker or poller can see it.
// A rejected request must not displace history or leave a prompt preview.
export function discardReservation(task) {
  if (!task.batch_id || task.donePromise || task.status !== "queued" || tasks.get(task.task_id) !== task) return;
  tasks.delete(task.task_id);
  try { recovery.finish(task.task_id); }
  catch { recoveryWarning = "TASK_RECOVERY_WRITE_FAILED"; }
}

export function getBatch(batchId) {
  if (typeof batchId !== "string" || !batchId) return [];
  return Array.from(tasks.values())
    .filter(t => t.batch_id === batchId)
    .sort((a, b) => (a.batch_index ?? 0) - (b.batch_index ?? 0));
}

export function getTask(taskId) {
  return tasks.get(taskId) || null;
}

// The router needs ownership and progress, never previews, URLs or replies.
export function taskRefs({ task_id, batch_id } = {}) {
  const matches = task_id ? [getTask(task_id)].filter(Boolean)
    : batch_id ? getBatch(batch_id) : Array.from(tasks.values());
  return matches.map(({ task_id, batch_id, batch_index, batch_size, status, phase, created_at, response_chars }) =>
    ({ task_id, batch_id, batch_index, batch_size, status, phase, created_at, response_chars }));
}

export function serializeTask(t, { includeResponse = true, includeDetails = true } = {}) {
  if (!t) return null;
  const out = {
    task_id: t.task_id,
    ...(t.batch_id && { batch_id: t.batch_id, batch_index: t.batch_index, batch_size: t.batch_size,
      item_id: t.item_id, depends_on: t.depends_on }),
    ...(t.result_check && { result_check: t.result_check }),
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
    ui_mode: t.ui_mode,
    thinking_level: t.thinking_level,
    input_method: t.input_method,
    timing: t.timing,
    reconnect_count: t.reconnect_count ?? 0,
    fallback_used: t.fallback_used,
    conversation_url: t.conversation_url,
    prompt_preview: t.prompt_preview,
    response_chars: t.response_chars,
    waiting_ms: t.waiting_ms ?? 0,
    no_text_change_ms: t.no_text_change_ms ?? 0,
    is_generating: Boolean(t.is_generating),
    timeout_reached: Boolean(t.timeout_reached),
    slow_response: Boolean(t.slow_response),
    wait_reason: t.wait_reason ?? null,
    ...(t.stream_diagnostics ? { stream_diagnostics: t.stream_diagnostics } : {}),
    ...(t.recovered_from_history ? { recovered_from_history: true, response_cached: false } : {}),
    error: t.error,
    message: t.message,
  };
  if (includeDetails) Object.assign(out, t.details);
  if (includeResponse) {
    out.response = t.recovered_from_history ? null : t.response;
  }
  return out;
}

export function listTaskSummaries() {
  return Array.from(tasks.values())
    .sort((a, b) => b.started_ms - a.started_ms)
    .map((t) => serializeTask(t, { includeResponse: false, includeDetails: false }));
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
