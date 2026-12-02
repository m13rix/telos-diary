package com.telos.localoplog.app;

import android.app.Activity;
import android.content.Intent;
import android.content.pm.PackageInfo;
import android.content.pm.PackageManager;
import android.net.Uri;
import android.os.Build;
import android.os.Handler;
import android.os.Looper;
import android.os.SystemClock;
import androidx.core.content.FileProvider;
import com.telos.localoplog.core.Json;
import java.io.ByteArrayOutputStream;
import java.io.File;
import java.io.FileOutputStream;
import java.io.IOException;
import java.io.InputStream;
import java.io.OutputStream;
import java.net.HttpURLConnection;
import java.net.URL;
import java.nio.charset.StandardCharsets;
import java.security.MessageDigest;
import java.util.Arrays;
import java.util.Map;
import java.util.concurrent.Executors;
import java.util.concurrent.ExecutorService;

/** A public, cookieless check; download and system installation are always user-initiated. */
final class AppUpdates {
    private static final String ORIGIN = "https://diary.telos-spark.com";
    private static final String TYPE = "application/vnd.android.package-archive";
    private static final long MAX = 32 * 1024 * 1024, INTERVAL = 6 * 60 * 60 * 1000L;
    private static final ExecutorService IO = Executors.newSingleThreadExecutor();
    private static final Handler MAIN = new Handler(Looper.getMainLooper());
    private final DayActivity host;
    private long checkedAt = -INTERVAL;
    private boolean checking, downloading, failed;
    private Release available;

    AppUpdates(DayActivity host) { this.host = host; }
    boolean supported() { return !BuildConfig.DEBUG && BuildConfig.DEFAULT_BASE_URL.equals(ORIGIN); }
    boolean busy() { return checking || downloading; }
    boolean failed() { return failed; }
    String version() { return available == null ? "" : available.name; }

    private static final class Release {
        final long code, bytes;
        final String name, hash, path;
        Release(Map<String, Object> m, String pkg) throws IOException {
            code = Json.num(m, "versionCode", 0); bytes = Json.num(m, "bytes", 0);
            name = Json.str(m, "versionName", ""); hash = Json.str(m, "sha256", ""); path = Json.str(m, "path", "");
            if (code < 1 || code > 2100000000L || bytes <= 0 || bytes > MAX || !name.matches("[0-9]+[.][0-9]+[.][0-9]+") ||
                    !pkg.equals(Json.str(m, "packageName", "")) || !hash.matches("[a-f0-9]{64}") ||
                    !path.equals("/android/releases/telos-diary-" + code + ".apk")) throw new IOException("invalid release");
        }
    }

    void check(boolean manual) {
        if (!supported() || busy() || !manual && SystemClock.elapsedRealtime() - checkedAt < INTERVAL) return;
        checking = true; failed = false; changed();
        IO.execute(() -> {
            Release found = null;
            try {
                ByteArrayOutputStream body = new ByteArrayOutputStream();
                read("/android/latest.json", body, null, 8192, "application/json");
                found = new Release(Json.obj(Json.parse(body.toString(StandardCharsets.UTF_8.name()))), host.getPackageName());
            } catch (Exception ignored) { /* Availability cannot affect diary startup. */ }
            Release manifest = found;
            MAIN.post(() -> {
                checking = false; failed = manifest == null;
                if (manifest != null) {
                    checkedAt = SystemClock.elapsedRealtime();
                    available = manifest.code > BuildConfig.VERSION_CODE ? manifest : null;
                } else available = null;
                changed();
            });
        });
    }

    void openSite() { open(new Intent(Intent.ACTION_VIEW, Uri.parse(ORIGIN + "/android"))); }

    void install() {
        Release release = available;
        if (release == null || busy()) return;
        if (Build.VERSION.SDK_INT >= 26 && !host.getPackageManager().canRequestPackageInstalls()) {
            // Let users choose the official download page instead of changing device permissions for them.
            new android.app.AlertDialog.Builder(host)
                    .setMessage(host.updatesText("Android needs your permission to install updates from Telos. You can also download the APK from the site.",
                            "Android требует разрешение на установку обновлений из Telos. Можно также скачать APK с сайта."))
                    .setNeutralButton(host.updatesText("Download page", "Страница загрузки"), (d, w) -> openSite())
                    .setNegativeButton(android.R.string.cancel, null)
                    .setPositiveButton(host.updatesText("Open settings", "Открыть настройки"), (d, w) -> open(new Intent(
                            android.provider.Settings.ACTION_MANAGE_UNKNOWN_APP_SOURCES, Uri.parse("package:" + host.getPackageName())))).show();
            return;
        }
        downloading = true; failed = false; changed();
        IO.execute(() -> {
            File apk = null;
            try { apk = fetchVerified(release); } catch (Exception ignored) { /* Keep the installed version. */ }
            File result = apk;
            MAIN.post(() -> {
                downloading = false; failed = result == null;
                changed();
                if (result != null && host.updatesVisible()) {
                    Uri uri = FileProvider.getUriForFile(host, host.getPackageName() + ".fileprovider", result);
                    open(new Intent(Intent.ACTION_VIEW).setDataAndType(uri, TYPE).addFlags(Intent.FLAG_GRANT_READ_URI_PERMISSION));
                }
            });
        });
    }

