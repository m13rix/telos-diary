import {
  normText, validDate, validTime, now, parseJson, contentHash, newId, addDays,
} from "./util.mjs";

const RATE = Number(process.env.TD_RATE_LIMIT ?? 200);
const RATE_WINDOW = 60 * 60 * 1000;

function rateLimited(db, p) {
  const n = db.prepare("SELECT COUNT(*) AS n FROM journal WHERE participant_id = ? AND at > ?").get(p.id, now() - RATE_WINDOW);
  return n.n >= RATE;
}
import {
  foldTimetable, occurrencesOnDate, visibleTo, visibleToMembers, occurrenceOf, insertJournal,
} from "./timetable.mjs";
import { assign } from "./assign.mjs";

/**
 * OFFICIAL DATA IS A *WITNESS*, NOT A TABLE OF TRUTH.
 *
 * A witness is one account's observation of its own official diary for a set of dates: "on this
 * account, at this time, the official diary showed these lessons for these dates, and I saw the
 * whole list for them". Three consequences follow, and they are the reason this module exists:
 *
 * 1. Coverage is scoped to the observing account's own track. A pupil in group A saw the A-group
 *    Informatics lesson; their snapshot is not evidence about group B. (Peer 1 stores absences
 *    class-wide, so one pupil's empty snapshot cancels the other group's lessons.)
 * 2. No absence is stored. "The official diary did not list this lesson" is *derived* from a live
 *    complete witness plus the current board, so a lesson added after the snapshot is covered by it,
 *    and retracting a wrong snapshot removes all of its absences at once.
 * 3. Association is derived at read time from the current heads, with anchors (human decisions) and
 *    keymaps (source-native ids minted at import, retractable) as the only stored links. An item
 *    that could not be placed when it arrived is re-resolved after the board changes, so it cannot
 *    be stranded in a review queue forever.
 *
 * Nothing here guesses. Two plausible candidates produce 'ambiguous', zero produce 'unmatched' and
 * a *suggestion* list the reader can act on; a whole-class official row is only expanded to the
 * observer's own track, and the basis of every association is returned to the caller.
 */

const SOURCE_MAX = 40;
const WITNESS_ID_MAX = 80;
const MAX_ITEMS = 300;
const MAX_DATES = 400;
const HOMEWORK_STATES = new Set(["text", "none", "unknown"]);

function asMs(v) {
  if (typeof v === "number" && Number.isFinite(v)) return Math.trunc(v);
  if (typeof v === "string" && v) {
    const n = Date.parse(v);
    if (Number.isFinite(n)) return n;
  }
  return null;
}

function normItem(raw, index) {
  const itemKey = normText(raw?.itemKey ?? raw?.key ?? "") || "i" + index;
  if (itemKey.length > 60) return { error: "bad-item-key", itemKey };
  const sourceKey = raw?.sourceKey != null ? normText(String(raw.sourceKey)) : null;
  if (sourceKey && sourceKey.length > 80) return { error: "bad-source-key", itemKey };
  const date = String(raw?.date ?? "");
  if (!validDate(date)) return { error: "bad-date", itemKey };
  const subject = normText(raw?.subject);
  if (!subject || subject.length > 40) return { error: "bad-subject", itemKey };
  const group = normText(raw?.group ?? raw?.groupKey ?? "");
  if (group.length > 16) return { error: "bad-group", itemKey };
  const startTime = raw?.startTime != null ? String(raw.startTime) : raw?.start != null ? String(raw.start) : null;
  if (startTime !== null && !validTime(startTime)) return { error: "bad-time", itemKey };
  const slot = raw?.slot != null ? Number(raw.slot) : null;
  if (slot !== null && (!Number.isInteger(slot) || slot <= 0)) return { error: "bad-slot", itemKey };
  let homeworkState = raw?.homeworkState != null ? String(raw.homeworkState) : null;
  if (homeworkState !== null && !HOMEWORK_STATES.has(homeworkState)) return { error: "bad-homework-state", itemKey };
  let text = raw?.homework != null ? normText(String(raw.homework)) : raw?.homeworkText != null ? normText(String(raw.homeworkText)) : null;
  let truncated = false;
  if (text && text.length > 400) { text = text.slice(0, 400); truncated = true; }
  if (text && !homeworkState) homeworkState = "text";
  if (!text) text = null;
  if (!text && homeworkState === "text") homeworkState = "unknown";
  const itemStatus = raw?.status === "canceled" || raw?.canceled === true ? "canceled" : "present";
  return { itemKey, sourceKey, date, slot, startTime, subject, group, text, homeworkState, itemStatus, truncated };
}

/* --------------------------- resolution --------------------------- */

function poolForDate(db, classId, date) {
  const occs = occurrencesOnDate(db, classId, date);
  const views = [];
  for (const occ of occs.active) {
    for (const h of occ.placements) {
      views.push({
        lineageId: occ.lineageId, occ, head: h, date: h.date, slot: h.slot,
        startTime: h.startTime, subject: h.subject, group: h.group, moved: false,
      });
    }
  }
  for (const occ of occs.movedOut) {
    const h = occ.movedTo ?? occ.head;
    views.push({
      lineageId: occ.lineageId, occ, head: h, date, slot: occ.baseline.slot,
      startTime: occ.baseline.startTime, subject: h.subject, group: h.group, moved: true,
    });
  }
  return { occs, views };
}

function mapVal(fold, source, field, raw) {
  const m = fold.mappings.get(String(source) + "\u0000" + field + "\u0000" + String(raw ?? ""));
  return m ? String(m.payload.to) : null;
}

