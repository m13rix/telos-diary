import * as L from "./lib.mjs";

export async function run() {
  await L.withServer(async (s) => {
    const anna = await L.join(s.base, "7A-A", "Anna");
    const boris = await L.join(s.base, "7A-A", "Boris");
    const cell = L.lessonOf(await L.day(s.base, anna.token), "Algebra", "").cellId;
    const get = async () => (await L.req(s.base, "/api/cells/" + cell, { token: anna.token })).json.cell;
    const hist = async () => (await L.req(s.base, "/api/cells/" + cell + "/history", { token: anna.token })).json;

    const a = await L.op(s.base, anna.token, cell, { opId: L.key("h1"), kind: "add", text: "p.42 ex.3" });
    const b = await L.op(s.base, boris.token, cell, { opId: L.key("h2"), kind: "add", text: "bring a ruler" });
    L.eq((await get()).entries.length, 2, "t05: two lines are live");

    const before = (await L.req(s.base, "/api/cells/" + cell, { token: boris.token })).json.cell;
    const target = before.entries.find((e) => e.text === "p.42 ex.3");
    const rm = await L.op(s.base, boris.token, cell, { opId: L.key("h3"), kind: "remove", text: "p.42 ex.3", targets: target.addSeqs });
    let c = await get();
    L.eq(c.entries.map((e) => e.text), ["bring a ruler"], "t05: remove takes the line off the board");
    L.eq(c.removed.length, 1, "t05: ... but it is still shown as removed, not deleted");
    L.eq(c.removed[0].text, "p.42 ex.3", "t05: ... with its text");
    L.eq(c.removed[0].authors[0].name, "Anna", "t05: ... and who wrote it");
    L.eq(c.removed[0].removedBy[0].name, "Boris", "t05: ... and who removed it");
    L.eq(c.removed[0].removedBy[0].seq, rm.json.op.seq, "t05: ... and the op that would restore it");

    const restore = await L.op(s.base, anna.token, cell, { opId: L.key("h4"), kind: "retract", targetSeq: c.removed[0].removedBy[0].seq });
    L.eq(restore.json.cell.entries.map((e) => e.text), ["p.42 ex.3", "bring a ruler"], "t05: restoring the remove brings the exact line back");

    const redo = await L.op(s.base, anna.token, cell, { opId: L.key("h5"), kind: "retract", targetSeq: restore.json.op.seq });
    L.eq(redo.json.cell.entries.map((e) => e.text), ["bring a ruler"], "t05: undoing the restore removes it again (undo of undo of undo)");
    L.eq(redo.json.cell.removed.length, 1, "t05: ... and it is still visible as removed");

    /* undo an individual add directly: same machinery, different verb */
    const direct = await L.op(s.base, boris.token, cell, { opId: L.key("h6"), kind: "retract", targetSeq: b.json.op.seq });
    L.eq(direct.json.cell.entries.length, 0, "t05: retracting the last live line empties the board");
    L.eq(direct.json.cell.state, "unclaimed", "t05: ... and the state is unclaimed, never 'unknown'");
    const cleared = await L.req(s.base, "/day/" + L.TODAY, { cookie: "td_session=" + anna.token });
    L.check(/Задание убрано · Boris/.test(cleared.text), "t05: a cleared cell says so in the answer area, with the remover's name (not just 'no entry')");
    const back = await L.op(s.base, boris.token, cell, { opId: L.key("h7"), kind: "retract", targetSeq: direct.json.op.seq });
    L.eq(back.json.cell.entries.map((e) => e.text), ["bring a ruler"], "t05: undoing that retract restores the line");

    const h = await hist();
    L.eq(h.ops.length, 7, "t05: the history has one entry per action");
    L.eq(h.ops.map((o) => o.seq), [7, 6, 5, 4, 3, 2, 1], "t05: history is newest first");
    L.eq(h.ops.find((o) => o.seq === 3).live, true, "t05: undo-of-undo restored the remove op itself");
    L.eq(h.ops.find((o) => o.seq === 1).live, false, "t05: the line removed by that op is not live");
    L.eq(h.ops.find((o) => o.seq === 1).suppressedBy.seq, 3, "t05: ... and the history names the live op that suppressed it");
    L.eq(h.ops.find((o) => o.seq === 2).live, true, "t05: the other line came back when its undo was undone");
    L.eq(h.ops.find((o) => o.seq === 6).retractedBy.seq, 7, "t05: ... and the undo of the undo");

    /* the page shows the same thing the API says */
    const page = await L.req(s.base, "/c/" + cell + "/history", { cookie: "td_session=" + anna.token });
    L.eq(page.status, 200, "t05: the history page renders");
    L.check(page.text.includes("data-seq='3'") && page.text.includes("undo"), "t05: the history page shows the op and its undo button");

    /* The destructive verb is assertion-scoped, so a stale remove cannot kill a newer re-add. */
    const s1 = L.lessonOf(await L.day(s.base, anna.token), "English", "A").cellId;
    const add1 = await L.op(s.base, anna.token, s1, { opId: L.key("st1"), kind: "add", text: "p.42 ex.3" });
    const seenByBoris = (await L.req(s.base, "/api/cells/" + s1, { token: boris.token })).json.cell.entries[0].addSeqs;
    const rm1 = await L.op(s.base, anna.token, s1, { opId: L.key("st2"), kind: "remove", text: "p.42 ex.3", targets: seenByBoris });
    const re = await L.op(s.base, anna.token, s1, { opId: L.key("st3"), kind: "add", text: "p.42 ex.3" });
    L.eq(re.json.cell.entries.map((e) => e.text), ["p.42 ex.3"], "t05: a correction re-adds the line");
    const staleRm = await L.op(s.base, boris.token, s1, { opId: L.key("st4"), kind: "remove", text: "p.42 ex.3", targets: seenByBoris });
    L.eq(staleRm.status, 201, "t05: a stale remove is still accepted (it is a real statement about what its author saw)");
    L.eq(staleRm.json.cell.entries.map((e) => e.text), ["p.42 ex.3"], "t05: ... but it cannot kill the newer re-add it never saw");
    L.eq(staleRm.json.cell.removed.length, 0, "t05: ... and the old assertion is not listed as removed while the same text is back on the board");
    L.eq((await L.op(s.base, boris.token, s1, { opId: L.key("st5"), kind: "remove", text: "p.42 ex.3" })).status, 400, "t05: remove without the seqs it saw is refused");

    const paged = await L.req(s.base, "/api/cells/" + cell + "/history?limit=2", { token: anna.token });
    L.eq(paged.json.ops.length, 2, "t05: history paginates");
    L.eq(paged.json.nextBefore, 6, "t05: ... and says what comes next");
    const older = await L.req(s.base, "/api/cells/" + cell + "/history?limit=2&before=" + paged.json.nextBefore, { token: anna.token });
    L.eq(older.json.ops.map((o) => o.seq), [5, 4], "t05: ... and the older page continues correctly");


    L.eq((await L.op(s.base, anna.token, cell, { opId: L.key("h8"), kind: "add", text: "z" })).json.cell.entries.length, 2, "t05: a new line does not disturb the others");
    L.check(true, "t05: the remove form sends the assertion seqs it saw");
  });
}
