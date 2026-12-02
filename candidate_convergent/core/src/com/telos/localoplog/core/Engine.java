package com.telos.localoplog.core;

import java.io.File;
import java.io.IOException;
import java.util.ArrayList;
import java.util.HashMap;
import java.util.HashSet;
import java.util.LinkedHashMap;
import java.util.List;
import java.util.Map;
import java.util.Set;
import java.util.UUID;

/**
 * The client's one writer: it owns the journal, the unsent-statement algebra and the drain.
 *
 * <p>Rules that are deliberate, not incidental:
 * <ul>
 *   <li>a statement is written to the journal (fsynced) before any request leaves;</li>
 *   <li>a statement withdrawn before it was ever sent is <b>not</b> sent: a classmate never sees a
 *       sentence its author took back while offline;</li>
 *   <li>a dependent statement is never sent before the statement it acts on, and is never blamed
 *       for the other statement's refusal;</li>
 *   <li>the journal is keyed by the class offering, not by the session, so an expired session
 *       cannot strand a sentence;</li>
 *   <li>every server answer is checked against the board it claims to have produced.</li>
 * </ul>
 */
public final class Engine {
    /** The server requires non-empty add text; a file-only entry uses this shared sentence. */
    public static final String FILE_ONLY_TEXT = "Файлы к заданию";

    public static final class Session {
        public String baseUrl = "";
        public String token = "";
        public String participantId = "";
        public String name = "";
        public String classId = "";
        public String className = "";

        public String classKey() {
            return Journal.classKey(baseUrl, classId);
        }
    }

    public static final class Status {
        public int pending;
        public int waiting;
        public boolean auth;
        public boolean offline;
        public String error;
        public long syncedAt;
        /** True when the queue is empty and the rendered board equals the server's own fold. */
        public boolean converged;
        /** A stable digest of the board the phone renders, so two observers can compare receipts. */
        public String digest = "";
        /** Set when the phone's fold disagrees with the server board it was given. */
        public String divergence;
        public long compactedTo;
        public final List<String> notices = new ArrayList<>();

        /** How long a retry should wait, from the number of failed attempts so far. */
        public long retryDelayMillis() {
            return Engine.retryDelayMillis(waiting);
        }
    }

    public static final class Rejected extends Exception {
        public Rejected(String m) { super(m); }
    }

    private final File root;
    private final Journal journal;
    private final Session session;
    /** Checkpoints are cheap per byte but not free; at most one every few minutes. */
    private long lastCompactAt;

    public Engine(File root, Session session) {
        this.root = canonicalRoot(root);
        this.session = session;
        this.journal = new Journal(new File(root, "journal"), session.classKey());
    }

    private static File canonicalRoot(File root) {
        try {
            return root.getCanonicalFile();
        } catch (IOException e) {
            return root.getAbsoluteFile();
        }
    }

    public Session session() { return session; }

    public Journal journal() { return journal; }

    // ------------------------------------------------------------------ read

    public List<Statement> statements() {
        return journal.load();
    }

    public List<Statement> pending() {
        List<Statement> out = new ArrayList<>();
        for (Statement s : statements()) {
            if (s.isPending() || (Statement.CANCEL.equals(s.kind) && Statement.UNSENT.equals(s.state))) {
                out.add(s);
            }
        }
        return out;
    }

    /**
     * The board for one date: the server's fold, or the last one saved here, with this phone's
     * statements folded in. Never throws for a network failure: it says what it is showing.
     */
    public Board boardFor(String date, Status status) {
        DayCache day = dayCache(date);
        Board server = null;
        if (status != null) {
            status.offline = false;
            status.auth = false;
            status.converged = false;
            status.divergence = null;
            status.digest = "";
        }
        try {
            server = day.refresh();
            if (status != null) status.syncedAt = System.currentTimeMillis();
        } catch (Net.ApiError e) {
            if (status != null) {
                status.auth = e.status == 401 || e.status == 403;
                status.offline = !status.auth;
                status.error = status.auth ? "session ended" : e.getMessage();
            }
        } catch (IOException e) {
            if (status != null) {
                status.offline = true;
                status.error = "no connection";
            }
        }
        if (server == null) {
            server = day.read();
            if (server != null && status != null) status.error = "showing the board saved at " + Dates.clock(server.fetchedAt);
        }
        if (server == null) {
            server = new Board();
            server.date = date;
            server.today = date;
        }
        List<Statement> all = statements();
        // The projection before folding is the server's own answer; the projection after folding is
        // what the pupil sees. With nothing queued they must be identical, and the client says so.
        Map<String, Object> before = server.canon();
        boolean fromServer = server.fromServer;
        Board folded = Fold.apply(server, Fold.forDate(all, server), !fromServer);
        if (status != null) {
            status.pending = countPending(folded, all);
            if (status.pending == 0 && fromServer) {
                // Nothing is queued: the phone's rendering has to equal the server's own fold.
                Converge.Result c = Converge.check(before, folded.canon());
                status.digest = c.digest;
                status.converged = c.ok;
                if (!c.ok) {
                    status.divergence = c.detail;
                    folded.notices.add("This phone and the class board disagree — tap refresh. "
                            + "(" + c.detail + ")");
                }
            } else if (fromServer) {
                // A queued statement is supposed to change the board; still publish a digest so two
                // devices can tell whether they are looking at the same projection.
                status.digest = Journal.sha256(Json.write(folded.canon())).substring(0, 16);
            }
            // A cached board cannot be compared with the class board: the cache is a photograph of
            // an older moment. The status line already says which moment.
        }
        return folded;
    }

