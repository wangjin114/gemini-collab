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
  /^id_(rsa|dsa|ecdsa|ed25519)(\.pub)?$/i,
  /\.(pem|key|p12|pfx|jks|keystore)$/i,
];

const SECRET_REGEXES = [
  { name: "PEM_PRIVATE_KEY", rx: /-----BEGIN [A-Z0-9 ]*PRIVATE KEY-----[\s\S]*?-----END [A-Z0-9 ]*PRIVATE KEY-----/g },
  { name: "GOOGLE_API_KEY", rx: /\bAIza[0-9A-Za-z\-_]{30,45}\b/g },
  { name: "OPENAI_KEY", rx: /\bsk-(?:proj-|live-|test-)?[0-9A-Za-z\-_]{20,}\b/g },
  { name: "ANTHROPIC_KEY", rx: /\bsk-ant-[0-9A-Za-z\-_]{20,}\b/g },
  { name: "GITHUB_TOKEN", rx: /\b(?:ghp|gho|ghu|ghs|ghr)_[0-9A-Za-z]{20,}\b|\bgithub_pat_[0-9A-Za-z_]{20,}\b/g },
  { name: "AWS_ACCESS_KEY", rx: /\b(?:AKIA|ASIA)[0-9A-Z]{16}\b/g },
  { name: "SLACK_TOKEN", rx: /\bxox[baprs]-[0-9A-Za-z\-]{15,}\b/g },
  { name: "JWT", rx: /\beyJ[A-Za-z0-9\-_]{10,}\.[A-Za-z0-9\-_]{10,}\.[A-Za-z0-9\-_]{10,}\b/g },
  { name: "BEARER_TOKEN", rx: /(Authorization\s*:\s*Bearer\s+)[^\s"'`]{12,}/gi, keepPrefix: true },
  {
    name: "KEY_VALUE_SECRET",
    rx: /((?:api[_-]?key|secret|password|passwd|access[_-]?token|refresh[_-]?token|auth[_-]?token|cookie|session[_-]?id)\s*[:=]\s*["']?)([^\s"'`;,]{10,})(["']?)/gi,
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
};

export function validateSafeFilePath(filePath) {
  if (!filePath || typeof filePath !== "string") {
    return { safe: false, reason: "Empty file path" };
  }
  const resolved = path.resolve(filePath);
  const base = path.basename(resolved);
  for (const rx of BLOCKED_BASENAME_PATTERNS) {
    if (rx.test(base)) {
      return {
        safe: false,
        reason: `Blocked sensitive filename (${base}) to prevent secret/credential leakage`,
      };
    }
  }
  if (!fs.existsSync(resolved)) {
    return { safe: false, reason: `File not found: ${resolved}` };
  }
  const stat = fs.statSync(resolved);
  if (!stat.isFile()) {
    return { safe: false, reason: `Not a regular file: ${resolved}` };
  }
  return { safe: true, resolved, size: stat.size };
}

export function redactSecrets(input) {
  let text = String(input || "");
  let count = 0;

  for (const rule of SECRET_REGEXES) {
    if (rule.kv) {
      text = text.replace(rule.rx, (_m, prefix, val, suffix) => {
        if (/^(REDACTED|YOUR_|EXAMPLE|PLACEHOLDER|<)/i.test(val)) {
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
  // Support "C:\foo\bar.ts:10-120" while preserving Windows drive letter "C:\"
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
      ? `--- Local Workspace Context (auto-packed & redacted) ---\n\n${sections.join("\n\n")}\n\n--- Task ---`
      : "",
    includedFiles,
    skippedFiles,
    totalRedactions,
  };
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

export function buildComposedPrompt({ prompt, preset, contextFiles }) {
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

  const parts = [];
  if (preset && COLLAB_PRESETS[preset]) {
    parts.push(`[Collaboration Role: ${preset}]\n${COLLAB_PRESETS[preset]}`);
  }
  if (packed.packedMarkdown) {
    parts.push(packed.packedMarkdown);
  }
  parts.push(promptRedacted.text);

  return {
    finalPrompt: parts.join("\n\n"),
    includedFiles: packed.includedFiles,
    skippedFiles: packed.skippedFiles,
    totalRedactions: promptRedacted.redaction_count + packed.totalRedactions,
  };
}
