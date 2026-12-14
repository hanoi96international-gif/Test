package de.aerobot.rebalancer;

import android.content.Context;
import android.util.AtomicFile;
import android.util.Log;

import java.io.File;
import java.io.FileNotFoundException;
import java.io.FileOutputStream;
import java.io.IOException;
import java.io.UnsupportedEncodingException;
import java.net.URLEncoder;
import java.nio.charset.StandardCharsets;

/**
 * Key-value storage of the page: one file per key, written atomically and synced to disk before the call returns
 * (the bot keeps signed transactions here before it sends them). Not part of any backup.
 */
final class Storage {
    private final File dir;

    Storage(Context context) {
        dir = new File(context.getNoBackupFilesDir(), "daten");
        if (!dir.isDirectory() && !dir.mkdirs()) Log.e(EngineHost.TAG, "Datenordner fehlt");
    }

    synchronized String get(String key) {
        try {
            return new String(file(key).readFully(), StandardCharsets.UTF_8);
        } catch (FileNotFoundException e) {
            return null;
        } catch (IOException e) {
            // not "nothing saved": the page must not go on as if there were no state (it gets an exception)
            Log.e(EngineHost.TAG, "Lesen fehlgeschlagen: " + key, e);
            throw new IllegalStateException("Lesen fehlgeschlagen: " + key);
        }
    }

    synchronized boolean set(String key, String value) {
        AtomicFile file = file(key);
        FileOutputStream out = null;
        try {
            out = file.startWrite();
            out.write(value.getBytes(StandardCharsets.UTF_8));
            file.finishWrite(out);
            return true;
        } catch (IOException e) {
            Log.e(EngineHost.TAG, "Schreiben fehlgeschlagen: " + key, e);
            if (out != null) file.failWrite(out);
            return false;
        }
    }

    synchronized void remove(String key) {
        file(key).delete();
    }

    private AtomicFile file(String key) {
        try {
            return new AtomicFile(new File(dir, URLEncoder.encode(key, "UTF-8")));
        } catch (UnsupportedEncodingException e) {
            throw new IllegalStateException(e);
        }
    }
}
