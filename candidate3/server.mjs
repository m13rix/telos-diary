#!/usr/bin/env node
/**
 * Telos Diary — stage-2 candidate (peer 2).
 *
 *   HTML                              JSON
 *   GET  /                            GET  /api/whoami
 *   POST /join                        POST /api/join
 *   GET  /day/:date                    GET  /api/day/:date?since=<ms>
 *   GET  /c/:id/history               POST /api/cells/:id/op
 *   POST /c/:id/add|remove|absent|retract
 *   GET  /timetable                   GET  /api/patterns, /api/timetable/history
 *   POST /lessons/add                 POST /api/timetable   {opId, kind: claim|amend|retract|pattern|anchor|mapping|adopt}
 *   POST /c/:id/cancel|restore|move|edit
 *   GET  /review                      GET  /api/review
 *   POST /review/link|adopt           POST /api/review/anchor|adopt
 *   GET  /import                      GET  /api/witnesses
 *   POST /import                      POST /api/witnesses
 *                                     GET  /api/witnesses/:source/:id
 */
import http from "node:http";
import { readFileSync } from "node:fs";
import path from "node:path";
import { openDb, dbPath } from "./src/db.mjs";
import * as store from "./src/store.mjs";
import * as render from "./src/render.mjs";
import * as day2 from "./src/day2.mjs";
import * as tt from "./src/timetable.mjs";
import * as wit from "./src/witness.mjs";
import { validDate, csrfFor, newId, normText, parseJson, safeEqual, OP_KEY } from "./src/util.mjs";
import * as mod from "./src/moderation.mjs";
import * as homework from './src/homework-review.mjs';
import { createMercury } from './src/homework-mercury.mjs';
import * as roles from "./src/roles.mjs";
import * as devapi from "./src/devapi_c.mjs";
import * as devpage from "./src/devpage.mjs";
import { send, sendHtml, sendJson, redirect, readInput, parseCookies, cookie, csrfOk, clientIp, MAX_BODY, TooLarge } from "./src/http.mjs";
import { createHostedAuth } from './src/hosted-auth.mjs';
import { defaultVersion, saveWeekdayDefault } from './src/timetable-defaults.mjs';
import { localDiaryDate } from './src/diary-refresh.mjs';
import { catalogue, loadVaultKey, regularTimetable } from './src/diary-accounts.mjs';
import * as attachments from "./src/attachments.mjs";
import * as profile from "./src/profile.mjs";
import { androidRelease } from './src/android-release.mjs';

const HERE = import.meta.dirname;
const PORT = Number(process.env.TD_PORT ?? 7803);
const HOST = process.env.TD_HOST ?? "127.0.0.1";
const QUIET = process.env.TD_QUIET === "1";
const SECURE = process.env.TD_SECURE === "1";

const STATIC = {
  "/static/brand/gosuslugi.svg": { file: "public/brand/gosuslugi.svg", type: "image/svg+xml" },
  "/static/fonts/Onest.ttf": { file: "public/fonts/Onest.ttf", type: "font/ttf" },
  "/static/app.css": { file: "public/app.css", type: "text/css; charset=utf-8" },
  "/static/app.js": { file: "public/app.js", type: "text/javascript; charset=utf-8" },
  "/static/diary-auto.js": { file: "public/diary-auto.js", type: "text/javascript; charset=utf-8" },
  "/static/auth.js": { file: "public/auth.js", type: "text/javascript; charset=utf-8" },
  "/static/auth.css": { file: "public/auth.css", type: "text/css; charset=utf-8" },
  "/static/android.css": { file: "public/android.css", type: "text/css; charset=utf-8" },
  "/static/android-viewer.js": { file: "public/android-viewer.js", type: "text/javascript; charset=utf-8" },
  "/static/android-media/settings.webp": { file: "public/android-media/settings.webp", type: "image/webp" },
  "/static/android-media/code-overview.webp": { file: "public/android-media/code-overview.webp", type: "image/webp" },
  "/static/android-media/telos-diary-icon.svg": { file: "public/android-media/telos-diary-icon.svg", type: "image/svg+xml" },
  "/static/android-media/diary.webp": { file: "public/android-media/diary.webp", type: "image/webp" },
  "/static/android-media/grades.webp": { file: "public/android-media/grades.webp", type: "image/webp" },
  "/static/android-media/code-settings.webp": { file: "public/android-media/code-settings.webp", type: "image/webp" },
  "/static/android-media/android-access.webp": { file: "public/android-media/android-access.webp", type: "image/webp" },
  "/static/android-media/android-app-info.webp": { file: "public/android-media/android-app-info.webp", type: "image/webp" },
  "/static/android-media/android-permissions-menu.webp": { file: "public/android-media/android-permissions-menu.webp", type: "image/webp" },
  "/static/brand/telos-wordmark.svg": { file: "public/brand/telos-wordmark.svg", type: "image/svg+xml" },
  "/static/brand/telos-symbol.svg": { file: "public/brand/telos-symbol.svg", type: "image/svg+xml" },
};

const db = openDb(dbPath());
const hostedAuth = createHostedAuth({ db, key: loadVaultKey(dbPath()), secure: SECURE,
  maxBrowsers: Math.min(10, Math.max(1, Number(process.env.TD_AUTH_MAX_BROWSERS) || 4)) });
const log = (...a) => { if (!QUIET) console.log(...a); };
const homeworkActive = process.env.TD_HOMEWORK_REVIEW === '1';
const aiKey = homeworkActive && process.env.TD_HOMEWORK_AI === '1' ? process.env.INCEPTION_API_KEY : '';
homework.initHomeworkReview(db, { active: homeworkActive, provider: aiKey ? createMercury({apiKey:aiKey,retryableTransport:true}) : null });
let homeworkRun;
const homeworkTimer = homeworkActive ? setInterval(() => {
  if (!homeworkRun) homeworkRun = homework.runHomeworkReview(db)
    .catch(() => log('ERROR homework review worker failed')).finally(() => { homeworkRun = null; });
}, 3500).unref() : null;
// Collect staging uploads that no op ever mentioned. Never a referenced row, even an old one.
try { attachments.cleanupStaging(db, { force: true }); } catch {}
/**
 * Refuse a body we will not read. The response is written first; the socket is closed only after it
 * has flushed, so a drip client cannot hold a buffer slot or a keep-alive connection.
 */
function refuseNow(req, res, status, body, headers = {}) {
  sendJson(res, status, body, headers);
  res.once("finish", () => { try { req.destroy(); } catch {} });
}
const OPERATOR_TOKEN = process.env.TD_OPERATOR_TOKEN ?? "";

/**
 * The steward gate. A non-steward gets the same 404 body as a missing route: the existence of the
 * review surface is not disclosed. The role is re-read here, and again inside every write, so a
 * revocation takes effect on the next request and cannot be won by an in-flight race.
 */
function stewardOf(auth) {
  return !!(auth?.p && roles.isSteward(db, auth.p));
}

function operatorOk(req) {
  if (!OPERATOR_TOKEN) return false;
  const got = String(req.headers["x-operator-token"] ?? "");
  return got.length > 0 && safeEqual(got, OPERATOR_TOKEN);
}

