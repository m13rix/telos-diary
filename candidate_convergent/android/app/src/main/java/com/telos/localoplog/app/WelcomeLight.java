package com.telos.localoplog.app;

import android.animation.ValueAnimator;
import android.content.Context;
import android.graphics.Canvas;
import android.graphics.LinearGradient;
import android.graphics.Paint;
import android.graphics.Shader;
import android.os.Build;
import android.provider.Settings;
import android.view.View;
import android.view.animation.LinearInterpolator;

/** A continuous light field shared by every onboarding page. */
final class WelcomeLight extends View {
    private final DiaryTheme theme;
    private static final long CYCLE = 27_000L;
    private final Paint paint = new Paint(Paint.DITHER_FLAG);
    private final Field field;
    private LinearGradient base, wash;
    private final android.graphics.Matrix driftMatrix = new android.graphics.Matrix();
    private float phase = .12f;
    private ValueAnimator drift;
    private java.lang.ref.WeakReference<View> lensOwner;
    private LensField lensField;

    WelcomeLight(Context c) {
        super(c);
        theme = DiaryTheme.of(c);
        setImportantForAccessibility(IMPORTANT_FOR_ACCESSIBILITY_NO);
        Field candidate = null;
        if (Build.VERSION.SDK_INT >= 33) {
            try { candidate = new Field(theme.dark); }
            catch (IllegalArgumentException ignored) { /* Older drivers use the continuous gradient. */ }
        }
        field = candidate;
    }

    @Override protected void onSizeChanged(int w, int h, int oldw, int oldh) {
        if (w == 0 || h == 0) return;
        if (field != null && Build.VERSION.SDK_INT >= 33) field.resize(w, h);
        base = new LinearGradient(0, h * .21f, w, h * .36f,
                theme.dark ? new int[]{0xFF386C70, 0xFF375472, 0xFF333B68}
                        : new int[]{0xFFB4CDCA, 0xFF9AB7CC, 0xFF7898B9},
                new float[]{0f, .50f, 1f}, Shader.TileMode.CLAMP);
        wash = new LinearGradient(0, h * .18f, 0, h * .64f,
                new int[]{Ui.alpha(theme.paper, 0f), Ui.alpha(theme.paper, .07f), Ui.alpha(theme.paper, .62f), theme.paper},
                new float[]{0f, .28f, .67f, 1f}, Shader.TileMode.CLAMP);
    }

    @Override protected void onDraw(Canvas canvas) {
        if (base == null) return;
        float angle = phase * (float)(2 * Math.PI);
        float x = (float)Math.sin(angle), y = (float)Math.cos(angle);
        if (field != null && Build.VERSION.SDK_INT >= 33 && canvas.isHardwareAccelerated()) {
            field.motion(x, y); draw(canvas, field.shader);
        } else {
            driftMatrix.setTranslate(getWidth() * .095f * x, getHeight() * .05f * y);
            base.setLocalMatrix(driftMatrix); draw(canvas, base); draw(canvas, wash);
        }
    }

    private void draw(Canvas canvas, Shader shader) {
        paint.setShader(shader);
        canvas.drawRect(0, 0, getWidth(), getHeight(), paint);
    }

