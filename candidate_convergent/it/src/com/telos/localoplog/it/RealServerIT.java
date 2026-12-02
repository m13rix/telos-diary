package com.telos.localoplog.it;

import com.telos.localoplog.core.Board;
import com.telos.localoplog.core.Converge;
import com.telos.localoplog.core.Engine;
import com.telos.localoplog.core.Fold;
import com.telos.localoplog.core.Json;
import com.telos.localoplog.core.Journal;
import com.telos.localoplog.core.Net;
import com.telos.localoplog.core.Statement;

import java.io.File;
import java.io.FileOutputStream;
import java.io.FileInputStream;
import java.io.IOException;
import java.io.InputStream;
import java.io.OutputStream;
import java.net.HttpURLConnection;
import java.net.URL;
import java.nio.charset.StandardCharsets;
import java.nio.file.Files;
import java.util.ArrayList;
import java.util.LinkedHashMap;
import java.util.List;
import java.util.Map;

/**
 * Acceptance for the local-op-log client: the client's own code, the real candidate3 server, HTTP on
 * a real socket, and a proxy that can take the network away or lose a response after the server has
 * already committed. No assertion here reads an internal state the server could not produce.
 */
public final class RealServerIT {
    static final String SERVER = System.getProperty("server", "http://127.0.0.1:7899");
    /** The operator credential of the server under test (only used to grant a steward role). */
    static final String OP_TOKEN = System.getProperty("opToken", "op-probe-token");
    static final String DATE = "2026-03-02";
    static final String RUN = Long.toString(System.currentTimeMillis(), 36);
    static File ROOT;
    static FlakyProxy proxy;
    static String PROXY;
    static int seq;
    static int pass;
    static int fail;
    static final List<String> lines = new ArrayList<>();

    public static void main(String[] args) throws Exception {
        if (args.length > 0 && args[0].equals("--crash")) {
            crashChild(new File(args[1]), args[2]);
            return;
        }
        ROOT = new File(System.getProperty("it.root", "build/it/" + RUN));
        ROOT.mkdirs();
        int port = new URL(SERVER).getPort();
        proxy = new FlakyProxy("127.0.0.1", port);
        PROXY = "http://127.0.0.1:" + proxy.port();
        say("server " + SERVER + "  proxy " + PROXY + "  root " + ROOT.getAbsolutePath());

        t0_parse();
        t1_crashDurability();
        t2_offlineAlgebra();
        t3_staleRow();
        t4_duplicateText();
        t5_reportAnswers();
        t6_restoreAll();
        t7_sessionExpiry();
        t8_refused();
        t9_held();
        t10_divergence();
        t11_lostResponse();
        t12_tornTail();
        t13_largeQueue();
        t14_envelopeRefusal();
        t15_escalation();
        t16_convergence();
        t17_checkpoint();
        t18_noGuessingUndo();
        t19_sentLineDoesNotVanish();
        t20_pendingAbsenceDoesNotHideLines();
        t21_partialRemoveIsNotADeletion();
        t22_noDuplicateAcrossIdentity();
        t23_cancelledLessonIsReadOnly();
        t24_provenanceParsed();

        say("");
        say("RESULT " + pass + " passed, " + fail + " failed");
        Json.writeFile(new File(ROOT, "IT-RESULTS.json"),
                Json.write(Json.map("run", RUN, "passed", pass, "failed", fail, "lines", lines)));
        System.exit(fail == 0 ? 0 : 1);
    }

    // ---------------------------------------------------------------- harness

    static void check(String id, boolean ok, String detail) {
        if (ok) pass++; else fail++;
        say((ok ? "PASS " : "FAIL ") + id + " :: " + detail);
    }

    static void say(String s) {
        System.out.println(s);
        lines.add(s);
    }

    static final class Ctx {
        final Engine engine;
        final String token;
        final String pid;

        Ctx(Engine e, String token, String pid) {
            this.engine = e;
            this.token = token;
            this.pid = pid;
        }
    }

    static Ctx client(String name) throws IOException {
        Net.Joined j = new Net(SERVER, "").join("7A-A", name + " " + RUN);
        Engine.Session s = new Engine.Session();
        s.baseUrl = PROXY;
        s.token = j.token;
        s.participantId = j.participantId;
        s.name = name;
        s.classId = j.classId;
        Engine e = new Engine(new File(ROOT, "c" + (++seq)), s);
        return new Ctx(e, j.token, j.participantId);
    }

    static Board serverBoard(String token) throws IOException {
        return new Net(SERVER, token).day(DATE);
    }

    static Board.Cell serverCell(String token, String cellId) throws IOException {
        Board.Row r = serverBoard(token).row(cellId);
        return r == null ? null : r.cell;
    }

    /** Every lesson the server returned for this reader is readable and writable by them. */
    static String cellIdFor(Board b, int index) {
        return b.lessons.get(index % b.lessons.size()).cellId;
    }

    static boolean hasEntry(Board.Cell c, String text) {
        if (c == null) return false;
        for (Board.EntryRow e : c.entries) if (e.text.equals(text)) return true;
        return false;
    }

    static Board.EntryRow findEntry(Board b, String cellId, String text) {
        Board.Row r = b.row(cellId);
        if (r == null) return null;
        for (Board.EntryRow e : r.cell.entries) if (text.equals(e.text)) return e;
        return null;
    }

    static Board.RemovedRow findRemoved(Board b, String cellId, String text) {
        Board.Row r = b.row(cellId);
        if (r == null) return null;
        for (Board.RemovedRow x : r.cell.removed) if (text.equals(x.text)) return x;
        return null;
    }

    static int opSeq(Net.Resp r) {
        List<Map<String, Object>> results = Json.objs(r.json, "results");
        if (results.isEmpty()) return 0;
        return (int) Json.num(Json.obj(results.get(0).get("op")), "seq", 0);
    }

    static Map<String, Object> op(String cellId, String opId, String kind, String text, List<Integer> targets) {
        Map<String, Object> m = new LinkedHashMap<>();
        m.put("cellId", cellId);
        m.put("opId", opId);
        m.put("kind", kind);
        if (text != null) m.put("text", text);
        if (targets != null) m.put("targets", targets);
        return m;
    }

    static Map<String, Object> postJson(String path, String token, Map<String, Object> body) throws IOException {
        HttpURLConnection c = (HttpURLConnection) new URL(SERVER + path).openConnection();
        c.setRequestMethod("POST");
        if (token != null) c.setRequestProperty("Authorization", "Bearer " + token);
        c.setRequestProperty("x-operator-token", OP_TOKEN);
        c.setRequestProperty("Content-Type", "application/json");
        byte[] payload = Json.write(body).getBytes(StandardCharsets.UTF_8);
        c.setDoOutput(true);
        try (OutputStream o = c.getOutputStream()) { o.write(payload); }
        int status = c.getResponseCode();
        InputStream in = status >= 400 ? c.getErrorStream() : c.getInputStream();
        Map<String, Object> out;
        try {
            out = Json.obj(Json.parse(readAll(in)));
        } catch (RuntimeException e) {
            out = new LinkedHashMap<>();
        }
        out.put("_status", status);
        return out;
    }

