/** Harness: nothing imports src/. Only HTTP, the SQLite file (read-only invariants) and signals. */
import { spawn } from "node:child_process";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import net from "node:net";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import { fileURLToPath } from "node:url";

export const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
export const TODAY = "2026-03-02";
export const DATES = ["2026-03-02", "2026-03-03", "2026-03-04", "2026-03-05", "2026-03-06"];

let pass = 0, fail = 0;
const failures = [];
export function reset() { pass = 0; fail = 0; failures.length = 0; }
export function counts() { return { pass, fail, failures: [...failures] }; }
export function check(cond, name, detail = "") {
  if (cond) { pass++; return true; }
  fail++;
  failures.push(name + (detail ? "  [" + String(detail).slice(0, 400) + "]" : ""));
  return false;
}
export function eq(actual, expected, name) {
  return check(JSON.stringify(actual) === JSON.stringify(expected), name,
    "got " + JSON.stringify(actual) + " want " + JSON.stringify(expected));
}
export const tmpDb = () => path.join(mkdtempSync(path.join(tmpdir(), "td3-")), "diary.db");

export function freePort() {
  return new Promise((res, rej) => {
    const s = net.createServer();
    s.on("error", rej);
    s.listen(0, "127.0.0.1", () => { const p = s.address().port; s.close(() => res(p)); });
  });
}

export async function start({ db = tmpDb(), port = null, today = TODAY, env = {} } = {}) {
  const p = port ?? (await freePort());
  const proc = spawn(process.execPath, ["server.mjs"], {
    cwd: ROOT,
    env: { ...process.env, TD_DB: db, TD_PORT: String(p), TD_TODAY: today, TD_QUIET: "1", ...env },
    stdio: ["ignore", "pipe", "pipe"],
  });
  let stderr = "";
  proc.stderr.on("data", (c) => { stderr += c.toString(); });
  const base = "http://127.0.0.1:" + p;
  const deadline = Date.now() + 15000;
  for (;;) {
    if (Date.now() > deadline) { proc.kill("SIGKILL"); throw new Error("server did not start:\n" + stderr); }
    try { if ((await fetch(base + "/healthz")).ok) break; } catch {}
    await new Promise((r) => setTimeout(r, 40));
  }
  return {
    base, port: p, db, proc, stderr: () => stderr,
    kill(sig = "SIGKILL") { try { proc.kill(sig); } catch {} },
    async waitExit() { if (proc.exitCode !== null || proc.signalCode !== null) return; await new Promise((r) => proc.once("exit", r)); },
  };
}

export function openDb(file) {
  const db = new DatabaseSync(file);
  db.exec("PRAGMA busy_timeout = 5000");
  return db;
}

export async function req(base, p, opt = {}) {
  const h = { ...(opt.headers || {}) };
  if (opt.token) h.authorization = "Bearer " + opt.token;
  if (opt.cookie) h.cookie = opt.cookie;
  let body;
  if (opt.form !== undefined) {
    h["content-type"] = "application/x-www-form-urlencoded";
    body = new URLSearchParams(opt.form).toString();
  } else if (opt.body !== undefined) {
    h["content-type"] = "application/json";
    body = typeof opt.body === "string" ? opt.body : JSON.stringify(opt.body);
  }
  const res = await fetch(base + p, { method: opt.method || "GET", headers: h, body, redirect: "manual" });
  const text = await res.text();
  let json = null;
  try { json = JSON.parse(text); } catch {}
  return { status: res.status, json, text, headers: res.headers, location: res.headers.get("location") };
}

export async function join(base, code, name) {
  const r = await req(base, "/api/join", { method: "POST", body: { code, name } });
  if (!r.json?.token) throw new Error("join failed " + r.status + " " + r.text);
  return { token: r.json.token, id: r.json.participant.id, name, memberships: r.json.memberships };
}

export async function day(base, token, date = TODAY) {
  const r = await req(base, "/api/day/" + date, { token });
  if (r.status !== 200) throw new Error("day " + r.status + " " + r.text);
  return r.json;
}

export function lessonOf(view, subject, group) {
  const l = view.lessons.find((x) => x.subject === subject && x.group === (group ?? ""));
  if (!l) throw new Error("no lesson " + subject + "/" + group + " in " + view.lessons.map((x) => x.subject + x.group).join(","));
  return l;
}

export function op(base, token, cellId, body) {
  return req(base, "/api/cells/" + cellId + "/op", { method: "POST", token, body });
}
export const key = (s) => "op_" + String(s).padEnd(12, "x").slice(0, 12);

export async function concurrent(fns) {
  return Promise.all(fns.map((f) => f()));
}

export async function withServer(fn, opts) {
  const s = await start(opts);
  try { return await fn(s); } finally { s.kill(); await s.waitExit(); }
}
