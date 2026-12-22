import { create } from 'zustand';
import { endpoint } from '@opentune/shared/addons';
import { registerAddonAuthTokenProvider } from '@/addons/authBridge';
import { queryClient } from '@/lib/queryClient';
import { cloudApi, clearStreamTicketCache, registerCloudTokenProvider } from './api';
import { decodeKeyBase64, decryptVaultSlot, deriveVaultKey, encodeKeyBase64, encryptVaultSlot } from './crypto';
import { discoverCloudServer, normalizeServerUrl, probeServerHealth } from './discovery';
import type {
  AddonAuthVaultData,
  AddonsVaultData,
  CloudAuthResponse,
  CloudAuthStatus,
  CloudUser,
  DecryptedVault,
  IntegrationsVaultData,
  RemoteLoginAddonTarget,
  RemoteLoginProvider,
  SpotifyVaultData,
  VaultItemWire,
  YtmVaultData,
} from './types';

const STORAGE_KEY = 'neptune:cloud';
const VAULT_KEY_SESSION = 'neptune:cloud-vault-key';

export type CloudProxyMode = 'never' | 'auto' | 'always';

interface PersistedCloud {
  serverUrl: string | null;
  manualOverride: boolean;
  accessToken: string | null;
  refreshToken: string | null;
  deviceId: string;
  deviceName: string;
  user: CloudUser | null;
  proxyAudioStreaming: boolean;
  proxyMode: CloudProxyMode;
}

function defaultBrowserName(): string {
  if (typeof navigator === 'undefined') return 'NepTune Web';
  const ua = navigator.userAgent;
  const browser = /Edg\//.test(ua)
    ? 'Edge'
    : /Firefox\//.test(ua)
      ? 'Firefox'
      : /Chrome\//.test(ua)
        ? 'Chrome'
        : /Safari\//.test(ua)
          ? 'Safari'
          : 'Browser';
  const os = /iPhone|iPad/.test(ua)
    ? 'iOS'
    : /Android/.test(ua)
      ? 'Android'
      : /Mac OS X/.test(ua)
        ? 'Mac'
        : /Windows/.test(ua)
          ? 'Windows'
          : /Linux/.test(ua)
            ? 'Linux'
            : '';
  return os ? `${browser} on ${os}` : browser;
}

function loadPersisted(): PersistedCloud {
  let raw: Partial<PersistedCloud> = {};
  try {
    raw = JSON.parse(localStorage.getItem(STORAGE_KEY) ?? '{}') as Partial<PersistedCloud>;
  } catch {
    // Fresh state
  }
  const legacyProxy = raw.proxyAudioStreaming ?? true;
  const proxyMode: CloudProxyMode =
    raw.proxyMode === 'never' || raw.proxyMode === 'auto' || raw.proxyMode === 'always'
      ? raw.proxyMode
      : legacyProxy
        ? 'auto'
        : 'never';
  return {
    serverUrl: raw.serverUrl ?? null,
    manualOverride: raw.manualOverride ?? false,
    accessToken: raw.accessToken ?? null,
    refreshToken: raw.refreshToken ?? null,
    deviceId: raw.deviceId ?? `web-${crypto.randomUUID().slice(0, 12)}`,
    deviceName: raw.deviceName ?? defaultBrowserName(),
    user: raw.user ?? null,
    proxyAudioStreaming: proxyMode !== 'never',
    proxyMode,
  };
}

function savePersisted(state: PersistedCloud): void {
  try {
    localStorage.setItem(STORAGE_KEY, JSON.stringify(state));
  } catch {
    // Ignore storage quota errors
  }
}

const VAULT_KEY_TTL_MS = 30 * 24 * 60 * 60 * 1000; // 30 days