    static Map<String, Object> getJson(String path, String token) throws IOException {
        HttpURLConnection c = (HttpURLConnection) new URL(SERVER + path).openConnection();
        if (token != null) c.setRequestProperty("Authorization", "Bearer " + token);
        try {
            return Json.obj(Json.parse(readAll(c.getInputStream())));
        } catch (RuntimeException e) {
            return new LinkedHashMap<>();
        }
    }

    static String readAll(InputStream in) throws IOException {
        if (in == null) return "";
        StringBuilder b = new StringBuilder();
        byte[] buf = new byte[4096];
        int n;
        while ((n = in.read(buf)) != -1) b.append(new String(buf, 0, n, StandardCharsets.UTF_8));
        return b.toString();
    }

    static String stateOf(Engine e, String id) {
        for (Statement s : e.statements()) if (s.id.equals(id)) return s.state;
        return "?";
    }

    static String errorOf(Engine e, String id) {
        for (Statement s : e.statements()) if (s.id.equals(id)) return s.error;
        return "?";
    }

    // ---------------------------------------------------------------- T0

    static void t0_parse() throws Exception {
        Ctx a = client("Parse");
        Engine.Status st = new Engine.Status();
        Board b = a.engine.boardFor(DATE, st);
        int whole = 0;
        for (Board.Row r : b.lessons) if (r.group.isEmpty()) whole++;
        check("T0.day", b.lessons.size() == 5 && whole >= 1 && DATE.equals(b.date),
                b.lessons.size() + " lessons (" + whole + " whole-class), class=" + b.className + ", today=" + b.today);
        Board.Row first = b.lessons.get(0);
        check("T0.fields", !first.cellId.isEmpty() && !first.subject.isEmpty() && !first.startTime.isEmpty()
                        && first.cellId.startsWith("cel_"),
                first.cellId + " " + first.startTime + " " + first.subject + " group='" + first.group + "'");
        Board saved = a.engine.preview(DATE);
        check("T0.cacheWritten", saved.fetchedAt > 0 && !saved.fromServer
                        && b.lessons.size() == saved.lessons.size(),
                "the board the server returned is cached for offline reading");
    }

    // ---------------------------------------------------------------- T1

    static void t1_crashDurability() throws Exception {
        File dir = new File(ROOT, "crash");
        dir.mkdirs();
        ProcessBuilder pb = new ProcessBuilder(
                new File(System.getProperty("java.home"), "bin/java").getAbsolutePath(),
                "-cp", System.getProperty("java.class.path"),
                RealServerIT.class.getName(), "--crash", dir.getAbsolutePath(), PROXY);
        pb.redirectErrorStream(true);
        Process p = pb.start();
        String out = new String(p.getInputStream().readAllBytes(), StandardCharsets.UTF_8).trim();
        int code = p.waitFor();
        check("T1.killed", code == 137 && out.contains("saved"),
                "child halted with " + code + " after printing '" + out + "'");
        Journal j = new Journal(new File(dir, "journal"), Journal.classKey(PROXY, "7a"));
        List<Statement> after = j.load();
        check("T1.survived", after.size() == 1
                        && "Строка, пережившая kill -9".equals(after.get(0).text)
                        && Statement.UNSENT.equals(after.get(0).state),
                after.size() + " statement(s) recovered: "
                        + (after.isEmpty() ? "-" : after.get(0).text + " state=" + after.get(0).state));
        byte[] raw = Files.readAllBytes(j.file().toPath());
        check("T1.intactLine", raw.length > 0 && raw[raw.length - 1] == '\n',
                raw.length + " bytes and the last line is whole");
    }

    static void crashChild(File dir, String baseUrl) {
        Engine.Session s = new Engine.Session();
        s.baseUrl = baseUrl;
        s.token = "unused";
        s.classId = "7a";
        Engine e = new Engine(dir, s);
        try {
            e.addLine("cel_7a_20260302_1", "Строка, пережившая kill -9");
        } catch (Engine.Rejected r) {
            System.out.println("rejected " + r.getMessage());
            System.out.flush();
            Runtime.getRuntime().halt(2);
        }
        System.out.println("saved");
        System.out.flush();
        Runtime.getRuntime().halt(137);
    }

    // ---------------------------------------------------------------- T2

    static void t2_offlineAlgebra() throws Exception {
        Ctx a = client("Offline");
        Engine.Status st0 = new Engine.Status();
        Board online = a.engine.boardFor(DATE, st0);
        String cell = cellIdFor(online, 0);
        String text = "Строка, которую я передумал писать " + RUN;

        proxy.pause();
        Engine.Status st = new Engine.Status();
        Board offline = a.engine.boardFor(DATE, st);
        check("T2.offlineCache", offline.lessons.size() == 5 && st.offline,
                "offline board from cache: " + offline.lessons.size() + " lessons, status='" + st.error + "'");

        a.engine.addLine(cell, text);
        Engine.Status st2 = new Engine.Status();
        Board afterAdd = a.engine.boardFor(DATE, st2);
        Board.EntryRow row = findEntry(afterAdd, cell, text);
        check("T2.localRow", row != null && row.local && row.effect == Board.Effect.PENDING_ADD && st2.pending == 1,
                row == null ? "no local row" : "'" + row.text + "' effect=" + row.effect + " pending=" + st2.pending);

        a.engine.removeLine(cell, row);
        Board afterRemove = a.engine.boardFor(DATE, new Engine.Status());
        check("T2.withdrawnHere", findEntry(afterRemove, cell, text) == null,
                "withdrawn before sending: the line is gone from the board, the queue still has to be drained");

        proxy.resume();
        Engine.Status drained = a.engine.drain();
        check("T2.neverSent", !hasEntry(serverCell(a.token, cell), text),
                "the class never saw the withdrawn sentence");
        check("T2.queueEmpty", drained.pending == 0, "pending after drain = " + drained.pending);
        String diff = Board.diff(a.engine.boardFor(DATE, new Engine.Status()).canon(), serverBoard(a.token).canon());
        check("T2.foldEqualsServer", diff == null, diff == null ? "client board == server board" : diff);
    }

    // ---------------------------------------------------------------- T3

