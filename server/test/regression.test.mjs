import test from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import * as pack from "../context-packer.mjs";

const lockHome = fs.mkdtempSync(path.join(os.tmpdir(), "collab-lock-"));
process.env.USERPROFILE = process.env.HOME = lockHome;
test.after(() => fs.rmSync(lockHome, { recursive: true, force: true }));
process.env.GEMINI_MAX_TABS = "1";
const edge = await import("../edge-browser.mjs");
const home = "https://gemini.google.com/app";

function temporaryRepo(t) {
  const cwd = fs.mkdtempSync(path.join(os.tmpdir(), "collab-test-"));
  t.after(() => fs.rmSync(cwd, { recursive: true, force: true }));
  const git = (...args) => execFileSync("git", args, { cwd, windowsHide: true });
  git("init", "-q");
  return { cwd, git };
}

test("exclude sensitive diff entries and renamed sources from patch and stat", async (t) => {
  const { cwd, git } = temporaryRepo(t);
  const write = (name, value) => fs.writeFileSync(path.join(cwd, name), value);
  write(".env", "private_marker");
  git("add", "-f", ".env");
  git("-c", "user.name=Test", "-c", "user.email=test@example.invalid", "commit", "-qm", "base");
  git("mv", ".env", "ordinary.txt");
  write("secret.json", "another_marker");
  write("ok [1].txt", "public_marker");
  git("add", "-f", "secret.json", "ok [1].txt");
  for (const mode of ["staged", "all"]) {
    const result = await pack.packGitDiff({ cwd, mode });
    assert.match(result.markdown, /public_marker/);
    assert.doesNotMatch(result.markdown, /private_marker|another_marker|secret\.json|\.env/);
    assert.ok(result.summary.skipped > 0);
  }
});

test("structured secret fields are redacted", () => {
  const result = pack.redactSecrets('{"password":"synthetic_marker","api_key":"value with spaces"}');
  assert.doesNotMatch(result.text, /synthetic_marker|value with spaces/);
  assert.equal(result.redaction_count, 2);
});

test("corrupt sessions are preserved and write errors surface", async (t) => {
  const cwd = fs.mkdtempSync(path.join(os.tmpdir(), "collab-store-"));
  t.after(() => fs.rmSync(cwd, { recursive: true, force: true }));
  const file = path.join(cwd, "sessions.json");
  const previous = process.env.GEMINI_EDGE_SESSIONS_FILE;
  process.env.GEMINI_EDGE_SESSIONS_FILE = file;
  const store = await import("../session-store.mjs?fixture");
  if (previous === undefined) delete process.env.GEMINI_EDGE_SESSIONS_FILE;
  else process.env.GEMINI_EDGE_SESSIONS_FILE = previous;
  fs.writeFileSync(file, "{broken");
  await assert.rejects(store.upsertSession("test", {}), /SESSION_READ_FAILED/);
  assert.equal(fs.readFileSync(file, "utf8"), "{broken");
  fs.writeFileSync(file, "{}");
  fs.mkdirSync(file + ".tmp." + process.pid);
  await assert.rejects(store.upsertSession("test", {}), /SESSION_WRITE_FAILED/);
  assert.equal(fs.readFileSync(file, "utf8"), "{}");
});

test("all-blocked paths fail closed in history and unstaged changes", async (t) => {
  const { cwd, git } = temporaryRepo(t);
  git("-c", "user.name=Test", "-c", "user.email=test@example.invalid", "commit", "--allow-empty", "-qm", "empty");
  fs.writeFileSync(path.join(cwd, ".env"), "initial_marker");
  git("add", "-f", ".env");
  git("-c", "user.name=Test", "-c", "user.email=test@example.invalid", "commit", "-qm", "fixture");
  fs.writeFileSync(path.join(cwd, ".env"), "modified_marker");
  for (const mode of ["unstaged", "commit_range"]) {
    const result = await pack.packGitDiff({ cwd, mode, ref: "HEAD~1..HEAD" });
    assert.equal(result.markdown, "");
    assert.equal(result.summary.skipped, 1);
    assert.match(result.summary.error, /excluded/);
  }
});

test("doctor can skip loading tabs but never bypasses a login prompt", async () => {
  const page = (url, data) => ({
    url: () => url, title: async () => "", isClosed: () => false,
    evaluate: async () => data,
  });
  const loading = page(home, {});
  const ready = page(home + "/test", { hasEditor: true });
  assert.equal(await edge.inspectDoctorPages([page("https://example.invalid", {})]), null);
  assert.equal((await edge.inspectDoctorPages([loading, ready])).ready, true);
  assert.equal((await edge.inspectDoctorPages([loading])).state, "loading_or_unrecognized");
  const login = page(home, { isLoggedOut: true });
  assert.equal((await edge.inspectDoctorPages([login, ready])).logged_in, false);
});

test("Windows listener discovery requires a single loopback TCP listener for the exact account port", async () => {
  const { windowsListenerPid } = await import("../browser-safety.mjs");
  const row = " TCP    127.0.0.1:9334    0.0.0.0:0    LISTENING   52";
  const extra = "TCP 127.0.0.1:9334 127.0.0.1:51020 ESTABLISHED 52";
  assert.equal(windowsListenerPid([extra, row, row.replace("9334", "19334")].join("\r\n"), 9334), "52");
  for (const value of [extra, row.replace("9334", "9333"), row.replace("127.0.0.1", "0.0.0.0"),
    row.replace("52", "0"), row.replace("52", "5x"), row + "\n" + row.replace("127.0.0.1", "[::1]")]) {
    assert.throws(() => windowsListenerPid(value, 9334));
  }
});

