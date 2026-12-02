package com.telos.localoplog.it;

import com.sun.net.httpserver.HttpExchange;
import com.sun.net.httpserver.HttpServer;
import com.telos.localoplog.core.Board;
import com.telos.localoplog.core.Engine;
import com.telos.localoplog.core.Json;
import com.telos.localoplog.core.Statement;

import java.io.IOException;
import java.net.InetSocketAddress;
import java.nio.charset.StandardCharsets;
import java.nio.file.Files;
import java.nio.file.Path;
import java.nio.file.attribute.FileTime;
import java.util.Comparator;
import java.util.concurrent.CountDownLatch;
import java.util.concurrent.ExecutorService;
import java.util.concurrent.Executors;
import java.util.concurrent.Future;
import java.util.concurrent.TimeUnit;
import java.util.concurrent.atomic.AtomicInteger;
import java.util.stream.Stream;

/** No real server, credentials, or Android runtime required. */
public final class DayCacheTest {
    private static final String DAY = "2026-03-02", EMPTY = "2026-03-03", BAD = "2026-03-04",
            RACE = "2026-03-05", LATE = "2026-03-06", MISSING = "2026-03-07";
    private static final String CLASS = "class-a", ALICE = "alice", CELL = "cel_test";
    private final CountDownLatch prefetchStarted = new CountDownLatch(1), releasePrefetch = new CountDownLatch(1),
            refreshStarted = new CountDownLatch(1), releaseRefresh = new CountDownLatch(1),
            lateStarted = new CountDownLatch(1), releaseLate = new CountDownLatch(1);
    private final AtomicInteger requests = new AtomicInteger(), unexpected = new AtomicInteger();
    private final ExecutorService serverPool = Executors.newCachedThreadPool();
    private final ExecutorService callers = Executors.newCachedThreadPool();
    private boolean stopped;

    public static void main(String[] args) throws Exception {
        new DayCacheTest().run();
        System.out.println("PASS DayCacheTest (scope, restart, empty, projection, pending, races)");
    }

