import crypto from 'node:crypto';
import type Database from 'better-sqlite3';
import { and, desc, eq, isNull, sql } from 'drizzle-orm';
import type { AppConfig } from '../../config/env.js';
import type { AppDatabase } from '../../db/client.js';
import {
  deviceAuthCodes,
  inviteCodes,
  sessions,
  syncCounters,
  users,
} from '../../db/schema.js';
import {
  formatPin,
  generateInviteCode,
  generateNumericPin,
  hashPassword,
  randomToken,
  sha256Hex,
  signAccessToken,
  verifyPassword,
  type PlatformType,
} from '../../lib/crypto.js';
import {
  badRequest,
  conflict,
  forbidden,
  notFound,
  unauthorized,
} from '../../lib/errors.js';

export interface PublicUser {
  id: string;
  username: string;
  displayName: string;
  role: 'admin' | 'user';
  kdf: {
    algorithm: string;
    salt: string;
    params: Record<string, number | string>;
  };
  createdAt: number;
}

export interface AuthTokensResponse {
  accessToken: string;
  refreshToken: string;
  expiresIn: number;
  sessionId: string;
  deviceId: string;
  user: PublicUser;
}

export interface ClientMeta {
  userAgent?: string;
  ipAddress?: string;
}

function toPublicUser(row: typeof users.$inferSelect): PublicUser {
  let params: Record<string, number | string> = { iterations: 600000 };
  try {
    params = JSON.parse(row.kdfParamsJson) as Record<string, number | string>;
  } catch {
    // Fallback to default params
  }
  return {
    id: row.id,
    username: row.username,
    displayName: row.displayName,
    role: row.role,
    kdf: {
      algorithm: row.kdfAlgorithm,
      salt: row.kdfSalt,
      params,
    },
    createdAt: row.createdAt,
  };
}

export class AuthService {
  constructor(
    private readonly db: AppDatabase,
    private readonly sqlite: Database.Database,
    private readonly config: AppConfig
  ) {}

  getRegistrationStatus(): {
    registrationMode: 'invite_only' | 'open' | 'closed';
    hasUsers: boolean;
    requiresInvite: boolean;
  } {
    const countRow = this.db
      .select({ count: sql<number>`count(*)` })
      .from(users)
      .get();
    const hasUsers = (countRow?.count ?? 0) > 0;
    const requiresInvite =
      this.config.registrationMode === 'invite_only' && hasUsers;
    return {
      registrationMode: this.config.registrationMode,
      hasUsers,
      requiresInvite,
    };
  }

  private async issueSessionTokens(
    userRow: typeof users.$inferSelect,
    device: { deviceId: string; deviceName: string; platform: PlatformType },
    meta: ClientMeta,
    existingFamilyId?: string
  ): Promise<AuthTokensResponse> {
    const now = Date.now();
    const sessionId = crypto.randomUUID();
    const familyId = existingFamilyId ?? crypto.randomUUID();
    const refreshToken = randomToken(36);
    const tokenHash = sha256Hex(refreshToken);
    const expiresAt = now + this.config.refreshTokenTtlSeconds * 1000;

    this.db
      .insert(sessions)
      .values({
        id: sessionId,
        userId: userRow.id,
        familyId,
        tokenHash,
        deviceId: device.deviceId,
        deviceName: device.deviceName,
        platform: device.platform,
        userAgent: meta.userAgent ?? null,
        ipAddress: meta.ipAddress ?? null,
        lastUsedAt: now,
        expiresAt,
        revokedAt: null,
        createdAt: now,
      })
      .run();

    const accessToken = await signAccessToken(
      {
        typ: 'access',
        sub: userRow.id,
        sid: sessionId,
        role: userRow.role,
        did: device.deviceId,
        dname: device.deviceName,
        plat: device.platform,
      },
      this.config.jwtSecretKey,
      this.config.accessTokenTtlSeconds
    );

    return {
      accessToken,
      refreshToken,
      expiresIn: this.config.accessTokenTtlSeconds,
      sessionId,
      deviceId: device.deviceId,
      user: toPublicUser(userRow),
    };
  }

