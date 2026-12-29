import test from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

const root = fileURLToPath(new URL("../", import.meta.url));
const shell = process.env.INSTALL_TEST_SHELL || "powershell.exe";
const options = { windowsHide: true, encoding: "utf8", timeout: 120000 };
const read = file => fs.readFileSync(file, "utf8");
const json = file => JSON.parse(read(file));

test("Windows install, upgrade, preserved configuration and rollback", { skip: process.platform !== "win32" }, t => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "collab-install-"));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true, maxRetries: 4 }));
  const target = path.join(dir, "plugin [test]");
  const state = path.join(dir, ".plugin [test].upgrade");
  const config = path.join(target, "mcp_config.json");
  const manifest = path.join(target, "plugin.json");
  const rules = path.join(target, "rules", "AGENTS.local.md");
  function run(dest, args = [], env = {}, cwd = root) {
    // Windows treats names case-insensitively. Avoid competing NPM_CONFIG_CACHE
    // entries when the negative test deliberately supplies an empty cache.
    const overrides = new Set(Object.keys(env).map(key => key.toLowerCase()));
    const inherited = Object.entries(process.env).filter(([key]) => !overrides.has(key.toLowerCase()));
    const r = spawnSync(shell, ["-NoProfile", "-ExecutionPolicy", "Bypass", "-File",
      path.join(root, "install.ps1"), "-InstallDir", dest, ...args],
      { ...options, cwd, env: { ...Object.fromEntries(inherited), ...env } });
    assert.ifError(r.error);
    return r;
  }
  function ok(args) {
    const r = run(target, args);
    assert.equal(r.status, 0, r.stdout + r.stderr);
  }
  ok();
  const version = json(path.join(root, "plugin.json")).version;
  assert.equal(json(manifest).version, version);
  const cfg = json(config);
  assert.equal(fs.realpathSync.native(cfg.mcpServers.edge.args[0]),
    fs.realpathSync.native(path.join(target, "server", "index.mjs")));
  cfg.mcpServers.extra = { args: ["one"], nested: { a: { b: { c: { d: [1] } } } } };
  cfg.mcpServers.edge.env.EXTRA = "自定义";
  cfg.mcpServers.edge.env.GEMINI_ACCOUNTS = "work:9444:edge,study:9445:chrome";
  cfg.mcpServers.edge.disabled = true;
  cfg.custom = false;
  fs.writeFileSync(config, JSON.stringify(cfg));
  fs.writeFileSync(rules, "local rules");
  const old = JSON.stringify({ ...json(manifest), version: "3.5.0" });
  fs.writeFileSync(manifest, old);
  const broken = run(target, [], { npm_config_offline: "true", npm_config_cache: path.join(dir, "empty-cache") });
  assert.notEqual(broken.status, 0);
  assert.match(broken.stdout + broken.stderr, /ENOTCACHED/);
  assert.equal(read(manifest), old);
  assert.deepEqual(json(config), cfg);
  ok(["-EdgePort", "9334"]);
  cfg.mcpServers.edge.env.GEMINI_EDGE_PORT = "9334";
  assert.deepEqual(json(config), cfg);
  assert.equal(read(rules), "local rules");
  assert.equal(json(manifest).version, version);
  assert.equal(read(path.join(state, "previous", "plugin.json")), old);

  // A second installer must fail before reading or replacing the target.
  const locked = spawnSync(shell, ["-NoProfile", "-ExecutionPolicy", "Bypass", "-Command", [
    "$lock = [IO.File]::Open($env:TEST_LOCK, 'Open', 'ReadWrite', 'None')",
    "try { & $env:TEST_INSTALL -InstallDir $env:TEST_TARGET }",
    "catch { if ($_.Exception.GetBaseException() -is [IO.IOException]) { exit 42 }; throw }",
    "finally { $lock.Dispose() }",
  ].join("\n")], { ...options, env: { ...process.env, TEST_TARGET: target,
    TEST_LOCK: path.join(state, "install.lock"), TEST_INSTALL: path.join(root, "install.ps1") } });
  assert.equal(locked.status, 42, locked.stdout + locked.stderr);

  // A host can keep the live plugin directory open as its working directory.
  // Hold it in this process while the installer runs from outside the tree.
  const cwd = process.cwd();
  const before = fs.readdirSync(state);
  const self = run(target, [], {}, path.join(target, "server"));
  assert.notEqual(self.status, 0);
  assert.match(self.stderr, /INSTALL_TARGET_BUSY_OR_DENIED/);
  assert.doesNotMatch(self.stdout, /Verifying the staged/);
  let busy;
  try {
    process.chdir(target);
    busy = run(target);
  } finally {
    process.chdir(cwd);
  }
  assert.notEqual(busy.status, 0);
  assert.equal(json(manifest).version, version);
  assert.deepEqual(json(config), cfg);
  assert.equal(read(rules), "local rules");
  assert.deepEqual(fs.readdirSync(state), before);
  assert.equal(read(path.join(state, "previous", "plugin.json")), old);
  assert.match(busy.stderr, /INSTALL_TARGET_BUSY_OR_DENIED/);
  assert.match(busy.stdout, /Verifying the staged/);

  // An interrupted first move must recover the live copy, not the older backup.
  const pending = path.join(state, "pending");
  fs.renameSync(target, pending);
  const restored = run(target, [], { npm_config_cache: path.join(dir, "empty-cache"), npm_config_offline: "true" });
  assert.notEqual(restored.status, 0);
  assert.match(restored.stdout + restored.stderr, /ENOTCACHED/);
  assert.equal(json(manifest).version, version);
  assert.equal(read(path.join(state, "previous", "plugin.json")), old);
  assert.deepEqual(fs.readdirSync(state), before);

  // Refuse ambiguous recovery instead of overwriting either directory.
  fs.mkdirSync(pending);
  fs.writeFileSync(path.join(pending, "plugin.json"), old);
  const conflict = run(target);
  assert.notEqual(conflict.status, 0);
  assert.match(conflict.stderr, /INSTALL_RECOVERY_CONFLICT/);
  assert.equal(read(path.join(pending, "plugin.json")), old);
  assert.equal(json(manifest).version, version);
  fs.renameSync(pending, path.join(dir, "conflict"));

  // Only the staged npm process simulates a concurrent edit of the live rules.
  const hook = path.join(dir, "edit.cjs");
  fs.writeFileSync(hook, 'if (process.argv[1]?.endsWith("npm-cli.js")) require("node:fs").writeFileSync(' +
    JSON.stringify(rules) + ', "edited while installing");');
  const race = run(target, [], { NODE_OPTIONS: '--require "' + hook.replaceAll("\\", "/") + '"' });
  assert.notEqual(race.status, 0);
  assert.match(race.stderr, /settings changed during installation/);
  assert.equal(read(rules), "edited while installing");
  assert.deepEqual(json(config), cfg);
  assert.equal(read(path.join(state, "previous", "plugin.json")), old);

  // A locked previous blocks rotation and must restore the current installation.
  try {
    process.chdir(path.join(state, "previous"));
    const blocked = run(target);
    assert.notEqual(blocked.status, 0);
    assert.match(blocked.stderr, /INSTALL_BACKUP_BUSY_OR_DENIED/);
  } finally {
    process.chdir(cwd);
  }
  assert.equal(read(rules), "edited while installing");
  assert.deepEqual(fs.readdirSync(state), before);
  assert.equal(read(path.join(state, "previous", "plugin.json")), old);
  ok();
  assert.equal(read(rules), "edited while installing");
  assert.deepEqual(json(config), cfg);
  const backups = fs.readdirSync(state).filter(name => name.startsWith("backup-"));
  assert.equal(backups.length, 1);
  assert.equal(read(path.join(state, backups[0], "plugin.json")), old);

  // Simulate an interrupted directory swap and a malformed config on recovery.
  fs.renameSync(target, path.join(dir, "away"));
  fs.writeFileSync(path.join(state, "previous", "plugin.json"), old);
  fs.writeFileSync(path.join(state, "previous", "mcp_config.json"), "{bad");
  assert.notEqual(run(target).status, 0);
  assert.equal(read(config), "{bad");
  assert.equal(read(manifest), old);
  const link = path.join(dir, "link");
  fs.symlinkSync(target, link, "junction");
  assert.notEqual(run(link).status, 0);
  assert.equal(read(config), "{bad");
  const other = path.join(dir, "unrelated");
  fs.mkdirSync(other);
  fs.writeFileSync(path.join(other, "important"), "keep");
  assert.notEqual(run(other).status, 0);
  assert.deepEqual(fs.readdirSync(other), ["important"]);

  // Verify safe uninstaller guards: manifest check, reparse-point check, cwd guard,
  // upgrade lock coordination, backup cleanup (-KeepBackups option), and session marker cleanup.
  function runUninstall(dest, args = [], env = {}, execCwd = root) {
    const r = spawnSync(shell, ["-NoProfile", "-ExecutionPolicy", "Bypass", "-File",
      path.join(root, "uninstall.ps1"), "-InstallDir", dest, ...args],
      { ...options, cwd: execCwd, env: { ...process.env, USERPROFILE: dir, HOME: dir, ...env } });
    assert.ifError(r.error);
    return r;
  }
  assert.notEqual(runUninstall(other).status, 0);
  assert.deepEqual(fs.readdirSync(other), ["important"]);

  const cleanTarget = path.join(dir, "away");
  const cleanState = path.join(dir, ".away.upgrade");
  fs.mkdirSync(path.join(cleanState, "previous"), { recursive: true });
  fs.writeFileSync(path.join(cleanState, "previous", "plugin.json"), old);
  const linkTarget = path.join(dir, "away-link");
  fs.symlinkSync(cleanTarget, linkTarget, "junction");
  assert.notEqual(runUninstall(linkTarget).status, 0);
  assert.ok(fs.existsSync(path.join(cleanTarget, "plugin.json")));

  const selfUninstall = runUninstall(cleanTarget, [], {}, path.join(cleanTarget, "server"));
  assert.notEqual(selfUninstall.status, 0);
  assert.match(selfUninstall.stderr, /INSTALL_TARGET_BUSY_OR_DENIED/);
  assert.ok(fs.existsSync(path.join(cleanTarget, "plugin.json")));

  const lockedUninstall = spawnSync(shell, ["-NoProfile", "-ExecutionPolicy", "Bypass", "-Command", [
    "$lock = [IO.File]::Open($env:TEST_LOCK, 'OpenOrCreate', 'ReadWrite', 'None')",
    "try { & $env:TEST_UNINSTALL -InstallDir $env:TEST_TARGET }",
    "catch { if ($_.Exception.GetBaseException() -is [IO.IOException]) { exit 43 }; throw }",
    "finally { $lock.Dispose() }",
  ].join("\n")], { ...options, env: { ...process.env, USERPROFILE: dir, HOME: dir,
    TEST_TARGET: cleanTarget, TEST_LOCK: path.join(cleanState, "install.lock"),
    TEST_UNINSTALL: path.join(root, "uninstall.ps1") } });
  assert.equal(lockedUninstall.status, 43, lockedUninstall.stdout + lockedUninstall.stderr);
  assert.ok(fs.existsSync(path.join(cleanTarget, "plugin.json")));

  // KeepBackups removes live plugin while retaining sibling .upgrade backup state.
  const kept = runUninstall(cleanTarget, ["-KeepBackups"]);
  assert.equal(kept.status, 0, kept.stdout + kept.stderr);
  assert.ok(!fs.existsSync(cleanTarget));
  assert.ok(fs.existsSync(path.join(cleanState, "previous", "plugin.json")));

  // Default uninstall also removes sibling .upgrade backups and -RemoveSessions cleans markers & lock.
  const geminiHome = path.join(dir, ".gemini");
  fs.mkdirSync(path.join(geminiHome, "edge-gemini-profile"), { recursive: true });
  fs.mkdirSync(path.join(geminiHome, "edge-gemini-sessions.json.tasks"), { recursive: true });
  fs.mkdirSync(path.join(geminiHome, "edge-gemini-sessions.json.lock"), { recursive: true });
  fs.writeFileSync(path.join(geminiHome, "edge-gemini-sessions.json"), "{}");
  const fullRemove = runUninstall(cleanTarget, ["-RemoveSessions"]);
  assert.equal(fullRemove.status, 0, fullRemove.stdout + fullRemove.stderr);
  assert.ok(!fs.existsSync(cleanState));
  assert.ok(!fs.existsSync(path.join(geminiHome, "edge-gemini-sessions.json")));
  assert.ok(!fs.existsSync(path.join(geminiHome, "edge-gemini-sessions.json.tasks")));
  assert.ok(!fs.existsSync(path.join(geminiHome, "edge-gemini-sessions.json.lock")));
  assert.ok(fs.existsSync(path.join(geminiHome, "edge-gemini-profile")));

  // Verify launch-gemini-browser.ps1 rejects /app/download and junction profile paths without launching a browser.
  const launcher = path.join(root, "scripts", "launch-gemini-browser.ps1");
  const profLink = path.join(dir, "profile-junction");
  fs.symlinkSync(path.join(geminiHome, "edge-gemini-profile"), profLink, "junction");
  for (const suffix of ["app/download", "u/1/app/download/", "app/Download"]) {
    const badUrlLaunch = spawnSync(shell, ["-NoProfile", "-ExecutionPolicy", "Bypass", "-File",
      launcher, "-Url", "https://gemini.google.com/" + suffix, "-ProfileDir", profLink], options);
    assert.notEqual(badUrlLaunch.status, 0);
    assert.match(badUrlLaunch.stderr, /Expected an HTTPS Gemini/);
  }
  const badProfLaunch = spawnSync(shell, ["-NoProfile", "-ExecutionPolicy", "Bypass", "-File",
    launcher, "-ProfileDir", profLink, "-Port", "1"], options);
  assert.notEqual(badProfLaunch.status, 0);
});