    private void run() throws Exception {
        Path root = Files.createTempDirectory("day-cache-test-");
        HttpServer server = HttpServer.create(new InetSocketAddress("127.0.0.1", 0), 0);
        server.setExecutor(serverPool);
        server.createContext("/api/day/", this::serve);
        server.createContext("/", exchange -> {
            unexpected.incrementAndGet();
            exchange.sendResponseHeaders(404, -1);
            exchange.close();
        });
        server.start();
        String base = "http://127.0.0.1:" + server.getAddress().getPort();
        try {
            Engine alice = engine(root, base, CLASS, ALICE, "original");
            Path cache = Files.createDirectories(root.resolve("cache"));
            Files.writeString(cache.resolve(DAY + ".json"), payload(DAY, "unowned"));
            require(alice.preview(DAY).fetchedAt == 0, "legacy snapshot must not be used");
            require(!alice.prefetchDay("../escape") && requests.get() == 0, "invalid date and preview never fetch");
            require(alice.prefetchDay(DAY) && requests.get() == 1, "prefetch saves on a miss");
            Path saved = savedFile(cache, DAY);
            require(Files.readString(saved).equals(payload(DAY, "original")), "persist original server JSON");
            Files.setLastModifiedTime(saved, FileTime.fromMillis(123_456_000));
            require(alice.prefetchDay(DAY) && requests.get() == 1, "prefetch never refreshes a hit");
            Board live = alice.boardFor(DAY, null);
            require(live.fromServer && alice.preview(DAY).fetchedAt == 123_456_000,
                    "byte-identical authoritative refresh avoids rewriting disk");
            Board projection = alice.preview(DAY);
            require(projection.canon().equals(live.canon()), "disk and live canonical projections agree");
            verifyProjection(projection);
            alice.session().token = "refresh";
            require(alice.boardFor(DAY, null).fromServer && Files.readString(saved).equals(payload(DAY, "refresh")),
                    "changed authoritative reply atomically replaces the previous snapshot");
            alice.session().token = "original";
            require(alice.prefetchDay(EMPTY) && alice.preview(EMPTY).lessons.isEmpty()
                    && alice.preview(EMPTY).fetchedAt > 0, "known-empty day saved");
            require(!alice.prefetchDay(BAD) && alice.preview(BAD).fetchedAt == 0,
                    "malformed success is unavailable, not known empty");
            Engine peer = engine(root, base, CLASS, "bob", "peer");
            require(peer.preview(DAY).fetchedAt == 0, "different participant misses");
            require(peer.prefetchDay(DAY) && "peer".equals(peer.preview(DAY).lessons.get(0).subject)
                    && !peer.preview(DAY).row(CELL).cell.entries.get(0).mine, "peer has its own projection");
            require(alice.preview(DAY).row(CELL).cell.entries.get(0).mine, "peer cannot replace viewer projection");
            Engine otherClass = engine(root, base, "class-b", ALICE, "original");
            require(otherClass.preview(DAY).fetchedAt == 0 && !otherClass.prefetchDay(DAY),
                    "class isolated, wrong-class response not saved");
            require(engine(root, base.replace("127.0.0.1", "127.0.0.2"), CLASS, ALICE, "original")
                    .preview(DAY).fetchedAt == 0, "separate origin is isolated");
            require(engine(root, base + "/other", CLASS, ALICE, "original").preview(DAY).fetchedAt == 0,
                    "different service path is isolated too");
            require(engine(root, base, CLASS, "", "original").preview(DAY).fetchedAt == 0,
                    "unknown participant may not use scoped or legacy files");
            alice.session().participantId = "bob";
            require("peer".equals(alice.preview(DAY).lessons.get(0).subject), "existing Engine follows viewer scope");
            alice.session().participantId = ALICE;
            alice.addLine(CELL, "queued locally");
            checkRaces(root, base);
            require(unexpected.get() == 0 && Statement.UNSENT.equals(alice.pending().get(0).state),
                    "day loads never drain queued writes");

            // Model a crash after a sibling temp file was created but before the atomic rename.
            Files.writeString(saved.resolveSibling(DAY + "-interrupted.tmp"), "{unfinished");
            server.stop(0);
            stopped = true;
            Engine restarted = engine(root, base, CLASS, ALICE, "rotated-token");
            require(restarted.prefetchDay(DAY) && restarted.prefetchDay(EMPTY), "offline hits after restart/token change");
            require(!restarted.prefetchDay(MISSING) && restarted.preview(MISSING).fetchedAt == 0,
                    "unreachable server and no cached day returns false");
            Board coldEmpty = restarted.preview(EMPTY);
            require(coldEmpty.lessons.isEmpty() && coldEmpty.fetchedAt > 0 && !coldEmpty.fromServer,
                    "offline empty is distinguishable from miss");
            Board cold = restarted.preview(DAY);
            verifyProjection(cold);
            require(cold.row(CELL).cell.entries.stream().anyMatch(e -> e.local && "queued locally".equals(e.text)),
                    "preview folds durable pending statements, separately from cache bytes");
            Engine.Status status = new Engine.Status();
            Board fallback = restarted.boardFor(DAY, status);
            require(status.offline && !fallback.fromServer && fallback.canon().equals(cold.canon()),
                    "authoritative load falls back to the same folded snapshot offline");
        } finally {
            if (!stopped) server.stop(0);
            serverPool.shutdownNow();
            callers.shutdownNow();
            try (Stream<Path> paths = Files.walk(root)) {
                for (Path path : paths.sorted(Comparator.reverseOrder()).toArray(Path[]::new)) Files.delete(path);
            }
        }
    }

    private void checkRaces(Path root, String base) throws Exception {
        Engine background = engine(root, base, CLASS, ALICE, "background");
        Engine foreground = engine(root, base, CLASS, ALICE, "foreground");
        Future<Boolean> prefetch = callers.submit(() -> background.prefetchDay(RACE));
        await(prefetchStarted);
        Future<Board> refresh = callers.submit(() -> foreground.boardFor(RACE, null));
        await(refreshStarted);
        int before = requests.get();
        require(!foreground.prefetchDay(RACE) && before == requests.get(), "skip in-flight authoritative date");
        releasePrefetch.countDown();
        require(!prefetch.get(3, TimeUnit.SECONDS) && background.preview(RACE).fetchedAt == 0,
                "superseded prefetch must not commit while authority is in flight");
        releaseRefresh.countDown();
        require(refresh.get(3, TimeUnit.SECONDS).fromServer && foreground.prefetchDay(RACE), "authority saves");
        Future<Boolean> late = callers.submit(() -> background.prefetchDay(LATE));
        await(lateStarted);
        require(foreground.boardFor(LATE, null).fromServer, "authority completes before prefetch");
        releaseLate.countDown();
        require(late.get(3, TimeUnit.SECONDS) && "foreground".equals(background.preview(LATE).lessons.get(0).subject),
                "late prefetch reports hit without overwriting authority");
    }