function trackCovers(witness, view) {
  if (!view.group) return false;
  return visibleToMembers(witness.payload.observer?.memberships ?? [], view.subject, view.group);
}

/**
 * Bind one official item to at most one occurrence head. Every branch returns the *basis* so the
 * page can say why, and no branch silently picks between two candidates.
 */
export function resolveItem(fold, views, witness, item) {
  const key = item.journal_seq + ":" + item.item_key;
  const anchor = fold.anchors.get(key);
  if (anchor) {
    const id = anchor.payload.lineageId;
    const here = views.find((v) => v.lineageId === id);
    return { lineageId: id, basis: "anchor", offDate: !here, candidates: [], anchorSeq: anchor.seq };
  }
  const adopted = fold.adopts.get(key);
  if (adopted) {
    const id = adopted.payload.lineageId;
    if (views.some((v) => v.lineageId === id)) return { lineageId: id, basis: "adopted", candidates: [], adoptSeq: adopted.seq };
  }
  const source = String(witness.payload.source ?? "");
  const km = item.source_key ? fold.keymaps.get(source + "\u0000" + String(item.source_key)) : null;
  if (km) {
    const id = km.payload.lineageId;
    const here = views.find((v) => v.lineageId === id);
    if (here) return { lineageId: id, basis: "source-key", candidates: [], keymapSeq: km.seq };
    return { lineageId: null, basis: "dangling-source-key", candidates: [], dangling: id, keymapSeq: km.seq };
  }

  const subject = mapVal(fold, source, "s", item.subject) ?? String(item.subject ?? "");
  const group = mapVal(fold, source, "g", item.group_key ?? "") ?? String(item.group_key ?? "");
  const gOk = (v) => (group === "" ? v.group === "" || trackCovers(witness, v) : v.group === group);
  const sOk = (v) => !subject || v.subject === subject;
  const tOk = (v) => !item.start_time || v.startTime === item.start_time;
  const slotOk = (v) => item.slot != null && v.slot === item.slot;

  const bySlot = views.filter((v) => slotOk(v) && gOk(v));
  const byFields = views.filter((v) => sOk(v) && gOk(v) && tOk(v));
  const union = [];
  for (const v of [...bySlot, ...byFields]) if (!union.some((u) => u.lineageId === v.lineageId)) union.push(v);

  const basisOf = (v, extra) => {
    const bits = [extra];
    if (group === "" && v.group !== "") bits.push("track");
    if (v.moved) bits.push("moved");
    return bits.join("+");
  };

  if (bySlot.length === 1 && byFields.length <= 1 && (!byFields.length || byFields[0].lineageId === bySlot[0].lineageId)) {
    return { lineageId: bySlot[0].lineageId, basis: basisOf(bySlot[0], byFields.length === 1 ? "slot+fields" : "slot"), candidates: [] };
  }
  if (!bySlot.length && byFields.length === 1) {
    return { lineageId: byFields[0].lineageId, basis: basisOf(byFields[0], "fields"), candidates: [] };
  }
  if (union.length === 1) {
    return { lineageId: union[0].lineageId, basis: basisOf(union[0], "single"), candidates: [] };
  }
  if (union.length > 1) {
    return {
      lineageId: null, basis: "ambiguous", candidates: union.map((v) => ({
        lineageId: v.lineageId, cellId: v.occ.cellId, slot: v.slot, startTime: v.startTime,
        subject: v.subject, group: v.group, canceled: v.head.status === "canceled", moved: v.moved,
      })),
    };
  }
  return { lineageId: null, basis: "unmatched", candidates: [] };
}

