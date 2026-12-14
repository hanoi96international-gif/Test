package de.aerobot.rebalancer;

import android.app.Notification;
import android.app.NotificationChannel;
import android.app.NotificationManager;
import android.app.PendingIntent;
import android.content.Context;
import android.content.Intent;
import android.os.Build;

/** The permanent notification of the service and the messages of the bot (rebalance, compound, problems). */
final class Notifications {
    private static final String SERVICE = "dienst";
    private static final String ALERTS = "meldungen";
    private static int nextId = 100;

    private Notifications() {}

    static void createChannels(Context context) {
        NotificationManager manager = context.getSystemService(NotificationManager.class);
        NotificationChannel service = new NotificationChannel(SERVICE, "Bot läuft", NotificationManager.IMPORTANCE_LOW);
        service.setDescription("Dauerhafte Anzeige, solange der Bot im Hintergrund prüft");
        service.setShowBadge(false);
        NotificationChannel alerts = new NotificationChannel(ALERTS, "Meldungen", NotificationManager.IMPORTANCE_HIGH);
        alerts.setDescription("Rebalance, Compound, Warnungen und Fehler");
        manager.createNotificationChannel(service);
        manager.createNotificationChannel(alerts);
    }

    static Notification service(Context context, String text) {
        Notification.Builder builder = new Notification.Builder(context, SERVICE)
                .setSmallIcon(R.drawable.ic_stat_bot)
                .setContentTitle("Aero-Bot läuft")
                .setContentText(text)
                .setOngoing(true)
                .setOnlyAlertOnce(true)
                .setShowWhen(false)
                .setCategory(Notification.CATEGORY_SERVICE)
                .setContentIntent(openApp(context));
        if (Build.VERSION.SDK_INT >= 31) builder.setForegroundServiceBehavior(Notification.FOREGROUND_SERVICE_IMMEDIATE);
        return builder.build();
    }

    static synchronized void alert(Context context, String title, String text) {
        createChannels(context);
        Notification notification = new Notification.Builder(context, ALERTS)
                .setSmallIcon(R.drawable.ic_stat_bot)
                .setContentTitle(title)
                .setContentText(text)
                .setStyle(new Notification.BigTextStyle().bigText(text))
                .setAutoCancel(true)
                .setCategory(Notification.CATEGORY_STATUS)
                .setContentIntent(openApp(context))
                .build();
        context.getSystemService(NotificationManager.class).notify(nextId++, notification);
        if (nextId > 10_000) nextId = 100;
    }

    private static PendingIntent openApp(Context context) {
        Intent intent = new Intent(context, MainActivity.class).addFlags(Intent.FLAG_ACTIVITY_NEW_TASK);
        return PendingIntent.getActivity(context, 0, intent, PendingIntent.FLAG_UPDATE_CURRENT | PendingIntent.FLAG_IMMUTABLE);
    }
}
