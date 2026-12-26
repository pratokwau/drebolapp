package tech.drebol.vpn;

import android.content.Context;
import android.content.Intent;
import android.net.Uri;
import android.os.Build;
import android.util.Log;

import org.json.JSONArray;
import org.json.JSONObject;

import java.io.BufferedReader;
import java.io.File;
import java.io.FileOutputStream;
import java.io.InputStream;
import java.io.InputStreamReader;
import java.io.OutputStream;
import java.net.HttpURLConnection;
import java.net.InetSocketAddress;
import java.net.Socket;
import java.net.URL;
import java.nio.charset.StandardCharsets;
import java.util.ArrayList;
import java.util.Collections;
import java.util.Comparator;
import java.util.HashMap;
import java.util.HashSet;
import java.util.LinkedHashMap;
import java.util.List;
import java.util.Map;
import java.util.Set;
import java.util.concurrent.Callable;
import java.util.concurrent.ExecutorService;
import java.util.concurrent.Executors;
import java.util.concurrent.Future;
import java.util.concurrent.TimeUnit;

/**
 * Логика Drebol VPN для Android — порт main.js Mac-клиента 0.3.2:
 * вход через кабинет (desktop/start+poll), бесконечная сессия,
 * подписка SFA+Happ, страны -1/-2/-3, роутинг RU-direct, пинг, скорость.
 * Подключение — настоящий TUN через VpnService + libbox (sing-box),
 * CDN-варианты -2 обслуживает xray отдельным процессом, как на Mac.
 */
final class Core {
    static final String VERSION = "0.2.4";
    static final String CAB = "https://cab.drebol.tech";
    // Зеркало через Германию на случай бана Финляндии у провайдера.
    static final String MIRROR = "https://denode1.drbl.tech";
    static final int XRAY_PORT = 2413;
    static final int CLASH_PORT = 2414;
    private static final String TAG = "DrebolCore";

    interface Listener {
        void event(String name, JSONObject data);
    }

    static Core instance;

    final Context ctx;
    final Store store;
    final ExecutorService io = Executors.newCachedThreadPool();
    volatile Listener listener;

    private String accessToken;
    private JSONObject account;              // {user, subscription}
    private JSONObject config;               // sing-box JSON подписки
    private JSONArray servers = new JSONArray();
    private final Map<String, JSONArray> xrayProfiles = new HashMap<>();
    private List<String> directSuffixes;
    private List<String> blockSuffixes;
    private boolean sessionRevoked;
    private volatile boolean authPolling;
    private Process xrayProcess;
    private Thread trafficThread;
    private Thread trafficTotalsThread;
    private volatile boolean trafficOn;
    // Поколение опроса трафика: stop+start (переподключение, смена сервера)
    // не должен воскрешать старые потоки — interrupt не разблокирует
    // readLine сокета, а trafficOn снова true. Старые потоки видят чужое
    // поколение и умирают, не затирая totals своим старым baseline.
    private volatile int trafficGeneration;
    private volatile HttpURLConnection trafficConn;
    private volatile long lastStreamTrafficAt;
    private Double subUpdateIntervalHours;
    private Thread subUpdateThread;
    private volatile long lastSubRefreshAt;
    private volatile long trafficTotalUp;
    private volatile long trafficTotalDown;

    volatile String connectedTag;
    volatile long connectedAt;
    volatile boolean vpnRunning;
    volatile String vpnError;
    private final Object vpnLock = new Object();

    Core(Context ctx) {
        this.ctx = ctx.getApplicationContext();
        this.store = new Store(this.ctx);
        instance = this;
    }

    // ---------- настройки ----------
    JSONObject prefs() throws Exception {
        JSONObject p = new JSONObject();
        p.put("ruDirect", store.getBool("ruDirect", true));
        p.put("autoUpdateCheck", store.getBool("autoUpdateCheck", true));
        p.put("version", VERSION);
        p.put("arch", "android");
        return p;
    }

    String deviceName() {
        String m = (Build.MANUFACTURER + " " + Build.MODEL).trim();
        return m.isEmpty() ? "Android" : m;
    }

    // ---------- HTTP ----------
    static final class Resp {
        int status; JSONObject json; String body; Map<String, List<String>> headers;
    }

    Resp http(String method, String url, JSONObject body, String token,
              Map<String, String> extraHeaders) throws Exception {
        String current = url;
        for (int hop = 0; hop < 6; hop++) {
            HttpURLConnection c = (HttpURLConnection) new URL(current).openConnection();
            c.setRequestMethod(method);
            c.setConnectTimeout(8000);
            c.setReadTimeout(15000);
            c.setInstanceFollowRedirects(false);
            if (body != null) {
                c.setDoOutput(true);
                c.setRequestProperty("Content-Type", "application/json");
            }
            if (token != null) c.setRequestProperty("Authorization", "Bearer " + token);
            if (extraHeaders != null) {
                for (Map.Entry<String, String> e : extraHeaders.entrySet()) {
                    c.setRequestProperty(e.getKey(), e.getValue());
                }
            }
            if (body != null) {
                try (OutputStream out = c.getOutputStream()) {
                    out.write(body.toString().getBytes(StandardCharsets.UTF_8));
                }
            }
            int status = c.getResponseCode();
            if (status >= 300 && status < 400 && c.getHeaderField("Location") != null) {
                current = new URL(new URL(current), c.getHeaderField("Location")).toString();
                c.disconnect();
                continue;
            }
            InputStream in = status >= 400 ? c.getErrorStream() : c.getInputStream();
            String text = "";
            if (in != null) {
                StringBuilder sb = new StringBuilder();
                try (BufferedReader r = new BufferedReader(
                        new InputStreamReader(in, StandardCharsets.UTF_8))) {
                    char[] buf = new char[8192]; int n;
                    while ((n = r.read(buf)) > 0) sb.append(buf, 0, n);
                }
                text = sb.toString();
            }
            Resp resp = new Resp();
            resp.status = status;
            resp.body = text;
            resp.headers = c.getHeaderFields();
            try { resp.json = new JSONObject(text); } catch (Exception ignored) {}
            return resp;
        }
        throw new Exception("Слишком много перенаправлений");
    }

    Resp cab(String method, String path, JSONObject body, String token) throws Exception {
        try {
            return http(method, CAB + path, body, token, null);
        } catch (Exception e) {
            return http(method, MIRROR + "/mirror-cab" + path, body, token, null);
        }
    }

    // ---------- сессия: бесконечная, чистка только при явном отказе ----------
    void clearSessionState() {
        accessToken = null;
        account = null;
        config = null;
        servers = new JSONArray();
        xrayProfiles.clear();
        directSuffixes = null;
        blockSuffixes = null;
        store.clearSession();
        store.remove("subUrl");
    }

    // Вход слетает только при явном отзыве сессии сервером, подтверждённом
    // повторным запросом. Один транзиентный 401/403 (моргнула панель, список
    // устройств, бот) сессию не стирает — как в Mac 0.3.2.
    static boolean sessionClearDecision(List<Integer> statuses) {
        if (statuses.size() < 2) return false;
        for (int st : statuses) if (st != 401 && st != 403) return false;
        return true;
    }

