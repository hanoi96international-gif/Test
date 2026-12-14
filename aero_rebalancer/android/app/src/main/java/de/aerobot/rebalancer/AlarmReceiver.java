package de.aerobot.rebalancer;

import android.content.BroadcastReceiver;
import android.content.Context;
import android.content.Intent;

/** Time for the next check: wake the page (and start the service again if Android had stopped it). */
public final class AlarmReceiver extends BroadcastReceiver {
    @Override
    public void onReceive(Context context, Intent intent) {
        if (!Prefs.enabled(context)) return;
        // awake until the page starts its check (which holds the phone awake itself)
        WakeLocks.acquireCycle(context, 60_000L);
        // if nothing answers, try again in a while; each check sets the real next time
        Alarms.schedule(context, 5 * 60);
        // a service that Android restarted without its notification is brought to the foreground again
        if (BotService.isForeground()) EngineHost.get(context).onAlarm();
        else BotService.startFromBackground(context, true);
    }
}
