import fs from "node:fs";
import path from "node:path";
import { spawnSync } from "node:child_process";
import { randomBytes, randomUUID } from "node:crypto";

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

// Each active task owns one small marker. Never serialize request arguments,
// previews, session keys, URLs, error details or responses to this directory.
export class TaskRecovery {
  constructor(sessionsFile) {
    this.dir = path.resolve(sessionsFile) + ".tasks";
  }

  #checkDir() {
    if (!fs.lstatSync(this.dir).isDirectory()) throw new Error("Invalid task directory");
  }

  #file(id) {
    if (!idPattern.test(id)) throw new Error("Invalid task ID");
    return path.join(this.dir, id + ".json");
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
    this.#checkDir();
    fs.rmSync(this.#file(id), { force: true });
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
