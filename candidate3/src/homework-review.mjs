import * as store from './store.mjs';
import * as mod from './moderation.mjs';
import { occurrenceByCellId, occurrencesOnDate, visibleTo } from './timetable.mjs';
import { witnessStateForDate, officialFor } from './witness.mjs';
import { contentHash, newId, normText, parseJson, validDate } from './util.mjs';

// The journal remains the source of truth. Reviews are version-bound projections; no AI request
// blocks a homework write, and a response for old evidence cannot affect the current assignment.
const enabled = new WeakMap();
const MIN = 60_000, DAY = 1440 * MIN, LIMIT = 12;
const reasons = new Set(['wrong','conflicting','unsafe','personal','spam','other']);
const missing = () => ({ status: 404, error: 'not-found' });
const truth = value => Boolean(value);
const lang = (en, ru) => ({ en, ru });
const sqlTime = "(CAST(strftime('%s','now') AS INTEGER)*1000)";
const dirty = (cell, time) => `INSERT INTO hw_review_jobs(cell_id,due) VALUES(${cell},${time})
  ON CONFLICT(cell_id) DO UPDATE SET due=excluded.due,generation=generation+1,attempts=0`;

export function initHomeworkReview(db, { active = false, provider = null } = {}) {
  db.exec(`
    CREATE TABLE IF NOT EXISTS hw_review_config(id INTEGER PRIMARY KEY CHECK(id=1), active INTEGER NOT NULL);
    CREATE TABLE IF NOT EXISTS hw_review_jobs(cell_id TEXT PRIMARY KEY, due INTEGER NOT NULL, generation INTEGER NOT NULL DEFAULT 1, attempts INTEGER NOT NULL DEFAULT 0);
    CREATE INDEX IF NOT EXISTS hw_review_jobs_due ON hw_review_jobs(due);
    CREATE TABLE IF NOT EXISTS hw_review_dates(class_id TEXT NOT NULL, date TEXT NOT NULL, PRIMARY KEY(class_id,date));
    CREATE TABLE IF NOT EXISTS hw_review_checks(seq INTEGER PRIMARY KEY REFERENCES ops(seq), verdict TEXT NOT NULL);
    CREATE TABLE IF NOT EXISTS hw_review_cases(
      cell_id TEXT NOT NULL, version TEXT NOT NULL, class_id TEXT NOT NULL, subject TEXT NOT NULL, group_key TEXT NOT NULL, date TEXT NOT NULL,
      state TEXT NOT NULL, display TEXT, chosen TEXT, provisional INTEGER NOT NULL DEFAULT 0,
      opened INTEGER NOT NULL, changed INTEGER NOT NULL, deadline INTEGER NOT NULL, PRIMARY KEY(cell_id,version));
    CREATE INDEX IF NOT EXISTS hw_review_case_history ON hw_review_cases(class_id,subject,group_key,state,changed);
    CREATE TABLE IF NOT EXISTS hw_review_reports(
      id TEXT PRIMARY KEY, cell_id TEXT NOT NULL, version TEXT NOT NULL, participant_id TEXT NOT NULL,
      reason TEXT NOT NULL, note TEXT NOT NULL, at INTEGER NOT NULL, UNIQUE(cell_id,version,participant_id));
    CREATE INDEX IF NOT EXISTS hw_review_person_rate ON hw_review_reports(participant_id,at);
    CREATE TABLE IF NOT EXISTS hw_review_revert(add_seq INTEGER PRIMARY KEY, remove_seq INTEGER NOT NULL);
    CREATE TABLE IF NOT EXISTS hw_review_messages(
      id TEXT PRIMARY KEY, cell_id TEXT NOT NULL, version TEXT NOT NULL, recipient TEXT NOT NULL,
      option_key TEXT, action TEXT, argument TEXT, answered INTEGER,
      UNIQUE (cell_id,version,recipient));
    CREATE INDEX IF NOT EXISTS hw_review_inbox ON hw_review_messages(recipient);
    CREATE TRIGGER IF NOT EXISTS hw_review_ops AFTER INSERT ON ops
      WHEN NEW.kind IN ('add','remove','retract','hold','none','unknown') AND (SELECT active FROM hw_review_config WHERE id=1)=1
    BEGIN
      ${dirty('NEW.cell_id',sqlTime)};
    END;
    CREATE TRIGGER IF NOT EXISTS hw_review_witness AFTER INSERT ON journal
      WHEN NEW.kind='witness' AND (SELECT active FROM hw_review_config WHERE id=1)=1
    BEGIN
      INSERT OR IGNORE INTO hw_review_dates(class_id,date) SELECT NEW.class_id,value FROM json_each(NEW.payload,'$.dates') WHERE type='text';
    END;
    CREATE TRIGGER IF NOT EXISTS hw_review_legacy_report AFTER INSERT ON reports
      WHEN (SELECT active FROM hw_review_config WHERE id=1)=1
    BEGIN
      ${dirty('NEW.cell_id',sqlTime)};
    END;
    CREATE TRIGGER IF NOT EXISTS hw_review_legacy_event AFTER INSERT ON report_events
      WHEN (SELECT active FROM hw_review_config WHERE id=1)=1
    BEGIN
      INSERT INTO hw_review_jobs(cell_id,due) SELECT cell_id,${sqlTime} FROM reports WHERE id=NEW.report_id
        ON CONFLICT(cell_id) DO UPDATE SET due=excluded.due,generation=generation+1,attempts=0;
    END;
  `);
  db.prepare('INSERT INTO hw_review_config VALUES(1,?) ON CONFLICT(id) DO UPDATE SET active=excluded.active').run(active ? 1 : 0);
  enabled.set(db, { active, provider });
}

