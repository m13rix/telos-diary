/**
 * Candidate C: a consent-based developer capability that can READ and PROPOSE, never publish.
 *
 * The design invariant, stated once:
 *
 *   authority(token, t) = scopes(token)
 *                       x (memberships(subject, t) INTERSECT frozen(token))
 *                       x {client is enabled, token chain is live, subject still exists}
 *   publish(op)          requires a human act: an explicit adoption, or a standing rule that human
 *                        created, bounded in kinds, count per day and lifetime.
 *
 * A stolen token can read what its owner can read and fill a bounded private proposal queue. It
 * cannot write the class board, cannot speak as the pupil, cannot withhold a line, and cannot touch
 * reports, notes, roles or official data. The operator registers applications and policy; it cannot
 * enroll a token for anybody, cannot name a subject, cannot approve, and cannot mint.
 */
import crypto from "node:crypto";
import { sendJson, readBody, TooLarge, MAX_BODY } from "./http.mjs";
import { normText, OP_KEY, MAX_TEXT, MAX_NAME, sha256, now, parseJson, safeEqual, validDate } from "./util.mjs";
import * as store from "./store.mjs";
import * as day2 from "./day2.mjs";
import * as tt from "./timetable.mjs";
import * as roles from "./roles.mjs";

export const API_VERSION = 1;
export const VERBS = Object.freeze(["read", "propose", "key:manage"]);
const VERB_SET = new Set(VERBS);
const OPS_KINDS = new Set(["add", "remove", "none", "unknown", "retract"]);
// A standing rule may publish additive statements only. Deletions and corrections are always a
// per-op human adoption: a stolen token must never be able to erase anything while the human sleeps.
const RULE_KINDS = new Set(["add", "none", "unknown"]);
const TOKEN_RE = /^tdc_([0-9a-f]{10})_([A-Za-z0-9_-]{43})$/;
const CLIENT_SECRET_RE = /^tdcs_([0-9a-f]{10})_([A-Za-z0-9_-]{43})$/;
const ID_RE = /^[0-9a-f]{10}$/;
const USER_ALPHABET = "ABCDEFGHJKMNPQRSTVWXYZ23456789";
const REQUEST_TTL_MS = 10 * 60000;
const POLL_INTERVAL_MS = 5000;
const ROTATE_GRACE_MAX = 900;
const AUDIT_LIMIT_PER_MIN = 20;
const THE_HEADERS = Object.freeze({ vary: "authorization", "x-td-api": "v1", "cache-control": "no-store" });

class ApiErr extends Error {
  constructor(status, code, extra = {}) { super(code); this.status = status; this.code = code; this.extra = extra; }
}
const reply = (res, status, body, headers = {}, requestId = null) =>
  sendJson(res, status, body, { ...THE_HEADERS, ...(requestId ? { "x-request-id": requestId } : {}), ...headers });

const rid = () => crypto.randomBytes(5).toString("hex");
const newDeviceCode = () => crypto.randomBytes(32).toString("base64url");
const newTokenSecret = (id) => "tdc_" + id + "_" + crypto.randomBytes(32).toString("base64url");
const newClientSecret = (id) => "tdcs_" + id + "_" + crypto.randomBytes(32).toString("base64url");
const newUserCode = () => {
  let s = "";
  for (let i = 0; i < 8; i++) s += USER_ALPHABET[crypto.randomInt(USER_ALPHABET.length)];
  return s.slice(0, 4) + "-" + s.slice(4);
};
const normUserCode = (v) => String(v ?? "").toUpperCase().replace(/[^A-Z0-9]/g, "");
const hUserCode = (v) => sha256("td7:enroll-usercode:" + normUserCode(v));
const hDeviceCode = (v) => sha256("td7:enroll-device:" + String(v ?? ""));
const hToken = (salt, v) => sha256("td7:token:" + salt + ":" + String(v ?? ""));
const hClient = (salt, v) => sha256("td7:client:" + salt + ":" + String(v ?? ""));
const opKeyFor = (domain, tokenId, raw) => ("k" + sha256("td7:" + domain + ":" + tokenId + ":" + raw)).slice(0, 41);

/* ------------------------------------------------------------------ policy and transport */

function policyRow(db) {
  return db.prepare("SELECT * FROM dev_policy WHERE id = 1").get() ?? {
    enabled: 1, host_allow: "", read_per_min: 240, propose_per_hour: 120, class_propose_per_hour: 300,
    burst_per_min: 40, pending_per_token: 20, pending_per_cell: 10, pending_per_class: 100,
    max_ttl_days: 90, max_depth: 4,
  };
}
const pol = (db) => policyRow(db);
const envNum = (name, dflt) => {
  const n = Number(process.env[name] ?? dflt);
  return Number.isFinite(n) && n > 0 ? n : dflt;
};

function allowedExtraHosts() {
  return String(process.env.TD_DEV_HOSTS ?? "").split(",").map((s) => s.trim()).filter(Boolean);
}
function hostOk(req, db) {
  const raw = String(req.headers.host ?? "");
  if (!raw) return false;
  const extra = allowedExtraHosts().concat(String(pol(db).host_allow ?? "").split(",").map((s) => s.trim()).filter(Boolean));
  if (extra.includes(raw)) return true;
  const m = /^(\[[^\]]+\]|[A-Za-z0-9.-]+)(?::(\d+))?$/.exec(raw);
  if (!m) return false;
  const host = m[1].toLowerCase();
  const port = m[2] ?? "";
  const want = String(process.env.TD_PORT ?? 7803);
  if (port && port !== want) return false;
  return host === "127.0.0.1" || host === "localhost" || host === "[::1]" || host === "::1";
}

function guard(req, res, url, db, { allowDisabled = false } = {}) {
  if (!hostOk(req, db)) { reply(res, 421, { error: "bad-host" }); return false; }
  if (req.headers.origin !== undefined || req.headers.referer !== undefined ||
      req.headers["sec-fetch-site"] !== undefined || req.headers["sec-fetch-dest"] !== undefined) {
    reply(res, 403, { error: "browser-origin" }); return false;
  }
  for (const k of ["key", "token", "secret", "api_key", "apikey", "access_token", "authorization",
    "clientSecret", "client_secret", "deviceCode", "device_code"]) {
    if (url.searchParams.has(k)) { reply(res, 400, { error: "secret-in-url" }); return false; }
  }
  if (!allowDisabled && !Number(pol(db).enabled)) { reply(res, 503, { error: "api-disabled" }); return false; }
  return true;
}

async function jsonBody(req) {
  const type = String(req.headers["content-type"] ?? "");
  if (!/^application\/json\s*(?:;|$)/i.test(type)) throw new ApiErr(415, "unsupported-media-type");
  const len = Number(req.headers["content-length"] ?? 0);
  if (Number.isFinite(len) && len > MAX_BODY) throw new ApiErr(413, "too-large");
  let raw;
  try { raw = await readBody(req); } catch (e) { if (e instanceof TooLarge) throw new ApiErr(413, "too-large"); throw e; }
  if (!raw.trim()) throw new ApiErr(400, "bad-body");
  let v;
  try { v = JSON.parse(raw); } catch { throw new ApiErr(400, "bad-body"); }
  if (!v || typeof v !== "object" || Array.isArray(v)) throw new ApiErr(400, "bad-body");
  // A *token* belongs only in the Authorization header. The client secret is the one credential that
  // is necessarily presented by the enrolling program, and only on the enrollment route.
  if (/tdc_[0-9a-f]{10}_[A-Za-z0-9_-]{43}/.test(raw)) throw new ApiErr(400, "secret-in-body");
  return v;
}

/* ------------------------------------------------------------------ durable counters and ledger */

function bump(db, bucket, windowMs, limit) {
  const w = Math.floor(now() / windowMs) * windowMs;
  db.exec("BEGIN IMMEDIATE");
  try {
    const row = db.prepare("SELECT window_start, count FROM dev_budget WHERE bucket = ?").get(bucket);
    if (!row || Number(row.window_start) !== w) {
      db.prepare("INSERT INTO dev_budget(bucket, window_start, count) VALUES(?,?,1) " +
        "ON CONFLICT(bucket) DO UPDATE SET window_start = excluded.window_start, count = 1").run(bucket, w);
      db.exec("COMMIT");
      return { ok: true, count: 1 };
    }
    if (Number(row.count) >= limit) { db.exec("ROLLBACK"); return { ok: false, count: Number(row.count) }; }
    db.prepare("UPDATE dev_budget SET count = count + 1 WHERE bucket = ?").run(bucket);
    db.exec("COMMIT");
    return { ok: true, count: Number(row.count) + 1 };
  } catch (e) { try { db.exec("ROLLBACK"); } catch {} throw e; }
}

function event(db, { tokenId = null, enrollmentId = null, kind, actor, opKey = null, detail = null }) {
  db.prepare("INSERT INTO dev_events(at, token_id, enrollment_id, kind, actor, op_key, detail) VALUES(?,?,?,?,?,?,?)")
    .run(now(), tokenId, enrollmentId, kind, actor, opKey, detail ? String(detail).slice(0, 200) : null);
}

function routeTemplate(path) {
  return String(path)
    .replace(/cel_[A-Za-z0-9_]+/g, ":cell")
    .replace(/\/days\/\d{4}-\d{2}-\d{2}/g, "/days/:date")
    .replace(/\/keys\/[0-9a-f]{10}/g, "/keys/:key")
    .replace(/\/proposals\/[0-9a-f]{10}/g, "/proposals/:proposal")
    .replace(/\/dev-clients\/[0-9a-f]{10}/g, "/dev-clients/:client")
    .replace(/\/dev-tokens\/[0-9a-f]{10}/g, "/dev-tokens/:token")
    .slice(0, 160);
}

function auditWrite(db, r) {
  if (process.env.TD_DEV_AUDIT === "0") return;
  try {
    db.prepare(
      "INSERT INTO dev_audit(at, token_id, class_id, method, route, status, outcome, target, proposal_id, op_seq, request_id, duration_ms) " +
      "VALUES(?,?,?,?,?,?,?,?,?,?,?,?)"
    ).run(now(), r.tokenId, r.classId ?? "", r.method ?? "", r.route ?? "", r.status ?? 0, r.outcome ?? "",
      r.target ?? null, r.proposalId ?? null, r.opSeq ?? null, r.requestId ?? null, r.durationMs ?? null);
  } catch { /* audit is evidence, never a gate */ }
}

/* ------------------------------------------------------------------ liveness and auth */

const membershipsOf = (db, id) =>
  db.prepare("SELECT subject, group_key AS \"group\" FROM memberships WHERE participant_id = ? ORDER BY subject").all(id);
