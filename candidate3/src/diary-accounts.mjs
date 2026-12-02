import crypto from 'node:crypto';
import { closeSync, openSync, readFileSync, writeFileSync, mkdirSync, statSync } from 'node:fs';
import path from 'node:path';
import { homedir } from 'node:os';
import { newId, normText, now, token, sha256, dateRange, weekdayOf } from './util.mjs';
import * as store from './store.mjs';
import * as witness from './witness.mjs';
import * as timetable from './timetable.mjs';
import { initTimetableDefaults, slotsWithDefaults } from './timetable-defaults.mjs';
import { ProviderError } from './diary-provider.mjs';

export function initAccounts(db) {
  initTimetableDefaults(db);
  db.exec(`
    CREATE TABLE IF NOT EXISTS diary_schools(id TEXT PRIMARY KEY, name TEXT NOT NULL);
    CREATE TABLE IF NOT EXISTS diary_classes(class_id TEXT PRIMARY KEY REFERENCES classes(id), school_id TEXT NOT NULL REFERENCES diary_schools(id), year TEXT NOT NULL);
    CREATE TABLE IF NOT EXISTS diary_groups(class_id TEXT NOT NULL REFERENCES classes(id), subject TEXT NOT NULL, group_key TEXT NOT NULL, PRIMARY KEY(class_id,subject,group_key));
    CREATE TABLE IF NOT EXISTS diary_connections(participant_id TEXT PRIMARY KEY REFERENCES participants(id), vault TEXT NOT NULL, updated_at INTEGER NOT NULL,
      session_checked_at INTEGER NOT NULL DEFAULT 0, session_retry_at INTEGER NOT NULL DEFAULT 0, session_error TEXT NOT NULL DEFAULT '',
      sync_next_at INTEGER NOT NULL DEFAULT 0, sync_retry_at INTEGER NOT NULL DEFAULT 0, sync_error TEXT NOT NULL DEFAULT '');
    CREATE TABLE IF NOT EXISTS diary_regular_timetables(class_id TEXT NOT NULL REFERENCES classes(id), scope_key TEXT NOT NULL, data TEXT NOT NULL, PRIMARY KEY(class_id,scope_key));
  `);
  // Additive, idempotent migration: connections created before session maintenance gain neutral
  // columns (retry_at 0 means "due", so a restart verifies them once). updated_at stays the grade
  // sync timestamp; the session fields are owned by session maintenance.
  const connectionColumns = new Set(db.prepare('PRAGMA table_info(diary_connections)').all().map(c => c.name));
  if (!connectionColumns.has('session_checked_at')) db.exec("ALTER TABLE diary_connections ADD COLUMN session_checked_at INTEGER NOT NULL DEFAULT 0");
  if (!connectionColumns.has('session_retry_at')) db.exec("ALTER TABLE diary_connections ADD COLUMN session_retry_at INTEGER NOT NULL DEFAULT 0");
  if (!connectionColumns.has('session_error')) db.exec("ALTER TABLE diary_connections ADD COLUMN session_error TEXT NOT NULL DEFAULT ''");
  // Automatic data refresh schedule. updated_at stays the successful DATA sync timestamp; a
  // migrated row has sync_next_at 0, so a restart processes the backlog exactly once.
  if (!connectionColumns.has('sync_next_at')) db.exec("ALTER TABLE diary_connections ADD COLUMN sync_next_at INTEGER NOT NULL DEFAULT 0");
  if (!connectionColumns.has('sync_retry_at')) db.exec("ALTER TABLE diary_connections ADD COLUMN sync_retry_at INTEGER NOT NULL DEFAULT 0");
  if (!connectionColumns.has('sync_error')) db.exec("ALTER TABLE diary_connections ADD COLUMN sync_error TEXT NOT NULL DEFAULT ''");
  db.prepare("INSERT OR IGNORE INTO memberships(participant_id,subject,group_key) SELECT p.id,'*','' FROM participants p JOIN diary_classes d ON d.class_id=p.class_id").run();
}

