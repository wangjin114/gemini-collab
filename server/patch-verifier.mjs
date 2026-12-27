import { redactSecrets } from "./context-packer.mjs";

const MAX_PATCH_EDITS = 40;

function countLines(text) {
  if (!text) return 0;
  return text.split("\n").length;
}

function buildUnifiedDiff(file, startLine, search, replace) {
  const oldLines = search.split("\n");
  const newLines = replace === "" ? [] : replace.split("\n");
  const header = `--- a/${file}\n+++ b/${file}\n@@ -${startLine},${oldLines.length} +${startLine},${newLines.length} @@`;
  const body = [
    ...oldLines.map(line => `-${line}`),
    ...newLines.map(line => `+${line}`),
  ].join("\n");
  return body ? `${header}\n${body}` : header;
}

// Verify every model-proposed edit strictly against the immutable pre-dispatch
// snapshot. Never open files from model-supplied paths and never write to disk.
export function verifyStructuredPatch(response, snapshots = []) {
  const raw = String(response || "").trim();
  const fenced = raw.match(/^(```|~~~)(?:json)?\s*\n([\s\S]*?)\n\1$/i);
  let doc;
  try {
    doc = JSON.parse(fenced ? fenced[2] : raw);
  } catch {
    return null;
  }
  const nonempty = value => typeof value === "string" && value.trim().length > 0;
  if (!doc || typeof doc !== "object" || Array.isArray(doc) ||
      !nonempty(doc.summary) || !Array.isArray(doc.edits) || doc.edits.length > MAX_PATCH_EDITS) {
    return null;
  }

  const byFile = new Map();
  for (const snap of snapshots || []) {
    if (!snap || typeof snap.file !== "string" || typeof snap.text !== "string") continue;
    const key = snap.file.replaceAll("\\", "/").replace(/^\.\//, "");
    if (!byFile.has(key)) byFile.set(key, []);
    byFile.get(key).push(snap);
  }

  const claimed = new Map();
  const edits = [];
  let secretDetected = false;

  for (const item of doc.edits) {
    if (!item || typeof item !== "object" ||
        !nonempty(item.file) || typeof item.search !== "string" || !item.search.length ||
        typeof item.replace !== "string" || !nonempty(item.reason)) {
      return null;
    }
    const normFile = item.file.replaceAll("\\", "/").replace(/^\.\//, "");
    const search = item.search.replace(/\r\n/g, "\n");
    const replace = item.replace.replace(/\r\n/g, "\n");
    const baseEdit = { file: normFile, search, replace, reason: item.reason };

    const fileSnaps = byFile.get(normFile);
    if (!fileSnaps?.length) {
      edits.push({ ...baseEdit, verified: false, diagnostic: "file_not_in_snapshot", match_count: 0 });
      continue;
    }

    const matches = [];
    for (const snap of fileSnaps) {
      let from = 0;
      while (from <= snap.text.length - search.length) {
        const idx = snap.text.indexOf(search, from);
        if (idx === -1) break;
        matches.push({ snap, charStart: idx, charEnd: idx + search.length });
        from = idx + 1;
      }
    }

    if (matches.length === 0) {
      edits.push({ ...baseEdit, verified: false, diagnostic: "anchor_not_found", match_count: 0 });
      continue;
    }
    if (matches.length > 1) {
      edits.push({ ...baseEdit, verified: false, diagnostic: "anchor_ambiguous", match_count: matches.length });
      continue;
    }

    const { snap, charStart, charEnd } = matches[0];
    const spans = claimed.get(snap) || [];
    const overlaps = spans.some(([s, e]) => !(charEnd <= s || charStart >= e));
    if (overlaps) {
      edits.push({ ...baseEdit, verified: false, diagnostic: "overlapping_edit", match_count: 1 });
      continue;
    }

    const prefix = snap.text.slice(0, charStart);
    const startLine = snap.start + (prefix.match(/\n/g)?.length || 0);
    const endLine = startLine + countLines(search) - 1;

    if (redactSecrets(replace).redaction_count > 0) {
      secretDetected = true;
      edits.push({
        ...baseEdit,
        verified: false,
        diagnostic: "secret_detected",
        match_count: 1,
        start_line: startLine,
        end_line: endLine,
      });
      continue;
    }

    spans.push([charStart, charEnd]);
    claimed.set(snap, spans);
    edits.push({
      ...baseEdit,
      verified: true,
      match_count: 1,
      start_line: startLine,
      end_line: endLine,
      unified_diff: buildUnifiedDiff(normFile, startLine, search, replace),
    });
  }

  const allVerified = edits.length > 0 && edits.every(e => e.verified);
  const warning = secretDetected
    ? "SECRET_IN_PATCH"
    : allVerified ? null : "UNVERIFIED_PATCH_EDIT";

  return {
    summary: doc.summary,
    edits,
    verified: allVerified,
    warning,
  };
}
