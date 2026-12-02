package com.telos.localoplog.app;

import android.animation.ValueAnimator;
import android.content.res.ColorStateList;
import android.graphics.Bitmap;
import android.graphics.BitmapFactory;
import android.graphics.Canvas;
import android.graphics.Color;
import android.graphics.ImageDecoder;
import android.graphics.Paint;
import android.graphics.RectF;
import android.graphics.Typeface;
import android.graphics.drawable.RippleDrawable;
import android.net.Uri;
import android.os.Build;
import android.os.Bundle;
import android.text.InputFilter;
import android.text.InputType;
import android.text.TextUtils;
import android.view.Gravity;
import android.view.View;
import android.view.ViewGroup;
import android.view.inputmethod.EditorInfo;
import android.view.inputmethod.InputMethodManager;
import android.widget.EditText;
import android.widget.FrameLayout;
import android.widget.ImageView;
import android.widget.LinearLayout;
import android.widget.TextView;

import com.telos.localoplog.core.Engine;
import com.telos.localoplog.core.Json;
import com.telos.localoplog.core.Net;

import java.io.IOException;
import java.io.InputStream;
import java.text.DateFormat;
import java.util.Date;
import java.util.Locale;
import java.util.Map;
import java.util.concurrent.ExecutorService;
import java.util.concurrent.Executors;

/** Retained settings tab. Profile mutations are explicit; language changes apply immediately. */
final class SettingsPage {
    private final DiaryTheme theme;
    private final DayActivity host;
    private final Prefs prefs;
    private final DiaryPreferences presentation;
    private final Runnable refreshDock;
    private final ExecutorService io = Executors.newSingleThreadExecutor();
    private final FrameLayout root;
    private final DiaryScrollView scroll;
    private final DiaryGlass headerGlass;
    private final LinearLayout content;
    private Section profile, connection, language, appearance, codes, reauth, review, session, updates, opened;
    private TextView updateStatus, updateAction;
    private HomeworkReviewInbox reviewInbox;
    private TextView profileName, className, initials, connectionBadge, connectionCopy, syncNote, connectionAction, profileNote, removePhoto, saveName, pendingNote, codesValue, reauthValue;
    private android.widget.Switch reauthToggle;
    private TextView reauthDetails;
    private ImageView photo;
    private EditText nameInput;
    private Bitmap avatar;
    private String name;
    private boolean profileLoaded, busy, disposed, connectionKnown;
    private String message = "";
    private boolean messageError;

    SettingsPage(DayActivity host, Prefs prefs, DiaryPreferences presentation, Bundle state, Runnable refreshDock) {
        this.host = host; theme = DiaryTheme.of(host); this.prefs = prefs; this.presentation = presentation; this.refreshDock = refreshDock;
        name = prefs.session().name;
        root = new FrameLayout(host); root.setBackgroundColor(theme.canvas);
        scroll = new DiaryScrollView(host);
        scroll.setStretchWhenContentFits(true);
        scroll.setVerticalScrollBarEnabled(false); scroll.setClipToPadding(false); scroll.setFillViewport(true);
        scroll.setPadding(dp(16), dp(66), dp(16), dp(106));
        content = Ui.column(host); scroll.addView(content);
        root.addView(scroll, new FrameLayout.LayoutParams(-1, -1));
        headerGlass = new DiaryGlass(host, content, true, 0.32f);
        root.addView(headerGlass, new FrameLayout.LayoutParams(-1, dp(66)));
        TextView heading = text(tr("Settings", "Настройки"), 30, theme.ink, Ui.NORMAL);
        heading.setLetterSpacing(-0.045f); heading.setGravity(Gravity.CENTER_VERTICAL);
        Ui.pad(heading, host, 16, 10, 16, 12); heading.setMinHeight(dp(66));
        if (Build.VERSION.SDK_INT >= 28) heading.setAccessibilityHeading(true);
        root.addView(heading, new FrameLayout.LayoutParams(-1, -2));
        heading.addOnLayoutChangeListener((v,l,t,r,b,ol,ot,or,ob) -> {
            int height = b - t;
            if (height == scroll.getPaddingTop()) return;
            scroll.setPadding(dp(16), height, dp(16), dp(106));
            ViewGroup.LayoutParams lp = headerGlass.getLayoutParams(); lp.height = height; headerGlass.setLayoutParams(lp);
        });
        scroll.setOnStretch(this::refresh);
        build();
        if (state != null) {
            switch (state.getString("open", "")) {
                case "profile": opened = profile; break;
                case "connection": opened = connection; break;
                case "language": opened = language; break;
                case "appearance": opened = appearance; break;
                case "codes": opened = codes; break;
                case "reauth": opened = reauth; break;
                case "review": opened = review; break;
                case "session": opened = session; updatePendingNote(); break;
                case "updates": opened = updates; break;
                default: break;
            }
            if (opened != null) opened.setOpen(true, false);
            String draft = state.getString("nameDraft");
            if (draft != null) nameInput.setText(draft);
            scroll.post(() -> scroll.scrollTo(0, state.getInt("scroll")));
        }
        updateProfileViews();
    }

