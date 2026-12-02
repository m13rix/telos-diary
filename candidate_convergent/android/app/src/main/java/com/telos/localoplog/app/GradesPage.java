package com.telos.localoplog.app;

import android.animation.ValueAnimator;
import android.app.Activity;
import android.app.Dialog;
import android.content.Intent;
import android.content.res.ColorStateList;
import android.graphics.Color;
import android.graphics.Typeface;
import android.graphics.drawable.ColorDrawable;
import android.graphics.drawable.RippleDrawable;
import android.os.Build;
import android.os.Bundle;
import android.os.Handler;
import android.os.Looper;
import android.provider.Settings;
import android.text.TextUtils;
import android.view.Gravity;
import android.view.HapticFeedbackConstants;
import android.view.View;
import android.view.ViewGroup;
import android.view.Window;
import android.view.WindowManager;
import android.view.accessibility.AccessibilityNodeInfo;
import android.view.animation.PathInterpolator;
import android.widget.FrameLayout;
import android.widget.ImageView;
import android.widget.LinearLayout;
import android.widget.ScrollView;
import android.widget.TextView;

import com.telos.localoplog.core.Dates;
import com.telos.localoplog.core.Engine;
import com.telos.localoplog.core.GradeScale;
import com.telos.localoplog.core.Json;
import com.telos.localoplog.core.Net;

import java.math.BigDecimal;
import java.text.Collator;
import java.text.SimpleDateFormat;
import java.util.ArrayList;
import java.util.Date;
import java.util.LinkedHashMap;
import java.util.List;
import java.util.Locale;
import java.util.Map;
import java.util.Objects;
import java.util.TimeZone;
import java.util.concurrent.ExecutorService;
import java.util.concurrent.Executors;

/** Private grades from the connected diary snapshot. */
final class GradesPage {
    private final DiaryTheme theme;
    private final ExecutorService io = Executors.newSingleThreadExecutor();
    private final Handler main = new Handler(Looper.getMainLooper());
    private final PathInterpolator ease = new PathInterpolator(0.20f, 0f, 0f, 1f);
    private final List<Mark> marks = new ArrayList<>();
    private final List<OfficialAverage> officialAverages = new ArrayList<>();
    private final List<Period> years = new ArrayList<>(), periods = new ArrayList<>();
    private final Map<String, SubjectCard> cards = new LinkedHashMap<>();
    private final Activity host;
    private final Prefs prefs;
    private final DiaryPreferences presentation;
    private final Runnable refreshDock;
    private FrameLayout root;
    private DiaryScrollView scroll;
    private DiaryGlass headerGlass;
    private LinearLayout body, filters;
    private TextView yearLabel, periodLabel, status;
    private View refresh;
    private String yearId = "", periodId = "", expandedSubject = "", error = "";
    private boolean loading, loaded, connected, providerUpdatePending, renderPending;
    private long updatedAt;
    private Map<String, Object> lastPayload;
    private boolean active, disposed, refreshOnReturn;
    private long requestedUpdate;
    private int restoredScroll;

    private static final class Mark {
        String subject, subjectId, period, value, second, date, work, comment;
        BigDecimal weight;
        boolean weightSupplied;
    }

    private static final class OfficialAverage {
        final String subject, subjectId, period, displayed;
        final boolean forecast;
        OfficialAverage(Map<String, Object> data) {
            subject = Json.str(data, "subject", ""); subjectId = Json.str(data, "subjectId", "");
            period = Json.str(data, "period", "");
            displayed = GradeScale.officialDisplay(data.get("average"), (int) Json.num(data, "precision", 0));
            forecast = "forecast".equals(Json.str(data, "source", ""));
        }
        boolean valid() { return !subject.isEmpty() && !period.isEmpty() && !displayed.isEmpty(); }
    }

    private static final class Period {
        final String id, name, from, to, year;
        Period(Map<String, Object> data) {
            id = Json.str(data, "id", ""); name = Json.str(data, "name", id);
            from = Json.str(data, "from", ""); to = Json.str(data, "to", ""); year = Json.str(data, "year", "");
        }
    }

    private static final class Score {
        final Mark mark;
        final String value;
        Score(Mark mark, String value) { this.mark = mark; this.value = value; }
    }

    GradesPage(Activity host, Prefs prefs, DiaryPreferences presentation, Bundle state, Runnable refreshDock) {
        this.host = host; theme = DiaryTheme.of(host); this.prefs = prefs; this.presentation = presentation; this.refreshDock = refreshDock;
        if (state != null) {
            yearId = state.getString("year", ""); periodId = state.getString("period", "");
            expandedSubject = state.getString("expanded", ""); restoredScroll = state.getInt("scroll");
        }
        buildShell();
    }

    View view() { return root; }
    void scrollToTop() { scroll.smoothScrollTo(0, 0); }

    Bundle save() {
        Bundle state = new Bundle();
        state.putString("year", yearId); state.putString("period", periodId);
        state.putString("expanded", expandedSubject);
        state.putInt("scroll", loaded ? scroll.getScrollY() : restoredScroll);
        return state;
    }

    void preparePreview() { if (!loaded) load(); }

    void setActive(boolean active) {
        this.active = active;
        if (!active) return;
        if (!loaded || refreshOnReturn) {
            refreshOnReturn = false; load();
        } else applyProviderUpdate();
    }

