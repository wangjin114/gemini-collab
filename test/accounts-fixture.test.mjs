import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { createRequire } from "node:module";
import { setTimeout as delay } from "node:timers/promises";
import { openClient } from "../server/test-support/stdio-client.mjs";

const { chromium } = createRequire(new URL("../server/package.json", import.meta.url))("playwright-core");

const edgeTest = {
  skip: process.env.TEST_EDGE !== "1" || process.platform !== "win32", timeout: 90000,
};

async function launchProfiles(home, names, contexts) {
  const root = path.join(home, ".gemini", "collab-accounts");
  const ports = [];
  for (const account of names) {
    const profile = account === "default" ? path.join(home, "primary") : path.join(root, account, "edge", "profile");
    const context = await chromium.launchPersistentContext(profile, {
      channel: "msedge", headless: true, serviceWorkers: "block",
      args: ["--remote-debugging-address=127.0.0.1", "--remote-debugging-port=0",
        "--no-proxy-server", "--host-resolver-rules=MAP * ~NOTFOUND"],
    });
    contexts.push(context);
    ports.push(Number(fs.readFileSync(path.join(profile, "DevToolsActivePort"), "utf8").split("\n")[0]));
    await context.route("**/*", route => {
      const reqUrl = route.request().url();
      const delayedChat = reqUrl.includes("/app/delayed-" + account);
      const missingChat = reqUrl.includes("/app/missing-" + account);
      return route.fulfill({ contentType: "text/html", body: `<!doctype html>
      <div data-testid="remy-plan-pill"></div>
      <rich-textarea><div class="ql-editor" contenteditable="true"><p><br></p></div></rich-textarea>
      <button class="send-button">Send</button>
      ${missingChat ? '<div role="alert">Unable to load conversation</div>' : ""}
      <script>
        window.sent = [];
        ${delayedChat ? `setTimeout(() => {
          const u = document.createElement("user-query");
          u.innerText = "cold-prompt-${account}";
          const r = document.createElement("model-response");
          r.innerText = "cold-hydrated-${account}";
          document.body.append(u, r);
        }, 900);` : ""}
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
      </script>` });
    });
  }
  return ports;
}

// Cross the real loopback CDP + PID/profile checks. No Google login or network
// needed. Both editors must submit BEFORE either fake model can respond.
test("two account workers concurrently send and resume the same session key in separate Edge profiles", edgeTest, async t => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), "collab-dual-edge-"));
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
  const ports = await launchProfiles(home, names, contexts);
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
  const quota = await call("quota", "work");
  assert.equal(quota.ok, false);
  assert.equal(quota.error, "BROWSER_PROFILE_MISMATCH");
  assert.equal(quota.summary.running_accounts, 1);
  assert.equal(quota.recommended_account, null);
});

