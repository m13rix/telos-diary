import { test } from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import { mkdtempSync, mkdirSync, readFileSync, readdirSync, statSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import crypto from 'node:crypto';
import { chromium } from 'playwright';
import { openDb } from '../src/db.mjs';
import { createHostedAuth } from '../src/hosted-auth.mjs';
import { Vault, loadVaultKey, vaultKeyPath, catalogue } from '../src/diary-accounts.mjs';
import { BrowserDriver, allowedProviderUrl, automaticLoginAction } from '../src/hosted-browser.mjs';
import { federalIntervals, normalizeDiary, classMetadata, PORTAL } from '../src/diary-provider.mjs';
import { csrfFor } from '../src/util.mjs';
import * as store from '../src/store.mjs';
import * as day2 from '../src/day2.mjs';
import * as render from '../src/render.mjs';
import { send, sendJson, sendHtml, parseCookies, readInput, redirect } from '../src/http.mjs';

const TODAY = '2026-11-03';
function entries(body) {
  return body.map(r => ({ ...r, data_status: 'snapshot', data: r.obj_type === 'student_classes' ?
    [{ obj_id: 'class-provider-8a', class_name: '8А', school_id: 'official-school-42', school_name: 'Тестовая школа №42' }] :
    r.obj_type === 'student_lessons' ? [{ obj_id: 'lesson-1', start_datetime: '2026-11-03T08:30:00+03:00', subject_name: 'Алгебра' }] :
    r.obj_type === 'student_homeworks_materials' ? [{ obj_id: 'hw-1', lesson_id: 'lesson-1', description: 'Упражнение 42', plan_ready_date: TODAY, subject_name: 'Алгебра' }] :
    r.obj_type === 'student_marks' ? [{ obj_id: 'mark-1', mark_date: TODAY, subject_name: 'Алгебра', mark_value1: '5', comment: 'Личный комментарий' }] : [] }));
}
const loginHtml = `<!doctype html><html lang="ru"><head><meta charset="utf-8"></head><body>
<h1>Госуслуги (тест)</h1><label for="login">Телефон</label><input id="login" autocomplete="username">
<label for="password">Пароль</label><input id="password" type="password"><button id="go">Войти</button>
<script>
document.getElementById('go').onclick=()=>{
  if(document.getElementById('password').value==='wrong-password'){
    const p=document.createElement('p');p.setAttribute('role','alert');p.textContent='Неверный пароль';document.body.append(p);return;
  }
  document.body.replaceChildren();
  const back=document.createElement('button');back.textContent='Назад';back.onclick=()=>{throw new Error('OTP must not click Back');};document.body.append(back);
  for(let i=0;i<6;i++){
    const input=document.createElement('input');input.maxLength=1;input.inputMode='numeric';
    if(i===0){input.setAttribute('aria-label','Подтвердите вход по смс <div>Код подтверждения отправлен на номер</div><div><b>+7 *** **74</b></div>');input.autocomplete='one-time-code';}
    input.addEventListener('input',()=>{
      const code=[...document.querySelectorAll('input')].map(x=>x.value).join('');
      if(code.length!==6)return;
      if(code==='123456'){document.cookie='fixture=ok; path=/; Secure; SameSite=Lax';location.reload();}
      else{document.querySelectorAll('input').forEach(x=>x.value='');const p=document.createElement('p');p.setAttribute('role','alert');p.textContent='Неверный код';document.body.append(p);}
    });
    document.body.append(input);
  }
  const resend=document.createElement('button');resend.textContent='Получить новый код';resend.disabled=true;document.body.append(resend);setTimeout(()=>{resend.disabled=false;},2000);
};
</script></body></html>`;

test('vault encryption is randomized, authenticated, and bound to one participant', () => {
  const vault = new Vault(crypto.randomBytes(32)), value = { storage: { cookies: [{ value: 'provider-secret' }] }, marks: ['private'] };
  const a = vault.seal('p1', value), b = vault.seal('p1', value);
  assert.notEqual(a, b); assert.deepEqual(vault.open('p1', a), value);
  assert.throws(() => vault.open('p2', a));
  const modified = Buffer.from(a, 'base64'); modified[40] ^= 1;
  assert.throws(() => vault.open('p1', modified.toString('base64')));
  assert.ok(!a.includes('provider-secret'));
  const file = path.join(mkdtempSync(path.join(tmpdir(), 'td-key-')), 'diary.db');
  assert.equal(loadVaultKey(file).length, 32); assert.deepEqual(loadVaultKey(file), loadVaultKey(file));
  assert.equal(statSync(vaultKeyPath(file)).mode & 0o777, 0o600);
});

test('provider bounds, week numbering, incomplete lessons and class identity', () => {
  assert.ok(allowedProviderUrl(PORTAL)); assert.ok(allowedProviderUrl('https://esia.gosuslugi.ru/login/'));
  for (const url of ['http://www.gosuslugi.ru/', 'https://gosuslugi.ru.evil.test/', 'https://127.0.0.1/', 'file:///etc/passwd', 'https://gosuslugi.ru:444/', 'https://u:p@gosuslugi.ru/']) assert.equal(allowedProviderUrl(url), false);
  assert.deepEqual(federalIntervals('2026-11-02', '2026-11-08'), ['452026']);
  const data = entries(['student_classes', 'student_lessons', 'student_homeworks_materials', 'student_marks'].map(obj_type => ({ obj_type, interval_id: '452026' })));
  const normalized = normalizeDiary(data, '2026-11-02', '2026-11-15');
  assert.equal(normalized.items.length, 1); assert.equal(normalized.items[0].homework, 'Упражнение 42'); assert.equal(normalized.marks[0].value, '5');
  assert.equal(classMetadata({ id: 'student-1', raw: {} }, data, TODAY).className, '8А');
  const bad = structuredClone(data); bad.find(x => x.obj_type === 'student_lessons').data.push({ subject_name: 'Bad date' });
  assert.equal(normalizeDiary(bad, '2026-11-02', '2026-11-15').status, 'partial');
  assert.throws(() => classMetadata({ id: 'student-1', raw: {} }, [], TODAY));
  const actualShape = [{ obj_type: 'student_classes', data: [{ student_id: 'mdm-student', class_id: 'provider-class', short_name: 'Тестовая школа', school_id: 'school-1', class_num: 8, class_letter: 'А', academ_year: 2026 }] }];
  const actualMeta = classMetadata({ id: 'opaque-student', raw: { mdm_id: 'mdm-student' } }, actualShape, TODAY);
  assert.equal(actualMeta.className, '8А'); assert.equal(actualMeta.schoolName, 'Тестовая школа');
  assert.throws(() => classMetadata({ id: 'other-student', raw: { mdm_id: 'unrelated-mdm' } }, actualShape, TODAY));
});

test('hosted browser: real form and 2FA UI, isolation, import, guest entry, grades, sync, disconnect', { timeout: 120000 }, async () => {
  const dir = mkdtempSync(path.join(tmpdir(), 'td-auth-')), db = openDb(path.join(dir, 'diary.db'));
  const browser = await chromium.launch({ headless: true, chromiumSandbox: true });
  let closed = 0, launched = 0, providerBodies = [];
  const factory = async storageState => {
    launched++;
    const context = await browser.newContext({ storageState, viewport: { width: 420, height: 760 } });
    await context.route('https://www.gosuslugi.ru/**', async route => {
      const r = route.request(), u = new URL(r.url()), signed = (await context.cookies()).some(c => c.name === 'fixture');
      if (u.pathname === '/school/feed') return route.fulfill({ contentType: 'text/html', body: signed ? '<h1>Моя школа</h1>' : loginHtml });
      if (u.pathname.includes('/auth/student')) return route.fulfill({ status: signed ? 200 : 401, contentType: 'application/json', body: JSON.stringify(signed ? [{ student_id: 'private-pupil-1', full_name: 'Личное имя ученика' }] : {}) });
      if (u.pathname.endsWith('/datamart')) { const body = r.postDataJSON(); providerBodies.push(body); return route.fulfill({ contentType: 'application/json', body: JSON.stringify(entries(body)) }); }
      return route.abort();
    });
    const page = await context.newPage(); await page.goto(PORTAL);
    return new BrowserDriver(page, context, async () => { closed++; await context.close(); });
  };
  const key = crypto.randomBytes(32);
  let backend = createHostedAuth({ db, key, browserFactory: factory, maxBrowsers: 3 });
  const server = http.createServer(async (req, res) => {
    try {
      const url = new URL(req.url, 'http://' + req.headers.host), raw = parseCookies(req.headers.cookie).td_session;
      const p = store.authenticate(db, raw), auth = p ? { p, token: raw, via: 'cookie' } : null;
      if (await backend.handle(req, res, url, auth, TODAY)) return;
      if (url.pathname==='/static/fonts/Onest.ttf') return send(res,200,readFileSync(new URL('../public/fonts/Onest.ttf',import.meta.url)),{'content-type':'font/ttf'});
      if (url.pathname.startsWith('/static/')) { const file = url.pathname.slice('/static/'.length); if (!['app.css', 'app.js', 'auth.js', 'auth.css', 'brand/gosuslugi.svg'].includes(file)) return sendJson(res, 404, {}); return send(res, 200, readFileSync(new URL('../public/' + file, import.meta.url)), { 'content-type': file.endsWith('.css') ? 'text/css' : file.endsWith('.svg') ? 'image/svg+xml' : 'text/javascript' }); }
      if (url.pathname === '/') return sendHtml(res, 200, render.landing({ classes: catalogue(db) }));
      if (url.pathname.startsWith('/day/') && p) return sendHtml(res, 200, render.dayPage({ p, view: day2.dayView(db, p, TODAY, { today: TODAY }), dates: [TODAY], today: TODAY, csrf: csrfFor(raw) }));
      sendJson(res, 404, {});
    } catch { sendJson(res, 500, { error: 'test-server-error' }); }
  });
  await new Promise(r => server.listen(0, '127.0.0.1', r)); const base = 'http://127.0.0.1:' + server.address().port;
  const context = await browser.newContext({ viewport: { width: 390, height: 844 } }), ui = await context.newPage();
  try {
    const errors = []; ui.on('pageerror', e => errors.push(e.message));
    let actionRequests=0;ui.on('request',r=>{if(new URL(r.url()).pathname==='/auth/action')actionRequests++;});
    await ui.route('**/auth/action',async route=>{const response=await route.fetch();await new Promise(r=>setTimeout(r,180));await route.fulfill({response});});
    const evidence=new URL('../var/evidence/desktop/',import.meta.url);mkdirSync(evidence,{recursive:true});
    await ui.goto(base + '/');
    assert.equal(await ui.locator('#guest-form,input,select').count(),0,'welcome exposes only the two entry paths');
    await ui.getByRole('link',{name:'Открыть без аккаунта',exact:true}).click();
    assert.ok(await ui.getByText('Пока ни один класс не подключён.', { exact: false }).count());
    await ui.getByRole('link', { name: 'Войти через Госуслуги' }).click();
    await ui.getByLabel('Телефон, почта или СНИЛС', { exact: true }).waitFor();
    for(const width of [390,1280]){
      await ui.setViewportSize({width,height:900});
      assert.ok(await ui.evaluate(()=>document.documentElement.scrollWidth<=innerWidth+1));
      assert.equal(await ui.locator('#remote-controls .esia-form > button').count(),1);
      assert.equal(await ui.locator('#remote-preview').count(),0);
      await ui.screenshot({path:new URL('entry-password-'+width+'.png',evidence).pathname});
    }
    await ui.getByLabel('Телефон, почта или СНИЛС', { exact: true }).fill('79999999999');
    await ui.getByLabel('Пароль', {exact:true}).fill('wrong-password');
    await ui.getByRole('button',{name:'Войти',exact:true}).click();
    assert.equal(await ui.getByRole('button',{name:'Входим…',exact:true}).isDisabled(),true);
    await ui.getByText('Неверный пароль',{exact:true}).waitFor();
    assert.equal(await ui.getByLabel('Телефон, почта или СНИЛС',{exact:true}).inputValue(),'79999999999');
    assert.equal(await ui.getByLabel('Пароль',{exact:true}).inputValue(),'');
    await ui.getByLabel('Пароль', { exact: true }).fill('very-private-password');
    await ui.locator('.password-reveal').click();assert.equal(await ui.getByLabel('Пароль',{exact:true}).getAttribute('type'),'text');
    await ui.getByRole('button', { name: 'Войти', exact: true }).click();
    await ui.getByLabel('Код подтверждения', { exact: true }).waitFor();
    assert.equal(await ui.locator('#remote-controls input').count(), 1);
    assert.equal(await ui.locator('.otp-slots > span').count(),6);
    for(const width of [390,1280]){
      await ui.setViewportSize({width,height:900});assert.ok(await ui.evaluate(()=>document.documentElement.scrollWidth<=innerWidth+1));
      await ui.screenshot({path:new URL('entry-sms-'+width+'.png',evidence).pathname});
    }
    const beforeOtp=actionRequests;
    await ui.getByLabel('Код подтверждения',{exact:true}).fill('123');
    assert.equal(actionRequests,beforeOtp,'partial code is never submitted');
    await ui.waitForFunction(()=>!document.querySelector('.esia-text-button')?.disabled);
    assert.equal(await ui.getByLabel('Код подтверждения',{exact:true}).inputValue(),'123','provider polling does not discard a partly typed code when resend becomes available');
    assert.ok(!(await ui.locator('#remote-controls').innerText()).includes('<div'));
    await ui.getByLabel('Код подтверждения', { exact: true }).fill('000000');
    assert.equal(actionRequests,beforeOtp,'a complete typed code waits for confirmation');
    await ui.getByRole('button',{name:'Подтвердить код',exact:true}).click();
    await ui.getByText('Неверный код', { exact: false }).waitFor();
    await ui.getByLabel('Код подтверждения',{exact:true}).evaluate(input=>{
      const data=new DataTransfer();data.setData('text','Сообщение с кодом 123456');
      input.dispatchEvent(new ClipboardEvent('paste',{clipboardData:data,bubbles:true,cancelable:true}));
    });
    assert.equal(await ui.getByLabel('Код подтверждения',{exact:true}).inputValue(),'','whole messages are not parsed');
    await ui.getByLabel('Код подтверждения',{exact:true}).evaluate(input=>{
      const data=new DataTransfer();data.setData('text','123 456');input.dispatchEvent(new ClipboardEvent('paste',{clipboardData:data,bubbles:true,cancelable:true}));
    });
    assert.equal(actionRequests,beforeOtp+1,'paste never submits a code');
    await ui.getByRole('button',{name:'Подтвердить код',exact:true}).click();
    await ui.getByRole('button', { name: 'Личное имя ученика' }).waitFor();
    assert.equal(actionRequests,beforeOtp+2,'a confirmed code submits once, including after a failed attempt');
    const loginCookies = await context.cookies();
    const owner = loginCookies.find(c => c.name === 'td_login'); assert.ok(owner.httpOnly); assert.equal(owner.sameSite, 'Strict');
    assert.equal((await fetch(base + '/auth/status')).status, 403);
    const cookie = 'td_login=' + owner.value;
    assert.equal((await fetch(base + '/auth/action', { method: 'POST', headers: { cookie, 'content-type': 'application/json' }, body: '{}' })).status, 403);
    assert.equal((await fetch(base + '/auth/action', { method: 'POST', headers: { cookie, origin: 'https://evil.test', 'x-csrf-token': csrfFor(owner.value), 'content-type': 'application/json' }, body: '{}' })).status, 403);
    const state = await (await fetch(base + '/auth/status', { headers: { cookie } })).json();
    assert.equal(state.phase, 'choose'); assert.ok(!JSON.stringify(state).includes('private-pupil-1'));
    const startOther = async () => {
      const r = await fetch(base + '/auth'), otherCookie = r.headers.get('set-cookie').split(';')[0];
      const secret = decodeURIComponent(otherCookie.split('=')[1]);
      const response = await fetch(base + '/auth/start', { method: 'POST', headers: { cookie: otherCookie, 'x-csrf-token': csrfFor(secret), 'content-type': 'application/json' }, body: '{}' });
      return { cookie: otherCookie, secret, response };
    };
    const other = await startOther(), third = await startOther(), overCapacity = await startOther();
    assert.equal(other.response.status, 202); assert.equal(third.response.status, 202); assert.equal(overCapacity.response.status, 429);
    for (let i = 0; i < 30; i++) {
      const s = await (await fetch(base + '/auth/status', { headers: { cookie: other.cookie } })).json();
      if (s.phase === 'login') { assert.equal(s.pupils, undefined); assert.ok(s.fields.some(x => x.type === 'password')); break; }
      await new Promise(r => setTimeout(r, 100));
      if (i === 29) assert.fail('isolated second browser did not start');
    }
    for (const o of [other, third]) assert.equal((await fetch(base + '/auth/cancel', { method: 'POST', headers: { cookie: o.cookie, 'x-csrf-token': csrfFor(o.secret), 'content-type': 'application/json' }, body: '{}' })).status, 200);
    const [finished] = await Promise.all([ui.waitForResponse('**/auth/finish'), ui.getByRole('button', { name: 'Личное имя ученика' }).click()]);
    assert.equal(finished.status(), 200, finished.status() === 200 ? '' : JSON.stringify(await finished.json()));
    await ui.waitForURL(/\/day\//);
    assert.ok((await ui.content()).includes('Упражнение 42'));
    const cookies = await context.cookies(); let raw = cookies.find(c => c.name === 'td_session').value;
    let signedCookie = 'td_session=' + raw; const participant = store.authenticate(db, raw);
    assert.equal(participant.name, 'Ученик'); assert.equal(participant.steward, false);
    assert.equal(closed, launched); assert.ok(providerBodies.length > 0);
    const cat = await (await fetch(base + '/api/catalogue')).json(); assert.equal(cat.classes.length, 1);
    assert.ok(!JSON.stringify(cat).includes('Личное')); assert.ok(!JSON.stringify(cat).includes('private-pupil'));
    const record = db.prepare('SELECT vault FROM diary_connections').get(); assert.ok(!record.vault.includes('Личный'));
    const grades = await (await fetch(base + '/api/diary/grades', { headers: { cookie: signedCookie } })).json();
    assert.equal(grades.marks[0].value, '5'); assert.equal((await fetch(base + '/api/diary/grades')).status, 401);
    const guestResponse = await fetch(base + '/api/guest', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ classId: cat.classes[0].classId }) });
    assert.equal(guestResponse.status, 200); const guestCookie = guestResponse.headers.get('set-cookie').split(';')[0];
    const guestGrades = await (await fetch(base + '/api/diary/grades', { headers: { cookie: guestCookie } })).json();
    assert.deepEqual(guestGrades.marks, []); assert.equal(guestGrades.connected, false);
    assert.equal((await fetch(base + '/api/guest', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ classId: '7a' }) })).status, 400);
    const day = day2.dayView(db, participant, TODAY, { today: TODAY }), cellId = day.lessons[0].cellId;
    assert.equal(store.applyOp(db, participant, cellId, { opId: 'test-correction-1', kind: 'add', text: 'Правильное задание от класса' }).status, 201);
    db.prepare('UPDATE diary_connections SET updated_at=0').run();
    const sync = await fetch(base + '/api/diary/sync', { method: 'POST', headers: { cookie: signedCookie, 'x-csrf-token': csrfFor(raw), 'content-type': 'application/json' }, body: '{}' });
    assert.equal(sync.status, 200); assert.equal(closed, launched); assert.equal(db.prepare('SELECT COUNT(*) n FROM lessons WHERE class_id=?').get(participant.class_id).n, 1);
    assert.equal(day2.dayView(db, participant, TODAY, { today: TODAY }).lessons[0].cell.headline.source, 'community');
    // Upgrade/reconnect must rotate the ambient local token rather than adding grades to it.
    const priorToken = raw;
    await ui.goto(base + '/auth');
    await ui.getByLabel('Телефон, почта или СНИЛС', { exact: true }).fill('79999999999'); await ui.getByLabel('Пароль', { exact: true }).fill('very-private-password');
    await ui.getByRole('button', { name: 'Войти', exact: true }).click();
    await ui.getByLabel('Код подтверждения', { exact: true }).fill('123456');
    await ui.getByRole('button',{name:'Подтвердить код',exact:true}).click();
    await ui.getByRole('button', { name: 'Личное имя ученика' }).click(); await ui.waitForURL(/\/day\//);
    raw = (await context.cookies()).find(c => c.name === 'td_session').value; signedCookie = 'td_session=' + raw;
    assert.notEqual(raw, priorToken); assert.equal(store.authenticate(db, priorToken), null); assert.equal(store.authenticate(db, raw).id, participant.id);
    const exchange = await fetch(base + '/api/diary/mobile-token', { method: 'POST', headers: { cookie: signedCookie, 'x-csrf-token': csrfFor(raw), 'content-type': 'application/json' }, body: '{}' });
    assert.equal(exchange.status, 200); assert.equal((await exchange.json()).token, raw);
    assert.equal((await fetch(base + '/api/diary/mobile-token', { method: 'POST', headers: { cookie: signedCookie }, body: '{}' })).status, 403);
    await backend.close(); backend = createHostedAuth({ db, key, browserFactory: factory, maxBrowsers: 3 });
    assert.equal((await (await fetch(base + '/api/diary/grades', { headers: { cookie: signedCookie } })).json()).marks[0].value, '5');
    await ui.goto(base + '/grades'); assert.ok((await ui.content()).includes('Личный комментарий'));
    await ui.locator('.grade-settings > summary').click();
    await ui.getByRole('button', { name: 'Отключить Госуслуги' }).click();
    await ui.getByText('Подключите официальный дневник', { exact: false }).waitFor();
    assert.equal(db.prepare('SELECT COUNT(*) n FROM diary_connections').get().n, 0);
    assert.equal(errors.length, 0, errors.join('\n'));
    await ui.screenshot({ path: path.join(dir, 'grades-disconnected.png') });
    console.log('Synthetic browser-flow screenshot:', path.join(dir, 'grades-disconnected.png'));

    // Cancellation releases a browser; unknown fields never become executable selectors.
    await ui.goto(base + '/auth');
    await ui.getByLabel('Телефон, почта или СНИЛС', { exact: true }).waitFor();
    const secondOwner = (await context.cookies()).find(c => c.name === 'td_login').value;
    const invalid = await fetch(base + '/auth/action', { method: 'POST', headers: { cookie: signedCookie + '; td_login=' + secondOwner, 'x-csrf-token': csrfFor(secondOwner), 'content-type': 'application/json' }, body: JSON.stringify({ fields: [{ id: '"] body', value: 'attack' }] }) });
    assert.equal(invalid.status, 400);
    await ui.getByRole('button', { name: 'Отменить вход' }).click(); await ui.waitForURL(base + '/');
    assert.equal(closed, launched);
    const files = readdirSync(dir).filter(f => f.endsWith('.db') || f.endsWith('-wal'));
    for (const file of files) { const bytes = readFileSync(path.join(dir, file)); assert.ok(!bytes.includes(Buffer.from('very-private-password'))); assert.ok(!bytes.includes(Buffer.from('123456'))); assert.ok(!bytes.includes(Buffer.from('private-pupil-1'))); }
    const logout = await fetch(base + '/api/diary/logout', { method: 'POST', headers: { cookie: signedCookie, 'x-csrf-token': csrfFor(raw), 'content-type': 'application/json' }, body: '{}' });
    assert.equal(logout.status, 200); assert.equal(store.authenticate(db, raw), null);
  } catch (e) {
    console.log('Synthetic UI failure:', await ui.locator('body').innerText());
    throw e;
  } finally {
    await context.close(); await backend.close(); await new Promise(r => server.close(r)); await browser.close(); db.close();
  }
});

