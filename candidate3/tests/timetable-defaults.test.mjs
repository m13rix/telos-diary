import test from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { openDb } from "../src/db.mjs";
import {
  initAccounts,
  registerClass,
  createGuest,
  applyDiaryHistory,
  regularTimetable,
} from "../src/diary-accounts.mjs";
import {
  defaultVersion,
  saveWeekdayDefault,
  slotsWithDefaults,
} from "../src/timetable-defaults.mjs";
import * as day from "../src/day2.mjs";
import * as tt from "../src/timetable.mjs";
import * as store from "../src/store.mjs";

const today = "2026-11-03",
  date = "2026-11-05";
function fixture() {
  const dir = mkdtempSync(path.join(tmpdir(), "td-defaults-")),
    db = openDb(path.join(dir, "diary.db"));
  initAccounts(db);
  registerClass(
    db,
    {
      classId: "defaults-class",
      className: "10А",
      schoolId: "test",
      schoolName: "Тестовая школа",
      year: "2026-2027",
    },
    [
      { subject: "Английский", group: "A" },
      { subject: "Английский", group: "B" },
    ],
  );
  const { p } = createGuest(db, {
    classId: "defaults-class",
    groups: [{ subject: "Английский", group: "A" }],
  });
  const regular = {
    slots: [
      {
        weekday: 4,
        slot: 1,
        startTime: "08:00",
        subject: "Алгебра",
        group: "",
      },
      { weekday: 4, slot: 2, startTime: "08:55", subject: "Физика", group: "" },
      {
        weekday: 4,
        slot: 3,
        startTime: "09:50",
        subject: "Английский",
        group: "A",
      },
    ],
    sourceFrom: "2026-10-15",
    sourceTo: "2026-10-29",
    study: [
      { from: "2026-11-05", to: "2026-11-11" },
      { from: "2026-11-13", to: "2026-12-04" },
    ],
  };
  const history = {
    snapshots: [],
    regular,
    grades: { marks: [], from: "2026-09-01", to: today },
  };
  applyDiaryHistory(db, p, history, today);
  const lessons = day.dayView(db, p, date).lessons;
  const slots = [lessons[1], lessons[0], lessons[2]].map((l, i) => ({
    slot: i + 1,
    startTime: lessons[i].startTime,
    subject: i === 1 ? "Алгебра — практика" : l.subject,
    group: l.group,
    sourceSlot: l.slot,
    sourceSubject: l.subject,
    sourceGroup: l.group,
    sourceTime: l.startTime,
  }));
  const input = {
    opId: "test_weekday_default_1",
    date,
    expectedVersion: defaultVersion(db, p, date),
    slots,
  };
  const close = () => {
    db.close();
    rmSync(dir, { recursive: true, force: true });
  };
  return { db, p, input, history, close };
}
function save(f, input = f.input) {
  f.db.exec("SAVEPOINT test_default");
  try {
    const r = saveWeekdayDefault(f.db, f.p, input, today);
    f.db.exec("RELEASE test_default");
    return r;
  } catch (e) {
    f.db.exec("ROLLBACK TO test_default; RELEASE test_default");
    throw e;
  }
}

