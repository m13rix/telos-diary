import { test } from 'node:test';
import assert from 'node:assert/strict';
import { chromium } from 'playwright';
import { BrowserDriver } from '../src/hosted-browser.mjs';
import { PORTAL } from '../src/diary-provider.mjs';

// Run the same restored-session entrypoint as the production browser factory, not just
// recovery following a synthetic API 401. No live accounts or credentials are used.
async function fixture(run, { mode = 'silent', access = true, expiresIn = 7200 } = {}) {
  const browser = await chromium.launch({ headless: true, chromiumSandbox: true });
  const expires = Math.floor(Date.now() / 1000) + expiresIn;
  const context = await browser.newContext({ storageState: {
    cookies: access ? [{ name: 'acc_t', value: 'usable-access', domain: '.gosuslugi.ru', path: '/', expires, secure: true, httpOnly: true, sameSite: 'Lax' }] : [],
    origins: [{ origin: 'https://esia.gosuslugi.ru', localStorage: [{ name: 'device-state', value: 'trusted-device' }] }],
  } });
  let ssoVisits = 0, renewals = 0;
  try {
    await context.route('**/*', async route => {
      const url = new URL(route.request().url());
      if (url.pathname === '/node-api/login') {
        ssoVisits++;
        return route.fulfill({ contentType: 'text/html', body: '<script>location.replace("https://esia.gosuslugi.ru/authorize")</script>' });
      }
      if (url.hostname === 'esia.gosuslugi.ru') {
        const callback = 'https://www.gosuslugi.ru/callback';
        const body = mode === 'challenge' ? '<label>Password<input type="password" autocomplete="current-password"></label>'
          : mode === 'unavailable' ? '<h1>Temporarily unavailable</h1>'
          : mode === 'optional' ? `<h1>Установите национальный мессенджер</h1><button onclick="location.replace('${callback}')">Пропустить</button>`
          : '<input type="password"><script>setTimeout(()=>{if(localStorage.getItem("device-state")==="trusted-device")location.replace("' + callback + '")},600)</script>';
        return route.fulfill({ contentType: 'text/html; charset=utf-8', body });
      }
      if (url.pathname === '/callback') {
        renewals++;
        return route.fulfill({ contentType: 'text/html', headers: { 'set-cookie': 'acc_t=rotated-access; Domain=.gosuslugi.ru; Path=/; HttpOnly; Secure; SameSite=Lax; Max-Age=10800' }, body: '<script>location.replace("' + PORTAL + '")</script>' });
      }
      if (url.pathname.startsWith('/api/myschool/')) {
        if (mode === 'rotated-unavailable') return route.fulfill({ status: 503, contentType: 'application/json', body: '{}' });
        const signed = (await context.cookies()).some(c => c.name === 'acc_t');
        return route.fulfill({ status: signed ? 200 : 401, contentType: 'application/json', body: JSON.stringify(signed ? [{ student_id: 'fixture-pupil' }] : {}) });
      }
      return route.fulfill({ contentType: 'text/html', body: '<h1>Diary</h1>' });
    });
    const page = await context.newPage();
    await page.goto(PORTAL);
    const driver = new BrowserDriver(page, context, () => context.close(), { restoreSession: true, recoveryTimeoutMs: 2500 });
    await run({ driver, context, expires, counts: () => ({ ssoVisits, renewals }) });
  } finally { await context.close(); await browser.close(); }
}

test('maintenance renews SSO even while access has hours left, including a briefly visible password form', { timeout: 15000 }, async () => {
  await fixture(async ({ driver, counts }) => {
    assert.equal((await driver.provider.pupils())[0].id, 'fixture-pupil');
    assert.deepEqual(counts(), { ssoVisits: 1, renewals: 1 });
    await driver.provider.pupils();
    assert.equal(counts().ssoVisits, 1, 'one SSO preparation per browser, not per API request');
    assert.equal((await driver.storage()).cookies.find(c => c.name === 'acc_t').value, 'rotated-access');
  });
});

for (const mode of ['challenge', 'unavailable']) {
  test('failed proactive SSO retains verified unexpired access: ' + mode, { timeout: 15000 }, async () => {
    await fixture(async ({ driver, expires, counts }) => {
      await driver.provider.pupils();
      assert.equal((await driver.provider.pupils())[0].id, 'fixture-pupil');
      const cookie = (await driver.storage()).cookies.find(c => c.name === 'acc_t');
      assert.equal(cookie.value, 'usable-access');
      assert.equal(cookie.expires, expires, 'no fabricated lifetime extension');
      assert.deepEqual(counts(), { ssoVisits: 1, renewals: 0 });
    }, { mode });
  });
}

test('maintenance may skip only the known optional MAX screen without user input', { timeout: 15000 }, async () => {
  await fixture(async ({ driver, counts }) => {
    await driver.provider.pupils();
    assert.deepEqual(counts(), { ssoVisits: 1, renewals: 1 });
  }, { mode: 'optional' });
});

test('a newly rotated token is checkpointable even if the subsequent diary API is down', { timeout: 15000 }, async () => {
  await fixture(async ({ driver }) => {
    await assert.rejects(driver.provider.pupils(), { code: 'provider-unavailable' });
    assert.equal((await driver.storage()).cookies.find(c => c.name === 'acc_t').value, 'rotated-access');
  }, { mode: 'rotated-unavailable' });
});

test('expired access is never revived as a proactive fallback', { timeout: 15000 }, async () => {
  await fixture(async ({ driver }) => {
    await assert.rejects(driver.provider.pupils(), { code: 'not-signed-in' });
    assert.equal((await driver.storage()).cookies.some(c => c.name === 'acc_t'), false);
  }, { mode: 'challenge', expiresIn: -60 });
});

test('API-rejected access is never used as a recovery fallback even before cookie expiry', { timeout: 15000 }, async () => {
  await fixture(async ({ driver }) => {
    await assert.rejects(driver.recoverSession('not-signed-in'), { code: 'not-signed-in' });
    assert.equal((await driver.storage()).cookies.some(c => c.name === 'acc_t'), false);
  }, { mode: 'challenge' });
});

test('a real password challenge without usable access still requires the user', { timeout: 15000 }, async () => {
  await fixture(async ({ driver, counts }) => {
    await assert.rejects(driver.provider.pupils(), { code: 'not-signed-in' });
    assert.deepEqual(counts(), { ssoVisits: 1, renewals: 0 });
    assert.equal((await driver.storage()).cookies.some(c => c.name === 'acc_t'), false);
  }, { mode: 'challenge', access: false });
});
