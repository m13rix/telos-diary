/**
 * The human side of candidate C.
 *
 *   GET/POST /connect              enter the short code; review the *registered* app, scopes, TTL
 *   POST /connect/decide           approve or deny. Approval binds the request to the signed-in human.
 *   GET /programs                  tokens acting for me (and, for a steward, for my track)
 *   POST /programs/revoke          stop a token now
 *   POST /programs/withdraw        undo the live lines this token got adopted
 *   POST /programs/rule            set a bounded, expiring auto-adoption rule (default: off)
 *   POST /programs/proposals/adopt | decline
 *
 * These pages are browser-only: HttpOnly session cookie + derived CSRF. No page ever renders a
 * secret. A developer token cannot open them (its bearer is not a session), and an operator without a
 * signed-in human cannot approve anything.
 */
import { esc } from "./util.mjs";
import { sendHtml, sendJson, redirect, readInput, csrfOk } from "./http.mjs";
import * as roles from "./roles.mjs";
import {
  enrollmentByCode, decideEnrollment, tokenRowsForViewer, proposalInbox, adoptProposal,
  declineProposal, revokeFromBrowser, withdrawWrites, setRule, auditForViewer, tokenRow, proposalRow,
} from "./devapi_c.mjs";

const SCOPE_TEXT = {
  read: "read the class board: homework lines, history, dates and timetable on your track",
  propose: "suggest homework and timetable changes. A suggestion is private until you or a steward adopts it, or until a rule you set adopts it",
  "key:manage": "create narrower child tokens and revoke/rotate them",
};

const fmt = (ms) => {
  if (!ms) return "—";
  const d = new Date(Number(ms));
  const pad = (n) => String(n).padStart(2, "0");
  return d.getFullYear() + "-" + pad(d.getMonth() + 1) + "-" + pad(d.getDate()) + " " + pad(d.getHours()) + ":" + pad(d.getMinutes());
};

function shell({ title, p, csrf, body }) {
  return "<!doctype html><html lang='en'><head><meta charset='utf-8'>" +
    "<meta name='viewport' content='width=device-width, initial-scale=1'>" +
    "<title>" + esc(title) + "</title><link rel='stylesheet' href='/static/app.css'></head><body>" +
    "<a class='skip' href='#main'>Skip to content</a>" +
    "<header class='top'><a class='brand' href='/'>Diary</a>" +
    (p ? "<nav class='topnav'><a href='/timetable'>Timetable</a><a href='/programs'>Programs</a></nav>" : "") +
    (p ? "<span class='who'>" + esc(p.name) + " · " + esc(p.class_name) + "</span>" +
      "<form method='post' action='/signout' class='inline'><input type='hidden' name='csrf' value='" + esc(csrf) +
      "'><button class='ghost' type='submit'>Sign out</button></form>" : "") +
    "</header><main id='main'>" + body + "</main></body></html>";
}

function notice({ title, detail, p, csrf }) {
  return shell({ title, p, csrf, body: "<h1>" + esc(title) + "</h1><p class='lede'>" + esc(detail) + "</p><p><a href='/programs'>Programs</a> · <a href='/'>Diary</a></p>" });
}

const FLASH = {
  approved: "Approved. The program can collect its token once. It can read and propose; it cannot publish without you.",
  denied: "Denied. No token was issued.",
  revoked: "Revoked. The next request from that program is refused.",
  withdrawn: "Withdrawn: the program's live lines were undone through the ordinary undo.",
  rule: "Rule saved. It is bounded and expires; turn it off here at any time.",
  adopted: "Adopted. The line is on the board as your action, labelled with the program that proposed it.",
  declined: "Declined. Nothing was published.",
  throttled: "Too many code attempts. Wait a minute.",
};

function scopesList(scopes) {
  return "<ul class='history'>" + scopes.map((s) => "<li><strong>" + esc(s) + "</strong> — " + esc(SCOPE_TEXT[s] ?? s) + "</li>").join("") + "</ul>";
}

