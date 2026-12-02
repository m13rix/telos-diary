package com.telos.localoplog.app;

import android.app.AlertDialog;
import android.content.Intent;
import android.content.res.ColorStateList;
import android.net.Uri;
import android.net.http.SslError;
import android.graphics.Color;
import android.os.Build;
import android.os.Bundle;
import android.os.Handler;
import android.os.Looper;
import android.util.Log;
import android.view.Gravity;
import android.view.View;
import android.widget.FrameLayout;
import android.widget.LinearLayout;
import android.widget.TextView;
import android.webkit.JavascriptInterface;
import android.webkit.WebChromeClient;
import android.webkit.WebResourceError;
import android.webkit.WebResourceResponse;
import android.webkit.CookieManager;
import android.webkit.SslErrorHandler;
import android.webkit.WebResourceRequest;
import android.webkit.WebSettings;
import android.webkit.WebView;
import android.webkit.WebViewClient;
import android.view.WindowManager;
import com.telos.localoplog.core.Dates;
import com.telos.localoplog.core.UrlPolicy;
import org.json.JSONObject;

/** Only our own onboarding page is loaded here. The provider browser runs on the server. */
public final class HostedLoginActivity extends ThemedActivity {
    private WebView web;
    private String base;
    private boolean exchanging;
    private boolean privateDiary;
    private String path = "/";
    private boolean cookieOnly, authSurface, pageFailed, leaving;
    private DiaryPreferences presentation;
    private WelcomeLight light;
    private LinearLayout loadingPanel, loadingBack;
    private TextView loadingText, retry;
    private ProgressStripe spinner;
    private TextView loadingDetail;
    private LinearLayout otpPrompt;
    private TextView otpPromptText;
    private boolean otpScreen, otpPromptDismissed;
    private int otpLength;
    private String currentOtp;
    private OtpCodes.Sink otpSink;
    private final Handler otpHandler = new Handler(Looper.getMainLooper());
    private final Runnable otpExpiry = () -> {
        OtpCodes.disarm();
        currentOtp = null;
    };
    private static final long OTP_ARM_MS = 5 * 60 * 1000L;
    private static final String OTP_TITLE = "Telos Diary · Verification code";

