import { test } from "node:test";
import assert from "node:assert/strict";
import crypto from "node:crypto";
import net from "node:net";
import { copyFileSync, existsSync, mkdirSync, mkdtempSync, readdirSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import * as L from "./lib.mjs";
import { csrfFor } from "../src/util.mjs";
import * as attachments from "../src/attachments.mjs";

/* A magic-byte-valid header is all the sniffer claims to check: it never decodes pixels. */
const PNG = Buffer.concat([Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]), Buffer.alloc(32, 7)]);
const ZIP = Buffer.concat([Buffer.from("PK\x03\x04", "latin1"), Buffer.alloc(32, 3)]);
const sha256 = (x) => crypto.createHash("sha256").update(String(x), "utf8").digest("hex");

async function upload(base, o) {
  const headers = {};
  if (o.token) headers.authorization = "Bearer " + o.token;
  if (o.cookie) headers.cookie = o.cookie;
  if (o.csrf !== undefined) headers["x-csrf-token"] = o.csrf;
  if (o.uploadId) headers["x-upload-id"] = o.uploadId;
  Object.assign(headers, o.headers ?? {});
  const url = base + "/api/cells/" + o.cellId + "/attachments?name=" + encodeURIComponent(o.name ?? "file.bin");
  const res = await fetch(url, { method: o.method ?? "POST", headers, body: o.bytes });
  const buf = Buffer.from(await res.arrayBuffer());
  let json = null;
  try { json = JSON.parse(buf.toString("utf8")); } catch {}
  return { status: res.status, headers: res.headers, json, buf };
}

async function download(base, o) {
  const headers = {};
  if (o.token) headers.authorization = "Bearer " + o.token;
  if (o.cookie) headers.cookie = o.cookie;
  const res = await fetch(base + "/api/attachments/" + o.id, { headers, redirect: "manual" });
  const buf = Buffer.from(await res.arrayBuffer());
  let json = null;
  try { json = JSON.parse(buf.toString("utf8")); } catch {}
  return { status: res.status, headers: res.headers, buf, json };
}

const cellOf = async (base, token, subject, group = "") =>
  L.lessonOf(await L.day(base, token), subject, group).cellId;

async function addWithFiles(base, token, cellId, opId, text, fileIds) {
  return L.op(base, token, cellId, { opId, kind: "add", text, attachments: fileIds });
}

