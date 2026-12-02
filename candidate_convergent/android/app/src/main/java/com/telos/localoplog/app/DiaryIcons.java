package com.telos.localoplog.app;

import android.content.Context;
import android.graphics.Canvas;
import android.graphics.Paint;
import android.graphics.Path;
import android.view.View;

/** Small, monochrome subject glyphs, drawn on the same 24-unit optical grid. */
public final class DiaryIcons extends View {
    public static final String[] KEYS = {"book", "math", "language", "science", "atom", "globe", "history", "code", "art", "music", "sport", "geometry", "leaf"};
    private final Paint p = new Paint(Paint.ANTI_ALIAS_FLAG);
    private final String key;
    private final Path strokePath = new Path();
    private DiaryIcons(Context c, String key, int color) {
        super(c); this.key = key;
        p.setColor(color); p.setStyle(Paint.Style.STROKE); p.setStrokeWidth(1.65f);
        p.setStrokeCap(Paint.Cap.ROUND); p.setStrokeJoin(Paint.Join.ROUND);
        setImportantForAccessibility(IMPORTANT_FOR_ACCESSIBILITY_NO);
    }
    public static View view(Context c, String key, int dp, int color) {
        View v = new DiaryIcons(c, key, color);
        v.setLayoutParams(Ui.lp(Ui.dp(c, dp), Ui.dp(c, dp)));
        return v;
    }
    public static String label(String key, boolean ru) {
        String[] en = {"Book", "Mathematics", "Languages", "Chemistry", "Physics", "Geography", "History", "Computing", "Art", "Music", "Sport", "Geometry", "Biology"};
        String[] russian = {"Книга", "Математика", "Языки", "Химия", "Физика", "География", "История", "Информатика", "Искусство", "Музыка", "Спорт", "Геометрия", "Биология"};
        for (int i = 0; i < KEYS.length; i++) if (KEYS[i].equals(key)) return ru ? russian[i] : en[i];
        return ru ? "Книга" : "Book";
    }
    private void line(Canvas c, float... xy) {
        Path path = strokePath; path.reset(); path.moveTo(xy[0], xy[1]);
        for (int i=2; i<xy.length; i+=2) path.lineTo(xy[i],xy[i+1]);
        c.drawPath(path,p);
    }
    private void circle(Canvas c,float x,float y,float r) { c.drawCircle(x,y,r,p); }
    @Override protected void onDraw(Canvas c) {
        super.onDraw(c); c.save();
        float size = Math.min(getWidth(), getHeight());
        c.translate((getWidth()-size)/2f,(getHeight()-size)/2f); c.scale(size/24f,size/24f);
        switch (key) {
            case "math":
                c.drawRoundRect(5,2.5f,19,21.5f,2,2,p); c.drawRoundRect(8,6,16,10,0.5f,0.5f,p);
                line(c,8,14,10,14); line(c,14,14,16,14); line(c,8,18,10,18); line(c,14,18,16,18); break;
            case "language":
                line(c,3,5,14,5); line(c,8,3,8,5); line(c,12,5,10,10,7,13,3,15); line(c,5,8,8,12,12,14);
                line(c,13,21,17.5f,10,22,21); line(c,15,17,20,17); break;
            case "science":
                line(c,9,3,15,3); line(c,10,3,10,9,4,19,5,21,19,21,20,19,14,9,14,3);
                line(c,7,15,17,15); circle(c,11,18,0.5f); break;
            case "atom":
                c.drawOval(2,8,22,16,p); c.save(); c.rotate(60,12,12); c.drawOval(2,8,22,16,p); c.rotate(60,12,12); c.drawOval(2,8,22,16,p); c.restore(); circle(c,12,12,1); break;
            case "globe":
                circle(c,12,12,9); c.drawOval(8,3,16,21,p); line(c,3,12,21,12); break;
            case "history":
                circle(c,12,13,8); line(c,12,8,12,13,15,15); line(c,4,3,4,8,9,8); break;
            case "code":
                line(c,8,6,2,12,8,18); line(c,16,6,22,12,16,18); line(c,14,4,10,20); break;
            case "art":
                Path a = strokePath; a.reset(); a.moveTo(12,3); a.cubicTo(0,3,0,21,11,21); a.cubicTo(18,21,10,15,17,15); a.cubicTo(24,15,23,3,12,3); c.drawPath(a,p);
                circle(c,7,10,0.8f); circle(c,10,6.5f,0.8f); circle(c,15,7,0.8f); circle(c,18,10.5f,0.8f); break;
            case "music":
                line(c,9,17,9,5,20,3,20,15); line(c,9,8,20,6); c.drawOval(3,16,9,21,p); c.drawOval(14,14,20,19,p); break;
            case "sport":
                circle(c,16,4,2); line(c,9,7,14,8,17,12,21,12); line(c,14,8,11,14,15,17,14,22);
                line(c,11,14,7,18,3,18); line(c,9,7,6,11); break;
            case "geometry":
                // Right triangle and its actual right-angle corner, sharing both outer legs.
                line(c,5,4,5,20,21,20,5,4); line(c,5,15,10,15,10,20); break;
            case "leaf":
                Path l = strokePath; l.reset(); l.moveTo(20,3); l.cubicTo(20,12,21,21,10,20); l.cubicTo(-2,18,4,3,20,3); c.drawPath(l,p); line(c,3,22,15,10); break;
            default:
                Path b = strokePath; b.reset(); b.moveTo(12,5); b.cubicTo(9,3,5,3,2.5f,4); b.lineTo(2.5f,19); b.cubicTo(6,18,9,18,12,20); b.cubicTo(15,18,18,18,21.5f,19); b.lineTo(21.5f,4); b.cubicTo(18,3,15,3,12,5); b.lineTo(12,20); c.drawPath(b,p);
        }
        c.restore();
    }
}
