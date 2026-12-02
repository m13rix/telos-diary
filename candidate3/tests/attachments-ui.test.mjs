import {test} from 'node:test';
import assert from 'node:assert/strict';
import {mkdirSync} from 'node:fs';
import {chromium} from 'playwright';
import * as L from './lib.mjs';

// Only disposable synthetic accounts and a temporary SQLite database, never an owner account.
const png=Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+jRZkAAAAASUVORK5CYII=','base64');
const photo={name:'рисунок.png',mimeType:'image/png',buffer:png};
const documentFile={name:'<img src=x onerror=alert(1)>.html',mimeType:'text/html',buffer:Buffer.from('<h1>Only a download</h1>')};
async function setup(fn,{width=390}={}) {
  const server=await L.start();
  const browser=await chromium.launch({chromiumSandbox:true});
  const person=await L.join(server.base,'7A-A','Файлы UI');
  const context=await browser.newContext({viewport:{width,height:900}});
  await context.addCookies([{name:'td_session',value:person.token,url:server.base}]);
  const page=await context.newPage(),errors=[];
  page.on('pageerror',e=>errors.push(e.message));
  const lessons=(await L.day(server.base,person.token)).lessons;
  const cellId=lessons[0].cellId;
  const card=()=>page.locator('#c_'+cellId);
  const open=async()=>{
    if(!await card().locator('details.more').evaluate(n=>n.open))await card().locator('details.more>summary').click();
    return card().locator('form.homework-form');
  };
  const view=async()=>(await L.day(server.base,person.token)).lessons.find(l=>l.cellId===cellId).cell;
  const waitSaved=async()=>{await page.waitForFunction(id=>!document.querySelector('#c_'+id+' [data-pending-attachments]')&&!document.querySelector('#c_'+id+'[aria-busy=true]'),cellId);};
  try{
    await page.goto(server.base+'/day/'+L.TODAY);
    await fn({server,person,page,context,cellId,card,open,view,waitSaved});
    assert.deepEqual(errors,[]);
  }finally{await context.close();await browser.close();server.kill();await server.waitExit();}
}

