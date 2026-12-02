import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import crypto from 'node:crypto';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { chromium, webkit, devices } from 'playwright';
import { openDb } from '../src/db.mjs';
import { createHostedAuth } from '../src/hosted-auth.mjs';
import { ProviderError, classMetadata } from '../src/diary-provider.mjs';
import { BrowserDriver } from '../src/hosted-browser.mjs';
import { csrfFor } from '../src/util.mjs';
import { parseCookies, send, sendJson, sendHtml } from '../src/http.mjs';
import { createGuest, registerClass, Vault } from '../src/diary-accounts.mjs';
import * as store from '../src/store.mjs';

const deferred = () => { let resolve; const promise = new Promise(r => { resolve = r; }); return {promise, resolve}; };
const passwordView = { fields: [
  { id:'username', type:'text', label:'Телефон', autocomplete:'username', disabled:false },
  { id:'password', type:'password', label:'Пароль', disabled:false }
], buttons:[{id:'submit', label:'Войти', disabled:false}] };

async function fixture(options = {}) {
  const root = mkdtempSync(path.join(tmpdir(), 'td-login-lifecycle-'));
  const db = openDb(path.join(root, 'diary.db'));
  const drivers = [];
  const key = crypto.randomBytes(32);
  let at = Date.now();
  const backend = createHostedAuth({ db, key, renewIntervalMs:0,
    clock:()=>at, maxBrowsers:1, idleMs:120000, ...options,
    browserFactory: options.browserFactory || (async () => {
      const driver = { closed:0, provider:{ pupils:async()=>{throw new ProviderError('not-signed-in');} },
        view:async()=>passwordView, act:async()=>{}, close:async()=>{driver.closed++;} };
      drivers.push(driver); return driver;
    }) });
  const requests=[];
  const server = http.createServer(async (req,res) => {
    res.on('finish',()=>requests.push({path:req.url,status:res.statusCode,hasCookie:!!req.headers.cookie,origin:req.headers.origin,type:req.headers['content-type']}));
    try {
      const url = new URL(req.url, 'http://' + req.headers.host);
      const bearer = /^Bearer ([A-Za-z0-9_-]+)$/.exec(req.headers.authorization || '')?.[1] || '';
      const cookieSession = parseCookies(req.headers.cookie).td_session || '';
      const participant = store.authenticate(db, bearer || cookieSession);
      const auth = participant ? { p: participant, token: bearer || cookieSession, via: bearer ? 'bearer' : 'cookie' } : null;
      if (await backend.handle(req,res,url,auth,'2026-11-12')) return;
      if(url.pathname.startsWith('/static/')) {
        const name=url.pathname.slice(8);
        if(!['auth.js','auth.css','app.css','fonts/Onest.ttf','brand/gosuslugi.svg'].includes(name))return sendJson(res,404,{});
        return send(res,200,readFileSync(new URL('../public/'+name,import.meta.url)),{
          'content-type': name.endsWith('.css')?'text/css':name.endsWith('.js')?'text/javascript':name.endsWith('.svg')?'image/svg+xml':'font/ttf'});
      }
      sendHtml(res,200,'<h1>Left login</h1>');
    } catch {sendJson(res,500,{error:'fixture-error'});}
  });
  await new Promise(r=>server.listen(0,'127.0.0.1',r));
  const base = 'http://127.0.0.1:'+server.address().port;
  async function owner() {
    const response=await fetch(base+'/auth');
    const cookie=response.headers.get('set-cookie').split(';')[0];
    const secret=decodeURIComponent(cookie.slice(cookie.indexOf('=')+1));
    return {cookie,csrf:csrfFor(secret)};
  }
  const api = async (owner, endpoint, body, extraHeaders={}) => {
    const response=await fetch(base+endpoint,{method:body===undefined?'GET':'POST',
      headers:{cookie:owner.cookie,'x-csrf-token':owner.csrf,'content-type':'application/json',...extraHeaders},
      body:body===undefined?undefined:JSON.stringify(body)});
    return {status:response.status, data:await response.json()};
  };
  return {base,backend,db,drivers,key,owner,api,requests,advance:ms=>{at+=ms;},
    close:async()=>{await backend.close();await new Promise(r=>server.close(r));db.close();rmSync(root,{recursive:true,force:true});}};
}

