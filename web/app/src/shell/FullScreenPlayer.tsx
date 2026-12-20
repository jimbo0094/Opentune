import { Maximize, MonitorSmartphone, Minimize, X } from 'lucide-react';
import { sendVolume, useControlling } from '@/connect/connect';
import { meant } from '@/connect/session';
import { DevicesPanel } from '@/connect/DevicesPanel';
import { RemoteUpNext } from '@/connect/RemoteUpNext';
import { useShownNowPlaying } from '@/connect/shown';
import { useEffect, useLayoutEffect, useMemo, useRef, useState, useSyncExternalStore } from 'react';
import { useLocation } from 'react-router';
import {
  BackwardIcon,
  ForwardIcon,
  LyricsActiveIcon,
  LyricsIcon,
  RepeatIcon,
  RepeatOneIcon,
  ShuffleIcon,
  UpNextIcon,
  VolumeIcon,
} from '@/components/icons/Transport';
import { ExplicitBadge } from '@/components/music/ExplicitBadge';
import { FavoriteButton } from '@/components/music/FavoriteButton';
import { albumHref } from '@/components/music/links';
import { MotionArtwork } from '@/components/music/MotionArtwork';
import { VideoSurface } from '@/components/music/VideoSurface';
import { useTrackMotion } from '@/data/apple/motionArt';
import { sizedArtwork } from '@/lib/artwork';
import { useLyrics } from '@/lyrics/useLyrics';
import { usePlayer } from '@/state/player';
import { useUi } from '@/state/ui';
import { useHasVideo, useVideo } from '@/state/video';
import { Credits, PageLink, pageLink } from './Lcd';
import { LyricsPanel } from './LyricsPanel';
import { MeshBackdrop } from './MeshBackdrop';
import { albumPageFor } from './nowPlayingLinks';
import { UpNext } from './UpNext';
import { useAppearance } from '@/state/appearance';
import { useArtworkColor } from '@/lib/artworkColor';
import { QualityLabel, RemoteQualityLabel } from './QualityLabel';
import { useScrubber } from './useScrubber';
import { MorphPlayButton } from './MorphPlayButton';
import { morphPlayer } from './playerMorph';

function useBrowserFullScreen(): boolean {
  return useSyncExternalStore(
    (onChange) => {
      document.addEventListener('fullscreenchange', onChange);
      return () => document.removeEventListener('fullscreenchange', onChange);
    },
    () => document.fullscreenElement !== null,
  );
}

function buildSeamlessWavePath(width: number): string {
  const startX = 2;
  const endX = Math.max(startX + 4, width - 2);
  const wavelength = 28;
  const amp = 3.8;
  const cy = 7;
  const parts = [`M${startX} ${cy}`];
  for (let x = startX + 2; x < endX; x += 2) {
    const y = cy + amp * Math.sin(((x - startX) / wavelength) * Math.PI * 2);
    parts.push(`L${x} ${y.toFixed(2)}`);
  }
  const endY = cy + amp * Math.sin(((endX - startX) / wavelength) * Math.PI * 2);
  parts.push(`L${endX.toFixed(1)} ${endY.toFixed(2)}`);
  return parts.join(' ');
}

/**
 * The seek line under the track's names: thicker on hover, with the times
 * beneath its ends. The played part reveals a stationary seamless wave while
 * music plays and lies flat again when it stops, as the TV player does.
 */
