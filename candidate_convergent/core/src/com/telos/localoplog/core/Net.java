package com.telos.localoplog.core;

import java.io.ByteArrayOutputStream;
import java.io.File;
import java.io.FileOutputStream;
import java.io.IOException;
import java.io.InputStream;
import java.io.OutputStream;
import java.net.HttpURLConnection;
import java.net.URL;
import java.net.URLEncoder;
import java.nio.charset.StandardCharsets;
import java.util.ArrayList;
import java.util.Arrays;
import java.util.Collections;
import java.util.LinkedHashMap;
import java.util.List;
import java.util.Map;
import java.util.TreeSet;
import java.util.regex.Pattern;

/**
 * The class diary's JSON API, on HttpURLConnection only.
 *
 * <p>Same code on a phone and on a JVM, so every wire path can be executed against the real server
 * without an emulator. Redirects are refused (a 3xx could move the bearer token to another origin),
 * the TLS stack is the platform's, and the token never reaches a URL, a log line or a file name.
 */
public final class Net {
    private static final int CONNECT_MS = 8000;
    private static final int READ_MS = 15000;
    public static final long MAX_ATTACHMENT_BYTES = 10L * 1024 * 1024;
    public static final int MAX_ATTACHMENTS = 10;
    private static final Pattern CELL_ID = Pattern.compile("^cel_[A-Za-z0-9_]+$");
    private static final Pattern ATTACHMENT_ID = Pattern.compile("^att_[0-9a-f]{16}$");
    private static final Pattern UPLOAD_ID = Pattern.compile("^[A-Za-z0-9_-]{8,64}$");

    private static final String HOMEWORK_INBOX = "/api/homework/inbox";
    private static final Pattern INBOX_ID = Pattern.compile("[A-Za-z0-9_-]+");
    private static final List<String> HOMEWORK_REPORT_REASONS = Arrays.asList(
            "wrong", "conflicting", "unsafe", "personal", "spam", "other");
    private static final int MAX_HOMEWORK_REPLY_BYTES = 1024 * 1024;

    private static final String SESSION_COOKIE = "td_session";
    // candidate3 issues 24 random bytes as unpadded base64url.
    private static final Pattern SESSION_TOKEN = Pattern.compile("[A-Za-z0-9_-]{32}");
    private static final Pattern FOLDED_SESSION = Pattern.compile(",\\s*td_session\\s*=");
    private static final int MAX_SESSION_COOKIE_CHARS = 512;
    private static final int MAX_GUEST_REPLY_BYTES = 16 * 1024;

    public static boolean isAttachmentId(String id) {
        return id != null && ATTACHMENT_ID.matcher(id).matches();
    }

    public static boolean isUploadId(String id) {
        return id != null && UPLOAD_ID.matcher(id).matches();
    }

    public final String baseUrl;
    private final String token;
    private final int readMs;

    public Net(String baseUrl, String token) {
        this(baseUrl, token, READ_MS);
    }

    /** Long-running reconnection/confirmation calls need more than the ordinary read timeout. */
    public Net(String baseUrl, String token, int readMs) {
        this.baseUrl = baseUrl;
        this.token = token;
        this.readMs = readMs;
    }

    public static final class Resp {
        public final int status;
        public final String body;
        public final Map<String, Object> json;

        Resp(int status, String body) {
            this.status = status;
            this.body = body;
            Map<String, Object> m;
            try {
                m = Json.obj(Json.parse(body));
            } catch (RuntimeException e) {
                m = new LinkedHashMap<>();
            }
            this.json = m;
        }

        public String error() {
            return Json.str(json, "error", "");
        }

        public boolean ok() { return status >= 200 && status < 300; }
    }

    public static final class Joined {
        public String token = "";
        public String participantId = "";
        public String participantName = "";
        public String classId = "";
    }

    /** Pending verification; keep this credential in memory only. */
    public static final class GuestReceipt {
        public final String token, date;
        private final String baseUrl;

        private GuestReceipt(String token, String date, String baseUrl) {
            this.token = token;
            this.date = date;
            this.baseUrl = baseUrl;
        }
    }

    public static final class GuestSession {
        public final String token, participantId, name, classId, className, date;

        private GuestSession(GuestReceipt receipt, String participantId, String name,
                             String classId, String className) {
            this.token = receipt.token;
            this.participantId = participantId;
            this.name = name;
            this.classId = classId;
            this.className = className;
            this.date = receipt.date;
        }
    }

    public static final int PROFILE_PHOTO_SIZE = 192;
    private static final String PROFILE_PHOTO = "/api/profile/photo";

