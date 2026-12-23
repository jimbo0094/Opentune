import { Plus, Shuffle } from 'lucide-react';
import { useEffect, useRef, useState } from 'react';
import { Navigate, useParams, useSearchParams } from 'react-router';
import { createAddonPlaylist } from '@/addons/client';
import { PageHeader } from '@/components/PageHeader';
import { PlayIcon } from '@/components/icons/Transport';
import { detailButton } from '@/components/music/DetailHeader';
import { playList, shuffleList } from '@/components/music/play';
import { CircleLockup, SquareLockup, VideoLockup } from '@/components/music/Lockups';
import { EmptyState, LoadError, LoadMoreError, NeedsExtension } from '@/components/music/States';
import { TrackList } from '@/components/music/TrackList';
import { toast } from '@/components/toastStore';
import { isLibrarySection, LIBRARY_SECTIONS } from '@/data/music/library';
import { useAddonPlaylistGroups, useLibrary, useSignedIn, useYouTubeReady } from '@/data/music/queries';
import type { MusicItem } from '@/data/music/types';
import { useSpotifyPlaylists } from '@/data/spotify/queries';
import { useSpotifySignedIn } from '@/extension/useSpotifyAuth';
import { useYtAuth } from '@/extension/useYtAuth';
import { queryClient } from '@/lib/queryClient';
import { PlainSkeleton } from '@/skeletons/PageSkeletons';
import { seeAllGrid, seeAllTracks } from './pageStyles';

/** Asks for the next page when [target] scrolls into view. */
function useLoadMore(onVisible: (() => void) | null) {
  const target = useRef<HTMLDivElement>(null);
  useEffect(() => {
    const node = target.current;
    if (!node || !onVisible) return;
    const observer = new IntersectionObserver((entries) => entries.some((e) => e.isIntersecting) && onVisible(), {
      rootMargin: '600px 0px',
    });
    observer.observe(node);
    return () => observer.disconnect();
  }, [onVisible]);
  return target;
}

