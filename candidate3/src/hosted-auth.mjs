import { clientIp, cookie, parseCookies, readInput, send, sendHtml, sendJson, redirect } from './http.mjs';
import { csrfFor, safeEqual, token, sha256, esc, now } from './util.mjs';
import * as store from './store.mjs';
import { catalogue, createGuest, registerClass, applyDiaryHistory, regularTimetable, initAccounts, Vault } from './diary-accounts.mjs';
import { ProviderError } from './diary-provider.mjs';
import { collectDiaryHistory, collectDiaryUpdate } from './diary-history.mjs';
import { nextDiaryRefresh, localDiaryDate } from './diary-refresh.mjs';
import { isSteward } from './roles.mjs';
import { visibleTo } from './timetable.mjs';
import { shell, guestPage } from './render.mjs';
import { icon } from './icons.mjs';
import { gradesView } from './grades-view.mjs';
import { launchHostedBrowser } from './hosted-browser.mjs';

const MESSAGES = {
  'browser-unavailable': 'Не удалось открыть окно входа. Попробуйте ещё раз.',
  'browser-busy': 'Все окна входа заняты. Попробуйте ещё раз через несколько секунд.',
  'provider-navigation-blocked': 'Госуслуги перенаправили вход на неподдерживаемую страницу. Попробуйте снова или войдите на официальном сайте.',
  'not-signed-in': 'Госуслуги просят подтвердить вход. Подключите дневник ещё раз.',
  'provider-unavailable': 'Госуслуги временно не отвечают. Ваши сохранённые данные остаются доступны.',
  'provider-forbidden': 'Госуслуги ограничили доступ из этого окна. Это не истёкшая сессия — повторим позже.',
  'no-pupils': 'Ученики пока не найдены. Завершите настройку «Моей школы» в окне Госуслуг.',
  'class-not-identified': 'Не удалось однозначно определить текущий класс. Общие данные не изменены.',
  'class-metadata-missing': 'В ответе дневника не найдены школа или класс. Нужно проверить формат ответа.',
  'diary-still-loading': 'Дневник ещё готовит данные. Попробуйте подключиться ещё раз.',
  'stale-controls': 'Страница входа обновилась. Подождите и попробуйте ещё раз.',
  'login-expired': 'Окно входа закрыто или долго не использовалось. Начните вход ещё раз.',
  'login-timeout': 'Госуслуги слишком долго не отвечают. Окно закрыто — попробуйте войти ещё раз.',
  'secure-connection-required': 'Для входа с этого устройства нужен HTTPS.',
  'connection-unreadable': 'Не удалось открыть сохранённое подключение. Подключите дневник ещё раз.',
  'connection-changed': 'Подключение изменилось. Обновите страницу и повторите.',
  'pupil-unavailable': 'В сохранённой сессии не найден выбранный ученик. Подключите дневник ещё раз.',
  'bad-credentials': 'Госуслуги не приняли сохранённый логин или пароль. Войдите вручную.',
  'bad-code': 'Код не подошёл. Введите новый код из SMS или MAX.',
  'reauth-expired': 'Окно автоматического входа закрыто. Попробуйте ещё раз.',
  'reauth-manual': 'Госуслуги требуют ручного подтверждения. Войдите вручную.',
  'rate-limited': 'Слишком много попыток. Подождите несколько минут и попробуйте снова.',
  'not-connected': 'Дневник больше не подключён к Госуслугам. Войдите вручную.',
  'bad-input': 'Сохранённые данные входа неполные. Сохраните их снова.',
  'unauthenticated': 'Сессия Telos завершена. Войдите снова.',
  'csrf': 'Не удалось подтвердить запрос. Попробуйте ещё раз.',
};
const message = code => MESSAGES[code] || 'Не удалось выполнить действие. Попробуйте ещё раз.';
function page(title, body, csrf = '', layout = '', lang = 'ru', nativeDark = false) {
  return `<!doctype html><html lang="${esc(lang)}"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><meta name="referrer" content="no-referrer"><meta name="csrf" content="${esc(csrf)}"><title>${esc(title)} · Telos Diary</title><link rel="preload" href="/static/fonts/Onest.ttf" as="font" type="font/ttf" crossorigin><link rel="stylesheet" href="/static/app.css?v=mobile6"><link rel="stylesheet" href="/static/auth.css?v=login15"><script src="/static/auth.js?v=login11" defer></script></head><body class="welcome auth-welcome${layout === 'auth-native' ? ' auth-native' : ''}${layout === 'auth-native' && nativeDark ? ' auth-dark' : ''}"><header class="top"><a class="brand" href="/"><span class="brand-symbol">${icon("book-open")}</span><span>telos<span class="brand-caption">школьный дневник</span></span></a></header><main id="main" class="${esc(layout)}">${body}</main></body></html>`;
}