    void providerUpdated(long timestamp) {
        if (timestamp <= updatedAt || timestamp == requestedUpdate) return;
        requestedUpdate = timestamp; providerUpdatePending = true;
        applyProviderUpdate();
    }

    void dispose() {
        disposed = true;
        cancelCardMotion();
        io.shutdownNow();
        main.removeCallbacksAndMessages(null);
    }

    private int dp(float v) { return Ui.dp(host, v); }
    private String tr(String en, String ru) { return presentation.tr(en, ru); }
    private boolean motion() { return Settings.Global.getFloat(host.getContentResolver(), Settings.Global.ANIMATOR_DURATION_SCALE, 1f) > 0; }
    private void tick(View v) { v.performHapticFeedback(HapticFeedbackConstants.CLOCK_TICK); }
    private TextView text(String value, float size, int color, int weight) {
        TextView t = Ui.text(host, value, size, color, weight);
        if (Build.VERSION.SDK_INT >= 28) t.setTypeface(Typeface.create(Ui.font(host), weight, false));
        return t;
    }
    private RippleDrawable ripple(int fill, float radius) {
        return new RippleDrawable(ColorStateList.valueOf(theme.tone(0x18171715, 0x24FFFFFF)), Ui.rounded(host, fill, radius), Ui.rounded(host, Color.WHITE, radius));
    }
    private void refreshGlass() {
        headerGlass.refresh(); refreshDock.run();
    }

    private void buildShell() {
        root = new FrameLayout(host);
        root.setBackgroundColor(theme.canvas);
        scroll = new DiaryScrollView(host);
        scroll.setVerticalScrollBarEnabled(false);
        scroll.setFillViewport(true);
        scroll.setClipToPadding(false);
        scroll.setPadding(dp(16), dp(72), dp(16), dp(106));
        body = Ui.column(host);
        scroll.addView(body);
        root.addView(scroll, new FrameLayout.LayoutParams(-1, -1));
        headerGlass = new DiaryGlass(host, body, true, 0.32f);
        root.addView(headerGlass, new FrameLayout.LayoutParams(-1, dp(72), Gravity.TOP));

        LinearLayout page = Ui.column(host);
        LinearLayout top = Ui.row(host);
        Ui.pad(top, host, 16, 10, 16, 8);
        TextView title = text(tr("Grades", "Оценки"), 30, theme.ink, Ui.NORMAL);
        title.setLetterSpacing(-0.045f);
        if (Build.VERSION.SDK_INT >= 28) title.setAccessibilityHeading(true);
        top.addView(title, Ui.lp(0, -2, 1));
        refresh = Ui.iconButton(host, R.drawable.ic_refresh, tr("Refresh grades", "Обновить оценки"), theme.ink, 48, v -> { tick(v); load(); });
        refresh.setBackground(ripple(theme.tone(0xACFFFFFF, 0xFF2B2C30), 27));
        top.addView(refresh, Ui.lp(dp(48), dp(48)));
        page.addView(top);

        filters = Ui.row(host);
        Ui.pad(filters, host, 16, 0, 16, 12);
        yearLabel = text("", 12, theme.ink, Ui.MEDIUM);
        periodLabel = text("", 12, theme.ink, Ui.MEDIUM);
        LinearLayout.LayoutParams left = Ui.lp(0, -2, 1);
        left.setMarginEnd(dp(8));
        filters.addView(filter(yearLabel, R.drawable.ic_calendar_days, () -> choose(true)), left);
        filters.addView(filter(periodLabel, 0, () -> choose(false)), Ui.lp(0, -2, 1));
        filters.setVisibility(View.GONE);
        page.addView(filters);
        root.addView(page, new FrameLayout.LayoutParams(-1, -2, Gravity.TOP));
        page.addOnLayoutChangeListener((v,l,t,r,b,ol,ot,or,ob) -> {
            int h = b - t;
            if (h == scroll.getPaddingTop()) return;
            scroll.setPadding(dp(16), h, dp(16), dp(106));
            ViewGroup.LayoutParams lp = headerGlass.getLayoutParams(); lp.height = h; headerGlass.setLayoutParams(lp);
            headerGlass.refresh();
        });

        scroll.setOnStretch(this::refreshGlass);
        status = text("", 12, theme.muted, Ui.NORMAL);
        Ui.pad(status, host, 6, 8, 6, 10);
        status.setAccessibilityLiveRegion(View.ACCESSIBILITY_LIVE_REGION_POLITE);
        render();
    }

    private View filter(TextView label, int icon, Runnable action) {
        LinearLayout field = Ui.row(host);
        Ui.pad(field, host, 13, 6, 12, 6);
        field.setMinimumHeight(dp(46));
        field.setBackground(ripple(theme.tone(0xC6FFFFFF, 0xFF222326), 24));
        if (icon != 0) {
            field.addView(Ui.icon(host, icon, 14, theme.muted));
            label.setPaddingRelative(dp(7), 0, 0, 0);
        }
        label.setSingleLine(true);
        label.setEllipsize(TextUtils.TruncateAt.END);
        field.addView(label, Ui.lp(0, -2, 1));
        field.addView(Ui.icon(host, R.drawable.ic_chevron_down, 14, theme.muted));
        field.setFocusable(true);
        field.setOnClickListener(v -> { tick(v); action.run(); });
        return field;
    }

    private void applyProviderUpdate() {
        if (!active || !providerUpdatePending || loading) return;
        providerUpdatePending = false; load();
    }

