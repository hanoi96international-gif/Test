package de.aerobot.rebalancer;

import java.io.ByteArrayOutputStream;
import java.io.IOException;
import java.io.InputStream;
import java.io.OutputStream;
import java.net.ConnectException;
import java.net.HttpURLConnection;
import java.net.SocketTimeoutException;
import java.net.URL;
import java.net.UnknownHostException;
import java.nio.charset.StandardCharsets;

import javax.net.ssl.SSLException;

/** JSON-RPC and Telegram requests of the page (on a worker thread). */
final class Http {
    private static final int MAX_BODY = 32 * 1024 * 1024;

    private Http() {}

    static void post(EngineHost host, int id, String url, String body, int timeoutMs) {
        HttpURLConnection connection = null;
        try {
            URL target = new URL(url);
            String protocol = target.getProtocol();
            if (!"https".equals(protocol) && !"http".equals(protocol)) throw new IOException("nur http(s)-Adressen");
            connection = (HttpURLConnection) target.openConnection();
            connection.setRequestMethod("POST");
            connection.setConnectTimeout(Math.max(1000, Math.min(timeoutMs, 15_000)));
            connection.setReadTimeout(Math.max(1000, timeoutMs));
            connection.setDoOutput(true);
            connection.setUseCaches(false);
            connection.setInstanceFollowRedirects(false);
            connection.setRequestProperty("Content-Type", "application/json");
            connection.setRequestProperty("Accept", "application/json");
            // no device model in the user agent
            connection.setRequestProperty("User-Agent", "AeroBot");
            byte[] bytes = body.getBytes(StandardCharsets.UTF_8);
            connection.setFixedLengthStreamingMode(bytes.length);
            try (OutputStream out = connection.getOutputStream()) {
                out.write(bytes);
            }
            int status = connection.getResponseCode();
            InputStream in = status >= 400 ? connection.getErrorStream() : connection.getInputStream();
            // read to the end and closed: the connection goes back to the pool (no new TLS handshake each time)
            String text = in == null ? "" : read(in);
            host.httpAnswer(id, status, text, null);
        } catch (Exception e) {
            if (connection != null) connection.disconnect();
            host.httpAnswer(id, 0, null, describe(e));
        }
    }

    private static String read(InputStream in) throws IOException {
        try (InputStream input = in) {
            ByteArrayOutputStream out = new ByteArrayOutputStream();
            byte[] buffer = new byte[16 * 1024];
            int total = 0;
            for (int n; (n = input.read(buffer)) > 0; ) {
                total += n;
                if (total > MAX_BODY) throw new IOException("Antwort zu groß");
                out.write(buffer, 0, n);
            }
            return out.toString("UTF-8");
        }
    }

    private static String describe(Exception e) {
        if (e instanceof UnknownHostException) return "Adresse nicht gefunden (kein Internet?)";
        if (e instanceof SocketTimeoutException) return "Zeitüberschreitung";
        if (e instanceof ConnectException) return "Verbindung abgelehnt";
        if (e instanceof SSLException) return "Verschlüsselte Verbindung fehlgeschlagen";
        String message = e.getMessage();
        return e.getClass().getSimpleName() + (message == null ? "" : ": " + message);
    }
}
