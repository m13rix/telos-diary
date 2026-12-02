package com.telos.localoplog.app;

import android.os.Handler;
import android.os.Looper;

import com.telos.localoplog.core.Json;
import com.telos.localoplog.core.Net;

import java.util.Map;
import java.util.concurrent.Executor;

/**
 * Foreground-only client for the server's automatic provider refresh.
 *
 * <p>The server owns the schedule (hourly, lesson ends, and while no app is open), so the phone
 * never needs an AlarmManager, a background service or a wake lock. This helper only asks for one
 * queued refresh per foreground transition and polls the lightweight status while the screen is
 * visible. It never waits for a provider import, never logs out and never writes provider
 * credentials: {@code updatedAt} is the only signal that the cached board or grades are stale.
 *
 * <p>It borrows the activity's single-thread executor instead of owning one, removes every
 * main-thread callback in {@link #stop()}, and ignores results that arrive after the activity is
 * no longer active. All listener calls happen on the main thread.
 */
final class ProviderRefresh {
    interface Listener {
        /** The server has newer provider data than the screen last rendered. */
        void onProviderUpdated(long updatedAt);
    }

    private static final long FAST_MS = 2000L;
    private static final long IDLE_MS = 30000L;

    private final Executor io;
    private final Listener listener;
    private java.util.function.Consumer<Map<String, Object>> statusListener;
    private final Handler main = new Handler(Looper.getMainLooper());
    private final Runnable tick = new Runnable() {
        @Override public void run() { pollStatus(); }
    };

    private String baseUrl = "";
    private String token = "";
    private long baseline;
    private boolean active;
    private boolean busy;
    private boolean queueWanted;

    ProviderRefresh(Executor io, Listener listener) {
        this.io = io;
        this.listener = listener;
    }

    void observeStatus(java.util.function.Consumer<Map<String, Object>> observer) { statusListener = observer; }

    /**
     * Called from onStart, after the cached screen is already visible. The refresh is queued
     * asynchronously so rendering, editors and the offline journal are never blocked.
     */
    void start(String baseUrl, String token) {
        if (baseUrl == null || baseUrl.isEmpty() || token == null || token.isEmpty()) return;
        this.baseUrl = baseUrl;
        this.token = token;
        active = true;
        main.removeCallbacks(tick);
        queueWanted = true;
        runQueue();
        main.postDelayed(tick, FAST_MS);
    }

    /** Record the updatedAt the screen just rendered, so it is not mistaken for a new import. */
    void markRendered(long updatedAt) {
        if (updatedAt > baseline) baseline = updatedAt;
    }

    /** Called from onStop: no polling, no listener calls and no view access after this point. */
    void stop() {
        active = false;
        queueWanted = false;
        main.removeCallbacks(tick);
    }

    private void runQueue() {
        if (!active || !queueWanted || busy) return;
        queueWanted = false;
        busy = true;
        io.execute(() -> {
            Map<String, Object> status = null;
            try {
                Net.Resp r = new Net(baseUrl, token).providerRefresh();
                if (r != null && r.ok()) status = r.json;
            } catch (Exception ignored) {
                // Offline or transient: keep the cache and retry on the next foreground.
            }
            final Map<String, Object> result = status;
            main.post(() -> finish(result, IDLE_MS));
        });
    }

    private void pollStatus() {
        if (!active) return;
        if (busy) {
            main.postDelayed(tick, FAST_MS);
            return;
        }
        busy = true;
        io.execute(() -> {
            Map<String, Object> status = null;
            try {
                Net.Resp r = new Net(baseUrl, token).providerRefreshStatus();
                if (r != null && r.ok()) status = r.json;
            } catch (Exception ignored) {
                // Provider/session refresh failures never sign the person out.
            }
            final Map<String, Object> result = status;
            main.post(() -> finish(result, IDLE_MS));
        });
    }

    private void finish(Map<String, Object> status, long fallbackMs) {
        busy = false;
        if (!active) return;
        if (status != null) consider(status);
        if (statusListener != null) statusListener.accept(status);
        if (queueWanted) {
            runQueue();
            return;
        }
        boolean fast = status != null
                && (Json.bool(status, "syncing", false) || Json.bool(status, "queued", false));
        main.removeCallbacks(tick);
        main.postDelayed(tick, fast ? FAST_MS : fallbackMs);
    }

    private void consider(Map<String, Object> status) {
        long updatedAt = Json.num(status, "updatedAt", 0L);
        if (updatedAt <= 0) return;
        if (baseline <= 0) {
            baseline = updatedAt; // first observation establishes the baseline, no reload
            return;
        }
        if (updatedAt > baseline) {
            baseline = updatedAt;
            if (listener != null) listener.onProviderUpdated(updatedAt);
        }
    }
}