test("cold launch retries an unverified profile but never a mismatch", async () => {
  for (const [message, retry] of [["BROWSER_PROFILE_UNVERIFIED: checking", true],
    ["BROWSER_PROFILE_MISMATCH", false], ["BROWSER_BRAND_MISMATCH", false]]) {
    let probes = 0;
    const run = () => edge.waitForLaunchedBrowser(async () => ({ _isSupportedBrowser: true }), () => {
      if (++probes === 1) throw new Error(message);
    }, async () => {});
    if (retry) assert.ok(await run());
    else await assert.rejects(run, new RegExp(message));
    assert.equal(probes, retry ? 2 : 1);
  }
});

test("status identifies redirected sign-in pages without reading or returning credentials", async () => {
  const page = url => ({ url: () => url, isClosed: () => false });
  for (const [host, state] of [["accounts.google.com", "login_required"], ["consent.google.com", "login_required"],
    ["sorry.google.com", "verification_required"]]) {
    const redirected = page("https://" + host + "/?code=private");
    const picked = await edge.inspectDoctorPages([redirected]);
    assert.equal(picked?.state, state);
    assert.equal(picked.logged_in, false);
    assert.doesNotMatch(JSON.stringify(picked), /private/);
    const ready = { ...page(home), title: async () => "", evaluate: async () => ({ hasEditor: true }) };
    assert.equal((await edge.selectStatusPage([redirected, ready])).page, ready);
  }
  assert.equal(await edge.inspectDoctorPages([page("https://accounts.google.com.example.invalid")]), null);
});

test("doctor retries only loading pages, refreshes the tab list and bounds the wait", async () => {
  const page = data => ({ url: () => home, title: async () => "", isClosed: () => false,
    evaluate: async () => data });
  const loading = page({}), ready = page({ hasEditor: true }), login = page({ isLoggedOut: true });
  const waits = [];
  const retry = pages => edge.waitForDoctorPage(pages, async ms => waits.push(ms));
  assert.equal((await retry(() => waits.length ? [ready] : [loading])).ready, true);
  assert.equal(waits.length, 1);
  assert.equal((await retry(() => [login])).logged_in, false);
  assert.equal(await retry(() => []), null);
  assert.equal(waits.length, 1);
  waits.length = 0;
  assert.equal((await retry(() => [loading])).state, "loading_or_unrecognized");
  assert.ok(waits.length > 1 && waits.reduce((a, b) => a + b) <= 10000);
});

test("readiness and diagnostics agree when a hidden editor precedes the live composer", async t => {
  const hidden = { getBoundingClientRect: () => ({ width: 0, height: 0 }) };
  const shown = { getBoundingClientRect: () => ({ width: 100, height: 80 }) };
  const match = sel => {
    if (sel.includes("contenteditable")) return [hidden, shown];
    if (sel.includes('data-testid="send-button"')) return [shown];
    if (sel.includes('data-testid="model-response"')) return [shown];
    if (sel.includes('data-testid="user-query"')) return [shown];
    return [];
  };
  globalThis.document = { querySelectorAll: match, querySelector: sel => match(sel)[0] };
  globalThis.window = { getComputedStyle: () => ({ visibility: "visible", display: "block" }) };
  t.after(() => { delete globalThis.document; delete globalThis.window; });
  const page = {
    url: () => home, title: async () => "",
    evaluate: (fn, arg) => fn(arg),
    locator: sel => ({
      first() { return this; },
      async waitFor() { if (!sel.includes(":visible")) throw new Error("hidden first"); },
    }),
  };
  assert.equal(await edge.waitForEditorReady(page), true);
  const state = await edge.inspectPageState(page);
  assert.equal(state.ready, true);
  assert.equal(state.response_count, 1);
  assert.equal(state._canary.send_button_visible, true);
  assert.equal(state._canary.user_query_count, 1);
});

test("foreign pages cannot become ready even with a matching editor", async () => {
  for (const url of [home.replace(".com", ".com.invalid"), "https://example.invalid/app", home + "/one/two"]) {
    const state = await edge.inspectPageState({
      url: () => url, title: async () => "", evaluate: async () => ({ hasEditor: true }),
    });
    assert.equal(state.ready, false);
  }
});

test("recycling a dedicated tab starts fresh and all leases respect capacity", async () => {
  let url = "about:blank";
  const page = {
    url: () => url, context: () => context, isClosed: () => false,
    goto: async next => { url = next; }, evaluate: async () => true,
  };
  const context = {
    pages: () => [page], newPage: async () => page,
    newCDPSession: async () => ({ send: async () => ({ targetInfo: { targetId: "one" } }), detach: async () => {} }),
  };
  const browser = { contexts: () => [context] };
  const first = await edge.acquireGeminiTab(browser, { dedicatedTab: true });
  await page.goto(home + "/a");
  await first.reserveChat(page.url());
  await first.release(page.url());
  const lease = await edge.acquireGeminiTab(browser, { dedicatedTab: true });
  try {
    assert.equal(lease.page.url(), home);
    await assert.rejects(edge.acquireGeminiTab(browser, { targetUrl: home + "/b" }), /TAB_BUSY/);
  } finally { await lease.release(); }
});