    static void t3_staleRow() throws Exception {
        Ctx a = client("Stale");
        Board b = a.engine.boardFor(DATE, new Engine.Status());
        String cell = cellIdFor(b, 1);
        String text = "Строка, добавленная и убранная сразу " + RUN;
        a.engine.addLine(cell, text);
        Board preview = a.engine.preview(DATE);
        Board.EntryRow row = findEntry(preview, cell, text);
        Engine.Status st = a.engine.drain();
        check("T3.sent", st.pending == 0 && hasEntry(serverCell(a.token, cell), text),
                "add delivered while the UI still held the local row; pending=" + st.pending);
        a.engine.removeLine(cell, row);
        Engine.Status st2 = a.engine.drain();
        check("T3.removed", st2.pending == 0 && !hasEntry(serverCell(a.token, cell), text),
                "one tap removed the delivered line (pending=" + st2.pending + ")");
        String diff = Board.diff(a.engine.boardFor(DATE, new Engine.Status()).canon(), serverBoard(a.token).canon());
        check("T3.foldEqualsServer", diff == null, diff == null ? "client board == server board" : diff);
    }

    // ---------------------------------------------------------------- T4

    static void t4_duplicateText() throws Exception {
        Ctx a = client("DupA");
        Ctx b = client("DupB");
        Board board = a.engine.boardFor(DATE, new Engine.Status());
        String cell = cellIdFor(board, 2);
        String text = "Одна и та же строка от двух учеников " + RUN;
        new Net(SERVER, b.token).ops(List.of(op(cell, "s_dup_b_" + RUN, "add", text, null)));
        check("T4.seed", hasEntry(serverCell(a.token, cell), text), "classmate's line is on the server");
        a.engine.boardFor(DATE, new Engine.Status()); // A sees it once, then the corridor loses the signal

        proxy.pause();
        a.engine.addLine(cell, text);
        Board merged = a.engine.boardFor(DATE, new Engine.Status());
        Board.EntryRow row = findEntry(merged, cell, text);
        check("T4.merged", row != null && row.effect == Board.Effect.PENDING_ADD && !row.local,
                row == null ? "no row" : "one merged row, effect=" + row.effect + " addSeqs=" + row.addSeqs);
        a.engine.removeLine(cell, row);
        proxy.resume();
        Engine.Status st = a.engine.drain();
        check("T4.noRevival", !hasEntry(serverCell(a.token, cell), text),
                "the phone's own unsent duplicate did not resurrect the line (pending=" + st.pending + ")");
        String diff = Board.diff(a.engine.boardFor(DATE, new Engine.Status()).canon(), serverBoard(a.token).canon());
        check("T4.foldEqualsServer", diff == null, diff == null ? "client board == server board" : diff);
    }

    // ---------------------------------------------------------------- T5

    static void t5_reportAnswers() throws Exception {
        Ctx a = client("Reporter");
        Board b = a.engine.boardFor(DATE, new Engine.Status());
        String cell = cellIdFor(b, 3);
        String text = "Строка, на которую жалуются " + RUN;
        a.engine.addLine(cell, text);
        a.engine.drain();
        Board board = a.engine.boardFor(DATE, new Engine.Status());
        Board.EntryRow row = findEntry(board, cell, text);
        // Same reason twice: the server dedupes and drops the second note. That must be said, not
        // smoothed over. (A changed reason is an escalation and is handled in T15.)
        a.engine.reportLine(cell, row, "wrong", "");
        Engine.Status s1 = a.engine.drain();
        a.engine.reportLine(cell, row, "wrong", "второй раз, с пояснением");
        Engine.Status s2 = a.engine.drain();

        Map<String, Object> mine = getJson("/api/reports/mine", a.token);
        List<Map<String, Object>> reports = Json.objs(mine, "reports");
        check("T5.serverStoredOne", reports.size() == 1 && "wrong".equals(Json.str(reports.get(0), "reason", "")),
                reports.size() + " report(s), reason='" + (reports.isEmpty() ? "-" : Json.str(reports.get(0), "reason", "")) + "'");

        Statement second = null;
        for (Statement s : a.engine.statements()) {
            if (Statement.REPORT.equals(s.kind) && s != null && s.note != null && s.note.startsWith("второй")) second = s;
        }
        check("T5.dedupeVisible", second != null && second.reportAnswer != null
                        && second.reportAnswer.startsWith("deduped")
                        && second.effectNote != null && second.effectNote.contains("already"),
                second == null ? "no second report" : "answer=" + second.reportAnswer + " note=" + second.effectNote);
        check("T5.notSilent", s2.notices.toString().contains("already"),
                "reported, not swallowed: " + s2.notices);
        check("T5.firstSaved", s1.notices.toString().contains("stored"), "first report: " + s1.notices);
    }

    // ---------------------------------------------------------------- T6

    static void t6_restoreAll() throws Exception {
        Ctx a = client("RestoreA");
        Ctx b = client("RestoreB");
        Ctx c = client("RestoreC");
        Board board = a.engine.boardFor(DATE, new Engine.Status());
        String cell = cellIdFor(board, 4);
        String text = "Строка, которую убрали двое " + RUN;
        int seq = opSeq(new Net(SERVER, a.token).ops(List.of(op(cell, "s_res_a_" + RUN, "add", text, null))));
        new Net(SERVER, b.token).ops(List.of(op(cell, "s_res_b_" + RUN, "remove", null, List.of(seq))));
        new Net(SERVER, c.token).ops(List.of(op(cell, "s_res_c_" + RUN, "remove", null, List.of(seq))));
        Board.Cell removed = serverCell(a.token, cell);
        Board.RemovedRow serverRow = null;
        for (Board.RemovedRow r : removed.removed) if (text.equals(r.text)) serverRow = r;
        check("T6.twoRemovers", serverRow != null && serverRow.removedBySeqs.size() == 2,
                serverRow == null ? "no removed row" : "removers=" + serverRow.removedBySeqs + " (one tap would withdraw only the first)");
        Board live = a.engine.boardFor(DATE, new Engine.Status());
        Board.RemovedRow uiRow = findRemoved(live, cell, text);
        List<Statement> statements = a.engine.restoreLine(cell, uiRow);
        Engine.Status st = a.engine.drain();
        check("T6.oneTap", hasEntry(serverCell(a.token, cell), text) && st.pending == 0,
                "one user action (" + statements.size() + " withdraw-remove statements) restored a doubly-removed line");
    }

    // ---------------------------------------------------------------- T7

