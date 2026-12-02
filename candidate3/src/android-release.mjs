import { open, readFile, stat } from 'node:fs/promises';
import path from 'node:path';
import { esc } from './util.mjs';
import { send, sendHtml, sendJson, SECURITY_HEADERS } from './http.mjs';

const apkPath = code => '/android/releases/telos-diary-' + code + '.apk';
const MAX_BYTES = 32 * 1024 * 1024;
const site = new URL('../public/android.html', import.meta.url);
const dir = () => process.env.TD_ANDROID_RELEASE_DIR || '/var/lib/telos-diary/android-release';
export const PACKAGE = 'com.telos.localoplog';

export function releaseManifest(meta) {
  if (!meta || meta.packageName !== PACKAGE || !Number.isInteger(meta.versionCode) || meta.versionCode < 1 || meta.versionCode > 2100000000 ||
    typeof meta.versionName !== 'string' || !/^\d+\.\d+\.\d+$/.test(meta.versionName) || typeof meta.sha256 !== 'string' || !/^[a-f0-9]{64}$/.test(meta.sha256) ||
    !Number.isInteger(meta.bytes) || meta.bytes <= 0 || meta.bytes > MAX_BYTES) return null;
  return { packageName: PACKAGE, versionCode: meta.versionCode, versionName: meta.versionName,
    sha256: meta.sha256, bytes: meta.bytes, path: apkPath(meta.versionCode) };
}

async function current() {
  try {
    const m = releaseManifest(JSON.parse(await readFile(path.join(dir(), 'latest.json'), 'utf8')));
    if (!m) return null;
    const file = await stat(path.join(dir(), path.basename(m.path)));
    return file.isFile() && file.size === m.bytes ? m : null;
  } catch { return null; }
}

export async function androidRelease(req, res, url) {
  const route = url.pathname;
  const file = /^\/android\/releases\/telos-diary-([1-9][0-9]{0,9})\.apk$/.exec(route);
  if (route !== '/android' && route !== '/android/' && route !== '/android/latest.json' && !file) return false;
  if (req.method !== 'GET' && req.method !== 'HEAD') { send(res, 405, 'Method not allowed', {allow:'GET, HEAD'}); return true; }
  if (file) {
    let handle;
    try {
      handle = await open(path.join(dir(), 'telos-diary-' + file[1] + '.apk'), 'r');
      const st = await handle.stat();
      if (!st.isFile() || st.size < 1 || st.size > MAX_BYTES) throw Error('unavailable');
      res.writeHead(200, { ...SECURITY_HEADERS, 'content-type': 'application/vnd.android.package-archive', 'content-length': st.size,
        'content-disposition': 'attachment; filename="telos-diary-' + file[1] + '.apk"', 'cache-control': 'public, max-age=31536000, immutable' });
      if (req.method === 'HEAD') { await handle.close(); res.end(); }
      else {
        const stream = handle.createReadStream();
        res.on('close', () => stream.destroy());
        stream.on('error', () => res.destroy());
        stream.pipe(res);
      }
    } catch { await handle?.close().catch(() => {}); if (!res.headersSent) send(res, 404, 'Release not found.'); else res.destroy(); }
    return true;
  }
  const m = await current();
  if (route.endsWith('.json')) {
    if (m) sendJson(res, 200, m);
    else sendJson(res, 404, {error:'release-unavailable'});
  } else {
    const html = await readFile(site, 'utf8');
    const download = m
      ? '<a class="download" href="' + m.path + '" download><svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.7" aria-hidden="true"><path d="M12 3v12m-5-5 5 5 5-5M4 16v5h16v-5"/></svg>Скачать APK</a>'
      : '<span class="download unavailable">Релиз ещё не опубликован</span>';
    const facts = m ? 'Версия ' + esc(m.versionName) + ' • ' + new Intl.NumberFormat('ru', {maximumFractionDigits:1}).format(m.bytes / 1048576) + ' МБ • Android 7.0+' : 'Android 7.0 и новее';
    const repo = process.env.TD_ANDROID_SOURCE_REPO || '';
    const source = /^[a-zA-Z0-9-]+\/[a-zA-Z0-9_.-]+$/.test(repo)
      ? '<a class="source-preview" href="https://github.com/' + esc(repo) + '">Код на GitHub</a>' : '';
    sendHtml(res, 200, html.replaceAll('{{DOWNLOAD}}', download).replace('{{SOURCE_LINK}}', source)
      .replaceAll('{{FACTS}}', facts).replace('{{SHA256}}', m?.sha256 || '—'));
  }
  return true;
}
