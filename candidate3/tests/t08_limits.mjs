import * as L from "./lib.mjs";

export async function run() {
  /* rate limit: five ops per hour, set by env so the test is fast */
  await L.withServer(async (s) => {
    const anna = await L.join(s.base, "7A-A", "Anna");
    const cell = L.lessonOf(await L.day(s.base, anna.token), "Algebra", "").cellId;
    const codes = [];
    for (let i = 0; i < 6; i++) codes.push((await L.op(s.base, anna.token, cell, { opId: L.key("rl" + i), kind: "add", text: "t" + i })).status);
    L.eq(codes.slice(0, 5), [201, 201, 201, 201, 201], "t08: the first five writes are accepted");
    L.eq(codes[5], 429, "t08: the sixth write in the window is rate limited");
  }, { env: { TD_RATE_LIMIT: "5" } });

  await L.withServer(async (s) => {
    const anna = await L.join(s.base, "7A-A", "Anna");
    const cell = L.lessonOf(await L.day(s.base, anna.token), "Algebra", "").cellId;

    const first = await L.op(s.base, anna.token, cell, { opId: L.key("idem1"), kind: "add", text: "once" });
    const again = await L.op(s.base, anna.token, cell, { opId: L.key("idem1"), kind: "add", text: "once" });
    const different = await L.op(s.base, anna.token, cell, { opId: L.key("idem1"), kind: "add", text: "twice" });
    L.eq(first.status, 201, "t08: the first use of an opId creates an op");
    L.eq(again.status, 200, "t08: the same opId with the same payload is a replay, not a second op");
    L.eq(again.json.replayed, true, "t08: ... and is marked as a replay");
    L.eq(again.json.op.text, "once", "t08: ... and returns the original op");
    L.eq(different.status, 400, "t08: the same opId with a DIFFERENT payload is refused, not silently swallowed");
    L.eq(different.json.error, "op-id-reused-with-different-payload", "t08: ... with an explicit reason");
    L.eq((await L.req(s.base, "/api/cells/" + cell, { token: anna.token })).json.cell.entries[0].assertions, 1, "t08: only one assertion exists");

    L.eq((await L.op(s.base, anna.token, cell, { opId: "short", kind: "add", text: "x" })).status, 400, "t08: a malformed opId is refused");
    L.eq((await L.op(s.base, anna.token, cell, { opId: L.key("k1"), kind: "explode" })).status, 400, "t08: an unknown kind is refused");
    L.eq((await L.op(s.base, anna.token, cell, { opId: L.key("k2"), kind: "retract", targetSeq: 9999 })).status, 404, "t08: retracting a nonexistent op is 404");
    L.eq((await L.op(s.base, anna.token, cell, { opId: L.key("k3"), kind: "retract" })).status, 400, "t08: retract without a target is 400");
    L.eq((await L.req(s.base, "/api/cells/" + cell + "/op", { method: "POST", body: { opId: L.key("k4"), kind: "add", text: "x" } })).status, 401, "t08: an unauthenticated write is 401");

    const big = await L.req(s.base, "/api/cells/" + cell + "/op", { method: "POST", token: anna.token, body: { opId: L.key("k5"), kind: "add", text: "z".repeat(40000) } });
    L.eq(big.status, 413, "t08: an oversized body is 413");

    const bad = await L.req(s.base, "/api/ops", { method: "POST", token: anna.token, body: { ops: [{ cellId: cell, opId: L.key("b1"), kind: "add", text: "batch" }, { cellId: "cel_nope", opId: L.key("b2"), kind: "add", text: "nope" }] } });
    L.eq(bad.status, 200, "t08: a batch is answered op by op");
    L.eq(bad.json.results[0].status, 201, "t08: ... the good op applies");
    L.eq(bad.json.results[1].status, 404, "t08: ... the out-of-scope op does not abort the batch");
    const replayBatch = await L.req(s.base, "/api/ops", { method: "POST", token: anna.token, body: { ops: [{ cellId: cell, opId: L.key("b1"), kind: "add", text: "batch" }] } });
    L.eq(replayBatch.json.results[0].replayed, true, "t08: a replayed batch op is deduplicated");

    /* the quota is per author, not per cell: one pupil must not be able to fill the lesson */
    const bulk = await L.join(s.base, "7A-B", "Bulk");
    const mate = await L.join(s.base, "7A-B", "Mate");
    const cell2 = L.lessonOf(await L.day(s.base, bulk.token), "Algebra", "").cellId;
    const mine = [];
    for (let i = 0; i < 21; i++) mine.push((await L.op(s.base, bulk.token, cell2, { opId: L.key("cap" + i), kind: "add", text: "line " + i })).status);
    L.eq(mine.slice(0, 20), Array(20).fill(201), "t08: one author may add twenty lines");
    L.eq(mine[20], 400, "t08: the twenty-first line from the same author is refused, so one pupil cannot fill a 120-line cell");
    const real = await L.op(s.base, mate.token, cell2, { opId: L.key("real"), kind: "add", text: "THE REAL HOMEWORK" });
    L.eq(real.status, 201, "t08: a classmate can still record the real homework after that flood");
    L.check(real.json.cell.entries.some((e) => e.text === "THE REAL HOMEWORK"), "t08: ... and it is on the board");

    /* an idempotency key identifies one action forever, in one cell */
    const day1 = await L.day(s.base, bulk.token);
    const cell3 = L.lessonOf(day1, "History", "").cellId;
    const cell4 = L.lessonOf(day1, "Russian", "").cellId;
    const k = L.key("onekey");
    L.eq((await L.op(s.base, bulk.token, cell3, { opId: k, kind: "add", text: "first use" })).status, 201, "t08: the key works on its first cell");
    L.eq((await L.op(s.base, bulk.token, cell4, { opId: k, kind: "add", text: "second use" })).status, 400, "t08: reusing the same key on another cell is refused, not silently dropped");
    L.eq((await L.req(s.base, "/api/cells/" + cell4, { token: bulk.token })).json.cell.entries.length, 0, "t08: ... and the second cell is untouched");

    L.eq((await L.req(s.base, "/api/join", { method: "POST", body: { code: "NOPE", name: "X" } })).status, 404, "t08: a bad join code is 404");
    L.eq((await L.req(s.base, "/api/join", { method: "POST", body: { code: "7A-A", name: "   " } })).status, 400, "t08: a blank name is 400");
    L.eq((await L.req(s.base, "/api/join", { method: "POST", body: { code: "7A-A", name: "n".repeat(41) } })).status, 400, "t08: a 41-character name is 400");
  });
}
