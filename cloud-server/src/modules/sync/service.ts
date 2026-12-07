import type Database from 'better-sqlite3';
import { and, asc, eq, gt, isNull } from 'drizzle-orm';
import type { AppDatabase } from '../../db/client.js';
import {
  libraryExtras,
  likedSongs,
  playHistory,
  playlists,
  smartPlaylists,
  syncCounters,
  userSettings,
} from '../../db/schema.js';
import type { RealtimeNotifier } from '../../lib/realtime.js';
import type { SyncPushInput } from './schemas.js';

const MAX_HISTORY_PER_USER = 10_000;

function safeJsonParse<T>(raw: string, fallback: T): T {
  try {
    return JSON.parse(raw) as T;
  } catch {
    return fallback;
  }
}

export interface SyncConflict {
  scope: 'liked' | 'playlists' | 'smartPlaylists' | 'extras' | 'settings';
  key: string;
  serverUpdatedAt: number;
  serverSeq: number;
}

export class SyncService {
  constructor(
    private readonly db: AppDatabase,
    private readonly sqlite: Database.Database,
    private readonly notifier: RealtimeNotifier
  ) {}

  private nextSeq(userId: string): number {
    this.sqlite
      .prepare('INSERT OR IGNORE INTO sync_counters (user_id, seq) VALUES (?, 0)')
      .run(userId);
    const row = this.sqlite
      .prepare('UPDATE sync_counters SET seq = seq + 1 WHERE user_id = ? RETURNING seq')
      .get(userId) as { seq: number };
    return row.seq;
  }

  private currentSeq(userId: string): number {
    const row = this.db
      .select({ seq: syncCounters.seq })
      .from(syncCounters)
      .where(eq(syncCounters.userId, userId))
      .get();
    return row?.seq ?? 0;
  }

  getSnapshot(userId: string) {
    const cursor = this.currentSeq(userId);

    const liked = this.db
      .select()
      .from(likedSongs)
      .where(and(eq(likedSongs.userId, userId), isNull(likedSongs.deletedAt)))
      .orderBy(asc(likedSongs.likedAt))
      .all()
      .map((r) => ({
        videoId: r.videoId,
        song: safeJsonParse(r.payloadJson, {}),
        likedAt: r.likedAt,
        updatedAt: r.updatedAt,
        syncSeq: r.syncSeq,
      }));

    const history = this.db
      .select()
      .from(playHistory)
      .where(and(eq(playHistory.userId, userId), isNull(playHistory.deletedAt)))
      .orderBy(asc(playHistory.playedAt))
      .all()
      .map((r) => ({
        id: r.id,
        videoId: r.videoId,
        playedAt: r.playedAt,
        listenedMs: r.listenedMs,
        record: safeJsonParse(r.payloadJson, {}),
        syncSeq: r.syncSeq,
      }));

    const userPlaylists = this.db
      .select()
      .from(playlists)
      .where(and(eq(playlists.userId, userId), isNull(playlists.deletedAt)))
      .all()
      .map((r) => ({
        id: r.id,
        name: r.name,
        playlist: safeJsonParse(r.payloadJson, {}),
        updatedAt: r.updatedAt,
        syncSeq: r.syncSeq,
      }));

    const userSmartPlaylists = this.db
      .select()
      .from(smartPlaylists)
      .where(and(eq(smartPlaylists.userId, userId), isNull(smartPlaylists.deletedAt)))
      .all()
      .map((r) => ({
        id: r.id,
        name: r.name,
        rules: safeJsonParse(r.rulesJson, {}),
        createdAt: r.createdAt,
        updatedAt: r.updatedAt,
        syncSeq: r.syncSeq,
      }));

    const extras = this.db
      .select()
      .from(libraryExtras)
      .where(and(eq(libraryExtras.userId, userId), isNull(libraryExtras.deletedAt)))
      .all()
      .map((r) => ({
        kind: r.kind,
        itemKey: r.itemKey,
        payload: safeJsonParse(r.payloadJson, {}),
        updatedAt: r.updatedAt,
        syncSeq: r.syncSeq,
      }));

    const settings = this.db
      .select()
      .from(userSettings)
      .where(eq(userSettings.userId, userId))
      .all()
      .map((r) => ({
        section: r.section,
        payload: safeJsonParse(r.payloadJson, {}),
        updatedAt: r.updatedAt,
        syncSeq: r.syncSeq,
      }));

    return {
      cursor,
      liked,
      history,
      playlists: userPlaylists,
      smartPlaylists: userSmartPlaylists,
      extras,
      settings,
    };
  }

