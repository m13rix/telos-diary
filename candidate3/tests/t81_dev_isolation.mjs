/** Isolation, proposals, adoption, rules and containment for candidate C. */
import * as A from "./devlib.mjs";
const { L } = A;
const T = A.T;

export async function run() {
  await A.withServer(async (s) => {
    const anna = await L.join(s.base, "7A-A", "Anna");
    const boris = await L.join(s.base, "7A-B", "Boris");
    const stewardA = await L.join(s.base, "7A-MOD-A", "Steward A");
    const stewardB = await L.join(s.base, "7A-MOD-B", "Steward B");
    const all = await L.join(s.base, "7A-MOD-ALL", "Head Steward");

    const annaKey = await A.mint(s, anna, { clientName: "anna app" });
    const borisKey = await A.mint(s, boris, { clientName: "boris app" });
    const stewKey = await A.mint(s, stewardA, { clientName: "steward app" });

    /* ---------------- a human line, a report, a hold ---------------- */
    const alg = await A.devCell(s, annaKey.secret, "Algebra");
    let r = await L.op(s.base, anna.token, alg.cellId, { opId: "op_anna_0001", kind: "add", text: "ANNA-SECRET-CANARY-991" });
    L.eq(r.status, 201, "t81: the human writes a line");
    const lineSeq = r.json.op.seq;
    const rep = await L.req(s.base, "/api/cells/" + alg.cellId + "/report", {
      method: "POST", token: boris.token,
      body: { targetKind: "entry", text: "ANNA-SECRET-CANARY-991", reason: "bullying", note: "NOTE-CANARY-42" },
    });
    const hold = await L.req(s.base, "/api/moderation/hold", {
      method: "POST", token: stewardA.token,
      body: { opId: "hold_probe_0001", reportId: rep.json.id, mode: "assertion", reason: "personal" },
    });
    L.eq(hold.status, 201, "t81: the human steward holds the line");

    const stewCell = await A.dev(s, stewKey.secret, "/api/v1/cells/" + alg.cellId);
    L.eq(stewCell.status, 200, "t81: the steward's token can read the cell");
    L.eq(stewCell.json.cell.held[0].text, null, "t81: the steward's token does NOT inherit held text");
    L.eq(stewCell.json.cell.held[0].textWithheld, true, "t81: ... it is marked withheld");
    const stewHist = await A.dev(s, stewKey.secret, "/api/v1/cells/" + alg.cellId + "/history");
    L.check(!JSON.stringify(stewHist.json).includes("ANNA-SECRET-CANARY-991"), "t81: the steward's token does not get held text from history");
    L.eq(Object.keys(stewCell.json.cell.held[0].heldBy[0]).sort(), ["at", "mode", "seq"], "t81: heldBy carries no moderator identity or reason");
    for (const bad of ["Steward A", "personal", "bullying", "NOTE-CANARY-42"]) {
      L.check(!JSON.stringify(stewCell.json).includes(bad), "t81: the cell does not mention " + bad);
    }

    const annaCell = await A.dev(s, annaKey.secret, "/api/v1/cells/" + alg.cellId);
    L.eq(annaCell.json.cell.held[0].text, "ANNA-SECRET-CANARY-991", "t81: the author's token sees her own line");
    const borisCell = await A.dev(s, borisKey.secret, "/api/v1/cells/" + alg.cellId);
    L.eq(borisCell.json.cell.held[0].text, null, "t81: a classmate's token does not");
    L.eq(borisCell.json.cell.held[0].textWithheld, true, "t81: ... and is told it is withheld");

    /* ---------------- no official data, no officialState ---------------- */
    const wit = await L.req(s.base, "/api/witnesses", { method: "POST", token: stewardA.token, body: {
      source: "synth-official", witnessId: "w-dev-1", observedAt: "2026-05-01T10:00:00Z", status: "complete", dates: [T],
      items: [{ itemKey: "i1", date: T, slot: 1, startTime: "08:30", subject: "Algebra", group: "", homework: "OFFICIAL TEXT MARKER" }],
    } });
    L.eq(wit.status, 201, "t81: the official diary is imported");
    const surfaces = [
      await A.dev(s, annaKey.secret, "/api/v1/days/" + T),
      await A.dev(s, annaKey.secret, "/api/v1/cells/" + alg.cellId),
      await A.dev(s, annaKey.secret, "/api/v1/cells/" + alg.cellId + "/history"),
      await A.dev(s, annaKey.secret, "/api/v1/timetable"),
      await A.dev(s, annaKey.secret, "/api/v1/meta"),
    ];
    for (const x of surfaces) {
      const j = JSON.stringify(x.json);
      for (const bad of ["OFFICIAL TEXT MARKER", "synth-official", "w-dev-1", "officialState", "\"official\"", "witness", "receipt", "\"basis\""]) {
        L.check(!j.includes(bad), "t81: no API surface contains " + bad);
      }
    }
    const lessonKeys = Object.keys((await A.dev(s, annaKey.secret, "/api/v1/days/" + T)).json.lessons[0]).sort();
    L.check(!lessonKeys.includes("officialState"), "t81: a lesson has no officialState");
    L.check(lessonKeys.every((k) => ["cell","cellId","changedAt","lessonId","slot","startTime","subject","group","canceled","fork","heads","changed"].includes(k)), "t81: a lesson carries only board fields", lessonKeys.join(","));

    /* ---------------- timetable patterns are track-filtered ---------------- */
    const bPat = await L.req(s.base, "/api/timetable", { method: "POST", token: boris.token, body: {
      opId: "op_bpat_0001", kind: "pattern", from: "2026-09-07", to: "2026-09-11", periodDays: 7,
      slots: [{ weekday: 1, startTime: "11:30", subject: "B-TRACK-SECRET-SUBJECT", group: "B" }],
    } });
    L.eq(bPat.status, 201, "t81: a B-track pattern exists");
    const aTt = await A.dev(s, annaKey.secret, "/api/v1/timetable");
    L.check(!JSON.stringify(aTt.json).includes("B-TRACK-SECRET-SUBJECT"), "t81: an A-track token does not see the B pattern");
    const bTt = await A.dev(s, borisKey.secret, "/api/v1/timetable");
    L.check(JSON.stringify(bTt.json).includes("B-TRACK-SECRET-SUBJECT"), "t81: the B-track token does");

    /* ---------------- a proposal is private and does not change the board ---------------- */
    let prop = await A.propose(s, annaKey.secret, alg.cellId, { opId: "op_prop_0001", kind: "add", text: "MACHINE PROPOSAL LINE" });
    L.eq(prop.status, 202, "t81: a proposal is accepted");
    L.eq(prop.json.proposal.status, "pending", "t81: ... and is pending");
    L.eq(prop.json.autoAdopted, false, "t81: ... because no rule is set");
    const propId = prop.json.proposal.id;
    const afterProp = await A.dev(s, annaKey.secret, "/api/v1/cells/" + alg.cellId);
    L.check(!JSON.stringify(afterProp.json).includes("MACHINE PROPOSAL LINE"), "t81: the proposal is not on the board");
    const annaBoard = await L.day(s.base, anna.token);
    L.check(!JSON.stringify(annaBoard).includes("MACHINE PROPOSAL LINE"), "t81: ... nor in the human browser board");
    const ownProps = await A.dev(s, annaKey.secret, "/api/v1/proposals");
    L.eq(ownProps.json.proposals.length, 1, "t81: the token can list its own proposal");
    L.eq(ownProps.json.proposals[0].text, "MACHINE PROPOSAL LINE", "t81: ... with its text");
    const borisProps = await A.dev(s, borisKey.secret, "/api/v1/proposals");
    L.eq(borisProps.json.proposals.length, 0, "t81: another token cannot list it");

    const annaPrograms = await A.browser(s, anna, "/programs");
    L.check(annaPrograms.text.includes("MACHINE PROPOSAL LINE"), "t81: the subject sees the suggestion in /programs");
    const borisPrograms = await A.browser(s, boris, "/programs");
    L.check(!borisPrograms.text.includes("MACHINE PROPOSAL LINE"), "t81: an unrelated classmate does not");
    const stewAPrograms = await A.browser(s, stewardA, "/programs");
    L.check(stewAPrograms.text.includes("MACHINE PROPOSAL LINE"), "t81: the track-A steward can see it");
    const stewBPrograms = await A.browser(s, stewardB, "/programs");
    L.check(stewBPrograms.text.includes("MACHINE PROPOSAL LINE"), "t81: the shared-cell proposal is visible to either track steward");
    L.check(!stewBPrograms.text.includes("data-token='" + annaKey.token.id + "'"), "t81: the track-B steward does not see the Anna token in the register");
    L.check(stewAPrograms.text.includes("data-token='" + annaKey.token.id + "'"), "t81: the track-A steward does see the token that acts for her track");

    /* A proposal on a track-specific cell is cell-scoped: only that track's steward (or all-groups). */
    const engA = await A.devCell(s, annaKey.secret, "English", "A");
    const trackProp = await A.propose(s, annaKey.secret, engA.cellId, { opId: "op_prop_track", kind: "add", text: "A-TRACK-PROPOSAL" });
    const stewA2 = await A.browser(s, stewardA, "/programs");
    const stewB2 = await A.browser(s, stewardB, "/programs");
    L.check(stewA2.text.includes("A-TRACK-PROPOSAL"), "t81: the A-track steward sees an A-cell proposal");
    L.check(!stewB2.text.includes("A-TRACK-PROPOSAL"), "t81: the B-track steward does not see an A-cell proposal");
    L.eq((await A.adopt(s, stewardB, trackProp.json.proposal.id)).status, 404, "t81: the B-track steward cannot adopt an A-cell proposal");
    L.eq((await A.adopt(s, stewardA, trackProp.json.proposal.id)).status, 303, "t81: the A-track steward can adopt it");

    /* ---------------- adoption is a human act with provenance ---------------- */
    const ad = await A.adopt(s, anna, propId);
    L.eq(ad.status, 303, "t81: the subject adopts the proposal");
    const afterAdopt = await A.dev(s, annaKey.secret, "/api/v1/cells/" + alg.cellId);
    const adoptedEntry = afterAdopt.json.cell.entries.find((e) => e.text === "MACHINE PROPOSAL LINE");
    L.check(!!adoptedEntry, "t81: the adopted line is on the board");
    L.eq(adoptedEntry.origins, ["anna app"], "t81: the line is labelled with the program");
    const adoptedProp = await A.dev(s, annaKey.secret, "/api/v1/proposals/" + propId);
    L.eq(adoptedProp.json.proposal.status, "adopted", "t81: the proposal is marked adopted");
    L.check(Number.isInteger(adoptedProp.json.proposal.adoptedOpSeq), "t81: it records the op seq");
    const hist = await A.dev(s, annaKey.secret, "/api/v1/cells/" + alg.cellId + "/history");
    const histLine = hist.json.ops.find((o) => o.seq === adoptedProp.json.proposal.adoptedOpSeq);
    L.eq(histLine.origin, "anna app", "t81: history carries the program label");
    const opRow = A.dbOne(s.db, "SELECT participant_id, adopted_by, adopted_for, proposal_id, origin, origin_id FROM ops WHERE seq = ?", adoptedProp.json.proposal.adoptedOpSeq);
    L.eq(opRow.participant_id, anna.id, "t81: the adopted op is authored by the human");
    L.eq(opRow.adopted_by, anna.id, "t81: ... and records who adopted it");
    L.eq(opRow.adopted_for, anna.id, "t81: ... and who it was adopted for");
    L.eq(opRow.proposal_id, propId, "t81: ... and the proposal id");
    const audit = await A.dev(s, annaKey.secret, "/api/v1/audit");
    L.check(!JSON.stringify(audit.json).includes("MACHINE PROPOSAL LINE"), "t81: the audit has no content");
    L.check(JSON.stringify(audit.json).includes(propId), "t81: but it does record the proposal id");

    /* ---------------- decline leaves the board unchanged ---------------- */
    const p2 = await A.propose(s, annaKey.secret, alg.cellId, { opId: "op_prop_0002", kind: "add", text: "DECLINED CANARY" });
    const dec = await A.decline(s, anna, p2.json.proposal.id);
    L.eq(dec.status, 303, "t81: the subject declines");
    const afterDecline = await A.dev(s, annaKey.secret, "/api/v1/cells/" + alg.cellId);
    L.check(!JSON.stringify(afterDecline.json).includes("DECLINED CANARY"), "t81: the declined line is not on the board");
    L.eq((await A.dev(s, annaKey.secret, "/api/v1/proposals/" + p2.json.proposal.id)).json.proposal.status, "declined", "t81: the proposal is declined");

    /* ---------------- a standing rule is bounded and default-off ---------------- */
    L.eq((await A.dev(s, annaKey.secret, "/api/v1/rules")).json.rule, null, "t81: no rule by default");
    const setRule = await A.setRule(s, anna, annaKey.token.id, { enabled: "1", kind: "add", maxPerDay: "1", days: "1" });
    L.eq(setRule.status, 303, "t81: the human sets a rule");
    const p3 = await A.propose(s, annaKey.secret, alg.cellId, { opId: "op_prop_0003", kind: "add", text: "AUTO ONE" });
    L.eq(p3.status, 201, "t81: the first proposal is auto-adopted");
    L.eq(p3.json.proposal.status, "adopted", "t81: ... status adopted");
    const p4 = await A.propose(s, annaKey.secret, alg.cellId, { opId: "op_prop_0004", kind: "add", text: "AUTO TWO" });
    L.eq(p4.status, 202, "t81: the second is not (daily cap reached)");
    L.eq(p4.json.proposal.status, "pending", "t81: ... it waits for a human");
    const ruleRow = A.dbOne(s.db, "SELECT * FROM dev_rules WHERE token_id = ? AND revoked_at IS NULL", annaKey.token.id);
    L.check(!!ruleRow, "t81: the rule is a row");
    const ruleOff = await A.setRule(s, anna, annaKey.token.id, {});
    L.eq(ruleOff.status, 303, "t81: the human turns the rule off");
    const p5 = await A.propose(s, annaKey.secret, alg.cellId, { opId: "op_prop_0005", kind: "add", text: "AFTER RULE OFF" });
    L.eq(p5.json.proposal.status, "pending", "t81: no rule, no auto-adoption");

    /* A rule may auto-publish the subject's own corrections, never erase another person's words. */
    const borisLine = await L.op(s.base, boris.token, alg.cellId, { opId: "op_boris_foreign", kind: "add", text: "BORIS-FOREIGN-LINE" });
    const ruleKey6 = await A.mint(s, anna, { clientName: "anna rule 6" });
    await A.setRule(s, anna, ruleKey6.token.id, { enabled: "1", kind: "add", maxPerDay: "1", days: "1" });
    const foreign = await A.propose(s, ruleKey6.secret, alg.cellId, { opId: "op_prop_foreign", kind: "retract", targetSeq: borisLine.json.op.seq });
    L.eq(foreign.status, 202, "t81: a retract is not auto-adopted even under a rule");
    L.eq(foreign.json.proposal.status, "pending", "t81: ... it waits for a human");
    L.check(JSON.stringify(await A.dev(s, annaKey.secret, "/api/v1/cells/" + alg.cellId)).includes("BORIS-FOREIGN-LINE"), "t81: Boris's line is still standing");
    L.eq((await A.adopt(s, anna, foreign.json.proposal.id)).status, 303, "t81: an explicit human adoption can still remove it");

    /* ---------------- moderation and official data are not delegable ---------------- */
    const holdSeq = borisCell.json.cell.held[0].heldBy[0].seq;
    const badRetract = await A.propose(s, annaKey.secret, alg.cellId, { opId: "op_prop_hold", kind: "retract", targetSeq: holdSeq });
    L.eq(badRetract.status, 403, "t81: a proposal cannot retract a hold");
    L.eq(badRetract.json.error, "moderation-not-delegable", "t81: ... with the documented refusal");
    const badKind = await A.propose(s, annaKey.secret, alg.cellId, { opId: "op_prop_kind", kind: "hold", text: "x" });
    L.eq(badKind.status, 400, "t81: a proposal cannot be a moderation verb");
    L.eq((await A.dev(s, annaKey.secret, "/api/v1/cells/" + alg.cellId + "/history?asOf=999999")).status, 403, "t81: asOf replay is refused");

    /* ---------------- revoke / kill switch / client disable ---------------- */
    const anna2 = await A.mint(s, anna, { clientName: "anna app 2" });
    L.eq((await A.dev(s, anna2.secret, "/api/v1/meta")).status, 200, "t81: a second token works");
    L.eq((await A.form(s, anna, "/programs/revoke", { tokenId: anna2.token.id })).status, 303, "t81: the subject revokes it");
    const revoked = await A.dev(s, anna2.secret, "/api/v1/meta");
    L.eq(revoked.status, 401, "t81: the revoked token is refused");
    L.eq(revoked.json.reason, "revoked", "t81: ... with a reason only after the secret verified");

    const anna3 = await A.mint(s, anna, { clientName: "anna app 3" });
    L.eq((await A.opPost(s, "/api/operator/dev-tokens/" + anna3.token.id + "/revoke", { reason: "test kill" })).status, 200, "t81: the operator can kill a token");
    L.eq((await A.dev(s, anna3.secret, "/api/v1/meta")).json.reason, "revoked", "t81: the killed token is refused");

    const anna4 = await A.mint(s, anna, { clientName: "anna app 4" });
    L.eq((await A.opPost(s, "/api/operator/dev-clients/" + anna4.client.clientId + "/disable", { reason: "test disable" })).status, 200, "t81: the operator can disable a client");
    L.eq((await A.dev(s, anna4.secret, "/api/v1/meta")).json.reason, "client-disabled", "t81: every token of the client is refused");

    /* ---------------- child attenuation ---------------- */
    const parent = await A.mint(s, boris, { clientName: "boris parent", clientScopes: ["read", "propose", "key:manage"], scopes: ["read", "propose", "key:manage"] });
    const child = await A.devPost(s, parent.secret, "/api/v1/keys", { opId: "op_child_0001", name: "anna child", scopes: ["read"], ttlSeconds: 3600 });
    L.eq(child.status, 201, "t81: a parent can mint a narrower child");
    L.eq(child.json.token.scopes, ["read"], "t81: the child has only read");
    L.eq((await A.dev(s, child.json.secret, "/api/v1/meta")).status, 200, "t81: the child works");
    L.eq((await A.propose(s, child.json.secret, alg.cellId, { opId: "op_child_prop", kind: "add", text: "child" })).status, 403, "t81: the child cannot propose");
    const readOnly = await A.mint(s, boris, { clientName: "boris read only", clientScopes: ["read"], scopes: ["read"] });
    L.eq((await A.devPost(s, readOnly.secret, "/api/v1/keys", { opId: "op_child_bad", name: "anna child 2", scopes: ["read", "propose"] })).status, 403, "t81: a child cannot add a verb its parent lacks");
    L.eq((await A.devPost(s, parent.secret, "/api/v1/keys", { opId: "op_child_ok", name: "anna child 3", scopes: ["read", "propose"], ttlSeconds: 3600 })).status, 201, "t81: a child may use a subset of the parent's verbs");
    L.eq((await A.devPost(s, parent.secret, "/api/v1/keys/" + parent.token.id + "/revoke", { opId: "op_parent_revoke" })).status, 200, "t81: the parent revokes itself");
    L.eq((await A.dev(s, child.json.secret, "/api/v1/meta")).json.reason, "ancestor-revoked", "t81: the child dies with its parent");

    /* ---------------- frozen membership: a token does not grow ---------------- */
    const before = await A.dev(s, annaKey.secret, "/api/v1/days/" + T);
    await L.join(s.base, "7A-INF-B", "Anna2");
    const after = await A.dev(s, annaKey.secret, "/api/v1/days/" + T);
    L.eq(after.json.lessons.filter((l) => l.subject === "Informatics" && l.group === "B").length, 0, "t81: a token does not grow into a track joined later");
    L.eq(before.json.lessons.length, after.json.lessons.length, "t81: ... the day view is unchanged");
  });
}
