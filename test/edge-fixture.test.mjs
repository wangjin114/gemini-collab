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
    const sr = document.createElement("span");
    sr.className = "cdk-visually-hidden";
    sr.textContent = "你说";
    const body = document.createElement("div");
    body.className = "query-text";
    body.innerText = editor.innerText;
    user.append(sr, body);
    const response = document.createElement("model-response");
    response.innerText = editor.innerText.includes('"findings"')
      ? JSON.stringify({
          summary: "Clean snapshot check",
          findings: [{ severity: "low", file: "sample.js", line: 1, issue: "Demo check", fix: "Keep as is" }],
        })
      : editor.innerText.includes("JSON") ? JSON.stringify({ answer: 47 }) : "47";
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
  const origEnv = { USERPROFILE: process.env.USERPROFILE, HOME: process.env.HOME, GEMINI_MAX_TABS: process.env.GEMINI_MAX_TABS };
  process.env.USERPROFILE = process.env.HOME = dir;
  process.env.GEMINI_MAX_TABS = "1";
  t.after(() => {
    for (const [k, v] of Object.entries(origEnv)) {
      if (v === undefined) delete process.env[k]; else process.env[k] = v;
    }
    fs.rmSync(dir, {recursive: true, force: true});
  });
  const edge = await import("../server/edge-browser.mjs");
  const context = await browser.newContext({ serviceWorkers: "block" });
  await context.route("**/*", route => route.fulfill({ contentType: "text/html", body: html }));
  const page = await context.newPage();
  await page.goto(home);
  await page.evaluate(() => document.body.insertAdjacentHTML("beforeend",
    '<user-query>Label<span data-testid="user-prompt-content">Check JSON</span></user-query>' +
    '<model-response><p>{"ok":true}</p><div data-testid="chat-response-action-bar"></div>' +
    '<p>Gemini 是一款 AI 工具，其回答未必正确无误。</p></model-response>'));
  const snapshot = await edge.extractTurns(page);
  assert.equal(snapshot.text, '{"ok":true}');
  assert.equal(snapshot.turns[0].user, "Check JSON");
  const canaryState = await edge.inspectPageState(page);
  assert.equal(canaryState._canary.input_menu_visible, false);
  await page.evaluate(() => document.body.insertAdjacentHTML("beforeend", '<button aria-label="Upload and tools">+</button>'));
  assert.equal((await edge.inspectPageState(page))._canary.input_menu_visible, true);
  await page.locator('button[aria-label="Upload and tools"]').evaluate(el => el.remove());
  // A completed report hides the editor. Read only the visible, matched
  // report body, never the plan, progress log or a previous turn's panel.
  await page.goto(home + "/research");
  await page.evaluate(() => {
    document.body.innerHTML = `<model-response><span data-test-id="canvas-artifact-title">Title</span></model-response>
      <div data-test-id="side-panel-deep-research-content">
        <h1 data-test-id="deep-research-report-title">Title</h1>
        <div data-inline-copy-host>
          <h2>Summary</h2>
          <p>See <a href="https://example.org/doc">Doc</a> and <strong>key <strong><code>v3</code></strong> findings</strong> plus <strong>split </strong><code>code</code><strong> bold</strong>.</p>
          <table><tr><th>Metric</th><th>Value</th></tr><tr><td>Latency</td><td>12ms</td></tr></table>
          <pre><code class="language-js">const x = 1;</code></pre>
          <p>Result</p>
        </div>
        <div data-testid="thought-accordion">progress</div>
        <a data-test-id="source-card-0" href="https://example.org/ref">Source</a>
        <a data-testid="source-card-1" href="https://example.org/ref">Duplicate</a>
        <a data-testid="source-card-2" href="javascript:void(0)">Invalid</a>
      </div>`;
  });
  const readReport = () => edge.readResearchReport(page, home + "/research");
  const report = await readReport();
  assert.equal(report.ok, true);
  assert.match(report.response, /## Summary/);
  assert.match(report.response, /\[Doc\]\(https:\/\/example\.org\/doc\)/);
  assert.match(report.response, /\*\*key `v3` findings\*\*/);
  assert.match(report.response, /\*\*split\*\* `code` \*\*bold\*\*/);
  assert.match(report.response, /\| Metric \| Value \|/);
  assert.match(report.response, /```js\nconst x = 1;\n```/);
  assert.match(report.response, /Result$/);
  assert.doesNotMatch(report.response, /progress/);
  assert.deepEqual(report.sources, ["https://example.org/ref"]);
  await page.evaluate(() => document.querySelector("h1").textContent = "Other");
  assert.equal((await readReport()).error, "RESEARCH_REPORT_MISMATCH");
  await page.evaluate(() => {
    document.querySelector("h1").textContent = "Title";
    document.querySelector("[data-inline-copy-host]").dataset.testid = "deep-research-in-progress-banner";
  });
  assert.equal((await readReport()).error, "RESEARCH_IN_PROGRESS");
  await page.evaluate(() => document.body.insertAdjacentHTML("beforeend", "<button>Sign in</button>"));
  assert.equal((await readReport()).error, "LOGIN_REQUIRED");
  await assert.rejects(edge.readResearchReport(page, home + "/other"), /CONVERSATION_MISMATCH/);

  // Canvas code artifact extraction & image asset saving inside real Chromium DOM
  await page.goto(home + "/canvas1");
  await page.evaluate(() => {
    document.body.innerHTML = `<model-response><span data-test-id="canvas-artifact-title">server.ts</span></model-response>
      <div data-testid="canvas-side-panel">
        <header><h1 data-testid="canvas-panel-title">server.ts</h1><span data-testid="canvas-language">typescript</span></header>
        <pre><code data-testid="code-content">export const port = 3000;\n</code></pre>
      </div>`;
  });
  const canvasCode = await edge.readCanvasArtifact(page, home + "/canvas1");
  assert.equal(canvasCode.ok, true);
  assert.equal(canvasCode.kind, "code");
  assert.equal(canvasCode.language, "typescript");
  assert.equal(canvasCode.response, "export const port = 3000;");
  await page.evaluate(() => { document.querySelector('[data-testid="canvas-panel-title"]').textContent = "wrong.ts"; });
  assert.equal((await edge.readCanvasArtifact(page, home + "/canvas1")).error, "CANVAS_ARTIFACT_MISMATCH");

  const { saveTurnImages } = await import("../server/asset-extractor.mjs");
  await page.goto(home + "/images1");
  await page.evaluate(async () => {
    const makePngDataUrl = (w, h, color) => {
      const c = document.createElement("canvas");
      c.width = w; c.height = h;
      const g = c.getContext("2d");
      g.fillStyle = color; g.fillRect(0, 0, w, h);
      return c.toDataURL("image/png");
    };
    const bigData = makePngDataUrl(160, 160, "#2563eb");
    const smallAvatar = makePngDataUrl(32, 32, "#ef4444");
    const blobBytes = await (await fetch(makePngDataUrl(180, 140, "#10b981"))).blob();
    const blobUrl = URL.createObjectURL(blobBytes);
    document.body.innerHTML = `
      <model-response><img id="old" width="160" height="160" /></model-response>
      <model-response>
        <img id="avatar" width="32" height="32" />
        <img id="gen1" width="160" height="160" />
        <img id="gen2" width="180" height="140" />
      </model-response>`;
    document.getElementById("old").src = bigData;
    document.getElementById("avatar").src = smallAvatar;
    document.getElementById("gen1").src = bigData;
    document.getElementById("gen2").src = blobUrl;
    await Promise.all([...document.querySelectorAll("img")].map(im => im.decode().catch(() => {})));
  });
  const savedAssets = await saveTurnImages(page, home + "/images1", {
    output_dir: path.join(dir, "gen-assets"), prefix: "fx",
  });
  assert.equal(savedAssets.ok, true);
  assert.equal(savedAssets.saved.length, 2);
  assert.deepEqual(savedAssets.saved.map(s => [s.mime, s.width, s.height]), [
    ["image/png", 160, 160],
    ["image/png", 180, 140],
  ]);
  for (const item of savedAssets.saved) assert.ok(fs.existsSync(item.path));
  await assert.rejects(edge.acquireGeminiTab(browser, {
    targetUrl: home + "/other", existingOnly: true,
  }), /RESEARCH_PANEL_NOT_OPEN/);
  assert.equal(context.pages().length, 1);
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
  // A disabled button must not be bypassed with Enter.
  await page.goto(home);
  await page.evaluate(() => {
    document.querySelector("button").disabled = true;
    document.addEventListener("keydown", e => { if (e.key === "Enter") window.sends++; });
  });
  await assert.rejects(run(), /SEND_NOT_READY/);
  assert.equal(await page.evaluate(() => window.sends), 0);
  assert.equal(await editor.innerText(), prompt);
  await page.goto(home);
  await page.evaluate(() => {
    const button = document.querySelector("button");
    button.disabled = true;
    document.addEventListener("input", () => setTimeout(() => { button.disabled = false; }, 400), { once: true });
  });
  const delayed = await run();
  assert.equal(delayed.response, "47");
  assert.equal(await page.evaluate(() => window.sends), 1);

  // Reproduce the live failure: a successful click leaves the full draft on the home page.
  await page.goto(home);
  await page.evaluate(() => { document.querySelector("button").onclick = () => window.sends++; });
  const stuck = await edge.executePromptOnPage({ page, prompt, timeoutSeconds: 15 });
  assert.equal(stuck.error, "SUBMISSION_UNCONFIRMED");
  assert.equal(stuck.wait_reason, "draft_retained");
  assert.ok(stuck.timing.total_ms >= 8000 && stuck.timing.total_ms < 15000);
  assert.equal(await page.evaluate(() => window.sends), 1);
  assert.equal(await editor.innerText(), prompt);
  await assert.rejects(run(), /DRAFT_PRESENT/);
  assert.equal(await page.evaluate(() => window.sends), 1);
  for (const value of [prompt, "第一行\n第二行", "one\n  two\n\nfour"]) {
    await page.goto(home);
    const result = await run(value);
    assert.equal(result.response, "47");
    assert.equal(await page.evaluate(() => window.sends), 1);
  }
  const fresh = () => edge.acquireGeminiTab(browser, { dedicatedTab: true });

  // Feed a real composer through the batch queue with just one slot. A bad
  // result must preserve its body and keep its dependent off the page.
  process.env.GEMINI_EDGE_SESSIONS_FILE = path.join(dir, "sessions.json");
  process.env.GEMINI_METRICS_FILE = "";
  const api = await import("../server/index.mjs");
  const sent = [];
  const send = async ({ prompt: value }) => {
    const tab = await fresh();
    let result;
    try {
      result = await edge.executePromptOnPage({
        page: tab.page, prompt: value, reserveChat: tab.reserveChat, timeoutSeconds: 5,
      });
      sent.push((await edge.extractTurns(tab.page)).turns.at(-1).user);
      return result;
    } finally { await tab.release(result?.conversation_url); }
  };
  const batch = await api.handleBatchStart({
    tasks: [
      { id: "count", prompt: prompt + " 用 JSON 回答。", result_check: "json_object" },
      { id: "check", prompt, depends_on: ["count"], result_check: "json_object" },
      { id: "skip", prompt: "不能发送", depends_on: ["check"] },
    ],
    wait_seconds: 20,
  }, send);
  assert.deepEqual(sent, [prompt + " 用 JSON 回答。", prompt]);
  assert.deepEqual(batch.tasks.map(t => t.status), ["completed", "failed", "skipped"]);
  assert.equal(batch.tasks[1].error, "RESULT_CHECK_FAILED");
  assert.equal((await api.handleTaskStatus({ task_id: batch.tasks[1].task_id })).response, "47");

  sent.length = 0;
  const goal = { prompt: "实现一个计算倍数个数的函数并检查边界。" + prompt, wait_seconds: 20 };
  const preview = await api.handleDelegate({ ...goal, plan_only: true }, send);
  assert.equal(preview.plan.strategy, "sequential");
  const blocked = await api.handleDelegate({ ...goal, expected_strategy: "parallel" }, send);
  assert.equal(blocked.error, "STRATEGY_MISMATCH");
  assert.equal((await api.handleDelegate({ ...goal, policy: "review-only" }, send)).dispatched, false);
  assert.equal(sent.length, 0);
  const workflow = await api.handleDelegate({ ...goal, expected_strategy: preview.plan.strategy }, send);
  assert.equal(workflow.status, "completed");
  assert.equal(sent.length, 3);
  assert.ok(sent.every(value => value.includes(goal.prompt)));
  assert.ok(sent[1].includes('"stage":"draft","text":"47"'));
  assert.ok(sent[2].includes('"stage":"critique"'));

  const repoDir = path.join(dir, "fixture-repo");
  fs.mkdirSync(repoDir);
  const { execFileSync } = await import("node:child_process");
  execFileSync("git", ["init", "-q", repoDir], { windowsHide: true });
  execFileSync("git", ["-C", repoDir, "-c", "user.name=T", "-c", "user.email=t@local", "commit", "--allow-empty", "-qm", "init"], { windowsHide: true });
  fs.writeFileSync(path.join(repoDir, "sample.js"), "export const x = 1;\n");
  const reviewWorkflow = await api.handleDelegate({
    prompt: "审查新文件 sample.js",
    policy: "review-only",
    project_root: repoDir,
    git_diff: { cwd: repoDir, mode: "all", include_untracked: true },
    result_check: "verified_review",
    wait_seconds: 20,
  }, send);
  assert.equal(reviewWorkflow.status, "completed");
  const finalReview = await api.handleTaskStatus({ task_id: reviewWorkflow.final_task_id });
  assert.equal(finalReview.review.findings[0].location_verified, true);
  const lease = await fresh();
  assert.notEqual(lease.page, page);
  await lease.release();
  const next = await fresh();
  assert.equal(next.page, lease.page);
  await next.release();
  const managed = next.page;
  for (const markup of ['<button data-test-id="stop-button">Stop</button>',
    '<model-response><span data-testid="chat-turn-thinking">...</span></model-response>',
    '<model-response><div data-test-id="canvas-artifact-card" aria-busy="true">Working</div></model-response>',
    '<div data-testid="deep-research-thinking-skeleton">loading</div>',
    '<button aria-label="Remove file">x</button>']) {
    await managed.evaluate(html => document.body.insertAdjacentHTML("beforeend", html), markup);
    await assert.rejects(fresh(), /NO_SAFE_TAB/);
    await managed.evaluate(() => document.body.lastElementChild.remove());
  }
  await managed.evaluate(() => { window[Symbol.for("gemini-collab.research-submitted")] = true; });
  await assert.rejects(fresh(), /NO_SAFE_TAB/);
  await managed.evaluate(() => { delete window[Symbol.for("gemini-collab.research-submitted")]; });
  await lease.page.locator(".ql-editor").fill("do not clear");
  await assert.rejects(fresh(), /NO_SAFE_TAB/);
  assert.equal(await lease.page.locator(".ql-editor").innerText(), "do not clear");
  assert.equal(page.url(), home + "/example");
});

