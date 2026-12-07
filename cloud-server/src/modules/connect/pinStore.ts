import crypto from 'node:crypto';
import type Database from 'better-sqlite3';
import { and, desc, eq, isNull } from 'drizzle-orm';
import type { AppConfig } from '../../config/env.js';
import type { AppDatabase } from '../../db/client.js';
import { guestPins, guestSessions } from '../../db/schema.js';
import {
  formatPin,
  generateNumericPin,
  signGuestToken,
} from '../../lib/crypto.js';
import { badRequest, notFound, unauthorized } from '../../lib/errors.js';
import type { RealtimeNotifier } from '../../lib/realtime.js';

export class GuestPinStore {
  constructor(
    private readonly db: AppDatabase,
    private readonly sqlite: Database.Database,
    private readonly config: AppConfig,
    private readonly notifier: RealtimeNotifier
  ) {}

  private purgeExpired(): void {
    const now = Date.now();
    this.sqlite
      .prepare(
        'DELETE FROM guest_pins WHERE (pin_expires_at < ? AND session_expires_at < ?) OR (revoked_at IS NOT NULL AND revoked_at < ?)'
      )
      .run(now, now, now - 3600_000);
  }

  createPin(
    hostUserId: string,
    hostDeviceId: string,
    hostDeviceName: string,
    opts?: { pinTtlSeconds?: number; sessionTtlSeconds?: number }
  ) {
    this.purgeExpired();
    const now = Date.now();
    const pinTtl = Math.min(opts?.pinTtlSeconds ?? this.config.guestPinTtlSeconds, 3600);
    const sessionTtl = Math.min(
      opts?.sessionTtlSeconds ?? this.config.guestSessionTtlSeconds,
      86400
    );

    let pin = '';
    for (let attempt = 0; attempt < 15; attempt += 1) {
      const candidate = generateNumericPin(6);
      const exists = this.db
        .select({ id: guestPins.id })
        .from(guestPins)
        .where(eq(guestPins.pin, candidate))
        .get();
      if (!exists) {
        pin = candidate;
        break;
      }
    }
    if (!pin) {
      throw badRequest('Could not allocate guest PIN; please retry', 'PIN_ALLOCATION_FAILED');
    }

    const id = crypto.randomUUID();
    const pinExpiresAt = now + pinTtl * 1000;
    const sessionExpiresAt = now + sessionTtl * 1000;

    this.db
      .insert(guestPins)
      .values({
        id,
        pin,
        hostUserId,
        hostDeviceId,
        hostDeviceName,
        pinExpiresAt,
        sessionExpiresAt,
        revokedAt: null,
        createdAt: now,
      })
      .run();

    return {
      id,
      pin,
      formattedPin: formatPin(pin),
      hostDeviceId,
      hostDeviceName,
      qrUrl: `${this.config.webAppUrl}/remote?pin=${pin}`,
      pinExpiresAt,
      sessionExpiresAt,
    };
  }

  async joinWithPin(pin: string, guestName: string) {
    const now = Date.now();
    const pinRow = this.db
      .select()
      .from(guestPins)
      .where(and(eq(guestPins.pin, pin), isNull(guestPins.revokedAt)))
      .get();

    if (!pinRow || pinRow.pinExpiresAt < now) {
      throw unauthorized('Invalid or expired TV guest PIN', 'INVALID_GUEST_PIN');
    }

    const sessionId = crypto.randomUUID();
    const expiresAt = Math.max(now + 60_000, pinRow.sessionExpiresAt);
    const ttlSeconds = Math.max(60, Math.floor((expiresAt - now) / 1000));

    this.db
      .insert(guestSessions)
      .values({
        id: sessionId,
        pinId: pinRow.id,
        hostUserId: pinRow.hostUserId,
        hostDeviceId: pinRow.hostDeviceId,
        guestName,
        expiresAt,
        revokedAt: null,
        createdAt: now,
      })
      .run();

    const guestToken = await signGuestToken(
      {
        typ: 'guest',
        gsid: sessionId,
        hostUid: pinRow.hostUserId,
        hostDid: pinRow.hostDeviceId,
        gname: guestName,
      },
      this.config.jwtSecretKey,
      ttlSeconds
    );

    this.notifier.notifyGuestJoined(pinRow.hostUserId, pinRow.hostDeviceId, {
      id: sessionId,
      guestName,
      expiresAt,
    });

    return {
      guestSessionId: sessionId,
      guestToken,
      hostDeviceId: pinRow.hostDeviceId,
      hostDeviceName: pinRow.hostDeviceName,
      expiresAt,
    };
  }

