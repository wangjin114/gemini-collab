#!/usr/bin/env node
import { Server } from "@modelcontextprotocol/sdk/server/index.js";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import {
  CallToolRequestSchema,
  ListToolsRequestSchema,
} from "@modelcontextprotocol/sdk/types.js";
import fs from "node:fs";
import { randomUUID } from "node:crypto";
import path from "node:path";
import { pathToFileURL } from "node:url";
import { accountCatalog, AccountRouter, isAccountWorker, serveAccountWorker } from "./accounts.mjs";
import { batchSchema, batchValidator, queueProperties, passesResultCheck, summarizeBatch } from "./batch.mjs";
import { delegationSchema, delegationPlanner, delegationSnapshot, stagePrompt } from "./delegation.mjs";
import { requireGemini, geminiPath, isChat } from "./browser-safety.mjs";
import { chooseRoute, classifyTaskType, normalizeModelAlias, RequestMetrics } from "./performance.mjs";
import { TabLocks } from "./tab-locks.mjs";
import { TaskQueue } from "./task-queue.mjs";
import { researchTool, validResearchRequest, runResearch } from "./research.mjs";
import { checkProject, previousContext, projectSession, rememberContext, scopeRequest } from "./collaboration.mjs";
import { verifyStructuredPatch } from "./patch-verifier.mjs";
import { saveTurnImages, validateSafeAssetDir, validateSafePrefix } from "./asset-extractor.mjs";
import { readGeminiQuotaFromBrowser } from "./quota.mjs";

import {
  BROWSER_PREFERENCE,
  CDP_BASE,
  EDGE_PORT,
  DEFAULT_MODEL,
  DEFAULT_ROUTING_MODE,
  DEFAULT_THINKING,
  DEFAULT_UI_MODE,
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
  isEdgeConnected,
  launchDedicatedEdge,
  listSidebarChats,
  readCanvasArtifact,
  readResearchReport,
  resolveBrowserAndProfile,
  runDoctorDiagnostics,
  selectStatusPage,
  sleep,
  waitForChatHydrated,
  waitForComposerControls,
  waitForEditorReady,
  waitForStatusPage,
} from "./edge-browser.mjs";
import {
  COLLAB_PRESETS,
  buildComposedPrompt,
  packGitDiff,
  parseReview,
  redactSecrets,
  validateAttachments,
  validateSafeScreenshotPath,
} from "./context-packer.mjs";
import {
  clearSession,
  createTask,
  discardReservation,
  getBatch,
  getSession,
  getTask,
  listScopedSessions,
  listSessions,
  listTaskSummaries,
  queueSummary,
  recoverInterruptedTasks,
  serializeTask,
  taskRefs,
  subscribeTaskProgress,
  updateTask,
  upsertSession,
} from "./session-store.mjs";

const PRESET_NAMES = Object.keys(COLLAB_PRESETS);
const DEFAULT_CALL_MODE =
  String(process.env.GEMINI_DEFAULT_CALL_MODE || "task").trim().toLowerCase() === "sync"
    ? "sync"
    : "task";

const REQUEST_ERRORS = new Set([
  "HANDOFF_TOO_LARGE", "EMPTY_HANDOFF", "DELEGATION_CONTEXT_INCOMPLETE", "SENSITIVE_CONTEXT",
  "INVALID_RESULT_CHECK", "INVALID_SCREENSHOT_PATH", "INVALID_QUOTA_REQUEST", "INVALID_QUOTA_HTML_PATH", "QUOTA_UNAVAILABLE", "INVALID_BROWSER", "INVALID_PROFILE_DIR",
  "INVALID_ASSET_DIR", "INVALID_ASSET_PREFIX", "INVALID_READ_OPTIONS",
  "CANVAS_PANEL_NOT_OPEN", "CANVAS_ARTIFACT_MISMATCH", "CANVAS_ARTIFACT_IN_PROGRESS", "CANVAS_ARTIFACT_NOT_READY",
  "CHAT_NOT_LOADED", "CHAT_NOT_FOUND",
  "NO_GENERATED_IMAGES", "NO_VALID_IMAGES_SAVED",
  "INVALID_PROJECT_ROOT", "PROJECT_CHANGED", "PROJECT_URL_CONFLICT", "RESERVED_SESSION_KEY",
  "INVALID_CONTEXT_OPTIONS", "DIFF_FAILED",
  "INVALID_ROUTING_MODE", "UI_MODE_LOCKED_BY_SESSION",
  "INVALID_THINKING_LEVEL", "INVALID_TIMEOUT", "MODEL_UNAVAILABLE", "MODEL_SELECTION_UNCONFIRMED",
  "UI_MODE_SELECTION_UNCONFIRMED", "INVALID_UI_MODE", "INVALID_CALL_MODE",
  "DEPENDENCY_FAILED", "QUEUE_FULL", "QUEUE_TIMEOUT", "TASK_RECOVERY_WRITE_FAILED", "CANCELLED",
  "UNTRUSTED_GEMINI_URL", "CONVERSATION_MISMATCH", "CONVERSATION_BUSY",
  "RESEARCH_PANEL_NOT_OPEN", "RESEARCH_TAB_AMBIGUOUS",
  "GENERATION_IN_PROGRESS", "EDITOR_NOT_FOUND", "SEND_NOT_READY", "CONSENT_REQUIRED",
  "TAB_BUSY", "NO_SAFE_TAB", "TAB_ID_UNAVAILABLE", "TAB_LOCK_FAILED", "DRAFT_PRESENT",
  "NEW_CHAT_FAILED", "BROWSER_BRAND_MISMATCH", "BROWSER_PROFILE_MISMATCH",
  "SESSION_READ_FAILED", "SESSION_WRITE_FAILED", "SESSION_BUSY", "SESSION_CHANGED", "PROMPT_INPUT_MISMATCH",
  "BROWSER_PROFILE_UNVERIFIED", "INVALID_BROWSER_ENDPOINT", "UNSUPPORTED_BROWSER",
]);

function requestError(err, fallback) {
  const code = String(err?.message ?? "").split(":")[0];
  return REQUEST_ERRORS.has(code) ? code : fallback;
}

// Browser exceptions can include prompts, URLs, paths and Playwright call logs.
// Return only fixed labels, never excerpts or the underlying stack.
function failureCause(err) {
  const text = String(err?.message ?? "");
  if (err?.name === "TimeoutError" || /timeout|timed out|ETIMEDOUT/i.test(text)) return "timeout";
  if (/connection closed|has been closed|ECONNRESET|ECONNREFUSED|disconnected/i.test(text)) return "disconnected";
  if (/execution context was destroyed|navigation|net::ERR_/i.test(text)) return "navigation";
  if (/detached|not attached/i.test(text)) return "detached";
  if (/EACCES|EPERM|access denied/i.test(text)) return "permission";
  return "unknown";
}

function stripInternalFields(state) {
  if (!state || typeof state !== "object") return state;
  const { _canary, ...rest } = state;
  return rest;
}

let startingBrowser;

async function ensureEdgeConnected(autoLaunch = true, url = GEMINI_HOME_URL, markStage = () => {}) {
  if (isEdgeConnected()) {
    const browser = await connectEdge();
    if (browser) return { browser, ver: null, cold_browser: false };
  }
  markStage("browser_probe");
  let ver = await fetchCdpVersion();
  if (!ver) {
    if (!autoLaunch) {
      return { browser: null, ver: null, cold_browser: true };
    }
    startingBrowser ??= launchDedicatedEdge(url).finally(() => { startingBrowser = null; });
    markStage("browser_launch");
    const launched = await startingBrowser;
    ver = launched.version;
  }
  markStage("browser_connect");
  const browser = await connectEdge();
  return { browser, ver, cold_browser: true };
}

const metrics = new RequestMetrics();

const tabQueue = new TaskQueue(MAX_PARALLEL_TABS);
let shuttingDown = false;

export function withSession(key, work, options = {}) {
  // Serialize even the first turn of an unbound session before reading its
  // binding. Local FIFO admission comes first, so waiters hold no disk locks.
  const guarded = async () => {
    const locks = new TabLocks(EDGE_PORT);
    await locks.reserveSession(key);
    try { return await work(); }
    finally { await locks.release(); }
  };
  return tabQueue.run(key ? guarded : work, {
    ...options,
    keys: () => {
      const keys = key ? ["session:" + key] : [];
      const target = options.target || (key && !options.fresh && getSession(key)?.conversation_url);
      if (isChat(target)) keys.push("chat:" + geminiPath(target));
      return keys;
    },
  });
}

