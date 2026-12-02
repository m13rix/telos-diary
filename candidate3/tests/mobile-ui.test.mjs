import {test} from 'node:test';
import assert from 'node:assert/strict';
import {mkdirSync} from 'node:fs';
import {chromium} from 'playwright';
import * as L from './lib.mjs';
import {shell} from '../src/render.mjs';
import {gradesView} from '../src/grades-view.mjs';
import {csrfFor} from '../src/util.mjs';

// All mutations use disposable synthetic classes. Real touch events exercise browser gesture arbitration.
test('phone layout, bottom navigation, day swipes and touch timetable reordering', {timeout:90000}, async()=>{
  const server=await L.start(),browser=await chromium.launch({chromiumSandbox:true});
  const person=await L.join(server.base,'7A-A','Мобильный тест');
  const original=(await L.day(server.base,person.token)).lessons;
  await L.op(server.base,person.token,original[0].cellId,{kind:'add',opId:'mobile_homework_seed',text:'Повторить правило. Выполнить упражнения 3 и 4, подготовить вопросы к следующему уроку.'});
  const context=await browser.newContext({viewport:{width:390,height:844},hasTouch:true,isMobile:true,reducedMotion:'reduce'});
  await context.addCookies([{name:'td_session',value:person.token,url:server.base}]);
  const page=await context.newPage(),errors=[];page.on('pageerror',e=>errors.push(e.message));
  const evidence=new URL('../var/evidence/mobile/',import.meta.url);mkdirSync(evidence,{recursive:true});
  const cdp=await context.newCDPSession(page);
  async function touch(from,to,{cancel=false,hold=false}={}){
    await cdp.send('Input.dispatchTouchEvent',{type:'touchStart',touchPoints:[{x:from.x,y:from.y,id:1}]});
    for(let step=1;step<=12;step++){
      await cdp.send('Input.dispatchTouchEvent',{type:'touchMove',touchPoints:[{x:from.x+(to.x-from.x)*step/12,y:from.y+(to.y-from.y)*step/12,id:1}]});
      await new Promise(r=>setTimeout(r,16));
    }
    if(hold)return;
    await cdp.send('Input.dispatchTouchEvent',{type:cancel?'touchCancel':'touchEnd',touchPoints:[]});
  }
  const dayURL=server.base+'/day/'+L.TODAY;
  try{
    for(const [width,height] of [[320,740],[360,800],[390,844],[430,932],[844,390]]){
      await page.setViewportSize({width,height});await page.goto(dayURL);
      const nav=await page.locator('.topnav').boundingBox(),first=await page.locator('.lesson').first().boundingBox();
      assert.ok(nav.y>=height-90 && nav.y+nav.height<=height+1,'navigation stays at the bottom');
      assert.ok(first.y<(height<500?240:290),'lessons start near the top, without the old header stack');
      assert.equal(await page.locator('.day-header .eyebrow:visible,.day-header .day-sub:visible,.section-heading .fine:visible').count(),0);
      assert.ok(await page.evaluate(()=>document.documentElement.scrollWidth<=innerWidth+1));
      await page.screenshot({path:new URL('diary-'+width+'.png',evidence).pathname,fullPage:true});
    }
    await page.setViewportSize({width:390,height:844});await page.goto(dayURL);
    const first=await page.locator('.lesson').first().boundingBox(),y=first.y+35;
    await Promise.all([page.waitForURL(server.base+'/day/2026-03-03'),touch({x:235,y},{x:65,y:y+3})]);
    assert.equal(await page.locator('.day-content').evaluate(n=>getComputedStyle(n).animationName),'none','reduced motion is respected');
    const content=await page.locator('.day-content').boundingBox();
    await Promise.all([page.waitForURL(dayURL),touch({x:65,y:content.y+55},{x:235,y:content.y+57})]);
    await touch({x:190,y:400},{x:195,y:530});assert.equal(page.url(),dayURL,'vertical scrolling never changes the day');
    await page.locator('.lesson').first().locator('details.more > summary').click();
    const input=page.locator('.lesson').first().locator('textarea');await input.fill('Черновик, который нельзя потерять');
    assert.equal(await page.locator('.topnav').isVisible(),false,'keyboard editing makes room for the form');
    await touch({x:280,y:260},{x:80,y:262});assert.equal(page.url(),dayURL,'an open homework editor blocks day swipes');
    assert.equal(await input.inputValue(),'Черновик, который нельзя потерять');
    await page.locator('[data-close-pane]').first().click();
    await page.getByRole('button',{name:'Изменить расписание',exact:true}).click();
    await page.locator('.edit-row').first().waitFor();
    assert.ok((await page.locator('#timetable-editor').boundingBox()).y<=80,'the editor aligns just below the top bar without double scroll gutters');
    assert.equal(await page.locator('.mobile-keyboard-open').count(),0,'opening timetable editing does not immediately open the keyboard');
    assert.ok(await page.locator('.time-field').first().evaluate(n=>n.getBoundingClientRect().width)>=100);
    assert.ok(await page.evaluate(()=>document.documentElement.scrollWidth<=innerWidth+1));
    const rowNames=()=>page.locator('.edit-row .subject-field').evaluateAll(nodes=>nodes.map(n=>n.value));
    const names=await rowNames();assert.ok(names.length>=3);
    const number=await page.locator('.edit-number').first().boundingBox(),subject=await page.locator('.subject-field').first().boundingBox();
    assert.ok(number.x+number.width<subject.x,'lesson numbers stay beside the grip, clear of subject names');
    assert.match(await page.locator('.edit-time-value').first().textContent(),/^\d{2}:\d{2}$/,'time display stays in 24-hour format regardless of browser locale');
    const initialScroll=await page.evaluate(()=>scrollY),autoGrip=await page.locator('.drag-handle').first().boundingBox();
    await touch({x:autoGrip.x+22,y:autoGrip.y+47},{x:autoGrip.x+22,y:760},{hold:true});
    await page.waitForFunction(initial=>scrollY>initial+20,initialScroll,{timeout:2500});
    await cdp.send('Input.dispatchTouchEvent',{type:'touchCancel',touchPoints:[]});
    assert.equal(await page.locator('.touch-reordering').count(),0,'cancelled auto-scroll drag clears its capture and visual state');
    await page.evaluate(()=>document.querySelector('#timetable-editor').scrollIntoView({block:'start'}));
    let grip=await page.locator('.drag-handle').first().boundingBox(),target=await page.locator('.edit-row').nth(2).boundingBox();
    await touch({x:grip.x+22,y:grip.y+47},{x:grip.x+22,y:target.y+45},{cancel:true});
    assert.deepEqual(await rowNames(),names,'cancelled touch reordering never changes the draft');
    grip=await page.locator('.drag-handle').first().boundingBox();target=await page.locator('.edit-row').nth(2).boundingBox();
    await touch({x:grip.x+22,y:grip.y+47},{x:grip.x+22,y:target.y+45});
    assert.equal((await rowNames())[2],names[0],'touch dragging moves a subject to its new position');
    assert.equal((await L.day(server.base,person.token)).lessons[0].subject,names[0],'dragging alone does not save changes');
    await page.locator('.drag-handle').nth(2).press('ArrowUp');assert.equal((await rowNames())[1],names[0],'keyboard handles remain an alternative to touch dragging');
    await page.screenshot({path:new URL('timetable-edit-390.png',evidence).pathname,fullPage:true});
    await page.locator('[data-save-timetable]').click();await page.waitForURL(dayURL);await page.locator('#timetable-editor').waitFor({state:'hidden'});
    const reordered=(await L.day(server.base,person.token)).lessons;
    assert.equal(reordered.find(l=>l.cellId===original[0].cellId).slot,2,'saving keeps lesson identity and homework attached');
    assert.match(reordered.find(l=>l.cellId===original[0].cellId).cell.entries[0].text,/Повторить правило/);
    assert.deepEqual(errors,[]);
    // Desktop retains its original navigation and date context.
    const desktop=await browser.newPage({viewport:{width:1280,height:900}});
    await desktop.context().addCookies([{name:'td_session',value:person.token,url:server.base}]);await desktop.goto(dayURL);
    assert.equal(await desktop.locator('.topnav').evaluate(n=>getComputedStyle(n).position),'static');
    assert.equal(await desktop.locator('.mobile-week-link:visible').count(),0);
    assert.equal(await desktop.locator('.day-header .eyebrow:visible,.day-header .day-sub:visible').count(),2);
    await desktop.close();
  }finally{await context.close();await browser.close();server.kill();await server.waitExit();}
});

