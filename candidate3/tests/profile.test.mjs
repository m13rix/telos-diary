import { test } from "node:test";
import assert from "node:assert/strict";
import { request } from "node:http";
import { randomBytes } from "node:crypto";
import { crc32, inflateSync } from "node:zlib";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import * as L from "./lib.mjs";
import { csrfFor } from "../src/util.mjs";

const PROFILE = "/api/profile";
const PHOTO = PROFILE + "/photo";
const SIDE = 192, ROW = SIDE * 3, SIZE = SIDE * ROW;
const PIXELS = randomBytes(SIZE);
const env = { TD_AUTH_KEY: Buffer.alloc(32, 1).toString("base64"), TD_HOST: "127.0.0.1", TD_SEED: "1" };
const settings = { env };

async function call(base, url, method, { token, cookie, csrf, body, type, origin, encoding } = {}) {
  const headers = {};
  if (token) headers.authorization = "Bearer " + token;
  if (cookie) headers.cookie = cookie;
  if (csrf) headers["x-csrf-token"] = csrf;
  if (origin) headers.origin = origin;
  if (encoding) headers["content-encoding"] = encoding;
  if (type) headers["content-type"] = type;
  if (body && !Buffer.isBuffer(body) && typeof body === "object") {
    headers["content-type"] ??= "application/json";
    body = JSON.stringify(body);
  }
  const res = await fetch(base + url, { method, headers, body });
  assert.equal(res.headers.get("cache-control"), "private, no-store");
  const isPng = res.headers.get("content-type") === "image/png";
  return { status: res.status, data: isPng ? Buffer.from(await res.arrayBuffer()) : await res.json(), headers: res.headers };
}
const photoBody = (body = PIXELS) => ({ body, type: "application/octet-stream" });

function checkPng(bytes, pixels) {
  assert.equal(bytes.subarray(0, 8).toString("hex"), "89504e470d0a1a0a");
  const chunks = [];
  let offset = 8;
  while (offset < bytes.length) {
    const len = bytes.readUInt32BE(offset);
    const end = offset + 8 + len;
    assert.ok(end + 4 <= bytes.length);
    const type = bytes.toString("ascii", offset + 4, offset + 8);
    chunks.push([type, bytes.subarray(offset + 8, end)]);
    assert.equal(bytes.readUInt32BE(end), crc32(bytes.subarray(offset + 4, end)));
    offset = end + 4;
  }
  assert.deepEqual(chunks.map(([kind]) => kind), ["IHDR", "IDAT", "IEND"]);
  assert.deepEqual(chunks[0][1], Buffer.from("000000c0000000c00802000000", "hex"));
  assert.equal(chunks[2][1].length, 0);
  const scanlines = inflateSync(chunks[1][1], { maxOutputLength: (ROW + 1) * SIDE });
  assert.equal(scanlines.length, (ROW + 1) * SIDE);
  for (let y = 0; y < SIDE; y++) {
    const p = y * (ROW + 1);
    assert.equal(scanlines[p], 0);
    assert.deepEqual(scanlines.subarray(p + 1, p + 1 + ROW), pixels.subarray(y * ROW, (y + 1) * ROW));
  }
}