    boolean refreshSession() {
        String refresh = store.readRefresh();
        if (refresh == null) return false;
        List<Integer> statuses = new ArrayList<>();
        Resp r = null;
        for (int attempt = 0; attempt < 2; attempt++) {
            try {
                JSONObject b = new JSONObject();
                b.put("refresh_token", refresh);
                b.put("hwid", store.hwid());
                r = cab("POST", "/api/cabinet/auth/refresh", b, null);
            } catch (Exception e) { return false; } // нет сети — сессия на месте
            statuses.add(r.status);
            if (r.status != 401 && r.status != 403) break;
            if (attempt == 0) {
                try { Thread.sleep(1500); }
                catch (InterruptedException e) { Thread.currentThread().interrupt(); return false; }
            }
        }
        if (sessionClearDecision(statuses)) {
            sessionRevoked = true;
            clearSessionState();
            return false;
        }
        if (r == null || r.status == 401 || r.status == 403) return false;
        if (r.status != 200 || r.json == null || !r.json.has("access_token")) return false;
        accessToken = r.json.optString("access_token");
        if (r.json.has("refresh_token")) store.saveRefresh(r.json.optString("refresh_token"));
        return true;
    }

    JSONObject loadAccount() throws Exception {
        if (accessToken == null && !refreshSession()) {
            if (sessionRevoked) { clearSessionState(); return null; }
            JSONObject cache = store.getJsonObject("accountCache");
            if (cache != null && store.readRefresh() != null) {
                account = cache;
                restoreCachedState();
                String url = store.getString("subUrl", null);
                if (url != null && config == null) {
                    try { applySubscription(url); } catch (Exception ignored) {}
                }
                return account;
            }
            return null;
        }
        Future<Resp> meF = io.submit(() -> cab("GET", "/api/cabinet/auth/me", null, accessToken));
        Future<Resp> subF = io.submit(() -> cab("GET", "/api/cabinet/subscription", null, accessToken));
        Resp me = meF.get(30, TimeUnit.SECONDS);
        Resp subResp = subF.get(30, TimeUnit.SECONDS);
        if (me.status == 401 || subResp.status == 401) {
            accessToken = null;
            if (refreshSession()) return loadAccount();
            if (sessionRevoked) { clearSessionState(); return null; }
        }
        if (me.status != 200 || me.json == null) {
            if (sessionRevoked) { clearSessionState(); return null; }
            JSONObject cache = store.getJsonObject("accountCache");
            if (cache != null && store.readRefresh() != null) {
                account = cache;
                restoreCachedState();
                String url = store.getString("subUrl", null);
                if (url != null && config == null) {
                    try { applySubscription(url); } catch (Exception ignored) {}
                }
                return account;
            }
            return null;
        }
        JSONObject sub = subResp.status == 200 && subResp.json != null
                ? subResp.json.optJSONObject("subscription") : null;
        account = new JSONObject();
        account.put("user", me.json);
        account.put("subscription", sub == null ? JSONObject.NULL : sub);
        if (sub != null && sub.has("subscription_url")) {
            store.putString("subUrl", sub.optString("subscription_url"));
            try { applySubscription(sub.optString("subscription_url")); }
            catch (Exception e) { restoreCachedState(); }
        }
        store.putString("accountCache", account.toString());
        return account;
    }

    JSONObject authState() throws Exception {
        JSONObject r = stateJson();
        if (account != null) return r;
        boolean hasSession = store.readRefresh() != null;
        if (!hasSession && store.getString("subUrl", null) == null) {
            r.put("account", JSONObject.NULL);
            r.put("servers", new JSONArray());
            r.put("hasSession", false);
            return r;
        }
        // Конфиг уже загружался хоть раз — сразу главный экран и
        // подключение из кэша, без ожидания cab/sub.
        if (restoreCachedState()) {
            refreshInBackground();
            r = stateJson();
            r.put("hasSession", true);
            return r;
        }
        JSONObject cache = store.getJsonObject("accountCache");
        if (cache != null) {
            account = cache;
            if (servers.length() == 0) {
                JSONArray sc = store.getJsonArray("serversCache");
                if (sc != null) servers = sc;
            }
            refreshInBackground();
            r = stateJson();
            r.put("hasSession", true);
            return r;
        }
        refreshAccountInBackground();
        r.put("account", JSONObject.NULL);
        r.put("servers", new JSONArray());
        r.put("hasSession", true);
        r.put("loading", true);
        return r;
    }

    private volatile Future<?> accountRefreshFuture;
    Future<?> refreshAccountInBackground() {
        Future<?> running = accountRefreshFuture;
        if (running != null && !running.isDone()) return running;
        Future<?> f = io.submit(() -> {
            try {
                JSONObject fresh = loadAccount();
                if (fresh != null) sendAuth(null);
                else if (sessionRevoked) {
                    JSONObject extra = new JSONObject();
                    extra.put("sessionRevoked", true);
                    sendAuth(extra);
                }
            } catch (Exception ignored) {
            } finally { accountRefreshFuture = null; }
            return null;
        });
        accountRefreshFuture = f;
        return f;
    }

    void refreshInBackground() {
        if (store.readRefresh() != null) { refreshAccountInBackground(); return; }
        String url = store.getString("subUrl", null);
        if (url != null) io.execute(() -> {
            try { applySubscription(url); sendAuth(null); }
            catch (Exception ignored) {}
        });
    }

    // Вернулись в приложение из фона — подписку автообновить, если она
    // ещё не подгрузилась или давно не обновлялась (как showWindow на Mac).
    void onForeground() {
        if (store.readRefresh() != null
                && (config == null || System.currentTimeMillis() - lastSubRefreshAt > 60000)) {
            refreshAccountInBackground();
        }
    }

    JSONObject stateJson() throws Exception {
        JSONObject r = new JSONObject();
        r.put("account", account == null ? JSONObject.NULL : account);
        r.put("servers", servers);
        r.put("connectedTag", connectedTag == null ? JSONObject.NULL : connectedTag);
        r.put("connectedAt", connectedAt == 0 ? JSONObject.NULL : connectedAt);
        return r;
    }

    void sendAuth(JSONObject extra) {
        try {
            JSONObject r = stateJson();
            if (extra != null) {
                JSONArray names = extra.names();
                if (names != null) for (int i = 0; i < names.length(); i++) {
                    r.put(names.getString(i), extra.get(names.getString(i)));
                }
            }
            emit("auth", r);
        } catch (Exception ignored) {}
    }

    void sendStatus() {
        try {
            JSONObject r = new JSONObject();
            r.put("connectedTag", connectedTag == null ? JSONObject.NULL : connectedTag);
            r.put("connectedAt", connectedAt == 0 ? JSONObject.NULL : connectedAt);
            r.put("servers", servers);
            emit("status", r);
        } catch (Exception ignored) {}
    }

    void emit(String name, JSONObject data) {
        Listener l = listener;
        if (l != null) l.event(name, data);
    }

