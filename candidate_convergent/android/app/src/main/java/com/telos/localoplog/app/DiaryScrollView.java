package com.telos.localoplog.app;

import android.animation.ValueAnimator;
import android.content.Context;
import android.view.MotionEvent;
import android.view.View;
import android.view.ViewConfiguration;
import android.widget.ScrollView;

/** Elastic edges expressed as view transforms, shared by the live backdrop sampler. */
public final class DiaryScrollView extends ScrollView {
    private float lastY, startX, startY, pull;
    private boolean touching, pulling, stretchWhenContentFits;
    private ValueAnimator spring;
    private Runnable onStretch;

    public DiaryScrollView(Context context) {
        super(context);
        // Android's RenderNode-only edge stretch is invisible to software backdrop capture.
        // Own the equivalent physical pull instead, so the content and its blur share a transform.
        setOverScrollMode(OVER_SCROLL_NEVER);
    }
    public void setOnStretch(Runnable callback) { onStretch=callback; }
    void setStretchWhenContentFits(boolean enabled) { stretchWhenContentFits=enabled; }
    private int contentRange() {
        if (getChildCount()==0) return 0;
        View child=getChildAt(0);
        int margins=0;
        if (child.getLayoutParams() instanceof android.view.ViewGroup.MarginLayoutParams) {
            android.view.ViewGroup.MarginLayoutParams lp=(android.view.ViewGroup.MarginLayoutParams)child.getLayoutParams();
            margins=lp.topMargin+lp.bottomMargin;
        }
        // Match ScrollView's layout range, not canScrollVertically(): its scrollbar extent
        // excludes the padding we reserve for the fixed glass header/navigation.
        return Math.max(0,child.getHeight()+margins-(getHeight()-getPaddingTop()-getPaddingBottom()));
    }
    private void applyPull(float value) {
        pull=value;
        if (getChildCount()==0) return;
        View content=getChildAt(0);
        content.setPivotY(value>=0 ? 0 : content.getHeight());
        content.setTranslationY(value*0.65f);
        content.setScaleY(1f+Math.abs(value)/Math.max(1,getHeight())*0.18f);
        if (onStretch!=null) onStretch.run();
    }
    private void release() {
        if (spring!=null) spring.cancel();
        if (Math.abs(pull)<0.1f) { applyPull(0); return; }
        spring=ValueAnimator.ofFloat(pull,0);
        spring.setDuration(380);
        spring.setInterpolator(t -> t>=1 ? 1 : (float)(1-Math.exp(-7*t)*Math.cos(9*t)));
        spring.addUpdateListener(a -> applyPull((float)a.getAnimatedValue()));
        spring.start();
    }
    @Override public boolean onInterceptTouchEvent(MotionEvent event) {
        if (event.getActionMasked()==MotionEvent.ACTION_DOWN) {
            touching=true; pulling=false;
            if (spring!=null) spring.cancel();
            lastY=startY=event.getY(); startX=event.getX();
        } else if ((event.getActionMasked()==MotionEvent.ACTION_UP || event.getActionMasked()==MotionEvent.ACTION_CANCEL) && !pulling) {
            touching=false;
            if (pull != 0) release();
        }
        if (super.onInterceptTouchEvent(event)) return true;
        // Stock ScrollView will not take a drag from a clickable child if the page fits.
        // Settings still gives that gesture the same elastic feedback as a drag on the background.
        if (stretchWhenContentFits && event.getActionMasked()==MotionEvent.ACTION_MOVE
                && event.getPointerCount()==1 && getChildCount()>0 && contentRange()==0) {
            float travel = Math.abs(event.getY()-startY);
            if (travel > ViewConfiguration.get(getContext()).getScaledTouchSlop()
                    && travel > Math.abs(event.getX()-startX)) {
                getParent().requestDisallowInterceptTouchEvent(true);
                return true;
            }
        }
        return false;
    }
    @Override public boolean onTouchEvent(MotionEvent event) {
        switch (event.getActionMasked()) {
            case MotionEvent.ACTION_DOWN:
                touching=true; pulling=false;
                if (spring!=null) spring.cancel();
                lastY=startY=event.getY(); startX=event.getX();
                break;
            case MotionEvent.ACTION_MOVE:
                float dy=event.getY()-lastY;
                lastY=event.getY();
                float travel=event.getY()-startY;
                boolean vertical=Math.abs(travel)>ViewConfiguration.get(getContext()).getScaledTouchSlop()
                        && Math.abs(travel)>Math.abs(event.getX()-startX);
                boolean edge=(getScrollY()<=0 && dy>0) || (getScrollY()>=contentRange() && dy<0);
                if (vertical && (pulling || edge)) {
                    if (!pulling) {
                        pulling=true;
                        MotionEvent cancel=MotionEvent.obtain(event); cancel.setAction(MotionEvent.ACTION_CANCEL);
                        super.onTouchEvent(cancel); cancel.recycle();
                    }
                    getParent().requestDisallowInterceptTouchEvent(true);
                    float limit=Ui.dp(getContext(),100);
                    float resistance=0.42f/(1f+Math.abs(pull)/limit);
                    float next=Math.max(-limit,Math.min(limit,pull+dy*resistance));
                    if (pull!=0 && next*pull<=0) {
                        applyPull(0); pulling=false;
                        // Resume the ordinary drag without a stale native last-motion coordinate.
                        MotionEvent restart=MotionEvent.obtain(event); restart.setAction(MotionEvent.ACTION_DOWN);
                        super.onTouchEvent(restart); restart.recycle();
                    } else applyPull(next);
                    return true;
                }
                break;
            case MotionEvent.ACTION_UP:
            case MotionEvent.ACTION_CANCEL:
                touching=false;
                if (pulling) { pulling=false; release(); return true; }
                release();
                break;
        }
        return super.onTouchEvent(event);
    }
    @Override protected void onOverScrolled(int x,int y,boolean clampedX,boolean clampedY) {
        super.onOverScrolled(x,y,clampedX,clampedY);
        if (clampedY && !touching && pull==0 && contentRange()>0) {
            applyPull(Ui.dp(getContext(),y==0 ? 14 : -14));
            release();
        }
    }
    @Override protected void onDetachedFromWindow() {
        if (spring!=null) spring.cancel();
        onStretch=null;
        super.onDetachedFromWindow();
    }
}