  pull(userId: string, since: number, limit: number) {
    type ChangeEnvelope = {
      scope: 'liked' | 'history' | 'playlists' | 'smartPlaylists' | 'extras' | 'settings';
      syncSeq: number;
      item: unknown;
    };

    const changes: ChangeEnvelope[] = [];

    const likedRows = this.db
      .select()
      .from(likedSongs)
      .where(and(eq(likedSongs.userId, userId), gt(likedSongs.syncSeq, since)))
      .orderBy(asc(likedSongs.syncSeq))
      .limit(limit + 1)
      .all();
    for (const r of likedRows) {
      changes.push({
        scope: 'liked',
        syncSeq: r.syncSeq,
        item: {
          videoId: r.videoId,
          song: r.deletedAt ? null : safeJsonParse(r.payloadJson, {}),
          likedAt: r.likedAt,
          updatedAt: r.updatedAt,
          deletedAt: r.deletedAt,
          syncSeq: r.syncSeq,
        },
      });
    }

    const historyRows = this.db
      .select()
      .from(playHistory)
      .where(and(eq(playHistory.userId, userId), gt(playHistory.syncSeq, since)))
      .orderBy(asc(playHistory.syncSeq))
      .limit(limit + 1)
      .all();
    for (const r of historyRows) {
      changes.push({
        scope: 'history',
        syncSeq: r.syncSeq,
        item: {
          id: r.id,
          videoId: r.videoId,
          playedAt: r.playedAt,
          listenedMs: r.listenedMs,
          record: r.deletedAt ? null : safeJsonParse(r.payloadJson, {}),
          deletedAt: r.deletedAt,
          syncSeq: r.syncSeq,
        },
      });
    }

    const playlistRows = this.db
      .select()
      .from(playlists)
      .where(and(eq(playlists.userId, userId), gt(playlists.syncSeq, since)))
      .orderBy(asc(playlists.syncSeq))
      .limit(limit + 1)
      .all();
    for (const r of playlistRows) {
      changes.push({
        scope: 'playlists',
        syncSeq: r.syncSeq,
        item: {
          id: r.id,
          name: r.name,
          playlist: r.deletedAt ? null : safeJsonParse(r.payloadJson, {}),
          updatedAt: r.updatedAt,
          deletedAt: r.deletedAt,
          syncSeq: r.syncSeq,
        },
      });
    }

    const smartRows = this.db
      .select()
      .from(smartPlaylists)
      .where(and(eq(smartPlaylists.userId, userId), gt(smartPlaylists.syncSeq, since)))
      .orderBy(asc(smartPlaylists.syncSeq))
      .limit(limit + 1)
      .all();
    for (const r of smartRows) {
      changes.push({
        scope: 'smartPlaylists',
        syncSeq: r.syncSeq,
        item: {
          id: r.id,
          name: r.name,
          rules: r.deletedAt ? null : safeJsonParse(r.rulesJson, {}),
          createdAt: r.createdAt,
          updatedAt: r.updatedAt,
          deletedAt: r.deletedAt,
          syncSeq: r.syncSeq,
        },
      });
    }

    const extraRows = this.db
      .select()
      .from(libraryExtras)
      .where(and(eq(libraryExtras.userId, userId), gt(libraryExtras.syncSeq, since)))
      .orderBy(asc(libraryExtras.syncSeq))
      .limit(limit + 1)
      .all();
    for (const r of extraRows) {
      changes.push({
        scope: 'extras',
        syncSeq: r.syncSeq,
        item: {
          kind: r.kind,
          itemKey: r.itemKey,
          payload: r.deletedAt ? null : safeJsonParse(r.payloadJson, {}),
          updatedAt: r.updatedAt,
          deletedAt: r.deletedAt,
          syncSeq: r.syncSeq,
        },
      });
    }

    const settingRows = this.db
      .select()
      .from(userSettings)
      .where(and(eq(userSettings.userId, userId), gt(userSettings.syncSeq, since)))
      .orderBy(asc(userSettings.syncSeq))
      .limit(limit + 1)
      .all();
    for (const r of settingRows) {
      changes.push({
        scope: 'settings',
        syncSeq: r.syncSeq,
        item: {
          section: r.section,
          payload: safeJsonParse(r.payloadJson, {}),
          updatedAt: r.updatedAt,
          syncSeq: r.syncSeq,
        },
      });
    }

    changes.sort((a, b) => a.syncSeq - b.syncSeq);
    const hasMore = changes.length > limit;
    const page = hasMore ? changes.slice(0, limit) : changes;
    const nextCursor = page.length > 0 ? page[page.length - 1]!.syncSeq : Math.max(since, this.currentSeq(userId));

    const grouped = {
      liked: [] as unknown[],
      history: [] as unknown[],
      playlists: [] as unknown[],
      smartPlaylists: [] as unknown[],
      extras: [] as unknown[],
      settings: [] as unknown[],
    };
    for (const entry of page) {
      grouped[entry.scope].push(entry.item);
    }

    return {
      since,
      nextCursor,
      hasMore,
      ...grouped,
    };
  }