function readSessionVaultKey(): Uint8Array<ArrayBuffer> | null {
  try {
    const raw = localStorage.getItem(VAULT_KEY_SESSION);
    if (raw) {
      const parsed = JSON.parse(raw) as { key?: string; expiresAt?: number };
      if (parsed.key && typeof parsed.expiresAt === 'number' && Date.now() < parsed.expiresAt) {
        return decodeKeyBase64(parsed.key);
      }
      localStorage.removeItem(VAULT_KEY_SESSION);
    }
    const legacy = sessionStorage.getItem(VAULT_KEY_SESSION);
    if (legacy) {
      const decoded = decodeKeyBase64(legacy);
      writeSessionVaultKey(decoded);
      sessionStorage.removeItem(VAULT_KEY_SESSION);
      return decoded;
    }
    return null;
  } catch {
    return null;
  }
}

function writeSessionVaultKey(key: Uint8Array | null): void {
  try {
    if (key) {
      localStorage.setItem(
        VAULT_KEY_SESSION,
        JSON.stringify({ key: encodeKeyBase64(key), expiresAt: Date.now() + VAULT_KEY_TTL_MS }),
      );
      sessionStorage.removeItem(VAULT_KEY_SESSION);
    } else {
      localStorage.removeItem(VAULT_KEY_SESSION);
      sessionStorage.removeItem(VAULT_KEY_SESSION);
    }
  } catch {
    // Keep in memory only
  }
}

export interface CloudState {
  // Discovery
  discoveryState: 'idle' | 'checking' | 'ready';
  serverUrl: string | null;
  candidateUrl: string | null;
  autoDiscovered: boolean;
  manualOverride: boolean;
  serverHealthy: boolean;
  authStatus: CloudAuthStatus | null;

  // Session
  accessToken: string | null;
  refreshToken: string | null;
  deviceId: string;
  deviceName: string;
  user: CloudUser | null;

  // Zero-Knowledge Vault
  vaultKey: Uint8Array | null;
  vaultUnlocked: boolean;
  vaultItemsRaw: VaultItemWire[];
  vault: DecryptedVault;
  vaultError: string | null;

  // Settings & UI
  proxyAudioStreaming: boolean;
  proxyMode: CloudProxyMode;
  authModalOpen: boolean;
  remoteLoginProvider: RemoteLoginProvider | null;
  remoteLoginAddon: RemoteLoginAddonTarget | null;

  // Actions
  initCloud: () => Promise<void>;
  setManualServerUrl: (raw: string) => Promise<{ ok: boolean; error?: string }>;
  resetToAutoDiscovery: () => Promise<void>;
  refreshAuthStatus: (url?: string) => Promise<CloudAuthStatus | null>;
  register: (input: { username: string; displayName?: string; password: string; inviteCode?: string }) => Promise<void>;
  login: (input: { username: string; password: string }) => Promise<void>;
  unlockVault: (password: string) => Promise<void>;
  refreshVault: () => Promise<void>;
  saveVaultSlot: <K extends 'ytm_accounts' | 'spotify' | 'addons' | 'addon_auth' | 'integrations'>(
    slot: K,
    data: NonNullable<DecryptedVault[K]>,
  ) => Promise<void>;
  clearVaultSlot: (slot: 'ytm_accounts' | 'spotify' | 'addons' | 'addon_auth' | 'integrations') => Promise<void>;
  syncCurrentAddonsToVault: () => Promise<void>;
  logout: (allDevices?: boolean) => Promise<void>;
  setProxyAudioStreaming: (enabled: boolean) => void;
  setProxyMode: (mode: CloudProxyMode) => void;
  openAuthModal: () => void;
  closeAuthModal: () => void;
  openRemoteLogin: (provider: RemoteLoginProvider, addonTarget?: RemoteLoginAddonTarget | null) => void;
  closeRemoteLogin: () => void;
}

const persisted = loadPersisted();
const initialVaultKey = readSessionVaultKey();

const vaultListeners = new Set<() => void>();
export function onCloudVaultChanged(listener: () => void): () => void {
  vaultListeners.add(listener);
  return () => vaultListeners.delete(listener);
}

