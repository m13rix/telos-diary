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
import android.view.animation.PathInterpolator;
import android.widget.Button;
import android.widget.FrameLayout;
import android.widget.ImageView;
import android.widget.LinearLayout;
import android.widget.TextView;

/** Presentation only: all actions and connection state come from the controller. */
final class ReconnectNotice extends FrameLayout {
    private final DiaryTheme theme;
    private static final PathInterpolator EASE = new PathInterpolator(.2f, .7f, .2f, 1f);
    private final Context host;
    private final DiaryPreferences presentation;
    private final DiaryGlass backdrop;
    private final View sheen;
    private final LinearLayout content, row;
    private final FrameLayout tile;
    private final ImageView icon;
    private final TextView title, body;
    private final Button primary, secondary;
    private final LinearLayout actions;
    private final ProgressStripe progress;
    private boolean shown;
    private String previousPhase = "";

    ReconnectNotice(Context host, View source, DiaryPreferences presentation) {
        super(host);
        this.host = host;
        theme = DiaryTheme.of(host);
        this.presentation = presentation;
        setBackground(Ui.rounded(host, theme.tone(0xFFF3F5F1, theme.surface), 24)); setClipToOutline(true);
        setElevation(dp(7)); setClickable(true);
        backdrop = new DiaryGlass(host, source, false, .50f);
        addView(backdrop, new LayoutParams(-1, -1));
        GradientDrawable glaze = new GradientDrawable(GradientDrawable.Orientation.TL_BR,
                theme.dark ? new int[]{0xD538393D, 0xC32B2C30, 0xB026272C}
                        : new int[]{0xC4FFFFFF, 0x92F7FCFA, 0xA7DDEAE8});
        glaze.setCornerRadius(dp(24)); glaze.setStroke(dp(1), theme.tone(0xEFFFFFFF, 0xAA737680));
        // Put the glaze behind the content, so labels retain full contrast.
        sheen = new View(host); sheen.setBackground(glaze);
        sheen.setImportantForAccessibility(IMPORTANT_FOR_ACCESSIBILITY_NO);
        addView(sheen, new LayoutParams(-1, -1));

        content = Ui.column(host); Ui.pad(content, host, 9, 4, 6, 4);
        addView(content, new LayoutParams(-1, -2));
        row = Ui.row(host); row.setMinimumHeight(dp(44));
        tile = new FrameLayout(host);
        icon = Ui.icon(host, R.drawable.ic_refresh, 16, theme.tone(0xFF375962, theme.onPaperAccent));
        tile.addView(icon, new LayoutParams(dp(16), dp(16), Gravity.CENTER));
        tile.setImportantForAccessibility(IMPORTANT_FOR_ACCESSIBILITY_NO_HIDE_DESCENDANTS);
        row.addView(tile, Ui.lp(dp(28), dp(28)));
        LinearLayout words = Ui.column(host); words.setPaddingRelative(dp(8), dp(4), dp(5), dp(4));
        title = Ui.text(host, "", 15, theme.tone(0xFF223138, theme.ink), Ui.SEMIBOLD); title.setLetterSpacing(-.022f);
        title.setAccessibilityLiveRegion(ACCESSIBILITY_LIVE_REGION_POLITE);
        body = Ui.text(host, "", 12, theme.tone(0xFF46585D, theme.muted), Ui.NORMAL);
        words.addView(title); words.addView(body);
        progress = new ProgressStripe(host);
        LinearLayout.LayoutParams progressLp = Ui.lp(dp(58), dp(3)); progressLp.topMargin = dp(3);
        words.addView(progress, progressLp);
        row.addView(words, Ui.lp(0, -2, 1)); content.addView(row);

        actions = Ui.row(host);
        primary = button(true); secondary = button(false);
        actions.addView(primary, Ui.lp(0, -2, 1)); actions.addView(secondary, Ui.lp(0, -2, 1));
        content.addView(actions, Ui.lp(-1, -2));
        setVisibility(GONE);
    }

