import { JIOSAAVN_ORIGIN } from './jiosaavn';
import { create } from 'zustand';
import { currentConfig } from '@/config/remote';
import {
  canAddAddonPlaylists,
  canReadAddonPlaylists,
  canWriteAddonPlaylists,
  encodeAddonItemId,
  endpoint,
  fallbackTitle,
  flacInfo,
  isAddonItemId,
  isLosslessUpgradeManifest,
  mainArtist,
  manifestOf,
  matches,
  matchesFallback,
  parseAddonItemId,
  plainLosslessParams,
  publicHttps,
  qualityParams,
  resolveAddonIconUrl,
  type Addon,
  type AddonAlbum,
  type AddonArtist,
  type AddonAuthDescriptor,
  type AddonAuthMe,
  type AddonPlaylist,
  type CatalogTrack,
  type Recording,
} from '@opentune/shared/addons';
import type { ArtistPage, HeaderInfo, MusicItem, Shelf, Track } from '@/data/music/types';
import { BridgeCallError } from '@opentune/shared/bridge';
import { cloudApi } from '@/cloud/api';
import { getBridge, isUsingCloudBridge } from '@/extension/bridge';
import { fetchPublished, isRetiredSource, mergeCatalog } from './catalog';
import { askHost } from './hostAccess';
import { needsVerification, verificationHeaders } from './verification';
const KEY = 'opentune:audio-addons';
const SAAVN_KEY = 'opentune:jiosaavn';
/** Twenty of the listener's own and twenty published ones at most. */
function read(): Addon[] { try { const v = JSON.parse(localStorage.getItem(KEY) ?? '[]'); return Array.isArray(v) ? v.filter(x => typeof x?.url === 'string' && typeof x?.name === 'string').slice(0, 40) : []; } catch { return []; } }
/** The saved list without the retired Monochrome sources, written back once when one was there. */
function readSources(): Addon[] {
  const saved = read(), kept = saved.filter(s => !isRetiredSource(s.url));
  if (kept.length !== saved.length) try { localStorage.setItem(KEY, JSON.stringify(kept)); } catch { /* Dropped again next time. */ }
  return kept;
}
function readSaavn(): boolean { try { return localStorage.getItem(SAAVN_KEY) !== 'false'; } catch { return true; } }
export const useAddons = create<{
  sources: Addon[]; update: (sources: Addon[]) => void; status: string; checkingVideoId: string | null;
  /** JioSaavn's 320 kbps AAC, played while (or when no) FLAC is found. On by default, as on Android. */
  jioSaavn: boolean; setJioSaavn: (on: boolean) => void;
  /** Sources whose host the extension hasn't been allowed to reach yet, by id. */
  locked: string[];
}>(set => ({
  sources: readSources(), status: '', checkingVideoId: null, locked: [],
  update: sources => { try { localStorage.setItem(KEY, JSON.stringify(sources)); } catch { /* Kept for this session. */ } clearAddonPrewarmCaches(); set({ sources }); },
  jioSaavn: readSaavn(),
  setJioSaavn: jioSaavn => { try { localStorage.setItem(SAAVN_KEY, String(jioSaavn)); } catch { /* Kept for this session. */ } set({ jioSaavn }); },
}));

function parseManifestAuth(raw: unknown): AddonAuthDescriptor | null {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null;
  const obj = raw as Record<string, unknown>;
  const loginUrl = typeof obj.loginUrl === 'string' ? obj.loginUrl.trim() : undefined;
  const oauthStartUrl = typeof obj.oauthStartUrl === 'string' && obj.oauthStartUrl.trim() ? obj.oauthStartUrl.trim() : undefined;
  const cookieName = typeof obj.cookieName === 'string' ? obj.cookieName.trim() : undefined;
  const refreshCookieName = typeof obj.refreshCookieName === 'string' && obj.refreshCookieName.trim() ? obj.refreshCookieName.trim() : undefined;
  const refreshable = typeof obj.refreshable === 'boolean' ? obj.refreshable : undefined;
  const cookieDomains = Array.isArray(obj.cookieDomains)
    ? obj.cookieDomains.filter((d): d is string => typeof d === 'string' && d.trim().length > 0)
    : undefined;
  const label = typeof obj.label === 'string' ? obj.label.trim() : undefined;
  const instructions = typeof obj.instructions === 'string' && obj.instructions.trim() ? obj.instructions.trim() : undefined;
  const type = obj.type === 'browser' || obj.type === 'oauth' || obj.type === 'token' ? obj.type : undefined;
  if (!loginUrl && !oauthStartUrl && !cookieName && !type && !instructions) return null;
  return { type, loginUrl, oauthStartUrl, cookieDomains, cookieName, refreshCookieName, refreshable, label, instructions };
}

/**
 * Folds the sources published from the owner dashboard into the list ("Added by
 * admin"), keeping the listener's order and on/off for them. Quiet on failure:
 * the list as it was keeps working.
 */
export async function syncPublished(force = false): Promise<boolean> {
  try {
    const published = await fetchPublished(force);
    if (published) {
      const { sources, update } = useAddons.getState();
      const merged = mergeCatalog(sources, published);
      if (JSON.stringify(merged) !== JSON.stringify(sources)) update(merged);
    }
  } catch { /* keep existing */ }
  await syncServerAddons();
  return true;
}

/**
 * Fetches server-managed add-ons from the connected NepTune Cloud server (`/v1/addons`)
 * and merges them into `useAddons.sources`, preserving manual user sources and applying
 * each user's effective on/off state (`auto_enable` or `catalog` preference).
 */
export async function syncServerAddons(): Promise<boolean> {
  try {
    const { isCloudAuthenticated } = await import('@/cloud/store');
    if (!isCloudAuthenticated()) return false;
    const { addons } = await cloudApi.listServerAddons();
    const { sources, update } = useAddons.getState();

    const cloudPrefix = 'cloud:';
    const incoming: Addon[] = addons.map((a) => ({
      id: `${cloudPrefix}${a.id}`,
      name: a.name,
      url: endpoint(a.url, 'manifest.json'),
      enabled: a.userEnabled,
      admin: true,
      ownerOff: !a.enabled,
      addonId: a.addonId,
      iconUrl: resolveAddonIconUrl(a.url, a.iconUrl ?? (typeof a.manifest?.iconUrl === 'string' ? a.manifest.iconUrl : null)),
      protocolVersion: a.protocolVersion,
      capabilities: a.capabilities,
      upgradeable: a.upgradeable,
      login: a.login,
      loginRequired: a.loginRequired,
      auth: parseManifestAuth(a.manifest?.auth),
    }));

    const incomingUrls = new Set(incoming.map((a) => a.url));
    // Keep non-cloud sources (unless superseded by a server-managed entry for the same URL)
    const kept = sources.filter((s) => !s.id.startsWith(cloudPrefix) && !incomingUrls.has(s.url));
    const next = [...incoming, ...kept];
    if (JSON.stringify(next) !== JSON.stringify(sources)) update(next);
    return true;
  } catch {
    return false;
  }
}
const cache = new Map<string, { until: number; value: unknown }>();
const pending = new Map<string, Promise<unknown>>();
/** Servers that said 429, until when. Held for one song only, as on Android: the next song asks again. */
const cooldown = new Map<string, number>();
let cooldownSong = '';
/**
 * Servers a page can't read (no CORS), until when: asked through the extension
 * meanwhile, then directly again, so one bad answer doesn't stick for the session.
 */
const corsBlocked = new Map<string, number>();
const CORS_RETRY_MS = 10 * 60_000;
/** Servers that have answered this page directly: a later failure there is the network or the server, never CORS. */
const corsOk = new Set<string>();
/** Servers known never to let a page read them (JioSaavn's catalog API): straight to the extension, never a blocked request first. */
const NO_CORS_ORIGINS = new Set([JIOSAAVN_ORIGIN]);
/** The extension's refusal for a host it hasn't been allowed to reach. */
const isPermission = (error: unknown) => error instanceof BridgeCallError && error.code === 'permission';
export async function fetchJson(
  url: string,
  opts?: { authToken?: string | null; noCache?: boolean },
): Promise<unknown> {
  const origin = publicHttps(url).origin;
  if ((cooldown.get(origin) ?? 0) > Date.now()) throw new Error('is rate limiting requests; it is asked again on the next song');
  const authToken = opts?.authToken?.trim() || null;
  const cacheKey = authToken ? `${url}#auth:${authToken.slice(-8)}` : url;
  if (!opts?.noCache) {
    const old = cache.get(cacheKey); if (old && old.until > Date.now()) return old.value;
  }
  const running = pending.get(cacheKey); if (running) return running;
  const job = (async () => {
    let status: number, text: string, retryAfter = '';
    try {
      if (NO_CORS_ORIGINS.has(origin) || (corsBlocked.get(origin) ?? 0) > Date.now()) throw new TypeError('Blocked by CORS');
      const headers: Record<string, string> = { ...(await verificationHeaders(url)) };
      if (authToken) headers['X-OpenTune-Addon-Auth'] = authToken;
      const r = await fetch(url, {
        headers,
        credentials: 'omit',
        redirect: 'error',
        referrerPolicy: 'no-referrer',
        ...(authToken ? { cache: 'no-store' as const } : {}),
        signal: AbortSignal.timeout(currentConfig().data.network.timeoutMs),
      });
      status = r.status;
      retryAfter = r.headers.get('retry-after') ?? '';
      const reader = r.body?.getReader(); if (!reader) throw new Error('Empty response');
      const decoder = new TextDecoder(); text = ''; let size = 0;
      try { while (true) { const item = await reader.read(); if (item.done) break; size += item.value.length; if (size > 2097152) throw new Error('Response too large'); text += decoder.decode(item.value, { stream: true }); } text += decoder.decode(); }
      finally { await reader.cancel().catch(() => {}); }
      corsOk.add(origin);
    } catch (error) {
      // Proofs and enrollment errors must never be forwarded to extension/third-party requests.
      if (needsVerification(url)) throw error;
      // Only a server that refuses pages (no CORS) is a reason to go through the extension.
      // A timeout is a slow server, and a failure from one that has answered here before is
      // the network or an error page: those are said as they are, not as a missing permission.
      if (!(error instanceof TypeError)) throw error instanceof DOMException && error.name === 'TimeoutError' ? new Error('timed out (the server is slow or waking up)') : error;
      if (corsOk.has(origin)) throw new Error("couldn't be reached (network error)");
      const bridge = getBridge(); if (!bridge) throw new Error("doesn't let browsers ask it directly; the NepTune extension can");
      corsBlocked.set(origin, Date.now() + CORS_RETRY_MS);
      const r = await bridge.call('addon.fetch', { url }); status = r.status; text = r.body; retryAfter = r.headers['retry-after'] ?? '';
    }
    if (status === 429) {
      // As long as the server asks (Retry-After), within reason; 30 s when it doesn't say.
      const wait = Number(retryAfter);
      cooldown.set(origin, Date.now() + (Number.isFinite(wait) && wait > 0 ? Math.min(120, Math.max(5, wait)) * 1000 : 30_000));
      throw new Error('is rate limiting requests; it is asked again on the next song');
    }
    if (status < 200 || status >= 300) throw new HttpError(status, reasonIn(text));
    const value: unknown = JSON.parse(text);
    if (!opts?.noCache) {
      if (cache.size > 100) cache.clear();
      cache.set(cacheKey, { until: Date.now() + (new URL(url).pathname.includes('/stream/') ? 300000 : 600000), value });
    }
    return value;
  })().finally(() => pending.delete(cacheKey));
  pending.set(cacheKey, job); return job;
}
/** A source's own explanation, when it sent one ({"error": "..."}), kept short. */
function reasonIn(text: string): string {
  try {
    const error = (JSON.parse(text) as { error?: unknown }).error;
    return typeof error === 'string' ? error.slice(0, 140) : '';
  } catch {
    return '';
  }
}
export class HttpError extends Error {
  constructor(readonly status: number, readonly reason: string) {
    super(`returned HTTP ${status}${reason ? `: ${reason}` : ''}`);
  }
}
export async function addSource(raw: string): Promise<void> {
  const url = endpoint(raw, 'manifest.json');
  if (isRetiredSource(url)) throw new Error('NepTune no longer offers this source');
  const manifest = manifestOf(await fetchJson(url));
  const { sources, update } = useAddons.getState();
  if (sources.filter(s => !s.admin).length >= 20) throw new Error('Up to 20 sources can be added');
  if (sources.some(x => x.url === url)) throw new Error('This source is already added');
  update([
    ...sources,
    {
      id: crypto.randomUUID(),
      name: manifest.name,
      url,
      enabled: true,
      addonId: manifest.id,
      iconUrl: resolveAddonIconUrl(url, manifest.iconUrl),
      protocolVersion: manifest.protocolVersion ?? 1,
      capabilities: manifest.capabilities,
      upgradeable: manifest.upgradeable,
      login: manifest.login,
      loginRequired: manifest.loginRequired,
    },
  ]);
}
export async function allowSource(raw: string): Promise<void> {
  const bridge = getBridge(); if (!bridge) throw new Error('Install the NepTune extension first');
  await bridge.call('addon.requestPermission', { url: publicHttps(raw).href });
}
/** Whether the extension may reach [origin] for add-ons and JioSaavn, or null without the extension. */
export const hostAllowed = (origin: string): Promise<boolean | null> => {
  const bridge = getBridge();
  return askHost(bridge ? (method, params) => bridge.call(method, params) : null, origin);
};
/** Asks for every one of these sources' hosts on one extension page (an older extension asks for the first). */
export async function allowSources(sources: Addon[]): Promise<void> {
  const bridge = getBridge(); if (!bridge) throw new Error('Install the NepTune extension first');
  const [first, ...rest] = sources.map(s => publicHttps(s.url).href);
  if (first) await bridge.call('addon.requestPermission', { url: first, urls: rest });
}
function setLocked(id: string, locked: boolean) {
  const now = useAddons.getState().locked;
  if (locked !== now.includes(id)) useAddons.setState({ locked: locked ? [...now, id] : now.filter(x => x !== id) });
}
/**
 * Reads each enabled source's manifest to learn which hosts still need the
 * extension's permission, so Audio sources can offer to allow them before a
 * song needs them. Cached manifests make this cheap.
 */