    private int countPending(Board board, List<Statement> all) {
        int n = 0;
        for (Statement s : all) {
            if (s.isPending()) n++;
            else if (Statement.CANCEL.equals(s.kind) && Statement.UNSENT.equals(s.state)) n++;
        }
        return n;
    }

    private DayCache dayCache(String date) {
        return new DayCache(root, date, session.baseUrl, session.classId, session.participantId, session.token);
    }

    /**
     * Warm a missing cached day with a read-only request; call on a background worker. Returns
     * true if a readable snapshot exists or was saved, including a day with no lessons. Returns
     * false if unavailable (including network/auth or disk failure, invalid date, missing scope,
     * or an overlapping load that has not saved the day). Never refreshes an existing snapshot,
     * supersedes a foreground refresh, or drains the journal.
     */
    public boolean prefetchDay(String date) {
        return dayCache(date).prefetch();
    }

    public static Map<String, Object> cellToMap(Board.Cell c) {
        Map<String, Object> o = new LinkedHashMap<>();
        o.put("state", c.state);
        o.put("updatedAt", c.updatedAt);
        o.put("heldCount", c.heldCount);
        if (!c.review.isEmpty()) o.put("review", c.review);
        o.put("official", Json.map("state", c.officialState == null ? "uncovered" : c.officialState,
                "note", c.officialNote == null ? "" : c.officialNote,
                "homework", Json.map("text", c.officialText == null ? "" : c.officialText),
                "texts", new ArrayList<Object>(c.officialTexts)));
        o.put("headline", Json.map("kind", c.headlineKind, "source", c.headlineSource,
                "text", c.headlineText, "contested", c.headlineContested,
                "newestAt", c.headlineNewestAt, "texts", new ArrayList<Object>(c.headlineTexts)));
        List<Object> entries = new ArrayList<>();
        for (Board.EntryRow e : c.entries) {
            Map<String, Object> em = new LinkedHashMap<>();
            em.put("text", e.text);
            em.put("assertions", e.assertions);
            em.put("lastAt", e.lastAt);
            em.put("addSeqs", e.addSeqs);
            List<String> names = new ArrayList<>();
            if (e.author != null && !e.author.isEmpty()) names.add(e.author);
            List<Object> authors = new ArrayList<>();
            for (String n : names) authors.add(Json.map("name", n, "mine", e.mine));
            em.put("authors", authors);
            if (!e.attachments.isEmpty()) em.put("attachments", Board.Attachment.mapsOf(e.attachments));
            entries.add(em);
        }
        o.put("entries", entries);
        List<Object> absent = new ArrayList<>();
        for (Board.AbsenceRow a : c.absent) {
            Map<String, Object> am = new LinkedHashMap<>();
            am.put("kind", a.kind);
            am.put("seq", a.seq);
            am.put("author", a.author);
            am.put("mine", a.mine);
            absent.add(am);
        }
        o.put("absent", absent);
        List<Object> removed = new ArrayList<>();
        for (Board.RemovedRow r : c.removed) {
            Map<String, Object> rm = new LinkedHashMap<>();
            rm.put("text", r.text);
            List<Object> authors = new ArrayList<>();
            if (r.author != null && !r.author.isEmpty()) authors.add(Json.map("name", r.author));
            rm.put("authors", authors);
            List<Object> by = new ArrayList<>();
            for (int i = 0; i < r.removedBySeqs.size(); i++) {
                by.add(Json.map("seq", r.removedBySeqs.get(i),
                        "name", i < r.removedByNames.size() ? r.removedByNames.get(i) : ""));
            }
            rm.put("removedBy", by);
            removed.add(rm);
        }
        o.put("removed", removed);
        List<Object> held = new ArrayList<>();
        for (Board.HeldRow h : c.held) {
            Map<String, Object> hm = new LinkedHashMap<>();
            hm.put("kind", h.kind);
            hm.put("text", h.text);
            hm.put("textWithheld", h.textWithheld);
            hm.put("mine", h.mine);
            hm.put("appealable", h.appealable);
            hm.put("overdue", h.overdue);
            hm.put("heldBy", h.holdSeq > 0 ? Json.list(Json.map("seq", h.holdSeq, "name", "")) : new ArrayList<>());
            held.add(hm);
        }
        o.put("held", held);
        return o;
    }

    // ------------------------------------------------------------------ write

    private Statement start(String kind, String cellId) {
        Statement s = new Statement();
        s.id = "s_" + UUID.randomUUID().toString().replace("-", "");
        s.kind = kind;
        s.cellId = cellId;
        s.createdAt = System.currentTimeMillis();
        s.participant = session.participantId;
        return s;
    }

    private Statement append(Statement s) {
        journal.append(s.toMap());
        return s;
    }

    public Statement addLine(String cellId, String rawText) throws Rejected {
        return addLine(cellId, rawText, null);
    }

