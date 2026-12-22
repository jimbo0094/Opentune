export interface CloudKdf {
  algorithm: 'PBKDF2-SHA256' | 'argon2id' | string;
  salt: string;
  params: Record<string, number | string>;
}

export interface CloudUser {
  id: string;
  username: string;
  displayName: string;
  role: 'admin' | 'user';
  kdf: CloudKdf;
  createdAt: number;
}

export interface CloudAuthResponse {
  accessToken: string;
  refreshToken: string;
  expiresIn: number;
  sessionId: string;
  deviceId: string;
  user: CloudUser;
}

export interface CloudAuthStatus {
  registrationMode: 'invite_only' | 'open' | 'closed';
  hasUsers: boolean;
  requiresInvite: boolean;
  remoteLoginEnabled?: boolean;
}

export type RemoteLoginProvider = 'youtube' | 'spotify' | 'addon';

export interface AddonRemoteAuthDescriptor {
  loginUrl: string;
  cookieDomains: string[];
  cookieName: string;
  label?: string;
}

export interface RemoteLoginAddonTarget {
  addonId: string;
  name: string;
  url: string;
  auth: AddonRemoteAuthDescriptor;
}

export interface RemoteLoginSessionInfo {
  sessionId: string;
  provider: RemoteLoginProvider;
  expiresAt: number;
  viewport: { width: number; height: number };
}

export type RemoteLoginServerMessage =
  | {
      type: 'status';
      status: 'launching' | 'ready' | 'capturing' | 'completed' | 'error' | 'closed';
      url?: string;
      message?: string;
      expiresAt?: number;
      viewport?: { width: number; height: number };
    }
  | {
      type: 'frame';
      data: string;
      width: number;
      height: number;
    }
  | {
      type: 'complete';
      provider: RemoteLoginProvider;
      credentials: {
        cookie?: string;
        accountName?: string | null;
        sp_dc?: string;
        token?: string;
      };
    }
  | {
      type: 'error';
      message: string;
    };

export interface CloudInvite {
  code: string;
  maxUses: number;
  uses: number;
  note: string | null;
  expiresAt: number | null;
  revokedAt?: number | null;
  createdAt: number;
}

export interface CloudSessionInfo {
  id: string;
  deviceId: string;
  deviceName: string;
  platform: string;
  userAgent: string | null;
  ipAddress: string | null;
  lastUsedAt: number;
  createdAt: number;
  expiresAt: number;
  current: boolean;
}

export interface VaultItemWire {
  slot: string;
  ciphertext: string;
  iv: string;
  tag: string;
  aad: string | null;
  version: number;
  updatedAt: number;
  updatedByDeviceId: string | null;
}

/** Matches Android AccountStore.Stored + web brand channel metadata */
export interface VaultYtmAccount {
  id: string;
  cookie: string;
  name?: string;
  email?: string | null;
  photo?: string | null;
  pageId?: string | null;
  dataSyncId?: string | null;
  channelName?: string | null;
  authUser?: string;
}

export interface YtmVaultData {
  accounts: VaultYtmAccount[];
  activeId?: string | null;
  connected?: boolean;
}

export interface SpotifyVaultData {
  sp_dc: string;
  deviceId?: string;
  connected?: boolean;
}

export interface VaultAddonEntry {
  id?: string;
  key?: string;
  name: string;
  url: string;
  enabled: boolean;
}

export interface AddonsVaultData {
  items: VaultAddonEntry[];
  jioSaavn?: boolean;
  homeShelfOrder?: string[];
  homeShelfDisabled?: string[];
  playlistOrder?: string[];
}

export interface IntegrationsVaultData {
  discordToken?: string | null;
  lastfmKey?: string | null;
  listenbrainzToken?: string | null;
}

export interface AddonAuthAccount {
  token: string;
  refreshToken?: string | null;
  expiresAt?: number | null;
  accountName?: string | null;
  avatarUrl?: string | null;
  updatedAt?: number;
}

export interface AddonAuthVaultData {
  accounts: Record<string, AddonAuthAccount>;
}

export interface DecryptedVault {
  ytm_accounts?: YtmVaultData;
  spotify?: SpotifyVaultData;
  addons?: AddonsVaultData;
  addon_auth?: AddonAuthVaultData;
  integrations?: IntegrationsVaultData;
  versions: Record<string, number>;
}

export type ProxyProfile = 'none' | 'ytm' | 'yt_web' | 'yt_botguard' | 'yt_stream' | 'spotify' | 'apple' | 'lyrics' | 'addon';

export interface ProxyFetchResult {
  status: number;
  finalUrl: string;
  headers: Record<string, string>;
  body: string;
  encoding: 'text' | 'base64';
}

export interface CloudSongRef {
  videoId: string;
  title: string;
  artist: string;
  thumbnailUrl?: string | null;
  durationText?: string | null;
  albumName?: string | null;
  explicit?: boolean | null;
  setVideoId?: string | null;
}

export interface CloudPlayRecord {
  id?: string;
  videoId: string;
  title: string;
  artist: string;
  thumbnailUrl?: string | null;
  durationText?: string | null;
  albumName?: string | null;
  playedAt: number;
  listenedMs: number;
  explicit?: boolean | null;
  artistId?: string | null;
  fromAccount?: boolean;
  deletedAt?: number | null;
}

