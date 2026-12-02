package com.telos.localoplog.it;

import com.telos.localoplog.app.TimetableDraft;
import com.telos.localoplog.app.TimetableDraft.Lesson;
import com.telos.localoplog.core.*;
import java.net.URI;
import java.util.*;

/** Disposable synthetic server only. Never run these writes against a real school. */
public final class TimetableDraftHttpTest {
    static int passed;
    static void check(String name,boolean ok){if(!ok)throw new AssertionError(name);passed++;System.out.println("PASS "+name);}
    public static void main(String[] args)throws Exception{
        String server=System.getProperty("server","");URI uri=new URI(server);
        if(!"127.0.0.1".equals(uri.getHost()) || uri.getPort()<1024)throw new IllegalArgumentException("loopback synthetic server required");
        String date="2026-03-02";Net.Joined joined=new Net(server,"").join("7A-A","Schedule acceptance");Net net=new Net(server,joined.token);
        Board before=net.day(date);check("synthetic class loaded",before.lessons.size()==5);
        Board.Row first=before.lessons.get(0);String lessonId=first.lessonId,cellId=first.cellId;
        Net.Resp hw=net.ops(Arrays.asList(Json.map("cellId",cellId,"opId","schedule_test_homework","kind","add","text","This assignment follows its lesson")));
        check("synthetic homework fixture accepted",hw.ok() && net.day(date).row(cellId).cell.entries.size()==1);
        TimetableDraft d=TimetableDraft.fromDay(date,net.rawDay(date));d.move(0,1);
        Map<String,Object> payload=d.payload(false);Net.Resp moved=net.timetable(payload);
        check("real batch endpoint accepts reordered draft",moved.ok());
        Board after=net.day(date);
        check("lesson id moves without replacement",after.lessons.get(1).lessonId.equals(lessonId) && after.lessons.get(1).cellId.equals(cellId));
        check("time positions do not travel with subjects",after.lessons.get(0).startTime.equals(before.lessons.get(0).startTime) && after.lessons.get(1).startTime.equals(before.lessons.get(1).startTime));
        check("homework survives reorder",after.row(cellId).cell.entries.stream().anyMatch(e->e.text.equals("This assignment follows its lesson")));
        check("lost-response replay is accepted",net.timetable(payload).ok());
        // Independent editors need independent retry ids; restore() deliberately preserves one transaction.
        TimetableDraft a=TimetableDraft.fromDay(date,net.rawDay(date)),b=TimetableDraft.fromDay(date,net.rawDay(date));
        a.active().get(0).subject="History revised";b.active().get(0).subject="A stale correction";
        check("first concurrent editor saves",net.timetable(a.payload(false)).ok());Net.Resp stale=net.timetable(b.payload(false));
        System.out.println("STALE RESPONSE status="+stale.status+" body="+stale.body);
        check("stale editor is refused, not silently overwritten",!stale.ok() && stale.error().equals("stale-timetable"));
        check("first correction remains visible",net.day(date).lessons.get(0).subject.equals("History revised"));
        d=TimetableDraft.fromDay(date,net.rawDay(date));d.active().get(0).subject="Monday history";
        Map<String,Object> recurringPayload=d.payload(true);
        check("dated changes and recurring default save atomically",net.timetable(recurringPayload).ok());
        check("recurring transaction replays safely",net.timetable(recurringPayload).ok());
        check("next matching weekday uses the new default",net.day("2026-03-09").lessons.stream().anyMatch(r->r.subject.equals("Monday history")));
        TimetableDraft defaultA=TimetableDraft.fromDay(date,net.rawDay(date)),defaultB=TimetableDraft.fromDay(date,net.rawDay(date));
        defaultA.active().get(0).subject="Updated weekly history";
        check("another weekly default can be saved",net.timetable(defaultA.payload(true)).ok());
        Net.Resp staleDefault=net.timetable(defaultB.payload(true));
        check("stale weekly default is refused",staleDefault.status==409 && staleDefault.error().equals("stale-default"));
        d=TimetableDraft.fromDay(date,net.rawDay(date));Lesson removed=d.active().get(0);String removedId=removed.lessonId;removed.deleted=true;
        check("cancel batch accepted",net.timetable(d.payload(false)).ok());
        d=TimetableDraft.fromDay(date,net.rawDay(date));check("saved deletion is absent from diary and editor",d.find(removedId)==null);
        Map<String,Object> archive=Json.obj(net.get("/api/cells/"+removed.cellId).json.get("cell"));
        Lesson restore=removed.copy();restore.opId=new Lesson().opId;restore.originalCanceled=true;restore.deleted=false;restore.heads.clear();
        for(Map<String,Object> version:Json.objs(Json.obj(archive.get("occurrence")),"versions"))if(Json.bool(version,"head",false)&&Json.bool(version,"live",false))restore.heads.add((int)Json.num(version,"seq",0));
        d.lessons.add(restore);check("explicit historical restoration preserves compatibility",net.timetable(d.payload(false)).ok());
        check("restore keeps lesson identity",net.day(date).lessons.stream().anyMatch(r->r.lessonId.equals(removedId) && r.acceptsEdits()));
        d=TimetableDraft.fromDay(date,net.rawDay(date));Lesson fresh=new Lesson();fresh.subject="Test laboratory";fresh.startTime=d.nextTime();d.lessons.add(fresh);
        check("new lesson claim accepted",net.timetable(d.payload(false)).ok());
        check("new lesson appears on its selected date",net.day(date).lessons.stream().anyMatch(r->r.subject.equals("Test laboratory")));
        // Exact native draft shape for the missing-first-lesson correction: claim precedes amendments.
        d=TimetableDraft.fromDay(date,net.rawDay(date));int existingCount=d.active().size();
        Lesson assembly=new Lesson();assembly.subject="Missing first lesson";assembly.startTime="08:00";d.lessons.add(0,assembly);
        Map<String,Object> insertion=d.payload(false);
        check("native insertion sends claim before shifts",Json.str(Json.objs(insertion,"ops").get(0),"kind","").equals("claim"));
        Net.Resp inserted=net.timetable(insertion);check("native missing-first-lesson draft saves",inserted.ok());
        Board corrected=net.day(date);
        check("corrected day contains first lesson plus all originals",corrected.lessons.size()==existingCount+1 && corrected.lessons.get(0).subject.equals("Missing first lesson"));
        check("existing assignment survives insertion",corrected.row(cellId).cell.entries.stream().anyMatch(e->e.text.equals("This assignment follows its lesson")));
        // Mixed replacement, using the same serializable native draft and recurring payload as the Pixel.
        d=TimetableDraft.fromDay(date,net.rawDay(date));Lesson eighth=new Lesson();eighth.subject="Eighth baseline";eighth.startTime="15:30";d.lessons.add(eighth);
        check("bulk fixture has eight original lessons",net.timetable(d.payload(false)).ok());
        d=TimetableDraft.fromDay(date,net.rawDay(date));List<Lesson> originals=d.active();
        List<Lesson> replacement=new ArrayList<>();String[] starts={"08:00","08:55","09:55","10:55","11:30","12:40","13:30"};
        int[] source={0,-1,2,-1,5,6,-1};
        for(int i=0;i<source.length;i++){Lesson row=source[i]<0?new Lesson():originals.get(source[i]);if(source[i]<0)row.subject="Replacement "+i;row.startTime=starts[i];replacement.add(row);}
        for(int i:new int[]{1,3,4,7}){Lesson row=originals.get(i);row.deleted=true;replacement.add(row);}
        d.lessons.clear();d.lessons.addAll(replacement);Map<String,Object> bulk=d.payload(true);Net.Resp bulkSaved=net.timetable(bulk);
        check("native remove-four/add-three/reorder/retime recurring draft saves",bulkSaved.ok());
        TimetableDraft saved=TimetableDraft.fromDay(date,net.rawDay(date));
        check("native reload contains only the seven current lessons",saved.active().size()==7 && saved.lessons.size()==7);
        check("mixed native recurring retry is idempotent",net.timetable(bulk).ok());
        System.out.println("TIMETABLE HTTP RESULT "+passed+" passed, 0 failed");
    }
}