const lumiHtml = `<!doctype html><meta charset="utf-8"><style>
  .ql-editor{white-space:pre-wrap;min-height:24px}
  .mat-drawer-backdrop{position:fixed;inset:0;z-index:99;background:rgba(0,0,0,.3);display:none}
  .mat-drawer-backdrop.mat-drawer-shown{display:block}
  .send-button-container{opacity:0;pointer-events:none}
  .send-button-container.ready{opacity:1;pointer-events:auto}
</style>
<div class="mat-drawer-backdrop mat-drawer-shown"></div>
<button class="gem-segmented-button-action" aria-pressed="true">Chat</button>
<button class="gem-segmented-button-action" aria-pressed="false">Task</button>
<button id="picker" aria-label="Open mode picker, currently Gemini Helium">GeminiHelium</button>
<div class="cdk-overlay-pane" id="menu" style="display:none">
  <gem-menu-item role="menuitemradio" aria-checked="true" data-opt="helium">Everyday help\nHelium</gem-menu-item>
  <gem-menu-item role="menuitemradio" aria-checked="false" data-opt="neon">Deeper analysis\nNeon</gem-menu-item>
  <gem-menu-item role="menuitem" id="thinking" aria-expanded="false" aria-haspopup="false">Thinking level</gem-menu-item>
  <div id="levels" style="display:none">
    <gem-menu-item role="menuitemradio" aria-checked="true" data-lvl="Low">Low\nFast and efficient</gem-menu-item>
    <gem-menu-item role="menuitemradio" aria-checked="false" data-lvl="Medium">Medium\nBalanced depth</gem-menu-item>
    <gem-menu-item role="menuitemradio" aria-checked="false" data-lvl="High">High\nExtra thorough</gem-menu-item>
  </div>
</div>
<rich-textarea><div class="ql-editor" contenteditable="true"><p><br></p></div></rich-textarea>
<div class="send-button-container"><gem-icon-button class="send-button"><button aria-label="Send message">Send</button></gem-icon-button></div>
<script>
  window.sends = 0;
  let model = "Helium", level = "Low", mode = "Chat";
  const backdrop = document.querySelector(".mat-drawer-backdrop");
  backdrop.onclick = () => backdrop.classList.remove("mat-drawer-shown");
  const picker = document.getElementById("picker");
  const menu = document.getElementById("menu");
  const thinking = document.getElementById("thinking");
  const levels = document.getElementById("levels");
  const sendBox = document.querySelector(".send-button-container");
  const editor = document.querySelector(".ql-editor");
  const syncPicker = () => {
    picker.textContent = model === "Neon" && mode === "Chat" && level !== "Low" ? "Neon" + level : "Gemini" + model;
    picker.setAttribute("aria-label", "Open mode picker, currently " + (model === "Neon" && mode === "Chat" && level !== "Low" ? "Neon " + level : "Gemini " + model));
    thinking.style.display = mode === "Chat" ? "block" : "none";
  };
  document.querySelectorAll(".gem-segmented-button-action").forEach(btn => {
    btn.onclick = () => {
      mode = btn.textContent.trim();
      document.querySelectorAll(".gem-segmented-button-action").forEach(b => b.setAttribute("aria-pressed", String(b === btn)));
      syncPicker();
    };
  });
  picker.onclick = () => { menu.style.display = menu.style.display === "none" ? "block" : "none"; };
  thinking.onclick = () => {
    const open = thinking.getAttribute("aria-expanded") !== "true";
    thinking.setAttribute("aria-expanded", String(open));
    levels.style.display = open ? "block" : "none";
  };
  menu.querySelectorAll("[data-opt]").forEach(item => {
    item.onclick = () => {
      model = item.dataset.opt === "neon" ? "Neon" : "Helium";
      menu.querySelectorAll("[data-opt]").forEach(x => x.setAttribute("aria-checked", String(x === item)));
      menu.style.display = "none";
      syncPicker();
    };
  });
  levels.querySelectorAll("[data-lvl]").forEach(item => {
    item.onclick = () => {
      level = item.dataset.lvl;
      levels.querySelectorAll("[data-lvl]").forEach(x => x.setAttribute("aria-checked", String(x === item)));
      menu.style.display = "none";
      syncPicker();
    };
  });
  editor.addEventListener("input", () => {
    if (editor.innerText.trim()) setTimeout(() => sendBox.classList.add("ready"), 220);
  });
  document.querySelector('button[aria-label="Send message"]').onclick = () => {
    if (!sendBox.classList.contains("ready")) return;
    window.sends++;
    const user = document.createElement("user-query");
    user.innerText = editor.innerText;
    const response = document.createElement("model-response");
    response.innerText = mode + ":" + picker.textContent + ":" + editor.innerText;
    document.body.append(user, response);
    editor.innerHTML = "<p><br></p>";
    history.replaceState({}, "", "/app/lumi1");
  };
</script>`;

