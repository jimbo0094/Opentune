import {
  BRIDGE_PROTOCOL,
  BridgeCallError,
  type Bridge,
  type BridgeEvent,
  type BridgeMethod,
  type DetectedExtension,
  type HttpRequest,
  type HttpResponse,
  type ParamsOf,
  type ResultOf,
  type SpotifyAuthState,
  type SpotifyPage,
  type SpotifyPlaylist,
  type SpotifyTrack,
  type YtAccount,
  type YtAuthState,
} from '@opentune/shared/bridge';
import { cloudApi } from './api';
import { buildSapisidAuthorization, extractCookieValue } from './crypto';
import { isCloudAuthenticated, onCloudVaultChanged, useCloud } from './store';
import type { ProxyProfile, VaultYtmAccount } from './types';

type Listener = (event: BridgeEvent) => void;
const listeners = new Set<Listener>();

function emit(event: BridgeEvent): void {
  listeners.forEach((fn) => fn(event));
}

// --- Spotify Pathfinder over Cloud Proxy (uses decrypted sp_dc from vault) ---

const SPOTIFY_WEB = 'https://open.spotify.com';
const SPOTIFY_CDN = 'https://open.spotifycdn.com/cdn/build/web-player/';
const SPOTIFY_PATHFINDER = 'https://api-partner.spotify.com/pathfinder/v2/query';
const SPOTIFY_CLIENT_TOKEN = 'https://clienttoken.spotify.com/v1/clienttoken';
const LIKED_ID = 'liked';
const LIKED_COVER = 'https://misc.scdn.co/liked-songs/liked-songs-640.png';

type SpotifyOp = 'libraryV3' | 'fetchPlaylist' | 'fetchLibraryTracks' | 'canvas' | 'searchTracks' | 'profileAttributes' | 'home';

const KNOWN_HASHES: Record<SpotifyOp, string> = {
  libraryV3: '390c78e5b951029bad359785e69b07b536a509c581cbcd0aded5e5067f187455',
  fetchPlaylist: '21ea11a6ac75a5f3e01fd365d29c18e0a4a8b7dc09f89bbb5d73910190c6acaf',
  fetchLibraryTracks: '087278b20b743578a6262c2b0b4bcd20d879c503cc359a2285baf083ef944240',
  canvas: '575138ab27cd5c1b3e54da54d0a7cc8d85485402de6340c2145f0f6bb5e7a9f',
  searchTracks: 'b02683192a98dde7966b5e6655a79eeb62713eab703eda9902c932818dd52751',
  profileAttributes: '08ffb4730af3746e04a8301396f20875dbbce10c75243803091a9274eacc8ac0',
  home: '5fb7da7a03ee2776c0670856609cb85a189a3cecc36cc160b91cde79063b9cf1',
};
const SPOTIFY_OPS = Object.keys(KNOWN_HASHES) as SpotifyOp[];
const SPOTIFY_PERSONAL_FORMATS = new Set([
  'daily-mix',
  'discover-weekly',
  'release-radar',
  'on-repeat',
  'repeat-rewind',
  'daylist',
  'artist-mix-reader',
  'topic-mix',
]);
const KNOWN_SECRET = { version: 12, codes: [107, 81, 49, 57, 67, 93, 87, 81, 69, 67, 40, 93, 48, 50, 46, 91, 94, 113, 41, 47] };

interface SpotifyBundle {
  clientVersion: string;
  secret: { version: number; codes: number[] };
  hashes: Record<SpotifyOp, string>;
  at: number;
}

let spotifyBundle: SpotifyBundle | null = null;
let spotifyAccess: { token: string; expiresAt: number; clientId: string | null; cookie: string } | null = null;
let spotifyClientTok: { token: string; expiresAt: number } | null = null;
let spotifyProfile: { name: string; avatarUrl: string | null } | null = null;
let spotifyConnectedOverride: boolean | null = null;
let ytmConnectedOverride: boolean | null = null;
let ytmSelectedChannelId: string | null = null;

function invalidateSpotifyCache(): void {
  spotifyAccess = null;
  spotifyClientTok = null;
  spotifyProfile = null;
}

function unescapeJs(body: string): string {
  return body.replace(/\\(u\{[0-9a-fA-F]+\}|u[0-9a-fA-F]{4}|x[0-9a-fA-F]{2}|[\s\S])/g, (_, esc: string) => {
    if (esc[0] === 'u') return String.fromCodePoint(parseInt(esc.replace(/[u{}]/g, ''), 16));
    if (esc[0] === 'x') return String.fromCharCode(parseInt(esc.slice(1), 16));
    return ({ n: '\n', r: '\r', t: '\t', b: '\b', f: '\f', v: '\v', 0: '\0' } as Record<string, string>)[esc] ?? esc;
  });
}

