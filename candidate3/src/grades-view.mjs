import { esc, validDate } from './util.mjs';
import { icon } from './icons.mjs';

const number = (n, digits) => n === null ? '—' : new Intl.NumberFormat('ru-RU', { maximumFractionDigits: digits, minimumFractionDigits: digits }).format(n);
const rounded = (n, digits) => Math.round((n + Number.EPSILON) * 10 ** digits) / 10 ** digits;
const date = value => validDate(value) ? new Intl.DateTimeFormat('ru-RU', { day: 'numeric', month: 'short', year: 'numeric', timeZone: 'UTC' }).format(new Date(value + 'T12:00:00Z')) : '';
const numeric = value => /^\d+(?:[.,]\d+)?$/.test(String(value)) && Number(String(value).replace(',', '.')) > 0 && Number(String(value).replace(',', '.')) <= 5 ? Number(String(value).replace(',', '.')) : null;
const values = mark => [mark.value, mark.secondValue].filter(Boolean);

export function gradeSummary(marks) {
  const points = marks.flatMap(m => values(m).map(v => ({ value: numeric(v), weight: m.weight || 1,
    supplied: m.weightSupplied ?? (Number.isFinite(m.weight) && m.weight > 0 && m.weight !== 1) }))).filter(x => x.value !== null);
  const total = points.reduce((s, x) => s + x.value, 0), weights = points.reduce((s, x) => s + x.weight, 0);
  return { count: marks.reduce((n, m) => n + values(m).length, 0), numericCount: points.length,
    average: points.length ? total / points.length : null,
    weightedAverage: weights ? points.reduce((s, x) => s + x.value * x.weight, 0) / weights : null,
    weighted: points.some(x => x.weight !== 1), completeWeights: points.length > 1 && points.every(x => x.supplied) };
}

// A useful extra digit is an estimate, never a new official value. Don't mix guessed weights
// into it, or let display rounding push it outside the provider's reported tenth.
export function gradeAverageDisplay(marks, official, precision, source) {
  if (official !== null && (source === 'forecast' || precision === 2)) {
    return { text: number(official, precision === 2 ? 2 : 1), estimated: false };
  }
  const { weightedAverage: estimate, completeWeights } = gradeSummary(marks);
  if (official === null) return { text: number(estimate, 2), estimated: estimate !== null };
  const refined = estimate === null ? null : rounded(estimate, 2);
  if (completeWeights && refined !== null && refined !== official && rounded(refined, 1) === official) {
    return { text: number(refined, 2), estimated: true };
  }
  return { text: number(official, 1), estimated: false };
}

// Only use a period's official statistics for a matching view, never for a multi-term total.
export function gradeGroups(selected, periods, period, stats) {
  const valid = stats.filter(s => s.period && s.subject && Number.isFinite(s.average) && s.average > 0 && s.average <= 5);
  const candidates = period ? [period] : periods.filter(p => selected.length && valid.some(s => s.period === p.id) &&
    selected.every(m => m.date >= p.from && m.date <= p.to));
  const exact = candidates.filter(p => selected.length && selected.every(m => m.period === p.id));
  const scope = candidates.length === 1 ? candidates[0] : exact.length === 1 ? exact[0] : null;
  const groups = new Map(), subjectsById = new Map();
  if (scope) for (const s of valid) if (s.period === scope.id) {
    groups.set(s.subject, { marks: [], official: s.average, precision: s.precision ?? (rounded(s.average, 1) === s.average ? 1 : 2), source: s.source });
    if (s.subjectId) subjectsById.set(s.subjectId, s.subject);
  }
  for (const m of selected) {
    const subject = subjectsById.get(m.subjectId) || m.subject;
    if (!groups.has(subject)) groups.set(subject, { marks: [], official: null });
    groups.get(subject).marks.push(m);
  }
  return groups;
}

