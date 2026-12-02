/** Harness for candidate C. HTTP + SQLite only; imports only csrfFor and the migration helper. */
import net from "node:net";
import * as L from "./lib.mjs";
import { csrfFor } from "../src/util.mjs";

export { L };
export const OP_TOKEN = "op_devc_test_0123456789abcdef";
export const T = "2026-03-02";

export const start = (opts = {}) => L.start({
  ...opts,
  env: { TD_OPERATOR_TOKEN: OP_TOKEN, TD_JOIN_LIMIT: "500", TD_RATE_LIMIT: "5000", ...(opts.env || {}) },
});

export const cookieOf = (p) => "td_session=" + p.token;
export const csrfOf = (p) => csrfFor(p.token);
export const opPost = (s, path, body) => L.req(s.base, path, { method: "POST", headers: { "x-operator-token": OP_TOKEN }, body });
export const opGet = (s, path) => L.req(s.base, path, { headers: { "x-operator-token": OP_TOKEN } });
export const browser = (s, p, path) => L.req(s.base, path, { cookie: cookieOf(p) });
export const form = (s, p, path, body) => L.req(s.base, path, { method: "POST", cookie: cookieOf(p), form: { csrf: csrfOf(p), ...body } });

export async function registerClient(s, { name = "Test program", scopes = ["read", "propose"] } = {}) {
  const r = await opPost(s, "/api/operator/dev-clients", { name, scopes });
  if (r.status !== 201) throw new Error("client registration failed " + r.status + " " + r.text);
  return r.json;
}

export const enroll = (s, client, body = {}) =>
  L.req(s.base, "/api/v1/enroll", { method: "POST", body: { clientId: client.clientId, clientSecret: client.clientSecret, scopes: ["read", "propose"], ttlSeconds: 3600, ...body } });

export const preview = (s, who, code) => form(s, who, "/connect", { code });
export const decide = (s, who, code, decision = "approve") => form(s, who, "/connect/decide", { code, decision });
export const collect = (s, requestId, deviceCode) =>
  L.req(s.base, "/api/v1/enroll/token", { method: "POST", body: { requestId, deviceCode } });

export async function mint(s, who, opts = {}) {
  const client = opts.client ?? await registerClient(s, { name: opts.clientName ?? (who.name + " app"), scopes: opts.clientScopes ?? ["read", "propose"] });
  const a = await enroll(s, client, { scopes: opts.scopes ?? ["read", "propose"], ttlSeconds: opts.ttlSeconds ?? 3600 });
  if (a.status !== 201) throw new Error("enroll failed " + a.status + " " + a.text);
  const prev = await preview(s, who, a.json.userCode);
  const dec = await decide(s, who, a.json.userCode, "approve");
  if (dec.status !== 303) throw new Error("decide failed " + dec.status + " " + dec.text);
  if (a.json.intervalSeconds) await new Promise((r) => setTimeout(r, 0));
  const col = await collect(s, a.json.requestId, a.json.deviceCode);
  if (col.status !== 201) throw new Error("collect failed " + col.status + " " + col.text + " (preview " + prev.status + ")");
  return { ...a.json, secret: col.json.secret, token: col.json.token, client, previewStatus: prev.status };
}

export const dev = (s, secret, path, opt = {}) => L.req(s.base, path, { token: secret, ...opt });
export const devPost = (s, secret, path, body) => dev(s, secret, path, { method: "POST", body });

export async function devCell(s, secret, subject, group = "", date = T) {
  const d = await dev(s, secret, "/api/v1/days/" + date);
  if (d.status !== 200) throw new Error("day " + d.status + " " + d.text);
  const l = d.json.lessons.find((x) => x.subject === subject && (x.group ?? "") === group);
  if (!l) throw new Error("no lesson " + subject + "/" + group + " in " + d.json.lessons.map((x) => x.subject + ":" + x.group).join(","));
  return l;
}

export async function propose(s, secret, cellId, body) {
  return devPost(s, secret, "/api/v1/proposals", { cellId, ...body });
}

export async function adopt(s, who, proposalId) {
  return form(s, who, "/programs/proposals/adopt", { proposalId });
}
export async function decline(s, who, proposalId) {
  return form(s, who, "/programs/proposals/decline", { proposalId });
}
export async function setRule(s, who, tokenId, body) {
  return form(s, who, "/programs/rule", { tokenId, ...body });
}

export function raw(port, text) {
  return new Promise((resolve) => {
    const sock = net.connect(port, "127.0.0.1", () => sock.write(text));
    let buf = "";
    sock.on("data", (c) => { buf += c.toString("latin1"); });
    sock.on("end", () => resolve(buf));
    sock.on("error", () => resolve(buf));
    sock.setTimeout(4000, () => { sock.destroy(); resolve(buf); });
  });
}
export const statusOf = (t) => Number((/^HTTP\/1\.[01] (\d{3})/.exec(t) ?? [0, 0])[1]);
export const bodyOf = (t) => t.slice(t.indexOf("\r\n\r\n") + 4);

export function dbRows(file, sql, ...args) {
  const db = L.openDb(file);
  try { return db.prepare(sql).all(...args); } finally { db.close(); }
}
export function dbOne(file, sql, ...args) { return dbRows(file, sql, ...args)[0]; }

export async function until(fn, ms = 3000) {
  const end = Date.now() + ms;
  for (;;) { try { if (await fn()) return true; } catch {} if (Date.now() > end) return false; await new Promise((r) => setTimeout(r, 30)); }
}

export async function withServer(fn, opts) {
  const s = await start(opts);
  try { return await fn(s); } finally { s.kill(); await s.waitExit(); }
}
