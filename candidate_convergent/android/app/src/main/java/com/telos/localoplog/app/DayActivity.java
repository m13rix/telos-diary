package com.telos.localoplog.app;

import android.app.AlertDialog;
import android.app.Dialog;
import android.content.ClipData;
import android.content.ContentResolver;
import android.content.Intent;
import android.database.Cursor;
import android.graphics.Bitmap;
import android.graphics.BitmapFactory;
import android.graphics.Color;
import android.graphics.Typeface;
import android.graphics.drawable.ColorDrawable;
import android.net.ConnectivityManager;
import android.net.Network;
import android.net.Uri;
import android.os.Build;
import android.os.Bundle;
import android.os.Handler;
import android.os.Looper;
import android.provider.OpenableColumns;
import android.provider.Settings;
import android.text.Editable;
import android.text.InputType;
import android.text.TextWatcher;
import android.view.Gravity;
import android.view.MotionEvent;
import android.view.View;
import android.view.ViewGroup;
import android.view.WindowManager;
import android.webkit.MimeTypeMap;
import android.widget.EditText;
import android.widget.FrameLayout;
import android.widget.ImageView;
import android.widget.LinearLayout;
import android.widget.ScrollView;
import android.widget.TextView;
import android.widget.Toast;

import com.telos.localoplog.core.Board;
import com.telos.localoplog.core.Dates;
import com.telos.localoplog.core.Engine;
import com.telos.localoplog.core.Json;
import com.telos.localoplog.core.Net;
import com.telos.localoplog.core.Statement;

import androidx.core.content.FileProvider;

import java.io.ByteArrayOutputStream;
import java.io.File;
import java.io.IOException;
import java.io.InputStream;
import java.util.ArrayList;
import java.util.Calendar;
import java.util.LinkedHashSet;
import java.util.List;
import java.util.Locale;
import java.util.Map;
import java.util.Set;
import java.util.UUID;
import java.util.concurrent.ExecutorService;
import java.util.concurrent.Executors;

/**
 * The day. Reading is the native fold (server board + this phone's statements), so offline edits
 * appear immediately and the same sentences are sent when the connection returns. The layout mirrors
 * the phone website: bottom navigation, compact date, week strip, lesson rows and inline homework.
 */
public final class DayActivity extends ThemedActivity implements ReauthController.Ui {
    static final String EXTRA_GRADES = "openGrades", EXTRA_SETTINGS = "openSettings";
    private static final int DIARY = 0, GRADES = 1, SETTINGS = 2, REQ_PROFILE_PHOTO = 43;
    private static final int REQ_TIMETABLE = 41;
    private static final int REQ_FILES = 42;
    private static final long MAX_FILE_BYTES = 10L * 1024 * 1024;
    private static final int MAX_FILES = 10;
    private static final long PREVIEW_MAX_BYTES = 2L * 1024 * 1024;

    private final ExecutorService io = Executors.newSingleThreadExecutor();
    private final ExecutorService diskDays = Executors.newSingleThreadExecutor();
    private final ExecutorService nearbyDays = Executors.newSingleThreadExecutor();
    private final java.util.Map<String, DayPane> dayPanes = new java.util.LinkedHashMap<>();
    private final java.util.Map<String, Board> dayBoards = new java.util.LinkedHashMap<>();
    private final Set<String> readingDays = new LinkedHashSet<>();
    private HorizontalPagerFrame dayPager;
    private DayPane activeDay, peekDay;
    private android.animation.ValueAnimator daySlide;
    private boolean dayDragging;
    private float dayOffset;
    private int dayTop, dayDirection, tabPeek = -1;
    private String chromeDate = "", statusDate = "";
    private volatile String warmingWeek = "";
    private final Handler main = new Handler(Looper.getMainLooper());

    // Diary and Grades share this warm canvas.
    private DiaryPreferences presentation;
    private TextView diaryTitle;
    private Dialog editorDialog;
    private Dialog informationDialog;
    private final List<Dialog> openSheets = new ArrayList<>();
    private LinearLayout editorBody;
    private android.widget.PopupWindow selectionMenu;
    private String expandedCell;
    private boolean deferredLessonRender;
    private String selectedCell;
    private FrameLayout diaryRoot, pages, diaryPage;
    private DiaryGlass headerGlass;
    private DiaryTabDock dock;
    private GradesPage gradesPage;
    private SettingsPage settingsPage;
    private Bundle savedGrades, savedSettings;
    private java.util.Map<String, Object> providerStatus;
    private boolean started;
    private int tab = DIARY;
    private float tabPosition;
    private final float[] pageOffsets = {0, 1, 1};
    private android.animation.ValueAnimator tabSlide;
    private Prefs prefs;
    private Engine engine;
    private String date;
    private String serverToday = "";
    private boolean retryScheduled;
    private final Runnable retry = () -> {
        retryScheduled = false;
        sync();
    };
    private Board board;
    private Engine.Status status = new Engine.Status();
    private ConnectivityManager.NetworkCallback network;
    private ProviderRefresh providerRefresh;
    final AppUpdates appUpdates = new AppUpdates(this);
    private boolean providerUpdatePending;
    private SavedCredentials savedCredentials;
    private ReauthController reauth;
    private ReconnectNotice reauthCard;
    private boolean reauthPromptShown;

    private TextView dateTitle;
    private TextView statusText;
    private WeekRibbon weekStrip;
    private ScrollView scroller;

    private String editorCell;
    private String editorDraft = "";
    private boolean focusEditor;
    private boolean inputTouched;

    // File edits live only in this open editor until their uploads all succeed. Nothing here is
    // written to localStorage or to the journal before the server has the bytes.
    private final List<PendingFile> pendingFiles = new ArrayList<>();
    private final Set<String> removedAttachmentIds = new LinkedHashSet<>();
    private EditText editorInput;
    private final List<View> editorControls = new ArrayList<>();
    private TextView attachmentStatusView;
    private LinearLayout attachmentList;
    private int editorSelectionStart = -1;
    private int editorSelectionEnd = -1;
    private String attachmentStatus = "";
    private boolean attachmentPickerOpen;
    private boolean attachmentSaving;
    private int attachmentGeneration;

    @Override
    protected void onCreate(Bundle state) {
        super.onCreate(state);
        prefs = new Prefs(this);
        presentation = new DiaryPreferences(this);
        savedCredentials = new SavedCredentials(this);
        reauth = new ReauthController(this, prefs, savedCredentials, io, main, this);
        if (!prefs.signedIn()) {
            goJoin(false);
            return;
        }
        engine = prefs.engine(this);
        providerRefresh = new ProviderRefresh(io, updatedAt -> {
            if (isFinishing() || isDestroyed()) return;
            if (gradesPage != null) gradesPage.providerUpdated(updatedAt);
            providerUpdatePending = true;
            applyProviderUpdate();
        });
        date = prefs.lastDate();
        if (!Dates.valid(date)) date = Dates.today();
        if (Dates.weekday(date) == 0) date = Dates.shift(date, 1);
        if (state != null) {
            String d = state.getString("date", "");
            if (Dates.valid(d)) date = d;
            if (Dates.weekday(date) == 0) date = Dates.shift(date, 1);
            expandedCell = state.getString("expandedCell", null);
            editorCell = state.getString("editorCell", null);
            editorDraft = state.getString("editorDraft", "");
            editorSelectionStart = state.getInt("selStart", -1);
            editorSelectionEnd = state.getInt("selEnd", -1);
            restorePendingFiles(state);
        }
        providerRefresh.observeStatus(current -> {
            if (current != null) providerStatus = current;
            if (settingsPage != null) settingsPage.providerStatus(current);
            if (reauth != null) reauth.status(current);
        });
        if (state != null) {
            tab = Math.max(DIARY, Math.min(SETTINGS, state.getInt("tab", state.getBoolean("gradesTab") ? GRADES : DIARY)));
            savedGrades = state.getBundle("gradesPage"); savedSettings = state.getBundle("settingsPage");
        }
        if (getIntent().getBooleanExtra(EXTRA_GRADES, false)) tab = GRADES;
        if (getIntent().getBooleanExtra(EXTRA_SETTINGS, false)) tab = SETTINGS;
        getIntent().removeExtra(EXTRA_GRADES); getIntent().removeExtra(EXTRA_SETTINGS);
        tabPosition = tab;
        build();
        loadCachedDay();
        render();
        sync();
    }

    @Override
    protected void onSaveInstanceState(Bundle out) {
        super.onSaveInstanceState(out);
        out.putString("date", date);
        out.putInt("tab", tab);
        out.putBundle("gradesPage", gradesPage == null ? savedGrades : gradesPage.save());
        out.putBundle("settingsPage", settingsPage == null ? savedSettings : settingsPage.save());
        out.putString("editorCell", editorCell);
        out.putString("expandedCell", expandedCell);
        out.putString("editorDraft", editorDraft);
        out.putInt("selStart", editorSelectionStart);
        out.putInt("selEnd", editorSelectionEnd);
        ArrayList<String> uris = new ArrayList<>(), names = new ArrayList<>(), types = new ArrayList<>();
        ArrayList<String> keys = new ArrayList<>(), ids = new ArrayList<>(), sizes = new ArrayList<>();
        for (PendingFile f : pendingFiles) {
            uris.add(f.uri.toString());
            names.add(f.name == null ? "" : f.name);
            types.add(f.contentType == null ? "" : f.contentType);
            keys.add(f.uploadKey);
            ids.add(f.uploaded == null ? "" : f.uploaded.id);
            sizes.add(String.valueOf(f.size));
        }
        out.putStringArrayList("fileUris", uris);
        out.putStringArrayList("fileNames", names);
        out.putStringArrayList("fileTypes", types);
        out.putStringArrayList("fileKeys", keys);
        out.putStringArrayList("fileIds", ids);
        out.putStringArrayList("fileSizes", sizes);
        out.putStringArrayList("removedFiles", new ArrayList<>(removedAttachmentIds));
    }

    private void restorePendingFiles(Bundle state) {
        ArrayList<String> uris = state.getStringArrayList("fileUris");
        ArrayList<String> names = state.getStringArrayList("fileNames");
        ArrayList<String> types = state.getStringArrayList("fileTypes");
        ArrayList<String> keys = state.getStringArrayList("fileKeys");
        ArrayList<String> ids = state.getStringArrayList("fileIds");
        ArrayList<String> sizes = state.getStringArrayList("fileSizes");
        if (uris == null || names == null || types == null || keys == null || ids == null || sizes == null) return;
        for (int i = 0; i < uris.size(); i++) {
            try {
                PendingFile f = new PendingFile();
                f.uri = Uri.parse(uris.get(i));
                f.name = names.get(i);
                f.contentType = types.get(i);
                f.uploadKey = keys.get(i);
                f.size = Long.parseLong(sizes.get(i));
                if (i < ids.size() && !ids.get(i).isEmpty()) {
                    Board.Attachment a = new Board.Attachment();
                    a.id = ids.get(i);
                    a.name = f.name;
                    a.size = f.size;
                    a.contentType = f.contentType;
                    if (Board.Attachment.validId(a.id)) f.uploaded = a;
                }
                pendingFiles.add(f);
            } catch (RuntimeException ignored) {
            }
        }
        ArrayList<String> removed = state.getStringArrayList("removedFiles");
        if (removed != null) removedAttachmentIds.addAll(removed);
    }

    // ---------------------------------------------------------------- chrome

    private String tr(String en, String ru) { return presentation.tr(en, ru); }

    private TextView text(String label, float size, int color, int weight) {
        TextView t = Ui.text(this, label, size, color, weight);
        if (Build.VERSION.SDK_INT >= 28) t.setTypeface(Typeface.create(Ui.font(this), weight, false));
        return t;
    }

    private void haptic(View v, boolean strong) {
        v.performHapticFeedback(strong ? android.view.HapticFeedbackConstants.LONG_PRESS
                : android.view.HapticFeedbackConstants.CLOCK_TICK);
    }

    String updatesText(String en, String ru) { return tr(en, ru); }
    boolean updatesVisible() { return started && hasWindowFocus() && !isFinishing() && !isDestroyed(); }
    void appUpdatesChanged() { if (settingsPage != null) settingsPage.updateAppRelease(); }

    boolean motionAllowed() {
        return Settings.Global.getFloat(getContentResolver(), Settings.Global.ANIMATOR_DURATION_SCALE, 1f) > 0f;
    }

    private void build() {
        theme.window(getWindow(), theme.canvas, theme.canvas);
        boolean initial = diaryRoot == null;
        if (initial) {
            diaryRoot = new FrameLayout(this);
            diaryRoot.setBackgroundColor(theme.canvas);
            pages = new HorizontalPagerFrame(this, new HorizontalPagerFrame.Drag() {
                @Override public boolean allowed(float x, float y) {
                    return tab != DIARY && tabSlide == null && (tab != SETTINGS || !settingsPage.editingProfile());
                }
                @Override public boolean prefersVertical() { return tab == SETTINGS; }
                @Override public void move(float dx) { dragTab(dx); }
                @Override public void release(float dx, float speed, boolean commit) { releaseTab(speed, commit); }
            }) {
                @Override public boolean onInterceptTouchEvent(MotionEvent event) {
                    return tabSlide != null || super.onInterceptTouchEvent(event);
                }
            };
            diaryRoot.addView(pages, new FrameLayout.LayoutParams(-1, -1));
            pages.addOnLayoutChangeListener((v,l,t,r,b,ol,ot,or,ob) -> {
                if (r-l != or-ol) applyTabPositions();
            });
        } else {
            stopDayMotion();
            pages.removeView(diaryPage);
            for (DayPane pane : dayPanes.values()) pane.dispose();
            dayPanes.clear();
            activeDay = peekDay = null;
            diaryRoot.removeView(dock);
            if (gradesPage != null) {
                savedGrades = gradesPage.save();
                pages.removeView(gradesPage.view());
                gradesPage.dispose(); gradesPage = null;
            }
            if (settingsPage != null) {
                savedSettings = settingsPage.save(); pages.removeView(settingsPage.view());
                settingsPage.dispose(); settingsPage = null;
            }
        }
        FrameLayout root = new FrameLayout(this);
        diaryPage = root;
        root.setBackgroundColor(theme.canvas);
        LinearLayout page = Ui.column(this);
        root.addView(page, new FrameLayout.LayoutParams(-1, -2, Gravity.TOP));

        LinearLayout header = Ui.row(this);
        Ui.pad(header, this, 16, 10, 16, 8);
        diaryTitle = text(tr("Diary", "Дневник"), 30, theme.ink, Ui.NORMAL);
        diaryTitle.setLetterSpacing(-0.045f);
        diaryTitle.setSingleLine(true);
        if (Build.VERSION.SDK_INT >= 26) diaryTitle.setAutoSizeTextTypeUniformWithConfiguration(22, 30, 1, android.util.TypedValue.COMPLEX_UNIT_SP);
        header.addView(diaryTitle, Ui.lp(0, -2, 1));
        LinearLayout month = Ui.row(this);
        month.setGravity(Gravity.CENTER);
        Ui.pad(month, this, 14, 0, 14, 0);
        month.setBackground(glassPill(30));
        month.addView(Ui.icon(this, R.drawable.ic_calendar_days, 17, theme.ink));
        dateTitle = text("", 13, theme.ink, Ui.MEDIUM);
        Ui.pad(dateTitle, this, 7, 0, 0, 0);
        month.addView(dateTitle);
        month.setFocusable(true);
        month.setOnClickListener(v -> { haptic(v, false); showCalendar(); });
        header.addView(month, Ui.lp(-2, Ui.dp(this, 48)));
        View edit = Ui.iconButton(this, R.drawable.ic_pencil, tr("Edit schedule", "Изменить расписание"), theme.onAction, 48,
                v -> { haptic(v, false); openTimetable(); });
        edit.setBackground(inkRipple(theme.action, 28));
        LinearLayout.LayoutParams editLp = Ui.lp(Ui.dp(this, 48), Ui.dp(this, 48));
        editLp.leftMargin = Ui.dp(this, 10);
        header.addView(edit, editLp);
        page.addView(header);

        weekStrip = new WeekRibbon();
        chromeDate = "";
        page.addView(weekStrip);
        statusText = text("", 11, theme.faint, Ui.NORMAL);
        Ui.pad(statusText, this, 18, 0, 18, 8);
        statusText.setVisibility(View.GONE);
        statusText.setOnClickListener(v -> showStatements());
        page.addView(statusText);

        dayTop = Ui.dp(this, 150);
        dayPager = new HorizontalPagerFrame(this, new HorizontalPagerFrame.Drag() {
            @Override public boolean allowed(float x, float y) {
                return tab == DIARY && editorCell == null && !inputTouched && selectedCell == null && daySlide == null && tabSlide == null;
            }
            @Override public void move(float dx) { dragDay(dx); }
            @Override public void release(float dx, float speed, boolean commit) { releaseDay(speed, commit); }
        }) {
            @Override public boolean onInterceptTouchEvent(MotionEvent event) {
                return daySlide != null || super.onInterceptTouchEvent(event);
            }
        };
        activeDay = dayPane(date);
        activeDay.expanded = expandedCell;
        scroller = activeDay.scroll;
        activeDay.scroll.setVisibility(View.VISIBLE);
        activeDay.scroll.setImportantForAccessibility(View.IMPORTANT_FOR_ACCESSIBILITY_AUTO);
        root.addView(dayPager, 0, new FrameLayout.LayoutParams(-1, -1));
        headerGlass = new DiaryGlass(this, dayPager, true, 0.32f);
        root.addView(headerGlass, 1, new FrameLayout.LayoutParams(-1, dayTop, Gravity.TOP));
        page.addOnLayoutChangeListener((v, l, t, r, b, oldL, oldT, oldR, oldB) -> {
            int height = b - t;
            if (height == dayTop) return;
            dayTop = height;
            for (DayPane pane : dayPanes.values()) pane.pad();
            ViewGroup.LayoutParams lp = headerGlass.getLayoutParams(); lp.height = height;
            headerGlass.setLayoutParams(lp); headerGlass.refresh();
        });

        pages.addView(root, 0, new FrameLayout.LayoutParams(-1, -1));
        dock = new DiaryTabDock(this, pages, presentation, () -> useTab(DIARY), () -> useTab(GRADES), () -> useTab(SETTINGS));
        FrameLayout.LayoutParams navLp = new FrameLayout.LayoutParams(-1, Ui.dp(this, 64), Gravity.BOTTOM);
        navLp.setMargins(Ui.dp(this, 16), 0, Ui.dp(this, 16), Ui.dp(this, 16));
        diaryRoot.addView(dock, navLp);

        // Sample only the pages behind the notice, never the notice or dock itself.
        reauthCard = new ReconnectNotice(this, pages, presentation);
        FrameLayout.LayoutParams reauthLp = new FrameLayout.LayoutParams(-1, -2, Gravity.BOTTOM);
        reauthLp.setMargins(Ui.dp(this, 16), 0, Ui.dp(this, 16), Ui.dp(this, 88));
        diaryRoot.addView(reauthCard, reauthLp);

        ensurePage(tab);
        settleTabs();
        if (initial) setContentView(diaryRoot);
        if (started && tab == SETTINGS) settingsPage.onVisible();
    }

    private void ensurePage(int index) {
        if (index == GRADES && gradesPage == null) {
            gradesPage = new GradesPage(this, prefs, presentation, savedGrades, dock::refresh);
            savedGrades = null;
            pages.addView(gradesPage.view(), new FrameLayout.LayoutParams(-1, -1));
        } else if (index == SETTINGS && settingsPage == null) {
            settingsPage = new SettingsPage(this, prefs, presentation, savedSettings, dock::refresh);
            savedSettings = null;
            settingsPage.providerStatus(providerStatus);
            pages.addView(settingsPage.view(), new FrameLayout.LayoutParams(-1, -1));
        }
    }

    private View page(int index) {
        if (index == DIARY) return diaryPage;
        if (index == GRADES) return gradesPage == null ? null : gradesPage.view();
        return settingsPage == null ? null : settingsPage.view();
    }

    private void useTab(int target) {
        if (target != tab) { showTab(target); return; }
        if (tabSlide != null) return;
        if (tab == GRADES) gradesPage.scrollToTop();
        else if (tab == SETTINGS) { settingsPage.scrollToTop(); settingsPage.onVisible(); }
        else if (!date.equals(teachingToday())) setDate(teachingToday());
        else scroller.smoothScrollTo(0, 0);
    }

    private void showTab(int target) { showTab(target, 0); }

