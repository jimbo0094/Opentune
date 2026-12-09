import { Compass, Home, Library, MonitorSmartphone, Search, Settings } from 'lucide-react';
import { NavLink, useLocation } from 'react-router';
import { useCloudConnect } from '@/cloud/connect';
import { PauseIcon, PlayIcon, ForwardIcon } from '@/components/icons/Transport';
import { useControlling } from '@/connect/connect';
import { meant } from '@/connect/session';
import { sizedArtwork } from '@/lib/artwork';
import { usePlayer } from '@/state/player';
import { useUi } from '@/state/ui';
import { useLiquidGlass } from '@/lib/liquidGlass';

const TABS = [
  [Home, '/home', 'Home'],
  [Compass, '/new', 'Explore'],
  [Library, '/library/playlists', 'Library'],
  [Search, '/search', 'Search'],
  [Settings, '/settings', 'Settings'],
] as const;

export function MobileDock() {
  const localTrack = usePlayer((s) => s.nowPlaying);
  const localPlaying = usePlayer((s) => s.status === 'playing' || s.status === 'buffering');
  const error = usePlayer((s) => (s.status === 'error' ? s.error : null));
  const remote = useControlling();
  const otherDevicesOnline = useCloudConnect((s) =>
    s.devices.some((d) => d.deviceId !== s.myDeviceId && (d.online !== false || Boolean(d.wakeable && d.serverCanWake))),
  );
  const { togglePlay, next } = usePlayer.getState();
  const { pathname } = useLocation();
  const mini = useLiquidGlass<HTMLElement>(20, 20);
  const dock = useLiquidGlass<HTMLElement>(22, 22);
  const tab = TABS.findIndex(([, to]) => pathname.startsWith(to.replace(/\/playlists$/, '')));

  const remoteTrack = remote?.state?.track ?? null;
  const shownTitle = remote ? (remoteTrack?.title ?? 'Ready to play') : (localTrack?.title ?? null);
  const shownSubtitle = remote
    ? `Playing on ${remote.name || 'another device'}`
    : (error ?? localTrack?.artist ?? '');
  const shownArtwork = remote ? (remoteTrack?.thumb ?? null) : (localTrack?.artworkUrl ?? null);
  const shownKey = remote ? `remote:${remote.id}:${remoteTrack?.id ?? ''}` : (localTrack?.videoId ?? '');
  const playing = remote ? meant(remote.state) : localPlaying;
  const showMini = Boolean(remote || localTrack);

  return (
    <div className="ot-mobile-dock">
      {showMini && (
        <section ref={mini} className="ot-mini glass-pill" aria-label="Mini player" data-player-origin>
          <button
            className="ot-mini-track"
            onClick={() => useUi.getState().setFullScreen(true)}
            aria-label={`Open player: ${shownTitle ?? 'Now Playing'}`}
          >
            {shownArtwork && <img src={sizedArtwork(shownArtwork, 96)} alt="" data-cover-origin />}
            <span key={shownKey} className="ot-swap-in">
              <strong>{shownTitle}</strong>
              <small className={remote ? 'text-key!' : undefined}>{shownSubtitle}</small>
            </span>
          </button>
          {(otherDevicesOnline || remote) && (
            <button
              className={`ot-press ${remote ? 'text-key' : 'text-secondary'}`}
              aria-label="Devices"
              onClick={() => useUi.getState().toggleSidePanel('devices')}
            >
              <MonitorSmartphone size={20} />
            </button>
          )}
          <button className="ot-press" aria-label={playing ? 'Pause' : 'Play'} onClick={togglePlay}>
            {playing ? <PauseIcon size={26} /> : <PlayIcon size={26} />}
          </button>
          <button className="ot-press" aria-label="Next" onClick={next}>
            <ForwardIcon size={24} />
          </button>
        </section>
      )}
      <nav ref={dock} className="ot-bottom-nav glass-pill" aria-label="Main navigation">
        <span
          className="ot-dock-pill"
          style={{ '--i': Math.max(0, tab) } as React.CSSProperties}
          data-none={tab < 0 || undefined}
          aria-hidden="true"
        />
        {TABS.map(([Glyph, to, name]) => (
          <NavLink key={to} to={to}>
            <Glyph size={21} />
            <span>{name}</span>
          </NavLink>
        ))}
      </nav>
    </div>
  );
}