const participantRow = (db, id) => db.prepare("SELECT * FROM participants WHERE id = ?").get(id) ?? null;
const clientRow = (db, id) => (ID_RE.test(String(id ?? "")) ? db.prepare("SELECT * FROM dev_clients WHERE id = ?").get(String(id)) : null);
export const tokenRow = (db, id) => (ID_RE.test(String(id ?? "")) ? db.prepare("SELECT * FROM dev_tokens WHERE id = ?").get(String(id)) : null);
const enrollmentRow = (db, id) => db.prepare("SELECT * FROM dev_enrollments WHERE id = ?").get(String(id ?? "")) ?? null;
export const proposalRow = (db, id) => db.prepare("SELECT * FROM dev_proposals WHERE id = ?").get(String(id ?? "")) ?? null;
const scopesOf = (row) => parseJson(row?.scopes, []);
const frozenOf = (row) => parseJson(row?.frozen, []);

/** Live facts only: every mutation is a row, so revocation survives SIGKILL and is shared by processes. */
export function liveToken(db, row) {
  if (!row) return { ok: false, reason: "not-found" };
  if (!Number(pol(db).enabled)) return { ok: false, reason: "api-disabled" };
  const client = clientRow(db, row.client_id);
  if (!client) return { ok: false, reason: "client-gone" };
  if (client.disabled_at) return { ok: false, reason: "client-disabled" };
  const t = now();
  for (let cur = row, depth = 0; cur && depth < 8; depth++) {
    if (cur.revoked_at) return { ok: false, reason: cur.id === row.id ? "revoked" : "ancestor-revoked" };
    if (cur.suspended_at) return { ok: false, reason: cur.id === row.id ? "suspended" : "ancestor-suspended" };
    if (Number(cur.expires_at) <= t) return { ok: false, reason: cur.id === row.id ? "expired" : "ancestor-expired" };
    cur = cur.parent_id ? tokenRow(db, cur.parent_id) : null;
  }
  const subject = participantRow(db, row.participant_id);
  if (!subject || subject.revoked_at) return { ok: false, reason: "subject-revoked" };
  if (subject.class_id !== row.class_id) return { ok: false, reason: "binding-gone" };
  const frozen = frozenOf(row);
  const live = membershipsOf(db, subject.id);
  const memberships = live.filter((m) => frozen.some((f) => f.subject === m.subject && f.group === m.group));
  if (!memberships.length) return { ok: false, reason: "binding-gone" };
  return { ok: true, subject, memberships, client };
}

/** Five fields, constructed here; never a spread of the human row, never a steward flag to patch. */
export function tokenViewer(token, subject, memberships) {
  return Object.freeze({
    id: subject.id, class_id: subject.class_id, name: subject.name, memberships, steward: false,
    devTokenId: token.id,
  });
}

function authenticate(db, req) {
  const header = req.headers.authorization;
  if (typeof header !== "string") return { error: "unauthenticated" };
  const m = /^Bearer ([A-Za-z0-9._~+/=-]+)$/.exec(header.trim());
  if (!m) return { error: "unauthenticated" };
  const secret = m[1];
  const parsed = TOKEN_RE.exec(secret);
  if (!parsed) {
    sha256("td7:token-miss:" + secret);
    return { error: "unauthenticated" };
  }
  const row = tokenRow(db, parsed[1]);
  if (!row) {
    sha256("td7:token-miss:" + parsed[1] + ":" + secret);
    return { error: "unauthenticated" };
  }
  const gotNow = hToken(row.salt, secret);
  const prevLive = !!(row.prev_salt && row.prev_hash && Number(row.prev_until) > now());
  const gotPrev = prevLive ? hToken(row.prev_salt, secret) : hToken("no-such-previous-salt", secret);
  const okNow = safeEqual(gotNow, row.secret_hash);
  const okPrev = safeEqual(gotPrev, prevLive ? row.prev_hash : hToken("no-such-previous", secret));
  if (!okNow && !okPrev) return { error: "unauthenticated", token: row, outcome: "bad-secret" };
  const live = liveToken(db, row);
  if (!live.ok) return { error: "unauthenticated", reason: live.reason, token: row };
  const t = now();
  try {
    db.prepare("UPDATE dev_tokens SET last_used_at = ? WHERE id = ? AND (last_used_at IS NULL OR last_used_at < ?)")
      .run(t, row.id, t - 60000);
  } catch {}
  return {
    ok: true, token: row, subject: live.subject, client: live.client, memberships: live.memberships,
    scopes: scopesOf(row), viewer: tokenViewer(row, live.subject, live.memberships),
  };
}

const hasScope = (auth, verb) => auth.scopes.includes(verb);
function requireScope(auth, verb) {
  if (!hasScope(auth, verb)) throw new ApiErr(403, "insufficient-scope", { required: verb });
}

/* ------------------------------------------------------------------ issuance: register -> enroll -> approve -> collect */

function parseScopes(v) {
  if (!Array.isArray(v) || v.length === 0 || v.length > VERBS.length) throw new ApiErr(400, "bad-scopes");
  const list = [...new Set(v.map(String))];
  if (list.some((x) => !VERB_SET.has(x))) throw new ApiErr(400, "bad-scopes");
  return VERBS.filter((x) => list.includes(x));
}

function clampTtl(db, seconds) {
  const maxDays = Number(pol(db).max_ttl_days ?? 90);
  const n = seconds == null ? 30 * 86400 : Number(seconds);
  if (!Number.isFinite(n) || n <= 0) throw new ApiErr(400, "bad-ttl");
  return Math.max(60, Math.min(Math.floor(n), maxDays * 86400)) * 1000;
}

export function createClient(db, input, actor = "operator") {
  const name = normText(input.name ?? "");
  if (!name || name.length > MAX_NAME) throw new ApiErr(400, "bad-name");
  const maxScopes = parseScopes(input.scopes);
  const id = rid();
  const salt = crypto.randomBytes(16).toString("hex");
  const secret = newClientSecret(id);
  db.prepare("INSERT INTO dev_clients(id, name, salt, secret_hash, max_scopes, created_at) VALUES(?,?,?,?,?,?)")
    .run(id, name, salt, hClient(salt, secret), JSON.stringify(maxScopes), now());
  return { clientId: id, name, maxScopes, clientSecret: secret };
}

export function listClients(db) {
  return db.prepare("SELECT id, name, max_scopes, created_at, disabled_at, disabled_by, disable_reason FROM dev_clients ORDER BY created_at DESC LIMIT 200")
    .all().map((r) => ({ clientId: r.id, name: r.name, maxScopes: parseJson(r.max_scopes, []), createdAt: r.created_at, disabledAt: r.disabled_at ?? null, disabledBy: r.disabled_by ?? null, reason: r.disable_reason ?? null }));
}

export function disableClient(db, clientId, actor, reason = null) {
  const c = clientRow(db, clientId);
  if (!c) throw new ApiErr(404, "not-found");
  db.prepare("UPDATE dev_clients SET disabled_at = COALESCE(disabled_at, ?), disabled_by = COALESCE(disabled_by, ?), disable_reason = COALESCE(disable_reason, ?) WHERE id = ?")
    .run(now(), actor, reason, clientId);
  return { clientId, disabled: true };
}

export function createEnrollment(db, input) {
  const clientId = String(input.clientId ?? "");
  const clientSecret = String(input.clientSecret ?? "");
  const c = clientRow(db, clientId);
  if (!c || c.disabled_at || !safeEqual(hClient(c.salt, clientSecret), c.secret_hash)) {
    // One uniform answer: a caller without the client secret learns nothing about the registry.
    throw new ApiErr(401, "invalid-client");
  }
  const scopes = parseScopes(input.scopes);
  const max = new Set(parseJson(c.max_scopes, []));
  if (scopes.some((s) => !max.has(s))) throw new ApiErr(403, "scope-not-registered", { registered: [...max] });
  const ttlMs = clampTtl(db, input.ttlSeconds);
  const t = now();
  const pending = Number(db.prepare("SELECT COUNT(*) AS n FROM dev_enrollments WHERE client_id = ? AND status = 'pending' AND expires_at > ?").get(c.id, t).n);
  if (pending >= 20) throw new ApiErr(429, "too-many-requests");
  const globalPending = Number(db.prepare("SELECT COUNT(*) AS n FROM dev_enrollments WHERE status = 'pending' AND expires_at > ?").get(t).n);
  if (globalPending >= 200) throw new ApiErr(429, "too-many-requests");

  const id = "req_" + rid();
  const deviceCode = newDeviceCode();
  let userCode = newUserCode();
  for (let attempt = 0; ; attempt++) {
    try {
      db.prepare(
        "INSERT INTO dev_enrollments(id, client_id, scopes, ttl_ms, created_at, expires_at, user_code_hash, device_code_hash, status) " +
        "VALUES(?,?,?,?,?,?,?,?, 'pending')"
      ).run(id, c.id, JSON.stringify(scopes), ttlMs, t, t + REQUEST_TTL_MS, hUserCode(userCode), hDeviceCode(deviceCode));
      break;
    } catch (e) { if (attempt >= 4) throw e; userCode = newUserCode(); }
  }
  event(db, { enrollmentId: id, kind: "requested", actor: "client:" + c.id, detail: c.name });
  return {
    requestId: id, userCode, deviceCode, verificationUrl: "/connect",
    expiresAt: t + REQUEST_TTL_MS, intervalSeconds: POLL_INTERVAL_MS / 1000,
    requested: { clientId: c.id, clientName: c.name, scopes, ttlSeconds: ttlMs / 1000 },
  };
}

export function enrollmentByCode(db, code) {
  const norm = normUserCode(code);
  if (norm.length !== 8) return null;
  return db.prepare("SELECT * FROM dev_enrollments WHERE user_code_hash = ?").get(hUserCode(norm)) ?? null;
}

function expireEnrollment(db, row) {
  db.exec("BEGIN IMMEDIATE");
  try {
    const upd = db.prepare("UPDATE dev_enrollments SET status = 'expired' WHERE id = ? AND status = 'pending'").run(row.id);
    if (row.token_id) {
      const tok = tokenRow(db, row.token_id);
      if (tok && !tok.revoked_at) {
        db.prepare("UPDATE dev_tokens SET revoked_at = ?, revoked_by = 'expiry', revoke_reason = 'enrollment-expired' WHERE id = ?").run(now(), tok.id);
      }
    }
    db.exec("COMMIT");
    return Number(upd.changes) === 1;
  } catch (e) { try { db.exec("ROLLBACK"); } catch {} throw e; }
}

