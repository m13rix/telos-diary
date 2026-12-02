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
import { classMetadata, ProviderError, federalIntervals, syncRange } from '../src/diary-provider.mjs';
import { localDiaryDate } from '../src/diary-refresh.mjs';
import { csrfFor } from '../src/util.mjs';
import { sendJson, parseCookies } from '../src/http.mjs';
import * as store from '../src/store.mjs';

// Deterministic automatic data-refresh tests: a fake provider answers the incremental collector,
// a fake driver replaces the browser, and the clock is injected. The fixed instant is late UTC on
// 3 November, i.e. 01:30 on 4 November in Moscow, so the Moscow date differs from the UTC date.
const NOW = Date.parse('2026-11-03T22:30:00Z');
const TODAY = '2026-11-04';
const MIN = 60_000, HOUR = 60 * MIN, DAY = 24 * HOUR;
const LESSON_END = Date.parse('2026-11-04T02:00:00+03:00'); // 30 minutes after NOW

const PUPILS = [{ id: 'pupil-1', label: 'Ученик', raw: { student_birth_date: '2013-01-01', class_id: 'class-1' } }];
const CLASSES = [{ obj_type: 'student_classes', data: [{ academ_year: 2026, class_id: 'class-1', school_id: 'school-1',
  short_name: 'Школа обновлений', class_num: 8, class_letter: 'А', periods: [
    { period_id: 'semester-1', period_num: '1', period_type_descrioption: 'полугодие', period_is_study: false,
      period_start_date: '2026-09-01', period_end_date: '2026-12-30', class_start_date: '2026-09-01', class_end_date: '2027-08-31' },
    { period_id: 'teaching-1', period_is_study: true, period_start_date: '2026-09-01', period_end_date: '2026-10-27',
      class_start_date: '2026-09-01', class_end_date: '2027-08-31' },
    { period_id: 'teaching-2', period_is_study: true, period_start_date: '2026-11-05', period_end_date: '2026-12-30',
      class_start_date: '2026-09-01', class_end_date: '2027-08-31' },
  ] }] }];
const LESSONS = [{ obj_id: 'lesson-live', lesson_id: 'lesson-live', subject_name: 'Алгебра',
  start_datetime: '2026-11-04T01:40:00+03:00', end_datetime: '2026-11-04T02:00:00+03:00' }];
const MARKS = [{ obj_id: 'mark-current', mark_date: '2026-10-19', subject_name: 'Алгебра', mark_value1: '5', period_id: 'semester-1' }];
const META = classMetadata(PUPILS[0], CLASSES, TODAY);
const SAVED_GRADES = () => ({ version: 2, complete: true,
  years: [{ id: '2026-2027', name: '2026/2027', from: '2026-09-01', to: '2027-08-31' }], periods: [], stats: [],
  marks: [{ id: 'archived', date: '2025-10-06', subject: 'Алгебра', value: '4' }], from: '2025-09-01', to: '2026-10-01' });
const storageV1 = () => ({ cookies: [{ name: 'provider', value: 'v1', domain: '.gosuslugi.ru', path: '/', expires: 1_800_000_000 }], origins: [] });
const storageV2 = () => ({ cookies: [{ name: 'provider', value: 'v2', domain: '.gosuslugi.ru', path: '/', expires: 1_800_000_000 }], origins: [] });

function deferred() {
  let resolve;
  const promise = new Promise(r => { resolve = r; });
  return { promise, resolve };
}