export async function runGeminiRequest(args, run = runSessionRequest, dependencies = []) {
  const task = args.taskRef;
  const requestStarted = task?.started_ms ?? Date.now();
  let admittedAt;
  let stage = "queued", since = requestStarted, submission = "not_attempted";
  let reconnecting = false;
  const fallbackTaskType = classifyTaskType(args);
  const finish = result => {
    metrics.record({
      task_type: fallbackTaskType,
      requested_model: args.model || DEFAULT_MODEL,
      ui_mode: args.ui_mode || DEFAULT_UI_MODE,
      ...result,
    }, reconnecting);
    return result;
  };
  const markStage = next => {
    if (next === "reconnecting") reconnecting = true;
    stage = next;
    since = Date.now();
    if (next === "submitting") submission = "uncertain";
    if (next === "waiting") submission = "action_completed";
  };
  const failure = cause => {
    const now = Date.now();
    return { stage, cause, submission, elapsed_ms: now - requestStarted, stage_ms: now - since };
  };
  const options = {
    target: args.new_chat ? null : args.conversation_url,
    fresh: args.new_chat,
    task, dependencies,
    onReady: () => updateTask(task.task_id, {
      phase: "queued", message: "Dependencies completed. Waiting for a tab.",
    }),
    priority: task?.priority ?? args.priority,
    timeoutMs: (args.queue_timeout_seconds ?? 0) * 1000,
    onStart: () => {
      admittedAt = Date.now();
      markStage("preparing");
      if (task) updateTask(task.task_id, {
        status: "running",
        phase: "preparing",
        started_at: new Date(admittedAt).toISOString(),
        message: "Task running in background. Poll gemini_web_task_status with task_id until completed.",
      });
    },
  };
  try {
    const result = await withSession(args.storageKey, () =>
      run({ ...args, requestStarted, admittedAt, markStage }), options);
    // A late reply cannot pass validation, count as success or unblock children
    // after cancellation was accepted during the worker's final await.
    if (task?.cancelRequested) return finish({ ok: false, error: "CANCELLED", conversation_url: result.conversation_url });
    const check = task?.result_check ?? args.result_check;
    if (result.ok && check && !passesResultCheck(check, result)) {
      return finish({ ...result, ok: false, error: "RESULT_CHECK_FAILED",
        partial_response: result.response, failure: failure("reported_error"),
        message: "Reply retained. Inspect the original task before considering another submission." });
    }
    if (result.error === "SUBMISSION_UNCONFIRMED") submission = "uncertain";
    return finish(result.ok || result.error === "CANCELLED"
      ? result : { ...result, failure: failure("reported_error") });
  } catch (err) {
    const error = task?.cancelRequested ? "CANCELLED" : requestError(err, "TASK_EXCEPTION");
    if (error === "DEPENDENCY_FAILED") {
      return { ok: false, error, failure: failure("reported_error"), message: "Prerequisite did not succeed. No send attempted." };
    }
    const info = failure(error === "TASK_EXCEPTION" ? failureCause(err) : "reported_error");
    const advice = submission === "not_attempted"
      ? "No send attempted. Check gemini_web_doctor."
      : "Check the original chat before retrying.";
    return finish({ ok: false, error, failure: info, message: `${error} during ${stage} (${info.cause}). ${advice}` });
  }
}