    private void load() {
        if (loading || disposed) return;
        loading = true; error = ""; showStatus();
        Engine.Session s = prefs.session();
        io.execute(() -> {
            try {
                Net.Resp r = new Net(s.baseUrl, s.token).grades();
                if (!r.ok()) {
                    main.post(() -> fail(r.status == 401)); return;
                }
                Map<String, Object> payload = r.json;
                Map<String, Object> nested = Json.obj(payload.get("grades"));
                Map<String, Object> data = nested.isEmpty() ? payload : nested;
                List<Mark> next = new ArrayList<>();
                for (Map<String, Object> m : Json.objs(data, "marks")) {
                    Mark mark = new Mark();
                    mark.subject = Json.str(m, "subject", "").trim();
                    mark.subjectId = Json.str(m, "subjectId", ""); mark.period = Json.str(m, "period", "");
                    mark.value = scoreFrom(m.get("value")); mark.second = scoreFrom(m.get("secondValue"));
                    mark.date = Json.str(m, "date", ""); mark.work = Json.str(m, "work", "");
                    mark.comment = Json.str(m, "comment", ""); mark.weight = GradeScale.weight(m.get("weight"));
                    mark.weightSupplied = Json.bool(m, "weightSupplied", m.get("weight") instanceof Number
                            && mark.weight.compareTo(BigDecimal.ONE) != 0);
                    if (!mark.subject.isEmpty() && (!mark.value.isEmpty() || !mark.second.isEmpty())) next.add(mark);
                }
                // Stable for same-day marks, whether the provider sends ascending or descending days.
                next.sort((a, b) -> b.date.compareTo(a.date));
                List<Period> ys = new ArrayList<>(), ps = new ArrayList<>();
                for (Map<String, Object> item : Json.objs(data, "years")) ys.add(new Period(item));
                for (Map<String, Object> item : Json.objs(data, "periods")) ps.add(new Period(item));
                List<OfficialAverage> averages = new ArrayList<>();
                for (Map<String, Object> item : Json.objs(data, "stats")) {
                    OfficialAverage average = new OfficialAverage(item);
                    if (average.valid()) averages.add(average);
                }
                main.post(() -> {
                    if (disposed || host.isFinishing() || host.isDestroyed()) return;
                    loading = false;
                    boolean newConnection = Json.bool(payload, "connected", false);
                    // A new sync timestamp alone must not replace the cards or disturb a gesture.
                    Map<String, Object> gradePayload = Json.map("marks", data.get("marks"), "years", data.get("years"),
                            "periods", data.get("periods"), "stats", data.get("stats"));
                    boolean changed = !loaded || connected != newConnection || !Objects.equals(lastPayload, gradePayload);
                    loaded = true; connected = newConnection; lastPayload = gradePayload;
                    updatedAt = Json.num(payload, "updatedAt", 0L);
                    if (changed) {
                        marks.clear(); marks.addAll(next); years.clear(); years.addAll(ys); periods.clear(); periods.addAll(ps);
                        officialAverages.clear(); officialAverages.addAll(averages);
                        if (find(years, yearId) == null) yearId = "";
                        if (find(availablePeriods(), periodId) == null) periodId = "";
                        if (anyAnimating()) renderPending = true; else render();
                    }
                    showStatus();
                    if (updatedAt >= requestedUpdate) providerUpdatePending = false;
                    applyProviderUpdate();
                });
            } catch (Exception e) {
                main.post(() -> fail(false));
            }
        });
    }

    private static String scoreFrom(Object value) {
        return value instanceof String || value instanceof Number ? value.toString().trim() : "";
    }

    private void fail(boolean signedOut) {
        if (disposed || host.isFinishing() || host.isDestroyed()) return;
        loading = false;
        providerUpdatePending = false;
        error = signedOut ? tr("Your session has ended.", "Сессия завершена.")
                : tr("Couldn’t load grades. Tap refresh to try again.", "Не удалось загрузить оценки. Попробуйте обновить.");
        showStatus();
    }

    private void showStatus() {
        refresh.setEnabled(!loading);
        refresh.setAlpha(loading ? 0.5f : 1f);
        String message = !error.isEmpty() ? error : !loaded && loading ? tr("Loading grades…", "Загружаем оценки…") : "";
        status.setText(message);
        status.setVisibility(message.isEmpty() ? View.GONE : View.VISIBLE);
    }