export function vaultKeyPath(dbFile) {
  return process.env.TD_AUTH_KEY_FILE || path.join(homedir(), '.local', 'share', 'telos-diary', 'keys', sha256(path.resolve(dbFile)).slice(0, 32) + '.key');
}

export function loadVaultKey(dbFile) {
  if (process.env.TD_AUTH_KEY) {
    const key = Buffer.from(process.env.TD_AUTH_KEY, 'base64');
    if (key.length !== 32) throw new Error('TD_AUTH_KEY must be 32 random bytes encoded as base64');
    return key;
  }
  // Keep the key on the user's native filesystem: project/data volumes may ignore Unix modes.
  const file = vaultKeyPath(dbFile);
  mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 });
  try {
    const fd = openSync(file, 'wx', 0o600);
    try { writeFileSync(fd, crypto.randomBytes(32)); } finally { closeSync(fd); }
  } catch (e) { if (e.code !== 'EEXIST') throw e; }
  if (statSync(file).mode & 0o077) throw new Error('Diary authentication key must have permissions 0600');
  const key = readFileSync(file);
  if (key.length !== 32) throw new Error('Invalid diary authentication key');
  return key;
}

export class Vault {
  constructor(key) { this.key = key; }
  seal(participantId, value) {
    const iv = crypto.randomBytes(12), cipher = crypto.createCipheriv('aes-256-gcm', this.key, iv);
    cipher.setAAD(Buffer.from('telos-diary:' + participantId));
    const body = Buffer.concat([cipher.update(JSON.stringify(value)), cipher.final()]);
    return Buffer.concat([iv, cipher.getAuthTag(), body]).toString('base64');
  }
  open(participantId, data) {
    try {
      const bytes = Buffer.from(data, 'base64'), decipher = crypto.createDecipheriv('aes-256-gcm', this.key, bytes.subarray(0, 12));
      decipher.setAAD(Buffer.from('telos-diary:' + participantId)); decipher.setAuthTag(bytes.subarray(12, 28));
      return JSON.parse(Buffer.concat([decipher.update(bytes.subarray(28)), decipher.final()]).toString());
    } catch { throw new ProviderError('connection-unreadable'); }
  }
}

export function catalogue(db) {
  return db.prepare(`SELECT s.id AS schoolId,s.name AS schoolName,c.id AS classId,c.name AS className,d.year
    FROM diary_classes d JOIN classes c ON c.id=d.class_id JOIN diary_schools s ON s.id=d.school_id ORDER BY s.name,c.name`).all()
    .map(c => ({ ...c, groups: db.prepare('SELECT subject,group_key AS "group" FROM diary_groups WHERE class_id=? ORDER BY subject,group_key').all(c.classId) }));
}

export function createGuest(db, { classId, name, groups = [] }) {
  if (!db.prepare('SELECT 1 FROM diary_classes WHERE class_id=?').get(String(classId))) throw new ProviderError('class-not-found');
  if (!Array.isArray(groups) || groups.length > 30) throw new ProviderError('bad-groups');
  const seen = new Set();
  for (const m of groups) {
    if (typeof m?.subject !== 'string' || typeof m.group !== 'string' || seen.has(m.subject) ||
      !db.prepare('SELECT 1 FROM diary_groups WHERE class_id=? AND subject=? AND group_key=?').get(classId, m.subject, m.group)) throw new ProviderError('bad-groups');
    seen.add(m.subject);
  }
  const clean = normText(name ?? '') || 'Ученик';
  if (clean.length > 40) throw new ProviderError('bad-name');
  const raw = token(), id = newId('p_');
  db.exec('BEGIN IMMEDIATE');
  try {
    db.prepare('INSERT INTO participants(id,class_id,name,token_hash,created_at) VALUES(?,?,?,?,?)').run(id, classId, clean, sha256('td3:session:' + raw), now());
    db.prepare("INSERT INTO memberships(participant_id,subject,group_key) VALUES(?,'*','')").run(id);
    for (const m of groups) db.prepare('INSERT INTO memberships(participant_id,subject,group_key) VALUES(?,?,?)').run(id, m.subject, m.group);
    db.exec('COMMIT');
  } catch (e) { db.exec('ROLLBACK'); throw e; }
  return { token: raw, p: store.authenticate(db, raw) };
}

