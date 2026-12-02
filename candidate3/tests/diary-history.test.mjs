import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, mkdirSync, readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import http from 'node:http';
import { chromium } from 'playwright';
import { collectDiaryHistory, schoolCalendar, normalizeGrades, recoverRegularTimetable } from '../src/diary-history.mjs';
import { federalIntervals, normalizeDiary } from '../src/diary-provider.mjs';
import { gradeAverageDisplay, gradeGroups, gradeSummary, gradesView } from '../src/grades-view.mjs';
import { openDb } from '../src/db.mjs';
import { initAccounts, registerClass, createGuest, applyDiaryHistory, regularTimetable } from '../src/diary-accounts.mjs';
import * as timetable from '../src/timetable.mjs';
import * as day from '../src/day2.mjs';
import { send, sendHtml } from '../src/http.mjs';

const today = '2026-11-03';
const classes = [{ obj_type: 'student_classes', data: [{ academ_year: 2026, class_id: 'class-1', school_id: 'school-1', short_name: 'Тестовая школа', class_num: 8, class_letter: 'А', periods: [
  { period_id: 'semester-1', period_num: '1', period_type_descrioption: 'полугодие', period_is_study: false, period_start_date: '2026-09-01', period_end_date: '2026-12-30', class_start_date: '2026-09-01', class_end_date: '2027-08-31' },
  { period_id: 'teaching-1', period_is_study: true, period_start_date: '2026-09-01', period_end_date: '2026-10-27', class_start_date: '2026-09-01', class_end_date: '2027-08-31' },
  { period_id: 'teaching-2', period_is_study: true, period_start_date: '2026-11-05', period_end_date: '2026-11-15', class_start_date: '2026-09-01', class_end_date: '2027-08-31' },
] }] }];
const recentLessons = ['2026-10-12', '2026-10-19', '2026-10-26'].map((date, i) => ({ obj_id: 'lesson-' + date, lesson_id: 'lesson-' + date, subject_name: i === 2 ? 'Геометрия' : 'Алгебра', start_datetime: date + 'T08:30:00+03:00' }));
const grades = [
  { obj_id: 'grade-old', mark_date: '2025-10-06', subject_name: 'Алгебра', mark_value1: '4', period_id: 'old-semester' },
  { obj_id: 'grade-1', mark_date: '2026-09-07', subject_name: 'Алгебра', mark_value1: '5', weight: '2', period_id: 'semester-1', work_type_description: 'Контрольная работа' },
  { obj_id: 'grade-2', mark_date: '2026-10-19', subject_name: 'Алгебра', mark_value1: '3', mark_value2: '4', period_id: 'semester-1' },
  { obj_id: 'grade-3', mark_date: '2026-10-20', subject_name: 'Физика', mark_value1: 'Н', period_id: 'semester-1' },
  { obj_id: 'grade-future', mark_date: '2026-12-01', subject_name: 'Алгебра', mark_value1: '2' },
];
const oldClasses = { obj_type: 'student_classes', data: [{ ...classes[0].data[0], academ_year: 2025, periods: [{ period_id: 'old-semester', period_num: '1', period_type_descrioption: 'полугодие', period_is_study: false, period_start_date: '2025-09-01', period_end_date: '2025-12-31', class_start_date: '2025-09-01', class_end_date: '2026-08-31' }] }] };

