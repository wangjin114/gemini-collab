import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { execFileSync } from "node:child_process";
import * as pack from "../context-packer.mjs";
import { scopeRequest, checkProject, rememberContext, previousContext } from "../collaboration.mjs";

function fixture(t) {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "collab-project-"));
  t.after(() => fs.rmSync(tmp, { recursive: true, force: true }));
  const root = fs.realpathSync(tmp);
  const write = (name, text) => {
    const file = path.join(root, name);
    fs.writeFileSync(file, text);
    return file;
  };
  const git = (...args) => execFileSync("git", args, { cwd: root, windowsHide: true });
  return { root, write, git };
}

test("smart file budget favors a named source, deduplicates it, and counts framing", t => {
  const { write } = fixture(t);
  const other = write("other.js", "x".repeat(4096));
  const wanted = write("queue.js", "const queue = [];");
  const res = pack.buildComposedPrompt({ prompt: "Review queue.js", contextFiles: [other, wanted, wanted],
    contextMode: "smart", budget: 1000 });
  assert.equal(res.includedFiles[0].path, wanted);
  assert.equal(res.finalPrompt.split("const queue = [];").length, 2);
  assert.ok(res.finalPrompt.split("\n\n--- Task ---")[0].length <= 1000);
  assert.ok(res.includedFiles.at(-1).truncated);
});

test("smart selection favors files already in the explicit diff and never walks the directory", t => {
  const { write, git, root } = fixture(t);
  git("init", "-q");
  const other = write("large.js", "x".repeat(4000));
  const edited = write("edit.js", "changed");
  write("neighbor.txt", "unrequested data");
  git("add", "edit.js");
  const res = pack.buildComposedPrompt({ prompt: "check changes", contextFiles: [other, edited],
    gitDiff: { cwd: root, mode: "staged" }, contextMode: "smart", budget: 1000 });
  assert.equal(res.includedFiles[0].path, edited);
  assert.doesNotMatch(res.finalPrompt, /unrequested data/);
});

test("only unchanged, fully sent ranges are reusable, and edits send replacement text", t => {
  const { write } = fixture(t);
  const file = write("x.js", "first line\nsecond line");
  const opts = { prompt: "check", contextFiles: [file + ":1-1"], contextMode: "incremental" };
  const first = pack.buildComposedPrompt(opts);
  const same = pack.buildComposedPrompt({ ...opts, previous: first.fingerprints });
  assert.doesNotMatch(same.finalPrompt, /first line/);
  assert.equal(same.reusedFiles.length, 1);
  assert.match(pack.buildComposedPrompt({ ...opts, contextFiles: [file + ":2-2"],
    previous: first.fingerprints }).finalPrompt, /second line/);
  write("x.js", "new first line");
  assert.match(pack.buildComposedPrompt({ ...opts, previous: same.fingerprints }).finalPrompt, /new first line/);
  write("x.js", "y".repeat(4000));
  const truncated = pack.buildComposedPrompt({ ...opts, budget: 1000 });
  assert.equal(truncated.fingerprints.size, 0);
  assert.equal(pack.buildComposedPrompt({ ...opts, previous: truncated.fingerprints }).includedFiles.length, 1);
});

test("project packing confines paths, masks local roots and redacts inline instructions", t => {
  const a = fixture(t), b = fixture(t);
  a.write("ok.js", "allowed");
  const outside = b.write("outside.js", "OUTSIDE_MARKER");
  const secret = a.write(".env", "PRIVATE_MARKER");
  const res = pack.buildComposedPrompt({ prompt: "question", contextFiles: ["ok.js", outside, secret],
    projectRoot: a.root, customTemplate: 'Explain carefully. {"password":"template_secret"}' });
  assert.match(res.finalPrompt, /Explain carefully/);
  assert.match(res.finalPrompt, /allowed/);
  assert.doesNotMatch(res.finalPrompt, /template_secret|OUTSIDE_MARKER|PRIVATE_MARKER/);
  assert.equal(res.finalPrompt.includes(a.root), false);
  assert.equal(res.skippedFiles.length, 2);
  assert.equal(pack.validateAttachments([outside], a.root).valid.length, 0);
});

test("structured review accepts fenced JSON and rejects missing fixes", () => {
  const review = { summary: "one finding", findings: [
    { file: "a.js", line: 3, severity: "high", issue: "bad default", fix: "use zero" },
  ] };
  assert.deepEqual(pack.parseReview("~~~json\n" + JSON.stringify(review) + "\n~~~"), review);
  assert.deepEqual(pack.parseReview(JSON.stringify({ summary: "clean", findings: [] })).findings, []);
  delete review.findings[0].fix;
  assert.equal(pack.parseReview(JSON.stringify(review)), null);
  assert.equal(pack.parseReview("not JSON"), null);
});

