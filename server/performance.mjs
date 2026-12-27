import fs from "node:fs";
import path from "node:path";
import crypto from "node:crypto";
import { acquireDirectoryLock } from "./directory-lock.mjs";

export const TASK_TYPES = Object.freeze([
  "image",
  "review_or_arch",
  "math_or_algo",
  "coding",
  "simple_qa",
  "general",
]);

export const ROUTING_MODES = Object.freeze(["manual", "auto"]);

const DEFAULT_CAPACITY = 100;
const COLD_START_BROWSER_READY_MS = 500;
const LOCK_WAIT_MS = 2000;
const MAX_PERSIST_BYTES = 256 * 1024;

const STAGES = Object.freeze([
  "queue_ms",
  "prepare_ms",
  "browser_ready_ms",
  "model_switch_ms",
  "context_pack_ms",
  "upload_ms",
  "input_ms",
  "submit_ms",
  "first_text_ms",
  "generation_ms",
  "finalize_ms",
  "total_ms",
]);

const STARTUP_TIMING_KEYS = Object.freeze([
  "browser_ready_ms",
  "model_switch_ms",
  "input_ms",
  "submit_ms",
  "first_text_ms",
  "overhead_ms",
  "total_ms",
]);

const MODELS_SET = new Set(["neon", "helium", "auto", "unknown"]);
const THINKING_SET = new Set(["low", "medium", "high", "task", "none", "unknown"]);
const UI_MODES_SET = new Set(["task", "chat", "unknown"]);
const TASK_TYPES_SET = new Set(TASK_TYPES);
const FAILURE_STAGES_SET = new Set([
  "queued",
  "preparing",
  "browser_probe",
  "browser_launch",
  "browser_connect",
  "tab_acquisition",
  "editor_ready",
  "page_inspection",
  "ui_mode",
  "model_selection",
  "turn_snapshot",
  "context_pack",
  "uploading",
  "typing",
  "submitting",
  "waiting",
  "reconnecting",
  "finalizing",
  "other",
]);
const FAILURE_CAUSES_SET = new Set([
  "timeout",
  "disconnected",
  "navigation",
  "detached",
  "permission",
  "reported_error",
  "unknown",
]);
const ERROR_CODE_RE = /^[A-Z][A-Z0-9_]{1,40}$/;
const RECORD_ID_RE = /^[0-9a-f]{12,32}$/;
const RESEARCH_ACTIONS = Object.freeze(["plan", "status", "confirm", "report"]);
const RESEARCH_ACTIONS_SET = new Set(RESEARCH_ACTIONS);

function emptyResearchCounters() {
  return {
    actions: { plan: 0, status: 0, confirm: 0, report: 0 },
    completed_reports: 0,
    errors: {},
  };
}

function sanitizeResearchCounters(raw) {
  const clean = emptyResearchCounters();
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return clean;
  if (raw.actions && typeof raw.actions === "object" && !Array.isArray(raw.actions)) {
    for (const action of RESEARCH_ACTIONS) {
      if (isNonNegSafeInt(raw.actions[action])) clean.actions[action] = raw.actions[action];
    }
  }
  if (isNonNegSafeInt(raw.completed_reports)) clean.completed_reports = raw.completed_reports;
  if (raw.errors && typeof raw.errors === "object" && !Array.isArray(raw.errors)) {
    for (const [code, count] of Object.entries(raw.errors)) {
      if (ERROR_CODE_RE.test(code) && isNonNegSafeInt(count) && count > 0) {
        clean.errors[code] = count;
      }
    }
  }
  return clean;
}

function addResearchCounters(base, delta) {
  const merged = emptyResearchCounters();
  for (const action of RESEARCH_ACTIONS) {
    merged.actions[action] = (base.actions[action] || 0) + (delta.actions[action] || 0);
  }
  merged.completed_reports = (base.completed_reports || 0) + (delta.completed_reports || 0);
  for (const source of [base.errors, delta.errors]) {
    for (const [code, count] of Object.entries(source || {})) {
      if (ERROR_CODE_RE.test(code) && isNonNegSafeInt(count) && count > 0) {
        merged.errors[code] = (merged.errors[code] || 0) + count;
      }
    }
  }
  return merged;
}

