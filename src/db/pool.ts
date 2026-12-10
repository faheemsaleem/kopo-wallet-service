import pg from 'pg';

// int8 and numeric come back as strings by default. Amounts are converted
// explicitly with toMinorUnits() so an overflow fails loudly instead of
// silently losing precision.
export function createPool(connectionString: string, max = 20): pg.Pool {
  return new pg.Pool({ connectionString, max });
}

export type Db = pg.Pool;
export type Tx = pg.PoolClient;
