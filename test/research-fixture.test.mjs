import test from "node:test";
import assert from "node:assert/strict";
import { createRequire } from "node:module";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

const { chromium } = createRequire(new URL("../server/package.json", import.meta.url))("playwright-core");
const home = "https://gemini.google.com/app";
const url = home + "/fixture";
const html = `<!doctype html><meta charset="utf-8">
<div class="ql-editor" contenteditable="true" role="textbox"></div>
<button aria-label="Upload and tools" onclick="more.hidden=false">+</button>
<button role="menuitem" id="more" hidden onmouseover="research.hidden=false">More tools</button>
<button role="menuitemcheckbox" id="research" hidden onclick="chip.hidden=false">Deep Research</button>
<button id="chip" hidden aria-label="Deselect Deep Research">Deep Research</button>
<button class="send-button">Send</button>
<script>
window.sends = window.starts = 0;
document.querySelector(".send-button").onclick = () => {
  if (chip.hidden) throw Error("no research chip");
  window.sends++;
  const editor = document.querySelector(".ql-editor");
  document.body.insertAdjacentHTML("beforeend", '<user-query></user-query><model-response><section data-test-id="deep-research-confirmation"><div data-testid="research-steps"><div data-testid="step-description-0">Check sources</div></div><button data-testid="confirm-button">Start research</button></section></model-response>');
  document.querySelector("user-query").textContent = editor.innerText;
  editor.textContent = "";
  history.replaceState({}, "", "/app/fixture");
  document.querySelector('[data-testid="confirm-button"]').onclick = () => { window.starts++; };
};
</script>`;

async function fixture(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "research-fixture-"));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const browser = await chromium.launch({ channel: "msedge", headless: true });
  t.after(() => browser.close());
  const original = { HOME: process.env.HOME, USERPROFILE: process.env.USERPROFILE };
  t.after(() => {
    for (const [key, value] of Object.entries(original)) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
  });
  process.env.HOME = process.env.USERPROFILE = dir;
  const { runResearch } = await import("../server/research.mjs");
  const ctx = await browser.newContext({ serviceWorkers: "block" });
  await ctx.route("**/*", route => route.fulfill({ contentType: "text/html", body: html }));
  return { browser, ctx, runResearch };
}

test("research plans, explicit one-shot confirmation, reconnect and report", { skip: process.env.TEST_EDGE !== "1" }, async t => {
  const { browser, ctx, runResearch } = await fixture(t);
  const plan = await runResearch(browser, { action: "plan", topic: "Check local fixture" });
  assert.equal(plan.conversation_url, url);
  assert.equal(plan.phase, "awaiting_confirmation");
  assert.match(plan.plan, /Check sources/);
  const page = ctx.pages()[0];
  const status = () => runResearch(browser, { action: "status", conversation_url: url });
  const confirm = plan_id => runResearch(browser, { action: "confirm", conversation_url: url, plan_id, approved: true });
  const counts = () => page.evaluate(() => [window.sends, window.starts]);
  assert.deepEqual(await counts(), [1, 0]);
  await page.locator('[data-testid="step-description-0"]').evaluate(el => el.textContent = "Changed plan");
  assert.equal((await confirm(plan.plan_id)).ok, false);
  const changed = await status();
  assert.notEqual(changed.plan_id, plan.plan_id);
  const button = page.locator('[data-testid="confirm-button"]');
  await button.evaluate(el => el.disabled = true);
  const disabledRes = await confirm(changed.plan_id);
  assert.equal(disabledRes.ok, false);
  assert.equal(disabledRes.error, "RESEARCH_PLAN_NOT_READY");
  assert.equal(disabledRes.reason, "confirm_button_disabled");
  await button.evaluate(el => el.disabled = false);
  assert.deepEqual(await counts(), [1, 0]);
  const next = await status();
  await page.locator(".ql-editor").fill("user draft");
  assert.equal((await confirm(next.plan_id)).error, "DRAFT_PRESENT");
  assert.deepEqual(await counts(), [1, 0]);
  await page.locator(".ql-editor").fill("");
  const latest = await status();
  assert.equal((await confirm(latest.plan_id)).phase, "confirmation_sent");
  assert.equal((await confirm(latest.plan_id)).ok, false);
  assert.equal((await status()).plan_id, undefined);
  await page.evaluate(() => {
    document.body.insertAdjacentHTML("beforeend", '<user-query>Start research</user-query><model-response><div data-test-id="canvas-artifact-card"><span data-test-id="canvas-artifact-title">Test</span></div></model-response><div data-testid="side-panel-deep-research-content"><h1 data-testid="deep-research-report-title">Test</h1><div data-testid="deep-research-in-progress-banner">Working</div></div>');
  });
  assert.equal((await status()).phase, "researching");
  assert.equal((await status()).source_count, 0);
  await page.locator('[data-testid="deep-research-in-progress-banner"]').evaluate(el => el.textContent = "正在撰写您的报告...");
  assert.equal((await status()).stage, "writing");
  const restored = await import("../server/research.mjs?restart");
  assert.equal((await restored.runResearch(browser, { action: "status", conversation_url: url })).phase, "researching");
  await page.evaluate(() => {
    document.querySelector('[data-testid="deep-research-in-progress-banner"]').outerHTML = '<div data-inline-copy-host>Final report</div>';
  });
  assert.equal((await status()).phase, "completed");
  const report = await runResearch(browser, { action: "report", conversation_url: url });
  assert.equal(report.response, "Final report");
  assert.deepEqual(await counts(), [1, 1]);
  await page.evaluate(() => document.body.insertAdjacentHTML("beforeend", "<button>Sign in</button>"));
  assert.equal((await status()).error, "LOGIN_REQUIRED");
});

