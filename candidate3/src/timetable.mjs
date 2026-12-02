import {
  normText, validDate, validTime, weekdayOf, daysBetween, dateRange,
  newId, now, stableStringify, parseJson, OP_KEY,
} from "./util.mjs";

/**
 * THE TIMETABLE IS A SET OF IMMUTABLE LESSON *LINEAGES* WITH APPEND-ONLY FULL-STATE VERSIONS.
 *
 * A lineage is one scheduled period that keeps its identity when it is edited, moved or cancelled.
 * Its homework cell belongs to the lineage, so homework follows a move by construction.
 *
 * Every statement lives in one append-only journal. A statement is live unless a live \`retract\`
 * names it, and a retract may only name older statements, so one reverse pass is exact — the same
 * rule the stage-1 homework fold uses.
 *
 * The head of a lineage is a live version that no live version supersedes. That is the whole
 * state machine:
 *
 *   claim            root version (creates the occurrence)
 *   amend            full-state successor; targets = the heads it replaces
 *   retract          withdraws any statement, including a retract or a whole pattern
 *   pattern          an explicit recurring template; its generated claims carry its pattern id
 *   anchor           a human decision binding an official item to a lineage (monument > measurement)
 *   keymap           a source-native item id bound to a lineage at import time (retractable)
 *   mapping          a declared alias for a source's subject/group names
 *   witness          an account's observation of its own official diary (see witness.mjs)
 *
 * Why full-state versions and not field patches: a patch chain has to be replayed in arrival order,
 * so two people who edit the same lesson end in an arbitrary order (peer 1 does exactly this). A
 * full-state version with explicit parents produces a visible *fork* instead, and a fork is resolved
 * by an amendment that names both heads. A retract of any version restores the previous head
 * automatically, so "undo" cannot leave a ghost lesson behind.
 */

const FOLD_CACHE = new WeakMap();

export function journalMax(db) {
  return Number(db.prepare("SELECT COALESCE(MAX(seq),0) AS m FROM journal").get().m);
}

function targetsOf(row) {
  const list = parseJson(row.targets, []);
  return Array.isArray(list) ? list.map(Number).filter((n) => Number.isInteger(n) && n > 0) : [];
}

export function foldTimetable(db, classId) {
  const max = journalMax(db);
  const hit = FOLD_CACHE.get(db);
  if (hit && hit.classId === classId && hit.max === max) return hit.fold;

  const rows = db
    .prepare(
      "SELECT j.seq, j.kind, j.lineage_id, j.targets, j.payload, j.participant_id, j.at, j.op_key, pt.name " +
      "FROM journal j JOIN participants pt ON pt.id = j.participant_id WHERE j.class_id = ? ORDER BY j.seq ASC"
    )
    .all(classId);

  const retracted = new Set();
  const live = new Set();
  for (let i = rows.length - 1; i >= 0; i--) {
    const r = rows[i];
    if (retracted.has(r.seq)) continue;
    live.add(r.seq);
    if (r.kind === "retract") for (const t of targetsOf(r)) retracted.add(t);
  }

  const bySeq = new Map(rows.map((r) => [r.seq, r]));
  const versions = new Map();
  const patterns = new Map();
  const anchors = new Map();
  const keymaps = new Map();
  const mappings = new Map();
  const witnesses = [];
  const adopts = new Map();

  const stmt = (r) => ({
    seq: r.seq, kind: r.kind, lineageId: r.lineage_id, targets: targetsOf(r),
    payload: parseJson(r.payload, {}), at: r.at, author: r.name, participantId: r.participant_id,
    opKey: r.op_key,
  });

  for (const r of rows) {
    if (!live.has(r.seq)) continue;
    if (r.kind === "claim" || r.kind === "amend") {
      const list = versions.get(r.lineage_id) ?? [];
      list.push(stmt(r));
      versions.set(r.lineage_id, list);
    } else if (r.kind === "pattern") {
      const s = stmt(r);
      if (s.payload.patternId) patterns.set(s.payload.patternId, s);
    } else if (r.kind === "anchor") {
      const s = stmt(r);
      anchors.set(s.payload.witnessSeq + ":" + s.payload.itemKey, s);
    } else if (r.kind === "keymap") {
      const s = stmt(r);
      keymaps.set(s.payload.source + "\u0000" + String(s.payload.sourceKey ?? ""), s);
    } else if (r.kind === "mapping") {
      const s = stmt(r);
      mappings.set(mappingKey(s.payload), s);
    } else if (r.kind === "witness") {
      witnesses.push(stmt(r));
    } else if (r.kind === "adopt") {
      const s = stmt(r);
      adopts.set(s.payload.witnessSeq + ":" + s.payload.itemKey, s);
    }
  }

  // Supersession: a version is dead as a head if a live version names it as a parent.
  const children = new Map();
  for (const list of versions.values()) {
    for (const v of list) for (const t of v.targets) {
      const l = children.get(t) ?? [];
      l.push(v.seq);
      children.set(t, l);
    }
  }
  // A lineage exists as soon as *any* version row names it, live or withdrawn. Otherwise a lineage
  // whose only claim was retracted would look like it never existed, and the lesson would reappear
  // as a baseline row — the exact ghost this model is supposed to make impossible.
  const allLineageIds = new Set();
  const deadByLineage = new Map();
  for (const r of rows) {
    if (r.kind !== "claim" && r.kind !== "amend") continue;
    allLineageIds.add(r.lineage_id);
    if (live.has(r.seq)) continue;
    const list = deadByLineage.get(r.lineage_id) ?? [];
    list.push(stmt(r));
    deadByLineage.set(r.lineage_id, list);
  }
  const lineages = new Map();
  for (const lineageId of allLineageIds) {
    const list = versions.get(lineageId) ?? [];
    const heads = list.filter((v) => !children.has(v.seq));
    const rootLive = list.some((v) => v.targets.length === 0);
    lineages.set(lineageId, {
      lineageId, live: list, heads: heads.sort((a, b) => a.seq - b.seq), rootLive,
      dead: deadByLineage.get(lineageId) ?? [],
    });
  }

  const fold = {
    classId, witnesses, patterns, anchors, keymaps, mappings, adopts,
    lineages, bySeq, rows, live, retracted,
    retractsOf(seq) {
      const out = [];
      for (const r of rows) if (live.has(r.seq) && r.kind === "retract" && targetsOf(r).includes(seq)) out.push(stmt(r));
      return out;
    },
    patternOf(id) { return id ? patterns.get(id) ?? null : null; },
    mappingFor(source, field, raw) { return mappings.get(source + "\u0000" + field + "\u0000" + raw) ?? null; },
  };
  FOLD_CACHE.set(db, { classId, max, fold });
  return fold;
}

