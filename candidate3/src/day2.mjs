import * as store from "./store.mjs";
import { foldTimetable, occurrencesOnDate, visibleTo, visibleDates, effectiveGroup } from "./timetable.mjs";
import { witnessStateForDate, officialFor, dayOfficial } from "./witness.mjs";
import { schoolYearOf } from "./util.mjs";
import { projectedHomeworkReview } from './homework-review.mjs';

/**
 * THE DAY IS A PROJECTION OF FOUR APPEND-ONLY SOURCES.
 *
 *   lesson lineages + journal versions   what the class says the timetable is
 *   homework ops (stage 1)               what the class says the homework is
 *   witnesses + their items              what an account saw in the official diary
 *   anchors                              the few human decisions that override a computation
 *
 * No layer overwrites another. The headline names its source; every disagreement is returned with
 * both sides *and which one is newer*, so "the official diary changed after this was written" is
 * visible instead of being a flat, permanent warning.
 */

function headlineOf(cell, official) {
  if (cell.entries.length) {
    return {
      kind: "text", source: "community",
      entries: cell.entries.map((e) => ({ text: e.text, authors: e.authors.map((a) => a.name), lastAt: e.lastAt })),
      newestAt: cell.entries.reduce((m, e) => Math.max(m, e.lastAt), 0),
    };
  }
  if (official && official.state !== "uncovered" && official.state !== "unlisted") {
    const prov = {
      observedAt: official.observedAt, receivedAt: official.receivedAt,
      witnessSeq: official.witnessSeq, officialSource: official.source, witnessId: official.witnessId,
      importer: official.importer, basis: official.basis, newestAt: official.observedAt,
    };
    if (official.state === "canceled") return { kind: "canceled", source: "official", ...prov };
    if (official.state === "uncertain" || (official.state === "text" && official.contested)) {
      return { kind: "uncertain", source: "official", texts: official.texts, accounts: official.accounts, contested: true, ...prov };
    }
    if (official.state === "text") {
      return { kind: "text", source: "official", text: official.homework.text, texts: official.texts, contested: false, ...prov };
    }
    if (official.state === "none") return { kind: "none", source: "official", ...prov };
    if (official.state === "unknown") return { kind: "unknown", source: "official", ...prov };
  }
  if (official && official.state === "possible") {
    return {
      kind: "possible", source: "official", newestAt: official.observedAt,
      observedAt: official.observedAt, receivedAt: official.receivedAt, witnessSeq: official.witnessSeq,
      officialSource: official.source, witnessId: official.witnessId, importer: official.importer,
    };
  }
  if (official && official.state === "unlisted") {
    return {
      kind: "unlisted", source: "official", newestAt: official.observedAt,
      observedAt: official.observedAt, receivedAt: official.receivedAt, witnessSeq: official.witnessSeq,
      officialSource: official.source, witnessId: official.witnessId, importer: official.importer,
    };
  }
  if (cell.state === "held") {
    // Nothing is live and something is withheld: the class must not read that as "no homework".
    return {
      kind: "held", source: "community", held: cell.heldCount,
      newestAt: Math.max(0, ...(cell.held ?? []).map((h) => h.since ?? 0)),
    };
  }
  if (cell.state === "none" || cell.state === "unknown" || cell.state === "disputed") {
    return { kind: cell.state, source: "community", provenance: cell.absent[0] ?? null, newestAt: cell.absent[0]?.at ?? 0 };
  }
  return { kind: "unclaimed", source: null };
}

/**
 * A disagreement is reported with the *direction of time*. Two class lines that already say what the
 * official diary now says are agreement, not conflict; a class line older than the official reading
 * that contradicts it asks a different question ("the source changed — is this still right?") from a
 * class line written after it ("a classmate already corrected this").
 */
