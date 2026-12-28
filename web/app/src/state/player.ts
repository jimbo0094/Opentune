import type { DetectedExtension } from '@opentune/shared/bridge';
import { create } from 'zustand';
import { canPlayRawFlacInBrowser, isIOSBrowser, prefetchAddonStream, prematchAddonTrack } from '@/addons/client';
import type { Track } from '@/data/music/types';
import { extensionQueryKey } from '@/extension/useExtension';
import { artworkAtPixels } from '@/lib/artwork';
import { queryClient } from '@/lib/queryClient';
import { extendStation } from '@/playback/queue/builder';
import {
  applyJump,
  asEntry,
  BACK_RESTARTS_AFTER_SEC,
  buildContextQueue,
  buildOneOffQueue,
  playedUserQueueIndices,
  sectionedOrder,
  shuffledStartingOrder,
  shuffledUpcomingOrder,
  upcomingUserQueueIndices,
  userQueueInsertionIndex,
  type QueueEntry,
  type QueueSource,
} from '@/playback/queue/timeline';
import { trackLog } from '@/playback/trackLog';
import type { LoadedTrack, YouTubeEngine } from '@/playback/youtube/engine';
import { ARTIST_GAP, seeds, shuffle as engineShuffle, steer, upNext } from '@/reco/queueEngine';
import { ListeningSession } from '@/reco/session';
import { profileNow, tasteNow } from '@/reco/signals';
import { songOfEntry, songOfTrack } from '@/reco/song';

export interface NowPlaying {
  videoId: string;
  title: string;
  artist: string;
  /** Largest available; size it for display with sizedArtwork(). */
  artworkUrl: string | null;
  durationSec: number;
  /** "251 opus 140kbps via VISIONOS", once known; for the debug panel. */
  streamInfo: string | null;
}

export type PlayerStatus = 'idle' | 'loading' | 'playing' | 'paused' | 'buffering' | 'error';
export type RepeatMode = 'off' | 'all' | 'one';
export type RecommenderEngine = string;

/** Crossfade lengths offered, in seconds; 0 is off. */
export const CROSSFADE_CHOICES = [0, 3, 6, 9, 12] as const;

/** Automix blend lengths offered, in seconds; 0 is Auto. */
export const AUTOMIX_LENGTHS = [0, 4, 6, 8, 12] as const;
/** How far Automix may bend tempo on mobile/TV. */
export type TempoMatchMode = 'off' | 'gentle' | 'full';
/** Fade on pause/play/skip lengths offered on Web, in ms. */
export const TRANSPORT_FADE_CHOICES_MS = [300, 600, 1000, 1500, 2000, 3000] as const;

interface Settings {
  shuffle: boolean;
  repeat: RepeatMode;
  /** Keep playing similar music when the queue runs out. */
  autoplay: boolean;
  /** Which recommendation algorithm feeds AutoPlay (Spotify song radio vs YouTube Music). */
  recommender: RecommenderEngine;
  volume: number;
  muted: boolean;
  crossfadeSec: number;
  /** Global Automix toggle (synced across devices). */
  automix: boolean;
  /** Local-only override keeping Automix off on this web browser even when global automix is on. */
  automixDisabledLocally: boolean;
  /** Automix blend length in seconds (0 = Auto). */
  automixSeconds: number;
  /** Tempo matching mode (synced across devices for mobile/TV). */
  tempoMatch: TempoMatchMode;
  /** Blend in full even when unsure (synced across devices). */
  automixAlwaysMix: boolean;
  /** Keep sequential album tracks gapless (synced across devices). */
  gaplessAlbums: boolean;
  /** Ease audio out/in on pause/play/skip (synced across devices). */
  transportFade: boolean;
  /** Transport fade duration in ms. */
  transportFadeMs: number;
  /** Turn down songs YouTube measured as louder than its reference level (Android: Loudness normalization). */
  normalize: boolean;
}

interface PlayerState extends Settings {
  /** The whole timeline: what played, what plays, what's next (playback/queue/timeline.ts). */
  queue: QueueEntry[];
  /** The playing entry in [queue]; -1 when nothing is loaded. */
  index: number;
  nowPlaying: NowPlaying | null;
  status: PlayerStatus;
  error: string | null;
  /** Bumped whenever the audio element in front changes (crossfade swaps them). */
  deck: number;
  /** Name of the add-on that actually supplied the current AutoPlay tracks (e.g. Spotify, YouTube Music, SoundCloud). */
  autoplaySourceName: string | null;

  /** Plays [tracks] as the context (an album, a playlist), from [startIndex]. */
  playTracks: (tracks: Track[], startIndex: number, source: QueueSource) => void;
  /** Plays one song on its own (search, home); AutoPlay carries on after it. */
  playTrack: (track: Track, source: QueueSource) => void;
  /** Plays a bare video id (the Debug page). */
  playVideo: (videoId: string, hint?: Partial<Omit<NowPlaying, 'videoId'>>) => Promise<void>;
  playNext: (tracks: Track[], source?: QueueSource | null) => void;
  addToQueue: (tracks: Track[], source?: QueueSource | null) => void;
  /** Tapping a row in Up Next (QueueTimeline.computeJumpOrder). */
  jumpTo: (index: number) => void;
  removeAt: (index: number) => void;
  /** Moves an upcoming row; both indices are into [queue] and after the playing one. */
  move: (from: number, to: number) => void;
  /** "Clear": the upcoming hand-queued tracks. The album or playlist and AutoPlay stay. */
  clearUpNext: () => void;
  next: () => void;
  previous: () => void;
  togglePlay: () => void;
  seek: (seconds: number) => void;
  toggleShuffle: () => void;
  cycleRepeat: () => void;
  setAutoplay: (on: boolean) => void;
  setRecommender: (engine: RecommenderEngine) => void;
  setVolume: (volume: number) => void;
  toggleMute: () => void;
  setCrossfade: (seconds: number) => void;
  setAutomix: (on: boolean) => void;
  setAutomixDisabledLocally: (disabled: boolean) => void;
  setAutomixSeconds: (seconds: number) => void;
  setTempoMatch: (mode: TempoMatchMode) => void;
  setAutomixAlwaysMix: (on: boolean) => void;
  setGaplessAlbums: (on: boolean) => void;
  setTransportFade: (on: boolean) => void;
  setTransportFadeMs: (ms: number) => void;
  setNormalize: (on: boolean) => void;
}

// ---- Settings, kept across visits ---------------------------------------------------

const SETTINGS_KEY = 'opentune:player';
const DEFAULT_SETTINGS: Settings = {
  shuffle: false,
  repeat: 'off',
  autoplay: true,
  recommender: 'youtube',
  volume: 1,
  muted: false,
  crossfadeSec: 0,
  automix: false,
  automixDisabledLocally: false,
  automixSeconds: 0,
  tempoMatch: 'full',
  automixAlwaysMix: false,
  gaplessAlbums: true,
  transportFade: false,
  transportFadeMs: 1000,
  normalize: true,
};

function loadSettings(): Settings {
  try {
    return { ...DEFAULT_SETTINGS, ...(JSON.parse(localStorage.getItem(SETTINGS_KEY) ?? '{}') as Partial<Settings>) };
  } catch {
    return DEFAULT_SETTINGS;
  }
}