function connectForm({ p, csrf, flash }) {
  return shell({
    title: "Connect a program", p, csrf,
    body: "<h1>Connect a program</h1>" +
      "<p class='lede'>A program asked to act for a person in this diary. Type the short code it showed you. " +
      "Nothing is shared until you review the request and approve it, and the program can never publish a line without you.</p>" +
      (flash ? "<p class='flash'>" + esc(FLASH[flash] ?? flash) + "</p>" : "") +
      "<form method='post' action='/connect' class='join'>" +
      "<input type='hidden' name='csrf' value='" + esc(csrf) + "'>" +
      "<label for='code'>Code from the program</label>" +
      "<input id='code' name='code' inputmode='latin' autocomplete='one-time-code' placeholder='ABCD-2345' required maxlength='12'>" +
      "<button type='submit'>Check the code</button></form>" +
      "<p class='fine'>A code is valid for 10 minutes and can be used once. Never approve a request you did not expect.</p>",
  });
}

function confirmPage({ p, csrf, row, clientName, classLabel }) {
  return shell({
    title: "Approve this program?", p, csrf,
    body: "<h1>Approve this program?</h1>" +
      "<div class='card'>" +
      "<p class='state'>Program: <strong>" + esc(clientName ?? row.client_id) + "</strong></p>" +
      "<p>It will act for <strong>you</strong> in <strong>" + esc(classLabel ?? p.class_name) + "</strong>." +
      " The request did not name a pupil or a class; your approval is what binds it to you.</p>" +
      "<p>It asks for these powers:</p>" + scopesList(JSON.parse(row.scopes)) +
      "<p class='fine'>It can read the board and submit private suggestions. It cannot publish a line, " +
      "withhold a classmate's words, read reports or notes, or touch the official diary. " +
      "Suggestions stay private to you and your track stewards until you adopt them, or until a bounded rule you set does. " +
      "The token lasts " + Math.round(Number(row.ttl_ms) / 86400000) + " day(s), then expires, and you can revoke it here at any time.</p></div>" +
      "<form method='post' action='/connect/decide' class='quick'>" +
      "<input type='hidden' name='csrf' value='" + esc(csrf) + "'>" +
      "<input type='hidden' name='code' value='" + esc(row.__code ?? "") + "'>" +
      "<button type='submit' name='decision' value='approve'>Approve</button>" +
      "<button type='submit' name='decision' value='deny' class='ghost'>Deny</button></form>",
  });
}

function ruleForm({ token, csrf }) {
  const rule = token.rule;
  const kinds = new Set(rule ? (Array.isArray(rule.kinds) ? rule.kinds : JSON.parse(rule.kinds)) : []);
  const kindBox = (k) => "<label class='inline'><input type='checkbox' name='kind' value='" + k + "'" +
    (kinds.has(k) ? " checked" : "") + "> " + k + "</label>";
  return "<details class='rule'><summary>Standing rule (default: off)</summary>" +
    "<form method='post' action='/programs/rule' class='stack'>" +
    "<input type='hidden' name='csrf' value='" + esc(csrf) + "'>" +
    "<input type='hidden' name='tokenId' value='" + esc(token.id) + "'>" +
    "<label class='inline'><input type='checkbox' name='enabled' value='1'" + (rule ? " checked" : "") + "> enable auto-adoption</label>" +
    "<p class='fine'>Only additive kinds. Corrections and deletions always need a click:</p>" + ["add", "none", "unknown"].map(kindBox).join(" ") +
    "<label>Max per day <input type='number' name='maxPerDay' min='1' max='20' value='" + esc(rule?.maxPerDay ?? 5) + "'></label>" +
    "<label>Days <input type='number' name='days' min='1' max='7' value='1'></label>" +
    "<button type='submit' class='ghost'>Save rule</button></form></details>";
}

