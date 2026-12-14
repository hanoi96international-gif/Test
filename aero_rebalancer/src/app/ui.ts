// The app's screens: wallet setup, overview of the positions with APR, range, compound and profit/loss,
// dialogs for range and settings, log.
import type { PnlValue } from '../pnl.ts';
import type { AprRange, AprView, BotStatus, PositionView } from '../rebalancer.ts';
import { WalletInputError, accountFromPrivateKey, accountFromSeed, parseSeedPhrase, previewAccounts } from '../wallet.ts';
import type { AppPlatform } from './device.ts';
import {
  type Child,
  amount,
  append,
  clear,
  clock,
  dateTime,
  h,
  money,
  num,
  numInput,
  parseNumber,
  percent,
  price,
  relative,
  shortAddress,
  time,
} from './dom.ts';
import type { Engine, EngineStatus, LogBuffer, LogEntry, SlotStatus } from './engine.ts';
import { type AppSettings, NETWORKS, type RangeSetting, ValidationError, applyGlobalPatch } from './settings.ts';

const STATUS_MS = 2000;
const APR_MS = 30_000;
/** APR younger than this is not read again by the timer (each check reads it anyway). */
const APR_FRESH_MS = 25_000;
const DIALOG_APR_MS = 20_000;
const READ_MS = 60_000;

const MODE_LABELS = { aus: 'Aus', beobachten: 'Nur beobachten', automatisch: 'Automatisch' } as const;
const COMPOUND_CHOICES = [0, 1, 2, 4, 6, 8, 12, 24];
const RANGE_CHIPS = [0.5, 1.5, 3.5, 10];
/** Start of the warning before something stops an open rebalance or compound; the caller says until when. */
const OPEN_OPERATION_WARNING =
  'Gerade läuft ein Rebalance oder Compound. Er bleibt dann an dieser Stelle stehen: schon abgezogene Token liegen im Wallet,';

export interface UiHooks {
  platform: AppPlatform;
  settings: AppSettings;
  log: LogBuffer;
  saveSettings(): void;
  /** Creates the engine for a key (after the setup or at the start). */
  startEngine(privateKey: string): Engine;
  setRunning(running: boolean): void;
  /** Applies changes of the app settings (throws ValidationError) and tells the background service. */
  updateAppSettings(patch: Record<string, unknown>): void;
  removeWallet(): Promise<void>;
}

export class AppUi {
  private engine?: Engine;
  private readonly main = h('main', { class: 'screen' });
  private readonly toastBox = h('div', { class: 'toasts', role: 'status' });
  private dialog?: HTMLElement;
  private dialogClosed?: () => void;
  private statusTimer?: ReturnType<typeof setInterval>;
  private aprTimer?: ReturnType<typeof setInterval>;
  private readTimer?: ReturnType<typeof setInterval>;
  private signature = '';
  private logShown = 40;
  private readonly openDetails = new Set<string>();
  private addValue = '';
  private found?: { id: string; pair: string; inRange: boolean }[];
  private adding = false;

  constructor(
    private readonly root: HTMLElement,
    private readonly hooks: UiHooks,
  ) {
    append(this.root, [this.main, this.toastBox]);
    document.addEventListener('visibilitychange', () => this.onVisible());
  }

  // ---------------------------------------------------------------- setup

  showSetup(): void {
    this.stopTimers();
    this.closeDialog(false);
    this.engine = undefined;
    this.hooks.platform.setSecure(true);
    clear(this.main);
    const settings = this.hooks.settings;
    const known = NETWORKS.some((entry) => entry.rpcUrl === settings.rpcUrl);
    const network = h(
      'select',
      { 'aria-label': 'Netzwerk' },
      ...NETWORKS.map((entry) => h('option', { value: entry.rpcUrl, selected: entry.rpcUrl === settings.rpcUrl }, entry.name)),
      h('option', { value: '', selected: !known }, 'Eigene RPC-URL …'),
    );
    const customRpc = h('input', { type: 'url', placeholder: 'https://…', value: known ? '' : settings.rpcUrl, autocomplete: 'off' });
    const customRow = h('label', { class: 'field' }, 'RPC-URL', customRpc);
    const syncCustom = () => customRow.classList.toggle('hidden', network.value !== '');
    network.addEventListener('change', syncCustom);
    syncCustom();

    const keyInput = secretField(3, 'Privater Schlüssel (64 Zeichen, mit oder ohne 0x)', 'Privater Schlüssel');
    const seedInput = secretField(4, '12 oder 24 Wörter, durch Leerzeichen getrennt', 'Seed-Phrase');
    const accounts = h('div', { class: 'accounts' });
    const message = h('p', { class: 'error', role: 'alert' });
    let chosen: { address: string; privateKey: string } | undefined;
    let mode: 'key' | 'seed' = 'key';

    const keyPane = h('div', {}, keyInput);
    const seedPane = h('div', { class: 'hidden' }, seedInput, accounts);
    const tabKey = h('button', { class: 'tab active', type: 'button' }, 'Privater Schlüssel');
    const tabSeed = h('button', { class: 'tab', type: 'button' }, 'Seed-Phrase');
    const selectTab = (next: 'key' | 'seed') => {
      mode = next;
      chosen = undefined;
      message.textContent = '';
      tabKey.classList.toggle('active', next === 'key');
      tabSeed.classList.toggle('active', next === 'seed');
      keyPane.classList.toggle('hidden', next !== 'key');
      seedPane.classList.toggle('hidden', next !== 'seed');
    };
    tabKey.addEventListener('click', () => selectTab('key'));
    tabSeed.addEventListener('click', () => selectTab('seed'));

    let shown = 0;
    let mnemonic: ReturnType<typeof parseSeedPhrase> | undefined;
    const moreButton = h('button', { type: 'button', class: 'link hidden' }, 'Weitere Konten');
    const showAccounts = (more: boolean) => {
      message.textContent = '';
      let phrase: ReturnType<typeof parseSeedPhrase>;
      try {
        phrase = mnemonic ?? parseSeedPhrase(seedInput.value);
      } catch (error) {
        message.textContent = errorText(error);
        return;
      }
      mnemonic = phrase;
      if (!more) {
        clear(accounts);
        shown = 0;
        chosen = undefined;
      }
      for (const account of previewAccounts(phrase, 5, shown)) {
        const radio = h('input', { type: 'radio', name: 'konto', value: String(account.index) });
        radio.addEventListener('change', () => {
          chosen = accountFromSeed(phrase, account.index);
        });
        accounts.appendChild(
          h('label', { class: 'account' }, radio, h('span', {}, `Konto ${account.index + 1}`), h('code', {}, shortAddress(account.address))),
        );
      }
      shown += 5;
      moreButton.classList.remove('hidden');
    };
    moreButton.addEventListener('click', () => showAccounts(true));
    seedInput.addEventListener('input', () => {
      mnemonic = undefined;
      chosen = undefined;
      clear(accounts);
      moreButton.classList.add('hidden');
    });
    append(seedPane, [
      h(
        'div',
        { class: 'row' },
        h('button', { type: 'button', class: 'secondary', onclick: () => showAccounts(false) }, 'Konten anzeigen'),
        moreButton,
      ),
    ]);

    const save = h('button', { type: 'button', class: 'primary wide' }, 'Speichern und weiter');
    save.addEventListener('click', () => {
      message.textContent = '';
      try {
        const account = mode === 'key' ? accountFromPrivateKey(keyInput.value) : chosen;
        if (!account) throw new WalletInputError('Lass dir die Konten anzeigen und wähle eins aus.');
        applyGlobalPatch(settings, { rpcUrl: network.value || customRpc.value });
        this.hooks.saveSettings();
        this.hooks.platform.vault.save(account.privateKey);
        keyInput.value = '';
        seedInput.value = '';
        mnemonic = undefined;
        chosen = undefined;
        this.showDashboard(this.hooks.startEngine(account.privateKey));
        this.toast(`Wallet ${shortAddress(account.address)} gespeichert.`);
      } catch (error) {
        message.textContent = errorText(error);
      }
    });

    append(this.main, [
      h('header', { class: 'top' }, h('h1', {}, 'Aero-Bot einrichten')),
      h(
        'section',
        { class: 'card note' },
        h('p', {}, 'Nimm am besten ein eigenes MetaMask-Konto nur für den Bot: mit den Positionen, die er verwalten soll, und etwas ETH für Gas.'),
        h(
          'p',
          {},
          'Der Schlüssel bleibt verschlüsselt auf diesem Handy (Android-Keystore). Die App kann weder Geld an fremde Adressen senden noch den Schlüssel wieder anzeigen. Von einer Seed-Phrase wird nur der Schlüssel des gewählten Kontos gespeichert, nicht die Phrase.',
        ),
      ),
      h('section', { class: 'card' }, h('label', { class: 'field' }, 'Netzwerk', network), customRow),
      h('section', { class: 'card' }, h('div', { class: 'tabs' }, tabKey, tabSeed), keyPane, seedPane, message, save),
    ]);
  }