function saveSettings(state: Settings) {
  const {
    shuffle,
    repeat,
    autoplay,
    recommender,
    volume,
    muted,
    crossfadeSec,
    automix,
    automixDisabledLocally,
    automixSeconds,
    tempoMatch,
    automixAlwaysMix,
    gaplessAlbums,
    transportFade,
    transportFadeMs,
    normalize,
  } = state;
  localStorage.setItem(
    SETTINGS_KEY,
    JSON.stringify({
      shuffle,
      repeat,
      autoplay,
      recommender,
      volume,
      muted,
      crossfadeSec,
      automix,
      automixDisabledLocally,
      automixSeconds,
      tempoMatch,
      automixAlwaysMix,
      gaplessAlbums,
      transportFade,
      transportFadeMs,
      normalize,
    }),
  );
}

// ---- Decks: two engines, so a crossfade can play the next track under this one ------------

interface Deck {
  engine: YouTubeEngine;
  audio: HTMLAudioElement;
  /** The crossfade's share of the volume, 0–1. */
  gain: number;
  /** YouTube's loudness measurement for the track this deck plays, in dB over its reference; null when unknown. */
  loudnessDb: number | null;
}

let decks: Deck[] | null = null;
let decksPromise: Promise<Deck[]> | null = null;
let active = 0;

/** The audio element in front, if playback has started at least once. */
export function getAudio(): HTMLAudioElement | null {
  return decks?.[active]?.audio ?? null;
}

function getDecks(): Promise<Deck[]> {
  decksPromise ??= (async () => {
    // Shaka, YouTube.js and googlevideo are the heavy part of the app; they
    // load on the first play, not with the page (prompt §3).
    const { YouTubeEngine } = await import('@/playback/youtube/engine');
    decks = [0, 1].map((n) => {
      const audio = new Audio();
      audio.preload = 'auto';
      // Media from another origin is silent inside an AudioContext unless it
      // is fetched with CORS (prompt §6, the Web Audio caveat).
      audio.crossOrigin = 'anonymous';
      audio.hidden = true;
      audio.setAttribute('aria-hidden', 'true');
      if (typeof document !== 'undefined' && document.body) {
        document.body.appendChild(audio);
      }
      const engine = new YouTubeEngine(audio);
      const deck: Deck = { engine, audio, gain: 1, loudnessDb: null };
      engine.onFatal = (videoId, message) => {
        if (decks?.[active] !== deck) return;
        trackLog.e(`stopped: ${message}`, videoId);
        usePlayer.setState({ status: 'error', error: message });
      };
      engine.onRecovered = (track) => {
        if (decks?.[active] !== deck) return;
        // Keep YouTube Music's title and artist: without the queue's track the
        // video's own ("Doja Cat - Woman" by "dojacatVEVO") would replace them.
        const { queue, index } = usePlayer.getState();
        const entry = queue[index];
        setLoudness(deck, track);
        applyTrack(track, entry?.track.videoId === track.videoId ? entry.track : undefined);
      };
      bindElement(deck, n);
      return deck;
    });
    applyVolumes();
    // For browser-driven tests: the elements aren't in the DOM.
    if (import.meta.env.DEV) Object.defineProperty(window, '__bcAudio', { get: getAudio, configurable: true });
    return decks;
  })();
  return decksPromise;
}

/**
 * The volume factor that brings a song YouTube measured at [loudnessDb] down to its reference
 * level, as the phone's Loudness normalization does at its Normal level. An audio element can't
 * go over full volume, so a quiet song is left as it is rather than lifted.
 */
export function normalizationGain(loudnessDb: number | null, on: boolean): number {
  if (!on || loudnessDb == null || !Number.isFinite(loudnessDb) || loudnessDb <= 0) return 1;
  return 10 ** (-loudnessDb / 20);
}

function applyVolumes() {
  const { volume, muted, normalize } = usePlayer.getState();
  for (const deck of decks ?? []) {
    const level = volume * deck.gain * normalizationGain(deck.loudnessDb, normalize);
    deck.audio.volume = muted ? 0 : Math.min(1, Math.max(0, level));
  }
}

/** Notes the measured loudness of what [deck] now plays (none for add-on and JioSaavn files) and applies it. */
function setLoudness(deck: Deck, track: LoadedTrack) {
  deck.loudnessDb = track.loudnessDb;
  applyVolumes();
}

import { isCloudBridgeReady } from '@/cloud/cloudBridge';

function extensionReady(): boolean {
  const detected = queryClient.getQueryData<DetectedExtension | null>(extensionQueryKey);
  return !!detected?.info.capabilities.includes('yt') || isCloudBridgeReady();
}

const artistNames = (track: Track) => track.artists.map((a) => a.name).join(', ');

function hintOf(track: Track): NowPlaying {
  return {
    videoId: track.videoId,
    title: track.title,
    artist: artistNames(track),
    artworkUrl: track.thumbnail,
    durationSec: track.durationSec ?? 0,
    streamInfo: null,
  };
}

// ---- Listen Together's two doors (together/room.ts) --------------------------------
//
// Every user action reports an intent through [partyHooks]; that is how a
// room this device hosts hears about it. A guest's controls and picks are
// offered to the room first. What the room does to this player goes through
// [partyPlayer] instead, which reports nothing, so a correction can never
// come back around as a control.

export type PartyControl = { kind: 'toggle' } | { kind: 'next' } | { kind: 'previous' } | { kind: 'seek'; ms: number };
/** What Connect can take over: the party's controls, and shuffle and repeat. */
export type ConnectControl = PartyControl | { kind: 'shuffle' } | { kind: 'repeat' };

export interface PartyHooks {
  /** The user did something to playback, or the queue moved on by itself. */
  onIntent(): void;
  /** A guest's play/pause, skip or seek: true when the room took it, so nothing happens here. */
  intercept(control: PartyControl): boolean;
  /** A guest picking songs: true when they went to the room instead of this queue. */
  suggest(tracks: Track[], now: boolean): boolean;
  /** Following someone else's room: their queue is played, so AutoPlay stays out of it. */
  inParty(): boolean;
}

let partyHooks: PartyHooks | null = null;
export function setPartyHooks(hooks: PartyHooks | null): void {
  partyHooks = hooks;
}
/** Following someone else's room: what plays is their queue, not this listener's choices. */
export const inParty = (): boolean => partyHooks?.inParty() ?? false;
const intent = () => {
  partyHooks?.onIntent();
  connectHooks?.onIntent?.();
};

// ---- Connect's door (connect/connect.ts) --------------------------------------------
//
// While another of the person's devices is the one playing, this player's
// play/pause, skips and seeks act on that device instead.

export interface ConnectHooks {
  /** True when another device took the control, so nothing happens here. */
  intercept(control: ConnectControl): boolean;
  /** True when another device took a playlist/album play request. */
  playTracks?(tracks: Track[], startIndex: number): boolean;
  /** True when another device took a single track play request. */
  playTrack?(track: Track): boolean;
  /** True when another device took a queue addition. */
  addToQueue?(tracks: Track[], next: boolean): boolean;
  /** True when another device took a volume change. */
  setVolume?(volume: number): boolean;
  /** True when another device took a mute toggle. */
  toggleMute?(): boolean;
  /** The user did something to playback here. */
  onIntent?(): void;
}
let connectHooks: ConnectHooks | null = null;
export function setConnectHooks(hooks: ConnectHooks | null): void {
  connectHooks = hooks;
}

// ---- Store ------------------------------------------------------------------------

/** Each load gets a number; an answer for an older one is dropped. */
let loadToken = 0;
/** Canonical positions of the queue before shuffle, for turning it off again. */
let canonical: Map<string, number> | null = null;

// ---- The queue, kept across reloads --------------------------------------------------