test("one MCP batch sends on default and secondary concurrently, returns both replies by ID", edgeTest, async t => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), "collab-batch-edge-"));
  const names = ["default", "second"], contexts = [];
  let client;
  t.after(async () => {
    try { await client?.close(); }
    finally {
      await Promise.all(contexts.map(c => c.close()));
      fs.rmSync(home, { recursive: true, force: true, maxRetries: 5 });
    }
  });
  const ports = await launchProfiles(home, names, contexts);
  const env = { ...process.env, HOME: home, USERPROFILE: home, GEMINI_BROWSER: "edge",
    GEMINI_BROWSER_PORT: String(ports[0]), GEMINI_BROWSER_PROFILE: path.join(home, "primary"),
    GEMINI_EDGE_SESSIONS_FILE: path.join(home, "sessions.json"), GEMINI_MAX_TABS: "1",
    GEMINI_ACCOUNTS: "second:" + ports[1], GEMINI_BROWSER_PATH: "", GEMINI_EDGE_PATH: "", GEMINI_METRICS_FILE: "" };
  client = await openClient(env);
  const { call } = client;
  const login = contexts[1].pages()[0];
  await login.goto("https://accounts.google.com/?code=fake-private");
  const shot = path.join(home, "forbidden.png");
  const status = await call("status", { account: "second", screenshot_path: shot });
  assert.equal(status.state, "login_required");
  assert.equal(status.open_gemini_tabs, 0);
  assert.equal(fs.existsSync(shot), false);
  assert.doesNotMatch(JSON.stringify(status), /fake-private/);
  await login.goto("about:blank");
  const tasks = names.map(account => ({
    account, id: account, session_key: "shared", prompt: "only-" + account, auto_launch: false, timeout_seconds: 30,
  }));
  const batch = await call("batch_start", { tasks });
  assert.ok(batch.batch_id, JSON.stringify(batch));
  const pages = await Promise.all(contexts.map(async (context, i) => {
    for (let attempt = 0; attempt < 250; attempt++) {
      const page = context.pages().find(p => p.url().endsWith("/app/" + names[i]));
      if (page) return page;
      await delay(100);
    }
    assert.fail(JSON.stringify(await call("task_status", { batch_id: batch.batch_id })));
  }));
  const active = await call("task_status", { all_accounts: true });
  assert.equal(active.tasks.filter(t => t.status === "running").length, 2);
  for (const [i, page] of pages.entries()) {
    assert.deepEqual(await page.evaluate(() => window.sent), ["only-" + names[i]]);
  }
  await Promise.all(pages.map(page => page.evaluate(() => window.respond())));
  const done = await call("task_status", { batch_id: batch.batch_id, wait_seconds: 20 });
  assert.equal(done.status, "completed", JSON.stringify(done));
  assert.equal(done.counts.completed, 2);
  assert.doesNotMatch(JSON.stringify(done), /only-|reply-/);
  for (const [i, item] of done.tasks.entries()) {
    const reply = await call("task_status", { task_id: item.task_id });
    assert.equal(reply.account, names[i]);
    assert.equal(reply.response, "reply-" + names[i]);
    assert.equal(reply.conversation_url, "https://gemini.google.com/app/" + names[i]);
  }
  await client.close();
  client = await openClient(env);
  // 1) Completed multi-account batch and individual task IDs remain discoverable after MCP restart
  const persistedBatch = await client.call("task_status", { batch_id: batch.batch_id });
  assert.equal(persistedBatch.ok, true, JSON.stringify(persistedBatch));
  assert.equal(persistedBatch.status, "completed");
  assert.equal(persistedBatch.counts.completed, 2);
  assert.deepEqual(persistedBatch.tasks.map(t => t.account), names);
  for (const [i, item] of done.tasks.entries()) {
    const recovered = await client.call("task_status", { task_id: item.task_id });
    assert.equal(recovered.ok, true, JSON.stringify(recovered));
    assert.equal(recovered.account, names[i]);
    assert.equal(recovered.status, "completed");
    assert.equal(recovered.recovered_from_history, true);
    assert.equal(recovered.response_cached, false);
    assert.equal(recovered.response, null);
    assert.equal(recovered.conversation_url, "https://gemini.google.com/app/" + names[i]);
    assert.equal(recovered.session_key, "shared");
  }
  // 2) Resume original open chats by session_key
  for (const account of names) {
    const resumed = await client.call("read_chat", { account, session_key: "shared" });
    assert.equal(resumed.response, "reply-" + account);
  }
  // 3) Cold-start navigation where editor mounts immediately and turns hydrate 900ms later
  const coldReads = await Promise.all(names.map(account =>
    client.call("read_chat", { account, conversation_url: "https://gemini.google.com/app/delayed-" + account })
  ));
  for (const [i, res] of coldReads.entries()) {
    assert.equal(res.ok, true, JSON.stringify(res));
    assert.equal(res.response, "cold-hydrated-" + names[i]);
    assert.equal(res.response_count, 1);
  }
  // 4) Missing conversation banner fails fast with CHAT_NOT_FOUND
  const missing = await client.call("read_chat", {
    account: "second", conversation_url: "https://gemini.google.com/app/missing-second",
  });
  assert.equal(missing.ok, false);
  assert.equal(missing.error, "CHAT_NOT_FOUND");
});