    private void serve(HttpExchange exchange) throws IOException {
        try {
            requests.incrementAndGet();
            if (!"GET".equals(exchange.getRequestMethod())) unexpected.incrementAndGet();
            String date = exchange.getRequestURI().getPath().substring("/api/day/".length());
            String token = exchange.getRequestHeaders().getFirst("Authorization").substring("Bearer ".length());
            if (RACE.equals(date) && "background".equals(token)) {
                prefetchStarted.countDown();
                await(releasePrefetch);
            } else if (RACE.equals(date) && "foreground".equals(token)) {
                refreshStarted.countDown();
                await(releaseRefresh);
            } else if (LATE.equals(date) && "background".equals(token)) {
                lateStarted.countDown();
                await(releaseLate);
            }
            byte[] body = payload(date, token).getBytes(StandardCharsets.UTF_8);
            exchange.sendResponseHeaders(200, body.length);
            exchange.getResponseBody().write(body);
        } finally {
            exchange.close();
        }
    }

    private static String payload(String date, String token) {
        Object entries = Json.list(Json.map("text", "server text", "authors",
                Json.list(Json.map("name", "Alice", "mine", !"peer".equals(token))), "addSeqs", Json.list(1)));
        Object occurrence = Json.map("status", "canceled", "canceled", Json.map("author", "Steward", "reason", "weather"),
                "movedFrom", "from", "movedTo", "to", "withdrawn", Json.map("seq", 2),
                "fork", Json.map("seq", 3), "slotConflict", true);
        Object official = Json.map("kind", "ambiguous", "history", Json.list(1, 2), "orderDivergence", "forked");
        Object lessons = Json.list(Json.map("cellId", CELL, "subject", token, "occurrence", occurrence, "newSince", true,
                "cell", Json.map("entries", entries, "official", official, "conflicts", Json.list(1),
                        "assurance", Json.map("state", "conflicted"))));
        return Json.write(Json.map("date", date, "today", DAY, "class", Json.map("id", CLASS),
                "lessons", BAD.equals(date) ? null : EMPTY.equals(date) ? Json.list() : lessons));
    }

    private static void verifyProjection(Board board) {
        require(!board.fromServer && board.fetchedAt > 0, "valid cached provenance");
        Board.Row r = board.row(CELL);
        require(r != null && "canceled".equals(r.status) && "Steward".equals(r.canceledBy)
                && "weather".equals(r.canceledReason) && "from".equals(r.movedFrom) && "to".equals(r.movedTo)
                && r.withdrawn && r.fork && r.slotConflict && r.newSince, "full occurrence survives disk");
        require("ambiguous".equals(r.cell.officialKind) && r.cell.officialHistory == 2
                && "forked".equals(r.cell.orderDivergence) && r.cell.conflictCount == 1
                && "conflicted".equals(r.cell.assurance), "full cell projection survives disk");
    }

    private static Engine engine(Path root, String base, String classId, String participantId, String token) {
        Engine.Session s = new Engine.Session();
        s.baseUrl = base;
        s.classId = classId;
        s.participantId = participantId;
        s.token = token;
        return new Engine(root.toFile(), s);
    }

    private static Path savedFile(Path cache, String date) throws IOException {
        try (Stream<Path> paths = Files.walk(cache)) {
            return paths.filter(p -> !cache.equals(p.getParent()) && p.getFileName().toString().equals(date + ".json"))
                    .findFirst().orElseThrow();
        }
    }

    private static void require(boolean expected, String message) {
        if (!expected) throw new AssertionError(message);
    }

    private static void await(CountDownLatch latch) {
        try {
            require(latch.await(5, TimeUnit.SECONDS), "loopback synchronization timed out");
        } catch (InterruptedException e) {
            Thread.currentThread().interrupt();
            throw new AssertionError(e);
        }
    }
}