const SESSION_KEY = 'opentune:session';
/** Where the restored track was left, until it is played again. */
let resumeSec = 0;
/** The restored track's place, for the seek line before anything has loaded; while one loads, where it starts. */
export const resumePosition = () => resumeSec;
/**
 * The track being loaded, until its stream is in the audio element: where it
 * starts (seconds) and whether it plays then. Meanwhile the element still has
 * the last track's time in it, which isn't this one's.
 */
let loading: { startSec: number; plays: boolean } | null = null;
export const loadingTrack = () => loading;

interface SavedSession {
  queue: QueueEntry[];
  index: number;
  positionSec: number;
  updatedAt?: number;
}

let localSessionSavedAt = 0;

/**
 * The queue and the place in the playing track as the last visit left them,
 * loaded paused: Play picks up where the listener stopped instead of a blank player.
 */
function restoredSession(): Pick<PlayerState, 'queue' | 'index' | 'nowPlaying' | 'status'> {
  const empty = { queue: [], index: -1, nowPlaying: null, status: 'idle' as const };
  try {
    const saved = JSON.parse(localStorage.getItem(SESSION_KEY) ?? 'null') as SavedSession | null;
    if (!saved || !Array.isArray(saved.queue)) return empty;
    const queue = saved.queue.filter((e) => typeof e?.track?.videoId === 'string' && typeof e.entryId === 'string');
    const entry = queue[saved.index];
    if (!entry) return empty;
    resumeSec = Number.isFinite(saved.positionSec) ? Math.max(0, saved.positionSec) : 0;
    localSessionSavedAt = typeof saved.updatedAt === 'number' && Number.isFinite(saved.updatedAt) ? saved.updatedAt : 0;
    return { queue, index: saved.index, nowPlaying: hintOf(entry.track), status: 'paused' };
  } catch {
    return empty;
  }
}

/** At most this many entries are kept: what played a long while ago isn't worth the storage. */
const SAVED_QUEUE_LIMIT = 300;

function saveSession(updatedAt = Date.now()) {
  const { queue, index } = usePlayer.getState();
  // Someone else's room isn't this listener's queue.
  if (partyHooks?.inParty()) return;
  try {
    if (index < 0 || !queue.length) return localStorage.removeItem(SESSION_KEY);
    const from = Math.max(0, Math.min(index - 50, queue.length - SAVED_QUEUE_LIMIT));
    const audio = getAudio();
    const positionSec = audio && usePlayer.getState().nowPlaying ? audio.currentTime : resumeSec;
    localSessionSavedAt = updatedAt;
    const saved: SavedSession = { queue: queue.slice(from, from + SAVED_QUEUE_LIMIT), index: index - from, positionSec, updatedAt };
    localStorage.setItem(SESSION_KEY, JSON.stringify(saved));
  } catch {
    /* Full or blocked storage: the queue just isn't kept. */
  }
}

export interface CloudPlaybackResumeSnapshot {
  tracks: Track[];
  index: number;
  positionSec: number;
  updatedAt: number;
}

/** Returns a compact snapshot of the currently loaded track + nearby queue for cross-device resume. */
export function getLocalPlaybackResumeSnapshot(): CloudPlaybackResumeSnapshot | null {
  const { queue, index, nowPlaying } = usePlayer.getState();
  if (partyHooks?.inParty() || index < 0 || !nowPlaying || !queue[index]) return null;
  const from = Math.max(0, index - 5);
  const slice = queue.slice(from, from + 35);
  const audio = getAudio();
  const positionSec = audio && Number.isFinite(audio.currentTime) ? Math.max(0, Math.round(audio.currentTime)) : Math.round(resumeSec);
  return {
    tracks: slice.map((e) => e.track),
    index: index - from,
    positionSec,
    updatedAt: Date.now(),
  };
}

/**
 * Loads the account's most recently played track (paused, ready to press Play) from NepTune Cloud
 * when opening a fresh browser or when another device played more recently than this browser.
 */
export function restoreCloudPlaybackSession(snapshot: CloudPlaybackResumeSnapshot): boolean {
  const state = usePlayer.getState();
  if (partyHooks?.inParty()) return false;
  // Never interrupt active local playback or loading.
  if (state.status === 'playing' || state.status === 'loading' || state.status === 'buffering') return false;
  const validTracks = snapshot.tracks.filter((t) => typeof t?.videoId === 'string' && t.videoId.length > 0);
  if (!validTracks.length) return false;
  const safeIndex = Math.max(0, Math.min(snapshot.index, validTracks.length - 1));
  const target = validTracks[safeIndex]!;

  // Apply when this browser has nothing loaded, or when the cloud session is newer than local storage.
  if (state.nowPlaying && snapshot.updatedAt <= localSessionSavedAt) return false;

  const source: QueueSource = { title: 'Continue listening', type: 'queue' };
  const entries = validTracks.map((t) => asEntry(t, 'context', source));
  resumeSec = Number.isFinite(snapshot.positionSec) ? Math.max(0, snapshot.positionSec) : 0;
  localSessionSavedAt = snapshot.updatedAt;
  usePlayer.setState({
    queue: entries,
    index: safeIndex,
    nowPlaying: hintOf(target),
    status: 'paused',
    error: null,
  });
  saveSession(snapshot.updatedAt);
  return true;
}

let saveTimer = 0;
function scheduleSave() {
  if (saveTimer) return;
  saveTimer = window.setTimeout(() => {
    saveTimer = 0;
    saveSession();
  }, 1000);
}

const restored = restoredSession();

/** A play() cut short by the next load (AbortError) is routine; anything else is worth a warning. */
function playRefused(what: string, error: unknown): void {
  if (error instanceof DOMException && error.name === 'AbortError') trackLog.d(`${what} interrupted by the next load`);
  else trackLog.w(`${what} refused: ${String(error)}`);
}

