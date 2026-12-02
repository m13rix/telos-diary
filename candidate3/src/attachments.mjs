import crypto from "node:crypto";
import { now, newId } from "./util.mjs";

/**
 * Homework attachments: bytes in SQLite, policy in code.
 *
 * Storage is a BLOB in the same file as the log, so the existing backup/restore carries the bytes
 * and there is no filesystem blob tree to lose, chmod or leak through a static handler. Nothing in
 * this module decides *who* may see a file: it only stores, sniffs and returns metadata. Visibility
 * is derived from the live add ops by store.mjs, because the op log is the only liveness authority.
 *
 * This module deliberately does not import store.mjs (no cycle): store passes an isReferencedLive
 * predicate when it needs one.
 */

/** A safe raster image may be rendered inline. Everything else is an opaque download. */
export const SAFE_TYPES = new Set(["image/jpeg", "image/png", "image/gif", "image/webp"]);
export const ATTACHMENT_ID = /^att_[0-9a-f]{16}$/;
export const MAX_FILE_NAME = 120;

function envInt(env, name, fallback) {
  const n = Number(env?.[name]);
  return Number.isFinite(n) && n >= 0 ? Math.floor(n) : fallback;
}

/** Exact env names; defaults are the production numbers agreed with the operator. */
export function limits(env = process.env) {
  return {
    /** per file, 10 MiB */
    maxBytes: envInt(env, "TD_ATTACHMENT_MAX_BYTES", 10 * 1024 * 1024),
    /** per operation/entry, 10 */
    maxCount: envInt(env, "TD_ATTACHMENT_MAX_COUNT", 10),
    /** per participant, 100 MiB */
    userBytes: envInt(env, "TD_ATTACHMENT_USER_BYTES", 100 * 1024 * 1024),
    /** per class, 128 MiB */
    classBytes: envInt(env, "TD_ATTACHMENT_CLASS_BYTES", 128 * 1024 * 1024),
    /** whole database, 128 MiB — keeps 14 daily backups under ~1.8 GiB */
    totalBytes: envInt(env, "TD_ATTACHMENT_TOTAL_BYTES", 128 * 1024 * 1024),
    /** at most this many upload bodies are buffered at once (10 MiB each) */
    maxBuffered: Math.max(1, envInt(env, "TD_ATTACHMENT_MAX_BUFFERED", 2)),
    /** unreferenced staging rows are collected after this many days */
    stagingDays: envInt(env, "TD_ATTACHMENT_STAGING_DAYS", 14),
    /** absolute deadline for one raw upload body; a drip client must not hold a buffer slot */
    deadlineMs: envInt(env, "TD_ATTACHMENT_UPLOAD_DEADLINE_MS", 120000),
    /** total bytes of download payloads in memory at once, across all requests */
    downloadBytes: envInt(env, "TD_ATTACHMENT_DOWNLOAD_BYTES", 32 * 1024 * 1024),
  };
}

export const sha256Bytes = (buf) => crypto.createHash("sha256").update(buf).digest("hex");

/**
 * The name a human typed. It is display metadata, never a path: separators become "_", control and
 * bidi characters are removed (a filename that renders differently from what it says is a lie), and
 * the extension is preserved when truncating.
 */
export function cleanFileName(raw) {
  let s = String(raw ?? "").normalize("NFC");
  s = s.replace(/[\u0000-\u001F\u007F-\u009F\u061C\u200B-\u200F\u202A-\u202E\u2060-\u2064\u2066-\u2069\uFEFF]/g, "");
  s = s.replace(/[\\/]+/g, "_").replace(/\s+/g, " ").trim();
  s = s.replace(/^[. ]+/, "");
  if (s.length > MAX_FILE_NAME) {
    const dot = s.lastIndexOf(".");
    const ext = dot > 0 && s.length - dot <= 16 ? s.slice(dot) : "";
    s = s.slice(0, Math.max(1, MAX_FILE_NAME - ext.length)) + ext;
  }
  return s || "file";
}