async function runSessionRequest({
  requestStarted,
  admittedAt,
  markStage,
  storageKey,
  project,
  context_mode = "full",
  context_budget_chars = 48000,
  custom_template,
  prompt,
  preset,
  context_files,
  git_diff,
  attachments,
  session_key,
  conversation_url,
  new_chat = false,
  routing_mode = undefined,
  ui_mode = undefined,
  model = undefined,
  thinking_level = undefined,
  fallback_model = null,
  stall_seconds = 75,
  auto_launch = true,
  dedicated_tab = false,
  timeout_seconds = 1800,
  taskRef = null,
  handoff = null,
}) {
  if (!prompt || !String(prompt).trim()) {
    return {
      ok: false,
      error: "EMPTY_PROMPT",
      message: "prompt must be a non-empty string.",
    };
  }

  if (shuttingDown || taskRef?.cancelRequested) return { ok: false, error: "CANCELLED" };
  if (conversation_url) requireGemini(conversation_url);
  await checkProject(project, session_key);
  const diffPacked = await packGitDiff(git_diff, project?.root);
  if (shuttingDown || taskRef?.cancelRequested) return { ok: false, error: "CANCELLED" };
  if (diffPacked.summary?.error) {
    return { ok: false, error: "DIFF_FAILED", message: diffPacked.summary.error };
  }
  const attCheck = validateAttachments(attachments || [], project?.root);
  if (attCheck.rejected.length > 0 && attCheck.valid.length === 0) {
    return {
      ok: false,
      error: "ATTACHMENTS_REJECTED",
      rejected_attachments: attCheck.rejected,
      message: "All requested attachments were rejected by path/security checks.",
    };
  }

  if (ui_mode !== undefined && !["task", "chat"].includes(ui_mode)) {
    return { ok: false, error: "INVALID_UI_MODE", message: "ui_mode must be 'task' or 'chat'." };
  }
  const effectiveRoutingMode = routing_mode ?? DEFAULT_ROUTING_MODE;
  if (!["manual", "auto"].includes(effectiveRoutingMode)) {
    return { ok: false, error: "INVALID_ROUTING_MODE", message: "routing_mode must be 'manual' or 'auto'." };
  }

  let resolvedUrl = new_chat ? null : conversation_url || null;
  const bound = storageKey ? getSession(storageKey) : null;
  if (session_key && !new_chat) {
    if (bound && !resolvedUrl && !isChat(bound.conversation_url)) {
      return { ok: false, error: "SESSION_NOT_FOUND" };
    }
    resolvedUrl ||= bound?.conversation_url;
  }

  if (resolvedUrl) requireGemini(resolvedUrl);
  const fresh = new_chat || (!resolvedUrl && Boolean(session_key || dedicated_tab));
  const route = chooseRoute({
    routingMode: effectiveRoutingMode,
    requestedModel: model,
    requestedUiMode: ui_mode,
    requestedThinking: thinking_level,
    boundSession: !new_chat ? bound : null,
    fresh,
    prompt,
    preset,
    context_files,
    git_diff,
    attachments,
    custom_template,
    defaultModel: DEFAULT_MODEL,
    defaultUiMode: DEFAULT_UI_MODE,
    defaultThinking: DEFAULT_THINKING,
  });
  const effectiveUiMode = route.ui_mode;
  const effectiveModel = route.model;
  const effectiveThinking = route.requested_thinking;
  const selectedThinking = route.thinking_level;

  if (taskRef) updateTask(taskRef.task_id, {
    phase: "connecting", requested_model: effectiveModel,
    requested_thinking: effectiveThinking, conversation_url: resolvedUrl || null,
  });
  const browserStarted = Date.now();
  const { browser, cold_browser } = await ensureEdgeConnected(
    auto_launch,
    resolvedUrl || GEMINI_HOME_URL,
    markStage
  );
  if (!browser) {
    return {
      ok: false,
      error: "EDGE_NOT_RUNNING",
      cold_start: true,
      task_type: route.task_type,
      ui_mode: effectiveUiMode,
      requested_model: effectiveModel,
      message:
        "Dedicated Gemini Edge is not running. Call gemini_web_launch first.",
    };
  }

  let lease, confirmedUrl;
  try {
    if (shuttingDown || taskRef?.cancelRequested) return { ok: false, error: "CANCELLED" };
    markStage("tab_acquisition");
    lease = await acquireGeminiTab(browser, {
      targetUrl: !new_chat && resolvedUrl ? resolvedUrl : undefined,
      dedicatedTab: dedicated_tab || fresh,
    });
    const { page } = lease;
    const coldStart = Boolean(cold_browser || lease.navigated);

    if (coldStart) {
      markStage("editor_ready");
      await waitForEditorReady(page, 6000);
    }

    markStage("page_inspection");
    let state = await inspectPageState(page);
    if (state.state === "loading_or_unrecognized") {
      markStage("editor_ready");
      await waitForEditorReady(page, 6000);
      markStage("page_inspection");
      state = await inspectPageState(page);
    }

    if (!state.ready) {
      return {
        ok: false,
        error: state.state.toUpperCase(),
        cold_start: coldStart,
        task_type: route.task_type,
        ui_mode: effectiveUiMode,
        requested_model: effectiveModel,
        ...stripInternalFields(state),
      };
    }

    requireGemini(page.url(), resolvedUrl);
    if (fresh && isChat(page.url())) return { ok: false, error: "NEW_CHAT_FAILED" };
    if (state.is_generating) {
      return {
        ok: false,
        error: "GENERATION_IN_PROGRESS",
        conversation_url: page.url(),
        message:
          "This Gemini tab is currently generating. Use dedicated_tab=true for parallel execution or wait/read via gemini_web_read_last.",
      };
    }

    let composed;
    const result = await executePromptOnPage({
      page,
      reserveChat: lease.reserveChat,
      requestStarted, admittedAt, browserStarted,
      onStage: markStage,
      preparePrompt: async before => {
        await checkProject(project, session_key);
        const previous = context_mode === "incremental" && !fresh && bound
          ? previousContext(storageKey, resolvedUrl, before) : undefined;
        composed = buildComposedPrompt({
          prompt, preset, diffPacked, previous,
          contextFiles: context_files,
          projectRoot: project?.root,
          customTemplate: custom_template,
          contextMode: context_mode,
          budget: context_budget_chars,
        });
        return composed.finalPrompt;
      },
      attachments: attCheck.valid,
      uiMode: effectiveUiMode,
      model: effectiveModel,
      thinkingLevel: selectedThinking,
      fallbackModel: fallback_model,
      stallSeconds: stall_seconds,
      timeoutSeconds: timeout_seconds,
      isCancelled: () => shuttingDown || Boolean(taskRef?.cancelRequested),
      onProgress: (progress) => {
        if (!taskRef && handoff && progress.timeout_reached && progress.is_generating) {
          taskRef = handoff(progress, requestStarted, admittedAt);
        }
        if (taskRef) updateTask(taskRef.task_id, progress);
      },
      onPhase: (phase) => {
        markStage(phase);
        if (taskRef) updateTask(taskRef.task_id, { phase });
      },
    });

    if (taskRef?.cancelRequested) return { ok: false, error: "CANCELLED" };
    result.cold_start = coldStart;
    result.task_type = route.task_type;
    result.routing_mode = route.routing_mode;
    if (result.ok) confirmedUrl = result.conversation_url;
    if (!composed) return result;
    if (result.ok) markStage("finalizing");
    if ((result.ok || (result.error === "TIMEOUT" && isChat(result.conversation_url))) && session_key) {
      if (!isChat(result.conversation_url)) {
        return { ok: false, error: "SESSION_NOT_BOUND", message: "No stable Gemini chat URL after send." };
      }
      try {
        const autoRoutedModel = effectiveRoutingMode === "auto" && !model;
        const autoRoutedThinking =
          (effectiveRoutingMode === "auto" && (!thinking_level || thinking_level === "auto")) ||
          effectiveThinking === "auto";
        await upsertSession(storageKey, {
          conversation_url: result.conversation_url,
          ui_mode: result.ui_mode || effectiveUiMode || DEFAULT_UI_MODE,
          model: autoRoutedModel
            ? (!new_chat && bound?.model) || DEFAULT_MODEL
            : normalizeModelAlias(result.active_model) || effectiveModel || DEFAULT_MODEL,
          // A one-off auto choice must not become a fixed preference for later turns.
          thinking_level: autoRoutedThinking
            ? (!new_chat && bound?.thinking_level !== "task" && bound?.thinking_level) || DEFAULT_THINKING
            : effectiveThinking,
          last_prompt_preview: redactSecrets(prompt).text.slice(0, 120),
          ...(project ? {
            project_scope: project.scope,
            session_alias: redactSecrets(session_key || "default").text.slice(0, 80),
          } : {}),
        }, { expectedUrl: bound?.conversation_url ?? null, increment: true });
      } catch (err) {
        // The message has already been sent. Keep the answer and URL for recovery.
        result.session_warning = requestError(err, "SESSION_WRITE_FAILED");
      }
    }

    rememberContext(storageKey, result, composed);
    if (result.ok && preset === "review_structured") {
      const review = parseReview(result.response, composed.locations);
      if (review) {
        result.review = review;
        if (review.findings.some(f => !f.location_verified)) result.review_warning = "UNVERIFIED_REVIEW_LOCATION";
      } else result.review_warning = "INVALID_REVIEW_FORMAT";
    }
    if (result.ok && preset === "patch_structured") {
      const patch = verifyStructuredPatch(result.response, composed.snapshots);
      if (patch) {
        result.patch = patch;
        if (patch.warning) result.patch_warning = patch.warning;
      } else result.patch_warning = "INVALID_PATCH_FORMAT";
    }
    return {
      ...result,
      requested_thinking: effectiveThinking,
      ...(effectiveThinking === "auto" ? { selected_thinking: selectedThinking } : {}),
      ...(route.routing_mode === "auto"
        ? {
            selected_route: {
              ui_mode: effectiveUiMode,
              model: effectiveModel,
              thinking_level: selectedThinking,
              reason: route.route_reason,
              ...(route.constrained_by ? { constrained_by: route.constrained_by } : {}),
            },
          }
        : {}),
      session_key: session_key || null,
      preset: preset || null,
      context_packing:
        context_mode !== "full" || composed.includedFiles.length > 0 ||
        composed.skippedFiles.length > 0 ||
        composed.gitDiffSummary ||
        composed.totalRedactions > 0
          ? {
              mode: context_mode,
              budget_chars: context_budget_chars,
              context_chars: composed.contextChars,
              reused_files: composed.reusedFiles,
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
    if (lease) await lease.release(confirmedUrl);
  }
}

function taskMetrics() {
  const { running_count, queued_count, recovery_warning } = queueSummary();
  return {
    running_tasks: running_count, queued_tasks: queued_count,
    queue: tabQueue.stats, recovery_warning,
  };
}

export async function handleQuota({ refresh = false } = {}) {
  const resolved = resolveBrowserAndProfile();
  const snap = metrics.snapshot();
  const metricsSummary = {
    requests: snap.requests,
    completed: snap.completed,
    failed: snap.failed,
    success_rate: snap.success_rate,
    rate_limited_requests: snap.rates?.rate_limited_requests ?? 0,
    rate_limited_rate: snap.rates?.rate_limited_rate ?? 0,
    by_model: snap.models,
    research_completed: snap.research?.completed_reports ?? 0,
  };
  let browser;
  try {
    ({ browser } = await ensureEdgeConnected(false));
  } catch (err) {
    // Distinguish a live but unverified endpoint from an offline account.
    const ver = await fetchCdpVersion();
    return { ok: false, error: requestError(err, "QUOTA_UNAVAILABLE"),
      browser_running: Boolean(ver?._isSupportedBrowser), ready: false, logged_in: null,
      state: "connection_failed", quota: null, cached: false, ...taskMetrics(), metrics_summary: metricsSummary };
  }
  if (!browser) {
    return {
      ok: true,
      browser_running: false,
      ready: false,
      logged_in: null,
      state: "browser_not_running",
      browser_brand: resolved.brand,
      cdp_endpoint: CDP_BASE,
      quota: null,
      cached: false,
      ...taskMetrics(),
      metrics_summary: metricsSummary,
    };
  }
  const res = await readGeminiQuotaFromBrowser(browser, {
    port: EDGE_PORT,
    maxSlots: MAX_PARALLEL_TABS,
    refresh: Boolean(refresh),
  });
  return {
    ok: true,
    browser_running: true,
    ready: res.ok === true,
    logged_in: res.logged_in ?? null,
    state: res.state,
    error: res.error || null,
    browser_brand: resolved.brand,
    cdp_endpoint: CDP_BASE,
    quota: res.quota || null,
    cached: Boolean(res.cached),
    fetched_at: res.fetched_at || null,
    ...taskMetrics(),
    metrics_summary: metricsSummary,
  };
}

export async function handleStatus({ screenshot_path } = {}) {
  let resolvedShot = null;
  if (screenshot_path !== undefined) {
    try {
      resolvedShot = validateSafeScreenshotPath(screenshot_path);
    } catch (err) {
      return {
        ok: false,
        error: requestError(err, "INVALID_SCREENSHOT_PATH"),
        message: "screenshot_path must be a plain .png file path outside protected directories and symlinks.",
      };
    }
  }
  const ver = await fetchCdpVersion();
  const browsers = findAllBrowsers();
  const resolved = resolveBrowserAndProfile();
  const sessions = listSessions();

  const notRunningStatus = () => ({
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
      routing_mode: DEFAULT_ROUTING_MODE,
      ui_mode: DEFAULT_UI_MODE,
      model: DEFAULT_MODEL,
      thinking_level: DEFAULT_THINKING,
      max_parallel_tabs: MAX_PARALLEL_TABS,
    },
    saved_sessions: Object.keys(sessions).length,
    ...taskMetrics(),
    next_step:
      "Call gemini_web_launch (or run scripts/launch-gemini-browser.ps1) to start the dedicated Chrome or Edge window.",
  });

  if (!ver) {
    return notRunningStatus();
  }

  if (!ver._isSupportedBrowser) {
    return {
      ok: false,
      error: "UNSUPPORTED_BROWSER",
      edge_running: false,
      browser_running: true,
      ready: false,
      browser_brand: ver._browserBrand,
      browser_version: ver.Browser,
      available_browsers: browsers,
      cdp_endpoint: CDP_BASE,
      profile_dir: resolved.profileDir,
      saved_sessions: Object.keys(sessions).length,
      ...taskMetrics(),
      message: `Port ${EDGE_PORT} is occupied by unsupported process "${ver.Browser}".`,
    };
  }

  let browser;
  try {
    browser = await connectEdge();
  } catch (err) {
    return {
      ok: false,
      error: requestError(err, "BROWSER_PROFILE_UNVERIFIED"),
      edge_running: true,
      browser_running: true,
      profile_verified: false,
      ready: false,
      browser_brand: ver._browserBrand,
      browser_version: ver.Browser,
      available_browsers: browsers,
      cdp_endpoint: CDP_BASE,
      profile_dir: resolved.profileDir,
      saved_sessions: Object.keys(sessions).length,
      ...taskMetrics(),
      message: "Could not verify dedicated browser profile ownership. Run gemini_web_doctor.",
    };
  }
  if (!browser || browser.isConnected?.() === false) {
    return notRunningStatus();
  }
  const getPages = () => browser.contexts()[0]?.pages().filter((p) => !p.isClosed()) || [];
  const selected = await waitForStatusPage(getPages);
  const geminiPages = getPages().filter((p) => Boolean(geminiPath(p.url())));
  if (!selected) {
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
      ...taskMetrics(),
      state: "no_gemini_tab",
    };
  }

  const { page: geminiPage, state: pageState } = selected;
  let savedScreenshot = null;
  if (resolvedShot && !selected.redirect && geminiPath(geminiPage.url())) {
    validateSafeScreenshotPath(resolvedShot);
    fs.mkdirSync(path.dirname(resolvedShot), { recursive: true });
    validateSafeScreenshotPath(resolvedShot);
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
      routing_mode: DEFAULT_ROUTING_MODE,
      ui_mode: DEFAULT_UI_MODE,
      model: DEFAULT_MODEL,
      thinking_level: DEFAULT_THINKING,
      max_parallel_tabs: MAX_PARALLEL_TABS,
    },
    open_gemini_tabs: geminiPages.length,
    saved_sessions: Object.keys(sessions).length,
    ...taskMetrics(),
    screenshot_saved: savedScreenshot,
    ...stripInternalFields(pageState),
  };
}