    public Resp profile() throws IOException { return get("/api/profile"); }
    public Resp saveDisplayName(String name) throws IOException { return post("/api/profile", Json.map("displayName", name)); }
    public Resp deleteProfilePhoto() throws IOException { return request("DELETE", PROFILE_PHOTO, null); }

    public Resp uploadProfilePhoto(byte[] rgb) throws IOException {
        if (rgb == null || rgb.length != PROFILE_PHOTO_SIZE * PROFILE_PHOTO_SIZE * 3) throw new IOException("invalid profile photo size");
        HttpURLConnection c = profilePhotoConnection("PUT");
        try {
            c.setDoOutput(true); c.setFixedLengthStreamingMode(rgb.length);
            c.setRequestProperty("Content-Type", "application/octet-stream");
            c.setRequestProperty("Accept", "application/json");
            try (OutputStream out = c.getOutputStream()) { out.write(rgb); }
            int status = c.getResponseCode();
            if (status >= 300 && status < 400) throw new ApiError(status, "redirect-refused");
            return new Resp(status, readAll(status >= 400 ? c.getErrorStream() : c.getInputStream()));
        } finally { c.disconnect(); }
    }

    public byte[] downloadProfilePhoto() throws IOException {
        HttpURLConnection c = profilePhotoConnection("GET");
        try {
            c.setRequestProperty("Accept", "image/png");
            int status = c.getResponseCode();
            if (status != 200) throw new ApiError(status, "profile-photo-unavailable");
            if (!"image/png".equalsIgnoreCase(c.getContentType())) throw new IOException("unexpected profile photo type");
            int limit = 128 * 1024;
            if (c.getContentLengthLong() > limit) throw new IOException("profile photo too large");
            try (InputStream in = c.getInputStream(); java.io.ByteArrayOutputStream out = new java.io.ByteArrayOutputStream()) {
                byte[] buffer = new byte[8192];
                int count;
                while ((count = in.read(buffer)) != -1) {
                    if (out.size() + count > limit) throw new IOException("profile photo too large");
                    out.write(buffer, 0, count);
                }
                return out.toByteArray();
            }
        } finally { c.disconnect(); }
    }

    private HttpURLConnection profilePhotoConnection(String method) throws IOException {
        HttpURLConnection c = (HttpURLConnection) new URL(baseUrl + PROFILE_PHOTO).openConnection();
        c.setRequestMethod(method); c.setInstanceFollowRedirects(false); c.setUseCaches(false);
        c.setConnectTimeout(CONNECT_MS); c.setReadTimeout(READ_MS);
        if (token != null && !token.isEmpty()) c.setRequestProperty("Authorization", "Bearer " + token);
        return c;
    }

    public Resp get(String path) throws IOException {
        return request("GET", path, null);
    }

    public Resp post(String path, Map<String, Object> body) throws IOException {
        return request("POST", path, Json.write(body));
    }

    /**
     * Upload one file's raw bytes, then use the returned immutable id in an add op. The upload id is
     * the retry key: the same bytes under the same key replay 200 instead of creating a second file.
     */
    public Board.Attachment uploadAttachment(String cellId, String name, String contentType,
                                             byte[] bytes, String uploadId) throws IOException {
        if (cellId == null || !CELL_ID.matcher(cellId).matches()) throw new ApiError(400, "bad-cell");
        if (!isUploadId(uploadId)) throw new ApiError(400, "bad-upload-id");
        if (bytes == null || bytes.length == 0) throw new ApiError(400, "empty-file");
        if (bytes.length > MAX_ATTACHMENT_BYTES) throw new ApiError(413, "too-large");
        String safeName = name == null || name.isEmpty() ? "file" : name;
        String path = "/api/cells/" + cellId + "/attachments?name="
                + URLEncoder.encode(safeName, "UTF-8");
        HttpURLConnection c = (HttpURLConnection) new URL(baseUrl + path).openConnection();
        try {
            c.setRequestMethod("POST");
            c.setConnectTimeout(CONNECT_MS);
            c.setReadTimeout(READ_MS);
            c.setInstanceFollowRedirects(false);
            c.setUseCaches(false);
            c.setDoOutput(true);
            c.setFixedLengthStreamingMode(bytes.length);
            c.setRequestProperty("Accept", "application/json");
            c.setRequestProperty("User-Agent", "TelosLocalOpLog/1.0");
            c.setRequestProperty("Content-Type", contentType == null || contentType.isEmpty()
                    ? "application/octet-stream" : contentType);
            c.setRequestProperty("x-upload-id", uploadId);
            if (token != null && !token.isEmpty()) c.setRequestProperty("Authorization", "Bearer " + token);
            try (OutputStream os = c.getOutputStream()) { os.write(bytes); }
            int status = c.getResponseCode();
            if (status >= 300 && status < 400) throw new ApiError(status, "redirect-refused");
            InputStream in = status >= 400 ? c.getErrorStream() : c.getInputStream();
            String body = readAll(in);
            Resp r = new Resp(status, body);
            if (!r.ok()) throw new ApiError(status, r.error());
            Board.Attachment a = Board.Attachment.fromMap(Json.obj(r.json.get("attachment")));
            if (a == null) throw new ApiError(status, "server returned no attachment");
            return a;
        } finally {
            c.disconnect();
        }
    }