export const reviewEnabled = db => enabled.get(db)?.active === true;
const enqueue = (db, id, now) => db.prepare(dirty('?', '?')).run(id, now);

// An editor replacement is append-new then remove-old. Only restore an explicitly paired removal
// we can prove belongs to that very edit. Never infer a pair from timestamps or touch classmates.
export function rememberReplacement(db, add, remove) {
  if (!reviewEnabled(db)) return;
  const a = Number(add), r = Number(remove);
  if (!Number.isSafeInteger(a) || !Number.isSafeInteger(r) || a === r) return;
  db.prepare(`INSERT OR IGNORE INTO hw_review_revert(add_seq,remove_seq)
    SELECT a.seq,r.seq FROM ops a JOIN ops r ON r.cell_id=a.cell_id AND r.participant_id=a.participant_id
    WHERE a.seq=? AND a.kind='add' AND r.seq=? AND r.kind='remove'`).run(a,r);
}

const dateDue = date => Date.parse(date+'T00:00:00+03:00');
const moment = (at, due, fraction) => Math.round(at + Math.max(0, due-at)*fraction);
const comparable = text => normText(text).normalize('NFC').replace(/\s+/gu,' ').trim();
const safeText = (t,max=400) => [...String(t ?? '').trim()].slice(0,max).join('');
// Remove common direct identifiers. This is data minimization, not a claim of anonymous free text.
function external(t, max=400) {
  return safeText(t,max).replace(/[\w.+%-]+@[\w.-]+\.[\p{L}]{2,}/giu,'[email]')
    .replace(/(?<![\p{L}\d])(?:\+?\d[ ().-]*){10,15}(?!\d)/gu,'[number]')
    .replace(/https?:\/\/[^\s]+/giu,'[link]');
}

function subjectCell(db, classId, cellId) {
  const occ = occurrenceByCellId(db, classId, cellId);
  if (!occ || occ.withdrawn || occ.fork || occ.heads.length !== 1) return null;
  const head = occ.heads[0];
  if (!validDate(head.date) || head.status === 'canceled') return null;
  return { classId, cellId, subject: head.subject, group: head.group || '', date: head.date,
    official: officialFor(head,occ.lineageId,witnessStateForDate(db,classId,head.date)) };
}