    /**
     * Add one line, naming already-uploaded files. The journal is appended only by the caller after
     * every upload succeeded; this method never touches the network. A file-only line gets the
     * shared server-mandated text.
     */
    public Statement addLine(String cellId, String rawText, List<Board.Attachment> files) throws Rejected {
        List<Board.Attachment> clean = cleanAttachments(files);
        String text = Text.norm(rawText);
        if (text.length() > Text.MAX) {
            throw new Rejected("Too long: " + text.length() + " of " + Text.MAX + " characters.");
        }
        if (text.isEmpty()) {
            if (clean.isEmpty()) throw new Rejected("Write the line first.");
            text = FILE_ONLY_TEXT;
        }
        Statement s = start(Statement.ADD, cellId);
        s.text = text;
        s.attachments.addAll(clean);
        s.expect = "present:" + text;
        return append(s);
    }

    private static List<Board.Attachment> cleanAttachments(List<Board.Attachment> files) throws Rejected {
        List<Board.Attachment> out = new ArrayList<>();
        if (files == null) return out;
        for (Board.Attachment a : files) {
            if (a == null || !Board.Attachment.validId(a.id)) continue;
            if (Board.Attachment.contains(out, a.id)) continue;
            out.add(a);
        }
        if (out.size() > Net.MAX_ATTACHMENTS) {
            throw new Rejected("К одной записи можно прикрепить не больше "
                    + Net.MAX_ATTACHMENTS + " файлов.");
        }
        return out;
    }

    public Statement setAbsence(String cellId, String kind) {
        Statement s = start(Statement.UNKNOWN.equals(kind) ? Statement.UNKNOWN : Statement.NONE, cellId);
        s.expect = "claim:" + s.kind;
        return append(s);
    }

    /** Take back someone's (usually my) "no homework"/"unknown" claim, by its sequence number. */
    public Statement retractAbsence(String cellId, int seq) {
        Statement s = start(Statement.RETRACT, cellId);
        s.targetSeqs.add(seq);
        return append(s);
    }

    /**
     * Remove a line. A line that only exists on this phone is withdrawn here (it never reaches the
     * server). A line the server already has is targeted by seq — including a line whose row was
     * rendered while it was still unsent: the journal, not the rendered row, decides which it is.
     * If this phone also has an unsent duplicate of the same text queued, it is withdrawn too, or
     * the pending add would put the line straight back.
     */
    public Statement removeLine(String cellId, Board.EntryRow row) {
        Statement own = row.localId == null ? null : byId(row.localId);
        if (own != null && (Statement.UNSENT.equals(own.state) || Statement.BLOCKED.equals(own.state))) {
            return withdraw(own.id);
        }
        withdrawUnsentDuplicates(cellId, row.text);
        Statement s = start(Statement.REMOVE, cellId);
        s.text = row.text;
        if (own != null && own.serverSeq != null && own.serverSeq > 0) s.targetSeqs.add(own.serverSeq);
        s.targetSeqs.addAll(row.addSeqs);
        if (row.text != null) s.expect = "absent:" + row.text;
        return append(s);
    }

    public Statement undoLine(String cellId, Board.EntryRow row) throws Rejected {
        Statement own = row.localId == null ? null : byId(row.localId);
        if (own != null && (Statement.UNSENT.equals(own.state) || Statement.BLOCKED.equals(own.state))) {
            return withdraw(own.id);
        }
        Integer mine = own != null && own.serverSeq != null && own.serverSeq > 0 ? own.serverSeq : null;
        if (mine == null) {
            // No statement on this phone created this row: it can be a fresh install, a compacted
            // journal, or a second device with the same session. The day API says the line is mine
            // but not WHICH assertion is; withdrawing "the newest one" could take back a
            // classmate's sentence. So with more than one assertion, refuse instead of guessing.
            if (row.addSeqs.size() != 1) {
                throw new Rejected("This line has " + row.addSeqs.size() + " statements by different people. "
                        + "Tap Remove to take the line down; only the device that wrote your statement "
                        + "can undo just yours.");
            }
            mine = row.addSeqs.get(0);
        }
        Statement s = start(Statement.RETRACT, cellId);
        s.targetSeqs.add(mine);
        if (row.text != null && !row.text.isEmpty()) s.expect = "absent:" + row.text;
        return append(s);
    }

    private void withdrawUnsentDuplicates(String cellId, String text) {
        if (text == null) return;
        for (Statement t : statements()) {
            if (!Statement.ADD.equals(t.kind) || !cellId.equals(t.cellId)) continue;
            if (!text.equals(t.text)) continue;
            if (!Statement.UNSENT.equals(t.state) && !Statement.BLOCKED.equals(t.state)) continue;
            withdraw(t.id);
        }
    }

    private Statement byId(String id) {
        for (Statement s : statements()) if (s.id.equals(id)) return s;
        return null;
    }

    /**
     * Restore a removed line. Every live removal is withdrawn in one intent, because withdrawing
     * only the oldest one is accepted by the server and changes nothing on the board.
     */
    public List<Statement> restoreLine(String cellId, Board.RemovedRow row) {
        List<Statement> out = new ArrayList<>();
        for (Integer seq : row.removedBySeqs) {
            Statement s = start(Statement.RETRACT, cellId);
            s.targetSeqs.add(seq);
            out.add(s);
        }
        // One user intent, several withdrawals. Only the last one can observe the restored line:
        // the earlier ones are still fighting the removals that came after them.
        if (!out.isEmpty() && row.text != null) out.get(out.size() - 1).expect = "present:" + row.text;
        for (Statement s : out) append(s);
        return out;
    }

