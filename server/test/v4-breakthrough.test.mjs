import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { EventEmitter } from "node:events";
import { spawn } from "node:child_process";
import { fileURLToPath } from "node:url";

const serverDir = fileURLToPath(new URL("..", import.meta.url));
const PNG_1X1 = Buffer.from(
  "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=",
  "base64"
);
const WEBP_MIN = Buffer.concat([
  Buffer.from("RIFF"),
  Buffer.from([20, 0, 0, 0]),
  Buffer.from("WEBPVP8 "),
  Buffer.alloc(12),
]);

test("Pillar 1: CDP stream telemetry distinguishes rate limits, network failures, and closed zero-text streams without leaking payloads", async t => {
  const { attachStreamTelemetry } = await import("../stream-telemetry.mjs");
  const { executePromptOnPage } = await import("../edge-browser.mjs");
  const { RequestMetrics } = await import("../performance.mjs");

  const emitter = new EventEmitter();
  const makePage = (onSubmit) => {
    let now = 0;
    t.mock.method(Date, "now", () => now);
    const state = { samples: 0, sends: 0, progress: [], url: "https://gemini.google.com/app/stream1", draft: "" };
    const page = {
      url: () => state.url,
      on: (ev, fn) => emitter.on(ev, fn),
      off: (ev, fn) => emitter.off(ev, fn),
      keyboard: { async press() {}, async insertText(v) { state.draft = v; } },
      locator: sel => ({
        first() { return this; },
        async evaluate(_fn, opts) {
          if (opts?.expected === undefined) return state.draft ? "occupied" : "";
          return state.draft === opts.expected ? "match" : "mismatch";
        },
        async isVisible() { return !sel.includes("bard-mode"); },
        async click() {
          if (sel.includes("send-button")) {
            state.sends++;
            onSubmit(emitter);
          }
        },
      }),
      async evaluate() {
        if (!state.sends) return { count: 0, userCount: 0, text: "", turns: [], isGenerating: false };
        state.samples++;
        return {
          count: 1, userCount: 1, isGenerating: false, thinkingActive: false, completionReady: false,
          text: "", turns: [{ user: "probe stream", assistant: "" }],
        };
      },
    };
    return {
      page, state,
      run: () => executePromptOnPage({
        page, prompt: "probe stream", observeChanges: false, timeoutSeconds: 2, stallSeconds: 1,
        onProgress: p => state.progress.push(p),
        sleepFn: async () => { if (state.sends) now += 6000; },
      }),
    };
  };

  // Case 1: HTTP 429 on StreamGenerate -> wait_reason: "rate_limited"
  const req429 = { url: () => "https://gemini.google.com/_/BardChatUi/data/assistant.lamda.BardFrontendService/StreamGenerate?secret=PRIVATE_TOKEN" };
  const f1 = makePage(em => {
    em.emit("request", req429);
    em.emit("response", { request: () => req429, url: req429.url, status: () => 429 });
    em.emit("requestfinished", req429);
  });
  const r1 = await f1.run();
  assert.equal(r1.ok, false);
  assert.equal(r1.wait_reason, "rate_limited");
  assert.equal(r1.stream_diagnostics.state, "rate_limited");
  assert.equal(r1.stream_diagnostics.last_http_status, 429);
  assert.doesNotMatch(JSON.stringify(r1), /PRIVATE_TOKEN/);
  assert.equal(emitter.listenerCount("request"), 0, "listeners must be detached after completion");

  // Case 2: QUIC network failure on clients6 GraphQL stream -> wait_reason: "stream_error"
  const reqFail = {
    url: () => "https://geminiweb-pa.clients6.google.com/v1/executeGraphqlStream",
    failure: () => ({ errorText: "net::ERR_QUIC_PROTOCOL_ERROR" }),
  };
  const f2 = makePage(em => {
    em.emit("request", reqFail);
    em.emit("requestfailed", reqFail);
  });
  const r2 = await f2.run();
  assert.equal(r2.wait_reason, "stream_error");
  assert.equal(r2.stream_diagnostics.state, "network_failed");
  assert.equal(r2.stream_diagnostics.last_error_code, "ERR_QUIC_PROTOCOL_ERROR");

  // Case 3: 200 stream finished cleanly yet DOM has zero text -> wait_reason: "stream_closed_no_text"
  const reqOk = { url: () => "https://gemini.google.com/_/BardChatUi/data/StreamGenerate" };
  const f3 = makePage(em => {
    em.emit("request", reqOk);
    em.emit("response", { request: () => reqOk, url: reqOk.url, status: () => 200 });
    em.emit("requestfinished", reqOk);
  });
  const r3 = await f3.run();
  assert.equal(r3.wait_reason, "stream_closed_no_text");
  assert.equal(r3.stream_diagnostics.state, "completed");

  // Unrelated hosts are completely ignored by attachStreamTelemetry.
  const em4 = new EventEmitter();
  const tel = attachStreamTelemetry({ on: (e, f) => em4.on(e, f), off: (e, f) => em4.off(e, f) }, 0);
  em4.emit("request", { url: () => "https://example.org/StreamGenerate" });
  assert.equal(tel.snapshot(100).requests_seen, 0);
  tel.detach();

  // Metrics track rate_limited and stream_error rates anonymously across persistence.
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "collab-v4-metrics-"));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const mFile = path.join(dir, "metrics.json");
  const m = new RequestMetrics({ persistFile: mFile, capacity: 10 });
  m.record(r1);
  m.record(r2);
  m.record({ ok: true, active_model: "neon", timing: { first_text_ms: 100, generation_ms: 50, total_ms: 200 } });
  await m.flush();
  const snap = new RequestMetrics({ persistFile: mFile, capacity: 10 }).snapshot();
  assert.equal(snap.rates.rate_limited_requests, 1);
  assert.equal(snap.rates.stream_error_requests, 1);
  assert.equal(snap.rates.rate_limited_rate, 1 / 3);
  assert.equal(snap.rates.stream_error_rate, 1 / 3);
});