export const usePlayer = create<PlayerState>()((set, get) => ({
  ...loadSettings(),
  ...restored,
  error: null,
  deck: 0,
  autoplaySourceName: null,

  playTracks(tracks, startIndex, source) {
    if (!tracks.length) return;
    if (connectHooks?.playTracks?.(tracks, startIndex)) return;
    if (partyHooks?.suggest([tracks[startIndex] ?? tracks[0]!], true)) return;
    const { queue, index, shuffle } = get();
    const built = buildContextQueue(queue, index, tracks, startIndex, source);
    if (shuffle) {
      canonical = positions(built.timeline);
      set({ queue: shuffledStartingOrder(built.timeline, built.startIndex, undefined, smartOrder) });
      void startAt(0);
    } else {
      canonical = null;
      set({ queue: built.timeline });
      void startAt(built.startIndex);
    }
    intent();
  },

  playTrack(track, source) {
    if (connectHooks?.playTrack?.(track)) return;
    if (partyHooks?.suggest([track], true)) return;
    const { queue, index } = get();
    canonical = null;
    set({ queue: buildOneOffQueue(queue, index, track, source) });
    void startAt(0);
    intent();
  },

  async playVideo(videoId, hint = {}) {
    get().playTrack(
      {
        videoId,
        title: hint.title ?? '',
        artists: hint.artist ? [{ name: hint.artist, id: null }] : [],
        album: null,
        durationSec: hint.durationSec ?? null,
        explicit: false,
        thumbnail: hint.artworkUrl ?? null,
        index: null,
        plays: null,
      },
      { title: 'Debug', type: 'other' },
    );
  },

  playNext(tracks, source = null) {
    if (connectHooks?.addToQueue?.(tracks, true)) return;
    if (partyHooks?.suggest(tracks, false)) return;
    insertUser(tracks, source, true);
    intent();
  },

  addToQueue(tracks, source = null) {
    if (connectHooks?.addToQueue?.(tracks, false)) return;
    if (partyHooks?.suggest(tracks, false)) return;
    insertUser(tracks, source, false);
    intent();
  },

  jumpTo(target) {
    const { queue, index } = get();
    if (target === index) return;
    const jumped = applyJump(queue, index, target);
    if (!jumped) return;
    set({ queue: jumped.timeline });
    void startAt(jumped.index);
    intent();
  },

  removeAt(at) {
    const { queue, index } = get();
    if (at === index || at < 0 || at >= queue.length) return;
    set({ queue: queue.filter((_, i) => i !== at), index: at < index ? index - 1 : index });
    void refillAutoplay();
    intent();
  },

  move(from, to) {
    const { queue, index } = get();
    if (from <= index || to <= index || from >= queue.length || to >= queue.length || from === to) return;
    const next = [...queue];
    const [entry] = next.splice(from, 1);
    next.splice(to, 0, entry!);
    set({ queue: next });
    intent();
  },

  clearUpNext() {
    const { queue, index } = get();
    const drop = new Set(upcomingUserQueueIndices(queue.map((e) => e.tier), index));
    set({ queue: queue.filter((_, i) => !drop.has(i)) });
    intent();
  },

  next() {
    if (connectHooks?.intercept({ kind: 'next' })) return;
    if (partyHooks?.intercept({ kind: 'next' })) return;
    void advance(false).then(intent);
  },

  previous() {
    if (connectHooks?.intercept({ kind: 'previous' })) return;
    if (partyHooks?.intercept({ kind: 'previous' })) return;
    const { index, queue, repeat } = get();
    const audio = getAudio();
    if (audio && audio.currentTime > BACK_RESTARTS_AFTER_SEC) return get().seek(0);
    if (index > 0) void startAt(index - 1);
    else if (repeat === 'all' && queue.length > 1) void startAt(queue.length - 1);
    else return get().seek(0);
    intent();
  },

  togglePlay() {
    if (connectHooks?.intercept({ kind: 'toggle' })) return;
    const audio = getAudio();
    const { nowPlaying, status, index, transportFade, transportFadeMs } = get();
    if (!nowPlaying) return;
    if (partyHooks?.intercept({ kind: 'toggle' })) return;
    if (!audio || status === 'error') {
      // A stopped or failed track starts again from where it was.
      void startAt(index, { startSec: audio?.currentTime ?? resumeSec });
    } else if (audio.paused) {
      cancelTransportFade();
      const deck = decks?.[active];
      if (transportFade && !isIOSBrowser() && deck) {
        deck.gain = 0;
        applyVolumes();
        void audio.play()
          .then(() => rampDeckGain(deck, 0, 1, transportFadeMs))
          .catch((e: unknown) => {
            deck.gain = 1;
            applyVolumes();
            playRefused('play()', e);
          });
      } else {
        if (deck && deck.gain < 1) {
          deck.gain = 1;
          applyVolumes();
        }
        void audio.play().catch((e: unknown) => playRefused('play()', e));
      }
    } else {
      cancelCrossfade();
      cancelTransportFade();
      const deck = decks?.[active];
      if (transportFade && !isIOSBrowser() && deck) {
        void rampDeckGain(deck, deck.gain, 0, transportFadeMs).then((completed) => {
          if (!completed) return;
          audio.pause();
          deck.gain = 1;
          applyVolumes();
        });
      } else {
        audio.pause();
      }
    }
    intent();
  },

  seek(seconds) {
    if (connectHooks?.intercept({ kind: 'seek', ms: seconds * 1000 })) return;
    const audio = getAudio();
    if (!audio) {
      // A restored track not started yet: Play starts it from here.
      if (get().nowPlaying) resumeSec = Math.max(0, seconds);
      return;
    }
    if (partyHooks?.intercept({ kind: 'seek', ms: seconds * 1000 })) return;
    cancelCrossfade();
    audio.currentTime = Math.max(0, Math.min(seconds, audio.duration || seconds));
    updatePositionState();
    intent();
  },

  toggleShuffle() {
    if (connectHooks?.intercept({ kind: 'shuffle' })) return;
    const { queue, index, shuffle } = get();
    const head = queue.slice(0, index + 1);
    const upcoming = queue.slice(index + 1);
    if (!shuffle) {
      canonical = positions(queue);
      const order = shuffledUpcomingOrder(
        upcoming.map((e) => e.tier),
        undefined,
        (indices) => smartOrder(indices.map((i) => ({ i, entry: upcoming[i]! }))).map((x) => x.i),
      );
      set({ shuffle: true, queue: [...head, ...order.map((i) => upcoming[i]!)] });
    } else {
      // Back to the order the queue had, by section; tracks added since keep their place at the end.
      const known = canonical ?? new Map<string, number>();
      const restored = upcoming
        .map((entry, i) => ({ i, at: known.get(entry.entryId) ?? Number.MAX_SAFE_INTEGER - upcoming.length + i }))
        .sort((a, b) => a.at - b.at)
        .map((x) => x.i);
      const order = sectionedOrder(restored, upcoming.map((e) => e.tier));
      canonical = null;
      set({ shuffle: false, queue: [...head, ...order.map((i) => upcoming[i]!)] });
    }
    saveSettings(get());
  },

  cycleRepeat() {
    if (connectHooks?.intercept({ kind: 'repeat' })) return;
    const repeat: RepeatMode = { off: 'all', all: 'one', one: 'off' }[get().repeat] as RepeatMode;
    set({ repeat });
    saveSettings(get());
    if (repeat === 'off') void refillAutoplay(true);
  },

  setAutoplay(autoplay) {
    set({ autoplay });
    saveSettings(get());
    if (autoplay) void refillAutoplay(true);
    else {
      // Turning it off takes the radio out of what's to come.
      const { queue, index } = get();
      set({ queue: queue.filter((e, i) => i <= index || e.tier !== 'autoplay') });
    }
  },

  setRecommender(recommender) {
    if (get().recommender === recommender) return;
    set({ recommender });
    saveSettings(get());
    autoplaySeed = null;
    exhaustedSeeds.clear();
    const { queue, index, autoplay } = get();
    set({ queue: queue.filter((e, i) => i <= index || e.tier !== 'autoplay') });
    if (autoplay) void refillAutoplay(true);
  },

  setVolume(volume) {
    const clamped = Math.min(1, Math.max(0, volume));
    if (connectHooks?.setVolume?.(clamped)) return;
    set({ volume: clamped, muted: false });
    applyVolumes();
    saveSettings(get());
  },

  toggleMute() {
    if (connectHooks?.toggleMute?.()) return;
    set({ muted: !get().muted });
    applyVolumes();
    saveSettings(get());
  },

  setCrossfade(crossfadeSec) {
    set({ crossfadeSec });
    saveSettings(get());
  },

  setAutomix(automix) {
    set({ automix });
    saveSettings(get());
  },

  setAutomixDisabledLocally(automixDisabledLocally) {
    set({ automixDisabledLocally });
    saveSettings(get());
  },

  setAutomixSeconds(automixSeconds) {
    set({ automixSeconds: Math.min(12, Math.max(0, automixSeconds)) });
    saveSettings(get());
  },

  setTempoMatch(tempoMatch) {
    set({ tempoMatch });
    saveSettings(get());
  },

  setAutomixAlwaysMix(automixAlwaysMix) {
    set({ automixAlwaysMix });
    saveSettings(get());
  },

  setGaplessAlbums(gaplessAlbums) {
    set({ gaplessAlbums });
    saveSettings(get());
  },

  setTransportFade(transportFade) {
    set({ transportFade });
    saveSettings(get());
  },

  setTransportFadeMs(transportFadeMs) {
    set({ transportFadeMs: Math.min(3000, Math.max(300, transportFadeMs)) });
    saveSettings(get());
  },

  setNormalize(normalize) {
    set({ normalize });
    applyVolumes();
    saveSettings(get());
  },
}));