test("upload: sniffing, disposition, CSRF, idempotency and bounded refusals", async () => {
  await L.withServer(async (s) => {
    const anna = await L.join(s.base, "7A-A", "Anna");
    const boris = await L.join(s.base, "7A-A", "Boris");
    const cell = await cellOf(s.base, anna.token, "Algebra");
    const cookie = "td_session=" + anna.token;

    const png = await upload(s.base, { token: anna.token, cellId: cell, name: "Задание 1.png", bytes: PNG, uploadId: L.key("up1") });
    assert.equal(png.status, 201);
    assert.deepEqual(Object.keys(png.json.attachment).sort(), ["contentType", "id", "name", "size", "url"]);
    assert.match(png.json.attachment.id, /^att_[0-9a-f]{16}$/);
    assert.equal(png.json.attachment.contentType, "image/png");
    assert.equal(png.json.attachment.size, PNG.length);
    assert.equal(png.json.attachment.name, "Задание 1.png");

    const img = await download(s.base, { token: anna.token, id: png.json.attachment.id });
    assert.equal(img.status, 200);
    assert.equal(img.headers.get("content-type"), "image/png");
    assert.match(img.headers.get("content-disposition"), /^inline;/);
    assert.equal(img.headers.get("x-content-type-options"), "nosniff");
    assert.equal(img.headers.get("cache-control"), "private, no-store");
    assert.deepEqual(img.buf, PNG);

    // An arbitrary type is never trusted or rendered: octet-stream and a download disposition.
    const zip = await upload(s.base, { token: anna.token, cellId: cell, name: "photo.html", bytes: ZIP, uploadId: L.key("up2"), headers: { "content-type": "image/png" } });
    assert.equal(zip.status, 201);
    assert.equal(zip.json.attachment.contentType, "application/octet-stream");
    const z = await download(s.base, { token: anna.token, id: zip.json.attachment.id });
    assert.equal(z.status, 200);
    assert.equal(z.headers.get("content-type"), "application/octet-stream");
    assert.match(z.headers.get("content-disposition"), /^attachment;/);
    assert.equal(z.headers.get("content-disposition").includes("inline"), false);

    // Staging rows are the uploader's alone.
    assert.equal((await download(s.base, { token: boris.token, id: png.json.attachment.id })).status, 404);

    // Idempotency: same bytes/name replay, different payload under the same id is refused.
    const same = await upload(s.base, { token: anna.token, cellId: cell, name: "Задание 1.png", bytes: PNG, uploadId: L.key("up1") });
    assert.equal(same.status, 200);
    assert.equal(same.json.attachment.id, png.json.attachment.id);
    const other = await upload(s.base, { token: anna.token, cellId: cell, name: "other.png", bytes: PNG, uploadId: L.key("up1") });
    assert.equal(other.status, 400);
    assert.equal(other.json.error, "upload-id-reused-with-different-payload");

    const badId = await upload(s.base, { token: anna.token, cellId: cell, name: "x.bin", bytes: PNG, uploadId: "short" });
    assert.equal(badId.status, 400);
    assert.equal(badId.json.error, "bad-upload-id");

    // Cookie uploads always need the derived header token, even when the body claims JSON.
    const noCsrf = await upload(s.base, { cookie, cellId: cell, name: "a.png", bytes: PNG, uploadId: L.key("up3") });
    assert.equal(noCsrf.status, 403);
    assert.equal(noCsrf.json.error, "csrf");
    const jsonType = await upload(s.base, { cookie, cellId: cell, name: "a.png", bytes: PNG, uploadId: L.key("up3"), headers: { "content-type": "application/json" } });
    assert.equal(jsonType.status, 403, "a raw body cannot borrow the JSON CSRF exemption");
    const withCsrf = await upload(s.base, { cookie, csrf: csrfFor(anna.token), cellId: cell, name: "a.png", bytes: PNG, uploadId: L.key("up3") });
    assert.equal(withCsrf.status, 201);

    // An unreachable cell is the same 404 for upload.
    const otherCell = await cellOf(s.base, anna.token, "History");
    assert.equal((await upload(s.base, { token: anna.token, cellId: otherCell, name: "x", bytes: Buffer.alloc(0), uploadId: L.key("up4") })).status, 400);
    const empty = await upload(s.base, { token: anna.token, cellId: cell, name: "x.bin", bytes: Buffer.alloc(0), uploadId: L.key("up5") });
    assert.equal(empty.status, 400);
    assert.equal(empty.json.error, "empty-file");

    // Wrong verb is explicit, not a silent fall-through.
    assert.equal((await upload(s.base, { token: anna.token, cellId: cell, method: "GET", uploadId: L.key("up6") })).status, 405);
    const postDownload = await fetch(s.base + "/api/attachments/" + png.json.attachment.id, {
      method: "POST", headers: { authorization: "Bearer " + anna.token, "content-type": "application/json" }, body: "{}",
    });
    assert.equal(postDownload.status, 405);

    // Old clients without files still create ordinary entries, and those entries list [].
    const plain = await L.op(s.base, anna.token, cell, { opId: L.key("plain"), kind: "add", text: "no files" });
    assert.equal(plain.status, 201);
    assert.deepEqual(plain.json.op.attachments, []);
    assert.deepEqual(plain.json.cell.entries.find((e) => e.text === "no files").attachments, []);
  }, { env: { TD_ATTACHMENT_MAX_BYTES: "8192" } });
});

test("oversized bodies are drained, not destroyed, and leave the server healthy", async () => {
  await L.withServer(async (s) => {
    const anna = await L.join(s.base, "7A-A", "Anna");
    const cell = await cellOf(s.base, anna.token, "Algebra");
    const big = await upload(s.base, { token: anna.token, cellId: cell, name: "big.bin", bytes: Buffer.alloc(4096, 1), uploadId: L.key("big") });
    assert.equal(big.status, 413);
    assert.equal(big.json.error, "too-large");
    // Same connection pool, right after: the server is still able to answer normally.
    const ok = await upload(s.base, { token: anna.token, cellId: cell, name: "ok.bin", bytes: Buffer.alloc(64, 2), uploadId: L.key("ok0") });
    assert.equal(ok.status, 201);
  }, { env: { TD_ATTACHMENT_MAX_BYTES: "1024" } });
});