async function handleLaunch({ url, browser: requestedBrowser } = {}) {
  if (requestedBrowser !== undefined && !["auto", "edge", "chrome"].includes(requestedBrowser)) {
    return {
      ok: false,
      error: "INVALID_BROWSER",
      message: "browser must be 'auto', 'edge', or 'chrome'.",
    };
  }
  if (url) requireGemini(url);
  const launchInfo = await launchDedicatedEdge(
    url || GEMINI_HOME_URL,
    requestedBrowser || BROWSER_PREFERENCE
  );
  const browser = await connectEdge();
  let lease;
  try {
    lease = await acquireGeminiTab(browser, { targetUrl: url || undefined });
    await waitForEditorReady(lease.page, 8000);
    await waitForComposerControls(lease.page, 10000);
    const pageState = await inspectPageState(lease.page);
    return {
      ok: true,
      launched_new_process: launchInfo.launched,
      already_running: launchInfo.already_running,
      ...(launchInfo.launched && process.platform === "win32" && typeof launchInfo.breakaway_requested === "boolean"
        ? {
            breakaway_requested: launchInfo.breakaway_requested,
            ...(launchInfo.breakaway_requested === false && launchInfo.in_any_job === true
              ? {
                  lifecycle_note:
                    "Host job object disallowed breakaway; this browser may exit if the MCP host restarts. Run scripts/launch-gemini-browser.ps1 externally to keep it alive across reloads.",
                }
              : {}),
          }
        : {}),
      browser_brand: launchInfo.browser_brand,
      browser_version: launchInfo.version?.Browser,
      cdp_endpoint: CDP_BASE,
      profile_dir: launchInfo.profile_dir || PROFILE_DIR,
      defaults: {
        routing_mode: DEFAULT_ROUTING_MODE,
        ui_mode: DEFAULT_UI_MODE,
        model: DEFAULT_MODEL,
        thinking_level: DEFAULT_THINKING,
      },
      ...stripInternalFields(pageState),
    };
  } finally {
    if (lease) await lease.release();
  }
}

async function prepareRequest(args) {
  if (args.routing_mode !== undefined && !["manual", "auto"].includes(args.routing_mode)) {
    throw new Error("INVALID_ROUTING_MODE");
  }
  if (args.thinking_level !== undefined && !["low", "medium", "high", "auto"].includes(args.thinking_level)) {
    throw new Error("INVALID_THINKING_LEVEL");
  }
  if (args.result_check !== undefined &&
      (!["json_object", "verified_review", "verified_patch"].includes(args.result_check) ||
        (args.result_check === "verified_review" && args.preset !== "review_structured") ||
        (args.result_check === "verified_patch" && args.preset !== "patch_structured"))) {
    throw new Error("INVALID_RESULT_CHECK");
  }
  const scoped = await scopeRequest(args);
  if (!["full", "smart", "incremental"].includes(args.context_mode ?? "full") ||
      (args.context_mode === "incremental" && (!scoped.storageKey || args.conversation_url)) ||
      (args.context_budget_chars !== undefined && (!Number.isInteger(args.context_budget_chars) ||
        args.context_budget_chars < 1000 || args.context_budget_chars > 48000)) ||
      (args.custom_template !== undefined && (typeof args.custom_template !== "string" ||
        !args.custom_template.trim() || args.custom_template.length > 4000)) ||
      (args.context_files !== undefined && (!Array.isArray(args.context_files) ||
        !args.context_files.every(file => typeof file === "string")))) {
    throw new Error("INVALID_CONTEXT_OPTIONS");
  }
  return scoped;
}

function createQueuedTask(args, batch) {
  const bound = args.storageKey && !args.new_chat ? getSession(args.storageKey) : null;
  return createTask({
    priority: args.priority,
    track: true,
    prompt: redactSecrets(args.prompt).text,
    session_key: args.session_key,
    preset: args.preset,
    result_check: args.result_check,
    model: args.model || bound?.model || DEFAULT_MODEL,
    thinking_level: args.thinking_level || bound?.thinking_level || DEFAULT_THINKING,
    conversation_url: args.new_chat ? null : args.conversation_url || bound?.conversation_url || null,
    message: batch?.depends_on.length ? "Waiting for prerequisite tasks."
      : "Task queued. Poll gemini_web_task_status with task_id until completed.",
  }, batch);
}

async function batchStatus(tasks, seconds, onProgress) {
  if (!tasks.length) return { ok: false, error: "BATCH_NOT_FOUND" };
  const wait = Math.min(Math.max(Number(seconds) || 0, 0), 25);
  await Promise.all(tasks.map(t => waitForTask(t, wait, onProgress)));
  return summarizeBatch(tasks);
}

async function prepareBatch(args) {
  try {
    const invalid = validateBatch(args);
    if (invalid) return invalid;
    const prepared = await Promise.all(args.tasks.map(async ({ id, depends_on = [], result_check, ...item }) => ({
      meta: { item_id: id, depends_on, result_check },
      request: await prepareRequest(item),
    })));
    return { prepared };
  } catch (err) {
    return { ok: false, error: requestError(err, "INVALID_BATCH") };
  }
}

export async function handleBatchStart(args = {}, run = runSessionRequest, onProgress = null) {
  const result = await prepareBatch(args);
  if (!result.prepared) return result;
  return dispatchPrepared(result.prepared, args.wait_seconds, run, undefined, onProgress);
}

export async function handleDelegate(args = {}, run = runSessionRequest, onProgress = null) {
  const preview = planDelegation(args);
  if (!preview.ok || args.plan_only || !preview.plan.calls) return preview;
  const { plan } = preview;
  let snapshot;
  try {
    snapshot = await delegationSnapshot(args);
  } catch (err) {
    return { ...preview, ok: false, error: requestError(err, "DELEGATION_CONTEXT_INCOMPLETE") };
  }
  const prepared = plan.stages.map(({ id, depends_on }, i) => ({
    meta: {
      item_id: id, depends_on, policy: plan.policy, strategy: plan.strategy,
      review: plan.reason === "independent_review" || plan.policy === "review-only",
      result_check: i === plan.calls - 1 ? args.result_check : undefined,
    },
    request: {
      prompt: args.prompt, project: snapshot.project, new_chat: true,
      ui_mode: "task", routing_mode: "manual", model: args.model,
      auto_launch: args.auto_launch, stall_seconds: args.stall_seconds,
      timeout_seconds: args.timeout_seconds, priority: args.priority,
      queue_timeout_seconds: args.queue_timeout_seconds,
    },
  }));
  const result = await dispatchPrepared(prepared, args.wait_seconds, run, snapshot, onProgress);
  return { ...result, plan, dispatched: Boolean(result.final_task_id) };
}

async function dispatchPrepared(prepared, waitSeconds, run, snapshot, onProgress = null) {
  const tasks = [];
  const batchId = prepared[0].meta.batch_id ?? (prepared.length > 1 ? "gwb_" + randomUUID() : null);
  try {
    // No await between capacity check, creating every marker and dispatching
    // to the shared queue. Roll back a partial reservation before any send.
    const { waiting, max_waiting } = tabQueue.stats;
    if (waiting + prepared.length > max_waiting) return { ok: false, error: "QUEUE_FULL" };
    for (const { request, meta } of prepared) {
      const group = batchId && !meta.batch_id ? { batch_id: batchId, batch_index: tasks.length + 1, batch_size: prepared.length } : {};
      tasks.push(createQueuedTask(request, { ...meta, ...group }));
    }
  } catch (err) {
    for (const task of tasks) discardReservation(task);
    return { ok: false, error: requestError(err, "INVALID_BATCH") };
  }

  const byId = new Map(tasks.map(t => [t.item_id, t]));
  for (const [index, task] of tasks.entries()) {
    const dependencies = task.depends_on.map(id => byId.get(id));
    const request = { ...prepared[index].request, dedicated_tab: true, taskRef: task };
    // Build the handoff only after admission and successful parent checks.
    // Ordinary batches cannot enable or inject a workflow snapshot.
    const worker = snapshot
      ? async args => {
          const res = await run({ ...args, prompt: stagePrompt(task, snapshot, dependencies) });
          if (res.ok && task.result_check === "verified_review") {
            const review = parseReview(res.response, snapshot.locations);
            if (review) {
              res.review = review;
              if (review.findings.some(f => !f.location_verified)) {
                res.review_warning = "UNVERIFIED_REVIEW_LOCATION";
              }
            } else {
              res.review_warning = "INVALID_REVIEW_FORMAT";
            }
          }
          if (res.ok && task.result_check === "verified_patch") {
            const patch = verifyStructuredPatch(res.response, snapshot.snapshots);
            if (patch) {
              res.patch = patch;
              if (patch.warning) res.patch_warning = patch.warning;
            } else {
              res.patch_warning = "INVALID_PATCH_FORMAT";
            }
          }
          return res;
        }
      : run;
    trackResult(task, runGeminiRequest(request, worker, dependencies));
  }
  if (batchId) return batchStatus(tasks, waitSeconds, onProgress);
  const [task] = tasks;
  await waitForTask(task, waitSeconds, onProgress);
  return {
    ok: !["failed", "login_required"].includes(task.status), status: task.status,
    task_id: task.task_id, final_task_id: task.task_id, error: task.error,
    ...(task.status === "completed" ? {
      response: task.response,
      response_chars: task.response_chars,
      conversation_url: task.conversation_url,
      ...(task.details?.review ? { review: task.details.review } : {}),
      ...(task.details?.patch ? { patch: task.details.patch } : {}),
    } : {}),
  };
}

function validQueueOptions({ priority = "normal", queue_timeout_seconds = 0 }) {
  return ["low", "normal", "high"].includes(priority) &&
    Number.isInteger(queue_timeout_seconds) && queue_timeout_seconds >= 0 && queue_timeout_seconds <= 3600;
}