    @android.annotation.TargetApi(33)
    private static final class Field {
        // Evaluate light from the slope of a slowly deforming surface. There are no separate
        // ellipses, masks, or moving edges to catch the eye. Both time components loop together.
        private static final String LIGHT = String.join("\n",
                "uniform float2 size;",
                "uniform float2 time;",
                "uniform float night;",
                "float3 lightAt(float2 xy) {",
                "  float2 uv = xy / size;",
                "  float x = uv.x; float y = uv.y;",
                "  float bend = 5.85*y + 2.7*x + .72*sin(3.4*x - 4.2*y + .33*time.x);",
                "  bend += .36*sin(6.6*y - 2.7*x + .53*time.y) + .22*time.y;",
                "  float crosslight = cos(4.6*x - 4.0*y + .52*sin(bend) + .29*time.x);",
                "  float sheen = pow(.5 + .5*cos(bend - 2.25 + .22*crosslight), 4.4);",
                "  float rim = pow(.5 + .5*sin(bend + .64*crosslight), 2.0);",
                "  float spectrum = x + .19*sin(4.8*y + 1.8*x + .47*time.x)",
                "                     - .12*cos(3.6*x - 5.1*y + .38*time.y) - .09;",
                // Mineral colours: sea glass, washed denim, slate, and a warm pearl reflection.
                "  float3 seaGlass = float3(0.70588, 0.80392, 0.79216);",
                "  float3 denim = float3(0.60392, 0.71765, 0.80000);",
                "  float3 slate = float3(0.47059, 0.59608, 0.72549);",
                "  float3 pearl = float3(0.93333, 0.91373, 0.87451);",
                // Colour belongs to the onboarding light field, not the controls in front of it.
                "  seaGlass = mix(seaGlass, float3(.145,.334,.35), night);",
                "  denim = mix(denim, float3(.16,.259,.365), night);",
                "  slate = mix(slate, float3(.146,.166,.32), night);",
                "  pearl = mix(pearl, float3(.32,.566,.646), night);",
                "  float3 veil = mix(seaGlass, denim, smoothstep(.04, .53, spectrum));",
                "  veil = mix(veil, slate, smoothstep(.49, 1.01, spectrum));",
                "  veil = mix(veil, veil * float3(.94,.95,.98), .30*rim);",
                "  veil = mix(veil, pearl, .61*sheen);",
                "  float3 crown = mix(float3(.72157,.79608,.82353), float3(.107,.188,.243), night);",
                "  veil = mix(veil, crown, .54*(1.-smoothstep(.012,.103,y)));",
                "  float paper = smoothstep(.22, .65, y + .037*sin(3.4*x - .28*time.x));",
                "  float3 base = mix(float3(.988235,.984314,.972549), float3(.070588,.07451,.082353), night);",
                "  float3 rgb = mix(veil, base, paper);",
                "  return rgb;",
                "}");
        final android.graphics.RuntimeShader shader = new android.graphics.RuntimeShader(LIGHT
                + "\nhalf4 main(float2 p) { return half4(half3(lightAt(p)), 1.0); }");
        Field(boolean dark) { shader.setFloatUniform("night", dark ? 1f : 0f); }
        void resize(int w, int h) { shader.setFloatUniform("size", w, h); }
        void motion(float x, float y) { shader.setFloatUniform("time", x, y); }
    }

    @android.annotation.TargetApi(33)
    private static final class LensField {
        final android.graphics.RuntimeShader shader = new android.graphics.RuntimeShader(Field.LIGHT + String.join("\n",
                "", "uniform float2 origin;", "uniform float2 pane;", "uniform float unit;",
                "half4 main(float2 p) {",
                "  float2 center = .5*pane;",
                "  float2 t = (p-center)/center;",
                "  float edge = smoothstep(.38, 1.06, length(t));",
                "  float2 sampleAt = p + origin + (p-center)*.31*edge + unit*float2(5.,-6.);",
                "  float2 dx = float2(9.*unit,0.); float2 dy = dx.yx;",
                "  float3 fog = .36*lightAt(sampleAt);",
                "  fog += .16*(lightAt(sampleAt-dx)+lightAt(sampleAt+dx)+lightAt(sampleAt-dy)+lightAt(sampleAt+dy));",
                "  float luminosity = dot(fog,float3(.2126,.7152,.0722));",
                "  fog = mix(float3(luminosity),fog,1.14);",
                "  float rim = .16*edge + .23*(1.-smoothstep(-1.,.05,t.y));",
                "  float3 reflection = mix(float3(.99,1.,1.), float3(.43,.58,.67), night);",
                "  return half4(half3(clamp(mix(fog,reflection,mix(.20,.07,night)+rim),0.,1.)),1.);",
                "}"));
        LensField(boolean dark) { shader.setFloatUniform("night", dark ? 1f : 0f); }
    }

