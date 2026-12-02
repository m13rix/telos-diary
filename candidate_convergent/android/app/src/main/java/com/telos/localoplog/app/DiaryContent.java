package com.telos.localoplog.app;

import com.telos.localoplog.core.Board;
import java.nio.charset.StandardCharsets;
import java.security.MessageDigest;
import java.security.NoSuchAlgorithmException;

/** Read-only presentation of a board. Shared diary operations remain in Engine. */
public final class DiaryContent {
    private DiaryContent() {}

    public static String homework(Board.Row row) {
        StringBuilder text = new StringBuilder();
        for (Board.EntryRow e : row.cell.entries) {
            if (text.length() > 0) text.append('\n');
            text.append(e.text);
        }
        if (text.length() == 0 && "text".equals(row.cell.headlineKind) && row.cell.headlineText != null) text.append(row.cell.headlineText);
        return text.toString();
    }

    /** A completion applies to this assignment revision, not to future edits of the same lesson. */
    public static String fingerprint(Board.Row row) {
        StringBuilder revision = new StringBuilder(homework(row));
        revision.append((char) 0).append(row.cell.headlineKind);
        for (Board.EntryRow entry : row.cell.entries) for (Board.Attachment file : entry.attachments) revision.append((char) 0).append(file.id);
        try {
            byte[] bytes = MessageDigest.getInstance("SHA-256").digest(revision.toString().getBytes(StandardCharsets.UTF_8));
            StringBuilder hex = new StringBuilder();
            final String digits = "0123456789abcdef";
            for (byte b : bytes) hex.append(digits.charAt((b & 255) >>> 4)).append(digits.charAt(b & 15));
            return hex.toString();
        } catch (NoSuchAlgorithmException impossible) { throw new AssertionError(impossible); }
    }

    public static String source(Board.Row row, String teacher, String empty, String self) {
        Board.EntryRow latest = null;
        for (Board.EntryRow e : row.cell.entries) {
            if (e.effect == Board.Effect.REJECTED || e.effect == Board.Effect.BLOCKED
                    || e.effect == Board.Effect.PENDING_REMOVE || e.effect == Board.Effect.PENDING_UNDO) continue;
            if (latest == null || (e.local && !latest.local) || (e.local == latest.local && e.lastAt >= latest.lastAt)) latest = e;
        }
        if (latest != null) {
            if (latest.mine && (latest.author == null || latest.author.isEmpty() || "you".equals(latest.author))) return self;
            if (latest.author != null && !latest.author.isEmpty()) return latest.author;
            return empty;
        }
        for (Board.AbsenceRow a : row.cell.absent) {
            if (a.local && a.effect != Board.Effect.REJECTED && a.effect != Board.Effect.BLOCKED) return a.mine ? self : a.author;
        }
        if ("official".equals(row.cell.headlineSource)) return teacher;
        for (int i = row.cell.absent.size() - 1; i >= 0; i--) {
            Board.AbsenceRow a = row.cell.absent.get(i);
            if (a.effect == Board.Effect.REJECTED || a.effect == Board.Effect.BLOCKED) continue;
            if (a.mine && (a.author == null || a.author.isEmpty() || "you".equals(a.author))) return self;
            if (a.author != null && !a.author.isEmpty()) return a.author;
        }
        return "official".equals(row.cell.headlineSource) ? teacher : empty;
    }
}
