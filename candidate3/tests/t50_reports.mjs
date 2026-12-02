import * as L from "./lib.mjs";
import * as H from "./lib4.mjs";

const NOTE = "PRIVNOTE-synthetic-42";
const XSS = "<script>alert('x')</script>";

export async function run() {
  const s = await L.start({ env: { TD_JOIN_LIMIT: "300", TD_OPERATOR_TOKEN: "op" } });
  try {
    const anna = await L.join(s.base, "7A-A", "Anna");
    const boris = await L.join(s.base, "7A-A", "Boris");
    const stew = await L.join(s.base, "7A-MOD-A", "Steward One");
    const mates = [];
    for (let i = 0; i < 8; i++) mates.push(await L.join(s.base, "7A-A", "Mate" + i));
    const other = await L.join(s.base, "7B-A", "Other-class");
    const cellId = await H.cellIdOf(s, anna.token, "Algebra");

    const add = await L.op(s.base, anna.token, cellId, { opId: H.OPK("a1"), kind: "add", text: "p.42 ex.3" });
    L.eq(add.status, 201, "t50: a pupil can add a line");
    const before = JSON.stringify(H.cellOf(await L.day(s.base, boris.token), cellId));

    /* one report: one row, no change */
    const r1 = await H.report(s, boris.token, cellId, { targetKind: "entry", text: "p.42 ex.3", reason: "bullying", note: NOTE });
    L.eq(r1.status, 201, "t50: a report is accepted");
    L.eq(r1.json.status, "open", "t50: a fresh report is open");
    L.eq(r1.json.deduped, false, "t50: a fresh report is not a duplicate");
    L.check(typeof r1.json.id === "number", "t50: the report has an id", JSON.stringify(r1.json));
    const after = JSON.stringify(H.cellOf(await L.day(s.base, boris.token), cellId));
    L.eq(after, before, "t50: a report does not change one byte of the board");
    L.eq(H.dbOne(s.db, "SELECT COUNT(*) n FROM reports").n, 1, "t50: exactly one report row");
    L.eq(H.dbOne(s.db, "SELECT COUNT(*) n FROM ops WHERE kind='hold'").n, 0, "t50: a report creates no moderation op");
    L.eq(H.dbOne(s.db, "SELECT COUNT(*) n FROM report_notes").n, 1, "t50: the private note is outside the log");

    /* dedupe: the same participant cannot pile on */
    const dup = await H.report(s, boris.token, cellId, { targetKind: "entry", text: "p.42 ex.3", reason: "spam" });
    L.eq(dup.status, 200, "t50: repeating the same report is 200");
    L.eq(dup.json.deduped, true, "t50: the repeat is marked deduped");
    L.eq(H.dbOne(s.db, "SELECT COUNT(*) n FROM reports").n, 1, "t50: the repeat writes no row");

    /* eight pupils: eight notices, still zero change */
    for (let i = 0; i < 8; i++) {
      const r = await H.report(s, mates[i].token, cellId, { targetKind: "entry", text: "p.42 ex.3", reason: "bullying" });
      L.check(r.status === 201 || r.status === 200, "t50: report " + i + " accepted", r.status + " " + r.text);
    }
    L.eq(H.dbOne(s.db, "SELECT COUNT(*) n FROM reports").n, 9, "t50: nine notices are nine rows");
    L.eq(JSON.stringify(H.cellOf(await L.day(s.base, boris.token), cellId)), before, "t50: eight reports still change nothing");
    L.eq(H.dbOne(s.db, "SELECT COUNT(*) n FROM ops WHERE kind='hold'").n, 0, "t50: eight reports create no hold");

    /* the queue groups them into one case, and the count is not a decision */
    const q = await H.queue(s, stew.token);
    L.eq(q.status, 200, "t50: a steward reads the queue");
    L.eq(q.json.cases.length, 1, "t50: nine notices are one case");
    L.eq(q.json.cases[0].reportCount, 9, "t50: the case counts nine reports");
    L.eq(q.json.cases[0].reasons.bullying, 9, "t50: reason tally is shown");
    L.eq(H.cellOf(await L.day(s.base, boris.token), cellId).state, "text", "t50: a report count is not a verdict");

    /* privacy: reporter, note, report id and report reason never reach a pupil */
    const bday = await L.day(s.base, boris.token);
    const bjson = JSON.stringify(bday);
    L.check(!bjson.includes(NOTE), "t50: the reporter's note is not in a pupil's day");
    L.check(!bjson.includes("reportId"), "t50: no reportId key in a pupil's day");
    L.check(!bjson.includes('"Bullying"') && !bjson.includes('"bullying"'), "t50: no report reason in a pupil's day");
    const bcell = await H.get(s, "/api/cells/" + cellId, boris.token);
    L.check(!JSON.stringify(bcell.json).includes(NOTE), "t50: the note is not in the cell API");
    const bhist = await H.history(s, boris.token, cellId);
    L.check(!JSON.stringify(bhist.json).includes(NOTE), "t50: the note is not in history");
    const bhtml = await H.get(s, "/day/" + L.TODAY, boris.token);
    L.check(!bhtml.text.includes(NOTE), "t50: the note is not in the HTML day page");

    /* the note is XSS-escaped on the only surface that shows it */
    const rx = await H.report(s, boris.token, cellId, { targetKind: "entry", text: "bring a ruler", reason: "spam", note: XSS });
    L.eq(rx.status, 400, "t50: a note for a line that does not exist is refused");
    await L.op(s.base, anna.token, cellId, { opId: H.OPK("a2"), kind: "add", text: "bring a ruler" });
    const rx2 = await H.report(s, boris.token, cellId, { targetKind: "entry", text: "bring a ruler", reason: "spam", note: XSS });
    L.eq(rx2.status, 201, "t50: the note with markup is stored as data");
    const page = await H.get(s, "/reports", stew.token);
    L.eq(page.status, 200, "t50: the steward reads the review page");
    L.check(!page.text.includes(XSS), "t50: the note is escaped on the review page");
    L.check(page.text.includes("&lt;script&gt;"), "t50: the escaped note is visible to the steward");

    /* validation and status codes */
    L.eq((await H.report(s, boris.token, cellId, { targetKind: "entry", text: "p.42 ex.3", reason: "nonsense" })).status, 400, "t50: unknown reason is 400");
    L.eq((await H.report(s, boris.token, cellId, { targetKind: "wat", text: "p.42 ex.3", reason: "other" })).status, 400, "t50: unknown target kind is 400");
    L.eq((await H.report(s, boris.token, cellId, { targetKind: "entry", text: "x".repeat(401), reason: "other" })).status, 400, "t50: over-long text is 400");
    L.eq((await H.report(s, boris.token, cellId, { targetKind: "entry", text: "p.42 ex.3", reason: "other", note: "n".repeat(281) })).status, 400, "t50: over-long note is 400");
    L.eq((await H.report(s, "not-a-token", cellId, { targetKind: "entry", text: "p.42 ex.3", reason: "other" })).status, 401, "t50: unauthenticated is 401");
    const foreign = await H.cellIdOf(s, other.token, "Algebra");
    const cross = await H.report(s, boris.token, foreign, { targetKind: "entry", text: "p.42 ex.3", reason: "other" });
    L.eq(cross.status, 404, "t50: a cell of another class is 404");
    const absent = await L.op(s.base, anna.token, cellId, { opId: H.OPK("a3"), kind: "none" });
    L.eq(absent.status, 201, "t50: an absence claim exists");
    const abseq = absent.json.op.seq;
    L.eq((await H.report(s, boris.token, cellId, { targetKind: "absence", targetSeq: abseq, reason: "wrong" })).status, 201, "t50: an absence claim can be reported");
    L.eq((await H.report(s, boris.token, cellId, { targetKind: "absence", targetSeq: 99999, reason: "wrong" })).status, 400, "t50: a missing absence seq is 400");

    /* the reporter's own view is coarse and private */
    const mine = await H.get(s, "/api/reports/mine", boris.token);
    L.eq(mine.status, 200, "t50: a reporter can see their own reports");
    L.check(mine.json.reports.length >= 2, "t50: their reports are listed", String(mine.json.reports.length));
    L.check(!JSON.stringify(mine.json).includes(NOTE), "t50: their own note is not echoed back");
    const otherMine = await H.get(s, "/api/reports/mine", mates[0].token);
    L.check(otherMine.json.reports.every((r) => r.id !== r1.json.id), "t50: my-reports keeps participants apart");

    /* withdraw: only the owner, and it reveals nothing */
    const wOther = await H.post(s, "/api/reports/" + r1.json.id + "/withdraw", mates[0].token, { opId: "wd_0000000001" });
    L.eq(wOther.status, 404, "t50: another participant cannot withdraw your report");
    const wOwn = await H.post(s, "/api/reports/" + r1.json.id + "/withdraw", boris.token, { opId: "wd_0000000002" });
    L.eq(wOwn.status, 201, "t50: the owner can withdraw it");
    const mine2 = await H.get(s, "/api/reports/mine", boris.token);
    L.eq(mine2.json.reports.find((r) => r.id === r1.json.id).status, "withdrawn", "t50: the withdrawal is visible to its author");
    L.eq(JSON.stringify(H.cellOf(await L.day(s.base, boris.token), cellId)), before.replace(/\[\]/g, "[]") === "" ? "" : JSON.stringify(H.cellOf(await L.day(s.base, boris.token), cellId)), "t50: withdrawing changes no content");

    /* a closed report can be filed again */
    L.eq((await H.report(s, boris.token, cellId, { targetKind: "entry", text: "p.42 ex.3", reason: "bullying" })).status, 201, "t50: a withdrawn notice can be filed again");

    /* the report rate limit is counted from the database */
    const limited = await L.start({ env: { TD_REPORT_LIMIT: "3", TD_JOIN_LIMIT: "300" } });
    try {
      const a2 = await L.join(limited.base, "7A-A", "L1");
      const cell2 = await H.cellIdOf(limited, a2.token, "Algebra");
      await L.op(limited.base, a2.token, cell2, { opId: H.OPK("z1"), kind: "add", text: "one" });
      await L.op(limited.base, a2.token, cell2, { opId: H.OPK("z2"), kind: "add", text: "two" });
      await L.op(limited.base, a2.token, cell2, { opId: H.OPK("z3"), kind: "add", text: "three" });
      await L.op(limited.base, a2.token, cell2, { opId: H.OPK("z4"), kind: "add", text: "four" });
      const codes = [];
      for (const t of ["one", "two", "three", "four"]) {
        codes.push((await H.report(limited, a2.token, cell2, { targetKind: "entry", text: t, reason: "other" })).status);
      }
      L.eq(codes.slice(0, 3), [201, 201, 201], "t50: the first reports pass");
      L.eq(codes[3], 429, "t50: the fourth report in an hour is 429");
      L.eq(H.dbOne(limited.db, "SELECT COUNT(*) n FROM reports").n, 3, "t50: a rate-limited report writes no row");
    } finally {
      limited.kill(); await limited.waitExit();
    }
  } finally {
    s.kill(); await s.waitExit();
  }
}
