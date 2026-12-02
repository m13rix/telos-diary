/** Stage 2: a stage-1 database upgrades in place, keeping sessions, cells and homework. */
import crypto from "node:crypto";
import { DatabaseSync } from "node:sqlite";
import * as L from "./lib.mjs";

const sha256 = (x) => crypto.createHash("sha256").update(String(x), "utf8").digest("hex");

/** Exactly the stage-1 schema candidate 3 shipped, with no schema_migrations table. */
function stage1Db(file, token) {
  const db = new DatabaseSync(file);
  db.exec(`
    PRAGMA foreign_keys = ON;
    CREATE TABLE classes(id TEXT PRIMARY KEY, name TEXT NOT NULL);
    CREATE TABLE codes(code_hash TEXT PRIMARY KEY, class_id TEXT NOT NULL, subject TEXT NOT NULL, group_key TEXT NOT NULL, label TEXT NOT NULL, revoked INTEGER NOT NULL DEFAULT 0, created_at INTEGER NOT NULL);
    CREATE TABLE participants(id TEXT PRIMARY KEY, class_id TEXT NOT NULL, name TEXT NOT NULL, token_hash TEXT NOT NULL UNIQUE, created_at INTEGER NOT NULL, revoked_at INTEGER);
    CREATE TABLE memberships(participant_id TEXT NOT NULL, subject TEXT NOT NULL, group_key TEXT NOT NULL, PRIMARY KEY(participant_id, subject));
    CREATE TABLE lessons(id TEXT PRIMARY KEY, class_id TEXT NOT NULL, date TEXT NOT NULL, slot INTEGER NOT NULL, start_time TEXT NOT NULL, subject TEXT NOT NULL, group_key TEXT NOT NULL DEFAULT '');
    CREATE TABLE cells(id TEXT PRIMARY KEY, class_id TEXT NOT NULL, lesson_id TEXT NOT NULL UNIQUE);
    CREATE TABLE ops(seq INTEGER PRIMARY KEY AUTOINCREMENT, op_key TEXT NOT NULL, cell_id TEXT NOT NULL, participant_id TEXT NOT NULL, kind TEXT NOT NULL, text TEXT, contradicts TEXT, targets TEXT, target_seq INTEGER, at INTEGER NOT NULL, UNIQUE(participant_id, op_key));
  `);
  const at = Date.now();
  db.prepare("INSERT INTO classes(id,name) VALUES(?,?)").run("7a", "7-A");
  db.prepare("INSERT INTO participants(id,class_id,name,token_hash,created_at) VALUES(?,?,?,?,?)").run("p_old", "7a", "Old Anna", sha256("td3:session:" + token), at);
  db.prepare("INSERT INTO memberships(participant_id,subject,group_key) VALUES(?,?,?)").run("p_old", "*", "A");
  db.prepare("INSERT INTO lessons(id,class_id,date,slot,start_time,subject,group_key) VALUES(?,?,?,?,?,?,?)").run("les_old_1", "7a", "2026-03-09", 1, "08:30", "Algebra", "");
  db.prepare("INSERT INTO lessons(id,class_id,date,slot,start_time,subject,group_key) VALUES(?,?,?,?,?,?,?)").run("les_old_2", "7a", "2026-03-09", 2, "09:25", "History", "");
  db.prepare("INSERT INTO cells(id,class_id,lesson_id) VALUES(?,?,?)").run("cel_old_1", "7a", "les_old_1");
  db.prepare("INSERT INTO cells(id,class_id,lesson_id) VALUES(?,?,?)").run("cel_old_2", "7a", "les_old_2");
  db.prepare("INSERT INTO ops(op_key,cell_id,participant_id,kind,text,at) VALUES(?,?,?,?,?,?)").run("op_old_write_1", "cel_old_1", "p_old", "add", "old homework", at);
  db.close();
}