  // ---------------------------------------------------------------- overview

  showDashboard(engine: Engine): void {
    this.engine = engine;
    this.hooks.platform.setSecure(false);
    this.render(true);
    this.startTimers();
    void this.refreshAprAll();
    void this.readAll();
  }

  /** Shows the current state (after each check, every few seconds and when the app comes to the front). */
  update(force = false): void {
    if (this.engine && document.visibilityState !== 'hidden' && !this.dialog) this.render(force);
  }

  private render(force = false): void {
    const engine = this.engine;
    if (!engine || isEditing(document.activeElement, this.main)) return;
    const status = engine.status();
    const background = this.hooks.platform.backgroundStatus();
    const settings = this.hooks.settings;
    const signature = JSON.stringify([
      status,
      background,
      settings.running,
      settings.keepAwake,
      settings.intervalSeconds,
      this.found,
      this.logShown,
      this.hooks.log.lastId(),
      Math.floor(Date.now() / 30_000), // relative times
    ]);
    if (!force && signature === this.signature) return;
    this.signature = signature;
    const scroll = window.scrollY;
    clear(this.main);
    append(this.main, [
      this.header(status),
      this.backgroundCard(status),
      this.totalCard(status),
      ...status.slots.map((slot) => this.slotCard(slot)),
      this.addCard(),
      this.logCard(status),
      h(
        'section',
        { class: 'card row space' },
        h('button', { type: 'button', class: 'secondary', onclick: () => this.settingsDialog() }, 'Einstellungen'),
        h('span', { class: 'small muted' }, `Version ${this.hooks.platform.appVersion()}`),
      ),
    ]);
    window.scrollTo(0, scroll);
  }

  private header(status: EngineStatus): HTMLElement {
    const state = status.connected ? 'ok' : status.networkError ? 'bad' : 'idle';
    return h(
      'header',
      { class: 'top' },
      h('h1', {}, 'Aero-Bot'),
      h(
        'div',
        { class: 'sub' },
        h('span', { class: `dot ${state}`, title: status.connected ? 'verbunden' : 'nicht verbunden' }),
        h('span', {}, status.chainName ?? 'verbindet …'),
        h(
          'button',
          {
            class: 'link',
            type: 'button',
            title: 'Adresse kopieren',
            onclick: () => {
              this.hooks.platform.copyText(status.address);
              this.toast('Adresse kopiert.');
            },
          },
          shortAddress(status.address),
        ),
        status.ethBalance === undefined ? null : h('span', {}, `${amount(Number(status.ethBalance))} ETH`),
      ),
      status.networkError ? h('p', { class: 'error small' }, `Netzwerk: ${status.networkError}`) : null,
    );
  }

