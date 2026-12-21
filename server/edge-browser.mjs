import { chromium } from "playwright-core";
import { execFileSync, spawn } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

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
export const MAX_PARALLEL_TABS = Math.min(
  Math.max(Number(process.env.GEMINI_MAX_TABS || 3), 1),
  4
);
const IDLE_TAB_TTL_MS = 10 * 60 * 1000;

const activeTabLocks = new Set();
const tabLastUsed = new Map();
const pageTargetIds = new WeakMap();
const trackedPages = new WeakSet();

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
    return { brand, executable: explicitPath, profileDir };
  }

  const found = findAllBrowsers();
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
      signal: AbortSignal.timeout(2000),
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

function detectProfileHolderOnWindows(profileDir = PROFILE_DIR) {
  if (process.platform !== "win32") return false;
  try {
    const escaped = profileDir.replace(/'/g, "''");
    const out = execFileSync(
      "powershell",
      [
        "-NoProfile",
        "-Command",
        `@(Get-CimInstance Win32_Process -Filter "Name='msedge.exe' OR Name='chrome.exe'" | Where-Object { $_.CommandLine -like '*${escaped}*' }).Count`,
      ],
      { encoding: "utf8", timeout: 4000, windowsHide: true }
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
  const existing = await fetchCdpVersion();
  if (existing) {
    if (!existing._isSupportedBrowser) {
      throw new Error(
        `Port ${EDGE_PORT} is already occupied by an unsupported process (${existing.Browser}). Change GEMINI_EDGE_PORT / GEMINI_BROWSER_PORT in mcp_config.json.`
      );
    }
    return {
      launched: false,
      already_running: true,
      browser_brand: existing._browserBrand,
      version: existing,
    };
  }

  const { brand, executable, profileDir } =
    resolveBrowserAndProfile(preferredBrowser);
  if (!executable) {
    throw new Error(
      "Neither Microsoft Edge nor Google Chrome was found. Install Edge or Chrome, or set GEMINI_BROWSER_PATH in mcp_config.json."
    );
  }

  fs.mkdirSync(profileDir, { recursive: true });

  const args = [
    `--user-data-dir=${profileDir}`,
    `--remote-debugging-port=${EDGE_PORT}`,
    "--remote-debugging-address=127.0.0.1",
    "--no-first-run",
    "--no-default-browser-check",
    url,
  ];

  const child = spawn(executable, args, {
    detached: true,
    stdio: "ignore",
    windowsHide: false,
  });
  child.unref();

  const deadline = Date.now() + 15000;
  while (Date.now() < deadline) {
    const ver = await fetchCdpVersion();
    if (ver) {
      if (!ver._isSupportedBrowser) {
        throw new Error(
          `Port ${EDGE_PORT} responded with unsupported browser "${ver.Browser}". Pick another loopback port.`
        );
      }
      return {
        launched: true,
        already_running: false,
        browser_brand: ver._browserBrand || brand,
        profile_dir: profileDir,
        version: ver,
        edgeExe: executable,
      };
    }
    await sleep(400);
  }

  const profileHeld = detectProfileHolderOnWindows(profileDir);
  if (profileHeld) {
    throw new Error(
      `An existing ${brand || "browser"} process is holding profile "${profileDir}" without --remote-debugging-port=${EDGE_PORT}. Close that isolated window first, then retry launch.`
    );
  }

  throw new Error(
    `Dedicated ${brand || "browser"} launched (${executable}) but CDP on ${CDP_BASE} did not become ready within 15s.`
  );
}

export async function connectEdge() {
  if (cachedBrowser && cachedBrowser.isConnected()) {
    return cachedBrowser;
  }
  if (connectingPromise) {
    return await connectingPromise;
  }

  const ver = await fetchCdpVersion();
  if (!ver) return null;
  if (!ver._isSupportedBrowser) {
    throw new Error(
      `Refusing to connect: ${CDP_BASE} belongs to "${ver.Browser}", not Google Chrome or Microsoft Edge. Update GEMINI_EDGE_PORT.`
    );
  }

  connectingPromise = chromium
    .connectOverCDP(CDP_BASE, { timeout: 10000 })
    .then((browser) => {
      cachedBrowser = browser;
      browser.on("disconnected", () => {
        if (cachedBrowser === browser) {
          cachedBrowser = null;
        }
        activeTabLocks.clear();
      });
      return browser;
    })
    .finally(() => {
      connectingPromise = null;
    });

  return await connectingPromise;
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
  let tid;
  try {
    const client = await page.context().newCDPSession(page);
    const info = await client.send("Target.getTargetInfo");
    await client.detach().catch(() => {});
    tid = info?.targetInfo?.targetId || `page_${Date.now()}_${Math.random()}`;
  } catch {
    tid = `page_${Date.now()}_${Math.random()}`;
  }
  pageTargetIds.set(page, tid);
  if (!trackedPages.has(page)) {
    trackedPages.add(page);
    const cleanup = () => {
      activeTabLocks.delete(tid);
      tabLastUsed.delete(tid);
    };
    page.once("close", cleanup);
    page.once("crash", () => {
      cleanup();
      page.close().catch(() => {});
    });
  }
  return tid;
}

export async function reclaimIdleTabs(browser) {
  const context = browser?.contexts?.()[0];
  if (!context) return 0;
  const pages = context.pages();
  const idleGemini = [];
  for (const p of pages) {
    if (p.isClosed()) continue;
    const u = p.url() || "";
    if (!u.startsWith("https://gemini.google.com")) continue;
    const tid = await getPageTargetId(p);
    if (!activeTabLocks.has(tid)) {
      idleGemini.push({
        page: p,
        tid,
        lastUsed: tabLastUsed.get(tid) || Date.now(),
      });
    }
  }
  if (idleGemini.length <= 1) return 0;

  // Keep the most recently used warm tab, close excess tabs idle > IDLE_TAB_TTL_MS
  idleGemini.sort((a, b) => b.lastUsed - a.lastUsed);
  const now = Date.now();
  let closed = 0;
  for (let i = 1; i < idleGemini.length; i++) {
    if (now - idleGemini[i].lastUsed >= IDLE_TAB_TTL_MS) {
      await idleGemini[i].page.close().catch(() => {});
      tabLastUsed.delete(idleGemini[i].tid);
      closed++;
    }
  }
  return closed;
}

export async function acquireGeminiTab(
  browser,
  { targetUrl, dedicatedTab = false } = {}
) {
  return await withTabAllocLock(async () => {
    const context = browser.contexts()[0];
    if (!context) {
      throw new Error("No default browser context found in dedicated Edge.");
    }

    await reclaimIdleTabs(browser).catch(() => {});

    const pages = context.pages().filter((p) => !p.isClosed());
    const geminiPages = [];
    for (const p of pages) {
      const u = p.url() || "";
      if (u.startsWith("https://gemini.google.com")) {
        const tid = await getPageTargetId(p);
        geminiPages.push({ page: p, tid, url: u });
      }
    }

    const makeLease = (page, tid) => ({
      page,
      tid,
      release: () => {
        activeTabLocks.delete(tid);
        tabLastUsed.set(tid, Date.now());
      },
    });

    // 1. Exact URL match on an idle tab -> reuse directly
    if (targetUrl) {
      const exact = geminiPages.find(
        (g) => g.url === targetUrl && !activeTabLocks.has(g.tid)
      );
      if (exact) {
        activeTabLocks.add(exact.tid);
        return makeLease(exact.page, exact.tid);
      }
    }

    // 2. Reuse an idle Gemini tab if dedicatedTab not requested (or already at max tab count)
    const idle = geminiPages.find((g) => !activeTabLocks.has(g.tid));
    if (idle && (!dedicatedTab || geminiPages.length >= MAX_PARALLEL_TABS)) {
      activeTabLocks.add(idle.tid);
      try {
        if (targetUrl && idle.url !== targetUrl) {
          await idle.page.goto(targetUrl, {
            waitUntil: "domcontentloaded",
            timeout: 25000,
          });
        }
        return makeLease(idle.page, idle.tid);
      } catch (err) {
        activeTabLocks.delete(idle.tid);
        throw err;
      }
    }

    // 3. Open a new tab if within MAX_PARALLEL_TABS concurrency limit
    if (activeTabLocks.size >= MAX_PARALLEL_TABS) {
      throw new Error(
        `Parallel Gemini tab limit reached (${MAX_PARALLEL_TABS}). Wait for a running task to finish or cancel one first.`
      );
    }

    const blankPage = pages.find((p) => {
      const u = p.url() || "";
      return u === "about:blank" || u.startsWith("edge://newtab");
    });
    const page = blankPage || (await context.newPage());
    const tid = await getPageTargetId(page);
    activeTabLocks.add(tid);
    try {
      await page.goto(targetUrl || GEMINI_HOME_URL, {
        waitUntil: "domcontentloaded",
        timeout: 30000,
      });
      return makeLease(page, tid);
    } catch (err) {
      activeTabLocks.delete(tid);
      throw err;
    }
  });
}

export async function waitForEditorReady(page, timeoutMs = 8000) {
  try {
    await page
      .locator(
        'rich-textarea div.ql-editor[role="textbox"][contenteditable="true"], div.ql-editor[role="textbox"][contenteditable="true"], div[role="textbox"][contenteditable="true"]:not(.ql-clipboard)'
      )
      .first()
      .waitFor({ state: "visible", timeout: timeoutMs });
    return true;
  } catch {
    return false;
  }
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

  const domInfo = await page.evaluate(() => {
    const isVisible = (el) => {
      if (!el) return false;
      const rect = el.getBoundingClientRect();
      if (rect.width === 0 || rect.height === 0) return false;
      const style = window.getComputedStyle(el);
      return style.visibility !== "hidden" && style.display !== "none";
    };

    const captchaFound = Boolean(
      document.querySelector(
        'iframe[src*="recaptcha"], iframe[src*="turnstile"], [id*="captcha" i]'
      )
    );

    const editorSelectors = [
      'rich-textarea div.ql-editor[role="textbox"][contenteditable="true"]',
      'div.ql-editor[role="textbox"][contenteditable="true"]',
      'div[role="textbox"][contenteditable="true"]:not(.ql-clipboard)',
    ];
    let matchedEditorSelector = null;
    for (const sel of editorSelectors) {
      const el = document.querySelector(sel);
      if (isVisible(el)) {
        matchedEditorSelector = sel;
        break;
      }
    }

    const signInLinks = Array.from(
      document.querySelectorAll(
        'a[href*="accounts.google.com/ServiceLogin"], a[href*="accounts.google.com/AccountChooser"], a[data-test-id="sidenav-error-action-link"]'
      )
    ).filter(isVisible);

    const signInButtons = Array.from(document.querySelectorAll("button")).filter(
      (el) => {
        if (!isVisible(el)) return false;
        const t = (el.innerText || "").trim();
        return t === "登录" || t === "Sign in" || t === "登入";
      }
    );

    const isLoggedOut = signInLinks.length > 0 || signInButtons.length > 0;

    let activeModel = null;
    let hasModelPicker = false;
    const pickerCandidates = document.querySelectorAll(
      'button[data-test-id="bard-mode-menu-button"], button[data-test-id*="bard-mode"], button[aria-label*="模式选择器"], button[aria-label*="已选模型"], button[aria-label*="model" i], button[aria-label*="模型"]'
    );
    for (const el of pickerCandidates) {
      if (isVisible(el)) {
        hasModelPicker = true;
        const raw = (el.innerText || "")
          .replace(
            /\b(keyboard_arrow_down|keyboard_arrow_up|expand_more|expand_less|arrow_drop_down)\b/gi,
            ""
          )
          .trim()
          .replace(/\s+/g, " ");
        if (raw && raw.length <= 60) {
          activeModel = raw;
          break;
        }
      }
    }

    const responseEls = document.querySelectorAll(
      'section[data-test-id="model-response"], [data-test-id="model-response"], model-response, response-container'
    );

    const stopBtn = Array.from(
      document.querySelectorAll(
        'button[data-test-id="stop-button"], button[aria-label*="Stop" i], button[aria-label*="停止"], button.stop'
      )
    ).find(isVisible);

    const fileInputCount = document.querySelectorAll('input[type="file"]').length;
    const sidebarLinkCount = document.querySelectorAll('a[href*="/app/"]').length;

    return {
      captchaFound,
      hasEditor: Boolean(matchedEditorSelector),
      matchedEditorSelector,
      isLoggedOut,
      activeModel,
      hasModelPicker,
      responseCount: responseEls.length,
      isGenerating: Boolean(stopBtn),
      fileInputCount,
      sidebarLinkCount,
    };
  });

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

  if (!domInfo.hasEditor) {
    return {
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
    response_count: domInfo.responseCount,
    is_generating: domInfo.isGenerating,
    _canary: {
      editor_selector: domInfo.matchedEditorSelector,
      model_picker_visible: domInfo.hasModelPicker,
      file_inputs_present: domInfo.fileInputCount,
      sidebar_chats_present: domInfo.sidebarLinkCount,
    },
  };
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

  const browser = await connectEdge();
  const pages = browser.contexts()[0]?.pages() || [];
  const geminiPage = pages.find(
    (p) => !p.isClosed() && (p.url() || "").startsWith("https://gemini.google.com")
  );
  if (!geminiPage) {
    report.checks.gemini_page = { ok: false, state: "no_gemini_tab" };
    report.recommendations.push(
      "Open https://gemini.google.com/app via gemini_web_launch or gemini_web_new_chat."
    );
    report.ok = false;
    return report;
  }

  const state = await inspectPageState(geminiPage);
  report.checks.gemini_page = {
    ok: state.ready,
    state: state.state,
    logged_in: state.logged_in,
    url: state.url,
    active_model: state.active_model || null,
  };
  report.checks.dom_canary = state._canary || null;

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
        "Direct <input type='file'> not detected; attachment uploads will fall back to input menu filechooser."
      );
    }
  }

  return report;
}

export async function switchModelAndThinking(
  page,
  requestedModel,
  requestedThinking
) {
  const modelKey = String(requestedModel || DEFAULT_MODEL)
    .trim()
    .toLowerCase();
  const thinkingKey = String(requestedThinking || DEFAULT_THINKING)
    .trim()
    .toLowerCase();

  const modelPatterns = {
    auto: /自动|Auto/i,
    helium: /氦|Helium|Fast|快速/i,
    fast: /氦|Helium|Fast|快速/i,
    neon: /Neon/i,
    pro: /Neon/i,
  };
  const thinkingPatterns = {
    low: /低|Low/i,
    medium: /中|Medium/i,
    high: /高|High/i,
  };
  const thinkingSummaryPatterns = {
    low: /思考等级\s*低|Thinking.*Low/i,
    medium: /思考等级\s*中|Thinking.*Medium/i,
    high: /思考等级\s*高|Thinking.*High/i,
  };

  const modelRx = modelPatterns[modelKey];
  const thinkingRx = thinkingPatterns[thinkingKey];
  const thinkingSummaryRx = thinkingSummaryPatterns[thinkingKey];
  if (!modelRx) return { applied_model: null, applied_thinking: null };

  const menuBtn = page
    .locator('button[data-test-id="bard-mode-menu-button"]')
    .first();
  if (!(await menuBtn.isVisible().catch(() => false))) {
    return { applied_model: null, applied_thinking: null };
  }

  let appliedThinking = null;

  const ensureMenuOpen = async () => {
    const anyItem = page.locator('[role="menuitemradio"]').first();
    if (!(await anyItem.isVisible().catch(() => false))) {
      await menuBtn.click({ timeout: 5000 });
      await anyItem.waitFor({ state: "visible", timeout: 3000 }).catch(() => {});
    }
  };

  const currentLabel = (await menuBtn.innerText().catch(() => ""))
    .replace(/\b(keyboard_arrow_down|keyboard_arrow_up|expand_more)\b/gi, "")
    .trim();

  if (!modelRx.test(currentLabel)) {
    await ensureMenuOpen();
    const option = page
      .locator('[role="menuitemradio"], [role="menuitem"], [role="option"]')
      .filter({ hasText: modelRx })
      .first();
    if (await option.isVisible().catch(() => false)) {
      await option.click({ timeout: 5000 });
      await sleep(500);
    }
  }

  if (modelKey === "neon" || modelKey === "pro") {
    if (thinkingRx) {
      await ensureMenuOpen();
      const thinkingTrigger = page
        .locator('[role="menuitem"], [role="menuitemradio"]')
        .filter({ hasText: /思考等级|Thinking/i })
        .first();
      if (await thinkingTrigger.isVisible().catch(() => false)) {
        const triggerText = (
          await thinkingTrigger.innerText().catch(() => "")
        ).replace(/\s+/g, " ");
        if (thinkingSummaryRx && thinkingSummaryRx.test(triggerText)) {
          appliedThinking = thinkingKey;
        } else {
          await thinkingTrigger.hover().catch(() => {});
          await thinkingTrigger.click({ timeout: 5000 }).catch(() => {});
          await sleep(450);
          const levelOpt = page
            .locator('[role="menuitemradio"], [role="option"]')
            .filter({ hasText: thinkingRx })
            .last();
          if (await levelOpt.isVisible().catch(() => false)) {
            await levelOpt.click({ timeout: 5000 });
            await sleep(450);
            appliedThinking = thinkingKey;
          }
        }
      }
    }
  }

  const stillOpen = await page
    .locator('[role="menuitemradio"]')
    .first()
    .isVisible()
    .catch(() => false);
  if (stillOpen) {
    await page.keyboard.press("Escape").catch(() => {});
    await sleep(200);
  }

  const finalLabel = (await menuBtn.innerText().catch(() => ""))
    .replace(/\b(keyboard_arrow_down|keyboard_arrow_up|expand_more)\b/gi, "")
    .trim()
    .replace(/\s+/g, " ");

  return {
    applied_model: finalLabel || null,
    applied_thinking: appliedThinking,
  };
}

export async function navigateToNewChat(page) {
  const stopBtn = page.locator('button[data-test-id="stop-button"]').first();
  if (await stopBtn.isVisible().catch(() => false)) {
    await stopBtn.click().catch(() => {});
    await sleep(350);
  }
  const newChatBtn = page
    .locator(
      'a[aria-label="发起新对话"], a[aria-label="New chat"], button[aria-label="发起新对话"], button[aria-label="New chat"]'
    )
    .first();
  if (await newChatBtn.isVisible().catch(() => false)) {
    await newChatBtn.click({ timeout: 5000 }).catch(() => {});
    await waitForEditorReady(page, 6000);
    return;
  }
  await page.goto(GEMINI_HOME_URL, {
    waitUntil: "domcontentloaded",
    timeout: 25000,
  });
  await waitForEditorReady(page, 8000);
}

export async function attachFilesToPage(page, filePaths = []) {
  if (!filePaths || filePaths.length === 0) return { attached: 0 };

  const multiInput = page.locator('input[type="file"][multiple]').first();
  const anyInput = page.locator('input[type="file"]').first();

  if ((await multiInput.count()) > 0) {
    await multiInput.setInputFiles(filePaths);
    await sleep(1400);
    return { attached: filePaths.length, method: "multi_file_input" };
  }

  if ((await anyInput.count()) > 0) {
    for (const fp of filePaths) {
      await anyInput.setInputFiles(fp);
      await sleep(900);
    }
    return { attached: filePaths.length, method: "single_file_input" };
  }

  const plusBtn = page
    .locator(
      'button[aria-label*="打开输入菜单"], button[aria-label*="上传和工具"], button[aria-label*="Upload" i]'
    )
    .first();
  if (await plusBtn.isVisible().catch(() => false)) {
    await plusBtn.click({ timeout: 5000 });
    await sleep(450);
    const localUploadBtn = page
      .locator(
        'button[data-test-id="local-images-files-uploader-button"], [role="menuitem"]:has-text("上传文件"), [role="menuitem"]:has-text("Upload")'
      )
      .first();
    if (await localUploadBtn.isVisible().catch(() => false)) {
      const [chooser] = await Promise.all([
        page.waitForEvent("filechooser", { timeout: 8000 }),
        localUploadBtn.click({ timeout: 5000 }),
      ]);
      await chooser.setFiles(filePaths);
      await sleep(1400);
      return { attached: filePaths.length, method: "filechooser" };
    }
  }

  throw new Error("Could not locate Gemini Web file upload input or button.");
}

export async function extractTurns(page, { maxTurns = 1 } = {}) {
  return await page.evaluate((limit) => {
    const isVisible = (el) => {
      if (!el) return false;
      const rect = el.getBoundingClientRect();
      if (rect.width === 0 || rect.height === 0) return false;
      const style = window.getComputedStyle(el);
      return style.visibility !== "hidden" && style.display !== "none";
    };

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
        node.matches?.(
          '.code-block-decoration, .header-formatted, .response-footer, message-actions, .thought-header, model-thoughts, .thoughts-container, [data-test-id="thoughts-content"], [data-testid="chat-thought-card"], [data-testid="chat-turn-thinking"], [data-testid="thinking-dots-animation"], [data-testid="elicitation"], [data-testid="chat-response-action-bar"]'
        )
      ) {
        return "";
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
        return text ? `**${text}**` : "";
      }
      if (tag === "em" || tag === "i") {
        const text = childrenText();
        return text ? `*${text}*` : "";
      }
      if (tag === "a") {
        const href = node.getAttribute("href") || "";
        const text = childrenText().trim();
        if (href && text && /^https?:\/\//i.test(href)) {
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
        clone
          .querySelectorAll(
            'button, svg, mat-icon, [data-testid="chat-thought-card"], [data-testid="chat-turn-thinking"], [data-testid="thinking-dots-animation"], [data-testid="elicitation"], [data-testid="chat-response-action-bar"]'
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

    const containers = Array.from(
      document.querySelectorAll(
        'section[data-test-id="model-response"], [data-test-id="model-response"], model-response'
      )
    );
    const list =
      containers.length > 0
        ? containers
        : Array.from(document.querySelectorAll("message-content"));

    const count = list.length;
    const stopBtn = Array.from(
      document.querySelectorAll(
        'button[data-test-id="stop-button"], button[aria-label*="Stop" i], button[aria-label*="停止"], button.stop'
      )
    ).find(isVisible);

    if (count === 0) {
      return { count: 0, turns: [], text: "", isGenerating: Boolean(stopBtn) };
    }

    const last = list[count - 1];
    const thinkingActive = Boolean(
      last.querySelector(
        '[data-testid="chat-turn-thinking"], [data-testid="thinking-dots-animation"], mat-progress-spinner, .thinking-indicator, .loading-indicator, [aria-busy="true"]'
      )
    );

    const slice = list.slice(Math.max(0, count - limit));
    const userQueries = Array.from(
      document.querySelectorAll('[data-test-id="user-query"], user-query')
    ).map((q) => {
      const clone = q.cloneNode(true);
      clone.querySelectorAll("button, svg, mat-icon").forEach((n) => n.remove());
      return (clone.textContent || "").trim();
    });

    const turns = slice.map((el, idx) => {
      const absIdx = count - slice.length + idx;
      return {
        turn: absIdx + 1,
        user: userQueries[absIdx] || null,
        assistant: extractOne(el),
      };
    });

    return {
      count,
      turns,
      text: turns[turns.length - 1]?.assistant || "",
      isGenerating: Boolean(stopBtn) || thinkingActive,
    };
  }, maxTurns);
}

export async function listSidebarChats(page, { keyword = "", limit = 20 } = {}) {
  const firstLink = page.locator('a[href*="/app/"]').first();
  if (!(await firstLink.isVisible().catch(() => false))) {
    const menuToggle = page
      .locator(
        'button[aria-label*="主菜单"], button[aria-label*="展开边栏"], button[aria-label*="menu" i]'
      )
      .first();
    if (await menuToggle.isVisible().catch(() => false)) {
      await menuToggle.click().catch(() => {});
      await sleep(600);
    }
  }

  const kw = String(keyword || "").trim().toLowerCase();
  const maxItems = Math.min(Math.max(Number(limit) || 20, 1), 100);

  return await page.evaluate(
    ({ kwArg, maxArg }) => {
      const seen = new Set();
      const items = [];
      for (const a of document.querySelectorAll('a[href*="/app/"]')) {
        const href = a.getAttribute("href") || "";
        const m = href.match(/\/app\/([a-zA-Z0-9_-]+)/);
        if (!m) continue;
        const id = m[1];
        if (seen.has(id)) continue;
        seen.add(id);
        const title = (a.innerText || "").trim().replace(/\s+/g, " ");
        if (kwArg && !title.toLowerCase().includes(kwArg)) continue;
        items.push({
          id,
          title: title || "(untitled)",
          conversation_url: `https://gemini.google.com/app/${id}`,
        });
        if (items.length >= maxArg) break;
      }
      return items;
    },
    { kwArg: kw, maxArg: maxItems }
  );
}

async function locateVisibleEditor(page) {
  const selectors = [
    'rich-textarea div.ql-editor[role="textbox"][contenteditable="true"]',
    'div.ql-editor[role="textbox"][contenteditable="true"]',
    'div[role="textbox"][contenteditable="true"]:not(.ql-clipboard)',
  ];
  for (const sel of selectors) {
    const loc = page.locator(sel).first();
    if (await loc.isVisible().catch(() => false)) return loc;
  }
  return null;
}

async function clickSendButton(page, editor) {
  const sendSelectors = [
    "button.send-button:not([disabled])",
    'button[aria-label*="Send" i]:not([disabled])',
    'button[aria-label*="发送"]:not([disabled])',
    'button[aria-label*="提交"]:not([disabled])',
    'button[mattooltip*="Send" i]:not([disabled])',
    'button[mattooltip*="发送"]:not([disabled])',
  ];
  for (const sel of sendSelectors) {
    const btn = page.locator(sel).first();
    if (await btn.isVisible().catch(() => false)) {
      await btn.click({ timeout: 5000 });
      return true;
    }
  }
  await editor.focus();
  await page.keyboard.press("Enter");
  return true;
}

export async function executePromptOnPage({
  page,
  prompt,
  attachments = [],
  model = DEFAULT_MODEL,
  thinkingLevel = DEFAULT_THINKING,
  fallbackModel = null,
  stallSeconds = 75,
  timeoutSeconds = 240,
  isCancelled = () => false,
  onRegisterStopper = () => {},
}) {
  const startedAt = Date.now();
  const clampedTimeout = Math.min(
    Math.max(Number(timeoutSeconds) || 240, 20),
    600
  );
  const stallLimitMs =
    Math.min(Math.max(Number(stallSeconds) || 75, 25), clampedTimeout) * 1000;

  let fallbackUsed = false;

  onRegisterStopper(async () => {
    const stopBtn = page.locator('button[data-test-id="stop-button"]').first();
    if (await stopBtn.isVisible().catch(() => false)) {
      await stopBtn.click().catch(() => {});
    }
  });

  const runSingleAttempt = async (attemptModel, attemptThinking, canFallback) => {
    const modelInfo = await switchModelAndThinking(
      page,
      attemptModel,
      attemptThinking
    );
    const before = await extractTurns(page, { maxTurns: 1 });
    await page.bringToFront().catch(() => {});

    if (attachments.length > 0) {
      await attachFilesToPage(page, attachments);
    }

    const editor = await locateVisibleEditor(page);
    if (!editor) {
      return {
        ok: false,
        error: "EDITOR_NOT_FOUND",
        conversation_url: page.url(),
        message: "Could not locate Gemini prompt input box in Edge.",
      };
    }

    await editor.click({ timeout: 5000 });
    await page.keyboard.press("Control+A");
    await page.keyboard.press("Backspace");

    const normalized = String(prompt).replace(/\r\n/g, "\n");
    const lines = normalized.split("\n");
    for (let i = 0; i < lines.length; i++) {
      if (lines[i].length > 0) {
        await page.keyboard.insertText(lines[i]);
      }
      if (i < lines.length - 1) {
        await page.keyboard.press("Shift+Enter");
      }
    }

    await sleep(250);
    await clickSendButton(page, editor);

    const attemptStart = Date.now();
    const deadline = startedAt + clampedTimeout * 1000;
    let sawNewTurn = false;
    let lastText = "";
    let stableMs = 0;
    const pollInterval = 600;
    const requiredStableMs = 2400;

    while (Date.now() < deadline) {
      if (isCancelled()) {
        const stopBtn = page.locator('button[data-test-id="stop-button"]').first();
        if (await stopBtn.isVisible().catch(() => false)) {
          await stopBtn.click().catch(() => {});
        }
        return {
          ok: false,
          error: "CANCELLED",
          conversation_url: page.url(),
          message: "Task cancelled by user/agent.",
        };
      }

      await sleep(pollInterval);

      const curUrl = page.url() || "";
      if (
        curUrl.includes("accounts.google.com") ||
        curUrl.includes("sorry.google.com") ||
        curUrl.includes("/challenge/")
      ) {
        return {
          ok: false,
          error: "LOGIN_OR_VERIFICATION_REQUIRED",
          conversation_url: curUrl,
          message:
            "Google redirected to login or verification. Please complete it directly in the Edge window.",
        };
      }

      const snap = await extractTurns(page, { maxTurns: 1 });
      if (
        snap.count > before.count ||
        snap.isGenerating ||
        (snap.text && snap.text !== before.text)
      ) {
        sawNewTurn = true;
      }

      if (!sawNewTurn) continue;

      if (
        canFallback &&
        !snap.text &&
        snap.isGenerating &&
        Date.now() - attemptStart >= stallLimitMs
      ) {
        const stopBtn = page
          .locator('button[data-test-id="stop-button"]')
          .first();
        if (await stopBtn.isVisible().catch(() => false)) {
          await stopBtn.click().catch(() => {});
          await sleep(700);
        }
        return { stalled: true };
      }

      if (snap.isGenerating) {
        lastText = snap.text;
        stableMs = 0;
        continue;
      }

      if (snap.text && snap.text === lastText) {
        stableMs += pollInterval;
        if (stableMs >= requiredStableMs) {
          return {
            ok: true,
            conversation_url: page.url(),
            active_model: modelInfo.applied_model,
            thinking_level: modelInfo.applied_thinking,
            fallback_used: fallbackUsed,
            response_count: snap.count,
            response_chars: snap.text.length,
            duration_ms: Date.now() - startedAt,
            response: snap.text,
          };
        }
      } else {
        lastText = snap.text;
        stableMs = 0;
      }
    }

    const finalSnap = await extractTurns(page, { maxTurns: 1 });
    return {
      ok: false,
      error: "TIMEOUT",
      conversation_url: page.url(),
      active_model: modelInfo.applied_model,
      thinking_level: modelInfo.applied_thinking,
      is_generating: finalSnap.isGenerating,
      partial_response: finalSnap.text || "",
      message: `Timed out after ${clampedTimeout}s waiting for Gemini. If still thinking in Edge, call gemini_web_read_last shortly.`,
    };
  };

  const canFallback =
    Boolean(fallbackModel) &&
    String(fallbackModel).toLowerCase() !== String(model).toLowerCase();

  let outcome = await runSingleAttempt(model, thinkingLevel, canFallback);

  if (outcome.stalled && canFallback) {
    fallbackUsed = true;
    await navigateToNewChat(page);
    outcome = await runSingleAttempt(fallbackModel, "low", false);
    if (outcome.ok) {
      outcome.original_model = model;
      outcome.fallback_reason = `Model ${model} stayed in thinking state with no output for ${stallSeconds}s; automatically retried with ${fallbackModel}.`;
    }
  }

  return outcome;
}