for (const engine of [chromium, ...(process.env.TD_TEST_WEBKIT==='1' ? [webkit] : [])]) {
  test(engine.name()+': iPhone-sized login shows controls and releases its slot on navigation', {timeout:20000}, async()=>{
    const f=await fixture(), browser=await engine.launch({proxy:{server:'http://127.0.0.1:9',bypass:'127.0.0.1,localhost'},...(engine===chromium?{chromiumSandbox:true}:{})});
    const context=await browser.newContext(devices['iPhone 13']);
    const ui=await context.newPage(), errors=[];
    ui.on('pageerror',e=>errors.push(e.message));

    try {
      await ui.goto(f.base+'/auth');
      await ui.getByLabel('Телефон, почта или СНИЛС',{exact:true}).waitFor({timeout:5000});
      assert.deepEqual(errors,[]);
      const input=ui.getByLabel('Пароль',{exact:true});
      await input.fill('transient-test-password');
      await ui.goto(f.base+'/');
      for(let i=0;i<50&&!f.drivers[0]?.closed;i++)await new Promise(r=>setTimeout(r,20));
      assert.equal(f.drivers[0]?.closed,1,'pagehide releases the unfinished login');
      await ui.goBack();
      await ui.getByLabel('Телефон, почта или СНИЛС',{exact:true}).waitFor({timeout:5000});
      assert.equal(await ui.getByLabel('Пароль',{exact:true}).inputValue(),'','back navigation must not restore a password');
      assert.equal(f.drivers.length,2,'back navigation starts a fresh window, not the cancelled flow');
      await ui.goto(f.base+'/');
      for(let i=0;i<50&&!f.drivers[1]?.closed;i++)await new Promise(r=>setTimeout(r,20));
      const other=await f.owner();
      assert.equal((await f.api(other,'/auth/start',{})).status,202);
    } catch(e) {
      console.log(engine.name(), 'page errors:',errors,'requests:',f.requests,'url:',ui.url(),'HTML:',(await ui.content()).slice(0,4000),'UI:',await ui.locator('body').innerText());
      throw e;
    } finally {await browser.close();await f.close();}
  });
  test(engine.name()+': repeated provider waiting states never leave a blank card', {timeout:15000},async()=>{
    const f=await fixture(), browser=await engine.launch({proxy:{server:'http://127.0.0.1:9',bypass:'127.0.0.1,localhost'},...(engine===chromium?{chromiumSandbox:true}:{})});
    const ui=await browser.newPage(devices['iPhone 13']);
    let views=0;
    try{
      await ui.route('**/auth/status',async route=>{
        const response=await route.fetch(), data=await response.json();
        if(data.phase==='login'){views++;data.fields=[];data.buttons=[];}
        await route.fulfill({response,json:data});
      });
      await ui.goto(f.base+'/auth');
      await ui.getByText('Продолжаем вход',{exact:true}).waitFor();
      for(let i=0;i<100&&views<3;i++)await new Promise(r=>setTimeout(r,50));
      assert.ok(views>=3,'exercise identical repeated provider states');
      assert.equal(await ui.locator('#auth-loading').isVisible(),true,'the loading message remains visible until controls exist');
      assert.equal(await ui.getByText('Продолжаем вход',{exact:true}).isVisible(),true);
    }finally{await browser.close();await f.close();}
  });
}