export function gradesView(saved, updatedAt, query = new URLSearchParams(), sessionError = '', androidDark = false) {
  if (!saved) return '<h1>Оценки</h1><div class="grades-empty"><p>Подключите официальный дневник, чтобы видеть свои оценки.</p><a class="auth-link" href="/auth">Войти через Госуслуги</a></div>';
  const history = saved.grades || { marks: saved.marks || [], years: [], periods: [], from: saved.from, to: saved.to };
  const all = history.marks || [], years = history.years || [], periods = history.periods || [];
  const year = years.find(y => y.id === query.get('year')) || null;
  const period = periods.find(p => p.id === query.get('period') && (!year || p.year === year.id)) || null;
  const selected = all.filter(m => (!year || (m.date >= year.from && m.date <= year.to)) && (!period || (m.date >= period.from && m.date <= period.to)));
  const groups = gradeGroups(selected, periods.filter(p => !year || p.year === year.id), period, history.stats || []);
  const subjects = [...groups.keys()].sort((a, b) =>
    Number(!groups.get(a).marks.length) - Number(!groups.get(b).marks.length) || a.localeCompare(b, 'ru'));
  const options = (items, chosen) => items.map(x => `<option value="${esc(x.id)}"${chosen?.id === x.id ? ' selected' : ''}>${esc(x.name)}</option>`).join('');
  const popovers = [];
  let index = 0;
  const rows = subjects.map(subject => {
    const { marks, official, precision, source } = groups.get(subject);
    const average = gradeAverageDisplay(marks, official, precision, source);
    const averageTitle = source === 'forecast' ? 'Прогноз итоговой оценки из официального дневника'
      : average.estimated ? 'Расчёт по оценкам и весам' : '';
    const chips = marks.map(m => values(m).map(v => {
      const n = numeric(v), tone = n === null ? 'neutral' : n >= 4 ? 'good' : n >= 3 ? 'middle' : 'low';
      const id = 'grade-detail-' + index++;
      const title = [date(m.date), m.work, m.comment, m.weight > 1 ? 'Вес: ' + m.weight : ''].filter(Boolean).join(' · ');
      popovers.push(`<div id="${id}" popover class="grade-detail" role="dialog" aria-label="Подробности оценки"><h2>${esc(subject)}</h2><p class="grade-detail-date">${esc(date(m.date))}</p><dl><div><dt>Оценка</dt><dd>${esc(v)}</dd></div><div><dt>Вес</dt><dd>×${esc(m.weight || 1)}</dd></div></dl>${m.work ? `<p class="grade-detail-work">${esc(m.work)}</p>` : ''}${m.comment ? `<p>${esc(m.comment)}</p>` : ''}<button type="button" class="ghost" popovertarget="${id}" popovertargetaction="hide">Закрыть</button></div>`);
      return `<button type="button" class="grade-chip grade-${tone}" popovertarget="${id}" aria-haspopup="dialog" title="${esc(title)}" aria-label="${esc(subject + ': ' + v + ', ' + title)}"><span>${esc(v)}</span>${m.weight > 1 ? `<sup>×${esc(m.weight)}</sup>` : ''}</button>`;
    }).join('')).join('');
    return `<tr><th scope="row">${esc(subject)}</th><td><div class="grade-chips">${chips}</div></td><td class="grade-average"${averageTitle ? ' title="' + esc(averageTitle) + '"' : ''}>${average.text}</td></tr>`;
  }).join('');
  const connectionNotice = sessionError === 'not-signed-in'
    ? 'Госуслуги требуют подтвердить вход. Сохранённые оценки остаются доступны. <a href="/auth">Подтвердить вход</a>'
    : ['connection-unreadable', 'pupil-unavailable', 'class-changed-reconnect'].includes(sessionError)
      ? 'Нужно проверить подключение дневника. Сохранённые оценки остаются доступны. <a href="/auth">Проверить подключение</a>'
      : sessionError ? 'Не удалось проверить подключение Госуслуг. Повторим автоматически; сохранённые оценки доступны.' : '';
  const updated = updatedAt ? new Intl.DateTimeFormat('ru-RU', { day: 'numeric', month: 'short', hour: '2-digit', minute: '2-digit', timeZone: 'Europe/Moscow' }).format(new Date(updatedAt)) : '';
  return `<header class="grades-heading"><h1>Оценки</h1><div class="grades-tools"><button type="button" class="ghost" id="diary-sync" title="${esc(updated ? 'Обновлено ' + updated + ' · Москва' : 'Обновить оценки')}">${icon('history')}<span>Обновить</span></button><details class="grade-settings"><summary aria-label="Подключение дневника" title="Подключение дневника">${icon('ellipsis')}</summary><div class="grade-settings-menu">${updated ? `<p>Обновлено ${esc(updated)} · Москва</p>` : ''}<a href="/auth">Подключить заново</a><button type="button" id="diary-disconnect" class="ghost">Отключить Госуслуги</button></div></details></div></header>
    <form method="get" action="/grades" class="grade-filters">${androidDark ? '<input type="hidden" name="surface" value="android"><input type="hidden" name="theme" value="dark">' : ''}<div><label for="grade-year">Учебный год</label><select id="grade-year" name="year"><option value="">Все годы</option>${options(years, year)}</select></div><div><label for="grade-period">Период</label><select id="grade-period" name="period"><option value="">Все периоды</option>${options(periods.filter(p => !year || p.year === year.id).map(p => ({ ...p, name: p.name + (!year ? ' · ' + p.year.replace('-', '/') : '') })), period)}</select></div><button type="submit" class="ghost grade-filter-apply" aria-label="Показать"><span>Показать</span>${icon('chevron-right')}</button></form>
    ${history.version !== 2 && !sessionError ? '<p id="grade-history-upgrade" role="status">Загружаем оценки за всё доступное время…</p>' : ''}
    <p id="diary-status" role="status">${connectionNotice}</p>
    <table class="grades-table" aria-label="Оценки по предметам"><colgroup><col class="grades-subject-col"><col><col class="grades-average-col"></colgroup><thead><tr><th scope="col">Предмет</th><th scope="col">Оценки</th><th scope="col" class="grade-average-heading">Средний балл<small>с учётом веса</small></th></tr></thead><tbody>${rows || '<tr><td colspan="3" class="grades-empty">В этом периоде пока нет оценок</td></tr>'}</tbody></table>${popovers.join('')}`;
}
