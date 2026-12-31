import { randomUUID } from "node:crypto";
import { TabLocks } from "./tab-locks.mjs";
import { isAccountWorker } from "./accounts.mjs";
import { chromium } from "playwright-core";
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { geminiPath, requireGemini, isChat, verifyProfile } from "./browser-safety.mjs";
import { attachStreamTelemetry } from "./stream-telemetry.mjs";
import { spawnDetachedWindowsBrowser } from "./windows-process.mjs";
export const EDGE_PORT = Number(
  process.env.GEMINI_BROWSER_PORT || process.env.GEMINI_EDGE_PORT || 9333
);
export const CDP_BASE = `http://127.0.0.1:${EDGE_PORT}`;
export const BROWSER_PREFERENCE = (
  process.env.GEMINI_BROWSER || "auto"
).toLowerCase();
export const EXPLICIT_PROFILE_DIR =
  process.env.GEMINI_BROWSER_PROFILE || process.env.GEMINI_EDGE_PROFILE || "";
export const PROFILE_DIR =
  EXPLICIT_PROFILE_DIR ||
  path.join(
    os.homedir(),
    ".gemini",
    BROWSER_PREFERENCE === "chrome"
      ? "chrome-gemini-profile"
      : "edge-gemini-profile"
  );
export const GEMINI_HOME_URL = "https://gemini.google.com/app";
export const DEFAULT_MODEL = (
  process.env.GEMINI_DEFAULT_MODEL || "neon"
).toLowerCase();
export const DEFAULT_THINKING = (
  process.env.GEMINI_DEFAULT_THINKING || "high"
).toLowerCase();
export const DEFAULT_UI_MODE =
  String(process.env.GEMINI_DEFAULT_UI_MODE || "task").trim().toLowerCase() === "chat"
    ? "chat"
    : "task";
export const DEFAULT_ROUTING_MODE =
  String(process.env.GEMINI_DEFAULT_ROUTING_MODE || "manual").trim().toLowerCase() === "auto"
    ? "auto"
    : "manual";
export const MAX_PARALLEL_TABS = Math.min(
  Math.max(Math.trunc(Number(process.env.GEMINI_MAX_TABS) || 3), 1),
  4
);
const IDLE_TAB_TTL_MS = 10 * 60 * 1000;

const activeTabLocks = new Set();
const ownedPages = new WeakMap();
const pageTargetIds = new WeakMap();
const confirmedPageModel = new WeakMap();
const confirmedEditorSelector = new WeakMap();
// A cancelled/failed upload can leave an unsent draft. Never hand that
// composer to another request, even if it still points at the right chat.
const abandonedDrafts = new WeakSet();

let tabAllocChain = Promise.resolve();
let cachedBrowser = null;
let connectingPromise = null;

function withTabAllocLock(fn) {
  const next = tabAllocChain.then(fn, fn);
  tabAllocChain = next.catch(() => {});
  return next;
}

export function sleep(ms) {
  return new Promise((r) => setTimeout(r, ms));
}

export function findAllBrowsers() {
  const edgeCandidates = [];
  const chromeCandidates = [];

  if (process.platform === "win32") {
    edgeCandidates.push(
      "C:\\Program Files (x86)\\Microsoft\\Edge\\Application\\msedge.exe",
      "C:\\Program Files\\Microsoft\\Edge\\Application\\msedge.exe",
      process.env.LOCALAPPDATA
        ? path.join(
            process.env.LOCALAPPDATA,
            "Microsoft",
            "Edge",
            "Application",
            "msedge.exe"
          )
        : null
    );
    chromeCandidates.push(
      "C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe",
      "C:\\Program Files (x86)\\Google\\Chrome\\Application\\chrome.exe",
      process.env.LOCALAPPDATA
        ? path.join(
            process.env.LOCALAPPDATA,
            "Google",
            "Chrome",
            "Application",
            "chrome.exe"
          )
        : null
    );
  } else if (process.platform === "darwin") {
    edgeCandidates.push(
      "/Applications/Microsoft Edge.app/Contents/MacOS/Microsoft Edge"
    );
    chromeCandidates.push(
      "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome"
    );
  } else {
    edgeCandidates.push(
      "/usr/bin/microsoft-edge",
      "/usr/bin/microsoft-edge-stable"
    );
    chromeCandidates.push(
      "/usr/bin/google-chrome",
      "/usr/bin/google-chrome-stable",
      "/usr/bin/chromium",
      "/usr/bin/chromium-browser"
    );
  }

  const pickFirst = (list) => {
    for (const p of list.filter(Boolean)) {
      if (fs.existsSync(p)) return p;
    }
    return null;
  };

  return {
    edge: pickFirst(edgeCandidates),
    chrome: pickFirst(chromeCandidates),
  };
}

export function resolveBrowserAndProfile(preferred = BROWSER_PREFERENCE) {
  const explicitPath =
    process.env.GEMINI_BROWSER_PATH || process.env.GEMINI_EDGE_PATH || "";
  if (explicitPath && fs.existsSync(explicitPath)) {
    const isChrome = /chrome/i.test(path.basename(explicitPath)) && !/edge/i.test(path.basename(explicitPath));
    const brand = isChrome ? "chrome" : "edge";
    const profileDir =
      EXPLICIT_PROFILE_DIR ||
      path.join(os.homedir(), ".gemini", `${brand}-gemini-profile`);
    if (!isAccountWorker || brand === BROWSER_PREFERENCE) return { brand, executable: explicitPath, profileDir };
  }

  const found = findAllBrowsers();
  // A named worker must never launch the other brand in its profile, even
  // when the default profile has a custom executable or only one is installed.
  if (isAccountWorker) {
    return { brand: BROWSER_PREFERENCE, executable: found[BROWSER_PREFERENCE], profileDir: EXPLICIT_PROFILE_DIR };
  }
  const pref = String(preferred || "auto").toLowerCase();

  let brand = null;
  let executable = null;

  if (pref === "chrome") {
    if (found.chrome) {
      brand = "chrome";
      executable = found.chrome;
    } else if (found.edge) {
      brand = "edge";
      executable = found.edge;
    }
  } else if (pref === "edge") {
    if (found.edge) {
      brand = "edge";
      executable = found.edge;
    } else if (found.chrome) {
      brand = "chrome";
      executable = found.chrome;
    }
  } else {
    // auto: preserve existing Edge login profile if present, else pick Chrome or Edge cleanly
    const edgeProfileExists = fs.existsSync(
      path.join(os.homedir(), ".gemini", "edge-gemini-profile")
    );
    const chromeProfileExists = fs.existsSync(
      path.join(os.homedir(), ".gemini", "chrome-gemini-profile")
    );
    if (chromeProfileExists && !edgeProfileExists && found.chrome) {
      brand = "chrome";
      executable = found.chrome;
    } else if (found.edge) {
      brand = "edge";
      executable = found.edge;
    } else if (found.chrome) {
      brand = "chrome";
      executable = found.chrome;
    }
  }

  const profileDir =
    EXPLICIT_PROFILE_DIR ||
    path.join(
      os.homedir(),
      ".gemini",
      brand === "chrome" ? "chrome-gemini-profile" : "edge-gemini-profile"
    );

  return { brand, executable, profileDir };
}

export function findEdgeExecutable(preferred = BROWSER_PREFERENCE) {
  return resolveBrowserAndProfile(preferred).executable;
}

export async function fetchCdpVersion() {
  try {
    const res = await fetch(`${CDP_BASE}/json/version`, {
      redirect: "error", signal: AbortSignal.timeout(2000),
    });
    if (!res.ok) return null;
    const data = await res.json();
    const browserStr = String(data?.Browser || "");
    const isEdge = /Edg\/|Microsoft Edge/i.test(browserStr);
    const isChrome =
      !isEdge &&
      /(?:^|\/|\s)(?:Chrome|HeadlessChrome|Chromium)\//i.test(browserStr) &&
      !/Electron/i.test(browserStr);
    const brand = isEdge ? "edge" : isChrome ? "chrome" : "unknown";
    return {
      ...data,
      _isEdge: isEdge,
      _isChrome: isChrome,
      _browserBrand: brand,
      _isSupportedBrowser: isEdge || isChrome,
    };
  } catch {
    return null;
  }
}

export function assertPlainProfileDir(profileDir) {
  if (typeof profileDir !== "string" || !profileDir.trim()) {
    throw new Error("INVALID_PROFILE_DIR");
  }
  const resolved = path.resolve(profileDir.trim());
  const parsed = path.parse(resolved);
  const parts = resolved.slice(parsed.root.length).split(path.sep).filter(Boolean);
  let current = parsed.root;
  for (const part of parts) {
    current = path.join(current, part);
    const st = fs.lstatSync(current, { throwIfNoEntry: false });
    if (!st) continue;
    if (st.isSymbolicLink() || !st.isDirectory()) {
      throw new Error("INVALID_PROFILE_DIR");
    }
  }
  return resolved;
}

function detectProfileHolderOnWindows(profileDir = PROFILE_DIR) {
  if (process.platform !== "win32") return false;
  try {
    const out = execFileSync(
      "powershell",
      [
        "-NoProfile",
        "-NonInteractive",
        "-Command",
        "@(Get-CimInstance Win32_Process -Filter \"Name='msedge.exe' OR Name='chrome.exe'\" | Where-Object { $_.CommandLine -and $_.CommandLine.IndexOf($env:GEMINI_CHECK_PROFILE_DIR, [StringComparison]::OrdinalIgnoreCase) -ge 0 }).Count",
      ],
      {
        encoding: "utf8",
        timeout: 4000,
        windowsHide: true,
        env: { ...process.env, GEMINI_CHECK_PROFILE_DIR: String(profileDir) },
      }
    ).trim();
    return Number(out) > 0;
  } catch {
    return false;
  }
}

export async function launchDedicatedEdge(
  url = GEMINI_HOME_URL,
  preferredBrowser = BROWSER_PREFERENCE
) {
  requireGemini(url);
  const existing = await fetchCdpVersion();
  if (existing) {
    if (!existing._isSupportedBrowser) {
      throw new Error(
        `Port ${EDGE_PORT} is already occupied by an unsupported process (${existing.Browser}). Change GEMINI_EDGE_PORT / GEMINI_BROWSER_PORT in mcp_config.json.`
      );
    }
    const profile = verifiedEndpoint(existing, preferredBrowser);
    return {
      profile_dir: profile,
      launched: false,
      already_running: true,
      browser_brand: existing._browserBrand,
      version: existing,
    };
  }

  const { brand, executable, profileDir } =
    resolveBrowserAndProfile(preferredBrowser);
  // Never let the legacy cross-brand fallback open a named account's profile.
  if (isAccountWorker && brand !== BROWSER_PREFERENCE) throw new Error("BROWSER_BRAND_MISMATCH");
  if (!executable) {
    throw new Error(
      "Neither Microsoft Edge nor Google Chrome was found. Install Edge or Chrome, or set GEMINI_BROWSER_PATH in mcp_config.json."
    );
  }

  const safeProfileDir = assertPlainProfileDir(profileDir);
  fs.mkdirSync(safeProfileDir, { recursive: true });
  assertPlainProfileDir(safeProfileDir);

  const args = [
    `--user-data-dir=${safeProfileDir}`,
    `--remote-debugging-port=${EDGE_PORT}`,
    "--remote-debugging-address=127.0.0.1",
    "--window-size=1280,900",
    "--no-first-run",
    "--no-default-browser-check",
    "--disable-backgrounding-occluded-windows",
    "--disable-renderer-backgrounding",
    url,
  ];

  const launchedProc = await spawnDetachedWindowsBrowser(executable, args);

  const ver = await waitForLaunchedBrowser(fetchCdpVersion, v => verifiedEndpoint(v, brand));
  if (ver) return {
    launched: true,
    already_running: false,
    browser_brand: ver._browserBrand || brand,
    profile_dir: profileDir,
    version: ver,
    edgeExe: executable,
    breakaway_requested: launchedProc.breakaway_requested,
    in_any_job: launchedProc.in_any_job,
  };

  const profileHeld = detectProfileHolderOnWindows(profileDir);
  if (profileHeld) {
    throw new Error(
      `An existing ${brand || "browser"} process is holding profile "${profileDir}" without --remote-debugging-port=${EDGE_PORT}. Close that isolated window first, then retry launch.`
    );
  }

  throw new Error(
    `Dedicated ${brand || "browser"} launched (${executable}) but CDP on ${CDP_BASE} did not become ready within 25s.`
  );
}

export async function waitForLaunchedBrowser(probe, verify, pause = sleep) {
  const deadline = Date.now() + 25000;
  let pending;
  while (Date.now() < deadline) {
    const ver = await probe();
    if (ver) {
      if (!ver._isSupportedBrowser) throw new Error("UNSUPPORTED_BROWSER");
      try {
        verify(ver);
        return ver;
      } catch (err) {
        // CDP can respond before Windows publishes process information.
        // Only retry this read-only check. Never retry a profile mismatch.
        if (!err.message?.startsWith("BROWSER_PROFILE_UNVERIFIED:")) throw err;
        pending = err;
      }
    }
    await pause(400);
  }
  if (pending) throw pending;
  return null;
}

function verifiedEndpoint(ver, preferred = BROWSER_PREFERENCE) {
  if (!ver._isSupportedBrowser) throw new Error("UNSUPPORTED_BROWSER");
  if (preferred !== "auto" && preferred !== ver._browserBrand &&
      (isAccountWorker || resolveBrowserAndProfile(preferred).brand !== ver._browserBrand)) {
    throw new Error("BROWSER_BRAND_MISMATCH");
  }
  return verifyProfile(EDGE_PORT, ver._browserBrand, EXPLICIT_PROFILE_DIR);
}

export function isEdgeConnected() {
  return Boolean(cachedBrowser?.isConnected());
}

export async function connectEdge() {
  if (cachedBrowser?.isConnected()) return cachedBrowser;
  if (connectingPromise) return connectingPromise;
  connectingPromise = (async () => {
    const ver = await fetchCdpVersion();
    if (!ver) return null;
    verifiedEndpoint(ver);
    const ws = new URL(ver.webSocketDebuggerUrl);
    if (ws.protocol !== "ws:" || ws.host !== "127.0.0.1:" + EDGE_PORT ||
        ws.username || ws.password || !/^\/devtools\/browser\/[\w-]+$/.test(ws.pathname)) {
      throw new Error("INVALID_BROWSER_ENDPOINT");
    }
    // Pass HTTP CDP_BASE so Playwright disconnects its WebSocket on close() without sending Browser.close to Edge/Chrome.
    const browser = await chromium.connectOverCDP(CDP_BASE, { timeout: 10000 });
    cachedBrowser = browser;
    browser.on("disconnected", () => {
      if (cachedBrowser === browser) {
        cachedBrowser = null;
      }
    });
    return browser;
  })().finally(() => { connectingPromise = null; });
  return connectingPromise;
}

export async function disconnectSharedBrowser() {
  const b = cachedBrowser;
  cachedBrowser = null;
  if (b) {
    await b.close().catch(() => {});
  }
}

async function getPageTargetId(page) {
  if (pageTargetIds.has(page)) {
    return pageTargetIds.get(page);
  }
  let client;
  try {
    client = await page.context().newCDPSession(page);
    const info = await client.send("Target.getTargetInfo");
    const tid = info?.targetInfo?.targetId;
    if (typeof tid !== "string" || !tid) return null;
    pageTargetIds.set(page, tid);
    return tid;
  } catch {
    return null;
  } finally {
    await client?.detach().catch(() => {});
  }
}

// Reattach only to the original, still-reserved CDP target. Never open a tab,
// navigate to a lookalike chat, or submit a second request during recovery.
async function reconnectOriginalTab(previous) {
  const tid = pageTargetIds.get(previous);
  if (!tid || !activeTabLocks.has(tid)) return null;
  const browser = await connectEdge();
  for (const candidate of browser?.contexts()[0]?.pages() || []) {
    if (!candidate.isClosed() && await getPageTargetId(candidate) === tid) return candidate;
  }
  return null;
}

