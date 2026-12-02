// Federal protocol adapted from the user's working Pi myschool-diary extension.
import { addDays, dateRange, normText, sha256, schoolYearOf, validDate } from './util.mjs';

export const PORTAL = 'https://www.gosuslugi.ru/school/feed';
const ORIGIN = 'https://www.gosuslugi.ru';
const BASE = ORIGIN + '/api/myschool';
const REQUEST_TIMEOUT_MS = 20000;
const PUPIL_PATHS = ['student', 'parent'].map(role => '/v2/auth/student?role=' + role);
const record = x => x && typeof x === 'object' && !Array.isArray(x);
export const pick = (x, ...keys) => {
  for (const k of keys) if (typeof x?.[k] === 'string' || typeof x?.[k] === 'number') return String(x[k]);
  return '';
};
const list = x => Array.isArray(x) ? x : Array.isArray(x?.data) ? x.data : Array.isArray(x?.students) ? x.students : record(x) ? [x] : [];
export class ProviderError extends Error {
  constructor(code) { super(code); this.code = code; }
}

export function federalIntervals(from, to) {
  if (!validDate(from) || !validDate(to) || from > to || (Date.parse(to) - Date.parse(from)) / 86400000 > 400) throw new ProviderError('bad-date-range');
  const intervals = new Set();
  for (const day of dateRange(from, to, 401)) {
    const d = new Date(day + 'T00:00:00Z'), y = d.getUTCFullYear();
    const monday = new Date(d); monday.setUTCDate(d.getUTCDate() - (d.getUTCDay() + 6) % 7);
    let first = new Date(Date.UTC(y, 0, 1)); first.setUTCDate(1 - (first.getUTCDay() + 6) % 7);
    const next = new Date(Date.UTC(y + 1, 0, 1)); next.setUTCDate(1 - (next.getUTCDay() + 6) % 7);
    if (monday >= next) first = next;
    intervals.add(String(Math.round((monday - first) / 604800000) + 1).padStart(2, '0') + y);
  }
  return [...intervals];
}

