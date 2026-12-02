package com.telos.localoplog.core;

import java.util.ArrayList;
import java.util.Collections;
import java.util.LinkedHashMap;
import java.util.List;
import java.util.Map;
import java.util.TreeMap;
import java.util.TreeSet;
import java.util.regex.Pattern;

/**
 * The board the pupil sees: the server's fold of the class statements, with the phone's own
 * statements folded in by {@link Fold}. It is a projection, never a store of truth.
 */
public final class Board {
    /** Immutable file metadata returned by GET /api/day: names and sizes are display data, not paths. */
    public static final class Attachment {
        private static final Pattern ID = Pattern.compile("^att_[0-9a-f]{16}$");
        public String id = "";
        public String name = "";
        public long size;
        public String contentType = "";
        public String url = "";

        public static boolean validId(String id) {
            return id != null && ID.matcher(id).matches();
        }

        public static Attachment fromMap(Map<String, Object> m) {
            Attachment a = new Attachment();
            a.id = Json.str(m, "id", "");
            a.name = Json.str(m, "name", "");
            a.size = Json.num(m, "size", 0L);
            a.contentType = Json.str(m, "contentType", "application/octet-stream");
            a.url = Json.str(m, "url", "");
            return validId(a.id) ? a : null;
        }

        public Map<String, Object> toMap() {
            Map<String, Object> m = new LinkedHashMap<>();
            m.put("id", id);
            m.put("name", name);
            m.put("size", size);
            m.put("contentType", contentType);
            m.put("url", url);
            return m;
        }

        public static List<Attachment> listOf(List<Map<String, Object>> maps) {
            List<Attachment> out = new ArrayList<>();
            for (Map<String, Object> m : maps) {
                Attachment a = fromMap(m);
                if (a != null && !contains(out, a.id)) out.add(a);
            }
            return out;
        }

        public static boolean contains(List<Attachment> list, String id) {
            for (Attachment a : list) if (a.id.equals(id)) return true;
            return false;
        }

        public static List<Map<String, Object>> mapsOf(List<Attachment> list) {
            List<Map<String, Object>> out = new ArrayList<>();
            for (Attachment a : list) if (validId(a.id)) out.add(a.toMap());
            return out;
        }

        public static List<String> ids(List<Attachment> list) {
            java.util.TreeSet<String> ids = new TreeSet<>();
            for (Attachment a : list) if (validId(a.id)) ids.add(a.id);
            return new ArrayList<>(ids);
        }
    }

    public String date = "";
    public String today = "";
    public String classId = "";
    public String className = "";
    public String schoolYear = "";
    public long fetchedAt;
    public boolean fromServer;
    public final List<Row> lessons = new ArrayList<>();
    /** Dates that have a lesson for this pupil, as the server computed them (week strip). */
    public final List<String> dates = new ArrayList<>();
    /** Freshness of the official reading for this date, for the sources disclosure. */
    public String coverageSource = "";
    public String coverageImporter = "";
    public String coverageStatus = "";
    public long coverageAt;
    public boolean coverageComplete;
    public int coverageUnlisted;
    public int coverageConflicting;
    /** Accepted-but-not-shown checks and report dedupes, for the status line. */
    public final List<String> notices = new ArrayList<>();

    public Row row(String cellId) {
        for (Row r : lessons) if (r.cellId.equals(cellId)) return r;
        return null;
    }

    public static final class Row {
        public String lessonId = "";
        public String cellId = "";
        public int slot;
        public String startTime = "";
        public String subject = "";
        public String group = "";
        /** occurrence.status from the server: "scheduled" | "canceled" (or similar). */
        public String status = "scheduled";
        public String canceledBy = "";
        public String canceledReason = "";
        public String movedFrom = "";
        public String movedTo = "";
        public boolean withdrawn;
        public boolean fork;
        public boolean slotConflict;
        public boolean newSince;
        public Cell cell = new Cell();

        /**
         * May this lesson be edited from the phone? A cancelled or withdrawn occurrence must be
         * readable but not writable: homework on a lesson that will not happen is noise the class
         * then has to clean up. A moved lesson still happens, so it stays editable.
         */
        public boolean acceptsEdits() {
            return !"canceled".equals(status) && !withdrawn
                    && (movedTo == null || movedTo.isEmpty());
        }
    }

    public static final class Cell {
        public String state = "unclaimed";
        public long updatedAt;
        public String officialState = "uncovered";
        public String officialKind = "uncovered";
        public String officialNote = "";
        public String officialText = "";
        public final List<String> officialTexts = new ArrayList<>();
        public int officialHistory;
        public String orderDivergence;
        /** "community" | "official" | null — where the headline the server chose comes from. */
        public String headlineSource = "";
        public int conflictCount;
        public String assurance = "";
        /** The headline the server chose, including an official-only assignment. */
        public String headlineKind = "";
        public String headlineText = "";
        public boolean headlineContested;
        public long headlineNewestAt;
        public final List<String> headlineTexts = new ArrayList<>();
        /** Server-curated presentation only; never an assertion or an edit source. Empty if unknown or locally superseded. */
        public Map<String, Object> review = Collections.emptyMap();
        public final List<EntryRow> entries = new ArrayList<>();
        public final List<AbsenceRow> absent = new ArrayList<>();
        public final List<RemovedRow> removed = new ArrayList<>();
        public final List<HeldRow> held = new ArrayList<>();
        public int heldCount;

