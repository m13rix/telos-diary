package com.telos.localoplog.app;

import android.app.Activity;
import android.app.Notification;
import android.content.ActivityNotFoundException;
import android.content.ComponentName;
import android.content.Context;
import android.content.Intent;
import android.os.Build;
import android.os.Bundle;
import android.os.Parcelable;
import android.provider.Settings;
import android.provider.Telephony;
import android.service.notification.NotificationListenerService;
import android.service.notification.StatusBarNotification;

import com.telos.localoplog.core.OtpCode;

import java.lang.ref.WeakReference;
import java.util.ArrayList;
import java.util.Arrays;
import java.util.HashSet;
import java.util.List;
import java.util.Set;

/**
 * Optional, user-granted notification access used only to offer a one-time sign-in code.
 *
 * <p>It is deliberately narrow: it ignores every notification unless {@link OtpCodes} is armed by
 * the visible verification screen, and even then it reads only the default SMS app, MAX and the
 * Gosuslugi app. Nothing is logged, stored or forwarded. The user still taps a native button to
 * fill and confirm the code.
 */
public final class OtpNotificationListener extends NotificationListenerService {
    static final String SOURCE_SMS = "sms";
    static final String SOURCE_MAX = "max";
    static final String SOURCE_GOSUSLUGI = "gosuslugi";

    private static final long MAX_AGE_MS = 5 * 60 * 1000L;
    private static final Set<String> SMS_PACKAGES = new HashSet<>(Arrays.asList(
            "com.google.android.apps.messaging",
            "com.android.mms",
            "com.android.messaging",
            "com.samsung.android.messaging",
            "com.oneplus.mms",
            "com.coloros.mms",
            "com.oppo.mms",
            "com.vivo.mms",
            "com.huawei.mms",
            "com.miui.smsextra"
    ));
    private static WeakReference<OtpNotificationListener> live = new WeakReference<>(null);

    @Override public void onListenerConnected() {
        super.onListenerConnected();
        live = new WeakReference<>(this);
        if (OtpCodes.isArmed()) scan();
    }

    @Override public void onListenerDisconnected() {
        OtpNotificationListener current = live.get();
        if (current == this) live = new WeakReference<>(null);
        super.onListenerDisconnected();
    }

    @Override public void onNotificationPosted(StatusBarNotification sbn) {
        if (sbn == null || !OtpCodes.isArmed()) return;
        inspect(sbn);
    }

    @Override public void onDestroy() {
        OtpNotificationListener current = live.get();
        if (current == this) live = new WeakReference<>(null);
        super.onDestroy();
    }

    /** Re-read notifications that were already on screen when the code page opened. */
    static void scanActive() {
        OtpNotificationListener service = live.get();
        if (service != null) service.scan();
    }

    static boolean isEnabled(Context context) {
        String flat = Settings.Secure.getString(context.getContentResolver(), "enabled_notification_listeners");
        if (flat == null || flat.isEmpty()) return false;
        ComponentName mine = new ComponentName(context, OtpNotificationListener.class);
        for (String item : flat.split(":")) {
            ComponentName other = ComponentName.unflattenFromString(item);
            if (mine.equals(other)) return true;
        }
        return false;
    }

    static void openSettings(Activity activity) {
        ComponentName mine = new ComponentName(activity, OtpNotificationListener.class);
        if (Build.VERSION.SDK_INT >= 30) {
            Intent detail = new Intent(Settings.ACTION_NOTIFICATION_LISTENER_DETAIL_SETTINGS);
            detail.putExtra(Settings.EXTRA_NOTIFICATION_LISTENER_COMPONENT_NAME, mine.flattenToString());
            try { activity.startActivity(detail); return; }
            catch (ActivityNotFoundException ignored) {}
        }
        try { activity.startActivity(new Intent(Settings.ACTION_NOTIFICATION_LISTENER_SETTINGS)); }
        catch (ActivityNotFoundException ignored) {
            activity.startActivity(new Intent(Settings.ACTION_SETTINGS));
        }
    }

    private void scan() {
        if (!OtpCodes.isArmed()) return;
        try {
            StatusBarNotification[] active = getActiveNotifications();
            if (active == null) return;
            for (StatusBarNotification sbn : active) inspect(sbn);
        } catch (RuntimeException ignored) {
            // The system may have disconnected the listener between the check and the read.
        }
    }

    private void inspect(StatusBarNotification sbn) {
        Notification n = sbn.getNotification();
        if (n == null) return;
        if ((n.flags & Notification.FLAG_GROUP_SUMMARY) != 0) return;
        String source = sourceFor(sbn.getPackageName());
        if (source == null) return;
        long posted = sbn.getPostTime() > 0 ? sbn.getPostTime() : n.when;
        long now = System.currentTimeMillis();
        if (posted > 0 && now - posted > MAX_AGE_MS) return;

        List<String> parts = new ArrayList<>();
        Bundle extras = n.extras;
        if (extras != null) {
            add(parts, extras.getCharSequence(Notification.EXTRA_TITLE));
            add(parts, extras.getCharSequence(Notification.EXTRA_TITLE_BIG));
            add(parts, extras.getCharSequence(Notification.EXTRA_TEXT));
            add(parts, extras.getCharSequence(Notification.EXTRA_BIG_TEXT));
            add(parts, extras.getCharSequence(Notification.EXTRA_SUB_TEXT));
            add(parts, extras.getCharSequence(Notification.EXTRA_INFO_TEXT));
            add(parts, extras.getCharSequence(Notification.EXTRA_SUMMARY_TEXT));
            CharSequence[] lines = extras.getCharSequenceArray(Notification.EXTRA_TEXT_LINES);
            if (lines != null) for (CharSequence line : lines) add(parts, line);
            Parcelable[] messages = extras.getParcelableArray(Notification.EXTRA_MESSAGES);
            if (messages != null) for (Parcelable parcel : messages) {
                if (!(parcel instanceof Bundle)) continue;
                Bundle message = (Bundle) parcel;
                add(parts, message.getCharSequence("sender"));
                add(parts, message.getCharSequence("text"));
            }
        }
        if (parts.isEmpty()) return;

        String[] text = parts.toArray(new String[0]);
        String code = OtpCode.extract(SOURCE_GOSUSLUGI.equals(source), OtpCodes.expectedLength(), text);
        if (code != null) OtpCodes.offer(code, source, posted);
    }

    private String sourceFor(String pkg) {
        if (pkg == null) return null;
        if ("ru.oneme.app".equals(pkg)) return SOURCE_MAX;
        if ("ru.rostel".equals(pkg)) return SOURCE_GOSUSLUGI;
        if (isDefaultSms(pkg) || SMS_PACKAGES.contains(pkg)) return SOURCE_SMS;
        return null;
    }

    private boolean isDefaultSms(String pkg) {
        try { return pkg.equals(Telephony.Sms.getDefaultSmsPackage(this)); }
        catch (RuntimeException ignored) { return false; }
    }

    private static void add(List<String> out, CharSequence value) {
        if (value == null) return;
        String text = value.toString().trim();
        if (!text.isEmpty()) out.add(text);
    }
}