    /** Download metadata, for opening through a private content provider. Never puts the token in a URL. */
    public static final class Download {
        public String contentType = "application/octet-stream";
        public String disposition = "";
        public long bytes;
    }

    /**
     * Download one attachment with the bearer token to a cache file. The body is bounded while it is
     * copied, so a broken or hostile response cannot fill the phone even if Content-Length lies.
     */
    public Download downloadAttachment(String attachmentId, File target, long maxBytes) throws IOException {
        if (!isAttachmentId(attachmentId)) throw new ApiError(400, "bad-attachment-id");
        if (target == null) throw new IOException("no target");
        File parent = target.getParentFile();
        if (parent != null && !parent.exists() && !parent.mkdirs()) throw new IOException("cannot create cache");
        HttpURLConnection c = (HttpURLConnection) new URL(baseUrl + "/api/attachments/" + attachmentId).openConnection();
        File tmp = new File(target.getPath() + ".part");
        try {
            c.setRequestMethod("GET");
            c.setConnectTimeout(CONNECT_MS);
            c.setReadTimeout(READ_MS);
            c.setInstanceFollowRedirects(false);
            c.setUseCaches(false);
            c.setRequestProperty("Accept", "*/*");
            c.setRequestProperty("User-Agent", "TelosLocalOpLog/1.0");
            if (token != null && !token.isEmpty()) c.setRequestProperty("Authorization", "Bearer " + token);
            int status = c.getResponseCode();
            if (status >= 300 && status < 400) throw new ApiError(status, "redirect-refused");
            if (status >= 400) {
                String body = readAll(c.getErrorStream());
                Resp r = new Resp(status, body);
                throw new ApiError(status, r.error());
            }
            long declared = c.getContentLengthLong();
            if (declared > maxBytes) throw new ApiError(413, "too-large");
            Download d = new Download();
            d.contentType = c.getContentType() == null ? "application/octet-stream" : c.getContentType();
            d.disposition = c.getHeaderField("Content-Disposition") == null ? "" : c.getHeaderField("Content-Disposition");
            long total = 0;
            try (InputStream in = c.getInputStream(); FileOutputStream out = new FileOutputStream(tmp)) {
                byte[] buf = new byte[8192];
                int n;
                while ((n = in.read(buf)) != -1) {
                    total += n;
                    if (total > maxBytes) throw new ApiError(413, "too-large");
                    out.write(buf, 0, n);
                }
                out.flush();
                out.getFD().sync();
            }
            if (!tmp.renameTo(target)) {
                // A failed rename leaves the old cache file alone and reports the failure.
                tmp.delete();
                throw new IOException("cannot store attachment");
            }
            d.bytes = total;
            return d;
        } finally {
            tmp.delete();
            c.disconnect();
        }
    }

    public Joined join(String code, String name) throws IOException {
        Map<String, Object> body = new LinkedHashMap<>();
        body.put("code", code);
        body.put("name", name);
        Resp r = post("/api/join", body);
        if (!r.ok()) throw new ApiError(r.status, r.error());
        Joined j = new Joined();
        j.token = Json.str(r.json, "token", "");
        Map<String, Object> p = Json.obj(r.json.get("participant"));
        j.participantId = Json.str(p, "id", "");
        j.participantName = Json.str(p, "name", "");
        j.classId = Json.str(Json.obj(r.json.get("class")), "id", "");
        if (j.token.isEmpty()) throw new IOException("server returned no session");
        return j;
    }

    /** Create once on the caller's validated root base. Do not retry this non-idempotent POST automatically. */
    public GuestReceipt createGuest(String classId, String name, List<Map<String, Object>> groups)
            throws IOException {
        HttpURLConnection c = jsonConnection("POST", "/api/guest", null);
        try {
            writeJson(c, Json.write(Json.map("classId", classId, "name", name,
                    "groups", groups == null ? Collections.emptyList() : groups)));
            Resp r = guestResponse(c);
            String path = Json.str(r.json, "redirect", "");
            // Treat the server's target as data, never as a navigation or request URL.
            String date = path.startsWith("/day/") ? path.substring(5) : "";
            if (!validGuestDate(date)) throw new IOException("invalid guest day path");
            return new GuestReceipt(guestToken(c), date, baseUrl);
        } finally {
            c.disconnect();
        }
    }

