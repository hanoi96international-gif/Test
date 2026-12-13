import { closeSync, existsSync, openSync, readFileSync, unlinkSync, writeSync } from 'node:fs';
import { JsonRpcProvider, Wallet, getAddress } from 'ethers';
import { Chain, describeError } from './chain.ts';
import { ConfigError, loadEnvFile, readConfig } from './config.ts';
import { createNotifier } from './notify.ts';
import { Rebalancer } from './rebalancer.ts';
import { StateStore } from './state.ts';

async function main(): Promise<void> {
  const oneShot = process.argv.includes('--einmal');
  loadEnvFile();
  const cfg = readConfig();
  if (oneShot) cfg.testMode = true; // a status check never sends transactions
  const out = createNotifier(oneShot ? undefined : cfg.telegramToken, cfg.telegramChatId);

  const provider = new JsonRpcProvider(cfg.rpcUrl, undefined, {
    staticNetwork: true,
    // ethers would otherwise answer identical calls (nonce, pool price) from a 250 ms cache
    cacheTimeout: -1,
    pollingInterval: 2000,
  });
  const network = await withTimeout(provider.getNetwork(), 20_000, `RPC ${rpcHost(cfg.rpcUrl)} antwortet nicht.`);
  const wallet = cfg.privateKey ? new Wallet(cfg.privateKey, provider) : undefined;
  const account = wallet?.address ?? getAddress(cfg.walletAddress!);
  if (wallet && cfg.walletAddress && cfg.walletAddress !== wallet.address) {
    out.warn(`WALLET_ADRESSE passt nicht zum PRIVATE_KEY. Ich nutze die Adresse des Schlüssels: ${wallet.address}`);
  }

  const chain = new Chain(provider, wallet, network.chainId, out.log);
  if (!oneShot) acquireLock(`${cfg.stateFile}.lock`);
  const bot = new Rebalancer(cfg, chain, new StateStore(cfg.stateFile, oneShot), out, account, oneShot);
  await bot.init();

  if (oneShot) {
    await bot.tick();
    return;
  }

  let stopping = false;
  let wake: (() => void) | undefined;
  const stop = () => {
    if (stopping) process.exit(130);
    stopping = true;
    out.log('Beende nach dem laufenden Durchlauf (nochmal Strg+C erzwingt das Beenden).');
    wake?.();
  };
  process.on('SIGINT', stop);
  process.on('SIGTERM', stop);

  let lastError = '';
  while (!stopping) {
    try {
      await bot.tick();
      lastError = '';
    } catch (error) {
      const message = describeError(error);
      if (error instanceof ConfigError) {
        await out.notify(`Bot gestoppt: ${message}`);
        break;
      }
      // network hiccups are normal; only report each new error once
      if (message !== lastError) out.warn(`Fehler beim Durchlauf: ${message}`);
      lastError = message;
    }
    if (stopping) break;
    await new Promise<void>((resolve) => {
      const timer = setTimeout(resolve, cfg.intervalSeconds * 1000);
      wake = () => {
        clearTimeout(timer);
        resolve();
      };
    });
  }
  provider.destroy();
}

/** Prevents two bots from managing the same position (and state file) at the same time. */
function acquireLock(path: string): void {
  if (existsSync(path)) {
    const pid = Number(readFileSync(path, 'utf8'));
    if (pid && isRunning(pid)) {
      throw new ConfigError(`Der Bot läuft schon (Prozess ${pid}). Zwei Bots für dieselbe Zustandsdatei sind nicht erlaubt.`);
    }
    unlinkSync(path);
  }
  const fd = openSync(path, 'wx');
  writeSync(fd, String(process.pid));
  closeSync(fd);
  process.on('exit', () => {
    try {
      unlinkSync(path);
    } catch {
      // already gone
    }
  });
}

function isRunning(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return (error as NodeJS.ErrnoException).code === 'EPERM';
  }
}

/** Host of the RPC URL only: many RPC URLs contain an API key. */
function rpcHost(url: string): string {
  try {
    return new URL(url).host;
  } catch {
    return '(RPC_URL ungültig)';
  }
}

function withTimeout<T>(promise: Promise<T>, ms: number, message: string): Promise<T> {
  return new Promise<T>((resolve, reject) => {
    const timer = setTimeout(() => reject(new ConfigError(message)), ms);
    promise.then(
      (value) => {
        clearTimeout(timer);
        resolve(value);
      },
      (error) => {
        clearTimeout(timer);
        reject(error);
      },
    );
  });
}

main().then(
  () => process.exit(0),
  (error) => {
    console.error(`Fehler: ${describeError(error)}`);
    process.exit(1);
  },
);