    private void showTab(int target, float releaseSpeed) {
        if (target == tab || editorCell != null || pages == null) return;
        if (dayDragging || daySlide != null) cancelDayMotion();
        tabPeek = -1;
        int previous = tab;
        if (previous == SETTINGS) settingsPage.dismissKeyboard();
        boolean fresh = page(target) == null;
        ensurePage(target);
        tab = target;
        if (gradesPage != null) gradesPage.setActive(started && tab == GRADES);
        if (started && tab == SETTINGS) settingsPage.onVisible();
        stopTabSlide();
        dock.select(tab);
        if (!motionAllowed() || pages.getWidth() == 0) { settleTabs(); return; }
        float direction = target > previous ? 1f : -1f;
        View incoming = page(target);
        if (fresh || incoming.getVisibility() != View.VISIBLE) pageOffsets[target] = direction;
        incoming.setVisibility(View.VISIBLE);
        incoming.bringToFront();
        setTabAccessibility();
        float fromDock = tabPosition;
        float[] fromPage = pageOffsets.clone(), toPage = new float[3];
        for (int i = 0; i < 3; i++) toPage[i] = i == target ? 0f : Math.abs(fromPage[i]) > .99f ? fromPage[i] : -direction;
        // On reversal, the other page retreats to the edge it was arriving from.
        if (Math.abs(fromPage[target]) < 1f) {
            for (int i = 0; i < 3; i++) if (i != target && Math.abs(fromPage[i]) < 1f && Math.abs(fromPage[i]) > .001f)
                toPage[i] = Math.signum(fromPage[i]);
        }
        applyTabPositions();
        android.animation.ValueAnimator motion = android.animation.ValueAnimator.ofFloat(0f, 1f);
        float flow = pages.getLayoutDirection() == View.LAYOUT_DIRECTION_RTL ? -1f : 1f;
        float remaining = -fromPage[target] * pages.getWidth() * flow;
        long length = HorizontalPagerFrame.settleDuration(remaining, releaseSpeed, pages.getWidth());
        motion.setDuration(length);
        motion.setInterpolator(HorizontalPagerFrame.settleCurve(remaining, releaseSpeed, length));
        motion.addUpdateListener(a -> {
            float f = (float)a.getAnimatedValue();
            tabPosition = fromDock + (target - fromDock) * f;
            for (int i = 0; i < 3; i++) pageOffsets[i] = fromPage[i] + (toPage[i] - fromPage[i]) * f;
            applyTabPositions();
        });
        motion.addListener(new android.animation.AnimatorListenerAdapter() {
            @Override public void onAnimationEnd(android.animation.Animator a) { tabSlide = null; settleTabs(); }
        });
        tabSlide = motion; motion.start();
    }

    private void dragTab(float dx) {
        int width = pages.getWidth();
        if (width <= 0) return;
        float flow = pages.getLayoutDirection() == View.LAYOUT_DIRECTION_RTL ? -1f : 1f;
        float logical = dx * flow / width;
        int direction = logical < 0 ? 1 : -1;
        int target = tab + direction;
        if (target < DIARY || target > SETTINGS) target = -1;
        if (tabPeek != target) {
            if (tabPeek >= 0) { page(tabPeek).setVisibility(View.INVISIBLE); pageOffsets[tabPeek] = tabPeek < tab ? -1f : 1f; }
            tabPeek = target;
            if (target >= 0) {
                ensurePage(target);
                setTabAccessibility();
                page(target).setVisibility(View.VISIBLE);
                // Read-only previews can begin loading without changing the selected destination.
                if (target == GRADES) gradesPage.preparePreview();
                if (target == SETTINGS) settingsPage.onVisible();
            }
        }
        float shift = Math.max(-1f, Math.min(1f, logical));
        if (target < 0) shift = shift * .20f / (1 + Math.abs(shift));
        pageOffsets[tab] = shift;
        if (target >= 0) pageOffsets[target] = direction + shift;
        tabPosition = target < 0 ? tab : tab - shift;
        dock.preview(target); applyTabPositions();
    }

    private void releaseTab(float velocity, boolean commit) {
        int neighbor = tabPeek;
        if (commit && neighbor >= 0) { showTab(neighbor, velocity); return; }
        if (!motionAllowed() || pages.getWidth() == 0) { settleTabs(); return; }
        float from = pageOffsets[tab], fromDock = tabPosition;
        float flow = pages.getLayoutDirection() == View.LAYOUT_DIRECTION_RTL ? -1f : 1f;
        float remaining = -from * pages.getWidth() * flow;
        long length = HorizontalPagerFrame.settleDuration(remaining, velocity, pages.getWidth());
        android.animation.ValueAnimator motion = android.animation.ValueAnimator.ofFloat(1f, 0f);
        motion.setDuration(length); motion.setInterpolator(HorizontalPagerFrame.settleCurve(remaining, velocity, length));
        motion.addUpdateListener(a -> {
            float f = (float)a.getAnimatedValue();
            pageOffsets[tab] = from * f;
            if (neighbor >= 0) pageOffsets[neighbor] = neighbor - tab + pageOffsets[tab];
            tabPosition = tab + (fromDock - tab) * f;
            applyTabPositions();
        });
        motion.addListener(new android.animation.AnimatorListenerAdapter() {
            @Override public void onAnimationEnd(android.animation.Animator a) { tabSlide = null; settleTabs(); }
        });
        tabSlide = motion; motion.start();
    }

    private void applyTabPositions() {
        int width = pages.getWidth();
        float flow = pages.getLayoutDirection() == View.LAYOUT_DIRECTION_RTL ? -1f : 1f;
        for (int i = 0; i < 3; i++) {
            View view = page(i);
            if (view != null) view.setTranslationX(pageOffsets[i] * width * flow);
        }
        dock.position(tabPosition); dock.refresh();
    }

    private void stopTabSlide() {
        if (tabSlide == null) return;
        tabSlide.removeAllListeners(); tabSlide.cancel(); tabSlide = null;
    }

    private void setTabAccessibility() {
        for (int i = 0; i < 3; i++) {
            View view = page(i);
            if (view != null) view.setImportantForAccessibility(i == tab ? View.IMPORTANT_FOR_ACCESSIBILITY_AUTO
                    : View.IMPORTANT_FOR_ACCESSIBILITY_NO_HIDE_DESCENDANTS);
        }
    }

    private void settleTabs() {
        stopTabSlide();
        tabPeek = -1;
        for (int i = 0; i < 3; i++) {
            View view = page(i);
            if (view != null) view.setVisibility(i == tab ? View.VISIBLE : View.INVISIBLE);
            pageOffsets[i] = i == tab ? 0f : i < tab ? -1f : 1f;
        }
        setTabAccessibility(); dock.select(tab);
        tabPosition = tab; applyTabPositions();
    }

    @Override protected void onNewIntent(Intent intent) {
        super.onNewIntent(intent);
        if (intent.getBooleanExtra(EXTRA_GRADES, false)) showTab(GRADES);
    }

    @Override public void onBackPressed() {
        if (tab != DIARY) showTab(DIARY); else super.onBackPressed();
    }

    private android.graphics.drawable.Drawable inkRipple(int color, float radius) {
        return new android.graphics.drawable.RippleDrawable(android.content.res.ColorStateList.valueOf(theme.tone(0x18171715, 0x24FFFFFF)),
                Ui.rounded(this,color,radius),Ui.rounded(this,Color.WHITE,radius));
    }

    private android.graphics.drawable.Drawable glassPill(float radius) {
        android.graphics.drawable.GradientDrawable fill = new android.graphics.drawable.GradientDrawable(
                android.graphics.drawable.GradientDrawable.Orientation.TL_BR, new int[]{theme.tone(0xE6FFFFFF, 0xD9393A3E), theme.tone(0x99FFFFFF, 0xB0242528)});
        fill.setCornerRadius(Ui.dp(this, radius));
        fill.setStroke(Math.max(1, Ui.dp(this, 0.75f)), theme.tone(0xCFFFFFFF, 0x90656870));
        return new android.graphics.drawable.RippleDrawable(android.content.res.ColorStateList.valueOf(theme.tone(0x16171715, 0x24FFFFFF)),
                fill, Ui.rounded(this, theme.raised, radius));
    }

    private void refreshGlass() {
        if (headerGlass != null) headerGlass.refresh();
        if (dock != null) dock.refresh();
    }

    private String teachingToday() {
        String today = serverToday.isEmpty() ? Dates.today() : serverToday;
        return Dates.weekday(today) == 0 ? Dates.shift(today, 1) : today;
    }

    // ---------------------------------------------------------------- state

    private final class DayPane {
        final String key;
        final DiaryScrollView scroll = new DiaryScrollView(DayActivity.this);
        final LinearLayout lessons = Ui.column(DayActivity.this);
        final java.util.Map<String, LessonViews> rows = new java.util.LinkedHashMap<>();
        View hint;
        String expanded, state = "";
        DayPane(String key) {
            this.key = key;
            scroll.setOnStretch(DayActivity.this::refreshGlass);
            scroll.setFillViewport(true); scroll.setClipToPadding(false); scroll.setVerticalScrollBarEnabled(false);
            scroll.addView(lessons); pad();
            scroll.setVisibility(View.INVISIBLE);
            scroll.setImportantForAccessibility(View.IMPORTANT_FOR_ACCESSIBILITY_NO_HIDE_DESCENDANTS);
        }
        void pad() { scroll.setPadding(Ui.dp(DayActivity.this, 16), dayTop, Ui.dp(DayActivity.this, 16), Ui.dp(DayActivity.this, 108)); }
        void dispose() {
            for (LessonViews row : rows.values()) if (row.animation != null) {
                row.animation.removeAllListeners(); row.animation.cancel();
            }
        }
    }

    private DayPane dayPane(String key) {
        DayPane pane = dayPanes.get(key);
        if (pane != null) return pane;
        pane = new DayPane(key);
        dayPanes.put(key, pane);
        dayPager.addView(pane.scroll, new FrameLayout.LayoutParams(-1, -1));
        renderDay(pane, dayBoards.get(key));
        return pane;
    }

    private String adjacentDay(String from, int direction) {
        String next = Dates.shift(from, direction);
        return Dates.weekday(next) == 0 ? Dates.shift(next, direction) : next;
    }

    private void setDate(String next) {
        if (!Dates.valid(next) || editorCell != null) return;
        if (Dates.weekday(next) == 0) next = Dates.shift(next, next.compareTo(date) < 0 ? -1 : 1);
        if (next.equals(date)) return;
        cancelDayMotion();
        activateDay(dayPane(next));
    }

    private void activateDay(DayPane next) {
        if (activeDay != null && activeDay != next) {
            activeDay.scroll.setVisibility(View.INVISIBLE);
            activeDay.scroll.setTranslationX(0);
            activeDay.scroll.setImportantForAccessibility(View.IMPORTANT_FOR_ACCESSIBILITY_NO_HIDE_DESCENDANTS);
        }
        activeDay = next; date = next.key; prefs.setLastDate(date);
        board = dayBoards.get(date);
        expandedCell = next.expanded;
        editorDraft = "";
        scroller = next.scroll;
        scroller.setTranslationX(0); scroller.setVisibility(View.VISIBLE);
        scroller.setImportantForAccessibility(View.IMPORTANT_FOR_ACCESSIBILITY_AUTO);
        render();
        loadCachedDay();
        sync();
        trimDayPanes();
    }

    private void trimDayPanes() {
        while (dayPanes.size() > 5) {
            String victim = null;
            for (String key : dayPanes.keySet()) if (!key.equals(date) && !key.equals(adjacentDay(date, -1))
                    && !key.equals(adjacentDay(date, 1))) { victim = key; break; }
            if (victim == null) return;
            DayPane old = dayPanes.remove(victim); old.dispose(); dayPager.removeView(old.scroll);
        }
    }

    private void dragDay(float dx) {
        if (activeDay == null || dayPager.getWidth() == 0) return;
        int width = dayPager.getWidth();
        float flow = dayPager.getLayoutDirection() == View.LAYOUT_DIRECTION_RTL ? -1f : 1f;
        int direction = dx * flow < 0 ? 1 : -1;
        if (!dayDragging || direction != dayDirection) {
            if (peekDay != null) peekDay.scroll.setVisibility(View.INVISIBLE);
            dayDragging = true; dayDirection = direction;
            String next = adjacentDay(date, direction);
            peekDay = dayPane(next);
            peekDay.scroll.setVisibility(View.VISIBLE);
            readSavedDay(next);
        }
        positionDay(Math.max(-width, Math.min(width, dx)));
    }

    private void positionDay(float offset) {
        dayOffset = offset;
        activeDay.scroll.setTranslationX(offset);
        if (peekDay != null) {
            float flow = dayPager.getLayoutDirection() == View.LAYOUT_DIRECTION_RTL ? -1f : 1f;
            peekDay.scroll.setTranslationX(offset + dayDirection * flow * dayPager.getWidth());
            weekStrip.follow(date, peekDay.key, Math.min(1f, Math.abs(offset) / Math.max(1, dayPager.getWidth())));
        }
        refreshGlass();
    }

    private void releaseDay(float velocity, boolean commit) {
        if (!dayDragging || peekDay == null) return;
        dayDragging = false;
        float flow = dayPager.getLayoutDirection() == View.LAYOUT_DIRECTION_RTL ? -1f : 1f;
        float end = commit ? -dayDirection * flow * dayPager.getWidth() : 0f;
        if (!motionAllowed() || Math.abs(end - dayOffset) < 1f) { finishDayDrag(commit); return; }
        float remaining = end - dayOffset;
        long length = HorizontalPagerFrame.settleDuration(remaining, velocity, dayPager.getWidth());
        android.animation.ValueAnimator motion = android.animation.ValueAnimator.ofFloat(dayOffset, end);
        daySlide = motion;
        motion.setDuration(length); motion.setInterpolator(HorizontalPagerFrame.settleCurve(remaining, velocity, length));
        motion.addUpdateListener(a -> positionDay((float)a.getAnimatedValue()));
        motion.addListener(new android.animation.AnimatorListenerAdapter() {
            @Override public void onAnimationEnd(android.animation.Animator a) { daySlide = null; finishDayDrag(commit); }
        });
        motion.start();
    }

    private void finishDayDrag(boolean commit) {
        DayPane preview = peekDay; peekDay = null; dayOffset = 0;
        if (commit && preview != null) activateDay(preview);
        else {
            if (preview != null) preview.scroll.setVisibility(View.INVISIBLE);
            if (activeDay != null) activeDay.scroll.setTranslationX(0);
            if (weekStrip != null) weekStrip.select(date, false);
            if (deferredLessonRender) render(); else refreshGlass();
            trimDayPanes();
        }
    }

    private void stopDayMotion() {
        if (daySlide != null) { daySlide.removeAllListeners(); daySlide.cancel(); daySlide = null; }
        dayDragging = false;
    }

    private void cancelDayMotion() {
        stopDayMotion();
        finishDayDrag(false);
    }

    private void openTimetable() {
        Intent i = new Intent(this, TimetableActivity.class);
        i.putExtra("date", date);
        startActivityForResult(i, 41);
    }

    @Override
    protected void onActivityResult(int request, int result, Intent data) {
        super.onActivityResult(request, result, data);
        if (request == REQ_TIMETABLE && result == RESULT_OK) {
            String savedDate = data == null ? null : data.getStringExtra("date");
            if (Dates.valid(savedDate) && !savedDate.equals(date)) { setDate(savedDate); return; }
            sync();
        } else if (request == REQ_PROFILE_PHOTO) {
            if (result == RESULT_OK && data != null && data.getData() != null && settingsPage != null) settingsPage.uploadPhoto(data.getData());
        } else if (request == REQ_FILES) {
            attachmentPickerOpen = false;
            if (result == RESULT_OK && data != null) addPickedFiles(data);
            renderEditorKeepingSelection();
        }
    }

    @Override
    protected void onStart() {
        super.onStart();
        if (pages == null) return;
        started = true;
        appUpdates.check(false);
        if (gradesPage != null) gradesPage.setActive(tab == GRADES);
        if (tab == SETTINGS) settingsPage.onVisible();
        if (reauth != null) reauth.resume();
        showReauthPromptIfNeeded();
        registerNetwork();
        sync();
        if (providerRefresh != null) {
            Engine.Session s = prefs.session();
            providerRefresh.start(s.baseUrl, s.token);
        }
    }

    @Override
    protected void onStop() {
        super.onStop();
        started = false;
        if (gradesPage != null) gradesPage.setActive(false);
        if (tabSlide != null || tabPeek != -1) settleTabs();
        if (dayDragging || daySlide != null) cancelDayMotion();
        main.removeCallbacks(retry);
        retryScheduled = false;
        // Do not clear attachmentPickerOpen here: opening the system picker stops this activity,
        // and the panel must still be held when the result arrives. Do not clear attachmentSaving
        // either: the io worker may still be uploading, and a second save would race its lists.
        attachmentGeneration++;
        if (reauth != null) reauth.stop();
        if (providerRefresh != null) providerRefresh.stop();
        if (network != null) {
            try {
                ((ConnectivityManager) getSystemService(CONNECTIVITY_SERVICE)).unregisterNetworkCallback(network);
            } catch (RuntimeException ignored) {
            }
            network = null;
        }
    }

    private void registerNetwork() {
        if (network != null) return;
        try {
            ConnectivityManager cm = (ConnectivityManager) getSystemService(CONNECTIVITY_SERVICE);
            if (cm == null) return;
            network = new ConnectivityManager.NetworkCallback() {
                @Override public void onAvailable(Network n) { sync(); }
            };
            cm.registerDefaultNetworkCallback(network);
        } catch (RuntimeException ignored) {
        }
    }

    private void loadCachedDay() {
        readSavedDay(date);
        readSavedDay(adjacentDay(date, -1));
        readSavedDay(adjacentDay(date, 1));
    }

    private void readSavedDay(String key) {
        if (dayBoards.containsKey(key) || !readingDays.add(key)) return;
        diskDays.execute(() -> {
            Board cached = engine.preview(key);
            main.post(() -> {
                readingDays.remove(key);
                if (isFinishing() || isDestroyed() || dayBoards.containsKey(key) || !hasSavedDay(cached)) return;
                rememberDay(key, cached);
                if (key.equals(date) && !hasSavedDay(board)) { board = cached; render(); }
                else {
                    DayPane pane = dayPanes.get(key);
                    if (pane != null) renderDay(pane, cached);
                }
            });
        });
    }

    private static boolean hasSavedDay(Board b) { return b != null && (b.fetchedAt > 0 || !b.lessons.isEmpty()); }

    private void rememberDay(String key, Board data) {
        if (!hasSavedDay(data)) return;
        dayBoards.remove(key); dayBoards.put(key, data);
        while (dayBoards.size() > 24) dayBoards.remove(dayBoards.keySet().iterator().next());
    }

    private void warmNearbyDays(String key) {
        String week = Dates.mondayOf(key);
        if (week.equals(warmingWeek)) return;
        warmingWeek = week;
        LinkedHashSet<String> days = new LinkedHashSet<>();
        days.add(adjacentDay(key, 1)); days.add(adjacentDay(key, -1));
        for (int i = 0; i < 6; i++) days.add(Dates.shift(week, i));
        days.remove(key);
        nearbyDays.execute(() -> {
            for (String next : days) {
                if (!week.equals(warmingWeek) || Thread.currentThread().isInterrupted()) return;
                if (!engine.prefetchDay(next)) {
                    main.post(() -> { if (week.equals(warmingWeek)) warmingWeek = ""; });
                    return;
                }
                main.post(() -> { if (!isFinishing() && !isDestroyed()) readSavedDay(next); });
            }
        });
    }

    @Override protected void onDestroy() {
        if (reauth != null) reauth.stop();
        stopTabSlide();
        if (gradesPage != null) gradesPage.dispose();
        if (settingsPage != null) settingsPage.dispose();
        stopDayMotion();
        for (DayPane pane : dayPanes.values()) pane.dispose();
        dayPanes.clear();
        diskDays.shutdownNow(); nearbyDays.shutdownNow();
        if (selectionMenu != null) { selectionMenu.setOnDismissListener(null); selectionMenu.dismiss(); }
        for (Dialog sheet : new ArrayList<>(openSheets)) sheet.dismiss();
        main.removeCallbacksAndMessages(null);
        io.shutdown();
        super.onDestroy();
    }

    private void sync() {
        if (engine == null || isFinishing() || isDestroyed()) return;
        final String d = date;
        io.execute(() -> {
            Engine.Status st = engine.drain();
            Board b = engine.boardFor(d, st);
            main.post(() -> {
                if (isFinishing() || isDestroyed()) return;
                rememberDay(d, b);
                if (!d.equals(date)) {
                    DayPane pane = dayPanes.get(d);
                    if (pane != null && pane != peekDay && hasSavedDay(b)) renderDay(pane, b);
                    return;
                }
                status = st; statusDate = d;
                board = hasSavedDay(b) ? b : dayBoards.get(d);
                if (b.fromServer && started) warmNearbyDays(d);
                if (b.today != null && !b.today.isEmpty()) serverToday = b.today;
                if (b.className != null && !b.className.isEmpty()) prefs.setClassName(b.className);
                if (st.auth && tab == DIARY) askToRejoin();
                render();
                scheduleRetry(st);
            });
        });
    }