    /** Verify (or retry verification of) a receipt with one GET, never another guest POST. */
    public GuestSession verifyGuest(GuestReceipt receipt, String expectedClassId) throws IOException {
        if (receipt == null || !receipt.baseUrl.equals(baseUrl)) throw new IOException("invalid guest receipt base");
        if (expectedClassId == null || expectedClassId.isEmpty()) throw new IOException("missing guest class");
        HttpURLConnection c = jsonConnection("GET", "/api/whoami", receipt.token);
        try {
            Resp r = guestResponse(c);
            Map<String, Object> participant = Json.obj(r.json.get("participant"));
            Map<String, Object> cls = Json.obj(r.json.get("class"));
            String participantId = Json.str(participant, "id", "");
            String name = Json.str(participant, "name", "");
            String classId = Json.str(cls, "id", "");
            String className = Json.str(cls, "name", "");
            // whoami can fall back to a cookie if the bearer is rejected. That is not verification.
            if (!"bearer".equals(Json.str(r.json, "via", "")) || participantId.trim().isEmpty()
                    || name.trim().isEmpty() || classId.trim().isEmpty() || className.trim().isEmpty()) {
                throw new IOException("invalid guest identity");
            }
            if (!expectedClassId.equals(classId)) throw new IOException("guest class mismatch");
            return new GuestSession(receipt, participantId, name, classId, className);
        } finally {
            c.disconnect();
        }
    }

    private static boolean validGuestDate(String date) {
        if (!Dates.valid(date)) return false;
        int year = Integer.parseInt(date.substring(0, 4));
        int month = Integer.parseInt(date.substring(5, 7));
        int day = Integer.parseInt(date.substring(8));
        if (month < 1 || month > 12 || day < 1) return false;
        int maxDay = month == 2 ? (year % 4 == 0 && (year % 100 != 0 || year % 400 == 0) ? 29 : 28)
                : (month == 4 || month == 6 || month == 9 || month == 11 ? 30 : 31);
        return day <= maxDay;
    }

    private static String guestToken(HttpURLConnection c) throws IOException {
        String token = null;
        for (Map.Entry<String, List<String>> header : c.getHeaderFields().entrySet()) {
            if (!"Set-Cookie".equalsIgnoreCase(header.getKey())) continue;
            for (String value : header.getValue()) {
                // Set-Cookie is not a comma-separated list. Reject ambiguity about the session.
                if (FOLDED_SESSION.matcher(value).find()) throw new IOException("invalid guest session cookie");
                int end = value.indexOf(';');
                int eq = value.indexOf('=');
                if (eq < 0 || (end >= 0 && eq > end)
                        || !SESSION_COOKIE.equals(value.substring(0, eq).trim())) continue;
                if (token != null || value.length() > MAX_SESSION_COOKIE_CHARS || value.indexOf(',') >= 0
                        || !value.startsWith(SESSION_COOKIE + "=")) {
                    throw new IOException("invalid guest session cookie");
                }
                token = value.substring(eq + 1, end < 0 ? value.length() : end);
                if (!SESSION_TOKEN.matcher(token).matches()) throw new IOException("invalid guest session cookie");
            }
        }
        if (token == null) throw new IOException("missing guest session cookie");
        return token;
    }

    private static Resp guestResponse(HttpURLConnection c) throws IOException {
        int status = jsonStatus(c);
        Resp r = new Resp(status, readAll(status >= 400 ? c.getErrorStream() : c.getInputStream(),
                MAX_GUEST_REPLY_BYTES));
        if (status != 200) {
            // Never reflect arbitrary errors: they could contain the pending credential or input.
            String code = r.error();
            switch (code) {
                case "bad-input": case "bad-groups": case "bad-name": case "class-not-found":
                case "csrf": case "rate-limited": case "provider-unavailable": case "unauthenticated":
                    throw new ApiError(status, code);
                default:
                    throw new ApiError(status, "guest-request-failed");
            }
        }
        return r;
    }

    public Board day(String date) throws IOException {
        return parseDay(dayResponse(date).json);
    }

    /** The same view without folding, for the timetable editor (versions, default revision). */
    public Map<String, Object> rawDay(String date) throws IOException {
        return dayResponse(date).json;
    }

    Resp dayResponse(String date) throws IOException {
        Resp r = get("/api/day/" + date);
        if (!r.ok()) throw new ApiError(r.status, r.error());
        return r;
    }

