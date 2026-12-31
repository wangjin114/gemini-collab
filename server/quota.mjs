import { randomBytes } from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { geminiUsagePath, requireGeminiUsage } from "./browser-safety.mjs";
import { validateSafeHtmlPath } from "./context-packer.mjs";
import { TabLocks } from "./tab-locks.mjs";

export const GEMINI_USAGE_URL = "https://gemini.google.com/usage";
export const QUOTA_CACHE_TTL_MS = 60_000;

const quotaCache = new Map();

export function clearQuotaCache() {
  quotaCache.clear();
}

function clampPct(value) {
  const n = Number(value);
  if (!Number.isFinite(n)) return null;
  return Math.max(0, Math.min(100, Math.round(n)));
}

function parsePctFromText(text) {
  const m = String(text || "").match(/(\d{1,3})\s*%/);
  return m ? clampPct(m[1]) : null;
}

function parsePctFromStyle(style) {
  const m = String(style || "").match(/--x-width\s*:\s*(\d{1,3}(?:\.\d+)?)\s*%/i);
  return m ? clampPct(m[1]) : null;
}

function parseResetText(text) {
  const lines = String(text || "")
    .split(/\r?\n/)
    .map((line) => line.replace(/\s+/g, " ").trim())
    .filter(Boolean);
  for (const line of lines) {
    const m = line.match(/(?:重置时间|刷新时间|Resets?(?:\s+at)?|リセット(?:時間)?)[：:\s]*(.+)$/i);
    if (m && m[1].trim()) {
      const cleaned = m[1]
        .replace(/\s*(?:已使用\s*\d{1,3}\s*%|\d{1,3}\s*%\s*(?:used|使用済み)?).*$/i, "")
        .trim();
      if (cleaned) return cleaned.slice(0, 80);
    }
  }
  return null;
}

function parsePlanTier(headerText) {
  const lines = String(headerText || "")
    .split(/\r?\n/)
    .map((line) => line.replace(/\s+/g, " ").trim())
    .filter(Boolean)
    .slice(0, 5);
  for (const line of lines) {
    if (/^(?:Google\s+)?(?:AI\s+)?Ultra$/i.test(line)) return "ULTRA";
    if (/^(?:Google\s+)?(?:AI\s+)?Pro$/i.test(line)) return "PRO";
    if (/^(?:Google\s+)?(?:AI\s+)?Plus$/i.test(line)) return "PLUS";
    if (/^(?:Free|免费版?)$/i.test(line)) return "FREE";
  }
  const joined = lines.join(" ");
  if (/\bAI\s+Ultra\b/i.test(joined)) return "ULTRA";
  if (/\bAI\s+Pro\b|\bPRO\b/.test(joined)) return "PRO";
  if (/\bAI\s+Plus\b|\bPLUS\b/.test(joined)) return "PLUS";
  return null;
}

function parseWindowBlock(text, barStyle) {
  const used = parsePctFromText(text) ?? parsePctFromStyle(barStyle);
  const reset = parseResetText(text);
  return {
    used_pct: used,
    remaining_pct: used === null ? null : 100 - used,
    reset_text: reset,
  };
}

export function parseQuotaSnapshot(raw = {}) {
  if (raw.captcha_found) {
    return {
      ok: false,
      state: "verification_required",
      error: "VERIFICATION_REQUIRED",
      logged_in: false,
      quota: null,
    };
  }
  if (raw.is_logged_out) {
    return {
      ok: false,
      state: "login_required",
      error: "LOGIN_REQUIRED",
      logged_in: false,
      quota: null,
    };
  }
  const current = parseWindowBlock(raw.current_text, raw.current_bar_style);
  const weekly = parseWindowBlock(raw.weekly_text, raw.weekly_bar_style);
  const planTier = parsePlanTier(raw.header_text);
  const updatedText = String(raw.updated_text || "").replace(/\s+/g, " ").trim().slice(0, 60) || null;

  const hasData = current.used_pct !== null || weekly.used_pct !== null;
  if (!hasData) {
    return {
      ok: false,
      state: "usage_unavailable",
      error: "QUOTA_UNAVAILABLE",
      logged_in: true,
      quota: null,
    };
  }

  const maxUsed = Math.max(current.used_pct ?? 0, weekly.used_pct ?? 0);
  const status = maxUsed >= 100 ? "exhausted" : maxUsed >= 80 ? "warning" : "ok";

  return {
    ok: true,
    state: "ready",
    error: null,
    logged_in: true,
    quota: {
      plan_tier: planTier,
      status,
      updated_text: updatedText,
      current,
      weekly,
    },
  };
}

