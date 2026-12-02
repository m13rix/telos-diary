import { test } from 'node:test';
import assert from 'node:assert/strict';
import { openDb } from '../src/db.mjs';
import * as store from '../src/store.mjs';
import * as review from '../src/homework-review.mjs';
import * as day from '../src/day2.mjs';
import * as timetable from '../src/timetable.mjs';
import * as witness from '../src/witness.mjs';
import { tmpDb, start, join, req, op } from './lib.mjs';

const date='2036-12-03', midnight=Date.parse(date+'T00:00:00+03:00'), hour=3600000;
const startAt=midnight-10*hour;
const never=async()=>{throw new Error('test unexpectedly called provider');};
function fixture(provider=null){
  const db=openDb(tmpDb());
  const a=store.join(db,{code:'7A-A',name:'Test author'}).participant;
  const p=code=>{const out=store.join(db,{code,name:'Test student'});return store.authenticate(db,out.token);};
  const one=p('7A-A'), two=p('7A-A'), reader=p('7A-A'), other=p('7B-A'), sibling=p('7A-B');
  const out=timetable.applyStatement(db,one,{opId:'new_lesson_abc',kind:'claim',date,slot:1,startTime:'08:15',subject:'Algebra',group:'A'});
  assert.ok(out.status<400,JSON.stringify(out));
  review.initHomeworkReview(db,{active:true,provider});
  const lesson=()=>day.dayView(db,one,date).lessons[0];
  const id=lesson().cellId;
  const add=(author,text,part='one')=>{
    const result=store.applyOp(db,author,id,{opId:'review_add_'+part,kind:'add',text});
    assert.equal(result.status,201,JSON.stringify(result));
    db.prepare('UPDATE ops SET at=? WHERE seq=?').run(startAt,result.op.seq);
    return result.op.seq;
  };
  const project=(at=startAt)=>review.reviewDetail(db,one,id,at).review;
  const run=(at=startAt)=>{
    db.prepare('UPDATE hw_review_jobs SET due=min(due,?)').run(at);
    return review.runHomeworkReview(db,{now:at});
  };
  return {db,one,two,reader,other,sibling,id,add,lesson,project,run};
}

test('no badge for empty, one author waits six hours, independent agreement confirms immediately',async()=>{
  const f=fixture();try {
    assert.deepEqual(f.project(),{state:'none',events:[]});
    f.add(f.one,'Read chapter 25.');
    assert.equal(f.project(startAt+6*hour-1).state,'added');
    assert.equal(f.project(startAt+6*hour).state,'confirmed');
    f.add(f.two,'Read chapter 25.','two');
    assert.equal(f.project(startAt+1).state,'confirmed');
  }finally{f.db.close();}
});

test('durable conflict, private requests, exact agreed candidate, no silent resolution',async()=>{
  const f=fixture();try{
    f.add(f.one,'Exercise 95.');f.add(f.two,'Exercise 58.','two');
    await f.run();
    assert.equal(f.project().state,'conflict');
    assert.equal(f.project().deadline,startAt+5*hour);
    const a=review.inbox(f.db,f.one,startAt).items[0], b=review.inbox(f.db,f.two,startAt).items[0];
    assert.equal(a.optionText,'Exercise 58.');assert.equal(b.optionText,'Exercise 95.');
    assert.deepEqual(review.inbox(f.db,f.reader,startAt).items,[]);
    assert.equal(review.reviewDetail(f.db,f.sibling,f.id,startAt).status,404);
    assert.equal(review.respond(f.db,f.other,a.id,{action:'agree'},startAt).status,404);
    assert.equal(review.respond(f.db,f.one,a.id,{action:'disagree'},startAt).status,400);
    assert.equal(review.inbox(f.db,f.one,startAt+5*hour).items.length,0);
    assert.equal(f.project(startAt+5*hour).state,'conflict');
    assert.equal(review.respond(f.db,f.one,a.id,{action:'agree'},startAt).status,200);
    await f.run(startAt+1);
    assert.equal(f.project(startAt+1).state,'confirmed');
    assert.equal(f.project(startAt+1).text,'Exercise 58.');
    assert.equal(f.lesson().cell.entries.length,2,'original assertions are not overwritten');
    assert.equal(review.respond(f.db,f.one,a.id,{action:'agree'},startAt+2).status,200);
  }finally{f.db.close();}
});

test('reports are deduped and private; complementary interpretations retain both source records',async()=>{
  const f=fixture({screen:async()=> 'allow',compare:async()=> 'compatible',merge:async()=> 'Paragraph 6, exercise 95.',resolve:async()=>({action:'wait'})});
  try{
    f.add(f.one,'Exercise 95.');f.add(f.two,'Paragraph 6, exercise 95.','two');
    assert.equal(f.lesson().cell.entries.length,2,'no model wait on submission');
    await f.run();
    assert.equal(f.project().state,'confirmed');assert.equal(f.project().text,'Paragraph 6, exercise 95.');
    const s=review.reportHomework(f.db,f.reader,f.id,{reason:'wrong',note:'TEST PRIVATE NOTE'},startAt+1);
    assert.equal(s.status,201);
    assert.equal(review.reportHomework(f.db,f.reader,f.id,{reason:'wrong'},startAt+2).id,s.id);
    assert.equal(f.project(startAt+2).state,'conflict');
    assert.equal(JSON.stringify(f.project(startAt+2)).includes('TEST PRIVATE NOTE'),false);
  }finally{f.db.close();}
});

