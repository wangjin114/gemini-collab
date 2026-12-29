import test from "node:test";
import assert from "node:assert/strict";
import {
  cleanModelLabel,
  dismissDrawerBackdrop,
  executePromptOnPage,
  selectGeminiUiMode,
  switchModelAndThinking,
} from "../edge-browser.mjs";

const home = "https://gemini.google.com/app";
function compareDraft(draft, { expected }) {
  if (expected === undefined) return draft;
  if (draft === expected) return "match";
  return draft === expected.replace(/\n/g, "") ? "collapsed" : "mismatch";
}
const prompt = "test code 42";
function fixture(t, { initial = home, answerAt = 5, route, user = prompt, clockStep = 100000 } = {}) {
  let now = 0;
  t.mock.method(Date, "now", () => now);
  const state = { samples: 0, sends: 0, stops: 0, url: initial, progress: [] };
  const page = {
    url: () => state.url,
    keyboard: { async press() {}, async insertText(value) { state.draft = value; } },
    locator: selector => ({
      first() { return this; },
      async evaluate(fn, opts) { return compareDraft(state.draft ?? "", opts); },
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
    observeChanges: false,
    sleepFn: async () => {
      if (!state.sends) return;
      now += clockStep;
      if (route) state.url = route(state.samples);
    },
    isCancelled: () => state.samples > answerAt + 10,
    ...extra,
  });
  return { run, state, page, advance: ms => { now += ms; } };
}

function withActions(t, change = () => ({})) {
  const f = fixture(t, { initial: home + "/abc", clockStep: 200 });
  const evaluate = f.page.evaluate;
  f.page.evaluate = async () => {
    const snap = await evaluate();
    return { ...snap, userCount: snap.count, completionReady: !snap.isGenerating && !!snap.count,
      ...change(f.state.samples) };
  };
  return f;
}

test("verified current-turn controls shorten the final wait only after observed generation", async t => {
  const f = withActions(t);
  const result = await f.run();
  assert.equal(result.timing.finalize_ms, 800);
  assert.equal(result.completion_method, "verified_actions");
  assert.equal(f.state.sends, 1);
});

test("observation failure falls back to polling without losing a turn or resending", async t => {
  const f = fixture(t, { initial: home + "/abc", clockStep: 600 });
  const evaluate = f.page.evaluate;
  let attempts = 0;
  f.page.evaluate = async (fn, options) => {
    if (options?.beforeCount === 0) {
      attempts++;
      throw new Error("observer unavailable");
    }
    return evaluate();
  };
  const result = await f.run({ observeChanges: true });
  assert.equal(result.response, "finished");
  assert.equal(attempts, 1);
  assert.equal(f.state.sends, 1);
});

test("disappearing controls and a late formula reset fast confirmation", async t => {
  const f = withActions(t, n => n < 11
    ? { completionReady: n === 5, text: n >= 5 ? "partial" : "" }
    : { text: "answer with formula" });
  const result = await f.run({ isCancelled: () => f.state.samples > 30 });
  assert.equal(result.response, "answer with formula");
  assert.equal(result.timing.finalize_ms, 800);
});

test("an instant answer with no observed generation still needs full stability", async t => {
  const f = withActions(t, () => ({ isGenerating: false, completionReady: true }));
  const result = await f.run({ isCancelled: () => f.state.samples > 30 });
  assert.equal(result.timing.finalize_ms, 2400);
  assert.equal(result.completion_method, "stable_text");
});

test("a pause during generation cannot finish even with visible controls", async t => {
  const f = withActions(t, n => n >= 5 && n < 25
    ? { isGenerating: true, completionReady: true, text: "incomplete" } : {});
  const result = await f.run({ isCancelled: () => f.state.samples > 40 });
  assert.equal(result.response, "finished");
  assert.equal(result.timing.finalize_ms, 800);
  assert.equal(f.state.samples, 29);
});

test("editing the final answer with controls present restarts confirmation", async t => {
  const f = withActions(t, n => n >= 5 && n < 8 ? { text: "first paragraph" } : {});
  const result = await f.run();
  assert.equal(result.response, "finished");
  assert.equal(f.state.samples, 12);
  assert.equal(result.timing.finalize_ms, 800);
});

test("a second user turn in the same chat cannot complete our request", async t => {
  const f = withActions(t, n => n < 6 ? {} : { count: 2, userCount: 2, turns: [{ user: "other" }] });
  await assert.rejects(f.run({ isCancelled: () => f.state.samples > 30 }), /CONVERSATION_MISMATCH/);
});

test("a cold snapshot failure records the exact stage before any submission", async t => {
  const f = fixture(t, { initial: home + "/abc" });
  const stages = [];
  f.page.evaluate = async () => { throw new Error("Execution context was destroyed"); };
  await assert.rejects(f.run({ onStage: s => stages.push(s) }), /context was destroyed/);
  assert.deepEqual(stages, ["ui_mode", "model_selection", "turn_snapshot"]);
  assert.equal(f.state.sends, 0);
});

test("async prompt preparation is measured separately from model selection", async t => {
  const f = fixture(t, { initial: home + "/abc", clockStep: 600 });
  const result = await f.run({ preparePrompt: async () => {
    await Promise.resolve();
    f.advance(325);
    return prompt;
  } });
  assert.equal(result.timing.context_pack_ms, 325);
  assert.equal(result.timing.model_switch_ms, 0);
  assert.equal(result.timing.total_ms, 5725);
});

test("timing separates first visible text, generation and final stability", async t => {
  const { run, state } = fixture(t, { initial: home + "/abc", clockStep: 600 });
  const result = await run();
  assert.equal(state.progress[0].timing.first_text_ms, null);
  assert.equal(state.progress[2].timing.first_text_ms, 1800);
  assert.equal(result.timing.first_text_ms, 1800);
  assert.equal(result.timing.generation_ms, 1200);
  assert.equal(result.timing.finalize_ms, 2400);
  assert.equal(result.timing.total_ms, 5400);
  assert.equal(result.duration_ms, 5400);
});

test("a changed project detected at the pre-send snapshot aborts before typing", async t => {
  const f = fixture(t, { initial: home + "/abc" });
  f.page.keyboard.insertText = () => assert.fail("no text should be sent");
  await assert.rejects(f.run({ preparePrompt: before => {
    assert.equal(before.count, 0);
    throw new Error("PROJECT_CHANGED");
  } }), /PROJECT_CHANGED/);
  assert.equal(f.state.sends, 0);
});

test("queuing and browser startup add to the total without changing page duration", async t => {
  const { run } = fixture(t, { initial: home + "/abc", clockStep: 600, answerAt: 1 });
  const { timing, duration_ms } = await run({ requestStarted: -900, admittedAt: -500, browserStarted: -400 });
  assert.equal(timing.queue_ms, 400);
  assert.equal(timing.prepare_ms, 100);
  assert.equal(timing.browser_ready_ms, 400);
  assert.equal(timing.generation_ms, 0);
  assert.equal(timing.total_ms, duration_ms + 900);
  const stages = Object.entries(timing).filter(([key]) => key !== "total_ms");
  assert.equal(stages.reduce((sum, [, ms]) => sum + ms, 0), timing.total_ms);
});

test("protect an unsent draft before changing modes or typing", async t => {
  const { run, state, page } = fixture(t);
  state.draft = "  unfinished note";
  const keys = [];
  page.keyboard.press = async key => keys.push(key);
  await assert.rejects(run(), /DRAFT_PRESENT/);
  assert.deepEqual(keys, []);
  assert.equal(state.draft, "  unfinished note");
  assert.equal(state.sends, 0);
});

test("a truncated short prompt cannot be sent", async t => {
  const { run, state, page } = fixture(t);
  page.keyboard.insertText = async value => { state.draft = value.slice(1); };
  await assert.rejects(run(), /PROMPT_INPUT_MISMATCH/);
  assert.equal(state.sends, 0);
});

test("a late draft edit during button lookup blocks submission", async t => {
  const { run, state, page } = fixture(t);
  const locate = page.locator;
  page.locator = selector => selector.includes("send-button")
    ? { ...locate(selector), async isVisible() { state.draft += "!"; return true; } }
    : locate(selector);
  await assert.rejects(run(), /PROMPT_INPUT_MISMATCH/);
  assert.equal(state.sends, 0);
});

test("no-text diagnostics distinguish page evidence and clear when text arrives", async t => {
  const f = withActions(t, n => ({ thinkingActive: n === 1, completionReady: n === 2,
    isGenerating: n === 1, text: n < 4 ? "" : "answer" }));
  const result = await f.run({ stallSeconds: 1, isCancelled: () => f.state.samples > 30 });
  assert.equal(result.ok, true);
  assert.deepEqual(f.state.progress.slice(0, 4).map(p => p.wait_reason),
    ["thinking", "empty_response", "awaiting_response", null]);
  assert.equal(f.state.sends, 1);
});

const multi = "count:\n  1\n\n  2\n  3\nend";
function multilineFixture(t, corruptAttempts) {
  const f = fixture(t, { initial: home + "/abc", user: multi });
  let draft = "", reads = 0;
  const inserts = [];
  f.page.keyboard = {
    async press(key) {
      if (key === "Backspace") draft = "";
      if (key === "Shift+Enter") draft += "\n";
    },
    async insertText(value) { inserts.push(value); draft += ++reads <= corruptAttempts && (value === multi || corruptAttempts === Infinity) ? value.replace(/\n/g, "") + (value === multi ? "" : "!") : value; },
  };
  const locate = f.page.locator;
  f.page.locator = selector => Object.assign(locate(selector), {
    async evaluate(fn, options) {
      if (options?.clear !== undefined) {
        if (draft !== options.clear) return false;
        draft = "";
        return true;
      }
      return compareDraft(draft, options);
    },
  });
  return { ...f, inserts, draft: () => draft };
}

test("multiline text uses a single verified insert, preserving blank lines and indentation", async t => {
  const f = multilineFixture(t, 0);
  const result = await f.run({ prompt: multi.replace(/\n/g, "\r\n") });
  assert.equal(result.input_method, "bulk");
  assert.deepEqual(f.inserts, [multi]);
  assert.equal(f.state.sends, 1);
});

test("bulk mismatch clears the draft and retries by line before one submit", async t => {
  const f = multilineFixture(t, 1);
  const result = await f.run({ prompt: multi });
  assert.equal(result.input_method, "line_fallback");
  assert.equal(f.draft(), multi);
  assert.equal(f.state.sends, 1);
});

test("a second input mismatch never sends a damaged draft", async t => {
  const f = multilineFixture(t, Infinity);
  await assert.rejects(f.run({ prompt: multi }), /PROMPT_INPUT_MISMATCH/);
  assert.equal(f.state.sends, 0);
});

test("losing editor focus stops bulk input without clearing another target", async t => {
  const f = multilineFixture(t, 0);
  const locate = f.page.locator;
  f.page.locator = selector => Object.assign(locate(selector), { async evaluate() { return f.inserts.length ? null : ""; } });
  await assert.rejects(f.run({ prompt: multi }), /PROMPT_INPUT_MISMATCH/);
  assert.deepEqual(f.inserts, [multi]);
  assert.equal(f.state.sends, 0);
});

test("cancel after bulk input prevents fallback and submission", async t => {
  const f = multilineFixture(t, 1);
  const result = await f.run({ prompt: multi, isCancelled: () => f.inserts.length > 0 });
  assert.equal(result.error, "CANCELLED");
  assert.deepEqual(f.inserts, [multi]);
  assert.equal(f.state.sends, 0);
});

function retainedDraft(t, change = () => ({})) {
  const f = fixture(t, { clockStep: 600 });
  f.page.evaluate = async () => {
    const n = f.state.sends ? ++f.state.samples : 0;
    return { count: 0, userCount: 0, text: "", turns: [], isGenerating: false, ...change(n, f.state) };
  };
  return f;
}

test("a retained draft reports unconfirmed submission without a second send or stop", async t => {
  const { run, state } = retainedDraft(t);
  const res = await run({ timeoutSeconds: 0, isCancelled: () => state.samples > 30 });
  assert.equal(res.error, "SUBMISSION_UNCONFIRMED");
  assert.equal(res.wait_reason, "draft_retained");
  assert.ok(res.timing.total_ms >= 8000 && res.timing.total_ms < 10000);
  assert.equal(res.timing.turn_seen_ms, null);
  assert.equal(state.draft, prompt);
  assert.equal(state.sends, 1);
  assert.equal(state.stops, 0);
  assert.doesNotMatch(JSON.stringify(res), /test code 42/);
});

for (const signal of ["user", "generating", "changed", "route"]) {
  test("submission evidence prevents a false failure during delayed rendering: " + signal, async t => {
    const { run, state } = retainedDraft(t, (n, s) => {
      if (n === 10) {
        if (signal === "user") return { userCount: 1 };
        if (signal === "generating") return { isGenerating: true };
        if (signal === "changed") s.draft = "a different draft";
        if (signal === "route") s.url = home + "/abc";
      }
      if (n >= 22) {
        s.url = home + "/abc";
        return { count: 1, userCount: 1, text: "done", turns: [{ user: prompt }] };
      }
    });
    const res = await run({ isCancelled: () => state.samples > 40 });
    assert.equal(res.response, "done");
    assert.ok(res.timing.turn_seen_ms >= 13200);
    assert.equal(state.sends, 1);
    assert.equal(state.stops, 0);
  });
}

test("an inactive page is distinguished from a thinking turn and never replayed", async t => {
  const f = withActions(t, () => ({ text: "", isGenerating: false, completionReady: false }));
  const result = await f.run({ timeoutSeconds: 2, stallSeconds: 1, isCancelled: () => f.state.samples > 60 });
  assert.equal(result.error, "TIMEOUT");
  assert.equal(result.wait_reason, "page_stalled");
  assert.equal(f.state.sends, 1);
  assert.equal(f.state.stops, 0);
});

test("a read failure is sanitized and never retried as a new turn", async t => {
  const f = fixture(t, { initial: home + "/abc" });
  const evaluate = f.page.evaluate;
  f.page.evaluate = async () => {
    if (f.state.sends) throw new Error("markup failure PRIVATE_CONTENT");
    return evaluate();
  };
  const result = await f.run();
  assert.equal(result.error, "RESPONSE_READ_FAILED");
  assert.equal(result.wait_reason, "extraction_failed");
  assert.doesNotMatch(JSON.stringify(result), /PRIVATE_CONTENT/);
  assert.equal(f.state.sends, 1);
});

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
  const reserved = new Set();
  const result = await run({ reserveChat: url => reserved.add(url) });
  assert.deepEqual([...reserved], [home + "/first", home + "/final"]);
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

function droppedConnection(t, { nextUser = prompt, count = 1, nextUrl = home + "/abc" } = {}) {
  const f = fixture(t, { initial: home + "/abc", clockStep: 600 });
  const evaluate = f.page.evaluate;
  let lost = false;
  f.page.isClosed = () => lost;
  f.page.evaluate = async () => {
    if (f.state.samples === 3) {
      lost = true;
      throw new Error("connection lost");
    }
    return evaluate();
  };
  const recovered = {
    url: () => nextUrl,
    async evaluate() {
      return { count, text: "recovered", isGenerating: false,
        turns: [{ user: nextUser, assistant: "recovered" }] };
    },
  };
  return { ...f, recovered };
}

test("disconnected poll recovers on the same turn without another submission", async t => {
  const f = droppedConnection(t);
  const phases = [];
  const result = await f.run({ reconnectPage: async () => f.recovered, onPhase: phase => phases.push(phase) });
  assert.equal(result.response, "recovered");
  assert.equal(result.reconnect_count, 1);
  assert.equal(result.completion_method, "stable_text");
  assert.deepEqual(phases.slice(-2), ["reconnecting", "waiting"]);
  assert.equal(f.state.sends, 1);
});

for (const change of [{ nextUser: "other prompt" }, { count: 2 }, { nextUrl: home + "/different" }]) {
  test("recovery rejects mismatched evidence " + JSON.stringify(change), async t => {
    const f = droppedConnection(t, change);
    await assert.rejects(f.run({ reconnectPage: async () => f.recovered }), /CONVERSATION_MISMATCH/);
    assert.equal(f.state.sends, 1);
  });
}

test("reconnect retries are bounded, preserve the URL and never resubmit", async t => {
  const f = droppedConnection(t);
  let tries = 0;
  const result = await f.run({ reconnectPage: async () => { tries++; return null; } });
  assert.equal(tries, 3);
  assert.equal(result.wait_reason, "connection_lost");
  assert.equal(result.error, "RECONNECT_FAILED");
  assert.equal(result.conversation_url, home + "/abc");
  assert.equal(f.state.sends, 1);
});

test("cancelling during reconnect never sends or stops a possibly different turn", async t => {
  const f = droppedConnection(t);
  let cancelled = false;
  const result = await f.run({
    isCancelled: () => cancelled,
    reconnectPage: async () => { cancelled = true; return f.recovered; },
  });
  assert.equal(result.error, "CANCELLED");
  assert.equal(f.state.stops, 0);
  assert.equal(f.state.sends, 1);
});

test("disconnect before a fresh chat is identified never guesses the destination", async t => {
  const f = fixture(t, { clockStep: 600 });
  const evaluate = f.page.evaluate;
  f.page.isClosed = () => f.state.sends > 0;
  f.page.evaluate = async () => {
    if (f.state.sends) throw new Error("closed");
    return evaluate();
  };
  const result = await f.run({ reconnectPage: async () => assert.fail("unexpected reconnect") });
  assert.equal(result.error, "RECONNECT_FAILED");
  assert.equal(result.conversation_url, null);
  assert.equal(f.state.sends, 1);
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

test("keyboard expansion tolerates blocked hover and a detached option is retried", async () => {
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
        async getAttribute() { return String(expanded); },
        async press(key) { assert.equal(key, "ArrowRight"); expanded = true; },
        async hover() { throw new Error("pointer intercepted"); },
        async click() { assert.fail("already expanded the submenu"); },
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

test("default low is confirmed from the parent menu and waits out its closing animation", async () => {
  let open = false, closing = false;
  const menu = {
    first() { return this; },
    async isVisible() { return true; },
    async innerText() { return "Neon"; },
    async click() { open = true; },
  };
  const options = {
    first() { return this; },
    async isVisible() { return open; },
    async waitFor({ state }) {
      if (state === "hidden" && closing) open = false;
      else assert.ok(open);
    },
    filter() { return this; },
    async innerText() { return "思考等级\n低\nkeyboard_arrow_right"; },
  };
  const page = {
    url: () => home,
    keyboard: { async press() { closing = true; } },
    locator: selector => selector.includes("bard-mode") ? menu : options,
  };
  const result = await switchModelAndThinking(page, "neon", "low");
  assert.equal(result.applied_thinking, "low");
  assert.equal(open, false);
});

test("cold task tabs recheck selection after click timeout and stop on navigation or cancellation", async () => {
  let url = home, selected = false, clicks = 0, cancelled = false;
  let effect = () => {};
  const tab = {
    first() { return this; },
    filter() { return this; },
    async count() { return 0; },
    async isVisible() { return true; },
    async getAttribute() { return String(selected); },
    async click() {
      clicks++;
      effect();
      if (!selected || clicks === 1) throw Object.assign(new Error("click timed out"), { name: "TimeoutError" });
    },
  };
  const page = { url: () => url, locator: () => tab };
  effect = () => { selected = clicks === 2; };
  assert.equal((await selectGeminiUiMode(page)).applied_ui_mode, "task");
  assert.equal(clicks, 2);
  clicks = 0;
  selected = false;
  effect = () => { selected = true; };
  assert.equal((await selectGeminiUiMode(page)).applied_ui_mode, "task");
  assert.equal(clicks, 1);
  selected = false;
  effect = () => { url = home + "/other"; };
  await assert.rejects(selectGeminiUiMode(page), /CONVERSATION_MISMATCH/);
  assert.equal(clicks, 2);
  url = home;
  effect = () => { cancelled = true; };
  await assert.rejects(selectGeminiUiMode(page, "task", () => cancelled), /CANCELLED/);
  assert.equal(clicks, 3);
  effect = () => {};
  await assert.rejects(selectGeminiUiMode(page), { name: "TimeoutError" });
  assert.equal(clicks, 6);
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

test("combined locators avoid serial fallback probes and warm Neon low skips redundant menu open", async (t) => {
  let editorVisibilityChecks = 0;
  let sendVisibilityChecks = 0;
  let sleepsBeforeSend = 0;
  const f = fixture(t, { initial: home + "/abc", user: "line 1\nline 2" });
  const baseLocator = f.page.locator;
  f.page.locator = (selector) => {
    const loc = baseLocator(selector);
    return {
      ...loc,
      first() { return this; },
      async isVisible() {
        if (selector.includes("contenteditable")) editorVisibilityChecks++;
        if (selector.includes("send-button")) sendVisibilityChecks++;
        return !selector.includes("bard-mode");
      },
    };
  };
  const result = await f.run({
    prompt: "line 1\nline 2",
    sleepFn: async (ms) => {
      if (!f.state.sends) { sleepsBeforeSend++; return; }
      f.advance(ms);
    },
  });
  assert.equal(result.ok, true);
  assert.equal(result.input_method, "bulk");
  assert.ok(editorVisibilityChecks <= 2, `expected <=2 editor visibility checks, got ${editorVisibilityChecks}`);
  assert.equal(sendVisibilityChecks, 1);
  assert.equal(sleepsBeforeSend, 0);

  // Warm Neon low turn on same chat skips opening menu a second time when collapsed label is unchanged
  let openCount = 0;
  let open = false;
  const menu = {
    first() { return this; },
    async isVisible() { return true; },
    async innerText() { return "Neon"; },
    async click() { openCount++; open = true; },
  };
  const options = {
    first() { return this; },
    async isVisible() { return open; },
    async waitFor() { open = false; },
    filter() { return this; },
    async innerText() { return "思考等级\n低\nkeyboard_arrow_right"; },
  };
  const lowPage = {
    url: () => home + "/warmlow",
    keyboard: { async press() { open = false; } },
    locator: (sel) => (sel.includes("bard-mode") ? menu : options),
  };
  const firstLow = await switchModelAndThinking(lowPage, "neon", "low", { uiMode: "chat" });
  const secondLow = await switchModelAndThinking(lowPage, "neon", "low", { uiMode: "chat" });
  assert.equal(firstLow.applied_thinking, "low");
  assert.equal(secondLow.applied_thinking, "low");
  assert.equal(openCount, 1);
});

test("progress reports no_text_change_ms across silent thinking stalls and resets when visible text grows", async t => {
  const f = withActions(t, n => n === 0 ? {} : ({
    thinkingActive: n < 5,
    isGenerating: n < 7,
    completionReady: n >= 7,
    text: n < 5 ? "" : n === 5 ? "chunk1" : "chunk1 chunk2",
  }));
  const result = await f.run({ stallSeconds: 1, isCancelled: () => f.state.samples > 30 });
  assert.equal(result.ok, true);
  assert.equal(f.state.progress[0].no_text_change_ms, 200);
  assert.equal(f.state.progress[3].no_text_change_ms, 800);
  assert.equal(f.state.progress[4].no_text_change_ms, 0);
  assert.equal(f.state.progress[5].no_text_change_ms, 0);
});

test("Lumi UI segmented buttons and inline Thinking level accordion switch Helium to Neon High and confirm Low", async () => {
  let activeMode = "Chat";
  let modeClicks = 0;
  let open = false;
  let expanded = false;
  let model = "GeminiHelium";
  let level = "Low";
  let highClicks = 0;

  const page = {
    url: () => home,
    keyboard: { async press() { open = false; } },
    locator: (sel) => {
      if (sel.includes("mat-drawer-backdrop")) {
        return { first() { return this; }, async count() { return 0; } };
      }
      if (sel.includes("remy-plan-pill")) {
        return { first() { return this; }, async count() { return 0; } };
      }
      if (sel === '[role="tab"]') {
        return {
          filter() { return this; },
          first() { return this; },
          async isVisible() { return false; },
        };
      }
      if (sel === "button.gem-segmented-button-action") {
        return {
          filter({ hasText }) {
            const label = hasText.test("Task") ? "Task" : "Chat";
            return {
              first() { return this; },
              async isVisible() { return true; },
              async getAttribute(attr) {
                if (attr === "aria-selected") return null;
                if (attr === "aria-pressed") return activeMode === label ? "true" : "false";
                return null;
              },
              async click() { modeClicks++; activeMode = label; },
            };
          },
        };
      }
      if (sel.includes("mode picker")) {
        return {
          first() { return this; },
          async isVisible() { return true; },
          async innerText() {
            if (model === "GeminiNeon" && level === "High") return "NeonHigh";
            if (model === "GeminiNeon" && level === "Medium") return "NeonMedium";
            return model;
          },
          async click() { open = true; },
        };
      }
      return {
        first() { return this; },
        async isVisible() { return open; },
        async waitFor({ state } = {}) {
          if (state === "hidden") { open = false; return; }
          if (!open) throw new Error("closed");
        },
        filter({ hasText }) {
          if (hasText.test("Thinking level")) {
            return {
              first() { return this; },
              async getAttribute(attr) { return attr === "aria-expanded" ? String(expanded) : "false"; },
              async innerText() {
                return expanded
                  ? "Thinking level\nLow\nFast and efficient\nMedium\nBalanced depth\nHigh\nExtra thorough"
                  : "Thinking level";
              },
              async press() { /* Lumi inline accordion ignores ArrowRight */ },
              async hover() { throw new Error("hover blocked"); },
              async click() { expanded = true; },
            };
          }
          if (hasText.test("Deeper analysis\nNeon")) {
            return {
              first() { return this; },
              async isVisible() { return open; },
              async click() { model = "GeminiNeon"; open = false; },
            };
          }
          const choiceName = hasText.test("High\nExtra thorough")
            ? "High"
            : hasText.test("Low\nFast and efficient")
            ? "Low"
            : null;
          assert.ok(choiceName, "unexpected option matcher: " + hasText);
          return {
            first() { return this; },
            async isVisible() { return open && expanded; },
            async waitFor() { if (!open || !expanded) throw new Error("collapsed"); },
            async getAttribute(attr) { return attr === "aria-checked" ? String(level === choiceName) : null; },
            async scrollIntoViewIfNeeded() {},
            async click() {
              assert.ok(expanded);
              if (choiceName === "High") highClicks++;
              level = choiceName;
              open = false;
            },
          };
        },
      };
    },
  };

  assert.equal(cleanModelLabel("GeminiHelium"), "Gemini Helium");
  assert.equal(cleanModelLabel("NeonHigh"), "Neon High");
  assert.equal(cleanModelLabel("Neon高"), "Neon 高");

  // 1) Task mode via segmented button (aria-pressed) switches Helium -> Neon
  const taskUi = await selectGeminiUiMode(page, "task");
  assert.equal(taskUi.applied_ui_mode, "task");
  assert.equal(activeMode, "Task");
  assert.equal(modeClicks, 1);
  const taskModel = await switchModelAndThinking(page, "neon", "high", { uiMode: "task" });
  assert.equal(taskModel.applied_model, "Gemini Neon");
  assert.equal(taskModel.applied_thinking, "task");

  // 2) Chat mode switches Neon Low -> Neon High even when Thinking accordion starts expanded
  model = "GeminiHelium";
  level = "Low";
  expanded = true;
  const chatUi = await selectGeminiUiMode(page, "chat");
  assert.equal(chatUi.applied_ui_mode, "chat");
  assert.equal(activeMode, "Chat");
  const chatHigh = await switchModelAndThinking(page, "neon", "high", { uiMode: "chat" });
  assert.equal(chatHigh.applied_model, "Neon High");
  assert.equal(chatHigh.applied_thinking, "high");
  assert.equal(highClicks, 1);

  // 3) Chat mode starting collapsed expands via click (despite blocked hover) and confirms Low via aria-checked
  expanded = false;
  level = "Low";
  const chatLow = await switchModelAndThinking(page, "neon", "low", { uiMode: "chat" });
  assert.equal(chatLow.applied_model, "Gemini Neon");
  assert.equal(chatLow.applied_thinking, "low");
});

test("dismissDrawerBackdrop closes a visible sidebar overlay and falls back to Escape", async () => {
  let visible = true;
  let clicks = 0;
  let escapes = 0;
  const page = {
    keyboard: { async press(key) { if (key === "Escape") { escapes++; visible = false; } } },
    locator: (sel) => ({
      first() { return this; },
      async count() { return sel.includes("mat-drawer-backdrop") && visible ? 1 : 0; },
      async isVisible() { return sel.includes("mat-drawer-backdrop") && visible; },
      async click() { clicks++; },
      async waitFor() { if (visible) throw new Error("still visible"); },
    }),
  };
  assert.equal(await dismissDrawerBackdrop(page), true);
  assert.equal(clicks, 1);
  assert.equal(escapes, 1);
  assert.equal(await dismissDrawerBackdrop(page), false);
});
