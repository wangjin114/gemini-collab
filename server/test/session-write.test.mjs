import test from "node:test";
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import os from "node:os";

const dir = fs.mkdtempSync(path.join(os.tmpdir(), "collab-write-"));
const file = path.join(dir, "sessions.json");
process.env.GEMINI_EDGE_SESSIONS_FILE = file;
const store = await import("../session-store.mjs");
test.after(() => fs.rmSync(dir, { recursive: true, force: true }));

test("concurrent MCP processes retain every key and increment the same conversation atomically", async () => {
  const url = new URL("../session-store.mjs", import.meta.url).href;
  const worker = [
    "const {upsertSession} = await import(" + JSON.stringify(url) + ");",
    "for (let i=0;i<20;i++){",
    "await upsertSession(process.pid+'-'+i,{turns:1});",
    "await upsertSession('shared',{conversation_url:'https://gemini.google.com/app/one'},{increment:true});",
    "}",
  ].join("\n");
  const children = Array.from({ length: 4 }, () => new Promise((resolve, reject) => {
    const child = spawn(process.execPath, ["--input-type=module", "-e", worker],
      { windowsHide: true, stdio: ["ignore", "ignore", "pipe"] });
    let error = "";
    child.stderr.on("data", data => { error += data; });
    child.once("error", reject);
    child.once("exit", code => code === 0 ? resolve(child.pid) : reject(new Error(error)));
  }));
  const pids = await Promise.all(children);
  assert.equal(Object.keys(store.listSessions()).length, 81);
  assert.equal(store.getSession("shared").turns, 80);
  assert.deepEqual(fs.readdirSync(dir), ["sessions.json"]);
  // Simulate a writer exiting in the middle of a critical section.
  const lock = file + ".lock";
  fs.mkdirSync(lock);
  fs.writeFileSync(path.join(lock, pids[0] + "-0123456789abcdef"), "");
  assert.equal(await store.clearSession("shared"), true);
  assert.equal(fs.existsSync(lock), false);
});

test("late results cannot overwrite a re-bound or cleared session", async () => {
  const first = "https://gemini.google.com/app/a";
  const second = "https://gemini.google.com/app/b";
  await store.upsertSession("rebound", { conversation_url: second, turns: 2 });
  const late = async () => store.upsertSession("rebound", { conversation_url: first },
    { expectedUrl: first, increment: true });
  await assert.rejects(late, /SESSION_CHANGED/);
  assert.equal(store.getSession("rebound").conversation_url, second);
  await store.clearSession("rebound");
  await assert.rejects(late, /SESSION_CHANGED/);
  assert.equal(store.getSession("rebound"), null);
});

test("transient Windows lock directory contention cannot turn a completed write into a failure", async t => {
  const original = fs.rmdirSync;
  let busy = true;
  t.mock.method(fs, "rmdirSync", (dir, ...rest) => {
    if (busy && dir === file + ".lock") {
      busy = false;
      throw Object.assign(new Error("sharing violation"), { code: "EPERM" });
    }
    return original(dir, ...rest);
  });
  await store.upsertSession("contention", { turns: 3 });
  assert.equal(store.getSession("contention").turns, 3);
  assert.equal(fs.existsSync(file + ".lock"), false);
});

test("a live writer keeps its lock, and malformed lock contents are never removed", async () => {
  const lock = file + ".lock";
  const marker = path.join(lock, process.pid + "-0123456789abcdef");
  fs.mkdirSync(lock);
  fs.writeFileSync(marker, "");
  const work = store.upsertSession("waiting", { turns: 1 });
  await new Promise(resolve => setTimeout(resolve, 60));
  assert.equal(store.getSession("waiting"), null);
  assert.ok(fs.existsSync(marker));
  fs.unlinkSync(marker);
  fs.rmdirSync(lock);
  await work;
  assert.equal(store.getSession("waiting").turns, 1);
  fs.mkdirSync(lock);
  const foreign = path.join(lock, "unrelated");
  fs.writeFileSync(foreign, "retain");
  await assert.rejects(store.clearSession("waiting"), /SESSION_WRITE_FAILED/);
  assert.equal(fs.readFileSync(foreign, "utf8"), "retain");
  assert.equal(store.getSession("waiting").turns, 1);
  fs.unlinkSync(foreign);
  fs.rmdirSync(lock);
});

test("self-PID recycled predecessor lock is reaped without bypassing empty legacy locks or active self locks", async () => {
  const { PROCESS_OWNER_ID } = await import("../task-recovery.mjs");
  const lock = file + ".lock";
  const marker = path.join(lock, process.pid + "-abcdef0123456789");
  fs.mkdirSync(lock);
  fs.writeFileSync(marker, "deadbeef01234567");
  await store.upsertSession("reclaimed", { turns: 4 });
  assert.equal(store.getSession("reclaimed").turns, 4);
  assert.equal(fs.existsSync(lock), false);

  // An active lock holding this process's own owner token must not be reaped prematurely.
  const ownMarker = path.join(lock, process.pid + "-fedcba9876543210");
  fs.mkdirSync(lock);
  fs.writeFileSync(ownMarker, PROCESS_OWNER_ID);
  const waiting = store.upsertSession("own-lock", { turns: 1 });
  await new Promise(resolve => setTimeout(resolve, 60));
  assert.equal(store.getSession("own-lock"), null);
  assert.ok(fs.existsSync(ownMarker));
  fs.unlinkSync(ownMarker);
  fs.rmdirSync(lock);
  await waiting;
  assert.equal(store.getSession("own-lock").turns, 1);
});