    /** Read this viewer's inbox. A missing endpoint or malformed reply is not an empty inbox. */
    public List<Map<String, Object>> homeworkInbox() throws IOException {
        Resp r = homeworkRequest("GET", HOMEWORK_INBOX, null);
        if (!r.ok()) throw new ApiError(r.status, r.error());
        Object items = r.json.get("items");
        if (!(items instanceof List)) throw new IOException("invalid homework inbox reply");
        List<Map<String, Object>> result = Json.objs(r.json, "items");
        if (result.size() != ((List<?>) items).size()) throw new IOException("invalid homework inbox reply");
        return result;
    }

    /** Send one explicit response. The caller, not transport, decides whether to retry. */
    public Resp respondHomeworkInbox(String id, String action, String argument) throws IOException {
        if (id == null || !INBOX_ID.matcher(id).matches()) throw new ApiError(400, "bad-inbox-id");
        Map<String, Object> body = Json.map("action", action);
        if ("disagree".equals(action)) {
            if (argument == null || argument.trim().isEmpty()) throw new ApiError(400, "argument-required");
            body.put("argument", argument.trim());
        } else if (!"agree".equals(action)) {
            throw new ApiError(400, "bad-action");
        }
        return homeworkRequest("POST", HOMEWORK_INBOX + "/" + id, body);
    }

    /** A notice about the curated homework; separate from the legacy assertion report. */
    public Resp homeworkReport(String cellId, String reason, String note) throws IOException {
        String path = homeworkCellPath(cellId, "homework-report");
        if (!HOMEWORK_REPORT_REASONS.contains(reason)) throw new ApiError(400, "bad-reason");
        return homeworkRequest("POST", path, Json.map("reason", reason, "note", note == null ? "" : note));
    }

    /** Read viewer-scoped review detail on demand; never persisted in the day cache. */
    public Map<String, Object> homeworkReview(String cellId) throws IOException {
        Resp r = homeworkRequest("GET", homeworkCellPath(cellId, "homework-review"), null);
        if (!r.ok()) throw new ApiError(r.status, r.error());
        Map<String, Object> raw = Json.obj(r.json.get("review"));
        Map<String, Object> review = parseReviewSummary(raw);
        if (review.isEmpty() || !(raw.get("events") instanceof List)) {
            throw new IOException("invalid homework review reply");
        }
        List<Map<String, Object>> events = new ArrayList<>();
        for (Map<String, Object> rawEvent : Json.objs(raw, "events")) {
            String kind = Json.str(rawEvent, "kind", "");
            Object at = rawEvent.get("at");
            if (kind.isEmpty() || !(at instanceof Number || at instanceof String)) continue;
            Map<String, Object> event = Json.map("kind", kind, "at", at);
            copyString(rawEvent, event, "source");
            copyString(rawEvent, event, "text");
            events.add(event);
        }
        review.put("events", Collections.unmodifiableList(events));
        return Collections.unmodifiableMap(review);
    }

    private static String homeworkCellPath(String cellId, String route) throws ApiError {
        if (cellId == null || !CELL_ID.matcher(cellId).matches()) throw new ApiError(400, "bad-cell");
        return "/api/cells/" + cellId + "/" + route;
    }

    private Resp homeworkRequest(String method, String path, Map<String, Object> body) throws IOException {
        return request(method, path, body == null ? null : Json.write(body), MAX_HOMEWORK_REPLY_BYTES);
    }

    /** The pupil's private grades snapshot. Read-only. */
    public Resp grades() throws IOException {
        return get("/api/diary/grades");
    }

    /** Queue the server's automatic provider refresh. Never waits for an import. */
    public Resp providerRefresh() throws IOException {
        return post("/api/diary/refresh", new LinkedHashMap<String, Object>());
    }

    /** Lightweight provider refresh status for foreground polling. */
    public Resp providerRefreshStatus() throws IOException {
        return get("/api/diary/refresh");
    }

    public Resp reauthStart(String username, String password, boolean simulate) throws IOException {
        Map<String, Object> body = new LinkedHashMap<>();
        body.put("username", username);
        body.put("password", password);
        if (simulate) body.put("simulate", true);
        return post("/api/diary/reauth/start", body);
    }

    public Resp reauthStatus(String flowId) throws IOException {
        return get("/api/diary/reauth/status?flowId=" + URLEncoder.encode(flowId, "UTF-8"));
    }

    public Resp reauthOtp(String flowId, String code) throws IOException {
        Map<String, Object> body = new LinkedHashMap<>();
        body.put("flowId", flowId);
        body.put("code", code);
        return post("/api/diary/reauth/otp", body);
    }

