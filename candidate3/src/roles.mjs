import { now } from "./util.mjs";

/**
 * A role is a fact, not a boolean column.
 *
 *   latest role_events row for (class, participant, role) wins: grant | revoke
 *
 * Append-only, so "who was a steward when this hold was placed" is answerable, revocation is an event
 * rather than a silent overwrite, and a lost credential loses no evidence. A role adds **no read
 * scope**: being a steward only permits the three moderation effects on things you can already read
 * (see STAGE4_CONTRACT.md §0).
 */
export const STEWARD = "steward";

export function latestRole(db, classId, participantId, role = STEWARD) {
  try {
    return db.prepare(
      "SELECT * FROM role_events WHERE class_id = ? AND participant_id = ? AND role = ? ORDER BY seq DESC LIMIT 1"
    ).get(classId, participantId, role) ?? null;
  } catch {
    // The private role ledger is unreadable. A role is a private fact about authority, so the safe
    // failure is "nobody is a steward right now": the board keeps rendering and the moderation
    // surface answers 404 (fail closed). Reach does not depend on this table — holds are ops — so no
    // withheld line is republished by the outage.
    return null;
  }
}

export function roleOf(db, p, role = STEWARD) {
  if (!p) return null;
  const row = latestRole(db, p.class_id ?? p.classId, p.id ?? p.participantId, role);
  return row ? row.kind : null;
}

export function isSteward(db, p) {
  return roleOf(db, p) === "grant";
}

/** Every (participant, scope) that currently holds the steward role in a class. */
export function stewardsOf(db, classId) {
  const rows = db.prepare(
    "SELECT r.participant_id, r.kind, r.at, pt.name FROM role_events r " +
    "JOIN participants pt ON pt.id = r.participant_id " +
    "WHERE r.class_id = ? AND r.role = ? AND r.seq IN (" +
    "  SELECT MAX(seq) FROM role_events WHERE class_id = ? AND role = ? GROUP BY participant_id" +
    ") ORDER BY pt.name"
  ).all(classId, STEWARD, classId, STEWARD);
  const live = rows.filter((r) => r.kind === "grant");
  return live.map((r) => ({
    participantId: r.participant_id,
    name: r.name,
    at: r.at,
    memberships: db.prepare("SELECT subject, group_key AS \"group\" FROM memberships WHERE participant_id = ? ORDER BY subject")
      .all(r.participant_id),
  }));
}

/**
 * One role event. `actor` is a string: a participant id, or "operator" for the break-glass route.
 * (actor, op_key) is unique, so a retried request is a replay, not a second event.
 */
export function applyRoleEvent(db, { classId, participantId, role = STEWARD, kind, actor, reason = null, opKey }) {
  if (kind !== "grant" && kind !== "revoke") return { status: 400, error: "bad-kind" };
  if (!/^[A-Za-z0-9_-]{8,64}$/.test(String(opKey ?? ""))) return { status: 400, error: "bad-op-id" };
  const cls = db.prepare("SELECT id FROM classes WHERE id = ?").get(classId);
  if (!cls) return { status: 404, error: "not-found" };
  const who = db.prepare("SELECT id, class_id FROM participants WHERE id = ?").get(participantId);
  if (!who || who.class_id !== classId) return { status: 404, error: "not-found" };

  const prior = db.prepare("SELECT * FROM role_events WHERE actor = ? AND op_key = ?").get(actor, opKey);
  if (prior) {
    const same = prior.class_id === classId && prior.participant_id === participantId &&
      prior.kind === kind && prior.role === role;
    if (!same) return { status: 400, error: "op-id-reused-with-different-payload" };
    return { status: 200, replayed: true, seq: prior.seq, role, kind, participantId };
  }

  db.exec("BEGIN IMMEDIATE");
  let seq;
  try {
    const r = db.prepare(
      "INSERT INTO role_events(class_id, participant_id, role, kind, actor, reason, at, op_key) VALUES(?,?,?,?,?,?,?,?)"
    ).run(classId, participantId, role, kind, actor, String(reason ?? "").slice(0, 200) || null, now(), opKey);
    seq = Number(r.lastInsertRowid);
    db.exec("COMMIT");
  } catch (e) {
    try { db.exec("ROLLBACK"); } catch {}
    const again = db.prepare("SELECT * FROM role_events WHERE actor = ? AND op_key = ?").get(actor, opKey);
    if (again) return { status: 200, replayed: true, seq: again.seq, role, kind, participantId };
    throw e;
  }
  return { status: 201, seq, role, kind, participantId };
}

/** Grant once, from a steward join code: idempotent, so re-joining is not a second promotion. */
export function grantFromCode(db, participant, classId) {
  const last = latestRole(db, classId, participant.id);
  if (last && last.kind === "grant") return { changed: false };
  const opKey = "join" + String(participant.id).replace(/[^A-Za-z0-9_-]/g, "").slice(-24);
  return applyRoleEvent(db, {
    classId, participantId: participant.id, kind: "grant", actor: "join-code", reason: "steward join code", opKey,
  });
}

export function rolesForClass(db, classId) {
  const rows = db.prepare(
    "SELECT r.participant_id, r.kind, r.at, r.actor, r.reason, pt.name FROM role_events r " +
    "JOIN participants pt ON pt.id = r.participant_id WHERE r.class_id = ? AND r.role = ? ORDER BY r.seq DESC"
  ).all(classId, STEWARD);
  const seen = new Set();
  const out = [];
  for (const r of rows) {
    if (seen.has(r.participant_id)) continue;
    seen.add(r.participant_id);
    out.push({
      participantId: r.participant_id, name: r.name, role: STEWARD,
      kind: r.kind, at: r.at, actor: r.actor, reason: r.reason,
    });
  }
  return out;
}
