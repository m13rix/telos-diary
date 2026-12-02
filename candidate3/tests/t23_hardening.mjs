/** Stage 2: hardening — subgroup redaction, revocation of decisions, clock abuse, XSS, CSRF, limits. */
import * as L from "./lib.mjs";

const POST = (s, token, path, body) => L.req(s.base, path, { method: "POST", token, body });
const tt = (s, token, body) => POST(s, token, "/api/timetable", body);
const day = async (s, token, d, q = "") => (await L.req(s.base, "/api/day/" + d + q, { token })).json;
const WIT = (s, token, body) => POST(s, token, "/api/witnesses", { source: "synth", ...body });

export async function run() {
  await L.withServer(async (s) => {
    const anna = await L.join(s.base, "7A-A", "Anna");
    const boris = await L.join(s.base, "7A-B", "Boris");
    const html = async (token, path) => (await L.req(s.base, path, { cookie: "td_session=" + token })).text;

    /* 1. A fork whose branches land in different subgroups is redacted per reader. */
    let r = await tt(s, anna.token, { opId: "op_h_base_0001", kind: "claim", date: "2026-04-30", slot: 1, startTime: "08:30", subject: "English", group: "" });
    const forkId = r.json.lineageId;
    const base = r.json.op.seq;
    // A whole-class lesson can be amended by either subgroup; each branch is only visible to its own.
    const ba = await tt(s, anna.token, { opId: "op_h_br_a_0001", kind: "amend", lineageId: forkId, supersedes: base, subject: "English literature", group: "A" });
    const bb = await tt(s, boris.token, { opId: "op_h_br_b_0001", kind: "amend", lineageId: forkId, supersedes: base, subject: "English conversation", group: "B" });
    L.eq([ba.status, bb.status], [201, 201], "t23: each subgroup may branch the shared lesson into its own track");
    let v = await day(s, anna.token, "2026-04-30");
    const f = v.lessons[0]?.occurrence.fork;
    L.check(!!f, "t23: Anna sees that the lesson is forked");
    L.eq(f?.heads.map((h) => h.subject), ["English literature"], "t23: ... but only the branch she may see");
    L.eq(f?.hiddenHeads, 1, "t23: ... and is told another branch exists without learning its content");
    L.check(!JSON.stringify(v).includes("conversation"), "t23: the other subgroup's subject never appears in her payload");
    const bv = await day(s, boris.token, "2026-04-30");
    L.eq(bv.lessons.map((l) => l.subject), ["English conversation"], "t23: Boris sees his own branch");
    L.check(!JSON.stringify(bv).includes("literature"), "t23: ... and not Anna's");
    L.eq(bv.lessons[0]?.occurrence.fork?.heads.length, 1, "t23: his fork view is redacted the same way");

    /* 1b. Another subgroup's official homework text is not readable through the import log. */
    const bWit = await WIT(s, boris.token, {
      witnessId: "h-secret", observedAt: "2026-05-01T10:00:00Z", status: "partial", dates: ["2026-05-02"],
      items: [{ itemKey: "sec", date: "2026-05-02", slot: 1, startTime: "09:00", subject: "English", group: "B", homework: "B-only secret text" }],
    });
    L.eq(bWit.status, 201, "t23: the B pupil records a B-group reading");
    let body = (await L.req(s.base, "/api/witnesses/synth/h-secret", { token: anna.token })).text;
    L.check(!body.includes("B-only secret"), "t23: an A pupil cannot read a B-group homework text through GET /api/witnesses/:source/:id");
    body = (await L.req(s.base, "/api/witnesses", { token: anna.token })).text;
    L.check(!body.includes("B-only secret"), "t23: ... nor through the witness list (the receipt no longer carries the item array)");
    body = (await L.req(s.base, "/api/witnesses/synth/h-secret", { token: boris.token })).text;
    L.check(body.includes("B-only secret"), "t23: ... while the B pupil can read it");

    /* 1c. Withdrawing a pattern must not take a pupil's homework with it. */
    const pat = await L.req(s.base, "/api/timetable", {
      method: "POST", token: anna.token,
      body: { opId: "op_h_pat_keep1", kind: "pattern", from: "2026-08-03", to: "2026-08-10", periodDays: 7, slots: [{ weekday: 1, startTime: "08:30", subject: "Ecology" }] },
    });
    L.eq(pat.status, 201, "t23: a pattern is created");
    v = await day(s, anna.token, "2026-08-03");
    const eco = v.lessons.find((l) => l.subject === "Ecology");
    L.check(!!eco, "t23: the generated lesson is on the day");
    r = await L.op(s.base, anna.token, eco.cellId, { opId: "op_h_eco_hw_1", kind: "add", text: "seed trays" });
    L.eq(r.status, 201, "t23: a pupil writes homework on it");
    const patSeq2 = (await L.req(s.base, "/api/patterns", { token: anna.token })).json.patterns.find((x) => String(x.from) === "2026-08-03").seq;
    r = await tt(s, anna.token, { opId: "op_h_pat_drop1", kind: "retract", targets: [patSeq2] });
    L.eq(r.status, 201, "t23: the pattern is withdrawn");
    L.eq(r.json.op.kept?.some((k) => k.reason === "homework"), true, "t23: ... reporting the lesson it kept for its homework");
    v = await day(s, anna.token, "2026-08-03");
    const eco2 = v.lessons.find((l) => l.subject === "Ecology");
    L.check(!!eco2, "t23: the lesson a pupil wrote on stays on the board");
    L.eq(eco2?.cell.entries.map((e) => e.text), ["seed trays"], "t23: ... with the homework still readable");
    L.eq((await L.req(s.base, "/api/cells/" + eco.cellId, { token: anna.token })).status, 200, "t23: ... and its cell still addressable");

    /* 2. An anchor is a decision, so it can be withdrawn and the item returns to review. */
    await tt(s, anna.token, { opId: "op_h_amb_0001", kind: "claim", date: "2026-05-04", slot: 1, startTime: "08:30", subject: "Algebra" });
    await tt(s, anna.token, { opId: "op_h_amb_0002", kind: "claim", date: "2026-05-04", slot: 2, startTime: "08:30", subject: "Algebra" });
    r = await WIT(s, anna.token, {
      witnessId: "h-amb", observedAt: "2026-05-01T10:00:00Z", status: "partial", dates: ["2026-05-04"],
      items: [{ itemKey: "am", date: "2026-05-04", subject: "Algebra", startTime: "08:30", homework: "ambiguous" }],
    });
    const rv = (await L.req(s.base, "/api/review", { token: anna.token })).json.items.find((x) => x.itemKey === "am");
    r = await POST(s, anna.token, "/api/review/anchor", { opId: "op_h_anchor_01", witnessSeq: rv.witnessSeq, itemKey: "am", lineageId: rv.candidates[0].lineageId });
    const anchorSeq = r.json.op.seq;
    v = await day(s, anna.token, "2026-05-04");
    L.eq(v.lessons.some((l) => l.cell.official.basis === "anchor"), true, "t23: the anchor is in force");
    r = await tt(s, anna.token, { opId: "op_h_unanchor_1", kind: "retract", targets: [anchorSeq] });
    L.eq(r.status, 201, "t23: the anchor can be withdrawn");
    v = await day(s, anna.token, "2026-05-04");
    L.eq(v.lessons.some((l) => l.cell.official.state === "text"), false, "t23: ... the assignment is undone");
    L.eq((await L.req(s.base, "/api/review", { token: anna.token })).json.items.filter((x) => x.itemKey === "am").length, 1, "t23: ... and the item is reviewable again");

    /* 3. A device clock in the future cannot own the official channel. */
    await tt(s, anna.token, { opId: "op_h_clk_0001", kind: "claim", date: "2026-05-05", slot: 1, startTime: "08:30", subject: "History" });
    r = await WIT(s, anna.token, { witnessId: "h-future", observedAt: "2999-01-01T00:00:00Z", status: "partial", dates: ["2026-05-05"], items: [{ itemKey: "f1", date: "2026-05-05", slot: 1, startTime: "08:30", subject: "History", homework: "from the future" }] });
    L.eq(r.status, 201, "t23: a future-dated snapshot is recorded");
    L.eq(r.json.receipt.clamped, true, "t23: ... and flagged as clamped");
    const later = await WIT(s, anna.token, { witnessId: "h-now", observedAt: new Date().toISOString(), status: "partial", dates: ["2026-05-05"], items: [{ itemKey: "n1", date: "2026-05-05", slot: 1, startTime: "08:30", subject: "History", homework: "normal" }] });
    v = await day(s, anna.token, "2026-05-05");
    L.eq(v.lessons[0]?.cell.official.homework.text, "normal", "t23: a clamped snapshot does not shadow later real readings forever");
    L.check(later.status === 201, "t23: the later snapshot is accepted");

    /* 4. Stored official text is never markup, on any new page. */
    const payload = "<img src=x onerror=alert(1)>\" onmouseover='x'";
    r = await WIT(s, anna.token, {
      witnessId: "h-xss", observedAt: "2026-05-01T11:00:00Z", status: "partial", dates: ["2026-05-06"],
      items: [{ itemKey: "x&<>\"", date: "2026-05-06", slot: 1, startTime: "08:30", subject: "Algebra", homework: payload }],
    });
    L.eq(r.status, 201, "t23: a hostile snapshot is stored as text");
    await tt(s, anna.token, { opId: "op_h_xss_0001", kind: "claim", date: "2026-05-06", slot: 1, startTime: "08:30", subject: "Algebra" });
    for (const path of ["/day/2026-05-06", "/review", "/import", "/timetable"]) {
      const h = await html(anna.token, path);
      L.check(!h.includes("<img src=x"), "t23: no unescaped markup on " + path);
    }
    const escaped = await html(anna.token, "/day/2026-05-06");
    L.check(escaped.includes("&lt;img src=x"), "t23: the payload is shown literally on the day page");

    /* 5. Cookie writes on the new forms need the CSRF token. */
    let rq = await L.req(s.base, "/lessons/add", { method: "POST", cookie: "td_session=" + anna.token, form: { date: "2026-05-07", startTime: "08:30", subject: "Geography", opId: "op_h_csrf_0001" } });
    L.eq(rq.status, 303, "t23: a cookie form without a CSRF token is refused (redirect to the error flash)");
    v = await day(s, anna.token, "2026-05-07");
    L.eq(v.lessons.length, 0, "t23: ... and nothing was created");
    rq = await L.req(s.base, "/lessons/add", { method: "POST", cookie: "td_session=" + anna.token, form: { date: "2026-05-07", startTime: "08:30", subject: "Geography", opId: "op_h_csrf_0002", csrf: await (async () => { const m = /name='csrf' value='([0-9a-f]+)'/.exec(await html(anna.token, "/timetable")); return m ? m[1] : ""; })() } });
    L.eq(rq.status, 303, "t23: the form POST works and redirects");
    v = await day(s, anna.token, "2026-05-07");
    L.eq(v.lessons.map((l) => l.subject), ["Geography"], "t23: ... creating the lesson");

    /* 6. A hostile client cannot import snapshots without limit. */
    const tight = await L.start({ db: s.db, env: { TD_RATE_LIMIT: "6", TD_JOIN_LIMIT: "300" } });
    try {
      const carol = await L.join(tight.base, "7A-A", "Carol");
      let limited = null;
      for (let i = 0; i < 20 && limited === null; i++) {
        const rr = await L.req(tight.base, "/api/witnesses", {
          method: "POST", token: carol.token,
          body: { source: "synth", witnessId: "h-rate-" + i, observedAt: "2026-05-01T12:00:00Z", status: "partial", dates: ["2026-05-08"], items: [] },
        });
        if (rr.status === 429) limited = i;
      }
      L.check(limited !== null, "t23: snapshot imports are rate limited like every other statement", String(limited));
    } finally {
      tight.kill();
      await tight.waitExit();
    }

    /* 7. A canceled official row is adopted as a canceled lesson. */
    r = await WIT(s, anna.token, {
      witnessId: "h-cancel", observedAt: "2026-05-01T13:00:00Z", status: "partial", dates: ["2026-05-11"],
      items: [{ itemKey: "c1", date: "2026-05-11", slot: 2, startTime: "09:25", subject: "Drawing", status: "canceled" }],
    });
    L.eq(r.json.receipt.counts.unmatched, 1, "t23: the canceled row is unmatched");
    r = await POST(s, anna.token, "/api/review/adopt", { opId: "op_h_adoptc_1", witnessSeq: r.json.witnessSeq, itemKey: "c1" });
    L.eq(r.status, 201, "t23: it can be adopted");
    v = await day(s, anna.token, "2026-05-11");
    L.eq(v.lessons[0]?.occurrence.canceled !== null, true, "t23: ... as a canceled lesson, not a scheduled one");

    /* 8. A correction that lands on an occupied slot is allowed *and shown as a collision*. */
    const c1 = await tt(s, anna.token, { opId: "op_h_slot_a_01", kind: "claim", date: "2026-05-12", slot: 1, startTime: "08:30", subject: "Algebra" });
    await tt(s, anna.token, { opId: "op_h_slot_b_01", kind: "claim", date: "2026-05-12", slot: 2, startTime: "09:25", subject: "History" });
    r = await tt(s, anna.token, { opId: "op_h_slot_move1", kind: "amend", lineageId: c1.json.lineageId, slot: 2 });
    L.eq(r.status, 201, "t23: an amendment is not refused because a slot is busy (an offline edit must not be lost)");
    L.eq(r.json.slotCollision?.length, 1, "t23: ... it is reported as a collision instead");
    v = await day(s, anna.token, "2026-05-12");
    L.eq(v.timetableConflicts.length, 1, "t23: the day lists the collision");
    L.eq(v.lessons.filter((l) => l.occurrence.slotConflict).length, 2, "t23: both lessons say they collide");
    const page = await html(anna.token, "/day/2026-05-12");
    L.check(page.includes("Нужно уточнить расписание"), "t23: ... and the page says so");

    /* 9. Withdrawing a snapshot also withdraws the lesson adopted from it. */
    r = await WIT(s, anna.token, {
      witnessId: "h-adopt-w", observedAt: "2026-05-01T14:00:00Z", status: "partial", dates: ["2026-05-13"],
      items: [{ itemKey: "aw", date: "2026-05-13", slot: 1, startTime: "08:30", subject: "Music", homework: "practice" }],
    });
    const adoptSeq = (await POST(s, anna.token, "/api/review/adopt", { opId: "op_h_adoptw_1", witnessSeq: r.json.witnessSeq, itemKey: "aw" })).json.op.seq;
    v = await day(s, anna.token, "2026-05-13");
    L.eq(v.lessons.length, 1, "t23: the adopted lesson is on the board");
    const witRow = (await L.req(s.base, "/api/witnesses", { token: anna.token })).json.witnesses.find((w) => w.witnessId === "h-adopt-w");
    r = await tt(s, anna.token, { opId: "op_h_witdrop_1", kind: "retract", targets: [witRow.witnessSeq] });
    L.eq(r.status, 201, "t23: the snapshot is withdrawn");
    v = await day(s, anna.token, "2026-05-13");
    L.eq(v.lessons.length, 0, "t23: the lesson adopted from it goes too");
    L.eq(v.withdrawn.length, 1, "t23: ... and is listed as withdrawn, not silently missing");
    r = await tt(s, anna.token, { opId: "op_h_witback_1", kind: "retract", targets: [r.json.op.seq] });
    v = await day(s, anna.token, "2026-05-13");
    L.eq(v.lessons.length, 1, "t23: restoring the snapshot restores the adoption and its lesson");
    L.check(adoptSeq > 0, "t23: the adoption had its own statement");

    /* 10. Two processes importing the same snapshot settle on one witness. */
    const twin = await L.start({ db: s.db, env: { TD_JOIN_LIMIT: "300", TD_RATE_LIMIT: "5000" } });
    try {
      const body = { source: "synth", witnessId: "h-race", observedAt: "2026-05-01T15:00:00Z", status: "partial", dates: ["2026-05-14"], items: [{ itemKey: "r1", date: "2026-05-14", slot: 1, startTime: "08:30", subject: "Algebra", homework: "race" }] };
      const [ra, rb] = await Promise.all([
        L.req(s.base, "/api/witnesses", { method: "POST", token: anna.token, body }),
        L.req(twin.base, "/api/witnesses", { method: "POST", token: anna.token, body }),
      ]);
      L.check([ra.status, rb.status].sort().join(",") === "200,201", "t23: a concurrent identical import settles to one witness", ra.status + "/" + rb.status);
      L.eq((await L.req(s.base, "/api/witnesses", { token: anna.token })).json.witnesses.filter((w) => w.witnessId === "h-race").length, 1, "t23: ... exactly one");
    } finally {
      twin.kill();
      await twin.waitExit();
    }

    /* 10b. A malformed slot line is refused, not silently dropped from the pattern. */
    const csrfToken = (() => { return null; })();
    const page1 = await html(anna.token, "/timetable");
    const tok = /name='csrf' value='([0-9a-f]+)'/.exec(page1)?.[1] ?? "";
    rq = await L.req(s.base, "/timetable/create", {
      method: "POST", cookie: "td_session=" + anna.token,
      form: { csrf: tok, opId: "op_h_badslots_1", from: "2026-06-01", to: "2026-06-05", periodDays: "7", slots: "1 08:30 Algebra\nthis line is rubbish" },
    });
    L.eq(rq.status, 303, "t23: a pattern form with an unreadable line redirects");
    L.check(String(rq.location).includes("m=badslots"), "t23: ... saying the lines could not be read", String(rq.location));
    L.eq((await L.req(s.base, "/api/patterns", { token: anna.token })).json.patterns.filter((x) => String(x.from) === "2026-06-01").length, 0, "t23: ... and nothing was created");
    rq = await L.req(s.base, "/timetable/create", {
      method: "POST", cookie: "td_session=" + anna.token,
      form: { csrf: tok, opId: "op_h_goodslots_1", from: "2026-06-01", to: "2026-06-05", periodDays: "7", slots: "1 8:30 Algebra\n2 09:25 History" },
    });
    L.check(String(rq.location).includes("m=pattern"), "t23: a well-formed pattern is created", String(rq.location));
    L.eq((await L.req(s.base, "/api/patterns", { token: anna.token })).json.patterns.filter((x) => String(x.from) === "2026-06-01").length, 1, "t23: ... exactly once");

    /* 10c. Coverage and truncation are reported honestly. */
    const bOnly = await L.start({ db: s.db, env: { TD_JOIN_LIMIT: "300", TD_RATE_LIMIT: "5000" } });
    try {
      const dave = await L.join(bOnly.base, "7A-B", "Dave");
      const rr = await L.req(bOnly.base, "/api/witnesses", {
        method: "POST", token: dave.token,
        body: { source: "synth", witnessId: "h-bonly", observedAt: "2026-05-01T16:00:00Z", status: "complete", dates: ["2026-05-15"], items: [] },
      });
      L.eq(rr.status, 201, "t23: a B-track complete snapshot is recorded");
      const av = await day(bOnly, anna.token, "2026-05-15");
      L.eq(av.coverage.complete, false, "t23: ... but it does not make an A reader's date look officially complete");
      L.eq(av.coverage.witnesses.some((w) => w.status === "complete"), true, "t23: ... while still being listed as a reading that exists");
    } finally {
      bOnly.kill();
      await bOnly.waitExit();
    }
    const long = "x".repeat(500);
    r = await WIT(s, anna.token, {
      witnessId: "h-long", observedAt: "2026-05-01T17:00:00Z", status: "partial", dates: ["2026-05-16"],
      items: [{ itemKey: "l1", date: "2026-05-16", slot: 1, startTime: "08:30", subject: "Algebra", homework: long }],
    });
    L.eq(r.json.receipt.counts.truncated, 1, "t23: an over-long official text is reported as truncated, not silently cut");

    /* 11. The changes cursor marks what changed since a client last looked. */
    v = await day(s, anna.token, "2026-05-07");
    const cursor = v.lessons[0].changedAt;
    await L.op(s.base, anna.token, v.lessons[0].cellId, { opId: "op_h_since_0001", kind: "add", text: "bring a ruler" });
    v = await day(s, anna.token, "2026-05-07", "?since=" + cursor);
    L.eq(v.lessons[0].newSince, true, "t23: a change after the cursor is flagged");
    L.eq(v.changesSince.length, 1, "t23: ... and listed");
    L.eq(v.changesSince[0].changes[0].kind, "homework", "t23: ... with what changed");
    v = await day(s, anna.token, "2026-05-07");
    L.eq(v.lessons[0].newSince, false, "t23: without a cursor nothing is flagged");
  }, { env: { TD_JOIN_LIMIT: "300", TD_RATE_LIMIT: "5000" } });
}
