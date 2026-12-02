package com.telos.localoplog.core;

import java.util.ArrayList;
import java.util.Collections;
import java.util.HashSet;
import java.util.List;
import java.util.Set;

/**
 * The fold that makes the phone honest: the server's board plus the phone's own statements, folded
 * by the same rules the server uses, with the phone's extra verb (withdraw before sending).
 *
 * <p>Three consequences, each one a defect of a "server board + display hint" design:
 * <ul>
 *   <li>a statement the server refused is folded as <b>refused</b>, not as "sending…";</li>
 *   <li>a statement withdrawn before it was sent leaves <b>no</b> row, because it never existed;</li>
 *   <li>a statement that could not be sent because its prerequisite failed is <b>blocked</b>, which
 *       is a different thing from the pupil's line being wrong.</li>
 * </ul>
 */
public final class Fold {
    private Fold() {}

    /** Fold this date's statements into the board. Idempotent: folding twice changes nothing. */
    public static Board apply(Board board, List<Statement> statements) {
        return apply(board, statements, false);
    }

    /**
     * @param staleBoard true when the board came from the phone's cache rather than the server. A
     *     delivered statement may then be newer than the board, and dropping it would make a
     *     sentence the pupil already saved disappear from the screen because the refresh failed.
     *     It is drawn as "sent, not in this copy" instead — visible, and not a claim about the class.
     */
    public static Board apply(Board board, List<Statement> statements, boolean staleBoard) {
        Set<String> cancelled = new HashSet<>();
        for (Statement s : statements) {
            if (Statement.CANCEL.equals(s.kind) && !Statement.CANCELLED.equals(s.state)
                    && s.cancelOf != null) {
                cancelled.add(s.cancelOf);
            }
        }
        for (Statement s : statements) {
            if (Statement.CANCEL.equals(s.kind)) continue;
            if (Statement.CANCELLED.equals(s.state)) continue;
            if (cancelled.contains(s.id)) continue;
            Board.Row row = board.row(s.cellId);
            if (row == null) continue;
            if (supersedesReview(s, board.fetchedAt, staleBoard)) {
                // The server reviewed a different version of this cell. Keep the local edit/evidence,
                // not its old review text, timeline trigger, or claim of confirmation.
                row.cell.review = Collections.emptyMap();
            }
            Board.Effect effect = effectOf(s);
            switch (s.kind) {
                case Statement.ADD:
                    if (Statement.SENT.equals(s.state)) {
                        // The server fold already shows (or holds) it. If this copy predates the
                        // send, show it as sent-but-unconfirmed rather than losing it on screen.
                        if (staleBoard && s.text != null && !s.text.isEmpty()
                                && !hasText(row.cell, s.text)) {
                            Board.EntryRow fb = new Board.EntryRow();
                            fb.text = s.text;
                            mergeAttachments(fb, s.attachments);
                            fb.mine = true;
                            fb.local = true;
                            fb.sentFallback = true;
                            fb.localId = s.id;
                            fb.author = "you";
                            fb.assertions = 1;
                            fb.effect = Board.Effect.PENDING_ADD;
                            fb.note = "sent \u2014 this copy of the board is older";
                            row.cell.entries.add(fb);
                        } else if (staleBoard && s.text != null) {
                            for (Board.EntryRow e : row.cell.entries) {
                                if (s.text.equals(e.text)) { mergeAttachments(e, s.attachments); break; }
                            }
                        }
                        break;
                    }
                    addLocalEntry(row.cell, s, effect);
                    break;
                case Statement.REMOVE:
                    for (Board.EntryRow e : row.cell.entries) {
                        if (!intersects(e.addSeqs, s.targetSeqs)) continue;
                        if (coversAll(e.addSeqs, s.targetSeqs)) {
                            setEffect(e, effect, s);
                        } else {
                            // The removal names only some of the assertions of this line. The
                            // server keeps it live through the others, so striking the whole line
                            // here would preview a deletion that will not happen.
                            if (effect != Board.Effect.REJECTED && effect != Board.Effect.BLOCKED) {
                                e.note = "removing some of the statements; the line stays on the board";
                            } else {
                                e.note = stateWord(s);
                            }
                        }
                    }
                    for (Board.EntryRow e : row.cell.entries) {
                        if (e.localId != null && s.targetIds.contains(e.localId)) setEffect(e, effect, s);
                    }
                    if (effect != Board.Effect.NONE) {
                        board.notices.add(s.describe() + " \u2014 " + stateWord(s));
                    }
                    break;
                case Statement.RETRACT:
                    if (s.targetSeqs.isEmpty()) break;
                    int target = s.targetSeqs.get(s.targetSeqs.size() - 1);
                    boolean touched = false;
                    for (Board.EntryRow e : row.cell.entries) {
                        if (e.addSeqs.contains(target)) { setEffect(e, Board.Effect.PENDING_UNDO, s); touched = true; }
                    }
                    for (Board.RemovedRow r : row.cell.removed) {
                        if (r.removedBySeqs.contains(target)) { r.effect = Board.Effect.PENDING_RESTORE; touched = true; }
                    }
                    if (!touched && effect != Board.Effect.NONE) {
                        board.notices.add(s.describe() + " \u2014 " + stateWord(s));
                    }
                    break;
                case Statement.NONE:
                case Statement.UNKNOWN:
                    addLocalAbsence(row.cell, s, effect);
                    break;
                default:
                    break; // reports never change the board
            }
        }
        return board;
    }

    private static boolean supersedesReview(Statement s, long fetchedAt, boolean staleBoard) {
        switch (s.kind) {
            case Statement.ADD: case Statement.REMOVE: case Statement.RETRACT:
            case Statement.NONE: case Statement.UNKNOWN:
                return Statement.UNSENT.equals(s.state)
                        || (staleBoard && Statement.SENT.equals(s.state)
                            && Math.max(s.createdAt, s.decidedAt) >= fetchedAt);
            default:
                return false;
        }
    }

