import test from "node:test";
import assert from "node:assert/strict";
import { executePromptOnPage, selectGeminiUiMode, switchModelAndThinking } from "../edge-browser.mjs";

const home = "https://gemini.google.com/app";
const prompt = "test code 42";
function fixture(t, { initial = home, answerAt = 5, route, user = prompt, clockStep = 100000 } = {}) {
  let now = 0;
  t.mock.method(Date, "now", () => now);
  const state = { samples: 0, sends: 0, stops: 0, url: initial, progress: [] };
  const page = {
    url: () => state.url,
    keyboard: { async press() {}, async insertText() {} },
    locator: selector => ({
      first() { return this; },
      async isVisible() { return !selector.includes("bard-mode"); },
      async click() {
        if (selector.includes("send-button")) state.sends++;
        if (selector.includes("stop-button")) state.stops++;
      },
    }),
    async evaluate() {
      if (!state.sends) return { count: 0, text: "", turns: [] };
      const n = ++state.samples;
      const generating = n < answerAt;
      const text = generating ? (n < 3 ? "" : "part") : "finished";
      return { count: 1, isGenerating: generating, text, turns: [{ user, assistant: text }] };
    },
  };
  const run = (extra = {}) => executePromptOnPage({
    page, prompt, onProgress: p => state.progress.push(p),
    sleepFn: async () => {
      if (!state.sends) return;
      now += clockStep;
      if (route) state.url = route(state.samples);
    },
    isCancelled: () => state.samples > answerAt + 10,
    ...extra,
  });
  return { run, state };
}

test("soft deadline never stops or replays a thinking turn", async t => {
  const { run, state } = fixture(t, { initial: home + "/abc" });
  const result = await run({ timeoutSeconds: 20, fallbackModel: "helium", stallSeconds: 25 });
  assert.equal(result.response, "finished");
  assert.equal(state.sends, 1);
  assert.equal(state.stops, 0);
  assert.ok(state.progress.some(p => p.timeout_reached && p.is_generating && p.response_chars === 4));
});

test("zero waits indefinitely and a delayed answer is collected", async t => {
  const { run, state } = fixture(t, { initial: home + "/abc", clockStep: 2000000 });
  assert.equal((await run({ timeoutSeconds: 0 })).response, "finished");
  assert.ok(state.progress.length);
  assert.ok(state.progress.every(p => !p.timeout_reached));
});

test("default wait crosses 30 minutes, with no fallback or loss of output", async t => {
  const { run, state } = fixture(t, { initial: home + "/abc", clockStep: 600000 });
  const result = await run();
  assert.equal(result.response, "finished");
  assert.deepEqual(state.progress.slice(0, 3).map(p => p.timeout_reached), [false, false, true]);
  assert.equal(state.progress[2].waiting_ms, 1800000);
  assert.equal(result.fallback_used, false);
});

test("explicit cancellation still stops a generation beyond a soft deadline", async t => {
  const { run, state } = fixture(t, { initial: home + "/abc" });
  const result = await run({ timeoutSeconds: 1, isCancelled: () => state.progress.length === 2 });
  assert.equal(result.error, "CANCELLED");
  assert.equal(state.stops, 1);
  assert.equal(state.sends, 1);
});

test("a second replacement ID cannot claim even an identical prompt", async t => {
  const { run } = fixture(t, { route: n => home + "/" + n });
  await assert.rejects(run(), /CONVERSATION_MISMATCH/);
});

test("new chat can replace a provisional ID with matching turn evidence", async t => {
  const { run } = fixture(t, { route: n => [home, home + "/first", home][n] ?? home + "/final" });
  const result = await run();
  assert.equal(result.conversation_url, home + "/final");
  assert.equal(result.response, "finished");
});

test("another chat with different user text remains blocked", async t => {
  const { run } = fixture(t, { route: n => home + (n ? "/other" : "/first"), user: "unrelated" });
  await assert.rejects(run(), /CONVERSATION_MISMATCH/);
});

test("bound chats cannot change IDs even for repeated prompts", async t => {
  const { run } = fixture(t, { initial: home + "/bound", route: () => home + "/other" });
  await assert.rejects(run(), /CONVERSATION_MISMATCH/);
});