  push(userId: string, deviceId: string, input: SyncPushInput) {
    const conflicts: SyncConflict[] = [];
    const touchedScopes = new Set<string>();
    let appliedCount = 0;

    const latestSeq = this.sqlite.transaction(() => {
      // 1. Liked songs (LWW + tombstones)
      if (input.liked?.length) {
        for (const item of input.liked) {
          const existing = this.db
            .select()
            .from(likedSongs)
            .where(and(eq(likedSongs.userId, userId), eq(likedSongs.videoId, item.videoId)))
            .get();

          if (existing && item.updatedAt < existing.updatedAt) {
            conflicts.push({
              scope: 'liked',
              key: item.videoId,
              serverUpdatedAt: existing.updatedAt,
              serverSeq: existing.syncSeq,
            });
            continue;
          }

          const seq = this.nextSeq(userId);
          const payloadJson = item.song
            ? JSON.stringify(item.song)
            : existing?.payloadJson ?? JSON.stringify({ videoId: item.videoId, title: '', artist: '' });
          const likedAt = item.likedAt ?? existing?.likedAt ?? item.updatedAt;
          const deletedAt = item.deletedAt ?? null;

          if (existing) {
            this.db
              .update(likedSongs)
              .set({
                payloadJson,
                likedAt,
                updatedAt: item.updatedAt,
                deletedAt,
                syncSeq: seq,
              })
              .where(and(eq(likedSongs.userId, userId), eq(likedSongs.videoId, item.videoId)))
              .run();
          } else {
            this.db
              .insert(likedSongs)
              .values({
                userId,
                videoId: item.videoId,
                payloadJson,
                likedAt,
                updatedAt: item.updatedAt,
                deletedAt,
                syncSeq: seq,
              })
              .run();
          }
          appliedCount += 1;
          touchedScopes.add('liked');
        }
      }

      // 2. Play history (deduplicated by (userId, videoId, playedAt))
      if (input.history?.length) {
        for (const rec of input.history) {
          const id = rec.id ?? `${rec.videoId}:${rec.playedAt}`;
          const existing = this.db
            .select()
            .from(playHistory)
            .where(
              and(
                eq(playHistory.userId, userId),
                eq(playHistory.videoId, rec.videoId),
                eq(playHistory.playedAt, rec.playedAt)
              )
            )
            .get();

          const seq = this.nextSeq(userId);
          const mergedListenedMs = existing
            ? Math.max(existing.listenedMs, rec.listenedMs)
            : rec.listenedMs;
          const payloadJson = JSON.stringify({
            ...rec,
            id: existing?.id ?? id,
            listenedMs: mergedListenedMs,
          });

          if (existing) {
            this.db
              .update(playHistory)
              .set({
                listenedMs: mergedListenedMs,
                payloadJson,
                deletedAt: rec.deletedAt ?? existing.deletedAt,
                syncSeq: seq,
              })
              .where(eq(playHistory.id, existing.id))
              .run();
          } else {
            this.db
              .insert(playHistory)
              .values({
                id,
                userId,
                videoId: rec.videoId,
                playedAt: rec.playedAt,
                listenedMs: mergedListenedMs,
                payloadJson,
                deletedAt: rec.deletedAt ?? null,
                syncSeq: seq,
              })
              .run();
          }
          appliedCount += 1;
          touchedScopes.add('history');
        }

        // Enforce 10,000 history item retention cap per user
        this.sqlite
          .prepare(
            `DELETE FROM play_history
             WHERE user_id = ?
               AND id NOT IN (
                 SELECT id FROM play_history
                 WHERE user_id = ?
                 ORDER BY played_at DESC
                 LIMIT ?
               )`
          )
          .run(userId, userId, MAX_HISTORY_PER_USER);
      }

      // 3. Playlists (LWW + tombstones)
      if (input.playlists?.length) {
        for (const item of input.playlists) {
          const existing = this.db
            .select()
            .from(playlists)
            .where(and(eq(playlists.userId, userId), eq(playlists.id, item.id)))
            .get();

          if (existing && item.updatedAt < existing.updatedAt) {
            conflicts.push({
              scope: 'playlists',
              key: item.id,
              serverUpdatedAt: existing.updatedAt,
              serverSeq: existing.syncSeq,
            });
            continue;
          }

          const seq = this.nextSeq(userId);
          const name = item.playlist?.name ?? existing?.name ?? '';
          const payloadJson = item.playlist
            ? JSON.stringify(item.playlist)
            : existing?.payloadJson ?? '{}';

          if (existing) {
            this.db
              .update(playlists)
              .set({
                name,
                payloadJson,
                updatedAt: item.updatedAt,
                deletedAt: item.deletedAt ?? null,
                syncSeq: seq,
              })
              .where(and(eq(playlists.userId, userId), eq(playlists.id, item.id)))
              .run();
          } else {
            this.db
              .insert(playlists)
              .values({
                userId,
                id: item.id,
                name,
                payloadJson,
                updatedAt: item.updatedAt,
                deletedAt: item.deletedAt ?? null,
                syncSeq: seq,
              })
              .run();
          }
          appliedCount += 1;
          touchedScopes.add('playlists');
        }
      }

      // 4. Smart playlists (1:1 with SmartPlaylists.kt)
      if (input.smartPlaylists?.length) {
        for (const item of input.smartPlaylists) {
          const existing = this.db
            .select()
            .from(smartPlaylists)
            .where(and(eq(smartPlaylists.userId, userId), eq(smartPlaylists.id, item.id)))
            .get();

          if (existing && item.updatedAt < existing.updatedAt) {
            conflicts.push({
              scope: 'smartPlaylists',
              key: item.id,
              serverUpdatedAt: existing.updatedAt,
              serverSeq: existing.syncSeq,
            });
            continue;
          }

          const seq = this.nextSeq(userId);
          const name = item.name ?? existing?.name ?? 'Smart Playlist';
          const rulesJson = item.rules
            ? JSON.stringify(item.rules)
            : existing?.rulesJson ?? '{}';
          const createdAt = item.createdAt ?? existing?.createdAt ?? item.updatedAt;

          if (existing) {
            this.db
              .update(smartPlaylists)
              .set({
                name,
                rulesJson,
                updatedAt: item.updatedAt,
                deletedAt: item.deletedAt ?? null,
                syncSeq: seq,
              })
              .where(and(eq(smartPlaylists.userId, userId), eq(smartPlaylists.id, item.id)))
              .run();
          } else {
            this.db
              .insert(smartPlaylists)
              .values({
                userId,
                id: item.id,
                name,
                rulesJson,
                createdAt,
                updatedAt: item.updatedAt,
                deletedAt: item.deletedAt ?? null,
                syncSeq: seq,
              })
              .run();
          }
          appliedCount += 1;
          touchedScopes.add('smartPlaylists');
        }
      }

      // 5. Library extras (disliked, saved_list, hidden_song, hidden_artist, resume_point)
      if (input.extras?.length) {
        for (const item of input.extras) {
          const existing = this.db
            .select()
            .from(libraryExtras)
            .where(
              and(
                eq(libraryExtras.userId, userId),
                eq(libraryExtras.kind, item.kind),
                eq(libraryExtras.itemKey, item.itemKey)
              )
            )
            .get();

          if (existing && item.updatedAt < existing.updatedAt) {
            conflicts.push({
              scope: 'extras',
              key: `${item.kind}:${item.itemKey}`,
              serverUpdatedAt: existing.updatedAt,
              serverSeq: existing.syncSeq,
            });
            continue;
          }

          const seq = this.nextSeq(userId);
          const payloadJson =
            item.payload !== undefined
              ? JSON.stringify(item.payload)
              : existing?.payloadJson ?? '{}';

          if (existing) {
            this.db
              .update(libraryExtras)
              .set({
                payloadJson,
                updatedAt: item.updatedAt,
                deletedAt: item.deletedAt ?? null,
                syncSeq: seq,
              })
              .where(
                and(
                  eq(libraryExtras.userId, userId),
                  eq(libraryExtras.kind, item.kind),
                  eq(libraryExtras.itemKey, item.itemKey)
                )
              )
              .run();
          } else {
            this.db
              .insert(libraryExtras)
              .values({
                userId,
                kind: item.kind,
                itemKey: item.itemKey,
                payloadJson,
                updatedAt: item.updatedAt,
                deletedAt: item.deletedAt ?? null,
                syncSeq: seq,
              })
              .run();
          }
          appliedCount += 1;
          touchedScopes.add('extras');
        }
      }

      // 6. Settings (section-level LWW)
      if (input.settings?.length) {
        for (const item of input.settings) {
          const existing = this.db
            .select()
            .from(userSettings)
            .where(and(eq(userSettings.userId, userId), eq(userSettings.section, item.section)))
            .get();

          if (existing && item.updatedAt < existing.updatedAt) {
            conflicts.push({
              scope: 'settings',
              key: item.section,
              serverUpdatedAt: existing.updatedAt,
              serverSeq: existing.syncSeq,
            });
            continue;
          }

          const seq = this.nextSeq(userId);
          const payloadJson = JSON.stringify(item.payload);

          if (existing) {
            this.db
              .update(userSettings)
              .set({
                payloadJson,
                updatedAt: item.updatedAt,
                syncSeq: seq,
              })
              .where(and(eq(userSettings.userId, userId), eq(userSettings.section, item.section)))
              .run();
          } else {
            this.db
              .insert(userSettings)
              .values({
                userId,
                section: item.section,
                payloadJson,
                updatedAt: item.updatedAt,
                syncSeq: seq,
              })
              .run();
          }
          appliedCount += 1;
          touchedScopes.add('settings');
        }
      }

      return this.currentSeq(userId);
    })();

    if (appliedCount > 0) {
      this.notifier.notifySync(userId, deviceId, {
        scopes: Array.from(touchedScopes),
        latestSeq,
      });
    }

    return {
      applied: appliedCount,
      latestSeq,
      conflicts,
    };
  }
}