    private void scheduleRetry(Engine.Status st) {
        main.removeCallbacks(retry);
        retryScheduled = false;
        if (st.auth) return;
        if (!(st.offline || st.waiting > 0 || st.pending > 0)) return;
        retryScheduled = true;
        main.postDelayed(retry, st.retryDelayMillis());
    }

    private void askToRejoin() {
        if (isFinishing() || isDestroyed()) return;
        new AlertDialog.Builder(this)
                .setTitle("Сессия завершена")
                .setMessage("Неотправленные изменения сохранены на телефоне. Войдите снова, чтобы отправить их; ничего не потеряно.")
                .setPositiveButton("Войти снова", (d, w) -> {
                    prefs.clear();
                    goJoin(false);
                })
                .setNegativeButton("Остаться офлайн", null)
                .show();
    }

    private void goJoin(boolean signout) {
        Intent i = new Intent(this, JoinActivity.class);
        i.putExtra("signout", signout);
        i.addFlags(Intent.FLAG_ACTIVITY_CLEAR_TOP | Intent.FLAG_ACTIVITY_NEW_TASK);
        startActivity(i);
        finish();
    }

    // ---------------------------------------------------------------- render

    private void render() {
        if (dayDragging || daySlide != null) { deferredLessonRender = true; return; }
        if (!date.equals(chromeDate)) {
            chromeDate = date;
            dateTitle.setText(new java.text.SimpleDateFormat("LLL yyyy", presentation.locale()).format(Dates.cal(date).getTime()));
            ((View) dateTitle.getParent()).setContentDescription(tr("Choose date, ", "Выбрать дату, ") + fullDate(date));
            renderWeek();
        }
        renderStatus();
        renderLessons();
        refreshGlass();
        // A provider import that landed while a draft editor was open is applied once it closes.
        applyProviderUpdate();
    }

    /** Reload the cached board only after an editing session ends; never clear the draft or caret. */
    private void applyProviderUpdate() {
        if (!providerUpdatePending || editorCell != null || inputTouched
                || attachmentPickerOpen || attachmentSaving) return;
        providerUpdatePending = false;
        sync();
    }

    private String fullDate(String day) {
        return new java.text.SimpleDateFormat("EEEE, d MMMM", presentation.locale()).format(Dates.cal(day).getTime());
    }

    private void renderWeek() { weekStrip.select(date, motionAllowed()); }

    /** The dark capsule moves with the diary pager; the six day buttons stay in place. */
    private final class WeekRibbon extends LinearLayout {
        final android.graphics.drawable.Drawable idle = glassPill(32);
        final android.graphics.drawable.Drawable marker = Ui.rounded(DayActivity.this, theme.tone(0xF2171715, theme.action), 32);
        String monday = "";
        float phase, opacity = 1f;
        android.animation.ValueAnimator glide;

        WeekRibbon() {
            super(DayActivity.this);
            setOrientation(HORIZONTAL); setGravity(Gravity.CENTER_VERTICAL);
            Ui.pad(this, DayActivity.this, 13, 0, 13, 12);
        }

        private int index(String day) { return Dates.weekday(day) - 1; }

        void follow(String current, String next, float fraction) {
            stop();
            int start = index(current);
            if (Dates.mondayOf(next).equals(monday)) update(start + (index(next) - start) * fraction, 1f);
            else update(start + (next.compareTo(current) > 0 ? 1f : -1f) * .24f * fraction, 1f - fraction);
        }

        void select(String day, boolean animate) {
            stop();
            String week = Dates.mondayOf(day);
            boolean newWeek = !week.equals(monday);
            boolean first = monday.isEmpty();
            float end = index(day);
            if (newWeek) {
                monday = week; removeAllViews();
                for (int i = 0; i < 6; i++) addDay(Dates.shift(monday, i));
                phase = end; opacity = first || !animate ? 1f : 0f;
            }
            for (int i = 0; i < getChildCount(); i++) getChildAt(i).setSelected(i == (int)end);
            if (!animate || Math.abs(end - phase) < .001f && opacity == 1f) { update(end, 1f); return; }
            float start = phase, alpha = opacity;
            android.animation.ValueAnimator a = android.animation.ValueAnimator.ofFloat(0f, 1f);
            glide = a;
            a.setDuration(newWeek ? 180 : 260);
            a.setInterpolator(new android.view.animation.PathInterpolator(.22f, 0f, .20f, 1f));
            a.addUpdateListener(v -> {
                float f = (float)v.getAnimatedValue();
                update(start + (end - start) * f, alpha + (1f - alpha) * f);
            });
            a.start();
        }

        private void addDay(String day) {
            LinearLayout cell = Ui.column(DayActivity.this);
            cell.setGravity(Gravity.CENTER); cell.setMinimumHeight(Ui.dp(DayActivity.this, 72));
            Ui.pad(cell, DayActivity.this, 0, 11, 0, 11);
            cell.setBackground(inkRipple(Color.TRANSPARENT, 32)); cell.setFocusable(true);
            cell.setContentDescription(fullDate(day));
            String weekday = new java.text.SimpleDateFormat("EEE", presentation.locale()).format(Dates.cal(day).getTime());
            TextView dow = text(weekday, 11, theme.faint, Ui.NORMAL);
            TextView number = text(String.valueOf(Dates.dayOfMonth(day)), 23, theme.ink, Ui.MEDIUM);
            Ui.tabular(number); Ui.pad(number, DayActivity.this, 0, 5, 0, 0);
            dow.setGravity(Gravity.CENTER); number.setGravity(Gravity.CENTER);
            cell.addView(dow); cell.addView(number);
            cell.setOnClickListener(v -> { haptic(v, false); setDate(day); });
            LinearLayout.LayoutParams lp = Ui.lp(0, -2, 1);
            lp.leftMargin = lp.rightMargin = Ui.dp(DayActivity.this, 3);
            addView(cell, lp);
        }

        private void update(float position, float alpha) {
            phase = position; opacity = alpha;
            for (int i = 0; i < getChildCount(); i++) {
                LinearLayout cell = (LinearLayout)getChildAt(i);
                float f = Math.max(0, Math.min(1, (0.68f - Math.abs(i - phase)) / .36f)) * opacity;
                ((TextView)cell.getChildAt(0)).setTextColor(blend(theme.faint, theme.tone(0xFFC0C0B7, 0xFF4A4C51), f));
                ((TextView)cell.getChildAt(1)).setTextColor(blend(theme.ink, theme.onAction, f));
            }
            invalidate();
        }

        @Override protected void dispatchDraw(android.graphics.Canvas canvas) {
            int count = getChildCount();
            // In dark mode the frosted header is the surface behind unselected dates.
            if (!theme.dark) for (int i = 0; i < count; i++) {
                View child = getChildAt(i);
                idle.setBounds(child.getLeft(), child.getTop(), child.getRight(), child.getBottom()); idle.draw(canvas);
            }
            if (count > 1 && opacity > 0f) {
                int segment = Math.max(0, Math.min(count - 2, (int)phase));
                View a = getChildAt(segment), b = getChildAt(segment + 1);
                float t = phase - segment;
                int left = Math.round(a.getLeft() + (b.getLeft() - a.getLeft()) * t);
                int right = Math.round(a.getRight() + (b.getRight() - a.getRight()) * t);
                marker.setAlpha(Math.round(242 * opacity));
                marker.setBounds(left, a.getTop(), right, a.getBottom()); marker.draw(canvas);
            }
            super.dispatchDraw(canvas);
        }

        private int blend(int a, int b, float f) {
            return Color.rgb(Math.round(Color.red(a) + (Color.red(b) - Color.red(a)) * f),
                    Math.round(Color.green(a) + (Color.green(b) - Color.green(a)) * f),
                    Math.round(Color.blue(a) + (Color.blue(b) - Color.blue(a)) * f));
        }

        private void stop() { if (glide != null) { glide.cancel(); glide = null; } }
        @Override protected void onDetachedFromWindow() { stop(); super.onDetachedFromWindow(); }
    }

    private void renderStatus() {
        String message = "";
        if (status.auth) message = tr("Session ended · your edits are saved", "Сессия завершена · изменения сохранены");
        else if (status.pending > 0) message = tr("Waiting to sync: ", "Ждут отправки: ") + status.pending;
        else if (status.offline && date.equals(statusDate)) message = board == null
                ? tr("Offline · this day isn’t saved yet", "Нет связи · этот день ещё не сохранён")
                : tr("Offline · showing saved diary", "Нет связи · показано сохранённое");
        if (!android.text.TextUtils.equals(statusText.getText(), message)) statusText.setText(message);
        statusText.setTextColor(status.auth ? theme.danger : theme.faint);
        statusText.setVisibility(message.isEmpty() ? View.GONE : View.VISIBLE);
    }

    private void renderLessons() {
        if (activeDay == null || selectionMenu != null && selectionMenu.isShowing()) return;
        if (editorCell != null && editorDialog != null && editorDialog.isShowing()) return;
        if (dayDragging || daySlide != null || lessonAnimationRunning(activeDay)) { deferredLessonRender = true; return; }
        deferredLessonRender = false;
        renderDay(activeDay, board);
        if (editorCell != null) {
            Board.Row editing = rowFor(editorCell);
            if (editing != null) showEditorSheet(editing);
        }
        refreshGlass();
    }

    private void renderDay(DayPane pane, Board data) {
        LinearLayout lessons = pane.lessons;
        String kind = data == null ? pane == activeDay && pane.key.equals(statusDate) && status.offline
                ? "offline" : "loading" : data.lessons.isEmpty() ? "empty" : "lessons";
        if (!kind.equals("lessons") && kind.equals(pane.state)) return;
        if (!kind.equals(pane.state)) {
            pane.dispose(); pane.rows.clear(); lessons.removeAllViews(); pane.hint = null; pane.state = kind;
        }
        if ("offline".equals(kind)) {
            TextView note = text(tr("Open this day when you’re back online to save it to this phone.",
                    "Откройте этот день с интернетом, чтобы сохранить его на телефоне."), 14, theme.faint, Ui.NORMAL);
            note.setGravity(Gravity.CENTER); Ui.pad(note, this, 22, 38, 22, 38);
            note.setBackground(Ui.rounded(this, theme.tone(0xAAFFFFFF, 0xE7212225), 28)); lessons.addView(note);
            return;
        }
        if (data == null) {
            for (int i = 0; i < 4; i++) {
                LinearLayout loading = Ui.row(this);
                loading.setGravity(Gravity.TOP);
                TextView time = text("—", 17, theme.faint, Ui.NORMAL);
                Ui.pad(time, this, 0, 16, 0, 0);
                loading.addView(time, Ui.lp(Ui.dp(this, 54), -2));
                LinearLayout card = Ui.column(this);
                card.setBackground(Ui.rounded(this, theme.tone(0xBFFFFFFF, 0xEA27282B), 26));
                Ui.pad(card, this, 16, 20, 16, 20);
                card.addView(text(i == 0 ? tr("Loading diary…", "Загружаем дневник…") : "", 13, theme.faint, Ui.NORMAL));
                card.addView(Ui.space(this, 44));
                loading.addView(card, Ui.lp(0, -2, 1));
                lessons.addView(loading); lessons.addView(Ui.space(this, 12));
            }
            return;
        }
        if (data.lessons.isEmpty()) {
            LinearLayout empty = Ui.column(this);
            empty.setGravity(Gravity.CENTER);
            Ui.pad(empty, this, 26, 40, 26, 36);
            empty.setBackground(Ui.rounded(this, theme.tone(0xAAFFFFFF, 0xE7212225), 28));
            empty.addView(Ui.icon(this, R.drawable.ic_calendar_check, 32, theme.ink));
            TextView title = text(tr("A little room to breathe", "Можно выдохнуть"), 22, theme.ink, Ui.MEDIUM);
            Ui.pad(title, this, 0, 18, 0, 10); title.setGravity(Gravity.CENTER); empty.addView(title);
            TextView note = text(tr("No lessons on this day. Choose another day above.",
                    "В этот день нет уроков. Выберите другой день выше."), 13, theme.faint, Ui.NORMAL);
            note.setGravity(Gravity.CENTER); empty.addView(note); lessons.addView(empty);
            return;
        }
        if (pane.expanded != null && data.row(pane.expanded) == null) {
            pane.expanded = null; if (pane == activeDay) expandedCell = null;
        }
        java.util.Iterator<java.util.Map.Entry<String, LessonViews>> iter = pane.rows.entrySet().iterator();
        while (iter.hasNext()) {
            java.util.Map.Entry<String, LessonViews> entry = iter.next();
            if (data.row(entry.getKey()) == null) { lessons.removeView(entry.getValue().outer); iter.remove(); }
        }
        for (int i = 0; i < data.lessons.size(); i++) {
            Board.Row row = data.lessons.get(i);
            String key = lessonKey(row);
            LessonViews existing = pane.rows.get(row.cellId);
            if (existing == null || !key.equals(existing.key)) {
                if (existing != null) lessons.removeView(existing.outer);
                lessonRow(pane, row, key);
                existing = pane.rows.get(row.cellId);
            }
            if (lessons.indexOfChild(existing.outer) != i) {
                if (existing.outer.getParent() != null) lessons.removeView(existing.outer);
                lessons.addView(existing.outer, i);
            }
        }
        if (pane.hint == null) {
            TextView hint = text(tr("Tap a lesson to view or edit homework", "Нажмите на урок, чтобы посмотреть или изменить задание"), 10, theme.faint, Ui.NORMAL);
            hint.setGravity(Gravity.CENTER); Ui.pad(hint, this, 0, 6, 0, 12);
            pane.hint = hint; lessons.addView(hint);
        }
    }

    private String lessonKey(Board.Row r) {
        // Include the row's actions and local effects, not only the text shown in its collapsed card.
        List<Object> local = new ArrayList<>();
        for (Board.EntryRow e : r.cell.entries) local.add(com.telos.localoplog.core.Json.list(e.effect.name(), e.local, e.localId, e.sentFallback, e.mine));
        for (Board.AbsenceRow e : r.cell.absent) local.add(com.telos.localoplog.core.Json.list(e.effect.name(), e.local));
        for (Board.RemovedRow e : r.cell.removed) local.add(e.effect.name());
        return com.telos.localoplog.core.Json.write(com.telos.localoplog.core.Json.list(r.lessonId, r.slot, r.startTime, r.subject, r.group,
                r.status, r.withdrawn, r.movedTo, r.cell.conflictCount, sourceName(r), presentation.icon(r.subject),
                presentation.done(r.cellId, fingerprint(r)), Engine.cellToMap(r.cell), r.cell.review, local));
    }

    private String fingerprint(Board.Row row) { return DiaryContent.fingerprint(row); }

    private String sourceName(Board.Row row) {
        String name = prefs.session().name;
        return DiaryContent.source(row, tr("Teacher", "Учитель"), tr("Not added", "Нет записи"),
                name == null || name.isEmpty() ? tr("You", "Вы") : name);
    }

    private void lessonRow(DayPane pane, Board.Row row, String key) {
        boolean canceled = !row.acceptsEdits();
        boolean expanded = row.cellId.equals(pane.expanded);
        boolean done = presentation.done(row.cellId, fingerprint(row));
        LinearLayout outer = Ui.row(this);
        outer.setGravity(Gravity.TOP);
        LinearLayout.LayoutParams outerLp = Ui.lp(-1, -2);
        outerLp.bottomMargin = Ui.dp(this, 12);
        outer.setLayoutParams(outerLp);

        LinearLayout when = Ui.column(this);
        Ui.pad(when, this, 0, 15, 4, 0);
        TextView time = text(row.startTime == null || row.startTime.isEmpty() ? String.valueOf(row.slot) : row.startTime,
                16, canceled ? theme.faint : theme.ink, Ui.MEDIUM);
        time.setLetterSpacing(-0.045f);
        Ui.tabular(time);
        when.addView(time);
        TextView slot = text(tr("LESSON ", "УРОК ") + row.slot, 8, theme.faint, Ui.NORMAL);
        Ui.pad(slot, this, 0, 5, 0, 0);
        when.addView(slot);
        if (done) {
            ImageView check = Ui.icon(this, R.drawable.ic_check, 16, theme.ink);
            LinearLayout.LayoutParams cp = Ui.lp(Ui.dp(this, 16), Ui.dp(this, 16));
            cp.topMargin = Ui.dp(this, 10); when.addView(check, cp);
        }
        outer.addView(when, Ui.lp(Ui.dp(this, 54), -2));

        LinearLayout card = Ui.column(this);
        card.setBackground(inkRipple(lessonCardColor(done), 26));
        Ui.pad(card, this, 13, 13, 13, 0);
        card.setFocusable(true);
        card.setContentDescription(row.subject + ", " + fullDate(pane.key) + ", " + sourceName(row)
                + tr(". Tap to expand. Hold for actions.", ". Нажмите, чтобы раскрыть. Удерживайте для действий."));
        outer.addView(card, Ui.lp(0, -2, 1));
        LinearLayout top = Ui.row(this);
        top.setGravity(Gravity.TOP);
        String summary = canceled ? tr("Lesson cancelled", "Урок отменён") : displayHomework(row);
        boolean hasHomework = !canceled && !summary.isEmpty();
        String reviewState = reviewState(row);
        int iconBg = theme.soft, iconInk = theme.tileInk;
        String reviewLabel = "";
        if (hasHomework) switch (reviewState) {
            case "conflict":
                iconBg = theme.tone(0xFFF3EBDE, 0xFF3B342A);
                iconInk = theme.tone(0xFF785628, 0xFFC5AA82);
                reviewLabel = tr("Homework needs review", "Задание нужно уточнить");
                break;
            case "confirmed":
                iconBg = theme.tone(0xFFE8EEE9, 0xFF303A33);
                iconInk = theme.tone(0xFF365940, 0xFF9FB5A5);
                reviewLabel = tr("Homework confirmed", "Задание подтверждено");
                break;
            case "added":
                iconBg = theme.tone(0xFFE8EDF1, 0xFF303945);
                iconInk = theme.tone(0xFF496580, 0xFF9CB0C5);
                reviewLabel = tr("Homework added", "Задание добавлено");
                break;
        }
        boolean hasReview = !reviewLabel.isEmpty();
        FrameLayout glyph = new FrameLayout(this);
        glyph.setBackground(inkRipple(iconBg, 24));
        View subjectIcon = DiaryIcons.view(this, presentation.icon(row.subject), 23, iconInk);
        glyph.addView(subjectIcon, new FrameLayout.LayoutParams(Ui.dp(this, 23), Ui.dp(this, 23), Gravity.CENTER));
        glyph.setContentDescription(hasReview ? row.subject + ", " + reviewLabel : tr("Choose icon for ", "Выбрать значок: ") + row.subject);
        glyph.setFocusable(true);
        glyph.setOnClickListener(v -> {
            haptic(v, false);
            if (hasReview) showHomeworkReview(row); else showIconPicker(row);
        });
        if (hasReview) {
            glyph.setOnLongClickListener(v -> { haptic(v, true); showIconPicker(row); return true; });
            glyph.setAccessibilityDelegate(new View.AccessibilityDelegate() {
                @Override public void onInitializeAccessibilityNodeInfo(View host, android.view.accessibility.AccessibilityNodeInfo info) {
                    super.onInitializeAccessibilityNodeInfo(host, info);
                    info.addAction(new android.view.accessibility.AccessibilityNodeInfo.AccessibilityAction(
                            android.view.accessibility.AccessibilityNodeInfo.ACTION_LONG_CLICK, tr("Choose subject icon", "Выбрать значок предмета")));
                }
            });
        }
        int iconColumn = Ui.dp(this, 42), copyGap = Ui.dp(this, 10);
        top.addView(glyph, Ui.lp(iconColumn, Ui.dp(this, 44)));
        LinearLayout copy = Ui.column(this);
        copy.setPaddingRelative(copyGap, Ui.dp(this, 2), 0, 0);
        TextView subject = text(row.subject, 15, canceled ? theme.faint : theme.ink, Ui.MEDIUM);
        subject.setLetterSpacing(-0.025f);
        subject.setMaxLines(expanded ? 5 : 2);
        subject.setEllipsize(android.text.TextUtils.TruncateAt.END);
        Ui.strike(subject, canceled);
        copy.addView(subject);
        if (summary.isEmpty()) summary = homeworkState(row);
        TextView homework = text(summary, 12.5f,
                hasHomework && !done ? theme.tone(theme.faint, theme.muted) : theme.faint, Ui.NORMAL);
        Ui.pad(homework, this, 0, 4, 0, 0);
        homework.setMaxLines(expanded ? Integer.MAX_VALUE : 2);
        homework.setEllipsize(expanded ? null : android.text.TextUtils.TruncateAt.END);
        // Long-press always selects the lesson, rather than opening Android text selection.
        Ui.strike(homework, done);
        if (done) card.setContentDescription(card.getContentDescription() + tr(" Completed.", " Выполнено."));
        copy.addView(homework);
        top.addView(copy, Ui.lp(0, -2, 1));
        LinearLayout main = Ui.column(this);
        Ui.pad(main, this, 0, 0, 0, 10);
        main.addView(top);
        LinearLayout footer = Ui.row(this);
        footer.setBaselineAligned(false);
        footer.setPaddingRelative(iconColumn + copyGap, Ui.dp(this, 4), 0, 0);
        FrameLayout trailing = new FrameLayout(this);
        int fileCount = 0;
        for (Board.EntryRow e : row.cell.entries) fileCount += e.attachments.size();
        TextView by = text((fileCount > 0 && !expanded ? fileCount + " ↗  " : "") + sourceName(row), 10.5f, theme.faint, Ui.NORMAL);
        by.setGravity(Gravity.END | Gravity.CENTER_VERTICAL);
        by.setMaxLines(1); by.setEllipsize(android.text.TextUtils.TruncateAt.END);
        trailing.addView(by, new FrameLayout.LayoutParams(-1, -2, Gravity.CENTER_VERTICAL));
        TextView edit = null;
        if (!canceled) {
            edit = text(tr("Edit", "Изменить"), 11.5f, theme.ink, Ui.MEDIUM);
            edit.setGravity(Gravity.END | Gravity.CENTER_VERTICAL);
            edit.setMinHeight(Ui.dp(this, 44));
            edit.setMinWidth(Ui.dp(this, 44));
            edit.setPaddingRelative(Ui.dp(this, 7), 0, 0, 0);
            android.graphics.drawable.Drawable pencil = getDrawable(R.drawable.ic_pencil).mutate();
            int size = Ui.dp(this, 13);
            pencil.setBounds(0, 0, size, size);
            pencil.setTint(theme.ink);
            edit.setCompoundDrawablesRelative(pencil, null, null, null);
            edit.setCompoundDrawablePadding(Ui.dp(this, 5));
            edit.setBackground(inkRipple(Color.TRANSPARENT, 12));
            edit.setFocusable(true);
            edit.setContentDescription(tr("Edit homework", "Изменить задание"));
            edit.setAccessibilityDelegate(new View.AccessibilityDelegate() {
                @Override public void onInitializeAccessibilityNodeInfo(View host, android.view.accessibility.AccessibilityNodeInfo info) {
                    super.onInitializeAccessibilityNodeInfo(host, info);
                    info.setClassName(android.widget.Button.class.getName());
                }
            });
            edit.setOnClickListener(v -> { haptic(v, false); openEditor(row); });
            trailing.addView(edit, new FrameLayout.LayoutParams(-2, -2, Gravity.END | Gravity.CENTER_VERTICAL));
            edit.setVisibility(expanded ? View.VISIBLE : View.GONE);
            by.setVisibility(expanded ? View.GONE : View.VISIBLE);
        }
        footer.addView(trailing, Ui.lp(0, -2, 1));
        main.addView(footer);
        card.addView(main, Ui.lp(-1, -2));
        LinearLayout extras = Ui.column(this);
        if (row.group != null && !row.group.isEmpty()) {
            TextView group = text(tr("Group ", "Группа ") + row.group, 11, theme.faint, Ui.NORMAL);
            Ui.pad(group, this, 0, 10, 0, 0); extras.addView(group);
        }
        boolean disputed = attention(row) && reviewState.isEmpty();
        if (disputed || row.cell.held.stream().anyMatch(h -> h.mine && h.appealable)) {
            String label = disputed ? tr("Sources differ · view details  ↗", "Сведения расходятся · подробности  ↗")
                    : tr("Homework details  ↗", "Сведения о задании  ↗");
            TextView warning = text(label, 11, disputed ? theme.tone(Ui.WARN, 0xFFE8C68B) : theme.faint, Ui.NORMAL);
            Ui.pad(warning, this, 0, 10, 0, 4);
            warning.setMinHeight(Ui.dp(this, 44));
            warning.setGravity(Gravity.CENTER_VERTICAL);
            warning.setFocusable(true);
            warning.setOnClickListener(v -> showDetails(row));
            extras.addView(warning);
        }
        if (extras.getChildCount() > 0) Ui.pad(extras, this, 0, 0, 0, 12);
        extras.setVisibility(expanded ? View.VISIBLE : View.GONE);
        main.addView(extras);
        LessonViews views = new LessonViews(row, outer, card, subject, homework, extras, by, edit, fileCount, key);
        views.expanded = expanded;
        pane.rows.put(row.cellId, views);
        if (expanded) addExpandedFiles(views);
        card.setOnClickListener(v -> {
            haptic(v, false);
            boolean open = !views.expanded;
            pane.expanded = expandedCell = open ? row.cellId : null;
            for (LessonViews other : pane.rows.values()) if (other != views && other.expanded) expandLesson(other, false);
            expandLesson(views, open);
        });
        card.setOnLongClickListener(v -> { showLessonActions(row, card); return true; });
    }