export async function checkAccess(): Promise<void> {
  await Promise.all(useAddons.getState().sources.filter(s => s.enabled && !s.ownerOff).map(async source => {
    try { await fetchJson(source.url); setLocked(source.id, false); }
    catch (error) { if (isPermission(error)) setLocked(source.id, true); }
  }));
}
/** [cors]: whether the file's server lets a page read it; [stated]: the format is the source's word, as the browser couldn't read the header. */
export type LosslessResult = { url: string; provider: string; bits: number; rate: number; duration: number; sourceId: string; cors: boolean; stated: boolean; transport?: 'dash' | 'hls' | null };
/** Every verified file, best first, and why each other source had nothing. */
export type LosslessSearch = { ranked: LosslessResult[]; notes: string[]; transient: boolean };
/** Errors worth asking again about a little later: the server erred or was busy, it didn't say no. */
const TRANSIENT = /HTTP (5\d\d|408)|rate limit|timed? ?out|abort|network|failed to fetch/i;
class NoMatch extends Error {}
/** Any step's refusal by the extension: the source is marked so Audio sources offers to allow it. */
async function checkSource(source: Addon, recording: Recording): Promise<LosslessResult> {
  try {
    return await checkSourceSteps(source, recording);
  } catch (error) {
    if (!isPermission(error)) throw error;
    setLocked(source.id, true);
    throw new NoMatch('needs your OK: open Settings › Audio sources and press Allow');
  }
}
type StreamReply = { url?: string; encrypted?: boolean; manifest?: string; codec?: string; format?: string; sampleRate?: number; bitDepth?: number };

async function probeFlacHeaderBytes(url: string): Promise<{ bytes: Uint8Array; cors: boolean }> {
  try {
    const r = await fetch(url, { headers: { Range: 'bytes=0-4095' }, credentials: 'omit', redirect: 'error', referrerPolicy: 'no-referrer', signal: AbortSignal.timeout(6000) });
    if (!r.ok || !r.body) throw new Error(`its file server returned HTTP ${r.status}`);
    const reader = r.body.getReader(); let bytes = new Uint8Array(0);
    try { while (bytes.length < 42) { const part = await reader.read(); if (part.done) break; const merged = new Uint8Array(bytes.length + Math.min(part.value.length, 4096)); merged.set(bytes); merged.set(part.value.slice(0, 4096), bytes.length); bytes = merged; } }
    finally { await reader.cancel().catch(() => {}); }
    return { bytes, cors: true };
  } catch (error) {
    if (error instanceof TypeError && isUsingCloudBridge()) {
      const proxied = await cloudApi.proxyFetch({
        url,
        method: 'GET',
        profile: 'addon',
        headers: { Range: 'bytes=0-4095' },
        responseType: 'base64',
      }, { timeoutMs: 8000 });
      if (proxied.status >= 200 && proxied.status < 300 && proxied.body) {
        const raw = atob(proxied.body);
        const bytes = new Uint8Array(Math.min(raw.length, 4096));
        for (let i = 0; i < bytes.length; i++) bytes[i] = raw.charCodeAt(i);
        return { bytes, cors: false };
      }
    }
    throw error;
  }
}

export function isIOSBrowser(): boolean {
  if (typeof navigator === 'undefined') return false;
  return /iPhone|iPod|iPad/i.test(navigator.userAgent) || (navigator.platform === 'MacIntel' && navigator.maxTouchPoints > 1);
}

let rawFlacSupport: boolean | null = null;
/** True when the browser's native <audio> element can decode raw FLAC streams (false on iOS WebKit). */
export function canPlayRawFlacInBrowser(): boolean {
  if (rawFlacSupport !== null) return rawFlacSupport;
  if (typeof document === 'undefined') return true;
  if (isIOSBrowser()) {
    rawFlacSupport = false;
    return false;
  }
  try {
    const audio = document.createElement('audio');
    rawFlacSupport = Boolean(audio.canPlayType('audio/flac') || audio.canPlayType('audio/x-flac'));
  } catch {
    rawFlacSupport = true;
  }
  return rawFlacSupport;
}

function canPlayDashInBrowser(): boolean {
  if (typeof window === 'undefined' || isIOSBrowser()) return false;
  return typeof window.MediaSource !== 'undefined';
}

function detectSegmentedTransport(stream: StreamReply, url: string): 'dash' | 'hls' | null {
  const kind = `${stream.manifest ?? ''} ${stream.format ?? ''}`.toLowerCase();
  if (kind.includes('dash') || kind.includes('mpd') || /\.mpd(?:$|\?)/i.test(url)) {
    return canPlayDashInBrowser() ? 'dash' : null;
  }
  if (kind.includes('hls') || kind.includes('m3u8') || /\.m3u8(?:$|\?)/i.test(url)) return 'hls';
  return null;
}

function buildLosslessQualityAttempts(params: Record<string, string>, plainParams: Record<string, string> | null): Record<string, string>[] {
  const attempts: Record<string, string>[] = [];
  const seen = new Set<string>();
  const pushUnique = (p: Record<string, string>) => {
    const k = JSON.stringify(p);
    if (!seen.has(k)) {
      seen.add(k);
      attempts.push(p);
    }
  };
  // On iOS Safari, Hi-Res (24-bit / >48kHz) and DASH (.mpd) stall in <audio>; only request plain 16-bit LOSSLESS.
  if (!canPlayDashInBrowser()) {
    if (plainParams) pushUnique(plainParams);
    pushUnique({ ...params, quality: 'LOSSLESS' });
    pushUnique({ ...params, quality: 'lossless' });
    if (!params.quality || !/hi.?res/i.test(params.quality)) {
      pushUnique(params);
    }
    return attempts;
  }
  pushUnique(params);
  if (plainParams) pushUnique(plainParams);
  if (!params.quality || /hi.?res|max|best/i.test(params.quality)) {
    pushUnique({ ...params, quality: 'LOSSLESS' });
    pushUnique({ ...params, quality: 'lossless' });
  }
  return attempts;
}

function isBrowserCompatibleFlac(bits: number, rate: number): boolean {
  if (!isIOSBrowser()) return true;
  return bits <= 16 && rate <= 48000;
}