function mappingKey(p) {
  return String(p.source) + "\u0000" + (p.subject ? "s" : "g") + "\u0000" + String(p.raw ?? "");
}

/* ------------------------------ access ------------------------------ */

/** A subject membership overrides the default track; this is the same rule as the stage-1 SQL. */
export function effectiveGroup(p, subject) {
  const m = (p.memberships ?? []).find((x) => x.subject === subject);
  if (m) return m.group;
  const d = (p.memberships ?? []).find((x) => x.subject === "*");
  return d ? d.group : null;
}

export function visibleTo(p, subject, group) {
  if (!group) return true;
  return effectiveGroup(p, subject) === group;
}

export function visibleToMembers(memberships, subject, group) {
  if (!group) return true;
  const m = (memberships ?? []).find((x) => x.subject === subject);
  const d = (memberships ?? []).find((x) => x.subject === "*");
  const g = m ? m.group : d ? d.group : null;
  return g === group;
}

export function canWriteGroup(p, subject, group) {
  if (!group) return true;
  return effectiveGroup(p, subject) === group;
}

/* --------------------------- occurrences --------------------------- */

const LESSON_COLS = "l.id, l.class_id, l.date, l.slot, l.start_time, l.subject, l.group_key, l.lineage_id, l.origin, l.pattern_id, c.id AS cell_id";

function lessonRow(db, classId, lineageId) {
  return db
    .prepare("SELECT " + LESSON_COLS + " FROM lessons l JOIN cells c ON c.lesson_id = l.id WHERE l.class_id = ? AND l.id = ?")
    .get(classId, lineageId);
}

function baselineHead(row) {
  return {
    seq: null, kind: "baseline", targets: [], at: 0, author: null,
    payload: {
      date: row.date, slot: row.slot, startTime: row.start_time, subject: row.subject,
      group: row.group_key, status: "scheduled", reason: null, patternId: row.pattern_id ?? null,
    },
  };
}

function stateOf(st, fallback) {
  const p = st.payload ?? {};
  return {
    date: String(p.date ?? fallback?.date ?? ""),
    slot: Number(p.slot ?? fallback?.slot ?? 0),
    startTime: String(p.startTime ?? fallback?.startTime ?? "00:00"),
    subject: String(p.subject ?? fallback?.subject ?? ""),
    group: String(p.group ?? fallback?.group ?? ""),
    status: p.status === "canceled" ? "canceled" : "scheduled",
    // Legacy native/web editors used this exact key format for Remove before the marker existed.
    removed: p.status === "canceled" && (p.removed ?? (p.weekdayDefault != null || /^ui_[0-9a-f]{32}$/.test(st.opKey ?? ""))),
    reason: p.reason ?? null,
    patternId: p.patternId ?? fallback?.patternId ?? null,
  };
}

function publicVersion(st, fold, isHead, successor) {
  return {
    seq: st.seq, kind: st.kind, at: st.at, author: st.author,
    targets: st.targets, live: fold.live.has(st.seq), head: isHead,
    supersededBy: successor ?? null,
    ...stateOf(st),
  };
}

/**
 * The full state of one occurrence. \`heads\` is a list because a fork is a real state: two people
 * amended the same lesson differently at the same time and the software refuses to pick one.
 */
export function occurrenceOf(db, classId, row, fold) {
  const f = fold ?? foldTimetable(db, classId);
  const lin = f.lineages.get(row.id);
  const base = baselineHead(row);
  const baselineBacked = !row.origin || row.origin === "seed";
  const baseline = {
    date: row.date, slot: row.slot, startTime: row.start_time,
    subject: row.subject, group: row.group_key, patternId: row.pattern_id ?? null, origin: row.origin ?? "seed",
  };
  if (!lin) {
    return {
      lineageId: row.id, lessonId: row.id, cellId: row.cell_id, baseline,
      heads: [stateOf(base)], head: stateOf(base),
      versions: [], fork: false, withdrawn: null, detached: false,
      pattern: row.pattern_id ? f.patterns.get(row.pattern_id) ?? null : null,
    };
  }
  const withdrawn = !lin.rootLive && !baselineBacked
    ? { at: lin.dead[0]?.at ?? 0, by: lin.dead.length ? f.retractsOf(lin.live[0]?.seq ?? lin.dead[0].seq) : [] }
    : null;
  const heads = withdrawn ? [] : (lin.heads.length ? lin.heads : [base]).map((h) => ({
    ...stateOf(h, baseline),
    seq: h.seq, at: h.at, author: h.author, kind: h.kind, targets: h.targets,
  }));
  const successor = new Map();
  for (const v of lin.live) for (const t of v.targets) {
    const list = successor.get(t) ?? [];
    list.push(v.seq);
    successor.set(t, list);
  }
  const versions = lin.live.map((v) => publicVersion(v, f, heads.some((h) => h.seq === v.seq), successor.get(v.seq) ?? null));
  for (const v of lin.dead) versions.push(publicVersion(v, f, false, successor.get(v.seq) ?? null));
  versions.sort((a, b) => a.at - b.at || (a.seq ?? 0) - (b.seq ?? 0));
  const head = heads[0] ?? stateOf(base);
  const patternId = head.patternId ?? baseline.patternId;
  const pat = patternId ? f.patterns.get(patternId) ?? null : null;
  const detached = !!patternId && !pat;
  return {
    lineageId: row.id, lessonId: row.id, cellId: row.cell_id, baseline,
    heads, head, versions,
    fork: heads.length > 1,
    withdrawn,
    detached,
    pattern: pat,
  };
}

function lineageIdsOnDate(db, classId, date) {
  const ids = new Set();
  for (const r of db.prepare("SELECT id FROM lessons WHERE class_id = ? AND date = ?").all(classId, date)) ids.add(r.id);
  for (const r of db
    .prepare("SELECT DISTINCT lineage_id AS id FROM journal WHERE class_id = ? AND kind IN ('claim','amend') AND json_extract(payload,'$.date') = ?")
    .all(classId, date)) {
    if (r.id) ids.add(r.id);
  }
  return [...ids];
}

/**
 * Everything that belongs to one date after the statements: the occurrences whose live head is on
 * this date, the ones that were moved away from it, and the withdrawn ones whose baseline was here.
 * A forked lineage appears on every date one of its heads names, flagged.
 */
