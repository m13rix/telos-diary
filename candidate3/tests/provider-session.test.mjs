import { test } from 'node:test';
import assert from 'node:assert/strict';
import { chromium } from 'playwright';
import { BrowserDriver } from '../src/hosted-browser.mjs';
import { gradesView } from '../src/grades-view.mjs';
import { FederalDiary, PORTAL } from '../src/diary-provider.mjs';

const apiPath = '/api/myschool/v2/auth/student';
const pupil = [{ student_id: 'fixture-pupil', full_name: 'Synthetic pupil' }];

test('cached grades remain visible and only genuine reauthentication is labelled as such', () => {
  const saved = { grades: { version: 2, marks: [{ date: '2026-11-03', subject: 'Fixture subject', value: '5' }] } };
  const auth = gradesView(saved, Date.now(), new URLSearchParams(), 'not-signed-in');
  assert.match(auth, /Подтвердить вход/); assert.match(auth, /Fixture subject/);
  const transient = gradesView(saved, Date.now(), new URLSearchParams(), 'provider-unavailable');
  assert.match(transient, /Повторим автоматически/); assert.doesNotMatch(transient, /Сессия.*истекла|Подтвердить вход/);
  assert.match(transient, /Fixture subject/);
  assert.doesNotMatch(gradesView(saved, Date.now(), new URLSearchParams(), '<script>'), /<script>/);
});

test('transport/HTML/WAF failures do not masquerade as expired credentials; recovery is bounded', async () => {
  for (const [status, code] of [[0, 'provider-unavailable'], [401, 'not-signed-in'], [403, 'provider-forbidden'], [503, 'provider-unavailable']]) {
    const provider = new FederalDiary({ url: () => PORTAL, evaluate: async () => ({ status }) });
    await assert.rejects(provider.request('/v2/auth/student'), { code });
  }
  const failedPage = new FederalDiary({ url: () => PORTAL, evaluate: async () => { throw Error('Execution context destroyed'); } });
  await assert.rejects(failedPage.pupils(), { code: 'provider-unavailable' });
  let requests = 0, recoveries = 0;
  const provider = new FederalDiary({ url: () => PORTAL, evaluate: async () => { requests++; return { status: 401 }; } },
    { recoverSession: async () => { recoveries++; } });
  await assert.rejects(provider.request('/v2/auth/student'), { code: 'not-signed-in' });
  assert.equal(requests, 2); assert.equal(recoveries, 1, 'never an unbounded retry loop');

  const browser = await chromium.launch({ headless: true, chromiumSandbox: true });
  const context = await browser.newContext();
  try {
    let mode = 'html';
    await context.route('**/*', async route => {
      if (route.request().isNavigationRequest()) return route.fulfill({ body: '<h1>Fixture</h1>', contentType: 'text/html' });
      if (mode === 'network') return route.abort();
      return route.fulfill({ status: mode === 'unauthorized' ? 401 : mode === 'forbidden' ? 403 : 200,
        contentType: 'text/html', body: '<h1>Not JSON</h1>' });
    });
    const page = await context.newPage(); await page.goto(PORTAL);
    const actual = new FederalDiary(page);
    for (const [value, code] of [['html', 'provider-unavailable'], ['network', 'provider-unavailable'],
      ['unauthorized', 'not-signed-in'], ['forbidden', 'provider-forbidden']]) {
      mode = value;
      await assert.rejects(actual.request('/v2/auth/student'), { code });
    }
  } finally { await context.close(); await browser.close(); }
});

test('provider browser state retains localStorage and IndexedDB, filters other origins, and never lengthens cookies', { timeout: 30000 }, async () => {
  const browser = await chromium.launch({ headless: true, chromiumSandbox: true });
  const context = await browser.newContext();
  try {
    await context.route('**/*', route => route.fulfill({ contentType: 'text/html', body: '<h1>State fixture</h1>' }));
    const page = await context.newPage();
    await page.goto('https://esia.gosuslugi.ru/login/');
    await page.evaluate(async () => {
      localStorage.setItem('device-state', 'trusted-device');
      await new Promise((resolve, reject) => {
        const open = indexedDB.open('session-state', 1);
        open.onupgradeneeded = () => open.result.createObjectStore('tokens');
        open.onerror = () => reject(open.error);
        open.onsuccess = () => {
          const db = open.result, tx = db.transaction('tokens', 'readwrite');
          tx.objectStore('tokens').put('synthetic-renewal-state', 'renew');
          tx.oncomplete = () => { db.close(); resolve(); };
        };
      });
    });
    await page.goto('https://unrelated.example/');
    await page.evaluate(() => localStorage.setItem('unrelated-secret', 'discard-me'));
    const expires = Math.floor(Date.now() / 1000) + 7200;
    await context.addCookies([
      { name: 'acc_t', value: 'synthetic-access', domain: '.gosuslugi.ru', path: '/', expires, httpOnly: true, secure: true, sameSite: 'Lax' },
      { name: 'unrelated', value: 'discard-me', domain: 'unrelated.example', path: '/' },
    ]);
    const driver = new BrowserDriver(page, context, () => context.close());
    const state = await driver.storage();
    assert.equal(state.cookies.length, 1); assert.equal(state.cookies[0].expires, expires);
    assert.equal(state.origins.length, 1); assert.equal(state.origins[0].origin, 'https://esia.gosuslugi.ru');
    assert.equal(state.origins[0].localStorage[0].value, 'trusted-device');
    assert.equal(state.origins[0].indexedDB[0].name, 'session-state');
    const restored = await browser.newContext({ storageState: state });
    try {
      await restored.route('**/*', route => route.fulfill({ body: '<h1>Restored</h1>', contentType: 'text/html' }));
      const next = await restored.newPage(); await next.goto('https://esia.gosuslugi.ru/login/');
      assert.equal(await next.evaluate(() => localStorage.getItem('device-state')), 'trusted-device');
      assert.equal(await next.evaluate(() => new Promise(resolve => {
        const open = indexedDB.open('session-state');
        open.onsuccess = () => {
          const db = open.result, request = db.transaction('tokens').objectStore('tokens').get('renew');
          request.onsuccess = () => { db.close(); resolve(request.result); };
        };
      })), 'synthetic-renewal-state');
    } finally { await restored.close(); }
  } finally { await context.close(); await browser.close(); }
});