function notifyVaultChanged(): void {
  vaultListeners.forEach((fn) => fn());
  void queryClient.invalidateQueries({ queryKey: ['yt', 'auth'] });
  void queryClient.invalidateQueries({ queryKey: ['spotify', 'auth'] });
  void queryClient.invalidateQueries({ queryKey: ['extension', 'detect'] });
}

let hydratingAddonsFromVault = false;
let lastSyncedAddonsSnapshot = '';

function serializeAddonsState(
  state: { sources: Array<{ id: string; name: string; url: string; enabled: boolean; admin?: boolean }>; jioSaavn: boolean },
  homePrefs?: { disabled: string[]; order: string[] },
  playlistOrder?: string[],
): string {
  const items = state.sources
    .filter((s) => !s.admin)
    .map((s) => ({ id: s.id, name: s.name, url: s.url, enabled: s.enabled }));
  return JSON.stringify({
    items,
    jioSaavn: state.jioSaavn,
    homeShelfOrder: homePrefs?.order ?? [],
    homeShelfDisabled: homePrefs?.disabled ?? [],
    playlistOrder: playlistOrder ?? [],
  });
}

function hydrateAddonsFromVault(addonsData: AddonsVaultData | undefined): void {
  if (!addonsData) return;
  void Promise.all([
    import('@/addons/client'),
    import('@/addons/homeShelves'),
    import('@/addons/playlistOrder'),
  ]).then(([{ useAddons }, { useAddonHomeShelfPrefs }, { useAddonPlaylistOrder }]) => {
    hydratingAddonsFromVault = true;
    try {
      const current = useAddons.getState();
      if (typeof addonsData.jioSaavn === 'boolean' && addonsData.jioSaavn !== current.jioSaavn) {
        current.setJioSaavn(addonsData.jioSaavn);
      }
      if (Array.isArray(addonsData.homeShelfOrder) || Array.isArray(addonsData.homeShelfDisabled)) {
        const curHome = useAddonHomeShelfPrefs.getState();
        useAddonHomeShelfPrefs.getState().hydrate(
          Array.isArray(addonsData.homeShelfDisabled) ? addonsData.homeShelfDisabled : curHome.disabled,
          Array.isArray(addonsData.homeShelfOrder) ? addonsData.homeShelfOrder : curHome.order,
        );
      }
      if (Array.isArray(addonsData.playlistOrder)) {
        useAddonPlaylistOrder.getState().hydrate(addonsData.playlistOrder);
      }
      if (!Array.isArray(addonsData.items) || addonsData.items.length === 0) return;

      const existingByUrl = new Map(current.sources.map((s) => [s.url, s]));
      const merged = [...current.sources];
      let changed = false;

      for (const item of addonsData.items) {
        if (!item.url || !item.name) continue;
        let normalizedUrl: string;
        try {
          normalizedUrl = endpoint(item.url, 'manifest.json');
        } catch {
          normalizedUrl = item.url;
        }
        const existing = existingByUrl.get(normalizedUrl);
        if (!existing) {
          merged.push({
            id: item.id ?? item.key ?? crypto.randomUUID(),
            name: item.name,
            url: normalizedUrl,
            enabled: item.enabled ?? true,
          });
          changed = true;
        } else if (existing.enabled !== item.enabled) {
          const idx = merged.findIndex((s) => s.url === normalizedUrl);
          if (idx !== -1) {
            merged[idx] = { ...existing, enabled: item.enabled };
            changed = true;
          }
        }
      }

      if (changed) current.update(merged);
    } finally {
      lastSyncedAddonsSnapshot = serializeAddonsState(
        useAddons.getState(),
        useAddonHomeShelfPrefs.getState(),
        useAddonPlaylistOrder.getState().order,
      );
      hydratingAddonsFromVault = false;
    }
  });
}

