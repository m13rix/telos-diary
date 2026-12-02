package com.telos.localoplog.app;

import android.content.Context;
import android.content.res.ColorStateList;
import android.graphics.Color;
import android.graphics.Paint;
import android.graphics.Typeface;
import android.graphics.drawable.GradientDrawable;
import android.graphics.drawable.RippleDrawable;
import android.text.TextUtils;
import android.view.Gravity;
import android.view.View;
import android.view.ViewGroup;
import android.widget.FrameLayout;
import android.widget.ImageView;
import android.widget.LinearLayout;
import android.widget.TextView;

import com.telos.localoplog.core.Board;

/** Shared presentation helpers for the redesigned mobile interface. Text is always text. */
public final class Ui {
    private Ui() {}

    public static final int BG = 0xFFF7F8FA;
    public static final int PAPER = 0xFFFFFFFF;
    public static final int FG = 0xFF202733;
    public static final int MUTED = 0xFF677181;
    public static final int MUTED_STRONG = 0xFF536071;
    public static final int LINE = 0xFFE6E9EF;
    public static final int LINE_STRONG = 0xFFCBD2DD;
    public static final int ACCENT = 0xFF345DDB;
    public static final int ACCENT_FG = 0xFFFFFFFF;
    public static final int ACCENT_SOFT = 0xFFEDF2FF;
    public static final int OK = 0xFF26705C;
    public static final int OK_SOFT = 0xFFEDF7F1;
    public static final int WARN = 0xFF865D1B;
    public static final int WARN_SOFT = 0xFFFFF7E6;
    public static final int DANGER = 0xFFB34545;
    public static final int DANGER_SOFT = 0xFFFFF0EF;

    public static final int NORMAL = 400;
    public static final int MEDIUM = 500;
    public static final int SEMIBOLD = 600;

    private static Typeface onest;
    private static boolean onestTried;

    public static Typeface font(Context c) {
        if (!onestTried) {
            onestTried = true;
            try {
                onest = Typeface.createFromAsset(c.getAssets(), "fonts/Onest.ttf");
            } catch (RuntimeException e) {
                onest = Typeface.DEFAULT;
            }
        }
        return onest;
    }

    public static int dp(Context c, float v) {
        return Math.round(c.getResources().getDisplayMetrics().density * v);
    }

    public static int px(Context c, float v) {
        return Math.round(v * c.getResources().getDisplayMetrics().density);
    }

    public static TextView text(Context c, CharSequence s, float sp, int color, int weight) {
        TextView t = new TextView(c);
        t.setText(s);
        t.setTextSize(sp);
        t.setTextColor(color);
        t.setTypeface(font(c), weight >= SEMIBOLD ? Typeface.BOLD : Typeface.NORMAL);
        t.setIncludeFontPadding(false);
        t.setLineSpacing(dp(c, 2), 1f);
        return t;
    }

    /** Legacy callers used a boolean for emphasis. */
    public static TextView text(Context c, String s, int size, int color, boolean bold) {
        return text(c, s, size, color, bold ? SEMIBOLD : NORMAL);
    }

    public static void weight(TextView t, Context c, int weight) {
        t.setTypeface(font(c), weight >= SEMIBOLD ? Typeface.BOLD : Typeface.NORMAL);
    }

    public static void tabular(TextView v) {
        v.setFontFeatureSettings("tnum");
    }

    public static void strike(TextView v, boolean struck) {
        int flags = v.getPaintFlags();
        v.setPaintFlags(struck ? flags | Paint.STRIKE_THRU_TEXT_FLAG : flags & ~Paint.STRIKE_THRU_TEXT_FLAG);
    }

    public static GradientDrawable rounded(Context c, int color, float radiusDp) {
        GradientDrawable d = new GradientDrawable();
        d.setColor(color);
        d.setCornerRadius(dp(c, radiusDp));
        return d;
    }

    public static GradientDrawable stroked(Context c, int color, int strokeColor, float radiusDp, float strokeDp) {
        GradientDrawable d = rounded(c, color, radiusDp);
        d.setStroke(Math.max(1, dp(c, strokeDp)), strokeColor);
        return d;
    }

    public static View divider(Context c) {
        View v = new View(c);
        v.setBackgroundColor(DiaryTheme.of(c).line);
        LinearLayout.LayoutParams lp = new LinearLayout.LayoutParams(ViewGroup.LayoutParams.MATCH_PARENT, Math.max(1, dp(c, 0.7f)));
        v.setLayoutParams(lp);
        return v;
    }

    public static View divider(Context c, int color) {
        View v = divider(c);
        v.setBackgroundColor(color);
        return v;
    }

    public static LinearLayout column(Context c) {
        LinearLayout l = new LinearLayout(c);
        l.setOrientation(LinearLayout.VERTICAL);
        return l;
    }

