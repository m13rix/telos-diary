import * as L from "./lib.mjs";

export async function run() {
  const db = L.tmpDb();
  const s1 = await L.start({ db, env: { TD_JOIN_LIMIT: "200" } });
  const s2 = await L.start({ db, env: { TD_JOIN_LIMIT: "200" } });
  try {
    const people = [];
    for (let i = 0; i < 20; i++) people.push(await L.join(s1.base, "7A-A", "Pupil" + i));
    const view = await L.day(s1.base, people[0].token);
    const cell = L.lessonOf(view, "Algebra", "").cellId;
    const cell2 = L.lessonOf(view, "History", "").cellId;

    /* 20 people type the SAME homework at the same time. Nothing is refused; it is one line. */
    const same = await Promise.all(people.map((p, i) =>
      L.op(s1.base, p.token, cell, { opId: L.key("same" + i), kind: "add", text: "p.42 ex.3" })));
    L.eq(same.filter((r) => r.status === 201).length, 20, "t03: 20 simultaneous identical writes are all accepted (no 409, no 429)");
    const afterSame = (await L.req(s1.base, "/api/cells/" + cell, { token: people[0].token })).json.cell;
    L.eq(afterSame.entries.length, 1, "t03: 20 identical sentences are ONE entry");
    L.eq(afterSame.entries[0].authors.length, 20, "t03: ... with 20 authors");
    L.eq(afterSame.entries[0].assertions, 20, "t03: ... and 20 assertions, none lost");

    /* 20 people add 20 DIFFERENT lines at the same time: every one survives, on both processes. */
    const diff = await Promise.all(people.map((p, i) =>
      L.op(i % 2 ? s2.base : s1.base, p.token, cell2, { opId: L.key("diff" + i), kind: "add", text: "task " + i })));
    L.eq(diff.filter((r) => r.status === 201).length, 20, "t03: 20 simultaneous different writes are all accepted across two processes");
    const v1 = await L.day(s1.base, people[0].token);
    const v2 = await L.day(s2.base, people[0].token);
    const c1 = v1.lessons.find((l) => l.subject === "History").cell;
    const c2 = v2.lessons.find((l) => l.subject === "History").cell;
    L.eq(c1.entries.length, 20, "t03: all 20 distinct lines are on the board");
    L.eq(c1.entries.map((e) => e.text).sort(), Array.from({ length: 20 }, (_, i) => "task " + i).sort(), "t03: no line was lost or merged");
    L.eq(JSON.stringify(c1.entries), JSON.stringify(c2.entries), "t03: the two processes fold a byte-identical board");

    /* A client that read the page before the burst can still write, and its line is visible. */
    const stale = await L.join(s1.base, "7A-A", "Late");
    await L.day(s1.base, stale.token);
    const late = await L.op(s1.base, stale.token, cell2, { opId: L.key("late"), kind: "add", text: "bring a ruler" });
    L.eq(late.status, 201, "t03: a write from a page opened before the burst is accepted");
    L.check(late.json.cell.entries.some((e) => e.text === "bring a ruler"), "t03: ... and its text is on the board immediately");

    /* Complementary contributions: the case the two prior candidates answer with a refusal or a dispute. */
    const other = await L.join(s1.base, "7A-A", "Complement");
    const comp = await L.op(s1.base, other.token, cell, { opId: L.key("comp"), kind: "add", text: "bring a ruler" });
    const texts = comp.json.cell.entries.map((e) => e.text);
    L.check(texts.includes("p.42 ex.3") && texts.includes("bring a ruler"), "t03: two complementary homework lines are BOTH the answer", JSON.stringify(texts));
    L.eq(comp.json.cell.state, "text", "t03: ... and the state is 'text', not 'disputed'");

    const ro = L.openDb(db);
    L.eq(ro.prepare("PRAGMA integrity_check").get().integrity_check, "ok", "t03: sqlite integrity is ok after the burst");
    const n = ro.prepare("SELECT COUNT(*) n FROM ops").get().n;
    L.check(n >= 42, "t03: every accepted op is on disk", String(n));
    ro.close();
  } finally {
    s1.kill(); s2.kill(); await s1.waitExit(); await s2.waitExit();
  }
}