export function occurrencesOnDate(db, classId, date) {
  const fold = foldTimetable(db, classId);
  const ids = lineageIdsOnDate(db, classId, date);
  const active = [];
  const movedOut = [];
  const withdrawn = [];
  const byCell = new Map();
  const all = new Map();
  for (const id of ids) {
    const row = lessonRow(db, classId, id);
    if (!row) continue;
    const occ = occurrenceOf(db, classId, row, fold);
    all.set(id, occ);
    byCell.set(occ.cellId, occ);
    if (occ.withdrawn) { withdrawn.push({ ...occ, date: row.date }); continue; }
    const here = occ.heads.filter((h) => h.date === date);
    if (here.length) {
      active.push({ ...occ, placements: here });
    } else if (row.date === date) {
      movedOut.push({ ...occ, movedTo: occ.head, movedFrom: row.date });
    }
  }
  const cmp = (a, b) =>
    (a.placements[0].slot - b.placements[0].slot) ||
    a.placements[0].startTime.localeCompare(b.placements[0].startTime) ||
    (a.placements[0].group || "").localeCompare(b.placements[0].group || "") ||
    a.lineageId.localeCompare(b.lineageId);
  active.sort(cmp);
  movedOut.sort((a, b) => a.baseline.slot - b.baseline.slot || a.lineageId.localeCompare(b.lineageId));
  withdrawn.sort((a, b) => a.baseline.slot - b.baseline.slot);
  return { date, active, movedOut, withdrawn, byCell, all };
}

export function occurrenceByCellId(db, classId, cellId) {
  const row = db
    .prepare("SELECT " + LESSON_COLS + " FROM lessons l JOIN cells c ON c.lesson_id = l.id WHERE l.class_id = ? AND c.id = ?")
    .get(classId, cellId);
  if (!row) return null;
  return occurrenceOf(db, classId, row);
}

export function visibleDates(db, p) {
  const fold = foldTimetable(db, p.class_id);
  const rows = db.prepare("SELECT id, date, subject, group_key, origin FROM lessons WHERE class_id = ?").all(p.class_id);
  const set = new Set();
  for (const row of rows) {
    const lin = fold.lineages.get(row.id);
    if (!lin) {
      if (visibleTo(p, row.subject, row.group_key)) set.add(row.date);
      continue;
    }
    const baselineBacked = !row.origin || row.origin === "seed";
    if (!lin.rootLive && !baselineBacked) continue;
    const heads = lin.rootLive ? lin.heads : [];
    let here = false;
    for (const h of heads) {
      const st = stateOf(h, null);
      if (!visibleTo(p, st.subject, st.group)) continue;
      if (st.date) set.add(st.date);
      if (st.date === row.date) here = true;
    }
    if (!here && visibleTo(p, row.subject, row.group_key)) set.add(row.date);
  }
  return [...set].sort();
}

export function defaultDateFor(db, p, today) {
  const dates = visibleDates(db, p);
  if (!dates.length) return today;
  if (dates.includes(today)) return today;
  return dates.find((d) => d >= today) ?? dates[dates.length - 1];
}

export function occurrenceByLineageId(db, classId, lineageId) {
  const row = lessonRow(db, classId, lineageId);
  if (!row) return null;
  return occurrenceOf(db, classId, row);
}

export function allOccurrenceDates(db, classId) {
  const set = new Set();
  for (const r of db.prepare("SELECT DISTINCT date FROM lessons WHERE class_id = ?").all(classId)) set.add(r.date);
  for (const r of db
    .prepare("SELECT DISTINCT json_extract(payload,'$.date') AS d FROM journal WHERE class_id = ? AND kind IN ('claim','amend')")
    .all(classId)) {
    if (r.d && validDate(r.d)) set.add(r.d);
  }
  return [...set].sort();
}

/** The subject currently on the head of a cell, snapshotted when homework is written. */
export function currentSubjectForCell(db, cell) {
  const occ = occurrenceByCellId(db, cell.class_id, cell.cell_id);
  return occ ? occ.head.subject : cell.subject;
}

/* --------------------------- write path --------------------------- */

function priorJournal(db, p, key) {
  return db.prepare("SELECT * FROM journal WHERE participant_id = ? AND op_key = ?").get(p.id, key);
}

/**
 * A replay returns the *result the statement already produced*, never the stored payload spread into
 * the response (payload fields would shadow the HTTP status). Idempotency is by (participant, opId)
 * plus body, so a client that retries after a timeout gets the same lineage, not a second lesson.
 */
function replayOf(prior, kind, input) {
  if (prior.kind !== kind) return null;
  const stored = parseJson(prior.payload, {});
  if (stableStringify(stored.input ?? null) !== stableStringify(input ?? null)) return null;
  const body = { op: { seq: prior.seq, kind, at: prior.at, lineageId: prior.lineage_id ?? null } };
  if (kind === "claim" || kind === "adopt") {
    body.lineageId = prior.lineage_id;
    body.lessonId = prior.lineage_id;
    body.cellId = prior.lineage_id ? "cel_" + String(prior.lineage_id).slice(4) : null;
    body.slot = stored.slot ?? null;
  }
  if (kind === "amend") {
    body.lineageId = prior.lineage_id;
    body.state = {
      date: stored.date, slot: stored.slot, startTime: stored.startTime,
      subject: stored.subject, group: stored.group, status: stored.status,
    };
    body.merge = !!stored.merge;
  }
  if (kind === "retract") body.op.targets = targetsOf(prior);
  if (kind === "pattern") body.pattern = { patternId: stored.patternId, from: stored.from, to: stored.to };
  return body;
}

function normalizeInput(kind, raw) {
  const x = { ...(raw ?? {}) };
  delete x.opId;
  if (kind === "claim") {
    return {
      date: String(x.date ?? ""), slot: x.slot == null ? null : Number(x.slot),
      startTime: String(x.startTime ?? ""), subject: normText(x.subject),
      group: normText(x.group ?? ""), allowParallel: !!x.allowParallel,
    };
  }
  if (kind === "amend") {
    const out = { lineageId: String(x.lineageId ?? ""), supersedes: x.supersedes ?? null };
    for (const k of ["date", "startTime", "subject", "group", "status", "reason"]) if (x[k] !== undefined) out[k] = k === "subject" || k === "group" ? normText(x[k]) : x[k];
    if (x.slot !== undefined) out.slot = Number(x.slot);
    return out;
  }
  if (kind === "retract") {
    const t = x.targets ?? (x.targetSeq != null ? [Number(x.targetSeq)] : []);
    return { targets: (Array.isArray(t) ? t : [t]).map(Number).filter((n) => Number.isInteger(n) && n > 0), reason: x.reason ? normText(x.reason) : null };
  }
  if (kind === "pattern") {
    return {
      from: String(x.from ?? ""), to: String(x.to ?? ""), periodDays: Number(x.periodDays ?? 7),
      parityAnchor: x.parityAnchor ? String(x.parityAnchor) : null,
      note: x.note ? normText(x.note) : null, supersede: !!x.supersede, overwrite: !!x.overwrite,
      slots: (Array.isArray(x.slots) ? x.slots : []).map((s) => ({
        weekday: Number(s?.weekday), startTime: String(s?.startTime ?? ""), subject: normText(s?.subject),
        group: normText(s?.group ?? ""), parity: s?.parity == null ? null : Number(s.parity),
        slotKey: normText(s?.slotKey ?? ""),
      })),
    };
  }
  if (kind === "anchor") return { witnessSeq: Number(x.witnessSeq), itemKey: String(x.itemKey ?? ""), lineageId: String(x.lineageId ?? ""), reason: x.reason ? normText(x.reason) : null };
  if (kind === "mapping") return { source: normText(x.source), subject: !!x.subject, raw: normText(x.raw), to: normText(x.to) };
  if (kind === "adopt") return { witnessSeq: Number(x.witnessSeq), itemKey: String(x.itemKey ?? ""), slot: x.slot == null ? null : Number(x.slot), allowParallel: !!x.allowParallel };
  return { ...x };
}