/** Approval binds the request to the *approver*, never to a subject named by the requester. */
export function decideEnrollment(db, row, approver, decision) {
  if (!row) return { status: 404, error: "not-found" };
  const t = now();
  if (t > Number(row.expires_at)) { expireEnrollment(db, row); return { status: 410, error: "expired" }; }
  if (row.status !== "pending") return { status: 409, error: "not-pending" };
  const subject = participantRow(db, approver?.id);
  if (!subject || subject.revoked_at) return { status: 401, error: "unauthenticated" };
  const memberships = membershipsOf(db, subject.id);
  if (!memberships.length) return { status: 409, error: "no-memberships" };

  if (decision === "deny") {
    db.exec("BEGIN IMMEDIATE");
    try {
      const upd = db.prepare("UPDATE dev_enrollments SET status = 'denied', denied_at = ?, approved_by = ? WHERE id = ? AND status = 'pending'")
        .run(t, subject.id, row.id);
      if (Number(upd.changes) !== 1) { db.exec("ROLLBACK"); return { status: 409, error: "not-pending" }; }
      event(db, { enrollmentId: row.id, kind: "denied", actor: subject.id });
      db.exec("COMMIT");
    } catch (e) { try { db.exec("ROLLBACK"); } catch {} throw e; }
    return { status: 200, denied: true };
  }

  const tokenId = rid();
  const salt = crypto.randomBytes(16).toString("hex");
  const client = clientRow(db, row.client_id);
  if (!client || client.disabled_at) return { status: 409, error: "client-disabled" };
  // No usable secret exists yet: collection generates it. A dump of this row cannot replay anything.
  const placeholder = crypto.randomBytes(32).toString("base64url");
  const frozen = memberships.map((m) => ({ subject: m.subject, group: m.group }));
  const expiresAt = t + Number(row.ttl_ms);
  db.exec("BEGIN IMMEDIATE");
  try {
    const upd = db.prepare("UPDATE dev_enrollments SET status = 'approved', approved_at = ?, approved_by = ?, class_id = ?, participant_id = ?, token_id = ? WHERE id = ? AND status = 'pending'")
      .run(t, subject.id, subject.class_id, subject.id, tokenId, row.id);
    if (Number(upd.changes) !== 1) { db.exec("ROLLBACK"); return { status: 409, error: "not-pending" }; }
    db.prepare(
      "INSERT INTO dev_tokens(id, enrollment_id, parent_id, root_id, depth, class_id, participant_id, client_id, name, scopes, frozen, " +
      "salt, secret_hash, approval_kind, approved_by, created_at, expires_at) " +
      "VALUES(?,?,NULL,?,0,?,?,?,?,?,?,?,?,'self',?,?,?)"
    ).run(tokenId, row.id, tokenId, subject.class_id, subject.id, client.id, client.name, row.scopes,
      JSON.stringify(frozen), salt, hToken(salt, placeholder), subject.id, t, expiresAt);
    event(db, { tokenId, enrollmentId: row.id, kind: "approved", actor: subject.id, detail: "self" });
    db.exec("COMMIT");
  } catch (e) { try { db.exec("ROLLBACK"); } catch {} throw e; }
  return { status: 201, tokenId, kind: "self" };
}

export function collectToken(db, enrollmentId, deviceCode) {
  const row = enrollmentRow(db, enrollmentId);
  const got = hDeviceCode(deviceCode);
  if (!row || !safeEqual(got, String(row.device_code_hash))) throw new ApiErr(401, "invalid-device-code");
  const t = now();
  if (row.status === "denied") throw new ApiErr(403, "access_denied");
  if (t > Number(row.expires_at) && row.status !== "collected") { expireEnrollment(db, row); throw new ApiErr(410, "expired"); }
  if (row.status === "pending") {
    if (row.last_polled_at && t - Number(row.last_polled_at) < POLL_INTERVAL_MS) throw new ApiErr(429, "slow_down", { intervalSeconds: POLL_INTERVAL_MS / 1000 });
    if (Number(row.poll_count) >= 240) throw new ApiErr(429, "slow_down", { intervalSeconds: POLL_INTERVAL_MS / 1000 });
    db.prepare("UPDATE dev_enrollments SET last_polled_at = ?, poll_count = poll_count + 1 WHERE id = ?").run(t, row.id);
    throw new ApiErr(400, "authorization_pending", { intervalSeconds: POLL_INTERVAL_MS / 1000 });
  }
  if (row.consumed_at) throw new ApiErr(409, "already-collected");
  if (row.status !== "approved" || !row.token_id) throw new ApiErr(409, "not-approved");
  const tok = tokenRow(db, row.token_id);
  const live = liveToken(db, tok);
  if (!live.ok) throw new ApiErr(409, "token-not-live", { reason: live.reason });
  const secret = newTokenSecret(tok.id);
  const salt = crypto.randomBytes(16).toString("hex");
  db.exec("BEGIN IMMEDIATE");
  try {
    const upd = db.prepare("UPDATE dev_enrollments SET consumed_at = ?, status = 'collected' WHERE id = ? AND consumed_at IS NULL").run(t, row.id);
    if (Number(upd.changes) !== 1) { db.exec("ROLLBACK"); throw new ApiErr(409, "already-collected"); }
    db.prepare("UPDATE dev_tokens SET salt = ?, secret_hash = ?, prev_salt = NULL, prev_hash = NULL, prev_until = NULL WHERE id = ?")
      .run(salt, hToken(salt, secret), tok.id);
    event(db, { tokenId: tok.id, enrollmentId: row.id, kind: "collected", actor: "device" });
    db.exec("COMMIT");
  } catch (e) { try { db.exec("ROLLBACK"); } catch {} throw e; }
  return { status: 201, body: { apiVersion: API_VERSION, secret, token: publicToken(tokenRow(db, tok.id)) } };
}

export function publicToken(row) {
  return {
    id: row.id, name: row.name, classId: row.class_id, participantId: row.participant_id,
    clientId: row.client_id, scopes: scopesOf(row), frozen: frozenOf(row),
    parentId: row.parent_id ?? null, rootId: row.root_id, depth: Number(row.depth ?? 0),
    approval: row.approval_kind, createdAt: row.created_at, expiresAt: row.expires_at,
    revokedAt: row.revoked_at ?? null, suspendedAt: row.suspended_at ?? null, lastUsedAt: row.last_used_at ?? null,
  };
}

/* ------------------------------------------------------------------ projections */

const holdRef = (h) => ({ seq: h.seq, at: h.at, mode: h.mode });
const originList = (x) => (x ? [x] : []);

export function projectCell(cell) {
  return {
    cellId: cell.cellId,
    revision: cell.seq,
    state: cell.state,
    updatedAt: cell.updatedAt ?? null,
    heldCount: cell.heldCount,
    entries: (cell.entries ?? []).map((e) => ({
      entryId: e.entryId, text: e.text,
      authors: (e.authors ?? []).map((a) => ({ name: a.name, at: a.at, count: a.count, mine: !!a.mine })),
      assertions: e.assertions, firstAt: e.firstAt, lastAt: e.lastAt, addSeqs: e.addSeqs,
      origins: e.origins ?? [], subjectSnapshots: e.subjectSnapshots ?? [],
      contradicts: e.contradicts ?? null,
      disputedBy: (e.disputedBy ?? []).map((d) => ({ seq: d.seq, author: d.author, at: d.at, text: d.text, mine: !!d.mine })),
      ...(e.heldAssertions ? { heldAssertions: e.heldAssertions, heldBy: (e.heldBy ?? []).map(holdRef) } : {}),
    })),
    absent: (cell.absent ?? []).map((a) => ({ seq: a.seq, kind: a.kind, author: a.author, at: a.at, mine: !!a.mine, ...(a.origin ? { origin: a.origin } : {}) })),
    removed: (cell.removed ?? []).map((r) => ({
      text: r.text,
      authors: (r.authors ?? []).map((a) => ({ name: a.name, at: a.at })),
      removedBy: (r.removedBy ?? []).map((x) => ({ name: x.name, at: x.at, seq: x.seq, how: x.how, ...(x.origin ? { origin: x.origin } : {}) })),
    })),
    held: (cell.held ?? []).map((h) => ({
      kind: h.kind, text: h.text, textWithheld: !!h.textWithheld, count: h.count, since: h.since,
      mine: !!h.mine, authors: (h.authors ?? []).map((a) => ({ name: a.name, at: a.at, mine: !!a.mine })),
      origins: h.origins ?? [], heldBy: (h.heldBy ?? []).map(holdRef),
      ...(h.addSeqs ? { addSeqs: h.addSeqs } : {}), ...(h.absentSeqs ? { absentSeqs: h.absentSeqs } : {}),
    })),
  };
}

export function revisionFor(db, classId) {
  const board = Number(db.prepare("SELECT MAX(o.seq) AS m FROM ops o JOIN cells c ON c.id = o.cell_id WHERE c.class_id = ?").get(classId).m ?? 0);
  const timetable = Number(db.prepare("SELECT MAX(seq) AS m FROM journal WHERE class_id = ?").get(classId).m ?? 0);
  return { board, timetable };
}

export function projectDay(db, viewer, date, since = null) {
  const occs = tt.occurrencesOnDate(db, viewer.class_id, date);
  const reader = store.readerOf(viewer);
  const lessons = [];
  let changedAt = 0;
  for (const occ of occs.active) {
    const placements = occ.placements.filter((h) => tt.visibleTo(viewer, h.subject, h.group));
    if (!placements.length) continue;
    const head = placements[0];
    const cell = store.foldCell(occ.cellId, store.cellOps(db, occ.cellId), reader);
    const at = Math.max(Number(cell.updatedAt ?? 0), Number(head.at ?? 0));
    if (at > changedAt) changedAt = at;
    lessons.push({
      lessonId: occ.lineageId, cellId: occ.cellId, slot: head.slot, startTime: head.startTime,
      subject: head.subject, group: head.group,
      ...(head.status === "canceled" ? { canceled: true } : {}),
      ...(occ.fork ? { fork: true, heads: placements.map((h) => ({ date: h.date, slot: h.slot, startTime: h.startTime, subject: h.subject, group: h.group })) } : {}),
      changedAt: at, ...(since != null ? { changed: at > Number(since) } : {}),
      cell: projectCell(cell),
    });
  }
  const movedOut = occs.movedOut
    .filter((o) => tt.visibleTo(viewer, o.movedTo.subject, o.movedTo.group))
    .map((o) => ({ lessonId: o.lineageId, cellId: o.cellId, subject: o.movedTo.subject, group: o.movedTo.group,
      slot: o.baseline.slot, startTime: o.baseline.startTime,
      movedTo: { date: o.movedTo.date, slot: o.movedTo.slot, startTime: o.movedTo.startTime, subject: o.movedTo.subject, group: o.movedTo.group } }));
  const withdrawn = occs.withdrawn
    .filter((o) => tt.visibleTo(viewer, o.baseline.subject, o.baseline.group))
    .map((o) => ({ lessonId: o.lineageId, cellId: o.cellId, subject: o.baseline.subject, group: o.baseline.group,
      slot: o.baseline.slot, startTime: o.baseline.startTime }));
  return { date, classId: viewer.class_id, lessons, movedOut, withdrawn, changedAt, revision: revisionFor(db, viewer.class_id) };
}

