import test from "node:test";
import assert from "node:assert/strict";
import * as L from "./lib.mjs";

const date=L.TODAY, times=["08:55","09:55","10:55","11:50","12:40","13:35"];
const heads=l=>(l.occurrence?.versions??[]).filter(v=>v.head&&v.live).map(v=>v.seq);
const amend=(l,opId,patch)=>({kind:"amend",opId,lineageId:l.lessonId,cellId:l.cellId,
  expectedHeads:heads(l),...(heads(l).length?{supersedes:heads(l)}:{}),...patch});
const post=(s,p,body)=>L.req(s.base,"/api/timetable/batch",{method:"POST",token:p.token,body});
async function fixture(fn){
  await L.withServer(async s=>{
    const p=await L.join(s.base,"7A-A","Schedule regression"), before=await L.day(s.base,p.token,date);
    const setup=before.lessons.map((l,i)=>amend(l,"batch_setup_"+i,{startTime:times[i]}));
    setup.push({kind:"claim",opId:"batch_setup_sixth",date,slot:6,startTime:times[5],subject:"Music",group:""});
    assert.equal((await post(s,p,{ops:setup})).status,200);
    const view=await L.day(s.base,p.token,date);assert.equal(view.lessons.length,6);assert.equal(view.lessons[0].startTime,"08:55");
    assert.equal((await L.op(s.base,p.token,view.lessons[0].cellId,{kind:"add",opId:"batch_homework",text:"Preserve this assignment"})).status,201);
    await fn(s,p,view);
  },{env:{TD_SEED:"1",TD_HOST:"127.0.0.1"}});
}
function insertion(view){return {ops:[{kind:"claim",opId:"batch_missing_first",date,slot:1,startTime:"08:00",subject:"Missing first lesson",group:""},
  ...view.lessons.map((l,i)=>amend(l,"batch_shift_"+i,{date,slot:i+2,startTime:times[i]}))]};}
function journalCount(s){const db=L.openDb(s.db);try{return db.prepare("SELECT COUNT(*) n FROM journal").get().n;}finally{db.close();}}

test("insert at the beginning: shift six lessons atomically, preserve homework and replay safely",async()=>{
  await fixture(async(s,p,view)=>{
    const body=insertion(view),r=await post(s,p,body);assert.equal(r.status,200,r.text);
    assert.deepEqual(r.json.results.map(x=>x.opId),body.ops.map(x=>x.opId),"keep response order");
    const after=await L.day(s.base,p.token,date);assert.equal(after.lessons.length,7);
    assert.equal(after.lessons[0].startTime,"08:00");assert.equal(after.lessons[0].subject,"Missing first lesson");
    for(let i=0;i<6;i++){const l=after.lessons[i+1];assert.equal(l.lessonId,view.lessons[i].lessonId);
      assert.equal(l.cellId,view.lessons[i].cellId);assert.equal(l.slot,i+2);assert.equal(l.startTime,times[i]);}
    assert.equal(after.lessons[1].cell.entries[0].text,"Preserve this assignment");
    const count=journalCount(s),retry=await post(s,p,body);assert.equal(retry.status,200,retry.text);
    assert.ok(retry.json.results.every(x=>x.replayed));assert.equal(journalCount(s),count);
  });
});

test("canceled lesson keeps history but frees its slot for a replacement",async()=>{
  await fixture(async(s,p,view)=>{
    const claim=insertion(view).ops[0],count=journalCount(s);
    const r=await post(s,p,{ops:[claim,amend(view.lessons[0],"batch_cancel_first",{status:"canceled"})]});
    assert.equal(r.status,200,r.text);assert.equal(journalCount(s),count+2);
    const after=await L.day(s.base,p.token,date);
    assert.equal(after.lessons.length,6);assert.ok(!after.lessons.some(l=>l.lessonId===view.lessons[0].lessonId));
    const archive=await L.req(s.base,"/api/cells/"+view.lessons[0].cellId,{token:p.token});
    assert.ok(archive.json.cell.occurrence.canceled);assert.equal(archive.json.cell.entries[0].text,"Preserve this assignment");
    assert.ok(after.lessons.some(l=>l.subject===claim.subject && !l.occurrence.canceled));
    const savedCount=journalCount(s);assert.equal((await post(s,p,{ops:[claim,amend(view.lessons[0],"batch_cancel_first",{status:"canceled"})]})).status,200);assert.equal(journalCount(s),savedCount);
  });
});

test("genuinely occupied claim rejects and rolls back amendments",async()=>{
  await fixture(async(s,p,view)=>{
    const body={ops:[insertion(view).ops[0],amend(view.lessons[1],"batch_rollback_amend",{subject:"Must roll back"})]};
    const count=journalCount(s),r=await post(s,p,body);assert.equal(r.status,409);assert.equal(r.json.error,"slot-taken");
    assert.equal(journalCount(s),count);assert.equal((await L.day(s.base,p.token,date)).lessons[1].subject,view.lessons[1].subject);
  });
});

