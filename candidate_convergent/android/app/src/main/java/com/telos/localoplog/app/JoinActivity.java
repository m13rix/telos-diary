package com.telos.localoplog.app;

import android.content.Intent;
import android.content.res.ColorStateList;
import android.graphics.Color;
import android.graphics.Typeface;
import android.graphics.drawable.GradientDrawable;
import android.graphics.drawable.RippleDrawable;
import android.os.Build;
import android.os.Bundle;
import android.text.InputType;
import android.view.Gravity;
import android.view.View;
import android.view.accessibility.AccessibilityNodeInfo;
import android.widget.EditText;
import android.widget.FrameLayout;
import android.widget.ImageView;
import android.widget.LinearLayout;
import android.widget.ScrollView;
import android.widget.TextView;

import com.telos.localoplog.core.UrlPolicy;

/** Shared welcome surface; guest onboarding is native, Gosuslugi stays hosted. */
public final class JoinActivity extends ThemedActivity {
    private Prefs prefs;
    private String base;
    private EditText server;
    private TextView error;
    private WelcomeLight light;
    private FrameLayout stage;
    private ScrollView welcome;
    private GuestPage guest;
    private boolean guestVisible;
    private android.animation.ValueAnimator swap;
    private int insetLeft, insetTop, insetRight, insetBottom;

    @Override protected void onCreate(Bundle state) {
        super.onCreate(state);
        prefs = new Prefs(this);
        if (prefs.signedIn()) { openDay(); return; }
        base = prefs.serverUrl(BuildConfig.DEFAULT_BASE_URL);
        getWindow().setStatusBarColor(Color.TRANSPARENT);
        getWindow().setNavigationBarColor(Color.TRANSPARENT);
        if (Build.VERSION.SDK_INT >= 30) getWindow().setDecorFitsSystemWindows(false);
        getWindow().setSoftInputMode(android.view.WindowManager.LayoutParams.SOFT_INPUT_ADJUST_RESIZE);
        if (Build.VERSION.SDK_INT >= 29) {
            getWindow().setStatusBarContrastEnforced(false);
            getWindow().setNavigationBarContrastEnforced(false);
        }
        int flags = View.SYSTEM_UI_FLAG_LAYOUT_STABLE | View.SYSTEM_UI_FLAG_LAYOUT_FULLSCREEN
                | View.SYSTEM_UI_FLAG_LAYOUT_HIDE_NAVIGATION;
        if (Build.VERSION.SDK_INT < 26) getWindow().setNavigationBarColor(theme.tone(theme.onPaper, theme.paper));
        getWindow().getDecorView().setSystemUiVisibility(theme.barFlags(flags));
        setContentView(build());
        if (state != null && state.getBoolean("guestVisible")) {
            createGuest(state.getBundle("guestDraft"));
            switchPage(true, false);
        }
    }

