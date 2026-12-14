// The phone side of the app. On Android the Java part offers the object `AeroNative` to the page: storage in
// app files, the key vault (Android Keystore), HTTP requests, notifications and the background service.
import type { HttpResponse, KeyValueStorage, Platform, PostFn } from './platform.ts';

export interface BackgroundStatus {
  notifications: boolean;
  batteryOptimizationOff: boolean;
  exactAlarms: boolean;
  serviceRunning: boolean;
  sdk: number;
}

/** The private key of the bot wallet, encrypted on the phone. */
export interface KeyVault {
  load(): string | undefined;
  save(privateKey: string): void;
  clear(): void;
}

export interface AppPlatform extends Platform {
  vault: KeyVault;
  backgroundStatus(): BackgroundStatus | undefined;
  requestNotifications(): void;
  requestBatteryExemption(): void;
  requestExactAlarms(): void;
  openAppSettings(): void;
  /** Starts or stops the background service and its alarms. */
  setBotEnabled(enabled: boolean, keepAwake: boolean): void;
  /** A check starts: keep the phone awake until cycleEnd. */
  cycleBegin(): void;
  /** A check ended: wake the app again in `seconds`, show `summary` in the notification. */
  cycleEnd(seconds: number, summary: string): void;
  /** Blocks screenshots and the preview in the app switcher (while a key is typed in). */
  setSecure(secure: boolean): void;
  openUrl(url: string): void;
  copyText(text: string): void;
  appVersion(): string;
}

/** What the Java side offers (android/app/src/main/java/.../NativeBridge.java). */
export interface AeroNativeBridge {
  storageGet(key: string): string | null;
  storageSet(key: string, value: string): boolean;
  storageRemove(key: string): void;
  vaultLoad(): string | null;
  vaultSave(secret: string): boolean;
  vaultClear(): void;
  /** Answers later through window.__aeroHttp(id, status, body, error). */
  httpPost(id: number, url: string, body: string, timeoutMs: number): void;
  notify(title: string, text: string): void;
  backgroundStatus(): string;
  requestNotifications(): void;
  requestBatteryExemption(): void;
  requestExactAlarms(): void;
  openAppSettings(): void;
  setBotEnabled(enabled: boolean, keepAwake: boolean): void;
  cycleBegin(): void;
  cycleEnd(seconds: number, summary: string): void;
  setSecure(secure: boolean): void;
  openUrl(url: string): void;
  copyText(text: string): void;
  appVersion(): string;
}

type HttpCallback = (id: number, status: number, body: string | null, error: string | null) => void;

declare global {
  interface Window {
    AeroNative?: AeroNativeBridge;
    __aeroHttp?: HttpCallback;
  }
}

export class StorageError extends Error {}

/** The platform of the Android app, or undefined outside of it. */
export function nativePlatform(bridge: AeroNativeBridge | undefined = window.AeroNative): AppPlatform | undefined {
  if (!bridge) return undefined;

  const storage: KeyValueStorage = {
    get: (key) => {
      let text: string | null;
      try {
        text = bridge.storageGet(key);
      } catch {
        // a read error is not "nothing saved": the caller must not go on with an empty state
        throw new StorageError(`Gespeicherte Daten nicht lesbar (${key}).`);
      }
      return text ?? undefined;
    },
    set: (key, value) => {
      // the bot keeps signed transactions here before it sends them: a failed write must stop it
      if (!bridge.storageSet(key, value)) throw new StorageError(`Speichern fehlgeschlagen (${key}). Ist der Speicher voll?`);
    },
    remove: (key) => bridge.storageRemove(key),
  };

  const pending = new Map<number, { resolve: (response: HttpResponse) => void; reject: (error: Error) => void; timer: ReturnType<typeof setTimeout> }>();
  let nextId = 1;
  window.__aeroHttp = (id, status, body, error) => {
    const request = pending.get(id);
    if (!request) return;
    pending.delete(id);
    clearTimeout(request.timer);
    if (error !== null && error !== undefined) request.reject(new Error(error));
    else request.resolve({ status, body: body ?? '' });
  };
  const post: PostFn = (url, body, timeoutMs) =>
    new Promise<HttpResponse>((resolve, reject) => {
      const id = nextId++;
      // the Java side has its own timeouts; this one only guards against a lost answer
      const timer = setTimeout(() => {
        if (pending.delete(id)) reject(new Error('Zeitüberschreitung'));
      }, timeoutMs + 15_000);
      pending.set(id, { resolve, reject, timer });
      try {
        bridge.httpPost(id, url, body, timeoutMs);
      } catch (error) {
        pending.delete(id);
        clearTimeout(timer);
        reject(error as Error);
      }
    });

  return {
    storage,
    post,
    notify: (title, text) => bridge.notify(title, text),
    vault: {
      load: () => bridge.vaultLoad() ?? undefined,
      save: (privateKey) => {
        if (!bridge.vaultSave(privateKey)) throw new StorageError('Der Schlüssel konnte nicht sicher gespeichert werden.');
      },
      clear: () => bridge.vaultClear(),
    },
    backgroundStatus: () => {
      try {
        return JSON.parse(bridge.backgroundStatus()) as BackgroundStatus;
      } catch {
        return undefined;
      }
    },
    requestNotifications: () => bridge.requestNotifications(),
    requestBatteryExemption: () => bridge.requestBatteryExemption(),
    requestExactAlarms: () => bridge.requestExactAlarms(),
    openAppSettings: () => bridge.openAppSettings(),
    setBotEnabled: (enabled, keepAwake) => bridge.setBotEnabled(enabled, keepAwake),
    cycleBegin: () => bridge.cycleBegin(),
    cycleEnd: (seconds, summary) => bridge.cycleEnd(Math.max(5, Math.round(seconds)), summary),
    setSecure: (secure) => bridge.setSecure(secure),
    openUrl: (url) => {
      if (/^https:\/\//.test(url)) bridge.openUrl(url);
    },
    copyText: (text) => bridge.copyText(text),
    appVersion: () => bridge.appVersion(),
  };
}