export function insertJournal(db, p, { kind, lineageId = null, targets = [], payload, opKey }) {
  const r = db
    .prepare("INSERT INTO journal(class_id, kind, lineage_id, targets, payload, participant_id, at, op_key) VALUES(?,?,?,?,?,?,?,?)")
    .run(p.class_id, kind, lineageId, JSON.stringify(targets.map(Number)), JSON.stringify(payload), p.id, now(), opKey);
  return Number(r.lastInsertRowid);
}

function stateForSeq(fold, seq, fallback) {
  const row = fold.bySeq.get(Number(seq));
  if (!row) return null;
  return stateOf({ seq: row.seq, opKey: row.op_key, payload: parseJson(row.payload, {}) }, fallback);
}

function nextSlot(occs, group) {
  let max = 0;
  for (const o of occs.active) for (const h of o.placements) if (h.status !== "canceled" && h.group === group && h.slot > max) max = h.slot;
  return max + 1;
}

function slotTaken(occs, slot, group) {
  // Canceled heads retain history, not a reservation in the active schedule. Check each head
  // independently: a scheduled fork still occupies its slot even if another head is canceled.
  for (const o of occs.active) for (const h of o.placements) if (h.status !== "canceled" && h.slot === slot && h.group === group) return o.lineageId;
  return null;
}

const RATE = Number(process.env.TD_RATE_LIMIT ?? 200);
const RATE_WINDOW = 60 * 60 * 1000;

function rateLimited(db, p) {
  const n = db.prepare("SELECT COUNT(*) AS n FROM journal WHERE participant_id = ? AND at > ?").get(p.id, now() - RATE_WINDOW);
  return n.n >= RATE;
}

/**
 * One writer for every timetable verb. Idempotent by (participant, opId); a replay returns the
 * stored result, a reused key with a different body is refused rather than swallowed.
 */
export function applyStatement(db, p, input, { trustedImport = false, removeCanceled = false } = {}) {
  const kind = String(input?.kind ?? "");
  const opKey = String(input?.opId ?? "");
  if (!OP_KEY.test(opKey)) return { status: 400, error: "bad-op-id" };
  if (!["claim", "amend", "retract", "pattern", "anchor", "mapping", "adopt"].includes(kind)) {
    return { status: 400, error: "bad-kind" };
  }
  const n = normalizeInput(kind, input);

  const prior = priorJournal(db, p, opKey);
  if (prior) {
    const r = replayOf(prior, kind, n);
    if (r) return { status: 200, replayed: true, ...r };
    return { status: 400, error: "op-id-reused-with-different-payload" };
  }
  if (!trustedImport && rateLimited(db, p)) return { status: 429, error: "rate-limited" };

  try {
    if (kind === "claim") return claim(db, p, n, opKey);
    if (kind === "amend") return amend(db, p, n, opKey, { removeCanceled });
    if (kind === "retract") return retract(db, p, n, opKey);
    if (kind === "pattern") return createPattern(db, p, n, opKey);
    if (kind === "anchor") return anchor(db, p, n, opKey);
    if (kind === "mapping") return mapping(db, p, n, opKey);
    if (kind === "adopt") return adopt(db, p, n, opKey);
  } catch (e) {
    const again = priorJournal(db, p, opKey);
    if (again) {
      const r = replayOf(again, kind, n);
      if (r) return { status: 200, replayed: true, ...r };
    }
    throw e;
  }
  return { status: 400, error: "bad-kind" };
}

function claim(db, p, n, opKey) {
  if (!validDate(n.date)) return { status: 400, error: "bad-date" };
  if (!validTime(n.startTime)) return { status: 400, error: "bad-time" };
  if (!n.subject || n.subject.length > 40) return { status: 400, error: "bad-subject" };
  if (n.group.length > 8) return { status: 400, error: "bad-group" };
  if (!canWriteGroup(p, n.subject, n.group)) return { status: 403, error: "not-your-group" };
  if (n.slot !== null && (!Number.isInteger(n.slot) || n.slot <= 0)) return { status: 400, error: "bad-slot" };

  db.exec("SAVEPOINT timetable_write");
  try {
    const occs = occurrencesOnDate(db, p.class_id, n.date);
    const slot = n.slot ?? nextSlot(occs, n.group);
    if (!n.allowParallel) {
      const taken = slotTaken(occs, slot, n.group);
      if (taken) { db.exec("ROLLBACK TO timetable_write; RELEASE timetable_write"); return { status: 409, error: "slot-taken", lineageId: taken }; }
    }
    const lessonId = "les_" + p.class_id + "_" + n.date.replace(/-/g, "") + "_" + newId("").slice(0, 8);
    const cellId = "cel_" + lessonId.slice(4);
    db.prepare("INSERT INTO lessons(id, class_id, date, slot, start_time, subject, group_key, lineage_id, origin) VALUES(?,?,?,?,?,?,?,?,?)")
      .run(lessonId, p.class_id, n.date, slot, n.startTime, n.subject, n.group, lessonId, "manual");
    db.prepare("INSERT INTO cells(id, class_id, lesson_id) VALUES(?,?,?)").run(cellId, p.class_id, lessonId);
    const payload = { date: n.date, slot, startTime: n.startTime, subject: n.subject, group: n.group, status: "scheduled", reason: null, input: n };
    const seq = insertJournal(db, p, { kind: "claim", lineageId: lessonId, targets: [], payload, opKey });
    db.exec("RELEASE timetable_write");
    return { status: 201, op: { seq, kind: "claim", lineageId: lessonId, at: now() }, lineageId: lessonId, lessonId, cellId, slot };
  } catch (e) {
    try { db.exec("ROLLBACK TO timetable_write; RELEASE timetable_write"); } catch {}
    throw e;
  }
}

