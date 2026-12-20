import vm from 'node:vm';
import type { Dispatcher } from 'undici';
import { Platform, Player } from 'youtubei.js';
import type { AppConfig } from '../../config/env.js';
import { badGateway, badRequest } from '../../lib/errors.js';
import { parseAndValidateProxyUrl, type SsrfOptions } from '../../lib/ssrf.js';
import { executeSafeUpstreamRequest, readBoundedBody } from './stream.js';

const PLAYER_CACHE_TTL_MS = 30 * 60 * 1000;
const PLAYER_REFRESH_BACKOFF_MS = 10 * 1000;

export interface YoutubeDecipherItem {
  url?: string;
  signatureCipher?: string;
}

export interface YoutubePlayerMeta {
  playerId: string;
  signatureTimestamp: number;
}

export interface YoutubeDecipherResult {
  playerId: string;
  signatureTimestamp: number;
  urls: (string | null)[];
}

export interface YoutubePlayerService {
  getMeta(forceRefresh?: boolean): Promise<YoutubePlayerMeta>;
  decipher(items: YoutubeDecipherItem[], poToken?: string): Promise<YoutubeDecipherResult>;
}

let evalConfigured = false;
function ensureSafeVmEval(): void {
  if (evalConfigured) return;
  evalConfigured = true;
  Platform.shim.eval = async (data) => {
    const ctx = vm.createContext(Object.create(null));
    return vm.runInContext(`(() => {\n${data.output}\n})()`, ctx, {
      timeout: 250,
      filename: 'yt-player.vm.js',
    });
  };
}

function isAllowedStreamHost(hostname: string, ssrfOptions?: SsrfOptions): boolean {
  if (ssrfOptions?.allowUnsafeForTests) return true;
  const h = hostname.toLowerCase();
  return h === 'googlevideo.com' || h.endsWith('.googlevideo.com');
}

function validateAndInspectItem(
  item: YoutubeDecipherItem,
  ssrfOptions?: SsrfOptions
): { targetUrl: URL; originalCver: string | null } {
  const rawUrl = item.url?.trim();
  const cipher = item.signatureCipher?.trim();
  if (!rawUrl && !cipher) {
    throw badRequest('Each decipher item must include url or signatureCipher', 'INVALID_DECIPHER_ITEM');
  }

  let candidateUrl = rawUrl;
  if (!candidateUrl && cipher) {
    const params = new URLSearchParams(cipher);
    candidateUrl = params.get('url')?.trim();
  }
  if (!candidateUrl) {
    throw badRequest('signatureCipher is missing target stream URL', 'INVALID_DECIPHER_ITEM');
  }

  const parsed = parseAndValidateProxyUrl(candidateUrl, ssrfOptions);
  if (!isAllowedStreamHost(parsed.hostname, ssrfOptions)) {
    throw badRequest(
      'Only googlevideo.com stream URLs may be deciphered',
      'INVALID_TARGET_HOST'
    );
  }

  return {
    targetUrl: parsed,
    originalCver: parsed.searchParams.get('cver'),
  };
}

