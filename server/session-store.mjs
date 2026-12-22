import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import crypto from "node:crypto";
import { TaskRecovery, ownerExited } from "./task-recovery.mjs";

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

// Publish a nonempty directory atomically. A contender can only remove the
// exact dead owner's marker, never a successor's lock or arbitrary contents.
const lockDir = SESSIONS_FILE + ".lock";
const transientLockErrors = new Set(["EPERM", "EACCES", "EBUSY"]);
function removeOwner(dir, owner) {
  fs.unlinkSync(path.join(dir, owner));
  fs.rmdirSync(dir);
}

async function releaseWriter(dir, owner) {
  // A sharing violation can happen after the marker has already gone.
  // Retry cleanup only, never the mutation or a successor's marker.
  let released = false;
  for (let attempt = 0; ; attempt++) {
    try {
      if (!released) {
        fs.unlinkSync(path.join(dir, owner));
        released = true;
      }
      fs.rmdirSync(dir);
      return;
    } catch (err) {
      if (released && ["ENOENT", "ENOTEMPTY", "EEXIST"].includes(err.code)) return;
      if (!transientLockErrors.has(err.code)) throw new Error("SESSION_WRITE_FAILED");
      if (attempt === 4) {
        if (released) return; // Empty directories are reclaimable by the next writer.
        throw new Error("SESSION_WRITE_FAILED");
      }
      await new Promise(resolve => setTimeout(resolve, 10 * 2 ** attempt));
    }
  }
}

function reapDeadWriter() {
  const stat = fs.lstatSync(lockDir, { throwIfNoEntry: false });
  if (!stat) return;
  if (!stat.isDirectory()) throw new Error("SESSION_WRITE_FAILED");
  const entries = fs.readdirSync(lockDir);
  if (!entries.length) return fs.rmdirSync(lockDir);
  const match = /^([1-9]\d*)-[0-9a-f]{16}$/.exec(entries[0]);
  if (!match || entries.length !== 1) throw new Error("SESSION_WRITE_FAILED");
  if (ownerExited(Number(match[1]))) removeOwner(lockDir, entries[0]);
}

async function mutateSessions(change) {
  const owner = process.pid + "-" + crypto.randomBytes(8).toString("hex");
  const staged = lockDir + "." + owner;
  let held = false;
  let stagedCreated = false;
  try {
    fs.mkdirSync(path.dirname(SESSIONS_FILE), { recursive: true });
    fs.mkdirSync(staged, { mode: 0o700 });
    stagedCreated = true;
    fs.writeFileSync(path.join(staged, owner), "", { flag: "wx", mode: 0o600 });
    const deadline = Date.now() + 3000;
    for (;;) {
      try {
        fs.renameSync(staged, lockDir);
        held = true;
        break;
      } catch (err) {
        if (!["EEXIST", "ENOTEMPTY"].includes(err.code) && !transientLockErrors.has(err.code)) throw err;
        try { reapDeadWriter(); }
        catch (race) {
          if (!["ENOENT", "ENOTEMPTY"].includes(race.code) && !transientLockErrors.has(race.code)) throw race;
        }
        if (Date.now() >= deadline) throw new Error("SESSION_BUSY");
        await new Promise(resolve => setTimeout(resolve, 10 + Math.random() * 20));
      }
    }
    return change(loadSessionsRaw());
  } catch (err) {
    if (["SESSION_CHANGED", "SESSION_READ_FAILED", "SESSION_BUSY"].includes(err.message)) throw err;
    throw new Error("SESSION_WRITE_FAILED");
  } finally {
    if (stagedCreated) await releaseWriter(held ? lockDir : staged, owner);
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

export function serializeTask(t, { includeResponse = true, includeDetails = true } = {}) {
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
    is_generating: Boolean(t.is_generating),
    timeout_reached: Boolean(t.timeout_reached),
    slow_response: Boolean(t.slow_response),
    error: t.error,
    message: t.message,
  };
  if (includeDetails) Object.assign(out, t.details);
  if (includeResponse) {
    out.response = t.response;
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