    static void t7_sessionExpiry() throws Exception {
        Ctx a = client("Expiring");
        Board b = a.engine.boardFor(DATE, new Engine.Status());
        String cell = cellIdFor(b, 0);
        String text = "Строка, пережившая смену сессии " + RUN;
        proxy.pause();
        a.engine.addLine(cell, text);
        proxy.resume();
        a.engine.session().token = "td3_invalid_token_for_the_test";
        Engine.Status s1 = a.engine.drain();
        boolean kept = false;
        for (Statement s : a.engine.statements()) if (text.equals(s.text)) kept = Statement.UNSENT.equals(s.state);
        check("T7.authSurfaced", s1.auth && kept,
                "401 surfaced (auth=" + s1.auth + ") and the statement kept its place (" + kept + ")");

        // A different participant makes the same opId a NEW op, so replaying blindly could duplicate.
        // The cell history lists every opId, so the client proves the statement was never applied and
        // only then replays it. (The outbox candidate's crux, answered with a server-side proof.)
        Net.Joined again = new Net(SERVER, "").join("7A-A", "Expiring " + RUN + " again");
        a.engine.session().token = again.token;
        a.engine.session().participantId = again.participantId;
        Engine.Status s2 = a.engine.drain();
        Statement mine = null;
        for (Statement st : a.engine.statements()) if (text.equals(st.text)) mine = st;
        int assertions = 0;
        for (Board.EntryRow e : serverCell(again.token, cell).entries) {
            if (text.equals(e.text)) assertions = e.assertions;
        }
        check("T7.provedAbsentThenSent", s2.pending == 0 && mine != null
                        && Statement.SENT.equals(mine.state) && assertions == 1,
                "history proved the old session never applied it, so one replay was safe: state="
                        + (mine == null ? "?" : mine.state) + ", assertions=" + assertions);
    }

    // ---------------------------------------------------------------- T22

    /**
     * The cross product of the two failure modes: the server commits a statement, the answer is lost,
     * and the session changes before the retry. Replaying the same opId under a new participant is a
     * NEW op, so an automatic replay would duplicate the sentence. It must not happen.
     */
    static void t22_noDuplicateAcrossIdentity() throws Exception {
        Ctx a = client("CrossA");
        Board b = a.engine.boardFor(DATE, new Engine.Status());
        String cell = cellIdFor(b, 1);
        String text = "Строка на стыке двух сбоев " + RUN;
        Statement st = a.engine.addLine(cell, text);
        Net.Resp r = new Net(SERVER, a.token).ops(List.of(op(cell, st.id, "add", text, null)));
        check("T22.serverCommitted", r.status == 200,
                "the server applied the op under the old participant; the client never saw the answer");

        Net.Joined again = new Net(SERVER, "").join("7A-A", "CrossB " + RUN);
        a.engine.session().token = again.token;
        a.engine.session().participantId = again.participantId;
        a.engine.drain();

        int assertions = 0;
        int seqs = 0;
        for (Board.EntryRow e : serverCell(again.token, cell).entries) {
            if (text.equals(e.text)) { assertions = e.assertions; seqs = e.addSeqs.size(); }
        }
        Statement after = null;
        for (Statement s : a.engine.statements()) if (s.id.equals(st.id)) after = s;
        check("T22.noDuplicate", assertions == 1 && seqs == 1
                        && after != null && Statement.SENT.equals(after.state),
                "history proved the old session applied it: state=" + (after == null ? "?" : after.state)
                        + ", assertions=" + assertions + ", addSeqs=" + seqs + " (a blind replay would make 2)");
        check("T22.markedFromProof", after != null && after.serverSeq != null && after.effectNote != null
                        && after.effectNote.contains("proved"),
                after == null ? "no statement" : "seq=" + after.serverSeq + " note='" + after.effectNote + "'");
    }

    // ---------------------------------------------------------------- T8

    static void t8_refused() throws Exception {
        Ctx a = client("Refused");
        Board b = a.engine.boardFor(DATE, new Engine.Status());
        String cell1 = cellIdFor(b, 0);
        String cell2 = cellIdFor(b, 1);
        String text = "Строка с неверной целью " + RUN;
        a.engine.addLine(cell1, text);
        a.engine.drain();
        int foreign = 0;
        Board.Cell c2 = serverCell(a.token, cell2);
        if (c2 != null && !c2.entries.isEmpty() && !c2.entries.get(0).addSeqs.isEmpty()) {
            foreign = c2.entries.get(0).addSeqs.get(0);
        }
        if (foreign == 0) {
            Net.Resp r = new Net(SERVER, a.token).ops(List.of(op(cell2, "s_ref_seed_" + RUN, "add", "Ловушка " + RUN, null)));
            foreign = opSeq(r);
        }
        String id = "s_bad_" + RUN;
        a.engine.journal().append(Json.map("t", "st", "id", id, "kind", "retract", "cell", cell1,
                "seqs", Json.list(foreign), "at", System.currentTimeMillis()));
        Engine.Status st = a.engine.drain();
        Board after = a.engine.boardFor(DATE, new Engine.Status());
        check("T8.refusedVisible", Statement.FAILED.equals(stateOf(a.engine, id))
                        && findEntry(after, cell1, text) != null,
                "state=" + stateOf(a.engine, id) + " error=" + errorOf(a.engine, id)
                        + "; the line is still shown as homework, not as removed");
        boolean noticed = false;
        for (String n : after.notices) if (n.contains("refused")) noticed = true;
        check("T8.boardSaysSo", noticed, "the board carries the refusal: " + after.notices);
    }

    // ---------------------------------------------------------------- T9

    static void t9_held() throws Exception {
        Ctx a = client("HeldAuthor");
        Ctx c = client("HeldSteward");
        Ctx d = client("HeldPeer");
        Board b = a.engine.boardFor(DATE, new Engine.Status());
        String cell = cellIdFor(b, 3);
        String text = "Строка под модерацией " + RUN;
        a.engine.addLine(cell, text);
        a.engine.drain();
        Board board = a.engine.boardFor(DATE, new Engine.Status());
        a.engine.reportLine(cell, findEntry(board, cell, text), "unsafe", "");
        a.engine.drain();

        postJson("/api/operator/roles", null, Json.map("classId", a.engine.session().classId,
                "participantId", c.pid, "role", "steward", "kind", "grant", "reason", "it"));
        int addSeq = 0;
        for (Board.EntryRow e : serverCell(a.token, cell).entries) if (text.equals(e.text)) addSeq = e.addSeqs.get(0);
        Map<String, Object> hold = postJson("/api/moderation/hold", c.token, Json.map("opId", "s_hold_" + RUN,
                "cellId", cell, "reason", "unsafe", "targets", Json.list(addSeq), "mode", "assertion"));

        Board mine = a.engine.boardFor(DATE, new Engine.Status());
        Board.Cell ca = mine.row(cell).cell;
        Board peer = d.engine.boardFor(DATE, new Engine.Status());
        Board.Cell cp = peer.row(cell).cell;
        check("T9.hold", Json.num(hold, "_status", 0) < 300 && ca.heldCount >= 1,
                "hold applied, author's heldCount=" + ca.heldCount + ", state=" + ca.state);
        check("T9.authorSeesOwn", !ca.held.isEmpty() && text.equals(ca.held.get(0).text) && ca.held.get(0).appealable,
                ca.held.isEmpty() ? "author sees nothing" : "author sees '" + ca.held.get(0).text
                        + "' appealable=" + ca.held.get(0).appealable);
        boolean anyText = false;
        for (Board.HeldRow h : cp.held) if (h.text != null) anyText = true;
        check("T9.peerRedacted", cp.heldCount >= 1 && !cp.held.isEmpty() && !anyText && cp.held.get(0).textWithheld,
                "a classmate sees " + cp.heldCount + " withheld line(s) and not one character of them");
        a.engine.appeal(cell, ca.held.get(0), "other", "пожалуйста, посмотрите ещё раз");
        Engine.Status st = a.engine.drain();
        check("T9.appealSent", st.pending == 0, "the appeal reached the server (pending=" + st.pending + ")");
    }