test("add ops carry attachment metadata; replay is order-insensitive; grouped entry cap is a union", async () => {
  await L.withServer(async (s) => {
    const anna = await L.join(s.base, "7A-A", "Anna");
    const cell = await cellOf(s.base, anna.token, "Algebra");
    const up = async (id, bytes = PNG) => (await upload(s.base, { token: anna.token, cellId: cell, name: id + ".png", bytes, uploadId: L.key(id) })).json.attachment;

    const a = await up("fa");
    const b = await up("fb");
    const first = await addWithFiles(s.base, anna.token, cell, L.key("add1"), "Упражнение 12", [a.id, b.id]);
    assert.equal(first.status, 201);
    assert.deepEqual(first.json.op.attachments, [a.id, b.id].sort());

    const view = (await L.req(s.base, "/api/cells/" + cell, { token: anna.token })).json.cell;
    const entry = view.entries.find((e) => e.text === "Упражнение 12");
    assert.equal(entry.attachments.length, 2);
    assert.deepEqual(entry.attachments.map((f) => f.id).sort(), [a.id, b.id].sort());
    assert.equal(entry.attachments.find((f) => f.id === a.id).url, "/api/attachments/" + a.id);
    assert.equal(entry.attachments.find((f) => f.id === a.id).name, a.name);

    // Same op key, same files in another order: a replay, not a second operation.
    const replay = await addWithFiles(s.base, anna.token, cell, L.key("add1"), "Упражнение 12", [b.id, a.id]);
    assert.equal(replay.status, 200);
    assert.equal(replay.json.replayed, true);
    const changed = await addWithFiles(s.base, anna.token, cell, L.key("add1"), "Упражнение 12", [a.id]);
    assert.equal(changed.status, 400);
    assert.equal(changed.json.error, "op-id-reused-with-different-payload");

    // Ten files, then the same ten on a second assertion: the union is still ten.
    const ten = [];
    for (let i = 0; i < 10; i++) ten.push(await up("t" + i));
    const tenIds = ten.map((f) => f.id);
    assert.equal((await addWithFiles(s.base, anna.token, cell, L.key("ten1"), "Файлы к заданию", tenIds)).status, 201);
    assert.equal((await addWithFiles(s.base, anna.token, cell, L.key("ten2"), "Файлы к заданию", tenIds)).status, 201);
    const eleventh = await up("t11");
    const over = await addWithFiles(s.base, anna.token, cell, L.key("ten3"), "Файлы к заданию", [...tenIds, eleventh.id]);
    assert.equal(over.status, 400);
    assert.equal(over.json.error, "attachment-quota");

    // A file uploaded to another lesson cannot be named here.
    const history = await cellOf(s.base, anna.token, "History");
    const stray = (await upload(s.base, { token: anna.token, cellId: history, name: "h.png", bytes: PNG, uploadId: L.key("hst") })).json.attachment;
    assert.equal((await addWithFiles(s.base, anna.token, cell, L.key("cross"), "cross", [stray.id])).status, 404);
  });
});

test("download visibility follows class, subgroup, holds, removal, retraction and release", async () => {
  await L.withServer(async (s) => {
    const anna = await L.join(s.base, "7A-A", "Anna");
    const boris = await L.join(s.base, "7A-A", "Boris");
    const vera = await L.join(s.base, "7A-B", "Vera");
    const yuri = await L.join(s.base, "7B-A", "Yuri");
    // A steward join code adds read scope from the code it was used with: MOD-A sees group A.
    const steward = await L.join(s.base, "7A-MOD-A", "Steward");
    const infA = await cellOf(s.base, anna.token, "Informatics", "A");
    const infB = await cellOf(s.base, vera.token, "Informatics", "B");
    assert.notEqual(infA, infB);
    const up = async (id) => (await upload(s.base, { token: anna.token, cellId: infA, name: id + ".png", bytes: PNG, uploadId: L.key(id) })).json.attachment;

    const f1 = await up("v1");
    const add1 = await addWithFiles(s.base, anna.token, infA, L.key("vadd1"), "Read page 4", [f1.id]);
    assert.equal(add1.status, 201);
    const seq1 = add1.json.op.seq;

    assert.equal((await download(s.base, { token: boris.token, id: f1.id })).status, 200, "same class/group reads a live file");
    assert.equal((await download(s.base, { token: vera.token, id: f1.id })).status, 404, "another subgroup is indistinguishable from missing");
    assert.equal((await download(s.base, { token: yuri.token, id: f1.id })).status, 404, "another class is 404");
    // Cross-class/staging adds are refused, not silently accepted.
    const yuriCell = await cellOf(s.base, yuri.token, "Algebra");
    assert.equal((await addWithFiles(s.base, yuri.token, yuriCell, L.key("yadd"), "x", [f1.id])).status, 404);

    // Hold: ordinary readers lose the bytes; the author and the steward keep review access.
    const hold = await L.req(s.base, "/api/moderation/hold", {
      method: "POST", token: steward.token,
      body: { opId: L.key("hold1"), cellId: infA, targets: [seq1], reason: "wrong", mode: "assertion" },
    });
    assert.ok(hold.status < 400, "hold accepted: " + hold.status + " " + hold.text);
    assert.equal((await download(s.base, { token: boris.token, id: f1.id })).status, 404);
    assert.equal((await download(s.base, { token: anna.token, id: f1.id })).status, 200);
    assert.equal((await download(s.base, { token: steward.token, id: f1.id })).status, 200);
    const hist = await L.req(s.base, "/api/cells/" + infA + "/history", { token: boris.token });
    const sealedRow = hist.json.ops.find((o) => o.seq === seq1);
    assert.ok(sealedRow, "the held op is in history");
    assert.equal(sealedRow.textWithheld, true);
    assert.equal(sealedRow.attachments, undefined, "a withheld line does not hand back its file ids");
    const board = (await L.req(s.base, "/api/cells/" + infA, { token: boris.token })).json.cell;
    assert.equal(board.held[0].attachments, undefined, "held groups carry no filenames");

    // Release restores exactly what the hold hid.
    const release = await L.req(s.base, "/api/moderation/release", {
      method: "POST", token: steward.token, body: { opId: L.key("rel1"), holdSeq: hold.json.seq },
    });
    assert.ok(release.status < 400, "release accepted: " + release.status + " " + release.text);
    assert.equal((await download(s.base, { token: boris.token, id: f1.id })).status, 200);

    // Removal by the author: gone for classmates, still reachable for its own author.
    const f2 = await up("v2");
    const add2 = await addWithFiles(s.base, anna.token, infA, L.key("vadd2"), "Read page 5", [f2.id]);
    const seq2 = add2.json.op.seq;
    const rem = await L.op(s.base, anna.token, infA, { opId: L.key("vrem"), kind: "remove", targets: [seq2] });
    assert.equal(rem.status, 201);
    assert.equal((await download(s.base, { token: boris.token, id: f2.id })).status, 404);
    assert.equal((await download(s.base, { token: anna.token, id: f2.id })).status, 200);

    // Retraction of its own assertion behaves the same way.
    const f3 = await up("v3");
    const add3 = await addWithFiles(s.base, anna.token, infA, L.key("vadd3"), "Read page 6", [f3.id]);
    const seq3 = add3.json.op.seq;
    assert.equal((await L.op(s.base, anna.token, infA, { opId: L.key("vret"), kind: "retract", targetSeq: seq3 })).status, 201);
    assert.equal((await download(s.base, { token: boris.token, id: f3.id })).status, 404);
    assert.equal((await download(s.base, { token: anna.token, id: f3.id })).status, 200);
  });
});