export class FederalDiary {
  constructor(page, { recoverSession, prepareSession } = {}) {
    this.page = page; this.recoverSession = recoverSession; this.prepareSession = prepareSession;
  }
  async request(path, body) {
    // Preparation belongs to the driver returned to the worker, so even a failed SSO
    // attempt can checkpoint rotated state before that worker closes its browser.
    await this.prepareSession?.();
    try { return await this.requestOnce(path, body); }
    catch (e) {
      // Let the portal perform its normal SSO/renewal once. Never replay passwords or OTPs.
      // Interactive login probes have no recovery callback: polling must not reset the login form.
      if (!this.recoverSession || !['not-signed-in', 'provider-forbidden'].includes(e.code)) throw e;
      await this.recoverSession(e.code);
      return this.requestOnce(path, body);
    }
  }
  async requestOnce(path, body, timeoutMs = REQUEST_TIMEOUT_MS) {
    // Fixed origin and API paths only. No client-supplied URL or JavaScript is accepted.
    if (!this.page.url().startsWith(ORIGIN + '/')) throw new ProviderError('not-signed-in');
    let result;
    try { result = await this.page.evaluate(async ({ url, body, timeoutMs }) => {
      try {
        // Navigation can race the Node-side check. Never initiate a request from another origin.
        const origin = new URL(url).origin;
        if (location.origin !== origin) return { status: 401 };
        const r = await fetch(url, { method: body === undefined ? 'GET' : 'POST', credentials: 'include',
          headers: { Accept: 'application/json', ...(body === undefined ? {} : { 'Content-Type': 'application/json' }) },
          body: body === undefined ? undefined : JSON.stringify(body), signal: AbortSignal.timeout(timeoutMs) });
        // Check authentication before decoding: login/error responses need not be JSON.
        if ([401, 624].includes(r.status) || new URL(r.url).hostname === 'esia.gosuslugi.ru') return { status: 401 };
        if (new URL(r.url).origin !== origin) return { status: 0 };
        if (r.status === 403) return { status: 403 };
        const text = await r.text();
        if (text.length > 2000000) return { status: 0 };
        let data; try { data = JSON.parse(text); } catch { return { status: 0 }; }
        return { status: r.status, data };
      } catch { return { status: 0 }; }
    }, { url: BASE + path, body, timeoutMs }); }
    catch { throw new ProviderError('provider-unavailable'); }
    if (result.status === 401) throw new ProviderError('not-signed-in');
    // A WAF/permission error, malformed response or timeout is not proof of session expiry.
    if (result.status === 403) throw new ProviderError('provider-forbidden');
    if (result.status === 0) throw new ProviderError('provider-unavailable');
    if (result.status === 404) throw new ProviderError('no-pupils');
    if (result.status < 200 || result.status >= 300) throw new ProviderError('provider-unavailable');
    return result;
  }
  async pupils({ timeoutMs } = {}) {
    // Restored reads can navigate/renew on auth errors. Keep that path sequential, with
    // its original per-request budget and retry semantics. A pure read can overlap roles.
    const results = [];
    if (this.prepareSession || this.recoverSession) {
      for (const path of PUPIL_PATHS) {
        try { results.push({ status: 'fulfilled', value: await this.request(path) }); }
        catch (e) { if (e.code !== 'no-pupils') throw e; }
      }
    } else {
      const bounded = Number.isFinite(timeoutMs);
      const budget = bounded ? Math.max(1, Math.min(REQUEST_TIMEOUT_MS, Math.trunc(timeoutMs))) : REQUEST_TIMEOUT_MS;
      const reads = Promise.allSettled(PUPIL_PATHS.map(path => this.requestOnce(path, undefined, budget)));
      let timer;
      try {
        // Abort in the page as well as bounding the caller's wait: evaluate itself can
        // stall during a navigation or an unresponsive document. Neither read mutates state.
        results.push(...await (bounded ? Promise.race([reads, new Promise((_, reject) => {
          timer = setTimeout(() => reject(new ProviderError('provider-unavailable')), budget);
        })]) : reads));
      } finally { clearTimeout(timer); }
    }
    const out = new Map();
    // Merge in request order, regardless of completion order. Only 404 is ignorable;
    // a failing role may contain more pupils and must not yield a partial selection.
    for (const result of results) {
      if (result.status === 'rejected') {
        if (result.reason?.code !== 'no-pupils') throw result.reason;
        continue;
      }
      for (const row of list(result.value.data)) {
        const id = pick(row, 'student_id');
        if (id) out.set(id, { id, label: normText(pick(row, 'full_name', 'fio', 'name') ||
          [pick(row, 'student_last_name', 'last_name', 'lastname'), pick(row, 'student_first_name', 'first_name', 'firstname')].filter(Boolean).join(' ')) || 'Ученик ' + (out.size + 1), raw: row });
      }
    }
    if (!out.size) throw new ProviderError('no-pupils');
    return [...out.values()];
  }
  async snapshots(studentId, from, to, types = ['student_lessons', 'student_homeworks_materials', 'student_marks', 'student_classes']) {
    const intervals = federalIntervals(from, to);
    const requests = types.flatMap(obj_type =>
      (obj_type === 'student_classes' ? [...new Set(intervals.map(x => x.slice(-4)))] : intervals)
        .map(interval_id => ({ obj_type, student_id: studentId, interval_id, hash: null })));
    return this.objects(studentId, requests);
  }
  async objects(studentId, requests, { allowUnavailable = false } = {}) {
    const allowed = new Set(['student_lessons', 'student_homeworks_materials', 'student_marks', 'student_classes', 'student_statsubject', 'student_pmarks']);
    if (requests.some(r => !allowed.has(r.obj_type) || String(r.student_id) !== String(studentId))) throw new ProviderError('bad-diary-request');
    const result = [];
    for (let offset = 0; offset < requests.length; offset += 12) {
      const batch = requests.slice(offset, offset + 12), entries = new Map();
      const wanted = new Set(batch.map(r => r.obj_type + ':' + r.interval_id));
      for (let attempt = 0; attempt < 10; attempt++) {
      const { data, status } = await this.request('/v1/datamart', batch);
      if (!Array.isArray(data)) throw new ProviderError('invalid-diary-response');
      for (const e of data) {
        if (String(e?.student_id) !== String(studentId)) throw new ProviderError('unexpected-pupil-response');
        const key = e.obj_type + ':' + e.interval_id;
        if (wanted.has(key) && e.data_status === 'snapshot' && Array.isArray(e.data)) entries.set(key, e);
      }
      if (batch.every(r => entries.has(r.obj_type + ':' + r.interval_id))) break;
      if (allowUnavailable && status === 200) break;
      await new Promise(r => setTimeout(r, 1200));
      }
      if (!allowUnavailable && !batch.every(r => entries.has(r.obj_type + ':' + r.interval_id))) throw new ProviderError('diary-still-loading');
      result.push(...entries.values());
    }
    return result;
  }
}