    private View build() {
        FrameLayout root = new FrameLayout(this);
        root.setBackgroundColor(theme.paper);
        light = new WelcomeLight(this);
        root.addView(light, new FrameLayout.LayoutParams(-1, -1));
        ScrollView scroll = new ScrollView(this);
        scroll.setFillViewport(true);
        scroll.setVerticalScrollBarEnabled(false);
        scroll.setOverScrollMode(View.OVER_SCROLL_NEVER);
        welcome = scroll;
        stage = new FrameLayout(this) {
            @Override public boolean onInterceptTouchEvent(android.view.MotionEvent event) {
                return swap != null || super.onInterceptTouchEvent(event);
            }
        };
        stage.addView(welcome, new FrameLayout.LayoutParams(-1, -1));
        root.addView(stage, new FrameLayout.LayoutParams(-1, -1));
        root.setOnApplyWindowInsetsListener((v, insets) -> {
            if (Build.VERSION.SDK_INT >= 30) {
                android.graphics.Insets bars = insets.getInsets(android.view.WindowInsets.Type.systemBars() | android.view.WindowInsets.Type.displayCutout());
                insetLeft = bars.left; insetTop = bars.top; insetRight = bars.right;
                insetBottom = Math.max(bars.bottom, insets.getInsets(android.view.WindowInsets.Type.ime()).bottom);
            } else {
                insetLeft = insets.getSystemWindowInsetLeft(); insetTop = insets.getSystemWindowInsetTop();
                insetRight = insets.getSystemWindowInsetRight(); insetBottom = insets.getSystemWindowInsetBottom();
            }
            padPage(welcome); if (guest != null) padPage(guest.view);
            return insets;
        });
        LinearLayout sheet = new LinearLayout(this) {
            @Override protected void onMeasure(int width, int height) {
                int side = Math.max(dp(24), (MeasureSpec.getSize(width) - dp(440)) / 2);
                if (side != getPaddingLeft()) setPadding(side, 0, side, dp(25));
                super.onMeasure(width, height);
            }
        };
        sheet.setOrientation(LinearLayout.VERTICAL);
        sheet.setPadding(dp(24), 0, dp(24), dp(25));

        // The hero is intentionally empty: only the light behind it is visible.
        sheet.addView(new View(this), Ui.lp(-1, dp(148), 1f));

        boolean russian = "ru".equals(getResources().getConfiguration().getLocales().get(0).getLanguage());
        String first = getString(R.string.welcome_title);
        String last = getString(R.string.welcome_title_finish);
        TextView headline = label("", russian ? 37 : 49, theme.onPaper, Ui.MEDIUM);
        headline.setLetterSpacing(-0.053f);
        headline.setLineSpacing(-dp(2), 1f);
        android.text.SpannableString title = new android.text.SpannableString(first + "\n" + last);
        title.setSpan(new android.text.style.ForegroundColorSpan(theme.onPaperAccent), first.length() + 1, title.length(),
                android.text.Spanned.SPAN_EXCLUSIVE_EXCLUSIVE);
        headline.setText(title);
        if (Build.VERSION.SDK_INT >= 28) headline.setAccessibilityHeading(true);
        sheet.addView(headline, Ui.lp(-1, -2));

        TextView description = label(getString(R.string.welcome_description), 15, theme.onPaperMuted, Ui.NORMAL);
        description.setLineSpacing(dp(4), 1f);
        margin(sheet, description, 14);
        margin(sheet, choice(true), 27);
        margin(sheet, choice(false), 10);

        error = label("", 12, theme.danger, Ui.NORMAL);
        error.setVisibility(View.GONE);
        error.setAccessibilityLiveRegion(View.ACCESSIBILITY_LIVE_REGION_POLITE);
        margin(sheet, error, 12);
        if (getIntent().getBooleanExtra("signout", false)) {
            TextView note = label(getString(R.string.welcome_signed_out), 11, theme.onPaperMuted, Ui.NORMAL);
            margin(sheet, note, 13);
        }
        if (BuildConfig.DEBUG) margin(sheet, debug(), 15);
        scroll.addView(sheet, new FrameLayout.LayoutParams(-1, -2));
        return root;
    }

    private View choice(boolean guest) {
        LinearLayout button = Ui.row(this);
        Ui.pad(button, this, 12, 8, 15, 8);
        button.setMinimumHeight(dp(58));
        GradientDrawable surface = Ui.rounded(this, guest ? theme.tone(theme.onPaper, theme.action) : theme.tone(0xFFE7EEF6, 0xFF28292D), 30);
        if (!guest) surface.setStroke(dp(1), theme.tone(0xFFDCE6F1, 0xFF45474E));
        button.setBackground(new RippleDrawable(ColorStateList.valueOf(guest ? theme.tone(0x35FFFFFF, 0x3517181B) : theme.tone(0x201D3A5D, theme.ripple)),
                surface, Ui.rounded(this, Color.WHITE, 30)));
        // Equal leading slots keep the labels aligned; the symbols sit directly on the pills.
        FrameLayout iconSlot = new FrameLayout(this);
        iconSlot.setImportantForAccessibility(View.IMPORTANT_FOR_ACCESSIBILITY_NO_HIDE_DESCENDANTS);
        ImageView symbol = new ImageView(this);
        symbol.setImageResource(guest ? R.drawable.ic_calendar_days : R.drawable.gosuslugi);
        symbol.setScaleType(ImageView.ScaleType.FIT_CENTER);
        if (guest) symbol.setColorFilter(theme.onAction);
        int size = dp(guest ? 27 : 26);
        iconSlot.addView(symbol, new FrameLayout.LayoutParams(size, size, Gravity.CENTER));
        button.addView(iconSlot, Ui.lp(dp(34), dp(34)));

        String name = getString(guest ? R.string.welcome_guest : R.string.welcome_gosuslugi);
        TextView title = label(name, 15, guest ? theme.onAction : theme.tone(0xFF243E5A, 0xFFE5E5E7), Ui.MEDIUM);
        title.setPaddingRelative(dp(10), 0, dp(6), 0);
        title.setImportantForAccessibility(View.IMPORTANT_FOR_ACCESSIBILITY_NO);
        button.addView(title, Ui.lp(0, -2, 1));
        ImageView arrow = Ui.icon(this, R.drawable.ic_chevron_right, 17, guest ? theme.tone(0xD6FFFFFF, 0xD617181B) : theme.tone(0xFF425F7C, 0xFFC6C7CC));
        arrow.setImportantForAccessibility(View.IMPORTANT_FOR_ACCESSIBILITY_NO);
        button.addView(arrow);
        button.setContentDescription(name);
        button.setFocusable(true);
        button.setAccessibilityDelegate(new View.AccessibilityDelegate() {
            @Override public void onInitializeAccessibilityNodeInfo(View view, AccessibilityNodeInfo info) {
                super.onInitializeAccessibilityNodeInfo(view, info);
                info.setClassName(android.widget.Button.class.getName());
            }
        });
        button.setOnClickListener(v -> {
            v.performHapticFeedback(android.view.HapticFeedbackConstants.CLOCK_TICK);
            if (guest) showGuest(); else openHosted();
        });
        return button;
    }