    @Override protected void onMeasure(int widthSpec, int heightSpec) {
        placeActions(MeasureSpec.getSize(widthSpec));
        // A MATCH_PARENT glass layer in a WRAP_CONTENT FrameLayout can claim all
        // available height. Size from content alone, then fit both layers to it.
        measureChild(content, widthSpec, heightSpec);
        int width = resolveSize(content.getMeasuredWidth(), widthSpec);
        int height = resolveSize(content.getMeasuredHeight(), heightSpec);
        setMeasuredDimension(width, height);
        int glassWidth = MeasureSpec.makeMeasureSpec(width, MeasureSpec.EXACTLY);
        int glassHeight = MeasureSpec.makeMeasureSpec(height, MeasureSpec.EXACTLY);
        backdrop.measure(glassWidth, glassHeight);
        sheen.measure(glassWidth, glassHeight);
    }

    private void placeActions(int width) {
        if (actions.getVisibility() == GONE) return;
        int words = (int) Math.ceil(Math.max(textWidth(title), textWidth(body)));
        boolean inline = width >= dp(63) + words + buttonWidth(primary) + buttonWidth(secondary);
        if ((actions.getParent() == row) == inline) return;
        ((LinearLayout) actions.getParent()).removeView(actions);
        if (inline) row.addView(actions, Ui.lp(-2, -2));
        else content.addView(actions, Ui.lp(-1, -2));
        primary.setLayoutParams(inline ? Ui.lp(-2, -2) : Ui.lp(0, -2, 1));
        secondary.setLayoutParams(inline ? Ui.lp(-2, -2) : Ui.lp(0, -2, 1));
    }

    private float textWidth(TextView view) {
        return view.getVisibility() == GONE ? 0 : android.text.Layout.getDesiredWidth(view.getText(), view.getPaint());
    }

    private int buttonWidth(Button v) {
        return v.getVisibility() == GONE ? 0 : Math.max(dp(44), (int) Math.ceil(textWidth(v)) + v.getPaddingLeft() + v.getPaddingRight());
    }

    private int dp(float d) { return Ui.dp(host, d); }
    private String tr(String en, String ru) { return presentation.tr(en, ru); }
    private boolean motionAllowed() {
        return Build.VERSION.SDK_INT < 26 || android.animation.ValueAnimator.areAnimatorsEnabled();
    }

    private Button button(boolean strong) {
        Button v = new Button(host); v.setAllCaps(false); v.setStateListAnimator(null);
        v.setTextSize(13); v.setTextColor(strong ? theme.onAction : theme.tone(0xFF344D54, theme.onPaperAccent));
        v.setTypeface(Build.VERSION.SDK_INT >= 28 ? Typeface.create(Ui.font(host), Ui.MEDIUM, false) : Ui.font(host));
        Ui.pad(v, host, 9, 3, 9, 3);
        v.setMinHeight(dp(44)); v.setMinimumHeight(dp(44));
        v.setMinWidth(dp(44)); v.setMinimumWidth(dp(44));
        v.setGravity(Gravity.CENTER);
        v.setBackground(new RippleDrawable(ColorStateList.valueOf(strong ? theme.tone(0x33FFFFFF, 0x3317181B) : theme.tone(0x1C355A65, theme.ripple)),
                Ui.rounded(host, strong ? theme.tone(0xFF34535B, theme.action) : Color.TRANSPARENT, 22), Ui.rounded(host, Color.WHITE, 22)));
        return v;
    }

    private static void bind(Button b, String label, Runnable action) {
        if (!TextUtils.equals(b.getText(), label)) b.setText(label);
        b.setVisibility(label == null ? GONE : VISIBLE);
        b.setOnClickListener(action == null ? null : v -> action.run());
    }