test("pre-cancelled tasks do not interact with the page", async () => {
  const result = await edge.executePromptOnPage({
    page: { url: () => home }, prompt: "test", attachments: ["dummy"],
    isCancelled: () => true,
  });
  assert.equal(result.error, "CANCELLED");
});

test("extractTurns deduplicates KaTeX formulas and ignores stray thought-only turns", async () => {
  const textNode = (t) => ({ nodeType: 3, textContent: t });
  const elem = (tag, { cls = [], attrs = {}, children = [], matches = () => false, query = () => null, queryAll = () => [] } = {}) => {
    const node = {
      nodeType: 1,
      tagName: tag.toUpperCase(),
      className: cls.join(" "),
      classList: { contains: (c) => cls.includes(c) },
      getAttribute: (k) => attrs[k] ?? null,
      childNodes: children,
      get textContent() { return node.childNodes.map((c) => c.textContent || "").join(""); },
      get innerText() { return node.childNodes.map((c) => c.innerText ?? c.textContent ?? "").join(""); },
      matches,
      querySelector: query,
      querySelectorAll: queryAll,
      remove() {
        if (node._parent) {
          node._parent.childNodes = node._parent.childNodes.filter((c) => c !== node);
        }
      },
      cloneNode() { return node; },
      getBoundingClientRect: () => ({ width: 10, height: 10 }),
    };
    for (const c of children) if (c && typeof c === "object") c._parent = node;
    return node;
  };

  const inlineMath = elem("span", {
    cls: ["math-inline"],
    attrs: { "data-math": "(20 - 3) \\times (20 + 3)" },
    matches: (sel) => sel.includes(".math-inline"),
    children: [
      textNode("(20−3)×(20+3)"),
      textNode("(20 - 3) \\times (20 + 3)"),
      elem("span", { cls: ["katex-html"], children: [textNode("(20−3)×(20+3)")] }),
    ],
  });
  const blockMath = elem("div", {
    cls: ["math-block"],
    matches: (sel) => sel.includes(".math-block"),
    query: (sel) => sel.includes("annotation") ? { textContent: "P = \\frac{5}{42}" } : null,
    children: [textNode("P=5/42P = \\frac{5}{42}P=5/42")],
  });
  const paragraph = elem("p", {
    children: [textNode("拆分为 "), inlineMath, textNode("，结果为：")],
  });
  const sparkThinkingSteps = elem("div", {
    attrs: { "data-testid": "spark-thinking-steps" },
    matches: (sel) => sel.includes('data-testid="spark-thinking-steps"'),
    children: [textNode("计算并得出任意两个红色坐垫不相邻的概率。\nkeyboard_arrow_down")],
  });
  const actionBar = elem("div", {
    attrs: { "data-testid": "chat-response-action-bar" },
    matches: (sel) => sel.includes('data-testid="chat-response-action-bar"'),
    children: [textNode("thumb_up\nthumb_down\ncontent_copy")],
  });
  const plainAnswerDiv = elem("div", {
    children: [paragraph, blockMath],
    queryAll: () => [],
  });
  const completedTurn = elem("section", {
    attrs: { "data-test-id": "model-response" },
    children: [sparkThinkingSteps, plainAnswerDiv, actionBar],
    query: () => null,
    queryAll: () => [],
  });
  const thinkingOnlyTurn = elem("section", {
    attrs: { "data-test-id": "model-response" },
    query: (sel) => sel.includes("chat-turn-thinking") ? elem("div") : null,
    queryAll: (sel) => sel.includes("spark-thinking-steps") ? [sparkThinkingSteps] : [],
    children: [sparkThinkingSteps],
  });

  const runWithList = async (turnEl, attr = "data-test-id") => {
    const prevDoc = globalThis.document;
    const prevWin = globalThis.window;
    const prevNode = globalThis.Node;
    globalThis.Node = { TEXT_NODE: 3, ELEMENT_NODE: 1 };
    globalThis.window = { getComputedStyle: () => ({ visibility: "visible", display: "block" }) };
    globalThis.document = {
      querySelectorAll: (sel) => {
        if (sel.includes(attr + '="model-response"')) return [turnEl];
        if (sel.includes(attr + '="user-query"')) return [elem("user-query", { children: [
          elem("p", { children: [textNode("math q")] }),
          elem("p", { children: [textNode("next line")] }),
          elem("p", { children: [textNode("\u00a0")] }),
          elem("p", { children: [textNode("  1"), elem("br"), textNode("  2")] }),
          elem("button", { children: [textNode("content_copy")] }),
        ] })];
        return [];
      },
    };
    try {
      return await edge.extractTurns({ evaluate: (fn, arg) => fn(arg) }, { maxTurns: 1 });
    } finally {
      globalThis.document = prevDoc;
      globalThis.window = prevWin;
      globalThis.Node = prevNode;
    }
  };

  const doneSnap = await runWithList(completedTurn);
  assert.equal(doneSnap.completionReady, false);
  const controls = elem("div", { query: sel => sel.includes("button") ? elem("button") : null });
  const withControls = { ...completedTurn,
    querySelector: sel => sel.includes("chat-response-action-bar") ? controls : null };
  assert.equal((await runWithList(withControls)).completionReady, true);
  assert.equal((await runWithList({ ...withControls, querySelector: sel =>
    sel.includes(".math-block:empty") ? elem("div") : withControls.querySelector(sel) })).completionReady, false);
  assert.equal((await runWithList({ ...withControls, querySelector: sel =>
    sel.includes("img") ? elem("img") : withControls.querySelector(sel) })).completionReady, false);
  controls.querySelector = sel => sel.includes("copy-button") ? elem("button") : null;
  assert.equal((await runWithList(withControls)).completionReady, false);
  assert.deepEqual(await runWithList(completedTurn, "data-testid"), doneSnap);
  assert.equal(doneSnap.isGenerating, false);
  assert.equal(doneSnap.turns[0].user, "math q\nnext line\n\n  1\n  2");
  assert.equal(doneSnap.text, "拆分为 $(20 - 3) \\times (20 + 3)$，结果为：\n\n$$\nP = \\frac{5}{42}\n$$");

  const thinkingSnap = await runWithList(thinkingOnlyTurn);
  assert.equal(thinkingSnap.isGenerating, true);
  assert.equal(thinkingSnap.text, "");

  // Live Gemini <user-query> wraps prompt text alongside cdk-visually-hidden labels and file chips.
  const prevDoc = globalThis.document;
  const prevWin = globalThis.window;
  const prevNode = globalThis.Node;
  globalThis.Node = { TEXT_NODE: 3, ELEMENT_NODE: 1 };
  globalThis.window = { getComputedStyle: () => ({ visibility: "visible", display: "block" }) };
  const queryBody = elem("div", {
    cls: ["query-text"],
    children: [elem("p", { children: [textNode("Inspect screenshot")] }), elem("p", { children: [textNode("Line 2")] })],
  });
  const liveUserQuery = elem("user-query", {
    query: (sel) => sel.includes(".query-text") ? queryBody : null,
    children: [
      elem("span", { cls: ["cdk-visually-hidden"], matches: (sel) => sel.includes(".cdk-visually-hidden"), children: [textNode("你说")] }),
      elem("file-preview", { matches: (sel) => sel.includes("file-preview"), children: [textNode("ui.png PNG")] }),
      queryBody,
    ],
  });
  const fallbackUserQuery = elem("user-query", {
    children: [
      elem("span", { cls: ["cdk-visually-hidden"], matches: (sel) => sel.includes(".cdk-visually-hidden"), children: [textNode("You said")] }),
      elem("div", { cls: ["attachment-chip"], matches: (sel) => sel.includes(".attachment-chip"), children: [textNode("spec.pdf")] }),
      elem("p", { children: [textNode("Fallback prompt")] }),
    ],
  });
  for (const [uq, expectedUser] of [[liveUserQuery, "Inspect screenshot\nLine 2"], [fallbackUserQuery, "Fallback prompt"]]) {
    globalThis.document = {
      querySelectorAll: (sel) => {
        if (sel.includes('data-test-id="model-response"')) return [completedTurn];
        if (sel.includes('data-test-id="user-query"')) return [uq];
        return [];
      },
    };
    const snap = await edge.extractTurns({ evaluate: (fn, arg) => fn(arg) }, { maxTurns: 1 });
    assert.equal(snap.turns[0].user, expectedUser);
  }
  globalThis.document = prevDoc;
  globalThis.window = prevWin;
  globalThis.Node = prevNode;
});

