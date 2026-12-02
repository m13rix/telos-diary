import {
  normText, OP_KEY, MAX_TEXT, MAX_ENTRIES, MAX_NAME,
  sha256, token, newId, now, entryId,
} from "./util.mjs";
import {
  occurrenceByCellId, currentSubjectForCell, visibleTo, visibleDates, defaultDateFor,
} from "./timetable.mjs";
import { isSteward, grantFromCode } from "./roles.mjs";
import { coverKey } from "./confusables.mjs";
import * as attachments from "./attachments.mjs";

/**
 * Access follows the *effective* head of the lesson lineage, not the baseline row: an amendment can
 * change the subject or the group, and a withdrawn lineage must disappear from every route. A cell
 * the caller may not see is not "forbidden": it is indistinguishable from a cell that does not
 * exist.
 */
const ACCESS = "(l.class_id = ? AND (l.group_key = '' OR l.group_key = COALESCE(" +
  "(SELECT m.group_key FROM memberships m WHERE m.participant_id = ? AND m.subject = l.subject)," +
  "(SELECT m.group_key FROM memberships m WHERE m.participant_id = ? AND m.subject = '*'))))";

const CELL_COLS = "c.id AS cell_id, c.class_id, l.id AS lesson_id, l.date, l.slot, " +
  "l.start_time, l.subject, l.group_key";

const OP_COLS = "o.seq, o.cell_id, o.op_key, o.participant_id, o.kind, o.text, o.contradicts, o.targets, " +
  "o.target_seq, o.at, o.subject_snapshot, o.cover_key, o.cover_author, o.mod_reason, o.origin, o.origin_id, " +
  "o.proposal_id, o.auto_rule_id, o.adopted_by, o.adopted_for, o.attachments, pt.name";
const OP_FROM = "FROM ops o JOIN participants pt ON pt.id = o.participant_id";

/** How long a hold may stand before it is called overdue. Advisory only: it never releases anything. */
export function reviewHours() {
  const n = Number(process.env.TD_REVIEW_HOURS ?? 72);
  return Number.isFinite(n) && n >= 0 ? n : 72;
}

export function cellFor(db, p, cellId) {
  const row = db
    .prepare("SELECT " + CELL_COLS + " FROM cells c JOIN lessons l ON l.id = c.lesson_id WHERE c.id = ? AND l.class_id = ?")
    .get(cellId, p.class_id);
  if (!row) return null;
  const occ = occurrenceByCellId(db, p.class_id, cellId);
  if (!occ || occ.withdrawn) return null;
  const head = occ.heads.find((h) => visibleTo(p, h.subject, h.group));
  if (!head) return null;
  // The *effective* head is what a reader is actually looking at; a report must snapshot that scope,
  // not the baseline row, or a lesson corrected into another subgroup would file its notices in the
  // wrong scope.
  return { ...row, scope_subject: head.subject, scope_group: head.group };
}

/** A viewer is (id, steward). A bare id still works everywhere, so old callers keep stage-1 output. */
export function readerOf(viewer) {
  if (viewer && typeof viewer === "object") {
    return { id: viewer.id ?? viewer.participantId ?? null, steward: !!viewer.steward };
  }
  return { id: viewer ?? null, steward: false };
}

export function readerFor(db, p) {
  // An explicit `steward: false` is a *narrowing*. A developer capability is owned by a participant
  // but must never inherit that participant's ability to read a withheld line. The flag wins over the
  // role table; every internal caller passes no flag and keeps the old behaviour.
  if (p && p.steward === false) return { id: p.id, steward: false };
  return { id: p.id, steward: isSteward(db, p) };
}

export function targetsOf(o) {
  if (!o || !o.targets) return [];
  try { const a = JSON.parse(o.targets); return Array.isArray(a) ? a : []; } catch { return []; }
}

/**
 * THE FOLD. Everything the product displays is a pure function of the op log, so a crash, a second
 * process or a restored backup cannot leave a stored answer that disagrees with the record.
 *
 * Liveness, exactly:
 *   op is live  <=>  no live 'retract' targets it
 *                    AND NOT (kind==='add' AND some live 'remove' of the same text is newer)
 *                    AND no live 'hold' targets it
 * A retract can only target an older op, so one reverse pass is exact: no fixpoint, no cycles.
 *
 * A 'hold' is an op. Moderation therefore has no second ledger and no second liveness rule: a board
 * read cannot fail because a private table is unavailable, and it cannot disagree with the audit log.
 */