    private View debug() {
        LinearLayout debug = Ui.column(this);
        LinearLayout fields = Ui.column(this);
        fields.setVisibility(View.GONE);
        debug.addView(Ui.textButton(this, getString(R.string.welcome_debug_server), theme.onPaperMuted,
                v -> fields.setVisibility(fields.getVisibility() == View.VISIBLE ? View.GONE : View.VISIBLE)));
        server = new EditText(this);
        server.setInputType(InputType.TYPE_CLASS_TEXT | InputType.TYPE_TEXT_VARIATION_URI);
        server.setText(base);
        server.setTextSize(13);
        server.setTextColor(theme.onPaper);
        server.setTypeface(Ui.font(this));
        server.setBackground(Ui.stroked(this, theme.paper, theme.line, 12, 1));
        Ui.pad(server, this, 10, 8, 10, 8);
        fields.addView(server);
        fields.addView(Ui.textButton(this, getString(R.string.welcome_debug_apply), theme.onPaperAccent, v -> {
            try {
                configureBase(UrlPolicy.normalize(server.getText().toString(), BuildConfig.DEBUG));
                error.setVisibility(View.GONE);
                android.widget.Toast.makeText(this, getString(R.string.welcome_debug_applied, base), android.widget.Toast.LENGTH_SHORT).show();
            } catch (UrlPolicy.InvalidUrl e) { showError(e.getMessage()); }
        }));
        debug.addView(fields);
        return debug;
    }

    private boolean resolveBase() {
        try {
            boolean editing = server != null && ((View)server.getParent()).getVisibility() == View.VISIBLE;
            configureBase(UrlPolicy.normalize(editing ? server.getText().toString() : base, BuildConfig.DEBUG));
            return true;
        } catch (UrlPolicy.InvalidUrl e) { showError(e.getMessage()); return false; }
    }

    private void configureBase(String normalized) {
        if (!normalized.equals(base) && guest != null && !guestVisible) {
            guest.dispose(); stage.removeView(guest.view); guest = null;
        }
        base = normalized;
    }

    private void openHosted() {
        if (!resolveBase()) return;
        Intent intent = new Intent(this, HostedLoginActivity.class);
        intent.putExtra("base", base);
        intent.putExtra("path", "/auth");
        startActivity(intent);
    }

    private void showGuest() {
        if (!resolveBase()) return;
        View focus = getCurrentFocus(); if (focus != null) { hideKeyboard(focus); focus.clearFocus(); }
        createGuest(null); switchPage(true, true);
    }

    void showWelcome() {
        if (!guestVisible || guest.blockBack()) return;
        guest.loseFocus(); switchPage(false, true);
    }

    void hideKeyboard(View input) {
        android.view.inputmethod.InputMethodManager ime = (android.view.inputmethod.InputMethodManager)getSystemService(INPUT_METHOD_SERVICE);
        if (ime != null) ime.hideSoftInputFromWindow(input.getWindowToken(), 0);
    }

    private void createGuest(Bundle saved) {
        if (guest != null) return;
        guest = new GuestPage(this, base, saved);
        guest.view.setVisibility(View.INVISIBLE);
        padPage(guest.view);
        stage.addView(guest.view, new FrameLayout.LayoutParams(-1, -1));
    }

    void enterGuest(String root, com.telos.localoplog.core.Net.GuestSession session) {
        prefs.save(session.token, session.participantId, session.name, session.classId, root, root);
        prefs.setClassName(session.className); prefs.setLastDate(session.date);
        openDay();
    }

