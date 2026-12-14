// Wallet import for the app: private key or seed phrase (MetaMask derivation path). Only the private key of
// the chosen account is kept (in the phone's key store); the seed phrase is never stored.
import { HDNodeWallet, LangEn, Mnemonic, Wallet } from 'ethers';

/** MetaMask derives its accounts ("Account 1", "Account 2", ...) as m/44'/60'/0'/0/0, /1, ... */
export const METAMASK_BASE_PATH = "m/44'/60'/0'/0";
const SEED_LENGTHS = [12, 15, 18, 21, 24];

export interface Account {
  address: string;
  privateKey: string;
}

/** Input the user can fix (shown in the app as is, never contains the secret itself). */
export class WalletInputError extends Error {}

export function accountFromPrivateKey(input: string): Account {
  const raw = input.trim();
  if (/\s/.test(raw) && raw.split(/\s+/).length >= 12) {
    throw new WalletInputError('Das sieht nach einer Seed-Phrase aus. Wähle oben „Seed-Phrase“.');
  }
  const key = raw.startsWith('0x') || raw.startsWith('0X') ? `0x${raw.slice(2)}` : `0x${raw}`;
  if (!/^0x[0-9a-fA-F]{64}$/.test(key)) {
    throw new WalletInputError(
      'Der private Schlüssel hat das falsche Format: erwartet werden 64 Zeichen aus 0–9 und a–f (so zeigt ihn MetaMask an).',
    );
  }
  try {
    const wallet = new Wallet(key);
    return { address: wallet.address, privateKey: wallet.privateKey };
  } catch {
    throw new WalletInputError('Dieser private Schlüssel ist ungültig.');
  }
}

/** Checks a seed phrase and returns it in normal form (lower case, single spaces). */
export function parseSeedPhrase(input: string): Mnemonic {
  const words = input.trim().toLowerCase().split(/[\s,]+/).filter(Boolean);
  if (!SEED_LENGTHS.includes(words.length)) {
    throw new WalletInputError(`Eine Seed-Phrase hat 12, 15, 18, 21 oder 24 Wörter (MetaMask: 12), eingegeben wurden ${words.length}.`);
  }
  const wordlist = LangEn.wordlist();
  const unknown = words.findIndex((word) => wordlist.getWordIndex(word) < 0);
  if (unknown >= 0) {
    throw new WalletInputError(`Wort Nr. ${unknown + 1} steht nicht in der englischen Wortliste. Prüfe die Schreibweise.`);
  }
  const phrase = words.join(' ');
  if (!Mnemonic.isValidMnemonic(phrase, wordlist)) {
    throw new WalletInputError('Die Prüfsumme der Seed-Phrase stimmt nicht: ein Wort oder die Reihenfolge ist falsch.');
  }
  return Mnemonic.fromPhrase(phrase, undefined, wordlist);
}

/** Addresses of the accounts `start` … `start + count − 1` as MetaMask shows them (Account 1 = index 0). */
export function previewAccounts(mnemonic: Mnemonic, count = 5, start = 0): { index: number; address: string }[] {
  const parent = HDNodeWallet.fromMnemonic(mnemonic, METAMASK_BASE_PATH);
  return Array.from({ length: count }, (_, i) => ({ index: start + i, address: parent.deriveChild(start + i).address }));
}

export function accountFromSeed(mnemonic: Mnemonic, index: number): Account {
  if (!Number.isInteger(index) || index < 0 || index > 1000) throw new WalletInputError('Ungültige Kontonummer.');
  const node = HDNodeWallet.fromMnemonic(mnemonic, `${METAMASK_BASE_PATH}/${index}`);
  // only key and address leave this function: the keystore must not contain the seed phrase
  return { address: node.address, privateKey: node.privateKey };
}
