package de.aerobot.rebalancer;

import android.Manifest;
import android.app.Activity;
import android.app.NotificationManager;
import android.content.ActivityNotFoundException;
import android.content.ClipData;
import android.content.ClipboardManager;
import android.content.Context;
import android.content.Intent;
import android.content.pm.PackageManager;
import android.net.Uri;
import android.os.Build;
import android.os.Handler;
import android.os.Looper;
import android.os.PowerManager;
import android.provider.Settings;
import android.webkit.JavascriptInterface;

import org.json.JSONException;
import org.json.JSONObject;

import java.util.concurrent.ExecutorService;
import java.util.concurrent.Executors;

/**
 * What the page may use of the phone (window.AeroNative). Called on the WebView's bridge thread; the page is our
 * own and the WebView loads nothing else (see Assets).
 */
final class NativeBridge {
    private static final ExecutorService HTTP = Executors.newFixedThreadPool(4);
    private static final int NOTIFICATION_REQUEST = 1;

    private final EngineHost host;
    private final Context app;
    private final Handler main = new Handler(Looper.getMainLooper());

    NativeBridge(EngineHost host) {
        this.host = host;
        this.app = host.app();
    }

    // ---------------------------------------------------------------- storage and key

    @JavascriptInterface
    public String storageGet(String key) {
        return host.storage().get(key);
    }

    @JavascriptInterface
    public boolean storageSet(String key, String value) {
        return host.storage().set(key, value);
    }

    @JavascriptInterface
    public void storageRemove(String key) {
        host.storage().remove(key);
    }

    @JavascriptInterface
    public String vaultLoad() {
        return host.vault().load();
    }

    @JavascriptInterface
    public boolean vaultSave(String secret) {
        return host.vault().save(secret);
    }

    @JavascriptInterface
    public void vaultClear() {
        host.vault().clear();
    }

    // ---------------------------------------------------------------- network and notifications

    @JavascriptInterface
    public void httpPost(int id, String url, String body, int timeoutMs) {
        HTTP.execute(() -> Http.post(host, id, url, body, timeoutMs));
    }

    @JavascriptInterface
    public void notify(String title, String text) {
        Notifications.alert(app, title, text);
    }

    // ---------------------------------------------------------------- background

    @JavascriptInterface
    public String backgroundStatus() {
        JSONObject json = new JSONObject();
        try {
            PowerManager power = app.getSystemService(PowerManager.class);
            json.put("notifications", app.getSystemService(NotificationManager.class).areNotificationsEnabled());
            json.put("batteryOptimizationOff", power.isIgnoringBatteryOptimizations(app.getPackageName()));
            json.put("exactAlarms", Alarms.exactAllowed(app));
            json.put("serviceRunning", BotService.isForeground());
            json.put("sdk", Build.VERSION.SDK_INT);
        } catch (JSONException e) {
            return "{}";
        }
        return json.toString();
    }

    @JavascriptInterface
    public void requestNotifications() {
        main.post(() -> {
            Activity activity = host.activity();
            boolean granted = Build.VERSION.SDK_INT < 33
                    || app.checkSelfPermission(Manifest.permission.POST_NOTIFICATIONS) == PackageManager.PERMISSION_GRANTED;
            if (!granted && activity != null && !Prefs.notificationsAsked(app)) {
                // the system asks only once or twice; after that the switch is in the settings
                Prefs.setNotificationsAsked(app);
                activity.requestPermissions(new String[] {Manifest.permission.POST_NOTIFICATIONS}, NOTIFICATION_REQUEST);
                return;
            }
            Intent intent = new Intent(Settings.ACTION_APP_NOTIFICATION_SETTINGS)
                    .putExtra(Settings.EXTRA_APP_PACKAGE, app.getPackageName());
            open(intent, appDetails());
        });
    }

    @JavascriptInterface
    public void requestBatteryExemption() {
        main.post(() -> {
            @SuppressWarnings("BatteryLife")
            Intent intent = new Intent(Settings.ACTION_REQUEST_IGNORE_BATTERY_OPTIMIZATIONS,
                    Uri.parse("package:" + app.getPackageName()));
            open(intent, new Intent(Settings.ACTION_IGNORE_BATTERY_OPTIMIZATION_SETTINGS));
        });
    }

    @JavascriptInterface
    public void requestExactAlarms() {
        main.post(() -> {
            if (Build.VERSION.SDK_INT >= 31) {
                open(new Intent(Settings.ACTION_REQUEST_SCHEDULE_EXACT_ALARM, Uri.parse("package:" + app.getPackageName())),
                        appDetails());
            } else {
                open(appDetails(), null);
            }
        });
    }

    @JavascriptInterface
    public void openAppSettings() {
        main.post(() -> open(appDetails(), null));
    }

    @JavascriptInterface
    public void setBotEnabled(boolean enabled, boolean keepAwake) {
        Prefs.set(app, enabled, keepAwake);
        main.post(() -> {
            if (enabled) {
                BotService.start(app);
            } else {
                Alarms.cancel(app);
                WakeLocks.releaseCycle();
                BotService.stop(app);
            }
        });
    }

    @JavascriptInterface
    public void cycleBegin() {
        WakeLocks.acquireCycle(app, 10 * 60_000L);
        // in case the check never ends (the page broke down): look again in a while
        if (Prefs.enabled(app)) Alarms.schedule(app, 15 * 60);
    }

    @JavascriptInterface
    public void cycleEnd(int seconds, String summary) {
        if (Prefs.enabled(app)) Alarms.schedule(app, seconds);
        BotService.updateText(summary);
        WakeLocks.releaseCycle();
    }

    // ---------------------------------------------------------------- small things

    @JavascriptInterface
    public void setSecure(boolean secure) {
        host.setSecure(secure);
    }

    @JavascriptInterface
    public void openUrl(String url) {
        if (url == null || !url.startsWith("https://")) return;
        main.post(() -> open(new Intent(Intent.ACTION_VIEW, Uri.parse(url)), null));
    }

    @JavascriptInterface
    public void copyText(String text) {
        main.post(() -> {
            ClipboardManager clipboard = app.getSystemService(ClipboardManager.class);
            clipboard.setPrimaryClip(ClipData.newPlainText("Aero-Bot", text));
        });
    }

    @JavascriptInterface
    public String appVersion() {
        try {
            return app.getPackageManager().getPackageInfo(app.getPackageName(), 0).versionName;
        } catch (PackageManager.NameNotFoundException e) {
            return "?";
        }
    }

    private Intent appDetails() {
        return new Intent(Settings.ACTION_APPLICATION_DETAILS_SETTINGS, Uri.parse("package:" + app.getPackageName()));
    }

    private void open(Intent intent, Intent fallback) {
        Activity activity = host.activity();
        Context context = activity != null ? activity : app;
        if (activity == null) intent.addFlags(Intent.FLAG_ACTIVITY_NEW_TASK);
        try {
            context.startActivity(intent);
        } catch (ActivityNotFoundException | SecurityException e) {
            if (fallback != null) open(fallback, null);
        }
    }
}