function evidence(db, meta, entries, ops) {
  const bySeq = new Map(ops.map(o=>[Number(o.seq),o]));
  const source = meta.official;
  const candidates = entries.filter(e=>comparable(e.text)).map(e=>{
    const assertions=e.addSeqs.map(s=>bySeq.get(Number(s))).filter(truth);
    return { key:'c'+e.entryId, text:e.text, source:'community', at:e.firstAt, last:e.lastAt,
      seqs:assertions.map(a=>Number(a.seq)), authors:[...new Set(assertions.map(a=>a.participant_id))] };
  });
  // A public witness can name any source. Only receipts from the server's import actor
  // count as the independent official party; repeated imports still count just once.
  const trusted = h => h?.source==='gosuslugi' && h.witnessSeq != null && Boolean(db.prepare(
    "SELECT 1 FROM journal j JOIN participants p ON p.id=j.participant_id WHERE j.seq=? AND j.class_id=? AND p.id LIKE 'p_official_%' AND p.token_hash LIKE '!system:%'"
  ).get(h.witnessSeq,meta.classId));
  const trustedHistory = source?.state==='text' || source?.state==='uncertain' ? (source.history??[]).filter(trusted) : [];
  const texts = source?.state === 'text' && !source.contested && trusted(source) ? [source.homework?.text]
    : source?.state === 'uncertain' ? (source.texts??[]).filter(t=>trustedHistory.some(h=>h.texts?.includes(t))) : [];
  for (const text of new Set(texts.filter(t=>typeof t==='string' && comparable(t)))) {
    // Use the time this version first appeared, not the timestamp of an unchanged refresh.
    const earlier = trustedHistory.filter(h=>h.homework?.text===text).map(h=>Number(h.observedAt)).filter(n=>n>0);
    const at = Math.min(Number(source.observedAt) || Date.now(), ...earlier);
    candidates.push({ key:'o'+contentHash(text).slice(0,24), text, source:'official', at, last:at, seqs:[], authors:[] });
  }
  candidates.sort((a,b)=>a.at-b.at || a.key.localeCompare(b.key));
  const version=contentHash([meta.subject,meta.group,meta.date,candidates.map(c=>[c.key,c.text,c.seqs]).sort((a,b)=>a[0].localeCompare(b[0]))]);
  const byText=new Map();
  for(const c of candidates){const text=comparable(c.text); const list=byText.get(text)??[];list.push(c);byText.set(text,list);}
  const first=candidates.length ? Math.max(...candidates.map(c=>c.at)) : null;
  const support=cs=>new Set(cs.flatMap(c=>c.source==='official'?['@official']:c.authors)).size;
  return { ...meta, candidates, byText, version, first, support };
}

function current(db, classId, id) {
  const meta=subjectCell(db,classId,id);
  if(!meta)return null;
  const ops=store.cellOps(db,id);
  return evidence(db,meta,store.foldCell(id,ops,null).entries,ops);
}

function ownReports(db,s) {
  return db.prepare('SELECT * FROM hw_review_reports WHERE cell_id=? AND version=?').all(s.cellId,s.version);
}

function reportsFor(db,s) {
  const accept=new Set(s.candidates.flatMap(c=>c.seqs));
  const legacy=db.prepare('SELECT * FROM reports WHERE cell_id=? ORDER BY id DESC LIMIT 100').all(s.cellId)
    .filter(r=>r.scope_subject===s.subject && (r.scope_group||'')===s.group && r.target_kind==='entry'
      && (parseJson(r.target_seqs,[])??[]).some(seq=>accept.has(Number(seq)))
      && mod.statusOf(db,r)==='open');
  return [...ownReports(db,s),...legacy];
}

function caseFor(db,s) {
  return db.prepare('SELECT * FROM hw_review_cases WHERE cell_id=? AND version=?').get(s.cellId,s.version);
}