test("two new claims cannot take the same freed slot; complete rollback",async()=>{
  await fixture(async(s,p,view)=>{
    const body=insertion(view);body.ops.push({...body.ops[0],opId:"batch_duplicate_slot",subject:"Conflicting new lesson"});
    const count=journalCount(s),r=await post(s,p,body);assert.equal(r.status,409);assert.equal(r.json.error,"slot-taken");
    assert.equal(journalCount(s),count);assert.equal((await L.day(s.base,p.token,date)).lessons.length,6);
  });
});

test("stale timetable rejects complete insertion without writes",async()=>{
  await fixture(async(s,p,view)=>{
    const body=insertion(view);body.ops[1].expectedHeads=[];
    const count=journalCount(s),r=await post(s,p,body);assert.equal(r.status,409);assert.equal(r.json.error,"stale-timetable");assert.equal(journalCount(s),count);
  });
});

test("insertion and recurring weekday save together and replay safely",async()=>{
  await fixture(async(s,p,view)=>{
    const body=insertion(view);
    body.recurring={opId:"batch_weekly_insert",date,expectedVersion:view.defaultVersion,slots:body.ops.map((o,i)=>({
      slot:o.slot,startTime:o.startTime,subject:i?view.lessons[i-1].subject:o.subject,group:i?view.lessons[i-1].group:"",
      sourceSlot:i?view.lessons[i-1].slot:null,sourceSubject:i?view.lessons[i-1].subject:"",sourceGroup:i?view.lessons[i-1].group:"",sourceTime:i?view.lessons[i-1].startTime:""
    }))};
    const r=await post(s,p,body);assert.equal(r.status,200,r.text);
    const next=await L.day(s.base,p.token,"2026-03-09");assert.equal(next.lessons.length,7);
    assert.equal(next.lessons[0].subject,"Missing first lesson");assert.equal(next.lessons[0].startTime,"08:00");
    const count=journalCount(s);assert.equal((await post(s,p,body)).status,200);assert.equal(journalCount(s),count);
  });
});

test("Pixel-style recurring replacement: remove four, insert three, reorder and retime survivors",async()=>{
  await L.withServer(async s=>{
    const p=await L.join(s.base,"7A-A","Bulk schedule correction"),selected="2026-04-07";
    const subjects=["Обществознание","Математика","Физкультура","Химия","Физика","Алгебра","Алгебра","Англ. яз."];
    const starts=["08:00","08:55","09:50","10:50","11:30","12:30","13:20","14:10"];
    assert.equal((await post(s,p,{ops:subjects.map((subject,i)=>({kind:"claim",opId:"bulk_original_"+i,date:selected,slot:i+1,startTime:starts[i],subject,group:""}))})).status,200);
    const before=await L.day(s.base,p.token,selected),old=before.lessons;
    for(const i of [1,2])assert.equal((await L.op(s.base,p.token,old[i].cellId,{kind:"add",opId:"bulk_homework_"+i,text:"Assignment "+i})).status,201);
    const final=[{old:old[0],time:"08:00"},{subject:subjects[0],time:"08:55"},{old:old[2],time:"09:55"},
      {subject:"Литература",time:"10:55"},{old:old[5],time:"11:30"},{old:old[6],time:"12:40"},{subject:"Алгебра",time:"13:30"}];
    const removed=[1,3,4,7];
    const ops=final.flatMap((r,i)=>r.old?(i===0?[]:[amend(r.old,"bulk_move_"+i,{slot:i+1,startTime:r.time})]):
      [{kind:"claim",opId:"bulk_insert_"+i,date:selected,slot:i+1,startTime:r.time,subject:r.subject,group:""}]);
    ops.push(...removed.map(i=>amend(old[i],"bulk_cancel_"+i,{status:"canceled"})));
    const body={ops,recurring:{opId:"bulk_weekly_default",date:selected,expectedVersion:before.defaultVersion,
      slots:final.map((r,i)=>({slot:i+1,startTime:r.time,subject:r.old?.subject??r.subject,group:"",
        sourceSlot:r.old?.slot??null,sourceSubject:r.old?.subject??"",sourceGroup:"",sourceTime:r.old?.startTime??""}))}};
    const r=await post(s,p,body);assert.equal(r.status,200,r.text);
    const after=await L.day(s.base,p.token,selected),active=after.lessons.filter(l=>!l.occurrence.canceled);
    assert.equal(active.length,7);assert.equal(after.lessons.length,7);
    assert.ok(removed.every(i=>!after.lessons.some(l=>l.lessonId===old[i].lessonId)));
    assert.deepEqual(after.timetableConflicts,[],"archived placements are not active conflicts");
    assert.deepEqual(active.map(l=>l.startTime),final.map(l=>l.time));
    assert.deepEqual(active.map(l=>l.subject),final.map(l=>l.old?.subject??l.subject));
    for(const [at,source] of [[0,0],[2,2],[4,5],[5,6]])assert.equal(active[at].cellId,old[source].cellId);
    assert.equal(active[2].cell.entries[0].text,"Assignment 2");
    const archive=await L.req(s.base,"/api/cells/"+old[1].cellId,{token:p.token});
    assert.equal(archive.json.cell.entries[0].text,"Assignment 1");
    const next=await L.day(s.base,p.token,"2026-04-14");
    assert.deepEqual(next.lessons.filter(l=>!l.occurrence.canceled).map(l=>[l.subject,l.startTime]),active.map(l=>[l.subject,l.startTime]));
    const count=journalCount(s);assert.equal((await post(s,p,body)).status,200);assert.equal(journalCount(s),count);
  },{env:{TD_SEED:"1",TD_HOST:"127.0.0.1"}});
});

