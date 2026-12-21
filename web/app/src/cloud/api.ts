import type {
  CloudAddonMode,
  CloudAuthResponse,
  CloudAuthStatus,
  CloudGuestJoinResponse,
  CloudGuestPinResponse,
  CloudInvite,
  CloudServerAddon,
  CloudSessionInfo,
  CloudSyncPullResponse,
  CloudSyncSnapshot,
  CloudUser,
  CloudUserServerAddon,
  ProxyFetchResult,
  ProxyProfile,
  RemoteLoginProvider,
  RemoteLoginSessionInfo,
  VaultItemWire,
} from './types';

export class CloudApiError extends Error {
  constructor(
    public readonly status: number,
    public readonly code: string,
    message: string,
    public readonly details?: unknown,
  ) {
    super(message);
    this.name = 'CloudApiError';
  }
}

export interface TokenProvider {
  getServerUrl: () => string | null;
  getAccessToken: () => string | null;
  getRefreshToken: () => string | null;
  onTokensRefreshed: (res: CloudAuthResponse) => void;
  onAuthLost: () => void;
}

let provider: TokenProvider | null = null;
let refreshInFlight: Promise<string | null> | null = null;

export function registerCloudTokenProvider(next: TokenProvider): void {
  provider = next;
}

function baseUrl(): string {
  const url = provider?.getServerUrl();
  if (!url) throw new CloudApiError(0, 'NO_SERVER', 'No NepTune Cloud server configured');
  return url.replace(/\/+$/, '');
}

async function parseError(res: Response): Promise<CloudApiError> {
  const body = (await res.json().catch(() => null)) as { error?: { code?: string; message?: string; details?: unknown } } | null;
  return new CloudApiError(
    res.status,
    body?.error?.code ?? `HTTP_${res.status}`,
    body?.error?.message ?? `Server answered HTTP ${res.status}`,
    body?.error?.details,
  );
}

async function tryRefreshAccessToken(): Promise<string | null> {
  if (!provider) return null;
  const rt = provider.getRefreshToken();
  const url = provider.getServerUrl();
  if (!rt || !url) return null;

  refreshInFlight ??= (async () => {
    try {
      const res = await fetch(`${url.replace(/\/+$/, '')}/v1/auth/refresh`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ refreshToken: rt }),
      });
      if (!res.ok) {
        if (res.status === 401) provider?.onAuthLost();
        return null;
      }
      const data = (await res.json()) as CloudAuthResponse;
      provider?.onTokensRefreshed(data);
      return data.accessToken;
    } catch {
      return null;
    } finally {
      refreshInFlight = null;
    }
  })();

  return refreshInFlight;
}

async function requestJson<T>(
  path: string,
  init: {
    method?: string;
    body?: unknown;
    auth?: boolean;
    baseOverride?: string;
    signal?: AbortSignal;
    timeoutMs?: number;
  } = {},
): Promise<T> {
  const targetBase = (init.baseOverride ?? baseUrl()).replace(/\/+$/, '');
  const doFetch = async (token: string | null) => {
    const headers: Record<string, string> = {};
    if (init.body !== undefined) headers['Content-Type'] = 'application/json';
    if (init.auth && token) headers['Authorization'] = `Bearer ${token}`;
    const signal = init.timeoutMs
      ? init.signal
        ? AbortSignal.any([init.signal, AbortSignal.timeout(init.timeoutMs)])
        : AbortSignal.timeout(init.timeoutMs)
      : init.signal;
    return fetch(`${targetBase}${path}`, {
      method: init.method ?? 'GET',
      headers,
      body: init.body !== undefined ? JSON.stringify(init.body) : undefined,
      signal,
    });
  };

  let token = init.auth ? (provider?.getAccessToken() ?? null) : null;
  if (init.auth && !token) {
    token = await tryRefreshAccessToken();
    if (!token) throw new CloudApiError(401, 'UNAUTHORIZED', 'Not signed in to NepTune Cloud');
  }

  let res = await doFetch(token);
  if (res.status === 401 && init.auth) {
    const refreshed = await tryRefreshAccessToken();
    if (refreshed) {
      res = await doFetch(refreshed);
    }
  }

  if (!res.ok) throw await parseError(res);
  if (res.status === 204) return undefined as T;
  return (await res.json()) as T;
}

// --- Auth & Invites ---

