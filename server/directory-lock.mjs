import fs from "node:fs";
import path from "node:path";
import crypto from "node:crypto";
import { ownerExited, PROCESS_OWNER_ID } from "./task-recovery.mjs";

// Publish a nonempty directory atomically. A contender can only remove the
// exact dead owner's marker, never a successor's lock or arbitrary contents.
const transientLockErrors = new Set(["EPERM", "EACCES", "EBUSY"]);
function removeOwner(dir, owner) {
  fs.unlinkSync(path.join(dir, owner));
  fs.rmdirSync(dir);
}

async function releaseOwner(dir, owner) {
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
      if (!transientLockErrors.has(err.code)) throw new Error("LOCK_FAILED");
      if (attempt === 4) {
        if (released) return; // Empty directories are reclaimable by the next writer.
        throw new Error("LOCK_FAILED");
      }
      await new Promise(resolve => setTimeout(resolve, 10 * 2 ** attempt));
    }
  }
}

function reapDeadWriter(lockDir) {
  const stat = fs.lstatSync(lockDir, { throwIfNoEntry: false });
  if (!stat) return true;
  if (!stat.isDirectory()) throw new Error("LOCK_FAILED");
  const entries = fs.readdirSync(lockDir);
  if (!entries.length) { fs.rmdirSync(lockDir); return true; }
  const match = /^([1-9]\d*)-[0-9a-f]{16}$/.exec(entries[0]);
  if (!match || entries.length !== 1) throw new Error("LOCK_FAILED");
  const pid = Number(match[1]);
  let ownerToken;
  if (pid === process.pid) {
    try {
      const file = path.join(lockDir, entries[0]);
      const st = fs.lstatSync(file);
      if (st.isFile() && st.size > 0 && st.size <= 64) {
        ownerToken = fs.readFileSync(file, "utf8").trim();
      }
    } catch {
      // Fall back to standard PID liveness when the marker disappears or cannot be read.
    }
  }
  if (!ownerExited(pid, { owner: ownerToken })) return false;
  removeOwner(lockDir, entries[0]);
  return true;
}

export async function acquireDirectoryLock(lockDir, waitMs = 0) {
  const owner = process.pid + "-" + crypto.randomBytes(8).toString("hex");
  const staged = lockDir + "." + owner;
  let held = false;
  let stagedCreated = false;
  try {
    fs.mkdirSync(path.dirname(lockDir), { recursive: true, mode: 0o700 });
    if (!fs.lstatSync(path.dirname(lockDir)).isDirectory()) throw new Error("LOCK_FAILED");
    fs.mkdirSync(staged, { mode: 0o700 });
    stagedCreated = true;
    fs.writeFileSync(path.join(staged, owner), PROCESS_OWNER_ID, { flag: "wx", mode: 0o600 });
    const deadline = Date.now() + waitMs;
    let retries = 0;
    for (;;) {
      try {
        fs.renameSync(staged, lockDir);
        held = true;
        break;
      } catch (err) {
        if (!["EEXIST", "ENOTEMPTY"].includes(err.code) && !transientLockErrors.has(err.code)) throw err;
        try {
          const removed = reapDeadWriter(lockDir);
          if (!waitMs && !removed) return null;
        }
        catch (race) {
          if (!["ENOENT", "ENOTEMPTY"].includes(race.code) && !transientLockErrors.has(race.code)) throw race;
        }
        if (waitMs ? Date.now() >= deadline : ++retries > 4) return null;
        await new Promise(resolve => setTimeout(resolve, 10 + Math.random() * 20));
      }
    }
    let releasing;
    return () => releasing ??= releaseOwner(lockDir, owner);
  } finally {
    if (!held && stagedCreated) await releaseOwner(staged, owner);
  }
}
