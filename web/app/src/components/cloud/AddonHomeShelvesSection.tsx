import { useEffect, useRef, useState } from 'react';
import { GripVertical, Puzzle } from 'lucide-react';
import { canReadAddonPlaylists } from '@opentune/shared/addons';
import { isAddonAccessible, useAddons } from '@/addons/client';
import {
  arrangeHomeShelves,
  fetchAvailableAddonHomeShelves,
  useAddonHomeShelfPrefs,
  type AddonHomeShelfDescriptor,
} from '@/addons/homeShelves';
import { sortByPlaylistOrder, useAddonPlaylistOrder } from '@/addons/playlistOrder';
import { useCloud } from '@/cloud/store';
import { settingsUi } from '@/pages/settingsStyles';
import { queryClient } from '@/lib/queryClient';

export function AddonHomeShelvesSection() {
  const sourcesKey = useAddons((s) =>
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
  const disabled = useAddonHomeShelfPrefs((s) => s.disabled);
  const order = useAddonHomeShelfPrefs((s) => s.order);
  const setEnabled = useAddonHomeShelfPrefs((s) => s.setEnabled);
  const move = useAddonHomeShelfPrefs((s) => s.move);
  const [available, setAvailable] = useState<AddonHomeShelfDescriptor[]>([]);
  const [drag, setDrag] = useState<{ key: string; y: number; offset: number } | null>(null);
  const rows = useRef(new Map<string, HTMLLIElement>());

  useEffect(() => {
    let active = true;
    if (!sourcesKey) {
      setAvailable([]);
      return;
    }
    void fetchAvailableAddonHomeShelves().then((list) => {
      if (active) setAvailable(list);
    });
    return () => {
      active = false;
    };
  }, [sourcesKey, addonAuthKey]);

  if (available.length === 0) return null;

  const arranged = arrangeHomeShelves(available, { disabled, order });
  const allKeys = arranged.map((s) => s.key);

  const moveToIndex = (key: string, fromIndex: number, toIndex: number) => {
    if (toIndex === fromIndex) return;
    const step = toIndex > fromIndex ? 1 : -1;
    let currentKeys = [...allKeys];
    for (let i = fromIndex; i !== toIndex; i += step) {
      move(key, step, currentKeys);
      const next = [...currentKeys];
      const [item] = next.splice(i, 1);
      next.splice(i + step, 0, item!);
      currentKeys = next;
    }
  };

  return (
    <>
      <h2 className={settingsUi.sectionHeader}>Home shelves (Add-ons)</h2>
      <section className={settingsUi.group} aria-label="Add-on Home shelves">
        <ol className="divide-y divide-divider">
          {arranged.map((shelf, index) => (
            <li
              key={shelf.key}
              ref={(el) => {
                if (el) rows.current.set(shelf.key, el);
                else rows.current.delete(shelf.key);
              }}
              className={`${settingsUi.integrationPlain} !grid-cols-[minmax(0,1fr)_auto] transition-transform`}
              style={
                drag?.key === shelf.key
                  ? { transform: `translateY(${drag.offset}px) scale(1.01)`, position: 'relative', zIndex: 2, transition: 'none' }
                  : undefined
              }
            >
              <span className={settingsUi.rowText}>
                <span>{shelf.title}</span>
                <span className={settingsUi.rowDetail}>{shelf.addonName}</span>
              </span>
              <span className="flex items-center gap-2">
                <input
                  type="checkbox"
                  role="switch"
                  className={settingsUi.switch}
                  checked={shelf.enabled}
                  aria-label={`Show ${shelf.title} on Home`}
                  onChange={(e) => setEnabled(shelf.key, e.target.checked)}
                />
                <button
                  type="button"
                  className="ot-grab touch-none"
                  aria-label={`Reorder ${shelf.title}`}
                  title="Drag to reorder, or use arrow keys"
                  onKeyDown={(e) => {
                    if (e.key === 'ArrowUp' || e.key === 'ArrowDown') {
                      e.preventDefault();
                      move(shelf.key, e.key === 'ArrowUp' ? -1 : 1, allKeys);
                    }
                  }}
                  onPointerDown={(e) => {
                    if (e.button !== 0) return;
                    e.currentTarget.setPointerCapture(e.pointerId);
                    setDrag({ key: shelf.key, y: e.clientY, offset: 0 });
                  }}
                  onPointerMove={(e) => {
                    if (drag?.key === shelf.key) setDrag({ ...drag, offset: e.clientY - drag.y });
                  }}
                  onPointerUp={(e) => {
                    if (drag?.key !== shelf.key) return;
                    const target = arranged.reduce(
                      (closest, item, idx) => {
                        if (item.key === shelf.key) return closest;
                        const box = rows.current.get(item.key)?.getBoundingClientRect();
                        const distance = box ? Math.abs(e.clientY - box.top - box.height / 2) : Infinity;
                        return distance < closest.distance ? { index: idx, distance } : closest;
                      },
                      { index, distance: Math.abs(drag.offset) },
                    );
                    moveToIndex(shelf.key, index, target.index);
                    setDrag(null);
                  }}
                  onPointerCancel={() => setDrag(null)}
                  onLostPointerCapture={() => setDrag(null)}
                >
                  <GripVertical size={20} />
                </button>
              </span>
            </li>
          ))}
        </ol>
      </section>
      <p className={settingsUi.footer}>
        All add-on Home shelves are enabled by default. Drag the handle to reorder or toggle any shelf off here.
      </p>
    </>
  );
}

export function AddonPlaylistOrderSection() {
  const sources = useAddons((s) => s.sources);
  const order = useAddonPlaylistOrder((s) => s.order);
  const move = useAddonPlaylistOrder((s) => s.move);
  const [drag, setDrag] = useState<{ id: string; y: number; offset: number } | null>(null);
  const rows = useRef(new Map<string, HTMLLIElement>());

  const playlistAddons = sortByPlaylistOrder(
    sources.filter((s) => isAddonAccessible(s) && (s.protocolVersion ?? 1) >= 2 && canReadAddonPlaylists(s.capabilities)),
    (s) => (s.addonId || s.id).toLowerCase(),
    order,
  );

  if (playlistAddons.length < 2) return null;

  const allIds = playlistAddons.map((s) => (s.addonId || s.id).toLowerCase());

  const commitMove = (addonId: string, toIndex: number) => {
    move(addonId, toIndex, allIds);
    void queryClient.invalidateQueries({ queryKey: ['addon', 'library', 'playlist-groups'] });
  };

  return (
    <>
      <h2 className={settingsUi.sectionHeader}>Playlist order (Add-ons)</h2>
      <section className={settingsUi.group} aria-label="Playlist add-on order">
        <ol className="divide-y divide-divider">
          {playlistAddons.map((s, index) => {
            const addonId = (s.addonId || s.id).toLowerCase();
            return (
              <li
                key={addonId}
                ref={(el) => {
                  if (el) rows.current.set(addonId, el);
                  else rows.current.delete(addonId);
                }}
                className={`${settingsUi.integration} transition-transform`}
                style={
                  drag?.id === addonId
                    ? { transform: `translateY(${drag.offset}px) scale(1.01)`, position: 'relative', zIndex: 2, transition: 'none' }
                    : undefined
                }
              >
                <span className={settingsUi.integrationIcon} style={{ backgroundColor: 'rgba(255,255,255,0.08)' }}>
                  {s.iconUrl ? <img src={s.iconUrl} alt="" className="size-5 object-contain" /> : <Puzzle size={15} />}
                </span>
                <span className={settingsUi.rowText}>
                  <span>{s.name}</span>
                  <span className={settingsUi.rowDetail}>Position {index + 1} in sidebar &amp; library</span>
                </span>
                <button
                  type="button"
                  className="ot-grab touch-none"
                  aria-label={`Reorder ${s.name} playlists`}
                  title="Drag to reorder, or use arrow keys"
                  onKeyDown={(e) => {
                    if (e.key === 'ArrowUp' || e.key === 'ArrowDown') {
                      e.preventDefault();
                      commitMove(addonId, index + (e.key === 'ArrowUp' ? -1 : 1));
                    }
                  }}
                  onPointerDown={(e) => {
                    if (e.button !== 0) return;
                    e.currentTarget.setPointerCapture(e.pointerId);
                    setDrag({ id: addonId, y: e.clientY, offset: 0 });
                  }}
                  onPointerMove={(e) => {
                    if (drag?.id === addonId) setDrag({ ...drag, offset: e.clientY - drag.y });
                  }}
                  onPointerUp={(e) => {
                    if (drag?.id !== addonId) return;
                    const target = playlistAddons.reduce(
                      (closest, item, idx) => {
                        const itemId = (item.addonId || item.id).toLowerCase();
                        if (itemId === addonId) return closest;
                        const box = rows.current.get(itemId)?.getBoundingClientRect();
                        const distance = box ? Math.abs(e.clientY - box.top - box.height / 2) : Infinity;
                        return distance < closest.distance ? { index: idx, distance } : closest;
                      },
                      { index, distance: Math.abs(drag.offset) },
                    );
                    commitMove(addonId, target.index);
                    setDrag(null);
                  }}
                  onPointerCancel={() => setDrag(null)}
                  onLostPointerCapture={() => setDrag(null)}
                >
                  <GripVertical size={20} />
                </button>
              </li>
            );
          })}
        </ol>
      </section>
      <p className={settingsUi.footer}>
        Drag the handle to choose which add-on&apos;s playlists appear first in the sidebar and mobile Library.
      </p>
    </>
  );
}