export async function readGeminiQuotaFromBrowser(
  browser,
  {
    port,
    maxSlots = 3,
    timeoutMs = 15000,
    refresh = false,
    usageUrl = GEMINI_USAGE_URL,
  } = {}
) {
  requireGeminiUsage(usageUrl);
  const cacheKey = `${port || "local"}:${usageUrl}`;
  const now = Date.now();
  if (!refresh) {
    const cached = quotaCache.get(cacheKey);
    if (cached && now - cached.at < QUOTA_CACHE_TTL_MS) {
      return {
        ...cached.value,
        cached: true,
        fetched_at: new Date(cached.at).toISOString(),
      };
    }
  }

  const context = browser?.contexts?.()[0];
  if (!context) {
    return {
      ok: false,
      state: "browser_not_running",
      error: "EDGE_NOT_RUNNING",
      logged_in: null,
      quota: null,
      cached: false,
    };
  }

  const locks = port ? new TabLocks(port) : null;
  let page = null;
  try {
    if (locks) await locks.reserveSlot(maxSlots);
    page = await context.newPage();
    await page.goto(usageUrl, { waitUntil: "domcontentloaded", timeout: Math.min(timeoutMs, 20000) });

    const classifyNav = (url) => {
      let host = "";
      try {
        host = new URL(url).hostname.toLowerCase();
      } catch {
        host = "";
      }
      if (
        host === "accounts.google.com" ||
        host === "consent.google.com" ||
        url.includes("/ServiceLogin") ||
        url.includes("/v3/signin")
      ) {
        return { ok: false, state: "login_required", error: "LOGIN_REQUIRED", logged_in: false, quota: null };
      }
      if (host === "sorry.google.com" || url.includes("/challenge/") || url.includes("/sorry/")) {
        return { ok: false, state: "verification_required", error: "VERIFICATION_REQUIRED", logged_in: false, quota: null };
      }
      if (!geminiUsagePath(url)) {
        return { ok: false, state: "untrusted_gemini_url", error: "UNTRUSTED_GEMINI_URL", logged_in: null, quota: null };
      }
      return null;
    };

    const initialNavErr = classifyNav(page.url() || "");
    if (initialNavErr) return { ...initialNavErr, cached: false };

    // Wait for official usage blocks or a visible sign-in/captcha prompt.
    await page
      .waitForFunction(
        () => {
          const isVisible = (el) => {
            if (!el || el.closest?.("[hidden], [inert]") || el.getAttribute?.("aria-hidden") === "true") return false;
            const r = el.getBoundingClientRect?.();
            if (!r || r.width === 0 || r.height === 0) return false;
            const s = window.getComputedStyle?.(el);
            if (!s) return true;
            if (s.visibility === "hidden" || s.visibility === "collapse" || s.display === "none") return false;
            const opacity = parseFloat(s.opacity || "1");
            return Number.isNaN(opacity) || opacity > 0;
          };
          if (document.querySelector('[data-testid="current-usage"], [data-test-id="current-usage"], [data-testid="weekly-usage"], [data-test-id="weekly-usage"]')) {
            return true;
          }
          if (Array.from(document.querySelectorAll('a[href*="accounts.google.com/ServiceLogin"]')).some((el) => isVisible(el) && !el.closest?.('[role="menu"]'))) {
            return true;
          }
          if (Array.from(document.querySelectorAll('iframe[src*="recaptcha"], iframe[src*="turnstile"]')).some((el) => isVisible(el) && !el.closest?.(".grecaptcha-badge"))) {
            return true;
          }
          const mainEl = document.querySelector("main, [role='main']");
          if (mainEl && typeof mainEl.cloneNode === "function") {
            const clone = mainEl.cloneNode(true);
            clone.querySelectorAll?.('nav, [role="navigation"]').forEach((n) => n.remove());
            return /\d{1,3}\s*%/.test(clone.textContent || "");
          }
          return /\d{1,3}\s*%/.test(document.body?.innerText || "");
        },
        { timeout: timeoutMs }
      )
      .catch(() => {});

    const afterNavErr = classifyNav(page.url() || "");
    if (afterNavErr) return { ...afterNavErr, cached: false };

    const raw = await page.evaluate(() => {
      const isVisible = (el) => {
        if (!el || el.closest?.("[hidden], [inert]") || el.getAttribute?.("aria-hidden") === "true") return false;
        const r = el.getBoundingClientRect?.();
        if (!r || r.width === 0 || r.height === 0) return false;
        const s = window.getComputedStyle?.(el);
        if (!s) return true;
        if (s.visibility === "hidden" || s.visibility === "collapse" || s.display === "none") return false;
        const opacity = parseFloat(s.opacity || "1");
        return Number.isNaN(opacity) || opacity > 0;
      };
      const hasVisibleCaptcha = () => {
        for (const el of document.querySelectorAll('iframe[src*="recaptcha"], iframe[src*="turnstile"]')) {
          if (!isVisible(el) || el.closest?.(".grecaptcha-badge") || el.closest?.('nav, [role="navigation"]')) continue;
          return true;
        }
        for (const el of document.querySelectorAll('[id*="captcha" i]')) {
          const tag = (el.tagName || "").toLowerCase();
          if (tag && /^(?:script|style|meta|link|template|noscript|h[1-6]|code|pre|a|p|li)$/.test(tag)) continue;
          if (!isVisible(el) || el.closest?.(".grecaptcha-badge") || el.closest?.('nav, [role="navigation"]')) continue;
          return true;
        }
        return false;
      };
      const captchaFound = hasVisibleCaptcha();
      const signInTextRx = /^(?:Sign in|登录|登入|Log in)$/i;
      const serviceLoginLinks = Array.from(
        document.querySelectorAll('a[href*="accounts.google.com/ServiceLogin"]')
      ).filter((el) => isVisible(el) && !el.closest?.('[role="menu"]'));
      const chooserLinks = Array.from(
        document.querySelectorAll('a[href*="accounts.google.com/AccountChooser"]')
      ).filter((el) => {
        if (!isVisible(el) || el.closest?.('[role="menu"]')) return false;
        const text = (el.innerText || el.textContent || "").trim();
        return !text || signInTextRx.test(text);
      });
      const sidenavErrorLinks = Array.from(
        document.querySelectorAll('a[data-test-id="sidenav-error-action-link"], a[data-testid="sidenav-error-action-link"]')
      ).filter((el) => {
        if (!isVisible(el)) return false;
        const href = el.getAttribute?.("href") || "";
        const text = (el.innerText || el.textContent || "").trim();
        return /accounts\.google\.com/i.test(href) || signInTextRx.test(text);
      });
      const signInButtons = Array.from(document.querySelectorAll("button")).filter((el) => {
        if (!isVisible(el) || el.closest?.('[role="menu"]')) return false;
        const t = (el.innerText || "").trim();
        return t === "登录" || t === "Sign in" || t === "登入";
      });
      const currentEl = document.querySelector('[data-testid="current-usage"], [data-test-id="current-usage"]');
      const weeklyEl = document.querySelector('[data-testid="weekly-usage"], [data-test-id="weekly-usage"]');
      const updatedEl = document.querySelector('[data-testid="usage-updated"], [data-test-id="usage-updated"]');
      const findPctBar = (root) => {
        if (!root) return null;
        for (const el of root.querySelectorAll("[style*='--x-width']")) {
          const st = el.getAttribute("style") || "";
          if (/--x-width\s*:\s*\d+(?:\.\d+)?%/i.test(st)) return st;
        }
        return null;
      };
      const mainContainer =
        currentEl?.closest("main, [role='main'], section") ||
        currentEl?.parentElement?.parentElement ||
        document.body;
      const fullMain = mainContainer?.innerText || "";
      const updatedText = updatedEl?.innerText || "";
      const splitMarker = updatedText.trim() || (currentEl?.innerText || "").split(/\r?\n/)[0] || "";
      const splitIdx = splitMarker ? fullMain.indexOf(splitMarker) : -1;
      const headerText = splitIdx > 0 ? fullMain.slice(0, splitIdx) : fullMain.slice(0, 220);

      return {
        url: location.href,
        title: document.title,
        captcha_found: captchaFound,
        is_logged_out:
          serviceLoginLinks.length > 0 ||
          chooserLinks.length > 0 ||
          sidenavErrorLinks.length > 0 ||
          signInButtons.length > 0,
        updated_text: updatedText,
        current_text: currentEl?.innerText || "",
        current_bar_style: findPctBar(currentEl),
        weekly_text: weeklyEl?.innerText || "",
        weekly_bar_style: findPctBar(weeklyEl),
        header_text: headerText,
      };
    });

    const parsed = parseQuotaSnapshot(raw);
    const fetchedAt = Date.now();
    if (parsed.ok) {
      quotaCache.set(cacheKey, { at: fetchedAt, value: parsed });
    }
    return {
      ...parsed,
      cached: false,
      fetched_at: new Date(fetchedAt).toISOString(),
    };
  } catch (err) {
    const code = String(err?.message || "").split(":")[0];
    if (code === "TAB_BUSY" || code === "UNTRUSTED_GEMINI_URL") {
      return { ok: false, state: code.toLowerCase(), error: code, logged_in: null, quota: null, cached: false };
    }
    return { ok: false, state: "usage_unavailable", error: "QUOTA_UNAVAILABLE", logged_in: null, quota: null, cached: false };
  } finally {
    if (page && !page.isClosed?.()) {
      await page.close().catch(() => {});
    }
    if (locks) {
      await locks.release().catch(() => {});
    }
  }
}

