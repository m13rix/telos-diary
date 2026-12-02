package com.telos.localoplog.core;

import java.util.ArrayList;
import java.util.List;
import java.util.regex.Matcher;
import java.util.regex.Pattern;

/**
 * Finds a one-time sign-in code in notification text. Pure Java: no Android, no I/O, no storage.
 *
 * <p>The caller decides which notifications may be inspected. This class only answers whether a
 * plausible code is present, preferring a number next to words such as "code" or "код" and
 * rejecting numbers that belong to dates, phone numbers or long grouped sequences.
 */
public final class OtpCode {
    private OtpCode() {}

    private static final Pattern SINGLE = Pattern.compile("(?<![0-9])([0-9]{4,8})(?![0-9])");
    private static final Pattern GROUPED = Pattern.compile("(?<![0-9])([0-9]{3})[ -]([0-9]{3})(?![0-9])");
    private static final Pattern STRONG = Pattern.compile("(?iu)(код|code|otp|one[\\s-]?time|verification|verify|подтвержд|пароль|password)");
    private static final Pattern CONTEXT = Pattern.compile("(?iu)(госуслуг|gosuslugi|вход|login|sign[\\s-]?in|смс|sms|сообщени|message)");
    private static final Pattern DATE = Pattern.compile("(?<![0-9])(?:[0-9]{1,2}[./-][0-9]{1,2}[./-][0-9]{2,4}|[0-9]{4}-[0-9]{2}-[0-9]{2})(?![0-9])");
    private static final Pattern PHONE = Pattern.compile("(?<![0-9])(?:\\+7|8)[\\s(\\-]*[0-9]{3}[)\\s\\-]*[0-9]{3}[\\s\\-]*[0-9]{2}[\\s\\-]*[0-9]{2}(?![0-9])");
    private static final Pattern MULTI_GROUP = Pattern.compile("(?<![0-9])(?:[0-9]+[ -]){2,}[0-9]+(?![0-9])");

    /**
     * @param trustedSource allow a single bare number without a code word (e.g. the Gosuslugi app)
     * @param expectedLength 4..8 to keep only that length, or 0 when the page has not told us yet
     * @param parts notification title, text, big text, message lines, etc.
     * @return the best candidate, or null
     */
    public static String extract(boolean trustedSource, int expectedLength, String... parts) {
        String text = normalize(parts);
        if (text.isEmpty()) return null;

        List<int[]> blocked = new ArrayList<>();
        ranges(DATE, text, blocked);
        ranges(PHONE, text, blocked);
        ranges(MULTI_GROUP, text, blocked);

        List<Candidate> found = new ArrayList<>();
        collect(SINGLE, text, blocked, found, false);
        collect(GROUPED, text, blocked, found, true);
        if (found.isEmpty()) return null;

        Candidate best = null;
        int bare = 0;
        for (Candidate c : found) {
            if (expectedLength >= 4 && c.code.length() != expectedLength) continue;
            if (c.code.length() < 4 || c.code.length() > 8) continue;
            bare++;
            int windowStart = Math.max(0, c.start - 64);
            int windowEnd = Math.min(text.length(), c.end + 64);
            String window = text.substring(windowStart, windowEnd);
            boolean strong = STRONG.matcher(window).find();
            boolean context = CONTEXT.matcher(window).find();
            if (!strong && !context) continue;
            int distance = strong ? nearest(STRONG, text, c.start, c.end) : nearest(CONTEXT, text, c.start, c.end);
            int score = (strong ? 1000 : 100) - Math.min(99, distance / 3);
            if (c.code.length() == 6) score++; // Gosuslugi's usual length, only as a tie-breaker.
            c.score = score;
            if (best == null || c.score > best.score) best = c;
        }
        if (best != null) return best.code;
        if (trustedSource && bare == 1) {
            for (Candidate c : found) {
                if (expectedLength >= 4 && c.code.length() != expectedLength) continue;
                if (c.code.length() >= 4 && c.code.length() <= 8) return c.code;
            }
        }
        return null;
    }

    private static String normalize(String... parts) {
        StringBuilder sb = new StringBuilder();
        for (String part : parts) {
            if (part == null) continue;
            String s = part.replace('\u00A0', ' ').replace('\u202F', ' ')
                    .replaceAll("[\\u200B-\\u200D\\uFEFF]", "").trim();
            if (s.isEmpty()) continue;
            if (sb.length() > 0) sb.append('\n');
            sb.append(s);
            if (sb.length() > 8000) break;
        }
        return sb.toString();
    }

    private static void collect(Pattern pattern, String text, List<int[]> blocked, List<Candidate> out, boolean grouped) {
        Matcher m = pattern.matcher(text);
        while (m.find()) {
            if (blocked(blocked, m.start(), m.end())) continue;
            String code = grouped ? m.group(1) + m.group(2) : m.group(1);
            out.add(new Candidate(code, m.start(), m.end()));
        }
    }

    private static void ranges(Pattern pattern, String text, List<int[]> out) {
        Matcher m = pattern.matcher(text);
        while (m.find()) out.add(new int[]{m.start(), m.end()});
    }

    private static boolean blocked(List<int[]> ranges, int start, int end) {
        for (int[] r : ranges) {
            if (start >= r[0] && end <= r[1]) return true;
        }
        return false;
    }

    private static int nearest(Pattern pattern, String text, int start, int end) {
        Matcher m = pattern.matcher(text);
        int best = Integer.MAX_VALUE;
        while (m.find()) {
            int distance = m.start() >= end ? m.start() - end : start >= m.end() ? start - m.end() : 0;
            if (distance < best) best = distance;
        }
        return best == Integer.MAX_VALUE ? 9999 : best;
    }

    private static final class Candidate {
        final String code;
        final int start, end;
        int score;
        Candidate(String code, int start, int end) {
            this.code = code; this.start = start; this.end = end;
        }
    }
}
