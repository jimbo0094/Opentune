import { and, desc, eq } from 'drizzle-orm';
import type { AppDatabase } from '../../db/client.js';
import { registeredTvs } from '../../db/schema.js';
import { badRequest, notFound } from '../../lib/errors.js';
import {
  ANDROID_TV_REMOTE_PORT,
  AndroidTvPairingSession,
  probeAndroidTvPort,
  wakeAndLaunchAndroidTv,
} from './androidTvRemote.js';

export interface RegisteredTvRecord {
  deviceId: string;
  deviceName: string;
  lanIp: string;
  appLink: string;
  pairedForWake: boolean;
  serverCanWake: boolean;
  lastProbedAt: number;
  updatedAt: number;
}

export interface TvWakeConfigRecord extends RegisteredTvRecord {
  certPem: string | null;
  keyPem: string | null;
}

export interface TvStoreOptions {
  probeFn?: (ip: string, port?: number, timeoutMs?: number) => Promise<boolean>;
  wakeFn?: (opts: {
    ip: string;
    certPem: string;
    keyPem: string;
    appLink?: string;
  }) => Promise<{ wokeFromStandby: boolean }>;
  onPresenceChanged?: (userId: string) => void;
}

const PROBE_TTL_MS = 60_000;

export class RegisteredTvStore {
  private readonly pairingSessions = new Map<string, AndroidTvPairingSession>();
  private readonly probeInFlight = new Set<string>();
  private readonly wakeInFlight = new Map<
    string,
    Promise<{ ok: true; wokeFromStandby: boolean; deviceId: string }>
  >();
  private readonly probeFn: (ip: string, port?: number, timeoutMs?: number) => Promise<boolean>;
  private readonly wakeFn: (opts: {
    ip: string;
    certPem: string;
    keyPem: string;
    appLink?: string;
  }) => Promise<{ wokeFromStandby: boolean }>;
  private onPresenceChanged?: (userId: string) => void;
  private closed = false;

  constructor(private readonly db: AppDatabase, opts: TvStoreOptions = {}) {
    this.probeFn = opts.probeFn ?? probeAndroidTvPort;
    this.wakeFn = opts.wakeFn ?? wakeAndLaunchAndroidTv;
    this.onPresenceChanged = opts.onPresenceChanged;
  }

  setPresenceChangedHandler(handler: (userId: string) => void): void {
    this.onPresenceChanged = handler;
  }

  close(): void {
    this.closed = true;
    for (const session of this.pairingSessions.values()) {
      session.close();
    }
    this.pairingSessions.clear();
  }

  private toPublic(row: typeof registeredTvs.$inferSelect): RegisteredTvRecord {
    return {
      deviceId: row.deviceId,
      deviceName: row.deviceName,
      lanIp: row.lanIp,
      appLink: row.appLink,
      pairedForWake: Boolean(row.certPem && row.keyPem),
      serverCanWake: Boolean(row.serverReachable),
      lastProbedAt: row.lastProbedAt,
      updatedAt: row.updatedAt,
    };
  }

  private sessionKey(userId: string, deviceId: string): string {
    return `${userId}:${deviceId}`;
  }

  listForUser(userId: string): RegisteredTvRecord[] {
    const rows = this.db
      .select()
      .from(registeredTvs)
      .where(eq(registeredTvs.userId, userId))
      .orderBy(desc(registeredTvs.updatedAt))
      .all();

    const now = Date.now();
    for (const row of rows) {
      if (!this.closed && now - row.lastProbedAt > PROBE_TTL_MS) {
        this.scheduleProbe(userId, row.deviceId, row.lanIp, Boolean(row.serverReachable));
      }
    }
    return rows.map((r) => this.toPublic(r));
  }

  getForUser(userId: string, deviceId: string): RegisteredTvRecord | null {
    const row = this.db
      .select()
      .from(registeredTvs)
      .where(and(eq(registeredTvs.userId, userId), eq(registeredTvs.deviceId, deviceId)))
      .get();
    return row ? this.toPublic(row) : null;
  }

