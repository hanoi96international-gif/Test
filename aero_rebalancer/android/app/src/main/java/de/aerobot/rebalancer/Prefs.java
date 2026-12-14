package de.aerobot.rebalancer;

import android.content.Context;
import android.content.SharedPreferences;

/** What the Java side must know without the page: bot on or off (for alarms and the restart after boot). */
final class Prefs {
    private static final String FILE = "steuerung";

    private Prefs() {}

    private static SharedPreferences prefs(Context context) {
        return context.getSharedPreferences(FILE, Context.MODE_PRIVATE);
    }

    static boolean enabled(Context context) {
        return prefs(context).getBoolean("an", false);
    }

    static boolean keepAwake(Context context) {
        return prefs(context).getBoolean("wach", false);
    }

    static void set(Context context, boolean enabled, boolean keepAwake) {
        prefs(context).edit().putBoolean("an", enabled).putBoolean("wach", keepAwake).commit();
    }

    static boolean notificationsAsked(Context context) {
        return prefs(context).getBoolean("benachrichtigung_gefragt", false);
    }

    static void setNotificationsAsked(Context context) {
        prefs(context).edit().putBoolean("benachrichtigung_gefragt", true).apply();
    }
}