export function witnessStateForDate(db, classId, date) {
  const fold = foldTimetable(db, classId);
  const { occs, views } = poolForDate(db, classId, date);

  // Witnesses that cover this date, plus witnesses from another date whose source-native id is
  // already bound to an occurrence that now lives here. A lesson the class moved must keep the
  // official homework that was written for it; only *absence* is date-scoped.
  const here = new Set(views.map((v) => v.lineageId));
  const keys = [];
  for (const km of fold.keymaps.values()) if (here.has(km.payload.lineageId)) keys.push(String(km.payload.sourceKey));
  const datesWits = fold.witnesses.filter((w) => (w.payload.dates ?? []).includes(date));
  const liveBySeq = new Map(fold.witnesses.map((w) => [w.seq, w]));
  const byWitness = new Map();
  for (const w of datesWits) byWitness.set(w.seq, { ...w, items: [], coversDate: true });

  const seqs = datesWits.map((w) => w.seq);
  const onDate = seqs.length
    ? db.prepare("SELECT * FROM witness_items WHERE journal_seq IN (" + seqs.map(() => "?").join(",") + ") AND date = ? ORDER BY journal_seq ASC, item_key ASC").all(...seqs, date)
    : [];
  // Anchored/adopted rows also travel: a human decision about "which lesson is this" survives a move.
  const pairs = [];
  for (const a of fold.anchors.values()) if (here.has(a.payload.lineageId)) pairs.push([Number(a.payload.witnessSeq), String(a.payload.itemKey)]);
  for (const a of fold.adopts.values()) if (here.has(a.payload.lineageId)) pairs.push([Number(a.payload.witnessSeq), String(a.payload.itemKey)]);
  const carried = [];
  if (keys.length) carried.push(...db.prepare("SELECT * FROM witness_items WHERE source_key IN (" + keys.map(() => "?").join(",") + ")").all(...keys));
  if (pairs.length) {
    carried.push(...db.prepare("SELECT * FROM witness_items WHERE (journal_seq, item_key) IN (" + pairs.map(() => "(?,?)").join(",") + ")").all(...pairs.flat()));
  }
  const seen = new Set(onDate.map((r) => r.journal_seq + ":" + r.item_key));
  const items = [...onDate];
  for (const it of carried) {
    const k = it.journal_seq + ":" + it.item_key;
    if (seen.has(k)) continue;
    seen.add(k);
    items.push(it);
  }

  const entries = [];
  for (const it of items) {
    let w = byWitness.get(it.journal_seq);
    if (!w) {
      const src = liveBySeq.get(it.journal_seq);
      if (!src) continue; // the witness was withdrawn: its assertions stop counting
      w = { ...src, items: [], coversDate: false };
      byWitness.set(src.seq, w);
    }
    const e = {
      item: it, witness: w, carries: !w.coversDate,
      viewIdx: -1, pinnedIdx: -1, lineageId: null, basis: "unmatched", status: "unmatched",
      possible: [], candidates: [],
    };
    entries.push(e);
    w.items.push(e);
  }

  /**
   * One reading is one assignment. Every row of a witness is solved *together* with the others, so a
   * slotless row is eliminated onto the only lesson left, duplicates are kept as multi-text, and an
   * ambiguous row protects every lesson it could describe from being called absent.
   */
  for (const w of byWitness.values()) {
    const rows = w.items;
    if (!rows.length) { w.possible = new Set(); w.assignmentExact = true; continue; }
    const adj = rows.map(() => []);
    const pin = rows.map((e, i) => {
      const p = pinFor(fold, views, w, e.item);
      e.pinnedIdx = p.idx;
      e.pinBasis = p.basis;
      // A pinned association is not a licence to misattribute. If the bound lesson is gone from this
      // date, or it now sits in a track this row cannot speak about, the row is stranded for review:
      // it must never fall through and attach to whatever happens to occupy the old slot.
      if (p.basis === "source-key" && p.idx < 0) { e.dangle = true; return []; }
      if (p.idx >= 0 && !groupCompatible(fold, w, views[p.idx], e.item)) { e.pinRejected = "pin-group-mismatch"; return []; }
      // A row that cannot use its pin may still describe something else, so it keeps its computed edges.
      adj[i] = candidateIdx(fold, views, w, e.item);
      return p.idx >= 0 ? [p.idx] : [];
    });
    const a = assign(rows.length, views.length, adj, pin);
    w.assignmentExact = a.exact;
    w.possible = new Set();
    w.necessary = new Set();
    views.forEach((v, j) => { if (a.viewNecessary(j)) w.necessary.add(v.lineageId); });
    rows.forEach((e, i) => {
      const possible = a.rowPossible(i);
      const settled = a.rowSettled(i);
      e.possible = possible.map((j) => views[j].lineageId);
      const hint = resolveItem(fold, views, w, e.item);
      if (e.dangle) {
        e.lineageId = null;
        e.status = "unmatched";
        e.basis = "dangling-source-key";
        e.dangling = hint.dangling ?? null;
      } else if (e.pinRejected) {
        e.lineageId = null;
        e.status = "unmatched";
        e.basis = e.pinRejected;
      } else if (settled >= 0) {
        const v = views[settled];
        e.lineageId = v.lineageId;
        e.viewIdx = settled;
        e.status = "settled";
        const trackBit = (e.item.group_key ?? "") === "" && v.group !== "" ? "+track" : "";
        e.basis = e.pinnedIdx >= 0 ? e.pinBasis : hint.lineageId === v.lineageId ? hint.basis : "assignment" + trackBit;
      } else if (possible.length > 1) {
        e.status = "ambiguous";
        e.basis = "ambiguous";
        e.candidates = possible.map((j) => candidateOf(views[j]));
      } else if (e.pinnedIdx >= 0) {
        e.lineageId = views[e.pinnedIdx].lineageId;
        e.viewIdx = e.pinnedIdx;
        e.status = "settled";
        e.basis = e.pinBasis;
      } else if (hint.basis === "dangling-source-key") {
        e.status = "unmatched";
        e.basis = "dangling-source-key";
        e.dangling = hint.dangling;
      } else {
        e.status = "unmatched";
        e.basis = "unmatched";
      }
      // A row that shares the subject and track but not the slot must not turn a lesson into an
      // absence by *formatting*: it is weak evidence that the lesson was listed, so the lesson becomes
      // 'possible', never 'unlisted'. It can never name anything.
      for (const j of weakIdx(fold, views, w, e.item)) w.possible.add(views[j].lineageId);
      for (const j of possible) w.possible.add(views[j].lineageId);
      if (e.lineageId) w.possible.add(e.lineageId);
    });
    // Two rows settled onto one lesson are *contested*: the lesson is named, both texts are kept.
    const byLineage = new Map();
    for (const e of rows) if (e.lineageId) {
      const list = byLineage.get(e.lineageId) ?? [];
      list.push(e);
      byLineage.set(e.lineageId, list);
    }
    for (const list of byLineage.values()) if (list.length > 1) for (const e of list) e.status = "contested";
  }

  const witnesses = [...byWitness.values()].sort((a, b) => Number(a.payload.observedAt) - Number(b.payload.observedAt) || a.seq - b.seq);
  return { fold, occs, views, witnesses, entries };
}