function amend(db, p, n, opKey, { removeCanceled = false } = {}) {
  const row = db.prepare("SELECT " + LESSON_COLS + " FROM lessons l JOIN cells c ON c.lesson_id = l.id WHERE l.class_id = ? AND l.id = ?")
    .get(p.class_id, n.lineageId);
  if (!row) return { status: 404, error: "not-found" };
  const fold = foldTimetable(db, p.class_id);
  const occ = occurrenceOf(db, p.class_id, row, fold);
  if (occ.withdrawn) return { status: 409, error: "withdrawn" };
  // Visibility is per *version*: a lesson split into two subgroups gives each subgroup one visible
  // head, and each may amend or branch its own without ever touching the other's.
  const liveVisible = occ.versions.filter((v) => v.live && visibleTo(p, v.subject, v.group));
  const visibleHeads = occ.heads.filter((h) => visibleTo(p, h.subject, h.group));
  if (!visibleHeads.length && !liveVisible.length) return { status: 404, error: "not-found" };

  let parents;
  if (n.supersedes == null) {
    const candidates = visibleHeads.length ? visibleHeads : [{ seq: null, ...occ.baseline }];
    if (candidates.length !== 1) {
      return { status: 409, error: "fork-requires-supersedes", heads: candidates.map((h) => ({ seq: h.seq, date: h.date, slot: h.slot, startTime: h.startTime, subject: h.subject, group: h.group, author: h.author, at: h.at })) };
    }
    parents = candidates[0].seq == null ? [] : [candidates[0].seq];
  } else {
    parents = (Array.isArray(n.supersedes) ? n.supersedes : [n.supersedes]).map(Number).filter((x) => Number.isInteger(x) && x > 0);
    if (!parents.length) return { status: 400, error: "bad-supersedes" };
    // An amendment may name *any live version*, not only the head. A queued offline edit therefore
    // never gets refused because the world moved on: it branches, and the branch is visible and
    // resolvable. (Refusing a stale parent would silently throw away a pupil's correction.)
    const liveSeqs = occ.versions.filter((v) => v.live).map((v) => v.seq).filter((x) => x != null);
    for (const t of parents) {
      if (!liveSeqs.includes(t)) return { status: 409, error: "not-live", seq: t, live: liveSeqs };
      if (!liveVisible.some((v) => v.seq === t)) return { status: 404, error: "not-found" };
    }
  }

  const base = parents.length
    ? stateForSeq(fold, parents[0], occ.baseline)
    : { ...occ.baseline, status: "scheduled", reason: null };
  if (!base) return { status: 404, error: "not-found" };
  const next = { ...base };
  if (n.date !== undefined) {
    if (!validDate(n.date)) return { status: 400, error: "bad-date" };
    next.date = n.date;
  }
  if (n.slot !== undefined) {
    if (!Number.isInteger(n.slot) || n.slot <= 0) return { status: 400, error: "bad-slot" };
    next.slot = n.slot;
  }
  if (n.startTime !== undefined) {
    if (!validTime(n.startTime)) return { status: 400, error: "bad-time" };
    next.startTime = n.startTime;
  }
  if (n.subject !== undefined) {
    if (!n.subject || n.subject.length > 40) return { status: 400, error: "bad-subject" };
    next.subject = n.subject;
  }
  if (n.group !== undefined) {
    if (n.group.length > 8) return { status: 400, error: "bad-group" };
    next.group = n.group;
  }
  if (n.status !== undefined) next.status = n.status === "canceled" ? "canceled" : "scheduled";
  if (n.reason !== undefined) next.reason = n.reason ? String(n.reason).slice(0, 200) : null;
  if (!canWriteGroup(p, next.subject, next.group)) return { status: 403, error: "not-your-group" };

  const changed = ["date", "slot", "startTime", "subject", "group", "status"].some((k) => next[k] !== base[k])
    || (removeCanceled && next.status === "canceled" && !base.removed);
  // A merge is meaningful even when it keeps a branch's value: it is the *resolution* of the fork.
  if (!changed && parents.length < 2 && (n.reason ?? null) === (base.reason ?? null)) {
    return { status: 400, error: "empty-amend" };
  }

  // A correction is never refused because the board moved on, so an amendment that lands on an
  // occupied slot is *allowed* — and reported, so the collision is visible instead of decided by
  // whoever wrote last. (A new claim is different: refusing a claim is safe, the client can retry.)
  const collisions = [];
  if (next.status !== "canceled" && (next.date !== base.date || next.slot !== base.slot || next.group !== base.group)) {
    for (const o of occurrencesOnDate(db, p.class_id, next.date).active) {
      if (o.lineageId === n.lineageId) continue;
      for (const h of o.placements) {
        if (h.status !== "canceled" && h.slot === next.slot && h.group === next.group) collisions.push({ lineageId: o.lineageId, cellId: o.cellId, subject: h.subject, startTime: h.startTime });
      }
    }
  }
  const payload = { ...next, removed: next.status === "canceled" && (removeCanceled || !!base.removed), merge: parents.length > 1, input: n };
  const seq = insertJournal(db, p, { kind: "amend", lineageId: n.lineageId, targets: parents, payload, opKey });
  return {
    status: 201,
    op: { seq, kind: "amend", lineageId: n.lineageId, at: now(), targets: parents },
    lineageId: n.lineageId, state: next, merge: parents.length > 1,
    ...(collisions.length ? { slotCollision: collisions } : {}),
  };
}

