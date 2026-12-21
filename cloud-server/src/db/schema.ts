import {
  sqliteTable,
  text,
  integer,
  primaryKey,
  index,
  uniqueIndex,
} from 'drizzle-orm/sqlite-core';

export const users = sqliteTable('users', {
  id: text('id').primaryKey(),
  username: text('username').notNull().unique(),
  displayName: text('display_name').notNull(),
  role: text('role').$type<'admin' | 'user'>().notNull().default('user'),
  passwordHash: text('password_hash').notNull(),
  kdfAlgorithm: text('kdf_algorithm').notNull().default('PBKDF2-SHA256'),
  kdfSalt: text('kdf_salt').notNull(),
  kdfParamsJson: text('kdf_params_json').notNull(),
  createdAt: integer('created_at').notNull(),
  updatedAt: integer('updated_at').notNull(),
});

export const inviteCodes = sqliteTable('invite_codes', {
  code: text('code').primaryKey(),
  createdBy: text('created_by')
    .notNull()
    .references(() => users.id, { onDelete: 'cascade' }),
  maxUses: integer('max_uses').notNull().default(1),
  uses: integer('uses').notNull().default(0),
  note: text('note'),
  expiresAt: integer('expires_at'),
  revokedAt: integer('revoked_at'),
  createdAt: integer('created_at').notNull(),
});

export const sessions = sqliteTable(
  'sessions',
  {
    id: text('id').primaryKey(),
    userId: text('user_id')
      .notNull()
      .references(() => users.id, { onDelete: 'cascade' }),
    familyId: text('family_id').notNull(),
    tokenHash: text('token_hash').notNull().unique(),
    deviceId: text('device_id').notNull(),
    deviceName: text('device_name').notNull(),
    platform: text('platform').notNull().default('unknown'),
    userAgent: text('user_agent'),
    ipAddress: text('ip_address'),
    lastUsedAt: integer('last_used_at').notNull(),
    expiresAt: integer('expires_at').notNull(),
    revokedAt: integer('revoked_at'),
    createdAt: integer('created_at').notNull(),
  },
  (t) => [
    index('idx_sessions_user').on(t.userId),
    index('idx_sessions_family').on(t.familyId),
  ]
);

export const deviceAuthCodes = sqliteTable('device_auth_codes', {
  code: text('code').primaryKey(),
  pollTokenHash: text('poll_token_hash').notNull().unique(),
  deviceId: text('device_id').notNull(),
  deviceName: text('device_name').notNull(),
  platform: text('platform').notNull().default('android-tv'),
  ephemeralPublicKey: text('ephemeral_public_key'),
  status: text('status')
    .$type<'pending' | 'approved' | 'consumed' | 'expired'>()
    .notNull()
    .default('pending'),
  approvedByUserId: text('approved_by_user_id').references(() => users.id, {
    onDelete: 'cascade',
  }),
  wrappedVaultKey: text('wrapped_vault_key'),
  expiresAt: integer('expires_at').notNull(),
  createdAt: integer('created_at').notNull(),
});

export const vaultItems = sqliteTable(
  'vault_items',
  {
    userId: text('user_id')
      .notNull()
      .references(() => users.id, { onDelete: 'cascade' }),
    slot: text('slot').notNull(),
    ciphertext: text('ciphertext').notNull(),
    iv: text('iv').notNull(),
    tag: text('tag').notNull(),
    aad: text('aad'),
    version: integer('version').notNull().default(1),
    updatedAt: integer('updated_at').notNull(),
    updatedByDeviceId: text('updated_by_device_id'),
  },
  (t) => [primaryKey({ columns: [t.userId, t.slot] })]
);

export const syncCounters = sqliteTable('sync_counters', {
  userId: text('user_id')
    .primaryKey()
    .references(() => users.id, { onDelete: 'cascade' }),
  seq: integer('seq').notNull().default(0),
});

