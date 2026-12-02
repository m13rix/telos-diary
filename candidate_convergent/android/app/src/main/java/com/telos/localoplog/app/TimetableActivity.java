package com.telos.localoplog.app;

import android.animation.Animator;
import android.animation.AnimatorListenerAdapter;
import android.animation.ValueAnimator;
import android.app.Dialog;
import android.content.Intent;
import android.graphics.Color;
import android.graphics.Typeface;
import android.graphics.drawable.ColorDrawable;
import android.os.Build;
import android.os.Bundle;
import android.os.Handler;
import android.os.Looper;
import android.provider.Settings;
import android.text.Editable;
import android.text.InputType;
import android.text.TextWatcher;
import android.view.Gravity;
import android.view.HapticFeedbackConstants;
import android.view.MotionEvent;
import android.view.View;
import android.view.ViewGroup;
import android.view.WindowManager;
import android.view.animation.PathInterpolator;
import android.widget.EditText;
import android.widget.FrameLayout;
import android.widget.LinearLayout;
import android.widget.ScrollView;
import android.widget.TextView;
import android.widget.TimePicker;

import com.telos.localoplog.core.Dates;
import com.telos.localoplog.core.Engine;
import com.telos.localoplog.core.Json;
import com.telos.localoplog.core.Net;
import com.telos.localoplog.app.TimetableDraft.Lesson;

import java.text.SimpleDateFormat;
import java.util.ArrayList;
import java.util.Calendar;
import java.util.LinkedHashMap;
import java.util.List;
import java.util.Locale;
import java.util.Map;
import java.util.concurrent.ExecutorService;
import java.util.concurrent.Executors;

/** The diary's editing mode. All gestures modify a local, restorable transaction until Save. */
public final class TimetableActivity extends ThemedActivity {
    private final ExecutorService io=Executors.newSingleThreadExecutor();
    private final Handler main=new Handler(Looper.getMainLooper());
    private final Map<String,Row> rows=new LinkedHashMap<>();
    private final List<String> undo=new ArrayList<>();
    private final List<Dialog> dialogs=new ArrayList<>();
    private final PathInterpolator ease=new PathInterpolator(0.2f,0f,0f,1f);
    private Prefs prefs;
    private DiaryPreferences presentation;
    private TimetableDraft draft;
    private String date;
    private boolean saving, loading, recurring, removedOpen, conflict, destroyed, settling;
    private int loadGeneration, layoutGeneration;
    private FrameLayout root, rowsFrame;
    private LinearLayout content, rowsBox, weekStrip, removedBox;
    private View placeholder, undoButton, addButton, backButton;
    private TextView monthLabel, saveButton, scopeLabel, errorText, removedToggle, emptyText;
    private DiaryScrollView scroll;
    private DiaryGlass headerGlass, dockGlass;
    private Lesson editing;
    private boolean editingNew;
    private Dialog editorDialog;
    private FrameLayout editorGlyph;
    private Row dragRow;
    private int dragFrom,dragTarget;
    private float dragRawY,dragOffset;
    private final Runnable edgeScroll=new Runnable() {
        @Override public void run() {
            if(dragRow==null || destroyed)return;
            int[] location=new int[2];scroll.getLocationOnScreen(location);
            float top=location[1]+scroll.getPaddingTop()+dp(30);
            float bottom=location[1]+scroll.getHeight()-scroll.getPaddingBottom()-dp(25);
            int delta=0;
            if(dragRawY<top)delta=-Math.min(dp(16),Math.max(dp(2),Math.round((top-dragRawY)*0.16f)));
            else if(dragRawY>bottom)delta=Math.min(dp(16),Math.max(dp(2),Math.round((dragRawY-bottom)*0.16f)));
            if(delta!=0){scroll.scrollBy(0,delta);positionDrag();}
            main.postDelayed(this,16);
        }
    };

    @Override protected void onCreate(Bundle state) {
        super.onCreate(state);
        prefs=new Prefs(this);presentation=new DiaryPreferences(this);
        if(!prefs.signedIn()){finish();return;}
        date=getIntent().getStringExtra("date");
        if(!Dates.valid(date))date=prefs.lastDate();
        if(!Dates.valid(date))date=Dates.today();
        if(state!=null && Dates.valid(state.getString("date")))date=state.getString("date");
        if(Dates.weekday(date)==0)date=Dates.shift(date,1);
        if(state!=null && state.containsKey("draft")) {
            draft=TimetableDraft.restore(state.getString("draft"));date=draft.date;
            recurring=state.getBoolean("recurring");removedOpen=state.getBoolean("removedOpen");
            conflict=state.getBoolean("conflict");
            ArrayList<String> history=state.getStringArrayList("undo");if(history!=null)undo.addAll(history);
            if(state.containsKey("editing")) {
                editing=Lesson.fromMap(Json.obj(Json.parse(state.getString("editing"))));editingNew=state.getBoolean("editingNew");
            }
        }
        setContentView(shell());
        if(draft==null)load(); else {
            reconcile(false);updateChrome();
            if(editing!=null)main.post(() -> showLessonEditor(editing,editingNew));
            if(conflict)showError(tr("The schedule has a newer version. Your draft is still here.","В расписании есть новая версия. Ваш черновик сохранён."));
        }
    }
    @Override protected void onSaveInstanceState(Bundle out) {
        cancelDrag();
        super.onSaveInstanceState(out);
        out.putString("date",date);
        if(draft!=null)out.putString("draft",draft.serialize());
        out.putBoolean("recurring",recurring);out.putBoolean("removedOpen",removedOpen);out.putBoolean("conflict",conflict);
        out.putStringArrayList("undo",new ArrayList<>(undo));
        if(editing!=null){out.putString("editing",Json.write(editing.toMap()));out.putBoolean("editingNew",editingNew);}
    }
    @Override protected void onStop(){cancelDrag();super.onStop();}
    @Override protected void onDestroy(){
        destroyed=true;main.removeCallbacksAndMessages(null);
        for(Dialog dialog:new ArrayList<>(dialogs))dialog.dismiss();
        for(Row row:rows.values()){row.view.animate().cancel();row.card.animate().cancel();}
        io.shutdown();super.onDestroy();
    }
    private int dp(float n){return Ui.dp(this,n);}
    private String tr(String en,String ru){return presentation.tr(en,ru);}
    private boolean motion(){return Settings.Global.getFloat(getContentResolver(),Settings.Global.ANIMATOR_DURATION_SCALE,1f)>0;}
    private void haptic(View v,boolean strong){v.performHapticFeedback(strong?HapticFeedbackConstants.LONG_PRESS:HapticFeedbackConstants.CLOCK_TICK);}
    private TextView text(String value,float size,int color,int weight){
        TextView t=Ui.text(this,value,size,color,weight);
        if(Build.VERSION.SDK_INT>=28)t.setTypeface(Typeface.create(Ui.font(this),weight,false));return t;
    }
    private android.graphics.drawable.Drawable ripple(int fill,float radius){
        return new android.graphics.drawable.RippleDrawable(android.content.res.ColorStateList.valueOf(theme.tone(0x18171715, 0x24FFFFFF)),
                Ui.rounded(this,fill,radius),Ui.rounded(this,Color.WHITE,radius));
    }
    private android.graphics.drawable.Drawable glassPill(float radius){
        android.graphics.drawable.GradientDrawable d=new android.graphics.drawable.GradientDrawable(
                android.graphics.drawable.GradientDrawable.Orientation.TL_BR,new int[]{theme.tone(0xE6FFFFFF, 0xD9393A3E),theme.tone(0x99FFFFFF, 0xB0242528)});
        d.setCornerRadius(dp(radius));d.setStroke(Math.max(1,dp(0.75f)),theme.tone(0xCFFFFFFF, 0x90656870));
        return new android.graphics.drawable.RippleDrawable(android.content.res.ColorStateList.valueOf(theme.tone(0x16171715, 0x24FFFFFF)),d,Ui.rounded(this,Color.WHITE,radius));
    }
    private View iconButton(int icon,String label,int fg,int bg,int size,View.OnClickListener action){
        View v=Ui.iconButton(this,icon,label,fg,size,w->{haptic(w,false);action.onClick(w);});
        v.setBackground(ripple(bg,size/2f));if(Build.VERSION.SDK_INT>=26)v.setTooltipText(label);return v;
    }
    private TextView button(String label,boolean primary,View.OnClickListener action){
        TextView t=text(label,13,primary?theme.onAction:theme.ink,Ui.MEDIUM);t.setGravity(Gravity.CENTER);
        t.setMinimumHeight(dp(48));Ui.pad(t,this,16,12,16,12);t.setBackground(ripple(primary?theme.action:theme.soft,26));
        t.setFocusable(true);t.setOnClickListener(v->{haptic(v,false);action.onClick(v);});return t;
    }
    private void refreshGlass(){if(headerGlass!=null)headerGlass.refresh();if(dockGlass!=null)dockGlass.refresh();}

