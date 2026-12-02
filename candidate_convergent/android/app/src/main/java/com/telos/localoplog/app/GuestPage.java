package com.telos.localoplog.app;

import android.animation.ValueAnimator;
import android.content.res.ColorStateList;
import android.graphics.Color;
import android.graphics.Typeface;
import android.graphics.drawable.RippleDrawable;
import android.os.Build;
import android.os.Bundle;
import android.text.Editable;
import android.text.InputFilter;
import android.text.InputType;
import android.text.TextUtils;
import android.text.TextWatcher;
import android.view.Gravity;
import android.view.View;
import android.view.ViewGroup;
import android.view.animation.PathInterpolator;
import android.view.inputmethod.EditorInfo;
import android.widget.EditText;
import android.widget.FrameLayout;
import android.widget.ImageView;
import android.widget.LinearLayout;
import android.widget.ScrollView;
import android.widget.TextView;

import com.telos.localoplog.core.Json;
import com.telos.localoplog.core.Net;

import java.io.IOException;
import java.text.Normalizer;
import java.util.ArrayList;
import java.util.LinkedHashMap;
import java.util.List;
import java.util.Locale;
import java.util.Map;
import java.util.concurrent.ExecutorService;
import java.util.concurrent.Executors;

/** The guest form owns its draft, catalogue and one in-flight join. */
final class GuestPage {
    private final DiaryTheme theme;
    private final JoinActivity host;
    private final String base;
    private final boolean russian;
    private final ExecutorService io = Executors.newSingleThreadExecutor();
    final ScrollView view;
    private final LinearLayout content, groupRows;
    private final TextView message, retry, submitLabel;
    private final View submit, back;
    private final EditText name;
    private final Picker school, classroom;
    private final Map<String, School> catalogue = new LinkedHashMap<>();
    private final Map<String, String> groupValues = new LinkedHashMap<>();
    private final List<Picker> groupPickers = new ArrayList<>();
    private String schoolId = "", classId = "";
    private Picker opened;
    private boolean loading, loaded, joining, disposed, loadFailed;
    private Net.GuestReceipt receipt;

    private static final class School {
        final String id, name;
        final Map<String, Classroom> classes = new LinkedHashMap<>();
        School(String id, String name) { this.id = id; this.name = name; }
    }
    private static final class Classroom {
        final String id, label, year;
        final Map<String, List<String>> groups = new LinkedHashMap<>();
        Classroom(String id, String label, String year) { this.id = id; this.label = label; this.year = year; }
    }
    private static final class Choice {
        final String id, label, detail;
        Choice(String id, String label, String detail) { this.id = id; this.label = label; this.detail = detail; }
    }