function programsPage({ p, csrf, rows, inbox, flash, isSteward, activity }) {
  const mine = rows.filter((r) => r.mine);
  const theirs = rows.filter((r) => !r.mine);
  const rowHtml = (r) => {
    const canRevoke = r.status === "live" || r.status === "not-collected" || r.status === "suspended" || r.status === "approved";
    return "<li data-token='" + esc(r.id) + "'>" +
      "<strong>" + esc(r.name) + "</strong> " +
      "<span class='entry-meta'>· " + esc(r.clientName ?? r.clientId) + " · " + esc(r.subjectName ?? "") + " · " + esc(r.status) +
      " · expires " + esc(fmt(r.expiresAt)) + " · last used " + esc(fmt(r.lastUsedAt)) +
      " · " + r.pending + " pending · " + r.adopted + " adopted</span>" +
      "<p class='fine'>" + esc(r.scopes.join(", ")) + " · owned by " + esc(r.subjectName ?? "?") + "</p>" +
      (canRevoke ? "<form method='post' action='/programs/revoke' class='inline'>" +
        "<input type='hidden' name='csrf' value='" + esc(csrf) + "'>" +
        "<input type='hidden' name='tokenId' value='" + esc(r.id) + "'>" +
        "<button type='submit' class='ghost'>Revoke now</button></form>" : "") +
      (r.adopted > 0 ? "<form method='post' action='/programs/withdraw' class='inline'>" +
        "<input type='hidden' name='csrf' value='" + esc(csrf) + "'>" +
        "<input type='hidden' name='tokenId' value='" + esc(r.id) + "'>" +
        "<button type='submit' class='ghost'>Undo its adopted lines</button></form>" : "") +
      (r.mine ? ruleForm({ token: r, csrf }) : "") +
      "</li>";
  };
  const inboxHtml = inbox.length
    ? "<h2>Suggestions waiting for a human</h2><p class='fine'>Private to the pupil and their track stewards. Adopting publishes the line as the human's own action, labelled with the program.</p><ul class='history'>" +
      inbox.map((q) => "<li data-proposal='" + esc(q.id) + "'>" +
        "<strong>" + esc(q.origin) + "</strong> for <strong>" + esc(q.subjectName ?? "?") + "</strong> · " + esc(q.kind) +
        (q.text ? ": “" + esc(q.text) + "”" : "") +
        "<span class='entry-meta'> · " + esc(fmt(q.createdAt)) + " · " + esc(q.status) + (q.error ? " · " + esc(q.error) : "") + "</span>" +
        "<form method='post' action='/programs/proposals/adopt' class='inline'>" +
        "<input type='hidden' name='csrf' value='" + esc(csrf) + "'><input type='hidden' name='proposalId' value='" + esc(q.id) + "'>" +
        "<button type='submit'>Adopt</button></form>" +
        "<form method='post' action='/programs/proposals/decline' class='inline'>" +
        "<input type='hidden' name='csrf' value='" + esc(csrf) + "'><input type='hidden' name='proposalId' value='" + esc(q.id) + "'>" +
        "<button type='submit' class='ghost'>Decline</button></form></li>").join("") + "</ul>"
    : "<h2>Suggestions waiting for a human</h2><p class='fine'>None.</p>";
  const activityHtml = activity.length
    ? "<h2>Recent machine requests</h2><p class='fine'>Content-free: method, route template, status, proposal id. Never a text, a note or a reason.</p><ul class='history'>" +
      activity.map((a) => "<li><span class='entry-meta'>" + esc(fmt(a.at)) + " · " + esc(a.method) + " " + esc(a.route) + " · " + esc(String(a.status)) + " " + esc(a.outcome) +
        (a.proposalId ? " · " + esc(a.proposalId) : "") + "</span></li>").join("") + "</ul>"
    : "";
  return shell({
    title: "Programs", p, csrf,
    body: "<h1>Programs</h1>" +
      "<p class='lede'>Every program that can act for a person in this diary. Each one was approved by the human it acts for, " +
      "can read and <strong>propose</strong>, and cannot publish a line without a human adoption or a bounded rule that human set. " +
      "No program can withhold a classmate's words, see reports or notes, or read the official diary.</p>" +
      (flash ? "<p class='flash'>" + esc(FLASH[flash] ?? flash) + "</p>" : "") +
      inboxHtml +
      "<h2>Acting for you</h2>" +
      (mine.length ? "<ul class='history'>" + mine.map(rowHtml).join("") + "</ul>" : "<p class='fine'>None.</p>") +
      (isSteward ? "<h2>Acting for pupils on your track</h2>" +
        (theirs.length ? "<ul class='history'>" + theirs.map(rowHtml).join("") + "</ul>" : "<p class='fine'>None.</p>") : "") +
      activityHtml +
      "<p class='fine'><a href='/connect'>Connect a program with a code</a></p>",
  });
}

