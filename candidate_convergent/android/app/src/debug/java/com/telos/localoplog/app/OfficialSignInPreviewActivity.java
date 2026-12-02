package com.telos.localoplog.app;

import android.animation.ValueAnimator;
import android.app.Activity;
import android.content.ActivityNotFoundException;
import android.content.Intent;
import android.content.res.ColorStateList;
import android.graphics.Canvas;
import android.graphics.Color;
import android.graphics.Paint;
import android.graphics.RectF;
import android.graphics.Typeface;
import android.graphics.drawable.RippleDrawable;
import android.net.Uri;
import android.os.Build;
import android.os.Bundle;
import android.provider.Settings;
import android.view.Gravity;
import android.view.View;
import android.view.animation.LinearInterpolator;
import android.widget.FrameLayout;
import android.widget.ImageView;
import android.widget.LinearLayout;
import android.widget.ScrollView;
import android.widget.TextView;

/** Debug-only appearance preview. No sign-in inputs, tokens, callbacks, or account linking. */
public final class OfficialSignInPreviewActivity extends Activity {
    private static final Uri OFFICIAL_SITE = Uri.parse("https://www.gosuslugi.ru/");
    private static final int INK = 0xFF20252B, BLUE = 0xFF344A65, MUTED = 0xFF565F66;
    private WelcomeLight light;
    private LinearLayout button;
    private TextView buttonText, message;
    private ImageView arrow;
    private LoadingMark mark;
    private boolean russian, opening;

    @Override protected void onCreate(Bundle state) {
        super.onCreate(state);
        russian = "ru".equals(getResources().getConfiguration().getLocales().get(0).getLanguage());
        if (Build.VERSION.SDK_INT >= 30) getWindow().setDecorFitsSystemWindows(false);
        getWindow().setStatusBarColor(Color.TRANSPARENT);
        getWindow().setNavigationBarColor(Build.VERSION.SDK_INT >= 26 ? Color.TRANSPARENT : INK);
        if (Build.VERSION.SDK_INT >= 29) {
            getWindow().setStatusBarContrastEnforced(false); getWindow().setNavigationBarContrastEnforced(false);
        }
        int flags = View.SYSTEM_UI_FLAG_LAYOUT_STABLE | View.SYSTEM_UI_FLAG_LAYOUT_FULLSCREEN
                | View.SYSTEM_UI_FLAG_LAYOUT_HIDE_NAVIGATION | View.SYSTEM_UI_FLAG_LIGHT_STATUS_BAR;
        if (Build.VERSION.SDK_INT >= 26) flags |= View.SYSTEM_UI_FLAG_LIGHT_NAVIGATION_BAR;
        getWindow().getDecorView().setSystemUiVisibility(flags);
        setContentView(build());
    }

    private View build() {
        FrameLayout root = new FrameLayout(this);
        root.setBackgroundColor(DiaryTheme.of(this).paper);
        light = new WelcomeLight(this);
        root.addView(light, new FrameLayout.LayoutParams(-1, -1));
        ScrollView scroll = new ScrollView(this);
        scroll.setFillViewport(true); scroll.setVerticalScrollBarEnabled(false);
        root.addView(scroll, new FrameLayout.LayoutParams(-1, -1));
        root.setOnApplyWindowInsetsListener((v, insets) -> {
            scroll.setPadding(insets.getSystemWindowInsetLeft(), insets.getSystemWindowInsetTop(),
                    insets.getSystemWindowInsetRight(), insets.getSystemWindowInsetBottom());
            return insets;
        });
        LinearLayout content = new LinearLayout(this) {
            @Override protected void onMeasure(int w, int h) {
                int padding = Math.max(dp(24), (MeasureSpec.getSize(w) - dp(440)) / 2);
                if (padding != getPaddingLeft()) setPadding(padding, dp(14), padding, dp(26));
                super.onMeasure(w, h);
            }
        };
        content.setOrientation(LinearLayout.VERTICAL);
        Ui.pad(content, this, 24, 14, 24, 26);
        scroll.addView(content, new FrameLayout.LayoutParams(-1, -2));

        LinearLayout back = Ui.row(this);
        Ui.pad(back, this, 11, 0, 15, 0); back.setMinimumHeight(dp(46));
        back.setBackground(new RippleDrawable(ColorStateList.valueOf(0x2320334F), light.glassBack(back),
                Ui.rounded(this, Color.WHITE, 24)));
        back.addView(Ui.icon(this, R.drawable.ic_chevron_left, 17, BLUE));
        TextView backText = text(tr("Back", "Назад"), 13, BLUE, Ui.MEDIUM);
        backText.setPaddingRelative(dp(5), 0, 0, 0); back.addView(backText);
        back.setFocusable(true); back.setOnClickListener(v -> finish()); content.addView(back, Ui.lp(-2, -2));
        content.addView(new View(this), Ui.lp(-1, dp(88), 1));

        ImageView logo = new ImageView(this);
        logo.setImageResource(R.drawable.gosuslugi); logo.setScaleType(ImageView.ScaleType.FIT_CENTER);
        logo.setImportantForAccessibility(View.IMPORTANT_FOR_ACCESSIBILITY_NO);
        content.addView(logo, Ui.lp(dp(33), dp(36)));
        TextView heading = text(tr("Sign in with Gosuslugi", "Вход через Госуслуги"), russian ? 37 : 43, INK, Ui.MEDIUM);
        heading.setLetterSpacing(-0.055f);
        if (Build.VERSION.SDK_INT >= 28) heading.setAccessibilityHeading(true);
        put(content, heading, 12);
        TextView detail = text(tr("Enter your password and confirmation code only on the official Gosuslugi site.",
                "Вводите пароль и код подтверждения только на официальном сайте Госуслуг."), 15, MUTED, Ui.NORMAL);
        detail.setLineSpacing(dp(4), 1); put(content, detail, 12);

        button = Ui.row(this); button.setMinimumHeight(dp(58)); Ui.pad(button, this, 14, 8, 15, 8);
        button.setBackground(new RippleDrawable(ColorStateList.valueOf(0x38FFFFFF), Ui.rounded(this, INK, 30),
                Ui.rounded(this, Color.WHITE, 30)));
        mark = new LoadingMark(); button.addView(mark, Ui.lp(dp(23), dp(23))); mark.setVisibility(View.GONE);
        buttonText = text(tr("Open gosuslugi.ru", "Открыть gosuslugi.ru"), 15, Color.WHITE, Ui.MEDIUM);
        button.addView(buttonText, Ui.lp(0, -2, 1));
        arrow = Ui.icon(this, R.drawable.ic_arrow_up_right, 18, Color.WHITE); button.addView(arrow);
        button.setFocusable(true); button.setOnClickListener(v -> openOfficialSite()); put(content, button, 20);

        message = text("", 13, MUTED, Ui.NORMAL);
        message.setVisibility(View.GONE); message.setAccessibilityLiveRegion(View.ACCESSIBILITY_LIVE_REGION_POLITE);
        put(content, message, 10);
        put(content, text(tr("If Gosuslugi asks for a code, check the delivery method it shows: SMS or MAX.",
                "Если Госуслуги запросят код, проверьте указанный на сайте способ доставки: СМС или MAX."), 13, MUTED, Ui.NORMAL), 13);
        TextView scope = text(tr("Design preview only · does not connect your diary", "Предпросмотр дизайна · дневник не подключается"), 11, BLUE, Ui.MEDIUM);
        put(content, scope, 11);
        return root;
    }