    public Statement withdraw(String localId) {
        Statement s = start(Statement.CANCEL, "");
        s.cancelOf = localId;
        for (Statement t : statements()) if (t.id.equals(localId)) s.cellId = t.cellId;
        return append(s);
    }

    public Statement reportLine(String cellId, Board.EntryRow row, String reason, String note) {
        Statement s = start(Statement.REPORT, cellId);
        s.targetKind = "entry";
        s.text = row.text;
        s.reason = reason;
        s.note = Text.norm(note);
        return append(s);
    }

    public Statement reportAbsence(String cellId, Board.AbsenceRow row, String reason, String note) {
        Statement s = start(Statement.REPORT, cellId);
        s.targetKind = "absence";
        s.targetSeq = row.seq;
        s.reason = reason;
        s.note = Text.norm(note);
        return append(s);
    }

    /** Appeal a steward's hold: the author of a withheld line may ask for it to be looked at again. */
    public Statement appeal(String cellId, Board.HeldRow row, String reason, String note) {
        Statement s = start(Statement.REPORT, cellId);
        s.targetKind = "moderation";
        s.targetHoldSeq = row.holdSeq;
        s.reason = reason;
        s.note = Text.norm(note);
        return append(s);
    }

    // ------------------------------------------------------------------ drain

    private void event(Statement s, String state) {
        Map<String, Object> m = new LinkedHashMap<>();
        m.put("t", "ev");
        m.put("id", s.id);
        m.put("s", state);
        m.put("at", System.currentTimeMillis());
        m.put("attempts", s.attempts);
        if (s.error != null) m.put("err", s.error);
        if (s.httpStatus > 0) m.put("http", s.httpStatus);
        if (s.serverSeq != null) m.put("seq", s.serverSeq);
        if (s.reportAnswer != null) m.put("rep", s.reportAnswer);
        if (s.blockedBy != null) m.put("blockedBy", s.blockedBy);
        if (s.effectNote != null) m.put("fx", s.effectNote);
        journal.append(m);
        s.state = state;
        s.decidedAt = System.currentTimeMillis();
    }

