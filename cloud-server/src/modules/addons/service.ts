import { randomUUID } from 'node:crypto';
import { and, asc, eq } from 'drizzle-orm';
import { fetch as undiciFetch, type Dispatcher } from 'undici';
import type { AppDatabase } from '../../db/client.js';
import { serverAddons, userAddonPrefs } from '../../db/schema.js';
import { badRequest, notFound } from '../../lib/errors.js';
import { assertHostnameResolvesPublic, parseAndValidateProxyUrl, type SsrfOptions } from '../../lib/ssrf.js';

export type AddonMode = 'auto_enable' | 'catalog';

export interface ServerAddonDto {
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
  mode: AddonMode;
  enabled: boolean;
  sortOrder: number;
  createdAt: number;
  updatedAt: number;
}

export interface UserServerAddonDto extends ServerAddonDto {
  /** Effective on/off state for this user (respecting user preference or mode default). */
  userEnabled: boolean;
  /** True when the user has explicitly toggled this add-on on/off. */
  hasUserPreference: boolean;
}

interface ParsedManifest {
  addonId: string;
  name: string;
  description: string;
  iconUrl: string | null;
  protocolVersion: number;
  capabilities: string[];
  upgradeable: boolean;
  login: boolean;
  loginRequired: boolean;
  raw: Record<string, unknown>;
}

export function normalizeAddonBaseUrl(raw: string): string {
  let parsed: URL;
  try {
    parsed = new URL(raw.trim());
  } catch {
    throw badRequest('Invalid add-on URL', 'INVALID_ADDON_URL');
  }
  if (parsed.protocol !== 'https:' && parsed.protocol !== 'http:') {
    throw badRequest('Add-on URL must use HTTPS', 'INVALID_ADDON_URL');
  }
  if (parsed.username || parsed.password) {
    throw badRequest('Add-on URL must not contain credentials', 'INVALID_ADDON_URL');
  }
  parsed.hash = '';
  const cleanPath = parsed.pathname.replace(/\/manifest\.json\/?$/i, '').replace(/\/+$/, '');
  parsed.pathname = `${cleanPath}/`;
  return parsed.href;
}

export function manifestUrlFor(baseUrl: string): string {
  const u = new URL(baseUrl);
  u.pathname = `${u.pathname.replace(/\/+$/, '')}/manifest.json`;
  return u.href;
}

function parseManifest(raw: unknown, baseUrl: string): ParsedManifest {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
    throw badRequest('Add-on did not return a valid JSON manifest', 'INVALID_MANIFEST');
  }
  const obj = raw as Record<string, unknown>;
  const addonId = typeof obj.id === 'string' ? obj.id.trim().slice(0, 120) : '';
  if (!addonId) {
    throw badRequest('Add-on manifest is missing required "id" field', 'INVALID_MANIFEST');
  }
  const name =
    typeof obj.name === 'string' && obj.name.trim()
      ? obj.name.trim().slice(0, 120)
      : addonId;
  const description =
    typeof obj.description === 'string' ? obj.description.trim().slice(0, 500) : '';
  let iconUrl: string | null = null;
  if (typeof obj.iconUrl === 'string' && obj.iconUrl.trim()) {
    try {
      const resolved = new URL(obj.iconUrl.trim(), baseUrl);
      if (resolved.protocol === 'https:' || resolved.protocol === 'http:') {
        iconUrl = resolved.href.slice(0, 1024);
      }
    } catch {
      /* ignore malformed iconUrl */
    }
  }
  const protocolVersion =
    typeof obj.protocolVersion === 'number' && Number.isInteger(obj.protocolVersion)
      ? Math.min(Math.max(obj.protocolVersion, 1), 10)
      : 1;
  const capabilities = Array.isArray(obj.capabilities)
    ? obj.capabilities
        .filter((c): c is string => typeof c === 'string' && c.trim().length > 0)
        .map((c) => c.trim().toLowerCase())
        .slice(0, 32)
    : ['audio_source'];
  const upgradeable = Boolean(obj.upgradeable);
  const login = Boolean(obj.login);
  const loginRequired = Boolean(obj.loginRequired);

  return {
    addonId,
    name,
    description,
    iconUrl,
    protocolVersion,
    capabilities: capabilities.length > 0 ? capabilities : ['audio_source'],
    upgradeable,
    login,
    loginRequired,
    raw: obj,
  };
}

