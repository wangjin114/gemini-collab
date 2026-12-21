#!/usr/bin/env node
import { Server } from "@modelcontextprotocol/sdk/server/index.js";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import {
  CallToolRequestSchema,
  ListToolsRequestSchema,
} from "@modelcontextprotocol/sdk/types.js";
import fs from "node:fs";
import path from "node:path";

import {
  BROWSER_PREFERENCE,
  CDP_BASE,
  DEFAULT_MODEL,
  DEFAULT_THINKING,
  GEMINI_HOME_URL,
  MAX_PARALLEL_TABS,
  PROFILE_DIR,
  acquireGeminiTab,
  connectEdge,
  disconnectSharedBrowser,
  executePromptOnPage,
  extractTurns,
  fetchCdpVersion,
  findAllBrowsers,
  findEdgeExecutable,
  inspectPageState,
  launchDedicatedEdge,
  listSidebarChats,
  navigateToNewChat,
  resolveBrowserAndProfile,
  runDoctorDiagnostics,
  sleep,
  waitForEditorReady,
} from "./edge-browser.mjs";
import {
  COLLAB_PRESETS,
  buildComposedPrompt,
  validateAttachments,
} from "./context-packer.mjs";
import {
  clearSession,
  countRunningTasks,
  createTask,
  getSession,
  getTask,
  listSessions,
  listTaskSummaries,
  serializeTask,
  updateTask,
  upsertSession,
} from "./session-store.mjs";

const PRESET_NAMES = Object.keys(COLLAB_PRESETS);

function stripInternalFields(state) {
  if (!state || typeof state !== "object") return state;
  const { _canary, ...rest } = state;
  return rest;
}

async function ensureEdgeConnected(autoLaunch = true, url = GEMINI_HOME_URL) {
  let ver = await fetchCdpVersion();
  if (!ver) {
    if (!autoLaunch) {
      return { browser: null, ver: null };
    }
    const launched = await launchDedicatedEdge(url);
    ver = launched.version;
    await sleep(1200);
  }
  const browser = await connectEdge();
  return { browser, ver };
}

function normalizeModelAlias(raw) {
  if (!raw) return null;
  const s = String(raw).trim().toLowerCase();
  if (/自动|auto/.test(s)) return "auto";
  if (/氦|helium|fast|快速/.test(s)) return "helium";
  if (/neon|pro/.test(s)) return "neon";
  return null;
}