    /**
     * Drain the journal against the server: first apply withdraw-before-send, then send ready
     * statements in dependency waves, then reports, then verify every answer against the resulting
     * board. Never loses a statement, never sends one twice, never blames the wrong statement.
     */
    public Status drain() {
        Status st = new Status();
        List<Statement> all = statements();
        Map<String, Statement> byId = new HashMap<>();
        for (Statement s : all) byId.put(s.id, s);

        // 1. Withdrawals that must never reach the server.
        boolean changed = true;
        int guard = 0;
        while (changed && guard++ < 50) {
            changed = false;
            for (Statement s : all) {
                if (Statement.CANCEL.equals(s.kind) && Statement.UNSENT.equals(s.state)) {
                    Statement t = byId.get(s.cancelOf);
                    if (t != null && (Statement.UNSENT.equals(t.state) || Statement.BLOCKED.equals(t.state))) {
                        t.error = null;
                        event(t, Statement.CANCELLED);
                        changed = true;
                    }
                    s.error = "withdrawn on this phone before it was sent";
                    event(s, Statement.SENT);
                }
            }
            for (Statement s : all) {
                if (!(Statement.REMOVE.equals(s.kind) || Statement.RETRACT.equals(s.kind))) continue;
                if (!Statement.UNSENT.equals(s.state)) continue;
                if (s.targetSeqs.size() > 0) continue;
                boolean anyLocal = false;
                boolean resolvable = false;
                boolean anyCancelled = false;
                for (String id : s.targetIds) {
                    Statement t = byId.get(id);
                    if (t == null) continue;
                    anyLocal = true;
                    if (Statement.UNSENT.equals(t.state) || Statement.BLOCKED.equals(t.state)) {
                        event(t, Statement.CANCELLED);
                        anyCancelled = true;
                        changed = true;
                    } else if (Statement.SENT.equals(t.state) && t.serverSeq != null) {
                        resolvable = true;
                    } else if (Statement.CANCELLED.equals(t.state)) {
                        anyCancelled = true;
                    }
                }
                if (anyLocal && !resolvable) {
                    // Every statement it acted on was withdrawn here: nothing is left to say on the
                    // server, and sending it would be a 404 the pupil cannot explain.
                    s.error = "nothing left to " + (Statement.REMOVE.equals(s.kind) ? "remove" : "undo") + " on the server";
                    event(s, Statement.CANCELLED);
                    changed = true;
                }
            }
        }

        // 1b. An identity change makes a replay a NEW op, not a replay: the server dedupes opIds
        // per participant. But the cell history exposes the opId of every statement, so the client
        // can PROVE whether an earlier session applied a statement before replaying it: found ->
        // mark it delivered with that seq; provably absent -> a replay cannot duplicate; unreadable
        // or too long -> keep it and ask a human. This makes the cross-product of "lost answer" and
        // "session changed" exactly-once instead of at-least-once.
        reconcileAcrossSessions(net0(), all, st);

        // 2. Dependency waves of operations.
        Net net = new Net(session.baseUrl, session.token);
        for (int wave = 0; wave < 20; wave++) {
            List<Statement> ready = new ArrayList<>();
            boolean progressed = false;
            for (Statement s : all) {
                if (!isWireOp(s) || !Statement.UNSENT.equals(s.state)) continue;
                List<Integer> resolved = new ArrayList<>(s.targetSeqs);
                boolean blocked = false;
                boolean dropped = false;
                boolean waiting = false;
                for (String id : s.targetIds) {
                    Statement t = byId.get(id);
                    if (t == null) { dropped = true; continue; }
                    if (Statement.FAILED.equals(t.state)) {
                        s.blockedBy = Statement.BLOCKED_BY_FAILURE;
                        event(s, Statement.BLOCKED);
                        blocked = true;
                        break;
                    }
                    if (Statement.CANCELLED.equals(t.state)) { dropped = true; continue; }
                    if (Statement.SENT.equals(t.state) && t.serverSeq != null) {
                        resolved.add(t.serverSeq);
                        continue;
                    }
                    waiting = true;
                }
                if (blocked) { progressed = true; continue; }
                if (waiting) continue;
                boolean hadTargets = !s.targetIds.isEmpty() || !s.targetSeqs.isEmpty();
                if (resolved.isEmpty() && hadTargets) {
                    // Every target it acted on was withdrawn on this phone: there is nothing left to
                    // say on the server, and sending it would be a 404 the pupil cannot explain.
                    if (dropped) {
                        s.error = "its line was withdrawn here";
                        event(s, Statement.CANCELLED);
                        progressed = true;
                    }
                    continue;
                }
                s.targetSeqs.clear();
                s.targetSeqs.addAll(resolved);
                ready.add(s);
            }
            if (ready.isEmpty()) break;

            boolean stop = sendWave(net, ready, st);
            progressed = true;
            if (stop) break;
            if (!progressed) break;
        }

        // 3. Reports, one at a time; the server's answer is part of the model.
        for (Statement s : all) {
            if (!Statement.REPORT.equals(s.kind) || !Statement.UNSENT.equals(s.state)) continue;
            if (st.auth || st.offline) break;
            try {
                Net.Resp r = net.report(s.cellId, reportPayload(s));
                if (r.ok()) {
                    int id = (int) Json.num(r.json, "id", 0);
                    boolean deduped = Json.bool(r.json, "deduped", false);
                    String status = Json.str(r.json, "status", "open");
                    if (deduped) {
                        String stored = storedReason(net, id);
                        if (stored != null && !stored.equals(s.reason)) {
                            // The pupil is escalating ("wrong" -> "personal"). The server dedupes by
                            // target and keeps the first reason forever, so "saved" would be a lie.
                            // The one way to store a different reason is withdraw, then file again.
                            if (escalate(net, s, id, st)) continue;
                        }
                        s.reportAnswer = "deduped:" + id + ":" + status;
                        s.effectNote = "not stored: you already have an open report on this line"
                                + (stored == null || stored.isEmpty() ? "" : " (reason: " + stored + ")");
                        st.notices.add(s.describe() + " \u2014 " + s.effectNote);
                    } else {
                        s.reportAnswer = "saved:" + id + ":" + status;
                        st.notices.add(s.describe() + " \u2014 stored as report #" + id);
                    }
                    s.error = null;
                    event(s, Statement.SENT);
                } else if (r.status == 401 || r.status == 403) {
                    s.httpStatus = r.status;
                    s.error = "session ended";
                    event(s, Statement.UNSENT);
                    st.auth = true;
                } else if (r.status == 408 || r.status == 425 || r.status == 429 || r.status >= 500) {
                    s.attempts++;
                    s.httpStatus = r.status;
                    s.error = r.error();
                    event(s, Statement.UNSENT);
                    st.offline = true;
                } else {
                    s.httpStatus = r.status;
                    s.error = r.error().isEmpty() ? "refused" : r.error();
                    event(s, Statement.FAILED);
                }
            } catch (IOException e) {
                s.attempts++;
                s.error = "no connection";
                event(s, Statement.UNSENT);
                st.offline = true;
            }
        }

        // 4. Counts for the status line.
        List<Statement> after = statements();
        for (Statement s : after) {
            if (s.isPending() || (Statement.CANCEL.equals(s.kind) && Statement.UNSENT.equals(s.state))) {
                st.pending++;
                if (Statement.UNSENT.equals(s.state)) st.waiting++;
            }
        }
        // 5. Keep the journal bounded: a class's log must not become the phone's memory.
        long now = System.currentTimeMillis();
        if (now - lastCompactAt > 5L * 60 * 1000) {
            try {
                long size = journal.maybeCompact(after, now);
                if (size > 0) {
                    lastCompactAt = now;
                    st.compactedTo = size;
                }
            } catch (RuntimeException e) {
                st.notices.add("could not compact the journal: " + e.getMessage());
            }
        }
        if (st.error == null) {
            for (Statement s : after) {
                if (Statement.FAILED.equals(s.state)) { st.error = s.describe() + " was refused: " + s.error; break; }
                if (Statement.BLOCKED.equals(s.state)) { st.error = s.describe() + " is waiting for an earlier line"; break; }
            }
        }
        if (!st.offline && !st.auth) st.syncedAt = System.currentTimeMillis();
        return st;
    }