    View view() { return root; }
    void scrollToTop() { scroll.smoothScrollTo(0, 0); }
    Bundle save() {
        Bundle state = new Bundle();
        state.putString("open", opened == null ? "" : opened.id);
        state.putInt("scroll", scroll.getScrollY());
        if (!draft().equals(name)) state.putString("nameDraft", nameInput.getText().toString());
        return state;
    }
    void onVisible() {
        String label = prefs.session().className;
        className.setText(label.isEmpty() ? tr("Your diary profile", "Ваш профиль в дневнике") : label);
        if (!profileLoaded && !busy) request(tr("Couldn’t load your profile. Open Settings again to retry.", "Не удалось загрузить профиль. Откройте настройки снова."), net -> snapshot(net, net.profile(), true));
        updateCodesStatus();
        updateReauthStatus();
        if (opened == review) reviewInbox.load();
    }
    boolean editingProfile() { return nameInput.hasFocus(); }
    void dismissKeyboard() {
        if (!nameInput.hasFocus()) return;
        InputMethodManager im = (InputMethodManager) host.getSystemService(android.content.Context.INPUT_METHOD_SERVICE);
        if (im != null) im.hideSoftInputFromWindow(nameInput.getWindowToken(), 0);
        nameInput.clearFocus();
    }
    void dispose() {
        disposed = true; io.shutdownNow();
        reviewInbox.dispose();
        for (Section s : new Section[]{profile, connection, language, appearance, codes, reauth, review, session, updates}) if (s != null) s.stop();
    }