function resolvesThroughHold(db, seq, depth = 0) {
  if (depth > 4) return false;
  const row = db.prepare("SELECT seq, kind, target_seq FROM ops WHERE seq = ?").get(Number(seq));
  if (!row) return false;
  if (row.kind === "hold") return true;
  if (row.kind === "retract" && row.target_seq != null) return resolvesThroughHold(db, row.target_seq, depth + 1);
  return false;
}

function originLabels(db, cellId) {
  const rows = db.prepare("SELECT seq, origin FROM ops WHERE cell_id = ? AND origin IS NOT NULL").all(cellId);
  return new Map(rows.map((r) => [Number(r.seq), r.origin]));
}

export function projectHistory(db, viewer, cellId, { limit = 50, before = null } = {}) {
  const h = store.history(db, viewer, cellId, { limit, before });
  if (!h) return null;
  const origins = originLabels(db, cellId);
  const keep = new Set(["add", "remove", "none", "unknown", "retract"]);
  const ops = h.ops
    .filter((o) => keep.has(o.kind))
    .filter((o) => !(o.kind === "retract" && resolvesThroughHold(db, o.targetSeq)))
    .map((o) => ({
      seq: o.seq, kind: o.kind, text: o.text ?? null,
      ...(o.textWithheld ? { textWithheld: true } : {}),
      targetSeq: o.targetSeq ?? null, targets: o.targets ?? null,
      author: o.author, at: o.at, live: !!o.live,
      origin: origins.get(Number(o.seq)) ?? null,
      ...(o.retractedBy ? { retractedBy: o.retractedBy } : {}),
      ...(o.suppressedBy ? { suppressedBy: o.suppressedBy } : {}),
    }));
  const min = ops.length ? Math.min(...ops.map((o) => o.seq)) : null;
  return { cellId, ops, nextBefore: min != null && min > 1 ? min : null, revision: revisionFor(db, viewer.class_id), cell: projectCell(h.cell) };
}

export function projectTimetable(db, viewer) {
  const patterns = [];
  for (const p of tt.listPatterns(db, viewer.class_id)) {
    const slots = (p.slots ?? []).filter((s) => tt.visibleTo(viewer, s.subject, s.group));
    if (!slots.length) continue;
    const author = p.author ? db.prepare("SELECT name FROM participants WHERE id = ?").get(p.author)?.name ?? null : null;
    patterns.push({
      seq: p.seq, author, at: p.at, patternId: p.patternId, from: p.from, to: p.to,
      periodDays: p.periodDays, parityAnchor: p.parityAnchor ?? null, note: p.note ?? null,
      slots: slots.map((s) => ({ weekday: s.weekday, startTime: s.startTime, subject: s.subject, group: s.group, parity: s.parity ?? null })),
    });
  }
  return { patterns, revision: revisionFor(db, viewer.class_id) };
}

/* ------------------------------------------------------------------ proposals */

function chargeRead(db, auth) {
  const limit = Number(pol(db).read_per_min);
  const r = bump(db, "r:" + auth.token.id, 60000, limit);
  if (!r.ok) throw new ApiErr(429, "rate-limited", { limit, windowSeconds: 60 });
}

function chargePropose(db, auth) {
  const p = pol(db);
  const b = bump(db, "b:" + auth.token.id, 60000, Number(p.burst_per_min));
  if (!b.ok) {
    db.prepare("UPDATE dev_tokens SET suspended_at = ?, suspended_reason = 'proposal-burst' WHERE id = ? AND suspended_at IS NULL").run(now(), auth.token.id);
    try { event(db, { tokenId: auth.token.id, kind: "suspended", actor: "fuse", detail: "proposal-burst" }); } catch {}
    throw new ApiErr(429, "token-suspended", { reason: "proposal-burst" });
  }
  const w = bump(db, "w:" + auth.token.id, 3600000, Number(p.propose_per_hour));
  if (!w.ok) throw new ApiErr(429, "rate-limited", { limit: Number(p.propose_per_hour), windowSeconds: 3600 });
  const c = bump(db, "wc:" + auth.token.class_id, 3600000, Number(p.class_propose_per_hour));
  if (!c.ok) throw new ApiErr(429, "class-rate-limited", { limit: Number(p.class_propose_per_hour), windowSeconds: 3600 });
}

function pendingCounts(db, auth, cellId) {
  const t = now();
  const q = (where, args) => Number(db.prepare("SELECT COUNT(*) AS n FROM dev_proposals WHERE status = 'pending' AND expires_at > ? AND " + where).get(t, ...args).n);
  return {
    token: q("token_id = ?", [auth.token.id]),
    cell: q("cell_id = ?", [cellId]),
    class: q("class_id = ?", [auth.token.class_id]),
  };
}

function fingerprintOf(kind, text, contradicts, targetSeq, targets) {
  return sha256("td7:proposal:" + JSON.stringify({ kind, text: text ?? null, contradicts: contradicts ?? null, targetSeq: targetSeq ?? null, targets: targets ?? null }));
}

function proposalPayload(row) {
  return {
    opId: opKeyFor("adopt", row.token_id, row.id),
    kind: row.kind,
    ...(row.kind === "add" ? { text: row.text, contradicts: row.contradicts ?? null } : {}),
    ...(row.kind === "remove" ? { targets: parseJson(row.targets, []), text: row.text ?? null } : {}),
    ...(row.kind === "retract" ? { targetSeq: row.target_seq } : {}),
  };
}

function publicProposal(row) {
  return {
    id: row.id, cellId: row.cell_id, kind: row.kind,
    text: row.text ?? null, contradicts: row.contradicts ?? null,
    targets: parseJson(row.targets, null), targetSeq: row.target_seq ?? null,
    status: row.status, origin: row.origin, createdAt: row.created_at, expiresAt: row.expires_at,
    decidedAt: row.decided_at ?? null, adoptedOpSeq: row.adopted_op_seq ?? null,
    error: row.error ?? null,
  };
}

/**
 * A steward may see and revoke a whole token only when the steward's own reach covers *every* group
 * the token can read. A pupil with default track B and one A elective has a token that spans B and A:
 * only an all-groups steward (or the pupil) may manage that token. This is stricter than "shares one
 * group", which let an A-track steward see a B-default pupil's B-cell proposal.
 */
export function stewardTracksParticipant(db, steward, participantId) {
  if (!steward || !roles.isSteward(db, steward)) return false;
  const subject = participantRow(db, participantId);
  if (!subject || subject.class_id !== steward.class_id) return false;
  const subjectGroups = new Set(membershipsOf(db, subject.id).map((m) => m.group).filter((g) => g !== ""));
  if (!subjectGroups.size) return false;
  const stewardMemberships = membershipsOf(db, steward.id);
  if (stewardMemberships.some((m) => m.group === "")) return true;
  const stewardGroups = new Set(stewardMemberships.map((m) => m.group).filter((g) => g !== ""));
  return [...subjectGroups].every((g) => stewardGroups.has(g));
}

function canDecideProposal(db, actor, row) {
  if (!actor || !row) return false;
  if (row.participant_id === actor.id) return true;
  // A proposal is cell-scoped: a steward may decide it only if they can see the cell it would change.
  // This is the same visibility test store.applyOp will enforce at adoption time.
  return roles.isSteward(db, actor) && !!store.cellFor(db, actor, row.cell_id);
}

/** Adopt one proposal as a human. The human is the author of the resulting op; the token is a label. */
export function adoptProposal(db, proposal, actor, { autoRuleId = null } = {}) {
  if (!proposal) return { status: 409, error: "not-pending" };
  if (!canDecideProposal(db, actor, proposal)) return { status: 404, error: "not-found" };
  if (proposal.status === "adopted") {
    // A repeated click is the same human act. It must not create a second op or a second page error.
    const op = proposal.adopted_op_seq != null ? db.prepare("SELECT * FROM ops WHERE seq = ?").get(proposal.adopted_op_seq) : null;
    return { status: 200, op, cell: null, auto: false, already: true };
  }
  if (proposal.status !== "pending") return { status: 409, error: "not-pending" };
  if (Number(proposal.expires_at) <= now()) {
    db.prepare("UPDATE dev_proposals SET status = 'expired', error = 'expired' WHERE id = ? AND status = 'pending'").run(proposal.id);
    return { status: 410, error: "expired" };
  }
  const token = tokenRow(db, proposal.token_id);
  if (!token) return { status: 404, error: "not-found" };
  const live = liveToken(db, token);
  if (!live.ok) return { status: 409, error: "token-not-live", reason: live.reason };
  const cell = store.cellFor(db, actor, proposal.cell_id);
  if (!cell) return { status: 404, error: "not-found" };
  const payload = proposalPayload(proposal);
  const out = store.applyOp(db, actor, proposal.cell_id, payload, {
    originLabel: token.name, originId: token.id, proposalId: proposal.id,
    autoRuleId, adoptedBy: actor.id, adoptedFor: proposal.participant_id,
  });
  if (out.status >= 400) {
    db.prepare("UPDATE dev_proposals SET error = ? WHERE id = ?").run(String(out.error ?? "error").slice(0, 200), proposal.id);
    return { status: out.status, error: out.error ?? "not-found" };
  }
  db.prepare("UPDATE dev_proposals SET status = 'adopted', decided_at = ?, decided_by = ?, adopted_op_seq = ?, error = NULL WHERE id = ? AND status = 'pending'")
    .run(now(), actor.id, out.op?.seq ?? null, proposal.id);
  event(db, { tokenId: token.id, kind: autoRuleId ? "auto-adopted" : "adopted", actor: actor.id, detail: proposal.id });
  return { status: out.replayed ? 200 : 201, op: out.op, cell: out.cell, auto: !!autoRuleId };
}

export function declineProposal(db, proposal, actor) {
  if (!proposal || proposal.status !== "pending") return { status: 409, error: "not-pending" };
  if (!canDecideProposal(db, actor, proposal)) return { status: 404, error: "not-found" };
  if (Number(proposal.expires_at) <= now()) {
    db.prepare("UPDATE dev_proposals SET status = 'expired', error = 'expired' WHERE id = ? AND status = 'pending'").run(proposal.id);
    return { status: 410, error: "expired" };
  }
  const upd = db.prepare("UPDATE dev_proposals SET status = 'declined', decided_at = ?, decided_by = ? WHERE id = ? AND status = 'pending'")
    .run(now(), actor.id, proposal.id);
  if (Number(upd.changes) !== 1) return { status: 409, error: "not-pending" };
  event(db, { tokenId: proposal.token_id, kind: "declined", actor: actor.id, detail: proposal.id });
  return { status: 200, declined: true };
}