/** A library section (prompt §5.3): Recently Played, Artists, Albums, Songs, Made for You, All Playlists. */
export default function LibraryPage() {
  const section = useParams().section ?? '';
  const [searchParams] = useSearchParams();
  const providerParam = (searchParams.get('provider') ?? 'all').trim().toLowerCase();
  const isPlaylistsSection = section === 'playlists';

  const { missing } = useYouTubeReady();
  const auth = useYtAuth();
  const signedIn = useSignedIn();
  const spotifySignedIn = useSpotifySignedIn();
  const library = useLibrary(isLibrarySection(section) ? section : 'playlists');
  const spotifyPlaylists = useSpotifyPlaylists();
  const addonGroups = useAddonPlaylistGroups();

  const [filter, setFilter] = useState('');
  const [creating, setCreating] = useState(false);
  const [newTitle, setNewTitle] = useState('');
  const [savingNew, setSavingNew] = useState(false);

  const loadMore = useLoadMore(
    (!isPlaylistsSection || providerParam === 'all' || providerParam === 'youtube') &&
      library.hasNextPage &&
      !library.isFetchingNextPage &&
      !library.isFetchNextPageError
      ? () => void library.fetchNextPage()
      : null,
  );

  if (!isLibrarySection(section)) return <Navigate to="/home" replace />;

  const selectedAddonGroup =
    isPlaylistsSection && providerParam !== 'all'
      ? (addonGroups.data ?? []).find((g) => g.addonId.toLowerCase() === providerParam) ?? null
      : null;

  const title = !isPlaylistsSection
    ? LIBRARY_SECTIONS[section].title
    : selectedAddonGroup
      ? `${selectedAddonGroup.addonName} Playlists`
      : providerParam === 'spotify'
        ? 'Spotify Playlists'
        : 'All Playlists';

  const hasAnyNonYtPlaylists =
    isPlaylistsSection &&
    (spotifySignedIn || (addonGroups.data ?? []).some((g) => g.signedIn || g.playlists.length > 0));

  if (missing && !isPlaylistsSection) return <NeedsExtension what="your library" />;
  if (auth.state === 'ready' && !signedIn && !isPlaylistsSection) {
    return (
      <>
        <PageHeader title={title} />
        <EmptyState
          title="Sign in to see your library"
          detail="Connect a music add-on in Cloud settings to see your library."
        />
      </>
    );
  }

  // Build unified playlist grid when section === 'playlists' (Protocol v2 add-ons + legacy Spotify fallback)
  const hasSpotifyAddon = (addonGroups.data ?? []).some((g) => g.addonId.toLowerCase() === 'spotify');
  const spotifyGrid: MusicItem[] =
    spotifySignedIn && !hasSpotifyAddon
      ? (spotifyPlaylists.data ?? []).map((p) => ({
          kind: 'spotify-playlist' as const,
          id: p.id,
          title: p.name,
          subtitle: p.owner ?? 'Spotify',
          artists: [],
          album: null,
          thumbnail: p.imageUrl ?? null,
          wide: false,
          durationSec: null,
          explicit: false,
        }))
      : [];
  const addonGridAll: MusicItem[] = (addonGroups.data ?? []).flatMap((g) => g.playlists);

  let allGrid: MusicItem[];
  if (isPlaylistsSection) {
    if (selectedAddonGroup) {
      allGrid = selectedAddonGroup.playlists;
    } else if (providerParam === 'spotify') {
      allGrid = spotifyGrid;
    } else {
      // "all": combine all add-on playlists (+ legacy Spotify if no Spotify add-on), deduplicated by id
      const seen = new Set<string>();
      allGrid = [];
      for (const item of [...addonGridAll, ...spotifyGrid]) {
        if (seen.has(item.id)) continue;
        seen.add(item.id);
        allGrid.push(item);
      }
    }
  } else {
    allGrid = library.data?.pages.flatMap((page) => page.data.grid) ?? [];
  }

  const allTracks = isPlaylistsSection ? [] : (library.data?.pages.flatMap((page) => page.data.tracks) ?? []);

  const stillLoading = isPlaylistsSection
    ? (!addonGroups.data && addonGroups.isFetching) ||
      (providerParam === 'spotify' && !hasSpotifyAddon && spotifySignedIn && !spotifyPlaylists.data && spotifyPlaylists.isFetching)
    : !library.data;

  if (!isPlaylistsSection && library.isError && !library.data) {
    return <LoadError error={library.error} onRetry={() => void library.refetch()} />;
  }
  if (stillLoading) return <PlainSkeleton />;

  // Narrows what has loaded so far, by name, artist or album.
  const needle = filter.trim().toLowerCase();
  const matches = (...texts: (string | null | undefined)[]) => !needle || texts.some((t) => t?.toLowerCase().includes(needle));
  const grid = allGrid.filter((i) => matches(i.title, i.subtitle));
  const tracks = allTracks.filter((t) => matches(t.title, t.album?.name, ...t.artists.map((a) => a.name)));
  const source = { title, type: 'library' as const, id: section };

  const canCreateAddonPlaylist = Boolean(selectedAddonGroup?.canWrite && selectedAddonGroup?.signedIn);

  const handleCreateAddonPlaylist = async () => {
    if (!selectedAddonGroup || !newTitle.trim()) return;
    const titleText = newTitle.trim();
    setSavingNew(true);
    try {
      const createdId = await createAddonPlaylist(selectedAddonGroup.addonId, titleText);
      setNewTitle('');
      setCreating(false);
      toast(`Created playlist on ${selectedAddonGroup.addonName}`);
      if (createdId) {
        const optimistic: MusicItem = {
          kind: 'playlist',
          id: createdId,
          title: titleText,
          subtitle: selectedAddonGroup.addonName,
          artists: [],
          album: null,
          thumbnail: null,
          wide: false,
          durationSec: null,
          explicit: false,
        };
        queryClient.setQueriesData<Array<{ addonId: string; playlists: MusicItem[] }>>(
          { queryKey: ['addon', 'library', 'playlist-groups'] },
          (prev) =>
            prev?.map((g) =>
              g.addonId.toLowerCase() === selectedAddonGroup.addonId.toLowerCase() &&
              !g.playlists.some((p) => p.id === createdId)
                ? { ...g, playlists: [optimistic, ...g.playlists] }
                : g,
            ),
        );
      }
      void queryClient.invalidateQueries({ queryKey: ['addon', 'library', 'playlist-groups'] });
      void queryClient.invalidateQueries({ queryKey: ['addon', 'playlist-options'] });
    } catch (err) {
      toast(err instanceof Error ? err.message : `Couldn’t create playlist on ${selectedAddonGroup.addonName}`);
    } finally {
      setSavingNew(false);
    }
  };

  return (
    <>
      <PageHeader title={title} />
      {(allGrid.length > 0 || allTracks.length > 0 || canCreateAddonPlaylist) && (
        <div className="mx-(--body-gutter) mt-4 flex flex-wrap items-center gap-3.5">
          {allTracks.length > 0 && (
            <>
              <button className={detailButton.circle} aria-label="Shuffle" onClick={() => shuffleList(tracks, { source })} disabled={!tracks.length}>
                <Shuffle size={18} strokeWidth={2.2} />
              </button>
              <button className={detailButton.pill} onClick={() => playList(tracks, 0, { source })} disabled={!tracks.length}>
                <PlayIcon size={18} />
                <span>Play</span>
              </button>
            </>
          )}
          {canCreateAddonPlaylist && !creating && (
            <button
              type="button"
              className={detailButton.pill}
              onClick={() => setCreating(true)}
            >
              <Plus size={16} />
              <span>New Playlist</span>
            </button>
          )}
          {canCreateAddonPlaylist && creating && (
            <form
              className="flex flex-wrap items-center gap-2"
              onSubmit={(e) => {
                e.preventDefault();
                void handleCreateAddonPlaylist();
              }}
            >
              <input
                type="text"
                autoFocus
                placeholder="Playlist name"
                value={newTitle}
                onChange={(e) => setNewTitle(e.currentTarget.value)}
                className="h-9 w-[min(220px,60vw)] rounded-pill border border-search-border bg-page px-3.5 type-body text-primary placeholder:text-tertiary"
              />
              <button type="submit" className={detailButton.pill} disabled={savingNew || !newTitle.trim()}>
                {savingNew ? 'Creating…' : 'Create'}
              </button>
              <button
                type="button"
                className="rounded-pill bg-quaternary px-3.5 py-2 type-callout-emphasized text-primary hover:bg-quinary"
                onClick={() => {
                  setCreating(false);
                  setNewTitle('');
                }}
              >
                Cancel
              </button>
            </form>
          )}
          {(allGrid.length > 0 || allTracks.length > 0) && (
            <input
              type="search"
              className="ms-auto h-9 w-[min(260px,100%)] rounded-pill border border-search-border bg-page px-3.5 type-body text-primary placeholder:text-tertiary max-sm:ms-0 max-sm:w-full"
              placeholder={`Filter ${title}`}
              aria-label={`Filter ${title}`}
              value={filter}
              onChange={(e) => setFilter(e.target.value)}
            />
          )}
        </div>
      )}
      {!allGrid.length && !allTracks.length && <EmptyState title="Nothing here yet" />}
      {needle && !grid.length && !tracks.length && (
        <EmptyState title="No Matches" detail={`Nothing loaded so far matches “${filter.trim()}”.`} />
      )}
      {grid.length > 0 && (
        <ul className={seeAllGrid} data-wide={grid.every((i) => i.wide) || undefined}>
          {grid.map((item, i) => (
            <li key={`${item.id}-${i}`}>
              {item.kind === 'artist' ? (
                <CircleLockup item={item} />
              ) : item.wide ? (
                <VideoLockup item={item} />
              ) : (
                <SquareLockup item={item} />
              )}
            </li>
          ))}
        </ul>
      )}
      {tracks.length > 0 && (
        <div className={seeAllTracks}>
          <TrackList
            tracks={tracks}
            variant="playlist"
            source={source}
            onNearEnd={
              library.hasNextPage && !library.isFetchingNextPage && !library.isFetchNextPageError
                ? () => void library.fetchNextPage()
                : undefined
            }
          />
        </div>
      )}
      {allGrid.length > 0 && <div ref={loadMore} aria-hidden="true" />}
      {library.isFetchNextPageError && <LoadMoreError onRetry={() => void library.fetchNextPage()} />}
    </>
  );
}
