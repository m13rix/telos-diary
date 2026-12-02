package com.telos.localoplog.app;

import android.content.Context;
import android.content.res.ColorStateList;
import android.graphics.Color;
import android.graphics.Typeface;
import android.graphics.drawable.GradientDrawable;
import android.graphics.drawable.RippleDrawable;
import android.os.Build;
import android.text.TextUtils;
import android.view.Gravity;
import android.view.View;
import android.widget.FrameLayout;
import android.widget.ImageView;
import android.widget.LinearLayout;
import android.widget.TextView;

/** One frosted dock, one moving lens; the same progress drives page and dock motion. */
final class DiaryTabDock extends FrameLayout {
    private final DiaryTheme theme;
    private final DiaryGlass glass;
    private final View lens;
    private final Tab[] tabs = new Tab[3];
    private float progress;
    private int selected, leaving;

    DiaryTabDock(Context c, View backdrop, DiaryPreferences language, Runnable onDiary, Runnable onGrades, Runnable onSettings) {
        super(c);
        theme = DiaryTheme.of(c);
        setBackground(Ui.rounded(c, theme.surface, 36));
        setClipToOutline(true);
        setElevation(dp(8));
        setForeground(Ui.stroked(c, Color.TRANSPARENT, theme.edge, 36, 0.75f));
        glass = new DiaryGlass(c, backdrop, false, 0.55f);
        addView(glass, new FrameLayout.LayoutParams(-1, -1));

        lens = new View(c);
        lens.setImportantForAccessibility(IMPORTANT_FOR_ACCESSIBILITY_NO);
        GradientDrawable shade = new GradientDrawable(GradientDrawable.Orientation.TL_BR,
                theme.dark ? new int[]{theme.action, 0xFFF1F1F1} : new int[]{0xF331332E, 0xFC171715});
        shade.setCornerRadius(dp(30));
        shade.setStroke(Math.max(1, dp(0.65f)), theme.tone(0x48FFFFFF, Color.WHITE));
        lens.setBackground(shade);
        addView(lens, new FrameLayout.LayoutParams(0, 0));

        LinearLayout row = Ui.row(c);
        Ui.pad(row, c, 7, 7, 7, 7);
        tabs[0] = new Tab(R.drawable.ic_calendar_days, language.tr("Diary", "Дневник"), onDiary);
        tabs[1] = new Tab(R.drawable.ic_chart, language.tr("Grades", "Оценки"), onGrades);
        tabs[2] = new Tab(R.drawable.ic_settings, language.tr("Settings", "Настройки"), onSettings);
        for (Tab tab : tabs) row.addView(tab, Ui.lp(0, -1, 1));
        addView(row, new FrameLayout.LayoutParams(-1, -1));
        select(0);
    }

    void select(int selected) {
        if (this.selected != selected) { leaving = this.selected; this.selected = selected; }
        for (int i = 0; i < tabs.length; i++) tabs[i].setSelected(i == selected);
    }

    void preview(int neighbor) { leaving = neighbor; }

    void position(float amount) {
        progress = amount;
        moveLens();
    }

    void refresh() { glass.refresh(); }
    private int dp(float v) { return Ui.dp(getContext(), v); }

    @Override protected void onLayout(boolean changed, int l, int t, int r, int b) {
        super.onLayout(changed, l, t, r, b);
        moveLens();
    }

    private void moveLens() {
        if (tabs[0].getWidth() == 0) return;
        int segment = Math.min(tabs.length - 2, (int)progress);
        Tab from = tabs[segment], to = tabs[segment + 1];
        float t = progress - segment;
        float a = from.getLeft() + from.getWidth() / 2f, b = to.getLeft() + to.getWidth() / 2f;
        float center = a + (b - a) * t;
        float width = from.getWidth() + (to.getWidth() - from.getWidth()) * t - dp(4) + dp(9) * 4f * t * (1f - t);
        int left = Math.round(center - width / 2f), top = from.getTop();
        lens.layout(left, top, left + Math.round(width), top + from.getHeight());
        for (int i = 0; i < tabs.length; i++) {
            float active = i == selected || i == leaving ? 1f - Math.abs(i - progress) : 0f;
            tabs[i].position(active, center, width);
        }
    }

    private final class Tab extends FrameLayout {
        final ImageView icon;
        final TextView label;

        Tab(int symbol, String name, Runnable action) {
            super(DiaryTabDock.this.getContext());
            setContentDescription(name);
            setFocusable(true);
            setBackground(new RippleDrawable(ColorStateList.valueOf(theme.ripple), null, Ui.rounded(getContext(), Color.WHITE, 30)));
            icon = Ui.icon(getContext(), symbol, 21, theme.tone(theme.ink, theme.muted));
            icon.setImportantForAccessibility(IMPORTANT_FOR_ACCESSIBILITY_NO);
            addView(icon, new FrameLayout.LayoutParams(dp(21), dp(21), Gravity.CENTER));
            label = Ui.text(getContext(), name, 13, theme.onAction, Ui.MEDIUM);
            if (Build.VERSION.SDK_INT >= 28) label.setTypeface(Typeface.create(Ui.font(getContext()), Ui.MEDIUM, false));
            label.setSingleLine(true);
            label.setEllipsize(TextUtils.TruncateAt.END);
            label.setImportantForAccessibility(IMPORTANT_FOR_ACCESSIBILITY_NO);
            label.setAlpha(0f);
            addView(label, new FrameLayout.LayoutParams(-2, -2, Gravity.CENTER));
            setOnClickListener(v -> {
                performHapticFeedback(android.view.HapticFeedbackConstants.CLOCK_TICK);
                action.run();
            });
        }

        @Override protected void onMeasure(int w, int h) {
            int limit = Math.max(1, MeasureSpec.getSize(w) - dp(40));
            if (label.getMaxWidth() != limit) label.setMaxWidth(limit);
            super.onMeasure(w, h);
        }

        void position(float active, float center, float width) {
            float dir = getLayoutDirection() == LAYOUT_DIRECTION_RTL ? -1f : 1f;
            float reveal = smooth((active - 0.53f) / 0.47f);
            icon.setTranslationX(-dir * (label.getMeasuredWidth() + dp(7)) * 0.5f * reveal);
            label.setTranslationX(dir * (dp(14) + dp(5) * (1f - reveal)));
            label.setAlpha(reveal);
            float x = getLeft() + getWidth() / 2f + icon.getTranslationX();
            float inside = smooth((width / 2f - Math.abs(x - center) + dp(5)) / dp(10));
            int a = theme.tone(theme.ink, theme.muted), b = theme.onAction;
            icon.setColorFilter(Color.rgb(
                    Math.round(Color.red(a) + (Color.red(b)-Color.red(a))*inside),
                    Math.round(Color.green(a) + (Color.green(b)-Color.green(a))*inside),
                    Math.round(Color.blue(a) + (Color.blue(b)-Color.blue(a))*inside)));
        }
    }

    private static float smooth(float f) {
        f = Math.max(0f, Math.min(1f, f));
        return f * f * (3f - 2f * f);
    }
}