// The queue is saved as it changes, and the place in the track every so often and on leaving.
usePlayer.subscribe((state, before) => {
  if (state.queue !== before.queue || state.index !== before.index) scheduleSave();
});
if (typeof window !== 'undefined') {
  window.setInterval(() => {
    if (usePlayer.getState().status === 'playing') saveSession();
  }, 10_000);
  window.addEventListener('pagehide', () => saveSession());
  document.addEventListener('visibilitychange', () => document.visibilityState === 'hidden' && saveSession());
}

// For browser-driven tests, next to __bcAudio.
if (import.meta.env.DEV && typeof window !== 'undefined') Object.assign(window, { __bcPlayer: usePlayer });

function positions(queue: readonly QueueEntry[]): Map<string, number> {
  return new Map(queue.map((e, i) => [e.entryId, i]));
}

/**
 * Shuffle's order (reco/queueEngine.ts shuffle): artists spread out, songs
 * heard in the last few hours and songs usually skipped further back, songs
 * played again and again a little sooner.
 */
export function smartOrder<T extends QueueEntry | { entry: QueueEntry }>(items: readonly T[], random: () => number = Math.random): T[] {
  return engineShuffle(items, random, profileNow(), (x) => songOfEntry('entry' in x ? x.entry : x));
}

function insertUser(tracks: Track[], source: QueueSource | null, isNext: boolean) {
  if (!tracks.length) return;
  const { queue, index } = usePlayer.getState();
  const entries = tracks.map((t) => asEntry(t, 'user', source));
  if (index < 0) {
    usePlayer.setState({ queue: entries });
    void startAt(0);
    return;
  }
  const at = userQueueInsertionIndex(queue, index, isNext);
  usePlayer.setState({ queue: [...queue.slice(0, at), ...entries, ...queue.slice(at)] });
}

// ---- Loading and moving through the queue -------------------------------------------

let transportFadeTimer: ReturnType<typeof setTimeout> | null = null;
let transportFadeToken = 0;

function cancelTransportFade() {
  transportFadeToken += 1;
  if (transportFadeTimer !== null) {
    clearTimeout(transportFadeTimer);
    transportFadeTimer = null;
  }
}

function rampDeckGain(deck: Deck, from: number, to: number, durationMs: number): Promise<boolean> {
  cancelTransportFade();
  const token = transportFadeToken;
  const totalMs = Math.max(80, Math.min(3000, durationMs));
  const started = performance.now();
  deck.gain = from;
  applyVolumes();
  return new Promise((resolve) => {
    const step = () => {
      if (token !== transportFadeToken) {
        resolve(false);
        return;
      }
      const t = Math.min(1, (performance.now() - started) / totalMs);
      deck.gain = from + (to - from) * t;
      applyVolumes();
      if (t < 1) {
        transportFadeTimer = setTimeout(step, 25);
      } else {
        transportFadeTimer = null;
        resolve(true);
      }
    };
    transportFadeTimer = setTimeout(step, 25);
  });
}

/** Loads queue[at] into the deck in front and plays it. `auto` marks a move the player made on its own. */
async function startAt(at: number, { startSec = 0, auto = false, autoplay = true } = {}): Promise<void> {
  const state = usePlayer.getState();
  const entry = state.queue[at];
  if (!entry) return;
  cancelCrossfade();
  cancelTransportFade();
  cancelQueuePrewarm();
  const token = ++loadToken;
  // Where this load starts; kept if it fails, so Try Again starts there too.
  resumeSec = startSec;
  loading = { startSec, plays: autoplay };

  if (!extensionReady()) {
    loading = null;
    usePlayer.setState({
      index: at,
      nowPlaying: { ...hintOf(entry.track), title: entry.track.title || 'Can’t play this here yet' },
      status: 'error',
      error: 'YouTube playback needs the NepTune extension.',
    });
    return;
  }

  // Smooth fade-out of the previous track on manual skip when Transport Fade is enabled (skipped on iOS where audio.volume is read-only).
  const prevDeck = decks?.[active];
  if (!auto && state.transportFade && !isIOSBrowser() && prevDeck && !prevDeck.audio.paused) {
    const fadeOutMs = Math.min(350, Math.round(state.transportFadeMs * 0.5));
    await rampDeckGain(prevDeck, prevDeck.gain, 0, fadeOutMs);
    if (token !== loadToken) return;
  }

  usePlayer.setState({ index: at, nowPlaying: hintOf(entry.track), status: 'loading', error: null });
  updateMediaSession(usePlayer.getState().nowPlaying);
  try {
    const all = await getDecks();
    const deck = all[active]!;
    all[1 - active]!.engine.stop().catch(() => {});
    const useFadeIn = autoplay && usePlayer.getState().transportFade && !isIOSBrowser();
    deck.gain = useFadeIn ? 0 : 1;
    applyVolumes();
    const track = await deck.engine.load(entry.track.videoId, { startSec, autoplay, hint: searchHintOf(entry.track) });
    if (token !== loadToken) return;
    resumeSec = 0;
    loading = null;
    setLoudness(deck, track);
    applyTrack(track, entry.track);
    if (useFadeIn) {
      void rampDeckGain(deck, 0, 1, usePlayer.getState().transportFadeMs);
    }
    if (!autoplay) usePlayer.setState({ status: 'paused' });
    afterTrackStarted();
  } catch (error) {
    if (token !== loadToken || (error instanceof Error && error.name === 'SupersededError')) return;
    loading = null;
    const message = error instanceof Error ? error.message : String(error);
    usePlayer.setState({ status: 'error', error: message });
    // A track the player reached on its own that can't play is skipped, as on the phone.
    if (auto && planNext(true)) {
      trackLog.w(`skipping: ${message}`, entry.track.videoId);
      setTimeout(() => {
        if (token === loadToken) void advance(true);
      }, 1500);
    }
  }
}

type NextPlan = { kind: 'repeat-one' } | { kind: 'index'; queue: QueueEntry[]; index: number };

/**
 * What comes after the playing track, without doing it. `auto` is a track
 * ending (repeat-one replays it); a Next tap moves on regardless.
 */
function planNext(auto: boolean): NextPlan | null {
  const { queue, index, repeat } = usePlayer.getState();
  if (auto && repeat === 'one') return { kind: 'repeat-one' };
  if (index + 1 < queue.length) return { kind: 'index', queue, index: index + 1 };
  if (repeat !== 'off' && queue.length) {
    // Round again: the hand-queued tracks have had their turn; the context repeats.
    const tiers = queue.map((e) => e.tier);
    const played = new Set(playedUserQueueIndices(tiers, index));
    const kept = queue.filter((e, i) => !played.has(i) && (e.tier !== 'user' || i > index));
    return kept.length ? { kind: 'index', queue: kept, index: 0 } : null;
  }
  return null;
}

/** The sleep timer's "end of this song": the song ends and nothing follows it. */
let stopAfterCurrent: (() => void) | null = null;
export function setStopAfterCurrent(onStopped: (() => void) | null): void {
  stopAfterCurrent = onStopped;
}