function summary(db,s, now, details=false) {
  if (!s.candidates.length) return {state:'none',...(details?{events:[]}:null)};
  const stored=caseFor(db,s), reports=reportsFor(db,s);
  const settled=stored && stored.state==='confirmed';
  const pendingAi = enabled.get(db)?.provider && s.candidates.some(c=>c.seqs.some(seq=>
    db.prepare('SELECT verdict FROM hw_review_checks WHERE seq=?').get(seq)?.verdict!=='allow'));
  let state='added';
  if (reports.length && (!settled || Math.max(...reports.map(r=>r.at)) > stored.changed)) state='conflict';
  else if (stored?.state==='conflict') state='conflict';
  else if (settled) state='confirmed';
  else if (s.byText.size > 1 && s.support(s.candidates)>1) state='conflict';
  else if (!pendingAi && (s.support(s.candidates)>=2 || now>=moment(s.first,dateDue(s.date),.6))) state='confirmed';
  const out={state};
  if (stored?.display) out.text=stored.display;
  if (stored?.provisional && state==='conflict') out.provisional=true;
  if (state==='conflict') out.deadline=stored?.deadline ?? moment(Math.min(Math.max(s.first,...reports.map(r=>Number(r.at))),now),dateDue(s.date),.5);
  if (details) {
    out.events=s.candidates.slice(0,LIMIT).map(c=>({kind:'entry',source:c.source,at:c.at,text:c.text}));
    if (reports.length) out.events.push({kind:'reported',at:Math.min(...reports.map(r=>r.at))});
    if (stored?.display) out.events.push({kind:state==='confirmed'?'resolved':'provisional',at:stored.changed,text:stored.display});
    out.events.sort((a,b)=>a.at-b.at);
  }
  return out;
}

export function projectedHomeworkReview(db,{classId,cellId,subject,group,date,entries,official,ops}, now=Date.now()) {
  if (!reviewEnabled(db)) return undefined;
  return summary(db,evidence(db,{classId,cellId,subject,group:group||'',date,official},entries,ops),now);
}

export function reviewDetail(db,p,id,now=Date.now()) {
  const s=current(db,p.class_id,id);
  if(!s || !visibleTo(p,s.subject,s.group)) return missing();
  return {status:200,review:summary(db,s,now,true)};
}

export function reportHomework(db,p,id,input,now=Date.now()) {
  const s=current(db,p.class_id,id);
  if(!s || !visibleTo(p,s.subject,s.group))return missing();
  const reason=String(input?.reason??''), note=normText(input?.note??'');
  if(!reasons.has(reason)||note.length>400)return {status:400,error:'invalid-report'};
  if(!s.candidates.length)return {status:409,error:'no-homework'};
  const old=db.prepare('SELECT id FROM hw_review_reports WHERE cell_id=? AND version=? AND participant_id=?').get(id,s.version,p.id);
  if(old)return {status:200,id:old.id,deduped:true};
  if(db.prepare('SELECT count(*) AS n FROM hw_review_reports WHERE participant_id=? AND at>?').get(p.id,now-DAY).n>=12)return {status:429,error:'rate-limited'};
  const report=newId('hwr_');
  db.exec('BEGIN IMMEDIATE');
  try {
    db.prepare('INSERT INTO hw_review_reports VALUES(?,?,?,?,?,?,?)').run(report,id,s.version,p.id,reason,note,now);
    enqueue(db,id,now); db.exec('COMMIT');
  } catch(e) { db.exec('ROLLBACK'); throw e; }
  return {status:201,id:report};
}

function card(row) {
  const hasOption=row.option_key!=null;
  return { id:row.id, cellId:row.cell_id, subject:row.subject,date:row.date,deadline:row.deadline,
    status:row.action?'answered':'open', canAgree:hasOption,
    title:lang('Check homework','Проверьте задание'),
    body:hasOption ? lang('**Another version was added.**\n\nDo you agree with the proposed assignment below? If not, tell us what was assigned.',
      '**Появился другой вариант.**\n\nСогласны с заданием ниже? Если нет, напишите, что задали.')
      : lang('**Someone asked us to check this homework.**\n\nIf you know what was assigned, add a short explanation.',
        '**Задание попросили проверить.**\n\nЕсли вы знаете, что задали, напишите короткое пояснение.') };
}