export async function handlePage(req, res, url, db, auth, csrf) {
  const p0 = url.pathname;
  const wantsJson = String(req.headers.accept ?? "").includes("application/json");
  const p = auth?.p ?? null;
  const flash = url.searchParams.get("m") ?? "";

  if (!p || auth?.via !== "cookie") {
    return sendHtml(res, 401, notice({
      title: "Join a class first",
      detail: "This page belongs to a class. Join with your class code, then come back.", p: null, csrf: "",
    }));
  }

  if (p0 === "/connect" && req.method === "GET") {
    return sendHtml(res, 200, connectForm({ p, csrf, flash }));
  }

  if (p0 === "/connect" && req.method === "POST") {
    const input = await readInput(req);
    if (!csrfOk(req, auth, input)) return sendHtml(res, 403, notice({ title: "Blocked", detail: "Missing or wrong session token.", p, csrf }));
    const lim = bumpLocal(db, "uc:" + p.id, 60000, 10);
    if (!lim.ok) return sendHtml(res, 429, notice({ title: "Too many attempts", detail: FLASH.throttled, p, csrf }));
    const row = enrollmentByCode(db, input.code);
    if (!row) return sendHtml(res, 404, notice({ title: "No such code", detail: "The code is unknown, already used, or expired. Ask the program for a new one.", p, csrf }));
    if (Number(row.expires_at) < Date.now()) return sendHtml(res, 410, notice({ title: "Code expired", detail: "Ask the program for a new code.", p, csrf }));
    if (row.status !== "pending") return sendHtml(res, 409, notice({ title: "Already decided", detail: "That code has already been approved or denied.", p, csrf }));
    const client = db.prepare("SELECT name, disabled_at FROM dev_clients WHERE id = ?").get(row.client_id);
    if (!client || client.disabled_at) return sendHtml(res, 404, notice({ title: "No such program", detail: "The application is no longer registered.", p, csrf }));
    row.__code = String(input.code ?? "");
    return sendHtml(res, 200, confirmPage({ p, csrf, row, clientName: client.name, classLabel: p.class_name }));
  }

  if (p0 === "/connect/decide" && req.method === "POST") {
    const input = await readInput(req);
    if (!csrfOk(req, auth, input)) return sendHtml(res, 403, notice({ title: "Blocked", detail: "Missing or wrong session token.", p, csrf }));
    const row = enrollmentByCode(db, input.code);
    const decision = String(input.decision ?? "");
    if (!row || (decision !== "approve" && decision !== "deny")) {
      return sendHtml(res, 404, notice({ title: "No such code", detail: "The code is unknown or expired.", p, csrf }));
    }
    const out = decideEnrollment(db, row, p, decision === "approve" ? "approve" : "deny");
    if (out.status >= 400) return sendHtml(res, out.status, notice({ title: "Not done", detail: out.error, p, csrf }));
    return redirect(res, "/programs?m=" + (decision === "approve" ? "approved" : "denied"));
  }

  if (p0 === "/programs" && req.method === "GET") {
    const isSteward = roles.isSteward(db, p);
    return sendHtml(res, 200, programsPage({
      p, csrf, rows: tokenRowsForViewer(db, p), inbox: proposalInbox(db, p), flash, isSteward,
      activity: auditForViewer(db, p, 20),
    }));
  }

  if (p0 === "/programs/revoke" && req.method === "POST") {
    const input = await readInput(req);
    if (!csrfOk(req, auth, input)) return sendHtml(res, 403, notice({ title: "Blocked", detail: "Missing or wrong session token.", p, csrf }));
    const row = tokenRow(db, String(input.tokenId ?? ""));
    if (!row || !revokeFromBrowser(db, p, row, "revoked in the browser")) {
      return sendHtml(res, 404, notice({ title: "Not found", detail: "That program is not yours to revoke.", p, csrf }));
    }
    return redirect(res, "/programs?m=revoked");
  }

  if (p0 === "/programs/withdraw" && req.method === "POST") {
    const input = await readInput(req);
    if (!csrfOk(req, auth, input)) return sendHtml(res, 403, notice({ title: "Blocked", detail: "Missing or wrong session token.", p, csrf }));
    const n = withdrawWrites(db, p, String(input.tokenId ?? ""));
    if (wantsJson) return sendJson(res, 200, { ok: true, withdrawn: n });
    return redirect(res, "/programs?m=withdrawn");
  }

  if (p0 === "/programs/rule" && req.method === "POST") {
    const input = await readInput(req);
    if (!csrfOk(req, auth, input)) return sendHtml(res, 403, notice({ title: "Blocked", detail: "Missing or wrong session token.", p, csrf }));
    const kinds = input.kind == null ? [] : (Array.isArray(input.kind) ? input.kind : [input.kind]);
    const out = setRule(db, p, String(input.tokenId ?? ""), {
      enabled: input.enabled === "1" || input.enabled === "on",
      kinds, maxPerDay: input.maxPerDay, days: input.days,
    });
    if (out.status >= 400) return sendHtml(res, out.status, notice({ title: "Not done", detail: out.error, p, csrf }));
    return redirect(res, "/programs?m=rule");
  }

  if (p0 === "/programs/proposals/adopt" && req.method === "POST") {
    const input = await readInput(req);
    if (!csrfOk(req, auth, input)) return sendHtml(res, 403, notice({ title: "Blocked", detail: "Missing or wrong session token.", p, csrf }));
    const row = proposalRow(db, String(input.proposalId ?? ""));
    const out = adoptProposal(db, row, p);
    if (out.status >= 400) return sendHtml(res, out.status, notice({ title: "Not done", detail: out.error, p, csrf }));
    return redirect(res, "/programs?m=adopted");
  }

  if (p0 === "/programs/proposals/decline" && req.method === "POST") {
    const input = await readInput(req);
    if (!csrfOk(req, auth, input)) return sendHtml(res, 403, notice({ title: "Blocked", detail: "Missing or wrong session token.", p, csrf }));
    const row = proposalRow(db, String(input.proposalId ?? ""));
    const out = declineProposal(db, row, p);
    if (out.status >= 400) return sendHtml(res, out.status, notice({ title: "Not done", detail: out.error, p, csrf }));
    return redirect(res, "/programs?m=declined");
  }

  return sendHtml(res, 404, notice({ title: "Not found", detail: "No such page.", p, csrf }));
}

/** A tiny local counter for the code form; the durable dev_budget is for token holders. */
const localBuckets = new Map();
function bumpLocal(db, key, windowMs, limit) {
  const t = Date.now();
  const b = localBuckets.get(key);
  if (!b || t - b.at > windowMs) { localBuckets.set(key, { at: t, n: 1 }); return { ok: true }; }
  b.n++;
  return { ok: b.n <= limit };
}
