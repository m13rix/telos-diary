import { addDays, dateRange, normText, sha256, schoolYearOf, validDate, weekdayOf } from './util.mjs';
import { classMetadata, federalIntervals, normalizeDiary, pick, syncRange, ProviderError } from './diary-provider.mjs';
import { lessonEndTimes } from './diary-refresh.mjs';

const objects = (entries, type) => entries.filter(e => e.obj_type === type).flatMap(e => e.data || []).filter(x => x && x.obj_action !== 'delete');
const request = (student_id, obj_type, interval_id) => ({ student_id, obj_type, interval_id, hash: null });
const shortId = value => sha256(String(value)).slice(0, 24);
const intervalOrder = value => /^[0-9]{6}$/.test(value || '') ? Number(value.slice(2) + value.slice(0, 2)) : 0;
const statIntervals = (periods, today) => [...new Set([
  ...federalIntervals(addDays(today, -7), today).reverse(),
  ...periods.filter(p => p.from <= today).flatMap(p => federalIntervals(p.to < today ? p.to : today, p.to < today ? p.to : today)),
])];

export function schoolCalendar(entries) {
  const years = new Map(), periods = new Map(), study = new Map();
  for (const c of objects(entries, 'student_classes')) {
    for (const p of c.periods || []) {
      const from = pick(p, 'period_start_date').slice(0, 10), to = pick(p, 'period_end_date').slice(0, 10);
      if (!validDate(from) || !validDate(to) || from > to) continue;
      const yearFrom = pick(p, 'class_start_date').slice(0, 10) || String(c.academ_year) + '-09-01';
      const yearTo = pick(p, 'class_end_date').slice(0, 10) || (Number(c.academ_year) + 1) + '-08-31';
      const year = validDate(yearFrom) ? schoolYearOf(yearFrom) : schoolYearOf(from);
      if (validDate(yearFrom) && validDate(yearTo)) years.set(year, { id: year, name: year.replace('-', '/'), from: yearFrom, to: yearTo });
      const value = { id: shortId(p.period_id || JSON.stringify([year, from, to])), year, from, to,
        name: [pick(p, 'period_num'), pick(p, 'period_type_descrioption', 'period_type_description', 'period_type_code')].filter(Boolean).join(' ') || 'Учебный период' };
      if (p.period_is_study === true) study.set(from + ':' + to, { from, to, year });
      else if (p.period_is_study === false) periods.set(value.id, value);
    }
    // Some providers return a class without a period calendar. Its academic year is still usable
    // for private grade requests, but is not evidence of teaching days for schedule generation.
    const academic = Number(c.academ_year);
    if (Number.isInteger(academic) && academic >= 1990 && academic <= 2100) {
      const id = academic + '-' + (academic + 1);
      if (!years.has(id)) years.set(id, { id, name: academic + '/' + (academic + 1), from: academic + '-09-01', to: (academic + 1) + '-08-31' });
    }
  }
  return { years: [...years.values()].sort((a, b) => a.from.localeCompare(b.from)),
    periods: [...periods.values()].sort((a, b) => a.from.localeCompare(b.from)), study: [...study.values()].sort((a, b) => a.from.localeCompare(b.from)) };
}