async function decryptAllVaultItems(rawKey: Uint8Array, items: VaultItemWire[]): Promise<DecryptedVault> {
  const result: DecryptedVault = { versions: {} };
  for (const item of items) {
    result.versions[item.slot] = item.version;
    try {
      if (item.slot === 'ytm_accounts') {
        result.ytm_accounts = await decryptVaultSlot<YtmVaultData>(rawKey, item);
      } else if (item.slot === 'spotify') {
        result.spotify = await decryptVaultSlot<SpotifyVaultData>(rawKey, item);
      } else if (item.slot === 'addons') {
        result.addons = await decryptVaultSlot<AddonsVaultData>(rawKey, item);
      } else if (item.slot === 'addon_auth') {
        result.addon_auth = await decryptVaultSlot<AddonAuthVaultData>(rawKey, item);
      } else if (item.slot === 'integrations') {
        result.integrations = await decryptVaultSlot<IntegrationsVaultData>(rawKey, item);
      }
    } catch {
      // Throw on first bad-key decryption if slot is standard so caller knows password was wrong
      throw new Error('Could not decrypt vault — check your password');
    }
  }
  return result;
}

function persistFromState(s: CloudState): void {
  savePersisted({
    serverUrl: s.serverUrl,
    manualOverride: s.manualOverride,
    accessToken: s.accessToken,
    refreshToken: s.refreshToken,
    deviceId: s.deviceId,
    deviceName: s.deviceName,
    user: s.user,
    proxyAudioStreaming: s.proxyAudioStreaming,
    proxyMode: s.proxyMode,
  });
}

let initPromise: Promise<void> | null = null;