test("listSidebarChats preserves multi-account routes and rejects foreign origins", async () => {
  const prevDoc = globalThis.document;
  const prevWin = globalThis.window;
  const links = [
    { href: "/u/1/app/chat_acct1", text: "Workspace review" },
    { href: "/u/1/app/chat_acct1", text: "Duplicate" },
    { href: "/app/download?entry_point=top_bar_desktop_button", text: "Get app", testId: "desktop-get-app-button" },
    { href: "/u/1/app/download", text: "Download mobile" },
    { href: "/app/chat_default", text: "Personal chat" },
    { href: "https://evil.invalid/app/spoof", text: "Spoof" },
    { href: "/u/1/app", text: "Home link" },
  ].map(({ href, text, testId }) => ({
    getAttribute: (k) => k === "href" ? href : k === "data-test-id" ? (testId ?? null) : null,
    innerText: text,
  }));
  globalThis.window = { location: { origin: "https://gemini.google.com" } };
  globalThis.document = { querySelectorAll: () => links };
  try {
    const page = {
      locator: () => ({ first() { return this; }, async isVisible() { return true; } }),
      evaluate: (fn, arg) => fn(arg),
    };
    const items = await edge.listSidebarChats(page, { limit: 10 });
    assert.deepEqual(items, [
      { id: "chat_acct1", title: "Workspace review", conversation_url: "https://gemini.google.com/u/1/app/chat_acct1" },
      { id: "chat_default", title: "Personal chat", conversation_url: "https://gemini.google.com/app/chat_default" },
    ]);
    const { isChat } = await import("../browser-safety.mjs");
    assert.equal(isChat("https://gemini.google.com/app/download"), false);
    assert.equal(isChat("https://gemini.google.com/u/1/app/download"), false);
    assert.equal(isChat("https://gemini.google.com/u/1/app/chat_acct1"), true);
  } finally {
    globalThis.document = prevDoc;
    globalThis.window = prevWin;
  }
});