export function computeLive(ops) {
  const retracted = new Set();
  const removedSeqs = new Set();
  const heldSeqs = new Set();
  const live = new Set();
  for (let i = ops.length - 1; i >= 0; i--) {
    const o = ops[i];
    if (retracted.has(o.seq) || removedSeqs.has(o.seq) || heldSeqs.has(o.seq)) continue;
    live.add(o.seq);
    if (o.kind === "retract" && o.target_seq != null) retracted.add(o.target_seq);
    if (o.kind === "remove") for (const t of targetsOf(o)) removedSeqs.add(t);
    if (o.kind === "hold") for (const t of targetsOf(o)) heldSeqs.add(t);
  }
  // A *line* hold also covers the same author's later assertions that would look the same on screen.
  // Only forward from the hold, and only for the author it names: a stale decision can never reach
  // backwards to content its steward did not see.
  const covers = new Map();
  const lineHolds = [];
  for (const o of ops) {
    if (o.kind === "hold" && live.has(o.seq) && o.cover_key) lineHolds.push(o);
  }
  if (lineHolds.length) {
    const keys = new Map();
    for (const o of ops) {
      if (o.kind !== "add") continue;
      let k = keys.get(o.seq);
      if (k === undefined) { k = coverKey(o.text); keys.set(o.seq, k); }
      if (!live.has(o.seq)) continue;
      for (const h of lineHolds) {
        if (h.seq < o.seq && h.cover_author === o.participant_id && h.cover_key === k) {
          live.delete(o.seq);
          covers.set(o.seq, h);
          break;
        }
      }
    }
  }
  return { live, retracted, removedSeqs, heldSeqs, covers, lineHolds };
}

/** Which live statement keeps each assertion out of the answer, and why. */
export function holdIndex(ops) {
  const { live, covers } = computeLive(ops);
  const map = new Map();
  const add = (seq, entry) => {
    const list = map.get(seq);
    if (!list) { map.set(seq, [entry]); return; }
    if (!list.some((x) => x.seq === entry.seq)) list.push(entry);
  };
  for (const o of ops) {
    if (o.kind !== "hold" || !live.has(o.seq)) continue;
    const entry = {
      name: o.name, at: o.at, seq: o.seq,
      reason: o.mod_reason ?? null,
      mode: o.cover_key ? "line" : "assertion",
    };
    for (const t of targetsOf(o)) add(t, entry);
  }
  for (const [seq, h] of covers) {
    add(seq, { name: h.name, at: h.at, seq: h.seq, reason: h.mod_reason ?? null, mode: "line" });
  }
  return map;
}

function overdueOf(at) {
  return now() > Number(at) + reviewHours() * 3600000;
}

