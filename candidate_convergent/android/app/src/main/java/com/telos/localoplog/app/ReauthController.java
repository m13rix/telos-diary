package com.telos.localoplog.app;

import android.content.Context;
import android.os.Handler;
import android.util.Log;

import com.telos.localoplog.core.Engine;
import com.telos.localoplog.core.Json;
import com.telos.localoplog.core.Net;

import java.util.Map;
import java.util.concurrent.Executor;

/**
 * Visible-app-only automatic reconnection.
 *
 * <p>It never runs from a background service. {@link DayActivity} calls {@link #status(Map)} only
 * while the screen is started, and {@link #stop()} cancels the server flow and disarms the
 * notification helper when the app leaves the foreground. The person still confirms the recovered
 * connection; the OTP is filled into the provider form but never submitted by itself.
 */
final class ReauthController {
    interface Ui {
        void onReauth(State state);
        void onReauthSynced();
        void onReauthManual();
        void onReauthSetup();
    }

    static final class State {
        final String phase, title, body, primary, secondary;
        final boolean progress;
        final Runnable primaryAction, secondaryAction;
        State(String phase, String title, String body, boolean progress,
              String primary, Runnable primaryAction, String secondary, Runnable secondaryAction) {
            this.phase = phase; this.title = title; this.body = body; this.progress = progress;
            this.primary = primary; this.primaryAction = primaryAction;
            this.secondary = secondary; this.secondaryAction = secondaryAction;
        }
        static State hidden() { return new State("hidden", "", "", false, null, null, null, null); }
    }

    private static final long POLL_MS = 1500L;
    private final Context context;
    private final Prefs prefs;
    private final SavedCredentials saved;
    private final Executor io;
    private final Handler main;
    private final Ui ui;

    private boolean stopped, dismissed, busy;
    private String flowId, phase = "hidden", error = "";
    private String phoneHint = "";
    private int otpLength;
    private OtpCodes.Sink otpSink;
    private final Runnable poll = this::pollNow;
    private int pollFailures;
    private boolean simulate;
    private String pendingOtp, lastOtp;
    private int confirmRetries;

    ReauthController(Context context, Prefs prefs, SavedCredentials saved, Executor io, Handler main, Ui ui) {
        this.context = context; this.prefs = prefs; this.saved = saved; this.io = io; this.main = main; this.ui = ui;
    }

    boolean active() { return flowId != null || "starting".equals(phase) || "waiting".equals(phase) || "otp".equals(phase) || "ready".equals(phase) || "confirming".equals(phase); }

    /** Called from the foreground provider status poll. A null status is offline, never expiry. */
    void status(Map<String, Object> status) {
        if (stopped || status == null) return;
        if (!Json.bool(status, "connected", false)) { hide(); return; }
        String sessionError = Json.str(status, "sessionError", "");
        boolean expired = "not-signed-in".equals(sessionError) || "connection-unreadable".equals(sessionError);
        if (!expired) {
            // The test button intentionally reconnects a healthy session; keep its card visible.
            if (simulate && !"hidden".equals(phase)) return;
            // Maintenance may have recovered the session while the app was open.
            if (!"ready".equals(phase) && !"confirming".equals(phase)) { cancelQuietly(); hide(); }
            return;
        }
        if (!saved.auto() || dismissed || active()) return;
        if (!saved.has()) { ui.onReauth(new State("setup",
                tr("Gosuslugi session expired", "Сессия Госуслуг истекла"),
                tr("Save your sign-in details on this phone to reconnect automatically next time.",
                        "Сохраните данные входа на этом телефоне, чтобы подключаться автоматически."),
                false, tr("Set up", "Настроить"), ui::onReauthSetup,
                tr("Sign in manually", "Войти вручную"), ui::onReauthManual)); return; }
        start(false);
    }

    void start(boolean testMode) {
        if (busy || active() || stopped) return;
        SavedCredentials.Credentials c = saved.load();
        if (c == null) {
            dismissed = false;
            ui.onReauth(new State("setup",
                    tr("Gosuslugi session expired", "Сессия Госуслуг истекла"),
                    tr("Save your sign-in details on this phone to reconnect automatically next time.",
                            "Сохраните данные входа на этом телефоне, чтобы подключаться автоматически."),
                    false, tr("Set up", "Настроить"), ui::onReauthSetup,
                    tr("Sign in manually", "Войти вручную"), ui::onReauthManual));
            return;
        }
        Engine.Session s = prefs.session();
        busy = true; simulate = testMode; phase = "starting"; flowId = null; error = ""; pollFailures = 0; confirmRetries = 0;
        ui.onReauth(new State("starting",
                tr("Reconnecting to Gosuslugi", "Подключаемся к Госуслугам"),
                tr("Signing in with the details saved on this phone…", "Входим с сохранёнными данными на этом телефоне…"),
                true, null, null, tr("Cancel", "Отмена"), this::cancel));
        io.execute(() -> {
            try {
                Net.Resp r = new Net(s.baseUrl, s.token, 30000).reauthStart(c.username, c.password, testMode);
                final Net.Resp response = r;
                main.post(() -> handleStart(response));
            } catch (Exception e) {
                main.post(() -> fail(tr("Couldn’t reach the server. Check your connection.", "Не удалось связаться с сервером. Проверьте подключение."), true));
            }
        });
    }

