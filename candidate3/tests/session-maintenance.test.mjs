import { test } from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import crypto from 'node:crypto';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { openDb } from '../src/db.mjs';
import { createHostedAuth } from '../src/hosted-auth.mjs';
import { Vault, registerClass, createGuest } from '../src/diary-accounts.mjs';
import { ProviderError } from '../src/diary-provider.mjs';
import { csrfFor } from '../src/util.mjs';
import { sendJson, parseCookies } from '../src/http.mjs';
import * as store from '../src/store.mjs';

// Deterministic session-maintenance tests. No live provider and no real browser: every provider
// answer comes from a fake driver, and the clock is injected so retry windows are exact.

const TODAY = '2026-11-03';
const META = { schoolId: 'sch_maint', schoolName: 'Школа обслуживания', classId: 'cls_maint', className: '8А', year: '2026-2027' };
const T0 = 1_760_000_000_000;
const MIN = 60_000, HOUR = 60 * MIN;

const storageV1 = () => ({ cookies: [{ name: 'provider', value: 'v1', domain: '.gosuslugi.ru', path: '/', expires: 1_800_000_000 }], origins: [] });
const storageV2 = () => ({ cookies: [{ name: 'provider', value: 'v2', domain: '.gosuslugi.ru', path: '/', expires: 1_800_000_000 }], origins: [] });
const gradesFixture = () => ({ version: 2, marks: [{ id: 'm1', date: TODAY, subject: 'Алгебра', value: '5' }], years: [], periods: [], from: '2026-09-01', to: TODAY, complete: true });

function deferred() {
  let resolve;
  const promise = new Promise(r => { resolve = r; });
  return { promise, resolve };
}

function fakeDriver({ pupils, storage, error = null, gate = null, entered = null } = {}) {
  const driver = { closed: 0, restored: null, requests: 0 };
  driver.provider = {
    pupils: async () => {
      driver.requests++;
      if (entered) entered.resolve();
      if (gate) await gate.promise;
      if (error) throw error;
      return pupils ?? [{ id: 'pupil-1', label: 'Ученик', raw: {} }];
    },
    snapshots: async () => { throw new ProviderError('diary-still-loading'); }
  };
  driver.storage = async () => storage ?? storageV2();
  driver.close = async () => { driver.closed++; };
  return driver;
}

let sequence = 0;
function setup({ renewIntervalMs = 30 * MIN, maxBrowsers = 4, factory } = {}) {
  sequence++;
  const db = openDb(path.join(mkdtempSync(path.join(tmpdir(), 'td-maint-')), 'diary-' + sequence + '.db'));
  const key = crypto.randomBytes(32), vault = new Vault(key);
  let clockValue = T0;
  const clock = () => clockValue;
  const calls = [];
  const browserFactory = async storageState => {
    const driver = await (factory ? factory(storageState) : fakeDriver());
    driver.restored = storageState;
    calls.push(driver);
    return driver;
  };
  // createHostedAuth runs initAccounts, which owns the additive connection migration.
  const backend = createHostedAuth({ db, key, clock, renewIntervalMs: renewIntervalMs ?? undefined, maxBrowsers, browserFactory, ttlMs: 15 * MIN });
  registerClass(db, META, []);
  const participant = () => createGuest(db, { classId: META.classId, name: 'Ученик', groups: [] });
  return {
    db, vault, backend, browserFactory, calls, clock, participant,
    now: () => clockValue,
    advance: ms => { clockValue += ms; },
    close: async () => { await backend.close(); db.close(); }
  };
}

const rowOf = (db, pid) => db.prepare('SELECT * FROM diary_connections WHERE participant_id=?').get(pid);
const countRows = db => db.prepare('SELECT COUNT(*) n FROM diary_connections').get().n;