// Only pages created here are eligible for destructive reuse. A different
// document, human interaction or another client's use invalidates the marker.
async function isHeadlessBrowser(page) {
  // Headless Chromium reports every tab as visible and focused. Use the
  // browser CDP session, not a user agent supplied by the page.
  let session;
  try {
    session = await page.context().browser().newBrowserCDPSession();
    const version = await session.send("Browser.getVersion");
    return /HeadlessChrome\//.test(version.userAgent);
  } catch {
    return false;
  } finally {
    await session?.detach().catch(() => {});
  }
}

async function idleGuard(page, mode, token) {
  const headless = mode === "check" && await isHeadlessBrowser(page);
  return page.evaluate(({ mode, token, selectors, headless }) => {
    const key = Symbol.for("gemini-collab.idle");
    if (mode === "check") {
      if (window[key]?.token !== token || (!headless && (!document.hidden || document.hasFocus()))) return false;
      const isVisible = el => {
        if (!el || el.closest?.("[hidden], [inert]") || el.getAttribute?.("aria-hidden") === "true") return false;
        if (!el.getClientRects?.().length) return false;
        const st = getComputedStyle(el);
        if (st.visibility === "hidden" || st.visibility === "collapse" || st.display === "none") return false;
        const opacity = parseFloat(st.opacity || "1");
        return Number.isNaN(opacity) || opacity > 0;
      };
      const isComposerControl = el => Boolean(el) &&
        !el.matches?.(selectors.excludedControls) &&
        !el.closest?.(selectors.nonComposer);
      const visible = (sel, composerOnly = false) => [...document.querySelectorAll(sel)]
        .filter(el => isVisible(el) && (!composerOnly || isComposerControl(el)));
      const editors = visible(selectors.editors.join(","), true);
      const last = document.querySelectorAll(selectors.responses);
      const lastTurn = last[last.length - 1];
      // A research job can run without a stop button, including when the side
      // panel is collapsed or right after confirmation before the card renders.
      if (window[Symbol.for("gemini-collab.research-submitted")] ||
          document.querySelector('[data-testid="deep-research-in-progress-banner"], [data-test-id="deep-research-in-progress-banner"], [data-testid="deep-research-thinking-skeleton"], [data-test-id="deep-research-thinking-skeleton"]') ||
          lastTurn?.querySelector('[data-testid="deep-research-confirmation"], [data-test-id="deep-research-confirmation"], [data-testid="canvas-artifact-card"][aria-busy="true"], [data-test-id="canvas-artifact-card"][aria-busy="true"]')) {
        return false;
      }
      const thinkingActive = Boolean(lastTurn && [...lastTurn.querySelectorAll(selectors.thinking)].some(isVisible));
      return editors.length === 1 && !editors[0].textContent &&
        !editors[0].querySelector("img, [contenteditable=false]") &&
        !visible(selectors.attachments, true).length && !visible(selectors.stop, true).length &&
        !thinkingActive;
    }
    window[key]?.controller.abort();
    delete window[key];
    if (mode === "arm") {
      const controller = new AbortController();
      window[key] = { token, controller };
      const invalidate = () => { controller.abort(); delete window[key]; };
      for (const event of ["pointerdown", "keydown", "input", "paste", "drop", "pagehide"]) {
        window.addEventListener(event, invalidate, { capture: true, signal: controller.signal });
      }
    }
    return true;
  }, { mode, token, selectors: domSelectors, headless });
}

async function safeToRecycle(page) {
  const record = ownedPages.get(page);
  if (!record?.token || page.url() !== record.url || abandonedDrafts.has(page)) return false;
  return await idleGuard(page, "check", record.token).catch(() => false) === true &&
    !page.isClosed() && page.url() === record.url;
}

export async function reclaimIdleTabs(browser) {
  const pages = browser?.contexts?.()[0]?.pages() || [];
  const idle = pages.filter(p => !p.isClosed() && ownedPages.get(p)?.token &&
    !activeTabLocks.has(pageTargetIds.get(p)));
  idle.sort((a, b) => ownedPages.get(b).at - ownedPages.get(a).at);
  let closed = 0;
  for (const page of idle.slice(1)) {
    const record = ownedPages.get(page);
    if (Date.now() - record.at < IDLE_TAB_TTL_MS) continue;
    const locks = new TabLocks(EDGE_PORT);
    try {
      await locks.reserveTab(pageTargetIds.get(page));
      await locks.reserveChat(record.url);
      if (ownedPages.get(page) !== record || !await safeToRecycle(page)) continue;
      await page.close();
      closed++;
    } catch {
      // Busy, detached or uninspectable pages are never force-closed.
    } finally {
      await locks.release();
    }
  }
  return closed;
}

export async function acquireGeminiTab(browser, { targetUrl, dedicatedTab = false, existingOnly = false, research = false, readOnly = false } = {}) {
  return withTabAllocLock(async () => {
    if (targetUrl) requireGemini(targetUrl);
    if (activeTabLocks.size >= MAX_PARALLEL_TABS) throw new Error("TAB_BUSY");
    const context = browser.contexts()[0];
    if (!context) throw new Error("No default browser context found in dedicated Edge.");
    if (!existingOnly && !research) await reclaimIdleTabs(browser);

    const pages = context.pages().filter(p => !p.isClosed() && geminiPath(p.url()));
    const owned = pages.filter(p => ownedPages.has(p));
    const matches = targetUrl
      ? pages.filter(p => geminiPath(p.url()) === geminiPath(targetUrl))
      : dedicatedTab ? [] : pages.filter(p => !abandonedDrafts.has(p));
    if (existingOnly && !matches.length) throw new Error("RESEARCH_PANEL_NOT_OPEN");
    if ((existingOnly || research) && matches.length > 1) throw new Error("RESEARCH_TAB_AMBIGUOUS");
    const recycle = !matches.length && owned.length >= MAX_PARALLEL_TABS;
    const candidates = matches.length ? matches : recycle ? owned : [null];
    let failure = "NO_SAFE_TAB";
    for (const candidate of candidates) {
      const locks = new TabLocks(EDGE_PORT);
      let granted = false;
      try {
        await locks.reserveChat(targetUrl);
        await locks.reserveSlot(MAX_PARALLEL_TABS);
        const page = candidate || await context.newPage();
        const url = page.url();
        const tid = await getPageTargetId(page);
        await locks.reserveTab(tid);
        await locks.reserveChat(url);
        if (page.isClosed() || page.url() !== url) throw new Error("CONVERSATION_MISMATCH");
        let navigated = false;
        if (candidate && !recycle) {
          requireGemini(url, targetUrl);
          if (!readOnly && abandonedDrafts.has(page)) throw new Error("DRAFT_PRESENT");
          await idleGuard(page, "disarm");
        } else {
          if (recycle && !await safeToRecycle(page)) continue;
          if (!candidate && url !== "about:blank") throw new Error("CONVERSATION_MISMATCH");
          ownedPages.set(page, {});
          confirmedPageModel.delete(page);
          confirmedEditorSelector.delete(page);
          navigated = true;
          await page.goto(targetUrl || GEMINI_HOME_URL, { waitUntil: "domcontentloaded", timeout: 30000 });
        }
        const originalUrl = page.url();
        activeTabLocks.add(tid);
        granted = true;
        let released = false;
        return {
          page, tid, navigated,
          reserveChat: next => locks.reserveChat(next),
          async release(confirmedUrl = originalUrl) {
            if (released) return;
            released = true;
            try {
              if (ownedPages.has(page) && !page.isClosed() && !abandonedDrafts.has(page)) {
                const url = page.url(), token = randomUUID();
                // A user may have changed conversations while the lease was
                // active. Only a confirmed reply may transfer ownership.
                ownedPages.set(page, {});
                if (url === confirmedUrl && geminiPath(url) &&
                    await idleGuard(page, "arm", token).catch(() => false)) {
                  ownedPages.set(page, { url, token, at: Date.now() });
                }
              }
            } finally {
              activeTabLocks.delete(tid);
              await locks.release();
            }
          },
        };
      } catch (err) {
        if (!["TAB_BUSY", "CONVERSATION_BUSY"].includes(err.message)) throw err;
        failure = err.message;
        if (targetUrl && !recycle) throw err;
      } finally {
        if (!granted) await locks.release();
      }
    }
    throw new Error(failure);
  });
}

// A custom element and its nested data-testid wrapper can describe one turn.
function outermost(selector) {
  const group = ":is(" + selector + ")";
  return group + ":not(" + group + " " + group + ")";
}

const navOrSidebarSelector = [
  "nav",
  '[role="navigation"]',
  "bard-sidenav",
  "mat-sidenav",
  '[data-test-id="side-nav"]',
  '[data-testid="side-nav"]',
  '[data-test-id="conversation"]',
  '[data-testid="conversation"]',
  '[data-test-id="conversations-list"]',
  '[data-testid="conversations-list"]',
].join(", ");

const turnContentSelector = [
  "model-response",
  '[data-test-id="model-response"]',
  '[data-testid="model-response"]',
  "user-query",
  '[data-test-id="user-query"]',
  '[data-testid="user-query"]',
  "message-content",
  '[data-testid="canvas-side-panel"]',
  '[data-test-id="canvas-side-panel"]',
  '[data-testid="immersive-panel"]',
  '[data-test-id="immersive-panel"]',
  '[data-testid="side-panel-deep-research-content"]',
  '[data-test-id="side-panel-deep-research-content"]',
].join(", ");

const excludedControlButtonSelector = [
  '[data-test-id="actions-menu-button"]',
  '[data-testid="actions-menu-button"]',
  '[data-test-id="side-nav-menu-button"]',
  '[data-testid="side-nav-menu-button"]',
  '[data-test-id="temp-chat-button"]',
  '[data-testid="temp-chat-button"]',
].join(", ");

const nonComposerSelector = `${navOrSidebarSelector}, ${turnContentSelector}`;

// Sidebar conversation menus embed full titles/prompts inside aria-label and
// sit before the composer in DOM order. Exclude nav, turns and menu buttons.
export const composerExcludeNot =
  ':not([data-test-id="actions-menu-button"]):not([data-testid="actions-menu-button"])' +
  ':not([data-test-id="side-nav-menu-button"]):not([data-testid="side-nav-menu-button"])' +
  ':not([data-test-id="temp-chat-button"]):not([data-testid="temp-chat-button"])' +
  ':not(nav *):not([role="navigation"] *):not(bard-sidenav *):not(mat-sidenav *)' +
  ':not([data-test-id="side-nav"] *):not([data-testid="side-nav"] *)' +
  ':not([data-test-id="conversation"] *):not([data-testid="conversation"] *)' +
  ':not(model-response *):not([data-testid="model-response"] *):not([data-test-id="model-response"] *)' +
  ':not(user-query *):not([data-testid="user-query"] *):not([data-test-id="user-query"] *)' +
  ':not([data-testid="canvas-side-panel"] *):not([data-test-id="canvas-side-panel"] *)' +
  ':not([data-testid="immersive-panel"] *):not([data-test-id="immersive-panel"] *)' +
  ':not([data-testid="side-panel-deep-research-content"] *):not([data-test-id="side-panel-deep-research-content"] *)';

const stopButtonSelector = [
  'button[data-test-id="stop-button"]',
  'button[data-testid="stop-button"]',
  "button.stop",
  'button[aria-label="Stop" i]',
  'button[aria-label="Stop response" i]',
  'button[aria-label="Stop generating" i]',
  'button[aria-label="Stop generation" i]',
  'button[aria-label="Stop answering" i]',
  'button[aria-label="Stop task" i]',
  'button[aria-label="停止"]',
  'button[aria-label="停止回答"]',
  'button[aria-label="停止生成"]',
  'button[aria-label="停止响应"]',
  'button[aria-label="停止任务"]',
  'button[aria-label="停止回應"]',
  'button[aria-label="停止產生"]',
].join(", ");

const stopLocatorSelector = stopButtonSelector
  .split(", ")
  .map((sel) => `${sel}${composerExcludeNot}`)
  .join(", ");

const inputMenuSelector = [
  `button[aria-label^="打开输入菜单"]${composerExcludeNot}`,
  `button[aria-label^="上传和工具"]${composerExcludeNot}`,
  `button[aria-label^="上传文件"]${composerExcludeNot}`,
  `button[aria-label^="Upload" i]${composerExcludeNot}`,
  `button[aria-label^="Open input menu" i]${composerExcludeNot}`,
  `button[aria-label^="Add files" i]${composerExcludeNot}`,
].join(", ");

export const domSelectors = {
  editors: [
    'rich-textarea div.ql-editor[contenteditable="true"]',
    'div[data-testid="prompt-input"][contenteditable="true"]',
    'div[data-test-id="prompt-input"][contenteditable="true"]',
    'div.ql-editor[role="textbox"][contenteditable="true"]',
    `div[role="textbox"][contenteditable="true"]:not(.ql-clipboard)${composerExcludeNot}`,
    'rich-textarea [role="textbox"][contenteditable="plaintext-only"]',
  ],
  send: [
    "button.send-button", "gem-icon-button.send-button button", 'button[data-test-id="send-button"]', 'button[data-testid="send-button"]',
    `button[aria-label^="Send" i]${composerExcludeNot}`, `button[aria-label^="Submit" i]${composerExcludeNot}`,
    `button[aria-label^="发送"]${composerExcludeNot}`, `button[aria-label^="提交"]${composerExcludeNot}`,
    `button[mattooltip^="Send" i]${composerExcludeNot}`, `button[mattooltip^="发送"]${composerExcludeNot}`,
  ],
  attachments: [
    '[data-test-id="file-preview"]',
    '[data-testid="file-preview"]',
    ".attachment-chip",
    "file-preview",
    `button[aria-label^="Remove file" i]${composerExcludeNot}`,
    `button[aria-label^="移除文件"]${composerExcludeNot}`,
    `button[aria-label^="删除附件"]${composerExcludeNot}`,
  ].join(", "),
  thinking: '[data-testid="chat-turn-thinking"], [data-test-id="chat-turn-thinking"], [data-testid="thinking-dots-animation"], [data-test-id="thinking-dots-animation"], mat-progress-spinner, .thinking-indicator, .loading-indicator, [aria-busy="true"]',
  activeThinking: '[data-testid="chat-turn-thinking"], [data-test-id="chat-turn-thinking"], [data-testid="thinking-dots-animation"], [data-test-id="thinking-dots-animation"]',
  stop: stopButtonSelector,
  inputMenu: inputMenuSelector,
  pickerPrimary: [
    'button[data-test-id="bard-mode-menu-button"]',
    'button[data-testid="bard-mode-menu-button"]',
    'button[data-test-id*="bard-mode"]',
    'button[data-testid*="bard-mode"]',
  ].join(", "),
  pickerFallback: [
    `button[aria-label^="Open mode picker" i]${composerExcludeNot}`,
    `button[aria-label^="Mode picker" i]${composerExcludeNot}`,
    `button[aria-label*="mode picker" i]${composerExcludeNot}`,
    `button[aria-label^="Selected model" i]${composerExcludeNot}`,
    `button[aria-label^="Model picker" i]${composerExcludeNot}`,
    `button[aria-label^="模式选择器"]${composerExcludeNot}`,
    `button[aria-label^="已选模型"]${composerExcludeNot}`,
    `button[aria-label^="选择模型"]${composerExcludeNot}`,
    `button[aria-label^="切换模型"]${composerExcludeNot}`,
  ].join(", "),
  navOrSidebar: navOrSidebarSelector,
  turnContent: turnContentSelector,
  nonComposer: nonComposerSelector,
  excludedControls: excludedControlButtonSelector,
  responses: outermost('[data-test-id="model-response"], [data-testid="model-response"], model-response'),
  users: outermost('[data-test-id="user-query"], [data-testid="user-query"], user-query'),
  actions: '[data-testid="chat-response-action-bar"]',
  fallback: "message-content",
};

