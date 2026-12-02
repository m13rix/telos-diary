package com.telos.localoplog.it;

import com.telos.localoplog.core.Board;
import com.telos.localoplog.core.Engine;
import com.telos.localoplog.core.Fold;
import com.telos.localoplog.core.Journal;
import com.telos.localoplog.core.Json;
import com.telos.localoplog.core.Net;
import com.telos.localoplog.core.Statement;

import java.io.File;
import java.nio.file.Files;
import java.util.ArrayList;
import java.util.Arrays;
import java.util.Base64;
import java.util.LinkedHashMap;
import java.util.List;
import java.util.Map;

/** Focused attachment checks: local fold/journal/cache semantics, then an optional live probe. */
public final class AttachmentCoreTest {
    private static int pass, fail;

    public static void main(String[] args) throws Exception {
        localCanonical();
        localJournalAndCache();
        localEngineValidation();
        String server = System.getProperty("server", "");
        if (!server.isEmpty()) live(server, System.getProperty("date", "2026-03-02"));
        System.out.println("ATTACHMENT CORE RESULT " + pass + " passed, " + fail + " failed");
        System.exit(fail == 0 ? 0 : 1);
    }

    static void check(String id, boolean ok, String detail) {
        if (ok) pass++; else fail++;
        System.out.println((ok ? "PASS " : "FAIL ") + id + " :: " + detail);
    }

    static Board.Attachment file(String id, String name, long size, String type) {
        Board.Attachment a = new Board.Attachment();
        a.id = id;
        a.name = name;
        a.size = size;
        a.contentType = type;
        a.url = "/api/attachments/" + id;
        return a;
    }

    static void localCanonical() {
        Board b = new Board();
        Board.Row row = new Board.Row();
        row.cellId = "cel_x";
        Board.EntryRow e = new Board.EntryRow();
        e.text = "line";
        row.cell.entries.add(e);
        b.lessons.add(row);
        Map<String, Object> before = b.canon();
        check("C1.emptyAttachmentsKeepOldCanon", !Json.write(before).contains("attachments"),
                Json.write(before));

        e.attachments.add(file("att_0123456789abcdef", "a.png", 3, "image/png"));
        Map<String, Object> after = b.canon();
        check("C2.canonHasIdsOnly", Json.write(after).contains("att_0123456789abcdef")
                        && !Json.write(after).contains("a.png"), Json.write(after));

        Board two = new Board();
        Board.Row row2 = new Board.Row();
        row2.cellId = "cel_x";
        Board.EntryRow one = new Board.EntryRow();
        one.text = "one";
        one.attachments.add(file("att_0123456789abcdef", "a.png", 3, "image/png"));
        Board.EntryRow twoRow = new Board.EntryRow();
        twoRow.text = "two";
        twoRow.attachments.add(file("att_fedcba9876543210", "b.png", 4, "image/png"));
        row2.cell.entries.add(one);
        row2.cell.entries.add(twoRow);
        two.lessons.add(row2);
        String beforeSwap = Json.write(two.canon());
        List<Board.Attachment> swap = new ArrayList<>(one.attachments);
        one.attachments.clear();
        one.attachments.addAll(twoRow.attachments);
        twoRow.attachments.clear();
        twoRow.attachments.addAll(swap);
        String afterSwap = Json.write(two.canon());
        check("C2b.fileAssociationIsCanonical", !beforeSwap.equals(afterSwap),
                beforeSwap + " -> " + afterSwap);
    }

    static void localJournalAndCache() throws Exception {
        File dir = Files.createTempDirectory("att-core").toFile();
        Journal j = new Journal(new File(dir, "journal"), "k");
        Statement s = new Statement();
        s.id = "s_0123456789abcdef";
        s.kind = Statement.ADD;
        s.cellId = "cel_x";
        s.text = Engine.FILE_ONLY_TEXT;
        s.createdAt = 1;
        s.attachments.add(file("att_0123456789abcdef", "a.png", 3, "image/png"));
        j.append(s.toMap());
        List<Statement> loaded = j.load();
        check("C3.journalKeepsAttachmentMetadata", loaded.size() == 1
                        && loaded.get(0).attachments.size() == 1
                        && "att_0123456789abcdef".equals(loaded.get(0).attachments.get(0).id)
                        && "a.png".equals(loaded.get(0).attachments.get(0).name)
                        && loaded.get(0).attachments.get(0).size == 3,
                loaded.isEmpty() ? "no statement" : Json.write(loaded.get(0).toMap()));

        Board.Cell cell = new Board.Cell();
        Board.EntryRow er = new Board.EntryRow();
        er.text = "line";
        er.attachments.add(file("att_0123456789abcdef", "a.png", 3, "image/png"));
        cell.entries.add(er);
        Map<String, Object> cached = Json.map("date", "2026-03-02",
                "lessons", Json.list(Json.map("cellId", "cel_x", "cell", Engine.cellToMap(cell))));
        Board parsed = Net.parseDay(cached);
        check("C4.cacheRoundTripKeepsMetadata", parsed.lessons.size() == 1
                        && parsed.lessons.get(0).cell.entries.get(0).attachments.size() == 1
                        && "a.png".equals(parsed.lessons.get(0).cell.entries.get(0).attachments.get(0).name),
                Json.write(cached));

        Board board = new Board();
        Board.Row r = new Board.Row();
        r.cellId = "cel_x";
        board.lessons.add(r);
        Fold.apply(board, Arrays.asList(s));
        check("C5.foldShowsLocalFileOnlyLine", board.lessons.get(0).cell.entries.size() == 1
                        && Engine.FILE_ONLY_TEXT.equals(board.lessons.get(0).cell.entries.get(0).text)
                        && board.lessons.get(0).cell.entries.get(0).attachments.size() == 1,
                Json.write(board.canon()));
    }