    private void render() {
        cancelCardMotion();
        renderPending = false;
        cards.clear(); body.removeAllViews(); body.addView(status);
        filters.setVisibility(connected ? View.VISIBLE : View.GONE);
        Period year = find(years, yearId), period = find(availablePeriods(), periodId);
        yearLabel.setText(year == null ? tr("All school years", "Все учебные годы") : year.name);
        periodLabel.setText(period == null ? tr("All periods", "Все периоды") : period.name);
        if (!loaded) return;
        if (!connected) {
            body.addView(empty(tr("Connect your grades", "Подключите оценки"),
                    tr("Link your official diary to see your marks here.", "Подключите официальный дневник, чтобы видеть здесь свои оценки."), true));
            refreshGlass(); return;
        }
        List<Mark> selected = new ArrayList<>();
        for (Mark mark : marks) {
            if (year != null && !inRange(mark.date, year)) continue;
            if (period != null && !inRange(mark.date, period)) continue;
            selected.add(mark);
        }
        Period statsPeriod = officialPeriod(period, selected);
        Map<String, List<Score>> grouped = new LinkedHashMap<>();
        Map<String, OfficialAverage> official = new LinkedHashMap<>();
        Map<String, String> subjectsById = new LinkedHashMap<>();
        if (statsPeriod != null) for (OfficialAverage average : officialAverages) if (average.period.equals(statsPeriod.id)) {
            official.put(average.subject, average);
            grouped.put(average.subject, new ArrayList<>());
            if (!average.subjectId.isEmpty()) subjectsById.put(average.subjectId, average.subject);
        }
        for (Mark mark : selected) {
            String subject = subjectsById.getOrDefault(mark.subjectId, mark.subject);
            List<Score> group = grouped.computeIfAbsent(subject, key -> new ArrayList<>());
            if (!mark.value.isEmpty()) group.add(new Score(mark, mark.value));
            if (!mark.second.isEmpty()) group.add(new Score(mark, mark.second));
        }
        List<String> sorted = new ArrayList<>(grouped.keySet());
        Collator alphabetical = Collator.getInstance(new Locale("ru", "RU"));
        // A provider can publish a combined subject average without a mark list (e.g. Mathematics).
        sorted.sort((a, b) -> {
            int byMarks = Boolean.compare(grouped.get(a).isEmpty(), grouped.get(b).isEmpty());
            return byMarks == 0 ? alphabetical.compare(a, b) : byMarks;
        });
        if (sorted.isEmpty()) body.addView(empty(tr("No grades in this period", "В этом периоде пока нет оценок"),
                tr("Try a different period or school year.", "Выберите другой период или учебный год."), false));
        for (String subject : sorted) {
            SubjectCard card = new SubjectCard(subject, grouped.get(subject), official.get(subject));
            cards.put(subject, card);
            LinearLayout.LayoutParams lp = Ui.lp(-1, -2); lp.bottomMargin = dp(10);
            body.addView(card.view, lp);
        }
        if (restoredScroll > 0) {
            int target = restoredScroll; restoredScroll = 0;
            scroll.post(() -> scroll.scrollTo(0, target));
        }
        refreshGlass();
    }

    private View empty(String title, String note, boolean connect) {
        LinearLayout box = Ui.column(host);
        box.setGravity(Gravity.CENTER);
        Ui.pad(box, host, 24, 30, 24, 28);
        box.setBackground(Ui.rounded(host, theme.tone(0xD9FFFFFF, 0xFF28292D), 28));
        box.addView(Ui.icon(host, R.drawable.ic_chart, 26, theme.muted));
        TextView h = text(title, 19, theme.ink, Ui.MEDIUM); h.setGravity(Gravity.CENTER);
        Ui.pad(h, host, 0, 13, 0, 5); box.addView(h);
        TextView p = text(note, 13, theme.muted, Ui.NORMAL); p.setGravity(Gravity.CENTER); box.addView(p);
        if (connect) {
            box.addView(Ui.space(host, 17));
            box.addView(action(tr("Connect via Gosuslugi", "Войти через Госуслуги"), true, () -> openWeb("/auth")));
        }
        return box;
    }

    private final class SubjectCard {
        final String subject;
        final LinearLayout view;
        final MarkGrid grid;
        final ImageView chevron;
        ValueAnimator animation;
        boolean open;

        SubjectCard(String subject, List<Score> scores, OfficialAverage official) {
            this.subject = subject;
            open = subject.equals(expandedSubject);
            view = Ui.column(host);
            view.setBackground(ripple(theme.surface, 26));
            view.setClipToOutline(true);
            if (theme.dark) view.setForeground(Ui.stroked(host, Color.TRANSPARENT, 0x544B4C53, 26, .7f));
            Ui.pad(view, host, 14, 12, 14, 14);
            view.setFocusable(true);
            view.setOnClickListener(v -> { tick(v); toggle(this); });

            LinearLayout head = Ui.row(host);
            FrameLayout glyph = new FrameLayout(host);
            glyph.setBackground(Ui.rounded(host, theme.soft, 16));
            glyph.addView(DiaryIcons.view(host, presentation.icon(subject), 19, theme.tileInk),
                    new FrameLayout.LayoutParams(dp(19), dp(19), Gravity.CENTER));
            head.addView(glyph, Ui.lp(dp(37), dp(37)));
            TextView label = text(subject, 16, theme.ink, Ui.MEDIUM);
            label.setLetterSpacing(-0.02f);
            label.setPaddingRelative(dp(10), 0, dp(8), 0);
            head.addView(label, Ui.lp(0, -2, 1));

            GradeScale.Average avg = new GradeScale.Average();
            for (Score score : scores) avg.add(score.value, score.mark.weight, score.mark.weightSupplied);
            String reported = official == null ? null : official.displayed;
            boolean forecast = official != null && official.forecast;
            String result = forecast ? reported : avg.displayedWithOfficial(reported);
            boolean estimated = !result.isEmpty() && !result.equals(reported);
            GradeGlass palette = GradeGlass.forBand(theme, GradeScale.band(result));
            String display = result.isEmpty() ? "—" : localNumber(result);
            LinearLayout average = Ui.column(host);
            average.setGravity(Gravity.END);
            TextView value = text(display, 21, palette.ink, Ui.SEMIBOLD);
            value.setLetterSpacing(-0.055f); value.setGravity(Gravity.END); Ui.tabular(value);
            average.addView(value);
            TextView caption = text(tr("Average", "Средний"), 9, theme.muted, Ui.NORMAL);
            caption.setGravity(Gravity.END);
            average.addView(caption);
            head.addView(average);
            chevron = Ui.icon(host, R.drawable.ic_chevron_down, 14, theme.muted);
            LinearLayout.LayoutParams arrowLp = Ui.lp(dp(14), dp(14)); arrowLp.setMarginStart(dp(8));
            head.addView(chevron, arrowLp);
            view.addView(head);
            view.addView(Ui.space(host, 11));
            grid = new MarkGrid(scores, open);
            view.addView(grid, Ui.lp(-1, -2));
            view.setContentDescription(subject + ", " + (estimated
                    ? tr("estimated average ", "расчётный средний балл ") : forecast
                    ? tr("official forecast ", "официальный прогноз ") : tr("average ", "средний балл ")) + display);
            view.setAccessibilityDelegate(new View.AccessibilityDelegate() {
                @Override public void onInitializeAccessibilityNodeInfo(View host, AccessibilityNodeInfo info) {
                    super.onInitializeAccessibilityNodeInfo(host, info);
                    if (!grid.hasMore()) info.removeAction(AccessibilityNodeInfo.AccessibilityAction.ACTION_CLICK);
                    else info.addAction(new AccessibilityNodeInfo.AccessibilityAction(AccessibilityNodeInfo.ACTION_CLICK,
                            open ? tr("Show fewer grades", "Свернуть оценки") : tr("Show all grades", "Показать все оценки")));
                }
            });
            chevron.setRotation(open ? 180 : 0);
            grid.addOnLayoutChangeListener((v,l,t,r,b,ol,ot,or,ob) -> {
                chevron.setVisibility(grid.hasMore() ? View.VISIBLE : View.INVISIBLE);
            });
        }