const REVIEW_ARCH_PRESETS = new Set([
  "review_diff",
  "review_structured",
  "arch_critique",
  "bug_diagnosis",
  "multimodal_ui",
]);
const CODING_PRESETS = new Set(["draft_code", "draft_tests", "draft_docs", "patch_structured"]);
const HIGH_THINKING_PRESETS = new Set([
  "review_diff",
  "review_structured",
  "arch_critique",
  "bug_diagnosis",
]);

const IMAGE_RE =
  /(?:生成|绘制|画一[张幅个]|修改这张图|改图)|(?:\b(?:generate|draw|render)\s+(?:an?\s+)?(?:image|illustration|logo|banner)\b)/i;
const REVIEW_ARCH_RE = /审查|架构|诊断|\b(review|architecture|diagnose)\b/i;
const MATH_PROOF_RE =
  /推导|证明|数学|方程|不等式|概率|验算|组合数|容斥|动态规划|求解|整除|算法优化|死锁|\b(derive|prove|proof|math|equation|probability|combinatorics|deadlock)\b/i;
const MATH_ALGO_RE =
  /并发|推导|证明|数学|方程|不等式|概率|算法|复杂度|验算|组合数|容斥|动态规划|求解|整除|\b(concurrency|derive|prove|proof|math|equation|probability|algorithm|complexity|combinatorics)\b/i;
const CODING_RE =
  /代码|函数|编程|脚本|测试|单测|实现|调试|修复|重构|\b(code|function|implement|script|tests?|debug|fix|refactor)\b/i;
const SIMPLE_QA_RE = /翻译|译成|译为|\btranslate\b/i;

const AUTO_FRESH_ROUTES = Object.freeze({
  image: Object.freeze({ ui_mode: "task", model: "neon", thinking_level: null }),
  review_or_arch: Object.freeze({ ui_mode: "task", model: "neon", thinking_level: null }),
  math_or_algo: Object.freeze({ ui_mode: "task", model: "neon", thinking_level: null }),
  coding: Object.freeze({ ui_mode: "task", model: "neon", thinking_level: null }),
  simple_qa: Object.freeze({ ui_mode: "chat", model: "helium", thinking_level: null }),
  general: Object.freeze({ ui_mode: "task", model: "neon", thinking_level: null }),
});

export function normalizeModelAlias(raw) {
  if (!raw) return null;
  const s = String(raw).trim().toLowerCase();
  if (/自动|auto/.test(s)) return "auto";
  if (/氦|helium|fast|快速/.test(s)) return "helium";
  if (/neon|pro/.test(s)) return "neon";
  return null;
}

function normalizeUiMode(raw) {
  if (!raw) return null;
  const s = String(raw).trim().toLowerCase();
  return s === "task" || s === "chat" ? s : null;
}

function normalizeThinkingLevel(raw) {
  if (!raw) return null;
  const s = String(raw).trim().toLowerCase();
  return ["auto", "low", "medium", "high", "task"].includes(s) ? s : null;
}

function normalizeFailureStage(raw) {
  if (typeof raw !== "string") return "other";
  const s = raw.trim().toLowerCase();
  if (FAILURE_STAGES_SET.has(s)) return s;
  const mapped = {
    queue: "queued",
    prepare: "preparing",
    browser_ready: "browser_probe",
    model_switch: "model_selection",
    upload: "uploading",
    input: "typing",
    submit: "submitting",
    reconnect: "reconnecting",
    finalize: "finalizing",
  }[s.replace(/_ms$/, "")];
  return mapped || "other";
}

function normalizeFailureCause(raw) {
  if (typeof raw !== "string") return "unknown";
  const s = raw.trim().toLowerCase();
  return FAILURE_CAUSES_SET.has(s) ? s : "unknown";
}

function normalizeErrorCode(raw) {
  if (typeof raw !== "string") return "OTHER_ERROR";
  const s = raw.trim();
  return ERROR_CODE_RE.test(s) ? s : "OTHER_ERROR";
}

// Only inspect the caller's instructions. Do not read files or send a classifier request.
export function chooseThinking({
  requested,
  model,
  uiMode,
  prompt = "",
  preset,
  context_files,
  git_diff,
  attachments,
} = {}) {
  if (requested !== "auto") return requested;
  if (uiMode !== "chat" || normalizeModelAlias(model) !== "neon") return null;
  const text = String(prompt ?? "");
  if (
    HIGH_THINKING_PRESETS.has(preset) ||
    REVIEW_ARCH_RE.test(text) ||
    MATH_ALGO_RE.test(text)
  ) {
    return "high";
  }
  if (
    preset ||
    context_files?.length ||
    git_diff ||
    attachments?.length ||
    CODING_RE.test(text)
  ) {
    return "medium";
  }
  return text.length <= 120 || SIMPLE_QA_RE.test(text) ? "low" : "medium";
}

