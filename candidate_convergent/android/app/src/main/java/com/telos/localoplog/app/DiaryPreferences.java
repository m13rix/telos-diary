package com.telos.localoplog.app;

import android.content.Context;
import android.content.SharedPreferences;
import java.util.Locale;

/** Device-only presentation choices. Never writes to the shared class diary. */
public final class DiaryPreferences {
    private final SharedPreferences prefs;
    private final String scope;
    private final Context context;

    public DiaryPreferences(Context context) {
        this.context = context.getApplicationContext();
        prefs = this.context.getSharedPreferences("diary_presentation", Context.MODE_PRIVATE);
        com.telos.localoplog.core.Engine.Session s = new Prefs(context).session();
        scope = com.telos.localoplog.core.ProductionEndpoint.journalOrigin(s.baseUrl) + ":" + s.classId + ":" + s.participantId + ":";
    }
    static String themeChoice(Context context) {
        String choice = context.getSharedPreferences("diary_presentation", Context.MODE_PRIVATE).getString("theme", "auto");
        return "light".equals(choice) || "dark".equals(choice) ? choice : "auto";
    }
    String themeChoice() { return themeChoice(context); }
    void setThemeChoice(String choice) {
        if (!"auto".equals(choice) && !"light".equals(choice) && !"dark".equals(choice)) return;
        prefs.edit().putString("theme", choice).apply();
    }
    public String language() { return prefs.getString("language", "auto"); }
    public void setLanguage(String language) {
        if (!"auto".equals(language) && !"en".equals(language) && !"ru".equals(language)) return;
        prefs.edit().putString("language", language).apply();
    }
    public boolean ru() {
        String lang = language();
        return "ru".equals(lang) || ("auto".equals(lang)
                && "ru".equals(context.getResources().getConfiguration().getLocales().get(0).getLanguage()));
    }
    public Locale locale() { return ru() ? new Locale("ru") : Locale.ENGLISH; }
    public String tr(String english, String russian) { return ru() ? russian : english; }
    public String icon(String subject) {
        String saved = prefs.getString("icon:" + scope + subject, "");
        if (!saved.isEmpty()) return saved;
        String s = subject.toLowerCase(Locale.ROOT);
        if (s.contains("матем") || s.contains("алгеб") || s.contains("math")) return "math";
        if (s.contains("геометр") || s.contains("geometry")) return "geometry";
        if (s.contains("физик") || s.contains("physics")) return "atom";
        if (s.contains("хими") || s.contains("chem")) return "science";
        if (s.contains("биолог") || s.contains("biolog")) return "leaf";
        if (s.contains("географ") || s.contains("geogra")) return "globe";
        if (s.contains("истор") || s.contains("histor") || s.contains("обществ")) return "history";
        if (s.contains("информ") || s.contains("comput") || s.contains("coding")) return "code";
        if (s.contains("англ") || s.contains("язык") || s.contains("english") || s.contains("language")) return "language";
        if (s.contains("музык") || s.contains("music")) return "music";
        if (s.contains("физк") || s.contains("спорт") || s.contains("sport") || s.contains("physical")) return "sport";
        if (s.contains("изо") || s.contains("рисов") || s.equals("art")) return "art";
        return "book";
    }
    public void setIcon(String subject, String key) {
        for (String valid : DiaryIcons.KEYS) if (valid.equals(key)) {
            prefs.edit().putString("icon:" + scope + subject, key).apply();
            return;
        }
    }
    public boolean done(String cellId, String fingerprint) {
        return fingerprint.equals(prefs.getString("done:" + scope + cellId, null));
    }
    public void setDone(String cellId, String fingerprint, boolean done) {
        SharedPreferences.Editor e = prefs.edit();
        if (done) e.putString("done:" + scope + cellId, fingerprint);
        else e.remove("done:" + scope + cellId);
        e.apply();
    }
}