export function registerClass(db, metadata, groups) {
  db.exec('BEGIN IMMEDIATE');
  try {
    db.prepare('INSERT INTO diary_schools(id,name) VALUES(?,?) ON CONFLICT(id) DO UPDATE SET name=excluded.name').run(metadata.schoolId, metadata.schoolName);
    db.prepare('INSERT INTO classes(id,name) VALUES(?,?) ON CONFLICT(id) DO UPDATE SET name=excluded.name').run(metadata.classId, metadata.className);
    db.prepare('INSERT INTO diary_classes(class_id,school_id,year) VALUES(?,?,?) ON CONFLICT(class_id) DO NOTHING').run(metadata.classId, metadata.schoolId, metadata.year);
    for (const g of groups) db.prepare('INSERT OR IGNORE INTO diary_groups(class_id,subject,group_key) VALUES(?,?,?)').run(metadata.classId, g.subject, g.group);
    db.exec('COMMIT');
  } catch (e) { db.exec('ROLLBACK'); throw e; }
}

export function applySnapshot(db, p, data, { trustedImport = false } = {}) {
  if (data.items.length > 300) throw new ProviderError('too-many-lessons');
  const result = witness.importWitness(db, p, { source: 'gosuslugi', witnessId: newId('sync_'), observedAt: now(),
    status: data.status, dates: data.dates, items: data.items }, { trustedImport });
  if (result.status >= 400) throw new ProviderError('import-failed');
  // Initialize absent dates only. Subsequent substitutions remain observations for review;
  // importing must not resurrect lessons that classmates removed or moved.
  const knownDates = new Set(db.prepare('SELECT DISTINCT date FROM lessons WHERE class_id=?').all(p.class_id).map(r => r.date));
  let added = 0;
  for (const item of data.items) {
    if (knownDates.has(item.date)) continue;
    const out = timetable.applyStatement(db, p, { kind: 'adopt', opId: newId('syncadopt_'), witnessSeq: result.witnessSeq, itemKey: item.itemKey, slot: item.slot, allowParallel: true }, { trustedImport });
    if (out.status >= 400) throw new ProviderError('timetable-initialization-failed');
    added++;
  }
  return { added, observed: data.items.length, skipped: data.skipped, status: data.status, from: data.from, to: data.to };
}

export function regularTimetable(db, p) {
  const records = db.prepare('SELECT data FROM diary_regular_timetables WHERE class_id=?').all(p.class_id).map(r => JSON.parse(r.data));
  if (!records.length && !db.prepare('SELECT 1 FROM diary_weekday_defaults WHERE class_id=?').get(p.class_id)) return null;
  const slots = new Map();
  for (const r of records) for (const s of r.slots) if (timetable.visibleTo(p, s.subject, s.group)) slots.set(JSON.stringify([s.weekday, s.startTime, s.subject, s.group]), s);
  return { slots: slotsWithDefaults(db,p,[...slots.values()]),
    sourceFrom: records.map(r => r.sourceFrom).filter(Boolean).sort()[0], sourceTo: records.map(r => r.sourceTo).filter(Boolean).sort().at(-1) };
}

