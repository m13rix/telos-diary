import {
  newId,
  normText,
  now,
  sha256,
  token,
  OP_KEY,
  validDate,
  weekdayOf,
  dateRange,
  schoolYearOf,
} from "./util.mjs";
import * as tt from "./timetable.mjs";

export function initTimetableDefaults(db) {
  db.exec(`CREATE TABLE IF NOT EXISTS diary_weekday_defaults(
    id INTEGER PRIMARY KEY AUTOINCREMENT, class_id TEXT NOT NULL REFERENCES classes(id),
    weekday INTEGER NOT NULL, effective_from TEXT NOT NULL, participant_id TEXT NOT NULL REFERENCES participants(id),
    op_key TEXT NOT NULL, fingerprint TEXT NOT NULL, data TEXT NOT NULL, created_at INTEGER NOT NULL,
    UNIQUE(participant_id,op_key));
    CREATE INDEX IF NOT EXISTS weekday_defaults_class ON diary_weekday_defaults(class_id,weekday,effective_from);
    CREATE TABLE IF NOT EXISTS diary_default_occurrences(lineage_id TEXT PRIMARY KEY REFERENCES lessons(id),
      default_id INTEGER NOT NULL REFERENCES diary_weekday_defaults(id), heads TEXT NOT NULL);`);
}
function records(db, p, weekday = null, date = null) {
  return db
    .prepare(
      "SELECT * FROM diary_weekday_defaults WHERE class_id=? ORDER BY id",
    )
    .all(p.class_id)
    .filter(
      (r) =>
        (weekday === null || r.weekday === weekday) &&
        (!date || r.effective_from <= date),
    )
    .map((r) => ({ ...r, data: JSON.parse(r.data) }));
}
export function defaultVersion(db, p, date) {
  return sha256(
    JSON.stringify(records(db, p, weekdayOf(date)).map((r) => r.id)),
  );
}
export function slotsWithDefaults(db, p, slots, { date = null } = {}) {
  let result = [...slots];
  for (const r of records(db, p, date ? weekdayOf(date) : null, date)) {
    const author = { memberships: r.data.memberships };
    result = result.filter(
      (s) =>
        s.weekday !== r.weekday ||
        !tt.canWriteGroup(author, s.subject, s.group),
    );
    result.push(
      ...r.data.slots
        .filter((s) => tt.visibleTo(p, s.subject, s.group))
        .map((s) => ({
          weekday: r.weekday,
          slot: s.slot,
          startTime: s.startTime,
          subject: s.subject,
          group: s.group,
        })),
    );
  }
  return result.sort(
    (a, b) =>
      a.weekday - b.weekday ||
      a.slot - b.slot ||
      a.startTime.localeCompare(b.startTime),
  );
}
class DefaultError extends Error {
  constructor(error, status = 400) {
    super(error);
    this.code = error;
    this.status = status;
  }
}
const fail = (error, status) => {
  throw new DefaultError(error, status);
};
const headsOf = (o) =>
  o.heads
    .map((h) => h.seq)
    .filter(Boolean)
    .sort((a, b) => a - b);
const same = (a, b) => JSON.stringify(a) === JSON.stringify(b);

