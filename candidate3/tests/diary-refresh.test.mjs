import { test } from 'node:test';
import assert from 'node:assert/strict';
import { lessonEndTimes, localDiaryDate, nextDiaryRefresh } from '../src/diary-refresh.mjs';
import { collectDiaryUpdate } from '../src/diary-history.mjs';
import { ProviderError } from '../src/diary-provider.mjs';

test('schedule uses provider lesson endings, stays hourly otherwise, and uses Moscow across midnight', () => {
  const at = Date.parse('2026-11-10T05:50:00Z'); // 08:50 Moscow
  const entries = [{ obj_type: 'student_lessons', data: [
    { start_datetime: '2026-11-10 08:30:00', end_datetime: '2026-11-10 09:10:00', subject_name: 'A' },
    { start_datetime: '2026-11-10T09:20:00+03:00', end_datetime: '2026-11-10T10:00:00+03:00', subject_name: 'B' },
    { start_datetime: '2026-11-10T10:10:00+03:00', end_datetime: '2026-11-10T10:50:00+03:00', subject_name: 'Cancelled', is_canceled: true },
    { start_datetime: '2026-11-10T11:00:00+03:00', end_datetime: '2026-11-10T11:45:00+03:00', subject_name: 'Deleted', obj_action: 'delete' },
    { start_datetime: '2026-11-10 12:00:00', subject_name: 'No end' },
    { date: '2026-11-10', begin_time: '13:00', end_time: '13:35', subject_name: 'Short lesson' },
    { start_datetime: '2026-11-10 14:00:00', end_datetime: '2026-11-10 13:55:00', subject_name: 'Invalid end' },
  ] }];
  const ends = lessonEndTimes(entries, '2026-11-10', '2026-11-10');
  assert.equal(ends.length, 3, 'never invent an end for missing or cancelled lessons');
  assert.equal(ends[0].endAt, Date.parse('2026-11-10T06:10:00Z'));
  assert.equal(ends[2].endAt, Date.parse('2026-11-10T10:35:00Z'));
  assert.equal(nextDiaryRefresh(at, ends), ends[0].endAt);
  assert.equal(nextDiaryRefresh(ends[0].endAt, ends), ends[1].endAt, 'never reschedule the same lesson bell');
  assert.equal(nextDiaryRefresh(ends[2].endAt, ends), ends[2].endAt + 3600000);
  assert.equal(nextDiaryRefresh(at, []), at + 3600000);
  assert.equal(localDiaryDate(Date.parse('2026-11-10T21:30:00Z')), '2026-11-11');
  assert.equal(localDiaryDate(Date.parse('2026-11-10T20:59:59Z')), '2026-11-10');
});

function fixture() {
  const requests = [], snapshots = [];
  const previous = { grades: { version: 2, complete: true, years: [
    { id: '2025-2026', name: '2025/2026', from: '2025-09-01', to: '2026-08-31' },
    { id: '2026-2027', name: '2026/2027', from: '2026-09-01', to: '2027-08-31' },
  ], periods: [], stats: [], marks: [
    { id: 'archived', date: '2026-05-10', year: '2025-2026', subject: 'Archived subject', value: '4' },
    { id: 'changed', date: '2026-11-02', year: '2026-2027', subject: 'Math', value: '2' },
    { id: 'deleted', date: '2026-11-03', year: '2026-2027', subject: 'Math', value: '3' },
  ] } };
  let fail = false;
  const provider = {
    async snapshots(id, from, to, types) {
      snapshots.push({ from, to, types });
      return [{ obj_type: 'student_classes', data: [{ class_id: 'c8a', class_name: '8A', school_id: 's1', school_name: 'School', academ_year: 2026 }] },
        { obj_type: 'student_lessons', data: [{ obj_id: 'l1', start_datetime: '2026-11-10 08:30:00', end_datetime: '2026-11-10 09:10:00', subject_name: 'Math' }] }];
    },
    async objects(id, batch) {
      requests.push(...batch);
      if (fail) throw new ProviderError('provider-unavailable');
      return batch.map(r => ({ ...r, data: r.obj_type === 'student_marks' && r.interval_id === '462026' ? [
        { obj_id: 'new-mark', mark_date: '2026-11-10', subject_name: 'Math', mark_value1: '5' }
      ] : [] }));
    },
  };
  return { provider, requests, snapshots, previous, fail: () => { fail = true; } };
}

test('automatic update rereads current-year grades and live lessons without discarding archives or rebuilding regular timetable', async () => {
  const f = fixture();
  const result = await collectDiaryUpdate(f.provider, { id: 'student', raw: {} }, '2026-11-10', f.previous);
  assert.equal(f.snapshots.length, 1, 'no six-week timetable discovery on every automatic update');
  assert.equal(result.snapshots.length, 1);
  assert.equal(result.regular.slots.length, 0, 'existing recovered reference is not overwritten');
  assert.equal(result.grades.marks.length, 2, 'deleted/changed current-year snapshots replace stale marks');
  assert.ok(result.grades.marks.some(m => m.id === 'archived' && m.value === '4'));
  assert.ok(result.grades.marks.some(m => m.date === '2026-11-10' && m.value === '5'));
  assert.equal(result.grades.years.length, 2);
  assert.equal(result.lessonEnds.length, 1);
  assert.equal(result.lessonEnds[0].endAt, Date.parse('2026-11-10T06:10:00Z'));
  assert.ok(f.requests.filter(r => r.obj_type === 'student_marks').every(r => r.interval_id.endsWith('2026')), 'archived academic years are not refetched');
  assert.ok(!f.requests.some(r => r.obj_type === 'student_classes'), 'class archives not fetched hourly');
  assert.deepEqual(f.previous.grades.marks.map(m => m.value), ['4', '2', '3'], 'input cache is not mutated');
});

test('automatic update fails without returning a partial replacement when required grade data is unavailable', async () => {
  const f = fixture(); f.fail();
  await assert.rejects(collectDiaryUpdate(f.provider, { id: 'student', raw: {} }, '2026-11-10', f.previous),
    { code: 'provider-unavailable' });
  assert.equal(f.previous.grades.marks.length, 3);
});