async function runGeminiRequest({
  prompt,
  preset,
  context_files,
  git_diff,
  attachments,
  session_key,
  conversation_url,
  new_chat = false,
  model = undefined,
  thinking_level = undefined,
  fallback_model = null,
  stall_seconds = 75,
  auto_launch = true,
  dedicated_tab = false,
  timeout_seconds = 240,
  taskRef = null,
}) {
  if (!prompt || !String(prompt).trim()) {
    return {
      ok: false,
      error: "EMPTY_PROMPT",
      message: "prompt must be a non-empty string.",
    };
  }

  const composed = buildComposedPrompt({
    prompt,
    preset,
    contextFiles: context_files,
    gitDiff: git_diff,
  });

  const attCheck = validateAttachments(attachments || []);
  if (attCheck.rejected.length > 0 && attCheck.valid.length === 0) {
    return {
      ok: false,
      error: "ATTACHMENTS_REJECTED",
      rejected_attachments: attCheck.rejected,
      message: "All requested attachments were rejected by path/security checks.",
    };
  }

  // Priority: explicit arg > session_key bound value > global defaults
  let resolvedUrl = conversation_url || null;
  let effectiveModel = model;
  let effectiveThinking = thinking_level;

  if (session_key) {
    if (new_chat) {
      clearSession(session_key);
    } else {
      const bound = getSession(session_key);
      if (bound) {
        if (!resolvedUrl && bound.conversation_url) {
          resolvedUrl = bound.conversation_url;
        }
        if (!effectiveModel && bound.model) {
          effectiveModel = normalizeModelAlias(bound.model) || bound.model;
        }
        if (!effectiveThinking && bound.thinking_level) {
          effectiveThinking = bound.thinking_level;
        }
      }
    }
  }

  effectiveModel = effectiveModel || DEFAULT_MODEL;
  effectiveThinking = effectiveThinking || DEFAULT_THINKING;

  const { browser } = await ensureEdgeConnected(
    auto_launch,
    resolvedUrl || GEMINI_HOME_URL
  );
  if (!browser) {
    return {
      ok: false,
      error: "EDGE_NOT_RUNNING",
      message:
        "Dedicated Gemini Edge is not running. Call gemini_web_launch first.",
    };
  }

  let lease;
  try {
    lease = await acquireGeminiTab(browser, {
      targetUrl: !new_chat && resolvedUrl ? resolvedUrl : undefined,
      dedicatedTab: dedicated_tab,
    });
    const { page } = lease;

    if (new_chat) {
      await navigateToNewChat(page);
    } else if (resolvedUrl) {
      await waitForEditorReady(page, 6000);
    }

    let state = await inspectPageState(page);
    if (state.state === "loading_or_unrecognized") {
      await waitForEditorReady(page, 6000);
      state = await inspectPageState(page);
    }

    if (!state.ready) {
      return {
        ok: false,
        error: state.state.toUpperCase(),
        ...stripInternalFields(state),
      };
    }

    if (state.is_generating) {
      return {
        ok: false,
        error: "GENERATION_IN_PROGRESS",
        conversation_url: page.url(),
        message:
          "This Gemini tab is currently generating. Use dedicated_tab=true for parallel execution or wait/read via gemini_web_read_last.",
      };
    }

    const result = await executePromptOnPage({
      page,
      prompt: composed.finalPrompt,
      attachments: attCheck.valid,
      model: effectiveModel,
      thinkingLevel: effectiveThinking,
      fallbackModel: fallback_model,
      stallSeconds: stall_seconds,
      timeoutSeconds: timeout_seconds,
      isCancelled: () => Boolean(taskRef?.cancelRequested),
      onRegisterStopper: (fn) => {
        if (taskRef) taskRef.cancelHook = fn;
      },
    });

    if (result.ok && session_key && result.conversation_url) {
      const prev = getSession(session_key);
      upsertSession(session_key, {
        conversation_url: result.conversation_url,
        model:
          normalizeModelAlias(result.active_model) ||
          effectiveModel ||
          DEFAULT_MODEL,
        thinking_level: result.thinking_level || effectiveThinking,
        turns: (prev?.turns || 0) + 1,
        last_prompt_preview: String(prompt).slice(0, 120),
      });
    }

    return {
      ...result,
      session_key: session_key || null,
      preset: preset || null,
      context_packing:
        composed.includedFiles.length > 0 ||
        composed.skippedFiles.length > 0 ||
        composed.gitDiffSummary ||
        composed.totalRedactions > 0
          ? {
              included_files: composed.includedFiles,
              skipped_files: composed.skippedFiles,
              git_diff: composed.gitDiffSummary || undefined,
              secrets_redacted: composed.totalRedactions,
            }
          : undefined,
      attachments_summary:
        attCheck.valid.length > 0 || attCheck.rejected.length > 0
          ? {
              uploaded: attCheck.valid,
              rejected: attCheck.rejected,
            }
          : undefined,
    };
  } finally {
    if (lease) lease.release();
  }
}