    void confirm() {
        if (busy || !"ready".equals(phase) || flowId == null) return;
        Engine.Session s = prefs.session();
        busy = true; phase = "confirming";
        ui.onReauth(new State("confirming",
                tr("Finishing sign-in", "Завершаем вход"),
                tr("Confirming the code and loading your diary…", "Подтверждаем код и загружаем дневник…"),
                true, null, null, tr("Cancel", "Отмена"), this::cancel));
        io.execute(() -> {
            try {
                Net.Resp r = new Net(s.baseUrl, s.token, 120000).reauthConfirm(flowId);
                final Net.Resp response = r;
                main.post(() -> handleConfirm(response));
            } catch (Exception e) {
                main.post(() -> fail(tr("The connection dropped while finishing sign-in. Try again.", "Связь прервалась при завершении входа. Попробуйте ещё раз."), true));
            }
        });
    }

    void cancel() {
        dismissed = true;
        cancelQuietly();
        hide();
    }

    /** Called from onStop: no flow, no notification access and no polling after this point. */
    void stop() {
        stopped = true;
        main.removeCallbacks(poll);
        cancelQuietly();
        hide();
    }

    /** Called from onStart: the next status poll may start a new visible flow. */
    void resume() {
        stopped = false;
        main.removeCallbacks(poll);
        if ("otp".equals(phase) && flowId != null) {
            armOtp();
            schedule();
        }
    }

    void retry() {
        dismissed = false;
        start(simulate);
    }

    void simulateExpiry() {
        dismissed = false;
        start(true);
    }

    void dismiss() {
        dismissed = true;
        cancelQuietly();
        hide();
    }

    private void handleStart(Net.Resp r) {
        busy = false;
        if (stopped) { cancelQuietly(); return; }
        if (!r.ok()) {
            logFailure("start", r);
            fail(errorText(r, tr("Couldn’t start automatic reconnection.", "Не удалось начать автоматическое подключение.")), true);
            return;
        }
        String next = Json.str(r.json, "phase", "");
        if ("not-needed".equals(next)) { dismissed = true; hide(); return; }
        flowId = Json.str(r.json, "flowId", "");
        if (flowId.isEmpty()) { fail(tr("The server did not return a reconnection flow.", "Сервер не вернул окно подключения."), true); return; }
        apply(next, r.json);
        flushOtp();
    }

    private void pollNow() {
        if (stopped || busy || flowId == null) return;
        Engine.Session s = prefs.session();
        busy = true;
        io.execute(() -> {
            try {
                Net.Resp r = new Net(s.baseUrl, s.token, 45000).reauthStatus(flowId);
                final Net.Resp response = r;
                main.post(() -> handleStatus(response));
            } catch (Exception e) {
                main.post(() -> {
                    busy = false;
                    pollFailures++;
                    if (pollFailures >= 3) fail(tr("Lost connection to the server. Try again.", "Связь с сервером потеряна. Попробуйте ещё раз."), true);
                    else main.postDelayed(poll, POLL_MS);
                });
            }
        });
    }

    private void handleStatus(Net.Resp r) {
        busy = false;
        if (stopped) { cancelQuietly(); return; }
        if (!r.ok()) {
            logFailure("status", r);
            String code = Json.str(r.json, "error", "");
            if ("request-in-progress".equals(code) || "provider-loading".equals(code)) { schedule(); return; }
            fail(errorText(r, tr("Automatic reconnection expired. Try again.", "Окно автоматического входа закрылось. Попробуйте ещё раз.")), true);
            return;
        }
        pollFailures = 0;
        apply(Json.str(r.json, "phase", ""), r.json);
        flushOtp();
    }