function conflictsOf(cell, official) {
  if (!official || official.state === "uncovered") return [];
  const out = [];
  const texts = cell.entries.map((e) => e.text);
  const newestEntry = cell.entries.reduce((m, e) => Math.max(m, e.lastAt), 0);
  const prov = {
    observedAt: official.observedAt, receivedAt: official.receivedAt, witnessSeq: official.witnessSeq,
    source: official.source, witnessId: official.witnessId, importer: official.importer,
  };
  const push = (kind, extra) => {
    const newer = newestEntry > (official.observedAt ?? 0) ? "community" : "official";
    out.push({ kind, newer, communityNewestAt: newestEntry || null, officialObservedAt: official.observedAt ?? null, ...extra });
  };
  if (official.state === "uncertain" || (official.state === "text" && official.contested)) {
    push(official.conflictBasis ?? "two-official-texts", { community: texts, official: { texts: official.texts, accounts: official.accounts, ...prov } });
  } else if (official.state === "text") {
    if (!texts.includes(official.homework.text)) {
      if (texts.length) push("text-vs-official", { community: texts, official: { text: official.homework.text, ...prov } });
      else if (cell.state === "none") push("absence-vs-official", { community: "none", official: { text: official.homework.text, ...prov } });
      else if (cell.state === "unknown") push("unknown-vs-official", { community: "unknown", official: { text: official.homework.text, ...prov } });
    }
  } else if (official.state === "none") {
    if (texts.length) push("text-vs-official-none", { community: texts, official: { state: "none", ...prov } });
  } else if (official.state === "canceled" || official.state === "unlisted") {
    if (texts.length) push("content-vs-official-absence", { community: texts, official: { state: official.state, ...prov } });
    if (official.state === "unlisted" && official.omittedListing) {
      push("omission-vs-listing", { official: { state: "unlisted", omittedListing: official.omittedListing, ...prov } });
    }
  }
  return out;
}

/**
 * What is known about this lesson, and why. This is the answer to "can I trust this page", which a
 * bare conflict list cannot give: confirmed / conflicting / unlisted / uncovered / independent.
 */
function assuranceOf(cell, official, occ, head) {
  const board = cell.entries.length ? "community" : cell.state === "unclaimed" ? "none" : "community";
  if (cell.state === "held") return { state: "held", board: "community", officialState: official?.state ?? "uncovered", basis: official?.basis ?? null, witnessSeq: official?.witnessSeq ?? null, fork: occ.fork || undefined };
  let state = "uncovered";
  if (official && official.state === "possible") state = "possible";
  else if (official && official.state === "uncertain") state = "conflicting";
  else if (official && official.state === "text") state = cell.entries.length ? (official.texts?.some((t) => cell.entries.some((e) => e.text === t)) ? "confirmed" : "conflicting") : "official-only";
  else if (official && official.state === "none") state = cell.entries.length ? "conflicting" : "confirmed-empty";
  else if (official && official.state === "unlisted") state = cell.entries.length ? "conflicting" : "unlisted";
  else if (official && official.state === "canceled") state = "canceled";
  else if (official && official.state === "unknown") state = "unknown";
  else if (official && official.state === "uncovered") state = cell.entries.length ? "independent" : "uncovered";
  return {
    state,
    board,
    officialState: official?.state ?? "uncovered",
    basis: official?.basis ?? null,
    witnessSeq: official?.witnessSeq ?? null,
    fork: occ.fork || undefined,
  };
}

/**
 * The version history of one occurrence, redacted to what the reader may see. A fork can have one
 * head in group A and one in group B; a subgroup must not learn the other branch's subject, group or
 * date from the history, only that another branch exists.
 */
function occurrenceSummary(occ, head, fold, p) {
  const pat = occ.pattern;
  const vis = (v) => visibleTo(p, v.subject, v.group);
  const shown = occ.versions.filter(vis);
  const headsShown = occ.heads.filter(vis);
  return {
    lineageId: occ.lineageId,
    cellId: occ.cellId,
    origin: occ.baseline.origin,
    effectiveDate: head.date,
    slot: head.slot,
    startTime: head.startTime,
    subject: head.subject,
    group: head.group,
    status: head.status,
    canceled: head.status === "canceled"
      ? { at: head.at, author: head.author, reason: head.reason ?? null, seq: head.seq }
      : null,
    movedFrom: occ.baseline.date !== head.date ? occ.baseline.date : null,
    movedTo: occ.baseline.date !== head.date
      ? { date: head.date, slot: head.slot, startTime: head.startTime }
      : null,
    baseline: occ.baseline,
    versions: shown.map((v) => ({
      seq: v.seq, kind: v.kind, at: v.at, author: v.author, live: v.live, head: v.head,
      supersededBy: v.supersededBy, targets: v.targets,
      date: v.date, slot: v.slot, startTime: v.startTime, subject: v.subject, group: v.group,
      status: v.status, reason: v.reason,
    })),
    hiddenVersions: occ.versions.length - shown.length || undefined,
    fork: occ.fork
      ? {
          heads: headsShown.map((h) => ({ seq: h.seq, date: h.date, slot: h.slot, startTime: h.startTime, subject: h.subject, group: h.group, author: h.author, at: h.at })),
          hiddenHeads: occ.heads.length - headsShown.length || undefined,
        }
      : null,
    pattern: pat ? { patternId: pat.payload.patternId, seq: pat.seq, author: pat.author, at: pat.at } : null,
    detached: occ.detached || undefined,
    withdrawn: null,
  };
}

