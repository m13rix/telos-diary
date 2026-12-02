package com.telos.localoplog.core;

import java.util.List;
import java.util.Map;

/**
 * The phone is a replica, and this is its receipt.
 *
 * <p>After the queue is empty there is exactly one correct rendering: the server's own fold. So the
 * client folds the board it just received (with its own statements, which should change nothing) and
 * compares the canonical projection with the server's projection taken before folding. If they
 * differ, the phone says so instead of showing a board it cannot vouch for.
 *
 * <p>This is deliberately weaker than "the client is always right": it never invents a state. It is
 * deliberately stronger than "2xx means it worked": it is checked on the rendered board, per lesson.
 */
public final class Converge {
    private Converge() {}

    public static final class Result {
        public final boolean ok;
        public final String detail;
        public final String digest;

        Result(boolean ok, String detail, String digest) {
            this.ok = ok;
            this.detail = detail;
            this.digest = digest;
        }
    }

    /** Compare a projection taken before folding with the same projection taken after. */
    public static Result check(Map<String, Object> before, Map<String, Object> after) {
        String diff = Board.diff(before, after);
        String digest = Journal.sha256(Json.write(after)).substring(0, 16);
        return new Result(diff == null, diff, digest);
    }

    /** Fold the statements into the board and prove the fold changed nothing it should not have. */
    public static Result check(Board serverBoard, List<Statement> statements) {
        Map<String, Object> before = serverBoard.canon();
        Board folded = Fold.apply(serverBoard, Fold.forDate(statements, serverBoard));
        return check(before, folded.canon());
    }
}
