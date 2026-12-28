import { fetchJson, findLossless, reportLoadFailures, resolveAddonPrimaryStream, useAddons, type LosslessResult } from '@/addons/client';
import { isAddonItemId } from '@opentune/shared/addons';
import { findJioSaavn, type SaavnStream } from '@/addons/jiosaavn';
import { SabrStreamingAdapter } from 'googlevideo/sabr-streaming-adapter';
import { buildSabrFormat } from 'googlevideo/utils';
import shaka from 'shaka-player/dist/shaka-player.compiled';
import { Constants, Utils, YT, type Innertube } from 'youtubei.js/web';
import { timed, trackLog } from '../trackLog';
import { botguard } from './botguard';
import { ytAuthSnapshot } from '@/extension/useYtAuth';
import { getInnertube, getSignedInnertube } from './innertube';
import {
  CLIENT_ATTEMPTS,
  usesWebPo,
  excludeClient,
  playerRequest,
  resolvePlayer,
  UnplayableError,
  type PlayerClientName,
  type ResolvedPlayer,
} from './resolver';
import { ShakaPlayerAdapter } from './ShakaPlayerAdapter';
import { getProxiedStreamUrl } from '@/cloud/api';
import { isCloudAuthenticated, useCloud } from '@/cloud/store';
import { isUsingCloudBridge } from '@/extension/bridge';

function shouldProxyAudioStreams(): boolean {
  if (!isCloudAuthenticated()) return false;
  return useCloud.getState().proxyAudioStreaming || isUsingCloudBridge();
}

function isAlreadyCloudProxyUrl(uri: string): boolean {
  const serverUrl = useCloud.getState().serverUrl;
  return Boolean(serverUrl && uri.startsWith(serverUrl));
}

function isSafari(): boolean {
  if (typeof navigator === 'undefined') return false;
  const ua = navigator.userAgent;
  return /Safari/i.test(ua) && !/Chrome|Chromium|CriOS|Edg|OPR|Firefox|FxiOS/i.test(ua);
}

let safariMseAdjusted = false;
function prepareSafariMediaSource(): void {
  if (safariMseAdjusted) return;
  safariMseAdjusted = true;
  // macOS Safari exposes both MediaSource and ManagedMediaSource. Shaka prefers
  // ManagedMediaSource, which emits `endstreaming` after ~30s in inactive windows
  // and can stall audio playback. On desktop Safari where standard MediaSource
  // supports AAC, prefer standard MediaSource (iOS Safari lacks MediaSource and
  // continues using ManagedMediaSource untouched).
  if (
    isSafari() &&
    typeof window !== 'undefined' &&
    'ManagedMediaSource' in window &&
    typeof window.MediaSource !== 'undefined' &&
    window.MediaSource.isTypeSupported('audio/mp4; codecs="mp4a.40.2"')
  ) {
    try {
      Object.defineProperty(window, 'ManagedMediaSource', { value: undefined, configurable: true, writable: true });
    } catch {
      /* ignore if non-configurable */
    }
  }
}

function canUseShaka(): boolean {
  prepareSafariMediaSource();
  shaka.polyfill.installAll();
  return shaka.Player.isBrowserSupported();
}

/** How often, and how far apart, a search that only failed on server errors is asked again. */
const LOSSLESS_RETRIES = 3;
const LOSSLESS_RETRY_MS = 12_000;

/** What the engine knows about the track it loaded. */
export interface LoadedTrack {
  videoId: string;
  title: string;
  author: string;
  durationSec: number;
  /** Largest first. */
  thumbnails: { url: string; width: number; height: number }[];
  client: PlayerClientName | 'ADDON' | 'JIOSAAVN';
  /** The audio format actually selected, e.g. "251 opus 140kbps". */
  format: string;
  loudnessDb: number | null;
}

/** A music video's picture: a video-only DASH manifest over the same response's direct URLs. */
export interface VideoStream {
  videoId: string;
  manifest: string;
  /** Width over height of the largest rendition, e.g. 16/9. */
  aspect: number;
}

/**
 * A square picture is YouTube's art track (a song): the album artwork as a
 * still video. Only a wider picture is a music video worth playing.
 */
const MIN_VIDEO_ASPECT = 1.2;

export class SupersededError extends Error {
  override readonly name = 'SupersededError';
}

/** How long to wait before re-asking after the server sent no media (its backoffs measured 0-2s). */
const RETRY_STREAMING_SECONDS = 2;

/** Waiting longer than this for the first audio means the client's stream isn't going to start. */
const FIRST_AUDIO_TIMEOUT_MS = 15_000;

/**
 * YouTube playback in the browser (prompt §5.2): a player request through
 * YouTube.js, then audio only through Shaka, from the response's direct URLs
 * when it has them (VISIONOS does, and that's what plays; see
 * web/docs/youtube-playback.md) and over SABR through googlevideo otherwise.
 *
 * One engine, one `<audio>` element. Loading a new track supersedes whatever
 * was loading before. A client that fails to stream is excluded for the track
 * and the next one in the walk is tried, at the same position.
 */