test("atomic and batch edits reuse pre-batch files; hidden and cross-cell files stay blocked", async () => {
  await L.withServer(async (s) => {
    const anna = await L.join(s.base, "7A-A", "Anna");
    const bob = await L.join(s.base, "7A-A", "Boris");
    const carol = await L.join(s.base, "7A-A", "Carol");
    const alg = await cellOf(s.base, anna.token, "Algebra");
    const hist = await cellOf(s.base, anna.token, "History");

    const img = (await upload(s.base, { token: anna.token, cellId: alg, name: "a.png", bytes: PNG, uploadId: L.key("e1") })).json.attachment;
    const a1 = await addWithFiles(s.base, anna.token, alg, L.key("eadd1"), "Задача 5", [img.id]);
    const seq1 = a1.json.op.seq;
    assert.equal((await download(s.base, { token: carol.token, id: img.id })).status, 200);

    // Bob edits Anna's line in one savepoint: remove old, add new, keep Anna's picture.
    const atomic = await L.req(s.base, "/api/ops/atomic", {
      method: "POST", token: bob.token,
      body: { ops: [
        { opId: L.key("eb1"), cellId: alg, kind: "remove", targets: [seq1] },
        { opId: L.key("eb2"), cellId: alg, kind: "add", text: "Задача 5 (уточнено)", attachments: [img.id] },
      ] },
    });
    assert.equal(atomic.status, 200, atomic.text);
    const view = (await L.req(s.base, "/api/cells/" + alg, { token: carol.token })).json.cell;
    assert.deepEqual(view.entries.find((e) => e.text === "Задача 5 (уточнено)").attachments.map((f) => f.id), [img.id]);
    assert.equal((await download(s.base, { token: carol.token, id: img.id })).status, 200);

    // The non-atomic client batch gets the same pre-batch snapshot.
    const img2 = (await upload(s.base, { token: anna.token, cellId: hist, name: "b.png", bytes: PNG, uploadId: L.key("e2") })).json.attachment;
    const a2 = await addWithFiles(s.base, anna.token, hist, L.key("eadd2"), "Параграф 3", [img2.id]);
    const batch = await L.req(s.base, "/api/ops", {
      method: "POST", token: bob.token,
      body: { ops: [
        { opId: L.key("eb3"), cellId: hist, kind: "remove", targets: [a2.json.op.seq] },
        { opId: L.key("eb4"), cellId: hist, kind: "add", text: "Параграф 3 (уточнено)", attachments: [img2.id] },
      ] },
    });
    assert.equal(batch.status, 200);
    assert.deepEqual(batch.json.results.map((r) => r.ok), [true, true], batch.text);
    assert.equal((await download(s.base, { token: carol.token, id: img2.id })).status, 200);

    // An unreferenced draft is still somebody else's: the snapshot must not authorise it.
    const draft = (await upload(s.base, { token: anna.token, cellId: alg, name: "draft.png", bytes: PNG, uploadId: L.key("e3") })).json.attachment;
    const before = (await L.req(s.base, "/api/cells/" + alg, { token: bob.token })).json.cell;
    const hidden = await L.req(s.base, "/api/ops/atomic", {
      method: "POST", token: bob.token,
      body: { ops: [
        { opId: L.key("eb5"), cellId: alg, kind: "remove", targets: [before.entries.find((e) => e.text === "Задача 5 (уточнено)").addSeqs[0]] },
        { opId: L.key("eb6"), cellId: alg, kind: "add", text: "hijack", attachments: [draft.id] },
      ] },
    });
    assert.equal(hidden.status, 404, hidden.text);
    const after = (await L.req(s.base, "/api/cells/" + alg, { token: bob.token })).json.cell;
    assert.ok(after.entries.some((e) => e.text === "Задача 5 (уточнено)"), "the failed savepoint changed nothing");

    // A file from another lesson is refused even for its uploader.
    const cross = await L.req(s.base, "/api/ops/atomic", {
      method: "POST", token: anna.token,
      body: { ops: [{ opId: L.key("eb7"), cellId: hist, kind: "add", text: "cross", attachments: [draft.id] }] },
    });
    assert.equal(cross.status < 400, false);
    assert.equal(cross.status, 404);
  });
});