    private static final class LessonViews {
        final Board.Row row;
        final LinearLayout outer, card, extras;
        final String key;
        final TextView subject, homework, source, edit;
        final int fileCount;
        boolean expanded, filesAdded;
        android.animation.ValueAnimator animation;
        LessonViews(Board.Row row, LinearLayout outer, LinearLayout card, TextView subject, TextView homework,
                LinearLayout extras, TextView source, TextView edit, int fileCount, String key) {
            this.row=row; this.outer=outer; this.key=key; this.card=card; this.subject=subject; this.homework=homework;
            this.extras=extras; this.source=source; this.edit=edit; this.fileCount=fileCount;
        }
    }

    private boolean lessonAnimationRunning(DayPane pane) {
        for (LessonViews v : pane.rows.values()) if (v.animation != null && v.animation.isRunning()) return true;
        return false;
    }

    private void addExpandedFiles(LessonViews v) {
        if (v.filesAdded) return;
        v.filesAdded=true;
        LinearLayout files=Ui.column(this);
        for (Board.EntryRow entry : v.row.cell.entries) renderAttachmentLinks(files, entry);
        if (files.getChildCount()>0) {
            Ui.pad(files,this,0,10,0,0);
            v.extras.addView(files,0);
            Ui.pad(v.extras,this,0,0,0,12);
        }
    }

    private void expandLesson(LessonViews v, boolean expand) {
        if (v.animation != null) { v.animation.removeAllListeners(); v.animation.cancel(); }
        v.expanded=expand;
        if (expand) addExpandedFiles(v);
        v.source.setText((!expand && v.fileCount>0 ? v.fileCount + " ↗  " : "") + sourceName(v.row));
        if (v.edit != null) {
            v.edit.setVisibility(expand ? View.VISIBLE : View.GONE);
            v.source.setVisibility(expand ? View.GONE : View.VISIBLE);
        }
        v.subject.setMaxLines(expand ? 5 : 2);
        int startText=v.homework.getHeight();
        int startExtra=v.extras.getVisibility()==View.GONE ? 0 : v.extras.getHeight();
        int width=Math.max(1,v.homework.getWidth());
        v.homework.setMaxLines(expand ? Integer.MAX_VALUE : 2);
        v.homework.setEllipsize(expand ? null : android.text.TextUtils.TruncateAt.END);
        v.homework.measure(View.MeasureSpec.makeMeasureSpec(width, View.MeasureSpec.EXACTLY),
                View.MeasureSpec.makeMeasureSpec(0,View.MeasureSpec.UNSPECIFIED));
        int endText=v.homework.getMeasuredHeight();
        v.extras.measure(View.MeasureSpec.makeMeasureSpec(Math.max(1,v.card.getWidth()-v.card.getPaddingLeft()-v.card.getPaddingRight()), View.MeasureSpec.EXACTLY),
                View.MeasureSpec.makeMeasureSpec(0,View.MeasureSpec.UNSPECIFIED));
        int endExtra=expand ? v.extras.getMeasuredHeight() : 0;
        v.homework.setMaxLines(Integer.MAX_VALUE);
        v.homework.setEllipsize(null);
        v.extras.setVisibility(View.VISIBLE);
        v.homework.getLayoutParams().height=startText;
        v.extras.getLayoutParams().height=startExtra;
        android.animation.ValueAnimator animation=android.animation.ValueAnimator.ofFloat(0,1);
        v.animation=animation;
        animation.setDuration(motionAllowed() ? 320 : 0);
        animation.setInterpolator(new android.view.animation.PathInterpolator(0.2f,0f,0f,1f));
        animation.addUpdateListener(a -> {
            float f=(float)a.getAnimatedValue();
            ViewGroup.LayoutParams textLp=v.homework.getLayoutParams();
            textLp.height=Math.round(startText+(endText-startText)*f); v.homework.setLayoutParams(textLp);
            ViewGroup.LayoutParams extraLp=v.extras.getLayoutParams();
            extraLp.height=Math.round(startExtra+(endExtra-startExtra)*f); v.extras.setLayoutParams(extraLp);
            float reveal=expand ? f : 1-f;
            v.extras.setAlpha(reveal); v.extras.setTranslationY(Ui.dp(this,6)*(1-reveal));
            if (Build.VERSION.SDK_INT>=31) {
                float blur=Ui.dp(this,6)*(1-reveal);
                v.extras.setRenderEffect(blur>0.2f ? android.graphics.RenderEffect.createBlurEffect(blur,blur,android.graphics.Shader.TileMode.CLAMP) : null);
            }
            refreshGlass();
        });
        animation.addListener(new android.animation.AnimatorListenerAdapter() {
            @Override public void onAnimationEnd(android.animation.Animator a) {
                v.animation=null;
                v.homework.setMaxLines(expand ? Integer.MAX_VALUE : 2);
                v.homework.setEllipsize(expand ? null : android.text.TextUtils.TruncateAt.END);
                v.homework.getLayoutParams().height=ViewGroup.LayoutParams.WRAP_CONTENT;
                v.extras.getLayoutParams().height=ViewGroup.LayoutParams.WRAP_CONTENT;
                v.extras.setVisibility(expand ? View.VISIBLE : View.GONE);
                v.extras.setAlpha(1); v.extras.setTranslationY(0);
                if (Build.VERSION.SDK_INT>=31) v.extras.setRenderEffect(null);
                v.card.requestLayout(); refreshGlass();
                if (deferredLessonRender && activeDay != null && !lessonAnimationRunning(activeDay)) {
                    deferredLessonRender=false; main.post(() -> renderLessons());
                }
            }
        });
        animation.start();
    }

    private TextView pillButton(String label, boolean primary, View.OnClickListener action) {
        TextView t = text(label, 13, primary ? theme.onAction : theme.ink, Ui.MEDIUM);
        t.setGravity(Gravity.CENTER);
        t.setMinHeight(Ui.dp(this, 48));
        Ui.pad(t, this, 18, 12, 18, 12);
        t.setBackground(inkRipple( primary ? theme.action : theme.soft, 26));
        t.setFocusable(true);
        t.setOnClickListener(v -> { haptic(v, false); action.onClick(v); });
        return t;
    }

    LinearLayout sheetBody() {
        LinearLayout body = Ui.column(this);
        Ui.pad(body, this, 22, 2, 22, 22);
        FrameLayout grabber = new FrameLayout(this);
        grabber.setTag("sheet_handle");
        grabber.setContentDescription(tr("Drag down to close", "Потяните вниз, чтобы закрыть"));
        View handle = new View(this);
        handle.setBackground(Ui.rounded(this, theme.tone(0xFFC4C4BB, 0xFF777981), 4));
        grabber.addView(handle, new FrameLayout.LayoutParams(Ui.dp(this,32),Ui.dp(this,4),Gravity.CENTER));
        body.addView(grabber, Ui.lp(-1,Ui.dp(this,44)));
        return body;
    }

    private FrameLayout glassContainer(View content, float radius, float tint) {
        DiaryGlass glass = new DiaryGlass(this, diaryRoot, false, tint);
        FrameLayout panel = new FrameLayout(this) {
            @Override protected void onMeasure(int width, int height) {
                measureChild(content, width, height);
                setMeasuredDimension(content.getMeasuredWidth(), content.getMeasuredHeight());
                glass.measure(View.MeasureSpec.makeMeasureSpec(getMeasuredWidth(), View.MeasureSpec.EXACTLY),
                        View.MeasureSpec.makeMeasureSpec(getMeasuredHeight(), View.MeasureSpec.EXACTLY));
            }
        };
        panel.setBackground(Ui.rounded(this, theme.raised, radius));
        panel.setClipToOutline(true);
        panel.addView(glass, new FrameLayout.LayoutParams(-1, -1));
        panel.addView(content, new FrameLayout.LayoutParams(-1, -2));
        panel.setForeground(Ui.stroked(this, Color.TRANSPARENT, theme.tone(0xBBFFFFFF, 0x80676A74), radius, 0.75f));
        return panel;
    }

    private Dialog diarySheet(View body) { return diarySheet(body, null); }

    Dialog diarySheet(View body, Runnable afterDismiss) {
        Dialog dialog = new Dialog(this);
        dialog.requestWindowFeature(android.view.Window.FEATURE_NO_TITLE);
        ScrollView scroll = new ScrollView(this) {
            @Override protected void onMeasure(int width, int height) {
                int max = (int)(getResources().getDisplayMetrics().heightPixels * 0.86f);
                if (View.MeasureSpec.getMode(height) != View.MeasureSpec.UNSPECIFIED) max = Math.min(max, View.MeasureSpec.getSize(height));
                super.onMeasure(width, View.MeasureSpec.makeMeasureSpec(max, View.MeasureSpec.AT_MOST));
            }
        };
        scroll.setVerticalScrollBarEnabled(false);
        scroll.setBackgroundColor(Color.TRANSPARENT);
        scroll.addView(body);
        FrameLayout surface = glassContainer(scroll, 30, 0.72f);
        dialog.setContentView(surface);
        enableSheetDrag(dialog, body, surface);
        android.view.Window w = dialog.getWindow();
        if (w != null) {
            w.setBackgroundDrawable(new ColorDrawable(Color.TRANSPARENT));
            w.addFlags(WindowManager.LayoutParams.FLAG_DIM_BEHIND);
            w.setDimAmount(0.15f);
            if (Build.VERSION.SDK_INT >= 31) {
                w.addFlags(WindowManager.LayoutParams.FLAG_BLUR_BEHIND);
                WindowManager.LayoutParams blurred = w.getAttributes();
                blurred.setBlurBehindRadius(Ui.dp(this, 12));
                w.setAttributes(blurred);
            }
            // Set the final frame before show(); changing its width from onShow moves the
            // window under an already-running compositor animation.
            w.setGravity(Gravity.BOTTOM | Gravity.CENTER_HORIZONTAL);
            w.setLayout(getResources().getDisplayMetrics().widthPixels - Ui.dp(this, 16), ViewGroup.LayoutParams.WRAP_CONTENT);
            w.setSoftInputMode(WindowManager.LayoutParams.SOFT_INPUT_ADJUST_RESIZE);
            theme.window(w, theme.canvas, theme.canvas);
            w.setWindowAnimations(motionAllowed() ? R.style.DiarySheetAnimation : 0);
        }
        openSheets.add(dialog);
        dialog.setOnDismissListener(d -> {
            openSheets.remove(dialog);
            if (afterDismiss != null) afterDismiss.run();
        });
        return dialog;
    }

    private void enableSheetDrag(Dialog dialog, View body, FrameLayout surface) {
        View handle=body.findViewWithTag("sheet_handle");
        if (handle==null) return;
        handle.setOnTouchListener(new View.OnTouchListener() {
            float downY, start;
            android.view.VelocityTracker velocity;
            android.animation.ValueAnimator settleAnimation;
            private void refreshSurface() {
                if (surface.getChildAt(0) instanceof DiaryGlass) ((DiaryGlass)surface.getChildAt(0)).refresh();
            }
            private void settle(boolean dismiss) {
                float current=surface.getTranslationY();
                android.animation.ValueAnimator animation=android.animation.ValueAnimator.ofFloat(current,
                        dismiss ? surface.getHeight()+Ui.dp(DayActivity.this,24) : 0);
                settleAnimation=animation;
                animation.setDuration(motionAllowed() ? (dismiss ? 180 : 260) : 0);
                animation.setInterpolator(new android.view.animation.PathInterpolator(0.2f,0f,0f,1f));
                animation.addUpdateListener(a -> { surface.setTranslationY((float)a.getAnimatedValue()); refreshSurface(); });
                animation.addListener(new android.animation.AnimatorListenerAdapter() {
                    @Override public void onAnimationEnd(android.animation.Animator a) {
                        settleAnimation=null;
                        surface.setTranslationY(0);
                        if (dismiss) {
                            haptic(handle,false);
                            if (dialog==editorDialog) requestCloseEditor(); else dialog.dismiss();
                        }
                        refreshSurface();
                    }
                });
                animation.start();
            }
            @Override public boolean onTouch(View view, MotionEvent event) {
                if (dialog==editorDialog && attachmentSaving) return true;
                switch (event.getActionMasked()) {
                    case MotionEvent.ACTION_DOWN:
                        if (settleAnimation!=null) { settleAnimation.removeAllListeners(); settleAnimation.cancel(); settleAnimation=null; }
                        downY=event.getRawY(); start=surface.getTranslationY();
                        velocity=android.view.VelocityTracker.obtain(); velocity.addMovement(event);
                        view.getParent().requestDisallowInterceptTouchEvent(true);
                        haptic(view,false); return true;
                    case MotionEvent.ACTION_MOVE:
                        if (velocity!=null) velocity.addMovement(event);
                        float distance=start+event.getRawY()-downY;
                        surface.setTranslationY(distance>=0 ? distance : distance*0.12f);
                        refreshSurface(); return true;
                    case MotionEvent.ACTION_UP:
                    case MotionEvent.ACTION_CANCEL:
                        float speed=0;
                        if (velocity!=null) {
                            velocity.addMovement(event); velocity.computeCurrentVelocity(1000);
                            speed=velocity.getYVelocity(); velocity.recycle(); velocity=null;
                        }
                        float pulled=surface.getTranslationY();
                        boolean dismiss=event.getActionMasked()==MotionEvent.ACTION_UP
                                && (pulled>Math.min(Ui.dp(DayActivity.this,100),surface.getHeight()*0.22f)
                                || (pulled>Ui.dp(DayActivity.this,24) && speed>Ui.dp(DayActivity.this,650)));
                        settle(dismiss); return true;
                }
                return true;
            }
        });
    }

    private void showCalendar() {
        LinearLayout body = sheetBody();
        LinearLayout calendar = Ui.column(this);
        body.addView(calendar);
        String[] month = { date.substring(0, 7) + "-01" };
        Dialog dialog = diarySheet(body);
        renderCalendar(calendar, month, dialog);
        dialog.show();
    }

    private void renderCalendar(LinearLayout body, String[] month, Dialog dialog) {
        body.removeAllViews();
        LinearLayout header = Ui.row(this);
        TextView title = text(new java.text.SimpleDateFormat("LLLL yyyy", presentation.locale()).format(Dates.cal(month[0]).getTime()), 22, theme.ink, Ui.MEDIUM);
        title.setLetterSpacing(-0.03f);
        header.addView(title, Ui.lp(0, -2, 1));
        for (int direction : new int[]{-1, 1}) {
            header.addView(Ui.iconButton(this, direction < 0 ? R.drawable.ic_chevron_left : R.drawable.ic_chevron_right,
                    direction < 0 ? tr("Previous month", "Предыдущий месяц") : tr("Next month", "Следующий месяц"), theme.ink, 44, v -> {
                        haptic(v, false);
                        Calendar c = Dates.cal(month[0]); c.add(Calendar.MONTH, direction);
                        month[0] = Dates.format(c.getTime()); renderCalendar(body, month, dialog);
                    }));
        }
        body.addView(header);
        LinearLayout weekdays = Ui.row(this);
        for (int i = 0; i < 6; i++) {
            TextView label = text(new java.text.SimpleDateFormat("EEE", presentation.locale()).format(Dates.cal(Dates.shift(Dates.mondayOf(month[0]), i)).getTime()), 11, theme.faint, Ui.NORMAL);
            label.setGravity(Gravity.CENTER); Ui.pad(label, this, 0, 14, 0, 10);
            weekdays.addView(label, Ui.lp(0, -2, 1));
        }
        body.addView(weekdays);
        String first = Dates.mondayOf(month[0]);
        if (Dates.weekday(month[0]) == 0) first = Dates.shift(first, 7);
        Calendar c = Dates.cal(month[0]); int days = c.getActualMaximum(Calendar.DAY_OF_MONTH);
        String last = month[0].substring(0, 8) + String.format(Locale.US, "%02d", days);
        int weeks = 0;
        for (String week = first; week.compareTo(last) <= 0; week = Dates.shift(week, 7)) weeks++;
        for (int week = 0; week < weeks; week++) {
            LinearLayout row = Ui.row(this);
            for (int i = 0; i < 6; i++) {
                String ds = Dates.shift(first, week * 7 + i);
                boolean active = ds.equals(date);
                TextView day = text(String.valueOf(Dates.dayOfMonth(ds)), 16, active ? theme.onAction : theme.ink, Ui.MEDIUM);
                day.setGravity(Gravity.CENTER);
                day.setMinHeight(Ui.dp(this, 46));
                day.setAlpha(ds.substring(0, 7).equals(month[0].substring(0, 7)) ? 1f : 0.28f);
                day.setBackground(inkRipple(active ? theme.action : ds.equals(teachingToday()) ? theme.soft : Color.TRANSPARENT, 25));
                day.setContentDescription(fullDate(ds));
                day.setOnClickListener(v -> { haptic(v, false); dialog.dismiss(); setDate(ds); });
                row.addView(day, Ui.lp(0, -2, 1));
            }
            body.addView(row);
        }
        body.addView(Ui.space(this, 18));
        TextView today = pillButton(tr("Today", "Сегодня"), true, v -> { dialog.dismiss(); setDate(teachingToday()); });
        body.addView(today, Ui.lp(-1, -2));
    }

