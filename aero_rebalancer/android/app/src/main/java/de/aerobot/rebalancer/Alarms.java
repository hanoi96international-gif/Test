package de.aerobot.rebalancer;

import android.app.AlarmManager;
import android.app.PendingIntent;
import android.content.Context;
import android.content.Intent;
import android.os.Build;
import android.os.SystemClock;

/** The next check: an alarm that also fires in standby (Doze). */
final class Alarms {
    private Alarms() {}

    static void schedule(Context context, int seconds) {
        AlarmManager manager = context.getSystemService(AlarmManager.class);
        long at = SystemClock.elapsedRealtime() + Math.max(5, seconds) * 1000L;
        PendingIntent intent = pending(context);
        if (exactAllowed(context)) {
            manager.setExactAndAllowWhileIdle(AlarmManager.ELAPSED_REALTIME_WAKEUP, at, intent);
        } else {
            manager.setAndAllowWhileIdle(AlarmManager.ELAPSED_REALTIME_WAKEUP, at, intent);
        }
    }

    static void cancel(Context context) {
        context.getSystemService(AlarmManager.class).cancel(pending(context));
    }

    static boolean exactAllowed(Context context) {
        return Build.VERSION.SDK_INT < 31 || context.getSystemService(AlarmManager.class).canScheduleExactAlarms();
    }

    private static PendingIntent pending(Context context) {
        Intent intent = new Intent(context, AlarmReceiver.class);
        return PendingIntent.getBroadcast(context, 0, intent, PendingIntent.FLAG_UPDATE_CURRENT | PendingIntent.FLAG_IMMUTABLE);
    }
}
