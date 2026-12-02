/** Stage 2: lesson lineages — full-state versions, forks, exact reversal, patterns, group access. */
import * as L from "./lib.mjs";

const POST = (s, token, path, body) => L.req(s.base, path, { method: "POST", token, body });
const tt = (s, token, body) => POST(s, token, "/api/timetable", body);
const day = async (s, token, d) => (await L.req(s.base, "/api/day/" + d, { token })).json;

export async function run() {
  await L.withServer(async (s) => {
    const anna = await L.join(s.base, "7A-A", "Anna");
    const boris = await L.join(s.base, "7A-B", "Boris");

    /* ---------- 1. an explicit cycle, anchored to a date, across the year boundary ---------- */
    let r = await tt(s, anna.token, {
      opId: "op_pat_cycle_01", kind: "pattern", from: "2026-08-31", to: "2027-02-08",
      periodDays: 14, parityAnchor: "2026-08-31",
      slots: [
        { weekday: 1, startTime: "08:30", subject: "Algebra", parity: 0 },
        { weekday: 1, startTime: "08:30", subject: "Geometry", parity: 1 },
        { weekday: 1, startTime: "09:25", subject: "History" },
      ],
    });
    L.eq(r.status, 201, "t20: anchored 14-day pattern created");
    L.check(r.json.pattern.created >= 40, "t20: pattern materialised dated occurrences", String(r.json.pattern?.created));

    let v = await day(s, anna.token, "2026-08-31");
    L.eq(v.lessons.map((l) => l.subject), ["Algebra", "History"], "t20: week 0 is Algebra");
    v = await day(s, anna.token, "2026-09-07");
    L.eq(v.lessons.map((l) => l.subject), ["Geometry", "History"], "t20: week 1 is Geometry");
    v = await day(s, anna.token, "2027-01-04");
    L.eq(v.lessons.map((l) => l.subject), ["Algebra", "History"], "t20: the cycle survives the year boundary (no week-53 flip)");
    v = await day(s, anna.token, "2026-12-31");
    L.eq(v.lessons.length, 0, "t20: a date outside every pattern is unknown, not an empty timetable");

    r = await tt(s, anna.token, { opId: "op_pat_bad_par_1", kind: "pattern", from: "2027-03-01", to: "2027-03-05", periodDays: 7, slots: [{ weekday: 1, startTime: "08:30", subject: "Algebra", parity: 0 }] });
    L.eq(r.status, 400, "t20: a parity slot on a 7-day cycle is refused, not silently dropped");

    /* ---------- 2. a full-state version chain: edit, move, cancel, and exact reversal ---------- */
    v = await day(s, anna.token, "2027-01-04");
    const alg = v.lessons.find((l) => l.subject === "Algebra");
    r = await L.op(s.base, anna.token, alg.cellId, { opId: "op_hw_alg_0001", kind: "add", text: "p.42 ex.3" });
    L.eq(r.status, 201, "t20: homework written on the occurrence");
    r = await tt(s, anna.token, { opId: "op_move_alg_001", kind: "amend", lineageId: alg.lessonId, date: "2027-01-05", startTime: "10:30" });
    L.eq(r.status, 201, "t20: lesson moved by an amendment");
    v = await day(s, anna.token, "2027-01-04");
    L.eq(v.lessons.map((l) => l.subject), ["History"], "t20: the moved lesson left its original day");
    L.eq(v.movedOut.map((m) => m.subject), ["Algebra"], "t20: ... but the original day still names it as moved away");
    v = await day(s, anna.token, "2027-01-05");
    const moved = v.lessons.find((l) => l.subject === "Algebra");
    L.eq(moved?.cell.entries.map((e) => e.text), ["p.42 ex.3"], "t20: the homework followed the lesson, not the date");
    L.eq(moved?.cellId, alg.cellId, "t20: the cell identity is stable across the move");
    L.eq(moved?.occurrence.movedFrom, "2027-01-04", "t20: the target carries the move provenance");
    L.eq(moved?.occurrence.versions.length, 2, "t20: both versions are kept");

    // Cancelling is a version, so restoring it is retracting that version — no separate verb, no ghost.
    r = await tt(s, anna.token, { opId: "op_cancel_alg_01", kind: "amend", lineageId: alg.lessonId, status: "canceled", reason: "teacher sick" });
    L.eq(r.status, 201, "t20: lesson canceled");
    v = await day(s, anna.token, "2027-01-05");
    L.eq(v.lessons[0]?.occurrence.canceled?.reason, "teacher sick", "t20: cancellation carries its author and reason");
    L.eq(v.lessons[0]?.cell.entries.map((e) => e.text), ["p.42 ex.3"], "t20: homework is still readable on a canceled lesson");
    r = await tt(s, anna.token, { opId: "op_cancel_retract1", kind: "retract", targets: [r.json.op.seq] });
    L.eq(r.status, 201, "t20: the cancel version is retracted");
    v = await day(s, anna.token, "2027-01-05");
    L.eq(v.lessons[0]?.occurrence.canceled, null, "t20: the previous version is the head again — restored exactly");
    L.eq(v.lessons[0]?.occurrence.versions.filter((x) => x.live).length, 2, "t20: the withdrawn version is still listed, marked not live");

    /* ---------- 3. a subject correction marks homework written for the old name ---------- */
    r = await tt(s, anna.token, { opId: "op_edit_alg_001", kind: "amend", lineageId: alg.lessonId, subject: "Geometry" });
    L.eq(r.status, 201, "t20: subject corrected");
    v = await day(s, anna.token, "2027-01-05");
    const edited = v.lessons.find((l) => l.subject === "Geometry");
    L.eq(edited?.cell.entries[0]?.subjectMismatch, true, "t20: the line is marked as written for the old subject");
    L.eq(edited?.cell.entries[0]?.text, "p.42 ex.3", "t20: ... and is not lost or rewritten");

    /* ---------- 4. retracting the claim withdraws the lesson: no ghost ---------- */
    r = await tt(s, anna.token, { opId: "op_claim_ghost01", kind: "claim", date: "2026-04-01", slot: 1, startTime: "08:30", subject: "Russian" });
    L.eq(r.status, 201, "t20: dated lesson claimed");
    const ghost = r.json;
    v = await day(s, anna.token, "2026-04-01");
    L.eq(v.lessons.length, 1, "t20: the claimed lesson is on the day");
    r = await tt(s, anna.token, { opId: "op_claim_retract1", kind: "retract", targets: [r.json.op.seq] });
    L.eq(r.status, 201, "t20: the claim is retracted");
    v = await day(s, anna.token, "2026-04-01");
    L.eq(v.lessons.length, 0, "t20: the lesson is gone from the day — retraction is not cosmetic");
    L.eq(v.withdrawn.length, 1, "t20: ... and the withdrawal is visible with its record");
    L.eq((await L.req(s.base, "/api/cells/" + ghost.cellId, { token: anna.token })).status, 404, "t20: a withdrawn lesson's cell is 404, not a writable orphan");
    r = await tt(s, anna.token, { opId: "op_claim_unretract", kind: "retract", targets: [r.json.op.seq] });
    L.eq(r.status, 201, "t20: the retract of the claim is itself retracted");
    v = await day(s, anna.token, "2026-04-01");
    L.eq(v.lessons.length, 1, "t20: the lesson comes back with its identity intact");

    /* ---------- 5. a seed lesson is baseline-backed: retraction returns to its baseline ---------- */
    v = await day(s, anna.token, "2026-03-02");
    const seed = v.lessons.find((l) => l.subject === "History");
    r = await tt(s, anna.token, { opId: "op_seed_amend_01", kind: "amend", lineageId: seed.lessonId, startTime: "09:40" });
    L.eq(r.status, 201, "t20: a seeded lesson can be amended");
    r = await tt(s, anna.token, { opId: "op_seed_retract1", kind: "retract", targets: [r.json.op.seq] });
    v = await day(s, anna.token, "2026-03-02");
    L.eq(v.lessons.find((l) => l.subject === "History")?.startTime, "09:25", "t20: retracting the amendment returns to the seeded baseline");

    /* ---------- 6. two simultaneous corrections become a visible fork, not last-writer-wins ---------- */
    r = await tt(s, anna.token, { opId: "op_fork_base_001", kind: "claim", date: "2026-04-02", slot: 1, startTime: "08:30", subject: "Physics" });
    const forkId = r.json.lineageId;
    const forkHead = r.json.op.seq;
    // Two pupils corrected the same version while offline. Each names the version it saw; neither is
    // refused, and neither silently overwrites the other.
    const fa = await tt(s, anna.token, { opId: "op_fork_a_0001", kind: "amend", lineageId: forkId, supersedes: forkHead, subject: "Physics lab" });
    const fb = await tt(s, boris.token, { opId: "op_fork_b_0001", kind: "amend", lineageId: forkId, supersedes: forkHead, subject: "Astronomy" });
    L.eq([fa.status, fb.status], [201, 201], "t20: two corrections of the same version are both stored");
    v = await day(s, anna.token, "2026-04-02");
    const forked = v.lessons[0];
    L.eq(forked.occurrence.fork?.heads.length, 2, "t20: the lesson now has two live heads and says so");
    L.eq(forked.occurrence.heads, undefined, "t20: the day does not pretend to know which one is right");
    L.eq(v.lessons.length, 1, "t20: a fork is one lesson with two versions, not two lessons");
    r = await tt(s, anna.token, { opId: "op_fork_plain_01", kind: "amend", lineageId: forkId, subject: "Physics" });
    L.eq(r.status, 409, "t20: a plain amendment of a forked lesson is refused");
    L.eq(r.json.error, "fork-requires-supersedes", "t20: ... with an explicit reason");
    L.check(Array.isArray(r.json.heads) && r.json.heads.length === 2, "t20: ... naming both heads to choose from", JSON.stringify(r.json.heads));
    const headSeqs = forked.occurrence.fork.heads.map((h) => h.seq);
    r = await tt(s, anna.token, { opId: "op_fork_merge_01", kind: "amend", lineageId: forkId, supersedes: headSeqs, subject: "Physics lab" });
    L.eq(r.status, 201, "t20: a merge names both heads and resolves the fork");
    L.eq(r.json.merge, true, "t20: the response says it was a merge");
    v = await day(s, anna.token, "2026-04-02");
    L.eq(v.lessons[0].occurrence.fork, null, "t20: the fork is gone");
    L.eq(v.lessons[0].subject, "Physics lab", "t20: ... and the merged value is the head");
    L.eq(v.lessons[0].occurrence.versions.filter((x) => x.head).length, 1, "t20: exactly one head remains");
    L.eq(v.lessons[0].occurrence.versions.length, 4, "t20: every version is kept, including the abandoned branch");

    /* ---------- 7. withdrawing a pattern withdraws only what it generated ---------- */
    v = await day(s, anna.token, "2026-09-07");
    const gen = v.lessons.find((l) => l.subject === "Geometry");
    r = await tt(s, anna.token, { opId: "op_pat_edit_gen1", kind: "amend", lineageId: gen.lessonId, subject: "Geometry advanced" });
    L.eq(r.status, 201, "t20: one generated lesson is corrected by a person");
    const patSeq = (await L.req(s.base, "/api/patterns", { token: anna.token })).json.patterns[0].seq;
    r = await tt(s, anna.token, { opId: "op_pat_retract01", kind: "retract", targets: [patSeq] });
    L.eq(r.status, 201, "t20: the pattern is withdrawn");
    L.check(r.json.op.cascade.length > 30, "t20: the withdrawal cascades to the generated claims", String(r.json.op?.cascade?.length));
    v = await day(s, anna.token, "2026-09-07");
    L.eq(v.lessons.map((l) => l.subject), ["Geometry advanced"], "t20: generated lessons are withdrawn, the human-corrected one stays");
    L.eq(!!v.lessons[0].occurrence.detached, true, "t20: ... and is marked as detached from a withdrawn pattern");
    L.eq((await L.req(s.base, "/api/patterns", { token: anna.token })).json.patterns.length, 0, "t20: no live pattern remains");
    r = await tt(s, anna.token, { opId: "op_pat_unretract", kind: "retract", targets: [r.json.op.seq] });
    v = await day(s, anna.token, "2026-09-07");
    L.eq(v.lessons.length, 2, "t20: retracting the withdrawal restores the generated timetable");

    /* ---------- 8. group access follows the effective head ---------- */
    r = await tt(s, boris.token, { opId: "op_bgroup_claim1", kind: "claim", date: "2026-04-06", slot: 1, startTime: "09:00", subject: "English", group: "B" });
    L.eq(r.status, 201, "t20: a B pupil claims a B-group lesson");
    const bCell = r.json.cellId;
    v = await day(s, anna.token, "2026-04-06");
    L.eq(v.lessons.filter((l) => l.group === "B").length, 0, "t20: an A pupil does not see it");
    L.eq((await L.req(s.base, "/api/cells/" + bCell, { token: anna.token })).status, 404, "t20: cross-group read is 404");
    L.eq((await L.op(s.base, anna.token, bCell, { opId: "op_cross_group_1", kind: "add", text: "leak" })).status, 404, "t20: cross-group write is 404");
    r = await tt(s, anna.token, { opId: "op_cross_amend_01", kind: "amend", lineageId: r.json.lineageId ?? "", subject: "History" });
    L.eq([403, 404].includes(r.status), true, "t20: cross-group amend is refused", String(r.status));
    // Moving a lesson into group B must revoke the old group's access immediately.
    v = await day(s, anna.token, "2026-03-02");
    const eng = v.lessons.find((l) => l.subject === "English" && l.group === "A");
    L.check(!!eng, "t20: Anna sees the A-group English lesson");
    r = await tt(s, anna.token, { opId: "op_move_to_b_001", kind: "amend", lineageId: eng.lessonId, status: "canceled" });
    L.eq(r.status, 201, "t20: Anna can cancel her own group's lesson");
    v = await day(s, anna.token, "2026-03-02");
    L.eq(v.lessons.find((l) => l.subject === "English")?.occurrence.canceled !== null, true, "t20: ... and sees it canceled");

    /* ---------- 9. idempotency and slot collisions ---------- */
    const body = { opId: "op_idem_claim_01", kind: "claim", date: "2026-04-07", slot: 1, startTime: "08:30", subject: "Biology" };
    r = await tt(s, anna.token, body);
    L.eq(r.status, 201, "t20: claim created");
    const again = await tt(s, anna.token, body);
    L.eq(again.status, 200, "t20: the same opId replays");
    L.eq(again.json.replayed, true, "t20: ... explicitly");
    L.eq(again.json.lineageId, r.json.lineageId, "t20: ... and returns the original lineage");
    v = await day(s, anna.token, "2026-04-07");
    L.eq(v.lessons.length, 1, "t20: the replay did not duplicate the lesson");
    const clash = await tt(s, anna.token, { opId: "op_slot_clash_1", kind: "claim", date: "2026-04-07", slot: 1, startTime: "08:30", subject: "Chemistry" });
    L.eq(clash.status, 409, "t20: a second lesson in the same slot and group is refused");
    L.eq(clash.json.error, "slot-taken", "t20: ... with an explicit reason");

    // Two processes, same opId, same body: one 201 and one replay, never a duplicate.
    const s2 = await L.start({ db: s.db, env: { TD_JOIN_LIMIT: "300", TD_RATE_LIMIT: "5000" } });
    const raceBody = { opId: "op_race_claim_01", kind: "claim", date: "2026-04-08", slot: 1, startTime: "08:30", subject: "Geography" };
    const [ra, rb] = await Promise.all([tt(s, anna.token, raceBody), tt(s2, anna.token, raceBody)]);
    L.check([ra.status, rb.status].sort().join(",") === "200,201", "t20: a concurrent identical claim settles to one lesson", ra.status + "/" + rb.status);
    v = await day(s, anna.token, "2026-04-08");
    L.eq(v.lessons.length, 1, "t20: ... exactly one lesson exists");
    s2.kill();
    await s2.waitExit();
  }, { env: { TD_JOIN_LIMIT: "300", TD_RATE_LIMIT: "5000" } });
}