export function foldCell(cellId, ops, viewer, { asOf = null } = {}) {
  const R = readerOf(viewer);
  const view = asOf == null ? ops : ops.filter((o) => Number(o.seq) <= Number(asOf));
  const holdSeqs = new Set(view.filter((o) => o.kind === "hold").map((o) => o.seq));
  const isModOp = (o) => o.kind === "hold" || (o.kind === "retract" && o.target_seq != null && holdSeqs.has(o.target_seq));
  const { live, covers, retracted } = computeLive(view);
  const holds = holdIndex(view);

  const entries = new Map();
  const absent = [];
  let updatedAt = null;
  for (const o of view) {
    if (!live.has(o.seq)) continue;
    if (!isModOp(o) && o.at > (updatedAt ?? 0)) updatedAt = o.at;
    if (o.kind === "add") {
      let e = entries.get(o.text);
      if (!e) {
        e = { entryId: entryId(o.text), text: o.text, authors: [], assertions: 0, firstAt: o.at, lastAt: o.at, byAuthor: new Map(), addSeqs: [], subjectSnapshots: [], origins: new Set() };
        entries.set(o.text, e);
      }
      e.addSeqs.push(o.seq);
      // A program's label travels with the assertion, so the board (and the API) can say that a
      // line was written by a program and not by the pupil it was written for.
      if (o.origin) e.origins.add(o.origin);
      e.assertions++;
      if (o.subject_snapshot) e.subjectSnapshots.push(o.subject_snapshot);
      if (o.at < e.firstAt) e.firstAt = o.at;
      if (o.at > e.lastAt) e.lastAt = o.at;
      if (o.contradicts) e.contradicts = o.contradicts;
      // Metadata for exactly the files this live assertion names. Deduplication is by file id, so a
      // text grouped from several live assertions lists each file once.
      if (o.attachMeta) {
        if (!e.attach) e.attach = new Map();
        for (const m of o.attachMeta) if (!e.attach.has(m.id)) e.attach.set(m.id, m);
      }
      const a = e.byAuthor.get(o.participant_id) ?? { name: o.name, at: o.at, mine: o.participant_id === R.id, count: 0 };
      a.count++;
      if (o.at > a.at) a.at = o.at;
      e.byAuthor.set(o.participant_id, a);
    } else if (o.kind === "none" || o.kind === "unknown") {
      absent.push({ seq: o.seq, kind: o.kind, author: o.name, at: o.at, mine: o.participant_id === R.id, ...(o.origin ? { origin: o.origin } : {}) });
    }
  }

  /* ---- held: presented once, under its own heading, never double-counted ---- */
  const heldMap = new Map();
  const partial = new Map();
  for (const o of view) {
    if (o.kind !== "add" && o.kind !== "none" && o.kind !== "unknown") continue;
    // An assertion its author took back is not "withheld": it is gone, and saying otherwise would
    // make a steward's release look like it resurrected something.
    if (retracted.has(o.seq)) continue;
    const by = holds.get(o.seq);
    if (!by) continue;
    const key = o.kind === "add" ? "t:" + o.text : "s:" + o.seq;
    let g = heldMap.get(key);
    if (!g) {
      g = {
        kind: o.kind === "add" ? "entry" : "absence",
        text: o.kind === "add" ? o.text : null,
        authors: [], count: 0, heldBy: [], alsoRemovedBy: [],
        addSeqs: [], absentSeqs: [], since: null, mine: false, origins: new Set(),
      };
      heldMap.set(key, g);
    }
    g.count++;
    if (o.kind === "add") {
      g.addSeqs.push(o.seq);
      const ph = partial.get(o.text) ?? { count: 0, heldBy: [] };
      ph.count++;
      for (const h of by) if (!ph.heldBy.some((x) => x.seq === h.seq)) ph.heldBy.push(h);
      partial.set(o.text, ph);
    } else {
      g.absentSeqs.push(o.seq);
    }
    if (o.origin) g.origins.add(o.origin);
    if (!g.authors.some((a) => a.name === o.name && a.at === o.at)) {
      g.authors.push({ name: o.name, at: o.at, mine: o.participant_id === R.id });
    }
    for (const h of by) {
      if (g.since == null || h.at < g.since) g.since = h.at;
      if (!g.heldBy.some((x) => x.seq === h.seq && x.mode === h.mode)) g.heldBy.push(h);
    }
    for (const x of view) {
      if (!live.has(x.seq) || x.kind !== "remove") continue;
      if (!targetsOf(x).includes(o.seq)) continue;
      if (!g.alsoRemovedBy.some((y) => y.seq === x.seq)) g.alsoRemovedBy.push({ name: x.name, at: x.at, seq: x.seq });
    }
  }
  for (const g of heldMap.values()) g.mine = g.authors.some((a) => a.mine);

  // A line with *some* standing assertions is not "held": it stays in entries with heldAssertions and
  // heldBy. Listing it here as well would count one assertion twice and inflate heldCount.
  for (const [key, g] of heldMap) {
    if (g.kind === "entry" && entries.has(g.text)) heldMap.delete(key);
  }

  const held = [...heldMap.values()]
    .map((g) => {
      const canRead = R.steward || g.mine;
      const out = {
        kind: g.kind,
        // Absent, not escaped: a reader who may not see a sealed line gets no string at all.
        text: canRead ? g.text : null,
        textWithheld: !!(g.text && !canRead),
        authors: g.authors.map((a) => ({ name: a.name, at: a.at, mine: a.mine })),
        ...(g.origins.size ? { origins: [...g.origins] } : {}),
        count: g.count,
        // Exactly five keys, and never a report id, a reporter or a note.
        heldBy: g.heldBy.map((h) => ({ name: h.name, at: h.at, seq: h.seq, reason: h.reason, mode: h.mode })),
        alsoRemovedBy: g.alsoRemovedBy,
        mine: g.mine,
        since: g.since ?? 0,
        overdue: g.heldBy.some((h) => overdueOf(h.at)),
        appealable: g.mine,
      };
      if (g.addSeqs.length) out.addSeqs = g.addSeqs;
      if (g.absentSeqs.length) out.absentSeqs = g.absentSeqs;
      return out;
    })
    .sort((a, b) => (b.since ?? 0) - (a.since ?? 0));

  /* ---- removed: nothing written disappears silently ---- */
  const removed = new Map();
  for (const o of view) {
    if (o.kind !== "add" || live.has(o.seq) || entries.has(o.text)) continue;
    if (holds.has(o.seq) || covers.has(o.seq)) continue;
    let r = removed.get(o.text);
    if (!r) {
      r = { text: o.text, authors: [], removedBy: [] };
      removed.set(o.text, r);
    }
    r.authors.push({ name: o.name, at: o.at });
    for (const x of view) {
      if (!live.has(x.seq)) continue;
      let how = null;
      if (x.kind === "retract" && x.target_seq === o.seq) how = "undo";
      if (x.kind === "remove" && targetsOf(x).includes(o.seq)) how = "remove";
      if (how && !r.removedBy.some((y) => y.seq === x.seq)) r.removedBy.push({ name: x.name, at: x.at, seq: x.seq, how, ...(x.origin ? { origin: x.origin } : {}) });
    }
  }

  /* ---- who says this line is wrong, and what they say instead ---- */
  const disputes = new Map();
  for (const o of view) {
    if (!live.has(o.seq) || o.kind !== "add" || !o.contradicts) continue;
    const list = disputes.get(o.contradicts) ?? [];
    list.push({ seq: o.seq, author: o.name, at: o.at, text: o.text, mine: o.participant_id === R.id });
    disputes.set(o.contradicts, list);
  }

  const entryList = [...entries.values()]
    .map((e) => {
      const ph = partial.get(e.text);
      return {
        entryId: e.entryId, text: e.text, authors: [...e.byAuthor.values()].sort((a, b) => a.at - b.at),
        assertions: e.assertions, firstAt: e.firstAt, lastAt: e.lastAt, addSeqs: e.addSeqs,
        subjectSnapshots: [...new Set(e.subjectSnapshots)], contradicts: e.contradicts ?? null,
        origins: [...e.origins],
        attachments: e.attach ? [...e.attach.values()] : [],
        disputedBy: (disputes.get(e.text) ?? []).sort((a, b) => a.at - b.at),
        ...(ph ? {
          heldAssertions: ph.count,
          heldBy: ph.heldBy.map((h) => ({ name: h.name, at: h.at, seq: h.seq, reason: h.reason, mode: h.mode })),
        } : {}),
      };
    })
    .sort((a, b) => a.firstAt - b.firstAt || (a.text < b.text ? -1 : a.text > b.text ? 1 : 0));

  const hasNone = absent.some((a) => a.kind === "none");
  const hasUnknown = absent.some((a) => a.kind === "unknown");
  let state;
  if (entryList.length) state = "text";
  else if (held.length) state = "held";
  else if (hasNone && hasUnknown) state = "disputed";
  else if (hasNone) state = "none";
  else if (hasUnknown) state = "unknown";
  else state = "unclaimed";

  const out = {
    cellId,
    seq: view.length ? view[view.length - 1].seq : 0,
    state,
    entries: entryList,
    absent: absent.sort((a, b) => b.at - a.at),
    removed: [...removed.values()].sort((a, b) => (b.removedBy[0]?.at ?? 0) - (a.removedBy[0]?.at ?? 0)),
    held,
    heldCount: held.length,
    updatedAt,
  };
  if (asOf != null) out.asOf = Number(asOf);
  return out;
}