async function checkSourceSteps(source: Addon, recording: Recording): Promise<LosslessResult> {
  let manifest;
  try { manifest = manifestOf(await fetchJson(source.url)); setLocked(source.id, false); }
  catch (error) {
    if (isPermission(error)) throw error;
    // Its manifest is the first thing asked for: failing here means the server is down, not the song missing.
    if (error instanceof HttpError && error.status !== 429) throw new Error(`is offline right now (HTTP ${error.status})`);
    throw error;
  }
  // Web cannot verify the physical output route. Respect this gate conservatively.
  if (manifest.checkValidLossless) throw new NoMatch("plays in the Android app only: it needs a verified wired or USB output, which a browser can't check");
  const params = qualityParams(manifest);
  const plainParams = plainLosslessParams(manifest, params);

  const primaryResponse = await fetchJson(endpoint(source.url, 'search', { ...params, q: `${recording.title} ${recording.artist}` })) as { tracks?: CatalogTrack[] };
  let candidates = (primaryResponse.tracks ?? []).filter(x => matches(recording, x));

  // Step-2 fallback lookup (mirrors Android AddonResolver): strips parenthetical/guest suffixes and secondary artists.
  if (candidates.length === 0) {
    const fbTitle = fallbackTitle(recording.title);
    const fbArtist = mainArtist(recording.artist);
    const hasFallback = fbTitle !== null || fbArtist.toLowerCase() !== recording.artist.trim().toLowerCase();
    if (hasFallback) {
      const fallbackRec: Recording = { title: fbTitle ?? recording.title, artist: fbArtist, duration: recording.duration };
      candidates = (primaryResponse.tracks ?? []).filter(x => matchesFallback(fallbackRec, x));
      if (candidates.length === 0) {
        const fbQuery = `${fallbackRec.title} ${fallbackRec.artist}`.trim();
        const fbResponse = await fetchJson(endpoint(source.url, 'search', { ...params, q: fbQuery })) as { tracks?: CatalogTrack[] };
        candidates = (fbResponse.tracks ?? []).filter(x => matchesFallback(fallbackRec, x));
      }
    }
  }

  if (candidates.length === 0) throw new NoMatch('no matching recording');

  const attempts = buildLosslessQualityAttempts(params, plainParams);

  let lastReason = 'no stream for this song';
  for (const match of candidates.slice(0, 3)) {
    let stream: StreamReply | null = null;
    let segmentedFallback: StreamReply | null = null;
    for (let i = 0; i < attempts.length; i++) {
      const qParams = attempts[i]!;
      try {
        const reply = await fetchJson(endpoint(source.url, `stream/${encodeURIComponent(match.id)}`, qParams)) as StreamReply;
        if (reply.url && !reply.encrypted && (!reply.manifest || reply.manifest === 'none')) {
          stream = reply;
          // If the source explicitly says lossy on hi-res, try plain lossless before giving up
          const formatStr = `${reply.codec ?? ''} ${reply.format ?? ''}`;
          const looksLossy = /\b(aac|mp3|opus|ogg|m4a|lossy|high|low)\b/i.test(formatStr) && !/flac|lossless/i.test(formatStr);
          if (!looksLossy || i === attempts.length - 1) break;
        } else if (reply.url && !reply.encrypted && !segmentedFallback) {
          segmentedFallback = reply;
        } else if (!stream) {
          stream = reply;
        }
      } catch (error) {
        if (error instanceof HttpError && error.status === 404) {
          lastReason = error.reason || 'no stream for this song';
          continue;
        }
        throw error;
      }
    }

    if (!stream?.url && segmentedFallback?.url) {
      const segUrl = publicHttps(segmentedFallback.url).href;
      const transport = detectSegmentedTransport(segmentedFallback, segUrl);
      if (transport) {
        const bits = Number(segmentedFallback.bitDepth) >= 16 ? Number(segmentedFallback.bitDepth) : 16;
        const rate = Number(segmentedFallback.sampleRate) >= 44100 ? Number(segmentedFallback.sampleRate) : 44100;
        if (isBrowserCompatibleFlac(bits, rate)) {
          return {
            url: segUrl,
            provider: manifest.name,
            bits,
            rate,
            duration: match.duration || recording.duration,
            sourceId: source.id,
            cors: true,
            stated: true,
            transport,
          };
        }
        lastReason = '24-bit Hi-Res FLAC is not supported in iOS Safari';
        continue;
      }
    }

    if (!stream?.url) { lastReason = 'no stream for the match'; continue; }
    if (stream.encrypted || (stream.manifest && stream.manifest !== 'none')) {
      lastReason = 'only a segmented or encrypted stream, which plays on Android';
      continue;
    }

    const url = publicHttps(stream.url).href;
    let probed: { bytes: Uint8Array; cors: boolean };
    try {
      probed = await probeFlacHeaderBytes(url);
    } catch (error) {
      // The file's server doesn't let a page read it (no CORS), so its header can't be measured here.
      // A source that states a FLAC's format plainly is taken at its word; the player still has to
      // decode it, and gives way to the next source if it can't.
      const bits = Number(stream.bitDepth), rate = Number(stream.sampleRate);
      const flac = /flac/i.test(`${stream.codec ?? ''} ${stream.format ?? ''}`);
      if (error instanceof TypeError && flac && bits >= 16 && rate >= 44100) {
        if (!isBrowserCompatibleFlac(bits, rate)) {
          lastReason = '24-bit Hi-Res FLAC is not supported in iOS Safari';
          continue;
        }
        return { url, provider: manifest.name, bits, rate, duration: match.duration, sourceId: source.id, cors: false, stated: true, transport: null };
      }
      throw error instanceof TypeError ? new Error("its file server doesn't let browsers read the file") : error;
    }

    let info: ReturnType<typeof flacInfo>;
    try { info = flacInfo(probed.bytes); } catch { lastReason = "its file isn't FLAC"; continue; }
    if (Math.abs(info.duration - recording.duration) > 3) { lastReason = 'its file is a different length'; continue; }
    if (!isBrowserCompatibleFlac(info.bits, info.rate)) { lastReason = '24-bit Hi-Res FLAC is not supported in iOS Safari'; continue; }
    return { url, provider: manifest.name, ...info, sourceId: source.id, cors: probed.cors, stated: false, transport: null };
  }

  throw new NoMatch(lastReason);
}
/**
 * Asks every enabled source at once and ranks the verified FLAC files by measured
 * quality; equal quality keeps the listener's order. Each source has its own time
 * limits, so a slow one never cuts off another's answer.
 */
export async function findLossless(recording: Recording): Promise<LosslessSearch> {
  if (!canPlayRawFlacInBrowser()) {
    const note = 'Raw FLAC playback is not supported in this browser (iOS WebKit)';
    useAddons.setState({ status: note });
    return { ranked: [], notes: [note], transient: false };
  }
  // A new song: rate limits from the last one are forgotten, and every source is asked again.
  const song = `${recording.title}\n${recording.artist}\n${recording.duration}`;
  if (song !== cooldownSong) { cooldownSong = song; cooldown.clear(); }
  const sources = useAddons.getState().sources.filter(s => s.enabled && !s.ownerOff && isLosslessUpgradeManifest(s));
  if (sources.length === 0) return { ranked: [], notes: [], transient: false };
  useAddons.setState({ status: `Checking ${sources.map(s => s.name).join(', ')}…` });
  const results = await Promise.allSettled(sources.map(source => checkSource(source, recording)));
  const ranked: LosslessResult[] = []; const notes: string[] = []; let transient = false;
  results.forEach((result, i) => {
    if (result.status === 'fulfilled') { ranked.push(result.value); return; }
    const why = result.reason instanceof Error ? result.reason.message : String(result.reason);
    // A server that's down isn't worth asking again within the song; one that's busy is.
    if (!(result.reason instanceof NoMatch) && TRANSIENT.test(why) && !why.startsWith('is offline')) transient = true;
    notes.push(`${sources[i]!.name}: ${why}`);
  });
  // Stable sort: equal quality keeps the order the sources were listed in.
  ranked.sort((a, b) => b.bits * b.rate - a.bits * a.rate);
  const best = ranked[0];
  const found = best ? `${best.provider} · ${best.stated ? 'FLAC, as the source states it' : 'verified FLAC'}` : 'No matching browser-compatible FLAC found';
  useAddons.setState({ status: [found, ...notes].join('\n') });
  return { ranked, notes, transient };
}
/** Adds why the verified files didn't play under what was found. */
export function reportLoadFailures(failures: string[]): void {
  if (!failures.length) return;
  const found = useAddons.getState().status.split("\nCouldn't switch")[0];
  useAddons.setState({ status: `${found}\nCouldn't switch to it: its stream didn't load.\n${failures.join('\n')}\nYouTube keeps playing.` });
}

// ---- Protocol v2 Auth & Catalog (Search, Primary Stream, Related, Playlists, Artists) --

export { getAddonAuthToken, registerAddonAuthTokenProvider } from './authBridge';
import { getAddonAuthToken } from './authBridge';

export function isAddonAccessible(source: Addon): boolean {
  if (!source.enabled || source.ownerOff) return false;
  if (source.loginRequired) {
    const id = source.addonId || source.id;
    return Boolean(getAddonAuthToken(id));
  }
  return true;
}

function v2SourcesWith(capability: string): Addon[] {
  return useAddons.getState().sources.filter(
    s => isAddonAccessible(s) && (s.protocolVersion ?? 1) >= 2 && (s.capabilities ?? []).includes(capability),
  );
}

function findAddonByItemId(itemId: string): { source: Addon; nativeId: string } | null {
  const parsed = parseAddonItemId(itemId);
  if (!parsed) return null;
  const source = useAddons.getState().sources.find(
    s => isAddonAccessible(s) && (s.addonId ?? '').toLowerCase() === parsed.addonId.toLowerCase(),
  );
  return source ? { source, nativeId: parsed.nativeId } : null;
}

/** True when [videoId] belongs to a Protocol v2 add-on with `upgradeable === false`. */
export function isIsolatedAddonTrack(videoId: string): boolean {
  if (!isAddonItemId(videoId)) return false;
  const match = findAddonByItemId(videoId);
  return match ? !match.source.upgradeable : true;
}

const addonTrackMetaCache = new Map<
  string,
  { title: string; artist: string; album: string | null; durationSec: number; isrc: string | null }
>();

function rememberAddonTrackMeta(
  id: string,
  title: string,
  artist: string,
  durationSec: number,
  album?: string | null,
  isrc?: string | null,
) {
  if (addonTrackMetaCache.size > 2000) addonTrackMetaCache.clear();
  const prev = addonTrackMetaCache.get(id);
  addonTrackMetaCache.set(id, {
    title,
    artist,
    album: album?.trim() || prev?.album || null,
    durationSec,
    isrc: isrc?.trim() || prev?.isrc || null,
  });
}

function addonTrackToMusicItem(addonId: string, addonName: string, t: CatalogTrack): MusicItem {
  const artistName = t.artist || addonName;
  const id = encodeAddonItemId(addonId, t.id);
  const durationSec = Number.isFinite(t.duration) && t.duration > 0 ? Math.round(t.duration) : null;
  rememberAddonTrackMeta(id, t.title, artistName, durationSec ?? 0, t.album ?? null, t.isrc ?? null);
  return {
    kind: 'song',
    id,
    title: t.title,
    subtitle: `${artistName} · ${addonName}`,
    artists: [{ name: artistName, id: t.artistId ? encodeAddonItemId(addonId, `artist:${t.artistId}`) : null }],
    album: t.album ? { name: t.album, id: t.albumId ? encodeAddonItemId(addonId, `album:${t.albumId}`) : null } : null,
    thumbnail: t.artworkURL ?? null,
    wide: false,
    durationSec,
    explicit: Boolean(t.explicit),
  };
}

function addonTrackToTrack(addonId: string, addonName: string, t: CatalogTrack): Track {
  const artistName = t.artist || addonName;
  const videoId = encodeAddonItemId(addonId, t.id);
  const durationSec = Number.isFinite(t.duration) && t.duration > 0 ? Math.round(t.duration) : null;
  rememberAddonTrackMeta(videoId, t.title, artistName, durationSec ?? 0, t.album ?? null, t.isrc ?? null);
  return {
    videoId,
    title: t.title,
    artists: [{ name: artistName, id: t.artistId ? encodeAddonItemId(addonId, `artist:${t.artistId}`) : null }],
    album: t.album ? { name: t.album, id: t.albumId ? encodeAddonItemId(addonId, `album:${t.albumId}`) : null } : null,
    durationSec,
    explicit: Boolean(t.explicit),
    thumbnail: t.artworkURL ?? null,
    index: null,
    plays: null,
    isVideo: false,
  };
}

