import { afterEach, describe, expect, it } from 'vitest';
import type { AppContext } from '../app.js';
import { createTestServer, registerUser } from './helpers.js';

describe('Real-Time Cloud Sync (Delta Pull, Push, Tombstones & LWW)', () => {
  let ctx: AppContext | null = null;

  afterEach(async () => {
    if (ctx) {
      await ctx.close();
      ctx = null;
    }
  });

  it('syncs liked songs, history, playlists, smart playlists, extras, and settings with delta cursors', async () => {
    ctx = await createTestServer();
    const user = await registerUser(ctx, { username: 'jimmy' });
    const token = user.body.accessToken as string;

    const t1 = 1_700_000_000_000;
    const push1 = await ctx.app.inject({
      method: 'POST',
      url: '/v1/sync/push',
      headers: { authorization: `Bearer ${token}` },
      payload: {
        liked: [
          {
            videoId: 'dQw4w9WgXcQ',
            song: {
              videoId: 'dQw4w9WgXcQ',
              title: 'Never Gonna Give You Up',
              artist: 'Rick Astley',
              durationText: '3:33',
            },
            likedAt: t1,
            updatedAt: t1,
          },
        ],
        history: [
          {
            videoId: 'dQw4w9WgXcQ',
            title: 'Never Gonna Give You Up',
            artist: 'Rick Astley',
            playedAt: t1,
            listenedMs: 45_000,
          },
        ],
        playlists: [
          {
            id: 'pl-1',
            playlist: {
              id: 'pl-1',
              name: 'Roadtrip',
              createdAt: t1,
              songs: [
                {
                  videoId: 'dQw4w9WgXcQ',
                  title: 'Never Gonna Give You Up',
                  artist: 'Rick Astley',
                },
              ],
            },
            updatedAt: t1,
          },
        ],
        smartPlaylists: [
          {
            id: 'sp-lossless',
            name: 'Lossless Favorites',
            rules: {
              from: 'LIKED',
              minPlays: 2,
              likedOnly: true,
              losslessOnly: true,
              sort: 'MOST_PLAYED',
              limit: 50,
            },
            createdAt: t1,
            updatedAt: t1,
          },
        ],
        extras: [
          {
            kind: 'resume_point',
            itemKey: 'podcast-001',
            payload: { positionMs: 120_000, durationMs: 3_600_000, updatedAt: t1 },
            updatedAt: t1,
          },
        ],
        settings: [
          {
            section: 'cloud',
            payload: { proxyAudioStreaming: false, syncEnabled: true },
            updatedAt: t1,
          },
        ],
      },
    });

    expect(push1.statusCode).toBe(200);
    expect(push1.json().applied).toBe(6);
    expect(push1.json().conflicts).toEqual([]);
    const cursorAfterPush1 = push1.json().latestSeq as number;
    expect(cursorAfterPush1).toBe(6);

    // Snapshot returns all 6 items
    const snap = await ctx.app.inject({
      method: 'GET',
      url: '/v1/sync/snapshot',
      headers: { authorization: `Bearer ${token}` },
    });
    expect(snap.statusCode).toBe(200);
    const snapBody = snap.json();
    expect(snapBody.cursor).toBe(6);
    expect(snapBody.liked).toHaveLength(1);
    expect(snapBody.history).toHaveLength(1);
    expect(snapBody.playlists).toHaveLength(1);
    expect(snapBody.smartPlaylists[0].rules.losslessOnly).toBe(true);
    expect(snapBody.settings[0].payload.proxyAudioStreaming).toBe(false);

    // Push a tombstone for the liked song, a history listenedMs enrichment, and a stale conflict
    const t2 = t1 + 5000;
    const push2 = await ctx.app.inject({
      method: 'POST',
      url: '/v1/sync/push',
      headers: { authorization: `Bearer ${token}` },
      payload: {
        liked: [
          {
            videoId: 'dQw4w9WgXcQ',
            updatedAt: t2,
            deletedAt: t2,
          },
        ],
        history: [
          {
            videoId: 'dQw4w9WgXcQ',
            title: 'Never Gonna Give You Up',
            artist: 'Rick Astley',
            playedAt: t1,
            listenedMs: 180_000,
          },
        ],
        settings: [
          {
            section: 'cloud',
            payload: { proxyAudioStreaming: true },
            updatedAt: t1 - 1000, // stale timestamp -> LWW rejects cleanly
          },
        ],
      },
    });
    expect(push2.statusCode).toBe(200);
    expect(push2.json().applied).toBe(2);
    expect(push2.json().conflicts).toHaveLength(1);
    expect(push2.json().conflicts[0]).toMatchObject({
      scope: 'settings',
      key: 'cloud',
    });

    // Incremental pull from cursorAfterPush1 returns only the 2 new deltas (tombstone + enriched history)
    const pull = await ctx.app.inject({
      method: 'GET',
      url: `/v1/sync/pull?since=${cursorAfterPush1}`,
      headers: { authorization: `Bearer ${token}` },
    });
    expect(pull.statusCode).toBe(200);
    const pullBody = pull.json();
    expect(pullBody.liked).toHaveLength(1);
    expect(pullBody.liked[0].deletedAt).toBe(t2);
    expect(pullBody.history).toHaveLength(1);
    expect(pullBody.history[0].listenedMs).toBe(180_000);
    expect(pullBody.settings).toHaveLength(0);

    // Snapshot now excludes the deleted liked song
    const snap2 = await ctx.app.inject({
      method: 'GET',
      url: '/v1/sync/snapshot',
      headers: { authorization: `Bearer ${token}` },
    });
    expect(snap2.json().liked).toHaveLength(0);
    expect(snap2.json().settings[0].payload.proxyAudioStreaming).toBe(false);
  });

  it('pushes and pulls lyrics settings including simpmusic, netease, and paxsenixKey', async () => {
    ctx = await createTestServer();
    const user = await registerUser(ctx, { username: 'lyricsuser' });
    const token = user.body.accessToken as string;

    const push = await ctx.app.inject({
      method: 'POST',
      url: '/v1/sync/push',
      headers: { authorization: `Bearer ${token}` },
      payload: {
        deviceId: 'tv-living-room',
        settings: [
          {
            section: 'lyrics',
            updatedAt: Date.now() + 2000,
            payload: {
              order: ['betterlyrics', 'simpmusic', 'netease', 'lrclib'],
              disabled: ['genius', 'kugou'],
              preferWordSynced: true,
              paxsenixKey: 'px-test-key',
            },
          },
        ],
      },
    });
    expect(push.statusCode).toBe(200);

    const snap = await ctx.app.inject({
      method: 'GET',
      url: '/v1/sync/snapshot',
      headers: { authorization: `Bearer ${token}` },
    });
    expect(snap.statusCode).toBe(200);
    const lyricsSection = snap.json().settings.find((s: { section: string }) => s.section === 'lyrics');
    expect(lyricsSection).toBeDefined();
    expect(lyricsSection.payload.order).toEqual(['betterlyrics', 'simpmusic', 'netease', 'lrclib']);
    expect(lyricsSection.payload.disabled).toEqual(['genius', 'kugou']);
    expect(lyricsSection.payload.preferWordSynced).toBe(true);
    expect(lyricsSection.payload.paxsenixKey).toBe('px-test-key');
  });
});