        void expand(boolean target) {
            cancel();
            open = target;
            float end = target ? 1f : 0f;
            if (!motion() || grid.fraction == end) { progress(end); return; }
            ValueAnimator a = ValueAnimator.ofFloat(grid.fraction, end);
            animation = a;
            a.setDuration(300); a.setInterpolator(ease);
            a.addUpdateListener(f -> progress((float)f.getAnimatedValue()));
            a.addListener(new android.animation.AnimatorListenerAdapter() {
                @Override public void onAnimationEnd(android.animation.Animator animator) {
                    animation = null;
                    if (renderPending && !anyAnimating()) main.post(() -> { if (renderPending && !anyAnimating()) render(); });
                }
            });
            a.start();
        }

        private void progress(float fraction) {
            grid.reveal(fraction);
            chevron.setRotation(180 * fraction);
        }

        void cancel() {
            if (animation == null) return;
            animation.removeAllListeners(); animation.cancel(); animation = null;
        }
    }

    private void toggle(SubjectCard card) {
        if (!card.grid.hasMore()) return;
        boolean target = !card.open;
        SubjectCard previous = cards.get(expandedSubject);
        if (previous != null && previous != card) previous.expand(false);
        expandedSubject = target ? card.subject : "";
        card.expand(target);
    }

    private boolean anyAnimating() {
        for (SubjectCard card : cards.values()) if (card.animation != null) return true;
        return false;
    }

    private void cancelCardMotion() { for (SubjectCard card : cards.values()) card.cancel(); }

    /** The first row never swaps out during expansion. More chips are built a row at a time. */
    private final class MarkGrid extends ViewGroup {
        private final List<Score> scores;
        private final int gap = dp(6);
        private final int rowHeight;
        private int columns = 1, chipWidth, visible, measuredTray;
        private float fraction;

        MarkGrid(List<Score> scores, boolean expanded) {
            super(host);
            this.scores = scores;
            fraction = expanded ? 1f : 0f;
            rowHeight = dp(48 * Math.max(1f, Math.min(1.7f, getResources().getConfiguration().fontScale)));
        }

        boolean hasMore() { return scores.size() > columns; }
        void reveal(float amount) { if (amount != fraction) { fraction = amount; requestLayout(); } }

        @Override protected void onMeasure(int widthSpec, int heightSpec) {
            int width = MeasureSpec.getSize(widthSpec);
            float scale = Math.max(1f, getResources().getConfiguration().fontScale);
            int preferred = dp(50 * scale);
            columns = Math.max(1, (width + gap) / (preferred + gap));
            chipWidth = Math.max(0, Math.min(dp(58 * scale), (width - (columns - 1) * gap) / columns));
            int rows = (scores.size() + columns - 1) / columns;
            measuredTray = rows == 0 ? 0 : rowHeight + Math.round((rows - 1) * (rowHeight + gap) * fraction);
            visible = Math.min(scores.size(), columns * ((measuredTray + rowHeight + gap - 1) / (rowHeight + gap)));
            while (getChildCount() < visible) {
                View chip = markChip(scores.get(getChildCount()));
                addViewInLayout(chip, -1, new LayoutParams(chipWidth, rowHeight), true);
            }
            int w = MeasureSpec.makeMeasureSpec(chipWidth, MeasureSpec.EXACTLY);
            int h = MeasureSpec.makeMeasureSpec(rowHeight, MeasureSpec.EXACTLY);
            for (int i = 0; i < visible; i++) getChildAt(i).measure(w, h);
            setMeasuredDimension(width, measuredTray);
        }