    private void apply(String next, Map<String, Object> json) {
        phase = next == null ? "" : next;
        error = Json.str(json, "error", "");
        phoneHint = Json.str(json, "phoneHint", phoneHint);
        int length = (int) Json.num(json, "otpLength", otpLength);
        if (length >= 4 && length <= 8) otpLength = length;
        switch (phase) {
            case "starting":
            case "login":
                showProgress(tr("Reconnecting to Gosuslugi", "Подключаемся к Госуслугам"),
                        tr("Opening the secure sign-in window…", "Открываем защищённое окно входа…"));
                schedule();
                break;
            case "waiting":
                showProgress(tr("Signing in to Gosuslugi", "Входим в Госуслуги"),
                        tr("Waiting for Gosuslugi to finish the step…", "Ждём, пока Госуслуги завершат шаг…"));
                schedule();
                break;
            case "otp":
                if (!OtpNotificationListener.isEnabled(context)) {
                    ui.onReauth(new State("otp",
                            tr("Enable code notifications", "Включите уведомления с кодом"),
                            tr("Allow notification access in Settings → Sign-in codes, then start again. The code from SMS or MAX will fill in automatically.",
                                    "Разрешите доступ к уведомлениям в «Настройки → Коды для входа» и начните снова. Код из SMS или MAX подставится автоматически."),
                            false, tr("Open notification access", "Открыть доступ к уведомлениям"),
                            () -> { if (context instanceof android.app.Activity) OtpNotificationListener.openSettings((android.app.Activity) context); },
                            tr("Cancel", "Отмена"), this::cancel));
                    schedule();
                    break;
                }
                armOtp();
                showProgress(tr("Waiting for the code", "Ждём код"),
                        (phoneHint.isEmpty() ? tr("The code from SMS or MAX will fill in automatically.", "Код из SMS или MAX подставится автоматически.")
                                : tr("Code for ", "Код для ") + phoneHint + tr(". It will fill in automatically.", ". Он подставится автоматически.")));
                flushOtp();
                schedule();
                break;
            case "ready":
                disarmOtp();
                confirmRetries = 0;
                ui.onReauth(new State("ready",
                        tr("Code filled in", "Код подставлен"),
                        tr("Press Confirm to finish signing in and continue.", "Нажмите «Подтвердить», чтобы завершить вход и продолжить."),
                        false, tr("Confirm", "Подтвердить"), this::confirm,
                        tr("Cancel", "Отмена"), this::cancel));
                break;
            case "manual":
            case "failed":
            case "error":
                disarmOtp();
                fail(Json.str(json, "message", tr("Gosuslugi needs a manual sign-in.", "Госуслуги требуют ручного входа.")), false);
                break;
            case "done":
                disarmOtp();
                flowId = null;
                phase = "done";
                ui.onReauth(State.hidden());
                ui.onReauthSynced();
                break;
            case "not-needed":
                dismissed = true;
                hide();
                break;
            default:
                schedule();
                break;
        }
    }

    private void schedule() {
        main.removeCallbacks(poll);
        if (!stopped && flowId != null) main.postDelayed(poll, POLL_MS);
    }

    private void showProgress(String title, String body) {
        ui.onReauth(new State(phase, title, body, true, null, null, tr("Cancel", "Отмена"), this::cancel));
    }

    private void fail(String text, boolean retryable) {
        cancelQuietly();
        dismissed = true;
        busy = false;
        phase = "failed";
        flowId = null;
        main.removeCallbacks(poll);
        ui.onReauth(new State("failed",
                tr("Couldn’t reconnect automatically", "Не удалось подключиться автоматически"),
                text == null || text.isEmpty() ? tr("Sign in manually to continue.", "Войдите вручную, чтобы продолжить.") : text,
                false, tr("Sign in manually", "Войти вручную"), ui::onReauthManual,
                retryable ? tr("Try again", "Попробовать снова") : tr("Close", "Закрыть"),
                retryable ? this::retry : this::dismiss));
    }

    private void armOtp() {
        if (otpSink == null) otpSink = (code, source) -> main.post(() -> submitOtp(code));
        OtpCodes.setSink(otpSink);
        OtpCodes.setExpectedLength(otpLength);
        OtpCodes.arm();
        OtpNotificationListener.scanActive();
    }

    private void disarmOtp() {
        OtpCodes.disarm();
        if (otpSink != null) OtpCodes.clearSink(otpSink);
    }

    private void submitOtp(String code) {
        if (code == null || flowId == null || stopped) return;
        if (busy || !"otp".equals(phase)) { pendingOtp = code; return; }
        lastOtp = code;
        Engine.Session s = prefs.session();
        busy = true;
        io.execute(() -> {
            try {
                Net.Resp r = new Net(s.baseUrl, s.token, 45000).reauthOtp(flowId, code);
                final Net.Resp response = r;
                main.post(() -> handleOtp(response));
            } catch (Exception e) {
                main.post(() -> { busy = false; fail(tr("Couldn’t send the code. Try again.", "Не удалось отправить код. Попробуйте ещё раз."), true); });
            }
        });
    }