    public Resp reauthConfirm(String flowId) throws IOException {
        Map<String, Object> body = new LinkedHashMap<>();
        body.put("flowId", flowId);
        return post("/api/diary/reauth/confirm", body);
    }

    public Resp reauthCancel(String flowId) throws IOException {
        Map<String, Object> body = new LinkedHashMap<>();
        body.put("flowId", flowId);
        return post("/api/diary/reauth/cancel", body);
    }

    /** The ordinary weekly reference timetable. */
    public Resp regular() throws IOException {
        return get("/api/timetable/regular");
    }

    /** Dated timetable edits and the optional recurring default, in one transaction. */
    public Resp timetable(Map<String, Object> payload) throws IOException {
        return post("/api/timetable/batch", payload);
    }

    public Resp logout() throws IOException {
        return post("/api/diary/logout", new LinkedHashMap<String, Object>());
    }

    /** One idempotent batch. {@code wire} are the client's statement ids, which are the wire opIds. */
    public Resp ops(List<Map<String, Object>> ops) throws IOException {
        Map<String, Object> body = new LinkedHashMap<>();
        body.put("ops", ops);
        return post("/api/ops", body);
    }

    public Resp report(String cellId, Map<String, Object> payload) throws IOException {
        return post("/api/cells/" + cellId + "/report", payload);
    }

    /** The reporter's own notices, including the reason the server actually stored. */
    public List<Map<String, Object>> myReports() throws IOException {
        Resp r = get("/api/reports/mine");
        if (!r.ok()) throw new ApiError(r.status, r.error());
        return Json.objs(r.json, "reports");
    }

    /** One page of a cell's statement history, including the opId of every statement. */
    public Map<String, Object> history(String cellId, int limit, Integer before) throws IOException {
        String path = "/api/cells/" + cellId + "/history?limit=" + limit
                + (before == null ? "" : "&before=" + before);
        Resp r = get(path);
        if (!r.ok()) throw new ApiError(r.status, r.error());
        return r.json;
    }

    /**
     * Take back one of my own reports. The server has no "change the reason" verb, so replacing a
     * notice is withdraw-then-file; that is the only way an escalation can actually be stored.
     */
    public Resp withdrawReport(int reportId, String opId) throws IOException {
        Map<String, Object> body = new LinkedHashMap<>();
        body.put("opId", opId);
        return post("/api/reports/" + reportId + "/withdraw", body);
    }

    private Resp request(String method, String path, String json) throws IOException {
        return request(method, path, json, Integer.MAX_VALUE);
    }

    private Resp request(String method, String path, String json, int maxBytes) throws IOException {
        HttpURLConnection c = jsonConnection(method, path, token);
        try {
            if (json != null) writeJson(c, json);
            int status = jsonStatus(c);
            return new Resp(status, readAll(status >= 400 ? c.getErrorStream() : c.getInputStream(), maxBytes));
        } finally {
            c.disconnect();
        }
    }

    private HttpURLConnection jsonConnection(String method, String path, String bearer) throws IOException {
        HttpURLConnection c = (HttpURLConnection) new URL(baseUrl + path).openConnection();
        c.setRequestMethod(method);
        c.setConnectTimeout(CONNECT_MS);
        c.setReadTimeout(readMs);
        c.setInstanceFollowRedirects(false);
        c.setUseCaches(false);
        c.setRequestProperty("Accept", "application/json");
        c.setRequestProperty("User-Agent", "TelosLocalOpLog/1.0");
        if (bearer != null && !bearer.isEmpty()) c.setRequestProperty("Authorization", "Bearer " + bearer);
        return c;
    }

    private static void writeJson(HttpURLConnection c, String json) throws IOException {
        byte[] bytes = json.getBytes(StandardCharsets.UTF_8);
        c.setDoOutput(true);
        c.setFixedLengthStreamingMode(bytes.length);
        c.setRequestProperty("Content-Type", "application/json; charset=utf-8");
        try (OutputStream os = c.getOutputStream()) { os.write(bytes); }
    }

    private static int jsonStatus(HttpURLConnection c) throws IOException {
        int status = c.getResponseCode();
        if (status >= 300 && status < 400) throw new ApiError(status, "redirect-refused");
        return status;
    }

    private static String readAll(InputStream in) throws IOException {
        return readAll(in, Integer.MAX_VALUE);
    }