export function classifyTaskType({
  prompt = "",
  preset = null,
  context_files = null,
  git_diff = null,
  attachments = null,
  custom_template = null,
} = {}) {
  const text = String(prompt ?? "");
  const hasFiles = Boolean(context_files?.length);
  const hasDiff = Boolean(git_diff);
  const hasAttachments = Boolean(attachments?.length);
  const hasTemplate = Boolean(custom_template);

  if (preset === "generate_image" || (!preset && !hasFiles && !hasDiff && IMAGE_RE.test(text))) {
    return "image";
  }
  if (REVIEW_ARCH_PRESETS.has(preset) || hasDiff || hasAttachments) {
    return "review_or_arch";
  }
  if (CODING_PRESETS.has(preset)) {
    return "coding";
  }
  if (
    !preset &&
    !hasFiles &&
    !hasDiff &&
    !hasAttachments &&
    !hasTemplate &&
    !/```/.test(text) &&
    SIMPLE_QA_RE.test(text) &&
    text.trim().length <= 240
  ) {
    return "simple_qa";
  }
  if (MATH_PROOF_RE.test(text)) {
    return "math_or_algo";
  }
  if (hasFiles || hasTemplate || /```/.test(text) || CODING_RE.test(text)) {
    return "coding";
  }
  if (MATH_ALGO_RE.test(text)) {
    return "math_or_algo";
  }
  if (REVIEW_ARCH_RE.test(text)) {
    return "review_or_arch";
  }
  if (!preset && (SIMPLE_QA_RE.test(text) || text.trim().length <= 120)) {
    return "simple_qa";
  }
  return "general";
}

export function chooseRoute({
  routingMode = "manual",
  requestedModel = undefined,
  requestedUiMode = undefined,
  requestedThinking = undefined,
  boundSession = null,
  fresh = false,
  prompt = "",
  preset = null,
  context_files = null,
  git_diff = null,
  attachments = null,
  custom_template = null,
  defaultModel = "neon",
  defaultUiMode = "task",
  defaultThinking = "high",
} = {}) {
  const task_type = classifyTaskType({
    prompt,
    preset,
    context_files,
    git_diff,
    attachments,
    custom_template,
  });
  const explicitModel = normalizeModelAlias(requestedModel);
  const explicitUiMode = normalizeUiMode(requestedUiMode);
  const explicitThinking = normalizeThinkingLevel(requestedThinking);
  const boundUiMode = normalizeUiMode(boundSession?.ui_mode);
  const boundModel = normalizeModelAlias(boundSession?.model);
  const boundThinking = normalizeThinkingLevel(boundSession?.thinking_level);
  const fallbackModel = normalizeModelAlias(defaultModel) ?? "neon";
  const fallbackUiMode = normalizeUiMode(defaultUiMode) ?? "task";
  const fallbackThinking = normalizeThinkingLevel(defaultThinking) ?? "high";

  if (routingMode !== "auto") {
    const ui_mode = explicitUiMode ?? (!fresh ? boundUiMode : null) ?? fallbackUiMode;
    const model = explicitModel ?? (!fresh ? boundModel : null) ?? fallbackModel;
    const rawThinking =
      explicitThinking ??
      (!fresh && boundThinking && boundThinking !== "task" ? boundThinking : null) ??
      fallbackThinking;
    const thinking_level = chooseThinking({
      requested: rawThinking,
      model,
      uiMode: ui_mode,
      prompt,
      preset,
      context_files,
      git_diff,
      attachments,
    });
    return {
      ui_mode,
      model,
      thinking_level,
      requested_thinking: rawThinking,
      task_type,
      routing_mode: "manual",
      route_reason: "manual",
      constrained_by: null,
    };
  }

  const hasExplicitFixedThinking =
    explicitThinking !== null && explicitThinking !== "auto" && explicitThinking !== "task";
  const lockedBound = !fresh && Boolean(boundSession?.conversation_url) && Boolean(boundUiMode);

  if (lockedBound) {
    if (explicitUiMode && explicitUiMode !== boundUiMode) {
      throw new Error("UI_MODE_LOCKED_BY_SESSION");
    }
    const ui_mode = boundUiMode;
    if (ui_mode === "task") {
      const model = explicitModel ?? boundModel ?? "neon";
      return {
        ui_mode,
        model,
        thinking_level: null,
        requested_thinking: explicitThinking ?? "auto",
        task_type,
        routing_mode: "auto",
        route_reason: "bound_session_task",
        constrained_by: "bound_session_ui_mode",
      };
    }

    const baseChat =
      task_type === "simple_qa"
        ? { model: "helium", thinking: null }
        : task_type === "coding"
          ? { model: "neon", thinking: "medium" }
          : { model: "neon", thinking: "high" };
    const model = explicitModel ?? baseChat.model;
    const thinking_level =
      model !== "neon"
        ? null
        : hasExplicitFixedThinking
          ? explicitThinking
          : baseChat.thinking ??
            chooseThinking({
              requested: "auto",
              model,
              uiMode: "chat",
              prompt,
              preset,
              context_files,
              git_diff,
              attachments,
            });
    return {
      ui_mode,
      model,
      thinking_level,
      requested_thinking: explicitThinking ?? "auto",
      task_type,
      routing_mode: "auto",
      route_reason: task_type,
      constrained_by: "bound_session_ui_mode",
    };
  }

  const base = AUTO_FRESH_ROUTES[task_type] ?? AUTO_FRESH_ROUTES.general;
  const ui_mode = explicitUiMode ?? base.ui_mode;
  const model = explicitModel ?? base.model;
  let thinking_level = null;
  if (ui_mode === "chat" && model === "neon") {
    if (hasExplicitFixedThinking) {
      thinking_level = explicitThinking;
    } else if (task_type === "math_or_algo" || task_type === "review_or_arch") {
      thinking_level = "high";
    } else if (task_type === "coding") {
      thinking_level = "medium";
    } else if (base.thinking_level) {
      thinking_level = base.thinking_level;
    } else {
      thinking_level =
        chooseThinking({
          requested: "auto",
          model,
          uiMode: "chat",
          prompt,
          preset,
          context_files,
          git_diff,
          attachments,
        }) ?? "medium";
    }
  }

  return {
    ui_mode,
    model,
    thinking_level,
    requested_thinking: explicitThinking ?? "auto",
    task_type,
    routing_mode: "auto",
    route_reason: task_type,
    constrained_by: null,
  };
}

