import { execFileSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";

const BLOCKED_BASENAME_PATTERNS = [
  /^\.env(\..+)?$/i,
  /^cookies?\.txt$/i,
  /^oauth_creds\.json$/i,
  /^google_accounts\.json$/i,
  /^credentials.*\.json$/i,
  /^secrets?\..+$/i,
  /^\.npmrc$/i,
  /^\.netrc$/i,
  /^\.git-credentials$/i,
  /^id_(rsa|dsa|ecdsa|ed25519)(\.pub)?$/i,
  /\.(pem|key|p12|pfx|jks|keystore)$/i,
];

const BLOCKED_DIR_SEGMENT_RX =
  /(^|[\\/])(\.ssh|\.aws|\.kube|\.gnupg|\.git-credentials|edge-gemini-profile|chrome-gemini-profile)([\\/]|$)/i;

const SECRET_REGEXES = [
  {
    name: "PEM_PRIVATE_KEY",
    rx: /-----BEGIN [A-Z0-9 ]*PRIVATE KEY-----[\s\S]*?-----END [A-Z0-9 ]*PRIVATE KEY-----/g,
  },
  {
    name: "GCP_JSON_PRIVATE_KEY",
    rx: /("private_key"\s*:\s*")([^"]{30,})(")/gi,
    kv: true,
  },
  {
    name: "DB_CONNECTION_URI",
    rx: /\b((?:postgres(?:ql)?|mysql|mariadb|mongodb(?:\+srv)?|redis|rediss|amqp):\/\/)([^:\s"'`@]+:[^@\s"'`]+)(@)/gi,
    kv: true,
  },
  { name: "GOOGLE_API_KEY", rx: /\bAIza[0-9A-Za-z\-_]{30,45}\b/g },
  { name: "OPENAI_KEY", rx: /\bsk-(?:proj-|live-|test-)?[0-9A-Za-z\-_]{20,}\b/g },
  { name: "ANTHROPIC_KEY", rx: /\bsk-ant-[0-9A-Za-z\-_]{20,}\b/g },
  {
    name: "GITHUB_TOKEN",
    rx: /\b(?:ghp|gho|ghu|ghs|ghr)_[0-9A-Za-z]{20,}\b|\bgithub_pat_[0-9A-Za-z_]{20,}\b/g,
  },
  { name: "AWS_ACCESS_KEY", rx: /\b(?:AKIA|ASIA)[0-9A-Z]{16}\b/g },
  { name: "SLACK_TOKEN", rx: /\bxox[baprs]-[0-9A-Za-z\-]{15,}\b/g },
  {
    name: "JWT",
    rx: /\beyJ[A-Za-z0-9\-_]{10,}\.[A-Za-z0-9\-_]{10,}\.[A-Za-z0-9\-_]{10,}\b/g,
  },
  {
    name: "BEARER_TOKEN",
    rx: /(Authorization\s*:\s*Bearer\s+)[^\s"'`]{12,}/gi,
    keepPrefix: true,
  },
  {
    name: "JSON_SECRET",
    rx: /("[^"\r\n]*(?:api[_-]?key|secret|password|passwd|access[_-]?token|refresh[_-]?token|auth[_-]?token|cookie|session[_-]?id)"\s*:\s*")((?:\\.|[^"\\\r\n])+)(")/gi,
    kv: true,
  },
  {
    name: "KEY_VALUE_SECRET",
    rx: /((?:api[_-]?key|secret|password|passwd|access[_-]?token|refresh[_-]?token|auth[_-]?token|cookie|session[_-]?id)["']?\s*[:=]\s*["']?)([^\s"'`;,]{10,})(["']?)/gi,
    kv: true,
  },
];

export const COLLAB_PRESETS = {
  draft_code:
    "You are collaborating with Antigravity (which owns local file writes, builds, and tests). Produce clean, drop-in code matching the provided interfaces and constraints. Avoid filler prose; include complete imports, types, and error handling so Antigravity can integrate and test directly.",
  draft_tests:
    "You are collaborating with Antigravity. Draft thorough, deterministic unit tests covering happy paths, boundary cases, and failure modes based on the provided code. Output clean, runnable test code ready for Antigravity to write and execute.",
  draft_docs:
    "You are collaborating with Antigravity. Draft concise, structured, accurate technical documentation (README, design spec, or API guide) grounded strictly in the provided context. Avoid vague fluff.",
  review_diff:
    "You are acting as an independent code reviewer collaborating with Antigravity. Inspect the diff and context below for real correctness bugs, race conditions, security flaws, regressions, and missing tests. Skip trivial style nits. Cite exact file names and symbols.",
  arch_critique:
    "You are acting as an independent senior architect collaborating with Antigravity. Stress-test the design below: list concrete failure modes, coupling bottlenecks, edge cases, and simpler alternatives ordered by impact.",
  bug_diagnosis:
    "You are acting as a second-opinion debugger collaborating with Antigravity. Based on the logs and code below, rank the top 2-3 root-cause hypotheses with concrete evidence and propose the fastest local falsifying check Antigravity should run first.",
  multimodal_ui:
    "You are acting as a senior UI/UX and frontend engineer collaborating with Antigravity. Inspect the attached screenshot/design image carefully for layout hierarchy, alignment, contrast, overflow, typography, and visual polish defects. Give specific, actionable CSS/component fixes.",
  generate_image:
    "You are acting as a visual designer and image generator collaborating with Antigravity. Generate or edit the requested image directly using Gemini Web's built-in image generation tool according to the exact composition, aspect ratio, style, and constraints specified. When reference or source images are attached, preserve requested elements cleanly with zero unintended watermarks or garbled text.",
};

function isBlockedNameOrDir(targetPath) {
  const base = path.basename(targetPath);
  for (const rx of BLOCKED_BASENAME_PATTERNS) {
    if (rx.test(base)) {
      return `Blocked sensitive filename (${base}) to prevent secret/credential leakage`;
    }
  }
  if (BLOCKED_DIR_SEGMENT_RX.test(targetPath)) {
    return `Blocked sensitive directory path (${targetPath}) to prevent credential leakage`;
  }
  return null;
}

export function isLikelyBinaryFile(filePath) {
  let fd;
  try {
    fd = fs.openSync(filePath, "r");
    const probe = Buffer.alloc(8192);
    const bytesRead = fs.readSync(fd, probe, 0, probe.length, 0);
    for (let i = 0; i < bytesRead; i++) {
      if (probe[i] === 0) return true;
    }
    return false;
  } catch {
    return false;
  } finally {
    if (fd !== undefined) {
      try {
        fs.closeSync(fd);
      } catch {
        // ignore
      }
    }
  }
}

export function validateSafeFilePath(filePath) {
  if (!filePath || typeof filePath !== "string") {
    return { safe: false, reason: "Empty file path" };
  }
  const resolved = path.resolve(filePath);
  const directBlock = isBlockedNameOrDir(resolved);
  if (directBlock) {
    return { safe: false, reason: directBlock };
  }
  if (!fs.existsSync(resolved)) {
    return { safe: false, reason: `File not found: ${resolved}` };
  }
  let realPath = resolved;
  try {
    realPath = fs.realpathSync(resolved);
  } catch {
    return { safe: false, reason: `Unable to resolve real path: ${resolved}` };
  }
  const realBlock = isBlockedNameOrDir(realPath);
  if (realBlock) {
    return {
      safe: false,
      reason: `${realBlock} (detected via resolved symlink target)`,
    };
  }
  const stat = fs.statSync(realPath);
  if (!stat.isFile()) {
    return { safe: false, reason: `Not a regular file: ${realPath}` };
  }
  return { safe: true, resolved: realPath, size: stat.size };
}

export function redactSecrets(input) {
  let text = String(input || "");
  let count = 0;

  for (const rule of SECRET_REGEXES) {
    if (rule.kv) {
      text = text.replace(rule.rx, (_m, prefix, val, suffix) => {
        if (/^(REDACTED|YOUR_|EXAMPLE|PLACEHOLDER|<|\[REDACTED)/i.test(val)) {
          return `${prefix}${val}${suffix}`;
        }
        count++;
        return `${prefix}[REDACTED_${rule.name}]${suffix}`;
      });
    } else if (rule.keepPrefix) {
      text = text.replace(rule.rx, (_m, prefix) => {
        count++;
        return `${prefix}[REDACTED_${rule.name}]`;
      });
    } else {
      text = text.replace(rule.rx, () => {
        count++;
        return `[REDACTED_${rule.name}]`;
      });
    }
  }

  return { text, redaction_count: count };
}

function guessLang(filePath) {
  const ext = path.extname(filePath).toLowerCase().replace(/^\./, "");
  const map = {
    js: "javascript",
    mjs: "javascript",
    cjs: "javascript",
    ts: "typescript",
    tsx: "tsx",
    jsx: "jsx",
    py: "python",
    ps1: "powershell",
    sh: "bash",
    yml: "yaml",
    yaml: "yaml",
    json: "json",
    md: "markdown",
    html: "html",
    css: "css",
    scss: "scss",
    sql: "sql",
    rs: "rust",
    go: "go",
    java: "java",
    cs: "csharp",
    cpp: "cpp",
    c: "c",
  };
  return map[ext] || ext || "";
}

function parseFileSpec(spec) {
  const match = String(spec).match(/^(.*):(\d+)-(\d+)$/);
  if (match) {
    return {
      filePath: match[1],
      startLine: Math.max(1, Number(match[2])),
      endLine: Math.max(1, Number(match[3])),
    };
  }
  return { filePath: String(spec), startLine: null, endLine: null };
}

export function packContextFiles(specs = [], maxTotalChars = 48000) {
  const includedFiles = [];
  const skippedFiles = [];
  const sections = [];
  let totalChars = 0;
  let totalRedactions = 0;

  for (const rawSpec of specs) {
    const { filePath, startLine, endLine } = parseFileSpec(rawSpec);
    const check = validateSafeFilePath(filePath);
    if (!check.safe) {
      skippedFiles.push({ spec: rawSpec, reason: check.reason });
      continue;
    }
    if (check.size > 512 * 1024) {
      skippedFiles.push({
        spec: rawSpec,
        reason: `File exceeds 512KB inline text limit (${check.size} bytes); pass via attachments instead`,
      });
      continue;
    }
    if (isLikelyBinaryFile(check.resolved)) {
      skippedFiles.push({
        spec: rawSpec,
        reason:
          "Binary file detected (null bytes in header); pass via attachments instead of context_files",
      });
      continue;
    }

    let content = fs.readFileSync(check.resolved, "utf8");
    let rangeLabel = "";
    if (startLine !== null && endLine !== null) {
      const lines = content.split(/\r?\n/);
      const slice = lines.slice(startLine - 1, endLine);
      content = slice.join("\n");
      rangeLabel = ` (lines ${startLine}-${Math.min(endLine, lines.length)})`;
    }

    const redacted = redactSecrets(content);
    totalRedactions += redacted.redaction_count;

    const remaining = maxTotalChars - totalChars;
    if (remaining <= 200) {
      skippedFiles.push({
        spec: rawSpec,
        reason: `Skipped due to context budget (${maxTotalChars} chars)`,
      });
      continue;
    }

    let body = redacted.text;
    let truncated = false;
    if (body.length > remaining) {
      body = body.slice(0, remaining) + "\n... [truncated to fit context budget]";
      truncated = true;
    }

    const lang = guessLang(check.resolved);
    const block = `### File: ${path.basename(check.resolved)}${rangeLabel}\nPath: ${check.resolved}\n\`\`\`${lang}\n${body}\n\`\`\``;
    sections.push(block);
    totalChars += block.length;
    includedFiles.push({
      path: check.resolved,
      range: rangeLabel.trim() || "full",
      chars: body.length,
      truncated,
      redactions: redacted.redaction_count,
    });
  }

  return {
    packedMarkdown: sections.length
      ? `--- Local Workspace Context (auto-packed & redacted) ---\n\n${sections.join("\n\n")}`
      : "",
    includedFiles,
    skippedFiles,
    totalRedactions,
  };
}

export function packGitDiff(gitDiffOpts) {
  if (!gitDiffOpts || typeof gitDiffOpts !== "object") {
    return { markdown: "", summary: null, redactions: 0 };
  }
  const cwd = path.resolve(String(gitDiffOpts.cwd || ""));
  if (!fs.existsSync(cwd) || !fs.statSync(cwd).isDirectory()) {
    return {
      markdown: "",
      summary: { error: `Invalid git_diff.cwd directory: ${cwd}` },
      redactions: 0,
    };
  }
  if (BLOCKED_DIR_SEGMENT_RX.test(cwd) || BLOCKED_DIR_SEGMENT_RX.test(fs.realpathSync(cwd))) {
    return {
      markdown: "",
      summary: { error: `Blocked sensitive directory for git_diff: ${cwd}` },
      redactions: 0,
    };
  }

  const mode = String(gitDiffOpts.mode || "unstaged").toLowerCase();
  const maxChars = Math.min(
    Math.max(Number(gitDiffOpts.max_chars) || 36000, 2000),
    60000
  );

  let diffArgs;
  if (mode === "staged") {
    diffArgs = ["diff", "--cached", "--no-color"];
  } else if (mode === "all") {
    diffArgs = ["diff", "HEAD", "--no-color"];
  } else if (mode === "commit_range") {
    const ref = String(gitDiffOpts.ref || "").trim();
    if (!ref || !/^(?!-)[A-Za-z0-9._/^~-]{1,120}$/.test(ref)) {
      return {
        markdown: "",
        summary: {
          error:
            "git_diff mode 'commit_range' requires a safe ref (e.g. 'HEAD~1..HEAD' or 'main...HEAD').",
        },
        redactions: 0,
      };
    }
    diffArgs = ["diff", "--no-color", ref];
  } else {
    diffArgs = ["diff", "--no-color"];
  }

  const runGit = (args) =>
    execFileSync("git", args, {
      cwd,
      encoding: "utf8",
      maxBuffer: 4 * 1024 * 1024,
      timeout: 10000,
      windowsHide: true,
    });

  try {
    const root = runGit(["rev-parse", "--show-toplevel"]).trimEnd();
    const base = ["--literal-pathspecs", ...diffArgs, "--no-ext-diff", "--no-textconv",
      "--no-relative", "--ignore-submodules=all"];
    // NUL boundaries preserve whitespace and newlines. Treat both sides of a
    // rename as one decision, including historical files absent on disk.
    const fields = runGit([...base, "--find-renames", "--name-status", "-z", "--"]).split("\0");
    const allowed = [];
    let skipped = 0;
    for (let i = 0; i < fields.length - 1;) {
      const status = fields[i++];
      const names = /^[RC]/.test(status) ? [fields[i++], fields[i++]] : [fields[i++]];
      if (names.some((name) => {
        if (!name || name.includes("\uFFFD")) return true;
        const file = path.resolve(root, name);
        if (isBlockedNameOrDir(file)) return true;
        if (!fs.existsSync(file)) return false;
        return fs.lstatSync(file).isSymbolicLink() || !validateSafeFilePath(file).safe;
      })) {
        skipped++;
      } else {
        allowed.push(...names);
      }
    }
    // No pathspec would request every file. Never run an unfiltered second pass.
    if (!allowed.length && skipped) {
      return {
        markdown: "",
        summary: { cwd, mode, skipped, error: "All changed files were excluded by path checks." },
        redactions: 0,
      };
    }
    const render = (...options) => allowed.length
      ? runGit(["-C", root, ...base, "--no-renames", ...options, "--", ...allowed])
      : "";
    const stat = redactSecrets(render("--stat").trim());
    const statText = stat.text;
    const rawDiff = render();
    if (!rawDiff.trim()) {
      return {
        markdown: `--- Git Diff (${mode}, ${cwd}) ---\n(No changes found for mode '${mode}')`,
        summary: { cwd, mode, chars: 0, truncated: false, empty: true, skipped },
        redactions: 0,
      };
    }

    const redacted = redactSecrets(rawDiff);
    redacted.redaction_count += stat.redaction_count;
    let body = redacted.text;
    let truncated = false;
    if (body.length > maxChars) {
      body = body.slice(0, maxChars) + "\n... [diff truncated to fit budget]";
      truncated = true;
    }

    const markdown = [
      `--- Git Diff (${mode}, ${cwd}) ---`,
      statText ? `\`\`\`text\n${statText}\n\`\`\`` : "",
      `\`\`\`diff\n${body}\n\`\`\``,
    ]
      .filter(Boolean)
      .join("\n\n");

    return {
      markdown,
      summary: {
        cwd,
        mode,
        ref: gitDiffOpts.ref || null,
        skipped,
        chars: body.length,
        truncated,
        redactions: redacted.redaction_count,
      },
      redactions: redacted.redaction_count,
    };
  } catch {
    return {
      markdown: "",
      summary: {
        cwd,
        mode,
        error: "Git diff failed. Check the repository, revision range and diff size.",
      },
      redactions: 0,
    };
  }
}

export function validateAttachments(attachmentPaths = []) {
  const valid = [];
  const rejected = [];
  for (const p of attachmentPaths) {
    const check = validateSafeFilePath(p);
    if (!check.safe) {
      rejected.push({ path: p, reason: check.reason });
      continue;
    }
    if (check.size > 50 * 1024 * 1024) {
      rejected.push({ path: p, reason: "Attachment exceeds 50MB limit" });
      continue;
    }
    valid.push(check.resolved);
  }
  return { valid, rejected };
}

export function buildComposedPrompt({ prompt, preset, contextFiles, gitDiff }) {
  const promptRedacted = redactSecrets(prompt);
  const packed =
    Array.isArray(contextFiles) && contextFiles.length > 0
      ? packContextFiles(contextFiles)
      : {
          packedMarkdown: "",
          includedFiles: [],
          skippedFiles: [],
          totalRedactions: 0,
        };

  const diffPacked = gitDiff
    ? packGitDiff(gitDiff)
    : { markdown: "", summary: null, redactions: 0 };

  const parts = [];
  if (preset && COLLAB_PRESETS[preset]) {
    parts.push(`[Collaboration Role: ${preset}]\n${COLLAB_PRESETS[preset]}`);
  }
  if (packed.packedMarkdown) {
    parts.push(packed.packedMarkdown);
  }
  if (diffPacked.markdown) {
    parts.push(diffPacked.markdown);
  }
  if (packed.packedMarkdown || diffPacked.markdown) {
    parts.push("--- Task ---");
  }
  parts.push(promptRedacted.text);

  return {
    finalPrompt: parts.join("\n\n"),
    includedFiles: packed.includedFiles,
    skippedFiles: packed.skippedFiles,
    gitDiffSummary: diffPacked.summary,
    totalRedactions:
      promptRedacted.redaction_count +
      packed.totalRedactions +
      diffPacked.redactions,
  };
}
