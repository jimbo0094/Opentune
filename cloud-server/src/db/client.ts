import fs from 'node:fs';
import path from 'node:path';
import Database from 'better-sqlite3';
import { drizzle, type BetterSQLite3Database } from 'drizzle-orm/better-sqlite3';
import * as schema from './schema.js';
import { runMigrations } from './migrate.js';

export type AppDatabase = BetterSQLite3Database<typeof schema>;

export interface DatabaseHandle {
  sqlite: Database.Database;
  db: AppDatabase;
  close: () => void;
}

export function openDatabase(databasePath: string): DatabaseHandle {
  if (databasePath !== ':memory:') {
    const dir = path.dirname(path.resolve(databasePath));
    fs.mkdirSync(dir, { recursive: true });
  }

  const sqlite = new Database(databasePath);
  sqlite.pragma('foreign_keys = ON');
  sqlite.pragma('busy_timeout = 5000');
  sqlite.pragma('temp_store = MEMORY');

  if (databasePath !== ':memory:') {
    sqlite.pragma('journal_mode = WAL');
    sqlite.pragma('synchronous = NORMAL');
  }

  runMigrations(sqlite);

  const db = drizzle(sqlite, { schema });

  const close = () => {
    try {
      if (databasePath !== ':memory:') {
        sqlite.pragma('wal_checkpoint(TRUNCATE)');
      }
    } catch {
      // Ignore checkpoint error if already closed
    }
    if (sqlite.open) {
      sqlite.close();
    }
  };

  return { sqlite, db, close };
}
