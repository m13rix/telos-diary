import { now, normText, OP_KEY, MAX_TEXT, parseJson, sha256, token } from "./util.mjs";
import {
  cellFor, cellOps, computeLive, targetsOf, foldCell, readerFor, reviewHours,
} from "./store.mjs";
import { isSteward, stewardsOf, STEWARD } from "./roles.mjs";
import { coverKey, sameRenderedText } from "./confusables.mjs";
import { occurrenceByCellId, visibleTo } from "./timetable.mjs";

/**
 * Reports, holds, releases and the review surface.
 *
 * THREE EFFECTS, THREE AUTHORITIES (STAGE4_CONTRACT.md §0):
 *   restrict reach  — steward, cell visible NOW, never your own line, never your own case
 *   restore reach   — steward (any scope that can see it now) or the operator break-glass; never
 *                     blocked by self-review, because conceding cannot be a conflict of interest
 *   close a report  — steward in the FILING scope recorded on the report, never about your own line
 *
 * The asymmetry is the design: it is always possible to give a pupil their own words back, and never
 * possible for one person to both accuse and judge.
 */
export const REASONS = new Set(["bullying", "unsafe", "personal", "spam", "wrong", "other"]);
export const MAX_TARGETS = 12;
const MAX_NOTE = 280;
const WINDOW = 3600000;
const REPORT_LIMIT = () => Number(process.env.TD_REPORT_LIMIT ?? 20);
const MOD_LIMIT = () => Number(process.env.TD_MOD_LIMIT ?? 120);

const notFound = () => ({ status: 404, error: "not-found" });

function seqList(value) {
  let arr = value;
  if (typeof arr === "string") arr = arr.split(",");
  if (!Array.isArray(arr)) return [];
  return [...new Set(arr.map((x) => Number(String(x).trim())).filter((x) => Number.isInteger(x) && x > 0))];
}

function maxSeq(ops) {
  return ops.length ? Number(ops[ops.length - 1].seq) : 0;
}

function cellState(db, cellId) {
  const ops = cellOps(db, cellId);
  const { live } = computeLive(ops);
  return { ops, live };
}

export function latestEvent(db, reportId) {
  return db.prepare(
    "SELECT seq, kind, disposition, at, participant_id FROM report_events WHERE report_id = ? ORDER BY seq DESC LIMIT 1"
  ).get(reportId) ?? null;
}

function heldByReport(db, reportId) {
  return db.prepare("SELECT op_seq FROM mod_notes WHERE report_id = ? ORDER BY op_seq DESC LIMIT 1").get(reportId) ?? null;
}

/**
 * Status is derived from the record every time, never stored. A hold that was released drops the
 * report back to `open` — the notice is not resolved by the accident of a hold having existed.
 */
export function statusOf(db, r, liveness = new Map()) {
  const ev = latestEvent(db, r.id);
  if (ev?.kind === "withdraw") return "withdrawn";
  if (ev?.kind === "close") return "closed";
  const h = heldByReport(db, r.id);
  if (h) {
    let live = liveness.get(r.cell_id);
    if (!live) { live = computeLive(cellOps(db, r.cell_id)).live; liveness.set(r.cell_id, live); }
    if (live.has(h.op_seq)) return "held";
  }
  return "open";
}

function reportOverdue(r) {
  return now() > Number(r.at) + reviewHours() * 3600000;
}

/* ================================ reports ================================ */

