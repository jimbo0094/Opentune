import {
  infiniteQueryOptions,
  queryOptions,
  useInfiniteQuery,
  useMutation,
  useQuery,
  type InfiniteData,
} from '@tanstack/react-query';
import { useEffect, useState } from 'react';
import type { DetectedExtension } from '@opentune/shared/bridge';
import { isAddonItemId, parseAddonItemId } from '@opentune/shared/addons';
import {
  addTrackToAddonPlaylist,
  createAddonPlaylist,
  fetchAddonAlbum,
  fetchAddonArtist,
  fetchAddonLibraryPlaylists,
  fetchAddonPlaylist,
  fetchAddonPlaylistGroups,
  setAddonTrackLiked,
  useAddons,
} from '@/addons/client';
import { sortByPlaylistOrder, useAddonPlaylistOrder } from '@/addons/playlistOrder';
import { useCloud } from '@/cloud/store';
import { extensionQueryKey, useExtension } from '@/extension/useExtension';
import { useYtAuth, ytAuthSnapshot } from '@/extension/useYtAuth';
import { toast } from '@/components/toastStore';
import { queryClient } from '@/lib/queryClient';
import { readSwrCache, writeSwrCache } from '@/lib/swrCache';
import {
  addToPlaylist,
  createPlaylist,
  fetchAlbum,
  fetchArtist,
  fetchBrowse,
  fetchCategories,
  fetchExplore,
  fetchHome,
  fetchLibrary,
  fetchLibraryPlaylists,
  fetchLikeStatus,
  fetchPlaylist,
  fetchPlaylistOptions,
  fetchSearch,
  fetchSuggestions,
  setArtistSubscribed,
  setListSaved,
  setTrackLiked,
  type LikeStatus,
  type Paged,
} from './api';
import { isLibrarySection, LIKED_MUSIC_PLAYLIST, type LibrarySection } from './library';
import type { AlbumPage, ArtistPage, BrowseLink, BrowsePage, HeaderInfo, PlaylistPage, Shelf, Track } from './types';

// TanStack Query for every browse request (prompt §1: caching, dedupe,
// retries). YouTube requests need the extension, so every query waits for it;
// pages render their install prompt instead when it's missing.

const STALE = 10 * 60_000;

export const albumQuery = (id: string) =>
  queryOptions({
    queryKey: ['music', 'album', id],
    queryFn: () => (isAddonItemId(id) ? fetchAddonAlbum(id) : fetchAlbum(id)),
    staleTime: STALE,
  });
export const artistQuery = (id: string) =>
  queryOptions({
    queryKey: ['music', 'artist', id],
    queryFn: () => (isAddonItemId(id) ? fetchAddonArtist(id) : fetchArtist(id)),
    staleTime: STALE,
  });
export const exploreQuery = () =>
  queryOptions({ queryKey: ['music', 'explore'], queryFn: fetchExplore, staleTime: STALE });
export const categoriesQuery = () =>
  queryOptions({ queryKey: ['music', 'categories'], queryFn: fetchCategories, staleTime: 60 * 60_000 });
export const searchQuery = (query: string) =>
  queryOptions({ queryKey: ['music', 'search', query], queryFn: () => fetchSearch(query), staleTime: STALE });
export const browseQuery = (link: BrowseLink) =>
  queryOptions({ queryKey: ['music', 'browse', link.browseId, link.params], queryFn: () => fetchBrowse(link), staleTime: STALE });

type HomePageParam = (() => Promise<Paged<Shelf[]>>) | null;
export const homeQuery = () =>
  infiniteQueryOptions({
    queryKey: ['music', 'home'],
    queryFn: ({ pageParam }: { pageParam: HomePageParam }) => (pageParam ? pageParam() : fetchHome()),
    initialPageParam: null as HomePageParam,
    getNextPageParam: (last) => last.next ?? undefined,
    staleTime: STALE,
  });