test('real backend: file-only homework, escaped per-entry links, edits preserve files and unrelated authors', {timeout:90000}, async()=>{
  await setup(async({server,person,page,cellId,card,open,view,waitSaved})=>{
    let form=await open();
    await form.locator('[data-homework-files]').setInputFiles([photo,documentFile]);
    assert.equal(await form.locator('.pending-file').count(),2);
    assert.equal(await form.locator('.pending-file img').count(),1);
    const evidence=new URL('../var/evidence/attachments/',import.meta.url);mkdirSync(evidence,{recursive:true});
    await page.screenshot({path:new URL('pending-files-390.png',evidence).pathname,fullPage:true});
    await form.locator('button[type=submit]').click();await waitSaved();
    let cell=await view();
    assert.equal(cell.entries.length,1);
    assert.equal(cell.entries[0].text,'Файлы к заданию');
    assert.equal(cell.entries[0].attachments.length,2);
    const ids=cell.entries[0].attachments.map(a=>a.id).sort();
    assert.equal(await card().locator('.homework-preview .homework-attachments a').count(),2);
    assert.equal(await card().locator('.homework-preview .homework-attachments img').count(),1);
    await page.screenshot({path:new URL('saved-files-390.png',evidence).pathname,fullPage:true});
    assert.equal(await card().locator('.homework-preview .homework-attachments span').filter({hasText:documentFile.name}).textContent(),documentFile.name);
    assert.equal(await card().locator('[onerror]').count(),0);
    const htmlFile=cell.entries[0].attachments.find(a=>a.name===documentFile.name);
    const download=await L.req(server.base,htmlFile.url,{token:person.token});
    assert.equal(download.status,200);assert.match(download.headers.get('content-disposition'),/^attachment/);
    assert.equal(download.headers.get('x-content-type-options'),'nosniff');
    form=await open();await form.locator('textarea').fill('Решить упражнение 5');
    await form.locator('button[type=submit]').click();await waitSaved();
    cell=await view();assert.deepEqual(cell.entries[0].attachments.map(a=>a.id).sort(),ids);
    const neighbor=await L.join(server.base,'7A-A','Другой автор');
    await L.op(server.base,neighbor.token,cellId,{kind:'add',opId:'ui_neighbor_unchanged',text:'Прочитать параграф'});
    cell=await view();const otherBefore=cell.entries.find(e=>e.text==='Прочитать параграф');
    await page.reload();form=await open();
    await form.locator('[data-homework-files]').setInputFiles({name:'таблица.csv',mimeType:'text/csv',buffer:Buffer.from('a,b\n1,2')});
    await form.locator('button[type=submit]').click();await waitSaved();
    cell=await view();
    const otherAfter=cell.entries.find(e=>e.text===otherBefore.text);
    assert.deepEqual(otherAfter.addSeqs,otherBefore.addSeqs,'file-only changes do not remove/add unrelated authors');
    assert.deepEqual(otherAfter.authors,otherBefore.authors);
    assert.equal(cell.entries.reduce((n,e)=>n+e.attachments.length,0),3);
    form=await open();
    const removeId=ids[0];
    await form.locator('[data-file-id="'+removeId+'"] [data-remove-existing]').click();
    await form.locator('button[type=submit]').click();await waitSaved();
    cell=await view();
    assert.equal(cell.entries.flatMap(e=>e.attachments).some(a=>a.id===removeId),false);
    assert.equal(cell.entries.flatMap(e=>e.attachments).length,2);
    assert.equal((await L.req(server.base,'/api/attachments/'+removeId,{token:neighbor.token})).status,404);
    await page.screenshot({path:new URL('homework-files-390.png',evidence).pathname,fullPage:true});
    assert.ok(await page.evaluate(()=>document.documentElement.scrollWidth<=innerWidth+1));
  });
});

test('real backend: failed upload and lost atomic receipt retry without duplicate files/assertions', {timeout:90000}, async()=>{
  await setup(async({server,person,page,cellId,card,open,view,waitSaved})=>{
    const form=await open(),uploadKeys=[],bodies=[];
    let failSecond=true,atomicBodies=[];
    await page.route('**/api/cells/*/attachments?*',async route=>{
      uploadKeys.push(route.request().headers()['x-upload-id']);
      bodies.push(route.request().postDataBuffer());
      if(uploadKeys.length===2&&failSecond){failSecond=false;await route.abort('failed');return;}
      await route.continue();
    });
    await form.locator('textarea').fill('Проверить файлы');
    await form.locator('[data-homework-files]').setInputFiles([photo,documentFile]);
    await form.locator('button[type=submit]').click();
    await page.waitForFunction(()=>document.querySelector('.attachment-status').textContent.includes('Нет связи'));
    assert.equal(await form.locator('.pending-file').count(),2);
    assert.equal(await form.locator('textarea').inputValue(),'Проверить файлы');
    assert.equal((await view()).entries.length,0,'a partial upload is not a saved assignment');
    let loseReceipt=true;
    await page.route('**/api/ops/atomic',async route=>{
      atomicBodies.push(route.request().postData());
      if(loseReceipt){loseReceipt=false;await route.fetch();await route.abort('failed');return;}
      await route.continue();
    });
    await form.locator('button[type=submit]').click();
    await page.waitForFunction(()=>document.querySelector('form.homework-form textarea').disabled && !document.querySelector('form.homework-form button[type=submit]').disabled);
    // First atomic request reached the actual backend; only its response was lost.
    assert.equal((await view()).entries.length,1);
    await form.locator('button[type=submit]').click();await waitSaved();
    const entry=(await view()).entries[0];
    assert.equal(entry.assertions,1);assert.equal(entry.attachments.length,2);
    assert.equal(uploadKeys.length,3,'already uploaded first file is not uploaded again');
    assert.equal(uploadKeys[1],uploadKeys[2],'ambiguous upload retries keep their operation key');
    assert.deepEqual(bodies[0],png,'uploads contain original raw bytes, not JSON/base64');
    assert.equal(atomicBodies.length,2);
    assert.equal(atomicBodies[0],atomicBodies[1],'ambiguous atomic retries keep the complete original operation IDs');
    assert.equal(await card().locator('.homework-preview .homework-attachments a').count(),2);
    const stored=await page.evaluate(()=>JSON.stringify(localStorage));
    assert.equal(stored.includes(documentFile.name),false);
    assert.equal(stored.includes('iVBOR'),false);
  },{width:1280});
});