export class YouTubeEngine {
  readonly audio: HTMLAudioElement;
  private player: shaka.Player | null = null;
  private adapter: SabrStreamingAdapter | null = null;
  private yt: Innertube | null = null;
  private generation = 0;
  private loading = false;
  private current: { videoId: string; client: PlayerClientName; signed: boolean } | null = null;
  /** The response the playing track streams from, when it has direct URLs; the video picture comes from it too. */
  private direct: ResolvedPlayer | null = null;
  private preferredCodecs: string[];
  private addonTrack: LoadedTrack | null = null;

  /** Raised when a track can't be played at all, after every fallback. */
  onFatal: (videoId: string, message: string, permanent: boolean) => void = () => {};
  /** Raised when the engine moved a track to another client mid-playback. */
  onRecovered: (track: LoadedTrack) => void = () => {};

  constructor(audio: HTMLAudioElement) {
    this.audio = audio;
    // Opus (itag 251) when the browser can decode it in MSE, AAC (140)
    // otherwise, which is Safari: unsupported, but it must not crash.
    const opus = typeof MediaSource !== 'undefined' && MediaSource.isTypeSupported('audio/webm; codecs="opus"');
    this.preferredCodecs = opus ? ['opus', 'mp4a'] : ['mp4a'];
    this.audio.addEventListener('error', () => this.onNativeAudioError());
  }

