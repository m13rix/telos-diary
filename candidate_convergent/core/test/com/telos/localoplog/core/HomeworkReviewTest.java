package com.telos.localoplog.core;

import com.sun.net.httpserver.HttpExchange;
import com.sun.net.httpserver.HttpServer;

import java.io.IOException;
import java.net.InetSocketAddress;
import java.nio.charset.StandardCharsets;
import java.nio.file.Files;
import java.nio.file.Path;
import java.util.Collections;
import java.util.Comparator;
import java.util.Map;
import java.util.concurrent.atomic.AtomicInteger;
import java.util.stream.Stream;

/** Synthetic loopback fixture; no real diary, credentials, or Android runtime. */
public final class HomeworkReviewTest {
    private static final String DATE = "2026-03-02", CELL = "cel_test", TOKEN = "synthetic-token";
    private static final String CELL_PATH = "/api/cells/" + CELL;
    private static final String INBOX = "/api/homework/inbox";
    private static final Map<String, Object> REVIEW = Json.map("state", "conflict", "text", "curated homework",
            "deadline", 100L, "provisional", true);

    public static void main(String[] args) throws Exception {
        AtomicInteger posts = new AtomicInteger(), calls = new AtomicInteger();
        HttpServer server = HttpServer.create(new InetSocketAddress("127.0.0.1", 0), 0);
        server.createContext("/", exchange -> serve(exchange, posts, calls));
        Path tmp = Files.createTempDirectory("hw-review-test-");
        server.start();
        String base = "http://127.0.0.1:" + server.getAddress().getPort();
        try {
            Net net = new Net(base, TOKEN);
            Map<String, Object> notice = net.homeworkInbox().get(0);
            check("Check homework".equals(Json.obj(notice.get("title")).get("en")), "nested inbox title");
            check("Проверьте задание".equals(Json.obj(notice.get("body")).get("ru")), "nested bilingual inbox body");
            check(net.respondHomeworkInbox("review_1", "agree", null).status == 204, "agree route and body");
            check(net.respondHomeworkInbox("review_1", "disagree", "  wrong page  ").status == 204,
                    "disagree route and body");
            check(net.homeworkReport(CELL, "conflicting", "две версии").status == 201, "report is UTF-8 JSON");
            check(net.homeworkReport(CELL, "wrong", null).status == 503 && posts.get() == 4,
                    "HTTP failure surfaces and is not retried automatically");
            int before = calls.get();
            apiError(400, () -> net.respondHomeworkInbox("../unsafe", "agree", null));
            apiError(400, () -> net.respondHomeworkInbox("review_1", "other", null));
            apiError(400, () -> net.respondHomeworkInbox("review_1", "disagree", "   "));
            apiError(400, () -> net.homeworkReport(CELL, "unknown", null));
            apiError(400, () -> net.homeworkReview("cel_1?limit=1"));
            check(calls.get() == before, "invalid inputs never touch the network");
            Map<String, Object> detail = net.homeworkReview(CELL);
            check(detail.entrySet().containsAll(REVIEW.entrySet()) && Json.objs(detail, "events").size() == 2,
                    "unwrapped detail includes summary and ordered timeline");
            check("reported".equals(Json.objs(detail, "events").get(1).get("kind")), "timeline order kept");
            apiError(404, () -> new Net(base + "/old", TOKEN).homeworkInbox());
            apiError(404, () -> new Net(base + "/old", TOKEN).homeworkReview(CELL));
            apiError(302, () -> new Net(base + "/redirect", TOKEN).homeworkInbox());
            ioError(() -> new Net(base + "/malformed", TOKEN).homeworkInbox());
            ioError(() -> new Net(base + "/malformed", TOKEN).homeworkReview(CELL));
            check(new Net(base + "/empty", TOKEN).homeworkInbox().isEmpty(), "known-empty inbox");

            DayCache alice = new DayCache(tmp.toFile(), DATE, base, "class_a", "alice", TOKEN);
            int beforePrefetch = calls.get();
            check(alice.prefetch() && calls.get() == beforePrefetch + 1, "prefetch uses only the day endpoint");
            Board cached = new DayCache(tmp.toFile(), DATE, base, "class_a", "alice", TOKEN).read();
            check(cached != null && !cached.fromServer && cached.row(CELL).cell.review.equals(REVIEW)
                    && calls.get() == beforePrefetch + 1, "offline summary round trips, without a detail request");
            check(alice.refresh().row(CELL).cell.review.equals(REVIEW), "live day review summary");
            check(new DayCache(tmp.toFile(), DATE, base, "class_a", "bob", TOKEN).read() == null,
                    "review summary stays in viewer scope");
            check(Net.parseCell(Json.map("review", Json.map("state", "unrecognized", "text", "bad"))).review.isEmpty()
                    && Net.parseCell(Json.map("headline", Json.map("text", "legacy"))).review.isEmpty(),
                    "invalid or missing summary cannot imply certification");
            Board.Cell cell = cached.row(CELL).cell;
            check("raw headline".equals(cell.headlineText) && "raw evidence".equals(cell.entries.get(0).text),
                    "review text stays separate from editable evidence");
            check(Net.parseCell(Engine.cellToMap(cell)).review.equals(REVIEW), "cell projection round trip");

            Statement edit = new Statement();
            edit.id = "local-edit";
            edit.cellId = CELL;
            edit.kind = Statement.ADD;
            edit.text = "queued edition";
            edit.state = Statement.FAILED;
            Fold.apply(cached, Collections.singletonList(edit), true);
            check(cached.row(CELL).cell.review.equals(REVIEW), "refused edit does not invalidate server review");
            cached = alice.read();
            edit.state = Statement.UNSENT;
            Fold.apply(cached, Collections.singletonList(edit), true);
            check(cached.row(CELL).cell.review.isEmpty()
                    && "queued edition".equals(cached.row(CELL).cell.entries.get(1).text)
                    && alice.read().row(CELL).cell.review.equals(REVIEW), "local fold suppresses stale review, never writes it");
            edit.state = Statement.SENT;
            cached = alice.read();
            edit.decidedAt = cached.fetchedAt + 1;
            Fold.apply(cached, Collections.singletonList(edit), true);
            check(cached.row(CELL).cell.review.isEmpty(), "newly sent edit cannot be certified by an older offline day");
            System.out.println("PASS HomeworkReviewTest (transport, fallback, scoped cache, pending edit)");
        } finally {
            server.stop(0);
            try (Stream<Path> files = Files.walk(tmp)) {
                for (Path path : (Iterable<Path>) files.sorted(Comparator.reverseOrder())::iterator) Files.delete(path);
            }
        }
    }

