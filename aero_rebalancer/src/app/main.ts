// Start of the app page: loads settings and key, shows the setup or the overview and runs the bot.
// On Android the page lives in a background service, so the bot keeps running when the app is closed.
import { type AppPlatform, nativePlatform } from './device.ts';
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
  run(root, platform);
}

function run(root: HTMLElement, platform: AppPlatform): void {
  const log = new LogBuffer(platform.storage);
  let settings: AppSettings;
  let startProblem: string | undefined;
  try {
    settings = loadSettings(platform.storage);
  } catch (error) {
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

  window.aeroApp = {
    onAlarm: () => {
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

  let privateKey: string | undefined;
  try {
    privateKey = platform.vault.load();
  } catch (error) {
    startProblem = `Der gespeicherte Schlüssel ist nicht lesbar (${errorText(error)}). Bitte die Wallet neu eintragen.`;
  }
  if (privateKey) {
    ui.showDashboard(startEngine(privateKey));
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