    private void build() {
        TextView hint;
        profile = new Section("profile");
        LinearLayout row = row();
        Ui.pad(row, host, 15, 15, 15, 15);
        FrameLayout portrait = new FrameLayout(host);
        android.graphics.drawable.GradientDrawable wash = new android.graphics.drawable.GradientDrawable(
                android.graphics.drawable.GradientDrawable.Orientation.TL_BR, new int[]{theme.tone(0xFFF0EEE1, 0xFF46474D), theme.tone(0xFFD8E1D2, 0xFF2B2C30)});
        wash.setCornerRadius(dp(36)); portrait.setBackground(wash); portrait.setClipToOutline(true);
        initials = text("", 23, theme.tone(0xFF475744, 0xFFE0E1E3), Ui.MEDIUM); initials.setGravity(Gravity.CENTER);
        portrait.addView(initials, new FrameLayout.LayoutParams(-1, -1));
        photo = new ImageView(host); photo.setScaleType(ImageView.ScaleType.CENTER_CROP);
        portrait.addView(photo, new FrameLayout.LayoutParams(-1, -1));
        row.addView(portrait, Ui.lp(dp(64), dp(64)));
        LinearLayout identity = Ui.column(host); identity.setPaddingRelative(dp(13), 0, dp(8), 0);
        profileName = text("", 19, theme.ink, Ui.SEMIBOLD); profileName.setMaxLines(2); profileName.setEllipsize(TextUtils.TruncateAt.END);
        profileName.setLetterSpacing(-0.025f); identity.addView(profileName);
        className = text(tr("Your diary profile", "Ваш профиль в дневнике"), 12, theme.muted, Ui.NORMAL);
        Ui.pad(className, host, 0, 4, 0, 0); identity.addView(className);
        row.addView(identity, Ui.lp(0, -2, 1));
        profile.header(row); content.addView(profile.card);
        LinearLayout edit = profile.inside;
        edit.addView(text(tr("Display name", "Имя в дневнике"), 12, theme.muted, Ui.MEDIUM));
        nameInput = new EditText(host);
        nameInput.setTextSize(15); nameInput.setTextColor(theme.ink); nameInput.setHintTextColor(theme.muted);
        nameInput.setTypeface(Ui.font(host)); nameInput.setSingleLine(true);
        nameInput.setInputType(InputType.TYPE_CLASS_TEXT | InputType.TYPE_TEXT_FLAG_CAP_WORDS);
        nameInput.setImeOptions(EditorInfo.IME_ACTION_DONE); nameInput.setHint(tr("Your name", "Ваше имя"));
        nameInput.setFilters(new InputFilter[]{new InputFilter.LengthFilter(96)});
        nameInput.setBackground(Ui.rounded(host, theme.inset, 17)); nameInput.setMinHeight(dp(50));
        Ui.pad(nameInput, host, 13, 8, 13, 8); edit.addView(Ui.space(host, 7)); edit.addView(nameInput);
        nameInput.setText(name);
        nameInput.setOnEditorActionListener((v, action, event) -> { if (action != EditorInfo.IME_ACTION_DONE) return false; saveName(); return true; });
        nameInput.addTextChangedListener(new android.text.TextWatcher() {
            @Override public void beforeTextChanged(CharSequence s, int start, int count, int after) {}
            @Override public void onTextChanged(CharSequence s, int start, int before, int count) { if (saveName != null) updateButtons(); }
            @Override public void afterTextChanged(android.text.Editable e) {}
        });
        edit.addView(Ui.space(host, 8));
        saveName = action(tr("Save name", "Сохранить имя"), true, this::saveName); edit.addView(saveName);
        edit.addView(Ui.space(host, 9));
        edit.addView(action(tr("Choose profile photo", "Выбрать фото профиля"), false, host::pickProfilePhoto));
        removePhoto = action(tr("Remove photo", "Удалить фото"), false, this::removePhoto); edit.addView(removePhoto);
        hint = sub(tr("Your name can appear on homework you contribute. Your photo is visible only to you.",
                "Ваше имя видно у добавленных вами заданий. Фото профиля видите только вы."));
        Ui.pad(hint, host, 2, 9, 2, 0); edit.addView(hint);
        profileNote = sub(""); profileNote.setAccessibilityLiveRegion(View.ACCESSIBILITY_LIVE_REGION_POLITE);
        Ui.pad(profileNote, host, 2, 8, 2, 0); edit.addView(profileNote);

        sectionLabel(tr("Preferences", "Предпочтения"));
        LinearLayout preferences = groupCard();
        language = new Section("language", true);
        LinearLayout locale = standard(R.drawable.ic_languages, tr("Language", "Язык"));
        String current = presentation.language();
        TextView value = text("ru".equals(current) ? "Русский" : "en".equals(current) ? "English" : tr("System", "Системный"), 12, theme.muted, Ui.NORMAL);
        locale.addView(value);
        language.header(locale); preferences.addView(language.card);
        language.inside.addView(option(tr("System default", "Как в системе"), "auto", current, host::changeDiaryLanguage));
        language.inside.addView(option("English", "en", current, host::changeDiaryLanguage));
        language.inside.addView(option("Русский", "ru", current, host::changeDiaryLanguage));

        appearance = new Section("appearance", true);
        LinearLayout themeRow = standard(R.drawable.ic_appearance, tr("Theme", "Тема"));
        String choice = presentation.themeChoice();
        themeRow.addView(text(themeLabel(choice), 12, theme.muted, Ui.NORMAL));
        appearance.header(themeRow);
        preferences.addView(appearance.card);
        for (String key : new String[]{"auto", "light", "dark"}) {
            appearance.inside.addView(option(themeLabel(key), key, choice, host::changeDiaryTheme));
        }

        sectionLabel(tr("Connected diary", "Электронный дневник"));
        LinearLayout diaryGroup = groupCard();
        connection = new Section("connection", true);
        LinearLayout gos = standard(R.drawable.ic_book_open, tr("Gosuslugi", "Госуслуги"));
        connectionBadge = text("", 10, theme.muted, Ui.MEDIUM); connectionBadge.setMaxLines(1);
        Ui.pad(connectionBadge, host, 8, 5, 8, 5); connectionBadge.setBackground(Ui.rounded(host, theme.soft, 12));
        gos.addView(connectionBadge); connection.header(gos); diaryGroup.addView(connection.card);
        connectionCopy = sub(""); connection.inside.addView(connectionCopy);
        syncNote = sub(""); Ui.pad(syncNote, host, 0, 6, 0, 0); connection.inside.addView(syncNote);
        connection.inside.addView(Ui.space(host, 12));
        connectionAction = action(tr("Manage connection", "Управлять подключением"), true, host::openSettingsConnection);
        connection.inside.addView(connectionAction);
        providerStatus(null);

        codes = new Section("codes", true);
        LinearLayout codeRow = standard(R.drawable.ic_message, tr("Sign-in codes", "Коды для входа"));
        codesValue = text("", 12, theme.muted, Ui.NORMAL);
        codeRow.addView(codesValue);
        codes.header(codeRow); diaryGroup.addView(codes.card);
        codes.inside.addView(sub(tr("Show a one-tap code from SMS or MAX while the sign-in code screen is open. Nothing is saved.",
                "Показывать код из SMS или MAX одним нажатием на экране входа. Ничего не сохраняется.")));
        codes.inside.addView(Ui.space(host, 9));
        codes.inside.addView(action(tr("Open notification access", "Открыть доступ к уведомлениям"), false,
                () -> OtpNotificationListener.openSettings(host)));
        TextView codeGuide = action(tr("Setup guide", "Инструкция с примерами"), false, () -> {
            android.content.Intent guide = new android.content.Intent(android.content.Intent.ACTION_VIEW,
                    android.net.Uri.parse("https://diary.telos-spark.com/android#codes"));
            try { host.startActivity(guide); } catch (android.content.ActivityNotFoundException ignored) {}
        });
        codeGuide.setTextColor(theme.muted);
        codeGuide.setBackground(ripple(Color.TRANSPARENT, 18));
        codes.inside.addView(codeGuide);
        updateCodesStatus();

        reauth = new Section("reauth", true);
        LinearLayout reauthRow = standard(R.drawable.ic_refresh, tr("Auto-reconnect", "Автоподключение"));
        reauthValue = text("", 12, theme.muted, Ui.NORMAL);
        reauthRow.addView(reauthValue);
        reauth.header(reauthRow); diaryGroup.addView(reauth.card);
        reauthToggle = new android.widget.Switch(host);
        reauthToggle.setText(tr("Reconnect automatically", "Подключаться автоматически"));
        reauthToggle.setTextSize(14); reauthToggle.setTextColor(theme.ink);
        reauthToggle.setTypeface(Ui.font(host)); reauthToggle.setMinHeight(dp(52));
        reauthToggle.setSwitchPadding(dp(13));
        int[][] states = { {android.R.attr.state_checked}, {} };
        reauthToggle.setTrackTintList(new ColorStateList(states, new int[]{theme.tone(0xFF577B74, theme.action), theme.tone(0xFFC9CEC8, 0xFF53555B)}));
        reauthToggle.setThumbTintList(new ColorStateList(states, new int[]{theme.tone(0xFFFFFEFA, theme.onAction), theme.tone(0xFFFFFEFA, 0xFFE0E1E3)}));
        reauthToggle.setBackground(ripple(theme.tone(0xFFF2F4F0, 0xFF333438), 17));
        Ui.pad(reauthToggle, host, 12, 6, 12, 6);
        reauthToggle.setChecked(host.reauthAuto());
        reauthToggle.setOnCheckedChangeListener((button, checked) -> host.setReauthAuto(checked));
        reauth.inside.addView(reauthToggle, Ui.lp(-1, -2));
        TextView explain = sub(tr("When your session expires, use the sign-in details saved on this phone. You still confirm the code.",
                "Когда сессия истекает, используются данные входа с этого телефона. Код всё равно нужно подтвердить."));
        Ui.pad(explain, host, 2, 8, 2, 13); reauth.inside.addView(explain);
        reauthDetails = sub("");
        Ui.pad(reauthDetails, host, 2, 0, 2, 7); reauth.inside.addView(reauthDetails);
        reauth.inside.addView(action(tr("Save sign-in details", "Сохранить данные входа"), false, () -> host.showReauthSetup(false)));
        TextView remove = action(tr("Remove saved details", "Удалить сохранённые данные"), false, host::clearReauthCredentials);
        remove.setTextColor(theme.danger); remove.setBackground(ripple(Color.TRANSPARENT, 18));
        reauth.inside.addView(remove);
        reauth.inside.addView(Ui.space(host, 5));
        TextView simulate = action(tr("Test reconnection", "Проверить автоподключение"), false, host::simulateReauthExpiry);
        simulate.setBackground(ripple(Color.TRANSPARENT, 18)); simulate.setTextColor(theme.muted);
        reauth.inside.addView(simulate);
        updateReauthStatus();

        sectionLabel(tr("Class diary", "Дневник класса"));
        review = new Section("review");
        review.header(standard(R.drawable.ic_book_open, tr("Homework concerns", "Замечания по Д/З")));
        content.addView(review.card);
        reviewInbox = new HomeworkReviewInbox(host, prefs, presentation, review.inside, this::refresh);

        sectionLabel(tr("Session", "Сеанс"));
        session = new Section("session");
        session.header(standard(R.drawable.ic_logout, tr("Sign out", "Выйти"), theme.tone(0xFFF7E9E6, 0xFF493031), theme.danger));
        content.addView(session.card);
        pendingNote = sub(""); session.inside.addView(pendingNote);
        session.inside.addView(Ui.space(host, 10));
        TextView logout = action(tr("Sign out of Telos Diary", "Выйти из Telos Diary"), false, host::endSession);
        logout.setTextColor(theme.danger); session.inside.addView(logout);
        if (host.appUpdates.supported()) {
            sectionLabel(tr("App", "Приложение"));
            updates = new Section("updates");
            LinearLayout updateRow = standard(R.drawable.ic_refresh, tr("Updates", "Обновления"));
            updateStatus = text("", 12, theme.muted, Ui.NORMAL); updateRow.addView(updateStatus);
            updates.header(updateRow); content.addView(updates.card);
            updateAction = action("", true, () -> {
                if (host.appUpdates.version().isEmpty()) host.appUpdates.check(true); else host.appUpdates.install();
            });
            updates.inside.addView(updateAction);
            updates.inside.addView(Ui.space(host, 7));
            updates.inside.addView(action(tr("Download page and help", "Страница загрузки и справка"), false, host.appUpdates::openSite));
            updateAppRelease();
        }
        TextView version = text("Telos Diary  ·  " + BuildConfig.VERSION_NAME, 10, theme.muted, Ui.NORMAL);
        version.setGravity(Gravity.CENTER); Ui.pad(version, host, 0, 21, 0, 8); content.addView(version);
    }