export async function run() {
  const token = "old-session-token-123";
  const db = L.tmpDb();
  stage1Db(db, token);
  let s = await L.start({ db, env: { TD_JOIN_LIMIT: "300", TD_RATE_LIMIT: "5000" } });
  try {
    let r = await L.req(s.base, "/api/whoami", { token });
    L.eq(r.status, 200, "t22: the stage-1 session survives the upgrade");
    L.eq(r.json.participant.name, "Old Anna", "t22: the participant row is unchanged");
    r = await L.req(s.base, "/api/profile", { token });
    L.eq(r.json, { displayName: "Old Anna", hasPhoto: false }, "t22: an existing session gets its original name and no photo");
    r = await L.req(s.base, "/api/day/2026-03-09", { token });
    L.eq(r.status, 200, "t22: the old day is readable");
    L.eq(r.json.lessons[0].cell.entries.map((e) => e.text), ["old homework"], "t22: old homework is intact");
    L.eq(r.json.lessons.length, 2, "t22: both old lessons are on the day");

    const raw = L.openDb(db);
    const migrations = raw.prepare("SELECT version FROM schema_migrations ORDER BY version").all().map((x) => Number(x.version));
    L.eq(migrations, [1, 2, 3, 4, 5], "t22: all five migrations are recorded, in order");
    const cols = raw.prepare("PRAGMA table_info(lessons)").all().map((x) => x.name);
    L.check(["lineage_id", "origin", "pattern_id"].every((c) => cols.includes(c)), "t22: lessons gained the stage-2 columns");
    const opCols = raw.prepare("PRAGMA table_info(ops)").all().map((x) => x.name);
    L.check(opCols.includes("subject_snapshot"), "t22: ops gained subject_snapshot");
    const tables = raw.prepare("SELECT name FROM sqlite_master WHERE type='table'").all().map((x) => x.name);
    L.check(tables.includes("journal") && tables.includes("witness_items"), "t22: the journal and witness tables exist");
    L.eq(raw.prepare("SELECT COUNT(*) n FROM journal").get().n, 0, "t22: the upgrade invents no statements");
    raw.close();

    /* the new mechanism works on the migrated file, and the pre-upgrade rows are baseline-backed */
    r = await L.req(s.base, "/api/timetable", {
      method: "POST", token,
      body: { opId: "op_after_migration_1", kind: "claim", date: "2026-03-10", slot: 1, startTime: "08:30", subject: "Geometry" },
    });
    L.eq(r.status, 201, "t22: a lesson can be claimed after the upgrade");
    r = await L.req(s.base, "/api/day/2026-03-10", { token });
    L.eq(r.json.lessons.map((l) => l.subject), ["Geometry"], "t22: the claimed lesson is visible");
    r = await L.req(s.base, "/api/day/2026-03-09", { token });
    L.eq(r.json.lessons[0].cell.entries.map((e) => e.text), ["old homework"], "t22: the upgrade did not disturb the old cell");
    L.eq(r.json.lessons[0].occurrence.origin, "seed", "t22: a pre-upgrade lesson reads as baseline-backed");
    L.eq(r.json.lessons[0].occurrence.baseline.date, "2026-03-09", "t22: ... with its baseline intact");

    // A pre-upgrade lesson can be amended and the amendment retracted back to its baseline.
    const line = r.json.lessons[0];
    r = await L.req(s.base, "/api/timetable", { method: "POST", token, body: { opId: "op_mig_amend_001", kind: "amend", lineageId: line.lessonId, startTime: "08:40" } });
    L.eq(r.status, 201, "t22: a pre-upgrade lesson can be amended");
    r = await L.req(s.base, "/api/timetable", { method: "POST", token, body: { opId: "op_mig_retract_1", kind: "retract", targets: [r.json.op.seq] } });
    r = await L.req(s.base, "/api/day/2026-03-09", { token });
    L.eq(r.json.lessons.find((l) => l.subject === "Algebra")?.startTime, "08:30", "t22: retracting the amendment returns to the pre-upgrade baseline");

    /* an official witness works on the migrated file */
    r = await L.req(s.base, "/api/witnesses", {
      method: "POST", token,
      body: { source: "synth", witnessId: "mig-w1", observedAt: "2026-05-01T09:00:00Z", status: "complete", dates: ["2026-03-09"], items: [] },
    });
    L.eq(r.status, 201, "t22: a witness can be recorded after the upgrade");
    r = await L.req(s.base, "/api/day/2026-03-09", { token });
    L.eq(r.json.lessons.every((l) => l.cell.official.state === "unlisted"), true, "t22: the derived official reading works on migrated rows");

    /* a second start applies no migrations again and duplicates nothing */
    s.kill();
    await s.waitExit();
    s = await L.start({ db, env: { TD_JOIN_LIMIT: "300", TD_RATE_LIMIT: "5000" } });
    const raw2 = L.openDb(db);
    L.eq(raw2.prepare("SELECT COUNT(*) n FROM schema_migrations").get().n, 5, "t22: migrations are applied once");
    L.eq(raw2.prepare("SELECT COUNT(*) n FROM lessons WHERE id='les_old_1'").get().n, 1, "t22: restart did not duplicate the old lesson");
    raw2.close();
    r = await L.req(s.base, "/api/day/2026-03-09", { token });
    L.eq(r.json.lessons[0].cell.entries.map((e) => e.text), ["old homework"], "t22: the old homework survived a second start");
    L.eq((await L.req(s.base, "/api/witnesses", { token })).json.witnesses.length, 1, "t22: the witness survived a second start");
  } finally {
    s.kill();
    await s.waitExit();
  }
}