    private void showLessonActions(Board.Row row, View anchor) {
        haptic(anchor, true);
        selectedCell = row.cellId;
        anchor.setBackground(Ui.stroked(this, theme.tone(0xFFF7F7F0, 0xFF37383D), theme.ink, 26, 1));
        LinearLayout menu = Ui.column(this);
        Ui.pad(menu, this, 6, 6, 6, 6);
        menu.setBackgroundColor(Color.TRANSPARENT);
        boolean done = presentation.done(row.cellId, fingerprint(row));
        menu.addView(actionItem(R.drawable.ic_check, done ? tr("Mark as not done", "Отметить невыполненным") : tr("Mark as done", "Отметить выполненным"), false, () -> {
            presentation.setDone(row.cellId, fingerprint(row), !done);
            haptic(anchor, true);
            selectionMenu.dismiss();
        }));
        if (row.acceptsEdits()) menu.addView(actionItem(R.drawable.ic_pencil, tr("Edit homework", "Изменить задание"), false, () -> {
            selectionMenu.dismiss(); openEditor(row);
        }));
        menu.addView(actionItem(R.drawable.ic_help, tr("Report homework", "Пожаловаться на задание"), false, () -> {
            selectionMenu.dismiss(); showHomeworkReport(row);
        }));
        selectionMenu = new android.widget.PopupWindow(glassContainer(menu, 23, 0.60f), Ui.dp(this, 264), -2, true);
        selectionMenu.setBackgroundDrawable(Ui.rounded(this, theme.raised, 23));
        selectionMenu.setElevation(Ui.dp(this, 18));
        selectionMenu.setAnimationStyle(motionAllowed() ? R.style.DiaryMenuAnimation : 0);
        selectionMenu.setOutsideTouchable(true);
        selectionMenu.setOnDismissListener(() -> {
            selectedCell = null;
            anchor.setBackground(inkRipple(lessonCardColor(presentation.done(row.cellId, fingerprint(row))), 26));
            renderLessons();
        });
        selectionMenu.showAsDropDown(anchor, 0, Ui.dp(this, 6), Gravity.END);
    }

    private View actionItem(int icon, String label, boolean muted, Runnable action) {
        LinearLayout item = Ui.row(this);
        Ui.pad(item, this, 13, 12, 13, 12);
        item.setMinimumHeight(Ui.dp(this, 48));
        item.setBackground(inkRipple(Color.TRANSPARENT, 18));
        item.addView(Ui.icon(this, icon, 19, muted ? theme.faint : theme.ink));
        TextView title = text(label, 13, muted ? theme.faint : theme.ink, Ui.NORMAL);
        Ui.pad(title, this, 12, 0, 0, 0);
        item.addView(title, Ui.lp(0, -2, 1));
        item.setFocusable(true);
        item.setOnClickListener(v -> { haptic(v, false); action.run(); });
        return item;
    }

    private void showIconPicker(Board.Row row) {
        LinearLayout body = sheetBody();
        body.addView(text(tr("Make it yours", "Свой значок"), 25, theme.ink, Ui.MEDIUM));
        TextView subtitle = text(row.subject, 13, theme.faint, Ui.NORMAL);
        Ui.pad(subtitle, this, 0, 6, 0, 20); body.addView(subtitle);
        Dialog dialog = diarySheet(body);
        for (int i = 0; i < DiaryIcons.KEYS.length; i += 4) {
            LinearLayout icons = Ui.row(this);
            for (int j = i; j < Math.min(i + 4, DiaryIcons.KEYS.length); j++) {
                String key = DiaryIcons.KEYS[j];
                boolean selected = key.equals(presentation.icon(row.subject));
                LinearLayout tile = Ui.column(this); tile.setGravity(Gravity.CENTER);
                Ui.pad(tile, this, 2, 13, 2, 12);
                tile.setBackground(inkRipple(selected ? theme.action : theme.soft, 20));
                tile.addView(DiaryIcons.view(this, key, 25, selected ? theme.onAction : theme.ink));
                TextView label = text(DiaryIcons.label(key, presentation.ru()), 8, selected ? theme.onAction : theme.faint, Ui.NORMAL);
                label.setGravity(Gravity.CENTER);
                label.setSingleLine(true); label.setEllipsize(android.text.TextUtils.TruncateAt.END);
                Ui.pad(label, this, 0, 9, 0, 0); tile.addView(label);
                tile.setFocusable(true);
                tile.setContentDescription(DiaryIcons.label(key, presentation.ru()));
                tile.setSelected(selected);
                tile.setOnClickListener(v -> { haptic(v, false); presentation.setIcon(row.subject, key); dialog.dismiss(); renderLessons(); });
                LinearLayout.LayoutParams lp = Ui.lp(0, -2, 1); lp.setMargins(Ui.dp(this, 3), 0, Ui.dp(this, 3), Ui.dp(this, 7));
                icons.addView(tile, lp);
            }
            for (int j = icons.getChildCount(); j < 4; j++) icons.addView(new View(this), Ui.lp(0, 1, 1));
            body.addView(icons);
        }
        dialog.show();
    }

    private String homeworkState(Board.Row row) {
        Board.Cell c = row.cell;
        if ("text".equals(c.headlineKind) && c.headlineText != null && !c.headlineText.isEmpty()) return c.headlineText;
        String absent = null;
        for (Board.AbsenceRow a : c.absent) if (a.isAccepted()) absent = a.kind;
        if ("none".equals(c.headlineKind) || "none".equals(absent) || "none".equals(c.state)) return tr("No homework assigned", "Без домашнего задания");
        if ("unknown".equals(c.headlineKind) || "unknown".equals(absent) || "unknown".equals(c.state)) return tr("Homework is not known yet", "Задание пока неизвестно");
        if ("held".equals(c.headlineKind) || "held".equals(c.state) || c.heldCount > 0) return tr("Homework hidden by a moderator", "Задание скрыто модератором");
        if ("uncertain".equals(c.headlineKind) || "possible".equals(c.headlineKind) || "uncertain".equals(c.officialState)) return tr("Homework needs clarification", "Нужно уточнить задание");
        if (!c.removed.isEmpty()) {
            Board.RemovedRow r = c.removed.get(0);
            String who = r.removedByNames.isEmpty() ? "участник класса" : r.removedByNames.get(0);
            return "Задание убрано · " + who + ". Его можно вернуть из истории изменений.";
        }
        if ("disputed".equals(c.state)) return tr("Sources disagree · check details", "Есть разногласия — проверьте подробности");
        return tr("No homework added yet", "Задание пока не добавлено");
    }

    private int lessonCardColor(boolean done) {
        return theme.tone(done ? 0xFFF5F6EF : theme.surface, theme.raised);
    }

    private int stateColor(Board.Row row) {
        Board.Cell c = row.cell;
        if ("text".equals(c.headlineKind)) return theme.ink;
        if ("none".equals(c.headlineKind) || "none".equals(c.state)) return theme.muted;
        if ("unknown".equals(c.headlineKind) || "unknown".equals(c.state)) return theme.muted;
        if ("held".equals(c.state) || c.heldCount > 0) return theme.tone(Ui.WARN, 0xFFE8C68B);
        if ("uncertain".equals(c.headlineKind) || "disputed".equals(c.state) || c.conflictCount > 0) return theme.danger;
        return theme.muted;
    }

    private boolean attention(Board.Row row) {
        Board.Cell c = row.cell;
        return c.conflictCount > 0 || c.headlineContested
                || (!c.entries.isEmpty() && !c.absent.isEmpty())
                || "uncertain".equals(c.headlineKind);
    }

    // ---------------------------------------------------------------- homework editor

    private void openEditor(Board.Row row) {
        if (!row.acceptsEdits()) return;
        editorCell = row.cellId;
        editorDraft = combinedHomework(row);
        focusEditor = true;
        clearAttachmentEdit();
        showEditorSheet(row);
    }

    private void clearAttachmentEdit() {
        pendingFiles.clear();
        removedAttachmentIds.clear();
        attachmentStatus = "";
        attachmentStatusView = null;
        attachmentList = null;
        editorControls.clear();
        editorInput = null;
        editorSelectionStart = editorSelectionEnd = -1;
        attachmentPickerOpen = false;
        attachmentSaving = false;
    }

    private void showEditorSheet(Board.Row row) {
        if (editorDialog != null && editorDialog.isShowing()) return;
        LinearLayout body = sheetBody();
        TextView title = text(row.subject, 23, theme.ink, Ui.MEDIUM);
        title.setLetterSpacing(-0.035f);
        body.addView(title);
        TextView subject = text(fullDate(date), 12, theme.faint, Ui.NORMAL);
        Ui.pad(subject, this, 0, 5, 0, 14); body.addView(subject);
        editorBody = Ui.column(this);
        body.addView(editorBody);
        editorDialog = diarySheet(body);
        editorDialog.setCanceledOnTouchOutside(false);
        editorDialog.setOnKeyListener((d, key, event) -> {
            if (key == android.view.KeyEvent.KEYCODE_BACK) {
                if (event.getAction() == android.view.KeyEvent.ACTION_UP) requestCloseEditor();
                return true;
            }
            return false;
        });
        editorBody.addView(editorPanel(row));
        editorDialog.show();
    }

    private void requestCloseEditor() {
        if (attachmentSaving) return;
        Board.Row row = rowFor(editorCell);
        if (row != null && (!editorDraft.equals(combinedHomework(row)) || !pendingFiles.isEmpty() || !removedAttachmentIds.isEmpty())) {
            LinearLayout body = sheetBody();
            body.addView(text(tr("Discard your changes?", "Не сохранять изменения?"), 22, theme.ink, Ui.MEDIUM));
            TextView note = text(tr("Your unsaved text and selected files will be removed.", "Несохранённый текст и выбранные файлы будут убраны."), 13, theme.faint, Ui.NORMAL);
            Ui.pad(note, this, 0, 10, 0, 22); body.addView(note);
            Dialog confirm = diarySheet(body);
            body.addView(pillButton(tr("Keep editing", "Продолжить редактирование"), true, v -> confirm.dismiss()));
            body.addView(Ui.space(this, 8));
            body.addView(pillButton(tr("Discard changes", "Не сохранять"), false, v -> { confirm.dismiss(); closeEditor(); }));
            confirm.show();
        } else closeEditor();
    }

    private void closeEditor() {
        android.view.inputmethod.InputMethodManager im = (android.view.inputmethod.InputMethodManager)getSystemService(INPUT_METHOD_SERVICE);
        if (im != null && editorInput != null) im.hideSoftInputFromWindow(editorInput.getWindowToken(), 0);
        editorCell = null;
        editorDraft = "";
        if (editorDialog != null) { editorDialog.dismiss(); editorDialog = null; }
        editorBody = null;
        clearAttachmentEdit();
        haptic(scroller, false);
        renderLessons();
    }

    private void renderEditorKeepingSelection() {
        if (editorInput != null) {
            editorSelectionStart = editorInput.getSelectionStart();
            editorSelectionEnd = editorInput.getSelectionEnd();
        }
        Board.Row row = rowFor(editorCell);
        if (row != null && attachmentList != null) {
            populateEditorFiles(row);
            refreshAttachmentStatus();
        } else renderLessons();
    }

    private Board.Row rowFor(String cellId) {
        return board == null ? null : board.row(cellId);
    }

    private static boolean hasAnyAttachments(Board.Cell cell) {
        for (Board.EntryRow e : cell.entries) if (!e.attachments.isEmpty()) return true;
        return false;
    }

    private static List<Board.Attachment> retainedAttachments(Board.EntryRow entry, Set<String> removed) {
        List<Board.Attachment> out = new ArrayList<>();
        for (Board.Attachment a : entry.attachments) {
            if (!removed.contains(a.id) && !Board.Attachment.contains(out, a.id)) out.add(a);
        }
        return out;
    }

    void refreshHomeworkReview() { sync(); }

    private boolean hasPendingHomework(Board.Row row) {
        for (Board.EntryRow e : row.cell.entries) if (e.local || e.sentFallback || e.effect.name().startsWith("PENDING_")) return true;
        for (Board.AbsenceRow e : row.cell.absent) if (e.local || e.effect.name().startsWith("PENDING_")) return true;
        for (Board.RemovedRow e : row.cell.removed) if (e.effect.name().startsWith("PENDING_")) return true;
        return false;
    }

    private String reviewState(Board.Row row) {
        if (hasPendingHomework(row)) return "";
        String state = Json.str(row.cell.review, "state", "");
        return "none".equals(state) || "added".equals(state) || "confirmed".equals(state) || "conflict".equals(state) ? state : "";
    }

    private String displayHomework(Board.Row row) {
        if (!hasPendingHomework(row)) {
            String curated = Json.str(row.cell.review, "text", "");
            if (!curated.trim().isEmpty()) return curated;
        }
        return combinedHomework(row);
    }

    private void showHomeworkReport(Board.Row row) {
        LinearLayout body = sheetBody();
        reviewSheetHeading(body, row.subject, tr("Report homework", "Пожаловаться на Д/З"));
        String[] codes = {"wrong", "conflicting", "unsafe", "personal", "spam", "other"};
        String[] labels = {tr("Wrong assignment", "Неверное задание"), tr("Conflicting versions", "Разные версии задания"),
                tr("Inappropriate content", "Неприемлемое содержание"), tr("Personal information", "Личные данные"),
                tr("Spam", "Спам"), tr("Other", "Другое")};
        int[] icons = {R.drawable.ic_book_minus, R.drawable.ic_message, R.drawable.ic_review_attention,
                R.drawable.ic_user, R.drawable.ic_trash, R.drawable.ic_ellipsis};
        int blue = theme.tone(0xFF496580, 0xFFA0B6CE), amber = theme.tone(0xFF855D32, 0xFFC9AE87);
        int[] colors = {blue, amber, theme.danger, blue, theme.danger, theme.muted};
        LinearLayout options = Ui.column(this);
        body.addView(Ui.space(this, 16)); body.addView(options);
        android.content.res.Configuration config = getResources().getConfiguration();
        int columns = config.screenWidthDp >= 360 && config.fontScale <= 1.15f ? 2 : 1;
        LinearLayout buttonRow = null;
        int[] selected = {-1};
        boolean[] sending = {false};
        TextView submit = pillButton(tr("Send report", "Отправить жалобу"), true, null);
        submit.setEnabled(false); submit.setBackground(inkRipple(theme.soft, 26)); submit.setTextColor(theme.muted);
        List<View> choiceRows = new ArrayList<>();
        List<ImageView> symbols = new ArrayList<>();
        List<TextView> titles = new ArrayList<>();
        for (int i = 0; i < labels.length; i++) {
            final int choice = i;
            if (i % columns == 0) {
                buttonRow = Ui.row(this); buttonRow.setBaselineAligned(false);
                LinearLayout.LayoutParams rowLp = Ui.lp(-1, -2);
                if (i > 0) rowLp.topMargin = Ui.dp(this, 8);
                options.addView(buttonRow, rowLp);
            }
            LinearLayout option = Ui.row(this);
            option.setMinimumHeight(Ui.dp(this, 52)); Ui.pad(option, this, 12, 7, 10, 7);
            option.setBackground(reportChoiceBackground(false));
            ImageView symbol = Ui.icon(this, icons[i], 18, colors[i]);
            symbol.setImportantForAccessibility(View.IMPORTANT_FOR_ACCESSIBILITY_NO);
            option.addView(symbol); symbols.add(symbol);
            TextView label = text(labels[i], 13, theme.ink, Ui.MEDIUM);
            label.setPaddingRelative(Ui.dp(this, 8), 0, 0, 0);
            label.setImportantForAccessibility(View.IMPORTANT_FOR_ACCESSIBILITY_NO);
            option.setContentDescription(labels[i]); option.addView(label, Ui.lp(0, -2, 1));
            titles.add(label); choiceRows.add(option);
            option.setFocusable(true);
            option.setAccessibilityDelegate(new View.AccessibilityDelegate() {
                @Override public void onInitializeAccessibilityNodeInfo(View host, android.view.accessibility.AccessibilityNodeInfo info) {
                    super.onInitializeAccessibilityNodeInfo(host, info);
                    info.setClassName(android.widget.RadioButton.class.getName());
                    info.setCheckable(true); info.setChecked(selected[0] == choice);
                }
            });
            option.setOnClickListener(v -> {
                if (sending[0] || selected[0] == choice) return;
                haptic(v, false);
                if (selected[0] >= 0) {
                    int previous = selected[0];
                    View old = choiceRows.get(previous);
                    old.setSelected(false); old.setBackground(reportChoiceBackground(false));
                    titles.get(previous).setTextColor(theme.ink);
                    symbols.get(previous).setImageResource(icons[previous]);
                    symbols.get(previous).setColorFilter(colors[previous]);
                }
                selected[0] = choice;
                option.setSelected(true); option.setBackground(reportChoiceBackground(true));
                label.setTextColor(theme.onAction); symbol.setImageResource(R.drawable.ic_check); symbol.setColorFilter(theme.onAction);
                submit.setEnabled(true); submit.setBackground(inkRipple(theme.action, 26)); submit.setTextColor(theme.onAction);
            });
            LinearLayout.LayoutParams buttonLp = Ui.lp(0, -1, 1);
            if (i % columns != 0) buttonLp.setMarginStart(Ui.dp(this, 8));
            buttonRow.addView(option, buttonLp);
        }
        EditText note = new EditText(this);
        note.setHint(tr("Optional note", "Необязательный комментарий"));
        note.setTextSize(15); note.setTypeface(Ui.font(this));
        note.setTextColor(theme.ink); note.setHintTextColor(theme.muted);
        note.setGravity(Gravity.TOP | Gravity.START);
        note.setInputType(InputType.TYPE_CLASS_TEXT | InputType.TYPE_TEXT_FLAG_MULTI_LINE | InputType.TYPE_TEXT_FLAG_CAP_SENTENCES);
        note.setMinLines(2); note.setMaxLines(4);
        note.setFilters(new android.text.InputFilter[] { new android.text.InputFilter.LengthFilter(400) });
        note.setBackground(Ui.rounded(this, theme.inset, 16)); Ui.pad(note, this, 12, 10, 12, 10);
        note.setVisibility(View.GONE);
        LinearLayout addNote = Ui.row(this);
        Ui.pad(addNote, this, 12, 4, 14, 4); addNote.setMinimumHeight(Ui.dp(this, 44));
        addNote.addView(Ui.icon(this, R.drawable.ic_plus, 15, theme.muted));
        TextView add = text(tr("Add a note", "Добавить комментарий"), 13, theme.muted, Ui.MEDIUM);
        add.setPaddingRelative(Ui.dp(this, 7), 0, 0, 0); addNote.addView(add);
        addNote.setFocusable(true); addNote.setBackground(inkRipple(theme.soft, 22));
        addNote.setOnClickListener(v -> {
            addNote.setVisibility(View.GONE); note.setVisibility(View.VISIBLE); note.requestFocus();
            android.view.inputmethod.InputMethodManager keyboard = getSystemService(android.view.inputmethod.InputMethodManager.class);
            if (keyboard != null) note.post(() -> keyboard.showSoftInput(note, android.view.inputmethod.InputMethodManager.SHOW_IMPLICIT));
        });
        body.addView(Ui.space(this, 12)); body.addView(addNote, Ui.lp(-2, -2)); body.addView(note);
        TextView status = text("", 12, theme.muted, Ui.NORMAL);
        status.setVisibility(View.GONE); status.setAccessibilityLiveRegion(View.ACCESSIBILITY_LIVE_REGION_POLITE);
        Ui.pad(status, this, 1, 0, 1, 8); body.addView(status);
        body.addView(Ui.space(this, 6)); body.addView(submit);
        body.setFocusableInTouchMode(true);
        Dialog dialog = diarySheet(body);
        submit.setOnClickListener(v -> {
            int choice = selected[0];
            if (choice < 0 || sending[0]) return;
            String message = note.getText().toString().trim();
            sending[0] = true; submit.setEnabled(false); note.setEnabled(false); addNote.setEnabled(false);
            submit.setText(tr("Sending…", "Отправка…")); status.setVisibility(View.GONE);
            Engine.Session session = prefs.session();
            io.execute(() -> {
                int result;
                try { result = new Net(session.baseUrl, session.token).homeworkReport(row.cellId, codes[choice], message).status; }
                catch (IOException e) { result = 0; }
                final int http = result;
                main.post(() -> {
                    if (!dialog.isShowing() || !session.token.equals(prefs.session().token)) return;
                    if (http >= 200 && http < 300) {
                        dialog.dismiss(); refreshHomeworkReview();
                        Toast.makeText(this, tr("Report sent", "Жалоба отправлена"), Toast.LENGTH_SHORT).show();
                    } else {
                        sending[0] = false; submit.setEnabled(true); note.setEnabled(true); addNote.setEnabled(true);
                        submit.setText(tr("Send report", "Отправить жалобу")); status.setVisibility(View.VISIBLE);
                        status.setText(http == 404 || http == 405 || http == 501
                                ? tr("Reporting isn’t available on this server.", "Жалобы недоступны на этом сервере.")
                                : tr("Couldn’t send the report. Try again.", "Не удалось отправить жалобу. Попробуйте снова."));
                    }
                });
            });
        });
        body.requestFocus(); dialog.show();
    }