        @Override protected void onLayout(boolean changed, int l, int t, int r, int b) {
            for (int i = 0; i < getChildCount(); i++) {
                View chip = getChildAt(i);
                int row = i / columns;
                int x = (i % columns) * (chipWidth + gap), y = row * (rowHeight + gap);
                if (getLayoutDirection() == LAYOUT_DIRECTION_RTL) x = getWidth() - x - chipWidth;
                boolean shown = i < visible;
                boolean complete = shown && y + rowHeight <= measuredTray;
                chip.setImportantForAccessibility(complete ? IMPORTANT_FOR_ACCESSIBILITY_YES : IMPORTANT_FOR_ACCESSIBILITY_NO_HIDE_DESCENDANTS);
                chip.setFocusable(complete);
                chip.setClickable(complete);
                if (shown) {
                    chip.layout(x, y, x + chipWidth, y + rowHeight);
                    chip.setAlpha(row == 0 ? 1f : Math.min(1f, Math.max(0f, (measuredTray - y) / (float)rowHeight)));
                } else chip.layout(0, 0, 0, 0);
            }
        }
    }

    private View markChip(Score score) {
        String value = localNumber(score.value);
        String weight = localNumber(score.mark.weight.toPlainString());
        GradeGlass palette = GradeGlass.forBand(theme, GradeScale.band(score.value));
        FrameLayout lens = new FrameLayout(host);
        lens.setBackground(palette.lens(host));
        TextView number = text(value, value.length() > 2 ? 17 : 21, palette.ink, Ui.SEMIBOLD);
        number.setSingleLine(true); number.setGravity(Gravity.CENTER);
        number.setPadding(dp(4), dp(3), dp(4), 0);
        number.setEllipsize(TextUtils.TruncateAt.END); Ui.tabular(number);
        lens.addView(number, new FrameLayout.LayoutParams(-1, -1));

        // The multiplier floats above the grade; it never takes height or shifts the grade's center.
        TextView multiplier = text("×" + weight, 10, palette.ink, Ui.MEDIUM);
        multiplier.setAlpha(0.92f);
        multiplier.setSingleLine(true); multiplier.setGravity(Gravity.END);
        multiplier.setMaxWidth(dp(29 * Math.max(1f, host.getResources().getConfiguration().fontScale)));
        multiplier.setEllipsize(TextUtils.TruncateAt.END); Ui.tabular(multiplier);
        FrameLayout.LayoutParams weightLp = new FrameLayout.LayoutParams(-2, -2, Gravity.TOP | Gravity.END);
        weightLp.topMargin = dp(5);
        weightLp.setMarginEnd(dp(8));
        lens.addView(multiplier, weightLp);
        number.setImportantForAccessibility(View.IMPORTANT_FOR_ACCESSIBILITY_NO);
        multiplier.setImportantForAccessibility(View.IMPORTANT_FOR_ACCESSIBILITY_NO);
        lens.setContentDescription(score.mark.subject + ", " + value + ", " + tr("weight ", "вес ") + weight
                + (score.mark.date.isEmpty() ? "" : ", " + dateLabel(score.mark.date)));
        lens.setOnClickListener(v -> { tick(v); showMark(score); });
        return lens;
    }

    private void choose(boolean chooseYear) {
        List<Period> options = new ArrayList<>(chooseYear ? years : availablePeriods());
        String selected = chooseYear ? yearId : periodId;
        LinearLayout panel = sheetBody(chooseYear ? tr("School year", "Учебный год") : tr("Period", "Период"));
        Dialog dialog = sheet(panel);
        panel.addView(option(chooseYear ? tr("All school years", "Все учебные годы") : tr("All periods", "Все периоды"),
                selected.isEmpty(), () -> select(dialog, chooseYear, "")));
        for (Period p : options) panel.addView(option(p.name, p.id.equals(selected), () -> select(dialog, chooseYear, p.id)));
        dialog.show();
    }

    private void select(Dialog dialog, boolean year, String id) {
        dialog.dismiss();
        if (id.equals(year ? yearId : periodId)) return;
        if (year) { yearId = id; periodId = ""; } else periodId = id;
        expandedSubject = ""; scroll.scrollTo(0, 0); render();
    }

    private View option(String label, boolean selected, Runnable action) {
        LinearLayout row = Ui.row(host);
        Ui.pad(row, host, 14, 7, 12, 7);
        row.setMinimumHeight(dp(48));
        row.setBackground(ripple(selected ? theme.soft : Color.TRANSPARENT, 19));
        row.setSelected(selected); row.setFocusable(true);
        row.addView(text(label, 14, theme.ink, selected ? Ui.MEDIUM : Ui.NORMAL), Ui.lp(0, -2, 1));
        if (selected) row.addView(Ui.icon(host, R.drawable.ic_check, 17, theme.ink));
        row.setOnClickListener(v -> { tick(v); action.run(); });
        return row;
    }