  private backgroundCard(status: EngineStatus): HTMLElement {
    const settings = this.hooks.settings;
    const background = this.hooks.platform.backgroundStatus();
    const running = h('input', { type: 'checkbox', checked: settings.running, 'aria-label': 'Bot im Hintergrund' });
    const setRunning = (on: boolean) =>
      this.act(() => {
        this.hooks.setRunning(on);
        return on
          ? 'Der Bot läuft jetzt im Hintergrund, auch wenn die App geschlossen ist.'
          : 'Bot ist aus: es wird nichts mehr geprüft oder gesendet.';
      });
    running.addEventListener('change', () => {
      if (!running.checked && this.engine?.rebalanceOpen()) {
        running.checked = true; // stays on unless confirmed
        this.confirm('Bot ausschalten?', `${OPEN_OPERATION_WARNING} bis du den Bot wieder einschaltest.`, 'Trotzdem ausschalten', () =>
          setRunning(false),
        );
        return;
      }
      setRunning(running.checked);
    });
    const awake = h('input', { type: 'checkbox', checked: settings.keepAwake, 'aria-label': 'Handy wach halten' });
    awake.addEventListener('change', () => {
      this.act(() => {
        this.hooks.updateAppSettings({ keepAwake: awake.checked });
        return awake.checked ? 'Das Handy bleibt wach, solange der Bot läuft.' : 'Das Handy darf wieder schlafen.';
      });
    });
    const card = h(
      'section',
      { class: 'card' },
      switchRow('Bot im Hintergrund', running),
      h(
        'p',
        { class: 'small muted' },
        settings.running
          ? `Prüft alle ${num(settings.intervalSeconds, 0)} s über WLAN oder mobile Daten, auch bei geschlossener App. Letzte Prüfung: ${time(status.lastCycleAt)}.`
          : 'Aus: es wird nichts geprüft und nichts gesendet. Die Anzeige liest nur die Daten.',
      ),
    );
    if (background) {
      append(card, [
        permissionRow('Benachrichtigungen', background.notifications, 'Erlauben', () => this.hooks.platform.requestNotifications()),
        permissionRow('Akku-Optimierung aus (läuft auch im Standby)', background.batteryOptimizationOff, 'Ausschalten', () =>
          this.hooks.platform.requestBatteryExemption(),
        ),
        permissionRow('Genaue Weckzeiten', background.exactAlarms, 'Erlauben', () => this.hooks.platform.requestExactAlarms()),
      ]);
    }
    append(card, [
      switchRow('Handy wach halten', awake),
      h(
        'p',
        { class: 'small muted' },
        'Reagiert auch im Tiefschlaf sofort, braucht aber deutlich mehr Akku. Ohne: im Tiefschlaf prüft Android eventuell nur alle 10–15 Minuten.',
      ),
      this.details(
        'hersteller',
        'Hinweis für Xiaomi, Samsung, Huawei, Oppo …',
        h(
          'p',
          { class: 'small' },
          'Manche Hersteller beenden Apps im Hintergrund trotzdem. Stell dann in den App-Einstellungen unter Akku „Keine Einschränkungen“ ein und erlaube „Autostart“, falls es das gibt.',
        ),
        h('button', { type: 'button', class: 'small-button', onclick: () => this.hooks.platform.openAppSettings() }, 'App-Einstellungen öffnen'),
      ),
    ]);
    return card;
  }

  private totalCard(status: EngineStatus): HTMLElement | null {
    const total = status.total;
    if (!total) return null;
    return h(
      'section',
      { class: 'card' },
      h('h2', {}, 'Gewinn/Verlust aller Positionen'),
      h('p', { class: 'small muted' }, `Wert jetzt ${money(total.value)} · ${total.positions} ${total.positions === 1 ? 'Position' : 'Positionen'}`),
      pnlTable(total.pnl, total.unit),
      total.skipped ? h('p', { class: 'small muted' }, `${total.skipped} Position(en) ohne Dollarkurs sind nicht enthalten.`) : null,
    );
  }

  private slotCard(slot: SlotStatus): HTMLElement {
    const bot = slot.bot;
    const view = bot?.position;
    const title = view ? `${slot.label} · ${view.token0}/${view.token1}` : slot.label;
    const card = h('section', { class: 'card position' }, h('div', { class: 'row space' }, h('h2', {}, title), badge(slot)));

    const modes = h('div', { class: 'segmented', role: 'group', 'aria-label': 'Modus' });
    for (const mode of ['aus', 'beobachten', 'automatisch'] as const) {
      modes.appendChild(
        h(
          'button',
          {
            type: 'button',
            class: slot.settings.mode === mode ? 'active' : '',
            onclick: () => {
              if (slot.settings.mode === mode) return;
              if (slot.settings.mode === 'automatisch' && this.engine!.positionRebalanceOpen(slot.id)) {
                // only "Automatisch" finishes an open rebalance
                this.confirm(
                  `Auf „${MODE_LABELS[mode]}“ stellen?`,
                  `${OPEN_OPERATION_WARNING} bis du wieder auf „Automatisch“ stellst.`,
                  'Trotzdem umstellen',
                  () => this.setMode(slot.id, mode),
                );
              } else if (mode === 'automatisch') {
                this.confirm(
                  'Automatisch handeln?',
                  'Der Bot sendet dann selbst Transaktionen: Rebalance, wenn die Position außerhalb der Range ist, und Auto-Compound. Lass ihn vorher am besten eine Weile „Nur beobachten“.',
                  'Ja, automatisch',
                  () => this.setMode(slot.id, mode),
                );
              } else {
                this.setMode(slot.id, mode);
              }
            },
          },
          MODE_LABELS[mode],
        ),
      );
    }
    card.appendChild(modes);

    if (slot.error) card.appendChild(h('p', { class: 'error' }, slot.error));
    if (bot?.paused) card.appendChild(h('p', { class: 'error' }, `Angehalten: ${bot.paused}`));
    if (slot.lastError) card.appendChild(h('p', { class: 'warning small' }, slot.lastError));
    if (bot?.rebalance) {
      const rb = bot.rebalance;
      card.appendChild(
        h(
          'p',
          { class: 'progress' },
          `${rb.kind === 'compound' ? 'Compound' : 'Rebalance'} läuft seit ${time(rb.startedAt)}: ${rb.stepName}`,
          rb.retryAt ? ` (Pause bis ${time(rb.retryAt)})` : '',
          rb.pendingTx?.startsWith('https://') ? this.linkButton(rb.pendingTx, 'Transaktion ansehen') : null,
        ),
      );
    }

    if (view && bot) {
      append(card, [
        h(
          'div',
          { class: 'grid' },
          kv('Preis', `${price(view.price)} ${view.token1} je ${view.token0}`),
          kv('Range jetzt', `${price(view.range.priceLower)} – ${price(view.range.priceUpper)}`),
          kv('Status', view.empty ? 'leer' : view.inRange ? 'im Bereich' : 'außerhalb der Range'),
          kv('Wert', view.totalValue !== undefined && view.unit ? money(view.totalValue, view.unit) : `${amount(view.value)} ${view.token1}`),
          kv('Bestand', `${amount(view.amount0)} ${view.token0} + ${amount(view.amount1)} ${view.token1}`),
          view.staked
            ? kv('Offene Rewards', view.rewards === undefined ? '–' : `${amount(view.rewards)} ${view.rewardSymbol ?? 'AERO'}`)
            : kv('Offene Gebühren', `${amount(view.fees0)} ${view.token0} + ${amount(view.fees1)} ${view.token1}`),
          kv('Gestaked', view.staked ? 'ja (verdient AERO)' : view.hasGauge ? 'nein (verdient Gebühren)' : 'kein Gauge'),
          view.penaltyEndBlock ? kv('Mindest-Stakezeit bis', `Block ${view.penaltyEndBlock}`) : null,
        ),
        this.aprBlock(slot, view),
        this.rangeBlock(slot, view),
        this.compoundBlock(slot, bot),
        view.pnl?.length ? h('h3', {}, `Gewinn/Verlust (${view.unit === 'USD' ? 'US-Dollar' : view.unit})`) : null,
        view.pnl?.length ? pnlTable(view.pnl, view.unit) : null,
      ]);
    } else if (!slot.error) {
      card.appendChild(h('p', { class: 'muted' }, 'Daten werden gelesen …'));
    }

    const actions = h('div', { class: 'actions' });
    if (slot.error || bot?.paused) {
      actions.appendChild(
        h('button', { type: 'button', class: 'primary', onclick: () => this.act(() => this.engine!.resume(slot.id), 'Fortgesetzt.') }, 'Fortsetzen'),
      );
    }
    if (view && !bot?.rebalance) {
      actions.appendChild(
        h(
          'button',
          {
            type: 'button',
            class: 'secondary',
            onclick: () => {
              if (!this.botRunning()) return;
              this.confirm(
                'Jetzt neu aufstellen?',
                slot.settings.mode === 'automatisch'
                  ? 'Der Bot zieht die Liquidität ab und legt die Position mit der eingestellten Range um den aktuellen Preis neu an, auch wenn sie gerade im Bereich ist.'
                  : 'Im Modus „Nur beobachten“ zeigt der Bot im Protokoll nur, was er tun würde.',
                'Neu aufstellen',
                () => this.act(() => this.engine!.requestRebalance(slot.id)),
              );
            },
          },
          'Jetzt neu aufstellen',
        ),
      );
    }
    actions.appendChild(h('button', { type: 'button', class: 'secondary', onclick: () => this.slotSettingsDialog(slot) }, 'Einstellungen'));
    actions.appendChild(
      h(
        'button',
        {
          type: 'button',
          class: 'danger-link',
          onclick: () => {
            const open = this.engine!.positionRebalanceOpen(slot.id);
            this.confirm(
              'Position entfernen?',
              open
                ? 'Bei dieser Position ist ein Rebalance oder Compound noch nicht fertig. Entfernst du sie jetzt, bleiben die schon abgezogenen Token im Wallet liegen und der Bot kümmert sich nicht mehr darum. Lass ihn besser erst fertig laufen.'
                : 'Der Bot verwaltet sie dann nicht mehr. Die Position selbst bleibt, wie sie ist.',
              open ? 'Trotzdem entfernen' : 'Entfernen',
              () => this.act(() => this.engine!.removePosition(slot.id, open), 'Entfernt.'),
            );
          },
        },
        'Entfernen',
      ),
    );
    card.appendChild(actions);

    if (bot?.history.length) {
      const list = h('ul', { class: 'history' });
      for (const entry of bot.history.slice(0, 10)) {
        list.appendChild(
          h(
            'li',
            {},
            `${dateTime(entry.at)} ${entry.kind === 'compound' ? 'Compound' : 'Rebalance'}${entry.manual ? ' (von Hand)' : ''}: `,
            entry.kind === 'compound' ? `#${entry.newTokenId}` : `#${entry.oldTokenId} → #${entry.newTokenId}`,
            entry.kind !== 'compound' && entry.priceLower !== undefined ? ` (${price(entry.priceLower)} – ${price(entry.priceUpper)})` : '',
          ),
        );
      }
      card.appendChild(this.details(`verlauf-${slot.id}`, 'Verlauf', list));
    }
    return card;
  }