/** Cookie writes on explicitly protected routes always require the derived header token. */
function headerCsrfOk(req, auth) {
  if (auth?.via !== "cookie") return true;
  if (!safeEqual(String(req.headers["x-csrf-token"] ?? ""), csrfFor(auth.token))) return false;
  const origin = req.headers.origin;
  if (origin && origin !== "null") {
    try { if (new URL(origin).host !== req.headers.host) return false; } catch { return false; }
  }
  return true;
}

function asOfOf(url) {
  const raw = url.searchParams.get("asOf");
  if (raw == null || raw === "") return null;
  const n = Number(raw);
  if (!Number.isFinite(n) || n <= 0) return "bad";
  return Math.floor(n);
}

function localToday() {
  if (process.env.TD_TODAY && validDate(process.env.TD_TODAY)) return process.env.TD_TODAY;
  // The connector and its automatic refresh work on the Moscow school clock. Manual/login
  // dates must roll over at the same midnight instead of the host OS timezone.
  return localDiaryDate();
}

function beforeOf(url) {
  const raw = url.searchParams.get("before");
  if (!raw) return null;
  const n = Number(raw);
  return Number.isFinite(n) && n > 0 ? n : null;
}

function resolveAuth(req) {
  const h = String(req.headers.authorization ?? "");
  if (h.startsWith("Bearer ")) {
    const p = store.authenticate(db, h.slice(7));
    if (p) return { p, via: "bearer", token: h.slice(7) };
  }
  const c = parseCookies(req.headers.cookie)["td_session"];
  if (c) {
    const p = store.authenticate(db, c);
    if (p) return { p, via: "cookie", token: c };
  }
  return null;
}

const JOIN_LIMIT = Number(process.env.TD_JOIN_LIMIT ?? 20);
const joinHits = new Map();
function joinAllowed(ip) {
  const t = Date.now();
  const hits = (joinHits.get(ip) ?? []).filter((x) => t - x < 10 * 60 * 1000);
  hits.push(t);
  joinHits.set(ip, hits);
  return hits.length <= JOIN_LIMIT;
}

const statementError = (out) => ({ error: out.error, ...(out.heads ? { heads: out.heads } : {}), ...(out.patterns ? { patterns: out.patterns } : {}), ...(out.conflicts ? { conflicts: out.conflicts } : {}), ...(out.seq ? { seq: out.seq } : {}) });

/**
 * Parse "1 08:30 Algebra A" lines into pattern slots. A line that is not a slot is **returned as
 * bad**, never silently dropped: a typo must not become a timetable that merely looks smaller.
 */
function parseSlotLines(text) {
  const slots = [];
  const bad = [];
  for (const raw of String(text ?? "").split("\n")) {
    const line = raw.trim();
    if (!line || line.startsWith("#")) continue;
    const m = /^(\d)\s+(\d{1,2}:\d{2})\s+(.+?)(?:\s+([A-Za-z0-9]{1,4}|\*))?(?:\s+(odd|even|0|1))?$/.exec(line);
    if (!m) { bad.push(line); continue; }
    const [h, mi] = m[2].split(":").map(Number);
    const startTime = String(h).padStart(2, "0") + ":" + String(mi).padStart(2, "0");
    slots.push({
      weekday: Number(m[1]), startTime, subject: m[3].trim(),
      group: m[4] && m[4] !== "*" ? m[4] : "",
      parity: m[5] === "odd" || m[5] === "0" ? 0 : m[5] === "even" || m[5] === "1" ? 1 : null,
    });
  }
  return { slots, bad };
}

const PROFILE_CACHE = { "cache-control": "private, no-store" };
const PROFILE_DEADLINE_MS = 10_000;

async function handleProfile(req, res, auth, photo) {
  const json = (status, body) => sendJson(res, status, body, PROFILE_CACHE);
  const refuse = (status, error, headers = {}) => refuseNow(req, res, status, { error }, {
    ...PROFILE_CACHE, connection: "close", ...headers,
  });
  const method = req.method;
  if (!auth?.p) return refuse(401, "unauthenticated");
  if (!(photo ? ["GET", "PUT", "DELETE"] : ["GET", "POST"]).includes(method)) {
    return refuse(405, "method-not-allowed", { allow: photo ? "GET, PUT, DELETE" : "GET, POST" });
  }
  if (method === "GET") {
    if (!photo) return json(200, profile.readProfile(db, auth.p));
    const size = profile.photoSize(db, auth.p);
    if (!size) return json(404, { error: "not-found" });
    const slot = attachments.reserveDownload(size);
    if (!slot) return json(503, { error: "download-busy" });
    const timer = setTimeout(() => res.destroy(), PROFILE_DEADLINE_MS);
    timer.unref();
    const release = () => { clearTimeout(timer); slot.release(); };
    res.once("finish", release);
    res.once("close", release);
    try {
      const png = profile.readPhoto(db, auth.p);
      if (!png) return json(404, { error: "not-found" });
      return send(res, 200, png, {
        ...PROFILE_CACHE, "content-type": "image/png", "cross-origin-resource-policy": "same-origin",
      });
    } catch (e) {
      release();
      throw e;
    }
  }
  if (!headerCsrfOk(req, auth)) return refuse(403, "csrf");

  const type = String(req.headers["content-type"] ?? "").split(";", 1)[0].trim().toLowerCase();
  const encoding = String(req.headers["content-encoding"] ?? "identity").trim().toLowerCase();
  if (encoding !== "identity" || (method === "POST" && type !== "application/json") ||
      (method === "PUT" && type !== "application/octet-stream")) return refuse(415, "unsupported-media-type");

  const maxBytes = method === "PUT" ? profile.RGB_BYTES : method === "POST" ? MAX_BODY : 0;
  const limits = attachments.limits();
  if (!attachments.beginBuffered(limits.maxBuffered)) return refuse(503, "upload-busy", { "retry-after": "2" });
  try {
    const body = await attachments.readRawBounded(req, maxBytes, {
      deadlineMs: Math.min(limits.deadlineMs || PROFILE_DEADLINE_MS, PROFILE_DEADLINE_MS),
    });
    // Use the same credential, not an alternate auth source, after the body read. The write and
    // response projection are synchronous from here. Profile targeting never uses client data.
    const fresh = store.authenticate(db, auth.token);
    if (!fresh || fresh.id !== auth.p.id) return json(401, { error: "unauthenticated" });
    if (method === "POST") {
      const name = profile.parseName(body);
      return name ? json(200, profile.rename(db, fresh, name)) : json(400, { error: "bad-display-name" });
    }
    if (method === "DELETE") return json(200, profile.deletePhoto(db, fresh));
    if (body.length !== profile.RGB_BYTES) return json(400, { error: "bad-photo-length" });
    return json(200, profile.writePhoto(db, fresh, body));
  } catch (e) {
    if (e instanceof attachments.UploadTimeout) return refuse(408, "upload-timeout");
    if (e instanceof attachments.UploadTooLarge) return json(413, { error: "too-large" });
    if (req.aborted) return;
    throw e;
  } finally {
    attachments.endBuffered();
  }
}

