import fs from "node:fs";
import path from "node:path";
import { spawnSync } from "node:child_process";
import { randomBytes, randomUUID } from "node:crypto";
import { geminiPath, isChat } from "./browser-safety.mjs";

export const PROCESS_OWNER_ID = randomBytes(8).toString("hex");
export const PROCESS_STARTED_MS = Date.now() - Math.round(process.uptime() * 1000);

const ownerIdPattern = /^[0-9a-f]{16}$/;
const idPattern = /^gw_[a-z0-9]+_[0-9a-f]{6}$/;
const batchPattern = /^gwb_[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;
function batchFields({ batch_id, batch_index, batch_size }) {
  if (typeof batch_id !== "string" || !batchPattern.test(batch_id) ||
      !Number.isInteger(batch_size) || batch_size < 2 || batch_size > 10 ||
      !Number.isInteger(batch_index) || batch_index < 1 || batch_index > batch_size) return {};
  return { batch_id, batch_index, batch_size };
}
const stages = new Set(["queued", "waiting_dependencies", "preparing", "connecting", "uploading", "typing", "submitting", "waiting", "reconnecting"]);
const terminalStatuses = new Set(["completed", "failed", "cancelled", "login_required", "skipped"]);
const errorCodePattern = /^[A-Z0-9_]{1,64}$/;

function isIsoTimestamp(value) {
  return typeof value === "string" && !Number.isNaN(Date.parse(value)) && new Date(value).toISOString() === value;
}

function sanitizeConversationUrl(url) {
  if (typeof url !== "string" || !isChat(url)) return null;
  const p = geminiPath(url);
  return p ? "https://gemini.google.com" + p : null;
}

function sanitizeSessionKey(key) {
  if (typeof key !== "string") return null;
  const trimmed = key.trim();
  if (!trimmed || trimmed.length > 256 || /[\r\n\0]/.test(trimmed)) return null;
  return trimmed;
}

function sanitizeModelLabel(value) {
  if (typeof value !== "string") return null;
  const trimmed = value.trim();
  if (!trimmed || trimmed.length > 60 || /[\r\n\0]/.test(trimmed)) return null;
  return trimmed;
}

function sanitizeErrorCode(value) {
  return typeof value === "string" && errorCodePattern.test(value) ? value : null;
}

function sanitizeUiMode(value) {
  return value === "task" || value === "chat" ? value : null;
}

function assertSafeDir(dir) {
  const st = fs.lstatSync(dir);
  if (st.isSymbolicLink() || !st.isDirectory()) throw new Error("Invalid task directory");
}

function hasSafeDirEntry(dir, specificId) {
  const st = fs.lstatSync(dir, { throwIfNoEntry: false });
  if (!st) return false;
  if (st.isSymbolicLink() || !st.isDirectory()) throw new Error("Invalid task directory");
  if (specificId) {
    const file = path.join(dir, specificId + ".json");
    const fst = fs.lstatSync(file, { throwIfNoEntry: false });
    return Boolean(fst && !fst.isSymbolicLink() && fst.isFile());
  }
  return fs.readdirSync(dir).some(name => name.endsWith(".json"));
}

// Fast cold-discovery check for AccountRouter without spawning idle workers.
export function hasCandidateDiskTask(sessionsFile, { task_id } = {}) {
  const resolved = path.resolve(sessionsFile);
  if (task_id != null) {
    if (typeof task_id !== "string" || !idPattern.test(task_id)) return false;
    return hasSafeDirEntry(resolved + ".tasks", task_id) || hasSafeDirEntry(resolved + ".history", task_id);
  }
  return hasSafeDirEntry(resolved + ".tasks", null) || hasSafeDirEntry(resolved + ".history", null);
}

export function ownerExited(pid, { owner, isPidAlive } = {}) {
  if (!Number.isSafeInteger(pid) || pid <= 0) return false;
  let alive;
  if (typeof isPidAlive === "function") {
    alive = Boolean(isPidAlive(pid));
  } else {
    try {
      process.kill(pid, 0);
      alive = true;
    } catch (err) {
      if (err.code === "ESRCH") return true;
      alive = true;
    }
  }
  if (!alive) return true;
  // Only one live process can hold process.pid. A valid foreign owner token
  // on our own PID proves the previous owner exited and Windows recycled it.
  if (pid === process.pid && typeof owner === "string" && ownerIdPattern.test(owner) && owner !== PROCESS_OWNER_ID) {
    return true;
  }
  return false;
}

export function probeWindowsLivePids(pids, timeoutMs = 15000) {
  const unique = [...new Set(pids.filter(pid => Number.isSafeInteger(pid) && pid > 0))];
  const results = new Map();
  if (!unique.length || process.platform !== "win32") return results;
  const script = [
    `$ids = @(${unique.join(",")})`,
    "$out = @()",
    "foreach ($id in $ids) {",
    "  try { $p = [System.Diagnostics.Process]::GetProcessById($id) }",
    "  catch [System.ArgumentException] { $out += [pscustomobject]@{ pid = $id; state = 'exited' }; continue }",
    "  catch { $out += [pscustomobject]@{ pid = $id; state = 'unknown' }; continue }",
    "  try {",
    "    $ms = [DateTimeOffset]::new($p.StartTime.ToUniversalTime()).ToUnixTimeMilliseconds()",
    "    $out += [pscustomobject]@{ pid = $id; state = 'alive'; name = [string]$p.ProcessName; startMs = $ms }",
    "  } catch {",
    "    $out += [pscustomobject]@{ pid = $id; state = 'unknown' }",
    "  }",
    "}",
    "if ($out.Count -gt 0) { $out | ConvertTo-Json -Compress }",
  ].join("\n");
  try {
    const res = spawnSync("powershell.exe", ["-NoProfile", "-NonInteractive", "-Command", script], {
      encoding: "utf8", windowsHide: true, timeout: timeoutMs,
    });
    if (res.status !== 0 || !res.stdout?.trim()) return results;
    const parsed = JSON.parse(res.stdout.trim());
    for (const item of Array.isArray(parsed) ? parsed : [parsed]) {
      if (item && Number.isSafeInteger(item.pid)) results.set(item.pid, item);
    }
  } catch {
    // Unknown live PID ownership is never reclaimed on probe errors.
  }
  return results;
}

function recycledForeignPid(data, mtimeMs, info) {
  if (!info || info.state === "unknown") return false;
  if (info.state === "exited") return true;
  if (info.state !== "alive") return false;
  if (typeof info.name === "string" && info.name.toLowerCase() !== "node") return true;
  if (!Number.isSafeInteger(info.startMs)) return false;
  const updatedMs = Date.parse(data.updated_at);
  const startedAfterWrite = info.startMs > Math.floor(mtimeMs) + 10 && info.startMs > updatedMs + 10;
  const startedAfterOwner = !Number.isSafeInteger(data.pid_started_ms) || info.startMs > data.pid_started_ms + 50;
  return startedAfterWrite && startedAfterOwner;
}

// Each active task owns one small marker in .tasks/. Never serialize request
// arguments, previews, session keys, URLs, error details or responses there.
// Terminal metadata receipts live separately in .history/ without prompts or replies.
export class TaskRecovery {
  constructor(sessionsFile) {
    const resolved = path.resolve(sessionsFile);
    this.dir = resolved + ".tasks";
    this.historyDir = resolved + ".history";
  }

  #checkDir(dir = this.dir) {
    assertSafeDir(dir);
  }

  #file(id, dir = this.dir) {
    if (!idPattern.test(id)) throw new Error("Invalid task ID");
    return path.join(dir, id + ".json");
  }

  save(task) {
    fs.mkdirSync(this.dir, { recursive: true, mode: 0o700 });
    this.#checkDir();
    const file = this.#file(task.task_id);
    const tmp = file + "." + randomUUID() + ".tmp";
    const marker = {
      task_id: task.task_id, pid: process.pid, owner: PROCESS_OWNER_ID, pid_started_ms: PROCESS_STARTED_MS,
      phase: task.phase,
      ...batchFields(task), // Never persist caller-supplied item IDs or dependency names.
      created_at: task.created_at, started_at: task.started_at, updated_at: task.updated_at,
    };
    fs.writeFileSync(tmp, JSON.stringify(marker), { flag: "wx", mode: 0o600 });
    try {
      fs.renameSync(tmp, file);
    } catch (err) {
      fs.rmSync(tmp, { force: true });
      throw err;
    }
  }

  finish(id) {
    if (!fs.existsSync(this.dir)) return;
    this.#checkDir(this.dir);
    fs.rmSync(this.#file(id, this.dir), { force: true });
  }

  saveHistory(task, limit = 30) {
    if (!task || !idPattern.test(task.task_id) || !terminalStatuses.has(task.status)) return;
    fs.mkdirSync(this.historyDir, { recursive: true, mode: 0o700 });
    this.#checkDir(this.historyDir);
    const file = this.#file(task.task_id, this.historyDir);
    const tmp = file + "." + randomUUID() + ".tmp";
    const finishedAt = Number.isFinite(task.finished_ms)
      ? new Date(task.finished_ms).toISOString()
      : isIsoTimestamp(task.updated_at) ? task.updated_at : new Date().toISOString();
    const createdAt = isIsoTimestamp(task.created_at) ? task.created_at : finishedAt;
    const updatedAt = isIsoTimestamp(task.updated_at) ? task.updated_at : finishedAt;
    const startedAt = isIsoTimestamp(task.started_at) ? task.started_at : null;
    const receipt = {
      task_id: task.task_id,
      status: task.status,
      phase: task.status,
      error: sanitizeErrorCode(task.error),
      ...batchFields(task),
      created_at: createdAt,
      started_at: startedAt,
      updated_at: updatedAt,
      finished_at: finishedAt,
      response_chars: Number.isSafeInteger(task.response_chars) && task.response_chars >= 0 ? task.response_chars : 0,
      effective_model: sanitizeModelLabel(task.effective_model),
      ui_mode: sanitizeUiMode(task.ui_mode),
      conversation_url: sanitizeConversationUrl(task.conversation_url),
      session_key: sanitizeSessionKey(task.session_key),
    };
    fs.writeFileSync(tmp, JSON.stringify(receipt), { flag: "wx", mode: 0o600 });
    try {
      fs.renameSync(tmp, file);
    } catch (err) {
      fs.rmSync(tmp, { force: true });
      throw err;
    }
    this.history(limit);
  }

  history(limit = 30) {
    if (!fs.existsSync(this.historyDir)) return [];
    this.#checkDir(this.historyDir);
    const records = [];
    for (const entry of fs.readdirSync(this.historyDir, { withFileTypes: true })) {
      const id = path.basename(entry.name, ".json");
      if (!entry.isFile() || !idPattern.test(id) || entry.name !== id + ".json") continue;
      try {
        const file = this.#file(id, this.historyDir);
        const stat = fs.lstatSync(file);
        if (stat.isSymbolicLink() || !stat.isFile() || stat.nlink !== 1 || stat.size > 4096) continue;
        const data = JSON.parse(fs.readFileSync(file, "utf8"));
        if (data.task_id !== id || !terminalStatuses.has(data.status)) continue;
        const { created_at, started_at, updated_at, finished_at } = data;
        if (!isIsoTimestamp(created_at) || !isIsoTimestamp(updated_at) ||
            (started_at !== null && !isIsoTimestamp(started_at)) ||
            (finished_at !== undefined && !isIsoTimestamp(finished_at))) continue;
        records.push({
          task_id: id,
          status: data.status,
          phase: data.status,
          error: sanitizeErrorCode(data.error),
          ...batchFields(data),
          created_at,
          started_at,
          updated_at,
          finished_at: finished_at ?? updated_at,
          response_chars: Number.isSafeInteger(data.response_chars) && data.response_chars >= 0 ? data.response_chars : 0,
          effective_model: sanitizeModelLabel(data.effective_model),
          ui_mode: sanitizeUiMode(data.ui_mode),
          conversation_url: sanitizeConversationUrl(data.conversation_url),
          session_key: sanitizeSessionKey(data.session_key),
          recovered_from_history: true,
          response_cached: false,
        });
      } catch {
        // One corrupt receipt must not prevent loading other history records.
      }
    }
    records.sort((a, b) => (b.finished_at || b.updated_at).localeCompare(a.finished_at || a.updated_at));
    const groups = new Map();
    for (const record of records) {
      const key = record.batch_id ?? record.task_id;
      if (!groups.has(key)) groups.set(key, []);
      groups.get(key).push(record);
    }
    const retained = [];
    let evicting = false;
    for (const group of groups.values()) {
      if (group[0].batch_id) {
        if (new Set(group.map(t => t.batch_index)).size !== group.length ||
            group.some(t => t.batch_size !== group[0].batch_size)) {
          for (const t of group) {
            delete t.batch_id;
            delete t.batch_size;
            delete t.batch_index;
          }
        } else {
          group.sort((a, b) => a.batch_index - b.batch_index);
        }
      }
      if (!evicting && (retained.length === 0 || retained.length + group.length <= limit)) {
        retained.push(...group);
      } else {
        // Once a newer group exceeds the cap, evict all older groups too so
        // strict recency order is preserved without keeping stale single items.
        evicting = true;
        for (const record of group) fs.rmSync(this.#file(record.task_id, this.historyDir), { force: true });
      }
    }
    return retained;
  }

  interrupted(limit, { platform = process.platform, isPidAlive, probeLivePids = probeWindowsLivePids } = {}) {
    if (!fs.existsSync(this.dir)) return [];
    this.#checkDir();
    const records = [];
    const liveForeign = [];
    const toRecord = (id, data) => ({
      task_id: id, created_at: data.created_at, started_at: data.started_at, updated_at: data.updated_at,
      phase: data.phase, ...batchFields(data),
      status: "interrupted", error: "SERVER_INTERRUPTED",
      message: "Previous server exited. Check Gemini history before retrying. No automatic replay.",
    });
    for (const entry of fs.readdirSync(this.dir, { withFileTypes: true })) {
      const id = path.basename(entry.name, ".json");
      if (!entry.isFile() || !idPattern.test(id) || entry.name !== id + ".json") continue;
      try {
        const file = this.#file(id);
        const stat = fs.lstatSync(file);
        if (!stat.isFile() || stat.size > 1024) continue;
        const data = JSON.parse(fs.readFileSync(file, "utf8"));
        if (data.task_id !== id || !stages.has(data.phase)) continue;
        const { created_at, started_at, updated_at } = data;
        if (![created_at, updated_at, ...(started_at === null ? [] : [started_at])]
          .every((v) => typeof v === "string" && new Date(v).toISOString() === v)) continue;
        if (ownerExited(data.pid, { owner: data.owner, isPidAlive })) {
          records.push(toRecord(id, data));
        } else if (platform === "win32" && Number.isSafeInteger(data.pid) && data.pid > 0 && data.pid !== process.pid) {
          liveForeign.push({ id, data, mtimeMs: stat.mtimeMs });
        }
      } catch {
        // One incomplete record must not prevent recovery of other tasks.
      }
    }
    if (liveForeign.length) {
      const probed = probeLivePids(liveForeign.map(item => item.data.pid));
      for (const { id, data, mtimeMs } of liveForeign) {
        if (recycledForeignPid(data, mtimeMs, probed?.get?.(data.pid))) {
          records.push(toRecord(id, data));
        }
      }
    }
    records.sort((a, b) => b.updated_at.localeCompare(a.updated_at));
    // Order groups by their newest marker, not by the oldest sibling. A
    // corrupt grouping must not hide otherwise valid individual interruptions.
    const groups = new Map();
    for (const record of records) {
      const key = record.batch_id ?? record.task_id;
      if (!groups.has(key)) groups.set(key, []);
      groups.get(key).push(record);
    }
    const retained = [];
    for (const group of groups.values()) {
      if (group[0].batch_id) {
        if (new Set(group.map(t => t.batch_index)).size !== group.length ||
            group.some(t => t.batch_size !== group[0].batch_size)) {
          for (const t of group) {
            delete t.batch_id;
            delete t.batch_size;
            delete t.batch_index;
          }
        } else {
          group.sort((a, b) => a.batch_index - b.batch_index);
        }
      }
      if (retained.length + group.length <= limit) retained.push(...group);
      else for (const record of group) this.finish(record.task_id);
    }
    return retained;
  }
}
