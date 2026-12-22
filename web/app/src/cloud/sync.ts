import { create } from 'zustand';
import type { Track } from '@/data/music/types';
import { useAppearance } from '@/state/appearance';
import { useLyricsSettings } from '@/lyrics/settings';
import {
  getLocalPlaybackResumeSnapshot,
  restoreCloudPlaybackSession,
  usePlayer,
} from '@/state/player';
import { cloudApi } from './api';
import { isCloudAuthenticated, useCloud } from './store';
import type {
  CloudPlayRecord,
  CloudSmartPlaylist,
  CloudSmartRules,
  CloudSongRef,
  CloudSyncHistoryEntry,
  CloudSyncLikedEntry,
} from './types';

const CURSOR_KEY = 'neptune:cloud-sync-cursor';

function loadCursor(): number {
  try {
    const n = Number(localStorage.getItem(CURSOR_KEY) ?? '0');
    return Number.isFinite(n) && n >= 0 ? n : 0;
  } catch {
    return 0;
  }
}

function saveCursor(cursor: number): void {
  try {
    localStorage.setItem(CURSOR_KEY, String(cursor));
  } catch {
    /* ignore */
  }
}

export interface CloudSyncState {
  cursor: number;
  syncing: boolean;
  lastSyncedAt: number | null;
  error: string | null;
  liked: CloudSyncLikedEntry[];
  history: CloudSyncHistoryEntry[];
  smartPlaylists: CloudSmartPlaylist[];

  syncNow: (fullSnapshot?: boolean) => Promise<void>;
  pullDelta: () => Promise<void>;
  recordLiked: (track: Track, liked: boolean) => Promise<void>;
  recordHistory: (track: Track, listenedMs: number) => Promise<void>;
  saveSmartPlaylist: (input: { id?: string; name: string; rules: CloudSmartRules }) => Promise<void>;
  deleteSmartPlaylist: (id: string) => Promise<void>;
  pushSettingsNow: () => Promise<void>;
  pushLastPlaybackNow: () => Promise<void>;
  reset: () => void;
}

let applyingRemoteSettings = false;

function applyRemoteSettings(entries: Array<{ section: string; payload: Record<string, unknown> }>): void {
  if (!entries.length) return;
  applyingRemoteSettings = true;
  try {
    for (const entry of entries) {
      if (entry.section === 'playback') {
        const p = entry.payload;
        const player = usePlayer.getState();
        if (typeof p.autoplay === 'boolean' && p.autoplay !== player.autoplay) player.setAutoplay(p.autoplay);
        if (typeof p.recommender === 'string' && p.recommender.trim() && p.recommender !== player.recommender) {
          player.setRecommender(p.recommender.trim());
        }
        if (typeof p.crossfadeSeconds === 'number' && p.crossfadeSeconds !== player.crossfadeSec) {
          player.setCrossfade(p.crossfadeSeconds);
        }
        if (typeof p.loudnessNormalization === 'boolean' && p.loudnessNormalization !== player.normalize) {
          player.setNormalize(p.loudnessNormalization);
        }
        if (typeof p.automix === 'boolean' && p.automix !== player.automix) {
          player.setAutomix(p.automix);
        }
        if (typeof p.automixSeconds === 'number' && p.automixSeconds !== player.automixSeconds) {
          player.setAutomixSeconds(p.automixSeconds);
        }
        if ((p.tempoMatch === 'off' || p.tempoMatch === 'gentle' || p.tempoMatch === 'full') && p.tempoMatch !== player.tempoMatch) {
          player.setTempoMatch(p.tempoMatch);
        }
        if (typeof p.automixAlwaysMix === 'boolean' && p.automixAlwaysMix !== player.automixAlwaysMix) {
          player.setAutomixAlwaysMix(p.automixAlwaysMix);
        }
        if (typeof p.gaplessAlbums === 'boolean' && p.gaplessAlbums !== player.gaplessAlbums) {
          player.setGaplessAlbums(p.gaplessAlbums);
        }
        if (typeof p.transportFade === 'boolean' && p.transportFade !== player.transportFade) {
          player.setTransportFade(p.transportFade);
        }
        if (typeof p.transportFadeMs === 'number' && p.transportFadeMs !== player.transportFadeMs) {
          player.setTransportFadeMs(p.transportFadeMs);
        }
      } else if (entry.section === 'theme') {
        const t = entry.payload;
        const app = useAppearance.getState();
        const patch: Partial<{ mode: 'light' | 'dark' | 'system'; motion: boolean }> = {};
        if ((t.mode === 'light' || t.mode === 'dark' || t.mode === 'system') && app.mode !== t.mode) {
          patch.mode = t.mode;
        }
        if (typeof t.motion === 'boolean' && app.motion !== t.motion) {
          patch.motion = t.motion;
        }
        if (Object.keys(patch).length > 0) app.update(patch);
      } else if (entry.section === 'lyrics') {
        const l = entry.payload;
        useLyricsSettings.getState().applyRemote({
          order: Array.isArray(l.order) ? (l.order as string[]) : undefined,
          disabled: Array.isArray(l.disabled) ? (l.disabled as string[]) : undefined,
          preferWordSynced: typeof l.preferWordSynced === 'boolean' ? l.preferWordSynced : undefined,
          preferSyllables: typeof l.preferSyllables === 'boolean' ? l.preferSyllables : undefined,
          paxsenixKey: typeof l.paxsenixKey === 'string' ? l.paxsenixKey : undefined,
        });
      } else if (entry.section === 'last_playback') {
        const lp = entry.payload;
        const myDeviceId = useCloud.getState().deviceId;
        if (typeof lp.deviceId === 'string' && lp.deviceId === myDeviceId) continue;
        if (Array.isArray(lp.tracks) && typeof lp.index === 'number') {
          restoreCloudPlaybackSession({
            tracks: lp.tracks as Track[],
            index: lp.index,
            positionSec: typeof lp.positionSec === 'number' ? lp.positionSec : 0,
            updatedAt: typeof lp.updatedAt === 'number' ? lp.updatedAt : Date.now(),
          });
        }
      }
    }
  } finally {
    applyingRemoteSettings = false;
  }
}

