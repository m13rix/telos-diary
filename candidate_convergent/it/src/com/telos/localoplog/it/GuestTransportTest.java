package com.telos.localoplog.it;

import com.sun.net.httpserver.HttpExchange;
import com.sun.net.httpserver.HttpServer;
import com.telos.localoplog.core.Json;
import com.telos.localoplog.core.Net;
import com.telos.localoplog.core.UrlPolicy;
import java.io.IOException;
import java.net.InetSocketAddress;
import java.nio.charset.StandardCharsets;
import java.util.List;
import java.util.Map;
import java.util.concurrent.atomic.AtomicInteger;
import java.util.concurrent.atomic.AtomicReference;

/** No accounts or external services: all requests go to this disposable loopback fixture. */
public final class GuestTransportTest {
    private static final String TOKEN = "0123456789abcdefghijklmnopqrst_-";
    private static final String COOKIE = "td_session=" + TOKEN
            + "; Path=/; HttpOnly; SameSite=Strict; Max-Age=2592000; Secure";
    private static final String DATE = "2028-02-29";
    private static final String CLASS = "fixture-class";
    private static final String DAY = Json.write(Json.map("redirect", "/day/" + DATE));
    private static final List<Map<String, Object>> GROUPS = List.of(Json.map("subject", "Английский", "group", "Б"));

    private static final class Reply {
        final int status;
        final String body;
        final String[] cookies;

        Reply(int status, String body, String... cookies) {
            this.status = status;
            this.body = body;
            this.cookies = cookies;
        }

        void send(HttpExchange ex, String redirect) throws IOException {
            try {
                ex.getResponseHeaders().set("Content-Type", "application/json; charset=utf-8");
                for (String cookie : cookies) ex.getResponseHeaders().add("Set-Cookie", cookie);
                if (redirect != null) ex.getResponseHeaders().set("Location", redirect);
                byte[] bytes = body.getBytes(StandardCharsets.UTF_8);
                ex.sendResponseHeaders(status, bytes.length == 0 ? -1 : bytes.length);
                ex.getResponseBody().write(bytes);
            } finally {
                ex.close();
            }
        }
    }

    private static String identity(String classId, String via) {
        return Json.write(Json.map("participant", Json.map("id", "p_fixture", "name", "Ученик"),
                "class", Json.map("id", classId, "name", "7 Б"), "via", via));
    }

    @FunctionalInterface
    private interface Request { void run() throws IOException; }

    private static void check(boolean value, String message) {
        if (!value) throw new AssertionError(message);
    }

    private static IOException refused(Request request) {
        try {
            request.run();
            throw new AssertionError("expected failure");
        } catch (IOException e) {
            check(!e.toString().contains(TOKEN), "credential in exception");
            return e;
        }
    }

    private static void apiError(Request request, int status, String code) {
        IOException e = refused(request);
        check(e instanceof Net.ApiError, "expected Net.ApiError");
        Net.ApiError error = (Net.ApiError) e;
        check(error.status == status && code.equals(error.error), "wrong API error");
    }