export async function handleTaskStart(args = {}, onProgress = null) {
  if (!args.prompt || !String(args.prompt).trim()) {
    return {
      ok: false,
      error: "EMPTY_PROMPT",
      message: "prompt must be a non-empty string.",
    };
  }
  if (args.conversation_url) requireGemini(args.conversation_url);
  if (
    args.timeout_seconds !== undefined &&
    (!Number.isSafeInteger(Number(args.timeout_seconds)) || Number(args.timeout_seconds) < 0)
  ) {
    return { ok: false, error: "INVALID_TIMEOUT" };
  }
  if (args.ui_mode !== undefined && !["task", "chat"].includes(args.ui_mode)) {
    return { ok: false, error: "INVALID_UI_MODE", message: "ui_mode must be 'task' or 'chat'." };
  }
  if (args.routing_mode !== undefined && !["manual", "auto"].includes(args.routing_mode)) {
    return { ok: false, error: "INVALID_ROUTING_MODE", message: "routing_mode must be 'manual' or 'auto'." };
  }
  if (tabQueue.full) return { ok: false, error: "QUEUE_FULL" };
  if (!validQueueOptions(args)) {
    return { ok: false, error: "INVALID_QUEUE_OPTIONS" };
  }
  const waitSec = Math.min(Math.max(Number(args.wait_seconds ?? 5), 0), 25);
  args = await prepareRequest(args);
  const task = createQueuedTask(args);

  trackResult(task, runGeminiRequest({
    ...args,
    dedicated_tab: args.dedicated_tab ?? true,
    taskRef: task,
  }));
  await waitForTask(task, waitSec, onProgress);
  if (task.status === "running" && !task.message) {
    updateTask(task.task_id, {
      message: "Task running in background. Poll gemini_web_task_status with task_id until completed.",
    });
  }
  return {
    ok: task.status !== "failed" && task.status !== "login_required",
    ...serializeTask(task, { includeResponse: task.status === "completed" }),
  };
}

function trackResult(task, work) {
  task.donePromise = work
    .then((res) => {
      // Keep file paths in memory, out of task lists and recovery markers.
      const details = {
        failure: res.failure,
        completion_method: res.completion_method,
        cold_start: res.cold_start,
        task_type: res.task_type,
        routing_mode: res.routing_mode,
        selected_route: res.selected_route,
        selected_thinking: res.selected_thinking,
        requested_thinking: res.requested_thinking ?? task.requested_thinking,
        review: res.review,
        review_warning: res.review_warning,
        patch: res.patch,
        patch_warning: res.patch_warning,
        stream_diagnostics: res.stream_diagnostics,
        context_packing: res.context_packing,
        attachments_summary: res.attachments_summary,
        rejected_attachments: res.rejected_attachments,
        session_warning: res.session_warning,
        fallback_reason: res.fallback_reason,
        original_model: res.original_model,
        duration_ms: res.duration_ms,
        response_count: res.response_count,
      };
      if (task.cancelRequested || res.error === "CANCELLED") {
        updateTask(task.task_id, {
          status: "cancelled",
          error: "CANCELLED",
          conversation_url: res.conversation_url || task.conversation_url,
          message: "Task cancelled.",
        });
      } else if (res.error === "DEPENDENCY_FAILED") {
        updateTask(task.task_id, { status: "skipped", details, error: res.error, message: res.message });
      } else if (res.ok) {
        updateTask(task.task_id, {
          status: "completed",
          details,
          timing: res.timing,
          input_method: res.input_method,
          ui_mode: res.ui_mode,
          thinking_level: res.thinking_level,
          conversation_url: res.conversation_url,
          effective_model: res.active_model || task.requested_model,
          fallback_used: Boolean(res.fallback_used),
          response: res.response || "",
          response_chars: res.response_chars || 0,
          message: res.session_warning || res.fallback_reason || "Completed",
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
          wait_reason: res.wait_reason ?? task.wait_reason,
          details,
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
        status: task.cancelRequested ? "cancelled" : "failed",
        error: task.cancelRequested ? "CANCELLED" : requestError(err, "TASK_EXCEPTION"),
        message: "Could not finalize task. Check the original chat before retrying.",
      });
    })
    .finally(() => { if (task.batch_id) tabQueue.settled(task); });
}

// Defaults to non-blocking task mode unless mode="sync" (or a custom test runner) is supplied.
// In sync mode, a soft deadline hands off the original worker with its existing lease without resending.
export function handleAsk(args = {}, run = runGeminiRequest, onProgress = null) {
  const effectiveMode = args.mode ?? DEFAULT_CALL_MODE;
  if (effectiveMode !== "task" && effectiveMode !== "sync") {
    return Promise.resolve({
      ok: false,
      error: "INVALID_CALL_MODE",
      message: "mode must be 'task' or 'sync'.",
    });
  }
  if (run === runGeminiRequest && effectiveMode === "task") {
    return handleTaskStart(args, onProgress);
  }
  if (!validQueueOptions(args)) {
    return Promise.resolve({ ok: false, error: "INVALID_QUEUE_OPTIONS" });
  }
  let resolveHandoff;
  const pending = new Promise((resolve) => { resolveHandoff = resolve; });
  const handoff = (progress, requestStarted, admittedAt) => {
    const meta = { ...args, prompt: redactSecrets(args.prompt).text };
    let task;
    try {
      task = createTask({ ...meta, track: true });
    } catch (err) {
      // Submission already succeeded. Keep polling even if the marker cannot be written.
      if (err.message !== "TASK_RECOVERY_WRITE_FAILED") throw err;
      task = createTask({ ...meta, track: false });
      task.recovery_warning = err.message;
    }
    const started = requestStarted ?? Date.now() - progress.waiting_ms;
    updateTask(task.task_id, {
      ...progress, status: "running", phase: "waiting",
      created_at: new Date(started).toISOString(), started_at: new Date(admittedAt ?? started).toISOString(),
      started_ms: started,
      message: "Still generating. Poll gemini_web_task_status with this task_id.",
    });
    trackResult(task, work);
    resolveHandoff({ ok: true, ...serializeTask(task, { includeResponse: false }) });
    return task;
  };
  const work = prepareRequest(args).then(prepared => run({ ...prepared, taskRef: null, handoff }));
  return Promise.race([work, pending]);
}

async function waitForTask(task, seconds, onProgress = null) {
  if (onProgress && task) onProgress(task, { force: true });
  if (!task.donePromise || task.finished_ms != null || !seconds) return;
  const unsub = onProgress ? subscribeTaskProgress(task.task_id, t => onProgress(t)) : null;
  let timer;
  try {
    await Promise.race([task.donePromise, new Promise((resolve) => {
      timer = setTimeout(resolve, seconds * 1000);
    })]);
  } finally {
    clearTimeout(timer);
    unsub?.();
    if (onProgress && task) onProgress(task, { force: true });
  }
}

export async function handleTaskStatus({ task_id, batch_id, wait_seconds = 0 } = {}, onProgress = null) {
  if (batch_id !== undefined) {
    if (task_id !== undefined) return { ok: false, error: "AMBIGUOUS_TASK_ID" };
    return batchStatus(getBatch(batch_id), wait_seconds, onProgress);
  }
  if (!task_id) {
    return {
      ok: true,
      ...queueSummary(),
      queue: tabQueue.stats,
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
  await waitForTask(task, waitSec, onProgress);

  return {
    ok: !["failed", "login_required", "interrupted", "skipped"].includes(task.status),
    ...serializeTask(task, { includeResponse: true }),
  };
}

export async function handleTaskCancel({ task_id, batch_id }) {
  if (batch_id !== undefined) {
    if (task_id !== undefined) return { ok: false, error: "AMBIGUOUS_TASK_ID" };
    const tasks = getBatch(batch_id);
    // Mark the whole set first. Removing a waiter may drain the queue immediately.
    const pending = tasks.filter(t => t.finished_ms == null);
    for (const task of pending) task.cancelRequested = true;
    await Promise.all(pending.map(t => handleTaskCancel({ task_id: t.task_id })));
    return batchStatus(tasks, 0);
  }
  const task = getTask(task_id);
  if (!task) {
    return {
      ok: false,
      error: "TASK_NOT_FOUND",
      message: `No local task found with id ${task_id}`,
    };
  }
  if (task.status === "running" || task.status === "queued") {
    task.cancelRequested = true;
    // Only the worker holding the lease may stop its page.
    updateTask(task_id, { message: "Cancellation requested." });
    tabQueue.cancel(task);
    await waitForTask(task, 1);
  }
  return {
    ok: true,
    ...serializeTask(task, { includeResponse: false }),
  };
}

export async function handleListChats({ keyword = "", limit = 20, project_root, _project } = {}) {
  let project = _project ?? null;
  if (!project && project_root !== undefined) {
    try {
      project = await projectSession(project_root);
    } catch (err) {
      return { ok: false, error: requestError(err, "INVALID_PROJECT_ROOT") };
    }
  }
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
    const scopedSessions = listScopedSessions(project);
    return {
      ok: true,
      count: chats.length,
      chats,
      saved_session_keys: scopedSessions.sessions,
      project_scoped_sessions: scopedSessions.project_scoped_count,
    };
  } finally {
    if (lease) await lease.release();
  }
}

export async function handleReadChat({
  conversation_url,
  session_key,
  max_turns = 1,
  research_report = false,
  canvas_artifact = false,
} = {}) {
  if (research_report === true && canvas_artifact === true) {
    return { ok: false, error: "INVALID_READ_OPTIONS", message: "Choose either research_report or canvas_artifact, not both." };
  }
  const targetUrl = conversation_url || (session_key && getSession(session_key)?.conversation_url);
  if (session_key && !conversation_url && !isChat(targetUrl)) {
    return { ok: false, error: "SESSION_NOT_FOUND" };
  }
  if (targetUrl) requireGemini(targetUrl);
  if (research_report === true && !isChat(targetUrl)) {
    return { ok: false, error: "RESEARCH_CONVERSATION_REQUIRED" };
  }
  if (canvas_artifact === true && !isChat(targetUrl)) {
    return { ok: false, error: "CANVAS_PANEL_NOT_OPEN", message: "Provide a conversation_url or bound session_key for canvas_artifact." };
  }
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
    lease = await acquireGeminiTab(browser, {
      targetUrl: targetUrl || undefined,
      existingOnly: research_report === true || canvas_artifact === true,
      readOnly: true,
    });
    if (research_report === true) return await readResearchReport(lease.page, targetUrl);
    if (canvas_artifact === true) return await readCanvasArtifact(lease.page, targetUrl);
    let hydration = null;
    if (isChat(targetUrl)) {
      hydration = await waitForChatHydrated(lease.page, targetUrl, {
        timeoutMs: lease.navigated ? 12000 : 3500,
      });
    } else if (targetUrl) {
      await waitForEditorReady(lease.page, 6000);
    }
    const state = await inspectPageState(lease.page);
    if (!state.ready) {
      if (hydration?.status === "not_found" && state.state === "loading_or_unrecognized") {
        return {
          ok: false,
          error: "CHAT_NOT_FOUND",
          conversation_url: lease.page.url(),
          message: "Conversation could not be loaded or does not exist in this account.",
        };
      }
      return {
        ok: false,
        error: state.state.toUpperCase(),
        ...stripInternalFields(state),
      };
    }
    requireGemini(lease.page.url(), targetUrl);
    if (hydration?.status === "not_found") {
      return {
        ok: false,
        error: "CHAT_NOT_FOUND",
        conversation_url: lease.page.url(),
        message: "Conversation could not be loaded or does not exist in this account.",
      };
    }
    if (hydration?.status === "timeout_empty") {
      return {
        ok: false,
        error: "CHAT_NOT_LOADED",
        conversation_url: lease.page.url(),
        active_model: state.active_model,
        response_count: 0,
        is_generating: false,
        message: "Conversation turns did not finish loading in time. Retry gemini_web_read_chat without resending.",
      };
    }
    const clampedTurns = Math.min(Math.max(Number(max_turns) || 1, 1), 20);
    const data = await extractTurns(lease.page, { maxTurns: clampedTurns });
    requireGemini(lease.page.url(), targetUrl);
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
    if (lease) await lease.release();
  }
}

async function handleSaveAssets({
  conversation_url,
  session_key,
  output_dir,
  max_images = 4,
  prefix = "gemini-image",
} = {}) {
  validateSafeAssetDir(output_dir);
  validateSafePrefix(prefix);
  const targetUrl = conversation_url || (session_key && getSession(session_key)?.conversation_url);
  if (session_key && !conversation_url && !isChat(targetUrl)) {
    return { ok: false, error: "SESSION_NOT_FOUND" };
  }
  if (targetUrl) requireGemini(targetUrl);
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
    lease = await acquireGeminiTab(browser, { targetUrl: targetUrl || undefined, readOnly: true });
    if (isChat(targetUrl)) {
      const hydration = await waitForChatHydrated(lease.page, targetUrl, {
        timeoutMs: lease.navigated ? 12000 : 3500,
        requireImages: true,
      });
      if (hydration.status === "auth_gate") {
        const state = await inspectPageState(lease.page);
        return {
          ok: false,
          error: state.ready ? "LOGIN_REQUIRED" : state.state.toUpperCase(),
          ...stripInternalFields(state),
        };
      }
      if (hydration.status === "not_found") {
        return {
          ok: false,
          error: "CHAT_NOT_FOUND",
          conversation_url: lease.page.url(),
          message: "Conversation could not be loaded or does not exist in this account.",
        };
      }
      if (hydration.status === "timeout_empty") {
        const state = await inspectPageState(lease.page);
        if (!state.ready && state.state !== "loading_or_unrecognized") {
          return { ok: false, error: state.state.toUpperCase(), conversation_url: lease.page.url() };
        }
        return {
          ok: false,
          error: "CHAT_NOT_LOADED",
          conversation_url: lease.page.url(),
          message: "Conversation turns did not finish loading in time. Retry gemini_web_save_assets without resending.",
        };
      }
    } else if (targetUrl && lease.navigated) {
      await waitForEditorReady(lease.page, 6000);
    }
    return await saveTurnImages(lease.page, targetUrl, { output_dir, max_images, prefix });
  } finally {
    if (lease) await lease.release();
  }
}