export function createReport(db, p, cellId, input = {}) {
  const cell = cellFor(db, p, cellId);
  if (!cell) return notFound();
  const kind = String(input.targetKind ?? "");
  if (kind !== "entry" && kind !== "absence" && kind !== "moderation") return { status: 400, error: "bad-kind" };
  const reason = String(input.reason ?? "");
  if (!REASONS.has(reason)) return { status: 400, error: "bad-reason" };
  const note = normText(input.note ?? "");
  if (note.length > MAX_NOTE) return { status: 400, error: "bad-note" };

  const { ops } = cellState(db, cellId);
  let text = null;
  let targetSeqs = [];
  let targetSeq = null;
  let targetHold = null;

  if (kind === "entry") {
    text = normText(input.text ?? "");
    if (!text || text.length > MAX_TEXT) return { status: 400, error: "bad-target" };
    const addSeqs = ops.filter((o) => o.kind === "add" && o.text === text).map((o) => Number(o.seq));
    if (!addSeqs.length) return { status: 400, error: "bad-target" };
    // If the line exists but this reader cannot see any of it (it is withheld from them), the answer
    // must be the same as for a line that does not exist. Otherwise "report it" becomes a yes/no
    // oracle for guessing the text of a sealed line.
    const seen = foldCell(cellId, ops, readerFor(db, p));
    const visible = new Set([
      ...seen.entries.map((e) => e.text),
      ...seen.removed.map((r) => r.text),
      ...(seen.held ?? []).map((h) => h.text).filter((t) => t != null),
    ]);
    if (!visible.has(text)) return { status: 400, error: "bad-target" };
    const want = seqList(input.targets);
    // A reporter who names seqs gets exactly those; one who names none gets the whole visible line.
    targetSeqs = want.length ? want.filter((s) => addSeqs.includes(s)) : addSeqs;
  } else if (kind === "absence") {
    targetSeq = Number(input.targetSeq);
    const op = ops.find((o) => Number(o.seq) === targetSeq && (o.kind === "none" || o.kind === "unknown"));
    if (!op) return { status: 400, error: "bad-target" };
    targetSeqs = [targetSeq];
  } else {
    targetHold = Number(input.targetHoldSeq);
    const op = ops.find((o) => Number(o.seq) === targetHold && o.kind === "hold");
    if (!op) return { status: 400, error: "bad-target" };
    if (op.participant_id === p.id) return { status: 409, error: "self-review" };
    targetSeqs = targetsOf(op);
  }

  const identity = kind === "entry" ? text : String(kind === "absence" ? targetSeq : targetHold);
  const recent = db.prepare("SELECT COUNT(*) AS n FROM reports WHERE participant_id = ? AND at > ?").get(p.id, now() - WINDOW);
  if (recent.n >= REPORT_LIMIT()) return { status: 429, error: "rate-limited" };

  // The version the reporter was looking at is decided by the record, never by the client.
  const evidenceSeq = maxSeq(ops);
  const liveness = new Map();
  // NOTE: "status" is the *report's* status in the payload (the contract fixes that name), so the HTTP
  // code travels separately.
  let out;
  db.exec("BEGIN IMMEDIATE");
  try {
    // Dedupe inside the write transaction: two double-taps cannot both pass the check.
    const open = db.prepare(
      "SELECT * FROM reports WHERE participant_id = ? AND cell_id = ? AND target_kind = ? AND at IS NOT NULL ORDER BY id DESC LIMIT 60"
    ).all(p.id, cellId, kind).filter((r) => {
      const same = kind === "entry" ? r.target_text === text : String(kind === "absence" ? r.target_seq : r.target_hold_seq) === identity;
      if (!same) return false;
      const st = statusOf(db, r, liveness);
      return st === "open" || st === "held";
    });
    if (open.length) {
      out = { httpStatus: 200, id: Number(open[0].id), deduped: true, status: statusOf(db, open[0], liveness) };
      db.exec("COMMIT");
    } else {
      const r = db.prepare(
        "INSERT INTO reports(class_id, participant_id, cell_id, target_kind, target_text, target_seqs, target_seq, " +
        "target_hold_seq, scope_subject, scope_group, evidence_seq, reason, at) VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?)"
      ).run(
        p.class_id, p.id, cellId, kind, text, JSON.stringify(targetSeqs), targetSeq, targetHold,
        cell.scope_subject, cell.scope_group ?? "", evidenceSeq, reason, now()
      );
      const id = Number(r.lastInsertRowid);
      if (note) db.prepare("INSERT OR REPLACE INTO report_notes(report_id, note) VALUES(?,?)").run(id, note);
      db.exec("COMMIT");
      out = { httpStatus: 201, id, deduped: false, status: "open" };
    }
  } catch (e) {
    try { db.exec("ROLLBACK"); } catch {}
    throw e;
  }
  out.cellId = cellId;
  out.evidenceSeq = evidenceSeq;
  return out;
}

export function myReports(db, p) {
  const rows = db.prepare("SELECT * FROM reports WHERE participant_id = ? ORDER BY id DESC LIMIT 200").all(p.id);
  const liveness = new Map();
  return {
    reports: rows.map((r) => {
      const ev = latestEvent(db, r.id);
      return {
        id: Number(r.id),
        cellId: r.cell_id,
        targetKind: r.target_kind,
        reason: r.reason,
        status: statusOf(db, r, liveness),
        at: Number(r.at),
        decidedAt: ev ? Number(ev.at) : null,
        evidenceSeq: Number(r.evidence_seq),
        overdue: reportOverdue(r),
      };
    }),
  };
}

function writeEvent(db, p, report, kindInput, disposition, note, expect = null) {
  const key = String(kindInput.opId ?? "");
  if (!OP_KEY.test(key)) return { status: 400, error: "bad-op-id" };
  const prior = db.prepare("SELECT * FROM report_events WHERE participant_id = ? AND op_key = ?").get(p.id, key);
  if (prior) {
    const same = Number(prior.report_id) === Number(report.id) && prior.kind === kindInput.kind;
    if (!same) return { status: 400, error: "op-id-reused-with-different-payload" };
    return { status: 200, replayed: true, seq: Number(prior.seq) };
  }
  const out = (() => {
    db.exec("BEGIN IMMEDIATE");
    try {
      if (expect) {
        const err = expect();
        if (err) { db.exec("ROLLBACK"); return { status: 409, error: err }; }
      }
      const r = db.prepare(
        "INSERT INTO report_events(report_id, participant_id, kind, disposition, at, op_key) VALUES(?,?,?,?,?,?)"
      ).run(report.id, p.id, kindInput.kind, disposition ?? null, now(), key);
      const s = Number(r.lastInsertRowid);
      if (note) db.prepare("INSERT OR REPLACE INTO report_event_notes(event_seq, note) VALUES(?,?)").run(s, note);
      db.exec("COMMIT");
      return s;
    } catch (e) {
      try { db.exec("ROLLBACK"); } catch {}
      const again = db.prepare("SELECT seq FROM report_events WHERE participant_id = ? AND op_key = ?").get(p.id, key);
      if (again) return Number(again.seq);
      throw e;
    }
  })();
  return typeof out === "number" ? { status: 201, seq: out } : out;
}