    private static void serve(HttpExchange exchange, AtomicInteger posts, AtomicInteger calls) throws IOException {
        calls.incrementAndGet();
        try {
            if (!("Bearer " + TOKEN).equals(exchange.getRequestHeaders().getFirst("Authorization"))) {
                send(exchange, 401, null);
                return;
            }
            String path = exchange.getRequestURI().getPath();
            if ("POST".equals(exchange.getRequestMethod())) {
                posts.incrementAndGet();
                String type = exchange.getRequestHeaders().getFirst("Content-Type");
                if (type == null || !type.startsWith("application/json")) { send(exchange, 415, null); return; }
                Map<String, Object> body = Json.obj(Json.parse(new String(exchange.getRequestBody().readAllBytes(), StandardCharsets.UTF_8)));
                if ((INBOX + "/review_1").equals(path) && (body.equals(Json.map("action", "agree"))
                        || body.equals(Json.map("action", "disagree", "argument", "wrong page")))) {
                    send(exchange, 204, null);
                } else if ((CELL_PATH + "/homework-report").equals(path)
                        && body.equals(Json.map("reason", "conflicting", "note", "две версии"))) {
                    send(exchange, 201, Json.map("ok", true));
                } else if ((CELL_PATH + "/homework-report").equals(path)
                        && body.equals(Json.map("reason", "wrong", "note", ""))) {
                    send(exchange, 503, Json.map("error", "try-again"));
                } else send(exchange, 400, null);
                return;
            }
            if (!"GET".equals(exchange.getRequestMethod())) { send(exchange, 405, null); return; }
            if (path.equals(INBOX)) {
                send(exchange, 200, Json.map("items", Json.list(Json.map("id", "review_1", "cellId", CELL,
                        "subject", "Math", "date", DATE, "status", "open", "deadline", 100L,
                        "title", Json.map("en", "Check homework"), "body", Json.map("ru", "Проверьте задание")))));
            } else if (path.equals(CELL_PATH + "/homework-review")) {
                Map<String, Object> detail = new java.util.LinkedHashMap<>(REVIEW);
                detail.put("events", Json.list(Json.map("kind", "added", "at", 50L, "source", "class", "text", "old"),
                        Json.map("kind", "reported", "at", 55L)));
                send(exchange, 200, Json.map("review", detail));
            } else if (path.equals("/api/day/" + DATE)) {
                send(exchange, 200, Json.map("date", DATE, "class", Json.map("id", "class_a"), "lessons", Json.list(
                        Json.map("cellId", CELL, "cell", Json.map("review", REVIEW, "headline", Json.map("text", "raw headline"),
                                "entries", Json.list(Json.map("text", "raw evidence")))))));
            } else if (path.startsWith("/malformed/")) send(exchange, 200, Json.map("review", REVIEW));
            else if (path.equals("/empty" + INBOX)) send(exchange, 200, Json.map("items", Json.list()));
            else if (path.equals("/redirect" + INBOX)) {
                exchange.getResponseHeaders().set("Location", INBOX);
                send(exchange, 302, null);
            } else send(exchange, 404, Json.map("error", "not-found"));
        } finally { exchange.close(); }
    }

    private static void send(HttpExchange exchange, int status, Map<String, Object> reply) throws IOException {
        byte[] bytes = reply == null ? null : Json.write(reply).getBytes(StandardCharsets.UTF_8);
        exchange.sendResponseHeaders(status, bytes == null ? -1 : bytes.length);
        if (bytes != null) exchange.getResponseBody().write(bytes);
    }

    private interface Call { Object run() throws IOException; }

    private static void apiError(int status, Call call) throws IOException {
        try { call.run(); }
        catch (Net.ApiError error) { check(error.status == status, "unexpected status " + error.status); return; }
        throw new AssertionError("expected HTTP error " + status);
    }

    private static void ioError(Call call) throws IOException {
        try { call.run(); }
        catch (Net.ApiError error) { throw new AssertionError("expected malformed success, not HTTP error", error); }
        catch (IOException expected) { return; }
        throw new AssertionError("expected invalid reply");
    }

    private static void check(boolean condition, String reason) {
        if (!condition) throw new AssertionError(reason);
    }
}