    /**
     * Send a statement that was blocked by an identity change, on purpose. If the previous session
     * actually applied it before the answer was lost, this adds a second statement to the same line;
     * the caller must say so before asking.
     */
    public Statement resendAfterIdentityChange(String statementId) {
        Statement s = byId(statementId);
        if (s == null || !Statement.BLOCKED_BY_IDENTITY.equals(s.blockedBy)) return null;
        s.blockedBy = null;
        s.error = null;
        s.participant = session.participantId;
        Map<String, Object> m = new LinkedHashMap<>();
        m.put("t", "ev");
        m.put("id", s.id);
        m.put("s", Statement.UNSENT);
        m.put("at", System.currentTimeMillis());
        m.put("attempts", s.attempts);
        journal.append(m);
        s.state = Statement.UNSENT;
        return s;
    }

    private Net net0() {
        return new Net(session.baseUrl, session.token);
    }

    /** Proof state of a cell's statement history: opId -> seq, and whether the walk was complete. */
    private static final class History {
        final Map<String, Integer> byOpId = new HashMap<>();
        boolean complete;
    }

    private History cellHistory(Net net, String cellId) throws IOException {
        History h = new History();
        Integer before = null;
        for (int page = 0; page < 5; page++) {
            Map<String, Object> body = net.history(cellId, 200, before);
            for (Map<String, Object> op : Json.objs(body, "ops")) {
                String opId = Json.str(op, "opId", "");
                int seq = (int) Json.num(op, "seq", 0);
                if (!opId.isEmpty() && seq > 0) h.byOpId.put(opId, seq);
            }
            Object next = body.get("nextBefore");
            if (!(next instanceof Number) || ((Number) next).longValue() <= 0) {
                h.complete = true;
                return h;
            }
            before = ((Number) next).intValue();
        }
        return h; // stopped paging: absence is not proof
    }

    private void reconcileAcrossSessions(Net net, List<Statement> all, Status st) {
        Map<String, List<Statement>> byCell = new LinkedHashMap<>();
        for (Statement s : all) {
            if (!isWireOp(s) || !Statement.UNSENT.equals(s.state)) continue;
            if (s.participant == null || s.participant.equals(session.participantId)) continue;
            List<Statement> list = byCell.get(s.cellId);
            if (list == null) { list = new ArrayList<>(); byCell.put(s.cellId, list); }
            list.add(s);
        }
        for (Map.Entry<String, List<Statement>> entry : byCell.entrySet()) {
            History h = null;
            String why = null;
            try {
                h = cellHistory(net, entry.getKey());
            } catch (Net.ApiError e) {
                why = e.status == 404 ? "the class history is not readable for this session" : e.getMessage();
            } catch (IOException e) {
                why = "no connection";
            }
            for (Statement s : entry.getValue()) {
                if (h == null) {
                    s.blockedBy = Statement.BLOCKED_BY_IDENTITY;
                    s.error = why + "; not re-sent automatically";
                    event(s, Statement.BLOCKED);
                    st.notices.add(s.describe() + " \u2014 kept: " + s.error);
                    continue;
                }
                Integer seq = h.byOpId.get(s.id);
                if (seq != null) {
                    s.serverSeq = seq;
                    s.error = null;
                    s.participant = session.participantId;
                    s.effectNote = "already on the class board from your previous session (proved by the history)";
                    event(s, Statement.SENT);
                    st.notices.add(s.describe() + " \u2014 " + s.effectNote);
                } else if (h.complete) {
                    s.participant = session.participantId; // proved absent: replay cannot duplicate
                } else {
                    s.blockedBy = Statement.BLOCKED_BY_IDENTITY;
                    s.error = "the class history is too long to prove; kept, not re-sent";
                    event(s, Statement.BLOCKED);
                    st.notices.add(s.describe() + " \u2014 " + s.error);
                }
            }
        }
    }

    /** The server's batch limit is 50. Twenty keeps one refusal small and lets progress show. */
    public static final int WIRE_CHUNK = 20;

    /** How long to wait before the next automatic drain, from the number of failed attempts. */
    public static long retryDelayMillis(int attempts) {
        int a = Math.max(0, Math.min(attempts, 9));
        return Math.min(1000L << a, 300000L);
    }

    public long retryDelayMillis() {
        int worst = 0;
        for (Statement s : pending()) worst = Math.max(worst, s.attempts);
        return retryDelayMillis(worst);
    }

    private static Map<String, Object> reportPayload(Statement s) {
        Map<String, Object> payload = new LinkedHashMap<>();
        payload.put("targetKind", s.targetKind);
        if (s.text != null) payload.put("text", s.text);
        if (s.targetSeq != null) payload.put("targetSeq", s.targetSeq);
        if (s.targetHoldSeq != null) payload.put("targetHoldSeq", s.targetHoldSeq);
        payload.put("reason", s.reason);
        if (s.note != null && !s.note.isEmpty()) payload.put("note", s.note);
        return payload;
    }

