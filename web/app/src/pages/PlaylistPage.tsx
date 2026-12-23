import { useCallback, useEffect, useMemo, useState } from 'react';
import { useNavigate, useParams } from 'react-router';
import {
  deleteAddonPlaylist,
  getAddonPlaylistCapabilities,
  removeTrackFromAddonPlaylist,
  useAddons,
} from '@/addons/client';
import { useCloud } from '@/cloud/store';
import { DetailHeader } from '@/components/music/DetailHeader';
import { FindInList, findInList } from '@/components/music/FindInList';
import { playList, queueList, shuffleList } from '@/components/music/play';
import { LoadError, LoadMoreError, NeedsExtension } from '@/components/music/States';
import { TrackList } from '@/components/music/TrackList';
import { toast } from '@/components/toastStore';
import { isAddonItemId, parseAddonItemId } from '@opentune/shared/addons';
import { usePlaylist, useYouTubeReady } from '@/data/music/queries';
import type { Track } from '@/data/music/types';
import { queryClient } from '@/lib/queryClient';
import { useArtworkColor } from '@/lib/artworkColor';
import { usePageTint } from '@/lib/usePageTint';
import { PlaylistSkeleton } from '@/skeletons/PageSkeletons';
import { detailFooter } from './pageStyles';

/** A playlist (report §14): header, then the artwork track list, loading on as you scroll. */
export default function PlaylistPage() {
  const id = decodeURIComponent(useParams().id ?? '');
  const navigate = useNavigate();
  const { missing } = useYouTubeReady();
  const playlist = usePlaylist(id);
  const addonSources = useAddons((s) => s.sources);
  const addonAuth = useCloud((s) => s.vault.addon_auth);
  const header = playlist.data?.pages[0]?.header ?? null;
  usePageTint(useArtworkColor(header?.thumbnail));

  const { hasNextPage, isFetchingNextPage, isFetchNextPageError, fetchNextPage } = playlist;
  const onNearEnd = useCallback(() => {
    if (hasNextPage && !isFetchingNextPage && !isFetchNextPageError) void fetchNextPage();
  }, [hasNextPage, isFetchingNextPage, isFetchNextPageError, fetchNextPage]);

  // Search within the playlist: while there's a query, the rest of a long playlist is loaded so
  // the search covers every song, not only the pages scrolled to so far.
  const [query, setQuery] = useState('');
  const searching = query.trim().length > 0;
  useEffect(() => {
    if (searching) onNearEnd();
  }, [searching, onNearEnd, playlist.data?.pages.length]);
  const tracks = useMemo(() => playlist.data?.pages.flatMap((page) => page.tracks) ?? [], [playlist.data]);
  const shown = useMemo(() => findInList(tracks, query), [tracks, query]);
  const moreComing = !!hasNextPage && !isFetchNextPageError;

  const parsedAddon = parseAddonItemId(id);
  const addonCaps = useMemo(
    () => (parsedAddon ? getAddonPlaylistCapabilities(id) : null),
    [parsedAddon, id, addonSources, addonAuth],
  );
  const isSystemAddonPlaylist = Boolean(
    parsedAddon?.nativeId.includes('system-playlists') ||
      parsedAddon?.nativeId === 'likes' ||
      parsedAddon?.nativeId === 'liked',
  );
  const canDeleteAddon = Boolean(addonCaps?.canWrite && addonCaps?.signedIn && !isSystemAddonPlaylist);
  const canEditAddonTracks = Boolean(addonCaps?.canAdd && addonCaps?.signedIn);

  const handleRemoveTrack = useCallback(
    async (track: Track) => {
      if (!canEditAddonTracks) return;
      try {
        await removeTrackFromAddonPlaylist(id, track.videoId);
        toast(`Removed “${track.title}”`);
        queryClient.setQueryData<{ pages: Array<{ header: unknown; tracks: Track[] }>; pageParams: unknown[] }>(
          ['music', 'playlist', id],
          (prev) =>
            prev
              ? {
                  ...prev,
                  pages: prev.pages.map((page) => ({
                    ...page,
                    tracks: page.tracks.filter((t) => t.videoId !== track.videoId),
                  })),
                }
              : prev,
        );
        void queryClient.invalidateQueries({ queryKey: ['music', 'playlist', id] });
        void queryClient.invalidateQueries({ queryKey: ['addon', 'library', 'playlist-groups'] });
      } catch (err) {
        toast(err instanceof Error ? err.message : 'Couldn’t remove track from playlist');
      }
    },
    [canEditAddonTracks, id],
  );

  const handleDeletePlaylist = useCallback(async () => {
    if (!canDeleteAddon || !header) return;
    if (!window.confirm(`Delete playlist “${header.title}” from ${addonCaps?.addonName || 'this add-on'}?`)) return;
    try {
      await deleteAddonPlaylist(id);
      toast(`Deleted “${header.title}”`);
      queryClient.setQueriesData<Array<{ addonId: string; playlists: Array<{ id: string }> }>>(
        { queryKey: ['addon', 'library', 'playlist-groups'] },
        (prev) => prev?.map((g) => ({ ...g, playlists: g.playlists.filter((p) => p.id !== id) })),
      );
      void queryClient.invalidateQueries({ queryKey: ['addon', 'library', 'playlist-groups'] });
      void queryClient.invalidateQueries({ queryKey: ['addon', 'playlist-options'] });
      void queryClient.removeQueries({ queryKey: ['music', 'playlist', id] });
      void navigate(
        parsedAddon ? `/library/playlists?provider=${encodeURIComponent(parsedAddon.addonId)}` : '/library/playlists',
      );
    } catch (err) {
      toast(err instanceof Error ? err.message : 'Couldn’t delete playlist');
    }
  }, [addonCaps?.addonName, canDeleteAddon, header, id, navigate, parsedAddon]);

  if (missing && !isAddonItemId(id)) return <NeedsExtension />;
  if (playlist.isError && !playlist.data) return <LoadError error={playlist.error} onRetry={() => void playlist.refetch()} />;
  if (!playlist.data || !header) return <PlaylistSkeleton />;

  const context = { source: { title: header.title, type: 'playlist' as const, id } };
  return (
    <>
      <DetailHeader
        info={header}
        canPlay={tracks.length > 0}
        onPlay={() => playList(tracks, 0, context)}
        onShuffle={() => shuffleList(tracks, context)}
        onQueue={(next) => queueList(tracks, context, next)}
        shareUrl={isAddonItemId(id) ? undefined : `https://music.youtube.com/playlist?list=${encodeURIComponent(id.replace(/^VL/, ''))}`}
        onDelete={canDeleteAddon ? () => void handleDeletePlaylist() : undefined}
      />
      {tracks.length > 0 && (
        <div className="mx-(--body-gutter) mb-3 flex items-center justify-between gap-4">
          <p className="min-w-0 truncate type-callout text-secondary" aria-live="polite">
            {searching &&
              (shown.length
                ? `${shown.length} of ${tracks.length} songs${moreComing ? ', searching the rest…' : ''}`
                : moreComing
                  ? 'Searching the rest of the playlist…'
                  : `No songs match “${query.trim()}”`)}
          </p>
          <FindInList query={query} onQuery={setQuery} label="Find in playlist" />
        </div>
      )}
      <TrackList
        tracks={shown}
        queue={tracks}
        variant="playlist"
        onNearEnd={searching ? undefined : onNearEnd}
        source={context.source}
        onRemoveTrack={canEditAddonTracks ? (track) => void handleRemoveTrack(track) : undefined}
      />
      {isFetchingNextPage && <div className="flex justify-center py-5 type-callout text-secondary">Loading more songs…</div>}
      {playlist.isFetchNextPageError && <LoadMoreError onRetry={() => void fetchNextPage()} />}
      <footer className={detailFooter}>
        <p>{header.meta}</p>
      </footer>
    </>
  );
}