function connect(h, participantId, overrides = {}) {
  const payload = {
    storage: overrides.storage ?? storageV1(),
    studentId: overrides.studentId ?? 'pupil-1',
    metadata: META,
    grades: overrides.grades ?? gradesFixture()
  };
  const updatedAt = overrides.updatedAt ?? h.now() - MIN;
  const checkedAt = overrides.checkedAt ?? h.now() - MIN;
  const retryAt = overrides.retryAt ?? h.now() + 30 * MIN;
  h.db.prepare(`INSERT INTO diary_connections(participant_id,vault,updated_at,session_checked_at,session_retry_at,session_error)
    VALUES(?,?,?,?,?,?) ON CONFLICT(participant_id) DO UPDATE SET vault=excluded.vault,updated_at=excluded.updated_at,
    session_checked_at=excluded.session_checked_at,session_retry_at=excluded.session_retry_at,session_error=excluded.session_error`)
    .run(participantId, h.vault.seal(participantId, payload), updatedAt, checkedAt, retryAt, overrides.error ?? '');
  return payload;
}

async function serve(h) {
  const server = http.createServer(async (req, res) => {
    try {
      const url = new URL(req.url, 'http://' + req.headers.host);
      const raw = parseCookies(req.headers.cookie).td_session;
      const p = raw ? store.authenticate(h.db, raw) : null;
      if (await h.backend.handle(req, res, url, p ? { p, token: raw, via: 'cookie' } : null, TODAY)) return;
      sendJson(res, 404, { error: 'not-found' });
    } catch { sendJson(res, 500, { error: 'test-server-error' }); }
  });
  await new Promise(r => server.listen(0, '127.0.0.1', r));
  return { base: 'http://127.0.0.1:' + server.address().port, close: () => new Promise(r => server.close(r)) };
}

test('migration upgrades a real old three-column table, twice, preserving existing connections', async () => {
  const h = setup();
  try {
    const { p } = h.participant();
    const oldVault = h.vault.seal(p.id, { storage: storageV1(), studentId: 'pupil-1', metadata: META, grades: gradesFixture() });
    // Recreate the pre-maintenance schema exactly, with one existing connection row.
    h.db.exec('DROP TABLE diary_connections');
    h.db.exec('CREATE TABLE diary_connections(participant_id TEXT PRIMARY KEY REFERENCES participants(id), vault TEXT NOT NULL, updated_at INTEGER NOT NULL)');
    h.db.prepare('INSERT INTO diary_connections(participant_id,vault,updated_at) VALUES(?,?,?)').run(p.id, oldVault, 1234);
    assert.equal(h.db.prepare('PRAGMA table_info(diary_connections)').all().length, 3);
    // initAccounts runs on every createHostedAuth; run it twice to prove the ALTER is additive.
    for (let i = 0; i < 2; i++) {
      const instance = createHostedAuth({ db: h.db, key: h.vault.key, clock: h.clock,
        renewIntervalMs: 30 * MIN, browserFactory: h.browserFactory });
      await instance.close();
    }
    const columns = new Map(h.db.prepare('PRAGMA table_info(diary_connections)').all().map(c => [c.name, c]));
    for (const name of ['session_checked_at', 'session_retry_at', 'session_error']) {
      assert.ok(columns.has(name), name + ' was added by ALTER');
      assert.equal(columns.get(name).notnull, 1, name + ' is NOT NULL');
    }
    const row = rowOf(h.db, p.id);
    assert.equal(countRows(h.db), 1);
    assert.equal(row.vault, oldVault, 'the existing encrypted connection is preserved');
    assert.equal(row.updated_at, 1234, 'the grade timestamp is untouched');
    assert.equal(row.session_checked_at, 0);
    assert.equal(row.session_retry_at, 0);
    assert.equal(row.session_error, '');
    assert.deepEqual(h.vault.open(p.id, row.vault).grades, gradesFixture(), 'the migrated row still decrypts');
  } finally { await h.close(); }
});

