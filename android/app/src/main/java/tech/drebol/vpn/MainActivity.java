package tech.drebol.vpn;

import android.app.Activity;
import android.content.Intent;
import android.graphics.Color;
import android.net.VpnService;
import android.os.Build;
import android.os.Bundle;
import android.view.View;
import android.view.Window;
import android.webkit.JavascriptInterface;
import android.webkit.WebChromeClient;
import android.webkit.WebResourceRequest;
import android.webkit.WebSettings;
import android.webkit.WebView;
import android.webkit.WebViewClient;

import org.json.JSONObject;

import java.util.concurrent.CountDownLatch;
import java.util.concurrent.TimeUnit;

/**
 * Интерфейс — тот же премиальный экран, что в Mac-клиенте (WebView),
 * мост window.drebol повторяет preload.js. Нативная часть — Core.
 */
public class MainActivity extends Activity {
    private WebView webView;
    private Core core;
    private CountDownLatch vpnPermissionLatch;
    private volatile boolean vpnPermissionGranted;

    @Override
    protected void onCreate(Bundle savedInstanceState) {
        super.onCreate(savedInstanceState);
        core = Core.instance != null ? Core.instance : new Core(this);

        Window window = getWindow();
        window.setStatusBarColor(Color.parseColor("#1a1a1a"));
        window.setNavigationBarColor(Color.parseColor("#1a1a1a"));

        webView = new WebView(this);
        webView.setBackgroundColor(Color.parseColor("#1a1a1a"));
        WebSettings settings = webView.getSettings();
        settings.setJavaScriptEnabled(true);
        settings.setDomStorageEnabled(true);
        settings.setAllowFileAccess(true);
        settings.setMediaPlaybackRequiresUserGesture(false);
        webView.setWebChromeClient(new WebChromeClient());
        webView.setWebViewClient(new WebViewClient() {
            @Override
            public boolean shouldOverrideUrlLoading(WebView view, WebResourceRequest request) {
                String url = request.getUrl().toString();
                if (url.startsWith("file:///android_asset/")) return false;
                Intent intent = new Intent(Intent.ACTION_VIEW, request.getUrl());
                intent.addFlags(Intent.FLAG_ACTIVITY_NEW_TASK);
                startActivity(intent);
                return true;
            }

            @Override
            public boolean onRenderProcessGone(WebView view,
                    android.webkit.RenderProcessGoneDetail detail) {
                // Рендерер WebView умер — пересоздаём экран, туннель не трогаем.
                recreate();
                return true;
            }
        });
        webView.addJavascriptInterface(new Bridge(), "AndroidBridge");
        setContentView(webView);

        myListener = (name, data) -> runOnUiThread(() -> {
            if (webView == null) return;
            webView.evaluateJavascript("window.__event && window.__event("
                    + JSONObject.quote(name) + "," + JSONObject.quote(data.toString()) + ")",
                    null);
        });
        core.listener = myListener;

        webView.loadUrl("file:///android_asset/www/index.html");
        handleAuthReturn(getIntent());
    }

    @Override
    protected void onNewIntent(Intent intent) {
        super.onNewIntent(intent);
        setIntent(intent);
        handleAuthReturn(intent);
    }

    /** Возврат из браузера после входа: drebol://auth/done */
    private void handleAuthReturn(Intent intent) {
        if (intent == null || intent.getData() == null) return;
        if ("drebol".equals(intent.getData().getScheme())
                && "auth".equals(intent.getData().getHost()) && core != null) {
            core.authReturnFromBrowser();
        }
    }

    @Override
    protected void onResume() {
        super.onResume();
        // Вернулись из фона — подписку автообновить, VPN не трогаем.
        if (core != null) core.onForeground();
    }

    @Override
    public void onBackPressed() {
        // «Назад» из настроек — на главный экран; с главного — в фон,
        // приложение и VPN продолжают жить (как крестик на Mac).
        if (webView == null) { moveTaskToBack(true); return; }
        webView.evaluateJavascript("window.__back ? window.__back() : false", value -> {
            if (!"true".equals(value)) moveTaskToBack(true);
        });
    }

    private Core.Listener myListener;

