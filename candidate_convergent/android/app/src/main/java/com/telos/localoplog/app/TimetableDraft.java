package com.telos.localoplog.app;

import com.telos.localoplog.core.Json;
import java.util.ArrayList;
import java.util.LinkedHashMap;
import java.util.List;
import java.util.Map;
import java.util.UUID;

/** The local edit transaction. UI gestures never write to the class until its payload is saved. */
public final class TimetableDraft {
    public String date="", defaultVersion="", defaultOpId=id();
    public final List<Lesson> lessons=new ArrayList<>();
    private static String id() { return "ui_"+UUID.randomUUID().toString().replace("-",""); }

    public static final class Lesson {
        public String lessonId="",cellId="",subject="",startTime="",group="",opId=id();
        public int originalSlot;
        public String originalSubject="",originalGroup="",originalTime="",summary="",summaryKind="";
        public boolean originalCanceled,deleted;
        public final List<Integer> heads=new ArrayList<>();
        public boolean original() { return !lessonId.isEmpty(); }
        public String key() { return original() ? lessonId : opId; }
        public Lesson copy() { return fromMap(toMap()); }
        public Map<String,Object> toMap() {
            Map<String,Object> m=Json.map("lessonId",lessonId,"cellId",cellId,"subject",subject,"startTime",startTime,
                    "group",group,"opId",opId,"originalSlot",originalSlot,"originalSubject",originalSubject,
                    "originalGroup",originalGroup,"originalTime",originalTime,"originalCanceled",originalCanceled,
                    "deleted",deleted,"heads",new ArrayList<>(heads),"summary",summary,"summaryKind",summaryKind);
            return m;
        }
        public static Lesson fromMap(Map<String,Object> m) {
            Lesson d=new Lesson();
            d.lessonId=Json.str(m,"lessonId",""); d.cellId=Json.str(m,"cellId","");
            d.subject=Json.str(m,"subject",""); d.startTime=Json.str(m,"startTime",""); d.group=Json.str(m,"group","");
            d.opId=Json.str(m,"opId",d.opId); d.originalSlot=(int)Json.num(m,"originalSlot",0);
            d.originalSubject=Json.str(m,"originalSubject",""); d.originalGroup=Json.str(m,"originalGroup","");
            d.originalTime=Json.str(m,"originalTime",""); d.originalCanceled=Json.bool(m,"originalCanceled",false);
            d.deleted=Json.bool(m,"deleted",false); d.summary=Json.str(m,"summary",""); d.summaryKind=Json.str(m,"summaryKind","");
            for(Object seq:Json.arr(m,"heads")) if(seq instanceof Number)d.heads.add(((Number)seq).intValue());
            return d;
        }
    }
    public static TimetableDraft fromDay(String date,Map<String,Object> raw) {
        TimetableDraft draft=new TimetableDraft(); draft.date=date; draft.defaultVersion=Json.str(raw,"defaultVersion","");
        for(Map<String,Object> row:Json.objs(raw,"lessons")) {
            Map<String,Object> occ=Json.obj(row.get("occurrence"));
            if(occ.get("fork")!=null && !(occ.get("fork") instanceof Boolean)) throw new IllegalArgumentException("fork");
            Lesson d=new Lesson();
            d.lessonId=Json.str(row,"lessonId",""); d.cellId=Json.str(row,"cellId","");
            d.subject=Json.str(row,"subject",""); d.startTime=Json.str(row,"startTime",""); d.group=Json.str(row,"group","");
            d.originalSlot=(int)Json.num(row,"slot",0); d.originalSubject=d.subject;
            d.originalGroup=d.group; d.originalTime=d.startTime;
            d.originalCanceled=!Json.obj(occ.get("canceled")).isEmpty() || "canceled".equals(Json.str(occ,"status","scheduled"));
            d.deleted=d.originalCanceled;
            for(Map<String,Object> v:Json.objs(occ,"versions")) {
                if(Json.bool(v,"head",false) && Json.bool(v,"live",false)) {
                    int seq=(int)Json.num(v,"seq",0); if(seq>0)d.heads.add(seq);
                }
            }
            Map<String,Object> cell=Json.obj(row.get("cell")),headline=Json.obj(cell.get("headline"));
            d.summaryKind=Json.str(headline,"kind","");
            StringBuilder text=new StringBuilder();
            for(Map<String,Object> entry:Json.objs(cell,"entries")) {
                if(text.length()>0)text.append(" · "); text.append(Json.str(entry,"text",""));
            }
            if(text.length()==0 && "text".equals(d.summaryKind))text.append(Json.str(headline,"text",""));
            d.summary=text.length()>280 ? text.substring(0,280)+"…" : text.toString();
            draft.lessons.add(d);
        }
        return draft;
    }
    public List<Lesson> active() {
        List<Lesson> result=new ArrayList<>(); for(Lesson d:lessons)if(!d.deleted)result.add(d); return result;
    }
    public Lesson find(String key) { for(Lesson d:lessons)if(d.key().equals(key))return d;return null; }
    public int slot(Lesson target) {
        int n=0; for(Lesson d:lessons){if(!d.deleted)n++;if(d==target)return d.deleted ? d.originalSlot : n;}return 0;
    }
    public boolean changed(Lesson d) {
        if(!d.original())return !d.deleted;
        return d.originalCanceled!=d.deleted || (!d.deleted && (d.originalSlot!=slot(d)
                || !d.originalTime.equals(d.startTime) || !d.originalSubject.equals(d.subject.trim())
                || !d.originalGroup.equals(d.group.trim())));
    }
    public boolean changed() { for(Lesson d:lessons)if(changed(d))return true;return false; }