  isGuestSessionActive(guestSessionId: string): boolean {
    const now = Date.now();
    const row = this.db
      .select()
      .from(guestSessions)
      .where(eq(guestSessions.id, guestSessionId))
      .get();
    if (!row || row.revokedAt !== null || row.expiresAt < now) {
      return false;
    }
    const pinRow = this.db
      .select()
      .from(guestPins)
      .where(eq(guestPins.id, row.pinId))
      .get();
    if (!pinRow || pinRow.revokedAt !== null) {
      return false;
    }
    return true;
  }

  listForUser(userId: string) {
    const now = Date.now();
    const pins = this.db
      .select()
      .from(guestPins)
      .where(and(eq(guestPins.hostUserId, userId), isNull(guestPins.revokedAt)))
      .orderBy(desc(guestPins.createdAt))
      .all()
      .filter((p) => p.sessionExpiresAt > now)
      .map((p) => ({
        id: p.id,
        pin: p.pinExpiresAt > now ? p.pin : null,
        formattedPin: p.pinExpiresAt > now ? formatPin(p.pin) : null,
        hostDeviceId: p.hostDeviceId,
        hostDeviceName: p.hostDeviceName,
        pinExpiresAt: p.pinExpiresAt,
        sessionExpiresAt: p.sessionExpiresAt,
        createdAt: p.createdAt,
      }));

    const guests = this.db
      .select()
      .from(guestSessions)
      .where(and(eq(guestSessions.hostUserId, userId), isNull(guestSessions.revokedAt)))
      .orderBy(desc(guestSessions.createdAt))
      .all()
      .filter((g) => g.expiresAt > now)
      .map((g) => ({
        id: g.id,
        pinId: g.pinId,
        hostDeviceId: g.hostDeviceId,
        guestName: g.guestName,
        expiresAt: g.expiresAt,
        createdAt: g.createdAt,
      }));

    return { pins, guests };
  }

  revoke(userId: string, id: string): void {
    const now = Date.now();

    const pinRow = this.db
      .select()
      .from(guestPins)
      .where(and(eq(guestPins.id, id), eq(guestPins.hostUserId, userId)))
      .get();

    if (pinRow) {
      this.db
        .update(guestPins)
        .set({ revokedAt: now })
        .where(eq(guestPins.id, pinRow.id))
        .run();
      this.db
        .update(guestSessions)
        .set({ revokedAt: now })
        .where(eq(guestSessions.pinId, pinRow.id))
        .run();
      this.notifier.disconnectGuestPin(pinRow.id, 'Host revoked guest PIN');
      return;
    }

    const sessionRow = this.db
      .select()
      .from(guestSessions)
      .where(and(eq(guestSessions.id, id), eq(guestSessions.hostUserId, userId)))
      .get();

    if (sessionRow) {
      this.db
        .update(guestSessions)
        .set({ revokedAt: now })
        .where(eq(guestSessions.id, sessionRow.id))
        .run();
      this.notifier.disconnectGuestSession(sessionRow.id, 'Host disconnected guest');
      return;
    }

    throw notFound('Guest PIN or session not found', 'GUEST_NOT_FOUND');
  }
}
