import { z } from 'zod';

/** Matches OpenTune Core SongRef (LibraryStore.kt) */
export const songRefSchema = z.object({
  videoId: z.string().min(1).max(128),
  title: z.string().max(300),
  artist: z.string().max(300),
  thumbnailUrl: z.string().max(1024).nullable().optional(),
  durationText: z.string().max(32).nullable().optional(),
  albumName: z.string().max(300).nullable().optional(),
  explicit: z.boolean().nullable().optional(),
  setVideoId: z.string().max(128).nullable().optional(),
});

/** Matches OpenTune Core PlayRecord (History.kt) */
export const playRecordSchema = z.object({
  id: z.string().min(1).max(180).optional(),
  videoId: z.string().min(1).max(128),
  title: z.string().max(300),
  artist: z.string().max(300),
  thumbnailUrl: z.string().max(1024).nullable().optional(),
  durationText: z.string().max(32).nullable().optional(),
  albumName: z.string().max(300).nullable().optional(),
  playedAt: z.number().int().min(0),
  listenedMs: z.number().int().min(0).default(0),
  explicit: z.boolean().nullable().optional(),
  artistId: z.string().max(128).nullable().optional(),
  fromAccount: z.boolean().default(false),
  deletedAt: z.number().int().min(0).nullable().optional(),
});

/** Matches OpenTune Core LocalPlaylist (LibraryStore.kt) */
export const playlistPayloadSchema = z.object({
  id: z.string().min(1).max(128),
  name: z.string().min(1).max(200),
  songs: z.array(songRefSchema).max(5000).default([]),
  createdAt: z.number().int().min(0),
  remoteId: z.string().max(128).nullable().optional(),
  privacy: z.enum(['PRIVATE', 'PUBLIC', 'UNLISTED']).nullable().optional(),
  account: z.string().max(256).nullable().optional(),
  spotifyId: z.string().max(128).nullable().optional(),
  spotifyRevision: z.string().max(128).nullable().optional(),
  coverUrl: z.string().max(1024).nullable().optional(),
});

/** Matches OpenTune Core SmartRules (SmartPlaylists.kt) */
export const smartRulesSchema = z.object({
  from: z.enum(['EVERYTHING', 'HISTORY', 'LIKED', 'DOWNLOADS']).default('EVERYTHING'),
  minPlays: z.number().int().min(0).default(0),
  playedWithinDays: z.number().int().min(1).nullable().optional(),
  notPlayedForDays: z.number().int().min(1).nullable().optional(),
  newWithinDays: z.number().int().min(1).nullable().optional(),
  likedOnly: z.boolean().default(false),
  downloadedOnly: z.boolean().default(false),
  losslessOnly: z.boolean().default(false),
  artist: z.string().max(200).default(''),
  sort: z
    .enum([
      'MOST_PLAYED',
      'RECENTLY_PLAYED',
      'LONGEST_UNPLAYED',
      'NEWEST',
      'TITLE',
      'ARTIST',
      'SHUFFLE',
    ])
    .default('MOST_PLAYED'),
  limit: z.number().int().min(1).max(2000).nullable().optional(),
});

export const likedMutationSchema = z.object({
  videoId: z.string().min(1).max(128),
  song: songRefSchema.optional(),
  likedAt: z.number().int().min(0).optional(),
  updatedAt: z.number().int().min(0),
  deletedAt: z.number().int().min(0).nullable().optional(),
});

export const playlistMutationSchema = z.object({
  id: z.string().min(1).max(128),
  playlist: playlistPayloadSchema.optional(),
  updatedAt: z.number().int().min(0),
  deletedAt: z.number().int().min(0).nullable().optional(),
});

export const smartPlaylistMutationSchema = z.object({
  id: z.string().min(1).max(128),
  name: z.string().min(1).max(200).optional(),
  rules: smartRulesSchema.optional(),
  createdAt: z.number().int().min(0).optional(),
  updatedAt: z.number().int().min(0),
  deletedAt: z.number().int().min(0).nullable().optional(),
});

export const libraryExtraKindSchema = z.enum([
  'disliked',
  'saved_list',
  'hidden_song',
  'hidden_artist',
  'resume_point',
]);

export const libraryExtraMutationSchema = z.object({
  kind: libraryExtraKindSchema,
  itemKey: z.string().min(1).max(256),
  payload: z.unknown().optional(),
  updatedAt: z.number().int().min(0),
  deletedAt: z.number().int().min(0).nullable().optional(),
});

export const settingsSectionSchema = z.enum([
  'theme',
  'sound',
  'equalizer',
  'playback',
  'ui',
  'library',
  'lyrics',
  'searches',
  'cloud',
  'last_playback',
]);

export const settingsMutationSchema = z.object({
  section: settingsSectionSchema,
  payload: z.record(z.unknown()),
  updatedAt: z.number().int().min(0),
});

export const syncPushBodySchema = z.object({
  liked: z.array(likedMutationSchema).max(500).optional(),
  history: z.array(playRecordSchema).max(1000).optional(),
  playlists: z.array(playlistMutationSchema).max(100).optional(),
  smartPlaylists: z.array(smartPlaylistMutationSchema).max(100).optional(),
  extras: z.array(libraryExtraMutationSchema).max(500).optional(),
  settings: z.array(settingsMutationSchema).max(20).optional(),
});

export const syncPullQuerySchema = z.object({
  since: z.coerce.number().int().min(0).default(0),
  limit: z.coerce.number().int().min(1).max(1000).default(500),
});

export type SyncPushInput = z.infer<typeof syncPushBodySchema>;