test("Lumi UI real Edge fixture: dismisses drawer backdrop, selects Neon High in Chat and Neon in Task, waits for send enter animation, and allows readOnly read after abandoned draft", { skip: process.env.TEST_EDGE !== "1" }, async t => {
  const browser = await chromium.launch({ channel: "msedge", headless: true });
  t.after(() => browser.close());
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "collab-lumi-fixture-"));
  const origEnv = { USERPROFILE: process.env.USERPROFILE, HOME: process.env.HOME, GEMINI_MAX_TABS: process.env.GEMINI_MAX_TABS };
  process.env.USERPROFILE = process.env.HOME = dir;
  process.env.GEMINI_MAX_TABS = "2";
  t.after(() => {
    for (const [k, v] of Object.entries(origEnv)) {
      if (v === undefined) delete process.env[k]; else process.env[k] = v;
    }
    fs.rmSync(dir, { recursive: true, force: true });
  });
  const edge = await import("../server/edge-browser.mjs?lumi");
  const context = await browser.newContext({ serviceWorkers: "block" });
  await context.route("**/*", route => route.fulfill({ contentType: "text/html", body: lumiHtml }));
  const page = await context.newPage();
  await page.goto(home);

  // 1) Chat mode: dismisses mat-drawer-backdrop, switches GeminiHelium -> NeonHigh, waits for sendBox opacity animation
  const chatRes = await edge.executePromptOnPage({
    page, prompt: "hello lumi chat", uiMode: "chat", model: "neon", thinkingLevel: "high",
    timeoutSeconds: 10, sleepFn: ms => page.waitForTimeout(Math.min(100, ms)),
  });
  assert.equal(chatRes.ok, true);
  assert.equal(chatRes.ui_mode, "chat");
  assert.equal(chatRes.active_model, "Neon High");
  assert.equal(chatRes.thinking_level, "high");
  assert.equal(chatRes.response, "Chat:NeonHigh:hello lumi chat");
  assert.equal(await page.evaluate(() => window.sends), 1);

  // 2) Task mode: simulates delayed Lumi top-bar hydration (mode picker & Task button mount 350ms after editor)
  await page.goto(home);
  await page.evaluate(() => {
    const shell = document.createElement("mat-sidenav-container");
    document.body.prepend(shell);
    const picker = document.getElementById("picker");
    const segs = [...document.querySelectorAll(".gem-segmented-button-action")];
    picker.style.display = "none";
    segs.forEach(s => { s.style.display = "none"; });
    setTimeout(() => {
      segs.forEach(s => { s.style.display = ""; });
      picker.style.display = "";
    }, 350);
  });
  const taskRes = await edge.executePromptOnPage({
    page, prompt: "hello lumi task", uiMode: "task", model: "neon", thinkingLevel: "high",
    timeoutSeconds: 10, sleepFn: ms => page.waitForTimeout(Math.min(100, ms)),
  });
  assert.equal(taskRes.ok, true);
  assert.equal(taskRes.ui_mode, "task");
  assert.equal(taskRes.active_model, "Gemini Neon");
  assert.equal(taskRes.thinking_level, "task");
  assert.equal(taskRes.response, "Task:GeminiNeon:hello lumi task");

  // 3) Read-only tab acquisition can inspect an abandoned-draft tab while write acquisition still rejects DRAFT_PRESENT
  await page.goto(home);
  await page.evaluate(() => {
    document.querySelector(".mat-drawer-backdrop").classList.remove("mat-drawer-shown");
    document.querySelector(".send-button-container").classList.add("ready");
    document.querySelector('button[aria-label="Send message"]').onclick = () => {
      document.body.insertAdjacentHTML("beforeend",
        '<div role="dialog"><h2>Hand off tasks to Gemini</h2><p>Google Terms, Use Policy &amp; Gemini Apps Privacy Notice apply</p><button>No thanks</button><button>Continue</button></div>');
    };
  });
  const consent = await edge.executePromptOnPage({ page, prompt: "needs task consent", uiMode: "chat", model: "neon", thinkingLevel: "high", timeoutSeconds: 15 });
  assert.equal(consent.error, "CONSENT_REQUIRED");
  assert.equal(consent.wait_reason, "consent_required");
  await assert.rejects(edge.acquireGeminiTab(browser, { targetUrl: home }), /DRAFT_PRESENT/);
  const ro = await edge.acquireGeminiTab(browser, { targetUrl: home, readOnly: true });
  try {
    assert.equal(ro.page, page);
  } finally {
    await ro.release();
  }

  // 4) Real Edge /usage page extraction: parses official data-testid blocks, ignores Ultra upsell footer, closes temp tab
  const { readGeminiQuotaFromBrowser, clearQuotaCache } = await import("../server/quota.mjs");
  clearQuotaCache();
  await context.route("https://gemini.google.com/usage*", route => route.fulfill({
    contentType: "text/html",
    body: `<!doctype html><meta charset="utf-8"><main>
      <h1>用量限额</h1><span>PRO</span>
      <p data-testid="usage-updated">刚刚更新</p>
      <ul>
        <li data-testid="current-usage"><strong>当前用量</strong><strong>已使用 14%</strong><div><span style="--x-width: 14%;"></span></div><span>重置时间：21:30</span></li>
        <li data-testid="weekly-usage"><strong>每周限额</strong><span>重置时间：1月2日17:45</span><strong>已使用 6%</strong></li>
      </ul>
      <section>使用 AI Ultra，用量限额是原来的 5 倍</section>
    </main>`,
  }));
  const tabsBefore = context.pages().length;
  const quotaRes = await readGeminiQuotaFromBrowser(browser, { refresh: true });
  assert.equal(quotaRes.ok, true);
  assert.equal(quotaRes.quota.plan_tier, "PRO");
  assert.equal(quotaRes.quota.updated_text, "刚刚更新");
  assert.deepEqual(quotaRes.quota.current, { used_pct: 14, remaining_pct: 86, reset_text: "21:30" });
  assert.deepEqual(quotaRes.quota.weekly, { used_pct: 6, remaining_pct: 94, reset_text: "1月2日17:45" });
  assert.equal(context.pages().length, tabsBefore);
});

