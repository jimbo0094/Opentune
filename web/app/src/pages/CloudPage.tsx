import { Check, ChevronDown, Cloud, Copy, KeyRound, Lock, LogIn, LogOut, Plus, RefreshCw, Shield, Sparkles, Trash2, Unlock } from 'lucide-react';
import { useCallback, useEffect, useState } from 'react';
import { SiSpotify, SiYoutubemusic } from 'react-icons/si';
import { PageHeader } from '@/components/PageHeader';
import { toast } from '@/components/toastStore';
import { cloudApi } from '@/cloud/api';
import { useCloud } from '@/cloud/store';
import { useCloudSync } from '@/cloud/sync';
import type { CloudInvite, CloudSmartRules } from '@/cloud/types';
import { AddonVaultAccounts } from '@/components/cloud/AddonVaultAccounts';
import { ServerAddonsSection } from '@/components/cloud/ServerAddonsSection';
import { Toggle } from './IntegrationSettings';
import { settingsUi } from './settingsStyles';

const primaryBtn = 'inline-flex items-center gap-1.5 rounded-pill bg-key-bg px-4 py-2 type-callout-emphasized text-white hover:brightness-110 disabled:opacity-45';
const secondaryBtn = 'inline-flex items-center gap-1.5 rounded-pill bg-quaternary px-3.5 py-1.5 type-callout-emphasized text-primary hover:bg-quinary disabled:opacity-45';
const field = 'w-full rounded-[12px] border border-divider bg-quaternary px-3 py-2 type-body text-primary placeholder:text-tertiary';