    // ---------- вход через браузер кабинета ----------
    JSONObject authStart(String method) throws Exception {
        JSONObject b = new JSONObject();
        b.put("hwid", store.hwid());
        // Кабинет после входа вернёт браузер в приложение (drebol://auth/done).
        b.put("platform", "android");
        Resp r = cab("POST", "/api/cabinet/auth/desktop/start", b, null);
        if (r.status != 200 || r.json == null || !r.json.has("poll_id")) {
            throw new Exception("Кабинет недоступен, попробуй ещё раз");
        }
        String pollId = r.json.optString("poll_id");
        String loginUrl = r.json.optString("login_url");
        Intent intent = new Intent(Intent.ACTION_VIEW,
                Uri.parse(loginUrl + "&method=" + Uri.encode(method == null ? "" : method)));
        intent.addFlags(Intent.FLAG_ACTIVITY_NEW_TASK);
        ctx.startActivity(intent);
        authPolling = true;
        authPollId = pollId;
        io.execute(() -> {
            long started = System.currentTimeMillis();
            while (authPolling) {
                try {
                    if (System.currentTimeMillis() - started > 10 * 60 * 1000) {
                        authPolling = false;
                        JSONObject extra = new JSONObject();
                        extra.put("authError", "Время входа истекло, попробуй ещё раз");
                        sendAuth(extra);
                        return;
                    }
                    if (pollAuthOnce(pollId)) return;
                } catch (Exception ignored) {}
                try { Thread.sleep(2000); } catch (InterruptedException e) { return; }
            }
        });
        JSONObject r2 = new JSONObject();
        r2.put("waiting", true);
        return r2;
    }

    void authCancel() { authPolling = false; }

    private volatile String authPollId;

    /** Один опрос входа. true — вход завершён или истёк, опрос окончен. */
    private boolean pollAuthOnce(String pollId) throws Exception {
        JSONObject pb = new JSONObject();
        pb.put("poll_id", pollId);
        Resp p = cab("POST", "/api/cabinet/auth/desktop/poll", pb, null);
        if (p.json != null && "done".equals(p.json.optString("status"))) {
            synchronized (this) {
                if (!authPolling) return true;
                authPolling = false;
            }
            sessionRevoked = false;
            accessToken = p.json.optString("access_token");
            store.saveRefresh(p.json.optString("refresh_token"));
            loadAccount();
            sendAuth(null);
            return true;
        } else if (p.status == 404) {
            synchronized (this) {
                if (!authPolling) return true;
                authPolling = false;
            }
            JSONObject extra = new JSONObject();
            extra.put("authError", "Сессия входа истекла, попробуй ещё раз");
            sendAuth(extra);
            return true;
        }
        return false;
    }

    /** Браузер вернул в приложение после входа (drebol://auth/done):
     *  забираем сессию сразу, не дожидаясь очередного опроса. */
    void authReturnFromBrowser() {
        String pollId = authPollId;
        if (!authPolling || pollId == null) return;
        io.execute(() -> {
            for (int i = 0; i < 10 && authPolling; i++) {
                try { if (pollAuthOnce(pollId)) return; }
                catch (Exception ignored) {}
                try { Thread.sleep(1000); } catch (InterruptedException e) { return; }
            }
        });
    }

    void logout() throws Exception {
        disconnect();
        String refresh = store.readRefresh();
        try {
            JSONObject b = new JSONObject();
            b.put("refresh_token", refresh);
            cab("POST", "/api/cabinet/auth/logout", b, null);
        } catch (Exception ignored) {}
        clearSessionState();
        store.remove("subUrl");
        sendAuth(null);
    }

    // ---------- подписка ----------
    static final class SubResult {
        Object config; // JSONObject (SFA) или JSONArray (Happ)
        Double intervalHours;
    }

    static String mirrorSubUrl(String url) {
        try {
            URL u = new URL(url);
            String host = u.getHost();
            if (host.equals("sub.drbl.tech") || host.equals("key.drbl.tech")) {
                return MIRROR + "/mirror-sub" + u.getPath()
                        + (u.getQuery() != null ? "?" + u.getQuery() : "");
            }
        } catch (Exception ignored) {}
        return null;
    }

    SubResult fetchSubscription(String url, String ua) throws Exception {
        Map<String, String> h = new LinkedHashMap<>();
        h.put("User-Agent", ua);
        h.put("x-hwid", store.hwid());
        h.put("x-device-os", "Android");
        h.put("x-ver-os", Build.VERSION.RELEASE);
        h.put("x-device-model", deviceName());
        Resp r;
        try {
            r = http("GET", url, null, null, h);
        } catch (Exception e) {
            String m = mirrorSubUrl(url);
            if (m == null) throw e;
            r = http("GET", m, null, null, h);
        }
        if (r.status != 200) throw new Exception("Панель ответила " + r.status);
        SubResult out = new SubResult();
        String body = r.body.trim();
        if (body.startsWith("[")) out.config = new JSONArray(body);
        else out.config = new JSONObject(body);
        for (Map.Entry<String, List<String>> e : r.headers.entrySet()) {
            if (e.getKey() != null && e.getKey().equalsIgnoreCase("profile-update-interval")
                    && !e.getValue().isEmpty()) {
                try {
                    double hours = Double.parseDouble(e.getValue().get(0));
                    if (hours > 0) out.intervalHours = hours;
                } catch (Exception ignored) {}
            }
        }
        return out;
    }

    void applySubscription(String url) throws Exception {
        Future<SubResult> sfaF = io.submit(() ->
                fetchSubscription(url, "SFA/1.11.0 (Drebol VPN Android)"));
        Future<SubResult> happF = io.submit(() -> {
            try { return fetchSubscription(url, "Happ/2.0 (Drebol VPN Android)"); }
            catch (Exception e) { return null; }
        });
        SubResult r = sfaF.get(40, TimeUnit.SECONDS);
        SubResult xr = happF.get(40, TimeUnit.SECONDS);
        if (!(r.config instanceof JSONObject)) {
            throw new Exception("Подписка отдала не sing-box конфиг. Проверь ссылку.");
        }
        JSONObject prevConfig = config;
        Map<String, JSONArray> prevXray = new LinkedHashMap<>(xrayProfiles);
        List<String> prevDirect = directSuffixes, prevBlock = blockSuffixes;
        JSONArray prevServers = servers;
        Double prevInterval = subUpdateIntervalHours;
        try {
            config = (JSONObject) r.config;
            subUpdateIntervalHours = r.intervalHours;
            scheduleSubAutoUpdate();
            xrayProfiles.clear();
            directSuffixes = null;
            blockSuffixes = null;
            if (xr != null && xr.config instanceof JSONArray) {
                try { parseXraySubscription((JSONArray) xr.config); } catch (Exception ignored) {}
            }
            servers = mergeServers(parseServers(config));
        } catch (Exception e) {
            // Ошибка обновления не ломает сохранённый конфиг.
            config = prevConfig; xrayProfiles.clear(); xrayProfiles.putAll(prevXray);
            directSuffixes = prevDirect; blockSuffixes = prevBlock;
            servers = prevServers; subUpdateIntervalHours = prevInterval;
            throw e;
        }
        store.putString("serversCache", servers.toString());
        // Полный кэш на диск: sing-box + CDN-профили -2 + роутинг +
        // список серверов. Подключение после рестарта не требует
        // доступа к подписке вообще, все страны и Автовыбор из кэша.
        try {
            store.putString("configCache", config.toString());
            JSONObject bundle = new JSONObject();
            bundle.put("config", config);
            JSONObject xp = new JSONObject();
            for (Map.Entry<String, JSONArray> e : xrayProfiles.entrySet()) {
                xp.put(e.getKey(), e.getValue());
            }
            bundle.put("xrayProfiles", xp);
            bundle.put("directSuffixes", directSuffixes == null
                    ? JSONObject.NULL : new JSONArray(directSuffixes));
            bundle.put("blockSuffixes", blockSuffixes == null
                    ? JSONObject.NULL : new JSONArray(blockSuffixes));
            bundle.put("servers", servers);
            bundle.put("savedAt", System.currentTimeMillis());
            store.putString("configBundleCache", bundle.toString());
        } catch (Exception ignored) {}
        lastSubRefreshAt = System.currentTimeMillis();
    }

