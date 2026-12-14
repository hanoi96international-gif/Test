package de.aerobot.rebalancer;

import android.content.Context;
import android.security.keystore.KeyGenParameterSpec;
import android.security.keystore.KeyProperties;
import android.util.AtomicFile;
import android.util.Log;

import java.io.File;
import java.io.FileNotFoundException;
import java.io.FileOutputStream;
import java.io.IOException;
import java.nio.ByteBuffer;
import java.nio.charset.StandardCharsets;
import java.security.GeneralSecurityException;
import java.security.Key;
import java.security.KeyStore;

import javax.crypto.Cipher;
import javax.crypto.KeyGenerator;
import javax.crypto.SecretKey;
import javax.crypto.spec.GCMParameterSpec;

/**
 * The private key of the bot wallet, encrypted with an AES key that never leaves the Android Keystore. The key is
 * usable without unlocking the phone, so the bot can sign in the background.
 */
final class KeyVault {
    private static final String ALIAS = "aerobot-wallet";
    private static final byte VERSION = 1;
    private final AtomicFile file;

    KeyVault(Context context) {
        file = new AtomicFile(new File(context.getNoBackupFilesDir(), "tresor.bin"));
    }

    synchronized String load() {
        byte[] data;
        try {
            data = file.readFully();
        } catch (FileNotFoundException e) {
            return null;
        } catch (IOException e) {
            throw new IllegalStateException("Tresor nicht lesbar");
        }
        try {
            ByteBuffer buffer = ByteBuffer.wrap(data);
            if (buffer.get() != VERSION) throw new GeneralSecurityException("unbekanntes Format");
            byte[] iv = new byte[buffer.get()];
            buffer.get(iv);
            byte[] sealed = new byte[buffer.remaining()];
            buffer.get(sealed);
            Cipher cipher = Cipher.getInstance("AES/GCM/NoPadding");
            cipher.init(Cipher.DECRYPT_MODE, key(false), new GCMParameterSpec(128, iv));
            return new String(cipher.doFinal(sealed), StandardCharsets.UTF_8);
        } catch (GeneralSecurityException | IOException | RuntimeException e) {
            Log.e(EngineHost.TAG, "Tresor: entschlüsseln fehlgeschlagen", e);
            throw new IllegalStateException("Schlüssel nicht entschlüsselbar");
        }
    }

    synchronized boolean save(String secret) {
        byte[] data;
        try {
            data = seal(secret);
        } catch (GeneralSecurityException | IOException | RuntimeException first) {
            // the Keystore key can become unusable (system update, broken Keystore entry); the file is replaced
            // anyway, so a new key may take its place
            Log.w(EngineHost.TAG, "Tresor: Schlüssel unbrauchbar, erzeuge einen neuen", first);
            deleteKey();
            try {
                data = seal(secret);
            } catch (GeneralSecurityException | IOException | RuntimeException e) {
                Log.e(EngineHost.TAG, "Tresor: verschlüsseln fehlgeschlagen", e);
                return false;
            }
        }
        FileOutputStream out = null;
        try {
            out = file.startWrite();
            out.write(data);
            file.finishWrite(out);
            return true;
        } catch (IOException | RuntimeException e) {
            Log.e(EngineHost.TAG, "Tresor: speichern fehlgeschlagen", e);
            if (out != null) file.failWrite(out);
            return false;
        }
    }

    private static byte[] seal(String secret) throws GeneralSecurityException, IOException {
        Cipher cipher = Cipher.getInstance("AES/GCM/NoPadding");
        cipher.init(Cipher.ENCRYPT_MODE, key(true));
        byte[] iv = cipher.getIV();
        byte[] sealed = cipher.doFinal(secret.getBytes(StandardCharsets.UTF_8));
        ByteBuffer buffer = ByteBuffer.allocate(2 + iv.length + sealed.length);
        buffer.put(VERSION).put((byte) iv.length).put(iv).put(sealed);
        return buffer.array();
    }

    synchronized void clear() {
        file.delete();
        deleteKey();
    }

    private static void deleteKey() {
        try {
            KeyStore store = KeyStore.getInstance("AndroidKeyStore");
            store.load(null);
            store.deleteEntry(ALIAS);
        } catch (GeneralSecurityException | IOException e) {
            Log.w(EngineHost.TAG, "Tresor: Keystore-Eintrag nicht gelöscht", e);
        }
    }

    private static SecretKey key(boolean create) throws GeneralSecurityException, IOException {
        KeyStore store = KeyStore.getInstance("AndroidKeyStore");
        store.load(null);
        Key key = store.getKey(ALIAS, null);
        if (key instanceof SecretKey) return (SecretKey) key;
        if (!create) throw new GeneralSecurityException("kein Schlüssel im Keystore");
        KeyGenerator generator = KeyGenerator.getInstance(KeyProperties.KEY_ALGORITHM_AES, "AndroidKeyStore");
        generator.init(new KeyGenParameterSpec.Builder(ALIAS, KeyProperties.PURPOSE_ENCRYPT | KeyProperties.PURPOSE_DECRYPT)
                .setBlockModes(KeyProperties.BLOCK_MODE_GCM)
                .setEncryptionPaddings(KeyProperties.ENCRYPTION_PADDING_NONE)
                .setKeySize(256)
                .build());
        return generator.generateKey();
    }
}