export function liveRule(db, tokenId) {
  return db.prepare("SELECT * FROM dev_rules WHERE token_id = ? AND revoked_at IS NULL AND expires_at > ? ORDER BY created_at DESC LIMIT 1")
    .get(tokenId, now()) ?? null;
}

function autoAdopt(db, proposal, token) {
  const rule = liveRule(db, token.id);
  if (!rule) return null;
  const kinds = parseJson(rule.kinds, []);
  if (!kinds.includes(proposal.kind)) return null;
  // A standing rule may auto-publish additive statements only. remove/retract are refused at rule
  // creation; this guard is defence in depth for a hand-edited row.
  if (proposal.kind === "retract" || proposal.kind === "remove") return null;
  const subject = participantRow(db, token.participant_id);
  if (!subject || subject.revoked_at) return null;

  const day = new Date(now()).toISOString().slice(0, 10);
  // Reserve the slot inside BEGIN IMMEDIATE. Counting and adopting in separate statements lets two
  // processes both see used=0 and both adopt (reproduced by B on a prior snapshot). The reservation
  // row is the cross-process lock: one winner per (rule, day, max).
  db.exec("BEGIN IMMEDIATE");
  try {
    // Drop reservations that did not become an auto-adoption (a crash, a manual adoption, a token
    // failure). They are older than a minute so an in-flight adopter is not robbed.
    db.prepare(
      "DELETE FROM dev_rule_usage WHERE rule_id = ? AND day = ? AND at < ? AND proposal_id IN (" +
      "SELECT p.id FROM dev_proposals p LEFT JOIN ops o ON o.seq = p.adopted_op_seq " +
      "WHERE p.status <> 'adopted' OR o.auto_rule_id IS NULL)"
    ).run(rule.id, day, now() - 60000);
    const used = Number(db.prepare("SELECT COUNT(*) AS n FROM dev_rule_usage WHERE rule_id = ? AND day = ?").get(rule.id, day).n);
    if (used >= Number(rule.max_per_day)) { db.exec("ROLLBACK"); return null; }
    db.prepare("INSERT INTO dev_rule_usage(rule_id, day, proposal_id, at) VALUES(?,?,?,?)")
      .run(rule.id, day, proposal.id, now());
    db.exec("COMMIT");
  } catch (e) { try { db.exec("ROLLBACK"); } catch {} throw e; }

  try {
    const out = adoptProposal(db, proposal, subject, { autoRuleId: rule.id });
    if (!out || out.status >= 400) {
      try { db.prepare("DELETE FROM dev_rule_usage WHERE rule_id = ? AND day = ? AND proposal_id = ?").run(rule.id, day, proposal.id); } catch {}
      return out;
    }
    return out;
  } catch (e) {
    try { db.prepare("DELETE FROM dev_rule_usage WHERE rule_id = ? AND day = ? AND proposal_id = ?").run(rule.id, day, proposal.id); } catch {}
    throw e;
  }
}

/* ------------------------------------------------------------------ routes */

async function runApiRoute(db, auth, req, url) {
  const p = url.pathname;
  const method = req.method;
  const mCell = /^\/api\/v1\/cells\/(cel_[A-Za-z0-9_]+)(\/history|\/ops)?$/.exec(p);
  const mDay = /^\/api\/v1\/days\/(\d{4}-\d{2}-\d{2})$/.exec(p);
  const mKey = /^\/api\/v1\/keys\/([0-9a-f]{10})\/(revoke|rotate)$/.exec(p);
  const mProp = /^\/api\/v1\/proposals\/(prop_[0-9a-f]{10})$/.exec(p);

  if (p === "/api/v1/meta") {
    if (method !== "GET") throw new ApiErr(405, "method-not-allowed", { allow: "GET" });
    chargeRead(db, auth);
    const cls = db.prepare("SELECT name FROM classes WHERE id = ?").get(auth.token.class_id);
    return {
      status: 200,
      body: {
        apiVersion: API_VERSION, serverTime: now(),
        class: { id: auth.token.class_id, name: cls?.name ?? null },
        participant: { id: auth.subject.id, name: auth.subject.name },
        token: {
          id: auth.token.id, name: auth.token.name, scopes: auth.scopes, frozen: frozenOf(auth.token),
          clientId: auth.token.client_id, approval: auth.token.approval_kind,
          createdAt: auth.token.created_at, expiresAt: auth.token.expires_at,
          parentId: auth.token.parent_id ?? null, rootId: auth.token.root_id, depth: Number(auth.token.depth ?? 0),
        },
        mode: "read+propose (a proposal is private until a human adopts it)",
        limits: {
          readPerMinute: Number(pol(db).read_per_min), proposePerHour: Number(pol(db).propose_per_hour),
          classProposePerHour: Number(pol(db).class_propose_per_hour), burstPerMinute: Number(pol(db).burst_per_min),
          maxTtlDays: Number(pol(db).max_ttl_days), maxDepth: Number(pol(db).max_depth),
          pendingPerToken: Number(pol(db).pending_per_token), pendingPerCell: Number(pol(db).pending_per_cell),
        },
        revision: revisionFor(db, auth.token.class_id),
      },
      outcome: "ok",
    };
  }

  if (p === "/api/v1/dates") {
    if (method !== "GET") throw new ApiErr(405, "method-not-allowed", { allow: "GET" });
    requireScope(auth, "read"); chargeRead(db, auth);
    return { status: 200, body: { apiVersion: API_VERSION, classId: auth.token.class_id, dates: tt.visibleDates(db, auth.viewer), revision: revisionFor(db, auth.token.class_id) }, outcome: "ok" };
  }

  if (mDay) {
    if (method !== "GET") throw new ApiErr(405, "method-not-allowed", { allow: "GET" });
    requireScope(auth, "read"); chargeRead(db, auth);
    const date = mDay[1];
    const rawSince = url.searchParams.get("since");
    let since = null;
    if (rawSince != null && rawSince !== "") {
      const n = Number(rawSince);
      if (!Number.isFinite(n) || n < 0) throw new ApiErr(400, "bad-since");
      since = Math.floor(n);
    }
    const day = projectDay(db, auth.viewer, date, since);
    if (!day.lessons.length && !tt.visibleDates(db, auth.viewer).includes(date)) throw new ApiErr(404, "not-found");
    return { status: 200, body: { apiVersion: API_VERSION, ...day }, outcome: "ok" };
  }

  if (mCell) {
    const cellId = mCell[1];
    const sub = mCell[2] ?? "";
    if (sub === "" && method !== "GET") throw new ApiErr(405, "method-not-allowed", { allow: "GET" });
    if (sub === "/history" && method !== "GET") throw new ApiErr(405, "method-not-allowed", { allow: "GET" });
    if (sub === "/ops") throw new ApiErr(410, "use-proposals", { hint: "POST /api/v1/proposals with cellId" });
    requireScope(auth, "read"); chargeRead(db, auth);
    const cell = store.cellView(db, auth.viewer, cellId);
    if (!cell) throw new ApiErr(404, "not-found");
    if (sub === "/history") {
      if (url.searchParams.has("asOf")) throw new ApiErr(403, "as-of-not-delegable");
      const limit = url.searchParams.get("limit");
      const before = url.searchParams.get("before");
      let lim = 50;
      if (limit != null) { lim = Number(limit); if (!Number.isFinite(lim) || lim <= 0) throw new ApiErr(400, "bad-limit"); }
      let bef = null;
      if (before != null && before !== "") { bef = Number(before); if (!Number.isFinite(bef) || bef <= 0) throw new ApiErr(400, "bad-before"); }
      const h = projectHistory(db, auth.viewer, cellId, { limit: Math.min(Math.floor(lim), 200), before: bef });
      return { status: 200, body: { apiVersion: API_VERSION, ...h }, outcome: "ok", target: cellId };
    }
    return {
      status: 200,
      body: {
        apiVersion: API_VERSION, cell: projectCell(cell),
        lesson: { cellId, date: cell.date, slot: cell.slot, startTime: cell.start_time, subject: cell.scope_subject, group: cell.scope_group },
        revision: revisionFor(db, auth.token.class_id),
      },
      outcome: "ok", target: cellId,
    };
  }

  if (p === "/api/v1/timetable") {
    if (method !== "GET") throw new ApiErr(405, "method-not-allowed", { allow: "GET" });
    requireScope(auth, "read"); chargeRead(db, auth);
    return { status: 200, body: { apiVersion: API_VERSION, classId: auth.token.class_id, ...projectTimetable(db, auth.viewer) }, outcome: "ok" };
  }

  if (p === "/api/v1/proposals") {
    if (method === "GET") {
      requireScope(auth, "read"); chargeRead(db, auth);
      const status = String(url.searchParams.get("status") ?? "all");
      if (!["all", "pending", "adopted", "declined"].includes(status)) throw new ApiErr(400, "bad-status");
      let limit = Number(url.searchParams.get("limit") ?? 50);
      if (!Number.isFinite(limit) || limit <= 0) throw new ApiErr(400, "bad-limit");
      limit = Math.min(Math.floor(limit), 200);
      db.prepare("UPDATE dev_proposals SET status = 'expired', error = 'expired' WHERE token_id = ? AND status = 'pending' AND expires_at <= ?").run(auth.token.id, now());
      const rows = status === "all"
        ? db.prepare("SELECT * FROM dev_proposals WHERE token_id = ? ORDER BY created_at DESC LIMIT ?").all(auth.token.id, limit)
        : db.prepare("SELECT * FROM dev_proposals WHERE token_id = ? AND status = ? ORDER BY created_at DESC LIMIT ?").all(auth.token.id, status, limit);
      return { status: 200, body: { apiVersion: API_VERSION, tokenId: auth.token.id, proposals: rows.map(publicProposal) }, outcome: "ok" };
    }
    if (method !== "POST") throw new ApiErr(405, "method-not-allowed", { allow: "GET, POST" });
    requireScope(auth, "propose");
    const input = await jsonBody(req);
    return submitProposal(db, auth, input);
  }

  if (mProp) {
    if (method !== "GET") throw new ApiErr(405, "method-not-allowed", { allow: "GET" });
    requireScope(auth, "read"); chargeRead(db, auth);
    const row = proposalRow(db, mProp[1]);
    if (!row || row.token_id !== auth.token.id) throw new ApiErr(404, "not-found");
    return { status: 200, body: { apiVersion: API_VERSION, proposal: publicProposal(row) }, outcome: "ok" };
  }

  if (p === "/api/v1/rules") {
    if (method !== "GET") throw new ApiErr(405, "method-not-allowed", { allow: "GET" });
    requireScope(auth, "read"); chargeRead(db, auth);
    const r = liveRule(db, auth.token.id);
    return { status: 200, body: { apiVersion: API_VERSION, tokenId: auth.token.id, rule: r ? { id: r.id, kinds: parseJson(r.kinds, []), maxPerDay: r.max_per_day, expiresAt: r.expires_at } : null }, outcome: "ok" };
  }

  if (p === "/api/v1/keys") {
    if (method === "GET") {
      requireScope(auth, "read"); chargeRead(db, auth);
      const rows = [auth.token, ...descendantsOf(db, auth.token.root_id, auth.token.id)];
      return { status: 200, body: { apiVersion: API_VERSION, tokens: rows.map(publicToken) }, outcome: "ok" };
    }
    if (method !== "POST") throw new ApiErr(405, "method-not-allowed", { allow: "GET, POST" });
    const input = await jsonBody(req);
    return childTokenRoute(db, auth, input);
  }

  if (mKey) {
    if (method !== "POST") throw new ApiErr(405, "method-not-allowed", { allow: "POST" });
    const input = await jsonBody(req);
    if (mKey[2] === "revoke") return revokeRoute(db, auth, mKey[1], input);
    return rotateRoute(db, auth, mKey[1], input);
  }

  if (p === "/api/v1/audit") {
    if (method !== "GET") throw new ApiErr(405, "method-not-allowed", { allow: "GET" });
    chargeRead(db, auth);
    let limit = Number(url.searchParams.get("limit") ?? 50);
    if (!Number.isFinite(limit) || limit <= 0) throw new ApiErr(400, "bad-limit");
    limit = Math.min(Math.floor(limit), 200);
    const rows = db.prepare(
      "SELECT at, method, route, status, outcome, target, proposal_id AS proposalId, op_seq AS opSeq, request_id AS requestId, duration_ms AS durationMs " +
      "FROM dev_audit WHERE token_id = ? ORDER BY seq DESC LIMIT ?"
    ).all(auth.token.id, limit);
    return { status: 200, body: { apiVersion: API_VERSION, tokenId: auth.token.id, audit: rows }, outcome: "ok" };
  }

  if (p === "/api/v1/enroll" || p === "/api/v1/enroll/token") throw new ApiErr(405, "method-not-allowed", { allow: "POST" });
  throw new ApiErr(404, "not-found");
}

