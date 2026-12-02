import { csrfFor, safeEqual } from "./util.mjs";

export const SECURITY_HEADERS = {
  "content-security-policy":
    "default-src 'none'; style-src 'self'; font-src 'self'; script-src 'self'; connect-src 'self'; img-src 'self' data: blob:; form-action 'self'; base-uri 'none'; frame-ancestors 'none'",
  "x-content-type-options": "nosniff",
  "referrer-policy": "same-origin",
  "x-frame-options": "DENY",
};

export function send(res, status, body, headers = {}) {
  const buf = Buffer.isBuffer(body) ? body : Buffer.from(String(body), "utf8");
  res.writeHead(status, { ...SECURITY_HEADERS, "content-length": buf.length, ...headers });
  res.end(buf);
}
export function sendHtml(res, status, html, headers = {}) {
  send(res, status, html, { "content-type": "text/html; charset=utf-8", "cache-control": "no-store", ...headers });
}
export function sendJson(res, status, obj, headers = {}) {
  send(res, status, JSON.stringify(obj), { "content-type": "application/json; charset=utf-8", "cache-control": "no-store", ...headers });
}
export function redirect(res, location, headers = {}) {
  res.writeHead(303, { ...SECURITY_HEADERS, location, "cache-control": "no-store", ...headers });
  res.end();
}

export function parseCookies(header) {
  const out = {};
  for (const part of String(header ?? "").split(";")) {
    const i = part.indexOf("=");
    if (i < 0) continue;
    const k = part.slice(0, i).trim();
    if (k) out[k] = decodeURIComponent(part.slice(i + 1).trim());
  }
  return out;
}

export function cookie(name, value, { maxAge = 60 * 60 * 24 * 30, secure = false } = {}) {
  return (
    name + "=" + encodeURIComponent(value) +
    "; Path=/; HttpOnly; SameSite=Strict" +
    (maxAge === null || maxAge === undefined ? "" : "; Max-Age=" + Math.max(0, Math.floor(maxAge))) +
    (secure ? "; Secure" : "")
  );
}

const LOOPBACK = new Set(["127.0.0.1", "::1", "::ffff:127.0.0.1"]);

/**
 * The address used for rate limits. Behind the local Caddy proxy every request appears to come from
 * loopback, so an X-Forwarded-For value is honoured only when the direct peer really is loopback.
 * The first hop is the client; Caddy appends to the header and cannot be reached from outside except
 * through itself. A malformed value falls back to the socket address.
 */
export function clientIp(req) {
  const remote = String(req.socket?.remoteAddress ?? "unknown");
  if (!LOOPBACK.has(remote)) return remote;
  const raw = req.headers?.["x-forwarded-for"];
  const value = Array.isArray(raw) ? raw[0] : raw;
  const first = String(value ?? "").split(",")[0].trim();
  return /^[0-9a-fA-F:.]{3,64}$/.test(first) ? first : remote;
}

export const MAX_BODY = 32 * 1024;
export class TooLarge extends Error {}

export function readBody(req) {
  return new Promise((resolve, reject) => {
    let size = 0;
    const chunks = [];
    let tooLarge = false;
    req.on("data", (c) => {
      size += c.length;
      if (size > MAX_BODY) tooLarge = true;
      if (size > 1024 * 1024) { reject(new TooLarge()); req.destroy(); return; }
      if (!tooLarge) chunks.push(c);
    });
    req.on("end", () => {
      if (tooLarge) reject(new TooLarge());
      else resolve(Buffer.concat(chunks).toString("utf8"));
    });
    req.on("error", reject);
  });
}

export async function readInput(req) {
  const raw = await readBody(req);
  const type = String(req.headers["content-type"] ?? "");
  if (type.includes("application/json")) {
    if (!raw.trim()) return {};
    try {
      const v = JSON.parse(raw);
      return v && typeof v === "object" ? v : {};
    } catch {
      return null;
    }
  }
  const out = {};
  const params = new URLSearchParams(raw);
  for (const [k, v] of params) out[k] = v;
  return out;
}

/** Cookie-authenticated mutations must carry sha256-derived CSRF, constant-time compared. */
export function csrfOk(req, auth, input) {
  if (auth.via !== "cookie") return true;
  // A JSON body is not something a cross-origin HTML form can produce: application/json forces a
  // CORS preflight, and SameSite=Strict already withholds the cookie cross-site. So the JSON API is
  // protected by its content type, and the derived token is required for form-encoded writes, which
  // a cross-site <form> *can* produce.
  const type = String(req.headers["content-type"] ?? "");
  if (type.includes("application/json") && String(req.url ?? "").startsWith("/api/")) {
    // Still refuse a request a browser told us came from another site. A browser cannot send
    // application/json cross-origin without a CORS preflight, but a same-site sibling origin can,
    // and there is no cost to rejecting the Origin it admits to.
    const o = req.headers.origin;
    if (!o || o === "null") return true;
    try { return new URL(o).host === req.headers.host; } catch { return false; }
  }
  const sent = req.headers["x-csrf-token"] ?? input?.csrf ?? input?._csrf ?? "";
  if (!safeEqual(sent, csrfFor(auth.token))) return false;
  // Origin is a weaker second signal: with Referrer-Policy: no-referrer Chromium sends
  // "Origin: null" even for our own form POST, so a present, non-null, foreign Origin is rejected
  // but null/absent is not.
  const origin = req.headers.origin;
  if (origin && origin !== "null") {
    try {
      if (new URL(origin).host !== req.headers.host) return false;
    } catch {
      return false;
    }
  }
  return true;
}