    private void openOfficialSite() {
        if (opening) return;
        opening = true;
        message.setVisibility(View.GONE);
        button.setEnabled(false); arrow.setVisibility(View.GONE); mark.setVisibility(View.VISIBLE);
        buttonText.setPaddingRelative(dp(9), 0, 0, 0);
        buttonText.setText(tr("Opening browser…", "Открываем браузер…"));
        mark.start();
        // Let the new state draw before handing off. No login or preflight request is sent by Telos.
        button.postOnAnimation(() -> {
            if (isFinishing() || !opening) return;
            Intent intent = new Intent(Intent.ACTION_VIEW, OFFICIAL_SITE).addCategory(Intent.CATEGORY_BROWSABLE);
            try { startActivity(intent); }
            catch (ActivityNotFoundException | SecurityException unavailable) {
                buttonReady();
                message.setText(tr("No browser could open the site. Open gosuslugi.ru in a browser and try again.",
                        "Не удалось открыть браузер. Откройте gosuslugi.ru в браузере или попробуйте ещё раз."));
                message.setVisibility(View.VISIBLE);
            }
        });
    }

    private void buttonReady() {
        opening = false; mark.stop(); mark.setVisibility(View.GONE); arrow.setVisibility(View.VISIBLE);
        buttonText.setPaddingRelative(0, 0, 0, 0);
        buttonText.setText(tr("Open gosuslugi.ru", "Открыть gosuslugi.ru")); button.setEnabled(true);
    }

    @Override protected void onResume() { super.onResume(); light.start(); if (opening) buttonReady(); }
    @Override protected void onPause() { mark.stop(); light.stop(); super.onPause(); }
    @Override protected void onDestroy() { mark.stop(); super.onDestroy(); }

    private void put(LinearLayout target, View child, int margin) {
        LinearLayout.LayoutParams lp = Ui.lp(-1, -2); lp.topMargin = dp(margin); target.addView(child, lp);
    }
    private int dp(float v) { return Ui.dp(this, v); }
    private String tr(String en, String ru) { return russian ? ru : en; }
    private TextView text(String value, float size, int color, int weight) {
        TextView t = Ui.text(this, value, size, color, weight);
        if (Build.VERSION.SDK_INT >= 28) t.setTypeface(Typeface.create(Ui.font(this), weight, false));
        return t;
    }

    private final class LoadingMark extends View {
        final Paint paint = new Paint(Paint.ANTI_ALIAS_FLAG);
        final RectF arc = new RectF();
        ValueAnimator animation;
        float phase;
        LoadingMark() {
            super(OfficialSignInPreviewActivity.this);
            setImportantForAccessibility(IMPORTANT_FOR_ACCESSIBILITY_NO);
            paint.setStyle(Paint.Style.STROKE); paint.setStrokeWidth(dp(1.7f)); paint.setStrokeCap(Paint.Cap.ROUND);
        }
        @Override protected void onDraw(Canvas canvas) {
            float inset = dp(3);
            arc.set(inset, inset, getWidth()-inset, getHeight()-inset);
            paint.setColor(0x44FFFFFF); canvas.drawOval(arc, paint);
            paint.setColor(Color.WHITE);
            float stretch = (float)Math.sin(phase * 2 * Math.PI);
            canvas.drawArc(arc, -90 + 360 * phase, 105 + 39 * stretch, false, paint);
        }
        void start() {
            if (Settings.Global.getFloat(getContentResolver(), Settings.Global.ANIMATOR_DURATION_SCALE, 1) <= 0) return;
            animation = ValueAnimator.ofFloat(0, 1); animation.setDuration(1150);
            animation.setInterpolator(new LinearInterpolator()); animation.setRepeatCount(ValueAnimator.INFINITE);
            animation.addUpdateListener(a -> { phase = (float)a.getAnimatedValue(); invalidate(); }); animation.start();
        }
        void stop() { if (animation != null) { animation.cancel(); animation = null; } }
    }
}