function rowToDto(row: typeof serverAddons.$inferSelect): ServerAddonDto {
  let capabilities: string[] = ['audio_source'];
  try {
    const parsed = JSON.parse(row.capabilitiesJson);
    if (Array.isArray(parsed)) capabilities = parsed;
  } catch {
    /* keep default */
  }
  let manifest: Record<string, unknown> = { id: row.addonId, name: row.name };
  try {
    const parsed = JSON.parse(row.manifestJson);
    if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
      manifest = parsed as Record<string, unknown>;
    }
  } catch {
    /* keep fallback */
  }
  return {
    id: row.id,
    url: row.url,
    addonId: row.addonId,
    name: row.name,
    description: row.description,
    iconUrl: row.iconUrl ?? null,
    protocolVersion: row.protocolVersion,
    capabilities,
    upgradeable: Boolean(row.upgradeable),
    login: Boolean(row.login),
    loginRequired: Boolean(row.loginRequired),
    manifest,
    mode: row.mode,
    enabled: Boolean(row.enabled),
    sortOrder: row.sortOrder,
    createdAt: row.createdAt,
    updatedAt: row.updatedAt,
  };
}

export class AddonsService {
  constructor(
    private readonly db: AppDatabase,
    private readonly dispatcher: Dispatcher,
    private readonly ssrfOptions: SsrfOptions
  ) {}

  private async fetchManifest(baseUrl: string): Promise<ParsedManifest> {
    const url = manifestUrlFor(baseUrl);
    const parsedUrl = parseAndValidateProxyUrl(url, this.ssrfOptions);
    await assertHostnameResolvesPublic(parsedUrl.hostname, this.ssrfOptions);

    let res;
    try {
      res = await undiciFetch(url, {
        method: 'GET',
        headers: {
          Accept: 'application/json',
          'User-Agent': 'OpenTune-CloudServer/1.0',
        },
        dispatcher: this.dispatcher,
        signal: AbortSignal.timeout(10_000),
      });
    } catch (err) {
      throw badRequest(
        `Could not reach add-on manifest at ${url}: ${err instanceof Error ? err.message : String(err)}`,
        'ADDON_UNREACHABLE'
      );
    }

    if (!res.ok) {
      throw badRequest(
        `Add-on manifest returned HTTP ${res.status}`,
        'ADDON_MANIFEST_HTTP_ERROR'
      );
    }

    const text = await res.text();
    if (text.length > 262_144) {
      throw badRequest('Add-on manifest is too large', 'INVALID_MANIFEST');
    }

    let json: unknown;
    try {
      json = JSON.parse(text);
    } catch {
      throw badRequest('Add-on manifest is not valid JSON', 'INVALID_MANIFEST');
    }

    return parseManifest(json, baseUrl);
  }

  /** Admin: list all registered server add-ons (including disabled ones). */
  listAdmin(): ServerAddonDto[] {
    const rows = this.db
      .select()
      .from(serverAddons)
      .orderBy(asc(serverAddons.sortOrder), asc(serverAddons.createdAt))
      .all();
    return rows.map(rowToDto);
  }

  /** Authenticated user: list all admin-enabled server add-ons with user's effective preference. */
  listForUser(userId: string): UserServerAddonDto[] {
    const rows = this.db
      .select()
      .from(serverAddons)
      .where(eq(serverAddons.enabled, 1))
      .orderBy(asc(serverAddons.sortOrder), asc(serverAddons.createdAt))
      .all();

    const prefs = this.db
      .select()
      .from(userAddonPrefs)
      .where(eq(userAddonPrefs.userId, userId))
      .all();

    const prefMap = new Map(prefs.map((p) => [p.serverAddonId, Boolean(p.enabled)]));

    return rows.map((row) => {
      const dto = rowToDto(row);
      const hasPref = prefMap.has(row.id);
      const userEnabled = hasPref ? prefMap.get(row.id)! : row.mode === 'auto_enable';
      return {
        ...dto,
        userEnabled,
        hasUserPreference: hasPref,
      };
    });
  }

  /** Admin: register (or update) a server add-on by URL after validating its manifest. */
  async addServerAddon(
    adminUserId: string,
    input: { url: string; mode: AddonMode; enabled: boolean; name?: string }
  ): Promise<ServerAddonDto> {
    const baseUrl = normalizeAddonBaseUrl(input.url);
    const parsed = await this.fetchManifest(baseUrl);
    const now = Date.now();
    const displayName = input.name?.trim() || parsed.name;

    const existing = this.db
      .select()
      .from(serverAddons)
      .where(eq(serverAddons.url, baseUrl))
      .get();

    if (existing) {
      this.db
        .update(serverAddons)
        .set({
          addonId: parsed.addonId,
          name: displayName,
          description: parsed.description,
          iconUrl: parsed.iconUrl,
          protocolVersion: parsed.protocolVersion,
          capabilitiesJson: JSON.stringify(parsed.capabilities),
          upgradeable: parsed.upgradeable ? 1 : 0,
          login: parsed.login ? 1 : 0,
          loginRequired: parsed.loginRequired ? 1 : 0,
          manifestJson: JSON.stringify(parsed.raw),
          mode: input.mode,
          enabled: input.enabled ? 1 : 0,
          updatedAt: now,
        })
        .where(eq(serverAddons.id, existing.id))
        .run();

      const updated = this.db
        .select()
        .from(serverAddons)
        .where(eq(serverAddons.id, existing.id))
        .get()!;
      return rowToDto(updated);
    }

    const currentCount = this.db.select().from(serverAddons).all().length;
    if (currentCount >= 50) {
      throw badRequest('Maximum of 50 server add-ons reached', 'ADDON_LIMIT_REACHED');
    }

    const id = randomUUID();
    this.db
      .insert(serverAddons)
      .values({
        id,
        url: baseUrl,
        addonId: parsed.addonId,
        name: displayName,
        description: parsed.description,
        iconUrl: parsed.iconUrl,
        protocolVersion: parsed.protocolVersion,
        capabilitiesJson: JSON.stringify(parsed.capabilities),
        upgradeable: parsed.upgradeable ? 1 : 0,
        login: parsed.login ? 1 : 0,
        loginRequired: parsed.loginRequired ? 1 : 0,
        manifestJson: JSON.stringify(parsed.raw),
        mode: input.mode,
        enabled: input.enabled ? 1 : 0,
        sortOrder: currentCount,
        createdBy: adminUserId,
        createdAt: now,
        updatedAt: now,
      })
      .run();

    const created = this.db
      .select()
      .from(serverAddons)
      .where(eq(serverAddons.id, id))
      .get()!;
    return rowToDto(created);
  }