    GuestPage(JoinActivity host, String base, Bundle state) {
        this.host = host; theme = DiaryTheme.of(host); this.base = base;
        russian = "ru".equals(host.getResources().getConfiguration().getLocales().get(0).getLanguage());
        view = new ScrollView(host);
        view.setFillViewport(true); view.setVerticalScrollBarEnabled(false); view.setOverScrollMode(View.OVER_SCROLL_NEVER);
        content = new LinearLayout(host) {
            @Override protected void onMeasure(int width, int height) {
                int side = Math.max(dp(24), (MeasureSpec.getSize(width) - dp(440)) / 2);
                if (side != getPaddingLeft()) setPadding(side, dp(14), side, dp(23));
                super.onMeasure(width, height);
            }
        };
        content.setOrientation(LinearLayout.VERTICAL);
        Ui.pad(content, host, 24, 14, 24, 23);
        content.setFocusableInTouchMode(true);
        view.addView(content, new FrameLayout.LayoutParams(-1, -2));

        LinearLayout previous = Ui.row(host); Ui.pad(previous, host, 11, 0, 15, 0);
        previous.setMinimumHeight(dp(46));
        previous.setBackground(new RippleDrawable(ColorStateList.valueOf(theme.tone(0x2320334F, 0x24FFFFFF)),
                host.onboardingBackGlass(previous), Ui.rounded(host, Color.WHITE, 24)));
        previous.addView(Ui.icon(host, R.drawable.ic_chevron_left, 17, theme.onPaperAccent));
        TextView backText = text(tr("Back", "Назад"), 13, theme.onPaperAccent, Ui.MEDIUM);
        backText.setPaddingRelative(dp(5), 0, 0, 0); previous.addView(backText);
        press(previous, host::showWelcome);
        back = previous; content.addView(back, Ui.lp(-2, -2));
        // Keep the form at the bottom at rest; the spacer yields when options or the keyboard need room.
        content.addView(new View(host), Ui.lp(-1, dp(32), 1f));

        TextView heading = text(tr("Find your class", "Найдите свой класс"), russian ? 37 : 43, theme.onPaper, Ui.MEDIUM);
        heading.setLetterSpacing(-0.055f);
        if (Build.VERSION.SDK_INT >= 28) heading.setAccessibilityHeading(true);
        content.addView(heading);
        TextView description = text(tr("Your school and class are all you need to get started.",
                "Для начала достаточно выбрать школу и класс."), 14, theme.onPaperMuted, Ui.NORMAL);
        description.setLineSpacing(dp(3), 1f); add(content, description, 8);

        school = new Picker(tr("School", "Школа"), tr("Choose a school", "Выберите школу"), R.drawable.ic_school,
                tr("Search schools", "Найти школу"), this::selectSchool);
        classroom = new Picker(tr("Class", "Класс"), tr("Choose a class", "Выберите класс"), R.drawable.ic_calendar_days,
                tr("Search classes", "Найти класс"), this::selectClass);
        add(content, school.card, 22); add(content, classroom.card, 8);
        groupRows = Ui.column(host); content.addView(groupRows);

        LinearLayout nameCard = Ui.column(host);
        nameCard.setBackground(Ui.stroked(host, theme.surface, theme.line, 23, .6f));
        Ui.pad(nameCard, host, 15, 11, 15, 9);
        TextView nameLabel = text(tr("Display name · optional", "Имя в дневнике · необязательно"), 11, theme.onPaperMuted, Ui.MEDIUM);
        nameCard.addView(nameLabel);
        name = input(tr("What should we call you?", "Как вас зовут?"));
        name.setInputType(InputType.TYPE_CLASS_TEXT | InputType.TYPE_TEXT_FLAG_CAP_WORDS);
        name.setFilters(new InputFilter[]{new InputFilter.LengthFilter(40)});
        name.setImeOptions(EditorInfo.IME_ACTION_DONE);
        name.setContentDescription(tr("Display name, optional", "Имя в дневнике, необязательно"));
        name.setBackgroundColor(Color.TRANSPARENT);
        Ui.pad(name, host, 0, 3, 0, 1); name.setMinHeight(dp(40));
        nameCard.addView(name); add(content, nameCard, 8);
        name.setOnFocusChangeListener((v, focused) -> { if (focused && opened != null) toggle(null); });
        name.setOnEditorActionListener((v, action, event) -> {
            if (action != EditorInfo.IME_ACTION_DONE) return false;
            host.hideKeyboard(name); name.clearFocus(); return true;
        });

        message = text("", 13, theme.onPaperMuted, Ui.NORMAL);
        message.setAccessibilityLiveRegion(View.ACCESSIBILITY_LIVE_REGION_POLITE);
        message.setVisibility(View.GONE); add(content, message, 12);
        retry = text(tr("Try again", "Попробовать снова"), 13, theme.onPaperAccent, Ui.MEDIUM);
        retry.setGravity(Gravity.CENTER); retry.setMinHeight(dp(45));
        retry.setBackground(pill(theme.soft, theme.line, 22));
        press(retry, this::load); retry.setVisibility(View.GONE); add(content, retry, 8);

        LinearLayout button = Ui.row(host); Ui.pad(button, host, 16, 8, 15, 8);
        button.setMinimumHeight(dp(57)); button.setBackground(pill(theme.tone(theme.onPaper, theme.action), Color.TRANSPARENT, 30));
        button.addView(Ui.icon(host, R.drawable.ic_calendar_days, 21, theme.onAction));
        submitLabel = text(tr("Open diary", "Открыть дневник"), 15, theme.onAction, Ui.MEDIUM);
        submitLabel.setPaddingRelative(dp(10), 0, 0, 0); button.addView(submitLabel, Ui.lp(0, -2, 1));
        button.addView(Ui.icon(host, R.drawable.ic_chevron_right, 17, theme.onAction));
        submit = button; press(submit, this::join); add(content, submit, 18);
        TextView footnote = text(tr("Private grades are available with Gosuslugi.", "Личные оценки доступны при входе через Госуслуги."), 11, theme.onPaperMuted, Ui.NORMAL);
        footnote.setGravity(Gravity.CENTER); add(content, footnote, 11);

        if (state != null) {
            schoolId = state.getString("school", ""); classId = state.getString("class", "");
            name.setText(state.getString("name", ""));
            Bundle groups = state.getBundle("groups");
            if (groups != null) for (String key : groups.keySet()) groupValues.put(key, groups.getString(key, ""));
        }
        updateForm(); load();
    }