interface PlaylistChunk {
  header: PlaylistPage | null;
  tracks: Track[];
  next: (() => Promise<Paged<Track[]>>) | null;
}
type PlaylistPageParam = (() => Promise<Paged<Track[]>>) | null;
export const playlistQuery = (id: string) =>
  infiniteQueryOptions({
    queryKey: ['music', 'playlist', id],
    queryFn: async ({ pageParam }: { pageParam: PlaylistPageParam }): Promise<PlaylistChunk> => {
      if (isAddonItemId(id)) {
        const { header, tracks } = await fetchAddonPlaylist(id);
        return { header: { ...header, id, tracks }, tracks, next: null };
      }
      if (pageParam) {
        const page = await pageParam();
        return { header: null, tracks: page.data, next: page.next };
      }
      const { page, more } = await fetchPlaylist(id);
      return { header: page, tracks: page.tracks, next: more };
    },
    initialPageParam: null as PlaylistPageParam,
    getNextPageParam: (last) => last.next ?? undefined,
    staleTime: STALE,
  });

/** True once the extension has answered; queries wait on it. */
export function useYouTubeReady(): { ready: boolean; missing: boolean } {
  const extension = useExtension();
  return {
    ready: extension.state === 'present' && extension.extension.info.capabilities.includes('yt'),
    missing: extension.state === 'missing',
  };
}

export function useAlbum(id: string) {
  const { ready } = useYouTubeReady();
  return useQuery({ ...albumQuery(id), enabled: isAddonItemId(id) || ready });
}
export function useArtist(id: string) {
  const { ready } = useYouTubeReady();
  return useQuery({ ...artistQuery(id), enabled: isAddonItemId(id) || ready });
}
export function useExplore() {
  const { ready } = useYouTubeReady();
  return useQuery({ ...exploreQuery(), enabled: ready });
}
export function useCategories() {
  const { ready } = useYouTubeReady();
  return useQuery({ ...categoriesQuery(), enabled: ready });
}
export function useSearch(query: string) {
  const { ready } = useYouTubeReady();
  return useQuery({ ...searchQuery(query), enabled: ready && query.trim().length > 0 });
}
export function useBrowse(link: BrowseLink) {
  const { ready } = useYouTubeReady();
  return useQuery({ ...browseQuery(link), enabled: ready });
}
export function useHome() {
  const { ready } = useYouTubeReady();
  return useInfiniteQuery({ ...homeQuery(), enabled: ready });
}
export function usePlaylist(id: string) {
  const { ready } = useYouTubeReady();
  return useInfiniteQuery({ ...playlistQuery(id), enabled: isAddonItemId(id) || ready });
}

/** Typeahead: debounced, and anonymous like the app's (Innertube.searchTypeahead). */
export function useSuggestions(input: string) {
  const { ready } = useYouTubeReady();
  const [debounced, setDebounced] = useState(input);
  useEffect(() => {
    const timer = setTimeout(() => setDebounced(input.trim()), 150);
    return () => clearTimeout(timer);
  }, [input]);
  return useQuery({
    queryKey: ['music', 'suggestions', debounced],
    queryFn: () => fetchSuggestions(debounced),
    enabled: ready && debounced.length > 0,
    staleTime: STALE,
    placeholderData: (previous) => previous,
  });
}

/** Warms the first query of a page, for links' hover/focus prefetch (prompt §3). */
export function prefetchPageData(pathname: string): void {
  const detected = queryClient.getQueryData<DetectedExtension | null>(extensionQueryKey);
  if (!detected?.info.capabilities.includes('yt')) return;
  const [, kind, id] = pathname.split('/');
  if (!id) {
    if (kind === 'home') void queryClient.prefetchInfiniteQuery(homeQuery());
    if (kind === 'new') void queryClient.prefetchQuery(exploreQuery());
    return;
  }
  const decoded = decodeURIComponent(id);
  if (kind === 'album') void queryClient.prefetchQuery(albumQuery(decoded));
  else if (kind === 'artist') void queryClient.prefetchQuery(artistQuery(decoded));
  else if (kind === 'playlist') void queryClient.prefetchInfiniteQuery(playlistQuery(decoded));
  else if (kind === 'library' && isLibrarySection(decoded) && ytAuthSnapshot().signedIn) {
    void queryClient.prefetchInfiniteQuery(libraryQuery(decoded));
  }
}

// ---- Signed in (prompt §5.3) ------------------------------------------------------

/** True when YouTube requests are made as the user (the extension reports a chosen channel). */
export function useSignedIn(): boolean {
  const auth = useYtAuth();
  return auth.state === 'ready' && auth.auth.signedIn;
}

