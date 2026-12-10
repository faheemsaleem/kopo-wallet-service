import { readdir, readFile } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { createPool, type Db } from './pool.js';
import { withTransaction } from './transaction.js';

// Resolved from the working directory so it works from both src/ (tsx) and dist/ (node).
const MIGRATIONS_DIR = path.resolve(process.env.MIGRATIONS_DIR ?? 'migrations');

export async function migrate(db: Db): Promise<string[]> {
  await db.query(`
    CREATE TABLE IF NOT EXISTS schema_migrations (
      name text PRIMARY KEY,
      applied_at timestamptz NOT NULL DEFAULT now()
    )`);

  const files = (await readdir(MIGRATIONS_DIR)).filter((f) => f.endsWith('.sql')).sort();
  const applied = [];

  for (const file of files) {
    const ran = await withTransaction(db, async (tx) => {
      // Serialise concurrent migrators (e.g. parallel test workers).
      await tx.query('SELECT pg_advisory_xact_lock(7243001)');
      const { rowCount } = await tx.query('SELECT 1 FROM schema_migrations WHERE name = $1', [
        file,
      ]);
      if (rowCount) return false;

      await tx.query(await readFile(path.join(MIGRATIONS_DIR, file), 'utf8'));
      await tx.query('INSERT INTO schema_migrations (name) VALUES ($1)', [file]);
      return true;
    });
    if (ran) applied.push(file);
  }

  return applied;
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  const { config } = await import('../config.js');
  const db = createPool(config.DATABASE_URL, 1);
  try {
    const applied = await migrate(db);
    console.log(applied.length ? `Applied: ${applied.join(', ')}` : 'Schema is up to date');
  } finally {
    await db.end();
  }
}