/** Same subject and track, slot ignored: enough to stop a false absence, never enough to name. */
function weakIdx(fold, views, witness, item) {
  const source = String(witness.payload.source ?? "");
  const subject = mapVal(fold, source, "s", item.subject) ?? String(item.subject ?? "");
  const group = mapVal(fold, source, "g", item.group_key ?? "") ?? String(item.group_key ?? "");
  const out = [];
  views.forEach((v, j) => {
    if (subject && v.subject !== subject) return;
    if (group === "") { if (!(v.group === "" || trackCovers(witness, v))) return; }
    else if (v.group !== group) return;
    out.push(j);
  });
  return out;
}

function candidateOf(v) {
  return {
    lineageId: v.lineageId, cellId: v.occ.cellId, slot: v.slot, startTime: v.startTime,
    subject: v.subject, group: v.group, canceled: v.head.status === "canceled", moved: v.moved,
  };
}

/**
 * The edges of the assignment: a pair is impossible when subject, group or slot contradict each other,
 * or when a *present* row would attach to a lesson the class has cancelled.
 */
function candidateIdx(fold, views, witness, item) {
  const source = String(witness.payload.source ?? "");
  const subject = mapVal(fold, source, "s", item.subject) ?? String(item.subject ?? "");
  const group = mapVal(fold, source, "g", item.group_key ?? "") ?? String(item.group_key ?? "");
  const out = [];
  views.forEach((v, j) => {
    if (subject && v.subject !== subject) return;
    if (group === "") { if (!(v.group === "" || trackCovers(witness, v))) return; }
    else if (v.group !== group) return;
    if (item.slot != null && v.slot != null && item.slot !== v.slot) return;
    if (item.item_status === "present" && v.head.status === "canceled") return;
    out.push(j);
  });
  return out;
}

/** The group rule, applied to a pinned edge as strictly as to a computed one. */
function groupCompatible(fold, witness, view, item) {
  const source = String(witness.payload.source ?? "");
  const group = mapVal(fold, source, "g", item.group_key ?? "") ?? String(item.group_key ?? "");
  if (group === "") return view.group === "" || trackCovers(witness, view);
  return view.group === group;
}

/** A statement that already binds this row: an anchor, an adoption, or a source-native key. */
function pinFor(fold, views, witness, item) {
  const key = item.journal_seq + ":" + item.item_key;
  const anchor = fold.anchors.get(key);
  if (anchor) {
    const idx = views.findIndex((v) => v.lineageId === anchor.payload.lineageId);
    return { idx, basis: "anchor" };
  }
  const adopted = fold.adopts.get(key);
  if (adopted) {
    const idx = views.findIndex((v) => v.lineageId === adopted.payload.lineageId);
    if (idx >= 0) return { idx, basis: "adopted" };
  }
  const source = String(witness.payload.source ?? "");
  const km = item.source_key ? fold.keymaps.get(source + "\u0000" + String(item.source_key)) : null;
  if (km) {
    const idx = views.findIndex((v) => v.lineageId === km.payload.lineageId);
    return { idx, basis: "source-key" };
  }
  return { idx: -1, basis: null };
}

const LESSON_COLS = "l.id, l.class_id, l.date, l.slot, l.start_time, l.subject, l.group_key, l.origin, c.id AS cell_id";

/**
 * Suggestions for an item nothing matches: an occurrence of the same subject and group within two
 * weeks, usually a lesson that moved. Suggestions are *never* applied automatically.
 */
function suggestionsFor(db, classId, fold, item, date) {
  const subject = String(item.subject ?? "");
  if (!subject) return [];
  const from = addDays(date, -14);
  const to = addDays(date, 14);
  const rows = db
    .prepare("SELECT " + LESSON_COLS + " FROM lessons l JOIN cells c ON c.lesson_id = l.id WHERE l.class_id = ? AND date >= ? AND date <= ? AND subject = ?")
    .all(classId, from, to, subject);
  const out = [];
  for (const row of rows) {
    const occ = occurrenceOf(db, classId, row, fold);
    if (occ.withdrawn) continue;
    for (const h of occ.heads) {
      if (h.date === date) continue;
      if (item.group_key && h.group !== item.group_key) continue;
      out.push({ lineageId: occ.lineageId, cellId: occ.cellId, date: h.date, slot: h.slot, startTime: h.startTime, subject: h.subject, group: h.group });
    }
  }
  return out.slice(0, 5);
}

function insertJournalWitness(db, p, payload, opKey) {
  const r = db
    .prepare("INSERT INTO journal(class_id, kind, lineage_id, targets, payload, participant_id, at, op_key) VALUES(?,?,?,?,?,?,?,?)")
    .run(p.class_id, "witness", null, "[]", JSON.stringify(payload), p.id, now(), opKey);
  return Number(r.lastInsertRowid);
}

export function witnessByKey(db, classId, source, witnessId) {
  const row = db
    .prepare("SELECT * FROM journal WHERE class_id = ? AND kind = 'witness' AND json_extract(payload,'$.source') = ? AND json_extract(payload,'$.witnessId') = ? ORDER BY seq DESC LIMIT 1")
    .get(classId, String(source), String(witnessId));
  if (!row) return null;
  return { seq: row.seq, kind: row.kind, payload: parseJson(row.payload, {}), at: row.at, targets: [] };
}

export function isLiveWitness(db, classId, seq) {
  return foldTimetable(db, classId).witnesses.some((w) => w.seq === Number(seq));
}