    @Override public void onCreate(Bundle state) {
        super.onCreate(state);
        presentation = new DiaryPreferences(this);
        try { base = UrlPolicy.normalize(getIntent().getStringExtra("base"), BuildConfig.DEBUG); }
        catch (Exception e) { finish(); return; }
        privateDiary = getIntent().getBooleanExtra("privateDiary", false);
        String requested = getIntent().getStringExtra("path");
        if (requested != null && requested.startsWith("/")) path = requested;
        cookieOnly = getIntent().getBooleanExtra("cookieOnly", false);
        if (privateDiary) {
            path = "/grades";
            cookieOnly = true;
        }
        // Credential and connection screens must not appear in screenshots or the recents preview.
        // The class picker carries no secret, so it stays visible to accessibility and ordinary use.
        authSurface = "/auth".equals(path);
        if (path.startsWith("/auth")) {
            getWindow().setFlags(WindowManager.LayoutParams.FLAG_SECURE, WindowManager.LayoutParams.FLAG_SECURE);
        }
        if (BuildConfig.DEBUG && !path.startsWith("/auth")) WebView.setWebContentsDebuggingEnabled(true);
        web = new WebView(this);
        // The bridge exists only on our own /auth page. The page shows an explicit
        // "Remember on this phone" box; checking it is the consent to store the credentials.
        if (authSurface) {
            web.addJavascriptInterface(new CredentialBridge(), "TelosCredentials");
        }
        allowCodeAutofill(false);
        if (authSurface) web.setWebChromeClient(new WebChromeClient() {
            @Override public void onReceivedTitle(WebView view, String title) {
                Uri current = view.getUrl() == null ? null : Uri.parse(view.getUrl());
                // The hosted page marks only its OTP step. Leave credentials and other pages excluded.
                boolean onOtp = current != null && own(current) && "/auth".equals(current.getPath()) && OTP_TITLE.equals(title);
                allowCodeAutofill(onOtp);
                setOtpScreen(onOtp);
            }
        });
        WebSettings settings = web.getSettings();
        settings.setJavaScriptEnabled(true);
        settings.setDomStorageEnabled(false);
        settings.setAllowFileAccess(false);
        settings.setAllowContentAccess(false);
        settings.setSaveFormData(false);
        settings.setCacheMode(WebSettings.LOAD_NO_CACHE);
        settings.setMixedContentMode(WebSettings.MIXED_CONTENT_NEVER_ALLOW);
        settings.setJavaScriptCanOpenWindowsAutomatically(false);
        settings.setSupportMultipleWindows(false);
        CookieManager.getInstance().setAcceptThirdPartyCookies(web, false);
        web.setWebViewClient(new WebViewClient() {
            @Override public boolean shouldOverrideUrlLoading(WebView view, WebResourceRequest request) {
                if (!own(request.getUrl())) return true;
                if (authSurface && request.isForMainFrame() && "/".equals(request.getUrl().getPath())) { finish(); return true; }
                return false;
            }
            @Override public void onPageStarted(WebView view, String url, android.graphics.Bitmap unused) {
                allowCodeAutofill(false);
                setOtpScreen(false);
                if (!authSurface || !own(Uri.parse(url))) return;
                pageFailed = false;
                if (Uri.parse(url).getPath() != null && Uri.parse(url).getPath().startsWith("/day/")) {
                    showLoading(tr("Opening your diary…", "Открываем ваш дневник…"), false, null);
                }
            }
            @Override public void onPageCommitVisible(WebView view, String url) { revealAuth(url); }
            @Override public void onReceivedError(WebView view, WebResourceRequest request, WebResourceError error) {
                if (authSurface && request.isForMainFrame()) authLoadFailed();
            }
            @Override public void onReceivedHttpError(WebView view, WebResourceRequest request, WebResourceResponse error) {
                if (authSurface && request.isForMainFrame()) authLoadFailed();
            }
            @Override public void onReceivedSslError(WebView view, SslErrorHandler handler, SslError error) {
                handler.cancel(); // Never offer a certificate bypass for the credential flow.
                if (authSurface && error.getUrl().equals(view.getUrl())) authLoadFailed();
            }
            @Override public void onPageFinished(WebView view, String url) {
                revealAuth(url);
                if (authSurface && otpScreen) {
                    readOtpLength(0);
                    OtpNotificationListener.scanActive();
                }
                Uri uri = Uri.parse(url);
                if (!cookieOnly && own(uri) && uri.getPath() != null && uri.getPath().startsWith("/day/")) exchange();
            }
        });
        if (authSurface) buildAuthSurface(); else setContentView(web);
        // A previous local session must not silently sign in the next user of this phone.
        CookieManager.getInstance().removeAllCookies(done -> {
            if (web == null || isFinishing()) return;
            com.telos.localoplog.core.Engine.Session session = new Prefs(this).session();
            boolean settingsConnection = "/auth".equals(path) && getIntent().getBooleanExtra(DayActivity.EXTRA_SETTINGS, false)
                    && base.equals(session.baseUrl) && !session.token.isEmpty();
            if (cookieOnly || settingsConnection) {
                String raw = session.token;
                String attributes = "; Path=/; HttpOnly; SameSite=Strict" + (base.startsWith("https:") ? "; Secure" : "");
                CookieManager.getInstance().setCookie(base, "td_session=" + raw + attributes, saved -> loadHosted());
            } else loadHosted();
        });
    }

    private String tr(String en, String ru) {
        return presentation != null && presentation.ru() ? ru : en;
    }

    private void allowCodeAutofill(boolean on) {
        if (Build.VERSION.SDK_INT >= 26 && web != null) {
            int mode = on ? View.IMPORTANT_FOR_AUTOFILL_YES : View.IMPORTANT_FOR_AUTOFILL_NO_EXCLUDE_DESCENDANTS;
            if (web.getImportantForAutofill() != mode) web.setImportantForAutofill(mode);
        }
    }

    /** Arm the notification helper only on the hosted verification step. */
    private void setOtpScreen(boolean on) {
        if (otpScreen == on) {
            if (on) armOtp();
            return;
        }
        otpScreen = on;
        otpHandler.removeCallbacksAndMessages(null);
        if (on) {
            otpLength = 0;
            currentOtp = null;
            otpPromptDismissed = false;
            armOtp();
        } else {
            OtpCodes.disarm();
            currentOtp = null;
            hideOtpPrompt();
        }
    }

