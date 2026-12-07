import type Database from 'better-sqlite3';
import { and, eq } from 'drizzle-orm';
import type { AppDatabase } from '../../db/client.js';
import { users, vaultItems } from '../../db/schema.js';
import { conflict, notFound } from '../../lib/errors.js';
import type { RealtimeNotifier } from '../../lib/realtime.js';

export interface VaultItemDto {
  slot: string;
  ciphertext: string;
  iv: string;
  tag: string;
  aad: string | null;
  version: number;
  updatedAt: number;
  updatedByDeviceId: string | null;
}

function toDto(row: typeof vaultItems.$inferSelect): VaultItemDto {
  return {
    slot: row.slot,
    ciphertext: row.ciphertext,
    iv: row.iv,
    tag: row.tag,
    aad: row.aad,
    version: row.version,
    updatedAt: row.updatedAt,
    updatedByDeviceId: row.updatedByDeviceId,
  };
}

export class VaultService {
  constructor(
    private readonly db: AppDatabase,
    private readonly sqlite: Database.Database,
    private readonly notifier: RealtimeNotifier
  ) {}

  getKdf(userId: string) {
    const user = this.db.select().from(users).where(eq(users.id, userId)).get();
    if (!user) throw notFound('User not found', 'USER_NOT_FOUND');

    let params: Record<string, number | string> = { iterations: 600000 };
    try {
      params = JSON.parse(user.kdfParamsJson) as Record<string, number | string>;
    } catch {
      // Fallback
    }

    return {
      algorithm: user.kdfAlgorithm,
      salt: user.kdfSalt,
      params,
    };
  }

  getAll(userId: string): {
    kdf: ReturnType<VaultService['getKdf']>;
    items: VaultItemDto[];
  } {
    const kdf = this.getKdf(userId);
    const rows = this.db
      .select()
      .from(vaultItems)
      .where(eq(vaultItems.userId, userId))
      .all();

    return {
      kdf,
      items: rows.map(toDto),
    };
  }

  getSlot(userId: string, slot: string): VaultItemDto {
    const row = this.db
      .select()
      .from(vaultItems)
      .where(and(eq(vaultItems.userId, userId), eq(vaultItems.slot, slot)))
      .get();
    if (!row) throw notFound(`Vault slot '${slot}' not found`, 'VAULT_SLOT_NOT_FOUND');
    return toDto(row);
  }

  upsertSlot(
    userId: string,
    slot: string,
    deviceId: string,
    input: {
      ciphertext: string;
      iv: string;
      tag: string;
      aad?: string;
      expectedVersion?: number;
    }
  ): VaultItemDto {
    const now = Date.now();

    const saved = this.sqlite.transaction(() => {
      const existing = this.db
        .select()
        .from(vaultItems)
        .where(and(eq(vaultItems.userId, userId), eq(vaultItems.slot, slot)))
        .get();

      if (existing) {
        if (
          input.expectedVersion !== undefined &&
          existing.version !== input.expectedVersion
        ) {
          throw conflict(
            `Vault slot '${slot}' has a newer version on server`,
            'VAULT_VERSION_CONFLICT',
            { currentVersion: existing.version, item: toDto(existing) }
          );
        }

        const nextVersion = existing.version + 1;
        this.db
          .update(vaultItems)
          .set({
            ciphertext: input.ciphertext,
            iv: input.iv,
            tag: input.tag,
            aad: input.aad ?? null,
            version: nextVersion,
            updatedAt: now,
            updatedByDeviceId: deviceId,
          })
          .where(and(eq(vaultItems.userId, userId), eq(vaultItems.slot, slot)))
          .run();

        return this.db
          .select()
          .from(vaultItems)
          .where(and(eq(vaultItems.userId, userId), eq(vaultItems.slot, slot)))
          .get()!;
      }

      if (input.expectedVersion !== undefined && input.expectedVersion !== 0) {
        throw conflict(
          `Vault slot '${slot}' does not exist yet (expected version 0)`,
          'VAULT_VERSION_CONFLICT',
          { currentVersion: 0, item: null }
        );
      }

      this.db
        .insert(vaultItems)
        .values({
          userId,
          slot,
          ciphertext: input.ciphertext,
          iv: input.iv,
          tag: input.tag,
          aad: input.aad ?? null,
          version: 1,
          updatedAt: now,
          updatedByDeviceId: deviceId,
        })
        .run();

      return this.db
        .select()
        .from(vaultItems)
        .where(and(eq(vaultItems.userId, userId), eq(vaultItems.slot, slot)))
        .get()!;
    })();

    const dto = toDto(saved);
    this.notifier.notifyVault(userId, deviceId, {
      slot: dto.slot,
      version: dto.version,
    });
    return dto;
  }

  deleteSlot(userId: string, slot: string, deviceId: string): void {
    const existing = this.db
      .select()
      .from(vaultItems)
      .where(and(eq(vaultItems.userId, userId), eq(vaultItems.slot, slot)))
      .get();
    if (!existing) {
      throw notFound(`Vault slot '${slot}' not found`, 'VAULT_SLOT_NOT_FOUND');
    }

    this.db
      .delete(vaultItems)
      .where(and(eq(vaultItems.userId, userId), eq(vaultItems.slot, slot)))
      .run();

    this.notifier.notifyVault(userId, deviceId, {
      slot,
      version: existing.version + 1,
      deleted: true,
    });
  }

  rotateVault(
    userId: string,
    deviceId: string,
    input: {
      kdf: {
        algorithm: 'PBKDF2-SHA256' | 'argon2id';
        salt: string;
        params: Record<string, number | string>;
      };
      items: Array<{
        slot: string;
        ciphertext: string;
        iv: string;
        tag: string;
        aad?: string;
      }>;
    }
  ) {
    const now = Date.now();
    const updatedSlots = this.sqlite.transaction(() => {
      this.db
        .update(users)
        .set({
          kdfAlgorithm: input.kdf.algorithm,
          kdfSalt: input.kdf.salt,
          kdfParamsJson: JSON.stringify(input.kdf.params),
          updatedAt: now,
        })
        .where(eq(users.id, userId))
        .run();

      const results: VaultItemDto[] = [];
      for (const item of input.items) {
        const existing = this.db
          .select()
          .from(vaultItems)
          .where(and(eq(vaultItems.userId, userId), eq(vaultItems.slot, item.slot)))
          .get();

        const nextVersion = existing ? existing.version + 1 : 1;
        if (existing) {
          this.db
            .update(vaultItems)
            .set({
              ciphertext: item.ciphertext,
              iv: item.iv,
              tag: item.tag,
              aad: item.aad ?? null,
              version: nextVersion,
              updatedAt: now,
              updatedByDeviceId: deviceId,
            })
            .where(and(eq(vaultItems.userId, userId), eq(vaultItems.slot, item.slot)))
            .run();
        } else {
          this.db
            .insert(vaultItems)
            .values({
              userId,
              slot: item.slot,
              ciphertext: item.ciphertext,
              iv: item.iv,
              tag: item.tag,
              aad: item.aad ?? null,
              version: 1,
              updatedAt: now,
              updatedByDeviceId: deviceId,
            })
            .run();
        }

        const row = this.db
          .select()
          .from(vaultItems)
          .where(and(eq(vaultItems.userId, userId), eq(vaultItems.slot, item.slot)))
          .get()!;
        results.push(toDto(row));
      }
      return results;
    })();

    for (const item of updatedSlots) {
      this.notifier.notifyVault(userId, deviceId, {
        slot: item.slot,
        version: item.version,
      });
    }

    return {
      kdf: this.getKdf(userId),
      items: updatedSlots,
    };
  }
}