function retract(db, p, n, opKey) {
  const targets = new Set(n.targets);
  if (!targets.size) return { status: 400, error: "bad-target" };
  for (const t of targets) {
    const row = db.prepare("SELECT seq, class_id, kind FROM journal WHERE seq = ?").get(t);
    if (!row || row.class_id !== p.class_id) return { status: 404, error: "not-found" };
  }
  db.exec("SAVEPOINT timetable_write");
  try {
    const fold = foldTimetable(db, p.class_id);
    const cascade = new Set();
    const kept = [];
    for (const t of [...targets]) {
      const row = db.prepare("SELECT * FROM journal WHERE seq = ?").get(t);
      if (!row) continue;
      const payload = parseJson(row.payload, {});
      if (row.kind === "pattern" && payload.patternId) {
        // A pattern is a template: withdrawing it withdraws the occurrences it generated *and that
        // nobody has corrected since*. Corrected ones stay, detached from the withdrawn template.
        for (const [lineageId, lin] of fold.lineages) {
          const head = lin.heads[0];
          if (!head || head.payload?.patternId !== payload.patternId) continue;
          if (head.targets.length > 0) { kept.push({ lineageId, reason: "amended" }); continue; }
          // A timetable statement is not a decision about homework. A generated lesson is withdrawn
          // only while it is untouched: a correction or *any* written homework keeps it, and the
          // withdrawal says why it was kept.
          const cell = db.prepare("SELECT c.id AS cell_id FROM lessons l JOIN cells c ON c.lesson_id = l.id WHERE l.id = ?").get(lineageId);
          if (cell && db.prepare("SELECT 1 FROM ops WHERE cell_id = ? LIMIT 1").get(cell.cell_id)) {
            kept.push({ lineageId, cellId: cell.cell_id, reason: "homework" });
            continue;
          }
          if (head.seq && fold.live.has(head.seq) && !isSuperseded(fold, head.seq)) cascade.add(head.seq);
        }
      }
      if (row.kind === "witness") {
        // Keymaps and adoptions minted from this witness are derived from it; they go with it.
        for (const km of fold.keymaps.values()) if (Number(km.payload.witnessSeq) === t) cascade.add(km.seq);
        for (const ad of fold.adopts.values()) {
          if (Number(ad.payload.witnessSeq) !== t) continue;
          cascade.add(ad.seq);
          // The lesson the adoption created goes with it, unless a person has amended it since.
          const claimSeq = Number(ad.payload.claimSeq);
          if (claimSeq && fold.live.has(claimSeq) && !isSuperseded(fold, claimSeq)) cascade.add(claimSeq);
        }
      }
    }
    for (const c of cascade) targets.add(c);
    const payload = { input: { ...n, targets: [...targets].sort((a, b) => a - b) }, cascade: [...cascade].sort((a, b) => a - b), kept };
    const seq = insertJournal(db, p, { kind: "retract", targets: [...targets], payload, opKey });
    db.exec("RELEASE timetable_write");
    return { status: 201, op: { seq, kind: "retract", at: now(), targets: [...targets].sort((a, b) => a - b), cascade: payload.cascade, kept } };
  } catch (e) {
    try { db.exec("ROLLBACK TO timetable_write; RELEASE timetable_write"); } catch {}
    throw e;
  }
}

function isSuperseded(fold, seq) {
  for (const lin of fold.lineages.values()) for (const v of lin.live) if (v.targets.includes(seq)) return true;
  return false;
}

/* ------------------------------ patterns ------------------------------ */

function validateSlots(p, slots) {
  if (!Array.isArray(slots) || !slots.length || slots.length > 60) return { error: "bad-slots" };
  const out = [];
  for (const s of slots) {
    if (!Number.isInteger(s.weekday) || s.weekday < 1 || s.weekday > 7) return { error: "bad-weekday" };
    if (!validTime(s.startTime)) return { error: "bad-time" };
    if (!s.subject || s.subject.length > 40) return { error: "bad-subject" };
    if (!canWriteGroup(p, s.subject, s.group)) return { error: "not-your-group" };
    if (s.parity !== null && s.parity !== 0 && s.parity !== 1) return { error: "bad-parity" };
    out.push({ slotKey: s.slotKey || "s" + (out.length + 1), weekday: s.weekday, parity: s.parity, startTime: s.startTime, subject: s.subject, group: s.group });
  }
  return { slots: out };
}

/**
 * Materialise a plan. The cycle index is anchored to an explicit date, so no ISO week number (and
 * therefore no week 53 or year boundary) can flip an alternating schedule.
 */
export function patternPlan(from, to, slots, periodDays, parityAnchor) {
  const plan = [];
  const anchor = parityAnchor ?? from;
  for (const date of dateRange(from, to)) {
    const wd = weekdayOf(date);
    const cycle = periodDays === 14 ? (((Math.floor(daysBetween(anchor, date) / 7) % 2) + 2) % 2) : 0;
    const day = slots.filter((s) => s.weekday === wd && (s.parity === null || s.parity === cycle));
    if (!day.length) continue;
    const starts = [...new Set(day.map((s) => s.startTime))].sort();
    for (const s of day) plan.push({ date, slot: starts.indexOf(s.startTime) + 1, ...s });
  }
  return plan;
}