    private void showMark(Score score) {
        Mark mark = score.mark;
        LinearLayout panel = sheetBody(mark.subject);
        String date = dateLabel(mark.date);
        if (!date.isEmpty()) {
            TextView dateText = text(date, 13, theme.muted, Ui.NORMAL);
            Ui.pad(dateText, host, 0, 0, 0, 16); panel.addView(dateText);
        }
        GradeGlass palette = GradeGlass.forBand(theme, GradeScale.band(score.value));
        LinearLayout facts = Ui.row(host);
        TextView grade = text(localNumber(score.value), 27, palette.ink, Ui.SEMIBOLD);
        grade.setGravity(Gravity.CENTER); grade.setMinWidth(dp(60)); grade.setMinHeight(dp(57));
        Ui.pad(grade, host, 10, 4, 10, 4); grade.setBackground(palette.lens(host));
        grade.setContentDescription(tr("Grade ", "Оценка ") + score.value);
        facts.addView(grade);
        TextView weight = text(tr("Weight · ", "Вес · ") + "×" + localNumber(mark.weight.toPlainString()), 14, theme.muted, Ui.MEDIUM);
        weight.setPaddingRelative(dp(13), 0, 0, 0); facts.addView(weight);
        panel.addView(facts);
        if (!mark.work.isEmpty()) {
            TextView work = text(mark.work, 15, theme.ink, Ui.MEDIUM);
            Ui.pad(work, host, 0, 14, 0, 0); panel.addView(work);
        }
        if (!mark.comment.isEmpty() && !mark.comment.equals(mark.work)) {
            TextView comment = text(mark.comment, 14, theme.muted, Ui.NORMAL);
            Ui.pad(comment, host, 0, mark.work.isEmpty() ? 14 : 6, 0, 0); panel.addView(comment);
        }
        panel.addView(Ui.space(host, 17));
        Dialog d = sheet(panel);
        panel.addView(action(tr("Done", "Готово"), false, d::dismiss));
        d.show();
    }

    void showSettings() {
        LinearLayout panel = sheetBody(tr("Grade settings", "Настройки оценок"));
        String when = updatedAt > 0 ? tr("Updated ", "Обновлено ") + stamp(updatedAt) + tr(" · Moscow time", " · время Москвы")
                : tr("Grades haven’t been synced yet.", "Оценки ещё не синхронизированы.");
        TextView hint = text(when, 12, theme.muted, Ui.NORMAL);
        Ui.pad(hint, host, 0, 0, 0, 17); panel.addView(hint);
        Dialog d = sheet(panel);
        panel.addView(action(connected ? tr("Reconnect official diary", "Переподключить дневник") : tr("Connect official diary", "Подключить дневник"), true,
                () -> { d.dismiss(); openWeb("/auth"); }));
        panel.addView(Ui.space(host, 8));
        panel.addView(action(tr("Open grades on the web", "Открыть оценки на сайте"), false,
                () -> { d.dismiss(); openWeb("/grades"); }));
        d.show();
    }

    private LinearLayout sheetBody(String title) {
        LinearLayout panel = Ui.column(host);
        Ui.pad(panel, host, 21, 0, 21, 21);
        FrameLayout handle = new FrameLayout(host);
        handle.setTag("grade_sheet_handle");
        handle.setContentDescription(tr("Close sheet", "Закрыть панель"));
        View line = new View(host); line.setBackground(Ui.rounded(host, theme.tone(0xFFC4C4BB, 0xFF777981), 3));
        handle.addView(line, new FrameLayout.LayoutParams(dp(31), dp(4), Gravity.CENTER));
        panel.addView(handle, Ui.lp(-1, dp(44)));
        TextView name = text(title, 24, theme.ink, Ui.MEDIUM);
        name.setLetterSpacing(-0.035f);
        Ui.pad(name, host, 0, 0, 0, 9); panel.addView(name);
        return panel;
    }

    private Dialog sheet(View panel) {
        Dialog d = new Dialog(host);
        d.requestWindowFeature(Window.FEATURE_NO_TITLE);
        DiaryGlass pane = new DiaryGlass(host, root, false, 0.73f);
        ScrollView scroller = new ScrollView(host);
        scroller.setVerticalScrollBarEnabled(false); scroller.addView(panel);
        FrameLayout frame = new FrameLayout(host) {
            @Override protected void onMeasure(int width, int height) {
                int cap = (int)(GradesPage.this.root.getHeight() * 0.84f);
                if (cap > 0) {
                    if (MeasureSpec.getMode(height) != MeasureSpec.UNSPECIFIED) cap = Math.min(cap, MeasureSpec.getSize(height));
                    height = MeasureSpec.makeMeasureSpec(cap, MeasureSpec.AT_MOST);
                }
                measureChild(scroller, width, height);
                setMeasuredDimension(scroller.getMeasuredWidth(), scroller.getMeasuredHeight());
                pane.measure(MeasureSpec.makeMeasureSpec(getMeasuredWidth(), MeasureSpec.EXACTLY),
                        MeasureSpec.makeMeasureSpec(getMeasuredHeight(), MeasureSpec.EXACTLY));
            }
        };
        frame.setBackground(Ui.rounded(host, theme.raised, 30)); frame.setClipToOutline(true);
        frame.addView(pane, new FrameLayout.LayoutParams(-1, -1));
        frame.addView(scroller, new FrameLayout.LayoutParams(-1, -2));
        frame.setForeground(Ui.stroked(host, Color.TRANSPARENT, theme.tone(0xBCFFFFFF, 0x80676A74), 30, 0.75f));
        d.setContentView(frame); d.setCanceledOnTouchOutside(true);
        wireSheetHandle(panel.findViewWithTag("grade_sheet_handle"), frame, pane, d);
        Window w = d.getWindow();
        if (w != null) {
            w.setBackgroundDrawable(new ColorDrawable(Color.TRANSPARENT));
            w.setGravity(Gravity.BOTTOM | Gravity.CENTER_HORIZONTAL);
            w.setLayout(Math.max(dp(160), root.getWidth() - dp(16)), ViewGroup.LayoutParams.WRAP_CONTENT);
            w.addFlags(WindowManager.LayoutParams.FLAG_DIM_BEHIND); w.setDimAmount(0.16f);
            if (Build.VERSION.SDK_INT >= 31) {
                w.addFlags(WindowManager.LayoutParams.FLAG_BLUR_BEHIND);
                WindowManager.LayoutParams attrs = w.getAttributes(); attrs.setBlurBehindRadius(dp(12)); w.setAttributes(attrs);
            }
            theme.window(w, theme.canvas, theme.canvas);
            w.setWindowAnimations(motion() ? R.style.DiarySheetAnimation : 0);
        }
        return d;
    }