    private android.graphics.drawable.Drawable reportChoiceBackground(boolean selected) {
        if (selected) return inkRipple(theme.action, 16);
        int fill = theme.tone(0xFFF9F8F5, theme.raised);
        int edge = theme.tone(0xFFE0DED7, theme.line);
        return new android.graphics.drawable.RippleDrawable(android.content.res.ColorStateList.valueOf(theme.ripple),
                Ui.stroked(this, fill, edge, 16, 1), Ui.rounded(this, Color.WHITE, 16));
    }

    private void reviewSheetHeading(LinearLayout body, String subject, String heading) {
        if (!subject.isEmpty()) {
            TextView context = text(subject, 12, theme.muted, Ui.MEDIUM);
            Ui.pad(context, this, 0, 0, 0, 4); body.addView(context);
        }
        TextView title = text(heading, 24, theme.ink, Ui.MEDIUM);
        title.setLetterSpacing(-.035f);
        if (Build.VERSION.SDK_INT >= 28) title.setAccessibilityHeading(true);
        body.addView(title);
    }

    private void showHomeworkReview(Board.Row row) {
        LinearLayout body = sheetBody();
        reviewSheetHeading(body, row.subject, tr("Homework concerns", "Замечания по Д/З"));
        LinearLayout content = Ui.column(this); Ui.pad(content, this, 0, 16, 0, 0);
        TextView note = text(tr("Loading…", "Загрузка…"), 14, theme.muted, Ui.NORMAL);
        note.setAccessibilityLiveRegion(View.ACCESSIBILITY_LIVE_REGION_POLITE);
        content.addView(note); body.addView(content);
        Dialog dialog = diarySheet(body); dialog.show();
        Engine.Session session = prefs.session();
        io.execute(() -> {
            Map<String, Object> review = null; int error = 0;
            try { review = new Net(session.baseUrl, session.token).homeworkReview(row.cellId); }
            catch (Net.ApiError e) { error = e.status; }
            catch (IOException e) { error = -1; }
            final Map<String, Object> data = review; final int failure = error;
            main.post(() -> {
                if (!dialog.isShowing() || !session.token.equals(prefs.session().token)) return;
                if (data == null) {
                    note.setText(failure == 404 || failure == 405 || failure == 501
                            ? tr("Review is not available for this homework.", "Замечания к этому заданию недоступны.")
                            : tr("Couldn’t load the details.", "Не удалось загрузить замечания.")); return;
                }
                renderHomeworkConcerns(content, data);
            });
        });
    }

    private void renderHomeworkConcerns(LinearLayout content, Map<String, Object> data) {
        content.removeAllViews();
        String state = Json.str(data, "state", "");
        String current = Json.str(data, "text", "");
        boolean conflict = "conflict".equals(state);
        boolean provisional = conflict && Json.bool(data, "provisional", false);
        List<Map<String, Object>> events = Json.objs(data, "events");
        Map<String, Map<String, Object>> versions = new java.util.LinkedHashMap<>();
        for (Map<String, Object> event : events) if ("entry".equals(Json.str(event, "kind", ""))) {
            String assignment = Json.str(event, "text", "");
            // Identical homework is one version; prefer the official source label when it matches.
            if (!assignment.isEmpty() && (!versions.containsKey(assignment) || "official".equals(Json.str(event, "source", "")))) {
                versions.put(assignment, event);
            }
        }
        boolean alternatives = versions.size() > 1;
        String heading = conflict ? (alternatives ? tr("Versions differ", "Версии различаются") : tr("Reported homework", "На задание пожаловались"))
                : "confirmed".equals(state) ? tr("Confirmed", "Подтверждено")
                : "added".equals(state) ? tr("Added, not yet confirmed", "Добавлено, пока не подтверждено")
                : tr("No homework to review", "Нет задания для проверки");
        content.addView(text(heading, 14, theme.muted, Ui.MEDIUM));

        if (!current.isEmpty()) {
            content.addView(Ui.space(this, 16));
            LinearLayout shown = Ui.column(this);
            shown.setBackground(Ui.rounded(this, theme.soft, 18)); Ui.pad(shown, this, 14, 11, 14, 12);
            shown.addView(text(provisional ? tr("Provisional homework", "Предварительное задание")
                    : tr("Shown in the diary", "Сейчас в дневнике"), 12, theme.muted, Ui.MEDIUM));
            TextView currentText = text(current, 15, theme.ink, Ui.MEDIUM);
            Ui.pad(currentText, this, 0, 5, 0, 0); shown.addView(currentText); content.addView(shown);
        }

        if (!versions.isEmpty() && (current.isEmpty() || alternatives)) {
            content.addView(Ui.space(this, 12));
            LinearLayout list = Ui.column(this);
            list.setBackground(Ui.rounded(this, theme.inset, 18)); Ui.pad(list, this, 13, 2, 13, 2);
            int i = 0;
            for (Map.Entry<String, Map<String, Object>> version : versions.entrySet()) {
                if (i > 0) {
                    View rule = new View(this); rule.setBackgroundColor(Ui.alpha(theme.ink, .09f));
                    list.addView(rule, Ui.lp(-1, Math.max(1, Ui.dp(this, .5f))));
                }
                boolean official = "official".equals(Json.str(version.getValue(), "source", ""));
                LinearLayout item = Ui.column(this); Ui.pad(item, this, 0, 11, 0, 11);
                item.addView(text(official ? tr("Official diary", "Официальный дневник") : tr("Classmate", "Ученик класса"),
                        12, theme.muted, Ui.MEDIUM));
                TextView assignment = text(version.getKey(), 15, theme.ink, Ui.NORMAL);
                Ui.pad(assignment, this, 0, 4, 0, 0); item.addView(assignment);
                list.addView(item); i++;
            }
            content.addView(list);
        }
        if (!events.isEmpty()) addConcernActivity(content, events, data.get("deadline"));
    }

    private void addConcernActivity(LinearLayout content, List<Map<String, Object>> events, Object due) {
        LinearLayout activity = Ui.row(this);
        Ui.pad(activity, this, 3, 0, 3, 0); activity.setMinimumHeight(Ui.dp(this, 46));
        activity.setBackground(inkRipple(Color.TRANSPARENT, 15)); activity.setFocusable(true);
        activity.addView(Ui.icon(this, R.drawable.ic_history, 15, theme.muted));
        TextView name = text(tr("Activity", "История"), 13, theme.muted, Ui.MEDIUM);
        name.setPaddingRelative(Ui.dp(this, 8), 0, 0, 0); activity.addView(name, Ui.lp(0, -2, 1));
        ImageView chevron = Ui.icon(this, R.drawable.ic_chevron_down, 14, theme.muted); activity.addView(chevron);
        content.addView(Ui.space(this, 7)); content.addView(activity);
        LinearLayout timeline = Ui.column(this); Ui.pad(timeline, this, 3, 0, 3, 0);
        if (due instanceof Number && ((Number) due).longValue() > System.currentTimeMillis()) {
            TextView deadline = text(tr("Replies until ", "Ответы до ") + reviewDate(due), 12, theme.muted, Ui.NORMAL);
            Ui.pad(deadline, this, 2, 2, 0, 8); timeline.addView(deadline);
        }
        for (Map<String, Object> event : events) {
            String kind = Json.str(event, "kind", "");
            String title;
            switch (kind) {
                case "entry": title = "official".equals(Json.str(event,"source",""))
                        ? tr("Imported from the official diary", "Загружено из официального дневника")
                        : tr("Classmate added homework", "Ученик добавил задание"); break;
                case "reported": title = tr("Homework was reported", "Поступила жалоба"); break;
                case "resolved": title = tr("Version confirmed", "Версия подтверждена"); break;
                case "provisional": title = tr("Provisional version selected", "Выбрана предварительная версия"); break;
                default: continue;
            }
            TextView entry = text(title, 12, theme.ink, Ui.MEDIUM);
            Ui.pad(entry, this, 2, 5, 2, 1); timeline.addView(entry);
            TextView when = text(reviewDate(event.get("at")), 11, theme.muted, Ui.NORMAL);
            Ui.pad(when, this, 2, 0, 2, 5); timeline.addView(when);
        }
        timeline.setVisibility(View.GONE); content.addView(timeline);
        activity.setOnClickListener(v -> {
            boolean expand = timeline.getVisibility() != View.VISIBLE;
            v.setSelected(expand);
            timeline.setVisibility(expand ? View.VISIBLE : View.GONE);
            chevron.setRotation(expand ? 180 : 0);
        });
    }

    private String reviewDate(Object value) {
        if (value instanceof Number) return java.text.DateFormat.getDateTimeInstance(java.text.DateFormat.MEDIUM,
                java.text.DateFormat.SHORT, presentation.locale()).format(new java.util.Date(((Number) value).longValue()));
        return value instanceof String ? (String) value : "";
    }

    private String combinedHomework(Board.Row row) { return DiaryContent.homework(row); }

    private View editorPanel(Board.Row row) {
        LinearLayout panel = Ui.column(this);
        panel.setPadding(0, Ui.dp(this, 8), 0, 0);

        EditText input = new EditText(this);
        editorInput = input;
        input.setText(editorDraft);
        input.setTextSize(16);
        input.setGravity(Gravity.TOP | Gravity.START);
        input.setMinLines(4);
        input.setMaxLines(8);
        input.setInputType(InputType.TYPE_CLASS_TEXT | InputType.TYPE_TEXT_FLAG_MULTI_LINE | InputType.TYPE_TEXT_FLAG_CAP_SENTENCES);
        input.setHint(tr("What needs to be done?", "Что нужно сделать?"));
        input.setTextColor(theme.ink);
        if (Build.VERSION.SDK_INT >= 29) input.setTextCursorDrawable(new ColorDrawable(theme.ink));
        input.setHintTextColor(theme.muted);
        input.setTypeface(Ui.font(this));
        input.setPadding(Ui.dp(this, 10), Ui.dp(this, 8), Ui.dp(this, 10), Ui.dp(this, 8));
        input.setBackground(Ui.rounded(this, theme.soft, 20));
        Ui.pad(input, this, 16, 16, 16, 16);
        input.addTextChangedListener(new TextWatcher() {
            @Override public void beforeTextChanged(CharSequence s, int a, int b, int c) {}
            @Override public void onTextChanged(CharSequence s, int a, int b, int c) {}
            @Override public void afterTextChanged(Editable s) { editorDraft = s.toString(); }
        });
        input.setOnTouchListener((v, ev) -> {
            if (ev.getActionMasked() == MotionEvent.ACTION_DOWN) inputTouched = true;
            if (ev.getActionMasked() == MotionEvent.ACTION_UP || ev.getActionMasked() == MotionEvent.ACTION_CANCEL) inputTouched = false;
            return false;
        });
        panel.addView(input);
        if (editorSelectionStart >= 0 && editorSelectionEnd >= 0) {
            int len = input.getText() == null ? 0 : input.getText().length();
            int a = Math.min(editorSelectionStart, len), b = Math.min(editorSelectionEnd, len);
            input.setSelection(Math.min(a, b), Math.max(a, b));
        }
        panel.addView(attachmentEditor(row));

        LinearLayout actions = Ui.row(this);
        Ui.pad(actions,this,0,14,0,0);
        TextView cancel = pillButton(tr("Cancel", "Отмена"), false, v -> requestCloseEditor());
        View add = editorIconButton(R.drawable.ic_plus, tr("Add attachments", "Добавить вложения"), v -> {
            if (!attachmentSaving) pickFiles();
        });
        View none = editorIconButton(R.drawable.ic_book_minus, tr("No homework assigned", "Ничего не задано"), v -> {
            if (!attachmentSaving) confirmNoHomework(row);
        });
        TextView save = pillButton(tr("Save", "Сохранить"), true, v -> saveHomework(row, editorDraft));
        editorControls.clear();
        View[] controls={cancel, add, none, save};
        for (int i=0;i<controls.length;i++) {
            LinearLayout.LayoutParams lp=i==3 ? Ui.lp(0,-2,1) : Ui.lp(i==0 ? -2 : Ui.dp(this,48),Ui.dp(this,48));
            if (i>0) lp.leftMargin=Ui.dp(this,6);
            controls[i].setEnabled(!attachmentSaving);
            actions.addView(controls[i],lp); editorControls.add(controls[i]);
        }
        panel.addView(actions);
        TextView shared = text(tr("Shared with your class", "Видно всему классу"), 10, theme.faint, Ui.NORMAL);
        shared.setGravity(Gravity.CENTER);
        Ui.pad(shared, this, 0, 12, 0, 0);
        panel.addView(shared);

        if (focusEditor) {
            focusEditor = false;
            input.requestFocus();
            main.postDelayed(() -> {
                if (isFinishing()) return;
                android.view.inputmethod.InputMethodManager im = (android.view.inputmethod.InputMethodManager) getSystemService(INPUT_METHOD_SERVICE);
                if (im != null) im.showSoftInput(input, android.view.inputmethod.InputMethodManager.SHOW_IMPLICIT);
            }, 120);
        }
        return panel;
    }

    private View editorIconButton(int icon, String label, View.OnClickListener action) {
        View button=Ui.iconButton(this,icon,label,theme.ink,48, v -> { haptic(v,false); action.onClick(v); });
        button.setBackground(inkRipple(theme.soft,25));
        if (Build.VERSION.SDK_INT>=26) button.setTooltipText(label);
        return button;
    }

    private void confirmNoHomework(Board.Row row) {
        LinearLayout body=sheetBody();
        body.addView(text(tr("No homework?", "Ничего не задано?"),23,theme.ink,Ui.MEDIUM));
        TextView note=text(tr("Your class will see this note. Your current draft will not be saved.",
                "Класс увидит эту отметку. Текущий черновик не будет сохранён."),13,theme.faint,Ui.NORMAL);
        Ui.pad(note,this,0,10,0,20); body.addView(note);
        Dialog confirm=diarySheet(body);
        body.addView(pillButton(tr("No homework assigned", "Ничего не задано"),true,v -> {
            confirm.dismiss();
            if (attachmentSaving) return;
            engine.setAbsence(row.cellId,"none"); closeEditor(); sync();
        }));
        body.addView(Ui.space(this,8));
        body.addView(pillButton(tr("Cancel", "Отмена"),false,v -> confirm.dismiss()));
        confirm.show();
    }

    private List<String> desiredLines(String raw) {
        List<String> desired = new ArrayList<>();
        for (String line : raw == null ? new String[0] : raw.split("\r?\n")) {
            String norm = line.replaceAll("\\s+", " ").trim();
            if (norm.isEmpty()) continue;
            while (norm.length() > 400) {
                int at = norm.lastIndexOf(' ', 400);
                if (at < 1) at = 400;
                String chunk = norm.substring(0, at).trim();
                norm = norm.substring(at).trim();
                if (!chunk.isEmpty() && !desired.contains(chunk)) desired.add(chunk);
            }
            if (!norm.isEmpty() && !desired.contains(norm)) desired.add(norm);
        }
        return desired;
    }

    private void saveHomework(Board.Row row, String raw) {
        if (attachmentSaving) return;
        editorDraft = raw == null ? "" : raw;
        if (editorInput != null) {
            editorSelectionStart = editorInput.getSelectionStart();
            editorSelectionEnd = editorInput.getSelectionEnd();
        }
        List<String> desired = desiredLines(raw);
        if (desired.size() > 49) {
            Toast.makeText(this, "Задание слишком длинное. Сократите текст перед сохранением.", Toast.LENGTH_LONG).show();
            return;
        }
        boolean files = hasAnyAttachments(row.cell) || !pendingFiles.isEmpty() || !removedAttachmentIds.isEmpty();
        if (!files) {
            saveTextOnly(row, raw, desired);
            return;
        }
        saveWithAttachments(row, desired);
    }

    /** The pre-attachment text path is deliberately unchanged, including its offline journal write. */
    private void saveTextOnly(Board.Row row, String raw, List<String> desired) {
        String fresh = raw == null ? "" : raw.trim();
        List<Board.EntryRow> previous = row.cell.entries;
        String original = combinedHomework(row).trim();
        if (fresh.equals(original)) {
            closeEditor();
            return;
        }
        int prefix = 0;
        while (prefix < previous.size() && prefix < desired.size()
                && previous.get(prefix).text != null && previous.get(prefix).text.equals(desired.get(prefix))) {
            prefix++;
        }
        try {
            for (int i = prefix; i < previous.size(); i++) engine.removeLine(row.cellId, previous.get(i));
            for (int i = prefix; i < desired.size(); i++) engine.addLine(row.cellId, desired.get(i));
        } catch (Engine.Rejected r) {
            Toast.makeText(this, r.getMessage(), Toast.LENGTH_LONG).show();
            return;
        }
        closeEditor();
        board = null;
        renderLessons();
        sync();
    }

    /**
     * File save: upload every new file first (sequentially, bounded), and append nothing to the
     * journal until all uploads have ids. On any failure the editor, draft, selection and already
     * uploaded ids stay exactly where they are; a retry reuses the same upload keys.
     */
    private void saveWithAttachments(Board.Row row, List<String> desired) {
        attachmentSaving = true;
        attachmentStatus = pendingFiles.isEmpty() ? "Сохраняем задание…" : "Загружаем файлы…";
        refreshAttachmentStatus();
        final String cellId = row.cellId;
        io.execute(() -> {
            try {
                uploadPendingFiles(cellId);
                List<Board.EntryRow> previous = new ArrayList<>(row.cell.entries);
                FileEditPlan plan = planFileEdit(previous, desired);
                for (int i = plan.prefix; i < previous.size(); i++) engine.removeLine(cellId, previous.get(i));
                for (int i = plan.prefix; i < plan.rows.size(); i++) {
                    EditRow edit = plan.rows.get(i);
                    engine.addLine(cellId, edit.text, edit.files);
                }
                main.post(this::finishFileSave);
            } catch (Engine.Rejected r) {
                main.post(() -> failFileSave(r.getMessage()));
            } catch (Net.ApiError e) {
                main.post(() -> failFileSave(attachmentError(e)));
            } catch (IOException e) {
                main.post(() -> failFileSave("Нет связи. Файлы и текст остаются в редакторе; проверьте подключение и повторите «Сохранить»."));
            } catch (SecurityException e) {
                main.post(() -> failFileSave("Нет доступа к выбранному файлу. Выберите его ещё раз."));
            } catch (RuntimeException e) {
                main.post(() -> failFileSave("Не удалось сохранить файлы. Текст остаётся в редакторе."));
            }
        });
    }

    private void finishFileSave() {
        attachmentSaving = false;
        if (isFinishing() || isDestroyed()) return;
        closeEditor();
        board = null;
        renderLessons();
        sync();
    }

    private void failFileSave(String message) {
        attachmentSaving = false;
        if (isFinishing() || isDestroyed()) return;
        attachmentStatus = message;
        Toast.makeText(this, message, Toast.LENGTH_LONG).show();
        renderEditorKeepingSelection();
    }

    private static final class EditRow {
        String text;
        Board.EntryRow old;
        List<Board.Attachment> files = new ArrayList<>();
    }