    JSONArray parseServers(JSONObject cfg) throws Exception {
        JSONArray out = new JSONArray();
        JSONArray outs = cfg.optJSONArray("outbounds");
        if (outs == null) return out;
        Set<String> skip = new HashSet<>();
        Collections.addAll(skip, "selector", "direct", "block", "dns");
        for (int i = 0; i < outs.length(); i++) {
            JSONObject o = outs.getJSONObject(i);
            String tag = o.optString("tag");
            String type = o.optString("type");
            if (tag.isEmpty() || skip.contains(type)) continue;
            JSONObject s = new JSONObject();
            s.put("tag", tag);
            s.put("type", tag.contains("Автовыбор") ? "авто" : type);
            s.put("host", o.has("server") ? o.optString("server") : JSONObject.NULL);
            s.put("port", o.has("server_port") ? o.optInt("server_port") : JSONObject.NULL);
            JSONObject tr = o.optJSONObject("transport");
            s.put("transport", tr == null ? JSONObject.NULL : tr.optString("type"));
            out.put(s);
        }
        return out;
    }

    void parseXraySubscription(JSONArray profiles) throws Exception {
        for (int i = 0; i < profiles.length(); i++) {
            JSONObject prof = profiles.getJSONObject(i);
            String tag = prof.optString("remarks");
            if (tag.isEmpty()) continue;
            JSONArray outs = prof.optJSONArray("outbounds");
            if (outs == null) continue;
            boolean isCdn = false;
            for (int j = 0; j < outs.length(); j++) {
                JSONObject ss = outs.getJSONObject(j).optJSONObject("streamSettings");
                if (ss != null && "xhttp".equals(ss.optString("network"))) isCdn = true;
            }
            if (isCdn) xrayProfiles.put(tag, outs);
            JSONObject routing = prof.optJSONObject("routing");
            if (directSuffixes == null && routing != null && routing.has("rules")) {
                Set<String> direct = new HashSet<>();
                Collections.addAll(direct, "ru", "su", "xn--p1ai", "moscow", "tatar");
                Set<String> block = new HashSet<>();
                JSONArray rules = routing.getJSONArray("rules");
                for (int j = 0; j < rules.length(); j++) {
                    JSONObject rule = rules.getJSONObject(j);
                    JSONArray domains = rule.optJSONArray("domain");
                    if (domains == null) continue;
                    for (int k = 0; k < domains.length(); k++) {
                        String d = domains.optString(k);
                        if (d.startsWith("domain:")) {
                            ("block".equals(rule.optString("outboundTag")) ? block : direct)
                                    .add(d.substring(7));
                        }
                    }
                }
                directSuffixes = new ArrayList<>(direct);
                blockSuffixes = new ArrayList<>(block);
            }
        }
    }

    JSONArray mergeServers(JSONArray singServers) throws Exception {
        Map<String, JSONObject> byTag = new LinkedHashMap<>();
        for (int i = 0; i < singServers.length(); i++) {
            JSONObject s = singServers.getJSONObject(i);
            byTag.put(s.optString("tag"), s);
        }
        for (Map.Entry<String, JSONArray> e : xrayProfiles.entrySet()) {
            if (byTag.containsKey(e.getKey())) continue;
            String addr = null; int port = 443;
            JSONArray outs = e.getValue();
            for (int j = 0; j < outs.length(); j++) {
                JSONObject o = outs.getJSONObject(j);
                if (!"vless".equals(o.optString("protocol"))) continue;
                JSONObject st = o.optJSONObject("settings");
                if (st == null) continue;
                JSONArray vnext = st.optJSONArray("vnext");
                if (vnext != null && vnext.length() > 0) {
                    addr = vnext.getJSONObject(0).optString("address");
                    port = vnext.getJSONObject(0).optInt("port", 443);
                } else {
                    addr = st.optString("address");
                    port = st.optInt("port", 443);
                }
            }
            JSONObject s = new JSONObject();
            s.put("tag", e.getKey());
            s.put("type", "cdn");
            s.put("host", addr == null ? JSONObject.NULL : addr);
            s.put("port", port);
            s.put("transport", "xhttp");
            byTag.put(e.getKey(), s);
        }
        List<JSONObject> list = new ArrayList<>(byTag.values());
        list.sort(Comparator
                .comparingInt((JSONObject s) -> orderOf(s.optString("tag")))
                .thenComparingInt(s -> numOf(s.optString("tag"))));
        JSONArray out = new JSONArray();
        for (JSONObject s : list) out.put(s);
        return out;
    }

    static int orderOf(String t) {
        if (t.contains("Автовыбор")) return 0;
        if (t.contains("Финляндия")) return 10;
        if (t.contains("Германия")) return 20;
        if (t.contains("Франция")) return 30;
        return 40;
    }
    static int numOf(String t) {
        java.util.regex.Matcher m = java.util.regex.Pattern.compile("-\\s*(\\d)").matcher(t);
        return m.find() ? Integer.parseInt(m.group(1)) : 0;
    }

    void scheduleSubAutoUpdate() {
        if (subUpdateThread != null) { subUpdateThread.interrupt(); subUpdateThread = null; }
        if (subUpdateIntervalHours == null) return;
        long ms = Math.max(5 * 60 * 1000L, (long) (subUpdateIntervalHours * 3600 * 1000));
        subUpdateThread = new Thread(() -> {
            while (!Thread.currentThread().isInterrupted()) {
                try { Thread.sleep(ms); } catch (InterruptedException e) { return; }
                try { refreshSubscription(); sendAuth(null); } catch (Exception ignored) {}
            }
        });
        subUpdateThread.setDaemon(true);
        subUpdateThread.start();
    }

    JSONObject loadSubscription(String url) throws Exception {
        String clean = url == null ? "" : url.trim();
        if (!clean.matches("^https://(sub|key)\\.drbl\\.tech/.*")) {
            throw new Exception("Нужна ссылка подписки Drebol: https://sub.drbl.tech/…");
        }
        applySubscription(clean);
        if (servers.length() == 0) throw new Exception("В подписке нет серверов");
        store.putString("subUrl", clean);
        sendStatus();
        JSONObject r = new JSONObject();
        r.put("servers", servers);
        return r;
    }

    JSONObject refreshSubscription() throws Exception {
        if (account != null && store.readRefresh() != null) {
            JSONObject fresh = loadAccount();
            if (fresh == null && config == null) {
                throw new Exception("Сессия завершена — войди заново");
            }
        } else {
            String url = store.getString("subUrl", null);
            if (url == null) throw new Exception("Нет подписки для обновления");
            applySubscription(url);
        }
        if (servers.length() == 0) throw new Exception("В подписке нет серверов");
        // Обновление не трогает живое подключение и не разрывает его
        // при ошибке: новый конфиг применится при следующем подключении.
        return stateJson();
    }

    // ---------- пинг ----------
    Integer tcpPing(String host, int port) {
        long started = System.currentTimeMillis();
        try (Socket sock = new Socket()) {
            sock.connect(new InetSocketAddress(host, port), 5000);
            return (int) (System.currentTimeMillis() - started);
        } catch (Exception e) { return null; }
    }

