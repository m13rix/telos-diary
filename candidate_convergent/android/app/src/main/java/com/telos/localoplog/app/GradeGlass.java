package com.telos.localoplog.app;

import android.content.Context;
import android.content.res.ColorStateList;
import android.graphics.Color;
import android.graphics.drawable.GradientDrawable;
import android.graphics.drawable.LayerDrawable;
import android.graphics.drawable.RippleDrawable;

/** A small tinted lens: directional colour, a diffuse light reflection and a pale edge. */
final class GradeGlass {
    private static final GradeGlass NEUTRAL = new GradeGlass(0xFF51534C, 0xFFF4F3EE, 0xFFDEDED4);
    private static final GradeGlass ROSE = new GradeGlass(0xFF803843, 0xFFFBEFEB, 0xFFF1BFC5);
    private static final GradeGlass HONEY = new GradeGlass(0xFF6D4D18, 0xFFFFF6DE, 0xFFEED180);
    private static final GradeGlass BLUE = new GradeGlass(0xFF285578, 0xFFEEF6FC, 0xFFB5D6EE);
    private static final GradeGlass GREEN = new GradeGlass(0xFF2C624C, 0xFFEAF7EF, 0xFFA8DAC2);

    private static final GradeGlass NIGHT_NEUTRAL = new GradeGlass(0xFFDADCDE, 0xFF38393E, 0xFF27282C);
    private static final GradeGlass NIGHT_ROSE = new GradeGlass(0xFFFFCCD0, 0xFF493539, 0xFF342B2F);
    private static final GradeGlass NIGHT_HONEY = new GradeGlass(0xFFF9DCA0, 0xFF463C31, 0xFF332D28);
    private static final GradeGlass NIGHT_BLUE = new GradeGlass(0xFFC1E3FC, 0xFF333F50, 0xFF292F39);
    private static final GradeGlass NIGHT_GREEN = new GradeGlass(0xFFBAE8D0, 0xFF33433B, 0xFF282F2C);

    final int ink;
    private final int light, edge;

    private GradeGlass(int ink, int light, int edge) {
        this.ink = ink; this.light = light; this.edge = edge;
    }

    static GradeGlass forBand(DiaryTheme theme, int band) {
        switch (band) {
            case 5: return theme.dark ? NIGHT_GREEN : GREEN;
            case 4: return theme.dark ? NIGHT_BLUE : BLUE;
            case 3: return theme.dark ? NIGHT_HONEY : HONEY;
            case 2: case 1: return theme.dark ? NIGHT_ROSE : ROSE;
            default: return theme.dark ? NIGHT_NEUTRAL : NEUTRAL;
        }
    }

    RippleDrawable lens(Context c) {
        DiaryTheme theme = DiaryTheme.of(c);
        int radius = Ui.dp(c, 24);
        GradientDrawable color = new GradientDrawable(GradientDrawable.Orientation.TL_BR,
                new int[]{light, edge});
        color.setCornerRadius(radius);
        GradientDrawable reflection = new GradientDrawable(GradientDrawable.Orientation.TOP_BOTTOM,
                theme.dark ? new int[]{0x22DFE0E6, 0x08DFE0E6, 0x00DFE0E6}
                        : new int[]{0xC6FFFFFF, 0x1CFFFFFF, 0x00FFFFFF});
        reflection.setGradientType(GradientDrawable.RADIAL_GRADIENT);
        reflection.setGradientCenter(0.26f, 0.06f);
        reflection.setGradientRadius(Ui.dp(c, 31));
        reflection.setCornerRadius(radius);
        reflection.setStroke(Math.max(1, Ui.dp(c, 0.65f)), theme.tone(0xD5FFFFFF, Ui.alpha(ink, .26f)));
        return new RippleDrawable(ColorStateList.valueOf(Ui.alpha(ink, 0.13f)),
                new LayerDrawable(new android.graphics.drawable.Drawable[]{color, reflection}),
                Ui.rounded(c, Color.WHITE, 24));
    }
}