test('the production default verifies closed-app connections every ten minutes without changing cached grades', async () => {
  const h = setup({ renewIntervalMs: null });
  try {
    const { p } = h.participant();
    const saved = connect(h, p.id, { retryAt: h.now() });
    const updatedAt = rowOf(h.db, p.id).updated_at;
    for (let i = 0; i < 3; i++) {
      assert.equal(await h.backend.maintain(), p.id);
      assert.equal(rowOf(h.db, p.id).session_retry_at, h.now() + 10 * MIN);
      assert.equal(rowOf(h.db, p.id).updated_at, updatedAt);
      assert.deepEqual(h.vault.open(p.id, rowOf(h.db, p.id).vault).grades, saved.grades);
      h.advance(9 * MIN);
      assert.equal(await h.backend.maintain(), null);
      h.advance(MIN);
    }
    assert.equal(h.calls.length, 3);
  } finally { await h.close(); }
});

test('a fresh connection waits for its renewal; a restarted due row is probed once', async () => {
  const h = setup();
  try {
    const { p } = h.participant();
    const payload = connect(h, p.id, { retryAt: h.now() + 30 * MIN });
    const originalUpdatedAt = rowOf(h.db, p.id).updated_at;
    assert.equal(await h.backend.maintain(), null);
    assert.equal(h.calls.length, 0, 'not probed before session_retry_at');

    // Restart semantics: a connection created before the feature (or a crashed process) is due.
    h.db.prepare('UPDATE diary_connections SET session_retry_at=0 WHERE participant_id=?').run(p.id);
    await h.backend.close();
    const restarted = createHostedAuth({ db: h.db, key: h.vault.key, clock: h.clock,
      renewIntervalMs: 30 * MIN, browserFactory: h.browserFactory, ttlMs: 15 * MIN });
    assert.equal(await restarted.maintain(), p.id);
    let row = rowOf(h.db, p.id);
    assert.equal(h.calls.length, 1);
    assert.equal(row.session_checked_at, h.now());
    assert.equal(row.session_retry_at, h.now() + 30 * MIN);
    assert.equal(row.session_error, '');
    assert.equal(row.updated_at, originalUpdatedAt, 'maintenance never touches the grade timestamp');

    assert.equal(await restarted.maintain(), null, 'not due again');
    assert.equal(h.calls.length, 1);
    h.advance(30 * MIN);
    assert.equal(await restarted.maintain(), p.id);
    assert.equal(h.calls.length, 2);
    assert.deepEqual(h.vault.open(p.id, rowOf(h.db, p.id).vault).storage, storageV2());
    await restarted.close();
  } finally { await h.close(); }
});

test('rotated provider state is encrypted and stored without touching grades or updated_at', async () => {
  const h = setup({ factory: () => fakeDriver({ storage: storageV2() }) });
  try {
    const { p } = h.participant();
    connect(h, p.id, { storage: storageV1(), retryAt: h.now(), checkedAt: 1000 });
    const before = rowOf(h.db, p.id);
    assert.equal(await h.backend.maintain(), p.id);
    const after = rowOf(h.db, p.id);
    const saved = h.vault.open(p.id, after.vault);
    assert.deepEqual(saved.storage, storageV2());
    assert.deepEqual(saved.grades, gradesFixture());
    assert.equal(saved.studentId, 'pupil-1');
    assert.deepEqual(saved.metadata, META);
    assert.notEqual(after.vault, before.vault, 'vault rewritten with rotated state');
    assert.equal(after.updated_at, before.updated_at);
    assert.equal(after.session_checked_at, h.now());
    assert.equal(after.session_error, '');
    assert.equal(h.calls.length, 1);
    assert.equal(h.calls[0].restored.cookies[0].value, 'v1', 'restored with the previous state');
    assert.ok(h.calls[0].closed >= 1);
  } finally { await h.close(); }
});