    private void armOtp() {
        if (!authSurface || !otpScreen || isFinishing() || isDestroyed()) return;
        if (!OtpNotificationListener.isEnabled(this)) {
            OtpCodes.disarm();
            if (!otpPromptDismissed) showOtpPrompt();
            return;
        }
        OtpCodes.arm();
        otpHandler.removeCallbacks(otpExpiry);
        otpHandler.postDelayed(otpExpiry, OTP_ARM_MS);
        hideOtpPrompt();
        readOtpLength(0);
        OtpNotificationListener.scanActive();
    }

    private void readOtpLength(int attempt) {
        if (!otpScreen || web == null || isFinishing() || isDestroyed()) return;
        web.evaluateJavascript("(function(){var i=document.getElementById('remote-otp');return i&&i.maxLength>0?i.maxLength:0;})()", value -> {
            if (!otpScreen || web == null || isFinishing() || isDestroyed()) return;
            int length = 0;
            try { length = Integer.parseInt(value == null ? "" : value.replace("\"", "").trim()); }
            catch (NumberFormatException ignored) {}
            if (length >= 4 && length <= 8) {
                otpLength = length;
                OtpCodes.setExpectedLength(length);
                if (currentOtp != null) {
                    if (currentOtp.length() != length) currentOtp = null;
                    else autoFillOtp(currentOtp, 0);
                }
                OtpNotificationListener.scanActive();
            } else if (attempt < 3) {
                otpHandler.postDelayed(() -> readOtpLength(attempt + 1), 300L * (attempt + 1));
            }
        });
    }

    private void onOtpCode(String code, String source) {
        if (!otpScreen || isFinishing() || isDestroyed() || code == null) return;
        if (otpLength > 0 && code.length() != otpLength) return;
        currentOtp = code;
        hideOtpPrompt();
        autoFillOtp(code, 0);
    }

    /** Put the code in the hosted field, but never submit it: the person presses Confirm. */
    private void autoFillOtp(String code, int attempt) {
        if (!otpScreen || web == null || isFinishing() || isDestroyed() || code == null) return;
        String script = "(function(c){var i=document.getElementById('remote-otp');if(!i)return 'no-input';"
                + "if(i.maxLength>0&&c.length!==i.maxLength)return 'length';"
                + "i.value=c;i.dispatchEvent(new Event('input'));return 'filled';})(" + JSONObject.quote(code) + ")";
        web.evaluateJavascript(script, value -> {
            if (!otpScreen || web == null || isFinishing() || isDestroyed()) return;
            String result = value == null ? "" : value.replace("\"", "");
            if ("filled".equals(result) || "length".equals(result)) {
                currentOtp = null;
                OtpCodes.dismiss();
            } else if ("no-input".equals(result) && attempt < 4) {
                otpHandler.postDelayed(() -> autoFillOtp(code, attempt + 1), 250L * (attempt + 1));
            }
        });
    }

    private void showOtpPrompt() {
        if (otpPrompt == null) return;
        otpPrompt.setVisibility(View.VISIBLE);
        otpPrompt.setAlpha(0f);
        otpPrompt.animate().alpha(1f).setDuration(160).start();
    }

    private void hideOtpPrompt() {
        if (otpPrompt == null) return;
        otpPrompt.animate().cancel();
        otpPrompt.setVisibility(View.GONE);
    }

    private void showOtpPermissionDialog() {
        new AlertDialog.Builder(this)
                .setTitle(tr("Code from notifications?", "Код из уведомлений?"))
                .setMessage(tr("While this code screen is open, Telos Diary can take a one-time code from SMS or MAX notifications and fill it in. It doesn’t save messages or codes.",
                        "Пока открыт экран кода, Telos Diary может взять код из уведомлений SMS или MAX и подставить его. Сообщения и коды не сохраняются."))
                .setPositiveButton(tr("Enable", "Включить"), (dialog, which) -> {
                    otpPromptDismissed = true;
                    hideOtpPrompt();
                    OtpNotificationListener.openSettings(this);
                })
                .setNegativeButton(tr("Not now", "Не сейчас"), (dialog, which) -> {
                    otpPromptDismissed = true;
                    hideOtpPrompt();
                })
                .setOnCancelListener(dialog -> {
                    otpPromptDismissed = true;
                    hideOtpPrompt();
                })
                .show();
    }

    private void loadHosted() {
        if (web == null || isFinishing()) return;
        if (authSurface) showLoading(tr("Opening Gosuslugi", "Открываем Госуслуги"), false, null);
        String lang = presentation != null && presentation.ru() ? "ru" : "en";
        boolean remember = new SavedCredentials(this).auto();
        String appearance = "?surface=android&theme=" + (theme.dark ? "dark" : "light");
        web.loadUrl(base + path + (authSurface ? appearance + "&lang=" + lang + "&remember=" + (remember ? "1" : "0")
                : "/grades".equals(path) && theme.dark ? appearance : ""));
    }