test("foreign origins are never accepted after submit", async t => {
  const { run } = fixture(t, { route: () => "https://example.invalid/app/abc" });
  await assert.rejects(run(), /UNTRUSTED_GEMINI_URL/);
});

test("an already confirmed Neon high selection does not require opening the menu", async () => {
  let clicks = 0;
  const page = {
    url: () => home,
    locator: (sel) => ({
      first() { return this; },
      async isVisible() { return sel.includes("bard-mode"); },
      async innerText() { return "Neon 高"; },
      async click() { clicks++; },
    }),
  };
  const result = await switchModelAndThinking(page, "neon", "high");
  assert.equal(result.applied_thinking, "high");
  assert.equal(clicks, 0);
});

test("an expanded submenu is not toggled shut and a detached option is retried", async () => {
  let open = false, expanded = false, selected = false, attempts = 0;
  const menu = {
    first() { return this; },
    async isVisible() { return true; },
    async innerText() { return selected ? "Neon 高" : "Neon"; },
    async click() { open = true; },
  };
  const items = {
    first() { return this; },
    async isVisible() { return open; },
    async waitFor() { assert.ok(open); },
    filter({ hasText }) {
      if (hasText.test("思考等级")) return {
        first() { return this; },
        async hover() { expanded = true; },
        async click() { assert.fail("hover already expanded the submenu"); },
      };
      assert.ok(!hasText.test("低\n快速、高效"));
      assert.ok(hasText.test("高\n超级详尽"));
      return {
        first() { return this; },
        async waitFor() { assert.ok(expanded); },
        async click() {
          if (++attempts === 1) throw new Error("option detached");
          selected = true;
        },
      };
    },
  };
  const page = {
    url: () => home,
    keyboard: { async press() { open = expanded = false; } },
    locator: selector => selector.includes("bard-mode") ? menu : items,
  };
  const result = await switchModelAndThinking(page, "neon", "high");
  assert.equal(result.applied_thinking, "high");
  assert.equal(attempts, 2);
  assert.equal(open, false);
});

test("default low thinking can be confirmed from the parent menu", async () => {
  let open = false;
  const menu = {
    first() { return this; },
    async isVisible() { return true; },
    async innerText() { return "Neon"; },
    async click() { open = true; },
  };
  const options = {
    first() { return this; },
    async isVisible() { return open; },
    async waitFor() { assert.ok(open); },
    filter() { return this; },
    async innerText() { return "思考等级\n低\nkeyboard_arrow_right"; },
  };
  const page = {
    url: () => home,
    keyboard: { async press() { open = false; } },
    locator: selector => selector.includes("bard-mode") ? menu : options,
  };
  const result = await switchModelAndThinking(page, "neon", "low");
  assert.equal(result.applied_thinking, "low");
  assert.equal(open, false);
});

test("selectGeminiUiMode clicks 任务 tab by default and switchModelAndThinking skips thinking submenu in task UI", async () => {
  let activeTab = "对话";
  let tabClicks = 0;
  let menuClicks = 0;
  const page = {
    url: () => home,
    locator: (sel) => {
      if (sel.includes("remy-plan-pill")) {
        return { first() { return this; }, async count() { return 0; } };
      }
      if (sel === '[role="tab"]') {
        return {
          filter({ hasText }) {
            const wantTask = hasText.test("任务");
            return {
              first() { return this; },
              async isVisible() { return true; },
              async getAttribute(name) {
                if (name !== "aria-selected") return null;
                return (wantTask ? activeTab === "任务" : activeTab === "对话") ? "true" : "false";
              },
              async click() {
                tabClicks++;
                activeTab = wantTask ? "任务" : "对话";
              },
            };
          },
        };
      }
      return {
        first() { return this; },
        async isVisible() { return sel.includes("bard-mode"); },
        async innerText() { return "Neon keyboard_arrow_down"; },
        async click() { menuClicks++; },
      };
    },
  };
  const uiRes = await selectGeminiUiMode(page);
  assert.equal(uiRes.applied_ui_mode, "task");
  assert.equal(activeTab, "任务");
  assert.equal(tabClicks, 1);

  const modelRes = await switchModelAndThinking(page, "neon", "high", {
    uiMode: uiRes.applied_ui_mode,
  });
  assert.equal(modelRes.applied_model, "Neon");
  assert.equal(modelRes.applied_thinking, "task");
  assert.equal(menuClicks, 0);
});