test('a genuine provider rejection records not-signed-in and backs off six hours', async () => {
  const h = setup({ factory: () => fakeDriver({ error: new ProviderError('not-signed-in') }) });
  try {
    const { p } = h.participant();
    connect(h, p.id, { retryAt: h.now(), checkedAt: 1000 });
    assert.equal(await h.backend.maintain(), null);
    let row = rowOf(h.db, p.id);
    assert.equal(row.session_error, 'not-signed-in');
    assert.ok(row.session_retry_at >= h.now() + 6 * HOUR);
    assert.equal(row.session_checked_at, 1000, 'last successful check is not rewritten');
    const kept = h.vault.open(p.id, row.vault);
    assert.deepEqual(kept.grades, gradesFixture(), 'cached grades survive a rejected session');
    assert.equal(kept.studentId, 'pupil-1');
    assert.equal(await h.backend.maintain(), null);
    assert.equal(h.calls.length, 1, 'six-hour backoff is honoured');
    h.advance(6 * HOUR - 1);
    assert.equal(await h.backend.maintain(), null);
    h.advance(1);
    await h.backend.maintain();
    assert.equal(h.calls.length, 2);
  } finally { await h.close(); }
});

test('transient failures retry in thirty minutes and preserve the previous error and grades', async () => {
  const h = setup({ factory: () => fakeDriver({ error: new ProviderError('provider-unavailable') }) });
  try {
    const { p } = h.participant();
    connect(h, p.id, { retryAt: h.now(), error: 'not-signed-in', checkedAt: 500 });
    await h.backend.maintain();
    const row = rowOf(h.db, p.id);
    assert.equal(row.session_error, 'not-signed-in', 'a transient error does not erase a known rejection');
    assert.equal(row.session_retry_at, h.now() + 30 * MIN);
    assert.equal(row.session_checked_at, 500);
    const kept = h.vault.open(p.id, row.vault);
    assert.deepEqual(kept.grades, gradesFixture(), 'cached grades survive a transient failure');
    assert.deepEqual(kept.storage, storageV2(), 'the latest browser state is retained for the retry');
    h.advance(30 * MIN - 1);
    assert.equal(await h.backend.maintain(), null);
    h.advance(1);
    await h.backend.maintain();
    assert.equal(h.calls.length, 2);
  } finally { await h.close(); }
});

test('a missing saved pupil is pupil-unavailable, not not-signed-in, and rotation is kept', async () => {
  const h = setup({ factory: () => fakeDriver({ pupils: [{ id: 'someone-else', label: 'Другой', raw: {} }], storage: storageV2() }) });
  try {
    const { p } = h.participant();
    connect(h, p.id, { retryAt: h.now() });
    await h.backend.maintain();
    const row = rowOf(h.db, p.id);
    assert.equal(row.session_error, 'pupil-unavailable');
    assert.notEqual(row.session_error, 'not-signed-in');
    assert.equal(row.session_retry_at, h.now() + 30 * MIN);
    const saved = h.vault.open(p.id, row.vault);
    assert.deepEqual(saved.storage, storageV2(), 'rotated credentials are not thrown away');
    assert.deepEqual(saved.grades, gradesFixture(), 'cached grades are preserved');
  } finally { await h.close(); }
});

test('maintenance deduplicates concurrent ticks and processes one connection per tick', async () => {
  const h = setup();
  try {
    const a = h.participant(), b = h.participant();
    connect(h, a.p.id, { retryAt: h.now(), checkedAt: 0 });
    connect(h, b.p.id, { retryAt: h.now(), checkedAt: 0 });
    const first = h.backend.maintain(), second = h.backend.maintain();
    assert.equal(first, second, 'the in-flight run is shared');
    await Promise.all([first, second]);
    assert.equal(h.calls.length, 1, 'at most one browser per tick');
    assert.equal(h.db.prepare('SELECT COUNT(*) n FROM diary_connections WHERE session_checked_at=?').get(h.now()).n, 1);
    assert.notEqual(await h.backend.maintain(), null, 'the other due connection is processed next');
    assert.equal(h.calls.length, 2);
    assert.equal(h.db.prepare('SELECT COUNT(*) n FROM diary_connections WHERE session_checked_at=?').get(h.now()).n, 2);
    assert.equal(await h.backend.maintain(), null, 'nothing is due once both were renewed');
  } finally { await h.close(); }
});

