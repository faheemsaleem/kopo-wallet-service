import { createPool } from '../../src/db/pool.js';
import { migrate } from '../../src/db/migrate.js';

export default async function setup() {
  const url = process.env.TEST_DATABASE_URL ?? 'postgres://localhost:5432/wallet_test';
  const db = createPool(url, 1);
  try {
    await migrate(db);
  } finally {
    await db.end();
  }
}