export function applyDiaryHistory(db, p, history, today) {
  // Imported history is authored by a non-login system participant. It must neither consume
  // the pupil's edit quota nor give clients a way to bypass the public rate limits.
  const actorId = 'p_official_' + sha256(p.id).slice(0, 20);
  db.prepare('INSERT OR IGNORE INTO participants(id,class_id,name,token_hash,created_at) VALUES(?,?,?,?,?)').run(actorId, p.class_id, 'Госуслуги', '!system:' + token(), now());
  db.prepare('DELETE FROM memberships WHERE participant_id=?').run(actorId);
  for (const m of p.memberships) db.prepare('INSERT INTO memberships(participant_id,subject,group_key) VALUES(?,?,?)').run(actorId, m.subject, m.group);
  const actor = { id: actorId, class_id: p.class_id, name: 'Госуслуги', memberships: p.memberships, steward: false };
  const summaries = [];
  for (const snapshot of history.snapshots) {
    // Unpublished future weeks must not assert the absence of an inferred regular lesson.
    const pastDates = snapshot.dates.filter(d => d <= today), futureDates = snapshot.dates.filter(d => d > today);
    if (pastDates.length) summaries.push(applySnapshot(db, actor, { ...snapshot, dates: pastDates, items: snapshot.items.filter(x => x.date <= today) }, { trustedImport: true }));
    if (futureDates.length) summaries.push(applySnapshot(db, actor, { ...snapshot, status: 'partial', dates: futureDates, items: snapshot.items.filter(x => x.date > today) }, { trustedImport: true }));
  }
  const regular = history.regular;
  let generated = 0;
  if (regular.slots.length) {
    const scope = sha256(JSON.stringify([...p.memberships].sort((a, b) => a.subject.localeCompare(b.subject))));
    const existing = db.prepare('SELECT date,subject,group_key FROM lessons WHERE class_id=?').all(p.class_id);
    // Even withdrawn/edited occurrences block re-generation for that day and track.
    const existingDates = new Set(existing.filter(x => timetable.visibleTo(p, x.subject, x.group_key)).map(x => x.date));
    const declaredPatterns = timetable.listPatterns(db, p.class_id);
    const horizon = regular.study.map(r => r.to).sort().at(-1);
    const plan = [];
    if (horizon && horizon >= today) for (const d of dateRange(today, horizon, 400)) {
      if (existingDates.has(d) || declaredPatterns.some(r => d >= r.from && d <= r.to) || !regular.study.some(r => d >= r.from && d <= r.to)) continue;
      for (const s of slotsWithDefaults(db,p,regular.slots,{date:d}).filter(s => s.weekday === weekdayOf(d) && timetable.canWriteGroup(p, s.subject, s.group))) plan.push({ ...s, date: d });
    }
    db.exec('BEGIN IMMEDIATE');
    try {
      db.prepare('INSERT INTO diary_regular_timetables(class_id,scope_key,data) VALUES(?,?,?) ON CONFLICT(class_id,scope_key) DO UPDATE SET data=excluded.data').run(p.class_id, scope, JSON.stringify(regular));
      const lesson = db.prepare('INSERT INTO lessons(id,class_id,date,slot,start_time,subject,group_key,lineage_id,origin) VALUES(?,?,?,?,?,?,?,?,?)');
      const cell = db.prepare('INSERT INTO cells(id,class_id,lesson_id) VALUES(?,?,?)');
      for (const s of plan) {
        const id = newId('les_regular_');
        lesson.run(id, p.class_id, s.date, s.slot, s.startTime, s.subject, s.group, id, 'regular');
        cell.run('cel_' + id.slice(4), p.class_id, id);
        timetable.insertJournal(db, actor, { kind: 'claim', lineageId: id, targets: [], opKey: newId('regular_'), payload: {
          date: s.date, slot: s.slot, startTime: s.startTime, subject: s.subject, group: s.group, status: 'scheduled',
          reason: 'Обычное расписание по прошедшим учебным дням', recoveredFrom: [regular.sourceFrom, regular.sourceTo], input: null } });
        generated++;
      }
      db.exec('COMMIT');
    } catch (e) { db.exec('ROLLBACK'); throw e; }
  }
  return { added: summaries.reduce((n, s) => n + s.added, 0), observed: summaries.reduce((n, s) => n + s.observed, 0),
    skipped: summaries.reduce((n, s) => n + s.skipped, 0), regularSlots: regular.slots.length, generated,
    gradeCount: history.grades.marks.length, from: history.grades.from, to: history.grades.to };
}
