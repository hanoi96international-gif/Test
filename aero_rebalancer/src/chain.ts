import {
  type JsonRpcApiProvider,
  type TransactionReceipt,
  type TransactionRequest,
  Transaction,
  type Wallet,
  ZeroAddress,
  getAddress,
  id,
  isError,
  parseUnits,
} from 'ethers';
import { isDefinite } from './apr.ts';

export const TRANSFER_TOPIC = id('Transfer(address,address,uint256)');

const EXPLORERS: Record<string, string> = {
  '1': 'https://etherscan.io/tx/',
  '10': 'https://optimistic.etherscan.io/tx/',
  '8453': 'https://basescan.org/tx/',
  '42161': 'https://arbiscan.io/tx/',
  '57073': 'https://explorer.inkonchain.com/tx/',
};

export const CHAIN_NAMES: Record<string, string> = {
  '1': 'Ethereum',
  '10': 'OP Mainnet',
  '8453': 'Base',
  '42161': 'Arbitrum',
  '57073': 'Ink',
};

export interface SignedTx {
  hash: string;
  raw: string;
  nonce: number;
  maxFeePerGas: string;
  maxPriorityFeePerGas: string;
}

export interface SendOptions {
  label: string;
  /** Fixed priority fee in wei; otherwise the node's suggestion is used. */
  priorityFeeWei?: bigint;
  /** Added to the gas limit for code paths the estimate can miss. Unused gas is not charged. */
  extraGas?: bigint;
  /** Called after signing and before broadcasting, so the hash can be stored first. */
  onSigned: (tx: SignedTx) => void;
  onBroadcastFailed: () => void;
}

export class PendingError extends Error {
  constructor(readonly hash: string) {
    super(`Transaktion ${hash} ist noch nicht bestätigt.`);
  }
}

export class RevertedError extends Error {
  constructor(
    readonly hash: string,
    link: string,
    /** Receipt of the reverted transaction: its gas is paid all the same. */
    readonly receipt?: TransactionReceipt,
  ) {
    super(`Transaktion ist fehlgeschlagen (Revert): ${link}`);
  }
}

export type PendingStatus =
  | { status: 'success'; receipt: TransactionReceipt }
  | { status: 'reverted'; receipt: TransactionReceipt }
  | { status: 'pending' }
  /** In a block according to the node, but the receipt is not served yet. */
  | { status: 'unconfirmed' }
  | { status: 'dropped' };

export class Chain {
  constructor(
    readonly provider: JsonRpcApiProvider,
    readonly wallet: Wallet | undefined,
    readonly chainId: bigint,
    private readonly log: (message: string) => void,
    /** How often to ask for the receipt of a sent transaction. */
    private readonly pollMs = 2000,
  ) {}

  get chainName(): string {
    return CHAIN_NAMES[this.chainId.toString()] ?? `Chain ${this.chainId}`;
  }

  txLink(hash: string): string {
    const explorer = EXPLORERS[this.chainId.toString()];
    return explorer ? `${explorer}${hash}` : hash;
  }

  async baseFee(): Promise<bigint> {
    const block = await this.provider.getBlock('latest');
    return block?.baseFeePerGas ?? 0n;
  }

  async suggestedPriorityFee(): Promise<bigint> {
    try {
      return BigInt(await this.provider.send('eth_maxPriorityFeePerGas', []));
    } catch {
      return parseUnits('0.001', 'gwei');
    }
  }

  async send(request: TransactionRequest, options: SendOptions): Promise<TransactionReceipt> {
    const wallet = this.requireWallet();
    const baseFee = await this.baseFee();
    const tip = options.priorityFeeWei ?? (await this.suggestedPriorityFee());
    const nonce = await this.provider.getTransactionCount(wallet.address, 'pending');
    const tx: TransactionRequest = {
      ...request,
      from: wallet.address,
      chainId: this.chainId,
      type: 2,
      nonce,
      maxPriorityFeePerGas: tip,
      maxFeePerGas: baseFee * 2n + tip,
    };
    const estimate = await this.provider.estimateGas(tx);
    tx.gasLimit = (estimate * 13n) / 10n + 20_000n + (options.extraGas ?? 0n);
    const raw = await wallet.signTransaction(tx);
    const hash = Transaction.from(raw).hash;
    if (!hash) throw new Error('Signierte Transaktion hat keinen Hash.');
    options.onSigned({
      hash,
      raw,
      nonce,
      maxFeePerGas: (baseFee * 2n + tip).toString(),
      maxPriorityFeePerGas: tip.toString(),
    });
    try {
      await this.provider.broadcastTransaction(raw);
    } catch (error) {
      if (!isAlreadyKnown(error)) {
        if (isDefiniteRejection(error)) {
          options.onBroadcastFailed();
          throw error;
        }
        // No clear answer (timeout, connection lost, gateway error): the transaction may have reached the node.
        // It stays recorded; the next round looks for its receipt and nonce and sends it again if it is unknown.
        this.log(`${options.label}: keine klare Antwort beim Senden (${describeError(error)}), ich prüfe ${this.txLink(hash)} beim nächsten Durchlauf.`);
        throw new PendingError(hash);
      }
    }
    this.log(`${options.label}: gesendet ${this.txLink(hash)}`);
    const receipt = await this.waitForReceipt(hash, 3 * 60_000);
    if (!receipt) throw new PendingError(hash);
    if (receipt.status !== 1) throw new RevertedError(hash, this.txLink(hash), receipt);
    return receipt;
  }