const ratio = (a, b) => (b ? a / b : null);

function percentiles(values) {
  values.sort((a, b) => a - b);
  const count = values.length;
  const rank = (p) => values[Math.ceil(count * p) - 1] ?? null;
  return { count, p50: rank(0.5), p95: rank(0.95) };
}

function isNonNegSafeInt(value) {
  return Number.isSafeInteger(value) && value >= 0;
}

function countBy(rows, key) {
  const bins = {};
  for (const r of rows) {
    const val = r[key];
    if (typeof val === "string" && val) {
      bins[val] = (bins[val] || 0) + 1;
    }
  }
  return bins;
}

function summarizeStartupGroup(group) {
  const done = group.filter((r) => r.ok);
  const summary = {
    requests: group.length,
    completed: done.length,
    failed: group.length - done.length,
    success_rate: ratio(done.length, group.length),
  };
  for (const key of STARTUP_TIMING_KEYS) {
    summary[key] = percentiles(done.map((r) => r[key]).filter(Number.isFinite));
  }
  return summary;
}

function summarizeByDimension(rows, dimension) {
  const buckets = new Map();
  for (const r of rows) {
    const val = r[dimension];
    if (typeof val !== "string" || !val) continue;
    let list = buckets.get(val);
    if (!list) {
      list = [];
      buckets.set(val, list);
    }
    list.push(r);
  }
  const result = {};
  for (const [key, group] of buckets.entries()) {
    const done = group.filter((r) => r.ok);
    result[key] = {
      requests: group.length,
      completed: done.length,
      failed: group.length - done.length,
      success_rate: ratio(done.length, group.length),
      total_ms: percentiles(done.map((r) => r.total_ms).filter(Number.isFinite)),
      first_text_ms: percentiles(done.map((r) => r.first_text_ms).filter(Number.isFinite)),
      overhead_ms: percentiles(done.map((r) => r.overhead_ms).filter(Number.isFinite)),
    };
  }
  return result;
}

