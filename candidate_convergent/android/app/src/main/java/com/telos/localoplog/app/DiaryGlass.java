package com.telos.localoplog.app;

import android.content.Context;
import android.graphics.Bitmap;
import android.graphics.Canvas;
import android.graphics.Color;
import android.graphics.LinearGradient;
import android.graphics.Paint;
import android.graphics.Rect;
import android.graphics.Shader;
import android.view.View;
import android.view.ViewTreeObserver;

/**
 * A real sampled backdrop, not a translucent rectangle. The header's Gaussian sampling radius
 * varies continuously with Y: sharp at its lower edge, fully frosted behind the controls.
 * Only the bounded visible surface is captured, at quarter resolution, and only on content changes.
 * Three separable variable-radius box passes approximate a Gaussian without shader sampling aliases.
 * The source is the timeline CONTENT, not ScrollView's clipped viewport: scrolled coordinates come
 * from getLocationOnScreen, so the backdrop remains live and continuous beneath the fixed controls.
 */
public final class DiaryGlass extends View {
    private static int captureDepth;
    private static final float SCALE = 0.25f;
    private final View source;
    private final DiaryTheme theme;
    private final boolean progressive;
    private final float tint;
    private final Paint paint = new Paint(Paint.ANTI_ALIAS_FLAG | Paint.FILTER_BITMAP_FLAG);
    private final int[] sourcePosition = new int[2], position = new int[2];
    private final Rect bounds = new Rect();
    private Bitmap backdrop, softwareBlur;
    private Canvas capture;
    private int[] pixels, scratch, prefix, radii;
    private boolean dirty = true, softwareDirty = true;
    private final ViewTreeObserver.OnScrollChangedListener scroll = this::refresh;
    private final ViewTreeObserver.OnGlobalLayoutListener layout = this::refresh;

    public DiaryGlass(Context c, View source, boolean progressive, float tint) {
        super(c);
        this.source = source; this.theme = DiaryTheme.of(c); this.progressive = progressive; this.tint = tint;
        setImportantForAccessibility(IMPORTANT_FOR_ACCESSIBILITY_NO);
        setWillNotDraw(false);
    }

    public void refresh() { dirty = true; postInvalidateOnAnimation(); }

    @Override protected void onAttachedToWindow() {
        super.onAttachedToWindow();
        source.getViewTreeObserver().addOnScrollChangedListener(scroll);
        source.getViewTreeObserver().addOnGlobalLayoutListener(layout);
        refresh();
    }
    @Override protected void onDetachedFromWindow() {
        if (source.getViewTreeObserver().isAlive()) {
            source.getViewTreeObserver().removeOnScrollChangedListener(scroll);
            source.getViewTreeObserver().removeOnGlobalLayoutListener(layout);
        }
        paint.setShader(null);
        backdrop = softwareBlur = null; capture = null; pixels = scratch = prefix = radii = null;
        super.onDetachedFromWindow();
    }
    @Override protected void onSizeChanged(int w, int h, int oldw, int oldh) { refresh(); }

    private void captureBackdrop() {
        int w = Math.max(1, Math.round(getWidth() * SCALE)), h = Math.max(1, Math.round(getHeight() * SCALE));
        if (backdrop == null || backdrop.getWidth() != w || backdrop.getHeight() != h) {
            backdrop = Bitmap.createBitmap(w, h, Bitmap.Config.ARGB_8888);
            capture = new Canvas(backdrop);
            softwareBlur = null; pixels = scratch = prefix = radii = null;
        }
        backdrop.eraseColor(theme.canvas);
        source.getLocationOnScreen(sourcePosition); getLocationOnScreen(position);
        capture.save();
        capture.scale(SCALE, SCALE);
        capture.translate(sourcePosition[0] - position[0], sourcePosition[1] - position[1]);
        // The elastic edge animation scales the timeline itself, not a private RenderNode.
        capture.scale(source.getScaleX(), source.getScaleY());
        captureDepth++;
        try { source.draw(capture); }
        finally { captureDepth--; capture.restore(); }
        dirty = false; softwareDirty = true;
    }

    @Override protected void onDraw(Canvas canvas) {
        if (getWidth() == 0 || getHeight() == 0) return;
        if (captureDepth == 0 && (dirty || backdrop == null)) captureBackdrop();
        if (backdrop == null) { canvas.drawColor(theme.tone(0xB3F6F5EF, 0xB326272B)); return; }
        bounds.set(0, 0, getWidth(), getHeight());
        drawSoftware(canvas);
    }

    private int radius(int y, int h) {
        float strength = progressive ? Math.max(0, Math.min(1, (h-y)/(Ui.dp(getContext(),100)*SCALE))) : 1;
        strength = strength*strength*(3-2*strength);
        return Math.round(Ui.dp(getContext(), progressive ? 13 : 10)*SCALE*strength);
    }

    /** Three separable box passes approximate a Gaussian, with the same varying radius per row. */
    private void drawSoftware(Canvas canvas) {
        int w=backdrop.getWidth(), h=backdrop.getHeight();
        if (softwareBlur == null) {
            softwareBlur=Bitmap.createBitmap(w,h,Bitmap.Config.ARGB_8888);
            pixels=new int[w*h]; scratch=new int[w*h]; prefix=new int[(Math.max(w,h)+1)*3];
            radii=new int[h];
            for (int y=0;y<h;y++) radii[y]=radius(y,h);
            softwareDirty=true;
        }
        if (softwareDirty) {
            backdrop.getPixels(pixels,0,w,0,0,w,h);
            DiaryBlur.apply(pixels, w, h, radii, scratch, prefix);
            softwareBlur.setPixels(pixels,0,w,0,0,w,h); softwareDirty=false;
        }
        canvas.drawBitmap(softwareBlur,null,bounds,paint);
        int color=Ui.alpha(theme.glassTint, tint);
        paint.setShader(progressive ? new LinearGradient(0,Math.max(0,getHeight()-Ui.dp(getContext(),100)),0,getHeight(),color,Color.TRANSPARENT,Shader.TileMode.CLAMP) : null);
        if (!progressive) paint.setColor(color);
        canvas.drawRect(bounds,paint);
        paint.setShader(null); paint.setColor(Color.BLACK);
    }
}