    // ---------------------------------------------------------------- T10

    static void t10_divergence() throws Exception {
        Ctx a = client("Divergence");
        Ctx b = client("DivergenceB");
        Board board = a.engine.boardFor(DATE, new Engine.Status());
        String cell = cellIdFor(board, 2);
        String text = "Строка для проверки эффекта " + RUN;
        int addSeq = opSeq(new Net(SERVER, a.token).ops(List.of(op(cell, "s_div_a_" + RUN, "add", text, null))));
        new Net(SERVER, b.token).ops(List.of(op(cell, "s_div_b_" + RUN, "remove", null, List.of(addSeq))));
        Board live = a.engine.boardFor(DATE, new Engine.Status());
        a.engine.restoreLine(cell, findRemoved(live, cell, text));
        new Net(SERVER, b.token).ops(List.of(op(cell, "s_div_b2_" + RUN, "remove", null, List.of(addSeq))));
        Engine.Status st = a.engine.drain();
        boolean noted = false;
        for (String n : st.notices) if (n.contains("does not show it")) noted = true;
        check("T10.divergenceReported", noted, "accepted-but-ineffective restore is reported: " + st.notices);
    }

    // ---------------------------------------------------------------- T11

    static void t11_lostResponse() throws Exception {
        Ctx a = client("Lost");
        Board b = a.engine.boardFor(DATE, new Engine.Status());
        String cell = cellIdFor(b, 1);
        String text = "Строка с потерянным ответом " + RUN;
        proxy.dropNextResponse();
        a.engine.addLine(cell, text);
        Engine.Status s1 = a.engine.drain();
        boolean kept = false;
        for (Statement s : a.engine.statements()) if (text.equals(s.text)) kept = Statement.UNSENT.equals(s.state);
        check("T11.clientSawFailure", s1.offline && kept,
                "the answer was lost after the server committed; the client kept the statement (pending=" + s1.pending + ")");
        Engine.Status s2 = a.engine.drain();
        int count = 0;
        List<Integer> seqs = new ArrayList<>();
        for (Board.EntryRow e : serverCell(a.token, cell).entries) {
            if (text.equals(e.text)) {
                count++;
                seqs.addAll(e.addSeqs);
            }
        }
        check("T11.exactlyOnce", count == 1 && seqs.size() == 1 && s2.pending == 0,
                "the replay created one op, not two: rows=" + count + " addSeqs=" + seqs);
    }

    // ---------------------------------------------------------------- T12

    static void t12_tornTail() throws Exception {
        File dir = new File(ROOT, "torn");
        Journal j = new Journal(new File(dir, "journal"), "tornkey");
        j.append(Json.map("t", "st", "id", "s_keep", "kind", "add", "cell", "c1", "text", "kept", "at", 1));
        try (FileOutputStream out = new FileOutputStream(j.file(), true)) {
            out.write("{\"t\":\"st\",\"id\":\"s_half\",\"kind\":\"ad".getBytes(StandardCharsets.UTF_8));
        }
        Journal reopened = new Journal(new File(dir, "journal"), "tornkey");
        List<Statement> loaded = reopened.load();
        check("T12.tornTail", loaded.size() == 1 && "s_keep".equals(loaded.get(0).id),
                loaded.size() + " statement(s) survived; the torn tail was cut at the last newline");
    }

    // ---------------------------------------------------------------- T13

    /**
     * A pupil comes back from a long weekend: 51 sentences queued. The server refuses a batch of
     * more than 50 with 400 bad-batch. A client that puts the whole queue in one request and then
     * treats the envelope's 400 as a verdict on each statement loses all 51 sentences at once.
     */
    static void t13_largeQueue() throws Exception {
        Ctx a = client("FiftyOne");
        Board b = a.engine.boardFor(DATE, new Engine.Status());
        int n = 51;
        proxy.pause();
        for (int i = 0; i < n; i++) a.engine.addLine(cellIdFor(b, i), "Очередь " + i + " " + RUN);
        Engine.Status offline = a.engine.drain();
        check("T13.queued", offline.pending == n, "queued " + offline.pending + " statements while offline");
        proxy.resume();
        Engine.Status st = a.engine.drain();
        int failed = 0, sent = 0;
        for (Statement s : a.engine.statements()) {
            if (Statement.FAILED.equals(s.state)) failed++;
            if (Statement.SENT.equals(s.state)) sent++;
        }
        int onServer = 0;
        for (int i = 0; i < 5; i++) {
            Board.Cell c = serverCell(a.token, cellIdFor(b, i));
            if (c == null) continue;
            for (Board.EntryRow e : c.entries) if (e.text.startsWith("Очередь ") && e.text.endsWith(RUN)) onServer++;
        }
        check("T13.nothingBlamed", failed == 0 && sent == n && st.pending == 0,
                "sent=" + sent + " refused=" + failed + " pending=" + st.pending + " (batch limit is 50)");
        check("T13.allOnServer", onServer == n, onServer + " of " + n + " queued lines reached the class board");
    }

    // ---------------------------------------------------------------- T14

    /**
     * The envelope is refused (a batch the server will not look at). Nothing in that answer is about
     * any sentence, so no sentence may be marked refused; the queue must survive and deliver later.
     */
    static void t14_envelopeRefusal() throws Exception {
        Ctx a = client("Envelope");
        Board b = a.engine.boardFor(DATE, new Engine.Status());
        String cell = cellIdFor(b, 0);
        String text = "Конверт " + RUN;
        proxy.pause();
        a.engine.addLine(cell, text);
        proxy.resume();
        proxy.refuseNextOps(400);
        Engine.Status s1 = a.engine.drain();
        String state = "";
        String error = "";
        for (Statement s : a.engine.statements()) if (text.equals(s.text)) { state = s.state; error = s.error; }
        check("T14.notAVerdict", proxy.lastOpsRefused && !Statement.FAILED.equals(state)
                        && !Statement.SENT.equals(state) && error != null && error.contains("batch"),
                "envelope 400 -> statement stays '" + state + "', error='" + error + "'");
        Engine.Status s2 = a.engine.drain();
        check("T14.deliveredAfter", s2.pending == 0 && hasEntry(serverCell(a.token, cell), text),
                "the same statement was delivered on the next drain (pending=" + s2.pending + ")");
    }

