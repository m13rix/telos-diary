package com.telos.localoplog.it;

import com.telos.localoplog.core.GradeScale;
import java.util.Objects;

public final class GradeScaleTest {
    private static int checks;
    public static void main(String[] args) {
        check(4, GradeScale.band("4.50"));
        check(4, GradeScale.band("4,51"));
        check(5, GradeScale.band("4.52"));
        check(3, GradeScale.band("3.51"));
        check(4, GradeScale.band("3.52"));
        check(2, GradeScale.band("2.51"));
        check(3, GradeScale.band("2.52"));
        check(0, GradeScale.band("зачёт"));
        check(0, GradeScale.band("NaN"));
        check(0, GradeScale.band("10"));
        check("4.4", GradeScale.officialDisplay("4,4", 1));
        check("4.40", GradeScale.officialDisplay(4.4, 2));
        check("4.36", GradeScale.officialDisplay(4.36, 0));
        check("5.0", GradeScale.officialDisplay(5, 0));
        check("", GradeScale.officialDisplay(0, 0));
        check("", GradeScale.officialDisplay(5.1, 0));
        check("", GradeScale.officialDisplay(null, 0));
        GradeScale.Average known = new GradeScale.Average();
        known.add("4", GradeScale.weight(7), true);
        known.add("5", GradeScale.weight(13), true);
        check("4.65", known.displayedWithOfficial("4.7"));
        check("4.6", known.displayedWithOfficial("4.6"));
        check("4.71", known.displayedWithOfficial("4.71"));
        GradeScale.Average unknown = new GradeScale.Average();
        unknown.add("4", GradeScale.weight(1), false);
        unknown.add("5", GradeScale.weight(3), true);
        check("4.8", unknown.displayedWithOfficial("4.8"));
        check("4.75", unknown.displayedWithOfficial(null));
        GradeScale.Average average = new GradeScale.Average();
        average.add("н", GradeScale.weight(3));
        check("", average.displayed());
        average.add("4", GradeScale.weight("1,2"));
        average.add("5", GradeScale.weight("1.3"));
        check("4.52", average.displayed());
        check(5, GradeScale.band(average.displayed()));
        check("1", GradeScale.weight(0).toPlainString());
        check("1", GradeScale.weight(null).toPlainString());
        check("1.25", GradeScale.weight(1.25).toPlainString());
        GradeScale.Average pair = new GradeScale.Average();
        pair.add("4", GradeScale.weight(2));
        pair.add("5", GradeScale.weight(2));
        check("4.50", pair.displayed());
        check(4, GradeScale.band(pair.displayed()));
        System.out.println("GradeScaleTest: " + checks + " checks passed");
    }
    private static void check(Object expected, Object actual) {
        if (!Objects.equals(expected, actual)) throw new AssertionError(expected + " != " + actual);
        checks++;
    }
}
