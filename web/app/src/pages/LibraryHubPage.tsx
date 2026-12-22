import { ChevronRight, ListMusic } from 'lucide-react';
import { SiSpotify, SiYoutubemusic } from 'react-icons/si';
import { PageHeader } from '@/components/PageHeader';
import { PrefetchLink } from '@/components/PrefetchLink';
import { AllPlaylistsIcon } from '@/components/icons/NavIcons';
import { useAddonPlaylistGroups, useLibraryPlaylists, useSignedIn } from '@/data/music/queries';
import { useSpotifyPlaylists } from '@/data/spotify/queries';
import { useSpotifySignedIn } from '@/extension/useSpotifyAuth';

const rowClass =
  'flex items-center gap-3.5 rounded-[14px] bg-quaternary/60 px-4 py-3.5 transition-colors hover:bg-quinary active:scale-[0.99]';

/**
 * Mobile-friendly Library hub (`/library`): lists "All Playlists" first, then
 * YouTube Music, Spotify, and every enabled Protocol v2 add-on with `playlist_read`.
 */
export default function LibraryHubPage() {
  const ytSignedIn = useSignedIn();
  const spotifySignedIn = useSpotifySignedIn();
  const ytPlaylists = useLibraryPlaylists();
  const spotifyPlaylists = useSpotifyPlaylists();
  const addonGroups = useAddonPlaylistGroups();

  const visibleAddons = (addonGroups.data ?? []).filter((g) => g.signedIn || g.playlists.length > 0);
  const ytCount = ytSignedIn ? (ytPlaylists.data?.length ?? 0) : 0;
  const spotifyCount = spotifySignedIn ? (spotifyPlaylists.data?.length ?? 0) : 0;
  const addonCount = visibleAddons.reduce((sum, g) => sum + g.playlists.length, 0);
  const totalCount = ytCount + spotifyCount + addonCount;

  const countLabel = (n: number) => (n === 1 ? '1 playlist' : `${n} playlists`);

  return (
    <>
      <PageHeader title="Library" />
      <div className="mx-(--body-gutter) mt-4 flex flex-col gap-2.5 pb-10">
        <PrefetchLink to="/library/playlists?provider=all" className={rowClass}>
          <span className="grid size-10 flex-none place-items-center rounded-[10px] bg-key/15 text-key">
            <AllPlaylistsIcon size={22} />
          </span>
          <span className="min-w-0 flex-1">
            <span className="block truncate type-body-emphasized text-primary">All Playlists</span>
            <span className="block truncate type-caption-1 text-secondary">
              {totalCount > 0 ? countLabel(totalCount) : 'All connected services & add-ons'}
            </span>
          </span>
          <ChevronRight size={18} className="flex-none text-tertiary" />
        </PrefetchLink>

        {ytSignedIn && (
          <PrefetchLink to="/library/playlists?provider=youtube" className={rowClass}>
            <span className="grid size-10 flex-none place-items-center rounded-[10px] bg-[#ff0000]/15 text-[#ff0000]">
              <SiYoutubemusic size={20} />
            </span>
            <span className="min-w-0 flex-1">
              <span className="block truncate type-body-emphasized text-primary">YouTube Music</span>
              <span className="block truncate type-caption-1 text-secondary">
                {ytPlaylists.data ? countLabel(ytCount) : 'Loading…'}
              </span>
            </span>
            <ChevronRight size={18} className="flex-none text-tertiary" />
          </PrefetchLink>
        )}

        {spotifySignedIn && (
          <PrefetchLink to="/library/playlists?provider=spotify" className={rowClass}>
            <span className="grid size-10 flex-none place-items-center rounded-[10px] bg-[#1ed760]/15 text-[#1ed760]">
              <SiSpotify size={20} />
            </span>
            <span className="min-w-0 flex-1">
              <span className="block truncate type-body-emphasized text-primary">Spotify</span>
              <span className="block truncate type-caption-1 text-secondary">
                {spotifyPlaylists.data ? countLabel(spotifyCount) : 'Loading…'}
              </span>
            </span>
            <ChevronRight size={18} className="flex-none text-tertiary" />
          </PrefetchLink>
        )}

        {visibleAddons.map((group) => (
          <PrefetchLink
            key={group.addonId}
            to={`/library/playlists?provider=${encodeURIComponent(group.addonId)}`}
            className={rowClass}
          >
            <span className="grid size-10 flex-none place-items-center rounded-[10px] bg-quinary text-primary">
              {group.iconUrl ? (
                <img
                  src={group.iconUrl}
                  alt=""
                  className="size-6 object-contain"
                  referrerPolicy="no-referrer"
                />
              ) : (
                <ListMusic size={20} />
              )}
            </span>
            <span className="min-w-0 flex-1">
              <span className="block truncate type-body-emphasized text-primary">{group.addonName}</span>
              <span className="block truncate type-caption-1 text-secondary">
                {countLabel(group.playlists.length)}
              </span>
            </span>
            <ChevronRight size={18} className="flex-none text-tertiary" />
          </PrefetchLink>
        ))}
      </div>
    </>
  );
}