export const likedSongs = sqliteTable(
  'liked_songs',
  {
    userId: text('user_id')
      .notNull()
      .references(() => users.id, { onDelete: 'cascade' }),
    videoId: text('video_id').notNull(),
    payloadJson: text('payload_json').notNull(),
    likedAt: integer('liked_at').notNull(),
    updatedAt: integer('updated_at').notNull(),
    deletedAt: integer('deleted_at'),
    syncSeq: integer('sync_seq').notNull(),
  },
  (t) => [
    primaryKey({ columns: [t.userId, t.videoId] }),
    index('idx_liked_songs_user_seq').on(t.userId, t.syncSeq),
  ]
);

export const playHistory = sqliteTable(
  'play_history',
  {
    id: text('id').primaryKey(),
    userId: text('user_id')
      .notNull()
      .references(() => users.id, { onDelete: 'cascade' }),
    videoId: text('video_id').notNull(),
    playedAt: integer('played_at').notNull(),
    listenedMs: integer('listened_ms').notNull().default(0),
    payloadJson: text('payload_json').notNull(),
    deletedAt: integer('deleted_at'),
    syncSeq: integer('sync_seq').notNull(),
  },
  (t) => [
    uniqueIndex('uq_play_history_user_video_played').on(t.userId, t.videoId, t.playedAt),
    index('idx_play_history_user_seq').on(t.userId, t.syncSeq),
    index('idx_play_history_user_played').on(t.userId, t.playedAt),
  ]
);

export const playlists = sqliteTable(
  'playlists',
  {
    userId: text('user_id')
      .notNull()
      .references(() => users.id, { onDelete: 'cascade' }),
    id: text('id').notNull(),
    name: text('name').notNull(),
    payloadJson: text('payload_json').notNull(),
    updatedAt: integer('updated_at').notNull(),
    deletedAt: integer('deleted_at'),
    syncSeq: integer('sync_seq').notNull(),
  },
  (t) => [
    primaryKey({ columns: [t.userId, t.id] }),
    index('idx_playlists_user_seq').on(t.userId, t.syncSeq),
  ]
);

export const smartPlaylists = sqliteTable(
  'smart_playlists',
  {
    userId: text('user_id')
      .notNull()
      .references(() => users.id, { onDelete: 'cascade' }),
    id: text('id').notNull(),
    name: text('name').notNull(),
    rulesJson: text('rules_json').notNull(),
    createdAt: integer('created_at').notNull(),
    updatedAt: integer('updated_at').notNull(),
    deletedAt: integer('deleted_at'),
    syncSeq: integer('sync_seq').notNull(),
  },
  (t) => [
    primaryKey({ columns: [t.userId, t.id] }),
    index('idx_smart_playlists_user_seq').on(t.userId, t.syncSeq),
  ]
);

export const libraryExtras = sqliteTable(
  'library_extras',
  {
    userId: text('user_id')
      .notNull()
      .references(() => users.id, { onDelete: 'cascade' }),
    kind: text('kind').notNull(),
    itemKey: text('item_key').notNull(),
    payloadJson: text('payload_json').notNull(),
    updatedAt: integer('updated_at').notNull(),
    deletedAt: integer('deleted_at'),
    syncSeq: integer('sync_seq').notNull(),
  },
  (t) => [
    primaryKey({ columns: [t.userId, t.kind, t.itemKey] }),
    index('idx_library_extras_user_seq').on(t.userId, t.syncSeq),
  ]
);

export const userSettings = sqliteTable(
  'user_settings',
  {
    userId: text('user_id')
      .notNull()
      .references(() => users.id, { onDelete: 'cascade' }),
    section: text('section').notNull(),
    payloadJson: text('payload_json').notNull(),
    updatedAt: integer('updated_at').notNull(),
    syncSeq: integer('sync_seq').notNull(),
  },
  (t) => [
    primaryKey({ columns: [t.userId, t.section] }),
    index('idx_user_settings_user_seq').on(t.userId, t.syncSeq),
  ]
);