const modePickerSelector = [
  `button[data-test-id="bard-mode-menu-button"]${composerExcludeNot}:visible`,
  `button[data-testid="bard-mode-menu-button"]${composerExcludeNot}:visible`,
  `button[data-test-id*="bard-mode"]${composerExcludeNot}:visible`,
  `button[data-testid*="bard-mode"]${composerExcludeNot}:visible`,
  `button[aria-label^="Open mode picker" i]${composerExcludeNot}:visible`,
  `button[aria-label^="Mode picker" i]${composerExcludeNot}:visible`,
  `button[aria-label*="mode picker" i]${composerExcludeNot}:visible`,
  `button[aria-label^="Selected model" i]${composerExcludeNot}:visible`,
  `button[aria-label^="Model picker" i]${composerExcludeNot}:visible`,
  `button[aria-label^="模式选择器"]${composerExcludeNot}:visible`,
  `button[aria-label^="已选模型"]${composerExcludeNot}:visible`,
].join(", ");

export function cleanModelLabel(value) {
  const cleaned = String(value || "")
    .replace(/\b(keyboard_arrow_down|keyboard_arrow_up|expand_more|expand_less|arrow_drop_down|arrow_drop_up|more_vert|more_horiz|chevron_right|chevron_left|unfold_more|check_small)\b/gi, "")
    .replace(/(Gemini)(Neon|Helium|Carbon|Auto)/gi, "$1 $2")
    .replace(/(Neon|Pro)(Low|Medium|High|低|中|高)/gi, "$1 $2")
    .replace(/\s+/g, " ")
    .trim();
  return /^[a-z]+(?:_[a-z0-9]+)+$/.test(cleaned) ? "" : cleaned;
}

export async function dismissDrawerBackdrop(page) {
  const backdrop = page?.locator?.(".mat-drawer-backdrop.mat-drawer-shown")?.first?.();
  if (typeof backdrop?.count !== "function") return false;
  if ((await backdrop.count().catch(() => 0)) === 0) return false;
  if (!(await backdrop.isVisible?.().catch(() => false))) return false;
  await backdrop.click({ force: true, timeout: 1500 }).catch(() => {});
  const hidden = await backdrop.waitFor?.({ state: "hidden", timeout: 800 }).then(() => true, () => false);
  if (!hidden && (await backdrop.isVisible?.().catch(() => false))) {
    await page.keyboard?.press?.("Escape").catch(() => {});
    await backdrop.waitFor?.({ state: "hidden", timeout: 600 }).catch(() => {});
  }
  return true;
}

export async function waitForComposerControls(page, timeoutMs = 15000, isCancelled = () => false) {
  if (typeof page?.locator !== "function" || typeof page?.mainFrame !== "function") return false;
  const picker = page.locator(modePickerSelector).first();
  if (await picker.isVisible().catch(() => false)) return true;
  const probe = () => page.evaluate(() => ({
    readyState: document.readyState,
    hasShell: Boolean(document.querySelector("chat-app, bard-sidenav-container, mat-sidenav-container")),
  })).catch(() => ({ readyState: "complete", hasShell: false }));
  const initial = await probe();
  if (initial.readyState === "complete" && !initial.hasShell) return false;
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (isCancelled()) throw new Error("CANCELLED");
    if (await picker.isVisible().catch(() => false)) return true;
    await sleep(250);
  }
  return await picker.isVisible().catch(() => false);
}

export async function detectConsentDialog(page) {
  if (typeof page?.mainFrame !== "function" || typeof page?.evaluate !== "function") return false;
  return await page.evaluate(() => {
    const isVisible = (el) => {
      if (!el) return false;
      const r = el.getBoundingClientRect();
      if (!r.width || !r.height) return false;
      const s = getComputedStyle(el);
      return s.visibility !== "hidden" && s.display !== "none";
    };
    const termsRx = /Hand off tasks to Gemini|Google Terms|Use Policy|Privacy Notice|交由 Gemini|服务条款|使用政策|隐私权?声明/i;
    const actionRx = /^(?:Continue|Accept|Agree|I agree|No thanks|继续|同意|接受|不用了)$/i;
    for (const dialog of document.querySelectorAll('[role="dialog"], mat-dialog-container')) {
      if (!isVisible(dialog)) continue;
      const text = (dialog.innerText || "").trim();
      if (!termsRx.test(text)) continue;
      const hasAction = Array.from(dialog.querySelectorAll("button"))
        .some((b) => isVisible(b) && actionRx.test((b.innerText || "").trim()));
      if (hasAction) return true;
    }
    return false;
  }).catch(() => false);
}

export async function waitForEditorReady(page, timeoutMs = 8000) {
  try {
    await page
      .locator(domSelectors.editors.map(sel => sel + ":visible").join(", "))
      .first()
      .waitFor({ state: "visible", timeout: timeoutMs });
    return true;
  } catch {
    return false;
  }
}

function isAuthGateUrl(url) {
  let host = "";
  try { host = new URL(url).hostname.toLowerCase(); } catch { host = ""; }
  return (
    host === "accounts.google.com" ||
    host === "consent.google.com" ||
    host === "sorry.google.com" ||
    url.includes("/ServiceLogin") ||
    url.includes("/v3/signin") ||
    url.includes("/challenge/") ||
    url.includes("/sorry/")
  );
}

// Wait with one bounded deadline for a /app/<id> conversation to hydrate turns
// (or generated images when requireImages is true) after cold navigation.
// Prevents returning false ok:true with empty text before SPA history loads.
export async function waitForChatHydrated(
  page,
  targetUrl,
  { timeoutMs = 12000, requireImages = false, pause = sleep, nowFn = Date.now } = {}
) {
  const deadline = nowFn() + Math.max(0, Number(timeoutMs) || 0);
  let prevSig = null;
  let notFoundHits = 0;
  let textOnlyImgHits = 0;
  let lastSnap = null;

  while (true) {
    const currentUrl = page.url() || "";
    if (isAuthGateUrl(currentUrl)) return { status: "auth_gate", snap: lastSnap };
    requireGemini(currentUrl, targetUrl);

    let snap;
    try {
      snap = await page.evaluate((selectors) => {
        const isStyleVisible = (el) => {
          if (!el || el.closest?.("[hidden], [inert]") || el.getAttribute?.("aria-hidden") === "true") return false;
          const style = window.getComputedStyle?.(el);
          if (!style) return true;
          if (style.visibility === "hidden" || style.visibility === "collapse" || style.display === "none") return false;
          const opacity = parseFloat(style.opacity || "1");
          return Number.isNaN(opacity) || opacity > 0;
        };
        const isVisible = (el) => {
          if (!isStyleVisible(el)) return false;
          const rect = el.getBoundingClientRect?.();
          return Boolean(rect && rect.width !== 0 && rect.height !== 0);
        };
        const isComposerControl = (el) => Boolean(el) &&
          !el.matches?.(selectors.excludedControls) &&
          !el.closest?.(selectors.nonComposer);
        const isTurnContent = (el) => Boolean(el?.closest?.(selectors.turnContent));
        const hasVisibleCaptcha = () => {
          for (const el of document.querySelectorAll('iframe[src*="recaptcha"], iframe[src*="turnstile"]')) {
            if (!isVisible(el) || el.closest?.(".grecaptcha-badge") || isTurnContent(el) || el.closest?.(selectors.navOrSidebar)) continue;
            return true;
          }
          for (const el of document.querySelectorAll('[id*="captcha" i]')) {
            const tag = (el.tagName || "").toLowerCase();
            if (tag && /^(?:script|style|meta|link|template|noscript|h[1-6]|code|pre|a|p|li)$/.test(tag)) continue;
            if (!isVisible(el) || el.closest?.(".grecaptcha-badge") || isTurnContent(el) || el.closest?.(selectors.navOrSidebar)) continue;
            return true;
          }
          return false;
        };
        const captchaFound = hasVisibleCaptcha();
        const signInTextRx = /^(?:Sign in|登录|登入|Log in)$/i;
        const serviceLoginLinks = Array.from(
          document.querySelectorAll('a[href*="accounts.google.com/ServiceLogin"]')
        ).filter((el) => isVisible(el) && !isTurnContent(el) && !el.closest?.('[role="menu"]'));
        const chooserLinks = Array.from(
          document.querySelectorAll('a[href*="accounts.google.com/AccountChooser"]')
        ).filter((el) => {
          if (!isVisible(el) || isTurnContent(el) || el.closest?.('[role="menu"]')) return false;
          if (typeof el.getAttribute !== "function") return true;
          const text = (el.innerText || el.textContent || "").trim();
          return !text || signInTextRx.test(text);
        });
        const sidenavErrorLinks = Array.from(
          document.querySelectorAll('a[data-test-id="sidenav-error-action-link"], a[data-testid="sidenav-error-action-link"]')
        ).filter((el) => {
          if (!isVisible(el) || isTurnContent(el)) return false;
          if (typeof el.getAttribute !== "function") return true;
          const href = el.getAttribute("href") || "";
          const text = (el.innerText || el.textContent || "").trim();
          return /accounts\.google\.com/i.test(href) || signInTextRx.test(text);
        });
        const signInButtons = Array.from(document.querySelectorAll("button")).filter((el) => {
          if (!isVisible(el) || isTurnContent(el) || el.closest?.('[role="menu"]')) return false;
          const t = (el.innerText || "").trim();
          return t === "登录" || t === "Sign in" || t === "登入";
        });
        const hasEditor = selectors.editors.some(sel =>
          Array.from(document.querySelectorAll(sel)).some((el) => isVisible(el) && isComposerControl(el))
        );
        const userCount = document.querySelectorAll(selectors.users).length;
        const primaryResponses = Array.from(document.querySelectorAll(selectors.responses));
        const responseEls = primaryResponses.length ? primaryResponses : Array.from(document.querySelectorAll(selectors.fallback));
        const responseCount = responseEls.length;
        const last = responseEls.at(-1);
        const stopBtn = Array.from(document.querySelectorAll(selectors.stop)).find((el) => isVisible(el) && isComposerControl(el));
        const thinkingActive = Boolean(
          last && Array.from(last.querySelectorAll?.(selectors.thinking) || []).some(isVisible)
        );
        const isGenerating = Boolean(stopBtn) || thinkingActive;

        let lastTextLen = 0;
        let totalImgs = 0;
        let loadedLargeImgs = 0;
        let pendingImgs = 0;
        if (last) {
          const clone = last.cloneNode(true);
          clone.querySelectorAll(
            'button, mat-icon, svg, style, script, .thought-header, model-thoughts, .thoughts-container, [data-test-id="thoughts-content"], [data-testid="chat-thought-card"], [data-testid="spark-thinking-steps"], [data-testid="chat-turn-thinking"], [data-test-id="chat-turn-thinking"], [data-testid="thinking-dots-animation"], [data-test-id="thinking-dots-animation"], [data-testid="chat-response-action-bar"], [data-testid="response-language-live-region"]'
          ).forEach(n => n.remove());
          lastTextLen = (clone.textContent || "").trim().length;
          for (const im of last.querySelectorAll("img")) {
            if (!isStyleVisible(im)) continue;
            if (!im.complete) {
              // Newly mounted images often have a 0x0 box until decoded; keep them pending.
              totalImgs++;
              pendingImgs++;
              continue;
            }
            if (!isVisible(im)) continue;
            totalImgs++;
            if ((im.naturalWidth || 0) >= 128 && (im.naturalHeight || 0) >= 128) {
              loadedLargeImgs++;
            }
          }
        }

        let notFoundBanner = false;
        if (userCount === 0 && responseCount === 0 && !isGenerating) {
          const notFoundRx = /conversation\s+not\s+found|unable\s+to\s+load\s+(?:this\s+)?conversation|chat\s+not\s+found|couldn'?t\s+load\s+(?:this\s+)?conversation|找不到.{0,12}对话|无法加载.{0,12}对话|对话不存在|该对话.{0,12}删除/i;
          for (const el of document.querySelectorAll('[role="alert"], [role="status"], [role="dialog"], mat-dialog-container, main, .error-message, .empty-state')) {
            if (!isVisible(el) || el.closest?.(selectors.navOrSidebar)) continue;
            let text = "";
            if ((el.tagName || "").toUpperCase() === "MAIN" && typeof el.cloneNode === "function") {
              const clone = el.cloneNode(true);
              clone.querySelectorAll?.(selectors.navOrSidebar).forEach((n) => n.remove());
              text = (clone.textContent || "").trim().slice(0, 600);
            } else {
              text = (el.innerText || "").slice(0, 600);
            }
            if (notFoundRx.test(text)) {
              notFoundBanner = true;
              break;
            }
          }
        }

        return {
          hasEditor,
          isLoggedOut: serviceLoginLinks.length > 0 || chooserLinks.length > 0 || sidenavErrorLinks.length > 0 || signInButtons.length > 0,
          captchaFound,
          userCount,
          responseCount,
          lastTextLen,
          isGenerating,
          notFoundBanner,
          totalImgs,
          loadedLargeImgs,
          pendingImgs,
        };
      }, domSelectors);
    } catch (err) {
      if (!/execution context was destroyed|navigation|cannot find context/i.test(String(err?.message ?? ""))) {
        throw err;
      }
      const remaining = deadline - nowFn();
      if (remaining <= 0) break;
      await pause(Math.min(300, remaining));
      continue;
    }

    lastSnap = snap;
    if (snap.captchaFound || snap.isLoggedOut) return { status: "auth_gate", snap };
    if (snap.notFoundBanner && snap.userCount === 0 && snap.responseCount === 0 && !snap.isGenerating) {
      notFoundHits++;
      if (notFoundHits >= 2) return { status: "not_found", snap };
    } else {
      notFoundHits = 0;
    }

    if (snap.isGenerating) return { status: "ready", snap };

    if (requireImages) {
      if (snap.responseCount > 0 && snap.loadedLargeImgs > 0 && snap.pendingImgs === 0) {
        const sig = `${snap.userCount}:${snap.responseCount}:${snap.loadedLargeImgs}:${snap.totalImgs}`;
        if (sig === prevSig) return { status: "ready", snap };
        prevSig = sig;
        textOnlyImgHits = 0;
      } else if (snap.responseCount > 0 && snap.loadedLargeImgs === 0 && snap.pendingImgs === 0 && snap.lastTextLen > 0) {
        textOnlyImgHits++;
        if (textOnlyImgHits >= 2) return { status: "ready", snap };
        prevSig = null;
      } else {
        prevSig = null;
        textOnlyImgHits = 0;
      }
    } else if (snap.responseCount > 0 && (snap.lastTextLen > 0 || snap.loadedLargeImgs > 0)) {
      const sig = `${snap.userCount}:${snap.responseCount}:${snap.lastTextLen}:${snap.loadedLargeImgs}`;
      if (sig === prevSig) return { status: "ready", snap };
      prevSig = sig;
    } else {
      prevSig = null;
    }

    const remaining = deadline - nowFn();
    if (remaining <= 0) break;
    await pause(Math.min(300, remaining));
  }

  if (lastSnap && (lastSnap.userCount > 0 || lastSnap.responseCount > 0 || lastSnap.isGenerating)) {
    return { status: "ready", snap: lastSnap };
  }
  if (notFoundHits > 0) return { status: "not_found", snap: lastSnap };
  if (isChat(targetUrl)) return { status: "timeout_empty", snap: lastSnap };
  return { status: "ready", snap: lastSnap };
}

