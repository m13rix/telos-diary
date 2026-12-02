/** Stage 2: official data as scoped witnesses — derived absence, re-resolution, dual clocks. */
import * as L from "./lib.mjs";

const POST = (s, token, path, body) => L.req(s.base, path, { method: "POST", token, body });
const tt = (s, token, body) => POST(s, token, "/api/timetable", body);
const day = async (s, token, d) => (await L.req(s.base, "/api/day/" + d, { token })).json;
const WIT = (s, token, body) => POST(s, token, "/api/witnesses", { source: "synth", ...body });
const at = (h) => "2026-05-01T" + String(h).padStart(2, "0") + ":00:00Z";

export async function run() {
  await L.withServer(async (s) => {
    const anna = await L.join(s.base, "7A-A", "Anna");
    const boris = await L.join(s.base, "7A-B", "Boris");

    /* ---------- W1: a whole-class official row is the observer's own track, not the whole class ---------- */
    let r = await WIT(s, anna.token, {
      witnessId: "w-split-1", observedAt: at(10), status: "complete", dates: ["2026-03-02"],
      items: [{ itemKey: "i1", date: "2026-03-02", slot: 3, startTime: "10:30", subject: "Informatics", group: "", homework: "algo p.7" }],
    });
    L.eq(r.status, 201, "t21: a complete snapshot is accepted");
    L.eq(r.json.receipt.counts.named, 1, "t21: the whole-class row is placed on the observer's own track");
    L.eq([r.json.receipt.counts.ambiguous, r.json.receipt.counts.unmatched], [0, 0], "t21: ... unambiguously");

    let v = await day(s, anna.token, "2026-03-02");
    let inf = v.lessons.find((l) => l.subject === "Informatics");
    L.eq(inf?.cell.official.state, "text", "t21: Anna's Informatics lesson carries the official homework");
    L.eq(inf?.cell.official.homework.text, "algo p.7", "t21: ... with the text");
    L.check(String(inf?.cell.official.basis).includes("track"), "t21: ... and the basis says a whole-class row was expanded to her track", String(inf?.cell.official.basis));
    L.eq(v.lessons.find((l) => l.subject === "Algebra")?.cell.official.state, "unlisted", "t21: a lesson the complete snapshot did not list is 'unlisted', not 'absent'");
    L.eq(v.coverage.unlisted, 4, "t21: four of Anna's five lessons were not listed");
    L.eq(v.lessons.filter((l) => l.cell.official.state === "text").length, 1, "t21: exactly one lesson got the row");

    let bv = await day(s, boris.token, "2026-03-02");
    L.eq(bv.lessons.find((l) => l.subject === "Informatics")?.cell.official.state, "uncovered", "t21: Boris's B-group lesson is NOT marked absent by Anna's snapshot");
    L.eq(bv.lessons.find((l) => l.subject === "Informatics")?.cell.official.note !== undefined, true, "t21: ... it says the official diary has not been read for it");
    L.eq(bv.coverage.unlisted, 3, "t21: only the shared whole-class lessons carry that reading; the B-group lesson does not");

    /* ---------- W2: absence is derived, so a lesson added later is covered retroactively ---------- */
    r = await WIT(s, anna.token, { witnessId: "w-empty-0303", observedAt: at(11), status: "complete", dates: ["2026-03-03"], items: [] });
    L.eq(r.status, 201, "t21: an empty complete snapshot is recorded");
    v = await day(s, anna.token, "2026-03-03");
    L.eq(v.lessons.every((l) => l.cell.official.state === "unlisted"), true, "t21: every lesson on that date is unlisted");
    const beforeCount = v.lessons.length;
    r = await tt(s, anna.token, { opId: "op_late_lesson_1", kind: "claim", date: "2026-03-03", slot: 6, startTime: "13:10", subject: "Geometry" });
    L.eq(r.status, 201, "t21: the class adds a lesson after the snapshot");
    v = await day(s, anna.token, "2026-03-03");
    const late = v.lessons.find((l) => l.subject === "Geometry");
    L.eq(v.lessons.length, beforeCount + 1, "t21: the new lesson is on the day");
    L.eq(late?.cell.official.state, "unlisted", "t21: ... and the earlier complete snapshot already covers it (no re-import needed)");
    L.eq(late?.cell.headline.kind, "unlisted", "t21: ... which is what a reader sees");

    /* ---------- W3: a partial or failed snapshot asserts nothing by omission ---------- */
    r = await WIT(s, anna.token, { witnessId: "w-partial-0304", observedAt: at(12), status: "partial", dates: ["2026-03-04"], items: [] });
    L.eq(r.status, 201, "t21: partial snapshot recorded");
    v = await day(s, anna.token, "2026-03-04");
    L.eq(v.lessons.every((l) => l.cell.official.state === "uncovered"), true, "t21: a partial snapshot never turns an omission into absence");
    r = await WIT(s, anna.token, {
      witnessId: "w-failed-0304", observedAt: at(13), status: "failed", dates: ["2026-03-04"],
      items: [{ itemKey: "x", date: "2026-03-04", slot: 1, startTime: "08:30", subject: "Algebra", homework: "must not appear" }],
    });
    L.eq(r.status, 201, "t21: failed snapshot recorded");
    L.eq(r.json.receipt.counts.stored, 0, "t21: ... with no stored assertions");
    v = await day(s, anna.token, "2026-03-04");
    L.eq(v.lessons.some((l) => l.cell.official.homework?.text === "must not appear"), false, "t21: ... and it changed nothing");

    /* ---------- W4: a wrong snapshot can be withdrawn, and its absence evidence goes with it ---------- */
    const witSeq = r.json.witnessSeq;
    L.check(typeof witSeq === "number", "t21: the snapshot has an addressable id");
    v = await day(s, anna.token, "2026-03-03");
    const emptyWit = (await L.req(s.base, "/api/witnesses", { token: anna.token })).json.witnesses.find((w) => w.witnessId === "w-empty-0303");
    r = await tt(s, anna.token, { opId: "op_wit_retract1", kind: "retract", targets: [emptyWit.witnessSeq] });
    L.eq(r.status, 201, "t21: a recorded snapshot can be withdrawn");
    v = await day(s, anna.token, "2026-03-03");
    L.eq(v.lessons.every((l) => l.cell.official.state === "uncovered"), true, "t21: its absences vanish at once — no stored absence rows to clean up");
    r = await tt(s, anna.token, { opId: "op_wit_unretract", kind: "retract", targets: [r.json.op.seq] });
    v = await day(s, anna.token, "2026-03-03");
    L.eq(v.lessons.every((l) => l.cell.official.state === "unlisted"), true, "t21: restoring the snapshot restores its reading");

    /* ---------- W5: ambiguity is reviewable; an anchor resolves it; cross-group anchoring is refused ---------- */
    await tt(s, anna.token, { opId: "op_amb_alg_0001", kind: "claim", date: "2026-04-10", slot: 1, startTime: "08:30", subject: "Algebra" });
    await tt(s, anna.token, { opId: "op_amb_alg_0002", kind: "claim", date: "2026-04-10", slot: 2, startTime: "08:30", subject: "Algebra" });
    r = await WIT(s, anna.token, {
      witnessId: "w-amb-1", observedAt: at(14), status: "partial", dates: ["2026-04-10"],
      items: [{ itemKey: "a1", date: "2026-04-10", subject: "Algebra", startTime: "08:30", homework: "ambiguous hw" }],
    });
    L.eq(r.status, 201, "t21: an ambiguous item is accepted as an observation");
    L.eq(r.json.receipt.counts.ambiguous, 1, "t21: it is recorded as ambiguous, not guessed");
    let review = (await L.req(s.base, "/api/review", { token: anna.token })).json.items;
    const amb = review.find((x) => x.itemKey === "a1");
    L.check(!!amb, "t21: the ambiguity is reviewable");
    L.eq(amb?.candidates.length, 2, "t21: both candidates are named");
    v = await day(s, anna.token, "2026-04-10");
    L.eq(v.lessons.every((l) => l.cell.official.state !== "text"), true, "t21: neither lesson received the ambiguous homework");
    L.eq(v.officialOnly.ambiguous.length, 1, "t21: the day says there is an unplaced official entry");
    r = await POST(s, anna.token, "/api/review/anchor", { opId: "op_anchor_a1_001", witnessSeq: amb.witnessSeq, itemKey: "a1", lineageId: amb.candidates[0].lineageId });
    L.eq(r.status, 201, "t21: a human resolves the ambiguity with an anchor");
    v = await day(s, anna.token, "2026-04-10");
    L.eq(v.lessons.find((l) => l.slot === amb.candidates[0].slot)?.cell.official.homework.text, "ambiguous hw", "t21: the chosen lesson gets the observation");
    L.eq(v.lessons.filter((l) => l.cell.official.homework?.text === "ambiguous hw").length, 1, "t21: the other lesson stays untouched");
    L.eq((await L.req(s.base, "/api/review", { token: anna.token })).json.items.filter((x) => x.itemKey === "a1").length, 0, "t21: the review queue is empty for that item");
    L.eq(v.lessons.find((l) => l.slot === amb.candidates[0].slot)?.cell.official.basis, "anchor", "t21: ... with 'anchor' as the basis");

    // A B-group item is invisible to an A pupil, and only the B pupil can anchor it.
    const bClaim = await tt(s, boris.token, { opId: "op_b_eng_1001", kind: "claim", date: "2026-04-10", slot: 3, startTime: "10:30", subject: "English", group: "B" });
    L.eq(bClaim.status, 201, "t21: a B pupil claims a B-group lesson");
    r = await WIT(s, boris.token, {
      witnessId: "w-bgrp-1", observedAt: at(15), status: "partial", dates: ["2026-04-10"],
      items: [{ itemKey: "b1", date: "2026-04-10", subject: "English", group: "B", homework: "B hw" }],
    });
    L.eq(r.json.receipt.counts.named, 1, "t21: the B item is placed for the B pupil");
    const bReview = (await L.req(s.base, "/api/review", { token: boris.token })).json.items;
    const aReview = (await L.req(s.base, "/api/review", { token: anna.token })).json.items;
    L.eq(aReview.filter((x) => x.itemKey === "b1").length, 0, "t21: an A pupil cannot see the B pupil's review item");
    L.eq(bReview.length, 0, "t21: the B item resolved by itself, so nothing is pending");
    const cross = await POST(s, anna.token, "/api/review/anchor", { opId: "op_anchor_cross1", witnessSeq: r.json.witnessSeq, itemKey: "b1", lineageId: bClaim.json.lineageId });
    L.eq([403, 404].includes(cross.status), true, "t21: an A pupil cannot bind the B item to a lesson", String(cross.status));

    /* ---------- W6: an unplaced item re-resolves when the board changes (no frozen match) ---------- */
    r = await WIT(s, anna.token, {
      witnessId: "w-unplaced-1", observedAt: at(16), status: "partial", dates: ["2026-04-13"],
      items: [{ itemKey: "u1", date: "2026-04-13", slot: 3, startTime: "10:30", subject: "Biology", homework: "read ch.4" }],
    });
    L.eq(r.json.receipt.counts.unmatched, 1, "t21: with no lesson on the board the item is unmatched");
    v = await day(s, anna.token, "2026-04-13");
    L.eq(v.officialOnly.unmatched.length, 1, "t21: the day shows the official entry the board lacks");
    L.eq(v.lessons.length, 0, "t21: nothing was invented on the board");
    r = await tt(s, anna.token, { opId: "op_bio_claim_01", kind: "claim", date: "2026-04-13", slot: 3, startTime: "10:30", subject: "Biology" });
    L.eq(r.status, 201, "t21: the class adds the lesson the official diary listed");
    v = await day(s, anna.token, "2026-04-13");
    L.eq(v.lessons[0]?.cell.official.state, "text", "t21: the old observation now resolves without re-importing");
    L.eq(v.lessons[0]?.cell.official.homework.text, "read ch.4", "t21: ... with its homework");
    L.eq(v.lessons[0]?.cell.headline.source, "official", "t21: ... and becomes the headline");
    L.eq((await L.req(s.base, "/api/review", { token: anna.token })).json.items.filter((x) => x.itemKey === "u1").length, 0, "t21: it left the review queue by itself");

    /* ---------- W6b: one reading is one assignment (elimination, duplicates, no false absence) ---------- */
    await tt(s, anna.token, { opId: "op_elim_s1_0001", kind: "claim", date: "2026-04-22", slot: 1, startTime: "08:30", subject: "Algebra" });
    await tt(s, anna.token, { opId: "op_elim_s6_0001", kind: "claim", date: "2026-04-22", slot: 6, startTime: "13:10", subject: "Algebra" });
    r = await WIT(s, anna.token, {
      witnessId: "w-elim-1", observedAt: at(18), status: "complete", dates: ["2026-04-22"],
      items: [
        { itemKey: "e1", date: "2026-04-22", slot: 1, startTime: "08:30", subject: "Algebra", homework: "p.1" },
        { itemKey: "e2", date: "2026-04-22", startTime: "13:10", subject: "Algebra", homework: "p.6" },
      ],
    });
    L.eq([r.json.receipt.counts.named, r.json.receipt.counts.ambiguous, r.json.receipt.counts.unmatched], [2, 0, 0], "t21: a slotless row is eliminated onto the only lesson it can be");
    v = await day(s, anna.token, "2026-04-22");
    L.eq(v.lessons.map((l) => l.cell.official.homework.text), ["p.1", "p.6"], "t21: both rows settled, in slot order");
    L.eq(v.coverage.unlisted, 0, "t21: ... and no lesson is called unlisted");
    L.eq(v.lessons.map((l) => l.cell.official.basis), ["slot+fields", "fields"], "t21: the settled basis says which row was forced by elimination");
    L.eq(v.coverage.witnesses[0].counts?.ambiguous ?? 0, 0, "t21: the elimination left nothing to review");

    // Two rows for one lesson keep both texts and never become an absence for another lesson.
    r = await WIT(s, anna.token, {
      witnessId: "w-dup-1", observedAt: at(19), status: "complete", dates: ["2026-04-22"],
      items: [
        { itemKey: "d1", date: "2026-04-22", slot: 1, startTime: "08:30", subject: "Algebra", homework: "p.1" },
        { itemKey: "d2", date: "2026-04-22", slot: 1, startTime: "08:30", subject: "Algebra", homework: "p.1 and p.2" },
        { itemKey: "d3", date: "2026-04-22", startTime: "13:10", subject: "Algebra", homework: "p.6" },
      ],
    });
    L.eq(r.status, 201, "t21: a duplicate reading is accepted");
    v = await day(s, anna.token, "2026-04-22");
    const dup = v.lessons[0]?.cell;
    L.eq(dup.official.contested, true, "t21: two rows for one lesson are kept as one contested reading");
    L.eq(dup.official.texts, ["p.1", "p.1 and p.2"], "t21: ... with both texts, none silently winning");
    L.eq(dup.conflicts.some((k) => k.kind === "two-official-texts"), true, "t21: ... and the disagreement is a conflict");
    L.eq(v.coverage.unlisted, 0, "t21: ... and the duplicate did not make the other lesson absent");

    // A complete reading whose row cannot be placed must not be turned into absence by guessing.
    r = await WIT(s, anna.token, {
      witnessId: "w-cantplace-1", observedAt: at(19), status: "complete", dates: ["2026-04-23"],
      items: [
        { itemKey: "c1", date: "2026-04-23", slot: 1, startTime: "08:30", subject: "Algebra", homework: "p.9" },
        { itemKey: "c2", date: "2026-04-23", slot: 2, startTime: "09:25", subject: "Algebra", homework: "p.10" },
      ],
    });
    await tt(s, anna.token, { opId: "op_cp_alg_0001", kind: "claim", date: "2026-04-23", slot: 1, startTime: "08:30", subject: "Algebra" });
    v = await day(s, anna.token, "2026-04-23");
    L.eq(v.lessons.length, 1, "t21: one of the two rows describes a lesson the board lacks");
    L.eq(v.lessons[0]?.cell.official.homework.text, "p.9", "t21: the row that can only be this lesson settles on it");
    L.eq(v.officialOnly.unmatched.length, 1, "t21: the other row stays visible as an official-only entry");
    L.eq(v.lessons[0]?.cell.official.state, "text", "t21: ... and does not turn the lesson into an absence");

    /* ---------- W6b2: a partial reading still NAMES what its rows force; it only cannot assert absence ---------- */
    await tt(s, anna.token, { opId: "op_pn_1_0001", kind: "claim", date: "2026-04-25", slot: 1, startTime: "10:00", subject: "Algebra" });
    await tt(s, anna.token, { opId: "op_pn_2_0001", kind: "claim", date: "2026-04-25", slot: 6, startTime: "10:00", subject: "Algebra" });
    await tt(s, anna.token, { opId: "op_pn_7_0001", kind: "claim", date: "2026-04-25", slot: 7, startTime: "10:00", subject: "Algebra" });
    const rows = [
      { itemKey: "pn1", date: "2026-04-25", slot: 6, startTime: "10:00", subject: "Algebra", homework: "t2" },
      { itemKey: "pn2", date: "2026-04-25", startTime: "10:00", subject: "Algebra", homework: "tb" },
      { itemKey: "pn3", date: "2026-04-25", startTime: "10:00", subject: "Algebra", homework: "tc" },
    ];
    await WIT(s, anna.token, { witnessId: "w-pn-partial", observedAt: "2026-05-02T01:00:00Z", status: "partial", dates: ["2026-04-25"], items: rows });
    v = await day(s, anna.token, "2026-04-25");
    const pn = v.lessons.map((l) => ({ slot: l.slot, state: l.cell.official.state, text: l.cell.official.homework.text, texts: l.cell.official.texts }));
    L.eq(pn.find((x) => x.slot === 6), { slot: 6, state: "text", text: "t2", texts: ["t2"] }, "t21: a partial reading still names the row its assignment forces");
    L.eq(pn.filter((x) => x.slot === 1 || x.slot === 7).map((x) => x.state), ["uncertain", "uncertain"], "t21: ... and says the other two lessons are listed with an undetermined text");
    L.eq(pn.filter((x) => x.slot === 1 || x.slot === 7).every((x) => JSON.stringify(x.texts) === JSON.stringify(["tb", "tc"])), true, "t21: ... showing both texts, never one as fact");
    L.eq(v.coverage.unlisted, 0, "t21: a partial reading never asserts absence");

    /* ---------- W6c: a schedule-mismatched row must not become a false absence ---------- */
    await tt(s, anna.token, { opId: "op_mm_a_0001", kind: "claim", date: "2026-04-24", slot: 1, startTime: "08:30", subject: "Algebra" });
    await tt(s, anna.token, { opId: "op_mm_a_0002", kind: "claim", date: "2026-04-24", slot: 6, startTime: "13:10", subject: "Algebra" });
    r = await WIT(s, anna.token, {
      witnessId: "w-slotmismatch", observedAt: at(20), status: "complete", dates: ["2026-04-24"],
      items: [{ itemKey: "m1", date: "2026-04-24", slot: 9, startTime: "15:00", subject: "Algebra", homework: "p.99" }],
    });
    L.eq(r.status, 201, "t21: a complete reading naming a slot the class does not have is accepted");
    v = await day(s, anna.token, "2026-04-24");
    L.eq(v.lessons.map((l) => l.cell.official.state), ["possible", "possible"], "t21: the same-subject row stops a false absence (possible, not unlisted)");
    L.eq(v.coverage.unlisted, 0, "t21: ... so nothing is called absent");
    L.eq(v.officialOnly.unmatched.length, 1, "t21: ... while the row itself stays visible for a human");

    /* ---------- W6d: two accounts disagreeing is a conflict, not an arrival-order winner ---------- */
    await tt(s, anna.token, { opId: "op_2acc_0001", kind: "claim", date: "2026-04-27", slot: 1, startTime: "08:30", subject: "History" });
    await WIT(s, anna.token, { witnessId: "w-acc-a", observedAt: at(21), status: "complete", dates: ["2026-04-27"], items: [{ itemKey: "a1", date: "2026-04-27", slot: 1, startTime: "08:30", subject: "History", homework: "read p.5" }] });
    await WIT(s, boris.token, { witnessId: "w-acc-b", observedAt: at(22), status: "complete", dates: ["2026-04-27"], items: [{ itemKey: "b1", date: "2026-04-27", slot: 1, startTime: "08:30", subject: "History", homework: "read p.6" }] });
    v = await day(s, anna.token, "2026-04-27");
    const two = v.lessons[0].cell;
    L.eq(two.official.state, "uncertain", "t21: two accounts reading different homework is 'uncertain', not a silent winner");
    L.eq(two.official.texts, ["read p.5", "read p.6"], "t21: ... with both texts kept (sorted, no silent winner)");
    L.eq(two.official.accounts.length, 2, "t21: ... both accounts named");
    L.eq(two.headline.kind, "uncertain", "t21: the headline does not pick one");
    L.eq(two.conflicts[0]?.kind, "official-vs-official", "t21: ... and it is a conflict of the right kind");
    L.eq(two.assurance.state, "conflicting", "t21: assurance says conflicting");

    /* ---------- W6e: an anchored row follows a move ---------- */
    await tt(s, anna.token, { opId: "op_anchmv_0001", kind: "claim", date: "2026-04-28", slot: 2, startTime: "09:25", subject: "Geography" });
    r = await WIT(s, anna.token, {
      witnessId: "w-anchmv", observedAt: at(23), status: "partial", dates: ["2026-04-28"],
      items: [{ itemKey: "g1", date: "2026-04-28", slot: 7, startTime: "15:00", subject: "Geography", homework: "map work" }],
    });
    L.eq(r.json.receipt.counts.unmatched, 1, "t21: the row cannot be placed yet (wrong slot)");
    const gItem = (await L.req(s.base, "/api/review", { token: anna.token })).json.items.find((x) => x.itemKey === "g1");
    v = await day(s, anna.token, "2026-04-28");
    const geoL = v.lessons.find((l) => l.subject === "Geography");
    r = await POST(s, anna.token, "/api/review/anchor", { opId: "op_anchmv_0002", witnessSeq: gItem.witnessSeq, itemKey: "g1", lineageId: geoL.lessonId });
    L.eq(r.status, 201, "t21: a human binds the row to the lesson");
    r = await tt(s, anna.token, { opId: "op_anchmv_0003", kind: "amend", lineageId: geoL.lessonId, date: "2026-04-29" });
    L.eq(r.status, 201, "t21: the lesson moves to the next day");
    v = await day(s, anna.token, "2026-04-29");
    L.eq(v.lessons[0]?.cell.official.homework.text, "map work", "t21: the anchored reading follows the move");
    L.eq(v.lessons[0]?.cell.official.basis, "anchor", "t21: ... through the anchor");
    L.eq(v.lessons[0]?.cell.official.dateMismatch, true, "t21: ... and says the source read a different date");

    /* ---------- W6f: a source key must NOT re-bind to a different lesson (misattribution guard) ---------- */
    let kc = await tt(s, anna.token, { opId: "op_dangle_c1_01", kind: "claim", date: "2026-04-30", slot: 6, startTime: "13:10", subject: "Coding" });
    await WIT(s, anna.token, { witnessId: "w-dangle-1", observedAt: "2026-05-02T01:00:00Z", status: "partial", dates: ["2026-04-30"], items: [{ itemKey: "d1", sourceKey: "SRC-DANGLE", date: "2026-04-30", slot: 6, startTime: "13:10", subject: "Coding", homework: "pin-me" }] });
    L.eq((await day(s, anna.token, "2026-04-30")).lessons[0]?.cell.official.homework.text, "pin-me", "t21: the source id pins the reading to its lesson");
    L.eq((await tt(s, anna.token, { opId: "op_dangle_r1_01", kind: "retract", targets: [kc.json.op.seq] })).status, 201, "t21: ... which is then withdrawn");
    const fresh = await tt(s, anna.token, { opId: "op_dangle_c2_01", kind: "claim", date: "2026-04-30", slot: 6, startTime: "13:10", subject: "Coding" });
    L.eq(fresh.status, 201, "t21: a fresh lesson takes the same slot");
    const re = await WIT(s, anna.token, { witnessId: "w-dangle-2", observedAt: "2026-05-02T02:00:00Z", status: "partial", dates: ["2026-04-30"], items: [{ itemKey: "d2", sourceKey: "SRC-DANGLE", date: "2026-04-30", slot: 6, startTime: "13:10", subject: "Coding", homework: "after-reclaim" }] });
    L.eq([re.json?.receipt?.counts?.named, re.json?.receipt?.counts?.unmatched], [0, 1], "t21: the dangling source id does NOT transfer to the new lesson (status " + re.status + " " + JSON.stringify(re.json?.error ?? null) + ")");
    v = await day(s, anna.token, "2026-04-30");
    L.eq(v.lessons[0]?.cell.official.state, "uncovered", "t21: the fresh lesson gets no official homework and no absence");
    const dangleReview = (await L.req(s.base, "/api/review", { token: anna.token })).json.items.filter((x) => x.itemKey === "d2");
    L.eq(dangleReview.map((x) => x.basis), ["dangling-source-key"], "t21: ... the row is in review, saying why");

    /* ---------- W6g: a pin may not carry a reading into another track ---------- */
    const wc = await tt(s, anna.token, { opId: "op_pin_wc_0001", kind: "claim", date: "2026-05-01", slot: 1, startTime: "09:00", subject: "English" });
    await WIT(s, anna.token, { witnessId: "w-pin-1", observedAt: "2026-05-02T03:00:00Z", status: "partial", dates: ["2026-05-01"], items: [{ itemKey: "p1", sourceKey: "SRC-PIN", date: "2026-05-01", slot: 1, startTime: "09:00", subject: "English", homework: "A read" }] });
    L.eq((await tt(s, boris.token, { opId: "op_pin_move_01", kind: "amend", lineageId: wc.json.lineageId, group: "B" })).status, 201, "t21: the other track moves the shared lesson into its own group");
    const re2 = await WIT(s, anna.token, { witnessId: "w-pin-2", observedAt: "2026-05-02T04:00:00Z", status: "partial", dates: ["2026-05-01"], items: [{ itemKey: "p2", sourceKey: "SRC-PIN", date: "2026-05-01", slot: 1, startTime: "09:00", subject: "English", homework: "A read again" }] });
    L.eq([re2.json?.receipt?.counts?.named, re2.json?.receipt?.counts?.unmatched], [0, 1], "t21: the pin does not follow the lesson into another track (status " + re2.status + " " + JSON.stringify(re2.json?.error ?? null) + ")");
    const pinReview = (await L.req(s.base, "/api/review", { token: anna.token })).json.items.filter((x) => x.itemKey === "p2");
    L.eq(pinReview.map((x) => x.basis), ["pin-group-mismatch"], "t21: ... it is stranded in review with the reason");
    bv = await day(s, boris.token, "2026-05-01");
    L.eq(bv.lessons.find((l) => l.subject === "English")?.cell.official.state, "uncovered", "t21: the other track gets no homework and no absence from an A reading");

    /* ---------- W7: two clocks, both kept; nothing is truncated ---------- */
    await tt(s, anna.token, { opId: "op_clock_claim_1", kind: "claim", date: "2026-04-14", slot: 1, startTime: "08:30", subject: "Algebra" });
    for (let i = 1; i <= 6; i++) {
      r = await WIT(s, anna.token, { witnessId: "w-clock-" + i, observedAt: at(10 + i), status: "partial", dates: ["2026-04-14"], items: [{ itemKey: "c" + i, date: "2026-04-14", slot: 1, startTime: "08:30", subject: "Algebra", homework: "hw v" + i }] });
      L.eq(r.status, 201, "t21: clock snapshot " + i + " recorded");
    }
    r = await WIT(s, anna.token, { witnessId: "w-clock-late", observedAt: at(13), status: "partial", dates: ["2026-04-14"], items: [{ itemKey: "cl", date: "2026-04-14", slot: 1, startTime: "08:30", subject: "Algebra", homework: "an older-dated batch that arrived last" }] });
    L.eq(r.status, 201, "t21: a batch with an older observation time arriving last is still recorded");
    v = await day(s, anna.token, "2026-04-14");
    let off = v.lessons[0].cell.official;
    L.eq(off.homework.text, "hw v6", "t21: the newest observation time is the headline");
    L.eq(off.history.length, 7, "t21: every reading is kept — no truncation");
    L.check(off.history.some((h) => h.witnessId === "w-clock-late"), "t21: ... including the late arrival");
    L.check(!!off.orderDivergence, "t21: the disagreement between arrival order and observation order is flagged");
    L.eq(off.orderDivergence?.latestReceived?.witnessId, "w-clock-late", "t21: ... naming the later-received reading");
    L.eq(v.coverage.orderDivergence, false, "t21: the day-level flag only speaks about complete readings");

    /* ---------- W8: a source-native id keeps identity across a move ---------- */
    await tt(s, anna.token, { opId: "op_skkey_claim1", kind: "claim", date: "2026-04-15", slot: 1, startTime: "08:30", subject: "Physics" });
    r = await WIT(s, anna.token, {
      witnessId: "w-skkey-1", observedAt: at(20), status: "partial", dates: ["2026-04-15"],
      items: [{ itemKey: "s1", sourceKey: "src-lesson-9", date: "2026-04-15", slot: 1, startTime: "08:30", subject: "Physics", homework: "lab report" }],
    });
    L.eq(r.json.receipt.counts.keymaps, 1, "t21: a source-native id is minted as a retractable statement");
    v = await day(s, anna.token, "2026-04-15");
    const phys = v.lessons[0];
    L.eq(phys.cell.official.homework.text, "lab report", "t21: the first reading places the homework");
    r = await tt(s, anna.token, { opId: "op_skkey_move_1", kind: "amend", lineageId: phys.lessonId, date: "2026-04-16" });
    L.eq(r.status, 201, "t21: the class moves the lesson to the next day");
    v = await day(s, anna.token, "2026-04-16");
    L.eq(v.lessons[0]?.cell.official.state, "text", "t21: the official homework follows the lesson to its new date");
    L.eq(v.lessons[0]?.cell.official.basis, "source-key", "t21: ... through the source-native id");
    L.eq(v.lessons[0]?.cell.official.dateMismatch, true, "t21: ... and the source date stays visible");
    v = await day(s, anna.token, "2026-04-15");
    L.eq(v.movedOut.length, 1, "t21: the original date still points at the move");

    /* ---------- W9: adopt an official-only lesson ---------- */
    r = await WIT(s, anna.token, {
      witnessId: "w-adopt-1", observedAt: at(21), status: "partial", dates: ["2026-04-17"],
      items: [{ itemKey: "ad1", date: "2026-04-17", slot: 2, startTime: "09:25", subject: "Chemistry", homework: "bonds p.3" }],
    });
    L.eq(r.json.receipt.counts.unmatched, 1, "t21: the official-only lesson is unmatched");
    r = await POST(s, anna.token, "/api/review/adopt", { opId: "op_adopt_0001", witnessSeq: r.json.witnessSeq, itemKey: "ad1" });
    L.eq(r.status, 201, "t21: the reader adopts it");
    L.check(!!r.json.lineageId, "t21: ... creating a real occurrence");
    v = await day(s, anna.token, "2026-04-17");
    L.eq(v.lessons.map((l) => l.subject), ["Chemistry"], "t21: the lesson is on the board");
    L.eq(v.lessons[0].cell.headline.source, "official", "t21: with the official homework as the headline");
    L.eq(v.lessons[0].cell.official.basis, "adopted", "t21: ... bound by the human adoption, not by luck");

    /* ---------- W10: a declared alias, never a guess ---------- */
    await tt(s, anna.token, { opId: "op_alias_a_001", kind: "claim", date: "2026-04-20", slot: 1, startTime: "08:30", subject: "Informatics", group: "A" });
    await tt(s, boris.token, { opId: "op_alias_b_001", kind: "claim", date: "2026-04-20", slot: 2, startTime: "09:25", subject: "Informatics", group: "B" });
    r = await WIT(s, anna.token, {
      witnessId: "w-alias-1", observedAt: at(22), status: "partial", dates: ["2026-04-20"],
      items: [{ itemKey: "g1", date: "2026-04-20", subject: "Informatics", group: "1", homework: "loops" }],
    });
    L.eq(r.json.receipt.counts.unmatched, 1, "t21: an unknown source group name is not guessed");
    r = await tt(s, anna.token, { opId: "op_alias_map_01", kind: "mapping", source: "synth", subject: false, raw: "1", to: "A" });
    L.eq(r.status, 201, "t21: an alias is declared explicitly");
    v = await day(s, anna.token, "2026-04-20");
    let loops = v.lessons.filter((l) => l.cell.official.homework?.text === "loops");
    L.eq(loops.length, 1, "t21: the item now resolves through the declared alias");
    L.eq(loops[0].group, "A", "t21: ... to the group the alias names");
    const again = await tt(s, anna.token, { opId: "op_alias_map_02", kind: "mapping", source: "synth", subject: false, raw: "1", to: "B" });
    L.eq(again.status, 409, "t21: a conflicting alias must be withdrawn first, not silently replaced");

    /* ---------- W11: snapshot idempotency ---------- */
    const body = { witnessId: "w-idem-1", observedAt: at(23), status: "complete", dates: ["2026-04-21"], items: [] };
    r = await WIT(s, anna.token, body);
    L.eq(r.status, 201, "t21: snapshot recorded");
    const replay = await WIT(s, anna.token, body);
    L.eq(replay.status, 200, "t21: the identical snapshot replays");
    L.eq(replay.json.replayed, true, "t21: ... explicitly");
    const dupe = await WIT(s, anna.token, { ...body, items: [{ itemKey: "z", date: "2026-04-21", subject: "Algebra", homework: "x" }] });
    L.eq(dupe.status, 409, "t21: the same id with different content is refused");

    /* ---------- W12: it all survives a restart ---------- */
    s.kill();
    await s.waitExit();
    const s2 = await L.start({ db: s.db, env: { TD_JOIN_LIMIT: "300", TD_RATE_LIMIT: "5000" } });
    try {
      const v2 = await day(s2, anna.token, "2026-03-03");
      L.eq(v2.lessons.every((l) => l.cell.official.state === "unlisted"), true, "t21: the derived absence survives SIGKILL");
      const v3 = await day(s2, anna.token, "2026-04-16");
      L.eq(v3.lessons[0]?.cell.official.homework.text, "lab report", "t21: the source-key reading survives SIGKILL");
      L.eq((await L.req(s2.base, "/api/review", { token: anna.token })).status, 200, "t21: the review queue is readable after restart");
    } finally {
      s2.kill();
      await s2.waitExit();
    }
  }, { env: { TD_JOIN_LIMIT: "300", TD_RATE_LIMIT: "5000" } });
}