    /** Sample the same moving light in screen coordinates, then refract and soften it locally. */
    android.graphics.drawable.Drawable glassBack(View owner) {
        lensOwner = new java.lang.ref.WeakReference<>(owner);
        if (lensField == null && Build.VERSION.SDK_INT >= 33) {
            try { lensField = new LensField(theme.dark); }
            catch (IllegalArgumentException ignored) { /* Translucent fallback remains readable. */ }
        }
        return new android.graphics.drawable.Drawable() {
            final Paint glassPaint = new Paint(Paint.ANTI_ALIAS_FLAG);
            final int[] lightAt = new int[2], ownerAt = new int[2];
            final float unit = getResources().getDisplayMetrics().density;
            @Override public void draw(Canvas canvas) {
                android.graphics.Rect b = getBounds();
                float r = Math.min(b.height() * .5f, 24 * unit);
                canvas.save(); canvas.translate(b.left, b.top);
                glassPaint.setStyle(Paint.Style.FILL); glassPaint.setColor(theme.tone(0x55FFFFFF, 0x88696D79));
                if (Build.VERSION.SDK_INT >= 33 && lensField != null && canvas.isHardwareAccelerated()
                        && getWidth() > 0 && getHeight() > 0 && !b.isEmpty()) {
                    getLocationInWindow(lightAt); owner.getLocationInWindow(ownerAt);
                    float angle = phase * (float)(2 * Math.PI);
                    android.graphics.RuntimeShader shader = lensField.shader;
                    shader.setFloatUniform("size", getWidth(), getHeight());
                    shader.setFloatUniform("time", (float)Math.sin(angle), (float)Math.cos(angle));
                    shader.setFloatUniform("origin", ownerAt[0] - lightAt[0] + b.left, ownerAt[1] - lightAt[1] + b.top);
                    shader.setFloatUniform("pane", b.width(), b.height()); shader.setFloatUniform("unit", unit);
                    glassPaint.setColor(0xFFFFFFFF); glassPaint.setShader(shader);
                }
                canvas.drawRoundRect(0, 0, b.width(), b.height(), r, r, glassPaint);
                glassPaint.setShader(null); glassPaint.setStyle(Paint.Style.STROKE);
                glassPaint.setColor(theme.tone(0xAEFFFFFF, 0xAA777B88)); glassPaint.setStrokeWidth(.8f * unit);
                float inset = .4f * unit;
                canvas.drawRoundRect(inset, inset, b.width()-inset, b.height()-inset, r-inset, r-inset, glassPaint);
                canvas.restore();
            }
            @Override public void setAlpha(int alpha) { }
            @Override public void setColorFilter(android.graphics.ColorFilter colorFilter) { }
            @Override public int getOpacity() { return android.graphics.PixelFormat.TRANSLUCENT; }
        };
    }

    void start() {
        if (drift != null || Settings.Global.getFloat(getContext().getContentResolver(), Settings.Global.ANIMATOR_DURATION_SCALE, 1f) <= 0f) return;
        ValueAnimator a = ValueAnimator.ofFloat(0, 1);
        drift = a;
        a.setDuration(CYCLE); a.setInterpolator(new LinearInterpolator()); a.setRepeatCount(ValueAnimator.INFINITE);
        a.addUpdateListener(value -> {
            phase = (float)value.getAnimatedValue(); invalidate();
            View owner = lensOwner == null ? null : lensOwner.get();
            if (owner != null && owner.isShown()) owner.invalidate();
        });
        long offset = (long)(phase * CYCLE);
        a.start(); a.setCurrentPlayTime(offset);
    }

    void stop() { if (drift != null) { drift.cancel(); drift = null; } }
    @Override protected void onDetachedFromWindow() { stop(); super.onDetachedFromWindow(); }
}