test('phone grades use full-width marks and an aligned weighted average', {timeout:30000}, async()=>{
  const server=await L.start(),browser=await chromium.launch({chromiumSandbox:true});
  const person=await L.join(server.base,'7A-A','Оценки');
  const marks=Array.from({length:18},(_,i)=>({id:String(i),subject:i<14?'Английский язык':'Алгебра и начала анализа',value:i%4===0?'3':'5',weight:i%3===0?20:1,date:'2026-03-02',work:'Контрольная работа',comment:'Комментарий преподавателя'}));
  const saved={grades:{version:2,marks,years:[],periods:[]}};
  const p={id:person.id,name:person.name,class_name:'7А',steward:false};
  const context=await browser.newContext({viewport:{width:390,height:844},isMobile:true,hasTouch:true});const page=await context.newPage();
  await page.route(/\/grades(?:\?.*)?$/,route=>route.fulfill({contentType:'text/html',body:shell({title:'Оценки',p,csrf:csrfFor(person.token),body:'<section class="grades-page">'+gradesView(saved,Date.now())+'</section>',script:'auth.js'})}));
  const evidence=new URL('../var/evidence/mobile/',import.meta.url);mkdirSync(evidence,{recursive:true});
  try{
    for(const width of [320,390,430]){
      await page.setViewportSize({width,height:844});await page.goto(server.base+'/grades');
      assert.ok(await page.evaluate(()=>document.documentElement.scrollWidth<=innerWidth+1));
      assert.equal(await page.locator('.grade-chip').count(),18);
      const geometry=await page.locator('.grades-table tbody tr').evaluateAll(rows=>rows.map(row=>{
        const name=row.querySelector('th').getBoundingClientRect(),average=row.querySelector('.grade-average').getBoundingClientRect(),marks=row.querySelector('.grade-chips').getBoundingClientRect();
        return {aligned:Math.abs(name.y+name.height/2-average.y-average.height/2)<3,below:marks.y>=name.bottom,width:marks.width,rowWidth:row.getBoundingClientRect().width};
      }));
      assert.ok(geometry.every(r=>r.aligned&&r.below&&r.width>=r.rowWidth-1),'marks get the full width, with the average beside the subject');
      await page.screenshot({path:new URL('grades-'+width+'.png',evidence).pathname,fullPage:true});
      await page.locator('.grade-chip').first().click();await page.getByRole('dialog',{name:'Подробности оценки'}).waitFor();await page.getByRole('button',{name:'Закрыть',exact:true}).click();
    }
  }finally{await context.close();await browser.close();server.kill();await server.waitExit();}
});
