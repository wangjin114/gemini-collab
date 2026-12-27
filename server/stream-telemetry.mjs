// Zero-payload read-only CDP/Playwright network telemetry for Gemini generation turns.
// Observes only API request lifecycle, HTTP status codes and sanitized network error codes.
// Never reads, stores or logs prompts, cookies, headers, query parameters or response bodies.

const API_HOSTS = new Set([
  "gemini.google.com",
  "geminiweb-pa.clients6.google.com",
]);
const API_PATH_RX = /StreamGenerate|executeGraphqlStream|BardFrontendService/i;
const SAFE_ERR_RX = /^[A-Z0-9_]{3,40}$/;

export function isGenerationApiUrl(rawUrl) {
  if (typeof rawUrl !== "string" || !rawUrl) return false;
  try {
    const parsed = new URL(rawUrl);
    return parsed.protocol === "https:" && API_HOSTS.has(parsed.hostname.toLowerCase()) && API_PATH_RX.test(parsed.pathname);
  } catch {
    return false;
  }
}

function sanitizeErrorCode(raw) {
  const cleaned = String(raw || "").replace(/^net::/i, "").trim().toUpperCase().replace(/[^A-Z0-9_]/g, "_");
  return SAFE_ERR_RX.test(cleaned) ? cleaned : "NETWORK_ERROR";
}

export function attachStreamTelemetry(page, startMs = Date.now()) {
  const inFlight = new Set();
  let requestsSeen = 0;
  let lastHttpStatus = null;
  let lastErrorCode = null;
  let rateLimited = false;
  let state = "idle";
  let lastEventAt = null;
  let attached = false;

  const onRequest = (req) => {
    const url = req?.url?.();
    if (!isGenerationApiUrl(url)) return;
    inFlight.add(req);
    requestsSeen++;
    state = "streaming";
    rateLimited = false;
    lastEventAt = Date.now();
  };

  const onResponse = (res) => {
    const req = res?.request?.();
    const url = res?.url?.() || req?.url?.();
    if (!isGenerationApiUrl(url)) return;
    const status = Number(res?.status?.());
    lastEventAt = Date.now();
    if (!Number.isInteger(status)) return;
    lastHttpStatus = status;
    if (status === 429) {
      rateLimited = true;
      state = "rate_limited";
      lastErrorCode = "HTTP_429";
    } else if (status >= 400) {
      state = "http_error";
      lastErrorCode = `HTTP_${status}`;
    } else if (status >= 200 && status < 300) {
      rateLimited = false;
      lastErrorCode = null;
      if (state === "rate_limited" || state === "http_error" || state === "network_failed") {
        state = inFlight.size > 0 ? "streaming" : "completed";
      }
    }
  };

  const onFinished = (req) => {
    if (!inFlight.delete(req)) return;
    lastEventAt = Date.now();
    if (inFlight.size === 0 && state === "streaming") {
      state = "completed";
    }
  };

  const onFailed = (req) => {
    const tracked = inFlight.delete(req);
    if (!tracked && !isGenerationApiUrl(req?.url?.())) return;
    lastEventAt = Date.now();
    lastErrorCode = sanitizeErrorCode(req?.failure?.()?.errorText);
    if (inFlight.size === 0 && state !== "rate_limited") {
      state = "network_failed";
    }
  };

  if (typeof page?.on === "function" && typeof page?.off === "function") {
    page.on("request", onRequest);
    page.on("response", onResponse);
    page.on("requestfinished", onFinished);
    page.on("requestfailed", onFailed);
    attached = true;
  }

  return {
    snapshot(now = Date.now()) {
      return {
        state,
        requests_seen: requestsSeen,
        active_streams: inFlight.size,
        last_http_status: lastHttpStatus,
        last_error_code: lastErrorCode,
        rate_limited: rateLimited,
        last_event_ms: lastEventAt === null ? null : Math.max(0, lastEventAt - startMs),
      };
    },
    detach() {
      if (!attached) return;
      attached = false;
      page.off("request", onRequest);
      page.off("response", onResponse);
      page.off("requestfinished", onFinished);
      page.off("requestfailed", onFailed);
      inFlight.clear();
    },
  };
}