function makeProvider({ pupilsError = null, snapshotsError = null, objectsError = null } = {}) {
  const calls = { pupils: 0, snapshots: [], objects: [] };
  const provider = {
    async pupils() {
      calls.pupils++;
      if (pupilsError) throw pupilsError;
      return PUPILS;
    },
    async snapshots(id, from, to, types) {
      calls.snapshots.push({ id, from, to, types });
      if (snapshotsError) throw snapshotsError;
      return types.map(type => ({ obj_type: type, data: type === 'student_classes' ? CLASSES[0].data
        : type === 'student_lessons' ? LESSONS.filter(l => { const d = l.start_datetime.slice(0, 10); return d >= from && d <= to; })
        : [] }));
    },
    async objects(id, requests) {
      calls.objects.push(...requests);
      if (objectsError) throw objectsError;
      return requests.map(r => ({ ...r, data_status: 'snapshot', data: r.obj_type === 'student_marks'
        ? MARKS.filter(m => federalIntervals(m.mark_date, m.mark_date).includes(r.interval_id)) : [] }));
    },
  };
  return { provider, calls };
}

function fakeDriver({ provider, storage = storageV1(), gate = null, entered = null, gateOn = 'pupils' } = {}) {
  const driver = { closed: 0, restored: null };
  const wrapped = {};
  for (const name of ['pupils', 'snapshots', 'objects']) wrapped[name] = async (...args) => {
    if (gateOn === name) { entered?.resolve(); if (gate) await gate.promise; }
    return provider[name](...args);
  };
  driver.provider = wrapped;
  driver.storage = async () => storage;
  driver.close = async () => { driver.closed++; };
  return driver;
}

let sequence = 0;
function setup({ factory = () => fakeDriver({ provider: makeProvider().provider }), renewIntervalMs = 30 * MIN, maxBrowsers = 4 } = {}) {
  sequence++;
  const db = openDb(path.join(mkdtempSync(path.join(tmpdir(), 'td-auto-')), 'diary-' + sequence + '.db'));
  const key = crypto.randomBytes(32), vault = new Vault(key);
  let clockValue = NOW;
  const calls = [];
  const browserFactory = async storageState => {
    const driver = await factory(storageState);
    driver.restored = storageState;
    calls.push(driver);
    return driver;
  };
  const backend = createHostedAuth({ db, key, clock: () => clockValue, renewIntervalMs, maxBrowsers, browserFactory, ttlMs: 15 * MIN });
  registerClass(db, META, []);
  const participant = () => createGuest(db, { classId: META.classId, name: 'Ученик', groups: [] });
  return {
    db, vault, backend, calls, participant, factory, browserFactory,
    now: () => clockValue,
    advance: ms => { clockValue += ms; },
    close: async () => { await backend.close(); db.close(); }
  };
}

const rowOf = (db, pid) => db.prepare('SELECT * FROM diary_connections WHERE participant_id=?').get(pid);
const countRows = db => db.prepare('SELECT COUNT(*) n FROM diary_connections').get().n;

function connect(h, participantId, overrides = {}) {
  const payload = { storage: overrides.storage ?? storageV1(), studentId: 'pupil-1', metadata: META,
    grades: overrides.grades ?? SAVED_GRADES(), lessonEnds: overrides.lessonEnds ?? [] };
  h.db.prepare(`INSERT INTO diary_connections(participant_id,vault,updated_at,session_checked_at,session_retry_at,session_error,
      sync_next_at,sync_retry_at,sync_error) VALUES(?,?,?,?,?,?,?,?,?)
    ON CONFLICT(participant_id) DO UPDATE SET vault=excluded.vault,updated_at=excluded.updated_at,
      session_checked_at=excluded.session_checked_at,session_retry_at=excluded.session_retry_at,session_error=excluded.session_error,
      sync_next_at=excluded.sync_next_at,sync_retry_at=excluded.sync_retry_at,sync_error=excluded.sync_error`)
    .run(participantId, h.vault.seal(participantId, payload), overrides.updatedAt ?? h.now() - 5 * MIN,
      overrides.checkedAt ?? h.now() - 5 * MIN, overrides.sessionRetryAt ?? h.now() + 30 * MIN,
      overrides.sessionError ?? '', overrides.syncNextAt ?? 0, overrides.syncRetryAt ?? 0, overrides.syncError ?? '');
  return payload;
}

