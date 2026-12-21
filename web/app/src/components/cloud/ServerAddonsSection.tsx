import { useCallback, useEffect, useState } from 'react';
import { Plus, Puzzle, RefreshCw, Trash2 } from 'lucide-react';
import { cloudApi } from '@/cloud/api';
import type { CloudAddonMode, CloudServerAddon, CloudUserServerAddon } from '@/cloud/types';
import { syncServerAddons } from '@/addons/client';
import { settingsUi } from '@/pages/settingsStyles';

const field =
  'w-full rounded-[10px] border border-divider bg-quaternary px-3 py-2 type-body text-primary placeholder:text-tertiary focus:border-key focus:outline-none';
const primaryBtn =
  'inline-flex items-center justify-center gap-1.5 rounded-[10px] bg-key px-3.5 py-2 type-callout-emphasized text-white transition-opacity hover:opacity-90 disabled:opacity-45';
const secondaryBtn =
  'inline-flex items-center justify-center gap-1.5 rounded-[10px] bg-quaternary px-3 py-1.5 type-callout-emphasized text-primary transition-colors hover:bg-tertiary/30 disabled:opacity-45';

export function ServerAddonsSection({ isAdmin }: { isAdmin: boolean }) {
  const [userAddons, setUserAddons] = useState<CloudUserServerAddon[]>([]);
  const [adminAddons, setAdminAddons] = useState<CloudServerAddon[]>([]);
  const [url, setUrl] = useState('');
  const [mode, setMode] = useState<CloudAddonMode>('auto_enable');
  const [busy, setBusy] = useState(false);
  const [notice, setNotice] = useState<string | null>(null);

  const load = useCallback(async () => {
    try {
      const res = await cloudApi.listServerAddons();
      setUserAddons(res.addons);
    } catch {
      /* ignore */
    }
    if (isAdmin) {
      try {
        const res = await cloudApi.listAdminServerAddons();
        setAdminAddons(res.addons);
      } catch {
        /* ignore */
      }
    }
  }, [isAdmin]);

  useEffect(() => {
    void load();
  }, [load]);

  const handleToggleUser = async (addon: CloudUserServerAddon, nextEnabled: boolean) => {
    setNotice(null);
    try {
      await cloudApi.setServerAddonPreference(addon.id, nextEnabled);
      await syncServerAddons();
      await load();
    } catch (e) {
      setNotice(e instanceof Error ? e.message : 'Could not update preference');
    }
  };

  const handleAdminAdd = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!url.trim()) return;
    setBusy(true);
    setNotice(null);
    try {
      const res = await cloudApi.addAdminServerAddon({ url: url.trim(), mode, enabled: true });
      setUrl('');
      setNotice(`Added ${res.addon.name} (${mode === 'auto_enable' ? 'Auto-enabled for all users' : 'Published to catalog'})`);
      await syncServerAddons();
      await load();
    } catch (err) {
      setNotice(err instanceof Error ? err.message : 'Could not add server add-on');
    } finally {
      setBusy(false);
    }
  };

  const handleAdminToggleMode = async (addon: CloudServerAddon) => {
    const nextMode: CloudAddonMode = addon.mode === 'auto_enable' ? 'catalog' : 'auto_enable';
    try {
      await cloudApi.updateAdminServerAddon(addon.id, { mode: nextMode });
      await syncServerAddons();
      await load();
    } catch (err) {
      setNotice(err instanceof Error ? err.message : 'Could not update add-on mode');
    }
  };

  const handleAdminToggleEnabled = async (addon: CloudServerAddon) => {
    try {
      await cloudApi.updateAdminServerAddon(addon.id, { enabled: !addon.enabled });
      await syncServerAddons();
      await load();
    } catch (err) {
      setNotice(err instanceof Error ? err.message : 'Could not update add-on');
    }
  };

  const handleAdminRefresh = async (addon: CloudServerAddon) => {
    try {
      await cloudApi.refreshAdminServerAddon(addon.id);
      await syncServerAddons();
      await load();
      setNotice(`Refreshed manifest for ${addon.name}`);
    } catch (err) {
      setNotice(err instanceof Error ? err.message : 'Could not refresh manifest');
    }
  };

  const handleAdminDelete = async (addon: CloudServerAddon) => {
    try {
      await cloudApi.deleteAdminServerAddon(addon.id);
      await syncServerAddons();
      await load();
      setNotice(`Removed ${addon.name}`);
    } catch (err) {
      setNotice(err instanceof Error ? err.message : 'Could not remove add-on');
    }
  };

  return (
    <>
      {/* User-facing Server Add-on Catalog */}
      {userAddons.length > 0 && (
        <>
          <h3 className={settingsUi.sectionHeader}>Server Add-ons</h3>
          <section className={`${settingsUi.group} divide-y divide-divider`}>
            {userAddons.map((addon) => (
              <label key={addon.id} className={`${settingsUi.integration} cursor-pointer`}>
                <span className={settingsUi.integrationIcon} style={{ backgroundColor: 'rgba(255,255,255,0.08)' }}>
                  <Puzzle size={15} />
                </span>
                <span className={settingsUi.rowText}>
                  <span>
                    {addon.name}{' '}
                    <span className="ml-1 rounded bg-quaternary px-1.5 py-0.5 type-caption-2 text-secondary">
                      {addon.mode === 'auto_enable' ? 'Default' : 'Catalog'}
                    </span>
                  </span>
                  <span className={settingsUi.rowDetail}>
                    {addon.description || addon.capabilities.join(' · ')}
                  </span>
                </span>
                <input
                  type="checkbox"
                  role="switch"
                  className={settingsUi.switch}
                  checked={addon.userEnabled}
                  onChange={(e) => void handleToggleUser(addon, e.target.checked)}
                />
              </label>
            ))}
          </section>
        </>
      )}

      {/* Admin Add-on Management */}
      {isAdmin && (
        <>
          <h3 className={settingsUi.sectionHeader}>Manage Server Add-ons (Admin)</h3>
          <section className={`${settingsUi.group} flex flex-col gap-3 p-4`}>
            <p className="type-callout text-secondary">
              Register standalone add-on URLs for everyone on this server. Choose <strong>Auto-enable</strong> to push
              an add-on to all users automatically, or <strong>Catalog</strong> to let users opt in themselves.
            </p>
            <form className="flex flex-wrap gap-2" onSubmit={(e) => void handleAdminAdd(e)}>
              <input
                type="url"
                required
                className={`${field} min-w-52 flex-1`}
                placeholder="https://soundcloud.example.com"
                value={url}
                onChange={(e) => setUrl(e.currentTarget.value)}
              />
              <select
                className={`${field} w-auto`}
                value={mode}
                onChange={(e) => setMode(e.currentTarget.value as CloudAddonMode)}
                aria-label="Distribution mode"
              >
                <option value="auto_enable">Auto-enable for all</option>
                <option value="catalog">Server Catalog (opt-in)</option>
              </select>
              <button type="submit" className={primaryBtn} disabled={busy || !url.trim()}>
                <Plus size={15} /> {busy ? 'Checking…' : 'Add Add-on'}
              </button>
            </form>

            {notice && <p className="type-callout text-primary">{notice}</p>}

            {adminAddons.length > 0 && (
              <ul className="divide-y divide-divider rounded-[12px] bg-quaternary/60">
                {adminAddons.map((addon) => (
                  <li key={addon.id} className="flex flex-wrap items-center justify-between gap-2 px-3 py-2.5">
                    <div className="min-w-0 flex-1">
                      <p className="truncate type-callout-emphasized text-primary">
                        {addon.name}
                        <span className="ml-1.5 rounded bg-tertiary/20 px-1.5 py-0.5 type-caption-2 text-secondary">
                          v{addon.protocolVersion}
                        </span>
                        {!addon.enabled && (
                          <span className="ml-1.5 rounded bg-red-500/20 px-1.5 py-0.5 type-caption-2 text-red-300">
                            Disabled
                          </span>
                        )}
                      </p>
                      <p className="truncate font-mono type-caption-1 text-secondary">{addon.url}</p>
                      <p className="type-caption-2 text-tertiary">
                        {addon.capabilities.join(' · ')}
                        {addon.upgradeable ? ' · upgradeable' : ' · isolated'}
                      </p>
                    </div>
                    <div className="flex flex-wrap items-center gap-1.5">
                      <button
                        type="button"
                        className={secondaryBtn}
                        onClick={() => void handleAdminToggleMode(addon)}
                      >
                        {addon.mode === 'auto_enable' ? 'Auto-enable' : 'Catalog'}
                      </button>
                      <button
                        type="button"
                        className={secondaryBtn}
                        onClick={() => void handleAdminToggleEnabled(addon)}
                      >
                        {addon.enabled ? 'Disable' : 'Enable'}
                      </button>
                      <button
                        type="button"
                        className={secondaryBtn}
                        aria-label={`Refresh ${addon.name}`}
                        title="Refresh manifest"
                        onClick={() => void handleAdminRefresh(addon)}
                      >
                        <RefreshCw size={14} />
                      </button>
                      <button
                        type="button"
                        className={secondaryBtn}
                        aria-label={`Remove ${addon.name}`}
                        title="Remove"
                        onClick={() => void handleAdminDelete(addon)}
                      >
                        <Trash2 size={14} />
                      </button>
                    </div>
                  </li>
                ))}
              </ul>
            )}
          </section>
        </>
      )}
    </>
  );
}
