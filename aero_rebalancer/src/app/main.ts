// Start of the app page: loads settings and key, shows the setup or the overview and runs the bot.
// On Android the page lives in a background service, so the bot keeps running when the app is closed.
import { type AppPlatform, StorageError, nativePlatform } from './device.ts';
import { type CycleHost, CycleDriver, Engine, LogBuffer } from './engine.ts';
import { type AppSettings, defaultSettings, loadContracts, loadSettings, saveSettings, stateKey } from './settings.ts';
import { AppUi, errorText } from './ui.ts';

/** What the Java side calls on the page. */
interface AppApi {
  /** The alarm of the background service: check the positions now. */
  onAlarm(): void;
  /** The app came to the front again (or a permission changed). */
  onResume(): void;
  /** Back button: true if the page closed a dialog. */
  onBack(): boolean;
}

declare global {
  interface Window {
    aeroApp?: AppApi;
    __aeroStarted?: boolean;
  }
}

function start(): void {
  window.__aeroStarted = true;
  const root = document.getElementById('app');
  if (!root) return;
  root.textContent = '';
  const platform = nativePlatform();
  if (!platform) {
    root.textContent = 'Diese Seite ist Teil der Android-App „Aero-Bot“ und läuft nur dort.';
    return;
  }
  try {
    run(root, platform);
  } catch (error) {
    // e.g. the app data cannot be read right now: never go on with empty settings (they would overwrite the saved
    // ones); the next alarm or visit of the app starts the page again
    root.textContent = `Die App konnte nicht starten: ${errorText(error)} Sie versucht es beim nächsten Weckruf erneut.`;
    window.aeroApp = { onAlarm: () => location.reload(), onResume: () => location.reload(), onBack: () => false };
  }
}

function run(root: HTMLElement, platform: AppPlatform): void {
  const log = new LogBuffer(platform.storage);
  let settings: AppSettings;
  let startProblem: string | undefined;
  try {
    settings = loadSettings(platform.storage);
  } catch (error) {
    if (error instanceof StorageError) throw error;
    // keep the unreadable text for a look later, then start with defaults
    const text = platform.storage.get('einstellungen');
    if (text) platform.storage.set('einstellungen-defekt', text);
    settings = defaultSettings();
    startProblem = `Die gespeicherten Einstellungen waren nicht lesbar (${errorText(error)}). Die App startet neu eingerichtet.`;
    log.push('warnung', undefined, startProblem);
  }
  const contracts = loadContracts(platform.storage);
  log.push('info', undefined, `App gestartet (Version ${platform.appVersion()}).`);
  log.flush();

  let engine: Engine | undefined;
  let driver: CycleDriver | undefined;
  const save = () => saveSettings(platform.storage, settings);
  const syncBackground = () => platform.setBotEnabled(settings.running, settings.keepAwake);

  const host: CycleHost = {
    begin: () => platform.cycleBegin(),
    end: (seconds, summary) => {
      platform.cycleEnd(seconds, summary);
      ui.update();
    },
  };

  /** A button asked for a check soon: a cycle if the bot runs, otherwise only reading. */
  const wake = () => {
    if (settings.running) driver?.trigger();
    else void engine?.refreshAll().then(() => ui.update());
  };

  const startEngine = (privateKey: string): Engine => {
    engine?.stop();
    engine = new Engine(privateKey, { platform, settings, contracts, log, onWake: wake });
    driver = new CycleDriver(engine, host);
    syncBackground();
    if (settings.running) driver.trigger();
    return engine;
  };

  const ui = new AppUi(root, {
    platform,
    settings,
    log,
    saveSettings: save,
    startEngine,
    setRunning: (running) => {
      engine?.updateSettings({ running });
      syncBackground();
      if (running) driver?.trigger();
    },
    updateAppSettings: (patch) => {
      engine?.updateSettings(patch);
      syncBackground();
    },
    removeWallet: async () => {
      settings.running = false;
      save();
      syncBackground();
      await driver?.stop();
      engine?.stop();
      for (const slot of settings.slots) platform.storage.remove(stateKey(slot.id));
      settings.slots = [];
      save();
      log.clear();
      platform.vault.clear();
      engine = undefined;
      driver = undefined;
      ui.showSetup();
    },
  });

  /** The key from the vault; `vaultFailed` if it exists but cannot be read now (Keystore not ready, broken). */
  let vaultFailed = false;
  const loadKey = (): string | undefined => {
    try {
      const key = platform.vault.load();
      vaultFailed = false;
      return key;
    } catch (error) {
      vaultFailed = true;
      log.push('warnung', undefined, `Der gespeicherte Schlüssel ist gerade nicht lesbar (${errorText(error)}).`);
      return undefined;
    }
  };
  const KEY_RETRY_SECONDS = 300;

  window.aeroApp = {
    onAlarm: () => {
      if (!engine && vaultFailed && settings.running) {
        // the bot was on: keep trying instead of giving up (a Keystore that is not ready yet recovers)
        const key = loadKey();
        if (key) {
          log.push('info', undefined, 'Der Schlüssel ist wieder lesbar, der Bot läuft weiter.');
          ui.showDashboard(startEngine(key));
        } else {
          platform.cycleEnd(KEY_RETRY_SECONDS, 'Schlüssel nicht lesbar – bitte die App öffnen');
        }
        log.flush();
        return;
      }
      if (settings.running) driver?.trigger();
      else syncBackground(); // the service should not run: tell it again
    },
    onResume: () => ui.update(true),
    onBack: () => ui.back(),
  };
  window.addEventListener('error', (event) => {
    log.push('warnung', undefined, `Fehler in der App: ${event.message}`);
  });
  window.addEventListener('unhandledrejection', (event) => {
    log.push('warnung', undefined, `Fehler in der App: ${errorText(event.reason)}`);
  });

  const privateKey = loadKey();
  log.flush();
  if (privateKey) {
    ui.showDashboard(startEngine(privateKey));
  } else if (vaultFailed) {
    // the key exists but cannot be read now: the bot stays on and tries again with each alarm
    syncBackground();
    if (settings.running) platform.cycleEnd(KEY_RETRY_SECONDS, 'Schlüssel nicht lesbar – bitte die App öffnen');
    ui.showSetup();
    startProblem =
      'Der gespeicherte Schlüssel ist gerade nicht lesbar. ' +
      (settings.running ? 'Ich versuche es alle 5 Minuten erneut. ' : '') +
      'Klappt es nicht, trage die Wallet hier neu ein.';
  } else {
    // without a key nothing can run in the background
    if (settings.running) {
      settings.running = false;
      save();
    }
    syncBackground();
    ui.showSetup();
  }
  if (startProblem) ui.toast(startProblem, true);
}

start();