export const useCloud = create<CloudState>((set, get) => ({
  discoveryState: 'idle',
  serverUrl: persisted.serverUrl,
  candidateUrl: null,
  autoDiscovered: false,
  manualOverride: persisted.manualOverride,
  serverHealthy: false,
  authStatus: null,

  accessToken: persisted.accessToken,
  refreshToken: persisted.refreshToken,
  deviceId: persisted.deviceId,
  deviceName: persisted.deviceName,
  user: persisted.user,

  vaultKey: initialVaultKey,
  vaultUnlocked: false,
  vaultItemsRaw: [],
  vault: { versions: {} },
  vaultError: null,

  proxyAudioStreaming: persisted.proxyAudioStreaming,
  proxyMode: persisted.proxyMode,
  authModalOpen: false,
  remoteLoginProvider: null,
  remoteLoginAddon: null,

  initCloud: async () => {
    if (initPromise) return initPromise;
    initPromise = (async () => {
      set({ discoveryState: 'checking' });
      const { serverUrl: savedUrl, manualOverride } = get();
      const discovered = await discoverCloudServer({ savedUrl, manualOverride });
      set({
        discoveryState: 'ready',
        serverUrl: discovered.serverUrl,
        candidateUrl: discovered.candidateUrl,
        autoDiscovered: discovered.autoDiscovered,
        serverHealthy: discovered.healthy,
      });
      persistFromState(get());

      if (discovered.serverUrl && discovered.healthy) {
        void get().refreshAuthStatus(discovered.serverUrl);
        if (get().accessToken || get().refreshToken) {
          try {
            const me = await cloudApi.getMe();
            set({ user: me.user });
            persistFromState(get());
            await get().refreshVault();
    void import('@/addons/client').then((m) => m.syncServerAddons());
          } catch {
            // Session expired or invalid; token provider will clear if refresh failed
          }
        }
      }
    })();
    return initPromise;
  },

  refreshAuthStatus: async (url) => {
    const target = url ?? get().serverUrl;
    if (!target) return null;
    try {
      const status = await cloudApi.getAuthStatus(target);
      set({ authStatus: status, serverHealthy: true });
      return status;
    } catch {
      set({ authStatus: null });
      return null;
    }
  },

  setManualServerUrl: async (raw) => {
    const normalized = normalizeServerUrl(raw);
    if (!normalized) return { ok: false, error: 'Enter a valid server URL (e.g. https://nepapi.example.com)' };
    const healthy = await probeServerHealth(normalized);
    if (!healthy) {
      return { ok: false, error: `Could not reach ${normalized}/health` };
    }
    set({
      serverUrl: normalized,
      manualOverride: true,
      autoDiscovered: false,
      serverHealthy: true,
    });
    persistFromState(get());
    await get().refreshAuthStatus(normalized);
    return { ok: true };
  },

  resetToAutoDiscovery: async () => {
    set({ manualOverride: false });
    persistFromState(get());
    initPromise = null;
    await get().initCloud();
  },

  register: async ({ username, displayName, password, inviteCode }) => {
    const { serverUrl, deviceId, deviceName } = get();
    if (!serverUrl) throw new Error('Set a NepTune Cloud server URL first');
    const res = await cloudApi.register(serverUrl, {
      username,
      displayName: displayName || undefined,
      password,
      inviteCode: inviteCode || undefined,
      deviceId,
      deviceName,
      platform: 'web',
    });
    const vaultKey = await deriveVaultKey(password, res.user.kdf);
    writeSessionVaultKey(vaultKey);
    set({
      accessToken: res.accessToken,
      refreshToken: res.refreshToken,
      user: res.user,
      deviceId: res.deviceId,
      vaultKey,
      vaultUnlocked: true,
      vaultError: null,
      authModalOpen: false,
    });
    persistFromState(get());
    await get().refreshAuthStatus(serverUrl);
    await get().refreshVault();
    void import('@/addons/client').then((m) => m.syncServerAddons());
    notifyVaultChanged();
  },

  login: async ({ username, password }) => {
    const { serverUrl, deviceId, deviceName } = get();
    if (!serverUrl) throw new Error('Set a NepTune Cloud server URL first');
    const res = await cloudApi.login(serverUrl, {
      username,
      password,
      deviceId,
      deviceName,
      platform: 'web',
    });
    const vaultKey = await deriveVaultKey(password, res.user.kdf);
    writeSessionVaultKey(vaultKey);
    set({
      accessToken: res.accessToken,
      refreshToken: res.refreshToken,
      user: res.user,
      deviceId: res.deviceId,
      vaultKey,
      vaultUnlocked: false,
      vaultError: null,
      authModalOpen: false,
    });
    persistFromState(get());
    await get().refreshVault();
    void import('@/addons/client').then((m) => m.syncServerAddons());
    notifyVaultChanged();
  },

  unlockVault: async (password) => {
    const user = get().user;
    if (!user) throw new Error('Sign in first');
    const vaultKey = await deriveVaultKey(password, user.kdf);
    const items = get().vaultItemsRaw.length ? get().vaultItemsRaw : (await cloudApi.getVault()).items;
    const decrypted = await decryptAllVaultItems(vaultKey, items);
    writeSessionVaultKey(vaultKey);
    set({
      vaultKey,
      vaultUnlocked: true,
      vaultItemsRaw: items,
      vault: decrypted,
      vaultError: null,
    });
    hydrateAddonsFromVault(decrypted.addons);
    notifyVaultChanged();
  },

  refreshVault: async () => {
    if (!get().accessToken && !get().refreshToken) return;
    const { kdf, items } = await cloudApi.getVault();
    const user = get().user;
    if (user) {
      set({ user: { ...user, kdf } });
      persistFromState(get());
    }
    set({ vaultItemsRaw: items });
    const vaultKey = get().vaultKey;
    if (!vaultKey) {
      set({ vaultUnlocked: false });
      return;
    }
    try {
      const decrypted = await decryptAllVaultItems(vaultKey, items);
      set({ vault: decrypted, vaultUnlocked: true, vaultError: null });
      hydrateAddonsFromVault(decrypted.addons);
      notifyVaultChanged();
    } catch (err) {
      set({
        vaultUnlocked: false,
        vaultError: err instanceof Error ? err.message : 'Failed to decrypt vault',
      });
    }
  },

  saveVaultSlot: async (slot, data) => {
    const { vaultKey, vault } = get();
    if (!vaultKey) throw new Error('Unlock your Zero-Knowledge Vault first');
    const sealed = await encryptVaultSlot(vaultKey, data, slot);
    const expectedVersion = vault.versions[slot];
    const { item } = await cloudApi.putVaultSlot(slot, {
      ...sealed,
      ...(expectedVersion !== undefined ? { expectedVersion } : {}),
    });
    const nextVault: DecryptedVault = {
      ...vault,
      [slot]: data,
      versions: { ...vault.versions, [slot]: item.version },
    };
    set((s) => ({
      vault: nextVault,
      vaultItemsRaw: [...s.vaultItemsRaw.filter((i) => i.slot !== slot), item],
    }));
    if (slot === 'addons') hydrateAddonsFromVault(data as AddonsVaultData);
    if (slot === 'addon_auth') {
      void queryClient.invalidateQueries({ queryKey: ['addon-home-shelves'] });
      void queryClient.invalidateQueries({ queryKey: ['addon-home-shelf-list'] });
      void queryClient.invalidateQueries({ queryKey: ['library'] });
    }
    notifyVaultChanged();
  },

  clearVaultSlot: async (slot) => {
    const { vault } = get();
    await cloudApi.deleteVaultSlot(slot);
    const nextVault: DecryptedVault = {
      ...vault,
      versions: { ...vault.versions },
    };
    delete nextVault[slot];
    delete nextVault.versions[slot];
    set((s) => ({
      vault: nextVault,
      vaultItemsRaw: s.vaultItemsRaw.filter((i) => i.slot !== slot),
    }));
    if (slot === 'addon_auth') {
      void queryClient.invalidateQueries({ queryKey: ['addon-home-shelves'] });
      void queryClient.invalidateQueries({ queryKey: ['addon-home-shelf-list'] });
      void queryClient.invalidateQueries({ queryKey: ['library'] });
    }
    notifyVaultChanged();
  },

  syncCurrentAddonsToVault: async () => {
    const [{ useAddons }, { useAddonHomeShelfPrefs }, { useAddonPlaylistOrder }] = await Promise.all([
      import('@/addons/client'),
      import('@/addons/homeShelves'),
      import('@/addons/playlistOrder'),
    ]);
    const { sources, jioSaavn } = useAddons.getState();
    const { order: homeShelfOrder, disabled: homeShelfDisabled } = useAddonHomeShelfPrefs.getState();
    const playlistOrder = useAddonPlaylistOrder.getState().order;
    const items = sources
      .filter((s) => !s.admin)
      .map((s) => ({ id: s.id, name: s.name, url: s.url, enabled: s.enabled }));
    lastSyncedAddonsSnapshot = serializeAddonsState(
      { sources, jioSaavn },
      { disabled: homeShelfDisabled, order: homeShelfOrder },
      playlistOrder,
    );
    await get().saveVaultSlot('addons', { items, jioSaavn, homeShelfOrder, homeShelfDisabled, playlistOrder });
  },

  logout: async (allDevices = false) => {
    const { refreshToken } = get();
    await cloudApi.logout(refreshToken, allDevices).catch(() => undefined);
    clearStreamTicketCache();
    writeSessionVaultKey(null);
    set({
      accessToken: null,
      refreshToken: null,
      user: null,
      vaultKey: null,
      vaultUnlocked: false,
      vaultItemsRaw: [],
      vault: { versions: {} },
      vaultError: null,
      remoteLoginProvider: null,
      remoteLoginAddon: null,
    });
    persistFromState(get());
    notifyVaultChanged();
  },

  setProxyAudioStreaming: (enabled) => {
    const mode: CloudProxyMode = enabled ? 'auto' : 'never';
    set({ proxyAudioStreaming: enabled, proxyMode: mode });
    persistFromState(get());
  },

  setProxyMode: (mode) => {
    set({ proxyMode: mode, proxyAudioStreaming: mode !== 'never' });
    persistFromState(get());
  },

  openAuthModal: () => set({ authModalOpen: true }),
  closeAuthModal: () => set({ authModalOpen: false }),
  openRemoteLogin: (provider, addonTarget = null) =>
    set({ remoteLoginProvider: provider, remoteLoginAddon: provider === 'addon' ? addonTarget : null }),
  closeRemoteLogin: () => set({ remoteLoginProvider: null, remoteLoginAddon: null }),
}));