async function handleStatus({ screenshot_path } = {}) {
  const ver = await fetchCdpVersion();
  const browsers = findAllBrowsers();
  const resolved = resolveBrowserAndProfile();
  const sessions = listSessions();

  if (!ver) {
    return {
      ok: true,
      edge_running: false,
      browser_running: false,
      ready: false,
      browser_preference: BROWSER_PREFERENCE,
      available_browsers: browsers,
      selected_browser: resolved.brand,
      edge_executable: resolved.executable,
      cdp_endpoint: CDP_BASE,
      profile_dir: resolved.profileDir,
      defaults: {
        model: DEFAULT_MODEL,
        thinking_level: DEFAULT_THINKING,
        max_parallel_tabs: MAX_PARALLEL_TABS,
      },
      saved_sessions: Object.keys(sessions).length,
      running_tasks: countRunningTasks(),
      next_step:
        "Call gemini_web_launch (or run scripts/launch-gemini-browser.ps1) to start the dedicated Chrome or Edge window.",
    };
  }

  const browser = await connectEdge();
  const pages = browser.contexts()[0]?.pages().filter((p) => !p.isClosed()) || [];
  const geminiPages = pages.filter((p) =>
    (p.url() || "").startsWith("https://gemini.google.com")
  );
  const geminiPage = geminiPages[0];
  if (!geminiPage) {
    return {
      ok: true,
      edge_running: true,
      browser_running: true,
      browser_brand: ver._browserBrand,
      ready: false,
      browser_version: ver.Browser,
      available_browsers: browsers,
      cdp_endpoint: CDP_BASE,
      profile_dir: resolved.profileDir,
      open_gemini_tabs: 0,
      saved_sessions: Object.keys(sessions).length,
      running_tasks: countRunningTasks(),
      state: "no_gemini_tab",
    };
  }

  const pageState = await inspectPageState(geminiPage);
  let savedScreenshot = null;
  if (screenshot_path) {
    const resolvedShot = path.resolve(String(screenshot_path));
    fs.mkdirSync(path.dirname(resolvedShot), { recursive: true });
    await geminiPage.screenshot({ path: resolvedShot, fullPage: false });
    savedScreenshot = resolvedShot;
  }

  return {
    ok: true,
    edge_running: true,
    browser_running: true,
    browser_brand: ver._browserBrand,
    browser_version: ver.Browser,
    available_browsers: browsers,
    cdp_endpoint: CDP_BASE,
    profile_dir: resolved.profileDir,
    defaults: {
      model: DEFAULT_MODEL,
      thinking_level: DEFAULT_THINKING,
      max_parallel_tabs: MAX_PARALLEL_TABS,
    },
    open_gemini_tabs: geminiPages.length,
    saved_sessions: Object.keys(sessions).length,
    running_tasks: countRunningTasks(),
    screenshot_saved: savedScreenshot,
    ...stripInternalFields(pageState),
  };
}

async function handleLaunch({ url, browser: requestedBrowser } = {}) {
  const launchInfo = await launchDedicatedEdge(
    url || GEMINI_HOME_URL,
    requestedBrowser || BROWSER_PREFERENCE
  );
  const browser = await connectEdge();
  let lease;
  try {
    lease = await acquireGeminiTab(browser, { targetUrl: url || undefined });
    await waitForEditorReady(lease.page, 8000);
    const pageState = await inspectPageState(lease.page);
    return {
      ok: true,
      launched_new_process: launchInfo.launched,
      already_running: launchInfo.already_running,
      browser_brand: launchInfo.browser_brand,
      browser_version: launchInfo.version?.Browser,
      cdp_endpoint: CDP_BASE,
      profile_dir: launchInfo.profile_dir || PROFILE_DIR,
      defaults: {
        model: DEFAULT_MODEL,
        thinking_level: DEFAULT_THINKING,
      },
      ...stripInternalFields(pageState),
    };
  } finally {
    if (lease) lease.release();
  }
}