export function normalizeGrades(entries, calendar, today) {
  const seen = new Map();
  for (const m of objects(entries, 'student_marks')) {
    const id = shortId(pick(m, 'marks_id', 'obj_id', 'id') || JSON.stringify(m));
    const updated = pick(m, 'send_datetime', 'create_datetime');
    if (seen.has(id) && seen.get(id).updated > updated) continue;
    const date = pick(m, 'mark_date', 'date', 'lesson_date').slice(0, 10);
    if (!validDate(date) || date > today) continue;
    const value = pick(m, 'mark_value1', 'mark', 'value', 'grade', 'score');
    if (!value) continue;
    const weightValue = Number(pick(m, 'weight').replace(',', '.'));
    const weightSupplied = Number.isFinite(weightValue) && weightValue > 0;
    const year = calendar.years.find(y => date >= y.from && date <= y.to)?.id || schoolYearOf(date);
    seen.set(id, { id, date, updated, year, period: m.period_id ? shortId(m.period_id) : null,
      subject: normText(pick(m, 'subject_name', 'subject')) || 'Предмет не указан', value,
      ...(m.subject_id ? { subjectId: shortId(m.subject_id) } : {}),
      secondValue: pick(m, 'mark_value2'), weight: weightSupplied ? weightValue : 1, weightSupplied,
      scale: pick(m, 'scale_description', 'scale_code') || '5',
      work: normText(pick(m, 'work_name', 'work_type_description', 'control_form_name')).slice(0, 300),
      comment: normText(pick(m, 'comment')).slice(0, 400) });
  }
  const marks = [...seen.values()].sort((a, b) => a.date.localeCompare(b.date) || a.id.localeCompare(b.id));
  // These are cumulative snapshots of a period. As in the official statistics view,
  // pick the newest snapshot for that period instead of mixing rows across weeks.
  const stats = [], statsPeriods = new Set();
  const snapshots = entries.filter(e => e.obj_type === 'student_statsubject')
    .sort((a, b) => intervalOrder(b.interval_id) - intervalOrder(a.interval_id));
  for (const entry of snapshots) {
    const fresh = new Map();
    for (const s of objects([entry], 'student_statsubject')) {
      if (!s.period_id) continue;
      const period = shortId(s.period_id);
      if (statsPeriods.has(period)) continue;
      const subjects = fresh.get(period) || new Map();
      fresh.set(period, subjects);
      for (const row of Array.isArray(s.student) ? s.student : [s]) {
        const subject = normText(pick(row, 'subject_name', 'subject'));
        const rawAverage = pick(row, 'fivepoint_total', 'average').trim().replace(',', '.');
        const average = Number(rawAverage);
        if (!subject || !Number.isFinite(average) || average <= 0 || average > 5) continue;
        const precision = /^[0-9]+[.][0-9]{2,}$/.test(rawAverage) ? 2 : 1;
        subjects.set(subject, { period, subject, average, precision, ...(row.subject_id ? { subjectId: shortId(row.subject_id) } : {}) });
      }
    }
    for (const [period, subjects] of fresh) {
      statsPeriods.add(period);
      stats.push(...subjects.values());
    }
  }
  // The official final-marks screen exposes precise in-progress forecasts on a separate feed.
  // Its 'fact' is an awarded term grade, not an average. Never use it to replace a statistic.
  const knownPeriods = new Map(calendar.periods.map(p => [p.id, p]));
  const indexes = new Map();
  const statKey = (period, kind, value) => JSON.stringify([period, kind, value]);
  for (const [i, s] of stats.entries()) {
    indexes.set(statKey(s.period, 'name', s.subject), i);
    if (s.subjectId) indexes.set(statKey(s.period, 'id', s.subjectId), i);
  }
  for (const entry of entries.filter(e => e.obj_type === 'student_pmarks')) {
    for (const enclosing of objects([entry], 'student_pmarks')) {
      for (const row of Array.isArray(enclosing.periods) ? enclosing.periods : []) {
        if (!row?.period_id || row.obj_action === 'delete') continue;
        const period = shortId(row.period_id), term = knownPeriods.get(period);
        if (!term || term.from > today || (entry.interval_id && term.year.slice(0, 4) !== entry.interval_id)) continue;
        if (['fact', 'fivepoint_fact'].some(key => {
          const fact = pick(row, key).trim();
          return fact && fact !== 'null';
        })) continue;
        const subject = normText(pick(row, 'subject_name'));
        const source = pick(row, 'recent_plan').trim().replace(',', '.');
        const fivePoint = pick(row, 'fivepoint_recent_plan').trim().replace(',', '.');
        const value = /^[0-9]+(?:[.][0-9]+)?$/;
        const raw = value.test(source) && (!fivePoint || Number(source) === Number(fivePoint)) &&
          (fivePoint || pick(row, 'mark_scale_code') === '5-points') ? source : fivePoint;
        const average = Number(raw);
        if (!subject || !value.test(raw) || average <= 0 || average > 5) continue;
        const subjectId = row.subject_id ? shortId(row.subject_id) : null;
        const key = statKey(period, 'name', subject);
        const sid = subjectId && statKey(period, 'id', subjectId);
        const byName = indexes.get(key);
        // Do not match by name if both sources supplied different subject IDs.
        const compatibleName = byName != null && (!subjectId || !stats[byName].subjectId || subjectId === stats[byName].subjectId);
        const index = (sid ? indexes.get(sid) : undefined) ?? (compatibleName ? byName : undefined);
        const rowStat = { ...stats[index], period, subject: stats[index]?.subject || subject, average,
          precision: /^[0-9]+[.][0-9]{2,}$/.test(raw) ? 2 : 1, source: 'forecast', ...(subjectId ? { subjectId } : {}) };
        const target = index ?? stats.length;
        stats[target] = rowStat;
        indexes.set(key, target);
        if (sid) indexes.set(sid, target);
      }
    }
  }
  const dates = calendar.years.map(y => y.from).filter(d => d <= today);
  return { version: 2, marks, stats, years: calendar.years, periods: calendar.periods,
    from: dates.sort()[0] || marks[0]?.date || today, to: today, complete: true };
}

