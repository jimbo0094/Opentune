/** OpenTune's implementation of the BitChord HTTP audio add-on contract. */
export function publicHttps(raw: string): URL {
  const u = new URL(raw);
  const host = u.hostname.toLowerCase();
  if (u.protocol !== 'https:' || u.username || u.password || !host.includes('.') || /(?:^|\.)(localhost|local|internal|test|invalid)$/.test(host) || host.includes(':')) throw new Error('Use a public HTTPS URL');
  if (/^\d+\.\d+\.\d+\.\d+$/.test(host)) {
    const [a, b] = host.split('.').map(Number);
    if (a === 0 || a === 10 || a === 127 || a! >= 224 || (a === 169 && b === 254) || (a === 172 && b! >= 16 && b! <= 31) || (a === 192 && b === 168) || (a === 100 && b! >= 64 && b! <= 127)) throw new Error('Private network addresses are unsupported');
  }
  u.hash = '';
  return u;
}
export function endpoint(raw: string, path: string, params: Record<string, string> = {}): string {
  const u = publicHttps(raw.trim());
  u.pathname = u.pathname.replace(/\/manifest\.json\/?$/, '').replace(/\/+$/, '') + '/' + path;
  Object.entries(params).forEach(([k, v]) => u.searchParams.set(k, v));
  return u.href;
}
export type AddonCapability =
  | 'audio_source'
  | 'metadata'
  | 'related'
  | 'video'
  | 'home'
  | 'playlists'
  | 'playlist_read'
  | 'playlist_add'
  | 'playlist_write'
  | 'lyrics'
  | 'search_suggestions'
  | 'library'
  | 'likes'
  | 'history';

export function canReadAddonPlaylists(capabilities?: readonly string[] | null): boolean {
  if (!capabilities || capabilities.length === 0) return false;
  return (
    capabilities.includes('playlist_read') ||
    capabilities.includes('playlist_add') ||
    capabilities.includes('playlist_write') ||
    capabilities.includes('playlists')
  );
}

export function canAddAddonPlaylists(capabilities?: readonly string[] | null): boolean {
  if (!capabilities || capabilities.length === 0) return false;
  return capabilities.includes('playlist_add') || capabilities.includes('playlist_write');
}

export function canWriteAddonPlaylists(capabilities?: readonly string[] | null): boolean {
  if (!capabilities || capabilities.length === 0) return false;
  return capabilities.includes('playlist_write');
}

export const ADDON_ITEM_PREFIX = 'addon:';

export function encodeAddonItemId(addonId: string, nativeId: string): string {
  return `${ADDON_ITEM_PREFIX}${addonId.trim()}:${nativeId.trim()}`;
}

export function parseAddonItemId(id: string): { addonId: string; nativeId: string } | null {
  if (!id || !id.startsWith(ADDON_ITEM_PREFIX)) return null;
  const rest = id.slice(ADDON_ITEM_PREFIX.length);
  const sep = rest.indexOf(':');
  if (sep <= 0 || sep >= rest.length - 1) return null;
  const addonId = rest.slice(0, sep);
  const nativeId = rest.slice(sep + 1);
  if (!addonId.trim() || !nativeId.trim()) return null;
  return { addonId, nativeId };
}

export function isAddonItemId(id: string): boolean {
  return parseAddonItemId(id) !== null;
}

export type AddonAuthDescriptor = {
  type?: 'browser' | 'oauth' | 'token';
  loginUrl?: string;
  oauthStartUrl?: string;
  cookieDomains?: string[];
  cookieName?: string;
  refreshCookieName?: string;
  refreshable?: boolean;
  label?: string;
  instructions?: string;
};

/** [admin]: published by OpenTune's owner (the community catalog); its URL stays out of sight and it can't be removed, only turned off. */
export type Addon = {
  id: string;
  name: string;
  url: string;
  enabled: boolean;
  admin?: boolean;
  ownerOff?: boolean;
  /** Protocol v2 manifest id (e.g. "soundcloud") cached when the source was added/refreshed. */
  addonId?: string;
  iconUrl?: string | null;
  protocolVersion?: number;
  capabilities?: string[];
  upgradeable?: boolean;
  login?: boolean;
  loginRequired?: boolean;
  auth?: AddonAuthDescriptor | null;
};