async function handleTaskStart(args) {
  const waitSec = Math.min(Math.max(Number(args.wait_seconds ?? 5), 0), 25);
  const bound = args.session_key && !args.new_chat ? getSession(args.session_key) : null;
  const task = createTask({
    prompt: args.prompt,
    session_key: args.session_key,
    preset: args.preset,
    model: args.model || bound?.model || DEFAULT_MODEL,
    thinking_level: args.thinking_level || bound?.thinking_level || DEFAULT_THINKING,
    conversation_url: args.conversation_url || bound?.conversation_url || null,
  });

  updateTask(task.task_id, { status: "running" });

  const workPromise = runGeminiRequest({
    ...args,
    dedicated_tab: args.dedicated_tab ?? true,
    taskRef: task,
  })
    .then((res) => {
      if (task.cancelRequested || res.error === "CANCELLED") {
        updateTask(task.task_id, {
          status: "cancelled",
          conversation_url: res.conversation_url || task.conversation_url,
          message: res.message || "Cancelled",
        });
      } else if (res.ok) {
        updateTask(task.task_id, {
          status: "completed",
          conversation_url: res.conversation_url,
          effective_model: res.active_model || task.requested_model,
          fallback_used: Boolean(res.fallback_used),
          response: res.response || "",
          response_chars: res.response_chars || 0,
          message: res.fallback_reason || "Completed",
        });
      } else {
        const mappedStatus =
          res.error === "LOGIN_REQUIRED" ||
          res.error === "VERIFICATION_REQUIRED" ||
          res.error === "LOGIN_OR_VERIFICATION_REQUIRED"
            ? "login_required"
            : "failed";
        updateTask(task.task_id, {
          status: mappedStatus,
          conversation_url: res.conversation_url || task.conversation_url,
          error: res.error || "FAILED",
          response: res.partial_response || "",
          response_chars: (res.partial_response || "").length,
          message: res.message || "Task failed",
        });
      }
      return res;
    })
    .catch((err) => {
      updateTask(task.task_id, {
        status: "failed",
        error: "TASK_EXCEPTION",
        message: err?.message || String(err),
      });
    });

  task.donePromise = workPromise;

  if (waitSec > 0) {
    await Promise.race([workPromise, sleep(waitSec * 1000)]);
  }

  return {
    ok: task.status !== "failed" && task.status !== "login_required",
    ...serializeTask(task, { includeResponse: task.status === "completed" }),
  };
}

async function handleTaskStatus({ task_id, wait_seconds = 0 } = {}) {
  if (!task_id) {
    return {
      ok: true,
      running_count: countRunningTasks(),
      tasks: listTaskSummaries(),
    };
  }
  const task = getTask(task_id);
  if (!task) {
    return {
      ok: false,
      error: "TASK_NOT_FOUND",
      message: `No local task found with id ${task_id}`,
    };
  }

  const waitSec = Math.min(Math.max(Number(wait_seconds) || 0, 0), 25);
  if (waitSec > 0 && task.status === "running" && task.donePromise) {
    await Promise.race([task.donePromise, sleep(waitSec * 1000)]);
  }

  return {
    ok: task.status !== "failed" && task.status !== "login_required",
    ...serializeTask(task, { includeResponse: true }),
  };
}

async function handleTaskCancel({ task_id }) {
  const task = getTask(task_id);
  if (!task) {
    return {
      ok: false,
      error: "TASK_NOT_FOUND",
      message: `No local task found with id ${task_id}`,
    };
  }
  task.cancelRequested = true;
  if (typeof task.cancelHook === "function") {
    await task.cancelHook().catch(() => {});
  }
  updateTask(task_id, { status: "cancelled", message: "Cancelled by request." });
  return {
    ok: true,
    ...serializeTask(task, { includeResponse: false }),
  };
}

async function handleListChats({ keyword = "", limit = 20 } = {}) {
  const { browser } = await ensureEdgeConnected(false);
  if (!browser) {
    return {
      ok: false,
      error: "EDGE_NOT_RUNNING",
      message: "Dedicated Gemini Edge is not running.",
    };
  }
  let lease;
  try {
    lease = await acquireGeminiTab(browser);
    const state = await inspectPageState(lease.page);
    if (!state.ready) {
      return {
        ok: false,
        error: state.state.toUpperCase(),
        ...stripInternalFields(state),
      };
    }
    const chats = await listSidebarChats(lease.page, { keyword, limit });
    return {
      ok: true,
      count: chats.length,
      chats,
      saved_session_keys: listSessions(),
    };
  } finally {
    if (lease) lease.release();
  }
}