function sanitizePersistedRow(raw) {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return null;
  if (typeof raw.ok !== "boolean" || typeof raw.cancelled !== "boolean") return null;
  if (typeof raw.id !== "string" || !RECORD_ID_RE.test(raw.id)) return null;

  const ok = raw.ok;
  const cancelled = raw.cancelled;
  const row = {
    id: raw.id,
    ok,
    cancelled,
    reconnect: Boolean(raw.reconnect),
  };

  if (ok || !cancelled) {
    row.model = MODELS_SET.has(raw.model) ? raw.model : "unknown";
    row.thinking = THINKING_SET.has(raw.thinking) ? raw.thinking : "unknown";
    row.ui_mode = UI_MODES_SET.has(raw.ui_mode) ? raw.ui_mode : "unknown";
    row.task_type = TASK_TYPES_SET.has(raw.task_type) ? raw.task_type : "general";
    row.cold_start = Boolean(raw.cold_start);
    row.slow_response = Boolean(raw.slow_response);
    row.first_text_timeout = Boolean(!ok && !cancelled && raw.first_text_timeout);
    row.rate_limited = Boolean(!ok && !cancelled && raw.rate_limited);
    row.stream_error = Boolean(!ok && !cancelled && raw.stream_error);
  }

  if (ok) {
    row.fast = Boolean(raw.fast);
    if (isNonNegSafeInt(raw.reused)) row.reused = raw.reused;
    if (isNonNegSafeInt(raw.included)) row.included = raw.included;
    for (const key of STAGES) {
      if (isNonNegSafeInt(raw[key])) row[key] = raw[key];
    }
    if (isNonNegSafeInt(raw.overhead_ms)) {
      row.overhead_ms = raw.overhead_ms;
    } else if (
      isNonNegSafeInt(row.total_ms) &&
      isNonNegSafeInt(row.first_text_ms) &&
      isNonNegSafeInt(row.generation_ms)
    ) {
      const overhead = row.total_ms - row.first_text_ms - row.generation_ms;
      if (isNonNegSafeInt(overhead)) row.overhead_ms = overhead;
    }
  } else if (!cancelled) {
    row.failure_stage = normalizeFailureStage(raw.failure_stage);
    row.failure_cause = normalizeFailureCause(raw.failure_cause);
    row.error_code = normalizeErrorCode(raw.error_code);
  }

  return row;
}

function readPersistedFile(filePath, capacity) {
  let stat;
  try {
    assertPlainMetricsPath(filePath);
    stat = fs.lstatSync(filePath, { throwIfNoEntry: false });
  } catch {
    return { rows: [], research: emptyResearchCounters(), warning: "METRICS_READ_FAILED" };
  }
  if (!stat) return { rows: [], research: emptyResearchCounters(), warning: null };
  if (stat.isSymbolicLink() || !stat.isFile() || stat.size > MAX_PERSIST_BYTES) {
    return { rows: [], research: emptyResearchCounters(), warning: "METRICS_READ_FAILED" };
  }

  try {
    const parsed = JSON.parse(fs.readFileSync(filePath, "utf8"));
    const list = Array.isArray(parsed)
      ? parsed
      : parsed && typeof parsed === "object" && Array.isArray(parsed.records)
        ? parsed.records
        : null;
    if (!list) return { rows: [], research: emptyResearchCounters(), warning: "METRICS_READ_FAILED" };
    const sanitized = [];
    let dropped = false;
    for (const item of list) {
      const clean = sanitizePersistedRow(item);
      if (clean) sanitized.push(clean);
      else dropped = true;
    }
    const bounded = sanitized.length > capacity ? sanitized.slice(-capacity) : sanitized;
    const research = parsed && typeof parsed === "object" && !Array.isArray(parsed)
      ? sanitizeResearchCounters(parsed.research)
      : emptyResearchCounters();
    return { rows: bounded, research, warning: dropped ? "METRICS_READ_FAILED" : null };
  } catch {
    return { rows: [], research: emptyResearchCounters(), warning: "METRICS_READ_FAILED" };
  }
}

function mergeRows(diskRows, memRows, capacity) {
  const seen = new Set();
  const merged = [];
  for (const row of [...diskRows, ...memRows]) {
    if (!row || typeof row.id !== "string" || seen.has(row.id)) continue;
    seen.add(row.id);
    merged.push(row);
  }
  return merged.length > capacity ? merged.slice(-capacity) : merged;
}

