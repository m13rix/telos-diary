import path from "node:path";
import { mkdirSync } from "node:fs";
import { DatabaseSync } from "node:sqlite";
import { sha256, now } from "./util.mjs";
import { migrate } from "./migrate.mjs";

export const CLASSES = [
  { id: "7a", name: "7-A" },
  { id: "7b", name: "7-B" },
];

export const CODES = [
  { code: "7A-A", classId: "7a", subject: "*", group: "A", label: "7-A default track A" },
  { code: "7A-B", classId: "7a", subject: "*", group: "B", label: "7-A default track B" },
  { code: "7A-INF-A", classId: "7a", subject: "Informatics", group: "A", label: "7-A Informatics A" },
  { code: "7A-INF-B", classId: "7a", subject: "Informatics", group: "B", label: "7-A Informatics B" },
  { code: "7A-ENG-A", classId: "7a", subject: "English", group: "A", label: "7-A English A" },
  { code: "7A-ENG-B", classId: "7a", subject: "English", group: "B", label: "7-A English B" },
  { code: "7B-A", classId: "7b", subject: "*", group: "A", label: "7-B default track A" },
  { code: "7B-B", classId: "7b", subject: "*", group: "B", label: "7-B default track B" },
  // A steward join code grants the steward role *once* (append-only role event, actor "join-code")
  // and the same read scope as any other code. There is no class-wide superpower: one code per scope.
  { code: "7A-MOD-A", classId: "7a", subject: "*", group: "A", role: "steward", label: "7-A track A steward" },
  { code: "7A-MOD-B", classId: "7a", subject: "*", group: "B", role: "steward", label: "7-A track B steward" },
  { code: "7A-MOD-ALL", classId: "7a", subject: "*", group: "", role: "steward", label: "7-A steward (all groups)" },
  { code: "7B-MOD-A", classId: "7b", subject: "*", group: "A", role: "steward", label: "7-B track A steward" },
  { code: "7B-MOD-ALL", classId: "7b", subject: "*", group: "", role: "steward", label: "7-B steward (all groups)" },
];

export const DATES = ["2026-03-02", "2026-03-03", "2026-03-04", "2026-03-05", "2026-03-06"];

const SLOTS = [
  ["08:30", "Algebra", ""],
  ["09:25", "History", ""],
  ["10:30", "Informatics", "split"],
  ["11:25", "Russian", ""],
  ["12:20", "English", "split"],
];

/**
 * The stage-1 fixture: dated occurrence rows with no recurrence claim (origin='seed'). A seed row is
 * *baseline-backed*: it exists without a journal claim, so retracting a later amendment returns to
 * it instead of deleting it. Only claims/patterns can create rows that a retract can withdraw.
 */
export function seed(db) {
  const at = now();
  const cls = db.prepare("INSERT OR IGNORE INTO classes(id, name) VALUES(?, ?)");
  const code = db.prepare(
    "INSERT OR IGNORE INTO codes(code_hash, class_id, subject, group_key, label, created_at, role) VALUES(?,?,?,?,?,?,?)"
  );
  const les = db.prepare(
    "INSERT OR IGNORE INTO lessons(id, class_id, date, slot, start_time, subject, group_key, lineage_id, origin) VALUES(?,?,?,?,?,?,?,?,?)"
  );
  const cel = db.prepare("INSERT OR IGNORE INTO cells(id, class_id, lesson_id) VALUES(?,?,?)");
  db.exec("BEGIN IMMEDIATE");
  try {
    for (const c of CLASSES) cls.run(c.id, c.name);
    for (const c of CODES) code.run(sha256("td3:code:" + c.code), c.classId, c.subject, c.group, c.label, at, c.role ?? "member");
    for (const c of CLASSES) {
      for (const date of DATES) {
        SLOTS.forEach(([start, subject, mode], index) => {
          const groups = mode === "split" ? ["A", "B"] : [""];
          for (const g of groups) {
            const lessonId = "les_" + c.id + "_" + date.replace(/-/g, "") + "_" + (index + 1) + (g ? "_" + g : "");
            les.run(lessonId, c.id, date, index + 1, start, subject, g, lessonId, "seed");
            cel.run("cel_" + lessonId.slice(4), c.id, lessonId);
          }
        });
      }
    }
    db.exec("COMMIT");
  } catch (e) {
    try { db.exec("ROLLBACK"); } catch {}
    throw e;
  }
}

export function openDb(file, { quiet = true } = {}) {
  mkdirSync(path.dirname(path.resolve(file)), { recursive: true });
  const db = new DatabaseSync(file);
  db.exec("PRAGMA journal_mode = WAL");
  db.exec("PRAGMA synchronous = NORMAL");
  db.exec("PRAGMA busy_timeout = 5000");
  db.exec("PRAGMA foreign_keys = ON");
  migrate(db, { quiet });
  // Synthetic stage-1 classes are a development fixture. Production starts with an empty public
  // catalogue and discovers the first real class through the provider connection.
  if (process.env.TD_SEED !== "0") seed(db);
  return db;
}

export function dbPath() {
  return process.env.TD_DB ?? path.join(import.meta.dirname, "..", "var", "diary.db");
}