test("weekday default persists, preserves lesson identity and homework, respects holidays and dated exceptions", () => {
  const f = fixture();
  try {
    const before = day.dayView(f.db, f.p, "2026-11-19").lessons,
      original = before[0];
    assert.equal(
      store.applyOp(f.db, f.p, original.cellId, {
        kind: "add",
        opId: "future_homework_1",
        text: "Сделать упражнения",
      }).status,
      201,
    );
    const exception = day.dayView(f.db, f.p, "2026-11-26").lessons[0];
    assert.equal(
      tt.applyStatement(f.db, f.p, {
        kind: "amend",
        opId: "one_day_exception",
        lineageId: exception.lessonId,
        subject: "Разовая замена",
      }).status,
      201,
    );
    const other = tt.applyStatement(f.db, f.p, {
      kind: "claim",
      opId: "other_track_1",
      date: "2026-11-19",
      slot: 3,
      startTime: "09:50",
      subject: "Английский",
      group: "B",
      allowParallel: true,
    });
    assert.equal(other.status, 403);
    const b=createGuest(f.db,{classId:f.p.class_id,groups:[{subject:'Английский',group:'B'}]}).p;
    const bLesson=tt.applyStatement(f.db,b,{kind:'claim',opId:'actual_other_track',date:'2026-11-19',slot:3,startTime:'09:50',subject:'Английский',group:'B',allowParallel:true});assert.equal(bLesson.status,201);
    const summary = save(f);
    assert.equal(day.dayView(f.db,b,'2026-11-19').lessons.find(l=>l.cellId===bLesson.cellId).subject,'Английский');
    assert.ok(summary.changed > 0);
    assert.ok(summary.preserved >= 1);
    const after = day.dayView(f.db, f.p, "2026-11-19").lessons;
    const algebra = after.find((l) => l.cellId === original.cellId);
    assert.equal(algebra.subject, "Алгебра — практика");
    assert.equal(algebra.slot, 2);
    assert.equal(algebra.startTime, "08:55");
    assert.equal(algebra.cell.entries[0].text, "Сделать упражнения");
    assert.equal(day.dayView(f.db, f.p, "2026-11-12").lessons.length, 0);
    assert.equal(
      day
        .dayView(f.db, f.p, "2026-11-26")
        .lessons.find((l) => l.lessonId === exception.lessonId).subject,
      "Разовая замена",
    );
    assert.equal(
      regularTimetable(f.db, f.p).slots.find((s) => s.slot === 2).subject,
      "Алгебра — практика",
    );
    const n = f.db.prepare("SELECT COUNT(*) n FROM journal").get().n;
    assert.equal(save(f).replayed, true);
    assert.equal(f.db.prepare("SELECT COUNT(*) n FROM journal").get().n, n);
    applyDiaryHistory(f.db, f.p, f.history, today);
    assert.equal(
      regularTimetable(f.db, f.p).slots.find((s) => s.slot === 2).subject,
      "Алгебра — практика",
    );
    assert.equal(
      day
        .dayView(f.db, f.p, "2026-11-19")
        .lessons.find((l) => l.cellId === original.cellId).subject,
      "Алгебра — практика",
    );
    // When a later sync extends the known teaching calendar, generated dates use the manual default.
    const next = {
      ...f.history,
      regular: {
        ...f.history.regular,
        study: [
          ...f.history.regular.study,
          { from: "2026-12-07", to: "2026-12-11" },
        ],
      },
    };
    applyDiaryHistory(f.db, f.p, next, today);
    assert.equal(
      day.dayView(f.db, f.p, "2026-12-10").lessons.find((l) => l.slot === 2)
        .subject,
      "Алгебра — практика",
    );
  } finally {
    f.close();
  }
});

test("weekday defaults reject unauthorized groups and stale revisions, and keep other subgroup templates", () => {
  const f = fixture();
  try {
    const before = f.db.prepare("SELECT COUNT(*) n FROM journal").get().n;
    assert.throws(
      () =>
        save(f, {
          ...f.input,
          slots: [
            { slot: 1, startTime: "08:00", subject: "Английский", group: "B" },
          ],
        }),
      (e) => e.status === 403,
    );
    assert.equal(
      f.db.prepare("SELECT COUNT(*) n FROM journal").get().n,
      before,
    );
    save(f);
    assert.throws(
      () => save(f, { ...f.input, opId: "different_default_id" }),
      (e) => e.code === "stale-default",
    );
    assert.throws(
      () => save(f, { ...f.input, slots: [] }),
      (e) => e.code === "op-id-reused-with-different-payload",
    );
    const other = {
      memberships: [{ subject: "Английский", group: "B" }],
      class_id: f.p.class_id,
    };
    const both = [
      ...f.history.regular.slots,
      {
        weekday: 4,
        slot: 3,
        startTime: "09:50",
        subject: "Английский",
        group: "B",
      },
    ];
    const result = slotsWithDefaults(
      f.db,
      other,
      both.filter((s) => tt.visibleTo(other, s.subject, s.group)),
    );
    assert.ok(result.some((s) => s.group === "B"));
    assert.ok(!result.some((s) => s.group === "A"));
  } finally {
    f.close();
  }
});