type LibraryPageParam = (() => Promise<Paged<BrowsePage>>) | null;
export const libraryQuery = (section: LibrarySection) =>
  infiniteQueryOptions({
    queryKey: ['music', 'library', section],
    queryFn: async ({ pageParam }: { pageParam: LibraryPageParam }) => {
      if (pageParam) return pageParam();
      if (section !== 'playlists') return fetchLibrary(section);
      const [ytRes, addonPlaylists] = await Promise.all([
        ytAuthSnapshot().signedIn ? fetchLibrary(section).catch(() => null) : Promise.resolve(null),
        fetchAddonLibraryPlaylists().catch(() => []),
      ]);
      if (!ytRes) {
        return {
          data: { title: 'Playlists', shelves: [], grid: addonPlaylists, tracks: [] },
          next: null,
        };
      }
      return {
        ...ytRes,
        data: { ...ytRes.data, grid: [...ytRes.data.grid, ...addonPlaylists] },
      };
    },
    initialPageParam: null as LibraryPageParam,
    getNextPageParam: (last) => last.next ?? undefined,
    staleTime: 2 * 60_000,
  });

export function useLibrary(section: LibrarySection) {
  const signedIn = useSignedIn();
  const hasAddonAuth = useCloud((s) => Object.keys(s.vault.addon_auth?.accounts ?? {}).length > 0);
  return useInfiniteQuery({
    ...libraryQuery(section),
    enabled: signedIn || (section === 'playlists' && hasAddonAuth),
  });
}

/** The sidebar's YouTube Music playlist list. */
export function useLibraryPlaylists() {
  const signedIn = useSignedIn();
  return useQuery({
    queryKey: ['music', 'library', 'sidebar-playlists'],
    queryFn: () => fetchLibraryPlaylists(),
    enabled: signedIn,
    staleTime: 2 * 60_000,
  });
}

/** Per-add-on playlist groups for all enabled Protocol v2 add-ons declaring `playlist_read`. */
export function useAddonPlaylistGroups() {
  const userId = useCloud((s) => s.user?.id ?? 'anon');
  const cacheKey = `opentune:swr:addon-playlists:v1:${userId}`;
  const addonKey = useAddons((s) =>
    s.sources
      .filter((x) => x.enabled && !x.ownerOff && (x.protocolVersion ?? 1) >= 2)
      .map((x) => `${x.url}:${(x.capabilities ?? []).join(',')}`)
      .join('|'),
  );
  const addonAuthKey = useCloud((s) => {
    const accounts = s.vault.addon_auth?.accounts ?? {};
    return `${s.vault.versions.addon_auth ?? 0}:${Object.entries(accounts)
      .map(([k, v]) => `${k}=${v?.token?.slice(-8) ?? ''}`)
      .sort()
      .join(',')}`;
  });
  const playlistOrder = useAddonPlaylistOrder((s) => s.order);
  return useQuery({
    queryKey: ['addon', 'library', 'playlist-groups', addonKey, addonAuthKey],
    queryFn: async () => {
      const groups = await fetchAddonPlaylistGroups(30);
      if (groups.length > 0) writeSwrCache(cacheKey, groups);
      return groups;
    },
    initialData: () => readSwrCache<Awaited<ReturnType<typeof fetchAddonPlaylistGroups>>>(cacheKey),
    initialDataUpdatedAt: 0,
    select: (groups) => sortByPlaylistOrder(groups, (g) => g.addonId, playlistOrder),
    enabled: addonKey.length > 0,
    staleTime: 2 * 60_000,
    refetchInterval: 10 * 60_000,
    refetchOnWindowFocus: true,
    refetchOnReconnect: true,
  });
}

const likeKey = (videoId: string) => ['music', 'like', videoId] as const;

/** How long a menu waits on YouTube before it says so and offers Try Again. */
export const MENU_TIMEOUT_MS = 12_000;

/** [promise], or a rejection with [message] once [ms] pass: a menu must never wait forever. */
export function withTimeout<T>(promise: Promise<T>, ms: number, message: string): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const late = new Promise<never>((_, reject) => {
    timer = setTimeout(() => reject(new Error(message)), ms);
  });
  return Promise.race([promise, late]).finally(() => clearTimeout(timer));
}

/**
 * Whether a song is liked, for the menu's Favorite label. Liking itself needs
 * only the video id, so nothing waits on this: until it answers (or if it
 * doesn't), Favorite reads as not liked yet.
 */
