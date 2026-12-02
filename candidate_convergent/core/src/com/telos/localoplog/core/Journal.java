package com.telos.localoplog.core;

import java.io.ByteArrayOutputStream;
import java.io.File;
import java.io.FileOutputStream;
import java.io.IOException;
import java.io.FileInputStream;
import java.io.InputStream;
import java.io.RandomAccessFile;
import java.nio.charset.StandardCharsets;
import java.nio.file.Files;
import java.nio.file.StandardCopyOption;
import java.security.MessageDigest;
import java.util.ArrayList;
import java.util.LinkedHashMap;
import java.util.LinkedHashSet;
import java.util.List;
import java.util.Map;
import java.util.Set;

/**
 * The phone's journal: an append-only file of JSON lines, one statement or one outcome per line,
 * flushed with fsync before the caller is told the sentence is saved.
 *
 * <p>Why not SQLite? Because the journal file is the same code on Android and on a plain JVM, so the
 * exact bytes that survive a real {@code kill -9} here are the bytes the phone writes. A record is
 * either wholly present and fsynced, or absent; a torn last line (power loss mid-write) is cut back
 * to the last newline on open, so it can never be half-interpreted.
 *
 * <p>The file is per class offering, not per session: a session that expires cannot strand a
 * sentence, because the journal is not keyed by the credential that happens to carry it.
 */
public final class Journal {
    private static final String FILE = "journal.jsonl";

    private final File file;
    private final Object lock = new Object();

    public Journal(File dir, String classKey) {
        if (!dir.exists() && !dir.mkdirs()) throw new IllegalStateException("cannot create " + dir);
        this.file = new File(dir, sanitize(classKey) + "." + FILE);
        heal();
    }

    public File file() { return file; }

    /** A stable, filesystem-safe key: logical server + class, never the participant id. */
    public static String classKey(String baseUrl, String classId) {
        return sha256(ProductionEndpoint.journalOrigin(baseUrl) + "|" + classId).substring(0, 16);
    }

    public static String sha256(String s) {
        try {
            MessageDigest md = MessageDigest.getInstance("SHA-256");
            byte[] d = md.digest(s.getBytes(StandardCharsets.UTF_8));
            StringBuilder b = new StringBuilder();
            for (byte x : d) b.append(String.format("%02x", x));
            return b.toString();
        } catch (Exception e) {
            throw new IllegalStateException(e);
        }
    }

    private static String sanitize(String s) {
        StringBuilder b = new StringBuilder();
        for (char c : s.toCharArray()) b.append(Character.isLetterOrDigit(c) || c == '-' || c == '_' ? c : '_');
        return b.toString();
    }

    /** Cut a torn trailing line left by a crash mid-write. */
    private void heal() {
        if (!file.exists()) return;
        try (RandomAccessFile raf = new RandomAccessFile(file, "rw")) {
            long n = raf.length();
            if (n == 0) return;
            raf.seek(n - 1);
            if (raf.read() == '\n') return;
            long keep = 0;
            for (long i = n - 1; i >= 0; i--) {
                raf.seek(i);
                if (raf.read() == '\n') { keep = i + 1; break; }
            }
            raf.setLength(keep);
            raf.getFD().sync();
        } catch (IOException ignored) {
        }
    }

    public void append(Map<String, Object> line) {
        byte[] bytes = (Json.write(line) + "\n").getBytes(StandardCharsets.UTF_8);
        synchronized (lock) {
            try (FileOutputStream out = new FileOutputStream(file, true)) {
                out.write(bytes);
                out.flush();
                out.getFD().sync();
            } catch (IOException e) {
                throw new IllegalStateException("journal write failed", e);
            }
        }
    }

    /**
     * Bounded memory, the write-ahead-log way: rewrite the journal as "the statements that are still
     * alive on this phone", dropping outcomes nobody will read again. A checkpoint is written to a
     * sibling file, fsynced, then moved over the journal with an atomic rename, so a crash leaves
     * either the old journal or the new one intact — never a mixture and never a torn head.
     *
     * <p>Nothing on the wire depends on a delivered statement being in this file: the server owns
     * delivered facts, and a pending statement stores the seqs it targets. Only the local history
     * sheet gets shorter.
     */
    public long compact(List<Statement> keep) {
        synchronized (lock) {
            File tmp = new File(file.getParentFile(), file.getName() + ".tmp");
            try (FileOutputStream out = new FileOutputStream(tmp)) {
                for (Statement s : keep) {
                    out.write((Json.write(s.toMap()) + "\n").getBytes(StandardCharsets.UTF_8));
                    out.write((Json.write(eventLine(s)) + "\n").getBytes(StandardCharsets.UTF_8));
                }
                out.flush();
                out.getFD().sync();
            } catch (IOException e) {
                throw new IllegalStateException("journal checkpoint failed", e);
            }
            try {
                Files.move(tmp.toPath(), file.toPath(),
                        StandardCopyOption.ATOMIC_MOVE, StandardCopyOption.REPLACE_EXISTING);
            } catch (IOException e) {
                tmp.delete();
                throw new IllegalStateException("journal checkpoint rename failed", e);
            }
            tmp.delete();
            return file.length();
        }
    }

