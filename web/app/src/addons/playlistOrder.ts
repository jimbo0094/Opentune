import { create } from 'zustand';

const STORAGE_KEY = 'opentune:addon-playlist-order';

function loadOrder(): string[] {
  try {
    const raw = JSON.parse(localStorage.getItem(STORAGE_KEY) || '[]');
    if (Array.isArray(raw)) return raw.filter((x): x is string => typeof x === 'string' && x.length > 0);
  } catch {
    /* ignore */
  }
  return [];
}

function saveOrder(order: string[]) {
  try {
    localStorage.setItem(STORAGE_KEY, JSON.stringify(order));
  } catch {
    /* ignore */
  }
}

interface PlaylistOrderState {
  order: string[];
  move: (addonId: string, toIndex: number, allIds: string[]) => void;
  hydrate: (order: string[]) => void;
}

export const useAddonPlaylistOrder = create<PlaylistOrderState>((set) => ({
  order: loadOrder(),
  move: (addonId, toIndex, allIds) =>
    set((state) => {
      const merged = [...state.order.filter((id) => allIds.includes(id)), ...allIds.filter((id) => !state.order.includes(id))];
      const from = merged.indexOf(addonId);
      if (from < 0) return state;
      const target = Math.max(0, Math.min(merged.length - 1, toIndex));
      if (from === target) return state;
      const next = [...merged];
      const [item] = next.splice(from, 1);
      next.splice(target, 0, item!);
      saveOrder(next);
      return { order: next };
    }),
  hydrate: (order) => {
    const clean = order.map((x) => x.trim().toLowerCase()).filter(Boolean);
    saveOrder(clean);
    set({ order: clean });
  },
}));

export function sortByPlaylistOrder<T>(items: T[], getId: (item: T) => string, order: string[]): T[] {
  if (!order.length) return items;
  const idx = new Map(order.map((id, i) => [id.toLowerCase(), i]));
  return [...items].sort((a, b) => {
    const ia = idx.get(getId(a).toLowerCase()) ?? Number.MAX_SAFE_INTEGER;
    const ib = idx.get(getId(b).toLowerCase()) ?? Number.MAX_SAFE_INTEGER;
    return ia - ib;
  });
}
