import { HelpCircle, KeyRound, Link2, Trash2 } from 'lucide-react';
import { useCallback, useEffect, useState } from 'react';
import { fetchAddonAuthMe, refreshAddonAuthToken, useAddons } from '@/addons/client';
import { useCloud } from '@/cloud/store';
import { toast } from '@/components/toastStore';

const primaryBtn = 'inline-flex items-center gap-1.5 rounded-pill bg-key-bg px-4 py-2 type-callout-emphasized text-white hover:brightness-110 disabled:opacity-45';
const secondaryBtn = 'inline-flex items-center gap-1.5 rounded-pill bg-quaternary px-3.5 py-1.5 type-callout-emphasized text-primary hover:bg-quinary disabled:opacity-45';
const field = 'w-full rounded-[12px] border border-divider bg-quaternary px-3 py-2 type-body text-primary placeholder:text-tertiary';

type HybridBundle = { web: string | null; api: string | null };

function parseHybridBundle(raw?: string | null): HybridBundle {
  const trimmed = (raw || '').trim();
  if (!trimmed) return { web: null, api: null };
  if (trimmed.startsWith('{')) {
    try {
      const parsed = JSON.parse(trimmed) as { v?: number; web?: unknown; api?: unknown };
      if (parsed && (parsed.v === 2 || 'api' in parsed || 'web' in parsed)) {
        return {
          web: typeof parsed.web === 'string' && parsed.web.trim() ? parsed.web.trim() : null,
          api: typeof parsed.api === 'string' && parsed.api.trim() ? parsed.api.trim() : null,
        };
      }
    } catch {
      /* treat as plain web token */
    }
  }
  return { web: trimmed, api: null };
}

function encodeHybridBundle({ web, api }: HybridBundle): string | null {
  const cleanWeb = web?.trim() || null;
  const cleanApi = api?.trim() || null;
  if (cleanApi) {
    return JSON.stringify(cleanWeb ? { v: 2, web: cleanWeb, api: cleanApi } : { v: 2, api: cleanApi });
  }
  return cleanWeb;
}

function resolveOAuthStartUrl(addonUrl: string, oauthStartUrl?: string | null): string | null {
  if (!oauthStartUrl || !oauthStartUrl.trim()) return null;
  try {
    const base = addonUrl.replace(/\/manifest\.json\/?$/i, '').replace(/\/+$/, '') + '/';
    const resolved = new URL(oauthStartUrl.trim(), base);
    if (resolved.protocol !== 'https:' && resolved.protocol !== 'http:') return null;
    return resolved.href;
  } catch {
    return null;
  }
}

type OAuthCallbackPayload = {
  type?: string;
  addonId?: string;
  apiToken?: string;
  apiRefreshToken?: string | null;
  expiresAt?: number | null;
  accountName?: string | null;
  avatarUrl?: string | null;
  error?: string;
};

/**
 * Dynamically renders connected account rows inside the Zero-Knowledge Vault
 * for every installed Protocol v2 add-on that declares `login: true`.
 */