export function classMetadata(pupil, entries, today) {
  const classes = entries.filter(e => e.obj_type === 'student_classes').flatMap(e => e.data).filter(x => x.obj_action !== 'delete');
  // Auth uses an opaque student_id; datamart row ownership uses that profile's mdm_id.
  // The snapshot envelope itself is still bound to the requested opaque student_id.
  const ids = new Set([pupil.id, pick(pupil.raw, 'mdm_id')].filter(Boolean));
  const own = classes.filter(c => !c.student_id || ids.has(String(c.student_id)));
  const expected = pick(pupil.raw, 'class_id', 'class_uuid');
  const c = (expected && own.find(c => pick(c, 'class_id', 'class_uuid', 'obj_id', 'id') === expected)) || (own.length === 1 ? own[0] : null);
  if (!c) throw new ProviderError('class-not-identified');
  const school = c.school || c.educational_organization || c.organization || pupil.raw.school || {};
  const schoolId = pick(c, 'school_id', 'organization_id', 'educational_organization_id', 'organization_oid') ||
    pick(school, 'id', 'school_id', 'oid') || pick(pupil.raw, 'school_id', 'organization_id');
  const schoolName = pick(c, 'school_name', 'organization_name', 'educational_organization_name', 'organization_short_name', 'short_name') ||
    pick(school, 'short_name', 'name', 'school_name') || pick(pupil.raw, 'school_name', 'organization_name');
  const classId = pick(c, 'class_id', 'class_uuid', 'obj_id', 'id');
  const className = pick(c, 'class_name', 'name', 'class_title') ||
    [pick(c, 'class_num', 'class_number', 'parallel'), pick(c, 'class_letter', 'letter')].filter(Boolean).join('');
  if (!schoolId || !schoolName || !classId || !className) throw new ProviderError('class-metadata-missing');
  const year = schoolYearOf(today);
  return { schoolId: 'sch_' + sha256('federal:' + schoolId).slice(0, 24), schoolName: normText(schoolName).slice(0, 180),
    classId: 'cls_' + sha256('federal:' + schoolId + ':' + classId + ':' + year).slice(0, 24), className: normText(className).slice(0, 60), year };
}