    public static LinearLayout row(Context c) {
        LinearLayout l = new LinearLayout(c);
        l.setOrientation(LinearLayout.HORIZONTAL);
        l.setGravity(Gravity.CENTER_VERTICAL);
        return l;
    }

    public static LinearLayout.LayoutParams lp(int w, int h) {
        return new LinearLayout.LayoutParams(w, h);
    }

    public static LinearLayout.LayoutParams lp(int w, int h, float weight) {
        return new LinearLayout.LayoutParams(w, h, weight);
    }

    public static View space(Context c, int heightDp) {
        View v = new View(c);
        v.setLayoutParams(new LinearLayout.LayoutParams(ViewGroup.LayoutParams.MATCH_PARENT, dp(c, heightDp)));
        return v;
    }

    public static void pad(View v, Context c, float l, float t, float r, float b) {
        v.setPadding(dp(c, l), dp(c, t), dp(c, r), dp(c, b));
    }

    public static void margins(View v, Context c, float l, float t, float r, float b) {
        ViewGroup.LayoutParams raw = v.getLayoutParams();
        if (!(raw instanceof ViewGroup.MarginLayoutParams)) {
            raw = new LinearLayout.LayoutParams(ViewGroup.LayoutParams.MATCH_PARENT, ViewGroup.LayoutParams.WRAP_CONTENT);
        }
        ViewGroup.MarginLayoutParams m = (ViewGroup.MarginLayoutParams) raw;
        m.leftMargin = dp(c, l);
        m.topMargin = dp(c, t);
        m.rightMargin = dp(c, r);
        m.bottomMargin = dp(c, b);
        v.setLayoutParams(m);
    }

    public static ImageView icon(Context c, int res, float sizeDp, int color) {
        ImageView v = new ImageView(c);
        v.setImageResource(res);
        v.setColorFilter(color);
        v.setScaleType(ImageView.ScaleType.CENTER_INSIDE);
        v.setLayoutParams(new LinearLayout.LayoutParams(dp(c, sizeDp), dp(c, sizeDp)));
        return v;
    }

    public static RippleDrawable ripple(Context c, int contentColor, float radiusDp) {
        GradientDrawable content = rounded(c, contentColor, radiusDp);
        GradientDrawable mask = rounded(c, 0xFFFFFFFF, radiusDp);
        return new RippleDrawable(ColorStateList.valueOf(DiaryTheme.of(c).tone(0x22345DDB, 0x24FFFFFF)), content, mask);
    }

    /** A 44 dp touch target around a 24 dp glyph, with an accessible name. */
    public static FrameLayout iconButton(Context c, int res, String desc, int color, View.OnClickListener l) {
        FrameLayout f = new FrameLayout(c);
        f.setContentDescription(desc);
        f.setClickable(true);
        f.setFocusable(true);
        f.setBackground(ripple(c, Color.TRANSPARENT, 10));
        ImageView img = icon(c, res, 20, color);
        FrameLayout.LayoutParams lp = new FrameLayout.LayoutParams(dp(c, 20), dp(c, 20), Gravity.CENTER);
        img.setLayoutParams(lp);
        f.addView(img);
        f.setLayoutParams(new LinearLayout.LayoutParams(dp(c, 44), dp(c, 44)));
        f.setOnClickListener(l);
        return f;
    }

    public static FrameLayout iconButton(Context c, int res, String desc, int color, float sizeDp, View.OnClickListener l) {
        FrameLayout f = iconButton(c, res, desc, color, l);
        f.setLayoutParams(new LinearLayout.LayoutParams(dp(c, sizeDp), dp(c, sizeDp)));
        return f;
    }

    public static TextView primary(Context c, CharSequence label, View.OnClickListener l) {
        DiaryTheme theme = DiaryTheme.of(c);
        return filledButton(c, label, theme.tone(ACCENT, theme.action), theme.onAction, l);
    }

    public static TextView secondary(Context c, CharSequence label, View.OnClickListener l) {
        DiaryTheme theme = DiaryTheme.of(c);
        TextView t = filledButton(c, label, theme.surface, theme.tone(FG, theme.ink), l);
        t.setBackground(stroked(c, theme.surface, theme.line, 9, 1));
        return t;
    }

    public static TextView dangerButton(Context c, CharSequence label, View.OnClickListener l) {
        DiaryTheme theme = DiaryTheme.of(c);
        return filledButton(c, label, theme.tone(DANGER, theme.dangerSoft), theme.tone(Color.WHITE, theme.danger), l);
    }

