export function normalizeModelAlias(raw) {
  if (!raw) return null;
  const s = String(raw).trim().toLowerCase();
  if (/自动|auto/.test(s)) return "auto";
  if (/氦|helium|fast|快速/.test(s)) return "helium";
  if (/neon|pro/.test(s)) return "neon";
  return null;
}

// Only inspect the caller's instructions. Do not read files or send a classifier request.
export function chooseThinking({ requested, model, uiMode, prompt, preset, context_files, git_diff, attachments }) {
  if (requested !== "auto") return requested;
  if (uiMode !== "chat" || normalizeModelAlias(model) !== "neon") return null;
  if (["review_diff", "review_structured", "arch_critique", "bug_diagnosis"].includes(preset) ||
      /审查|架构|并发|诊断|推导|证明|数学|方程|不等式|概率|算法|复杂度|验算|组合数|求解|整除/.test(prompt) ||
      /\b(review|architecture|concurrency|diagnose|derive|prove|proof|math|equation|probability|algorithm|complexity)\b/i.test(prompt)) return "high";
  if (preset || context_files?.length || git_diff || attachments?.length ||
      /代码|函数|编程|脚本|测试|实现|调试|修复|重构|\b(code|function|implement|script|tests?|debug|fix|refactor)\b/i.test(prompt)) return "medium";
  return prompt.length <= 120 || /翻译|\btranslate\b/i.test(prompt) ? "low" : "medium";
}

const stages = ["queue_ms", "prepare_ms", "browser_ready_ms", "model_switch_ms", "context_pack_ms",
  "upload_ms", "input_ms", "submit_ms", "first_text_ms", "generation_ms", "finalize_ms", "total_ms"];
const capacity = 100;
const ratio = (a, b) => b ? a / b : null;
function percentiles(values) {
  values.sort((a, b) => a - b);
  const count = values.length;
  const rank = p => values[Math.ceil(count * p) - 1] ?? null;
  return { count, p50: rank(0.5), p95: rank(0.95) };
}

// Copy only numbers and fixed categories, never retain a result, prompt, URL or path.
export class RequestMetrics {
  #rows = [];

  record(result, attemptedReconnect = false) {
    const ok = Boolean(result.ok);
    const row = {
      ok, cancelled: result.error === "CANCELLED",
      reconnect: attemptedReconnect || result.reconnect_count > 0 || result.error === "RECONNECT_FAILED",
    };
    if (ok) {
      row.model = normalizeModelAlias(result.active_model) || "unknown";
      row.thinking = ["low", "medium", "high", "task"].includes(result.thinking_level)
        ? result.thinking_level : "unknown";
      row.fast = result.completion_method === "verified_actions";
      const pack = result.context_packing;
      if (pack?.mode === "incremental") {
        row.reused = pack.reused_files?.length ?? 0;
        row.included = pack.included_files?.length ?? 0;
      }
      for (const key of stages) {
        const value = result.timing?.[key];
        if (Number.isSafeInteger(value) && value >= 0) row[key] = value;
      }
      const overhead = row.total_ms - row.first_text_ms - row.generation_ms;
      if (overhead >= 0) row.overhead_ms = overhead;
    }
    this.#rows.push(row);
    if (this.#rows.length > capacity) this.#rows.shift();
  }

  snapshot() {
    const rows = this.#rows;
    const done = rows.filter(r => r.ok);
    const cancelled = rows.filter(r => r.cancelled).length;
    const attempts = rows.filter(r => !r.cancelled && r.reconnect).length;
    const recovered = done.filter(r => r.reconnect).length;
    const sum = key => done.reduce((total, r) => total + (r[key] || 0), 0);
    const reused = sum("reused"), included = sum("included");
    const distribution = key => {
      const bins = {};
      for (const r of done) bins[r[key]] = (bins[r[key]] || 0) + 1;
      return bins;
    };
    return {
      ok: true, capacity, requests: rows.length, completed: done.length,
      failed: rows.length - done.length - cancelled, cancelled,
      success_rate: ratio(done.length, rows.length - cancelled),
      reconnect_requests: attempts, recovered, reconnect_success_rate: ratio(recovered, attempts),
      incremental: { reused, included, reuse_rate: ratio(reused, reused + included) },
      models: distribution("model"), thinking: distribution("thinking"),
      verified_actions: done.filter(r => r.fast).length,
      timing: Object.fromEntries([...stages, "overhead_ms"].map(key =>
        [key, percentiles(done.map(r => r[key]).filter(Number.isFinite))])),
    };
  }
}