    void updateAppRelease() {
        if (disposed || updateStatus == null) return;
        AppUpdates u = host.appUpdates;
        boolean newer = !u.version().isEmpty();
        updateStatus.setText(u.busy() ? tr("Please wait…", "Подождите…") : u.failed() ? tr("Try again", "Повторите попытку")
                : newer ? u.version() : BuildConfig.VERSION_NAME);
        updateStatus.setTextColor(u.failed() ? theme.danger : newer ? theme.positive : theme.muted);
        updateAction.setText(newer ? tr("Download update", "Скачать обновление") : tr("Check for updates", "Проверить обновления"));
        updateAction.setEnabled(!u.busy()); updateAction.setAlpha(u.busy() ? .55f : 1f);
        refresh();
    }

    void providerStatus(Map<String,Object> status) {
        if (status != null) connectionKnown = true;
        boolean connected = Json.bool(status == null ? java.util.Collections.emptyMap() : status, "connected", false);
        String issue = status == null ? "" : Json.str(status, "sessionError", "");
        boolean reconnect = connected && ("not-signed-in".equals(issue) || "connection-unreadable".equals(issue)
                || "class-changed-reconnect".equals(issue) || "pupil-unavailable".equals(issue));
        if (status == null) {
            if (!connectionKnown) {
                connectionBadge.setText(tr("Checking", "Проверяем"));
                connectionCopy.setText(tr("Checking the official diary connection…", "Проверяем подключение к дневнику…"));
                syncNote.setVisibility(View.GONE);
            }
            return;
        }
        connectionBadge.setText(reconnect ? tr("Sign in again", "Войдите снова") : connected ? tr("Connected", "Подключено") : tr("Not connected", "Не подключено"));
        connectionBadge.setTextColor(reconnect ? theme.danger : connected ? theme.tone(0xFF315844, 0xFFDCE0DE) : theme.muted);
        connectionBadge.setBackground(Ui.rounded(host, reconnect ? theme.tone(0xFFF7E9E6, 0xFF493031) : connected ? theme.tone(0xFFE7EFE6, 0xFF35373A) : theme.soft, 12));
        connectionCopy.setText(reconnect ? tr("Reconnect to resume automatic updates. Your existing grades stay available.", "Войдите снова, чтобы возобновить обновления. Загруженные оценки останутся доступны.")
                : connected ? tr("The official diary updates automatically.", "Официальный дневник обновляется автоматически.")
                : tr("Connect your official diary to see grades and receive automatic updates.", "Подключите официальный дневник, чтобы получать оценки и автоматические обновления."));
        long updated = Json.num(status, "updatedAt", 0);
        syncNote.setVisibility(connected && updated > 0 ? View.VISIBLE : View.GONE);
        if (updated > 0) syncNote.setText(tr("Last synced · ", "Последнее обновление · ")
                + DateFormat.getDateTimeInstance(DateFormat.MEDIUM, DateFormat.SHORT, presentation.locale()).format(new Date(updated)));
        connectionAction.setText(connected ? tr("Reconnect Gosuslugi", "Переподключить Госуслуги") : tr("Connect Gosuslugi", "Подключить Госуслуги"));
        refresh();
    }