    // ---------------------------------------------------------------- T15

    /**
     * A pupil reports a line as "wrong", then decides it is personal and writes a note. The server
     * dedupes by target and keeps the first reason forever, so "saved" would be false. Withdrawing
     * my own notice and filing the new one is the only way the escalation becomes real.
     */
    static void t15_escalation() throws Exception {
        Ctx a = client("Escalating");
        Ctx c = client("EscalationSteward");
        Board b = a.engine.boardFor(DATE, new Engine.Status());
        String cell = cellIdFor(b, 3);
        String text = "Строка для эскалации " + RUN;
        a.engine.addLine(cell, text);
        a.engine.drain();
        Board board = a.engine.boardFor(DATE, new Engine.Status());
        Board.EntryRow row = findEntry(board, cell, text);
        a.engine.reportLine(cell, row, "wrong", "");
        Engine.Status first = a.engine.drain();
        a.engine.reportLine(cell, row, "personal", "в строке назван адрес " + RUN);
        Engine.Status second = a.engine.drain();

        Map<String, Object> mine = getJson("/api/reports/mine", a.token);
        int openPersonal = 0, withdrawnWrong = 0, openWrong = 0;
        for (Map<String, Object> r : Json.objs(mine, "reports")) {
            String reason = Json.str(r, "reason", "");
            String status = Json.str(r, "status", "");
            if ("personal".equals(reason) && ("open".equals(status) || "held".equals(status))) openPersonal++;
            if ("wrong".equals(reason) && "withdrawn".equals(status)) withdrawnWrong++;
            if ("wrong".equals(reason) && !"withdrawn".equals(status)) openWrong++;
        }
        check("T15.escalationStored", openPersonal == 1 && withdrawnWrong == 1 && openWrong == 0,
                "open personal=" + openPersonal + ", withdrawn wrong=" + withdrawnWrong + ", live wrong=" + openWrong);

        Statement escalation = null;
        for (Statement s : a.engine.statements()) if (Statement.REPORT.equals(s.kind) && "personal".equals(s.reason)) escalation = s;
        check("T15.answerSaysReplaced", escalation != null && escalation.reportAnswer != null
                        && escalation.reportAnswer.startsWith("replaced:"),
                escalation == null ? "no statement" : "answer=" + escalation.reportAnswer);
        check("T15.notSilent", second.notices.toString().contains("replaced") && first.notices.toString().contains("stored"),
                "first=" + first.notices + " second=" + second.notices);

        postJson("/api/operator/roles", null, Json.map("classId", a.engine.session().classId,
                "participantId", c.pid, "role", "steward", "kind", "grant", "reason", "it"));
        Map<String, Object> queue = getJson("/api/moderation/queue?limit=200", c.token);
        boolean noteStored = false, reasonSeen = false;
        for (Map<String, Object> kase : Json.objs(queue, "cases")) {
            if (!cell.equals(Json.str(kase, "cellId", ""))) continue;
            for (Object o : Json.arr(kase, "notes")) if (String.valueOf(o).contains(RUN)) noteStored = true;
            Map<String, Object> reasons = Json.obj(kase.get("reasons"));
            if (reasons.containsKey("personal")) reasonSeen = true;
        }
        check("T15.stewardSeesIt", noteStored && reasonSeen,
                "the steward's queue shows reason=personal and the note (noteStored=" + noteStored + ", reasonSeen=" + reasonSeen + ")");
    }

    // ---------------------------------------------------------------- T16

    /**
     * The receipt. With nothing queued, the phone's rendering must equal the server's own fold; the
     * check is real (it names the lesson when it differs), not a label that is always green.
     */
    static void t16_convergence() throws Exception {
        Ctx a = client("Converge");
        Board board = a.engine.boardFor(DATE, new Engine.Status());
        String cell = cellIdFor(board, 0);
        a.engine.addLine(cell, "Сходится " + RUN);
        a.engine.drain();
        Engine.Status st = new Engine.Status();
        a.engine.boardFor(DATE, st);
        check("T16.realBoardConverges", st.pending == 0 && st.converged && st.digest.length() == 16,
                "pending=" + st.pending + " converged=" + st.converged + " digest=" + st.digest);

        Converge.Result clean = Converge.check(serverBoard(a.token), new ArrayList<Statement>());
        check("T16.noStatementsNoDiff", clean.ok, clean.ok ? "the untouched server board folds to itself" : clean.detail);

        Statement local = new Statement();
        local.id = "s_local_" + RUN;
        local.kind = Statement.ADD;
        local.cellId = cell;
        local.text = "Только на этом телефоне " + RUN;
        local.state = Statement.UNSENT;
        local.createdAt = System.currentTimeMillis();
        Converge.Result dirty = Converge.check(serverBoard(a.token), List.of(local));
        check("T16.detectsDivergence", !dirty.ok && dirty.detail != null && dirty.detail.contains(cell),
                !dirty.ok ? "a local-only line is reported as a difference in " + cell : "NOT DETECTED");
    }

    // ---------------------------------------------------------------- T17