function createPattern(db, p, n, opKey) {
  if (!validDate(n.from) || !validDate(n.to) || n.from > n.to) return { status: 400, error: "bad-range" };
  if (Math.abs(daysBetween(n.from, n.to)) > 400) return { status: 400, error: "range-too-large" };
  if (n.periodDays !== 7 && n.periodDays !== 14) return { status: 400, error: "bad-period" };
  if (n.periodDays === 14 && (!n.parityAnchor || !validDate(n.parityAnchor))) return { status: 400, error: "bad-anchor" };
  const v = validateSlots(p, n.slots);
  if (v.error) return { status: 400, error: v.error };
  if (n.periodDays === 7 && v.slots.some((s) => s.parity !== null)) return { status: 400, error: "bad-parity" };

  const fold = foldTimetable(db, p.class_id);
  const liveOverlap = [...fold.patterns.values()].filter((pat) => {
    const from = String(pat.payload.from ?? "");
    const to = String(pat.payload.to ?? "");
    return !(to < n.from || from > n.to);
  });
  if (liveOverlap.length && !n.supersede) {
    return { status: 409, error: "pattern-overlap", patterns: liveOverlap.map((x) => ({ seq: x.seq, from: x.payload.from, to: x.payload.to })) };
  }

  const plan = patternPlan(n.from, n.to, v.slots, n.periodDays, n.parityAnchor);
  // The board is read once, before anything is written: resolving it again after each insert would
  // be quadratic (a school year of slots is >1000 occurrences).
  const board = new Map();
  for (const date of new Set(plan.map((c) => c.date))) {
    for (const o of occurrencesOnDate(db, p.class_id, date).active) {
      for (const h of o.placements) if (h.status !== "canceled") board.set(h.date + "|" + h.slot + "|" + h.group, { lineageId: o.lineageId, startTime: h.startTime, subject: h.subject });
    }
  }
  const conflicts = [];
  const planned = new Set();
  for (const c of plan) {
    const k = c.date + "|" + c.slot + "|" + c.group;
    const hit = board.get(k);
    if (hit) {
      if (hit.startTime === c.startTime && hit.subject === c.subject) continue;
      conflicts.push({ lineageId: hit.lineageId, date: c.date, slot: c.slot, group: c.group, existing: { startTime: hit.startTime, subject: hit.subject }, incoming: { startTime: c.startTime, subject: c.subject } });
      continue;
    }
    if (planned.has(k)) return { status: 409, error: "slot-conflict", conflicts: [{ date: c.date, slot: c.slot, group: c.group, existing: "the pattern itself" }] };
    planned.add(k);
  }
  if (conflicts.length && !n.overwrite) {
    return { status: 409, error: "slot-conflict", conflicts: conflicts.slice(0, 20) };
  }

  const patternId = "pat_" + newId("").slice(0, 12);
  db.exec("SAVEPOINT timetable_write");
  try {
    const created = [];
    for (const pat of liveOverlap) {
      insertJournal(db, p, {
        kind: "retract", targets: [pat.seq],
        payload: { input: { targets: [pat.seq], reason: "replaced by pattern " + patternId }, cascade: [] },
        opKey: "auto_" + newId("").slice(0, 20),
      });
    }
    for (const c of conflicts) {
      // Never delete a lesson a person wrote: cancel it, visibly and reversibly.
      const occ = occurrenceByLineageId(db, p.class_id, c.lineageId);
      if (!occ || occ.withdrawn || !occ.heads.length) continue;
      const targets = occ.heads.map((h) => h.seq).filter((x) => x != null);
      insertJournal(db, p, {
        kind: "amend", lineageId: c.lineageId, targets,
        payload: { ...occ.heads[0], status: "canceled", reason: "replaced by pattern " + patternId, input: { reason: "pattern" } },
        opKey: "auto_" + newId("").slice(0, 20),
      });
    }
    const patSeq = insertJournal(db, p, {
      kind: "pattern", targets: [],
      payload: {
        patternId, from: n.from, to: n.to, periodDays: n.periodDays, parityAnchor: n.parityAnchor,
        note: n.note, slots: v.slots, input: n,
      },
      opKey,
    });
    let reused = 0;
    for (const c of plan) {
      const hit = board.get(c.date + "|" + c.slot + "|" + c.group);
      if (hit && hit.startTime === c.startTime && hit.subject === c.subject) { reused++; continue; }
      if (hit) continue; // cancelled by overwrite
      const lessonId = "les_" + p.class_id + "_" + c.date.replace(/-/g, "") + "_" + c.slot + (c.group ? "_" + c.group : "") + "_" + patternId.slice(4, 10);
      const exists = db.prepare("SELECT id FROM lessons WHERE id = ?").get(lessonId);
      const lineageId = exists ? lessonId + "_" + newId("").slice(0, 4) : lessonId;
      db.prepare("INSERT INTO lessons(id, class_id, date, slot, start_time, subject, group_key, lineage_id, origin, pattern_id) VALUES(?,?,?,?,?,?,?,?,?,?)")
        .run(lineageId, p.class_id, c.date, c.slot, c.startTime, c.subject, c.group, lineageId, "pattern", patternId);
      db.prepare("INSERT INTO cells(id, class_id, lesson_id) VALUES(?,?,?)").run("cel_" + lineageId.slice(4), p.class_id, lineageId);
      insertJournal(db, p, {
        kind: "claim", lineageId, targets: [],
        payload: { date: c.date, slot: c.slot, startTime: c.startTime, subject: c.subject, group: c.group, status: "scheduled", reason: null, patternId, input: null },
        opKey: "gen_" + patternId.slice(4) + "_" + newId("").slice(0, 12),
      });
      created.push({ lineageId, cellId: "cel_" + lineageId.slice(4), date: c.date, slot: c.slot, group: c.group, subject: c.subject });
    }
    db.exec("RELEASE timetable_write");
    return {
      status: 201,
      op: { seq: patSeq, kind: "pattern", at: now() },
      pattern: { patternId, from: n.from, to: n.to, periodDays: n.periodDays, parityAnchor: n.parityAnchor, created: created.length, reused, conflicts: conflicts.length, superseded: liveOverlap.length },
      created,
    };
  } catch (e) {
    try { db.exec("ROLLBACK TO timetable_write; RELEASE timetable_write"); } catch {}
    throw e;
  }
}

/* ---------------------------- anchors ---------------------------- */

function anchor(db, p, n, opKey) {
  const fold = foldTimetable(db, p.class_id);
  const w = fold.witnesses.find((x) => x.seq === n.witnessSeq);
  if (!w) return { status: 404, error: "not-found" };
  const item = db.prepare("SELECT * FROM witness_items WHERE journal_seq = ? AND item_key = ?").get(n.witnessSeq, n.itemKey);
  if (!item) return { status: 404, error: "not-found" };
  const occ = occurrenceByLineageId(db, p.class_id, n.lineageId);
  if (!occ || occ.withdrawn) return { status: 404, error: "not-found" };
  // Group security: a resolver may only bind an item and an occurrence they can both see.
  if (!visibleTo(p, item.subject ?? "", item.group_key ?? "")) return { status: 404, error: "not-found" };
  if (!occ.heads.some((h) => visibleTo(p, h.subject, h.group))) return { status: 404, error: "not-found" };
  const key = n.witnessSeq + ":" + n.itemKey;
  if (fold.anchors.has(key)) return { status: 409, error: "already-anchored" };
  if (fold.adopts.has(key)) return { status: 409, error: "already-adopted" };
  const payload = { witnessSeq: n.witnessSeq, itemKey: n.itemKey, lineageId: n.lineageId, reason: n.reason, input: n };
  const seq = insertJournal(db, p, { kind: "anchor", lineageId: n.lineageId, targets: [], payload, opKey });
  return { status: 201, op: { seq, kind: "anchor", at: now(), lineageId: n.lineageId } };
}

function mapping(db, p, n, opKey) {
  if (!n.source || n.source.length > 40) return { status: 400, error: "bad-source" };
  if (!n.raw || n.raw.length > 40) return { status: 400, error: "bad-raw" };
  if (!n.to || n.to.length > 40) return { status: 400, error: "bad-to" };
  if (n.subject && n.to.length > 40) return { status: 400, error: "bad-to" };
  if (!n.subject && n.to.length > 8) return { status: 400, error: "bad-to" };
  const fold = foldTimetable(db, p.class_id);
  const key = mappingKey(n);
  const have = fold.mappings.get(key);
  if (have) {
    if (String(have.payload.to) === n.to) return { status: 200, replayed: true, op: { seq: have.seq, kind: "mapping", at: have.at } };
    return { status: 409, error: "mapping-exists", seq: have.seq, to: have.payload.to };
  }
  const payload = { ...n, input: n };
  const seq = insertJournal(db, p, { kind: "mapping", targets: [], payload, opKey });
  return { status: 201, op: { seq, kind: "mapping", at: now() } };
}