export const guestPins = sqliteTable(
  'guest_pins',
  {
    id: text('id').primaryKey(),
    pin: text('pin').notNull().unique(),
    hostUserId: text('host_user_id')
      .notNull()
      .references(() => users.id, { onDelete: 'cascade' }),
    hostDeviceId: text('host_device_id').notNull(),
    hostDeviceName: text('host_device_name').notNull(),
    pinExpiresAt: integer('pin_expires_at').notNull(),
    sessionExpiresAt: integer('session_expires_at').notNull(),
    revokedAt: integer('revoked_at'),
    createdAt: integer('created_at').notNull(),
  },
  (t) => [index('idx_guest_pins_host').on(t.hostUserId, t.hostDeviceId)]
);

export const guestSessions = sqliteTable(
  'guest_sessions',
  {
    id: text('id').primaryKey(),
    pinId: text('pin_id')
      .notNull()
      .references(() => guestPins.id, { onDelete: 'cascade' }),
    hostUserId: text('host_user_id')
      .notNull()
      .references(() => users.id, { onDelete: 'cascade' }),
    hostDeviceId: text('host_device_id').notNull(),
    guestName: text('guest_name').notNull(),
    expiresAt: integer('expires_at').notNull(),
    revokedAt: integer('revoked_at'),
    createdAt: integer('created_at').notNull(),
  },
  (t) => [index('idx_guest_sessions_host').on(t.hostUserId, t.hostDeviceId)]
);

export const registeredTvs = sqliteTable(
  'registered_tvs',
  {
    userId: text('user_id')
      .notNull()
      .references(() => users.id, { onDelete: 'cascade' }),
    deviceId: text('device_id').notNull(),
    deviceName: text('device_name').notNull(),
    lanIp: text('lan_ip').notNull(),
    appLink: text('app_link').notNull().default('opentune://open'),
    certPem: text('cert_pem'),
    keyPem: text('key_pem'),
    serverReachable: integer('server_reachable').notNull().default(0),
    lastProbedAt: integer('last_probed_at').notNull().default(0),
    updatedAt: integer('updated_at').notNull(),
  },
  (t) => [
    primaryKey({ columns: [t.userId, t.deviceId] }),
    index('idx_registered_tvs_user').on(t.userId),
  ]
);

export const serverAddons = sqliteTable(
  'server_addons',
  {
    id: text('id').primaryKey(),
    url: text('url').notNull().unique(),
    addonId: text('addon_id').notNull(),
    name: text('name').notNull(),
    description: text('description').notNull().default(''),
    iconUrl: text('icon_url'),
    protocolVersion: integer('protocol_version').notNull().default(1),
    capabilitiesJson: text('capabilities_json').notNull().default('["audio_source"]'),
    upgradeable: integer('upgradeable').notNull().default(0),
    login: integer('login').notNull().default(0),
    loginRequired: integer('login_required').notNull().default(0),
    manifestJson: text('manifest_json').notNull(),
    mode: text('mode').$type<'auto_enable' | 'catalog'>().notNull().default('auto_enable'),
    enabled: integer('enabled').notNull().default(1),
    sortOrder: integer('sort_order').notNull().default(0),
    createdBy: text('created_by')
      .notNull()
      .references(() => users.id, { onDelete: 'cascade' }),
    createdAt: integer('created_at').notNull(),
    updatedAt: integer('updated_at').notNull(),
  },
  (t) => [index('idx_server_addons_order').on(t.sortOrder, t.createdAt)]
);

export const userAddonPrefs = sqliteTable(
  'user_addon_prefs',
  {
    userId: text('user_id')
      .notNull()
      .references(() => users.id, { onDelete: 'cascade' }),
    serverAddonId: text('server_addon_id')
      .notNull()
      .references(() => serverAddons.id, { onDelete: 'cascade' }),
    enabled: integer('enabled').notNull(),
    updatedAt: integer('updated_at').notNull(),
  },
  (t) => [primaryKey({ columns: [t.userId, t.serverAddonId] })]
);