test("project-scoped sessions do not leak across repositories and screenshot paths fail closed", async (t) => {
  const repoA = temporaryRepo(t);
  const repoB = temporaryRepo(t);
  for (const r of [repoA, repoB]) {
    r.git("-c", "user.name=Test", "-c", "user.email=test@example.invalid", "commit", "--allow-empty", "-qm", "init");
  }
  const sessionsFile = path.join(lockHome, "scoped-sessions.json");
  process.env.GEMINI_EDGE_SESSIONS_FILE = sessionsFile;
  process.env.GEMINI_BROWSER_PORT = "0";
  const { projectSession } = await import("../collaboration.mjs");
  const store = await import("../session-store.mjs?scoped");
  const api = await import("../index.mjs?scoped");

  const projADefault = await projectSession(repoA.cwd, "default");
  const projAAudit = await projectSession(repoA.cwd, "audit");
  const projBDefault = await projectSession(repoB.cwd, "default");

  await store.upsertSession("global_notes", {
    conversation_url: "https://gemini.google.com/app/global1",
    model: "neon",
    last_prompt_preview: "global preview",
  });
  // Simulate a legacy pre-v3.10 default project record without project_scope metadata.
  await store.upsertSession(projADefault.key, {
    conversation_url: "https://gemini.google.com/app/repoa_def",
    model: "neon",
    last_prompt_preview: "secret repo A default",
  });
  await store.upsertSession(projAAudit.key, {
    conversation_url: "https://gemini.google.com/app/repoa_aud",
    model: "neon",
    project_scope: projAAudit.scope,
    session_alias: "audit",
    last_prompt_preview: "secret repo A audit",
  });
  await store.upsertSession(projBDefault.key, {
    conversation_url: "https://gemini.google.com/app/repob_def",
    model: "helium",
    project_scope: projBDefault.scope,
    session_alias: "default",
    last_prompt_preview: "secret repo B default",
  });

  const globalView = store.listScopedSessions(null);
  assert.deepEqual(Object.keys(globalView.sessions), ["global_notes"]);
  assert.equal(globalView.project_scoped_count, 3);
  assert.doesNotMatch(JSON.stringify(globalView), /repoa|repob|secret repo/);

  const viewA = store.listScopedSessions(projADefault);
  assert.deepEqual(Object.keys(viewA.sessions).sort(), ["audit", "default"]);
  assert.equal(viewA.sessions.default.conversation_url, "https://gemini.google.com/app/repoa_def");
  assert.equal(viewA.sessions.audit.conversation_url, "https://gemini.google.com/app/repoa_aud");
  assert.ok(!("project_scope" in viewA.sessions.audit) && !("session_alias" in viewA.sessions.audit));
  assert.doesNotMatch(JSON.stringify(viewA), /repob|global_notes/);

  const viewB = store.listScopedSessions(projBDefault);
  assert.deepEqual(Object.keys(viewB.sessions), ["default"]);
  assert.equal(viewB.sessions.default.conversation_url, "https://gemini.google.com/app/repob_def");

  // Invalid project_root in handleListChats fails before touching browser.
  const badList = await api.handleListChats({ project_root: path.join(lockHome, "not-a-repo") });
  assert.equal(badList.ok, false);
  assert.equal(badList.error, "INVALID_PROJECT_ROOT");

  // Screenshot path validation blocks non-PNG, sensitive dirs, directories and junctions.
  const safeOut = path.join(lockHome, "shots", "diag.png");
  assert.equal(pack.validateSafeScreenshotPath(safeOut), path.resolve(safeOut));
  const linkDir = path.join(lockHome, "shot-junction");
  const realDir = path.join(lockHome, "real-shots");
  fs.mkdirSync(realDir, { recursive: true });
  fs.symlinkSync(realDir, linkDir, "junction");
  for (const unsafe of [
    "",
    path.join(lockHome, "overwrite.json"),
    path.join(lockHome, ".png"),
    path.join(repoA.cwd, ".git", "shot.png"),
    path.join(lockHome, ".ssh", "shot.png"),
    path.join(lockHome, "edge-gemini-profile", "shot.png"),
    realDir,
    path.join(linkDir, "escaped.png"),
  ]) {
    assert.throws(() => pack.validateSafeScreenshotPath(unsafe), /INVALID_SCREENSHOT_PATH/, String(unsafe));
  }
  const badStatus = await api.handleStatus({ screenshot_path: path.join(lockHome, "bad.txt") });
  assert.equal(badStatus.ok, false);
  assert.equal(badStatus.error, "INVALID_SCREENSHOT_PATH");
});