function assertPlainMetricsPath(filePath) {
  const resolved = path.resolve(filePath);
  const parsed = path.parse(resolved);
  const parts = resolved.slice(parsed.root.length).split(path.sep).filter(Boolean);
  let current = parsed.root;
  for (let i = 0; i < parts.length; i++) {
    current = path.join(current, parts[i]);
    const st = fs.lstatSync(current, { throwIfNoEntry: false });
    if (!st) continue;
    if (st.isSymbolicLink()) throw new Error("METRICS_WRITE_FAILED");
    const isTarget = i === parts.length - 1;
    if (isTarget ? !st.isFile() : !st.isDirectory()) {
      throw new Error("METRICS_WRITE_FAILED");
    }
  }
  return resolved;
}

function writeFileAtomicSync(filePath, payload) {
  const resolved = assertPlainMetricsPath(filePath);
  const dir = path.dirname(resolved);
  fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
  assertPlainMetricsPath(resolved);
  const tmpPath = `${resolved}.${process.pid}.${crypto.randomBytes(6).toString("hex")}.tmp`;
  fs.writeFileSync(tmpPath, payload, { encoding: "utf8", mode: 0o600, flag: "wx" });
  try {
    fs.renameSync(tmpPath, resolved);
  } catch (err) {
    fs.rmSync(tmpPath, { force: true });
    throw err;
  }
}

// Copy only numbers and fixed categories, never retain a result, prompt, URL or path.
export class RequestMetrics {
  #rows = [];
  #pendingRows = [];
  #research = emptyResearchCounters();
  #pendingResearch = emptyResearchCounters();
  #capacity = DEFAULT_CAPACITY;
  #persistFile = null;
  #persistedCount = 0;
  #warning = null;
  #flushChain = Promise.resolve();
  #flushQueued = false;

