import { fork } from "node:child_process";
import { randomUUID } from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { validateSafeHtmlPath } from "./context-packer.mjs";
import { buildQuotaReport, writeQuotaDashboardHtml } from "./quota.mjs";
import { batchTotals } from "./batch.mjs";
import { hasCandidateDiskTask } from "./task-recovery.mjs";

// Names select fixed profiles, never arbitrary paths, endpoints or credentials.
const base = path.join(os.homedir(), ".gemini", "collab-accounts");
const fail = error => ({ ok: false, error });
export const isAccountWorker = process.argv[2] === "--account-worker" && typeof process.send === "function";

export function accountCatalog(port, browser, config = process.env.GEMINI_ACCOUNTS) {
  const primary = { account: "default", port, browser };
  const accounts = [primary];
  const invalid = { ...fail("INVALID_ACCOUNT_CONFIG"), accounts: [primary] };
  const custom = config?.trim();
  const specs = custom ? custom.split(",") : [1, 2, 3]
    .filter(i => port >= 1023 && port + i <= 65535)
    .map(i => "account" + (i + 1) + ":" + (port + i));
  if (specs.length > 7) return invalid;
  for (const spec of specs) {
    const match = /^([a-z][a-z0-9_-]{0,31}):([1-9]\d{3,4})(?::(edge|chrome))?$/.exec(spec.trim());
    if (!match) return invalid;
    const [, account, value, brand = browser] = match;
    const candidate = Number(value);
    if (candidate < 1024 || candidate > 65535 || /^(con|prn|aux|nul|com\d|lpt\d)$/.test(account) ||
        accounts.some(a => a.account === account || a.port === candidate)) return invalid;
    accounts.push({ account, port: candidate, browser: brand });
  }
  return { ok: true, accounts };
}

function canonical(p) {
  const parts = [];
  let current = path.resolve(p);
  while (!fs.existsSync(current)) {
    parts.unshift(path.basename(current));
    const parent = path.dirname(current);
    if (parent === current) throw new Error();
    current = parent;
  }
  return path.join(fs.realpathSync.native(current), ...parts);
}

function within(parent, target) {
  const relative = path.relative(parent, target);
  return !path.isAbsolute(relative) && relative !== ".." && !relative.startsWith(".." + path.sep);
}

// Check both sides of any explicit default path before a worker reads even
// its recovery markers. Never inherit a shared session/profile/metrics path.
function accountEnv({ account, port, browser }) {
  const dir = path.join(base, account, browser);
  const profile = path.join(dir, "profile");
  const sessions = path.join(dir, "sessions.json");
  const metrics = path.join(dir, "metrics.json");
  for (let p = profile; ; p = path.dirname(p)) {
    const st = fs.lstatSync(p, { throwIfNoEntry: false });
    if (st && (!st.isDirectory() || st.isSymbolicLink())) throw new Error();
    if (p === path.dirname(p)) break;
  }
  const root = canonical(base);
  for (const value of [process.env.GEMINI_BROWSER_PROFILE || process.env.GEMINI_EDGE_PROFILE,
    process.env.GEMINI_EDGE_SESSIONS_FILE, process.env.GEMINI_METRICS_FILE]) {
    if (!value?.trim()) continue;
    const target = canonical(value.trim());
    if (within(root, target) || within(target, root)) throw new Error();
  }
  for (const p of [sessions, metrics, sessions + ".tasks", sessions + ".history", sessions + ".lock", metrics + ".lock"]) {
    const st = fs.lstatSync(p, { throwIfNoEntry: false });
    if (st && (st.isSymbolicLink() || (p.endsWith(".json") && (!st.isFile() || st.nlink !== 1)))) throw new Error();
  }
  const env = { ...process.env };
  // Windows treats environment names case-insensitively even when Node
  // serializes a plain object with more than one spelling of the same key.
  for (const key of Object.keys(env)) {
    if (/^GEMINI_(ACCOUNTS|BROWSER|(?:BROWSER|EDGE)_(PORT|PROFILE)|EDGE_SESSIONS_FILE|METRICS_FILE)$/i.test(key)) delete env[key];
  }
  return {
    ...env, GEMINI_BROWSER: browser, GEMINI_BROWSER_PORT: String(port),
    GEMINI_BROWSER_PROFILE: profile, GEMINI_EDGE_SESSIONS_FILE: sessions,
    GEMINI_METRICS_FILE: process.env.GEMINI_METRICS_FILE?.trim() ? metrics : "",
  };
}