test('real backend: renaming another author entry retains its visible attachments across atomic remove/add', {timeout:45000}, async()=>{
  await setup(async({server,page,cellId,open,view,waitSaved})=>{
    const author=await L.join(server.base,'7A-A','Автор вложения');
    const response=await fetch(server.base+'/api/cells/'+cellId+'/attachments?name='+encodeURIComponent('Задание автора.png'),{
      method:'POST',headers:{authorization:'Bearer '+author.token,'content-type':'image/png','x-upload-id':'ui_other_author_upload'},body:png
    });
    assert.equal(response.status,201);
    const {attachment}=await response.json();
    const added=await L.op(server.base,author.token,cellId,{kind:'add',opId:'ui_other_author_assertion',text:'Прочитать рассказ',attachments:[attachment.id]});
    assert.equal(added.status,201);
    await page.reload();
    const form=await open();
    assert.equal(await form.locator('.retained-attachments a').count(),1);
    await form.locator('textarea').fill('Прочитать рассказ и ответить на вопросы');
    await form.locator('button[type=submit]').click();await waitSaved();
    const cell=await view();
    assert.equal(cell.entries.length,1);
    assert.equal(cell.entries[0].text,'Прочитать рассказ и ответить на вопросы');
    assert.deepEqual(cell.entries[0].attachments.map(a=>a.id),[attachment.id]);
    assert.equal(cell.entries[0].assertions,1);
  });
});

test('offline metadata-only text edits retain attachment IDs in the durable outbox and drain on reconnect', {timeout:45000}, async()=>{
  await setup(async({server,person,page,cellId,open,view})=>{
    const response=await fetch(server.base+'/api/cells/'+cellId+'/attachments?name=existing.png',{
      method:'POST',headers:{authorization:'Bearer '+person.token,'content-type':'image/png','x-upload-id':'ui_offline_metadata_upload'},body:png
    });
    assert.equal(response.status,201);
    const {attachment}=await response.json();
    assert.equal((await L.op(server.base,person.token,cellId,{kind:'add',opId:'ui_offline_metadata_seed',text:'Исходный текст',attachments:[attachment.id]})).status,201);
    await page.reload();const form=await open();
    await form.locator('textarea').fill('Исправлено без новых файлов');
    let offline=true;
    await page.route('**/api/ops/atomic',route=>offline?route.abort('failed'):route.continue());
    await form.locator('button[type=submit]').click();
    await page.waitForFunction(()=>Object.keys(localStorage).some(k=>k.indexOf('td3.homeworkQueue.')===0 && JSON.parse(localStorage.getItem(k)).length===1));
    const queued=await page.evaluate(()=>JSON.parse(localStorage.getItem(Object.keys(localStorage).find(k=>k.indexOf('td3.homeworkQueue.')===0))));
    assert.equal(queued.length,1);
    const add=queued[0].ops.find(o=>o.kind==='add');
    assert.deepEqual(add.attachments,[attachment.id]);
    assert.equal(add.text,'Исправлено без новых файлов');
    assert.equal(JSON.stringify(queued).includes('iVBOR'),false);
    assert.equal(await form.getAttribute('data-pending-attachments'),null,'a durable metadata queue is not a raw-file draft');
    assert.equal((await view()).entries[0].text,'Исходный текст');
    offline=false;await page.evaluate(()=>window.dispatchEvent(new Event('online')));
    await page.waitForFunction(()=>Object.keys(localStorage).some(k=>k.indexOf('td3.homeworkQueue.')===0 && JSON.parse(localStorage.getItem(k)).length===0));
    const saved=(await view()).entries[0];
    assert.equal(saved.text,'Исправлено без новых файлов');
    assert.deepEqual(saved.attachments.map(a=>a.id),[attachment.id]);
    assert.equal(saved.assertions,1);
  });
});