    private static void setEffect(Board.EntryRow e, Board.Effect effect, Statement s) {
        if (effect == Board.Effect.REJECTED || effect == Board.Effect.BLOCKED) {
            // A refused statement must not change what the board claims. The row stays visible as
            // evidence that the pupil tried, and says why it is not on the class board.
            e.note = stateWord(s);
            return;
        }
        e.effect = effect;
    }

    private static void addLocalEntry(Board.Cell cell, Statement s, Board.Effect effect) {
        if (s.text == null || s.text.isEmpty()) return;
        for (Board.EntryRow e : cell.entries) {
            if (s.text.equals(e.text)) {
                mergeAttachments(e, s.attachments);
                if (effect == Board.Effect.REJECTED || effect == Board.Effect.BLOCKED) e.note = stateWord(s);
                else { e.effect = Board.Effect.PENDING_ADD; e.mine = true; e.local = false; }
                return;
            }
        }
        Board.EntryRow row = new Board.EntryRow();
        row.text = s.text;
        row.mine = true;
        row.local = true;
        row.localId = s.id;
        row.author = "you";
        row.assertions = 1;
        mergeAttachments(row, s.attachments);
        row.effect = effect == Board.Effect.NONE ? Board.Effect.PENDING_ADD : effect;
        row.note = (effect == Board.Effect.REJECTED || effect == Board.Effect.BLOCKED) ? stateWord(s) : null;
        cell.entries.add(row);
    }

    private static void addLocalAbsence(Board.Cell cell, Statement s, Board.Effect effect) {
        for (Board.AbsenceRow a : cell.absent) {
            if (a.kind.equals(s.kind) && a.mine) {
                if (effect == Board.Effect.REJECTED || effect == Board.Effect.BLOCKED) a.note = stateWord(s);
                else a.effect = Board.Effect.PENDING_ABSENCE;
                return;
            }
        }
        Board.AbsenceRow row = new Board.AbsenceRow();
        row.kind = s.kind;
        row.author = "you";
        row.mine = true;
        row.local = true;
        row.effect = effect == Board.Effect.NONE ? Board.Effect.PENDING_ABSENCE : effect;
        row.note = (effect == Board.Effect.REJECTED || effect == Board.Effect.BLOCKED) ? stateWord(s) : null;
        cell.absent.add(row);
    }

    private static void mergeAttachments(Board.EntryRow row, List<Board.Attachment> files) {
        for (Board.Attachment file : files) {
            if (!Board.Attachment.validId(file.id)) continue;
            if (!Board.Attachment.contains(row.attachments, file.id)) row.attachments.add(file);
        }
    }

    private static boolean hasText(Board.Cell cell, String text) {
        for (Board.EntryRow e : cell.entries) if (text.equals(e.text)) return true;
        for (Board.HeldRow h : cell.held) if (text.equals(h.text)) return true;
        for (Board.RemovedRow r : cell.removed) if (text.equals(r.text)) return true;
        return false;
    }

    private static Board.Effect effectOf(Statement s) {
        if (Statement.FAILED.equals(s.state)) return Board.Effect.REJECTED;
        if (Statement.BLOCKED.equals(s.state)) return Board.Effect.BLOCKED;
        return Board.Effect.NONE;
    }

    public static String stateWord(Statement s) {
        if (Statement.FAILED.equals(s.state)) {
            return "refused by the server" + (s.error == null || s.error.isEmpty() ? "" : ": " + s.error);
        }
        if (Statement.BLOCKED.equals(s.state)) {
            if (Statement.BLOCKED_BY_CANCEL.equals(s.blockedBy)) return "not sent: the earlier line was withdrawn";
            if (Statement.BLOCKED_BY_IDENTITY.equals(s.blockedBy)) {
                return "not sent: written in a previous session \u2014 it may already be on the class board";
            }
            return "not sent: an earlier line was refused";
        }
        if (Statement.UNSENT.equals(s.state) || s.attempts > 0) return "waiting to be sent";
        return "";
    }

    private static boolean coversAll(List<Integer> adds, List<Integer> targets) {
        if (adds.isEmpty()) return true;
        for (Integer a : adds) if (!targets.contains(a)) return false;
        return true;
    }

    private static boolean intersects(List<Integer> a, List<Integer> b) {
        for (Integer x : b) if (a.contains(x)) return true;
        return false;
    }

    /** The chips the UI shows. Derived, never stored: the server is the state of the class board. */
    public static String label(Board.Cell c) {
        if ("held".equals(c.state)) return "Withheld";
        if ("text".equals(c.state)) return "Homework";
        if ("none".equals(c.state)) return "No homework";
        if ("unknown".equals(c.state)) return "Not known";
        if ("disputed".equals(c.state)) return "Disputed";
        for (Board.EntryRow e : c.entries) {
            if (e.sentFallback) return "Sent, not in this copy";
            if (e.local && e.effect != Board.Effect.REJECTED && e.effect != Board.Effect.BLOCKED) return "Your line, unsent";
        }
        return "No report";
    }

    public static int answered(Board board) {
        int n = 0;
        for (Board.Row r : board.lessons) if (r.cell.answered() || r.cell.heldCount > 0) n++;
        return n;
    }

    public static List<Statement> forDate(List<Statement> all, Board board) {
        Set<String> cells = new HashSet<>();
        for (Board.Row r : board.lessons) cells.add(r.cellId);
        List<Statement> out = new ArrayList<>();
        for (Statement s : all) if (cells.contains(s.cellId)) out.add(s);
        return out;
    }
}
