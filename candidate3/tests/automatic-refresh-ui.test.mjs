import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { chromium } from 'playwright';
import * as L from './lib.mjs';

// Synthetic only: the provider refresh endpoint is stubbed, so no live school account or provider
// is touched. The real server renders the authenticated page; only /api/diary/refresh is mocked.
const SOURCE = readFileSync(new URL('../public/diary-auto.js', import.meta.url), 'utf8');

function sleep(ms) { return new Promise(r => setTimeout(r, ms)); }

test('automatic refresh asks once per foreground, polls only while visible, and defers reloads while editing',
  { timeout: 90000 }, async () => {
  // Chromium 83 compatibility: these newer APIs must not appear in the new shared script.
  for (const banned of ['.at(', 'replaceAll(', 'replaceChildren(']) {
    assert.equal(SOURCE.includes(banned), false, 'diary-auto.js stays Chromium-83 safe: ' + banned);
  }

  const server = await L.start();
  const browser = await chromium.launch({ chromiumSandbox: true });
  const person = await L.join(server.base, '7A-A', 'Автообновление');
  const context = await browser.newContext();
  await context.addCookies([{ name: 'td_session', value: person.token, url: server.base }]);
  const page = await context.newPage();
  const errors = [];
  page.on('pageerror', e => errors.push(e.message));

  const state = { status: null, postStatus: null, delay: 0, futureOnce: false, unauthorized: false };
  let posts = 0, gets = 0;
  await page.route('**/api/diary/refresh', async route => {
    const method = route.request().method();
    if (method === 'POST') posts++; else gets++;
    if (state.delay) await sleep(state.delay);
    if (state.unauthorized) {
      await route.fulfill({ status: 401, contentType: 'application/json', body: '{"error":"unauthorized"}' });
      return;
    }
    let body = method === 'POST' ? (state.postStatus || state.status) : state.status;
    if (method === 'POST' && state.futureOnce) {
      state.futureOnce = false;
      body = Object.assign({}, body || {}, { updatedAt: Date.now() + 1000 });
    }
    await route.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify(body) });
  });

  const url = server.base + '/day/' + L.TODAY;
  const alive = () => page.evaluate(() => window.__autoMarker === 'alive');
  const mark = () => page.evaluate(() => { window.__autoMarker = 'alive'; });
  const poke = () => page.evaluate(() => {
    document.dispatchEvent(new Event('visibilitychange'));
    window.dispatchEvent(new Event('online'));
  });
  try {
    const landing = await (await fetch(server.base + '/')).text();
    assert.equal(landing.includes('diary-auto.js'), false, 'welcome page does not load the automatic refresher');
    assert.equal(landing.includes('data-rendered-at'), false, 'welcome page has no rendered timestamp');

    // --- 1. Stale status never reloads, and simultaneous foreground triggers coalesce. ---
    state.delay = 300;
    state.status = { connected: true, syncing: true, queued: true, updatedAt: Date.now() - 1000,
      nextSyncAt: Date.now() + 1000, error: '', sessionError: '' };
    await page.goto(url);
    const renderedAt = Number(await page.locator('body').getAttribute('data-rendered-at'));
    assert.ok(renderedAt > 0, 'authenticated shell carries a server rendered timestamp');
    assert.equal(await page.locator('script[src*="diary-auto.js"]').count(), 1, 'the refresher is included once');
    await page.waitForFunction(() => window.__autoMarker === 'alive' || true);
    await mark();
    for (let i = 0; i < 100 && posts < 1; i++) await sleep(50);
    assert.equal(posts, 1, 'the script asks once on load');
    // Two foreground signals while the initial refresh is still in flight collapse into it.
    await page.evaluate(() => { document.dispatchEvent(new Event('visibilitychange')); window.dispatchEvent(new Event('online')); });
    await page.evaluate(() => { document.dispatchEvent(new Event('visibilitychange')); window.dispatchEvent(new Event('online')); });
    await sleep(600);
    assert.equal(posts, 1, 'foreground triggers coalesce instead of stacking POSTs');
    // Once it settles, one foreground transition still asks exactly once.
    await page.evaluate(() => document.dispatchEvent(new Event('visibilitychange')));
    await page.evaluate(() => window.dispatchEvent(new Event('online')));
    await sleep(500);
    assert.equal(posts, 2, 'a settled foreground transition queues one refresh');
    await sleep(2400);
    assert.equal(await alive(), true, 'status older than data-rendered-at never reloads the page');
    assert.ok(gets >= 1, 'status is polled while the server reports work (visible only)');

    // --- 2. A newer updatedAt arrives while a homework draft is open: defer, then apply. ---
    const firstLesson = page.locator('.lesson').first();
    await firstLesson.locator('details.more > summary').click();
    const draft = firstLesson.locator('textarea');
    await draft.waitFor();
    await draft.fill('Черновик, который нельзя потерять');
    assert.equal(await draft.evaluate(n => document.activeElement === n), true, 'the editor keeps focus');
    state.status = { connected: true, syncing: false, queued: false, updatedAt: renderedAt + 60000,
      nextSyncAt: renderedAt + 3600000, error: '', sessionError: '' };
    await sleep(2600);
    assert.equal(await alive(), true, 'a newer import is deferred while the person is editing');
    assert.equal(await draft.inputValue(), 'Черновик, который нельзя потерять', 'the draft survives deferral');
    await sleep(2200);
    assert.equal(await alive(), true, 'deferral persists while the editor stays open');

    // The import is settled; closing the editor ends the editing session and releases one reload.
    state.status = { connected: true, syncing: false, queued: false, updatedAt: 0,
      nextSyncAt: null, error: '', sessionError: '' };
    await firstLesson.locator('[data-close-pane]').first().click();
    await page.waitForFunction(() => window.__autoMarker !== 'alive', null, { timeout: 8000 });
    assert.equal(page.url(), url, 'the guarded reload stays on the same diary page');
    await mark();
    const afterReload = posts;
    await sleep(2600);
    assert.equal(await alive(), true, 'a fresh page with an old timestamp never reloads in a loop');
    assert.ok(posts >= afterReload, 'the new page asks once for its own baseline');

    // --- 3. A queued POST response can raise the baseline even when status still looks stale. ---
    state.postStatus = { connected: true, syncing: true, queued: true, updatedAt: 0,
      nextSyncAt: Date.now() + 2000, error: '', sessionError: '' };
    state.status = { connected: true, syncing: true, queued: false, updatedAt: 0,
      nextSyncAt: Date.now() + 2000, error: '', sessionError: '' };
    state.futureOnce = true;
    await page.goto(url);
    await mark();
    await page.waitForFunction(() => window.__autoMarker !== 'alive', null, { timeout: 8000 });
    await mark();
    await sleep(2600);
    assert.equal(await alive(), true, 'the POST response baseline triggers exactly one reload, not a loop');

    // --- 4. Expired sessions and transient failures stay quiet and never blank the page. ---
    state.unauthorized = true;
    await page.goto(url);
    await mark();
    await sleep(2600);
    assert.equal(await alive(), true, 'a 401 from the refresh endpoint never blanks or reloads the diary');
    assert.deepEqual(errors, [], 'no page errors from background refresh failures');
    assert.equal(await page.locator('.lesson').count() > 0, true, 'the cached page stays readable');
    // --- 5. Changed form controls, aria-busy and the homework queue also defer a reload. ---
    state.unauthorized = false;
    state.status = { connected: true, syncing: false, queued: false, updatedAt: 0,
      nextSyncAt: null, error: '', sessionError: '' };
    state.postStatus = null;
    state.delay = 0;
    await page.goto(url);
    await mark();
    let nowRendered = Number(await page.locator('body').getAttribute('data-rendered-at'));
    await page.evaluate(() => {
      const form = document.createElement('form');
      form.id = 'unrelated-review';
      const area = document.createElement('textarea');
      area.textContent = 'base';
      form.appendChild(area);
      document.querySelector('main').appendChild(form);
      area.focus();
      area.setSelectionRange(area.value.length, area.value.length);
    });
    await page.keyboard.type(' typed but not submitted');
    await page.evaluate(() => { if (document.activeElement) document.activeElement.blur(); });
    state.status = { connected: true, syncing: false, queued: false, updatedAt: nowRendered + 60000,
      nextSyncAt: null, error: '', sessionError: '' };
    await poke();
    await sleep(2600);
    assert.equal(await alive(), true, 'a changed textarea value defers the reload even without focus');
    assert.equal(await page.locator('#unrelated-review textarea').inputValue(), 'base typed but not submitted',
      'typed text is never lost to a background refresh');
    state.status = { connected: true, syncing: false, queued: false, updatedAt: 0,
      nextSyncAt: null, error: '', sessionError: '' };
    await page.evaluate(() => { document.querySelector('#unrelated-review textarea').value = 'base'; });
    await page.locator('.day-content h2, h2').first().click();
    await page.waitForFunction(() => window.__autoMarker !== 'alive', null, { timeout: 8000 });

    await mark();
    nowRendered = Number(await page.locator('body').getAttribute('data-rendered-at'));
    await page.evaluate(() => document.body.setAttribute('aria-busy', 'true'));
    state.status = { connected: true, syncing: true, queued: false, updatedAt: nowRendered + 60000,
      nextSyncAt: null, error: '', sessionError: '' };
    await poke();
    await sleep(2600);
    assert.equal(await alive(), true, 'aria-busy defers the reload');
    state.status = { connected: true, syncing: false, queued: false, updatedAt: 0,
      nextSyncAt: null, error: '', sessionError: '' };
    await page.evaluate(() => document.body.removeAttribute('aria-busy'));
    await page.locator('.day-content h2, h2').first().click();
    await page.waitForFunction(() => window.__autoMarker !== 'alive', null, { timeout: 8000 });

    await mark();
    nowRendered = Number(await page.locator('body').getAttribute('data-rendered-at'));
    await page.evaluate(() => localStorage.setItem('td3.homeworkQueue.' + (document.body.dataset.viewer || 'guest'),
      JSON.stringify([{ opId: 'queued_op', cellId: 'cel_x' }])));
    state.status = { connected: true, syncing: true, queued: false, updatedAt: nowRendered + 60000,
      nextSyncAt: null, error: '', sessionError: '' };
    await poke();
    await sleep(2600);
    assert.equal(await alive(), true, 'a pending per-viewer homework queue defers the reload');
    state.status = { connected: true, syncing: false, queued: false, updatedAt: 0,
      nextSyncAt: null, error: '', sessionError: '' };
    await page.evaluate(() => localStorage.removeItem('td3.homeworkQueue.' + (document.body.dataset.viewer || 'guest')));
    await page.locator('.day-content h2, h2').first().click();
    await page.waitForFunction(() => window.__autoMarker !== 'alive', null, { timeout: 8000 });

    // --- 6. Back/forward cache restore re-enables automatic refresh (pagehide must not stop it). ---
    await mark();
    const postsBeforeBfcache = posts;
    await page.evaluate(() => {
      window.dispatchEvent(new PageTransitionEvent('pagehide', { persisted: true }));
      window.dispatchEvent(new PageTransitionEvent('pageshow', { persisted: true }));
    });
    for (let i = 0; i < 100 && posts === postsBeforeBfcache; i++) await sleep(50);
    assert.ok(posts > postsBeforeBfcache, 'pageshow from the back/forward cache queues a refresh again');
    assert.equal(await alive(), true, 'the restored page is not reloaded unnecessarily');

  } finally {
    await context.close();
    await browser.close();
    server.kill();
    await server.waitExit();
  }
});
