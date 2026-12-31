import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { once } from "node:events";
import { createInterface } from "node:readline";
import { fileURLToPath } from "node:url";

export async function openClient(env) {
  const proc = spawn(process.execPath, [fileURLToPath(new URL("../index.mjs", import.meta.url))], {
    windowsHide: true, stdio: ["pipe", "pipe", "inherit"],
    env,
  });
  const pending = new Map(), progress = [];
  async function close() {
    const closed = once(proc, "exit");
    proc.stdin.end();
    const timer = setTimeout(() => proc.kill(), 12000);
    if (proc.exitCode === null && !proc.signalCode) await closed;
    clearTimeout(timer);
    assert.equal(proc.exitCode, 0);
  }
  createInterface({ input: proc.stdout }).on("line", line => {
    const m = JSON.parse(line);
    if (m.method === "notifications/progress") progress.push(m.params);
    else pending.get(m.id)?.(m);
  });
  let seq = 0;
  function request(method, params) {
    const id = ++seq;
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error("timeout " + method)), 30000);
      pending.set(id, m => {
        clearTimeout(timer);
        pending.delete(id);
        if (m.error) reject(new Error(m.error.message));
        else resolve(m.result);
      });
      proc.stdin.write(JSON.stringify({ jsonrpc: "2.0", id, method, params }) + "\n");
    });
  }
  await request("initialize", { protocolVersion: "2025-11-25", capabilities: {}, clientInfo: { name: "accounts", version: "1" } });
  proc.stdin.write('{"jsonrpc":"2.0","method":"notifications/initialized"}\n');
  async function call(tool, args = {}, progressToken) {
    const res = await request("tools/call", { name: "gemini_web_" + tool, arguments: args, _meta: { progressToken } });
    const result = JSON.parse(res.content[0].text);
    assert.equal(!!res.isError, result.ok === false);
    return result;
  }
  return { progress, call, request, close };
}