    private void wireSheetHandle(View handle, View frame, DiaryGlass pane, Dialog dialog) {
        handle.setFocusable(true);
        handle.setOnClickListener(v -> dialog.dismiss());
        handle.setOnTouchListener(new View.OnTouchListener() {
            private final int slop = android.view.ViewConfiguration.get(host).getScaledTouchSlop();
            private float down, start;
            private boolean dragging;
            @Override public boolean onTouch(View v, android.view.MotionEvent event) {
                switch (event.getActionMasked()) {
                    case android.view.MotionEvent.ACTION_DOWN:
                        frame.animate().cancel();
                        down = event.getRawY(); start = frame.getTranslationY(); dragging = false;
                        v.getParent().requestDisallowInterceptTouchEvent(true);
                        return true;
                    case android.view.MotionEvent.ACTION_MOVE:
                        float dy = event.getRawY() - down;
                        dragging |= Math.abs(dy) > slop;
                        if (dragging) {
                            frame.setTranslationY(Math.max(0, dy + start)); pane.refresh();
                        }
                        return true;
                    case android.view.MotionEvent.ACTION_UP:
                        if (!dragging && Math.abs(event.getRawY() - down) <= slop) { v.performClick(); return true; }
                        if (frame.getTranslationY() > Math.min(dp(82), frame.getHeight() * 0.28f)) { dialog.dismiss(); return true; }
                        // Fall through and settle a short pull.
                    case android.view.MotionEvent.ACTION_CANCEL:
                        frame.animate().translationY(0).setDuration(motion() ? 235 : 0).setInterpolator(ease)
                                .setUpdateListener(a -> pane.refresh()).start();
                        return true;
                    default: return true;
                }
            }
        });
    }

    private TextView action(String label, boolean primary, Runnable r) {
        TextView t = text(label, 13, primary ? theme.onAction : theme.ink, Ui.MEDIUM);
        t.setGravity(Gravity.CENTER);
        Ui.pad(t, host, 17, 9, 17, 9); t.setMinHeight(dp(48));
        t.setBackground(ripple(primary ? theme.action : theme.soft, 25)); t.setFocusable(true);
        t.setOnClickListener(v -> { tick(v); r.run(); });
        return t;
    }

    private void openWeb(String path) {
        Intent i = new Intent(host, HostedLoginActivity.class);
        i.putExtra("base", prefs.session().baseUrl);
        i.putExtra("path", path); i.putExtra("cookieOnly", !"/auth".equals(path));
        refreshOnReturn = true;
        host.startActivity(i);
    }

    private List<Period> availablePeriods() {
        List<Period> result = new ArrayList<>();
        for (Period p : periods) if (yearId.isEmpty() || p.year.isEmpty() || p.year.equals(yearId)) result.add(p);
        return result;
    }

    private Period officialPeriod(Period selectedPeriod, List<Mark> selected) {
        if (selectedPeriod != null || selected.isEmpty()) return selectedPeriod;
        // "All periods" may effectively be one term, but must never reuse a term statistic
        // for an actual multi-term selection. Use provider period IDs to break overlap ties.
        List<Period> matching = new ArrayList<>(), exact = new ArrayList<>();
        for (Period p : availablePeriods()) {
            if (officialAverages.stream().noneMatch(a -> a.period.equals(p.id))) continue;
            if (!selected.stream().allMatch(m -> !m.date.isEmpty() && inRange(m.date, p))) continue;
            matching.add(p);
            if (selected.stream().allMatch(m -> m.period.equals(p.id))) exact.add(p);
        }
        return matching.size() == 1 ? matching.get(0) : exact.size() == 1 ? exact.get(0) : null;
    }

    private static Period find(List<Period> list, String id) {
        if (id.isEmpty()) return null;
        for (Period p : list) if (p.id.equals(id)) return p;
        return null;
    }

    private static boolean inRange(String date, Period p) {
        if (date.isEmpty()) return true;
        return (p.from.isEmpty() || date.compareTo(p.from) >= 0) && (p.to.isEmpty() || date.compareTo(p.to) <= 0);
    }

    private String localNumber(String value) { return presentation.ru() ? value.replace('.', ',') : value; }

    private String dateLabel(String value) {
        if (!Dates.valid(value)) return "";
        SimpleDateFormat in = new SimpleDateFormat("yyyy-MM-dd", Locale.US);
        SimpleDateFormat out = new SimpleDateFormat("d MMM yyyy", presentation.locale());
        in.setTimeZone(TimeZone.getTimeZone("UTC")); out.setTimeZone(TimeZone.getTimeZone("UTC"));
        try { return out.format(in.parse(value)); } catch (Exception e) { return value; }
    }

    private String stamp(long millis) {
        SimpleDateFormat f = new SimpleDateFormat("d MMM, HH:mm", presentation.locale());
        f.setTimeZone(TimeZone.getTimeZone("Europe/Moscow"));
        return f.format(new Date(millis));
    }
}
