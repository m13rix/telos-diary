package com.telos.localoplog.app;

import android.content.Context;
import android.content.res.Configuration;
import android.graphics.Color;
import android.view.View;
import android.view.Window;

/** The diary's two palettes. Warm paper by day; neutral graphite layers at night. */
final class DiaryTheme {
    private static final DiaryTheme LIGHT = new DiaryTheme(false), DARK = new DiaryTheme(true);
    final boolean dark;
    final int canvas, surface, raised, soft, inset, ink, muted, faint, tileInk, line, edge, ripple, action, onAction,
            accent, positive, positiveSoft, danger, dangerSoft, glassTint, paper, onPaper, onPaperMuted, onPaperAccent;

    private DiaryTheme(boolean dark) {
        this.dark = dark;
        canvas = tone(0xFFE7E5DE, 0xFF0F1012);
        surface = tone(Color.WHITE, 0xFF202124);
        raised = tone(0xFFFEFDFB, 0xFF2B2C30);
        soft = tone(0xFFF2F1EC, 0xFF333438);
        inset = tone(soft, 0xFF191A1D);
        ink = tone(0xFF171715, 0xFFF4F4F3);
        muted = tone(0xFF67685F, 0xFFB7B8BC);
        faint = tone(0xFF85857F, 0xFF9B9EA4);
        tileInk = tone(ink, muted);
        line = tone(0xFFE6E9EF, 0xFF43444A);
        edge = tone(0xBCFFFFFF, 0x657F818A);
        ripple = tone(0x18171715, 0x24FFFFFF);
        action = tone(0xFF171715, Color.WHITE);
        onAction = tone(Color.WHITE, 0xFF17181B);
        accent = tone(0xFF345DDB, Color.WHITE);
        positive = tone(0xFF315844, 0xFFDCE0DE);
        positiveSoft = tone(0xFFE7EFE6, 0xFF35373A);
        danger = tone(0xFF873F40, 0xFFF3B5AF);
        dangerSoft = tone(0xFFF7E9E6, 0xFF493031);
        glassTint = tone(0xFFFAF9F5, 0xFF26272B);
        paper = tone(0xFFFCFBF8, 0xFF121315);
        onPaper = tone(0xFF20252B, 0xFFF4F4F3);
        onPaperMuted = tone(0xFF565F66, 0xFFB7B8BC);
        onPaperAccent = tone(0xFF344A65, 0xFFE2E3E6);
    }

    static DiaryTheme of(Context context) {
        int mode = context.getResources().getConfiguration().uiMode & Configuration.UI_MODE_NIGHT_MASK;
        return mode == Configuration.UI_MODE_NIGHT_YES ? DARK : LIGHT;
    }

    int tone(int day, int night) { return dark ? night : day; }
    void window(Window window, int status, int navigation) {
        window.setStatusBarColor(status); window.setNavigationBarColor(navigation);
        window.getDecorView().setSystemUiVisibility(barFlags(window.getDecorView().getSystemUiVisibility()));
    }
    @SuppressWarnings("deprecation")
    int barFlags(int flags) {
        int light = View.SYSTEM_UI_FLAG_LIGHT_STATUS_BAR | View.SYSTEM_UI_FLAG_LIGHT_NAVIGATION_BAR;
        return dark ? flags & ~light : flags | View.SYSTEM_UI_FLAG_LIGHT_STATUS_BAR |
                (android.os.Build.VERSION.SDK_INT >= 26 ? View.SYSTEM_UI_FLAG_LIGHT_NAVIGATION_BAR : 0);
    }
}
