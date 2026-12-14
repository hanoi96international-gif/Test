package de.aerobot.rebalancer;

import android.app.Notification;
import android.app.NotificationManager;
import android.app.Service;
import android.content.Context;
import android.content.Intent;
import android.content.pm.ServiceInfo;
import android.os.Build;
import android.os.IBinder;
import android.os.PowerManager;
import android.util.Log;

/**
 * Runs while the bot is on: keeps the page (and with it the bot) alive with a permanent notification, also when
 * the app is closed. The checks are started by alarms (see Alarms).
 */
public final class BotService extends Service {
    static final String ACTION_ALARM = "de.aerobot.rebalancer.ALARM";
    private static final int NOTIFICATION_ID = 1;
    private static BotService running;
    private static String text = "Wird gestartet …";
    private PowerManager.WakeLock awake;

    static boolean isRunning() {
        return running != null;
    }

    /** From the visible app (main thread). */
    static void start(Context context) {
        if (running != null) {
            running.applySettings();
            return;
        }
        startFromBackground(context, false);
    }

    /** From an alarm or after boot. */
    static void startFromBackground(Context context, boolean alarm) {
        Intent intent = new Intent(context, BotService.class);
        if (alarm) intent.setAction(ACTION_ALARM);
        try {
            context.startForegroundService(intent);
        } catch (RuntimeException e) {
            // Android refuses the start from the background: at least run this check
            Log.w(EngineHost.TAG, "Hintergrunddienst nicht startbar: " + e);
            if (alarm) EngineHost.get(context).onAlarm();
        }
    }

    static void stop(Context context) {
        context.stopService(new Intent(context, BotService.class));
    }

    /** Text of the notification after each check (any thread). */
    static void updateText(String summary) {
        text = summary == null || summary.isEmpty() ? "Läuft" : summary;
        BotService service = running;
        if (service != null) {
            service.getSystemService(NotificationManager.class)
                    .notify(NOTIFICATION_ID, Notifications.service(service, text));
        }
    }

    @Override
    public void onCreate() {
        super.onCreate();
        Notifications.createChannels(this);
        goForeground();
        running = this;
    }

    @Override
    public int onStartCommand(Intent intent, int flags, int startId) {
        goForeground();
        if (!Prefs.enabled(this)) {
            stopSelf();
            return START_NOT_STICKY;
        }
        applySettings();
        EngineHost host = EngineHost.get(this);
        if (intent != null && ACTION_ALARM.equals(intent.getAction())) host.onAlarm();
        else host.ensure();
        return START_STICKY;
    }

    /** "Handy wach halten": the processor stays awake while the bot runs. */
    void applySettings() {
        if (Prefs.keepAwake(this)) {
            if (awake == null) {
                awake = getSystemService(PowerManager.class).newWakeLock(PowerManager.PARTIAL_WAKE_LOCK, "aerobot:wach");
                awake.setReferenceCounted(false);
                awake.acquire();
            }
        } else if (awake != null) {
            awake.release();
            awake = null;
        }
    }

    private void goForeground() {
        Notification notification = Notifications.service(this, text);
        if (Build.VERSION.SDK_INT >= 34) {
            startForeground(NOTIFICATION_ID, notification, ServiceInfo.FOREGROUND_SERVICE_TYPE_SPECIAL_USE);
        } else {
            startForeground(NOTIFICATION_ID, notification);
        }
    }

    @Override
    public void onDestroy() {
        running = null;
        if (awake != null) {
            awake.release();
            awake = null;
        }
        EngineHost.get(this).destroyIfIdle();
        super.onDestroy();
    }

    @Override
    public IBinder onBind(Intent intent) {
        return null;
    }
}
