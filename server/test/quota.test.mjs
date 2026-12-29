import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { geminiPath, geminiUsagePath, requireGeminiUsage } from "../browser-safety.mjs";
import { validateSafeHtmlPath } from "../context-packer.mjs";
import {
  buildQuotaReport,
  clearQuotaCache,
  formatQuotaTextChart,
  parseQuotaSnapshot,
  readGeminiQuotaFromBrowser,
  renderQuotaDashboardHtml,
  scoreAccountHeadroom,
  writeQuotaDashboardHtml,
} from "../quota.mjs";

test("geminiUsagePath strictly isolates /usage from chat /app URLs", () => {
  assert.equal(geminiUsagePath("https://gemini.google.com/usage"), "/usage");
  assert.equal(geminiUsagePath("https://gemini.google.com/u/1/usage/"), "/u/1/usage");
  assert.equal(geminiUsagePath("https://gemini.google.com/app"), null);
  assert.equal(geminiUsagePath("https://evil.example/usage"), null);
  assert.equal(geminiPath("https://gemini.google.com/usage"), null);
  assert.throws(() => requireGeminiUsage("https://gemini.google.com/app/abc"), /UNTRUSTED_GEMINI_URL/);
});

test("parseQuotaSnapshot parses Chinese & English /usage DOM without misclassifying upsell text as Ultra", () => {
  const zh = parseQuotaSnapshot({
    header_text: "用量限额\nPRO\n方案的用量限额决定你在一段时间内可享受的 Gemini 用量。",
    updated_text: "刚刚更新",
    current_text: "当前用量\ninfo\n已使用 1%\n重置时间：20:45",
    current_bar_style: "--x-width: 1%;",
    weekly_text: "每周限额\n重置时间：1月2日17:45\n已使用 12%",
    weekly_bar_style: null,
  });
  assert.equal(zh.ok, true);
  assert.equal(zh.quota.plan_tier, "PRO");
  assert.equal(zh.quota.status, "ok");
  assert.equal(zh.quota.updated_text, "刚刚更新");
  assert.deepEqual(zh.quota.current, { used_pct: 1, remaining_pct: 99, reset_text: "20:45" });
  assert.deepEqual(zh.quota.weekly, { used_pct: 12, remaining_pct: 88, reset_text: "1月2日17:45" });

  const en = parseQuotaSnapshot({
    header_text: "Usage limits\nPRO\nYour plan's limits determine how much you can use Gemini over time.",
    updated_text: "Updated just now",
    current_text: "Current usage\ninfo\n84% used\nResets at 10:26 PM",
    current_bar_style: "--x-width: 84%;",
    weekly_text: "Weekly limit\nResets Jan 5 at 5:26 PM\n20% used",
  });
  assert.equal(en.ok, true);
  assert.equal(en.quota.plan_tier, "PRO");
  assert.equal(en.quota.status, "warning");
  assert.deepEqual(en.quota.current, { used_pct: 84, remaining_pct: 16, reset_text: "10:26 PM" });
  assert.deepEqual(en.quota.weekly, { used_pct: 20, remaining_pct: 80, reset_text: "Jan 5 at 5:26 PM" });

  const exhausted = parseQuotaSnapshot({
    header_text: "Usage limits\nULTRA",
    current_text: "Current usage\n100% used\nResets at 11:00 PM",
    weekly_text: "Weekly limit\n50% used",
  });
  assert.equal(exhausted.ok, true);
  assert.equal(exhausted.quota.plan_tier, "ULTRA");
  assert.equal(exhausted.quota.status, "exhausted");
  assert.equal(exhausted.quota.current.remaining_pct, 0);

  const barOnly = parseQuotaSnapshot({
    header_text: "Usage limits\nFREE",
    current_text: "Current usage\nResets at 09:00",
    current_bar_style: "--x-width: 35%;",
    weekly_text: "",
  });
  assert.equal(barOnly.ok, true);
  assert.equal(barOnly.quota.plan_tier, "FREE");
  assert.equal(barOnly.quota.current.used_pct, 35);
  assert.equal(barOnly.quota.current.remaining_pct, 65);

  assert.equal(parseQuotaSnapshot({ is_logged_out: true }).error, "LOGIN_REQUIRED");
  assert.equal(parseQuotaSnapshot({ captcha_found: true }).error, "VERIFICATION_REQUIRED");
  assert.equal(parseQuotaSnapshot({ header_text: "Usage", current_text: "" }).error, "QUOTA_UNAVAILABLE");
});