    /** Move identities through the live slots, retaining the time at each slot, not on the lesson. */
    public void move(int from,int to) {
        List<Lesson> active=active();
        if(from<0 || to<0 || from>=active.size() || to>=active.size() || from==to)return;
        List<String> times=new ArrayList<>(); for(Lesson d:active)times.add(d.startTime);
        Lesson moved=active.remove(from); active.add(to,moved);
        int n=0;
        for(int i=0;i<lessons.size();i++)if(!lessons.get(i).deleted) {
            Lesson d=active.get(n); d.startTime=times.get(n++);lessons.set(i,d);
        }
    }
    public String nextTime() {
        int last=7*60+5;
        List<Lesson> active=active();
        if(!active.isEmpty() && validTime(active.get(active.size()-1).startTime)) {
            String[] p=active.get(active.size()-1).startTime.split(":");last=Integer.parseInt(p[0])*60+Integer.parseInt(p[1]);
        }
        int minutes=Math.min(23*60+59,last+55);
        return String.format(java.util.Locale.US,"%02d:%02d",minutes/60,minutes%60);
    }
    public static boolean validTime(String value) {
        if(value==null || !value.matches("[0-9]{2}:[0-9]{2}"))return false;
        int h=Integer.parseInt(value.substring(0,2)),m=Integer.parseInt(value.substring(3));return h<24 && m<60;
    }
    public Map<String,Object> payload(boolean recurring) {
        List<Map<String,Object>> ops=new ArrayList<>(); int slot=0;
        for(Lesson d:lessons) {
            int at=d.deleted ? (d.original() ? d.originalSlot : 1) : ++slot;
            if(!d.deleted && (d.subject.trim().isEmpty() || !validTime(d.startTime)))throw new IllegalArgumentException("invalid-lesson");
            if(!changed(d))continue;
            Map<String,Object> patch=Json.map("kind",d.original()?"amend":"claim","opId",d.opId,"date",date,
                    "slot",at,"startTime",d.startTime,"subject",d.subject.trim(),"group",d.group.trim(),
                    "status",d.deleted?"canceled":"scheduled");
            if(d.original()) {
                patch.put("lineageId",d.lessonId);patch.put("cellId",d.cellId);
                patch.put("expectedHeads",new ArrayList<>(d.heads));
                if(!d.heads.isEmpty())patch.put("supersedes",new ArrayList<>(d.heads));
            }
            ops.add(patch);
        }
        Map<String,Object> body=Json.map("ops",ops);
        if(recurring) {
            List<Object> slots=new ArrayList<>(); int n=0;
            for(Lesson d:lessons)if(!d.deleted)slots.add(Json.map("slot",++n,"startTime",d.startTime,
                    "subject",d.subject.trim(),"group",d.group.trim(),"sourceSlot",d.original()?d.originalSlot:null,
                    "sourceSubject",d.originalSubject,"sourceGroup",d.originalGroup,"sourceTime",d.originalTime));
            body.put("recurring",Json.map("opId",defaultOpId,"date",date,"expectedVersion",defaultVersion,"slots",slots));
        }
        return body;
    }
    public String serialize() {
        List<Object> rows=new ArrayList<>();for(Lesson d:lessons)rows.add(d.toMap());
        return Json.write(Json.map("date",date,"defaultVersion",defaultVersion,"defaultOpId",defaultOpId,"lessons",rows));
    }
    public static TimetableDraft restore(String json) {
        Map<String,Object> m=Json.obj(Json.parse(json)); TimetableDraft draft=new TimetableDraft();
        draft.date=Json.str(m,"date","");draft.defaultVersion=Json.str(m,"defaultVersion","");
        draft.defaultOpId=Json.str(m,"defaultOpId",draft.defaultOpId);
        for(Map<String,Object> row:Json.objs(m,"lessons"))draft.lessons.add(Lesson.fromMap(row)); return draft;
    }
}