async function serve(h) {
  const server = http.createServer(async (req, res) => {
    try {
      const url = new URL(req.url, 'http://' + req.headers.host);
      const header = String(req.headers.authorization || '');
      const raw = header.startsWith('Bearer ') ? header.slice(7) : parseCookies(req.headers.cookie).td_session;
      const p = raw ? store.authenticate(h.db, raw) : null;
      const via = header.startsWith('Bearer ') ? 'bearer' : 'cookie';
      if (await h.backend.handle(req, res, url, p ? { p, token: raw, via } : null, TODAY)) return;
      sendJson(res, 404, { error: 'not-found' });
    } catch { sendJson(res, 500, { error: 'test-server-error' }); }
  });
  await new Promise(r => server.listen(0, '127.0.0.1', r));
  return { base: 'http://127.0.0.1:' + server.address().port, close: () => new Promise(r => server.close(r)) };
}

test('guest refresh calls answer connected:false without a browser; cookie POST needs CSRF', async () => {
  const h = setup({ factory: () => { throw new Error('guest refresh must not launch a browser'); } });
  const server = await serve(h);
  try {
    const get = await fetch(server.base + '/api/diary/refresh');
    assert.equal(get.status, 200);
    const guest = await get.json();
    assert.deepEqual(guest, { connected: false, syncing: false, updatedAt: null, nextSyncAt: null, error: '', sessionError: '' });
    const post = await fetch(server.base + '/api/diary/refresh', { method: 'POST', headers: { 'content-type': 'application/json' }, body: '{}' });
    assert.equal(post.status, 200);
    assert.equal((await post.json()).queued, false);

    const { token, p } = h.participant();
    connect(h, p.id, { syncNextAt: h.now() + HOUR });
    const noCsrf = await fetch(server.base + '/api/diary/refresh', { method: 'POST',
      headers: { cookie: 'td_session=' + token, 'content-type': 'application/json' }, body: '{}' });
    assert.equal(noCsrf.status, 403);
    assert.equal(h.calls.length, 0);
  } finally { await server.close(); await h.close(); }
});

test('GET refresh returns only safe timestamps and codes; Bearer POST needs no CSRF', async () => {
  const h = setup();
  const server = await serve(h);
  try {
    const { token, p } = h.participant();
    connect(h, p.id, { syncNextAt: h.now() + HOUR, syncError: 'provider-unavailable', sessionError: 'not-signed-in' });
    const res = await fetch(server.base + '/api/diary/refresh', { headers: { cookie: 'td_session=' + token } });
    assert.equal(res.status, 200);
    const text = await res.text();
    assert.ok(!text.includes(h.vault.open(p.id, rowOf(h.db, p.id).vault).storage.cookies[0].value), 'the provider session never leaves');
    for (const forbidden of ['vault', 'storage', 'studentId', 'grades']) assert.ok(!text.includes(forbidden), forbidden + ' is not exposed');
    assert.deepEqual(JSON.parse(text), { connected: true, syncing: false, updatedAt: h.now() - 5 * MIN,
      nextSyncAt: h.now() + HOUR, error: 'provider-unavailable', sessionError: 'not-signed-in' });

    // A confirmed sign-in problem is not retried by an app open, with any credential type.
    const blocked = await fetch(server.base + '/api/diary/refresh', { method: 'POST',
      headers: { authorization: 'Bearer ' + token, 'content-type': 'application/json' }, body: '{}' });
    assert.equal(blocked.status, 200);
    assert.equal((await blocked.json()).queued, false);
    assert.equal(h.calls.length, 0);
  } finally { await server.close(); await h.close(); }
});