test("buildQuotaReport ranks accounts by remaining headroom, load, and rate limits, and renders safe escaped HTML", (t) => {
  const report = buildQuotaReport([
    {
      account: "default", port: 9333, browser: "edge", browser_running: true, logged_in: true,
      running_tasks: 2, queued_tasks: 1,
      quota: {
        plan_tier: "PRO", status: "warning", updated_text: "刚刚更新",
        current: { used_pct: 82, remaining_pct: 18, reset_text: "20:45" },
        weekly: { used_pct: 40, remaining_pct: 60, reset_text: "1月2日17:45" },
      },
      metrics_summary: { requests: 20, rate_limited_requests: 2, rate_limited_rate: 0.1 },
    },
    {
      account: "account2", port: 9334, browser: "edge", browser_running: true, logged_in: true,
      running_tasks: 0, queued_tasks: 0,
      quota: {
        plan_tier: "PRO", status: "ok", updated_text: "Updated just now",
        current: { used_pct: 2, remaining_pct: 98, reset_text: "10:26 PM <script>alert(1)</script>" },
        weekly: { used_pct: 0, remaining_pct: 100, reset_text: "Jan 5 at 5:26 PM" },
      },
      metrics_summary: { requests: 5, rate_limited_requests: 0, rate_limited_rate: 0 },
    },
    {
      account: "account3", port: 9335, browser: "edge", browser_running: false, logged_in: null,
      running_tasks: 0, queued_tasks: 0, state: "browser_not_running", quota: null,
    },
  ]);

  assert.equal(report.recommended_account, "account2");
  assert.equal(report.summary.total_accounts, 3);
  assert.equal(report.summary.running_accounts, 2);
  assert.equal(report.summary.quota_ready_accounts, 2);
  assert.equal(report.summary.avg_current_remaining_pct, 58);
  assert.equal(report.summary.avg_weekly_remaining_pct, 80);
  assert.ok(scoreAccountHeadroom(report.accounts[1]) > scoreAccountHeadroom(report.accounts[0]));

  const text = formatQuotaTextChart(report);
  assert.match(text, /account2\s+\[PRO\s*\] 5h \[█░+/);
  assert.match(text, /account3\s+\[OFFLINE\]/);
  assert.match(text, /Recommended: account2/);

  const html = renderQuotaDashboardHtml(report);
  assert.match(html, /<!doctype html>/i);
  assert.doesNotMatch(html, /<script>alert\(1\)<\/script>/);
  assert.match(html, /&lt;script&gt;alert\(1\)&lt;\/script&gt;/);
  assert.match(html, /Account Usage Comparison/);

  const embedded = renderQuotaDashboardHtml(report, { embedded: true });
  assert.match(embedded, /background:\s*transparent/);
  assert.doesNotMatch(embedded, /100vh|height:\s*100%/);

  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "collab-quota-html-"));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const outPath = path.join(dir, "reports", "quota.html");
  const saved = writeQuotaDashboardHtml(outPath, report);
  assert.equal(saved, outPath);
  assert.equal(fs.readFileSync(outPath, "utf8"), html);

  assert.throws(() => validateSafeHtmlPath(path.join(dir, "bad.txt")), /INVALID_QUOTA_HTML_PATH/);
  assert.throws(() => validateSafeHtmlPath(path.join(dir, ".git", "q.html")), /INVALID_QUOTA_HTML_PATH/);
  assert.throws(() => validateSafeHtmlPath(path.join(dir, "collab-accounts", "q.html")), /INVALID_QUOTA_HTML_PATH/);
  const linkDir = path.join(dir, "link-out");
  fs.symlinkSync(path.join(dir, "reports"), linkDir, "junction");
  assert.throws(() => validateSafeHtmlPath(path.join(linkDir, "q.html")), /INVALID_QUOTA_HTML_PATH/);
});

test("readGeminiQuotaFromBrowser caches valid readings, refreshes on demand, and always closes temporary tabs", async () => {
  clearQuotaCache();
  let created = 0;
  let closed = 0;
  let pct = 5;
  const mockBrowser = {
    contexts: () => [{
      async newPage() {
        created++;
        let curUrl = "about:blank";
        let isClosed = false;
        return {
          url: () => curUrl,
          isClosed: () => isClosed,
          async goto(u) { curUrl = u; },
          async waitForFunction() {},
          async evaluate() {
            return {
              url: curUrl,
              title: "Usage",
              captcha_found: false,
              is_logged_out: false,
              updated_text: "Updated just now",
              current_text: `Current usage\n${pct}% used\nResets at 10:00 PM`,
              current_bar_style: `--x-width: ${pct}%;`,
              weekly_text: "Weekly limit\n1% used\nResets Jan 5",
              weekly_bar_style: null,
              header_text: "Usage limits\nPRO",
            };
          },
          async close() { isClosed = true; closed++; },
        };
      },
    }],
  };

  const first = await readGeminiQuotaFromBrowser(mockBrowser);
  assert.equal(first.ok, true);
  assert.equal(first.cached, false);
  assert.equal(first.quota.current.used_pct, 5);
  assert.equal(created, 1);
  assert.equal(closed, 1);

  pct = 12;
  const second = await readGeminiQuotaFromBrowser(mockBrowser);
  assert.equal(second.cached, true);
  assert.equal(second.quota.current.used_pct, 5);
  assert.equal(created, 1);

  const third = await readGeminiQuotaFromBrowser(mockBrowser, { refresh: true });
  assert.equal(third.cached, false);
  assert.equal(third.quota.current.used_pct, 12);
  assert.equal(created, 2);
  assert.equal(closed, 2);
});