async function handleNewChat({ session_key } = {}) {
  const expectedUrl = session_key ? getSession(session_key)?.conversation_url ?? null : null;
  const { browser } = await ensureEdgeConnected(true, GEMINI_HOME_URL);
  let lease;
  try {
    lease = await acquireGeminiTab(browser, { dedicatedTab: true });
    await waitForEditorReady(lease.page, 8000);
    const pageState = await inspectPageState(lease.page);
    if (pageState.ready && isChat(lease.page.url())) throw new Error("NEW_CHAT_FAILED");
    if (pageState.ready && session_key) await clearSession(session_key, expectedUrl);
    return {
      ok: pageState.ready,
      cleared_session_key: pageState.ready ? session_key || null : null,
      ...stripInternalFields(pageState),
    };
  } finally {
    if (lease) await lease.release();
  }
}

const PROJECT_ROOT = {
  type: "string",
  description: "Absolute Git worktree root. Scope session_key (default: default) to this checkout and branch. Resolve file paths under the root. Incompatible with conversation_url.",
};

const COMMON_TASK_PROPERTIES = {
  project_root: PROJECT_ROOT,
  context_mode: {
    type: "string", enum: ["full", "smart", "incremental"], default: "full",
    description: "full preserves file order. smart prioritizes referenced and changed files among supplied context_files. incremental also reuses verified complete files in a bound session. No directory scanning.",
  },
  context_budget_chars: {
    type: "integer", minimum: 1000, maximum: 48000, default: 48000,
    description: "Inline file budget including Markdown framing. Git diff and prompt are separate.",
  },
  custom_template: {
    type: "string", minLength: 1, maxLength: 4000,
    description: "Inline collaboration instructions, redacted like the prompt. No file loading or code execution.",
  },
  prompt: {
    type: "string",
    description:
      "Task or question to send to Gemini Web (automatically redacted for common secret patterns).",
  },
  preset: {
    type: "string",
    enum: PRESET_NAMES,
    description:
      "Built-in collaboration template. review_structured returns findings with location_verified. Check review_warning for unverified locations or malformed replies.",
  },
  context_files: {
    type: "array",
    items: { type: "string" },
    description:
      "Optional local file paths (or `path:start-end` line ranges, 1-based inclusive, invalid ranges skipped) auto-read, secret-redacted, symlink/binary-checked, and packed into Markdown context without burning Antigravity output tokens.",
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
      include_untracked: {
        type: "boolean",
        default: false,
        description:
          "When true (supported for 'unstaged' and 'all' modes), also packs non-ignored untracked text files with secret redaction, binary/symlink filtering, and verified line locations.",
      },
      paths: {
        type: "array",
        minItems: 1,
        maxItems: 50,
        items: { type: "string", minLength: 1, maxLength: 260 },
        description:
          "Optional relative file or directory paths within the repository to scope the diff (and untracked files when include_untracked is true). Rejects absolute, traversal, magic, .git, and sensitive paths.",
      },
    },
  },
  result_check: {
    type: "string",
    enum: ["json_object", "verified_review", "verified_patch"],
    description:
      "Optional response check: json_object requires a bare JSON object; verified_review requires preset 'review_structured' with verified locations; verified_patch requires preset 'patch_structured' with verified non-overlapping snapshot hunks (never modifies disk).",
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
  routing_mode: {
    type: "string",
    enum: ["manual", "auto"],
    default: "manual",
    description:
      "Opt-in local smart router (`manual` default keeps Task UI + Neon; `auto` selects Helium/Neon and Chat/Task locally by task type while preserving explicit overrides and locking existing bound session UI modes).",
  },
  ui_mode: {
    type: "string",
    enum: ["task", "chat"],
    default: "task",
    description:
      "Gemini Web composer mode tab on new conversations (`task` selects the '任务' tab by default for fast, structured deep execution; `chat` selects '对话').",
  },
  model: {
    type: "string",
    enum: ["auto", "helium", "neon"],
    description:
      "Optional model override (`neon` default when not resuming a bound session; `auto` or `helium` for fast drafting).",
  },
  thinking_level: {
    type: "string",
    enum: ["low", "medium", "high", "auto"],
    description:
      "Neon Chat thinking override (default high). auto selects locally per prompt. Task UI uses native thinking.",
  },
  fallback_model: {
    type: "string",
    enum: ["auto", "helium"],
    description:
      "Optional fallback only when the requested model is unavailable before sending. No automatic replay.",
  },
  stall_seconds: {
    type: "integer",
    default: 75,
    minimum: 25,
    maximum: 300,
    description:
      "Seconds without output before slow_response. wait_reason describes observed page signals. Does not stop or resend.",
  },
  auto_launch: {
    type: "boolean",
    default: true,
    description:
      "Auto-launch the dedicated isolated Chrome or Edge window if not running.",
  },
  timeout_seconds: {
    type: "integer",
    default: 1800,
    minimum: 0,
    description: "Soft wait in seconds, 0 for unlimited. Active generations continue as running tasks. Poll their task_id.",
  },
};