    static void localEngineValidation() throws Exception {
        File dir = Files.createTempDirectory("att-engine").toFile();
        Engine.Session session = new Engine.Session();
        session.baseUrl = "http://127.0.0.1:1";
        session.classId = "7a";
        Engine e = new Engine(dir, session);
        List<Board.Attachment> files = new ArrayList<>();
        files.add(file("att_0123456789abcdef", "a.png", 3, "image/png"));
        Statement s = e.addLine("cel_x", "", files);
        check("C6.fileOnlyTextSynthesized", Engine.FILE_ONLY_TEXT.equals(s.text),
                "text='" + s.text + "'");
        boolean rejected = false;
        try {
            e.addLine("cel_x", repeat("x", 401), files);
        } catch (Engine.Rejected r) {
            rejected = true;
        }
        check("C7.oversizedNameWithFilesRejected", rejected, "no silent substitution");
        List<Board.Attachment> tooMany = new ArrayList<>();
        for (int i = 0; i < 11; i++) tooMany.add(file(String.format("att_%016x", i), "f" + i, 1, "application/octet-stream"));
        rejected = false;
        try {
            e.addLine("cel_x", "text", tooMany);
        } catch (Engine.Rejected r) {
            rejected = true;
        }
        check("C8.moreThanTenRejected", rejected, "count limit");
    }

    static String repeat(String s, int n) {
        StringBuilder b = new StringBuilder();
        for (int i = 0; i < n; i++) b.append(s);
        return b.toString();
    }

    static void live(String server, String date) throws Exception {
        Net.Joined joined = new Net(server, "").join("7A-A", "Attach " + System.currentTimeMillis());
        Engine.Session session = new Engine.Session();
        session.baseUrl = server;
        session.token = joined.token;
        session.participantId = joined.participantId;
        session.classId = joined.classId;
        File dir = Files.createTempDirectory("att-live").toFile();
        Engine engine = new Engine(dir, session);
        Board b = engine.boardFor(date, new Engine.Status());
        if (b.lessons.isEmpty()) { check("L0.fixture", false, "no lessons on " + date); return; }
        String cellId = b.lessons.get(0).cellId;
        byte[] png = Base64.getDecoder().decode(
                "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAFgwJ/lK3O6wAAAABJRU5ErkJggg==");
        String uploadId = "u_" + Long.toHexString(System.nanoTime()) + "abcdef12";
        Net net = new Net(server, joined.token);
        Board.Attachment uploaded = net.uploadAttachment(cellId, "pixel.png", "image/png", png, uploadId);
        check("L1.upload", uploaded.id.startsWith("att_") && uploaded.size == png.length
                        && "image/png".equals(uploaded.contentType),
                uploaded.id + " " + uploaded.size + " " + uploaded.contentType);
        Board.Attachment replay = net.uploadAttachment(cellId, "pixel.png", "image/png", png, uploadId);
        check("L2.uploadReplay", replay.id.equals(uploaded.id), replay.id);
        List<Board.Attachment> files = new ArrayList<>();
        files.add(uploaded);
        Statement s = engine.addLine(cellId, "", files);
        check("L3.fileOnlyJournal", Engine.FILE_ONLY_TEXT.equals(s.text) && s.attachments.size() == 1,
                s.text + " files=" + s.attachments.size());
        Engine.Status st = engine.drain();
        Board after = engine.boardFor(date, new Engine.Status());
        Board.EntryRow entry = null;
        for (Board.EntryRow e : after.row(cellId).cell.entries) if (Engine.FILE_ONLY_TEXT.equals(e.text)) entry = e;
        check("L4.sentVisibleWithMetadata", st.pending == 0 && entry != null && entry.attachments.size() == 1
                        && uploaded.id.equals(entry.attachments.get(0).id),
                entry == null ? "no entry" : Json.write(entry.attachments.get(0).toMap()));
        check("L5.canonHasAttachment", Json.write(after.canon()).contains(uploaded.id), Json.write(after.canon()));
        File target = new File(dir, "download.bin");
        Net.Download d = net.downloadAttachment(uploaded.id, target, Net.MAX_ATTACHMENT_BYTES);
        byte[] back = Files.readAllBytes(target.toPath());
        check("L6.downloadBytes", Arrays.equals(png, back) && "image/png".equals(d.contentType),
                d.bytes + " " + d.contentType);
        engine.removeLine(cellId, entry);
        engine.drain();
    }
}
