import { useEffect, useState } from 'react';
import { ArrowDown, ArrowUp } from 'lucide-react';
import { useAddons } from '@/addons/client';
import {
  arrangeHomeShelves,
  fetchAvailableAddonHomeShelves,
  useAddonHomeShelfPrefs,
  type AddonHomeShelfDescriptor,
} from '@/addons/homeShelves';
import { useCloud } from '@/cloud/store';
import { settingsUi } from '@/pages/settingsStyles';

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

  return (
    <>
      <h2 className={settingsUi.sectionHeader}>Home shelves (Add-ons)</h2>
      <section className={`${settingsUi.group} divide-y divide-divider`} aria-label="Add-on Home shelves">
        {arranged.map((shelf, index) => (
          <div key={shelf.key} className={`${settingsUi.integrationPlain} !grid-cols-[minmax(0,1fr)_auto]`}>
            <span className={settingsUi.rowText}>
              <span>{shelf.title}</span>
              <span className={settingsUi.rowDetail}>{shelf.addonName}</span>
            </span>
            <span className="flex items-center gap-1.5">
              <button
                type="button"
                className={settingsUi.inlineButton}
                disabled={index === 0}
                aria-label={`Move ${shelf.title} up`}
                onClick={() => move(shelf.key, -1, allKeys)}
              >
                <ArrowUp size={14} />
              </button>
              <button
                type="button"
                className={settingsUi.inlineButton}
                disabled={index === arranged.length - 1}
                aria-label={`Move ${shelf.title} down`}
                onClick={() => move(shelf.key, 1, allKeys)}
              >
                <ArrowDown size={14} />
              </button>
              <input
                type="checkbox"
                role="switch"
                className={settingsUi.switch}
                checked={shelf.enabled}
                aria-label={`Show ${shelf.title} on Home`}
                onChange={(e) => setEnabled(shelf.key, e.target.checked)}
              />
            </span>
          </div>
        ))}
      </section>
      <p className={settingsUi.footer}>
        All add-on Home shelves are enabled by default. Turn off any shelf you don&apos;t want or change their order here.
      </p>
    </>
  );
}