test('all available academic history, long date ranges, weights, double marks, periods and deduplication', async () => {
  assert.ok(federalIntervals('2026-09-01', today).length > 8);
  assert.throws(() => federalIntervals('2025-01-01', today));
  const requested = [];
  const provider = {
    async objects(id, requests) {
      requested.push(...requests);
      return requests.map(r => ({ ...r, data_status: 'snapshot', data: r.obj_type === 'student_classes' ? (r.interval_id === '2025' ? oldClasses.data : []) :
        r.obj_type === 'student_marks' ? grades.filter(m => federalIntervals(m.mark_date, m.mark_date).includes(r.interval_id)) : [] }));
    },
    async snapshots(id, from, to, types) { return types.map(type => ({ obj_type: type, data: type === 'student_classes' ? classes[0].data : type === 'student_lessons' ? recentLessons.filter(l => l.start_datetime.slice(0, 10) >= from && l.start_datetime.slice(0, 10) <= to) : [] })); },
  };
  const result = await collectDiaryHistory(provider, { id: 'student', raw: { student_birth_date: '2010-01-01' } }, today);
  assert.equal(result.grades.marks.length, 4); assert.equal(result.grades.years.length, 2);
  assert.ok(requested.some(r => r.obj_type === 'student_marks' && r.interval_id === federalIntervals('2025-10-06', '2025-10-06')[0]));
  assert.deepEqual(requested.filter(r => r.obj_type === 'student_pmarks').map(r => r.interval_id), ['2025','2026']);
  assert.ok(requested.some(r => r.obj_type === 'student_marks' && r.interval_id === federalIntervals('2026-09-07', '2026-09-07')[0]));
  assert.equal(result.grades.from, '2025-09-01'); assert.equal(result.grades.to, today);
  assert.equal(result.regular.slots[0].subject, 'Алгебра');
  assert.equal(result.grades.periods.length, 2); assert.equal(result.calendar.study.length, 2);
  const current = result.grades.marks.filter(m => m.year === '2026-2027'), summary = gradeSummary(current);
  assert.equal(summary.average, 4); assert.equal(summary.weightedAverage, 4.25); assert.equal(summary.count, 4); assert.equal(summary.numericCount, 3);
  const repeated = normalizeGrades([{ obj_type: 'student_marks', data: [...grades, ...grades] }], result.calendar, today);
  assert.equal(repeated.marks.length, 4);
  const html = gradesView({ grades: result.grades }, Date.now());
  assert.ok(html.includes('class="grades-table"')); assert.ok(!html.includes('grade-summary'));  assert.ok(gradesView({ grades: result.grades }, Date.now(), new URLSearchParams('year=2026-2027')).includes('4,25')); assert.ok(html.includes('Контрольная работа'));
  const old = gradesView({ grades: result.grades }, Date.now(), new URLSearchParams('year=2025-2026'));
  assert.ok(!old.includes('Контрольная работа')); assert.ok(old.includes('value="2025-2026" selected')); 
  const unsafe = gradesView({ grades: { ...result.grades, marks: [{ ...result.grades.marks[0], subject: '<script>alert(1)</script>', comment: '<img src=x onerror=alert(1)>' }] } }, Date.now());
  assert.ok(!unsafe.includes('<script>')); assert.ok(!unsafe.includes('<img src=x'));
});

test('official statistics use the latest period snapshot and preserve its precision in the matching scope', () => {
  const calendar = schoolCalendar([...classes, oldClasses]);
  const mkStat = (interval_id, rows) => ({ obj_type: 'student_statsubject', interval_id, data: [{ period_id: 'semester-1', student: rows }] });
  const history = normalizeGrades([
    { obj_type: 'student_marks', data: grades.map(mark => mark.obj_id !== 'grade-1' ? mark : { ...mark, subject_id: 'algebra-id', subject_name: 'Алг.' }) },
    mkStat('442026', [{ subject_id: 'algebra-id', subject_name: 'Алгебра', fivepoint_total: '3,9' }, { subject_name: 'Old subject', fivepoint_total: 4 }]),
    mkStat('452026', [{ subject_id: 'algebra-id', subject_name: 'Алгебра', fivepoint_total: '4,4' }, { subject_name: 'Математика', fivepoint_total: '4,31' },
      { subject_name: 'Not an average', fivepoint_total: 6 }]),
  ], calendar, today);
  const semester = calendar.periods.find(p => p.year === '2026-2027');
  const selected = history.marks.filter(m => m.year === semester.year);
  assert.deepEqual(history.stats.map(s => [s.subject, s.average]), [['Алгебра', 4.4], ['Математика', 4.31]]);
  for (const period of [semester, null]) {
    const matching = gradeGroups(selected, calendar.periods, period, history.stats);
    assert.equal(matching.get('Алгебра').official, 4.4);
    assert.equal(matching.get('Алгебра').marks.length, 2);
    assert.equal(matching.get('Математика').official, 4.31);
    assert.equal(matching.get('Математика').marks.length, 0);
    assert.ok(!matching.has('Алг.'));
    assert.equal(matching.get('Физика').official, null);
  }
  assert.equal(gradeGroups(history.marks, calendar.periods, null, history.stats).get('Алгебра').official, null);
  const html = gradesView({ grades: history }, Date.now(), new URLSearchParams({period: semester.id}));
  assert.ok(html.includes('class="grade-average">4,4</td>'));
  assert.ok(html.includes('class="grade-average">4,31</td>'));
  assert.ok(html.indexOf('<th scope="row">Математика') > html.indexOf('<th scope="row">Физика'), 'summary-only subject sorts below subjects with marks');
  assert.doesNotMatch(html, /Old subject|Not an average/);
});