/**
 * Resolve the file metadata of the add ops in one batch. Kept here (not in attachments.mjs) because
 * the op log is the only place that knows which files an assertion names; the storage module has no
 * opinion about liveness.
 */
function withAttachMeta(db, rows) {
  const ids = [];
  for (const r of rows) if (r.kind === "add") ids.push(...attachments.idsOf(r.attachments));
  if (!ids.length) return rows;
  const index = attachments.metaIndex(db, ids);
  return rows.map((r) => {
    if (r.kind !== "add") return r;
    const list = attachments.idsOf(r.attachments).map((id) => index.get(id)).filter(Boolean);
    return list.length ? { ...r, attachMeta: list } : r;
  });
}

export function cellOps(db, cellId) {
  return withAttachMeta(
    db,
    db.prepare("SELECT " + OP_COLS + " " + OP_FROM + " WHERE o.cell_id = ? ORDER BY o.seq ASC").all(cellId),
  );
}

/** Every add assertion that is live right now, with its file metadata. */
function liveAdds(db, cellId) {
  const rows = cellOps(db, cellId);
  const { live } = computeLive(rows);
  return rows.filter((o) => o.kind === "add" && live.has(o.seq));
}

/**
 * A download is authorised by the same fold that draws the board. A held, removed or retracted
 * assertion stops publishing its bytes for ordinary readers; its own author (and a steward, for a
 * held one) can still reach them, and an unreferenced staging upload is its uploader's alone.
 */
export function attachmentAccess(db, p, attachmentId) {
  const row = attachments.getAttachment(db, attachmentId);
  if (!row) return { status: 404, error: "not-found" };
  // Class, effective head, subgroup and a withdrawn lineage all fail here as the same 404.
  if (!cellFor(db, p, row.cell_id)) return { status: 404, error: "not-found" };
  const ops = cellOps(db, row.cell_id);
  const state = computeLive(ops);
  const held = new Set([...state.heldSeqs, ...state.covers.keys()]);
  const referencing = ops.filter(
    (o) => o.kind === "add" && attachments.idsOf(o.attachments).includes(row.id),
  );
  const viewer = readerFor(db, p);
  if (!attachments.mayDownload(db, viewer, row, { referencing, live: state.live, held })) {
    return { status: 404, error: "not-found" };
  }
  return { status: 200, attachment: row };
}

export function cellView(db, p, cellId) {
  const cell = cellFor(db, p, cellId);
  if (!cell) return null;
  return { ...foldCell(cellId, cellOps(db, cellId), readerFor(db, p)), lesson: cell };
}