test('Android shell keeps incidental Continue behind progress and exposes OTP autofill only on the code step', {timeout:14000}, async()=>{
  let step='redirect', userActions=0, probes=0;
  const f=await fixture({browserFactory:async()=>({
    provider:{ pupils:async()=>{probes++;throw new ProviderError('not-signed-in');} },
    view:async()=>step==='redirect'?{screen:'waiting',fields:[],buttons:[{id:'continue',label:'Продолжить →'}]}
      :{screen:'otp',fields:[{id:'code',label:'Код из MAX',type:'text',maxLength:6}],buttons:[{id:'confirm',label:'Подтвердить'}]},
    act:async()=>{userActions++;}, close:async()=>{},
  })});
  const browser=await chromium.launch({proxy:{server:'http://127.0.0.1:9',bypass:'127.0.0.1,localhost'},chromiumSandbox:true});
  const page=await browser.newPage(devices['iPhone 13']);
  try {
    await page.goto(f.base+'/auth?surface=android');
    await page.getByText('Продолжаем вход',{exact:true}).waitFor();
    assert.equal(await page.locator('#hosted-auth').getAttribute('data-native'),'true');
    assert.equal(await page.locator('.auth-card').count(),0,'Android uses a full page, not a floating card');
    assert.equal(await page.locator('.auth-privacy').count(),0,'the Android shell has no web footer');
    assert.equal(await page.getByRole('button',{name:/продолжить/i}).count(),0);
    assert.equal(userActions,0);
    assert.notEqual(await page.title(),'Telos Diary · Verification code');
    step='code';
    const code=page.getByLabel('Код подтверждения',{exact:true});
    await code.waitFor();
    assert.equal(await page.title(),'Telos Diary · Verification code');
    assert.equal(await code.getAttribute('autocomplete'),'one-time-code');
    const before=probes;
    await code.evaluate(input=>{input.value='123456';input.dispatchEvent(new Event('input'));});
    assert.equal(await page.locator('.otp-entry.is-complete .is-filled').count(),6);
    assert.equal(userActions,0);
    const responseGate=deferred();
    await page.route('**/auth/action',async route=>{await responseGate.promise;await route.continue();});
    try {
      await page.getByRole('button',{name:'Подтвердить код',exact:true}).click();
      assert.equal(await page.locator('#auth-loading-title').textContent(),'Проверяем код');
      assert.equal(await page.locator('#auth-loading').isVisible(),true);
      assert.equal(await page.locator('#remote-controls').isVisible(),false);
      assert.equal(userActions,0,'loader is visible before a response from the server');
    } finally { responseGate.resolve(); }
    await page.waitForFunction(()=>!document.querySelector('#remote-controls').hidden&&document.querySelector('#remote-otp').value==='');
    assert.equal(await page.getByRole('button',{name:'Подтвердить код',exact:true}).isEnabled(),false);
    assert.equal(userActions,1);
    assert.equal(probes,before,'no pupil probing on an actionable OTP page');
  }finally{await browser.close();await f.close();}
});

test('remember-device control follows the Android language, preserves its initial preference and is keyboard accessible', {timeout:14000}, async()=>{
  const f=await fixture();
  const browser=await chromium.launch({proxy:{server:'http://127.0.0.1:9',bypass:'127.0.0.1,localhost'},chromiumSandbox:true});
  try {
    for (const [lang, text, remember, theme] of [['en','Remember on this phone',0,'light'],['ru','Запомнить на этом телефоне',1,'dark']]) {
      const page=await browser.newPage({...devices['iPhone 13'],viewport:{width:320,height:680}});
      // A stub exposes the control without taking or storing any credentials.
      await page.addInitScript(()=>{window.TelosCredentials={save(){throw Error('not supported by this UI fixture');}};});
      await page.goto(f.base+'/auth?surface=android&lang='+lang+'&remember='+remember+'&theme='+theme);
      const check=page.getByRole('checkbox',{name:text,exact:true});
      await check.waitFor();
      assert.equal(await check.isChecked(),Boolean(remember));
      const layout=await check.evaluate(input=>{
        const row=input.parentElement, tick=row.querySelector('.auth-save-tick'), copy=row.lastElementChild;
        const a=tick.getBoundingClientRect(), b=copy.getBoundingClientRect();
        return {flex:getComputedStyle(row).display, centered:Math.abs((a.top+a.bottom-b.top-b.bottom)/2)<1,
          sideBySide:a.right<b.left, tapArea:row.getBoundingClientRect().height};
      });
      assert.deepEqual({flex:layout.flex,centered:layout.centered,sideBySide:layout.sideBySide},
                       {flex:'flex',centered:true,sideBySide:true},lang);
      assert.ok(layout.tapArea>=48);
      await check.focus(); await page.keyboard.press('Space');
      assert.equal(await check.isChecked(),!remember);
      await page.locator('#auth-cancel').click();
      await page.waitForURL(f.base+'/'); await page.close();
    }
  }finally{await browser.close();await f.close();}
});