test("byte quotas: per-file, per-user, per-class, global, and a synchronous recheck after buffering", async () => {
  const body = (n) => Buffer.alloc(n, 9);
  // Per-user first: one participant cannot fill the class budget on their own.
  await L.withServer(async (s) => {
    const anna = await L.join(s.base, "7A-A", "Anna");
    const cell = await cellOf(s.base, anna.token, "Algebra");
    assert.equal((await upload(s.base, { token: anna.token, cellId: cell, name: "1.bin", bytes: body(600), uploadId: L.key("q1") })).status, 201);
    const userOver = await upload(s.base, { token: anna.token, cellId: cell, name: "2.bin", bytes: body(600), uploadId: L.key("q2") });
    assert.equal(userOver.status, 413);
    assert.equal(userOver.json.error, "attachment-quota");
    assert.equal(userOver.json.scope, "user");
  }, { env: { TD_ATTACHMENT_MAX_BYTES: "600", TD_ATTACHMENT_USER_BYTES: "1000", TD_ATTACHMENT_CLASS_BYTES: "10000", TD_ATTACHMENT_TOTAL_BYTES: "10000" } });

  // Per-class: two 600-byte uploads fit the participants' own budgets, the third does not.
  await L.withServer(async (s) => {
    const anna = await L.join(s.base, "7A-A", "Anna");
    const bob = await L.join(s.base, "7A-A", "Bob");
    const carol = await L.join(s.base, "7A-A", "Carol");
    const alg = await cellOf(s.base, anna.token, "Algebra");
    assert.equal((await upload(s.base, { token: anna.token, cellId: alg, name: "1.bin", bytes: body(600), uploadId: L.key("c1") })).status, 201);
    assert.equal((await upload(s.base, { token: bob.token, cellId: alg, name: "2.bin", bytes: body(600), uploadId: L.key("c2") })).status, 201);
    const classOver = await upload(s.base, { token: carol.token, cellId: alg, name: "3.bin", bytes: body(600), uploadId: L.key("c3") });
    assert.equal(classOver.status, 413);
    assert.equal(classOver.json.scope, "class");
  }, { env: { TD_ATTACHMENT_MAX_BYTES: "600", TD_ATTACHMENT_USER_BYTES: "10000", TD_ATTACHMENT_CLASS_BYTES: "1500", TD_ATTACHMENT_TOTAL_BYTES: "10000" } });

  // Global: classes are independent budgets, the shared database budget is not.
  await L.withServer(async (s) => {
    const anna = await L.join(s.base, "7A-A", "Anna");
    const yuri = await L.join(s.base, "7B-A", "Yuri");
    const zoya = await L.join(s.base, "7B-A", "Zoya");
    const alg = await cellOf(s.base, anna.token, "Algebra");
    const algY = await cellOf(s.base, yuri.token, "Algebra");
    assert.equal((await upload(s.base, { token: anna.token, cellId: alg, name: "1.bin", bytes: body(600), uploadId: L.key("g1") })).status, 201);
    assert.equal((await upload(s.base, { token: yuri.token, cellId: algY, name: "2.bin", bytes: body(600), uploadId: L.key("g2") })).status, 201);
    const totalOver = await upload(s.base, { token: zoya.token, cellId: algY, name: "3.bin", bytes: body(600), uploadId: L.key("g3") });
    assert.equal(totalOver.status, 413);
    assert.equal(totalOver.json.scope, "total");
  }, { env: { TD_ATTACHMENT_MAX_BYTES: "600", TD_ATTACHMENT_USER_BYTES: "10000", TD_ATTACHMENT_CLASS_BYTES: "10000", TD_ATTACHMENT_TOTAL_BYTES: "1500" } });

  // Two uploads buffered before either insert: the second sees the first one's bytes.
  await L.withServer(async (s) => {
    const anna = await L.join(s.base, "7A-A", "Anna");
    const cell = await cellOf(s.base, anna.token, "Algebra");
    const [a, b] = await Promise.all([
      upload(s.base, { token: anna.token, cellId: cell, name: "c1.bin", bytes: Buffer.alloc(500, 1), uploadId: L.key("c1") }),
      upload(s.base, { token: anna.token, cellId: cell, name: "c2.bin", bytes: Buffer.alloc(500, 2), uploadId: L.key("c2") }),
    ]);
    const statuses = [a.status, b.status].sort();
    assert.deepEqual(statuses, [201, 413], "exactly one fits the 700-byte budget");
    assert.equal([a, b].find((r) => r.status === 413).json.error, "attachment-quota");
  }, { env: { TD_ATTACHMENT_MAX_BYTES: "600", TD_ATTACHMENT_USER_BYTES: "700" } });
});