test("packGitDiff include_untracked packs safe new files, enables verified locations, and blocks sensitive or binary untracked files", async (t) => {
  const { cwd, git } = temporaryRepo(t);
  fs.writeFileSync(path.join(cwd, ".gitignore"), "ignored.js\n");
  fs.writeFileSync(path.join(cwd, "tracked.js"), "export const a = 1;\n");
  git("add", ".gitignore", "tracked.js");
  git("-c", "user.name=Test", "-c", "user.email=test@example.invalid", "commit", "-qm", "base");

  // Unsupported modes reject include_untracked deterministically.
  for (const mode of ["staged", "commit_range"]) {
    const bad = await pack.packGitDiff({ cwd, mode, ref: "HEAD", include_untracked: true });
    assert.match(bad.summary.error, /include_untracked/);
  }

  fs.mkdirSync(path.join(cwd, "src"));
  const secretToken = "ghp_" + "z".repeat(30);
  fs.writeFileSync(path.join(cwd, "src", "added.js"), `export const note = "${secretToken}";\nexport const calc = (x) => x / 0;\n`);
  fs.writeFileSync(path.join(cwd, "ignored.js"), "export const ignored = true;\n");

  // Default include_untracked=false ignores untracked files completely.
  const withoutUntracked = await pack.packGitDiff({ cwd, mode: "all" });
  assert.equal(withoutUntracked.summary.empty, true);

  // include_untracked=true packs src/added.js, redacts secrets, excludes gitignored files without counting skips, and records locations & changed set.
  const withUntracked = await pack.packGitDiff({ cwd, mode: "all", include_untracked: true });
  assert.equal(withUntracked.summary.untracked_files, 1);
  assert.equal(withUntracked.summary.skipped, 0);
  assert.match(withUntracked.markdown, /\+\+\+ b\/src\/added\.js/);
  assert.match(withUntracked.markdown, /x \/ 0/);
  assert.doesNotMatch(withUntracked.markdown, new RegExp(secretToken + "|ignored\\.js"));
  assert.equal(withUntracked.redactions, 1);
  assert.deepEqual(withUntracked.locations, [{ file: "src/added.js", start: 1, end: 2 }]);
  assert.ok(withUntracked.changed.has(path.resolve(cwd, "src", "added.js")));

  const verified = pack.parseReview(JSON.stringify({
    summary: "Division by zero in untracked file",
    findings: [{ severity: "high", file: "src/added.js", line: 2, issue: "Divides by zero", fix: "Guard divisor" }],
  }), withUntracked.locations);
  assert.equal(verified.findings[0].location_verified, true);

  // When only sensitive or binary untracked files exist, fail closed.
  fs.rmSync(path.join(cwd, "src"), { recursive: true, force: true });
  fs.writeFileSync(path.join(cwd, ".env.local"), "API_SECRET=1234567890123456");
  fs.writeFileSync(path.join(cwd, "raw.bin"), Buffer.from([0, 1, 2, 3]));
  const allBlocked = await pack.packGitDiff({ cwd, mode: "unstaged", include_untracked: true });
  assert.equal(allBlocked.markdown, "");
  assert.equal(allBlocked.summary.skipped, 2);
  assert.match(allBlocked.summary.error, /excluded/);
});

test("untracked files require a literal opt-in and valid UTF-8 text throughout", async t => {
  const { cwd } = temporaryRepo(t);
  fs.writeFileSync(path.join(cwd, "note.txt"), "explicit-only");
  fs.writeFileSync(path.join(cwd, "late.bin"), "x".repeat(8200) + "\0trailer");
  fs.writeFileSync(path.join(cwd, "bad.dat"), Buffer.from([255, 254, 65]));
  const invalid = await pack.packGitDiff({ cwd, include_untracked: "false" });
  assert.match(invalid.summary.error ?? "", /include_untracked/);
  assert.equal(invalid.markdown, "");
  const packed = await pack.packGitDiff({ cwd, include_untracked: true });
  assert.equal(packed.summary.untracked_files, 1);
  assert.equal(packed.summary.skipped, 2);
  assert.doesNotMatch(packed.markdown, /late\.bin|bad\.dat/);
});

test("single-task handleTaskStart and handleAsk enforce result_check and status skips loading tabs safely", async () => {
  process.env.GEMINI_BROWSER_PORT = "0";
  const api = await import("../index.mjs?v311");

  // Preflight rejects verified_review without review_structured before creating tasks.
  const beforeCount = (await api.handleTaskStatus()).tasks.length;
  await assert.rejects(
    api.handleTaskStart({ prompt: "check", result_check: "verified_review" }),
    /INVALID_RESULT_CHECK/
  );
  await assert.rejects(
    api.handleAsk({ prompt: "check", mode: "sync", result_check: "other" }),
    /INVALID_RESULT_CHECK/
  );
  assert.equal((await api.handleTaskStatus()).tasks.length, beforeCount);

  // Sync handleAsk enforces json_object and retains partial_response on failure.
  const badSync = await api.handleAsk(
    { prompt: "return json", mode: "sync", result_check: "json_object" },
    (prepared) => api.runGeminiRequest(prepared, async () => ({ ok: true, response: "not json", response_chars: 8 }))
  );
  assert.equal(badSync.ok, false);
  assert.equal(badSync.error, "RESULT_CHECK_FAILED");
  assert.equal(badSync.partial_response, "not json");

  const okSync = await api.handleAsk(
    { prompt: "return json", mode: "sync", result_check: "json_object" },
    (prepared) => api.runGeminiRequest(prepared, async () => ({ ok: true, response: '{"ok":1}', response_chars: 8 }))
  );
  assert.equal(okSync.ok, true);
  assert.equal(okSync.response, '{"ok":1}');

  // Multi-tab status selection skips loading tab for ready tab, but never bypasses login gate.
  const mkPage = (url, dom) => ({ url: () => url, title: async () => "", isClosed: () => false, evaluate: async () => dom });
  const loadingTab = mkPage(home, {});
  const readyTab = mkPage(home + "/ready1", { hasEditor: true });
  const loginTab = mkPage(home, { isLoggedOut: true });
  const pickedReady = await edge.selectStatusPage([loadingTab, readyTab]);
  assert.equal(pickedReady.page, readyTab);
  assert.equal(pickedReady.state.ready, true);
  const pickedLogin = await edge.selectStatusPage([loginTab, readyTab]);
  assert.equal(pickedLogin.page, loginTab);
  assert.equal(pickedLogin.state.logged_in, false);
});