/** Magic-byte sniffing only. A declared Content-Type is never trusted or stored. */
export function sniff(buf) {
  if (!buf || buf.length < 4) return null;
  if (buf.length >= 3 && buf[0] === 0xff && buf[1] === 0xd8 && buf[2] === 0xff) return "image/jpeg";
  if (buf.length >= 8 && buf[0] === 0x89 && buf[1] === 0x50 && buf[2] === 0x4e && buf[3] === 0x47 &&
      buf[4] === 0x0d && buf[5] === 0x0a && buf[6] === 0x1a && buf[7] === 0x0a) return "image/png";
  if (buf.length >= 6) {
    const h = buf.toString("latin1", 0, 6);
    if (h === "GIF87a" || h === "GIF89a") return "image/gif";
  }
  if (buf.length >= 12 && buf.toString("latin1", 0, 4) === "RIFF" && buf.toString("latin1", 8, 12) === "WEBP") return "image/webp";
  return null;
}

export function attachmentUrl(id) {
  return "/api/attachments/" + encodeURIComponent(id);
}

const META_COLS = "id, class_id, cell_id, participant_id, upload_id, name, size, content_type, safe_type, sha256, created_at";

export function metaOf(row) {
  if (!row) return null;
  return { id: row.id, name: row.name, size: Number(row.size), contentType: row.content_type, url: attachmentUrl(row.id) };
}

/** Stored op column -> file ids. NULL (a pre-attachment op) and '[]' both mean none. */
export function idsOf(rawJson) {
  if (!rawJson) return [];
  try {
    const v = JSON.parse(rawJson);
    return Array.isArray(v) ? v.filter((x) => typeof x === "string" && ATTACHMENT_ID.test(x)) : [];
  } catch {
    return [];
  }
}

/**
 * Canonical list for an add op: unique, ascending. Order is not payload, so a client that re-sends
 * the same files in another order is a replay rather than a different operation. Returns null when
 * the value is not a list of attachment ids at all (caller answers 400).
 */
export function canonicalIds(value) {
  if (value == null) return [];
  if (!Array.isArray(value)) return null;
  const out = [];
  for (const v of value) {
    if (typeof v !== "string" || !ATTACHMENT_ID.test(v)) return null;
    if (!out.includes(v)) out.push(v);
  }
  out.sort();
  return out;
}

export function metaIndex(db, ids) {
  const out = new Map();
  const list = [...new Set(ids)];
  for (let i = 0; i < list.length; i += 400) {
    const chunk = list.slice(i, i + 400);
    const rows = db.prepare("SELECT " + META_COLS + " FROM attachments WHERE id IN (" + chunk.map(() => "?").join(",") + ")").all(...chunk);
    for (const r of rows) out.set(r.id, metaOf(r));
  }
  return out;
}

export function getAttachment(db, id) {
  return db.prepare("SELECT " + META_COLS + " FROM attachments WHERE id = ?").get(String(id ?? "")) ?? null;
}

export function getBytes(db, id) {
  const row = db.prepare("SELECT bytes FROM attachments WHERE id = ?").get(String(id ?? ""));
  if (!row) return null;
  return Buffer.isBuffer(row.bytes) ? row.bytes : Buffer.from(row.bytes);
}

function sum(db, sql, ...args) {
  return Number(db.prepare(sql).get(...args).n ?? 0);
}

/** Which byte budget an upload would break, or null. Checked synchronously, inside the write. */
export function quotaScope(db, { participantId, classId }, addBytes) {
  const L = limits();
  if (sum(db, "SELECT COALESCE(SUM(size),0) n FROM attachments") + addBytes > L.totalBytes) return "total";
  if (sum(db, "SELECT COALESCE(SUM(size),0) n FROM attachments WHERE class_id = ?", classId) + addBytes > L.classBytes) return "class";
  if (sum(db, "SELECT COALESCE(SUM(size),0) n FROM attachments WHERE participant_id = ?", participantId) + addBytes > L.userBytes) return "user";
  return null;
}

/**
 * Persist one upload. Idempotent on (participant, upload-id): the same bytes and name replay 200;
 * anything else under that id is a client bug and is refused rather than silently overwritten.
 * Quota is re-read here, after the body has been buffered, so two concurrent uploads cannot both
 * pass a stale pre-check.
 */