test("external confirmation wins, status never starts research, report opens only its card", { skip: process.env.TEST_EDGE !== "1" }, async t => {
  const { browser, ctx, runResearch } = await fixture(t);
  const initial = await runResearch(browser, { action: "plan", topic: "Check external start" });
  assert.ok(initial.plan_id);
  const page = ctx.pages()[0];
  await page.evaluate(() => {
    document.body.insertAdjacentHTML("beforeend", '<user-query>Start research</user-query><model-response><div data-test-id="canvas-artifact-card"><span data-test-id="canvas-artifact-title">External</span></div></model-response>');
    window.opens = 0;
    document.querySelector('[data-test-id="canvas-artifact-card"]').onclick = () => {
      window.opens++;
      document.body.insertAdjacentHTML("beforeend", '<div data-testid="side-panel-deep-research-content"><h1 data-testid="deep-research-report-title">External</h1><div data-inline-copy-host>Recovered</div></div>');
    };
  });
  const action = (action, args) => runResearch(browser, { action, conversation_url: url, ...args });
  assert.equal((await action("confirm", { approved: true, plan_id: initial.plan_id })).ok, false);
  assert.equal((await action("status")).phase, "report_card");
  const card = page.locator('[data-test-id="canvas-artifact-card"]');
  await card.evaluate(el => el.setAttribute("aria-busy", "true"));
  assert.equal((await action("report")).phase, "researching");
  await card.evaluate(el => el.removeAttribute("aria-busy"));
  assert.deepEqual(await page.evaluate(() => [window.sends, window.starts, window.opens]), [1, 0, 0]);
  assert.equal((await action("report")).response, "Recovered");
  assert.deepEqual(await page.evaluate(() => [window.sends, window.starts, window.opens]), [1, 0, 1]);
});

test("post-confirm startup, single-turn open panel and safe status refresh recover cleanly", { skip: process.env.TEST_EDGE !== "1" }, async t => {
  const { browser, ctx, runResearch } = await fixture(t);
  const page = await ctx.newPage();
  let loads = 0;
  await ctx.unroute("**/*");
  await ctx.route("**/*", route => {
    loads++;
    const body = loads >= 2
      ? `<!doctype html><meta charset="utf-8">
         <div class="ql-editor" contenteditable="true" role="textbox"></div>
         <script>
           setTimeout(() => {
             document.body.insertAdjacentHTML("beforeend", '<user-query>Topic</user-query><model-response><section data-test-id="deep-research-confirmation"><div data-testid="research-steps"><div data-testid="step-description-0">Fresh step</div></div><button data-testid="confirm-button">Start research</button></section></model-response>');
           }, 250);
         </script>`
      : `<!doctype html><meta charset="utf-8">
         <div class="ql-editor" contenteditable="true" role="textbox"></div>
         <user-query>Topic</user-query>
         <model-response><section data-test-id="deep-research-confirmation"><div data-testid="research-steps">Old</div><button data-testid="confirm-button">Start research</button></section></model-response>
         <user-query>Start research</user-query>
         <model-response><span data-testid="chat-turn-thinking">...</span></model-response>
         <button data-testid="stop-button">Stop</button>`;
    return route.fulfill({ contentType: "text/html", body });
  });
  await page.goto(url);
  // Post-confirm transition before canvas-artifact-card renders must report researching/starting.
  const starting = await runResearch(browser, { action: "status", conversation_url: url });
  assert.equal(starting.ok, true);
  assert.equal(starting.phase, "researching");
  assert.equal(starting.stage, "starting");

  // Refresh must refuse to reload if a draft is present in the editor.
  await page.locator(".ql-editor").fill("unsaved draft");
  const blocked = await runResearch(browser, { action: "status", conversation_url: url, refresh: true });
  assert.equal(blocked.ok, false);
  assert.equal(blocked.error, "DRAFT_PRESENT");
  assert.equal(loads, 1);

  // With empty editor, refresh reloads once and exposes the newly rendered plan cleanly.
  await page.locator(".ql-editor").fill("");
  const refreshed = await runResearch(browser, { action: "status", conversation_url: url, refresh: true });
  assert.equal(refreshed.ok, true);
  assert.equal(refreshed.phase, "awaiting_confirmation");
  assert.equal(refreshed.refreshed, true);
  assert.match(refreshed.plan, /Fresh step/);
  assert.equal(loads, 2);

  // Single-turn direct Deep Research panel (without prior confirmation turn) is recognized when open.
  await page.evaluate(() => {
    document.body.innerHTML = `
      <user-query>Direct topic</user-query>
      <model-response><div data-test-id="canvas-artifact-card"><span data-test-id="canvas-artifact-title">Direct Report</span></div></model-response>
      <div data-test-id="side-panel-deep-research-content">
        <h1 data-test-id="deep-research-report-title">Direct Report</h1>
        <div data-inline-copy-host><h2>Findings</h2><p>Verified directly.</p></div>
        <a data-test-id="source-card-0" href="https://example.org/a">A</a>
        <a data-test-id="source-card-1" href="https://example.org/a">A dup</a>
      </div>`;
  });
  const directStatus = await runResearch(browser, { action: "status", conversation_url: url });
  assert.equal(directStatus.ok, true);
  assert.equal(directStatus.phase, "completed");
  assert.equal(directStatus.source_count, 1);
  const directReport = await runResearch(browser, { action: "report", conversation_url: url });
  assert.equal(directReport.ok, true);
  assert.match(directReport.response, /## Findings/);
  assert.deepEqual(directReport.sources, ["https://example.org/a"]);
});