// Auto-sync user audio add-ons, Home shelves order, and playlist order to Zero-Knowledge Vault
let addonAutoSyncTimer: ReturnType<typeof setTimeout> | null = null;
queueMicrotask(() => {
  void Promise.all([
    import('@/addons/client'),
    import('@/addons/homeShelves'),
    import('@/addons/playlistOrder'),
  ]).then(([{ useAddons }, { useAddonHomeShelfPrefs }, { useAddonPlaylistOrder }]) => {
    const scheduleSync = () => {
      if (hydratingAddonsFromVault) return;
      const cloud = useCloud.getState();
      if (!cloud.user || !cloud.vaultUnlocked || !cloud.vaultKey) return;
      const snapshot = serializeAddonsState(
        useAddons.getState(),
        useAddonHomeShelfPrefs.getState(),
        useAddonPlaylistOrder.getState().order,
      );
      if (snapshot === lastSyncedAddonsSnapshot) return;

      if (addonAutoSyncTimer) clearTimeout(addonAutoSyncTimer);
      addonAutoSyncTimer = setTimeout(() => {
        addonAutoSyncTimer = null;
        const latest = useCloud.getState();
        if (!latest.user || !latest.vaultUnlocked || !latest.vaultKey) return;
        const latestSnap = serializeAddonsState(
          useAddons.getState(),
          useAddonHomeShelfPrefs.getState(),
          useAddonPlaylistOrder.getState().order,
        );
        if (latestSnap === lastSyncedAddonsSnapshot) return;
        void latest.syncCurrentAddonsToVault().catch(() => undefined);
      }, 800);
    };
    useAddons.subscribe(scheduleSync);
    useAddonHomeShelfPrefs.subscribe(scheduleSync);
    useAddonPlaylistOrder.subscribe(scheduleSync);
  });
});