export function createAttachment(db, spec) {
  const L = limits();
  const { classId, cellId, participantId, uploadId, bytes } = spec;
  const name = cleanFileName(spec.name);
  if (!Buffer.isBuffer(bytes)) return { status: 400, error: "bad-body" };
  if (!bytes.length) return { status: 400, error: "empty-file" };
  if (bytes.length > L.maxBytes) return { status: 413, error: "too-large" };
  const digest = sha256Bytes(bytes);

  const prior = db.prepare("SELECT " + META_COLS + ", sha256 FROM attachments WHERE participant_id = ? AND upload_id = ?")
    .get(participantId, uploadId);
  if (prior) {
    if (prior.cell_id !== cellId) return { status: 400, error: "upload-id-used-elsewhere" };
    if (prior.name !== name || prior.sha256 !== digest || Number(prior.size) !== bytes.length) {
      return { status: 400, error: "upload-id-reused-with-different-payload" };
    }
    return { status: 200, replayed: true, attachment: metaOf(prior) };
  }

  const safeType = sniff(bytes);
  const contentType = safeType ?? "application/octet-stream";
  const id = newId("att_");
  // Expired, never-referenced drafts must not hold quota: collect them *before* measuring, always.
  // (The delete never touches a row any op mentions, live or not.)
  cleanupStaging(db, { force: true });
  db.exec("SAVEPOINT attachment_write");
  try {
    const over = quotaScope(db, { participantId, classId }, bytes.length);
    if (over) {
      db.exec("ROLLBACK TO attachment_write; RELEASE attachment_write");
      return { status: 413, error: "attachment-quota", scope: over };
    }
    db.prepare(
      "INSERT INTO attachments(id,class_id,cell_id,participant_id,upload_id,name,size,content_type,safe_type,sha256,bytes,created_at) " +
      "VALUES(?,?,?,?,?,?,?,?,?,?,?,?)"
    ).run(id, classId, cellId, participantId, uploadId, name, bytes.length, contentType, safeType, digest, bytes, now());
    db.exec("RELEASE attachment_write");
  } catch (e) {
    try { db.exec("ROLLBACK TO attachment_write; RELEASE attachment_write"); } catch {}
    const again = db.prepare("SELECT " + META_COLS + " FROM attachments WHERE participant_id = ? AND upload_id = ?")
      .get(participantId, uploadId);
    if (again) return { status: 200, replayed: true, attachment: metaOf(again) };
    throw e;
  }
  return { status: 201, attachment: { id, name, size: bytes.length, contentType, url: attachmentUrl(id) } };
}

/**
 * A file is downloadable when its bytes are reachable at all: a live add assertion that names it,
 * the uploader's own staging row, or (for a held/removed assertion) its own author. A steward gets
 * a held file for review, never another person's unreferenced staging draft.
 */
export function mayDownload(db, viewer, row, { referencing, live, held }) {
  if (!row) return false;
  if (!referencing.length) return row.participant_id === viewer.id;
  if (referencing.some((o) => live.has(o.seq))) return true;
  if (referencing.some((o) => o.participant_id === viewer.id || row.participant_id === viewer.id)) return true;
  // A withheld assertion still belongs to the moderation record; a removed one does not.
  if (viewer.steward && referencing.some((o) => held.has(o.seq))) return true;
  return false;
}

/** Conservative staging collection: never a row any op mentions, live or not. */
let lastCleanup = 0;
export function cleanupStaging(db, { force = false } = {}) {
  const L = limits();
  const t = now();
  if (!force && t - lastCleanup < 3600000) return 0;
  lastCleanup = t;
  const cutoff = t - L.stagingDays * 86400000;
  const r = db.prepare(
    "DELETE FROM attachments WHERE created_at < ? AND id NOT IN (" +
    "SELECT j.value FROM ops, json_each(CASE WHEN json_valid(ops.attachments) THEN ops.attachments ELSE '[]' END) AS j)"
  ).run(cutoff);
  return Number(r.changes ?? 0);
}

/* ---- bounded buffering: at most N upload bodies in memory, and no body is kept past the cap ---- */
let buffered = 0;
export function beginBuffered(max = limits().maxBuffered) {
  if (buffered >= max) return false;
  buffered++;
  return true;
}
export function endBuffered() { if (buffered > 0) buffered--; }
export function bufferedCount() { return buffered; }

/**
 * Download memory budget. A BLOB read materialises the whole file, so a handful of concurrent large
 * downloads could exhaust a small host even though uploads are capped. Reserve the declared size
 * before reading; the caller releases exactly once when the response finishes or errors.
 */