function toSongRef(track: Track): CloudSongRef {
  return {
    videoId: track.videoId,
    title: track.title,
    artist: track.artists.map((a) => a.name).join(', '),
    thumbnailUrl: track.thumbnail ?? null,
    albumName: track.album?.name ?? null,
    explicit: track.explicit ?? false,
  };
}

export const useCloudSync = create<CloudSyncState>((set, get) => ({
  cursor: loadCursor(),
  syncing: false,
  lastSyncedAt: null,
  error: null,
  liked: [],
  history: [],
  smartPlaylists: [],

  syncNow: async (fullSnapshot = false) => {
    if (!isCloudAuthenticated() || get().syncing) return;
    set({ syncing: true, error: null });
    try {
      const needSnapshot = fullSnapshot || get().cursor === 0 || get().lastSyncedAt === null;
      if (needSnapshot) {
        const snap = await cloudApi.getSyncSnapshot();
        saveCursor(snap.cursor);
        applyRemoteSettings(snap.settings);
        set({
          cursor: snap.cursor,
          liked: snap.liked,
          history: snap.history,
          smartPlaylists: snap.smartPlaylists,
          lastSyncedAt: Date.now(),
          syncing: false,
        });
      } else {
        set({ syncing: false });
        await get().pullDelta();
      }
    } catch (err) {
      set({
        syncing: false,
        error: err instanceof Error ? err.message : 'Sync failed',
      });
    }
  },

  pullDelta: async () => {
    if (!isCloudAuthenticated() || get().syncing) return;
    set({ syncing: true, error: null });
    try {
      let since = get().cursor;
      let hasMore = true;
      let likedMap = new Map(get().liked.map((l) => [l.videoId, l]));
      let historyMap = new Map(get().history.map((h) => [h.id, h]));
      let smartMap = new Map(get().smartPlaylists.map((sp) => [sp.id, sp]));
      const settingsToApply: Array<{ section: string; payload: Record<string, unknown> }> = [];

      let guard = 0;
      while (hasMore && guard < 10) {
        guard += 1;
        const delta = await cloudApi.pullSync(since, 500);
        for (const item of delta.liked) {
          if (item.deletedAt) likedMap.delete(item.videoId);
          else likedMap.set(item.videoId, item);
        }
        for (const item of delta.history) {
          if (item.deletedAt) historyMap.delete(item.id);
          else historyMap.set(item.id, item);
        }
        for (const item of delta.smartPlaylists) {
          if (item.deletedAt) smartMap.delete(item.id);
          else smartMap.set(item.id, item);
        }
        for (const item of delta.settings) {
          settingsToApply.push(item);
        }
        since = delta.nextCursor;
        hasMore = delta.hasMore;
      }

      saveCursor(since);
      applyRemoteSettings(settingsToApply);
      set({
        cursor: since,
        liked: Array.from(likedMap.values()),
        history: Array.from(historyMap.values()).sort((a, b) => b.playedAt - a.playedAt),
        smartPlaylists: Array.from(smartMap.values()),
        lastSyncedAt: Date.now(),
        syncing: false,
      });
    } catch (err) {
      set({
        syncing: false,
        error: err instanceof Error ? err.message : 'Sync pull failed',
      });
    }
  },

  recordLiked: async (track, liked) => {
    if (!isCloudAuthenticated()) return;
    const now = Date.now();
    const res = await cloudApi.pushSync({
      liked: [
        {
          videoId: track.videoId,
          song: toSongRef(track),
          likedAt: now,
          updatedAt: now,
          deletedAt: liked ? null : now,
        },
      ],
    });
    saveCursor(res.latestSeq);
    set((s) => ({
      cursor: Math.max(s.cursor, res.latestSeq),
      lastSyncedAt: now,
      liked: liked
        ? [
            ...s.liked.filter((l) => l.videoId !== track.videoId),
            { videoId: track.videoId, song: toSongRef(track), likedAt: now, updatedAt: now },
          ]
        : s.liked.filter((l) => l.videoId !== track.videoId),
    }));
  },

  recordHistory: async (track, listenedMs) => {
    if (track.videoId.startsWith('addon:')) {
      void import('@/addons/client').then(({ reportAddonPlayed }) =>
        reportAddonPlayed(track.videoId, Math.max(0, Math.round(listenedMs / 1000))),
      );
    }
    if (!isCloudAuthenticated()) return;
    const now = Date.now();
    const rec: CloudPlayRecord = {
      videoId: track.videoId,
      title: track.title,
      artist: track.artists.map((a) => a.name).join(', '),
      thumbnailUrl: track.thumbnail ?? null,
      albumName: track.album?.name ?? null,
      playedAt: now,
      listenedMs: Math.max(0, Math.round(listenedMs)),
      fromAccount: true,
    };
    const res = await cloudApi.pushSync({ history: [rec] });
    saveCursor(res.latestSeq);
    set((s) => ({
      cursor: Math.max(s.cursor, res.latestSeq),
      lastSyncedAt: now,
      history: [
        { id: `${rec.videoId}:${rec.playedAt}`, videoId: rec.videoId, playedAt: rec.playedAt, listenedMs: rec.listenedMs, record: rec },
        ...s.history.slice(0, 499),
      ],
    }));
  },

  saveSmartPlaylist: async ({ id, name, rules }) => {
    if (!isCloudAuthenticated()) return;
    const now = Date.now();
    const spId = id ?? `sp-${crypto.randomUUID().slice(0, 12)}`;
    const res = await cloudApi.pushSync({
      smartPlaylists: [
        {
          id: spId,
          name,
          rules,
          createdAt: now,
          updatedAt: now,
          deletedAt: null,
        },
      ],
    });
    saveCursor(res.latestSeq);
    set((s) => ({
      cursor: Math.max(s.cursor, res.latestSeq),
      lastSyncedAt: now,
      smartPlaylists: [
        ...s.smartPlaylists.filter((sp) => sp.id !== spId),
        { id: spId, name, rules, createdAt: now, updatedAt: now },
      ],
    }));
  },

  deleteSmartPlaylist: async (id) => {
    if (!isCloudAuthenticated()) return;
    const now = Date.now();
    const res = await cloudApi.pushSync({
      smartPlaylists: [{ id, updatedAt: now, deletedAt: now }],
    });
    saveCursor(res.latestSeq);
    set((s) => ({
      cursor: Math.max(s.cursor, res.latestSeq),
      lastSyncedAt: now,
      smartPlaylists: s.smartPlaylists.filter((sp) => sp.id !== id),
    }));
  },

  pushSettingsNow: async () => {
    if (!isCloudAuthenticated() || applyingRemoteSettings) return;
    const now = Date.now();
    const player = usePlayer.getState();
    const app = useAppearance.getState();
    const lyrics = useLyricsSettings.getState();
    const res = await cloudApi.pushSync({
      settings: [
        {
          section: 'playback',
          payload: {
            autoplay: player.autoplay,
            recommender: player.recommender,
            crossfadeSeconds: player.crossfadeSec,
            loudnessNormalization: player.normalize,
            automix: player.automix,
            automixSeconds: player.automixSeconds,
            tempoMatch: player.tempoMatch,
            automixAlwaysMix: player.automixAlwaysMix,
            gaplessAlbums: player.gaplessAlbums,
            transportFade: player.transportFade,
            transportFadeMs: player.transportFadeMs,
          },
          updatedAt: now,
        },
        {
          section: 'theme',
          payload: {
            mode: app.mode,
            motion: app.motion,
          },
          updatedAt: now,
        },
        {
          section: 'lyrics',
          payload: {
            order: lyrics.order,
            disabled: lyrics.disabled,
            preferWordSynced: lyrics.preferSyllables,
            paxsenixKey: lyrics.paxsenixKey,
          },
          updatedAt: now,
        },
      ],
    });
    saveCursor(res.latestSeq);
    set((s) => ({ cursor: Math.max(s.cursor, res.latestSeq), lastSyncedAt: now }));
  },

  pushLastPlaybackNow: async () => {
    if (!isCloudAuthenticated() || applyingRemoteSettings) return;
    const snap = getLocalPlaybackResumeSnapshot();
    if (!snap) return;
    const now = snap.updatedAt;
    const res = await cloudApi.pushSync({
      settings: [
        {
          section: 'last_playback',
          payload: {
            deviceId: useCloud.getState().deviceId,
            tracks: snap.tracks,
            index: snap.index,
            positionSec: snap.positionSec,
            updatedAt: now,
          },
          updatedAt: now,
        },
      ],
    });
    saveCursor(res.latestSeq);
    set((s) => ({ cursor: Math.max(s.cursor, res.latestSeq), lastSyncedAt: now }));
  },

  reset: () => {
    saveCursor(0);
    set({ cursor: 0, syncing: false, lastSyncedAt: null, error: null, liked: [], history: [], smartPlaylists: [] });
  },
}));