export function addonPlaylistToMusicItem(addonId: string, addonName: string, p: AddonPlaylist): MusicItem {
  const parts: string[] = [];
  if (p.author) parts.push(p.author);
  if (typeof p.trackCount === 'number' && p.trackCount > 0) parts.push(`${p.trackCount} tracks`);
  return {
    kind: 'playlist',
    id: encodeAddonItemId(addonId, p.id),
    title: p.title,
    subtitle: parts.join(' · ') || addonName,
    artists: p.author ? [{ name: p.author, id: p.authorId ? encodeAddonItemId(addonId, `artist:${p.authorId}`) : null }] : [],
    album: null,
    thumbnail: p.artworkURL ?? null,
    wide: false,
    durationSec: null,
    explicit: false,
  };
}

/** Verifies an add-on auth token via `GET /auth/me`. */
export async function fetchAddonAuthMe(addonUrl: string, token: string): Promise<AddonAuthMe> {
  const res = (await fetchJson(endpoint(addonUrl, 'auth/me'), {
    authToken: token,
    noCache: true,
  })) as AddonAuthMe;
  return {
    authenticated: Boolean(res?.authenticated),
    userId: res?.userId ?? null,
    accountName: res?.accountName ?? null,
    avatarUrl: res?.avatarUrl ?? null,
    upgradeable: res?.upgradeable,
    hasGoPlus: res?.hasGoPlus,
    expiresAt: typeof res?.expiresAt === 'number' ? res.expiresAt : null,
  };
}

export type AddonAuthRefreshResult = {
  token: string;
  refreshToken: string;
  expiresAt: number | null;
};

/** Calls Protocol v2 `POST /auth/refresh` to exchange a refresh token for a fresh session token. */
export async function refreshAddonAuthToken(
  addonUrl: string,
  currentToken: string | null,
  refreshToken: string,
): Promise<AddonAuthRefreshResult> {
  const url = endpoint(addonUrl, 'auth/refresh');
  const headers: Record<string, string> = { 'Content-Type': 'application/json' };
  if (currentToken) headers['X-OpenTune-Addon-Auth'] = currentToken;
  const res = await fetch(url, {
    method: 'POST',
    headers,
    body: JSON.stringify({ refreshToken, ...(currentToken ? { token: currentToken } : {}) }),
    credentials: 'omit',
    referrerPolicy: 'no-referrer',
    cache: 'no-store',
    signal: AbortSignal.timeout(12_000),
  });
  if (!res.ok) throw new Error(`Add-on refresh returned HTTP ${res.status}`);
  const data = (await res.json()) as { token?: string; refreshToken?: string; expiresAt?: number | null };
  if (!data?.token) throw new Error('Add-on refresh did not return a new token');
  return {
    token: data.token,
    refreshToken: data.refreshToken || refreshToken,
    expiresAt: typeof data.expiresAt === 'number' ? data.expiresAt : null,
  };
}

/** Queries all enabled Protocol v2 metadata add-ons in parallel and returns one Shelf per matching add-on. */
export async function searchAddonMetadata(query: string, limit = 20): Promise<Shelf[]> {
  const q = query.trim();
  if (!q) return [];
  const sources = v2SourcesWith('metadata');
  if (sources.length === 0) return [];
  const settled = await Promise.allSettled(
    sources.map(async (source): Promise<Shelf | null> => {
      const addonId = source.addonId || source.id;
      const authToken = getAddonAuthToken(addonId);
      const res = (await fetchJson(
        endpoint(source.url, 'search', { q, type: 'tracks', limit: String(limit) }),
        { authToken },
      )) as {
        tracks?: CatalogTrack[];
      };
      const items = (res.tracks ?? [])
        .filter(t => t && t.id && t.title && t.playable !== false)
        .map(t => addonTrackToMusicItem(addonId, source.name, t));
      return items.length > 0
        ? { title: source.name, strapline: 'Add-on', iconUrl: source.iconUrl ?? null, layout: 'tracks', items, seeAll: null }
        : null;
    }),
  );
  const shelves: Shelf[] = [];
  for (const r of settled) {
    if (r.status === 'fulfilled' && r.value !== null) shelves.push(r.value);
  }
  return shelves;
}

export interface AddonPrimaryStream {
  url: string;
  codec: string;
  transport: string | null;
  provider: string;
  bitrate: number | null;
  /** True when the add-on server already proxied the stream on its own HTTPS origin with CORS/Range support. */
  proxied?: boolean;
  /** True when playback started on a fast non-lossless source and should seamlessly upgrade to Lossless in the background. */
  needsLosslessUpgrade?: boolean;
}

export type AddonTrackHint = {
  title?: string;
  artist?: string;
  album?: string | null;
  durationSec?: number | null;
  isrc?: string | null;
  skipLossless?: boolean;
};

type LosslessPrematchHit = {
  sourceId: string;
  trackIds: string[];
  provider: string;
  duration: number;
};

type PrematchedTarget =
  | { kind: 'lossless'; hits: LosslessPrematchHit[]; at: number }
  | { kind: 'audio_source'; sourceId: string; trackId: string; provider: string; losslessUncertain: boolean; at: number };

const PREMATCH_TTL_MS = 30 * 60_000;
const PREFETCH_STREAM_TTL_MS = 12 * 60_000;
const prematchedTrackCache = new Map<string, PrematchedTarget>();
const prematchInFlight = new Map<string, Promise<void>>();
const prefetchedStreamCache = new Map<string, { stream: AddonPrimaryStream; at: number }>();

function clearAddonPrewarmCaches() {
  prematchedTrackCache.clear();
  prematchInFlight.clear();
  prefetchedStreamCache.clear();
}

function getEnabledAudioSourceAddons(): Addon[] {
  return useAddons
    .getState()
    .sources.filter(
      (s) =>
        isAddonAccessible(s) &&
        (s.protocolVersion ?? 1) >= 2 &&
        (s.capabilities ?? []).includes('audio_source') &&
        (s.capabilities ?? []).includes('metadata'),
    )
    .sort((a, b) => Number(Boolean(b.upgradeable)) - Number(Boolean(a.upgradeable)));
}

function getEnabledLosslessAddons(): Addon[] {
  if (!canPlayRawFlacInBrowser()) return [];
  return useAddons.getState().sources.filter((s) => s.enabled && !s.ownerOff && isLosslessUpgradeManifest(s));
}

function resolveTrackMeta(videoId: string, hint?: AddonTrackHint) {
  const cachedMeta = addonTrackMetaCache.get(videoId);
  return {
    title: hint?.title?.trim() || cachedMeta?.title || '',
    artist: hint?.artist?.trim() || cachedMeta?.artist || '',
    album: hint?.album?.trim() || cachedMeta?.album || '',
    durationSec: hint?.durationSec ?? cachedMeta?.durationSec ?? 0,
    isrc: hint?.isrc?.trim() || cachedMeta?.isrc || '',
  };
}

type LosslessIdSearchResult =
  | { status: 'hit'; trackIds: string[]; provider: string; duration: number }
  | { status: 'miss' }
  | { status: 'error' };

/** ID-only search against a single Lossless add-on (calls /search only, NEVER /stream — 0 stream quota cost). */
async function searchLosslessTrackIdOnly(
  source: Addon,
  recording: Recording,
): Promise<LosslessIdSearchResult> {
  try {
    const manifest = manifestOf(await fetchJson(source.url));
    if (manifest.checkValidLossless) return { status: 'miss' };
    const params = qualityParams(manifest);
    const primaryResponse = (await fetchJson(
      endpoint(source.url, 'search', { ...params, q: `${recording.title} ${recording.artist}`.trim() }),
    )) as { tracks?: CatalogTrack[] };
    let candidates = (primaryResponse.tracks ?? []).filter((x) => matches(recording, x));
    if (candidates.length === 0) {
      const fbTitle = fallbackTitle(recording.title);
      const fbArtist = mainArtist(recording.artist);
      const hasFallback = fbTitle !== null || fbArtist.toLowerCase() !== recording.artist.trim().toLowerCase();
      if (hasFallback) {
        const fallbackRec: Recording = { title: fbTitle ?? recording.title, artist: fbArtist, duration: recording.duration };
        candidates = (primaryResponse.tracks ?? []).filter((x) => matchesFallback(fallbackRec, x));
        if (candidates.length === 0) {
          const fbQuery = `${fallbackRec.title} ${fallbackRec.artist}`.trim();
          const fbResponse = (await fetchJson(endpoint(source.url, 'search', { ...params, q: fbQuery }))) as {
            tracks?: CatalogTrack[];
          };
          candidates = (fbResponse.tracks ?? []).filter((x) => matchesFallback(fallbackRec, x));
        }
      }
    }
    const trackIds = candidates.slice(0, 3).map((c) => c.id).filter(Boolean);
    if (trackIds.length === 0) return { status: 'miss' };
    return {
      status: 'hit',
      trackIds,
      provider: manifest.name || source.name,
      duration: candidates[0]?.duration || recording.duration,
    };
  } catch {
    return { status: 'error' };
  }
}

/** Resolves /stream/:id directly on a Lossless add-on using pre-matched candidate trackIds (skips /search). */
async function resolveLosslessStreamByIds(
  source: Addon,
  trackIds: string[],
  expectedDuration: number,
): Promise<AddonPrimaryStream | null> {
  try {
    const manifest = manifestOf(await fetchJson(source.url));
    if (manifest.checkValidLossless) return null;
    const params = qualityParams(manifest);
    const plainParams = plainLosslessParams(manifest, params);
    const attempts = buildLosslessQualityAttempts(params, plainParams);
    for (const trackId of trackIds.slice(0, 3)) {
      let stream: StreamReply | null = null;
      let segmentedFallback: StreamReply | null = null;
      for (let i = 0; i < attempts.length; i++) {
        const qParams = attempts[i]!;
        try {
          const reply = (await fetchJson(endpoint(source.url, `stream/${encodeURIComponent(trackId)}`, qParams))) as StreamReply;
          if (reply.url && !reply.encrypted && (!reply.manifest || reply.manifest === 'none')) {
            stream = reply;
            const formatStr = `${reply.codec ?? ''} ${reply.format ?? ''}`;
            const looksLossy = /\b(aac|mp3|opus|ogg|m4a|lossy|high|low)\b/i.test(formatStr) && !/flac|lossless/i.test(formatStr);
            if (!looksLossy || i === attempts.length - 1) break;
          } else if (reply.url && !reply.encrypted && !segmentedFallback) {
            segmentedFallback = reply;
          }
        } catch {
          /* try plain lossless params or next candidate */
        }
      }
      if (!stream?.url && segmentedFallback?.url) {
        const segUrl = publicHttps(segmentedFallback.url).href;
        const transport = detectSegmentedTransport(segmentedFallback, segUrl);
        if (transport) {
          const bits = Number(segmentedFallback.bitDepth) >= 16 ? Number(segmentedFallback.bitDepth) : 16;
          const rate = Number(segmentedFallback.sampleRate) >= 44100 ? Number(segmentedFallback.sampleRate) : 44100;
          if (isBrowserCompatibleFlac(bits, rate)) {
            return {
              url: segUrl,
              codec: `flac ${bits}-bit ${(rate / 1000).toFixed(1)} kHz`,
              transport,
              provider: manifest.name || source.name,
              bitrate: null,
              needsLosslessUpgrade: false,
            };
          }
        }
      }
      if (!stream?.url || stream.encrypted || (stream.manifest && stream.manifest !== 'none')) continue;
      const url = publicHttps(stream.url).href;
      try {
        const probed = await probeFlacHeaderBytes(url);
        const info = flacInfo(probed.bytes);
        if (expectedDuration > 0 && Math.abs(info.duration - expectedDuration) > 3) continue;
        if (!isBrowserCompatibleFlac(info.bits, info.rate)) continue;
        return {
          url,
          codec: `flac ${info.bits}-bit ${(info.rate / 1000).toFixed(1)} kHz`,
          transport: null,
          provider: manifest.name || source.name,
          bitrate: null,
          needsLosslessUpgrade: false,
        };
      } catch (error) {
        const bits = Number(stream.bitDepth);
        const rate = Number(stream.sampleRate);
        const isFlac = /flac/i.test(`${stream.codec ?? ''} ${stream.format ?? ''}`);
        if (error instanceof TypeError && isFlac && bits >= 16 && rate >= 44100 && isBrowserCompatibleFlac(bits, rate)) {
          return {
            url,
            codec: 'flac',
            transport: null,
            provider: manifest.name || source.name,
            bitrate: null,
            needsLosslessUpgrade: false,
          };
        }
      }
    }
    return null;
  } catch {
    return null;
  }
}