export const cloudApi = {
  getAuthStatus: (serverUrl: string) =>
    requestJson<CloudAuthStatus>('/v1/auth/status', { baseOverride: serverUrl, timeoutMs: 6000 }),

  register: (
    serverUrl: string,
    payload: {
      username: string;
      displayName?: string;
      password: string;
      inviteCode?: string;
      deviceId: string;
      deviceName: string;
      platform: 'web';
    },
  ) => requestJson<CloudAuthResponse>('/v1/auth/register', { method: 'POST', body: payload, baseOverride: serverUrl }),

  login: (
    serverUrl: string,
    payload: {
      username: string;
      password: string;
      deviceId: string;
      deviceName: string;
      platform: 'web';
    },
  ) => requestJson<CloudAuthResponse>('/v1/auth/login', { method: 'POST', body: payload, baseOverride: serverUrl }),

  logout: (refreshToken?: string | null, allDevices = false) =>
    requestJson<void>('/v1/auth/logout', {
      method: 'POST',
      auth: true,
      body: { ...(refreshToken ? { refreshToken } : {}), allDevices },
    }),

  getMe: () =>
    requestJson<{ user: CloudUser; session: { sessionId: string; deviceId: string; deviceName: string; platform: string } }>('/v1/auth/me', {
      auth: true,
    }),

  listSessions: () => requestJson<{ sessions: CloudSessionInfo[] }>('/v1/auth/sessions', { auth: true }),

  revokeSession: (sessionId: string) =>
    requestJson<void>(`/v1/auth/sessions/${encodeURIComponent(sessionId)}`, { method: 'DELETE', auth: true }),

  createInvite: (payload: { maxUses?: number; expiresInHours?: number; note?: string }) =>
    requestJson<CloudInvite>('/v1/auth/invites', { method: 'POST', auth: true, body: payload }),

  listInvites: () => requestJson<{ invites: CloudInvite[] }>('/v1/auth/invites', { auth: true }),

  revokeInvite: (code: string) =>
    requestJson<void>(`/v1/auth/invites/${encodeURIComponent(code)}`, { method: 'DELETE', auth: true }),

  // --- Vault ---

  getVault: () => requestJson<{ kdf: CloudUser['kdf']; items: VaultItemWire[] }>('/v1/vault', { auth: true }),

  putVaultSlot: (
    slot: string,
    payload: { ciphertext: string; iv: string; tag: string; aad?: string; expectedVersion?: number },
  ) => requestJson<{ item: VaultItemWire }>(`/v1/vault/${encodeURIComponent(slot)}`, { method: 'PUT', auth: true, body: payload }),

  deleteVaultSlot: (slot: string) =>
    requestJson<void>(`/v1/vault/${encodeURIComponent(slot)}`, { method: 'DELETE', auth: true }),

  // --- Sync ---

  getSyncSnapshot: () => requestJson<CloudSyncSnapshot>('/v1/sync/snapshot', { auth: true }),

  pullSync: (since: number, limit = 500) =>
    requestJson<CloudSyncPullResponse>(`/v1/sync/pull?since=${encodeURIComponent(String(since))}&limit=${limit}`, { auth: true }),

  pushSync: (payload: Record<string, unknown>) =>
    requestJson<{ applied: number; latestSeq: number; conflicts: unknown[] }>('/v1/sync/push', {
      method: 'POST',
      auth: true,
      body: payload,
    }),

  // --- Proxy ---

  proxyFetch: (
    payload: {
      url: string;
      method?: 'GET' | 'POST' | 'PUT' | 'PATCH' | 'DELETE' | 'HEAD';
      profile?: ProxyProfile;
      headers?: Record<string, string>;
      body?: string;
      responseType?: 'text' | 'base64';
    },
    opts?: { signal?: AbortSignal; timeoutMs?: number },
  ) =>
    requestJson<ProxyFetchResult>('/v1/proxy/fetch', {
      method: 'POST',
      auth: true,
      body: payload,
      signal: opts?.signal,
      timeoutMs: opts?.timeoutMs ?? 45_000,
    }),

  mintStreamTicket: (payload: { url: string; profile?: ProxyProfile; headers?: Record<string, string>; ttlSeconds?: number }) =>
    requestJson<{ ticket: string; streamUrl: string; expiresAt: number }>('/v1/proxy/ticket', {
      method: 'POST',
      auth: true,
      body: payload,
      timeoutMs: 15_000,
    }),

  // --- Connect / TV Guest PIN ---

  createGuestPin: (payload?: { deviceId?: string; deviceName?: string }) =>
    requestJson<CloudGuestPinResponse>('/v1/connect/guest-pin', { method: 'POST', auth: true, body: payload ?? {} }),

  listGuests: () =>
    requestJson<{
      pins: Array<{ id: string; pin: string | null; formattedPin: string | null; hostDeviceId: string; hostDeviceName: string; pinExpiresAt: number; sessionExpiresAt: number }>;
      guests: Array<{ id: string; pinId: string; hostDeviceId: string; guestName: string; expiresAt: number }>;
    }>('/v1/connect/guests', { auth: true }),

  revokeGuest: (id: string) =>
    requestJson<void>(`/v1/connect/guests/${encodeURIComponent(id)}`, { method: 'DELETE', auth: true }),

  joinGuestPin: (serverUrl: string, payload: { pin: string; guestName: string }) =>
    requestJson<CloudGuestJoinResponse>('/v1/connect/guest-join', {
      method: 'POST',
      body: payload,
      baseOverride: serverUrl,
    }),

  // --- Opt-in Remote Login Browser ---

  getRemoteLoginStatus: () =>
    requestJson<{ enabled: boolean; reachable: boolean }>('/v1/remote-login/status', {
      auth: true,
      timeoutMs: 6_000,
    }),

  startRemoteLoginSession: (payload: {
    provider: RemoteLoginProvider;
    width?: number;
    height?: number;
    addonAuth?: { loginUrl: string; cookieDomains: string[]; cookieName: string; label?: string };
  }) =>
    requestJson<RemoteLoginSessionInfo>('/v1/remote-login/sessions', {
      method: 'POST',
      auth: true,
      body: payload,
      timeoutMs: 25_000,
    }),

  cancelRemoteLoginSession: (sessionId: string) =>
    requestJson<void>(`/v1/remote-login/sessions/${encodeURIComponent(sessionId)}`, {
      method: 'DELETE',
      auth: true,
      timeoutMs: 8_000,
    }),

  // --- Standby Android TV Wake-to-Play ---

  startTvWakePairing: (deviceId: string, lanIp?: string) =>
    requestJson<{ deviceId: string; deviceName: string; lanIp: string; expiresAt: number }>(
      `/v1/connect/tv/${encodeURIComponent(deviceId)}/pair/start`,
      {
        method: 'POST',
        auth: true,
        body: lanIp ? { lanIp } : {},
        timeoutMs: 12_000,
      },
    ),

  confirmTvWakePairing: (deviceId: string, code: string) =>
    requestJson<{ tv: import('./types').CloudRegisteredTv }>(
      `/v1/connect/tv/${encodeURIComponent(deviceId)}/pair/confirm`,
      {
        method: 'POST',
        auth: true,
        body: { code },
        timeoutMs: 12_000,
      },
    ),

  wakeTv: (deviceId: string) =>
    requestJson<{ ok: boolean; wokeFromStandby: boolean; deviceId: string }>(
      `/v1/connect/tv/${encodeURIComponent(deviceId)}/wake`,
      {
        method: 'POST',
        auth: true,
        body: {},
        timeoutMs: 15_000,
      },
    ),

  // --- Server-managed Add-ons ---
  listServerAddons: () =>
    requestJson<{ addons: CloudUserServerAddon[] }>('/v1/addons', { auth: true }),

  setServerAddonPreference: (id: string, enabled: boolean) =>
    requestJson<{ addon: CloudUserServerAddon }>(`/v1/addons/${encodeURIComponent(id)}/preference`, {
      method: 'PUT',
      auth: true,
      body: { enabled },
    }),

  listAdminServerAddons: () =>
    requestJson<{ addons: CloudServerAddon[] }>('/v1/addons/admin', { auth: true }),

  addAdminServerAddon: (input: { url: string; mode?: CloudAddonMode; enabled?: boolean; name?: string }) =>
    requestJson<{ addon: CloudServerAddon }>('/v1/addons/admin', {
      method: 'POST',
      auth: true,
      body: input,
      timeoutMs: 15_000,
    }),

  updateAdminServerAddon: (
    id: string,
    patch: { mode?: CloudAddonMode; enabled?: boolean; name?: string; sortOrder?: number },
  ) =>
    requestJson<{ addon: CloudServerAddon }>(`/v1/addons/admin/${encodeURIComponent(id)}`, {
      method: 'PATCH',
      auth: true,
      body: patch,
    }),

  refreshAdminServerAddon: (id: string) =>
    requestJson<{ addon: CloudServerAddon }>(`/v1/addons/admin/${encodeURIComponent(id)}/refresh`, {
      method: 'POST',
      auth: true,
      body: {},
      timeoutMs: 15_000,
    }),

  deleteAdminServerAddon: (id: string) =>
    requestJson<void>(`/v1/addons/admin/${encodeURIComponent(id)}`, {
      method: 'DELETE',
      auth: true,
    }),
};