    private void toggle(Section target) {
        if (opened == profile) dismissKeyboard();
        Section previous = opened;
        opened = previous == target ? null : target;
        if (target == codes) updateCodesStatus();
        if (target == reauth) updateReauthStatus();
        if (target == session && opened != null) updatePendingNote();
        if (previous != null) previous.setOpen(false, true);
        if (opened == review) reviewInbox.load();
        if (opened != null) opened.setOpen(true, true);
    }

    void updateReauthStatus() {
        if (reauthValue == null) return;
        boolean on = host.reauthAuto(), saved = host.reauthSaved();
        reauthValue.setText(!on ? tr("Off", "Выключено") : saved ? tr("On", "Включено") : tr("Set up", "Настроить"));
        reauthValue.setTextColor(on ? theme.tone(0xFF315844, 0xFFDCE0DE) : theme.muted);
        reauthDetails.setText(saved ? tr("Sign-in details saved on this phone", "Данные входа сохранены на телефоне")
                : tr("No sign-in details saved", "Данные входа не сохранены"));
        if (reauthToggle != null && reauthToggle.isChecked() != on) {
            reauthToggle.setOnCheckedChangeListener(null);
            reauthToggle.setChecked(on);
            reauthToggle.setOnCheckedChangeListener((button, checked) -> host.setReauthAuto(checked));
        }
    }

    private void updateCodesStatus() {
        if (codesValue == null) return;
        boolean on = OtpNotificationListener.isEnabled(host);
        codesValue.setText(on ? tr("On", "Включено") : tr("Off", "Выключено"));
        codesValue.setTextColor(on ? theme.tone(0xFF315844, 0xFFDCE0DE) : theme.muted);
    }

    private void updatePendingNote() {
        pendingNote.setText(host.pendingDiaryEdits() > 0
                ? tr("Unsent homework changes stay on this phone until you sign in again.", "Неотправленные изменения останутся на этом телефоне до следующего входа.")
                : tr("You’ll need to sign in again to open this diary.", "Чтобы снова открыть дневник, потребуется войти."));
    }

    private final class Section {
        final String id;
        final LinearLayout card = Ui.column(host);
        final LinearLayout inside = Ui.column(host);
        final FrameLayout tray = new FrameLayout(host);
        ImageView arrow;
        ValueAnimator animation;
        float reveal;

        Section(String id) { this(id, false); }

