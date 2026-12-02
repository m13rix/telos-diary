import crypto from "node:crypto";
import * as L from "./lib.mjs";
import * as H from "./lib4.mjs";

const XSS = [
  "<script>alert('x')</script>",
  "\"><img src=x onerror=alert(1)>",
  "<svg/onload=alert(1)>",
  "javascript:alert(1)",
  "</textarea><script>alert(1)</script>",
  "'><b onmouseover=alert(1)>x</b>",
];

const csrfFor = (token) => crypto.createHash("sha256").update("td3:csrf:" + token).digest("hex").slice(0, 32);

export async function run() {
  /* ---------------- stored XSS on every HTML surface ---------------- */
  {
    const s = await L.start({ env: { TD_JOIN_LIMIT: "300", TD_MOD_LIMIT: "100" } });
    try {
      const anna = await L.join(s.base, "7A-A", "Anna <b>");
      const boris = await L.join(s.base, "7A-A", "Boris");
      const stew = await L.join(s.base, "7A-MOD-A", "Steward </td>");
      const cellId = await H.cellIdOf(s, anna.token, "Algebra");
      const payloads = [];
      for (let i = 0; i < XSS.length; i++) {
        const r = await L.op(s.base, anna.token, cellId, { opId: H.OPK("x" + i), kind: "add", text: XSS[i] });
        L.eq(r.status, 201, "t54: markup is stored as text, not refused (" + i + ")");
        payloads.push(XSS[i]);
        const rep = await H.report(s, boris.token, cellId, { targetKind: "entry", text: XSS[i], reason: "other", note: XSS[i] });
        L.eq(rep.status, 201, "t54: a report note may contain markup (" + i + ")");
      }
      const q = await H.queue(s, stew.token);
      L.eq(q.status, 200, "t54: the steward reads the queue");
      const reportId = q.json.cases[0].reports[0].id;
      const held = await H.mod(s, stew.token, "hold", { opId: H.HOLDK("x1"), reportId, mode: "assertion", reason: "other", note: XSS[0] });
      L.eq(held.status, 201, "t54: a steward note may contain markup");

      const surfaces = [
        ["day", "/day/" + L.TODAY, stew.token],
        ["reports", "/reports", stew.token],
        ["mine", "/reports/mine", boris.token],
        ["history", "/c/" + cellId + "/history", stew.token],
        ["cellcard", "/day/" + L.TODAY + "?card=" + cellId, stew.token],
      ];
      for (const [name, path, token] of surfaces) {
        const r = await H.get(s, path, token);
        L.eq(r.status, 200, "t54: " + name + " renders");
        // Full pages allow exactly the known static scripts; card fragments allow none. A line,
        // note or name must never add executable markup or an event-handler attribute.
        L.eq((r.text.match(/<script[^>]*>/gi) ?? []).map(s => s.toLowerCase()),
          name === "cellcard" ? [] : ["<script src='/static/app.js?v=files1' defer>", "<script src='/static/diary-auto.js?v=auto2' defer>"],
          "t54: " + name + " contains only its expected static application scripts");
        L.check(!/<img|<svg|<iframe|<object|<embed/i.test(r.text.replace(/<svg class='icon' aria-hidden='true' focusable='false'[\s\S]*?<\/svg>/g, "")), "t54: " + name + " contains no injected element");
        // Attribute *values* are ignored on purpose: a payload quoted inside value='…' is data, not
        // markup. Only a real attribute name can execute.
        const tags = (r.text.match(/<[a-z][^>]*>/gi) ?? [])
          .map((t) => t.replace(/='[^']*'/g, "=''").replace(/="[^"]*"/g, '=""'));
        const events = tags.flatMap((t) => [...t.matchAll(/\s(on[a-z]+)\s*=/gi)].map((m) => m[1]));
        L.eq(events, [], "t54: " + name + " has no event-handler attribute in any tag");
        L.check(!/href\s*=\s*['"]?\s*javascript:/i.test(r.text), "t54: " + name + " has no javascript: link");
      }
      const reportsHtml = (await H.get(s, "/reports", stew.token)).text;
      L.check(reportsHtml.includes("&lt;script&gt;"), "t54: the payload is escaped and still visible to the steward");
      const dayHtml = (await H.get(s, "/day/" + L.TODAY, anna.token)).text;
      L.check(dayHtml.includes("&lt;script&gt;") || dayHtml.includes("&lt;b&gt;"), "t54: escaped markup is what the class reads");

      /* reporting a line you cannot read is not an existence oracle */
      {
        const oracle = await L.start({ env: { TD_JOIN_LIMIT: "300" } });
        try {
          const x = await L.join(oracle.base, "7A-A", "Xenia");
          const y = await L.join(oracle.base, "7A-A", "Yuri");
          const z = await L.join(oracle.base, "7A-A", "Zoe");
          const sw = await L.join(oracle.base, "7A-MOD-A", "Steward Z");
          const c2 = await H.cellIdOf(oracle, x.token, "Algebra");
          await L.op(oracle.base, x.token, c2, { opId: H.OPK("or1"), kind: "add", text: "SECRET-SEALED-LINE" });
          const rp = await H.report(oracle, y.token, c2, { targetKind: "entry", text: "SECRET-SEALED-LINE", reason: "unsafe" });
          const hh = await H.mod(oracle, sw.token, "hold", { opId: H.HOLDK("or1"), reportId: rp.json.id, mode: "assertion", reason: "unsafe" });
          L.eq(hh.status, 201, "t54: the line is withheld");
          const guess = await H.report(oracle, z.token, c2, { targetKind: "entry", text: "SECRET-SEALED-LINE", reason: "other" });
          const miss = await H.report(oracle, z.token, c2, { targetKind: "entry", text: "NOT-A-REAL-LINE-AT-ALL", reason: "other" });
          L.eq(guess.status, 400, "t54: guessing a sealed line's text is refused, not accepted");
          L.eq(guess.json.error, miss.json.error, "t54: the refusal is indistinguishable from a line that does not exist");
          L.eq(H.dbOne(oracle.db, "SELECT COUNT(*) n FROM reports").n, 1, "t54: the guess wrote no report");
          const author = await H.report(oracle, x.token, c2, { targetKind: "entry", text: "SECRET-SEALED-LINE", reason: "wrong" });
          L.eq(author.status, 201, "t54: the author, who can read her own line, can still report it");
        } finally { oracle.kill(); await oracle.waitExit(); }
      }

      /* a sealed line is absent, not escaped, for a classmate */
      const sealedText = "SEALED-XSS-<script>alert(9)</script>";
      const a2 = await L.op(s.base, anna.token, cellId, { opId: H.OPK("xx1"), kind: "add", text: sealedText });
      L.eq(a2.status, 201, "t54: the sealed line exists");
      const r2 = await H.report(s, boris.token, cellId, { targetKind: "entry", text: sealedText, reason: "unsafe" });
      const h2 = await H.mod(s, stew.token, "hold", { opId: H.HOLDK("xx1"), reportId: r2.json.id, mode: "assertion", reason: "unsafe" });
      L.eq(h2.status, 201, "t54: it is withheld");
      const mate = (await H.get(s, "/day/" + L.TODAY, boris.token)).text;
      L.check(!mate.includes("SEALED-XSS"), "t54: the classmate page carries no form of the sealed line");
      L.check(!mate.includes("alert(9)"), "t54: not even escaped");
      const st = (await H.get(s, "/day/" + L.TODAY, stew.token)).text;
      L.check(st.includes("&lt;script&gt;alert(9)"), "t54: the steward reads it escaped");
    } finally { s.kill(); await s.waitExit(); }
  }

  /* ---------------- legitimate unusual assignments are never auto-rejected ---------------- */
  {
    const s = await L.start({ env: { TD_JOIN_LIMIT: "300" } });
    try {
      const anna = await L.join(s.base, "7A-A", "Anna");
      const cellId = await H.cellIdOf(s, anna.token, "Algebra");
      const unusual = [
        "Домашнее задание: с. 42 № 3, письменно",
        "📚 read p.10 ✏️ then 3 exercises ✅",
        "https://example.org/task/42?ref=diary",
        "<b>bold</b> & <i>italic</i> — literal markup, not formatting",
        "ｐ．４２ ｅｘ．３",
        "y = x^2 + 2x - 3; find the vertex (проверьте знак)",
        "a".repeat(400),
        "no homework — we finished it in class!",
        "«Война и мир», т. 2, ч. 3, гл. 1–4 (пересказ)",
      ];
      for (let i = 0; i < unusual.length; i++) {
        const r = await L.op(s.base, anna.token, cellId, { opId: H.OPK("u" + i), kind: "add", text: unusual[i] });
        L.eq(r.status, 201, "t54: unusual but legitimate line " + i + " is accepted");
        L.eq(r.json.op.text, unusual[i].trim(), "t54: line " + i + " is stored exactly as written (normalised, not rewritten)");
      }
      const view = H.cellOf(await L.day(s.base, anna.token), cellId);
      L.eq(view.held.length, 0, "t54: nothing was automatically withheld");
      L.check(view.entries.length >= unusual.length, "t54: every unusual line stands", String(view.entries.length));
      L.eq(view.state, "text", "t54: the board is normal");
      const html = (await H.get(s, "/day/" + L.TODAY, anna.token)).text;
      L.check(html.includes("📚 read p.10"), "t54: an emoji line renders");
      L.check(html.includes("ｐ．４２"), "t54: a fullwidth line renders as typed");
      L.check(!html.includes("<b>bold</b>"), "t54: literal markup is escaped, not executed");
      L.eq(H.dbOne(s.db, "SELECT COUNT(*) n FROM ops WHERE kind='hold'").n, 0, "t54: no hold was created by any of it");
    } finally { s.kill(); await s.waitExit(); }
  }

  /* ---------------- the report channel cannot be borrowed to moderate ---------------- */
  {
    const s = await L.start({ env: { TD_JOIN_LIMIT: "300", TD_MOD_LIMIT: "2" } });
    try {
      const anna = await L.join(s.base, "7A-A", "Anna");
      const boris = await L.join(s.base, "7A-A", "Boris");
      const stew = await L.join(s.base, "7A-MOD-A", "Steward");
      const cellId = await H.cellIdOf(s, anna.token, "Algebra");
      for (let i = 0; i < 5; i++) await L.op(s.base, anna.token, cellId, { opId: H.OPK("d" + i), kind: "add", text: "line " + i });
      const rep = await H.report(s, boris.token, cellId, { targetKind: "entry", text: "line 0", reason: "other" });
      const h1 = await H.mod(s, stew.token, "hold", { opId: H.HOLDK("d1"), reportId: rep.json.id, mode: "assertion", reason: "other" });
      L.eq(h1.status, 201, "t54: the first steward action passes");
      const h2 = await H.mod(s, stew.token, "hold", { opId: H.HOLDK("d2"), cellId, targets: [1, 2], mode: "assertion", reason: "other" });
      L.check(h2.status === 400 || h2.status === 201, "t54: the second action is answered", h2.status + " " + h2.text);
      const h3 = await H.mod(s, stew.token, "hold", { opId: H.HOLDK("d3"), cellId, targets: [3], mode: "assertion", reason: "other" });
      L.eq(h3.status, 429, "t54: the steward action budget is enforced from the database");
      L.eq(H.dbOne(s.db, "SELECT COUNT(*) n FROM ops WHERE kind='hold'").n, h2.status === 201 ? 2 : 1, "t54: a rate-limited action writes no row");

      /* the batch route is the same writer, so the same guard applies */
      const batch = await L.req(s.base, "/api/ops", {
        method: "POST", token: anna.token,
        body: { ops: [{ cellId, opId: H.OPK("bat1"), kind: "retract", targetSeq: h1.json.seq }] },
      });
      L.eq(batch.status, 200, "t54: the batch route answers");
      L.eq(batch.json.results[0].status, 404, "t54: a pupil cannot retract a hold through the batch route either");
      L.eq(H.cellOf(await L.day(s.base, boris.token), cellId).held.length >= 1, true, "t54: the hold survived the batch attempt");

      /* CSRF on the no-JS forms */
      const cookie = "td_session=" + boris.token;
      const csrf = csrfFor(boris.token);
      const noCsrf = await L.req(s.base, "/c/" + cellId + "/report", {
        method: "POST", cookie,
        form: { targetKind: "entry", text: "line 1", reason: "other" },
      });
      L.eq(noCsrf.status, 403, "t54: the report form without a CSRF token is 403");
      const withCsrf = await L.req(s.base, "/c/" + cellId + "/report", {
        method: "POST", cookie,
        form: { csrf, targetKind: "entry", text: "line 1", reason: "other" },
      });
      L.eq(withCsrf.status, 303, "t54: the report form works without JavaScript");
      L.check(String(withCsrf.location).startsWith("/day/"), "t54: it redirects back to the day", withCsrf.location);

      const stCookie = "td_session=" + stew.token;
      const stCsrf = csrfFor(stew.token);
      const holdNoCsrf = await L.req(s.base, "/reports/hold", { method: "POST", cookie: stCookie, form: { reportId: rep.json.id, mode: "line", reason: "other", opId: H.HOLDK("f1") } });
      L.eq(holdNoCsrf.status, 403, "t54: the hold form without a CSRF token is 403");
      L.eq(H.dbOne(s.db, "SELECT COUNT(*) n FROM ops WHERE op_key=?", H.HOLDK("f1")).n, 0, "t54: the refused form wrote nothing");

      /* IDOR on the private verbs */
      const other = await L.join(s.base, "7B-A", "Other");
      L.eq((await H.mod(s, other.token, "close", { opId: H.HOLDK("i1"), reportId: rep.json.id, disposition: "no-action" })).status, 404, "t54: a pupil of another class cannot close a report");
      L.eq((await H.mod(s, stew.token, "close", { opId: H.HOLDK("i2"), reportId: 999999, disposition: "no-action" })).status, 404, "t54: a guessed report id is 404");
      L.eq((await H.get(s, "/api/reports/999999/withdraw", boris.token)).status, 404, "t54: the withdraw route is POST only");
      const bigNote = await H.report(s, boris.token, cellId, { targetKind: "entry", text: "line 2", reason: "other", note: "z".repeat(300000) });
      L.check([400, 413, 429].includes(bigNote.status), "t54: an enormous note is refused, not stored", String(bigNote.status));
    } finally { s.kill(); await s.waitExit(); }
  }

  /* ---------------- no-JS moderation forms, end to end ---------------- */
  {
    const s = await L.start({ env: { TD_JOIN_LIMIT: "300" } });
    try {
      const anna = await L.join(s.base, "7A-A", "Anna");
      const boris = await L.join(s.base, "7A-A", "Boris");
      const stew = await L.join(s.base, "7A-MOD-A", "Steward");
      const cellId = await H.cellIdOf(s, anna.token, "Algebra");
      await L.op(s.base, anna.token, cellId, { opId: H.OPK("n1"), kind: "add", text: "form line" });
      const r = await H.report(s, boris.token, cellId, { targetKind: "entry", text: "form line", reason: "bullying" });
      const stCookie = "td_session=" + stew.token;
      const stCsrf = csrfFor(stew.token);
      const page = await L.req(s.base, "/reports", { cookie: stCookie });
      L.eq(page.status, 200, "t54: the review page works with a cookie session only");
      L.check(page.text.includes("action='/reports/hold'"), "t54: the page offers a plain form, not only JavaScript");
      const holdForm = await L.req(s.base, "/reports/hold", {
        method: "POST", cookie: stCookie,
        form: { csrf: stCsrf, reportId: r.json.id, mode: "assertion", reason: "bullying", opId: H.HOLDK("f2") },
      });
      L.eq(holdForm.status, 303, "t54: the plain hold form is accepted");
      L.eq(String(holdForm.location), "/reports?m=held", "t54: and reports success in the redirect");
      L.eq(H.cellOf(await L.day(s.base, boris.token), cellId).held.length, 1, "t54: the line is withheld without any JavaScript");
      const holdSeq = H.dbOne(s.db, "SELECT seq FROM ops WHERE kind='hold'").seq;
      const relForm = await L.req(s.base, "/reports/release", {
        method: "POST", cookie: stCookie,
        form: { csrf: stCsrf, holdSeq: String(holdSeq), opId: H.HOLDK("f3") },
      });
      L.eq(relForm.status, 303, "t54: the plain release form is accepted");
      L.eq(H.cellOf(await L.day(s.base, boris.token), cellId).held.length, 0, "t54: and the line is back");
      const closeForm = await L.req(s.base, "/reports/close", {
        method: "POST", cookie: stCookie,
        form: { csrf: stCsrf, reportId: String(r.json.id), disposition: "handled", opId: H.HOLDK("f4") },
      });
      L.eq(closeForm.status, 303, "t54: the plain close form is accepted");
      L.eq(String(closeForm.location), "/reports?m=closed", "t54: and reports it closed");
      const page2 = await L.req(s.base, "/reports", { cookie: stCookie });
      L.check(!page2.text.includes("form line"), "t54: a closed case leaves the queue", page2.text.slice(0, 200));
      const minePage = await L.req(s.base, "/reports/mine", { cookie: "td_session=" + boris.token });
      L.eq(minePage.status, 200, "t54: the reporter's own page works without JavaScript");
      L.check(/handled|closed/.test(minePage.text), "t54: the reporter sees a coarse outcome");
    } finally { s.kill(); await s.waitExit(); }
  }
}