test("Pillar 2: asset extractor validates directories, sniffs magic bytes, filters hosts, deduplicates and saves atomically", async t => {
  const { validateSafeAssetDir, sniffImageFormat, isAllowedImageUrl, saveTurnImages } = await import("../asset-extractor.mjs");
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "collab-v4-assets-"));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));

  // Directory safety checks
  const realSub = path.join(dir, "out");
  const linkSub = path.join(dir, "link-out");
  fs.mkdirSync(realSub);
  fs.symlinkSync(realSub, linkSub, "junction");
  assert.throws(() => validateSafeAssetDir(linkSub), /INVALID_ASSET_DIR/);
  assert.throws(() => validateSafeAssetDir(path.join(linkSub, "nested")), /INVALID_ASSET_DIR/);
  assert.throws(() => validateSafeAssetDir(path.join(dir, ".git", "assets")), /INVALID_ASSET_DIR/);
  assert.throws(() => validateSafeAssetDir(path.join(dir, ".ssh", "assets")), /INVALID_ASSET_DIR/);
  assert.throws(() => validateSafeAssetDir(path.parse(dir).root), /INVALID_ASSET_DIR/);
  const existingFile = path.join(dir, "file.txt");
  fs.writeFileSync(existingFile, "x");
  assert.throws(() => validateSafeAssetDir(existingFile), /INVALID_ASSET_DIR/);

  // Magic-byte sniffing (ignores extensions/headers)
  assert.deepEqual(sniffImageFormat(PNG_1X1), { ext: "png", mime: "image/png" });
  assert.deepEqual(sniffImageFormat(WEBP_MIN), { ext: "webp", mime: "image/webp" });
  assert.equal(sniffImageFormat(Buffer.from("<html>not an image</html>")), null);

  // Host allowlist
  assert.equal(isAllowedImageUrl("https://lh3.googleusercontent.com/gg/abc"), true);
  assert.equal(isAllowedImageUrl("https://gemini.google.com/img/abc"), true);
  assert.equal(isAllowedImageUrl("data:image/png;base64,AAAA"), true);
  assert.equal(isAllowedImageUrl("blob:https://gemini.google.com/1234"), true);
  assert.equal(isAllowedImageUrl("https://evil.example.com/a.png"), false);
  assert.equal(isAllowedImageUrl("https://user:pass@lh3.googleusercontent.com/a.png"), false);
  assert.equal(isAllowedImageUrl("http://lh3.googleusercontent.com/a.png"), false);

  // End-to-end saveTurnImages with fake authenticated browser context
  const fakePage = {
    url: () => "https://gemini.google.com/app/imgchat",
    context: () => ({
      request: {
        async get(url) {
          if (url.includes("real-png")) return { ok: () => true, url: () => url, body: async () => PNG_1X1 };
          if (url.includes("dup-png")) return { ok: () => true, url: () => url, body: async () => PNG_1X1 };
          if (url.includes("spoof-html")) return { ok: () => true, url: () => url, body: async () => Buffer.from("<html>login</html>") };
          if (url.includes("webp")) return { ok: () => true, url: () => url, body: async () => WEBP_MIN };
          return { ok: () => false, status: () => 404 };
        },
      },
    }),
    async evaluate(_fn, arg) {
      if (arg?.collectImages) {
        return [
          { src: "https://lh3.googleusercontent.com/gg/real-png", width: 1024, height: 1024 },
          { src: "https://lh3.googleusercontent.com/gg/dup-png", width: 1024, height: 1024 },
          { src: "https://lh3.googleusercontent.com/gg/spoof-html", width: 512, height: 512 },
          { src: "https://evil.example.com/steal.png", width: 512, height: 512 },
          { src: "https://lh3.googleusercontent.com/gg/webp", width: 800, height: 600 },
        ];
      }
      return {
        state: "ready", ready: true, logged_in: true, hasEditor: true,
        url: "https://gemini.google.com/app/imgchat",
      };
    },
    title: async () => "Google Gemini",
  };

  const outDir = path.join(dir, "saved-imgs");
  const res = await saveTurnImages(fakePage, "https://gemini.google.com/app/imgchat", {
    output_dir: outDir, max_images: 4, prefix: "hero",
  });
  assert.equal(res.ok, true);
  assert.equal(res.saved.length, 2);
  assert.equal(res.saved[0].mime, "image/png");
  assert.equal(res.saved[1].mime, "image/webp");
  assert.ok(fs.existsSync(res.saved[0].path));
  assert.ok(fs.existsSync(res.saved[1].path));
  assert.equal(Buffer.compare(fs.readFileSync(res.saved[0].path), PNG_1X1), 0);
  assert.ok(res.skipped.some(s => s.reason === "duplicate_image"));
  assert.ok(res.skipped.some(s => s.reason === "unsupported_image_format"));
  assert.ok(res.skipped.some(s => s.reason === "disallowed_image_url"));
});