test('renewIntervalMs=0 disables maintenance entirely', async () => {
  const h = setup({ renewIntervalMs: 0 });
  try {
    const { p } = h.participant();
    connect(h, p.id, { retryAt: 0 });
    assert.equal(await h.backend.maintain(), null);
    assert.equal(h.calls.length, 0);
    assert.equal(rowOf(h.db, p.id).session_retry_at, 0);
  } finally { await h.close(); }
});

test('disconnect cancels an in-flight renewal and cannot resurrect the row', async () => {
  const gate = deferred(), entered = deferred();
  const h = setup({ factory: () => fakeDriver({ gate, entered }) });
  try {
    const { p } = h.participant();
    connect(h, p.id, { retryAt: h.now() });
    const run = h.backend.maintain();
    await entered.promise;                 // the provider request is in flight
    await h.backend.disconnect(p.id);
    assert.equal(countRows(h.db), 0);
    gate.resolve();
    await run;
    assert.equal(countRows(h.db), 0, 'a cancelled probe never writes the row back');
    assert.ok(h.calls[0].closed >= 1);
  } finally { await h.close(); }
});

test('reconnection while a probe is in flight wins the compare-and-swap', async () => {
  const gate = deferred(), entered = deferred();
  const h = setup({ factory: () => fakeDriver({ gate, entered, storage: storageV2() }) });
  try {
    const { p } = h.participant();
    connect(h, p.id, { retryAt: h.now(), storage: storageV1() });
    const run = h.backend.maintain();
    await entered.promise;
    // Another login finished for the same participant and replaced the connection.
    const fresh = { storage: { cookies: [{ name: 'provider', value: 'new-session', domain: '.gosuslugi.ru', path: '/' }] },
      studentId: 'pupil-1', metadata: META, grades: gradesFixture() };
    const freshVault = h.vault.seal(p.id, fresh);
    h.db.prepare('UPDATE diary_connections SET vault=?,session_checked_at=?,session_retry_at=?,session_error=? WHERE participant_id=?')
      .run(freshVault, h.now() + 5, h.now() + 40 * MIN, '', p.id);
    gate.resolve();
    await run;
    const row = rowOf(h.db, p.id);
    assert.equal(row.vault, freshVault, 'the newer connection is untouched');
    assert.equal(row.session_checked_at, h.now() + 5);
    assert.equal(h.vault.open(p.id, row.vault).storage.cookies[0].value, 'new-session');
  } finally { await h.close(); }
});

test('close cancels an in-flight renewal, closes its driver and settles promptly', async () => {
  const gate = deferred(), entered = deferred();
  const h = setup({ factory: () => fakeDriver({ gate, entered }) });
  try {
    const { p } = h.participant();
    connect(h, p.id, { retryAt: h.now(), checkedAt: 0 });
    const run = h.backend.maintain();
    await entered.promise;
    const closing = h.backend.close();
    assert.ok(h.calls[0].closed >= 1, 'close() closes the maintenance driver before awaiting it');
    gate.resolve();                 // a closed real browser would reject; let the fake answer
    await closing;
    await run;
    const row = rowOf(h.db, p.id);
    assert.equal(row.session_checked_at, 0, 'a cancelled probe writes nothing');
    assert.equal(row.session_retry_at, h.now(), 'the connection stays due for the next start');
  } finally { await h.close(); }
});

test('a transient failure with no earlier verdict is advisory provider-unavailable', async () => {
  const h = setup({ factory: () => fakeDriver({ error: new ProviderError('provider-unavailable') }) });
  try {
    const { p } = h.participant();
    connect(h, p.id, { retryAt: h.now(), checkedAt: 700 });
    await h.backend.maintain();
    const row = rowOf(h.db, p.id);
    assert.equal(row.session_error, 'provider-unavailable');
    assert.equal(row.session_checked_at, 700);
    assert.ok(row.session_retry_at < h.now() + HOUR, 'advisory failures retry in 30 minutes, not six hours');
    assert.deepEqual(h.vault.open(p.id, row.vault).grades, gradesFixture());
  } finally { await h.close(); }
});

