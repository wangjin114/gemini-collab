import fs from "node:fs";
import path from "node:path";
import crypto from "node:crypto";
import { requireGemini } from "./browser-safety.mjs";
import { domSelectors, inspectPageState } from "./edge-browser.mjs";

const MAX_IMAGES = 8;
const MAX_IMAGE_BYTES = 20 * 1024 * 1024;
const PREFIX_RX = /^[A-Za-z0-9][A-Za-z0-9_-]{0,39}$/;
const BLOCKED_DIR_SEGMENT_RX =
  /(^|[\\/])(\.git|\.ssh|\.aws|\.kube|\.gnupg|\.git-credentials|collab-accounts|edge-gemini-profile|chrome-gemini-profile|edge-gemini-sessions\.json\.(?:tasks|history|lock))([\\/]|$)/i;

export function validateSafeAssetDir(dirPath) {
  if (typeof dirPath !== "string" || !dirPath.trim()) {
    throw new Error("INVALID_ASSET_DIR");
  }
  const resolved = path.resolve(dirPath.trim());
  const parsed = path.parse(resolved);
  if (resolved === parsed.root || BLOCKED_DIR_SEGMENT_RX.test(resolved)) {
    throw new Error("INVALID_ASSET_DIR");
  }
  const parts = resolved.slice(parsed.root.length).split(path.sep).filter(Boolean);
  let current = parsed.root;
  for (const part of parts) {
    current = path.join(current, part);
    const st = fs.lstatSync(current, { throwIfNoEntry: false });
    if (!st) continue;
    if (st.isSymbolicLink() || !st.isDirectory()) {
      throw new Error("INVALID_ASSET_DIR");
    }
    let real;
    try {
      real = fs.realpathSync.native(current);
    } catch {
      throw new Error("INVALID_ASSET_DIR");
    }
    if (BLOCKED_DIR_SEGMENT_RX.test(real)) {
      throw new Error("INVALID_ASSET_DIR");
    }
  }
  return resolved;
}

export function validateSafePrefix(prefix = "gemini-image") {
  if (typeof prefix !== "string" || !PREFIX_RX.test(prefix)) {
    throw new Error("INVALID_ASSET_PREFIX");
  }
  return prefix;
}

export function sniffImageFormat(buf) {
  if (!Buffer.isBuffer(buf) || buf.length < 12) return null;
  if (buf[0] === 0x89 && buf[1] === 0x50 && buf[2] === 0x4e && buf[3] === 0x47 &&
      buf[4] === 0x0d && buf[5] === 0x0a && buf[6] === 0x1a && buf[7] === 0x0a) {
    return { ext: "png", mime: "image/png" };
  }
  if (buf[0] === 0xff && buf[1] === 0xd8 && buf[2] === 0xff) {
    return { ext: "jpg", mime: "image/jpeg" };
  }
  if (buf.subarray(0, 4).toString("ascii") === "RIFF" &&
      buf.subarray(8, 12).toString("ascii") === "WEBP") {
    return { ext: "webp", mime: "image/webp" };
  }
  const head6 = buf.subarray(0, 6).toString("ascii");
  if (head6 === "GIF87a" || head6 === "GIF89a") {
    return { ext: "gif", mime: "image/gif" };
  }
  return null;
}

export function isAllowedImageUrl(rawUrl) {
  if (typeof rawUrl !== "string" || !rawUrl) return false;
  if (/^data:image\/(?:png|jpeg|jpg|webp|gif);base64,[A-Za-z0-9+/=\s]+$/i.test(rawUrl)) {
    return true;
  }
  if (rawUrl.startsWith("blob:https://gemini.google.com/")) {
    return true;
  }
  try {
    const parsed = new URL(rawUrl);
    if (parsed.protocol !== "https:" || parsed.username || parsed.password) return false;
    const host = parsed.hostname.toLowerCase();
    return host === "gemini.google.com" ||
      host === "googleusercontent.com" || host.endsWith(".googleusercontent.com") ||
      host === "ggpht.com" || host.endsWith(".ggpht.com");
  } catch {
    return false;
  }
}

async function fetchImageBuffer(page, src) {
  if (src.startsWith("data:")) {
    const idx = src.indexOf(",");
    if (idx === -1) return { ok: false, reason: "invalid_data_url" };
    const b64 = src.slice(idx + 1).replace(/\s+/g, "");
    if (b64.length > Math.ceil((MAX_IMAGE_BYTES * 4) / 3) + 16) {
      return { ok: false, reason: "image_too_large" };
    }
    return { ok: true, buffer: Buffer.from(b64, "base64") };
  }
  if (src.startsWith("blob:https://gemini.google.com/")) {
    const b64 = await page.evaluate(async ({ blobUrl, maxBytes }) => {
      const res = await fetch(blobUrl);
      if (!res.ok) return { ok: false, reason: "blob_fetch_failed" };
      const buf = await res.arrayBuffer();
      if (buf.byteLength > maxBytes) return { ok: false, reason: "image_too_large" };
      const bytes = new Uint8Array(buf);
      let binary = "";
      const step = 0x8000;
      for (let i = 0; i < bytes.length; i += step) {
        binary += String.fromCharCode(...bytes.subarray(i, i + step));
      }
      return { ok: true, base64: btoa(binary) };
    }, { blobUrl: src, maxBytes: MAX_IMAGE_BYTES }).catch(() => ({ ok: false, reason: "blob_fetch_failed" }));
    if (!b64?.ok) return { ok: false, reason: b64?.reason || "blob_fetch_failed" };
    return { ok: true, buffer: Buffer.from(b64.base64, "base64") };
  }
  const reqCtx = page.context?.()?.request;
  if (!reqCtx || typeof reqCtx.get !== "function") {
    return { ok: false, reason: "request_context_unavailable" };
  }
  try {
    const res = await reqCtx.get(src, { timeout: 15000, maxRedirects: 5 });
    if (!res.ok()) return { ok: false, reason: "http_fetch_failed" };
    const finalUrl = res.url?.() || src;
    if (!isAllowedImageUrl(finalUrl)) return { ok: false, reason: "disallowed_redirect_url" };
    const buffer = Buffer.from(await res.body());
    if (buffer.length > MAX_IMAGE_BYTES) return { ok: false, reason: "image_too_large" };
    return { ok: true, buffer };
  } catch {
    return { ok: false, reason: "http_fetch_failed" };
  }
}

