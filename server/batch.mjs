import { AjvJsonSchemaValidator } from "@modelcontextprotocol/sdk/validation/ajv";
import { requireGemini } from "./browser-safety.mjs";

const itemId = { type: "string", pattern: "^[A-Za-z][A-Za-z0-9_-]{0,39}$" };
export const queueProperties = {
  priority: {
    type: "string", enum: ["low", "normal", "high"], default: "normal",
    description: "Scheduling preference among independent waiting tasks.",
  },
  queue_timeout_seconds: {
    type: "integer", minimum: 0, maximum: 3600, default: 0,
    description: "Maximum time waiting for a slot, including dependencies. Zero disables expiry.",
  },
};

export function batchSchema(common) {
  return {
    type: "object", additionalProperties: false, required: ["tasks"],
    properties: {
      tasks: {
        type: "array", minItems: 2, maxItems: 10,
        items: {
          type: "object", additionalProperties: false, required: ["id", "prompt"],
          properties: {
            id: itemId,
            depends_on: {
              type: "array", items: itemId, uniqueItems: true, maxItems: 9,
              description: "IDs of earlier items that must succeed first. No text is copied.",
            },
            result_check: {
              type: "string", enum: ["json_object", "verified_review", "verified_patch"],
              description: "Optional strict JSON object, parsed review_structured with verified locations, or parsed patch_structured with verified snapshot hunks.",
            },
            ...common, ...queueProperties,
          },
        },
      },
      wait_seconds: { type: "integer", minimum: 0, maximum: 25, default: 0 },
    },
  };
}

// The low-level MCP server does not enforce tool schemas. Validate the entire
// envelope before creating recovery markers or letting any worker start.
export function batchValidator(schema) {
  const validate = new AjvJsonSchemaValidator().getValidator(schema);
  return args => {
    if (!validate(args).valid) return { ok: false, error: "INVALID_BATCH" };
    const seen = new Set();
    for (const [index, item] of args.tasks.entries()) {
      const invalid = error => ({ ok: false, error, item_index: index });
      if (seen.has(item.id)) return invalid("DUPLICATE_ITEM_ID");
      // Backward references guarantee acyclicity even with FIFO session locks.
      if (item.depends_on?.some(id => !seen.has(id))) return invalid("INVALID_DEPENDENCY");
      if (!item.prompt.trim()) return invalid("EMPTY_PROMPT");
      if (item.conversation_url) requireGemini(item.conversation_url);
      if (item.timeout_seconds !== undefined && !Number.isSafeInteger(item.timeout_seconds)) {
        return invalid("INVALID_TIMEOUT");
      }
      if (item.result_check === "verified_review" && item.preset !== "review_structured") {
        return invalid("INVALID_RESULT_CHECK");
      }
      if (item.result_check === "verified_patch" && item.preset !== "patch_structured") {
        return invalid("INVALID_RESULT_CHECK");
      }
      seen.add(item.id);
    }
    return null;
  };
}

export function passesResultCheck(check, result) {
  if (check === "verified_review") {
    return !result.review_warning && Array.isArray(result.review?.findings) &&
      result.review.findings.every(f => f.location_verified === true);
  }
  if (check === "verified_patch") {
    return !result.patch_warning && result.patch?.verified === true &&
      Array.isArray(result.patch?.edits) && result.patch.edits.length > 0;
  }
  if (check === "json_object") {
    try {
      const obj = JSON.parse(result.response);
      return obj !== null && typeof obj === "object" && !Array.isArray(obj);
    } catch { return false; }
  }
  return false;
}

// Keep full responses and potentially sensitive context details behind an
// individual task lookup. Batch polling is bounded regardless of reply size.
export function batchTotals(items) {
  const counts = { queued: 0, running: 0, completed: 0, failed: 0, login_required: 0, skipped: 0, cancelled: 0 };
  for (const t of items) counts[t.status] = (counts[t.status] || 0) + 1;
  const status = counts.running || counts.queued ? "running"
    : counts.interrupted ? "interrupted"
    : counts.failed || counts.login_required ? "failed"
    : counts.cancelled ? "cancelled"
    : counts.skipped ? "failed" : "completed";
  return { ok: status !== "failed" && status !== "interrupted", status, counts };
}

export function summarizeBatch(tasks) {
  const ordered = [...tasks].sort((a, b) => (a.batch_index ?? 0) - (b.batch_index ?? 0));
  const totals = batchTotals(ordered);
  const allInterrupted = ordered.every(t => t.status === "interrupted");
  const hasInterrupted = ordered.some(t => t.status === "interrupted");
  const hasHistory = ordered.some(t => t.recovered_from_history);
  if (allInterrupted) {
    const { batch_id, batch_size } = ordered[0];
    return {
      ok: false, batch_id, batch_size, status: "interrupted", partial: ordered.length < batch_size,
      counts: totals.counts,
      tasks: ordered.map(({ task_id, batch_index, phase, status, error, started_at }) =>
        ({ task_id, batch_index, phase, status, error, started_at })),
      message: "Only interrupted items are available. Check the original chats before retrying. No automatic replay.",
    };
  }
  const includeIndex = ordered[0].batch_size > ordered.length || hasInterrupted || hasHistory;
  const items = ordered.map(t => {
    return {
      ...(t.item_id !== undefined && { id: t.item_id }),
      task_id: t.task_id,
      ...(t.depends_on !== undefined && { depends_on: t.depends_on }),
      ...(includeIndex && t.batch_index != null && { batch_index: t.batch_index }),
      status: t.status, phase: t.phase, started_at: t.started_at,
      queue_position: t.queue_position, wait_reason: t.wait_reason ?? null,
      response_chars: t.response_chars, error: t.error, result_check: t.result_check,
      ...(t.recovered_from_history && { recovered_from_history: true, response_cached: false }),
      session_warning: t.details?.session_warning, review_warning: t.details?.review_warning,
      patch_warning: t.details?.patch_warning,
    };
  });
  const workflow = ordered[0].strategy
    ? { strategy: ordered[0].strategy, final_task_id: ordered.at(-1).task_id } : {};
  const { batch_id, batch_size } = ordered[0];
  return {
    ...totals, batch_id, ...workflow, tasks: items,
    ...(batch_size > ordered.length && { batch_size, partial: true }),
    ...(hasInterrupted && {
      batch_size,
      message: "Some items were interrupted when the previous server exited. Check the listed tasks and original chats before retrying. No automatic replay.",
    }),
    ...(!hasInterrupted && hasHistory && {
      batch_size,
      recovered_from_history: true,
      message: "Batch finished in a previous MCP process. Poll individual task_id values for conversation_url/session_key and read via gemini_web_read_chat without resending.",
    }),
  };
}
