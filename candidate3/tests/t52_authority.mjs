import * as L from "./lib.mjs";
import * as H from "./lib4.mjs";

const OPTOK = { "x-operator-token": "op" };

export async function run() {
  const s = await L.start({ env: { TD_JOIN_LIMIT: "300", TD_OPERATOR_TOKEN: "op", TD_REVIEW_HOURS: "72" } });
  try {
    const anna = await L.join(s.base, "7A-A", "Anna");           // track A
    const boris = await L.join(s.base, "7A-A", "Boris");         // track A
    const vera = await L.join(s.base, "7A-B", "Vera");           // track B
    const stewA = await L.join(s.base, "7A-MOD-A", "Steward A");
    const stewB = await L.join(s.base, "7A-MOD-B", "Steward B");
    const pupilB = await L.join(s.base, "7B-A", "Pupil B");

    /* ---- a non-steward cannot even see the routes ---- */
    const missing = await H.get(s, "/api/moderation/nothing-here", anna.token);
    for (const [name, p] of [["queue", "/api/moderation/queue"], ["log", "/api/moderation/log"]]) {
      const r = await H.get(s, p, anna.token);
      L.eq(r.status, 404, "t52: a pupil gets 404 on " + name);
      L.eq(r.text, missing.text, "t52: the " + name + " 404 body is indistinguishable from a missing route");
    }
    for (const act of ["hold", "release", "close", "reopen"]) {
      L.eq((await H.mod(s, anna.token, act, { opId: H.HOLDK("x" + act), cellId: "cel_x", targets: [1], reason: "spam", holdSeq: 1, reportId: 1 })).status, 404,
        "t52: a pupil gets 404 on POST moderation/" + act);
    }
    L.eq((await H.get(s, "/reports", anna.token)).status, 404, "t52: a pupil gets 404 on the review page");
    L.eq((await H.get(s, "/api/operator/coverage?classId=7a", anna.token)).status, 404, "t52: the operator surface is closed without the token");

    /* ---- scope: track A cannot touch track B ---- */
    const infA = await H.cellIdOf(s, anna.token, "Informatics", "A");
    const infB = await H.cellIdOf(s, vera.token, "Informatics", "B");
    L.check(infA !== infB, "t52: the split lesson has two cells");
    const vb = await L.op(s.base, vera.token, infB, { opId: H.OPK("v1"), kind: "add", text: "B track line" });
    const rB = await H.report(s, vera.token, infB, { targetKind: "entry", text: "B track line", reason: "other" });
    L.eq(rB.status, 201, "t52: a B pupil reports inside B");
    L.eq((await H.get(s, "/api/cells/" + infB, stewA.token)).status, 404, "t52: a steward of A cannot read a B cell");
    const qA = await H.queue(s, stewA.token);
    L.check(qA.status === 200, "t52: the A steward reads their queue");
    L.check(!JSON.stringify(qA.json).includes("B track line"), "t52: the B case is not in the A queue at all");
    L.eq((await H.mod(s, stewA.token, "hold", { opId: H.HOLDK("s1"), cellId: infB, targets: [vb.json.op.seq], mode: "assertion", reason: "other" })).status, 404,
      "t52: the A steward cannot hold a B assertion");
    const qB = await H.queue(s, stewB.token);
    L.eq(qB.status, 200, "t52: the B steward reads their queue");
    L.eq(qB.json.cases.length, 1, "t52: the B steward sees exactly the B case");

    /* ---- self-review: nobody judges their own case ---- */
    const cellId = await H.cellIdOf(s, anna.token, "Algebra");
    const own = await L.op(s.base, stewA.token, cellId, { opId: H.OPK("sa1"), kind: "add", text: "steward line" });
    L.eq(own.status, 201, "t52: a steward can also write homework");
    L.eq((await H.mod(s, stewA.token, "hold", { opId: H.HOLDK("s2"), cellId, targets: [own.json.op.seq], mode: "assertion", reason: "spam" })).status, 409,
      "t52: a steward cannot withhold their own line");
    const aline = await L.op(s.base, anna.token, cellId, { opId: H.OPK("a1"), kind: "add", text: "algebra line" });
    const rOwn = await H.report(s, boris.token, cellId, { targetKind: "entry", text: "steward line", reason: "other" });
    L.eq((await H.mod(s, stewA.token, "close", { opId: H.HOLDK("s3"), reportId: rOwn.json.id, disposition: "no-action" })).status, 409,
      "t52: a steward cannot close a report about their own line");
    const rAnna = await H.report(s, boris.token, cellId, { targetKind: "entry", text: "algebra line", reason: "other" });
    const hOwn = await H.mod(s, stewA.token, "hold", { opId: H.HOLDK("s4"), reportId: rAnna.json.id, mode: "assertion", reason: "other" });
    L.eq(hOwn.status, 201, "t52: but a steward may withhold someone else's line");
    const appeal = await H.report(s, anna.token, cellId, { targetKind: "moderation", targetHoldSeq: hOwn.json.seq, reason: "wrong" });
    L.eq(appeal.status, 201, "t52: the author appeals a hold");
    L.eq((await H.mod(s, stewA.token, "close", { opId: H.HOLDK("s5"), reportId: appeal.json.id, disposition: "handled" })).status, 409,
      "t52: the holder cannot close the appeal of their own hold");
    L.eq((await H.report(s, stewA.token, cellId, { targetKind: "moderation", targetHoldSeq: hOwn.json.seq, reason: "wrong" })).status, 409,
      "t52: nobody appeals their own hold");
    L.eq((await H.mod(s, stewB.token, "close", { opId: H.HOLDK("s6"), reportId: appeal.json.id, disposition: "handled" })).status, 201,
      "t52: a different steward decides the appeal");
    L.eq((await H.mod(s, stewA.token, "release", { opId: H.HOLDK("s7"), holdSeq: hOwn.json.seq })).status, 201,
      "t52: conceding is always allowed");

    /* ---- close follows the FILING scope; reach follows today's scope ---- */
    await L.op(s.base, anna.token, cellId, { opId: H.OPK("a2"), kind: "add", text: "moved line" });
    const rMove = await H.report(s, boris.token, cellId, { targetKind: "entry", text: "moved line", reason: "spam" });
    L.eq(rMove.status, 201, "t52: a report is filed in track A");
    const hMove = await H.mod(s, stewA.token, "hold", { opId: H.HOLDK("mv0"), reportId: rMove.json.id, mode: "assertion", reason: "spam" });
    L.eq(hMove.status, 201, "t52: track A withholds the line");
    const lineageId = (await L.day(s.base, anna.token)).lessons.find((l) => l.cellId === cellId).lessonId;
    const moved = await L.req(s.base, "/api/timetable", {
      method: "POST", token: stewB.token,
      body: { opId: H.OPK("mv1"), kind: "amend", lineageId, group: "B", subject: "Algebra" },
    });
    L.eq(moved.status, 201, "t52: the lesson is moved into track B", moved.text);
    L.eq((await H.get(s, "/api/cells/" + cellId, stewA.token)).status, 404, "t52: track A can no longer read the cell");
    const qMoved = await H.queue(s, stewA.token);
    const movedCase = qMoved.json.cases.find((c) => c.cellId === cellId);
    L.check(!!movedCase, "t52: the notice stays readable as evidence to the steward who owned it");
    L.eq(movedCase.actionable, false, "t52: it is not actionable for reach any more");
    L.eq(movedCase.unreachable, "moved", "t52: the queue names why");
    L.eq((await H.mod(s, stewA.token, "hold", { opId: H.HOLDK("s8"), reportId: rMove.json.id, mode: "assertion", reason: "spam" })).status, 404,
      "t52: the old steward cannot withhold after the move");
    L.eq((await H.mod(s, stewA.token, "close", { opId: H.HOLDK("s9"), reportId: rMove.json.id, disposition: "no-action" })).status, 201,
      "t52: but the notice can be closed by the scope that filed it — no zombie notices");
    // Reach restoration always has a path: the steward who now owns the lesson can release it.
    L.eq((await H.mod(s, stewA.token, "release", { opId: H.HOLDK("s10"), holdSeq: hMove.json.seq })).status, 404,
      "t52: the old steward cannot restore reach after the move");
    L.eq((await H.mod(s, stewB.token, "release", { opId: H.HOLDK("s11"), holdSeq: hMove.json.seq })).status, 201,
      "t52: the steward of the new scope can, so no hold is stranded by a move");

    /* the evidence of a notice you own survives the lesson leaving your scope — and only that */
    {
      const ev = rMove.json.evidenceSeq;
      const past = await H.asOf(s, stewA.token, cellId, ev);
      L.eq(past.status, 200, "t52: the filing steward can replay the version the notice recorded", past.text.slice(0, 160));
      L.check(past.json.cell.entries.some((e) => e.text === "moved line"), "t52: and sees the board the reporter saw", JSON.stringify(past.json.cell.entries.map((e) => e.text)));
      L.eq(past.json.cell.held.length, 0, "t52: the hold placed after the report is not in the past");
      L.eq((await H.asOf(s, stewA.token, cellId, ev + 100)).status, 404, "t52: but not any later version of a lesson they no longer own");
      L.eq((await H.asOf(s, anna.token, cellId, ev)).status, 404, "t52: and a pupil cannot replay it at all");
      const html = await L.req(s.base, "/c/" + cellId + "/history?asOf=" + ev, { token: stewA.token });
      L.eq(html.status, 200, "t52: the HTML evidence link works for the filing steward");
      L.check(/as it stood at change/.test(html.text), "t52: and says it is a replay");
    }

    /* ---- a withdrawn lesson cannot leave a notice that nobody can close ---- */
    const claim = await L.req(s.base, "/api/timetable", {
      method: "POST", token: anna.token,
      body: { opId: H.OPK("c1"), kind: "claim", date: L.TODAY, startTime: "14:00", subject: "Geometry", group: "" },
    });
    L.eq(claim.status, 201, "t52: a lesson is claimed", claim.text);
    const claimCell = claim.json.cellId;
    L.check(!!claimCell, "t52: the claim has a cell", JSON.stringify(claim.json));
    const g = await L.op(s.base, anna.token, claimCell, { opId: H.OPK("c2"), kind: "add", text: "geometry line" });
    L.eq(g.status, 201, "t52: a line exists in the claimed lesson");
    const rW = await H.report(s, boris.token, claimCell, { targetKind: "entry", text: "geometry line", reason: "other" });
    L.eq(rW.status, 201, "t52: the line is reported");
    const withdraw = await L.req(s.base, "/api/timetable", {
      method: "POST", token: anna.token,
      body: { opId: H.OPK("c3"), kind: "retract", targets: [claim.json.op.seq] },
    });
    L.eq(withdraw.status, 201, "t52: the lesson is withdrawn from the board", withdraw.text);
    L.eq((await H.get(s, "/api/cells/" + claimCell, anna.token)).status, 404, "t52: the withdrawn cell is gone for everyone");
    const qW = await H.queue(s, stewA.token);
    const wCase = qW.json.cases.find((c) => c.cellId === claimCell);
    L.check(!!wCase, "t52: the notice is still recorded");
    L.eq(wCase.unreachable, "withdrawn", "t52: the queue says withdrawn");
    const closedW = await H.mod(s, stewA.token, "close", { opId: H.HOLDK("sw"), reportId: rW.json.id, disposition: "no-action" });
    L.eq(closedW.status, 201, "t52: and it can still be closed by its filing scope");
    L.check(!(await H.queue(s, stewA.token)).json.cases.some((c) => c.cellId === claimCell), "t52: the closed notice leaves the queue");
    L.eq((await H.mod(s, stewA.token, "reopen", { opId: H.HOLDK("sw2"), reportId: rW.json.id })).status, 201, "t52: closing is reversible");
    L.eq((await H.asOf(s, stewA.token, claimCell, rW.json.evidenceSeq)).status, 200, "t52: the evidence of a notice about a withdrawn lesson is still replayable");

    /* ---- operator break-glass: restore only ---- */
    const holdLine = await L.op(s.base, vera.token, infB, { opId: H.OPK("v2"), kind: "add", text: "second B line" });
    const rB2 = await H.report(s, vera.token, infB, { targetKind: "entry", text: "second B line", reason: "bullying" });
    const hB = await H.mod(s, stewB.token, "hold", { opId: H.HOLDK("b1"), reportId: rB2.json.id, mode: "assertion", reason: "bullying" });
    L.eq(hB.status, 201, "t52: the B steward withholds a line");
    const cov0 = await L.req(s.base, "/api/operator/coverage?classId=7a", { headers: OPTOK });
    L.eq(cov0.status, 200, "t52: the operator reads coverage");
    const beforeRevoke = cov0.json.holds.find((h) => h.seq === hB.json.seq);
    L.check(!!beforeRevoke, "t52: the hold is listed", JSON.stringify(cov0.json.holds));
    L.eq(beforeRevoke.orphaned, false, "t52: it is not orphaned while its steward holds the role");
    const covText = JSON.stringify(cov0.json);
    L.check(!covText.includes("second B line"), "t52: coverage contains no held text");
    L.check(!covText.includes("reportId") && !covText.includes("note"), "t52: coverage contains no report id or note");

    const revoke = await L.req(s.base, "/api/operator/roles", {
      method: "POST", headers: OPTOK,
      body: { classId: "7a", participantId: stewB.id, kind: "revoke", reason: "synthetic drill", opId: H.OPK("rv1") },
    });
    L.eq(revoke.status, 201, "t52: the operator revokes the only B steward", revoke.text);
    L.eq((await H.get(s, "/api/moderation/queue", stewB.token)).status, 404, "t52: the revoked steward loses the queue at once");
    L.eq((await H.mod(s, stewB.token, "release", { opId: H.HOLDK("b2"), holdSeq: hB.json.seq })).status, 404, "t52: and cannot release");
    L.eq(H.cellOf(await L.day(s.base, vera.token), infB).entries.some((e) => e.text === "second B line"), false, "t52: the line is still withheld");
    const cov1 = await L.req(s.base, "/api/operator/coverage?classId=7a", { headers: OPTOK });
    const orphan = cov1.json.holds.find((h) => h.seq === hB.json.seq);
    L.check(orphan?.orphaned === true, "t52: the hold is reported orphaned", JSON.stringify(orphan));
    L.check(cov1.json.unattendedScopes.some((x) => x.subject === "Informatics" && x.group === "B"), "t52: the unattended scope is named", JSON.stringify(cov1.json.unattendedScopes));
    const restore = await L.req(s.base, "/api/operator/restore", {
      method: "POST", headers: OPTOK,
      body: { classId: "7a", opId: H.OPK("or1"), holdSeq: hB.json.seq, reason: "steward left" },
    });
    L.eq(restore.status, 201, "t52: the operator can restore reach with no steward at all", restore.text);
    L.eq(H.cellOf(await L.day(s.base, vera.token), infB).entries.some((e) => e.text === "second B line"), true, "t52: the author's own words are back");
    L.eq((await L.req(s.base, "/api/operator/restore", { method: "POST", headers: OPTOK, body: { classId: "7a", opId: H.OPK("or2"), holdSeq: hB.json.seq } })).status, 409,
      "t52: restoring a dead hold is 409");
    for (const [name, body] of [["hold", { cellId: infB, targets: [veb(1)], reason: "spam" }], ["close", { reportId: 1 }]]) {
      const r = await L.req(s.base, "/api/operator/" + (name === "hold" ? "hold" : "close"), { method: "POST", headers: OPTOK, body: { classId: "7a", opId: H.OPK("no" + name), ...body } });
      L.eq(r.status, 404, "t52: there is no operator route that can " + name);
    }
    L.eq((await L.req(s.base, "/api/operator/roles", { method: "POST", body: { classId: "7a", participantId: stewB.id, kind: "grant", opId: H.OPK("rv2") } })).status, 404,
      "t52: the operator surface is closed without the token header");

    const regrant = await L.req(s.base, "/api/operator/roles", {
      method: "POST", headers: OPTOK,
      body: { classId: "7a", participantId: stewB.id, kind: "grant", reason: "drill over", opId: H.OPK("rv3") },
    });
    L.eq(regrant.status, 201, "t52: the operator can grant the role back");
    L.eq((await H.get(s, "/api/moderation/queue", stewB.token)).status, 200, "t52: the steward works again");

    /* the operator does not need to know the class: a hold seq is globally unique */
    const h2 = await H.mod(s, stewB.token, "hold", { opId: H.HOLDK("b4"), reportId: rB2.json.id, mode: "assertion", reason: "bullying" });
    L.eq(h2.status, 201, "t52: the B cell can be withheld again after the re-grant", h2.text);
    const bare = await L.req(s.base, "/api/operator/restore", { method: "POST", headers: OPTOK, body: { opId: H.OPK("or3"), holdSeq: h2.json.seq } });
    L.eq(bare.status, 201, "t52: operator restore works without classId (a hold seq is unique)", bare.text);
    L.eq(H.cellOf(await L.day(s.base, vera.token), infB).entries.some((e) => e.text === "second B line"), true, "t52: and the line is back again");
    L.eq((await H.mod(s, stewB.token, "hold", { opId: H.HOLDK("b5"), cellId: infB, targets: [veb(2)], mode: "assertion", reason: "other" })).status, 409,
      "t52: a hold naming a seq that does not exist is refused");

    /* a revoked steward can be replaced without losing the record */
    L.eq(H.dbOne(s.db, "SELECT COUNT(*) n FROM role_events").n >= 3, true, "t52: every role change is an append-only row");

    /* ---- the log shows every verb, and the ordering is honest ---- */
    const lg = await H.modlog(s, stewA.token);
    L.eq(lg.status, 200, "t52: the steward reads the log");
    const lgB = await H.modlog(s, stewB.token);
    const acts = new Set([...lg.json.items, ...lgB.json.items].map((i) => i.act));
    for (const a of ["hold", "release", "report", "close"]) L.check(acts.has(a), "t52: the log contains " + a, JSON.stringify([...acts]));
  } finally {
    s.kill(); await s.waitExit();
  }
}

function veb(n) { return 900000 + n; }
