import { z } from 'zod';

try {
  process.loadEnvFile();
} catch {
  // No .env file; rely on the real environment.
}

const schema = z.object({
  NODE_ENV: z.enum(['development', 'test', 'production']).default('development'),
  PORT: z.coerce.number().int().positive().default(3000),
  DATABASE_URL: z.string().default('postgres://localhost:5432/wallet'),
  WEBHOOK_SECRET: z.string().min(16).default('whsec_test_8f2c1d4e6a'),
  WEBHOOK_POLL_INTERVAL_MS: z.coerce.number().int().positive().default(5_000),
  LOG_LEVEL: z.enum(['fatal', 'error', 'warn', 'info', 'debug', 'trace', 'silent']).default('info'),
});

export type Config = z.infer<typeof schema>;

export const config: Config = schema.parse(process.env);