    private View shell(){
        theme.window(getWindow(),theme.canvas,theme.canvas);
        root=new FrameLayout(this);root.setBackgroundColor(theme.canvas);
        scroll=new DiaryScrollView(this);scroll.setOnStretch(this::refreshGlass);
        scroll.setFillViewport(true);scroll.setClipToPadding(false);scroll.setVerticalScrollBarEnabled(false);
        scroll.setPadding(dp(16),dp(150),dp(16),dp(112));
        content=Ui.column(this);content.setClipChildren(false);content.setClipToPadding(false);
        errorText=text("",12,theme.danger,Ui.NORMAL);Ui.pad(errorText,this,12,12,12,12);
        errorText.setBackground(Ui.rounded(this,theme.dangerSoft,18));errorText.setVisibility(View.GONE);content.addView(errorText);
        rowsFrame=new FrameLayout(this);rowsFrame.setClipChildren(false);rowsFrame.setClipToPadding(false);
        rowsBox=Ui.column(this);rowsBox.setClipChildren(false);rowsBox.setClipToPadding(false);
        rowsFrame.addView(rowsBox,new FrameLayout.LayoutParams(-1,-2));
        placeholder=new View(this);
        android.graphics.drawable.GradientDrawable ghost=Ui.rounded(this,theme.tone(0x33FFFFFF, 0x2636393D),26);ghost.setStroke(dp(1.5f),theme.tone(0xFFC6C4B9, 0xFF51535B),dp(5),dp(5));
        placeholder.setBackground(ghost);placeholder.setVisibility(View.GONE);
        FrameLayout.LayoutParams ghostLp=new FrameLayout.LayoutParams(-1,dp(112));ghostLp.leftMargin=dp(54);
        rowsFrame.addView(placeholder,0,ghostLp);content.addView(rowsFrame);
        emptyText=text(tr("Loading schedule…","Загружаем расписание…"),16,theme.faint,Ui.NORMAL);
        emptyText.setGravity(Gravity.CENTER);Ui.pad(emptyText,this,22,35,22,35);
        emptyText.setBackground(Ui.rounded(this,theme.tone(0xBFFFFFFF, 0xEA27282B),26));content.addView(emptyText);
        removedToggle=text("",12,theme.faint,Ui.MEDIUM);removedToggle.setMinHeight(dp(44));removedToggle.setGravity(Gravity.CENTER);
        removedToggle.setOnClickListener(v->{haptic(v,false);removedOpen=!removedOpen;renderRemoved();refreshGlass();});
        content.addView(removedToggle);removedBox=Ui.column(this);content.addView(removedBox);
        TextView add=button(tr("+  Add lesson","+  Добавить урок"),false,v->addLesson());
        add.setBackground(Ui.stroked(this,Color.TRANSPARENT,theme.tone(0xFFC9C6BB, 0xFF51535B),26,1));
        LinearLayout.LayoutParams addLp=Ui.lp(-1,-2);addLp.setMargins(dp(54),dp(8),0,dp(12));content.addView(add,addLp);
        TextView hint=text(tr("Drag the handle to reorder. Homework stays with its lesson.","Перетаскивайте за точки. Задания останутся у своих уроков."),10,theme.faint,Ui.NORMAL);
        hint.setGravity(Gravity.CENTER);Ui.pad(hint,this,14,3,14,10);content.addView(hint);
        scroll.addView(content);root.addView(scroll,new FrameLayout.LayoutParams(-1,-1));
        headerGlass=new DiaryGlass(this,content,true,0.32f);root.addView(headerGlass,new FrameLayout.LayoutParams(-1,dp(150),Gravity.TOP));
        LinearLayout chrome=Ui.column(this),header=Ui.row(this);Ui.pad(header,this,16,10,16,8);
        TextView title=text(tr("Schedule","Расписание"),30,theme.ink,Ui.NORMAL);title.setLetterSpacing(-0.045f);title.setSingleLine(true);
        if(Build.VERSION.SDK_INT>=26)title.setAutoSizeTextTypeUniformWithConfiguration(22,30,1,android.util.TypedValue.COMPLEX_UNIT_SP);
        header.addView(title,Ui.lp(0,-2,1));
        LinearLayout month=Ui.row(this);month.setGravity(Gravity.CENTER);Ui.pad(month,this,14,0,14,0);month.setBackground(glassPill(30));
        month.addView(Ui.icon(this,R.drawable.ic_calendar_days,17,theme.ink));monthLabel=text("",13,theme.ink,Ui.MEDIUM);Ui.pad(monthLabel,this,7,0,0,0);month.addView(monthLabel);
        month.setFocusable(true);month.setOnClickListener(v->{haptic(v,false);showCalendar();});header.addView(month,Ui.lp(-2,dp(48)));
        undoButton=iconButton(R.drawable.ic_undo_2,tr("Undo last change","Отменить последнее изменение"),theme.onAction,theme.action,48,v->undo());
        LinearLayout.LayoutParams undoLp=Ui.lp(dp(48),dp(48));undoLp.leftMargin=dp(10);header.addView(undoButton,undoLp);chrome.addView(header);
        weekStrip=Ui.row(this);weekStrip.setPadding(dp(13),0,dp(13),dp(12));chrome.addView(weekStrip);
        root.addView(chrome,new FrameLayout.LayoutParams(-1,-2,Gravity.TOP));
        chrome.addOnLayoutChangeListener((v,l,t,r,b,ol,ot,or,ob)->{
            int height=b-t;
            if(scroll.getPaddingTop()!=height)scroll.setPadding(dp(16),height,dp(16),dp(112));
            if(headerGlass.getLayoutParams().height!=height){headerGlass.getLayoutParams().height=height;headerGlass.requestLayout();}refreshGlass();
        });
        LinearLayout dock=Ui.row(this);Ui.pad(dock,this,7,7,7,7);dock.setGravity(Gravity.CENTER);
        backButton=iconButton(R.drawable.ic_chevron_left,tr("Back to diary","Вернуться в дневник"),theme.ink,Color.TRANSPARENT,44,v->confirmDiscard(null));dock.addView(backButton);
        addButton=iconButton(R.drawable.ic_plus,tr("Add lesson","Добавить урок"),theme.ink,Color.TRANSPARENT,44,v->addLesson());dock.addView(addButton);
        LinearLayout scope=Ui.row(this);scope.setGravity(Gravity.CENTER);Ui.pad(scope,this,8,0,8,0);scope.setBackground(ripple(Color.TRANSPARENT,25));
        scopeLabel=text("",11,theme.ink,Ui.MEDIUM);scopeLabel.setGravity(Gravity.CENTER);scopeLabel.setMaxLines(2);scope.addView(scopeLabel,Ui.lp(0,-2,1));
        scope.addView(Ui.icon(this,R.drawable.ic_chevron_down,14,theme.faint));scope.setMinimumHeight(dp(48));
        scope.setFocusable(true);scope.setContentDescription(tr("Choose save scope","Выбрать область сохранения"));
        scope.setOnClickListener(v->{haptic(v,false);if(!saving && draft!=null)showScope();});dock.addView(scope,Ui.lp(0,-1,1));
        saveButton=button(tr("Save","Сохранить"),true,v->requestSave());dock.addView(saveButton,Ui.lp(dp(106),dp(50)));
        FrameLayout navigation=new FrameLayout(this);navigation.setBackground(Ui.rounded(this,theme.surface,36));navigation.setClipToOutline(true);navigation.setElevation(dp(8));
        navigation.setForeground(Ui.stroked(this,Color.TRANSPARENT,theme.tone(0xBCFFFFFF, 0x80676A74),36,0.75f));
        dockGlass=new DiaryGlass(this,content,false,0.55f);navigation.addView(dockGlass,new FrameLayout.LayoutParams(-1,-1));navigation.addView(dock,new FrameLayout.LayoutParams(-1,-1));
        FrameLayout.LayoutParams navLp=new FrameLayout.LayoutParams(-1,dp(64),Gravity.BOTTOM);navLp.setMargins(dp(16),0,dp(16),dp(16));root.addView(navigation,navLp);
        updateChrome();return root;
    }
    private String fullDate(String day){return new SimpleDateFormat("EEEE, d MMMM",presentation.locale()).format(Dates.cal(day).getTime());}
    private String weekday(){return new SimpleDateFormat("EEEE",presentation.locale()).format(Dates.cal(date).getTime());}
    private String recurringLabel(){
        if(!presentation.ru())return "Every "+weekday();
        String[] ru={"Каждое воскресенье","Каждый понедельник","Каждый вторник","Каждую среду","Каждый четверг","Каждую пятницу","Каждую субботу"};return ru[Dates.weekday(date)];
    }
    private void updateChrome(){
        monthLabel.setText(new SimpleDateFormat("LLL yyyy",presentation.locale()).format(Dates.cal(date).getTime()));
        ((View)monthLabel.getParent()).setContentDescription(tr("Choose date, ","Выбрать дату, ")+fullDate(date));
        weekStrip.removeAllViews();String monday=Dates.mondayOf(date);
        for(int i=0;i<6;i++){
            String day=Dates.shift(monday,i);boolean active=day.equals(date);
            LinearLayout cell=Ui.column(this);cell.setGravity(Gravity.CENTER);Ui.pad(cell,this,0,11,0,11);cell.setMinimumHeight(dp(72));
            cell.setBackground(active?ripple(theme.tone(0xF2171715, theme.action),32):glassPill(32));cell.setSelected(active);cell.setFocusable(true);cell.setContentDescription(fullDate(day));
            TextView dow=text(new SimpleDateFormat("EEE",presentation.locale()).format(Dates.cal(day).getTime()),11,active?theme.tone(0xFFC0C0B7, 0xFF4A4C51):theme.faint,Ui.NORMAL);dow.setGravity(Gravity.CENTER);
            TextView number=text(String.valueOf(Dates.dayOfMonth(day)),23,active?theme.onAction:theme.ink,Ui.MEDIUM);number.setGravity(Gravity.CENTER);Ui.pad(number,this,0,5,0,0);Ui.tabular(number);
            cell.addView(dow);cell.addView(number);cell.setOnClickListener(v->{haptic(v,false);changeDate(day);});
            LinearLayout.LayoutParams lp=Ui.lp(0,-2,1);lp.leftMargin=lp.rightMargin=dp(3);weekStrip.addView(cell,lp);
        }
        undoButton.setEnabled(!saving && !undo.isEmpty() && dragRow==null);undoButton.setAlpha(undoButton.isEnabled()?1f:0.3f);
        addButton.setEnabled(!saving && !loading && draft!=null);backButton.setEnabled(!saving);
        scopeLabel.setText(recurring?recurringLabel():tr("Only this day","Только этот день"));
        saveButton.setText(saving?tr("Saving…","Сохраняем…"):tr("Save","Сохранить"));
        saveButton.setEnabled(!saving && !loading && !conflict && draft!=null && (draft.changed() || recurring));
        saveButton.setAlpha(saveButton.isEnabled()?1f:0.38f);refreshGlass();
    }
    private void load(){
        cancelDrag();loading=true;conflict=false;showError("");
        if(draft==null){emptyText.setText(tr("Loading schedule…","Загружаем расписание…"));emptyText.setVisibility(View.VISIBLE);removedToggle.setVisibility(View.GONE);removedBox.setVisibility(View.GONE);}
        updateChrome();
        int generation=++loadGeneration;String requested=date;Engine.Session session=prefs.session();
        io.execute(()->{
            try{
                TimetableDraft next=TimetableDraft.fromDay(requested,new Net(session.baseUrl,session.token).rawDay(requested));
                main.post(()->{if(destroyed || generation!=loadGeneration)return;loading=false;draft=next;undo.clear();rows.clear();reconcile(false);updateChrome();});
            }catch(Exception e){main.post(()->{
                if(destroyed || generation!=loadGeneration)return;loading=false;
                showError("fork".equals(e.getMessage())?tr("This day has competing schedule versions. Resolve them in the diary before editing.","В расписании есть разные версии. Уточните их в сведениях дневника."):
                        tr("Couldn't load the schedule. Tap here to retry.","Не удалось загрузить расписание. Нажмите здесь, чтобы повторить."));
                errorText.setOnClickListener(v->{if(!saving)confirmDiscard(this::load);});
                emptyText.setText(tr("Your diary is safe. No changes have been sent.","Дневник в сохранности. Изменения не отправлены."));updateChrome();
            });}
        });
    }
    private void showError(String message){errorText.setOnClickListener(null);errorText.setText(message);errorText.setVisibility(message.isEmpty()?View.GONE:View.VISIBLE);refreshGlass();}
    private void checkpoint(){if(draft==null)return;undo.add(draft.serialize());if(undo.size()>20)undo.remove(0);}
    private void undo(){
        if(saving || dragRow!=null || undo.isEmpty())return;
        draft=TimetableDraft.restore(undo.remove(undo.size()-1));if(!conflict)showError("");reconcile(true);updateChrome();
    }
    private final class Row {
        Lesson lesson;
        LinearLayout view,card,copy;
        FrameLayout glyph;
        TextView time,number,subject,summary,badge,group;
        View grip,remove;
        float lastTouchY;
        boolean cardDrag;
        Row(Lesson lesson){this.lesson=lesson;build();bind();}
        void build(){
            view=Ui.row(TimetableActivity.this);view.setGravity(Gravity.TOP);view.setClipChildren(false);view.setClipToPadding(false);
            LinearLayout.LayoutParams outerLp=Ui.lp(-1,-2);outerLp.bottomMargin=dp(12);view.setLayoutParams(outerLp);
            LinearLayout rail=Ui.column(TimetableActivity.this);Ui.pad(rail,TimetableActivity.this,0,14,4,8);
            rail.setMinimumHeight(dp(74));rail.setBackground(ripple(Color.TRANSPARENT,20));rail.setFocusable(true);
            time=text("",16,theme.ink,Ui.MEDIUM);time.setLetterSpacing(-0.045f);Ui.tabular(time);rail.addView(time);
            number=text("",8,theme.faint,Ui.NORMAL);Ui.pad(number,TimetableActivity.this,0,5,0,0);rail.addView(number);
            rail.setOnClickListener(v->{haptic(v,false);if(!saving && dragRow==null)showTime(lesson.startTime,lesson.subject,value->{checkpoint();lesson.startTime=value;bind();updateChrome();});});
            view.addView(rail,Ui.lp(dp(54),-2));
            card=Ui.column(TimetableActivity.this);Ui.pad(card,TimetableActivity.this,13,13,10,10);card.setBackground(ripple(theme.surface,26));
            card.setFocusable(true);card.setOnClickListener(v->{haptic(v,false);if(!saving && dragRow==null)showLessonEditor(this.lesson.copy(),false);});
            card.setOnLongClickListener(v->{
                if(saving || settling || draft==null || view.getParent()!=rowsBox)return false;
                android.view.accessibility.AccessibilityManager accessibility=(android.view.accessibility.AccessibilityManager)getSystemService(ACCESSIBILITY_SERVICE);
                if(accessibility!=null && accessibility.isTouchExplorationEnabled()){showMoveMenu(this);return true;}
                v.setPressed(false);v.cancelLongPress();
                cardDrag=true;float y=lastTouchY;
                if(y<=0){int[] location=new int[2];card.getLocationOnScreen(location);y=location[1]+card.getHeight()/2f;}
                startDrag(this,y);return true;
            });
            card.setOnTouchListener((v,event)->{
                if(event.getActionMasked()==MotionEvent.ACTION_DOWN){lastTouchY=event.getRawY();cardDrag=false;}
                if(!cardDrag)return false;
                if(dragRow!=this){cardDrag=false;return false;}
                switch(event.getActionMasked()){
                    case MotionEvent.ACTION_MOVE:dragRawY=event.getRawY();positionDrag();return true;
                    case MotionEvent.ACTION_UP:cardDrag=false;v.setPressed(false);drop();return true;
                    case MotionEvent.ACTION_CANCEL:cardDrag=false;v.setPressed(false);cancelDrag();return true;
                }
                return false;
            });
            view.addView(card,Ui.lp(0,-2,1));
            LinearLayout top=Ui.row(TimetableActivity.this);top.setGravity(Gravity.TOP);
            glyph=new FrameLayout(TimetableActivity.this);glyph.setBackground(ripple(theme.soft,24));
            glyph.setOnClickListener(v->{haptic(v,false);if(!saving)showIcons(lesson);});top.addView(glyph,Ui.lp(dp(42),dp(44)));
            copy=Ui.column(TimetableActivity.this);Ui.pad(copy,TimetableActivity.this,10,2,0,0);
            subject=text("",15,theme.ink,Ui.MEDIUM);subject.setLetterSpacing(-0.025f);subject.setMaxLines(2);subject.setEllipsize(android.text.TextUtils.TruncateAt.END);copy.addView(subject);
            summary=text("",12.5f,theme.faint,Ui.NORMAL);summary.setMaxLines(2);summary.setEllipsize(android.text.TextUtils.TruncateAt.END);Ui.pad(summary,TimetableActivity.this,0,4,0,0);copy.addView(summary);top.addView(copy,Ui.lp(0,-2,1));
            grip=iconButton(R.drawable.ic_grip,"",theme.faint,Color.TRANSPARENT,44,v->showMoveMenu(this));
            top.addView(grip,Ui.lp(dp(44),dp(44)));enableDrag(this);card.addView(top);
            LinearLayout footer=Ui.row(TimetableActivity.this);Ui.pad(footer,TimetableActivity.this,0,7,0,0);
            badge=text("",10,theme.ink,Ui.MEDIUM);Ui.pad(badge,TimetableActivity.this,9,5,9,5);footer.addView(badge);
            group=text("",10,theme.faint,Ui.NORMAL);group.setGravity(Gravity.END);group.setMaxLines(1);group.setEllipsize(android.text.TextUtils.TruncateAt.END);Ui.pad(group,TimetableActivity.this,7,0,5,0);footer.addView(group,Ui.lp(0,-2,1));
            remove=iconButton(R.drawable.ic_trash,"",theme.danger,theme.dangerSoft,44,v->{if(!saving && dragRow==null){checkpoint();this.lesson.deleted=true;reconcile(true);updateChrome();}});
            footer.addView(remove,Ui.lp(dp(44),dp(44)));card.addView(footer);
        }
        void bind(){
            time.setText(lesson.startTime);number.setText(tr("LESSON ","УРОК ")+draft.slot(lesson));subject.setText(lesson.subject);
            String preview=lesson.summary;
            if(preview.isEmpty())preview="none".equals(lesson.summaryKind)?tr("No homework assigned","Без домашнего задания"):
                    "unknown".equals(lesson.summaryKind)?tr("Homework is not known yet","Задание пока неизвестно"):tr("No homework added yet","Задание пока не добавлено");
            summary.setText(preview);group.setText(lesson.group.isEmpty()?tr("Whole class","Весь класс"):tr("Group ","Группа ")+lesson.group);
            boolean changed=draft.changed(lesson);
            badge.setText(!lesson.original()?tr("New","Новый"):changed?tr("Edited","Изменён"):tr("Unchanged","Без правок"));
            badge.setTextColor(changed?theme.onAction:theme.ink);badge.setBackground(Ui.rounded(TimetableActivity.this,changed?theme.action:theme.soft,20));
            glyph.removeAllViews();glyph.addView(DiaryIcons.view(TimetableActivity.this,presentation.icon(lesson.subject),23,theme.tileInk),new FrameLayout.LayoutParams(dp(23),dp(23),Gravity.CENTER));
            glyph.setContentDescription(tr("Choose icon for ","Выбрать значок: ")+lesson.subject);
            grip.setContentDescription(tr("Drag to reorder ","Перетащить ")+lesson.subject);
            remove.setContentDescription(tr("Remove ","Убрать ")+lesson.subject);
            card.setContentDescription(tr("Edit lesson: ","Изменить урок: ")+lesson.subject+tr(". Hold to drag.",". Удерживайте для перемещения."));
            ((View)time.getParent()).setContentDescription(tr("Start time: ","Время начала: ")+lesson.startTime+", "+lesson.subject);
        }
    }
    private Map<String,Float> positions(){
        Map<String,Float> result=new LinkedHashMap<>();
        for(Map.Entry<String,Row> e:rows.entrySet())if(e.getValue().view.getParent()==rowsBox)result.put(e.getKey(),e.getValue().view.getTop()+e.getValue().view.getTranslationY()+e.getValue().card.getTranslationY());
        return result;
    }
    private void reconcile(boolean animate){reconcile(animate,positions());}
    private void reconcile(boolean animate,Map<String,Float> before){
        if(draft==null)return;
        final int revision=++layoutGeneration;
        List<Lesson> active=draft.active();
        for(int i=rowsBox.getChildCount()-1;i>=0;i--){View child=rowsBox.getChildAt(i);boolean keep=false;for(Lesson l:active)if(rows.get(l.key())!=null && rows.get(l.key()).view==child){keep=true;break;}if(!keep)rowsBox.removeViewAt(i);}
        for(int i=0;i<active.size();i++){
            Lesson lesson=active.get(i);Row row=rows.get(lesson.key());if(row==null){row=new Row(lesson);rows.put(lesson.key(),row);}else{row.lesson=lesson;row.bind();}
            row.view.animate().cancel();row.card.animate().cancel();row.view.setTranslationY(0);row.view.setTranslationZ(0);row.card.setTranslationY(0);row.card.setElevation(0);row.view.setScaleX(1);row.view.setScaleY(1);row.card.setScaleX(1);row.card.setScaleY(1);
            if(rowsBox.indexOfChild(row.view)!=i){if(row.view.getParent()==rowsBox)rowsBox.removeView(row.view);rowsBox.addView(row.view,i);}
        }
        emptyText.setVisibility(active.isEmpty()?View.VISIBLE:View.GONE);
        emptyText.setText(tr("A day with room for something new.\nAdd your first lesson below.","Здесь пока нет уроков.\nДобавьте первый урок ниже."));
        renderRemoved();
        if(animate && motion()){
            rowsBox.getViewTreeObserver().addOnPreDrawListener(new android.view.ViewTreeObserver.OnPreDrawListener(){
                @Override public boolean onPreDraw(){
                    if(rowsBox.getViewTreeObserver().isAlive())rowsBox.getViewTreeObserver().removeOnPreDrawListener(this);
                    if(destroyed || draft==null || revision!=layoutGeneration)return true;
                    for(Lesson l:draft.active()){
                        Row row=rows.get(l.key());Float old=before.get(l.key());
                        row.view.setTranslationY(0);row.view.setAlpha(1);
                        row.card.setTranslationY(old==null?dp(16):old-row.view.getTop());row.card.setAlpha(old==null?0:1);
                        row.card.animate().translationY(0).alpha(1).scaleX(1).scaleY(1).setDuration(260).setInterpolator(ease).setUpdateListener(a->refreshGlass()).start();
                    }
                    refreshGlass();return true;
                }
            });
        }else for(Lesson l:active){Row row=rows.get(l.key());row.view.setTranslationY(0);row.view.setAlpha(1);row.card.setTranslationY(0);row.card.setAlpha(1);}
        refreshGlass();
    }
    private void renderRemoved(){
        removedBox.removeAllViews();int count=0;if(draft!=null)for(Lesson l:draft.lessons)if(l.deleted)count++;
        removedToggle.setVisibility(count>0?View.VISIBLE:View.GONE);
        removedToggle.setText((removedOpen?"⌃  ":"⌄  ")+tr("Removed · ","Убрано · ")+count);
        removedBox.setVisibility(removedOpen?View.VISIBLE:View.GONE);
        if(!removedOpen || draft==null)return;
        for(Lesson lesson:draft.lessons)if(lesson.deleted){
            LinearLayout item=Ui.row(this);Ui.pad(item,this,13,9,10,9);item.setBackground(Ui.rounded(this,theme.tone(0x88FFFFFF, 0xE7212225),22));
            TextView name=text(lesson.subject,13,theme.faint,Ui.NORMAL);name.setMaxLines(2);Ui.strike(name,true);item.addView(name,Ui.lp(0,-2,1));
            item.addView(button(tr("Restore","Вернуть"),false,v->{if(!saving){checkpoint();lesson.deleted=false;reconcile(true);updateChrome();}}));
            LinearLayout.LayoutParams lp=Ui.lp(-1,-2);lp.leftMargin=dp(54);lp.bottomMargin=dp(8);removedBox.addView(item,lp);
        }
    }

