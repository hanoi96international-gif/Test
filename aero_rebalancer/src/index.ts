import { existsSync } from 'node:fs';
import { JsonRpcProvider, Wallet, getAddress } from 'ethers';
import { Chain, describeError } from './chain.ts';
import { ConfigError, readConfig } from './config.ts';
import { fileDocument } from './files.ts';
import { acquireLock } from './lock.ts';
import { createNotifier } from './notify.ts';
import { Rebalancer } from './rebalancer.ts';
import { StateStore } from './state.ts';

function loadEnvFile(path = process.env.ENV_DATEI ?? '.env'): void {
  if (existsSync(path)) process.loadEnvFile(path);
}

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
  if (!oneShot) acquireLock(`${cfg.stateFile}.lock`, 'Der Bot');
  const bot = new Rebalancer(cfg, chain, new StateStore(fileDocument(cfg.stateFile), oneShot), out, account, { oneShot });

  if (oneShot) {
    await bot.init();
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

  let started = false;
  let lastError = '';
  while (!stopping) {
    try {
      // the start is tried again like any round: right after a server reboot the RPC is often not reachable yet
      if (!started) {
        await bot.init();
        started = true;
      }
      await bot.tick();
      lastError = '';
    } catch (error) {
      const message = describeError(error);
      if (error instanceof ConfigError) {
        await out.notify(`Bot gestoppt: ${message}`);
        process.exitCode = 1;
        break;
      }
      // network hiccups are normal; only report each new error once
      if (message !== lastError) out.warn(`Fehler beim ${started ? 'Durchlauf' : 'Start'}: ${message}`);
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
  () => process.exit(), // exit code 1 if the bot stopped on a setting (process.exitCode)
  (error) => {
    console.error(`Fehler: ${describeError(error)}`);
    process.exit(1);
  },
);
