import { Suspense, useEffect, useLayoutEffect, useRef, useState } from 'react';
import { lazyRecovering } from '@/lib/staleBuild';
import { Toaster } from '@/components/Toast';
import '@/together/room';
import { useDiscordPresence } from '@/playback/discordPresence';
import { startHistoryReporting } from '@/playback/historyReporting';
import { startListenLearning } from '@/playback/listens';
import { Outlet, useLocation, useNavigationType } from 'react-router';
import { PrefetchLink } from '@/components/PrefetchLink';
import { config } from '@/config';
import { useExtension } from '@/extension/useExtension';
import { useRemoteConfig } from '@/config/remote';
import { syncPublished } from '@/addons/client';
import { isMobileBrowser } from '@/lib/platform';
import { useUi } from '@/state/ui';
import { useKeyboardShortcuts } from './useKeyboardShortcuts';
import { useNowPlayingTitle } from './useNowPlayingTitle';
import { Banner, bannerButtonClass } from './Banner';
import { answered, due, usedToday, type Invitation } from './invitations';
import { MobileTopBar } from './MobileTopBar';
import { PlayerBar } from './PlayerBar';
import { SidePanel } from './SidePanel';
import { useAllowGate } from './AllowGate';
import { Appearance } from './Appearance';
import { MobileDock } from './MobileDock';
import { RoomNotice } from './RoomNotice';
import { AccountSyncAsk } from './AccountSyncAsk';
import { initConnect } from '@/connect/connect';
import { ShortcutsHelp } from './ShortcutsHelp';
import { Sidebar } from './Sidebar';

const mobile = isMobileBrowser();

// It carries am-lyrics; loaded the first time it opens, as the side panel's lyrics are.
const FullScreenPlayer = lazyRecovering(() => import('./FullScreenPlayer').then((m) => ({ default: m.FullScreenPlayer })));

/**
 * Where the page scrolls on navigation. A new page opens at its top instead of
 * wherever the last one was left; Back and Forward return to the place the
 * page was left at, waiting for content that loads after it to reach it.
 * Typing a search (the same page, a new query) keeps its place, and a link to
 * the page already open glides back up to its top.
 */
function usePageScroll() {
  const location = useLocation();
  const navigation = useNavigationType();
  const places = useRef(new Map<string, number>());
  const shown = useRef(location);

  // Where each history entry was left, kept as it scrolls: by the time the next
  // page renders, the old one's height is gone and its scrollTop with it.
  useEffect(() => {
    const page = document.getElementById('scrollable-page');
    if (!page) return;
    const keep = () => places.current.set(shown.current.key, page.scrollTop);
    page.addEventListener('scroll', keep, { passive: true });
    return () => page.removeEventListener('scroll', keep);
  }, []);

  useLayoutEffect(() => {
    const before = shown.current;
    shown.current = location;
    const page = document.getElementById('scrollable-page');
    if (!page || before.key === location.key) return;
    if (navigation !== 'POP' && before.pathname === location.pathname) {
      // Typing a search changes only the query: keep the place.
      if (before.search !== location.search) return;
      // A link to the page already open (an artist's name on their own page): glide up to its top.
      page.scrollTo({ top: 0, behavior: matchMedia('(prefers-reduced-motion: reduce)').matches ? 'auto' : 'smooth' });
      return;
    }
    const target = navigation === 'POP' ? (places.current.get(location.key) ?? 0) : 0;
    page.scrollTop = target;
    if (page.scrollTop >= target - 1) return;
    // Coming back to a page whose content is still loading: follow it down as it grows,
    // until the place is reachable, the reader scrolls, or a second and a half passes.
    const content = page.firstElementChild;
    if (!content) return;
    const growing = new ResizeObserver(() => {
      page.scrollTop = target;
      if (page.scrollTop >= target - 1) stop();
    });
    const stop = () => {
      growing.disconnect();
      clearTimeout(timer);
      page.removeEventListener('wheel', stop);
      page.removeEventListener('touchstart', stop);
    };
    const timer = setTimeout(stop, 1500);
    page.addEventListener('wheel', stop, { passive: true });
    page.addEventListener('touchstart', stop, { passive: true });
    growing.observe(content);
    return stop;
  }, [location, navigation]);
}