test('use the official term forecast, not an awarded grade, and keep the term scope', () => {
  const calendar = schoolCalendar([...classes, oldClasses]);
  const forecast = (subject, fields) => ({ period_id: 'semester-1', subject_name: subject, mark_scale_code: '5-points', ...fields });
  const pmarks = (interval_id, periods) => ({obj_type:'student_pmarks', interval_id, data:[{periods}]});
  const history = normalizeGrades([
    {obj_type:'student_marks', data:grades.map(m => m.subject_name !== 'Алгебра' ? m : {...m,subject_id:'algebra'})},
    {obj_type:'student_statsubject', interval_id:'452026', data:[{period_id:'semester-1',student:[
      {subject_id:'algebra',subject_name:'Алгебра',fivepoint_total:'4,4'},
      {subject_name:'Физика',fivepoint_total:'3,9'},
      {subject_name:'Математика',fivepoint_total:'4,3'},
    ]}]},
    pmarks('2025',[forecast('Wrong year',{recent_plan:'4.90'})]),
    pmarks('2026',[
      forecast('Алг.',{subject_id:'algebra',recent_plan:'4.36',fivepoint_recent_plan:4.36,fact:'null'}),
      forecast('Физика',{recent_plan:'4.23',fact:'4'}),
      forecast('Математика',{recent_plan:'4.19',fivepoint_recent_plan:4.19}),
      forecast('Геометрия',{recent_plan:'4.50',fivepoint_recent_plan:4.5}),
      forecast('Multi-scale',{recent_plan:'40',fivepoint_recent_plan:4.21,mark_scale_code:'100-points'}),
      forecast('Missing five-point conversion',{recent_plan:'4.95',mark_scale_code:'100-points'}),
      forecast('Other class',{period_id:'not-in-calendar',recent_plan:'5'}),
    ]),
  ],calendar,today);
  const period = calendar.periods.find(p=>p.year==='2026-2027');
  const selected = history.marks.filter(m=>m.year===period.year);
  const groups = gradeGroups(selected,calendar.periods,period,history.stats);
  const avg = subject => { const {marks,official,precision,source}=groups.get(subject); return gradeAverageDisplay(marks,official,precision,source); };
  assert.deepEqual(avg('Алгебра'), {text:'4,36',estimated:false});
  assert.equal(groups.get('Алгебра').marks.length,2);
  assert.deepEqual(avg('Физика'), {text:'3,9',estimated:false});
  assert.deepEqual(avg('Математика'), {text:'4,19',estimated:false});
  assert.equal(groups.get('Математика').marks.length,0);
  assert.deepEqual(avg('Геометрия'), {text:'4,50',estimated:false});
  assert.deepEqual(avg('Multi-scale'), {text:'4,21',estimated:false});
  assert.ok(!groups.has('Other class')&&!groups.has('Missing five-point conversion')&&!groups.has('Wrong year'));
  assert.equal(gradeGroups(history.marks,calendar.periods,null,history.stats).get('Алгебра').official,null);
  const html=gradesView({grades:history},Date.now(),new URLSearchParams({period:period.id}));
  assert.ok(html.includes('Прогноз итоговой оценки из официального дневника">4,36</td>'));
  assert.ok(html.indexOf('<th scope="row">Математика')>html.indexOf('<th scope="row">Физика'));
});

test('show useful hundredths only when explicit weights reproduce the official tenth', () => {
  const marks = [{ value: '4', weight: 7 }, { value: '5', weight: 13 }];
  assert.deepEqual(gradeAverageDisplay(marks, 4.7, 1), { text: '4,65', estimated: true });
  assert.deepEqual(gradeAverageDisplay(marks, 4.6, 1), { text: '4,6', estimated: false });
  assert.deepEqual(gradeAverageDisplay(marks, 4.71, 2), { text: '4,71', estimated: false });
  assert.deepEqual(gradeAverageDisplay(marks, 4.7, 1, 'forecast'), { text: '4,7', estimated: false });
  const unknown = [{ value: '4', weight: 1, weightSupplied: false }, { value: '5', weight: 3 }];
  assert.deepEqual(gradeAverageDisplay(unknown, 4.8, 1), { text: '4,8', estimated: false });
  assert.deepEqual(gradeAverageDisplay(unknown, null, null), { text: '4,75', estimated: true });
  unknown[0].weightSupplied = true;
  assert.deepEqual(gradeAverageDisplay(unknown, 4.8, 1), { text: '4,75', estimated: true });
  assert.deepEqual(gradeAverageDisplay([], 4.3, 1), { text: '4,3', estimated: false });
});