        /**
         * Does the <b>class board</b> answer this lesson? A line that exists only on this phone
         * does not: "3 of 5 lessons have something on the board" must not count the pupil's own
         * unsent sentence as the class's answer.
         */
        public boolean answered() {
            for (EntryRow e : entries) if (e.isAccepted() && !e.local) return true;
            for (AbsenceRow a : absent) if (a.isAccepted() && !a.local) return true;
            return false;
        }
    }

    /** How a row stands relative to the phone's own unsent statements. */
    public enum Effect {
        NONE, PENDING_ADD, PENDING_REMOVE, PENDING_UNDO, PENDING_RESTORE, PENDING_ABSENCE,
        /** The server refused this statement. Shown as evidence, never counted as homework. */
        REJECTED,
        /** Not even sent: a statement it depends on was refused or withdrawn. */
        BLOCKED
    }

    public static final class EntryRow {
        public String text = "";
        public boolean mine;
        public String author = "";
        public int assertions;
        public long lastAt;
        public final List<Integer> addSeqs = new ArrayList<>();
        /** File metadata named by the live add assertions grouped into this line. */
        public final List<Attachment> attachments = new ArrayList<>();
        public Effect effect = Effect.NONE;
        public String note;
        /** True for a line that exists only on this phone (never accepted by the server). */
        public boolean local;
        /**
         * A delivered line that this copy of the board is too old to show. It is drawn as proof
         * that the sentence is not lost, never as a claim about the class board.
         */
        public boolean sentFallback;
        /** For a local row: the journal statement that would create it, so it can be withdrawn. */
        public String localId;

        public boolean isAccepted() {
            return local || effect != Effect.REJECTED && effect != Effect.BLOCKED;
        }
    }

    public static final class AbsenceRow {
        public String kind = "none";
        public int seq;
        public String author = "";
        public boolean mine;
        public Effect effect = Effect.NONE;
        public String note;
        public boolean local;

        public boolean isAccepted() {
            return local || (effect != Effect.REJECTED && effect != Effect.BLOCKED);
        }
    }

    public static final class RemovedRow {
        public String text = "";
        public String author = "";
        public final List<Integer> removedBySeqs = new ArrayList<>();
        public final List<String> removedByNames = new ArrayList<>();
        public Effect effect = Effect.NONE;

        public int restoreTarget() {
            // Restoring means withdrawing EVERY live removal, otherwise the newest one keeps the line
            // down and the pupil's tap does nothing (candidate_android_outbox: removedBy[0] only).
            return removedBySeqs.isEmpty() ? -1 : removedBySeqs.get(removedBySeqs.size() - 1);
        }
    }

    public static final class HeldRow {
        public String text;          // null when the server withholds it from this reader
        public boolean textWithheld;
        public boolean mine;
        public boolean appealable;
        public boolean overdue;
        public int holdSeq;
        public String kind = "entry";
    }

    /**
     * A canonical form of the board, used to compare what the phone predicts with what the server
     * shows. Deliberately ignores authors and times: those legitimately differ between a prediction
     * and a later read.
     */
    public Map<String, Object> canon() {
        Map<String, Object> out = new LinkedHashMap<>();
        for (Row r : lessons) {
            Cell c = r.cell;
            Map<String, Object> m = new LinkedHashMap<>();
            m.put("state", c.state);
            TreeSet<String> texts = new TreeSet<>();
            Map<String, Object> filesByText = new TreeMap<>();
            TreeSet<String> allFiles = new TreeSet<>();
            for (EntryRow e : c.entries) if (e.isAccepted()) {
                texts.add(e.text);
                List<String> ids = Attachment.ids(e.attachments);
                if (!ids.isEmpty()) {
                    // Association matters: swapping Alice's file from line 1 to line 2 is a different
                    // board even when the set of texts and the set of file ids are unchanged.
                    filesByText.put(e.text, ids);
                    allFiles.addAll(ids);
                }
            }
            m.put("entries", new ArrayList<>(texts));
            // Empty files are omitted so the pre-attachment canonical digest is byte-for-byte old.
            if (!allFiles.isEmpty()) m.put("attachments", filesByText);
            TreeSet<String> absent = new TreeSet<>();
            for (AbsenceRow a : c.absent) if (a.isAccepted()) absent.add(a.kind);
            m.put("absent", new ArrayList<>(absent));
            TreeSet<String> removed = new TreeSet<>();
            for (RemovedRow x : c.removed) if (x.effect == Effect.NONE) removed.add(x.text);
            m.put("removed", new ArrayList<>(removed));
            m.put("held", c.heldCount);
            out.put(r.cellId, m);
        }
        return out;
    }

    public static String diff(Map<String, Object> expected, Map<String, Object> actual) {
        if (!expected.keySet().equals(actual.keySet())) {
            return "different lessons: expected " + expected.keySet() + " got " + actual.keySet();
        }
        for (String k : expected.keySet()) {
            String a = Json.write(expected.get(k));
            String b = Json.write(actual.get(k));
            if (!a.equals(b)) return k + ": expected " + a + " got " + b;
        }
        return null;
    }
}
