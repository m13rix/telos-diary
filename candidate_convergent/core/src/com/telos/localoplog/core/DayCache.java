package com.telos.localoplog.core;

import java.io.File;
import java.io.FileOutputStream;
import java.io.IOException;
import java.nio.charset.StandardCharsets;
import java.util.HashMap;
import java.util.List;
import java.util.Map;

/** A single day in one viewer scope. Only server replies are stored here, never local folds. */
final class DayCache {
    // Shared by Engine instances in this process, including a recreated Activity. The lock only
    // covers reservation and disk commit, never network I/O; readers rely on atomic replacement.
    private static final Map<File, Flight> FLIGHTS = new HashMap<>();

    private static final class Flight {
        int refreshes;
        boolean prefetching;
        boolean superseded;
    }

    private final File file;
    private final String date;
    private final String classId;
    private final Net net;

    DayCache(File root, String date, String baseUrl, String classId, String participantId, String token) {
        this.date = date;
        this.classId = classId;
        this.net = new Net(baseUrl, token);
        File destination = null;
        if (Dates.valid(date) && identified(baseUrl) && identified(classId) && identified(participantId)) {
            // Keep the full configured endpoint (including any path); never include the token or
            // consult the old unowned cache/date.json. The tuple encoding avoids separator aliasing.
            String key = Journal.sha256(Json.write(Json.list(baseUrl, classId, participantId)));
            destination = new File(new File(root, "cache/day-v2/" + key), date + ".json");
        }
        file = destination;
    }

    private static boolean identified(String part) {
        return part != null && !part.trim().isEmpty();
    }

    Board read() {
        if (file == null) return null;
        // Sample before opening the file, so a concurrent refresh can only understate freshness.
        long savedAt = file.lastModified();
        String raw = Json.readFile(file);
        if (raw == null) return null;
        try {
            Board board = parse(Json.obj(Json.parse(raw)));
            board.fromServer = false;
            board.fetchedAt = savedAt > 0 ? savedAt : file.lastModified();
            return board;
        } catch (IOException | RuntimeException e) {
            return null;
        }
    }

    Board refresh() throws IOException {
        if (file == null) return parse(fetch().json);
        Flight flight;
        synchronized (FLIGHTS) {
            flight = FLIGHTS.computeIfAbsent(file, ignored -> new Flight());
            flight.refreshes++;
            if (flight.prefetching) flight.superseded = true;
        }
        try {
            Net.Resp response = fetch();
            // Store the exact viewer-scoped day reply, including its review summary. Do not fetch
            // or persist the separate inbox or review detail here, or persist the local fold.
            Board board = parse(response.json);
            synchronized (FLIGHTS) {
                save(response.body);
            }
            return board;
        } finally {
            synchronized (FLIGHTS) {
                flight.refreshes--;
                release(flight);
            }
        }
    }

    boolean prefetch() {
        if (file == null) return false;
        Flight flight;
        synchronized (FLIGHTS) {
            if (read() != null) return true;
            flight = FLIGHTS.computeIfAbsent(file, ignored -> new Flight());
            if (flight.refreshes > 0 || flight.prefetching) return false;
            flight.prefetching = true;
            flight.superseded = false;
        }
        try {
            Net.Resp response = fetch();
            parse(response.json);
            synchronized (FLIGHTS) {
                if (read() != null) return true;
                return !flight.superseded && save(response.body);
            }
        } catch (IOException e) {
            return read() != null;
        } finally {
            synchronized (FLIGHTS) {
                flight.prefetching = false;
                release(flight);
            }
        }
    }

    private void release(Flight flight) {
        if (flight.refreshes == 0 && !flight.prefetching) FLIGHTS.remove(file);
    }

    private Net.Resp fetch() throws IOException {
        if (!Dates.valid(date)) throw new IOException("invalid day date");
        return net.dayResponse(date);
    }

    private Board parse(Map<String, Object> json) throws IOException {
        // A 200 with no lessons array is not a known-empty day. Never save a mismatched reply.
        if (!date.equals(Json.str(json, "date", "")) || !(json.get("lessons") instanceof List)
                || (identified(classId) && !classId.equals(Json.str(Json.obj(json.get("class")), "id", "")))) {
            throw new IOException("invalid day reply");
        }
        return Net.parseDay(json);
    }

    /** Called under FLIGHTS. A failed/interrupted commit leaves the old snapshot readable. */
    private boolean save(String raw) {
        if (raw.equals(Json.readFile(file))) return true;
        File dir = file.getParentFile();
        if (!dir.isDirectory() && !dir.mkdirs() && !dir.isDirectory()) return false;
        File tmp = null;
        try {
            tmp = File.createTempFile(date + "-", ".tmp", dir);
            try (FileOutputStream out = new FileOutputStream(tmp)) {
                out.write(raw.getBytes(StandardCharsets.UTF_8));
                out.getFD().sync();
            }
            // Same-directory POSIX rename on Android/Linux (also available on minSdk 24).
            // Do not unlink the destination or fall back to copying over it if rename fails.
            return tmp.renameTo(file);
        } catch (IOException e) {
            return false;
        } finally {
            if (tmp != null) tmp.delete();
        }
    }
}