    private void padPage(View view) { view.setPadding(insetLeft, insetTop, insetRight, insetBottom); }
    android.graphics.drawable.Drawable onboardingBackGlass(View owner) { return light.glassBack(owner); }

    boolean welcomeMotion() {
        return android.provider.Settings.Global.getFloat(getContentResolver(), android.provider.Settings.Global.ANIMATOR_DURATION_SCALE, 1f) > 0f;
    }

    private void switchPage(boolean toGuest, boolean animate) {
        if (toGuest == guestVisible) return;
        if (swap != null) { swap.removeAllListeners(); swap.cancel(); swap = null; settlePage(); }
        guestVisible = toGuest;
        View incoming = toGuest ? guest.view : welcome;
        View outgoing = toGuest ? welcome : guest.view;
        incoming.bringToFront(); incoming.setVisibility(View.VISIBLE);
        outgoing.setImportantForAccessibility(View.IMPORTANT_FOR_ACCESSIBILITY_NO_HIDE_DESCENDANTS);
        incoming.setImportantForAccessibility(View.IMPORTANT_FOR_ACCESSIBILITY_AUTO);
        if (!animate || !welcomeMotion()) { settlePage(); return; }
        float sign = toGuest ? 1f : -1f;
        android.animation.ValueAnimator a = android.animation.ValueAnimator.ofFloat(0, 1);
        swap = a;
        a.setDuration(330);
        a.setInterpolator(new android.view.animation.PathInterpolator(.25f, .05f, .22f, 1));
        a.addUpdateListener(v -> {
            float f = (float)v.getAnimatedValue();
            float appear = Math.max(0, (f - .12f) / .88f);
            float leave = Math.min(1, f / .84f);
            pageAppearance(incoming, appear, dp(15) * sign * (1 - f));
            pageAppearance(outgoing, 1 - leave, -dp(12) * sign * f);
        });
        a.addListener(new android.animation.AnimatorListenerAdapter() {
            @Override public void onAnimationEnd(android.animation.Animator a) { swap = null; settlePage(); }
        });
        pageAppearance(incoming, 0, dp(15) * sign);
        a.start();
    }

    private void pageAppearance(View page, float exposure, float shift) {
        page.setAlpha(exposure); page.setTranslationY(shift);
        if (Build.VERSION.SDK_INT >= 31) {
            float radius = dp(3) * (1 - exposure);
            page.setRenderEffect(radius < .5f || exposure == 0 ? null : android.graphics.RenderEffect.createBlurEffect(radius, radius, android.graphics.Shader.TileMode.CLAMP));
        }
    }

    private void settlePage() {
        welcome.setVisibility(guestVisible ? View.INVISIBLE : View.VISIBLE);
        pageAppearance(welcome, 1, 0);
        guest.view.setVisibility(guestVisible ? View.VISIBLE : View.INVISIBLE);
        pageAppearance(guest.view, 1, 0);
    }

    @Override public void onBackPressed() {
        if (guestVisible) showWelcome(); else super.onBackPressed();
    }

    @Override protected void onSaveInstanceState(Bundle out) {
        super.onSaveInstanceState(out);
        if (guest != null) { out.putBoolean("guestVisible", guestVisible); out.putBundle("guestDraft", guest.save()); }
    }

    @Override protected void onDestroy() {
        if (swap != null) { swap.removeAllListeners(); swap.cancel(); swap = null; }
        if (guest != null) guest.dispose();
        super.onDestroy();
    }

    private int dp(float value) { return Ui.dp(this, value); }
    private TextView label(String value, float size, int color, int weight) {
        TextView v = Ui.text(this, value, size, color, weight);
        if (Build.VERSION.SDK_INT >= 28) v.setTypeface(Typeface.create(Ui.font(this), weight, false));
        return v;
    }
    private void margin(LinearLayout parent, View child, int top) {
        LinearLayout.LayoutParams lp = Ui.lp(-1, -2);
        lp.topMargin = dp(top);
        parent.addView(child, lp);
    }
    private void showError(String message) { error.setText(message); error.setVisibility(View.VISIBLE); }

    @Override protected void onResume() {
        super.onResume();
        if (isFinishing()) return;
        if (prefs != null && prefs.signedIn()) { openDay(); return; }
        if (light != null) light.start();
    }

    @Override protected void onPause() {
        if (light != null) light.stop();
        super.onPause();
    }

    private void openDay() {
        startActivity(new Intent(this, DayActivity.class));
        finish();
    }
}