  private aprBlock(slot: SlotStatus, view: PositionView): HTMLElement {
    const apr = view.apr;
    const refresh = h('button', { type: 'button', class: 'icon', title: 'APR neu lesen', 'aria-label': 'APR neu lesen' }, '↻');
    refresh.addEventListener('click', async () => {
      refresh.disabled = true;
      refresh.classList.add('spin');
      try {
        await this.engine!.refreshApr(slot.id);
      } catch (error) {
        this.toast(errorText(error), true);
      }
      this.render(true);
    });
    if (!apr) {
      return h('div', { class: 'block apr' }, h('div', { class: 'row space' }, h('h3', {}, 'APR'), refresh), h('p', { class: 'muted' }, 'Wird gelesen …'));
    }
    const cell = (label: string, value: number | undefined, active: boolean) =>
      h(
        'div',
        { class: `apr-cell${active ? ' active' : ''}` },
        h('span', { class: 'label' }, label),
        h('strong', {}, value === undefined ? '–' : percent(value)),
        active ? h('span', { class: 'label' }, 'verdient gerade') : null,
      );
    const current = apr.current;
    return h(
      'div',
      { class: 'block apr' },
      h('div', { class: 'row space' }, h('h3', {}, 'APR live'), h('span', { class: 'small muted row' }, `Stand ${clock(apr.updatedAt)}`, refresh)),
      h(
        'div',
        { class: 'apr-cells' },
        cell(`${apr.rewardSymbol}-Rewards (gestaked)`, current.aero, current.earning === 'aero'),
        cell('Gebühren (ungestaked)', current.fees, current.earning === 'gebuehren'),
      ),
      h(
        'p',
        { class: 'small muted' },
        current.earning === 'nichts'
          ? 'Die Position verdient gerade nichts (außerhalb der Range oder leer).'
          : `Verdient gerade ${current.earning === 'aero' ? `${apr.rewardSymbol}-Rewards` : 'Handelsgebühren'}${
              current.perDayUsd !== undefined ? `, etwa ${money(current.perDayUsd)} pro Tag` : ''
            }.${apr.windowHours ? ` Gemessen über die letzten ${num(apr.windowHours, 1)} h.` : ''}`,
      ),
      ...apr.notes.map((note) => h('p', { class: 'small muted' }, note)),
    );
  }

  private rangeBlock(slot: SlotStatus, view: PositionView): HTMLElement {
    const range = slot.settings.range;
    const text =
      range.art === 'manuell'
        ? `manuell: −${num(range.unten)} % / +${num(range.oben)} % um den Preis`
        : `wie beim Start: ±${num(view.start?.percent ?? view.next.below)} % um den Preis`;
    return h(
      'div',
      { class: 'block' },
      h(
        'div',
        { class: 'row space' },
        h('h3', {}, 'Range beim Rebalance'),
        h('button', { type: 'button', class: 'small-button', onclick: () => this.rangeDialog(slot) }, 'Range & APR'),
      ),
      h('p', {}, text),
      h('p', { class: 'small muted' }, `Neue Range beim aktuellen Preis: ${price(view.next.priceLower)} – ${price(view.next.priceUpper)} ${view.token1}`),
    );
  }

