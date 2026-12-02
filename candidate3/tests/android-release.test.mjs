import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, writeFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { createHash } from 'node:crypto';
import { start, join, req } from './lib.mjs';
import { releaseManifest } from '../src/android-release.mjs';

test('release metadata, public landing, immutable APK and deprecated navigation', async () => {
  const dir = mkdtempSync(path.join(tmpdir(), 'telos-android-release-'));
  const s = await start({ env: { TD_ANDROID_RELEASE_DIR: dir, TD_ANDROID_SOURCE_REPO: 'example/telos-diary' } });
  try {
    const base = s.base;
    assert.equal((await fetch(base + '/android/latest.json')).status, 404);
    assert.match(await (await fetch(base + '/android')).text(), /Релиз ещё не опубликован/u);
    const apk = Buffer.from('synthetic package bytes');
    const sha256 = createHash('sha256').update(apk).digest('hex');
    const meta = {packageName:'com.telos.localoplog', versionCode:65, versionName:'1.2.0', bytes:apk.length, sha256, path:'https://example.invalid/anything'};
    assert.equal(releaseManifest({...meta, versionName:'1.2.0-preview'}), null);
    assert.equal(releaseManifest({...meta, packageName:'other.app'}), null);
    assert.equal(releaseManifest({...meta, versionCode:-1}), null);
    writeFileSync(path.join(dir, 'latest.json'), JSON.stringify(meta));
    assert.equal((await fetch(base + '/android/latest.json')).status, 404, 'no announcement before the package exists');
    writeFileSync(path.join(dir, 'telos-diary-65.apk'), apk);
    const manifest = await fetch(base + '/android/latest.json');
    assert.equal(manifest.status, 200);
    assert.equal(manifest.headers.get('cache-control'), 'no-store');
    const info = await manifest.json();
    assert.equal(info.path, '/android/releases/telos-diary-65.apk');
    const page = await fetch(base + '/android');
    const html = await page.text();
    assert.equal(page.headers.get('set-cookie'), null);
    assert.ok(html.includes('href="' + info.path + '" download') && html.includes(sha256));
    assert.ok(!html.includes('{{DOWNLOAD}}'));
    assert.equal((await fetch(base + '/static/android.css')).status, 200);
    assert.match(html, /Тот самый\s*<br>электронный\s*<br>дневник/u);
    assert.match(html, /by m13rix/);
    assert.ok(html.includes('href="https://github.com/example/telos-diary">Код на GitHub</a>'));
    assert.match(html, /Allow restricted settings/);
    assert.ok(html.includes('https://support.google.com/android/answer/12623953'));
    for (const media of ['diary', 'grades', 'settings', 'code-overview', 'code-settings', 'android-access', 'android-app-info', 'android-permissions-menu']) {
      const image = '/static/android-media/' + media + '.webp';
      assert.ok(html.includes('src="' + image + '"'));
      assert.equal((await fetch(base + image)).headers.get('content-type'), 'image/webp');
    }
    const file = await fetch(base + info.path);
    assert.equal(file.headers.get('content-type'), 'application/vnd.android.package-archive');
    assert.match(file.headers.get('cache-control'), /immutable/);
    assert.deepEqual(Buffer.from(await file.arrayBuffer()), apk);
    const head = await fetch(base + info.path, {method:'HEAD'});
    assert.equal(head.status, 200);
    assert.equal(Number(head.headers.get('content-length')), apk.length);
    assert.equal((await fetch(base + info.path.replace('65','99'))).status, 404);
    assert.equal((await fetch(base + info.path, {method:'POST'})).status, 405);
    const guest = await join(base, '7A-A', 'Release Test');
    for (const route of ['/day/2026-03-08','/timetable']) {
      const p = await req(base, route, {cookie:'td_session=' + guest.token});
      assert.equal(p.status, 200);
      assert.doesNotMatch(p.text, /Обычная неделя|mobile-week-link|weekly-grid/u);
    }
  } finally { s.kill(); await s.waitExit(); rmSync(dir,{recursive:true,force:true}); }
});