test("deleted dated and default-generated lessons stay absent after official history sync",()=>{
  const f=fixture();
  try{
    const selected=day.dayView(f.db,f.p,date).lessons[0];
    assert.equal(tt.applyStatement(f.db,f.p,{kind:"amend",opId:"delete_before_sync",lineageId:selected.lessonId,status:"canceled"},{removeCanceled:true}).status,201);
    save(f,{...f.input,slots:f.input.slots.filter(s=>s.group!=="A")});
    assert.ok(!day.dayView(f.db,f.p,date).lessons.some(l=>l.lessonId===selected.lessonId));
    assert.equal(day.dayView(f.db,f.p,"2026-11-19").lessons.length,2);
    applyDiaryHistory(f.db,f.p,f.history,today);
    assert.ok(!day.dayView(f.db,f.p,date).lessons.some(l=>l.lessonId===selected.lessonId));
    assert.equal(day.dayView(f.db,f.p,"2026-11-19").lessons.length,2);
    assert.ok(day.cellViewFull(f.db,f.p,selected.cellId).occurrence.canceled);
  }finally{f.close();}
});

test("a later recurring edit preserves moves, cancellations and newly added one-day lessons", () => {
  const f = fixture();
  try {
    save(f);
    const moved = day.dayView(f.db, f.p, "2026-11-19").lessons[0];
    assert.equal(
      tt.applyStatement(f.db, f.p, {
        kind: "amend",
        opId: "move_future_lesson",
        lineageId: moved.lessonId,
        date: "2026-11-20",
      }).status,
      201,
    );
    const canceled=day.dayView(f.db,f.p,'2026-11-26').lessons[0];
    assert.equal(tt.applyStatement(f.db,f.p,{kind:'amend',opId:'cancel_future_lesson',lineageId:canceled.lessonId,status:'canceled'}).status,201);
    const extra=tt.applyStatement(f.db,f.p,{kind:'claim',opId:'extra_one_day_lesson',date:'2026-12-03',slot:9,startTime:'16:00',subject:'Консультация',group:''});assert.equal(extra.status,201);
    const input = {
      ...f.input,
      opId: "test_weekday_default_2",
      expectedVersion: defaultVersion(f.db, f.p, date),
      slots: f.input.slots.map((s) => ({
        ...s,
        subject: s.group ? s.subject : "Новый предмет",
      })),
    };
    save(f, input);
    assert.equal(
      day
        .dayView(f.db, f.p, "2026-11-19")
        .lessons.filter((l) => !l.occurrence.canceled).length,
      2,
    );
    assert.equal(
      day
        .dayView(f.db, f.p, "2026-11-20")
        .lessons.find((l) => l.lessonId === moved.lessonId).subject,
      moved.subject,
    );
    assert.ok(day.dayView(f.db,f.p,'2026-11-26').lessons.find(l=>l.lessonId===canceled.lessonId).occurrence.canceled);
    assert.ok(day.dayView(f.db,f.p,'2026-12-03').lessons.some(l=>l.lessonId===extra.lessonId&&l.subject==='Консультация'));
  } finally {
    f.close();
  }
});

 test('newest recurring save replaces a previous future default, including its selected date',()=>{
  const f=fixture();try{
    const futureDate='2026-11-26',first=day.dayView(f.db,f.p,futureDate).lessons[0];
    tt.applyStatement(f.db,f.p,{kind:'amend',opId:'future_selected_edit',lineageId:first.lessonId,subject:'Старая постоянная правка'});
    save(f,{...f.input,date:futureDate,opId:'future_default_policy',expectedVersion:defaultVersion(f.db,f.p,futureDate)});
    const changed={...f.input,opId:'new_default_policy',expectedVersion:defaultVersion(f.db,f.p,date),slots:f.input.slots.map(s=>({...s,subject:s.group?s.subject:'Новое обычное расписание'}))};
    save(f,changed);
    assert.equal(day.dayView(f.db,f.p,futureDate).lessons.filter(l=>!l.occurrence.canceled)[0].subject,'Новое обычное расписание');
    assert.equal(slotsWithDefaults(f.db,f.p,[],{date:futureDate})[0].subject,'Новое обычное расписание');
  }finally{f.close();}
 });