function witnessSummary(w) {
  return {
    witnessSeq: w.seq,
    source: w.payload.source,
    witnessId: w.payload.witnessId,
    observedAt: Number(w.payload.observedAt),
    receivedAt: w.at,
    receivedSeq: w.seq,
    status: w.payload.status,
    dates: w.payload.dates ?? [],
    importer: w.author,
    scope: w.payload.observer?.memberships ?? [],
  };
}

function changesFor(cell, official, occ, head) {
  const items = [];
  if (cell.updatedAt) items.push({ kind: "homework", at: cell.updatedAt, by: cell.entries[0]?.authors?.[0]?.name ?? null });
  if (head.at) items.push({ kind: head.status === "canceled" ? "canceled" : head.kind === "amend" ? "timetable" : "added", at: head.at, by: head.author });
  if (occ.fork) items.push({ kind: "fork", at: Math.max(...occ.heads.map((h) => h.at ?? 0)), by: null });
  if (official?.observedAt) items.push({ kind: "official", at: official.receivedAt ?? official.observedAt, by: official.importer });
  if (official?.orderDivergence) items.push({ kind: "order-divergence", at: official.orderDivergence.latestReceived.receivedAt, by: official.orderDivergence.latestReceived.importer });
  items.sort((a, b) => b.at - a.at);
  return items.slice(0, 6);
}

export function dayView(db, p, date, { since = null, today = null, includeRemoved = false } = {}) {
  const classId = p.class_id;
  const fold = foldTimetable(db, classId);
  const occs = occurrencesOnDate(db, classId, date);
  const wstate = witnessStateForDate(db, classId, date);
  const lessons = [];
  const reader = { id: p.id, steward: !!p.steward };
  let unlisted = 0;
  let uncovered = 0;
  let possible = 0;
  for (const occ of occs.active) {
    const placements = occ.placements.filter((h) => (includeRemoved || !h.removed) && visibleTo(p, h.subject, h.group));
    if (!placements.length) continue;
    const head = placements[0];
    const ops = store.cellOps(db, occ.cellId);
    const cell = store.foldCell(occ.cellId, ops, reader);
    const entries = cell.entries.map((e) => ({
      ...e,
      subjectMismatch: e.subjectSnapshots && e.subjectSnapshots.length ? !e.subjectSnapshots.includes(head.subject) : false,
    }));
    const merged = { ...cell, entries };
    const official = officialFor(head, occ.lineageId, wstate);
    if (official.state === "unlisted") unlisted++;
    if (official.state === "uncovered") uncovered++;
    if (official.state === "possible") possible++;
    const changes = changesFor(merged, official, occ, head);
    const changedAt = changes.length ? changes[0].at : 0;
    const summary = occurrenceSummary(occ, head, fold, p);
    if (placements.length > 1) {
      summary.siblingPlacements = placements.slice(1).map((h) => ({ date: h.date, slot: h.slot, startTime: h.startTime, subject: h.subject, group: h.group }));
    }
    lessons.push({
      lessonId: occ.lineageId,
      cellId: occ.cellId,
      slot: head.slot,
      startTime: head.startTime,
      subject: head.subject,
      group: head.group,
      cell: {
        ...merged,
        official,
        headline: headlineOf(merged, official),
        conflicts: conflictsOf(merged, official),
        assurance: assuranceOf(merged, official, occ, head),
        review: occ.fork || head.status==='canceled' ? undefined : projectedHomeworkReview(db,{
          classId,cellId:occ.cellId,subject:head.subject,group:head.group,date,entries,official,ops,
        }),
      },
      occurrence: summary,
      changedAt,
      changes,
      newSince: since != null && changedAt > Number(since),
    });
  }

  // Two live lessons for one (date, slot, group) is a real inconsistency. It is shown, not resolved
  // by arrival order: every reader sees which lessons collide.
  const bySlot = new Map();
  for (const l of lessons) {
    if (l.occurrence.status === "canceled") continue;
    const k = l.slot + "|" + l.group;
    const list = bySlot.get(k) ?? [];
    list.push(l);
    bySlot.set(k, list);
  }
  const timetableConflicts = [];
  for (const [k, list] of bySlot) {
    if (list.length < 2) continue;
    const [slot, group] = k.split("|");
    const entry = { date, slot: Number(slot), group, lessons: list.map((l) => ({ lessonId: l.lessonId, cellId: l.cellId, subject: l.subject, startTime: l.startTime })) };
    timetableConflicts.push(entry);
    for (const l of list) l.occurrence.slotConflict = { with: entry.lessons.filter((x) => x.lessonId !== l.lessonId) };
  }

  const movedOut = occs.movedOut.filter((o) => (includeRemoved || !o.movedTo.removed) && visibleTo(p, o.movedTo.subject, o.movedTo.group)).map((o) => ({
    lessonId: o.lineageId, cellId: o.cellId, subject: o.movedTo.subject, group: o.movedTo.group,
    slot: o.baseline.slot, startTime: o.baseline.startTime, movedTo: o.movedTo,
  }));
  const withdrawn = occs.withdrawn.filter((o) => visibleTo(p, o.baseline.subject, o.baseline.group)).map((o) => ({
    lessonId: o.lineageId, cellId: o.cellId, subject: o.baseline.subject, group: o.baseline.group,
    slot: o.baseline.slot, startTime: o.baseline.startTime,
    withdrawnBy: (o.versions.find((v) => v.live && v.targets.length === 0) ?? null)?.author ?? null,
    reason: "withdrawn from the board; the history is kept",
  }));

  const { ambiguous, unmatched } = dayOfficial(db, classId, p, date, wstate);
  const witnesses = wstate.witnesses
    .filter((w) => visibleToMembersOf(w, p))
    .map(witnessSummary)
    .sort((a, b) => b.observedAt - a.observedAt || b.receivedSeq - a.receivedSeq);

  const current = witnesses[0] ?? null;
  const latestReceived = witnesses.length ? [...witnesses].sort((a, b) => b.receivedSeq - a.receivedSeq)[0] : null;
  const orderDivergence = !!(current && latestReceived && current.witnessSeq !== latestReceived.witnessSeq && current.status !== latestReceived.status);

  return {
    date,
    today,
    schoolYear: schoolYearOf(date),
    class: { id: classId, name: p.class_name },
    lessons,
    movedOut,
    withdrawn,
    timetableConflicts,
    officialOnly: { ambiguous, unmatched },
    review: [...ambiguous, ...unmatched],
    coverage: {
      witnesses,
      current,
      latestReceived,
      orderDivergence,
      // "Complete" is relative to the reader: every lesson this reader can see on this date has some
      // official reading. A complete snapshot from another subgroup must not make it look complete here.
      complete: lessons.length > 0 && uncovered === 0,
      unlisted,
      uncovered,
      possible,
      conflicting: lessons.filter((l) => l.cell.conflicts.length).length,
    },
    changesSince: since == null ? null : lessons.filter((l) => l.newSince).map((l) => ({ lessonId: l.lessonId, cellId: l.cellId, subject: l.subject, changedAt: l.changedAt, changes: l.changes })),
  };
}