test("canceled head does not hide a scheduled fork when checking occupancy",async()=>{
  await fixture(async(s,p,view)=>{
    for(const [opId,patch] of [["fork_cancel_branch",{status:"canceled"}],["fork_scheduled_branch",{subject:"Scheduled branch"}]]){
      const r=await L.req(s.base,"/api/timetable",{method:"POST",token:p.token,body:amend(view.lessons[0],opId,patch)});assert.equal(r.status,201,r.text);
    }
    const r=await post(s,p,{ops:[insertion(view).ops[0]]});assert.equal(r.status,409);assert.equal(r.json.error,"slot-taken");
  });
});

test("all canceled lessons leave automatic numbering free while retaining history",async()=>{
  await fixture(async(s,p,view)=>{
    const cancellations=view.lessons.map((l,i)=>amend(l,"cancel_all_"+i,{status:"canceled"}));
    assert.equal((await post(s,p,{ops:cancellations})).status,200);
    const r=await L.req(s.base,"/api/timetable",{method:"POST",token:p.token,body:{kind:"claim",opId:"automatic_new_first",date,startTime:"08:00",subject:"New first lesson"}});
    assert.equal(r.status,201,r.text);assert.equal(r.json.slot,1);
  });
});

test("weekly pattern can reuse a canceled slot without losing its history",async()=>{
  await fixture(async(s,p,view)=>{
    assert.equal((await post(s,p,{ops:[amend(view.lessons[0],"pattern_cancel_old",{status:"canceled"})]})).status,200);
    const r=await L.req(s.base,"/api/timetable",{method:"POST",token:p.token,body:{kind:"pattern",opId:"pattern_replacement",from:date,to:date,periodDays:7,slots:[{weekday:1,startTime:"08:55",subject:"Pattern replacement",group:""}]}});
    assert.equal(r.status,201,r.text);
    const after=await L.day(s.base,p.token,date);assert.ok(!after.lessons.some(l=>l.lessonId===view.lessons[0].lessonId));
    assert.ok(after.lessons.some(l=>l.subject==="Pattern replacement" && !l.occurrence.canceled));
  });
});

test("pre-marker native/web deletions disappear after restart and old receipts still replay",async()=>{
  await fixture(async(s,p,view)=>{
    const key="ui_"+"a".repeat(32),body={ops:[amend(view.lessons[0],key,{status:"canceled"})]};
    assert.equal((await post(s,p,body)).status,200);
    const db=L.openDb(s.db);
    try{db.prepare("UPDATE journal SET payload=json_remove(payload,'$.removed') WHERE op_key=?").run(key);}finally{db.close();}
    const next=await L.start({db:s.db,env:{TD_SEED:"1",TD_HOST:"127.0.0.1"}});
    try{
      const after=await L.day(next.base,p.token,date);
      assert.ok(!after.lessons.some(l=>l.lessonId===view.lessons[0].lessonId));
      assert.equal((await post(next,p,body)).status,200,"pre-marker receipt remains idempotent");
      const archive=await L.req(next.base,"/api/cells/"+view.lessons[0].cellId,{token:p.token});
      assert.equal(archive.json.cell.entries[0].text,"Preserve this assignment");
    }finally{next.kill();await next.waitExit();}
  });
});

test("a genuinely canceled lesson can subsequently be deleted from the timetable",async()=>{
  await fixture(async(s,p,view)=>{
    const l=view.lessons[0];
    assert.equal((await L.req(s.base,"/api/timetable",{method:"POST",token:p.token,body:amend(l,"teacher_cancellation",{status:"canceled"})})).status,201);
    const canceled=(await L.day(s.base,p.token,date)).lessons.find(r=>r.lessonId===l.lessonId);
    assert.ok(canceled.occurrence.canceled,"a cancellation is distinct from deletion");
    const r=await post(s,p,{ops:[amend(canceled,"delete_canceled_lesson",{status:"canceled"})]});
    assert.equal(r.status,200,r.text);
    assert.ok(!(await L.day(s.base,p.token,date)).lessons.some(r=>r.lessonId===l.lessonId));
  });
});

test("stale recurring version rolls back dated insertion too",async()=>{
  await fixture(async(s,p,view)=>{
    const body=insertion(view);body.recurring={opId:"batch_stale_default",date,expectedVersion:"stale",slots:[{slot:1,startTime:"08:00",subject:"Missing first lesson",group:""}]};
    const count=journalCount(s),r=await post(s,p,body);assert.equal(r.status,409,r.text);assert.equal(r.json.error,"stale-default");
    assert.equal(journalCount(s),count);assert.equal((await L.day(s.base,p.token,date)).lessons.length,6);
  });
});