// Wire API client token provider to the Zustand store
registerCloudTokenProvider({
  getServerUrl: () => useCloud.getState().serverUrl,
  getAccessToken: () => useCloud.getState().accessToken,
  getRefreshToken: () => useCloud.getState().refreshToken,
  onTokensRefreshed: (res: CloudAuthResponse) => {
    useCloud.setState({
      accessToken: res.accessToken,
      refreshToken: res.refreshToken,
      user: res.user,
      deviceId: res.deviceId,
    });
    persistFromState(useCloud.getState());
  },
  onAuthLost: () => {
    clearStreamTicketCache();
    writeSessionVaultKey(null);
    useCloud.setState({
      accessToken: null,
      refreshToken: null,
      user: null,
      vaultKey: null,
      vaultUnlocked: false,
      vault: { versions: {} },
      remoteLoginProvider: null,
      remoteLoginAddon: null,
    });
    persistFromState(useCloud.getState());
    notifyVaultChanged();
  },
});

registerAddonAuthTokenProvider((addonId: string) => {
  const accounts = useCloud.getState().vault.addon_auth?.accounts;
  if (!accounts) return null;
  const direct = accounts[addonId];
  if (direct?.token) return direct.token;
  const lower = addonId.toLowerCase();
  for (const [k, v] of Object.entries(accounts)) {
    if (k.toLowerCase() === lower && v?.token) return v.token;
  }
  return null;
});

function decodeSingleJwtExpMs(token: string | null | undefined): number | null {
  if (!token) return null;
  const parts = token.split('.');
  if (parts.length !== 3) return null;
  const part = parts[1];
  if (!part) return null;
  try {
    const base64 = part.replace(/-/g, '+').replace(/_/g, '/');
    const padded = base64 + '='.repeat((4 - (base64.length % 4)) % 4);
    const payload = JSON.parse(atob(padded)) as { exp?: unknown };
    return typeof payload?.exp === 'number' && payload.exp > 0 ? payload.exp * 1000 : null;
  } catch {
    return null;
  }
}

