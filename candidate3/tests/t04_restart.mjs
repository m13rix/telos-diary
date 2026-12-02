import * as L from "./lib.mjs";

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const settle = (p) => Promise.race([p, sleep(1500).then(() => ({ status: -1 }))]).catch((e) => ({ status: -2, error: String(e) }));

export async function run() {
  const db = L.tmpDb();
  let s = await L.start({ db, env: { TD_JOIN_LIMIT: "200" } });
  const anna = await L.join(s.base, "7A-A", "Anna");
  const cell = L.lessonOf(await L.day(s.base, anna.token), "Algebra", "").cellId;

  const a = await L.op(s.base, anna.token, cell, { opId: L.key("r1"), kind: "add", text: "p.42 ex.3" });
  const b = await L.op(s.base, anna.token, cell, { opId: L.key("r2"), kind: "add", text: "bring a ruler" });
  const preRm = (await L.req(s.base, "/api/cells/" + cell, { token: anna.token })).json.cell;
  const rm = await L.op(s.base, anna.token, cell, { opId: L.key("r3"), kind: "remove", text: "p.42 ex.3", targets: preRm.entries.find((e) => e.text === "p.42 ex.3").addSeqs });
  const undoRm = await L.op(s.base, anna.token, cell, { opId: L.key("r4"), kind: "retract", targetSeq: rm.json.op.seq });
  L.eq(undoRm.json.cell.entries.map((e) => e.text), ["p.42 ex.3", "bring a ruler"], "t04: before the crash the board has both lines");

  /* acknowledged writes, then a hard kill in the middle of a burst */
  const burst = [];
  for (let i = 0; i < 20; i++) burst.push(L.op(s.base, anna.token, cell, { opId: L.key("k" + i), kind: "add", text: "burst " + i }));
  await sleep(25);
  s.kill("SIGKILL");
  const settled = await Promise.all(burst.map(settle));
  const acked = settled.filter((r) => r.status === 201).map((r) => r.json.op.seq);
  await s.waitExit();

  s = await L.start({ db, env: { TD_JOIN_LIMIT: "200" } });
  try {
    const view = await L.day(s.base, anna.token);
    const c = view.lessons.find((l) => l.subject === "Algebra").cell;
    L.check(c.entries.some((e) => e.text === "p.42 ex.3") && c.entries.some((e) => e.text === "bring a ruler"), "t04: the board survived SIGKILL", JSON.stringify(c.entries.map((e) => e.text)));

    const h = (await L.req(s.base, "/api/cells/" + cell + "/history", { token: anna.token })).json;
    const seqs = new Set(h.ops.map((o) => o.seq));
    L.check(acked.every((q) => seqs.has(q)), "t04: every write acknowledged before the kill is still on disk", acked.join(","));
    L.check(h.ops.length >= 5, "t04: history survived the crash", String(h.ops.length));

    const replay = await L.op(s.base, anna.token, cell, { opId: L.key("r1"), kind: "add", text: "p.42 ex.3" });
    L.eq(replay.status, 200, "t04: replaying a pre-crash opId is a replay, not an error");
    L.eq(replay.json.replayed, true, "t04: ... and says so");
    L.eq(replay.json.op.seq, a.json.op.seq, "t04: ... and returns the original op");
    L.eq((await L.req(s.base, "/api/cells/" + cell, { token: anna.token })).json.cell.entries.find((e) => e.text === "p.42 ex.3").assertions, 1, "t04: the replay did not duplicate the line");

    const ro = L.openDb(db);
    L.eq(ro.prepare("PRAGMA integrity_check").get().integrity_check, "ok", "t04: integrity ok after crash + restart");
    const orphan = ro.prepare("SELECT COUNT(*) n FROM ops o WHERE o.target_seq IS NOT NULL AND NOT EXISTS(SELECT 1 FROM ops x WHERE x.seq = o.target_seq)").get().n;
    L.eq(orphan, 0, "t04: no retract points at a missing op");
    ro.close();
  } finally { s.kill(); await s.waitExit(); }
}
