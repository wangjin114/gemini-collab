import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

export function geminiPath(value) {
  try {
    const u = new URL(value);
    if (u.protocol !== "https:" || u.origin !== "https://gemini.google.com" || u.username || u.password ||
        !/^\/(?:u\/\d+\/)?app(?:\/[\w-]+)?\/?$/.test(u.pathname)) return null;
    return u.pathname.replace(/\/$/, "");
  } catch { return null; }
}

export function requireGemini(value, expected) {
  const current = geminiPath(value);
  if (!current) throw new Error("UNTRUSTED_GEMINI_URL");
  if (expected && current !== geminiPath(expected)) throw new Error("CONVERSATION_MISMATCH");
  return current;
}

export function isChat(value) {
  const p = geminiPath(value);
  return Boolean(p && /\/app\/(?!download$)[\w-]+$/i.test(p));
}

export function geminiUsagePath(value) {
  try {
    const u = new URL(value);
    if (u.protocol !== "https:" || u.origin !== "https://gemini.google.com" || u.username || u.password ||
        !/^\/(?:u\/\d+\/)?usage\/?$/.test(u.pathname)) return null;
    return u.pathname.replace(/\/$/, "");
  } catch { return null; }
}

export function requireGeminiUsage(value) {
  const current = geminiUsagePath(value);
  if (!current) throw new Error("UNTRUSTED_GEMINI_URL");
  return current;
}

export function profileMatches(actual, expected) {
  if (!actual || !expected || !path.isAbsolute(actual)) return false;
  try {
    const canonical = (p) => {
      const real = fs.realpathSync.native(p);
      return process.platform === "win32" ? real.toLowerCase() : real;
    };
    return canonical(actual) === canonical(expected);
  } catch { return false; }
}

// Avoid loading the NetTCPIP PowerShell module once per concurrent profile.
// Reject ambiguous bindings, including IPv6 and wildcard listeners.
export function windowsListenerPid(output, port) {
  const rows = output.split(/\r?\n/).map(line => line.trim().split(/\s+/))
    .filter(([protocol, local, , state]) =>
      protocol === "TCP" && local?.endsWith(":" + port) && state === "LISTENING");
  if (rows.length !== 1 || rows[0][1] !== "127.0.0.1:" + port ||
      rows[0].length !== 5 || !/^[1-9]\d*$/.test(rows[0][4])) throw new Error("UNVERIFIED_LISTENER");
  return rows[0][4];
}

// Read only the profile and executable of the listener. Never return its command line.
export function verifyProfile(port, brand, override) {
  const expected = override || path.join(os.homedir(), ".gemini", brand + "-gemini-profile");
  if (!Number.isInteger(port) || port < 1 || port > 65535 || !["edge", "chrome"].includes(brand)) {
    throw new Error("INVALID_BROWSER_ENDPOINT");
  }
  let actual;
  const run = (cmd, args) => execFileSync(cmd, args, {
    encoding: "utf8", windowsHide: true, timeout: 10000, stdio: ["ignore", "pipe", "ignore"],
  }).trim();
  try {
    if (process.platform === "win32") {
      const listener = () => windowsListenerPid(run(path.join(process.env.SystemRoot, "System32", "netstat.exe"), ["-ano"]), port);
      const pid = listener();
      const exe = brand === "edge" ? "msedge.exe" : "chrome.exe";
      const script = [
        "$ErrorActionPreference='Stop'",
        "[Console]::OutputEncoding=[Text.Encoding]::UTF8",
        "$p=@(([wmisearcher]\"SELECT Name,CommandLine FROM Win32_Process WHERE ProcessId=" + pid + "\").Get())",
        "if ($p.Count -ne 1 -or $p[0].Name -ne '" + exe + "') { exit 1 }",
        String.raw`$m=[regex]::Matches([string]$p[0].CommandLine,'(?:^|\s)(?:"--user-data-dir=([^"]+)"|--user-data-dir="([^"]+)"|--user-data-dir=([^\s"]+))(?=\s|$)')`,
        "if ($m.Count -ne 1) { exit 1 }",
        "($m[0].Groups[1].Value + $m[0].Groups[2].Value + $m[0].Groups[3].Value)",
      ].join("; ");
      actual = run("powershell.exe", ["-NoProfile", "-NonInteractive", "-Command", script]);
      if (listener() !== pid) throw new Error("LISTENER_CHANGED");
    } else {
      const pid = run("lsof", ["-nP", "-t", "-iTCP@127.0.0.1:" + port, "-sTCP:LISTEN"]);
      if (!/^\d+$/.test(pid)) throw new Error();
      const args = process.platform === "linux"
        ? fs.readFileSync("/proc/" + pid + "/cmdline", "utf8").split("\0")
        : run("ps", ["-ww", "-p", pid, "-o", "command="]).split(/\s+(?=--)/);
      const profiles = args.filter((arg) => arg.startsWith("--user-data-dir="));
      if (profiles.length === 1) actual = profiles[0].slice("--user-data-dir=".length);
    }
  } catch {
    throw new Error("BROWSER_PROFILE_UNVERIFIED: cannot verify the loopback listener and dedicated profile.");
  }
  if (!profileMatches(actual, expected)) throw new Error("BROWSER_PROFILE_MISMATCH");
  return expected;
}