test('ESIA advances QR and optional messenger screens only, and never exposes unrelated actions', { timeout: 30000 }, async () => {
  const sample={host:'esia.gosuslugi.ru',fields:[],notice:'Вход по QR-коду',buttons:[{id:'password',label:'Логин и пароль'}]};
  assert.equal(automaticLoginAction(sample).id,'password');
  assert.equal(automaticLoginAction({...sample,host:'www.gosuslugi.ru'}),null);
  assert.equal(automaticLoginAction({...sample,notice:'Разрешите доступ к личным данным'}),null);
  assert.equal(automaticLoginAction({...sample,fields:[{type:'password'}]}),null);
  assert.equal(automaticLoginAction({...sample,buttons:[{id:'password',label:'Логин и пароль',disabled:true}]}),null);
  assert.equal(automaticLoginAction({...sample,notice:'Установите национальный мессенджер',buttons:[{id:'skip',label:'Пропустить'}]}).id,'skip');
  const browser=await chromium.launch({chromiumSandbox:true}),context=await browser.newContext();
  try{
    await context.route('https://esia.gosuslugi.ru/**',route=>route.fulfill({contentType:'text/html',body:`<!doctype html><html lang="ru"><meta charset="utf-8"><body><h1>Вход по QR-коду</h1><button id="password-mode">Логин и пароль</button><a href="/register">Зарегистрироваться</a><script>
      document.querySelector('#password-mode').onclick=()=>{
        document.body.innerHTML='<h1>Вход</h1><label>Телефон<input autocomplete="username"></label><label>Пароль<input type="password"></label><button id="login">Войти</button><button id="register">Зарегистрироваться</button><button>Эл. подпись</button><button>Восстановить</button>';
        document.querySelector('#login').onclick=()=>{
          document.body.innerHTML='<h1>Установите национальный мессенджер</h1><button>Узнать о MAX</button><button id="skip">Пропустить</button>';
          document.querySelector('#skip').onclick=()=>{document.body.innerHTML='<h1>Готово</h1>';};
        };
      };
    </script></body></html>`}));
    const page=await context.newPage();await page.goto('https://esia.gosuslugi.ru/login/');
    const driver=new BrowserDriver(page,context,()=>context.close());
    const view=await driver.view();
    assert.equal(view.screen,'password');assert.equal(view.fields.length,2);
    assert.deepEqual(view.buttons.map(b=>b.label),['Войти']);
    const hiddenId=await page.locator('#register').getAttribute('data-'+driver.tag);
    await assert.rejects(driver.act({button:hiddenId}),/stale-controls/);
    await driver.act({fields:view.fields.map(f=>({id:f.id,value:f.type==='password'?'synthetic-password':'synthetic-login'})),button:view.buttons[0].id});
    const complete=await driver.view();assert.match(complete.notice,/Готово/);assert.equal(complete.buttons.length,0);
    assert.equal(driver.automaticAttempts.size,2);await driver.view();assert.equal(driver.automaticAttempts.size,2);
  }finally{await browser.close();}
});