    JSONObject pingServers() throws Exception {
        Map<String, Future<Integer>> futures = new HashMap<>();
        List<JSONObject> members = new ArrayList<>();
        String autoTag = null;
        for (int i = 0; i < servers.length(); i++) {
            JSONObject s = servers.getJSONObject(i);
            String tag = s.optString("tag");
            if (tag.contains("Автовыбор")) { autoTag = tag; continue; }
            if (!s.isNull("host")) members.add(s);
            final JSONObject fs = s;
            futures.put(tag, io.submit(() -> {
                if (fs.isNull("host")) return null;
                int port = "hysteria2".equals(fs.optString("type"))
                        ? 443 : fs.optInt("port", 443);
                return tcpPing(fs.optString("host"), port);
            }));
        }
        JSONObject results = new JSONObject();
        Integer best = null;
        for (Map.Entry<String, Future<Integer>> e : futures.entrySet()) {
            Integer ms = null;
            try { ms = e.getValue().get(6, TimeUnit.SECONDS); } catch (Exception ignored) {}
            results.put(e.getKey(), ms == null ? JSONObject.NULL : ms);
            if (ms != null && (best == null || ms < best)) best = ms;
        }
        if (autoTag != null) results.put(autoTag, best == null ? JSONObject.NULL : best);
        return results;
    }

    // ---------- конфиг запуска ----------
    File rulesDir() {
        File dir = new File(ctx.getFilesDir(), "rules");
        dir.mkdirs();
        for (String name : new String[]{"geosite-category-ru.srs", "geoip-ru.srs"}) {
            File dest = new File(dir, name);
            if (dest.exists() && dest.length() > 0) continue;
            try (InputStream in = ctx.getAssets().open("rules/" + name);
                 OutputStream out = new FileOutputStream(dest)) {
                byte[] buf = new byte[16384]; int n;
                while ((n = in.read(buf)) > 0) out.write(buf, 0, n);
            } catch (Exception e) {
                Log.e(TAG, "rule-set copy failed: " + name, e);
            }
        }
        return dir;
    }

    JSONObject buildRunConfig(String tag, boolean ruDirect) throws Exception {
        JSONObject c = new JSONObject(config.toString());
        // TUN-вход Android: fd даст VpnService через libbox PlatformInterface.
        JSONArray inbounds = new JSONArray();
        JSONObject tun = new JSONObject();
        tun.put("type", "tun");
        tun.put("tag", "tun-in");
        tun.put("address", new JSONArray().put("172.19.0.1/30").put("fdfe:dcba:9876::1/126"));
        tun.put("mtu", 9000);
        tun.put("auto_route", true);
        tun.put("strict_route", true);
        tun.put("stack", "gvisor");
        inbounds.put(tun);
        c.put("inbounds", inbounds);

        JSONArray outs = c.optJSONArray("outbounds");
        if (outs == null) outs = new JSONArray();
        List<String> real = new ArrayList<>();
        for (int i = 0; i < outs.length(); i++) {
            JSONObject o = outs.getJSONObject(i);
            String type = o.optString("type");
            if (type.equals("vless") || type.equals("hysteria2")) real.add(o.optString("tag"));
        }
        JSONArray newOuts = new JSONArray();
        JSONObject selector = null;
        for (int i = 0; i < outs.length(); i++) {
            JSONObject o = outs.getJSONObject(i);
            if (o.optString("tag").contains("Автовыбор")) {
                JSONObject auto = new JSONObject();
                auto.put("type", "urltest");
                auto.put("tag", o.optString("tag"));
                auto.put("outbounds", new JSONArray(real));
                auto.put("url", "https://www.gstatic.com/generate_204");
                auto.put("interval", "3m");
                auto.put("tolerance", 50);
                newOuts.put(auto);
            } else {
                newOuts.put(o);
                if ("selector".equals(o.optString("type"))) selector = o;
            }
        }
        boolean isCdn = xrayProfiles.containsKey(tag);
        JSONObject cdn = new JSONObject();
        cdn.put("type", "socks");
        cdn.put("tag", "cdn-xray");
        cdn.put("server", "127.0.0.1");
        cdn.put("server_port", XRAY_PORT);
        cdn.put("version", "5");
        newOuts.put(cdn);
        boolean hasBlock = false;
        for (int i = 0; i < newOuts.length(); i++) {
            if ("block".equals(newOuts.getJSONObject(i).optString("tag"))) hasBlock = true;
        }
        if (!hasBlock) {
            JSONObject block = new JSONObject();
            block.put("type", "block");
            block.put("tag", "block");
            newOuts.put(block);
        }
        if (selector != null) {
            JSONArray selOuts = selector.optJSONArray("outbounds");
            if (selOuts == null) selOuts = new JSONArray();
            boolean hasCdn = false;
            for (int i = 0; i < selOuts.length(); i++) {
                if ("cdn-xray".equals(selOuts.optString(i))) hasCdn = true;
            }
            if (!hasCdn) selOuts.put("cdn-xray");
            selector.put("outbounds", selOuts);
            selector.put("default", isCdn ? "cdn-xray" : tag);
        }
        c.put("outbounds", newOuts);

        List<String> direct = directSuffixes != null ? directSuffixes
                : java.util.Arrays.asList("ru", "su", "xn--p1ai", "moscow", "tatar");
        List<String> block = blockSuffixes != null ? blockSuffixes : Collections.emptyList();

        JSONObject route = c.optJSONObject("route");
        if (route == null) route = new JSONObject();
        route.put("auto_detect_interface", true);
        File rd = rulesDir();
        JSONArray ruleSet = new JSONArray();
        ruleSet.put(new JSONObject()
                .put("tag", "geosite-category-ru").put("type", "local")
                .put("format", "binary")
                .put("path", new File(rd, "geosite-category-ru.srs").getAbsolutePath()));
        ruleSet.put(new JSONObject()
                .put("tag", "geoip-ru").put("type", "local")
                .put("format", "binary")
                .put("path", new File(rd, "geoip-ru.srs").getAbsolutePath()));
        route.put("rule_set", ruleSet);
        JSONArray rules = new JSONArray();
        rules.put(new JSONObject().put("action", "sniff"));
        rules.put(new JSONObject().put("action", "hijack-dns").put("protocol", "dns"));
        rules.put(new JSONObject().put("ip_is_private", true).put("outbound", "direct"));
        if (!block.isEmpty()) {
            rules.put(new JSONObject()
                    .put("domain_suffix", new JSONArray(block)).put("outbound", "block"));
        }
        if (ruDirect) {
            rules.put(new JSONObject()
                    .put("domain_suffix", new JSONArray(direct)).put("outbound", "direct"));
            rules.put(new JSONObject()
                    .put("rule_set", new JSONArray().put("geosite-category-ru").put("geoip-ru"))
                    .put("outbound", "direct"));
        }
        route.put("rules", rules);
        route.put("final", selector != null ? selector.optString("tag")
                : (isCdn ? "cdn-xray" : tag));
        c.put("route", route);

        JSONObject dns = c.optJSONObject("dns");
        if (dns != null) {
            JSONArray dnsServers = dns.optJSONArray("servers");
            if (dnsServers != null) {
                for (int i = 0; i < dnsServers.length(); i++) {
                    JSONObject s = dnsServers.getJSONObject(i);
                    if ("local".equals(s.optString("tag"))) {
                        dnsServers.put(i, new JSONObject()
                                .put("tag", "local").put("type", "local"));
                    }
                }
            }
            if (ruDirect) {
                JSONArray oldRules = dns.optJSONArray("rules");
                JSONArray dnsRules = new JSONArray();
                dnsRules.put(new JSONObject()
                        .put("domain_suffix", new JSONArray(direct)).put("server", "local"));
                dnsRules.put(new JSONObject()
                        .put("rule_set", "geosite-category-ru").put("server", "local"));
                if (oldRules != null) {
                    for (int i = 0; i < oldRules.length(); i++) dnsRules.put(oldRules.get(i));
                }
                dns.put("rules", dnsRules);
            }
            stripDeprecated(dns);
        }

        JSONObject exp = c.optJSONObject("experimental");
        if (exp == null) exp = new JSONObject();
        exp.put("clash_api", new JSONObject()
                .put("external_controller", "127.0.0.1:" + CLASH_PORT));
        exp.put("cache_file", new JSONObject()
                .put("enabled", true)
                .put("path", new File(ctx.getFilesDir(), "cache.db").getAbsolutePath())
                .put("store_fakeip", true));
        c.put("experimental", exp);
        c.put("log", new JSONObject().put("level", "info").put("timestamp", true));
        return c;
    }

