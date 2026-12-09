import { create } from 'zustand';
import { LYRICS_SOURCES, orderedSources, type LyricsSourceId } from './sources';

/**
 * Which lyric providers are asked, and in what order (the desktop's lyric
 * settings). Kept in localStorage; a source added in a later build lands
 * where a fresh install would put it (sources.orderedSources).
 */
interface LyricsSettings {
  order: LyricsSourceId[];
  disabled: LyricsSourceId[];
  /** Keep looking past a line-timed answer for a word-timed one (LyricsRepository.prioritizeSyllableSync). */
  preferSyllables: boolean;
  /** PaxSenix's Spotify and Musixmatch routes need the user's own key. */
  paxsenixKey: string;
  setEnabled: (id: LyricsSourceId, on: boolean) => void;
  move: (id: LyricsSourceId, by: -1 | 1) => void;
  setPreferSyllables: (on: boolean) => void;
  setPaxsenixKey: (key: string) => void;
  applyRemote: (remote: { order?: string[]; disabled?: string[]; preferWordSynced?: boolean; preferSyllables?: boolean; paxsenixKey?: string }) => void;
  reset: () => void;
}

const KEY = 'opentune:lyrics';
type Saved = Pick<LyricsSettings, 'order' | 'disabled' | 'preferSyllables' | 'paxsenixKey'>;

const DEFAULTS: Saved = {
  order: LYRICS_SOURCES.map((s) => s.id),
  // The keyed routes do nothing without a key; off until one is entered.
  disabled: ['paxsenix-spotify', 'paxsenix-musixmatch'],
  preferSyllables: true,
  paxsenixKey: '',
};

function load(): Saved {
  try {
    const saved = JSON.parse(localStorage.getItem(KEY) ?? '{}') as Partial<Saved>;
    return { ...DEFAULTS, ...saved, order: orderedSources(saved.order ?? DEFAULTS.order) };
  } catch {
    return DEFAULTS;
  }
}

export const useLyricsSettings = create<LyricsSettings>()((set, get) => {
  const save = (change: Partial<Saved>) => {
    set(change);
    const { order, disabled, preferSyllables, paxsenixKey } = get();
    try {
      if (typeof localStorage !== 'undefined' && typeof localStorage.setItem === 'function') {
        localStorage.setItem(KEY, JSON.stringify({ order, disabled, preferSyllables, paxsenixKey }));
      }
    } catch {
      // Ignore storage errors in non-browser environments
    }
  };
  return {
    ...load(),
    setEnabled: (id, on) => save({ disabled: on ? get().disabled.filter((d) => d !== id) : [...new Set([...get().disabled, id])] }),
    move: (id, by) => {
      const order = [...get().order];
      const at = order.indexOf(id);
      const to = at + by;
      if (at < 0 || to < 0 || to >= order.length) return;
      [order[at], order[to]] = [order[to]!, order[at]!];
      save({ order });
    },
    setPreferSyllables: (preferSyllables) => save({ preferSyllables }),
    setPaxsenixKey: (paxsenixKey) => save({ paxsenixKey: paxsenixKey.trim() }),
    applyRemote: (remote) => {
      const cur = get();
      const nextOrder = Array.isArray(remote.order) ? orderedSources(remote.order) : cur.order;
      const validIds = new Set<string>(LYRICS_SOURCES.map((s) => s.id));
      const nextDisabled = Array.isArray(remote.disabled)
        ? ([...new Set(remote.disabled)].filter((id) => validIds.has(id)) as LyricsSourceId[])
        : cur.disabled;
      const nextPrefer =
        typeof remote.preferWordSynced === 'boolean'
          ? remote.preferWordSynced
          : typeof remote.preferSyllables === 'boolean'
            ? remote.preferSyllables
            : cur.preferSyllables;
      const nextKey = typeof remote.paxsenixKey === 'string' ? remote.paxsenixKey.trim() : cur.paxsenixKey;
      if (
        nextOrder.join(',') === cur.order.join(',') &&
        nextDisabled.join(',') === cur.disabled.join(',') &&
        nextPrefer === cur.preferSyllables &&
        nextKey === cur.paxsenixKey
      ) {
        return;
      }
      save({
        order: nextOrder,
        disabled: nextDisabled,
        preferSyllables: nextPrefer,
        paxsenixKey: nextKey,
      });
    },
    reset: () => save(DEFAULTS),
  };
});

/** The sources that will be asked, in the order they're asked. */
export function enabledSources(): LyricsSourceId[] {
  const { order, disabled } = useLyricsSettings.getState();
  return order.filter((id) => !disabled.includes(id));
}