function Scrubber() {
  const { bar, elapsed, remaining, dragging, handlers } = useScrubber();
  const remote = useControlling();
  const playing = usePlayer((s) => s.status === 'playing') || !!remote?.state?.playing;
  const [waveWidth, setWaveWidth] = useState(320);

  useLayoutEffect(() => {
    const el = bar.current;
    if (!el) return;
    const measure = () => {
      const w = Math.round(el.getBoundingClientRect().width);
      if (w > 0) setWaveWidth(w);
    };
    measure();
    if (typeof ResizeObserver === 'undefined') return;
    const ro = new ResizeObserver(measure);
    ro.observe(el);
    return () => ro.disconnect();
  }, [bar]);

  const wavePath = useMemo(() => buildSeamlessWavePath(waveWidth), [waveWidth]);

  return (
    <div className="group/scrub mt-3.5" data-dragging={dragging || undefined} data-no-swipe data-morph-fade>
      {/* A taller hit area than the line it carries. */}
      <div className="flex h-4 cursor-pointer touch-none items-center" {...handlers}>
        <div ref={bar} className="ot-wave [--progress:0]" data-wavy={(playing && !dragging) || undefined} data-dragging={dragging || undefined} aria-hidden="true">
          <span className="ot-wave-rest" />
          <span className="ot-wave-flat" />
          <svg className="ot-wave-line" width={waveWidth} height={14} viewBox={`0 0 ${waveWidth} 14`} fill="none" aria-hidden="true">
            <path d={wavePath} stroke="currentColor" strokeWidth="3.4" strokeLinecap="round" strokeLinejoin="round" />
          </svg>
        </div>
      </div>
      <div className="ot-quality-row">
        <span ref={elapsed} />
        {remote ? <RemoteQualityLabel text={remote.state?.quality ?? null} /> : <QualityLabel />}
        <span ref={remaining} />
      </div>
    </div>
  );
}

const fullVolumeSlider = [
  'block h-4 w-28 cursor-pointer appearance-none bg-transparent',
  '[&::-webkit-slider-runnable-track]:h-1 [&::-webkit-slider-runnable-track]:rounded-[2px] [&::-webkit-slider-runnable-track]:bg-[linear-gradient(to_right,var(--systemPrimary)_var(--fill),var(--systemQuaternary)_var(--fill))]',
  '[&::-moz-range-track]:h-1 [&::-moz-range-track]:rounded-[2px] [&::-moz-range-track]:bg-[linear-gradient(to_right,var(--systemPrimary)_var(--fill),var(--systemQuaternary)_var(--fill))]',
  '[&::-webkit-slider-thumb]:-mt-1 [&::-webkit-slider-thumb]:size-3 [&::-webkit-slider-thumb]:appearance-none [&::-webkit-slider-thumb]:rounded-full [&::-webkit-slider-thumb]:bg-white [&::-webkit-slider-thumb]:shadow-[0_0_2px_#0006]',
  '[&::-moz-range-thumb]:size-3 [&::-moz-range-thumb]:rounded-full [&::-moz-range-thumb]:border-0 [&::-moz-range-thumb]:bg-white [&::-moz-range-thumb]:shadow-[0_0_2px_#0006]',
].join(' ');