        Section(String id, boolean grouped) {
            this.id = id;
            if (!grouped) { card.setBackground(Ui.rounded(host, theme.raised, 26)); card.setClipToOutline(true); }
            // The feedback follows the row's live bounds as the tray unfolds.
            card.setForeground(new RippleDrawable(ColorStateList.valueOf(theme.tone(0x17171715, 0x24FFFFFF)),
                    grouped ? null : Ui.stroked(host, Color.TRANSPARENT, theme.tone(0xBDFFFFFF, 0x80676A74), 26, .7f),
                    Ui.rounded(host, Color.WHITE, grouped ? 0 : 26)));
            Ui.pad(inside, host, 15, 1, 15, 15);
            tray.addView(inside, new FrameLayout.LayoutParams(-1, -2)); tray.setVisibility(View.GONE);
        }

        void header(LinearLayout row) {
            arrow = Ui.icon(host, R.drawable.ic_chevron_down, 17, theme.muted);
            arrow.setImportantForAccessibility(View.IMPORTANT_FOR_ACCESSIBILITY_NO);
            LinearLayout.LayoutParams lp = Ui.lp(dp(17), dp(17)); lp.setMarginStart(dp(8));
            row.addView(arrow, lp);
            card.setFocusable(true);
            card.setOnClickListener(v -> { v.performHapticFeedback(android.view.HapticFeedbackConstants.CLOCK_TICK); toggle(this); });
            card.addView(row); card.addView(tray, Ui.lp(-1, -2));
        }

        void setOpen(boolean open, boolean animate) {
            stop();
            inside.setImportantForAccessibility(open ? View.IMPORTANT_FOR_ACCESSIBILITY_AUTO : View.IMPORTANT_FOR_ACCESSIBILITY_NO_HIDE_DESCENDANTS);
            float end = open ? 1f : 0f;
            if (!animate || !host.motionAllowed() || card.getWidth() == 0) { finish(end); return; }
            inside.measure(View.MeasureSpec.makeMeasureSpec(card.getWidth(), View.MeasureSpec.EXACTLY),
                    View.MeasureSpec.makeMeasureSpec(0, View.MeasureSpec.UNSPECIFIED));
            int height = inside.getMeasuredHeight();
            tray.setVisibility(View.VISIBLE);
            ValueAnimator a = ValueAnimator.ofFloat(reveal, end);
            animation = a; a.setDuration(300); a.setInterpolator(new android.view.animation.PathInterpolator(0.2f, 0f, 0f, 1f));
            a.addUpdateListener(v -> {
                reveal = (float)v.getAnimatedValue();
                ViewGroup.LayoutParams lp = tray.getLayoutParams(); lp.height = Math.round(reveal * height); tray.setLayoutParams(lp);
                inside.setAlpha(reveal); inside.setTranslationY(dp(5) * (1f - reveal)); arrow.setRotation(180 * reveal);
                refresh();
            });
            a.addListener(new android.animation.AnimatorListenerAdapter() {
                @Override public void onAnimationEnd(android.animation.Animator a) { animation = null; finish(end); }
            });
            a.start();
        }

        private void finish(float end) {
            reveal = end;
            ViewGroup.LayoutParams lp = tray.getLayoutParams(); lp.height = -2; tray.setLayoutParams(lp);
            tray.setVisibility(end == 0 ? View.GONE : View.VISIBLE);
            inside.setAlpha(1); inside.setTranslationY(0); arrow.setRotation(180 * end); refresh();
        }
        void stop() { if (animation != null) { animation.removeAllListeners(); animation.cancel(); animation = null; } }
    }

    private LinearLayout groupCard() {
        LinearLayout card = Ui.column(host);
        card.setBackground(Ui.stroked(host, theme.raised, theme.tone(0xD9FFFFFF, theme.edge), 26, .8f));
        card.setClipToOutline(true);
        content.addView(card, Ui.lp(-1, -2));
        return card;
    }