  async register(
    input: {
      username: string;
      displayName?: string;
      password: string;
      inviteCode?: string;
      deviceId?: string;
      deviceName: string;
      platform: PlatformType;
      kdf?: {
        algorithm: 'PBKDF2-SHA256' | 'argon2id';
        salt?: string;
        params: Record<string, number | string>;
      };
    },
    meta: ClientMeta
  ): Promise<AuthTokensResponse> {
    if (this.config.registrationMode === 'closed') {
      throw forbidden('Registration is closed on this server', 'REGISTRATION_CLOSED');
    }

    const normalizedUsername = input.username.trim().toLowerCase();
    const passwordHash = await hashPassword(input.password);
    const now = Date.now();
    const userId = crypto.randomUUID();
    const kdfAlgorithm = input.kdf?.algorithm ?? 'PBKDF2-SHA256';
    const kdfSalt = input.kdf?.salt ?? randomToken(24);
    const kdfParamsJson = JSON.stringify(input.kdf?.params ?? { iterations: 600000 });

    const createdUser = this.sqlite.transaction(() => {
      const countRow = this.db
        .select({ count: sql<number>`count(*)` })
        .from(users)
        .get();
      const isFirstUser = (countRow?.count ?? 0) === 0;

      if (!isFirstUser && this.config.registrationMode === 'invite_only') {
        const code = input.inviteCode?.trim().toUpperCase();
        if (!code) {
          throw forbidden('An invite code is required to register', 'INVITE_REQUIRED');
        }
        const invite = this.db
          .select()
          .from(inviteCodes)
          .where(eq(inviteCodes.code, code))
          .get();

        if (!invite || invite.revokedAt !== null) {
          throw forbidden('Invalid or revoked invite code', 'INVALID_INVITE');
        }
        if (invite.expiresAt !== null && invite.expiresAt < now) {
          throw forbidden('Invite code has expired', 'INVITE_EXPIRED');
        }
        if (invite.uses >= invite.maxUses) {
          throw forbidden('Invite code has already been used', 'INVITE_EXHAUSTED');
        }

        this.db
          .update(inviteCodes)
          .set({ uses: invite.uses + 1 })
          .where(eq(inviteCodes.code, code))
          .run();
      }

      const existing = this.db
        .select({ id: users.id })
        .from(users)
        .where(eq(users.username, normalizedUsername))
        .get();
      if (existing) {
        throw conflict('Username is already taken', 'USERNAME_TAKEN');
      }

      const role: 'admin' | 'user' = isFirstUser ? 'admin' : 'user';
      const newUser: typeof users.$inferInsert = {
        id: userId,
        username: normalizedUsername,
        displayName: input.displayName?.trim() || input.username.trim(),
        role,
        passwordHash,
        kdfAlgorithm,
        kdfSalt,
        kdfParamsJson,
        createdAt: now,
        updatedAt: now,
      };

      this.db.insert(users).values(newUser).run();
      this.db.insert(syncCounters).values({ userId, seq: 0 }).run();

      return this.db.select().from(users).where(eq(users.id, userId)).get()!;
    })();

    const deviceId = input.deviceId?.trim() || crypto.randomUUID();
    return this.issueSessionTokens(
      createdUser,
      { deviceId, deviceName: input.deviceName, platform: input.platform },
      meta
    );
  }

  async login(
    input: {
      username: string;
      password: string;
      deviceId?: string;
      deviceName: string;
      platform: PlatformType;
    },
    meta: ClientMeta
  ): Promise<AuthTokensResponse> {
    const normalizedUsername = input.username.trim().toLowerCase();
    const userRow = this.db
      .select()
      .from(users)
      .where(eq(users.username, normalizedUsername))
      .get();

    if (!userRow) {
      // Mitigate timing side-channel
      await verifyPassword(input.password, 'scrypt$16384$8$1$AAAAAAAAAAAAAAAAAAAAAA$AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA');
      throw unauthorized('Invalid username or password', 'INVALID_CREDENTIALS');
    }

    const valid = await verifyPassword(input.password, userRow.passwordHash);
    if (!valid) {
      throw unauthorized('Invalid username or password', 'INVALID_CREDENTIALS');
    }

    const deviceId = input.deviceId?.trim() || crypto.randomUUID();
    return this.issueSessionTokens(
      userRow,
      { deviceId, deviceName: input.deviceName, platform: input.platform },
      meta
    );
  }