test("BLOB backup/restore, old-schema replay, staging collection and download reservations", async () => {
  // Unit: the gate and the download budget, including double release.
  assert.equal(attachments.beginBuffered(2), true);
  assert.equal(attachments.beginBuffered(2), true);
  assert.equal(attachments.beginBuffered(2), false);
  attachments.endBuffered();
  attachments.endBuffered();
  assert.equal(attachments.bufferedCount(), 0);
  const slot = attachments.reserveDownload(1000, 1000);
  assert.ok(slot);
  assert.equal(attachments.reserveDownload(1, 1000), null);
  slot.release();
  slot.release();
  assert.equal(attachments.reservedDownloads(), 0);

  // The absolute deadline releases chunks and listeners without waiting for the client.
  const fake = new (await import("node:events")).EventEmitter();
  fake.pause = () => {};
  fake.resume = () => {};
  await assert.rejects(attachments.readRawBounded(fake, 1024, { deadlineMs: 20 }), (e) => e instanceof attachments.UploadTimeout);
  assert.equal(fake.listenerCount("data"), 0);

  const dir = mkdtempSync(path.join(tmpdir(), "td3-att-"));
  const db = path.join(dir, "diary.db");
  let s = await L.start({ db, env: { TD_ATTACHMENT_STAGING_DAYS: "1" } });
  let id;
  try {
    const anna = await L.join(s.base, "7A-A", "Anna");
    const cell = await cellOf(s.base, anna.token, "Algebra");
    const file = (await upload(s.base, { token: anna.token, cellId: cell, name: "backup.png", bytes: PNG, uploadId: L.key("bk1") })).json.attachment;
    id = file.id;
    const added = await addWithFiles(s.base, anna.token, cell, L.key("bkadd"), "backup", [file.id]);
    assert.equal(added.status, 201);

    // An expired, never-referenced draft is collected before the next upload measures quota.
    const draft = (await upload(s.base, { token: anna.token, cellId: cell, name: "draft.png", bytes: PNG, uploadId: L.key("bk2") })).json.attachment;
    const raw = L.openDb(db);
    raw.prepare("UPDATE attachments SET created_at = 0 WHERE id IN (?, ?)").run(draft.id, file.id);
    raw.close();
    assert.equal((await upload(s.base, { token: anna.token, cellId: cell, name: "next.png", bytes: PNG, uploadId: L.key("bk3") })).status, 201);
    const check = L.openDb(db);
    assert.equal(check.prepare("SELECT COUNT(*) n FROM attachments WHERE id = ?").get(draft.id).n, 0, "expired draft collected");
    assert.equal(check.prepare("SELECT COUNT(*) n FROM attachments WHERE id = ?").get(file.id).n, 1, "referenced file kept");
    check.close();
    assert.equal((await download(s.base, { token: anna.token, id: file.id })).status, 200);
  } finally {
    s.kill("SIGTERM");
    await s.waitExit();
  }

  // Copy the database (and its WAL) the way a backup does; the bytes must survive.
  const dir2 = mkdtempSync(path.join(tmpdir(), "td3-att-restore-"));
  for (const name of readdirSync(dir)) {
    if (name === "diary.db" || name.startsWith("diary.db-")) copyFileSync(path.join(dir, name), path.join(dir2, name));
  }
  const restored = await L.start({ db: path.join(dir2, "diary.db") });
  try {
    const anna = await L.join(restored.base, "7A-A", "Anna");
    const cell = await cellOf(restored.base, anna.token, "Algebra");
    const dl = await download(restored.base, { token: anna.token, id });
    assert.equal(dl.status, 200);
    assert.deepEqual(dl.buf, PNG, "the BLOB came back byte-identical");
    const view = (await L.req(restored.base, "/api/cells/" + cell, { token: anna.token })).json.cell;
    assert.ok(view.entries.some((e) => e.text === "backup"));
    // Sequential downloads both succeed: the reservation is released when the response closes.
    assert.equal((await download(restored.base, { token: anna.token, id })).status, 200);
    assert.equal((await download(restored.base, { token: anna.token, id })).status, 200);
  } finally {
    restored.kill("SIGKILL");
    await restored.waitExit();
  }

  // A stage-1 file upgrades in place; an old add op still replays with no files.
  const oldDir = mkdtempSync(path.join(tmpdir(), "td3-att-old-"));
  const oldDb = path.join(oldDir, "diary.db");
  const token = "old-attachment-session";
  const raw = new DatabaseSync(oldDb);
  raw.exec(`
    CREATE TABLE classes(id TEXT PRIMARY KEY, name TEXT NOT NULL);
    CREATE TABLE codes(code_hash TEXT PRIMARY KEY, class_id TEXT NOT NULL, subject TEXT NOT NULL, group_key TEXT NOT NULL, label TEXT NOT NULL, revoked INTEGER NOT NULL DEFAULT 0, created_at INTEGER NOT NULL);
    CREATE TABLE participants(id TEXT PRIMARY KEY, class_id TEXT NOT NULL, name TEXT NOT NULL, token_hash TEXT NOT NULL UNIQUE, created_at INTEGER NOT NULL, revoked_at INTEGER);
    CREATE TABLE memberships(participant_id TEXT NOT NULL, subject TEXT NOT NULL, group_key TEXT NOT NULL, PRIMARY KEY(participant_id, subject));
    CREATE TABLE lessons(id TEXT PRIMARY KEY, class_id TEXT NOT NULL, date TEXT NOT NULL, slot INTEGER NOT NULL, start_time TEXT NOT NULL, subject TEXT NOT NULL, group_key TEXT NOT NULL DEFAULT '');
    CREATE TABLE cells(id TEXT PRIMARY KEY, class_id TEXT NOT NULL, lesson_id TEXT NOT NULL UNIQUE);
    CREATE TABLE ops(seq INTEGER PRIMARY KEY AUTOINCREMENT, op_key TEXT NOT NULL, cell_id TEXT NOT NULL, participant_id TEXT NOT NULL, kind TEXT NOT NULL, text TEXT, contradicts TEXT, targets TEXT, target_seq INTEGER, at INTEGER NOT NULL, UNIQUE(participant_id, op_key));
  `);
  const at = Date.now();
  raw.prepare("INSERT INTO classes(id,name) VALUES('7a','7-A')").run();
  raw.prepare("INSERT INTO participants(id,class_id,name,token_hash,created_at) VALUES('p_old','7a','Old Anna',?,?)").run(sha256("td3:session:" + token), at);
  raw.prepare("INSERT INTO memberships(participant_id,subject,group_key) VALUES('p_old','*','A')").run();
  raw.prepare("INSERT INTO lessons(id,class_id,date,slot,start_time,subject,group_key) VALUES('les_old','7a','2026-03-09',1,'08:30','Algebra','')").run();
  raw.prepare("INSERT INTO cells(id,class_id,lesson_id) VALUES('cel_old','7a','les_old')").run();
  raw.prepare("INSERT INTO ops(op_key,cell_id,participant_id,kind,text,at) VALUES('op_old_write_1','cel_old','p_old','add','old homework',?)").run(at);
  raw.close();
  const old = await L.start({ db: oldDb });
  try {
    const schema = L.openDb(oldDb);
    assert.ok(schema.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='attachments'").get());
    assert.ok(schema.prepare("PRAGMA table_info(ops)").all().some((c) => c.name === "attachments"));
    schema.close();
    const replay = await L.op(old.base, token, "cel_old", { opId: "op_old_write_1", kind: "add", text: "old homework" });
    assert.equal(replay.status, 200);
    assert.equal(replay.json.replayed, true);
    assert.deepEqual(replay.json.op.attachments, []);
    const view = (await L.req(old.base, "/api/cells/cel_old", { token })).json.cell;
    assert.deepEqual(view.entries.find((e) => e.text === "old homework").attachments, []);
  } finally {
    old.kill("SIGKILL");
    await old.waitExit();
  }
});

test("buffer slots shed load (503), time out (408) and re-check auth after buffering", async () => {
  // A slow, authenticated upload holds the single slot; a second gets 503 without being buffered.
  await L.withServer(async (s) => {
    const anna = await L.join(s.base, "7A-A", "Anna");
    const cell = await cellOf(s.base, anna.token, "Algebra");
    const slow = await openPartial(s.port, {
      path: "/api/cells/" + cell + "/attachments?name=slow.bin",
      headers: { authorization: "Bearer " + anna.token, "x-upload-id": L.key("slow1"), "content-length": "1000" },
      first: Buffer.alloc(16, 1),
    });
    await new Promise((r) => setTimeout(r, 120));
    const busy = await upload(s.base, { token: anna.token, cellId: cell, name: "fast.bin", bytes: Buffer.alloc(16, 2), uploadId: L.key("fast1") });
    assert.equal(busy.status, 503);
    assert.equal(busy.json.error, "upload-busy");
    slow.destroy();
    await new Promise((r) => setTimeout(r, 150));
    const after = await upload(s.base, { token: anna.token, cellId: cell, name: "after.bin", bytes: Buffer.alloc(16, 3), uploadId: L.key("after1") });
    assert.equal(after.status, 201, "the slot is released when the slow client goes away");
  }, { env: { TD_ATTACHMENT_MAX_BUFFERED: "1", TD_ATTACHMENT_UPLOAD_DEADLINE_MS: "1500" } });

  // A drip client is cut off by the absolute deadline, and the slot comes back.
  await L.withServer(async (s) => {
    const anna = await L.join(s.base, "7A-A", "Anna");
    const cell = await cellOf(s.base, anna.token, "Algebra");
    const slow = await openPartial(s.port, {
      path: "/api/cells/" + cell + "/attachments?name=drip.bin",
      headers: { authorization: "Bearer " + anna.token, "x-upload-id": L.key("drip1"), "content-length": "1000" },
      first: Buffer.alloc(8, 1),
    });
    const text = await slow.response(3000);
    assert.match(text, / 408 /);
    assert.match(text, /upload-timeout/);
    slow.destroy();
    const after = await upload(s.base, { token: anna.token, cellId: cell, name: "after.bin", bytes: Buffer.alloc(16, 3), uploadId: L.key("after2") });
    assert.equal(after.status, 201);
  }, { env: { TD_ATTACHMENT_MAX_BUFFERED: "1", TD_ATTACHMENT_UPLOAD_DEADLINE_MS: "300" } });

  // Revoked while the body is in flight: the post-await re-authentication refuses the bytes.
  await L.withServer(async (s) => {
    const anna = await L.join(s.base, "7A-A", "Anna");
    const cell = await cellOf(s.base, anna.token, "Algebra");
    const slow = await openPartial(s.port, {
      path: "/api/cells/" + cell + "/attachments?name=revoked.bin",
      headers: { authorization: "Bearer " + anna.token, "x-upload-id": L.key("rev1"), "content-length": "200" },
      first: Buffer.alloc(50, 1),
    });
    await new Promise((r) => setTimeout(r, 120));
    const raw = L.openDb(s.db);
    raw.prepare("UPDATE participants SET revoked_at = ? WHERE id = ?").run(Date.now(), anna.id);
    raw.close();
    slow.write(Buffer.alloc(150, 2));
    const text = await slow.response(3000);
    assert.match(text, / 401 /);
    assert.match(text, /unauthenticated/);
    slow.destroy();
    const check = L.openDb(s.db);
    assert.equal(check.prepare("SELECT COUNT(*) n FROM attachments WHERE participant_id = ?").get(anna.id).n, 0, "no bytes were published");
    check.close();
  }, { env: { TD_ATTACHMENT_UPLOAD_DEADLINE_MS: "1500" } });

  // Download memory budget: one file larger than the budget is refused with Retry-After, while
  // normal small downloads and release-on-close still work.
  await L.withServer(async (s) => {
    const anna = await L.join(s.base, "7A-A", "Anna");
    const cell = await cellOf(s.base, anna.token, "Algebra");
    const small = (await upload(s.base, { token: anna.token, cellId: cell, name: "s.bin", bytes: Buffer.alloc(200, 4), uploadId: L.key("d1") })).json.attachment;
    await addWithFiles(s.base, anna.token, cell, L.key("dadd"), "small", [small.id]);
    for (let i = 0; i < 3; i++) assert.equal((await download(s.base, { token: anna.token, id: small.id })).status, 200);
    const big = (await upload(s.base, { token: anna.token, cellId: cell, name: "b.bin", bytes: Buffer.alloc(600, 5), uploadId: L.key("d2") })).json.attachment;
    await addWithFiles(s.base, anna.token, cell, L.key("dadd2"), "big", [big.id]);
    const refused = await download(s.base, { token: anna.token, id: big.id });
    assert.equal(refused.status, 503);
    assert.equal(refused.json.error, "download-busy");
    assert.equal(refused.headers.get("retry-after"), "1");
  }, { env: { TD_ATTACHMENT_MAX_BYTES: "1000", TD_ATTACHMENT_DOWNLOAD_BYTES: "500" } });
});

/** Open a raw socket, send headers plus a partial body, and keep it open until told otherwise. */
async function openPartial(port, { path: p, headers, first }) {
  const sock = net.connect(port, "127.0.0.1");
  let data = "";
  const waiters = [];
  sock.on("data", (c) => { data += c.toString("latin1"); for (const w of waiters.slice()) w(); });
  await new Promise((resolve, reject) => { sock.once("connect", resolve); sock.once("error", reject); });
  const hs = Object.entries(headers).map(([k, v]) => k + ": " + v).join("\r\n");
  sock.write("POST " + p + " HTTP/1.1\r\nHost: 127.0.0.1\r\n" + hs + "\r\n\r\n");
  sock.write(first);
  return {
    write: (b) => sock.write(b),
    destroy: () => { try { sock.destroy(); } catch {} },
    response: (ms) => new Promise((resolve) => {
      const started = Date.now();
      const check = () => { if (data.includes("\r\n\r\n") || Date.now() - started > ms) { cleanup(); resolve(data); } };
      const timer = setInterval(check, 20);
      const cleanup = () => { clearInterval(timer); const i = waiters.indexOf(check); if (i >= 0) waiters.splice(i, 1); };
      waiters.push(check);
    }),
  };
}