test("packGitDiff paths filters tracked and untracked changes, rejects invalid specs and unknown modes", async t => {
  const { cwd, git } = temporaryRepo(t);
  fs.mkdirSync(path.join(cwd, "src"));
  fs.mkdirSync(path.join(cwd, "docs"));
  fs.writeFileSync(path.join(cwd, "src", "app.js"), "export const v = 1;\n");
  fs.writeFileSync(path.join(cwd, "docs", "guide.md"), "# Guide\n");
  git("add", "src/app.js", "docs/guide.md");
  git("-c", "user.name=Test", "-c", "user.email=test@example.invalid", "commit", "-qm", "base");

  fs.writeFileSync(path.join(cwd, "src", "app.js"), "export const v = 2;\n");
  fs.writeFileSync(path.join(cwd, "src", "new.js"), "export const n = 3;\n");
  fs.writeFileSync(path.join(cwd, "docs", "guide.md"), "# Updated Guide\n");
  fs.writeFileSync(path.join(cwd, "docs", "extra.md"), "Extra\n");

  const scoped = await pack.packGitDiff({ cwd, mode: "all", include_untracked: true, paths: ["src/"] });
  assert.equal(scoped.summary.error, undefined);
  assert.deepEqual(scoped.summary.paths, ["src"]);
  assert.equal(scoped.summary.untracked_files, 1);
  assert.match(scoped.markdown, /src\/app\.js/);
  assert.match(scoped.markdown, /src\/new\.js/);
  assert.doesNotMatch(scoped.markdown, /docs\/guide\.md|docs\/extra\.md/);
  assert.deepEqual(scoped.locations.map(l => l.file).sort(), ["src/app.js", "src/new.js"]);

  // Unknown mode fails closed instead of silently falling back to unstaged.
  const badMode = await pack.packGitDiff({ cwd, mode: "working_tree" });
  assert.match(badMode.summary.error ?? "", /mode/i);
  assert.equal(badMode.markdown, "");

  // Unsafe or malformed path filters are rejected before running git.
  for (const badPaths of [
    "src/app.js",
    [],
    ["../outside.js"],
    ["/abs/path.js"],
    ["C:/abs/path.js"],
    [":(glob)src/*.js"],
    ["-p"],
    [".git/config"],
    [".env"],
    ["src/\0bad.js"],
    Array.from({ length: 51 }, (_, i) => `f${i}.js`),
  ]) {
    const res = await pack.packGitDiff({ cwd, mode: "all", paths: badPaths });
    assert.match(res.summary.error ?? "", /paths/i, `expected error for ${JSON.stringify(badPaths)}`);
    assert.equal(res.markdown, "");
  }
});

test("validateSafeFilePath blocks global .git access, redactSecrets covers modern tokens, and profile dir rejects junctions", t => {
  const { cwd } = temporaryRepo(t);
  const gitConfig = path.join(cwd, ".git", "config");
  assert.equal(fs.existsSync(gitConfig), true);
  assert.equal(pack.validateSafeFilePath(gitConfig).safe, false);

  const npmTok = "npm_" + "a".repeat(36);
  const hfTok = "hf_" + "b".repeat(30);
  const pypiTok = "pypi-" + "c".repeat(40);
  const stripeTok = "sk_live_" + "d".repeat(24);
  const sample = [
    `NPM=${npmTok}`,
    `HF=${hfTok}`,
    `PYPI=${pypiTok}`,
    `STRIPE=${stripeTok}`,
    "CLONE=https://alice:supersecret99@github.com/org/repo.git",
    "SAFE_HANDLE=https://example.com/@author/post",
    "SAFE_PLACEHOLDER=https://alice:REDACTED@github.com/org/repo.git",
  ].join("\n");
  const redacted = pack.redactSecrets(sample);
  assert.equal(redacted.redaction_count, 5);
  assert.doesNotMatch(redacted.text, new RegExp([npmTok, hfTok, pypiTok, stripeTok, "supersecret99"].join("|")));
  assert.match(redacted.text, /https:\/\/\[REDACTED_HTTP_BASIC_AUTH\]@github\.com\/org\/repo\.git/);
  assert.match(redacted.text, /https:\/\/example\.com\/@author\/post/);
  assert.match(redacted.text, /https:\/\/alice:REDACTED@github\.com\/org\/repo\.git/);

  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "collab-profile-link-"));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const realDir = path.join(dir, "real");
  const linkDir = path.join(dir, "link");
  fs.mkdirSync(realDir);
  fs.symlinkSync(realDir, linkDir, "junction");
  assert.throws(() => edge.assertPlainProfileDir(path.join(linkDir, "profile")), /INVALID_PROFILE_DIR/);
  assert.equal(edge.assertPlainProfileDir(path.join(realDir, "plain-profile")), path.resolve(realDir, "plain-profile"));

  // Windows 8.3 short-path projectRoot must still match native realpath cleanly.
  if (process.platform === "win32") {
    const longDir = path.join(dir, "long project directory name");
    fs.mkdirSync(longDir);
    fs.writeFileSync(path.join(longDir, "sample.js"), "export const ok = 1;\n");
    const shortDir = execFileSync("powershell.exe", [
      "-NoProfile", "-NonInteractive", "-Command",
      "(New-Object -ComObject Scripting.FileSystemObject).GetFolder($env:TEST_LONG_DIR).ShortPath",
    ], {
      encoding: "utf8", windowsHide: true,
      env: { ...process.env, TEST_LONG_DIR: longDir },
    }).trim();
    if (shortDir && fs.existsSync(shortDir)) {
      const checked = pack.validateSafeFilePath("sample.js", shortDir);
      assert.equal(checked.safe, true, checked.reason);
      assert.equal(checked.resolved, path.join(shortDir, "sample.js"));
      const packed = pack.buildComposedPrompt({ prompt: "check", contextFiles: ["sample.js"], projectRoot: shortDir });
      assert.equal(packed.snapshots.length, 1);
      assert.equal(packed.snapshots[0].file, "sample.js");
      assert.equal(packed.includedFiles[0].path, path.join(shortDir, "sample.js"));
    }
  }
});