async function spotifyTotp(codes: number[], epochMs: number): Promise<string> {
  const key = new TextEncoder().encode(codes.map((code, i) => code ^ ((i % 33) + 9)).join(''));
  const counter = new ArrayBuffer(8);
  new DataView(counter).setBigUint64(0, BigInt(Math.floor(epochMs / 1000 / 30)));
  const hmac = await crypto.subtle.importKey('raw', key, { name: 'HMAC', hash: 'SHA-1' }, false, ['sign']);
  const hash = new Uint8Array(await crypto.subtle.sign('HMAC', hmac, counter));
  const offset = hash[hash.length - 1]! & 0x0f;
  const binary =
    ((hash[offset]! & 0x7f) << 24) | (hash[offset + 1]! << 16) | (hash[offset + 2]! << 8) | hash[offset + 3]!;
  return String(binary % 1_000_000).padStart(6, '0');
}

async function fetchTextViaProxy(url: string, profile: ProxyProfile): Promise<string | null> {
  try {
    const res = await cloudApi.proxyFetch({ url, method: 'GET', profile });
    return res.status >= 200 && res.status < 300 ? res.body : null;
  } catch {
    return null;
  }
}

async function getSpotifyBundle(force = false): Promise<SpotifyBundle> {
  if (!force && spotifyBundle && Date.now() - spotifyBundle.at < 6 * 3600_000) return spotifyBundle;
  const html = (await fetchTextViaProxy(`${SPOTIFY_WEB}/`, 'spotify')) ?? '';
  let clientVersion = '1.2.77.0';
  const cfg = html.match(/<script id="appServerConfig" type="text\/plain">([^<]+)<\/script>/)?.[1];
  if (cfg) {
    try {
      clientVersion = (JSON.parse(atob(cfg)) as { clientVersion?: string }).clientVersion ?? clientVersion;
    } catch {
      /* fallback */
    }
  }
  const bundleUrl = html.match(/https:\/\/open\.spotifycdn\.com\/cdn\/build\/web-player\/web-player\.[0-9a-f]+\.js/)?.[0];
  const bundle = bundleUrl ? ((await fetchTextViaProxy(bundleUrl, 'spotify')) ?? '') : '';
  let searchChunk = '';
  const searchId = bundle.match(/(\d+):"xpui-routes-search"/)?.[1];
  if (searchId) {
    for (const [, part] of bundle.matchAll(new RegExp(`\\b${searchId}:"([0-9a-f]{8})"`, 'g'))) {
      searchChunk = (await fetchTextViaProxy(`${SPOTIFY_CDN}xpui-routes-search.${part}.js`, 'spotify')) ?? '';
      if (searchChunk) break;
    }
  }
  const secrets = [...bundle.matchAll(/\{secret:(['"])((?:\\.|(?!\1).)*)\1,version:(\d+)\}/g)]
    .map((m) => ({ version: Number(m[3]), codes: [...unescapeJs(m[2]!)].map((c) => c.charCodeAt(0)) }))
    .sort((a, b) => b.version - a.version);
  const findHash = (script: string, op: string) =>
    script.match(new RegExp(`["']${op}["']\\s*,\\s*["']query["']\\s*,\\s*["']([0-9a-f]{64})["']`))?.[1] ?? null;

  const hashes = Object.fromEntries(
    SPOTIFY_OPS.map((op) => [op, findHash(bundle, op) ?? findHash(searchChunk, op) ?? KNOWN_HASHES[op]]),
  ) as Record<SpotifyOp, string>;

  spotifyBundle = {
    clientVersion,
    secret: secrets[0] ?? KNOWN_SECRET,
    hashes,
    at: Date.now(),
  };
  return spotifyBundle;
}

function getVaultSpotifyCookie(): string | null {
  const s = useCloud.getState().vault.spotify;
  if (!s?.sp_dc?.trim()) return null;
  return s.sp_dc.trim();
}

function isSpotifyConnected(): boolean {
  if (spotifyConnectedOverride !== null) return spotifyConnectedOverride;
  return useCloud.getState().vault.spotify?.connected !== false;
}

async function getSpotifyAccessToken(): Promise<{ token: string; clientId: string | null }> {
  const spDc = getVaultSpotifyCookie();
  if (!spDc || !isSpotifyConnected()) {
    throw new BridgeCallError('unauthenticated', 'No Spotify sp_dc cookie in NepTune Cloud Vault');
  }
  if (spotifyAccess && spotifyAccess.cookie === spDc && Date.now() < spotifyAccess.expiresAt - 30_000) {
    return spotifyAccess;
  }

  for (const force of [false, true]) {
    const b = await getSpotifyBundle(force);
    const code = await spotifyTotp(b.secret.codes, Date.now());
    const q = new URLSearchParams({
      reason: 'init',
      productType: 'web-player',
      totp: code,
      totpServer: code,
      totpVer: String(b.secret.version),
    });
    const res = await cloudApi.proxyFetch({
      url: `${SPOTIFY_WEB}/api/token?${q}`,
      method: 'GET',
      profile: 'spotify',
      headers: { Cookie: `sp_dc=${spDc}` },
    });
    const parsed = JSON.parse(res.body || '{}') as {
      accessToken?: string;
      accessTokenExpirationTimestampMs?: number;
      clientId?: string;
      isAnonymous?: boolean;
      totpVerExpired?: string;
    };
    if (parsed.totpVerExpired && !force) continue;
    if (res.status === 401 || parsed.isAnonymous) {
      throw new BridgeCallError('unauthenticated', 'Spotify sp_dc cookie expired — update it in NepTune Cloud Vault');
    }
    if (parsed.accessToken) {
      spotifyAccess = {
        token: parsed.accessToken,
        expiresAt: parsed.accessTokenExpirationTimestampMs ?? Date.now() + 3600_000,
        clientId: parsed.clientId ?? null,
        cookie: spDc,
      };
      return spotifyAccess;
    }
  }
  throw new BridgeCallError('network', 'Spotify would not mint an access token');
}

async function getSpotifyClientToken(clientId: string | null): Promise<string | null> {
  if (!clientId) return null;
  if (spotifyClientTok && Date.now() < spotifyClientTok.expiresAt - 30_000) return spotifyClientTok.token;
  const b = await getSpotifyBundle();
  const deviceId = useCloud.getState().vault.spotify?.deviceId || useCloud.getState().deviceId.replaceAll('-', '');
  try {
    const res = await cloudApi.proxyFetch({
      url: SPOTIFY_CLIENT_TOKEN,
      method: 'POST',
      profile: 'spotify',
      headers: { Accept: 'application/json', 'Content-Type': 'application/json' },
      body: JSON.stringify({
        client_data: {
          client_version: b.clientVersion,
          client_id: clientId,
          js_sdk_data: {
            device_brand: 'unknown',
            device_model: 'unknown',
            os: 'macos',
            os_version: 'unknown',
            device_id: deviceId,
            device_type: 'computer',
          },
        },
      }),
    });
    const body = JSON.parse(res.body || '{}') as {
      response_type?: string;
      granted_token?: { token?: string; expires_after_seconds?: number };
    };
    if (body.response_type === 'RESPONSE_GRANTED_TOKEN_RESPONSE' && body.granted_token?.token) {
      spotifyClientTok = {
        token: body.granted_token.token,
        expiresAt: Date.now() + (body.granted_token.expires_after_seconds ?? 3600) * 1000,
      };
      return spotifyClientTok.token;
    }
  } catch {
    /* best effort */
  }
  return null;
}

type Json = Record<string, unknown>;
const asObj = (v: unknown): Json | null => (v && typeof v === 'object' && !Array.isArray(v) ? (v as Json) : null);
const asArr = (v: unknown): unknown[] => (Array.isArray(v) ? v : []);
const asStr = (v: unknown): string | null => (typeof v === 'string' ? v : null);
const asNum = (v: unknown): number | null => (typeof v === 'number' ? v : null);
const getPath = (v: unknown, ...keys: string[]): unknown => keys.reduce<unknown>((at, k) => asObj(at)?.[k], v);

async function spotifyGql(op: SpotifyOp, variables: Json, retried = false): Promise<Json> {
  const bearer = await getSpotifyAccessToken();
  const b = await getSpotifyBundle();
  const ctok = await getSpotifyClientToken(bearer.clientId);
  const res = await cloudApi.proxyFetch({
    url: SPOTIFY_PATHFINDER,
    method: 'POST',
    profile: 'spotify',
    headers: {
      Authorization: `Bearer ${bearer.token}`,
      Accept: 'application/json',
      'Content-Type': 'application/json;charset=UTF-8',
      'App-Platform': 'WebPlayer',
      ...(ctok ? { 'Client-Token': ctok } : {}),
    },
    body: JSON.stringify({
      variables,
      operationName: op,
      extensions: { persistedQuery: { version: 1, sha256Hash: b.hashes[op] } },
    }),
  });
  if (res.status === 401 && !retried) {
    invalidateSpotifyCache();
    return spotifyGql(op, variables, true);
  }
  const body = (JSON.parse(res.body || 'null') as Json | null) ?? null;
  const errors = (body?.errors as Array<{ message?: string }> | undefined)?.map((e) => e.message ?? '') ?? [];
  if (errors.some((m) => /PersistedQueryNotFound/i.test(m)) && !retried) {
    await getSpotifyBundle(true);
    return spotifyGql(op, variables, true);
  }
  if (res.status < 200 || res.status >= 300 || !body) {
    throw new BridgeCallError('network', `Spotify ${op} failed (${res.status})`);
  }
  return body;
}

function largestSrc(sources: unknown): string | null {
  let best: { url: string; width: number } | null = null;
  for (const s of asArr(sources)) {
    const url = asStr(getPath(s, 'url'));
    const width = asNum(getPath(s, 'width')) ?? 0;
    if (url && (!best || width > best.width)) best = { url, width };
  }
  return best?.url ?? null;
}

function sizedSrc(sources: unknown, min = 300): string | null {
  const list = asArr(sources)
    .map((s) => ({ url: asStr(getPath(s, 'url')), width: asNum(getPath(s, 'width')) ?? 0 }))
    .filter((s): s is { url: string; width: number } => !!s.url)
    .sort((a, b) => a.width - b.width);
  return (list.find((s) => s.width >= min) ?? list.at(-1))?.url ?? null;
}

function mapSpotifyTrack(data: unknown, uri: string | null): SpotifyTrack | null {
  const title = asStr(getPath(data, 'name'))?.trim();
  if (!title || !uri) return null;
  const album = asObj(getPath(data, 'albumOfTrack'));
  const artist = asArr(getPath(data, 'artists', 'items'))
    .map((a) => asStr(getPath(a, 'profile', 'name')))
    .filter((n): n is string => !!n?.trim())
    .join(', ');
  return {
    id: uri.split(':').pop()!,
    title,
    artist,
    album: asStr(album?.name) ?? null,
    durationMs: asNum(getPath(data, 'trackDuration', 'totalMilliseconds')) ?? asNum(getPath(data, 'duration', 'totalMilliseconds')) ?? 0,
    imageUrl: sizedSrc(getPath(album, 'coverArt', 'sources')),
  };
}

async function getSpotifyAuthState(refresh = false): Promise<SpotifyAuthState> {
  if (refresh) invalidateSpotifyCache();
  const hasCookie = Boolean(getVaultSpotifyCookie());
  const connected = isSpotifyConnected();
  const base: SpotifyAuthState = { browserSignedIn: hasCookie, connected, signedIn: false, user: null, problem: null };
  if (!hasCookie || !connected) return base;
  try {
    if (!spotifyProfile) {
      const profile = asObj(getPath(await spotifyGql('profileAttributes', {}), 'data', 'me', 'profile'));
      spotifyProfile = {
        name: asStr(profile?.name) ?? asStr(profile?.username) ?? 'Spotify',
        avatarUrl: sizedSrc(getPath(profile, 'avatar', 'sources'), 64),
      };
    }
    return { ...base, signedIn: true, user: spotifyProfile };
  } catch (err) {
    return { ...base, problem: err instanceof Error ? err.message : String(err) };
  }
}

// --- YouTube Music Auth from Zero-Knowledge Vault ---

function hasYtmSessionCookie(cookie: string): boolean {
  return Boolean(
    extractCookieValue(cookie, 'SAPISID') ||
      extractCookieValue(cookie, '__Secure-3PAPISID') ||
      extractCookieValue(cookie, '__Secure-1PAPISID'),
  );
}

function getActiveVaultYtmAccount(): VaultYtmAccount | null {
  const ytm = useCloud.getState().vault.ytm_accounts;
  if (!ytm?.accounts?.length) return null;
  const valid = ytm.accounts.filter((a) => hasYtmSessionCookie(a.cookie));
  if (!valid.length) return null;
  const chosenId = ytmSelectedChannelId ?? ytm.activeId;
  return valid.find((a) => a.id === chosenId) ?? valid[0]!;
}

function buildYtmAuthState(): YtAuthState {
  const ytm = useCloud.getState().vault.ytm_accounts;
  const valid = (ytm?.accounts ?? []).filter((a) => hasYtmSessionCookie(a.cookie));
  const browserSignedIn = valid.length > 0;
  const connected = ytmConnectedOverride ?? ytm?.connected !== false;

  if (!browserSignedIn || !connected) {
    return {
      browserSignedIn,
      connected,
      signedIn: false,
      accounts: [],
      active: null,
      problem: null,
    };
  }

  const accounts: YtAccount[] = valid.map((acc, idx) => {
    const authUser = acc.authUser ?? String(idx);
    const display = acc.channelName || acc.name || acc.email || `YouTube Account ${idx + 1}`;
    return {
      authUser,
      name: acc.name || display,
      email: acc.email ?? null,
      avatarUrl: acc.photo ?? null,
      channels: [
        {
          id: acc.id,
          name: display,
          handle: acc.email ?? null,
          avatarUrl: acc.photo ?? null,
          brand: Boolean(acc.pageId),
        },
      ],
    };
  });

  const activeAcc = getActiveVaultYtmAccount();
  const activeEntry = activeAcc ? accounts.find((a) => a.channels.some((c) => c.id === activeAcc.id)) : accounts[0];
  const activeChannel = activeEntry?.channels[0] ?? null;

  return {
    browserSignedIn: true,
    connected: true,
    signedIn: Boolean(activeChannel),
    accounts,
    active: activeChannel && activeEntry ? { ...activeChannel, authUser: activeEntry.authUser } : null,
    problem: null,
  };
}

function profileForUrl(urlStr: string, fallback: ProxyProfile): ProxyProfile {
  try {
    const u = new URL(urlStr);
    if (u.pathname.startsWith('/api/jnn/')) return 'yt_botguard';
    if (u.hostname.endsWith('music.apple.com') || u.hostname === 'itunes.apple.com') return 'apple';
    if (u.hostname.endsWith('spotify.com') || u.hostname.endsWith('spotifycdn.com')) return 'spotify';
    if (u.hostname === 's.youtube.com' || u.pathname.startsWith('/api/stats/')) return 'ytm';
    if (u.hostname === 'music.youtube.com' || u.hostname === 'www.youtube.com' || u.hostname === 'youtube.com') {
      if (u.pathname.startsWith('/youtubei/')) {
        return u.hostname === 'music.youtube.com' ? 'ytm' : 'yt_web';
      }
      return 'none';
    }
  } catch {
    /* ignore */
  }
  return fallback;
}

async function proxyHttp(req: HttpRequest, profile: ProxyProfile, extraHeaders?: Record<string, string>, signal?: AbortSignal): Promise<HttpResponse> {
  const headers: Record<string, string> = { ...(req.headers ?? {}), ...(extraHeaders ?? {}) };
  const res = await cloudApi.proxyFetch(
    {
      url: req.url,
      method: req.method ?? 'GET',
      profile: profileForUrl(req.url, profile),
      headers,
      body: req.body,
      responseType: req.bodyEncoding === 'base64' ? 'base64' : 'text',
    },
    { signal },
  );
  return {
    status: res.status,
    headers: res.headers,
    body: res.body,
    bodyEncoding: res.encoding,
    url: res.finalUrl,
  };
}

const cloudBridgeImpl: Bridge = {
  transport: 'external',
  async call<M extends BridgeMethod>(
    method: M,
    params: ParamsOf<M>,
    options?: { timeoutMs?: number; signal?: AbortSignal },
  ): Promise<ResultOf<M>> {
    const signal = options?.signal;
    switch (method) {
      case 'ping':
        return {
          version: 'cloud',
          protocol: BRIDGE_PROTOCOL,
          browser: 'chromium',
          capabilities: ['yt', 'yt.auth', 'yt.stats', 'addon', 'lyrics', 'spotify'],
        } as ResultOf<M>;

      case 'yt.fetch': {
        const p = params as ParamsOf<'yt.fetch'>;
        const headers: Record<string, string> = {};
        for (const [k, v] of Object.entries(p.headers ?? {})) {
          const low = k.toLowerCase();
          if (['authorization', 'cookie', 'x-goog-authuser', 'x-goog-pageid', 'origin', 'referer', 'x-origin'].includes(low)) {
            continue;
          }
          headers[k] = v;
        }
        if (p.auth) {
          const acc = getActiveVaultYtmAccount();
          if (!acc || !(ytmConnectedOverride ?? useCloud.getState().vault.ytm_accounts?.connected !== false)) {
            throw new BridgeCallError('unauthenticated', 'No YouTube Music cookie configured in NepTune Cloud Vault');
          }
          const targetUrl = new URL(p.url);
          const isStatsPing = targetUrl.hostname === 's.youtube.com' || targetUrl.pathname.startsWith('/api/stats/');
          // Stats pings are always signed for YouTube Music regardless of host (matching extension ytFetch.ts).
          const origin = !isStatsPing && targetUrl.hostname === 'www.youtube.com'
            ? 'https://www.youtube.com'
            : 'https://music.youtube.com';
          const authHeader = await buildSapisidAuthorization(acc.cookie, origin);
          headers['Cookie'] = acc.cookie;
          if (authHeader) headers['Authorization'] = authHeader;
          headers['X-Goog-AuthUser'] = acc.authUser ?? '0';
          if (acc.pageId) headers['X-Goog-PageId'] = acc.pageId;
          headers['X-Origin'] = origin;
        }
        return (await proxyHttp({ ...p, headers }, 'ytm', undefined, signal)) as ResultOf<M>;
      }

      case 'yt.authState':
        return buildYtmAuthState() as ResultOf<M>;

      case 'yt.selectChannel': {
        const { channelId } = params as ParamsOf<'yt.selectChannel'>;
        ytmSelectedChannelId = channelId;
        const state = buildYtmAuthState();
        emit({ event: 'yt.authState', data: state });
        return state as ResultOf<M>;
      }

      case 'yt.setConnected': {
        const { connected } = params as ParamsOf<'yt.setConnected'>;
        ytmConnectedOverride = connected;
        const state = buildYtmAuthState();
        emit({ event: 'yt.authState', data: state });
        return state as ResultOf<M>;
      }

      case 'addon.fetch':
        return (await proxyHttp(params as ParamsOf<'addon.fetch'>, 'addon', undefined, signal)) as ResultOf<M>;

      case 'addon.requestPermission':
        return {} as ResultOf<M>;

      case 'lyrics.fetch':
        return (await proxyHttp(params as ParamsOf<'lyrics.fetch'>, 'lyrics', undefined, signal)) as ResultOf<M>;

      case 'lyrics.permissions': {
        const { origins } = params as ParamsOf<'lyrics.permissions'>;
        return { granted: origins } as ResultOf<M>;
      }

      case 'lyrics.requestPermissions':
        return {} as ResultOf<M>;

      case 'spotify.authState': {
        const p = params as ParamsOf<'spotify.authState'>;
        return (await getSpotifyAuthState(Boolean(p.refresh))) as ResultOf<M>;
      }

      case 'spotify.setConnected': {
        const { connected } = params as ParamsOf<'spotify.setConnected'>;
        spotifyConnectedOverride = connected;
        invalidateSpotifyCache();
        const state = await getSpotifyAuthState(true);
        emit({ event: 'spotify.authState', data: state });
        return state as ResultOf<M>;
      }

      case 'spotify.signIn': {
        const cloud = useCloud.getState();
        if (!cloud.vaultUnlocked) {
          cloud.openAuthModal();
        } else if (cloud.authStatus?.remoteLoginEnabled) {
          cloud.openRemoteLogin('spotify');
        }
        return {} as ResultOf<M>;
      }

      case 'spotify.playlists': {
        const { offset } = params as ParamsOf<'spotify.playlists'>;
        const root = await spotifyGql('libraryV3', {
          filters: ['Playlists'],
          order: null,
          textFilter: '',
          features: ['LIKED_SONGS', 'YOUR_EPISODES_V2', 'PRERELEASES', 'EVENTS'],
          limit: 50,
          offset,
          flatten: true,
          expandedFolders: [],
          folderUri: null,
          includeFoldersWhenFlattening: false,
        });
        const library = asObj(getPath(root, 'data', 'me', 'libraryV3'));
        const raw = asArr(library?.items);
        const items: SpotifyPlaylist[] = raw.flatMap((entry) => {
          const wrapper = asObj(getPath(entry, 'item'));
          if (!wrapper || !asStr(wrapper.__typename)?.toLowerCase().includes('playlist')) return [];
          const data = asObj(wrapper.data);
          if (asStr(data?.__typename) !== 'Playlist') return [];
          const uri = asStr(wrapper._uri);
          const name = asStr(data?.name);
          if (!uri || !name?.trim()) return [];
          return [
            {
              id: uri.split(':').pop()!,
              name,
              owner: asStr(getPath(data, 'ownerV2', 'data', 'name')),
              imageUrl: largestSrc(getPath(asArr(getPath(data, 'images', 'items'))[0], 'sources')),
            },
          ];
        });
        if (offset === 0) items.unshift({ id: LIKED_ID, name: 'Liked Songs', owner: null, imageUrl: LIKED_COVER });
        return { items, total: asNum(library?.totalCount) ?? raw.length, raw: raw.length } as ResultOf<M>;
      }

      case 'spotify.tracks': {
        const { playlistId, offset } = params as ParamsOf<'spotify.tracks'>;
        if (playlistId === LIKED_ID) {
          const root = await spotifyGql('fetchLibraryTracks', { offset, limit: 100 });
          const tracksObj = asObj(getPath(root, 'data', 'me', 'library', 'tracks'));
          const raw = asArr(tracksObj?.items);
          const items = raw
            .map((entry) => {
              const wrapper = getPath(entry, 'track');
              const data = getPath(wrapper, 'data');
              return mapSpotifyTrack(data, asStr(getPath(wrapper, '_uri')) ?? asStr(getPath(data, 'uri')));
            })
            .filter((t): t is SpotifyTrack => !!t);
          return { items, total: asNum(tracksObj?.totalCount) ?? raw.length, raw: raw.length } as SpotifyPage<SpotifyTrack> as ResultOf<M>;
        }
        const root = await spotifyGql('fetchPlaylist', {
          uri: `spotify:playlist:${playlistId}`,
          offset,
          limit: 100,
          enableWatchFeedEntrypoint: false,
        });
        const content = asObj(getPath(root, 'data', 'playlistV2', 'content'));
        const raw = asArr(content?.items);
        const items = raw
          .map((entry) => {
            const data = getPath(entry, 'itemV2', 'data');
            return mapSpotifyTrack(data, asStr(getPath(data, 'uri')) ?? asStr(getPath(data, '_uri')));
          })
          .filter((t): t is SpotifyTrack => !!t);
        return { items, total: asNum(content?.totalCount) ?? raw.length, raw: raw.length } as SpotifyPage<SpotifyTrack> as ResultOf<M>;
      }

      case 'spotify.playlist': {
        const { playlistId } = params as ParamsOf<'spotify.playlist'>;
        if (playlistId === LIKED_ID) {
          const root = await spotifyGql('fetchLibraryTracks', { offset: 0, limit: 1 });
          const total = asNum(getPath(root, 'data', 'me', 'library', 'tracks', 'totalCount')) ?? 0;
          return { name: 'Liked Songs', owner: null, imageUrl: LIKED_COVER, total } as ResultOf<M>;
        }
        const root = await spotifyGql('fetchPlaylist', {
          uri: `spotify:playlist:${playlistId}`,
          offset: 0,
          limit: 1,
          enableWatchFeedEntrypoint: false,
        });
        const pl = asObj(getPath(root, 'data', 'playlistV2'));
        return {
          name: asStr(pl?.name) ?? 'Playlist',
          owner: asStr(getPath(pl, 'ownerV2', 'data', 'name')),
          imageUrl: largestSrc(getPath(asArr(getPath(pl, 'images', 'items'))[0], 'sources')),
          total: asNum(getPath(pl, 'content', 'totalCount')) ?? 0,
        } as ResultOf<M>;
      }

      case 'spotify.searchTracks': {
        const { query } = params as ParamsOf<'spotify.searchTracks'>;
        const root = await spotifyGql('searchTracks', {
          searchTerm: query,
          offset: 0,
          limit: 10,
          numberOfTopResults: 5,
          includeAudiobooks: false,
          includePreReleases: false,
          includeAuthors: false,
        });
        const items = asArr(getPath(root, 'data', 'searchV2', 'tracksV2', 'items'))
          .map((entry) => {
            const data = getPath(entry, 'item', 'data');
            return mapSpotifyTrack(data, asStr(getPath(data, 'uri')));
          })
          .filter((t): t is SpotifyTrack => !!t);
        return items as ResultOf<M>;
      }

      case 'spotify.canvas': {
        const { trackId } = params as ParamsOf<'spotify.canvas'>;
        const root = await spotifyGql('canvas', { trackUri: `spotify:track:${trackId}` });
        const url = asStr(getPath(root, 'data', 'trackUnion', 'canvas', 'url'));
        return { url: url?.startsWith('https://') && /\.mp4(?:[?#]|$)/i.test(url) ? url : null } as ResultOf<M>;
      }

      case 'discord.state':
      case 'discord.disconnect':
      case 'discord.setEnabled':
        return { available: false, connected: false, enabled: false, user: null, gateway: 'off', problem: null } as ResultOf<M>;

      default:
        throw new BridgeCallError('unsupported', `Method ${method} is not supported in NepTune Cloud mode`);
    }
  },
  subscribe(listener: Listener): () => void {
    listeners.add(listener);
    return () => listeners.delete(listener);
  },
};

export const CLOUD_VIRTUAL_EXTENSION: DetectedExtension = {
  bridge: cloudBridgeImpl,
  info: {
    version: 'cloud',
    protocol: BRIDGE_PROTOCOL,
    browser: 'chromium',
    capabilities: ['yt', 'yt.auth', 'yt.stats', 'addon', 'lyrics', 'spotify'],
  },
};

// Re-emit auth state updates whenever the Zero-Knowledge Vault unlocks or updates
onCloudVaultChanged(() => {
  invalidateSpotifyCache();
  emit({ event: 'yt.authState', data: buildYtmAuthState() });
  if (isCloudAuthenticated()) {
    void getSpotifyAuthState(true).then((st) => emit({ event: 'spotify.authState', data: st }));
  }
});

/** True when signed into NepTune Cloud and using its proxy/vault bridge. */
export function isCloudBridgeReady(): boolean {
  return isCloudAuthenticated();
}

export function getCloudVirtualExtension(): DetectedExtension | null {
  return isCloudAuthenticated() ? CLOUD_VIRTUAL_EXTENSION : null;
}

function stripHtmlTags(raw: string | null): string | null {
  if (!raw?.trim()) return null;
  const text = raw.replace(/<[^>]+>/g, ' ').replace(/\s+/g, ' ').trim();
  return text || null;
}

/**
 * Fetches Spotify's personal "Made for you" mixes (Daily Mixes, Discover Weekly,
 * Release Radar, Daylist, On Repeat, etc.) via the Cloud proxy, mirroring Android's SpotifyLibrary.madeForYou.
 */
export async function fetchSpotifyMadeForYou(): Promise<SpotifyPlaylist[]> {
  if (!isCloudAuthenticated() || !getVaultSpotifyCookie() || !isSpotifyConnected()) return [];
  const timeZone = Intl.DateTimeFormat().resolvedOptions().timeZone || 'UTC';
  const root = await spotifyGql('home', {
    homeEndUserIntegration: 'INTEGRATION_WEB_PLAYER',
    timeZone,
    sp_t: '',
    facet: '',
    sectionItemsLimit: 20,
    includeHomeChapterVideoCards: false,
    includeEpisodeContentRatingsV2: false,
  });
  const sections = asArr(getPath(root, 'data', 'home', 'sectionContainer', 'sections', 'items'));
  const seen = new Set<string>();
  const out: SpotifyPlaylist[] = [];
  for (const section of sections) {
    for (const item of asArr(getPath(section, 'sectionItems', 'items'))) {
      const data = asObj(getPath(item, 'content', 'data'));
      if (!data) continue;
      if (asStr(data.__typename) !== 'Playlist') continue;
      const fmt = asStr(data.format);
      if (!fmt || !SPOTIFY_PERSONAL_FORMATS.has(fmt)) continue;
      const uri = asStr(data.uri) ?? asStr(getPath(item, 'uri'));
      if (!uri || !uri.startsWith('spotify:playlist:')) continue;
      const id = uri.split(':').pop()!;
      if (seen.has(id)) continue;
      const name = asStr(data.name)?.trim();
      if (!name) continue;
      seen.add(id);
      const imageUrl = largestSrc(getPath(asArr(getPath(data, 'images', 'items'))[0], 'sources'));
      out.push({
        id,
        name,
        owner: stripHtmlTags(asStr(data.description)),
        imageUrl,
      });
    }
  }
  return out;
}

const SPOTIFY_SPCLIENT = 'https://spclient.wg.spotify.com';
const SPOTIFY_ID_RE = /^[A-Za-z0-9]{22}$/;

/**
 * Fetches Spotify's personalized 50-track Song Radio for [spotifyTrackId] via
 * spclient `seed_to_playlist`, mirroring Android's SpotifyWebPlayer.songRadio.
 */
export async function fetchSpotifySongRadioByTrackId(spotifyTrackId: string): Promise<SpotifyTrack[]> {
  if (!SPOTIFY_ID_RE.test(spotifyTrackId)) return [];
  if (!isCloudAuthenticated() || !getVaultSpotifyCookie() || !isSpotifyConnected()) return [];

  const seedUri = `spotify:track:${spotifyTrackId}`;
  const url = `${SPOTIFY_SPCLIENT}/inspiredby-mix/v2/seed_to_playlist/${encodeURIComponent(seedUri)}?response-format=json`;

  let root: Json | null = null;
  for (let attempt = 0; attempt < 2; attempt++) {
    const access = await getSpotifyAccessToken();
    const clientToken = await getSpotifyClientToken(access.clientId);
    const headers: Record<string, string> = {
      Authorization: `Bearer ${access.token}`,
      Accept: 'application/json',
      'App-Platform': 'WebPlayer',
    };
    if (clientToken) headers['Client-Token'] = clientToken;
    const res = await cloudApi.proxyFetch({ url, method: 'GET', profile: 'spotify', headers });
    if (res.status === 401 && attempt === 0) {
      invalidateSpotifyCache();
      continue;
    }
    if (res.status < 200 || res.status >= 300) return [];
    root = asObj(JSON.parse(res.body || '{}'));
    break;
  }

  const mediaItems = asArr(root?.mediaItems);
  let playlistId: string | null = null;
  for (const entry of mediaItems) {
    const uri = asStr(asObj(entry)?.uri);
    if (uri && uri.startsWith('spotify:playlist:')) {
      const candidate = uri.split(':').pop() ?? '';
      if (SPOTIFY_ID_RE.test(candidate)) {
        playlistId = candidate;
        break;
      }
    }
  }
  if (!playlistId) return [];

  const plRoot = await spotifyGql('fetchPlaylist', {
    uri: `spotify:playlist:${playlistId}`,
    offset: 0,
    limit: 50,
    enableWatchFeedEntrypoint: false,
  });
  const content = asObj(getPath(plRoot, 'data', 'playlistV2', 'content'));
  const raw = asArr(content?.items);
  return raw
    .map((entry) => {
      const data = getPath(entry, 'itemV2', 'data');
      return mapSpotifyTrack(data, asStr(getPath(data, 'uri')) ?? asStr(getPath(data, '_uri')));
    })
    .filter((t): t is SpotifyTrack => Boolean(t && t.id !== spotifyTrackId));
}
