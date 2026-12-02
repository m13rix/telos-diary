import crypto from "node:crypto";

export const now = () => Date.now();
export const iso = (ms) => new Date(ms).toISOString();

export function sha256(s) {
  return crypto.createHash("sha256").update(String(s), "utf8").digest("hex");
}
export function token() {
  return crypto.randomBytes(24).toString("base64url");
}
export function newId(prefix) {
  return prefix + crypto.randomBytes(8).toString("hex");
}
/** The CSRF token is derived from the session token, so it needs no storage and rotates with it. */
export function csrfFor(sessionToken) {
  return sha256("td3:csrf:" + sessionToken).slice(0, 32);
}
export function safeEqual(a, b) {
  const A = Buffer.from(String(a ?? ""), "utf8");
  const B = Buffer.from(String(b ?? ""), "utf8");
  if (A.length !== B.length) return false;
  return crypto.timingSafeEqual(A, B);
}

/**
 * Text that will be displayed is normalised once, on the way in, and never again:
 * NFC, no C0/C1 controls, no bidi overrides or isolates, no zero-width joiners, single spaces.
 * The point is not "clean text" for its own sake: U+202E makes "Simpsons" render as "snospmiS",
 * and a line that renders differently from what it says is a lie on a trust surface.
 */
const STRIP = /[\u0000-\u0008\u000B\u000C\u000E-\u001F\u007F-\u009F\u061C\u200B-\u200F\u202A-\u202E\u2060-\u2064\u2066-\u2069\uFEFF]/g;
export function normText(value) {
  if (typeof value !== "string") return "";
  return value
    .normalize("NFC")
    .replace(STRIP, "")
    .replace(/\s+/g, " ")
    .trim();
}

export const OP_KEY = /^[A-Za-z0-9_-]{8,64}$/;
export const MAX_TEXT = 400;
export const MAX_ENTRIES = 50;
export const MAX_NAME = 40;

export function validDate(s) {
  if (typeof s !== "string" || !/^\d{4}-\d{2}-\d{2}$/.test(s)) return false;
  const d = new Date(s + "T00:00:00Z");
  return !Number.isNaN(d.getTime()) && d.toISOString().slice(0, 10) === s;
}
export function addDays(date, n) {
  const d = new Date(date + "T00:00:00Z");
  d.setUTCDate(d.getUTCDate() + n);
  return d.toISOString().slice(0, 10);
}
export function entryId(text) {
  return "e_" + sha256("td3:entry:" + text).slice(0, 12);
}

export function esc(value) {
  return String(value ?? "")
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&#39;");
}

export const TIME = /^([01]\d|2[0-3]):[0-5]\d$/;
export function validTime(s) { return typeof s === "string" && TIME.test(s); }

/** ISO weekday, Monday=1 .. Sunday=7, from a YYYY-MM-DD date. Pure UTC arithmetic. */
export function weekdayOf(date) {
  const d = new Date(date + "T00:00:00Z");
  return d.getUTCDay() === 0 ? 7 : d.getUTCDay();
}
export function daysBetween(from, to) {
  return Math.round((Date.parse(to + "T00:00:00Z") - Date.parse(from + "T00:00:00Z")) / 86400000);
}
export function dateRange(from, to, cap = 400) {
  const out = [];
  for (let d = from; d <= to; d = addDays(d, 1)) {
    out.push(d);
    if (out.length > cap) return out;
  }
  return out;
}

/**
 * A school year starts on 1 September. It is a *label*, never a source of recurrence: recurrence is
 * always an explicit pattern version with its own valid range, so a new year can never inherit last
 * year's timetable by arithmetic.
 */
export function schoolYearOf(date) {
  const y = Number(date.slice(0, 4));
  const start = date >= y + "-09-01" ? y : y - 1;
  return start + "-" + (start + 1);
}

/** Deterministic JSON (sorted keys) for content hashes, receipts and idempotency comparison. */
export function stableStringify(value) {
  if (value === null || typeof value !== "object") return JSON.stringify(value);
  if (Array.isArray(value)) return "[" + value.map(stableStringify).join(",") + "]";
  return "{" + Object.keys(value).sort().map((k) => JSON.stringify(k) + ":" + stableStringify(value[k])).join(",") + "}";
}
export function contentHash(value) { return sha256("td3:content:" + stableStringify(value)); }
export function parseJson(s, fallback = null) {
  if (!s) return fallback;
  try { const v = JSON.parse(s); return v ?? fallback; } catch { return fallback; }
}