export function dayView(db, p, date) {
  const lessons = db
    .prepare("SELECT " + CELL_COLS + " FROM cells c JOIN lessons l ON l.id = c.lesson_id WHERE l.date = ? AND " + ACCESS + " ORDER BY l.slot ASC, l.group_key ASC")
    .all(date, p.class_id, p.id, p.id);
  if (!lessons.length) return { date, lessons: [] };
  const ids = lessons.map((l) => l.cell_id);
  const rows = withAttachMeta(db, db
    .prepare("SELECT " + OP_COLS + " " + OP_FROM + " WHERE o.cell_id IN (" + ids.map(() => "?").join(",") + ") ORDER BY o.seq ASC")
    .all(...ids));
  const byCell = new Map(ids.map((id) => [id, []]));
  for (const r of rows) byCell.get(r.cell_id).push(r);
  const reader = readerFor(db, p);
  return {
    date,
    lessons: lessons.map((l) => ({
      lessonId: l.lesson_id,
      cellId: l.cell_id,
      slot: l.slot,
      startTime: l.start_time,
      subject: l.subject,
      group: l.group_key,
      cell: foldCell(l.cell_id, byCell.get(l.cell_id), reader),
    })),
  };
}

export function lessonDates(db, p) {
  return visibleDates(db, p);
}

export function defaultDate(db, p, today) {
  return defaultDateFor(db, p, today);
}

export function memberships(db, participantId) {
  return db
    .prepare("SELECT subject, group_key AS grp FROM memberships WHERE participant_id = ? ORDER BY subject")
    .all(participantId)
    .map((m) => ({ subject: m.subject, group: m.grp }));
}

export function authenticate(db, rawToken) {
  if (!rawToken || typeof rawToken !== "string") return null;
  const row = db
    .prepare("SELECT p.*, c.name AS class_name FROM participants p JOIN classes c ON c.id = p.class_id WHERE p.token_hash = ? AND p.revoked_at IS NULL")
    .get(sha256("td3:session:" + rawToken));
  if (!row) return null;
  return { ...row, memberships: memberships(db, row.id), steward: isSteward(db, row) };
}

export function revoke(db, participantId) {
  db.prepare("UPDATE participants SET revoked_at = ? WHERE id = ? AND revoked_at IS NULL").run(now(), participantId);
}

export function join(db, { code, name }, existing = null) {
  const clean = normText(name);
  if (!clean || clean.length > MAX_NAME) return { status: 400, error: "bad-name" };
  const c = db.prepare("SELECT * FROM codes WHERE code_hash = ? AND revoked = 0").get(sha256("td3:code:" + String(code ?? "")));
  if (!c) return { status: 404, error: "bad-code" };

  if (existing) {
    if (existing.class_id !== c.class_id) return { status: 400, error: "other-class" };
    db.prepare("INSERT OR REPLACE INTO memberships(participant_id, subject, group_key) VALUES(?,?,?)")
      .run(existing.id, c.subject, c.group_key);
    if (c.role === "steward") grantFromCode(db, existing, c.class_id);
    return { status: 200, participant: existing, class: { id: c.class_id }, memberships: memberships(db, existing.id), steward: isSteward(db, existing), added: true };
  }

  const raw = token();
  const id = newId("p_");
  db.prepare("INSERT INTO participants(id, class_id, name, token_hash, created_at) VALUES(?,?,?,?,?)")
    .run(id, c.class_id, clean, sha256("td3:session:" + raw), now());
  db.prepare("INSERT INTO memberships(participant_id, subject, group_key) VALUES(?,?,?)")
    .run(id, c.subject, c.group_key);
  const p = db.prepare("SELECT * FROM participants WHERE id = ?").get(id);
  if (c.role === "steward") grantFromCode(db, p, c.class_id);
  return {
    status: 200,
    token: raw,
    participant: p,
    class: { id: c.class_id },
    memberships: memberships(db, id),
    steward: isSteward(db, p),
    added: false,
  };
}

const RATE_LIMIT = Number(process.env.TD_RATE_LIMIT ?? 200);
const LINES_PER_AUTHOR = Number(process.env.TD_LINES_PER_AUTHOR ?? 20);
const LINES_PER_CELL = Number(process.env.TD_LINES_PER_CELL ?? 120);
const RATE_WINDOW = 60 * 60 * 1000;

/**
 * A retract whose transitive target is a hold is a *release*: it changes reach, so it needs restore
 * authority. The rule is stated once, here, so every route that can write an op (single, batch, form)
 * is covered by construction instead of by remembering to guard each one.
 */
function resolvesToHold(db, op, depth = 0) {
  if (!op || depth > 4) return false;
  if (op.kind === "hold") return true;
  if (op.kind === "retract" && op.target_seq != null) {
    const t = db.prepare("SELECT seq, kind, target_seq FROM ops WHERE seq = ?").get(op.target_seq);
    return resolvesToHold(db, t, depth + 1);
  }
  return false;
}

export function canRestore(db, p, cellId) {
  return isSteward(db, p) && !!cellFor(db, p, cellId);
}

/**
 * One writer for every verb. There is no precondition: a write is applied unless it is malformed,
 * out of scope, over a limit, or a replay of a key this participant already used.
 */