export function useLikeStatus(videoId: string | null) {
  const signedIn = useSignedIn();
  return useQuery({
    queryKey: likeKey(videoId ?? ''),
    queryFn: () => withTimeout(fetchLikeStatus(videoId!), MENU_TIMEOUT_MS, 'YouTube Music didn’t answer'),
    enabled: signedIn && !!videoId && !isAddonItemId(videoId),
    staleTime: 5 * 60_000,
    retry: false,
  });
}

/** Like or unlike, shown at once and put back if the provider refuses. */
export function useSetLiked() {
  return useMutation({
    mutationFn: ({ videoId, liked }: { videoId: string; liked: boolean }) =>
      isAddonItemId(videoId) ? setAddonTrackLiked(videoId, liked) : setTrackLiked(videoId, liked),
    onMutate: async ({ videoId, liked }) => {
      // A status read still on its way would land on top of the new state.
      await queryClient.cancelQueries({ queryKey: likeKey(videoId) });
      const previous = queryClient.getQueryData<LikeStatus>(likeKey(videoId));
      queryClient.setQueryData<LikeStatus>(likeKey(videoId), liked ? 'LIKE' : 'INDIFFERENT');
      return { previous };
    },
    onError: (_error, { videoId, liked }, context) => {
      // Back to what was shown: the known status, or the opposite of what was asked when none was known yet.
      queryClient.setQueryData<LikeStatus>(likeKey(videoId), context?.previous ?? (liked ? 'INDIFFERENT' : 'LIKE'));
      toast(liked ? 'Couldn’t add it to Favorites. Try again.' : 'Couldn’t remove it from Favorites. Try again.');
    },
    onSettled: (_data, error, { videoId, liked }) => {
      if (!error) {
        void import('@/cloud/sync').then(({ useCloudSync }) =>
          import('@/state/player').then(({ usePlayer }) => {
            const p = usePlayer.getState();
            const entry = p.queue.find((e) => e.track.videoId === videoId)?.track;
            const track = entry ?? {
              videoId,
              title: p.nowPlaying?.videoId === videoId ? p.nowPlaying.title : '',
              artists: p.nowPlaying?.videoId === videoId ? [{ name: p.nowPlaying.artist, id: null }] : [],
              album: null,
              durationSec: p.nowPlaying?.videoId === videoId ? p.nowPlaying.durationSec : null,
              explicit: false,
              thumbnail: p.nowPlaying?.videoId === videoId ? (p.nowPlaying.artworkUrl ?? null) : null,
              index: null,
              plays: null,
            };
            return useCloudSync.getState().recordLiked(track, liked).catch(() => undefined);
          }),
        );
      }
      void queryClient.invalidateQueries({ queryKey: ['music', 'library', 'songs'] });
      void queryClient.invalidateQueries({ queryKey: ['music', 'playlist', LIKED_MUSIC_PLAYLIST] });
      void queryClient.invalidateQueries({ queryKey: ['music', 'playlist', `VL${LIKED_MUSIC_PLAYLIST}`] });
    },
  });
}

/** Writes an album's or playlist's "in library" state into whichever cached page shows it. */
function markSaved(playlistId: string, saved: boolean) {
  const apply = <T extends { library: HeaderInfo['library'] }>(page: T | null | undefined): T | null | undefined =>
    page?.library?.playlistId === playlistId ? { ...page, library: { playlistId, saved } } : page;
  queryClient.setQueriesData<AlbumPage>({ queryKey: ['music', 'album'] }, (page) => apply(page) ?? undefined);
  queryClient.setQueriesData<InfiniteData<PlaylistChunk>>({ queryKey: ['music', 'playlist'] }, (data) =>
    data && { ...data, pages: data.pages.map((chunk) => ({ ...chunk, header: apply(chunk.header) ?? null })) },
  );
}

function markSubscribed(channelId: string, subscribed: boolean) {
  queryClient.setQueriesData<ArtistPage>({ queryKey: ['music', 'artist'] }, (page) =>
    page?.subscription?.channelId === channelId ? { ...page, subscription: { channelId, subscribed } } : page,
  );
}

