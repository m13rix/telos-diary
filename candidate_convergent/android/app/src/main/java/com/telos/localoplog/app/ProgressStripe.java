package com.telos.localoplog.app;

import android.animation.ValueAnimator;
import android.content.Context;
import android.graphics.Canvas;
import android.graphics.LinearGradient;
import android.graphics.Paint;
import android.graphics.Shader;
import android.os.Build;
import android.os.SystemClock;
import android.view.View;

/** The same sea-glass progress stripe as the hosted sign-in page. */
final class ProgressStripe extends View {
    private final Paint paint = new Paint(Paint.ANTI_ALIAS_FLAG);
    private final Shader tint;
    private final int rail;
    private final android.graphics.Matrix tintMatrix = new android.graphics.Matrix();
    private final boolean motion;

    ProgressStripe(Context context) {
        super(context);
        DiaryTheme theme = DiaryTheme.of(context);
        tint = new LinearGradient(0, 0, 1, 0, theme.tone(0xFF9DB9C2, 0xFF92959D),
                theme.tone(0xFF527991, 0xFFE2E3E8), Shader.TileMode.CLAMP);
        rail = theme.tone(0xFFDFE8EC, 0xFF3C3D43);
        motion = Build.VERSION.SDK_INT < 26 || ValueAnimator.areAnimatorsEnabled();
        setImportantForAccessibility(IMPORTANT_FOR_ACCESSIBILITY_NO);
    }

    @Override protected void onDraw(Canvas canvas) {
        float width = getWidth(), height = getHeight(), radius = height / 2f;
        paint.setShader(null); paint.setColor(rail);
        canvas.drawRoundRect(0, 0, width, height, radius, radius, paint);
        float segment = width * .44f;
        double time = SystemClock.uptimeMillis() % 2400L / 2400d;
        float offset = (width - segment) * (motion ? (float) (.5 - .5 * Math.cos(time * 2 * Math.PI)) : .5f);
        tintMatrix.setScale(segment, 1f); tintMatrix.postTranslate(offset, 0);
        tint.setLocalMatrix(tintMatrix); paint.setShader(tint);
        canvas.drawRoundRect(offset, 0, offset + segment, height, radius, radius, paint);
        if (motion && isShown()) postInvalidateOnAnimation();
    }
}