test('app-open POST queues one import, uses the real Moscow date and schedules the lesson bell', async () => {
  const p = makeProvider();
  const h = setup({ factory: () => fakeDriver({ provider: p.provider, storage: storageV2() }) });
  const server = await serve(h);
  try {
    const { token, p: participant } = h.participant();
    connect(h, participant.id, { storage: storageV1(), syncNextAt: h.now() + HOUR, syncError: 'provider-unavailable', syncRetryAt: 0 });
    const res = await fetch(server.base + '/api/diary/refresh', { method: 'POST',
      headers: { cookie: 'td_session=' + token, 'x-csrf-token': csrfFor(token), 'content-type': 'application/json' }, body: '{}' });
    assert.equal(res.status, 202);
    const queued = await res.json();
    assert.equal(queued.queued, true);
    assert.equal(queued.nextSyncAt, NOW, 'the queued row is due immediately');
    // The kick may start the work, but the response never waits for it: the shared tick owns it.
    assert.equal(localDiaryDate(NOW), '2026-11-04', 'the fixture instant is already the next Moscow day');
    // The background kick may already have finished; awaiting tick is idempotent either way.
    await h.backend.tick();

    const range = syncRange('2026-11-04');
    assert.deepEqual(p.calls.snapshots[0].from, range.from);
    assert.deepEqual(p.calls.snapshots[0].to, range.to);
    assert.equal(p.calls.snapshots.length, 1, 'incremental update, not six weeks of discovery');
    const row = rowOf(h.db, participant.id);
    assert.equal(row.updated_at, NOW);
    assert.equal(row.sync_next_at, LESSON_END, 'the next lesson end comes before the hourly fallback');
    assert.equal(row.sync_retry_at, 0);
    assert.equal(row.sync_error, '');
    assert.equal(row.session_checked_at, NOW);
    assert.equal(row.session_retry_at, NOW + 30 * MIN);
    const saved = h.vault.open(participant.id, row.vault);
    assert.deepEqual(saved.storage, storageV2(), 'rotated provider state is checkpointed');
    assert.equal(saved.lessonEnds.length, 1);
    assert.equal(saved.lessonEnds[0].endAt, LESSON_END);
    assert.ok(saved.grades.marks.some(m => m.id === 'archived' && m.value === '4'), 'archived grades are preserved');
    assert.ok(saved.grades.marks.some(m => m.date === '2026-10-19' && m.value === '5'), 'current-year grades were refreshed');
    assert.equal(h.calls.length, 1);
    assert.equal(h.calls[0].restored.cookies[0].value, 'v1');
    assert.ok(h.calls[0].closed >= 1);
    // Nothing is due now: the timer would not launch another browser.
    assert.equal(h.backend.refreshDue(), null);
  } finally { await server.close(); await h.close(); }
});

test('a successful import debounces app opens for a minute; a later open refreshes again', async () => {
  const h = setup({ factory: () => fakeDriver({ provider: makeProvider().provider }) });
  const server = await serve(h);
  try {
    const { token, p } = h.participant();
    connect(h, p.id, { syncNextAt: 0 });
    const headers = { cookie: 'td_session=' + token, 'x-csrf-token': csrfFor(token), 'content-type': 'application/json' };
    assert.equal((await fetch(server.base + '/api/diary/refresh', { method: 'POST', headers, body: '{}' })).status, 202);
    await h.backend.tick();
    assert.equal(h.calls.length, 1);
    const updatedAt = rowOf(h.db, p.id).updated_at;

    h.advance(30_000);
    const debounced = await fetch(server.base + '/api/diary/refresh', { method: 'POST', headers, body: '{}' });
    assert.equal(debounced.status, 200);
    assert.equal((await debounced.json()).queued, false);
    await h.backend.tick();
    assert.equal(h.calls.length, 1, 'no second browser inside the 60s debounce');

    h.advance(31_000);
    const later = await fetch(server.base + '/api/diary/refresh', { method: 'POST', headers, body: '{}' });
    assert.equal(later.status, 202);
    assert.equal((await later.json()).queued, true);
    await h.backend.tick();
    assert.equal(h.calls.length, 2);
    assert.equal(rowOf(h.db, p.id).updated_at, updatedAt + 61_000);
  } finally { await server.close(); await h.close(); }
});