test('a 403-style refusal stays transient and is never recorded as an expired session', async () => {
  const h = setup({ factory: () => fakeDriver({ error: new ProviderError('provider-forbidden') }) });
  try {
    const { p } = h.participant();
    connect(h, p.id, { retryAt: h.now() });
    await h.backend.maintain();
    const row = rowOf(h.db, p.id);
    assert.equal(row.session_error, 'provider-forbidden');
    assert.notEqual(row.session_error, 'not-signed-in');
    assert.equal(row.session_retry_at, h.now() + 30 * MIN);
    assert.deepEqual(h.vault.open(p.id, row.vault).grades, gradesFixture());
  } finally { await h.close(); }
});

test('manual sync keeps rotated state when data fails, and never changes grades or updated_at', async () => {
  const gate = deferred(), entered = deferred();
  // Renewal enabled, one browser slot: the held manual import must be the only launch.
  const h = setup({ maxBrowsers: 1, factory: () => fakeDriver({ gate, entered, storage: storageV2() }) });
  const server = await serve(h);
  try {
    const { token, p } = h.participant();
    connect(h, p.id, { storage: storageV1(), updatedAt: h.now() - 2 * MIN, retryAt: h.now() });
    const before = rowOf(h.db, p.id);
    const headers = { cookie: 'td_session=' + token, 'x-csrf-token': csrfFor(token), 'content-type': 'application/json' };
    // A manual import that is still running blocks background maintenance (one browser budget).
    const pending = fetch(server.base + '/api/diary/sync', { method: 'POST', headers, body: '{}' });
    await entered.promise;
    assert.equal(await h.backend.maintain(), null);
    assert.equal(h.calls.length, 1, 'no extra browser while the manual import holds the slot');
    gate.resolve();
    const res = await pending;
    assert.equal(res.status, 400);
    assert.equal((await res.json()).error, 'diary-still-loading');
    const after = rowOf(h.db, p.id);
    assert.equal(after.updated_at, before.updated_at, 'failed data phase does not advance the sync timestamp');
    const saved = h.vault.open(p.id, after.vault);
    assert.deepEqual(saved.storage, storageV2(), 'rotated credentials persisted');
    assert.deepEqual(saved.grades, gradesFixture(), 'grades preserved');
    assert.equal(after.session_checked_at, h.now(), 'the session itself was verified');
    assert.equal(after.session_retry_at, h.now() + 30 * MIN);
    assert.equal(after.session_error, '');

    const grades = await (await fetch(server.base + '/api/diary/grades', { headers })).json();
    assert.equal(grades.connected, true);
    assert.equal(grades.sessionCheckedAt, h.now());
    assert.equal(grades.sessionError, '');
    assert.equal(grades.marks[0].value, '5', 'cached grades remain readable');
  } finally { await server.close(); await h.close(); }
});

test('a manual sync with a missing pupil reports pupil-unavailable, not an expired session', async () => {
  const h = setup({ renewIntervalMs: 0, factory: () => fakeDriver({ pupils: [{ id: 'someone-else', label: 'Другой', raw: {} }] }) });
  const server = await serve(h);
  try {
    const { token, p } = h.participant();
    connect(h, p.id, { updatedAt: h.now() - 2 * MIN });
    const headers = { cookie: 'td_session=' + token, 'x-csrf-token': csrfFor(token), 'content-type': 'application/json' };
    const res = await fetch(server.base + '/api/diary/sync', { method: 'POST', headers, body: '{}' });
    assert.equal(res.status, 400);
    const body = await res.json();
    assert.equal(body.error, 'pupil-unavailable');
    assert.notEqual(body.error, 'not-signed-in');
    const row = rowOf(h.db, p.id);
    assert.equal(row.session_error, 'pupil-unavailable');
    assert.deepEqual(h.vault.open(p.id, row.vault).grades, gradesFixture());
  } finally { await server.close(); await h.close(); }
});