test('guest entry searches schools and classes, keeps groups, handles empty results and loads immediately', {timeout:30000}, async()=>{
  const {registerClass}=await import('../src/diary-accounts.mjs');
  const dir=mkdtempSync(path.join(tmpdir(),'td-entry-')),db=openDb(path.join(dir,'diary.db'));
  const backend=createHostedAuth({db,key:crypto.randomBytes(32),browserFactory:async()=>{throw new Error('guest flow must not launch a browser');}});
  for(const [classId,className,schoolId,schoolName] of [['one-8','8А','one','Гимназия №42, Краснодар'],['one-9','9Б','one','Гимназия №42, Краснодар'],['two-8','8А','two','Школа №5, Москва']]){
    registerClass(db,{classId,className,schoolId,schoolName,year:'2026-2027'},classId==='one-9'?[{subject:'Английский язык',group:'А'},{subject:'Английский язык',group:'Б'}]:[]);
  }
  let submitted,guestRequests=0;
  const server=http.createServer(async(req,res)=>{
    const url=new URL(req.url,'http://'+req.headers.host);
    if(url.pathname==='/api/guest'){
      submitted=await readInput(req);await new Promise(r=>setTimeout(r,150));
      if(++guestRequests===1)return sendJson(res,503,{error:'temporary',message:'Попробуйте ещё раз'});
      return sendJson(res,200,{redirect:'/opened'});
    }
    if(await backend.handle(req,res,url,null,TODAY))return;
    if(url.pathname.startsWith('/static/')){
      const file=url.pathname.slice(8);if(!['app.css','app.js','auth.css','auth.js','fonts/Onest.ttf','brand/gosuslugi.svg'].includes(file))return sendJson(res,404,{});
      return send(res,200,readFileSync(new URL('../public/'+file,import.meta.url)),{'content-type':file.endsWith('.css')?'text/css':file.endsWith('.ttf')?'font/ttf':file.endsWith('.svg')?'image/svg+xml':'text/javascript'});
    }
    if(url.pathname==='/')return sendHtml(res,200,render.landing());
    sendHtml(res,200,'<h1>Дневник открыт</h1>');
  });
  await new Promise(r=>server.listen(0,'127.0.0.1',r));const base='http://127.0.0.1:'+server.address().port;
  const browser=await chromium.launch({chromiumSandbox:true}),ui=await browser.newPage();
  const errors=[];ui.on('pageerror',e=>errors.push(e.message));
  try{
    for(const width of [390,1280]){
      await ui.setViewportSize({width,height:900});await ui.goto(base+'/');
      assert.equal(await ui.locator('input,select').count(),0);
      assert.ok(await ui.evaluate(()=>document.documentElement.scrollWidth<=innerWidth+1));
      // Hold one navigation at the browser's default action, so its pending UI can be inspected.
      await ui.evaluate(()=>document.addEventListener('click',event=>event.preventDefault(),{once:true}));
      await ui.getByRole('link',{name:'Открыть без аккаунта',exact:true}).click();
      assert.equal(await ui.getByRole('link',{name:'Открываем…',exact:true}).getAttribute('aria-busy'),'true');
      await ui.reload();
      await ui.getByRole('link',{name:'Открыть без аккаунта',exact:true}).click();
      const school=ui.getByRole('combobox',{name:'Школа',exact:true}),klass=ui.getByRole('combobox',{name:'Класс',exact:true});
      await school.fill('Несуществующая');await ui.getByText('Ничего не найдено',{exact:true}).waitFor();
      assert.equal(await klass.isDisabled(),true);
      await school.fill('краснодар');await school.press('Enter');
      await klass.fill('9');await klass.press('Enter');
      await ui.getByLabel('Английский язык: группа',{exact:true}).selectOption('Б');
      assert.ok(await ui.evaluate(()=>document.documentElement.scrollWidth<=innerWidth+1));
      await ui.getByRole('button',{name:'Открыть дневник',exact:true}).click();
      assert.equal(await ui.getByRole('button',{name:'Открываем дневник…',exact:true}).isDisabled(),true);
      if(width===390){
        await ui.getByText('Попробуйте ещё раз',{exact:true}).waitFor();
        assert.equal(await ui.getByRole('button',{name:'Открыть дневник',exact:true}).isEnabled(),true);
        assert.equal(await klass.inputValue(),'9Б · 2026/2027');
        await ui.getByRole('button',{name:'Открыть дневник',exact:true}).click();
      }
      await ui.waitForURL(base+'/opened');
      assert.deepEqual(submitted,{classId:'one-9',name:'',groups:[{subject:'Английский язык',group:'Б'}]});
    }
    assert.deepEqual(errors,[]);
  }finally{await browser.close();await backend.close();await new Promise(r=>server.close(r));db.close();}
});