function decodeJwtExpMs(token: string | null | undefined): number | null {
  if (!token) return null;
  if (token.startsWith('scb2:')) {
    try {
      const b64 = token.slice(5).replace(/-/g, '+').replace(/_/g, '/');
      const padded = b64 + '='.repeat((4 - (b64.length % 4)) % 4);
      const parsed = JSON.parse(atob(padded)) as { web?: string; api?: string };
      const exps = [decodeSingleJwtExpMs(parsed.web), decodeSingleJwtExpMs(parsed.api)].filter(
        (v): v is number => typeof v === 'number' && Number.isFinite(v) && v > 0,
      );
      return exps.length ? Math.min(...exps) : null;
    } catch {
      return null;
    }
  }
  return decodeSingleJwtExpMs(token);
}

const addonRefreshInFlight = new Map<string, Promise<void>>();
const ADDON_REFRESH_LEAD_MS = 10 * 60_000; // Refresh 10 minutes before expiry

export async function refreshExpiringAddonTokens(): Promise<void> {
  const state = useCloud.getState();
  if (!state.vaultKey || !state.vaultUnlocked) return;
  const accounts = state.vault.addon_auth?.accounts;
  if (!accounts) return;

  const { useAddons, refreshAddonAuthToken } = await import('@/addons/client');
  const sources = useAddons.getState().sources;

  for (const [addonId, account] of Object.entries(accounts)) {
    const refreshToken = account?.refreshToken?.trim();
    if (!refreshToken) continue;
    const expMs = account.expiresAt ?? decodeJwtExpMs(account.token);
    if (expMs != null && expMs - Date.now() > ADDON_REFRESH_LEAD_MS) continue;
    if (addonRefreshInFlight.has(addonId)) continue;

    const source = sources.find(
      (s) => !s.ownerOff && (s.addonId || s.id).toLowerCase() === addonId.toLowerCase(),
    );
    if (!source?.url) continue;

    const job = (async () => {
      try {
        const refreshed = await refreshAddonAuthToken(source.url, account.token || null, refreshToken);
        const latest = useCloud.getState().vault.addon_auth?.accounts ?? {};
        await useCloud.getState().saveVaultSlot('addon_auth', {
          accounts: {
            ...latest,
            [addonId]: {
              ...latest[addonId],
              token: refreshed.token,
              refreshToken: refreshed.refreshToken,
              expiresAt: refreshed.expiresAt ?? decodeJwtExpMs(refreshed.token),
              updatedAt: Date.now(),
            },
          },
        });
      } catch {
        // Silent failure — user can still re-enter token if refresh token was revoked.
      }
    })().finally(() => {
      addonRefreshInFlight.delete(addonId);
    });
    addonRefreshInFlight.set(addonId, job);
  }
}

if (typeof window !== 'undefined') {
  let lastVaultVersion = -1;
  useCloud.subscribe((state) => {
    const v = state.vault.versions.addon_auth ?? 0;
    if (state.vaultUnlocked && v > 0 && v !== lastVaultVersion) {
      lastVaultVersion = v;
      void refreshExpiringAddonTokens();
    }
  });
  // Also re-check once server add-ons finish syncing (avoids startup race when vault unlocks before sources load).
  void import('@/addons/client').then(({ useAddons }) => {
    let lastCount = -1;
    useAddons.subscribe((s) => {
      if (s.sources.length !== lastCount) {
        lastCount = s.sources.length;
        if (lastCount > 0) void refreshExpiringAddonTokens();
      }
    });
  });
  // Re-check immediately when returning to the tab/PWA (critical on iOS Safari where timers pause in background).
  document.addEventListener('visibilitychange', () => {
    if (document.visibilityState === 'visible') {
      void refreshExpiringAddonTokens();
    }
  });
  window.setInterval(() => {
    void refreshExpiringAddonTokens();
  }, 5 * 60_000);
}

export function isCloudAuthenticated(): boolean {
  const s = useCloud.getState();
  return Boolean(s.serverUrl && (s.accessToken || s.refreshToken) && s.user);
}