  private compoundBlock(slot: SlotStatus, bot: BotStatus): HTMLElement {
    const compound = bot.compound;
    const next = compound.next && compound.next > Date.now() ? relative(compound.next) : 'fällig';
    const text =
      compound.hours > 0
        ? `spätestens alle ${compound.hours} h · letzter ${compound.last ? relative(compound.last) : '–'} · nächster ${next}`
        : 'aus';
    return h(
      'div',
      { class: 'block' },
      h(
        'div',
        { class: 'row space' },
        h('h3', {}, 'Auto-Compound'),
        bot.rebalance
          ? null
          : h(
              'button',
              {
                type: 'button',
                class: 'small-button',
                onclick: () => {
                  if (this.botRunning()) this.act(() => this.engine!.requestCompound(slot.id));
                },
              },
              'Jetzt compounden',
            ),
      ),
      h('p', {}, text),
      bot.gasEth ? h('p', { class: 'small muted' }, `Gas bisher: ${amount(bot.gasEth)} ETH`) : null,
    );
  }

  private addCard(): HTMLElement {
    const input = h('input', {
      type: 'text',
      inputmode: 'numeric',
      placeholder: 'Nummer, z. B. 12345',
      autocomplete: 'off',
      value: this.addValue,
      'aria-label': 'Positionsnummer',
    });
    input.addEventListener('input', () => {
      this.addValue = input.value;
    });
    const card = h(
      'section',
      { class: 'card' },
      h('h2', {}, 'Position hinzufügen'),
      h('p', { class: 'small muted' }, 'Die Nummer steht auf aero.xyz bei der Position. Gestakte Positionen findet die Suche nicht, die gehen nur mit Nummer.'),
      h('div', { class: 'row' }, input, h('button', { type: 'button', class: 'primary', onclick: () => void this.add(input.value) }, 'Hinzufügen')),
      h('button', { type: 'button', class: 'link', onclick: () => void this.search() }, 'Ungestakte Positionen der Wallet suchen'),
    );
    if (this.found?.length) {
      const list = h('div', { class: 'found' });
      for (const entry of this.found) {
        list.appendChild(
          h(
            'button',
            { type: 'button', class: 'secondary', onclick: () => void this.add(entry.id) },
            `#${entry.id} ${entry.pair} ${entry.inRange ? '(im Bereich)' : '(außerhalb)'}`,
          ),
        );
      }
      card.appendChild(list);
    }
    return card;
  }

  private async add(id: string): Promise<void> {
    if (this.adding || !this.engine) return;
    this.adding = true;
    this.toast('Position wird geladen …');
    try {
      await this.engine.addPosition(id);
      this.addValue = '';
      this.found = this.found?.filter((entry) => entry.id !== id);
      this.toast('Position hinzugefügt. Sie startet im Modus „Nur beobachten“.');
      void this.refreshAprAll();
    } catch (error) {
      this.toast(errorText(error), true);
    } finally {
      this.adding = false;
      this.render(true);
    }
  }

  private async search(): Promise<void> {
    if (!this.engine) return;
    this.toast('Suche Positionen der Wallet …');
    try {
      this.found = await this.engine.findPositions();
      if (!this.found.length) this.toast('Keine weiteren ungestakten Positionen gefunden.');
    } catch (error) {
      this.toast(errorText(error), true);
    }
    this.render(true);
  }

  private logCard(status: EngineStatus): HTMLElement {
    const labels = new Map(status.slots.map((slot) => [slot.id, slot.label]));
    const entries = this.hooks.log.since(0).slice(-this.logShown).reverse();
    const list = h('ul', { class: 'log' }, ...entries.map((entry) => logLine(entry, labels)));
    return h(
      'section',
      { class: 'card' },
      this.details(
        'protokoll',
        'Protokoll',
        list,
        h(
          'button',
          {
            type: 'button',
            class: 'link',
            onclick: () => {
              this.logShown += 100;
              this.render(true);
            },
          },
          'Ältere Einträge',
        ),
      ),
    );
  }

  // ---------------------------------------------------------------- dialogs

