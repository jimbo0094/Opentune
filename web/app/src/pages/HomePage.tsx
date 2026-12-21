import { useQuery } from '@tanstack/react-query';
import { useRemoteConfig } from '@/config/remote';
import { syncPublished, useAddons } from '@/addons/client';
import { fetchEnabledAddonHomeShelves, useAddonHomeShelfPrefs } from '@/addons/homeShelves';
import { useCloud } from '@/cloud/store';
import { Clock, RefreshCw, Sparkles, ListMusic, X } from 'lucide-react';
import { PrefetchLink } from '@/components/PrefetchLink';
import { queryClient } from '@/lib/queryClient';
import { homeSections } from './homeSections';
import { Fragment, useEffect, useRef } from 'react';
import { Shelves, ShelfView, TrackShelf } from '@/components/music/ShelfView';
import { openBanners, showsPlaylists, useHomeDismissals } from '@/state/homeDismissals';
import { LoadError, LoadMoreError, NeedsExtension } from '@/components/music/States';
import { useHome, useLibrary, useYouTubeReady } from '@/data/music/queries';
import { useSpotifyMixes } from '@/data/spotify/queries';
import type { Track } from '@/data/music/types';
import { HomeSkeleton } from '@/skeletons/PageSkeletons';
import { ShelfSkeleton } from '@/skeletons/ShelfSkeleton';

const RECENT_TITLE = 'Recently Played';
const RECENT_LIMIT = 20;
const RECENT_SOURCE = { title: RECENT_TITLE, type: 'home' as const };

/**
 * The account's listening history, newest first, one row per song
 * (YtMusicRepository.recentlyPlayed): the first 20, signed in only. The same
 * query as Library's Recently Played, so either page warms the other.
 */
function useRecentlyPlayed(): Track[] {
  const history = useLibrary('recent');
  const first = history.data?.pages[0]?.data.tracks ?? [];
  const seen = new Set<string>();
  return first.filter((t) => !seen.has(t.videoId) && seen.add(t.videoId)).slice(0, RECENT_LIMIT);
}

