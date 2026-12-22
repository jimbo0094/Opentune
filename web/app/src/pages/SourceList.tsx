import { GripVertical, Puzzle } from 'lucide-react';
import { useRef, useState } from 'react';
import { allowSource, useAddons } from '@/addons/client';
import { cloudApi } from '@/cloud/api';
import type { Addon } from '@opentune/shared/addons';
import { settingsUi } from './settingsStyles';

export function isUpgradeableAddon(s: Addon): boolean {
  const caps = s.capabilities ?? [];
  return (s.protocolVersion ?? 1) < 2 || (Boolean(s.upgradeable) && caps.includes('audio_source') && !caps.includes('metadata'));
}

function AddonIcon({ iconUrl }: { iconUrl?: string | null }) {
  return (
    <span className="ot-source-icon">
      {iconUrl ? (
        <img src={iconUrl} alt="" className="size-5 object-contain" />
      ) : (
        <Puzzle size={16} />
      )}
    </span>
  );
}

function toggleSource(s: Addon, enabled: boolean, all: Addon[], update: (next: Addon[]) => void) {
  update(all.map((x) => (x.id === s.id ? { ...x, enabled } : x)));
  if (s.id.startsWith('cloud:')) {
    const serverId = s.id.slice('cloud:'.length);
    if (serverId) void cloudApi.setServerAddonPreference(serverId, enabled).catch(() => {});
  }
}

/** Priority-ordered audio upgrade sources (shown ABOVE YouTube Music). */
export function SourceList() {
  const { sources, update, locked } = useAddons();
  const upgradeable = sources.filter(isUpgradeableAddon);
  const [drag, setDrag] = useState<{ id: string; y: number; offset: number } | null>(null);
  const rows = useRef(new Map<string, HTMLLIElement>());
  const [notice, setNotice] = useState('');

  const move = (from: number, to: number) => {
    const all = [...useAddons.getState().sources];
    const up = all.filter(isUpgradeableAddon);
    const standalone = all.filter((s) => !isUpgradeableAddon(s));
    if (from < 0 || to < 0 || to >= up.length) return;
    const item = up.splice(from, 1)[0]!;
    up.splice(to, 0, item);
    update([...up, ...standalone]);
    setNotice(`${item.name} moved to position ${to + 1}`);
  };

  if (upgradeable.length === 0) return null;

  return (
    <>
      <p role="status" className="sr-only">{notice}</p>
      <ol className="ot-source-list">
        {upgradeable.map((s, i) => (
          <li
            key={s.id}
            ref={(el) => {
              if (el) rows.current.set(s.id, el);
              else rows.current.delete(s.id);
            }}
            className="ot-source-row"
            data-dragging={drag?.id === s.id}
            style={
              drag?.id === s.id
                ? { transform: `translateY(${drag.offset}px) scale(1.02)`, transition: 'background .18s, box-shadow .18s' }
                : undefined
            }
          >
            <span className="ot-source-index">{i + 1}</span>
            <AddonIcon iconUrl={s.iconUrl} />
            <div>
              <strong>{s.name}</strong>
              <small>
                {s.admin ? 'Added by admin · ' : ''}
                {s.ownerOff
                  ? 'Paused by admin'
                  : !s.enabled
                    ? 'Off'
                    : locked.includes(s.id)
                      ? 'Needs your OK in the extension'
                      : 'best available FLAC'}
              </small>
              {s.enabled && !s.ownerOff && locked.includes(s.id) && (
                <button
                  type="button"
                  className="ot-allow"
                  onClick={() =>
                    void allowSource(s.url)
                      .then(() => setNotice(`Press Allow in the extension tab for ${s.name}`))
                      .catch((e) => setNotice(e instanceof Error ? e.message : 'Permission unavailable'))
                  }
                >
                  Allow
                </button>
              )}
            </div>
            <input
              type="checkbox"
              role="switch"
              className={settingsUi.switch}
              aria-label={`Enable ${s.name}`}
              disabled={s.ownerOff}
              checked={s.enabled && !s.ownerOff}
              onChange={(e) => toggleSource(s, e.target.checked, sources, update)}
            />
            <button
              className="ot-grab"
              aria-label={`Reorder ${s.name}`}
              title="Drag to reorder, or use arrow keys"
              onKeyDown={(e) => {
                if (e.key === 'ArrowUp' || e.key === 'ArrowDown') {
                  e.preventDefault();
                  move(i, i + (e.key === 'ArrowUp' ? -1 : 1));
                }
              }}
              onPointerDown={(e) => {
                if (e.button !== 0) return;
                e.currentTarget.setPointerCapture(e.pointerId);
                setDrag({ id: s.id, y: e.clientY, offset: 0 });
              }}
              onPointerMove={(e) => {
                if (drag?.id === s.id) setDrag({ ...drag, offset: e.clientY - drag.y });
              }}
              onPointerUp={(e) => {
                if (drag?.id !== s.id) return;
                const target = upgradeable.reduce(
                  (closest, item, index) => {
                    if (item.id === s.id) return closest;
                    const box = rows.current.get(item.id)?.getBoundingClientRect();
                    const distance = box ? Math.abs(e.clientY - box.top - box.height / 2) : Infinity;
                    return distance < closest.distance ? { index, distance } : closest;
                  },
                  { index: i, distance: Math.abs(drag.offset) },
                );
                move(i, target.index);
                setDrag(null);
              }}
              onPointerCancel={() => setDrag(null)}
              onLostPointerCapture={() => setDrag(null)}
            >
              <GripVertical size={20} />
            </button>
            <details>
              <summary>Source options</summary>
              <button disabled={i === 0} onClick={() => move(i, i - 1)}>Move up</button>
              <button disabled={i === upgradeable.length - 1} onClick={() => move(i, i + 1)}>Move down</button>
              {!s.admin && <button onClick={() => update(sources.filter((x) => x.id !== s.id))}>Remove</button>}
            </details>
          </li>
        ))}
      </ol>
    </>
  );
}