async function submitProposal(db, auth, input) {
  const rawOpId = String(input.opId ?? "");
  if (!OP_KEY.test(rawOpId)) throw new ApiErr(400, "bad-op-id");
  const cellId = String(input.cellId ?? "");
  if (!/^cel_[A-Za-z0-9_]+$/.test(cellId)) throw new ApiErr(400, "bad-cell");
  const kind = String(input.kind ?? "");
  if (!OPS_KINDS.has(kind)) throw new ApiErr(400, "bad-kind");
  if (input.targetOpId !== undefined) throw new ApiErr(400, "use-target-seq");
  const view = store.cellView(db, auth.viewer, cellId);
  if (!view) throw new ApiErr(404, "not-found");

  let text = null, contradicts = null, targetSeq = null, targets = null;
  if (kind === "add") {
    text = normText(input.text);
    if (!text || text.length > MAX_TEXT) throw new ApiErr(400, "bad-text");
    if (input.contradicts != null && String(input.contradicts) !== "") {
      contradicts = normText(input.contradicts);
      if (contradicts === text || !view.entries.some((e) => e.text === contradicts)) throw new ApiErr(400, "bad-contradicts");
    }
  } else if (kind === "remove") {
    const arr = Array.isArray(input.targets) ? input.targets : [];
    if (!arr.length || arr.length > 50) throw new ApiErr(400, "bad-targets");
    const uniq = [...new Set(arr.map(Number))].filter((x) => Number.isInteger(x) && x > 0);
    if (!uniq.length) throw new ApiErr(400, "bad-targets");
    for (const t of uniq) {
      if (!view.entries.some((e) => e.addSeqs?.includes(t))) throw new ApiErr(404, "not-found");
    }
    targets = uniq;
    text = normText(input.text) || null;
  } else if (kind === "retract") {
    targetSeq = Number(input.targetSeq);
    if (!Number.isInteger(targetSeq) || targetSeq <= 0) throw new ApiErr(400, "bad-target");
    const t = db.prepare("SELECT seq, cell_id FROM ops WHERE seq = ?").get(targetSeq);
    if (!t || t.cell_id !== cellId) throw new ApiErr(404, "not-found");
    if (resolvesThroughHold(db, targetSeq)) throw new ApiErr(403, "moderation-not-delegable");
  }

  const fp = fingerprintOf(kind, text, contradicts, targetSeq, targets);
  const priorKey = db.prepare("SELECT * FROM dev_proposals WHERE token_id = ? AND client_op_id = ?").get(auth.token.id, rawOpId);
  if (priorKey) {
    if (priorKey.fingerprint !== fp || priorKey.cell_id !== cellId) throw new ApiErr(400, "op-id-reused-with-different-payload");
    return { status: 200, body: { apiVersion: API_VERSION, replayed: true, proposal: publicProposal(priorKey) }, outcome: "replayed", target: cellId, proposalId: priorKey.id };
  }
  let priorFp = db.prepare("SELECT * FROM dev_proposals WHERE token_id = ? AND cell_id = ? AND fingerprint = ? AND status = 'pending'")
    .get(auth.token.id, cellId, fp);
  if (priorFp && priorFp.status === "pending" && Number(priorFp.expires_at) <= now()) {
    db.prepare("UPDATE dev_proposals SET status = 'expired', error = 'expired' WHERE id = ? AND status = 'pending'").run(priorFp.id);
    priorFp = null;
  }
  if (priorFp) {
    return { status: 200, body: { apiVersion: API_VERSION, replayed: true, proposal: publicProposal(priorFp) }, outcome: "replayed", target: cellId, proposalId: priorFp.id };
  }

  chargePropose(db, auth);
  const counts = pendingCounts(db, auth, cellId);
  const p = pol(db);
  if (counts.token >= Number(p.pending_per_token)) throw new ApiErr(429, "proposal-queue-full", { limit: Number(p.pending_per_token) });
  if (counts.cell >= Number(p.pending_per_cell)) throw new ApiErr(429, "proposal-queue-full", { limit: Number(p.pending_per_cell) });
  if (counts.class >= Number(p.pending_per_class)) throw new ApiErr(429, "proposal-queue-full", { limit: Number(p.pending_per_class) });

  const id = "prop_" + rid();
  const t = now();
  const expiresAt = Math.min(t + 7 * 86400000, Number(auth.token.expires_at));
  try {
    db.prepare(
      "INSERT INTO dev_proposals(id, token_id, class_id, participant_id, cell_id, client_op_id, kind, text, contradicts, targets, target_seq, fingerprint, status, created_at, expires_at, origin) " +
      "VALUES(?,?,?,?,?,?,?,?,?,?,?,?, 'pending', ?,?,?)"
    ).run(id, auth.token.id, auth.token.class_id, auth.token.participant_id, cellId, rawOpId, kind, text, contradicts,
      targets ? JSON.stringify(targets) : null, targetSeq, fp, t, expiresAt, auth.token.name);
  } catch (e) {
    const again = db.prepare("SELECT * FROM dev_proposals WHERE token_id = ? AND client_op_id = ?").get(auth.token.id, rawOpId);
    if (again) return { status: 200, body: { apiVersion: API_VERSION, replayed: true, proposal: publicProposal(again) }, outcome: "replayed", target: cellId, proposalId: again.id };
    throw e;
  }
  let row = proposalRow(db, id);
  event(db, { tokenId: auth.token.id, kind: "proposed", actor: auth.token.id, detail: id });
  const auto = autoAdopt(db, row, auth.token);
  row = proposalRow(db, id);
  if (auto && auto.status >= 400) {
    db.prepare("UPDATE dev_proposals SET error = ? WHERE id = ?").run(String(auto.error ?? "error").slice(0, 200), id);
    row = proposalRow(db, id);
  }
  return {
    status: row.status === "adopted" ? 201 : 202,
    body: {
      apiVersion: API_VERSION, replayed: false, proposal: publicProposal(row),
      autoAdopted: row.status === "adopted",
      note: row.status === "adopted" ? "adopted under a standing rule; the op remains the human's and is undoable" : "private to the subject and track stewards until a human adopts it",
    },
    outcome: row.status === "adopted" ? "auto-adopted" : "proposed",
    target: cellId, proposalId: id, opSeq: row.adopted_op_seq ?? null,
  };
}

function descendantsOf(db, rootId, fromId) {
  const rows = db.prepare("SELECT * FROM dev_tokens WHERE root_id = ? ORDER BY created_at").all(rootId);
  const children = new Map();
  for (const r of rows) { if (!r.parent_id) continue; const list = children.get(r.parent_id) ?? []; list.push(r); children.set(r.parent_id, list); }
  const out = []; const stack = [fromId]; const seen = new Set();
  while (stack.length) {
    const id = stack.pop(); if (seen.has(id)) continue; seen.add(id);
    for (const c of children.get(id) ?? []) { out.push(c); stack.push(c.id); }
  }
  return out;
}

function mayManage(db, auth, targetId) {
  if (targetId === auth.token.id) return true;
  if (!hasScope(auth, "key:manage")) return false;
  return descendantsOf(db, auth.token.root_id, auth.token.id).some((r) => r.id === targetId);
}

