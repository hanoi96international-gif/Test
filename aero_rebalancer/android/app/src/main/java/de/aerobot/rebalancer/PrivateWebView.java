package de.aerobot.rebalancer;

import android.content.Context;
import android.view.inputmethod.EditorInfo;
import android.view.inputmethod.InputConnection;
import android.webkit.WebView;

/**
 * WebView whose text fields tell the keyboard not to learn what is typed (Gboard and others switch to their
 * incognito mode). The app has no field worth remembering, and the private key and seed phrase must not end up
 * in the keyboard's dictionary or suggestions.
 */
final class PrivateWebView extends WebView {
    PrivateWebView(Context context) {
        super(context);
    }

    @Override
    public InputConnection onCreateInputConnection(EditorInfo outAttrs) {
        InputConnection connection = super.onCreateInputConnection(outAttrs);
        outAttrs.imeOptions |= EditorInfo.IME_FLAG_NO_PERSONALIZED_LEARNING;
        return connection;
    }
}