test('expired access cookie silently renews through delayed SSO using restored device state', { timeout: 30000 }, async () => {
  const browser = await chromium.launch({ headless: true, chromiumSandbox: true });
  const context = await browser.newContext({ storageState: {
    cookies: [
      { name: 'sso', value: 'valid', domain: 'esia.gosuslugi.ru', path: '/', expires: Math.floor(Date.now() / 1000) + 86400, httpOnly: true, secure: true, sameSite: 'Lax' },
      { name: 'acc_t', value: 'expired', domain: '.gosuslugi.ru', path: '/', expires: Math.floor(Date.now() / 1000) - 60, httpOnly: true, secure: true, sameSite: 'Lax' },
    ],
    origins: [{ origin: 'https://esia.gosuslugi.ru', localStorage: [{ name: 'device-state', value: 'trusted-device' }] }],
  } });
  let ssoVisits = 0, navigations = 0;
  try {
    await context.route('**/*', async route => {
      const request = route.request(), url = new URL(request.url());
      const signed = (await context.cookies()).some(c => c.name === 'acc_t' && c.value === 'renewed');
      if (url.hostname === 'esia.gosuslugi.ru') {
        ssoVisits++;
        return route.fulfill({ contentType: 'text/html', body: `<script>
          if(localStorage.getItem('device-state')==='trusted-device')
            setTimeout(()=>location.replace('https://www.gosuslugi.ru/callback'),350);
          else document.body.innerHTML='<input type="password">';
          </script><body>SSO redirect</body>` });
      }
      if (url.pathname === '/callback') return route.fulfill({ contentType: 'text/html',
        headers: { 'set-cookie': 'acc_t=renewed; Domain=.gosuslugi.ru; Path=/; HttpOnly; Secure; SameSite=Lax; Max-Age=7200' },
        body: '<script>location.replace("https://www.gosuslugi.ru/school/feed")</script>' });
      if (url.pathname === '/school/feed' || url.pathname === '/node-api/login') {
        navigations++;
        return route.fulfill({ contentType: 'text/html', body: signed ? '<h1>Diary</h1>' :
          `<script>setTimeout(()=>location.replace('https://esia.gosuslugi.ru/authorize'),100)</script><h1>Loading</h1>` });
      }
      if (url.pathname === apiPath) return route.fulfill({ status: signed ? 200 : 401, contentType: 'application/json', body: JSON.stringify(signed ? pupil : {}) });
      return route.abort();
    });
    const page = await context.newPage(); await page.goto(PORTAL);
    const driver = new BrowserDriver(page, context, () => context.close(), { restoreSession: true, recoveryTimeoutMs: 10000 });
    assert.equal((await driver.provider.pupils())[0].id, 'fixture-pupil');
    assert.ok(ssoVisits >= 1); assert.ok(navigations >= 2);
    const state = await driver.storage();
    assert.equal(state.cookies.find(c => c.name === 'acc_t').value, 'renewed');
    assert.equal(state.origins.find(o => o.origin === 'https://esia.gosuslugi.ru').localStorage[0].value, 'trusted-device');
  } finally { await context.close(); await browser.close(); }
});

test('genuine ESIA password/OTP challenge needs reconnect; interactive login polling never resets its form', { timeout: 30000 }, async () => {
  const browser = await chromium.launch({ headless: true, chromiumSandbox: true });
  const context = await browser.newContext();
  let navigations = 0;
  try {
    await context.route('**/*', async route => {
      const url = new URL(route.request().url());
      if (url.pathname === '/school/feed' || url.pathname === '/node-api/login') {
        navigations++;
        return route.fulfill({ contentType: 'text/html', body: '<script>location.replace("https://esia.gosuslugi.ru/login/")</script>' });
      }
      return route.fulfill({ contentType: 'text/html', body: '<label>Password<input type="password"></label>' });
    });
    const page = await context.newPage(); await page.goto(PORTAL);
    await page.waitForURL('https://esia.gosuslugi.ru/login/');
    const interactive = new BrowserDriver(page, context, () => context.close());
    await assert.rejects(interactive.provider.pupils(), { code: 'not-signed-in' });
    assert.equal(navigations, 1);
    const restored = new BrowserDriver(page, context, () => context.close(), { restoreSession: true });
    await assert.rejects(restored.provider.pupils(), { code: 'not-signed-in' });
    assert.equal(navigations, 2, 'one normal portal revisit, no password replay');
  } finally { await context.close(); await browser.close(); }
});
