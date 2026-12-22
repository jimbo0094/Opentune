import { useQuery } from '@tanstack/react-query';
import { useRemoteConfig } from '@/config/remote';
import { syncPublished, useAddons } from '@/addons/client';
import { fetchEnabledAddonHomeShelves, useAddonHomeShelfPrefs } from '@/addons/homeShelves';
import { useCloud } from '@/cloud/store';
import { RefreshCw, X } from 'lucide-react';
import { PrefetchLink } from '@/components/PrefetchLink';
import { queryClient } from '@/lib/queryClient';
import { readSwrCache, writeSwrCache } from '@/lib/swrCache';
import { useEffect } from 'react';
import { Shelves, ShelfView } from '@/components/music/ShelfView';
import { openBanners, useHomeDismissals } from '@/state/homeDismissals';
import { EmptyState, LoadError } from '@/components/music/States';
import { useSpotifyMixes } from '@/data/spotify/queries';
import type { Shelf } from '@/data/music/types';
import { HomeSkeleton } from '@/skeletons/PageSkeletons';

/** Home feed driven by enabled Protocol v2 `home` add-ons (e.g. YouTube Music, SoundCloud) and Spotify mixes. */
export default function HomePage() {
  const runtime = useRemoteConfig((s) => s.config.data);
  const closedBanners = useHomeDismissals((s) => s.banners);
  const dismissBanner = useHomeDismissals((s) => s.dismissBanner);
  const spotifyMixes = useSpotifyMixes();
  const userId = useCloud((s) => s.user?.id ?? 'anon');
  const homeCacheKey = `opentune:swr:addon-home:v1:${userId}`;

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
    queryFn: async () => {
      const shelves = await fetchEnabledAddonHomeShelves(16);
      if (shelves.length > 0) writeSwrCache(homeCacheKey, shelves);
      return shelves;
    },
    initialData: () => readSwrCache<Shelf[]>(homeCacheKey),
    initialDataUpdatedAt: 0,
    enabled: addonHomeKey.length > 0,
    staleTime: 60_000,
    refetchInterval: 15 * 60_000,
    refetchOnWindowFocus: true,
    refetchOnReconnect: true,
    retry: 1,
  });

  useEffect(() => {
    void syncPublished(false);
  }, []);

  const hour = new Date().getHours();
  const greeting = hour < 5 ? 'Late night' : hour < 12 ? 'Good morning' : hour < 17 ? 'Good afternoon' : 'Good evening';
  const heading = (
    <header className="ot-home-heading">
      <div>
        <p>{greeting}</p>
        <h1>What&apos;s playing?</h1>
      </div>
      <div>
        <button
          className="ot-circle-button"
          aria-label="Refresh recommendations"
          disabled={addonHome.isFetching}
          onClick={() => {
            void syncPublished(true);
            void queryClient.invalidateQueries({ queryKey: ['spotify', 'data', 'mixes'] });
            void queryClient.invalidateQueries({ queryKey: ['addon-home-shelves'] });
          }}
        >
          <RefreshCw size={20} className={addonHome.isFetching ? 'animate-spin' : ''} />
        </button>
      </div>
    </header>
  );

  const banners = openBanners(runtime.banners, closedBanners).map((b) => (
    <section className="ot-banner" key={b.id} aria-label={b.title}>
      <button className="ot-banner-close" aria-label={`Dismiss ${b.title}`} onClick={() => dismissBanner(b.id)}>
        <X size={16} strokeWidth={2.4} />
      </button>
      <h2>{b.title}</h2>
      <p>{b.body}</p>
      <div>
        <a href={b.url} target="_blank" rel="noreferrer">
          {b.action} ↗
        </a>
      </div>
    </section>
  ));

  const mixes = spotifyMixes.data ?? [];
  const shelves = addonHome.data ?? [];

  if (addonHomeKey.length === 0 && mixes.length === 0) {
    return (
      <div className="ot-home">
        <div className="ot-home-glow" aria-hidden="true"><i /></div>
        {heading}
        {banners}
        <EmptyState
          title="No music add-ons enabled"
          detail="Add YouTube Music, SoundCloud, or another Protocol v2 add-on in Settings › Audio sources to populate Home."
        />
      </div>
    );
  }

  if (addonHome.isError && shelves.length === 0 && mixes.length === 0) {
    return (
      <div className="ot-home">
        <div className="ot-home-glow" aria-hidden="true"><i /></div>
        {heading}
        {banners}
        <LoadError error={addonHome.error} onRetry={() => void addonHome.refetch()} />
      </div>
    );
  }

  if (addonHome.isLoading && shelves.length === 0 && mixes.length === 0) {
    return (
      <div className="ot-home">
        <div className="ot-home-glow" aria-hidden="true"><i /></div>
        {heading}
        {banners}
        <HomeSkeleton heading={false} />
      </div>
    );
  }

  return (
    <div className="ot-home">
      <div className="ot-home-glow" aria-hidden="true"><i /></div>
      {heading}
      {banners}
      {shelves.length > 0 && <Shelves shelves={shelves} />}
      {mixes.length > 0 && (
        <ShelfView
          shelf={{
            title: 'Made for you on Spotify',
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
      )}
    </div>
  );
}