export function applyOp(db, p, cellId, input, meta = null) {
  const cell = cellFor(db, p, cellId);
  if (!cell) return { status: 404, error: "not-found" };
  const key = String(input?.opId ?? "");
  if (!OP_KEY.test(key)) return { status: 400, error: "bad-op-id" };

  const prior = db.prepare("SELECT * FROM ops WHERE participant_id = ? AND op_key = ?").get(p.id, key);
  if (prior) {
    // A key identifies one action forever. Reusing it on another cell, or for a different payload,
    // is a client bug: answering "replayed" would silently swallow a real second operation.
    if (prior.cell_id !== cellId) return { status: 400, error: "op-id-used-elsewhere" };
    const same =
      prior.kind === String(input?.kind ?? "") &&
      (prior.text ?? null) === (normText(input?.text) || null) &&
      (prior.contradicts ?? null) === (input?.contradicts ? normText(input.contradicts) : null) &&
      (prior.target_seq ?? null) === (input?.targetSeq != null ? Number(input.targetSeq) : null) &&
      (prior.targets ?? null) === (input?.targets != null ? JSON.stringify([...new Set((typeof input.targets === "string" ? input.targets.split(",") : input.targets).map(Number).filter((x) => x > 0))]) : null) &&
      // The canonical list is part of the payload: same key with other files is a different operation.
      JSON.stringify(attachments.idsOf(prior.attachments)) === JSON.stringify(attachments.canonicalIds(input?.attachments));
    if (!same) return { status: 400, error: "op-id-reused-with-different-payload" };
    return { status: 200, replayed: true, op: publicOp(prior), cell: cellView(db, p, cellId) };
  }

  const kind = String(input?.kind ?? "");
  let text = null;
  let target = null;
  let targets = null;
  let contradicts = null;
  let fileIds = null;
  if (kind === "remove") {
    let arr = input.targets;
    if (typeof arr === "string") arr = arr.split(",").map((x) => Number(String(x).trim())).filter((x) => x > 0);
    if (!Array.isArray(arr) || !arr.length) return { status: 400, error: "bad-targets" };
    const uniq = [...new Set(arr.map(Number))];
    for (const t of uniq) {
      const row = db.prepare("SELECT seq, cell_id, kind FROM ops WHERE seq = ?").get(t);
      if (!row || row.cell_id !== cellId || row.kind !== "add") return { status: 404, error: "not-found" };
    }
    targets = JSON.stringify(uniq);
    text = normText(input.text) || null;
  } else if (kind === "add") {
    text = normText(input.text);
    if (!text || text.length > MAX_TEXT) return { status: 400, error: "bad-text" };
    {
      const view = cellView(db, p, cellId);
      const mine = view.entries.filter((e) => e.authors.some((a) => a.mine));
      // The quota is per author, not per cell: one pupil must never be able to fill the lesson.
      if (mine.length >= LINES_PER_AUTHOR && !mine.some((e) => e.text === text)) {
        return { status: 400, error: "too-many-lines-for-you" };
      }
      if (view.entries.length >= LINES_PER_CELL && !view.entries.some((e) => e.text === text)) {
        return { status: 400, error: "cell-full" };
      }
      if (input.contradicts != null && String(input.contradicts) !== "") {
        contradicts = normText(input.contradicts);
        if (contradicts === text) return { status: 400, error: "bad-contradicts" };
        if (!view.entries.some((e) => e.text === contradicts)) return { status: 400, error: "bad-contradicts" };
      }
      // Default []: an old client (or an imported official/dev assertion) names no files and keeps
      // working unchanged. A null column and [] mean the same thing on replay.
      const wanted = attachments.canonicalIds(input.attachments);
      if (wanted == null) return { status: 400, error: "bad-attachments" };
      const liveNow = liveAdds(db, cellId);
      const liveFileIds = new Set(liveNow.flatMap((o) => attachments.idsOf(o.attachments)));
      // A batch (atomic savepoint or /api/ops) authorises reuse from a snapshot taken *before* its
      // first write. Otherwise remove-old-then-add-new would fail for files the batch itself just
      // unpublished. The set is server-derived from attachmentAccess and never comes from a body.
      const snapshot = meta && meta.allowedAttachmentIds instanceof Set ? meta.allowedAttachmentIds : null;
      for (const fid of wanted) {
        const file = db.prepare("SELECT id, cell_id, participant_id FROM attachments WHERE id = ?").get(fid);
        // Same cell only. Editing a line may reuse files already published there, but never a draft
        // upload by somebody else and never a file from another lesson.
        if (!file || file.cell_id !== cellId) return { status: 404, error: "not-found" };
        if (file.participant_id !== p.id && !liveFileIds.has(fid) && !(snapshot && snapshot.has(fid))) {
          return { status: 404, error: "not-found" };
        }
      }
      // The cap is the union of live files on the grouped entry, so two assertions of the same text
      // cannot amount to 20 files. Sequential remove-then-add inside one transaction sees the removal
      // already applied, so an edited entry is measured against what the reader will actually see.
      const union = new Set(wanted);
      for (const o of liveNow) if (o.text === text) for (const fid of attachments.idsOf(o.attachments)) union.add(fid);
      if (union.size > attachments.limits().maxCount) return { status: 400, error: "attachment-quota" };
      fileIds = JSON.stringify(wanted);
    }
  } else if (kind === "none" || kind === "unknown") {
    text = null;
  } else if (kind === "retract") {
    if (input?.targetSeq != null) {
      target = Number(input.targetSeq);
      if (!Number.isInteger(target) || target <= 0) return { status: 400, error: "bad-target" };
      const t = db.prepare("SELECT seq, cell_id FROM ops WHERE seq = ?").get(target);
      if (!t || t.cell_id !== cellId) return { status: 404, error: "not-found" };
    } else if (typeof input?.targetOpId === "string") {
      // A client op id is only unique per participant, so it is resolved inside this cell and
      // refused as ambiguous if two participants happened to use the same key.
      const rows = db.prepare("SELECT seq FROM ops WHERE cell_id = ? AND op_key = ?").all(cellId, input.targetOpId);
      if (!rows.length) return { status: 404, error: "not-found" };
      if (rows.length > 1) return { status: 400, error: "ambiguous-target" };
      target = rows[0].seq;
    } else {
      return { status: 400, error: "bad-target" };
    }
  } else {
    return { status: 400, error: "bad-kind" };
  }

  // Moderation reach is not a write anybody may borrow through the homework route.
  if (kind === "retract" && target != null) {
    const t = db.prepare("SELECT seq, kind, target_seq FROM ops WHERE seq = ?").get(target);
    if (resolvesToHold(db, t) && !canRestore(db, p, cellId)) return { status: 404, error: "not-found" };
  }

  const recent = db.prepare("SELECT COUNT(*) AS n FROM ops WHERE participant_id = ? AND at > ?").get(p.id, now() - RATE_WINDOW);
  if (recent.n >= RATE_LIMIT) return { status: 429, error: "rate-limited" };

  // What the subject was when this line was written. If the timetable is corrected afterwards, the
  // line is still shown, marked as written for the old subject instead of being silently relabelled.
  const subjectSnapshot = kind === "add" ? currentSubjectForCell(db, cell) : null;
  // Provenance is a server-side-only argument. No HTTP body field can reach it: the developer layer
  // passes {originId, originLabel} in `meta`, and every other caller passes nothing.
  const origin = meta && meta.originLabel ? String(meta.originLabel).slice(0, MAX_NAME) : null;
  const originId = meta && meta.originId ? String(meta.originId).slice(0, 64) : null;
  const proposalId = meta && meta.proposalId ? String(meta.proposalId).slice(0, 64) : null;
  const autoRuleId = meta && meta.autoRuleId ? String(meta.autoRuleId).slice(0, 64) : null;
  const adoptedBy = meta && meta.adoptedBy ? String(meta.adoptedBy).slice(0, 64) : null;
  const adoptedFor = meta && meta.adoptedFor ? String(meta.adoptedFor).slice(0, 64) : null;
  let seq;
  db.exec("SAVEPOINT homework_write");
  try {
    const r = db
      .prepare("INSERT INTO ops(op_key, cell_id, participant_id, kind, text, contradicts, targets, target_seq, at, subject_snapshot, origin, origin_id, proposal_id, auto_rule_id, adopted_by, adopted_for, attachments) VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)")
      .run(key, cellId, p.id, kind, text, contradicts, targets, target, now(), subjectSnapshot, origin, originId, proposalId, autoRuleId, adoptedBy, adoptedFor, fileIds);
    seq = Number(r.lastInsertRowid);
    db.exec("RELEASE homework_write");
  } catch (e) {
    try { db.exec("ROLLBACK TO homework_write; RELEASE homework_write"); } catch {}
    const again = db.prepare("SELECT * FROM ops WHERE participant_id = ? AND op_key = ?").get(p.id, key);
    if (again) return { status: 200, replayed: true, op: publicOp(again), cell: cellView(db, p, cellId) };
    throw e;
  }
  const op = db.prepare("SELECT * FROM ops WHERE seq = ?").get(seq);
  return { status: 201, op: publicOp(op), cell: cellView(db, p, cellId) };
}