    /** The same event shape append() writes, rebuilt from a statement's current life. */
    private static Map<String, Object> eventLine(Statement s) {
        Map<String, Object> m = new LinkedHashMap<>();
        m.put("t", "ev");
        m.put("id", s.id);
        m.put("s", s.state);
        m.put("at", s.decidedAt > 0 ? s.decidedAt : s.createdAt);
        m.put("attempts", s.attempts);
        if (s.error != null) m.put("err", s.error);
        if (s.httpStatus > 0) m.put("http", s.httpStatus);
        if (s.serverSeq != null) m.put("seq", s.serverSeq);
        if (s.reportAnswer != null) m.put("rep", s.reportAnswer);
        if (s.blockedBy != null) m.put("blockedBy", s.blockedBy);
        if (s.effectNote != null) m.put("fx", s.effectNote);
        return m;
    }

    /** How long local history is kept after a statement no longer matters to the wire. */
    public static final long KEEP_RECENT_MS = 14L * 24 * 60 * 60 * 1000;
    /** Below this size a checkpoint is pure cost. */
    public static final long COMPACT_ABOVE_BYTES = 256L * 1024;

    /**
     * Checkpoint if the journal has grown past the threshold. Returns the new length, or 0 when
     * nothing was done. What is kept: every statement that is still pending (and, transitively, the
     * statements a pending one depends on), plus recent local history. What is dropped: settled
     * statements older than the history window — delivered facts the server owns.
     */
    public long maybeCompact(List<Statement> all, long now) {
        if (file.length() < COMPACT_ABOVE_BYTES) return 0;
        Map<String, Statement> byId = new LinkedHashMap<>();
        for (Statement s : all) byId.put(s.id, s);
        Set<String> keep = new LinkedHashSet<>();
        for (Statement s : all) {
            boolean live = s.isPending() || Statement.UNSENT.equals(s.state)
                    || Statement.BLOCKED.equals(s.state)
                    || (Statement.CANCEL.equals(s.kind) && Statement.UNSENT.equals(s.state));
            if (live || now - s.createdAt <= KEEP_RECENT_MS) keep.add(s.id);
        }
        // Dependency closure: a queued statement may name an older statement it acts on.
        List<String> queue = new ArrayList<>(keep);
        for (int i = 0; i < queue.size(); i++) {
            Statement s = byId.get(queue.get(i));
            if (s == null) continue;
            for (String dep : s.targetIds) {
                if (dep != null && !keep.contains(dep) && byId.containsKey(dep)) {
                    keep.add(dep);
                    queue.add(dep);
                }
            }
            if (s.cancelOf != null && !keep.contains(s.cancelOf) && byId.containsKey(s.cancelOf)) {
                keep.add(s.cancelOf);
                queue.add(s.cancelOf);
            }
        }
        if (keep.size() >= all.size()) return 0;
        List<Statement> out = new ArrayList<>();
        for (Statement s : all) if (keep.contains(s.id)) out.add(s);
        return compact(out);
    }

    /** Every statement ever written, with the latest outcome applied, oldest first. */
    public List<Statement> load() {
        List<String> lines = rawLines();
        Map<String, Statement> byId = new LinkedHashMap<>();
        Map<String, String> lastEvent = new LinkedHashMap<>();
        for (String line : lines) {
            Map<String, Object> m;
            try {
                m = Json.obj(Json.parse(line));
            } catch (RuntimeException e) {
                continue; // a line this build cannot read is ignored, never guessed at
            }
            String t = Json.str(m, "t", "");
            if ("st".equals(t)) {
                Statement s;
                try {
                    s = Statement.fromMap(m);
                } catch (RuntimeException e) {
                    continue;
                }
                if (!s.id.isEmpty() && !byId.containsKey(s.id)) byId.put(s.id, s);
            } else if ("ev".equals(t)) {
                String id = Json.str(m, "id", "");
                if (id.isEmpty()) continue;
                Statement s = byId.get(id);
                if (s == null) continue;
                String state = Json.str(m, "s", "");
                if (!state.isEmpty()) {
                    s.state = state;
                    lastEvent.put(id, Json.write(m));
                }
                s.error = m.containsKey("err") ? Json.str(m, "err", null) : s.error;
                s.httpStatus = (int) Json.num(m, "http", s.httpStatus);
                s.attempts = (int) Json.num(m, "attempts", s.attempts);
                s.blockedBy = m.containsKey("blockedBy") ? Json.str(m, "blockedBy", null) : s.blockedBy;
                if (m.containsKey("seq")) s.serverSeq = (int) Json.num(m, "seq", 0);
                if (m.containsKey("rep")) s.reportAnswer = Json.str(m, "rep", null);
                if (m.containsKey("fx")) s.effectNote = Json.str(m, "fx", null);
                s.decidedAt = Json.num(m, "at", 0L);
            }
        }
        List<Statement> out = new ArrayList<>(byId.values());
        out.sort((a, b) -> a.createdAt != b.createdAt ? Long.compare(a.createdAt, b.createdAt)
                : a.id.compareTo(b.id));
        return out;
    }

    private List<String> rawLines() {
        List<String> out = new ArrayList<>();
        if (!file.exists()) return out;
        try (InputStream in = new FileInputStream(file)) {
            byte[] all = readAll(in);
            ByteArrayOutputStream cur = new ByteArrayOutputStream();
            for (byte b : all) {
                if (b == '\n') {
                    out.add(new String(cur.toByteArray(), StandardCharsets.UTF_8));
                    cur.reset();
                } else {
                    cur.write(b);
                }
            }
        } catch (IOException ignored) {
        }
        return out;
    }

    private static byte[] readAll(InputStream in) throws IOException {
        ByteArrayOutputStream out = new ByteArrayOutputStream();
        byte[] buf = new byte[8192];
        int n;
        while ((n = in.read(buf)) != -1) out.write(buf, 0, n);
        return out.toByteArray();
    }
}
