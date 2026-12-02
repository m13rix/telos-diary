package com.telos.localoplog.app;

import android.content.Context;
import android.content.SharedPreferences;

import com.telos.localoplog.core.Engine;
import com.telos.localoplog.core.Journal;
import com.telos.localoplog.core.ProductionEndpoint;

import java.io.File;

/**
 * The session capability and the chosen server, in private app storage.
 *
 * <p>The journal is NOT stored here: it belongs to the class offering ({@link Journal#classKey}),
 * so a session that expires or is replaced cannot hide a sentence the pupil already wrote.
 */
public final class Prefs {
    private static final String NAME = "diary_session";
    private final SharedPreferences p;

    public Prefs(Context c) {
        p = c.getApplicationContext().getSharedPreferences(NAME, Context.MODE_PRIVATE);
        // APK updates retain preferences. Upgrade the saved transport, not just the build default.
        // Journal.classKey keeps the original offering identity, so no offline files are moved.
        String base=p.getString("base", ""), server=p.getString("server", "");
        String nextBase=ProductionEndpoint.networkOrigin(base), nextServer=ProductionEndpoint.networkOrigin(server);
        if (!java.util.Objects.equals(base,nextBase) || !java.util.Objects.equals(server,nextServer)) {
            p.edit().putString("base",nextBase).putString("server",nextServer).apply();
        }
    }

    public boolean signedIn() {
        String t = p.getString("token", "");
        return t != null && !t.isEmpty();
    }

    public Engine.Session session() {
        Engine.Session s = new Engine.Session();
        s.baseUrl = ProductionEndpoint.networkOrigin(p.getString("base", ""));
        s.token = p.getString("token", "");
        s.participantId = p.getString("pid", "");
        s.name = p.getString("name", "");
        s.classId = p.getString("classId", "");
        s.className = p.getString("className", "");
        return s;
    }

    public String serverUrl(String fallback) {
        String s = p.getString("server", "");
        return ProductionEndpoint.networkOrigin(s == null || s.isEmpty() ? fallback : s);
    }

    public void save(String token, String pid, String name, String classId, String base, String server) {
        p.edit().putString("token", token).putString("pid", pid).putString("name", name)
                .putString("classId", classId).putString("base", ProductionEndpoint.networkOrigin(base))
                .putString("server", ProductionEndpoint.networkOrigin(server)).apply();
    }

    void setParticipantName(String name) { p.edit().putString("name", name).apply(); }

    public void setClassName(String name) {
        p.edit().putString("className", name).apply();
    }

    public void setLastDate(String date) {
        p.edit().putString("lastDate", date).apply();
    }

    public String lastDate() {
        return p.getString("lastDate", "");
    }

    public void clear() {
        p.edit().remove("token").remove("pid").remove("name").remove("classId")
                .remove("className").remove("base").apply();
    }

    public Engine engine(Context c) {
        return new Engine(new File(c.getApplicationContext().getFilesDir(), "journal-root"), session());
    }
}