  /** Polls for the receipt (plain requests only, no block subscriptions that keep timers running). */
  async waitForReceipt(hash: string, timeoutMs: number): Promise<TransactionReceipt | null> {
    const end = Date.now() + timeoutMs;
    for (;;) {
      const receipt = await this.provider.getTransactionReceipt(hash);
      if (receipt) return receipt;
      const left = end - Date.now();
      if (left <= 0) return null;
      await new Promise((resolve) => setTimeout(resolve, Math.min(this.pollMs, left)));
    }
  }

  /** Finds out what happened to a transaction that was signed before a restart or timeout. */
  async checkPending(tx: { hash: string; raw: string; nonce: number }): Promise<PendingStatus> {
    const wallet = this.requireWallet();
    let receipt = await this.provider.getTransactionReceipt(tx.hash);
    if (receipt) return { status: receipt.status === 1 ? 'success' : 'reverted', receipt };
    const latestNonce = await this.provider.getTransactionCount(wallet.address, 'latest');
    if (latestNonce > tx.nonce) {
      // The nonce is used. Either by this transaction (receipt not indexed yet) or by another one.
      receipt = await this.waitForReceipt(tx.hash, 15_000);
      if (receipt) return { status: receipt.status === 1 ? 'success' : 'reverted', receipt };
      const known = await this.provider.getTransaction(tx.hash);
      if (known?.blockNumber != null) return { status: 'unconfirmed' };
      return { status: 'dropped' };
    }
    try {
      await this.provider.broadcastTransaction(tx.raw);
    } catch {
      // already known to the node, or not accepted; both are fine here
    }
    receipt = await this.waitForReceipt(tx.hash, 60_000);
    if (receipt) return { status: receipt.status === 1 ? 'success' : 'reverted', receipt };
    return { status: 'pending' };
  }

  /** Replaces a stuck transaction with an empty one to the own address (same nonce, higher fees). */
  async cancel(tx: { nonce: number; maxFeePerGas: string; maxPriorityFeePerGas: string }): Promise<string> {
    const wallet = this.requireWallet();
    const baseFee = await this.baseFee();
    const suggested = await this.suggestedPriorityFee();
    const oldTip = BigInt(tx.maxPriorityFeePerGas);
    const oldMax = BigInt(tx.maxFeePerGas);
    const tip = max(max((oldTip * 15n) / 10n + 1n, suggested * 2n), parseUnits('0.001', 'gwei'));
    const maxFee = max(max((oldMax * 15n) / 10n + 1n, baseFee * 3n + tip), tip);
    const raw = await wallet.signTransaction({
      to: wallet.address,
      value: 0n,
      from: wallet.address,
      chainId: this.chainId,
      type: 2,
      nonce: tx.nonce,
      gasLimit: 21_000n,
      maxPriorityFeePerGas: tip,
      maxFeePerGas: maxFee,
    });
    const response = await this.provider.broadcastTransaction(raw);
    return response.hash;
  }

  requireWallet(): Wallet {
    if (!this.wallet) throw new Error('Für Transaktionen wird PRIVATE_KEY benötigt.');
    return this.wallet;
  }
}

function topicToAddress(topic: string): string {
  return getAddress(`0x${topic.slice(26)}`);
}

/** Net change of `token` for `account` in this transaction (ERC-20 Transfer events). */
export function netTokenFlow(
  receipt: TransactionReceipt,
  token: string,
  account: string,
  onlyFrom?: string,
): bigint {
  let net = 0n;
  for (const log of receipt.logs) {
    if (log.address.toLowerCase() !== token.toLowerCase()) continue;
    if (log.topics[0] !== TRANSFER_TOPIC || log.topics.length !== 3) continue;
    const from = topicToAddress(log.topics[1]!);
    const to = topicToAddress(log.topics[2]!);
    const value = log.data === '0x' ? 0n : BigInt(log.data);
    if (onlyFrom && from !== getAddress(onlyFrom)) continue;
    if (to === account) net += value;
    if (from === account) net -= value;
  }
  return net;
}