    Bundle save() {
        Bundle out = new Bundle(), groups = new Bundle();
        out.putString("school", schoolId); out.putString("class", classId); out.putString("name", name.getText().toString());
        for (Map.Entry<String, String> entry : groupValues.entrySet()) groups.putString(entry.getKey(), entry.getValue());
        out.putBundle("groups", groups);
        return out;
    }

    boolean blockBack() { return joining; }
    void loseFocus() {
        View focused = host.getCurrentFocus();
        if (focused != null) { host.hideKeyboard(focused); focused.clearFocus(); }
    }
    void dispose() {
        disposed = true; io.shutdownNow();
        school.stop(); classroom.stop();
        for (Picker group : groupPickers) group.stop();
    }

    private void load() {
        if (loading || joining || loaded) return;
        loading = true; loadFailed = false; say("", false); updateForm();
        io.execute(() -> {
            Map<String, School> result;
            try {
                Net.Resp response = new Net(base, "").get("/api/catalogue");
                if (!response.ok() || !(response.json.get("classes") instanceof List)) throw new IOException("catalogue unavailable");
                result = schools(Json.objs(response.json, "classes"));
            } catch (IOException | RuntimeException e) { result = null; }
            final Map<String, School> answer = result;
            host.runOnUiThread(() -> {
                if (disposed || host.isFinishing()) return;
                loading = false; loaded = answer != null; loadFailed = !loaded;
                if (!loaded) say(tr("Couldn’t load schools. Check your connection and try again.", "Не удалось загрузить школы. Проверьте подключение и попробуйте снова."), true);
                else {
                    catalogue.clear(); catalogue.putAll(answer);
                    if (catalogue.isEmpty()) say(tr("No schools have been added to the diary yet.", "В дневник пока не добавлена ни одна школа."), false);
                    if (pickedSchool() == null) schoolId = "";
                    if (pickedClass() == null) { classId = ""; groupValues.clear(); }
                    updateGroups();
                }
                updateForm();
            });
        });
    }

    private static Map<String, School> schools(List<Map<String, Object>> rows) {
        Map<String, School> out = new LinkedHashMap<>();
        for (Map<String, Object> row : rows) {
            String sid = Json.str(row, "schoolId", ""), cid = Json.str(row, "classId", "");
            if (sid.isEmpty() || cid.isEmpty()) continue;
            School school = out.computeIfAbsent(sid, key -> new School(key, Json.str(row, "schoolName", key)));
            Classroom c = new Classroom(cid, Json.str(row, "className", cid), Json.str(row, "year", ""));
            for (Map<String, Object> group : Json.objs(row, "groups")) {
                String subject = Json.str(group, "subject", ""), name = Json.str(group, "group", "");
                if (subject.isEmpty() || name.isEmpty()) continue;
                List<String> options = c.groups.computeIfAbsent(subject, key -> new ArrayList<>());
                if (!options.contains(name)) options.add(name);
            }
            school.classes.put(cid, c);
        }
        return out;
    }

    private School pickedSchool() { return catalogue.get(schoolId); }
    private Classroom pickedClass() { School s = pickedSchool(); return s == null ? null : s.classes.get(classId); }

    private void selectSchool(Choice value) {
        if (!value.id.equals(schoolId)) { schoolId = value.id; classId = ""; groupValues.clear(); updateGroups(); }
        say("", false); updateForm();
        toggle(classroom);
    }