async function advance(auto: boolean): Promise<void> {
  if (auto && stopAfterCurrent) {
    const stopped = stopAfterCurrent;
    stopAfterCurrent = null;
    usePlayer.setState({ status: 'paused' });
    stopped();
    return;
  }
  let plan = planNext(auto);
  if (!plan && usePlayer.getState().autoplay) {
    await refillAutoplay(true);
    plan = planNext(auto);
  }
  if (!plan) {
    // The end: leave the last track loaded and paused, as a music app does.
    if (auto) usePlayer.setState({ status: 'paused' });
    return;
  }
  if (plan.kind === 'repeat-one') {
    const audio = getAudio();
    if (audio) {
      audio.currentTime = 0;
      void audio.play();
    }
    return;
  }
  usePlayer.setState({ queue: plan.queue });
  await startAt(plan.index, { auto });
}

/** Once a track is under way: prune hand-queued tracks already played, top up AutoPlay, and pre-warm upcoming queue tracks. */
let prewarmToken = 0;
let prewarmPrematchTimer: ReturnType<typeof setTimeout> | null = null;
let prewarmStreamTimer: ReturnType<typeof setTimeout> | null = null;

function cancelQueuePrewarm() {
  prewarmToken += 1;
  if (prewarmPrematchTimer !== null) {
    clearTimeout(prewarmPrematchTimer);
    prewarmPrematchTimer = null;
  }
  if (prewarmStreamTimer !== null) {
    clearTimeout(prewarmStreamTimer);
    prewarmStreamTimer = null;
  }
}

function scheduleQueuePrewarm() {
  cancelQueuePrewarm();
  const token = prewarmToken;
  const losslessActive = canPlayRawFlacInBrowser();
  const stage1DelayMs = losslessActive ? 1200 : 300;
  const stage1GapMs = losslessActive ? 800 : 200;
  const stage2DelayMs = losslessActive ? 3500 : 800;
  const stage2Count = losslessActive ? 1 : 2;

  // Stage 1: ID-only pre-match for the next 5 tracks (0 stream quota used, gently paced when lossless is active)
  prewarmPrematchTimer = setTimeout(() => {
    prewarmPrematchTimer = null;
    void (async () => {
      const { queue, index } = usePlayer.getState();
      const upcoming = queue.slice(index + 1, index + 6);
      for (const entry of upcoming) {
        if (token !== prewarmToken) return;
        await prematchAddonTrack(entry.track.videoId, searchHintOf(entry.track)).catch(() => {});
        if (token !== prewarmToken) return;
        await new Promise((r) => setTimeout(r, stage1GapMs));
      }
    })();
  }, stage1DelayMs);

  // Stage 2: Pre-fetch stream URL for the next 1 track (or next 2 tracks on iOS where Lossless quota isn't used)
  prewarmStreamTimer = setTimeout(() => {
    prewarmStreamTimer = null;
    void (async () => {
      const { queue, index } = usePlayer.getState();
      const targets = queue.slice(index + 1, index + 1 + stage2Count);
      for (const entry of targets) {
        if (token !== prewarmToken) return;
        await prefetchAddonStream(entry.track.videoId, searchHintOf(entry.track)).catch(() => {});
      }
    })();
  }, stage2DelayMs);
}

function afterTrackStarted() {
  const { queue, index } = usePlayer.getState();
  const played = new Set(playedUserQueueIndices(queue.map((e) => e.tier), index));
  if (played.size) {
    usePlayer.setState({
      queue: queue.filter((_, i) => !played.has(i)),
      index: index - [...played].filter((i) => i < index).length,
    });
  }
  void refillAutoplay();
  scheduleQueuePrewarm();
}

// ---- AutoPlay ---------------------------------------------------------------------

/**
 * How many AutoPlay tracks wait after the playing one (Autoplay.MAX_QUEUED_AUTOPLAY).
 * Topped back up on every track change, as on the phone: a suggestion that
 * starts playing is replaced by a new one at the end, rather than the whole
 * station arriving in one burst once the queue has run dry.
 */
const MAX_QUEUED_AUTOPLAY = 10;
let refilling: { seed: string; done: Promise<void> } | null = null;
/** The track the last top-up was seeded from, so one track isn't asked about twice. */
let autoplaySeed: string | null = null;
/** Seeds that gave nothing new, so the same empty radio isn't asked for again. */
const exhaustedSeeds = new Set<string>();

function refillAutoplay(force = false): Promise<void> {
  const { autoplay, recommender, repeat, queue, index } = usePlayer.getState();
  if (!autoplay || repeat !== 'off' || index < 0) return Promise.resolve();
  // A guest plays the host's queue; the host's AutoPlay fills it for everyone.
  if (partyHooks?.inParty()) return Promise.resolve();
  const needed = MAX_QUEUED_AUTOPLAY - queue.slice(index + 1).filter((e) => e.tier === 'autoplay').length;
  if (needed <= 0) return Promise.resolve();
  // Seeded from the playing track (loadAutoplayForCurrentTrack), not the queue's tail.
  const seed = queue[index]?.track;
  const seedKey = seed ? `${recommender}:${seed.videoId}` : '';
  if (!seed || exhaustedSeeds.has(seedKey)) return Promise.resolve();
  if (refilling?.seed === seedKey) return refilling.done;
  if (!force && autoplaySeed === seedKey) return Promise.resolve();
  autoplaySeed = seedKey;
  // What the listener let play this session leads over what they skipped: after two of
  // AutoPlay's songs skipped in a row, the radio comes from the last song they played
  // through instead (reco/queueEngine.ts seeds).
  const leader = seeds(queue.slice(0, index + 1).map(songOfEntry), ListeningSession.snapshot(), () => true)[0];
  const radioSeed = leader && !exhaustedSeeds.has(`${recommender}:${leader.videoId}`)
    ? (queue.find((e) => e.track.videoId === leader.videoId)?.track ?? {
        ...seed,
        videoId: leader.videoId,
        title: leader.title,
        artists: leader.artist ? [{ name: leader.artist, id: null }] : seed.artists,
        isVideo: leader.isVideo,
      })
    : seed;
  // A radio still loading for an earlier track doesn't hold this one up: its answer is
  // dropped when it comes (the track moved on), and this track asks for its own now.
  const run = { seed: seedKey, done: Promise.resolve() };
  run.done = (async () => {
    try {
      const { isAddonItemId, parseAddonItemId } = await import('@opentune/shared/addons');
      const { fetchAddonRelated, fetchAddonRelatedFrom, getRelatedAddons, isIsolatedAddonTrack, useAddons } = await import('@/addons/client');
      const isolatedAddon = isAddonItemId(seed.videoId) && isIsolatedAddonTrack(seed.videoId);
      const count = Math.max(needed * 2, 16);
      const seedMeta = {
        videoId: radioSeed.videoId,
        title: radioSeed.title,
        artist: radioSeed.artists.map((a) => a.name).join(', '),
        durationSec: radioSeed.durationSec,
      };
      const addonNameFor = (aid: string) =>
        useAddons
          .getState()
          .sources.find((s) => (s.addonId || s.id).toLowerCase() === aid.toLowerCase())?.name ?? aid;

      let candidates: import('@/playback/queue/builder').Candidate[] = [];
      let activeSourceName: string | null = null;

      if (isolatedAddon || (radioSeed.isVideo && isAddonItemId(radioSeed.videoId))) {
        const related = await fetchAddonRelated(radioSeed.videoId, count);
        candidates = related.map((track) => ({ track, isVideo: false }));
        const owner = parseAddonItemId(radioSeed.videoId)?.addonId;
        if (candidates.length > 0 && owner) activeSourceName = addonNameFor(owner);
      } else {
        // 1. Try the user's chosen Protocol v2 `related` add-on (e.g. youtube, spotify)
        try {
          const addonTracks = await fetchAddonRelatedFrom(recommender, seedMeta, count);
          if (addonTracks.length > 0) {
            candidates = addonTracks.map((track) => ({ track, isVideo: false }));
            activeSourceName = addonNameFor(recommender);
          }
        } catch (err) {
          trackLog.w(`Add-on recommender (${recommender}) failed: ${String(err)}`, radioSeed.videoId);
        }

        // 2. Fallback to any other enabled `related` add-on
        if (candidates.length === 0) {
          for (const alt of getRelatedAddons()) {
            const altId = alt.addonId || alt.id;
            if (altId.toLowerCase() === recommender.toLowerCase()) continue;
            try {
              const altTracks = await fetchAddonRelatedFrom(altId, seedMeta, count);
              if (altTracks.length > 0) {
                candidates = altTracks.map((track) => ({ track, isVideo: false }));
                activeSourceName = alt.name;
                break;
              }
            } catch {
              /* try next */
            }
          }
        }
      }

      const current = usePlayer.getState();
      // Still on the same track and engine? One that moved on gets its own top-up.
      if (current.queue[current.index]?.track.videoId !== seed.videoId || !current.autoplay || current.repeat !== 'off' || current.recommender !== recommender || partyHooks?.inParty()) {
        if (autoplaySeed === seedKey) autoplaySeed = null;
        return;
      }
      const neededNow = MAX_QUEUED_AUTOPLAY - current.queue.slice(current.index + 1).filter((e) => e.tier === 'autoplay').length;
      if (neededNow <= 0) return;

      // Everything usable from the radio (nothing queued already, artists capped), then put
      // in the order this listener most likely plays through (learned in this browser from
      // their listens, likes, playlists and this session), spaced by artist and album.
      const usable = extendStation(
        current.queue.map((e) => e.track),
        candidates,
        Infinity,
      );
      if (!usable.length) {
        exhaustedSeeds.add(`${recommender}:${radioSeed.videoId}`);
        return;
      }
      const videos = new Set(candidates.filter((c) => c.isVideo).map((c) => c.track.videoId));
      const byId = new Map(usable.map((t) => [t.videoId, t]));
      const ranked = upNext(
        usable.map((t) => songOfTrack(t, 'autoplay', null, videos.has(t.videoId))),
        tasteNow(),
        current.queue.slice(-ARTIST_GAP).map(songOfEntry),
      );
      const extra = ranked.slice(0, neededNow).map((s) => byId.get(s.videoId)!);
      const source: QueueSource = {
        title: `${radioSeed.title} · ${activeSourceName ?? 'AutoPlay'}`,
        type: 'radio',
        id: `radio:${activeSourceName ?? recommender}:${radioSeed.videoId}`,
      };
      usePlayer.setState({
        queue: [...current.queue, ...extra.map((t) => asEntry(t, 'autoplay', source))],
        autoplaySourceName: activeSourceName,
      });
      trackLog.i(
        `AutoPlay added ${extra.length} tracks from ${activeSourceName ?? recommender} (${radioSeed.title})`,
        radioSeed.videoId,
      );
    } catch (error) {
      trackLog.w(`AutoPlay couldn't load the radio: ${String(error)}`, seed.videoId);
      if (autoplaySeed === seedKey) autoplaySeed = null;
    } finally {
      if (refilling === run) refilling = null;
    }
  })();
  refilling = run;
  return run.done;
}

