import { test } from 'node:test';
import assert from 'node:assert/strict';
import { setTimeout as sleep } from 'node:timers/promises';
import { chromium } from 'playwright';
import { BrowserDriver, openInteractivePortal } from '../src/hosted-browser.mjs';
import { FederalDiary, PORTAL } from '../src/diary-provider.mjs';

const html = (route, body, status = 200) => route.fulfill({ contentType: 'text/html', body, status });

async function fixture(fn, routeHandler) {
  const browser = await chromium.launch({ headless: true, chromiumSandbox: true });
  try {
    const context = await browser.newContext({ serviceWorkers: 'block' });
    // Every request is fulfilled or aborted, never continued to a live provider.
    await context.route('**/*', route => routeHandler(route, new URL(route.request().url())));
    await fn(await context.newPage());
  } finally { await browser.close(); }
}

test('login controls are usable before DOMContentLoaded; commit does not wait on deferred assets', { timeout: 10000 }, async t => {
  let release;
  let held = new Promise(resolve => { release = resolve; });
  try {
    await fixture(async page => {
      let domLoaded = false;
      page.once('domcontentloaded', () => { domLoaded = true; });
      const start = performance.now();
      await openInteractivePortal(page);
      const commitMs = performance.now() - start;
      await page.locator('input').waitFor({ state: 'visible', timeout: 2000 });
      const driver = new BrowserDriver(page);
      assert.equal((await driver.view()).screen, 'password');
      assert.equal(domLoaded, false);
      release();
      await page.waitForLoadState('domcontentloaded');

      held = sleep(450);
      const baselineStart = performance.now();
      await page.goto(PORTAL, { waitUntil: 'domcontentloaded' });
      t.diagnostic('fixture navigation: commit ' + Math.round(commitMs) + 'ms; DOMContentLoaded baseline ' + Math.round(performance.now() - baselineStart) + 'ms (450ms deferred script)');
    }, async (route, url) => {
      if (url.pathname === '/school/feed') return html(route, '<script defer src="/deferred.js"></script><label>Fixture<input type="password"></label>');
      if (url.pathname === '/deferred.js') { await held; return route.fulfill({ contentType: 'text/javascript', body: '' }); }
      return route.abort();
    });
  } finally { release(); }
});

test('commit startup classifies denied HTTP, HTTP outage and failed transport, never exposing details', { timeout: 10000 }, async () => {
  let status = 403;
  await fixture(async page => {
    for (const [mode, code] of [[403, 'provider-forbidden'], [429, 'provider-forbidden'], [503, 'provider-unavailable'], [0, 'provider-unavailable'], [204, 'provider-unavailable']]) {
      status = mode;
      await assert.rejects(openInteractivePortal(page), { code, message: code });
    }
  }, route => status === 0 ? route.abort('connectionfailed') : html(route, status === 204 ? '' : '<h1>Fixture error</h1>', status));
});

test('disallowed documents cannot supply controls or frames; blank is loading', { timeout: 10000 }, async () => {
  await fixture(async page => {
    const driver = new BrowserDriver(page);
    await assert.rejects(driver.view(), { code: 'provider-loading' });
    await assert.rejects(driver.frame(), { code: 'provider-loading' });
    await page.goto('https://outside.invalid/');
    await assert.rejects(driver.view(), { code: 'provider-navigation-blocked' });
    await assert.rejects(driver.frame(), { code: 'provider-navigation-blocked' });
    // Allowed domain redirect targets remain readable when their body exists.
    await page.goto('https://esia.gosuslugi.ru/fixture');
    assert.equal((await driver.view()).host, 'esia.gosuslugi.ru');
  }, route => html(route, '<p>Fixture</p>'));
  await assert.rejects(openInteractivePortal({ goto: async () => ({ status: () => 200, url: () => 'https://outside.invalid/' }) }),
    { code: 'provider-navigation-blocked' });
});

test('pupil roles overlap; merge order and duplicate precedence are independent of completion order', { timeout: 10000 }, async t => {
  let active = 0, peak = 0, parentStatus = 200;
  await fixture(async page => {
    await openInteractivePortal(page);
    const diary = new FederalDiary(page);
    let start = performance.now();
    for (const role of ['student', 'parent']) await diary.request('/v2/auth/student?role=' + role);
    const serialMs = performance.now() - start;
    assert.equal(peak, 1);
    peak = 0;
    start = performance.now();
    const pupils = await diary.pupils({ timeoutMs: 2000 });
    const parallelMs = performance.now() - start;
    assert.equal(peak, 2);
    assert.deepEqual(pupils.map(({ id, label }) => [id, label]), [['s', 'Student role'], ['both', 'Parent version'], ['p', 'Parent role']]);
    t.diagnostic('fixture pupil reads: serial ' + Math.round(serialMs) + 'ms; overlapped ' + Math.round(parallelMs) + 'ms (220ms/140ms responses)');
    parentStatus = 404;
    assert.deepEqual((await diary.pupils()).map(p => p.id), ['s', 'both']);
    parentStatus = 503;
    await assert.rejects(diary.pupils(), { code: 'provider-unavailable' }, 'a failed role cannot yield an incomplete list');
  }, async (route, url) => {
    if (url.pathname === '/school/feed') return html(route, '<p>Fixture</p>');
    if (url.pathname !== '/api/myschool/v2/auth/student') return route.abort();
    const parent = url.searchParams.get('role') === 'parent';
    peak = Math.max(peak, ++active);
    try {
      await sleep(parent ? 140 : 220);
      return await route.fulfill({ status: parent ? parentStatus : 200, json: parent
        ? [{ student_id: 'p', full_name: 'Parent role' }, { student_id: 'both', full_name: 'Parent version' }]
        : [{ student_id: 's', full_name: 'Student role' }, { student_id: 'both', full_name: 'Student version' }] });
    } finally { active--; }
  });
});

test('interactive probe has a single wall-clock budget even when evaluate stalls', { timeout: 2000 }, async () => {
  const budgets = [];
  const provider = new FederalDiary({ url: () => PORTAL, evaluate: (_fn, { timeoutMs }) => {
    budgets.push(timeoutMs);
    return new Promise(() => {});
  } });
  await assert.rejects(provider.pupils({ timeoutMs: 50 }), { code: 'provider-unavailable' });
  assert.deepEqual(budgets, [50, 50]);
});

test('reads that can renew are serialized and never navigate during an outstanding role read', async () => {
  const order = [];
  let first = true;
  const diary = new FederalDiary({ url: () => PORTAL, evaluate: async (_fn, { url }) => {
    const role = new URL(url).searchParams.get('role');
    order.push(role);
    if (first) { first = false; return { status: 401 }; }
    return { status: 200, data: [{ student_id: role }] };
  } }, { recoverSession: async () => { await sleep(10); order.push('recover'); } });
  assert.deepEqual((await diary.pupils()).map(p => p.id), ['student', 'parent']);
  assert.deepEqual(order, ['student', 'recover', 'student', 'parent']);
});