function FullPlayerVolumeControl() {
  const remote = useControlling();
  const localVolume = usePlayer((s) => s.volume);
  const localMuted = usePlayer((s) => s.muted);
  const toggleMute = usePlayer((s) => s.toggleMute);
  const [open, setOpen] = useState(false);
  const wrapRef = useRef<HTMLDivElement>(null);

  const volume = remote?.state?.volume !== undefined ? remote.state.volume : localVolume;
  const muted = remote ? volume <= 0 : localMuted;
  const level = muted ? 0 : volume;

  const applyVolume = (next: number) => {
    const clamped = Math.min(1, Math.max(0, next));
    if (!sendVolume(clamped)) {
      usePlayer.getState().setVolume(clamped);
    }
  };

  useEffect(() => {
    if (!open) return;
    const onPointerDown = (e: PointerEvent) => {
      if (wrapRef.current && !wrapRef.current.contains(e.target as Node)) setOpen(false);
    };
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === 'Escape') {
        e.stopPropagation();
        setOpen(false);
      }
    };
    document.addEventListener('pointerdown', onPointerDown);
    document.addEventListener('keydown', onKeyDown);
    return () => {
      document.removeEventListener('pointerdown', onPointerDown);
      document.removeEventListener('keydown', onKeyDown);
    };
  }, [open]);

  return (
    <div ref={wrapRef} className="relative flex flex-none items-center" data-no-swipe>
      {open && (
        <div
          className="absolute right-0 bottom-full z-20 mb-2.5 flex items-center gap-2.5 rounded-full border border-white/15 bg-[#1b1918]/92 px-3 py-2 text-primary shadow-[0_8px_24px_#00000055] backdrop-blur-xl"
          role="group"
          aria-label={remote?.name ? `Volume on ${remote.name}` : 'Volume control'}
        >
          <button
            type="button"
            className="grid size-6 flex-none place-items-center rounded-full text-secondary transition-colors hover:bg-quinary hover:text-primary"
            aria-label={muted ? 'Unmute' : 'Mute'}
            aria-pressed={muted}
            onClick={toggleMute}
          >
            <VolumeIcon level={level} size={17} />
          </button>
          <input
            className={fullVolumeSlider}
            type="range"
            min={0}
            max={1}
            step={0.01}
            value={level}
            aria-label={remote?.name ? `Volume on ${remote.name}` : 'Volume'}
            style={{ '--fill': `${level * 100}%` } as React.CSSProperties}
            onChange={(e) => applyVolume(Number(e.currentTarget.value))}
            onWheel={(e) => applyVolume(level - Math.sign(e.deltaY) * 0.05)}
          />
          <span className="w-8 text-right font-mono text-[11px] tabular-nums text-secondary">
            {Math.round(level * 100)}%
          </span>
        </div>
      )}
      <button
        type="button"
        className="grid size-8 flex-none place-items-center rounded-full bg-quinary text-primary transition-colors hover:bg-quaternary"
        aria-label={remote?.name ? `Volume on ${remote.name}` : 'Volume'}
        aria-expanded={open}
        aria-pressed={open || muted}
        onClick={() => setOpen((prev) => !prev)}
        onWheel={(e) => {
          e.preventDefault();
          applyVolume(level - Math.sign(e.deltaY) * 0.05);
        }}
      >
        <VolumeIcon level={level} size={18} />
      </button>
    </div>
  );
}

const transportButton =
  'grid place-items-center rounded-full transition-[background-color,scale] duration-100 ease-in enabled:hover:bg-quinary enabled:active:scale-90 disabled:opacity-40';
// Shuffle and repeat, when on: full white on a soft fill with a dot under it (.ot-toggle); red would clash with the mesh.
const toggle = `${transportButton} ot-toggle size-9 text-tertiary aria-pressed:text-primary`;
const skip = `${transportButton} size-12 text-primary`;

/** Shuffle, previous, play/pause, next, repeat. No volume: the pill keeps that. */
function Transport() {
  // The person's other device playing (Connect): the buttons act there (state/player.ts sends them).
  const remote = useControlling();
  const hasTrack = usePlayer((s) => s.nowPlaying !== null) || !!remote;
  const playingHere = usePlayer((s) => s.status === 'playing' || s.status === 'buffering');
  const playing = remote ? meant(remote.state) : playingHere;
  const buffering = usePlayer((s) => s.status === 'buffering' || s.status === 'loading') && !remote;
  const hasNext = usePlayer((s) => s.index + 1 < s.queue.length || s.repeat !== 'off' || (s.autoplay && s.index >= 0)) || !!remote;
  const localShuffle = usePlayer((s) => s.shuffle);
  const localRepeat = usePlayer((s) => s.repeat);
  const shuffle = remote ? !!remote.state?.shuffle : localShuffle;
  const repeat = remote ? (remote.state?.repeat ?? 'off') : localRepeat;
  const { togglePlay, next, previous, toggleShuffle, cycleRepeat } = usePlayer.getState();

  return (
    <div className="mx-auto mt-[clamp(8px,1.6vh,16px)] mb-0 flex h-17 w-[min(100%,315px)] items-center justify-between" data-morph-fade>
      <button className={toggle} aria-label="Shuffle" aria-pressed={shuffle} onClick={toggleShuffle}>
        <ShuffleIcon size={30} />
      </button>
      <button className={skip} disabled={!hasTrack} aria-label="Previous" onClick={previous}>
        <BackwardIcon size={40} />
      </button>
      <MorphPlayButton playing={playing} buffering={buffering} disabled={!hasTrack} onClick={togglePlay} />
      <button className={skip} disabled={!hasTrack || !hasNext} aria-label="Next" onClick={next}>
        <ForwardIcon size={40} />
      </button>
      <button
        className={toggle}
        aria-label={repeat === 'one' ? 'Repeat one' : repeat === 'all' ? 'Repeat all' : 'Repeat'}
        aria-pressed={repeat !== 'off'}
        onClick={cycleRepeat}
      >
        {repeat === 'one' ? <RepeatOneIcon size={30} /> : <RepeatIcon size={30} />}
      </button>
    </div>
  );
}