test("Pillar 3: verified_patch validates hunks strictly against immutable snapshots, rejects drift/overlaps/secrets, and works in delegation", async t => {
  const { verifyStructuredPatch } = await import("../patch-verifier.mjs");
  const { buildComposedPrompt } = await import("../context-packer.mjs");
  const { passesResultCheck } = await import("../batch.mjs");
  const api = await import("../index.mjs?v4patch");

  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "collab-v4-patch-"));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const { execFileSync } = await import("node:child_process");
  execFileSync("git", ["init", "-q", dir], { windowsHide: true });
  execFileSync("git", ["-C", dir, "-c", "user.name=T", "-c", "user.email=t@local", "commit", "--allow-empty", "-qm", "init"], { windowsHide: true });
  const mathPath = path.join(dir, "math.js");
  fs.writeFileSync(mathPath, "export function add(a, b) {\n  return a - b;\n}\nexport const zero = 0;\n");

  const composed = buildComposedPrompt({
    prompt: "Fix add", preset: "patch_structured",
    contextFiles: ["math.js:1-3"], projectRoot: dir,
  });
  assert.equal(composed.snapshots.length, 1);
  assert.equal(composed.snapshots[0].file, "math.js");

  // Valid unique hunk
  const goodJson = JSON.stringify({
    summary: "Fix subtraction bug in add()",
    edits: [{
      file: "math.js",
      search: "export function add(a, b) {\n  return a - b;\n}",
      replace: "export function add(a, b) {\n  return a + b;\n}",
      reason: "Addition should use +",
    }],
  });
  const good = verifyStructuredPatch(goodJson, composed.snapshots);
  assert.equal(good.verified, true);
  assert.equal(good.warning, null);
  assert.equal(good.edits[0].start_line, 1);
  assert.equal(good.edits[0].end_line, 3);
  assert.match(good.edits[0].unified_diff, /@@ -1,3 \+1,3 @@/);
  assert.match(good.edits[0].unified_diff, /-  return a - b;/);
  assert.match(good.edits[0].unified_diff, /\+  return a \+ b;/);
  assert.equal(passesResultCheck("verified_patch", { patch: good, patch_warning: null }), true);

  // Model-invented file outside snapshot -> unverified (never reads disk!)
  const outside = verifyStructuredPatch(JSON.stringify({
    summary: "Touch outside",
    edits: [{ file: "secret.js", search: "x", replace: "y", reason: "nope" }],
  }), composed.snapshots);
  assert.equal(outside.verified, false);
  assert.equal(outside.edits[0].diagnostic, "file_not_in_snapshot");

  // Hallucinated anchor -> anchor_not_found
  const missing = verifyStructuredPatch(JSON.stringify({
    summary: "Bad anchor",
    edits: [{ file: "math.js", search: "return a * b;", replace: "return a + b;", reason: "drift" }],
  }), composed.snapshots);
  assert.equal(missing.verified, false);
  assert.equal(missing.edits[0].diagnostic, "anchor_not_found");

  // Ambiguous anchor -> anchor_ambiguous
  const dupComposed = buildComposedPrompt({
    prompt: "Check dup", preset: "patch_structured",
    contextFiles: ["dup.js"], projectRoot: dir,
  });
  fs.writeFileSync(path.join(dir, "dup.js"), "const x = 1;\nconst x = 1;\n");
  const dupComp2 = buildComposedPrompt({
    prompt: "Check dup", preset: "patch_structured",
    contextFiles: ["dup.js"], projectRoot: dir,
  });
  const ambig = verifyStructuredPatch(JSON.stringify({
    summary: "Ambiguous",
    edits: [{ file: "dup.js", search: "const x = 1;", replace: "const x = 2;", reason: "ambig" }],
  }), dupComp2.snapshots);
  assert.equal(ambig.verified, false);
  assert.equal(ambig.edits[0].diagnostic, "anchor_ambiguous");
  assert.equal(dupComposed.snapshots.length, 0);

  // Overlapping edits in same file -> overlapping_edit
  const overlap = verifyStructuredPatch(JSON.stringify({
    summary: "Overlap",
    edits: [
      { file: "math.js", search: "export function add(a, b) {\n  return a - b;", replace: "export function add(a, b) {\n  return a + b;", reason: "e1" },
      { file: "math.js", search: "  return a - b;\n}", replace: "  return a + b;\n}", reason: "e2" },
    ],
  }), composed.snapshots);
  assert.equal(overlap.verified, false);
  assert.equal(overlap.edits[1].diagnostic, "overlapping_edit");

  // Secret in model replacement -> flagged as secret_detected and fails verified_patch
  const secretPatch = verifyStructuredPatch(JSON.stringify({
    summary: "Leak",
    edits: [{ file: "math.js", search: "return a - b;", replace: 'return "ghp_' + "x".repeat(30) + '";', reason: "bad" }],
  }), composed.snapshots);
  assert.equal(secretPatch.verified, false);
  assert.equal(secretPatch.warning, "SECRET_IN_PATCH");
  assert.equal(secretPatch.edits[0].diagnostic, "secret_detected");

  // Sequential delegation supports result_check: "verified_patch" with immutable pre-dispatch snapshot!
  const calls = [];
  const delegated = await api.handleDelegate({
    prompt: "实现并修复 math.js 中的加法函数 bug",
    strategy: "sequential",
    project_root: dir,
    context_files: ["math.js"],
    result_check: "verified_patch",
    wait_seconds: 10,
  }, async ({ prompt }) => {
    calls.push(prompt);
    const isRevision = calls.length === 3;
    return {
      ok: true,
      conversation_url: "https://gemini.google.com/app/p" + calls.length,
      response: isRevision ? goodJson : "draft or critique text",
      response_chars: 40,
    };
  });
  assert.equal(delegated.ok, true);
  assert.equal(delegated.status, "completed");
  const final = await api.handleTaskStatus({ task_id: delegated.final_task_id });
  assert.equal(final.patch.verified, true);
  assert.equal(final.patch.edits[0].start_line, 1);
  // Original file on disk must NEVER be modified by MCP!
  assert.match(fs.readFileSync(mathPath, "utf8"), /return a - b;/);
});

