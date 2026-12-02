package com.telos.localoplog.app;

import android.app.Dialog;
import android.content.res.ColorStateList;
import android.graphics.Color;
import android.graphics.Typeface;
import android.graphics.drawable.RippleDrawable;
import android.os.Build;
import android.text.InputFilter;
import android.text.InputType;
import android.text.SpannableStringBuilder;
import android.text.Spanned;
import android.text.style.StyleSpan;
import android.text.TextUtils;
import android.view.Gravity;
import android.view.View;
import android.widget.EditText;
import android.widget.LinearLayout;
import android.widget.TextView;

import com.telos.localoplog.core.Engine;
import com.telos.localoplog.core.Json;
import com.telos.localoplog.core.Net;

import java.io.IOException;
import java.text.DateFormat;
import java.util.ArrayList;
import java.util.Date;
import java.util.HashSet;
import java.util.List;
import java.util.Locale;
import java.util.Map;
import java.util.Set;
import java.util.concurrent.ExecutorService;
import java.util.concurrent.Executors;

/** A session-scoped inbox; replies are explicit network requests, not queued homework edits. */
final class HomeworkReviewInbox {
    private static final int MAX_REASON_LENGTH = 400;

    private final DayActivity host;
    private final Prefs prefs;
    private final DiaryPreferences presentation;
    private final DiaryTheme theme;
    private final LinearLayout tray;
    private final Runnable layoutChanged;
    private final ExecutorService io = Executors.newSingleThreadExecutor();
    private Dialog sheet;
    private boolean loading, submitting, disposed, refreshOnDismiss;

    HomeworkReviewInbox(DayActivity host, Prefs prefs, DiaryPreferences presentation,
                        LinearLayout tray, Runnable layoutChanged) {
        this.host = host;
        this.prefs = prefs;
        this.presentation = presentation;
        this.theme = DiaryTheme.of(host);
        this.tray = tray;
        this.layoutChanged = layoutChanged;
    }

    void load() {
        if (disposed || loading || sheet != null) return;
        loading = true;
        showStatus(tr("Loading…", "Загрузка…"), false);
        Engine.Session s = prefs.session();
        io.execute(() -> {
            List<Item> result = null;
            int status = 0;
            try {
                result = items(new Net(s.baseUrl, s.token).homeworkInbox());
            } catch (Net.ApiError error) {
                status = error.status;
            } catch (IOException ignored) {
                // No raw server error, reply contents, or credentials in UI or logs.
            }
            final List<Item> loaded = result;
            final int failure = status;
            host.runOnUiThread(() -> {
                if (!active(s)) return;
                loading = false;
                if (loaded == null) {
                    showStatus(unsupported(failure) ? tr("Homework concerns aren’t available on this server.",
                            "Замечания по Д/З недоступны на этом сервере.")
                            : tr("Couldn’t load homework concerns.", "Не удалось загрузить замечания по Д/З."), true);
                } else if (loaded.isEmpty()) {
                    showStatus(tr("No homework concerns yet.", "Пока нет замечаний по Д/З."), false);
                } else {
                    tray.removeAllViews();
                    for (Item item : loaded) addRow(item, s);
                    layoutChanged.run();
                }
            });
        });
    }

    private void showStatus(String message, boolean retry) {
        tray.removeAllViews();
        TextView status = text(message, 13, theme.muted, Ui.NORMAL);
        Ui.pad(status, host, 3, 5, 3, retry ? 8 : 0);
        status.setAccessibilityLiveRegion(View.ACCESSIBILITY_LIVE_REGION_POLITE);
        tray.addView(status);
        if (retry) tray.addView(button(tr("Try again", "Повторить"), false, this::load));
        layoutChanged.run();
    }

    private void addRow(Item item, Engine.Session session) {
        String title = title(item);
        String context = item.context();
        if (item.answered()) context = context.isEmpty() ? statusLabel(item) : context + " · " + statusLabel(item);
        LinearLayout row = Ui.column(host);
        row.setMinimumHeight(Ui.dp(host, 48));
        row.setGravity(Gravity.CENTER_VERTICAL);
        Ui.pad(row, host, 12, 8, 12, 8);
        row.setBackground(ripple(theme.soft, 16));
        row.setContentDescription(context.isEmpty() ? title : title + ", " + context);
        row.setFocusable(true);
        row.setOnClickListener(v -> open(item, session));
        TextView label = text(title, 14, theme.ink, Ui.MEDIUM);
        label.setMaxLines(2);
        label.setEllipsize(TextUtils.TruncateAt.END);
        label.setImportantForAccessibility(View.IMPORTANT_FOR_ACCESSIBILITY_NO);
        row.addView(label);
        if (!context.isEmpty()) {
            TextView subtitle = text(context, 12, theme.muted, Ui.NORMAL);
            subtitle.setMaxLines(1);
            subtitle.setEllipsize(TextUtils.TruncateAt.END);
            subtitle.setImportantForAccessibility(View.IMPORTANT_FOR_ACCESSIBILITY_NO);
            row.addView(subtitle);
        }
        LinearLayout.LayoutParams lp = Ui.lp(-1, -2);
        if (tray.getChildCount() != 0) lp.topMargin = Ui.dp(host, 6);
        tray.addView(row, lp);
    }

