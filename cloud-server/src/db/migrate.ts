import type Database from 'better-sqlite3';

interface Migration {
  id: string;
  sql: string;
}

const MIGRATIONS: Migration[] = [
  {
    id: '0001_initial_schema',
    sql: `
      CREATE TABLE IF NOT EXISTS users (
        id TEXT PRIMARY KEY NOT NULL,
        username TEXT NOT NULL UNIQUE,
        display_name TEXT NOT NULL,
        role TEXT NOT NULL DEFAULT 'user',
        password_hash TEXT NOT NULL,
        kdf_algorithm TEXT NOT NULL DEFAULT 'PBKDF2-SHA256',
        kdf_salt TEXT NOT NULL,
        kdf_params_json TEXT NOT NULL,
        created_at INTEGER NOT NULL,
        updated_at INTEGER NOT NULL
      );

      CREATE TABLE IF NOT EXISTS invite_codes (
        code TEXT PRIMARY KEY NOT NULL,
        created_by TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
        max_uses INTEGER NOT NULL DEFAULT 1,
        uses INTEGER NOT NULL DEFAULT 0,
        note TEXT,
        expires_at INTEGER,
        revoked_at INTEGER,
        created_at INTEGER NOT NULL
      );

      CREATE TABLE IF NOT EXISTS sessions (
        id TEXT PRIMARY KEY NOT NULL,
        user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
        family_id TEXT NOT NULL,
        token_hash TEXT NOT NULL UNIQUE,
        device_id TEXT NOT NULL,
        device_name TEXT NOT NULL,
        platform TEXT NOT NULL DEFAULT 'unknown',
        user_agent TEXT,
        ip_address TEXT,
        last_used_at INTEGER NOT NULL,
        expires_at INTEGER NOT NULL,
        revoked_at INTEGER,
        created_at INTEGER NOT NULL
      );
      CREATE INDEX IF NOT EXISTS idx_sessions_user ON sessions(user_id);
      CREATE INDEX IF NOT EXISTS idx_sessions_family ON sessions(family_id);

      CREATE TABLE IF NOT EXISTS device_auth_codes (
        code TEXT PRIMARY KEY NOT NULL,
        poll_token_hash TEXT NOT NULL UNIQUE,
        device_id TEXT NOT NULL,
        device_name TEXT NOT NULL,
        platform TEXT NOT NULL DEFAULT 'android-tv',
        ephemeral_public_key TEXT,
        status TEXT NOT NULL DEFAULT 'pending',
        approved_by_user_id TEXT REFERENCES users(id) ON DELETE CASCADE,
        wrapped_vault_key TEXT,
        expires_at INTEGER NOT NULL,
        created_at INTEGER NOT NULL
      );

      CREATE TABLE IF NOT EXISTS vault_items (
        user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
        slot TEXT NOT NULL,
        ciphertext TEXT NOT NULL,
        iv TEXT NOT NULL,
        tag TEXT NOT NULL,
        aad TEXT,
        version INTEGER NOT NULL DEFAULT 1,
        updated_at INTEGER NOT NULL,
        updated_by_device_id TEXT,
        PRIMARY KEY (user_id, slot)
      );

      CREATE TABLE IF NOT EXISTS sync_counters (
        user_id TEXT PRIMARY KEY NOT NULL REFERENCES users(id) ON DELETE CASCADE,
        seq INTEGER NOT NULL DEFAULT 0
      );

      CREATE TABLE IF NOT EXISTS liked_songs (
        user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
        video_id TEXT NOT NULL,
        payload_json TEXT NOT NULL,
        liked_at INTEGER NOT NULL,
        updated_at INTEGER NOT NULL,
        deleted_at INTEGER,
        sync_seq INTEGER NOT NULL,
        PRIMARY KEY (user_id, video_id)
      );
      CREATE INDEX IF NOT EXISTS idx_liked_songs_user_seq ON liked_songs(user_id, sync_seq);

      CREATE TABLE IF NOT EXISTS play_history (
        id TEXT PRIMARY KEY NOT NULL,
        user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
        video_id TEXT NOT NULL,
        played_at INTEGER NOT NULL,
        listened_ms INTEGER NOT NULL DEFAULT 0,
        payload_json TEXT NOT NULL,
        deleted_at INTEGER,
        sync_seq INTEGER NOT NULL
      );
      CREATE UNIQUE INDEX IF NOT EXISTS uq_play_history_user_video_played
        ON play_history(user_id, video_id, played_at);
      CREATE INDEX IF NOT EXISTS idx_play_history_user_seq ON play_history(user_id, sync_seq);
      CREATE INDEX IF NOT EXISTS idx_play_history_user_played ON play_history(user_id, played_at);

      CREATE TABLE IF NOT EXISTS playlists (
        user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
        id TEXT NOT NULL,
        name TEXT NOT NULL,
        payload_json TEXT NOT NULL,
        updated_at INTEGER NOT NULL,
        deleted_at INTEGER,
        sync_seq INTEGER NOT NULL,
        PRIMARY KEY (user_id, id)
      );
      CREATE INDEX IF NOT EXISTS idx_playlists_user_seq ON playlists(user_id, sync_seq);

      CREATE TABLE IF NOT EXISTS smart_playlists (
        user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
        id TEXT NOT NULL,
        name TEXT NOT NULL,
        rules_json TEXT NOT NULL,
        created_at INTEGER NOT NULL,
        updated_at INTEGER NOT NULL,
        deleted_at INTEGER,
        sync_seq INTEGER NOT NULL,
        PRIMARY KEY (user_id, id)
      );
      CREATE INDEX IF NOT EXISTS idx_smart_playlists_user_seq ON smart_playlists(user_id, sync_seq);

      CREATE TABLE IF NOT EXISTS library_extras (
        user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
        kind TEXT NOT NULL,
        item_key TEXT NOT NULL,
        payload_json TEXT NOT NULL,
        updated_at INTEGER NOT NULL,
        deleted_at INTEGER,
        sync_seq INTEGER NOT NULL,
        PRIMARY KEY (user_id, kind, item_key)
      );
      CREATE INDEX IF NOT EXISTS idx_library_extras_user_seq ON library_extras(user_id, sync_seq);

      CREATE TABLE IF NOT EXISTS user_settings (
        user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
        section TEXT NOT NULL,
        payload_json TEXT NOT NULL,
        updated_at INTEGER NOT NULL,
        sync_seq INTEGER NOT NULL,
        PRIMARY KEY (user_id, section)
      );
      CREATE INDEX IF NOT EXISTS idx_user_settings_user_seq ON user_settings(user_id, sync_seq);

      CREATE TABLE IF NOT EXISTS guest_pins (
        id TEXT PRIMARY KEY NOT NULL,
        pin TEXT NOT NULL UNIQUE,
        host_user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
        host_device_id TEXT NOT NULL,
        host_device_name TEXT NOT NULL,
        pin_expires_at INTEGER NOT NULL,
        session_expires_at INTEGER NOT NULL,
        revoked_at INTEGER,
        created_at INTEGER NOT NULL
      );
      CREATE INDEX IF NOT EXISTS idx_guest_pins_host ON guest_pins(host_user_id, host_device_id);

      CREATE TABLE IF NOT EXISTS guest_sessions (
        id TEXT PRIMARY KEY NOT NULL,
        pin_id TEXT NOT NULL REFERENCES guest_pins(id) ON DELETE CASCADE,
        host_user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
        host_device_id TEXT NOT NULL,
        guest_name TEXT NOT NULL,
        expires_at INTEGER NOT NULL,
        revoked_at INTEGER,
        created_at INTEGER NOT NULL
      );
      CREATE INDEX IF NOT EXISTS idx_guest_sessions_host ON guest_sessions(host_user_id, host_device_id);
    `,
  },
  {
    id: '0002_registered_tvs',
    sql: `
      CREATE TABLE IF NOT EXISTS registered_tvs (
        user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
        device_id TEXT NOT NULL,
        device_name TEXT NOT NULL,
        lan_ip TEXT NOT NULL,
        app_link TEXT NOT NULL DEFAULT 'opentune://open',
        cert_pem TEXT,
        key_pem TEXT,
        server_reachable INTEGER NOT NULL DEFAULT 0,
        last_probed_at INTEGER NOT NULL DEFAULT 0,
        updated_at INTEGER NOT NULL,
        PRIMARY KEY (user_id, device_id)
      );
      CREATE INDEX IF NOT EXISTS idx_registered_tvs_user ON registered_tvs(user_id);
    `,
  },
  {
    id: '0003_server_addons',
    sql: `
      CREATE TABLE IF NOT EXISTS server_addons (
        id TEXT PRIMARY KEY NOT NULL,
        url TEXT NOT NULL UNIQUE,
        addon_id TEXT NOT NULL,
        name TEXT NOT NULL,
        description TEXT NOT NULL DEFAULT '',
        icon_url TEXT,
        protocol_version INTEGER NOT NULL DEFAULT 1,
        capabilities_json TEXT NOT NULL DEFAULT '["audio_source"]',
        upgradeable INTEGER NOT NULL DEFAULT 0,
        login INTEGER NOT NULL DEFAULT 0,
        login_required INTEGER NOT NULL DEFAULT 0,
        manifest_json TEXT NOT NULL,
        mode TEXT NOT NULL DEFAULT 'auto_enable',
        enabled INTEGER NOT NULL DEFAULT 1,
        sort_order INTEGER NOT NULL DEFAULT 0,
        created_by TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
        created_at INTEGER NOT NULL,
        updated_at INTEGER NOT NULL
      );
      CREATE INDEX IF NOT EXISTS idx_server_addons_order ON server_addons(sort_order, created_at);

      CREATE TABLE IF NOT EXISTS user_addon_prefs (
        user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
        server_addon_id TEXT NOT NULL REFERENCES server_addons(id) ON DELETE CASCADE,
        enabled INTEGER NOT NULL,
        updated_at INTEGER NOT NULL,
        PRIMARY KEY (user_id, server_addon_id)
      );
    `,
  },
];

export function runMigrations(sqlite: Database.Database): void {
  sqlite.exec(`
    CREATE TABLE IF NOT EXISTS _neptune_migrations (
      id TEXT PRIMARY KEY NOT NULL,
      applied_at INTEGER NOT NULL
    );
  `);

  const appliedRows = sqlite
    .prepare('SELECT id FROM _neptune_migrations')
    .all() as Array<{ id: string }>;
  const applied = new Set(appliedRows.map((r) => r.id));

  const insertMigration = sqlite.prepare(
    'INSERT INTO _neptune_migrations (id, applied_at) VALUES (?, ?)'
  );

  for (const migration of MIGRATIONS) {
    if (applied.has(migration.id)) continue;
    const apply = sqlite.transaction(() => {
      sqlite.exec(migration.sql);
      insertMigration.run(migration.id, Date.now());
    });
    apply();
  }
}
