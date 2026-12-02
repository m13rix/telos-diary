import { chromium } from 'playwright';
import { randomBytes } from 'node:crypto';
import { mkdirSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { PORTAL, FederalDiary, ProviderError } from './diary-provider.mjs';

export const allowedProviderUrl = value => {
  try {
    const u = new URL(value);
    return u.protocol === 'https:' && !u.username && !u.password && (!u.port || u.port === '443') &&
      (u.hostname === 'gosuslugi.ru' || u.hostname.endsWith('.gosuslugi.ru') ||
       u.hostname === 'gu-st.ru' || u.hostname.endsWith('.gu-st.ru'));
  } catch { return false; }
};

// This is the same fixed login entrypoint used by the portal's AuthService.
// It can issue a new short-lived access cookie using the existing provider session.
const SESSION_LOGIN = 'https://www.gosuslugi.ru/node-api/login?redirectPage=%2Fschool%2Ffeed';

const plain = value => String(value || '').replace(/<[^>]*>/g, ' ').replace(/\s+/g, ' ').trim();
// Only these two optional ESIA screens may advance without a user action.
// In particular, a generic Continue/Accept/Skip on another page is never clicked.
export function automaticLoginAction(view) {
  if (view.host !== 'esia.gosuslugi.ru' || view.fields.some(f => !f.disabled)) return null;
  const text = plain(view.notice);
  const label = /вход по QR.коду/i.test(text) ? /^Логин и пароль$/i :
    /установите национальный мессенджер|подтверждайте вход через.*MAX|получайте коды подтверждения в чат мессенджера/i.test(text) ? /^Пропустить$/i : null;
  return label ? view.buttons.find(b => !b.disabled && label.test(plain(b.label))) || null : null;
}

// A parser-blocking resource or a slow deferred bundle needn't delay the first
// usable controls. Only wait for a committed provider document; view() observes DOM readiness.
export async function openInteractivePortal(page, { timeoutMs = 45000 } = {}) {
  let response;
  try { response = await page.goto(PORTAL, { waitUntil: 'commit', timeout: timeoutMs }); }
  catch { throw new ProviderError('provider-unavailable'); }
  if (!response) throw new ProviderError('provider-unavailable');
  if (!allowedProviderUrl(response.url())) throw new ProviderError('provider-navigation-blocked');
  if (response.status() === 403 || response.status() === 429) throw new ProviderError('provider-forbidden');
  if (response.status() >= 400) throw new ProviderError('provider-unavailable');
}

const viewOrigin = url => {
  if (url === 'about:blank') throw new ProviderError('provider-loading');
  if (url.startsWith('chrome-error:')) throw new ProviderError('provider-unavailable');
  if (!allowedProviderUrl(url)) throw new ProviderError('provider-navigation-blocked');
  return new URL(url).origin;
};

export async function launchHostedBrowser(storageState) {
  // A distinct process and temporary profile for every login/sync. No shared Chrome profile.
  // The OS sandbox stays enabled by default. Never expose the debugging endpoint.
  const root = process.env.TD_BROWSER_TMP || path.join(tmpdir(), 'telos-diary-browsers');
  mkdirSync(root, { recursive: true, mode: 0o700 });
  const dir = mkdtempSync(path.join(root, 'login-'));
  let browser;
  try {
    const executablePath = process.env.TD_CHROME;
    browser = await chromium.launch({ headless: true, channel: 'chromium', chromiumSandbox: process.env.TD_BROWSER_SANDBOX !== '0',
      ...(executablePath ? { executablePath } : {}),
      args: ['--disable-dev-shm-usage', '--disable-breakpad', '--disable-crash-reporter',
        '--force-webrtc-ip-handling-policy=disable_non_proxied_udp'],
      env: { PATH: process.env.PATH, HOME: dir, TMPDIR: dir, LANG: 'ru_RU.UTF-8' }, timeout: 30000 });
    const version = browser.version();
    const context = await browser.newContext({ storageState, viewport: { width: 420, height: 760 },
      userAgent: `Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/${version} Safari/537.36`,
      locale: 'ru-RU', timezoneId: 'Europe/Moscow', serviceWorkers: 'block', acceptDownloads: false });
    await context.route('**/*', route => allowedProviderUrl(route.request().url()) ? route.continue() : route.abort());
    await context.routeWebSocket('**/*', ws => ws.close());
    const page = await context.newPage();
    context.on('page', popup => { if (popup !== page) popup.close().catch(() => {}); });
    page.on('dialog', dialog => dialog.dismiss().catch(() => {}));
    page.setDefaultTimeout(10000);
    const driver = new BrowserDriver(page, context, async () => {
      await browser.close().catch(() => {}); rmSync(dir, { recursive: true, force: true });
    }, { restoreSession: !!storageState });
    // API reads keep portal access busy, not the separate ESIA SSO session. Visit SSO on
    // every restored check, rather than waiting two hours for acc_t to approach expiry.
    // Restored preparation runs on the first provider request, after the worker owns
    // this driver, so it can save rotated state on failure as well as success.
    if (!storageState) await openInteractivePortal(page);
    return driver;
  } catch (e) {
    await browser?.close().catch(() => {}); rmSync(dir, { recursive: true, force: true });
    throw e instanceof ProviderError ? e : new ProviderError('browser-unavailable');
  }
}

export class BrowserDriver {
  constructor(page, context, close, { restoreSession = false, recoveryTimeoutMs = 20000 } = {}) {
    this.page = page; this.context = context;
    let closing;
    this.close = () => closing ||= Promise.resolve().then(close);
    this.recoveryTimeoutMs = recoveryTimeoutMs;
    let preparation;
    this.provider = new FederalDiary(page, {
      prepareSession: restoreSession ? () => preparation ||= this.recoverSession('maintenance') : undefined,
      recoverSession: restoreSession ? code => this.recoverSession(code) : undefined,
    });
    this.controls = new Map(); this.serial = Promise.resolve();
    this.tag = 'td' + randomBytes(10).toString('hex');
    this.automaticAttempts = new Set();
  }
  async recoverSession(code = 'not-signed-in') {
    // A proactive renewal is not an API rejection. Keep unexpired access as a fallback
    // until the provider issues a replacement; never fall back to a token rejected by 401.
    const access = code === 'maintenance' ? (await this.context.cookies(PORTAL)).filter(c =>
      c.name === 'acc_t' && (c.expires === -1 || c.expires * 1000 > Date.now())) : [];
    const renew = code !== 'provider-forbidden';
    if (renew) await this.context.clearCookies({ name: 'acc_t' });
    try {
      await this.page.goto(renew ? SESSION_LOGIN : PORTAL, { waitUntil: 'domcontentloaded', timeout: 45000 });
      await this.waitForSession();
    } catch (e) {
      if (!access.length) throw e instanceof ProviderError ? e : new ProviderError('provider-unavailable');
      // SSO may be unavailable or demand interaction while portal access still works.
      // Restore the exact provider-issued cookie, then prove it works before claiming success.
      // A redirect can rotate access before a later API/network failure. Never replace
      // that newer provider-issued token with the pre-renewal snapshot.
      const rotated = (await this.context.cookies(PORTAL)).some(c => c.name === 'acc_t' &&
        (c.expires === -1 || c.expires * 1000 > Date.now()));
      if (!rotated) await this.context.addCookies(access);
      try {
        await this.page.goto(PORTAL, { waitUntil: 'domcontentloaded', timeout: 45000 });
        await this.waitForSession();
      } catch (fallback) {
        throw fallback instanceof ProviderError ? fallback : new ProviderError('provider-unavailable');
      }
    }
  }
  async waitForSession() {
    // DOMContentLoaded alone is not auth readiness: the SPA may still be following SSO.
    const probe = new FederalDiary(this.page), deadline = Date.now() + this.recoveryTimeoutMs;
    let needsUser = false;
    while (Date.now() < deadline) {
      try { await probe.pupils(); return; }
      catch (e) {
        if (e.code === 'no-pupils') return;
        if (!['not-signed-in', 'provider-unavailable', 'provider-forbidden'].includes(e.code)) throw e;
        needsUser = false;
        if (new URL(this.page.url()).hostname === 'esia.gosuslugi.ru') {
          // Use only the same narrowly allowed optional screens as interactive login.
          // No password/OTP submission, generic Continue or account/security changes.
          try {
            const view = await this.readView(), button = automaticLoginAction(view);
            if (button && !this.automaticAttempts.has(button.id)) {
              this.automaticAttempts.add(button.id);
              await this.act({ button: button.id });
            }
            needsUser = view.fields.some(f => !f.disabled && (f.type === 'password' ||
              ['one-time-code', 'username'].includes(f.autocomplete)));
          } catch (viewError) {
            if (viewError.code !== 'provider-loading') throw viewError;
          }
        }
        // Give automatic device/SSO startup the full bounded grace period, even if
        // it briefly paints a password form. Never submit that form automatically.
      }
      await new Promise(resolve => setTimeout(resolve, 500));
    }
    // An unfinished redirect, network failure or anti-bot page is not proof of expiry.
    throw new ProviderError(needsUser ? 'not-signed-in' : 'provider-unavailable');
  }
  async view() {
    let data = await this.readView();
    for (let i = 0; i < 2; i++) {
      const button = automaticLoginAction(data);
      if (!button || this.automaticAttempts.has(button.id)) break;
      this.automaticAttempts.add(button.id);
      await this.act({ button: button.id });
      data = await this.readView();
    }
    const usable = data.fields.filter(f => !f.disabled && !['checkbox', 'radio', 'select'].includes(f.type));
    const otp = usable.some(f => f.autocomplete === 'one-time-code' || /код подтверждения|одноразов|verification code/i.test(plain(f.label)));
    data.screen = usable.some(f => f.type === 'password') && !otp ? 'password' : otp ? 'otp' : usable.length ? 'challenge' : 'waiting';
    const permitted = /^(войти|продолжить|подтвердить|далее|назад|получить новый код|отправить код повторно|логин и пароль|пропустить|sign in|continue|verify)$/i;
    data.buttons = data.buttons.filter(b => permitted.test(plain(b.label)) &&
      (!/^(логин и пароль|пропустить)$/i.test(plain(b.label)) || automaticLoginAction(data)?.id === b.id));
    this.controls = new Map([...data.fields, ...data.buttons].map(c => [c.id, c]));
    return data;
  }
  async readView() {
    const origin = viewOrigin(this.page.url());
    // Only labels/control metadata cross the bridge. No cookies, HTML, hidden fields or values.
    let data;
    try { data = await this.page.evaluate(({ tag, origin }) => {
      // Evaluation can start after a navigation. Check the actual execution origin
      // before inspecting the DOM, and wait rather than reading a not-yet-parsed body.
      if (location.origin !== origin || !document.body) return null;
      const visible = e => { const r = e.getBoundingClientRect(), s = getComputedStyle(e); return r.width > 0 && r.height > 0 && s.visibility !== 'hidden' && s.display !== 'none'; };
      const label = e => (e.labels?.[0]?.innerText || e.getAttribute('aria-label') || e.getAttribute('placeholder') || e.innerText || (['submit', 'button'].includes(e.type) ? e.getAttribute('value') : '') || '').trim().slice(0, 160);
      const inputs = [...document.querySelectorAll('input:not([type=hidden]):not([type=submit]):not([type=button]),textarea,select')].filter(visible).slice(0, 20);
      const buttons = [...document.querySelectorAll('button,input[type=submit],input[type=button],a,[role=button]')].filter(visible).filter(e => label(e)).slice(0, 35);
      const describe = (e, kind) => {
        if (!e.hasAttribute('data-' + tag)) e.setAttribute('data-' + tag, crypto.randomUUID());
        const type = e.type || (e.tagName === 'SELECT' ? 'select' : 'text');
        return { id: e.getAttribute('data-' + tag), kind, label: label(e), type,
          autocomplete: e.autocomplete || '', disabled: Boolean(e.disabled), maxLength: e.maxLength || null,
          ...(type === 'checkbox' || type === 'radio' ? { checked: e.checked } : {}),
          ...(e.tagName === 'SELECT' ? { options: [...e.options].map(o => ({ value: o.value, label: o.text })).slice(0, 200) } : {}) };
      };
      const text = document.body.innerText || '';
      const phone = (text.match(/\+7[\d\s*()-]{5,}/) || [])[0]?.trim() || '';
      return { fields: inputs.map(e => describe(e, 'field')), buttons: buttons.map(e => describe(e, 'button')),
        phoneHint: phone.includes('*') ? phone.slice(0, 40) : '',
        resendAfter: (text.match(/получить новый код через\s*:?\s*(\d{1,2}:\d{2})/i) || [])[1] || '',
        notice: inputs.length ? '' : (document.body.innerText || '').slice(0, 1000),
        message: (document.querySelector('[role=alert],.error-message,.error-text,.error')?.innerText || '').slice(0, 500) };
    }, { tag: this.tag, origin }); }
    catch (e) {
      if (/Execution context was destroyed|Cannot find context with specified id/i.test(String(e?.message))) throw new ProviderError('provider-loading');
      throw e;
    }
    if (viewOrigin(this.page.url()) !== origin || !data) throw new ProviderError('provider-loading');
    this.controls = new Map([...data.fields, ...data.buttons].map(c => [c.id, c]));
    return { ...data, host: new URL(origin).hostname };
  }
  async act(input) {
    const fields = input.fields ?? [];
    if (!Array.isArray(fields) || fields.length > 20) throw new ProviderError('bad-input');
    for (const field of fields) {
      const meta = this.controls.get(field.id);
      if (!meta || meta.kind !== 'field' || typeof field.value !== 'string' || field.value.length > 2000) throw new ProviderError('stale-controls');
      const locator = this.page.locator('[data-' + this.tag + '="' + meta.id + '"]');
      if (meta.type === 'checkbox' || meta.type === 'radio') await locator.setChecked(field.value === 'true');
      else if (meta.type === 'select') await locator.selectOption(field.value);
      else await locator.fill(field.value);
    }
    if (input.button) {
      const meta = this.controls.get(input.button);
      if (!meta || meta.kind !== 'button') throw new ProviderError('stale-controls');
      await this.page.locator('[data-' + this.tag + '="' + meta.id + '"]').click({ timeout: 10000 });
    } else if (input.point) {
      const { x, y } = input.point;
      if (![x, y].every(Number.isFinite) || x < 0 || y < 0 || x > 420 || y > 760) throw new ProviderError('bad-input');
      await this.page.mouse.click(x, y);
    }
  }
  async frame() {
    const origin = viewOrigin(this.page.url());
    let navigated = false;
    const markNavigation = frame => { if (frame === this.page.mainFrame()) navigated = true; };
    this.page.on('framenavigated', markNavigation);
    try {
      const image = await this.page.screenshot({ type: 'jpeg', quality: 65, timeout: 5000 });
      // Never return pixels captured across a main-frame navigation.
      if (viewOrigin(this.page.url()) !== origin || navigated) throw new ProviderError('provider-loading');
      return image;
    } finally { this.page.off('framenavigated', markNavigation); }
  }
  async storage() {
    const state = await this.context.storageState({ indexedDB: true });
    // Preserve provider-issued device/session state, not just short-lived access cookies.
    // This is encrypted by Vault; never expose it in the public API or change cookie lifetimes.
    // Form fields, passwords/OTPs, page snapshots and unrelated origins are not captured.
    state.cookies = state.cookies.filter(c => allowedProviderUrl('https://' + c.domain.replace(/^\./, '') + '/'));
    state.origins = state.origins.filter(o => allowedProviderUrl(o.origin));
    return state;
  }
}
