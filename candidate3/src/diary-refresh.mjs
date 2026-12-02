import { validDate, normText } from './util.mjs';
import { pick } from './diary-provider.mjs';

const HOUR = 60 * 60000;
const moscowDate = new Intl.DateTimeFormat('en-CA', {
  timeZone: 'Europe/Moscow', year: 'numeric', month: '2-digit', day: '2-digit',
});

export function localDiaryDate(at = Date.now()) {
  const parts = Object.fromEntries(moscowDate.formatToParts(new Date(at)).map(p => [p.type, p.value]));
  return parts.year + '-' + parts.month + '-' + parts.day;
}

// Use a provider offset when present. Offset-less federal school timestamps use the same
// Moscow school clock as the rest of this connector; never use the server/phone OS timezone.
function lessonTimestamp(value, date) {
  let text = String(value || '').trim();
  if (/^\d{2}:\d{2}(?::\d{2})?$/.test(text)) text = date + 'T' + text;
  text = text.replace(' ', 'T');
  if (!/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}(?::\d{2}(?:\.\d+)?)?(?:Z|[+-]\d{2}:?\d{2})?$/.test(text)) return null;
  if (!/(?:Z|[+-]\d{2}:?\d{2})$/.test(text)) text += '+03:00';
  const at = Date.parse(text);
  return Number.isFinite(at) ? at : null;
}

export function lessonEndTimes(entries, from, to) {
  const ends = new Map();
  for (const row of entries.filter(e => e.obj_type === 'student_lessons').flatMap(e => e.data || [])) {
    if (!row || row.obj_action === 'delete' || row.is_canceled === true || row.cancelled === true) continue;
    const start = pick(row, 'start_datetime', 'start_date', 'date', 'lesson_date');
    const date = start.slice(0, 10);
    if (!validDate(date) || date < from || date > to) continue;
    const startTime = /^\d{4}-\d{2}-\d{2}[T ]\d{2}:\d{2}/.test(start) ? start.slice(11, 16)
      : pick(row, 'begin_time', 'start_time', 'time').slice(0, 5);
    const startAt = lessonTimestamp(start.length > 10 ? start : startTime, date);
    const endAt = lessonTimestamp(pick(row, 'end_datetime', 'end_date_time', 'finish_datetime', 'end_time', 'finish_time'), date);
    // No guessed 40/45-minute duration: absent/invalid end times retain the hourly fallback.
    if (startAt === null || endAt === null || endAt <= startAt) continue;
    const item = { date, startTime, endAt, subject: normText(pick(row, 'subject_name', 'subject') || pick(row.lesson, 'subject_name', 'subject')),
      group: normText(pick(row, 'group_name', 'group_key', 'group')) };
    ends.set(JSON.stringify([endAt, item.subject, item.group]), item);
  }
  return [...ends.values()].sort((a, b) => a.endAt - b.endAt);
}

export function nextDiaryRefresh(at, lessonEnds = []) {
  let next = at + HOUR;
  for (const lesson of lessonEnds) {
    if (Number.isFinite(lesson.endAt) && lesson.endAt > at && lesson.endAt < next) next = lesson.endAt;
  }
  return next;
}