// Close, browser full screen, and the column toggles, in the corners.
const chrome =
  'absolute z-1 grid size-8 max-sm:size-10 place-items-center rounded-full text-secondary transition-[background-color,color] duration-100 ease-in hover:bg-quinary hover:text-primary';
const topEdge = 'top-[max(16px,calc(env(safe-area-inset-top,0px)+8px))]';
const bottomEdge = 'bottom-[max(20px,calc(env(safe-area-inset-bottom,0px)+4px))]';
const leftEdge = 'left-[max(20px,env(safe-area-inset-left,0px))]';
const rightEdge = 'right-[max(20px,env(safe-area-inset-right,0px))]';
const artworkLayer = 'absolute inset-0 size-full rounded-[inherit] object-cover opacity-0 transition-opacity duration-300 ease-out';

/** How long the pointer can rest before a playing music video hides its controls. */
const IDLE_MS = 3000;

/**
 * The full-screen player (report §7): the artwork on the left with the
 * track's names, the seek line and the transport under it; the lyrics, the
 * same am-lyrics panel as the side panel's, on the right; all over a mesh
 * gradient of the artwork's colours. Without lyrics, the artwork column sits
 * in the middle on its own, as Apple's does.
 *
 * A music video plays as Apple's do: on its own, it fills the window with
 * the names and transport over its foot, fading out while the pointer rests;
 * beside the lyrics or Up Next, it takes the artwork's place at 16:9.
 */