test('regular timetable survives holidays, avoids substitution noise, and preserves edits and withdrawals', () => {
  const spaced = normalizeDiary([{ obj_type: 'student_lessons', data: [{ ...recentLessons[0], start_datetime: '2026-10-12 08:30:00' }] }], '2026-10-12', '2026-10-18');
  assert.equal(spaced.items[0].startTime, '08:30'); assert.equal(spaced.skipped, 0);
  const calendar = schoolCalendar(classes), past = normalizeDiary([{ obj_type: 'student_lessons', data: recentLessons }], '2026-10-12', '2026-10-26');
  const regular = recoverRegularTimetable(past.items, calendar, today);
  assert.equal(regular.slots[0].subject, 'Алгебра'); assert.equal(regular.slots[0].homework, undefined);
  const db = openDb(path.join(mkdtempSync(path.join(tmpdir(), 'td-history-')), 'diary.db')); initAccounts(db);
  try {
    registerClass(db, { classId: 'history-class', className: '8А', schoolId: 'test-school', schoolName: 'Тестовая школа', year: '2026-2027' }, []);
    const { p } = createGuest(db, { classId: 'history-class' });
    const history = { snapshots: [past], regular, grades: { marks: [], from: '2026-09-01', to: today } };
    const first = applyDiaryHistory(db, p, history, today); assert.equal(first.generated, 1);
    assert.equal(day.dayView(db, p, today, { today }).lessons.length, 0);
    assert.equal(regularTimetable(db, p).slots.length, 1);
    const future = day.dayView(db, p, '2026-11-09', { today }).lessons[0]; assert.equal(future.subject, 'Алгебра');
    assert.equal(future.cell.entries.length, 0); // Last month's homework must not repeat.
    let out = timetable.applyStatement(db, p, { kind: 'amend', opId: 'test_future_amend', lineageId: future.lessonId, subject: 'Физика' }); assert.equal(out.status, 201);
    const before = db.prepare('SELECT COUNT(*) n FROM lessons WHERE class_id=?').get(p.class_id).n;
    applyDiaryHistory(db, p, history, today);
    assert.equal(day.dayView(db, p, '2026-11-09', { today }).lessons[0].subject, 'Физика');
    assert.equal(db.prepare('SELECT COUNT(*) n FROM lessons WHERE class_id=?').get(p.class_id).n, before);
    const claims = db.prepare("SELECT seq FROM journal WHERE lineage_id=? AND kind IN ('claim','amend')").all(future.lessonId).map(r => r.seq);
    out = timetable.applyStatement(db, p, { kind: 'retract', opId: 'test_future_withdraw', targets: claims }); assert.equal(out.status, 201);
    applyDiaryHistory(db, p, history, today);
    assert.equal(day.dayView(db, p, '2026-11-09', { today }).lessons.length, 0);
  } finally { db.close(); }
});

test('a large automatic import does not consume the student quota or bypass public limits', () => {
  const db = openDb(path.join(mkdtempSync(path.join(tmpdir(), 'td-import-quota-')), 'diary.db')); initAccounts(db);
  try {
    registerClass(db, { classId: 'quota-class', className: '8А', schoolId: 'quota-school', schoolName: 'Тестовая школа', year: '2026-2027' }, []);
    const { p } = createGuest(db, { classId: 'quota-class' });
    const slots = [];
    for (let weekday = 1; weekday <= 5; weekday++) for (let slot = 1; slot <= 6; slot++) slots.push({ weekday, slot, startTime: String(7 + slot).padStart(2, '0') + ':30', subject: 'Алгебра', group: '' });
    const result = applyDiaryHistory(db, p, { snapshots: [], regular: { slots, sourceFrom: '2026-10-12', sourceTo: '2026-10-26', study: [{ from: '2026-11-05', to: '2026-12-31' }] }, grades: { marks: [], from: '2026-09-01', to: today } }, today);
    assert.ok(result.generated > 200);
    assert.equal(db.prepare('SELECT COUNT(*) n FROM journal WHERE participant_id=?').get(p.id).n, 0);
    const claim = { kind: 'claim', opId: 'manual_after_import', date: '2027-01-11', slot: 1, startTime: '08:30', subject: 'Физика' };
    assert.equal(timetable.applyStatement(db, p, claim).status, 201);
    const actor = db.prepare("SELECT * FROM participants WHERE class_id=? AND name='Госуслуги'").get(p.class_id);
    assert.ok(actor.token_hash.startsWith('!system:'));
    // A client-supplied property is not the trusted server-side fourth argument.
    assert.equal(timetable.applyStatement(db, { ...actor, memberships: p.memberships }, { ...claim, opId: 'forged_import_bypass', trustedImport: true }).status, 429);
  } finally { db.close(); }
});