    /**
     * A journal that only grows is a phone that gets slower every week. Checkpointing keeps what the
     * wire still needs (pending statements and, transitively, what they depend on) and drops settled
     * history the server already owns - and a kept dependency is still usable afterwards.
     */
    static void t17_checkpoint() throws Exception {
        Ctx seed = client("CheckpointSeed");
        Board b = seed.engine.boardFor(DATE, new Engine.Status());
        String cell = cellIdFor(b, 1);
        String depText = "Строка, на которую ссылается очередь " + RUN;
        int depSeq = opSeq(new Net(SERVER, seed.token).ops(List.of(op(cell, "s_cp_dep_" + RUN, "add", depText, null))));

        File dir = new File(ROOT, "checkpoint");
        String key = Journal.classKey(SERVER, "7a");
        Journal j = new Journal(new File(dir, "journal"), key);
        long old = System.currentTimeMillis() - 40L * 24 * 60 * 60 * 1000;
        int bulk = 2500;
        for (int i = 0; i < bulk; i++) {
            String id = "s_old_" + i + "_" + RUN;
            j.append(Json.map("t", "st", "id", id, "kind", "add", "cell", cell, "text", "старое " + i, "at", old));
            j.append(Json.map("t", "ev", "id", id, "s", "sent", "at", old, "attempts", 0, "seq", 1000 + i));
        }
        j.append(Json.map("t", "st", "id", "s_cp_dep_" + RUN, "kind", "add", "cell", cell, "text", depText, "at", old));
        j.append(Json.map("t", "ev", "id", "s_cp_dep_" + RUN, "s", "sent", "at", old, "attempts", 0, "seq", depSeq));
        String removeId = "s_cp_remove_" + RUN;
        j.append(Json.map("t", "st", "id", removeId, "kind", "remove", "cell", cell, "text", depText,
                "dep", Json.list("s_cp_dep_" + RUN), "at", System.currentTimeMillis()));
        String addId = "s_cp_add_" + RUN;
        j.append(Json.map("t", "st", "id", addId, "kind", "add", "cell", cell, "text", "очередь после сжатия " + RUN,
                "at", System.currentTimeMillis()));

        long t0 = System.nanoTime();
        List<Statement> before = j.load();
        long loadBefore = (System.nanoTime() - t0) / 1_000_000;
        long bytesBefore = j.file().length();
        long compacted = j.maybeCompact(before, System.currentTimeMillis());
        long t1 = System.nanoTime();
        List<Statement> after = j.load();
        long loadAfter = (System.nanoTime() - t1) / 1_000_000;
        long bytesAfter = j.file().length();

        Statement keptDep = null, keptRemove = null, keptAdd = null;
        boolean droppedOld = true;
        for (Statement s : after) {
            if (s.id.equals("s_cp_dep_" + RUN)) keptDep = s;
            if (s.id.equals(removeId)) keptRemove = s;
            if (s.id.equals(addId)) keptAdd = s;
            if (s.id.startsWith("s_old_")) droppedOld = false;
        }
        check("T17.shrank", compacted > 0 && bytesAfter * 3 < bytesBefore,
                "journal " + bytesBefore + " -> " + bytesAfter + " bytes, " + before.size() + " -> " + after.size() + " statements");
        check("T17.keptPending", keptAdd != null && Statement.UNSENT.equals(keptAdd.state)
                        && keptRemove != null && keptRemove.targetIds.contains("s_cp_dep_" + RUN),
                "pending add and its dependency reference survive");
        check("T17.keptDependency", keptDep != null && keptDep.serverSeq != null && keptDep.serverSeq == depSeq,
                keptDep == null ? "dependency lost" : "dependency kept with seq=" + keptDep.serverSeq);
        check("T17.droppedHistory", droppedOld, droppedOld ? "old settled statements were dropped" : "nothing dropped");
        check("T17.faster", loadAfter <= loadBefore,
                "load " + loadBefore + "ms -> " + loadAfter + "ms for " + after.size() + " statements");

        Engine.Session s = new Engine.Session();
        s.baseUrl = SERVER;
        s.token = seed.token;
        s.participantId = seed.pid;
        s.classId = "7a";
        Engine e = new Engine(dir, s);
        Engine.Status st = e.drain();
        check("T17.stillUsable", st.pending == 0 && !hasEntry(serverCell(seed.token, cell), depText),
                "after the checkpoint the queue drained: the kept dependency was removed on the server (pending=" + st.pending + ")");
    }

    // ---------------------------------------------------------------- T18

    /**
     * Same session, no journal (fresh install, cleared data, compacted history). The board says the
     * line is mine, but not which assertion is. "Undo mine" must refuse rather than withdraw a
     * classmate's statement.
     */
    static void t18_noGuessingUndo() throws Exception {
        Ctx a = client("NoGuessA");
        Ctx b = client("NoGuessB");
        Board board = a.engine.boardFor(DATE, new Engine.Status());
        String cell = cellIdFor(board, 2);
        String text = "Строка двух авторов " + RUN;
        new Net(SERVER, b.token).ops(List.of(op(cell, "s_ng_b_" + RUN, "add", text, null)));
        a.engine.addLine(cell, text);
        a.engine.drain();

        Engine.Session s = new Engine.Session();
        s.baseUrl = SERVER;
        s.token = a.token;
        s.participantId = a.pid;
        s.classId = "7a";
        Engine fresh = new Engine(new File(ROOT, "fresh_journal"), s);
        Board seen = fresh.boardFor(DATE, new Engine.Status());
        Board.EntryRow row = findEntry(seen, cell, text);
        check("T18.twoAssertions", row != null && row.mine && row.addSeqs.size() == 2,
                row == null ? "no row" : "mine=" + row.mine + " addSeqs=" + row.addSeqs);

        boolean refused = false;
        try {
            fresh.undoLine(cell, row);
        } catch (Engine.Rejected e) {
            refused = true;
        }
        Board.Cell now = serverCell(a.token, cell);
        int live = 0;
        for (Board.EntryRow e : now.entries) if (text.equals(e.text)) live = e.addSeqs.size();
        check("T18.noGuessing", refused && live == 2,
                "undo refused without guessing (refused=" + refused + ", live assertions=" + live + ")");
    }

    // ---------------------------------------------------------------- T19

    /**
     * A sentence is delivered, then the refresh fails. The cache the phone falls back to predates the
     * send. The line must stay on screen ("sent, not in this copy") instead of vanishing because its
     * statement is no longer pending.
     */
    static void t19_sentLineDoesNotVanish() throws Exception {
        Ctx a = client("StaleCache");
        Board first = a.engine.boardFor(DATE, new Engine.Status());
        String cell = cellIdFor(first, 4);
        String text = "Отправлено, но кэш старее " + RUN;
        a.engine.addLine(cell, text);
        Engine.Status sent = a.engine.drain();
        check("T19.delivered", sent.pending == 0 && hasEntry(serverCell(a.token, cell), text),
                "the line is on the server; the phone's cached board predates it");

        proxy.pause();
        Engine.Status off = new Engine.Status();
        Board cached = a.engine.boardFor(DATE, off);
        Board.EntryRow row = findEntry(cached, cell, text);
        check("T19.visibleFromStaleCache", off.offline && row != null && row.sentFallback,
                row == null ? "the delivered line vanished from the offline board"
                        : "'" + row.text + "' shown as sent-fallback, effect=" + row.effect);
        check("T19.notAConvergenceClaim", !off.converged && off.digest.isEmpty(),
                "a cached board claims no convergence (converged=" + off.converged + ")");

        proxy.resume();
        Board live = a.engine.boardFor(DATE, new Engine.Status());
        Board.EntryRow confirmed = findEntry(live, cell, text);
        check("T19.confirmedAfterRefresh", confirmed != null && !confirmed.sentFallback,
                confirmed == null ? "missing after refresh" : "the server board shows it; the fallback is gone");
    }

    // ---------------------------------------------------------------- T20