    private void selectClass(Choice value) {
        toggle(null);
        if (!value.id.equals(classId)) { classId = value.id; groupValues.clear(); updateGroups(); }
        say("", false); updateForm();
    }

    private void updateGroups() {
        for (Picker child : groupPickers) child.stop();
        groupRows.removeAllViews(); groupPickers.clear();
        Classroom c = pickedClass();
        if (c == null) return;
        for (Map.Entry<String, List<String>> entry : c.groups.entrySet()) {
            String subject = entry.getKey(); List<String> options = entry.getValue();
            if (!options.contains(groupValues.get(subject))) groupValues.remove(subject);
            if (options.size() == 1) { groupValues.put(subject, options.get(0)); continue; }
            Picker picker = new Picker(subject, tr("Choose a subgroup", "Выберите группу"), R.drawable.ic_book_open, "", value -> {
                groupValues.put(subject, value.id); toggle(null); updateForm();
            });
            for (String value : options) picker.choices.add(new Choice(value, value, ""));
            picker.selectedId = groupValues.getOrDefault(subject, "");
            picker.display(picker.selectedId); groupPickers.add(picker); add(groupRows, picker.card, 8);
        }
    }

    private void updateForm() {
        School s = pickedSchool(); Classroom c = pickedClass();
        school.choices.clear();
        for (School item : catalogue.values()) school.choices.add(new Choice(item.id, item.name, ""));
        school.selectedId = schoolId;
        school.display(s == null ? loading ? tr("Loading schools…", "Загружаем школы…") : "" : s.name);
        classroom.choices.clear();
        if (s != null) for (Classroom item : s.classes.values()) classroom.choices.add(new Choice(item.id, item.label, year(item.year)));
        classroom.selectedId = classId;
        classroom.display(c == null && s == null ? tr("Choose a school first", "Сначала выберите школу") : c == null ? "" : displayClass(c));
        boolean locked = joining || receipt != null;
        school.card.setEnabled(loaded && !catalogue.isEmpty() && !locked);
        classroom.card.setEnabled(s != null && !locked);
        school.card.setAlpha(school.card.isEnabled() ? 1f : .78f);
        classroom.card.setAlpha(classroom.card.isEnabled() ? 1f : .72f);
        for (Picker picker : groupPickers) {
            picker.display(groupValues.getOrDefault(picker.title, ""));
            picker.selectedId = groupValues.getOrDefault(picker.title, "");
            picker.card.setEnabled(!locked);
        }
        name.setEnabled(!locked);
        boolean ready = !joining && c != null && groupValues.keySet().containsAll(c.groups.keySet());
        submit.setEnabled(ready); submit.setAlpha(ready || joining ? 1f : .43f);
        submitLabel.setText(joining ? tr("Opening diary…", "Открываем дневник…")
                : receipt != null ? tr("Retry opening diary", "Попробовать открыть снова") : tr("Open diary", "Открыть дневник"));
        back.setEnabled(!blockBack());
        retry.setVisibility(loadFailed && !loading ? View.VISIBLE : View.GONE);
    }

    private String year(String value) { return value.replace('-', '/'); }
    private String displayClass(Classroom c) { return c.year.isEmpty() ? c.label : c.label + " · " + year(c.year); }