    public static void main(String[] args) throws Exception {
        HttpServer server = HttpServer.create(new InetSocketAddress("127.0.0.1", 0), 0);
        HttpServer other = HttpServer.create(new InetSocketAddress("127.0.0.1", 0), 0);
        String base = UrlPolicy.normalize("http://127.0.0.1:" + server.getAddress().getPort(), true);
        String otherBase = "http://127.0.0.1:" + other.getAddress().getPort();
        AtomicReference<Reply> guest = new AtomicReference<>(new Reply(200, DAY, "unrelated=1", COOKIE));
        AtomicReference<Reply> whoami = new AtomicReference<>(new Reply(503, ""));
        AtomicInteger posts = new AtomicInteger(), gets = new AtomicInteger(), unexpected = new AtomicInteger();
        AtomicReference<String> requestBody = new AtomicReference<>(), contentType = new AtomicReference<>();
        AtomicReference<String> postAuthorization = new AtomicReference<>(), getAuthorization = new AtomicReference<>();
        server.createContext("/api/guest", ex -> {
            posts.incrementAndGet();
            if (!"POST".equals(ex.getRequestMethod()) || !"/api/guest".equals(ex.getRequestURI().toString()))
                unexpected.incrementAndGet();
            requestBody.set(new String(ex.getRequestBody().readAllBytes(), StandardCharsets.UTF_8));
            contentType.set(ex.getRequestHeaders().getFirst("Content-Type"));
            postAuthorization.set(ex.getRequestHeaders().getFirst("Authorization"));
            Reply reply = guest.get();
            reply.send(ex, reply.status == 307 ? otherBase + "/target" : null);
        });
        server.createContext("/api/whoami", ex -> {
            gets.incrementAndGet();
            if (!"GET".equals(ex.getRequestMethod()) || !"/api/whoami".equals(ex.getRequestURI().toString()))
                unexpected.incrementAndGet();
            getAuthorization.set(ex.getRequestHeaders().getFirst("Authorization"));
            Reply reply = whoami.get();
            reply.send(ex, reply.status == 302 ? otherBase + "/target" : null);
        });
        server.createContext("/", ex -> {
            unexpected.incrementAndGet();
            new Reply(404, "").send(ex, null);
        });
        other.createContext("/", ex -> {
            unexpected.incrementAndGet();
            new Reply(200, identity(CLASS, "bearer")).send(ex, null);
        });
        server.start();
        other.start();
        try {
            Net net = new Net(base, "existing-unrelated-token");
            Net.GuestReceipt receipt = net.createGuest(CLASS, "Тест", GROUPS);
            check(DATE.equals(receipt.date) && TOKEN.equals(receipt.token), "wrong receipt");
            check(Json.map("classId", CLASS, "name", "Тест", "groups", GROUPS)
                    .equals(Json.parse(requestBody.get())), "wrong creation JSON");
            check(contentType.get().startsWith("application/json") && postAuthorization.get() == null,
                    "creation should be an unauthenticated JSON POST");
            check(posts.get() == 1 && gets.get() == 0, "creation should not navigate or verify");

            apiError(() -> net.verifyGuest(receipt, CLASS), 503, "guest-request-failed");
            whoami.set(new Reply(200, identity(CLASS, "bearer")));
            Net.GuestSession session = new Net(base, "").verifyGuest(receipt, CLASS);
            check(TOKEN.equals(session.token) && DATE.equals(session.date) && CLASS.equals(session.classId)
                    && "p_fixture".equals(session.participantId) && "Ученик".equals(session.name)
                    && "7 Б".equals(session.className), "wrong verified identity");
            check(("Bearer " + TOKEN).equals(getAuthorization.get()), "whoami did not use receipt bearer");
            check(posts.get() == 1 && gets.get() == 2, "retry must be GET only");

            refused(() -> new Net(otherBase, "").verifyGuest(receipt, CLASS));
            whoami.set(new Reply(200, identity("wrong-class", "bearer")));
            refused(() -> net.verifyGuest(receipt, CLASS));
            whoami.set(new Reply(200, identity(CLASS, "cookie")));
            refused(() -> net.verifyGuest(receipt, CLASS));
            whoami.set(new Reply(200, "{}"));
            refused(() -> net.verifyGuest(receipt, CLASS));
            whoami.set(new Reply(401, Json.write(Json.map("error", "unauthenticated"))));
            apiError(() -> net.verifyGuest(receipt, CLASS), 401, "unauthenticated");
            whoami.set(new Reply(400, Json.write(Json.map("error", TOKEN))));
            apiError(() -> net.verifyGuest(receipt, CLASS), 400, "guest-request-failed");
            whoami.set(new Reply(302, ""));
            apiError(() -> net.verifyGuest(receipt, CLASS), 302, "redirect-refused");
            check(posts.get() == 1, "verification failures must never issue POST");

            Request create = () -> net.createGuest(CLASS, "Тест", GROUPS);
            guest.set(new Reply(307, "", COOKIE));
            apiError(create, 307, "redirect-refused");
            guest.set(new Reply(429, Json.write(Json.map("error", "rate-limited"))));
            apiError(create, 429, "rate-limited");
            for (String[] badCookies : new String[][]{
                    {}, {"not_td_session=" + TOKEN}, {"other=1; td_session=" + TOKEN},
                    {"td_session="}, {"td_session=" + TOKEN + "a"}, {"td_session=\"" + TOKEN + "\""},
                    {"td_session=" + TOKEN.replace('_', '%')}, {COOKIE, COOKIE},
                    {COOKIE, "other=1, td_session=" + TOKEN}, {COOKIE + "; a=" + "a".repeat(512)}
            }) {
                guest.set(new Reply(200, DAY, badCookies));
                refused(create);
            }
            for (String path : List.of(otherBase + "/day/" + DATE, "//127.0.0.1/day/" + DATE,
                    base + "/day/" + DATE, "/day/2027-02-29", "/day/" + DATE + "?ignore=1",
                    "/day/" + DATE + "#x", "/day/%32" + DATE.substring(1))) {
                guest.set(new Reply(200, Json.write(Json.map("redirect", path)), COOKIE));
                refused(create);
            }
            guest.set(new Reply(200, DAY + " ".repeat(17_000), COOKIE));
            refused(create);
            check(unexpected.get() == 0, "no redirect, day navigation, cross-base request or wrong method allowed");
            System.out.println("PASS GuestTransportTest");
        } finally {
            other.stop(0);
            server.stop(0);
        }
    }
}
