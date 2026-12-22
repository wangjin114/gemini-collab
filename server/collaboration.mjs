import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { geminiPath } from "./browser-safety.mjs";

export function fingerprint(value) {
  return createHash("sha256").update(value).digest("hex");
}

// A branch name alone is ambiguous across clones and worktrees. Detached
// checkouts use their commit instead. Never pass a branch name as a git option.
export function projectSession(root, key = "default") {
  try {
    if (!path.isAbsolute(root)) throw new Error();
    const cwd = fs.realpathSync.native(root);
    const git = (...args) => execFileSync("git", ["-C", cwd, ...args], {
      encoding: "utf8", stdio: ["ignore", "pipe", "ignore"], windowsHide: true, timeout: 3000,
    }).trimEnd();
    const top = fs.realpathSync.native(git("rev-parse", "--show-toplevel"));
    if (path.relative(top, cwd)) throw new Error();
    let ref;
    try { ref = git("symbolic-ref", "--quiet", "HEAD"); }
    catch { ref = git("rev-parse", "--verify", "HEAD"); }
    if (!ref) throw new Error();
    const identity = process.platform === "win32" ? top.toLowerCase() : top;
    const id = fingerprint(JSON.stringify([identity, ref, key]));
    return { root: top, key: "project:" + id };
  } catch {
    throw new Error("INVALID_PROJECT_ROOT");
  }
}

export function checkProject(project, key) {
  if (project && projectSession(project.root, key).key !== project.key) throw new Error("PROJECT_CHANGED");
}

export function scopeRequest(args) {
  if (args.project_root === undefined) {
    if (/^project:[a-f0-9]{64}$/.test(args.session_key)) throw new Error("RESERVED_SESSION_KEY");
    return { ...args, project: null, storageKey: args.session_key };
  }
  if (args.conversation_url) throw new Error("PROJECT_URL_CONFLICT");
  const key = args.session_key || "default";
  const project = projectSession(args.project_root, key);
  return { ...args, project, storageKey: project.key, session_key: key };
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