    void stripDeprecated(Object o) throws Exception {
        if (o instanceof JSONObject) {
            JSONObject j = (JSONObject) o;
            j.remove("independent_cache");
            JSONArray names = j.names();
            if (names != null) for (int i = 0; i < names.length(); i++) {
                stripDeprecated(j.get(names.getString(i)));
            }
        } else if (o instanceof JSONArray) {
            JSONArray a = (JSONArray) o;
            for (int i = 0; i < a.length(); i++) stripDeprecated(a.get(i));
        }
    }

    JSONObject buildXrayConfig(String tag) throws Exception {
        JSONArray outs = new JSONArray(xrayProfiles.get(tag).toString());
        for (int i = 0; i < outs.length(); i++) {
            JSONObject o = outs.getJSONObject(i);
            JSONObject st = o.optJSONObject("settings");
            if (st == null) continue;
            JSONArray vnext = st.optJSONArray("vnext");
            if (vnext != null && vnext.length() > 0) {
                JSONObject v = vnext.getJSONObject(0);
                JSONObject u = v.getJSONArray("users").getJSONObject(0);
                JSONObject flat = new JSONObject();
                flat.put("address", v.optString("address"));
                flat.put("port", v.optInt("port"));
                flat.put("id", u.optString("id"));
                flat.put("encryption", u.optString("encryption", "none"));
                flat.put("flow", u.optString("flow", ""));
                o.put("settings", flat);
            }
        }
        JSONObject cfg = new JSONObject();
        cfg.put("log", new JSONObject().put("loglevel", "warning"));
        cfg.put("inbounds", new JSONArray().put(new JSONObject()
                .put("tag", "socks-in").put("protocol", "socks")
                .put("listen", "127.0.0.1").put("port", XRAY_PORT)
                .put("settings", new JSONObject().put("udp", true))));
        cfg.put("outbounds", outs);
        return cfg;
    }

    // ---------- xray для CDN -2 ----------
    void startXray(String tag) throws Exception {
        stopXray();
        File bin = new File(ctx.getApplicationInfo().nativeLibraryDir, "libxray.so");
        if (!bin.exists()) throw new Exception("Ядро xray не найдено в приложении");
        File cfgFile = new File(ctx.getFilesDir(), "xray.json");
        writeFile(cfgFile, buildXrayConfig(tag).toString());
        ProcessBuilder pb = new ProcessBuilder(bin.getAbsolutePath(), "run", "-c",
                cfgFile.getAbsolutePath());
        pb.directory(ctx.getFilesDir());
        pb.redirectErrorStream(true);
        xrayProcess = pb.start();
        StringBuilder log = new StringBuilder();
        Thread reader = new Thread(() -> {
            try (BufferedReader r = new BufferedReader(new InputStreamReader(
                    xrayProcess.getInputStream(), StandardCharsets.UTF_8))) {
                String line;
                while ((line = r.readLine()) != null) {
                    synchronized (log) { log.append(line).append('\n'); }
                }
            } catch (Exception ignored) {}
        });
        reader.setDaemon(true);
        reader.start();
        long deadline = System.currentTimeMillis() + 10000;
        while (System.currentTimeMillis() < deadline) {
            try { xrayProcess.exitValue(); break; } catch (IllegalThreadStateException alive) {}
            try (Socket s = new Socket()) {
                s.connect(new InetSocketAddress("127.0.0.1", XRAY_PORT), 300);
                return;
            } catch (Exception ignored) {}
            Thread.sleep(200);
        }
        stopXray();
        String tail;
        synchronized (log) {
            String[] lines = log.toString().replaceAll("\u001B\\[[0-9;]*m", "")
                    .trim().split("\n");
            tail = lines.length == 0 ? "" : lines[lines.length - 1];
        }
        throw new Exception("xray не стартовал. " + tail);
    }

    void stopXray() {
        if (xrayProcess != null) {
            xrayProcess.destroy();
            xrayProcess = null;
        }
    }

    void writeFile(File f, String content) throws Exception {
        try (FileOutputStream out = new FileOutputStream(f)) {
            out.write(content.getBytes(StandardCharsets.UTF_8));
        }
        f.setReadable(false, false);
        f.setReadable(true, true);
        f.setWritable(false, false);
        f.setWritable(true, true);
    }

    // ---------- подключение ----------
    // Конфиг ядер нужен для подключения, а главный экран при старте
    // показывается из снимка раньше, чем фоновое обновление подписки
    // дойдёт до applySubscription. Подключение не должно падать с
    // «сначала загрузи подписку»: дожидаемся автообновления сами.
    boolean loadConfigCache() {
        try {
            JSONObject bundle = store.getJsonObject("configBundleCache");
            if (bundle != null && bundle.has("config")) {
                config = bundle.getJSONObject("config");
                xrayProfiles.clear();
                JSONObject xp = bundle.optJSONObject("xrayProfiles");
                if (xp != null) {
                    JSONArray names = xp.names();
                    if (names != null) for (int i = 0; i < names.length(); i++) {
                        xrayProfiles.put(names.getString(i),
                                xp.getJSONArray(names.getString(i)));
                    }
                }
                directSuffixes = jsonStringList(bundle.optJSONArray("directSuffixes"));
                blockSuffixes = jsonStringList(bundle.optJSONArray("blockSuffixes"));
                JSONArray cachedServers = bundle.optJSONArray("servers");
                servers = cachedServers != null && cachedServers.length() > 0
                        ? cachedServers : mergeServers(parseServers(config));
                return true;
            }
            String cached = store.getString("configCache", null);
            if (cached != null) {
                config = new JSONObject(cached);
                servers = mergeServers(parseServers(config));
                return true;
            }
        } catch (Exception ignored) { config = null; }
        return false;
    }

    static List<String> jsonStringList(JSONArray a) throws Exception {
        if (a == null) return null;
        List<String> out = new ArrayList<>();
        for (int i = 0; i < a.length(); i++) out.add(a.getString(i));
        return out;
    }

    // Подключение НЕ требует доступа к подписке: конфиг хоть раз
    // загружался — страны и Автовыбор из кэша, обновление только фоном.
    boolean restoreCachedState() {
        if (config == null) loadConfigCache();
        if (servers.length() == 0) {
            JSONArray sc = store.getJsonArray("serversCache");
            if (sc != null) servers = sc;
        }
        if (account == null) {
            JSONObject cache = store.getJsonObject("accountCache");
            if (cache != null) account = cache;
        }
        if (account == null && config != null
                && (store.readRefresh() != null
                    || store.getString("subUrl", null) != null)) {
            try {
                account = new JSONObject();
                account.put("user", new JSONObject());
                account.put("subscription", JSONObject.NULL);
                account.put("offlineCache", true);
            } catch (Exception ignored) {}
        }
        return config != null;
    }