export function importWitness(db, p, input, { trustedImport = false } = {}) {
  const source = normText(input?.source ?? "");
  const witnessId = normText(input?.witnessId ?? input?.batchId ?? "");
  if (!source || source.length > SOURCE_MAX) return { status: 400, error: "bad-source" };
  if (!witnessId || witnessId.length > WITNESS_ID_MAX) return { status: 400, error: "bad-witness-id" };
  let observedAt = asMs(input?.observedAt);
  if (observedAt === null) return { status: 400, error: "bad-observed-at" };
  // A device clock in the future must not be able to own the official channel forever.
  let clamped = false;
  if (observedAt > now()) { observedAt = now(); clamped = true; }
  const status = ["complete", "partial", "failed"].includes(input?.status) ? input.status : "complete";
  const rawItems = Array.isArray(input?.items) ? input.items : [];
  if (rawItems.length > MAX_ITEMS) return { status: 400, error: "too-many-items" };
  let dates = Array.isArray(input?.dates)
    ? input.dates.filter(validDate)
    : [...new Set(rawItems.map((x) => String(x?.date ?? "")).filter(validDate))];
  dates = [...new Set(dates)].sort();
  if (!dates.length) return { status: 400, error: "bad-dates" };
  if (dates.length > MAX_DATES) return { status: 400, error: "too-many-dates" };

  if (!trustedImport && rateLimited(db, p)) return { status: 429, error: "rate-limited" };

  const valid = [];
  const invalid = [];
  const seen = new Set();
  rawItems.forEach((raw, i) => {
    const it = normItem(raw, i);
    if (it.error) { invalid.push({ itemKey: it.itemKey, error: it.error }); return; }
    if (seen.has(it.itemKey)) { invalid.push({ itemKey: it.itemKey, error: "duplicate-item-key" }); return; }
    seen.add(it.itemKey);
    valid.push(it);
  });
  const outside = valid.filter((it) => !dates.includes(it.date));
  if (outside.length) {
    return { status: 400, error: "item-date-outside-witness", itemKeys: outside.slice(0, 10).map((x) => x.itemKey) };
  }

  const observer = {
    participantId: p.id,
    name: p.name,
    memberships: (p.memberships ?? []).map((m) => ({ subject: m.subject, group: m.group })),
  };
  const hash = contentHash({ source, witnessId, observedAt, status, dates, items: valid.map((v) => ({ ...v, text: v.text })), invalid });
  const existing = witnessByKey(db, p.class_id, source, witnessId);
  if (existing) {
    if (existing.payload.contentHash !== hash) return { status: 409, error: "witness-id-reused-with-different-content" };
    return { status: 200, replayed: true, receipt: receiptOf(db, existing.seq) ?? {}, witnessSeq: existing.seq };
  }

  const stored = status === "failed" ? [] : valid;
  db.exec("BEGIN IMMEDIATE");
  try {
    const payload = {
      source, witnessId, observedAt, status, dates, observer, contentHash: hash,
      items: stored.length,
    };
    const seq = insertJournalWitness(db, p, payload, "w_" + hash.slice(0, 22));
    const insItem = db.prepare(
      "INSERT INTO witness_items(journal_seq, item_key, date, slot, start_time, subject, group_key, homework_text, homework_state, item_status, source_key) VALUES(?,?,?,?,?,?,?,?,?,?,?)"
    );
    for (const it of stored) {
      insItem.run(seq, it.itemKey, it.date, it.slot, it.startTime, it.subject, it.group, it.text, it.homeworkState, it.itemStatus, it.sourceKey);
    }

    // A source-native lesson id is the strongest evidence a source can give us. Mint it as a
    // *statement* (retractable, attributable, withdrawn with its witness) instead of a hidden field.
    let keymaps = 0;
    const byDate = new Map();
    for (const it of stored) {
      if (!it.sourceKey) continue;
      let st = byDate.get(it.date);
      if (!st) { st = witnessStateForDate(db, p.class_id, it.date); byDate.set(it.date, st); }
      const w = st.witnesses.find((x) => x.seq === seq);
      const e = w?.items.find((x) => x.item.item_key === it.itemKey);
      if (!e?.lineageId) continue;
      // Any settled association may be remembered by the source's own id — including a whole-class row
      // that resolved through the observer's track. (An anchor/adoption is already a stronger bond.)
      if (e.basis === "anchor" || e.basis === "adopted") continue;
      const kk = source + "\u0000" + String(it.sourceKey);
      if (foldTimetable(db, p.class_id).keymaps.has(kk)) continue;
      insertJournal(db, p, {
        kind: "keymap", lineageId: e.lineageId, targets: [],
        payload: { source, sourceKey: it.sourceKey, lineageId: e.lineageId, witnessSeq: seq, basis: e.basis, input: null },
        opKey: "auto_" + newId("").slice(0, 20),
      });
      keymaps++;
    }

    const receipt = buildReceipt(db, p, seq, { source, witnessId, observedAt, status, dates, observer, valid, invalid, keymaps, stored: stored.length, clamped });
    db.prepare("INSERT OR REPLACE INTO witness_receipts(witness_seq, receipt, at) VALUES(?,?,?)").run(seq, JSON.stringify(receipt), now());
    db.exec("COMMIT");
    return { status: 201, receipt, witnessSeq: seq };
  } catch (e) {
    try { db.exec("ROLLBACK"); } catch {}
    const again = witnessByKey(db, p.class_id, source, witnessId);
    if (again) {
      if (again.payload.contentHash !== hash) return { status: 409, error: "witness-id-reused-with-different-content" };
      return { status: 200, replayed: true, receipt: receiptOf(db, again.seq) ?? {}, witnessSeq: again.seq };
    }
    throw e;
  }
}

/**
 * The import's own view of what it could and could not place. Recomputed after keymaps are minted,
 * so a single-pass import reports the state it actually left behind.
 */