async function resolveFirstWorkingLosslessHit(
  hits: LosslessPrematchHit[],
  fallbackDuration: number,
): Promise<AddonPrimaryStream | null> {
  const sources = useAddons.getState().sources;
  for (const hit of hits) {
    const source = sources.find((s) => s.id === hit.sourceId && s.enabled && !s.ownerOff);
    if (!source) continue;
    const flacStream = await resolveLosslessStreamByIds(source, hit.trackIds, hit.duration || fallbackDuration);
    if (flacStream) return flacStream;
  }
  return null;
}

/** ID-only match against a single Protocol v2 audio_source add-on (calls /match or /search — 0 /stream calls). */
async function matchAudioSourceTrackIdOnly(
  audioAddon: Addon,
  meta: { title: string; artist: string; album: string; durationSec: number; isrc: string },
): Promise<CatalogTrack | null> {
  const aid = audioAddon.addonId || audioAddon.id;
  const authToken = getAddonAuthToken(aid);
  try {
    const matchParams: Record<string, string> = {};
    if (meta.title) matchParams.title = meta.title;
    if (meta.artist) matchParams.artist = meta.artist;
    if (meta.album) matchParams.album = meta.album;
    if (meta.durationSec > 0) matchParams.duration = String(Math.round(meta.durationSec));
    if (meta.isrc) matchParams.isrc = meta.isrc;
    const matchRes = (await fetchJson(endpoint(audioAddon.url, 'match', matchParams), { authToken })) as {
      track?: CatalogTrack;
    };
    if (matchRes?.track?.id && matchRes.track.playable !== false) {
      return matchRes.track;
    }
  } catch {
    /* add-on may not implement /match or returned 404 — fall back to /search + strict matching */
  }

  const query = `${meta.title} ${meta.artist}`.trim();
  if (!query) return null;
  try {
    const searchRes = (await fetchJson(
      endpoint(audioAddon.url, 'search', { q: query, type: 'tracks', limit: '10' }),
      { authToken },
    )) as { tracks?: CatalogTrack[] };
    const candidates = (searchRes.tracks ?? []).filter((t) => t && t.id && t.playable !== false);
    const targetRec: Recording = { title: meta.title, artist: meta.artist, duration: meta.durationSec };
    const fbTitle = fallbackTitle(meta.title);
    const fbArtist = mainArtist(meta.artist);
    const fallbackRec: Recording = { title: fbTitle ?? meta.title, artist: fbArtist, duration: meta.durationSec };
    return (
      candidates.find((c) => matches(targetRec, c)) ??
      candidates.find((c) => matchesFallback(fallbackRec, c)) ??
      null
    );
  } catch {
    return null;
  }
}

async function fetchAudioSourceStream(audioAddon: Addon, trackId: string): Promise<AddonPrimaryStream | null> {
  try {
    const aid = audioAddon.addonId || audioAddon.id;
    const authToken = getAddonAuthToken(aid);
    const reply = (await fetchJson(
      endpoint(audioAddon.url, `stream/${encodeURIComponent(trackId)}`, { quality: 'HIGH' }),
      { authToken },
    )) as StreamReply & { transport?: string; mediaType?: string; bitrate?: number; proxied?: boolean };
    if (!reply?.url || reply.encrypted) return null;
    const url = publicHttps(reply.url).href;
    const transport = reply.transport ?? (reply.mediaType?.includes('mpegurl') || url.endsWith('.m3u8') ? 'hls' : null);
    return {
      url,
      codec: reply.codec ?? reply.format ?? 'aac',
      transport,
      provider: audioAddon.name,
      bitrate: typeof reply.bitrate === 'number' ? reply.bitrate : null,
      proxied: Boolean(reply.proxied),
    };
  } catch {
    return null;
  }
}

function getFreshPrematch(videoId: string): PrematchedTarget | null {
  const entry = prematchedTrackCache.get(videoId);
  if (!entry) return null;
  if (Date.now() - entry.at > PREMATCH_TTL_MS) {
    prematchedTrackCache.delete(videoId);
    return null;
  }
  return entry;
}

function setPrematch(videoId: string, target: PrematchedTarget) {
  if (prematchedTrackCache.size >= 200) {
    const oldest = prematchedTrackCache.keys().next().value;
    if (oldest !== undefined) prematchedTrackCache.delete(oldest);
  }
  prematchedTrackCache.set(videoId, target);
}

/**
 * Stage 1 queue pre-matcher (ID-only — calls /search and /match only, NEVER /stream).
 * Queries all enabled Lossless add-ons in parallel and caches every matching source
 * without spending any stream quota.
 */
export async function prematchAddonTrack(videoId: string, hint?: AddonTrackHint): Promise<void> {
  if (!isAddonItemId(videoId)) return;
  if (getFreshPrematch(videoId)) return;
  const existingJob = prematchInFlight.get(videoId);
  if (existingJob) return existingJob;

  const job = (async () => {
    const found = findAddonByItemId(videoId);
    if (!found) return;
    const caps = found.source.capabilities ?? [];
    const canStreamDirectly = caps.length === 0 || caps.includes('audio_source');
    if (canStreamDirectly && !found.source.upgradeable) return;

    const meta = resolveTrackMeta(videoId, hint);
    if (!meta.title && !meta.isrc) return;

    // 1. Check ALL enabled Lossless add-ons in parallel via /search only (0 stream quota)
    let losslessUncertain = false;
    if (meta.title) {
      const losslessSources = getEnabledLosslessAddons();
      const recording: Recording = { title: meta.title, artist: meta.artist, duration: meta.durationSec };
      const settled = await Promise.allSettled(
        losslessSources.map(async (source) => ({
          source,
          res: await searchLosslessTrackIdOnly(source, recording),
        })),
      );
      const hits: LosslessPrematchHit[] = [];
      for (const item of settled) {
        if (item.status !== 'fulfilled') {
          losslessUncertain = true;
          continue;
        }
        const { source, res } = item.value;
        if (res.status === 'hit') {
          hits.push({
            sourceId: source.id,
            trackIds: res.trackIds,
            provider: res.provider,
            duration: res.duration,
          });
        } else if (res.status === 'error') {
          losslessUncertain = true;
        }
      }
      if (hits.length > 0) {
        setPrematch(videoId, { kind: 'lossless', hits, at: Date.now() });
        return;
      }
    }

    // 2. No Lossless hit: for direct upgradeable add-ons we already know the exact source + nativeId.
    if (canStreamDirectly) {
      setPrematch(videoId, {
        kind: 'audio_source',
        sourceId: found.source.id,
        trackId: found.nativeId,
        provider: found.source.name,
        losslessUncertain,
        at: Date.now(),
      });
      return;
    }

    // 3. For metadata-only add-ons, pre-match against enabled Protocol v2 audio_source add-ons (0 stream calls)
    const audioAddons = getEnabledAudioSourceAddons();
    for (const audioAddon of audioAddons) {
      const picked = await matchAudioSourceTrackIdOnly(audioAddon, meta);
      if (picked?.id) {
        setPrematch(videoId, {
          kind: 'audio_source',
          sourceId: audioAddon.id,
          trackId: picked.id,
          provider: audioAddon.name,
          losslessUncertain,
          at: Date.now(),
        });
        return;
      }
    }
  })().finally(() => {
    prematchInFlight.delete(videoId);
  });

  prematchInFlight.set(videoId, job);
  return job;
}

/**
 * Stage 2 next-track pre-fetcher (called ONLY for queue[index + 1] after the current track settles).
 * Resolves and caches the actual playable stream URL so hitting Next has 0 ms lookup latency.
 */
export async function prefetchAddonStream(videoId: string, hint?: AddonTrackHint): Promise<void> {
  if (!isAddonItemId(videoId)) return;
  const existing = prefetchedStreamCache.get(videoId);
  if (existing && Date.now() - existing.at < PREFETCH_STREAM_TTL_MS) return;

  const found = findAddonByItemId(videoId);
  if (!found) return;
  const caps = found.source.capabilities ?? [];
  const canStreamDirectly = caps.length === 0 || caps.includes('audio_source');

  let resolved: AddonPrimaryStream | null = null;
  if (canStreamDirectly && !found.source.upgradeable) {
    resolved = await fetchAudioSourceStream(found.source, found.nativeId);
  } else {
    await prematchAddonTrack(videoId, hint);
    const target = getFreshPrematch(videoId);
    const meta = resolveTrackMeta(videoId, hint);
    if (target?.kind === 'lossless') {
      resolved = await resolveFirstWorkingLosslessHit(target.hits, meta.durationSec);
      if (!resolved) {
        if (canStreamDirectly) {
          resolved = await fetchAudioSourceStream(found.source, found.nativeId);
          if (resolved) resolved.needsLosslessUpgrade = false;
        } else {
          for (const audioAddon of getEnabledAudioSourceAddons()) {
            const picked = await matchAudioSourceTrackIdOnly(audioAddon, meta);
            if (picked?.id) {
              resolved = await fetchAudioSourceStream(audioAddon, picked.id);
              if (resolved) {
                resolved.needsLosslessUpgrade = false;
                break;
              }
            }
          }
        }
      }
    } else if (target?.kind === 'audio_source') {
      const audioAddon = useAddons.getState().sources.find((s) => s.id === target.sourceId && isAddonAccessible(s));
      if (audioAddon) {
        resolved = await fetchAudioSourceStream(audioAddon, target.trackId);
        if (resolved) {
          resolved.needsLosslessUpgrade = target.losslessUncertain && getEnabledLosslessAddons().length > 0;
        }
      }
    }
  }

  if (resolved) {
    if (prefetchedStreamCache.size >= 10) {
      const oldest = prefetchedStreamCache.keys().next().value;
      if (oldest !== undefined) prefetchedStreamCache.delete(oldest);
    }
    prefetchedStreamCache.set(videoId, { stream: resolved, at: Date.now() });
  }
}

