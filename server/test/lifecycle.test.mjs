import test from "node:test";
import assert from "node:assert/strict";
import path from "node:path";
import os from "node:os";
import fs from "node:fs";
import { geminiPath, profileMatches, requireGemini } from "../browser-safety.mjs";
import { executePromptOnPage, attachFilesToPage } from "../edge-browser.mjs";

const temp = fs.mkdtempSync(path.join(os.tmpdir(), "collab-life-"));
test.after(() => fs.rmSync(temp, { recursive: true, force: true }));
process.env.HOME = process.env.USERPROFILE = temp;
process.env.GEMINI_EDGE_SESSIONS_FILE = path.join(temp, "none.json");
const { handleReadChat, handleTaskCancel, withSession } = await import("../index.mjs");
const { createTask, updateTask } = await import("../session-store.mjs");
const home = "https://gemini.google.com/app";

test("a missing session fails without connecting, including inherited keys", async () => {
  for (const key of ["unknown", "constructor", "__proto__"]) {
    assert.equal((await handleReadChat({ session_key: key })).error, "SESSION_NOT_FOUND");
  }
});

test("same-key work is FIFO, recovers from failure, other keys are independent", async () => {
  const order = [];
  let resume;
  const barrier = new Promise((resolve) => { resume = resolve; });
  const first = withSession("a", async () => {
    order.push(1);
    await barrier;
    throw new Error("expected");
  });
  const next = withSession("a", () => order.push(3));
  await withSession("b", () => order.push(2));
  assert.deepEqual(order, [1, 2]);
  resume();
  await assert.rejects(first, /expected/);
  await next;
  assert.deepEqual(order, [1, 2, 3]);
});

test("late cancellation preserves terminal states and never calls an obsolete hook", async () => {
  for (const status of ["completed", "failed", "login_required", "cancelled"]) {
    const task = createTask();
    let stops = 0;
    updateTask(task.task_id, { status, cancelHook: async () => { stops++; } });
    const result = await handleTaskCancel(task);
    assert.equal(result.status, status);
    assert.equal(stops, 0);
    assert.equal(task.cancelRequested, false);
  }
});

test("strict URL and profile directory checks", () => {
  for (const bad of ["http://gemini.google.com/app", "https://guest@gemini.google.com/app",
    "https://gemini.google.com:8443/app", home + "/a/b", home + "/%2f", "file:///app", "--help"]) {
    assert.equal(geminiPath(bad), null);
  }
  assert.equal(requireGemini(home + "/a?hl=en", home + "/a"), "/app/a");
  assert.throws(() => requireGemini(home + "/b", home + "/a"), /MISMATCH/);
  assert.equal(profileMatches(process.cwd(), process.cwd()), true);
  assert.equal(profileMatches(process.cwd(), path.dirname(process.cwd())), false);
  assert.equal(profileMatches("", process.cwd()), false);
});

test("navigation while resolving the upload input prevents file transfer", async () => {
  let url = home;
  let uploaded = false;
  const input = {
    first() { return this; },
    async count() { url = "https://example.invalid/app"; return 1; },
    async setInputFiles() { uploaded = true; },
  };
  await assert.rejects(attachFilesToPage({ url: () => url, locator: () => input }, ["dummy"]), /UNTRUSTED/);
  assert.equal(uploaded, false);
});

function mockPage() {
  const state = { url: home + "/abc", sent: 0, stops: 0, samples: 0 };
  const page = {
    url: () => state.url,
    keyboard: { async press() {}, async insertText() { state.typed = true; } },
    locator: (selector) => ({
      first() { return this; },
      async evaluate(fn, opts) { return state.typed && opts.expected === "test" ? "match" : ""; },
      async isVisible() { return !selector.includes("bard-mode"); },
      async click() {
        if (selector.includes("send-button")) state.sent++;
        if (selector.includes("stop-button")) state.stops++;
      },
    }),
    async evaluate(fn, options) {
      if (options?.beforeCount !== undefined) return true;
      state.samples++;
      const current = state.samples > 7;
      return { count: current ? 2 : 1, text: current ? "new" : "old", isGenerating: state.samples === 2 };
    },
  };
  return { page, state };
}

test("cancel during typing blocks submission", async () => {
  const { page, state } = mockPage();
  const result = await executePromptOnPage({ page, prompt: "test", isCancelled: () => state.typed });
  assert.equal(result.error, "CANCELLED");
  assert.equal(state.sent, 0);
});

test("worker stops only its own submitted request", async () => {
  const { page, state } = mockPage();
  const result = await executePromptOnPage({ page, prompt: "test", isCancelled: () => state.sent > 0 });
  assert.equal(result.error, "CANCELLED");
  assert.equal(state.stops, 1);
});

test("transient generation on an old reply cannot complete a new turn", async () => {
  const { page, state } = mockPage();
  const result = await executePromptOnPage({ page, prompt: "test" });
  assert.equal(result.response, "new");
  assert.equal(state.sent, 1);
});