const interrupted = () => ({
  ...fail("ACCOUNT_WORKER_INTERRUPTED"),
  message: "Submission may have succeeded. Check this account's history before retrying. No automatic replay.",
});

// One long-lived Node process per additional account. Never mutate the
// parent's environment or share queues, task maps, browser caches or plans.
function startWorker(env, remove) {
  const child = fork(new URL("./index.mjs", import.meta.url), ["--account-worker"], {
    env, execArgv: [], windowsHide: true, stdio: ["ignore", "ignore", "ignore", "ipc"],
  });
  const pending = new Map();
  let seq = 0;
  const closed = new Promise(resolve => child.once("exit", resolve));
  function lost() {
    remove(child);
    for (const item of pending.values()) item.resolve(interrupted());
    pending.clear();
  }
  child.on("error", () => {
    if (child.connected) child.disconnect();
    lost();
  });
  child.once("exit", lost);
  child.once("disconnect", lost);
  child.on("message", ({ id, notification, result }) => {
    const item = pending.get(id);
    if (!item) return;
    if (notification) {
      void item.notify?.(notification).catch(() => {});
      return;
    }
    pending.delete(id);
    item.resolve(result);
  });
  return {
    child,
    call(name, args, token, notify) {
      if (!child.connected) return Promise.resolve(interrupted());
      return new Promise(resolve => {
        const id = ++seq;
        pending.set(id, { resolve, notify });
        const failed = () => {
          pending.delete(id);
          resolve(interrupted());
        };
        try {
          child.send({ id, name, args, token }, err => { if (err) failed(); });
        } catch { failed(); }
      });
    },
    async close() {
      if (child.connected) child.disconnect();
      const timer = setTimeout(() => child.kill(), 5000);
      try { await closed; } finally { clearTimeout(timer); }
    },
  };
}

// Merge only the bounded batch summaries. Replies stay in the owning process
// until a caller asks for one specific task. Never retry a missing fragment.
function mergeBatch(batch_id, batch_size, parts) {
  const tasks = [], errors = [];
  for (const { account, result } of parts) {
    if (!result.tasks) errors.push({ account, error: result.error });
    else for (const task of result.tasks) tasks.push({ ...task, account });
  }
  tasks.sort((a, b) => a.batch_index - b.batch_index);
  const summary = { ...batchTotals(tasks), batch_id, batch_size, tasks };
  if (errors.length || tasks.length !== batch_size) {
    return { ...summary, ok: false, partial: true, error: "BATCH_INCOMPLETE", errors,
      status: summary.status === "completed" ? "failed" : summary.status,
      message: "Some account results are unavailable. Check the listed tasks and original chats before retrying." };
  }
  return summary;
}

export class AccountRouter {
  #workers = new Map();
  #stopped = false;

  constructor(catalog, local, prepareBatch) {
    this.catalog = catalog;
    this.local = local;
    this.prepareBatch = prepareBatch;
  }