export function withdrawReport(db, p, reportId, input = {}) {
  // A reporter may always take back their own notice. Nobody else, ever — and never by guessing an id.
  const r = db.prepare("SELECT * FROM reports WHERE id = ? AND participant_id = ?").get(Number(reportId), p.id);
  if (!r) return notFound();
  return writeEvent(db, p, r, { kind: "withdraw", opId: input.opId }, null, null);
}

/** Who wrote the assertions a report is about? The author is never the judge of their own case. */
function targetAuthors(db, r) {
  const seqs = parseJson(r.target_seqs, []) ?? [];
  const list = seqs.length ? seqs : (r.target_seq != null ? [r.target_seq] : []);
  const out = new Set();
  for (const s of list) {
    const o = db.prepare("SELECT participant_id FROM ops WHERE seq = ?").get(Number(s));
    if (o) out.add(o.participant_id);
  }
  return out;
}

function selfReview(db, p, r) {
  if (r.target_kind === "moderation" && r.target_hold_seq != null) {
    const h = db.prepare("SELECT participant_id FROM ops WHERE seq = ?").get(Number(r.target_hold_seq));
    if (h && h.participant_id === p.id) return true;
  }
  return targetAuthors(db, r).has(p.id);
}

export function closeReport(db, p, input = {}) {
  if (!isSteward(db, p)) return notFound();
  const r = db.prepare("SELECT * FROM reports WHERE id = ? AND class_id = ?").get(Number(input.reportId), p.class_id);
  if (!r) return notFound();
  // Closing is authorised by the FILING scope, not by today's cell: a notice about a lesson that has
  // since moved or been withdrawn must still be closable, or it becomes a permanent, unowned
  // accusation about a pupil that nobody can ever review.
  if (!visibleTo(p, r.scope_subject, r.scope_group)) return notFound();
  if (selfReview(db, p, r)) return { status: 409, error: "self-review" };
  const dispositions = new Set(["no-action", "duplicate", "handled"]);
  const disposition = String(input.disposition ?? "no-action");
  if (!dispositions.has(disposition)) return { status: 400, error: "bad-disposition" };
  const ev = latestEvent(db, r.id);
  if (ev?.kind === "close") {
    const replay = db.prepare("SELECT * FROM report_events WHERE participant_id = ? AND op_key = ?").get(p.id, String(input.opId ?? ""));
    if (replay) return writeEvent(db, p, r, { kind: "close", opId: input.opId }, disposition, null);
    return { status: 409, error: "already-closed" };
  }
  const expectClosed = () => (latestEvent(db, r.id)?.kind === "close" ? "already-closed" : null);
  return writeEvent(db, p, r, { kind: "close", opId: input.opId }, disposition, normText(input.note ?? "") || null, expectClosed);
}

export function reopenReport(db, p, input = {}) {
  if (!isSteward(db, p)) return notFound();
  const r = db.prepare("SELECT * FROM reports WHERE id = ? AND class_id = ?").get(Number(input.reportId), p.class_id);
  if (!r) return notFound();
  if (!visibleTo(p, r.scope_subject, r.scope_group)) return notFound();
  const ev = latestEvent(db, r.id);
  if (!ev || (ev.kind !== "close" && ev.kind !== "withdraw")) return { status: 409, error: "not-closed" };
  const expectNotClosed = () => {
    const now = latestEvent(db, r.id);
    return (!now || (now.kind !== "close" && now.kind !== "withdraw")) ? "not-closed" : null;
  };
  return writeEvent(db, p, r, { kind: "reopen", opId: input.opId }, null, null, expectNotClosed);
}

/* ================================ holds ================================ */

function modCount(db, p) {
  const rows = db.prepare("SELECT kind, target_seq FROM ops WHERE participant_id = ? AND at > ? AND kind IN ('hold','retract')")
    .all(p.id, now() - WINDOW);
  let n = 0;
  for (const r of rows) {
    if (r.kind === "hold") { n++; continue; }
    const t = r.target_seq != null ? db.prepare("SELECT kind FROM ops WHERE seq = ?").get(r.target_seq) : null;
    if (t && t.kind === "hold") n++;
  }
  n += db.prepare("SELECT COUNT(*) AS n FROM report_events WHERE participant_id = ? AND at > ?").get(p.id, now() - WINDOW).n;
  return n;
}

