import { create } from 'zustand';
import {
  encodeAddonItemId,
  endpoint,
  type Addon,
  type AddonPlaylist,
  type CatalogTrack,
} from '@opentune/shared/addons';
import type { MusicItem, Shelf } from '@/data/music/types';
import {
  addonPlaylistToMusicItem,
  fetchJson,
  getAddonAuthToken,
  isAddonAccessible,
  useAddons,
} from './client';

export interface AddonHomeShelfDescriptor {
  /** Stable cross-addon key: `${addonId}:${shelfId}` */
  key: string;
  addonId: string;
  addonName: string;
  addonUrl: string;
  iconUrl: string | null;
  shelfId: string;
  title: string;
  personalized: boolean;
}

interface ShelfPrefsState {
  /** Keys explicitly turned OFF by the user. All shelves are ON by default. */
  disabled: string[];
  /** Custom display order of shelf keys. New/unlisted shelves append in natural order. */
  order: string[];
  setEnabled: (key: string, enabled: boolean) => void;
  move: (key: string, offset: number, allKeys: string[]) => void;
  hydrate: (disabled: string[], order: string[]) => void;
}

const PREFS_KEY = 'opentune:addon-home-shelves';

function loadPrefs(): { disabled: string[]; order: string[] } {
  try {
    const raw = JSON.parse(localStorage.getItem(PREFS_KEY) ?? '{}') as { disabled?: unknown; order?: unknown };
    return {
      disabled: Array.isArray(raw.disabled) ? raw.disabled.filter((x): x is string => typeof x === 'string') : [],
      order: Array.isArray(raw.order) ? raw.order.filter((x): x is string => typeof x === 'string') : [],
    };
  } catch {
    return { disabled: [], order: [] };
  }
}

function savePrefs(disabled: string[], order: string[]): void {
  try {
    localStorage.setItem(PREFS_KEY, JSON.stringify({ disabled, order }));
  } catch {
    /* keep in memory */
  }
}

const initial = loadPrefs();

export const useAddonHomeShelfPrefs = create<ShelfPrefsState>((set, get) => ({
  disabled: initial.disabled,
  order: initial.order,
  setEnabled: (key, enabled) => {
    const cur = get().disabled;
    const next = enabled ? cur.filter((k) => k !== key) : cur.includes(key) ? cur : [...cur, key];
    savePrefs(next, get().order);
    set({ disabled: next });
  },
  move: (key, offset, allKeys) => {
    const baseOrder = orderedKeys(allKeys, get().order);
    const idx = baseOrder.indexOf(key);
    if (idx < 0) return;
    const target = Math.max(0, Math.min(baseOrder.length - 1, idx + offset));
    if (target === idx) return;
    const next = [...baseOrder];
    const [item] = next.splice(idx, 1);
    next.splice(target, 0, item!);
    savePrefs(get().disabled, next);
    set({ order: next });
  },
  hydrate: (disabled: string[], order: string[]) => {
    savePrefs(disabled, order);
    set({ disabled, order });
  },
}));

export function orderedKeys(availableKeys: string[], preferredOrder: string[]): string[] {
  const availableSet = new Set(availableKeys);
  const kept = preferredOrder.filter((k) => availableSet.has(k));
  const keptSet = new Set(kept);
  const remaining = availableKeys.filter((k) => !keptSet.has(k));
  return [...kept, ...remaining];
}

export function arrangeHomeShelves(
  available: AddonHomeShelfDescriptor[],
  prefs: { disabled: string[]; order: string[] },
): Array<AddonHomeShelfDescriptor & { enabled: boolean }> {
  const byKey = new Map(available.map((s) => [s.key, s]));
  const keys = orderedKeys(
    available.map((s) => s.key),
    prefs.order,
  );
  const disabledSet = new Set(prefs.disabled);
  return keys.map((k) => {
    const d = byKey.get(k)!;
    return { ...d, enabled: !disabledSet.has(k) };
  });
}

function homeAddons(): Addon[] {
  return useAddons.getState().sources.filter(
    (s) => isAddonAccessible(s) && (s.protocolVersion ?? 1) >= 2 && (s.capabilities ?? []).includes('home'),
  );
}