function childTokenRoute(db, auth, input) {
  requireScope(auth, "key:manage");
  const rawOpId = String(input.opId ?? "");
  if (!OP_KEY.test(rawOpId)) throw new ApiErr(400, "bad-op-id");
  const name = normText(input.name ?? "");
  if (!name || name.length > MAX_NAME) throw new ApiErr(400, "bad-name");
  const scopes = parseScopes(input.scopes);
  if (scopes.some((s) => !auth.scopes.includes(s))) throw new ApiErr(403, "scope-escalation");
  const depth = Number(auth.token.depth ?? 0) + 1;
  if (depth > Number(pol(db).max_depth)) throw new ApiErr(409, "too-deep");
  const counts = Number(db.prepare("SELECT COUNT(*) AS n FROM dev_tokens WHERE participant_id = ? AND class_id = ? AND revoked_at IS NULL AND suspended_at IS NULL AND expires_at > ?")
    .get(auth.token.participant_id, auth.token.class_id, now()).n);
  if (counts >= 6) throw new ApiErr(409, "too-many-keys");
  const ttlMs = clampTtl(db, input.ttlSeconds ?? Math.floor((Number(auth.token.expires_at) - now()) / 1000));
  const expiresAt = Math.min(now() + ttlMs, Number(auth.token.expires_at));
  if (expiresAt <= now()) throw new ApiErr(409, "parent-expired");
  const opKey = opKeyFor("key", auth.token.id, rawOpId);
  const prior = db.prepare("SELECT * FROM dev_events WHERE token_id = ? AND op_key = ?").get(auth.token.id, opKey);
  if (prior) {
    if (prior.kind !== "minted-child" || prior.detail !== name) throw new ApiErr(400, "op-id-reused-with-different-payload");
    return { status: 200, body: { apiVersion: API_VERSION, replayed: true, secret: null, token: publicToken(auth.token) }, outcome: "replayed" };
  }
  db.exec("BEGIN IMMEDIATE");
  try {
    const id = rid();
    const secret = newTokenSecret(id);
    const salt = crypto.randomBytes(16).toString("hex");
    db.prepare(
      "INSERT INTO dev_tokens(id, enrollment_id, parent_id, root_id, depth, class_id, participant_id, client_id, name, scopes, frozen, " +
      "salt, secret_hash, approval_kind, approved_by, created_at, expires_at) VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,'attenuation',?,?,?)"
    ).run(id, null, auth.token.id, auth.token.root_id, depth, auth.token.class_id, auth.token.participant_id,
      auth.token.client_id, auth.token.name, JSON.stringify(scopes), auth.token.frozen, salt, hToken(salt, secret), auth.token.approved_by, now(), expiresAt);
    event(db, { tokenId: auth.token.id, kind: "minted-child", actor: auth.token.id, opKey, detail: name });
    db.exec("COMMIT");
    return { status: 201, body: { apiVersion: API_VERSION, secret, token: publicToken(tokenRow(db, id)) }, outcome: "ok" };
  } catch (e) { try { db.exec("ROLLBACK"); } catch {} throw e; }
}

function revokeRoute(db, auth, targetId, input) {
  const rawOpId = String(input.opId ?? "");
  if (!OP_KEY.test(rawOpId)) throw new ApiErr(400, "bad-op-id");
  const target = tokenRow(db, targetId);
  if (!target || target.class_id !== auth.token.class_id) throw new ApiErr(404, "not-found");
  if (!mayManage(db, auth, targetId)) throw new ApiErr(403, "insufficient-scope", { required: "key:manage" });
  const opKey = opKeyFor("revoke", targetId, rawOpId);
  const prior = db.prepare("SELECT * FROM dev_events WHERE token_id = ? AND op_key = ?").get(targetId, opKey);
  if (prior) {
    if (prior.kind !== "revoked") throw new ApiErr(400, "op-id-reused-with-different-payload");
    return { status: 200, body: { apiVersion: API_VERSION, replayed: true, token: publicToken(tokenRow(db, targetId)) }, outcome: "replayed" };
  }
  const reason = normText(input.reason ?? "").slice(0, 200) || null;
  db.exec("BEGIN IMMEDIATE");
  try {
    db.prepare("UPDATE dev_tokens SET revoked_at = ?, revoked_by = ?, revoke_reason = ? WHERE id = ? AND revoked_at IS NULL")
      .run(now(), "token:" + auth.token.id, reason, targetId);
    event(db, { tokenId: targetId, kind: "revoked", actor: "token:" + auth.token.id, opKey, detail: reason });
    db.exec("COMMIT");
  } catch (e) { try { db.exec("ROLLBACK"); } catch {} throw e; }
  return { status: 200, body: { apiVersion: API_VERSION, token: publicToken(tokenRow(db, targetId)) }, outcome: "ok" };
}

function rotateRoute(db, auth, targetId, input) {
  const rawOpId = String(input.opId ?? "");
  if (!OP_KEY.test(rawOpId)) throw new ApiErr(400, "bad-op-id");
  const target = tokenRow(db, targetId);
  if (!target || target.class_id !== auth.token.class_id) throw new ApiErr(404, "not-found");
  if (!mayManage(db, auth, targetId)) throw new ApiErr(403, "insufficient-scope", { required: "key:manage" });
  const grace = Math.max(0, Math.min(Number(input.graceSeconds ?? 0) || 0, ROTATE_GRACE_MAX));
  const opKey = opKeyFor("rotate", targetId, rawOpId);
  const prior = db.prepare("SELECT * FROM dev_events WHERE token_id = ? AND op_key = ?").get(targetId, opKey);
  if (prior) {
    if (prior.kind !== "rotated") throw new ApiErr(400, "op-id-reused-with-different-payload");
    return { status: 200, body: { apiVersion: API_VERSION, replayed: true, secret: null }, outcome: "replayed" };
  }
  const secret = newTokenSecret(targetId);
  const salt = crypto.randomBytes(16).toString("hex");
  db.exec("BEGIN IMMEDIATE");
  try {
    db.prepare("UPDATE dev_tokens SET prev_salt = salt, prev_hash = secret_hash, prev_until = ?, salt = ?, secret_hash = ? WHERE id = ?")
      .run(now() + grace * 1000, salt, hToken(salt, secret), targetId);
    event(db, { tokenId: targetId, kind: "rotated", actor: "token:" + auth.token.id, opKey, detail: "grace=" + grace });
    db.exec("COMMIT");
  } catch (e) { try { db.exec("ROLLBACK"); } catch {} throw e; }
  return { status: 200, body: { apiVersion: API_VERSION, secret, token: publicToken(tokenRow(db, targetId)), graceSeconds: grace }, outcome: "ok" };
}

/* ------------------------------------------------------------------ API entry point */

export async function handleApi(req, res, url, db) {
  const t0 = Date.now();
  const requestId = "rq_" + crypto.randomBytes(6).toString("hex");
  const route = routeTemplate(url.pathname);
  const ctx = { status: 500, outcome: "server-error", tokenId: null, classId: null, target: null, proposalId: null, opSeq: null };

  try {
    if (!guard(req, res, url, db)) return;

    if (url.pathname === "/api/v1/enroll" || url.pathname === "/api/v1/enroll/token") {
      if (req.method !== "POST") throw new ApiErr(405, "method-not-allowed", { allow: "POST" });
      const input = await jsonBody(req);
      if (url.pathname === "/api/v1/enroll") {
        const out = createEnrollment(db, input);
        return reply(res, 201, { apiVersion: API_VERSION, ...out }, {}, requestId);
      }
      const out = collectToken(db, input.requestId, input.deviceCode);
      return reply(res, out.status, out.body, {}, requestId);
    }

    const auth = authenticate(db, req);
    if (auth.error) {
      ctx.status = 401; ctx.outcome = auth.reason ?? auth.outcome ?? "unauthenticated";
      if (auth.token) {
        try {
          const lim = bump(db, "af:" + auth.token.id, 60000, AUDIT_LIMIT_PER_MIN);
          if (lim.ok) { ctx.tokenId = auth.token.id; ctx.classId = auth.token.class_id; }
        } catch {}
      }
      return reply(res, 401, { error: "unauthenticated", ...(auth.reason ? { reason: auth.reason } : {}) }, {}, requestId);
    }

    ctx.tokenId = auth.token.id; ctx.classId = auth.token.class_id;
    const r = await runApiRoute(db, auth, req, url);
    ctx.status = r.status;
    ctx.outcome = r.outcome ?? (r.status < 400 ? "ok" : r.body?.error ?? "error");
    ctx.target = r.target ?? null; ctx.proposalId = r.proposalId ?? null; ctx.opSeq = r.opSeq ?? null;
    return reply(res, r.status, r.body, {}, requestId);
  } catch (e) {
    if (e instanceof ApiErr) {
      ctx.status = e.status; ctx.outcome = e.code;
      const headers = e.extra?.allow ? { allow: e.extra.allow } : {};
      if (e.status === 429 && e.extra?.intervalSeconds) headers["retry-after"] = String(e.extra.intervalSeconds);
      const extra = { ...e.extra }; delete extra.allow;
      return reply(res, e.status, { error: e.code, ...extra }, headers, requestId);
    }
    if (e instanceof TooLarge) { ctx.status = 413; ctx.outcome = "too-large"; return reply(res, 413, { error: "too-large" }, {}, requestId); }
    console.error("devapi error:", e?.stack ?? e);
    ctx.status = 500; ctx.outcome = "server-error";
    return reply(res, 500, { error: "server-error" }, {}, requestId);
  } finally {
    if (ctx.tokenId) auditWrite(db, { ...ctx, method: req.method, route, requestId, durationMs: Date.now() - t0 });
  }
}

/* ------------------------------------------------------------------ operator: policy, clients, kill switch */

function operatorOk(req) {
  const token = String(process.env.TD_OPERATOR_TOKEN ?? "");
  const got = String(req.headers["x-operator-token"] ?? "");
  return token.length > 0 && got.length > 0 && safeEqual(got, token);
}