test('a stale classifier cannot hide newer data; exact hold restores an explicitly paired replacement',async()=>{
  const f=fixture({screen:async({text})=>text.startsWith('BAD')?'vandalism':'allow',compare:never,merge:never,resolve:never});
  try{
    const good=f.add(f.one,'Original assignment');
    const added=f.add(f.one,'BAD STUB','bad');
    const rem=store.applyOp(f.db,f.one,f.id,{opId:'homework_replacement',kind:'remove',targets:[good]});
    assert.equal(rem.status,201); review.rememberReplacement(f.db,added,rem.op.seq);
    await f.run();await f.run(startAt+1);
    assert.deepEqual(f.lesson().cell.entries.map(x=>x.text),['Original assignment']);
    assert.equal(f.db.prepare("SELECT count(*) n FROM ops WHERE kind='hold'").get().n,1);
    let release, entered;
    const started=new Promise(resolve=>{entered=resolve;});
    const pending=new Promise(resolve=>{release=resolve;});
    review.initHomeworkReview(f.db,{active:true,provider:{screen:async()=>{entered();return pending;}}});
    const stale=f.add(f.one,'Another assignment','stale');
    const pass=f.run(startAt+2);await started;
    assert.equal(store.applyOp(f.db,f.one,f.id,{opId:'homework_removed_stale',kind:'remove',targets:[stale]}).status,201);
    f.add(f.one,'Newer text','newer');release('vandalism');await pass;
    assert.equal(f.db.prepare("SELECT count(*) n FROM ops WHERE kind='hold'").get().n,1);
    assert.ok(f.lesson().cell.entries.some(x=>x.text==='Newer text'));
  }finally{f.db.close();}
});

test('only the server Gosuslugi actor provides official corroboration',async()=>{
  const f=fixture();try{
    f.add(f.one,'Exercise 95.');
    const make=(key,observedAt)=>({source:'gosuslugi',witnessId:key,status:'complete',dates:[date],observedAt,
      items:[{itemKey:'a1',date,slot:1,startTime:'08:15',subject:'Algebra',group:'A',homework:'Exercise 95.',homeworkState:'text'}]});
    // Build the provider's witness using the same evidence schema as imports.
    const addWitness=(p, key, time)=>witness.importWitness(f.db,p,make(key,time),{trustedImport:true});
    assert.ok(addWitness(f.one,'untrusted_sample',Date.now()-4000).status<400);
    assert.equal(f.project().state,'added');
    const actor={...f.one,id:'p_official_synthetic',name:'Official fixture'};
    f.db.prepare('INSERT INTO participants(id,class_id,name,token_hash,created_at) VALUES(?,?,?,?,?)').run(actor.id,actor.class_id,actor.name,'!system:fixture',Date.now());
    assert.ok(addWitness(actor,'trusted_sample',Date.now()-2000).status<400);
    assert.equal(f.project().state,'confirmed');
  }finally{f.db.close();}
});

test('HTTP reports and inbox require authorized scope, writes never wait on provider',async()=>{
  const s=await start({today:date,env:{TD_HOMEWORK_REVIEW:'1',TD_HOMEWORK_AI:'0'}});
  try {
    const a=await join(s.base,'7A-A','A'), b=await join(s.base,'7A-B','B');
    const res=await req(s.base,'/api/timetable',{method:'POST',token:a.token,body:{opId:'lesson_api_hw',kind:'claim',date,slot:1,startTime:'08:15',subject:'Algebra',group:'A'}});
    assert.ok(res.status<400,res.text);
    const day=await req(s.base,'/api/day/'+date,{token:a.token});assert.equal(day.status,200,day.text);
    const id=day.json.lessons[0].cellId, path='/api/cells/'+id;
    assert.equal((await op(s.base,a.token,id,{opId:'homework_test_a',kind:'add',text:'Exercise 95.'})).status,201);
    assert.equal((await req(s.base,path+'/homework-report',{method:'POST',token:b.token,body:{reason:'wrong'}})).status,404);
    const r=await req(s.base,path+'/homework-report',{method:'POST',token:a.token,body:{reason:'other'}});
    assert.equal(r.status,201,r.text);
    const detail=await req(s.base,path+'/homework-review',{token:a.token});assert.equal(detail.json.review.state,'conflict');
    assert.ok(Array.isArray(detail.json.review.events));
    assert.equal((await req(s.base,'/api/homework/inbox')).status,401);
  } finally{s.kill();await s.waitExit();}
});
