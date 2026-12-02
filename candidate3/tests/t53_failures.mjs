import { spawn } from "node:child_process";
import { readFileSync } from "node:fs";
import path from "node:path";
import * as L from "./lib.mjs";
import * as H from "./lib4.mjs";

const BASE2 = path.join(L.ROOT, "baseline2");

/** Start the *untouched* stage-2 server (baseline2) on a file. Used only to make a genuine old DB. */
async function startBaseline2(dbFile, port) {
  const proc = spawn(process.execPath, ["server.mjs"], {
    cwd: BASE2, env: { ...process.env, TD_DB: dbFile, TD_PORT: String(port), TD_TODAY: L.TODAY, TD_QUIET: "1" },
    stdio: ["ignore", "pipe", "pipe"],
  });
  let err = "";
  proc.stderr.on("data", (c) => { err += c.toString(); });
  const base = "http://127.0.0.1:" + port;
  const deadline = Date.now() + 15000;
  for (;;) {
    if (Date.now() > deadline) { proc.kill("SIGKILL"); throw new Error("baseline2 did not start: " + err); }
    try { if ((await fetch(base + "/healthz")).ok) break; } catch {}
    await new Promise((r) => setTimeout(r, 40));
  }
  return { base, proc, kill() { try { proc.kill("SIGKILL"); } catch {} }, waitExit() { return new Promise((r) => (proc.exitCode !== null ? r() : proc.once("exit", r))); } };
}

