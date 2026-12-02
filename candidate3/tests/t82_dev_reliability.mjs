/** Reliability for candidate C: restart, concurrency, durable budgets, migration. */
import * as A from "./devlib.mjs";
const { L } = A;
const T = A.T;
const OPS_V3 = ["seq","op_key","cell_id","participant_id","kind","text","contradicts","targets","target_seq","at","subject_snapshot","cover_key","cover_author","mod_reason"];

function dumpAll(file) {
  const db = L.openDb(file);
  try {
    const tables = db.prepare("SELECT name FROM sqlite_master WHERE type='table' AND name NOT LIKE 'dev_%' AND name <> 'schema_migrations' ORDER BY name").all().map((r) => r.name);
    const out = {};
    for (const t of tables) {
      const cols = db.prepare("PRAGMA table_info(" + t + ")").all().map((r) => r.name);
      const use = t === "ops" ? OPS_V3.filter((c) => cols.includes(c)) : cols;
      out[t] = db.prepare("SELECT " + use.join(",") + " FROM " + t + " ORDER BY rowid").all().map((r) => ({ ...r }));
    }
    return out;
  } finally { db.close(); }
}

function downgradeToV3(file) {
  const db = L.openDb(file);
  try {
    db.exec("DROP INDEX IF EXISTS ops_origin_id");
    for (const c of ["origin","origin_id","proposal_id","auto_rule_id","adopted_by","adopted_for"]) {
      try { db.exec("ALTER TABLE ops DROP COLUMN " + c); } catch {}
    }
    for (const t of ["dev_budget","dev_audit","dev_events","dev_rule_usage","dev_rules","dev_proposals","dev_tokens","dev_enrollments","dev_clients","dev_policy"]) db.exec("DROP TABLE IF EXISTS " + t);
    db.exec("DROP TABLE IF EXISTS participant_photos; DELETE FROM schema_migrations WHERE version > 3");
  } finally { db.close(); }
}

