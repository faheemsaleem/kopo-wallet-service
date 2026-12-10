import { createApp } from './app.js';
import { config } from './config.js';
import { migrate } from './db/migrate.js';
import { createPool } from './db/pool.js';
import { logger } from './lib/logger.js';
import { WebhookProcessor } from './modules/webhooks/webhook-processor.js';

const db = createPool(config.DATABASE_URL);
await migrate(db);

const processor = new WebhookProcessor(db);
const app = createApp({
  db,
  webhookSecret: config.WEBHOOK_SECRET,
  onWebhookStored: () => processor.kick(),
});

const server = app.listen(config.PORT, () => {
  logger.info({ port: config.PORT }, 'wallet service listening');
});
processor.start(config.WEBHOOK_POLL_INTERVAL_MS);

async function shutdown(signal: string) {
  logger.info({ signal }, 'shutting down');
  server.close();
  await processor.stop();
  await db.end();
  process.exit(0);
}

process.once('SIGINT', () => void shutdown('SIGINT'));
process.once('SIGTERM', () => void shutdown('SIGTERM'));
