import * as L from "./lib.mjs";
import * as H from "./lib4.mjs";

/**
 * The private material of moderation — the reporter's note, the steward's note, the report id and the
 * reporter's name — must appear on NO surface a pupil can reach, and must appear on the steward's own
 * review surface. This is the seam where both other candidates had a leak in this round, so it is
 * scanned surface by surface rather than argued about.
 */
const REPORTER_NOTE = "REPNOTE-9f3a-secret-do-not-print";
const STEWARD_NOTE = "MODNOTE-9f3a-secret-do-not-print";
const LINE = "NOTESCAN-LINE-9f3a";

export async function run() {
  const s = await L.start({ env: { TD_JOIN_LIMIT: "300", TD_OPERATOR_TOKEN: "op" } });
  try {
    const anna = await L.join(s.base, "7A-A", "Anna");
    const boris = await L.join(s.base, "7A-A", "Boris");
    const stew = await L.join(s.base, "7A-MOD-A", "Steward Nine");
    const cellId = await H.cellIdOf(s, anna.token, "Algebra");
    await L.op(s.base, anna.token, cellId, { opId: H.OPK("ns1"), kind: "add", text: LINE });
    const rep = await H.report(s, boris.token, cellId, { targetKind: "entry", text: LINE, reason: "bullying", note: REPORTER_NOTE });
    L.eq(rep.status, 201, "t55: the report is filed");
    const hold = await H.mod(s, stew.token, "hold", { opId: H.HOLDK("ns1"), reportId: rep.json.id, mode: "assertion", reason: "bullying", note: STEWARD_NOTE });
    L.eq(hold.status, 201, "t55: the hold is placed with a private steward note");
    L.eq(H.dbOne(s.db, "SELECT COUNT(*) n FROM mod_notes WHERE note IS NOT NULL").n, 1, "t55: the steward note is stored outside the log");
    L.eq(H.dbOne(s.db, "SELECT COUNT(*) n FROM ops WHERE text LIKE '%MODNOTE%'").n, 0, "t55: no log row carries the steward note");
    L.eq(H.dbOne(s.db, "SELECT COUNT(*) n FROM ops WHERE text LIKE '%REPNOTE%'").n, 0, "t55: no log row carries the reporter note");
    L.eq(H.dbOne(s.db, "SELECT COUNT(*) n FROM ops WHERE kind='hold' AND (text IS NOT NULL)").n, 0, "t55: a hold row carries no text at all");

    const SECRETS = [REPORTER_NOTE, STEWARD_NOTE];
    const surfaces = [
      ["day json (pupil)", "/api/day/" + L.TODAY, boris.token],
      ["day json (author)", "/api/day/" + L.TODAY, anna.token],
      ["day html (pupil)", "/day/" + L.TODAY, boris.token],
      ["day html (author)", "/day/" + L.TODAY, anna.token],
      ["card fragment", "/day/" + L.TODAY + "?card=" + cellId, boris.token],
      ["cell api", "/api/cells/" + cellId, boris.token],
      ["cell history json", "/api/cells/" + cellId + "/history", boris.token],
      ["cell history html", "/c/" + cellId + "/history", boris.token],
      ["timetable html", "/timetable", boris.token],
      ["patterns api", "/api/patterns", boris.token],
      ["timetable history", "/api/timetable/history", boris.token],
      ["witness review api", "/api/review", boris.token],
      ["witness review html", "/review", boris.token],
      ["witnesses api", "/api/witnesses", boris.token],
      ["import html", "/import", boris.token],
      ["my reports json", "/api/reports/mine", boris.token],
      ["my reports html", "/reports/mine", boris.token],
      ["review page", "/reports", boris.token],
    ];
    for (const [name, path, token] of surfaces) {
      const r = await H.get(s, path, token);
      const leak = SECRETS.filter((x) => r.text.includes(x));
      L.eq(leak, [], "t55: " + name + " leaks no private note (" + r.status + ")");
    }

    /* the steward's own surfaces must show them, or the notes are useless */
    const q = await H.get(s, "/api/moderation/queue", stew.token);
    L.check(q.text.includes(REPORTER_NOTE), "t55: the steward's queue shows the reporter's note");
    const page = await H.get(s, "/reports", stew.token);
    L.check(page.text.includes(REPORTER_NOTE), "t55: the review page shows the reporter's note (escaped)");
    const log = await H.get(s, "/api/moderation/log", stew.token);
    L.eq(log.status, 200, "t55: the steward reads the log");

    /* the operator is not a steward: coverage must carry no note and no reporter */
    const cov = await L.req(s.base, "/api/operator/coverage?classId=7a", { headers: { "x-operator-token": "op" } });
    L.eq(cov.status, 200, "t55: the operator reads coverage");
    L.eq(SECRETS.filter((x) => cov.text.includes(x)), [], "t55: operator coverage carries no private note");
    L.check(!cov.text.includes("Boris"), "t55: operator coverage carries no reporter name");

    /* the report id must not be a pupil-visible handle either */
    const dayText = (await H.get(s, "/api/day/" + L.TODAY, boris.token)).text;
    L.check(!/"reportId"\s*:/.test(dayText), "t55: no reportId key in a pupil payload");
    L.check(!/"(reporter|reportedBy|reportReason)"\s*:/.test(dayText), "t55: no reporter field in a pupil payload");
  } finally {
    s.kill(); await s.waitExit();
  }
}