  async #run(entry, name, args, token, notify) {
    if (this.#stopped) return interrupted();
    if (entry.account === "default") return this.local(name, args, token, notify);
    if (name === "gemini_web_launch" && args.browser !== undefined) {
      if (!["auto", "chrome", "edge"].includes(args.browser)) return fail("INVALID_BROWSER");
      if (args.browser !== "auto" && args.browser !== entry.browser) return fail("BROWSER_BRAND_MISMATCH");
      args.browser = entry.browser;
    }
    let env;
    try { env = accountEnv(entry); } catch { return fail("UNSAFE_ACCOUNT_STORAGE"); }
    let worker = this.#workers.get(entry.account);
    if (!worker) {
      try {
        worker = startWorker(env, child => {
          if (this.#workers.get(entry.account)?.child === child) this.#workers.delete(entry.account);
        });
      } catch { return fail("ACCOUNT_WORKER_UNAVAILABLE"); }
      this.#workers.set(entry.account, worker);
    }
    return worker.call(name, args, token, notify);
  }

  async #runParts(groups, name, token, notify) {
    // Each process counts from one. MCP progress must increase across the
    // entire request, even when several profiles report progress together.
    let seq = 0;
    return Promise.all(groups.map(async ({ entry, args }) => {
      const { account } = entry;
      const report = notify && (event => notify({
        ...event, params: { ...event.params, progress: ++seq, message: account + " " + event.params.message },
      }));
      const result = await this.#run(entry, name, args, token, report);
      return { account, result };
    }));
  }