/**
 * The files each add in this batch names that the caller may already see right now. Derived from the
 * pre-batch state (attachmentAccess) and handed to applyOp as a server-only snapshot, so a batch that
 * removes its own old assertion and re-adds the same files is authorised as one intention.
 */
export function attachmentReuseSet(db, p, ops) {
  const out = new Set();
  for (const o of Array.isArray(ops) ? ops : []) {
    if (!o || String(o.kind ?? "") !== "add") continue;
    const ids = attachments.canonicalIds(o.attachments);
    if (!ids) continue;
    for (const id of ids) if (attachmentAccess(db, p, id).status === 200) out.add(id);
  }
  return out;
}

export function applyBatch(db, p, ops) {
  if (!Array.isArray(ops) || ops.length > 50) return { status: 400, error: "bad-batch" };
  const allowedAttachmentIds = attachmentReuseSet(db, p, ops);
  const results = [];
  for (const o of ops) {
    try {
      const r = applyOp(db, p, String(o?.cellId ?? ""), o, { allowedAttachmentIds });
      results.push({ opId: o?.opId, ok: r.status < 400, status: r.status, replayed: r.replayed ?? false, op: r.op ?? null, cell: r.cell ?? null, error: r.error ?? null });
    } catch (e) {
      results.push({ opId: o?.opId, ok: false, status: 500, error: "server-error" });
    }
  }
  return { status: 200, results };
}

