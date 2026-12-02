#!/usr/bin/env node
/** Print the synthetic timetable and join codes. This is the whole fixture; there is no hidden data. */
import { openDb, dbPath, CODES, DATES, CLASSES } from "./src/db.mjs";
import { rmSync } from "node:fs";

const file = dbPath();
if (process.argv.includes("--reset")) {
  for (const suffix of ["", "-wal", "-shm"]) {
    try { rmSync(file + suffix); } catch {}
  }
  console.log("removed", file);
}
const db = openDb(file);
const counts = db.prepare("SELECT class_id, COUNT(*) n, COUNT(DISTINCT date) d FROM lessons GROUP BY class_id").all();
console.log("database:", file);
for (const c of counts) console.log("class", c.class_id, ":", c.n, "lessons over", c.d, "dates");
console.log("dates:", DATES.join(", "));
console.log("\njoin codes (synthetic capabilities, one per class+subject+group):");
for (const c of CODES) console.log("  " + c.code.padEnd(10) + c.label);
console.log("\nSynthetic only: every pupil, class and homework entry here is invented.");
db.close();