/**
 * After a skip, AutoPlay's songs still to come put back in order with it taken
 * in (reco/queueEngine.ts steer). The next song stays: it may be loading or
 * fading in already. Not under shuffle or repeat-one, nor in someone else's room.
 */
export function steerAfterSkip(): void {
  const { queue, index, shuffle, repeat } = usePlayer.getState();
  if (shuffle || repeat === 'one' || index < 0 || partyHooks?.inParty()) return;
  const from = index + 2;
  const tail = queue.slice(from);
  if (tail.filter((e) => e.tier === 'autoplay').length < 2) return;
  const order = steer(tail.map(songOfEntry), tasteNow(), queue.slice(0, from).slice(-ARTIST_GAP).map(songOfEntry));
  if (!order) return;
  // The queue's own entries go back in the new order, so each keeps its id.
  const byId = new Map<string, QueueEntry[]>();
  for (const e of tail) byId.set(e.track.videoId, [...(byId.get(e.track.videoId) ?? []), e]);
  const moved = order.map((s) => byId.get(s.videoId)?.shift()).filter((e): e is QueueEntry => !!e);
  if (moved.length !== tail.length) return;
  usePlayer.setState({ queue: [...queue.slice(0, from), ...moved] });
  trackLog.d('AutoPlay reordered after a skip');
}

// ---- Crossfade ----------------------------------------------------------------------

/**
 * The fade is stepped by a timer, not requestAnimationFrame: Chrome stops
 * frames altogether in a background tab, or a window covered by another,
 * which is where music usually plays from. The new track then sat at volume
 * 0 under the old one's end, silent until the tab was looked at again.
 * Timers keep running there (at most a second apart), and each step works
 * the volumes out from the clock, so a late step only lands further along.
 */
const FADE_STEP_MS = 40;

let fade: { token: number; frame: number; pending: boolean } | null = null;

function cancelCrossfade() {
  if (!fade) return;
  clearTimeout(fade.frame);
  const wasPending = fade.pending;
  fade = null;
  if (!decks) return;
  // Whichever deck isn't in front stops; the one in front plays on at full volume.
  void decks[1 - active]!.engine.stop().catch(() => {});
  decks[active]!.gain = 1;
  applyVolumes();
  if (wasPending) loadToken++;
}

export function effectiveCrossfadeSec(
  state: Pick<Settings, 'automix' | 'automixDisabledLocally' | 'automixSeconds' | 'crossfadeSec'>,
): number {
  if (state.automix && !state.automixDisabledLocally) {
    return state.automixSeconds > 0 ? state.automixSeconds : 6;
  }
  return state.crossfadeSec;
}

/** Called as the track in front plays: within the crossfade length of its end, start the next one underneath. */
function maybeCrossfade() {
  const state = usePlayer.getState();
  const fadeSec = effectiveCrossfadeSec(state);
  if (!decks || fade || !fadeSec || state.status !== 'playing' || stopAfterCurrent) return;
  const front = decks[active]!;
  const remaining = front.audio.duration - front.audio.currentTime;
  if (!Number.isFinite(remaining) || remaining > fadeSec || remaining < 1) return;
  const plan = planNext(true);
  if (!plan || plan.kind !== 'index') return;

  const back = decks[1 - active]!;
  const entry = plan.queue[plan.index]!;
  const token = ++loadToken;
  fade = { token, frame: 0, pending: true };
  back.gain = 0;
  applyVolumes();
  trackLog.i(`crossfading into the next track over ${Math.round(remaining)}s`, entry.track.videoId);

  back.engine
    .load(entry.track.videoId, { autoplay: true, hint: searchHintOf(entry.track) })
    .then((track) => {
      if (!fade || fade.token !== token || !decks) return;
      fade.pending = false;
      const from = front;
      const to = back;
      // The new track is the one playing now, as far as everything else knows.
      active = 1 - active;
      usePlayer.setState((s) => ({ queue: plan.queue, index: plan.index, deck: s.deck + 1, status: 'playing' }));
      setLoudness(to, track);
      applyTrack(track, entry.track);
      afterTrackStarted();

      const length = Math.max(0.5, Math.min(from.audio.duration - from.audio.currentTime, effectiveCrossfadeSec(usePlayer.getState()))) * 1000;
      const started = performance.now();
      const step = () => {
        if (!fade || fade.token !== token) return;
        const t = Math.min(1, (performance.now() - started) / length);
        // Equal-power: the sum stays level through the middle.
        from.gain = Math.cos((t * Math.PI) / 2);
        to.gain = Math.sin((t * Math.PI) / 2);
        applyVolumes();
        if (t < 1 && !from.audio.ended) fade.frame = window.setTimeout(step, FADE_STEP_MS);
        else {
          fade = null;
          to.gain = 1;
          from.gain = 1;
          void from.engine.stop().catch(() => {});
          applyVolumes();
        }
      };
      step();
    })
    .catch((error: unknown) => {
      if (!fade || fade.token !== token) return;
      trackLog.w(`crossfade load failed: ${String(error)}; the next track starts when this one ends`, entry.track.videoId);
      fade = null;
      back.gain = 1;
      void back.engine.stop().catch(() => {});
      applyVolumes();
      // If the track in front already ended while this loaded, move on now.
      if (front.audio.ended) void advance(true);
    });
}