test('paragraph reorder follows the field while attachments stay with their original entry', {timeout:45000}, async()=>{
  await setup(async({page,open,view,waitSaved,card})=>{
    let form=await open();
    await form.locator('textarea').fill('Первая часть\nВторая часть\nТретья часть');
    await form.locator('[data-homework-files]').setInputFiles(photo);
    await form.locator('button[type=submit]').click();await waitSaved();
    const first=(await view()).entries.find(e=>e.text==='Первая часть');
    assert.equal(first.attachments.length,1);
    form=await open();
    await form.locator('textarea').fill('Третья часть\nВторая часть\nПервая часть');
    await form.locator('button[type=submit]').click();await waitSaved();
    const entries=(await view()).entries;
    assert.deepEqual(entries.map(e=>e.text),['Третья часть','Вторая часть','Первая часть']);
    assert.deepEqual(entries.find(e=>e.text==='Первая часть').attachments.map(a=>a.id),first.attachments.map(a=>a.id));
    assert.equal(entries.find(e=>e.text==='Третья часть').attachments.length,0);
    assert.equal(await card().locator('.homework-text').count(),1,'the assignment retains a single aggregate text container');
  });
});

test('picker limits, remove pending, close/unload warnings and provider refresh guard', {timeout:45000}, async()=>{
  await setup(async({page,card,open})=>{
    const form=await open(),picker=form.locator('[data-homework-files]');
    await picker.setInputFiles({name:'too-big.bin',mimeType:'application/octet-stream',buffer:Buffer.alloc(10*1024*1024+1)});
    assert.match(await form.locator('.attachment-status').textContent(),/10 МиБ/);
    assert.equal(await form.locator('.pending-file').count(),0);
    await picker.setInputFiles(Array.from({length:11},(_,i)=>({name:i+'.txt',mimeType:'text/plain',buffer:Buffer.from('x')})));
    assert.match(await form.locator('.attachment-status').textContent(),/10 файлов/);
    assert.equal(await form.locator('.pending-file').count(),0);
    await picker.setInputFiles([photo,documentFile]);
    await form.locator('[data-remove-pending]').first().click();
    assert.equal(await form.locator('.pending-file').count(),1);
    await form.locator('[data-close-pane]').click();
    assert.equal(await card().locator('details.more').evaluate(n=>n.open),true);
    assert.equal(await form.locator('.pending-file').count(),1);
    assert.equal(await page.evaluate(()=>{
      const e=new Event('beforeunload',{cancelable:true});window.dispatchEvent(e);return e.defaultPrevented;
    }),true,'manual reload/navigation has an unsaved-files warning');
    // Closing the native details keeps the File objects; the explicit pending marker must block refresh.
    await card().locator('details.more>summary').click();
    await page.locator('h1').click();
    const old=await page.evaluate(()=>performance.timeOrigin);
    await page.route('**/api/diary/refresh',route=>route.fulfill({json:{updatedAt:Date.now()+100000,syncing:false,queued:false}}));
    await page.evaluate(()=>window.dispatchEvent(new Event('online')));
    await page.waitForTimeout(3000);
    assert.equal(await page.evaluate(()=>performance.timeOrigin),old);
    await open();assert.equal(await form.locator('.pending-file').count(),1);
    await form.locator('[data-remove-pending]').click();
    assert.equal(await form.getAttribute('data-pending-attachments'),null);
  });
});