export async function handleOperator(req, res, url, db) {
  // The operator must be able to inspect and re-enable a disabled API; policy is the bootstrap.
  if (!guard(req, res, url, db, { allowDisabled: true })) return;
  if (!operatorOk(req)) return reply(res, 404, { error: "not-found" });
  const p = url.pathname;
  try {
    if (p === "/api/operator/dev-clients" && req.method === "POST") {
      const input = await jsonBody(req);
      return reply(res, 201, { apiVersion: API_VERSION, ...createClient(db, input) });
    }
    if (p === "/api/operator/dev-clients" && req.method === "GET") {
      return reply(res, 200, { apiVersion: API_VERSION, clients: listClients(db) });
    }
    const mClient = /^\/api\/operator\/dev-clients\/([0-9a-f]{10})\/disable$/.exec(p);
    if (mClient && req.method === "POST") {
      const input = await jsonBody(req);
      return reply(res, 200, { apiVersion: API_VERSION, ...disableClient(db, mClient[1], "operator", normText(input.reason ?? "").slice(0, 200) || null) });
    }
    const mToken = /^\/api\/operator\/dev-tokens\/([0-9a-f]{10})\/revoke$/.exec(p);
    if (mToken && req.method === "POST") {
      const input = await jsonBody(req);
      const row = tokenRow(db, mToken[1]);
      if (!row) throw new ApiErr(404, "not-found");
      const reason = normText(input.reason ?? "").slice(0, 200) || "operator-revoked";
      db.prepare("UPDATE dev_tokens SET revoked_at = COALESCE(revoked_at, ?), revoked_by = COALESCE(revoked_by, 'operator'), revoke_reason = COALESCE(revoke_reason, ?) WHERE id = ?")
        .run(now(), reason, row.id);
      event(db, { tokenId: row.id, kind: "revoked", actor: "operator", detail: reason });
      return reply(res, 200, { apiVersion: API_VERSION, revoked: true, token: publicToken(tokenRow(db, row.id)) });
    }
    if (p === "/api/operator/dev-tokens" && req.method === "GET") {
      const classId = String(url.searchParams.get("classId") ?? "");
      if (!classId) throw new ApiErr(400, "bad-class");
      const rows = db.prepare("SELECT t.*, p.name AS subject_name, c.name AS client_name FROM dev_tokens t " +
        "JOIN participants p ON p.id = t.participant_id LEFT JOIN dev_clients c ON c.id = t.client_id " +
        "WHERE t.class_id = ? ORDER BY t.created_at DESC LIMIT 200").all(classId);
      return reply(res, 200, { apiVersion: API_VERSION, tokens: rows.map((r) => {
        const live = liveToken(db, r);
        return { ...publicToken(r), subject: r.subject_name, clientName: r.client_name, status: live.ok ? "live" : live.reason,
          proposals: Number(db.prepare("SELECT COUNT(*) AS n FROM dev_proposals WHERE token_id = ?").get(r.id).n) };
      }) });
    }
    if (p === "/api/operator/dev-audit" && req.method === "GET") {
      const classId = String(url.searchParams.get("classId") ?? "");
      const tokenId = String(url.searchParams.get("tokenId") ?? "");
      let limit = Number(url.searchParams.get("limit") ?? 100);
      if (!Number.isFinite(limit) || limit <= 0) throw new ApiErr(400, "bad-limit");
      limit = Math.min(Math.floor(limit), 500);
      if (!classId && !tokenId) throw new ApiErr(400, "bad-class");
      const rows = classId
        ? db.prepare("SELECT at, token_id AS tokenId, class_id AS classId, method, route, status, outcome, target, proposal_id AS proposalId, op_seq AS opSeq, request_id AS requestId FROM dev_audit WHERE class_id = ? ORDER BY seq DESC LIMIT ?").all(classId, limit)
        : db.prepare("SELECT at, token_id AS tokenId, class_id AS classId, method, route, status, outcome, target, proposal_id AS proposalId, op_seq AS opSeq, request_id AS requestId FROM dev_audit WHERE token_id = ? ORDER BY seq DESC LIMIT ?").all(tokenId, limit);
      return reply(res, 200, { apiVersion: API_VERSION, audit: rows });
    }
    if (p === "/api/operator/dev-policy" && req.method === "GET") {
      return reply(res, 200, { apiVersion: API_VERSION, policy: policyRow(db) });
    }
    if (p === "/api/operator/dev-policy" && req.method === "POST") {
      const input = await jsonBody(req);
      const cur = policyRow(db);
      const num = (k, min, max) => {
        if (input[k] == null) return Number(cur[k]);
        const n = Number(input[k]);
        if (!Number.isFinite(n) || n < min || n > max) throw new ApiErr(400, "bad-policy", { field: k });
        return Math.floor(n);
      };
      db.prepare("UPDATE dev_policy SET enabled = ?, host_allow = ?, read_per_min = ?, propose_per_hour = ?, class_propose_per_hour = ?, burst_per_min = ?, pending_per_token = ?, pending_per_cell = ?, pending_per_class = ?, max_ttl_days = ?, max_depth = ?, updated_at = ?, updated_by = ? WHERE id = 1")
        .run(input.enabled == null ? Number(cur.enabled) : (input.enabled ? 1 : 0),
          input.host_allow == null ? String(cur.host_allow) : String(input.host_allow).slice(0, 300),
          num("read_per_min", 1, 100000), num("propose_per_hour", 1, 100000), num("class_propose_per_hour", 1, 100000),
          num("burst_per_min", 1, 10000), num("pending_per_token", 1, 1000), num("pending_per_cell", 1, 1000),
          num("pending_per_class", 1, 10000), num("max_ttl_days", 1, 365), num("max_depth", 0, 8), now(), "operator");
      return reply(res, 200, { apiVersion: API_VERSION, policy: policyRow(db) });
    }
    throw new ApiErr(404, "not-found");
  } catch (e) {
    if (e instanceof ApiErr) return reply(res, e.status, { error: e.code, ...e.extra });
    if (e instanceof TooLarge) return reply(res, 413, { error: "too-large" });
    console.error("devapi operator error:", e?.stack ?? e);
    return reply(res, 500, { error: "server-error" });
  }
}

/* ------------------------------------------------------------------ browser-side registry helpers */

export function tokenRowsForViewer(db, viewer) {
  const rows = db.prepare("SELECT * FROM dev_tokens WHERE class_id = ? ORDER BY created_at DESC LIMIT 100").all(viewer.class_id);
  return rows.filter((r) => r.participant_id === viewer.id || stewardTracksParticipant(db, viewer, r.participant_id)).map((r) => {
    const live = liveToken(db, r);
    const collected = !!db.prepare("SELECT consumed_at FROM dev_enrollments WHERE token_id = ? AND consumed_at IS NOT NULL").get(r.id);
    const pending = Number(db.prepare("SELECT COUNT(*) AS n FROM dev_proposals WHERE token_id = ? AND status = 'pending'").get(r.id).n);
    const adopted = Number(db.prepare("SELECT COUNT(*) AS n FROM dev_proposals WHERE token_id = ? AND status = 'adopted'").get(r.id).n);
    return {
      ...publicToken(r), status: !collected && !r.revoked_at ? "not-collected" : live.ok ? "live" : live.reason,
      clientName: db.prepare("SELECT name FROM dev_clients WHERE id = ?").get(r.client_id)?.name ?? null,
      pending, adopted,
      rule: (() => { const x = liveRule(db, r.id); return x ? { id: x.id, kinds: parseJson(x.kinds, []), maxPerDay: x.max_per_day, expiresAt: x.expires_at } : null; })(),
      mine: r.participant_id === viewer.id,
      subjectName: participantRow(db, r.participant_id)?.name ?? null,
    };
  });
}

export function proposalInbox(db, viewer) {
  const rows = db.prepare("SELECT * FROM dev_proposals WHERE class_id = ? AND status = 'pending' AND expires_at > ? ORDER BY created_at DESC LIMIT 100")
    .all(viewer.class_id, now());
  return rows.filter((r) => canDecideProposal(db, viewer, r)).map((r) => {
    const tok = tokenRow(db, r.token_id);
    const subj = participantRow(db, r.participant_id);
    return { ...publicProposal(r), tokenName: tok?.name ?? null, subjectName: subj?.name ?? null, mine: r.participant_id === viewer.id };
  });
}

export function revokeFromBrowser(db, viewer, row, reason) {
  if (!row) return false;
  if (row.participant_id !== viewer.id && !stewardTracksParticipant(db, viewer, row.participant_id)) return false;
  db.prepare("UPDATE dev_tokens SET revoked_at = COALESCE(revoked_at, ?), revoked_by = COALESCE(revoked_by, ?), revoke_reason = COALESCE(revoke_reason, ?) WHERE id = ?")
    .run(now(), "browser:" + viewer.id, String(reason ?? "revoked in the browser").slice(0, 200), row.id);
  event(db, { tokenId: row.id, kind: "revoked", actor: "browser:" + viewer.id, detail: reason ?? null });
  return true;
}

export function withdrawWrites(db, viewer, tokenId) {
  const token = tokenRow(db, tokenId);
  if (!token) return 0;
  // Only the owner or a steward who can see the cells may undo. The ordinary applyOp authority check
  // still applies to every cell, so a track steward cannot reach another track.
  if (token.participant_id !== viewer.id && !stewardTracksParticipant(db, viewer, token.participant_id)) return 0;
  const cells = db.prepare("SELECT DISTINCT cell_id FROM ops WHERE origin_id = ? AND kind IN ('add','none','unknown')").all(tokenId);
  let done = 0;
  for (const { cell_id: cellId } of cells) {
    const ops = store.cellOps(db, cellId);
    const { live } = store.computeLive(ops);
    for (const o of ops) {
      if (o.origin_id !== tokenId || !live.has(o.seq)) continue;
      if (!["add", "none", "unknown"].includes(o.kind)) continue;
      const opId = "wd" + sha256("td7:withdraw:" + tokenId + ":" + o.seq).slice(0, 30);
      const r = store.applyOp(db, viewer, cellId, { opId, kind: "retract", targetSeq: o.seq });
      if (r.status < 400) done++;
      if (done >= 20) return done;
    }
  }
  return done;
}

export function setRule(db, viewer, tokenId, input) {
  const token = tokenRow(db, tokenId);
  if (!token || token.participant_id !== viewer.id) return { status: 404, error: "not-found" };
  db.exec("BEGIN IMMEDIATE");
  try {
    db.prepare("UPDATE dev_rules SET revoked_at = ? WHERE token_id = ? AND revoked_at IS NULL").run(now(), tokenId);
    if (input.enabled) {
      const kinds = Array.isArray(input.kinds) ? input.kinds.map(String).filter((k) => RULE_KINDS.has(k)) : [];
      if (!kinds.length) { db.exec("COMMIT"); return { status: 400, error: "bad-kinds" }; }
      const max = Math.max(1, Math.min(Number(input.maxPerDay) || 5, 20));
      const days = Math.max(1, Math.min(Number(input.days) || 1, 7));
      const id = "rule_" + rid();
      db.prepare("INSERT INTO dev_rules(id, token_id, class_id, participant_id, kinds, max_per_day, created_at, expires_at) VALUES(?,?,?,?,?,?,?,?)")
        .run(id, tokenId, token.class_id, token.participant_id, JSON.stringify(kinds), max, now(), now() + days * 86400000);
      event(db, { tokenId, kind: "rule-set", actor: viewer.id, detail: kinds.join(",") + " max=" + max });
    } else {
      event(db, { tokenId, kind: "rule-off", actor: viewer.id });
    }
    db.exec("COMMIT");
  } catch (e) { try { db.exec("ROLLBACK"); } catch {} throw e; }
  return { status: 200, ok: true };
}

export function auditForViewer(db, viewer, limit = 20) {
  return db.prepare("SELECT at, token_id AS tokenId, method, route, status, outcome, proposal_id AS proposalId FROM dev_audit WHERE token_id IN " +
    "(SELECT id FROM dev_tokens WHERE participant_id = ?) ORDER BY seq DESC LIMIT ?").all(viewer.id, Math.min(Math.max(Number(limit) || 20, 1), 100));
}