    void ensureConfig() throws Exception {
        if (config != null) return;
        if (store.readRefresh() != null
                || store.getString("subUrl", null) != null) {
            restoreCachedState();
        }
        if (config != null) {
            refreshInBackground();
            return;
        }
        Future<?> running = accountRefreshFuture;
        if (running != null) {
            try { running.get(60, TimeUnit.SECONDS); } catch (Exception ignored) {}
        }
        if (config != null) return;
        if (store.readRefresh() != null) {
            try { refreshAccountInBackground().get(60, TimeUnit.SECONDS); }
            catch (Exception ignored) {}
            if (config != null) return;
        }
        String url = store.getString("subUrl", null);
        if (url != null) {
            try { applySubscription(url); } catch (Exception ignored) {}
        }
        if (config == null) {
            throw new Exception("Не удалось загрузить подписку — проверь интернет и попробуй ещё раз");
        }
    }

    JSONObject connect(String tag) throws Exception {
        ensureConfig();
        disconnectInternal(false);
        if (xrayProfiles.containsKey(tag)) startXray(tag);
        JSONObject runCfg = buildRunConfig(tag, store.getBool("ruDirect", true));
        writeFile(new File(ctx.getFilesDir(), "sing-box.json"), runCfg.toString());
        synchronized (vpnLock) {
            vpnRunning = false;
            vpnError = null;
        }
        Intent intent = new Intent(ctx, DrebolVpnService.class);
        intent.setAction(DrebolVpnService.ACTION_START);
        intent.putExtra("tag", tag);
        // Первый запуск: системный диалог разрешения VPN уводит приложение
        // в фон, и startForegroundService из фона на Android 12+ роняет
        // процесс (ForegroundServiceStartNotAllowedException). Ждём, пока
        // приложение снова на переднем плане, с повторами.
        Exception startError = null;
        for (int attempt = 0; attempt < 20; attempt++) {
            try {
                ctx.startForegroundService(intent);
                startError = null;
                break;
            } catch (Exception e) {
                startError = e;
                Thread.sleep(500);
            }
        }
        if (startError != null) {
            stopXray();
            throw new Exception("VPN не стартовал. Открой приложение и нажми «Подключить» ещё раз");
        }
        long deadline = System.currentTimeMillis() + 20000;
        synchronized (vpnLock) {
            while (!vpnRunning && vpnError == null
                    && System.currentTimeMillis() < deadline) {
                vpnLock.wait(500);
            }
        }
        if (!vpnRunning) {
            stopXray();
            throw new Exception(vpnError != null ? vpnError
                    : "VPN не стартовал. Разреши VPN-подключение и попробуй ещё раз");
        }
        connectedTag = tag;
        connectedAt = System.currentTimeMillis();
        startTraffic();
        sendStatus();
        JSONObject r = new JSONObject();
        r.put("connectedTag", connectedTag);
        r.put("connectedAt", connectedAt);
        return r;
    }

    void onVpnStarted() {
        synchronized (vpnLock) {
            vpnRunning = true;
            vpnLock.notifyAll();
        }
    }

    void onVpnError(String message) {
        synchronized (vpnLock) {
            vpnError = message;
            vpnRunning = false;
            vpnLock.notifyAll();
        }
    }

    void onVpnStopped() {
        synchronized (vpnLock) {
            vpnRunning = false;
            vpnLock.notifyAll();
        }
        if (connectedTag != null) {
            connectedTag = null;
            connectedAt = 0;
            stopTraffic();
            stopXray();
            sendStatus();
        }
    }

    void disconnectInternal(boolean notify) {
        stopTraffic();
        Intent intent = new Intent(ctx, DrebolVpnService.class);
        intent.setAction(DrebolVpnService.ACTION_STOP);
        try { ctx.startService(intent); } catch (Exception ignored) {}
        connectedTag = null;
        connectedAt = 0;
        stopXray();
        if (notify) sendStatus();
    }

    JSONObject disconnect() throws Exception {
        disconnectInternal(true);
        JSONObject r = new JSONObject();
        r.put("connectedTag", JSONObject.NULL);
        r.put("connectedAt", JSONObject.NULL);
        return r;
    }

    // ---------- скорость из clash_api ----------
    // Суммарный трафик сессии: clash_api /connections отдаёт
    // downloadTotal/uploadTotal ядра; считаем дельту от подключения.
    // ВАЖНО: http до 127.0.0.1 разрешён только через
    // res/xml/network_security_config.xml (loopback-исключение);
    // без него Android режет cleartext и плашка навсегда нулевая.
    private long[] fetchClashTotals() {
        HttpURLConnection c = null;
        try {
            c = (HttpURLConnection) new URL(
                    "http://127.0.0.1:" + CLASH_PORT + "/connections").openConnection();
            c.setConnectTimeout(3000);
            c.setReadTimeout(3000);
            if (c.getResponseCode() != 200) return null;
            StringBuilder sb = new StringBuilder();
            try (BufferedReader r = new BufferedReader(new InputStreamReader(
                    c.getInputStream(), StandardCharsets.UTF_8))) {
                char[] buf = new char[8192]; int n;
                while ((n = r.read(buf)) > 0) sb.append(buf, 0, n);
            }
            JSONObject j = new JSONObject(sb.toString());
            if (!j.has("uploadTotal") && !j.has("downloadTotal")) return null;
            return new long[]{j.optLong("uploadTotal"), j.optLong("downloadTotal")};
        } catch (Exception e) {
            return null;
        } finally {
            if (c != null) c.disconnect();
        }
    }

    static long[] trafficDelta(long[] baseline, long[] current) {
        if (current == null) return null;
        long[] b = baseline == null ? new long[]{0, 0} : baseline;
        return new long[]{Math.max(0, current[0] - b[0]),
                          Math.max(0, current[1] - b[1])};
    }

    private void emitTraffic(long up, long down) {
        if (connectedTag == null) return;
        try {
            JSONObject out = new JSONObject();
            out.put("up", up);
            out.put("down", down);
            out.put("totalUp", trafficTotalUp);
            out.put("totalDown", trafficTotalDown);
            emit("traffic", out);
        } catch (Exception ignored) {}
    }