test('a transient data failure keeps cached grades, retries the data in five minutes and the session in thirty', async () => {
  const h = setup({ factory: () => fakeDriver({ provider: makeProvider({ snapshotsError: new ProviderError('provider-unavailable') }).provider }) });
  try {
    const { p } = h.participant();
    connect(h, p.id, { sessionRetryAt: 0, syncNextAt: 0 });
    const before = rowOf(h.db, p.id);
    assert.equal(await h.backend.tick(), p.id, 'a failed import still owns the tick slot');
    const row = rowOf(h.db, p.id);
    assert.equal(row.updated_at, before.updated_at, 'the grade timestamp only advances on success');
    assert.equal(row.sync_error, 'provider-unavailable');
    assert.equal(row.sync_retry_at, NOW + 5 * MIN);
    assert.equal(row.sync_next_at, NOW + 5 * MIN);
    assert.equal(row.session_error, '');
    assert.equal(row.session_retry_at, NOW + 30 * MIN, 'session maintenance keeps its own cadence');
    const kept = h.vault.open(p.id, row.vault);
    assert.deepEqual(kept.grades, SAVED_GRADES(), 'cached grades are not replaced by a failed refresh');
    assert.equal(kept.studentId, 'pupil-1');
    // No spin: neither the timer nor an app open may retry before the five-minute window.
    assert.equal(h.backend.refreshDue(), null);
    assert.equal(await h.backend.tick(), null);
    assert.equal(h.calls.length, 1);
    h.advance(5 * MIN);
    assert.equal(h.backend.refreshDue(), p.id);
  } finally { await h.close(); }
});

test('a confirmed sign-in failure backs off six hours and survives a server restart', async () => {
  const h = setup({ factory: () => fakeDriver({ provider: makeProvider({ pupilsError: new ProviderError('not-signed-in') }).provider }) });
  try {
    const { p } = h.participant();
    connect(h, p.id, { sessionRetryAt: 0, syncNextAt: 0, checkedAt: 1000 });
    const before = rowOf(h.db, p.id);
    assert.equal(await h.backend.tick(), p.id);
    let row = rowOf(h.db, p.id);
    assert.equal(row.session_error, 'not-signed-in');
    assert.equal(row.sync_error, 'not-signed-in');
    assert.equal(row.sync_retry_at, NOW + 6 * HOUR);
    assert.equal(row.sync_next_at, NOW + 6 * HOUR);
    assert.equal(row.session_retry_at, NOW + 6 * HOUR);
    assert.equal(row.updated_at, before.updated_at);
    assert.deepEqual(h.vault.open(p.id, row.vault).grades, SAVED_GRADES());
    assert.equal(await h.backend.tick(), null, 'seven-hour style replays are not attempted');

    // Restart semantics: the persisted retry window keeps holding after a new process starts.
    await h.backend.close();
    const restarted = createHostedAuth({ db: h.db, key: h.vault.key, clock: h.now, renewIntervalMs: 30 * MIN,
      browserFactory: h.browserFactory });
    assert.equal(await restarted.tick(), null);
    assert.equal(rowOf(h.db, p.id).sync_retry_at, NOW + 6 * HOUR);
    assert.equal(h.calls.length, 1, 'a restarted due row with a live backoff launches nothing');
    h.advance(6 * HOUR);
    // A confirmed sign-in verdict parks the DATA refresh until the interactive flow reconnects.
    // Once the session backoff lapses the timer may still make one session-only probe, which must
    // leave the cached data and the data schedule untouched.
    const rowBefore = rowOf(h.db, p.id);
    assert.equal(await restarted.tick(), null);
    assert.equal(h.calls.length, 2, 'one session probe, never a second data import');
    const rowAfter = rowOf(h.db, p.id);
    assert.equal(rowAfter.session_error, 'not-signed-in');
    assert.equal(rowAfter.sync_error, 'not-signed-in');
    assert.equal(rowAfter.sync_retry_at, rowBefore.sync_retry_at, 'the data schedule is untouched');
    assert.equal(rowAfter.sync_next_at, rowBefore.sync_next_at);
    assert.equal(rowAfter.updated_at, rowBefore.updated_at);
    await restarted.close();
  } finally { await h.close(); }
});