/** Standalone / non-upgradeable add-ons (shown BELOW YouTube Music — order doesn't affect quality upgrades). */
export function StandaloneSourceList() {
  const { sources, update } = useAddons();
  const standalone = sources.filter((s) => !isUpgradeableAddon(s));
  if (standalone.length === 0) return null;

  return (
    <div className="divide-y divide-divider border-t-[0.5px] border-divider">
      {standalone.map((s) => (
        <div key={s.id} className={settingsUi.integration}>
          <span className={settingsUi.integrationIcon} style={{ backgroundColor: 'rgba(255,255,255,0.08)' }}>
            {s.iconUrl ? <img src={s.iconUrl} alt="" className="size-5 object-contain" /> : <Puzzle size={15} />}
          </span>
          <span className={settingsUi.rowText}>
            <span>{s.name}</span>
            <span className={settingsUi.rowDetail}>
              {s.admin ? 'Added by admin · ' : ''}
              {s.ownerOff
                ? 'Paused by admin'
                : !s.enabled
                  ? 'Off'
                  : (s.capabilities ?? ['audio_source']).join(' · ')}
            </span>
          </span>
          <span className="flex items-center gap-2">
            {!s.admin && (
              <button
                type="button"
                className={settingsUi.inlineButton}
                onClick={() => update(sources.filter((x) => x.id !== s.id))}
              >
                Remove
              </button>
            )}
            <input
              type="checkbox"
              role="switch"
              className={settingsUi.switch}
              aria-label={`Enable ${s.name}`}
              disabled={s.ownerOff}
              checked={s.enabled && !s.ownerOff}
              onChange={(e) => toggleSource(s, e.target.checked, sources, update)}
            />
          </span>
        </div>
      ))}
    </div>
  );
}
