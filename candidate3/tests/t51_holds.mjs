import * as L from "./lib.mjs";
import * as H from "./lib4.mjs";

const SEALED = "SEALEDLINE42 p.42 ex.3";   // a token no template text contains, so a leak scan is exact
const NOTE = "PRIVNOTE-hold-77";

export async function run() {
  const s = await L.start({ env: { TD_JOIN_LIMIT: "300", TD_OPERATOR_TOKEN: "op", TD_REVIEW_HOURS: "72" } });
  try {
    const anna = await L.join(s.base, "7A-A", "Anna");
    const boris = await L.join(s.base, "7A-A", "Boris");
    const stew = await L.join(s.base, "7A-MOD-A", "Steward One");
    const stew2 = await L.join(s.base, "7A-MOD-B", "Steward B");
    const cellId = await H.cellIdOf(s, anna.token, "Algebra");

    const a1 = await L.op(s.base, anna.token, cellId, { opId: H.OPK("h1"), kind: "add", text: SEALED });
    await L.op(s.base, boris.token, cellId, { opId: H.OPK("h2"), kind: "add", text: "bring a ruler" });
    const rep = await H.report(s, boris.token, cellId, { targetKind: "entry", text: SEALED, reason: "bullying", note: NOTE });
    const hold = await H.mod(s, stew.token, "hold", { opId: H.HOLDK("h1"), reportId: rep.json.id, mode: "assertion", reason: "bullying" });
    L.eq(hold.status, 201, "t51: a steward withholds the reported line", hold.text);
    L.eq(hold.json.held, 1, "t51: exactly one assertion is withheld");

    const b = H.cellOf(await L.day(s.base, boris.token), cellId);
    L.eq(b.entries.map((e) => e.text), ["bring a ruler"], "t51: the held line leaves the answer");
    L.eq(b.held.length, 1, "t51: it is listed once, under held");
    L.eq(b.held[0].text, null, "t51: a classmate gets no text at all");
    L.eq(b.held[0].textWithheld, true, "t51: the classmate is told it is withheld");
    L.check(!JSON.stringify(b).includes("SEALEDLINE42"), "t51: the withheld string is absent from the whole cell payload");
    L.eq(Object.keys(b.held[0].heldBy[0]).sort(), ["at", "mode", "name", "reason", "seq"], "t51: heldBy exposes exactly name/at/seq/reason/mode");
    L.eq(b.held[0].heldBy[0].reason, "bullying", "t51: the reason category is public");

    const a = H.cellOf(await L.day(s.base, anna.token), cellId);
    L.eq(a.held[0].text, SEALED, "t51: the author still reads her own line");
    L.eq(a.held[0].mine, true, "t51: the author sees it as hers");
    L.eq(a.held[0].appealable, true, "t51: the author can appeal it");
    const st = H.cellOf(await L.day(s.base, stew.token), cellId);
    L.eq(st.held[0].text, SEALED, "t51: the steward reads what they withheld");

    /* every surface a classmate can reach */
    L.check(!JSON.stringify((await H.get(s, "/api/cells/" + cellId, boris.token)).json).includes("SEALEDLINE42"), "t51: absent from /api/cells/:id");
    const bh = await H.history(s, boris.token, cellId);
    L.check(!JSON.stringify(bh.json).includes("SEALEDLINE42"), "t51: absent from the history JSON");
    const bhHtml = await H.get(s, "/c/" + cellId + "/history", boris.token);
    L.check(!bhHtml.text.includes("SEALEDLINE42"), "t51: absent from the history page");
    const bHtml = await H.get(s, "/day/" + L.TODAY, boris.token);
    L.check(!bHtml.text.includes("SEALEDLINE42"), "t51: absent from the HTML day page");
    L.check(!bHtml.text.includes(NOTE), "t51: the private note is absent from the day page");
    L.check(!JSON.stringify((await H.get(s, "/api/review", boris.token)).json ?? {}).includes("SEALEDLINE42"), "t51: absent from the review queue");
    const aHtml = await H.get(s, "/day/" + L.TODAY, anna.token);
    L.check(aHtml.text.includes("SEALEDLINE42"), "t51: the author still sees it on the page");
    L.check(!aHtml.text.includes(NOTE), "t51: even the author does not see the reporter's note");

    /* the record itself is intact */
    L.eq(H.dbOne(s.db, "SELECT COUNT(*) n FROM ops WHERE kind='add' AND text=?", SEALED).n, 1, "t51: the assertion is not deleted");
    L.eq(H.dbOne(s.db, "SELECT text FROM ops WHERE kind='hold'").text, null, "t51: the hold op carries no text");
    L.eq(H.dbOne(s.db, "SELECT COUNT(*) n FROM mod_notes").n, 1, "t51: the private note lives outside the log");

    /* partial: two authors on one line, one withheld */
    await L.op(s.base, boris.token, cellId, { opId: H.OPK("h3"), kind: "add", text: "read p.10" });
    await L.op(s.base, anna.token, cellId, { opId: H.OPK("h4"), kind: "add", text: "read p.10" });
    const bSeq = (await H.history(s, boris.token, cellId)).json.ops.find((o) => o.kind === "add" && o.author === "Boris" && o.live).seq;
    const ph = await H.mod(s, stew.token, "hold", { opId: H.HOLDK("h2"), cellId, targets: [bSeq], mode: "assertion", reason: "spam" });
    L.eq(ph.status, 201, "t51: one of two identical assertions can be withheld", ph.text);
    const bp = H.cellOf(await L.day(s.base, boris.token), cellId);
    const shared = bp.entries.find((e) => e.text === "read p.10");
    L.check(!!shared, "t51: the line with one withheld assertion still stands");
    L.eq(shared.heldAssertions, 1, "t51: the partial hold is visible on the line");
    L.check(shared.authors.length === 1, "t51: only the un-withheld author remains on it");

    /* assertion hold does not chase a re-add; line hold does, including a homoglyph */
    const at1 = await L.op(s.base, anna.token, cellId, { opId: H.OPK("h5"), kind: "add", text: "no homework today" });
    const rLine = await H.report(s, boris.token, cellId, { targetKind: "entry", text: "no homework today", reason: "spam" });
    const hl = await H.mod(s, stew.token, "hold", { opId: H.HOLDK("h3"), reportId: rLine.json.id, mode: "line", reason: "spam" });
    L.eq(hl.status, 201, "t51: a line hold is accepted", hl.text);
    L.eq(H.cellOf(await L.day(s.base, boris.token), cellId).entries.some((e) => e.text === "no homework today"), false, "t51: the line hold hides the assertion it named");
    await L.op(s.base, anna.token, cellId, { opId: H.OPK("h6"), kind: "add", text: "no homework today" });
    L.eq(H.cellOf(await L.day(s.base, boris.token), cellId).entries.some((e) => e.text === "no homework today"), false, "t51: the same text re-added stays out");
    await L.op(s.base, anna.token, cellId, { opId: H.OPK("h7"), kind: "add", text: "no homework  today" });
    L.eq(H.cellOf(await L.day(s.base, boris.token), cellId).entries.some((e) => e.text === "no homework  today"), false, "t51: a whitespace variant stays out");
    await L.op(s.base, anna.token, cellId, { opId: H.OPK("h8"), kind: "add", text: "nо homework today" });
    L.eq(H.cellOf(await L.day(s.base, boris.token), cellId).entries.some((e) => e.text === "nо homework today"), false, "t51: a Cyrillic-homoglyph variant stays out");
    await L.op(s.base, anna.token, cellId, { opId: H.OPK("h9"), kind: "add", text: "no homework tomorow" });
    L.eq(H.cellOf(await L.day(s.base, boris.token), cellId).entries.some((e) => e.text === "no homework tomorow"), true, "t51: a different sentence is not covered");
    await L.op(s.base, boris.token, cellId, { opId: H.OPK("h10"), kind: "add", text: "no homework today" });
    L.eq(H.cellOf(await L.day(s.base, boris.token), cellId).entries.some((e) => e.text === "no homework today"), true, "t51: another author's identical line is not covered");

    /* release restores exactly what it suppressed */
    const rel = await H.mod(s, stew2.token, "release", { opId: H.HOLDK("h4"), holdSeq: hl.json.seq });
    L.eq(rel.status, 201, "t51: a different steward releases the hold", rel.text);
    const after = H.cellOf(await L.day(s.base, boris.token), cellId);
    L.eq(after.entries.filter((e) => e.text.toLowerCase().includes("homework")).length, 3, "t51: every covered assertion is back (three distinct texts, five assertions)");
    L.eq((await H.mod(s, stew2.token, "release", { opId: H.HOLDK("h5"), holdSeq: hl.json.seq })).status, 409, "t51: releasing a dead hold is 409 and writes nothing");

    /* self-review */
    const rAnna = await H.report(s, boris.token, cellId, { targetKind: "entry", text: "read p.10", reason: "other" });
    const own = await H.mod(s, stew.token, "hold", { opId: H.HOLDK("h6"), cellId, targets: [bSeq], mode: "assertion", reason: "other" });
    L.check(own.status === 409 || own.status === 200, "t51: holding an already-held assertion is not a new hold", own.status + " " + own.text);

    /* a pupil cannot borrow moderation reach through the stage-1 op route */
    const pupilRelease = await L.op(s.base, anna.token, cellId, { opId: H.OPK("h11"), kind: "retract", targetSeq: hold.json.seq });
    L.eq(pupilRelease.status, 404, "t51: a pupil cannot retract a hold through the homework route");
    L.eq(H.cellOf(await L.day(s.base, boris.token), cellId).held.length, 1, "t51: the hold is still in force");
    const rel2 = await H.mod(s, stew.token, "release", { opId: H.HOLDK("h7"), holdSeq: hold.json.seq });
    L.eq(rel2.status, 201, "t51: the holder may concede");
    const pupilReapply = await L.op(s.base, anna.token, cellId, { opId: H.OPK("h12"), kind: "retract", targetSeq: rel2.json.seq });
    L.eq(pupilReapply.status, 404, "t51: a pupil cannot re-apply a released hold either");
    L.eq(H.cellOf(await L.day(s.base, boris.token), cellId).held.length, 0, "t51: nothing was re-applied");
    const stewardReapply = await L.op(s.base, stew.token, cellId, { opId: H.OPK("h13"), kind: "retract", targetSeq: rel2.json.seq });
    L.eq(stewardReapply.status, 201, "t51: a steward can undo the release, restoring the hold");
    L.eq(H.cellOf(await L.day(s.base, boris.token), cellId).held.length, 1, "t51: undo of the release re-applies the hold");

    /* release never resurrects a line a classmate removed */
    const two = await L.op(s.base, anna.token, cellId, { opId: H.OPK("h14"), kind: "add", text: "chapter 7" });
    const r7 = await H.report(s, boris.token, cellId, { targetKind: "entry", text: "chapter 7", reason: "wrong" });
    const h7 = await H.mod(s, stew.token, "hold", { opId: H.HOLDK("h8"), reportId: r7.json.id, mode: "assertion", reason: "wrong" });
    L.eq(h7.status, 201, "t51: the line is withheld");
    const rm = await L.op(s.base, boris.token, cellId, { opId: H.OPK("h15"), kind: "remove", targets: [two.json.op.seq], text: "chapter 7" });
    L.eq(rm.status, 201, "t51: a classmate removes it as well");
    await H.mod(s, stew.token, "release", { opId: H.HOLDK("h9"), holdSeq: h7.json.seq });
    const c7 = H.cellOf(await L.day(s.base, anna.token), cellId);
    L.eq(c7.entries.some((e) => e.text === "chapter 7"), false, "t51: releasing does not resurrect a removed line");
    L.eq(c7.removed.some((r) => r.text === "chapter 7"), true, "t51: it is listed under removed, with the removal that stands");

    /* stale report: a retract + re-add between the page and the decision */
    const stale = await L.op(s.base, anna.token, cellId, { opId: H.OPK("h16"), kind: "add", text: "stale line" });
    const rStale = await H.report(s, boris.token, cellId, { targetKind: "entry", text: "stale line", reason: "other" });
    await L.op(s.base, anna.token, cellId, { opId: H.OPK("h17"), kind: "retract", targetSeq: stale.json.op.seq });
    await L.op(s.base, anna.token, cellId, { opId: H.OPK("h18"), kind: "add", text: "stale line" });
    const staleHold = await H.mod(s, stew.token, "hold", { opId: H.HOLDK("h10"), reportId: rStale.json.id, mode: "assertion", reason: "other" });
    L.eq(staleHold.status, 409, "t51: a stale report cannot withhold the newer assertion");
    L.eq(staleHold.json.error, "target-gone", "t51: the refusal says the target is gone");
    L.eq(H.cellOf(await L.day(s.base, boris.token), cellId).entries.some((e) => e.text === "stale line"), true, "t51: the re-add stays live");
    L.eq(H.dbOne(s.db, "SELECT COUNT(*) n FROM ops WHERE kind='hold' AND mod_reason='other'").n, 0, "t51: the refused hold wrote no row");

    /* one action can only reach 12 assertions */
    const bulkAuthor = await L.join(s.base, "7A-A", "Bulk Author");
    const many = [];
    for (let i = 0; i < 13; i++) {
      const r = await L.op(s.base, bulkAuthor.token, cellId, { opId: H.OPK("m" + i), kind: "add", text: "bulk line " + i });
      many.push(r.json?.op?.seq);
    }
    L.eq(many.filter((x) => typeof x === "number").length, 13, "t51: thirteen assertions exist for the cap test");
    const big = await H.mod(s, stew.token, "hold", { opId: H.HOLDK("h11"), cellId, targets: many, mode: "assertion", reason: "spam" });
    L.eq(big.status, 400, "t51: one hold naming 13 assertions is refused");
    const nine = await H.mod(s, stew.token, "hold", { opId: H.HOLDK("h12"), cellId, targets: many.slice(0, 9), mode: "assertion", reason: "spam" });
    L.eq(nine.status, 201, "t51: nine is still one action");
    L.eq(nine.json.held, 9, "t51: nine assertions withheld");

    /* idempotency */
    const again = await H.mod(s, stew.token, "hold", { opId: H.HOLDK("h12"), cellId, targets: many.slice(0, 9), mode: "assertion", reason: "spam" });
    L.eq(again.status, 200, "t51: the same opId replays");
    L.eq(H.dbOne(s.db, "SELECT COUNT(*) n FROM ops WHERE op_key=? AND kind='hold'", H.HOLDK("h12")).n, 1, "t51: the replay wrote no second row");
    const diff = await H.mod(s, stew.token, "hold", { opId: H.HOLDK("h12"), cellId, targets: many.slice(0, 5), mode: "assertion", reason: "spam" });
    L.eq(diff.status, 400, "t51: the same opId with a different payload is refused");

    /* the normal busy case: 13 classmates assert the same legitimate line */
    {
      const busy = await L.start({ env: { TD_JOIN_LIMIT: "400" } });
      try {
        const authors = [];
        for (let i = 0; i < 13; i++) authors.push(await L.join(busy.base, "7A-A", "Pupil" + i));
        const stew = await L.join(busy.base, "7A-MOD-A", "Steward Busy");
        const c2 = await H.cellIdOf(busy, authors[0].token, "Algebra");
        for (let i = 0; i < 13; i++) {
          const r = await L.op(busy.base, authors[i].token, c2, { opId: H.OPK("busy" + i), kind: "add", text: "chapter 5 ex 1-4" });
          L.check(r.status === 201, "t51: classmate " + i + " can assert the same line", String(r.status));
        }
        const rep = await H.report(busy, authors[0].token, c2, { targetKind: "entry", text: "chapter 5 ex 1-4", reason: "spam" });
        L.eq(rep.status, 201, "t51: the busy line is reported");
        const page = await H.get(busy, "/reports", stew.token);
        L.check(/Withhold 12 of 13/.test(page.text), "t51: the button says exactly how much it will withhold");
        L.check(!/incl\. re-adds/.test(page.text), "t51: the line-hold button is not offered on a multi-author line");
        L.eq((await H.mod(busy, stew.token, "hold", { opId: H.HOLDK("busy0"), reportId: rep.json.id, mode: "line", reason: "spam" })).status, 400,
          "t51: a LINE hold is refused on a line thirteen classmates wrote (it names one author)");
        const one = await H.mod(busy, stew.token, "hold", { opId: H.HOLDK("busy1"), reportId: rep.json.id, mode: "assertion", reason: "spam" });
        L.eq(one.status, 201, "t51: the review page's own button succeeds on a 13-assertion line", one.text);
        L.eq(one.json.held, 12, "t51: it withholds the first 12, a bounded action");
        L.eq(one.json.remaining, 1, "t51: and reports how many are left");
        L.eq(one.json.truncated, true, "t51: the truncation is explicit, not silent");
        const c1 = H.cellOf(await L.day(busy.base, authors[3].token), c2);
        L.eq(c1.entries[0].heldAssertions, 12, "t51: twelve of thirteen are withheld, the line still stands on one");
        const two = await H.mod(busy, stew.token, "hold", { opId: H.HOLDK("busy2"), reportId: rep.json.id, mode: "assertion", reason: "spam" });
        L.eq(two.status, 201, "t51: pressing again finishes the line");
        L.eq(two.json.held, 1, "t51: one assertion left, one held");
        L.eq(two.json.remaining, 0, "t51: nothing remains");
        const c2v = H.cellOf(await L.day(busy.base, authors[3].token), c2);
        L.eq(c2v.entries.length, 0, "t51: nothing is live any more");
        L.eq(c2v.state, "held", "t51: the state is held");
        L.eq(c2v.held[0].count, 13, "t51: all thirteen assertions are accounted for under held");
        const page2 = await H.get(busy, "/reports", stew.token);
        L.check(/nothing to withhold/i.test(page2.text), "t51: once everything is withheld the page offers only close/release");
      } finally { busy.kill(); await busy.waitExit(); }
    }

    /* an absence claim can be withheld too */
    {
      const abs = await L.start({ env: { TD_JOIN_LIMIT: "300" } });
      try {
        const x = await L.join(abs.base, "7A-A", "Xenia");
        const y = await L.join(abs.base, "7A-A", "Yuri");
        const sw = await L.join(abs.base, "7A-MOD-A", "Steward S");
        const c2 = await H.cellIdOf(abs, x.token, "History");
        const none = await L.op(abs.base, x.token, c2, { opId: H.OPK("ab1"), kind: "none" });
        L.eq(none.status, 201, "t51: an absence claim exists");
        const rep = await H.report(abs, y.token, c2, { targetKind: "absence", targetSeq: none.json.op.seq, reason: "wrong" });
        L.eq(rep.status, 201, "t51: an absence claim can be reported");
        const h = await H.mod(abs, sw.token, "hold", { opId: H.HOLDK("ab1"), reportId: rep.json.id, mode: "assertion", reason: "wrong" });
        L.eq(h.status, 201, "t51: an absence claim can be withheld", h.text);
        const v = H.cellOf(await L.day(abs.base, y.token), c2);
        L.eq(v.absent.length, 0, "t51: the withheld absence claim leaves the answer");
        L.eq(v.held.length, 1, "t51: it is listed under held");
        L.eq(v.held[0].kind, "absence", "t51: with its kind");
        L.eq(v.held[0].text, null, "t51: and no text");
        L.eq(v.state, "held", "t51: nothing is left standing");
        const rel = await H.mod(abs, sw.token, "release", { opId: H.HOLDK("ab2"), holdSeq: h.json.seq });
        L.eq(rel.status, 201, "t51: it can be released");
        const v2 = H.cellOf(await L.day(abs.base, y.token), c2);
        L.eq(v2.absent.length, 1, "t51: the absence claim is back");
        L.eq(v2.state, "none", "t51: and the state returns to none");
      } finally { abs.kill(); await abs.waitExit(); }
    }

    /* state */
    const solo = await L.start({ env: { TD_JOIN_LIMIT: "300" } });
    try {
      const x = await L.join(solo.base, "7A-A", "Xenia");
      const y = await L.join(solo.base, "7A-A", "Yuri");
      const sw = await L.join(solo.base, "7A-MOD-A", "Steward S");
      const c2 = await H.cellIdOf(solo, x.token, "History");
      await L.op(solo.base, x.token, c2, { opId: H.OPK("s1"), kind: "add", text: "only line" });
      const rr = await H.report(solo, y.token, c2, { targetKind: "entry", text: "only line", reason: "unsafe" });
      await H.mod(solo, sw.token, "hold", { opId: H.HOLDK("s1"), reportId: rr.json.id, mode: "assertion", reason: "unsafe" });
      const cv = H.cellOf(await L.day(solo.base, y.token), c2);
      L.eq(cv.state, "held", "t51: with nothing live and something withheld the state is 'held'");
      L.eq(cv.entries.length, 0, "t51: there are no entries");
      const day = (await L.day(solo.base, y.token)).lessons.find((l) => l.cellId === c2);
      L.eq(day.cell.headline.kind, "held", "t51: the headline says 'held', not 'no homework'");
      const html = await H.get(solo, "/day/" + L.TODAY, y.token);
      L.check(/скрыто модератором/i.test(html.text), "t51: the page says something is withheld");
      L.check(!html.text.includes("only line"), "t51: and does not print the sealed line");

      /* closing the notice must never make the hold invisible to review */
      const closed = await H.mod(solo, sw.token, "close", { opId: H.HOLDK("s2"), reportId: rr.json.id, disposition: "handled" });
      L.eq(closed.status, 201, "t51: the notice is closed");
      const q = await H.queue(solo, sw.token);
      L.eq(q.json.cases.length, 0, "t51: no case is waiting any more");
      L.eq((q.json.holds ?? []).length, 1, "t51: the hold is still listed as in force");
      L.eq(q.json.holds[0].unattended, true, "t51: and flagged as having no open notice");
      L.eq(q.json.counts.holdsUnattended, 1, "t51: the count says so too");
      const page = await H.get(solo, "/reports", sw.token);
      L.check(page.text.includes("Withheld right now") && page.text.includes("no open notice"), "t51: the review page shows it with a release button");
      L.eq(H.cellOf(await L.day(solo.base, y.token), c2).state, "held", "t51: closing the notice changed no content");
      const rel = await H.mod(solo, sw.token, "release", { opId: H.HOLDK("s3"), holdSeq: q.json.holds[0].seq });
      L.eq(rel.status, 201, "t51: releasing from the hold list works");
      L.eq(H.cellOf(await L.day(solo.base, y.token), c2).entries.map((e) => e.text), ["only line"], "t51: and the line is back");
    } finally {
      solo.kill(); await solo.waitExit();
    }
  } finally {
    s.kill(); await s.waitExit();
  }
}