    private void sectionLabel(String label) {
        TextView t = text(label, 12, theme.muted, Ui.MEDIUM); Ui.pad(t, host, 5, 19, 0, 7); content.addView(t);
        if (Build.VERSION.SDK_INT >= 28) t.setAccessibilityHeading(true);
    }
    private LinearLayout row() { return Ui.row(host); }
    private LinearLayout standard(int icon, String label) {
        return standard(icon, label, theme.soft, theme.ink);
    }
    private LinearLayout standard(int icon, String label, int tileColor, int tint) {
        LinearLayout box = row(); Ui.pad(box, host, 13, 10, 13, 10); box.setMinimumHeight(dp(62));
        FrameLayout tile = new FrameLayout(host); tile.setBackground(Ui.rounded(host, tileColor, 13));
        tile.addView(Ui.icon(host, icon, 18, tint == theme.ink ? theme.tileInk : tint), new FrameLayout.LayoutParams(dp(18), dp(18), Gravity.CENTER));
        box.addView(tile, Ui.lp(dp(36), dp(36)));
        TextView title = text(label, 15, tint, Ui.MEDIUM);
        title.setPaddingRelative(dp(10), 0, dp(6), 0); box.addView(title, Ui.lp(0, -2, 1));
        return box;
    }
    private String themeLabel(String choice) {
        switch (choice) {
            case "light": return tr("Light", "Светлая");
            case "dark": return tr("Dark", "Тёмная");
            default: return tr("System", "Как в системе");
        }
    }
    private View option(String title, String key, String current, java.util.function.Consumer<String> select) {
        LinearLayout box = row(); Ui.pad(box, host, 13, 5, 9, 5); box.setMinimumHeight(dp(47));
        boolean active = key.equals(current);
        box.setBackground(ripple(active ? theme.soft : Color.TRANSPARENT, 16)); box.setSelected(active); box.setFocusable(true);
        box.addView(text(title, 14, theme.ink, active ? Ui.MEDIUM : Ui.NORMAL), Ui.lp(0, -2, 1));
        if (active) box.addView(Ui.icon(host, R.drawable.ic_check, 17, theme.ink));
        box.setOnClickListener(v -> { if (!active) select.accept(key); });
        return box;
    }
    private TextView action(String label, boolean main, Runnable onClick) {
        TextView b = text(label, 13, main ? theme.onAction : theme.ink, Ui.MEDIUM);
        b.setGravity(Gravity.CENTER); b.setMinHeight(dp(46)); b.setFocusable(true);
        Ui.pad(b, host, 11, 6, 11, 6); b.setBackground(ripple(main ? theme.action : theme.soft, 23));
        b.setOnClickListener(v -> onClick.run()); return b;
    }
    private TextView text(String text, float size, int color, int weight) {
        TextView t = Ui.text(host, text, size, color, weight);
        if (Build.VERSION.SDK_INT >= 28) t.setTypeface(Typeface.create(Ui.font(host), weight, false));
        return t;
    }
    private TextView sub(String s) { return text(s, 12, theme.muted, Ui.NORMAL); }
    private int dp(float d) { return Ui.dp(host, d); }
    private String tr(String en,String ru) { return presentation.tr(en, ru); }
    private RippleDrawable ripple(int fill, float radius) {
        return new RippleDrawable(ColorStateList.valueOf(theme.tone(0x17171715, 0x24FFFFFF)), Ui.rounded(host, fill, radius), Ui.rounded(host, Color.WHITE, radius));
    }
    private void refresh() { headerGlass.refresh(); refreshDock.run(); }

