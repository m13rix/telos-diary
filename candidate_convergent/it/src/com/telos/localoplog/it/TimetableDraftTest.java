package com.telos.localoplog.it;

import com.telos.localoplog.app.TimetableDraft;
import com.telos.localoplog.app.TimetableDraft.Lesson;
import com.telos.localoplog.core.Json;
import java.util.*;

/** Read/write contract checks without a real school or Android runtime. */
public final class TimetableDraftTest {
    private static int passed;
    private static void check(String name,boolean value){if(!value)throw new AssertionError(name);passed++;System.out.println("PASS "+name);}
    private static Map<String,Object> lesson(String id,int slot,String time,String name,boolean canceled){
        return Json.map("lessonId","les_"+id,"cellId","cel_"+id,"subject",name,"startTime",time,"slot",slot,"group",id.equals("b")?"2":"",
                "occurrence",Json.map("status",canceled?"canceled":"scheduled","versions",Arrays.asList(Json.map("seq",slot*10,"head",true,"live",true),Json.map("seq",999,"head",false,"live",true))),
                "cell",Json.map("entries",Arrays.asList(Json.map("text","homework "+id))));
    }
    private static TimetableDraft fixture(){return TimetableDraft.fromDay("2026-03-02",Json.map("defaultVersion","v_test","lessons",Arrays.asList(
            lesson("a",1,"08:00","History",false),lesson("b",2,"08:55","Math",false),lesson("c",3,"09:50","English",false))));}
    private static List<Map<String,Object>> ops(TimetableDraft d,boolean recurring){return Json.objs(d.payload(recurring),"ops");}
    public static void main(String[] args){
        TimetableDraft d=fixture();
        check("fresh board is not dirty",!d.changed());check("unchanged dated save has no ops",ops(d,false).isEmpty());
        check("only live heads are retained",d.lessons.get(0).heads.equals(Arrays.asList(10)));
        String firstOp=d.lessons.get(0).opId,defaultOp=d.defaultOpId;
        d.move(0,2);
        check("move reorders the lesson identities",d.active().get(2).lessonId.equals("les_a") && d.active().get(0).lessonId.equals("les_b"));
        check("time positions stay fixed",d.active().get(0).startTime.equals("08:00") && d.active().get(1).startTime.equals("08:55") && d.active().get(2).startTime.equals("09:50"));
        check("homework stays with its lesson",d.active().get(2).summary.equals("homework a"));
        check("group stays with its lesson",d.active().get(0).group.equals("2"));
        check("all changed slots use amend, never re-create",ops(d,false).size()==3 && ops(d,false).stream().allMatch(m->"amend".equals(m.get("kind"))));
        Map<String,Object> moved=ops(d,false).get(2);
        check("moved homework identity is preserved",moved.get("lineageId").equals("les_a") && moved.get("cellId").equals("cel_a"));
        check("original expected heads are sent",Json.arr(moved,"expectedHeads").equals(Arrays.asList(10)) && Json.arr(moved,"supersedes").equals(Arrays.asList(10)));
        check("move retains op id",moved.get("opId").equals(firstOp));
        d.move(2,0);check("inverse move returns to unchanged",!d.changed());
        String snapshot=d.serialize();Lesson b=d.find("les_b");b.deleted=true;
        check("delete is only a draft change",d.changed() && d.lessons.size()==3 && d.active().size()==2);
        Map<String,Object> removed=ops(d,false).get(0);
        check("deletion preserves the original cancellation slot",removed.get("status").equals("canceled") && ((Number)removed.get("slot")).intValue()==2);
        d.move(1,0);
        check("hidden deleted row never moves into live slots",d.active().get(0).lessonId.equals("les_c") && d.lessons.get(1).deleted);
        check("active time positions ignore removed rows",d.active().get(0).startTime.equals("08:00") && d.active().get(1).startTime.equals("09:50") && b.startTime.equals("08:55"));
        b.deleted=false;check("restore keeps original identity",d.active().get(1)==b && b.cellId.equals("cel_b"));
        d=TimetableDraft.restore(snapshot);check("undo snapshot restores exact model",snapshot.equals(d.serialize()) && !d.changed());
        check("rotation preserves recurring retry identity",d.defaultOpId.equals(defaultOp));
        d.lessons.get(1).subject="Algebra";d.lessons.get(1).group="3";
        check("rename/group edit generates one patch",ops(d,false).size()==1 && ops(d,false).get(0).get("subject").equals("Algebra"));
        check("edit preserves original baseline",d.lessons.get(1).originalSubject.equals("Math") && d.lessons.get(1).originalGroup.equals("2"));
        TimetableDraft restored=TimetableDraft.restore(d.serialize());
        check("rotation retains draft payload exactly",Json.write(restored.payload(true)).equals(Json.write(d.payload(true))));
        Map<String,Object> recurring=Json.obj(d.payload(true).get("recurring"));
        check("recurrence uses expected default version",recurring.get("expectedVersion").equals("v_test"));
        Map<String,Object> source=Json.objs(recurring,"slots").get(1);
        check("recurrence retains source coordinates",source.get("sourceSubject").equals("Math") && source.get("sourceGroup").equals("2") && source.get("sourceTime").equals("08:55") && ((Number)source.get("sourceSlot")).intValue()==2);
        Lesson fresh=new Lesson();fresh.subject="Biology";fresh.startTime=d.nextTime();d.lessons.add(fresh);
        check("new lesson gets next time",fresh.startTime.equals("10:45"));
        Map<String,Object> claim=ops(d,false).get(ops(d,false).size()-1);
        check("new lesson uses claim without old identity",claim.get("kind").equals("claim") && !claim.containsKey("lineageId") && !claim.containsKey("expectedHeads"));
        fresh.deleted=true;check("removed new lesson does not produce a cancellation",ops(d,false).stream().noneMatch(m->fresh.opId.equals(m.get("opId"))));
        d=fixture();Lesson scratch=new Lesson();scratch.subject="A";scratch.startTime="10:45";d.lessons.add(scratch);scratch.deleted=true;
        check("add then remove has no net change",!d.changed());
        d=fixture();d.lessons.get(0).subject=" ";boolean rejected=false;try{d.payload(false);}catch(IllegalArgumentException e){rejected=true;}check("blank subject cannot be sent",rejected);
        check("time validation bounds",TimetableDraft.validTime("00:00") && TimetableDraft.validTime("23:59") && !TimetableDraft.validTime("24:00") && !TimetableDraft.validTime("08:60") && !TimetableDraft.validTime("8:00"));
        TimetableDraft canceled=TimetableDraft.fromDay("2026-03-02",Json.map("lessons",Arrays.asList(lesson("a",1,"08:00","A",false),lesson("b",2,"08:55","B",true))));
        check("already canceled row needs no operation",!canceled.changed() && canceled.active().size()==1);
        canceled.lessons.get(1).deleted=false;
        check("restored original cancellation is scheduled amend",ops(canceled,false).size()==1 && ops(canceled,false).get(0).get("status").equals("scheduled"));
        boolean fork=false;try{TimetableDraft.fromDay("2026-03-02",Json.map("lessons",Arrays.asList(Json.map("occurrence",Json.map("fork",Json.map("versions",2))))));}catch(IllegalArgumentException e){fork=true;}
        check("competing versions cannot become an editable baseline",fork);
        System.out.println("TIMETABLE DRAFT RESULT "+passed+" passed, 0 failed");
    }
}