    private void open(Item item, Engine.Session session) {
        if (sheet != null || submitting || !active(session)) return;
        LinearLayout panel = host.sheetBody();
        addHeading(panel, title(item), item.context());
        String deadline = item.deadline(presentation.locale());
        if (item.answered()) panel.addView(text(tr("Response sent", "Ответ отправлен"), 12, theme.muted, Ui.NORMAL));
        else if (!deadline.isEmpty()) panel.addView(text(tr("Reply by ", "Ответьте до ") + deadline, 12, theme.muted, Ui.NORMAL));
        panel.addView(Ui.space(host, 14));
        if (!item.optionText.isEmpty()) addProposed(panel, item.optionText);
        TextView body = text("", 14, theme.muted, Ui.NORMAL);
        if (!item.optionText.isEmpty()) {
            body.setText(tr("Is this what was assigned?", "Именно это вам задали?"));
            Ui.pad(body, host, 1, 10, 0, 0);
            if (!item.answered()) panel.addView(body);
        } else {
            body.setText(detailText(item.body(presentation.ru(), tr("No further details.", "Нет дополнительных сведений."))));
            panel.addView(body);
        }
        Dialog dialog = reviewSheet(panel, session);
        if (!item.answered()) {
            panel.addView(Ui.space(host, 15));
            TextView feedback = feedback(panel);
            TextView accept = button(tr("Accept", "Согласиться"), true, null);
            TextView disagree = button(item.canAgree ? tr("Disagree", "Не согласиться") : tr("Reply", "Ответить"), false, () -> {
                dialog.dismiss();
                // Android posts OnDismiss; wait until the old sheet has released its slot.
                host.getWindow().getDecorView().post(() -> openArgument(item, session));
            });
            accept.setOnClickListener(v -> respond(dialog, item, session, "agree", null, feedback, accept, disagree));
            if (item.canAgree) {
                LinearLayout actions = Ui.row(host); actions.setBaselineAligned(false);
                LinearLayout.LayoutParams left = Ui.lp(0, -2, 1); left.setMarginEnd(Ui.dp(host, 8));
                actions.addView(disagree, left); actions.addView(accept, Ui.lp(0, -2, 1));
                panel.addView(actions);
            } else panel.addView(disagree);
        }
        panel.requestFocus(); dialog.show();
    }

    private void openArgument(Item item, Engine.Session session) {
        if (sheet != null || submitting || !active(session)) return;
        LinearLayout panel = host.sheetBody();
        addHeading(panel, tr("Your reply", "Ваш ответ"), item.context());
        panel.addView(Ui.space(host, 14));
        EditText reason = new EditText(host);
        reason.setTextSize(15); reason.setTextColor(theme.ink); reason.setHintTextColor(theme.muted);
        reason.setTypeface(Ui.font(host)); reason.setBackground(Ui.rounded(host, theme.inset, 14));
        reason.setInputType(InputType.TYPE_CLASS_TEXT | InputType.TYPE_TEXT_FLAG_MULTI_LINE | InputType.TYPE_TEXT_FLAG_CAP_SENTENCES);
        reason.setGravity(Gravity.TOP | Gravity.START); reason.setMinLines(2); reason.setMaxLines(5);
        reason.setFilters(new InputFilter[]{new InputFilter.LengthFilter(MAX_REASON_LENGTH)});
        reason.setHint(tr("What was assigned?", "Что вам задали?"));
        Ui.pad(reason, host, 12, 10, 12, 10); panel.addView(reason);
        panel.addView(Ui.space(host, 10));
        TextView feedback = feedback(panel);
        Dialog dialog = reviewSheet(panel, session);
        TextView send = button(tr("Send reply", "Отправить ответ"), true, null);
        send.setOnClickListener(v -> {
            String argument = argument(reason.getText().toString());
            if (argument == null) {
                message(feedback, tr("Add a short explanation.", "Добавьте короткое пояснение."), true);
                reason.requestFocus(); return;
            }
            respond(dialog, item, session, "disagree", argument, feedback, reason, send);
        });
        panel.addView(send);
        dialog.show(); reason.requestFocus();
        dialog.getWindow().setSoftInputMode(android.view.WindowManager.LayoutParams.SOFT_INPUT_ADJUST_RESIZE
                | android.view.WindowManager.LayoutParams.SOFT_INPUT_STATE_ALWAYS_VISIBLE);
    }

