package com.telos.localoplog.core;

import java.math.BigDecimal;
import java.math.RoundingMode;

/** Weighted five-point marks; the same displayed precision drives the forecast colour. */
public final class GradeScale {
    private static final java.util.regex.Pattern DECIMAL = java.util.regex.Pattern.compile("[0-9]{1,9}([.][0-9]{1,8})?");
    private static final BigDecimal MAX = BigDecimal.valueOf(5);
    private static final BigDecimal CUTOFF = new BigDecimal("0.52");
    private GradeScale() {}

    private static BigDecimal decimal(Object value) {
        if (value == null) return null;
        String s = value.toString().trim().replace(',', '.');
        if (!DECIMAL.matcher(s).matches()) return null;
        return new BigDecimal(s);
    }

    public static BigDecimal weight(Object raw) {
        BigDecimal value = decimal(raw);
        return value != null && value.signum() > 0 ? value.stripTrailingZeros() : BigDecimal.ONE;
    }

    private static BigDecimal mark(String raw) {
        BigDecimal value = decimal(raw);
        return value != null && value.signum() > 0 && value.compareTo(MAX) <= 0 ? value : null;
    }

    /** An older payload might lack explicit precision. Infer it only from a meaningful extra digit. */
    public static String officialDisplay(Object raw, int precision) {
        BigDecimal number = raw == null ? null : mark(raw.toString());
        if (number == null) return "";
        int digits = precision == 1 || precision == 2 ? precision
                : Math.max(1, Math.min(2, number.stripTrailingZeros().scale()));
        return number.setScale(digits, RoundingMode.HALF_UP).toPlainString();
    }

    /** Colour band for a displayed average, or an exact numeric mark. Zero means neutral. */
    public static int band(String displayed) {
        BigDecimal number = mark(displayed);
        if (number == null) return 0;
        int base = number.intValue();
        boolean promote = number.subtract(BigDecimal.valueOf(base)).compareTo(CUTOFF) >= 0;
        return Math.max(1, Math.min(5, base + (promote ? 1 : 0)));
    }

    public static final class Average {
        private BigDecimal points = BigDecimal.ZERO;
        private BigDecimal weights = BigDecimal.ZERO;
        private int numericCount;
        private boolean completeWeights = true;

        public void add(String value, BigDecimal weight) { add(value, weight, false); }

        public void add(String value, BigDecimal weight, boolean supplied) {
            BigDecimal n = mark(value);
            if (n == null) return;
            points = points.add(n.multiply(weight));
            weights = weights.add(weight);
            numericCount++;
            completeWeights &= supplied;
        }

        /** Refine a one-decimal official value only with known weights and agreement at one digit. */
        public String displayedWithOfficial(String official) {
            if (official == null || official.isEmpty()) return displayed();
            BigDecimal reported = new BigDecimal(official);
            if (reported.scale() != 1 || !completeWeights || numericCount < 2) return official;
            BigDecimal estimate = points.divide(weights, 2, RoundingMode.HALF_UP);
            return estimate.compareTo(reported) != 0 && estimate.setScale(1, RoundingMode.HALF_UP).equals(reported)
                    ? estimate.toPlainString() : official;
        }

        public String displayed() {
            return weights.signum() == 0 ? "" : points.divide(weights, 2, RoundingMode.HALF_UP).toPlainString();
        }
    }
}