test('visible reconnection fills the saved password and OTP but waits for confirmation', {timeout:20000}, async()=>{
  let stage='password'; const acted=[]; let closed=0;
  const providerEntries=[
    {obj_type:'student_classes',data:[{student_id:'pupil-1',class_id:'provider-class-1',class_name:'8А',school_id:'school-1',school_name:'Тестовая школа'}]},
    {obj_type:'student_lessons',data:[]},{obj_type:'student_homeworks_materials',data:[]}
  ];
  const driver={
    provider:{
      pupils:async()=>{if(stage!=='signed-in')throw new ProviderError('not-signed-in');return[{id:'pupil-1',label:'Ученик',raw:{}}];},
      snapshots:async()=>providerEntries,
      objects:async()=>[]
    },
    view:async()=>stage==='password'
      ? {screen:'password',host:'esia.gosuslugi.ru',fields:[
          {id:'user',type:'text',label:'Телефон',autocomplete:'username',disabled:false},
          {id:'pass',type:'password',label:'Пароль',disabled:false}],
        buttons:[{id:'go',label:'Войти',disabled:false}],notice:'',phoneHint:''}
      : stage==='otp'||stage==='otp-filled'
        ? {screen:'otp',host:'esia.gosuslugi.ru',fields:[{id:'otp',type:'text',label:'Код подтверждения',autocomplete:'one-time-code',maxLength:6,disabled:false}],
          buttons:[{id:'confirm',label:'Подтвердить',disabled:false}],notice:'',phoneHint:'+7 *** **74'}
        : {screen:'waiting',host:'www.gosuslugi.ru',fields:[],buttons:[],notice:'',phoneHint:''},
    act:async(input)=>{acted.push(input);
      if(input.button==='go')stage='otp';
      else if(input.fields?.some(x=>x.id==='otp'))stage='otp-filled';
      else if(input.button==='confirm')stage='signed-in';
    },
    storage:async()=>({cookies:[],origins:[]}),
    close:async()=>{closed++;}, frame:async()=>Buffer.from('')
  };
  const f=await fixture({browserFactory:async()=>driver});
  try{
    const metadata=classMetadata({id:'pupil-1',raw:{}},providerEntries,'2026-11-12');
    registerClass(f.db,metadata,[]);
    const guest=createGuest(f.db,{classId:metadata.classId,name:'Тест',groups:[]});
    const sealed=new Vault(f.key).seal(guest.p.id,{storage:{cookies:[],origins:[]},studentId:'pupil-1',metadata,grades:{marks:[]},lessonEnds:[]});
    f.db.prepare(`INSERT INTO diary_connections(participant_id,vault,updated_at,session_checked_at,session_retry_at,session_error,sync_next_at,sync_retry_at,sync_error)
      VALUES(?,?,?,?,?,'not-signed-in',?,0,'')`).run(guest.p.id,sealed,1,1,1,1);
    const call=async(method,path,body)=>{
      const response=await fetch(f.base+path,{method,headers:{authorization:'Bearer '+guest.token,'content-type':'application/json'},body:body?JSON.stringify(body):undefined});
      return {status:response.status,data:await response.json()};
    };
    const started=await call('POST','/api/diary/reauth/start',{username:'+7 999 000-00-00',password:'correct-horse'});
    assert.equal(started.status,202);
    const flowId=started.data.flowId; assert.ok(flowId);
    let view=started.data;
    for(let i=0;i<30&&view.phase!=='otp'&&view.phase!=='manual';i++){
      await new Promise(r=>setTimeout(r,50));
      view=(await call('GET','/api/diary/reauth/status?flowId='+encodeURIComponent(flowId))).data;
    }
    assert.equal(view.phase,'otp');
    assert.equal(view.otpLength,6);
    assert.equal(JSON.stringify(view).includes('correct-horse'),false,'status never returns the password');
    assert.deepEqual(acted[0].fields.map(x=>x.value),['+7 999 000-00-00','correct-horse']);
    assert.equal(acted[0].button,'go');
    const otp=await call('POST','/api/diary/reauth/otp',{flowId,code:'123456'});
    assert.equal(otp.data.phase,'ready');
    assert.deepEqual(acted.at(-1).fields,[{id:'otp',value:'123456'}]);
    assert.equal(acted.at(-1).button,undefined,'the OTP is filled, not submitted');
    const confirmed=await call('POST','/api/diary/reauth/confirm',{flowId});
    assert.equal(confirmed.status,200);
    assert.equal(confirmed.data.phase,'done');
    assert.equal(acted.at(-1).button,'confirm');
    const row=f.db.prepare('SELECT session_error,updated_at FROM diary_connections WHERE participant_id=?').get(guest.p.id);
    assert.equal(row.session_error,'');
    assert.ok(row.updated_at>1);
    assert.equal(closed,1);
    // The test-only simulate flag ignores a healthy session and uses an empty provider profile.
    const simulated=await call('POST','/api/diary/reauth/start',{username:'+7 999 000-00-00',password:'correct-horse',simulate:true});
    assert.equal(simulated.status,202);
    assert.ok(simulated.data.flowId);
    await call('POST','/api/diary/reauth/cancel',{flowId:simulated.data.flowId});
    assert.ok(closed>=2);
  }finally{await f.close();}
});

