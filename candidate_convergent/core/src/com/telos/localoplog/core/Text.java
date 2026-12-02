package com.telos.localoplog.core;

import java.text.Normalizer;

/**
 * Normalisation, once, on the way in — the same rule the server applies before it stores a line.
 *
 * <p>The client must apply it too, or the phone shows one string while the server stores another and
 * the pupil's own sentence changes shape the moment it is published. NFC, no control characters, no
 * bidi overrides, no zero-width characters, single spaces.
 */
public final class Text {
    private Text() {}

    public static final int MAX = 400;
    private static final String STRIP =
            "[\u0000-\u0008\u000B\u000C\u000E-\u001F\u007F-\u009F\u061C\u200B-\u200F\u202A-\u202E\u2060-\u2064\u2066-\u2069\uFEFF]";

    public static String norm(String value) {
        if (value == null) return "";
        String s = Normalizer.normalize(value, Normalizer.Form.NFC).replaceAll(STRIP, "");
        return s.replaceAll("\\s+", " ").trim();
    }

    public static boolean acceptable(String normalised) {
        return normalised != null && !normalised.isEmpty() && normalised.length() <= MAX;
    }
}