    private void enableDrag(Row row){
        row.grip.setOnTouchListener(new View.OnTouchListener(){
            float downY;boolean moved;
            @Override public boolean onTouch(View v,MotionEvent event){
                if(saving || draft==null || settling)return true;
                switch(event.getActionMasked()){
                    case MotionEvent.ACTION_DOWN:
                        if(dragRow!=null)cancelDrag();
                        downY=event.getRawY();moved=false;
                        startDrag(row,event.getRawY());return true;
                    case MotionEvent.ACTION_MOVE:
                        if(dragRow!=row)return true;
                        if(Math.abs(event.getRawY()-downY)>dp(4))moved=true;
                        dragRawY=event.getRawY();positionDrag();return true;
                    case MotionEvent.ACTION_UP:
                        if(dragRow!=row)return true;
                        if(!moved){cancelDrag();v.performClick();}else drop();return true;
                    case MotionEvent.ACTION_CANCEL:cancelDrag();return true;
                }
                return true;
            }
        });
        row.grip.setOnKeyListener((v,key,event)->{
            if(event.getAction()!=android.view.KeyEvent.ACTION_DOWN || saving || draft==null)return false;
            int from=draft.active().indexOf(row.lesson);
            if(key==android.view.KeyEvent.KEYCODE_DPAD_UP){moveLesson(from,from-1);return true;}
            if(key==android.view.KeyEvent.KEYCODE_DPAD_DOWN){moveLesson(from,from+1);return true;}return false;
        });
    }
    private void startDrag(Row row,float rawY){
        for(Row r:rows.values()){r.view.animate().cancel();r.card.animate().cancel();r.view.setTranslationY(0);r.card.setTranslationY(0);r.card.setScaleX(1);r.card.setScaleY(1);}
        dragRow=row;dragFrom=dragTarget=draft.active().indexOf(row.lesson);dragRawY=rawY;
        int[] location=new int[2];row.view.getLocationOnScreen(location);dragOffset=rawY-location[1];
        row.view.setTranslationZ(dp(16));row.card.setElevation(dp(10));
        row.card.animate().scaleX(1.018f).scaleY(1.018f).setDuration(motion()?140:0).setInterpolator(ease).start();
        placeholder.getLayoutParams().height=row.view.getHeight();placeholder.setY(row.view.getTop());placeholder.setVisibility(View.VISIBLE);placeholder.requestLayout();
        scroll.requestDisallowInterceptTouchEvent(true);haptic(row.grip,true);updateChrome();main.post(edgeScroll);
    }
    private int totalHeight(Row row){
        ViewGroup.MarginLayoutParams lp=(ViewGroup.MarginLayoutParams)row.view.getLayoutParams();return row.view.getHeight()+lp.topMargin+lp.bottomMargin;
    }
    private void positionDrag(){
        if(dragRow==null)return;
        int[] location=new int[2];rowsBox.getLocationOnScreen(location);
        float top=dragRawY-dragOffset-location[1];
        top=Math.max(-dp(18),Math.min(rowsBox.getHeight()-dragRow.view.getHeight()+dp(18),top));
        dragRow.card.setTranslationY(top-dragRow.view.getTop());
        float center=top+dragRow.view.getHeight()/2f;
        List<Lesson> active=draft.active();int target=0;
        for(Lesson l:active){Row r=rows.get(l.key());if(r==dragRow)continue;if(center>r.view.getTop()+r.view.getHeight()/2f)target++;}
        target=Math.max(0,Math.min(active.size()-1,target));
        if(target!=dragTarget){
            dragTarget=target;haptic(dragRow.grip,false);int distance=totalHeight(dragRow);
            for(int i=0;i<active.size();i++){
                Row r=rows.get(active.get(i).key());if(r==dragRow)continue;
                float shift=dragTarget>dragFrom && i>dragFrom && i<=dragTarget ? -distance:
                        dragTarget<dragFrom && i>=dragTarget && i<dragFrom ? distance:0;
                r.card.animate().translationY(shift).setDuration(motion()?180:0).setInterpolator(ease).setUpdateListener(a->refreshGlass()).start();
            }
        }
        Row at=rows.get(active.get(dragTarget).key());
        float gap=dragTarget>dragFrom ? at.view.getTop()+totalHeight(at)-totalHeight(dragRow):at.view.getTop();
        placeholder.setY(gap);refreshGlass();
    }
    private void drop(){
        if(dragRow==null)return;
        Row lifted=dragRow;int from=dragFrom,to=dragTarget;Map<String,Float> before=positions();
        main.removeCallbacks(edgeScroll);placeholder.setVisibility(View.GONE);dragRow=null;scroll.requestDisallowInterceptTouchEvent(false);
        lifted.card.setElevation(0);lifted.view.setTranslationZ(0);haptic(lifted.grip,false);
        settling=true;
        main.post(()->{
            if(destroyed)return;
            if(from!=to){checkpoint();draft.move(from,to);}
            reconcile(true,before);updateChrome();main.postDelayed(()->settling=false,motion()?280:0);
        });
    }
    private void cancelDrag(){
        main.removeCallbacks(edgeScroll);
        if(dragRow==null)return;
        for(Row row:rows.values()){
            row.view.animate().cancel();row.card.animate().cancel();row.view.setTranslationY(0);row.view.setTranslationZ(0);row.view.setScaleX(1);row.view.setScaleY(1);row.card.setTranslationY(0);row.card.setScaleX(1);row.card.setScaleY(1);row.card.setAlpha(1);row.card.setElevation(0);
        }
        dragRow=null;if(placeholder!=null)placeholder.setVisibility(View.GONE);
        if(scroll!=null)scroll.requestDisallowInterceptTouchEvent(false);refreshGlass();
    }
    private void moveLesson(int from,int to){
        if(draft==null || saving || to<0 || from<0 || to>=draft.active().size() || from==to)return;
        checkpoint();draft.move(from,to);reconcile(true);updateChrome();
    }
    private void showMoveMenu(Row row){
        if(saving || draft==null || settling)return;
        LinearLayout body=sheetBody();body.addView(text(tr("Move lesson","Переместить урок"),23,theme.ink,Ui.MEDIUM));
        TextView name=text(row.lesson.subject,13,theme.faint,Ui.NORMAL);Ui.pad(name,this,0,7,0,20);body.addView(name);
        Dialog dialog=sheet(body);int index=draft.active().indexOf(row.lesson);
        TextView up=button(tr("↑  Move up","↑  Выше"),false,v->{dialog.dismiss();moveLesson(index,index-1);});up.setEnabled(index>0);up.setAlpha(index>0?1:0.3f);body.addView(up);
        body.addView(Ui.space(this,8));
        TextView down=button(tr("↓  Move down","↓  Ниже"),false,v->{dialog.dismiss();moveLesson(index,index+1);});down.setEnabled(index<draft.active().size()-1);down.setAlpha(down.isEnabled()?1:0.3f);body.addView(down);
        dialog.show();
    }