function buildReceipt(db, p, seq, { source, witnessId, observedAt, status, dates, observer, valid, invalid, keymaps, stored, clamped }) {
  const counts = { items: valid.length + invalid.length, valid: valid.length, stored, invalid: invalid.length, named: 0, ambiguous: 0, unmatched: 0, canceled: 0, keymaps, truncated: valid.filter((v) => v.truncated).length };
  const review = [];
  const cache = new Map();
  for (const date of dates) {
    let st = cache.get(date);
    if (!st) { st = witnessStateForDate(db, p.class_id, date); cache.set(date, st); }
    const w = st.witnesses.find((x) => String(x.payload.source) === String(source) && String(x.payload.witnessId) === String(witnessId));
    if (!w) continue;
    for (const e of w.items) {
      if (e.lineageId) {
        counts.named++;
        if (e.item.item_status === "canceled") counts.canceled++;
      } else if (e.basis === "ambiguous") {
        counts.ambiguous++;
        review.push({ itemKey: e.item.item_key, date: e.item.date, subject: e.item.subject, group: e.item.group_key, basis: e.basis, candidates: e.candidates });
      } else {
        counts.unmatched++;
        review.push({ itemKey: e.item.item_key, date: e.item.date, subject: e.item.subject, group: e.item.group_key, basis: e.basis, candidates: [], suggestions: [] });
      }
    }
  }
  const warnings = valid.filter((v) => v.truncated).map((v) => ({ itemKey: v.itemKey, date: v.date, warning: "homework-text-truncated-to-400" }));
  return {
    ok: true, source, witnessId, witnessSeq: seq, observedAt, clamped: !!clamped, status, dates, warnings,
    scope: { memberships: observer.memberships },
    counts, invalid: invalid.slice(0, 50), review: review.slice(0, 50),
    note: status === "failed" ? "failed snapshot recorded; it asserts nothing" : undefined,
  };
}

/* ------------------------- reading for the board ------------------------- */

function readingSignature(r) {
  if (r.kind === "unlisted" || r.kind === "possible") return r.kind;
  const it = r.items[r.items.length - 1].item;
  return [it.item_status, it.homework_state ?? "", it.homework_text ?? ""].join("|");
}

function readingSummary(r) {
  const w = r.witness;
  const base = {
    kind: r.kind,
    witnessSeq: w.seq, source: w.payload.source, witnessId: w.payload.witnessId,
    observedAt: Number(w.payload.observedAt), receivedAt: w.at, receivedSeq: w.seq,
    importer: w.author, status: w.payload.status,
  };
  if (r.kind === "unlisted") return { ...base, note: "the official diary was read completely for this date and did not list this lesson" };
  if (r.kind === "possible") return { ...base, note: "another consistent assignment exists, so this reading neither names nor excludes the lesson" };
  const e = r.items[r.items.length - 1];
  return {
    ...base,
    texts: r.items.map((x) => x.item.homework_text).filter((t) => t != null),
    itemKey: e.item.item_key, basis: e.basis,
    itemStatus: e.item.item_status,
    homework: { state: e.item.homework_state ?? null, text: e.item.homework_text ?? null },
    item: {
      date: e.item.date, slot: e.item.slot, startTime: e.item.start_time,
      subject: e.item.subject, group: e.item.group_key,
    },
  };
}

/**
 * The official channel for one occurrence head: the newest *reading* by observation time, with the
 * newest-by-arrival reading alongside it when the two orders disagree. Nothing is truncated, so a
 * late arrival can never become invisible.
 */