test('a migrated or crashed row with no schedule is processed exactly once after restart', async () => {
  const p = makeProvider();
  const h = setup({ factory: () => fakeDriver({ provider: p.provider }) });
  try {
    const { p: participant } = h.participant();
    connect(h, participant.id, { syncNextAt: 0, syncRetryAt: 0 });
    await h.backend.close();
    const restarted = createHostedAuth({ db: h.db, key: h.vault.key, clock: h.now, renewIntervalMs: 30 * MIN,
      browserFactory: async () => fakeDriver({ provider: p.provider }) });
    assert.equal(await restarted.tick(), participant.id);
    const row = rowOf(h.db, participant.id);
    assert.equal(row.updated_at, NOW);
    assert.equal(row.sync_next_at, LESSON_END);
    assert.equal(await restarted.tick(), null, 'the backlog is processed once, not on every tick');
    await restarted.close();
  } finally { await h.close(); }
});

test('close cancels an automatic import, closes its browser and leaves the row due', async () => {
  const gate = deferred(), entered = deferred();
  const h = setup({ factory: () => fakeDriver({ provider: makeProvider().provider, gate, entered, gateOn: 'snapshots' }) });
  try {
    const { p } = h.participant();
    connect(h, p.id, { syncNextAt: 0, sessionRetryAt: h.now() + HOUR });
    const before = rowOf(h.db, p.id);
    const run = h.backend.tick();
    await entered.promise;
    const closing = h.backend.close();
    assert.ok(h.calls[0].closed >= 1, 'the browser is closed before close() awaits it');
    gate.resolve();
    await closing;
    await run;
    const row = rowOf(h.db, p.id);
    assert.equal(row.updated_at, before.updated_at, 'a cancelled import commits nothing');
    assert.equal(row.sync_next_at, 0, 'the row stays due for the next start');
    assert.equal(row.sync_error, '');
  } finally { await h.close(); }
});

test('disconnect cancels an automatic import instead of returning 409, and removes the row', async () => {
  const gate = deferred(), entered = deferred();
  const h = setup({ factory: () => fakeDriver({ provider: makeProvider().provider, gate, entered, gateOn: 'snapshots' }) });
  const server = await serve(h);
  try {
    const { token, p } = h.participant();
    connect(h, p.id, { syncNextAt: 0, sessionRetryAt: h.now() + HOUR });
    const run = h.backend.tick();
    await entered.promise;
    const res = await fetch(server.base + '/api/diary/disconnect', { method: 'POST',
      headers: { cookie: 'td_session=' + token, 'x-csrf-token': csrfFor(token), 'content-type': 'application/json' }, body: '{}' });
    assert.equal(res.status, 200);
    assert.equal(countRows(h.db), 0);
    gate.resolve();
    await run;
    assert.equal(countRows(h.db), 0, 'the cancelled automatic import cannot resurrect the row');
  } finally { await server.close(); await h.close(); }
});

test('a manual sync keeps the one task slot, coalesces app opens and still returns 409 to disconnect', async () => {
  const gate = deferred(), entered = deferred();
  const h = setup({ maxBrowsers: 1, factory: () => fakeDriver({ provider: makeProvider().provider, gate, entered, gateOn: 'pupils' }) });
  const server = await serve(h);
  try {
    const { token, p } = h.participant();
    connect(h, p.id, { updatedAt: h.now() - 2 * MIN, sessionRetryAt: h.now() + HOUR, syncNextAt: h.now() + HOUR });
    const headers = { cookie: 'td_session=' + token, 'x-csrf-token': csrfFor(token), 'content-type': 'application/json' };
    const manual = fetch(server.base + '/api/diary/sync', { method: 'POST', headers, body: '{}' });
    await entered.promise;
    assert.equal(await h.backend.tick(), null, 'no automatic browser while the manual import owns the slot');
    const open = await fetch(server.base + '/api/diary/refresh', { method: 'POST', headers, body: '{}' });
    assert.equal(open.status, 202);
    assert.equal((await open.json()).queued, true, 'app open coalesces on the in-flight import');
    const blocked = await fetch(server.base + '/api/diary/disconnect', { method: 'POST', headers, body: '{}' });
    assert.equal(blocked.status, 409);
    assert.equal((await blocked.json()).error, 'request-in-progress');
    gate.resolve();
    const done = await manual;
    assert.equal(done.status, 200);
    const row = rowOf(h.db, p.id);
    assert.equal(row.updated_at, h.now());
    assert.equal(row.sync_retry_at, 0);
    assert.equal(row.sync_error, '');
    assert.equal(h.calls.length, 1, 'manual and automatic work share one browser slot');
    assert.equal(await h.backend.tick(), null);
  } finally { await server.close(); await h.close(); }
});