test('Android English auth page follows the app language and omits the web footer',async()=>{
  const f=await fixture();
  try{
    const response=await fetch(f.base+'/auth?surface=android&lang=en'), html=await response.text();
    assert.match(html, /<html lang="en">/);
    assert.match(html, /Sign in with Gosuslugi/);
    assert.match(html, /data-native="true"/);
    assert.match(html, /Back<\/button>/);
    assert.match(html, /Opening Gosuslugi/);
    assert.equal(html.includes('auth-privacy'),false,'the native shell has no web footer');
    assert.equal(html.includes('Вход проходит через сервер Telos'),false);
  }finally{await f.close();}
});

test('abandoned client expires before the absolute login TTL and its slot is reused on demand',async()=>{
  const f=await fixture();
  try {
    const a=await f.owner(); await f.api(a,'/auth/start',{});
    f.advance(120001);
    const b=await f.owner();
    assert.equal((await f.api(b,'/auth/start',{})).status,202);
    assert.equal(f.drivers[0].closed,1);
    assert.equal((await f.api(a,'/auth/status')).status,410);
  }finally{await f.close();}
});

test('expiring a browser stuck in startup fails fast without releasing its slot prematurely', async()=>{
  const launch=deferred(); let launched=0;
  const f=await fixture({browserFactory:async()=>{
    launched++; if(launched===1)await launch.promise;
    return {close:async()=>{}};
  }});
  try {
    const old=await f.owner(); assert.equal((await f.api(old,'/auth/start',{})).status,202);
    f.advance(120001); const next=await f.owner();
    const start=Date.now(); const response=await f.api(next,'/auth/start',{});
    assert.equal(response.status,429); assert.equal(response.data.error,'browser-busy');
    assert.ok(Date.now()-start<1800,'do not wait for the other launch'); assert.equal(launched,1);
    launch.resolve();
    assert.equal((await f.api(next,'/auth/start',{})).status,202);
  }finally{launch.resolve();await f.close();}
});

test('a late pagehide cannot cancel a newer flow; leave requires owner CSRF and same origin',async()=>{
  const f=await fixture();
  try{
    const a=await f.owner(), first=await f.api(a,'/auth/start',{});
    assert.ok(first.data.flowId);
    await f.api(a,'/auth/cancel',{});
    const second=await f.api(a,'/auth/start',{});
    assert.notEqual(first.data.flowId,second.data.flowId);
    const leave=async(body,origin)=>{const response=await fetch(f.base+'/auth/leave',{method:'POST',headers:{cookie:a.cookie,...(origin?{origin}:{})},body:new URLSearchParams(body)});return response.status;};
    assert.equal(await leave({flowId:second.data.flowId,csrf:'wrong'}),403);
    const crossSite=await fetch(f.base+'/auth/leave',{method:'POST',headers:{cookie:a.cookie,origin:'null','sec-fetch-site':'cross-site'},body:new URLSearchParams({flowId:second.data.flowId,csrf:a.csrf})});
    assert.equal(crossSite.status,403,'the WebKit exception does not allow cross-site requests');
    assert.equal(await leave({flowId:second.data.flowId,csrf:a.csrf},'https://evil.test'),403);
    assert.equal(await leave({flowId:first.data.flowId,csrf:a.csrf}),200);
    assert.equal((await f.api(a,'/auth/status')).status,200);
    assert.equal(await leave({flowId:second.data.flowId,csrf:a.csrf},'null'),200,'WebKit pagehide uses an opaque origin but still proves CSRF and flow ownership');
    assert.equal((await f.api(a,'/auth/status')).status,410);
  }finally{await f.close();}
});

test('cancelling during launch never releases capacity until the late driver really closes',async()=>{
  const gate=deferred(), closeGate=deferred(), entered=deferred();
  let launches=0,closed=0;
  const f=await fixture({browserFactory:async()=>{launches++;await gate.promise;return {close:async()=>{closed++;entered.resolve();await closeGate.promise;}};}});
  try{
    const a=await f.owner();await f.api(a,'/auth/start',{});
    const cancelled=f.api(a,'/auth/cancel',{});
    await new Promise(r=>setTimeout(r,20));
    const b=await f.owner();
    assert.equal((await f.api(b,'/auth/start',{})).status,429);
    assert.equal(launches,1);
    gate.resolve();await entered.promise;
    assert.equal((await f.api(b,'/auth/start',{})).status,429);
    closeGate.resolve();assert.equal((await cancelled).status,200);assert.equal(closed,1);
    assert.equal((await f.api(b,'/auth/start',{})).status,202);
  }finally{gate.resolve();closeGate.resolve();await f.close();}
});