function visibleToMembersOf(w, p) {
  const ms = w.payload.observer?.memberships ?? [];
  return ms.some((m) => m.subject === "*") || ms.length > 0;
}

export function lessonDates(db, p) {
  return visibleDates(db, p);
}

export function defaultDate(db, p, today) {
  const dates = lessonDates(db, p);
  if (!dates.length) return today;
  if (dates.includes(today)) return today;
  return dates.find((d) => d >= today) ?? dates[dates.length - 1];
}

export function cellViewFull(db, p, cellId) {
  const occ = store.cellFor(db, p, cellId);
  if (!occ) return null;
  const date = occ.date;
  // Explicit historical-cell reads and queued operations still resolve their original identity.
  const day = dayView(db, p, date, { includeRemoved: true });
  const lesson = day.lessons.find((l) => l.cellId === cellId);
  if (lesson) return { ...lesson.cell, occurrence: lesson.occurrence, lesson: { lessonId: lesson.lessonId, cellId, date, slot: lesson.slot, startTime: lesson.startTime, subject: lesson.subject, group: lesson.group } };
  const movedOut = day.movedOut.find((l) => l.cellId === cellId);
  if (movedOut) {
    const other = dayView(db, p, movedOut.movedTo.date, { includeRemoved: true });
    const found = other.lessons.find((l) => l.cellId === cellId);
    if (found) return { ...found.cell, occurrence: found.occurrence, movedFrom: date, lesson: { lessonId: found.lessonId, cellId, date: movedOut.movedTo.date, slot: found.slot, startTime: found.startTime, subject: found.subject, group: found.group } };
  }
  return null;
}