    private void buildAuthSurface() {
        final int ink = theme.tone(0xFF20252B, 0xFFF4F4F3), quiet = theme.tone(0xFF526672, 0xFFB7B8BC);
        theme.window(getWindow(), theme.tone(0xFFB8CBD2, 0xFF1F3341), theme.paper);
        getWindow().setSoftInputMode(WindowManager.LayoutParams.SOFT_INPUT_ADJUST_RESIZE);
        FrameLayout root = new FrameLayout(this);
        root.setBackgroundColor(theme.paper);
        light = new WelcomeLight(this);
        root.addView(light, new FrameLayout.LayoutParams(-1, -1));
        web.setBackgroundColor(Color.TRANSPARENT);
        root.addView(web, new FrameLayout.LayoutParams(-1, -1));
        // The native hand-off is part of the full page, not another card or dialog.
        loadingPanel = Ui.column(this);
        loadingPanel.setGravity(Gravity.START);
        spinner = new ProgressStripe(this);
        loadingPanel.addView(spinner, Ui.lp(Ui.dp(this, 99), Ui.dp(this, 5)));
        loadingText = Ui.text(this, "", 34, ink, Ui.MEDIUM);
        if (Build.VERSION.SDK_INT >= 28) loadingText.setTypeface(android.graphics.Typeface.create(Ui.font(this), Ui.MEDIUM, false));
        loadingText.setLetterSpacing(-.05f);
        Ui.pad(loadingText, this, 0, 17, 0, 7);
        loadingText.setAccessibilityLiveRegion(View.ACCESSIBILITY_LIVE_REGION_POLITE);
        loadingText.setIncludeFontPadding(false);
        loadingPanel.addView(loadingText, Ui.lp(-1, -2));
        loadingDetail = Ui.text(this, tr("Connecting to Gosuslugi…", "Подключаемся к Госуслугам…"), 14, quiet, Ui.NORMAL);
        loadingDetail.setIncludeFontPadding(false);
        loadingPanel.addView(loadingDetail, Ui.lp(-1, -2));
        retry = Ui.textButton(this, tr("Try again", "Попробовать снова"), quiet, v -> {});
        loadingPanel.addView(retry);

        loadingBack = Ui.row(this);
        Ui.pad(loadingBack, this, 11, 0, 15, 0);
        loadingBack.setMinimumHeight(Ui.dp(this, 46));
        loadingBack.setBackground(new android.graphics.drawable.RippleDrawable(android.content.res.ColorStateList.valueOf(theme.tone(0x2320334F, 0x24FFFFFF)),
                light.glassBack(loadingBack), Ui.rounded(this, Color.WHITE, 24)));
        loadingBack.addView(Ui.icon(this, R.drawable.ic_chevron_left, 17, theme.onPaperAccent));
        TextView back = Ui.text(this, tr("Back", "Назад"), 13, theme.onPaperAccent, Ui.MEDIUM);
        back.setPaddingRelative(Ui.dp(this, 5), 0, 0, 0); loadingBack.addView(back);
        loadingBack.setFocusable(true); loadingBack.setOnClickListener(v -> closeAuth());
        FrameLayout.LayoutParams backLp = new FrameLayout.LayoutParams(-2, -2, Gravity.TOP | Gravity.START);
        backLp.setMargins(Ui.dp(this, 24), Ui.dp(this, 14), Ui.dp(this, 24), 0);
        root.addView(loadingBack, backLp);
        FrameLayout.LayoutParams lp = new FrameLayout.LayoutParams(-1, -2, Gravity.BOTTOM);
        lp.setMargins(Ui.dp(this, 24), 0, Ui.dp(this, 24), Ui.dp(this, 24));
        root.addView(loadingPanel, lp);

        otpPrompt = Ui.row(this);
        otpPrompt.setGravity(Gravity.CENTER_VERTICAL);
        otpPrompt.setPadding(Ui.dp(this, 12), Ui.dp(this, 8), Ui.dp(this, 12), Ui.dp(this, 8));
        otpPrompt.setBackground(new android.graphics.drawable.RippleDrawable(ColorStateList.valueOf(theme.tone(0x22345DDB, 0x24FFFFFF)),
                Ui.stroked(this, theme.tone(0xEFFFFFFF, 0xFF2B2C30), theme.tone(0xFFDDE5EC, 0xFF43444A), 22, 1), Ui.rounded(this, Color.WHITE, 22)));
        otpPrompt.setClickable(true); otpPrompt.setFocusable(true);
        otpPrompt.setVisibility(View.GONE);
        LinearLayout.LayoutParams promptIconLp = Ui.lp(Ui.dp(this, 15), Ui.dp(this, 15));
        promptIconLp.setMarginEnd(Ui.dp(this, 7));
        otpPrompt.addView(Ui.icon(this, R.drawable.ic_message, 15, theme.tone(0xFF527991, 0xFFD1D2D6)), promptIconLp);
        otpPromptText = Ui.text(this, tr("Code from SMS or MAX", "Код из SMS или MAX"), 12, theme.onPaperAccent, Ui.MEDIUM);
        otpPrompt.addView(otpPromptText);
        LinearLayout.LayoutParams chevronLp = Ui.lp(Ui.dp(this, 14), Ui.dp(this, 14));
        chevronLp.setMarginStart(Ui.dp(this, 6));
        otpPrompt.addView(Ui.icon(this, R.drawable.ic_chevron_right, 14, theme.tone(0xFF527991, 0xFFD1D2D6)), chevronLp);
        otpPrompt.setOnClickListener(v -> showOtpPermissionDialog());
        otpPrompt.setContentDescription(tr("Enable codes from SMS or MAX notifications", "Включить коды из уведомлений SMS или MAX"));
        FrameLayout.LayoutParams promptLp = new FrameLayout.LayoutParams(-2, -2, Gravity.TOP | Gravity.END);
        promptLp.setMargins(Ui.dp(this, 24), Ui.dp(this, 72), Ui.dp(this, 24), 0);
        root.addView(otpPrompt, promptLp);

        setContentView(root);
        otpSink = (code, source) -> runOnUiThread(() -> onOtpCode(code, source));
        OtpCodes.setSink(otpSink);
        showLoading(tr("Opening Gosuslugi", "Открываем Госуслуги"), false, null);
    }