test('a failed automatic import does not launch a session probe in the same tick', async () => {
  const h = setup({ factory: () => fakeDriver({ provider: makeProvider({ objectsError: new ProviderError('provider-forbidden') }).provider }) });
  try {
    const { p } = h.participant();
    // Both a session check and a data refresh are due at the same instant.
    connect(h, p.id, { checkedAt: 0, sessionRetryAt: 0, syncNextAt: 0 });
    assert.equal(await h.backend.tick(), p.id);
    assert.equal(h.calls.length, 1, 'one tick launches at most one browser');
    const row = rowOf(h.db, p.id);
    assert.equal(row.sync_error, 'provider-forbidden');
    assert.equal(row.sync_retry_at, NOW + 5 * MIN);
    assert.equal(row.session_retry_at, NOW + 30 * MIN);
  } finally { await h.close(); }
});

test('the timer dispatches the hourly and lesson-end refreshes without any app open', async () => {
  const p = makeProvider();
  const h = setup({ factory: () => fakeDriver({ provider: p.provider }) });
  try {
    const { p: participant } = h.participant();
    connect(h, participant.id, { syncNextAt: 0, sessionRetryAt: h.now() + HOUR });
    // Tick #1: the normal background path, exactly what the 15s timer does.
    assert.equal(await h.backend.tick(), participant.id);
    assert.equal(p.calls.snapshots.length, 1);
    assert.equal(rowOf(h.db, participant.id).updated_at, NOW);
    assert.equal(rowOf(h.db, participant.id).sync_next_at, LESSON_END, 'the lesson bell is next');

    // Tick #2: the clock reaches the lesson end, so the bell refresh runs.
    h.advance(LESSON_END - NOW);
    assert.equal(h.backend.refreshDue(), participant.id);
    assert.equal(await h.backend.tick(), participant.id);
    assert.equal(p.calls.snapshots.length, 2);
    assert.equal(rowOf(h.db, participant.id).updated_at, LESSON_END);
    assert.equal(rowOf(h.db, participant.id).sync_next_at, LESSON_END + HOUR, 'the elapsed bell falls back to hourly');

    // Tick #3: the hourly fallback fires with no POST, no open and no manual sync.
    h.advance(HOUR);
    assert.equal(h.backend.refreshDue(), participant.id);
    assert.equal(await h.backend.tick(), participant.id);
    assert.equal(p.calls.snapshots.length, 3);
    assert.equal(rowOf(h.db, participant.id).updated_at, LESSON_END + HOUR);
    assert.equal(rowOf(h.db, participant.id).sync_next_at, LESSON_END + 2 * HOUR);
    assert.equal(h.calls.length, 3, 'one browser per dispatched refresh');
    assert.equal(h.backend.refreshDue(), null);
  } finally { await h.close(); }
});

