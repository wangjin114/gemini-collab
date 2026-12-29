import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { createRequire } from "node:module";
import { setTimeout as delay } from "node:timers/promises";

const { chromium } = createRequire(new URL("../server/package.json", import.meta.url))("playwright-core");

// Cross the real loopback CDP + PID/profile checks. No Google login or network
// needed. Both editors must submit BEFORE either fake model can respond.
test("two account workers concurrently send and resume the same session key in separate Edge profiles", {
  skip: process.env.TEST_EDGE !== "1" || process.platform !== "win32", timeout: 90000,
}, async t => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), "collab-dual-edge-"));
  const root = path.join(home, ".gemini", "collab-accounts");
  const names = ["work", "study"];
  const contexts = [];
  const original = { ...process.env };
  let router;
  t.after(async () => {
    await router?.close();
    await Promise.all(contexts.map(c => c.close()));
    process.env = original;
    fs.rmSync(home, { recursive: true, force: true, maxRetries: 5 });
  });
  const ports = [];
  for (const account of names) {
    const profile = path.join(root, account, "edge", "profile");
    const context = await chromium.launchPersistentContext(profile, {
      channel: "msedge", headless: true, serviceWorkers: "block",
      args: ["--remote-debugging-address=127.0.0.1", "--remote-debugging-port=0",
        "--no-proxy-server", "--host-resolver-rules=MAP * ~NOTFOUND"],
    });
    contexts.push(context);
    ports.push(Number(fs.readFileSync(path.join(profile, "DevToolsActivePort"), "utf8").split("\n")[0]));
    await context.route("**/*", route => route.fulfill({ contentType: "text/html", body: `<!doctype html>
      <div data-testid="remy-plan-pill"></div>
      <rich-textarea><div class="ql-editor" contenteditable="true"><p><br></p></div></rich-textarea>
      <button class="send-button">Send</button>
      <script>
        window.sent = [];
        document.querySelector("button").onclick = () => {
          const editor = document.querySelector(".ql-editor");
          window.sent.push(editor.innerText);
          const user = document.createElement("user-query");
          user.innerText = editor.innerText;
          document.body.append(user);
          editor.innerHTML = "<p><br></p>";
          history.replaceState({}, "", "/app/${account}");
          window.respond = () => {
            const response = document.createElement("model-response");
            response.innerText = "reply-${account}";
            document.body.append(response);
          };
        };
      </script>` }));
  }
  process.env.USERPROFILE = process.env.HOME = home;
  process.env.GEMINI_MAX_TABS = "1";
  for (const key of ["GEMINI_BROWSER_PROFILE", "GEMINI_EDGE_PROFILE", "GEMINI_EDGE_SESSIONS_FILE",
    "GEMINI_METRICS_FILE", "GEMINI_BROWSER_PATH", "GEMINI_EDGE_PATH"]) delete process.env[key];
  const { AccountRouter, accountCatalog } = await import("../server/accounts.mjs");
  const make = ports => new AccountRouter(accountCatalog(9333, "edge",
    names.map((n, i) => n + ":" + ports[i]).join(",")), () => assert.fail("unexpected default fallback"));
  router = make(ports);
  const call = (name, account, args = {}) => router.call("gemini_web_" + name, { account, ...args });
  const statuses = await Promise.all(names.map(n => call("status", n)));
  for (const status of statuses) assert.equal(status.browser_running, true, JSON.stringify(status));
  const requests = names.map(account => call("ask", account, {
    prompt: "only-" + account, session_key: "shared", mode: "sync", auto_launch: false, timeout_seconds: 30,
  }));
  const pages = await Promise.all(contexts.map(async (context, index) => {
    for (let attempt = 0; attempt < 160; attempt++) {
      const page = context.pages().find(p => p.url().endsWith("/app/" + names[index]));
      if (page) return page;
      await delay(100);
    }
    assert.fail("Concurrent submissions missing: " + JSON.stringify(await Promise.all(requests)));
  }));
  for (const [i, page] of pages.entries()) {
    assert.deepEqual(await page.evaluate(() => window.sent), ["only-" + names[i]]);
  }
  await Promise.all(pages.map(p => p.evaluate(() => window.respond())));
  const results = await Promise.all(requests);
  for (const [i, result] of results.entries()) {
    assert.equal(result.response, "reply-" + names[i], JSON.stringify(result));
    assert.equal(result.account, names[i]);
    assert.equal(result.conversation_url, "https://gemini.google.com/app/" + names[i]);
  }
  await router.close();
  router = make(ports);
  const resumed = await Promise.all(names.map(n => call("read_chat", n, { session_key: "shared" })));
  for (const [i, result] of resumed.entries()) {
    assert.equal(result.conversation_url, results[i].conversation_url, JSON.stringify(result));
    assert.equal(result.response, results[i].response);
  }
  await router.close();
  router = make([...ports].reverse());
  const wrong = await call("status", "work");
  assert.equal(wrong.error, "BROWSER_PROFILE_MISMATCH", JSON.stringify(wrong));
});