export function createYoutubePlayerService(deps: {
  config: AppConfig;
  dispatcher: Dispatcher;
  ssrfOptions?: SsrfOptions;
  loadPlayer?: () => Promise<Player>;
}): YoutubePlayerService {
  ensureSafeVmEval();

  let cached: { player: Player; loadedAt: number } | null = null;
  let inFlight: Promise<{ player: Player; loadedAt: number }> | null = null;

  const safeFetch = async (input: string | URL | Request, init?: RequestInit): Promise<Response> => {
    const targetUrl =
      typeof input === 'string'
        ? input
        : input instanceof URL
          ? input.toString()
          : input.url;

    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), deps.config.proxyTimeoutMs);
    try {
      const callerHeaders: Record<string, string> = {};
      if (init?.headers) {
        new Headers(init.headers).forEach((v, k) => {
          callerHeaders[k] = v;
        });
      }
      const upstream = await executeSafeUpstreamRequest({
        url: targetUrl,
        method: ((init?.method ?? 'GET').toUpperCase() as 'GET' | 'POST' | 'HEAD'),
        profile: 'none',
        headers: callerHeaders,
        body: typeof init?.body === 'string' ? init.body : undefined,
        dispatcher: deps.dispatcher,
        signal: controller.signal,
        ssrfOptions: deps.ssrfOptions,
      });
      const buf = await readBoundedBody(upstream.body, deps.config.proxyFetchMaxBytes);
      const responseHeaders = new Headers();
      for (const [k, v] of Object.entries(upstream.headers)) {
        if (typeof v === 'string') responseHeaders.set(k, v);
        else if (Array.isArray(v) && v.length > 0) responseHeaders.set(k, v.join(', '));
      }
      return new Response(new Uint8Array(buf), {
        status: upstream.statusCode,
        headers: responseHeaders,
      });
    } finally {
      clearTimeout(timer);
    }
  };

  const defaultLoadPlayer = async (): Promise<Player> => {
    return Player.create(undefined, safeFetch);
  };

  const getPlayer = async (forceRefresh = false): Promise<{ player: Player; loadedAt: number }> => {
    const now = Date.now();
    if (!forceRefresh && cached && now - cached.loadedAt < PLAYER_CACHE_TTL_MS) {
      return cached;
    }
    if (!inFlight || (forceRefresh && cached)) {
      const promise = (deps.loadPlayer ?? defaultLoadPlayer)()
        .then((player) => {
          const entry = { player, loadedAt: Date.now() };
          cached = entry;
          return entry;
        })
        .catch((err) => {
          if (err && typeof err === 'object' && 'name' in err && (err as { name: string }).name === 'AppError') {
            throw err;
          }
          throw badGateway(
            `Failed to load YouTube player script: ${err instanceof Error ? err.message : String(err)}`
          );
        })
        .finally(() => {
          if (inFlight === promise) {
            inFlight = null;
          }
        });
      inFlight = promise;
    }
    return inFlight;
  };

  const decipherAll = async (
    player: Player,
    items: YoutubeDecipherItem[],
    inspected: Array<{ targetUrl: URL; originalCver: string | null }>,
    poToken?: string
  ): Promise<(string | null)[]> => {
    return Promise.all(
      items.map(async (item, idx) => {
        try {
          const raw = await player.decipher(item.url, item.signatureCipher);
          const outUrl = new URL(raw);
          const originalCver = inspected[idx]?.originalCver;
          if (originalCver) {
            outUrl.searchParams.set('cver', originalCver);
          }
          if (poToken && outUrl.searchParams.get('sabr') !== '1') {
            outUrl.searchParams.set('pot', poToken);
          }
          return outUrl.toString();
        } catch {
          return null;
        }
      })
    );
  };

  return {
    async getMeta(forceRefresh = false): Promise<YoutubePlayerMeta> {
      const entry = await getPlayer(forceRefresh);
      return {
        playerId: entry.player.player_id,
        signatureTimestamp: entry.player.signature_timestamp,
      };
    },

    async decipher(items: YoutubeDecipherItem[], poToken?: string): Promise<YoutubeDecipherResult> {
      const inspected = items.map((item) => validateAndInspectItem(item, deps.ssrfOptions));
      let entry = await getPlayer(false);
      let urls = await decipherAll(entry.player, items, inspected, poToken);

      if (urls.every((u) => u === null) && Date.now() - entry.loadedAt > PLAYER_REFRESH_BACKOFF_MS) {
        entry = await getPlayer(true);
        urls = await decipherAll(entry.player, items, inspected, poToken);
      }

      return {
        playerId: entry.player.player_id,
        signatureTimestamp: entry.player.signature_timestamp,
        urls,
      };
    },
  };
}
