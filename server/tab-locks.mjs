import { createHash } from "node:crypto";
import os from "node:os";
import path from "node:path";
import { acquireDirectoryLock } from "./directory-lock.mjs";
import { geminiPath, isChat } from "./browser-safety.mjs";

// Scope by the actual loopback endpoint, independent of browser aliases,
// project roots, session files and the installed copy of the server.
export class TabLocks {
  #held = new Map();
  #port;

  constructor(port) { this.#port = port; }

  async #claim(key) {
    if (this.#held.has(key)) return true;
    const name = createHash("sha256").update(this.#port + ":" + key).digest("hex");
    const dir = path.join(os.homedir(), ".gemini", "collab-tab-locks", name);
    let release;
    try { release = await acquireDirectoryLock(dir); }
    catch { throw new Error("TAB_LOCK_FAILED"); }
    if (!release) return false;
    this.#held.set(key, release);
    return true;
  }

  async reserveSession(key) {
    if (!await this.#claim("session:" + key)) throw new Error("SESSION_BUSY");
  }

  async reserveChat(url) {
    if (!isChat(url)) return;
    const id = geminiPath(url).split("/").at(-1);
    if (!await this.#claim("chat:" + id)) throw new Error("CONVERSATION_BUSY");
  }

  async reserveTab(tid) {
    if (!tid) throw new Error("TAB_ID_UNAVAILABLE");
    if (!await this.#claim("tab:" + tid)) throw new Error("TAB_BUSY");
  }

  async reserveSlot(limit) {
    for (let i = 0; i < limit; i++) {
      if (await this.#claim("slot:" + i)) return;
    }
    throw new Error("TAB_BUSY");
  }

  async release() {
    const releases = Array.from(this.#held.values()).reverse();
    this.#held.clear();
    // A cleanup failure after submission must never hide a valid answer.
    const results = await Promise.allSettled(releases.map(release => release()));
    if (results.some(r => r.status === "rejected")) console.error("TAB_LOCK_RELEASE_FAILED");
  }
}