/** Marks the top-edge glass while the page is scrolled down, without re-rendering anything. */
function useScrollEdge() {
  const edge = useRef<HTMLDivElement>(null);
  useEffect(() => {
    const page = document.getElementById('scrollable-page');
    if (!page) return;
    let frame = 0;
    const mark = () => {
      frame = 0;
      const shown = String(page.scrollTop > 8);
      if (edge.current && edge.current.dataset.shown !== shown) edge.current.dataset.shown = shown;
    };
    const onScroll = () => { if (!frame) frame = requestAnimationFrame(mark); };
    mark();
    page.addEventListener('scroll', onScroll, { passive: true });
    return () => { page.removeEventListener('scroll', onScroll); cancelAnimationFrame(frame); };
  }, []);
  return edge;
}

/**
 * The app frame (report §1): glass sidebar, the scrolling page, the floating
 * player pill, the side panel, and the bottom band when there is one.
 */
import { CloudAuthModal } from '@/cloud/CloudAuthModal';
import { RemoteLoginModal } from '@/cloud/RemoteLoginModal';
import { startCloudConnectLifecycle } from '@/cloud/connect';
import { useCloud } from '@/cloud/store';
import { startCloudSyncLifecycle } from '@/cloud/sync';

export function AppShell() {
  const runtime = useRemoteConfig(s => s.config.data);
  useKeyboardShortcuts();
  useNowPlayingTitle();
  useDiscordPresence();
  usePageScroll();
  const edge = useScrollEdge();
  // NepTune Cloud: auto-discover nepapi.<root-domain>, restore session, real-time sync & Connect WS.
  useEffect(() => {
    void useCloud.getState().initCloud();
    const stopSync = startCloudSyncLifecycle();
    const stopConnect = startCloudConnectLifecycle();
    return () => {
      stopSync();
      stopConnect();
    };
  }, []);
  // Plays into the account's YouTube Music history (Settings › Share Listening Activity).
  useEffect(() => startHistoryReporting(), []);
  // How each song ends (let play, skipped) teaches the queue's choices, kept in this browser (reco/).
  useEffect(() => startListenLearning(), []);
  // Connect: this browser among the person's own devices (Settings › Your devices).
  useEffect(() => initConnect(), []);
  // The sources the owner publishes ("Added by admin"), folded into the listener's list.
  useEffect(() => {
    const refresh = () => { if (document.visibilityState === 'visible') void syncPublished(); };
    refresh(); const timer = setInterval(refresh, 300000);
    document.addEventListener('visibilitychange', refresh);
    return () => { clearInterval(timer); document.removeEventListener('visibilitychange', refresh); };
  }, []);
  const extension = useExtension();
  const cloudUser = useCloud((s) => s.user);
  const vaultUnlocked = useCloud((s) => s.vaultUnlocked);
  const openCloudAuth = useCloud((s) => s.openAuthModal);
  // Locked behind the setup popup until the extension is in and allowed (skipped when using NepTune Cloud).
  const { locked, gate } = useAllowGate();
  const bannerDismissed = useUi((s) => s.installBannerDismissed);
  const dismissBanner = useUi((s) => s.dismissInstallBanner);
  const fullScreen = useUi((s) => s.fullScreen);
  // The full player stays up after it's asked to close, until it has folded back into the mini player.
  const [playerUp, setPlayerUp] = useState(fullScreen);
  useEffect(() => {
    if (fullScreen) setPlayerUp(true);
  }, [fullScreen]);
  const { pathname } = useLocation();
  // Once a month each, after some days of use, a GitHub star or Discord invitation;
  // never over the install banners, and not straight after opening.
  const [invitation, setInvitation] = useState<Invitation | null>(null);
  useEffect(() => {
    usedToday();
    const timer = setTimeout(() => {
      const next = due();
      if (next) answered(next, false);
      setInvitation(next);
    }, 45_000);
    return () => clearTimeout(timer);
  }, []);

  let banner = null;
  if (cloudUser && !vaultUnlocked) {
    banner = (
      <Banner
        title="Unlock your NepTune Cloud Vault."
        detail="Decrypt your YouTube Music, Spotify, and lossless add-on credentials locally in this tab."
        action={
          <button type="button" className={bannerButtonClass} onClick={openCloudAuth}>
            Unlock Vault
          </button>
        }
      />
    );
  } else if (mobile && !cloudUser) {
    banner = (
      <Banner
        title="Sign in to NepTune Cloud."
        detail="Stream YouTube Music, Spotify and lossless add-ons right in Safari with zero browser extensions."
        action={
          <button type="button" className={bannerButtonClass} onClick={openCloudAuth}>
            Sign In
          </button>
        }
      />
    );
  } else if (extension.state === 'missing' && !cloudUser && !bannerDismissed && !locked) {
    banner = (
      <Banner
        title="Sign in to NepTune Cloud or install the extension."
        detail="NepTune Cloud streams YouTube Music, Spotify, lyrics and lossless add-ons with zero browser extensions."
        action={
          <span className="flex items-center gap-2">
            <button type="button" className={bannerButtonClass} onClick={openCloudAuth}>
              NepTune Cloud
            </button>
            <PrefetchLink className="type-body-emphasized text-white opacity-85 hover:opacity-100" to="/extension">
              Extension
            </PrefetchLink>
          </span>
        }
        onDismiss={dismissBanner}
      />
    );
  }

  if (!banner && runtime.communityPrompts && invitation) {
    const discord = invitation === 'discord';
    const close = () => setInvitation(null);
    banner = (
      <Banner
        title={discord ? 'Come say hi on Discord.' : 'Made for music. Built together.'}
        detail={
          discord
            ? 'Talk to other listeners, swap add-ons, report bugs and hear about new features first.'
            : 'NepTune is free and open source. A star on GitHub helps more listeners find it.'
        }
        action={
          <span className="flex items-center gap-3">
            <button className="type-body-emphasized text-white opacity-85 hover:opacity-100" onClick={() => { answered(invitation, true); close(); }}>
              Don’t show again
            </button>
            <a className={bannerButtonClass} href={discord ? runtime.links.discord : runtime.links.github} target="_blank" rel="noreferrer" onClick={close}>
              {discord ? 'Join the Discord' : 'Star on GitHub'}
            </a>
          </span>
        }
        onDismiss={close}
      />
    );
  }

  return (
    <div className="grid h-full grid-rows-[minmax(0,1fr)_auto]" inert={locked}>
      {/* The side panel slides in from beyond the right edge; never let it scroll the page. */}
      <div className="relative min-h-0 overflow-hidden">
        <Appearance />
        <Sidebar />
        <MobileTopBar />
        {/* The page scrolls under the fixed sidebar and the floating player. */}
        <main
          id="scrollable-page"
          className="absolute inset-0 overflow-x-hidden overflow-y-auto pl-(--web-navigation-width) [scrollbar-gutter:stable] data-tint:bg-(--page-tint) data-tint:transition-[background-color] data-tint:duration-300 data-tint:ease-in max-sm:pl-0"
        >
          {/* Clears the floating pill: its height, its offset, and some air; and on phones, the top bar (kept off the scroller itself so WebKit sticky bars don't double-count padding-top). */}
          <div data-shift="page" className="min-h-full pb-[calc(var(--player-pill-height)+var(--player-bottom-offset)+40px)] max-sm:pt-(--mobile-top-bar-height)">
            {/* Each page rises in as it arrives. */}
            <div key={pathname} className="ot-page">
              <Outlet />
            </div>
          </div>
        </main>
        {/* Frosted glass that gathers along the page's top edge once it scrolls under it. */}
        <div ref={edge} className="ot-scroll-edge" aria-hidden="true" />
        <PlayerBar />
        <MobileDock />
        <SidePanel />
        <RoomNotice />
        <Toaster />
        <ShortcutsHelp />
      </div>
      {banner}
      {(fullScreen || playerUp) && (
        <Suspense fallback={null}>
          <FullScreenPlayer closing={!fullScreen} onClosed={() => setPlayerUp(false)} />
        </Suspense>
      )}
      {gate ?? <AccountSyncAsk />}
      <CloudAuthModal />
      <RemoteLoginModal />
    </div>
  );
}

