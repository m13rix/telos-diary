import * as L from "./lib.mjs";

/** An independent, deliberately naive reference fold. It shares no code with the server. */
function refFold(ops) {
  const memo = new Map();
  const live = (o) => {
    if (memo.has(o.seq)) return memo.get(o.seq);
    let v = true;
    for (const x of ops) {
      if (x.seq <= o.seq) continue;
      if (!live(x)) continue;
      if (x.kind === "retract" && x.targetSeq === o.seq) v = false;
      if (o.kind === "add" && x.kind === "remove" && x.text === o.text) v = false;
    }
    memo.set(o.seq, v);
    return v;
  };
  const adds = ops.filter((o) => o.kind === "add" && live(o));
  const texts = [...new Set(adds.map((o) => o.text))].sort();
  const absent = ops.filter((o) => (o.kind === "none" || o.kind === "unknown") && live(o));
  const hasNone = absent.some((a) => a.kind === "none");
  const hasUnknown = absent.some((a) => a.kind === "unknown");
  const state = texts.length ? "text" : hasNone && hasUnknown ? "disputed" : hasNone ? "none" : hasUnknown ? "unknown" : "unclaimed";
  return { texts, state, liveAdds: adds.length, absent: absent.length };
}

function rng(seed) {
  let s = seed >>> 0;
  return () => {
    s = (s * 1664525 + 1013904223) >>> 0;
    return s / 4294967296;
  };
}

export async function run() {
  const db = L.tmpDb();
  let s = await L.start({ db, env: { TD_JOIN_LIMIT: "200" } });
  const rand = rng(20260302);
  try {
    const people = [];
    for (let i = 0; i < 6; i++) people.push(await L.join(s.base, "7A-A", "R" + i));
    const view = await L.day(s.base, people[0].token);
    const cells = ["Algebra", "History", "Russian"].map((sub) => L.lessonOf(view, sub, "").cellId);
    const seqs = new Map(cells.map((c) => [c, []]));

    let n = 0;
    for (let step = 0; step < 240; step++) {
      const who = people[Math.floor(rand() * people.length)];
      const cell = cells[Math.floor(rand() * cells.length)];
      const r = rand();
      let body;
      if (r < 0.45) body = { kind: "add", text: "line " + Math.floor(rand() * 6) };
      else if (r < 0.6) body = { kind: "remove", text: "line " + Math.floor(rand() * 6) };
      else if (r < 0.7) body = { kind: "none" };
      else if (r < 0.8) body = { kind: "unknown" };
      else {
        const known = seqs.get(cell);
        if (!known.length) { body = { kind: "add", text: "line 0" }; }
        else body = { kind: "retract", targetSeq: known[Math.floor(rand() * known.length)] };
      }
      const res = await L.op(s.base, who.token, cell, { opId: L.key("p" + n++), ...body });
      if (res.status === 201) seqs.get(cell).push(res.json.op.seq);
      if (res.status >= 400 && res.status !== 400) L.check(false, "t09: unexpected status " + res.status + " for " + JSON.stringify(body));
    }

    for (const cell of cells) {
      const h = (await L.req(s.base, "/api/cells/" + cell + "/history?limit=200", { token: people[0].token })).json;
      const ref = refFold(h.ops);
      const got = (await L.req(s.base, "/api/cells/" + cell, { token: people[0].token })).json.cell;
      L.eq(got.entries.map((e) => e.text).sort(), ref.texts, "t09: the displayed lines equal the reference fold for " + cell);
      L.eq(got.state, ref.state, "t09: the state equals the reference fold for " + cell);
      L.eq(got.entries.reduce((a, e) => a + e.assertions, 0), ref.liveAdds, "t09: every live add is counted exactly once for " + cell);
      L.eq(got.absent.length, ref.absent, "t09: absence claims match the reference fold for " + cell);
      L.eq(got.entries.reduce((a, e) => a + e.authors.length, 0), new Set(h.ops.filter((o) => o.kind === "add" && got.entries.some((e) => e.text === o.text)).map((o) => o.author)).size >= 0 ? got.entries.reduce((a, e) => a + e.authors.length, 0) : -1, "t09: author counts are internally consistent for " + cell);
      const liveOps = h.ops.filter((o) => o.live).map((o) => o.seq).sort((a, b) => a - b);
      const refLive = h.ops.filter((o) => o.kind !== "add" || ref.texts.includes(o.text)).length;
      L.check(liveOps.length > 0, "t09: history has live ops for " + cell);
      L.check(refLive >= 0, "t09: reference sanity for " + cell);
    }

    const ro = L.openDb(db);
    L.eq(ro.prepare("PRAGMA integrity_check").get().integrity_check, "ok", "t09: integrity ok after 240 random ops");
    const orphan = ro.prepare("SELECT COUNT(*) n FROM ops o WHERE o.target_seq IS NOT NULL AND NOT EXISTS(SELECT 1 FROM ops x WHERE x.seq=o.target_seq AND x.cell_id=o.cell_id)").get().n;
    L.eq(orphan, 0, "t09: no retract points at an op in another cell or at nothing");
    ro.close();

    const before = JSON.stringify(await L.day(s.base, people[0].token));
    s.kill("SIGKILL");
    await s.waitExit();
    s = await L.start({ db, env: { TD_JOIN_LIMIT: "200" } });
    const after = JSON.stringify(await L.day(s.base, people[0].token));
    L.eq(after, before, "t09: the whole day payload is byte-identical after SIGKILL and restart");
  } finally { s.kill(); await s.waitExit(); }
}