function writeBufferAtomic(targetPath, buffer) {
  const tmp = `${targetPath}.${process.pid}.${crypto.randomBytes(6).toString("hex")}.tmp`;
  fs.writeFileSync(tmp, buffer, { flag: "wx", mode: 0o600 });
  try {
    fs.renameSync(tmp, targetPath);
  } catch (err) {
    fs.rmSync(tmp, { force: true });
    throw err;
  }
}

export async function saveTurnImages(page, targetUrl, {
  output_dir,
  max_images = 4,
  prefix = "gemini-image",
} = {}) {
  const safeDir = validateSafeAssetDir(output_dir);
  const safePrefix = validateSafePrefix(prefix);
  const limit = Math.min(Math.max(Number(max_images) || 4, 1), MAX_IMAGES);

  requireGemini(page.url(), targetUrl);
  const state = await inspectPageState(page);
  if (!state.ready && state.state !== "loading_or_unrecognized") {
    return { ok: false, error: state.state.toUpperCase(), conversation_url: page.url() };
  }
  requireGemini(page.url(), targetUrl);

  const candidates = await page.evaluate(({ selectors }) => {
    const containers = [...document.querySelectorAll(selectors.responses)];
    const list = containers.length ? containers : [...document.querySelectorAll(selectors.fallback)];
    const last = list.at(-1);
    if (!last) return [];
    const vis = (el) => {
      const r = el.getBoundingClientRect();
      if (r.width === 0 || r.height === 0) return false;
      const st = getComputedStyle(el);
      return st.visibility !== "hidden" && st.display !== "none";
    };
    return [...last.querySelectorAll("img")]
      .filter(im => vis(im) && (im.naturalWidth || 0) >= 128 && (im.naturalHeight || 0) >= 128 && (im.currentSrc || im.src))
      .map(im => ({
        src: im.currentSrc || im.src,
        width: im.naturalWidth || 0,
        height: im.naturalHeight || 0,
      }));
  }, { selectors: domSelectors, collectImages: true });

  requireGemini(page.url(), targetUrl);
  if (!candidates.length) {
    return {
      ok: false,
      error: "NO_GENERATED_IMAGES",
      conversation_url: page.url(),
      message: "No generated images (>=128x128) found in the latest Gemini response turn.",
    };
  }

  validateSafeAssetDir(safeDir);
  fs.mkdirSync(safeDir, { recursive: true });
  validateSafeAssetDir(safeDir);

  const saved = [];
  const skipped = [];
  const seenHashes = new Set();

  for (const item of candidates) {
    if (saved.length >= limit) {
      skipped.push({ reason: "max_images_reached" });
      continue;
    }
    if (!isAllowedImageUrl(item.src)) {
      skipped.push({ reason: "disallowed_image_url" });
      continue;
    }
    const fetched = await fetchImageBuffer(page, item.src);
    if (!fetched.ok) {
      skipped.push({ reason: fetched.reason });
      continue;
    }
    const fmt = sniffImageFormat(fetched.buffer);
    if (!fmt) {
      skipped.push({ reason: "unsupported_image_format" });
      continue;
    }
    const sha256 = crypto.createHash("sha256").update(fetched.buffer).digest("hex");
    if (seenHashes.has(sha256)) {
      skipped.push({ reason: "duplicate_image", sha256: sha256.slice(0, 12) });
      continue;
    }
    seenHashes.add(sha256);
    const filename = `${safePrefix}-${saved.length + 1}-${sha256.slice(0, 8)}.${fmt.ext}`;
    const outPath = path.join(safeDir, filename);
    validateSafeAssetDir(safeDir);
    writeBufferAtomic(outPath, fetched.buffer);
    saved.push({
      path: outPath,
      mime: fmt.mime,
      bytes: fetched.buffer.length,
      width: item.width,
      height: item.height,
      sha256,
    });
  }

  return {
    ok: saved.length > 0,
    ...(saved.length === 0 ? { error: "NO_VALID_IMAGES_SAVED" } : {}),
    conversation_url: page.url(),
    output_dir: safeDir,
    saved,
    skipped,
  };
}