  async refresh(refreshToken: string, meta: ClientMeta): Promise<AuthTokensResponse> {
    const tokenHash = sha256Hex(refreshToken);
    const now = Date.now();

    const existing = this.db
      .select()
      .from(sessions)
      .where(eq(sessions.tokenHash, tokenHash))
      .get();

    if (!existing) {
      throw unauthorized('Invalid refresh token', 'INVALID_REFRESH_TOKEN');
    }

    // Reuse detection: a previously rotated/revoked token was presented again.
    if (existing.revokedAt !== null) {
      this.db
        .update(sessions)
        .set({ revokedAt: now })
        .where(and(eq(sessions.familyId, existing.familyId), isNull(sessions.revokedAt)))
        .run();
      throw unauthorized(
        'Refresh token reuse detected; session family revoked',
        'TOKEN_REUSE_DETECTED'
      );
    }

    if (existing.expiresAt < now) {
      this.db
        .update(sessions)
        .set({ revokedAt: now })
        .where(eq(sessions.id, existing.id))
        .run();
      throw unauthorized('Refresh token expired', 'REFRESH_TOKEN_EXPIRED');
    }

    const userRow = this.db
      .select()
      .from(users)
      .where(eq(users.id, existing.userId))
      .get();
    if (!userRow) {
      throw unauthorized('Account no longer exists', 'ACCOUNT_NOT_FOUND');
    }

    // Rotate: revoke old session and issue fresh token in the same family
    this.db
      .update(sessions)
      .set({ revokedAt: now, lastUsedAt: now })
      .where(eq(sessions.id, existing.id))
      .run();

    return this.issueSessionTokens(
      userRow,
      {
        deviceId: existing.deviceId,
        deviceName: existing.deviceName,
        platform: existing.platform as PlatformType,
      },
      meta,
      existing.familyId
    );
  }

  logout(
    userId: string,
    currentSessionId: string,
    opts: { refreshToken?: string; allDevices?: boolean }
  ): void {
    const now = Date.now();
    if (opts.allDevices) {
      this.db
        .update(sessions)
        .set({ revokedAt: now })
        .where(and(eq(sessions.userId, userId), isNull(sessions.revokedAt)))
        .run();
      return;
    }

    if (opts.refreshToken) {
      const tokenHash = sha256Hex(opts.refreshToken);
      this.db
        .update(sessions)
        .set({ revokedAt: now })
        .where(and(eq(sessions.userId, userId), eq(sessions.tokenHash, tokenHash)))
        .run();
    }

    this.db
      .update(sessions)
      .set({ revokedAt: now })
      .where(and(eq(sessions.userId, userId), eq(sessions.id, currentSessionId)))
      .run();
  }

  getUserProfile(userId: string): PublicUser {
    const row = this.db.select().from(users).where(eq(users.id, userId)).get();
    if (!row) throw notFound('User not found', 'USER_NOT_FOUND');
    return toPublicUser(row);
  }

  listSessions(userId: string, currentSessionId: string) {
    const now = Date.now();
    const rows = this.db
      .select()
      .from(sessions)
      .where(and(eq(sessions.userId, userId), isNull(sessions.revokedAt)))
      .orderBy(desc(sessions.lastUsedAt))
      .all();

    return rows
      .filter((s) => s.expiresAt > now)
      .map((s) => ({
        id: s.id,
        deviceId: s.deviceId,
        deviceName: s.deviceName,
        platform: s.platform,
        userAgent: s.userAgent,
        ipAddress: s.ipAddress,
        lastUsedAt: s.lastUsedAt,
        createdAt: s.createdAt,
        expiresAt: s.expiresAt,
        current: s.id === currentSessionId,
      }));
  }