/**
 * Resolves a primary playable stream for an `addon:<addonId>:<nativeId>` track.
 * - Uses pre-fetched stream URL if available (0 ms lookup for next track in queue).
 * - Uses Stage 1 pre-matched target if available (starts directly on Lossless or winning audio_source without searching).
 * - For cold / newly started tracks, starts fast on a non-lossless audio_source and flags `needsLosslessUpgrade: true`
 *   so playback upgrades seamlessly to Lossless in the background.
 */
let lastResolvedVideoId = '';

export async function resolveAddonPrimaryStream(
  videoId: string,
  hint?: AddonTrackHint,
): Promise<AddonPrimaryStream> {
  const skipLossless = Boolean(hint?.skipLossless);
  if (videoId !== lastResolvedVideoId) {
    lastResolvedVideoId = videoId;
    cooldown.clear();
  }
  if (skipLossless) {
    prefetchedStreamCache.delete(videoId);
    const cachedPrematch = prematchedTrackCache.get(videoId);
    if (cachedPrematch?.kind === 'lossless') prematchedTrackCache.delete(videoId);
  }
  // 0. Instant hit from Stage 2 next-track stream cache
  const prefetched = !skipLossless ? prefetchedStreamCache.get(videoId) : undefined;
  if (prefetched) {
    prefetchedStreamCache.delete(videoId);
    if (Date.now() - prefetched.at < PREFETCH_STREAM_TTL_MS) {
      return prefetched.stream;
    }
  }

  const found = findAddonByItemId(videoId);
  if (!found) throw new Error(`Add-on for ${videoId} is not installed or enabled`);
  const caps = found.source.capabilities ?? [];
  const canStreamDirectly = caps.length === 0 || caps.includes('audio_source');
  const meta = resolveTrackMeta(videoId, hint);
  const hasLossless = !skipLossless && getEnabledLosslessAddons().length > 0;

  // If Stage 1 prematch is already in flight for this track, wait briefly (up to 450ms) so we can start directly on Lossless
  if (!skipLossless) {
    const runningPrematch = prematchInFlight.get(videoId);
    if (runningPrematch) {
      await Promise.race([runningPrematch, new Promise<void>((r) => setTimeout(r, 450))]);
    }
  }

  // 1. Warm hit from Stage 1 queue pre-matcher (applies to ALL upgradeable add-ons so queue skips start directly on Lossless!)
  const prematched = getFreshPrematch(videoId);
  if (!skipLossless && prematched?.kind === 'lossless') {
    const flacStream = await resolveFirstWorkingLosslessHit(prematched.hits, meta.durationSec);
    if (flacStream) return flacStream;
  } else if (prematched?.kind === 'audio_source') {
    const audioAddon = useAddons.getState().sources.find((s) => s.id === prematched.sourceId && isAddonAccessible(s));
    if (audioAddon) {
      const stream = await fetchAudioSourceStream(audioAddon, prematched.trackId);
      if (stream) {
        return {
          ...stream,
          needsLosslessUpgrade: prematched.losslessUncertain && hasLossless,
        };
      }
    }
  }

  // 2. Direct streaming add-on (cold start: start fast, upgrade in background if upgradeable)
  if (canStreamDirectly) {
    const direct = await fetchAudioSourceStream(found.source, found.nativeId);
    if (!direct) throw new Error(`${found.source.name} did not return a playable stream`);
    return {
      ...direct,
      needsLosslessUpgrade: Boolean(found.source.upgradeable) && hasLossless,
    };
  }

  // Non-streaming catalog add-on (cold start)
  if (!meta.title && !meta.isrc) {
    throw new Error(`${found.source.name} cannot stream directly and no track title was provided`);
  }

  // 3. Cold / newly started track: start fast via an enabled audio_source add-on, then upgrade to Lossless in background
  const audioAddons = getEnabledAudioSourceAddons();
  for (const audioAddon of audioAddons) {
    const picked = await matchAudioSourceTrackIdOnly(audioAddon, meta);
    if (!picked?.id) continue;
    const stream = await fetchAudioSourceStream(audioAddon, picked.id);
    if (stream) {
      return {
        ...stream,
        needsLosslessUpgrade: hasLossless,
      };
    }
  }

  // 4. Last-resort fallback: if no audio_source add-on could play it, try Lossless directly
  if (meta.title && hasLossless) {
    try {
      const lossless = await findLossless({
        title: meta.title,
        artist: meta.artist,
        duration: meta.durationSec,
      });
      const best = lossless.ranked[0];
      if (best?.url) {
        return {
          url: best.url,
          codec: 'flac',
          transport: best.transport ?? null,
          provider: best.provider || 'Lossless',
          bitrate: null,
          needsLosslessUpgrade: false,
        };
      }
    } catch {
      /* fall through to error */
    }
  }

  throw new Error(`No enabled audio source add-on could play “${meta.title || meta.isrc}”`);
}

/** Returns all enabled Protocol v2 add-ons that declare `related` and can recommend globally (`upgradeable: true`). */
export function getRelatedAddons(sources: Addon[] = useAddons.getState().sources): Addon[] {
  return sources.filter(
    (s) => isAddonAccessible(s) && (s.protocolVersion ?? 1) >= 2 && (s.capabilities ?? []).includes('related') && Boolean(s.upgradeable),
  );
}

/** Returns all enabled Protocol v2 add-ons that declare `canvas` (and are signed in when login is required). */
export function getCanvasAddons(sources: Addon[] = useAddons.getState().sources): Addon[] {
  return sources.filter((s) => {
    if (!isAddonAccessible(s) || (s.protocolVersion ?? 1) < 2) return false;
    if (!(s.capabilities ?? []).includes('canvas')) return false;
    if (s.login && !getAddonAuthToken(s.addonId || s.id)) return false;
    return true;
  });
}

const addonCanvasCache = new Map<string, string | null>();

/** Fetches a looping Canvas video URL for a track from enabled Protocol v2 `canvas` add-ons. */
export async function fetchAddonCanvas(track: {
  videoId: string;
  title: string;
  artist: string;
  durationSec?: number | null;
}): Promise<string | null> {
  if (addonCanvasCache.has(track.videoId)) return addonCanvasCache.get(track.videoId) ?? null;
  const addons = getCanvasAddons();
  if (addons.length === 0) return null;
  const parsed = parseAddonItemId(track.videoId);
  for (const addon of addons) {
    const aid = addon.addonId || addon.id;
    const nativeId =
      parsed && parsed.addonId.toLowerCase() === aid.toLowerCase()
        ? parsed.nativeId
        : 'lookup';
    const params: Record<string, string> = {};
    if (track.title) params.title = track.title;
    if (track.artist) params.artist = track.artist;
    if (track.durationSec && track.durationSec > 0) params.duration = String(Math.round(track.durationSec));
    try {
      const reply = (await fetchJson(
        endpoint(addon.url, `canvas/${encodeURIComponent(nativeId)}`, params),
        { authToken: getAddonAuthToken(aid) },
      )) as { url?: string | null };
      if (typeof reply?.url === 'string' && /^https:\/\//i.test(reply.url)) {
        if (addonCanvasCache.size > 200) addonCanvasCache.clear();
        addonCanvasCache.set(track.videoId, reply.url);
        return reply.url;
      }
    } catch {
      /* try next canvas add-on */
    }
  }
  if (addonCanvasCache.size > 200) addonCanvasCache.clear();
  addonCanvasCache.set(track.videoId, null);
  return null;
}

/** Fetches Radio / Up Next tracks from the track's own Protocol v2 add-on (`GET /related/{nativeId}`). */
export async function fetchAddonRelated(videoId: string, limit = 20): Promise<Track[]> {
  const found = findAddonByItemId(videoId);
  if (!found || !(found.source.capabilities ?? []).includes('related')) return [];
  const addonId = found.source.addonId || found.source.id;
  const reply = (await fetchJson(
    endpoint(found.source.url, `related/${encodeURIComponent(found.nativeId)}`, { limit: String(limit) }),
    { authToken: getAddonAuthToken(addonId) },
  )) as { tracks?: CatalogTrack[] };
  return (reply.tracks ?? [])
    .filter(t => t && t.id && t.title && t.playable !== false)
    .map(t => addonTrackToTrack(addonId, found.source.name, t));
}

/**
 * Fetches AutoPlay recommendations from a specific Protocol v2 `related` add-on (e.g. `youtube`, `spotify`, `soundcloud`).
 * Passes `title`, `artist`, and `duration` so cross-add-on seeds work seamlessly.
 */
export async function fetchAddonRelatedFrom(
  targetAddonId: string,
  seed: { videoId: string; title?: string; artist?: string; durationSec?: number | null },
  limit = 20,
): Promise<Track[]> {
  const target = getRelatedAddons().find(
    (s) => (s.addonId || s.id).toLowerCase() === targetAddonId.trim().toLowerCase(),
  );
  if (!target) return [];
  const addonId = target.addonId || target.id;
  const parsed = parseAddonItemId(seed.videoId);
  const nativeId =
    parsed && parsed.addonId.toLowerCase() === addonId.toLowerCase()
      ? parsed.nativeId
      : !parsed
        ? seed.videoId
        : 'lookup';
  const params: Record<string, string> = { limit: String(limit) };
  if (seed.title) params.title = seed.title;
  if (seed.artist) params.artist = seed.artist;
  if (seed.durationSec && seed.durationSec > 0) params.duration = String(Math.round(seed.durationSec));
  const reply = (await fetchJson(
    endpoint(target.url, `related/${encodeURIComponent(nativeId)}`, params),
    { authToken: getAddonAuthToken(addonId) },
  )) as { tracks?: CatalogTrack[] };
  return (reply.tracks ?? [])
    .filter((t) => t && t.id && t.title && t.playable !== false)
    .map((t) => addonTrackToTrack(addonId, target.name, t));
}

/** Fetches a Protocol v2 add-on playlist (`GET /playlist/{nativeId}`) formatted for PlaylistPage. */
export async function fetchAddonPlaylist(id: string): Promise<{ header: HeaderInfo; tracks: Track[] }> {
  const found = findAddonByItemId(id);
  if (!found) throw new Error('Add-on for this playlist is not installed or enabled');
  const addonId = found.source.addonId || found.source.id;
  const nativeId = found.nativeId.replace(/^playlist:/, '');
  const res = (await fetchJson(
    endpoint(found.source.url, `playlist/${encodeURIComponent(nativeId)}`),
    { authToken: getAddonAuthToken(addonId) },
  )) as { playlist?: AddonPlaylist; tracks?: CatalogTrack[] };
  const pl = res?.playlist;
  if (!pl) throw new Error('Playlist not found');
  const tracks = (res.tracks ?? [])
    .filter(t => t && t.id && t.title && t.playable !== false)
    .map(t => addonTrackToTrack(addonId, found.source.name, t));
  const totalSec = tracks.reduce((sum, t) => sum + (t.durationSec ?? 0), 0);
  const mins = Math.round(totalSec / 60);
  const metaParts = [`${tracks.length} ${tracks.length === 1 ? 'track' : 'tracks'}`];
  if (mins > 0) metaParts.push(`${mins} min`);
  const header: HeaderInfo = {
    title: pl.title,
    subtitle: `${found.source.name} Playlist${pl.author ? ` · ${pl.author}` : ''}`,
    meta: metaParts.join(' · '),
    description: pl.description ?? null,
    thumbnail: pl.artworkURL ?? tracks[0]?.thumbnail ?? null,
    artists: pl.author
      ? [{ name: pl.author, id: pl.authorId ? encodeAddonItemId(addonId, `artist:${pl.authorId}`) : null }]
      : [],
    explicit: false,
    library: null,
  };
  return { header, tracks };
}