test("inspectPageState recognizes Lumi mode picker, segmented Chat/Task buttons, and gem-icon send button", async t => {
  const rect = () => ({ width: 100, height: 36 });
  const editor = { getBoundingClientRect: rect };
  const picker = { getBoundingClientRect: rect, innerText: "NeonHigh" };
  const chatBtn = { getBoundingClientRect: rect, innerText: "Chat", getAttribute: k => k === "aria-pressed" ? "false" : null };
  const taskBtn = { getBoundingClientRect: rect, innerText: "Task", getAttribute: k => k === "aria-pressed" ? "true" : null };
  const sendBtn = { getBoundingClientRect: rect };
  const match = sel => {
    if (sel.includes("ql-editor")) return [editor];
    if (sel.includes('mode picker')) return [picker];
    if (sel.includes("gem-segmented-button-action")) return [chatBtn, taskBtn];
    if (sel.includes("gem-icon-button.send-button")) return [sendBtn];
    return [];
  };
  globalThis.document = { querySelectorAll: match, querySelector: sel => match(sel)[0] ?? null };
  globalThis.window = { getComputedStyle: () => ({ visibility: "visible", display: "block" }) };
  t.after(() => { delete globalThis.document; delete globalThis.window; });
  const state = await edge.inspectPageState({
    url: () => home,
    title: async () => "Google Gemini",
    evaluate: (fn, arg) => fn(arg),
  });
  assert.equal(state.ready, true);
  assert.equal(state.active_model, "Neon High");
  assert.equal(state.active_ui_mode, "task");
  assert.equal(state._canary.model_picker_visible, true);
  assert.equal(state._canary.task_mode_tab_present, true);
  assert.equal(state._canary.send_button_visible, true);
});

test("cleanModelLabel strips Material icon ligatures and selectStatusPage/waitForStatusPage survive transient navigation errors", async () => {
  assert.equal(edge.cleanModelLabel("more_vert"), "");
  assert.equal(edge.cleanModelLabel("more_horiz"), "");
  assert.equal(edge.cleanModelLabel("gemini_chat_temp"), "");
  assert.equal(edge.cleanModelLabel("Neon keyboard_arrow_down"), "Neon");
  assert.equal(edge.cleanModelLabel("自动 arrow_drop_down"), "自动");
  assert.equal(edge.cleanModelLabel("NeonHigh"), "Neon High");
  assert.equal(edge.cleanModelLabel("Gemini 2.5 Pro"), "Gemini 2.5 Pro");

  const navigating = {
    url: () => home,
    title: async () => "",
    isClosed: () => false,
    evaluate: async () => {
      throw new Error("Execution context was destroyed, most likely because of a navigation");
    },
  };
  const ready = {
    url: () => home + "/ok1",
    title: async () => "Google Gemini",
    isClosed: () => false,
    evaluate: async () => ({ hasEditor: true, activeModel: "Neon", isGenerating: false }),
  };

  // Multi-tab status skips a navigating tab and selects a ready sibling cleanly.
  const picked = await edge.selectStatusPage([navigating, ready]);
  assert.equal(picked?.page, ready);
  assert.equal(picked?.state.ready, true);

  // Single navigating tab degrades to loading_or_unrecognized and waitForStatusPage retries until ready.
  let polls = 0;
  const waits = [];
  const recovered = await edge.waitForStatusPage(
    () => (++polls === 1 ? [navigating] : [ready]),
    async (ms) => waits.push(ms)
  );
  assert.equal(recovered?.page, ready);
  assert.equal(recovered?.state.ready, true);
  assert.equal(waits.length, 1);

  // Login prompts are never retried by waitForStatusPage.
  const login = {
    url: () => home,
    title: async () => "",
    isClosed: () => false,
    evaluate: async () => ({ isLoggedOut: true }),
  };
  waits.length = 0;
  const loginPicked = await edge.waitForStatusPage(() => [login], async (ms) => waits.push(ms));
  assert.equal(loginPicked?.state.state, "login_required");
  assert.equal(waits.length, 0);
});