    private void addLesson(){
        if(saving || loading || draft==null || dragRow!=null)return;
        Lesson lesson=new Lesson();lesson.startTime=draft.nextTime();showLessonEditor(lesson,true);
    }
    private EditText field(String value,String hint,int size){
        EditText input=new EditText(this);input.setText(value);input.setHint(hint);input.setTextSize(size);
        input.setTextColor(theme.ink);input.setHintTextColor(theme.faint);input.setTypeface(Ui.font(this));input.setSingleLine(true);
        input.setInputType(InputType.TYPE_CLASS_TEXT|InputType.TYPE_TEXT_FLAG_CAP_SENTENCES);
        Ui.pad(input,this,15,13,15,13);input.setMinimumHeight(dp(50));input.setBackground(ripple(theme.soft,20));
        if(Build.VERSION.SDK_INT>=29)input.setTextCursorDrawable(new ColorDrawable(theme.ink));return input;
    }
    private TextWatcher watcher(java.util.function.Consumer<String> changed){return new TextWatcher(){
        @Override public void beforeTextChanged(CharSequence s,int start,int count,int after){}
        @Override public void onTextChanged(CharSequence s,int start,int before,int count){}
        @Override public void afterTextChanged(Editable s){changed.accept(s.toString());}
    };}
    private void showLessonEditor(Lesson candidate,boolean isNew){
        if(saving || destroyed || draft==null || (editorDialog!=null && editorDialog.isShowing()))return;
        editing=candidate;editingNew=isNew;
        LinearLayout body=sheetBody();
        TextView title=text(isNew?tr("New lesson","Новый урок"):tr("Edit lesson","Изменить урок"),24,theme.ink,Ui.MEDIUM);title.setLetterSpacing(-0.03f);body.addView(title);
        TextView day=text(fullDate(date),12,theme.faint,Ui.NORMAL);Ui.pad(day,this,0,7,0,20);body.addView(day);
        LinearLayout subjectRow=Ui.row(this);
        editorGlyph=new FrameLayout(this);editorGlyph.setBackground(ripple(theme.soft,25));editorGlyph.setContentDescription(tr("Choose subject icon","Выбрать значок предмета"));
        bindEditorIcon();editorGlyph.setOnClickListener(v->{haptic(v,false);showIcons(editing);});
        LinearLayout.LayoutParams iconLp=Ui.lp(dp(48),dp(50));iconLp.rightMargin=dp(8);subjectRow.addView(editorGlyph,iconLp);
        EditText subject=field(candidate.subject,tr("Subject name","Название предмета"),16);subject.setContentDescription(tr("Subject name","Название предмета"));
        subject.addTextChangedListener(watcher(value->{candidate.subject=value;bindEditorIcon();}));subjectRow.addView(subject,Ui.lp(0,-2,1));body.addView(subjectRow);
        body.addView(Ui.space(this,10));
        LinearLayout details=Ui.row(this);
        EditText group=field(candidate.group,tr("Group · optional","Группа · необязательно"),13);group.setContentDescription(tr("Group, optional","Группа, необязательно"));
        group.addTextChangedListener(watcher(value->candidate.group=value));details.addView(group,Ui.lp(0,-2,1));
        LinearLayout time=Ui.row(this);time.setGravity(Gravity.CENTER);Ui.pad(time,this,12,0,12,0);time.setBackground(ripple(theme.soft,24));
        time.addView(Ui.icon(this,R.drawable.ic_clock,16,theme.ink));TextView face=text(candidate.startTime,14,theme.ink,Ui.MEDIUM);Ui.pad(face,this,7,0,0,0);Ui.tabular(face);time.addView(face);
        time.setFocusable(true);time.setContentDescription(tr("Start time, ","Время начала, ")+candidate.startTime);
        time.setOnClickListener(v->{haptic(v,false);showTime(candidate.startTime,candidate.subject,value->{candidate.startTime=value;face.setText(value);});});
        LinearLayout.LayoutParams timeLp=Ui.lp(dp(108),dp(50));timeLp.leftMargin=dp(8);details.addView(time,timeLp);body.addView(details);
        body.addView(Ui.space(this,20));
        Dialog dialog=sheet(body,this::requestCloseEditor);editorDialog=dialog;dialog.setCanceledOnTouchOutside(false);
        dialog.setOnDismissListener(d->{dialogs.remove(dialog);if(editorDialog==dialog){editorDialog=null;editing=null;editorGlyph=null;}});
        LinearLayout actions=Ui.row(this);
        TextView cancel=button(tr("Cancel","Отмена"),false,v->requestCloseEditor());actions.addView(cancel,Ui.lp(0,-2,1));
        TextView apply=button(isNew?tr("Add lesson","Добавить"):tr("Apply","Применить"),true,v->{
            if(saving || editing!=candidate)return;
            String name=candidate.subject.trim(),subgroup=candidate.group.trim();
            if(name.isEmpty()){subject.setError(tr("Enter a subject name","Укажите предмет"));subject.requestFocus();return;}
            if(!TimetableDraft.validTime(candidate.startTime))return;
            Lesson current=isNew?null:draft.find(candidate.key());
            if(!isNew && current==null){dialog.dismiss();return;}
            if(isNew || !current.subject.equals(name) || !current.group.equals(subgroup) || !current.startTime.equals(candidate.startTime)){
                checkpoint();candidate.subject=name;candidate.group=subgroup;
                if(isNew)draft.lessons.add(candidate);else{current.subject=name;current.group=subgroup;current.startTime=candidate.startTime;}
                hideKeyboard(subject);dialog.dismiss();reconcile(true);updateChrome();
                if(isNew)scroll.postDelayed(()->scroll.smoothScrollTo(0,content.getHeight()),120);
            }else{hideKeyboard(subject);dialog.dismiss();}
        });
        LinearLayout.LayoutParams applyLp=Ui.lp(0,-2,1);applyLp.leftMargin=dp(8);actions.addView(apply,applyLp);body.addView(actions);
        TextView note=text(tr("A draft until you save the schedule","Черновик до сохранения расписания"),10,theme.faint,Ui.NORMAL);note.setGravity(Gravity.CENTER);Ui.pad(note,this,0,13,0,0);body.addView(note);
        dialog.show();
        if(isNew && candidate.subject.isEmpty()){
            subject.requestFocus();main.postDelayed(()->{if(!destroyed && dialog.isShowing())((android.view.inputmethod.InputMethodManager)getSystemService(INPUT_METHOD_SERVICE)).showSoftInput(subject,android.view.inputmethod.InputMethodManager.SHOW_IMPLICIT);},200);
        }
    }
    private void bindEditorIcon(){
        if(editorGlyph==null || editing==null)return;
        editorGlyph.removeAllViews();editorGlyph.addView(DiaryIcons.view(this,presentation.icon(editing.subject),24,theme.ink),new FrameLayout.LayoutParams(dp(24),dp(24),Gravity.CENTER));
    }
    private void hideKeyboard(View view){
        android.view.inputmethod.InputMethodManager input=(android.view.inputmethod.InputMethodManager)getSystemService(INPUT_METHOD_SERVICE);
        if(input!=null)input.hideSoftInputFromWindow(view.getWindowToken(),0);
    }
    private void requestCloseEditor(){
        if(editorDialog==null || saving)return;
        Lesson original=editingNew?null:draft.find(editing.key());
        boolean changed=editingNew?(!editing.subject.trim().isEmpty() || !editing.group.trim().isEmpty() || !editing.startTime.equals(draft.nextTime())):
                original!=null && (!original.subject.equals(editing.subject) || !original.group.equals(editing.group) || !original.startTime.equals(editing.startTime));
        if(!changed){hideKeyboard(editorDialog.getWindow().getDecorView());editorDialog.dismiss();return;}
        confirm(tr("Discard this edit?","Не сохранять правку?"),tr("Your schedule draft will stay as it was.","Черновик расписания останется без этой правки."),
                tr("Discard edit","Не сохранять"),()->{if(editorDialog!=null){hideKeyboard(editorDialog.getWindow().getDecorView());editorDialog.dismiss();}});
    }
    private void showTime(String value,String subject,java.util.function.Consumer<String> selected){
        LinearLayout body=sheetBody();body.addView(text(tr("Start time","Время начала"),24,theme.ink,Ui.MEDIUM));
        TextView name=text(subject.isEmpty()?fullDate(date):subject,12,theme.faint,Ui.NORMAL);Ui.pad(name,this,0,8,0,12);body.addView(name);
        TimePicker picker=new TimePicker(new android.view.ContextThemeWrapper(this,R.style.DiaryPickerTheme));picker.setIs24HourView(true);
        int hour=8,minute=0;if(TimetableDraft.validTime(value)){hour=Integer.parseInt(value.substring(0,2));minute=Integer.parseInt(value.substring(3));}
        picker.setHour(hour);picker.setMinute(minute);picker.setBackgroundColor(Color.TRANSPARENT);body.addView(picker,Ui.lp(-1,-2));
        body.addView(Ui.space(this,12));Dialog dialog=sheet(body);
        LinearLayout actions=Ui.row(this);actions.addView(button(tr("Cancel","Отмена"),false,v->dialog.dismiss()),Ui.lp(0,-2,1));
        TextView apply=button(tr("Apply","Применить"),true,v->{picker.clearFocus();String next=String.format(Locale.US,"%02d:%02d",picker.getHour(),picker.getMinute());dialog.dismiss();if(!next.equals(value))selected.accept(next);});
        LinearLayout.LayoutParams lp=Ui.lp(0,-2,1);lp.leftMargin=dp(8);actions.addView(apply,lp);body.addView(actions);dialog.show();
    }
    private void showIcons(Lesson lesson){
        if(lesson==null || saving)return;
        String name=lesson.subject.trim();if(name.isEmpty()){android.widget.Toast.makeText(this,tr("Enter a subject name first","Сначала укажите предмет"),android.widget.Toast.LENGTH_SHORT).show();return;}
        LinearLayout body=sheetBody();body.addView(text(tr("Make it yours","Свой значок"),24,theme.ink,Ui.MEDIUM));
        TextView sub=text(name,12,theme.faint,Ui.NORMAL);Ui.pad(sub,this,0,8,0,18);body.addView(sub);Dialog dialog=sheet(body);
        for(int i=0;i<DiaryIcons.KEYS.length;i+=4){
            LinearLayout line=Ui.row(this);
            for(int j=i;j<Math.min(i+4,DiaryIcons.KEYS.length);j++){
                String key=DiaryIcons.KEYS[j];boolean chosen=key.equals(presentation.icon(name));
                LinearLayout tile=Ui.column(this);tile.setGravity(Gravity.CENTER);Ui.pad(tile,this,2,13,2,12);tile.setBackground(ripple(chosen?theme.action:theme.soft,20));
                tile.addView(DiaryIcons.view(this,key,25,chosen?theme.onAction:theme.ink));
                TextView label=text(DiaryIcons.label(key,presentation.ru()),8,chosen?theme.onAction:theme.faint,Ui.NORMAL);label.setGravity(Gravity.CENTER);label.setSingleLine(true);label.setEllipsize(android.text.TextUtils.TruncateAt.END);Ui.pad(label,this,0,9,0,0);tile.addView(label);
                tile.setFocusable(true);tile.setContentDescription(DiaryIcons.label(key,presentation.ru()));tile.setSelected(chosen);
                tile.setOnClickListener(v->{haptic(v,false);presentation.setIcon(name,key);dialog.dismiss();for(Row row:rows.values())row.bind();bindEditorIcon();refreshGlass();});
                LinearLayout.LayoutParams lp=Ui.lp(0,-2,1);lp.setMargins(dp(3),0,dp(3),dp(7));line.addView(tile,lp);
            }
            for(int j=line.getChildCount();j<4;j++)line.addView(new View(this),Ui.lp(0,1,1));body.addView(line);
        }
        dialog.show();
    }