export function scoreAccountHeadroom(entry) {
  if (!entry || entry.browser_running !== true || entry.logged_in !== true || !entry.quota) return null;
  const curRem = entry.quota.current?.remaining_pct;
  const wkRem = entry.quota.weekly?.remaining_pct;
  if (curRem === null && wkRem === null) return null;
  if (entry.quota.status === "exhausted" || curRem === 0 || wkRem === 0) return 0;

  const base =
    curRem !== null && wkRem !== null
      ? curRem * 0.7 + wkRem * 0.3
      : curRem !== null
      ? curRem
      : wkRem;
  const running = Number(entry.running_tasks) || 0;
  const queued = Number(entry.queued_tasks) || 0;
  const rateLimitedRate = Number(entry.metrics_summary?.rate_limited_rate) || 0;
  const penalty = running * 10 + queued * 5 + rateLimitedRate * 25;
  return Math.max(1, Math.min(100, Math.round(base - penalty)));
}

function makeTextBar(usedPct, width = 10) {
  if (usedPct === null || usedPct === undefined) return "?".repeat(width);
  const clamped = Math.max(0, Math.min(100, Math.round(usedPct)));
  const filled = clamped === 0 ? 0 : Math.max(1, Math.round((clamped / 100) * width));
  return "\u2588".repeat(filled) + "\u2591".repeat(width - filled);
}