test("canonical name and private photo persist; shared homework records are not rewritten", async (t) => {
  const dir = mkdtempSync(path.join(tmpdir(), "td-profile-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const db = path.join(dir, "profile.db");
  let anna, boris;
  const name = "😀".repeat(48);
  const expected = (hasPhoto) => ({ displayName: name, hasPhoto });
  await L.withServer(async ({ base }) => {
    anna = await L.join(base, "7A-A", "Anna");
    boris = await L.join(base, "7A-A", "Boris");
    const cell = L.lessonOf(await L.day(base, anna.token), "Algebra", "").cellId;
    assert.equal((await L.op(base, anna.token, cell, { opId: L.key("profile"), kind: "add", text: "Homework" })).status, 201);
    const sql = L.openDb(db);
    try {
      const readOps = () => sql.prepare("SELECT * FROM ops ORDER BY seq").all();
      const original = readOps();
      assert.deepEqual((await call(base, PROFILE, "GET", anna)).data, { displayName: "Anna", hasPhoto: false });
      assert.equal((await call(base, PHOTO, "GET", anna)).status, 404);
      assert.deepEqual((await call(base, PROFILE + "?participantId=" + boris.id, "POST", {
        ...anna, body: { displayName: " \t" + name + "\n", participantId: boris.id },
      })).data, expected(false));
      assert.deepEqual(readOps(), original);
      assert.equal((await L.req(base, "/api/whoami", anna)).json.participant.name, name);
      assert.equal((await L.req(base, "/api/cells/" + cell, boris)).json.cell.entries[0].authors[0].name, name);
      for (const displayName of ["", " \t\n", name + "😀", 49, null, "\ud800"]) {
        assert.equal((await call(base, PROFILE, "POST", { ...anna, body: { displayName } })).status, 400);
      }
      assert.equal((await call(base, PROFILE, "POST", { ...anna, body: "{", type: "application/json" })).status, 400);
      assert.deepEqual((await call(base, PHOTO, "PUT", { ...anna, ...photoBody() })).data, expected(true));
      assert.deepEqual((await call(base, PROFILE, "GET", anna)).data, expected(true));
      assert.deepEqual((await call(base, PROFILE + "?participantId=" + anna.id, "GET", boris)).data, { displayName: "Boris", hasPhoto: false });
      assert.equal((await call(base, PHOTO + "?participantId=" + anna.id, "GET", boris)).status, 404);
      const got = await call(base, PHOTO, "GET", anna);
      assert.equal(got.status, 200);
      assert.equal(got.headers.get("cross-origin-resource-policy"), "same-origin");
      assert.equal(got.headers.get("x-content-type-options"), "nosniff");
      checkPng(got.data, PIXELS);
    } finally { sql.close(); }
  }, { db, env });
  await L.withServer(async ({ base }) => {
    assert.deepEqual((await call(base, PROFILE, "GET", anna)).data, expected(true));
    checkPng((await call(base, PHOTO, "GET", anna)).data, PIXELS);
    const replacement = Buffer.alloc(SIZE, 123);
    assert.deepEqual((await call(base, PHOTO, "PUT", { ...anna, ...photoBody(replacement) })).data, expected(true));
    checkPng((await call(base, PHOTO, "GET", anna)).data, replacement);
    assert.deepEqual((await call(base, PHOTO + "?participantId=" + anna.id, "DELETE", boris)).data, { displayName: "Boris", hasPhoto: false });
    assert.deepEqual((await call(base, PROFILE, "GET", anna)).data, expected(true));
    assert.deepEqual((await call(base, PHOTO, "DELETE", anna)).data, expected(false));
    assert.equal((await call(base, PHOTO, "GET", anna)).status, 404);
    assert.deepEqual((await call(base, PHOTO, "DELETE", anna)).data, expected(false));
  }, { db, env });
});

test("profile routes require auth; cookie writes require header CSRF, including JSON", async () => {
  await L.withServer(async ({ base }) => {
    const anna = await L.join(base, "7A-A", "Anna");
    const cookie = "td_session=" + anna.token, csrf = csrfFor(anna.token);
    const rename = { body: { displayName: "Updated", csrf } };
    const mutations = [[PROFILE, "POST", rename], [PHOTO, "PUT", photoBody()], [PHOTO, "DELETE", {}]];
    for (const [url, method, args] of [[PROFILE, "GET", {}], [PHOTO, "GET", {}], ...mutations]) {
      assert.equal((await call(base, url, method, args)).status, 401);
      assert.equal((await call(base, url, method, { ...args, token: "invalid" })).status, 401);
    }
    for (const [url, method, args] of mutations) {
      assert.equal((await call(base, url, method, { ...args, cookie })).status, 403);
      assert.equal((await call(base, url, method, { ...args, cookie, csrf: "wrong" })).status, 403);
      assert.equal((await call(base, url, method, { ...args, cookie, csrf, origin: "https://other.invalid" })).status, 403);
      assert.equal((await call(base, url, method, { ...args, cookie, csrf, origin: base })).status, 200);
    }
    assert.deepEqual((await call(base, PROFILE, "GET", { cookie })).data, { displayName: "Updated", hasPhoto: false });

    assert.equal((await call(base, PHOTO, "PUT", { ...anna, ...photoBody(Buffer.alloc(SIZE - 1)) })).status, 400);
    assert.equal((await call(base, PHOTO, "PUT", { ...anna, ...photoBody(Buffer.alloc(SIZE + 1)) })).status, 413);
    assert.equal((await call(base, PHOTO, "PUT", { ...anna, ...photoBody(), type: "image/png" })).status, 415);
    assert.equal((await call(base, PHOTO, "PUT", { ...anna, ...photoBody(), encoding: "gzip" })).status, 415);
    assert.equal((await call(base, PROFILE, "POST", { ...anna, body: Buffer.alloc(32769), type: "application/json" })).status, 413);
    assert.equal((await call(base, PROFILE, "POST", { ...anna, body: "displayName=Wrong", type: "application/x-www-form-urlencoded" })).status, 415);
    assert.equal((await call(base, PHOTO, "POST", anna)).status, 405);
    assert.equal((await call(base, PHOTO, "GET", anna)).status, 404);
  }, settings);
});

function pending(base, route, { token, method, type, length }) {
  const req = request(base + route, { method, headers: {
    authorization: "Bearer " + token, "content-type": type, "content-length": length,
  } });
  const status = new Promise((resolve, reject) => {
    req.once("response", (res) => { res.resume(); res.once("end", () => resolve(res.statusCode)); res.once("error", reject); });
    req.once("error", reject);
  });
  status.catch(() => {}); // cleanup may destroy a still-open request after a failed assertion
  req.flushHeaders();
  return { req, status };
}

async function waitForSlot(base, user) {
  for (let i = 0; i < 30; i++) {
    const { status } = await call(base, PROFILE, "POST", { ...user, body: { displayName: "" } });
    if (status === 503) return;
    assert.equal(status, 400);
    await new Promise((r) => setTimeout(r, 10));
  }
  assert.fail("the held request never occupied the sole body slot");
}

test("body reader enforces concurrency/deadline and reauthenticates after body completion", async () => {
  await L.withServer(async ({ base, db }) => {
    const anna = await L.join(base, "7A-A", "Anna");
    const boris = await L.join(base, "7A-A", "Boris");
    const stalled = pending(base, PHOTO, { ...anna, method: "PUT", type: "application/octet-stream", length: SIZE });
    try {
      await waitForSlot(base, boris);
      assert.equal(await stalled.status, 408);
    } finally { stalled.req.destroy(); }
    assert.equal((await call(base, PHOTO, "PUT", { ...anna, ...photoBody() })).status, 200);

    const bytes = JSON.stringify({ displayName: "After revocation" });
    const lateName = pending(base, PROFILE, { ...anna, method: "POST", type: "application/json", length: bytes.length });
    try {
      await waitForSlot(base, boris);
      assert.equal((await L.req(base, "/signout", { ...anna, method: "POST", body: {} })).status, 303);
      lateName.req.end(bytes);
      assert.equal(await lateName.status, 401);
    } finally { lateName.req.destroy(); }
    assert.equal((await call(base, PHOTO, "GET", anna)).status, 401);
    const sql = L.openDb(db);
    try { assert.equal(sql.prepare("SELECT name FROM participants WHERE id = ?").get(anna.id).name, "Anna"); }
    finally { sql.close(); }
  }, { env: { ...env, TD_ATTACHMENT_MAX_BUFFERED: "1", TD_ATTACHMENT_UPLOAD_DEADLINE_MS: "2000" } });
});
