package de.aerobot.rebalancer;

import android.content.Context;
import android.os.PowerManager;

/** Keeps the processor awake during a check (with a time limit, in case a check never ends). */
final class WakeLocks {
    private static PowerManager.WakeLock cycle;

    private WakeLocks() {}

    static synchronized void acquireCycle(Context context, long timeoutMs) {
        if (cycle == null) {
            PowerManager power = context.getApplicationContext().getSystemService(PowerManager.class);
            cycle = power.newWakeLock(PowerManager.PARTIAL_WAKE_LOCK, "aerobot:pruefung");
            cycle.setReferenceCounted(false);
        }
        cycle.acquire(timeoutMs);
    }

    static synchronized void releaseCycle() {
        if (cycle != null && cycle.isHeld()) cycle.release();
    }
}
