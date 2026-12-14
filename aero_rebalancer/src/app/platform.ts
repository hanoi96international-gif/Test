// What the app needs from the device: storage, HTTP and notifications. On Android the Java side provides
// them (AeroNative bridge), in tests a small stand-in does.
import {
  JsonRpcApiProvider,
  type JsonRpcError,
  type JsonRpcPayload,
  type JsonRpcResult,
  Network,
  makeError,
} from 'ethers';
import { type HttpResponse, type PostFn, hostOf, redact } from '../http.ts';

export { type HttpResponse, type PostFn, fetchPost, hostOf } from '../http.ts';

export interface KeyValueStorage {
  get(key: string): string | undefined;
  /** Written durably before it returns (the bot stores signed transactions before sending them). */
  set(key: string, value: string): void;
  remove(key: string): void;
}

export interface Platform {
  storage: KeyValueStorage;
  post: PostFn;
  /** System notification (Android) for important messages. */
  notify(title: string, text: string): void;
}

/** Storage in memory (tests). */
export function memoryStorage(initial: Record<string, string> = {}): KeyValueStorage & { data: Map<string, string> } {
  const data = new Map(Object.entries(initial));
  return {
    data,
    get: (key) => data.get(key),
    set: (key, value) => void data.set(key, value),
    remove: (key) => void data.delete(key),
  };
}

/**
 * JSON-RPC over a PostFn. Each request is sent at once: the standard provider collects requests with a timer
 * first, and timers of a page in the background can be slowed down to once a second or less.
 */
export class PostRpcProvider extends JsonRpcApiProvider {
  private nextRequestId = 1;

  constructor(
    private readonly url: string,
    private readonly post: PostFn,
    chainId: bigint,
    private readonly timeoutMs = 30_000,
  ) {
    const network = Network.from(chainId);
    // cacheTimeout -1: no 250 ms answer cache (nonce and pool price must be fresh)
    super(network, { staticNetwork: network, cacheTimeout: -1, batchMaxCount: 1 });
    this._start();
  }

  override async send(method: string, params: unknown[] | Record<string, unknown>): Promise<any> {
    if (this.destroyed) {
      throw makeError('provider destroyed; cancelled request', 'UNSUPPORTED_OPERATION', { operation: method });
    }
    const payload: JsonRpcPayload = { method, params: params as JsonRpcPayload['params'], id: this.nextRequestId++, jsonrpc: '2.0' };
    const [response] = await this._send(payload);
    if (!response || response.id !== payload.id) {
      throw makeError('missing response for request', 'BAD_DATA', { value: response, info: { payload } });
    }
    if ('error' in response) throw this.getRpcError(payload, response);
    return response.result;
  }

  override async _send(payload: JsonRpcPayload | JsonRpcPayload[]): Promise<(JsonRpcResult | JsonRpcError)[]> {
    let response: HttpResponse;
    try {
      response = await this.post(this.url, JSON.stringify(payload), this.timeoutMs);
    } catch (error) {
      throw makeError(`RPC ${hostOf(this.url)} nicht erreichbar: ${redact((error as Error).message, this.url)}`, 'NETWORK_ERROR', {
        event: 'request',
      });
    }
    if (response.status < 200 || response.status >= 300) {
      throw makeError(`RPC ${hostOf(this.url)} antwortet mit HTTP ${response.status}`, 'SERVER_ERROR', {
        request: undefined as never,
        response: undefined as never,
        info: { status: response.status },
      });
    }
    let parsed: unknown;
    try {
      parsed = JSON.parse(response.body);
    } catch {
      throw makeError(`RPC ${hostOf(this.url)} liefert kein JSON`, 'BAD_DATA', { value: response.body.slice(0, 200) });
    }
    return (Array.isArray(parsed) ? parsed : [parsed]) as (JsonRpcResult | JsonRpcError)[];
  }
}

/** Asks the RPC for its chain id with a plain request, so a wrong URL fails fast and quietly. */
export async function fetchChainId(url: string, post: PostFn): Promise<bigint> {
  let response: HttpResponse;
  try {
    response = await post(url, JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'eth_chainId', params: [] }), 15_000);
  } catch (error) {
    throw new Error(`RPC ${hostOf(url)} nicht erreichbar (${redact((error as Error).message, url)}).`);
  }
  if (response.status < 200 || response.status >= 300) {
    throw new Error(`RPC ${hostOf(url)} antwortet mit HTTP ${response.status}.`);
  }
  let result: unknown;
  try {
    result = (JSON.parse(response.body) as { result?: unknown }).result;
  } catch {
    // handled below
  }
  if (typeof result !== 'string' || !/^0x[0-9a-f]+$/i.test(result)) throw new Error(`RPC ${hostOf(url)} liefert keine Chain-ID.`);
  return BigInt(result);
}
