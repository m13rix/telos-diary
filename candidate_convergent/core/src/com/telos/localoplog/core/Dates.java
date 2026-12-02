package com.telos.localoplog.core;

import java.text.SimpleDateFormat;
import java.util.Calendar;
import java.util.Date;
import java.util.Locale;
import java.util.TimeZone;

/** Calendar dates as the API uses them: YYYY-MM-DD, no time, no timezone drift. */
public final class Dates {
    private Dates() {}

    public static boolean valid(String s) {
        if (s == null || s.length() != 10) return false;
        if (s.charAt(4) != '-' || s.charAt(7) != '-') return false;
        for (int i = 0; i < 10; i++) {
            if (i == 4 || i == 7) continue;
            if (s.charAt(i) < '0' || s.charAt(i) > '9') return false;
        }
        return true;
    }

    public static String today() {
        return format(new Date());
    }

    public static String format(Date d) {
        return new SimpleDateFormat("yyyy-MM-dd", Locale.US).format(d);
    }

    public static String shift(String date, int days) {
        Calendar c = cal(date);
        c.add(Calendar.DAY_OF_MONTH, days);
        return format(c.getTime());
    }

    public static Calendar cal(String date) {
        Calendar c = Calendar.getInstance(TimeZone.getDefault(), Locale.US);
        c.set(Integer.parseInt(date.substring(0, 4)), Integer.parseInt(date.substring(5, 7)) - 1,
                Integer.parseInt(date.substring(8, 10)), 0, 0, 0);
        c.set(Calendar.MILLISECOND, 0);
        return c;
    }

    public static String clock(long millis) {
        if (millis <= 0) return "";
        return new SimpleDateFormat("HH:mm", Locale.US).format(new Date(millis));
    }

    private static final String[] RU_WEEKDAYS = {"Воскресенье", "Понедельник", "Вторник", "Среда", "Четверг", "Пятница", "Суббота"};
    private static final String[] RU_WEEKDAYS_SHORT = {"Вс", "Пн", "Вт", "Ср", "Чт", "Пт", "Сб"};
    private static final String[] RU_MONTHS = {"января", "февраля", "марта", "апреля", "мая", "июня", "июля", "августа", "сентября", "октября", "ноября", "декабря"};

    public static int weekday(String date) {
        return cal(date).get(Calendar.DAY_OF_WEEK) - 1;
    }

    public static int dayOfMonth(String date) {
        return Integer.parseInt(date.substring(8, 10));
    }

    public static String ruDay(String date) {
        Calendar c = cal(date);
        return RU_WEEKDAYS[c.get(Calendar.DAY_OF_WEEK) - 1] + ", " + c.get(Calendar.DAY_OF_MONTH)
                + " " + RU_MONTHS[c.get(Calendar.MONTH)];
    }

    public static String ruWeekdayShort(String date) {
        return RU_WEEKDAYS_SHORT[weekday(date)];
    }

    public static String mondayOf(String date) {
        return shift(date, -((weekday(date) + 6) % 7));
    }

    public static String ruWeekLabel(String date) {
        String start = mondayOf(date), end = shift(start, 6);
        Calendar a = cal(start), b = cal(end);
        if (a.get(Calendar.MONTH) == b.get(Calendar.MONTH)) {
            return a.get(Calendar.DAY_OF_MONTH) + "–" + b.get(Calendar.DAY_OF_MONTH) + " " + RU_MONTHS[a.get(Calendar.MONTH)];
        }
        return a.get(Calendar.DAY_OF_MONTH) + " " + RU_MONTHS[a.get(Calendar.MONTH)] + " – "
                + b.get(Calendar.DAY_OF_MONTH) + " " + RU_MONTHS[b.get(Calendar.MONTH)];
    }

    public static String human(String date) {
        Calendar c = cal(date);
        String[] days = {"Sun", "Mon", "Tue", "Wed", "Thu", "Fri", "Sat"};
        String[] months = {"Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"};
        return days[c.get(Calendar.DAY_OF_WEEK) - 1] + " " + c.get(Calendar.DAY_OF_MONTH) + " "
                + months[c.get(Calendar.MONTH)] + " " + c.get(Calendar.YEAR);
    }
}