export function createHostedAuth({ db, key, secure = false, browserFactory = launchHostedBrowser, maxBrowsers = 4, ttlMs = 15 * 60000, idleMs = 2 * 60000, operationTimeoutMs = 30000,
  renewIntervalMs = 10 * 60000, clock = now }) {
  initAccounts(db);
  const vault = new Vault(key), flows = new Map(), reauths = new Map(), syncing = new Map(), starts = new Map();
  let closing = false, maintenance = null;
  // Background verification cadence for restored provider sessions; 0 disables it.
  const TRANSIENT_RETRY_MS = 30 * 60000, AUTH_RETRY_MS = 6 * 60 * 60000, DATA_RETRY_MS = 5 * 60000, OPEN_DEBOUNCE_MS = 60000;
  const clockNow = () => Number(clock());
  const nextRenewal = () => renewIntervalMs > 0 ? clockNow() + renewIntervalMs : 0;
  const expired = f => f.expires <= clockNow() || (!f.busy && f.lastSeen + idleMs <= clockNow());
  const closeFlow = f => {
    f.closed = true;
    // Closing/launching browsers still own capacity. A late launch must close
    // before its slot is reusable, otherwise rapid leave/retry can exceed the cap.
    return f.closing ||= (async () => {
      if (f.driver) await f.driver.close().catch(() => {});
      else await f.launch;
      f.credentials = null;
      if (flows.get(f.key) === f) flows.delete(f.key);
      if (reauths.get(f.participantId) === f) reauths.delete(f.participantId);
    })();
  };
  const reap = () => Promise.all([...flows.values(), ...reauths.values()].filter(expired).map(closeFlow));
  const briefCleanup = async promise => {
    let timer;
    try { await Promise.race([promise, new Promise(resolve => { timer = setTimeout(resolve, 200); })]); }
    finally { clearTimeout(timer); }
  };
  /**
   * Session maintenance writes only the encrypted provider state and the three session fields.
   * The compare-and-swap on the vault snapshot read at probe start means an in-flight probe can
   * never resurrect a disconnected row or overwrite a newer reconnection. updated_at and grades
   * stay owned by the explicit import/sync path.
   */
  const checkpointSession = (participantId, originalVault, saved, { storage, checkedAt, retryAt, error }) => {
    const nextVault = storage && saved ? vault.seal(participantId, { ...saved, storage }) : originalVault;
    // 0 changed rows is the normal CAS loss (removed/replaced connection), not an error.
    return db.prepare('UPDATE diary_connections SET vault=?,session_checked_at=?,session_retry_at=?,session_error=? WHERE participant_id=? AND vault=?')
      .run(nextVault, checkedAt, retryAt, String(error ?? ''), participantId, originalVault).changes === 1;
  };
  const participantById = id => {
    const row = db.prepare('SELECT p.*, c.name AS class_name FROM participants p JOIN classes c ON c.id=p.class_id WHERE p.id=? AND p.revoked_at IS NULL').get(id);
    return row ? { ...row, memberships: store.memberships(db, id), steward: isSteward(db, row) } : null;
  };
  const sessionErrorOf = e => e instanceof ProviderError ? e.code : '';
  const authFailure = code => code === 'not-signed-in' || code === 'connection-unreadable';
  // Only these advisory codes reach the client (and the grades UI); raw provider text never does.
  // A 403/WAF refusal is explicitly not an expired session.
  const safeSessionError = (code, previous) => {
    const value = String(code || '').toLowerCase();
    if (value === 'not-signed-in' || value === 'connection-unreadable') return value;
    // A last confirmed rejection stays the strongest signal until a probe proves otherwise.
    if (previous === 'not-signed-in') return 'not-signed-in';
    if (value.includes('forbidden') || value.endsWith('403')) return 'provider-forbidden';
    if (value === 'pupil-unavailable' || value === 'no-pupils') return 'pupil-unavailable';
    return 'provider-unavailable';
  };
  // Closed advisory set for the automatic data refresh; provider text never reaches a client.
  const SAFE_SYNC_ERRORS = new Set(['not-signed-in', 'connection-unreadable', 'provider-unavailable', 'provider-forbidden',
    'browser-unavailable', 'pupil-unavailable', 'class-changed-reconnect', 'diary-still-loading', 'invalid-diary-response',
    'lesson-format-unrecognized', 'unexpected-pupil-response', 'conflicting-provider-records', 'too-many-lessons',
    'import-failed', 'timetable-initialization-failed']);
  const safeSyncError = code => SAFE_SYNC_ERRORS.has(code) ? code : 'provider-unavailable';
  const interactiveFailure = code => authFailure(code) || code === 'class-changed-reconnect' || code === 'pupil-unavailable';
  const visibleLessonEnds = (participant, history) => (Array.isArray(history.lessonEnds) ? history.lessonEnds : [])
    .filter(x => x && Number.isFinite(x.endAt) && visibleTo(participant, x.subject, x.group));
  /**
   * Shared import worker for the explicit sync and the automatic refresh: same authority checks and
   * the same compare-and-swap on the connection row, so manual, app-open and timer work serialize
   * on one task slot per participant and can never overwrite a reconnect or a disconnect.
   */
  const performSync = async (participant, token, conn, task, today, mode) => {
    const saved = task.saved;
    const pupils = await task.driver.provider.pupils();
    if (task.cancelled) throw new ProviderError('unauthenticated');
    const pupil = pupils.find(x => x.id === saved.studentId);
    if (!pupil) throw new ProviderError('pupil-unavailable');
    task.verified = true; // the stored session answers; later failures are data failures
    const history = mode === 'full'
      ? await collectDiaryHistory(task.driver.provider, pupil, today)
      : await collectDiaryUpdate(task.driver.provider, pupil, today, saved); // legacy shapes fall back inside
    if (history.metadata.classId !== participant.class_id) throw new ProviderError('class-changed-reconnect');
    // Take the rotated state before the final authority check so it survives a refused import.
    task.storage = await task.driver.storage();
    const alive = token ? store.authenticate(db, token) : participantById(participant.id);
    if (task.cancelled || !alive) throw new ProviderError('unauthenticated');
    // Synchronous from here: no await between the check, the compare-and-swap and the commit.
    const current = db.prepare('SELECT vault FROM diary_connections WHERE participant_id=?').get(participant.id);
    if (!current || current.vault !== conn.vault) throw new ProviderError('connection-changed');
    const groups = history.snapshots.flatMap(s => s.groups);
    registerClass(db, history.metadata, groups);
    const summary = applyDiaryHistory(db, participant, history, today);
    const lessonEnds = visibleLessonEnds(participant, history);
    const nextAt = nextDiaryRefresh(clockNow(), lessonEnds);
    const vaultData = vault.seal(participant.id, { ...saved, studentId: saved.studentId, metadata: history.metadata,
      storage: task.storage, grades: history.grades, lessonEnds });
    // updated_at is the successful data sync time; a completed import also proves the session.
    const changed = db.prepare(`UPDATE diary_connections SET vault=?,updated_at=?,session_checked_at=?,session_retry_at=?,session_error='',
        sync_next_at=?,sync_retry_at=0,sync_error='' WHERE participant_id=? AND vault=?`)
      .run(vaultData, clockNow(), clockNow(), nextRenewal(), nextAt, participant.id, conn.vault).changes === 1;
    if (!changed) throw new ProviderError('connection-changed');
    return { summary, lessonEnds, nextAt };
  };
  const recordSyncFailure = async (participant, token, conn, task, code) => {
    // Rotated provider state is kept even when the data phase failed; grades are never replaced.
    if (!task.storage && task.driver && !task.cancelled) task.storage = await task.driver.storage().catch(() => null);
    if (task.cancelled) return;
    const alive = token ? store.authenticate(db, token) : participantById(participant.id);
    if (!alive) return;
    const retryAt = clockNow() + (interactiveFailure(code) ? AUTH_RETRY_MS : DATA_RETRY_MS);
    // A rejection that arrives AFTER the pupil list still is a session verdict: a late 401 must be
    // recorded even though the earlier probe succeeded. A data-only failure after a verified probe
    // clears a stale confirmed rejection (the session demonstrably works again), while an
    // unverified transient failure records the advisory code like maintenance does.
    const sessionError = authFailure(code) ? safeSessionError(code, conn.session_error)
      : task.verified ? '' : safeSessionError(code, conn.session_error);
    const sessionRetryAt = interactiveFailure(code) || authFailure(code) ? retryAt : task.verified ? nextRenewal() : conn.session_retry_at;
    // A late auth failure must not claim a successful session check "now"; keep the previous
    // last-success timestamp until a probe really completes without a rejection.
    const sessionCheckedAt = task.verified && !authFailure(code) ? clockNow() : conn.session_checked_at;
    const nextVault = task.storage && task.saved ? vault.seal(participant.id, { ...task.saved, storage: task.storage }) : conn.vault;
    // CAS: a reconnect or disconnect wins; a stale failure is discarded instead of overwriting it.
    db.prepare(`UPDATE diary_connections SET vault=?,sync_error=?,sync_retry_at=?,sync_next_at=?,
        session_error=?,session_retry_at=?,session_checked_at=? WHERE participant_id=? AND vault=?`)
      .run(nextVault, safeSyncError(code), retryAt, retryAt, sessionError, sessionRetryAt, sessionCheckedAt, participant.id, conn.vault);
  };
  const runMaintenance = async () => {
    // One due connection per tick, and never while a login or manual sync holds a browser.
    if (closing || renewIntervalMs <= 0 || flows.size || reauths.size || syncing.size || flows.size + reauths.size + syncing.size >= maxBrowsers) return null;
    const row = db.prepare('SELECT participant_id,vault,session_checked_at,session_error FROM diary_connections WHERE session_retry_at<=? ORDER BY session_retry_at,participant_id LIMIT 1').get(clockNow());
    if (!row) return null;
    const task = { cancelled: false, maintenance: true };
    syncing.set(row.participant_id, task);
    let driver, saved = null, storage = null, pupils = null, failure = null;
    try {
      saved = vault.open(row.participant_id, row.vault);
      if (!saved?.storage) throw new ProviderError('connection-unreadable');
      driver = await browserFactory(saved.storage);
      task.driver = driver;
      // Only the pupil list is read: no diary import, no grade replacement, no updated_at change.
      if (!task.cancelled) pupils = await driver.provider.pupils();
      if (!task.cancelled) storage = await driver.storage();
    } catch (e) { failure = e; }
    try {
      if (task.cancelled) return null;
      if (failure) {
        // A failed probe may still have rotated provider credentials; keep the newest state.
        if (!storage && driver) storage = await driver.storage().catch(() => null);
        if (task.cancelled) return null;
        const code = sessionErrorOf(failure);
        checkpointSession(row.participant_id, row.vault, saved, { storage, checkedAt: row.session_checked_at,
          retryAt: clockNow() + (authFailure(code) ? AUTH_RETRY_MS : TRANSIENT_RETRY_MS),
          error: safeSessionError(code, row.session_error) });
        return null;
      }
      if (!pupils.find(x => x.id === saved.studentId)) {
        checkpointSession(row.participant_id, row.vault, saved, { storage, checkedAt: row.session_checked_at,
          retryAt: clockNow() + TRANSIENT_RETRY_MS, error: 'pupil-unavailable' });
        return row.participant_id;
      }
      checkpointSession(row.participant_id, row.vault, saved, { storage, checkedAt: clockNow(), retryAt: nextRenewal(), error: '' });
      return row.participant_id;
    } finally {
      await driver?.close().catch(() => {});
      if (syncing.get(row.participant_id) === task) syncing.delete(row.participant_id);
    }
  };
  const maintain = () => {
    if (closing || renewIntervalMs <= 0) return Promise.resolve(null);
    if (!maintenance) maintenance = runMaintenance().finally(() => { maintenance = null; });
    return maintenance;
  };
  // Old rows (sync_next_at 0) are due, so a restart processes the backlog exactly once.
  const refreshDue = () => db.prepare(`SELECT participant_id FROM diary_connections
      WHERE sync_next_at<=? AND sync_retry_at<=? AND session_error NOT IN ('not-signed-in','connection-unreadable')
      ORDER BY sync_next_at, participant_id LIMIT 1`).get(clockNow(), clockNow())?.participant_id || null;
  const runAutoRefresh = async () => {
    // One due connection per tick, and never while a login or another sync owns the budget.
    if (closing || flows.size || syncing.size || flows.size + syncing.size >= maxBrowsers) return null;
    const due = refreshDue();
    if (!due) return null;
    const participant = participantById(due);
    // A revoked participant cannot own a connection; never leave a row retrying forever.
    if (!participant) { db.prepare('DELETE FROM diary_connections WHERE participant_id=?').run(due); return null; }
    const row = db.prepare('SELECT * FROM diary_connections WHERE participant_id=?').get(due);
    if (!row) return null;
    const task = { cancelled: false, kind: 'data', auto: true, saved: null, storage: null, verified: false, driver: null };
    syncing.set(due, task);
    let attempted = false;
    try {
      task.saved = vault.open(due, row.vault);
      if (!task.saved?.storage) throw new ProviderError('connection-unreadable');
      // Count the attempt BEFORE launching: a failed launch still consumed this tick's only
      // browser slot and must not fall through to a second launch of session maintenance.
      attempted = true;
      task.driver = await browserFactory(task.saved.storage);
      // Automatic imports always use the real Moscow date from the server clock, never a date a
      // client was showing when it was last opened.
      if (!task.cancelled) await performSync(participant, null, row, task, localDiaryDate(clockNow()), 'auto');
      return attempted ? due : null;
    } catch (e) {
      await recordSyncFailure(participant, null, row, task, sessionErrorOf(e));
      return attempted ? due : null;
    } finally {
      await task.driver?.close().catch(() => {});
      if (syncing.get(due) === task) syncing.delete(due);
    }
  };
  let pendingTick = null;
  const runTick = async () => {
    // One tick owns at most one browser launch. A due import that FAILED still consumed the slot,
    // so session maintenance is only dispatched when the timer found no import to attempt.
    const refreshed = await runAutoRefresh();
    if (refreshed) return refreshed;
    return maintain();
  };
  const tick = () => {
    if (closing) return Promise.resolve(null);
    if (!pendingTick) pendingTick = runTick().finally(() => { pendingTick = null; });
    return pendingTick;
  };
  const kick = () => { tick().catch(() => {}); };
  const limited = f => { if (closing || flows.size + reauths.size + syncing.size >= maxBrowsers) throw new ProviderError('browser-busy'); return f; };
  const timer = setInterval(() => {
    reap().then(kick).catch(() => {});
  }, 15000);
  timer.unref();
  const error = (res, code, status = 400) => sendJson(res, status, { error: code, message: message(code) });
  const secureRequest = req => {
    if (req.socket?.encrypted) return true;
    const configured = process.env.TD_PUBLIC_ORIGIN;
    if (secure && configured) {
      try { const u = new URL(configured); if (u.protocol === 'https:' && req.headers.host === u.host) return true; } catch {}
    }
    const remote = req.socket?.remoteAddress || '';
    const localSocket = ['127.0.0.1', '::1', '::ffff:127.0.0.1'].includes(remote);
    const host = String(req.headers.host || '').split(':')[0];
    return !secure && localSocket && ['localhost', '127.0.0.1', '10.0.2.2'].includes(host);
  };
  const sameOrigin = req => {
    if (req.headers['sec-fetch-site'] === 'cross-site') return false;
    const origin = req.headers.origin;
    if (!origin) return true;
    try { const u = new URL(origin); return u.host === req.headers.host && u.protocol === (secure || req.socket?.encrypted ? 'https:' : 'http:'); } catch { return false; }
  };
  const owner = req => parseCookies(req.headers.cookie).td_login || '';
  const session = req => flows.get(sha256(owner(req)));
  const serialize = async (f, fn, timeoutMs = operationTimeoutMs) => {
    if (f.closed || expired(f)) throw new ProviderError('login-expired');
    if (f.busy) throw new ProviderError('request-in-progress');
    f.busy = true;
    let timer;
    try {
      return await Promise.race([Promise.resolve().then(fn), new Promise((_, reject) => {
        timer = setTimeout(() => {
          closeFlow(f).catch(() => {});
          reject(new ProviderError('login-timeout'));
        }, timeoutMs);
      })]);
    } finally { clearTimeout(timer); f.busy = false; }
  };
  const finishState = async f => {
    if (f.phase !== 'login') return;
    if (f.lastProbe && clockNow() - f.lastProbe < 2500) return;
    f.lastProbe = clockNow();
    try {
      f.pupils = await f.driver.provider.pupils({ timeoutMs: 1800 });
      f.phase = 'choose';
      f.choices = f.pupils.map((p, index) => ({ id: String(index), label: p.label }));
    } catch (e) {
      if (e.code === 'no-pupils') f.note = message(e.code);
      // During ESIA redirects the diary API can be temporarily unavailable
      // even while the password/OTP form is ready. Keep rendering that form.
      else if (!['not-signed-in', 'provider-unavailable', 'provider-forbidden'].includes(e.code)) throw e;
    }
  };
  const state = async f => {
    if (f.phase === 'error') return { flowId: f.id, phase: 'error', message: message(f.error) };
    if (f.phase === 'starting') return { flowId: f.id, phase: 'starting' };
    if (f.phase === 'choose') return { flowId: f.id, phase: 'choose', pupils: f.choices };
    let view;
    try { view = await f.driver.view(); }
    catch (e) {
      if (e.code !== 'provider-loading') throw e;
      return { flowId: f.id, phase: 'login', screen: 'waiting', fields: [], buttons: [] };
    }
    // Do not wait on a school-data request before painting an actionable sign-in form.
    if (!['password', 'otp', 'challenge'].includes(view.screen)) await finishState(f);
    if (f.phase === 'choose') return { flowId: f.id, phase: 'choose', pupils: f.choices };
    return { flowId: f.id, phase: 'login', note: f.note || '', ...view };
  };

  // Secret-free refresh status for the apps and the HTML shell. Only timestamps and the closed
  // advisory codes leave the server; the encrypted vault and provider session never do.
  const REFRESH_EMPTY = { connected: false, syncing: false, updatedAt: null, nextSyncAt: null, error: '', sessionError: '' };
  const handleRefresh = async (req, res, auth) => {
    if (!secureRequest(req)) { error(res, 'secure-connection-required', 403); return; }
    const isPost = req.method === 'POST';
    if (!isPost && req.method !== 'GET') { error(res, 'not-found', 404); return; }
    // A guest has no connection to refresh and must never cause a browser launch.
    if (!auth) { sendJson(res, 200, isPost ? { ...REFRESH_EMPTY, queued: false } : REFRESH_EMPTY); return; }
    // Cookie callers need same-origin + CSRF; a valid Bearer token is the mobile protection.
    if (isPost && auth.via !== 'bearer' && (!sameOrigin(req) || !safeEqual(req.headers['x-csrf-token'], csrfFor(auth.token)))) {
      error(res, 'csrf', 403); return;
    }
    const conn = db.prepare('SELECT updated_at,sync_next_at,sync_retry_at,sync_error,session_error FROM diary_connections WHERE participant_id=?').get(auth.p.id);
    if (!conn) { sendJson(res, 200, isPost ? { ...REFRESH_EMPTY, queued: false } : REFRESH_EMPTY); return; }
    const status = () => ({ connected: true, syncing: syncing.has(auth.p.id), updatedAt: conn.updated_at || null,
      nextSyncAt: conn.sync_next_at || null, error: conn.sync_error || '', sessionError: conn.session_error || '' });
    if (!isPost) { sendJson(res, 200, status()); return; }
    const inflight = syncing.get(auth.p.id);
    // Multi-tab/app opens coalesce on the one in-flight data task; no duplicate work.
    if (inflight && !inflight.maintenance) { sendJson(res, 202, { ...status(), queued: true }); return; }
    // No failure storms: a confirmed sign-in problem needs the interactive flow, and the retry
    // window or the 60s post-success debounce keeps app launches from refreshing again and again.
    const interactive = conn.session_error === 'not-signed-in' || conn.session_error === 'connection-unreadable';
    if (interactive || conn.sync_retry_at > clockNow() || clockNow() - conn.updated_at < OPEN_DEBOUNCE_MS) {
      sendJson(res, 200, { ...status(), queued: false }); return;
    }
    // Mark the row due and let the shared tick own the browser rather than the request. When a
    // manual sync, login or maintenance holds the budget, the 15s timer starts it on release.
    conn.sync_next_at = clockNow();
    db.prepare('UPDATE diary_connections SET sync_next_at=? WHERE participant_id=?').run(conn.sync_next_at, auth.p.id);
    kick();
    sendJson(res, 202, { ...status(), queued: true });
  };
  // ------------------------------------------------------------------ automatic reconnection
  // The app starts this only while it is visible and the person taps Reconnect. The password is
  // held in memory just long enough to type it into the provider page, then dropped. No status
  // response, log or database row ever contains it. The saved pupil and optional MAX skip are
  // handled by BrowserDriver/performSync, so the person does not have to repeat those steps.
  const REAUTH_TTL = 5 * 60 * 1000;
  const reauthView = f => {
    const out = { flowId: f.id, phase: f.phase };
    if (f.phoneHint) out.phoneHint = f.phoneHint;
    if (f.otpLength) out.otpLength = f.otpLength;
    if (f.error) { out.error = f.error; out.message = message(f.error); }
    return out;
  };
  const reauthOwned = (auth, flowId) => {
    const f = reauths.get(auth.p.id);
    if (!f || f.closed || (flowId && f.id !== flowId)) return null;
    return f;
  };
  const reauthFail = async (f, code) => {
    f.phase = 'manual';
    f.error = code;
    f.credentials = null;
    await closeFlow(f);
    return reauthView(f);
  };
  const reauthPupils = async f => {
    try { return await f.driver.provider.pupils({ timeoutMs: 2500 }); }
    catch { return null; }
  };
  const reauthDrive = async f => {
    if (['starting', 'otp', 'ready', 'manual', 'done', 'error'].includes(f.phase)) return reauthView(f);
    let view;
    try {
      view = await serialize(f, () => f.driver.view());
    } catch (e) {
      // Provider navigation and Playwright timing are not a failure: keep the visible flow
      // waiting and poll again. Only a dead flow is terminal.
      if (e instanceof ProviderError && ['login-timeout', 'login-expired'].includes(e.code)) throw e;
      f.phase = 'waiting';
      return reauthView(f);
    }
    if (f.closed) return reauthView(f);
    if (view.screen === 'password') {
      if (f.passwordSubmitted) {
        if (clockNow() - f.passwordAt > 15000) return reauthFail(f, 'bad-credentials');
        return reauthView(f);
      }
      const user = view.fields.find(x => !x.disabled && (x.autocomplete === 'username' || ['text', 'email', 'tel'].includes(x.type)));
      const pass = view.fields.find(x => !x.disabled && x.type === 'password');
      const button = view.buttons.find(x => !x.disabled && /^(войти|продолжить|подтвердить|далее|sign in|continue|verify)$/i.test(String(x.label || '')));
      if (!user || !pass || !button || !f.credentials) return reauthFail(f, 'reauth-manual');
      const username = f.credentials.username, password = f.credentials.password;
      try {
        await serialize(f, () => f.driver.act({ fields: [{ id: user.id, value: username }, { id: pass.id, value: password }], button: button.id }));
      } catch (e) {
        if (e instanceof ProviderError && ['login-timeout', 'login-expired'].includes(e.code)) throw e;
        // The page can navigate while the password is being typed. Keep the credentials and
        // retry from a fresh view on the next poll.
        f.phase = 'waiting';
        return reauthView(f);
      }
      f.credentials = null;
      f.passwordSubmitted = true; f.passwordAt = clockNow(); f.phase = 'waiting'; f.waitingSince = clockNow();
      return reauthView(f);
    }
    if (view.screen === 'otp') {
      f.phase = 'otp'; f.credentials = null; f.waitingSince = 0;
      f.phoneHint = view.phoneHint || '';
      const fields = view.fields.filter(x => !x.disabled && (x.autocomplete === 'one-time-code' || /код|code|otp|подтвержд/i.test(String(x.label || ''))));
      f.otpLength = fields.length > 1 ? fields.length : (fields[0]?.maxLength >= 4 && fields[0]?.maxLength <= 8 ? fields[0].maxLength : 6);
      return reauthView(f);
    }
    if (view.screen === 'challenge') return reauthFail(f, 'reauth-manual');
    // Waiting for ESIA or the diary. The restored provider session may already work; if so there
    // is no password/OTP step and the person only has to confirm the recovered connection.
    if (f.lastProbe && clockNow() - f.lastProbe < 2500) return reauthView(f);
    f.lastProbe = clockNow();
    if (!f.waitingSince) f.waitingSince = clockNow();
    const pupils = await reauthPupils(f);
    if (pupils) { f.phase = 'ready'; f.credentials = null; return reauthView(f); }
    if (clockNow() - f.waitingSince > 60000) return reauthFail(f, 'reauth-manual');
    f.phase = 'waiting';
    return reauthView(f);
  };
  const startReauth = async (req, res, auth) => {
    if (!secureRequest(req)) { error(res, 'secure-connection-required', 403); return; }
    if (req.method !== 'POST') { error(res, 'not-found', 404); return; }
    if (auth.via !== 'bearer' && (!sameOrigin(req) || !safeEqual(req.headers['x-csrf-token'], csrfFor(auth.token)))) {
      error(res, 'csrf', 403); return;
    }
    const input = await readInput(req);
    const username = typeof input?.username === 'string' ? input.username.trim() : '';
    const password = typeof input?.password === 'string' ? input.password : '';
    if (!username || !password || username.length > 200 || password.length > 200) { error(res, 'bad-input'); return; }
    const conn = db.prepare('SELECT * FROM diary_connections WHERE participant_id=?').get(auth.p.id);
    if (!conn) { error(res, 'not-connected', 409); return; }
    const simulate = input?.simulate === true;
    if (!simulate && !['not-signed-in', 'connection-unreadable'].includes(conn.session_error || '')) {
      sendJson(res, 200, { phase: 'not-needed' }); return;
    }
    const running = reauths.get(auth.p.id);
    if (running && !running.closed) { sendJson(res, 200, reauthView(running)); return; }
    if (!simulate) {
      const recent = (starts.get('reauth:' + auth.p.id) || []).filter(t => t > clockNow() - 15 * 60000);
      if (recent.length >= 3) { error(res, 'rate-limited', 429); return; }
      starts.set('reauth:' + auth.p.id, [...recent, clockNow()]);
    }
    let saved;
    try { saved = vault.open(auth.p.id, conn.vault); }
    catch { error(res, 'connection-unreadable', 409); return; }
    const f = { id: token(), key: 'reauth:' + auth.p.id, kind: 'reauth', participantId: auth.p.id, phase: 'starting',
      created: clockNow(), lastSeen: clockNow(), expires: clockNow() + REAUTH_TTL, driver: null,
      credentials: { username, password }, passwordSubmitted: false, passwordAt: 0, otpLength: 0, phoneHint: '',
      savedPupil: saved?.studentId || '', savedClass: saved?.metadata?.classId || auth.p.class_id,
      lastProbe: 0, waitingSince: 0 };
    limited(f);
    reauths.set(auth.p.id, f);
    // simulate=true is the temporary Settings test button: it ignores the saved provider cookies
    // so the password and OTP screens actually appear. It never changes the database until the
    // person confirms, and it uses the same real reconnection path.
    f.launch = Promise.resolve().then(() => browserFactory(simulate ? undefined : saved?.storage)).then(async driver => {
      f.driver = driver;
      if (f.closed) await driver.close(); else f.phase = 'login';
    }).catch(e => {
      if (f.closed) return;
      f.phase = 'error';
      f.error = e instanceof ProviderError ? e.code : 'browser-unavailable';
      f.credentials = null;
    });
    sendJson(res, 202, reauthView(f));
  };
  const submitReauthOtp = async (f, code) => {
    if (f.phase === 'ready' || f.phase === 'done') return reauthView(f);
    if (f.phase !== 'otp') throw new ProviderError('stale-controls');
    if (!/^[0-9]{4,8}$/.test(code)) throw new ProviderError('bad-input');
    const view = await serialize(f, () => f.driver.view());
    if (view.screen !== 'otp') {
      if (view.screen === 'waiting') {
        const pupils = await reauthPupils(f);
        if (pupils) { f.phase = 'ready'; return reauthView(f); }
      }
      throw new ProviderError('stale-controls');
    }
    const fields = view.fields.filter(x => !x.disabled && (x.autocomplete === 'one-time-code' || /код|code|otp|подтвержд/i.test(String(x.label || ''))));
    if (!fields.length) throw new ProviderError('stale-controls');
    if (fields.length > 1) {
      if (code.length !== fields.length) throw new ProviderError('bad-input');
      await serialize(f, () => f.driver.act({ fields: fields.map((x, i) => ({ id: x.id, value: code[i] })) }));
    } else {
      if (fields[0].maxLength && code.length !== fields[0].maxLength) throw new ProviderError('bad-input');
      await serialize(f, () => f.driver.act({ fields: [{ id: fields[0].id, value: code }] }));
    }
    f.phase = 'ready';
    return reauthView(f);
  };
  const confirmReauth = async (f, auth, today) => {
    if (f.phase !== 'ready') throw new ProviderError('stale-controls');
    const view = await serialize(f, () => f.driver.view());
    if (view.screen === 'otp') {
      const button = view.buttons.find(x => !x.disabled && /^(подтвердить|войти|продолжить|далее|verify|continue)$/i.test(String(x.label || '')));
      if (!button) throw new ProviderError('stale-controls');
      await serialize(f, () => f.driver.act({ button: button.id }));
    }
    let pupils = null;
    const deadline = clockNow() + 60000;
    while (clockNow() < deadline) {
      pupils = await reauthPupils(f);
      if (pupils) break;
      if (f.closed) throw new ProviderError('reauth-expired');
      await new Promise(resolve => setTimeout(resolve, 1200));
    }
    if (!pupils) return reauthFail(f, 'reauth-manual');
    const conn = db.prepare('SELECT * FROM diary_connections WHERE participant_id=?').get(auth.p.id);
    if (!conn) throw new ProviderError('not-connected');
    const saved = vault.open(auth.p.id, conn.vault);
    const task = { cancelled: false, kind: 'reauth', auto: false, saved, storage: null, verified: false, driver: f.driver };
    let out;
    try {
      out = await serialize(f, () => performSync(auth.p, auth.token, conn, task, today, 'full'), 120000);
    } catch (e) {
      if (e instanceof ProviderError && ['not-signed-in', 'stale-controls', 'bad-input'].includes(e.code)) {
        f.phase = 'otp'; f.error = 'bad-code'; f.passwordSubmitted = true; f.passwordAt = clockNow(); f.lastProbe = 0;
        return reauthView(f);
      }
      return reauthFail(f, e instanceof ProviderError ? e.code : 'reauth-manual');
    }
    f.phase = 'done';
    await closeFlow(f);
    return { ...reauthView(f), summary: out.summary };
  };

  async function handle(req, res, url, auth, today) {
    const p = url.pathname;
    if (!p.startsWith('/auth') && !p.startsWith('/api/diary') && p !== '/api/timetable/regular' && p !== '/grades' && p !== '/api/catalogue' && p !== '/api/guest' && p !== '/guest') return false;
    try {
      if (p === '/api/catalogue' && req.method === 'GET') { sendJson(res, 200, { classes: catalogue(db) }); return true; }
      if (p === '/guest' && req.method === 'GET') { sendHtml(res, 200, guestPage({classes:catalogue(db)})); return true; }
      if (p === '/api/timetable/regular' && req.method === 'GET') {
        if (!auth) error(res, 'unauthenticated', 401); else sendJson(res, 200, { regular: regularTimetable(db, auth.p) });
        return true;
      }
      if ((p === '/api/guest' || p === '/guest') && req.method === 'POST') {
        if (!sameOrigin(req)) { error(res, 'csrf', 403); return true; }
        const input = await readInput(req);
        if (!input || (p === '/api/guest' && !String(req.headers['content-type']).includes('application/json'))) { error(res, 'bad-input'); return true; }
        const ip = clientIp(req), recent = (starts.get('guest:' + ip) || []).filter(t => t > clockNow() - 600000);
        if (recent.length >= 30) { error(res, 'rate-limited', 429); return true; }
        starts.set('guest:' + ip, [...recent, clockNow()]);
        const joined = createGuest(db, input);
        if (p === '/guest') { redirect(res, '/day/' + store.defaultDate(db, joined.p, today), { 'set-cookie': cookie('td_session', joined.token, { secure }) }); return true; }
        sendJson(res, 200, { redirect: '/day/' + store.defaultDate(db, joined.p, today) }, { 'set-cookie': cookie('td_session', joined.token, { secure }) }); return true;
      }
      if (p === '/auth' && req.method === 'GET') {
        if (!secureRequest(req)) { sendHtml(res, 403, page('Нужен HTTPS', `<h1>Нужен HTTPS</h1><p>${message('secure-connection-required')}</p>`)); return true; }
        const existing = session(req);
        const resume = existing && !existing.closed && !expired(existing);
        const secret = resume ? owner(req) : token();
        const native = url.searchParams.get('surface') === 'android';
        const lang = url.searchParams.get('lang') === 'en' ? 'en' : 'ru';
        const english = lang === 'en';
        const controls = `<div id="remote-controls" hidden></div>
          <div id="auth-loading" class="auth-loading" role="status"><span class="auth-orbit" aria-hidden="true"></span><h1 id="auth-loading-title">${english ? 'Opening Gosuslugi' : 'Открываем Госуслуги'}</h1><p id="auth-loading-description">${english ? 'Connecting to Gosuslugi…' : 'Подключаемся к Госуслугам…'}</p></div>
          <p id="auth-status" role="status" aria-live="polite"></p><button id="auth-start" class="entry-primary" hidden>${english ? 'Try again' : 'Попробовать снова'}</button>
          <noscript><p>${english ? 'JavaScript is required to sign in. You can <a href="/guest">open the diary without an account</a>.' : 'Для входа нужен JavaScript. Можно <a href="/guest">открыть дневник без аккаунта</a>.'}</p></noscript>`;
        const backLabel = native ? (english ? 'Back' : 'Назад') : (english ? 'Cancel sign-in' : 'Отменить вход');
        const back = `<button type="button" id="auth-cancel" class="auth-cancel ghost">${icon('chevron-left')}${backLabel}</button>`;
        // The Android shell already has its own back control and no room for the web footer.
        const privacy = native ? '' : `<div class="auth-privacy"><p>Вход проходит через сервер Telos.</p><details><summary>Как это работает</summary><div class="auth-privacy-details"><p>Telos открывает Госуслуги в отдельном браузере на своём сервере. Пароль и подтверждённый код передаются Госуслугам для входа и не сохраняются.</p><p>Зашифрованная сессия сохраняется для обновлений. Расписание и задания доступны классу; личные оценки видны только вам.</p></div></details></div>`;
        const inside = native ? `${back}<div class="auth-spacer" aria-hidden="true"></div><div class="auth-flow">${controls}${privacy}</div>` :
          `<div class="auth-card"><div class="esia-wordmark"><img src="/static/brand/gosuslugi.svg" alt="${english ? 'Gosuslugi' : 'Госуслуги'}" width="72" height="80"></div><p class="auth-connection">${english ? 'Connecting to Telos Diary' : 'Подключение к Telos Diary'}</p>${controls}</div>${back}${privacy}`;
        sendHtml(res, 200, page(english ? 'Sign in with Gosuslugi' : 'Войти через Госуслуги', `<section id="hosted-auth" class="auth-layout" data-native="${native}" data-fresh="${!resume}">${inside}</section>`, csrfFor(secret), native ? 'auth-native' : '', lang, native && url.searchParams.get('theme') === 'dark'),
          { 'set-cookie': cookie('td_login', secret, { secure, maxAge: ttlMs / 1000 }) }); return true;
      }
      if (p === '/api/diary/mobile-token' && req.method === 'POST') {
        if (!auth || !secureRequest(req) || !sameOrigin(req) || !safeEqual(req.headers['x-csrf-token'], csrfFor(auth.token))) { error(res, 'csrf', 403); return true; }
        sendJson(res, 200, { token: auth.token, participant: { id: auth.p.id, name: auth.p.name }, class: { id: auth.p.class_id, name: auth.p.class_name } }); return true;
      }
      if (p.startsWith('/auth/')) {
        // WebKit sends Origin:null for a beacon emitted during pagehide.
        // Only this endpoint accepts that case; the owner cookie, body CSRF
        // token and exact flow generation are still mandatory below.
        const opaqueLeave = p === '/auth/leave' && req.method === 'POST' &&
          req.headers.origin === 'null' && req.headers['sec-fetch-site'] !== 'cross-site';
        if (!secureRequest(req) || (!sameOrigin(req) && !opaqueLeave)) { error(res, 'secure-connection-required', 403); return true; }
        const secret = owner(req);
        // sendBeacon cannot set a CSRF header. This one same-origin, form-only
        // endpoint accepts the token in its bounded body and never clears cookies.
        // Its generation check prevents a delayed old pagehide closing a new flow.
        if (p === '/auth/leave' && req.method === 'POST') {
          const input = await readInput(req);
          if (!secret || secret.length > 100 || !safeEqual(input?.csrf, csrfFor(secret))) { error(res, 'csrf', 403); return true; }
          const f = session(req);
          if (f && input?.flowId === f.id) await closeFlow(f);
          sendJson(res, 200, { ok: true }); return true;
        }
        if (!secret || secret.length > 100 || (req.method === 'POST' && !safeEqual(req.headers['x-csrf-token'], csrfFor(secret)))) { error(res, 'csrf', 403); return true; }
        if (p === '/auth/start' && req.method === 'POST') {
          // A slow cleanup must not make a new client wait for a browser that belongs to
          // another sign-in. Closing browsers still count toward the same capacity limit.
          const sweep = reap();
          if (flows.size + reauths.size + syncing.size >= maxBrowsers) await briefCleanup(sweep);
          let old = session(req);
          if (old && (old.closed || old.phase === 'error')) {
            await briefCleanup(closeFlow(old));
            old = session(req);
          }
          if (old) {
            if (old.closed || old.phase === 'error') throw new ProviderError('browser-busy');
            old.lastSeen = clockNow();
            sendJson(res, 200, { flowId: old.id, phase: old.phase }); return true;
          }
          limited();
          const ip = clientIp(req), recent = (starts.get(ip) || []).filter(t => t > clockNow() - 600000);
          if (recent.length >= 10) { error(res, 'rate-limited', 429); return true; }
          starts.set(ip, [...recent, clockNow()]);
          const f = { id: token(), key: sha256(secret), phase: 'starting', created: clockNow(), lastSeen: clockNow(), expires: clockNow() + ttlMs, participantId: auth?.p.id || null };
          flows.set(f.key, f);
          f.launch = Promise.resolve().then(() => browserFactory()).then(async driver => {
            f.driver = driver;
            if (f.closed) await driver.close(); else f.phase = 'login';
          }).catch(e => {
            if (f.closed) return;
            const code = e instanceof ProviderError ? e.code : '';
            f.phase = 'error';
            f.error = ['provider-unavailable', 'provider-forbidden', 'provider-navigation-blocked'].includes(code) ? code : 'browser-unavailable';
          });
          sendJson(res, 202, { flowId: f.id, phase: 'starting' }); return true;
        }
        const f = session(req);
        if (!f || f.closed || expired(f)) { if (f) await closeFlow(f); error(res, 'login-expired', 410); return true; }
        // A flow started while signed in cannot be taken over by another local identity.
        if (f.participantId && f.participantId !== auth?.p.id) { error(res, 'login-owner-changed', 403); return true; }
        f.lastSeen = clockNow();
        if (p === '/auth/status' && req.method === 'GET') {
          const view = await serialize(f, () => state(f));
          if (view.phase === 'error') await closeFlow(f);
          sendJson(res, 200, view); return true;
        }
        if (p === '/auth/frame' && req.method === 'GET') {
          const data = await serialize(f, async () => { if (f.phase !== 'login') throw new ProviderError('frame-unavailable'); return f.driver.frame(); });
          send(res, 200, data, { 'content-type': 'image/jpeg', 'cache-control': 'no-store, private', 'referrer-policy': 'no-referrer' }); return true;
        }
        if (p === '/auth/action' && req.method === 'POST') {
          const input = await readInput(req);
          const view = await serialize(f, async () => {
            if (f.phase !== 'login' || !input) throw new ProviderError('bad-input');
            await f.driver.act(input); f.lastProbe = 0;
            return state(f);
          });
          sendJson(res, 200, view); return true;
        }
        if (p === '/auth/finish' && req.method === 'POST') {
          const input = await readInput(req);
          const out = await serialize(f, async () => {
            if (f.phase !== 'choose') throw new ProviderError('not-signed-in');
            const choice = f.choices.findIndex(p => p.id === input?.pupil);
            if (choice < 0) throw new ProviderError('bad-pupil');
            const pupil = f.pupils[choice], history = await collectDiaryHistory(f.driver.provider, pupil, today);
            const { metadata } = history, groups = history.snapshots.flatMap(s => s.groups);
            // Read and encrypt provider state before making shared-data changes.
            const storage = await f.driver.storage();
            if (f.closed || (auth && !store.authenticate(db, auth.token))) throw new ProviderError('login-expired');
            registerClass(db, metadata, groups);
            const unique = [...new Map(groups.map(g => [g.subject + '\0' + g.group, g])).values()];
            const uniqueGroups = unique.filter(g => unique.filter(x => x.subject === g.subject).length === 1);
            const joined = auth?.p.class_id === metadata.classId ? { token: auth.token, p: auth.p } : createGuest(db, { classId: metadata.classId, name: input?.name, groups: uniqueGroups });
            if (auth?.p.class_id === metadata.classId) {
              for (const g of uniqueGroups) db.prepare('INSERT OR REPLACE INTO memberships(participant_id,subject,group_key) VALUES(?,?,?)').run(joined.p.id, g.subject, g.group);
              joined.p = store.authenticate(db, joined.token);
            }
            const summary = applyDiaryHistory(db, joined.p, history, today);
            const lessonEnds = visibleLessonEnds(joined.p, history);
            // First data refresh: hourly, or at the next real lesson end if that comes sooner.
            const nextSync = nextDiaryRefresh(clockNow(), lessonEnds);
            const encrypted = vault.seal(joined.p.id, { storage, studentId: pupil.id, metadata, grades: history.grades, lessonEnds });
            // A fresh connection was just verified: schedule session renewal and data refresh.
            db.prepare(`INSERT INTO diary_connections(participant_id,vault,updated_at,session_checked_at,session_retry_at,session_error,sync_next_at,sync_retry_at,sync_error)
              VALUES(?,?,?,?,?,'',?,0,'') ON CONFLICT(participant_id) DO UPDATE SET vault=excluded.vault,updated_at=excluded.updated_at,
              session_checked_at=excluded.session_checked_at,session_retry_at=excluded.session_retry_at,session_error='',
              sync_next_at=excluded.sync_next_at,sync_retry_at=0,sync_error=''`)
              .run(joined.p.id, encrypted, clockNow(), clockNow(), nextRenewal(), nextSync);
            // Connecting private grades upgrades the session. Revoke the previous guest token.
            if (auth?.p.id === joined.p.id) {
              joined.token = token();
              db.prepare('UPDATE participants SET token_hash=? WHERE id=?').run(sha256('td3:session:' + joined.token), joined.p.id);
              joined.p = store.authenticate(db, joined.token);
            }
            return { ...joined, summary };
          }, Math.max(operationTimeoutMs, 120000));
          await closeFlow(f);
          sendJson(res, 200, { redirect: '/day/' + store.defaultDate(db, out.p, today), summary: out.summary },
            { 'set-cookie': [cookie('td_session', out.token, { secure }), cookie('td_login', '', { secure, maxAge: 0 })] }); return true;
        }
        if (p === '/auth/cancel' && req.method === 'POST') { await closeFlow(f); sendJson(res, 200, { ok: true }); return true; }
      }
      if (p === '/grades' || p.startsWith('/api/diary')) {
        if (!secureRequest(req)) { error(res, 'secure-connection-required', 403); return true; }
        // The refresh endpoints serve guests a connected:false answer instead of a 401: the apps
        // call them on open and must not show an error before the person has connected a diary.
        if (p === '/api/diary/refresh') { await handleRefresh(req, res, auth); return true; }
        if (!auth) { if (p === '/grades') redirect(res, '/auth'); else error(res, 'unauthenticated', 401); return true; }
        if (p === '/api/diary/reauth/start' && req.method === 'POST') { await startReauth(req, res, auth); return true; }
        if (p === '/api/diary/reauth/status' && req.method === 'GET') {
          const flowId = url.searchParams.get('flowId') || '';
          if (!flowId) { error(res, 'bad-input'); return true; }
          const f = reauthOwned(auth, flowId);
          if (!f) { error(res, 'reauth-expired', 410); return true; }
          f.lastSeen = clockNow();
          if (f.phase === 'starting' && f.driver) f.phase = 'login';
          if (f.phase === 'error') { const out = reauthView(f); await closeFlow(f); sendJson(res, 200, out); return true; }
          sendJson(res, 200, await reauthDrive(f)); return true;
        }
        if (p === '/api/diary/reauth/otp' && req.method === 'POST') {
          if (auth.via !== 'bearer' && (!sameOrigin(req) || !safeEqual(req.headers['x-csrf-token'], csrfFor(auth.token)))) { error(res, 'csrf', 403); return true; }
          const input = await readInput(req);
          const f = reauthOwned(auth, input?.flowId || '');
          if (!f) { error(res, 'reauth-expired', 410); return true; }
          f.lastSeen = clockNow();
          sendJson(res, 200, await submitReauthOtp(f, String(input?.code || ''))); return true;
        }
        if (p === '/api/diary/reauth/confirm' && req.method === 'POST') {
          if (auth.via !== 'bearer' && (!sameOrigin(req) || !safeEqual(req.headers['x-csrf-token'], csrfFor(auth.token)))) { error(res, 'csrf', 403); return true; }
          const input = await readInput(req);
          const f = reauthOwned(auth, input?.flowId || '');
          if (!f) { error(res, 'reauth-expired', 410); return true; }
          f.lastSeen = clockNow();
          sendJson(res, 200, await confirmReauth(f, auth, today)); return true;
        }
        if (p === '/api/diary/reauth/cancel' && req.method === 'POST') {
          if (auth.via !== 'bearer' && (!sameOrigin(req) || !safeEqual(req.headers['x-csrf-token'], csrfFor(auth.token)))) { error(res, 'csrf', 403); return true; }
          const input = await readInput(req);
          const f = reauthOwned(auth, input?.flowId || '');
          if (f) { f.phase = 'cancelled'; f.credentials = null; await closeFlow(f); }
          sendJson(res, 200, { ok: true }); return true;
        }
        if (p === '/api/diary/logout' && req.method === 'POST') {
          if (!sameOrigin(req) || (auth.via !== 'bearer' && !safeEqual(req.headers['x-csrf-token'], csrfFor(auth.token)))) { error(res, 'csrf', 403); return true; }
          await disconnect(auth.p.id); store.revoke(db, auth.p.id);
          sendJson(res, 200, { ok: true }, { 'set-cookie': cookie('td_session', '', { secure, maxAge: 0 }) }); return true;
        }
        const conn = db.prepare('SELECT * FROM diary_connections WHERE participant_id=?').get(auth.p.id);
        if (p === '/api/diary/disconnect' && req.method === 'POST') {
          if (!sameOrigin(req) || !safeEqual(req.headers['x-csrf-token'], csrfFor(auth.token))) { error(res, 'csrf', 403); return true; }
          // Background renewal and automatic refresh may be interrupted; only an explicit manual
          // import keeps the user waiting. Automatic work is cancelled like session maintenance.
          const holder = syncing.get(auth.p.id);
          if (holder && !holder.maintenance && !holder.auto) { error(res, 'request-in-progress', 409); return true; }
          await disconnect(auth.p.id); sendJson(res, 200, { ok: true }); return true;
        }
        if (p === '/api/diary/sync' && req.method === 'POST') {
          if (!sameOrigin(req) || !safeEqual(req.headers['x-csrf-token'], csrfFor(auth.token))) { error(res, 'csrf', 403); return true; }
          if (!conn) { error(res, 'not-connected', 409); return true; }
          if (syncing.has(auth.p.id)) { error(res, 'request-in-progress', 409); return true; }
          if (clockNow() - conn.updated_at < 30000) { error(res, 'sync-too-soon', 429); return true; }
          // The explicit sync is the full-history variant; it shares the worker, the task slot and
          // the compare-and-swap with the automatic refresh instead of duplicating that path.
          limited();
          const task = { cancelled: false, kind: 'data', auto: false, saved: null, storage: null, verified: false, driver: null };
          syncing.set(auth.p.id, task);
          try {
            task.saved = vault.open(auth.p.id, conn.vault);
            task.driver = await browserFactory(task.saved.storage);
            if (task.cancelled) throw new ProviderError('unauthenticated');
            const { summary } = await performSync(auth.p, auth.token, conn, task, today, 'full');
            sendJson(res, 200, { summary });
          } catch (e) {
            await recordSyncFailure(auth.p, auth.token, conn, task, sessionErrorOf(e));
            throw e;
          } finally {
            await task.driver?.close().catch(() => {});
            if (syncing.get(auth.p.id) === task) syncing.delete(auth.p.id);
          }
          return true;
        }
        if ((p === '/api/diary/grades' || p === '/grades') && req.method === 'GET') {
          const saved = conn ? vault.open(auth.p.id, conn.vault) : null;
          // Session health is advisory only: cached grades stay readable while the provider is down.
          const sessionError = conn?.session_error || '', sessionCheckedAt = conn?.session_checked_at || null;
          if (p === '/api/diary/grades') { sendJson(res, 200, { connected: !!saved, updatedAt: conn?.updated_at || null, sessionError, sessionCheckedAt,
            ...(saved?.grades || { marks: saved?.marks || [], from: saved?.from, to: saved?.to }) }); return true; }
          const androidDark = url.searchParams.get('surface') === 'android' && url.searchParams.get('theme') === 'dark';
          sendHtml(res, 200, shell({title:'Оценки',p:auth.p,csrf:csrfFor(auth.token),body:'<section class="grades-page">'+gradesView(saved, conn?.updated_at, url.searchParams, sessionError, androidDark)+'</section>',script:'auth.js',androidDark})); return true;
        }
      }
      error(res, 'not-found', 404); return true;
    } catch (e) {
      // Never log browser errors, request bodies or provider responses: they may contain secrets.
      const code = e instanceof ProviderError ? e.code : 'provider-unavailable';
      error(res, code, code === 'request-in-progress' ? 409 : code === 'browser-busy' ? 429 : code === 'login-timeout' ? 504 : 400); return true;
    }
  }
  async function disconnect(participantId) {
    const task = syncing.get(participantId);
    if (task) { task.cancelled = true; await task.driver?.close().catch(() => {}); }
    db.prepare('DELETE FROM diary_connections WHERE participant_id=?').run(participantId);
    for (const f of [...flows.values(), ...reauths.values()]) if (f.participantId === participantId) await closeFlow(f);
  }
  return { handle, maintain, disconnect, refreshDue, tick, async close() {
    closing = true; clearInterval(timer);
    for (const f of [...flows.values(), ...reauths.values()]) { await closeFlow(f); await f.launch; }
    // Cancel in-flight work first (a pending launch still closes its driver in its own finally),
    // then await every tracked run so no compare-and-swap runs after the database closes.
    const pending = [maintenance, pendingTick];
    for (const task of syncing.values()) { task.cancelled = true; await task.driver?.close().catch(() => {}); }
    for (const p of pending) if (p) await p.catch(() => {});
  } };
}