export function AddonVaultAccounts() {
  const sources = useAddons((s) => s.sources);
  const vault = useCloud((s) => s.vault);
  const [manualOpenFor, setManualOpenFor] = useState<string | null>(null);
  const [infoOpenFor, setInfoOpenFor] = useState<string | null>(null);
  const [tokenInput, setTokenInput] = useState('');
  const [refreshTokenInput, setRefreshTokenInput] = useState('');
  const [savingId, setSavingId] = useState<string | null>(null);
  const [expiredIds, setExpiredIds] = useState<Record<string, boolean>>({});

  const loginAddons = sources.filter(
    (s) => !s.ownerOff && (s.protocolVersion ?? 1) >= 2 && s.login === true,
  );
  const accounts = vault.addon_auth?.accounts ?? {};

  // Live-verify each saved add-on session against /auth/me (and attempt one auto-refresh if refreshable)
  // so expired cookies are immediately flagged instead of showing a stale "Connected · <username>".
  useEffect(() => {
    let cancelled = false;
    const connectedAddons = loginAddons.filter((addon) => {
      const addonId = (addon.addonId || addon.id).toLowerCase();
      return Boolean(accounts[addonId]?.token);
    });
    if (connectedAddons.length === 0) {
      setExpiredIds({});
      return;
    }

    void (async () => {
      const nextExpired: Record<string, boolean> = {};
      await Promise.all(
        connectedAddons.map(async (addon) => {
          const addonId = (addon.addonId || addon.id).toLowerCase();
          const account = accounts[addonId];
          if (!account?.token) return;
          const me = await fetchAddonAuthMe(addon.url, account.token).catch(() => null);
          if (cancelled || !me) return;
          if (!me.authenticated) {
            if (addon.auth?.refreshable) {
              try {
                const refreshed = await refreshAddonAuthToken(
                  addon.url,
                  account.token,
                  account.refreshToken || account.token,
                );
                const recheck = await fetchAddonAuthMe(addon.url, refreshed.token).catch(() => null);
                if (!cancelled && recheck?.authenticated) {
                  const latest = useCloud.getState().vault.addon_auth?.accounts ?? {};
                  await useCloud.getState().saveVaultSlot('addon_auth', {
                    accounts: {
                      ...latest,
                      [addonId]: {
                        ...latest[addonId],
                        token: refreshed.token,
                        refreshToken: refreshed.refreshToken,
                        expiresAt: refreshed.expiresAt ?? recheck.expiresAt ?? null,
                        accountName: recheck.accountName ?? latest[addonId]?.accountName ?? null,
                        avatarUrl: recheck.avatarUrl ?? latest[addonId]?.avatarUrl ?? null,
                        updatedAt: Date.now(),
                      },
                    },
                  });
                  nextExpired[addonId] = false;
                  return;
                }
              } catch {
                /* fall through to expired */
              }
            }
            nextExpired[addonId] = true;
          } else {
            nextExpired[addonId] = false;
          }
        }),
      );
      if (!cancelled) setExpiredIds(nextExpired);
    })();

    return () => {
      cancelled = true;
    };
  }, [sources, vault.versions.addon_auth]);

  const applyOAuthPayload = useCallback(async (payload: OAuthCallbackPayload) => {
    if (!payload) return;
    if (payload.type === 'opentune-addon-oauth-error') {
      toast(payload.error || 'OAuth sign-in failed');
      return;
    }
    if (payload.type !== 'opentune-addon-oauth' || !payload.addonId || !payload.apiToken) return;
    const addonId = payload.addonId.toLowerCase();
    const currentAccounts = useCloud.getState().vault.addon_auth?.accounts ?? {};
    const existing = currentAccounts[addonId];
    const existingTokens = parseHybridBundle(existing?.token);
    const existingRefresh = parseHybridBundle(existing?.refreshToken);

    const mergedToken = encodeHybridBundle({ web: existingTokens.web, api: payload.apiToken });
    const mergedRefresh = encodeHybridBundle({
      web: existingRefresh.web,
      api: payload.apiRefreshToken || existingRefresh.api,
    });
    if (!mergedToken) return;

    const expCandidates = [existing?.expiresAt, payload.expiresAt].filter(
      (v): v is number => typeof v === 'number' && Number.isFinite(v) && v > 0,
    );
    const expiresAt = expCandidates.length > 0 ? Math.min(...expCandidates) : null;

    setSavingId(addonId);
    try {
      await useCloud.getState().saveVaultSlot('addon_auth', {
        accounts: {
          ...currentAccounts,
          [addonId]: {
            token: mergedToken,
            refreshToken: mergedRefresh,
            expiresAt,
            accountName: payload.accountName || existing?.accountName || null,
            avatarUrl: payload.avatarUrl || existing?.avatarUrl || null,
            updatedAt: Date.now(),
          },
        },
      });
      setExpiredIds((prev) => ({ ...prev, [addonId]: false }));
      toast(`Connected${payload.accountName ? ` as ${payload.accountName}` : ''} (playlists & likes enabled)`);
    } catch (err) {
      toast(err instanceof Error ? err.message : 'Failed to save OAuth connection');
    } finally {
      setSavingId(null);
    }
  }, []);

  useEffect(() => {
    const onMessage = (event: MessageEvent) => {
      const data = event.data as OAuthCallbackPayload | null;
      if (!data || typeof data !== 'object') return;
      if (data.type === 'opentune-addon-oauth' || data.type === 'opentune-addon-oauth-error') {
        void applyOAuthPayload(data);
      }
    };
    window.addEventListener('message', onMessage);

    // Same-tab redirect fallback (e.g. iPhone Safari where popups may lose window.opener).
    if (window.location.hash.startsWith('#opentune_oauth=')) {
      const encoded = window.location.hash.slice('#opentune_oauth='.length);
      try {
        window.history.replaceState(null, '', window.location.pathname + window.location.search);
        const parsed = JSON.parse(decodeURIComponent(encoded)) as OAuthCallbackPayload;
        void applyOAuthPayload(parsed);
      } catch {
        /* ignore malformed hash */
      }
    }

    return () => window.removeEventListener('message', onMessage);
  }, [applyOAuthPayload]);

  if (loginAddons.length === 0) return null;

  const handleStartOAuth = (addonUrl: string, oauthStartUrl: string) => {
    const baseStart = resolveOAuthStartUrl(addonUrl, oauthStartUrl);
    if (!baseStart) return;
    const startUrl = new URL(baseStart);
    startUrl.searchParams.set('origin', window.location.origin);
    startUrl.searchParams.set('returnUrl', window.location.href.split('#')[0] ?? window.location.origin);
    const w = 520;
    const h = 720;
    const left = Math.max(0, Math.round(window.screenX + (window.outerWidth - w) / 2));
    const top = Math.max(0, Math.round(window.screenY + (window.outerHeight - h) / 2));
    const popup = window.open(
      startUrl.toString(),
      'opentune_addon_oauth',
      `width=${w},height=${h},left=${left},top=${top},resizable=yes,scrollbars=yes`,
    );
    if (!popup) {
      // Popup blocked (common on iOS Safari) -> fall back to same-tab redirect with hash return.
      window.location.href = startUrl.toString();
    }
  };

  const handleSaveManual = async (addonId: string, name: string, url: string) => {
    const clean = tokenInput.trim();
    const cleanRefresh = refreshTokenInput.trim();
    if (!clean) return;
    setSavingId(addonId);
    try {
      const existing = accounts[addonId];
      const existingTokens = parseHybridBundle(existing?.token);
      const existingRefresh = parseHybridBundle(existing?.refreshToken);
      const mergedToken = encodeHybridBundle({ web: clean, api: existingTokens.api }) || clean;
      const mergedRefresh = encodeHybridBundle({
        web: cleanRefresh || existingRefresh.web,
        api: existingRefresh.api,
      });

      const me = await fetchAddonAuthMe(url, mergedToken).catch(() => null);
      if (me && !me.authenticated) {
        toast(`${name} rejected that token — check it and try again`);
        return;
      }
      await useCloud.getState().saveVaultSlot('addon_auth', {
        accounts: {
          ...accounts,
          [addonId]: {
            token: mergedToken,
            refreshToken: mergedRefresh,
            expiresAt: me?.expiresAt ?? existing?.expiresAt ?? null,
            accountName: me?.accountName ?? existing?.accountName ?? null,
            avatarUrl: me?.avatarUrl ?? existing?.avatarUrl ?? null,
            updatedAt: Date.now(),
          },
        },
      });
      setExpiredIds((prev) => ({ ...prev, [addonId]: false }));
      setTokenInput('');
      setRefreshTokenInput('');
      setManualOpenFor(null);
      toast(`${name} connected${me?.accountName ? ` as ${me.accountName}` : ''} & encrypted in your Vault`);
    } catch (err) {
      toast(err instanceof Error ? err.message : `Failed to connect ${name}`);
    } finally {
      setSavingId(null);
    }
  };

  const handleDisconnect = async (addonId: string, name: string) => {
    setSavingId(addonId);
    try {
      const next = { ...accounts };
      delete next[addonId];
      await useCloud.getState().saveVaultSlot('addon_auth', { accounts: next });
      setExpiredIds((prev) => {
        const copy = { ...prev };
        delete copy[addonId];
        return copy;
      });
      toast(`${name} removed from Vault`);
    } catch (err) {
      toast(err instanceof Error ? err.message : `Failed to disconnect ${name}`);
    } finally {
      setSavingId(null);
    }
  };

  return (
    <>
      {loginAddons.map((addon) => {
        const addonId = (addon.addonId || addon.id).toLowerCase();
        const account = accounts[addonId];
        const parsedTokens = parseHybridBundle(account?.token);
        const hasOAuthUrl = Boolean(addon.auth?.oauthStartUrl);
        const hasOfficialApi = Boolean(parsedTokens.api);
        const isExpired = Boolean(account?.token && expiredIds[addonId]);
        const instructions = addon.auth?.instructions?.trim() || null;
        const manualOpen = manualOpenFor === addonId;
        const infoOpen = infoOpenFor === addonId;

        const statusParts: string[] = [];
        if (isExpired) {
          statusParts.push('Cookie expired · Update token');
        } else if (account?.token) {
          statusParts.push(`Connected · ${account.accountName || 'Signed in'}`);
          if (hasOfficialApi) statusParts.push('Playlists & Likes');
          if (account.refreshToken || addon.auth?.refreshable) statusParts.push('Auto-refresh');
        }

        return (
          <div key={addon.id} className="flex flex-col gap-2.5 rounded-[14px] bg-quaternary/60 px-3.5 py-3">
            <div className="flex flex-wrap items-center justify-between gap-3">
              <div className="flex min-w-0 items-center gap-3">
                <span className="grid size-9 flex-none place-items-center rounded-[10px] bg-quinary text-primary">
                  {addon.iconUrl ? (
                    <img
                      src={addon.iconUrl}
                      alt=""
                      className="size-5 object-contain"
                      referrerPolicy="no-referrer"
                    />
                  ) : (
                    <KeyRound size={17} />
                  )}
                </span>
                <div className="min-w-0">
                  <p className="truncate type-body-emphasized text-primary">{addon.name}</p>
                  <p className={`truncate type-caption-1 ${isExpired ? 'text-red-400' : 'text-secondary'}`}>
                    {statusParts.length > 0
                      ? statusParts.join(' · ')
                      : addon.loginRequired
                        ? 'Not connected · Sign-in required'
                        : 'Not connected'}
                  </p>
                </div>
              </div>

              <div className="flex flex-wrap items-center gap-2">
                {hasOAuthUrl && (
                  <button
                    type="button"
                    disabled={savingId === addonId}
                    className={hasOfficialApi ? secondaryBtn : primaryBtn}
                    onClick={() => handleStartOAuth(addon.url, addon.auth!.oauthStartUrl!)}
                  >
                    <Link2 size={14} />
                    {hasOfficialApi ? 'Reconnect OAuth' : `Connect ${addon.name}`}
                  </button>
                )}
                <button
                  type="button"
                  className={!hasOAuthUrl && (!account?.token || isExpired) ? primaryBtn : secondaryBtn}
                  onClick={() => {
                    setManualOpenFor(manualOpen ? null : addonId);
                    setTokenInput('');
                    setRefreshTokenInput('');
                  }}
                >
                  <KeyRound size={14} />
                  {manualOpen ? 'Cancel' : parsedTokens.web ? 'Update token' : 'Token'}
                </button>
                {instructions && (
                  <button
                    type="button"
                    className={secondaryBtn}
                    aria-label={`How to get ${addon.name} token`}
                    title={`How to get ${addon.name} token`}
                    onClick={() => setInfoOpenFor(infoOpen ? null : addonId)}
                  >
                    <HelpCircle size={14} />
                    How to get token
                  </button>
                )}
                {account?.token ? (
                  <button
                    type="button"
                    className={secondaryBtn}
                    disabled={savingId === addonId}
                    aria-label={`Disconnect ${addon.name}`}
                    onClick={() => void handleDisconnect(addonId, addon.name)}
                  >
                    <Trash2 size={14} />
                  </button>
                ) : null}
              </div>
            </div>

            {infoOpen && instructions && (
              <div className="rounded-[12px] border border-divider bg-surface/60 px-3.5 py-3 type-callout text-secondary whitespace-pre-line">
                <p className="mb-1 type-callout-emphasized text-primary">How to get your {addon.name} token</p>
                {instructions}
              </div>
            )}

            {manualOpen && (
              <div className="flex flex-col gap-2 border-t border-divider pt-2.5">
                <div className="flex flex-wrap gap-2">
                  <input
                    className={`${field} min-w-44 flex-1`}
                    type="password"
                    placeholder={`Paste ${addon.auth?.cookieName || 'oauth_token'} for ${addon.name}`}
                    value={tokenInput}
                    onChange={(e) => setTokenInput(e.currentTarget.value)}
                  />
                  {!addon.auth?.refreshCookieName && (
                    <button
                      type="button"
                      className={primaryBtn}
                      disabled={savingId === addonId || !tokenInput.trim()}
                      onClick={() => void handleSaveManual(addonId, addon.name, addon.url)}
                    >
                      Save
                    </button>
                  )}
                </div>
                {addon.auth?.refreshCookieName && (
                  <div className="flex flex-wrap gap-2">
                    <input
                      className={`${field} min-w-44 flex-1`}
                      type="password"
                      placeholder={`Paste ${addon.auth.refreshCookieName} (optional, enables auto-refresh)`}
                      value={refreshTokenInput}
                      onChange={(e) => setRefreshTokenInput(e.currentTarget.value)}
                    />
                    <button
                      type="button"
                      className={primaryBtn}
                      disabled={savingId === addonId || !tokenInput.trim()}
                      onClick={() => void handleSaveManual(addonId, addon.name, addon.url)}
                    >
                      Save
                    </button>
                  </div>
                )}
              </div>
            )}
          </div>
        );
      })}
    </>
  );
}