test("project keys isolate repositories, branches and task names and detect a queued checkout change", t => {
  const a = fixture(t), b = fixture(t);
  const args = { project_root: a.root, session_key: "review" };
  assert.throws(() => scopeRequest(args), /INVALID_PROJECT_ROOT/);
  for (const f of [a, b]) f.git("init", "-q", "-b", "main");
  const current = scopeRequest(args);
  assert.equal(scopeRequest(args).storageKey, current.storageKey);
  assert.notEqual(scopeRequest({ ...args, project_root: b.root }).storageKey, current.storageKey);
  assert.notEqual(scopeRequest({ ...args, session_key: "test" }).storageKey, current.storageKey);
  assert.equal(scopeRequest({ project_root: a.root }).session_key, "default");
  assert.equal(scopeRequest({ session_key: "review" }).storageKey, "review");
  assert.throws(() => scopeRequest({ session_key: current.storageKey }), /RESERVED_SESSION_KEY/);
  assert.throws(() => scopeRequest({ ...args, conversation_url: "https://gemini.google.com/app/a" }), /PROJECT_URL_CONFLICT/);
  a.git("symbolic-ref", "HEAD", "refs/heads/other");
  assert.notEqual(scopeRequest(args).storageKey, current.storageKey);
  assert.throws(() => checkProject(current.project, args.session_key), /PROJECT_CHANGED/);
});

test("project packing blocks directory junction escapes and unrelated git diffs", t => {
  const a = fixture(t), b = fixture(t);
  b.write("private.js", "do not include");
  fs.symlinkSync(b.root, path.join(a.root, "linked"), "junction");
  const res = pack.buildComposedPrompt({ prompt: "review", projectRoot: a.root,
    contextFiles: ["linked/private.js"], gitDiff: { cwd: b.root } });
  assert.equal(res.skippedFiles.length, 1);
  assert.match(res.gitDiffSummary.error, /project_root/);
  assert.doesNotMatch(res.finalPrompt, /do not include/);
});

test("reuse requires exact previous prompt, reply, session, URL and count, and a successful write", t => {
  const file = fixture(t).write("demo.py", "if ok:\n  run()");
  const packed = pack.buildComposedPrompt({ prompt: "audit", contextMode: "incremental", contextFiles: [file] });
  const url = "https://gemini.google.com/app/abc";
  const result = { ok: true, conversation_url: url, response_count: 2, response: "fine" };
  const before = { count: 2, userCount: 2, turns: [{ user: packed.finalPrompt }], text: "fine" };
  rememberContext("s", result, packed);
  assert.equal(previousContext("s", url, before)?.size, 1);
  assert.equal(previousContext("other", url, before), undefined);
  assert.equal(previousContext("s", url + "1", before), undefined);
  for (const change of [{ count: 3 }, { userCount: 3 }, { text: "edited" },
    { turns: [{ user: packed.finalPrompt.replace("  run()", "run()") }] }]) {
    assert.equal(previousContext("s", url, { ...before, ...change }), undefined);
  }
  for (const change of [{ ok: false }, { session_warning: "SESSION_CHANGED" }]) {
    rememberContext("s", { ...result, ...change }, packed);
    assert.equal(previousContext("s", url, before), undefined);
  }
});

test("two-turn review replaces edited files, keeps verified ones and reports a smaller prompt", t => {
  const { root, write } = fixture(t);
  write("helper.js", "export const limit = 1;\n".repeat(120));
  write("main.js", "const current = 1;");
  const opts = { prompt: "Check main.js", projectRoot: root, contextMode: "incremental",
    preset: "review_structured", contextFiles: ["main.js", "helper.js"] };
  const first = pack.buildComposedPrompt(opts);
  const url = "https://gemini.google.com/app/review";
  const reply = JSON.stringify({ summary: "ok", findings: [] });
  rememberContext("two", { ok: true, conversation_url: url, response: reply, response_count: 1 }, first);
  write("main.js", "const current = 2;");
  const previous = previousContext("two", url, { count: 1, userCount: 1, text: reply,
    turns: [{ user: first.finalPrompt.replace(/\n/g, "\r\n") }] });
  const next = pack.buildComposedPrompt({ ...opts, previous });
  assert.equal(next.includedFiles.length, 1);
  assert.equal(next.reusedFiles.length, 1);
  assert.ok(next.contextChars < first.contextChars);
  assert.match(next.finalPrompt, /const current = 2;/);
  assert.match(next.finalPrompt, /Unchanged from earlier context: helper.js/);
  assert.doesNotMatch(next.finalPrompt, /export const limit/);
  assert.match(next.finalPrompt, /"findings"/);
  assert.equal(pack.buildComposedPrompt({ ...opts, contextMode: "full", previous }).includedFiles.length, 2);
});