export function recoverRegularTimetable(items, calendar, today) {
  const byDay = new Map();
  for (const item of items) {
    if (item.date >= today || item.status === 'canceled') continue;
    const list = byDay.get(item.date) || []; list.push(item); byDay.set(item.date, list);
  }
  const slots = [], samples = [];
  for (let weekday = 1; weekday <= 7; weekday++) {
    const dates = [...byDay.keys()].filter(d => weekdayOf(d) === weekday).sort().reverse().slice(0, 3);
    if (!dates.length) continue;
    const candidates = dates.map(date => ({ date, slots: byDay.get(date).map(x => ({ weekday, startTime: x.startTime, subject: x.subject, group: x.group, slot: x.slot }))
      .sort((a, b) => a.startTime.localeCompare(b.startTime) || a.subject.localeCompare(b.subject)) }));
    // Prefer the repeated recent full-day layout. A one-off substitution does not win over
    // the same weekday's two matching teaching weeks; ties prefer the more recent observation.
    const signatures = candidates.map(c => JSON.stringify(c.slots));
    let best = 0;
    for (let i = 1; i < candidates.length; i++) if (signatures.filter(s => s === signatures[i]).length > signatures.filter(s => s === signatures[best]).length) best = i;
    slots.push(...candidates[best].slots); samples.push(...dates);
  }
  return { slots, sourceFrom: samples.sort()[0] || null, sourceTo: samples.sort().at(-1) || null,
    study: calendar.study.filter(p => p.year === schoolYearOf(today)), recoveredAt: today,
    note: 'Восстановлено по прошедшим учебным дням; изменения класса имеют приоритет.' };
}

async function collectForecasts(provider, pupilId, years) {
  const requests = [...new Set(years.map(y => y.id.slice(0, 4)))].map(year => request(pupilId, 'student_pmarks', year));
  if (!requests.length) return [];
  try { return await provider.objects(pupilId, requests, { allowUnavailable: true }); }
  catch (e) {
    if (e.code === 'not-signed-in') throw e;
    return []; // Some regions only provide the lower-precision statistics or grade feed.
  }
}

export async function collectDiaryHistory(provider, pupil, today) {
  const range = syncRange(today);
  const currentEntries = await provider.snapshots(pupil.id, range.from, range.to, ['student_classes', 'student_lessons', 'student_homeworks_materials']);
  const metadata = classMetadata(pupil, currentEntries, today);
  const currentYear = Number(today.slice(0, 4));
  const birthYear = Number(pick(pupil.raw, 'student_birth_date', 'birth_date').slice(0, 4));
  const firstYear = Number.isInteger(birthYear) && birthYear > currentYear - 30 && birthYear < currentYear ? birthYear + 5 : currentYear - 18;
  const pastYears = [];
  for (let y = currentYear - 1; y >= firstYear; y--) pastYears.push(request(pupil.id, 'student_classes', String(y)));
  // Missing older-year objects mean that history is unavailable, never that every mark was zero.
  const archivedClasses = pastYears.length ? await provider.objects(pupil.id, pastYears, { allowUnavailable: true }) : [];
  const calendar = schoolCalendar([...currentEntries, ...archivedClasses]);
  if (!calendar.years.length) calendar.years.push({ id: schoolYearOf(today), name: schoolYearOf(today).replace('-', '/'), from: schoolYearOf(today).slice(0, 4) + '-09-01', to: (Number(schoolYearOf(today).slice(0, 4)) + 1) + '-08-31' });
  const gradeRequests = new Map();
  for (const y of calendar.years) {
    if (y.from > today) continue;
    for (const interval of federalIntervals(y.from, y.to > today ? today : y.to)) gradeRequests.set(interval, request(pupil.id, 'student_marks', interval));
  }
  const gradeEntries = await provider.objects(pupil.id, [...gradeRequests.values()]);
  let statsEntries = [];
  const statsIntervals = statIntervals(calendar.periods, today);
  try { statsEntries = await provider.objects(pupil.id, statsIntervals.map(i => request(pupil.id, 'student_statsubject', i)), { allowUnavailable: true }); }
  catch (e) { if (e.code === 'not-signed-in') throw e; /* Calculated averages still use every retrieved mark. */ }
  const forecasts = await collectForecasts(provider, pupil.id, calendar.years.filter(y => y.from <= today));
  const grades = normalizeGrades([...gradeEntries, ...statsEntries, ...forecasts], calendar, today);
  const past = [];
  // Search past holidays/short weeks until we have three teaching observations of each weekday,
  // or six weeks of available history. These requests never carry grades into shared data.
  for (let back = 1; back <= 6; back++) {
    const from = addDays(range.from, -7 * back), to = addDays(from, 6);
    if (to < schoolYearOf(today).slice(0, 4) + '-09-01') break;
    const entries = await provider.snapshots(pupil.id, from, to, ['student_lessons', 'student_homeworks_materials']);
    const normalized = normalizeDiary(entries, from, to);
    if (normalized.skipped && !normalized.items.length) throw new ProviderError('lesson-format-unrecognized');
    past.push(normalized);
    const all = past.flatMap(p => p.items), days = [...new Set(all.map(x => x.date))];
    const observedWeekdays = [...new Set(days.map(weekdayOf))];
    if (back >= 3 && observedWeekdays.length >= 5 && observedWeekdays.every(w => days.filter(d => weekdayOf(d) === w).length >= 3)) break;
  }
  const current = normalizeDiary(currentEntries, range.from, range.to);
  const regular = recoverRegularTimetable(past.flatMap(p => p.items), calendar, today);
  return { metadata, grades, regular, snapshots: [...past.reverse(), current], current, calendar,
    lessonEnds: lessonEndTimes(currentEntries, range.from, range.to) };
}

