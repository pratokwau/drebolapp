package tech.drebol.vpn;

import android.content.Context;
import android.content.SharedPreferences;
import android.security.keystore.KeyGenParameterSpec;
import android.security.keystore.KeyProperties;
import android.util.Base64;

import org.json.JSONArray;
import org.json.JSONObject;

import java.nio.charset.StandardCharsets;
import java.security.KeyStore;
import java.security.SecureRandom;

import javax.crypto.Cipher;
import javax.crypto.KeyGenerator;
import javax.crypto.SecretKey;
import javax.crypto.spec.GCMParameterSpec;

/** Настройки и сессия. Refresh-токен шифруется ключом Android Keystore. */
final class Store {
    private final SharedPreferences prefs;

    Store(Context ctx) {
        prefs = ctx.getSharedPreferences("drebol", Context.MODE_PRIVATE);
    }

    String getString(String key, String def) { return prefs.getString(key, def); }
    boolean getBool(String key, boolean def) { return prefs.getBoolean(key, def); }
    void putString(String key, String value) {
        if (value == null) prefs.edit().remove(key).apply();
        else prefs.edit().putString(key, value).apply();
    }
    void putBool(String key, boolean value) { prefs.edit().putBoolean(key, value).apply(); }
    void remove(String key) { prefs.edit().remove(key).apply(); }

    synchronized String hwid() {
        String h = prefs.getString("hwid", null);
        if (h == null) {
            byte[] b = new byte[6];
            new SecureRandom().nextBytes(b);
            StringBuilder sb = new StringBuilder("drebol-android-");
            for (byte x : b) sb.append(String.format("%02x", x));
            h = sb.toString();
            putString("hwid", h);
        }
        return h;
    }

    JSONObject getJsonObject(String key) {
        try {
            String s = prefs.getString(key, null);
            return s == null ? null : new JSONObject(s);
        } catch (Exception e) { return null; }
    }
    JSONArray getJsonArray(String key) {
        try {
            String s = prefs.getString(key, null);
            return s == null ? null : new JSONArray(s);
        } catch (Exception e) { return null; }
    }

    // --- refresh-токен: AES-GCM, ключ в Android Keystore ---
    private SecretKey key() throws Exception {
        KeyStore ks = KeyStore.getInstance("AndroidKeyStore");
        ks.load(null);
        if (ks.containsAlias("drebol-session")) {
            return ((KeyStore.SecretKeyEntry) ks.getEntry("drebol-session", null)).getSecretKey();
        }
        KeyGenerator gen = KeyGenerator.getInstance(KeyProperties.KEY_ALGORITHM_AES, "AndroidKeyStore");
        gen.init(new KeyGenParameterSpec.Builder("drebol-session",
                KeyProperties.PURPOSE_ENCRYPT | KeyProperties.PURPOSE_DECRYPT)
                .setBlockModes(KeyProperties.BLOCK_MODE_GCM)
                .setEncryptionPaddings(KeyProperties.ENCRYPTION_PADDING_NONE)
                .build());
        return gen.generateKey();
    }

    void saveRefresh(String token) {
        try {
            Cipher c = Cipher.getInstance("AES/GCM/NoPadding");
            c.init(Cipher.ENCRYPT_MODE, key());
            byte[] iv = c.getIV();
            byte[] enc = c.doFinal(token.getBytes(StandardCharsets.UTF_8));
            prefs.edit().putString("session",
                    Base64.encodeToString(iv, Base64.NO_WRAP) + ":"
                    + Base64.encodeToString(enc, Base64.NO_WRAP)).commit();
        } catch (Exception e) {
            // Keystore недоступен — не пишем plain-токен, сессия не сохранится.
        }
    }

    String readRefresh() {
        try {
            String s = prefs.getString("session", null);
            if (s == null) return null;
            String[] parts = s.split(":");
            Cipher c = Cipher.getInstance("AES/GCM/NoPadding");
            c.init(Cipher.DECRYPT_MODE, key(),
                    new GCMParameterSpec(128, Base64.decode(parts[0], Base64.NO_WRAP)));
            return new String(c.doFinal(Base64.decode(parts[1], Base64.NO_WRAP)),
                    StandardCharsets.UTF_8);
        } catch (Exception e) { return null; }
    }

    void clearSession() {
        prefs.edit().remove("session").remove("accountCache")
                .remove("serversCache").remove("configCache")
                .remove("configBundleCache").commit();
    }
}
