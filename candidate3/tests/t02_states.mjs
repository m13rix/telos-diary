import * as L from "./lib.mjs";

export async function run() {
  await L.withServer(async (s) => {
    const anna = await L.join(s.base, "7A-A", "Anna");
    const boris = await L.join(s.base, "7A-A", "Boris");
    const cell = L.lessonOf(await L.day(s.base, anna.token), "Algebra", "").cellId;

    let c = (await L.req(s.base, "/api/cells/" + cell, { token: anna.token })).json.cell;
    L.eq(c.state, "unclaimed", "t02: a fresh cell is unclaimed, not none and not unknown");
    L.eq([c.entries.length, c.absent.length, c.removed.length], [0, 0, 0], "t02: an unclaimed cell has no entries, no absence claims, no removed lines");

    const unknown = await L.op(s.base, anna.token, cell, { opId: L.key("u1"), kind: "unknown" });
    L.eq(unknown.json.cell.state, "unknown", "t02: 'unknown' is its own state");
    L.eq(unknown.json.cell.absent[0].author, "Anna", "t02: 'unknown' carries who checked");
    L.check(unknown.json.cell.absent[0].at > 0, "t02: 'unknown' carries when");

    const undone = await L.op(s.base, anna.token, cell, { opId: L.key("u2"), kind: "retract", targetSeq: unknown.json.op.seq });
    L.eq(undone.json.cell.state, "unclaimed", "t02: undoing the only claim returns unclaimed, NOT unknown");
    L.eq(undone.json.cell.absent.length, 0, "t02: no absence claim survives the undo");

    const none = await L.op(s.base, boris.token, cell, { opId: L.key("n1"), kind: "none" });
    L.eq(none.json.cell.state, "none", "t02: 'none' is its own state");
    const both = await L.op(s.base, anna.token, cell, { opId: L.key("u3"), kind: "unknown" });
    L.eq(both.json.cell.state, "disputed", "t02: none + unknown is a dispute, not a silent pick");

    const text = await L.op(s.base, anna.token, cell, { opId: L.key("t1"), kind: "add", text: "  p.42   ex.3  " });
    L.eq(text.json.cell.state, "text", "t02: a live line makes the cell 'text'");
    L.eq(text.json.cell.entries[0].text, "p.42 ex.3", "t02: whitespace is normalised once, on the way in");
    L.eq(text.json.cell.absent.length, 2, "t02: absence claims are kept as dissent, not erased");
    L.check(text.json.cell.entries[0].authors[0].name === "Anna", "t02: every line carries its author");

    const same = await L.op(s.base, boris.token, cell, { opId: L.key("t2"), kind: "add", text: "p.42 ex.3" });
    L.eq(same.json.cell.entries.length, 1, "t02: the same line from two people is ONE entry");
    L.eq(same.json.cell.entries[0].authors.length, 2, "t02: ... with two authors");
    L.eq(same.json.cell.entries[0].assertions, 2, "t02: ... and two assertions");

    // A contradiction is a relation the author declares, so "you are wrong" is not shown as "and also".
    const other = L.lessonOf(await L.day(s.base, anna.token), "Russian", "").cellId;
    await L.op(s.base, anna.token, other, { opId: L.key("c1"), kind: "add", text: "p.42 ex.3" });
    const ct = await L.op(s.base, boris.token, other, { opId: L.key("c2"), kind: "add", text: "p.43 ex.1", contradicts: "p.42 ex.3" });
    L.eq(ct.status, 201, "t02: a correction that names the line it disputes is accepted");
    L.eq(ct.json.cell.state, "text", "t02: a contradiction does not become a dispute state: both lines stay the answer");
    L.eq(ct.json.cell.entries.length, 2, "t02: ... both lines are displayed");
    const contradicted = ct.json.cell.entries.find((e) => e.text === "p.42 ex.3");
    L.eq(contradicted.disputedBy.length, 1, "t02: the contradicted line carries who says it is wrong");
    L.eq(contradicted.disputedBy[0].author, "Boris", "t02: ... by name");
    L.eq(contradicted.disputedBy[0].text, "p.43 ex.1", "t02: ... and what they say instead");
    L.eq(ct.json.cell.entries.find((e) => e.text === "p.43 ex.1").contradicts, "p.42 ex.3", "t02: the correction names its target");
    L.eq((await L.op(s.base, boris.token, other, { opId: L.key("c3"), kind: "add", text: "x", contradicts: "not on the board" })).status, 400, "t02: contradicting a line that is not live is refused");
    L.eq((await L.op(s.base, boris.token, other, { opId: L.key("c4"), kind: "add", text: "p.43 ex.1", contradicts: "p.43 ex.1" })).status, 400, "t02: a line cannot contradict itself");

    L.eq((await L.op(s.base, anna.token, cell, { opId: L.key("t3"), kind: "add", text: "   " })).status, 400, "t02: blank text is refused");
    L.eq((await L.op(s.base, anna.token, cell, { opId: L.key("t4"), kind: "add", text: "x".repeat(401) })).status, 400, "t02: text over 400 chars is refused");
    L.eq((await L.op(s.base, anna.token, cell, { opId: L.key("t5"), kind: "add", text: "y".repeat(400) })).status, 201, "t02: exactly 400 chars is accepted");
  });
}