function visibleMessage(db,p,row,now) {
  if(!visibleTo(p,row.subject,row.group_key) || row.state!=='conflict' || row.deadline<=now)return null;
  const s=current(db,p.class_id,row.cell_id);
  if(!s || !visibleTo(p,s.subject,s.group) || s.version!==row.version)return null;
  return s;
}

const messagesSql=`SELECT m.*,c.subject,c.group_key,c.date,c.deadline,c.state FROM hw_review_messages m
  JOIN hw_review_cases c ON m.cell_id=c.cell_id AND m.version=c.version WHERE c.class_id=? AND m.recipient=?`;

export function inbox(db,p,now=Date.now()) {
  const rows=db.prepare(messagesSql+" AND c.state='conflict' AND c.deadline>? ORDER BY c.deadline LIMIT 60").all(p.class_id,p.id,now);
  return {items:rows.flatMap(row=>{
    const s=visibleMessage(db,p,row,now); if(!s)return [];
    return [{...card(row), optionText:s.candidates.find(c=>c.key===row.option_key)?.text ?? ''}];
  })};
}

export function respond(db,p,id,input,now=Date.now()) {
  const row=db.prepare(messagesSql+' AND m.id=?').get(p.class_id,p.id,id);
  if(!row)return missing();
  const action=String(input?.action??''), argument=normText(input?.argument??'');
  if(!['agree','disagree'].includes(action) || (action==='agree' && !row.option_key)
    || (action==='disagree' && !argument) || argument.length>400)return {status:400,error:'invalid-response'};
  if(row.action)return row.action===action && (row.argument??'')===argument ? {status:200,ok:true} : {status:409,error:'already-answered'};
  const s=visibleMessage(db,p,row,now);
  if(!s)return {status:409,error:'review-closed'};
  db.exec('BEGIN IMMEDIATE');
  try {
    db.prepare('UPDATE hw_review_messages SET action=?,argument=?,answered=? WHERE id=? AND action IS NULL').run(action,argument,now,id);
    enqueue(db,row.cell_id,now); db.exec('COMMIT');
  } catch(e) { db.exec('ROLLBACK'); throw e; }
  return {status:200,ok:true};
}

function transaction(db, fn) {
  db.exec('BEGIN IMMEDIATE');
  try { const result=fn(); db.exec('COMMIT'); return result; }
  catch(e) { db.exec('ROLLBACK'); throw e; }
}

function undoVandalism(db, s, seq, now) {
  const ops=store.cellOps(db,s.cellId), live=store.computeLive(ops).live;
  if(!live.has(seq))return;
  const bot='p_hw_'+contentHash(s.classId).slice(0,20);
  db.prepare('INSERT OR IGNORE INTO participants(id,class_id,name,token_hash,created_at) VALUES(?,?,?,?,?)')
    .run(bot,s.classId,'Telos review','!homework-review:'+bot,now);
  const hold=db.prepare("INSERT OR IGNORE INTO ops(op_key,cell_id,participant_id,kind,targets,at,mod_reason) VALUES(?,?,?,'hold',?,?,'spam')")
    .run('hw_hold_'+seq,s.cellId,bot,JSON.stringify([seq]),now);
  if(!hold.changes)return;
  const paired=db.prepare('SELECT remove_seq FROM hw_review_revert WHERE add_seq=?').get(seq)?.remove_seq;
  if(!paired || !live.has(paired))return;
  // Reopen only this edit's previous versions, and only if no subsequent add by the author exists.
  const added=ops.find(o=>Number(o.seq)===seq), removed=ops.find(o=>Number(o.seq)===paired);
  if(!added || !removed || ops.some(o=>o.kind==='add'&&o.participant_id===added.participant_id&&o.seq>Math.max(seq,paired)))return;
  db.prepare("INSERT OR IGNORE INTO ops(op_key,cell_id,participant_id,kind,target_seq,at) VALUES(?,?,?,'retract',?,?)")
    .run('hw_restore_'+seq,s.cellId,bot,paired,now);
}