function adopt(db, p, n, opKey) {
  const fold = foldTimetable(db, p.class_id);
  const w = fold.witnesses.find((x) => x.seq === n.witnessSeq);
  if (!w) return { status: 404, error: "not-found" };
  const item = db.prepare("SELECT * FROM witness_items WHERE journal_seq = ? AND item_key = ?").get(n.witnessSeq, n.itemKey);
  if (!item) return { status: 404, error: "not-found" };
  if (fold.anchors.has(n.witnessSeq + ":" + n.itemKey) || fold.adopts.has(n.witnessSeq + ":" + n.itemKey)) {
    return { status: 409, error: "already-linked" };
  }
  if (!validDate(item.date)) return { status: 400, error: "bad-date" };
  const subject = normText(item.subject ?? "");
  if (!subject) return { status: 400, error: "bad-subject" };
  // A whole-class official row for a subject the class splits is that observer's own track.
  let group = item.group_key ?? "";
  if (!group) {
    const occs = occurrencesOnDate(db, p.class_id, item.date);
    const split = occs.active.some((o) => o.placements.some((h) => h.subject === subject && h.group !== ""));
    if (split) group = effectiveGroup(p, subject) ?? "";
  }
  if (!canWriteGroup(p, subject, group)) return { status: 403, error: "not-your-group" };
  const startTime = validTime(item.start_time ?? "") ? item.start_time : "00:00";

  db.exec("SAVEPOINT timetable_write");
  try {
    const occs = occurrencesOnDate(db, p.class_id, item.date);
    let slot = Number.isInteger(n.slot) && n.slot > 0 ? n.slot : (item.slot ?? nextSlot(occs, group));
    if (!n.allowParallel && slotTaken(occs, slot, group)) slot = nextSlot(occs, group);
    const lessonId = "les_" + p.class_id + "_" + item.date.replace(/-/g, "") + "_" + newId("").slice(0, 8);
    const cellId = "cel_" + lessonId.slice(4);
    db.prepare("INSERT INTO lessons(id, class_id, date, slot, start_time, subject, group_key, lineage_id, origin) VALUES(?,?,?,?,?,?,?,?,?)")
      .run(lessonId, p.class_id, item.date, slot, startTime, subject, group, lessonId, "adopt");
    db.prepare("INSERT INTO cells(id, class_id, lesson_id) VALUES(?,?,?)").run(cellId, p.class_id, lessonId);
    const claimSeq = insertJournal(db, p, {
      kind: "claim", lineageId: lessonId, targets: [],
      payload: {
        date: item.date, slot, startTime, subject, group,
        status: item.item_status === "canceled" ? "canceled" : "scheduled",
        reason: item.item_status === "canceled" ? "the official diary lists this lesson as canceled" : null,
        input: null,
      },
      opKey: "auto_" + newId("").slice(0, 20),
    });
    const adoptSeq = insertJournal(db, p, {
      kind: "adopt", lineageId: lessonId, targets: [],
      payload: { witnessSeq: n.witnessSeq, itemKey: n.itemKey, lineageId: lessonId, claimSeq, input: n },
      opKey,
    });
    db.exec("RELEASE timetable_write");
    return { status: 201, op: { seq: adoptSeq, kind: "adopt", at: now(), lineageId: lessonId }, lineageId: lessonId, lessonId, cellId, slot };
  } catch (e) {
    try { db.exec("ROLLBACK TO timetable_write; RELEASE timetable_write"); } catch {}
    throw e;
  }
}

/* ---------------------------- read helpers ---------------------------- */

export function listPatterns(db, classId) {
  const fold = foldTimetable(db, classId);
  return [...fold.patterns.values()]
    .map((x) => ({ seq: x.seq, author: x.author, at: x.at, ...x.payload, live: true }))
    .sort((a, b) => String(a.from).localeCompare(String(b.from)));
}

export function timetableHistory(db, classId, { limit = 50, before = null } = {}) {
  const fold = foldTimetable(db, classId);
  const rows = db
    .prepare(
      "SELECT j.seq, j.kind, j.lineage_id, j.targets, j.payload, j.at, pt.name " +
      "FROM journal j JOIN participants pt ON pt.id = j.participant_id WHERE j.class_id = ? ORDER BY j.seq ASC"
    )
    .all(classId);
  const filtered = before == null ? rows : rows.filter((r) => r.seq < before);
  const max = Math.min(Math.max(Number(limit) || 50, 1), 200);
  const page = filtered.slice(-max);
  const out = page.reverse().map((r) => ({
    seq: r.seq, kind: r.kind, lineageId: r.lineage_id ?? null,
    targets: targetsOf(r), at: r.at, author: r.name, live: fold.live.has(r.seq),
    summary: summarise(r),
    retractedBy: fold.live.has(r.seq) ? null : fold.retractsOf(r.seq).map((x) => ({ seq: x.seq, author: x.author, at: x.at }))[0] ?? null,
  }));
  const nextBefore = page.length && page[page.length - 1].seq > 1 ? page[page.length - 1].seq : null;
  return { ops: out, nextBefore };
}

function summarise(row) {
  const p = parseJson(row.payload, {});
  if (row.kind === "claim") return (p.subject ?? "") + " " + (p.date ?? "") + " · slot " + (p.slot ?? "");
  if (row.kind === "amend") {
    const bits = [];
    for (const k of ["date", "slot", "startTime", "subject", "group", "status"]) if (p[k] != null) bits.push(k + "=" + p[k]);
    return (p.merge ? "merge: " : "") + bits.join(" ");
  }
  if (row.kind === "retract") return "withdraws #" + targetsOf(row).join(", #");
  if (row.kind === "pattern") return "pattern " + (p.from ?? "") + ".." + (p.to ?? "") + " every " + (p.periodDays ?? 7) + "d";
  if (row.kind === "anchor") return "anchor item " + (p.itemKey ?? "") + " → " + (p.lineageId ?? "");
  if (row.kind === "keymap") return "source key " + (p.sourceKey ?? "") + " → " + (p.lineageId ?? "");
  if (row.kind === "mapping") return "alias " + (p.source ?? "") + "/" + (p.raw ?? "") + " → " + (p.to ?? "");
  if (row.kind === "witness") return "witness " + (p.source ?? "") + "/" + (p.witnessId ?? "") + " (" + (p.status ?? "") + ", " + ((p.dates ?? []).length) + " dates)";
  if (row.kind === "adopt") return "adopted witness item " + (p.itemKey ?? "");
  return row.kind;
}