export function formatQuotaTextChart(report) {
  const lines = [];
  for (const item of report.accounts || []) {
    const name = String(item.account || "default").padEnd(10, " ");
    if (item.browser_running === false) {
      lines.push(`${name} [OFFLINE] browser not running (port ${item.port ?? "?"})`);
      continue;
    }
    if (item.state === "login_required") {
      lines.push(`${name} [LOGIN]   sign in required in dedicated ${item.browser || "browser"} window`);
      continue;
    }
    if (!item.quota) {
      lines.push(`${name} [UNAVAIL] ${item.error || item.state || "quota unavailable"}`);
      continue;
    }
    const tier = (item.quota.plan_tier || "PLAN").padEnd(5, " ");
    const cPct = item.quota.current?.used_pct;
    const wPct = item.quota.weekly?.used_pct;
    const cBar = makeTextBar(cPct);
    const wBar = makeTextBar(wPct);
    const cStr = cPct === null ? "  n/a" : `${String(cPct).padStart(3, " ")}%`;
    const wStr = wPct === null ? "  n/a" : `${String(wPct).padStart(3, " ")}%`;
    const cReset = item.quota.current?.reset_text ? ` (${item.quota.current.reset_text})` : "";
    const wReset = item.quota.weekly?.reset_text ? ` (${item.quota.weekly.reset_text})` : "";
    const tag = item.account === report.recommended_account ? " *" : "";
    lines.push(`${name} [${tier}] 5h [${cBar}] ${cStr}${cReset} | 7d [${wBar}] ${wStr}${wReset}${tag}`);
  }
  if (report.recommended_account) {
    lines.push(`Recommended: ${report.recommended_account} (${report.recommendation_reason})`);
  }
  return lines.join("\n");
}

export function buildQuotaReport(accounts = []) {
  const enriched = accounts.map((item) => {
    const score = scoreAccountHeadroom(item);
    return {
      ...item,
      headroom_score: score,
    };
  });

  const ready = enriched.filter((a) => a.quota && a.browser_running && a.logged_in);
  const candidates = ready
    .filter((a) => (a.headroom_score ?? 0) > 0)
    .sort((a, b) => (b.headroom_score ?? 0) - (a.headroom_score ?? 0));

  const recommended = candidates[0] || null;
  const recommendationReason = recommended
    ? `highest headroom score ${recommended.headroom_score}/100 (5h ${recommended.quota.current?.remaining_pct ?? "?"}% left, 7d ${recommended.quota.weekly?.remaining_pct ?? "?"}% left, ${recommended.running_tasks || 0} active)`
    : ready.length > 0
    ? "all active accounts are currently at 100% usage"
    : "no active signed-in Gemini accounts with readable quota";

  const avg = (values) =>
    values.length ? Math.round(values.reduce((sum, v) => sum + v, 0) / values.length) : null;

  const summary = {
    total_accounts: enriched.length,
    running_accounts: enriched.filter((a) => a.browser_running).length,
    quota_ready_accounts: ready.length,
    exhausted_accounts: ready.filter((a) => a.quota?.status === "exhausted").length,
    warning_accounts: ready.filter((a) => a.quota?.status === "warning").length,
    avg_current_remaining_pct: avg(
      ready.map((a) => a.quota?.current?.remaining_pct).filter((v) => v !== null && v !== undefined)
    ),
    avg_weekly_remaining_pct: avg(
      ready.map((a) => a.quota?.weekly?.remaining_pct).filter((v) => v !== null && v !== undefined)
    ),
  };

  const failed = enriched.filter(a => a.ok === false);
  const report = {
    ok: failed.length === 0 || failed.length < enriched.length,
    ...(failed.length && failed.length === enriched.length && {
      error: failed.length === 1 ? failed[0].error : "QUOTA_UNAVAILABLE",
    }),
    ...(failed.length > 0 && failed.length < enriched.length && { partial: true }),
    generated_at: new Date().toISOString(),
    recommended_account: recommended?.account || null,
    recommendation_reason: recommendationReason,
    summary,
    accounts: enriched,
  };
  report.visual_summary = formatQuotaTextChart(report);
  return report;
}