export function resolveAddonIconUrl(addonUrl: string, rawIconUrl?: string | null): string | null {
  if (!rawIconUrl || typeof rawIconUrl !== 'string' || !rawIconUrl.trim()) return null;
  try {
    const base = addonUrl.replace(/\/manifest\.json\/?$/i, '').replace(/\/+$/, '') + '/';
    const resolved = new URL(rawIconUrl.trim(), base);
    if (resolved.protocol !== 'https:' && resolved.protocol !== 'http:') return null;
    return resolved.href;
  } catch {
    return null;
  }
}
export type Recording = { title: string; artist: string; duration: number };
export type CatalogTrack = Recording & {
  id: string;
  album?: string;
  artistId?: string | null;
  albumId?: string | null;
  artworkURL?: string | null;
  permalinkUrl?: string | null;
  isrc?: string | null;
  explicit?: boolean;
  playable?: boolean;
  format?: string;
};
export type AddonPlaylist = {
  id: string;
  title: string;
  author?: string | null;
  authorId?: string | null;
  description?: string | null;
  artworkURL?: string | null;
  trackCount?: number | null;
  permalinkUrl?: string | null;
  isSystem?: boolean;
};
export type AddonArtist = {
  id: string;
  name: string;
  description?: string | null;
  artworkURL?: string | null;
  followers?: number | null;
  trackCount?: number | null;
};
export type AddonAlbum = {
  id: string;
  title: string;
  artist?: string | null;
  artistId?: string | null;
  artworkURL?: string | null;
  trackCount?: number | null;
  year?: number | null;
};
export type AddonAuthMe = {
  authenticated: boolean;
  userId?: string | null;
  accountName?: string | null;
  avatarUrl?: string | null;
  upgradeable?: boolean;
  hasGoPlus?: boolean;
  expiresAt?: number | null;
};
export type Manifest = {
  id: string;
  name: string;
  version?: string;
  description?: string;
  iconUrl?: string;
  protocolVersion?: number;
  capabilities?: string[];
  upgradeable?: boolean;
  login?: boolean;
  loginRequired?: boolean;
  auth?: AddonAuthDescriptor | null;
  allowDownloads?: boolean;
  checkValidLossless?: boolean;
  settings?: { key: string; default?: string; options?: { value: string; label?: string }[] }[];
};

export function isLosslessUpgradeManifest(manifest: Pick<Manifest, 'protocolVersion' | 'capabilities' | 'upgradeable'>): boolean {
  const version = manifest.protocolVersion ?? 1;
  if (version < 2) return true;
  const caps = manifest.capabilities ?? ['audio_source'];
  return Boolean(manifest.upgradeable) && caps.includes('audio_source') && !caps.includes('metadata');
}

export function manifestOf(value: unknown): Manifest {
  const v = value as Manifest;
  if (!v || typeof v.id !== 'string' || !v.id || typeof v.name !== 'string' || !v.name) throw new Error('Invalid addon manifest');
  if (v.settings && !Array.isArray(v.settings)) throw new Error('Invalid addon settings');
  if (v.capabilities && !Array.isArray(v.capabilities)) throw new Error('Invalid addon capabilities');
  return v;
}
const normal = (s: string) => s.normalize('NFKD').replace(/\p{M}/gu, '').toLowerCase().replace(/\b(official|audio|video|lyrics)\b/g, '').replace(/[^\p{L}\p{N}]+/gu, ' ').trim();
const key = (s: string) => s.normalize('NFKC').toLowerCase().replace(/[^\p{L}\p{M}\p{N}]+/gu, ' ').trim();
const VERSION_RE = /\b(instrumentals?|karaoke|backing track|minus one|without vocals|no vocals|music only|acapella|a cappella|lofi|lo fi|slowed|reverb|sped up|8d|nightcore|remix|unplugged)\b|伴奏/gu;
const ARTIST_SEPARATORS = /\s*(?:,|&|;|\u2022)\s*|\s+(?:feat\.?|ft\.?|featuring)\s+/i;