    void startTraffic() {
        stopTraffic();
        trafficTotalUp = 0;
        trafficTotalDown = 0;
        trafficOn = true;
        final int gen = ++trafficGeneration;
        lastStreamTrafficAt = System.currentTimeMillis();
        // Сразу честные нули новой сессии, чтобы плашка не показывала
        // цифры прошлого подключения до первой строки /traffic.
        emitTraffic(0, 0);
        trafficTotalsThread = new Thread(() -> {
            long[] baseline = null;
            long[] offset = {0, 0};   // накопленное до рестарта ядра
            long[] prev = null;
            long prevAt = 0;
            boolean logged = false;
            while (trafficOn && gen == trafficGeneration) {
                long[] cur = fetchClashTotals();
                if (cur == null && !logged) {
                    logged = true;
                    Log.w(TAG, "clash_api /connections недоступен, totals ждут ядро");
                }
                if (cur != null && connectedTag != null
                        && gen == trafficGeneration) {
                    if (baseline == null) baseline = cur;
                    // Ядро перезапустилось внутри сессии (reload конфига):
                    // totals пошли назад — фиксируем накопленное в offset
                    // и перебазируемся, а не висим на нуле до старого baseline.
                    if (cur[0] < baseline[0] || cur[1] < baseline[1]) {
                        long[] d = trafficDelta(baseline, prev != null ? prev : cur);
                        if (d != null) { offset[0] += d[0]; offset[1] += d[1]; }
                        baseline = cur;
                        prev = null;
                    }
                    long[] d = trafficDelta(baseline, cur);
                    if (d != null) {
                        trafficTotalUp = offset[0] + d[0];
                        trafficTotalDown = offset[1] + d[1];
                    }
                    // Фолбэк: стрим /traffic молчит >2,5 c — скорость честно
                    // считаем из дельты totals за прошедшее время и сами
                    // обновляем плашку раз в секунду.
                    long now = System.currentTimeMillis();
                    if (prev != null && now - lastStreamTrafficAt > 2500
                            && now > prevAt) {
                        long dt = now - prevAt;
                        long up = Math.max(0, cur[0] - prev[0]) * 1000 / dt;
                        long down = Math.max(0, cur[1] - prev[1]) * 1000 / dt;
                        emitTraffic(up, down);
                    }
                    prev = cur;
                    prevAt = now;
                }
                try { Thread.sleep(1000); }
                catch (InterruptedException e) { return; }
            }
        }, "drebol-traffic-totals");
        trafficTotalsThread.setDaemon(true);
        trafficTotalsThread.start();
        trafficThread = new Thread(() -> {
            boolean logged = false;
            while (trafficOn && gen == trafficGeneration) {
                HttpURLConnection c = null;
                try {
                    c = (HttpURLConnection) new URL(
                            "http://127.0.0.1:" + CLASH_PORT + "/traffic").openConnection();
                    trafficConn = c;
                    c.setConnectTimeout(3000);
                    // clash шлёт строку раз в секунду; 5 c тишины = стрим
                    // завис, переподключаемся, а не висим на нулях вечно
                    // (раньше readTimeout=0 — бесконечное ожидание).
                    c.setReadTimeout(5000);
                    if (c.getResponseCode() != 200) {
                        throw new Exception("clash_api /traffic HTTP "
                                + c.getResponseCode());
                    }
                    try (BufferedReader r = new BufferedReader(new InputStreamReader(
                            c.getInputStream(), StandardCharsets.UTF_8))) {
                        String line;
                        while (trafficOn && gen == trafficGeneration
                                && (line = r.readLine()) != null) {
                            try {
                                JSONObject t = new JSONObject(line);
                                if (gen == trafficGeneration) {
                                    lastStreamTrafficAt = System.currentTimeMillis();
                                    emitTraffic(t.optLong("up"), t.optLong("down"));
                                }
                            } catch (Exception ignored) {}
                        }
                    }
                } catch (Exception e) {
                    if (!logged && gen == trafficGeneration) {
                        logged = true;
                        Log.w(TAG, "clash_api /traffic недоступен: " + e);
                    }
                } finally {
                    if (trafficConn == c) trafficConn = null;
                    if (c != null) c.disconnect();
                }
                try { Thread.sleep(1000); } catch (InterruptedException e) { return; }
            }
        }, "drebol-traffic");
        trafficThread.setDaemon(true);
        trafficThread.start();
    }

    void stopTraffic() {
        trafficOn = false;
        trafficGeneration++;
        HttpURLConnection c = trafficConn;
        trafficConn = null;
        if (c != null) c.disconnect();   // разблокировать readLine стрима
        if (trafficThread != null) {
            trafficThread.interrupt();
            trafficThread = null;
        }
        if (trafficTotalsThread != null) {
            trafficTotalsThread.interrupt();
            trafficTotalsThread = null;
        }
    }

    // ---------- настройки и обновления ----------
    JSONObject setSetting(String key, boolean value) throws Exception {
        if (!key.equals("ruDirect") && !key.equals("autoUpdateCheck")) {
            throw new Exception("Неизвестная настройка");
        }
        store.putBool(key, value);
        if (key.equals("ruDirect") && connectedTag != null) connect(connectedTag);
        JSONObject p = prefs();
        p.put("connectedTag", connectedTag == null ? JSONObject.NULL : connectedTag);
        p.put("connectedAt", connectedAt == 0 ? JSONObject.NULL : connectedAt);
        return p;
    }

    static int cmpVersion(String a, String b) {
        String[] pa = a.split("\\."), pb = b.split("\\.");
        for (int i = 0; i < 3; i++) {
            int x = i < pa.length ? parseIntSafe(pa[i]) : 0;
            int y = i < pb.length ? parseIntSafe(pb[i]) : 0;
            if (x != y) return x - y;
        }
        return 0;
    }
    static int parseIntSafe(String s) {
        try { return Integer.parseInt(s.replaceAll("[^0-9]", "")); }
        catch (Exception e) { return 0; }
    }

    JSONObject checkUpdate() throws Exception {
        Resp r = http("GET", "https://app.drebol.tech/version.json", null, null,
                Collections.singletonMap("User-Agent", "Drebol VPN Android"));
        if (r.status != 200 || r.json == null) {
            throw new Exception("Сервер обновлений ответил " + r.status);
        }
        JSONObject android = r.json.optJSONObject("android");
        JSONObject out = new JSONObject();
        out.put("current", VERSION);
        out.put("arch", "android");
        if (android == null) {
            out.put("latest", JSONObject.NULL);
            out.put("available", false);
            out.put("url", JSONObject.NULL);
            out.put("size", JSONObject.NULL);
            out.put("notes", "");
            return out;
        }
        String latest = android.optString("version");
        out.put("latest", latest);
        out.put("available", !latest.isEmpty() && cmpVersion(latest, VERSION) > 0);
        out.put("url", android.optString("url"));
        out.put("size", android.optLong("size"));
        out.put("notes", android.optString("notes", ""));
        return out;
    }

    JSONObject downloadUpdate() throws Exception {
        JSONObject u = checkUpdate();
        if (!u.optBoolean("available") || u.optString("url").isEmpty()) {
            throw new Exception("Новой версии нет");
        }
        Intent intent = new Intent(Intent.ACTION_VIEW, Uri.parse(u.optString("url")));
        intent.addFlags(Intent.FLAG_ACTIVITY_NEW_TASK);
        ctx.startActivity(intent);
        JSONObject r = new JSONObject();
        r.put("downloaded", u.optString("url"));
        r.put("version", u.optString("latest"));
        return r;
    }

    void openLink(String name) {
        Map<String, String> links = new HashMap<>();
        links.put("bot", "https://t.me/drebolvpn_bot");
        links.put("support", "https://t.me/drebolvpn_supbot");
        links.put("cabinet", "https://cab.drebol.tech");
        links.put("site", "https://drebol.tech");
        String url = links.get(name);
        if (url == null) return;
        Intent intent = new Intent(Intent.ACTION_VIEW, Uri.parse(url));
        intent.addFlags(Intent.FLAG_ACTIVITY_NEW_TASK);
        ctx.startActivity(intent);
    }

    void maybeAutoCheckUpdate() {
        if (!store.getBool("autoUpdateCheck", true)) return;
        io.execute(() -> {
            try {
                Thread.sleep(6000);
                JSONObject u = checkUpdate();
                if (u.optBoolean("available")) emit("update", u);
            } catch (Exception ignored) {}
        });
    }
}