export function hold(db, p, input = {}) {
  if (!isSteward(db, p)) return notFound();
  const key = String(input.opId ?? "");
  if (!OP_KEY.test(key)) return { status: 400, error: "bad-op-id" };
  const mode = String(input.mode ?? "assertion") === "line" ? "line" : "assertion";
  const reason = String(input.reason ?? "");
  if (!REASONS.has(reason)) return { status: 400, error: "bad-reason" };

  let report = null;
  let cellId = String(input.cellId ?? "");
  if (input.reportId != null && String(input.reportId) !== "") {
    report = db.prepare("SELECT * FROM reports WHERE id = ? AND class_id = ?").get(Number(input.reportId), p.class_id);
    if (!report) return notFound();
    if (!visibleTo(p, report.scope_subject, report.scope_group)) return notFound();
    cellId = report.cell_id;
  }
  const cell = cellFor(db, p, cellId);
  if (!cell) return notFound();

  const requested = seqList(input.targets).sort((a, b) => a - b);
  const prior = db.prepare("SELECT * FROM ops WHERE participant_id = ? AND op_key = ?").get(p.id, key);
  if (prior) {
    const priorNote = db.prepare("SELECT report_id FROM mod_notes WHERE op_seq = ?").get(prior.seq);
    const sameMode = (prior.cover_key != null) === (mode === "line");
    const sameTarget = report
      ? Number(priorNote?.report_id) === Number(report.id)
      : JSON.stringify(targetsOf(prior).map(Number).sort((a, b) => a - b)) === JSON.stringify(requested);
    if (prior.kind !== "hold" || prior.cell_id !== cellId || !sameMode || prior.mod_reason !== reason || !sameTarget) {
      return { status: 400, error: "op-id-reused-with-different-payload" };
    }
    return { status: 200, replayed: true, seq: Number(prior.seq), cell: foldCell(cellId, cellOps(db, cellId), readerFor(db, p)) };
  }
  if (modCount(db, p) >= MOD_LIMIT()) return { status: 429, error: "rate-limited" };

  const note = normText(input.note ?? "");
  let result;
  db.exec("BEGIN IMMEDIATE");
  try {
    // Re-read inside the write transaction: a stale review page must never hide something its steward
    // did not see, and a re-add that happened in between must not be swept up.
    const { ops, live } = cellState(db, cellId);
    const holdSeqs = new Set(ops.filter((o) => o.kind === "hold").map((o) => Number(o.seq)));
    const liveHolds = new Set([...live].filter((s) => holdSeqs.has(s)));
    const heldTarget = new Set();
    for (const s of liveHolds) for (const t of targetsOf(ops.find((o) => Number(o.seq) === s))) heldTarget.add(Number(t));

    let candidate;
    if (report) {
      candidate = (parseJson(report.target_seqs, []) ?? []).map(Number);
      if (report.target_kind === "absence" && report.target_seq != null) candidate = [Number(report.target_seq)];
    } else {
      if (!requested.length) { result = { status: 400, error: "bad-targets" }; throw new Error("rollback"); }
      candidate = requested;
    }
    const eligible = candidate.filter((s) => {
      const o = ops.find((x) => Number(x.seq) === s);
      if (!o) return false;
      if (o.kind !== "add" && o.kind !== "none" && o.kind !== "unknown") return false;
      return live.has(s);
    });
    const alreadyHeld = candidate.filter((s) => heldTarget.has(s)).length;
    if (!eligible.length) {
      result = alreadyHeld
        ? { status: 200, held: 0, alreadyHeld, seq: null }
        : { status: 409, error: "target-gone" };
      throw new Error("rollback");
    }
    // An explicit list that oversteps the bound is the caller's error. A *report-based* hold is the
    // steward's own UI on a busy line: the server takes the first 12 and says how many are left, so the
    // button can never be shown and then fail (a 13-assertion homework line is the normal case, not an
    // attack).
    if (!report && eligible.length > MAX_TARGETS) { result = { status: 400, error: "bad-targets" }; throw new Error("rollback"); }
    let chosen = eligible.slice().sort((a, b) => a - b);
    let remaining = 0;
    if (chosen.length > MAX_TARGETS) { remaining = chosen.length - MAX_TARGETS; chosen = chosen.slice(0, MAX_TARGETS); }

    // Nemo iudex in causa sua.
    const authors = new Set(chosen.map((s) => ops.find((o) => Number(o.seq) === s)?.participant_id));
    if (authors.has(p.id)) { result = { status: 409, error: "self-review" }; throw new Error("rollback"); }

    let coverKeyValue = null;
    let coverAuthor = null;
    if (mode === "line") {
      if (authors.size !== 1) { result = { status: 400, error: "bad-targets" }; throw new Error("rollback"); }
      const rows = chosen.map((s) => ops.find((o) => Number(o.seq) === s));
      if (rows.some((o) => o.kind !== "add")) { result = { status: 400, error: "bad-targets" }; throw new Error("rollback"); }
      if (new Set(rows.map((o) => sameRenderedText(o.text))).size !== 1) {
        result = { status: 400, error: "bad-targets" }; throw new Error("rollback");
      }
      coverAuthor = [...authors][0];
      coverKeyValue = coverKey(rows[0].text);
    }

    const r = db.prepare(
      "INSERT INTO ops(op_key, cell_id, participant_id, kind, text, targets, at, cover_key, cover_author, mod_reason) " +
      "VALUES(?,?,?,?,?,?,?,?,?,?)"
    ).run(key, cellId, p.id, "hold", null, JSON.stringify(chosen), now(), coverKeyValue, coverAuthor, reason);
    const seq = Number(r.lastInsertRowid);
    db.prepare("INSERT OR REPLACE INTO mod_notes(op_seq, report_id, note) VALUES(?,?,?)")
      .run(seq, report ? Number(report.id) : null, note || null);
    db.exec("COMMIT");
    result = { status: 201, seq, held: chosen.length, alreadyHeld, remaining, truncated: remaining > 0, mode, reason, cellId };
  } catch (e) {
    try { db.exec("ROLLBACK"); } catch {}
    if (!result) throw e;
  }
  return result;
}