/** Subscribe on an artist page, shown at once and put back if YouTube refuses. */
export function useSetArtistSubscribed() {
  return useMutation({
    mutationFn: ({ channelId, subscribed }: { channelId: string; subscribed: boolean }) => setArtistSubscribed(channelId, subscribed),
    onMutate: ({ channelId, subscribed }) => markSubscribed(channelId, subscribed),
    onError: (_error, { channelId, subscribed }) => markSubscribed(channelId, !subscribed),
    onSettled: () => {
      void queryClient.invalidateQueries({ queryKey: ['music', 'library'] });
    },
  });
}

/** "Add to Library" on an album or playlist header. */
export function useSetListSaved() {
  return useMutation({
    mutationFn: ({ playlistId, saved }: { playlistId: string; saved: boolean }) => setListSaved(playlistId, saved),
    onMutate: ({ playlistId, saved }) => markSaved(playlistId, saved),
    onError: (_error, { playlistId, saved }) => markSaved(playlistId, !saved),
    onSettled: () => {
      void queryClient.invalidateQueries({ queryKey: ['music', 'library'] });
    },
  });
}

/**
 * The account's playlists, for Add to Playlist. One list for every song (what
 * is read doesn't depend on the song), so after the first menu it opens from
 * the cache at once and refreshes behind. Bounded by MENU_TIMEOUT_MS.
 */
export const playlistOptionsKey = ['music', 'playlist-options'] as const;
export function usePlaylistOptions(videoId: string, enabled: boolean, targetAddonId?: string | null) {
  const signedIn = useSignedIn();
  const parsedAddon = parseAddonItemId(videoId);
  const resolvedAddonId = targetAddonId?.trim().toLowerCase() || parsedAddon?.addonId.toLowerCase() || null;
  return useQuery({
    queryKey: resolvedAddonId ? ['addon', 'playlist-options', resolvedAddonId] : playlistOptionsKey,
    queryFn: async () => {
      if (resolvedAddonId) {
        const groups = await fetchAddonPlaylistGroups(50);
        const group = groups.find((g) => g.addonId.toLowerCase() === resolvedAddonId);
        return (group?.playlists ?? [])
          .filter((p) => !p.id.includes('soundcloud:system-playlists:'))
          .map((p) => ({ playlistId: p.id, title: p.title }));
      }
      return withTimeout(fetchPlaylistOptions(videoId), MENU_TIMEOUT_MS, 'Add-on didn’t answer in time');
    },
    enabled: (resolvedAddonId ? true : signedIn) && enabled,
    staleTime: 60_000,
    retry: false,
  });
}

/** A new playlist holding one song, from the Add to Playlist menu. */
export function useCreatePlaylistWith() {
  return useMutation({
    mutationFn: ({
      title,
      videoId,
      targetAddonId,
      hint,
    }: {
      title: string;
      videoId: string;
      targetAddonId?: string | null;
      hint?: { title?: string; artist?: string; duration?: number | null };
    }) => {
      const parsed = parseAddonItemId(videoId);
      const addonId = targetAddonId?.trim().toLowerCase() || parsed?.addonId || null;
      if (addonId) return createAddonPlaylist(addonId, title, [videoId], '', hint);
      return createPlaylist(title, [videoId]);
    },
    onSettled: () => {
      void queryClient.invalidateQueries({ queryKey: playlistOptionsKey });
      void queryClient.invalidateQueries({ queryKey: ['addon', 'playlist-options'] });
      void queryClient.invalidateQueries({ queryKey: ['addon', 'library', 'playlist-groups'] });
      void queryClient.invalidateQueries({ queryKey: ['music', 'library'] });
    },
  });
}

export function useAddToPlaylist() {
  return useMutation({
    mutationFn: ({
      playlistId,
      videoId,
      hint,
    }: {
      playlistId: string;
      videoId: string;
      hint?: { title?: string; artist?: string; duration?: number | null };
    }) =>
      isAddonItemId(playlistId) || isAddonItemId(videoId)
        ? addTrackToAddonPlaylist(playlistId, videoId, hint)
        : addToPlaylist(playlistId, videoId),
    onSettled: (_data, _error, { playlistId }) => {
      void queryClient.invalidateQueries({ queryKey: ['music', 'playlist', playlistId] });
      void queryClient.invalidateQueries({ queryKey: ['music', 'playlist', `VL${playlistId.replace(/^VL/, '')}`] });
      void queryClient.invalidateQueries({ queryKey: ['addon', 'library', 'playlist-groups'] });
    },
  });
}