test("status detection resists sidebar aria-label poisoning, hidden spinners/captchas, turn-content login links, and unrelated tabs in real Edge", { skip: process.env.TEST_EDGE !== "1" }, async t => {
  const browser = await chromium.launch({ channel: "msedge", headless: true });
  t.after(() => browser.close());
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "collab-status-poison-"));
  const origEnv = { USERPROFILE: process.env.USERPROFILE, HOME: process.env.HOME, GEMINI_MAX_TABS: process.env.GEMINI_MAX_TABS };
  process.env.USERPROFILE = process.env.HOME = dir;
  process.env.GEMINI_MAX_TABS = "2";
  t.after(() => {
    for (const [k, v] of Object.entries(origEnv)) {
      if (v === undefined) delete process.env[k]; else process.env[k] = v;
    }
    fs.rmSync(dir, { recursive: true, force: true });
  });
  const edge = await import("../server/edge-browser.mjs?status-poison");
  const { readGeminiQuotaFromBrowser, clearQuotaCache } = await import("../server/quota.mjs?status-poison");
  const context = await browser.newContext({ serviceWorkers: "block" });

  // Mirror real Lumi UI layout: <main> contains <nav> (recent chats) BEFORE composer <form>.
  const poisonedHtml = `<!doctype html><meta charset="utf-8"><style>
    .ql-editor{white-space:pre-wrap;min-height:24px}
    .grecaptcha-badge{position:fixed;right:0;bottom:0;width:70px;height:60px}
  </style>
  <main>
    <nav aria-label="近期对话">
      <div data-test-id="conversation">
        <a href="/app/old1">Conversation not found debug log</a>
        <button id="poison-menu" data-test-id="actions-menu-button"
          aria-label="“stop 停止 停止回答 model 模型 mode picker 已选模型 Send 发送 提交 Upload 打开输入菜单 Remove file 移除文件 Deselect Deep Research”的更多选项">more_vert</button>
      </div>
      <a data-test-id="sidenav-error-action-link" href="#retry">重试</a>
    </nav>
    <div role="menu">
      <a href="https://accounts.google.com/AccountChooser">Switch account</a>
      <button>Sign in</button>
    </div>
    <button role="tab" aria-selected="true">History</button>
    <iframe src="https://www.google.com/recaptcha/api2/anchor" style="display:none"></iframe>
    <div class="grecaptcha-badge"><iframe src="https://www.google.com/recaptcha/api2/anchor" width="70" height="60"></iframe></div>
    <mat-progress-spinner aria-busy="true" style="display:block;width:24px;height:24px">loading</mat-progress-spinner>
    <article id="turns">
      <user-query><p>Explain https://accounts.google.com/ServiceLogin</p></user-query>
      <model-response>
        <h2 id="captcha-handling">CAPTCHA Handling</h2>
        <p>Visit <a href="https://accounts.google.com/ServiceLogin">Sign in</a> to test OAuth.</p>
        <button>Sign in</button>
        <button aria-label="Stop listening">Stop</button>
        <mat-progress-spinner style="display:none">hidden spinner</mat-progress-spinner>
      </model-response>
    </article>
    <form>
      <div data-test-id="prompt-input" class="ql-editor" contenteditable="true" role="textbox"></div>
      <button type="button" data-test-id="bard-mode-menu-button" aria-label="已选模型：Neon">Neon <mat-icon>keyboard_arrow_down</mat-icon></button>
    </form>
  </main>
  <script>
    window.poisonClicks = 0;
    window.sends = 0;
    document.getElementById("poison-menu").onclick = () => { window.poisonClicks++; };
  </script>`;

  await context.route("**/*", route => {
    const reqUrl = route.request().url();
    if (reqUrl.includes("recaptcha")) {
      return route.fulfill({ contentType: "text/html", body: "<!doctype html><div>mock recaptcha</div>" });
    }
    if (reqUrl.includes("/usage")) {
      return route.fulfill({
        contentType: "text/html",
        body: `<!doctype html><meta charset="utf-8">
          <div role="menu"><a href="https://accounts.google.com/ServiceLogin">Add account</a><button>Sign in</button></div>
          <iframe src="https://www.google.com/recaptcha/api2/anchor" style="display:none"></iframe>
          <div class="grecaptcha-badge"><iframe src="https://www.google.com/recaptcha/api2/anchor" width="70" height="60"></iframe></div>
          <main id="usage-root"><h1>用量限额</h1><span>PRO</span></main>
          <script>
            setTimeout(() => {
              document.getElementById("usage-root").insertAdjacentHTML("beforeend",
                '<p data-testid="usage-updated">刚刚更新</p>' +
                '<ul><li data-testid="current-usage">当前用量 已使用 9% 重置时间：22:00</li>' +
                '<li data-testid="weekly-usage">每周限额 已使用 4% 重置时间：1月5日</li></ul>');
            }, 300);
          </script>`,
      });
    }
    if (reqUrl.includes("/app/cold-hydrate")) {
      return route.fulfill({
        contentType: "text/html",
        body: `<!doctype html><meta charset="utf-8">
          <main>
            <nav aria-label="近期对话">
              <div data-test-id="conversation">
                <a href="/app/old1">Conversation not found test</a>
                <button data-test-id="actions-menu-button" aria-label="“stop 停止 model”的更多选项">more_vert</button>
              </div>
            </nav>
            <mat-progress-spinner aria-busy="true" style="display:block;width:20px;height:20px">loading</mat-progress-spinner>
            <form><div data-test-id="prompt-input" contenteditable="true" role="textbox"></div></form>
          </main>
          <script>
            setTimeout(() => {
              document.querySelector("mat-progress-spinner").remove();
              document.querySelector("main").insertAdjacentHTML("beforeend",
                '<user-query>hi</user-query><model-response><p>hydrated reply</p></model-response>');
            }, 700);
          </script>`,
      });
    }
    return route.fulfill({ contentType: "text/html", body: poisonedHtml });
  });

  const page = await context.newPage();
  await page.goto(home + "/chat1");

  // 1) inspectPageState ignores all poison vectors and reports true ready status + real active model
  const st = await edge.inspectPageState(page);
  assert.equal(st.state, "ready");
  assert.equal(st.ready, true);
  assert.equal(st.logged_in, true);
  assert.equal(st.active_model, "Neon");
  assert.equal(st.is_generating, false);
  assert.equal(st.active_ui_mode, null);
  assert.equal(st._canary.model_picker_visible, true);
  assert.equal(st._canary.send_button_visible, false);
  assert.equal(st._canary.input_menu_visible, false);

  // 2) extractTurns ignores sidebar actions-menu-button, TTS stop inside response, and hidden spinner
  const turns = await edge.extractTurns(page, { maxTurns: 1 });
  assert.equal(turns.isGenerating, false);
  assert.equal(turns.thinkingActive, false);

  // 3) Real input menu button is detected only when mounted in composer
  await page.evaluate(() => {
    document.querySelector("form").insertAdjacentHTML("beforeend",
      '<button aria-label="打开输入菜单，选择上传类型">plus</button>');
  });
  assert.equal((await edge.inspectPageState(page))._canary.input_menu_visible, true);

  // 4) Real composer stop button or visible active thinking inside last response sets is_generating=true
  await page.evaluate(() => {
    document.querySelector("form").insertAdjacentHTML("beforeend",
      '<button id="real-stop" data-test-id="stop-button" aria-label="停止回答">stop</button>');
  });
  assert.equal((await edge.inspectPageState(page)).is_generating, true);
  assert.equal((await edge.extractTurns(page)).isGenerating, true);
  await page.locator("#real-stop").evaluate(el => el.remove());
  assert.equal((await edge.inspectPageState(page)).is_generating, false);

  await page.evaluate(() => {
    document.querySelector("model-response").insertAdjacentHTML("beforeend",
      '<div id="real-think" data-testid="chat-turn-thinking">正在思考…</div>');
  });
  assert.equal((await edge.inspectPageState(page)).is_generating, true);
  assert.equal((await edge.extractTurns(page)).isGenerating, true);
  await page.locator("#real-think").evaluate(el => el.remove());
  assert.equal((await edge.inspectPageState(page)).is_generating, false);

  // 5) executePromptOnPage succeeds without triggering GENERATION_IN_PROGRESS, DRAFT_PRESENT, or clicking poison-menu
  await page.evaluate(() => {
    document.getElementById("turns").innerHTML = "";
    const btn = document.createElement("button");
    btn.type = "button";
    btn.setAttribute("aria-label", "发送消息");
    btn.textContent = "Send";
    btn.onclick = () => {
      window.sends++;
      const ed = document.querySelector('[data-test-id="prompt-input"]');
      const u = document.createElement("user-query");
      u.innerText = ed.innerText;
      const r = document.createElement("model-response");
      r.innerText = "clean-answer";
      document.getElementById("turns").append(u, r);
      ed.innerHTML = "";
    };
    document.querySelector("form").append(btn);
  });
  const sent = await edge.executePromptOnPage({
    page, prompt: "hello clean", uiMode: "task", model: "neon", thinkingLevel: "high",
    timeoutSeconds: 10, sleepFn: ms => page.waitForTimeout(Math.min(100, ms)),
  });
  assert.equal(sent.ok, true, JSON.stringify(sent));
  assert.equal(sent.active_model, "Neon");
  assert.equal(sent.response, "clean-answer");
  assert.equal(await page.evaluate(() => window.poisonClicks), 0);
  assert.equal(await page.evaluate(() => window.sends), 1);

  // 6) waitForChatHydrated ignores document-level page spinner, sidebar stop label, and sidebar "conversation not found"
  await page.goto(home + "/cold-hydrate");
  const hydrated = await edge.waitForChatHydrated(page, home + "/cold-hydrate", { timeoutMs: 4000 });
  assert.equal(hydrated.status, "ready");
  assert.equal(hydrated.snap.responseCount, 1);

  // 7) Quota /usage page ignores hidden reCAPTCHA iframe, grecaptcha badge, and account-switcher menu links
  clearQuotaCache();
  const quotaRes = await readGeminiQuotaFromBrowser(browser, { refresh: true });
  assert.equal(quotaRes.ok, true, JSON.stringify(quotaRes));
  assert.equal(quotaRes.quota.current.used_pct, 9);
  assert.equal(quotaRes.quota.weekly.used_pct, 4);
});
