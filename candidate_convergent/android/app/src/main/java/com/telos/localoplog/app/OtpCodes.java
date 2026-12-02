package com.telos.localoplog.app;

/**
 * Memory-only hand-off between {@link OtpNotificationListener} and the code screen.
 *
 * <p>Nothing here is written to disk or preferences. The activity arms it only while the hosted
 * verification screen is showing; the listener refuses every notification when it is not armed.
 * The code expires with the arm window and is cleared when the screen closes.
 */
final class OtpCodes {
    interface Sink { void onCode(String code, String source); }

    private static final long MAX_AGE_MS = 5 * 60 * 1000L;
    private static final long REPEAT_MS = 90 * 1000L;
    private static final Object LOCK = new Object();

    private static Sink sink;
    private static boolean armed;
    private static long expiresAt;
    private static String code, source;
    private static long offeredAt;
    private static int expectedLength;

    private OtpCodes() {}

    static void setSink(Sink next) {
        synchronized (LOCK) { sink = next; }
    }

    static void clearSink(Sink expected) {
        synchronized (LOCK) {
            if (sink == expected) sink = null;
        }
    }

    static void arm() {
        synchronized (LOCK) {
            armed = true;
            expiresAt = System.currentTimeMillis() + MAX_AGE_MS;
            if (code != null && System.currentTimeMillis() - offeredAt > MAX_AGE_MS) clearLocked();
        }
    }

    static void disarm() {
        synchronized (LOCK) {
            armed = false;
            clearLocked();
        }
    }

    static boolean isArmed() {
        synchronized (LOCK) {
            if (armed && System.currentTimeMillis() >= expiresAt) {
                armed = false;
                clearLocked();
            }
            return armed;
        }
    }

    static int expectedLength() {
        synchronized (LOCK) { return expectedLength; }
    }

    static void setExpectedLength(int length) {
        synchronized (LOCK) {
            expectedLength = length >= 4 && length <= 8 ? length : 0;
            if (code != null && expectedLength > 0 && code.length() != expectedLength) clearLocked();
        }
    }

    static void dismiss() {
        synchronized (LOCK) { clearLocked(); }
    }

    static void offer(String candidate, String from, long postedAt) {
        if (candidate == null || from == null) return;
        Sink notify;
        synchronized (LOCK) {
            long now = System.currentTimeMillis();
            if (!armed || now >= expiresAt) return;
            if (postedAt > 0 && now - postedAt > MAX_AGE_MS) return;
            if (expectedLength > 0 && candidate.length() != expectedLength) return;
            if (candidate.equals(code) && now - offeredAt < REPEAT_MS) return;
            code = candidate;
            source = from;
            offeredAt = now;
            notify = sink;
        }
        if (notify != null) notify.onCode(candidate, from);
    }

    private static void clearLocked() {
        code = null;
        source = null;
        offeredAt = 0;
    }
}
