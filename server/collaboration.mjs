import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { createHash } from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { geminiPath } from "./browser-safety.mjs";

const runFile = promisify(execFile);

export function fingerprint(value) {
  return createHash("sha256").update(value).digest("hex");
}

// A branch name alone is ambiguous across clones and worktrees. Detached
// checkouts use their commit instead. Never pass a branch name as a git option.
export async function projectSession(root, key = "default") {
  try {
    if (!path.isAbsolute(root)) throw new Error();
    const cwd = fs.realpathSync.native(root);
    const git = async (...args) => (await runFile("git", ["-C", cwd, ...args], {
      encoding: "utf8", windowsHide: true, timeout: 3000,
    })).stdout.trimEnd();
    const top = fs.realpathSync.native(await git("rev-parse", "--show-toplevel"));
    if (path.relative(top, cwd)) throw new Error();
    let ref;
    try { ref = await git("symbolic-ref", "--quiet", "HEAD"); }
    catch (err) {
      if (err.code !== 1) throw err;
      ref = await git("rev-parse", "--verify", "HEAD");
    }
    if (!ref) throw new Error();
    const identity = process.platform === "win32" ? top.toLowerCase() : top;
    const scope = fingerprint(JSON.stringify([identity, ref]));
    const id = fingerprint(JSON.stringify([identity, ref, key]));
    const defaultKey = key === "default"
      ? "project:" + id
      : "project:" + fingerprint(JSON.stringify([identity, ref, "default"]));
    return { root: top, key: "project:" + id, scope, defaultKey };
  } catch {
    throw new Error("INVALID_PROJECT_ROOT");
  }
}

export async function checkProject(project, key) {
  if (project && (await projectSession(project.root, key)).key !== project.key) throw new Error("PROJECT_CHANGED");
}

// Finish resolving a project's requests in FIFO order before tab admission.
// An unrelated worktree and non-project calls never wait on this chain.
const resolving = new Map();
export async function scopeRequest(args) {
  if (args.project_root === undefined) {
    if (/^project:[a-f0-9]{64}$/.test(args.session_key)) throw new Error("RESERVED_SESSION_KEY");
    return { ...args, project: null, storageKey: args.session_key };
  }
  if (args.conversation_url) throw new Error("PROJECT_URL_CONFLICT");
  const key = args.session_key || "default";
  let root;
  try {
    if (!path.isAbsolute(args.project_root)) throw new Error();
    root = fs.realpathSync.native(args.project_root);
  } catch {
    throw new Error("INVALID_PROJECT_ROOT");
  }
  const identity = process.platform === "win32" ? root.toLowerCase() : root;
  const prior = resolving.get(identity) ?? Promise.resolve();
  const pending = prior.then(() => projectSession(root, key));
  const done = pending.catch(() => {});
  resolving.set(identity, done);
  try {
    const project = await pending;
    return { ...args, project, storageKey: project.key, session_key: key };
  } finally {
    if (resolving.get(identity) === done) resolving.delete(identity);
  }
}

// Only the most recent successful exchange can establish a baseline. Never
// persist prompts, responses, file paths, or contents in this cache.
const recent = new Map();
const turnHash = text => fingerprint(String(text || "").replace(/\r\n/g, "\n"));

export function rememberContext(key, result, composed) {
  if (!key) return;
  recent.delete(key);
  if (!result.ok || result.session_warning || !result.response_count ||
      !composed.fingerprints.size || !geminiPath(result.conversation_url)) return;
  if (recent.size >= 64) recent.delete(recent.keys().next().value);
  recent.set(key, {
    route: geminiPath(result.conversation_url), count: result.response_count,
    prompt: turnHash(composed.finalPrompt), answer: turnHash(result.response),
    files: composed.fingerprints,
  });
}

export function previousContext(key, url, before) {
  const entry = recent.get(key);
  if (!entry || entry.route !== geminiPath(url) || entry.count !== before.count ||
      before.userCount !== before.count || entry.prompt !== turnHash(before.turns?.at(-1)?.user) ||
      entry.answer !== turnHash(before.text)) return undefined;
  return entry.files;
}