export async function inspectPageState(page) {
  const url = page.url() || "";
  const title = await page.title().catch(() => "");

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
    return {
      state: "login_required",
      ready: false,
      logged_in: false,
      url,
      title,
      message:
        "Gemini Edge window is on Google sign-in/consent. Please complete login directly in the visible Edge window.",
    };
  }

  if (
    host === "sorry.google.com" ||
    url.includes("/challenge/") ||
    url.includes("/sorry/")
  ) {
    return {
      state: "verification_required",
      ready: false,
      logged_in: false,
      url,
      title,
      message:
        "Google verification or security check detected. Please complete it directly in the visible Edge window.",
    };
  }

  if (!geminiPath(url)) {
    return { state: "untrusted_gemini_url", ready: false, logged_in: null };
  }
  const domInfo = await page.evaluate((selectors) => {
    const isVisible = (el) => {
      if (!el || el.closest?.("[hidden], [inert]") || el.getAttribute?.("aria-hidden") === "true") return false;
      const rect = el.getBoundingClientRect?.();
      if (!rect || rect.width === 0 || rect.height === 0) return false;
      const style = window.getComputedStyle?.(el);
      if (!style) return true;
      if (style.visibility === "hidden" || style.visibility === "collapse" || style.display === "none") return false;
      const opacity = parseFloat(style.opacity || "1");
      return Number.isNaN(opacity) || opacity > 0;
    };
    const isComposerControl = (el) => Boolean(el) &&
      !el.matches?.(selectors.excludedControls) &&
      !el.closest?.(selectors.nonComposer);
    const isTurnContent = (el) => Boolean(el?.closest?.(selectors.turnContent));

    const cleanLabel = (value) => {
      const cleaned = String(value || "")
        .replace(
          /\b(keyboard_arrow_down|keyboard_arrow_up|expand_more|expand_less|arrow_drop_down|arrow_drop_up|more_vert|more_horiz|chevron_right|chevron_left|unfold_more|check_small)\b/gi,
          ""
        )
        .replace(/(Gemini)(Neon|Helium|Carbon|Auto)/gi, "$1 $2")
        .replace(/(Neon|Pro)(Low|Medium|High|低|中|高)/gi, "$1 $2")
        .trim()
        .replace(/\s+/g, " ");
      return /^[a-z]+(?:_[a-z0-9]+)+$/.test(cleaned) ? "" : cleaned;
    };

    const readPickerLabel = (el) => {
      let rawText = el.innerText || "";
      if (typeof el.cloneNode === "function" && el.querySelectorAll?.("mat-icon, svg, .google-symbols, .material-icons, .material-symbols-outlined")?.length) {
        const clone = el.cloneNode(true);
        clone.querySelectorAll?.("mat-icon, svg, .google-symbols, .material-icons, .material-symbols-outlined").forEach((n) => n.remove());
        rawText = clone.textContent || rawText;
      }
      const cleaned = cleanLabel(rawText);
      if (cleaned) return cleaned;
      const aria = el.getAttribute?.("aria-label") || "";
      const fromAria = aria.match(/^(?:已选模型|Selected model|Model)[：:\s]+(.+)$/i)?.[1] ||
        aria.match(/mode picker,\s*currently\s+(.+)$/i)?.[1] || "";
      return cleanLabel(fromAria);
    };

    const hasVisibleCaptcha = () => {
      for (const el of document.querySelectorAll('iframe[src*="recaptcha"], iframe[src*="turnstile"]')) {
        if (!isVisible(el) || el.closest?.(".grecaptcha-badge") || isTurnContent(el) || el.closest?.(selectors.navOrSidebar)) continue;
        return true;
      }
      for (const el of document.querySelectorAll('[id*="captcha" i]')) {
        const tag = (el.tagName || "").toLowerCase();
        if (tag && /^(?:script|style|meta|link|template|noscript|h[1-6]|code|pre|a|p|li)$/.test(tag)) continue;
        if (!isVisible(el) || el.closest?.(".grecaptcha-badge") || isTurnContent(el) || el.closest?.(selectors.navOrSidebar)) continue;
        return true;
      }
      return false;
    };
    const captchaFound = hasVisibleCaptcha();

    const matchedEditorSelector = selectors.editors.find(sel =>
      Array.from(document.querySelectorAll(sel)).some((el) => isVisible(el) && isComposerControl(el))
    );

    const signInTextRx = /^(?:Sign in|登录|登入|Log in)$/i;
    const serviceLoginLinks = Array.from(
      document.querySelectorAll('a[href*="accounts.google.com/ServiceLogin"]')
    ).filter((el) => isVisible(el) && !isTurnContent(el) && !el.closest?.('[role="menu"]'));
    const chooserLinks = Array.from(
      document.querySelectorAll('a[href*="accounts.google.com/AccountChooser"]')
    ).filter((el) => {
      if (!isVisible(el) || isTurnContent(el) || el.closest?.('[role="menu"]')) return false;
      if (typeof el.getAttribute !== "function") return true;
      const text = (el.innerText || el.textContent || "").trim();
      return !text || signInTextRx.test(text);
    });
    const sidenavErrorLinks = Array.from(
      document.querySelectorAll('a[data-test-id="sidenav-error-action-link"], a[data-testid="sidenav-error-action-link"]')
    ).filter((el) => {
      if (!isVisible(el) || isTurnContent(el)) return false;
      if (typeof el.getAttribute !== "function") return true;
      const href = el.getAttribute("href") || "";
      const text = (el.innerText || el.textContent || "").trim();
      return /accounts\.google\.com/i.test(href) || signInTextRx.test(text);
    });

    const signInButtons = Array.from(document.querySelectorAll("button")).filter(
      (el) => {
        if (!isVisible(el) || isTurnContent(el) || el.closest?.('[role="menu"]')) return false;
        const t = (el.innerText || "").trim();
        return t === "登录" || t === "Sign in" || t === "登入";
      }
    );

    const isLoggedOut =
      serviceLoginLinks.length > 0 ||
      chooserLinks.length > 0 ||
      sidenavErrorLinks.length > 0 ||
      signInButtons.length > 0;

    let activeModel = null;
    let hasModelPicker = false;
    for (const tier of [selectors.pickerPrimary, selectors.pickerFallback]) {
      const candidates = Array.from(document.querySelectorAll(tier));
      for (const el of candidates) {
        if (!isVisible(el) || !isComposerControl(el)) continue;
        hasModelPicker = true;
        const raw = readPickerLabel(el);
        if (raw && raw.length <= 60) {
          activeModel = raw;
          break;
        }
      }
      if (hasModelPicker) break;
    }

    const responses = Array.from(document.querySelectorAll(selectors.responses));
    const fallbackResponses = responses.length ? [] : Array.from(document.querySelectorAll(selectors.fallback));
    const lastResponse = responses.length ? responses[responses.length - 1] : fallbackResponses[fallbackResponses.length - 1];
    const stopBtn = Array.from(document.querySelectorAll(selectors.stop)).find((el) => isVisible(el) && isComposerControl(el));
    const activeThinking = Boolean(
      lastResponse && Array.from(lastResponse.querySelectorAll?.(selectors.activeThinking) || []).some(isVisible)
    );

    const fileInputCount = document.querySelectorAll('input[type="file"]').length;
    const hasInputMenu = Array.from(
      document.querySelectorAll(selectors.inputMenu)
    ).some((el) => isVisible(el) && isComposerControl(el));
    const sidebarLinkCount = Array.from(document.querySelectorAll('a[href*="/app/"]'))
      .filter((a) => !/\/app\/download(?:$|[/?#])/i.test(a.getAttribute?.("href") || "")).length;
    const modeTabRx = /^(?:任务|Tasks?|对话|Chat)$/i;
    const modeTabs = Array.from(
      document.querySelectorAll('[role="tab"], button.gem-segmented-button-action')
    ).filter((el) => isVisible(el) && isComposerControl(el) && modeTabRx.test((el.innerText || "").trim()));
    const selectedModeTab = modeTabs.find(
      (el) => el.getAttribute?.("aria-selected") === "true" || el.getAttribute?.("aria-pressed") === "true"
    );
    const hasTaskModeTab = modeTabs.some((el) => /^(?:任务|Tasks?)$/i.test((el.innerText || "").trim()));
    const hasRemyPill = Boolean(
      document.querySelector('[data-testid="remy-plan-pill"], [data-test-id="remy-plan-pill"]')
    );
    const activeUiMode = hasRemyPill
      ? "task"
      : selectedModeTab
      ? /^(?:任务|Tasks?)$/i.test((selectedModeTab.innerText || "").trim())
        ? "task"
        : "chat"
      : null;

    return {
      captchaFound,
      hasEditor: Boolean(matchedEditorSelector),
      matchedEditorSelector,
      isLoggedOut,
      activeModel,
      activeUiMode,
      hasTaskModeTab,
      hasModelPicker,
      responseCount: responses.length || fallbackResponses.length,
      responseFallback: !responses.length && fallbackResponses.length > 0,
      userCount: document.querySelectorAll(selectors.users).length,
      sendVisible: Array.from(document.querySelectorAll(selectors.send.join(", ")))
        .some((el) => isVisible(el) && isComposerControl(el)),
      isGenerating: Boolean(stopBtn) || activeThinking,
      fileInputCount,
      hasInputMenu,
      sidebarLinkCount,
    };
  }, domSelectors);

  if (domInfo.captchaFound) {
    return {
      state: "verification_required",
      ready: false,
      logged_in: false,
      url,
      title,
      message:
        "CAPTCHA or human verification detected in Edge. Please resolve it manually in the Edge window.",
    };
  }

  if (domInfo.isLoggedOut) {
    return {
      state: "login_required",
      ready: false,
      logged_in: false,
      url,
      title,
      active_model: domInfo.activeModel,
      message:
        "Dedicated Edge is open at gemini.google.com, but you are not signed in yet. Click Sign in / 登录 once in that Edge window to persist your Google session.",
    };
  }

  const canary = {
    editor_selector: domInfo.matchedEditorSelector || null,
    model_picker_visible: domInfo.hasModelPicker,
    task_mode_tab_present: domInfo.hasTaskModeTab,
    input_menu_visible: domInfo.hasInputMenu,
    file_inputs_present: domInfo.fileInputCount,
    sidebar_chats_present: domInfo.sidebarLinkCount,
    send_button_visible: domInfo.sendVisible,
    user_query_count: domInfo.userCount,
    response_count: domInfo.responseCount,
    response_fallback: domInfo.responseFallback,
  };
  if (!domInfo.hasEditor) {
    return {
      _canary: canary,
      state: "loading_or_unrecognized",
      ready: false,
      logged_in: null,
      url,
      title,
      message:
        "Gemini prompt input box is not visible yet. The page may still be loading or showing a dialog in Edge.",
    };
  }

  return {
    state: "ready",
    ready: true,
    logged_in: true,
    url,
    title,
    active_model: domInfo.activeModel,
    active_ui_mode: domInfo.activeUiMode,
    response_count: domInfo.responseCount,
    is_generating: domInfo.isGenerating,
    _canary: canary,
  };
}

export async function selectStatusPage(pages) {
  let loading = null, redirect = null;
  for (const page of pages) {
    if (page.isClosed?.()) continue;
    const url = page.url?.() || "";
    if (!geminiPath(url)) {
      // A dedicated profile may be mid-sign-in. Only inspect the origin.
      // Do not read its title, DOM, query parameters or screenshot.
      let origin;
      try { origin = new URL(url).origin; } catch { continue; }
      const verification = origin === "https://sorry.google.com";
      if (verification || origin === "https://accounts.google.com" || origin === "https://consent.google.com") {
        redirect ??= { page, redirect: true, state: {
          state: verification ? "verification_required" : "login_required",
          ready: false, logged_in: false,
          message: "Complete sign-in or verification in this account's dedicated browser window.",
        } };
      }
      continue;
    }
    let state;
    try {
      state = await inspectPageState(page);
    } catch (err) {
      if (page.isClosed?.()) continue;
      const msg = String(err?.message ?? "");
      if (/execution context was destroyed|navigation|cannot find context|target page, context or browser has been closed|frame was detached/i.test(msg)) {
        loading ??= {
          page,
          state: {
            state: "loading_or_unrecognized",
            ready: false,
            logged_in: null,
            url: page.url?.() || url,
            title: "",
            message: "Gemini prompt input box is not visible yet. The page may still be loading or navigating in Edge.",
          },
        };
        continue;
      }
      throw err;
    }
    if (state.state !== "loading_or_unrecognized") return { page, state };
    loading ??= { page, state };
  }
  return redirect ?? loading;
}

export async function waitForStatusPage(getPages, pause = sleep, delays = [300, 600, 1000]) {
  let selected = await selectStatusPage(getPages());
  for (const delay of delays) {
    if (selected?.state?.state !== "loading_or_unrecognized") break;
    await pause(delay);
    selected = await selectStatusPage(getPages());
  }
  return selected;
}

export async function inspectDoctorPages(pages) {
  return (await selectStatusPage(pages))?.state ?? null;
}

// A cold tab can exist several seconds before its editor. Do not retry a
// login/verification result, open tabs, or navigate during a health check.
export async function waitForDoctorPage(getPages, pause = sleep) {
  const selected = await waitForStatusPage(getPages, pause, [500, 1000, 1500, 2500, 3500]);
  return selected?.state ?? null;
}

export async function runDoctorDiagnostics() {
  const nodeMajor = Number(process.versions.node.split(".")[0]);
  const browsers = findAllBrowsers();
  const resolved = resolveBrowserAndProfile();
  const ver = await fetchCdpVersion();

  const report = {
    ok: true,
    checks: {
      node_version: {
        ok: nodeMajor >= 20,
        value: process.version,
        required: ">=20.0.0",
      },
      browsers_detected: {
        ok: Boolean(browsers.edge || browsers.chrome || resolved.executable),
        preference: BROWSER_PREFERENCE,
        selected_brand: resolved.brand,
        selected_path: resolved.executable,
        edge: browsers.edge,
        chrome: browsers.chrome,
      },
      profile_dir: {
        ok: fs.existsSync(resolved.profileDir),
        path: resolved.profileDir,
      },
      cdp_endpoint: {
        ok: Boolean(ver && ver._isSupportedBrowser),
        url: CDP_BASE,
        browser: ver?.Browser || null,
        browser_brand: ver?._browserBrand || null,
        is_supported_browser: ver ? ver._isSupportedBrowser : null,
      },
      gemini_page: null,
      dom_canary: null,
    },
    active_tab_locks: activeTabLocks.size,
    recommendations: [],
  };

  if (nodeMajor < 20) {
    report.recommendations.push("Upgrade Node.js to version 20 or newer.");
  }
  if (!resolved.executable) {
    report.recommendations.push(
      "Install Google Chrome or Microsoft Edge, or set GEMINI_BROWSER_PATH in mcp_config.json."
    );
  }
  if (!ver) {
    report.recommendations.push(
      "Dedicated Chrome/Edge browser is not running yet. Run gemini_web_launch or scripts/launch-gemini-browser.ps1."
    );
    report.ok = false;
    return report;
  }
  if (!ver._isSupportedBrowser) {
    report.recommendations.push(
      `Port ${EDGE_PORT} is occupied by unsupported process "${ver.Browser}". Change GEMINI_EDGE_PORT to another free loopback port.`
    );
    report.ok = false;
    return report;
  }

  let browser;
  try {
    browser = await connectEdge();
    report.checks.cdp_endpoint.profile_verified = Boolean(browser);
    if (!browser) throw new Error("BROWSER_DISCONNECTED");
  } catch (err) {
    report.ok = false;
    report.checks.cdp_endpoint.ok = false;
    report.checks.cdp_endpoint.profile_verified = false;
    report.recommendations.push(err.message, "Check the dedicated browser profile and loopback port.");
    return report;
  }
  const state = await waitForDoctorPage(() => browser.contexts()[0]?.pages() || []);
  if (!state) {
    report.checks.gemini_page = { ok: false, state: "no_gemini_tab" };
    report.recommendations.push(
      "Open https://gemini.google.com/app via gemini_web_launch or gemini_web_new_chat."
    );
    report.ok = false;
    return report;
  }

  report.checks.gemini_page = {
    ok: state.ready,
    state: state.state,
    logged_in: state.logged_in,
    url: state.url,
    active_model: state.active_model || null,
  };
  report.checks.dom_canary = state._canary || null;
  if (state._canary?.response_fallback) {
    report.recommendations.push("Using fallback message containers. Verify turn extraction after Gemini UI changes.");
  }
  if (state._canary?.response_count && !state._canary.user_query_count) {
    report.recommendations.push("User prompts could not be identified. Reconnection cannot verify these turns.");
  }

  if (!state.ready) {
    report.ok = false;
    if (state.message) report.recommendations.push(state.message);
  } else {
    if (!state._canary?.model_picker_visible) {
      report.recommendations.push(
        "Model picker button was not detected; Gemini Web UI selectors may have changed."
      );
    }
    if ((state._canary?.file_inputs_present || 0) === 0) {
      report.recommendations.push(
        state._canary?.input_menu_visible
          ? "Direct <input type='file'> not detected; attachment uploads will fall back to input menu filechooser."
          : "Neither <input type='file'> nor the input tools menu button was detected; attachment uploads and Deep Research selectors may have changed."
      );
    }
  }

  return report;
}

export async function selectGeminiUiMode(page, requestedUiMode = DEFAULT_UI_MODE, isCancelled = () => false) {
  const modeKey =
    String(requestedUiMode || DEFAULT_UI_MODE).trim().toLowerCase() === "chat"
      ? "chat"
      : "task";
  const initial = page.url();
  const check = () => {
    if (isCancelled()) throw new Error("CANCELLED");
    requireGemini(page.url(), initial);
  };
  check();
  await dismissDrawerBackdrop(page);
  check();

  const remyPill = page
    .locator('[data-testid="remy-plan-pill"], [data-test-id="remy-plan-pill"]')
    .first();
  if (
    typeof remyPill?.count === "function" &&
    (await remyPill.count().catch(() => 0)) > 0
  ) {
    return { applied_ui_mode: "task", locked_by_conversation: true };
  }

  const tabs = page.locator('[role="tab"]');
  if (typeof tabs?.filter !== "function") {
    return { applied_ui_mode: null };
  }

  const targetRx = modeKey === "chat" ? /^(?:对话|Chat)$/i : /^(?:任务|Tasks?)$/i;
  let targetTab = tabs.filter({ hasText: targetRx }).first();
  if (!(await targetTab.isVisible().catch(() => false))) {
    const segmented = page.locator("button.gem-segmented-button-action");
    targetTab = typeof segmented?.filter === "function"
      ? segmented.filter({ hasText: targetRx }).first()
      : null;
    if (!targetTab || !(await targetTab.isVisible().catch(() => false))) {
      return { applied_ui_mode: isChat(page.url()) ? modeKey : null };
    }
  }

  const isTabSelected = async () => {
    const selected = await targetTab.getAttribute("aria-selected", { timeout: 800 });
    if (selected === "true") return true;
    if (selected === "false") return false;
    return (await targetTab.getAttribute("aria-pressed", { timeout: 800 })) === "true";
  };

  // A cold tab can be replaced while a click is pending. Re-read its state
  // before another click, including when the previous click timed out.
  let timeout;
  for (let attempt = 0; attempt <= 3; attempt++) {
    check();
    try {
      const selected = await isTabSelected();
      check();
      if (selected) return { applied_ui_mode: modeKey };
      if (attempt === 3) break;
      await targetTab.click({ timeout: 2500 });
      timeout = undefined;
    } catch (err) {
      check();
      if (err.name !== "TimeoutError" || attempt === 3) throw err;
      timeout = err;
    }
    await sleep(250);
  }
  if (timeout) throw timeout;
  throw new Error("UI_MODE_SELECTION_UNCONFIRMED");
}

export async function switchModelAndThinking(
  page,
  requestedModel,
  requestedThinking,
  { uiMode = null } = {}
) {
  const modelKey = String(requestedModel || DEFAULT_MODEL)
    .trim()
    .toLowerCase();
  const thinkingKey = String(requestedThinking || DEFAULT_THINKING)
    .trim()
    .toLowerCase();
  const inTaskUi = uiMode === "task";

  const modelPatterns = {
    auto: inTaskUi ? /自动|Auto|Neon/i : /自动|Auto/i,
    helium: /氦|Helium|Fast|快速/i,
    fast: /氦|Helium|Fast|快速/i,
    neon: /Neon/i,
    pro: /Neon/i,
  };
  const levels = { low: "低|Low", medium: "中|Medium", high: "高|High" };
  const modelRx = modelPatterns[modelKey];
  // Gemini Web's "任务" (Task) UI mode runs deep task thinking natively and has no 思考等级 submenu.
  const level = !inTaskUi && /^(neon|pro)$/.test(modelKey) ? levels[thinkingKey] : null;
  const labelRx = level && new RegExp("(?:^|\\s)(?:" + level + ")(?:\\s|$)", "i");
  if (!modelRx) throw new Error("MODEL_UNAVAILABLE");

  await dismissDrawerBackdrop(page);
  const menu = page.locator(modePickerSelector).first();
  if (!(await menu.isVisible().catch(() => false))) {
    return { applied_model: null, applied_thinking: null };
  }
  const label = async () => cleanModelLabel(await menu.innerText({ timeout: 2000 }));
  const matches = (value) => modelRx.test(value) && (!level || labelRx.test(value));
  const applied = (value) => ({
    applied_model: value,
    applied_thinking: inTaskUi ? "task" : level ? thinkingKey : null,
  });
  const rememberConfirmed = (value) => {
    const routePath = geminiPath(page.url());
    // Only cache on bound chat paths (/app/<id>), never on /app which may be recycled for fresh turns.
    if (routePath && isChat(page.url())) {
      confirmedPageModel.set(page, {
        path: routePath,
        label: value,
        modelKey,
        thinkingKey: inTaskUi ? "task" : level ? thinkingKey : null,
      });
    }
    return applied(value);
  };
  const visible = '[role="menuitemradio"]:visible, [role="option"]:visible';
  const items = page.locator(visible);
  const closeMenu = async () => {
    for (let i = 0; i < 2 && await items.first().isVisible().catch(() => false); i++) {
      await page.keyboard.press("Escape").catch(() => {});
      // A closing menu remains visible during its exit animation. Do not
      // reuse its detached options when the next turn changes levels.
      await items.first().waitFor({ state: "hidden", timeout: 650 }).catch(() => {});
    }
  };
  const openMenu = async () => {
    if (!(await items.first().isVisible())) await menu.click({ timeout: 2500 });
    await items.first().waitFor({ state: "visible", timeout: 2500 });
  };

  // The menu can be replaced as preferences hydrate. Resolve live locators on
  // each attempt, and never retry submission as part of model selection.
  for (let attempt = 0; attempt < 3; attempt++) {
    requireGemini(page.url());
    try {
      const current = await label();
      if (matches(current)) return rememberConfirmed(current);
      if (level && thinkingKey === "low" && modelRx.test(current) && isChat(page.url())) {
        const cached = confirmedPageModel.get(page);
        if (
          cached &&
          cached.path === geminiPath(page.url()) &&
          cached.label === current &&
          cached.modelKey === modelKey &&
          cached.thinkingKey === "low"
        ) {
          return applied(current);
        }
      }
      if (!modelRx.test(current)) {
        await openMenu();
        const option = items.filter({ hasText: modelRx }).first();
        if (!(await option.isVisible())) {
          if (attempt === 2) throw new Error("MODEL_UNAVAILABLE");
          continue;
        }
        await option.click({ timeout: 2500 });
        await sleep(400);
      }
      if (level && !matches(await label())) {
        await openMenu();
        const trigger = page.locator('[role="menuitem"]:visible, [role="menuitemradio"]:visible')
          .filter({ hasText: /思考等级|Thinking/i }).first();
        // Gemini may omit the default low setting from the collapsed button.
        // Only trust the parent menuitem text while collapsed; an expanded
        // inline accordion contains all child labels (Low, Medium, High).
        const alreadyExpanded = (await trigger.getAttribute?.("aria-expanded")) === "true";
        const summary = alreadyExpanded ? null : await trigger.innerText?.({ timeout: 1500 });
        if (summary && labelRx.test(summary)) {
          const currentAfter = await label();
          if (modelRx.test(currentAfter)) return rememberConfirmed(currentAfter);
        }
        // Overlapping exit animations can intercept hover in a background tab.
        if (!alreadyExpanded) {
          await trigger.press("ArrowRight", { timeout: 1500 }).catch(() => {});
        }
        // "低 快速、高效" also contains 高. Match a complete option title.
        const choice = items.filter({
          hasText: new RegExp("^(?:\\s*check_small)?\\s*(?:" + level + ")(?=\\s|$|超级详尽|深度适中|快速|Extra|Balanced|Fast)", "i"),
        }).first();
        if (!(await choice.waitFor({ state: "visible", timeout: 800 }).then(() => true, () => false))) {
          if (await trigger.getAttribute("aria-expanded") !== "true") {
            await trigger.hover({ timeout: 1500 }).catch(() => {});
            if (await trigger.getAttribute("aria-expanded") !== "true" && !(await choice.isVisible().catch(() => false))) {
              await trigger.click({ timeout: 1500 });
            }
          }
          await choice.waitFor({ state: "visible", timeout: 1500 }).catch(() => {});
        }
        if (await choice.getAttribute?.("aria-checked") === "true") {
          const currentAfter = await label();
          if (modelRx.test(currentAfter)) return rememberConfirmed(currentAfter);
        }
        await choice.scrollIntoViewIfNeeded?.().catch(() => {});
        await choice.click({ timeout: 2500 });
      }
      for (let i = 0; i < 8; i++) {
        await sleep(200);
        const value = await label();
        if (matches(value)) return rememberConfirmed(value);
      }
    } catch (err) {
      if (err.message === "MODEL_UNAVAILABLE" || page.isClosed?.()) throw err;
    } finally {
      await closeMenu();
    }
    await sleep(250);
  }
  throw new Error("MODEL_SELECTION_UNCONFIRMED");
}

export async function attachFilesToPage(page, filePaths = [], check = () => requireGemini(page.url())) {
  check();
  if (!filePaths || filePaths.length === 0) return { attached: 0 };

  const multiInput = page.locator('input[type="file"][multiple]').first();
  const anyInput = page.locator('input[type="file"]').first();

  if ((await multiInput.count()) > 0) {
    check();
    await multiInput.setInputFiles(filePaths);
    await sleep(1400);
    return { attached: filePaths.length, method: "multi_file_input" };
  }

  if ((await anyInput.count()) > 0) {
    for (const fp of filePaths) {
      check();
      await anyInput.setInputFiles(fp);
      await sleep(900);
    }
    return { attached: filePaths.length, method: "single_file_input" };
  }

  const plusBtn = page
    .locator(domSelectors.inputMenu)
    .first();
  if (await plusBtn.isVisible().catch(() => false)) {
    check();
    await plusBtn.click({ timeout: 5000 });
    await sleep(450);
    const localUploadBtn = page
      .locator(
        'button[data-test-id="local-images-files-uploader-button"], [role="menuitem"]:has-text("上传文件"), [role="menuitem"]:has-text("Upload")'
      )
      .first();
    if (await localUploadBtn.isVisible().catch(() => false)) {
      check();
      const [chooser] = await Promise.all([
        page.waitForEvent("filechooser", { timeout: 8000 }),
        localUploadBtn.click({ timeout: 5000 }),
      ]);
      check();
      await chooser.setFiles(filePaths);
      await sleep(1400);
      return { attached: filePaths.length, method: "filechooser" };
    }
  }

  throw new Error("Could not locate Gemini Web file upload input or button.");
}

// An open report can obscure the composer. Never grant send readiness here,
// click a card, or infer that an ordinary completion message is the report.
export async function readResearchReport(page, targetUrl) {
  requireGemini(page.url(), targetUrl);
  const state = await inspectPageState(page);
  if (!state.ready && state.state !== "loading_or_unrecognized") {
    return { ok: false, error: state.state.toUpperCase() };
  }
  const result = await page.evaluate(({ responses }) => {
    const byId = name => `[data-testid="${name}"], [data-test-id="${name}"]`;
    const panels = [...document.querySelectorAll(byId("side-panel-deep-research-content"))]
      .filter(el => el.getClientRects().length && getComputedStyle(el).visibility === "visible");
    if (panels.length !== 1) return { ok: false, error: "RESEARCH_PANEL_NOT_OPEN" };
    const panel = panels[0];
    const title = panel.querySelector(byId("deep-research-report-title"))?.innerText.trim();
    const turns = [...document.querySelectorAll(responses)];
    const cards = byId("canvas-artifact-title");
    const matching = turns.flatMap(turn => [...turn.querySelectorAll(cards)])
      .filter(card => card.textContent.trim() === title);
    if (!title || matching.length !== 1 || !turns.at(-1)?.contains(matching[0])) {
      return { ok: false, error: "RESEARCH_REPORT_MISMATCH" };
    }
    const collectSources = () => {
      const seen = new Set();
      const urls = [];
      for (const a of panel.querySelectorAll('a[data-testid^="source-card-"][href], a[data-test-id^="source-card-"][href]')) {
        if (a.protocol !== "https:" || a.username || a.password) continue;
        if (seen.has(a.href)) continue;
        seen.add(a.href);
        urls.push(a.href);
      }
      return urls;
    };
    const banner = panel.querySelector(byId("deep-research-in-progress-banner"));
    if (banner || panel.querySelector(`${byId("deep-research-thinking-skeleton")}, [aria-busy="true"]`)) {
      const label = banner?.textContent || "";
      return {
        ok: false, error: "RESEARCH_IN_PROGRESS", title,
        stage: /撰写|writing|drafting/i.test(label) ? "writing"
          : /搜索|研究|searching|researching/i.test(label) ? "searching" : "in_progress",
        source_count: collectSources().length,
      };
    }
    const bodies = panel.querySelectorAll(":scope > [data-inline-copy-host]");
    if (bodies.length !== 1) return { ok: false, error: "RESEARCH_REPORT_NOT_READY" };

    function reportNodeToMarkdown(node) {
      if (!node) return "";
      if (node.nodeType === Node.TEXT_NODE) {
        const raw = node.textContent || "";
        if (!raw) return "";
        if (/^\s*[\r\n]\s*$/.test(raw)) return "";
        return raw.replace(/\s*[\r\n]+\s*/g, " ");
      }
      if (node.nodeType !== Node.ELEMENT_NODE) return "";
      const tag = node.tagName.toLowerCase();
      if (
        tag === "button" ||
        tag === "mat-icon" ||
        tag === "svg" ||
        tag === "style" ||
        tag === "script" ||
        node.classList?.contains("katex-html") ||
        node.matches?.(
          '.code-block-decoration, .header-formatted, .response-footer, message-actions, [data-testid="thought-accordion"], [data-test-id="thought-accordion"], [data-testid="deep-research-in-progress-banner"], [data-test-id="deep-research-in-progress-banner"], [data-testid="chat-response-action-bar"], [data-testid="response-language-live-region"]'
        )
      ) {
        return "";
      }
      if (
        node.matches?.(
          ".math-block, .math-inline, [data-math], [data-latex], .katex-display, .katex, math"
        )
      ) {
        const tex = (
          node.getAttribute?.("data-math") ||
          node.getAttribute?.("data-latex") ||
          node.querySelector?.('annotation[encoding="application/x-tex"], annotation')?.textContent ||
          ""
        ).trim();
        if (tex) {
          const isBlock =
            tag === "div" ||
            node.classList?.contains("math-block") ||
            node.classList?.contains("katex-display") ||
            node.getAttribute?.("display") === "block";
          return isBlock ? `\n$$\n${tex}\n$$\n\n` : `$${tex}$`;
        }
      }
      if (
        node.matches?.('[data-testid="code-block"], [data-test-id="code-block"]') ||
        tag === "code-block" ||
        tag === "pre"
      ) {
        const codeEl =
          node.querySelector('code[data-testid="code-content"], code[data-test-id="code-content"]') ||
          node.querySelector("pre code") ||
          node.querySelector("code") ||
          node.querySelector("pre") ||
          node;
        let lang = "";
        const langLabel = node.querySelector(
          '.code-block-decoration span, .language-label, [data-test-id="code-block-language"], [data-testid="code-block-language"]'
        );
        if (langLabel?.textContent) {
          lang = langLabel.textContent.trim().split(/\s+/)[0].toLowerCase();
        } else if (codeEl.className) {
          const m = String(codeEl.className).match(/language-([\w+-]+)/i);
          if (m) lang = m[1].toLowerCase();
        }
        const rawCode = codeEl.innerText || codeEl.textContent || "";
        const codeText = rawCode.replace(/\r\n/g, "\n").replace(/\n$/, "");
        return `\n\`\`\`${lang}\n${codeText}\n\`\`\`\n\n`;
      }
      if (tag === "code") return `\`${node.textContent || ""}\``;
      if (tag === "br") return "\n";
      if (tag === "hr") return "\n---\n\n";
      const childrenText = () => Array.from(node.childNodes).map(reportNodeToMarkdown).join("");
      if (/^h[1-6]$/.test(tag)) {
        const level = Number(tag[1]);
        const text = childrenText().trim();
        return text ? `\n${"#".repeat(level)} ${text}\n\n` : "";
      }
      if (tag === "p") {
        const text = childrenText().trim();
        return text ? `${text}\n\n` : "";
      }
      if (tag === "li") {
        const text = childrenText().trim();
        return text ? `- ${text}\n` : "";
      }
      if (tag === "ul" || tag === "ol") {
        const text = childrenText();
        return text ? `\n${text}\n` : "";
      }
      if (tag === "strong" || tag === "b") {
        const text = childrenText();
        if (!text) return "";
        if (node.parentElement?.closest("strong, b")) return text;
        const [, lead, core, trail] = text.match(/^(\s*)([\s\S]*?)(\s*)$/);
        return core ? `${lead}**${core}**${trail}` : text;
      }
      if (tag === "em" || tag === "i") {
        const text = childrenText();
        if (!text) return "";
        if (node.parentElement?.closest("em, i")) return text;
        const [, lead, core, trail] = text.match(/^(\s*)([\s\S]*?)(\s*)$/);
        return core ? `${lead}*${core}*${trail}` : text;
      }
      if (tag === "a") {
        const href = node.getAttribute("href") || "";
        const text = childrenText().trim();
        if (href && text && /^https?:\/\//i.test(href) && !node.username && !node.password) {
          return `[${text}](${href})`;
        }
        return text;
      }
      if (tag === "table") {
        const rows = Array.from(node.querySelectorAll("tr")).map(tr =>
          Array.from(tr.querySelectorAll("th, td")).map(cell =>
            (cell.innerText || "").trim().replace(/\s+/g, " ")
          )
        );
        if (!rows.length) return "";
        const lines = [
          `| ${rows[0].join(" | ")} |`,
          `| ${rows[0].map(() => "---").join(" | ")} |`,
          ...rows.slice(1).map(row => `| ${row.join(" | ")} |`),
        ];
        return `\n${lines.join("\n")}\n\n`;
      }
      return childrenText();
    }

    const md = reportNodeToMarkdown(bodies[0])
      .replace(/[ \t]+\n/g, "\n")
      .replace(/\n{3,}/g, "\n\n")
      .trim();
    const response = md || bodies[0].innerText.trim();
    if (!response) return { ok: false, error: "RESEARCH_REPORT_NOT_READY" };
    return { ok: true, title, response, sources: collectSources() };
  }, domSelectors);
  requireGemini(page.url(), targetUrl);
  return { ...result, conversation_url: page.url() };
}

// Read-only extraction for Gemini Canvas code or document side panels.
// Verifies the open panel is not a Deep Research panel and matches the last turn's card title.
export async function readCanvasArtifact(page, targetUrl) {
  requireGemini(page.url(), targetUrl);
  const state = await inspectPageState(page);
  if (!state.ready && state.state !== "loading_or_unrecognized") {
    return { ok: false, error: state.state.toUpperCase() };
  }
  const result = await page.evaluate(({ responses }) => {
    const byId = name => `[data-testid="${name}"], [data-test-id="${name}"]`;
    const isVis = el => el && el.getClientRects().length > 0 && getComputedStyle(el).visibility === "visible";
    if ([...document.querySelectorAll(byId("side-panel-deep-research-content"))].some(isVis)) {
      return { ok: false, error: "CANVAS_PANEL_NOT_OPEN" };
    }
    const panelSelectors = [
      byId("canvas-side-panel"),
      byId("immersive-panel"),
      byId("code-artifact-panel"),
      "immersive-panel",
      "code-immersive-panel",
      "response-canvas-panel",
      '[role="complementary"][aria-label*="Canvas" i]',
      '[role="dialog"][aria-label*="Canvas" i]',
    ].join(", ");
    const panels = [...document.querySelectorAll(panelSelectors)].filter(isVis);
    if (panels.length !== 1) return { ok: false, error: "CANVAS_PANEL_NOT_OPEN" };
    const panel = panels[0];
    const titleEl = panel.querySelector(
      `${byId("canvas-panel-title")}, ${byId("artifact-title")}, ${byId("immersive-title")}, header h1, header h2, [role="heading"]`
    );
    const title = (titleEl?.innerText || titleEl?.textContent || "").trim();
    const turns = [...document.querySelectorAll(responses)];
    const cards = byId("canvas-artifact-title");
    const matching = turns.flatMap(turn => [...turn.querySelectorAll(cards)])
      .filter(card => card.textContent.trim() === title);
    if (!title || matching.length !== 1 || !turns.at(-1)?.contains(matching[0])) {
      return { ok: false, error: "CANVAS_ARTIFACT_MISMATCH" };
    }
    if (panel.querySelector('[aria-busy="true"]')) {
      return { ok: false, error: "CANVAS_ARTIFACT_IN_PROGRESS", title };
    }
    const codeRoot = panel.querySelector(
      `${byId("code-content")}, .cm-content, .monaco-editor .view-lines, pre code, code-editor textarea, pre`
    );
    if (codeRoot) {
      const langEl = panel.querySelector(
        `${byId("code-block-language")}, ${byId("canvas-language")}, .language-label, [data-language]`
      );
      const language = (
        langEl?.getAttribute?.("data-language") ||
        langEl?.textContent ||
        String(codeRoot.className || "").match(/language-([\w+#.-]+)/i)?.[1] ||
        ""
      ).trim().split(/\s+/)[0].toLowerCase() || null;
      const rawCode = (codeRoot.tagName === "TEXTAREA" ? codeRoot.value : (codeRoot.innerText || codeRoot.textContent || ""))
        .replace(/\r\n/g, "\n").replace(/\n$/, "");
      if (!rawCode.trim()) return { ok: false, error: "CANVAS_ARTIFACT_NOT_READY" };
      return { ok: true, title, kind: "code", language, response: rawCode };
    }
    const docRoot = panel.querySelector('[data-inline-copy-host], .markdown, [contenteditable="true"], article') || panel;
    const text = (docRoot.innerText || docRoot.textContent || "").replace(/\r\n/g, "\n").trim();
    if (!text) return { ok: false, error: "CANVAS_ARTIFACT_NOT_READY" };
    return { ok: true, title, kind: "document", language: null, response: text };
  }, domSelectors);
  requireGemini(page.url(), targetUrl);
  return { ...result, conversation_url: page.url() };
}

export async function extractTurns(page, { maxTurns = 1 } = {}) {
  return await page.evaluate(({ limit, selectors }) => {
    const isVisible = (el) => {
      if (!el || el.closest?.("[hidden], [inert]") || el.getAttribute?.("aria-hidden") === "true") return false;
      const rect = el.getBoundingClientRect?.();
      if (!rect || rect.width === 0 || rect.height === 0) return false;
      const style = window.getComputedStyle?.(el);
      if (!style) return true;
      if (style.visibility === "hidden" || style.visibility === "collapse" || style.display === "none") return false;
      const opacity = parseFloat(style.opacity || "1");
      return Number.isNaN(opacity) || opacity > 0;
    };
    const isComposerControl = (el) => Boolean(el) &&
      !el.matches?.(selectors.excludedControls) &&
      !el.closest?.(selectors.nonComposer);

    // The app puts disclaimer paragraphs after its toolbar. Do not filter
    // identical text quoted inside the actual answer.
    const footer = selectors.actions + " ~ p";
    function nodeToMarkdown(node) {
      if (!node) return "";
      if (node.nodeType === Node.TEXT_NODE) return node.textContent || "";
      if (node.nodeType !== Node.ELEMENT_NODE) return "";

      const tag = node.tagName.toLowerCase();
      if (
        tag === "button" ||
        tag === "mat-icon" ||
        tag === "svg" ||
        tag === "style" ||
        tag === "script" ||
        (tag === "p" && node.matches(footer)) ||
        node.classList?.contains("katex-html") ||
        node.matches?.(
          '.code-block-decoration, .header-formatted, .response-footer, message-actions, .thought-header, model-thoughts, .thoughts-container, [data-test-id="thoughts-content"], [data-testid="chat-thought-card"], [data-testid="spark-thinking-steps"], [data-testid="spark-thinking-steps-header"], [data-testid="spark-thinking-steps-window"], [data-testid="chat-turn-thinking"], [data-testid="thinking-dots-animation"], [data-testid="elicitation"], [data-testid="chat-response-action-bar"], [data-testid="response-language-live-region"]'
        )
      ) {
        return "";
      }

      if (
        node.matches?.(
          ".math-block, .math-inline, [data-math], [data-latex], .katex-display, .katex, math"
        )
      ) {
        const tex = (
          node.getAttribute?.("data-math") ||
          node.getAttribute?.("data-latex") ||
          node.querySelector?.('annotation[encoding="application/x-tex"], annotation')?.textContent ||
          ""
        ).trim();
        if (tex) {
          const isBlock =
            tag === "div" ||
            node.classList?.contains("math-block") ||
            node.classList?.contains("katex-display") ||
            node.getAttribute?.("display") === "block";
          return isBlock ? `\n$$\n${tex}\n$$\n\n` : `$${tex}$`;
        }
      }

      if (
        node.matches?.('[data-testid="code-block"]') ||
        tag === "code-block" ||
        tag === "pre"
      ) {
        const codeEl =
          node.querySelector('code[data-testid="code-content"]') ||
          node.querySelector("pre code") ||
          node.querySelector("code") ||
          node.querySelector("pre") ||
          node;
        let lang = "";
        const langLabel = node.querySelector(
          ".code-block-decoration span, .language-label, [data-test-id='code-block-language']"
        );
        if (langLabel?.textContent) {
          lang = langLabel.textContent.trim().split(/\s+/)[0].toLowerCase();
        } else if (node.matches?.('[data-testid="code-block"]')) {
          const clone = node.cloneNode(true);
          clone
            .querySelectorAll("pre, code, button, svg, mat-icon")
            .forEach((n) => n.remove());
          const headerText = (clone.textContent || "").trim().split(/\s+/)[0];
          if (headerText && /^[a-zA-Z0-9+#._-]{1,20}$/.test(headerText)) {
            lang = headerText.toLowerCase();
          }
        } else if (codeEl.className) {
          const m = String(codeEl.className).match(/language-([\w+-]+)/i);
          if (m) lang = m[1];
        }
        const rawCode = codeEl.innerText || codeEl.textContent || "";
        const codeText = rawCode.replace(/\r\n/g, "\n").replace(/\n$/, "");
        return `\n\`\`\`${lang}\n${codeText}\n\`\`\`\n\n`;
      }

      if (tag === "code") return `\`${node.textContent || ""}\``;
      if (tag === "br") return "\n";
      if (tag === "hr") return "\n---\n\n";

      const childrenText = () =>
        Array.from(node.childNodes).map(nodeToMarkdown).join("");

      if (/^h[1-6]$/.test(tag)) {
        const level = Number(tag[1]);
        const text = childrenText().trim();
        return text ? `\n${"#".repeat(level)} ${text}\n\n` : "";
      }
      if (tag === "p") {
        const text = childrenText().trim();
        return text ? `${text}\n\n` : "";
      }
      if (tag === "li") {
        const text = childrenText().trim();
        return text ? `- ${text}\n` : "";
      }
      if (tag === "ul" || tag === "ol") {
        const text = childrenText();
        return text ? `\n${text}\n` : "";
      }
      if (tag === "strong" || tag === "b") {
        const text = childrenText();
        if (!text) return "";
        if (node.parentElement?.closest("strong, b")) return text;
        const [, lead, core, trail] = text.match(/^(\s*)([\s\S]*?)(\s*)$/);
        return core ? `${lead}**${core}**${trail}` : text;
      }
      if (tag === "em" || tag === "i") {
        const text = childrenText();
        if (!text) return "";
        if (node.parentElement?.closest("em, i")) return text;
        const [, lead, core, trail] = text.match(/^(\s*)([\s\S]*?)(\s*)$/);
        return core ? `${lead}*${core}*${trail}` : text;
      }
      if (tag === "a") {
        const href = node.getAttribute("href") || "";
        const text = childrenText().trim();
        if (href && text && /^https?:\/\//i.test(href) && !node.username && !node.password) {
          return `[${text}](${href})`;
        }
        return text;
      }
      if (tag === "table") {
        const rows = Array.from(node.querySelectorAll("tr")).map((tr) =>
          Array.from(tr.querySelectorAll("th, td")).map((cell) =>
            (cell.innerText || "").trim().replace(/\s+/g, " ")
          )
        );
        if (rows.length === 0) return "";
        const lines = [
          `| ${rows[0].join(" | ")} |`,
          `| ${rows[0].map(() => "---").join(" | ")} |`,
        ];
        for (let i = 1; i < rows.length; i++) {
          lines.push(`| ${rows[i].join(" | ")} |`);
        }
        return `\n${lines.join("\n")}\n\n`;
      }
      return childrenText();
    }

    function extractOne(container) {
      const contentRoot =
        container.querySelector("message-content .markdown") ||
        container.querySelector(".markdown") ||
        container.querySelector("message-content") ||
        container;
      let md = nodeToMarkdown(contentRoot)
        .replace(/\n{3,}/g, "\n\n")
        .trim();
      if (!md) {
        const clone = contentRoot.cloneNode(true);
        clone.querySelectorAll(footer).forEach(n => n.remove());
        clone
          .querySelectorAll(
            'button, svg, mat-icon, model-thoughts, .thoughts-container, [data-test-id="thoughts-content"], [data-testid="chat-thought-card"], [data-testid="spark-thinking-steps"], [data-testid="spark-thinking-steps-header"], [data-testid="spark-thinking-steps-window"], [data-testid="chat-turn-thinking"], [data-testid="thinking-dots-animation"], [data-testid="elicitation"], [data-testid="chat-response-action-bar"], [data-testid="response-language-live-region"]'
          )
          .forEach((n) => n.remove());
        md = (clone.textContent || "").trim();
      }
      const imgs = Array.from(container.querySelectorAll("img"))
        .filter((im) => (im.naturalWidth || 0) >= 128 && (im.currentSrc || im.src))
        .map((im) => `![Generated Image](${im.currentSrc || im.src})`);
      if (imgs.length > 0) {
        md = md ? `${md}\n\n${imgs.join("\n")}` : imgs.join("\n");
      }
      return md;
    }

    const containers = Array.from(document.querySelectorAll(selectors.responses));
    const list =
      containers.length > 0
        ? containers
        : Array.from(document.querySelectorAll(selectors.fallback));

    const count = list.length;
    const stopBtn = Array.from(document.querySelectorAll(selectors.stop)).find((el) => isVisible(el) && isComposerControl(el));

    const userQueries = document.querySelectorAll(selectors.users);
    if (count === 0) {
      return { count: 0, userCount: userQueries.length, turns: [], text: "", isGenerating: Boolean(stopBtn) };
    }

    const last = list[count - 1];
    const actions = containers.length && last.querySelector(selectors.actions);
    const completionReady = Boolean(actions &&
      isVisible(actions.querySelector('button[data-testid="response-copy-button"]')) &&
      isVisible(actions.querySelector('button[data-testid="response-thumbs-up-button"]')) &&
      !last.querySelector("img, video, canvas, [aria-busy=true], .math-block:empty, .math-inline:empty"));
    const thinkingMatches = Array.from(last.querySelectorAll?.(selectors.thinking) || []);
    const thinkingActive = thinkingMatches.length > 0
      ? thinkingMatches.some(isVisible)
      : isVisible(last.querySelector?.(selectors.thinking));

    const slice = list.slice(Math.max(0, count - limit));
    // textContent alone joins adjacent paragraphs, breaking multiline turn identity.
    // Ignore Angular screen-reader prefixes and uploaded file preview chips inside <user-query>.
    function userText(node) {
      if (node.nodeType === Node.TEXT_NODE) return node.textContent || "";
      if (node.nodeType !== Node.ELEMENT_NODE || /^(button|svg|mat-icon|style|script)$/i.test(node.tagName)) return "";
      if (node.matches?.(
        '.cdk-visually-hidden, .visually-hidden, .sr-only, file-preview, user-query-file-preview, [data-test-id="file-preview"], [data-testid="file-preview"], [data-test-id*="attachment"], [data-testid*="attachment"], .attachment-chip, .file-preview-container'
      )) return "";
      if (node.tagName === "BR") return "\n";
      const text = Array.from(node.childNodes, userText).join("");
      if (node.tagName !== "P") return text;
      return (text === "\u00a0" || text === "\n" ? "" : text) + "\n";
    }
    function extractUserQuery(queryEl) {
      if (!queryEl) return null;
      const body = queryEl.querySelector?.('[data-testid="user-prompt-content"], [data-test-id="user-prompt-content"]') ||
        queryEl.querySelector?.('[data-test-id="query-text"], [data-testid="query-text"], .query-text') || queryEl;
      return userText(body).trim() || null;
    }

    const turns = slice.map((el, idx) => {
      const absIdx = count - slice.length + idx;
      return {
        turn: absIdx + 1,
        user: extractUserQuery(userQueries[absIdx]),
        assistant: extractOne(el),
      };
    });

    return {
      count,
      userCount: userQueries.length,
      completionReady,
      turns,
      text: turns[turns.length - 1]?.assistant || "",
      thinkingActive,
      isGenerating: Boolean(stopBtn) || thinkingActive,
    };
  }, { limit: maxTurns, selectors: domSelectors });
}

export async function listSidebarChats(page, { keyword = "", limit = 20 } = {}) {
  const chatSelector = [
    '[data-test-id="conversation"] a[href*="/app/"]',
    '[data-testid="conversation"] a[href*="/app/"]',
    'a[data-conversation-id][href*="/app/"]',
    'a[href*="/app/"]:not([href*="/app/download"]):not([data-test-id="desktop-get-app-button"])',
  ].join(", ");
  const existing = page.locator(chatSelector).first();
  const hasHydratedChats = typeof existing?.count === "function"
    ? (await existing.count().catch(() => 0)) > 0
    : await existing.isVisible().catch(() => false);
  let openedDrawer = false;
  if (!hasHydratedChats) {
    const menuToggle = page
      .locator(
        'button[data-test-id="side-nav-menu-button"], button[data-testid="side-nav-menu-button"], button[aria-label^="主菜单"], button[aria-label^="展开边栏"], button[aria-label^="Main menu" i], button[aria-label^="Toggle menu" i], button[aria-label^="Navigation menu" i]'
      )
      .first();
    if (await menuToggle.isVisible().catch(() => false)) {
      await menuToggle.click({ timeout: 2500 }).catch(() => {});
      openedDrawer = true;
      await sleep(600);
    }
  }

  const kw = String(keyword || "").trim().toLowerCase();
  const maxItems = Math.min(Math.max(Number(limit) || 20, 1), 100);

  try {
    return await page.evaluate(
      ({ kwArg, maxArg }) => {
        const seen = new Set();
        const items = [];
        const baseOrigin = window.location?.origin || "https://gemini.google.com";
        for (const a of document.querySelectorAll('a[href*="/app/"]')) {
          if (a.getAttribute("data-test-id") === "desktop-get-app-button") continue;
          const href = a.getAttribute("href") || "";
          let parsed;
          try {
            parsed = new URL(href, baseOrigin);
          } catch {
            continue;
          }
          if (parsed.origin !== "https://gemini.google.com") continue;
          const m = parsed.pathname.match(/^\/((?:u\/\d+\/)?app\/([a-zA-Z0-9_-]+))\/?$/);
          if (!m) continue;
          const [, routePath, id] = m;
          if (id.toLowerCase() === "download" || seen.has(routePath)) continue;
          seen.add(routePath);
          const titleEl = a.querySelector?.('[data-test-id="conversation-title"], [data-testid="conversation-title"]');
          const rawTitle = titleEl?.textContent || a.innerText || a.textContent || "";
          const title = rawTitle.trim().replace(/\s+/g, " ");
          if (kwArg && !title.toLowerCase().includes(kwArg)) continue;
          items.push({
            id,
            title: title || "(untitled)",
            conversation_url: `https://gemini.google.com/${routePath}`,
          });
          if (items.length >= maxArg) break;
        }
        return items;
      },
      { kwArg: kw, maxArg: maxItems }
    );
  } finally {
    if (openedDrawer) await dismissDrawerBackdrop(page);
  }
}

const primaryEditorGroup = [
  'rich-textarea div.ql-editor[contenteditable="true"]:visible',
  'div[data-testid="prompt-input"][contenteditable="true"]:visible',
  'div[data-test-id="prompt-input"][contenteditable="true"]:visible',
  'div.ql-editor[role="textbox"][contenteditable="true"]:visible',
  'rich-textarea [role="textbox"][contenteditable="plaintext-only"]:visible',
].join(", ");
const fallbackEditorSelector = `div[role="textbox"][contenteditable="true"]:not(.ql-clipboard)${composerExcludeNot}:visible`;

const primarySendGroup = [
  'button.send-button:not([disabled]):not([aria-disabled="true"]):visible',
  'gem-icon-button.send-button button:not([disabled]):not([aria-disabled="true"]):visible',
  'button[data-test-id="send-button"]:not([disabled]):not([aria-disabled="true"]):visible',
  'button[data-testid="send-button"]:not([disabled]):not([aria-disabled="true"]):visible',
].join(", ");
const fallbackSendSelectors = [
  `button[aria-label^="Send" i]${composerExcludeNot}`,
  `button[aria-label^="Submit" i]${composerExcludeNot}`,
  `button[aria-label^="发送"]${composerExcludeNot}`,
  `button[aria-label^="提交"]${composerExcludeNot}`,
  `button[mattooltip^="Send" i]${composerExcludeNot}`,
  `button[mattooltip^="发送"]${composerExcludeNot}`,
];
const rawSendSelector = domSelectors.send.join(", ");

async function locateVisibleEditor(page) {
  const primary = page.locator(primaryEditorGroup).first();
  if (await primary.isVisible().catch(() => false)) {
    confirmedEditorSelector.set(page, primaryEditorGroup);
    return primary;
  }
  const fallback = page.locator(fallbackEditorSelector).first();
  if (await fallback.isVisible().catch(() => false)) {
    confirmedEditorSelector.set(page, fallbackEditorSelector);
    return fallback;
  }
  return null;
}

async function clickSendButton(page, editor, check, verify) {
  const primary = page.locator(primarySendGroup).first();
  if (await primary.isVisible().catch(() => false)) {
    await verify();
    check();
    await primary.click({ timeout: 5000 });
    return;
  }
  for (const sel of fallbackSendSelectors) {
    const btn = page.locator(sel + ':not([disabled]):not([aria-disabled="true"]):visible').first();
    if (await btn.isVisible().catch(() => false)) {
      await verify();
      check();
      await btn.click({ timeout: 5000 });
      return;
    }
  }
  // A visible but disabled send control is not a keyboard-only composer.
  if (await page.locator(`:is(${rawSendSelector}):visible`).first().isVisible()) {
    throw new Error("SEND_NOT_READY");
  }
  await verify();
  check();
  await page.keyboard.press("Enter");
}

// Keep foreign drafts inside the page. Only compare exact strings, including
// indentation and blank paragraphs. Quill's empty editor contains <p><br></p>.
async function inspectDraft(editor, options = {}) {
  return editor.evaluate(async (el, opts) => {
    const isComposerControl = (node) => Boolean(node) &&
      !node.matches?.(opts.excludedControls) &&
      !node.closest?.(opts.nonComposer);
    const hasProtectedMediaOrFiles = () => {
      if (!opts.allowFiles && Array.from(document.querySelectorAll(opts.attachments))
        .some(node => isComposerControl(node) && node.getClientRects().length && getComputedStyle(node).visibility !== "hidden")) {
        return true;
      }
      return Boolean(el.querySelector("img, [contenteditable=false]"));
    };
    const readText = () => {
      const blocks = Array.from(el.childNodes);
      return blocks.length && blocks.every(n => n.nodeName === "P" || n.nodeName === "DIV")
        ? blocks.map(n => n.innerHTML === "<br>" ? "" : n.innerText).join("\n")
        : el.innerText;
    };
    const readDraft = () => {
      if (!el.isContentEditable || (opts.focus && el !== document.activeElement && !el.contains(document.activeElement))) {
        return null;
      }
      if (hasProtectedMediaOrFiles()) return "occupied";
      const text = readText();
      if (opts.expected === undefined) return text ? "occupied" : "";
      if (text === opts.expected) return "match";
      return text && text === opts.expected.replace(/\n/g, "") ? "collapsed" : "mismatch";
    };
    if (opts.clear !== undefined) {
      if (!el.isContentEditable || (opts.focus && el !== document.activeElement && !el.contains(document.activeElement))) {
        return false;
      }
      if (hasProtectedMediaOrFiles()) return false;
      // Only retry a known newline-collapse, and only while that exact value
      // is still focused. Never use a page-wide Select All or Backspace.
      const text = readText();
      if (!text || text !== opts.clear) return false;
      window.getSelection().selectAllChildren(el);
      return document.execCommand("delete");
    }
    const sendReady = () => !opts.sendSelector || Array.from(document.querySelectorAll(opts.sendSelector))
      .some(b => {
        if (!isComposerControl(b) || b.disabled || b.getAttribute("aria-disabled") === "true" || !b.getClientRects().length) return false;
        const style = getComputedStyle(b);
        if (style.visibility === "hidden" || style.display === "none" ||
            style.pointerEvents === "none" || parseFloat(style.opacity || "1") <= 0) return false;
        const host = b.closest?.("gem-icon-button, .send-button-container");
        if (host) {
          const hs = getComputedStyle(host);
          if (hs.visibility === "hidden" || hs.display === "none" ||
              hs.pointerEvents === "none" || parseFloat(hs.opacity || "1") <= 0) return false;
        }
        return true;
      });
    if (opts.requireSend && !sendReady()) return null;
    if (!opts.settleMs || opts.expected === undefined) return readDraft();
    const deadline = performance.now() + opts.settleMs;
    await new Promise(r => setTimeout(r, 20));
    let state = readDraft();
    while (performance.now() < deadline) {
      if (state === null || state === "collapsed" || (state === "match" && sendReady())) return state;
      await new Promise(r => setTimeout(r, 20));
      state = readDraft();
    }
    return state;
  }, {
    attachments: domSelectors.attachments,
    nonComposer: domSelectors.nonComposer,
    excludedControls: domSelectors.excludedControls,
    ...options,
  }, { timeout: options.requireSend ? 500 : 3000 });
}

async function ensureEmpty(editor, options) {
  if (!editor) throw new Error("EDITOR_NOT_FOUND");
  const state = await inspectDraft(editor, options);
  if (state === null) throw new Error("PROMPT_INPUT_MISMATCH");
  if (state !== "") throw new Error("DRAFT_PRESENT");
}

async function typePrompt(page, editor, normalized, check, allowFiles) {
  const lines = normalized.split("\n");
  const options = { focus: true, allowFiles };
  check();
  await editor.click({ timeout: 5000 });
  await ensureEmpty(editor, options);
  check();
  const bulk = lines.length >= 2;
  if (bulk) {
    await page.keyboard.insertText(normalized);
    check();
    const state = await inspectDraft(editor, {
      ...options, expected: normalized, settleMs: 1200, sendSelector: rawSendSelector,
    });
    check();
    if (state === "match") return "bulk";
    if (state !== "collapsed" ||
        !await inspectDraft(editor, { ...options, clear: normalized.replace(/\n/g, "") })) {
      throw new Error("PROMPT_INPUT_MISMATCH");
    }
    await ensureEmpty(editor, options);
  }
  for (let i = 0; i < lines.length; i++) {
    if (i) {
      check();
      await page.keyboard.press("Shift+Enter");
    }
    if (lines[i]) {
      check();
      await page.keyboard.insertText(lines[i]);
    }
  }
  check();
  if (await inspectDraft(editor, {
    ...options, expected: normalized, settleMs: 1200, sendSelector: rawSendSelector,
  }) !== "match") {
    throw new Error("PROMPT_INPUT_MISMATCH");
  }
  return bulk ? "line_fallback" : "line";
}

// A mutation only wakes the normal, URL-checked read. Keep a host deadline in
// case Chromium throttles background timers or the document is replaced.
async function waitForTurnChange(page, beforeCount, ms) {
  let timer;
  try {
    return await Promise.race([
      page.evaluate(({ selector, beforeCount, ms }) => new Promise(resolve => {
        const turns = document.querySelectorAll(selector);
        const current = turns.length > beforeCount ? turns[turns.length - 1] : null;
        const observer = new MutationObserver(() => {
          if (current || document.querySelectorAll(selector).length > beforeCount) finish();
        });
        const timeout = setTimeout(finish, ms);
        function finish() {
          observer.disconnect();
          clearTimeout(timeout);
          resolve(true);
        }
        observer.observe(current || document.body, {
          subtree: true, childList: true, characterData: Boolean(current),
        });
      }), { selector: domSelectors.responses, beforeCount, ms }),
      new Promise(resolve => { timer = setTimeout(() => resolve(false), ms + 100); }),
    ]);
  } catch {
    return false;
  } finally {
    clearTimeout(timer);
  }
}

export async function executePromptOnPage({
  page,
  prompt,
  researchMode,
  preparePrompt,
  attachments = [],
  uiMode = DEFAULT_UI_MODE,
  model = DEFAULT_MODEL,
  thinkingLevel = DEFAULT_THINKING,
  fallbackModel = null,
  stallSeconds = 75,
  timeoutSeconds = 1800,
  isCancelled = () => false,
  onStage = () => {},
  onPhase = () => {},
  onProgress = () => {},
  sleepFn = sleep,
  observeChanges = true,
  reserveChat = async () => {},
  reconnectPage = reconnectOriginalTab,
  requestStarted,
  admittedAt,
  browserStarted,
}) {
  const startedAt = Date.now();
  browserStarted ??= startedAt;
  admittedAt ??= browserStarted;
  requestStarted ??= admittedAt;
  const seconds = Number(timeoutSeconds);
  if (!Number.isSafeInteger(seconds) || seconds < 0) throw new Error("INVALID_TIMEOUT");
  let fallbackUsed = false;
  let reconnectAttempts = 0;
  let reconnectCount = 0;
  let sent = false;
  let telemetry = null;
  let expected = page.url();
  const initialPath = requireGemini(expected);
  const fresh = !isChat(expected);
  const check = () => {
    if (isCancelled()) throw new Error("CANCELLED");
    requireGemini(page.url(), expected);
  };
  const stop = async () => {
    if (!sent || reconnectAttempts || !geminiPath(page.url()) ||
        (expected && geminiPath(page.url()) !== geminiPath(expected))) return;
    const stopBtn = page
      .locator(stopLocatorSelector)
      .first();
    if (await stopBtn.isVisible().catch(() => false)) {
      await stopBtn.click({ timeout: 2000 }).catch(() => {});
    }
  };

  try {
    check();
    await dismissDrawerBackdrop(page);
    check();
    await ensureEmpty(await locateVisibleEditor(page));
    check();
    await waitForComposerControls(page, 18000, isCancelled);
    check();
    onStage("ui_mode");
    const uiModeInfo = await selectGeminiUiMode(page, uiMode, isCancelled);
    check();
    onStage("model_selection");
    let modelInfo;
    try {
      modelInfo = await switchModelAndThinking(page, model, thinkingLevel, {
        uiMode: uiModeInfo.applied_ui_mode,
      });
    } catch (err) {
      if (err.message !== "MODEL_UNAVAILABLE" || !fallbackModel || fallbackModel === model) throw err;
      check();
      modelInfo = await switchModelAndThinking(page, fallbackModel, "low", {
        uiMode: uiModeInfo.applied_ui_mode,
      });
      fallbackUsed = true;
    }
    check();
    onStage("turn_snapshot");
    const before = await extractTurns(page, { maxTurns: 1 });
    check();
    if (before.isGenerating) throw new Error("GENERATION_IN_PROGRESS");
    if (researchMode) {
      if (!fresh || before.count || before.userCount || uiModeInfo.applied_ui_mode === "task") {
        throw new Error("RESEARCH_REQUIRES_FRESH_CHAT");
      }
      await researchMode.activate(page, check);
      check();
    }
    const modelReady = Date.now();
    if (preparePrompt) {
      onStage("context_pack");
      prompt = await preparePrompt(before);
      check();
    }
    let editor = await locateVisibleEditor(page);
    await ensureEmpty(editor);
    check();
    abandonedDrafts.add(page);

    const contextReady = Date.now();
    if (attachments.length > 0) {
      onPhase("uploading");
      await attachFilesToPage(page, attachments, check);
      check();
      editor = await locateVisibleEditor(page);
    }

    check();
    const inputStarted = Date.now();
    onPhase("typing");
    if (!editor) {
      return {
        ok: false,
        error: "EDITOR_NOT_FOUND",
        conversation_url: page.url(),
        message: "Could not locate Gemini prompt input box in Edge.",
      };
    }

    const normalized = String(prompt).replace(/\r\n/g, "\n");
    const allowFiles = attachments.length > 0;
    const inputMethod = await typePrompt(page, editor, normalized, check, allowFiles);
    check();
    const submitStarted = Date.now();
    telemetry = attachStreamTelemetry(page, submitStarted);
    await clickSendButton(page, editor, check, async () => {
      check();
      const state = await inspectDraft(editor, { focus: true, allowFiles, expected: normalized });
      check();
      if (state !== "match") throw new Error("PROMPT_INPUT_MISMATCH");
      if (researchMode) await researchMode.verify(page);
      onPhase("submitting");
    });
    const submitted = Date.now();
    sent = true;
    onPhase("waiting");
    abandonedDrafts.delete(page);

    const settings = {
      ui_mode: uiModeInfo.applied_ui_mode || uiMode,
      thinking_level: modelInfo.applied_thinking,
      input_method: inputMethod,
    };
    const preparation = {
      queue_ms: admittedAt - requestStarted,
      prepare_ms: browserStarted - admittedAt,
      browser_ready_ms: startedAt - browserStarted,
      model_switch_ms: modelReady - startedAt,
      context_pack_ms: contextReady - modelReady,
      upload_ms: inputStarted - contextReady,
      input_ms: submitStarted - inputStarted,
      submit_ms: submitted - submitStarted,
    };
    let firstTextAt = null;
    let turnSeenAt = null;
    let checkRetainedDraft = !allowFiles && before.userCount === before.count;
    let retainedSince = null;
    const deadline = seconds === 0 ? Infinity : submitted + seconds * 1000;
    const normalize = (text) => String(text || "").replace(/\s+/g, " ").trim();
    const submittedText = normalize(prompt);
    let stableSince = 0;
    let readySince = 0;
    let sawGeneration = false;
    let sawSlowResponse = false;
    let observe = observeChanges;
    let lastUrl = expected;
    let lastText = "";
    let lastActive = submitted;
    let lastTextChangeAt = submitted;
    let provisional;
    let replaced = false;
    let verifiedUrl = fresh ? null : expected;

    while (true) {
      if (isCancelled()) throw new Error("CANCELLED");
      const interval = Date.now() - submitted > 60000 && !lastText ? 2000 : 600;
      if (readySince) {
        await sleepFn(Math.min(400, Math.max(0, 800 - (Date.now() - readySince))));
      } else if (observe && !stableSince) {
        const start = Date.now();
        observe = await waitForTurnChange(page, before.count, interval) === true;
        // Bound extraction work during a stream of tiny mutations.
        const remaining = (observe ? 150 : interval) - (Date.now() - start);
        if (remaining > 0) await sleepFn(remaining);
      } else {
        await sleepFn(interval);
      }
      if (isCancelled()) throw new Error("CANCELLED");
      const url = page.url();
      if (/^https:\/\/(?:accounts|sorry)\.google\.com\//.test(url) || url.includes("/challenge/")) {
        return { ok: false, error: "LOGIN_OR_VERIFICATION_REQUIRED",
          message: "Complete login or verification in the dedicated browser." };
      }
      const route = requireGemini(url, reconnectCount ? verifiedUrl : fresh ? undefined : expected);
      if (fresh && route !== initialPath && !route.startsWith(initialPath + "/")) {
        throw new Error("CONVERSATION_MISMATCH");
      }
      if (fresh && isChat(url)) await reserveChat(url);
      let snap;
      try {
        snap = await extractTurns(page, { maxTurns: 1 });
      } catch (err) {
        const browser = page.context?.().browser?.();
        if (!page.isClosed?.() && browser?.isConnected?.() !== false &&
            !/target page, context or browser has been closed|connection closed/i.test(err.message)) {
          return { ok: false, error: "RESPONSE_READ_FAILED", wait_reason: "extraction_failed",
            conversation_url: verifiedUrl, message: "Cannot read the submitted turn. Check the original chat before retrying." };
        }
        if (isCancelled()) throw new Error("CANCELLED");
        onProgress({ wait_reason: "connection_lost", waiting_ms: Date.now() - submitted });
        let restored;
        if (isChat(verifiedUrl)) {
          onPhase("reconnecting");
          while (!restored && reconnectAttempts < 3) {
            const delay = 300 * 2 ** reconnectAttempts;
            reconnectAttempts++;
            await sleepFn(delay);
            if (isCancelled()) throw new Error("CANCELLED");
            try { restored = await reconnectPage(page); }
            catch (failure) {
              if (!/ECONNRESET|ECONNREFUSED|connection closed|timed out|timeout/i.test(failure.message)) throw failure;
            }
            if (isCancelled()) throw new Error("CANCELLED");
          }
        }
        if (!restored) {
          return {
            ok: false, error: "RECONNECT_FAILED", wait_reason: "connection_lost", conversation_url: verifiedUrl,
            message: "The submitted turn could not be verified. Check Gemini history before retrying.",
          };
        }
        requireGemini(restored.url(), verifiedUrl);
        page = restored;
        reconnectCount++;
        readySince = stableSince = 0;
        observe = false;
        onPhase("waiting");
        continue;
      }
      if (isCancelled()) throw new Error("CANCELLED");
      if (page.url() !== url || url !== lastUrl) {
        readySince = stableSince = 0;
        sawGeneration = false;
        lastUrl = url;
        if (page.url() !== url) continue;
      }
      const newTurn = snap.count > before.count;
      const latestUser = normalize(snap.turns?.at(-1)?.user);
      if (snap.count > before.count + 1 || (newTurn && snap.userCount > snap.count)) {
        throw new Error("CONVERSATION_MISMATCH");
      }
      if (reconnectCount && (snap.count !== before.count + 1 ||
          (snap.userCount != null && snap.userCount !== snap.count) ||
          !submittedText || latestUser !== submittedText)) {
        throw new Error("CONVERSATION_MISMATCH");
      }
      if (fresh) {
        // Only a new chat can move from a provisional ID to a canonical one.
        // A confirmed ID never follows another redirect without turn evidence.
        if (isChat(url)) {
          if (provisional && route !== provisional) {
            if (replaced || !newTurn || !submittedText || latestUser !== submittedText) {
              throw new Error("CONVERSATION_MISMATCH");
            }
            replaced = true;
            stableSince = 0;
          }
          provisional = route;
          expected = url;
          if (newTurn && latestUser === submittedText) verifiedUrl = url;
        } else if (provisional) {
          if (replaced || (latestUser && latestUser !== submittedText)) {
            throw new Error("CONVERSATION_MISMATCH");
          }
          stableSince = 0;
        }
      }
      const now = Date.now();
      const text = newTurn ? snap.text || "" : "";
      const generating = Boolean(snap.isGenerating);
      const matched = newTurn && snap.userCount === snap.count && submittedText &&
        latestUser === submittedText && isChat(url);
      // Only wait for a verified receipt. A plan or a long research job is
      // subsequently observed by URL, without holding an admission slot.
      if (researchMode) {
        if (matched) return { ok: true, conversation_url: url };
        if (now >= deadline) return { ok: false, error: "SUBMISSION_UNCONFIRMED" };
      }
      if (matched) turnSeenAt ??= now;
      if (matched && generating && !snap.completionReady) sawGeneration = true;
      if (text !== lastText) lastTextChangeAt = now;
      if (generating || text !== lastText) lastActive = now;
      const elapsed = now - submitted;
      const timeoutReached = now >= deadline;
      if (text && firstTextAt === null) firstTextAt = now;
      if (generating || !text || (fresh && !isChat(url))) {
        stableSince = 0;
      } else {
        if (text !== lastText) stableSince = 0;
        stableSince ||= now;
      }
      const canConfirm = stableSince && matched && sawGeneration && snap.completionReady &&
        !reconnectCount && !attachments.length;
      readySince = canConfirm ? Math.max(stableSince, readySince || now) : 0;
      // These are observations of the page, not server-side token timestamps.
      const timing = {
        ...preparation,
        turn_seen_ms: turnSeenAt === null ? null : turnSeenAt - submitted,
        first_text_ms: firstTextAt === null ? null : firstTextAt - submitted,
        generation_ms: firstTextAt === null ? null : (stableSince || now) - firstTextAt,
        finalize_ms: stableSince ? now - stableSince : 0,
        total_ms: now - requestStarted,
      };
      const slow = !text && elapsed >= Math.max(1, Number(stallSeconds) || 75) * 1000;
      if (slow) sawSlowResponse = true;
      const stream = telemetry ? telemetry.snapshot(now) : null;
      const streamInfo = stream && stream.requests_seen > 0 ? { stream_diagnostics: stream } : {};
      // A click is not a receipt. Require repeated exact matches on the
      // original idle page. Any sign of activity disables early failure.
      checkRetainedDraft &&= !reconnectCount && route === initialPath && !generating &&
        !snap.thinkingActive && snap.count === before.count && snap.userCount === before.userCount;
      if (checkRetainedDraft && elapsed >= 2000) {
        if (await detectConsentDialog(page)) {
          abandonedDrafts.add(page);
          return {
            ok: false, error: "CONSENT_REQUIRED", wait_reason: "consent_required", ...streamInfo,
            conversation_url: verifiedUrl, ...settings, timing, is_generating: false,
            active_model: modelInfo.applied_model, fallback_used: fallbackUsed,
            message: "Gemini Web is showing a one-time terms or feature consent dialog in the dedicated browser window. Review and accept or dismiss it directly in that window before retrying.",
          };
        }
        const draft = await inspectDraft(editor, {
          expected: normalized, requireSend: true, sendSelector: rawSendSelector,
        }).catch(() => null);
        if (isCancelled()) throw new Error("CANCELLED");
        if (page.url() !== url) {
          checkRetainedDraft = false;
          continue;
        }
        checkRetainedDraft = draft === "match";
        if (checkRetainedDraft) retainedSince ??= now;
      }
      const retained = checkRetainedDraft && retainedSince !== null;
      const reason = text ? null
        : stream?.state === "rate_limited" ? "rate_limited"
        : (stream?.state === "http_error" || stream?.state === "network_failed") && stream.active_streams === 0 ? "stream_error"
        : stream?.state === "completed" && stream.active_streams === 0 && !generating && !snap.thinkingActive && newTurn ? "stream_closed_no_text"
        : newTurn && snap.thinkingActive ? "thinking"
        : generating ? "generating"
        : retained ? "draft_retained"
        : newTurn && snap.completionReady ? "empty_response"
        : slow ? "page_stalled" : "awaiting_response";
      onProgress({
        ...settings, timing, reconnect_count: reconnectCount,
        waiting_ms: elapsed, no_text_change_ms: now - lastTextChangeAt,
        is_generating: generating, response_chars: text.length,
        timeout_reached: timeoutReached, conversation_url: verifiedUrl,
        effective_model: modelInfo.applied_model, fallback_used: fallbackUsed,
        slow_response: slow, wait_reason: reason, ...streamInfo,
      });

      if (retained && now - retainedSince >= 6000) {
        abandonedDrafts.add(page);
        return {
          ok: false, error: "SUBMISSION_UNCONFIRMED", wait_reason: reason, ...streamInfo,
          conversation_url: verifiedUrl, ...settings, timing, is_generating: false,
          active_model: modelInfo.applied_model, fallback_used: fallbackUsed,
          message: "The prompt is still in the editor. Check the draft and Gemini history before retrying. No automatic resend.",
        };
      }
      const verified = readySince && now - readySince >= 800;
      if (!researchMode && (verified || (stableSince && now - stableSince >= 2400))) {
        if (latestUser && latestUser !== submittedText) throw new Error("CONVERSATION_MISMATCH");
        return {
          completion_method: verified ? "verified_actions" : "stable_text",
          ok: true, conversation_url: url, ...settings, timing, reconnect_count: reconnectCount,
          had_slow_response: sawSlowResponse, ...streamInfo,
          active_model: modelInfo.applied_model,
          fallback_used: fallbackUsed, response_count: snap.count, response_chars: text.length,
          duration_ms: now - startedAt, response: text,
          ...(fallbackUsed ? { original_model: model, fallback_reason: "Requested model unavailable before submission." } : {}),
        };
      }
      lastText = text;
      // A soft deadline never stops a live generation or discards settling output.
      if (timeoutReached && !generating && now - lastActive >= 10000) {
        return {
          ok: false, error: "TIMEOUT", wait_reason: reason, ...streamInfo, conversation_url: verifiedUrl,
          slow_response: sawSlowResponse,
          active_model: modelInfo.applied_model, ...settings, timing,
          is_generating: false, partial_response: text,
          message: "No active generation or confirmed answer. Check the original chat before retrying.",
        };
      }
    }
  } catch (err) {
    if (!isCancelled()) throw err;
    await stop();
    return { ok: false, error: "CANCELLED", message: "Task cancelled." };
  } finally {
    telemetry?.detach();
  }
}
