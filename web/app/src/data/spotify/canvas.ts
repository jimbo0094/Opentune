import { useQuery } from '@tanstack/react-query';
import { useSyncExternalStore } from 'react';
import { create } from 'zustand';
import { persist } from 'zustand/middleware';
import { fetchAddonCanvas, getCanvasAddons, useAddons } from '@/addons/client';
import { useCloud } from '@/cloud/store';
import { usePlayer } from '@/state/player';

/** Canvas display preference: whether to show looping Canvas video behind lyrics. */
export const useSpotifySettings = create<{ canvas: boolean; setCanvas: (on: boolean) => void }>()(
  persist((set) => ({ canvas: true, setCanvas: (canvas) => set({ canvas }) }), { name: 'opentune:spotify', version: 1 }),
);

const reducedMotion = typeof matchMedia === 'function' ? matchMedia('(prefers-reduced-motion: reduce)') : null;
export function useReducedMotion(): boolean {
  return useSyncExternalStore(
    (onChange) => {
      reducedMotion?.addEventListener('change', onChange);
      return () => reducedMotion?.removeEventListener('change', onChange);
    },
    () => reducedMotion?.matches ?? false,
  );
}

/** Save-Data, or a cellular link where the browser says so (Network Information API, Chromium only). */
export function metered(): boolean {
  const connection = (navigator as Navigator & { connection?: { saveData?: boolean; type?: string } }).connection;
  return !!connection?.saveData || connection?.type === 'cellular';
}

/**
 * The playing track's Canvas: looked up from enabled Protocol v2 `canvas` add-ons
 * only when the setting is on, no reduced motion, and not on a metered connection.
 */
export function useCanvas(): string | null {
  const sources = useAddons((s) => s.sources);
  const addonAuth = useCloud((s) => s.vault.addon_auth);
  const hasCanvasAddon = getCanvasAddons(sources).length > 0;
  const enabled = useSpotifySettings((s) => s.canvas);
  const still = useReducedMotion();
  const track = usePlayer((s) => s.nowPlaying);
  const allowed = hasCanvasAddon && enabled && !still && !metered();
  const query = useQuery({
    queryKey: ['addon', 'canvas', track?.videoId ?? '', addonAuth ? 'auth' : 'pub'],
    queryFn: () => fetchAddonCanvas(track!),
    enabled: allowed && !!track?.title,
    staleTime: Infinity,
    gcTime: 30 * 60_000,
    retry: false,
  });
  return allowed && track ? (query.data ?? null) : null;
}