function jobIs(db,j) {
  return db.prepare('SELECT generation FROM hw_review_jobs WHERE cell_id=?').get(j.cell_id)?.generation===j.generation;
}
function finishJob(db,j,next) {
  if(next!=null)db.prepare('UPDATE hw_review_jobs SET due=?,attempts=0 WHERE cell_id=? AND generation=?').run(next,j.cell_id,j.generation);
  else db.prepare('DELETE FROM hw_review_jobs WHERE cell_id=? AND generation=?').run(j.cell_id,j.generation);
}
function ensureMessages(db,s,preferred) {
  const existing=db.prepare('SELECT * FROM hw_review_messages WHERE cell_id=? AND version=?').all(s.cellId,s.version);
  const seen=new Set(existing.map(m=>m.recipient));
  const authors=[...new Set(s.candidates.flatMap(c=>c.authors))];
  const best=s.candidates.find(c=>c.key===preferred)??s.candidates.find(c=>c.source==='official');
  const insert=db.prepare('INSERT OR IGNORE INTO hw_review_messages(id,cell_id,version,recipient,option_key) VALUES(?,?,?,?,?)');
  for(const recipient of authors.slice(0,24)) {
    if(seen.has(recipient))continue;
    const mine=new Set(s.candidates.filter(c=>c.authors.includes(recipient)).map(c=>comparable(c.text)));
    if(best && mine.has(comparable(best.text)))continue;  // no action needed from the supporting side
    const other=best??s.candidates.find(c=>!mine.has(comparable(c.text)));
    insert.run(newId('hwm_'),s.cellId,s.version,recipient,other?.key??null);
  }
}