    private void showLoading(String title, boolean failed, Runnable action) {
        if (loadingPanel == null) return;
        loadingPanel.setVisibility(View.VISIBLE); loadingBack.setVisibility(View.VISIBLE);
        web.setAlpha(0f); web.setImportantForAccessibility(View.IMPORTANT_FOR_ACCESSIBILITY_NO_HIDE_DESCENDANTS);
        loadingText.setText(title); spinner.setVisibility(failed ? View.GONE : View.VISIBLE);
        loadingDetail.setVisibility(failed ? View.GONE : View.VISIBLE);
        retry.setVisibility(failed ? View.VISIBLE : View.GONE);
        retry.setOnClickListener(v -> { if (action != null) action.run(); });
    }

    private void authLoadFailed() {
        pageFailed = true;
        showLoading(tr("Couldn’t open sign-in", "Не удалось открыть вход"), true, this::loadHosted);
    }

    private void revealAuth(String url) {
        if (!authSurface || pageFailed || web == null || isFinishing() || loadingPanel.getVisibility() != View.VISIBLE) return;
        Uri uri = Uri.parse(url);
        if (!own(uri) || !"/auth".equals(uri.getPath())) return;
        loadingPanel.setVisibility(View.GONE); loadingBack.setVisibility(View.GONE);
        web.setImportantForAccessibility(View.IMPORTANT_FOR_ACCESSIBILITY_AUTO);
        web.setAlpha(1f);
    }

    @Override protected void onResume() {
        super.onResume();
        if (light != null) light.start();
        if (authSurface && otpScreen) armOtp();
    }
    @Override protected void onPause() { if (light != null) light.stop(); super.onPause(); }

    private boolean own(Uri uri) {
        Uri origin = Uri.parse(base);
        return origin.getScheme().equals(uri.getScheme()) && origin.getHost().equals(uri.getHost()) && origin.getPort() == uri.getPort();
    }