    public static TextView filledButton(Context c, CharSequence label, int bg, int fg, View.OnClickListener l) {
        TextView t = text(c, label, 13, fg, MEDIUM);
        t.setGravity(Gravity.CENTER);
        t.setMinHeight(dp(c, 50));
        t.setPadding(dp(c, 14), dp(c, 12), dp(c, 14), dp(c, 12));
        t.setBackground(ripple(c, bg, 9));
        t.setClickable(true);
        t.setFocusable(true);
        t.setOnClickListener(l);
        t.setMaxLines(1);
        t.setEllipsize(TextUtils.TruncateAt.END);
        return t;
    }

    public static TextView ghost(Context c, CharSequence label, View.OnClickListener l) {
        TextView t = text(c, label, 13, DiaryTheme.of(c).accent, MEDIUM);
        t.setGravity(Gravity.CENTER);
        t.setMinHeight(dp(c, 44));
        t.setPadding(dp(c, 10), dp(c, 10), dp(c, 10), dp(c, 10));
        t.setBackground(ripple(c, Color.TRANSPARENT, 9));
        t.setClickable(true);
        t.setFocusable(true);
        t.setOnClickListener(l);
        return t;
    }

    public static TextView textButton(Context c, CharSequence label, int color, View.OnClickListener l) {
        TextView t = text(c, label, 12, color, MEDIUM);
        t.setGravity(Gravity.CENTER);
        t.setMinHeight(dp(c, 44));
        t.setPadding(dp(c, 8), dp(c, 8), dp(c, 8), dp(c, 8));
        t.setClickable(true);
        t.setFocusable(true);
        t.setBackground(ripple(c, Color.TRANSPARENT, 9));
        t.setOnClickListener(l);
        return t;
    }

    public static int colorForGrade(String value) {
        if (value == null) return 0xFF546E7A;
        String v = value.replace(',', '.').trim();
        try {
            double n = Double.parseDouble(v);
            if (n >= 4.5) return OK;
            if (n >= 3.5) return ACCENT;
            if (n >= 2.5) return WARN;
            return DANGER;
        } catch (NumberFormatException e) {
            return 0xFF546E7A;
        }
    }

    public static int softForGrade(String value) {
        int c = colorForGrade(value);
        if (c == OK) return OK_SOFT;
        if (c == ACCENT) return ACCENT_SOFT;
        if (c == WARN) return WARN_SOFT;
        if (c == DANGER) return DANGER_SOFT;
        return 0xFFF2F4F7;
    }

    public static int color(Context c, String state) {
        switch (state == null ? "" : state) {
            case "text": return OK;
            case "none": return WARN;
            case "unknown": return ACCENT;
            case "disputed": return DANGER;
            case "held": return WARN;
            default: return MUTED_STRONG;
        }
    }

    public static String suffix(Board.EntryRow e) {
        switch (e.effect) {
            case PENDING_ADD: return " · ещё не отправлено";
            case PENDING_REMOVE: return " · удаляется…";
            case PENDING_UNDO: return " · отменяется…";
            case REJECTED: return " · не принято";
            case BLOCKED: return " · не отправлено";
            default: return "";
        }
    }

    /** A bottom sheet: rounded white surface, scrollable, dimmed background. */
    public static android.app.Dialog sheet(android.app.Activity a, View body) {
        android.app.Dialog d = new android.app.Dialog(a);
        d.requestWindowFeature(android.view.Window.FEATURE_NO_TITLE);
        android.widget.ScrollView scroll = new android.widget.ScrollView(a);
        scroll.setFillViewport(false);
        scroll.setClipToPadding(false);
        DiaryTheme theme = DiaryTheme.of(a);
        scroll.setBackground(rounded(a, theme.raised, 16));
        scroll.addView(body);
        d.setContentView(scroll);
        android.view.Window w = d.getWindow();
        if (w != null) {
            w.setBackgroundDrawable(new android.graphics.drawable.ColorDrawable(android.graphics.Color.TRANSPARENT));
            w.setLayout(ViewGroup.LayoutParams.MATCH_PARENT, ViewGroup.LayoutParams.WRAP_CONTENT);
            w.setGravity(Gravity.BOTTOM);
            w.addFlags(android.view.WindowManager.LayoutParams.FLAG_DIM_BEHIND);
            android.view.WindowManager.LayoutParams lp = w.getAttributes();
            lp.dimAmount = 0.35f;
            w.setAttributes(lp);
            theme.window(w, theme.canvas, theme.canvas);
            w.setSoftInputMode(android.view.WindowManager.LayoutParams.SOFT_INPUT_ADJUST_RESIZE);
        }
        d.setCanceledOnTouchOutside(true);
        return d;
    }

    public static int alpha(int color, float a) {
        return Color.argb(Math.round(255 * a), Color.red(color), Color.green(color), Color.blue(color));
    }
}