    private String draft() { return nameInput.getText().toString().trim(); }
    private void saveName() {
        String next = draft();
        if (busy || next.equals(name)) { dismissKeyboard(); return; }
        if (next.isEmpty() || next.codePointCount(0, next.length()) > 48 || next.codePoints().anyMatch(Character::isISOControl)) {
            putMessage(tr("Enter a name between 1 and 48 characters.", "Введите имя длиной от 1 до 48 знаков."), true); return;
        }
        dismissKeyboard();
        request(tr("Couldn’t save your name. Try again.", "Не удалось сохранить имя. Попробуйте ещё раз."),
                net -> snapshot(net, net.saveDisplayName(next), false));
    }
    void uploadPhoto(Uri uri) {
        if (busy) {
            putMessage(tr("Wait for the profile to finish loading, then choose your photo again.", "Дождитесь загрузки профиля и выберите фото снова."), true); return;
        }
        request(tr("Couldn’t upload that photo. Try a different image.", "Не удалось загрузить фото. Попробуйте другой снимок."), net -> {
            Bitmap image = readSquare(uri);
            Net.Resp response = net.uploadProfilePhoto(rgb(image));
            if (!response.ok()) throw new IOException("photo not saved");
            return new Snapshot(response, image, true);
        });
    }
    private void removePhoto() {
        if (!busy) request(tr("Couldn’t remove your photo. Try again.", "Не удалось удалить фото. Попробуйте ещё раз."),
                net -> snapshot(net, net.deleteProfilePhoto(), true));
    }
    private Bitmap readSquare(Uri uri) throws IOException {
        Bitmap source;
        if (Build.VERSION.SDK_INT >= 28) {
            source = ImageDecoder.decodeBitmap(ImageDecoder.createSource(host.getContentResolver(), uri), (decoder, info, src) -> {
                int w = info.getSize().getWidth(), h = info.getSize().getHeight();
                decoder.setAllocator(ImageDecoder.ALLOCATOR_SOFTWARE);
                decoder.setTargetSampleSize(Math.max(1, (int)Math.ceil(Math.max(w, h) / 1024.0)));
            });
        } else {
            BitmapFactory.Options opts = new BitmapFactory.Options(); opts.inJustDecodeBounds = true;
            try (InputStream in = host.getContentResolver().openInputStream(uri)) { BitmapFactory.decodeStream(in, null, opts); }
            int longEdge = Math.max(opts.outWidth, opts.outHeight);
            if (longEdge <= 0) throw new IOException("not an image");
            while (longEdge / Math.max(1, opts.inSampleSize) > 1024) opts.inSampleSize = Math.max(2, opts.inSampleSize * 2);
            opts.inJustDecodeBounds = false;
            try (InputStream in = host.getContentResolver().openInputStream(uri)) { source = BitmapFactory.decodeStream(in, null, opts); }
        }
        if (source == null) throw new IOException("not an image");
        int size = Net.PROFILE_PHOTO_SIZE;
        Bitmap square = Bitmap.createBitmap(size, size, Bitmap.Config.ARGB_8888);
        Canvas canvas = new Canvas(square); canvas.drawColor(0xFFF2F1EC);
        float scale = size / (float)Math.min(source.getWidth(), source.getHeight());
        float w = source.getWidth() * scale, h = source.getHeight() * scale;
        canvas.drawBitmap(source, null, new RectF((size-w)/2, (size-h)/2, (size+w)/2, (size+h)/2), new Paint(Paint.FILTER_BITMAP_FLAG));
        return square;
    }
    private static byte[] rgb(Bitmap image) {
        int size = Net.PROFILE_PHOTO_SIZE;
        int[] pixels = new int[size * size]; byte[] out = new byte[pixels.length * 3];
        image.getPixels(pixels, 0, size, 0, 0, size, size);
        for (int i = 0, j = 0; i < pixels.length; i++) {
            int pixel = pixels[i]; out[j++] = (byte)(pixel >> 16); out[j++] = (byte)(pixel >> 8); out[j++] = (byte)pixel;
        }
        return out;
    }
    private static final class Snapshot {
        final String name;
        final Bitmap photo;
        final boolean updatePhoto;
        Snapshot(Net.Resp resp, Bitmap photo, boolean updatePhoto) {
            name = Json.str(resp.json, "displayName", ""); this.photo = photo; this.updatePhoto = updatePhoto;
        }
    }
    private Snapshot snapshot(Net net, Net.Resp resp, boolean fetchPhoto) throws IOException {
        if (!resp.ok() || !(resp.json.get("displayName") instanceof String)) throw new IOException("profile not available");
        Bitmap image = null;
        if (fetchPhoto && Json.bool(resp.json, "hasPhoto", false)) {
            byte[] png = net.downloadProfilePhoto();
            BitmapFactory.Options bounds = new BitmapFactory.Options(); bounds.inJustDecodeBounds = true;
            BitmapFactory.decodeByteArray(png, 0, png.length, bounds);
            if (bounds.outHeight != Net.PROFILE_PHOTO_SIZE || bounds.outWidth != Net.PROFILE_PHOTO_SIZE) throw new IOException("wrong photo dimensions");
            image = BitmapFactory.decodeByteArray(png, 0, png.length);
            if (image == null) throw new IOException("invalid profile photo");
        }
        return new Snapshot(resp, image, fetchPhoto);
    }
    private interface Request { Snapshot run(Net net) throws Exception; }
    private void request(String error, Request r) {
        busy = true; putMessage("", false); updateButtons();
        Engine.Session s = prefs.session();
        String previousDraft = draft();
        io.execute(() -> {
            Snapshot result;
            try { result = r.run(new Net(s.baseUrl, s.token)); }
            catch (Exception e) { result = null; }
            final Snapshot response = result;
            host.runOnUiThread(() -> {
                if (disposed || host.isFinishing() || !s.token.equals(prefs.session().token)) return;
                busy = false;
                if (response == null) putMessage(error, true);
                else {
                    boolean untouched = draft().equals(previousDraft) && (previousDraft.equals(name) || previousDraft.equals(response.name));
                    profileLoaded = true; name = response.name;
                    prefs.setParticipantName(name);
                    if (response.updatePhoto) avatar = response.photo;
                    if (untouched) nameInput.setText(name);
                    updateProfileViews();
                }
                updateButtons();
            });
        });
    }
    private void putMessage(String msg, boolean error) {
        if (message.equals(msg) && messageError == error) return;
        message = msg; messageError = error;
        profileNote.setText(msg); profileNote.setTextColor(error ? theme.danger : theme.muted);
        profileNote.setVisibility(msg.isEmpty() ? View.GONE : View.VISIBLE);
        refresh();
    }
    private void updateButtons() {
        boolean save = !busy && !draft().equals(name) && !draft().isEmpty();
        saveName.setEnabled(save); saveName.setAlpha(save ? 1 : 0.46f);
        removePhoto.setVisibility(avatar == null ? View.GONE : View.VISIBLE);
        removePhoto.setEnabled(!busy);
    }
    private void updateProfileViews() {
        String label = name.isEmpty() ? tr("Your profile", "Ваш профиль") : name;
        profileName.setText(label);
        String two = "";
        for (String word : label.split(" +")) {
            if (word.isEmpty()) continue;
            two += new String(Character.toChars(word.codePointAt(0)));
            if (two.codePointCount(0, two.length()) >= 2) break;
        }
        initials.setText(two.toUpperCase(Locale.ROOT));
        photo.setImageBitmap(avatar); photo.setVisibility(avatar == null ? View.GONE : View.VISIBLE);
        profileNote.setVisibility(message.isEmpty() ? View.GONE : View.VISIBLE);
        updateButtons(); refresh();
    }
}