let reservedDownloadBytes = 0;
export function reserveDownload(bytes, max = limits().downloadBytes) {
  const n = Math.max(0, Number(bytes) || 0);
  if (reservedDownloadBytes + n > max) return null;
  reservedDownloadBytes += n;
  let released = false;
  return {
    bytes: n,
    release() {
      if (released) return;
      released = true;
      reservedDownloadBytes = Math.max(0, reservedDownloadBytes - n);
    },
  };
}
export function reservedDownloads() { return reservedDownloadBytes; }

export class UploadTooLarge extends Error {
  constructor() { super("upload-too-large"); this.name = "UploadTooLarge"; }
}
export class UploadTimeout extends Error {
  constructor() { super("upload-timeout"); this.name = "UploadTimeout"; }
}

/**
 * Read a raw upload with a hard cap and an absolute deadline.
 *
 * Over the cap: the accumulated chunks are released and the rest of the body is *drained* (or the
 * deadline ends it) so the client gets a real 413 on a healthy socket, while memory stays bounded.
 * Over the deadline: listeners and chunks are released immediately and a typed UploadTimeout is
 * thrown, so a drip client cannot hold one of the two global buffer slots forever.
 */
export function readRawBounded(req, maxBytes, { deadlineMs = limits().deadlineMs } = {}) {
  return new Promise((resolve, reject) => {
    let size = 0;
    let tooLarge = false;
    let done = false;
    let chunks = [];
    let timer = null;

    const cleanup = () => {
      if (timer) { clearTimeout(timer); timer = null; }
      req.removeListener("data", onData);
      req.removeListener("end", onEnd);
      req.removeListener("error", onError);
      req.removeListener("aborted", onAborted);
    };
    const settle = (fn, value) => {
      if (done) return;
      done = true;
      cleanup();
      fn(value);
    };
    function onData(c) {
      size += c.length;
      if (tooLarge) return;
      if (size > maxBytes) { tooLarge = true; chunks = []; return; }
      chunks.push(c);
    }
    function onEnd() {
      if (tooLarge) settle(reject, new UploadTooLarge());
      else settle(resolve, Buffer.concat(chunks));
    }
    function onError(e) { settle(reject, e); }
    function onAborted() { settle(reject, new Error("aborted")); }

    req.on("data", onData);
    req.on("end", onEnd);
    req.on("error", onError);
    req.on("aborted", onAborted);
    if (deadlineMs > 0) {
      timer = setTimeout(() => {
        chunks = [];
        try { req.pause(); } catch {}
        settle(reject, new UploadTimeout());
      }, deadlineMs);
      if (typeof timer.unref === "function") timer.unref();
    }
  });
}

/**
 * Drain a body we are refusing before the buffer stage, without reading it into memory and without
 * waiting on it forever. On its own deadline the promise resolves anyway, so the error response is
 * not held hostage by a client that never finishes.
 */
export function drain(req, { deadlineMs = limits().deadlineMs } = {}) {
  return new Promise((resolve) => {
    if (req.readableEnded || req.complete) return resolve();
    let done = false;
    let timer = null;
    const finish = () => {
      if (done) return;
      done = true;
      if (timer) { clearTimeout(timer); timer = null; }
      req.removeListener("end", finish);
      req.removeListener("aborted", finish);
      req.removeListener("error", finish);
      resolve();
    };
    req.on("end", finish);
    req.on("aborted", finish);
    req.on("error", finish);
    req.resume();
    if (deadlineMs > 0) {
      timer = setTimeout(() => {
        try { req.pause(); } catch {}
        finish();
      }, deadlineMs);
      if (typeof timer.unref === "function") timer.unref();
    }
  });
}

/** ASCII fallback + RFC 5987 name; inline only for a sniffed safe raster. */
export function contentDisposition(name, safeType) {
  const inline = !!safeType && SAFE_TYPES.has(safeType);
  const clean = String(name ?? "file");
  const fallback = clean.replace(/[^\x20-\x7E]/g, "_").replace(/["\\]/g, "_").slice(0, MAX_FILE_NAME) || "file";
  const encoded = encodeURIComponent(clean.slice(0, MAX_FILE_NAME)).replace(/['()*]/g, (c) => "%" + c.charCodeAt(0).toString(16).toUpperCase());
  return (inline ? "inline" : "attachment") + '; filename="' + fallback + '"; filename*=UTF-8\'\'' + encoded;
}