const batchInput = batchSchema(COMMON_TASK_PROPERTIES);
const validateBatch = batchValidator(batchInput);
const delegateInput = delegationSchema(COMMON_TASK_PROPERTIES);
const planDelegation = delegationPlanner(delegateInput);

const server = new Server(
  { name: "gemini-edge-mcp", version: "4.3.1" },
  { capabilities: { tools: {} } }
);

const READ_ONLY_ANNOTATIONS = Object.freeze({
  readOnlyHint: true,
  destructiveHint: false,
  idempotentHint: true,
  openWorldHint: false,
});
const SEND_ANNOTATIONS = Object.freeze({
  readOnlyHint: false,
  destructiveHint: false,
  idempotentHint: false,
  openWorldHint: true,
});

function createProgressReporter(token, notify) {
  if (token === undefined || token === null || typeof notify !== "function") return null;
  let seq = 0;
  let lastSentAt = 0;
  let lastKey = "";
  return (task, { force = false } = {}) => {
    if (!task) return;
    const key = `${task.status}:${task.phase}:${task.wait_reason ?? ""}:${task.stream_diagnostics?.state ?? ""}:${task.response_chars ?? 0}`;
    const now = Date.now();
    if (!force && key === lastKey) return;
    if (!force && now - lastSentAt < 400 && task.finished_ms == null && key.split(":")[1] === lastKey.split(":")[1]) return;
    lastKey = key;
    lastSentAt = now;
    seq += 1;
    const parts = [task.phase || task.status];
    if (task.response_chars > 0) parts.push(`chars=${task.response_chars}`);
    if (task.wait_reason) parts.push(`wait=${task.wait_reason}`);
    if (task.stream_diagnostics?.state && task.stream_diagnostics.state !== "idle") {
      parts.push(`stream=${task.stream_diagnostics.state}`);
    }
    void notify({
      method: "notifications/progress",
      params: { progressToken: token, progress: seq, message: parts.join(" ") },
    }).catch(() => {});
  };
}

const catalog = accountCatalog(EDGE_PORT, resolveBrowserAndProfile().brand || "edge");
const router = new AccountRouter(catalog, callLocalTool, prepareBatch);
const accountProperty = {
  type: "string", enum: catalog.accounts.map(a => a.account),
  description: "Isolated profile. Omit for the default on sends, or to resolve a task/batch ID. An explicit account always restricts the operation to that profile.",
};
const accountsTool = {
  name: "gemini_web_accounts",
  description: "List account names, browser brands and loopback ports. Set probe to check readiness concurrently without launching browsers or sending prompts.",
  annotations: { title: "List Gemini Accounts", ...READ_ONLY_ANNOTATIONS },
  inputSchema: { type: "object", additionalProperties: false, properties: {
    probe: { type: "boolean", default: false },
  } },
};

const localTools = [
    researchTool,
    {
      name: "gemini_web_status",
      description:
        "Check dedicated Google Chrome or Microsoft Edge CDP status, Gemini Web login state, active model, open tab count, saved session_keys, and running async tasks. Optionally capture a diagnostic PNG screenshot.",
      annotations: { title: "Gemini Browser Status", ...READ_ONLY_ANNOTATIONS },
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
      name: "gemini_web_metrics",
      description:
        "Read anonymous statistics for the last 100 finished requests (timings, cold vs warm startup, model/thinking/task-type breakdowns, slow-response, rate-limit & stream-error rates, failure stages, Deep Research counters, and optional GEMINI_METRICS_FILE persistence status). No browser access.",
      annotations: { title: "Gemini Request Metrics", ...READ_ONLY_ANNOTATIONS },
      inputSchema: { type: "object", additionalProperties: false, properties: {} },
    },
    {
      name: "gemini_web_quota",
      description:
        "Fetch official real-time Gemini Web usage limits (5-hour rolling block & weekly ceiling percentages, reset times, and plan tier) from gemini.google.com/usage across one or all running accounts without launching closed browsers. Computes headroom scores, recommends the best account, renders a text bar chart, and optionally exports a self-contained HTML dashboard.",
      annotations: { title: "Gemini Quota Dashboard", ...READ_ONLY_ANNOTATIONS },
      inputSchema: {
        type: "object",
        additionalProperties: false,
        properties: {
          all_accounts: {
            type: "boolean",
            default: true,
            description:
              "When true and account is omitted, aggregates live quota across all configured accounts concurrently without launching closed browsers.",
          },
          refresh: {
            type: "boolean",
            default: false,
            description:
              "Bypass the 60-second in-memory quota cache and fetch fresh usage from gemini.google.com/usage.",
          },
          output_html: {
            type: "string",
            description:
              "Optional local .html file path to export a self-contained visual quota dashboard.",
          },
        },
      },
    },
    {
      name: "gemini_web_doctor",
      description:
        "Run a comprehensive self-check and live DOM selector canary: verifies Node >=20, installed Chrome & Edge binaries, CDP port ownership (Chrome/Edge), login state, and live DOM selectors.",
      annotations: { title: "Gemini Environment Doctor", ...READ_ONLY_ANNOTATIONS },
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
      annotations: {
        title: "Launch Dedicated Browser",
        readOnlyHint: false,
        destructiveHint: false,
        idempotentHint: true,
        openWorldHint: false,
      },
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
      name: "gemini_web_task_start",
      description:
        "Default & recommended way to call Gemini Web (task mode). Queues a background task on an isolated tab from the shared pool, waits briefly (`wait_seconds`), and returns `task_id` (plus `response` immediately if already completed). Poll `gemini_web_task_status` until terminal.",
      annotations: { title: "Start Gemini Background Task", ...SEND_ANNOTATIONS },
      inputSchema: {
        type: "object",
        additionalProperties: false,
        required: ["prompt"],
        properties: {
          ...COMMON_TASK_PROPERTIES,
          ...queueProperties,
          dedicated_tab: {
            type: "boolean",
            default: true,
            description:
              "Allocate an isolated Gemini tab from the shared pool.",
          },
          wait_seconds: {
            type: "integer",
            default: 5,
            minimum: 0,
            maximum: 25,
            description:
              "Brief wait before returning the current task status and task_id.",
          },
        },
      },
    },
    {
      name: "gemini_web_delegate",
      description: "Delegate an authorized goal to fresh Gemini Task chats. Preview locally with plan_only. Up to three sends with data-only handoffs. If dispatched is false, do not poll or resubmit. Otherwise poll batch_id if present and fetch final_task_id with gemini_web_task_status. Host verifies recommendations and owns all execution.",
      annotations: { title: "Delegate Multi-Stage Gemini Workflow", ...SEND_ANNOTATIONS },
      inputSchema: delegateInput,
    },
    {
      name: "gemini_web_batch_start",
      description: "Queue 2–10 tasks. For parallel accounts set account on every item and omit the top-level account. Dependencies must be earlier items on the same account. Poll batch_id for progress and each task_id for its reply.",
      annotations: { title: "Start Gemini Task Batch", ...SEND_ANNOTATIONS },
      inputSchema: batchSchema({ ...COMMON_TASK_PROPERTIES, account: accountProperty }),
    },
    {
      name: "gemini_web_ask",
      description:
        "Send a prompt to Gemini Web. Defaults to `mode: \"task\"` (non-blocking background task mode: returns `task_id` after `wait_seconds`, then poll `gemini_web_task_status`). Pass `mode: \"sync\"` only when you explicitly want to wait in a single call.",
      annotations: { title: "Ask Gemini Web", ...SEND_ANNOTATIONS },
      inputSchema: {
        type: "object",
        additionalProperties: false,
        required: ["prompt"],
        properties: {
          ...COMMON_TASK_PROPERTIES,
          mode: {
            type: "string",
            enum: ["task", "sync"],
            default: "task",
            description:
              "Execution mode. Defaults to `task` (background task mode returning `task_id`). Set `sync` only to block in one call.",
          },
          ...queueProperties,
          dedicated_tab: {
            type: "boolean",
            default: true,
            description:
              "Allocate an isolated Gemini tab from the shared pool (defaults to true in `task` mode).",
          },
          wait_seconds: {
            type: "integer",
            default: 5,
            minimum: 0,
            maximum: 25,
            description:
              "Brief initial wait in `task` mode before returning `task_id` (returns `response` directly if completed in time).",
          },
        },
      },
    },
    {
      name: "gemini_web_task_status",
      description:
        "Poll task_id for a reply or batch_id for summaries. Omit account to resolve ID ownership in this MCP server. Without IDs list one profile, or use all_accounts:true for a privacy-filtered list. Keep polling during reconnecting. Never resubmit on a missed lookup.",
      annotations: { title: "Poll Gemini Task Status", ...READ_ONLY_ANNOTATIONS },
      inputSchema: {
        type: "object",
        additionalProperties: false,
        properties: {
          task_id: { type: "string", minLength: 1 },
          batch_id: { type: "string", minLength: 1 },
          all_accounts: { type: "boolean", description: "List task IDs and progress across profiles. Do not combine with account or an ID." },
          wait_seconds: { type: "integer", default: 0, minimum: 0, maximum: 25 },
        },
      },
    },
    {
      name: "gemini_web_task_cancel",
      description:
        "Pass either task_id or batch_id. Omit account to resolve the owner or cancel an entire multi-account batch. An explicit account limits cancellation to that profile.",
      annotations: {
        title: "Cancel Gemini Task",
        readOnlyHint: false,
        destructiveHint: false,
        idempotentHint: true,
        openWorldHint: false,
      },
      inputSchema: {
        type: "object",
        additionalProperties: false,
        // Avoid top-level oneOf, which some MCP hosts reject on registration.
        minProperties: 1, maxProperties: 2,
        dependencies: {
          account: { minProperties: 2 },
          task_id: { properties: { batch_id: false } },
        },
        properties: {
          task_id: { type: "string", minLength: 1 },
          batch_id: { type: "string", minLength: 1 },
        },
      },
    },
    {
      name: "gemini_web_list_chats",
      description:
        "List recent Gemini Web conversations from the sidebar (with optional keyword filter) alongside saved `session_key` bindings scoped globally or to `project_root`.",
      annotations: { title: "List Gemini Conversations", ...READ_ONLY_ANNOTATIONS },
      inputSchema: {
        type: "object",
        additionalProperties: false,
        properties: {
          project_root: PROJECT_ROOT,
          keyword: { type: "string" },
          limit: { type: "integer", default: 20, minimum: 1, maximum: 100 },
        },
      },
    },
    {
      name: "gemini_web_read_chat",
      description:
        "Read the latest reply or last N turns of the active tab, a specific `conversation_url`, or a bound `session_key` as clean Markdown. Optionally extract an already-open last-turn Deep Research report (`research_report: true`) or Gemini Canvas artifact (`canvas_artifact: true`).",
      annotations: { title: "Read Gemini Conversation", ...READ_ONLY_ANNOTATIONS },
      inputSchema: {
        type: "object",
        additionalProperties: false,
        properties: {
          conversation_url: { type: "string" },
          project_root: PROJECT_ROOT,
          session_key: { type: "string" },
          max_turns: { type: "integer", default: 1, minimum: 1, maximum: 20 },
          research_report: {
            type: "boolean", default: false,
            description: "Read only a completed Deep Research panel already open for the last turn. Requires a conversation URL or bound session. Returns clean Markdown and deduplicated HTTPS sources. Never starts research.",
          },
          canvas_artifact: {
            type: "boolean", default: false,
            description: "Read only a Gemini Canvas code or document side panel already open for the last turn. Requires a conversation URL or bound session. Mutually exclusive with research_report.",
          },
        },
      },
    },
    {
      name: "gemini_web_save_assets",
      description:
        "Download authenticated full-resolution generated images (>=128x128) from the latest Gemini turn directly to a validated local directory with magic-byte verification, SHA-256 deduplication, and atomic writes. Never sends prompts.",
      annotations: {
        title: "Save Generated Gemini Images",
        readOnlyHint: false,
        destructiveHint: false,
        idempotentHint: false,
        openWorldHint: false,
      },
      inputSchema: {
        type: "object",
        additionalProperties: false,
        required: ["output_dir"],
        properties: {
          output_dir: {
            type: "string",
            description: "Plain local directory path outside .git, sensitive folders, symlinks/junctions, and drive roots.",
          },
          conversation_url: { type: "string" },
          project_root: PROJECT_ROOT,
          session_key: { type: "string" },
          max_images: { type: "integer", default: 4, minimum: 1, maximum: 8 },
          prefix: {
            type: "string", default: "gemini-image",
            description: "Safe ASCII filename prefix ([A-Za-z0-9][A-Za-z0-9_-]{0,39}).",
          },
        },
      },
    },
    {
      name: "gemini_web_read_last",
      description:
        "Read the latest Gemini response and conversation URL from the active Edge tab without sending a new message.",
      annotations: { title: "Read Latest Gemini Reply", ...READ_ONLY_ANNOTATIONS },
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
      annotations: {
        title: "Open New Gemini Chat",
        readOnlyHint: false,
        destructiveHint: false,
        idempotentHint: false,
        openWorldHint: false,
      },
      inputSchema: {
        type: "object",
        additionalProperties: false,
        properties: {
          project_root: PROJECT_ROOT,
          session_key: { type: "string" },
        },
      },
    },
  ];

