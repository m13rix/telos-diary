package com.telos.localoplog.core;

import java.util.ArrayList;
import java.util.LinkedHashMap;
import java.util.List;
import java.util.Map;

/**
 * One statement the pupil made, as it is written to the phone's journal.
 *
 * <p>The journal stores statements, not HTTP requests. A statement is the same shape as the server's
 * op, plus the two things only the phone knows: an unsent statement can be <b>withdrawn from the
 * book</b> before it is sent, and it can depend on another statement the phone has not sent yet.
 */
public final class Statement {
    public static final String ADD = "add";
    public static final String REMOVE = "remove";
    public static final String RETRACT = "retract";
    public static final String NONE = "none";
    public static final String UNKNOWN = "unknown";
    public static final String REPORT = "report";
    /** A phone-only verb: withdraw an unsent statement. Never reaches the server. */
    public static final String CANCEL = "cancel";

    public static final String UNSENT = "unsent";
    public static final String BLOCKED = "blocked";
    public static final String SENT = "sent";
    public static final String FAILED = "failed";
    public static final String CANCELLED = "cancelled";

    // why a statement is blocked (a prerequisite was rejected, not this statement)
    public static final String BLOCKED_BY_FAILURE = "prerequisite-rejected";
    public static final String BLOCKED_BY_CANCEL = "prerequisite-withdrawn";
    /** Written under a previous session: its opId is not a replay under the new participant. */
    public static final String BLOCKED_BY_IDENTITY = "session-changed";

    public String id = "";
    public String kind = "";
    public String cellId = "";
    public String text;
    /** Server seqs this statement acts on (remove/retract). */
    public final List<Integer> targetSeqs = new ArrayList<>();
    /** Local statement ids this statement acts on; resolved to server seqs when they are sent. */
    public final List<String> targetIds = new ArrayList<>();

    // report payload
    public String targetKind;
    public Integer targetSeq;
    public Integer targetHoldSeq;
    public String reason;
    public String note;

    /** Files this add names. The wire carries only ids; metadata is kept for offline rendering. */
    public final List<Board.Attachment> attachments = new ArrayList<>();
    /** For kind=CANCEL: the statement withdrawn on this phone. */
    public String cancelOf;

    /**
     * The postcondition this statement claims, in the board's own vocabulary:
     * {@code present:<text>} or {@code absent:<text>} or {@code claim:<kind>}. The client checks the
     * cell that comes back with the answer against it, so "accepted" and "did what I said" are two
     * different facts and the pupil is told which one they got.
     */
    public String expect;

    public long createdAt;
    /**
     * The participant id that was signed in when this statement was written. The server's opId
     * dedupe is per participant, so a statement replayed under a different identity is a NEW op,
     * not a replay: the drain needs to know when that has happened.
     */
    public String participant;

    // ---- lifecycle, rebuilt from the journal's event lines ----
    public String state = UNSENT;
    public String blockedBy;
    public String error;
    public int httpStatus;
    public int attempts;
    public Integer serverSeq;
    /** "saved:<id>:<status>" | "deduped:<id>:<status>" | "rejected:<http>:<error>" */
    public String reportAnswer;
    /** What the server's answer showed about the effect of this statement (null = as expected). */
    public String effectNote;
    public long decidedAt;

    public boolean isReport() { return REPORT.equals(kind); }

    public boolean isPending() { return UNSENT.equals(state) || BLOCKED.equals(state); }

    public String describe() {
        switch (kind) {
            case ADD: return "line \u00ab" + text + "\u00bb";
            case REMOVE: return "remove \u00ab" + (text == null ? "line" : text) + "\u00bb";
            case RETRACT: return "undo";
            case NONE: return "\u00abno homework\u00bb";
            case UNKNOWN: return "\u00abnot known\u00bb";
            case REPORT: return "report (" + reason + ")";
            case CANCEL: return "withdraw on this phone";
            default: return kind;
        }
    }

    public Map<String, Object> toMap() {
        Map<String, Object> m = new LinkedHashMap<>();
        m.put("t", "st");
        m.put("id", id);
        m.put("kind", kind);
        m.put("cell", cellId);
        if (text != null) m.put("text", text);
        if (!targetSeqs.isEmpty()) m.put("seqs", targetSeqs);
        if (!targetIds.isEmpty()) m.put("dep", targetIds);
        if (!attachments.isEmpty()) m.put("attachments", Board.Attachment.mapsOf(attachments));
        if (targetKind != null) m.put("targetKind", targetKind);
        if (targetSeq != null) m.put("targetSeq", targetSeq);
        if (targetHoldSeq != null) m.put("targetHoldSeq", targetHoldSeq);
        if (reason != null) m.put("reason", reason);
        if (note != null) m.put("note", note);
        if (cancelOf != null) m.put("cancelOf", cancelOf);
        if (expect != null) m.put("expect", expect);
        if (effectNote != null) m.put("fx", effectNote);
        if (participant != null) m.put("pid", participant);
        m.put("at", createdAt);
        return m;
    }

    public static Statement fromMap(Map<String, Object> m) {
        Statement s = new Statement();
        s.id = Json.str(m, "id", "");
        s.kind = Json.str(m, "kind", "");
        s.cellId = Json.str(m, "cell", "");
        s.text = m.containsKey("text") ? Json.str(m, "text", null) : null;
        for (Object v : Json.arr(m, "seqs")) if (v instanceof Number) s.targetSeqs.add(((Number) v).intValue());
        for (Object v : Json.arr(m, "dep")) if (v instanceof String) s.targetIds.add((String) v);
        s.attachments.addAll(Board.Attachment.listOf(Json.objs(m, "attachments")));
        s.targetKind = m.containsKey("targetKind") ? Json.str(m, "targetKind", null) : null;
        if (m.containsKey("targetSeq")) s.targetSeq = (int) Json.num(m, "targetSeq", 0);
        if (m.containsKey("targetHoldSeq")) s.targetHoldSeq = (int) Json.num(m, "targetHoldSeq", 0);
        s.reason = m.containsKey("reason") ? Json.str(m, "reason", null) : null;
        s.note = m.containsKey("note") ? Json.str(m, "note", null) : null;
        s.cancelOf = m.containsKey("cancelOf") ? Json.str(m, "cancelOf", null) : null;
        s.expect = m.containsKey("expect") ? Json.str(m, "expect", null) : null;
        s.effectNote = m.containsKey("fx") ? Json.str(m, "fx", null) : null;
        s.participant = m.containsKey("pid") ? Json.str(m, "pid", null) : null;
        s.createdAt = Json.num(m, "at", 0L);
        return s;
    }
}