async function route(req, res) {
  const url = new URL(req.url, "http://" + (req.headers.host ?? "localhost"));
  const p0 = url.pathname;
  if (await androidRelease(req, res, url)) return;
  const auth = resolveAuth(req);
  if (p0 === "/api/profile" || p0 === "/api/profile/photo") {
    return handleProfile(req, res, auth, p0 === "/api/profile/photo");
  }
  const isApi = p0.startsWith("/api/");
  const wantsJson = isApi || String(req.headers.accept ?? "").includes("application/json");
  const csrf = auth?.via === "cookie" ? csrfFor(auth.token) : "";
  const today = localToday();

  if (STATIC[p0]) {
    const asset = STATIC[p0];
    const body = readFileSync(path.join(HERE, asset.file));
    return send(res, 200, body, { "content-type": asset.type, "cache-control": "public, max-age=300" });
  }
  if (p0 === "/healthz") return sendJson(res, 200, { ok: true });
  if (p0 === "/favicon.ico") { res.writeHead(204, { "cache-control": "public, max-age=86400" }); return res.end(); }
  if (await hostedAuth.handle(req, res, url, auth, today)) return;

  /* ---------------- consent-based developer API and its register ----------------
   * The JSON surface has its own credential domain (agent_grants/agent_secrets): it never reads the
   * session cookie, and a dev secret cannot open an HTML/steward page (authenticate() only knows
   * tda_ secrets, the session resolver only knows td3 session tokens). Mounted before cookie auth on
   * purpose. The two browser pages DO use the session cookie and the derived CSRF token. */
  if (p0 === "/api/v1" || p0.startsWith("/api/v1/")) return devapi.handleApi(req, res, url, db);
  if (p0.startsWith("/api/operator/dev-")) return devapi.handleOperator(req, res, url, db);
  if (p0 === "/connect" || p0 === "/connect/decide" || p0 === "/programs" ||
      p0 === "/programs/revoke" || p0 === "/programs/withdraw" || p0 === "/programs/rule" ||
      p0 === "/programs/proposals/adopt" || p0 === "/programs/proposals/decline") {
    return devpage.handlePage(req, res, url, db, auth, csrf);
  }

  /* ---------------- sign in / out ---------------- */
  if (p0 === "/" && req.method === "GET") {
    if (auth?.p) return redirect(res, "/day/" + store.defaultDate(db, auth.p, today));
    return sendHtml(res, 200, render.landing({ flashCode: url.searchParams.get("m"), classes: catalogue(db) }));
  }
  if (p0 === '/join-code' && req.method === 'GET') return sendHtml(res, 200, render.landing({ legacy: true }));

  if ((p0 === "/join" || p0 === "/api/join") && req.method === "POST") {
    const input = await readInput(req);
    if (!input) return wantsJson ? sendJson(res, 400, { error: "bad-body" }) : sendHtml(res, 400, render.landing({ flashCode: "bad" }));
    if (!joinAllowed(clientIp(req))) {
      return wantsJson
        ? sendJson(res, 429, { error: "rate-limited" })
        : sendHtml(res, 429, render.errorPage({ status: 429, title: "Too many attempts", detail: "Wait a few minutes and try again." }));
    }
    const out = store.join(db, { code: input.code, name: input.name }, auth?.p ?? null);
    if (out.status >= 400) {
      return wantsJson
        ? sendJson(res, out.status, { error: out.error })
        : sendHtml(res, out.status, render.landing({ flashCode: out.error }));
    }
    if (isApi) {
      return sendJson(res, 200, {
        token: out.token ?? null,
        participant: { id: out.participant.id, name: out.participant.name },
        class: { id: out.class.id },
        memberships: out.memberships,
      });
    }
    const headers = out.token ? { "set-cookie": cookie("td_session", out.token, { secure: SECURE }) } : {};
    return redirect(res, "/day/" + store.defaultDate(db, out.participant, today) + "?m=joined", headers);
  }

  if (p0 === "/signout" && req.method === "POST") {
    const input = await readInput(req);
    if (!csrfOk(req, auth ?? { via: "none" }, input)) {
      return sendHtml(res, 403, render.errorPage({ status: 403, title: "Blocked", detail: "Missing or wrong session token." }));
    }
    if (auth?.p) { await hostedAuth.disconnect(auth.p.id); store.revoke(db, auth.p.id); }
    return redirect(res, "/?m=signed-out", { "set-cookie": cookie("td_session", "", { maxAge: 0 }) });
  }

  /* ---------------- day page ---------------- */
  const mDay = /^\/day\/(\d{4}-\d{2}-\d{2})$/.exec(p0);
  if (mDay && req.method === "GET") {
    if (!auth?.p) return sendHtml(res, 401, render.errorPage({ status: 401, title: "Join a class first", detail: "This page belongs to a class." }));
    if (!validDate(mDay[1])) return sendHtml(res, 404, render.errorPage({ status: 404, title: "Bad date", detail: "Not a calendar date.", p: auth.p }));
    const view = day2.dayView(db, auth.p, mDay[1], { today, since: url.searchParams.get("since") });
    const cardId = url.searchParams.get("card");
    if (cardId) {
      const lesson = view.lessons.find((l) => l.cellId === cardId);
      if (!lesson) return sendHtml(res, 404, render.errorPage({ status: 404, title: "Not found", detail: "That lesson is not on this day.", p: auth.p }));
      return sendHtml(res, 200, render.cellCard(lesson, csrf));
    }
    return sendHtml(res, 200, render.dayPage({
      p: auth.p, view, dates: day2.lessonDates(db, auth.p), today, csrf,
      flashCode: url.searchParams.get("m"),
    }));
  }

  /* ---------------- homework cell ---------------- */
  const mCell = /^\/c\/(cel_[A-Za-z0-9_]+)(\/history|\/add|\/remove|\/absent|\/retract|\/cancel|\/restore|\/move|\/edit|\/report)?$/.exec(p0);
  if (mCell) {
    if (!auth?.p) return sendHtml(res, 401, render.errorPage({ status: 401, title: "Join a class first", detail: "This page belongs to a class." }));
    const cellId = mCell[1];
    let cell = store.cellFor(db, auth.p, cellId);
    let asOfFallback = false;
    if (!cell && mCell[2] === "/history" && req.method === "GET") {
      const wantAsOf = asOfOf(url);
      if (wantAsOf != null && wantAsOf !== "bad" && mod.asOfEvidenceAllowed(db, auth.p, cellId, wantAsOf)) {
        cell = store.lessonRow(db, cellId);
        asOfFallback = cell ? true : false;
      }
    }
    if (!cell) return sendHtml(res, 404, render.errorPage({ status: 404, title: "Not found", detail: "That lesson is not part of your class and subgroup.", p: auth.p }));

    if (mCell[2] === "/history" && req.method === "GET") {
      const asOf = asOfOf(url);
      if (asOf === "bad") return sendHtml(res, 400, render.errorPage({ status: 400, title: "Bad version", detail: "asOf must be a positive change number.", p: auth.p }));
      if (asOf != null && !stewardOf(auth)) {
        // Replaying a prefix of the log would hand a classmate the text of a line a steward has since
        // withheld: an archive that undoes the quarantine. Reproduction of the past is an evidence
        // power, so it belongs to the steward who has to answer for the decision.
        return sendHtml(res, 403, render.errorPage({ status: 403, title: "Only a teacher can replay the board", detail: "Ask a steward to review the decision.", p: auth.p }));
      }
      const out = store.history(db, auth.p, cellId, { limit: url.searchParams.get("limit") ?? 50, before: beforeOf(url), asOf, allowWithoutCell: asOfFallback });
      return sendHtml(res, 200, render.historyPage({
        p: auth.p, cell: out.cell, ops: out.ops, nextBefore: out.nextBefore, csrf, date: cell.date, lesson: cell, asOf,
      }));
    }

    if (mCell[2] === "/report" && req.method === "POST") {
      const input = await readInput(req);
      if (!input) return wantsJson ? sendJson(res, 400, { error: "bad-body" }) : redirect(res, "/day/" + cell.date + "?m=bad");
      if (!csrfOk(req, auth, input)) {
        return wantsJson ? sendJson(res, 403, { error: "csrf" })
          : sendHtml(res, 403, render.errorPage({ status: 403, title: "Blocked", detail: "Missing or wrong session token.", p: auth.p }));
      }
      const out = mod.createReport(db, auth.p, cellId, {
        targetKind: input.targetKind, text: input.text, targets: input.targets,
        targetSeq: input.targetSeq, targetHoldSeq: input.targetHoldSeq,
        reason: input.reason, note: input.note,
      });
      if (wantsJson) {
        const { httpStatus, ...payload } = out;
        return sendJson(res, httpStatus ?? out.status, payload);
      }
      const code = (out.httpStatus ?? out.status) < 400 ? (out.deduped ? "duplicate" : "reported")
        : (out.httpStatus ?? out.status) === 429 ? "limited" : "bad";
      return redirect(res, "/day/" + cell.date + "?m=" + code + "#c_" + cellId);
    }

    if (mCell[2] && req.method === "POST") {
      const input = await readInput(req);
      if (!input) return wantsJson ? sendJson(res, 400, { error: "bad-body" }) : redirect(res, "/day/" + cell.date + "?m=bad");
      if (!csrfOk(req, auth, input)) {
        return wantsJson ? sendJson(res, 403, { error: "csrf" })
          : sendHtml(res, 403, render.errorPage({ status: 403, title: "Blocked", detail: "Missing or wrong session token.", p: auth.p }));
      }
      const step = mCell[2];

      if (step === "/cancel" || step === "/restore" || step === "/move" || step === "/edit") {
        const opId = String(input.opId ?? "") || newId("f_");
        const patch = { kind: "amend", opId, lineageId: cell.lesson_id };
        if (step === "/cancel") { patch.status = "canceled"; patch.reason = input.reason ?? null; }
        if (step === "/restore") patch.status = "scheduled";
        if (step === "/move") { patch.date = String(input.toDate ?? ""); if (input.toStart) patch.startTime = String(input.toStart); }
        if (step === "/edit") { if (input.subject) patch.subject = String(input.subject); if (input.startTime) patch.startTime = String(input.startTime); }
        const out = tt.applyStatement(db, auth.p, patch);
        if (wantsJson) return sendJson(res, out.status, out.status < 400 ? { ok: true, ...out } : statementError(out));
        const code = out.status >= 400 ? (out.error === "fork-requires-supersedes" ? "fork" : "bad") : ({ "/cancel": "canceled", "/restore": "restored", "/move": "moved", "/edit": "edited" })[step];
        return redirect(res, "/day/" + (patch.date || cell.date) + "?m=" + code + "#c_" + cellId);
      }

      const kind = step === "/add" ? "add"
        : step === "/remove" ? "remove"
        : step === "/absent" ? String(input.kind === "unknown" ? "unknown" : "none")
        : "retract";
      const out = store.applyOp(db, auth.p, cellId, {
        opId: input.opId, kind, text: input.text, contradicts: input.contradicts, targets: input.targets,
        targetSeq: input.targetSeq, targetOpId: input.targetOpId,
      });
      if (wantsJson) {
        return sendJson(res, out.status, {
          ok: out.status < 400, status: out.status, error: out.error ?? null,
          replayed: out.replayed ?? false, op: out.op ?? null, cell: out.cell ?? null,
        });
      }
      const code = out.status >= 400 ? (out.status === 429 ? "rate" : "bad") : ({ add: "added", remove: "removed", none: "none", unknown: "unknown", retract: "undone" })[kind];
      return redirect(res, "/day/" + cell.date + "?m=" + code + "#c_" + cellId);
    }
  }

  /* ---------------- JSON API ---------------- */
  if (p0 === "/api/whoami" && req.method === "GET") {
    if (!auth?.p) return sendJson(res, 401, { error: "unauthenticated" });
    return sendJson(res, 200, {
      participant: { id: auth.p.id, name: auth.p.name },
      class: { id: auth.p.class_id, name: auth.p.class_name },
      memberships: auth.p.memberships,
      via: auth.via,
    });
  }

  const mApiDay = /^\/api\/day\/(\d{4}-\d{2}-\d{2})$/.exec(p0);
  if (mApiDay && req.method === "GET") {
    if (!auth?.p) return sendJson(res, 401, { error: "unauthenticated" });
    if (!validDate(mApiDay[1])) return sendJson(res, 400, { error: "bad-date" });
    const since = url.searchParams.get("since");
    const view = day2.dayView(db, auth.p, mApiDay[1], { today, since });
    return sendJson(res, 200, {...view, dates:day2.lessonDates(db, auth.p), defaultVersion:defaultVersion(db,auth.p,mApiDay[1])});
  }

  const mApiCell = /^\/api\/cells\/(cel_[A-Za-z0-9_]+)(\/op|\/history|\/report)?$/.exec(p0);
  if (mApiCell) {
    if (!auth?.p) return sendJson(res, 401, { error: "unauthenticated" });
    const cellId = mApiCell[1];
    const asOfWant = mApiCell[2] === "/history" ? asOfOf(url) : null;
    const scoped = !!store.cellFor(db, auth.p, cellId);
    const asOfFallbackApi = !scoped && asOfWant != null && asOfWant !== "bad" && mod.asOfEvidenceAllowed(db, auth.p, cellId, asOfWant);
    if (!scoped && !asOfFallbackApi) return sendJson(res, 404, { error: "not-found" });

    if (!mApiCell[2] && req.method === "GET") {
      return sendJson(res, 200, { cell: day2.cellViewFull(db, auth.p, cellId) });
    }
    if (mApiCell[2] === "/history" && req.method === "GET") {
      const asOf = asOfOf(url);
      if (asOf === "bad") return sendJson(res, 400, { error: "bad-as-of" });
      if (asOf != null && !stewardOf(auth)) return sendJson(res, 403, { error: "as-of-steward-only" });
      const out = store.history(db, auth.p, cellId, { limit: url.searchParams.get("limit") ?? 50, before: beforeOf(url), asOf, allowWithoutCell: asOfFallbackApi });
      return sendJson(res, 200, out);
    }
    if (mApiCell[2] === "/report" && req.method === "POST") {
      const input = await readInput(req);
      if (!input) return sendJson(res, 400, { error: "bad-body" });
      if (!csrfOk(req, auth, input)) return sendJson(res, 403, { error: "csrf" });
      const out = mod.createReport(db, auth.p, cellId, input);
      const { httpStatus, ...payload } = out;
      return sendJson(res, httpStatus ?? out.status, payload);
    }
    if (mApiCell[2] === "/op" && req.method === "POST") {
      const input = await readInput(req);
      if (!input) return sendJson(res, 400, { error: "bad-body" });
      if (!csrfOk(req, auth, input)) return sendJson(res, 403, { error: "csrf" });
      const out = store.applyOp(db, auth.p, cellId, input);
      if (out.status >= 400) return sendJson(res, out.status, { error: out.error });
      return sendJson(res, out.status, { op: out.op, cell: out.cell, replayed: out.replayed ?? false });
    }
  }

  /* ---------------- homework attachments: raw bytes in, BLOB out ----------------
   * Upload bytes first, then name the ids in an atomic add/remove. Nothing here parses multipart or
   * base64, and a failed upload leaves no op behind. The method is explicit: a wrong verb on these
   * paths is a 405, never a silent fall-through to the HTML 404. */
  const mUpload = /^\/api\/cells\/(cel_[A-Za-z0-9_]+)\/attachments$/.exec(p0);
  if (mUpload) {
    if (req.method !== "POST") {
      await attachments.drain(req);
      return sendJson(res, 405, { error: "method-not-allowed" }, { allow: "POST" });
    }
    if (!auth?.p) { await attachments.drain(req); return sendJson(res, 401, { error: "unauthenticated" }); }
    // Explicit header token, regardless of the declared content type.
    if (!headerCsrfOk(req, auth)) { await attachments.drain(req); return sendJson(res, 403, { error: "csrf" }); }
    const cellId = mUpload[1];
    if (!store.cellFor(db, auth.p, cellId)) { await attachments.drain(req); return sendJson(res, 404, { error: "not-found" }); }
    const uploadId = String(req.headers["x-upload-id"] ?? "");
    if (!OP_KEY.test(uploadId)) { await attachments.drain(req); return sendJson(res, 400, { error: "bad-upload-id" }); }
    const name = attachments.cleanFileName(url.searchParams.get("name"));
    const L = attachments.limits();
    if (!attachments.beginBuffered(L.maxBuffered)) {
      return refuseNow(req, res, 503, { error: "upload-busy" }, { "retry-after": "2" });
    }
    let buf;
    try {
      buf = await attachments.readRawBounded(req, L.maxBytes, { deadlineMs: L.deadlineMs });
    } catch (e) {
      if (e instanceof attachments.UploadTimeout) return refuseNow(req, res, 408, { error: "upload-timeout" });
      if (e instanceof attachments.UploadTooLarge) return sendJson(res, 413, { error: "too-large" });
      if (e && e.message === "aborted") return; // the client went away; nothing to answer
      throw e;
    } finally {
      attachments.endBuffered();
    }
    // Refresh the session after the await: a token revoked while the body was in flight, or a
    // membership changed to another subgroup, is re-read here rather than trusted from before the
    // buffering. Everything below is synchronous up to the insert.
    const fresh = store.authenticate(db, auth.token);
    if (!fresh) return sendJson(res, 401, { error: "unauthenticated" });
    if (!store.cellFor(db, fresh, cellId)) return sendJson(res, 404, { error: "not-found" });
    if (!buf.length) return sendJson(res, 400, { error: "empty-file" });
    const out = attachments.createAttachment(db, {
      classId: fresh.class_id, cellId, participantId: fresh.id, uploadId, name, bytes: buf,
    });
    if (out.status >= 400) {
      return sendJson(res, out.status, out.scope ? { error: out.error, scope: out.scope } : { error: out.error });
    }
    try { attachments.cleanupStaging(db); } catch {}
    return sendJson(res, out.status, { attachment: out.attachment });
  }

  const mAttachment = /^\/api\/attachments\/([A-Za-z0-9_]+)$/.exec(p0);
  if (mAttachment) {
    if (req.method !== "GET") {
      await attachments.drain(req);
      return sendJson(res, 405, { error: "method-not-allowed" }, { allow: "GET" });
    }
    if (!auth?.p) return sendJson(res, 401, { error: "unauthenticated" });
    // Authorised by the fold, not by the bytes existing: cross-class, other-subgroup, held, removed
    // and retracted files are all the same 404.
    const out = store.attachmentAccess(db, auth.p, mAttachment[1]);
    if (out.status !== 200) return sendJson(res, 404, { error: "not-found" });
    // A BLOB read holds the whole file in memory. Reserve its declared size before reading and
    // release exactly once when the response closes, so a few concurrent large downloads cannot
    // exhaust the host (small images run in parallel as before).
    const slot = attachments.reserveDownload(out.attachment.size);
    if (!slot) return sendJson(res, 503, { error: "download-busy" }, { "retry-after": "1" });
    let released = false;
    const release = () => { if (released) return; released = true; slot.release(); };
    res.once("finish", release);
    res.once("close", release);
    try {
      const bytes = attachments.getBytes(db, out.attachment.id);
      if (!bytes) { release(); return sendJson(res, 404, { error: "not-found" }); }
      return send(res, 200, bytes, {
        "content-type": out.attachment.content_type,
        "content-disposition": attachments.contentDisposition(out.attachment.name, out.attachment.safe_type),
        "cache-control": "private, no-store",
        "content-security-policy": "default-src 'none'; sandbox",
        "cross-origin-resource-policy": "same-origin",
      });
    } catch (e) {
      release();
      throw e;
    }
  }

  // UI edits reuse existing operations, committed together so a failed replacement never loses text.
  if ((p0 === "/api/ops/atomic" || p0 === "/api/timetable/batch") && req.method === "POST") {
    if (!auth?.p) return sendJson(res, 401, { error: "unauthenticated" });
    const input = await readInput(req);
    if (!input) return sendJson(res, 400, { error: "bad-body" });
    if (!csrfOk(req, auth, input)) return sendJson(res, 403, { error: "csrf" });
    if (!Array.isArray(input.ops) || (!input.ops.length && !(p0 === '/api/timetable/batch' && input.recurring)) || input.ops.length > 50) return sendJson(res, 400, {error:'bad-batch'});
    const timetable = p0 === '/api/timetable/batch';
    // Other timetable verbs have no place in the day editor.
    if (timetable && input.ops.some(o => !['claim','amend'].includes(o?.kind))) return sendJson(res,400,{error:'bad-kind'});
    db.exec('SAVEPOINT ui_batch');
    try {
      const results = [], saved = [];
      // A day draft must not silently replace a timetable changed by another classmate.
      if (timetable) for (const o of input.ops) {
        if (o.kind !== 'amend' || o.expectedHeads === undefined) continue;
        if (db.prepare('SELECT 1 FROM journal WHERE participant_id = ? AND op_key = ?').get(auth.p.id, String(o.opId ?? ''))) continue;
        const current = day2.cellViewFull(db, auth.p, String(o.cellId ?? ''));
        if (!current || current.lesson?.lessonId !== o.lineageId) {
          db.exec('ROLLBACK TO ui_batch; RELEASE ui_batch');
          return sendJson(res,404,{error:'not-found'});
        }
        const actual = (current.occurrence?.versions ?? []).filter(v => v.head && v.live).map(v => v.seq).filter(Boolean).sort((a,b)=>a-b);
        const expected = Array.isArray(o.expectedHeads) ? [...o.expectedHeads].sort((a,b)=>a-b) : null;
        if (JSON.stringify(actual) !== JSON.stringify(expected)) {
          db.exec('ROLLBACK TO ui_batch; RELEASE ui_batch');
          return sendJson(res,409,{error:'stale-timetable'});
        }
      }
      // One server-derived reuse snapshot for the whole savepoint, taken before the first write:
      // remove-old + add-new keeps files that the batch itself is about to unpublish.
      const allowedAttachmentIds = timetable ? null : store.attachmentReuseSet(db, auth.p, input.ops);
      // Apply existing-lesson changes before claims, so a newly inserted lesson can use a
      // slot vacated by this same batch. Keep amendment order and response order intact.
      const order = input.ops.map((_, i) => i);
      if (timetable) order.sort((a, b) => Number(input.ops[a].kind === 'claim') - Number(input.ops[b].kind === 'claim'));
      for (const i of order) {
        const o = input.ops[i];
        const out = timetable ? tt.applyStatement(db,auth.p,o,{ removeCanceled: true }) : store.applyOp(db,auth.p,String(o?.cellId ?? ''),o,{ allowedAttachmentIds });
        if (out.status >= 400) {
          db.exec('ROLLBACK TO ui_batch; RELEASE ui_batch');
          return sendJson(res,out.status,{error:out.error,opId:o?.opId});
        }
        results[i] = {opId:o.opId,replayed:out.replayed ?? false};
        if (!timetable && !out.replayed) saved.push({cellId:o.cellId,kind:o.kind,seq:out.op?.seq});
      }
      if (!timetable && saved.length === 2 && saved[0].cellId === saved[1].cellId) {
        homework.rememberReplacement(db,saved.find(x=>x.kind==='add')?.seq,saved.find(x=>x.kind==='remove')?.seq);
      }
      const recurring = timetable && input.recurring ? saveWeekdayDefault(db,auth.p,input.recurring,today) : null;
      db.exec('RELEASE ui_batch');
      return sendJson(res,200,{ok:true,results,...(recurring ? {recurring} : {})});
    } catch (e) {
      db.exec('ROLLBACK TO ui_batch; RELEASE ui_batch');
      if (e.code && Number.isInteger(e.status)) return sendJson(res,e.status,{error:e.code});
      throw e;
    }
  }

  if (p0 === "/api/ops" && req.method === "POST") {
    if (!auth?.p) return sendJson(res, 401, { error: "unauthenticated" });
    const input = await readInput(req);
    if (!input) return sendJson(res, 400, { error: "bad-body" });
    if (!csrfOk(req, auth, input)) return sendJson(res, 403, { error: "csrf" });
    const out = store.applyBatch(db, auth.p, input.ops);
    if (out.status >= 400) return sendJson(res, out.status, { error: out.error });
    return sendJson(res, 200, { results: out.results });
  }

  /* ---- timetable statements ---- */
  if ((p0 === "/api/timetable" || p0 === "/api/patterns") && req.method === "POST") {
    if (!auth?.p) return sendJson(res, 401, { error: "unauthenticated" });
    const input = await readInput(req);
    if (!input) return sendJson(res, 400, { error: "bad-body" });
    if (!csrfOk(req, auth, input)) return sendJson(res, 403, { error: "csrf" });
    const body = p0 === "/api/patterns" ? { ...input, kind: "pattern" } : input;
    const out = tt.applyStatement(db, auth.p, body);
    return sendJson(res, out.status, out.status < 400 ? out : statementError(out));
  }

  if (p0 === "/api/patterns" && req.method === "GET") {
    if (!auth?.p) return sendJson(res, 401, { error: "unauthenticated" });
    return sendJson(res, 200, { patterns: tt.listPatterns(db, auth.p.class_id) });
  }

  if (p0 === "/api/timetable/history" && req.method === "GET") {
    if (!auth?.p) return sendJson(res, 401, { error: "unauthenticated" });
    return sendJson(res, 200, tt.timetableHistory(db, auth.p.class_id, { limit: url.searchParams.get("limit") ?? 50, before: beforeOf(url) }));
  }

  /* ---- witnesses (official observations) ---- */
  if (p0 === "/api/witnesses" && req.method === "POST") {
    if (!auth?.p) return sendJson(res, 401, { error: "unauthenticated" });
    const input = await readInput(req);
    if (!input) return sendJson(res, 400, { error: "bad-body" });
    if (!csrfOk(req, auth, input)) return sendJson(res, 403, { error: "csrf" });
    const out = wit.importWitness(db, auth.p, input);
    return sendJson(res, out.status, out.status < 400 ? out : statementError(out));
  }
  if (p0 === "/api/witnesses" && req.method === "GET") {
    if (!auth?.p) return sendJson(res, 401, { error: "unauthenticated" });
    return sendJson(res, 200, { witnesses: wit.listWitnesses(db, auth.p.class_id, url.searchParams.get("limit") ?? 20) });
  }
  const mWit = /^\/api\/witnesses\/([^/]+)\/(.+)$/.exec(p0);
  if (mWit && req.method === "GET") {
    if (!auth?.p) return sendJson(res, 401, { error: "unauthenticated" });
    const out = wit.witnessDetail(db, auth.p, decodeURIComponent(mWit[1]), decodeURIComponent(mWit[2]));
    if (!out) return sendJson(res, 404, { error: "not-found" });
    return sendJson(res, 200, out);
  }

  /* ---- review queue ---- */
  if (p0 === "/api/review" && req.method === "GET") {
    if (!auth?.p) return sendJson(res, 401, { error: "unauthenticated" });
    return sendJson(res, 200, { items: wit.reviewForViewer(db, auth.p, { limit: url.searchParams.get("limit") ?? 50 }) });
  }
  if ((p0 === "/api/review/anchor" || p0 === "/api/review/adopt") && req.method === "POST") {
    if (!auth?.p) return sendJson(res, 401, { error: "unauthenticated" });
    const input = await readInput(req);
    if (!input) return sendJson(res, 400, { error: "bad-body" });
    if (!csrfOk(req, auth, input)) return sendJson(res, 403, { error: "csrf" });
    const out = tt.applyStatement(db, auth.p, { ...input, kind: p0.endsWith("/anchor") ? "anchor" : "adopt" });
    return sendJson(res, out.status, out.status < 400 ? out : statementError(out));
  }

  /* ---- participant-scoped homework review ---- */
  const reviewCell = /^\/api\/cells\/(cel_[A-Za-z0-9_]+)\/(homework-review|homework-report)$/.exec(p0);
  const reviewReply = /^\/api\/homework\/inbox\/(hwm_[A-Za-z0-9_-]+)$/.exec(p0);
  if (reviewCell || reviewReply || p0 === '/api/homework/inbox') {
    if (!auth?.p) return sendJson(res,401,{error:'unauthenticated'});
    if (!homeworkActive) return sendJson(res,404,{error:'not-found'});
    res.setHeader('Cache-Control','private, no-store');
    const reply = (result) => { const {status,...body}=result; return sendJson(res,status,body); };
    if (p0 === '/api/homework/inbox' && req.method === 'GET') return sendJson(res,200,homework.inbox(db,auth.p));
    if (reviewCell?.[2] === 'homework-review' && req.method === 'GET') return reply(homework.reviewDetail(db,auth.p,reviewCell[1]));
    if ((reviewReply || reviewCell?.[2] === 'homework-report') && req.method === 'POST') {
      if (!headerCsrfOk(req,auth)) return sendJson(res,403,{error:'csrf'});
      if (!String(req.headers['content-type']??'').startsWith('application/json')) return sendJson(res,415,{error:'unsupported-media-type'});
      const input=await readInput(req);
      if(!input || typeof input!=='object' || Array.isArray(input)) return sendJson(res,400,{error:'bad-body'});
      return reply(reviewReply ? homework.respond(db,auth.p,reviewReply[1],input) : homework.reportHomework(db,auth.p,reviewCell[1],input));
    }
    return sendJson(res,404,{error:'not-found'});
  }

  /* ---- reports (the reporter's own view) ---- */
  if (p0 === "/api/reports/mine" && req.method === "GET") {
    if (!auth?.p) return sendJson(res, 401, { error: "unauthenticated" });
    return sendJson(res, 200, mod.myReports(db, auth.p));
  }
  const mWithdraw = /^\/api\/reports\/(\d+)\/withdraw$/.exec(p0);
  if (mWithdraw && req.method === "POST") {
    if (!auth?.p) return sendJson(res, 401, { error: "unauthenticated" });
    const input = await readInput(req);
    if (!input) return sendJson(res, 400, { error: "bad-body" });
    if (!csrfOk(req, auth, input)) return sendJson(res, 403, { error: "csrf" });
    const out = mod.withdrawReport(db, auth.p, mWithdraw[1], input);
    return sendJson(res, out.status, out);
  }

  /* ---- steward interface ---- */
  if (p0 === "/api/moderation/queue" && req.method === "GET") {
    if (!stewardOf(auth)) return sendJson(res, 404, { error: "not-found" });
    return sendJson(res, 200, mod.queueForSteward(db, auth.p, { limit: url.searchParams.get("limit") ?? 100 }));
  }
  if (p0 === "/api/moderation/log" && req.method === "GET") {
    if (!stewardOf(auth)) return sendJson(res, 404, { error: "not-found" });
    return sendJson(res, 200, mod.moderationLog(db, auth.p, { limit: url.searchParams.get("limit") ?? 100 }));
  }
  if (p0.startsWith("/api/moderation/") && req.method === "POST") {
    if (!stewardOf(auth)) return sendJson(res, 404, { error: "not-found" });
    const input = await readInput(req);
    if (!input) return sendJson(res, 400, { error: "bad-body" });
    if (!csrfOk(req, auth, input)) return sendJson(res, 403, { error: "csrf" });
    const act = p0.slice("/api/moderation/".length);
    const out = act === "hold" ? mod.hold(db, auth.p, input)
      : act === "release" ? mod.release(db, auth.p, input)
      : act === "close" ? mod.closeReport(db, auth.p, input)
      : act === "reopen" ? mod.reopenReport(db, auth.p, input)
      : null;
    if (!out) return sendJson(res, 404, { error: "not-found" });
    return sendJson(res, out.status, out);
  }

  /* ---- operator break-glass: restore only, audited, never suppress ---- */
  if (p0.startsWith("/api/operator/")) {
    if (!operatorOk(req)) return sendJson(res, 404, { error: "not-found" });
    if (p0 === "/api/operator/roles" && req.method === "GET") {
      const classId = String(url.searchParams.get("classId") ?? "");
      if (!classId) return sendJson(res, 400, { error: "bad-class" });
      return sendJson(res, 200, { classId, roles: roles.rolesForClass(db, classId), stewards: roles.stewardsOf(db, classId) });
    }
    if (p0 === "/api/operator/roles" && req.method === "POST") {
      const input = await readInput(req);
      if (!input) return sendJson(res, 400, { error: "bad-body" });
      const out = roles.applyRoleEvent(db, {
        classId: String(input.classId ?? ""), participantId: String(input.participantId ?? ""),
        role: "steward", kind: String(input.kind ?? ""), actor: "operator",
        reason: input.reason ?? null, opKey: String(input.opId ?? "") || newId("or_"),
      });
      return sendJson(res, out.status, out);
    }
    if (p0 === "/api/operator/coverage" && req.method === "GET") {
      const classId = String(url.searchParams.get("classId") ?? "");
      if (!classId) return sendJson(res, 400, { error: "bad-class" });
      return sendJson(res, 200, mod.coverage(db, classId));
    }
    if (p0 === "/api/operator/restore" && req.method === "POST") {
      const input = await readInput(req);
      if (!input) return sendJson(res, 400, { error: "bad-body" });
      const out = mod.operatorRestore(db, String(input.classId ?? "") || null, {
        holdSeq: input.holdSeq, opKey: String(input.opId ?? ""), reason: input.reason ?? null,
      });
      return sendJson(res, out.status, out);
    }
    return sendJson(res, 404, { error: "not-found" });
  }

  /* ---- moderation pages and no-JS forms ---- */
  if (p0 === "/reports" && req.method === "GET") {
    if (!stewardOf(auth)) return sendHtml(res, 404, render.errorPage({ status: 404, title: "Not found", detail: "No such page." }));
    return sendHtml(res, 200, render.reportsPage({
      p: auth.p, queue: mod.queueForSteward(db, auth.p, { limit: 100 }),
      log: mod.moderationLog(db, auth.p, { limit: 100 }), csrf,
      flashCode: url.searchParams.get("m"),
    }));
  }
  if (p0 === "/reports/mine" && req.method === "GET") {
    if (!auth?.p) return sendHtml(res, 401, render.errorPage({ status: 401, title: "Join a class first", detail: "This page belongs to a class." }));
    return sendHtml(res, 200, render.myReportsPage({ p: auth.p, mine: mod.myReports(db, auth.p), csrf, flashCode: url.searchParams.get("m") }));
  }
  if (p0.startsWith("/reports/") && req.method === "POST") {
    if (!stewardOf(auth) && p0 !== "/reports/withdraw") {
      return sendHtml(res, 404, render.errorPage({ status: 404, title: "Not found", detail: "No such page." }));
    }
    const input = await readInput(req);
    if (!input) return sendHtml(res, 400, render.errorPage({ status: 400, title: "Bad request", detail: "Empty form.", p: auth?.p }));
    if (!csrfOk(req, auth ?? { via: "none" }, input)) {
      return sendHtml(res, 403, render.errorPage({ status: 403, title: "Blocked", detail: "Missing or wrong session token.", p: auth?.p }));
    }
    const act = p0.slice("/reports/".length);
    if (act === "withdraw") {
      const out = mod.withdrawReport(db, auth.p, input.reportId, input);
      return redirect(res, (out.status < 400 ? "/reports/mine?m=withdrew" : "/reports/mine?m=bad"));
    }
    const out = act === "hold" ? mod.hold(db, auth.p, input)
      : act === "release" ? mod.release(db, auth.p, input)
      : act === "close" ? mod.closeReport(db, auth.p, input)
      : act === "reopen" ? mod.reopenReport(db, auth.p, input)
      : null;
    if (!out) return redirect(res, "/reports?m=bad");
    const code = out.status < 400
      ? (act === "hold" ? (out.held ? "held" : "heldnone")
        : act === "release" ? "released"
        : act === "close" ? "closed" : "reopened")
      : out.status === 409 ? (out.error === "self-review" ? "self" : out.error === "target-gone" ? "gone" : "bad")
      : out.status === 429 ? "limited" : "bad";
    return redirect(res, "/reports?m=" + code);
  }

  /* ---------------- pages ---------------- */
  if (p0 === "/timetable" && req.method === "GET") {
    if (!auth?.p) return sendHtml(res, 401, render.errorPage({ status: 401, title: "Join a class first", detail: "This page belongs to a class." }));
    return sendHtml(res, 200, render.timetablePage({
      p: auth.p, patterns: tt.listPatterns(db, auth.p.class_id),
      regular: regularTimetable(db, auth.p),
      history: tt.timetableHistory(db, auth.p.class_id, { limit: 60 }), csrf, today,
      flashCode: url.searchParams.get("m"),
    }));
  }
  if (p0 === "/timetable/create" && req.method === "POST") {
    if (!auth?.p) return sendHtml(res, 401, render.errorPage({ status: 401, title: "Join a class first", detail: "This page belongs to a class." }));
    const input = await readInput(req);
    if (!input || !csrfOk(req, auth, input)) return redirect(res, "/timetable?m=bad");
    const parsed = parseSlotLines(input.slots);
    if (parsed.bad.length) return redirect(res, "/timetable?m=badslots&n=" + parsed.bad.length);
    if (!parsed.slots.length) return redirect(res, "/timetable?m=noslots");
    const out = tt.applyStatement(db, auth.p, {
      kind: "pattern", opId: String(input.opId ?? "") || newId("f_"),
      from: input.from, to: input.to, periodDays: Number(input.periodDays ?? 7),
      parityAnchor: input.parityAnchor || null, note: input.note || null,
      supersede: input.supersede === "on", overwrite: input.overwrite === "on",
      slots: parsed.slots,
    });
    const code = out.status < 400 ? "pattern" : out.error === "slot-conflict" ? "slot" : out.error === "pattern-overlap" ? "overlap" : "bad";
    return redirect(res, "/timetable?m=" + code);
  }
  if (p0 === "/lessons/add" && req.method === "POST") {
    if (!auth?.p) return sendHtml(res, 401, render.errorPage({ status: 401, title: "Join a class first", detail: "This page belongs to a class." }));
    const input = await readInput(req);
    if (!input || !csrfOk(req, auth, input)) return redirect(res, "/timetable?m=bad");
    const out = tt.applyStatement(db, auth.p, {
      kind: "claim", opId: String(input.opId ?? "") || newId("f_"),
      date: String(input.date ?? today), startTime: String(input.startTime ?? ""),
      subject: String(input.subject ?? ""), group: String(input.group ?? ""),
    });
    const date = String(input.date ?? today);
    if (out.status >= 400) return redirect(res, "/day/" + date + "?m=" + (out.error === "slot-taken" ? "slot" : "bad"));
    return redirect(res, "/day/" + date + "?m=addedlesson#c_" + out.cellId);
  }
  if (p0 === "/review" && req.method === "GET") {
    if (!auth?.p) return sendHtml(res, 401, render.errorPage({ status: 401, title: "Join a class first", detail: "This page belongs to a class." }));
    return sendHtml(res, 200, render.reviewPage({
      p: auth.p, items: wit.reviewForViewer(db, auth.p, { limit: 100 }), csrf,
      flashCode: url.searchParams.get("m"),
    }));
  }
  if ((p0 === "/review/link" || p0 === "/review/adopt") && req.method === "POST") {
    if (!auth?.p) return sendHtml(res, 401, render.errorPage({ status: 401, title: "Join a class first", detail: "This page belongs to a class." }));
    const input = await readInput(req);
    if (!input || !csrfOk(req, auth, input)) return redirect(res, "/review?m=bad");
    const kind = p0.endsWith("/adopt") ? "adopt" : "anchor";
    const out = tt.applyStatement(db, auth.p, {
      kind, opId: String(input.opId ?? "") || newId("f_"),
      witnessSeq: Number(input.witnessSeq), itemKey: String(input.itemKey ?? ""),
      lineageId: input.lineageId ? String(input.lineageId) : undefined,
    });
    return redirect(res, "/review?m=" + (out.status < 400 ? (kind === "adopt" ? "adopted" : "linked") : "bad"));
  }
  if (p0 === "/import" && req.method === "GET") {
    if (!auth?.p) return sendHtml(res, 401, render.errorPage({ status: 401, title: "Join a class first", detail: "This page belongs to a class." }));
    return sendHtml(res, 200, render.importPage({
      p: auth.p, witnesses: wit.listWitnesses(db, auth.p.class_id, 30), csrf, today,
      flashCode: url.searchParams.get("m"),
    }));
  }
  if (p0 === "/import" && req.method === "POST") {
    if (!auth?.p) return sendHtml(res, 401, render.errorPage({ status: 401, title: "Join a class first", detail: "This page belongs to a class." }));
    const input = await readInput(req);
    if (!input || !csrfOk(req, auth, input)) return redirect(res, "/import?m=bad");
    let items = [];
    try { items = JSON.parse(String(input.items ?? "[]")); } catch { return redirect(res, "/import?m=json"); }
    const dates = String(input.dates ?? "").split(/[\s,]+/).filter(Boolean);
    const out = wit.importWitness(db, auth.p, {
      source: input.source, witnessId: input.witnessId, observedAt: input.observedAt,
      status: input.status ?? "complete", dates: dates.length ? dates : undefined, items,
    });
    const code = out.status < 400 ? "imported" : out.status === 409 ? "dupe" : "bad";
    return redirect(res, "/import?m=" + code + "&w=" + encodeURIComponent(String(input.witnessId ?? "")));
  }

  if (isApi) return sendJson(res, 404, { error: "not-found" });
  return sendHtml(res, 404, render.errorPage({ status: 404, title: "Not found", detail: "No such page.", p: auth?.p }));
}

const server = http.createServer((req, res) => {
  route(req, res).catch((err) => {
    if (err instanceof TooLarge) {
      if (String(req.url).startsWith("/api/")) return sendJson(res, 413, { error: "too-large" });
      return sendHtml(res, 413, render.errorPage({ status: 413, title: "Too large", detail: "That request was too big." }));
    }
    log("ERROR", "request failed");
    try {
      if (String(req.url).startsWith("/api/")) sendJson(res, 500, { error: "server-error" });
      else sendHtml(res, 500, render.errorPage({ status: 500, title: "Something went wrong", detail: "Try again." }));
    } catch {}
  });
});

server.listen(PORT, HOST, () => log("diary on http://" + HOST + ":" + PORT + "  db=" + dbPath()));
for (const sig of ["SIGTERM", "SIGINT"]) {
  process.on(sig, () => { clearInterval(homeworkTimer); server.close(async () => {
    await hostedAuth.close();
    if (homeworkRun) await Promise.race([homeworkRun,new Promise(resolve=>setTimeout(resolve,1500))]);
    try { db.close(); } catch {} process.exit(0);
  }); });
}