test('a late 401 after a successful pupil list is recorded as a session failure', async () => {
  const h = setup({ factory: () => fakeDriver({ provider: makeProvider({ objectsError: new ProviderError('not-signed-in') }).provider }) });
  try {
    const { p } = h.participant();
    connect(h, p.id, { checkedAt: 1000, sessionRetryAt: 0, syncNextAt: 0 });
    assert.equal(await h.backend.tick(), p.id);
    const row = rowOf(h.db, p.id);
    // Pupils answered (verified) but the required grade request said 401: that is still auth.
    assert.equal(row.session_error, 'not-signed-in');
    assert.equal(row.sync_error, 'not-signed-in');
    assert.equal(row.session_retry_at, NOW + 6 * HOUR);
    assert.equal(row.sync_retry_at, NOW + 6 * HOUR);
    assert.equal(row.session_checked_at, 1000, 'a rejected probe does not claim a fresh success');
    assert.equal(row.updated_at, NOW - 5 * MIN, 'cached data is kept');
  } finally { await h.close(); }
});

test('a verified probe clears a stale not-signed-in verdict when the data phase fails transiently', async () => {
  const h = setup({ factory: () => fakeDriver({ provider: makeProvider({ snapshotsError: new ProviderError('provider-unavailable') }).provider }) });
  const server = await serve(h);
  try {
    const { token, p } = h.participant();
    connect(h, p.id, { updatedAt: h.now() - 5 * MIN, checkedAt: 1000, sessionError: 'not-signed-in',
      sessionRetryAt: h.now() + 6 * HOUR, syncNextAt: h.now() + HOUR });
    const res = await fetch(server.base + '/api/diary/sync', { method: 'POST',
      headers: { cookie: 'td_session=' + token, 'x-csrf-token': csrfFor(token), 'content-type': 'application/json' }, body: '{}' });
    assert.equal(res.status, 400);
    assert.equal((await res.json()).error, 'provider-unavailable');
    const row = rowOf(h.db, p.id);
    // The stored session demonstrably answered, so the old confirmed rejection is cleared even
    // though the data phase failed; the data failure gets its own five-minute retry.
    assert.equal(row.session_error, '');
    assert.equal(row.session_checked_at, NOW);
    assert.equal(row.session_retry_at, NOW + 30 * MIN);
    assert.equal(row.sync_error, 'provider-unavailable');
    assert.equal(row.sync_retry_at, NOW + 5 * MIN);
    assert.equal(row.updated_at, NOW - 5 * MIN);
    assert.deepEqual(h.vault.open(p.id, row.vault).grades, SAVED_GRADES());
  } finally { await server.close(); await h.close(); }
});

test('a browser launch failure counts as the tick attempt and never triggers a second launch', async () => {
  let launches = 0;
  const h = setup({ factory: () => { launches++; throw new Error('browser launch failed'); } });
  try {
    const data = h.participant(), session = h.participant();
    // One participant is due for data, another only for session maintenance: without the
    // attempt flag the failed data launch would fall through and launch maintenance again.
    connect(h, data.p.id, { syncNextAt: 0, sessionRetryAt: h.now() + HOUR });
    connect(h, session.p.id, { syncNextAt: h.now() + HOUR, sessionRetryAt: 0, checkedAt: 0 });
    assert.equal(await h.backend.tick(), data.p.id);
    assert.equal(launches, 1, 'exactly one launch attempt in the tick');
    assert.equal(h.calls.length, 0);
    assert.equal(rowOf(h.db, data.p.id).sync_error, 'provider-unavailable');
    assert.equal(rowOf(h.db, data.p.id).sync_retry_at, NOW + 5 * MIN, 'a launch failure is a transient data failure');
    assert.equal(rowOf(h.db, session.p.id).session_checked_at, 0, 'the other connection was not probed in this tick');
  } finally { await h.close(); }
});

test('a revoked participant cannot keep a connection row retrying forever', async () => {
  const h = setup({ factory: () => { throw new Error('a revoked participant must not launch a browser'); } });
  try {
    const { p } = h.participant();
    connect(h, p.id, { syncNextAt: 0 });
    store.revoke(h.db, p.id);
    assert.equal(await h.backend.tick(), null);
    assert.equal(countRows(h.db), 0);
    assert.equal(h.calls.length, 0);
  } finally { await h.close(); }
});