/** Discovers all available Home shelves from enabled Protocol v2 `home` add-ons. */
export async function fetchAvailableAddonHomeShelves(): Promise<AddonHomeShelfDescriptor[]> {
  const sources = homeAddons();
  if (sources.length === 0) return [];
  const settled = await Promise.allSettled(
    sources.map(async (source): Promise<AddonHomeShelfDescriptor[]> => {
      const addonId = source.addonId || source.id;
      const authToken = getAddonAuthToken(addonId);
      const res = (await fetchJson(endpoint(source.url, 'home/shelves'), { authToken })) as {
        shelves?: Array<{ id?: string; title?: string; personalized?: boolean }>;
      };
      return (res.shelves ?? [])
        .filter((s): s is { id: string; title: string; personalized?: boolean } =>
          Boolean(s && typeof s.id === 'string' && s.id && typeof s.title === 'string' && s.title),
        )
        .map((s) => ({
          key: `${addonId}:${s.id}`,
          addonId,
          addonName: source.name,
          addonUrl: source.url,
          iconUrl: source.iconUrl ?? null,
          shelfId: s.id,
          title: s.title,
          personalized: Boolean(s.personalized),
        }));
    }),
  );
  const out: AddonHomeShelfDescriptor[] = [];
  for (const r of settled) {
    if (r.status === 'fulfilled') out.push(...r.value);
  }
  return out;
}

function toMusicItem(addonId: string, addonName: string, t: CatalogTrack): MusicItem {
  const artistName = t.artist || addonName;
  return {
    kind: 'song',
    id: encodeAddonItemId(addonId, t.id),
    title: t.title,
    subtitle: artistName,
    artists: [{ name: artistName, id: t.artistId ? encodeAddonItemId(addonId, `artist:${t.artistId}`) : null }],
    album: t.album ? { name: t.album, id: t.albumId ? encodeAddonItemId(addonId, `album:${t.albumId}`) : null } : null,
    thumbnail: t.artworkURL ?? null,
    wide: false,
    durationSec: Number.isFinite(t.duration) && t.duration > 0 ? Math.round(t.duration) : null,
    explicit: Boolean(t.explicit),
  };
}

/** Fetches the track & playlist rows for all enabled add-on Home shelves in the user's chosen order. */
export async function fetchEnabledAddonHomeShelves(limit = 16): Promise<Shelf[]> {
  const available = await fetchAvailableAddonHomeShelves();
  if (available.length === 0) return [];
  const prefs = useAddonHomeShelfPrefs.getState();
  const enabled = arrangeHomeShelves(available, prefs).filter((s) => s.enabled);
  if (enabled.length === 0) return [];

  const settled = await Promise.allSettled(
    enabled.map(async (desc): Promise<Shelf | null> => {
      const authToken = getAddonAuthToken(desc.addonId);
      const res = (await fetchJson(
        endpoint(desc.addonUrl, `home/shelves/${encodeURIComponent(desc.shelfId)}`, { limit: String(limit) }),
        { authToken },
      )) as { tracks?: CatalogTrack[]; playlists?: AddonPlaylist[]; shelf?: { title?: string } };
      const playlistItems = (res.playlists ?? [])
        .filter((p) => p && p.id && p.title)
        .map((p) => addonPlaylistToMusicItem(desc.addonId, desc.addonName, p));
      const trackItems = (res.tracks ?? [])
        .filter((t) => t && t.id && t.title && t.playable !== false)
        .map((t) => toMusicItem(desc.addonId, desc.addonName, t));
      const items = [...playlistItems, ...trackItems];
      if (items.length === 0) return null;
      return {
        title: res.shelf?.title || desc.title,
        strapline: desc.iconUrl ? null : desc.addonName,
        iconUrl: desc.iconUrl,
        layout: 'square',
        items,
        seeAll: null,
      };
    }),
  );

  const shelves: Shelf[] = [];
  for (const r of settled) {
    if (r.status === 'fulfilled' && r.value !== null) shelves.push(r.value);
  }
  return shelves;
}
