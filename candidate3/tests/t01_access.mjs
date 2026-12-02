import * as L from "./lib.mjs";

export async function run() {
  await L.withServer(async (s) => {
    const anna = await L.join(s.base, "7A-A", "Anna");
    const boris = await L.join(s.base, "7A-B", "Boris");
    const vera = await L.join(s.base, "7B-A", "Vera");

    const viewA = await L.day(s.base, anna.token);
    L.eq(viewA.lessons.length, 5, "t01: 7-A track A sees the five lessons of the day");
    L.check(!viewA.lessons.some((l) => l.subject === "Informatics" && l.group === "B"), "t01: track A does not see Informatics B");
    L.check(!viewA.lessons.some((l) => l.subject === "English" && l.group === "B"), "t01: track A does not see English B");

    const viewB = await L.day(s.base, boris.token);
    L.check(!viewB.lessons.some((l) => l.subject === "Informatics" && l.group === "A"), "t01: track B does not see Informatics A");

    const infB = L.lessonOf(viewB, "Informatics", "B");
    const infA = L.lessonOf(viewA, "Informatics", "A");

    L.eq((await L.req(s.base, "/api/cells/" + infB.cellId, { token: anna.token })).status, 404, "t01: cross-subgroup GET is 404");
    L.eq((await L.req(s.base, "/api/cells/" + infB.cellId + "/history", { token: anna.token })).status, 404, "t01: cross-subgroup history is 404");
    L.eq((await L.op(s.base, anna.token, infB.cellId, { opId: L.key("a1"), kind: "add", text: "leak" })).status, 404, "t01: cross-subgroup write is 404");
    L.eq((await L.op(s.base, anna.token, infB.cellId, { opId: L.key("a2"), kind: "none" })).status, 404, "t01: cross-subgroup absence claim is 404");
    L.eq((await L.req(s.base, "/c/" + infB.cellId + "/history", { cookie: "td_session=" + anna.token })).status, 404, "t01: cross-subgroup history page is 404");

    const viewV = await L.day(s.base, vera.token);
    const vCell = viewV.lessons[0].cellId;
    L.check(!viewA.lessons.some((l) => l.cellId === vCell), "t01: another class's cells are not in the day view");
    L.eq((await L.op(s.base, anna.token, vCell, { opId: L.key("a3"), kind: "add", text: "x" })).status, 404, "t01: cross-class write is 404");
    L.eq((await L.req(s.base, "/api/cells/" + vCell, { token: anna.token })).status, 404, "t01: cross-class GET is 404");
    L.eq((await L.req(s.base, "/api/day/2026-03-02", { token: vera.token })).json.lessons.length, 5, "t01: the other class sees its own five lessons");

    L.eq((await L.req(s.base, "/api/cells/cel_nope", { token: anna.token })).status, 404, "t01: a guessed cell id is 404");
    L.eq((await L.req(s.base, "/api/day/2026-03-02", {})).status, 401, "t01: unauthenticated API read is 401");
    L.eq((await L.req(s.base, "/api/whoami", {})).status, 401, "t01: unauthenticated whoami is 401");

    // a retract cannot reach an op in another cell, even one the caller can see
    const first = await L.op(s.base, anna.token, infA.cellId, { opId: L.key("a4"), kind: "add", text: "A work" });
    L.eq(first.status, 201, "t01: write in own subgroup works");
    const whole = L.lessonOf(viewA, "Algebra", "");
    const other = await L.op(s.base, boris.token, whole.cellId, { opId: L.key("b1"), kind: "add", text: "algebra" });
    const crossTarget = await L.op(s.base, anna.token, infA.cellId, { opId: L.key("a5"), kind: "retract", targetSeq: other.json.op.seq });
    L.eq(crossTarget.status, 404, "t01: retracting an op that belongs to another cell is 404");
    L.eq((await L.day(s.base, boris.token)).lessons.find((l) => l.subject === "Algebra").cell.entries.length, 1, "t01: the other cell was not touched");

    // one session, two subgroups, per subject
    const second = await L.req(s.base, "/api/join", { method: "POST", token: anna.token, body: { code: "7A-ENG-B", name: "Anna" } });
    L.eq(second.status, 200, "t01: a second code is accepted on the same session");
    const view2 = await L.day(s.base, anna.token);
    L.check(view2.lessons.some((l) => l.subject === "English" && l.group === "B"), "t01: English B is now visible to the same session");
    L.check(!view2.lessons.some((l) => l.subject === "English" && l.group === "A"), "t01: English A is replaced, not duplicated");
    L.check(view2.lessons.some((l) => l.subject === "Informatics" && l.group === "A"), "t01: the default track A is unaffected by the English code");
    L.eq((await L.req(s.base, "/api/join", { method: "POST", token: anna.token, body: { code: "7B-A", name: "Anna" } })).status, 400, "t01: a code from another class cannot be added to a session");
  });
}