    @Override
    protected void onDestroy() {
        if (core != null && core.listener == myListener) core.listener = null;
        if (webView != null) {
            webView.destroy();
            webView = null;
        }
        super.onDestroy();
    }

    @Override
    protected void onActivityResult(int requestCode, int resultCode, Intent data) {
        super.onActivityResult(requestCode, resultCode, data);
        if (requestCode == 1001) {
            vpnPermissionGranted = resultCode == RESULT_OK;
            CountDownLatch latch = vpnPermissionLatch;
            if (latch != null) latch.countDown();
        }
    }

    /** Разрешение Android на VPN: системный диалог, ждём ответ. */
    boolean ensureVpnPermission() throws Exception {
        // Уведомление о подключении на Android 13+ требует разрешения,
        // спрашиваем до диалога VPN, чтобы диалоги не спорили.
        if (Build.VERSION.SDK_INT >= 33
                && checkSelfPermission(android.Manifest.permission.POST_NOTIFICATIONS)
                        != android.content.pm.PackageManager.PERMISSION_GRANTED) {
            runOnUiThread(() -> requestPermissions(
                    new String[]{android.Manifest.permission.POST_NOTIFICATIONS}, 1002));
        }
        Intent prepare = VpnService.prepare(this);
        if (prepare == null) return true;
        vpnPermissionLatch = new CountDownLatch(1);
        vpnPermissionGranted = false;
        runOnUiThread(() -> startActivityForResult(prepare, 1001));
        boolean answered = vpnPermissionLatch.await(120, TimeUnit.SECONDS);
        return answered && vpnPermissionGranted;
    }

    public final class Bridge {
        @JavascriptInterface
        public void call(String method, String argJson, int id) {
            core.io.execute(() -> {
                JSONObject response = new JSONObject();
                try {
                    Object arg = null;
                    if (argJson != null && !"null".equals(argJson)) {
                        arg = argJson.startsWith("{")
                                ? new JSONObject(argJson)
                                : new org.json.JSONTokener(argJson).nextValue();
                    }
                    Object result = dispatch(method, arg);
                    response.put("ok", true);
                    response.put("result", result == null ? JSONObject.NULL : result);
                } catch (Throwable e) {
                    try {
                        response.put("ok", false);
                        String msg = e.getMessage();
                        response.put("error", msg == null ? e.toString() : msg);
                    } catch (Exception ignored) {}
                }
                final String payload = response.toString();
                runOnUiThread(() -> {
                    if (webView != null) {
                        webView.evaluateJavascript("window.__cb && window.__cb(" + id + ","
                                + JSONObject.quote(payload) + ")", null);
                    }
                });
            });
        }

        private Object dispatch(String method, Object arg) throws Exception {
            switch (method) {
                case "authState": return core.authState();
                case "authStart": return core.authStart(arg == null ? "" : arg.toString());
                case "authCancel": core.authCancel(); return ok();
                case "logout": core.logout(); return ok();
                case "loadSubscription": return core.loadSubscription(String.valueOf(arg));
                case "refreshSubscription": return core.refreshSubscription();
                case "pingServers": return core.pingServers();
                case "connect":
                    if (!ensureVpnPermission()) {
                        throw new Exception("Android не разрешил VPN-подключение. "
                                + "Нажми «Подключить» и подтверди запрос системы");
                    }
                    return core.connect(String.valueOf(arg));
                case "disconnect": return core.disconnect();
                case "state": return core.stateJson();
                case "savedUrl": {
                    String url = core.store.getString("subUrl", "");
                    return url == null ? "" : url;
                }
                case "getSettings": return core.prefs();
                case "setSetting": {
                    JSONObject a = (JSONObject) arg;
                    return core.setSetting(a.optString("key"), a.optBoolean("value"));
                }
                case "checkUpdate": return core.checkUpdate();
                case "downloadUpdate": return core.downloadUpdate();
                case "openLink": core.openLink(String.valueOf(arg)); return ok();
                default: throw new Exception("Неизвестный метод: " + method);
            }
        }

        private JSONObject ok() throws Exception {
            JSONObject r = new JSONObject();
            r.put("ok", true);
            return r;
        }
    }
}