    private void join() {
        Classroom room = pickedClass();
        if (joining || room == null || !groupValues.keySet().containsAll(room.groups.keySet())) return;
        String nickname = name.getText().toString().trim();
        if (nickname.length() > 40 || nickname.codePoints().anyMatch(Character::isISOControl)) {
            say(tr("Use a display name of up to 40 characters.", "Имя должно содержать не более 40 знаков."), true); return;
        }
        List<Map<String,Object>> selected = new ArrayList<>();
        for (String subject : room.groups.keySet()) selected.add(Json.map("subject", subject, "group", groupValues.get(subject)));
        joining = true; loseFocus(); toggle(null); say("", false); updateForm();
        final Net.GuestReceipt previous = receipt;
        io.execute(() -> {
            Net.GuestReceipt pending = previous; Net.GuestSession result = null; String error = "";
            try {
                Net net = new Net(base, "");
                if (pending == null) pending = net.createGuest(room.id, nickname, selected);
                result = net.verifyGuest(pending, room.id);
            } catch (Net.ApiError e) { error = e.error; }
            catch (IOException | RuntimeException e) { error = "network"; }
            final Net.GuestReceipt resume = pending; final Net.GuestSession joined = result; final String issue = error;
            host.runOnUiThread(() -> {
                if (disposed || host.isFinishing()) return;
                joining = false; receipt = resume;
                if (joined != null) { host.enterGuest(base, joined); return; }
                if (resume != null) say(tr("Couldn’t finish opening the diary. Retry to resume this session.",
                        "Не удалось открыть дневник. Попробуйте продолжить этот сеанс."), true);
                else if ("rate-limited".equals(issue)) say(tr("Too many attempts. Try again in a few minutes.", "Слишком много попыток. Попробуйте чуть позже."), true);
                else if ("class-not-found".equals(issue) || "bad-groups".equals(issue)) {
                    loaded = false; schoolId = ""; classId = ""; catalogue.clear(); groupValues.clear(); updateGroups();
                    loadFailed = true; say(tr("This class changed. Reload the school list and choose again.", "Список классов изменился. Обновите список школ и выберите класс снова."), true);
                } else say(tr("Couldn’t open the diary. Check your connection and try again.", "Не удалось открыть дневник. Проверьте подключение и попробуйте снова."), true);
                updateForm();
            });
        });
    }

    private interface Selected { void accept(Choice choice); }
    private final class Picker {
        final String title, hint;
        final LinearLayout card, inner, results;
        final TextView value;
        final FrameLayout tray;
        final ImageView arrow, symbol;
        final ArrayList<Choice> choices = new ArrayList<>();
        final EditText query;
        final Selected selection;
        String selectedId = "";
        private int visibleLimit = 5;
        ValueAnimator motion;

        Picker(String title, String hint, int icon, String search, Selected selection) {
            this.title = title; this.hint = hint; this.selection = selection;
            card = Ui.column(host); card.setBackground(Ui.stroked(host, theme.surface, theme.line, 23, .6f)); card.setClipToOutline(true);
            // Animate the press against the expanding card, like the Settings accordions.
            card.setForeground(new RippleDrawable(ColorStateList.valueOf(theme.tone(0x1C20334F, 0x24FFFFFF)), null, Ui.rounded(host, Color.WHITE, 23)));
            LinearLayout header = Ui.row(host); Ui.pad(header, host, 14, 9, 14, 9); header.setMinimumHeight(dp(65));
            symbol = Ui.icon(host, icon, 20, theme.onPaperAccent);
            header.addView(symbol);
            LinearLayout words = Ui.column(host); words.setPaddingRelative(dp(11), 0, dp(7), 0);
            TextView caption = text(title, 11, theme.onPaperMuted, Ui.MEDIUM); words.addView(caption);
            value = text(hint, 15, theme.onPaper, Ui.MEDIUM); value.setMaxLines(2); value.setEllipsize(TextUtils.TruncateAt.END);
            Ui.pad(value, host, 0, 3, 0, 0); words.addView(value);
            header.addView(words, Ui.lp(0, -2, 1));
            arrow = Ui.icon(host, R.drawable.ic_chevron_down, 18, theme.onPaperAccent); header.addView(arrow);
            press(card, () -> toggle(opened == this ? null : this)); card.addView(header);
            tray = new FrameLayout(host); tray.setVisibility(View.GONE); card.addView(tray, Ui.lp(-1, -2));
            inner = Ui.column(host); Ui.pad(inner, host, 12, 0, 12, 9);
            tray.addView(inner, new FrameLayout.LayoutParams(-1, -2));
            query = search.isEmpty() ? null : input(search);
            if (query != null) {
                query.setInputType(InputType.TYPE_CLASS_TEXT); query.setImeOptions(EditorInfo.IME_ACTION_DONE);
                query.setBackground(Ui.rounded(host, theme.soft, 16));
                Ui.pad(query, host, 12, 8, 12, 8); query.setMinHeight(dp(45)); inner.addView(query);
                query.addTextChangedListener(new TextWatcher() {
                    @Override public void beforeTextChanged(CharSequence s, int start, int count, int after) {}
                    @Override public void onTextChanged(CharSequence s, int start, int before, int count) { if (opened == Picker.this) fill(); }
                    @Override public void afterTextChanged(Editable s) {}
                });
                query.setOnEditorActionListener((v, action, e) -> {
                    if (action != EditorInfo.IME_ACTION_DONE) return false;
                    host.hideKeyboard(query); query.clearFocus(); return true;
                });
            }
            results = Ui.column(host); add(inner, results, query == null ? 0 : 6);
        }