/** ERC-20 tokens `account` received in this transaction from anyone but `notFrom` (rewards of a gauge). */
export function incomingTransfers(receipt: TransactionReceipt, account: string, notFrom: string[]): Map<string, bigint> {
  const excluded = new Set(notFrom.map((address) => getAddress(address)));
  const result = new Map<string, bigint>();
  for (const log of receipt.logs) {
    if (log.topics[0] !== TRANSFER_TOPIC || log.topics.length !== 3) continue;
    const from = topicToAddress(log.topics[1]!);
    if (topicToAddress(log.topics[2]!) !== account || excluded.has(from)) continue;
    const token = getAddress(log.address);
    result.set(token, (result.get(token) ?? 0n) + (log.data === '0x' ? 0n : BigInt(log.data)));
  }
  return result;
}

/** Token ID of the position NFT minted to `account` in this transaction. */
export function mintedTokenId(receipt: TransactionReceipt, positionManager: string, account: string): bigint | undefined {
  for (const log of receipt.logs) {
    if (log.address.toLowerCase() !== positionManager.toLowerCase()) continue;
    if (log.topics[0] !== TRANSFER_TOPIC || log.topics.length !== 4) continue;
    if (topicToAddress(log.topics[1]!) !== ZeroAddress) continue;
    if (topicToAddress(log.topics[2]!) !== account) continue;
    return BigInt(log.topics[3]!);
  }
  return undefined;
}

export function describeError(error: unknown): string {
  if (error instanceof Error) {
    const e = error as Error & { shortMessage?: string; reason?: string | null; info?: { error?: { message?: string } } };
    const parts = [e.shortMessage ?? e.message];
    if (e.reason && !parts[0]!.includes(e.reason)) parts.push(`Grund: ${e.reason}`);
    const inner = e.info?.error?.message;
    if (inner && !parts.some((part) => part.includes(inner))) parts.push(inner);
    return parts.join(' – ');
  }
  return String(error);
}

/**
 * True if the node itself refused the transaction, so it is neither in the mempool nor in a block and may be
 * signed again with a new nonce. Without such an answer it may have arrived, and sending it again could run a
 * step twice.
 */
export function isDefiniteRejection(error: unknown): boolean {
  if (isError(error, 'INSUFFICIENT_FUNDS') || isError(error, 'NONCE_EXPIRED') || isError(error, 'REPLACEMENT_UNDERPRICED')) {
    return true;
  }
  // any other error object in the JSON-RPC answer: ethers reports it as UNKNOWN_ERROR with the node's message
  if (!isError(error, 'UNKNOWN_ERROR')) return false;
  const message = (error as { error?: { message?: unknown } }).error?.message;
  if (typeof message !== 'string') return false;
  if (/time ?out|timed out|upstream|gateway|unavailable|temporar|try again|rate|too many|busy|overload|internal/i.test(message)) {
    return false;
  }
  return /fee|underpriced|gas|intrinsic|invalid|exceeds|nonce|insufficient|tip|chain ?id|signature|sender|too large|oversized|not supported/i.test(
    message,
  );
}

/** What nodes and gateways say when they have trouble themselves (overloaded, rate limit, not synced). */
const NODE_TROUBLE =
  /time ?out|timed out|upstream|gateway|unavailable|temporar|try again|rate|too many|limit exceeded|busy|overload|capacity|internal|header not found|missing trie node|syncing|not synced|connection/i;

/**
 * The network gave no usable answer: no connection, timeout, HTTP error, rate limit, a broken reply or a node in
 * trouble. Asking again later can work and costs no gas. A revert, a refused transaction or any other answer of
 * the node (e.g. "gas required exceeds allowance" for a wallet without ETH) is not such a case.
 */
export function isNoAnswer(error: unknown): boolean {
  if (isError(error, 'NETWORK_ERROR') || isError(error, 'TIMEOUT') || isError(error, 'SERVER_ERROR')) return true;
  if (isError(error, 'BAD_DATA')) return !isDefinite(error);
  if (isError(error, 'CALL_EXCEPTION') || isError(error, 'UNKNOWN_ERROR')) {
    if (isDefinite(error) || isDefiniteRejection(error)) return false;
    // the node's message: in info.error for calls (CALL_EXCEPTION), in error for other requests (UNKNOWN_ERROR)
    const e = error as { info?: { error?: { message?: unknown } }; error?: { message?: unknown } };
    const message = e.info?.error?.message ?? e.error?.message;
    return typeof message === 'string' && NODE_TROUBLE.test(message);
  }
  // connection errors of Node.js on the command line: ECONNREFUSED, ENOTFOUND, ECONNRESET, EAI_AGAIN, ...
  const code = (error as { code?: unknown } | null)?.code;
  return typeof code === 'string' && /^E[A-Z_]+$/.test(code);
}

function isAlreadyKnown(error: unknown): boolean {
  const message = describeError(error).toLowerCase();
  return message.includes('already known') || message.includes('known transaction');
}

function max(a: bigint, b: bigint): bigint {
  return a > b ? a : b;
}