/** The YouTube Music names a track goes by, for searching other catalogs (add-ons, JioSaavn). */
function searchHintOf(track: Track) {
  return { title: track.title, artist: artistNames(track), album: track.album?.name ?? null, durationSec: track.durationSec };
}

function applyTrack(track: LoadedTrack, from?: Track) {
  const nowPlaying: NowPlaying = {
    videoId: track.videoId,
    // YouTube Music metadata (from the queue) beats the video's own title.
    title: from?.title || track.title,
    // Auto-generated YouTube channels are named "Artist - Topic".
    artist: (from && artistNames(from)) || track.author.replace(/ - Topic$/, ''),
    artworkUrl: from?.thumbnail ?? track.thumbnails[0]?.url ?? null,
    durationSec: track.durationSec || from?.durationSec || 0,
    streamInfo: `${track.format} via ${track.client}`,
  };
  usePlayer.setState({ nowPlaying, error: null });
  updateMediaSession(nowPlaying);
  followVideo();
}

/** A music video's picture follows the deck in front (playback/youtube/videoDeck.ts, loaded with the engine). */
function followVideo() {
  const deck = decks?.[active];
  if (!deck) return;
  void import('@/playback/youtube/videoDeck').then((m) => m.followVideo(deck.engine, deck.audio));
}

/** The elements' own events are the source of truth for play state; only the deck in front speaks. */
function bindElement(deck: Deck, n: number) {
  const element = deck.audio;
  const inFront = () => active === n;
  const set = (status: PlayerStatus) => {
    if (!inFront()) return;
    if (usePlayer.getState().status === 'error' && status !== 'playing') return;
    usePlayer.setState({ status });
  };
  element.addEventListener('playing', () => set('playing'));
  element.addEventListener('pause', () => {
    if (!element.ended) set('paused');
  });
  element.addEventListener('waiting', () => set('buffering'));
  element.addEventListener('ended', () => {
    if (!inFront()) return;
    // The track ran out before the crossfade's next one could start: give up
    // on the fade and play the next track here. Waiting on it was silence for
    // as long as that load took, which on a slow or failing load (each client
    // gets 15 s for first audio) came to half a minute.
    if (fade?.pending) cancelCrossfade();
    // The queue moving on by itself is the user's intent, as far as a party is concerned.
    void advance(true).then(intent);
  });
  element.addEventListener('timeupdate', () => {
    if (inFront()) maybeCrossfade();
  });
  for (const event of ['durationchange', 'ratechange', 'seeked'] as const) {
    element.addEventListener(event, () => {
      if (inFront()) updatePositionState();
    });
  }
  element.addEventListener('play', () => {
    if (inFront() && 'mediaSession' in navigator) navigator.mediaSession.playbackState = 'playing';
  });
  element.addEventListener('pause', () => {
    if (inFront() && 'mediaSession' in navigator) navigator.mediaSession.playbackState = 'paused';
  });
}

// ---- Media Session (prompt §5.2 step 6) ---------------------------------------------

let handlersBound = false;

function updateMediaSession(track: NowPlaying | null) {
  if (!('mediaSession' in navigator)) return;
  const session = navigator.mediaSession;
  if (!track) {
    session.metadata = null;
    return;
  }
  session.metadata = new MediaMetadata({
    title: track.title,
    artist: track.artist,
    artwork: track.artworkUrl
      ? [96, 256, 512].map((px) => ({ src: artworkAtPixels(track.artworkUrl!, px), sizes: `${px}x${px}` }))
      : [],
  });

  if (handlersBound) return;
  handlersBound = true;
  const handle = (action: MediaSessionAction, handler: MediaSessionActionHandler | null) => {
    try {
      session.setActionHandler(action, handler);
    } catch {
      // Not every browser knows every action.
    }
  };
  const player = () => usePlayer.getState();
  // Through the store, so a party hears about them like any other press.
  handle('play', () => getAudio()?.paused && player().togglePlay());
  handle('pause', () => getAudio()?.paused === false && player().togglePlay());
  handle('seekto', (details) => {
    if (details.seekTime !== undefined) player().seek(details.seekTime);
  });
  handle('seekbackward', (details) => player().seek((getAudio()?.currentTime ?? 0) - (details.seekOffset ?? 10)));
  handle('seekforward', (details) => player().seek((getAudio()?.currentTime ?? 0) + (details.seekOffset ?? 10)));
  handle('previoustrack', () => player().previous());
  handle('nexttrack', () => player().next());
}

function updatePositionState() {
  const audio = getAudio();
  if (!audio || !('mediaSession' in navigator) || !Number.isFinite(audio.duration) || audio.duration <= 0) return;
  try {
    navigator.mediaSession.setPositionState({
      duration: audio.duration,
      playbackRate: audio.playbackRate,
      position: Math.min(audio.currentTime, audio.duration),
    });
  } catch {
    // Position past duration during a seek; the next event corrects it.
  }
}

// ---- The party's door (party/partySync.ts): moves the player, reports nothing ----------

const PARTY_SOURCE: QueueSource = { title: 'Listen Together', type: 'queue' };

export const partyPlayer = {
  /** Puts the party's running order on the player at [index], at [startSec]; starts it only when [play]. */
  load(tracks: Track[], tiers: ('user' | 'autoplay')[], index: number, startSec: number, play: boolean, source: QueueSource = PARTY_SOURCE): Promise<void> {
    canonical = null;
    usePlayer.setState({ queue: tracks.map((t, i) => asEntry(t, tiers[i] ?? 'user', source)) });
    return startAt(index, { startSec, autoplay: play });
  },
  play(): void {
    const audio = getAudio();
    if (audio?.paused) void audio.play().catch((e: unknown) => playRefused('party play()', e));
  },
  pause(): void {
    const audio = getAudio();
    if (audio && !audio.paused) {
      cancelCrossfade();
      audio.pause();
    }
  },
  seekTo(seconds: number): void {
    const audio = getAudio();
    if (!audio) return;
    cancelCrossfade();
    audio.currentTime = Math.max(0, seconds);
    updatePositionState();
  },
  /** The playback speed, for nudging a guest back into step without a seek; 1 is normal. */
  setRate(rate: number): void {
    const audio = getAudio();
    if (audio && Math.abs(audio.playbackRate - rate) > 0.001) audio.playbackRate = rate;
  },
  /** Replaces everything after the playing track; the playing track is left alone. */
  setUpcoming(tracks: Track[], tiers: ('user' | 'autoplay')[]): void {
    const { queue, index } = usePlayer.getState();
    if (index < 0) return;
    usePlayer.setState({ queue: [...queue.slice(0, index + 1), ...tracks.map((t, i) => asEntry(t, tiers[i] ?? 'user', PARTY_SOURCE))] });
  },
};