export function normalizeDiary(entries, from, to) {
  const rows = type => {
    const found = new Map();
    for (const row of entries.filter(e => e.obj_type === type).flatMap(e => e.data).filter(x => record(x) && x.obj_action !== 'delete')) {
      const id = pick(row, 'obj_id', 'id') || JSON.stringify(row);
      if (found.has(id) && JSON.stringify(found.get(id)) !== JSON.stringify(row)) throw new ProviderError('conflicting-provider-records');
      found.set(id, row);
    }
    return [...found.values()];
  };
  const homework = rows('student_homeworks_materials');
  const items = [], groups = new Set();
  let skipped = 0;
  const lessonRows = rows('student_lessons');
  for (const l of lessonRows) {
    const start = pick(l, 'start_datetime', 'start_date', 'date', 'lesson_date');
    const date = start.slice(0, 10);
    if (validDate(date) && (date < from || date > to)) continue;
    const subject = normText(pick(l, 'subject_name', 'subject') || pick(l.lesson, 'subject_name', 'subject'));
    const time = /^\d{4}-\d{2}-\d{2}[T ]\d{2}:\d{2}/.test(start) ? start.slice(11, 16) : pick(l, 'begin_time', 'start_time', 'time').slice(0, 5);
    if (!validDate(date) || !subject || subject.length > 40 || !/^([01]\d|2[0-3]):[0-5]\d$/.test(time)) { skipped++; continue; }
    const sourceId = pick(l, 'obj_id', 'lesson_id', 'id');
    const group = normText(pick(l, 'group_name', 'group_key', 'group'));
    if (group.length > 16) { skipped++; continue; }
    if (group) groups.add(subject + '\0' + group);
    // Only explicit identifiers, or a unique subject/date match, may associate homework.
    const hw = homework.filter(h => {
      const ref = pick(h, 'ready_lesson_id', 'lesson_id', 'lesson_event_id');
      if (ref) return [pick(l, 'obj_id'), pick(l, 'lesson_id'), pick(l, 'id')].includes(ref);
      const due = pick(h, 'plan_ready_date', 'date', 'due_date').slice(0, 10);
      return due === date && pick(h, 'subject_name', 'subject') === subject &&
        lessonRows.filter(x => pick(x, 'start_datetime', 'date', 'lesson_date').slice(0, 10) === date && pick(x, 'subject_name', 'subject') === subject).length === 1;
    });
    const text = [...new Set(hw.map(h => normText(pick(h, 'description', 'homework', 'homework_description', 'text', 'title'))).filter(Boolean))].join('\n');
    const embedded = normText(pick(l, 'homework', 'homework_description'));
    const content = text || embedded;
    const key = sha256(sourceId || JSON.stringify([date, time, subject, group])).slice(0, 32);
    items.push({ itemKey: key, sourceKey: key, date, startTime: time, subject, group,
      homework: content || null, homeworkState: content ? 'text' : 'unknown',
      status: l.is_canceled === true || l.cancelled === true ? 'canceled' : 'present' });
  }
  items.sort((a, b) => a.date.localeCompare(b.date) || a.startTime.localeCompare(b.startTime));
  const slots = new Map();
  for (const it of items) { const k = it.date + ':' + it.startTime; if (!slots.has(k)) slots.set(k, [...slots.keys()].filter(x => x.startsWith(it.date)).length + 1); it.slot = slots.get(k); }
  const marks = rows('student_marks').map(m => ({ date: pick(m, 'mark_date', 'date', 'lesson_date').slice(0, 10),
    subject: normText(pick(m, 'subject_name', 'subject')), value: pick(m, 'mark_value1', 'mark', 'value', 'grade', 'score'),
    secondValue: pick(m, 'mark_value2'), comment: normText(pick(m, 'comment', 'control_form_name', 'work_type_description')).slice(0, 400) }))
    .filter(m => validDate(m.date) && m.date >= from && m.date <= to && m.value);
  return { items, marks, groups: [...groups].map(g => { const [subject, group] = g.split('\0'); return { subject, group }; }),
    status: skipped ? 'partial' : 'complete', skipped, dates: dateRange(from, to), from, to };
}

export function syncRange(today) {
  const d = new Date(today + 'T00:00:00Z');
  const from = addDays(today, -((d.getUTCDay() + 6) % 7));
  return { from, to: addDays(from, 13) };
}