    private FileEditPlan planFileEdit(List<Board.EntryRow> previous, List<String> desired) throws Engine.Rejected {
        FileEditPlan plan = new FileEditPlan();
        List<Board.Attachment> uploaded = new ArrayList<>();
        for (PendingFile f : pendingFiles) {
            if (f.uploaded != null) uploaded = unionAttachments(uploaded, java.util.Collections.singletonList(f.uploaded));
        }
        // The unchanged prefix keeps its authors and assertions. Everything from the first real
        // change is removed and re-added, so a paragraph reorder with files is not a no-op.
        int prefix = 0;
        while (prefix < previous.size() && prefix < desired.size()
                && desired.get(prefix).equals(previous.get(prefix).text)) {
            List<Board.Attachment> kept = retainedAttachments(previous.get(prefix), removedAttachmentIds);
            if (!Board.Attachment.ids(kept).equals(Board.Attachment.ids(previous.get(prefix).attachments))) break;
            prefix++;
        }
        if (prefix > 0 && (!uploaded.isEmpty() || prefix == 0)) prefix = 0;
        boolean[] used = new boolean[previous.size()];
        for (int i = 0; i < prefix; i++) used[i] = true;
        List<EditRow> rows = new ArrayList<>();
        for (int i = 0; i < desired.size(); i++) {
            EditRow row = new EditRow();
            row.text = desired.get(i);
            if (i < prefix) {
                row.old = previous.get(i);
                row.files = retainedAttachments(row.old, removedAttachmentIds);
            } else {
                for (int j = prefix; j < previous.size(); j++) {
                    if (!used[j] && row.text.equals(previous.get(j).text)) {
                        row.old = previous.get(j);
                        used[j] = true;
                        break;
                    }
                }
                row.files = row.old == null ? new ArrayList<>() : retainedAttachments(row.old, removedAttachmentIds);
            }
            rows.add(row);
        }
        List<Board.Attachment> orphan = new ArrayList<>();
        for (int i = prefix; i < previous.size(); i++) {
            if (!used[i]) orphan = unionAttachments(orphan, retainedAttachments(previous.get(i), removedAttachmentIds));
        }
        if (rows.isEmpty() && (!orphan.isEmpty() || !uploaded.isEmpty())) {
            EditRow only = new EditRow();
            only.text = Engine.FILE_ONLY_TEXT;
            rows.add(only);
        }
        if (!rows.isEmpty()) {
            List<Board.Attachment> withFiles = unionAttachments(rows.get(0).files, orphan, uploaded);
            boolean changed = !Board.Attachment.ids(withFiles).equals(Board.Attachment.ids(rows.get(0).files));
            rows.get(0).files = withFiles;
            if (changed && prefix > 0) prefix = 0;
        }
        for (EditRow row : rows) {
            if (row.files.size() > MAX_FILES) {
                throw new Engine.Rejected("К одной записи можно прикрепить не больше " + MAX_FILES
                        + " файлов. Уберите лишние или сохраните текст в нескольких строках.");
            }
            if (row.text == null || row.text.trim().isEmpty()) {
                if (row.files.isEmpty()) {
                    throw new Engine.Rejected("Напишите задание или прикрепите файл.");
                }
                row.text = Engine.FILE_ONLY_TEXT;
            }
        }
        plan.prefix = prefix;
        plan.rows.addAll(rows);
        return plan;
    }

    private static final class FileEditPlan {
        int prefix;
        final List<EditRow> rows = new ArrayList<>();
    }

    @SuppressWarnings("unchecked")
    private static List<Board.Attachment> unionAttachments(List<Board.Attachment>... groups) {
        List<Board.Attachment> out = new ArrayList<>();
        for (List<Board.Attachment> group : groups) {
            if (group == null) continue;
            for (Board.Attachment a : group) {
                if (a != null && Board.Attachment.validId(a.id) && !Board.Attachment.contains(out, a.id)) out.add(a);
            }
        }
        return out;
    }

    private void uploadPendingFiles(String cellId) throws IOException {
        Engine.Session session = prefs.session();
        Net net = new Net(session.baseUrl, session.token);
        for (PendingFile file : pendingFiles) {
            if (file.uploaded != null) continue;
            final String status = "Загружаем: " + file.name;
            main.post(() -> { attachmentStatus = status; refreshAttachmentStatus(); });
            byte[] bytes = readUriBounded(file.uri, MAX_FILE_BYTES + 1);
            if (bytes.length == 0) throw new IOException("empty-file");
            if (bytes.length > MAX_FILE_BYTES) throw new Net.ApiError(413, "too-large");
            Board.Attachment uploaded = net.uploadAttachment(cellId, file.name, file.contentType, bytes, file.uploadKey);
            file.uploaded = uploaded;
            file.size = uploaded.size;
            file.contentType = uploaded.contentType;
        }
    }

    private String attachmentError(Net.ApiError e) {
        switch (e.error) {
            case "attachment-quota": return "Не хватает места для файлов: превышен лимит класса или ученика. Уберите лишние.";
            case "not-found": return "Этот урок уже недоступен для записи. Обновите страницу и попробуйте снова.";
            case "bad-upload-id": return "Не удалось повторить загрузку. Уберите файл и выберите его снова.";
            case "unauthenticated":
            case "csrf": return "Сессия завершена. Войдите снова; текст остаётся в редакторе.";
            case "upload-busy": return "Сервер занят загрузкой. Повторите «Сохранить» через минуту.";
            default: return "Не удалось загрузить файл (" + (e.error == null || e.error.isEmpty() ? "HTTP " + e.status : e.error) + ").";
        }
    }

    private byte[] readUriBounded(Uri uri, long max) throws IOException {
        ContentResolver cr = getContentResolver();
        try (InputStream in = cr.openInputStream(uri)) {
            if (in == null) throw new IOException("no stream");
            ByteArrayOutputStream out = new ByteArrayOutputStream();
            byte[] buf = new byte[8192];
            long total = 0;
            int n;
            while ((n = in.read(buf)) != -1) {
                total += n;
                if (total > max) throw new IOException("too large");
                out.write(buf, 0, n);
            }
            return out.toByteArray();
        }
    }

    private void refreshAttachmentStatus() {
        if (isFinishing() || isDestroyed()) return;
        if (editorInput != null) editorInput.setEnabled(!attachmentSaving);
        for (View control:editorControls) { control.setEnabled(!attachmentSaving); control.setAlpha(attachmentSaving ? 0.45f : 1f); }
        if (attachmentStatusView != null) {
            attachmentStatusView.setText(attachmentStatus == null ? "" : attachmentStatus);
            attachmentStatusView.setVisibility(attachmentStatus == null || attachmentStatus.isEmpty()
                    ? View.GONE : View.VISIBLE);
        }
    }

    private View attachmentEditor(Board.Row row) {
        LinearLayout box=Ui.column(this);
        attachmentList=Ui.column(this);
        box.addView(attachmentList);
        populateEditorFiles(row);
        attachmentStatusView=text(attachmentStatus,11,attachmentSaving ? theme.faint : theme.danger,Ui.NORMAL);
        Ui.pad(attachmentStatusView,this,2,8,2,0);
        attachmentStatusView.setVisibility(attachmentStatus==null || attachmentStatus.isEmpty() ? View.GONE : View.VISIBLE);
        box.addView(attachmentStatusView);
        return box;
    }

    private void populateEditorFiles(Board.Row row) {
        if (attachmentList==null) return;
        attachmentList.removeAllViews();
        Set<String> seen=new LinkedHashSet<>();
        for (Board.EntryRow entry:row.cell.entries) for (Board.Attachment file:entry.attachments) {
            if (seen.add(file.id)) attachmentList.addView(existingAttachmentRow(file));
        }
        for (PendingFile file:pendingFiles) attachmentList.addView(pendingAttachmentRow(file));
        Ui.pad(attachmentList,this,0,attachmentList.getChildCount()>0 ? 10 : 0,0,0);
    }

    private ImageView filePreview() {
        ImageView preview=new ImageView(this);
        preview.setImageResource(R.drawable.ic_book_open);
        preview.setColorFilter(theme.faint);
        preview.setScaleType(ImageView.ScaleType.CENTER_INSIDE);
        Ui.pad(preview,this,12,12,12,12);
        preview.setBackground(Ui.rounded(this,theme.tone(0xFFE6E5DD, 0xFF303135),12));
        preview.setClipToOutline(true);
        return preview;
    }

    private View attachmentTile(String name, ImageView preview, boolean removed, Runnable remove) {
        LinearLayout tile=Ui.row(this);
        Ui.pad(tile,this,8,8,8,8);
        tile.setBackground(Ui.rounded(this,theme.soft,20));
        LinearLayout.LayoutParams tileLp=Ui.lp(-1,-2); tileLp.bottomMargin=Ui.dp(this,7); tile.setLayoutParams(tileLp);
        preview.setAlpha(removed ? 0.35f : 1f);
        tile.addView(preview,Ui.lp(Ui.dp(this,48),Ui.dp(this,48)));
        TextView label=text(name==null || name.isEmpty() ? tr("File","Файл") : name,13,removed ? theme.faint : theme.ink,Ui.MEDIUM);
        label.setMaxLines(2); label.setEllipsize(android.text.TextUtils.TruncateAt.END);
        Ui.strike(label,removed); Ui.pad(label,this,11,0,8,0);
        tile.addView(label,Ui.lp(0,-2,1));
        View action=Ui.iconButton(this,removed ? R.drawable.ic_history : R.drawable.ic_trash,
                (removed ? tr("Restore ","Вернуть ") : tr("Remove ","Убрать "))+name,
                removed ? theme.ink : theme.tone(0xFFD34938, 0xFFF8ABA5),44,v -> { if (!attachmentSaving) { haptic(v,false); remove.run(); } });
        action.setBackground(inkRipple(removed ? theme.surface : theme.tone(0xFFFFE4DD, 0xFF492F31),23));
        tile.addView(action);
        return tile;
    }

    private View existingAttachmentRow(Board.Attachment file) {
        ImageView preview=filePreview();
        if (safeImage(file.contentType) && file.size>0 && file.size<=PREVIEW_MAX_BYTES) loadThumbnail(file,preview);
        return attachmentTile(file.name,preview,removedAttachmentIds.contains(file.id),() -> {
            if (!removedAttachmentIds.remove(file.id)) removedAttachmentIds.add(file.id);
            renderEditorKeepingSelection();
        });
    }

    private View pendingAttachmentRow(PendingFile file) {
        ImageView preview=filePreview();
        if (safeImage(file.contentType)) loadLocalThumbnail(file,preview);
        return attachmentTile(file.name,preview,false,() -> { pendingFiles.remove(file); renderEditorKeepingSelection(); });
    }

    private void showThumbnail(ImageView view, Bitmap bitmap) {
        view.clearColorFilter(); view.setPadding(0,0,0,0);
        view.setScaleType(ImageView.ScaleType.CENTER_CROP); view.setImageBitmap(bitmap);
    }

    private void loadLocalThumbnail(PendingFile file, ImageView view) {
        int generation=attachmentGeneration;
        view.setTag(file.uri.toString());
        io.execute(() -> {
            try {
                BitmapFactory.Options bounds=new BitmapFactory.Options(); bounds.inJustDecodeBounds=true;
                try (InputStream in=getContentResolver().openInputStream(file.uri)) { BitmapFactory.decodeStream(in,null,bounds); }
                int sample=1; while (bounds.outWidth/sample>192 || bounds.outHeight/sample>192) sample*=2;
                BitmapFactory.Options options=new BitmapFactory.Options(); options.inSampleSize=sample;
                Bitmap bitmap;
                try (InputStream in=getContentResolver().openInputStream(file.uri)) { bitmap=BitmapFactory.decodeStream(in,null,options); }
                if (bitmap!=null) main.post(() -> {
                    if (!isDestroyed() && generation==attachmentGeneration && file.uri.toString().equals(view.getTag())) showThumbnail(view,bitmap);
                });
            } catch (IOException | SecurityException ignored) { /* The file still has its document preview. */ }
        });
    }

    private void pickFiles() {
        Board.Row row = rowFor(editorCell);
        if (row == null) return;
        int retained = row.cell.entries.isEmpty() ? 0
                : retainedAttachments(row.cell.entries.get(0), removedAttachmentIds).size();
        if (retained + pendingFiles.size() >= MAX_FILES) {
            Toast.makeText(this, "К одной записи можно прикрепить не больше " + MAX_FILES + " файлов.", Toast.LENGTH_LONG).show();
            return;
        }
        if (editorInput != null) {
            editorSelectionStart = editorInput.getSelectionStart();
            editorSelectionEnd = editorInput.getSelectionEnd();
        }
        attachmentPickerOpen = true;
        Intent intent = new Intent(Intent.ACTION_OPEN_DOCUMENT);
        intent.addCategory(Intent.CATEGORY_OPENABLE);
        intent.setType("*/*");
        intent.putExtra(Intent.EXTRA_ALLOW_MULTIPLE, true);
        intent.addFlags(Intent.FLAG_GRANT_READ_URI_PERMISSION | Intent.FLAG_GRANT_PERSISTABLE_URI_PERMISSION);
        try {
            startActivityForResult(intent, REQ_FILES);
        } catch (RuntimeException e) {
            attachmentPickerOpen = false;
            Toast.makeText(this, "На телефоне нет приложения для выбора файлов.", Toast.LENGTH_LONG).show();
        }
    }

    private void addPickedFiles(Intent data) {
        Board.Row row = rowFor(editorCell);
        if (row == null) return;
        int retained = row.cell.entries.isEmpty() ? 0
                : retainedAttachments(row.cell.entries.get(0), removedAttachmentIds).size();
        int room = Math.max(0, MAX_FILES - retained - pendingFiles.size());
        List<Uri> picked = new ArrayList<>();
        ClipData clip = data.getClipData();
        if (clip != null) {
            for (int i = 0; i < clip.getItemCount(); i++) if (clip.getItemAt(i).getUri() != null) picked.add(clip.getItemAt(i).getUri());
        } else if (data.getData() != null) {
            picked.add(data.getData());
        }
        int tooBig = 0, overCount = 0, added = 0;
        for (Uri uri : picked) {
            if (added >= room) { overCount++; continue; }
            try {
                getContentResolver().takePersistableUriPermission(uri, Intent.FLAG_GRANT_READ_URI_PERMISSION);
            } catch (SecurityException ignored) {
                // The temporary grant is still usable for this editor; a process death may lose it.
            }
            String name = "file";
            long size = -1;
            String type = getContentResolver().getType(uri);
            try (Cursor c = getContentResolver().query(uri,
                    new String[]{OpenableColumns.DISPLAY_NAME, OpenableColumns.SIZE}, null, null, null)) {
                if (c != null && c.moveToFirst()) {
                    int ni = c.getColumnIndex(OpenableColumns.DISPLAY_NAME);
                    int si = c.getColumnIndex(OpenableColumns.SIZE);
                    if (ni >= 0 && !c.isNull(ni)) name = c.getString(ni);
                    if (si >= 0 && !c.isNull(si)) size = c.getLong(si);
                }
            } catch (RuntimeException ignored) {
            }
            if (size > MAX_FILE_BYTES) { tooBig++; continue; }
            PendingFile file = new PendingFile();
            file.uri = uri;
            file.name = name == null || name.isEmpty() ? "file" : name;
            file.size = size;
            file.contentType = type == null || type.isEmpty() ? "application/octet-stream" : type;
            file.uploadKey = "u_" + UUID.randomUUID().toString().replace("-", "");
            pendingFiles.add(file);
            added++;
        }
        StringBuilder message = new StringBuilder();
        if (tooBig > 0) message.append(tooBig).append(" файл(ов) больше 10 МиБ пропущено.");
        if (overCount > 0) message.append(" Можно прикрепить не больше ").append(MAX_FILES).append(" файлов.");
        attachmentStatus = message.toString().trim();
        if (!attachmentStatus.isEmpty()) Toast.makeText(this, attachmentStatus, Toast.LENGTH_LONG).show();
        renderEditorKeepingSelection();
    }

    private static final class PendingFile {
        Uri uri;
        String name = "";
        long size = -1;
        String contentType = "application/octet-stream";
        String uploadKey = "";
        Board.Attachment uploaded;
    }

    private static boolean safeImage(String contentType) {
        return "image/jpeg".equals(contentType) || "image/png".equals(contentType)
                || "image/gif".equals(contentType) || "image/webp".equals(contentType);
    }

    private static String formatSize(long bytes) {
        if (bytes < 0) return "размер неизвестен";
        if (bytes < 1024) return bytes + " Б";
        if (bytes < 1024 * 1024) return ((bytes + 1023) / 1024) + " КБ";
        return String.format(Locale.US, "%.1f МБ", bytes / (1024.0 * 1024.0));
    }

    private File attachmentCacheFile(Board.Attachment file) {
        File dir = new File(getCacheDir(), "attachments");
        if (!dir.exists()) dir.mkdirs();
        String ext = "";
        if ("image/jpeg".equals(file.contentType)) ext = ".jpg";
        else if ("image/png".equals(file.contentType)) ext = ".png";
        else if ("image/gif".equals(file.contentType)) ext = ".gif";
        else if ("image/webp".equals(file.contentType)) ext = ".webp";
        else ext = ".bin";
        return new File(dir, file.id + ext);
    }

    private void openAttachment(Board.Attachment file) {
        if (!Board.Attachment.validId(file.id)) return;
        final int generation = ++attachmentGeneration;
        Toast.makeText(this, "Скачиваем файл…", Toast.LENGTH_SHORT).show();
        io.execute(() -> {
            try {
                File target = attachmentCacheFile(file);
                if (!target.exists() || target.length() <= 0) {
                    Engine.Session session = prefs.session();
                    new Net(session.baseUrl, session.token).downloadAttachment(file.id, target, MAX_FILE_BYTES);
                }
                main.post(() -> {
                    if (generation != attachmentGeneration || isFinishing() || isDestroyed()) return;
                    openLocalFile(target, file);
                });
            } catch (Net.ApiError e) {
                main.post(() -> Toast.makeText(this, "Файл недоступен: " + (e.error.isEmpty() ? "HTTP " + e.status : e.error),
                        Toast.LENGTH_LONG).show());
            } catch (IOException e) {
                main.post(() -> Toast.makeText(this, "Не удалось скачать файл. Проверьте подключение.",
                        Toast.LENGTH_LONG).show());
            }
        });
    }

    private void openLocalFile(File target, Board.Attachment file) {
        try {
            // The cache name stays an inert id.bin; only this user-initiated content URI advertises
            // the human name and an extension-derived type so PDF/DOC/TXT viewers can open it.
            String display = cleanDisplayName(file.name);
            Uri uri = FileProvider.getUriForFile(this, BuildConfig.APPLICATION_ID + ".fileprovider", target, display);
            Intent view = new Intent(Intent.ACTION_VIEW);
            view.setDataAndType(uri, localMime(file));
            view.addFlags(Intent.FLAG_GRANT_READ_URI_PERMISSION);
            startActivity(Intent.createChooser(view, "Открыть файл"));
        } catch (RuntimeException e) {
            Toast.makeText(this, "На телефоне нет приложения для этого файла.", Toast.LENGTH_LONG).show();
        }
    }

    private static String cleanDisplayName(String raw) {
        String s = raw == null ? "" : raw;
        s = s.replace('\\', '_').replace('/', '_').replaceAll("[\\p{Cntrl}]", "").trim();
        while (s.startsWith(".")) s = s.substring(1);
        if (s.length() > 120) s = s.substring(0, 120);
        return s.isEmpty() ? "file" : s;
    }

    private static String localMime(Board.Attachment file) {
        if (safeImage(file.contentType)) return file.contentType;
        String name = file.name == null ? "" : file.name;
        int dot = name.lastIndexOf('.');
        if (dot >= 0 && dot < name.length() - 1) {
            String ext = name.substring(dot + 1).toLowerCase(Locale.US);
            if (ext.matches("[a-z0-9]{1,8}")) {
                String mime = MimeTypeMap.getSingleton().getMimeTypeFromExtension(ext);
                if (mime != null && !"text/html".equals(mime) && !"application/xhtml+xml".equals(mime)
                        && !"image/svg+xml".equals(mime) && !"application/javascript".equals(mime)
                        && !"text/javascript".equals(mime)) return mime;
            }
        }
        return "application/octet-stream";
    }

    private void renderAttachmentLinks(LinearLayout parent, Board.EntryRow entry) {
        for (Board.Attachment file:entry.attachments) {
            LinearLayout tile=Ui.row(this);
            Ui.pad(tile,this,8,8,12,8);
            tile.setBackground(inkRipple(theme.soft,18));
            LinearLayout.LayoutParams lp=Ui.lp(-1,-2); lp.topMargin=Ui.dp(this,7); tile.setLayoutParams(lp);
            ImageView preview=filePreview();
            tile.addView(preview,Ui.lp(Ui.dp(this,44),Ui.dp(this,44)));
            if (safeImage(file.contentType) && file.size>0 && file.size<=PREVIEW_MAX_BYTES) loadThumbnail(file,preview);
            TextView name=text(file.name==null || file.name.isEmpty() ? tr("File","Файл") : file.name,12,theme.ink,Ui.MEDIUM);
            name.setMaxLines(2); name.setEllipsize(android.text.TextUtils.TruncateAt.END);
            Ui.pad(name,this,10,0,0,0); tile.addView(name,Ui.lp(0,-2,1));
            tile.setFocusable(true); tile.setContentDescription(tr("Open ","Открыть ")+file.name);
            tile.setOnClickListener(v -> openAttachment(file)); parent.addView(tile);
        }
    }