export async function ensureFreshAccessToken(forceRefresh = false): Promise<string | null> {
  if (!forceRefresh) {
    const existing = provider?.getAccessToken();
    if (existing) return existing;
  }
  return tryRefreshAccessToken();
}

// --- Cached Stream Ticket Helper for Audio Seeking (Range) ---

const ticketCache = new Map<string, { streamUrl: string; expiresAt: number }>();

export function clearStreamTicketCache(): void {
  ticketCache.clear();
}

export async function getProxiedStreamUrl(
  targetUrl: string,
  profile: ProxyProfile = 'none',
  headers?: Record<string, string>,
): Promise<string> {
  const key = `${profile}|${targetUrl}`;
  const cached = ticketCache.get(key);
  if (cached && cached.expiresAt - Date.now() > 120_000) {
    return cached.streamUrl;
  }
  const server = baseUrl();
  const minted = await cloudApi.mintStreamTicket({ url: targetUrl, profile, headers });
  // Use current server URL origin so dev/custom domains always resolve cleanly
  const streamUrl = `${server}/v1/proxy/stream?st=${encodeURIComponent(minted.ticket)}`;
  if (ticketCache.size > 150) ticketCache.clear();
  ticketCache.set(key, { streamUrl, expiresAt: minted.expiresAt });
  return streamUrl;
}