async function inspect(db, provider, s, job, now) {
  const old=caseFor(db,s), reports=reportsFor(db,s);
  const newestReport=Math.max(0,...reports.map(r=>Number(r.at)));
  const opened=old?.opened ?? now;
  const deadline=old?.deadline ?? moment(opened,dateDue(s.date),.5);
  const replies=db.prepare('SELECT * FROM hw_review_messages WHERE cell_id=? AND version=? AND action IS NOT NULL').all(s.cellId,s.version);
  let pending=false;
  if(provider) for(const c of s.candidates) for(const seq of c.seqs) {
    if(db.prepare('SELECT 1 FROM hw_review_checks WHERE seq=?').get(seq))continue;
    const verdict=await provider.screen({text:external(c.text)});
    if(!['allow','vandalism','uncertain'].includes(verdict))throw Error('invalid-screen');
    if(!jobIs(db,job) || current(db,s.classId,s.cellId)?.version!==s.version)return null;
    transaction(db,()=>{
      db.prepare('INSERT OR IGNORE INTO hw_review_checks VALUES(?,?)').run(seq,verdict);
      if(verdict==='vandalism')undoVandalism(db,s,seq,now);
    });
    if(verdict==='vandalism')return null; // hold and any restoration enqueue a fresh evaluation
    pending ||= verdict==='uncertain';
  }
  if(provider) pending ||= s.candidates.some(c=>c.seqs.some(seq=>db.prepare('SELECT verdict FROM hw_review_checks WHERE seq=?').get(seq)?.verdict==='uncertain'));
  if(old?.state==='confirmed' && newestReport<=old.changed)return {reuse:true};
  const different=s.byText.size>1;
  const authorCount=s.support(s.candidates);
  const trustedLabels=new Set(['wrong','conflicting']);
  const contentReport=reports.some(r=>!trustedLabels.has(r.reason));
  let compatible=!different || authorCount===1;
  let display=null, chosen=null, provisional=false;
  if (different && !compatible && provider && s.byText.size<=6 && !reports.length && !pending) {
    const copy=[...s.byText.values()].map(group=>group[0]);
    compatible=true;
    for(let i=0;i<copy.length && compatible;i++)for(let j=i+1;j<copy.length && compatible;j++) {
      compatible=(await provider.compare({left:external(copy[i].text,650),right:external(copy[j].text,650)}))==='compatible';
    }
    if(compatible){
      // Do not publish a merge of redacted assignments or introduce placeholders into homework.
      const texts=copy.map(c=>c.text);
      const inputs=texts.map(t=>external(t,650));
      if(inputs.some((t,i)=>t!==texts[i]))compatible=false;
      else {
        const merged=await provider.merge({texts:inputs});
        if(typeof merged==='string' && merged.trim() && merged.length<=1200)display=merged.trim();
        else compatible=false;
      }
    }
  }
  if(compatible && !reports.length && !pending) {
    const confirmAt=moment(s.first,dateDue(s.date),.6);
    return {state:authorCount>=2 || now>=confirmAt?'confirmed':'added',display,chosen,provisional,opened,deadline,
      next:now<confirmAt && authorCount<2 ? confirmAt : null};
  }
  if(!different && !reports.length)return {state:'added',display:null,chosen:null,provisional:false,opened,deadline,next:null};
  const explicit=new Map();
  for(const r of replies)if(r.action==='agree' && r.option_key) {
    const pick=s.candidates.find(c=>c.key===r.option_key);
    if(!pick)continue;
    const matching=s.byText.get(comparable(pick.text));
    const voters=explicit.get(comparable(pick.text))??new Set(matching.flatMap(c=>c.source==='official'?['@official']:c.authors));
    voters.add(r.recipient); explicit.set(comparable(pick.text),voters);
  }
  const agreed=[...explicit.entries()].filter(([_,voters])=>voters.size>=2);
  const dissented=replies.some(r=>r.action==='disagree');
  if(agreed.length===1 && !dissented && !contentReport && !pending) {
    const [value,voters]=agreed[0];
    const opponents=s.candidates.filter(c=>comparable(c.text)!==value).flatMap(c=>c.authors);
    // Do not treat someone else's silence as their acceptance.
    if(opponents.every(a=>voters.has(a)) && !s.candidates.some(c=>c.source==='official' && comparable(c.text)!==value)) {
      chosen=s.byText.get(value)[0].key;
      return {state:'confirmed',display:s.byText.get(value)[0].text,chosen,provisional:false,opened,deadline,next:null};
    }
  }
  let recommended;
  // Bounded context from this subject AND subgroup only. No students' identities or private replies from other cases.
  if(provider && !contentReport && !pending && s.candidates.length<=LIMIT && (different || reports.length)) {
    const history=db.prepare("SELECT display FROM hw_review_cases WHERE class_id=? AND subject=? AND group_key=? AND state='confirmed' AND cell_id<>? AND display IS NOT NULL ORDER BY changed DESC LIMIT 3")
      .all(s.classId,s.subject,s.group,s.cellId).map(row=>({action:'resolve',text:external(row.display,400)||null}));
    recommended=await provider.resolve({candidates:s.candidates.map(c=>({key:c.key,text:external(c.text,650),source:c.source})),
      replies:replies.slice(0,LIMIT).flatMap(r=>{
        const candidate=r.option_key??s.candidates.find(c=>c.authors.includes(r.recipient))?.key;
        return candidate ? [{key:candidate,action:r.action,argument:external(r.argument)||null}] : [];
      }),history,deadlinePassed:now>=deadline,reported:reports.length>0});
  }
  const pick=s.candidates.find(c=>c.key===recommended?.key);
  if(pick && ['resolve','provisional'].includes(recommended.action)) {
    const matches=s.byText.get(comparable(pick.text));
    const support=Math.max(s.support(matches),explicit.get(comparable(pick.text))?.size??0);
    const other=s.candidates.filter(c=>comparable(c.text)!==comparable(pick.text));
    const alternativeCounts=[...s.byText.entries()].filter(([k])=>k!==comparable(pick.text)).map(([k,cs])=>Math.max(s.support(cs),explicit.get(k)?.size??0));
    if(recommended.action==='resolve' && now>=deadline && support>=2 && alternativeCounts.every(n=>n<support) && !dissented && !other.some(c=>c.source==='official')) {
      return {state:'confirmed',display:pick.text,chosen:pick.key,provisional:false,opened,deadline,next:null};
    }
    // Keep a tentative choice distinct from confirmed: an import or independent agreement is
    // evidence, the mere plausibility of an explanation is not.
    if(pick.source==='official'||support>=2){display=pick.text;chosen=pick.key;provisional=true;}
  }
  return {state:'conflict',display,chosen,provisional,opened,deadline,next:now<deadline?deadline:null};
}