export async function run() {
  /* ================= persistence across SIGKILL ================= */
  {
    const db = L.tmpDb();
    let s = await A.start({ db });
    const anna = await L.join(s.base, "7A-A", "Anna");
    const key = await A.mint(s, anna, { clientName: "durable app" });
    const cell = (await A.devCell(s, key.secret, "Algebra")).cellId;
    const p = await A.propose(s, key.secret, cell, { opId: "op_dur_0001", kind: "add", text: "durable proposal" });
    L.eq(p.status, 202, "t82: a proposal before the crash");
    const ad = await A.adopt(s, anna, p.json.proposal.id);
    L.eq(ad.status, 303, "t82: an adoption before the crash");
    const revoked = await A.mint(s, anna, { clientName: "to revoke" });
    L.eq((await A.opPost(s, "/api/operator/dev-tokens/" + revoked.token.id + "/revoke", { reason: "before crash" })).status, 200, "t82: a revocation before the crash");
    const auditBefore = A.dbOne(db, "SELECT COUNT(*) n FROM dev_audit").n;
    L.check(auditBefore > 0, "t82: audit rows exist before the crash");
    s.kill("SIGKILL"); await s.waitExit();

    s = await A.start({ db });
    L.eq((await A.dev(s, key.secret, "/api/v1/meta")).status, 200, "t82: the token survives SIGKILL");
    const board = await A.dev(s, key.secret, "/api/v1/cells/" + cell);
    L.check(board.json.cell.entries.some((e) => e.text === "durable proposal"), "t82: the adopted line survives");
    const props = await A.dev(s, key.secret, "/api/v1/proposals");
    L.eq(props.json.proposals.find((x) => x.id === p.json.proposal.id).status, "adopted", "t82: the proposal survives as adopted");
    L.eq((await A.dev(s, revoked.secret, "/api/v1/meta")).status, 401, "t82: the revocation survives SIGKILL");
    L.check(A.dbOne(db, "SELECT COUNT(*) n FROM dev_audit").n >= auditBefore, "t82: the audit survives");
    s.kill(); await s.waitExit();
  }

  /* ================= concurrency ================= */
  {
    const db = L.tmpDb();
    const s = await A.start({ db });
    const anna = await L.join(s.base, "7A-A", "Anna");
    const key = await A.mint(s, anna, { clientName: "concurrent app" });
    const cell = (await A.devCell(s, key.secret, "Algebra")).cellId;
    const same = await Promise.all(Array.from({ length: 8 }, () => A.propose(s, key.secret, cell, { opId: "op_same_0001", kind: "add", text: "one proposal" })));
    L.eq(same.filter((x) => x.status === 202).length, 1, "t82: eight concurrent identical proposals create exactly one row");
    L.eq(same.filter((x) => x.status === 200 && x.json.replayed).length, 7, "t82: ... and seven replays");
    L.eq(A.dbOne(db, "SELECT COUNT(*) n FROM dev_proposals WHERE text = 'one proposal'").n, 1, "t82: one proposal row");
    const distinct = await Promise.all(Array.from({ length: 6 }, (_, i) =>
      A.propose(s, key.secret, cell, { opId: "op_dist_" + i + "_001", kind: "add", text: "proposal " + i })));
    L.eq(distinct.filter((x) => x.status === 202).length, 6, "t82: six distinct concurrent proposals all land");
    L.eq(A.dbOne(db, "SELECT COUNT(*) n FROM dev_proposals").n, 7, "t82: seven proposal rows");

    const first = same.find((x) => x.status === 202).json.proposal.id;
    const both = await Promise.all([A.adopt(s, anna, first), A.adopt(s, anna, first)]);
    L.eq(both.filter((x) => x.status === 303).length, 2, "t82: two concurrent adopt clicks both answer the page");
    L.eq(A.dbOne(db, "SELECT COUNT(*) n FROM ops WHERE proposal_id = ?", first).n, 1, "t82: ... but exactly one op exists");
    L.eq(A.dbOne(db, "SELECT status FROM dev_proposals WHERE id = ?", first).status, "adopted", "t82: the proposal is adopted once");

    /* two processes, one durable budget */
    const s2 = await A.start({ db, env: { TD_PORT: String(s.port) } }).catch(() => null);
    if (s2) { s2.kill(); await s2.waitExit(); }
    const s3 = await A.start({ db });
    const s4 = await A.start({ db });
    await A.opPost(s3, "/api/operator/dev-policy", { read_per_min: 2 });
    const fresh = await A.mint(s3, anna, { clientName: "shared budget app" });
    L.eq((await A.dev(s3, fresh.secret, "/api/v1/dates")).status, 200, "t82: process 3 spends read 1");
    L.eq((await A.dev(s3, fresh.secret, "/api/v1/dates")).status, 200, "t82: ... and read 2");
    L.eq((await A.dev(s4, fresh.secret, "/api/v1/dates")).status, 429, "t82: process 4 sees the same exhausted budget");
    s3.kill(); s4.kill(); await s3.waitExit(); await s4.waitExit();
    s.kill(); await s.waitExit();
  }

  /* ================= rotation grace survives a restart; expiry ================= */
  {
    const db = L.tmpDb();
    let s = await A.start({ db });
    const anna = await L.join(s.base, "7A-A", "Anna");
    const key = await A.mint(s, anna, { clientName: "rotating app" });
    const rot = await A.devPost(s, key.secret, "/api/v1/keys/" + key.token.id + "/rotate", { opId: "op_rot_grace_1", graceSeconds: 60 });
    L.eq(rot.status, 200, "t82: rotate with a grace window");
    s.kill("SIGKILL"); await s.waitExit();
    s = await A.start({ db });
    L.eq((await A.dev(s, key.secret, "/api/v1/meta")).status, 200, "t82: the previous secret is still valid after a crash");
    L.eq((await A.dev(s, rot.json.secret, "/api/v1/meta")).status, 200, "t82: ... and the new one works");

    const ask = await A.enroll(s, (await A.registerClient(s, { name: "expiring app" })));
    const raw = L.openDb(db);
    raw.prepare("UPDATE dev_enrollments SET expires_at = ? WHERE id = ?").run(Date.now() - 1000, ask.json.requestId);
    raw.close();
    const exp = await A.collect(s, ask.json.requestId, ask.json.deviceCode);
    L.eq(exp.status, 410, "t82: an expired enrollment cannot be collected");
    s.kill(); await s.waitExit();
  }

  /* ================= sign-out kills the token ================= */
  {
    const s = await A.start();
    const anna = await L.join(s.base, "7A-A", "Anna");
    const key = await A.mint(s, anna, { clientName: "signout app" });
    L.eq((await A.dev(s, key.secret, "/api/v1/dates")).status, 200, "t82: the token works before sign-out");
    const out = await L.req(s.base, "/signout", { method: "POST", cookie: A.cookieOf(anna), form: { csrf: A.csrfOf(anna) } });
    L.eq(out.status, 303, "t82: the pupil signs out");
    const dead = await A.dev(s, key.secret, "/api/v1/dates");
    L.eq(dead.status, 401, "t82: the token dies with its owner");
    L.eq(dead.json.reason, "subject-revoked", "t82: ... subject-revoked");
    s.kill(); await s.waitExit();
  }

  /* ================= migration: v3 -> v4, nothing rewritten ================= */
  {
    const db = L.tmpDb();
    let s = await A.start({ db });
    const anna = await L.join(s.base, "7A-A", "Anna");
    const steward = await L.join(s.base, "7A-MOD-A", "Steward");
    const cell = (await L.day(s.base, anna.token)).lessons.find((l) => l.subject === "Algebra").cellId;
    L.eq((await L.op(s.base, anna.token, cell, { opId: "op_mig_add_001", kind: "add", text: "before migration" })).status, 201, "t82: a pre-existing human assertion");
    const rep = await L.req(s.base, "/api/cells/" + cell + "/report", { method: "POST", token: anna.token, body: { targetKind: "entry", text: "before migration", reason: "bullying", note: "MIG NOTE" } });
    const hold = await L.req(s.base, "/api/moderation/hold", { method: "POST", token: steward.token, body: { opId: "op_mig_hold_01", reportId: rep.json.id, mode: "assertion", reason: "bullying" } });
    L.eq(hold.status, 201, "t82: a pre-existing hold");
    const wit = await L.req(s.base, "/api/witnesses", { method: "POST", token: steward.token, body: {
      source: "synth", witnessId: "w-mig-1", observedAt: "2026-05-01T10:00:00Z", status: "complete", dates: [T],
      items: [{ itemKey: "i1", date: T, slot: 2, startTime: "09:25", subject: "History", group: "", homework: "official" }],
    } });
    L.eq(wit.status, 201, "t82: a pre-existing official witness");
    const dayBefore = JSON.stringify(await L.day(s.base, anna.token, T));
    s.kill(); await s.waitExit();

    const beforeRows = dumpAll(db);
    downgradeToV3(db);
    L.eq(A.dbOne(db, "SELECT version FROM schema_migrations ORDER BY version DESC LIMIT 1").version, 3, "t82: the fixture is a real v3 file");
    L.eq(A.dbOne(db, "SELECT COUNT(*) n FROM sqlite_master WHERE type='table' AND name LIKE 'dev_%'").n, 0, "t82: ... with no developer tables");

    s = await A.start({ db });
    L.eq(A.dbRows(db, "SELECT version FROM schema_migrations ORDER BY version").map((r) => Number(r.version)), [1, 2, 3, 4, 5], "t82: the upgrade applies v4 and v5");
    const afterRows = dumpAll(db);
    L.eq(JSON.stringify(afterRows), JSON.stringify(beforeRows), "t82: every pre-existing table is row-for-row identical");
    L.eq(A.dbOne(db, "SELECT COUNT(*) n FROM dev_audit").n, 0, "t82: the upgrade invents no audit rows");
    L.eq(A.dbOne(db, "SELECT COUNT(*) n FROM dev_tokens").n, 0, "t82: ... and no tokens");
    L.eq(A.dbOne(db, "SELECT COUNT(*) n FROM ops WHERE origin IS NOT NULL OR proposal_id IS NOT NULL").n, 0, "t82: old rows keep NULL provenance");
    L.eq(JSON.stringify(await L.day(s.base, anna.token, T)), dayBefore, "t82: the browser view is byte-identical");

    const key = await A.mint(s, anna, { clientName: "post-migration app" });
    const got = await A.dev(s, key.secret, "/api/v1/cells/" + cell);
    L.eq(got.status, 200, "t82: the developer API works on the upgraded file");
    L.eq(got.json.cell.entries.find((e) => e.text === "before migration"), undefined, "t82: the pre-existing hold survived");
    const p = await A.propose(s, key.secret, cell, { opId: "op_mig_prop_01", kind: "add", text: "after migration" });
    L.eq(p.status, 202, "t82: ... and a proposal works on it");
    s.kill(); await s.waitExit();
  }
}