  revokeSession(userId: string, sessionId: string): void {
    const row = this.db
      .select()
      .from(sessions)
      .where(and(eq(sessions.id, sessionId), eq(sessions.userId, userId)))
      .get();
    if (!row) throw notFound('Session not found', 'SESSION_NOT_FOUND');

    this.db
      .update(sessions)
      .set({ revokedAt: Date.now() })
      .where(eq(sessions.id, sessionId))
      .run();
  }

  async changePassword(
    userId: string,
    input: {
      currentPassword: string;
      newPassword: string;
      kdf?: {
        algorithm: 'PBKDF2-SHA256' | 'argon2id';
        salt?: string;
        params: Record<string, number | string>;
      };
    }
  ): Promise<PublicUser> {
    const userRow = this.db.select().from(users).where(eq(users.id, userId)).get();
    if (!userRow) throw notFound('User not found', 'USER_NOT_FOUND');

    const valid = await verifyPassword(input.currentPassword, userRow.passwordHash);
    if (!valid) {
      throw unauthorized('Current password is incorrect', 'INVALID_CREDENTIALS');
    }

    const newHash = await hashPassword(input.newPassword);
    const now = Date.now();

    this.db
      .update(users)
      .set({
        passwordHash: newHash,
        kdfAlgorithm: input.kdf?.algorithm ?? userRow.kdfAlgorithm,
        kdfSalt: input.kdf?.salt ?? userRow.kdfSalt,
        kdfParamsJson: input.kdf ? JSON.stringify(input.kdf.params) : userRow.kdfParamsJson,
        updatedAt: now,
      })
      .where(eq(users.id, userId))
      .run();

    return this.getUserProfile(userId);
  }

  // --- Admin Invites ---

  createInvite(
    adminUserId: string,
    input: { maxUses: number; expiresInHours?: number; note?: string }
  ) {
    const now = Date.now();
    const code = generateInviteCode();
    const expiresAt = input.expiresInHours
      ? now + input.expiresInHours * 3600 * 1000
      : null;

    this.db
      .insert(inviteCodes)
      .values({
        code,
        createdBy: adminUserId,
        maxUses: input.maxUses,
        uses: 0,
        note: input.note ?? null,
        expiresAt,
        revokedAt: null,
        createdAt: now,
      })
      .run();

    return {
      code,
      maxUses: input.maxUses,
      uses: 0,
      note: input.note ?? null,
      expiresAt,
      createdAt: now,
    };
  }

  listInvites() {
    return this.db
      .select()
      .from(inviteCodes)
      .orderBy(desc(inviteCodes.createdAt))
      .all();
  }

  revokeInvite(code: string): void {
    const normalized = code.trim().toUpperCase();
    const row = this.db
      .select()
      .from(inviteCodes)
      .where(eq(inviteCodes.code, normalized))
      .get();
    if (!row) throw notFound('Invite code not found', 'INVITE_NOT_FOUND');

    this.db
      .update(inviteCodes)
      .set({ revokedAt: Date.now() })
      .where(eq(inviteCodes.code, normalized))
      .run();
  }

  // --- Passwordless TV / Device Code Login ---

  startDeviceCode(input: {
    deviceId?: string;
    deviceName: string;
    platform: PlatformType;
    ephemeralPublicKey?: string;
  }) {
    const now = Date.now();
    // Clean expired device codes opportunistically
    this.sqlite
      .prepare('DELETE FROM device_auth_codes WHERE expires_at < ?')
      .run(now - 60_000);

    let code = '';
    for (let attempt = 0; attempt < 10; attempt += 1) {
      const candidate = generateNumericPin(6);
      const exists = this.db
        .select({ code: deviceAuthCodes.code })
        .from(deviceAuthCodes)
        .where(eq(deviceAuthCodes.code, candidate))
        .get();
      if (!exists) {
        code = candidate;
        break;
      }
    }
    if (!code) {
      throw badRequest('Could not allocate device login code; try again', 'CODE_ALLOCATION_FAILED');
    }

    const pollToken = randomToken(32);
    const pollTokenHash = sha256Hex(pollToken);
    const deviceId = input.deviceId?.trim() || crypto.randomUUID();
    const expiresAt = now + this.config.deviceCodeTtlSeconds * 1000;

    this.db
      .insert(deviceAuthCodes)
      .values({
        code,
        pollTokenHash,
        deviceId,
        deviceName: input.deviceName,
        platform: input.platform,
        ephemeralPublicKey: input.ephemeralPublicKey ?? null,
        status: 'pending',
        approvedByUserId: null,
        wrappedVaultKey: null,
        expiresAt,
        createdAt: now,
      })
      .run();

    return {
      code,
      formattedCode: formatPin(code),
      pollToken,
      deviceId,
      verificationUrl: `${this.config.webAppUrl}/device-login?code=${code}`,
      expiresAt,
      intervalSeconds: 3,
    };
  }