export function release(db, p, input = {}) {
  if (!isSteward(db, p)) return notFound();
  const key = String(input.opId ?? "");
  if (!OP_KEY.test(key)) return { status: 400, error: "bad-op-id" };
  const holdSeq = Number(input.holdSeq ?? input.targetSeq);
  const h = db.prepare("SELECT * FROM ops WHERE seq = ? AND kind = 'hold'").get(holdSeq);
  if (!h) return notFound();
  const cell = cellFor(db, p, h.cell_id);
  if (!cell) return notFound();

  const prior = db.prepare("SELECT * FROM ops WHERE participant_id = ? AND op_key = ?").get(p.id, key);
  if (prior) {
    if (prior.kind !== "retract" || Number(prior.target_seq) !== holdSeq || prior.cell_id !== h.cell_id) {
      return { status: 400, error: "op-id-reused-with-different-payload" };
    }
    return { status: 200, replayed: true, seq: Number(prior.seq), restored: targetsOf(h) };
  }
  if (modCount(db, p) >= MOD_LIMIT()) return { status: 429, error: "rate-limited" };

  let seq;
  db.exec("BEGIN IMMEDIATE");
  try {
    // Inside the transaction: two stewards tapping "release" at the same moment must not both succeed,
    // because the second would be a release of an already-dead hold (contract §4.4).
    const live = cellState(db, h.cell_id).live;
    if (!live.has(holdSeq)) { db.exec("ROLLBACK"); return { status: 409, error: "not-live" }; }
    const r = db.prepare(
      "INSERT INTO ops(op_key, cell_id, participant_id, kind, target_seq, at) VALUES(?,?,?,?,?,?)"
    ).run(key, h.cell_id, p.id, "retract", holdSeq, now());
    seq = Number(r.lastInsertRowid);
    db.exec("COMMIT");
  } catch (e) {
    try { db.exec("ROLLBACK"); } catch {}
    const again = db.prepare("SELECT * FROM ops WHERE participant_id = ? AND op_key = ?").get(p.id, key);
    if (again && again.kind === "retract" && Number(again.target_seq) === holdSeq) {
      return { status: 200, replayed: true, seq: Number(again.seq), restored: targetsOf(h) };
    }
    throw e;
  }
  return { status: 201, seq, restored: targetsOf(h), cellId: h.cell_id };
}

/**
 * Replaying a version of a cell the caller can no longer see is allowed for exactly one purpose: the
 * evidence of a notice filed in the caller's own filing scope, up to the version that notice recorded.
 * A moved or withdrawn lesson therefore keeps reviewable evidence without turning the archive into a
 * window on another subgroup's board.
 */
export function asOfEvidenceAllowed(db, p, cellId, asOf) {
  if (!isSteward(db, p)) return false;
  if (cellFor(db, p, cellId)) return true;
  let rows;
  try {
    rows = db.prepare("SELECT scope_subject, scope_group, evidence_seq FROM reports WHERE class_id = ? AND cell_id = ?")
      .all(p.class_id, cellId);
  } catch {
    return false;
  }
  return rows.some((r) => visibleTo(p, r.scope_subject, r.scope_group) && Number(asOf) <= Number(r.evidence_seq));
}

/* ================================ review ================================ */

function caseKeyOf(r) {
  const identity = r.target_kind === "entry" ? r.target_text
    : r.target_kind === "absence" ? "s" + r.target_seq
    : "h" + r.target_hold_seq;
  return r.cell_id + "|" + r.target_kind + "|" + identity;
}