/** YouTube Music's home feed, as Apple's Home: shelf after shelf, more as you scroll. */
export default function HomePage() {
  const runtime = useRemoteConfig(s => s.config.data);
  const closedBanners = useHomeDismissals(s => s.banners);
  const closedPlaylists = useHomeDismissals(s => s.playlists);
  const dismissBanner = useHomeDismissals(s => s.dismissBanner);
  const dismissPlaylists = useHomeDismissals(s => s.dismissPlaylists);
  const { missing } = useYouTubeReady();
  const home = useHome();
  const recent = useRecentlyPlayed();
  const spotifyMixes = useSpotifyMixes();
  const addonHomeKey = useAddons((s) =>
    s.sources
      .filter((x) => x.enabled && !x.ownerOff && (x.protocolVersion ?? 1) >= 2 && (x.capabilities ?? []).includes('home'))
      .map((x) => x.url)
      .join('|'),
  );
  const addonAuthKey = useCloud((s) => {
    const accounts = s.vault.addon_auth?.accounts ?? {};
    return `${s.vault.versions.addon_auth ?? 0}:${Object.entries(accounts)
      .map(([k, v]) => `${k}=${v?.token?.slice(-8) ?? ''}`)
      .sort()
      .join(',')}`;
  });
  const shelfDisabled = useAddonHomeShelfPrefs((s) => s.disabled.join(','));
  const shelfOrder = useAddonHomeShelfPrefs((s) => s.order.join(','));
  const addonHome = useQuery({
    queryKey: ['addon-home-shelves', addonHomeKey, addonAuthKey, shelfDisabled, shelfOrder],
    queryFn: () => fetchEnabledAddonHomeShelves(16),
    enabled: addonHomeKey.length > 0,
    staleTime: 60_000,
    retry: 1,
  });
  useEffect(() => {
    void syncPublished(false);
  }, []);
  const sentinel = useRef<HTMLDivElement>(null);

  // Loads the next shelves before the bottom comes into view; after a failed
  // page it waits for Try Again rather than retrying on every scroll.
  useEffect(() => {
    const el = sentinel.current;
    if (!el || !home.hasNextPage || home.isFetchNextPageError) return;
    const observer = new IntersectionObserver(
      ([entry]) => {
        if (entry?.isIntersecting && !home.isFetchingNextPage) void home.fetchNextPage();
      },
      { root: document.getElementById('scrollable-page'), rootMargin: '600px' },
    );
    observer.observe(el);
    return () => observer.disconnect();
  }, [home.hasNextPage, home.isFetchingNextPage, home.isFetchNextPageError, home.fetchNextPage, runtime.sections]);

  const hour = new Date().getHours();
  const greeting = hour < 5 ? 'Late night' : hour < 12 ? 'Good morning' : hour < 17 ? 'Good afternoon' : 'Good evening';
  const heading = <header className="ot-home-heading"><div><p>{greeting}</p><h1>What's playing?</h1></div><div>
    <button className="ot-circle-button" aria-label="Refresh recommendations" disabled={home.isFetching || missing} onClick={() => {
      void syncPublished(true);
      void queryClient.resetQueries({ queryKey: ['music', 'home'] });
      void queryClient.invalidateQueries({ queryKey: ['music', 'library'] });
      void queryClient.invalidateQueries({ queryKey: ['spotify', 'data', 'mixes'] });
      void queryClient.invalidateQueries({ queryKey: ['addon-home-shelves'] });
    }}><RefreshCw size={20} className={home.isFetching ? 'animate-spin' : ''} /></button>
  </div></header>;
  // From the control dashboard, each closable here (and kept closed in this browser), as on the phone.
  const banners = openBanners(runtime.banners, closedBanners).map(b => (
    <section className="ot-banner" key={b.id} aria-label={b.title}>
      <button className="ot-banner-close" aria-label={`Dismiss ${b.title}`} onClick={() => dismissBanner(b.id)}><X size={16} strokeWidth={2.4} /></button>
      <h2>{b.title}</h2><p>{b.body}</p><div><a href={b.url} target="_blank" rel="noreferrer">{b.action} ↗</a></div>
    </section>
  ));
  const featuredIds = runtime.playlists.map(p => p.id);
  if (missing) {
    return (
      <>
        {heading}{banners}
        <NeedsExtension />
      </>
    );
  }
  // Only a failed first page replaces the feed; a later one is shown under it.
  if (home.isError && !home.data) {
    return (
      <>
        {heading}{banners}
        <LoadError error={home.error} onRetry={() => void home.refetch()} />
      </>
    );
  }
  if (!home.data) return <>{heading}{banners}<HomeSkeleton heading={false} /></>;

  // YouTube's feed can carry its own, older Recently Played; the history wins, as on the phone.
  const shelves = home.data.pages
    .flatMap((page) => page.data)
    .filter((shelf) => !(recent.length > 0 && shelf.title.trim().toLowerCase() === RECENT_TITLE.toLowerCase()));
  const arranged = homeSections(shelves);
  const mixes = spotifyMixes.data ?? [];
  const hasSpotifyMixSection = runtime.sections.some((s) => s.id === 'spotify-mixes' && s.enabled);

  const renderSpotifyMixesShelf = (shelfTitle: string, key: string) =>
    mixes.length > 0 ? (
      <ShelfView
        key={key}
        shelf={{
          title: shelfTitle,
          strapline: null,
          layout: 'square',
          seeAll: null,
          items: mixes.map((m) => ({
            kind: 'spotify-playlist',
            id: m.id,
            title: m.name,
            subtitle: m.owner ?? 'Made for you on Spotify',
            artists: [],
            album: null,
            thumbnail: m.imageUrl,
            wide: false,
            durationSec: null,
            explicit: false,
          })),
        }}
        action={
          <PrefetchLink to="/spotify" className="type-callout-emphasized text-key hover:underline">
            All Spotify
          </PrefetchLink>
        }
      />
    ) : null;

  return (
    <div className="ot-home">
      {/* The accent glow behind the top of the page (Settings › Appearance; dark mode only). */}
      <div className="ot-home-glow" aria-hidden="true"><i /><i /><i /></div>
      {heading}{banners}
      {runtime.sections.filter(s => s.enabled).map(section => {
        const title = (fallback: string) => section.title || fallback;
        switch (section.id) {
          case 'quick-picks': return <Fragment key={section.id}>
            <div className="ot-quick-title"><h2>{title('Quick picks')}</h2><PrefetchLink className="ot-circle-button" to="/library/recent" aria-label="Listening history"><Clock size={20} /></PrefetchLink></div>
            {arranged.quick ? <Shelves shelves={[{ ...arranged.quick, title: title('Quick picks') }]} /> : recent.length > 0 && <TrackShelf title={title('Quick picks')} to="/library/recent" tracks={recent} source={RECENT_SOURCE} />}
            {!hasSpotifyMixSection && renderSpotifyMixesShelf('Made for you on Spotify', 'spotify-mixes-fallback')}
          </Fragment>;
          case 'mixes': return <div className="ot-home-links" key={section.id}><PrefetchLink to="/library/made-for-you"><Sparkles size={18} />{title('Made for you')}</PrefetchLink><PrefetchLink to="/library/playlists"><ListMusic size={18} />Your playlists</PrefetchLink></div>;
          case 'spotify-mixes': return renderSpotifyMixesShelf(title('Made for you on Spotify'), section.id);
          // Closed until a playlist is added that wasn't there when it was closed.
          case 'featured-playlists': return showsPlaylists(featuredIds, closedPlaylists) && <ShelfView key={section.id} shelf={{
            title: title('From the community'), strapline: null, layout: 'square', seeAll: null,
            items: runtime.playlists.map(p => ({ kind: 'playlist', id: p.browseId, title: p.title, subtitle: 'NepTune picks', artists: [], album: null, thumbnail: p.artwork || null, wide: false, durationSec: null, explicit: false })),
          }} action={<button className="ot-circle-button ot-shelf-close" aria-label="Dismiss featured playlists" onClick={() => dismissPlaylists(featuredIds)}><X size={16} strokeWidth={2.4} /></button>} />;
          case 'recommendations': return <Fragment key={section.id}>{section.title && <h2 className="mx-5 type-title-2-emphasized">{section.title}</h2>}<Shelves shelves={arranged.shelves} /></Fragment>;
          // Speed dial is native-only for now.
          case 'speed-dial': return null;
        }
      })}
      {(addonHome.data?.length ?? 0) > 0 && <Shelves shelves={addonHome.data!} />}
      {runtime.sections.some(s => s.id === 'recommendations' && s.enabled) && <div ref={sentinel} />}
      {home.isFetchingNextPage && <ShelfSkeleton kind="square" />}
      {home.isFetchNextPageError && <LoadMoreError onRetry={() => void home.fetchNextPage()} />}
    </div>
  );
}