function escapeHtml(value) {
  return String(value ?? "")
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&#39;");
}

function toneForUsed(usedPct) {
  if (usedPct === null || usedPct === undefined) return "muted";
  if (usedPct >= 85) return "danger";
  if (usedPct >= 60) return "warn";
  return "ok";
}

function buildComparisonSvg(accounts) {
  const ready = accounts.filter((a) => a.quota);
  if (!ready.length) return "";
  const rowH = 54;
  const padTop = 28;
  const padBottom = 14;
  const width = 660;
  const labelW = 108;
  const barMaxW = 430;
  const height = padTop + ready.length * rowH + padBottom;

  const rows = ready
    .map((item, idx) => {
      const y = padTop + idx * rowH;
      const cUsed = item.quota.current?.used_pct ?? 0;
      const wUsed = item.quota.weekly?.used_pct ?? 0;
      const cW = Math.max(cUsed > 0 ? 4 : 0, Math.round((cUsed / 100) * barMaxW));
      const wW = Math.max(wUsed > 0 ? 4 : 0, Math.round((wUsed / 100) * barMaxW));
      const cFill = cUsed >= 85 ? "var(--danger)" : cUsed >= 60 ? "var(--warn)" : "var(--bar-5h)";
      const wFill = wUsed >= 85 ? "var(--danger)" : wUsed >= 60 ? "var(--warn)" : "var(--bar-7d)";
      const tier = escapeHtml(item.quota.plan_tier || "PLAN");
      const name = escapeHtml(item.account);
      return `
        <g transform="translate(0,${y})">
          <text x="0" y="14" class="svg-name">${name}</text>
          <text x="0" y="30" class="svg-sub">${tier} · score ${item.headroom_score ?? "-"}</text>
          <rect x="${labelW}" y="3" width="${barMaxW}" height="12" rx="6" class="svg-track"></rect>
          <rect x="${labelW}" y="3" width="${cW}" height="12" rx="6" fill="${cFill}"></rect>
          <text x="${labelW + barMaxW + 10}" y="13" class="svg-val">5h ${cUsed}%</text>
          <rect x="${labelW}" y="22" width="${barMaxW}" height="12" rx="6" class="svg-track"></rect>
          <rect x="${labelW}" y="22" width="${wW}" height="12" rx="6" fill="${wFill}"></rect>
          <text x="${labelW + barMaxW + 10}" y="32" class="svg-val">7d ${wUsed}%</text>
        </g>`;
    })
    .join("");

  return `
    <div class="panel">
      <div class="panel-head">
        <div class="panel-title">Account Usage Comparison</div>
        <div class="legend">
          <span><i class="dot dot-5h"></i>5h Rolling Block</span>
          <span><i class="dot dot-7d"></i>Weekly Limit</span>
        </div>
      </div>
      <div class="chart-wrap">
        <svg viewBox="0 0 ${width} ${height}" width="100%" height="${height}" role="img" aria-label="Gemini multi-account usage comparison">
          <line x1="${labelW}" y1="16" x2="${labelW}" y2="${height - 8}" class="svg-grid"></line>
          <line x1="${labelW + Math.round(barMaxW * 0.5)}" y1="16" x2="${labelW + Math.round(barMaxW * 0.5)}" y2="${height - 8}" class="svg-grid"></line>
          <line x1="${labelW + barMaxW}" y1="16" x2="${labelW + barMaxW}" y2="${height - 8}" class="svg-grid"></line>
          <text x="${labelW}" y="12" class="svg-axis">0%</text>
          <text x="${labelW + Math.round(barMaxW * 0.5)}" y="12" text-anchor="middle" class="svg-axis">50%</text>
          <text x="${labelW + barMaxW}" y="12" text-anchor="end" class="svg-axis">100%</text>
          ${rows}
        </svg>
      </div>
    </div>`;
}