    private LinearLayout sheetBody(){
        LinearLayout body=Ui.column(this);Ui.pad(body,this,22,2,22,22);
        FrameLayout handle=new FrameLayout(this);handle.setTag("schedule_handle");handle.setContentDescription(tr("Drag down to close","Потяните вниз, чтобы закрыть"));
        View pill=new View(this);pill.setBackground(Ui.rounded(this,theme.tone(0xFFC4C4BB, 0xFF777981),4));handle.addView(pill,new FrameLayout.LayoutParams(dp(32),dp(4),Gravity.CENTER));body.addView(handle,Ui.lp(-1,dp(44)));return body;
    }
    private Dialog sheet(View body){return sheet(body,null);}
    private Dialog sheet(View body,Runnable close){
        Dialog dialog=new Dialog(this);dialog.requestWindowFeature(android.view.Window.FEATURE_NO_TITLE);
        ScrollView scroller=new ScrollView(this){
            @Override protected void onMeasure(int width,int height){
                int max=(int)(getResources().getDisplayMetrics().heightPixels*0.86f);
                if(View.MeasureSpec.getMode(height)!=View.MeasureSpec.UNSPECIFIED)max=Math.min(max,View.MeasureSpec.getSize(height));
                super.onMeasure(width,View.MeasureSpec.makeMeasureSpec(max,View.MeasureSpec.AT_MOST));
            }
        };
        scroller.setVerticalScrollBarEnabled(false);scroller.setBackgroundColor(Color.TRANSPARENT);scroller.addView(body);
        DiaryGlass glass=new DiaryGlass(this,root,false,0.72f);
        FrameLayout surface=new FrameLayout(this){
            @Override protected void onMeasure(int width,int height){
                measureChild(scroller,width,height);setMeasuredDimension(scroller.getMeasuredWidth(),scroller.getMeasuredHeight());
                glass.measure(View.MeasureSpec.makeMeasureSpec(getMeasuredWidth(),View.MeasureSpec.EXACTLY),View.MeasureSpec.makeMeasureSpec(getMeasuredHeight(),View.MeasureSpec.EXACTLY));
            }
        };
        surface.setBackground(Ui.rounded(this,theme.raised,30));surface.setClipToOutline(true);surface.setForeground(Ui.stroked(this,Color.TRANSPARENT,theme.tone(0xBBFFFFFF, 0x80676A74),30,0.75f));
        surface.addView(glass,new FrameLayout.LayoutParams(-1,-1));surface.addView(scroller,new FrameLayout.LayoutParams(-1,-2));dialog.setContentView(surface);
        android.view.Window w=dialog.getWindow();
        if(w!=null){
            w.setBackgroundDrawable(new ColorDrawable(Color.TRANSPARENT));w.addFlags(WindowManager.LayoutParams.FLAG_DIM_BEHIND);w.setDimAmount(0.15f);
            if(Build.VERSION.SDK_INT>=31){w.addFlags(WindowManager.LayoutParams.FLAG_BLUR_BEHIND);WindowManager.LayoutParams a=w.getAttributes();a.setBlurBehindRadius(dp(12));w.setAttributes(a);}
            w.setGravity(Gravity.BOTTOM|Gravity.CENTER_HORIZONTAL);theme.window(w,theme.canvas,theme.canvas);
            // Commit the centered width before show() starts the animation.
            w.setLayout(getResources().getDisplayMetrics().widthPixels-dp(16),ViewGroup.LayoutParams.WRAP_CONTENT);
            w.setSoftInputMode(WindowManager.LayoutParams.SOFT_INPUT_ADJUST_RESIZE|WindowManager.LayoutParams.SOFT_INPUT_STATE_ALWAYS_HIDDEN);
            w.setWindowAnimations(motion()?R.style.DiarySheetAnimation:0);
        }
        dialogs.add(dialog);dialog.setOnDismissListener(d->dialogs.remove(dialog));
        if(close!=null)dialog.setOnKeyListener((d,key,event)->{
            if(key==android.view.KeyEvent.KEYCODE_BACK){if(event.getAction()==android.view.KeyEvent.ACTION_UP)close.run();return true;}return false;
        });
        View handle=body.findViewWithTag("schedule_handle");
        if(handle!=null)handle.setAccessibilityDelegate(new View.AccessibilityDelegate(){
            @Override public void onInitializeAccessibilityNodeInfo(View host,android.view.accessibility.AccessibilityNodeInfo info){
                super.onInitializeAccessibilityNodeInfo(host,info);info.addAction(android.view.accessibility.AccessibilityNodeInfo.ACTION_DISMISS);
            }
            @Override public boolean performAccessibilityAction(View host,int action,Bundle args){
                if(action==android.view.accessibility.AccessibilityNodeInfo.ACTION_DISMISS){if(close!=null)close.run();else dialog.dismiss();return true;}
                return super.performAccessibilityAction(host,action,args);
            }
        });
        if(handle!=null)handle.setOnTouchListener(new View.OnTouchListener(){
            float down,start;android.view.VelocityTracker tracker;ValueAnimator settle;
            @Override public boolean onTouch(View v,MotionEvent e){
                switch(e.getActionMasked()){
                    case MotionEvent.ACTION_DOWN:
                        if(settle!=null){settle.removeAllListeners();settle.cancel();}
                        tracker=android.view.VelocityTracker.obtain();tracker.addMovement(e);down=e.getRawY();start=surface.getTranslationY();v.getParent().requestDisallowInterceptTouchEvent(true);haptic(v,false);return true;
                    case MotionEvent.ACTION_MOVE:
                        if(tracker!=null)tracker.addMovement(e);float dy=start+e.getRawY()-down;surface.setTranslationY(dy>0?dy:dy*0.12f);glass.refresh();return true;
                    case MotionEvent.ACTION_UP:
                    case MotionEvent.ACTION_CANCEL:
                        float speed=0;if(tracker!=null){tracker.addMovement(e);tracker.computeCurrentVelocity(1000);speed=tracker.getYVelocity();tracker.recycle();tracker=null;}
                        float pulled=surface.getTranslationY();boolean dismiss=e.getActionMasked()==MotionEvent.ACTION_UP && (pulled>Math.min(dp(100),surface.getHeight()*0.22f) || (pulled>dp(24) && speed>dp(650)));
                        if(e.getActionMasked()==MotionEvent.ACTION_UP && Math.abs(pulled)<dp(4))v.performClick();
                        settle=ValueAnimator.ofFloat(pulled,dismiss?surface.getHeight()+dp(24):0);settle.setDuration(motion()?(dismiss?180:260):0);settle.setInterpolator(ease);
                        settle.addUpdateListener(a->{surface.setTranslationY((float)a.getAnimatedValue());glass.refresh();});
                        settle.addListener(new AnimatorListenerAdapter(){@Override public void onAnimationEnd(Animator a){surface.setTranslationY(0);if(dismiss){if(close!=null)close.run();else dialog.dismiss();}glass.refresh();}});settle.start();return true;
                }return true;
            }
        });
        return dialog;
    }
    private void confirm(String title,String detail,String positive,Runnable yes){
        LinearLayout body=sheetBody();body.addView(text(title,23,theme.ink,Ui.MEDIUM));TextView note=text(detail,13,theme.faint,Ui.NORMAL);Ui.pad(note,this,0,10,0,20);body.addView(note);
        Dialog dialog=sheet(body);body.addView(button(tr("Keep editing","Продолжить редактирование"),true,v->dialog.dismiss()));body.addView(Ui.space(this,8));
        body.addView(button(positive,false,v->{dialog.dismiss();yes.run();}));dialog.show();
    }

