package de.aerobot.rebalancer;

import android.content.Context;
import android.net.Uri;
import android.webkit.WebResourceResponse;

import java.io.ByteArrayInputStream;
import java.io.IOException;
import java.io.InputStream;
import java.util.HashMap;
import java.util.Map;

/**
 * Serves the page from the app's assets under a fixed https address and refuses every other request of the
 * WebView: the page itself reaches the network only through the bridge.
 */
final class Assets {
    static final String HOST = "appassets.androidplatform.net";
    static final String ORIGIN = "https://" + HOST;
    private static final String CSP = "default-src 'none'; script-src 'self'; style-src 'self'; img-src 'self' data:; "
            + "connect-src 'none'; base-uri 'none'; form-action 'none'; frame-ancestors 'none'";

    private Assets() {}

    static WebResourceResponse respond(Context context, Uri url) {
        if (!"https".equals(url.getScheme()) || !HOST.equals(url.getHost())) return empty(403, "Forbidden");
        String path = url.getPath();
        if (path == null || path.isEmpty() || "/".equals(path)) path = "/index.html";
        if (path.contains("..")) return empty(404, "Not Found");
        try {
            InputStream in = context.getAssets().open("web" + path);
            Map<String, String> headers = new HashMap<>();
            headers.put("Content-Security-Policy", CSP);
            headers.put("X-Content-Type-Options", "nosniff");
            headers.put("Cache-Control", "no-store");
            headers.put("Referrer-Policy", "no-referrer");
            return new WebResourceResponse(mimeType(path), "utf-8", 200, "OK", headers, in);
        } catch (IOException e) {
            return empty(404, "Not Found");
        }
    }

    private static String mimeType(String path) {
        if (path.endsWith(".html")) return "text/html";
        if (path.endsWith(".js")) return "text/javascript";
        if (path.endsWith(".css")) return "text/css";
        if (path.endsWith(".svg")) return "image/svg+xml";
        if (path.endsWith(".png")) return "image/png";
        return "application/octet-stream";
    }

    private static WebResourceResponse empty(int status, String reason) {
        return new WebResourceResponse("text/plain", "utf-8", status, reason, new HashMap<>(),
                new ByteArrayInputStream(new byte[0]));
    }
}
