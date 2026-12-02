package com.telos.localoplog.app;

import android.content.Context;
import android.view.MotionEvent;
import android.view.VelocityTracker;
import android.view.ViewConfiguration;
import android.view.animation.PathInterpolator;
import android.widget.FrameLayout;

/** Claims horizontal drags before child click/scroll handlers, but leaves native edge Back alone. */
class HorizontalPagerFrame extends FrameLayout {
    interface Drag {
        boolean allowed(float x, float y);
        default boolean prefersVertical() { return false; }
        void move(float dx);
        void release(float dx, float speed, boolean commit);
    }
    private final Drag listener;
    private final float slop, edge;
    private final int maxSpeed;
    private VelocityTracker tracker;
    private float x0, y0, delta;
    private boolean dragging, vertical;

    HorizontalPagerFrame(Context context, Drag drag) {
        super(context);
        listener = drag;
        ViewConfiguration config = ViewConfiguration.get(context);
        slop = Math.max(config.getScaledTouchSlop(), Ui.dp(context, 9));
        maxSpeed = config.getScaledMaximumFlingVelocity();
        edge = Ui.dp(context, 25);
    }

    @Override public boolean dispatchTouchEvent(MotionEvent event) {
        int action = event.getActionMasked();
        if (action == MotionEvent.ACTION_DOWN) {
            reset();
            x0 = event.getX(); y0 = event.getY();
            if (x0 > edge && x0 < getWidth() - edge && listener.allowed(x0, y0)) {
                tracker = VelocityTracker.obtain(); tracker.addMovement(event);
            }
        } else if (tracker != null) {
            tracker.addMovement(event);
            if (action == MotionEvent.ACTION_MOVE && !vertical) {
                float dx = event.getX() - x0, dy = Math.abs(event.getY() - y0);
                // On Settings, leave shallow diagonals to the scroller rather than cancel a card's press.
                float horizontalRatio = listener.prefersVertical() ? 1.8f : 1.28f;
                if (!dragging && Math.abs(dx) > slop && Math.abs(dx) > horizontalRatio * dy) {
                    if (!listener.allowed(x0, y0)) reset();
                    else {
                        dragging = true;
                        MotionEvent cancel = MotionEvent.obtain(event); cancel.setAction(MotionEvent.ACTION_CANCEL);
                        super.dispatchTouchEvent(cancel); cancel.recycle();
                    }
                } else if (!dragging && dy > slop && dy >= Math.abs(dx) / horizontalRatio) vertical = true;
                if (dragging) {
                    delta = Math.copySign(Math.max(0, Math.abs(dx) - slop), dx);
                    listener.move(delta);
                    return true;
                }
            } else if (action == MotionEvent.ACTION_UP || action == MotionEvent.ACTION_CANCEL || action == MotionEvent.ACTION_POINTER_DOWN) {
                if (dragging) {
                    float speed = 0;
                    if (action == MotionEvent.ACTION_UP) {
                        tracker.computeCurrentVelocity(1000, maxSpeed); speed = tracker.getXVelocity();
                    }
                    boolean fling = Math.abs(delta) > Ui.dp(getContext(), 24) && Math.signum(speed) == Math.signum(delta)
                            && Math.abs(speed) > Ui.dp(getContext(), 560);
                    boolean commit = action == MotionEvent.ACTION_UP && (Math.abs(delta) > getWidth() * .28f || fling);
                    float distance = delta;
                    reset(); listener.release(distance, speed, commit);
                    return true;
                }
                reset();
            }
        }
        // Keep pure whitespace eligible. It should behave like the rest of the page, not like a dead strip.
        return super.dispatchTouchEvent(event) || action == MotionEvent.ACTION_DOWN && tracker != null;
    }

    @Override public void requestDisallowInterceptTouchEvent(boolean disallow) {
        // Unlike onInterceptTouchEvent, dispatchTouchEvent still sees drags a child already owns.
        if (disallow && !dragging) reset();
        super.requestDisallowInterceptTouchEvent(disallow);
    }

    private void reset() {
        if (tracker != null) tracker.recycle();
        tracker = null; dragging = vertical = false; delta = 0;
    }

    @Override protected void onDetachedFromWindow() { reset(); super.onDetachedFromWindow(); }

    static long settleDuration(float distance, float velocity, int width) {
        float fraction = Math.min(1, Math.abs(distance) / Math.max(1, width));
        float towards = velocity * Math.signum(distance);
        if (towards > width) return Math.round(Math.max(170f, Math.min(325f, 1600f * Math.abs(distance) / towards)));
        return Math.round(200 + 135 * fraction);
    }

    static PathInterpolator settleCurve(float distance, float velocity, long duration) {
        float slope = distance == 0 ? 0 : velocity * Math.signum(distance) * duration / (1000f * Math.abs(distance));
        return new PathInterpolator(.25f, Math.min(.7f, Math.max(.12f, slope * .25f)), .24f, 1f);
    }
}