    private void loadThumbnail(Board.Attachment file, ImageView view) {
        final int generation = attachmentGeneration;
        view.setTag(file.id);
        io.execute(() -> {
            try {
                File target = attachmentCacheFile(file);
                if (!target.exists() || target.length() <= 0) {
                    Engine.Session session = prefs.session();
                    new Net(session.baseUrl, session.token).downloadAttachment(file.id, target, PREVIEW_MAX_BYTES);
                }
                BitmapFactory.Options bounds = new BitmapFactory.Options();
                bounds.inJustDecodeBounds = true;
                BitmapFactory.decodeFile(target.getPath(), bounds);
                int sample = 1;
                while (bounds.outWidth / sample > 160 || bounds.outHeight / sample > 160) sample *= 2;
                BitmapFactory.Options opts = new BitmapFactory.Options();
                opts.inSampleSize = sample;
                Bitmap bitmap = BitmapFactory.decodeFile(target.getPath(), opts);
                if (bitmap != null) main.post(() -> {
                    if (generation == attachmentGeneration && file.id.equals(view.getTag())
                            && !isFinishing() && !isDestroyed()) showThumbnail(view,bitmap);
                });
            } catch (Exception ignored) {
                // A preview is optional; the row still opens the file.
            }
        });
    }

    // ---------------------------------------------------------------- details

    private void showDetails(Board.Row row) {
        LinearLayout body = sheetBody();
        body.addView(detailsContent(row));
        informationDialog = diarySheet(body);
        informationDialog.show();
    }

    private View detailsContent(Board.Row row) {
        Board.Cell c = row.cell;
        LinearLayout wrap = Ui.column(this);
        wrap.setPadding(0, Ui.dp(this, 8), 0, Ui.dp(this, 2));
        LinearLayout body = Ui.column(this);
        body.setBackground(Ui.rounded(this, theme.surface, 10));
        body.setPadding(Ui.dp(this, 12), Ui.dp(this, 12), Ui.dp(this, 12), Ui.dp(this, 12));
        wrap.addView(body);

        body.addView(Ui.text(this, row.subject + " · " + row.startTime, 18, theme.ink, Ui.SEMIBOLD));
        body.addView(Ui.text(this, tr("Source details", "Сведения и действия"), 10, theme.faint, Ui.NORMAL));

        String source = tr("Class record", "Запись класса");
        if ("official".equals(c.headlineSource)) source = tr("Official diary", "Официальный дневник");
        else if (c.entries.isEmpty()) source = c.absent.isEmpty() ? tr("No homework yet", "Пока нет задания") : tr("Class note", "Отметка класса");
        String who = "";
        long changed = c.updatedAt;
        Set<String> names = new LinkedHashSet<>();
        for (Board.EntryRow e : c.entries) if (e.author != null && !e.author.isEmpty()) names.add(e.author);
        if (!names.isEmpty()) who = joinNames(names);
        String official = officialLabel(c);
        if (c.officialState != null && !"uncovered".equals(c.officialState) && !"unlisted".equals(c.officialState)) {
            if (!c.officialNote.isEmpty()) official += " · " + c.officialNote;
        }

        LinearLayout facts = Ui.column(this);
        facts.setPadding(0, Ui.dp(this, 14), 0, Ui.dp(this, 4));
        body.addView(facts);
        addFact(facts, tr("Source", "Источник"), source);
        if (!who.isEmpty()) addFact(facts, tr("Last edited by", "Кто уточнил"), who + (changed > 0 ? " · " + Dates.clock(changed) : ""));
        addFact(facts, tr("Official diary", "В дневнике"), official + (c.headlineNewestAt > 0 ? " · " + Dates.clock(c.headlineNewestAt) : ""));

        String officialText = c.officialText == null ? "" : c.officialText;
        if ("official".equals(c.headlineSource) && "text".equals(c.headlineKind) && c.headlineText != null) {
            officialText = c.headlineText;
        }
        if (!officialText.isEmpty() && !containsText(c.entries, officialText)) {
            TextView diff = Ui.text(this, tr("In the official diary: ", "В официальном дневнике: ") + officialText, 12, theme.faint, Ui.NORMAL);
            diff.setPadding(0, Ui.dp(this, 10), 0, 0);
            body.addView(diff);
        }
        if (c.headlineContested || "uncertain".equals(c.officialState)) {
            String texts = c.headlineTexts.isEmpty() ? c.headlineText : joinNames(c.headlineTexts);
            TextView diff = Ui.text(this, tr("Sources differ: ", "Сведения источников отличаются: ") + texts, 12, theme.tone(Ui.WARN, 0xFFE8C68B), Ui.NORMAL);
            diff.setPadding(0, Ui.dp(this, 10), 0, 0);
            body.addView(diff);
        }
        if (!c.entries.isEmpty() && !c.absent.isEmpty()) {
            StringBuilder claims = new StringBuilder(tr("The class also reported: ", "Класс также отметил: "));
            for (Board.AbsenceRow a : c.absent) {
                if (claims.charAt(claims.length() - 1) != ' ') claims.append(" · ");
                claims.append("none".equals(a.kind) ? tr("no homework", "ничего не задано") : tr("homework not known", "задание неизвестно"));
            }
            TextView dissent = Ui.text(this, claims.toString(), 12, theme.tone(Ui.WARN, 0xFFE8C68B), Ui.NORMAL);
            dissent.setPadding(0, Ui.dp(this, 10), 0, 0);
            body.addView(dissent);
        }

        if (!c.removed.isEmpty()) {
            TextView removedTitle = Ui.text(this, tr("Removed entries: ", "Убранные записи: ") + c.removed.size(), 13, theme.ink, Ui.SEMIBOLD);
            removedTitle.setPadding(0, Ui.dp(this, 18), 0, Ui.dp(this, 4));
            body.addView(removedTitle);
            for (Board.RemovedRow r : c.removed) {
                LinearLayout item = Ui.row(this);
                item.setGravity(Gravity.CENTER_VERTICAL);
                item.setPadding(0, Ui.dp(this, 6), 0, Ui.dp(this, 6));
                LinearLayout textBox = Ui.column(this);
                TextView text = Ui.text(this, r.text, 13, theme.faint, Ui.NORMAL);
                Ui.strike(text, true);
                textBox.addView(text);
                String by = r.removedByNames.isEmpty() ? tr("a classmate", "участник класса") : r.removedByNames.get(0);
                String author = r.author == null || r.author.isEmpty() ? "" : tr("Author: ", "Автор: ") + r.author + " · ";
                textBox.addView(Ui.text(this, author + tr("removed by ", "убрал(а) ") + by, 10, theme.faint, Ui.NORMAL));
                item.addView(textBox, Ui.lp(0, ViewGroup.LayoutParams.WRAP_CONTENT, 1f));
                if (r.effect != Board.Effect.PENDING_RESTORE && !r.removedBySeqs.isEmpty()) {
                    item.addView(Ui.textButton(this, tr("Restore", "Вернуть"), theme.ink, v -> {
                        engine.restoreLine(row.cellId, r);
                        sync();
                    }));
                }
                body.addView(item);
            }
        }

        for (Board.HeldRow h : c.held) {
            LinearLayout held = Ui.column(this);
            held.setPadding(0, Ui.dp(this, 12), 0, 0);
            held.addView(Ui.text(this, h.text == null ? tr("Hidden by a moderator", "Скрыто модератором") : h.text, 13, theme.tone(Ui.WARN, 0xFFE8C68B), Ui.NORMAL));
            held.addView(Ui.text(this, tr("Hidden by a moderator", "Скрыто модератором") + (h.overdue ? tr(" · awaiting review", " · ожидает проверки") : ""), 10, theme.faint, Ui.NORMAL));
            if (h.mine && h.appealable) {
                held.addView(Ui.textButton(this, tr("Appeal decision", "Обжаловать решение"), theme.ink, v -> {
                    engine.appeal(row.cellId, h, "other", "please review");
                    sync();
                }));
            }
            body.addView(held);
        }

        for (Board.AbsenceRow a : c.absent) {
            if (!a.isAccepted() || a.seq <= 0) continue;
            LinearLayout claim = Ui.row(this);
            claim.setPadding(0, Ui.dp(this, 6), 0, 0);
            String label = (a.mine ? tr("You", "Вы") : (a.author == null || a.author.isEmpty() ? tr("Classmate", "Участник") : a.author))
                    + tr(" reported: ", " отметил(а): ") + ("none".equals(a.kind) ? tr("no homework", "ничего не задано") : tr("homework not known", "задание неизвестно"));
            claim.addView(Ui.text(this, label, 11, theme.faint, Ui.NORMAL), Ui.lp(0, ViewGroup.LayoutParams.WRAP_CONTENT, 1f));
            claim.addView(Ui.textButton(this, tr("Retract note", "Отменить отметку"), theme.ink, v -> {
                engine.retractAbsence(row.cellId, a.seq);
                sync();
            }));
            body.addView(claim);
        }

        TextView close = Ui.textButton(this, tr("Close details", "Закрыть сведения"), theme.faint, v -> {
            if (informationDialog != null) informationDialog.dismiss();
        });
        close.setGravity(Gravity.START);
        close.setPadding(0, 0, 0, Ui.dp(this, 4));
        body.addView(close);
        return wrap;
    }

    private void addFact(LinearLayout box, String key, String value) {
        LinearLayout row = Ui.column(this);
        row.setPadding(0, Ui.dp(this, 5), 0, Ui.dp(this, 5));
        row.addView(Ui.text(this, key, 10, theme.faint, Ui.NORMAL));
        row.addView(Ui.text(this, value, 13, theme.ink, Ui.NORMAL));
        box.addView(row);
    }

    private String officialLabel(Board.Cell c) {
        switch (c.officialState == null ? "" : c.officialState) {
            case "text": return tr("Homework provided", "Задание указано");
            case "none": return tr("No homework assigned", "Ничего не задано");
            case "unknown": return tr("Homework not provided", "Задание не указано");
            case "canceled": return tr("Lesson cancelled", "Урок отменён");
            case "unlisted": return tr("Lesson not listed", "Урок не указан");
            case "possible": return tr("Needs clarification", "Нужно уточнить");
            case "uncertain": return tr("Sources disagree", "Сведения расходятся");
            default: return tr("No information", "Нет сведений");
        }
    }

    private static boolean containsText(List<Board.EntryRow> entries, String text) {
        if (text == null) return false;
        for (Board.EntryRow e : entries) if (text.equals(e.text)) return true;
        return false;
    }

    private static String joinNames(java.util.Collection<String> names) {
        StringBuilder sb = new StringBuilder();
        for (String n : names) {
            if (sb.length() > 0) sb.append(", ");
            sb.append(n);
        }
        return sb.toString();
    }

    private void openWeb(String path) {
        Intent i = new Intent(this, HostedLoginActivity.class);
        i.putExtra("base", prefs.session().baseUrl);
        i.putExtra("path", path);
        i.putExtra("cookieOnly", true);
        startActivity(i);
    }

    // ---------------------------------------------------------------- settings and queue

    void changeDiaryLanguage(String key) {
        if (key.equals(presentation.language())) return;
        presentation.setLanguage(key);
        build(); render();
    }

    void changeDiaryTheme(String key) {
        if (key.equals(presentation.themeChoice())) return;
        presentation.setThemeChoice(key);
        recreate();
    }

    void pickProfilePhoto() {
        Intent photo = new Intent(Build.VERSION.SDK_INT >= 33 ? android.provider.MediaStore.ACTION_PICK_IMAGES : Intent.ACTION_OPEN_DOCUMENT);
        photo.setType("image/*");
        if (Build.VERSION.SDK_INT < 33) photo.addCategory(Intent.CATEGORY_OPENABLE);
        try { startActivityForResult(photo, REQ_PROFILE_PHOTO); }
        catch (android.content.ActivityNotFoundException e) {
            Intent fallback = new Intent(Intent.ACTION_GET_CONTENT).setType("image/*");
            try { startActivityForResult(fallback, REQ_PROFILE_PHOTO); }
            catch (android.content.ActivityNotFoundException ignored) {
                Toast.makeText(this, tr("No photo picker is available.", "Не удалось открыть список фотографий."), Toast.LENGTH_SHORT).show();
            }
        }
    }

    void openSettingsConnection() {
        Intent i = new Intent(this, HostedLoginActivity.class);
        i.putExtra("base", prefs.session().baseUrl); i.putExtra("path", "/auth");
        i.putExtra(EXTRA_SETTINGS, true);
        startActivity(i);
    }

    // ------------------------------------------------------------ automatic reconnection UI

    @Override public void onReauth(ReauthController.State state) {
        runOnUiThread(() -> showReauthState(state));
    }

    @Override public void onReauthSynced() {
        runOnUiThread(this::sync);
    }

    @Override public void onReauthManual() {
        runOnUiThread(() -> {
            if (reauth != null) reauth.dismiss();
            openSettingsConnection();
        });
    }

    @Override public void onReauthSetup() {
        runOnUiThread(() -> showReauthSetup(false));
    }

    private void showReauthState(ReauthController.State state) {
        if (reauthCard != null && !isFinishing() && !isDestroyed()) reauthCard.render(state);
    }

    void showReauthSetup(boolean fromPrompt) {
        if (isFinishing() || isDestroyed()) return;
        LinearLayout body = Ui.column(this);
        Ui.pad(body, this, 18, 18, 18, 16);
        TextView title = Ui.text(this, tr("Reconnect automatically", "Автоматическое подключение"), 22, theme.ink, Ui.SEMIBOLD);
        body.addView(title);
        TextView copy = Ui.text(this, tr(
                "Save your Gosuslugi phone/email and password on this phone. They are encrypted with Android Keystore and sent to the Telos server only when you tap Reconnect. The server does not store them.",
                "Сохраните телефон/почту и пароль Госуслуг на этом телефоне. Они шифруются Android Keystore и отправляются на сервер Telos только при нажатии «Подключиться». Сервер их не сохраняет."),
                12, theme.faint, Ui.NORMAL);
        copy.setPadding(0, Ui.dp(this, 6), 0, Ui.dp(this, 14));
        body.addView(copy);

        EditText username = new EditText(this);
        username.setTextSize(15); username.setTextColor(theme.ink); username.setHintTextColor(theme.faint);
        username.setTypeface(Ui.font(this)); username.setSingleLine(true);
        username.setInputType(InputType.TYPE_CLASS_TEXT | InputType.TYPE_TEXT_VARIATION_EMAIL_ADDRESS);
        username.setHint(tr("Phone, email or SNILS", "Телефон, почта или СНИЛС"));
        username.setBackground(Ui.rounded(this, theme.soft, 17));
        username.setMinHeight(Ui.dp(this, 50));
        Ui.pad(username, this, 13, 8, 13, 8);
        body.addView(username);

        EditText password = new EditText(this);
        password.setTextSize(15); password.setTextColor(theme.ink); password.setHintTextColor(theme.faint);
        password.setTypeface(Ui.font(this)); password.setSingleLine(true);
        password.setInputType(InputType.TYPE_CLASS_TEXT | InputType.TYPE_TEXT_VARIATION_PASSWORD);
        password.setHint(tr("Gosuslugi password", "Пароль Госуслуг"));
        password.setBackground(Ui.rounded(this, theme.soft, 17));
        password.setMinHeight(Ui.dp(this, 50));
        Ui.pad(password, this, 13, 8, 13, 8);
        Ui.margins(password, this, 0, 9, 0, 0);
        body.addView(password);

        TextView status = Ui.text(this, "", 11, theme.danger, Ui.NORMAL);
        status.setPadding(0, Ui.dp(this, 7), 0, 0);
        body.addView(status);

        SavedCredentials.Credentials existing = savedCredentials.load();
        if (existing != null) username.setText(existing.username);

        LinearLayout actions = Ui.row(this);
        TextView save = Ui.primary(this, tr("Save on this phone", "Сохранить на телефоне"), v -> {});
        TextView skip = Ui.ghost(this, tr("Not now", "Не сейчас"), v -> {});
        actions.addView(save, Ui.lp(0, -2, 1f));
        actions.addView(skip, Ui.lp(0, -2, 1f));
        Ui.margins(actions, this, 0, 8, 0, 0);
        body.addView(actions);

        Dialog dialog = Ui.sheet(this, body);
        openSheets.add(dialog);
        dialog.setOnDismissListener(d -> {
            openSheets.remove(dialog);
            password.setText("");
            username.setText("");
        });
        save.setOnClickListener(v -> {
            String user = username.getText().toString().trim();
            String pass = password.getText().toString();
            if (user.isEmpty() || pass.isEmpty()) {
                status.setText(tr("Enter both the login and password.", "Введите логин и пароль."));
                return;
            }
            if (!savedCredentials.save(user, pass)) {
                status.setText(tr("Couldn’t save the details on this phone.", "Не удалось сохранить данные на этом телефоне."));
                return;
            }
            savedCredentials.setAuto(true);
            savedCredentials.setPromptPending(false);
            password.setText("");
            dialog.dismiss();
            if (settingsPage != null) settingsPage.updateReauthStatus();
            String sessionError = providerStatus == null ? "" : Json.str(providerStatus, "sessionError", "");
            if ("not-signed-in".equals(sessionError) || "connection-unreadable".equals(sessionError)) reauth.retry();
        });
        skip.setOnClickListener(v -> {
            if (fromPrompt) savedCredentials.setPromptPending(false);
            dialog.dismiss();
            if (settingsPage != null) settingsPage.updateReauthStatus();
            if (!fromPrompt) reauth.dismiss();
        });
        dialog.show();
    }

    void showReauthPromptIfNeeded() {
        if (reauthPromptShown || !savedCredentials.auto() || savedCredentials.has()) return;
        if (savedCredentials.consumePromptPending()) {
            reauthPromptShown = true;
            showReauthSetup(true);
        }
    }

    boolean reauthAuto() { return savedCredentials.auto(); }
    boolean reauthSaved() { return savedCredentials.has(); }

    void setReauthAuto(boolean on) {
        savedCredentials.setAuto(on);
        if (!on) reauth.dismiss();
        else if (!savedCredentials.has()) showReauthSetup(false);
        if (settingsPage != null) settingsPage.updateReauthStatus();
    }

    void clearReauthCredentials() {
        savedCredentials.clear();
        savedCredentials.setPromptPending(false);
        reauth.dismiss();
        if (settingsPage != null) settingsPage.updateReauthStatus();
    }

    void simulateReauthExpiry() {
        reauth.simulateExpiry();
    }

    int pendingDiaryEdits() { return status.pending; }

    void endSession() {
        Engine.Session saved = prefs.session();
        prefs.clear();
        io.execute(() -> {
            try {
                new Net(saved.baseUrl, saved.token).logout();
            } catch (Exception ignored) {
            }
        });
        goJoin(true);
    }

    private void showStatements() {
        io.execute(() -> {
            List<Statement> all = engine.statements();
            List<Statement> shown = new ArrayList<>();
            final List<String> labels = new ArrayList<>();
            for (Statement st : all) {
                if (Statement.CANCEL.equals(st.kind)) continue;
                shown.add(st);
                String when = Dates.clock(st.createdAt);
                String why = st.error != null ? " — " + st.error
                        : st.reportAnswer != null ? " — " + st.reportAnswer
                        : st.effectNote != null ? " — " + st.effectNote : "";
                labels.add(when + "  " + st.describe() + "\n" + st.state + why);
            }
            main.post(() -> {
                if (isFinishing()) return;
                if (labels.isEmpty()) {
                    Toast.makeText(this, "На телефоне пока нет записей.", Toast.LENGTH_SHORT).show();
                    return;
                }
                new AlertDialog.Builder(this)
                        .setTitle("Изменения на телефоне")
                        .setItems(labels.toArray(new CharSequence[0]), (d, which) -> {
                            Statement st = shown.get(which);
                            if (!st.isPending()) return;
                            new AlertDialog.Builder(this)
                                    .setTitle("Отменить это изменение?")
                                    .setMessage(st.describe() + "\n\nОно ещё не отправлено, поэтому класс его не видел.")
                                    .setPositiveButton("Отменить", (dd, w) -> {
                                        engine.withdraw(st.id);
                                        sync();
                                    })
                                    .setNegativeButton("Оставить", null)
                                    .show();
                        })
                        .setNegativeButton("Закрыть", null)
                        .show();
            });
        });
    }

}