    /**
     * The rival candidate's strongest falsifier for a fold ("a pending 'no homework' could hide the
     * lines the class already wrote"). A peer, then this phone claims no homework while offline:
     * the class's line must stay visible and the claim must be marked unsent.
     */
    static void t20_pendingAbsenceDoesNotHideLines() throws Exception {
        Ctx a = client("AbsenceA");
        Ctx b = client("AbsenceB");
        Board board = a.engine.boardFor(DATE, new Engine.Status());
        String cell = cellIdFor(board, 0);
        String text = "Строка класса, которую нельзя спрятать " + RUN;
        new Net(SERVER, b.token).ops(List.of(op(cell, "s_abs_b_" + RUN, "add", text, null)));
        a.engine.boardFor(DATE, new Engine.Status());

        proxy.pause();
        a.engine.setAbsence(cell, "none");
        Engine.Status off = new Engine.Status();
        Board local = a.engine.boardFor(DATE, off);
        Board.Cell c = local.row(cell).cell;
        Board.EntryRow row = findEntry(local, cell, text);
        check("T20.lineStillVisible", row != null && row.effect == Board.Effect.NONE,
                row == null ? "the class's line disappeared behind the unsent claim" : "'" + row.text + "' still shown");
        boolean claimLocal = false;
        for (Board.AbsenceRow x : c.absent) if ("none".equals(x.kind) && x.mine && x.local) claimLocal = true;
        check("T20.claimIsNotTheState", claimLocal && "text".equals(c.state) && "Homework".equals(Fold.label(c)),
                "claim shown as unsent (local=" + claimLocal + "), cell state still '" + c.state + "', chip '" + Fold.label(c) + "'");
        proxy.resume();
        a.engine.drain();
        Board after = a.engine.boardFor(DATE, new Engine.Status());
        check("T20.dissentKept", findEntry(after, cell, text) != null
                        && after.row(cell).cell.absent.stream().anyMatch(x -> x.mine && "none".equals(x.kind)),
                "after the drain the claim is dissent, not a deletion");
    }

    // ---------------------------------------------------------------- T21

    /**
     * A removal that names only one of two assertions of a line previews as a note, not as a struck
     * line: the server keeps the line through the other assertion, and the phone must not promise a
     * deletion that will not happen.
     */
    static void t21_partialRemoveIsNotADeletion() throws Exception {
        Ctx a = client("PartialA");
        Board board = a.engine.boardFor(DATE, new Engine.Status());
        String cell = cellIdFor(board, 1);
        String text = "Строка двух утверждений " + RUN;
        new Net(SERVER, a.token).ops(List.of(op(cell, "s_prt_1_" + RUN, "add", text, null),
                op(cell, "s_prt_2_" + RUN, "add", text, null)));
        Board refreshed = a.engine.boardFor(DATE, new Engine.Status()); // the cache must contain the line
        Board.EntryRow seeded = findEntry(refreshed, cell, text);
        check("T21.twoAssertions", seeded != null && seeded.addSeqs.size() == 2,
                seeded == null ? "no row" : "two assertions on the same text, addSeqs=" + seeded.addSeqs);
        int s1 = seeded == null || seeded.addSeqs.isEmpty() ? 0 : seeded.addSeqs.get(0);

        Statement partial = new Statement();
        partial.id = "s_prt_rm_" + RUN;
        partial.kind = Statement.REMOVE;
        partial.cellId = cell;
        partial.text = text;
        partial.targetSeqs.add(s1);
        partial.createdAt = System.currentTimeMillis();
        a.engine.journal().append(partial.toMap());

        Board preview = a.engine.preview(DATE);
        Board.EntryRow row = findEntry(preview, cell, text);
        check("T21.previewSaysStays", row != null && row.effect != Board.Effect.PENDING_REMOVE
                        && row.note != null && row.note.contains("stays"),
                row == null ? "row missing" : "effect=" + row.effect + " note='" + row.note + "'");

        a.engine.drain();
        Board live = a.engine.boardFor(DATE, new Engine.Status());
        check("T21.serverKeptIt", findEntry(live, cell, text) != null,
                "after the drain the server still shows the line through the other assertion");
    }

    // ---------------------------------------------------------------- T23

    /**
     * A steward/teacher cancels a lesson through the server's timetable statements. The phone must
     * stop offering to author homework for it (that is noise the class then has to clean up) while
     * still showing what was already written.
     */
    static void t23_cancelledLessonIsReadOnly() throws Exception {
        Ctx a = client("Cancelled");
        Board b = a.engine.boardFor(DATE, new Engine.Status());
        Board.Row row = b.lessons.get(2);
        String cell = row.cellId;
        String text = "Строка на отменённом уроке " + RUN;
        a.engine.addLine(cell, text);
        a.engine.drain();

        Map<String, Object> amend = postJson("/api/timetable", a.token, Json.map(
                "opId", "s_cancel_" + RUN, "kind", "amend", "lineageId", row.lessonId,
                "status", "canceled", "reason", "teacher moved it"));
        int seq = (int) Json.num(Json.obj(amend.get("op")), "seq", 0);

        Board after = a.engine.boardFor(DATE, new Engine.Status());
        Board.Row cancelled = after.row(cell);
        check("T23.parsedAndReadOnly", seq > 0 && cancelled != null
                        && "canceled".equals(cancelled.status)
                        && "teacher moved it".equals(cancelled.canceledReason)
                        && !cancelled.acceptsEdits(),
                seq <= 0 ? "the cancel was refused: " + amend
                        : "status=" + cancelled.status + " reason='" + cancelled.canceledReason
                        + "' edits=" + cancelled.acceptsEdits());
        check("T23.stillReadable", findEntry(after, cell, text) != null,
                "homework already on the lesson is still readable after the cancellation");

        postJson("/api/timetable", a.token, Json.map("opId", "s_uncancel_" + RUN, "kind", "retract",
                "targets", Json.list(seq)));
        Board restored = a.engine.boardFor(DATE, new Engine.Status());
        check("T23.restored", "scheduled".equals(restored.row(cell).status) && restored.row(cell).acceptsEdits(),
                "retracting the cancellation restores an editable lesson (fixture left clean)");
    }

    // ---------------------------------------------------------------- T24

    /** Provenance the server already computes is parsed, not dropped on the floor. */
    static void t24_provenanceParsed() throws Exception {
        Ctx a = client("Provenance");
        Board b = a.engine.boardFor(DATE, new Engine.Status());
        Board.Cell c = b.lessons.get(0).cell;
        check("T24.provenance", c.officialKind != null && !c.officialKind.isEmpty()
                        && c.assurance != null && !c.assurance.isEmpty()
                        && c.headlineSource != null && !c.headlineSource.isEmpty(),
                "official kind=" + c.officialKind + ", assurance=" + c.assurance
                        + ", headline=" + c.headlineSource + ", officialHistory=" + c.officialHistory
                        + ", conflicts=" + c.conflictCount);
    }
}