export function officialFor(head, lineageId, state) {
  const readings = [];
  for (const w of state.witnesses) {
    const named = w.items.filter((e) => e.lineageId === lineageId);
    // A positive statement about this occurrence counts wherever the occurrence went. Absence is
    // different: it is evidence only about the date the witness actually read, and only for a track
    // that account could see — and only when NO consistent assignment of that reading names the lesson.
    if (named.length) { readings.push({ kind: "named", witness: w, items: named }); continue; }
    if (!w.coversDate) continue;
    if (!visibleToMembers(w.payload.observer?.memberships ?? [], head.subject, head.group)) continue;
    // Completeness governs ABSENCE only. A lesson that every consistent assignment names is named
    // even from a partial reading: the account may not have seen the whole list, but the rows it did
    // bring force this one. Only "not listed" needs a complete reading.
    const necessary = (w.necessary ?? new Set()).has(lineageId);
    const possible = (w.possible ?? new Set()).has(lineageId);
    if (necessary) { readings.push({ kind: "possible", witness: w }); continue; }
    if (w.payload.status !== "complete") continue;
    readings.push({ kind: possible ? "possible" : "unlisted", witness: w });
  }
  if (!readings.length) {
    return {
      state: "uncovered", kind: "uncovered", history: [], orderDivergence: null,
      note: "no complete reading of the official diary covers this lesson",
    };
  }
  readings.sort((a, b) => Number(b.witness.payload.observedAt) - Number(a.witness.payload.observedAt) || b.witness.seq - a.witness.seq);
  // Snapshots taken by *different accounts* are independent observers: one account's later read
  // supersedes its own earlier read, but it cannot overrule another account. Bodies of evidence that
  // disagree are reported as a conflict instead of letting the arrival order pick a winner.
  const accountOf = (r) => r.witness.payload.observer?.participantId ?? r.witness.author;
  const perAccount = new Map();
  for (const r of readings) {
    const k = accountOf(r);
    const cur = perAccount.get(k);
    if (!cur || Number(r.witness.payload.observedAt) > Number(cur.witness.payload.observedAt) ||
        (Number(r.witness.payload.observedAt) === Number(cur.witness.payload.observedAt) && r.witness.seq > cur.witness.seq)) perAccount.set(k, r);
  }
  const current = readings[0];
  const latestReceived = [...readings].sort((a, b) => b.witness.seq - a.witness.seq)[0];
  const divergence = latestReceived.witness.seq !== current.witness.seq && readingSignature(latestReceived) !== readingSignature(current)
    ? { current: readingSummary(current), latestReceived: readingSummary(latestReceived) }
    : null;

  const cur = readingSummary(current);
  const out = {
    state: "uncovered", kind: "uncovered",
    current: cur,
    source: cur.source, witnessId: cur.witnessId, witnessSeq: cur.witnessSeq,
    observedAt: cur.observedAt, receivedAt: cur.receivedAt, importer: cur.importer, status: cur.status,
    homework: cur.homework ?? { state: null, text: null },
    basis: cur.basis ?? null,
    itemStatus: cur.itemStatus ?? null,
    history: [...readings].reverse().map(readingSummary),
    orderDivergence: divergence,
    exact: current.witness.assignmentExact !== false,
  };
  if (current.kind === "unlisted") {
    out.state = "unlisted";
    out.kind = "unlisted";
    out.note = "the official diary was read completely for this date and did not list this lesson";
    const older = readings.filter((r) => r.kind === "named");
    if (older.length) {
      out.omittedListing = {
        texts: [...new Set(older.flatMap((r) => r.items.map((x) => x.item.homework_text).filter((t) => t != null)))].sort(),
        from: older.map((r) => ({ witnessId: r.witness.payload.witnessId, observedAt: Number(r.witness.payload.observedAt), importer: accountOf(r) })),
      };
      out.note += " - an earlier reading did list it; that listing is kept below";
    }
    return out;
  }
  if (current.kind === "possible") {
    out.state = "possible";
    out.kind = "possible";
    out.note = "this reading may or may not describe this lesson: another consistent assignment exists, so it is neither homework nor an absence";
    out.candidateTexts = [...new Set(current.witness.items.filter((x) => (x.possible || []).includes(lineageId) || x.lineageId === lineageId).map((x) => x.item.homework_text).filter((t) => t != null))].sort();
    if ((current.witness.necessary || new Set()).has(lineageId)) {
      // Every consistent assignment names this lesson; only *which* row does so is open.
      out.state = "uncertain";
      out.kind = "uncertain";
      out.texts = out.candidateTexts;
      out.note = "this lesson is listed in every consistent reading of the snapshot; two rows contend for which text, so both are shown and neither is asserted";
      out.contested = true;
      out.conflictBasis = "two-official-texts";
    }
    return out;
  }
  const e = current.items[current.items.length - 1];
  out.duplicates = current.items.length - 1;
  out.texts = current.items.map((x) => x.item.homework_text).filter((t) => t != null);
  out.contested = out.texts.length > 1;
  if (out.contested) out.conflictBasis = "two-official-texts";
  out.statuses = current.items.map((x) => x.status);

  const namedNow = [...perAccount.values()].filter((r) => r.kind === "named");
  if (namedNow.length > 1) {
    const distinct = [...new Set(namedNow.flatMap((r) => r.items.map((x) => x.item.homework_text).filter((t) => t != null)))].sort();
    out.accounts = namedNow.map((r) => ({ importer: accountOf(r), witnessId: r.witness.payload.witnessId, observedAt: Number(r.witness.payload.observedAt), texts: r.items.map((x) => x.item.homework_text).filter((t) => t != null) }));
    out.texts = distinct;
    if (distinct.length > 1) {
      out.contested = true;
      out.conflictBasis = "official-vs-official";
      out.state = "uncertain";
      out.kind = "uncertain";
      out.note = "two accounts read different official homework for this lesson; neither is dropped and neither is picked";
    }
  }
  const absencesNow = [...perAccount.values()].filter((r) => r.kind === "unlisted");
  if (namedNow.length && absencesNow.length) {
    out.listedDisagreement = absencesNow.map((r) => ({ importer: accountOf(r), witnessId: r.witness.payload.witnessId, kind: r.kind }));
  }
  const it = e.item;
  out.dateMismatch = it.date !== head.date;
  out.subjectMismatch = !!it.subject && it.subject !== head.subject;
  out.timeMismatch = !!it.start_time && it.start_time !== head.startTime;
  out.slotMismatch = it.slot != null && it.slot !== head.slot;
  out.groupMismatch = (it.group_key ?? "") !== "" && (it.group_key ?? "") !== head.group;
  if (it.item_status === "canceled") { out.state = "canceled"; out.kind = "canceled"; return out; }
  const hs = it.homework_state ?? "unknown";
  if (out.state !== "uncertain") {
    out.state = hs === "text" ? "text" : hs === "none" ? "none" : "unknown";
    out.kind = out.state;
  }
  if (out.contested) out.homework = { state: "text", text: null, texts: out.texts };
  return out;
}

/** Every unresolved official item on a date, filtered to what this reader can see. */
export function mappedOf(fold, witness, item) {
  const source = String(witness.payload.source ?? "");
  return {
    subject: mapVal(fold, source, "s", item.subject) ?? String(item.subject ?? ""),
    group: mapVal(fold, source, "g", item.group_key ?? "") ?? String(item.group_key ?? ""),
  };
}

