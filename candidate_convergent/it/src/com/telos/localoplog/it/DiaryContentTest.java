package com.telos.localoplog.it;

import com.telos.localoplog.app.DiaryContent;
import com.telos.localoplog.core.Board;

/** No Android runtime or real account needed for homework/source/completion regressions. */
public final class DiaryContentTest {
    private static int passed;
    private static void check(String name, boolean condition) {
        if (!condition) throw new AssertionError(name);
        passed++;
        System.out.println("PASS " + name);
    }
    private static Board.EntryRow entry(String author, String text, long at) {
        Board.EntryRow e = new Board.EntryRow(); e.author = author; e.text = text; e.lastAt = at; return e;
    }
    private static String source(Board.Row row) { return DiaryContent.source(row, "Teacher", "Not added", "Alex"); }
    public static void main(String[] args) {
        Board.Row row = new Board.Row();
        check("empty homework", DiaryContent.homework(row).isEmpty());
        check("empty source is not a teacher", source(row).equals("Not added"));
        row.cell.headlineSource = "official"; row.cell.headlineKind = "text"; row.cell.headlineText = "§ 3. Упр. 5";
        check("official content preserved verbatim", DiaryContent.homework(row).equals("§ 3. Упр. 5"));
        check("unchanged official source", source(row).equals("Teacher"));
        String original = DiaryContent.fingerprint(row);
        check("fingerprint is not a copy of homework", original.matches("[0-9a-f]{64}"));
        check("fingerprint stable on refresh", original.equals(DiaryContent.fingerprint(row)));
        row.cell.headlineText = "New assignment";
        check("official edit invalidates completion", !original.equals(DiaryContent.fingerprint(row)));
        Board.EntryRow one = entry("Maya", "Read chapter 4", 100);
        Board.EntryRow two = entry("Sam", "Answer questions", 200);
        row.cell.entries.add(two); row.cell.entries.add(one);
        check("community source uses time, not row order", source(row).equals("Sam"));
        check("paragraphs retain order and line breaks", DiaryContent.homework(row).equals("Answer questions\nRead chapter 4"));
        String beforeFiles = DiaryContent.fingerprint(row);
        Board.Attachment file = new Board.Attachment(); file.id = "att_0123456789abcdef"; file.name = "Notes.pdf";
        one.attachments.add(file);
        check("new attachment invalidates completion", !beforeFiles.equals(DiaryContent.fingerprint(row)));
        String withFiles = DiaryContent.fingerprint(row);
        file.name = "Changed display name.pdf";
        check("metadata-only refresh keeps completion", withFiles.equals(DiaryContent.fingerprint(row)));
        Board.EntryRow pending = entry("you", "Offline correction", 0); pending.mine = true; pending.local = true; pending.effect = Board.Effect.PENDING_ADD;
        row.cell.entries.add(pending);
        check("offline edit attributed to the current student", source(row).equals("Alex"));
        pending.effect = Board.Effect.REJECTED;
        check("rejected local edit is not attributed as accepted", source(row).equals("Sam"));
        two.effect = Board.Effect.PENDING_REMOVE;
        check("pending removal does not win attribution", source(row).equals("Maya"));
        one.effect = Board.Effect.BLOCKED;
        check("blocked edit does not win attribution", source(row).equals("Teacher"));
        row.cell.entries.clear(); row.cell.headlineKind = "none";
        check("no-homework state has no fabricated homework text", DiaryContent.homework(row).isEmpty());
        Board.AbsenceRow absence = new Board.AbsenceRow(); absence.author = "Lena"; row.cell.absent.add(absence);
        check("unchanged official no-homework keeps teacher attribution", source(row).equals("Teacher"));
        row.cell.headlineSource = "community";
        check("student no-homework claim has a student source", source(row).equals("Lena"));
        absence.mine = true; absence.author = "you";
        check("local absence has actual student name", source(row).equals("Alex"));
        System.out.println("DIARY CONTENT RESULT " + passed + " passed, 0 failed");
    }
}
