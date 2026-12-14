package de.aerobot.rebalancer;

import android.annotation.SuppressLint;
import android.app.Activity;
import android.content.Context;
import android.content.MutableContextWrapper;
import android.os.Handler;
import android.os.Looper;
import android.util.Log;
import android.view.ViewGroup;
import android.view.ViewParent;
import android.view.WindowManager;
import android.webkit.ConsoleMessage;
import android.webkit.RenderProcessGoneDetail;
import android.webkit.WebChromeClient;
import android.webkit.WebResourceRequest;
import android.webkit.WebResourceResponse;
import android.webkit.WebSettings;
import android.webkit.WebView;
import android.webkit.WebViewClient;
import android.widget.FrameLayout;

import org.json.JSONObject;

/**
 * Owns the one WebView that runs the bot (engine and screens). The background service keeps it alive while the
 * bot runs; the activity only shows it. Main thread only, except where noted.
 */
final class EngineHost {
    static final String TAG = "AeroBot";
    private static final String START_URL = Assets.ORIGIN + "/index.html";
    private static EngineHost instance;

    interface BackResult {
        void done(boolean handled);
    }

    private final Context app;
    private final Handler main = new Handler(Looper.getMainLooper());
    private final Storage storage;
    private final KeyVault vault;
    private MutableContextWrapper context;
    private WebView webView;
    private volatile Activity activity;
    private volatile boolean secure;

    static synchronized EngineHost get(Context context) {
        if (instance == null) instance = new EngineHost(context.getApplicationContext());
        return instance;
    }

    private EngineHost(Context app) {
        this.app = app;
        storage = new Storage(app);
        vault = new KeyVault(app);
    }

    Context app() {
        return app;
    }

    Storage storage() {
        return storage;
    }

    KeyVault vault() {
        return vault;
    }

    /** The visible activity, or null (any thread). */
    Activity activity() {
        return activity;
    }

    /** Creates and loads the page if it does not exist. */
    @SuppressLint({"SetJavaScriptEnabled", "JavascriptInterface"})
    WebView ensure() {
        if (webView != null) return webView;
        Activity visible = activity;
        context = new MutableContextWrapper(visible != null ? visible : app);
        WebView view = new PrivateWebView(context);
        WebSettings settings = view.getSettings();
        settings.setJavaScriptEnabled(true);
        settings.setDomStorageEnabled(false);
        settings.setAllowFileAccess(false);
        settings.setAllowContentAccess(false);
        settings.setGeolocationEnabled(false);
        settings.setSupportMultipleWindows(false);
        settings.setJavaScriptCanOpenWindowsAutomatically(false);
        settings.setMixedContentMode(WebSettings.MIXED_CONTENT_NEVER_ALLOW);
        // the page is our own and loads nothing from the internet
        settings.setSafeBrowsingEnabled(false);
        // keep the page working while it is not visible (screen off, app closed)
        view.setRendererPriorityPolicy(WebView.RENDERER_PRIORITY_IMPORTANT, false);
        view.setBackgroundColor(0xFF0E1015);
        view.setWebViewClient(new Client());
        view.setWebChromeClient(new WebChromeClient() {
            @Override
            public boolean onConsoleMessage(ConsoleMessage message) {
                if (message.messageLevel() == ConsoleMessage.MessageLevel.ERROR) {
                    Log.w(TAG, message.message() + " (" + message.sourceId() + ":" + message.lineNumber() + ")");
                }
                return true;
            }
        });
        view.addJavascriptInterface(new NativeBridge(this), "AeroNative");
        view.resumeTimers();
        view.loadUrl(START_URL);
        webView = view;
        return view;
    }

    void attach(Activity activity, ViewGroup parent) {
        this.activity = activity;
        WebView view = ensure();
        context.setBaseContext(activity);
        ViewParent old = view.getParent();
        if (old instanceof ViewGroup) ((ViewGroup) old).removeView(view);
        parent.addView(view, new FrameLayout.LayoutParams(
                FrameLayout.LayoutParams.MATCH_PARENT, FrameLayout.LayoutParams.MATCH_PARENT));
        applySecure();
        view.requestFocus();
    }

    void detach(Activity activity) {
        if (this.activity != activity) return;
        this.activity = null;
        if (webView != null) {
            ViewParent parent = webView.getParent();
            if (parent instanceof ViewGroup) ((ViewGroup) parent).removeView(webView);
            context.setBaseContext(app);
        }
        destroyIfIdle();
    }

    /** Without the running bot and without a visible app the page is not needed. */
    void destroyIfIdle() {
        if (activity != null || Prefs.enabled(app) || webView == null) return;
        destroy();
    }

    private void destroy() {
        WebView view = webView;
        webView = null;
        if (view == null) return;
        ViewParent parent = view.getParent();
        if (parent instanceof ViewGroup) ((ViewGroup) parent).removeView(view);
        view.stopLoading();
        view.destroy();
    }

    /** The alarm of the service: the page checks the positions (a page that is just starting does so itself). */
    void onAlarm() {
        if (webView == null) {
            ensure();
            return;
        }
        evaluate("window.aeroApp&&window.aeroApp.onAlarm()");
    }

    void onResume() {
        evaluate("window.aeroApp&&window.aeroApp.onResume()");
    }

    void back(BackResult result) {
        if (webView == null) {
            result.done(false);
            return;
        }
        webView.evaluateJavascript(
                "(window.aeroApp&&window.aeroApp.onBack)?String(window.aeroApp.onBack()):'false'",
                value -> result.done("\"true\"".equals(value)));
    }

    /** Any thread. */
    void evaluate(String script) {
        main.post(() -> {
            if (webView != null) webView.evaluateJavascript(script, null);
        });
    }

    /** Answer of an HTTP request for the page (any thread). */
    void httpAnswer(int id, int status, String body, String error) {
        evaluate("window.__aeroHttp&&window.__aeroHttp(" + id + "," + status + ","
                + (body == null ? "null" : JSONObject.quote(body)) + ","
                + (error == null ? "null" : JSONObject.quote(error)) + ")");
    }

    /** Blocks screenshots while the page shows the key input (any thread). */
    void setSecure(boolean secure) {
        this.secure = secure;
        main.post(this::applySecure);
    }

    private void applySecure() {
        Activity visible = activity;
        if (visible == null) return;
        if (secure) visible.getWindow().addFlags(WindowManager.LayoutParams.FLAG_SECURE);
        else visible.getWindow().clearFlags(WindowManager.LayoutParams.FLAG_SECURE);
    }

    private final class Client extends WebViewClient {
        @Override
        public WebResourceResponse shouldInterceptRequest(WebView view, WebResourceRequest request) {
            return Assets.respond(app, request.getUrl());
        }

        @Override
        public boolean shouldOverrideUrlLoading(WebView view, WebResourceRequest request) {
            // the page never navigates; links open in the browser through the bridge
            return true;
        }

        @Override
        public boolean onRenderProcessGone(WebView view, RenderProcessGoneDetail detail) {
            Log.w(TAG, "WebView-Prozess beendet (Absturz: " + detail.didCrash() + "), starte die Seite neu");
            ViewParent parent = view.getParent();
            if (view == webView) {
                webView = null;
                if (parent instanceof ViewGroup) ((ViewGroup) parent).removeView(view);
                view.destroy();
                Activity visible = activity;
                if (visible != null && parent instanceof ViewGroup) attach(visible, (ViewGroup) parent);
                else if (Prefs.enabled(app)) ensure();
            } else {
                if (parent instanceof ViewGroup) ((ViewGroup) parent).removeView(view);
                view.destroy();
            }
            return true;
        }
    }
}