export function queueForSteward(db, p, { limit = 100 } = {}) {
  if (!isSteward(db, p)) return null;
  const hours = reviewHours();
  const all = db.prepare("SELECT * FROM reports WHERE class_id = ? ORDER BY id DESC LIMIT 2000").all(p.class_id)
    .filter((r) => visibleTo(p, r.scope_subject, r.scope_group));
  const liveness = new Map();
  const groups = new Map();
  let openCount = 0;
  let heldCount = 0;
  let overdueCount = 0;
  for (const r of all) {
    const status = statusOf(db, r, liveness);
    if (status === "withdrawn" || status === "closed") continue;
    if (status === "held") heldCount++; else openCount++;
    if (reportOverdue(r)) overdueCount++;
    const k = caseKeyOf(r);
    const list = groups.get(k) ?? [];
    list.push({ r, status });
    groups.set(k, list);
  }

  const cases = [];
  for (const [key, list] of groups) {
    const first = list[0].r;
    const { ops, live } = cellState(db, first.cell_id);
    const holds = holdIndexLocal(ops, live);
    const cellNow = cellFor(db, p, first.cell_id);
    const lesson = db.prepare(
      "SELECT l.date, l.slot, l.subject, l.group_key, l.start_time FROM lessons l JOIN cells c ON c.lesson_id = l.id WHERE c.id = ?"
    ).get(first.cell_id);

    let seqs = [];
    if (first.target_kind === "entry") seqs = ops.filter((o) => o.kind === "add" && o.text === first.target_text).map((o) => Number(o.seq));
    else if (first.target_kind === "absence") seqs = [Number(first.target_seq)];
    else seqs = targetsOf(ops.find((o) => Number(o.seq) === Number(first.target_hold_seq)) ?? {});

    const liveSeqs = seqs.filter((s) => live.has(s));
    const heldSeqs = seqs.filter((s) => holds.has(s));
    const goneSeqs = seqs.filter((s) => !live.has(s) && !holds.has(s));
    const caseHolds = [];
    for (const [seq, entries] of holds) {
      if (!seqs.includes(Number(seq)) && !(first.target_kind === "moderation" && entries.some((e) => Number(e.seq) === Number(first.target_hold_seq)))) continue;
      for (const e of entries) if (!caseHolds.some((x) => x.seq === e.seq)) caseHolds.push({ ...e, overdue: now() > Number(e.at) + hours * 3600000 });
    }
    if (first.target_kind === "moderation") {
      const appealed = ops.find((o) => Number(o.seq) === Number(first.target_hold_seq));
      if (appealed && live.has(Number(appealed.seq)) && !caseHolds.some((x) => Number(x.seq) === Number(appealed.seq))) {
        caseHolds.push({
          seq: Number(appealed.seq), actor: appealed.name, at: Number(appealed.at),
          reason: appealed.mod_reason ?? null, mode: appealed.cover_key ? "line" : "assertion",
          overdue: now() > Number(appealed.at) + hours * 3600000,
        });
      }
    }
    const authors = new Set(seqs.map((s) => ops.find((o) => Number(o.seq) === s)?.participant_id).filter(Boolean));
    const authorCount = authors.size;
    const ownsAppealed = first.target_kind === "moderation"
      && ops.find((o) => Number(o.seq) === Number(first.target_hold_seq))?.participant_id === p.id;
    let unreachable = null;
    if (!cellNow) {
      const occ = occurrenceByCellId(db, p.class_id, first.cell_id);
      unreachable = (!occ || occ.withdrawn) ? "withdrawn" : "moved";
    }
    const reasons = {};
    for (const x of list) reasons[x.r.reason] = (reasons[x.r.reason] ?? 0) + 1;
    const notes = list.map((x) => db.prepare("SELECT note FROM report_notes WHERE report_id = ?").get(Number(x.r.id))?.note).filter(Boolean);
    cases.push({
      caseKey: key,
      cellId: first.cell_id,
      date: lesson?.date ?? null,
      slot: lesson?.slot ?? null,
      startTime: lesson?.start_time ?? null,
      subject: lesson?.subject ?? first.scope_subject,
      group: lesson?.group_key ?? first.scope_group ?? "",
      kind: first.target_kind,
      text: first.target_kind === "entry" ? first.target_text : null,
      reportCount: list.length,
      authorCount,
      reasons,
      notes,
      reports: list.map((x) => ({
        id: Number(x.r.id), reporter: db.prepare("SELECT name FROM participants WHERE id = ?").get(x.r.participant_id)?.name ?? null,
        at: Number(x.r.at), reason: x.r.reason,
        note: db.prepare("SELECT note FROM report_notes WHERE report_id = ?").get(Number(x.r.id))?.note ?? null,
        evidenceSeq: Number(x.r.evidence_seq),
        targets: parseJson(x.r.target_seqs, []) ?? [],
        status: x.status,
        overdue: reportOverdue(x.r),
        mineAuthor: authors.has(p.id),
      })),
      liveSeqs, heldSeqs, goneSeqs,
      holds: caseHolds.map((h) => ({ ...h, orphaned: !cellNow })),
      evidenceSeq: Math.max(...list.map((x) => Number(x.r.evidence_seq)), 0),
      actionable: !!cellNow,
      selfReview: authors.has(p.id) || ownsAppealed,
      unreachable,
      overdue: caseHolds.some((h) => h.overdue) || list.some((x) => reportOverdue(x.r)),
    });
  }

  cases.sort((a, b) => {
    if ((b.actionable && b.overdue) !== (a.actionable && a.overdue)) return (b.actionable && b.overdue) ? 1 : -1;
    if (b.actionable !== a.actionable) return b.actionable ? 1 : -1;
    return (b.evidenceSeq ?? 0) - (a.evidenceSeq ?? 0);
  });
  const max = Math.min(Math.max(Number(limit) || 100, 1), 100);
  const shown = cases.slice(0, max);

  // Every live hold is listed, whether or not its notice is still open. Closing a notice must never
  // make a hold invisible to review: accountability is about the reach that is withheld right now,
  // not only about the paperwork attached to it.
  const liveHolds = [];
  for (const c of db.prepare("SELECT c.id FROM cells c WHERE c.class_id = ?").all(p.class_id)) {
    if (!cellFor(db, p, c.id)) continue;
    const ops = cellOps(db, c.id);
    const { live } = computeLive(ops);
    for (const o of ops) {
      if (o.kind !== "hold" || !live.has(Number(o.seq))) continue;
      const ref = db.prepare("SELECT report_id FROM mod_notes WHERE op_seq = ?").get(Number(o.seq));
      const openNotices = ref?.report_id
        ? [db.prepare("SELECT * FROM reports WHERE id = ?").get(Number(ref.report_id))].filter(Boolean)
        : [];
      const num = openNotices.length ? statusOf(db, openNotices[0], liveness) : null;
      liveHolds.push({
        seq: Number(o.seq), cellId: c.id, at: Number(o.at),
        reviewBy: Number(o.at) + hours * 3600000,
        overdue: now() > Number(o.at) + hours * 3600000,
        actor: o.name, reason: o.mod_reason ?? null,
        mode: o.cover_key ? "line" : "assertion",
        targets: targetsOf(o).length,
        reportId: ref?.report_id ? Number(ref.report_id) : null,
        noticeStatus: num,
        unattended: !num || num === "closed" || num === "withdrawn",
      });
    }
  }
  liveHolds.sort((a, b) => (b.overdue ? 1 : 0) - (a.overdue ? 1 : 0) || b.at - a.at);

  return {
    reviewHours: hours,
    counts: {
      cases: cases.length, open: openCount, held: heldCount, overdue: overdueCount,
      holdsLive: liveHolds.length,
      holdsUnattended: liveHolds.filter((h) => h.unattended).length,
      omitted: cases.length - shown.length,
    },
    cases: shown,
    holds: liveHolds,
  };
}

