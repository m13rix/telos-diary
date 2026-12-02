package com.telos.localoplog.app;

import android.content.Context;
import android.content.SharedPreferences;
import android.security.keystore.KeyGenParameterSpec;
import android.security.keystore.KeyProperties;
import android.util.Base64;

import org.json.JSONObject;

import java.nio.charset.StandardCharsets;
import java.security.Key;
import java.security.KeyStore;

import javax.crypto.Cipher;
import javax.crypto.KeyGenerator;
import javax.crypto.SecretKey;
import javax.crypto.spec.GCMParameterSpec;

/**
 * Gosuslugi sign-in details stored only on this phone.
 *
 * <p>The password is encrypted with an AES-256-GCM key held by Android Keystore. No value is
 * written to logs, backups or the server. The plaintext exists only while the person is in the
 * visible reconnection flow and is dropped as soon as the server has typed it into the provider
 * page. Clearing the feature removes the ciphertext; the Keystore key stays for a later opt-in.
 */
public final class SavedCredentials {
    public static final class Credentials {
        public final String username;
        public final String password;
        Credentials(String username, String password) { this.username = username; this.password = password; }
    }

    private static final String PREFS = "diary_reauth";
    private static final String KEY_ALIAS = "telos_diary_reauth_v1";
    private static final String KEY_BLOB = "credentials";
    private static final String KEY_AUTO = "auto";
    private static final String KEY_PROMPT = "prompt";
    private final SharedPreferences prefs;

    public SavedCredentials(Context context) {
        prefs = context.getApplicationContext().getSharedPreferences(PREFS, Context.MODE_PRIVATE);
    }

    /** Auto-reconnect is on by default; the person can opt out in Settings. */
    public boolean auto() { return prefs.getBoolean(KEY_AUTO, true); }

    public void setAuto(boolean on) {
        prefs.edit().putBoolean(KEY_AUTO, on).apply();
        if (!on) clear();
    }

    public boolean has() { return !prefs.getString(KEY_BLOB, "").isEmpty(); }

    public boolean promptPending() { return prefs.getBoolean(KEY_PROMPT, false); }
    public void setPromptPending(boolean on) { prefs.edit().putBoolean(KEY_PROMPT, on).apply(); }
    public boolean consumePromptPending() {
        boolean on = promptPending();
        if (on) setPromptPending(false);
        return on;
    }

    public Credentials load() {
        String blob = prefs.getString(KEY_BLOB, "");
        if (blob.isEmpty()) return null;
        try {
            byte[] all = Base64.decode(blob, Base64.NO_WRAP);
            if (all.length < 13) return null;
            byte[] iv = new byte[12];
            System.arraycopy(all, 0, iv, 0, 12);
            byte[] data = new byte[all.length - 12];
            System.arraycopy(all, 12, data, 0, data.length);
            Cipher cipher = Cipher.getInstance("AES/GCM/NoPadding");
            cipher.init(Cipher.DECRYPT_MODE, key(), new GCMParameterSpec(128, iv));
            JSONObject obj = new JSONObject(new String(cipher.doFinal(data), StandardCharsets.UTF_8));
            String username = obj.optString("username", ""), password = obj.optString("password", "");
            if (username.isEmpty() || password.isEmpty()) return null;
            return new Credentials(username, password);
        } catch (Exception e) {
            clear();
            return null;
        }
    }

    public boolean save(String username, String password) {
        if (username == null || password == null || username.trim().isEmpty() || password.isEmpty()) return false;
        try {
            JSONObject obj = new JSONObject();
            obj.put("username", username.trim());
            obj.put("password", password);
            Cipher cipher = Cipher.getInstance("AES/GCM/NoPadding");
            // Android Keystore generates the GCM IV; caller-provided IVs are rejected when
            // randomized encryption is required.
            cipher.init(Cipher.ENCRYPT_MODE, key());
            byte[] iv = cipher.getIV();
            if (iv == null || iv.length == 0) return false;
            byte[] data = cipher.doFinal(obj.toString().getBytes(StandardCharsets.UTF_8));
            byte[] all = new byte[iv.length + data.length];
            System.arraycopy(iv, 0, all, 0, iv.length);
            System.arraycopy(data, 0, all, iv.length, data.length);
            prefs.edit().putString(KEY_BLOB, Base64.encodeToString(all, Base64.NO_WRAP))
                    .putBoolean(KEY_AUTO, true).putBoolean(KEY_PROMPT, false).apply();
            return true;
        } catch (Exception e) {
            android.util.Log.w("TelosReauth", "save exception: " + e.getClass().getName() + ": " + e.getMessage(), e);
            return false;
        }
    }

    public void clear() { prefs.edit().remove(KEY_BLOB).apply(); }

    private SecretKey key() throws Exception {
        KeyStore ks = KeyStore.getInstance("AndroidKeyStore");
        ks.load(null);
        Key existing = ks.getKey(KEY_ALIAS, null);
        if (existing instanceof SecretKey) return (SecretKey) existing;
        KeyGenerator generator = KeyGenerator.getInstance(KeyProperties.KEY_ALGORITHM_AES, "AndroidKeyStore");
        generator.init(new KeyGenParameterSpec.Builder(KEY_ALIAS, KeyProperties.PURPOSE_ENCRYPT | KeyProperties.PURPOSE_DECRYPT)
                .setBlockModes(KeyProperties.BLOCK_MODE_GCM)
                .setEncryptionPaddings(KeyProperties.ENCRYPTION_PADDING_NONE)
                .setKeySize(256)
                .build());
        return generator.generateKey();
    }
}