test("Pillar 4: MCP server exposes 18 annotated tools, emits notifications/progress on progressToken, and validates canvas_artifact", async t => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "collab-v4-mcp-"));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const entry = path.join(serverDir, "index.mjs");
  const child = spawn(process.execPath, [entry], {
    stdio: ["pipe", "pipe", "pipe"], windowsHide: true,
    env: {
      ...process.env, HOME: dir, USERPROFILE: dir, GEMINI_BROWSER_PORT: "0",
      GEMINI_EDGE_SESSIONS_FILE: path.join(dir, "sessions.json"),
    },
  });
  t.after(() => child.kill());

  let buf = "";
  const replies = new Map();
  const notifications = [];
  const waiters = new Map();
  child.stdout.on("data", chunk => {
    buf += chunk.toString("utf8");
    for (let i; (i = buf.indexOf("\n")) !== -1; ) {
      const line = buf.slice(0, i).trim();
      buf = buf.slice(i + 1);
      if (!line) continue;
      const msg = JSON.parse(line);
      if (msg.id !== undefined) {
        replies.set(msg.id, msg);
        waiters.get(msg.id)?.(msg);
      } else {
        notifications.push(msg);
      }
    }
  });
  const send = (obj) => child.stdin.write(JSON.stringify({ jsonrpc: "2.0", ...obj }) + "\n");
  const call = (id, method, params) => new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error("timeout " + id)), 10000);
    waiters.set(id, msg => { clearTimeout(timer); waiters.delete(id); resolve(msg); });
    send({ id, method, params });
  });

  const init = await call(1, "initialize", {
    protocolVersion: "2025-11-25", capabilities: {}, clientInfo: { name: "v4-test", version: "1" },
  });
  assert.equal(init.result.serverInfo.version, "4.3.0");
  send({ method: "notifications/initialized", params: {} });

  const list = await call(2, "tools/list", {});
  const tools = list.result.tools;
  assert.equal(tools.length, 18);
  for (const tool of tools) {
    assert.ok(tool.annotations && typeof tool.annotations === "object", `${tool.name} missing annotations`);
    assert.equal(typeof tool.annotations.readOnlyHint, "boolean", `${tool.name} missing readOnlyHint`);
    assert.equal(typeof tool.annotations.openWorldHint, "boolean", `${tool.name} missing openWorldHint`);
  }
  assert.equal(tools.find(x => x.name === "gemini_web_doctor").annotations.readOnlyHint, true);
  assert.equal(tools.find(x => x.name === "gemini_web_read_chat").annotations.readOnlyHint, true);
  assert.equal(tools.find(x => x.name === "gemini_web_task_start").annotations.openWorldHint, true);
  assert.equal(tools.find(x => x.name === "gemini_web_save_assets").annotations.readOnlyHint, false);

  // Mutually exclusive research_report + canvas_artifact rejected cleanly
  const conflict = await call(3, "tools/call", {
    name: "gemini_web_read_chat",
    arguments: { conversation_url: "https://gemini.google.com/app/abc", research_report: true, canvas_artifact: true },
  });
  assert.equal(conflict.result.isError, true);
  assert.equal(JSON.parse(conflict.result.content[0].text).error, "INVALID_READ_OPTIONS");

  // Invalid save_assets output_dir rejected before touching browser
  const badAsset = await call(4, "tools/call", {
    name: "gemini_web_save_assets",
    arguments: { conversation_url: "https://gemini.google.com/app/abc", output_dir: path.join(dir, ".git", "x") },
  });
  assert.equal(badAsset.result.isError, true);
  assert.equal(JSON.parse(badAsset.result.content[0].text).error, "INVALID_ASSET_DIR");

  // Progress notifications fire when _meta.progressToken is supplied on task_start!
  const started = await call(5, "tools/call", {
    name: "gemini_web_task_start",
    arguments: { prompt: "offline progress test", auto_launch: false, wait_seconds: 2 },
    _meta: { progressToken: "tok-v4-progress" },
  });
  assert.ok(started.result);
  assert.ok(
    notifications.some(n => n.method === "notifications/progress" && n.params?.progressToken === "tok-v4-progress"),
    `expected notifications/progress for tok-v4-progress, got ${JSON.stringify(notifications)}`
  );
  // Progress notifications must never leak prompts!
  assert.doesNotMatch(JSON.stringify(notifications), /offline progress test/);
});