    @SuppressWarnings("deprecation")
    private File fetchVerified(Release release) throws Exception {
        File dir = new File(host.getCacheDir(), "updates");
        if (!dir.mkdirs() && !dir.isDirectory()) throw new IOException("cache inaccessible");
        File target = File.createTempFile("telos-", ".apk", dir);
        try {
            MessageDigest digest = MessageDigest.getInstance("SHA-256");
            long size;
            try (FileOutputStream stream = new FileOutputStream(target)) {
                size = read(release.path, stream, digest, release.bytes, TYPE);
            }
            StringBuilder hash = new StringBuilder();
            for (byte b : digest.digest()) hash.append(Character.forDigit((b & 255) >>> 4, 16)).append(Character.forDigit(b & 15, 16));
            if (size != release.bytes || !release.hash.contentEquals(hash)) throw new IOException("download integrity");
            PackageManager pm = host.getPackageManager();
            int flags = Build.VERSION.SDK_INT >= 28 ? PackageManager.GET_SIGNING_CERTIFICATES : PackageManager.GET_SIGNATURES;
            PackageInfo incoming = pm.getPackageArchiveInfo(target.getAbsolutePath(), flags);
            PackageInfo installed = pm.getPackageInfo(host.getPackageName(), flags);
            if (incoming == null || !installed.packageName.equals(incoming.packageName) || !release.name.equals(incoming.versionName) ||
                    (Build.VERSION.SDK_INT >= 28 ? incoming.getLongVersionCode() : incoming.versionCode) != release.code) throw new IOException("wrong package");
            android.content.pm.Signature[] installedSigners = Build.VERSION.SDK_INT >= 28
                    ? installed.signingInfo.getApkContentsSigners() : installed.signatures;
            android.content.pm.Signature[] incomingSigners = Build.VERSION.SDK_INT >= 28 && incoming.signingInfo != null
                    ? incoming.signingInfo.getApkContentsSigners() : incoming.signatures;
            if (installedSigners == null || installedSigners.length == 0 || !Arrays.equals(installedSigners, incomingSigners)) throw new IOException("wrong signer");
            // Remove older cached updates, but retain the one the package installer is about to read.
            File[] old = dir.listFiles((d, n) -> n.startsWith("telos-") && n.endsWith(".apk"));
            if (old != null) for (File f : old) if (!f.equals(target)) f.delete();
            return target;
        } catch (Exception e) { target.delete(); throw e; }
    }

    private static long read(String path, OutputStream out, MessageDigest digest, long limit, String mime) throws IOException {
        HttpURLConnection conn = (HttpURLConnection) new URL(ORIGIN + path).openConnection();
        conn.setConnectTimeout(6000); conn.setReadTimeout(6000); conn.setInstanceFollowRedirects(false);
        try {
            conn.setRequestProperty("Accept", mime); conn.setRequestProperty("Accept-Encoding", "identity");
            if (conn.getResponseCode() != 200 || conn.getContentType() == null || !conn.getContentType().split(";", 2)[0].trim().equals(mime)) throw new IOException("unexpected response");
            long reported = conn.getContentLengthLong();
            if (reported > limit) throw new IOException("response too large");
            long total = 0, deadline = SystemClock.elapsedRealtime() + 45000;
            try (InputStream in = conn.getInputStream()) {
                byte[] buf = new byte[16384]; int n;
                while ((n = in.read(buf)) != -1) {
                    total += n;
                    if (total > limit || SystemClock.elapsedRealtime() > deadline) throw new IOException("download limit");
                    out.write(buf, 0, n);
                    if (digest != null) digest.update(buf, 0, n);
                }
            }
            return total;
        } finally { conn.disconnect(); }
    }

    private void changed() { if (!host.isDestroyed()) host.appUpdatesChanged(); }
    private void open(Intent intent) {
        if (!host.updatesVisible()) return;
        try { host.startActivity(intent); }
        catch (android.content.ActivityNotFoundException | SecurityException e) { failed = true; changed(); }
    }
}