    private Dialog reviewSheet(LinearLayout panel, Engine.Session session) {
        Dialog dialog = host.diarySheet(panel, () -> {
            sheet = null;
            if (refreshOnDismiss && active(session)) { refreshOnDismiss = false; load(); }
        });
        sheet = dialog;
        return dialog;
    }

    private void addHeading(LinearLayout panel, String heading, String context) {
        panel.setFocusableInTouchMode(true);
        TextView title = text(heading, 23, theme.ink, Ui.MEDIUM);
        title.setLetterSpacing(-.03f);
        if (Build.VERSION.SDK_INT >= 28) title.setAccessibilityHeading(true);
        panel.addView(title);
        if (!context.isEmpty()) {
            TextView subtitle = text(context, 13, theme.muted, Ui.NORMAL);
            Ui.pad(subtitle, host, 0, 4, 0, 0); panel.addView(subtitle);
        }
    }

    private void addProposed(LinearLayout panel, String assignment) {
        LinearLayout block = Ui.column(host);
        block.setBackground(Ui.rounded(host, theme.inset, 16)); Ui.pad(block, host, 13, 11, 13, 12);
        block.addView(text(tr("Proposed homework", "Предлагаемое задание"), 11, theme.muted, Ui.MEDIUM));
        TextView copy = text(assignment, 15, theme.ink, Ui.NORMAL);
        Ui.pad(copy, host, 0, 4, 0, 0); block.addView(copy);
        panel.addView(block);
    }

    private TextView feedback(LinearLayout panel) {
        TextView view = text("", 13, theme.danger, Ui.NORMAL);
        view.setAccessibilityLiveRegion(View.ACCESSIBILITY_LIVE_REGION_POLITE);
        view.setVisibility(View.GONE);
        Ui.pad(view, host, 1, 0, 1, 8); panel.addView(view);
        return view;
    }

    private void respond(Dialog dialog, Item item, Engine.Session s, String action, String argument,
                         TextView feedback, View... controls) {
        if (submitting || sheet != dialog || !active(s)) return;
        submitting = true;
        for (View control : controls) control.setEnabled(false);
        message(feedback, tr("Sending…", "Отправляем…"), false);
        io.execute(() -> {
            boolean ok = false;
            int status = 0;
            try {
                Net.Resp response = new Net(s.baseUrl, s.token).respondHomeworkInbox(item.id, action, argument);
                status = response.status;
                ok = response.ok();
            } catch (Net.ApiError error) {
                status = error.status;
            } catch (IOException ignored) {
                // The user can retry in the same sheet without retyping the reason.
            }
            final boolean saved = ok;
            final int failure = status;
            host.runOnUiThread(() -> {
                if (!active(s)) return;
                submitting = false;
                if (saved) {
                    host.refreshHomeworkReview();
                    if (sheet == dialog) { refreshOnDismiss = true; dialog.dismiss(); }
                    else load();
                    return;
                }
                if (sheet != dialog || !dialog.isShowing()) { load(); return; }
                if (unsupported(failure) || failure == 409 || failure == 410) {
                    message(feedback, tr("This review has changed. Swipe down to refresh.",
                            "Запрос уже изменился. Смахните вниз, чтобы обновить список."), true);
                    refreshOnDismiss = true;
                } else {
                    for (View control : controls) control.setEnabled(true);
                    message(feedback, tr("Couldn’t send your response. Try again.",
                            "Не удалось отправить ответ. Попробуйте ещё раз."), true);
                }
            });
        });
    }

    void dispose() {
        disposed = true;
        io.shutdownNow();
        if (sheet != null) sheet.dismiss();
    }

    private boolean active(Engine.Session original) {
        if (disposed || host.isFinishing() || host.isDestroyed()) return false;
        Engine.Session current = prefs.session();
        return original.baseUrl.equals(current.baseUrl) && original.token.equals(current.token)
                && original.classId.equals(current.classId) && original.participantId.equals(current.participantId);
    }

    private void message(TextView feedback, String text, boolean error) {
        feedback.setTextColor(error ? theme.danger : theme.muted);
        feedback.setVisibility(View.VISIBLE);
        feedback.setText(text);
    }