export async function run() {
  /* ---------------- as-of: the past is reproducible ---------------- */
  {
    const s = await L.start({ env: { TD_JOIN_LIMIT: "300", TD_REVIEW_HOURS: "0" } });
    try {
      const anna = await L.join(s.base, "7A-A", "Anna");
      const boris = await L.join(s.base, "7A-A", "Boris");
      const stew = await L.join(s.base, "7A-MOD-A", "Steward");
      const cellId = await H.cellIdOf(s, anna.token, "Algebra");
      await L.op(s.base, anna.token, cellId, { opId: H.OPK("a1"), kind: "add", text: "p.42 ex.3" });
      await L.op(s.base, boris.token, cellId, { opId: H.OPK("b1"), kind: "add", text: "bring a ruler" });
      const atT1 = H.cellOf(await L.day(s.base, boris.token), cellId);
      const seqT1 = atT1.seq;
      const rep = await H.report(s, boris.token, cellId, { targetKind: "entry", text: "p.42 ex.3", reason: "bullying" });
      L.eq(rep.json.evidenceSeq, seqT1, "t53: the report records the version the reporter was looking at");
      const h = await H.mod(s, stew.token, "hold", { opId: H.HOLDK("h1"), reportId: rep.json.id, mode: "assertion", reason: "bullying" });
      L.eq(h.status, 201, "t53: the line is withheld");
      const live = H.cellOf(await L.day(s.base, boris.token), cellId);
      L.check(live.entries.length < atT1.entries.length, "t53: the live board has changed");
      // The replay is an evidence power: a classmate must not be able to use it as an archive that
      // undoes the quarantine.
      L.eq((await H.asOf(s, boris.token, cellId, seqT1)).status, 403, "t53: a classmate cannot replay a version that still contains the withheld line");
      L.eq((await H.get(s, "/c/" + cellId + "/history?asOf=" + seqT1, boris.token)).status, 403, "t53: and the HTML replay is refused too");
      const past = await H.asOf(s, stew.token, cellId, seqT1);
      L.eq(past.status, 200, "t53: the steward can replay the version the reporter saw");
      L.eq(past.json.cell.entries.map((e) => e.text), atT1.entries.map((e) => e.text), "t53: as-of shows exactly the entries the reader saw then");
      L.eq(past.json.cell.state, atT1.state, "t53: as-of shows the state at that version");
      L.eq(past.json.cell.held.length, 0, "t53: the later hold is not visible in the past");
      L.eq(past.json.asOf, seqT1, "t53: the response echoes the version");
      const pastPage = await H.get(s, "/c/" + cellId + "/history?asOf=" + seqT1, stew.token);
      L.eq(pastPage.status, 200, "t53: the HTML history has an as-of mode for a steward");
      L.check(/as it stood at change/.test(pastPage.text), "t53: the page says it is a replay");
      L.eq((await H.asOf(s, stew.token, cellId, 0)).status, 400, "t53: asOf=0 is a bad request");
      L.eq((await H.asOf(s, stew.token, cellId, "abc")).status, 400, "t53: a non-numeric asOf is a bad request");
      const clamp = await H.asOf(s, stew.token, cellId, 999999);
      L.eq(clamp.status, 200, "t53: a future asOf is clamped, not refused");
      L.eq(clamp.json.cell.held.length, live.held.length, "t53: a future asOf equals the live board");
      const authorPast = await H.asOf(s, anna.token, cellId, seqT1);
      L.check(authorPast.status === 403, "t53: the author cannot replay the archive either (the board after the hold is what she reads)");
    } finally { s.kill(); await s.waitExit(); }
  }

  /* ---------------- private tables unreadable: fail closed, board intact ---------------- */
  {
    const s = await L.start({ env: { TD_JOIN_LIMIT: "300", TD_OPERATOR_TOKEN: "op" } });
    try {
      const anna = await L.join(s.base, "7A-A", "Anna");
      const boris = await L.join(s.base, "7A-A", "Boris");
      const stew = await L.join(s.base, "7A-MOD-A", "Steward");
      const cellId = await H.cellIdOf(s, anna.token, "Algebra");
      await L.op(s.base, anna.token, cellId, { opId: H.OPK("o1"), kind: "add", text: "SENSITIVE-LINE" });
      const rep = await H.report(s, boris.token, cellId, { targetKind: "entry", text: "SENSITIVE-LINE", reason: "unsafe", note: "SECRET-NOTE" });
      const h = await H.mod(s, stew.token, "hold", { opId: H.HOLDK("h1"), reportId: rep.json.id, mode: "assertion", reason: "unsafe" });
      const before = H.cellOf(await L.day(s.base, boris.token), cellId);
      L.eq(before.held.length, 1, "t53: a hold is in force before the outage");

      const rw = L.openDb(s.db);
      rw.exec("ALTER TABLE reports RENAME TO reports_off");
      rw.exec("ALTER TABLE report_events RENAME TO report_events_off");
      rw.exec("ALTER TABLE report_notes RENAME TO report_notes_off");
      rw.exec("ALTER TABLE role_events RENAME TO role_events_off");
      try {
        const day = await L.req(s.base, "/api/day/" + L.TODAY, { token: boris.token });
        L.eq(day.status, 200, "t53: the board still renders with the private tables gone");
        L.eq(H.cellOf(day.json, cellId).held.length, 1, "t53: the hold is still applied");
        L.check(!JSON.stringify(day.json).includes("SENSITIVE-LINE"), "t53: the withheld line is NOT republished by the outage");
        const write = await L.op(s.base, anna.token, cellId, { opId: H.OPK("o2"), kind: "add", text: "still writable" });
        L.eq(write.status, 201, "t53: homework writes still work");
        L.eq((await H.queue(s, stew.token)).status, 404, "t53: the steward surface fails closed (404)");
        L.eq((await H.get(s, "/reports", stew.token)).status, 404, "t53: and so does the review page");
        const rep2 = await H.report(s, boris.token, cellId, { targetKind: "entry", text: "still writable", reason: "other" });
        L.eq(rep2.status, 500, "t53: a report during the outage is a clean 500");
        const opPage = await H.get(s, "/day/" + L.TODAY, anna.token);
        L.eq(opPage.status, 200, "t53: the author's page still renders");
      } finally {
        rw.exec("ALTER TABLE reports_off RENAME TO reports");
        rw.exec("ALTER TABLE report_events_off RENAME TO report_events");
        rw.exec("ALTER TABLE report_notes_off RENAME TO report_notes");
        rw.exec("ALTER TABLE role_events_off RENAME TO role_events");
        rw.close();
      }
      L.eq((await H.queue(s, stew.token)).status, 200, "t53: the steward surface recovers when the tables come back");
      L.eq(H.cellOf(await L.day(s.base, boris.token), cellId).held.length, 1, "t53: and the hold never moved");
      L.eq(H.dbOne(s.db, "SELECT COUNT(*) n FROM reports").n, 1, "t53: the failed report wrote no row");
    } finally { s.kill(); await s.waitExit(); }
  }

  /* ---------------- writer lock: no half-applied moderation ---------------- */
  {
    const s = await L.start({ env: { TD_JOIN_LIMIT: "300" } });
    try {
      const anna = await L.join(s.base, "7A-A", "Anna");
      const boris = await L.join(s.base, "7A-A", "Boris");
      const stew = await L.join(s.base, "7A-MOD-A", "Steward");
      const cellId = await H.cellIdOf(s, anna.token, "Algebra");
      await L.op(s.base, anna.token, cellId, { opId: H.OPK("l1"), kind: "add", text: "locked line" });
      const rep = await H.report(s, boris.token, cellId, { targetKind: "entry", text: "locked line", reason: "other" });
      const lock = L.openDb(s.db);
      lock.exec("BEGIN IMMEDIATE");
      try {
        const blocked = await H.mod(s, stew.token, "hold", { opId: H.HOLDK("l1"), reportId: rep.json.id, mode: "assertion", reason: "other" });
        L.eq(blocked.status, 500, "t53: a hold during a writer lock is a 5xx, not a silent success");
        L.eq(H.dbOne(s.db, "SELECT COUNT(*) n FROM ops WHERE kind='hold'").n, 0, "t53: no moderation row was written");
        L.eq(H.cellOf(await L.day(s.base, boris.token), cellId).entries.some((e) => e.text === "locked line"), true, "t53: the line is still standing");
        const blockedReport = await H.report(s, boris.token, cellId, { targetKind: "entry", text: "locked line", reason: "spam" });
        L.eq(blockedReport.status, 500, "t53: a report during a writer lock is a clean 5xx");
      } finally {
        lock.exec("ROLLBACK");
        lock.close();
      }
      /* two stewards releasing the same hold at the same moment: one action, no second row */
      {
        const r2 = await L.start({ env: { TD_JOIN_LIMIT: "300" } });
        try {
          const a2 = await L.join(r2.base, "7A-A", "Anna");
          const b2 = await L.join(r2.base, "7A-A", "Boris");
          const w1 = await L.join(r2.base, "7A-MOD-A", "Stew A");
          const w2 = await L.join(r2.base, "7A-MOD-A", "Stew B");
          const c2 = await H.cellIdOf(r2, a2.token, "Algebra");
          await L.op(r2.base, a2.token, c2, { opId: H.OPK("dl1"), kind: "add", text: "double release line" });
          const rp = await H.report(r2, b2.token, c2, { targetKind: "entry", text: "double release line", reason: "other" });
          const hl = await H.mod(r2, w1.token, "hold", { opId: H.HOLDK("dl1"), reportId: rp.json.id, mode: "assertion", reason: "other" });
          const both = await Promise.all([
            H.mod(r2, w1.token, "release", { opId: H.HOLDK("dl2"), holdSeq: hl.json.seq }),
            H.mod(r2, w2.token, "release", { opId: H.HOLDK("dl3"), holdSeq: hl.json.seq }),
          ]);
          L.eq(both.map((x) => x.status).sort(), [201, 409], "t53: two simultaneous releases: one succeeds, one 409");
          L.eq(H.dbOne(r2.db, "SELECT COUNT(*) n FROM ops WHERE kind='retract' AND target_seq=?", hl.json.seq).n, 1, "t53: exactly one release row exists");
          L.eq(H.cellOf(await L.day(r2.base, b2.token), c2).entries.some((e) => e.text === "double release line"), true, "t53: the line is back once");
          const closes = await Promise.all([
            H.mod(r2, w1.token, "close", { opId: H.HOLDK("dl4"), reportId: rp.json.id, disposition: "handled" }),
            H.mod(r2, w2.token, "close", { opId: H.HOLDK("dl5"), reportId: rp.json.id, disposition: "no-action" }),
          ]);
          L.eq(closes.map((x) => x.status).sort(), [201, 409], "t53: two simultaneous closes: one succeeds, one 409");
          L.eq(H.dbOne(r2.db, "SELECT COUNT(*) n FROM report_events WHERE report_id=? AND kind='close'", rp.json.id).n, 1, "t53: exactly one close event exists");
        } finally { r2.kill(); await r2.waitExit(); }
      }

      const retry = await H.mod(s, stew.token, "hold", { opId: H.HOLDK("l1"), reportId: rep.json.id, mode: "assertion", reason: "other" });
      L.eq(retry.status, 201, "t53: the same button works after the lock is released");
      L.eq(retry.json.held, 1, "t53: and withholds exactly one assertion");
      L.eq(H.dbOne(s.db, "SELECT COUNT(*) n FROM ops WHERE kind='hold'").n, 1, "t53: exactly one hold row exists");
    } finally { s.kill(); await s.waitExit(); }
  }

  /* ---------------- SIGKILL: nothing is stored, everything is recomputed ---------------- */
  {
    const db = L.tmpDb();
    const s1 = await L.start({ db, env: { TD_JOIN_LIMIT: "300" } });
    let a, b, w, cellId, before;
    try {
      a = await L.join(s1.base, "7A-A", "Anna");
      b = await L.join(s1.base, "7A-A", "Boris");
      w = await L.join(s1.base, "7A-MOD-A", "Steward");
      cellId = await H.cellIdOf(s1, a.token, "Algebra");
      await L.op(s1.base, a.token, cellId, { opId: H.OPK("k1"), kind: "add", text: "crash line" });
      await L.op(s1.base, b.token, cellId, { opId: H.OPK("k2"), kind: "add", text: "other line" });
      const rep = await H.report(s1, b.token, cellId, { targetKind: "entry", text: "crash line", reason: "bullying" });
      const h = await H.mod(s1, w.token, "hold", { opId: H.HOLDK("k1"), reportId: rep.json.id, mode: "line", reason: "bullying" });
      L.eq(h.status, 201, "t53: a line hold exists before the crash");
      before = JSON.stringify(H.cellOf(await L.day(s1.base, b.token), cellId));
      s1.kill("SIGKILL");
      await s1.waitExit();
    } finally { s1.kill(); await s1.waitExit(); }
    const s2 = await L.start({ db, env: { TD_JOIN_LIMIT: "300" } });
    try {
      const after = JSON.stringify(H.cellOf(await L.day(s2.base, b.token, L.TODAY), cellId));
      L.eq(after, before, "t53: the whole cell is byte-identical after kill -9 and restart");
      L.eq((await H.queue(s2, w.token)).status, 200, "t53: the pre-crash session is still a steward");
      L.eq(H.dbOne(db, "PRAGMA integrity_check").integrity_check, "ok", "t53: sqlite integrity is ok");
      const cov = await H.get(s2, "/api/operator/coverage?classId=7a", w.token);
      L.check(cov.status === 404, "t53: the operator route is closed without a token");
    } finally { s2.kill(); await s2.waitExit(); }
  }

  /* ---------------- concurrent writers ---------------- */
  {
    const s = await L.start({ env: { TD_JOIN_LIMIT: "300" } });
    try {
      const anna = await L.join(s.base, "7A-A", "Anna");
      const boris = await L.join(s.base, "7A-A", "Boris");
      const stew = await L.join(s.base, "7A-MOD-A", "Steward");
      const cellId = await H.cellIdOf(s, anna.token, "Algebra");
      await L.op(s.base, anna.token, cellId, { opId: H.OPK("q1"), kind: "add", text: "race line" });
      const burst = await Promise.all(Array.from({ length: 10 }, () =>
        H.report(s, boris.token, cellId, { targetKind: "entry", text: "race line", reason: "other" })));
      L.eq(H.dbOne(s.db, "SELECT COUNT(*) n FROM reports").n, 1, "t53: ten concurrent identical reports are one row");
      L.eq(burst.filter((r) => r.status === 201).length, 1, "t53: exactly one of them created it");
      L.eq(burst.filter((r) => r.status === 200 && r.json?.deduped).length, 9, "t53: the other nine were deduped");
      const rid = burst.find((r) => r.status === 201).json.id;
      const holds = await Promise.all(Array.from({ length: 20 }, () =>
        H.mod(s, stew.token, "hold", { opId: H.HOLDK("q1"), reportId: rid, mode: "assertion", reason: "other" })));
      L.eq(holds.filter((r) => r.status === 201 || (r.status === 200 && r.json?.replayed)).length, 20, "t53: every retry of one hold answers 200/201", JSON.stringify(holds.map((r) => r.status)));
      L.eq(H.dbOne(s.db, "SELECT COUNT(*) n FROM ops WHERE kind='hold'").n, 1, "t53: twenty concurrent retries are one hold");
      L.eq(H.cellOf(await L.day(s.base, boris.token), cellId).entries.some((e) => e.text === "race line"), false, "t53: the line is withheld once");

      /* retract + re-add racing a hold: the stale decision must not hide the newer assertion */
      const fresh = await L.start({ env: { TD_JOIN_LIMIT: "300" } });
      try {
        const a2 = await L.join(fresh.base, "7A-A", "Anna");
        const b2 = await L.join(fresh.base, "7A-A", "Boris");
        const w2 = await L.join(fresh.base, "7A-MOD-A", "Steward");
        const c2 = await H.cellIdOf(fresh, a2.token, "Algebra");
        const first = await L.op(fresh.base, a2.token, c2, { opId: H.OPK("r1"), kind: "add", text: "racy line" });
        const rep = await H.report(fresh, b2.token, c2, { targetKind: "entry", text: "racy line", reason: "other" });
        const [h, t] = await Promise.all([
          H.mod(fresh, w2.token, "hold", { opId: H.HOLDK("r1"), reportId: rep.json.id, mode: "assertion", reason: "other" }),
          (async () => {
            await L.op(fresh.base, a2.token, c2, { opId: H.OPK("r2"), kind: "retract", targetSeq: first.json.op.seq });
            return L.op(fresh.base, a2.token, c2, { opId: H.OPK("r3"), kind: "add", text: "racy line" });
          })(),
        ]);
        L.check([201, 409].includes(h.status), "t53: the racing hold is either applied or refused, never a 5xx", h.status + " " + h.text);
        const board = H.cellOf(await L.day(fresh.base, b2.token), c2).entries.some((e) => e.text === "racy line");
        if (h.status === 201 && t.json?.op) {
          L.eq(board, true, "t53: an assertion hold cannot reach the re-add that happened after it");
        } else {
          L.eq(board, true, "t53: a refused stale hold leaves the newer assertion standing");
        }
      } finally { fresh.kill(); await fresh.waitExit(); }
    } finally { s.kill(); await s.waitExit(); }
  }

  /* ---------------- migration from a genuine stage-2 database ---------------- */
  {
    const db = L.tmpDb();
    const port = await L.freePort();
    const old = await startBaseline2(db, port);
    let token, cellId, homeworkSeq;
    try {
      const j = await L.req(old.base, "/api/join", { method: "POST", body: { code: "7A-A", name: "Anna" } });
      token = j.json.token;
      const v = await L.req(old.base, "/api/day/" + L.TODAY, { token });
      cellId = v.json.lessons.find((l) => l.subject === "Algebra").cellId;
      const o = await L.req(old.base, "/api/cells/" + cellId + "/op", { method: "POST", token, body: { opId: H.OPK("m1"), kind: "add", text: "stage-2 homework" } });
      homeworkSeq = o.json.op.seq;
      const w = await L.req(old.base, "/api/witnesses", {
        method: "POST", token,
        body: {
          source: "synthetic", witnessId: "w1", observedAt: 1772400000000, status: "complete", dates: [L.TODAY],
          items: [{ itemKey: "i1", date: L.TODAY, slot: 1, startTime: "08:30", subject: "Algebra", homeworkText: "official text", itemStatus: "ok" }],
        },
      });
      L.check(w.status < 400, "t53: the untouched stage-2 server records a witness", w.status + " " + w.text);
    } finally { old.kill(); await old.waitExit(); }

    const counts = L.openDb(db);
    const beforeRows = {
      ops: counts.prepare("SELECT COUNT(*) n FROM ops").get().n,
      journal: counts.prepare("SELECT COUNT(*) n FROM journal").get().n,
      items: counts.prepare("SELECT COUNT(*) n FROM witness_items").get().n,
      migrations: counts.prepare("SELECT COUNT(*) n FROM schema_migrations").get().n,
    };
    counts.close();
    L.eq(beforeRows.migrations, 2, "t53: the old file is at schema version 2");

    const s = await L.start({ db, env: { TD_JOIN_LIMIT: "300" } });
    try {
      const after = L.openDb(db);
      const versions = after.prepare("SELECT version FROM schema_migrations ORDER BY version").all().map((r) => Number(r.version));
      const afterRows = {
        ops: after.prepare("SELECT COUNT(*) n FROM ops").get().n,
        journal: after.prepare("SELECT COUNT(*) n FROM journal").get().n,
        items: after.prepare("SELECT COUNT(*) n FROM witness_items").get().n,
      };
      after.close();
      L.eq(versions, [1, 2, 3, 4, 5], "t53: the stage-2 file is upgraded to v5 in place");
      L.eq(afterRows, { ops: beforeRows.ops, journal: beforeRows.journal, items: beforeRows.items }, "t53: no op, journal or witness row was added or lost");
      const day = await L.day(s.base, token);
      L.eq(H.cellOf(day, cellId).entries.map((e) => e.text), ["stage-2 homework"], "t53: the stage-2 homework still reads the same");
      L.check(JSON.stringify(day).includes("official text"), "t53: the official witness still reads the same");
      const stew = await L.join(s.base, "7A-MOD-A", "Steward");
      const rep2 = await H.report(s, (await L.join(s.base, "7A-A", "Boris")).token, cellId, { targetKind: "entry", text: "stage-2 homework", reason: "other" });
      L.eq(rep2.status, 201, "t53: an old line can be reported after the upgrade");
      const h = await H.mod(s, stew.token, "hold", { opId: H.HOLDK("m1"), reportId: rep2.json.id, mode: "assertion", reason: "other" });
      L.eq(h.status, 201, "t53: an old line can be withheld after the upgrade");
      const again = await H.mod(s, stew.token, "release", { opId: H.HOLDK("m2"), holdSeq: h.json.seq });
      L.eq(again.status, 201, "t53: and released again");
    } finally { s.kill(); await s.waitExit(); }

    const s2 = await L.start({ db, env: { TD_JOIN_LIMIT: "300" } });
    try {
      const check = L.openDb(db);
      L.eq(check.prepare("SELECT COUNT(*) n FROM schema_migrations").get().n, 5, "t53: a second start applies nothing");
      L.eq(check.prepare("SELECT COUNT(*) n FROM ops").get().n, beforeRows.ops + 2, "t53: and duplicates nothing (two moderation ops were added)");
      check.close();
      L.eq((await L.day(s2.base, token)).date, L.TODAY, "t53: the pre-upgrade session still works");
    } finally { s2.kill(); await s2.waitExit(); }
  }
}