export function dayOfficial(db, classId, viewer, date, state) {
  const st = state ?? witnessStateForDate(db, classId, date);
  const ambiguous = [];
  const unmatched = [];
  for (const e of st.entries) {
    if (e.lineageId) continue;
    const mv = mappedOf(st.fold, e.witness, e.item);
    if (!visibleTo(viewer, mv.subject, mv.group)) continue;
    const cands = (e.candidates ?? []).filter((c) => visibleTo(viewer, c.subject, c.group));
    const row = {
      itemKey: e.item.item_key, witnessSeq: e.witness.seq, source: e.witness.payload.source,
      witnessId: e.witness.payload.witnessId, observedAt: Number(e.witness.payload.observedAt),
      date: e.item.date, slot: e.item.slot, startTime: e.item.start_time,
      subject: e.item.subject, group: e.item.group_key,
      homework: { state: e.item.homework_state ?? null, text: e.item.homework_text ?? null },
      itemStatus: e.item.item_status, basis: e.basis, candidates: cands,
    };
    if (e.status === "ambiguous") ambiguous.push(row);
    else {
      const suggestions = suggestionsFor(db, classId, st.fold, { ...e.item, subject: mv.subject, group_key: mv.group }, date);
      unmatched.push({ ...row, suggestions: suggestions.filter((s) => visibleTo(viewer, s.subject, s.group)) });
    }
  }
  return { ambiguous, unmatched };
}

/**
 * Only dates that actually carry assertions are resolved, so a single snapshot covering a whole term
 * costs one resolution pass per date it names rather than per date in the calendar.
 */
export function reviewForViewer(db, viewer, { limit = 50 } = {}) {
  const classId = viewer.class_id;
  const fold = foldTimetable(db, classId);
  const seqs = fold.witnesses.map((w) => w.seq);
  if (!seqs.length) return [];
  const items = db
    .prepare("SELECT date FROM witness_items WHERE journal_seq IN (" + seqs.map(() => "?").join(",") + ") GROUP BY date ORDER BY date ASC")
    .all(...seqs);
  const out = [];
  const cache = new Map();
  for (const { date } of items) {
    let st = cache.get(date);
    if (!st) { st = witnessStateForDate(db, classId, date); cache.set(date, st); }
    const { ambiguous, unmatched } = dayOfficial(db, classId, viewer, date, st);
    for (const r of ambiguous) out.push({ ...r, reason: "ambiguous" });
    for (const r of unmatched) out.push({ ...r, reason: r.basis === "dangling-source-key" ? "dangling-source-key" : "unmatched" });
  }
  out.sort((a, b) => a.date.localeCompare(b.date) || a.observedAt - b.observedAt);
  return out.slice(0, Math.min(Math.max(Number(limit) || 50, 1), 200));
}

export function receiptOf(db, seq) {
  const r = db.prepare("SELECT receipt FROM witness_receipts WHERE witness_seq = ?").get(Number(seq));
  return r ? parseJson(r.receipt, null) : null;
}

export function listWitnesses(db, classId, limit = 20) {
  const fold = foldTimetable(db, classId);
  return db
    .prepare(
      "SELECT j.seq, j.payload, j.at, r.receipt FROM journal j LEFT JOIN witness_receipts r ON r.witness_seq = j.seq " +
      "WHERE j.class_id = ? AND j.kind = 'witness' ORDER BY j.seq DESC LIMIT ?"
    )
    .all(classId, Math.min(Math.max(Number(limit) || 20, 1), 100))
    .map((r) => {
      const p = parseJson(r.payload, {});
      const receipt = parseJson(r.receipt, null);
      return {
        witnessSeq: r.seq, source: p.source, witnessId: p.witnessId, observedAt: p.observedAt,
        receivedAt: r.at, status: p.status, dates: p.dates ?? [], scope: p.observer?.memberships ?? [],
        counts: receipt?.counts ? { ...receipt.counts, valid: undefined } : null,
        live: fold.witnesses.some((w) => w.seq === r.seq),
      };
    });
}

/**
 * One snapshot. Its rows are **filtered to what the reader may see**: another subgroup's homework text
 * is not class data, so it is withheld and only counted. The stored receipt is redacted for the same
 * reason (it used to contain the full normalised item list).
 */
export function witnessDetail(db, viewer, source, witnessId) {
  const classId = viewer.class_id;
  const w = witnessByKey(db, classId, source, witnessId);
  if (!w) return null;
  const fold = foldTimetable(db, classId);
  const all = db.prepare("SELECT * FROM witness_items WHERE journal_seq = ? ORDER BY item_key ASC").all(w.seq);
  const items = [];
  let hidden = 0;
  for (const it of all) {
    const mv = mappedOf(fold, w, it);
    if (visibleTo(viewer, mv.subject, mv.group)) items.push(it);
    else hidden++;
  }
  const receipt = receiptOf(db, w.seq);
  const safeReceipt = receipt
    ? {
        ...receipt,
        counts: { ...receipt.counts, valid: undefined },
        invalid: (receipt.invalid ?? []).map((x) => ({ itemKey: x.itemKey, error: x.error })),
        review: (receipt.review ?? []).filter((x) => visibleTo(viewer, x.subject ?? "", x.group ?? "")),
        warnings: (receipt.warnings ?? []).filter((x) => visibleTo(viewer, String(x.subject ?? ""), String(x.group ?? ""))),
      }
    : null;
  return {
    witnessSeq: w.seq, payload: { ...w.payload }, items, hidden, receipt: safeReceipt,
    live: fold.witnesses.some((x) => x.seq === w.seq),
    retractedBy: fold.retractsOf(w.seq).map((x) => ({ seq: x.seq, author: x.author, at: x.at })),
  };
}
