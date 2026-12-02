/** Stage-4 helpers. Same rule as lib.mjs: assertions use HTTP and the SQLite file, never src/. */
import * as L from "./lib.mjs";

export { L };

export const post = (s, path, token, body) => L.req(s.base, path, { method: "POST", token, body });
export const get = (s, path, token) => L.req(s.base, path, { token });
export const report = (s, token, cellId, body) => post(s, "/api/cells/" + cellId + "/report", token, body);
export const mod = (s, token, act, body) => post(s, "/api/moderation/" + act, token, body);
export const queue = (s, token) => get(s, "/api/moderation/queue", token);
export const modlog = (s, token) => get(s, "/api/moderation/log", token);
export const asOf = (s, token, cellId, seq) => get(s, "/api/cells/" + cellId + "/history?asOf=" + seq, token);
export const history = (s, token, cellId) => get(s, "/api/cells/" + cellId + "/history", token);

export function heldOf(view, cellId) {
  const l = view.lessons.find((x) => x.cellId === cellId);
  if (!l) throw new Error("no lesson " + cellId);
  return l.cell;
}
export function cellOf(view, cellId) {
  return heldOf(view, cellId);
}

export async function cellIdOf(s, token, subject, group = "", date = L.TODAY) {
  const v = await L.day(s.base, token, date);
  return L.lessonOf(v, subject, group).cellId;
}

const k = (prefix, n) => prefix + String(n).padStart(10, "0");
export const OPK = (n) => k("op_", n);
export const HOLDK = (n) => k("hold_", n);
export const REPK = (n) => k("rep_", n);

/** Text of a cell as one reader sees it: entries plus whatever held items carry. */
export function readable(view, cellId) {
  const c = cellOf(view, cellId);
  return {
    state: c.state,
    entries: c.entries.map((e) => e.text),
    heldTexts: (c.held ?? []).map((h) => h.text),
    heldCount: (c.held ?? []).length,
    removed: c.removed.map((r) => r.text),
    seq: c.seq,
  };
}

export function stringsIn(value) {
  return JSON.stringify(value);
}

export function dbRows(file, sql, ...args) {
  const db = L.openDb(file);
  try { return db.prepare(sql).all(...args); } finally { db.close(); }
}
export function dbOne(file, sql, ...args) {
  const rows = dbRows(file, sql, ...args);
  return rows[0];
}
