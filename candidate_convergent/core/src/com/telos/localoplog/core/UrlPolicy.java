package com.telos.localoplog.core;

import java.net.URI;
import java.util.Arrays;
import java.util.HashSet;
import java.util.Locale;
import java.util.Set;

/** One gate for the server address: https, no userinfo/query/fragment, cleartext only for dev hosts. */
public final class UrlPolicy {
    private UrlPolicy() {}

    private static final Set<String> LOCAL = new HashSet<>(Arrays.asList(
            "localhost", "127.0.0.1", "::1", "[::1]", "10.0.2.2"));

    public static final class InvalidUrl extends Exception {
        public InvalidUrl(String m) { super(m); }
    }

    public static String normalize(String raw, boolean allowLocalCleartext) throws InvalidUrl {
        String s = raw == null ? "" : raw.trim();
        if (s.isEmpty()) throw new InvalidUrl("Enter the server address.");
        if (!s.contains("://")) s = "https://" + s;
        URI uri;
        try {
            uri = new URI(s);
        } catch (Exception e) {
            throw new InvalidUrl("That is not a valid address.");
        }
        String scheme = uri.getScheme() == null ? "" : uri.getScheme().toLowerCase(Locale.US);
        if (!scheme.equals("https") && !scheme.equals("http")) throw new InvalidUrl("Only http(s) is accepted.");
        if (uri.getHost() == null || uri.getHost().isEmpty()) throw new InvalidUrl("The address has no host.");
        if (uri.getUserInfo() != null) throw new InvalidUrl("No username or password in the address.");
        if (uri.getQuery() != null || uri.getFragment() != null) throw new InvalidUrl("No query or fragment.");
        if (scheme.equals("http")) {
            boolean local = LOCAL.contains(uri.getHost().toLowerCase(Locale.US));
            if (!allowLocalCleartext || !local) {
                throw new InvalidUrl("Plain http is only allowed for a local development server.");
            }
        }
        String path = uri.getPath() == null ? "" : uri.getPath();
        while (path.endsWith("/")) path = path.substring(0, path.length() - 1);
        String host = uri.getHost();
        if (host.contains(":") && !host.startsWith("[")) host = "[" + host + "]";
        return scheme + "://" + host + (uri.getPort() == -1 ? "" : ":" + uri.getPort()) + path;
    }
}