  async registerTv(
    userId: string,
    input: {
      deviceId: string;
      deviceName: string;
      lanIp: string;
      appLink?: string;
    }
  ): Promise<RegisteredTvRecord> {
    const now = Date.now();
    const appLink = input.appLink?.trim() || 'opentune://open';
    const lanIp = input.lanIp.trim();
    const deviceName = input.deviceName.trim();

    const existing = this.db
      .select()
      .from(registeredTvs)
      .where(and(eq(registeredTvs.userId, userId), eq(registeredTvs.deviceId, input.deviceId)))
      .get();

    // Probe immediately so the response already reflects whether the server shares a LAN with the TV
    const reachable = await this.probeFn(lanIp, ANDROID_TV_REMOTE_PORT, 1_200).catch(() => false);

    if (existing) {
      this.db
        .update(registeredTvs)
        .set({
          deviceName,
          lanIp,
          appLink,
          serverReachable: reachable ? 1 : 0,
          lastProbedAt: now,
          updatedAt: now,
        })
        .where(and(eq(registeredTvs.userId, userId), eq(registeredTvs.deviceId, input.deviceId)))
        .run();
    } else {
      this.db
        .insert(registeredTvs)
        .values({
          userId,
          deviceId: input.deviceId,
          deviceName,
          lanIp,
          appLink,
          certPem: null,
          keyPem: null,
          serverReachable: reachable ? 1 : 0,
          lastProbedAt: now,
          updatedAt: now,
        })
        .run();
    }

    const updated = this.getForUser(userId, input.deviceId)!;
    this.onPresenceChanged?.(userId);
    return updated;
  }

  removeTv(userId: string, deviceId: string): void {
    const key = this.sessionKey(userId, deviceId);
    const active = this.pairingSessions.get(key);
    if (active) {
      active.close();
      this.pairingSessions.delete(key);
    }
    this.db
      .delete(registeredTvs)
      .where(and(eq(registeredTvs.userId, userId), eq(registeredTvs.deviceId, deviceId)))
      .run();
    this.onPresenceChanged?.(userId);
  }

  async startPairing(
    userId: string,
    deviceId: string,
    overrideLanIp?: string
  ): Promise<{ deviceId: string; deviceName: string; lanIp: string; expiresAt: number }> {
    const row = this.db
      .select()
      .from(registeredTvs)
      .where(and(eq(registeredTvs.userId, userId), eq(registeredTvs.deviceId, deviceId)))
      .get();
    if (!row) {
      throw notFound('Registered TV not found. Open OpenTune on your TV first so it registers its address.', 'TV_NOT_FOUND');
    }

    const lanIp = overrideLanIp?.trim() || row.lanIp;
    if (lanIp !== row.lanIp) {
      this.db
        .update(registeredTvs)
        .set({ lanIp, updatedAt: Date.now() })
        .where(and(eq(registeredTvs.userId, userId), eq(registeredTvs.deviceId, deviceId)))
        .run();
    }

    const key = this.sessionKey(userId, deviceId);
    const previous = this.pairingSessions.get(key);
    if (previous) {
      previous.close();
      this.pairingSessions.delete(key);
    }

    const session = new AndroidTvPairingSession(lanIp);
    try {
      await session.start();
    } catch (err) {
      session.close();
      throw badRequest(
        err instanceof Error ? err.message : 'Failed to start Android TV pairing',
        'TV_PAIRING_START_FAILED'
      );
    }

    this.pairingSessions.set(key, session);
    return {
      deviceId: row.deviceId,
      deviceName: row.deviceName,
      lanIp,
      expiresAt: session.expiresAt,
    };
  }

  async confirmPairing(
    userId: string,
    deviceId: string,
    code: string
  ): Promise<RegisteredTvRecord> {
    const key = this.sessionKey(userId, deviceId);
    const session = this.pairingSessions.get(key);
    if (!session) {
      throw badRequest(
        'No active TV pairing session found. Tap "Pair wake" again.',
        'TV_PAIRING_SESSION_MISSING'
      );
    }
    if (Date.now() > session.expiresAt) {
      session.close();
      this.pairingSessions.delete(key);
      throw badRequest('Pairing session expired. Please start pairing again.', 'TV_PAIRING_EXPIRED');
    }

    let creds: { certPem: string; keyPem: string };
    try {
      creds = await session.confirm(code);
    } catch (err) {
      throw badRequest(
        err instanceof Error ? err.message : 'Failed to confirm Android TV pairing code',
        'TV_PAIRING_CONFIRM_FAILED'
      );
    } finally {
      this.pairingSessions.delete(key);
    }

    const now = Date.now();
    this.db
      .update(registeredTvs)
      .set({
        certPem: creds.certPem,
        keyPem: creds.keyPem,
        serverReachable: 1,
        lastProbedAt: now,
        updatedAt: now,
      })
      .where(and(eq(registeredTvs.userId, userId), eq(registeredTvs.deviceId, deviceId)))
      .run();

    this.onPresenceChanged?.(userId);
    return this.getForUser(userId, deviceId)!;
  }