/** Called inside the UI batch transaction, after the selected day's edits. */
export function saveWeekdayDefault(db, p, input, today) {
  if (
    !input ||
    !OP_KEY.test(String(input.opId ?? "")) ||
    !validDate(input.date)
  )
    fail("bad-default");
  if (!Array.isArray(input.slots) || input.slots.length > 30)
    fail("bad-default");
  const seen = new Set();
  const slots = input.slots.map((s) => {
    const row = {
      slot: Number(s?.slot),
      startTime: String(s?.startTime ?? ""),
      subject: normText(s?.subject),
      group: normText(s?.group ?? ""),
      sourceSlot: s?.sourceSlot == null ? null : Number(s.sourceSlot),
      sourceSubject: normText(s?.sourceSubject),
      sourceGroup: normText(s?.sourceGroup ?? ""),
      sourceTime: String(s?.sourceTime ?? ""),
    };
    if (
      !Number.isInteger(row.slot) ||
      row.slot < 1 ||
      row.slot > 100 ||
      !/^([01]\d|2[0-3]):[0-5]\d$/.test(row.startTime) ||
      !row.subject ||
      row.subject.length > 40 ||
      row.group.length > 8
    )
      fail("bad-default");
    if (!tt.canWriteGroup(p, row.subject, row.group))
      fail("not-your-group", 403);
    const key = JSON.stringify([row.slot, row.group]);
    if (seen.has(key)) fail("bad-default");
    seen.add(key);
    return row;
  });
  const weekday = weekdayOf(input.date),
    effectiveFrom = input.date > today ? input.date : today;
  const fingerprint = sha256(JSON.stringify({ date: input.date, slots }));
  const prior = db
    .prepare(
      "SELECT * FROM diary_weekday_defaults WHERE participant_id=? AND op_key=?",
    )
    .get(p.id, input.opId);
  if (prior) {
    if (prior.fingerprint !== fingerprint)
      fail("op-id-reused-with-different-payload");
    return { replayed: true, weekday, effectiveFrom: prior.effective_from };
  }
  if (input.expectedVersion !== defaultVersion(db, p, input.date))
    fail("stale-default", 409);
  if (
    db
      .prepare(
        "SELECT COUNT(*) n FROM diary_weekday_defaults WHERE participant_id=? AND created_at>?",
      )
      .get(p.id, now() - 3600000).n >= 20
  )
    fail("rate-limited", 429);
  const sources = db
    .prepare("SELECT data FROM diary_regular_timetables WHERE class_id=?")
    .all(p.class_id)
    .map((r) => JSON.parse(r.data));
  const study = sources
    .flatMap((r) => r.study ?? [])
    .filter((r) => validDate(r.from) && validDate(r.to));
  const year = schoolYearOf(today);
  const end = study.length
    ? study
        .map((r) => r.to)
        .sort()
        .at(-1)
    : year.slice(5) + "-08-31";
  if (effectiveFrom > year.slice(5) + "-08-31") fail("bad-default-date");
  const memberships = (p.memberships ?? []).map((m) => ({
    subject: m.subject,
    group: m.group,
  }));
  const result = db
    .prepare(
      "INSERT INTO diary_weekday_defaults(class_id,weekday,effective_from,participant_id,op_key,fingerprint,data,created_at) VALUES(?,?,?,?,?,?,?,?)",
    )
    .run(
      p.class_id,
      weekday,
      effectiveFrom,
      p.id,
      input.opId,
      fingerprint,
      JSON.stringify({ slots, memberships, selectedDate: input.date }),
      now(),
    );
  const defaultId = Number(result.lastInsertRowid);
  const actorId = "p_default_" + sha256(p.id).slice(0, 20);
  db.prepare(
    "INSERT OR IGNORE INTO participants(id,class_id,name,token_hash,created_at) VALUES(?,?,?,?,?)",
  ).run(actorId, p.class_id, "Расписание класса", "!system:" + token(), now());
  const actor = {
    id: actorId,
    class_id: p.class_id,
    name: "Расписание класса",
    memberships,
  };
  // A frozen fold lets us inspect every existing occurrence once. Every future day is independent.
  const fold = tt.foldTimetable(db, p.class_id);
  const allRows = db
    .prepare(
      "SELECT l.*,c.id AS cell_id FROM lessons l JOIN cells c ON c.lesson_id=l.id WHERE l.class_id=?",
    )
    .all(p.class_id);
  const byDate = new Map();
  for (const row of allRows) {
    const occurrence = tt.occurrenceOf(db, p.class_id, row, fold);
    const d = occurrence.head?.date ?? row.date;
    const list = byDate.get(d) ?? [];
    list.push({ row, o: occurrence });
    byDate.set(d, list);
    if (row.date !== d) {
      const old = byDate.get(row.date) ?? [];
      old.push({ row, o: occurrence });
      byDate.set(row.date, old);
    }
  }
  const tracks = db.prepare("SELECT * FROM diary_default_occurrences").all();
  const tracked = new Map(tracks.map((r) => [r.lineage_id, r]));
  const updateTrack = db.prepare(
    "INSERT INTO diary_default_occurrences(lineage_id,default_id,heads) VALUES(?,?,?) ON CONFLICT(lineage_id) DO UPDATE SET default_id=excluded.default_id,heads=excluded.heads",
  );
  // The explicitly selected day is part of this default, rather than a one-day exception.
  // A later recurring save may update it; a later human amendment will break this tracked version.
  for (const {o} of byDate.get(input.date) ?? []) {
    if (!o.withdrawn && !o.fork && o.head.date === input.date && tt.canWriteGroup(p,o.head.subject,o.head.group)) {
      updateTrack.run(o.lineageId,defaultId,JSON.stringify(headsOf(o)));
    }
  }
  let changed = 0,
    generated = 0,
    preserved = 0;
  const reason = "Обычное расписание · " + p.name;
  function amend(o, state) {
    const seq = tt.insertJournal(db, actor, {
      kind: "amend",
      lineageId: o.lineageId,
      targets: headsOf(o),
      opKey: newId("default_"),
      payload: { ...state, removed: state.status === "canceled", reason, input: null, weekdayDefault: defaultId },
    });
    updateTrack.run(o.lineageId, defaultId, JSON.stringify([seq]));
    changed++;
  }
  if (end >= effectiveFrom)
    for (const date of dateRange(effectiveFrom, end, 400)) {
      if (
        date === input.date ||
        weekdayOf(date) !== weekday ||
        (study.length && !study.some((r) => date >= r.from && date <= r.to))
      )
        continue;
      const existing = (byDate.get(date) ?? []).filter(
        ({ o, row }) =>
          tt.canWriteGroup(
            p,
            o.head?.subject ?? row.subject,
            o.head?.group ?? row.group_key,
          ) || tt.canWriteGroup(p, row.subject, row.group_key),
      );
      // Whole-day exceptions are intentional: do not undo a move, fork, cancellation, or withdrawal.
      const protectedDay = existing.some(({ o, row }) => {
        if (o.withdrawn || o.fork || o.baseline.date !== date) return true;
        const track = tracked.get(o.lineageId);
        if (track) return !same(JSON.parse(track.heads), headsOf(o));
        return !(
          (row.origin === "regular" &&
            o.versions.every((v) => v.kind === "claim")) ||
          ((!row.origin || row.origin === "seed") && !o.versions.length)
        );
      });
      if (protectedDay) {
        preserved++;
        continue;
      }
      const used = new Set();
      for (const s of slots) {
        const candidates = existing.filter((x) => !used.has(x.o.lineageId));
        const match =
          candidates.find(
            ({ o }) =>
              o.head.subject === s.sourceSubject &&
              o.head.group === s.sourceGroup &&
              o.head.slot === s.sourceSlot,
          ) ??
          candidates.find(
            ({ o }) =>
              o.head.slot === s.sourceSlot && o.head.group === s.sourceGroup,
          );
        const state = {
          date,
          slot: s.slot,
          startTime: s.startTime,
          subject: s.subject,
          group: s.group,
          status: "scheduled",
        };
        if (match) {
          used.add(match.o.lineageId);
          const h = match.o.head;
          if (
            !["slot", "startTime", "subject", "group", "status"].every(
              (k) => h[k] === state[k],
            )
          )
            amend(match.o, state);
          else
            updateTrack.run(
              match.o.lineageId,
              defaultId,
              JSON.stringify(headsOf(match.o)),
            );
        } else {
          const id = newId("les_default_"),
            cellId = "cel_" + id.slice(4);
          db.prepare(
            "INSERT INTO lessons(id,class_id,date,slot,start_time,subject,group_key,lineage_id,origin) VALUES(?,?,?,?,?,?,?,?,?)",
          ).run(
            id,
            p.class_id,
            date,
            s.slot,
            s.startTime,
            s.subject,
            s.group,
            id,
            "regular",
          );
          db.prepare(
            "INSERT INTO cells(id,class_id,lesson_id) VALUES(?,?,?)",
          ).run(cellId, p.class_id, id);
          const seq = tt.insertJournal(db, actor, {
            kind: "claim",
            lineageId: id,
            targets: [],
            opKey: newId("default_"),
            payload: {
              ...state,
              reason,
              input: null,
              weekdayDefault: defaultId,
            },
          });
          updateTrack.run(id, defaultId, JSON.stringify([seq]));
          generated++;
        }
      }
      for (const { o } of existing)
        if (!used.has(o.lineageId) && !o.head.removed)
          amend(o, { ...o.head, status: "canceled" });
    }
  return { weekday, effectiveFrom, changed, generated, preserved };
}