export function renderQuotaDashboardHtml(report, { embedded = false } = {}) {
  const accounts = report?.accounts || [];
  const summary = report?.summary || {};
  const recommended = report?.recommended_account || "None";
  const generated = escapeHtml(report?.generated_at || new Date().toISOString());

  const cards = accounts
    .map((item) => {
      const isRec = item.account && item.account === report.recommended_account;
      const tier = item.quota?.plan_tier ? escapeHtml(item.quota.plan_tier) : null;
      const portLabel = item.port ? `${escapeHtml(item.browser || "edge")} :${escapeHtml(item.port)}` : escapeHtml(item.browser || "edge");
      const statusLabel = item.browser_running === false
        ? "Offline"
        : item.state === "login_required"
        ? "Login Required"
        : item.quota?.status === "exhausted"
        ? "Exhausted"
        : item.quota?.status === "warning"
        ? "High Usage"
        : item.quota
        ? "Ready"
        : escapeHtml(item.error || item.state || "Unavailable");
      const statusClass = item.browser_running === false
        ? "st-muted"
        : item.state === "login_required" || item.quota?.status === "exhausted" || (item.error && !item.quota)
        ? "st-danger"
        : item.quota?.status === "warning"
        ? "st-warn"
        : item.quota
        ? "st-ok"
        : "st-muted";

      const renderMeter = (title, win) => {
        const used = win?.used_pct;
        const rem = win?.remaining_pct;
        const tone = toneForUsed(used);
        const pctWidth = used === null || used === undefined ? 0 : Math.max(used > 0 ? 2 : 0, Math.min(100, used));
        const reset = win?.reset_text ? `Resets ${escapeHtml(win.reset_text)}` : "Reset time not shown";
        return `
          <div class="meter">
            <div class="meter-row">
              <span class="meter-label">${escapeHtml(title)}</span>
              <span class="meter-num">${used === null || used === undefined ? "n/a" : `${used}% used · ${rem}% left`}</span>
            </div>
            <div class="track"><div class="fill fill-${tone}" style="width:${pctWidth}%"></div></div>
            <div class="meter-reset">${reset}</div>
          </div>`;
      };

      const m = item.metrics_summary || {};
      const bodyHtml = item.quota
        ? `
          ${renderMeter("5-Hour Rolling Block", item.quota.current)}
          ${renderMeter("Weekly Limit", item.quota.weekly)}
          <div class="meta-grid">
            <div><span class="k">Headroom</span><span class="v">${item.headroom_score ?? "-"}/100</span></div>
            <div><span class="k">Tasks</span><span class="v">${Number(item.running_tasks) || 0} run · ${Number(item.queued_tasks) || 0} q</span></div>
            <div><span class="k">Session Req</span><span class="v">${Number(m.requests) || 0} (${Number(m.rate_limited_requests) || 0} 429)</span></div>
            <div><span class="k">Updated</span><span class="v">${escapeHtml(item.quota.updated_text || (item.cached ? "cached" : "live"))}</span></div>
          </div>`
        : `<div class="empty-msg">${escapeHtml(
            item.browser_running === false
              ? "Dedicated browser is closed. Call gemini_web_launch for this account to sign in and probe live usage."
              : item.state === "login_required"
              ? "Sign in inside this account's dedicated browser window to view usage."
              : item.message || item.error || "Live usage data is currently unavailable."
          )}</div>`;

      return `
        <section class="card${isRec ? " card-rec" : ""}">
          <div class="card-head">
            <div>
              <div class="acc-name">${escapeHtml(item.account)}${isRec ? '<span class="tag-rec">Recommended</span>' : ""}</div>
              <div class="acc-sub">${portLabel}${tier ? ` · ${tier}` : ""}</div>
            </div>
            <span class="status ${statusClass}">${statusLabel}</span>
          </div>
          ${bodyHtml}
        </section>`;
    })
    .join("");

  const rootVars = embedded
    ? `
      :root {
        --bg: transparent;
        --surface: var(--card, #18181b);
        --fg: var(--foreground, #f4f4f5);
        --sub: var(--muted-foreground, #a1a1aa);
        --line: var(--border, #27272a);
        --bar-track: color-mix(in srgb, var(--foreground, #f4f4f5) 12%, transparent);
        --bar-5h: var(--chart-1, #3b82f6);
        --bar-7d: var(--chart-2, #10b981);
        --ok: var(--success, #10b981);
        --warn: var(--warning, #f59e0b);
        --danger: var(--destructive, #ef4444);
        --rad: var(--radius, 10px);
        --sans: var(--font-sans, system-ui, -apple-system, "Segoe UI", sans-serif);
        --mono: var(--font-mono, ui-monospace, SFMono-Regular, Consolas, monospace);
      }
      html, body { margin: 0; padding: 0; background: transparent; color: var(--fg); font-family: var(--sans); }
      .wrap { width: 100%; display: grid; gap: 14px; }`
    : `
      :root {
        --bg: #0b101b;
        --surface: #121a2a;
        --fg: #eef2ff;
        --sub: #94a3b8;
        --line: #233049;
        --bar-track: #1d283d;
        --bar-5h: #38bdf8;
        --bar-7d: #34d399;
        --ok: #34d399;
        --warn: #fbbf24;
        --danger: #f87171;
        --rad: 12px;
        --sans: system-ui, -apple-system, "Segoe UI", sans-serif;
        --mono: ui-monospace, SFMono-Regular, Consolas, monospace;
      }
      @media (prefers-color-scheme: light) {
        :root {
          --bg: #f4f6fb;
          --surface: #ffffff;
          --fg: #0f172a;
          --sub: #475569;
          --line: #dbe3f0;
          --bar-track: #e6ecf5;
          --bar-5h: #0284c7;
          --bar-7d: #059669;
          --ok: #059669;
          --warn: #d97706;
          --danger: #dc2626;
        }
      }
      html, body { margin: 0; padding: 0; background: var(--bg); color: var(--fg); font-family: var(--sans); }
      .wrap { max-width: 960px; margin: 0 auto; padding: 24px 20px 32px; display: grid; gap: 16px; }`;

  const topHeader = embedded
    ? ""
    : `<header class="hero">
        <div>
          <h1>Gemini Quota Dashboard</h1>
          <div class="hero-sub">Official multi-account usage from gemini.google.com/usage · Updated ${generated}</div>
        </div>
      </header>`;

  return `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8" />
<meta name="viewport" content="width=device-width, initial-scale=1" />
<title>Gemini Quota Dashboard</title>
<style>
  *, *::before, *::after { box-sizing: border-box; }
  ${rootVars}
  .hero h1 { margin: 0 0 4px; font-size: 20px; font-weight: 700; letter-spacing: -0.01em; }
  .hero-sub { font-size: 13px; color: var(--sub); }
  .kpis { display: grid; grid-template-columns: repeat(4, minmax(0, 1fr)); gap: 10px; }
  @media (max-width: 640px) { .kpis { grid-template-columns: repeat(2, minmax(0, 1fr)); } }
  .kpi { background: var(--surface); border: 1px solid var(--line); border-radius: var(--rad); padding: 12px 14px; }
  .kpi-k { font-size: 12px; color: var(--sub); margin-bottom: 4px; }
  .kpi-v { font-size: 20px; font-weight: 700; font-family: var(--mono); line-height: 1.2; }
  .panel { background: var(--surface); border: 1px solid var(--line); border-radius: var(--rad); padding: 16px; }
  .panel-head { display: flex; justify-content: space-between; align-items: center; gap: 12px; margin-bottom: 10px; flex-wrap: wrap; }
  .panel-title { font-size: 14px; font-weight: 600; }
  .legend { display: flex; gap: 14px; font-size: 12px; color: var(--sub); }
  .dot { display: inline-block; width: 10px; height: 10px; border-radius: 3px; margin-right: 6px; vertical-align: -1px; }
  .dot-5h { background: var(--bar-5h); }
  .dot-7d { background: var(--bar-7d); }
  .chart-wrap { width: 100%; overflow-x: auto; }
  .svg-name { fill: var(--fg); font-size: 13px; font-weight: 600; font-family: var(--sans); }
  .svg-sub { fill: var(--sub); font-size: 11px; font-family: var(--mono); }
  .svg-val { fill: var(--fg); font-size: 12px; font-family: var(--mono); }
  .svg-axis { fill: var(--sub); font-size: 11px; font-family: var(--mono); }
  .svg-track { fill: var(--bar-track); stroke: var(--line); stroke-width: 1; }
  .svg-grid { stroke: var(--line); stroke-width: 1; stroke-dasharray: 2 3; }
  .grid { display: grid; grid-template-columns: repeat(2, minmax(0, 1fr)); gap: 12px; }
  @media (max-width: 640px) { .grid { grid-template-columns: 1fr; } }
  .card { background: var(--surface); border: 1px solid var(--line); border-radius: var(--rad); padding: 16px; display: grid; gap: 12px; align-content: start; }
  .card-rec { border-color: var(--bar-5h); }
  .card-head { display: flex; justify-content: space-between; align-items: flex-start; gap: 8px; }
  .acc-name { font-size: 15px; font-weight: 700; display: flex; align-items: center; gap: 8px; flex-wrap: wrap; }
  .acc-sub { font-size: 12px; color: var(--sub); font-family: var(--mono); margin-top: 2px; }
  .tag-rec { font-size: 11px; font-weight: 600; padding: 2px 7px; border-radius: 6px; background: color-mix(in srgb, var(--bar-5h) 18%, transparent); color: var(--bar-5h); }
  .status { font-size: 12px; font-weight: 600; padding: 3px 8px; border-radius: 6px; white-space: nowrap; }
  .st-ok { background: color-mix(in srgb, var(--ok) 16%, transparent); color: var(--ok); }
  .st-warn { background: color-mix(in srgb, var(--warn) 18%, transparent); color: var(--warn); }
  .st-danger { background: color-mix(in srgb, var(--danger) 18%, transparent); color: var(--danger); }
  .st-muted { background: var(--bar-track); color: var(--sub); }
  .meter { display: grid; gap: 5px; }
  .meter-row { display: flex; justify-content: space-between; font-size: 13px; gap: 8px; }
  .meter-label { font-weight: 500; }
  .meter-num { font-family: var(--mono); font-size: 12px; color: var(--sub); }
  .track { width: 100%; height: 9px; border-radius: 999px; background: var(--bar-track); border: 1px solid var(--line); overflow: hidden; }
  .fill { height: 9px; border-radius: 999px; }
  .fill-ok { background: var(--ok); }
  .fill-warn { background: var(--warn); }
  .fill-danger { background: var(--danger); }
  .fill-muted { background: var(--sub); }
  .meter-reset { font-size: 12px; color: var(--sub); }
  .meta-grid { display: grid; grid-template-columns: repeat(2, minmax(0, 1fr)); gap: 8px; padding-top: 8px; border-top: 1px solid var(--line); }
  .meta-grid .k { display: block; font-size: 11px; color: var(--sub); }
  .meta-grid .v { font-size: 12px; font-family: var(--mono); font-weight: 600; }
  .empty-msg { font-size: 13px; color: var(--sub); line-height: 1.45; }
  .foot { font-size: 12px; color: var(--sub); display: flex; justify-content: space-between; gap: 8px; flex-wrap: wrap; }
</style>
</head>
<body>
<div class="wrap">
  ${topHeader}
  <div class="kpis">
    <div class="kpi"><div class="kpi-k">Active Accounts</div><div class="kpi-v">${summary.quota_ready_accounts ?? 0}/${summary.total_accounts ?? 0}</div></div>
    <div class="kpi"><div class="kpi-k">Recommended</div><div class="kpi-v">${escapeHtml(recommended)}</div></div>
    <div class="kpi"><div class="kpi-k">Avg 5h Remaining</div><div class="kpi-v">${summary.avg_current_remaining_pct === null || summary.avg_current_remaining_pct === undefined ? "n/a" : `${summary.avg_current_remaining_pct}%`}</div></div>
    <div class="kpi"><div class="kpi-k">Avg 7d Remaining</div><div class="kpi-v">${summary.avg_weekly_remaining_pct === null || summary.avg_weekly_remaining_pct === undefined ? "n/a" : `${summary.avg_weekly_remaining_pct}%`}</div></div>
  </div>
  ${buildComparisonSvg(accounts)}
  <div class="grid">${cards}</div>
  <div class="foot">
    <span>Recommendation: ${escapeHtml(report?.recommendation_reason || "n/a")}</span>
    <span>Snapshot: ${generated}</span>
  </div>
</div>
</body>
</html>`;
}

export function writeQuotaDashboardHtml(targetPath, report) {
  const resolved = validateSafeHtmlPath(targetPath);
  const dir = path.dirname(resolved);
  fs.mkdirSync(dir, { recursive: true });
  validateSafeHtmlPath(resolved);
  const html = renderQuotaDashboardHtml(report, { embedded: false });
  const tempPath = path.join(dir, `.quota-${process.pid}-${randomBytes(6).toString("hex")}.tmp`);
  try {
    const fd = fs.openSync(tempPath, fs.constants.O_CREAT | fs.constants.O_EXCL | fs.constants.O_WRONLY, 0o600);
    try {
      fs.writeFileSync(fd, html, "utf8");
    } finally {
      fs.closeSync(fd);
    }
    const existing = fs.lstatSync(resolved, { throwIfNoEntry: false });
    if (existing && (existing.isSymbolicLink() || !existing.isFile())) {
      throw new Error("INVALID_QUOTA_HTML_PATH");
    }
    fs.renameSync(tempPath, resolved);
    return resolved;
  } catch (err) {
    try { fs.rmSync(tempPath, { force: true }); } catch {}
    throw err;
  }
}
