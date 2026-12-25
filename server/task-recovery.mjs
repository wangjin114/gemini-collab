import fs from "node:fs";
import path from "node:path";
import { randomUUID } from "node:crypto";

const idPattern = /^gw_[a-z0-9]+_[0-9a-f]{6}$/;
const stages = new Set(["queued", "waiting_dependencies", "preparing", "connecting", "uploading", "typing", "submitting", "waiting", "reconnecting"]);

export function ownerExited(pid) {
  if (!Number.isSafeInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return false;
  } catch (err) {
    return err.code === "ESRCH";
  }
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
      task_id: task.task_id, pid: process.pid, phase: task.phase,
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

  interrupted(limit) {
    if (!fs.existsSync(this.dir)) return [];
    this.#checkDir();
    const records = [];
    for (const entry of fs.readdirSync(this.dir, { withFileTypes: true })) {
      const id = path.basename(entry.name, ".json");
      if (!entry.isFile() || !idPattern.test(id) || entry.name !== id + ".json") continue;
      try {
        const file = this.#file(id);
        if (fs.lstatSync(file).size > 1024) continue;
        const data = JSON.parse(fs.readFileSync(file, "utf8"));
        if (data.task_id !== id || !stages.has(data.phase) || !ownerExited(data.pid)) continue;
        const { phase, created_at, started_at, updated_at } = data;
        if (![created_at, updated_at, ...(started_at === null ? [] : [started_at])]
          .every((v) => typeof v === "string" && new Date(v).toISOString() === v)) continue;
        records.push({
          task_id: id, created_at, started_at, updated_at, phase,
          status: "interrupted", error: "SERVER_INTERRUPTED",
          message: "Previous server exited. Check Gemini history before retrying. No automatic replay.",
        });
      } catch {
        // One incomplete record must not prevent recovery of other tasks.
      }
    }
    records.sort((a, b) => b.updated_at.localeCompare(a.updated_at));
    for (const record of records.slice(limit)) this.finish(record.task_id);
    return records.slice(0, limit);
  }
}