/** Fetches a Protocol v2 add-on artist page (`GET /artist/{nativeId}`) formatted for ArtistPage. */
export async function fetchAddonArtist(id: string): Promise<ArtistPage> {
  const found = findAddonByItemId(id);
  if (!found) throw new Error('Add-on for this artist is not installed or enabled');
  const addonId = found.source.addonId || found.source.id;
  const nativeId = found.nativeId.replace(/^artist:/, '').replace(/^user:/, '');
  const res = (await fetchJson(
    endpoint(found.source.url, `artist/${encodeURIComponent(nativeId)}`, { limit: '25' }),
    { authToken: getAddonAuthToken(addonId) },
  )) as {
    artist?: AddonArtist;
    spotlight?: { tracks?: CatalogTrack[]; playlists?: AddonPlaylist[] };
    topTracks?: CatalogTrack[];
    albums?: AddonAlbum[];
    playlists?: AddonPlaylist[];
  };
  const artist = res?.artist;
  if (!artist) throw new Error('Artist not found');
  const topSongs = (res.topTracks ?? [])
    .filter(t => t && t.id && t.title && t.playable !== false)
    .map(t => addonTrackToTrack(addonId, found.source.name, t));

  const shelves: Shelf[] = [];

  const spotlightItems: MusicItem[] = [
    ...(res.spotlight?.tracks ?? [])
      .filter(t => t && t.id && t.title && t.playable !== false)
      .map(t => addonTrackToMusicItem(addonId, found.source.name, t)),
    ...(res.spotlight?.playlists ?? [])
      .filter(p => p && p.id && p.title)
      .map(p => addonPlaylistToMusicItem(addonId, found.source.name, p)),
  ];
  if (spotlightItems.length > 0) {
    shelves.push({
      title: 'Spotlight',
      strapline: null,
      iconUrl: found.source.iconUrl ?? null,
      layout: 'square',
      items: spotlightItems,
      seeAll: null,
    });
  }

  const playlistItems = (res.playlists ?? [])
    .filter(p => p && p.id && p.title)
    .map(p => addonPlaylistToMusicItem(addonId, found.source.name, p));
  if (playlistItems.length > 0) {
    shelves.push({
      title: 'Playlists',
      strapline: null,
      iconUrl: found.source.iconUrl ?? null,
      layout: 'square',
      items: playlistItems,
      seeAll: null,
    });
  }

  const albumItems: MusicItem[] = (res.albums ?? [])
    .filter(a => a && a.id && a.title)
    .map(a => ({
      kind: 'playlist' as const,
      id: encodeAddonItemId(addonId, a.id),
      title: a.title,
      subtitle: [a.year ? String(a.year) : null, a.trackCount ? `${a.trackCount} tracks` : null].filter(Boolean).join(' · ') || found.source.name,
      artists: a.artist ? [{ name: a.artist, id: a.artistId ? encodeAddonItemId(addonId, `artist:${a.artistId}`) : null }] : [],
      album: null,
      thumbnail: a.artworkURL ?? null,
      wide: false,
      durationSec: null,
      explicit: false,
    }));
  if (albumItems.length > 0) {
    shelves.push({
      title: 'Albums & Sets',
      strapline: null,
      iconUrl: found.source.iconUrl ?? null,
      layout: 'square',
      items: albumItems,
      seeAll: null,
    });
  }

  const followers =
    typeof artist.followers === 'number' && artist.followers > 0
      ? `${artist.followers.toLocaleString()} followers`
      : null;

  return {
    id,
    name: artist.name,
    description: artist.description ?? null,
    heroImage: artist.artworkURL ?? topSongs[0]?.thumbnail ?? null,
    audience: followers,
    subscription: null,
    topSongs,
    topSongsSeeAll: null,
    shelves,
  };
}

/** Fetches a Protocol v2 add-on album (`GET /album/{nativeId}`) as a web AlbumPage. */
export async function fetchAddonAlbum(itemId: string): Promise<import('@/data/music/types').AlbumPage> {
  const found = findAddonByItemId(itemId);
  if (!found) throw new Error('Add-on for this album is not enabled');
  const addonId = found.source.addonId || found.source.id;
  const nativeId = found.nativeId.replace(/^album:/, '');
  const res = (await fetchJson(
    endpoint(found.source.url, `album/${encodeURIComponent(nativeId)}`),
    { authToken: getAddonAuthToken(addonId) },
  )) as {
    album?: {
      id: string;
      title: string;
      artist?: string;
      artistId?: string | null;
      description?: string;
      year?: string | number;
      artworkURL?: string | null;
      trackCount?: number;
    };
    tracks?: CatalogTrack[];
  };
  const al = res?.album;
  if (!al) throw new Error('Album not found');

  const tracks = (res.tracks ?? [])
    .filter((t) => t && t.id && t.title && t.playable !== false)
    .map((t) => addonTrackToTrack(addonId, found.source.name, t));

  return {
    id: itemId,
    title: al.title,
    subtitle: [al.artist, al.year ? String(al.year) : null].filter(Boolean).join(' · ') || found.source.name,
    meta: `${found.source.name} · ${tracks.length} songs`,
    description: al.description ?? null,
    thumbnail: al.artworkURL ?? tracks[0]?.thumbnail ?? null,
    artists: al.artist
      ? [{ name: al.artist, id: al.artistId ? encodeAddonItemId(addonId, `artist:${al.artistId}`) : null }]
      : [],
    explicit: false,
    playlistId: null,
    library: null,
    tracks,
    more: [],
  };
}

export type AddonPlaylistGroup = {
  addonId: string;
  addonName: string;
  addonUrl: string;
  iconUrl: string | null;
  canRead: boolean;
  canAdd: boolean;
  canWrite: boolean;
  signedIn: boolean;
  playlists: MusicItem[];
};

/** Returns every enabled Protocol v2 add-on that declares `playlist_read` (or legacy `playlists`) with its playlists. */
export async function fetchAddonPlaylistGroups(limit = 30): Promise<AddonPlaylistGroup[]> {
  const { sortByPlaylistOrder, useAddonPlaylistOrder } = await import('./playlistOrder');
  const order = useAddonPlaylistOrder.getState().order;
  const sources = sortByPlaylistOrder(
    useAddons.getState().sources.filter(
      s => isAddonAccessible(s) && (s.protocolVersion ?? 1) >= 2 && canReadAddonPlaylists(s.capabilities),
    ),
    s => (s.addonId || s.id).toLowerCase(),
    order,
  );
  if (sources.length === 0) return [];
  const settled = await Promise.allSettled(
    sources.map(async (source): Promise<AddonPlaylistGroup> => {
      const addonId = (source.addonId || source.id).toLowerCase();
      const authToken = getAddonAuthToken(addonId);
      const signedIn = Boolean(authToken);
      const canAdd = canAddAddonPlaylists(source.capabilities);
      const canWrite = canWriteAddonPlaylists(source.capabilities);
      if (source.login && !authToken) {
        return {
          addonId,
          addonName: source.name,
          addonUrl: source.url,
          iconUrl: source.iconUrl ?? null,
          canRead: true,
          canAdd,
          canWrite,
          signedIn: false,
          playlists: [],
        };
      }
      const res = (await fetchJson(endpoint(source.url, 'library/playlists', { limit: String(limit) }), {
        authToken,
      })) as { playlists?: AddonPlaylist[] };
      const playlists = (res.playlists ?? [])
        .filter(p => p && p.id && p.title)
        .map(p => addonPlaylistToMusicItem(addonId, source.name, p));
      return {
        addonId,
        addonName: source.name,
        addonUrl: source.url,
        iconUrl: source.iconUrl ?? null,
        canRead: true,
        canAdd,
        canWrite,
        signedIn,
        playlists,
      };
    }),
  );
  const out: AddonPlaylistGroup[] = [];
  for (const r of settled) {
    if (r.status === 'fulfilled') out.push(r.value);
  }
  return out;
}

/** Fetches user library playlists from all enabled, signed-in Protocol v2 add-ons with `playlist_read`. */
export async function fetchAddonLibraryPlaylists(): Promise<MusicItem[]> {
  const groups = await fetchAddonPlaylistGroups(30);
  return groups.flatMap(g => g.playlists);
}

/** Returns playlist capabilities for the add-on that owns [videoId], or null if not an add-on track. */
export function getAddonPlaylistCapabilities(videoId: string): {
  addonId: string;
  addonName: string;
  addonUrl: string;
  canRead: boolean;
  canAdd: boolean;
  canWrite: boolean;
  signedIn: boolean;
} | null {
  const found = findAddonByItemId(videoId);
  if (!found) return null;
  const addonId = (found.source.addonId || found.source.id).toLowerCase();
  return {
    addonId,
    addonName: found.source.name,
    addonUrl: found.source.url,
    canRead: canReadAddonPlaylists(found.source.capabilities),
    canAdd: canAddAddonPlaylists(found.source.capabilities),
    canWrite: canWriteAddonPlaylists(found.source.capabilities),
    signedIn: Boolean(getAddonAuthToken(addonId)),
  };
}

/** Creates a new playlist on a Protocol v2 add-on (`POST /playlists`, requires `playlist_write`). */
export interface AddonPlaylistTarget {
  addonId: string;
  addonName: string;
  iconUrl: string | null;
  canAdd: boolean;
  canWrite: boolean;
  signedIn: boolean;
}

/**
 * Returns the Protocol v2 add-on(s) that a track can be added to playlists on:
 * - Isolated (`upgradeable === false`) add-on tracks (e.g. SoundCloud) -> only their own add-on.
 * - Upgradeable (`upgradeable === true`) tracks (e.g. YouTube Music, Spotify) -> all enabled
 *   Protocol v2 `upgradeable === true` add-ons that support `playlist_add`.
 */
export function getPlaylistTargetAddons(videoId: string): AddonPlaylistTarget[] {
  const sources = useAddons.getState().sources;
  const toTarget = (s: Addon): AddonPlaylistTarget => {
    const aid = (s.addonId || s.id).toLowerCase();
    return {
      addonId: aid,
      addonName: s.name,
      iconUrl: s.iconUrl ?? null,
      canAdd: canAddAddonPlaylists(s.capabilities),
      canWrite: canWriteAddonPlaylists(s.capabilities),
      signedIn: Boolean(getAddonAuthToken(aid)),
    };
  };

  if (isAddonItemId(videoId)) {
    const owner = findAddonByItemId(videoId);
    if (owner && !owner.source.upgradeable) {
      return [toTarget(owner.source)];
    }
  }

  return sources
    .filter(
      (s) =>
        isAddonAccessible(s) &&
        (s.protocolVersion ?? 1) >= 2 &&
        Boolean(s.upgradeable) &&
        canAddAddonPlaylists(s.capabilities),
    )
    .map(toTarget);
}