  private rangeDialog(slot: SlotStatus): void {
    const engine = this.engine!;
    const current = slot.settings.range;
    const below = h('input', {
      type: 'text',
      inputmode: 'decimal',
      value: current.art === 'manuell' ? numInput(current.unten, 4) : '',
      'aria-label': 'Abstand nach unten in Prozent',
    });
    const above = h('input', {
      type: 'text',
      inputmode: 'decimal',
      value: current.art === 'manuell' ? numInput(current.oben, 4) : '',
      'aria-label': 'Abstand nach oben in Prozent',
    });
    const startRadio = h('input', { type: 'radio', name: 'range', checked: current.art === 'start' });
    const manualRadio = h('input', { type: 'radio', name: 'range', checked: current.art === 'manuell' });
    const manualFields = h('div', { class: 'row' }, h('label', { class: 'field' }, 'unten −%', below), h('label', { class: 'field' }, 'oben +%', above));
    const stake = h(
      'select',
      { 'aria-label': 'Erträge' },
      h('option', { value: 'auto', selected: slot.settings.stake === 'auto' }, 'wie bisher (gestaked bleibt gestaked)'),
      h('option', { value: 'ja', selected: slot.settings.stake === 'ja' }, 'AERO-Rewards (staken)'),
      h('option', { value: 'nein', selected: slot.settings.stake === 'nein' }, 'Handelsgebühren (nicht staken)'),
    );
    const table = h('div', { class: 'apr-table' }, h('p', { class: 'muted' }, 'APR wird gelesen …'));
    const stamp = h('span', { class: 'small muted' });
    const message = h('p', { class: 'error' });

    const readManual = (): { below: number; above: number } | undefined => {
      const b = parseNumber(below.value);
      const a = parseNumber(above.value);
      return b > 0 && b < 100 && a > 0 && a <= 1000 ? { below: b, above: a } : undefined;
    };
    const choice = (): RangeSetting => {
      if (startRadio.checked) return { art: 'start' };
      const manual = readManual();
      if (!manual) throw new ValidationError('Trag unten und oben den Abstand vom Preis in % ein, z. B. 0,5 und 0,5.');
      return { art: 'manuell', unten: manual.below, oben: manual.above };
    };
    const syncFields = () => manualFields.classList.toggle('disabled', !manualRadio.checked);

    const rows: { range: AprRange; row: HTMLElement }[] = [];
    const highlight = () => {
      const manual = readManual();
      for (const { range, row } of rows) {
        const selected =
          range.source === 'start'
            ? startRadio.checked
            : manualRadio.checked && manual !== undefined && near(range.below, manual.below) && near(range.above, manual.above);
        row.classList.toggle('selected', selected);
      }
    };
    const pick = (range: AprRange) => {
      if (range.source === 'start') {
        startRadio.checked = true;
      } else {
        manualRadio.checked = true;
        below.value = numInput(range.below, 4);
        above.value = numInput(range.above, 4);
      }
      syncFields();
      highlight();
    };
    const renderTable = (apr: AprView | undefined) => {
      clear(table);
      rows.length = 0;
      if (!apr) {
        table.appendChild(h('p', { class: 'muted' }, 'Keine Daten (Netzwerk?).'));
        stamp.textContent = '';
        return;
      }
      stamp.textContent = `Stand ${clock(apr.updatedAt)}`;
      table.appendChild(
        h('div', { class: 'apr-row head' }, h('span', {}, 'Range'), h('span', {}, `${apr.rewardSymbol}-APR`), h('span', {}, 'Gebühren-APR')),
      );
      for (const range of apr.ranges) {
        const label = near(range.below, range.above) ? `±${num(range.below)} %` : `−${num(range.below)} / +${num(range.above)} %`;
        const tag = { start: 'Start', manuell: 'eingestellt', eingabe: 'Eingabe', vorschlag: '' }[range.source];
        const row = h(
          'button',
          { type: 'button', class: 'apr-row', onclick: () => pick(range) },
          h('span', {}, h('strong', {}, label), tag ? h('em', {}, ` ${tag}`) : null, h('small', {}, `${price(range.priceLower)} – ${price(range.priceUpper)}`)),
          h('span', {}, percent(range.aero)),
          h('span', {}, percent(range.fees)),
        );
        rows.push({ range, row });
        table.appendChild(row);
      }
      highlight();
      table.appendChild(
        h(
          'p',
          { class: 'small muted' },
          `Schätzung für ${money(apr.referenceUsd)} Einsatz mit der Liquidität und den Kursen von jetzt, solange der Preis in der Range bleibt. ${apr.rewardSymbol}-Rewards gibt es nur gestaked, Gebühren nur ungestaked. Je enger die Range, desto höher die APR, aber desto öfter wird rebalanced.`,
        ),
      );
      for (const note of apr.notes) table.appendChild(h('p', { class: 'small muted' }, note));
    };

    let loading = false;
    let again = false;
    let closed = false;
    const loadApr = async () => {
      if (closed) return;
      if (loading) {
        // the input changed during a read: read again with it afterwards
        again = true;
        return;
      }
      loading = true;
      stamp.textContent = 'liest …';
      try {
        const manual = readManual();
        renderTable(await engine.refreshApr(slot.id, manualRadio.checked && manual ? [manual] : []));
        message.textContent = '';
      } catch (error) {
        message.textContent = errorText(error);
        stamp.textContent = '';
      } finally {
        loading = false;
      }
      if (again) {
        again = false;
        void loadApr();
      }
    };
    for (const input of [startRadio, manualRadio]) {
      input.addEventListener('change', () => {
        syncFields();
        highlight();
        if (manualRadio.checked && readManual()) void loadApr();
      });
    }
    for (const input of [below, above]) {
      input.addEventListener('change', () => {
        manualRadio.checked = true;
        syncFields();
        void loadApr();
      });
    }
    syncFields();
    const chips = h(
      'div',
      { class: 'chips' },
      ...RANGE_CHIPS.map((p) =>
        h(
          'button',
          {
            type: 'button',
            class: 'chip',
            onclick: () => {
              manualRadio.checked = true;
              below.value = numInput(p);
              above.value = numInput(p);
              syncFields();
              void loadApr();
            },
          },
          `±${num(p)} %`,
        ),
      ),
    );
    const timer = setInterval(() => {
      if (!loading && document.visibilityState !== 'hidden') void loadApr();
    }, DIALOG_APR_MS);
    const start = slot.bot?.position?.start;
    this.openDialog(
      `Range & APR · ${slot.label}`,
      [
        h('label', { class: 'option' }, startRadio, h('span', {}, `Wie beim Start: ${start ? `±${num(start.percent)} %` : 'Breite der ersten Position'}`)),
        h('label', { class: 'option' }, manualRadio, h('span', {}, 'Manuell')),
        manualFields,
        chips,
        h(
          'div',
          { class: 'row space' },
          h('h3', {}, 'APR je Range'),
          h('span', { class: 'row' }, stamp, h('button', { type: 'button', class: 'icon', 'aria-label': 'APR neu lesen', onclick: () => void loadApr() }, '↻')),
        ),
        table,
        h('label', { class: 'field' }, 'Erträge (gilt ab dem nächsten Rebalance oder Compound)', stake),
        h(
          'p',
          { class: 'small muted' },
          'Die Range gilt ab dem nächsten Rebalance. Die laufende Position bleibt, wie sie ist (außer du stellst sie mit „Jetzt neu aufstellen“ sofort neu auf).',
        ),
        message,
      ],
      'Speichern',
      () => {
        try {
          engine.updatePosition(slot.id, { range: choice(), stake: stake.value });
          this.toast('Gespeichert. Gilt ab dem nächsten Rebalance.');
          return true;
        } catch (error) {
          message.textContent = errorText(error);
          return false;
        }
      },
      () => {
        closed = true;
        clearInterval(timer);
      },
    );
    void loadApr();
  }

  private slotSettingsDialog(slot: SlotStatus): void {
    const s = slot.settings;
    const compound = h(
      'select',
      { 'aria-label': 'Auto-Compound' },
      ...COMPOUND_CHOICES.map((hours) => h('option', { value: String(hours), selected: s.compoundHours === hours }, hours === 0 ? 'aus' : `spätestens alle ${hours} h`)),
    );
    if (!COMPOUND_CHOICES.includes(s.compoundHours)) {
      compound.appendChild(h('option', { value: String(s.compoundHours), selected: true }, `spätestens alle ${s.compoundHours} h`));
    }
    const wait = h('input', { type: 'number', min: '0', max: '1440', value: String(s.waitMinutes), inputmode: 'numeric' });
    const slippage = h('input', { type: 'text', inputmode: 'decimal', value: numInput(s.slippagePercent, 2) });
    const message = h('p', { class: 'error' });
    this.openDialog(
      `Einstellungen · ${slot.label}`,
      [
        h('label', { class: 'field' }, 'Auto-Compound (Gebühren bzw. AERO wieder einzahlen)', compound),
        h(
          'p',
          { class: 'small muted' },
          'Nach der eingestellten Zeit zahlt der Bot die Erträge wieder ein, sobald sie mindestens doppelt so viel wert sind wie das Gas. „Jetzt compounden“ ignoriert diese Grenze.',
        ),
        h('label', { class: 'field' }, 'Wartezeit außerhalb der Range vor dem Rebalance (Minuten)', wait),
        h('label', { class: 'field' }, 'Slippage (%)', slippage),
        message,
      ],
      'Speichern',
      () => {
        try {
          this.engine!.updatePosition(slot.id, {
            compoundHours: Number(compound.value),
            waitMinutes: wait.value,
            slippagePercent: slippage.value,
          });
          this.toast('Gespeichert.');
          return true;
        } catch (error) {
          message.textContent = errorText(error);
          return false;
        }
      },
    );
  }