export default function CloudPage() {
  const serverUrl = useCloud((s) => s.serverUrl);
  const autoDiscovered = useCloud((s) => s.autoDiscovered);
  const serverHealthy = useCloud((s) => s.serverHealthy);
  const authStatus = useCloud((s) => s.authStatus);
  const user = useCloud((s) => s.user);
  const vaultUnlocked = useCloud((s) => s.vaultUnlocked);
  const vault = useCloud((s) => s.vault);
  const proxyMode = useCloud((s) => s.proxyMode);
  const openAuthModal = useCloud((s) => s.openAuthModal);
  const openRemoteLogin = useCloud((s) => s.openRemoteLogin);
  const setProxyMode = useCloud((s) => s.setProxyMode);
  const remoteLoginEnabled = authStatus?.remoteLoginEnabled === true;

  const syncState = useCloudSync();

  // Server URL settings editor
  const [editingServer, setEditingServer] = useState(false);
  const [serverInput, setServerInput] = useState(serverUrl ?? '');
  const [serverMsg, setServerMsg] = useState('');

  // Admin invite state
  const [invites, setInvites] = useState<CloudInvite[]>([]);
  const [inviteNote, setInviteNote] = useState('');
  const [inviteMaxUses, setInviteMaxUses] = useState(1);
  const [copiedCode, setCopiedCode] = useState<string | null>(null);

  // Zero-Knowledge Vault editors
  const [ytmCookie, setYtmCookie] = useState('');
  const [ytmName, setYtmName] = useState('');
  const [spotifyCookie, setSpotifyCookie] = useState('');
  const [addonName, setAddonName] = useState('');
  const [addonUrl, setAddonUrl] = useState('');
  const [savingSlot, setSavingSlot] = useState<string | null>(null);

  // Smart Playlist creator
  const [spName, setSpName] = useState('');
  const [spMinPlays, setSpMinPlays] = useState(1);
  const [spLikedOnly, setSpLikedOnly] = useState(false);
  const [spLosslessOnly, setSpLosslessOnly] = useState(false);

  useEffect(() => {
    setServerInput(serverUrl ?? '');
  }, [serverUrl]);

  useEffect(() => {
    setYtmCookie(vault.ytm_accounts?.accounts?.[0]?.cookie ?? '');
    setYtmName(vault.ytm_accounts?.accounts?.[0]?.name ?? '');
    setSpotifyCookie(vault.spotify?.sp_dc ?? '');
  }, [vault]);

  const loadInvites = useCallback(async () => {
    if (user?.role !== 'admin') return;
    try {
      const res = await cloudApi.listInvites();
      setInvites(res.invites.filter((i) => !i.revokedAt));
    } catch {
      /* ignore */
    }
  }, [user?.role]);

  useEffect(() => {
    void loadInvites();
  }, [loadInvites]);

  const handleSaveServer = async () => {
    setServerMsg('');
    const res = await useCloud.getState().setManualServerUrl(serverInput);
    if (res.ok) {
      setEditingServer(false);
      toast('NepTune Cloud server updated');
    } else {
      setServerMsg(res.error ?? 'Could not reach server');
    }
  };

  const handleCreateInvite = async () => {
    try {
      const created = await cloudApi.createInvite({
        maxUses: inviteMaxUses,
        note: inviteNote.trim() || undefined,
      });
      setInviteNote('');
      await loadInvites();
      await navigator.clipboard.writeText(created.code).catch(() => undefined);
      setCopiedCode(created.code);
      setTimeout(() => setCopiedCode(null), 2000);
      toast(`Invite ${created.code} created & copied`);
    } catch (err) {
      toast(err instanceof Error ? err.message : 'Could not create invite');
    }
  };

  const handleRevokeInvite = async (code: string) => {
    try {
      await cloudApi.revokeInvite(code);
      await loadInvites();
      toast('Invite revoked');
    } catch (err) {
      toast(err instanceof Error ? err.message : 'Failed to revoke invite');
    }
  };

  const handleSaveYtm = async () => {
    if (!ytmCookie.trim()) return;
    setSavingSlot('ytm_accounts');
    try {
      const existing = vault.ytm_accounts?.accounts?.[0];
      const id = existing?.id ?? `ytm-${crypto.randomUUID().slice(0, 8)}`;
      await useCloud.getState().saveVaultSlot('ytm_accounts', {
        connected: true,
        activeId: id,
        accounts: [
          {
            ...existing,
            id,
            cookie: ytmCookie.trim(),
            name: ytmName.trim() || existing?.name || 'YouTube Music',
          },
        ],
      });
      toast('YouTube Music cookies encrypted & saved to Vault');
    } catch (err) {
      toast(err instanceof Error ? err.message : 'Failed to save YTM vault');
    } finally {
      setSavingSlot(null);
    }
  };

  const handleSaveSpotify = async () => {
    if (!spotifyCookie.trim()) return;
    setSavingSlot('spotify');
    try {
      await useCloud.getState().saveVaultSlot('spotify', {
        sp_dc: spotifyCookie.trim().replace(/^sp_dc=/i, ''),
        deviceId: vault.spotify?.deviceId ?? crypto.randomUUID().replaceAll('-', ''),
        connected: true,
      });
      toast('Spotify sp_dc encrypted & saved to Vault');
    } catch (err) {
      toast(err instanceof Error ? err.message : 'Failed to save Spotify vault');
    } finally {
      setSavingSlot(null);
    }
  };

  const handleAddVaultAddon = async () => {
    if (!addonName.trim() || !addonUrl.trim()) return;
    setSavingSlot('addons');
    try {
      const currentItems = vault.addons?.items ?? [];
      await useCloud.getState().saveVaultSlot('addons', {
        jioSaavn: vault.addons?.jioSaavn ?? true,
        items: [
          ...currentItems,
          { id: crypto.randomUUID(), name: addonName.trim(), url: addonUrl.trim(), enabled: true },
        ],
      });
      setAddonName('');
      setAddonUrl('');
      toast('Addon encrypted & synced to all devices');
    } catch (err) {
      toast(err instanceof Error ? err.message : 'Failed to save addon');
    } finally {
      setSavingSlot(null);
    }
  };

  const handleCreateSmartPlaylist = async () => {
    if (!spName.trim()) return;
    const rules: CloudSmartRules = {
      from: spLikedOnly ? 'LIKED' : 'EVERYTHING',
      minPlays: spMinPlays,
      likedOnly: spLikedOnly,
      downloadedOnly: false,
      losslessOnly: spLosslessOnly,
      artist: '',
      sort: 'MOST_PLAYED',
      limit: 50,
    };
    await syncState.saveSmartPlaylist({ name: spName.trim(), rules });
    setSpName('');
    toast('Smart playlist synced to Cloud');
  };

  return (
    <div className={settingsUi.centered}>
      <PageHeader title="NepTune Cloud" back={{ to: '/settings', label: 'Settings' }} />
      <div className={settingsUi.body}>
        {/* Account & Server Section */}
        <section className={`${settingsUi.group} p-4`}>
          <div className="flex flex-wrap items-center justify-between gap-3">
            <div className="flex items-center gap-3">
              <span className="grid size-10 place-items-center rounded-[12px] bg-key-bg text-white">
                <Cloud size={20} />
              </span>
              <div>
                <p className="type-body-emphasized text-primary">
                  {user ? (
                    <span className="inline-flex items-center gap-2">
                      {user.displayName}
                      {user.role === 'admin' && (
                        <span className="inline-flex items-center gap-1 rounded-pill bg-key-bg/15 px-2 py-0.5 type-caption-1 text-key">
                          <Shield size={11} /> Admin
                        </span>
                      )}
                    </span>
                  ) : (
                    'Not signed in'
                  )}
                </p>
                <p className="type-callout text-secondary">
                  {serverUrl
                    ? `${serverUrl}${autoDiscovered ? ' · Auto-discovered' : ''}${serverHealthy ? '' : ' · Unreachable'}`
                    : 'No server connected'}
                </p>
              </div>
            </div>
            <div className="flex flex-wrap gap-2">
              {!user ? (
                <button type="button" className={primaryBtn} onClick={openAuthModal}>
                  Sign In / Register
                </button>
              ) : (
                <>
                  {!vaultUnlocked && (
                    <button type="button" className={primaryBtn} onClick={openAuthModal}>
                      <Unlock size={15} /> Unlock Vault
                    </button>
                  )}
                  <button
                    type="button"
                    className={secondaryBtn}
                    onClick={() => void useCloud.getState().logout(false).then(() => toast('Signed out'))}
                  >
                    <LogOut size={15} /> Sign Out
                  </button>
                </>
              )}
            </div>
          </div>

          <div className="mt-4 border-t border-divider pt-3">
            {editingServer ? (
              <div className="flex flex-col gap-2">
                <div className="flex gap-2">
                  <input
                    className={field}
                    type="url"
                    value={serverInput}
                    onChange={(e) => setServerInput(e.currentTarget.value)}
                    placeholder="https://nepapi.example.com"
                  />
                  <button type="button" className={primaryBtn} onClick={() => void handleSaveServer()}>
                    Save
                  </button>
                  <button type="button" className={secondaryBtn} onClick={() => setEditingServer(false)}>
                    Cancel
                  </button>
                </div>
                {serverMsg && <p className="type-callout text-[var(--systemRed)]">{serverMsg}</p>}
              </div>
            ) : (
              <div className="flex flex-wrap items-center justify-between gap-2">
                <span className="type-callout text-secondary">Server address</span>
                <div className="flex gap-2">
                  <button type="button" className={secondaryBtn} onClick={() => setEditingServer(true)}>
                    Change server
                  </button>
                  {!autoDiscovered && (
                    <button
                      type="button"
                      className={secondaryBtn}
                      onClick={() => void useCloud.getState().resetToAutoDiscovery()}
                    >
                      Auto-discover
                    </button>
                  )}
                </div>
              </div>
            )}
          </div>
        </section>

        {/* Stream Proxy Mode (Never / Auto / Always) */}
        {user && (
          <>
            <h3 className={settingsUi.sectionHeader}>CORS & Stream Proxy</h3>
            <section className={`${settingsUi.group} flex flex-col gap-3 p-4`}>
              <div className="flex flex-wrap items-center justify-between gap-3">
                <div className="min-w-0 flex-1">
                  <div className="type-body text-primary">Route add-on & audio streaming via server</div>
                  <p className="mt-0.5 type-callout text-secondary">
                    Never plays directly from your device; Auto tries direct first and falls back to the server; Always routes through the server.
                  </p>
                </div>
                <div className="inline-flex rounded-pill bg-quaternary p-1">
                  {(['never', 'auto', 'always'] as const).map((mode) => (
                    <button
                      key={mode}
                      type="button"
                      onClick={() => setProxyMode(mode)}
                      className={`rounded-pill px-3.5 py-1.5 type-callout-emphasized capitalize transition-colors ${
                        proxyMode === mode ? 'bg-key-bg text-white' : 'text-secondary hover:text-primary'
                      }`}
                    >
                      {mode === 'never' ? 'Never' : mode === 'auto' ? 'Auto' : 'Always'}
                    </button>
                  ))}
                </div>
              </div>
            </section>
          </>
        )}

        {/* Admin Invite Codes */}
        {user?.role === 'admin' && (
          <>
            <h3 className={settingsUi.sectionHeader}>Family Invite Codes (Admin)</h3>
            <section className={`${settingsUi.group} flex flex-col gap-3 p-4`}>
              <p className="type-callout text-secondary">
                Create invite codes so family members can register on this server. Codes are single-use by default.
              </p>
              <div className="flex flex-wrap gap-2">
                <input
                  className={`${field} min-w-44 flex-1`}
                  placeholder="Note (e.g. Anna's iPhone)"
                  value={inviteNote}
                  onChange={(e) => setInviteNote(e.currentTarget.value)}
                />
                <input
                  type="number"
                  min={1}
                  max={50}
                  className={`${field} w-24`}
                  value={inviteMaxUses}
                  onChange={(e) => setInviteMaxUses(Math.max(1, Number(e.currentTarget.value) || 1))}
                  aria-label="Max uses"
                  title="Max uses"
                />
                <button type="button" className={primaryBtn} onClick={() => void handleCreateInvite()}>
                  <KeyRound size={15} /> Generate Invite
                </button>
              </div>
              {invites.length > 0 && (
                <ul className="divide-y divide-divider rounded-[12px] bg-quaternary/60">
                  {invites.map((inv) => (
                    <li key={inv.code} className="flex items-center justify-between gap-2 px-3 py-2.5">
                      <div className="min-w-0">
                        <p className="font-mono type-callout-emphasized text-primary">{inv.code}</p>
                        <p className="type-caption-1 text-secondary">
                          {inv.uses}/{inv.maxUses} used{inv.note ? ` · ${inv.note}` : ''}
                        </p>
                      </div>
                      <div className="flex gap-1.5">
                        <button
                          type="button"
                          className={secondaryBtn}
                          onClick={() => {
                            void navigator.clipboard.writeText(inv.code);
                            setCopiedCode(inv.code);
                            setTimeout(() => setCopiedCode(null), 1600);
                          }}
                        >
                          {copiedCode === inv.code ? <Check size={14} /> : <Copy size={14} />}
                          {copiedCode === inv.code ? 'Copied' : 'Copy'}
                        </button>
                        <button
                          type="button"
                          className={secondaryBtn}
                          aria-label={`Revoke ${inv.code}`}
                          onClick={() => void handleRevokeInvite(inv.code)}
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

        {/* Server-Managed Add-ons (Catalog for users + Admin management) */}
        {user && <ServerAddonsSection isAdmin={user.role === 'admin'} />}

        {/* Zero-Knowledge Vault */}
        {user && (
          <>
            <h3 className={settingsUi.sectionHeader}>Zero-Knowledge Vault (AES-256-GCM)</h3>
            <section className={`${settingsUi.group} flex flex-col gap-4 p-4`}>
              {!vaultUnlocked ? (
                <div className="flex items-center justify-between gap-3">
                  <div className="flex items-center gap-2.5 text-secondary">
                    <Lock size={18} />
                    <span className="type-callout">Unlock your vault to decrypt YouTube Music, Spotify, and audio add-ons.</span>
                  </div>
                  <button type="button" className={primaryBtn} onClick={openAuthModal}>
                    Unlock
                  </button>
                </div>
              ) : (
                <>
                  <p className="type-callout text-secondary">
                    Encrypted client-side in your browser with AES-256-GCM before syncing. Sign in once to unlock playlists, history, Canvas, and lossless add-ons across all your devices.
                  </p>

                  {/* Connected Music Accounts */}
                  <div className="flex flex-col gap-2.5 border-t border-divider pt-3">
                    {/* YouTube Music row */}
                    <div className="flex flex-wrap items-center justify-between gap-3 rounded-[14px] bg-quaternary/60 px-3.5 py-3">
                      <div className="flex min-w-0 items-center gap-3">
                        <span className="grid size-9 flex-none place-items-center rounded-[10px] bg-[#ff0033] text-white">
                          <SiYoutubemusic size={18} />
                        </span>
                        <div className="min-w-0">
                          <p className="truncate type-body-emphasized text-primary">YouTube Music</p>
                          <p className="truncate type-caption-1 text-secondary">
                            {vault.ytm_accounts?.accounts?.length
                              ? `Connected · ${vault.ytm_accounts.accounts[0]?.name || 'Account'} (v${vault.versions.ytm_accounts ?? 1})`
                              : 'Not connected'}
                          </p>
                        </div>
                      </div>
                      <div className="flex flex-wrap items-center gap-2">
                        {remoteLoginEnabled && (
                          <button
                            type="button"
                            className={vault.ytm_accounts?.accounts?.length ? secondaryBtn : primaryBtn}
                            onClick={() => openRemoteLogin('youtube')}
                          >
                            <LogIn size={14} />
                            {vault.ytm_accounts?.accounts?.length ? 'Re-sign in' : 'Sign in with YouTube Music'}
                          </button>
                        )}
                        {vault.ytm_accounts?.accounts?.length ? (
                          <button
                            type="button"
                            className={secondaryBtn}
                            onClick={() =>
                              void useCloud
                                .getState()
                                .clearVaultSlot('ytm_accounts')
                                .then(() => toast('YouTube Music removed from Vault'))
                            }
                          >
                            <Trash2 size={14} />
                          </button>
                        ) : null}
                      </div>
                    </div>

                    {/* Spotify row */}
                    <div className="flex flex-wrap items-center justify-between gap-3 rounded-[14px] bg-quaternary/60 px-3.5 py-3">
                      <div className="flex min-w-0 items-center gap-3">
                        <span className="grid size-9 flex-none place-items-center rounded-[10px] bg-[#1ed760] text-black">
                          <SiSpotify size={18} />
                        </span>
                        <div className="min-w-0">
                          <p className="truncate type-body-emphasized text-primary">Spotify &amp; Canvas</p>
                          <p className="truncate type-caption-1 text-secondary">
                            {vault.spotify?.sp_dc
                              ? `Connected · Synced (v${vault.versions.spotify ?? 1})`
                              : 'Not connected'}
                          </p>
                        </div>
                      </div>
                      <div className="flex flex-wrap items-center gap-2">
                        {remoteLoginEnabled && (
                          <button
                            type="button"
                            className={vault.spotify?.sp_dc ? secondaryBtn : primaryBtn}
                            onClick={() => openRemoteLogin('spotify')}
                          >
                            <LogIn size={14} />
                            {vault.spotify?.sp_dc ? 'Re-sign in' : 'Sign in with Spotify'}
                          </button>
                        )}
                        {vault.spotify?.sp_dc ? (
                          <button
                            type="button"
                            className={secondaryBtn}
                            onClick={() =>
                              void useCloud
                                .getState()
                                .clearVaultSlot('spotify')
                                .then(() => toast('Spotify removed from Vault'))
                            }
                          >
                            <Trash2 size={14} />
                          </button>
                        ) : null}
                      </div>
                    </div>

                    {/* Protocol v2 Add-on Accounts (login: true) */}
                    <AddonVaultAccounts remoteLoginEnabled={remoteLoginEnabled} />

                    {!remoteLoginEnabled && (
                      <p className="type-caption-1 text-tertiary">
                        Web sign-in browser is disabled on this server. Sign in via the mobile app to sync automatically, or expand Advanced below.
                      </p>
                    )}
                  </div>

                  {/* Addons slot */}
                  <div className="flex flex-col gap-2 border-t border-divider pt-3">
                    <div className="flex flex-wrap items-center justify-between gap-1">
                      <span className="type-body-emphasized text-primary">Tidal / Lossless Add-ons</span>
                      <span className="type-caption-1 text-secondary">
                        {vault.addons?.items?.length ?? 0} in vault · Auto-syncs with Settings › Audio sources
                      </span>
                    </div>
                    <div className="flex flex-wrap gap-2">
                      <input
                        className={`${field} min-w-36 flex-1`}
                        placeholder="Add-on name (e.g. Tidal Lossless)"
                        value={addonName}
                        onChange={(e) => setAddonName(e.currentTarget.value)}
                      />
                      <input
                        className={`${field} min-w-52 flex-2`}
                        placeholder="https://addon.example.com/manifest.json"
                        value={addonUrl}
                        onChange={(e) => setAddonUrl(e.currentTarget.value)}
                      />
                      <button
                        type="button"
                        className={primaryBtn}
                        disabled={savingSlot === 'addons' || !addonName.trim() || !addonUrl.trim()}
                        onClick={() => void handleAddVaultAddon()}
                      >
                        <Plus size={15} /> Add
                      </button>
                    </div>
                  </div>

                  {/* Advanced: Manual cookie import (collapsed by default) */}
                  <details className="group border-t border-divider pt-3">
                    <summary className="flex cursor-pointer list-none items-center justify-between type-callout-emphasized text-secondary hover:text-primary">
                      <span>Advanced (manual cookie import)</span>
                      <ChevronDown size={16} className="transition-transform group-open:rotate-180" />
                    </summary>

                    <div className="mt-3 flex flex-col gap-4">
                      {/* Manual YouTube Music cookie */}
                      <div className="flex flex-col gap-2">
                        <span className="type-callout-emphasized text-primary">YouTube Music Cookie</span>
                        <input
                          className={field}
                          placeholder="Account label (e.g. Personal)"
                          value={ytmName}
                          onChange={(e) => setYtmName(e.currentTarget.value)}
                        />
                        <textarea
                          className={`${field} min-h-20 font-mono text-xs`}
                          placeholder="Paste YouTube Music Cookie header (SAPISID=...; __Secure-3PAPISID=...)"
                          value={ytmCookie}
                          onChange={(e) => setYtmCookie(e.currentTarget.value)}
                        />
                        <button
                          type="button"
                          className={`${secondaryBtn} self-start`}
                          disabled={savingSlot === 'ytm_accounts' || !ytmCookie.trim()}
                          onClick={() => void handleSaveYtm()}
                        >
                          {savingSlot === 'ytm_accounts' ? 'Encrypting…' : 'Save YouTube Music Cookie'}
                        </button>
                      </div>

                      {/* Manual Spotify sp_dc */}
                      <div className="flex flex-col gap-2 border-t border-divider pt-3">
                        <span className="type-callout-emphasized text-primary">Spotify (sp_dc)</span>
                        <input
                          type="password"
                          className={field}
                          placeholder="Paste Spotify sp_dc cookie value"
                          value={spotifyCookie}
                          onChange={(e) => setSpotifyCookie(e.currentTarget.value)}
                        />
                        <button
                          type="button"
                          className={`${secondaryBtn} self-start`}
                          disabled={savingSlot === 'spotify' || !spotifyCookie.trim()}
                          onClick={() => void handleSaveSpotify()}
                        >
                          {savingSlot === 'spotify' ? 'Encrypting…' : 'Save Spotify sp_dc'}
                        </button>
                      </div>
                    </div>
                  </details>
                </>
              )}
            </section>
          </>
        )}

        {/* Real-Time Cloud Sync & Smart Playlists */}
        {user && (
          <>
            <h3 className={settingsUi.sectionHeader}>Real-Time Sync & Smart Playlists</h3>
            <section className={`${settingsUi.group} flex flex-col gap-3 p-4`}>
              <div className="flex flex-wrap items-center justify-between gap-2">
                <div className="type-callout text-secondary">
                  <span className="text-primary">{syncState.liked.length}</span> liked ·{' '}
                  <span className="text-primary">{syncState.history.length}</span> history ·{' '}
                  <span className="text-primary">{syncState.smartPlaylists.length}</span> smart playlists
                  {syncState.lastSyncedAt && ` · Synced ${new Date(syncState.lastSyncedAt).toLocaleTimeString()}`}
                </div>
                <button
                  type="button"
                  className={secondaryBtn}
                  disabled={syncState.syncing}
                  onClick={() => void syncState.syncNow(true)}
                >
                  <RefreshCw size={14} className={syncState.syncing ? 'animate-spin' : ''} />
                  {syncState.syncing ? 'Syncing…' : 'Sync Now'}
                </button>
              </div>

              <div className="flex flex-wrap items-center gap-2 border-t border-divider pt-3">
                <input
                  className={`${field} min-w-44 flex-1`}
                  placeholder="New smart playlist name…"
                  value={spName}
                  onChange={(e) => setSpName(e.currentTarget.value)}
                />
                <label className="inline-flex items-center gap-1.5 type-caption-1 text-secondary">
                  Min plays
                  <input
                    type="number"
                    min={0}
                    max={999}
                    className={`${field} w-18`}
                    value={spMinPlays}
                    onChange={(e) => setSpMinPlays(Math.max(0, Number(e.currentTarget.value) || 0))}
                  />
                </label>
                <label className="inline-flex items-center gap-1.5 type-caption-1 text-secondary">
                  <input type="checkbox" checked={spLikedOnly} onChange={(e) => setSpLikedOnly(e.currentTarget.checked)} />
                  Liked
                </label>
                <label className="inline-flex items-center gap-1.5 type-caption-1 text-secondary">
                  <input type="checkbox" checked={spLosslessOnly} onChange={(e) => setSpLosslessOnly(e.currentTarget.checked)} />
                  Lossless
                </label>
                <button
                  type="button"
                  className={primaryBtn}
                  disabled={!spName.trim()}
                  onClick={() => void handleCreateSmartPlaylist()}
                >
                  <Sparkles size={14} /> Create
                </button>
              </div>

              {syncState.smartPlaylists.length > 0 && (
                <ul className="divide-y divide-divider rounded-[12px] bg-quaternary/60">
                  {syncState.smartPlaylists.map((sp) => (
                    <li key={sp.id} className="flex items-center justify-between gap-2 px-3 py-2">
                      <div className="min-w-0">
                        <p className="truncate type-callout-emphasized text-primary">{sp.name}</p>
                        <p className="type-caption-1 text-secondary">
                          {sp.rules.from} · min {sp.rules.minPlays} plays · {sp.rules.sort}
                          {sp.rules.losslessOnly ? ' · Lossless' : ''}
                        </p>
                      </div>
                      <button
                        type="button"
                        className={secondaryBtn}
                        onClick={() => void syncState.deleteSmartPlaylist(sp.id)}
                        aria-label={`Delete ${sp.name}`}
                      >
                        <Trash2 size={14} />
                      </button>
                    </li>
                  ))}
                </ul>
              )}
            </section>
          </>
        )}
      </div>
    </div>
  );
}