        void display(String selected) {
            value.setText(selected.isEmpty() ? hint : selected); value.setTextColor(selectedId.isEmpty() ? theme.onPaperMuted : theme.onPaper);
            symbol.setColorFilter(selectedId.isEmpty() ? theme.onPaperAccent : theme.tone(0xFF35635A, 0xFFE3E3E4));
        }
        void fill() {
            results.removeAllViews();
            boolean searchable = query != null;
            String filter = searchKey(searchable ? query.getText().toString() : "");
            int matches = 0, drawn = 0;
            for (Choice item : choices) {
                String key = searchKey(item.label + " " + item.detail);
                if (!containsWords(key, filter)) continue;
                matches++;
                if (drawn >= visibleLimit && searchable) continue;
                drawn++;
                LinearLayout row = Ui.row(host); Ui.pad(row, host, 11, 6, 9, 6);
                row.setMinimumHeight(dp(46));
                boolean selected = item.id.equals(selectedId);
                row.setBackground(pill(selected ? theme.tone(0xFFE7F0ED, 0xFF38393D) : Color.TRANSPARENT, Color.TRANSPARENT, 14));
                row.setSelected(selected);
                TextView option = text(item.label, 14, theme.onPaper, selected ? Ui.MEDIUM : Ui.NORMAL);
                row.addView(option, Ui.lp(0, -2, 1));
                if (!item.detail.isEmpty()) {
                    TextView detail = text(item.detail, 11, theme.onPaperMuted, Ui.NORMAL);
                    detail.setPaddingRelative(dp(8), 0, dp(selected ? 7 : 0), 0);
                    row.addView(detail);
                }
                if (selected) row.addView(Ui.icon(host, R.drawable.ic_check, 16, theme.tone(0xFF35635A, 0xFFE3E3E4)));
                press(row, () -> selection.accept(item)); results.addView(row);
            }
            if (matches == 0) quiet(tr("No matches. Try a different search.", "Ничего не найдено. Попробуйте другой запрос."));
            else if (matches > drawn) {
                TextView more = text(tr("Show more", "Показать ещё"), 13, theme.onPaperAccent, Ui.MEDIUM);
                more.setGravity(Gravity.CENTER_VERTICAL); more.setMinHeight(dp(44));
                Ui.pad(more, host, 11, 0, 8, 0);
                more.setBackground(pill(Color.TRANSPARENT, Color.TRANSPARENT, 14));
                press(more, () -> { visibleLimit += 6; fill(); }); results.addView(more);
            }
        }
        void quiet(String hint) {
            TextView note = text(hint, 12, theme.onPaperMuted, Ui.NORMAL); Ui.pad(note, host, 11, 8, 8, 4); results.addView(note);
        }
        void open(boolean expanded) {
            stop();
            if (!expanded && query != null && query.hasFocus()) { host.hideKeyboard(query); query.clearFocus(); }
            int from = tray.getVisibility() == View.VISIBLE ? tray.getHeight() : 0;
            if (expanded) {
                visibleLimit = 5;
                if (query != null && query.length() > 0) query.setText("");
                fill();
            }
            int width = card.getWidth();
            if (!host.welcomeMotion() || width == 0) { finish(expanded); return; }
            inner.measure(View.MeasureSpec.makeMeasureSpec(width, View.MeasureSpec.EXACTLY), View.MeasureSpec.makeMeasureSpec(0, View.MeasureSpec.UNSPECIFIED));
            int end = expanded ? inner.getMeasuredHeight() : 0;
            tray.setVisibility(View.VISIBLE);
            float startArrow = arrow.getRotation(), endArrow = expanded ? 180 : 0;
            float startAlpha = from == 0 ? 0 : inner.getAlpha();
            ValueAnimator a = ValueAnimator.ofFloat(0, 1); motion = a;
            a.setDuration(255); a.setInterpolator(new PathInterpolator(.23f, 0, .20f, 1));
            a.addUpdateListener(v -> {
                float f = (float)v.getAnimatedValue();
                height(Math.round(from + (end - from) * f));
                inner.setAlpha(startAlpha + ((expanded ? 1f : 0f) - startAlpha) * f);
                arrow.setRotation(startArrow + (endArrow - startArrow) * f);
            });
            a.addListener(new android.animation.AnimatorListenerAdapter() {
                @Override public void onAnimationEnd(android.animation.Animator a) {
                    motion = null; finish(expanded);
                }
            });
            a.start();
        }
        void finish(boolean expanded) {
            tray.setVisibility(expanded ? View.VISIBLE : View.GONE); height(-2);
            inner.setAlpha(1); arrow.setRotation(expanded ? 180 : 0);
            if (expanded) card.post(() -> {
                if (opened != this || !card.isShown()) return;
                int[] window = new int[2], position = new int[2];
                view.getLocationInWindow(window); card.getLocationInWindow(position);
                int bottom = window[1] + view.getHeight() - view.getPaddingBottom();
                int wanted = position[1] + Math.min(card.getHeight(), dp(177)) + dp(8);
                int room = position[1] - window[1] - view.getPaddingTop() - dp(8);
                int shift = Math.min(wanted - bottom, room);
                if (shift > 0) {
                    if (host.welcomeMotion()) view.smoothScrollBy(0, shift); else view.scrollBy(0, shift);
                }
            });
        }
        void height(int h) {
            ViewGroup.LayoutParams lp = tray.getLayoutParams();
            if (lp.height != h) { lp.height = h; tray.setLayoutParams(lp); }
        }
        void stop() { if (motion != null) { motion.removeAllListeners(); motion.cancel(); motion = null; } }
    }