  private settingsDialog(): void {
    const settings = this.hooks.settings;
    const known = NETWORKS.some((entry) => entry.rpcUrl === settings.rpcUrl);
    const rpc = h('input', { type: 'url', value: settings.rpcUrl, autocomplete: 'off' });
    const network = h(
      'select',
      { 'aria-label': 'Netzwerk' },
      ...NETWORKS.map((entry) => h('option', { value: entry.rpcUrl, selected: entry.rpcUrl === settings.rpcUrl }, entry.name)),
      h('option', { value: '', selected: !known }, 'Eigene RPC-URL'),
    );
    network.addEventListener('change', () => {
      if (network.value) rpc.value = network.value;
    });
    const interval = h('input', { type: 'number', min: '30', max: '3600', value: String(settings.intervalSeconds), inputmode: 'numeric' });
    const gas = h('input', { type: 'text', inputmode: 'decimal', value: numInput(settings.maxGasGwei, 4) });
    const perDay = h('input', { type: 'number', min: '0', max: '1000', value: String(settings.maxRebalancesPerDay), inputmode: 'numeric' });
    const token = h('input', {
      type: 'password',
      placeholder: settings.telegramToken ? 'gespeichert (leer lassen = behalten)' : 'optional',
      autocomplete: 'off',
    });
    const chat = h('input', { type: 'text', value: settings.telegramChatId ?? '', placeholder: 'optional', autocomplete: 'off' });
    const message = h('p', { class: 'error' });
    const apply = () => {
      const values: Record<string, unknown> = {
        rpcUrl: rpc.value,
        intervalSeconds: interval.value,
        maxGasGwei: gas.value,
        maxRebalancesPerDay: perDay.value,
        telegramChatId: chat.value,
      };
      if (token.value.trim()) values.telegramToken = token.value;
      this.hooks.updateAppSettings(values);
    };
    const test = h('button', { type: 'button', class: 'secondary' }, 'Speichern und Telegram testen');
    test.addEventListener('click', async () => {
      message.textContent = '';
      try {
        apply();
        const sent = await this.engine!.testTelegram();
        this.toast(sent ? 'Telegram-Testnachricht gesendet.' : 'Telegram hat nicht geklappt, siehe Protokoll.', !sent);
      } catch (error) {
        message.textContent = errorText(error);
      }
    });
    const removeWallet = h('button', { type: 'button', class: 'danger' }, 'Wallet entfernen');
    removeWallet.addEventListener('click', () => {
      const open = this.engine?.rebalanceOpen();
      this.confirm(
        'Wallet aus der App entfernen?',
        'Der Schlüssel wird von diesem Handy gelöscht und alle Positionen werden aus der App entfernt. Positionen und Guthaben auf der Chain bleiben, wie sie sind.' +
          (open ? ' Achtung: Gerade läuft ein Rebalance oder Compound. Was schon abgezogen ist, bleibt dann in der Wallet, bis du es selbst wieder einzahlst.' : ''),
        'Entfernen',
        async () => {
          try {
            await this.hooks.removeWallet();
            this.toast('Wallet entfernt.');
          } catch (error) {
            this.toast(errorText(error), true);
          }
        },
      );
    });
    this.openDialog(
      'Einstellungen',
      [
        h('label', { class: 'field' }, 'Netzwerk', network),
        h('label', { class: 'field' }, 'RPC-URL (eine eigene von Alchemy, QuickNode o. ä. ist zuverlässiger)', rpc),
        h('label', { class: 'field' }, 'Prüfintervall in Sekunden (30 bis 3600)', interval),
        h('label', { class: 'field' }, 'Höchste Base-Fee in gwei (0 = egal)', gas),
        h('label', { class: 'field' }, 'Höchstens Rebalances in 24 h (0 = kein Limit)', perDay),
        h('label', { class: 'field' }, 'Telegram-Bot-Token (optional)', token),
        h('label', { class: 'field' }, 'Telegram-Chat-ID (optional)', chat),
        h('div', { class: 'actions' }, test),
        message,
        h('h3', {}, 'Wallet'),
        h('p', { class: 'small muted break' }, this.engine?.address ?? ''),
        removeWallet,
      ],
      'Speichern',
      () => {
        try {
          apply();
          this.toast('Gespeichert.');
          return true;
        } catch (error) {
          message.textContent = errorText(error);
          return false;
        }
      },
    );
  }

  private confirm(title: string, text: string, action: string, onConfirm: () => void | Promise<void>): void {
    this.openDialog(title, [h('p', {}, text)], action, () => {
      void onConfirm();
      return true;
    });
  }

  private openDialog(title: string, content: Child[], action: string, onAction: () => boolean, onClose?: () => void): void {
    this.closeDialog(false);
    const box = h(
      'div',
      { class: 'overlay' },
      h(
        'div',
        { class: 'dialog', role: 'dialog', 'aria-label': title },
        h('h2', {}, title),
        ...content,
        h(
          'div',
          { class: 'actions end' },
          h('button', { type: 'button', class: 'secondary', onclick: () => this.closeDialog(true) }, 'Abbrechen'),
          h(
            'button',
            {
              type: 'button',
              class: 'primary',
              onclick: () => {
                // the action may have opened the next dialog already
                if (onAction() && this.dialog === box) this.closeDialog(true);
              },
            },
            action,
          ),
        ),
      ),
    );
    this.dialog = box;
    this.dialogClosed = onClose;
    this.root.appendChild(box);
    document.body.classList.add('modal');
  }

  private closeDialog(render: boolean): void {
    const closed = this.dialogClosed;
    this.dialogClosed = undefined;
    closed?.();
    this.dialog?.remove();
    this.dialog = undefined;
    document.body.classList.remove('modal');
    if (render) this.render(true);
  }

  /** Back button of the phone: closes an open dialog. True if there was one. */
  back(): boolean {
    if (!this.dialog) return false;
    this.closeDialog(true);
    return true;
  }

  // ---------------------------------------------------------------- helpers

  private setMode(id: string, mode: string): void {
    this.act(() => {
      this.engine!.updatePosition(id, { mode });
      if (mode === 'automatisch' && !this.hooks.settings.running) return 'Modus gespeichert. Schalte oben noch „Bot im Hintergrund“ ein.';
      return 'Modus gespeichert.';
    });
  }