export interface CloudSmartRules {
  from: 'EVERYTHING' | 'HISTORY' | 'LIKED' | 'DOWNLOADS';
  minPlays: number;
  playedWithinDays?: number | null;
  notPlayedForDays?: number | null;
  newWithinDays?: number | null;
  likedOnly: boolean;
  downloadedOnly: boolean;
  losslessOnly: boolean;
  artist: string;
  sort: 'MOST_PLAYED' | 'RECENTLY_PLAYED' | 'LONGEST_UNPLAYED' | 'NEWEST' | 'TITLE' | 'ARTIST' | 'SHUFFLE';
  limit?: number | null;
}

export interface CloudSmartPlaylist {
  id: string;
  name: string;
  rules: CloudSmartRules;
  createdAt: number;
  updatedAt: number;
  deletedAt?: number | null;
  syncSeq?: number;
}

export interface CloudSyncLikedEntry {
  videoId: string;
  song: CloudSongRef | null;
  likedAt: number;
  updatedAt: number;
  deletedAt?: number | null;
  syncSeq?: number;
}

export interface CloudSyncHistoryEntry {
  id: string;
  videoId: string;
  playedAt: number;
  listenedMs: number;
  record: CloudPlayRecord | null;
  deletedAt?: number | null;
  syncSeq?: number;
}

export interface CloudSyncSettingsEntry {
  section: string;
  payload: Record<string, unknown>;
  updatedAt: number;
  syncSeq?: number;
}

export interface CloudSyncSnapshot {
  cursor: number;
  liked: CloudSyncLikedEntry[];
  history: CloudSyncHistoryEntry[];
  playlists: Array<{ id: string; name: string; playlist: Record<string, unknown>; updatedAt: number; syncSeq?: number }>;
  smartPlaylists: CloudSmartPlaylist[];
  extras: Array<{ kind: string; itemKey: string; payload: unknown; updatedAt: number; syncSeq?: number }>;
  settings: CloudSyncSettingsEntry[];
}

export interface CloudSyncPullResponse {
  since: number;
  nextCursor: number;
  hasMore: boolean;
  liked: CloudSyncLikedEntry[];
  history: CloudSyncHistoryEntry[];
  playlists: Array<{ id: string; name: string; playlist: Record<string, unknown> | null; updatedAt: number; deletedAt?: number | null; syncSeq?: number }>;
  smartPlaylists: CloudSmartPlaylist[];
  extras: Array<{ kind: string; itemKey: string; payload: unknown; updatedAt: number; deletedAt?: number | null; syncSeq?: number }>;
  settings: CloudSyncSettingsEntry[];
}

export interface CloudConnectTrack {
  id: string;
  title: string;
  artist?: string;
  thumb?: string;
  length?: number;
  album?: string;
}

export interface CloudPlaybackState {
  track?: CloudConnectTrack | null;
  private?: boolean;
  playing?: boolean;
  wants?: boolean;
  pos?: number;
  queue?: CloudConnectTrack[];
  queueIndex?: number;
  volume?: number;
  muted?: boolean;
  shuffle?: boolean;
  repeat?: 'off' | 'all' | 'one';
  since?: number;
  quality?: string;
  serverTime?: number;
}

export interface CloudConnectDevice {
  deviceId: string;
  deviceName: string;
  platform: 'android' | 'android-tv' | 'ios' | 'web' | 'desktop' | 'unknown';
  capabilities: string[];
  active: boolean;
  online: boolean;
  connectedAt?: number;
  state?: CloudPlaybackState | null;
  wakeable?: boolean;
  lanIp?: string;
  pairedForWake?: boolean;
  serverCanWake?: boolean;
}

export interface CloudRegisteredTv {
  deviceId: string;
  deviceName: string;
  lanIp: string;
  appLink: string;
  pairedForWake: boolean;
  serverCanWake: boolean;
  lastProbedAt: number;
  updatedAt: number;
}

export interface CloudGuestPinResponse {
  id: string;
  pin: string;
  formattedPin: string;
  hostDeviceId: string;
  hostDeviceName: string;
  qrUrl: string;
  pinExpiresAt: number;
  sessionExpiresAt: number;
}

export interface CloudGuestJoinResponse {
  guestSessionId: string;
  guestToken: string;
  hostDeviceId: string;
  hostDeviceName: string;
  expiresAt: number;
}

export type CloudAddonMode = 'auto_enable' | 'catalog';

export interface CloudServerAddon {
  id: string;
  url: string;
  addonId: string;
  name: string;
  description: string;
  iconUrl: string | null;
  protocolVersion: number;
  capabilities: string[];
  upgradeable: boolean;
  login: boolean;
  loginRequired: boolean;
  manifest: Record<string, unknown>;
  mode: CloudAddonMode;
  enabled: boolean;
  sortOrder: number;
  createdAt: number;
  updatedAt: number;
}

export interface CloudUserServerAddon extends CloudServerAddon {
  userEnabled: boolean;
  hasUserPreference: boolean;
}