test('a stalled provider operation times out, closes its browser and releases capacity',async()=>{
  const f=await fixture({operationTimeoutMs:25});
  try{
    const a=await f.owner();await f.api(a,'/auth/start',{});
    f.drivers[0].provider.pupils=async()=>new Promise(()=>{});
    const response=await f.api(a,'/auth/status');
    assert.equal(response.status,504);assert.equal(response.data.error,'login-timeout');
    assert.equal(f.drivers[0].closed,1);
    const b=await f.owner();assert.equal((await f.api(b,'/auth/start',{})).status,202);
    assert.equal((await f.api(a,'/auth/status')).status,410);
  }finally{await f.close();}
});

test('provider redirect races stay loading; a transient pupil API failure does not hide usable controls',async()=>{
  const driver=new BrowserDriver({url:()=> 'https://esia.gosuslugi.ru/login/',evaluate:async()=>{throw new Error('Execution context was destroyed, most likely because of a navigation');}},null,async()=>{});
  await assert.rejects(driver.view(),e=>e.code==='provider-loading');
  const f=await fixture();
  try{
    const a=await f.owner();await f.api(a,'/auth/start',{});
    f.drivers[0].provider.pupils=async()=>{throw new ProviderError('provider-unavailable');};
    let response=await f.api(a,'/auth/status');
    assert.equal(response.status,200);assert.equal(response.data.fields[1].type,'password');
    f.drivers[0].view=async()=>{throw new ProviderError('provider-loading');};
    response=await f.api(a,'/auth/status');assert.equal(response.status,200);assert.equal(response.data.screen,'waiting');
    f.drivers[0].view=async()=>{throw new ProviderError('provider-navigation-blocked');};
    response=await f.api(a,'/auth/status');assert.equal(response.status,400);assert.equal(response.data.error,'provider-navigation-blocked','real security failures must not turn into endless loading');
  }finally{await f.close();}
});

test('visible polling renews the short lease but never extends the absolute login deadline',async()=>{
  const f=await fixture({ttlMs:180000});
  try{
    const a=await f.owner();await f.api(a,'/auth/start',{});
    f.advance(90000);assert.equal((await f.api(a,'/auth/status')).status,200);
    f.advance(90000);assert.equal((await f.api(a,'/auth/status')).status,410);
    assert.equal(f.drivers[0].closed,1);
  }finally{await f.close();}
});

test('Android dark theme is explicit, scoped, and keeps the native backdrop transparent', {timeout:20000}, async()=>{
  const f=await fixture();
  let browser;
  try {
    for (const [query,dark] of [['?surface=android&theme=dark',true],['?theme=dark&surface=android',true],['?surface=android&theme=light',false],['?surface=android',false],['?theme=dark',false],['?surface=android&theme=invalid',false]]) {
      const html=await (await fetch(f.base+'/auth'+query)).text();
      assert.equal(/<body class="[^"]*\bauth-dark\b/.test(html),dark,query);
      assert.match(html,/auth\.css\?v=login15/);
    }
    browser=await chromium.launch({chromiumSandbox:true});
    const page=await browser.newPage({viewport:{width:390,height:844}});
    await page.goto(f.base+'/auth?surface=android&theme=dark');
    await page.getByLabel('Пароль',{exact:true}).waitFor();
    const styles=await page.evaluate(()=>{
      const style=s=>getComputedStyle(document.querySelector(s));
      return {body:style('body').backgroundColor,field:style('.esia-field').backgroundColor,
        input:style('.esia-field input').color,button:style('.esia-submit').backgroundColor};
    });
    assert.equal(styles.body,'rgba(0, 0, 0, 0)');
    assert.equal(styles.field,'rgba(35, 36, 40, 0.925)');
    assert.equal(styles.input,'rgb(244, 244, 243)');
    assert.equal(styles.button,'rgb(255, 255, 255)');
  } finally { if(browser) await browser.close(); await f.close(); }
});