/**
 * Frequent imports refresh the current academic year, not every archived year and six weeks of
 * timetable discovery on every lesson bell. Archived grades and the recovered weekly reference
 * remain intact; a manual full sync can still re-read older academic years.
 */
export async function collectDiaryUpdate(provider, pupil, today, saved) {
  if (saved?.grades?.version !== 2 || !saved.grades.years?.length) return collectDiaryHistory(provider, pupil, today);
  const range = syncRange(today);
  const currentEntries = await provider.snapshots(pupil.id, range.from, range.to,
    ['student_classes', 'student_lessons', 'student_homeworks_materials']);
  const metadata = classMetadata(pupil, currentEntries, today);
  const freshCalendar = schoolCalendar(currentEntries);
  const mergeById = (old, fresh) => [...new Map([...old, ...fresh].map(x => [x.id, x])).values()].sort((a, b) => a.from.localeCompare(b.from));
  const calendar = {
    years: mergeById(saved.grades.years || [], freshCalendar.years),
    periods: mergeById(saved.grades.periods || [], freshCalendar.periods),
    study: freshCalendar.study,
  };
  const id = schoolYearOf(today);
  let year = calendar.years.find(y => y.id === id);
  if (!year) {
    year = { id, name: id.replace('-', '/'), from: id.slice(0, 4) + '-09-01', to: id.slice(-4) + '-08-31' };
    calendar.years.push(year);
  }
  const from = year.from, to = today < year.to ? today : year.to;
  const requests = federalIntervals(from, to).map(interval => request(pupil.id, 'student_marks', interval));
  const gradeEntries = await provider.objects(pupil.id, requests);
  let statsEntries = [];
  const statsIntervals = statIntervals(calendar.periods.filter(p => p.year === id), today);
  try { statsEntries = await provider.objects(pupil.id, statsIntervals.map(i => request(pupil.id, 'student_statsubject', i)), { allowUnavailable: true }); }
  catch (e) {
    // Optional statistics may be unavailable; an authentication failure is not optional.
    if (e.code === 'not-signed-in') throw e;
  }
  const forecasts = await collectForecasts(provider, pupil.id, [year]);
  const refreshed = normalizeGrades([...gradeEntries, ...statsEntries, ...forecasts], calendar, today);
  const archived = (saved.grades.marks || []).filter(m => m.date < from || m.date > to);
  const marks = [...new Map([...archived, ...refreshed.marks.filter(m => m.date >= from && m.date <= to)]
    .map(m => [m.id, m])).values()].sort((a, b) => a.date.localeCompare(b.date) || a.id.localeCompare(b.id));
  const oldPeriods = new Set(calendar.periods.filter(p => p.year !== id).map(p => p.id));
  const grades = { ...refreshed, marks,
    stats: [...(saved.grades.stats || []).filter(s => oldPeriods.has(s.period)), ...refreshed.stats.filter(s => !oldPeriods.has(s.period))],
    complete: saved.grades.complete !== false && refreshed.complete,
  };
  const current = normalizeDiary(currentEntries, range.from, range.to);
  if (current.skipped && !current.items.length) throw new ProviderError('lesson-format-unrecognized');
  return { metadata, grades, current, calendar, snapshots: [current],
    regular: { slots: [], study: calendar.study },
    lessonEnds: lessonEndTimes(currentEntries, range.from, range.to) };
}