function holdIndexLocal(ops, live) {
  const map = new Map();
  const { covers } = computeLive(ops);
  for (const o of ops) {
    if (o.kind !== "hold" || !live.has(Number(o.seq))) continue;
    const e = { seq: Number(o.seq), actor: o.name, at: Number(o.at), reason: o.mod_reason ?? null, mode: o.cover_key ? "line" : "assertion", targets: targetsOf(o) };
    for (const t of targetsOf(o)) {
      const l = map.get(Number(t)) ?? [];
      if (!l.some((x) => x.seq === e.seq)) l.push(e);
      map.set(Number(t), l);
    }
  }
  for (const [seq, h] of covers) {
    const l = map.get(Number(seq)) ?? [];
    if (!l.some((x) => x.seq === Number(h.seq))) {
      l.push({ seq: Number(h.seq), actor: h.name, at: Number(h.at), reason: h.mod_reason ?? null, mode: "line", targets: targetsOf(h) });
    }
    map.set(Number(seq), l);
  }
  return map;
}

export function moderationLog(db, p, { limit = 100 } = {}) {
  if (!isSteward(db, p)) return null;
  const max = Math.min(Math.max(Number(limit) || 100, 1), 200);
  const items = [];
  const cells = db.prepare("SELECT c.id FROM cells c WHERE c.class_id = ?").all(p.class_id);
  for (const c of cells) {
    if (!cellFor(db, p, c.id)) continue;
    const ops = cellOps(db, c.id);
    const holdSeqs = new Set(ops.filter((o) => o.kind === "hold").map((o) => Number(o.seq)));
    const { live } = computeLive(ops);
    for (const o of ops) {
      if (o.kind === "hold") {
        items.push({
          at: Number(o.at), seq: Number(o.seq), cellId: c.id, act: "hold", actor: o.name,
          reason: o.mod_reason ?? null, mode: o.cover_key ? "line" : "assertion",
          targets: targetsOf(o), live: live.has(Number(o.seq)),
        });
      } else if (o.kind === "retract" && holdSeqs.has(Number(o.target_seq))) {
        const dead = !live.has(Number(o.seq));
        items.push({
          at: Number(o.at), seq: Number(o.seq), cellId: c.id, act: "release", actor: o.name,
          reason: o.mod_reason ?? null, targets: targetsOf(ops.find((x) => Number(x.seq) === Number(o.target_seq)) ?? {}),
          live: !dead,
        });
      }
    }
  }
  const reports = db.prepare("SELECT r.* FROM reports r WHERE r.class_id = ? ORDER BY r.id DESC LIMIT 500").all(p.class_id)
    .filter((r) => visibleTo(p, r.scope_subject, r.scope_group));
  for (const r of reports) {
    const events = db.prepare("SELECT * FROM report_events WHERE report_id = ? ORDER BY seq ASC").all(r.id);
    const liveness = new Map();
    items.push({
      at: Number(r.at), seq: null, cellId: r.cell_id, act: "report", actor: db.prepare("SELECT name FROM participants WHERE id = ?").get(r.participant_id)?.name ?? null,
      reason: r.reason, kind: r.target_kind, live: true, status: statusOf(db, r, liveness), reportId: Number(r.id),
    });
    for (const e of events) {
      items.push({
        at: Number(e.at), seq: null, cellId: r.cell_id, act: e.kind, actor: db.prepare("SELECT name FROM participants WHERE id = ?").get(e.participant_id)?.name ?? null,
        reason: e.disposition ?? null, live: true, reportId: Number(r.id),
      });
    }
  }
  for (const ev of db.prepare("SELECT * FROM role_events WHERE class_id = ? ORDER BY seq DESC LIMIT 100").all(p.class_id)) {
    items.push({
      at: Number(ev.at), seq: Number(ev.seq), cellId: null,
      act: ev.kind === "grant" ? "grant-role" : "revoke-role",
      actor: ev.actor === "operator" ? "operator" : (db.prepare("SELECT name FROM participants WHERE id = ?").get(ev.actor)?.name ?? ev.actor),
      reason: ev.reason, live: true, subject: db.prepare("SELECT name FROM participants WHERE id = ?").get(ev.participant_id)?.name ?? null,
    });
  }
  items.sort((a, b) => b.at - a.at || (b.seq ?? 0) - (a.seq ?? 0));
  return { items: items.slice(0, max), reviewHours: reviewHours() };
}

/* ================================ operator ================================ */

export function operatorActor(db, classId) {
  const id = "p_op_" + classId;
  const row = db.prepare("SELECT id FROM participants WHERE id = ?").get(id);
  if (row) return row.id;
  db.prepare("INSERT OR IGNORE INTO participants(id, class_id, name, token_hash, created_at) VALUES(?,?,?,?,?)")
    .run(id, classId, "Operator", sha256("td3:operator:" + classId + ":" + token()), now());
  return id;
}