  saveCredentials(
    userId: string,
    deviceId: string,
    certPem: string,
    keyPem: string
  ): RegisteredTvRecord {
    const row = this.db
      .select()
      .from(registeredTvs)
      .where(and(eq(registeredTvs.userId, userId), eq(registeredTvs.deviceId, deviceId)))
      .get();
    if (!row) {
      throw notFound('Registered TV not found', 'TV_NOT_FOUND');
    }
    const now = Date.now();
    this.db
      .update(registeredTvs)
      .set({
        certPem,
        keyPem,
        updatedAt: now,
      })
      .where(and(eq(registeredTvs.userId, userId), eq(registeredTvs.deviceId, deviceId)))
      .run();
    this.onPresenceChanged?.(userId);
    return this.getForUser(userId, deviceId)!;
  }

  getWakeConfig(userId: string, deviceId: string): TvWakeConfigRecord {
    const row = this.db
      .select()
      .from(registeredTvs)
      .where(and(eq(registeredTvs.userId, userId), eq(registeredTvs.deviceId, deviceId)))
      .get();
    if (!row) {
      throw notFound('Registered TV not found', 'TV_NOT_FOUND');
    }
    return {
      ...this.toPublic(row),
      certPem: row.certPem ?? null,
      keyPem: row.keyPem ?? null,
    };
  }

  async wakeTv(
    userId: string,
    deviceId: string
  ): Promise<{ ok: true; wokeFromStandby: boolean; deviceId: string }> {
    const key = this.sessionKey(userId, deviceId);
    const existing = this.wakeInFlight.get(key);
    if (existing) return existing;

    const row = this.db
      .select()
      .from(registeredTvs)
      .where(and(eq(registeredTvs.userId, userId), eq(registeredTvs.deviceId, deviceId)))
      .get();
    if (!row) {
      throw notFound('Registered TV not found', 'TV_NOT_FOUND');
    }
    if (!row.certPem || !row.keyPem) {
      throw badRequest(
        'TV is not paired for Wake-to-Play yet. Pair it once in Cloud Settings.',
        'TV_NOT_PAIRED'
      );
    }

    const certPem = row.certPem;
    const keyPem = row.keyPem;

    const task = (async (): Promise<{ ok: true; wokeFromStandby: boolean; deviceId: string }> => {
      try {
        const result = await this.wakeFn({
          ip: row.lanIp,
          certPem,
          keyPem,
          appLink: row.appLink,
        });
        const now = Date.now();
        this.db
          .update(registeredTvs)
          .set({
            serverReachable: 1,
            lastProbedAt: now,
          })
          .where(and(eq(registeredTvs.userId, userId), eq(registeredTvs.deviceId, deviceId)))
          .run();
        return { ok: true, wokeFromStandby: result.wokeFromStandby, deviceId };
      } catch (err) {
        const msg = err instanceof Error ? err.message : 'Could not wake Android TV from server';
        console.warn(`[tv-wake] Failed for ${row.deviceName} (${row.lanIp}): ${msg}`);
        throw badRequest(msg, 'TV_WAKE_FAILED');
      } finally {
        this.wakeInFlight.delete(key);
      }
    })();

    this.wakeInFlight.set(key, task);
    return task;
  }

  /** Re-probes port 6466 in the background without blocking presence responses. */
  scheduleProbe(
    userId: string,
    deviceId: string,
    lanIp: string,
    previousReachable: boolean
  ): void {
    const key = this.sessionKey(userId, deviceId);
    if (this.closed || this.probeInFlight.has(key)) return;
    this.probeInFlight.add(key);

    void this.probeFn(lanIp, ANDROID_TV_REMOTE_PORT, 1_200)
      .catch(() => false)
      .then((reachable) => {
        if (this.closed) return;
        try {
          this.db
            .update(registeredTvs)
            .set({
              serverReachable: reachable ? 1 : 0,
              lastProbedAt: Date.now(),
            })
            .where(and(eq(registeredTvs.userId, userId), eq(registeredTvs.deviceId, deviceId)))
            .run();
          if (reachable !== previousReachable) {
            this.onPresenceChanged?.(userId);
          }
        } catch {
          // Database may have been closed during shutdown/tests
        }
      })
      .finally(() => {
        this.probeInFlight.delete(key);
      });
  }
}