const NOISE_RE = /\s*[(\[](?:[^)\]]*\b(?:official|lyrics?|lyric video|audio|video|visuali[sz]er|mv|m\/v|hd|hq|4k|remaster(?:ed)?|explicit|clean|color coded|deluxe|bonus|mono|stereo|radio edit|(?:single|album) version)\b[^)\]]*)[)\]]/gi;
const FEAT_RE = /\s*[(\[]?\s*\b(?:feat\.?|ft\.?|featuring)\s.*$/i;
const RELEASE_SUFFIX_RE = /\s+[-–—]\s+(?:(?:\d{4}\s+)?remaster(?:ed)?(?:\s+(?:version|\d{4}))?|radio edit|(?:single|album|mono|stereo) version|mono|stereo|bonus track|deluxe(?:\s+edition)?)\s*$/i;
const CHANNEL_SUFFIX_RE = /\s*(?:VEVO|- Topic|Official|Music)$/i;
const BRACKETS_RE = /\s*(?:\([^()]*\)|\[[^[\]]*\]|【[^【】]*】)/g;
const DASH_GUEST_RE = /\s+[-–—]\s+(?:(?:med|with|featuring)\s+|(?:feat|ft)(?:\.\s*|\s+)).*$/i;
const TRAILING_FEAT_RE = /\s+(?:featuring\s+|(?:feat|ft)(?:\.\s*|\s+)).*$/i;
const ARTIST_EXTRA_RE = /(?:\s*[,;•]|\s+(?:&|featuring|x)\s+|\s+(?:feat|ft)(?:\.\s*|\s+)).*$/i;

function versionsIn(text: string): Set<string> {
  const out = new Set<string>();
  const k = key(text);
  for (const m of k.matchAll(VERSION_RE)) {
    out.add(m[0].replace(/ /g, '').replace(/s$/, ''));
  }
  return out;
}

/** True when [candidate] is an instrumental/remix/karaoke/etc. version that [wanted] did not ask for. */
export function otherVersion(wanted: Pick<Recording, 'title'> & { album?: string }, candidate: Pick<CatalogTrack, 'title' | 'album'>): boolean {
  const own = versionsIn(`${wanted.title} ${wanted.album ?? ''}`);
  for (const v of versionsIn(`${candidate.title} ${candidate.album ?? ''}`)) {
    if (!own.has(v)) return true;
  }
  return false;
}

function artistsMatch(wantedArtist: string, candidateArtist: string): boolean {
  const wantedNorm = normal(wantedArtist);
  const candNorm = normal(candidateArtist);
  if (!wantedNorm || !candNorm) return false;
  if (wantedNorm === candNorm) return true;
  const requested = wantedArtist.split(ARTIST_SEPARATORS).map(normal).filter(Boolean);
  const credit = new Set([candNorm, ...candidateArtist.split(ARTIST_SEPARATORS).map(normal).filter(Boolean)]);
  return requested.length > 0 && requested.every(a => credit.has(a));
}

export function cleanTrackName(title: string, artist: string): { title: string; artist: string } {
  let t = title.replace(NOISE_RE, '').replace(RELEASE_SUFFIX_RE, '');
  let a = artist.trim().replace(CHANNEL_SUFFIX_RE, '').trim();
  const dash = /\s+[-–—]\s+/.exec(t);
  if (dash) {
    const left = t.slice(0, dash.index).trim();
    const right = t.slice(dash.index + dash[0].length).trim();
    const leftKey = left.toLowerCase().replace(/ /g, '');
    const artistKey = a.toLowerCase().replace(/ /g, '');
    if (!a || leftKey.includes(artistKey) || artistKey.includes(leftKey)) {
      a = left;
      t = right;
    }
  }
  t = t.replace(FEAT_RE, '');
  a = a.replace(FEAT_RE, '').split(',')[0]!.split(' & ')[0]!.trim();
  t = t.replace(/\s*["“”]\s*/g, ' ').replace(/\s+/g, ' ').trim();
  return { title: t || title.trim(), artist: a || artist.trim() };
}

/**
 * Strips parenthetical/bracketed asides (e.g. "(med ...)", "[Official Video]")
 * and trailing guest credits ("- med ...", "feat. ...") for a step-2 fallback lookup
 * when the full title yields no matches.
 */
export function fallbackTitle(title: string): string | null {
  const original = title.trim();
  if (!original) return null;
  let t = original;
  while (true) {
    const next = t.replace(BRACKETS_RE, ' ');
    if (next === t) break;
    t = next;
  }
  t = t.replace(DASH_GUEST_RE, '').replace(TRAILING_FEAT_RE, '').replace(/\s+/g, ' ').trim();
  if (t !== original) {
    t = t.replace(/\s+[-–—]\s*$/, '').trim();
  }
  if (!t || t.toLowerCase() === original.toLowerCase()) return null;
  return t;
}

/** The first credited performer in [artist], stripped of guest/co-artist separators. */
export function mainArtist(artist: string): string {
  const cleaned = artist.trim().replace(CHANNEL_SUFFIX_RE, '').trim();
  return cleaned.replace(ARTIST_EXTRA_RE, '').trim() || cleaned || artist.trim();
}

export function matches(wanted: Recording, candidate: CatalogTrack): boolean {
  if (!candidate || typeof candidate.id !== 'string' || typeof candidate.title !== 'string' || typeof candidate.artist !== 'string' || !Number.isFinite(candidate.duration)) return false;
  if (!wanted.duration || candidate.duration <= 0 || Math.abs(wanted.duration - candidate.duration) > 3) return false;
  const wantedTitle = normal(wanted.title);
  if (!wantedTitle || wantedTitle !== normal(candidate.title)) return false;
  if (!artistsMatch(wanted.artist, candidate.artist)) return false;
  if (otherVersion(wanted, candidate)) return false;
  return true;
}

/** Matches a cleaned fallback identity against a candidate, mirroring Android's AddonResolver.matchesFallback. */
export function matchesFallback(wantedFallback: Recording, candidate: CatalogTrack): boolean {
  if (matches(wantedFallback, candidate)) return true;
  if (!candidate || typeof candidate.title !== 'string' || typeof candidate.artist !== 'string') return false;
  if (otherVersion(wantedFallback, candidate)) return false;
  const cleaned = cleanTrackName(candidate.title, candidate.artist).title;
  return cleaned !== candidate.title && matches(wantedFallback, { ...candidate, title: cleaned });
}

export function qualityParams(manifest: Manifest): Record<string, string> {
  const params: Record<string, string> = {};
  for (const setting of manifest.settings ?? []) {
    if (typeof setting.key !== 'string') continue;
    if (typeof setting.default === 'string') params[setting.key] = setting.default;
    if (setting.key === 'quality') {
      const values = (setting.options ?? []).map(x => x.value).filter(x => typeof x === 'string');
      const selected = ['hi_res_lossless', 'HI_RES_LOSSLESS', 'hires', 'hires_lossless', 'lossless', 'LOSSLESS', 'flac', 'best', 'max'].find(q => values.includes(q));
      if (selected) params.quality = selected;
    }
  }
  return params;
}

/** Plain CD-lossless fallback parameters if hi-res was requested and returned lossy or 404. */
export function plainLosslessParams(manifest: Manifest, current: Record<string, string>): Record<string, string> | null {
  const setting = (manifest.settings ?? []).find(s => s.key === 'quality');
  if (!setting) return null;
  const values = (setting.options ?? []).map(x => x.value).filter(x => typeof x === 'string');
  const plain = ['lossless', 'LOSSLESS', 'flac'].find(q => values.includes(q));
  if (!plain || plain === current.quality) return null;
  return { ...current, quality: plain };
}

export function flacInfo(bytes: Uint8Array): { bits: number; rate: number; duration: number } {
  if (bytes.length < 42 || String.fromCharCode(...bytes.slice(0, 4)) !== 'fLaC' || (bytes[4]! & 127) !== 0) throw new Error('The source did not return a FLAC file');
  const rate = (bytes[18]! << 12) | (bytes[19]! << 4) | (bytes[20]! >> 4);
  const bits = (((bytes[20]! & 1) << 4) | (bytes[21]! >> 4)) + 1;
  const samples = (bytes[21]! & 15) * 2 ** 32 + bytes[22]! * 2 ** 24 + bytes[23]! * 2 ** 16 + bytes[24]! * 256 + bytes[25]!;
  if (!rate || !samples) throw new Error('FLAC header has no duration');
  return { bits, rate, duration: samples / rate };
}
