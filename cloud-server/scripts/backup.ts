import 'dotenv/config';
import fs from 'node:fs';
import path from 'node:path';
import Database from 'better-sqlite3';

async function main() {
  const sourcePath = path.resolve(process.env.DATABASE_PATH ?? './data/neptune.db');
  if (!fs.existsSync(sourcePath)) {
    console.error(`Database file not found: ${sourcePath}`);
    process.exit(1);
  }

  const outDir = path.resolve(process.argv[2] ?? './backups');
  fs.mkdirSync(outDir, { recursive: true });

  const stamp = new Date().toISOString().replace(/[:.]/g, '-');
  const destPath = path.join(outDir, `neptune-${stamp}.db`);

  const db = new Database(sourcePath, { readonly: true });
  try {
    await db.backup(destPath);
    const stat = fs.statSync(destPath);
    console.log(`Online SQLite backup created: ${destPath} (${stat.size} bytes)`);
  } finally {
    db.close();
  }
}

main().catch((err) => {
  console.error('Backup failed:', err);
  process.exit(1);
});