server.setRequestHandler(ListToolsRequestSchema, async () => ({
  tools: [accountsTool, ...localTools.map(tool => ({
    ...tool, inputSchema: { ...tool.inputSchema, properties: { account: accountProperty, ...tool.inputSchema.properties } },
  }))],
}));

server.setRequestHandler(CallToolRequestSchema, async (request, extra) => {
  const { name, arguments: args = {} } = request.params;
  if (name !== accountsTool.name && !localTools.some(tool => tool.name === name)) {
    return { isError: true, content: [{ type: "text", text: `Unknown tool: ${name}` }] };
  }
  const token = extra?._meta?.progressToken ?? request.params._meta?.progressToken;
  const result = await router.call(name, args, token, extra?.sendNotification);
  return {
    isError: result?.ok === false,
    content: [{ type: "text", text: JSON.stringify(result, null, 2) }],
  };
});

async function callLocalTool(name, args, token, notify) {
  const onProgress = createProgressReporter(token, notify);
  try {
    let result;
    // Private parent/worker messages. The public handler accepts only listed tools.
    if (name === "internal:task_refs") {
      return { ok: true, tasks: taskRefs(args) };
    } else if (name === "internal:batch_part") {
      return await dispatchPrepared(args.prepared, args.wait_seconds, runSessionRequest, undefined, onProgress);
    } else if (name === researchTool.name) {
      if (!validResearchRequest(args)) {
        result = { ok: false, error: "INVALID_RESEARCH_REQUEST" };
      } else {
        result = await withSession(null, async () => {
          const { browser } = await ensureEdgeConnected(args.action !== "confirm");
          if (!browser) return { ok: false, error: "EDGE_NOT_RUNNING" };
          return runResearch(browser, args);
        }, { target: args.conversation_url });
        metrics.recordResearch(args.action, result);
      }
    } else if (name === "gemini_web_status") {
      result = await handleStatus(args);
    } else if (name === "gemini_web_metrics") {
      result = metrics.snapshot();
    } else if (name === "gemini_web_quota") {
      result = await handleQuota(args);
    } else if (name === "gemini_web_doctor") {
      result = { ...await runDoctorDiagnostics(), ...taskMetrics() };
    } else if (name === "gemini_web_launch") {
      if (args.browser !== undefined && !["auto", "edge", "chrome"].includes(args.browser)) {
        result = { ok: false, error: "INVALID_BROWSER", message: "browser must be 'auto', 'edge', or 'chrome'." };
      } else {
        result = await withSession(null, () => handleLaunch(args), { target: args.url });
      }
    } else if (name === "gemini_web_ask") {
      result = await handleAsk(args, runGeminiRequest, onProgress);
    } else if (name === "gemini_web_task_start") {
      result = await handleTaskStart(args, onProgress);
    } else if (name === "gemini_web_delegate") {
      result = await handleDelegate(args, runSessionRequest, onProgress);
    } else if (name === "gemini_web_batch_start") {
      result = await handleBatchStart(args, runSessionRequest, onProgress);
    } else if (name === "gemini_web_task_status") {
      result = await handleTaskStatus(args, onProgress);
    } else if (name === "gemini_web_task_cancel") {
      result = await handleTaskCancel(args);
    } else if (name === "gemini_web_list_chats") {
      const project = args.project_root !== undefined ? await projectSession(args.project_root) : null;
      result = await withSession(null, () => handleListChats({ ...args, _project: project }));
    } else if (name === "gemini_web_save_assets") {
      validateSafeAssetDir(args.output_dir);
      if (args.prefix !== undefined) validateSafePrefix(args.prefix);
      const scoped = await scopeRequest(args);
      result = await withSession(scoped.storageKey, async () => {
        await checkProject(scoped.project, scoped.session_key);
        return handleSaveAssets({ ...args, session_key: scoped.storageKey });
      }, { target: args.conversation_url });
    } else if (name === "gemini_web_read_chat" || name === "gemini_web_new_chat") {
      if (name === "gemini_web_read_chat" && args.research_report === true && args.canvas_artifact === true) {
        result = { ok: false, error: "INVALID_READ_OPTIONS", message: "Choose either research_report or canvas_artifact, not both." };
      } else {
        const scoped = await scopeRequest(args);
        result = await withSession(scoped.storageKey, async () => {
          await checkProject(scoped.project, scoped.session_key);
          const local = { ...args, session_key: scoped.storageKey };
          if (name === "gemini_web_read_chat") return handleReadChat(local);
          const opened = await handleNewChat(local);
          if (opened.cleared_session_key) opened.cleared_session_key = scoped.session_key;
          return opened;
        }, { target: args.conversation_url });
      }
    } else if (name === "gemini_web_read_last") {
      result = await withSession(null, () => handleReadChat({ max_turns: 1 }));
    } else {
      return { ok: false, error: "UNKNOWN_TOOL" };
    }

    return result;
  } catch (err) {
    return {
      ok: false,
      error: requestError(err, "MCP_INTERNAL_ERROR"),
      message: err?.message || String(err),
    };
  }
}

async function shutdown() {
  if (shuttingDown) return;
  shuttingDown = true;
  tabQueue.stop();
  await router.close();
  await metrics.flush().catch(() => {});
  await disconnectSharedBrowser().catch(() => {});
  process.exit(0);
}

async function main() {
  recoverInterruptedTasks();
  for (const sig of ["SIGINT", "SIGTERM"]) process.once(sig, shutdown);
  if (isAccountWorker) return serveAccountWorker(callLocalTool, shutdown);
  process.stdin.once("end", shutdown);
  const transport = new StdioServerTransport();
  await server.connect(transport);
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  main().catch((err) => {
    process.stderr.write(`gemini-edge-mcp fatal: ${err?.stack || err}\n`);
    process.exit(1);
  });
}