    void render(ReauthController.State state) {
        if (state == null || "hidden".equals(state.phase)) {
            if (!shown) return;
            shown = false; previousPhase = "";
            setImportantForAccessibility(IMPORTANT_FOR_ACCESSIBILITY_NO_HIDE_DESCENDANTS);
            animate().cancel(); content.animate().cancel(); content.setAlpha(1f); content.setTranslationY(0);
            // Old buttons must not stay interactive as the surface slides out.
            primary.setEnabled(false); secondary.setEnabled(false); progress.setVisibility(GONE);
            if (!motionAllowed()) { setVisibility(GONE); return; }
            animate().alpha(0f).translationY(dp(8)).setInterpolator(EASE).setDuration(150)
                    .withEndAction(() -> { if (!shown) setVisibility(GONE); }).start();
            return;
        }
        boolean entering = !shown;
        boolean changed = !previousPhase.equals(state.phase);
        shown = true; previousPhase = state.phase;
        String heading = state.title, description = state.body;
        switch (state.phase) {
            case "starting": case "login": case "waiting":
                heading = tr("Reconnecting diary", "Подключаем дневник"); description = ""; break;
            case "confirming":
                heading = tr("Finishing sign-in", "Завершаем вход"); description = ""; break;
            case "ready":
                heading = tr("Code ready", "Код готов"); description = ""; break;
            case "otp":
                description = state.progress ? tr("Check SMS or MAX.", "Проверьте SMS или MAX.")
                        : tr("Allow access, then try again.", "Разрешите доступ, затем попробуйте снова.");
                break;
            case "setup":
                description = tr("Set up reconnection or sign in manually.", "Настройте автоподключение или войдите вручную."); break;
            case "failed":
                heading = tr("Couldn’t reconnect", "Не удалось подключиться"); break;
            default: break;
        }
        if (!TextUtils.equals(title.getText(), heading)) title.setText(heading);
        if (!TextUtils.equals(body.getText(), description)) body.setText(description);
        body.setVisibility(TextUtils.isEmpty(description) ? GONE : VISIBLE);
        progress.setVisibility(state.progress ? VISIBLE : GONE);
        if (changed || entering) {
            boolean ready = "ready".equals(state.phase), failed = "failed".equals(state.phase);
            icon.setImageResource(ready ? R.drawable.ic_check : "otp".equals(state.phase) ? R.drawable.ic_message : R.drawable.ic_refresh);
            icon.setImageTintList(ColorStateList.valueOf(failed ? theme.tone(0xFF874E49, theme.danger) : theme.tone(0xFF375962, theme.onPaperAccent)));
            tile.setBackground(Ui.stroked(host, failed ? theme.tone(0xFFF4E5DF, theme.dangerSoft) : theme.tone(0xF0DEEBE7, 0xFF3E3F44), theme.tone(0xD5FFFFFF, theme.edge), 10, .8f));
        }
        primary.setEnabled(true); secondary.setEnabled(true);
        bind(primary, state.primary, state.primaryAction); bind(secondary, state.secondary, state.secondaryAction);
        actions.setVisibility(state.primary == null && state.secondary == null ? GONE : VISIBLE);
        setImportantForAccessibility(IMPORTANT_FOR_ACCESSIBILITY_AUTO);
        setVisibility(VISIBLE);
        boolean motion = motionAllowed();
        if (entering) {
            animate().cancel();
            setAlpha(motion ? 0f : 1f); setTranslationY(motion ? dp(10) : 0);
            if (motion) animate().alpha(1f).translationY(0).setDuration(270).setInterpolator(EASE)
                    .withEndAction(backdrop::refresh).start();
            else backdrop.refresh();
        } else if (changed && motion) {
            content.animate().cancel(); content.setAlpha(.62f); content.setTranslationY(dp(3));
            content.animate().alpha(1f).translationY(0).setDuration(235).setInterpolator(EASE).start();
        }
    }
}
