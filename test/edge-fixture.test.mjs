import test from "node:test";
import assert from "node:assert/strict";
import { createRequire } from "node:module";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

const { chromium } = createRequire(new URL("../server/package.json", import.meta.url))("playwright-core");
const home = "https://gemini.google.com/app";
const html = `<!doctype html><meta charset="utf-8"><style>.ql-editor{white-space:pre-wrap}</style>
<div data-testid="remy-plan-pill"></div>
<rich-textarea><div class="ql-editor" contenteditable="true"><p><br></p></div></rich-textarea>
<button class="send-button">Send</button>
<script>
  window.sends = 0;
  const editor = document.querySelector(".ql-editor");
  document.querySelector("button").onclick = () => {
    window.sends++;
    const user = document.createElement("user-query");
    user.innerText = editor.innerText;
    const response = document.createElement("model-response");
    response.innerText = "47";
    document.body.append(user, response);
    editor.innerHTML = "<p><br></p>";
    history.replaceState({}, "", "/app/example");
  };
</script>`;

// Optional integration suite. The isolated context fulfills every request
// locally. No account, persistent profile, Gemini traffic or model quota.
test("isolated Edge composer and tab protections", {skip: process.env.TEST_EDGE !== "1"}, async t => {
  const browser = await chromium.launch({ channel: "msedge", headless: true });
  t.after(() => browser.close());
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "collab-edge-fixture-"));
  process.env.USERPROFILE = process.env.HOME = dir;
  process.env.GEMINI_MAX_TABS = "1";
  t.after(() => fs.rmSync(dir, {recursive: true, force: true}));
  const edge = await import("../server/edge-browser.mjs");
  const context = await browser.newContext({ serviceWorkers: "block" });
  await context.route("**/*", route => route.fulfill({ contentType: "text/html", body: html }));
  const page = await context.newPage();
  await page.goto(home);
  const editor = page.locator(".ql-editor");
  const prompt = "1 到 100 中有几个数是 3 或 5 的倍数？";
  const run = (value = prompt) => edge.executePromptOnPage({ page, prompt: value,
    timeoutSeconds: 5, sleepFn: ms => page.waitForTimeout(Math.min(100, ms)) });
  await editor.fill("还没有写完");
  await assert.rejects(run(), /DRAFT_PRESENT/);
  assert.equal(await editor.innerText(), "还没有写完");
  await editor.fill("");
  await page.evaluate(() => document.body.insertAdjacentHTML("beforeend", '<button aria-label="Remove file">x</button>'));
  await assert.rejects(run(), /DRAFT_PRESENT/);
  await page.locator("[aria-label]").evaluate(el => el.remove());
  await editor.evaluate(el => el.addEventListener("input", () => { el.textContent = "edited"; }, {once:true}));
  await assert.rejects(run(), /PROMPT_INPUT_MISMATCH/);
  assert.equal(await editor.innerText(), "edited");
  assert.equal(await page.evaluate(() => window.sends), 0);
  for (const value of [prompt, "第一行\n第二行", "one\n  two\n\nfour"]) {
    await page.goto(home);
    const result = await run(value);
    assert.equal(result.response, "47");
    assert.equal(await page.evaluate(() => window.sends), 1);
  }
  const fresh = () => edge.acquireGeminiTab(browser, { dedicatedTab: true });
  const lease = await fresh();
  assert.notEqual(lease.page, page);
  await lease.release();
  const next = await fresh();
  assert.equal(next.page, lease.page);
  await next.release();
  const managed = next.page;
  for (const markup of ['<button data-test-id="stop-button">Stop</button>',
    '<model-response><span data-testid="chat-turn-thinking">...</span></model-response>',
    '<button aria-label="Remove file">x</button>']) {
    await managed.evaluate(html => document.body.insertAdjacentHTML("beforeend", html), markup);
    await assert.rejects(fresh(), /NO_SAFE_TAB/);
    await managed.evaluate(() => document.body.lastElementChild.remove());
  }
  await lease.page.locator(".ql-editor").fill("do not clear");
  await assert.rejects(fresh(), /NO_SAFE_TAB/);
  assert.equal(await lease.page.locator(".ql-editor").innerText(), "do not clear");
  assert.equal(page.url(), home + "/example");
});