    /** The reason the server actually kept for one of my reports, or null when it is gone. */
    private static String storedReason(Net net, int reportId) {
        try {
            for (Map<String, Object> r : net.myReports()) {
                if ((int) Json.num(r, "id", 0) == reportId) return Json.str(r, "reason", "");
            }
        } catch (IOException ignored) {
            // Cannot read the stored reason: do not guess, do not replace. The dedupe note is honest.
        }
        return null;
    }

    /**
     * Replace my own open report with a new one that carries the new reason and note. Withdraw first
     * (the only server-supported way), then file. If the second step fails the statement stays
     * queued and the notice says exactly what happened — a withdrawn notice is never presented as a
     * stored one.
     */
    private boolean escalate(Net net, Statement s, int oldId, Status st) {
        Net.Resp w;
        try {
            w = net.withdrawReport(oldId, s.id + "w");
        } catch (IOException e) {
            s.attempts++;
            s.error = "no connection";
            event(s, Statement.UNSENT);
            st.offline = true;
            return true;
        }
        if (!w.ok()) {
            s.error = "could not replace report #" + oldId + ": "
                    + (w.error().isEmpty() ? "HTTP " + w.status : w.error());
            st.notices.add(s.describe() + " \u2014 " + s.error);
            event(s, Statement.SENT);
            return true;
        }
        Net.Resp r;
        try {
            r = net.report(s.cellId, reportPayload(s));
        } catch (IOException e) {
            s.attempts++;
            s.error = "the old report was withdrawn; re-filing failed: no connection";
            event(s, Statement.UNSENT);
            st.offline = true;
            return true;
        }
        if (!r.ok()) {
            s.attempts++;
            s.httpStatus = r.status;
            s.error = "the old report was withdrawn; re-filing failed: "
                    + (r.error().isEmpty() ? "HTTP " + r.status : r.error());
            event(s, Statement.UNSENT);
            st.notices.add(s.describe() + " \u2014 " + s.error);
            return true;
        }
        int id = (int) Json.num(r.json, "id", 0);
        s.reportAnswer = "replaced:" + oldId + "->" + id + ":" + Json.str(r.json, "status", "open");
        s.effectNote = Json.bool(r.json, "deduped", false) ? "the server still kept report #" + id : null;
        s.error = null;
        st.notices.add(s.describe() + " \u2014 replaced report #" + oldId + " with #" + id
                + " (" + s.reason + ")");
        event(s, Statement.SENT);
        return true;
    }

    /** Send one dependency wave in chunks. Returns true when draining must stop. */
    private boolean sendWave(Net net, List<Statement> ready, Status st) {
        for (int i = 0; i < ready.size(); i += WIRE_CHUNK) {
            List<Statement> chunk = new ArrayList<>(ready.subList(i, Math.min(ready.size(), i + WIRE_CHUNK)));
            if (sendChunk(net, chunk, st, 3)) return true;
        }
        return false;
    }

    /**
     * Send one chunk and attribute the answer. The distinction this method exists for:
     * a refusal of the <b>envelope</b> is not a verdict on any sentence in it. Only a per-statement
     * result (results[i].ok == false) can mark a statement refused. Anything else stays queued, so a
     * batch that is too large, too big for the body limit, or rejected for shape can never eat a
     * pupil's work; an unacceptable batch is split until the offending statement is alone.
     */
    private boolean sendChunk(Net net, List<Statement> chunk, Status st, int splitDepth) {
        List<Map<String, Object>> wire = new ArrayList<>();
        for (Statement s : chunk) wire.add(wireOp(s));
        Net.Resp resp;
        try {
            resp = net.ops(wire);
        } catch (IOException e) {
            for (Statement s : chunk) {
                s.attempts++;
                s.error = "no connection";
                event(s, Statement.UNSENT);
            }
            st.offline = true;
            st.error = "no connection";
            return true;
        }
        if (resp.status == 401 || resp.status == 403) {
            for (Statement s : chunk) {
                s.httpStatus = resp.status;
                s.error = "session ended";
                event(s, Statement.UNSENT);
            }
            st.auth = true;
            st.error = "session ended";
            return true;
        }
        if (resp.status == 408 || resp.status == 425 || resp.status == 429 || resp.status >= 500) {
            for (Statement s : chunk) {
                s.attempts++;
                s.httpStatus = resp.status;
                s.error = resp.error().isEmpty() ? "server busy" : resp.error();
                event(s, Statement.UNSENT);
            }
            st.offline = true;
            st.error = s(resp);
            return true;
        }
        if (!resp.ok()) {
            st.error = s(resp);
            if ((resp.status == 400 || resp.status == 413) && chunk.size() > 1 && splitDepth > 0) {
                int mid = chunk.size() / 2;
                if (sendChunk(net, new ArrayList<>(chunk.subList(0, mid)), st, splitDepth - 1)) return true;
                return sendChunk(net, new ArrayList<>(chunk.subList(mid, chunk.size())), st, splitDepth - 1);
            }
            for (Statement s : chunk) {
                s.attempts++;
                s.httpStatus = resp.status;
                s.error = "the server refused the batch: "
                        + (resp.error().isEmpty() ? "HTTP " + resp.status : resp.error());
                event(s, Statement.UNSENT);
            }
            st.offline = true;
            return true;
        }
        Map<String, Map<String, Object>> results = new HashMap<>();
        for (Map<String, Object> r : Json.objs(resp.json, "results")) {
            results.put(Json.str(r, "opId", ""), r);
        }
        for (Statement s : chunk) {
            Map<String, Object> r = results.get(s.id);
            if (r == null) {
                s.attempts++;
                s.error = "no answer for this statement";
                event(s, Statement.UNSENT);
                continue;
            }
            int status = (int) Json.num(r, "status", 0);
            boolean ok = Json.bool(r, "ok", false);
            Map<String, Object> op = Json.obj(r.get("op"));
            if (ok) {
                s.serverSeq = (int) Json.num(op, "seq", 0);
                s.error = null;
                s.httpStatus = status;
                s.effectNote = effectCheck(s, Net.parseCell(Json.obj(r.get("cell"))));
                event(s, Statement.SENT);
                st.notices.add(s.describe() + (s.effectNote == null ? "" : " \u2014 " + s.effectNote));
            } else if (status == 401 || status == 403) {
                s.httpStatus = status;
                s.error = "session ended";
                event(s, Statement.UNSENT);
                st.auth = true;
            } else if (status == 408 || status == 425 || status == 429 || status >= 500) {
                s.attempts++;
                s.httpStatus = status;
                s.error = errorOf(r);
                event(s, Statement.UNSENT);
                st.offline = true;
            } else {
                s.httpStatus = status;
                s.error = errorOf(r);
                event(s, Statement.FAILED);
            }
        }
        return st.auth || st.offline;
    }