    private TextView button(String title, boolean primary, Runnable click) {
        TextView b = text(title, 14, primary ? theme.onAction : theme.ink, Ui.MEDIUM);
        b.setGravity(Gravity.CENTER);
        b.setMinHeight(Ui.dp(host, 48));
        b.setFocusable(true);
        Ui.pad(b, host, 10, 6, 10, 6);
        b.setBackground(ripple(primary ? theme.action : theme.soft, 22));
        if (click != null) b.setOnClickListener(v -> click.run());
        return b;
    }

    private RippleDrawable ripple(int fill, int radius) {
        return new RippleDrawable(ColorStateList.valueOf(theme.ripple), Ui.rounded(host, fill, radius), Ui.rounded(host, Color.WHITE, radius));
    }
    private TextView text(String s, float size, int color, int weight) { return Ui.text(host, s, size, color, weight); }
    private String tr(String en, String ru) { return presentation.tr(en, ru); }
    private String title(Item item) { return item.title(presentation.ru(), tr("Homework concerns", "Замечания по Д/З")); }
    private String statusLabel(Item item) {
        if (item.answered()) return tr("Answered", "Ответ отправлен");
        if ("open".equals(item.status)) return tr("Open", "Открыт");
        return item.status;
    }

    /** Bold markers in server-authored copy only; never interpret HTML, links, or option text. */
    private static CharSequence detailText(String source) {
        SpannableStringBuilder text = new SpannableStringBuilder();
        int offset = 0;
        while (true) {
            int start = source.indexOf("**", offset);
            int end = start == -1 ? -1 : source.indexOf("**", start + 2);
            if (end == -1) return text.append(source, offset, source.length());
            text.append(source, offset, start);
            int from = text.length();
            text.append(source, start + 2, end);
            if (text.length() > from) text.setSpan(new StyleSpan(Typeface.BOLD), from, text.length(), Spanned.SPAN_EXCLUSIVE_EXCLUSIVE);
            offset = end + 2;
        }
    }

    private static boolean unsupported(int status) { return status == 404 || status == 405 || status == 501; }

    static String argument(String draft) {
        String value = draft.trim();
        if (value.length() > MAX_REASON_LENGTH) return null;
        return value.codePoints().anyMatch(c -> !Character.isWhitespace(c) && !Character.isSpaceChar(c)
                && !Character.isISOControl(c) && Character.getType(c) != Character.FORMAT) ? value : null;
    }

    static List<Item> items(List<Map<String,Object>> rows) throws IOException {
        Set<String> seen = new HashSet<>();
        List<Item> items = new ArrayList<>();
        for (Map<String,Object> row : rows) {
            Item item = new Item(row);
            if (item.id.isEmpty()) throw new IOException("invalid homework review id");
            if (seen.add(item.id)) items.add(item);
        }
        return items;
    }

    static final class Item {
        final String id, subject, date, status, optionText;
        final boolean canAgree;
        private final Object deadline;
        private final Map<String,Object> title, body;

        Item(Map<String,Object> row) {
            Object key = row.get("id");
            id = key instanceof Number || key instanceof String ? key.toString().trim() : "";
            subject = Json.str(row, "subject", "");
            date = Json.str(row, "date", "");
            status = Json.str(row, "status", "");
            optionText = Json.str(row, "optionText", "");
            canAgree = Json.bool(row, "canAgree", true);
            deadline = row.get("deadline");
            title = Json.obj(row.get("title"));
            body = Json.obj(row.get("body"));
        }

        boolean answered() { return "answered".equals(status); }
        String title(boolean ru, String fallback) { return localized(title, ru, fallback); }
        String body(boolean ru, String fallback) { return localized(body, ru, fallback); }
        String context() { return subject.isEmpty() ? date : date.isEmpty() ? subject : subject + " · " + date; }

        String deadline(Locale locale) {
            if (deadline instanceof Number) {
                long millis = ((Number) deadline).longValue();
                return millis > 0 ? DateFormat.getDateTimeInstance(DateFormat.MEDIUM, DateFormat.SHORT, locale).format(new Date(millis)) : "";
            }
            return deadline instanceof String ? ((String) deadline).trim() : "";
        }

        private static String localized(Map<String,Object> copy, boolean ru, String fallback) {
            String preferred = Json.str(copy, ru ? "ru" : "en", "").trim();
            if (!preferred.isEmpty()) return preferred;
            String other = Json.str(copy, ru ? "en" : "ru", "").trim();
            return other.isEmpty() ? fallback : other;
        }
    }
}