export function coverage(db, classId) {
  const hours = reviewHours();
  const holds = [];
  const cells = db.prepare("SELECT c.id FROM cells c WHERE c.class_id = ?").all(classId);
  const cellVisible = new Map();
  const roleCache = new Map();
  for (const c of cells) {
    const ops = cellOps(db, c.id);
    const holdSeqs = ops.filter((o) => o.kind === "hold");
    if (!holdSeqs.length) continue;
    const { live } = computeLive(ops);
    for (const h of holdSeqs) {
      if (!live.has(Number(h.seq))) continue;
      const actorId = h.participant_id;
      if (!roleCache.has(actorId)) {
        roleCache.set(actorId, isSteward(db, { id: actorId, class_id: classId }));
      }
      const hasRole = roleCache.get(actorId);
      const actor = db.prepare("SELECT name FROM participants WHERE id = ?").get(actorId);
      const pActor = {
        id: actorId, class_id: classId,
        memberships: db.prepare("SELECT subject, group_key AS \"group\" FROM memberships WHERE participant_id = ?").all(actorId),
      };
      const visible = !!cellFor(db, pActor, c.id);
      const scope = db.prepare("SELECT subject, group_key FROM lessons WHERE id = (SELECT lesson_id FROM cells WHERE id = ?)").get(c.id);
      holds.push({
        cellId: c.id, seq: Number(h.seq), at: Number(h.at),
        reviewBy: Number(h.at) + hours * 3600000,
        overdue: now() > Number(h.at) + hours * 3600000,
        reason: h.mod_reason ?? null,
        mode: h.cover_key ? "line" : "assertion",
        actor: actor?.name ?? null,
        actorHasRole: hasRole,
        cellVisible: visible,
        orphaned: !hasRole || !visible,
        targets: targetsOf(h).length,
        subject: scope?.subject ?? null,
        group: scope?.group_key ?? "",
      });
    }
  }
  holds.sort((a, b) => (b.overdue ? 1 : 0) - (a.overdue ? 1 : 0) || b.at - a.at);

  const stewards = stewardsOf(db, classId);
  const scopes = db.prepare("SELECT DISTINCT subject, group_key FROM lessons WHERE class_id = ? AND group_key <> ''").all(classId);
  const unattended = scopes.filter((s) => !stewards.some((st) => st.memberships.some((m) => (m.subject === "*" || m.subject === s.subject) && m.group === s.group_key)))
    .map((s) => ({ subject: s.subject, group: s.group_key }));

  const reports = db.prepare("SELECT * FROM reports WHERE class_id = ? ORDER BY id DESC LIMIT 2000").all(classId);
  const liveness = new Map();
  let open = 0;
  let rOverdue = 0;
  for (const r of reports) {
    const st = statusOf(db, r, liveness);
    if (st === "withdrawn" || st === "closed") continue;
    open++;
    if (Number(r.at) + hours * 3600000 < now()) rOverdue++;
  }
  return {
    classId, reviewHours: hours, generatedAt: now(),
    unattendedScopes: unattended,
    stewards: stewards.map((s) => ({ participantId: s.participantId, name: s.name, scopes: s.memberships })),
    holds, reports: { open, overdue: rOverdue },
  };
}

/** Break-glass: restore only. There is deliberately no operator route that can withhold anything. */
export function operatorRestore(db, classId, { holdSeq, opKey, reason = null } = {}) {
  const key = String(opKey ?? "");
  if (!OP_KEY.test(key)) return { status: 400, error: "bad-op-id" };
  // The hold seq is globally unique, so the class is derivable: an operator who knows exactly which
  // hold to restore does not have to name the class as well.
  const h = classId
    ? db.prepare("SELECT o.*, c.class_id FROM ops o JOIN cells c ON c.id = o.cell_id WHERE o.seq = ? AND o.kind = 'hold' AND c.class_id = ?").get(Number(holdSeq), classId)
    : db.prepare("SELECT o.*, c.class_id FROM ops o JOIN cells c ON c.id = o.cell_id WHERE o.seq = ? AND o.kind = 'hold'").get(Number(holdSeq));
  if (!h) return notFound();
  classId = h.class_id;
  const actor = operatorActor(db, classId);
  const prior = db.prepare("SELECT * FROM ops WHERE participant_id = ? AND op_key = ?").get(actor, key);
  if (prior) {
    if (prior.kind !== "retract" || Number(prior.target_seq) !== Number(holdSeq)) {
      return { status: 400, error: "op-id-reused-with-different-payload" };
    }
    return { status: 200, replayed: true, seq: Number(prior.seq), restored: targetsOf(h) };
  }
  let seq;
  db.exec("BEGIN IMMEDIATE");
  try {
    const live = cellState(db, h.cell_id).live;
    if (!live.has(Number(h.seq))) { db.exec("ROLLBACK"); return { status: 409, error: "not-live" }; }
    const r = db.prepare(
      "INSERT INTO ops(op_key, cell_id, participant_id, kind, target_seq, at, mod_reason) VALUES(?,?,?,?,?,?,?)"
    ).run(key, h.cell_id, actor, "retract", Number(holdSeq), now(), "operator");
    seq = Number(r.lastInsertRowid);
    db.exec("COMMIT");
  } catch (e) {
    try { db.exec("ROLLBACK"); } catch {}
    throw e;
  }
  return { status: 201, seq, restored: targetsOf(h), actor };
}