    private void toggle(Picker next) {
        Picker previous = opened;
        if (previous == next) return;
        opened = next;
        if (previous != null) previous.open(false);
        if (next != null) next.open(true);
    }

    private static String searchKey(String value) {
        return Normalizer.normalize(value, Normalizer.Form.NFD).toLowerCase(Locale.ROOT)
                .replaceAll("\\p{M}+", "").replaceAll("[^\\p{L}\\p{N}]+", " ").trim();
    }
    private static boolean containsWords(String value, String filter) {
        for (String word : filter.split(" +")) if (!value.contains(word)) return false;
        return true;
    }

    private void say(String value, boolean warning) {
        message.setText(value); message.setTextColor(warning ? theme.danger : theme.onPaperMuted);
        message.setVisibility(value.isEmpty() ? View.GONE : View.VISIBLE);
    }
    private void add(LinearLayout parent, View child, int top) {
        LinearLayout.LayoutParams lp = Ui.lp(-1, -2); lp.topMargin = dp(top); parent.addView(child, lp);
    }
    private int dp(float v) { return Ui.dp(host, v); }
    private String tr(String en, String ru) { return russian ? ru : en; }
    private TextView text(String value, float size, int color, int weight) {
        TextView t = Ui.text(host, value, size, color, weight);
        if (Build.VERSION.SDK_INT >= 28) t.setTypeface(Typeface.create(Ui.font(host), weight, false));
        return t;
    }
    private EditText input(String hint) {
        EditText t = new EditText(host); t.setSingleLine(true); t.setTextSize(15);
        t.setTextColor(theme.onPaper); t.setHintTextColor(theme.onPaperMuted); t.setTypeface(Ui.font(host));
        t.setHint(hint); return t;
    }
    private RippleDrawable pill(int fill, int edge, float radius) {
        return new RippleDrawable(ColorStateList.valueOf(fill == theme.tone(theme.onPaper, theme.action) ? theme.tone(0x35FFFFFF, 0x3517181B) : theme.tone(0x1C20334F, 0x24FFFFFF)),
                edge == Color.TRANSPARENT ? Ui.rounded(host, fill, radius) : Ui.stroked(host, fill, edge, radius, .7f),
                Ui.rounded(host, Color.WHITE, radius));
    }
    private void press(View button, Runnable action) {
        button.setFocusable(true);
        button.setOnClickListener(v -> {
            v.performHapticFeedback(android.view.HapticFeedbackConstants.CLOCK_TICK);
            action.run();
        });
    }
}
