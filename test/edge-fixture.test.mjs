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
  process.env.USERPROFILE = process.env.HOME = dir;
  process.env.GEMINI_MAX_TABS = "1";
  t.after(() => fs.rmSync(dir, {recursive: true, force: true}));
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