async function handleReadChat({
  conversation_url,
  session_key,
  max_turns = 1,
} = {}) {
  const { browser } = await ensureEdgeConnected(false);
  if (!browser) {
    return {
      ok: false,
      error: "EDGE_NOT_RUNNING",
      message: "Dedicated Gemini Edge is not running.",
    };
  }

  let targetUrl = conversation_url || null;
  if (!targetUrl && session_key) {
    targetUrl = getSession(session_key)?.conversation_url || null;
  }

  let lease;
  try {
    lease = await acquireGeminiTab(browser, { targetUrl: targetUrl || undefined });
    if (targetUrl) {
      await waitForEditorReady(lease.page, 6000);
    }
    const state = await inspectPageState(lease.page);
    if (!state.ready) {
      return {
        ok: false,
        error: state.state.toUpperCase(),
        ...stripInternalFields(state),
      };
    }
    const clampedTurns = Math.min(Math.max(Number(max_turns) || 1, 1), 20);
    const data = await extractTurns(lease.page, { maxTurns: clampedTurns });
    return {
      ok: true,
      conversation_url: lease.page.url(),
      active_model: state.active_model,
      response_count: data.count,
      is_generating: data.isGenerating,
      response: data.text,
      turns: clampedTurns > 1 ? data.turns : undefined,
    };
  } finally {
    if (lease) lease.release();
  }
}

async function handleNewChat({ session_key } = {}) {
  if (session_key) clearSession(session_key);
  const { browser } = await ensureEdgeConnected(true, GEMINI_HOME_URL);
  let lease;
  try {
    lease = await acquireGeminiTab(browser);
    await navigateToNewChat(lease.page);
    const pageState = await inspectPageState(lease.page);
    return {
      ok: pageState.ready,
      cleared_session_key: session_key || null,
      ...stripInternalFields(pageState),
    };
  } finally {
    if (lease) lease.release();
  }
}

const COMMON_TASK_PROPERTIES = {
  prompt: {
    type: "string",
    description:
      "Task or question to send to Gemini Web (automatically redacted for common secret patterns).",
  },
  preset: {
    type: "string",
    enum: PRESET_NAMES,
    description:
      "Optional built-in collaboration template (`draft_code`, `draft_tests`, `draft_docs`, `review_diff`, `arch_critique`, `bug_diagnosis`, `multimodal_ui`, `generate_image`).",
  },
  context_files: {
    type: "array",
    items: { type: "string" },
    description:
      "Optional local file paths (or `path:start-end` line ranges) auto-read, secret-redacted, symlink/binary-checked, and packed into Markdown context without burning Antigravity output tokens.",
  },
  git_diff: {
    type: "object",
    additionalProperties: false,
    required: ["cwd"],
    description:
      "Optional automatic git diff packer: runs `git diff` locally in `cwd`, redacts secrets, and injects stat + diff directly into Gemini Web.",
    properties: {
      cwd: {
        type: "string",
        description: "Local git repository directory.",
      },
      mode: {
        type: "string",
        enum: ["unstaged", "staged", "all", "commit_range"],
        default: "unstaged",
      },
      ref: {
        type: "string",
        description:
          "Required only when `mode` is `commit_range` (e.g. `HEAD~1..HEAD` or `main...HEAD`).",
      },
      max_chars: {
        type: "integer",
        default: 36000,
        minimum: 2000,
        maximum: 60000,
      },
    },
  },
  attachments: {
    type: "array",
    items: { type: "string" },
    description:
      "Optional local image/PDF/data/code file paths uploaded directly to Gemini Web for native multimodal vision or large-file analysis (sensitive filenames & symlinks blocked automatically).",
  },
  session_key: {
    type: "string",
    description:
      "Optional stable key that automatically binds and resumes the same Gemini Web conversation (and remembers its model/thinking level) across turns.",
  },
  conversation_url: {
    type: "string",
    description:
      "Optional explicit Gemini conversation URL (`https://gemini.google.com/app/...`) to resume.",
  },
  new_chat: {
    type: "boolean",
    default: false,
    description:
      "When true, starts a fresh conversation (and resets any bound `session_key`).",
  },
  model: {
    type: "string",
    enum: ["auto", "helium", "neon"],
    description:
      "Optional model override (`neon` default when not resuming a bound session; `auto` or `helium` for fast drafting).",
  },
  thinking_level: {
    type: "string",
    enum: ["low", "medium", "high"],
    description:
      "Optional thinking level override when using `neon` (`high` default when not resuming a bound session).",
  },
  fallback_model: {
    type: "string",
    enum: ["auto", "helium"],
    description:
      "Optional automatic fallback model if `neon` stays stalled in thinking with zero output beyond `stall_seconds`.",
  },
  stall_seconds: {
    type: "integer",
    default: 75,
    minimum: 25,
    maximum: 300,
    description:
      "Seconds of zero-output thinking before triggering `fallback_model` (only active when `fallback_model` is set).",
  },
  auto_launch: {
    type: "boolean",
    default: true,
    description:
      "Auto-launch the dedicated isolated Chrome or Edge window if not running.",
  },
  timeout_seconds: {
    type: "integer",
    default: 240,
    minimum: 20,
    maximum: 600,
  },
};