  private async ensurePlayer(): Promise<shaka.Player> {
    if (this.player) {
      if (this.player.getMediaElement() !== this.audio) {
        await this.player.attach(this.audio);
      }
      return this.player;
    }
    prepareSafariMediaSource();
    shaka.polyfill.installAll();
    if (!shaka.Player.isBrowserSupported()) throw new Error('This browser can’t play YouTube streams (no Media Source Extensions)');
    const player = new shaka.Player();
    player.configure({
      manifest: { disableVideo: true, disableText: true, disableThumbnails: true },
      abr: { enabled: false },
      preferredAudioCodecs: this.preferredCodecs,
      streaming: {
        bufferingGoal: 120,
        rebufferingGoal: 0.01,
        bufferBehind: 300,
        retryParameters: { maxAttempts: 3, baseDelay: 800, backoffFactor: 1.5, fuzzFactor: 0.4, timeout: 30_000 },
        failureCallback: (error: shaka.util.Error) => {
          if (!isRefusal(error)) player.retryStreaming(RETRY_STREAMING_SECONDS);
        },
      },
    });
    const net = player.getNetworkingEngine();
    net?.registerRequestFilter(async (_type, request) => {
      if (this.adapter) return; // ShakaPlayerAdapter proxies SABR requests after metadata lookup
      if (!shouldProxyAudioStreams()) return;
      if (request.method !== 'GET' && request.method !== 'HEAD') return;
      const uri = request.uris[0];
      if (!uri || !/^https?:\/\//i.test(uri) || isAlreadyCloudProxyUrl(uri)) return;
      const profile = /googlevideo\.com/i.test(uri) ? 'yt_stream' : 'addon';
      request.uris = [await getProxiedStreamUrl(uri, profile)];
    });
    await player.attach(this.audio);
    player.addEventListener('error', (event) => this.onShakaError((event as unknown as { detail: shaka.util.Error }).detail));
    this.player = player;
    return player;
  }

  /** Pays the cold costs before the first tap (InnerTubeXResolver.warm): the session, the player script, BotGuard. */
  async warm(): Promise<void> {
    this.yt ??= await getInnertube();
    await botguard.init().catch((error: unknown) => trackLog.w(`BotGuard warm-up failed: ${String(error)}`));
  }

  /**
   * Loads [videoId] and starts it at [startSec]. Resolves once audio is
   * actually flowing; rejects with [UnplayableError] for a settled "no",
   * [SupersededError] if another load replaced this one.
   */
  async load(
    videoId: string,
    { startSec = 0, autoplay = true, tryAddons = true, hint }: {
      startSec?: number; autoplay?: boolean; tryAddons?: boolean;
      /** Track metadata hint from the queue so catalogs are searched accurately. */
      hint?: { title: string; artist: string; album?: string | null; durationSec?: number | null };
    } = {},
  ): Promise<LoadedTrack> {
    useAddons.setState({ checkingVideoId: null });
    const generation = ++this.generation;
    this.loading = true;
    this.addonTrack = null;
    const started = performance.now();
    trackLog.i(`loading at ${startSec.toFixed(1)}s`, videoId);
    try {
      if (isAddonItemId(videoId)) {
        const primary = await timed('addon primary stream', videoId, () =>
          resolveAddonPrimaryStream(videoId, { ...hint, skipLossless: !tryAddons }),
        );
        this.checkCurrent(generation);
        const mediaUrl =
          shouldProxyAudioStreams() && !primary.proxied && !isAlreadyCloudProxyUrl(primary.url)
            ? await getProxiedStreamUrl(primary.url, 'addon')
            : primary.url;
        this.checkCurrent(generation);
        if ((primary.transport === 'hls' || primary.transport === 'dash') && canUseShaka()) {
          const player = await this.ensurePlayer();
          const mime = primary.transport === 'dash' ? 'application/dash+xml' : 'application/vnd.apple.mpegurl';
          await player.load(mediaUrl, startSec, mime);
        } else {
          if (this.player) await this.player.unload().catch(() => {});
          this.audio.src = mediaUrl;
          this.audio.load();
          if (startSec > 0) this.audio.currentTime = startSec;
        }
        if (autoplay) await this.audio.play().catch(() => {});
        const audioDur = Number.isFinite(this.audio.duration) && this.audio.duration > 0 ? this.audio.duration : 0;
        const loaded: LoadedTrack = {
          videoId,
          title: hint?.title ?? videoId,
          author: hint?.artist ?? primary.provider,
          durationSec: audioDur || (hint?.durationSec && hint.durationSec > 0 ? hint.durationSec : 0),
          thumbnails: [],
          client: 'ADDON',
          format: `${primary.provider} · ${primary.codec.toUpperCase()}${primary.bitrate ? ` ${primary.bitrate}kbps` : ''}`,
          loudnessDb: null,
        };
        this.addonTrack = loaded;
        this.loading = false;
        trackLog.i(`playing primary add-on stream (${loaded.format}) in ${(performance.now() - started).toFixed(0)}ms`, videoId);
        if (tryAddons && primary.needsLosslessUpgrade) {
          void this.upgradeAddon(loaded, generation, hint);
        }
        return loaded;
      }

      const player = canUseShaka() ? await this.ensurePlayer() : null;
      const canUseSigned = ytAuthSnapshot().signedIn;
      const startSigned = canUseSigned && isUsingCloudBridge();
      let signed = startSigned;
      let yt: Innertube;
      if (signed) {
        yt = await timed('signed-in InnerTube session', videoId, getSignedInnertube);
      } else {
        this.yt ??= await timed('InnerTube session', videoId, getInnertube);
        yt = this.yt;
      }
      void botguard.init().catch((error: unknown) => trackLog.w(`BotGuard init failed: ${String(error)}`, videoId));

      const skip = new Set<PlayerClientName>();
      let lastError: unknown = null;
      let triedOtherIdentity = false;

      const switchIdentity = async (): Promise<boolean> => {
        if (triedOtherIdentity) return false;
        if (!signed && canUseSigned) {
          triedOtherIdentity = true;
          signed = true;
          trackLog.i('retrying playback signed in', videoId);
          yt = await timed('signed-in InnerTube session', videoId, getSignedInnertube);
          skip.clear();
          return true;
        }
        if (signed) {
          triedOtherIdentity = true;
          signed = false;
          trackLog.i('retrying playback anonymously', videoId);
          this.yt ??= await timed('InnerTube session', videoId, getInnertube);
          yt = this.yt;
          skip.clear();
          return true;
        }
        return false;
      };

      for (let attempt = 0; attempt < CLIENT_ATTEMPTS; attempt++) {
        let resolved: ResolvedPlayer;
        try {
          resolved = await timed('player request', videoId, () => resolvePlayer(yt, videoId, skip, signed));
        } catch (error) {
          const retryableAnonymously = !(error instanceof UnplayableError) || error.ageGated;
          if (!retryableAnonymously || !(await switchIdentity())) throw error;
          attempt = -1;
          continue;
        }
        this.checkCurrent(generation);
        try {
          const track = player
            ? await this.startStream(player, resolved, startSec, autoplay, generation)
            : await this.startNativeStream(resolved, startSec, autoplay, generation);
          trackLog.i(
            `playing via ${track.client}${signed ? ' (signed in)' : ''}, ${track.format}, first audio after ${Math.round(performance.now() - started)}ms`,
            videoId,
          );
          const addons = useAddons.getState();
          if (tryAddons && (addons.jioSaavn || addons.sources.some(s => s.enabled))) void this.upgradeAddon(track, generation, hint);
          return track;
        } catch (error) {
          if (error instanceof SupersededError) throw error;
          lastError = error;
          skip.add(resolved.client);
          const desc = describe(error);
          // Don't poison a client for 10 minutes on transient timeout/network blips; only exclude on refusals/stream failures.
          if (!/no audio within/i.test(desc)) {
            excludeClient(videoId, resolved.client, `streaming failed: ${desc}`, resolved.signed);
          }
          if (attempt + 1 >= CLIENT_ATTEMPTS && (await switchIdentity())) {
            attempt = -1;
            continue;
          }
        }
      }
      throw lastError instanceof Error ? lastError : new Error('No YouTube client could stream this track');
    } catch (error) {
      if (!(error instanceof SupersededError)) {
        trackLog.e(`load failed: ${describe(error)}`, videoId);
      }
      throw error;
    } finally {
      if (generation === this.generation) this.loading = false;
    }
  }

  /**
   * Resolve in the background; normal playback starts immediately. The verified
   * files are tried best first, and a file whose stream won't load gives way to the
   * next; a search that came back empty only because servers erred is asked again
   * a few times while the song plays.
   */
  private async upgradeAddon(track: LoadedTrack, generation: number, hint?: { title: string; artist: string; album?: string | null }): Promise<void> {
    useAddons.setState({ checkingVideoId: track.videoId });
    try { await this.findAndUpgradeAddon(track, generation, hint); }
    finally { if (generation === this.generation) useAddons.setState({ checkingVideoId: null }); }
  }

  /**
   * Moves the playing track onto [url] at the position it's at, the way the
   * FLAC upgrade always has. True once its audio is flowing.
   */
  private async switchTo(track: LoadedTrack, generation: number, url: string, mime: string, client: 'ADDON' | 'JIOSAAVN', format: string, cors = true): Promise<boolean> {
    const at = this.audio.currentTime, playing = !this.audio.paused;
    const proxied = shouldProxyAudioStreams() && !isAlreadyCloudProxyUrl(url)
      ? await getProxiedStreamUrl(url, 'addon')
      : url;
    this.checkCurrent(generation);
    this.adapter?.dispose(); this.adapter = null; this.direct = null; this.current = null;
    const isManifest = /mpegurl|dash\+xml/i.test(mime) || /\.(?:m3u8|mpd)(?:$|\?)/i.test(proxied);
    if (isManifest && canUseShaka()) {
      const player = await this.ensurePlayer(); this.checkCurrent(generation);
      await player.unload(); this.checkCurrent(generation);
      // A file server without CORS still plays in an element that doesn't ask for CORS (nothing here routes audio through Web Audio).
      this.audio.crossOrigin = cors || proxied !== url ? 'anonymous' : null;
      for (const scheme of ['http', 'https']) shaka.net.NetworkingEngine.registerScheme(scheme, shaka.net.HttpFetchPlugin.parse, shaka.net.NetworkingEngine.PluginPriority.FALLBACK);
      await player.load(proxied, at, mime); this.checkCurrent(generation);
      if (playing) {
        await this.audio.play().catch((error: unknown) => {
          if (error instanceof DOMException && error.name === 'NotAllowedError') {
            trackLog.w('autoplay blocked during source upgrade; waiting for a tap', track.videoId);
          } else throw error;
        });
      }
      await this.firstAudio(generation); this.checkCurrent(generation);
    } else {
      await this.loadNativeSrc(proxied, at, playing, generation, cors || proxied !== url);
    }
    // JioSaavn's AAC is the same master YouTube measured, so its loudness still holds; a lossless
    // file plays untouched, as on the phone.
    this.addonTrack = { ...track, client, format, loudnessDb: client === 'JIOSAAVN' ? track.loudnessDb : null };
    this.onRecovered(this.addonTrack);
    return true;
  }

  /**
   * JioSaavn and the FLAC search go out together, as on Android. Whichever
   * answers first is acted on: JioSaavn's 320 kbps usually does and plays
   * while the FLAC is still being verified; a verified FLAC then takes over.
   * A FLAC whose stream won't load gives way to the next, then to JioSaavn,
   * and only then back to YouTube.
   */
  private async findAndUpgradeAddon(track: LoadedTrack, generation: number, hint?: { title: string; artist: string; album?: string | null }): Promise<void> {
    const recording = { title: hint?.title || track.title, artist: hint?.artist || track.author.replace(/ - Topic$/, ''), duration: track.durationSec };
    const addons = useAddons.getState();
    const anyFlac = addons.sources.some(s => s.enabled);
    const flac = anyFlac ? findLossless(recording).catch(() => null) : Promise.resolve(null);
    const saavnSearch: Promise<SaavnStream | null> = addons.jioSaavn
      ? findJioSaavn({ ...recording, album: hint?.album }, fetchJson).then(({ stream, note }) => {
          trackLog.i(note, track.videoId);
          if (!anyFlac) useAddons.setState({ status: note });
          return stream;
        }).catch(() => null)
      : Promise.resolve(null);
    let saavn: SaavnStream | null = null;
    const saavnFormat = 'JioSaavn · AAC 320 kbps';
    const remainingSec = () => {
      const dur = (Number.isFinite(this.audio.duration) && this.audio.duration > 0 ? this.audio.duration : 0) || track.durationSec;
      return dur > 0 ? dur - this.audio.currentTime : Infinity;
    };
    const flacFirst = await Promise.race([flac.then((r) => !!r?.ranked.length), saavnSearch.then(() => false)]);
    if (!flacFirst) {
      saavn = await saavnSearch;
      if (saavn && generation === this.generation && remainingSec() >= 20) {
        this.loading = true;
        try { await this.switchTo(track, generation, saavn.url, 'audio/mp4', 'JIOSAAVN', saavnFormat); }
        catch (error) {
          if (generation !== this.generation) return;
          trackLog.w(`JioSaavn's stream didn't load: ${describe(error)}`, track.videoId);
          saavn = null;
        } finally { if (generation === this.generation) this.loading = false; }
      }
    }
    let search = await flac;
    for (let retry = 0; anyFlac && retry < LOSSLESS_RETRIES && search && !search.ranked.length && search.transient; retry++) {
      await new Promise(resolve => setTimeout(resolve, LOSSLESS_RETRY_MS));
      if (generation !== this.generation || remainingSec() < 20 + LOSSLESS_RETRY_MS / 1000) return;
      search = await findLossless(recording).catch(() => null);
    }
    const enabled = (source: LosslessResult) => useAddons.getState().sources.some(s => s.id === source.sourceId && s.enabled);
    const candidates = search?.ranked.filter(enabled) ?? [];
    if (!candidates.length || generation !== this.generation) return;
    if (remainingSec() < 20) return;
    this.loading = true;
    const failures: string[] = [];
    try {
      for (const source of candidates) {
        try {
          const mime =
            source.transport === 'dash'
              ? 'application/dash+xml'
              : source.transport === 'hls'
                ? 'application/vnd.apple.mpegurl'
                : 'audio/flac';
          await this.switchTo(track, generation, source.url, mime, 'ADDON', `${source.provider} · FLAC ${source.bits}-bit ${(source.rate / 1000).toFixed(1)} kHz`, source.cors);
          return;
        } catch (error) {
          if (generation !== this.generation) return;
          failures.push(`${source.provider}: ${describe(error)}`);
          trackLog.w(`${source.provider}'s FLAC didn't load: ${describe(error)}`, track.videoId);
        }
      }
      reportLoadFailures(failures);
      // JioSaavn, when it was found, before YouTube.
      saavn ??= await saavnSearch;
      if (saavn) {
        try { await this.switchTo(track, generation, saavn.url, 'audio/mp4', 'JIOSAAVN', saavnFormat); return; }
        catch (error) { if (generation !== this.generation) return; trackLog.w(`JioSaavn's stream didn't load: ${describe(error)}`, track.videoId); }
      }
      const recovered = await this.load(track.videoId, { startSec: this.audio.currentTime, autoplay: !this.audio.paused, tryAddons: false }).catch(() => null);
      if (recovered) this.onRecovered(recovered);
    } finally { if (generation === this.generation) this.loading = false; }
  }

  private checkCurrent(generation: number) {
    if (generation !== this.generation) throw new SupersededError('Replaced by a newer load');
  }

  private async seekWhenMetadataReady(startSec: number, generation: number): Promise<void> {
    const audio = this.audio;
    if (audio.readyState < HTMLMediaElement.HAVE_METADATA) {
      await new Promise<void>((resolve, reject) => {
        const cleanup = () => {
          clearTimeout(timer);
          audio.removeEventListener('loadedmetadata', onReady);
          audio.removeEventListener('error', onErr);
        };
        const onReady = () => {
          cleanup();
          if (generation !== this.generation) reject(new SupersededError('Replaced by a newer load'));
          else resolve();
        };
        const onErr = () => {
          cleanup();
          reject(new Error(`native audio error (code ${audio.error?.code ?? 'unknown'})`));
        };
        const timer = setTimeout(() => {
          cleanup();
          reject(new Error(`no metadata within ${FIRST_AUDIO_TIMEOUT_MS / 1000}s`));
        }, FIRST_AUDIO_TIMEOUT_MS);
        audio.addEventListener('loadedmetadata', onReady);
        audio.addEventListener('error', onErr);
      });
    }
    this.checkCurrent(generation);
    try {
      audio.currentTime = startSec;
    } catch {
      /* Safari may ignore seek if unseekable; playback continues from 0 */
    }
  }

  private async loadNativeSrc(
    url: string,
    startSec: number,
    autoplay: boolean,
    generation: number,
    cors = true,
  ): Promise<void> {
    if (this.player) {
      await this.player.unload().catch(() => {});
      await this.player.detach().catch(() => {});
    }
    this.checkCurrent(generation);
    this.audio.crossOrigin = cors ? 'anonymous' : null;
    this.audio.src = url;
    this.audio.load();
    if (startSec > 0) {
      await this.seekWhenMetadataReady(startSec, generation);
    }
    if (autoplay) {
      await this.audio.play().catch((error: unknown) => {
        if (error instanceof DOMException && error.name === 'NotAllowedError') {
          trackLog.w('autoplay was blocked by the browser; waiting for a tap');
        } else throw error;
      });
    }
    await this.firstAudio(generation);
    this.checkCurrent(generation);
  }

  /**
   * Native HTMLAudioElement playback for Safari (macOS & iOS) and browsers without MSE.
   * Picks the best direct MP4/AAC audio stream, wraps it in the Cloud Range Stream Proxy,
   * and plays directly through OS media decoding (CoreMedia/AVFoundation), avoiding Safari's
   * background-tab MSE throttling.
   */
  private async startNativeStream(
    resolved: ResolvedPlayer,
    startSec: number,
    autoplay: boolean,
    generation: number,
  ): Promise<LoadedTrack> {
    const { videoId, client, info, signed, yt } = resolved;
    this.adapter?.dispose();
    this.adapter = null;
    this.current = { videoId, client, signed };
    this.direct = null;

    const formats = (info.streaming_data?.adaptive_formats ?? []).filter(
      (f) => f.has_audio && !f.has_video && (f.url || f.signature_cipher || f.cipher),
    );
    if (!formats.length) {
      throw new Error('No direct audio format available for native playback');
    }

    // Prefer MP4/AAC (mp4a) on Safari/iOS, highest bitrate first
    const mp4 = formats
      .filter((f) => /mp4|mp4a/i.test(f.mime_type ?? ''))
      .sort((a, b) => (b.bitrate ?? 0) - (a.bitrate ?? 0));
    const chosen = mp4[0] ?? formats.sort((a, b) => (b.bitrate ?? 0) - (a.bitrate ?? 0))[0]!;

    const rawUrl = await chosen.decipher(yt.session.player);
    if (!rawUrl) throw new Error('Could not decipher direct audio URL');
    const urlObj = new URL(rawUrl);
    if (usesWebPo(client)) {
      const pot = await botguard.mint(videoId);
      if (pot) urlObj.searchParams.set('pot', pot);
    }
    this.checkCurrent(generation);

    const streamUrl = shouldProxyAudioStreams()
      ? await getProxiedStreamUrl(urlObj.toString(), 'yt_stream')
      : urlObj.toString();
    this.checkCurrent(generation);

    this.direct = resolved;
    await this.loadNativeSrc(streamUrl, startSec, autoplay, generation, true);

    const basic = info.basic_info;
    const kbps = Math.round((chosen.bitrate ?? 0) / 1000);
    return {
      videoId,
      title: basic.title ?? '',
      author: basic.author ?? '',
      durationSec: basic.duration ?? Math.round(this.audio.duration || 0),
      thumbnails: [...(basic.thumbnail ?? [])]
        .map((t) => ({ url: t.url, width: t.width, height: t.height }))
        .sort((a, b) => b.width - a.width),
      client,
      format: `${chosen.itag} aac ${kbps}kbps native`,
      loudnessDb: info.player_config?.audio_config?.loudness_db ?? null,
    };
  }

  private async startStream(
    player: shaka.Player,
    resolved: ResolvedPlayer,
    startSec: number,
    autoplay: boolean,
    generation: number,
  ): Promise<LoadedTrack> {
    const { videoId, client, info, signed } = resolved;
    await player.unload();
    this.adapter?.dispose();
    this.adapter = null;
    this.current = { videoId, client, signed };
    this.direct = null;

    const direct = hasDirectAudio(info);
    const manifest = direct ? await this.directManifest(resolved) : await this.sabrManifest(player, resolved);
    this.checkCurrent(generation);
    const mode = direct ? 'direct' : 'SABR';

    this.audio.crossOrigin = 'anonymous';
    await timed(`${client} ${mode} load`, videoId, () =>
      player.load(`data:application/dash+xml;base64,${btoa(manifest)}`, startSec, 'application/dash+xml'),
    );
    this.checkCurrent(generation);
    const format = `${this.selectAudio(player)} ${mode}`;
    if (direct) this.direct = resolved;

    if (autoplay) {
      await this.audio.play().catch((error: unknown) => {
        // Autoplay without a gesture is refused; the track is loaded and the
        // play button will start it.
        if (error instanceof DOMException && error.name === 'NotAllowedError') {
          trackLog.w('autoplay was blocked by the browser; waiting for a tap', videoId);
        } else throw error;
      });
    }
    await this.firstAudio(generation);

    const basic = info.basic_info;
    return {
      videoId,
      title: basic.title ?? '',
      author: basic.author ?? '',
      durationSec: basic.duration ?? Math.round(player.seekRange().end),
      thumbnails: [...(basic.thumbnail ?? [])]
        .map((t) => ({ url: t.url, width: t.width, height: t.height }))
        .sort((a, b) => b.width - a.width),
      client,
      format,
      loudnessDb: info.player_config?.audio_config?.loudness_db ?? null,
    };
  }

  /**
   * A plain DASH manifest over the response's own audio URLs, which Shaka
   * fetches by byte range. This is how Android plays YouTube: InnerTubeX runs
   * with SABR off and plays the direct URLs a client like VISIONOS returns.
   * YouTube.js deciphers each URL (signature and n parameter) with the player
   * script while rendering the manifest.
   */
  private async directManifest({ videoId, client, info }: ResolvedPlayer): Promise<string> {
    // The SABR adapter's dispose() unregisters Shaka's http(s) schemes
    // outright; put Shaka's own fetch plugin back before a plain load.
    for (const scheme of ['http', 'https']) {
      shaka.net.NetworkingEngine.registerScheme(
        scheme,
        shaka.net.HttpFetchPlugin.parse,
        shaka.net.NetworkingEngine.PluginPriority.FALLBACK,
      );
    }
    // BotGuard clients attach the streaming token to every media URL, as
    // InnerTubeX does on Android (`pot`, bound to the videoId).
    const pot = usesWebPo(client) ? await botguard.mint(videoId) : undefined;
    return info.toDash({
      format_filter: (format) => format.has_video || !format.has_audio,
      url_transformer: (url) => {
        if (pot) url.searchParams.set('pot', pot);
        return url;
      },
      manifest_options: { include_thumbnails: false },
    });
  }

  /**
   * The playing track's picture, if it's a music video: its video-only
   * renditions from the same response, as a DASH manifest for a second,
   * muted player. Null for a song (YouTube's square art track), for a track
   * that streams over SABR, and while nothing is loaded.
   */
  async videoStream(): Promise<VideoStream | null> {
    const resolved = this.direct;
    if (!resolved) return null;
    const { videoId, client, info } = resolved;
    const pictures = (info.streaming_data?.adaptive_formats ?? []).filter(
      (f) => f.has_video && !f.has_audio && f.width && f.height && (f.url || f.signature_cipher || f.cipher),
    );
    const largest = pictures.sort((a, b) => b.width! * b.height! - a.width! * a.height!)[0];
    if (!largest || largest.width! / largest.height! < MIN_VIDEO_ASPECT) return null;
    const pot = usesWebPo(client) ? await botguard.mint(videoId) : undefined;
    const manifest = await info.toDash({
      // YouTube.js drops the formats this returns true for.
      format_filter: (format) => !format.has_video || format.has_audio,
      url_transformer: (url) => {
        if (pot) url.searchParams.set('pot', pot);
        return url;
      },
      manifest_options: { include_thumbnails: false },
    });
    return { videoId, manifest, aspect: largest.width! / largest.height! };
  }

  /** The SABR session: googlevideo's adapter in front of Shaka (Kira, googlevideo's example). */
  private async sabrManifest(player: shaka.Player, { videoId, client, info, yt }: ResolvedPlayer): Promise<string> {
    const streaming = info.streaming_data!;
    const sessionClient = yt.session.context.client;
    // Kira and googlevideo's example describe the session's own client here.
    const adapter = new SabrStreamingAdapter({
      playerAdapter: new ShakaPlayerAdapter(),
      clientInfo: {
        osName: sessionClient.osName,
        osVersion: sessionClient.osVersion,
        clientName: parseInt(Constants.CLIENT_NAME_IDS[sessionClient.clientName as keyof typeof Constants.CLIENT_NAME_IDS]),
        clientVersion: sessionClient.clientVersion,
      },
    });

    // The GVS token is bound to the videoId. A cold-start token answers at
    // once and the real one is minted in the background, so a VOD never
    // waits on BotGuard (Kira).
    const coldStart = await botguard.coldStartToken(videoId);
    let webPoToken: string | undefined;
    let minting = false;
    adapter.onMintPoToken(async () => {
      if (!webPoToken && !minting) {
        minting = true;
        void botguard.mint(videoId).then((token) => {
          webPoToken = token;
          minting = false;
        });
      }
      return webPoToken ?? coldStart;
    });

    adapter.onReloadPlayerResponse(async (reloadContext) => {
      trackLog.d(`SABR asked for a fresh player response (${client})`, videoId);
      const response = await playerRequest(yt, videoId, client, reloadContext);
      const reloaded = new YT.VideoInfo([response], yt.actions, Utils.generateRandomString(16));
      adapter.setStreamingURL(await yt.session.player!.decipher(reloaded.streaming_data?.server_abr_streaming_url));
      adapter.setUstreamerConfig(
        (reloaded.player_config ?? info.player_config)?.media_common_config.media_ustreamer_request_config
          ?.video_playback_ustreamer_config,
      );
    });

    adapter.attach(player);
    this.adapter = adapter;

    adapter.setStreamingURL(await yt.session.player!.decipher(streaming.server_abr_streaming_url));
    adapter.setUstreamerConfig(info.player_config?.media_common_config.media_ustreamer_request_config?.video_playback_ustreamer_config);
    adapter.setServerAbrFormats(streaming.adaptive_formats.map(buildSabrFormat));

    return info.toDash({
      manifest_options: { is_sabr: true, captions_format: 'vtt', include_thumbnails: false },
    });
  }

  /** Picks Opus 251 (else AAC 140): the preferred codec's highest bitrate, avoiding DRC renditions. */
  private selectAudio(player: shaka.Player): string {
    const tracks = player.getVariantTracks().filter((t) => !/drc/i.test(t.originalAudioId ?? ''));
    for (const codec of this.preferredCodecs) {
      const best = tracks
        .filter((t) => t.audioCodec?.startsWith(codec))
        .sort((a, b) => (b.audioBandwidth ?? b.bandwidth) - (a.audioBandwidth ?? a.bandwidth))[0];
      if (best) {
        if (!best.active) player.selectVariantTrack(best, true);
        const itag = (best.originalAudioId ?? '').split('-')[0];
        return `${itag} ${codec} ${Math.round((best.audioBandwidth ?? best.bandwidth) / 1000)}kbps`;
      }
    }
    const active = player.getVariantTracks().find((t) => t.active);
    return active ? `${active.originalAudioId} ${active.audioCodec}` : 'unknown';
  }

  /** Resolves once the element has data to play, or rejects on error or timeout. */
  private firstAudio(generation: number): Promise<void> {
    const audio = this.audio;
    if (audio.readyState >= HTMLMediaElement.HAVE_FUTURE_DATA) return Promise.resolve();
    return new Promise((resolve, reject) => {
      const cleanup = () => {
        clearTimeout(timer);
        audio.removeEventListener('canplay', done);
        audio.removeEventListener('error', onErr);
      };
      const done = () => {
        cleanup();
        if (generation !== this.generation) reject(new SupersededError('Replaced by a newer load'));
        else resolve();
      };
      const onErr = () => {
        cleanup();
        if (generation !== this.generation) reject(new SupersededError('Replaced by a newer load'));
        else reject(new Error(`audio stream error (code ${audio.error?.code ?? 'unknown'})`));
      };
      const timer = setTimeout(() => {
        cleanup();
        reject(new Error(`no audio within ${FIRST_AUDIO_TIMEOUT_MS / 1000}s`));
      }, FIRST_AUDIO_TIMEOUT_MS);
      audio.addEventListener('canplay', done);
      audio.addEventListener('error', onErr);
    });
  }

  /** Mid-track recovery for native HTMLAudioElement playback (Safari / iOS). */
  private onNativeAudioError() {
    // When Shaka is attached, onShakaError handles recovery instead.
    if (this.player?.getMediaElement() === this.audio) return;
    if (this.loading) return;
    const code = this.audio.error?.code;
    if (!code) return;

    if (this.addonTrack) {
      const track = this.addonTrack;
      this.addonTrack = null;
      trackLog.w(`native add-on audio error (code ${code}), falling back to YouTube`, track.videoId);
      void this.load(track.videoId, { startSec: this.audio.currentTime, autoplay: !this.audio.paused, tryAddons: false })
        .then((t) => this.onRecovered(t))
        .catch(() => this.onFatal(track.videoId, 'Audio source failed', false));
      return;
    }

    const current = this.current;
    if (!current) return;
    this.current = null;
    trackLog.w(`native audio error (code ${code}), recovering stream`, current.videoId);
    const resumeAt = this.audio.currentTime;
    const wasPlaying = !this.audio.paused;
    this.load(current.videoId, { startSec: resumeAt, autoplay: wasPlaying, tryAddons: false })
      .then((track) => this.onRecovered(track))
      .catch((failure: unknown) => {
        if (failure instanceof SupersededError) return;
        void this.stop();
        this.onFatal(current.videoId, describe(failure), failure instanceof UnplayableError);
      });
  }

  /**
   * After the track started: if googlevideo refused this client (HTTP 401/403,
   * or stream protection saying a token is required), exclude it and pick the
   * track up on the next client where it stopped. Anything else is the
   * server's pacing or a transient failure, which the failure callback retries.
   */
  private onShakaError(error: shaka.util.Error) {
    if (this.addonTrack && !this.loading && error.severity === shaka.util.Error.Severity.CRITICAL) {
      const track = this.addonTrack; this.addonTrack = null;
      void this.load(track.videoId, { startSec: this.audio.currentTime, autoplay: !this.audio.paused, tryAddons: false })
        .then(t => this.onRecovered(t)).catch(() => this.onFatal(track.videoId, 'Audio source failed', false));
      return;
    }
    const current = this.current;
    const refusal = isRefusal(error);
    const line = `Shaka error ${error.code} (severity ${error.severity}): ${describe(error)}`;
    if (error.severity !== shaka.util.Error.Severity.CRITICAL) {
      trackLog.d(line, current?.videoId ?? null);
      return;
    }
    trackLog.w(line, current?.videoId ?? null);
    if (this.loading || !current) return;
    // Recover once per track and client; later errors from the same stream are echoes.
    this.current = null;
    if (refusal) {
      excludeClient(current.videoId, current.client, `stream error ${error.code}`, current.signed);
    }
    const resumeAt = this.audio.currentTime;
    const wasPlaying = !this.audio.paused;
    this.load(current.videoId, { startSec: resumeAt, autoplay: wasPlaying, tryAddons: false })
      .then((track) => this.onRecovered(track))
      .catch((failure: unknown) => {
        if (failure instanceof SupersededError) return;
        void this.stop();
        this.onFatal(current.videoId, describe(failure), failure instanceof UnplayableError);
      });
  }

  async stop(): Promise<void> {
    this.generation++;
    this.addonTrack = null;
    this.current = null;
    this.direct = null;
    if (this.player) {
      await this.player.unload().catch(() => {});
    }
    if (this.audio.src) {
      this.audio.pause();
      this.audio.removeAttribute('src');
      this.audio.load();
    }
    this.adapter?.dispose();
    this.adapter = null;
  }
}

/** Whether the response carries audio URLs to fetch directly (VISIONOS does; the web clients only offer SABR). */
function hasDirectAudio(info: YT.VideoInfo): boolean {
  return !!info.streaming_data?.adaptive_formats.some((f) => f.has_audio && !f.has_video && (f.url || f.signature_cipher || f.cipher));
}

/** googlevideo saying no to this client, as opposed to pacing or a network blip. */
function isRefusal(error: shaka.util.Error): boolean {
  const status = error.data?.[1];
  if (error.code === shaka.util.Error.Code.BAD_HTTP_STATUS && (status === 401 || status === 403)) return true;
  // The adapter's "Server streaming error": stream protection status 3, a token is required.
  return error.code === shaka.util.Error.Code.HTTP_ERROR && error.data?.[0] === 'Server streaming error';
}

function describe(error: unknown): string {
  if (error instanceof shaka.util.Error) {
    const detail = error.data?.[1];
    const status = typeof detail === 'number' ? ` HTTP ${detail}` : detail instanceof Error ? ` (${detail.message})` : '';
    const uri = typeof error.data?.[0] === 'string' ? ` ${error.data[0].slice(0, 80)}` : '';
    return `Shaka ${error.code}${status}${uri}`;
  }
  return error instanceof Error ? error.message : String(error);
}