    private void changeDate(String next){
        if(saving || dragRow!=null || !Dates.valid(next))return;if(Dates.weekday(next)==0)next=Dates.shift(next,1);if(next.equals(date))return;
        final String selected=next;
        confirmDiscard(()->{
            date=selected;draft=null;undo.clear();rows.clear();rowsBox.removeAllViews();removedOpen=false;removedBox.removeAllViews();removedToggle.setVisibility(View.GONE);
            emptyText.setText(tr("Loading schedule…","Загружаем расписание…"));emptyText.setVisibility(View.VISIBLE);scroll.scrollTo(0,0);load();
        });
    }
    private void showCalendar(){
        if(saving || dragRow!=null)return;
        LinearLayout body=sheetBody(),calendar=Ui.column(this);body.addView(calendar);String[] month={date.substring(0,7)+"-01"};Dialog dialog=sheet(body);renderCalendar(calendar,month,dialog);dialog.show();
    }
    private void renderCalendar(LinearLayout body,String[] month,Dialog dialog){
        body.removeAllViews();LinearLayout heading=Ui.row(this);
        TextView title=text(new SimpleDateFormat("LLLL yyyy",presentation.locale()).format(Dates.cal(month[0]).getTime()),22,theme.ink,Ui.MEDIUM);heading.addView(title,Ui.lp(0,-2,1));
        for(int direction:new int[]{-1,1})heading.addView(iconButton(direction<0?R.drawable.ic_chevron_left:R.drawable.ic_chevron_right,
                direction<0?tr("Previous month","Предыдущий месяц"):tr("Next month","Следующий месяц"),theme.ink,Color.TRANSPARENT,44,v->{
                    Calendar c=Dates.cal(month[0]);c.add(Calendar.MONTH,direction);month[0]=Dates.format(c.getTime());renderCalendar(body,month,dialog);
                }));body.addView(heading);
        LinearLayout days=Ui.row(this);
        for(int i=0;i<6;i++){TextView name=text(new SimpleDateFormat("EEE",presentation.locale()).format(Dates.cal(Dates.shift(Dates.mondayOf(month[0]),i)).getTime()),11,theme.faint,Ui.NORMAL);name.setGravity(Gravity.CENTER);Ui.pad(name,this,0,14,0,10);days.addView(name,Ui.lp(0,-2,1));}body.addView(days);
        String first=Dates.mondayOf(month[0]);if(Dates.weekday(month[0])==0)first=Dates.shift(first,7);
        Calendar c=Dates.cal(month[0]);String last=month[0].substring(0,8)+String.format(Locale.US,"%02d",c.getActualMaximum(Calendar.DAY_OF_MONTH));
        for(String monday=first;monday.compareTo(last)<=0;monday=Dates.shift(monday,7)){
            LinearLayout week=Ui.row(this);
            for(int i=0;i<6;i++){
                String day=Dates.shift(monday,i);boolean active=day.equals(date);TextView n=text(String.valueOf(Dates.dayOfMonth(day)),16,active?theme.onAction:theme.ink,Ui.MEDIUM);
                n.setGravity(Gravity.CENTER);n.setMinimumHeight(dp(46));n.setBackground(ripple(active?theme.action:Color.TRANSPARENT,25));n.setAlpha(day.substring(0,7).equals(month[0].substring(0,7))?1:0.28f);
                n.setContentDescription(fullDate(day));n.setOnClickListener(v->{haptic(v,false);dialog.dismiss();changeDate(day);});week.addView(n,Ui.lp(0,-2,1));
            }body.addView(week);
        }
        body.addView(Ui.space(this,16));body.addView(button(tr("Today","Сегодня"),false,v->{dialog.dismiss();changeDate(Dates.today());}));
    }
    private void showScope(){
        LinearLayout body=sheetBody();body.addView(text(tr("Save for…","Сохранить для…"),24,theme.ink,Ui.MEDIUM));
        TextView note=text(tr("Choose how far your changes should apply.","Выберите, куда применить изменения."),12,theme.faint,Ui.NORMAL);Ui.pad(note,this,0,8,0,18);body.addView(note);Dialog dialog=sheet(body);
        for(boolean repeat:new boolean[]{false,true}){
            LinearLayout choice=Ui.row(this);choice.setMinimumHeight(dp(60));Ui.pad(choice,this,12,10,12,10);choice.setBackground(ripple(recurring==repeat?theme.soft:Color.TRANSPARENT,22));
            choice.addView(Ui.icon(this,repeat?R.drawable.ic_calendar_check:R.drawable.ic_calendar_days,21,theme.ink));
            LinearLayout labels=Ui.column(this);Ui.pad(labels,this,12,0,10,0);
            labels.addView(text(repeat?recurringLabel():tr("Only this day","Только этот день"),14,theme.ink,Ui.MEDIUM));
            labels.addView(text(repeat?tr("This date + future matching weekdays","Эта дата и будущие такие же дни недели"):fullDate(date),10,theme.faint,Ui.NORMAL));choice.addView(labels,Ui.lp(0,-2,1));
            if(recurring==repeat)choice.addView(Ui.icon(this,R.drawable.ic_check,18,theme.ink));
            choice.setFocusable(true);choice.setSelected(recurring==repeat);choice.setOnClickListener(v->{haptic(v,false);recurring=repeat;dialog.dismiss();updateChrome();});body.addView(choice);
        }
        dialog.show();
    }
    private void requestSave(){
        if(saving || loading || conflict || draft==null)return;
        if(recurring){
            LinearLayout body=sheetBody();body.addView(text(recurringLabel()+"?",23,theme.ink,Ui.MEDIUM));
            TextView note=text(tr("Save this date and use the pattern on future matching weekdays. Existing dated exceptions are kept.",
                    "Сохранить эту дату и использовать шаблон в будущие такие же дни недели. Отдельные правки для других дат останутся."),13,theme.faint,Ui.NORMAL);Ui.pad(note,this,0,10,0,20);body.addView(note);
            Dialog dialog=sheet(body);body.addView(button(tr("Save schedule","Сохранить расписание"),true,v->{dialog.dismiss();save();}));body.addView(Ui.space(this,8));body.addView(button(tr("Cancel","Отмена"),false,v->dialog.dismiss()));dialog.show();
        }else save();
    }
    private void save(){
        if(saving || draft==null || conflict)return;
        for(Lesson l:draft.active())if(l.subject.trim().isEmpty() || !TimetableDraft.validTime(l.startTime)){
            showError(tr("Add a subject name and valid time to each lesson.","Укажите предмет и время для каждого урока."));showLessonEditor(l.copy(),false);return;
        }
        Map<String,Object> payload;
        try{payload=draft.payload(recurring);}catch(IllegalArgumentException e){showError(tr("Check the lesson names and start times.","Проверьте предметы и время начала."));return;}
        if(Json.arr(payload,"ops").isEmpty() && !recurring){finish();return;}
        saving=true;showError("");updateChrome();Engine.Session session=prefs.session();String savedDate=date;
        io.execute(()->{
            try{
                Net.Resp response=new Net(session.baseUrl,session.token).timetable(payload);
                main.post(()->{
                    if(destroyed)return;saving=false;
                    if(!response.ok()){
                        String code=response.error();boolean stale="stale-timetable".equals(code) || "stale-default".equals(code);
                        conflict=stale;showError(errorMessage(code,response.status));updateChrome();
                        if(stale)confirm(tr("A newer schedule is available","Расписание уже изменилось"),
                                tr("Your draft has not been overwritten. Reload only if you're ready to discard your local changes.","Ваш черновик не перезаписан. Загрузите новую версию, только если готовы отказаться от местных правок."),
                                tr("Discard & reload","Отменить правки и обновить"),()->{draft=null;undo.clear();rows.clear();rowsBox.removeAllViews();load();});
                    }else{
                        haptic(saveButton,false);setResult(RESULT_OK,new Intent().putExtra("date",savedDate));finish();
                    }
                });
            }catch(Exception e){main.post(()->{if(destroyed)return;saving=false;showError(tr("Couldn't connect. Your draft is safe here; try Save again when you're online.","Нет связи. Черновик остался здесь. Повторите сохранение после подключения."));updateChrome();});}
        });
    }
    private String errorMessage(String code,int status){
        if(code==null)code="";
        switch(code){
            case "stale-timetable":return tr("The schedule changed after you opened it. Your draft is still here.","Расписание изменилось после открытия. Ваш черновик сохранён.");
            case "stale-default":return tr("The recurring schedule changed after you opened it. Your draft is still here.","Обычное расписание изменилось после открытия. Ваш черновик сохранён.");
            case "not-found":return tr("This lesson no longer exists. Reload the schedule before editing.","Этого урока больше нет. Сначала обновите расписание.");
            case "slot":return tr("This time slot is already occupied for the group.","Это место уже занято для группы.");
            case "fork-requires-supersedes":return tr("This lesson has competing versions. Resolve them in the diary first.","У урока есть разные версии. Сначала уточните их в дневнике.");
            case "bad-batch":return tr("Too many changes at once. Save a smaller set of edits.","Слишком много изменений сразу. Сохраните меньше правок.");
            case "csrf":return tr("Your sign-in needs to be refreshed.","Нужно обновить вход.");
            default:return status==401?tr("Session ended. Your draft remains on this phone.","Сессия завершена. Черновик остался на телефоне."):
                    tr("Couldn't save the schedule","Не удалось сохранить расписание")+(status>0?" ("+status+").":".");
        }
    }
    private void confirmDiscard(Runnable next){
        if(saving)return;Runnable action=next==null?this::finish:next;
        if(draft==null || !draft.changed()){action.run();return;}
        confirm(tr("Discard this draft?","Не сохранять черновик?"),
                tr("Nothing has been sent to your class. Your unsaved schedule edits will be removed.","Класс ещё не получил изменений. Несохранённые правки расписания будут убраны."),
                tr("Discard changes","Не сохранять"),action);
    }
    @Override public void onBackPressed(){if(!saving)confirmDiscard(null);}

}