function publicOp(o) {
  return {
    opId: o.op_key, seq: o.seq, kind: o.kind, text: o.text ?? null, contradicts: o.contradicts ?? null,
    targetSeq: o.target_seq ?? null, at: o.at,
    // File ids, never names or bytes: enough for a client to preserve a replay of the same add.
    attachments: attachments.idsOf(o.attachments),
  };
}

/** One liveness pass, reused by the fold and by history, so the two can never disagree. */
function liveSet(ops) {
  return computeLive(ops).live;
}

/** The lesson row without any visibility test. Only for a read the caller has already authorised. */
export function lessonRow(db, cellId) {
  return db.prepare("SELECT " + CELL_COLS + " FROM cells c JOIN lessons l ON l.id = c.lesson_id WHERE c.id = ?").get(cellId) ?? null;
}

export function history(db, p, cellId, { limit = 50, before = null, asOf = null, allowWithoutCell = false } = {}) {
  const cell = cellFor(db, p, cellId) ?? (allowWithoutCell ? lessonRow(db, cellId) : null);
  if (!cell) return null;
  const all = cellOps(db, cellId);
  // as-of is a replay of the same pure fold over a prefix of the log, so it cannot drift from what a
  // reader actually saw at that point. Everything else (including the redaction rule below) is shared.
  const view = asOf == null ? all : all.filter((o) => o.seq <= Number(asOf));
  const live = liveSet(view);
  const holds = holdIndex(view);
  const reader = readerFor(db, p);
  const folded = foldCell(cellId, view, reader);
  // A sealed line can also appear on a remove row or on a contradicting add. Redact the *text*
  // wherever it appears, not only on the row that was held — otherwise the history hands back what
  // the board withholds.
  const sealedSeqs = new Set();
  const sealedTexts = new Set();
  if (!reader.steward) {
    for (const h of folded.held) {
      if (h.mine) continue;
      for (const s of h.addSeqs ?? []) sealedSeqs.add(s);
    }
    for (const o of view) if (o.kind === "add" && sealedSeqs.has(o.seq) && o.text) sealedTexts.add(o.text);
  }
  const max = Math.min(Math.max(Number(limit) || 50, 1), 200);
  const filtered = before == null ? view : view.filter((o) => o.seq < before);
  const rows = filtered.slice(-max);
  const ops = rows
    .slice()
    .reverse()
    .map((o) => {
      let retractedBy = null;
      let suppressedBy = null;
      for (const x of view) {
        if (!live.has(x.seq)) continue;
        if (x.kind === "retract" && x.target_seq === o.seq && (!retractedBy || x.seq > retractedBy.seq)) {
          retractedBy = { seq: x.seq, author: x.name, at: x.at };
        }
        if (x.kind === "remove" && o.kind === "add" && targetsOf(x).includes(o.seq)) {
          if (!suppressedBy || x.seq > suppressedBy.seq) suppressedBy = { seq: x.seq, author: x.name, at: x.at };
        }
      }
      const hold = holds.get(o.seq)?.[0] ?? null;
      const isSealed = !!o.text && (sealedSeqs.has(o.seq) || sealedTexts.has(o.text));
      const named = o.kind === "hold" ? hold : null;
      // A withheld line must not hand back its file list either: names are content.
      const fileIds = isSealed ? [] : attachments.idsOf(o.attachments);
      return {
        seq: o.seq, opId: o.op_key, kind: o.kind,
        text: isSealed ? null : (o.text ?? null),
        ...(isSealed ? { textWithheld: true } : {}),
        targetSeq: o.target_seq ?? null,
        targets: o.targets ? JSON.parse(o.targets) : null,
        author: o.name, at: o.at, live: live.has(o.seq),
        ...(o.kind === "hold" ? { reason: o.mod_reason ?? null, mode: o.cover_key ? "line" : "assertion" } : {}),
        ...(retractedBy ? { retractedBy } : {}),
        ...(suppressedBy ? { suppressedBy } : {}),
        ...(fileIds.length ? { attachments: fileIds } : {}),
        ...(named ? { held: true } : {}),
      };
    });
  const nextBefore = rows.length && rows[0].seq > 1 ? rows[0].seq : null;
  return {
    cellId, asOf: asOf == null ? null : Number(asOf),
    ops, nextBefore,
    cell: folded,
  };
}