  /** Actions that send transactions need the running bot. */
  private botRunning(): boolean {
    if (this.hooks.settings.running) return true;
    this.toast('Schalte zuerst oben „Bot im Hintergrund“ ein.', true);
    return false;
  }

  private act(action: () => unknown, success?: string): void {
    try {
      const result = action();
      const text = typeof result === 'string' ? result : success;
      if (text) this.toast(text);
    } catch (error) {
      this.toast(errorText(error), true);
    }
    this.render(true);
  }

  private details(key: string, summary: string, ...content: Child[]): HTMLDetailsElement {
    const element = h('details', {}, h('summary', {}, summary), ...content);
    element.open = this.openDetails.has(key);
    element.addEventListener('toggle', () => {
      if (element.open) this.openDetails.add(key);
      else this.openDetails.delete(key);
    });
    return element;
  }

  private linkButton(url: string, text: string): HTMLElement {
    return h('button', { type: 'button', class: 'link', onclick: () => this.hooks.platform.openUrl(url) }, ` ${text}`);
  }

  toast(text: string, error = false): void {
    const item = h('div', { class: `toast${error ? ' bad' : ''}` }, text);
    this.toastBox.appendChild(item);
    // at most two at a time, so they never pile up over a dialog
    while (this.toastBox.children.length > 2) this.toastBox.firstElementChild!.remove();
    setTimeout(() => item.remove(), error ? 7000 : 3500);
  }

  private async refreshAprAll(): Promise<void> {
    const engine = this.engine;
    if (!engine || document.visibilityState === 'hidden') return;
    for (const slot of engine.status().slots) {
      const apr = slot.bot?.position?.apr;
      if (slot.error || (apr && Date.now() - apr.updatedAt < APR_FRESH_MS)) continue;
      try {
        await engine.refreshApr(slot.id);
      } catch {
        // the next check shows the problem
      }
    }
    this.update();
  }

  private async readAll(): Promise<void> {
    if (!this.engine || this.hooks.settings.running || document.visibilityState === 'hidden') return;
    await this.engine.refreshAll();
    this.update();
  }

  private startTimers(): void {
    this.stopTimers();
    this.statusTimer = setInterval(() => this.update(), STATUS_MS);
    this.aprTimer = setInterval(() => void this.refreshAprAll(), APR_MS);
    this.readTimer = setInterval(() => void this.readAll(), READ_MS);
  }

  private stopTimers(): void {
    clearInterval(this.statusTimer);
    clearInterval(this.aprTimer);
    clearInterval(this.readTimer);
  }

  private onVisible(): void {
    if (document.visibilityState === 'hidden' || !this.engine) return;
    this.update(true);
    void this.refreshAprAll();
    void this.readAll();
  }
}

function secretField(rows: number, placeholder: string, label: string): HTMLTextAreaElement {
  const field = h('textarea', { rows, placeholder, autocomplete: 'off', spellcheck: false, 'aria-label': label, class: 'secret' });
  // no capital letters, corrections or learned words from the keyboard
  field.setAttribute('autocapitalize', 'off');
  field.setAttribute('autocorrect', 'off');
  return field;
}

function switchRow(label: string, input: HTMLInputElement): HTMLElement {
  return h('label', { class: 'switch' }, h('span', { class: 'big' }, label), input, h('span', { class: 'slider' }));
}

function permissionRow(label: string, ok: boolean, action: string, onClick: () => void): HTMLElement {
  return h(
    'div',
    { class: 'perm' },
    h('span', { class: ok ? 'good' : 'bad' }, ok ? '✓' : '!'),
    h('span', {}, label),
    ok ? null : h('button', { type: 'button', class: 'small-button', onclick: onClick }, action),
  );
}

function badge(slot: SlotStatus): HTMLElement {
  const bot = slot.bot;
  const view = bot?.position;
  if (slot.error || bot?.paused) return h('span', { class: 'badge bad' }, 'Angehalten');
  if (bot?.rebalance) return h('span', { class: 'badge busy' }, bot.rebalance.kind === 'compound' ? 'Compound läuft' : 'Rebalance läuft');
  if (!view) return h('span', { class: 'badge' }, '…');
  if (view.empty) return h('span', { class: 'badge bad' }, 'Leer');
  return view.inRange ? h('span', { class: 'badge ok' }, 'Im Bereich') : h('span', { class: 'badge warn' }, 'Außerhalb');
}

function kv(label: string, value: string): HTMLElement {
  return h('div', { class: 'kv' }, h('span', { class: 'label' }, label), h('span', {}, value));
}

function pnlTable(list: PnlValue[] | undefined, unit: string | undefined): HTMLElement {
  const table = h('div', { class: 'pnl' });
  for (const entry of list ?? []) {
    const cls = entry.amount > 0 ? 'good' : entry.amount < 0 ? 'bad' : '';
    table.appendChild(
      h(
        'div',
        { class: 'pnl-row' },
        h('span', {}, entry.label, entry.partial ? h('sup', {}, '*') : null),
        h('span', { class: cls }, money(entry.amount, unit ?? 'USD', true)),
        h('span', { class: `${cls} small` }, percent(entry.percent, true)),
      ),
    );
  }
  if (list?.some((entry) => entry.partial)) table.appendChild(h('p', { class: 'small muted' }, '* Position ist jünger: seit Beginn der Aufzeichnung.'));
  table.appendChild(h('p', { class: 'small muted' }, 'Wertänderung inkl. Kursänderung, Gebühren und Rewards, abzüglich Gas.'));
  return table;
}

function logLine(entry: LogEntry, labels: Map<string, string>): HTMLElement {
  const who = entry.slot ? labels.get(entry.slot) ?? entry.slot : undefined;
  return h('li', { class: entry.level }, h('time', {}, dateTime(entry.at)), ' ', who ? h('strong', {}, `${who} `) : null, entry.text);
}

/** True while the user types in a field of the page (a new rendering would throw the input away). */
function isEditing(element: Element | null, container: HTMLElement): boolean {
  if (!element || !container.contains(element)) return false;
  if (element instanceof HTMLTextAreaElement || element instanceof HTMLSelectElement) return true;
  return element instanceof HTMLInputElement && !['checkbox', 'radio', 'button'].includes(element.type);
}

function near(a: number, b: number): boolean {
  return Math.abs(a - b) < 1e-6;
}

export function errorText(error: unknown): string {
  if (error instanceof ValidationError || error instanceof WalletInputError) return error.message;
  return error instanceof Error ? error.message : String(error);
}