function saveCase(db,s,result,now) {
  db.prepare(`INSERT INTO hw_review_cases(cell_id,version,class_id,subject,group_key,date,state,display,chosen,provisional,opened,changed,deadline)
    VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?) ON CONFLICT(cell_id,version) DO UPDATE SET
    state=excluded.state,display=excluded.display,chosen=excluded.chosen,provisional=excluded.provisional,changed=excluded.changed`)
    .run(s.cellId,s.version,s.classId,s.subject,s.group,s.date,result.state,result.display,result.chosen,result.provisional?1:0,result.opened,now,result.deadline);
}

function fanOutDates(db,now) {
  for(const row of db.prepare('SELECT * FROM hw_review_dates ORDER BY date DESC LIMIT 12').all())transaction(db,()=>{
    const recent=Date.parse(row.date+'T00:00:00+03:00')>=now-7*DAY;
    if(recent)for(const occ of occurrencesOnDate(db,row.class_id,row.date).active) {
      if(db.prepare("SELECT 1 FROM ops WHERE cell_id=? AND kind='add' LIMIT 1").get(occ.cellId))enqueue(db,occ.cellId,now);
    }
    db.prepare('DELETE FROM hw_review_dates WHERE class_id=? AND date=?').run(row.class_id,row.date);
  });
}

/** Drain a small durable batch. Single serving process owns the worker; restart is replay-safe. */
export async function runHomeworkReview(db,{now=Date.now(),limit=6}={}) {
  const config=enabled.get(db);
  if(!config?.active)return;
  fanOutDates(db,now);
  for(const job of db.prepare('SELECT * FROM hw_review_jobs WHERE due<=? ORDER BY due LIMIT ?').all(now,limit)) {
    try {
      const row=db.prepare('SELECT class_id FROM cells WHERE id=?').get(job.cell_id);
      const s=row&&current(db,row.class_id,job.cell_id);
      if(!s?.candidates.length){finishJob(db,job,null);continue;}
      // Import backfills do not send archived pupil text to the provider.
      if(dateDue(s.date)<now-7*DAY){finishJob(db,job,null);continue;}
      const result=await inspect(db,config.provider,s,job,now);
      if(!result || !jobIs(db,job))continue;
      if(current(db,s.classId,s.cellId)?.version!==s.version){enqueue(db,s.cellId,now);continue;}
      transaction(db,()=>{
        if(!result.reuse){
          saveCase(db,s,result,now);
          if(result.state==='conflict' && result.deadline>now)ensureMessages(db,s,result.chosen);
        }
        finishJob(db,job,result.next??null);
      });
    } catch(e) {
      // Do not log model input/output. A provider outage must not leave the inbox empty:
      // fall back to deterministic review after bounded retries, without certifying unchecked text.
      const attempts=job.attempts+1;
      if(attempts===3 && config.provider && jobIs(db,job)) {
        const row=db.prepare('SELECT class_id FROM cells WHERE id=?').get(job.cell_id);
        const s=row&&current(db,row.class_id,job.cell_id);
        const reports=s&&reportsFor(db,s);
        if(s && (s.byText.size>1||reports.length))transaction(db,()=>{
          const old=caseFor(db,s), opened=old?.opened ?? now,deadline=old?.deadline??moment(opened,dateDue(s.date),.5);
          saveCase(db,s,{state:'conflict',display:null,chosen:null,provisional:false,opened,deadline},now);
          if(deadline>now)ensureMessages(db,s,null);
        });
      }
      db.prepare('UPDATE hw_review_jobs SET due=?,attempts=? WHERE cell_id=? AND generation=?')
        .run(now+Math.min(360*MIN,MIN*2**Math.min(9,attempts)),attempts,job.cell_id,job.generation);
    }
  }
}