test('a rejected manual sync records the expiry and keeps cached grades', async () => {
  const h = setup({ renewIntervalMs: 0, factory: () => fakeDriver({ error: new ProviderError('not-signed-in') }) });
  const server = await serve(h);
  try {
    const { token, p } = h.participant();
    connect(h, p.id, { updatedAt: h.now() - 2 * MIN, checkedAt: 2000 });
    const headers = { cookie: 'td_session=' + token, 'x-csrf-token': csrfFor(token), 'content-type': 'application/json' };
    const res = await fetch(server.base + '/api/diary/sync', { method: 'POST', headers, body: '{}' });
    assert.equal(res.status, 400);
    assert.equal((await res.json()).error, 'not-signed-in');
    const row = rowOf(h.db, p.id);
    assert.equal(row.session_error, 'not-signed-in');
    assert.ok(row.session_retry_at >= h.now() + 6 * HOUR);
    assert.equal(row.session_checked_at, 2000);
    assert.deepEqual(h.vault.open(p.id, row.vault).grades, gradesFixture());
    // The HTML grades page keeps working from the cache while the session is flagged.
    const page = await fetch(server.base + '/grades', { headers });
    assert.equal(page.status, 200);
    assert.ok((await page.text()).includes('Алгебра'), 'cached grades still render');
  } finally { await server.close(); await h.close(); }
});

test('a real logout during an in-flight manual sync cannot resurrect the connection', async () => {
  const gate = deferred(), entered = deferred();
  const h = setup({ renewIntervalMs: 0, factory: () => fakeDriver({ gate, entered, storage: storageV2() }) });
  const server = await serve(h);
  try {
    const { token, p } = h.participant();
    connect(h, p.id, { updatedAt: h.now() - 2 * MIN });
    const headers = { cookie: 'td_session=' + token, 'x-csrf-token': csrfFor(token), 'content-type': 'application/json' };
    const pending = fetch(server.base + '/api/diary/sync', { method: 'POST', headers, body: '{}' });
    await entered.promise;
    const logout = await fetch(server.base + '/api/diary/logout', { method: 'POST', headers, body: '{}' });
    assert.equal(logout.status, 200);
    assert.equal(countRows(h.db), 0, 'logout removed the connection');
    assert.equal(store.authenticate(h.db, token), null, 'the local session is revoked');
    gate.resolve();                       // the provider answers after the local authority is gone
    const res = await pending;
    assert.equal(res.status, 400);
    assert.equal((await res.json()).error, 'unauthenticated');
    assert.equal(countRows(h.db), 0, 'the abandoned sync did not write the connection back');
    assert.ok(h.calls[0].closed >= 1);
  } finally { await server.close(); await h.close(); }
});

test('a background renewal holding the only browser slot refuses a new login', async () => {
  const gate = deferred(), entered = deferred();
  const h = setup({ maxBrowsers: 1, factory: () => fakeDriver({ gate, entered }) });
  const server = await serve(h);
  try {
    const { p } = h.participant();
    connect(h, p.id, { retryAt: h.now() });
    const run = h.backend.maintain();
    await entered.promise;                // maintenance now owns the single browser slot
    const page = await fetch(server.base + '/auth');
    assert.equal(page.status, 200);
    const cookie = page.headers.get('set-cookie').split(';')[0];
    const secret = decodeURIComponent(cookie.slice(cookie.indexOf('=') + 1));
    const start = await fetch(server.base + '/auth/start', { method: 'POST',
      headers: { cookie, 'x-csrf-token': csrfFor(secret), 'content-type': 'application/json' }, body: '{}' });
    assert.equal(start.status, 429);
    assert.equal((await start.json()).error, 'browser-busy');
    assert.equal(h.calls.length, 1, 'no interactive browser was launched');
    gate.resolve();
    await run;
  } finally { await server.close(); await h.close(); }
});