    private void handleOtp(Net.Resp r) {
        busy = false;
        if (stopped) { cancelQuietly(); return; }
        if (!r.ok()) {
            logFailure("otp", r);
            String code = Json.str(r.json, "error", "");
            if ("request-in-progress".equals(code)) { pendingOtp = lastOtp; schedule(); return; }
            fail(errorText(r, tr("The code was not accepted. Wait for a new one.", "Код не принят. Дождитесь нового.")), true);
            return;
        }
        apply(Json.str(r.json, "phase", ""), r.json);
        flushOtp();
    }

    private void flushOtp() {
        if (pendingOtp == null || busy || stopped) return;
        if (!"otp".equals(phase)) return;
        String code = pendingOtp;
        pendingOtp = null;
        submitOtp(code);
    }

    private void handleConfirm(Net.Resp r) {
        busy = false;
        if (stopped) { cancelQuietly(); return; }
        if (!r.ok()) {
            logFailure("confirm", r);
            String code = Json.str(r.json, "error", "");
            if ("request-in-progress".equals(code) && confirmRetries++ < 3) {
                phase = "ready";
                main.postDelayed(this::confirm, 900);
                return;
            }
            confirmRetries = 0;
            fail(errorText(r, tr("Couldn’t finish sign-in. Sign in manually.", "Не удалось завершить вход. Войдите вручную.")), false);
            return;
        }
        String next = Json.str(r.json, "phase", "done");
        if ("otp".equals(next)) {
            // The provider rejected the code; keep waiting for a fresh one.
            phase = "otp";
            confirmRetries = 0;
            error = Json.str(r.json, "error", "bad-code");
            armOtp();
            ui.onReauth(new State("otp",
                    tr("Code didn’t match", "Код не подошёл"),
                    tr("Wait for a new code from SMS or MAX. It will fill in automatically.", "Дождитесь нового кода из SMS или MAX. Он подставится автоматически."),
                    true, null, null, tr("Cancel", "Отмена"), this::cancel));
            schedule();
            return;
        }
        if ("manual".equals(next) || "failed".equals(next) || "error".equals(next)) {
            fail(Json.str(r.json, "message", tr("Gosuslugi needs a manual sign-in.", "Госуслуги требуют ручного входа.")), false);
            return;
        }
        disarmOtp();
        flowId = null;
        phase = "done";
        confirmRetries = 0;
        ui.onReauth(State.hidden());
        ui.onReauthSynced();
    }

    private void cancelQuietly() {
        main.removeCallbacks(poll);
        disarmOtp();
        String id = flowId;
        flowId = null;
        busy = false;
        pendingOtp = null;
        if (id != null && !id.isEmpty()) {
            Engine.Session s = prefs.session();
            io.execute(() -> {
                try { new Net(s.baseUrl, s.token).reauthCancel(id); } catch (Exception ignored) {}
            });
        }
    }

    private void hide() {
        phase = "hidden";
        main.removeCallbacks(poll);
        ui.onReauth(State.hidden());
    }

    private void logFailure(String where, Net.Resp r) {
        Log.w("TelosReauth", where + " failed: " + r.status + " " + Json.str(r.json, "error", ""));
    }

    private String errorText(Net.Resp r, String fallback) {
        String code = Json.str(r.json, "error", "");
        switch (code == null ? "" : code) {
            case "rate-limited":
                return tr("Too many attempts. Wait a few minutes, then try again.", "Слишком много попыток. Подождите несколько минут и попробуйте снова.");
            case "not-connected":
                return tr("This diary is not connected to Gosuslugi anymore. Sign in manually.", "Дневник больше не подключён к Госуслугам. Войдите вручную.");
            case "bad-input":
                return tr("The saved sign-in details are incomplete. Save them again.", "Сохранённые данные входа неполные. Сохраните их снова.");
            case "unauthenticated":
                return tr("Your Telos session ended. Sign in again.", "Сессия Telos завершена. Войдите снова.");
            case "csrf":
                return tr("The request could not be verified. Try again.", "Не удалось подтвердить запрос. Попробуйте ещё раз.");
            case "reauth-expired":
                return tr("The reconnection window expired. Try again.", "Окно автоматического входа закрылось. Попробуйте ещё раз.");
            case "connection-unreadable":
                return tr("The saved connection could not be opened. Sign in manually.", "Не удалось открыть сохранённое подключение. Войдите вручную.");
            case "pupil-unavailable":
                return tr("The saved pupil is no longer listed. Sign in manually.", "Сохранённый ученик больше не найден. Войдите вручную.");
            case "class-changed-reconnect":
                return tr("The class changed. Sign in manually.", "Класс изменился. Войдите вручную.");
            default:
                return message(r, fallback);
        }
    }

    private String message(Net.Resp r, String fallback) {
        String text = Json.str(r.json, "message", "");
        return text == null || text.isEmpty() ? fallback : text;
    }

    private String tr(String en, String ru) {
        return new DiaryPreferences(context).tr(en, ru);
    }
}