  async #startBatch(input, token, notify) {
    if (input.account !== undefined || input.tasks.some(t => typeof t?.account !== "string")) return fail("INVALID_BATCH");
    if (!this.catalog.ok) return fail("INVALID_ACCOUNT_CONFIG");
    const entries = input.tasks.map(t => this.catalog.accounts.find(a => a.account === t.account));
    if (entries.includes(undefined)) return fail("UNKNOWN_ACCOUNT");
    const tasks = input.tasks.map(({ account, ...task }) => task);
    const checked = await this.prepareBatch({ ...input, tasks });
    if (!checked.prepared) return checked;
    const owners = new Map(tasks.map((t, i) => [t.id, entries[i]]));
    const groups = new Map();
    const batch_id = "gwb_" + randomUUID();
    for (const [index, item] of checked.prepared.entries()) {
      const entry = entries[index];
      if (item.meta.depends_on.some(id => owners.get(id) !== entry)) return fail("CROSS_ACCOUNT_DEPENDENCY");
      if (!groups.has(entry)) {
        if (entry.account !== "default") {
          try { accountEnv(entry); } catch { return fail("UNSAFE_ACCOUNT_STORAGE"); }
        }
        groups.set(entry, []);
      }
      Object.assign(item.meta, { batch_id, batch_index: index + 1, batch_size: tasks.length });
      groups.get(entry).push(item);
    }
    // Complete schema, project, dependency and storage checks before dispatch.
    // Runtime failures on one browser must not resend another account's work.
    const parts = await this.#runParts([...groups].map(([entry, prepared]) => ({
      entry, args: { prepared, wait_seconds: input.wait_seconds },
    })), "internal:batch_part", token, notify);
    if (parts.length === 1) return { ...parts[0].result, account: parts[0].account };
    return mergeBatch(batch_id, tasks.length, parts);
  }

  async #tasks(name, input, token, notify) {
    const { account, task_id, batch_id, all_accounts = false, ...options } = input;
    const cancel = name === "gemini_web_task_cancel";
    const id = task_id !== undefined ? task_id : batch_id;
    const hasId = id !== undefined;
    if (task_id !== undefined && batch_id !== undefined) return fail("AMBIGUOUS_TASK_ID");
    if ((hasId && (typeof id !== "string" || !id.trim())) ||
        (cancel && (!hasId || input.all_accounts !== undefined)) ||
        typeof all_accounts !== "boolean" || (all_accounts && (account !== undefined || hasId)) ||
        Object.keys(options).some(k => cancel || k !== "wait_seconds")) return fail("INVALID_TASK_REQUEST");
    const args = { task_id, batch_id, ...options };
    if (account !== undefined || (!hasId && !all_accounts)) {
      const entry = this.catalog.accounts.find(a => a.account === (account === undefined ? "default" : account));
      if (!entry) return fail(this.catalog.ok ? "UNKNOWN_ACCOUNT" : "INVALID_ACCOUNT_CONFIG");
      const result = await this.#run(entry, name, args, token, notify);
      return account === undefined ? result : { ...result, account };
    }
    // Discover ownership using IDs only, never by sending cancel or fetching
    // reply bodies speculatively. Inactive profiles may have recovery markers or terminal history.
    const refs = await Promise.all(this.catalog.accounts.map(async entry => {
      if (entry.account !== "default" && !this.#workers.has(entry.account)) {
        try {
          if (!hasCandidateDiskTask(accountEnv(entry).GEMINI_EDGE_SESSIONS_FILE, { task_id, batch_id })) {
            return { entry, tasks: [] };
          }
        } catch { return { entry, error: "UNSAFE_ACCOUNT_STORAGE" }; }
      }
      const result = await this.#run(entry, "internal:task_refs", { task_id, batch_id });
      return { entry, tasks: result.tasks, error: result.error };
    }));
    const matches = refs.filter(r => r.tasks?.length);
    const errors = refs.filter(r => r.error).map(r => ({ account: r.entry.account, error: r.error }));
    if (all_accounts) {
      const tasks = matches.flatMap(r => r.tasks.map(t => ({ ...t, account: r.entry.account })));
      tasks.sort((a, b) => b.created_at.localeCompare(a.created_at));
      return { ok: true, tasks, running_count: tasks.filter(t => t.status === "running").length,
        queued_count: tasks.filter(t => t.status === "queued").length, ...(errors.length && { partial: true, errors }),
        ...(!this.catalog.ok && { config_warning: "INVALID_ACCOUNT_CONFIG" }) };
    }
    if (!matches.length) return { ...fail(task_id ? "TASK_NOT_FOUND" : "BATCH_NOT_FOUND"),
      ...(errors.length && { errors }),
      message: "No matching task in this MCP server. Check the original server or read the original account's chat using session_key or conversation_url. Do not resend automatically." };
    if (task_id && matches.length !== 1) return fail("AMBIGUOUS_TASK_ID");
    if (matches.length === 1) {
      const { entry } = matches[0];
      const result = await this.#run(entry, name, args, token, notify);
      if (batch_id && result.partial && result.status !== "interrupted") {
        return mergeBatch(batch_id, result.batch_size, [{ account: entry.account, result }]);
      }
      return { ...result, account: entry.account };
    }
    const size = matches[0].tasks[0].batch_size;
    const items = matches.flatMap(r => r.tasks);
    if (items.some(t => t.batch_size !== size) || new Set(items.map(t => t.batch_index)).size !== items.length) {
      return fail("AMBIGUOUS_TASK_ID");
    }
    const parts = await this.#runParts(matches.map(({ entry }) => ({ entry, args })), name, token, notify);
    return mergeBatch(batch_id, size, parts);
  }

  async call(name, input, token, notify) {
    if (name === "gemini_web_task_status" || name === "gemini_web_task_cancel") {
      return this.#tasks(name, input, token, notify);
    }
    if (name === "gemini_web_batch_start" && Array.isArray(input.tasks) &&
        input.tasks.some(t => t?.account !== undefined)) return this.#startBatch(input, token, notify);
    if (name === "gemini_web_accounts") {
      if (Object.keys(input).some(k => k !== "probe") ||
          (input.probe !== undefined && typeof input.probe !== "boolean")) return fail("INVALID_ACCOUNT_REQUEST");
      if (!input.probe || !this.catalog.ok) return this.catalog;
      const accounts = await Promise.all(this.catalog.accounts.map(async entry => {
        const state = await this.#run(entry, "gemini_web_status", {});
        return {
          ...entry, ready: state.ready === true, state: state.state, logged_in: state.logged_in ?? null,
          browser_running: state.browser_running ?? null, error: state.error,
          running_tasks: state.running_tasks, queued_tasks: state.queued_tasks,
        };
      }));
      return { ok: true, accounts };
    }
    if (name === "gemini_web_quota") {
      const allowed = new Set(["account", "all_accounts", "refresh", "output_html"]);
      if (
        Object.keys(input).some(k => !allowed.has(k)) ||
        (input.all_accounts !== undefined && typeof input.all_accounts !== "boolean") ||
        (input.refresh !== undefined && typeof input.refresh !== "boolean") ||
        (input.output_html !== undefined && typeof input.output_html !== "string")
      ) return fail("INVALID_QUOTA_REQUEST");
      let htmlPath = null;
      if (input.output_html !== undefined) {
        try { htmlPath = validateSafeHtmlPath(input.output_html); }
        catch { return fail("INVALID_QUOTA_HTML_PATH"); }
      }
      if (input.account !== undefined) {
        if (input.account !== "default" && !this.catalog.ok) return fail("INVALID_ACCOUNT_CONFIG");
        const entry = this.catalog.accounts.find(a => a.account === input.account);
        if (!entry) return fail("UNKNOWN_ACCOUNT");
        const raw = await this.#run(entry, "gemini_web_quota", { refresh: Boolean(input.refresh) }, token, notify);
        const report = buildQuotaReport([{ ...entry, ...raw, account: entry.account, port: entry.port, browser: entry.browser }]);
        if (htmlPath) {
          try { report.html_saved = writeQuotaDashboardHtml(htmlPath, report); }
          catch { return fail("INVALID_QUOTA_HTML_PATH"); }
        }
        return { ...report, account: entry.account };
      }
      const targets = input.all_accounts === false ? [this.catalog.accounts[0]] : this.catalog.accounts;
      const entries = await Promise.all(targets.map(async entry => {
        const raw = await this.#run(entry, "gemini_web_quota", { refresh: Boolean(input.refresh) }, token, notify);
        return { ...entry, ...raw, account: entry.account, port: entry.port, browser: entry.browser };
      }));
      const report = buildQuotaReport(entries);
      if (!this.catalog.ok) report.config_warning = "INVALID_ACCOUNT_CONFIG";
      if (htmlPath) {
        try { report.html_saved = writeQuotaDashboardHtml(htmlPath, report); }
        catch { return fail("INVALID_QUOTA_HTML_PATH"); }
      }
      return report;
    }
    const { account = "default", ...args } = input;
    if (account !== "default" && !this.catalog.ok) return fail("INVALID_ACCOUNT_CONFIG");
    const entry = this.catalog.accounts.find(a => a.account === account);
    if (!entry) return fail("UNKNOWN_ACCOUNT");
    const result = await this.#run(entry, name, args, token, notify);
    if (account !== "default") {
      const hint = 'Call gemini_web_launch with account "' + account + '" and sign in inside its dedicated window.';
      if (name === "gemini_web_status" && result.browser_running === false) result.next_step = hint;
      if (name === "gemini_web_doctor" && result.checks?.cdp_endpoint?.ok === false) {
        result.recommendations = result.recommendations.map(r => r.includes("launch-gemini-browser.ps1") ? hint : r);
      }
    }
    return input.account === undefined ? result : { ...result, account };
  }

  async close() {
    this.#stopped = true;
    await Promise.allSettled([...this.#workers.values()].map(w => w.close()));
  }
}

export function serveAccountWorker(local, shutdown) {
  if (!process.connected) return void shutdown();
  const send = data => {
    if (process.connected) process.send(data, err => { if (err) void shutdown(); });
  };
  process.once("disconnect", shutdown);
  process.on("message", async ({ id, name, args, token }) => {
    const result = await local(name, args, token, async notification => send({ id, notification }));
    send({ id, result });
  });
}