export function FullScreenPlayer({ closing = false, onClosed }: { closing?: boolean; onClosed?: () => void }) {
  // Another of the person's devices playing (Connect): this player shows that one, the same way.
  const remote = useControlling();
  const nowPlaying = useShownNowPlaying();
  const appearance = useAppearance();
  const coverColor = useArtworkColor(nowPlaying?.artworkUrl);
  // The queue's row for what's playing: it carries the album and each artist's channel.
  const localTrack = usePlayer((s) => {
    const entry = s.queue[s.index]?.track;
    return entry && entry.videoId === s.nowPlaying?.videoId ? entry : null;
  });
  const track = remote ? null : localTrack;
  // Apple's animated sleeve over the cover, as the phone's now-playing shows it.
  const motion = useTrackMotion(nowPlaying?.title, nowPlaying?.artist, track?.album?.name);
  const { pathname } = useLocation();
  const openedAt = useRef(pathname);
  const playingHere = usePlayer((s) => s.status === 'playing' || s.status === 'buffering');
  const playing = remote ? meant(remote.state) : playingHere;
  const setFullScreen = useUi((s) => s.setFullScreen);
  const lyrics = useLyrics();
  // A music video plays only where the music does.
  const video = useHasVideo(remote ? undefined : nowPlaying?.videoId);
  // The right-hand column: the lyrics, Up Next, or nothing. Lyrics toggle bottom left, Up Next bottom right.
  // A music video opens on its own, without the lyrics.
  const [panel, setPanel] = useState<'lyrics' | 'queue' | 'devices' | null>(() =>
    appearance.playerStyle === 'lyrics-first' && !(nowPlaying && useVideo.getState().videoId === nowPlaying.videoId) ? 'lyrics' : null,
  );
  // Once the listener picks a column, a video arriving late doesn't take it away.
  const picked = useRef(false);
  const [idle, setIdle] = useState(false);
  const idleTimer = useRef<ReturnType<typeof setTimeout> | null>(null);
  const browserFullScreen = useBrowserFullScreen();
  const close = useRef<HTMLButtonElement>(null);
  // Whether this player put the page in the browser's full screen, so closing it leaves it again.
  const enteredBrowserFullScreen = useRef(false);
  const root = useRef<HTMLDivElement>(null);
  const cover = useRef<HTMLDivElement>(null);
  // A touch drag down on the sheet: where it started and how far it has gone.
  const drag = useRef<{ id: number; y: number; dy: number } | null>(null);
  const pulled = useRef(0);

  // Opens out of the mini player, and folds back into it on close.
  useLayoutEffect(() => {
    const el = root.current;
    if (!el) {
      if (closing) onClosed?.();
      return;
    }
    const done = morphPlayer(el, cover.current, !closing, pulled.current);
    el.style.translate = '';
    pulled.current = 0;
    // A close cut short by opening again rejects, and leaves the player up.
    done.then(() => closing && onClosed?.(), () => undefined);
  }, [closing]);

  const isPanel = (target: EventTarget) =>
    !!(target as HTMLElement).closest('button, a, input, [data-no-swipe], [aria-label="Lyrics"], [aria-label="Up Next"], [aria-label="Devices"]');
  const dragStart = (e: React.PointerEvent<HTMLDivElement>) => {
    wake();
    if (e.pointerType !== 'touch' || closing || isPanel(e.target)) return;
    drag.current = { id: e.pointerId, y: e.clientY, dy: 0 };
  };
  const dragMove = (e: React.PointerEvent<HTMLDivElement>) => {
    wake();
    const d = drag.current;
    if (!d || d.id !== e.pointerId || !root.current) return;
    d.dy = Math.max(0, e.clientY - d.y);
    if (d.dy > 8 && !root.current.hasPointerCapture(e.pointerId)) root.current.setPointerCapture(e.pointerId);
    root.current.dataset.dragging = '';
    root.current.style.translate = `0 ${d.dy}px`;
  };
  const dragEnd = (e: React.PointerEvent<HTMLDivElement>) => {
    const d = drag.current;
    const el = root.current;
    if (!d || d.id !== e.pointerId || !el) return;
    drag.current = null;
    delete el.dataset.dragging;
    if (d.dy > Math.min(140, innerHeight * 0.18)) {
      pulled.current = d.dy;
      setFullScreen(false);
      return;
    }
    // Not far enough: it springs back up.
    el.dataset.settling = '';
    el.style.translate = '';
    setTimeout(() => delete el.dataset.settling, 340);
  };

  // The lyrics column is there while lyrics are on and there are lyrics, or might be.
  const hasLyrics = !!lyrics.data || (lyrics.isPending && lyrics.fetchStatus !== 'idle');
  const showLyrics = panel === 'lyrics' && hasLyrics;
  const showQueue = panel === 'queue';
  const showDevices = panel === 'devices';
  const togglePanel = (p: 'lyrics' | 'queue' | 'devices') => {
    picked.current = true;
    setPanel((on) => (on === p ? null : p));
  };

  useEffect(() => {
    if (video && !picked.current) setPanel(null);
  }, [video]);

  const wake = () => {
    setIdle(false);
    if (idleTimer.current) clearTimeout(idleTimer.current);
    idleTimer.current = setTimeout(() => setIdle(true), IDLE_MS);
  };
  useEffect(() => {
    wake();
    return () => {
      if (idleTimer.current) clearTimeout(idleTimer.current);
    };
  }, []);

  useEffect(() => {
    const opener = document.activeElement as HTMLElement | null;
    close.current?.focus({ preventScroll: true });
    return () => {
      if (enteredBrowserFullScreen.current && document.fullscreenElement) void document.exitFullscreen();
      opener?.focus({ preventScroll: true });
    };
  }, []);

  // A title, artist or album link went somewhere: get out of the way so the page shows.
  useEffect(() => {
    if (pathname !== openedAt.current) setFullScreen(false);
  }, [pathname, setFullScreen]);

  // Nothing left to show once the queue ends.
  useEffect(() => {
    if (!nowPlaying) setFullScreen(false);
  }, [nowPlaying, setFullScreen]);

  const toggleBrowserFullScreen = () => {
    if (document.fullscreenElement) {
      void document.exitFullscreen();
    } else {
      // The whole page, not this overlay: menus and dialogs portal to <body> and must stay visible.
      void document.documentElement.requestFullscreen().then(
        () => (enteredBrowserFullScreen.current = true),
        () => undefined,
      );
    }
  };

  if (!nowPlaying) return null;
  const { videoId, title, artist } = nowPlaying;
  const album = track?.album ?? null;
  // With a right-hand column; on narrow windows that column fills the screen and the controls sit under it, without the artwork.
  const column = showLyrics || showQueue || showDevices;
  // A music video on its own fills the window.
  const theater = video && !column;
  // ...and hides the controls and the pointer while it plays undisturbed.
  const hidden = theater && playing && idle ? ' pointer-events-none opacity-0' : '';
  const corner = `${chrome} transition-[background-color,color,opacity] duration-300${hidden}`;

  return (
    <div
      // Over everything but menus and dialogs, which portal above it. The on-dark colours come from tokens.css (data-full-screen).
      // --art, the artwork's side: Apple's 461px at 1440px wide, and never taller than the screen leaves room for.
      ref={root}
      className={`fixed inset-0 z-[calc(var(--z-contextual-menus)-2)] isolate overflow-hidden text-primary [--art:min(32vw,calc(100dvh-330px),720px)] max-md:[--art:min(84vw,calc(100dvh-330px),420px)] ${closing ? 'pointer-events-none' : ''}`}
      role="dialog"
      aria-modal="true"
      aria-label="Now Playing"
      data-full-screen
      data-player-style={appearance.playerStyle}
      data-paused={!playing || undefined}
      onPointerMove={dragMove}
      onPointerDown={dragStart}
      onPointerUp={dragEnd}
      onPointerCancel={dragEnd}
      onKeyDown={wake}
      style={theater && playing && idle ? { cursor: 'none' } : undefined}
    >
      {appearance.playerBackground === 'mesh'
        ? <MeshBackdrop artworkUrl={nowPlaying.artworkUrl} playing={playing && appearance.motion} />
        : <div className={`ot-player-backdrop ot-${appearance.playerBackground}`} style={{ '--cover-color': coverColor?.background ?? '#463231' } as React.CSSProperties} aria-hidden="true" />}
      <div className="ot-playing-from" data-morph-fade>
        {remote ? <>Playing on<br /><strong>{remote.name || 'another device'}</strong></> : <>Playing from<br /><strong>NepTune</strong></>}
      </div>
      {theater && (
        <div className="absolute inset-0 animate-fade-in bg-black">
          <VideoSurface fit="contain" className="size-full" />
        </div>
      )}

      <button ref={close} data-morph-fade className={`${corner} ${topEdge} ${leftEdge}`} aria-label="Close" onClick={() => setFullScreen(false)}>
        <X size={20} />
      </button>
      {document.fullscreenEnabled && (
        <button
          data-morph-fade
          className={`${corner} ${topEdge} ${rightEdge}`}
          aria-label={browserFullScreen ? 'Exit full screen' : 'Enter full screen'}
          onClick={toggleBrowserFullScreen}
        >
          {browserFullScreen ? <Minimize size={18} /> : <Maximize size={18} />}
        </button>
      )}

      {/* Apple's grid areas "controls lyrics": the artwork column, then the lyrics. */}
      <div
        className={
          theater
            ? `absolute inset-x-0 bottom-0 flex justify-center bg-[linear-gradient(to_top,rgb(0_0_0/0.72),rgb(0_0_0/0.35)_55%,transparent)] px-6 pt-32 pb-[max(64px,calc(env(safe-area-inset-bottom,0px)+52px))] transition-opacity duration-300${hidden}`
            : `grid h-full items-center justify-center gap-x-[clamp(48px,7vw,144px)] px-[clamp(24px,9vw,144px)] pt-[max(64px,calc(env(safe-area-inset-top,0px)+52px))] pb-[max(64px,calc(env(safe-area-inset-bottom,0px)+48px))] max-md:pr-[max(24px,env(safe-area-inset-right,0px))] max-md:pb-[max(72px,calc(env(safe-area-inset-bottom,0px)+56px))] max-md:pl-[max(24px,env(safe-area-inset-left,0px))] ${
                column
                  ? 'grid-cols-[var(--art)_minmax(0,38vw)] max-md:grid-cols-[minmax(0,1fr)] max-md:grid-rows-[minmax(0,1fr)_auto] max-md:items-stretch max-md:gap-y-4'
                  : 'grid-cols-[var(--art)]'
              }`
        }
        data-lyrics={column || undefined}
      >
        <section
          className={
            theater ? 'flex w-[min(720px,100%)] min-w-0 flex-col' : `flex w-(--art) min-w-0 flex-col${column ? ' max-md:order-2 max-md:w-full' : ''}`
          }
          aria-label="Player"
        >
          {/* Shrinks a touch while paused, as Apple's does. Beside a column, a music video plays here at 16:9. */}
          <div
            ref={cover}
            className={`ot-player-cover relative w-(--art) rounded-[28px] transition-[scale] duration-450 ease-(--ot-ease-settle) motion-reduce:transition-none${
              video ? ' aspect-video overflow-hidden bg-black' : ' aspect-square'
            }${playing ? '' : ' scale-92'}${column ? ' max-md:hidden' : ''}${theater ? ' hidden' : ''}`}
          >
            {nowPlaying.artworkUrl && (
              <>
                <img
                  key={`glow-${nowPlaying.artworkUrl}`}
                  // The radiosity glow: a small copy, blurred and saturated, behind the artwork.
                  className={`${artworkLayer} -z-1 translate-y-2 scale-96 blur-[20px] saturate-200 data-loaded:opacity-40`}
                  src={sizedArtwork(nowPlaying.artworkUrl, 60)}
                  alt=""
                  referrerPolicy="no-referrer"
                  decoding="async"
                  onLoad={(e) => e.currentTarget.setAttribute('data-loaded', '')}
                />
                <img
                  key={nowPlaying.artworkUrl}
                  className={`${artworkLayer} bg-[#ffffff12] shadow-[0_4px_10px_#0000001a] data-loaded:opacity-100`}
                  src={sizedArtwork(nowPlaying.artworkUrl, 600)}
                  alt=""
                  referrerPolicy="no-referrer"
                  decoding="async"
                  onLoad={(e) => e.currentTarget.setAttribute('data-loaded', '')}
                />
              </>
            )}
            {/* Apple's motion artwork, over the cover once it's playing. */}
            {motion && appearance.motion && (
              <MotionArtwork
                key={motion.url}
                motion={motion}
                className="absolute inset-0 size-full rounded-[inherit] object-cover opacity-0 transition-opacity duration-600 ease-out data-ready:opacity-100"
                playing={playing}
              />
            )}
            {video && !theater && <VideoSurface className="absolute inset-0" />}
          </div>

          <div key={videoId} data-morph-fade className={`ot-swap-in flex items-center gap-3${theater ? '' : ' mt-[clamp(20px,3.2vh,32px)]'}${column ? ' max-md:mt-0' : ''}`}>
            {/* As the mini player's: the title opens the album, each credited name its artist. */}
            <div className="flex min-w-0 flex-1 flex-col gap-0.5">
              <div className="flex min-w-0 items-center">
                <PageLink
                  className={`min-w-0 max-w-full self-start truncate type-[600_17px/22px] ${pageLink}`}
                  href={albumHref(album?.id ?? null)}
                  resolve={() => albumPageFor(videoId, album, [title, artist].filter(Boolean).join(' '))}
                >
                  {title}
                </PageLink>
                {track?.explicit && <ExplicitBadge size={14} />}
              </div>
              <span className="truncate type-title-3 text-secondary">
                {artist && <Credits videoId={videoId} line={artist} artists={track?.artists ?? []} className={pageLink} />}
                {artist && album?.name && ' — '}
                {album?.name && (
                  <PageLink
                    className={pageLink}
                    href={albumHref(album.id ?? null)}
                    resolve={() => albumPageFor(videoId, album, [title, artist].filter(Boolean).join(' '))}
                  >
                    {album.name}
                  </PageLink>
                )}
              </span>
            </div>
            <div className="flex flex-none items-center gap-2">
              <FullPlayerVolumeControl />
              <FavoriteButton
                videoId={nowPlaying.videoId}
                className="grid size-8 flex-none place-items-center rounded-full bg-quinary text-primary hover:bg-quaternary"
                size={18}
                likedColor={coverColor?.accent}
              />
            </div>
          </div>

          <Scrubber />
          <Transport />
        </section>

        {showLyrics && (
          <section className="flex min-h-0 animate-fade-in self-stretch" aria-label="Lyrics" data-morph-fade>
            <LyricsPanel variant="full" />
          </section>
        )}
        {showQueue && (
          // Up Next in the right-hand column: the side panel's list, laid out as a column.
          <section
            className="flex min-h-0 animate-fade-in flex-col self-stretch [mask-image:linear-gradient(180deg,#000_calc(100%-80px),transparent)]"
            aria-label="Up Next"
            data-morph-fade
          >
            {remote ? <RemoteUpNext device={remote} /> : <UpNext />}
          </section>
        )}
        {showDevices && (
          <section className="flex min-h-0 animate-fade-in flex-col self-stretch" aria-label="Devices" data-morph-fade>
            <DevicesPanel />
          </section>
        )}
      </div>

      {hasLyrics && (
        <button
          data-morph-fade
          className={`${corner} ot-toggle ${bottomEdge} ${leftEdge} aria-pressed:text-primary`}
          aria-label="Lyrics"
          aria-pressed={showLyrics}
          onClick={() => togglePanel('lyrics')}
        >
          {showLyrics ? <LyricsActiveIcon size={18} /> : <LyricsIcon size={18} />}
        </button>
      )}
      <button
        data-morph-fade
        className={`${corner} ot-toggle ${bottomEdge} ${rightEdge} aria-pressed:text-primary`}
        aria-label="Up Next"
        aria-pressed={showQueue}
        onClick={() => togglePanel('queue')}
      >
        <UpNextIcon size={18} />
      </button>
      <button
        data-morph-fade
        className={`${corner} ot-toggle ${bottomEdge} right-[calc(max(20px,env(safe-area-inset-right,0px))+40px)] max-sm:right-[calc(max(20px,env(safe-area-inset-right,0px))+48px)] aria-pressed:text-primary ${remote ? 'text-key' : ''}`}
        aria-label="Devices"
        aria-pressed={showDevices}
        onClick={() => togglePanel('devices')}
      >
        <MonitorSmartphone size={18} />
      </button>
    </div>
  );
}

