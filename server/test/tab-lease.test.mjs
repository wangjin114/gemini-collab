import test from "node:test";
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { once } from "node:events";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "collab-tabs-"));
process.env.USERPROFILE = process.env.HOME = tmp;
process.env.GEMINI_MAX_TABS = "2";
const edge = await import("../edge-browser.mjs");
const other = await import("../edge-browser.mjs?other");
test.after(() => fs.rmSync(tmp, { recursive: true, force: true }));
const home = "https://gemini.google.com/app";

function mockBrowser() {
  const pages = [];
  const ctx = {
    pages: () => pages,
    async newCDPSession(p) {
      return { send: async () => ({ targetInfo: { targetId: p.id } }), detach: async () => {} };
    },
    async newPage() { return add("about:blank"); },
  };
  function add(url, id = "tab-" + pages.length) {
    const p = {
      id, context: () => ctx, url: () => url, once() {}, isClosed: () => !!p.closed,
      async goto(next) { url = next; }, async close() { p.closed = true; },
      async evaluate() { return p.safe ?? true; },
      locator: () => ({ first() { return this; }, waitFor: async () => {} }),
    };
    pages.push(p);
    return p;
  }
  return { contexts: () => [ctx], add, pages };
}

test("another MCP process cannot take a target or duplicate chat, and exit releases both", async t => {
  const program = [
    "const {acquireGeminiTab} = await import(" + JSON.stringify(new URL("../edge-browser.mjs", import.meta.url).href) + ");",
    "const home = 'https://gemini.google.com/app';",
    mockBrowser.toString(),
    "const b = mockBrowser(); b.add(home+'/one','same');",
    "await acquireGeminiTab(b,{targetUrl:home+'/one'});",
    "process.on('message',()=>process.exit(0)); process.send('ready');",
  ].join("\n");
  const child = spawn(process.execPath, ["--input-type=module", "-e", program], {
    windowsHide: true, stdio: ["ignore", "ignore", "inherit", "ipc"],
    env: { ...process.env, GEMINI_EDGE_SESSIONS_FILE: path.join(tmp, "independent.json") },
  });
  t.after(() => { if (child.connected) child.send("exit"); });
  await once(child, "message", { signal: AbortSignal.timeout(15000) });
  const b = mockBrowser();
  const p = b.add(home + "/two", "same");
  const duplicate = b.add(home + "/one", "other");
  await assert.rejects(edge.acquireGeminiTab(b, { targetUrl: p.url() }), /BUSY/);
  await assert.rejects(edge.acquireGeminiTab(b, { targetUrl: duplicate.url() + "?hl=en" }), /CONVERSATION_BUSY/);
  const independent = await edge.acquireGeminiTab(b, { dedicatedTab: true });
  assert.equal(independent.page.url(), home);
  await independent.release();
  const exit = once(child, "exit");
  child.send("exit");
  await exit;
  for (const page of [p, duplicate]) {
    const lease = await edge.acquireGeminiTab(b, { targetUrl: page.url() });
    assert.equal(lease.page, page);
    await lease.release();
    await lease.release();
  }
});

test("no navigation of foreign tabs or unidentified targets", async () => {
  const b = mockBrowser();
  const manual = b.add(home + "/manual");
  const missing = b.add(home + "/unknown", null);
  const lease = await edge.acquireGeminiTab(b, { dedicatedTab: true });
  try {
    assert.notEqual(lease.page, manual);
    assert.equal(manual.url(), home + "/manual");
    await assert.rejects(edge.acquireGeminiTab(b, { targetUrl: missing.url() }), /TAB_ID_UNAVAILABLE/);
  } finally { await lease.release(); }
});

test("reclamation skips a leased, protected or manually navigated tab and keeps one warm", async t => {
  let now = 1;
  t.mock.method(Date, "now", () => now);
  const b = mockBrowser();
  const a = await edge.acquireGeminiTab(b, { dedicatedTab: true });
  await a.page.goto(home + "/a");
  await a.reserveChat(a.page.url());
  await a.release(a.page.url());
  now++;
  const warm = await edge.acquireGeminiTab(b, { dedicatedTab: true });
  await warm.release();
  const held = await other.acquireGeminiTab(b, { targetUrl: home + "/a" });
  now += 610000;
  assert.equal(await edge.reclaimIdleTabs(b), 0);
  await held.release();
  a.page.safe = false;
  assert.equal(await edge.reclaimIdleTabs(b), 0);
  a.page.safe = true;
  await a.page.goto(home + "/manual");
  assert.equal(await edge.reclaimIdleTabs(b), 0);
  assert.ok(!a.page.closed && !warm.page.closed);
});

test("an unchanged idle tab created by this client can be reclaimed", async t => {
  let now = 1;
  t.mock.method(Date, "now", () => now);
  const b = mockBrowser();
  const a = await edge.acquireGeminiTab(b, { dedicatedTab: true });
  await a.release();
  now++;
  const warm = await edge.acquireGeminiTab(b, { dedicatedTab: true });
  await warm.release();
  now += 610000;
  assert.equal(await edge.reclaimIdleTabs(b), 1);
  assert.equal(a.page.closed, true);
  assert.ok(!warm.page.closed);
});

test("independent clients respect shared slots and release them on failed navigation", async () => {
  const b = mockBrowser();
  const third = await import("../edge-browser.mjs?third");
  const first = await edge.acquireGeminiTab(b, { dedicatedTab: true });
  const second = await other.acquireGeminiTab(b, { dedicatedTab: true });
  try {
    await assert.rejects(third.acquireGeminiTab(b, { dedicatedTab: true }), /TAB_BUSY/);
    assert.equal(b.pages.length, 2);
  } finally {
    await first.release();
    await second.release();
  }
  const context = b.contexts()[0];
  const newPage = context.newPage;
  context.newPage = async () => {
    const page = await newPage();
    page.goto = async () => { throw new Error("navigation failed"); };
    return page;
  };
  const targetUrl = home + "/failure";
  await assert.rejects(third.acquireGeminiTab(b, { targetUrl }), /navigation failed/);
  context.newPage = newPage;
  const retry = await other.acquireGeminiTab(b, { targetUrl });
  assert.equal(retry.page.url(), targetUrl);
  await retry.release();
});

test("a fresh turn reserves both provisional and final chat IDs across account URL spellings", async () => {
  const b = mockBrowser();
  const lease = await edge.acquireGeminiTab(b, { dedicatedTab: true });
  try {
    await lease.reserveChat(home + "/provisional");
    await lease.reserveChat(home + "/final");
    for (const id of ["provisional", "final"]) {
      const targetUrl = "https://gemini.google.com/u/0/app/" + id;
      await assert.rejects(other.acquireGeminiTab(b, { targetUrl }), /CONVERSATION_BUSY/);
    }
  } finally { await lease.release(); }
});

test("navigation to an unrelated chat during an active lease cannot transfer ownership", async t => {
  let now = 1;
  t.mock.method(Date, "now", () => now);
  const b = mockBrowser();
  const a = await edge.acquireGeminiTab(b, { dedicatedTab: true });
  await a.page.goto(home + "/unrelated");
  await a.release();
  now++;
  const warm = await edge.acquireGeminiTab(b, { dedicatedTab: true });
  await warm.release();
  now += 610000;
  assert.equal(await edge.reclaimIdleTabs(b), 0);
  assert.ok(!a.page.closed);
});