  /** Admin: update mode, enabled state, display name, or sort order. */
  updateServerAddon(
    id: string,
    patch: { mode?: AddonMode; enabled?: boolean; name?: string; sortOrder?: number }
  ): ServerAddonDto {
    const existing = this.db
      .select()
      .from(serverAddons)
      .where(eq(serverAddons.id, id))
      .get();
    if (!existing) throw notFound('Server add-on not found', 'ADDON_NOT_FOUND');

    this.db
      .update(serverAddons)
      .set({
        ...(patch.mode !== undefined ? { mode: patch.mode } : {}),
        ...(patch.enabled !== undefined ? { enabled: patch.enabled ? 1 : 0 } : {}),
        ...(patch.name !== undefined ? { name: patch.name.trim() } : {}),
        ...(patch.sortOrder !== undefined ? { sortOrder: patch.sortOrder } : {}),
        updatedAt: Date.now(),
      })
      .where(eq(serverAddons.id, id))
      .run();

    const updated = this.db
      .select()
      .from(serverAddons)
      .where(eq(serverAddons.id, id))
      .get()!;
    return rowToDto(updated);
  }

  /** Admin: re-fetch manifest.json from the add-on host. */
  async refreshServerAddon(id: string): Promise<ServerAddonDto> {
    const existing = this.db
      .select()
      .from(serverAddons)
      .where(eq(serverAddons.id, id))
      .get();
    if (!existing) throw notFound('Server add-on not found', 'ADDON_NOT_FOUND');

    const parsed = await this.fetchManifest(existing.url);
    this.db
      .update(serverAddons)
      .set({
        addonId: parsed.addonId,
        name: parsed.name,
        description: parsed.description,
        iconUrl: parsed.iconUrl,
        protocolVersion: parsed.protocolVersion,
        capabilitiesJson: JSON.stringify(parsed.capabilities),
        upgradeable: parsed.upgradeable ? 1 : 0,
        login: parsed.login ? 1 : 0,
        loginRequired: parsed.loginRequired ? 1 : 0,
        manifestJson: JSON.stringify(parsed.raw),
        updatedAt: Date.now(),
      })
      .where(eq(serverAddons.id, id))
      .run();

    const updated = this.db
      .select()
      .from(serverAddons)
      .where(eq(serverAddons.id, id))
      .get()!;
    return rowToDto(updated);
  }

  /** Admin: remove a server add-on. */
  deleteServerAddon(id: string): void {
    const existing = this.db
      .select()
      .from(serverAddons)
      .where(eq(serverAddons.id, id))
      .get();
    if (!existing) throw notFound('Server add-on not found', 'ADDON_NOT_FOUND');

    this.db.delete(serverAddons).where(eq(serverAddons.id, id)).run();
  }

  /** User: set per-user on/off preference for a server add-on. */
  setUserPreference(userId: string, serverAddonId: string, enabled: boolean): UserServerAddonDto {
    const addon = this.db
      .select()
      .from(serverAddons)
      .where(and(eq(serverAddons.id, serverAddonId), eq(serverAddons.enabled, 1)))
      .get();
    if (!addon) throw notFound('Server add-on not found', 'ADDON_NOT_FOUND');

    const now = Date.now();
    this.db
      .insert(userAddonPrefs)
      .values({
        userId,
        serverAddonId,
        enabled: enabled ? 1 : 0,
        updatedAt: now,
      })
      .onConflictDoUpdate({
        target: [userAddonPrefs.userId, userAddonPrefs.serverAddonId],
        set: { enabled: enabled ? 1 : 0, updatedAt: now },
      })
      .run();

    return {
      ...rowToDto(addon),
      userEnabled: enabled,
      hasUserPreference: true,
    };
  }
}