  constructor(options = {}) {
    const cap = options?.capacity;
    this.#capacity = Number.isSafeInteger(cap) && cap > 0 ? cap : DEFAULT_CAPACITY;

    const rawFile =
      options && Object.prototype.hasOwnProperty.call(options, "persistFile")
        ? options.persistFile
        : process.env.GEMINI_METRICS_FILE;
    this.#persistFile =
      typeof rawFile === "string" && rawFile.trim() ? path.resolve(rawFile.trim()) : null;

    if (this.#persistFile) {
      const loaded = readPersistedFile(this.#persistFile, this.#capacity);
      this.#rows = loaded.rows;
      this.#research = loaded.research;
      this.#persistedCount = loaded.rows.length;
      this.#warning = loaded.warning;
    }
  }

  recordResearch(action, result = {}) {
    if (!RESEARCH_ACTIONS_SET.has(action)) return;
    const completedReport = action === "report" && Boolean(result?.ok) && result?.phase === "completed";
    const errCode = result?.ok === false ? normalizeErrorCode(result?.error) : null;
    for (const target of [this.#research, ...(this.#persistFile ? [this.#pendingResearch] : [])]) {
      target.actions[action] += 1;
      if (completedReport) target.completed_reports += 1;
      if (errCode) target.errors[errCode] = (target.errors[errCode] || 0) + 1;
    }
    if (this.#persistFile && !this.#flushQueued) {
      this.#flushQueued = true;
      queueMicrotask(() => {
        void this.flush();
      });
    }
  }

  record(result = {}, attemptedReconnect = false) {
    const ok = Boolean(result?.ok);
    const cancelled = result?.error === "CANCELLED";
    const row = {
      id: crypto.randomBytes(8).toString("hex"),
      ok,
      cancelled,
      reconnect: Boolean(
        attemptedReconnect ||
          (Number.isFinite(result?.reconnect_count) && result.reconnect_count > 0) ||
          result?.error === "RECONNECT_FAILED"
      ),
    };

    if (ok || !cancelled) {
      row.model =
        normalizeModelAlias(result?.active_model ?? result?.requested_model ?? result?.model) ||
        "unknown";
      const rawThinking =
        typeof result?.thinking_level === "string"
          ? result.thinking_level.trim().toLowerCase()
          : "";
      row.thinking =
        THINKING_SET.has(rawThinking) && rawThinking !== "unknown"
          ? rawThinking
          : !rawThinking && (row.model === "helium" || row.model === "auto")
            ? "none"
            : "unknown";
      row.ui_mode = normalizeUiMode(result?.ui_mode) || "unknown";
      const rawTaskType =
        typeof result?.task_type === "string" ? result.task_type.trim().toLowerCase() : "";
      row.task_type = TASK_TYPES_SET.has(rawTaskType) ? rawTaskType : "general";
      row.cold_start =
        typeof result?.cold_start === "boolean"
          ? result.cold_start
          : isNonNegSafeInt(result?.timing?.browser_ready_ms) &&
            result.timing.browser_ready_ms > COLD_START_BROWSER_READY_MS;
      row.slow_response = Boolean(result?.slow_response || result?.had_slow_response);
      const failureStage = !ok
        ? normalizeFailureStage(result?.failure?.stage ?? result?.failure_stage)
        : null;
      const failureCause = !ok
        ? normalizeFailureCause(result?.failure?.cause ?? result?.failure_cause)
        : null;
      row.first_text_timeout = Boolean(
        !ok &&
          !cancelled &&
          result?.timing?.first_text_ms == null &&
          (result?.error === "TIMEOUT" ||
            ((failureStage === "waiting" || failureStage === "reconnecting") &&
              failureCause === "timeout"))
      );
      row.rate_limited = Boolean(
        !ok &&
          !cancelled &&
          (result?.wait_reason === "rate_limited" || result?.stream_diagnostics?.rate_limited)
      );
      row.stream_error = Boolean(
        !ok &&
          !cancelled &&
          !row.rate_limited &&
          (result?.wait_reason === "stream_error" ||
            result?.stream_diagnostics?.state === "http_error" ||
            result?.stream_diagnostics?.state === "network_failed")
      );
    }

    if (ok) {
      row.fast = result?.completion_method === "verified_actions";
      const pack = result?.context_packing;
      if (pack?.mode === "incremental") {
        row.reused = pack.reused_files?.length ?? 0;
        row.included = pack.included_files?.length ?? 0;
      }
      for (const key of STAGES) {
        const value = result?.timing?.[key];
        if (isNonNegSafeInt(value)) row[key] = value;
      }
      const overhead = row.total_ms - row.first_text_ms - row.generation_ms;
      if (isNonNegSafeInt(overhead)) row.overhead_ms = overhead;
    } else if (!cancelled) {
      row.failure_stage = normalizeFailureStage(result?.failure?.stage ?? result?.failure_stage);
      row.failure_cause = normalizeFailureCause(result?.failure?.cause ?? result?.failure_cause);
      row.error_code = normalizeErrorCode(result?.error ?? result?.failure?.error_code);
    }

    this.#rows.push(row);
    if (this.#rows.length > this.#capacity) this.#rows.shift();

    if (this.#persistFile) {
      this.#pendingRows.push(row);
      if (this.#pendingRows.length > this.#capacity) this.#pendingRows.shift();
      if (!this.#flushQueued) {
        this.#flushQueued = true;
        queueMicrotask(() => {
          void this.flush();
        });
      }
    }
  }

  flush() {
    if (!this.#persistFile) {
      return Promise.resolve({ ok: true, persisted_records: 0, warning: null });
    }
    const run = this.#flushChain.then(() => this.#flushOnce());
    this.#flushChain = run.catch(() => {});
    return run;
  }

  async #flushOnce() {
    this.#flushQueued = false;
    if (!this.#persistFile) {
      return { ok: true, persisted_records: 0, warning: null };
    }
    const lockDir = `${this.#persistFile}.lock`;
    let release = null;
    try {
      // The lock itself creates its parent directories, before the atomic write.
      assertPlainMetricsPath(this.#persistFile);
      release = await acquireDirectoryLock(lockDir, LOCK_WAIT_MS);
      if (!release) {
        this.#warning = "METRICS_WRITE_FAILED";
        return { ok: false, persisted_records: this.#persistedCount, warning: this.#warning };
      }
      const batch = this.#pendingRows.slice();
      const researchDelta = sanitizeResearchCounters(this.#pendingResearch);
      const onDisk = readPersistedFile(this.#persistFile, this.#capacity);
      const merged = mergeRows(onDisk.rows, batch, this.#capacity);
      const mergedResearch = addResearchCounters(onDisk.research, researchDelta);
      const payload = JSON.stringify({
        version: 1,
        capacity: this.#capacity,
        records: merged,
        research: mergedResearch,
      });
      writeFileAtomicSync(this.#persistFile, payload);
      const flushedIds = new Set(batch.map((r) => r.id));
      this.#pendingRows = this.#pendingRows.filter((r) => !flushedIds.has(r.id));
      this.#pendingResearch = emptyResearchCounters();
      this.#rows = mergeRows(merged, this.#pendingRows, this.#capacity);
      this.#research = mergedResearch;
      this.#persistedCount = merged.length;
      this.#warning = onDisk.warning;
      return { ok: true, persisted_records: this.#persistedCount, warning: this.#warning };
    } catch {
      this.#warning = "METRICS_WRITE_FAILED";
      return { ok: false, persisted_records: this.#persistedCount, warning: this.#warning };
    } finally {
      if (release) {
        await release().catch(() => {});
      }
    }
  }

  snapshot() {
    const rows = this.#rows;
    const done = rows.filter((r) => r.ok);
    const cancelled = rows.filter((r) => r.cancelled).length;
    const nonCancelled = rows.filter((r) => !r.cancelled);
    const failedRows = nonCancelled.filter((r) => !r.ok);
    // Queue rejection/expiry happens before a browser is probed. Filter at
    // aggregation time so historical rows keep their original failure counts.
    const startupRows = nonCancelled.filter(r => r.failure_stage !== "queued");
    const attempts = rows.filter((r) => !r.cancelled && r.reconnect).length;
    const recovered = done.filter((r) => r.reconnect).length;
    const sum = (key) => done.reduce((total, r) => total + (r[key] || 0), 0);
    const reused = sum("reused");
    const included = sum("included");

    const slowResponseRequests = nonCancelled.filter((r) => r.slow_response).length;
    const firstTextTimeoutRequests = nonCancelled.filter((r) => r.first_text_timeout).length;
    const rateLimitedRequests = nonCancelled.filter((r) => r.rate_limited).length;
    const streamErrorRequests = nonCancelled.filter((r) => r.stream_error).length;
    const resultCheckFailures = failedRows.filter((r) => r.error_code === "RESULT_CHECK_FAILED").length;
    const submissionUnconfirmedRequests = failedRows.filter((r) => r.error_code === "SUBMISSION_UNCONFIRMED").length;

    return {
      ok: true,
      capacity: this.#capacity,
      requests: rows.length,
      completed: done.length,
      failed: rows.length - done.length - cancelled,
      cancelled,
      success_rate: ratio(done.length, rows.length - cancelled),
      reconnect_requests: attempts,
      recovered,
      reconnect_success_rate: ratio(recovered, attempts),
      incremental: { reused, included, reuse_rate: ratio(reused, reused + included) },
      models: countBy(done, "model"),
      thinking: countBy(done, "thinking"),
      verified_actions: done.filter((r) => r.fast).length,
      timing: Object.fromEntries(
        [...STAGES, "overhead_ms"].map((key) => [
          key,
          percentiles(done.map((r) => r[key]).filter(Number.isFinite)),
        ])
      ),
      rates: {
        slow_response_requests: slowResponseRequests,
        slow_response_rate: ratio(slowResponseRequests, nonCancelled.length),
        first_text_timeout_requests: firstTextTimeoutRequests,
        first_text_timeout_rate: ratio(firstTextTimeoutRequests, nonCancelled.length),
        rate_limited_requests: rateLimitedRequests,
        rate_limited_rate: ratio(rateLimitedRequests, nonCancelled.length),
        stream_error_requests: streamErrorRequests,
        stream_error_rate: ratio(streamErrorRequests, nonCancelled.length),
        result_check_failures: resultCheckFailures,
        result_check_failure_rate: ratio(resultCheckFailures, nonCancelled.length),
        submission_unconfirmed_requests: submissionUnconfirmedRequests,
        submission_unconfirmed_rate: ratio(submissionUnconfirmedRequests, nonCancelled.length),
      },
      startup: {
        cold: summarizeStartupGroup(startupRows.filter((r) => r.cold_start)),
        warm: summarizeStartupGroup(startupRows.filter((r) => !r.cold_start)),
      },
      breakdowns: {
        by_model: summarizeByDimension(nonCancelled, "model"),
        by_thinking: summarizeByDimension(nonCancelled, "thinking"),
        by_ui_mode: summarizeByDimension(nonCancelled, "ui_mode"),
        by_task_type: summarizeByDimension(nonCancelled, "task_type"),
      },
      failures: {
        by_stage: countBy(failedRows, "failure_stage"),
        by_cause: countBy(failedRows, "failure_cause"),
        by_error: countBy(failedRows, "error_code"),
      },
      research: sanitizeResearchCounters(this.#research),
      persistence: {
        enabled: Boolean(this.#persistFile),
        persisted_records: this.#persistedCount,
        warning: this.#warning,
      },
    };
  }
}