/** Fetches the user's playlists for a specific Protocol v2 add-on (formatted for Add to Playlist menus). */
export async function fetchAddonPlaylistsFor(
  addonId: string,
  limit = 50,
): Promise<Array<{ playlistId: string; title: string }>> {
  const cleanAddonId = addonId.trim().toLowerCase();
  const source = useAddons
    .getState()
    .sources.find((s) => isAddonAccessible(s) && (s.addonId || s.id).toLowerCase() === cleanAddonId);
  if (!source) return [];
  const authToken = getAddonAuthToken(cleanAddonId);
  if (!authToken) return [];
  const res = (await fetchJson(
    endpoint(source.url, 'library/playlists', { limit: String(limit) }),
    { authToken },
  )) as { playlists?: AddonPlaylist[] };
  return (res.playlists ?? [])
    .filter((p) => p && p.id && p.title)
    .map((p) => ({
      playlistId: encodeAddonItemId(cleanAddonId, p.id),
      title: p.title,
    }));
}

export interface TrackMatchHint {
  title?: string;
  artist?: string;
  duration?: number | null;
}

export async function createAddonPlaylist(
  addonId: string,
  title: string,
  trackVideoIds: string[] = [],
  description = '',
  hint?: TrackMatchHint,
): Promise<string> {
  const cleanAddonId = addonId.trim().toLowerCase();
  const source = useAddons.getState().sources.find(
    s => isAddonAccessible(s) && (s.addonId || s.id).toLowerCase() === cleanAddonId,
  );
  if (!source || !canWriteAddonPlaylists(source.capabilities)) {
    throw new Error('This add-on does not support creating playlists');
  }
  const authToken = getAddonAuthToken(cleanAddonId);
  if (!authToken) throw new Error(`Sign in to ${source.name} in Cloud settings first`);
  const nativeTrackIds = trackVideoIds
    .map((v) => {
      const p = parseAddonItemId(v);
      if (p && p.addonId.toLowerCase() === cleanAddonId) return p.nativeId;
      if (source.upgradeable && (hint?.title || hint?.artist)) return p ? p.nativeId : v;
      return null;
    })
    .filter((v): v is string => Boolean(v));
  const url = endpoint(source.url, 'playlists');
  const res = await fetch(url, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      'X-OpenTune-Addon-Auth': authToken,
    },
    body: JSON.stringify({
      title: title.trim(),
      description,
      trackIds: nativeTrackIds,
      ...(hint?.title ? { trackTitle: hint.title } : {}),
      ...(hint?.artist ? { artist: hint.artist } : {}),
      ...(hint?.duration ? { duration: Math.round(hint.duration) } : {}),
    }),
    credentials: 'omit',
    referrerPolicy: 'no-referrer',
    cache: 'no-store',
    signal: AbortSignal.timeout(25_000),
  });
  if (!res.ok) {
    const errBody = await res.json().catch(() => null) as { error?: string } | null;
    throw new Error(errBody?.error || `${source.name} returned HTTP ${res.status}`);
  }
  const data = (await res.json()) as { playlist?: { id?: string } };
  // Clear cached library playlists for this add-on (strip /manifest.json from source.url)
  const basePrefix = source.url.replace(/\/manifest\.json\/?$/i, '').replace(/\/+$/, '');
  for (const key of cache.keys()) {
    if (key.startsWith(basePrefix)) cache.delete(key);
  }
  const createdId = data?.playlist?.id || '';
  return createdId ? encodeAddonItemId(cleanAddonId, createdId) : '';
}

/** Adds a track to an existing playlist on a Protocol v2 add-on (`POST /playlist/:id/tracks`, requires `playlist_add`). */
export async function addTrackToAddonPlaylist(
  playlistItemId: string,
  trackVideoId: string,
  hint?: TrackMatchHint,
): Promise<void> {
  const pl = parseAddonItemId(playlistItemId);
  const tr = parseAddonItemId(trackVideoId);
  if (!pl) throw new Error('Invalid add-on playlist');
  const found = findAddonByItemId(playlistItemId);
  if (!found || !canAddAddonPlaylists(found.source.capabilities)) {
    throw new Error('This add-on does not support adding tracks to playlists');
  }
  const sameAddon = Boolean(tr && pl.addonId.toLowerCase() === tr.addonId.toLowerCase());
  const trackOwner = tr ? findAddonByItemId(trackVideoId) : null;
  const crossAddonAllowed = Boolean(found.source.upgradeable && (!trackOwner || trackOwner.source.upgradeable));
  if (!sameAddon && !crossAddonAllowed) {
    throw new Error('Tracks can only be added to playlists from the same add-on');
  }
  const addonId = (found.source.addonId || found.source.id).toLowerCase();
  const authToken = getAddonAuthToken(addonId);
  if (!authToken) throw new Error(`Sign in to ${found.source.name} in Cloud settings first`);
  const url = endpoint(found.source.url, `playlist/${encodeURIComponent(pl.nativeId)}/tracks`);
  const res = await fetch(url, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      'X-OpenTune-Addon-Auth': authToken,
    },
    body: JSON.stringify({
      trackId: sameAddon && tr ? tr.nativeId : tr?.nativeId || trackVideoId,
      ...(hint?.title ? { title: hint.title } : {}),
      ...(hint?.artist ? { artist: hint.artist } : {}),
      ...(hint?.duration ? { duration: Math.round(hint.duration) } : {}),
    }),
    credentials: 'omit',
    referrerPolicy: 'no-referrer',
    cache: 'no-store',
    signal: AbortSignal.timeout(25_000),
  });
  if (!res.ok) {
    const errBody = await res.json().catch(() => null) as { error?: string } | null;
    throw new Error(errBody?.error || `${found.source.name} returned HTTP ${res.status}`);
  }
  const basePrefix = found.source.url.replace(/\/manifest\.json\/?$/i, '').replace(/\/+$/, '');
  for (const key of cache.keys()) {
    if (key.startsWith(basePrefix)) cache.delete(key);
  }
}

/** Removes a track from a playlist on a Protocol v2 add-on (`DELETE /playlist/:id/tracks/:trackId`). */
export async function removeTrackFromAddonPlaylist(playlistItemId: string, trackVideoId: string): Promise<void> {
  const pl = parseAddonItemId(playlistItemId);
  const tr = parseAddonItemId(trackVideoId);
  if (!pl || !tr || pl.addonId.toLowerCase() !== tr.addonId.toLowerCase()) return;
  const found = findAddonByItemId(playlistItemId);
  if (!found || !canAddAddonPlaylists(found.source.capabilities)) return;
  const addonId = (found.source.addonId || found.source.id).toLowerCase();
  const authToken = getAddonAuthToken(addonId);
  if (!authToken) return;
  const url = endpoint(
    found.source.url,
    `playlist/${encodeURIComponent(pl.nativeId)}/tracks/${encodeURIComponent(tr.nativeId)}`,
  );
  const res = await fetch(url, {
    method: 'DELETE',
    headers: { 'X-OpenTune-Addon-Auth': authToken },
    credentials: 'omit',
    referrerPolicy: 'no-referrer',
    cache: 'no-store',
    signal: AbortSignal.timeout(12_000),
  });
  if (!res.ok) throw new Error(`${found.source.name} returned HTTP ${res.status}`);
  const basePrefix = found.source.url.replace(/\/manifest\.json\/?$/i, '').replace(/\/+$/, '');
  for (const key of cache.keys()) {
    if (key.startsWith(basePrefix)) cache.delete(key);
  }
}

/** Deletes a user playlist on a Protocol v2 add-on (`DELETE /playlist/:id`, requires `playlist_write`). */
export async function deleteAddonPlaylist(playlistItemId: string): Promise<void> {
  const pl = parseAddonItemId(playlistItemId);
  if (!pl) throw new Error('Invalid add-on playlist ID');
  const found = findAddonByItemId(playlistItemId);
  if (!found || !canWriteAddonPlaylists(found.source.capabilities)) {
    throw new Error('This add-on does not support deleting playlists');
  }
  const addonId = (found.source.addonId || found.source.id).toLowerCase();
  const authToken = getAddonAuthToken(addonId);
  if (!authToken) throw new Error(`Sign in to ${found.source.name} in Cloud settings first`);
  const url = endpoint(found.source.url, `playlist/${encodeURIComponent(pl.nativeId)}`);
  const res = await fetch(url, {
    method: 'DELETE',
    headers: { 'X-OpenTune-Addon-Auth': authToken },
    credentials: 'omit',
    referrerPolicy: 'no-referrer',
    cache: 'no-store',
    signal: AbortSignal.timeout(12_000),
  });
  if (!res.ok) throw new Error(`${found.source.name} returned HTTP ${res.status}`);
  const basePrefix = found.source.url.replace(/\/manifest\.json\/?$/i, '').replace(/\/+$/, '');
  for (const key of cache.keys()) {
    if (key.startsWith(basePrefix)) cache.delete(key);
  }
}

/** True when [videoId] belongs to an add-on (always likeable in OpenTune/Cloud; upstream sync is best-effort). */
export function canLikeAddonTrack(videoId: string | null): boolean {
  if (!videoId || !isAddonItemId(videoId)) return false;
  return Boolean(findAddonByItemId(videoId));
}

/** Reports a played track to its Protocol v2 add-on (`POST /history/played`) when signed in. */
export async function reportAddonPlayed(videoId: string, playedSeconds: number): Promise<void> {
  const found = findAddonByItemId(videoId);
  if (!found || !(found.source.capabilities ?? []).includes('history')) return;
  const addonId = found.source.addonId || found.source.id;
  const authToken = getAddonAuthToken(addonId);
  if (!authToken) return;
  const url = endpoint(found.source.url, 'history/played');
  await fetch(url, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      'X-OpenTune-Addon-Auth': authToken,
    },
    body: JSON.stringify({ trackId: found.nativeId, playedSeconds }),
    credentials: 'omit',
    referrerPolicy: 'no-referrer',
    signal: AbortSignal.timeout(8_000),
  }).catch(() => undefined);
}

/**
 * Best-effort sync of a like/unlike to the track's Protocol v2 add-on (`POST`/`DELETE /library/likes/:id`).
 * Never throws on upstream 403/network failures so OpenTune/NepTune Cloud favorites still succeed.
 */
export async function setAddonTrackLiked(videoId: string, liked: boolean): Promise<void> {
  const found = findAddonByItemId(videoId);
  if (!found || !(found.source.capabilities ?? []).includes('likes')) return;
  const addonId = found.source.addonId || found.source.id;
  const authToken = getAddonAuthToken(addonId);
  if (!authToken) return;
  const url = endpoint(found.source.url, `library/likes/${encodeURIComponent(found.nativeId)}`);
  await fetch(url, {
    method: liked ? 'POST' : 'DELETE',
    headers: {
      'X-OpenTune-Addon-Auth': authToken,
    },
    credentials: 'omit',
    referrerPolicy: 'no-referrer',
    signal: AbortSignal.timeout(10_000),
  }).catch(() => undefined);
}