const HISTORY_MIN_LISTEN_MS = 12_000;
const LAST_PLAYBACK_CHECKPOINT_SEC = 20;

/**
 * Starts background real-time cloud sync subscriptions (track plays, resume state & settings changes).
 * Only records a song to server history after 12 seconds of active listening.
 * Returns a cleanup function suitable for useEffect in AppShell.
 */
export function startCloudSyncLifecycle(): () => void {
  let settingsTimer: ReturnType<typeof setTimeout> | undefined;
  let resumeTimer: ReturnType<typeof setTimeout> | undefined;
  let activeTrackKey = '';
  let activeListenedMs = 0;
  let activeLogged = false;
  let resumeTicks = 0;
  let localPlaybackDirty = false;

  const scheduleSettingsPush = () => {
    if (!isCloudAuthenticated() || applyingRemoteSettings) return;
    clearTimeout(settingsTimer);
    settingsTimer = setTimeout(() => {
      void useCloudSync.getState().pushSettingsNow().catch(() => undefined);
    }, 2000);
  };

  const scheduleResumePush = (delayMs = 2500) => {
    if (!isCloudAuthenticated() || applyingRemoteSettings) return;
    localPlaybackDirty = true;
    clearTimeout(resumeTimer);
    resumeTimer = setTimeout(() => {
      localPlaybackDirty = false;
      void useCloudSync.getState().pushLastPlaybackNow().catch(() => undefined);
    }, delayMs);
  };

  const resetActiveTrack = (nextKey: string) => {
    activeTrackKey = nextKey;
    activeListenedMs = 0;
    activeLogged = false;
  };

  // Accumulate active listening time once per second while locally playing
  const listenTimer = setInterval(() => {
    if (!isCloudAuthenticated()) return;
    const state = usePlayer.getState();
    if (state.status !== 'playing' || !state.nowPlaying) return;
    const key = `${state.index}:${state.nowPlaying.videoId}`;
    if (key !== activeTrackKey) {
      resetActiveTrack(key);
    }

    resumeTicks += 1;
    if (resumeTicks >= LAST_PLAYBACK_CHECKPOINT_SEC) {
      resumeTicks = 0;
      localPlaybackDirty = false;
      void useCloudSync.getState().pushLastPlaybackNow().catch(() => undefined);
    }

    if (activeLogged) return;

    activeListenedMs += 1000;
    const durationMs = Math.round((state.nowPlaying.durationSec || 0) * 1000);
    const thresholdMs =
      durationMs > 0 && durationMs < HISTORY_MIN_LISTEN_MS
        ? Math.max(3000, Math.round(durationMs * 0.8))
        : HISTORY_MIN_LISTEN_MS;

    if (activeListenedMs >= thresholdMs) {
      activeLogged = true;
      const entry = state.queue[state.index];
      if (entry?.track) {
        void useCloudSync
          .getState()
          .recordHistory(entry.track, Math.max(activeListenedMs, durationMs || activeListenedMs))
          .catch(() => undefined);
      }
    }
  }, 1000);

  const unsubCloud = useCloud.subscribe((state, prev) => {
    const authed = Boolean(state.serverUrl && (state.accessToken || state.refreshToken) && state.user);
    const wasAuthed = Boolean(prev.serverUrl && (prev.accessToken || prev.refreshToken) && prev.user);
    if (authed && !wasAuthed) {
      void useCloudSync.getState().syncNow(true);
    } else if (!authed && wasAuthed) {
      useCloudSync.getState().reset();
    }
  });

  const unsubPlayer = usePlayer.subscribe((state, prev) => {
    if (
      state.autoplay !== prev.autoplay ||
      state.recommender !== prev.recommender ||
      state.crossfadeSec !== prev.crossfadeSec ||
      state.normalize !== prev.normalize ||
      state.automix !== prev.automix ||
      state.automixSeconds !== prev.automixSeconds ||
      state.tempoMatch !== prev.tempoMatch ||
      state.automixAlwaysMix !== prev.automixAlwaysMix ||
      state.gaplessAlbums !== prev.gaplessAlbums ||
      state.transportFade !== prev.transportFade ||
      state.transportFadeMs !== prev.transportFadeMs
    ) {
      scheduleSettingsPush();
    }
    const nextKey = state.nowPlaying ? `${state.index}:${state.nowPlaying.videoId}` : '';
    if (nextKey !== activeTrackKey) {
      resetActiveTrack(nextKey);
    }
    // Persist cross-device resume state when a track starts playing or pauses after local playback
    if (!applyingRemoteSettings && state.nowPlaying) {
      const startedPlaying = state.status === 'playing' && (prev.status !== 'playing' || state.nowPlaying.videoId !== prev.nowPlaying?.videoId);
      const pausedFromPlay = state.status === 'paused' && prev.status === 'playing';
      if (startedPlaying || pausedFromPlay) {
        resumeTicks = 0;
        scheduleResumePush(pausedFromPlay ? 600 : 2500);
      }
    }
  });

  const unsubAppearance = useAppearance.subscribe((state, prev) => {
    if (state.mode !== prev.mode || state.motion !== prev.motion) {
      scheduleSettingsPush();
    }
  });

  const unsubLyrics = useLyricsSettings.subscribe((state, prev) => {
    if (
      state.order.join(',') !== prev.order.join(',') ||
      state.disabled.join(',') !== prev.disabled.join(',') ||
      state.preferSyllables !== prev.preferSyllables ||
      state.paxsenixKey !== prev.paxsenixKey
    ) {
      scheduleSettingsPush();
    }
  });

  const flushResumeOnLeave = () => {
    if (!isCloudAuthenticated()) return;
    const state = usePlayer.getState();
    if (state.status === 'playing' || localPlaybackDirty) {
      localPlaybackDirty = false;
      void useCloudSync.getState().pushLastPlaybackNow().catch(() => undefined);
    }
  };
  const onVisibility = () => {
    if (typeof document !== 'undefined' && document.visibilityState === 'hidden') {
      flushResumeOnLeave();
    }
  };

  if (typeof window !== 'undefined') {
    window.addEventListener('pagehide', flushResumeOnLeave);
  }
  if (typeof document !== 'undefined') {
    document.addEventListener('visibilitychange', onVisibility);
  }

  if (isCloudAuthenticated()) {
    void useCloudSync.getState().syncNow(true);
  }

  return () => {
    clearTimeout(settingsTimer);
    clearTimeout(resumeTimer);
    clearInterval(listenTimer);
    unsubCloud();
    unsubPlayer();
    unsubAppearance();
    unsubLyrics();
    if (typeof window !== 'undefined') {
      window.removeEventListener('pagehide', flushResumeOnLeave);
    }
    if (typeof document !== 'undefined') {
      document.removeEventListener('visibilitychange', onVisibility);
    }
  };
}