const server = new Server(
  { name: "gemini-edge-mcp", version: "3.3.0" },
  { capabilities: { tools: {} } }
);

server.setRequestHandler(ListToolsRequestSchema, async () => ({
  tools: [
    {
      name: "gemini_web_status",
      description:
        "Check dedicated Google Chrome or Microsoft Edge CDP status, Gemini Web login state, active model, open tab count, saved session_keys, and running async tasks. Optionally capture a diagnostic PNG screenshot.",
      inputSchema: {
        type: "object",
        additionalProperties: false,
        properties: {
          screenshot_path: {
            type: "string",
            description:
              "Optional local PNG path to save a diagnostic screenshot of the active Gemini tab.",
          },
        },
      },
    },
    {
      name: "gemini_web_doctor",
      description:
        "Run a comprehensive self-check and live DOM selector canary: verifies Node >=20, installed Chrome & Edge binaries, CDP port ownership (Chrome/Edge), login state, and live DOM selectors.",
      inputSchema: {
        type: "object",
        additionalProperties: false,
        properties: {},
      },
    },
    {
      name: "gemini_web_launch",
      description:
        "Launch (or reuse) a dedicated isolated Google Chrome or Microsoft Edge window on 127.0.0.1 and open gemini.google.com/app.",
      inputSchema: {
        type: "object",
        additionalProperties: false,
        properties: {
          url: { type: "string" },
          browser: {
            type: "string",
            enum: ["auto", "edge", "chrome"],
            description:
              "Optional browser choice (`auto`, `edge`, or `chrome`). Uses separate profile folders automatically so Chrome and Edge never collide.",
          },
        },
      },
    },
    {
      name: "gemini_web_ask",
      description:
        "Send a synchronous prompt to Gemini Web (defaults to Neon + high thinking, or inherits bound `session_key` model) with optional presets, auto-packed `context_files`, automatic `git_diff`, native multimodal `attachments`, and stall `fallback_model`.",
      inputSchema: {
        type: "object",
        additionalProperties: false,
        required: ["prompt"],
        properties: COMMON_TASK_PROPERTIES,
      },
    },
    {
      name: "gemini_web_task_start",
      description:
        "Dispatch an asynchronous background task to Gemini Web (using a race-free multi-tab pool of up to 3 parallel tabs) so Antigravity can keep working locally in parallel.",
      inputSchema: {
        type: "object",
        additionalProperties: false,
        required: ["prompt"],
        properties: {
          ...COMMON_TASK_PROPERTIES,
          dedicated_tab: {
            type: "boolean",
            default: true,
            description:
              "Allocate an isolated Gemini tab from the pool (up to 3 concurrent tabs) for parallel execution.",
          },
          wait_seconds: {
            type: "integer",
            default: 5,
            minimum: 0,
            maximum: 25,
            description:
              "Brief synchronous wait before returning async `running` status + `task_id`.",
          },
        },
      },
    },
    {
      name: "gemini_web_task_status",
      description:
        "Poll status and output of a background `task_id` (supports long-poll `wait_seconds` up to 25s), or omit `task_id` to list recent background tasks.",
      inputSchema: {
        type: "object",
        additionalProperties: false,
        properties: {
          task_id: { type: "string" },
          wait_seconds: { type: "integer", default: 0, minimum: 0, maximum: 25 },
        },
      },
    },
    {
      name: "gemini_web_task_cancel",
      description:
        "Cancel a running background Gemini Web task and click Stop in its Edge tab.",
      inputSchema: {
        type: "object",
        additionalProperties: false,
        required: ["task_id"],
        properties: {
          task_id: { type: "string" },
        },
      },
    },
    {
      name: "gemini_web_list_chats",
      description:
        "List recent Gemini Web conversations from the Edge sidebar (with optional keyword filter) alongside locally bound `session_key` entries.",
      inputSchema: {
        type: "object",
        additionalProperties: false,
        properties: {
          keyword: { type: "string" },
          limit: { type: "integer", default: 20, minimum: 1, maximum: 100 },
        },
      },
    },
    {
      name: "gemini_web_read_chat",
      description:
        "Read the latest reply or last N turns of the active tab, a specific `conversation_url`, or a bound `session_key` as clean Markdown.",
      inputSchema: {
        type: "object",
        additionalProperties: false,
        properties: {
          conversation_url: { type: "string" },
          session_key: { type: "string" },
          max_turns: { type: "integer", default: 1, minimum: 1, maximum: 20 },
        },
      },
    },
    {
      name: "gemini_web_read_last",
      description:
        "Read the latest Gemini response and conversation URL from the active Edge tab without sending a new message.",
      inputSchema: {
        type: "object",
        additionalProperties: false,
        properties: {},
      },
    },
    {
      name: "gemini_web_new_chat",
      description:
        "Open a fresh Gemini Web conversation (and optionally clear a bound `session_key`).",
      inputSchema: {
        type: "object",
        additionalProperties: false,
        properties: {
          session_key: { type: "string" },
        },
      },
    },
  ],
}));

