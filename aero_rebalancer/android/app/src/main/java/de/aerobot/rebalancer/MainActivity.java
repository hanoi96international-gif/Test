package de.aerobot.rebalancer;

import android.app.Activity;
import android.graphics.Insets;
import android.os.Build;
import android.os.Bundle;
import android.view.WindowInsets;
import android.widget.FrameLayout;

/** The visible app: shows the page of the {@link EngineHost}, which keeps running in the service when closed. */
public final class MainActivity extends Activity {
    private EngineHost host;

    @Override
    protected void onCreate(Bundle state) {
        super.onCreate(state);
        Notifications.createChannels(this);
        FrameLayout frame = new FrameLayout(this);
        frame.setBackgroundColor(0xFF0E1015);
        if (Build.VERSION.SDK_INT >= 35) {
            // Android 15 draws apps behind the system bars: keep the page out of them and above the keyboard
            frame.setOnApplyWindowInsetsListener((view, insets) -> {
                Insets bars = insets.getInsets(
                        WindowInsets.Type.systemBars() | WindowInsets.Type.displayCutout() | WindowInsets.Type.ime());
                view.setPadding(bars.left, bars.top, bars.right, bars.bottom);
                return WindowInsets.CONSUMED;
            });
        }
        setContentView(frame);
        host = EngineHost.get(this);
        host.attach(this, frame);
    }

    @Override
    protected void onResume() {
        super.onResume();
        host.onResume();
    }

    @Override
    public void onRequestPermissionsResult(int requestCode, String[] permissions, int[] results) {
        super.onRequestPermissionsResult(requestCode, permissions, results);
        host.onResume();
    }

    @Override
    @SuppressWarnings("deprecation")
    public void onBackPressed() {
        // an open dialog of the page closes first
        host.back(handled -> {
            if (!handled && !isFinishing()) finish();
        });
    }

    @Override
    protected void onDestroy() {
        host.detach(this);
        super.onDestroy();
    }
}