test('grades UI renders all marks and filters at phone and desktop widths', { timeout: 30000 }, async () => {
  const calendar = schoolCalendar([...classes, oldClasses]), history = normalizeGrades([{ obj_type: 'student_marks', data: grades }], calendar, today);
  const server = http.createServer((req, res) => {
    const u = new URL(req.url, 'http://' + req.headers.host);
    if (u.pathname === '/static/fonts/Onest.ttf') return send(res,200,readFileSync(new URL('../public/fonts/Onest.ttf',import.meta.url)),{'content-type':'font/ttf'});
    if (u.pathname === '/static/app.css' || u.pathname === '/static/auth.css') return send(res, 200, readFileSync(new URL('../public/' + u.pathname.split('/').at(-1), import.meta.url)), { 'content-type': 'text/css' });
    sendHtml(res, 200, `<!doctype html><html lang="ru"><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><link rel="stylesheet" href="/static/app.css"><link rel="stylesheet" href="/static/auth.css"><main class="onboarding grades-page">${gradesView({ grades: history }, Date.now(), u.searchParams)}</main></html>`);
  });
  await new Promise(r => server.listen(0, '127.0.0.1', r)); const base = 'http://127.0.0.1:' + server.address().port;
  const browser = await chromium.launch({ chromiumSandbox: true }), page = await browser.newPage();
  const evidence = new URL('../var/evidence/', import.meta.url); mkdirSync(evidence, { recursive: true });
  try {
    for (const width of [390, 1280]) {
      await page.setViewportSize({ width, height: 900 }); await page.goto(base + '/grades');
      assert.equal(await page.locator('.grade-chip').count(), 5);
      assert.ok(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth + 1));
      const sizes = await page.locator('.grade-chip').evaluateAll(nodes => nodes.map(n => {const r=n.getBoundingClientRect(); return [r.width,r.height];}));
      assert.ok(sizes.every(([w,h]) => w === h), 'grade tiles stay square: '+JSON.stringify(sizes));
      assert.equal(await page.locator('.grades-table tbody tr').count(), 2);
      assert.equal(await page.locator('.grade-average').count(), 2);
      assert.equal(await page.locator('.grade-summary,.subject-average').count(), 0);
      await page.getByRole('button', {name:/Алгебра: 5/}).click();
      assert.ok(await page.getByRole('dialog', {name:'Подробности оценки'}).isVisible());
      assert.ok(await page.getByText('Контрольная работа', {exact:true}).isVisible());
      await page.keyboard.press('Escape');
      assert.equal(await page.locator('.grade-detail:popover-open').count(), 0);
      await page.screenshot({ path: new URL('grades-history-' + width + '.png', evidence).pathname, fullPage: true });
    }
    await page.getByLabel('Учебный год').selectOption('2026-2027');
    await page.getByRole('button', { name: 'Показать', exact: true }).click();
    await page.waitForURL(/year=2026-2027/);
    assert.equal(await page.locator('.grade-average').first().textContent(), '4,25');
    assert.equal(await page.locator('.grade-chip sup').textContent(), '×2');
    await page.getByLabel('Период').selectOption(history.periods.find(p=>p.year==='2026-2027').id);
    await page.getByRole('button', {name:'Показать',exact:true}).click();
    await page.waitForURL(/period=.+/);
    assert.equal(await page.locator('.grade-chip').count(), 4);
    await page.getByLabel('Учебный год').selectOption('2025-2026'); await page.getByRole('button', { name: 'Показать', exact: true }).click();
    await page.waitForURL(/year=2025-2026/); assert.equal(await page.locator('.grade-chip').count(), 1);
    assert.equal(await page.locator('.grades-table tbody th').textContent(), 'Алгебра');
  } finally { await browser.close(); await new Promise(r => server.close(r)); }
});