  getDeviceCodeInfo(code: string) {
    const row = this.db
      .select()
      .from(deviceAuthCodes)
      .where(eq(deviceAuthCodes.code, code))
      .get();
    if (!row || row.expiresAt < Date.now() || row.status !== 'pending') {
      throw notFound('Device login code not found or expired', 'DEVICE_CODE_INVALID');
    }
    return {
      code: row.code,
      deviceName: row.deviceName,
      platform: row.platform,
      ephemeralPublicKey: row.ephemeralPublicKey,
      expiresAt: row.expiresAt,
    };
  }

  approveDeviceCode(userId: string, code: string, wrappedVaultKey?: string): void {
    const now = Date.now();
    const row = this.db
      .select()
      .from(deviceAuthCodes)
      .where(eq(deviceAuthCodes.code, code))
      .get();
    if (!row || row.expiresAt < now || row.status !== 'pending') {
      throw notFound('Device login code not found or expired', 'DEVICE_CODE_INVALID');
    }

    this.db
      .update(deviceAuthCodes)
      .set({
        status: 'approved',
        approvedByUserId: userId,
        wrappedVaultKey: wrappedVaultKey ?? null,
      })
      .where(eq(deviceAuthCodes.code, code))
      .run();
  }

  async pollDeviceCode(
    code: string,
    pollToken: string,
    meta: ClientMeta
  ): Promise<
    | { status: 'pending'; expiresAt: number }
    | ({ status: 'approved'; wrappedVaultKey: string | null } & AuthTokensResponse)
  > {
    const now = Date.now();
    const pollTokenHash = sha256Hex(pollToken);

    const row = this.db
      .select()
      .from(deviceAuthCodes)
      .where(
        and(
          eq(deviceAuthCodes.code, code),
          eq(deviceAuthCodes.pollTokenHash, pollTokenHash)
        )
      )
      .get();

    if (!row || row.expiresAt < now) {
      throw unauthorized('Device code expired or invalid', 'DEVICE_CODE_EXPIRED');
    }

    if (row.status === 'pending') {
      return { status: 'pending', expiresAt: row.expiresAt };
    }

    if (row.status !== 'approved' || !row.approvedByUserId) {
      throw unauthorized('Device code already consumed', 'DEVICE_CODE_CONSUMED');
    }

    // Atomically mark consumed so the code cannot be claimed twice
    const updated = this.sqlite
      .prepare(
        `UPDATE device_auth_codes SET status = 'consumed' WHERE code = ? AND status = 'approved'`
      )
      .run(code);
    if (updated.changes !== 1) {
      throw unauthorized('Device code already consumed', 'DEVICE_CODE_CONSUMED');
    }

    const userRow = this.db
      .select()
      .from(users)
      .where(eq(users.id, row.approvedByUserId))
      .get();
    if (!userRow) {
      throw unauthorized('Approving account not found', 'ACCOUNT_NOT_FOUND');
    }

    const tokens = await this.issueSessionTokens(
      userRow,
      {
        deviceId: row.deviceId,
        deviceName: row.deviceName,
        platform: row.platform as PlatformType,
      },
      meta
    );

    return {
      status: 'approved',
      wrappedVaultKey: row.wrappedVaultKey,
      ...tokens,
    };
  }
}