    private static String readAll(InputStream in, int maxBytes) throws IOException {
        if (in == null) return "";
        try (InputStream i = in; ByteArrayOutputStream out = new ByteArrayOutputStream()) {
            byte[] buf = new byte[8192];
            int n;
            while ((n = i.read(buf)) != -1) {
                if (n > maxBytes - out.size()) throw new IOException("JSON response too large");
                out.write(buf, 0, n);
            }
            return new String(out.toByteArray(), StandardCharsets.UTF_8);
        }
    }

    // ------------------------------------------------------------------ parsing

    public static Board parseDay(Map<String, Object> root) {
        Board b = new Board();
        b.date = Json.str(root, "date", "");
        b.today = Json.str(root, "today", b.date);
        Map<String, Object> cls = Json.obj(root.get("class"));
        b.classId = Json.str(cls, "id", "");
        b.className = Json.str(cls, "name", b.classId);
        b.schoolYear = Json.str(root, "schoolYear", "");
        for (Object d : Json.arr(root, "dates")) if (d instanceof String) b.dates.add((String) d);
        Map<String, Object> cov = Json.obj(root.get("coverage"));
        b.coverageComplete = Json.bool(cov, "complete", false);
        b.coverageUnlisted = (int) Json.num(cov, "unlisted", 0);
        b.coverageConflicting = (int) Json.num(cov, "conflicting", 0);
        List<Map<String, Object>> witnesses = Json.objs(cov, "witnesses");
        if (!witnesses.isEmpty()) {
            Map<String, Object> w = witnesses.get(0);
            b.coverageSource = Json.str(w, "source", "");
            b.coverageImporter = Json.str(w, "importer", "");
            b.coverageStatus = Json.str(w, "status", "");
            b.coverageAt = Json.num(w, "observedAt", 0L);
        }
        b.fromServer = true;
        b.fetchedAt = System.currentTimeMillis();
        for (Map<String, Object> l : Json.objs(root, "lessons")) {
            Board.Row row = new Board.Row();
            row.lessonId = Json.str(l, "lessonId", "");
            row.cellId = Json.str(l, "cellId", "");
            row.slot = (int) Json.num(l, "slot", 0);
            row.startTime = Json.str(l, "startTime", "");
            row.subject = Json.str(l, "subject", "");
            row.group = Json.str(l, "group", "");
            Map<String, Object> occ = Json.obj(l.get("occurrence"));
            row.status = Json.str(occ, "status", "scheduled");
            Map<String, Object> canceled = Json.obj(occ.get("canceled"));
            row.canceledBy = Json.str(canceled, "author", "");
            row.canceledReason = Json.str(canceled, "reason", "");
            row.movedFrom = Json.str(occ, "movedFrom", "");
            row.movedTo = Json.str(occ, "movedTo", "");
            row.withdrawn = occ.get("withdrawn") != null && !(occ.get("withdrawn") instanceof Boolean);
            row.fork = occ.get("fork") != null && !(occ.get("fork") instanceof Boolean);
            row.slotConflict = Json.bool(occ, "slotConflict", false);
            row.newSince = Json.bool(l, "newSince", false);
            row.cell = parseCell(Json.obj(l.get("cell")));
            b.lessons.add(row);
        }
        return b;
    }

    private static Map<String, Object> parseReviewSummary(Map<String, Object> raw) {
        String state = Json.str(raw, "state", "");
        Map<String, Object> review = new LinkedHashMap<>();
        switch (state) {
            case "none": case "added": case "confirmed": case "conflict":
                review.put("state", state);
                break;
            default:
                return review;
        }
        copyString(raw, review, "text");
        Object deadline = raw.get("deadline");
        if (deadline instanceof Number || deadline instanceof String) review.put("deadline", deadline);
        Object provisional = raw.get("provisional");
        if (provisional instanceof Boolean) review.put("provisional", provisional);
        return review;
    }

    private static void copyString(Map<String, Object> from, Map<String, Object> to, String key) {
        Object value = from.get(key);
        if (value instanceof String) to.put(key, value);
    }