    private static boolean isWireOp(Statement s) {
        return Statement.ADD.equals(s.kind) || Statement.REMOVE.equals(s.kind)
                || Statement.RETRACT.equals(s.kind) || Statement.NONE.equals(s.kind)
                || Statement.UNKNOWN.equals(s.kind);
    }

    private static String s(Net.Resp r) {
        return "HTTP " + r.status + (r.error().isEmpty() ? "" : " " + r.error());
    }

    private static String errorOf(Map<String, Object> result) {
        String e = Json.str(result, "error", "");
        return e.isEmpty() ? "refused" : e;
    }

    private static Map<String, Object> wireOp(Statement s) {
        Map<String, Object> o = new LinkedHashMap<>();
        o.put("cellId", s.cellId);
        o.put("opId", s.id);
        o.put("kind", s.kind);
        if (s.text != null && !s.text.isEmpty()) o.put("text", s.text);
        if (!s.targetSeqs.isEmpty()) o.put("targets", s.targetSeqs);
        if (!s.attachments.isEmpty()) o.put("attachments", Board.Attachment.ids(s.attachments));
        if (Statement.RETRACT.equals(s.kind) && !s.targetSeqs.isEmpty()) {
            o.put("targetSeq", s.targetSeqs.get(s.targetSeqs.size() - 1));
        }
        return o;
    }

    /**
     * Did the answer do what the statement said? Checked against the cell the server returned with
     * the answer — not assumed. An accepted statement whose effect is not visible is reported, never
     * smoothed over: "your line was accepted and the board does not show it" is information.
     */
    static String effectCheck(Statement s, Board.Cell after) {
        if (after == null || s.expect == null) return null;
        int colon = s.expect.indexOf(':');
        String want = colon < 0 ? s.expect : s.expect.substring(0, colon);
        String what = colon < 0 ? "" : s.expect.substring(colon + 1);
        switch (want) {
            case "present": {
                for (Board.EntryRow e : after.entries) if (what.equals(e.text)) {
                    if (!s.attachments.isEmpty()) {
                        List<String> missing = new ArrayList<>();
                        for (Board.Attachment a : s.attachments) {
                            if (!Board.Attachment.contains(e.attachments, a.id)) missing.add(a.id);
                        }
                        if (!missing.isEmpty()) {
                            return "accepted, but the board does not show the attached file(s): "
                                    + Json.join(missing, ", ");
                        }
                    }
                    return null;
                }
                for (Board.HeldRow h : after.held) if (what.equals(h.text)) return "accepted; a steward is reviewing it";
                if (after.heldCount > 0) return "accepted; the board shows " + after.heldCount + " withheld line(s)";
                return "accepted, but the board does not show it: " + what;
            }
            case "absent": {
                for (Board.EntryRow e : after.entries) if (what.equals(e.text)) {
                    return "accepted, but the line is still on the board: " + what;
                }
                return null;
            }
            case "claim": {
                for (Board.AbsenceRow a : after.absent) if (a.kind.equals(what) && a.mine) return null;
                return "accepted, but your «" + what + "» is not on the board";
            }
            default:
                return null;
        }
    }

    /**
     * Disk-only preview of the saved board plus local statements; no network or journal writes.
     * Always returns a board with fromServer false. A miss returns a placeholder with fetchedAt
     * zero, unlike a saved empty day, which has a positive fetchedAt.
     */
    public Board preview(String date) {
        List<Statement> all = statements();
        Board board = dayCache(date).read();
        if (board == null) {
            board = new Board();
            board.date = date;
        }
        return Fold.apply(board, Fold.forDate(all, board), true);
    }

    public Set<String> affectedDates() {
        Set<String> out = new HashSet<>();
        for (Statement s : statements()) if (!s.cellId.isEmpty()) out.add(s.cellId);
        return out;
    }
}
