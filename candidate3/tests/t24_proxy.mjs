import { clientIp } from "../src/http.mjs";
import { openDb } from "../src/db.mjs";
import * as L from "./lib.mjs";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";

const req = (remote, forwarded) => ({
  socket: { remoteAddress: remote },
  headers: forwarded === undefined ? {} : { "x-forwarded-for": forwarded },
});

export async function run() {
  L.check(clientIp(req("203.0.113.5", "198.51.100.7")) === "203.0.113.5",
    "a direct peer address is never overridden by X-Forwarded-For");
  L.check(clientIp(req("127.0.0.1", "198.51.100.7, 127.0.0.1")) === "198.51.100.7",
    "the local reverse proxy supplies the real client as the first hop");
  L.check(clientIp(req("::1", "2001:db8::7")) === "2001:db8::7",
    "IPv6 clients behind the local proxy keep their own rate-limit key");
  L.check(clientIp(req("127.0.0.1", "not an address")) === "127.0.0.1",
    "a malformed forwarded header falls back to the socket");
  L.check(clientIp(req("127.0.0.1")) === "127.0.0.1",
    "no forwarded header keeps the loopback peer");

  const dir = mkdtempSync(path.join(tmpdir(), "td-seed-"));
  const previous = process.env.TD_SEED;
  process.env.TD_SEED = "0";
  try {
    const db = openDb(path.join(dir, "empty.db"), { quiet: true });
    const classes = db.prepare("SELECT COUNT(*) AS n FROM classes").get().n;
    const codes = db.prepare("SELECT COUNT(*) AS n FROM codes").get().n;
    db.close();
    L.check(classes === 0 && codes === 0, "TD_SEED=0 starts production without synthetic classes or join codes");
  } finally {
    if (previous === undefined) delete process.env.TD_SEED; else process.env.TD_SEED = previous;
    rmSync(dir, { recursive: true, force: true });
  }
}