    private void exchange() {
        if (exchanging) return;
        exchanging = true;
        // No addJavascriptInterface, external page scripts, query-string tokens, or exposed callback.
        web.evaluateJavascript("(async()=>{const csrf=document.querySelector('meta[name=csrf]').content;const r=await fetch('/api/diary/mobile-token',{method:'POST',credentials:'same-origin',headers:{'Content-Type':'application/json','X-CSRF-Token':csrf},body:'{}'});if(!r.ok)return null;return JSON.stringify(await r.json());})().then(value=>{window.__tdMobileResult=value;}).catch(()=>{window.__tdMobileResult=null;})", ignored -> pollResult(0));
    }

    private void pollResult(int attempts) {
        if (web == null || isFinishing()) { exchanging = false; return; }
        if (attempts > 100) { exchangeFailed(); return; }
        web.evaluateJavascript("window.__tdMobileResult || null", value -> {
            try {
                if (value == null || value.equals("null")) {
                    web.postDelayed(() -> pollResult(attempts + 1), 100); return;
                }
                String decoded = new org.json.JSONTokener(value).nextValue().toString();
                JSONObject data = new JSONObject(decoded), participant = data.getJSONObject("participant"), cls = data.getJSONObject("class");
                Prefs prefs = new Prefs(this);
                prefs.save(data.getString("token"), participant.getString("id"), participant.getString("name"), cls.getString("id"), base, base);
                prefs.setClassName(cls.getString("name"));
                // Land on the day the server chose (today if it has lessons, otherwise the next
                // teaching day), not blindly on the device calendar.
                String landed = web.getUrl();
                int at = landed == null ? -1 : landed.indexOf("/day/");
                String day = at >= 0 && at + 15 <= landed.length() ? landed.substring(at + 5, at + 15) : "";
                prefs.setLastDate(Dates.valid(day) ? day : Dates.today());
                SavedCredentials saved = new SavedCredentials(this);
                if (!saved.has()) saved.setPromptPending(true);
                web.evaluateJavascript("delete window.__tdMobileResult", null);
                CookieManager.getInstance().removeAllCookies(null);
                Intent intent = new Intent(this, DayActivity.class); intent.addFlags(Intent.FLAG_ACTIVITY_CLEAR_TOP);
                if (getIntent().getBooleanExtra(DayActivity.EXTRA_SETTINGS, false)) intent.putExtra(DayActivity.EXTRA_SETTINGS, true);
                startActivity(intent); finish();
            } catch (Exception e) { exchangeFailed(); }
        });
    }

    private void exchangeFailed() {
        exchanging = false;
        showLoading(tr("Couldn’t open your diary", "Не удалось открыть дневник"), true, this::exchange);
    }

    private void closeAuth() {
        if (leaving) return;
        leaving = true;
        OtpCodes.disarm();
        otpHandler.removeCallbacks(otpExpiry);
        currentOtp = null;
        hideOtpPrompt();
        String url = web == null ? null : web.getUrl();
        Uri uri = url == null ? null : Uri.parse(url);
        if (uri == null || !own(uri) || !"/auth".equals(uri.getPath())) { finish(); return; }
        // Clear the visible form and queue the existing, flow-scoped leave beacon before disposal.
        web.evaluateJavascript("window.dispatchEvent(new Event('td-native-leave'))", ignored -> finish());
        web.postDelayed(this::finish, 250);
    }

    @Override public void onBackPressed() {
        if (authSurface) { closeAuth(); return; }
        if (web != null && web.canGoBack()) web.goBack(); else super.onBackPressed();
    }
    private final class CredentialBridge {
        @JavascriptInterface public void debug(String message) {
            if (message != null && message.length() <= 120) Log.i("TelosReauth", "js: " + message);
        }

        @JavascriptInterface public void save(String username, String password) {
            if (!authSurface || username == null || password == null) return;
            final String user = username.trim();
            if (user.isEmpty() || password.isEmpty() || user.length() > 200 || password.length() > 200) return;
            // The bridge runs off the UI thread; encrypting and writing the preference here is
            // safe and avoids losing the values if the login activity finishes immediately.
            SavedCredentials saved = new SavedCredentials(HostedLoginActivity.this);
            if (saved.save(user, password)) {
                saved.setPromptPending(false);
                Log.i("TelosReauth", "credentials saved");
            } else {
                Log.w("TelosReauth", "credential save failed");
            }
        }
    }

    @Override public void onDestroy() {
        OtpCodes.disarm();
        if (otpSink != null) OtpCodes.clearSink(otpSink);
        otpHandler.removeCallbacksAndMessages(null);
        if (web != null) { web.stopLoading(); web.clearCache(true); web.destroy(); web = null; }
        super.onDestroy();
    }
}