server.setRequestHandler(CallToolRequestSchema, async (request) => {
  const { name, arguments: args = {} } = request.params;
  try {
    let result;
    if (name === "gemini_web_status") {
      result = await handleStatus(args);
    } else if (name === "gemini_web_doctor") {
      result = await runDoctorDiagnostics();
    } else if (name === "gemini_web_launch") {
      result = await handleLaunch(args);
    } else if (name === "gemini_web_ask") {
      result = await runGeminiRequest(args);
    } else if (name === "gemini_web_task_start") {
      result = await handleTaskStart(args);
    } else if (name === "gemini_web_task_status") {
      result = await handleTaskStatus(args);
    } else if (name === "gemini_web_task_cancel") {
      result = await handleTaskCancel(args);
    } else if (name === "gemini_web_list_chats") {
      result = await handleListChats(args);
    } else if (name === "gemini_web_read_chat") {
      result = await handleReadChat(args);
    } else if (name === "gemini_web_read_last") {
      result = await handleReadChat({ max_turns: 1 });
    } else if (name === "gemini_web_new_chat") {
      result = await handleNewChat(args);
    } else {
      return {
        isError: true,
        content: [{ type: "text", text: `Unknown tool: ${name}` }],
      };
    }

    return {
      isError: result?.ok === false,
      content: [{ type: "text", text: JSON.stringify(result, null, 2) }],
    };
  } catch (err) {
    return {
      isError: true,
      content: [
        {
          type: "text",
          text: JSON.stringify(
            {
              ok: false,
              error: "MCP_INTERNAL_ERROR",
              message: err?.message || String(err),
            },
            null,
            2
          ),
        },
      ],
    };
  }
});

for (const sig of ["SIGINT", "SIGTERM"]) {
  process.on(sig, async () => {
    await disconnectSharedBrowser().catch(() => {});
    process.exit(0);
  });
}

async function main() {
  const transport = new StdioServerTransport();
  await server.connect(transport);
}

main().catch((err) => {
  process.stderr.write(`gemini-edge-mcp fatal: ${err?.stack || err}\n`);
  process.exit(1);
});