    public static Board.Cell parseCell(Map<String, Object> o) {
        Board.Cell c = new Board.Cell();
        if (o.isEmpty()) return c;
        c.state = Json.str(o, "state", "unclaimed");
        c.updatedAt = Json.num(o, "updatedAt", 0L);
        c.heldCount = (int) Json.num(o, "heldCount", 0);
        c.review = Collections.unmodifiableMap(parseReviewSummary(Json.obj(o.get("review"))));
        Map<String, Object> official = Json.obj(o.get("official"));
        c.officialState = Json.str(official, "state", "uncovered");
        c.officialKind = Json.str(official, "kind", c.officialState);
        c.officialNote = Json.str(official, "note", "");
        c.officialHistory = Json.arr(official, "history").size();
        Map<String, Object> officialHomework = Json.obj(official.get("homework"));
        c.officialText = Json.str(officialHomework, "text", "");
        for (Object t : Json.arr(official, "texts")) if (t instanceof String) c.officialTexts.add((String) t);
        if (c.officialText.isEmpty() && !c.officialTexts.isEmpty()) c.officialText = c.officialTexts.get(0);
        Object od = official.get("orderDivergence");
        c.orderDivergence = od == null ? null : (od instanceof Boolean && !((Boolean) od) ? null : String.valueOf(od));
        Map<String, Object> headline = Json.obj(o.get("headline"));
        c.headlineSource = Json.str(headline, "source", "");
        c.conflictCount = Json.arr(o, "conflicts").size();
        c.assurance = Json.str(Json.obj(o.get("assurance")), "state", "");
        Map<String, Object> hl = Json.obj(o.get("headline"));
        c.headlineKind = Json.str(hl, "kind", "");
        c.headlineSource = Json.str(hl, "source", "");
        c.headlineText = Json.str(hl, "text", "");
        c.headlineContested = Json.bool(hl, "contested", false);
        c.headlineNewestAt = Json.num(hl, "newestAt", 0L);
        for (Object t : Json.arr(hl, "texts")) if (t instanceof String) c.headlineTexts.add((String) t);
        if (c.headlineText.isEmpty() && !c.headlineTexts.isEmpty()) c.headlineText = c.headlineTexts.get(0);

        for (Map<String, Object> e : Json.objs(o, "entries")) {
            Board.EntryRow row = new Board.EntryRow();
            row.text = Json.str(e, "text", "");
            row.assertions = (int) Json.num(e, "assertions", 0);
            row.lastAt = Json.num(e, "lastAt", 0L);
            for (Object s : Json.arr(e, "addSeqs")) if (s instanceof Number) row.addSeqs.add(((Number) s).intValue());
            List<String> names = new ArrayList<>();
            for (Map<String, Object> a : Json.objs(e, "authors")) {
                if (Json.bool(a, "mine", false)) row.mine = true;
                String n = Json.str(a, "name", "");
                if (!n.isEmpty()) names.add(n);
            }
            row.author = Json.join(names, ", ");
            row.attachments.addAll(Board.Attachment.listOf(Json.objs(e, "attachments")));
            c.entries.add(row);
        }

        for (Map<String, Object> a : Json.objs(o, "absent")) {
            Board.AbsenceRow row = new Board.AbsenceRow();
            row.kind = Json.str(a, "kind", "none");
            row.seq = (int) Json.num(a, "seq", 0);
            row.author = Json.str(a, "author", "");
            row.mine = Json.bool(a, "mine", false);
            c.absent.add(row);
        }

        for (Map<String, Object> r : Json.objs(o, "removed")) {
            Board.RemovedRow row = new Board.RemovedRow();
            row.text = Json.str(r, "text", "");
            List<String> names = new ArrayList<>();
            for (Map<String, Object> a : Json.objs(r, "authors")) names.add(Json.str(a, "name", ""));
            row.author = Json.join(names, ", ");
            for (Map<String, Object> by : Json.objs(r, "removedBy")) {
                int seq = (int) Json.num(by, "seq", 0);
                if (seq > 0) {
                    row.removedBySeqs.add(seq);
                    row.removedByNames.add(Json.str(by, "name", ""));
                }
            }
            c.removed.add(row);
        }

        for (Map<String, Object> h : Json.objs(o, "held")) {
            Board.HeldRow row = new Board.HeldRow();
            row.kind = Json.str(h, "kind", "entry");
            row.text = h.containsKey("text") && h.get("text") instanceof String ? (String) h.get("text") : null;
            row.textWithheld = Json.bool(h, "textWithheld", row.text == null);
            row.mine = Json.bool(h, "mine", false);
            row.appealable = Json.bool(h, "appealable", false);
            row.overdue = Json.bool(h, "overdue", false);
            List<Map<String, Object>> heldBy = Json.objs(h, "heldBy");
            if (!heldBy.isEmpty()) row.holdSeq = (int) Json.num(heldBy.get(0), "seq", 0);
            c.held.add(row);
        }
        return c;
    }

    public static final class ApiError extends IOException {
        public final int status;
        public final String error;

        public ApiError(int status, String error) {
            super("HTTP " + status + (error.isEmpty() ? "" : " " + error));
            this.status = status;
            this.error = error;
        }
    }

    public static final List<String> KINDS = Arrays.asList(
            Statement.ADD, Statement.REMOVE, Statement.RETRACT, Statement.NONE, Statement.UNKNOWN);
}
