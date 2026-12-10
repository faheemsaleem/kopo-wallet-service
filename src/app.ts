import express, { type Express } from 'express';
import type { Db } from './db/pool.js';
import { errorHandler } from './http/error-handler.js';
import { AppError } from './lib/errors.js';
import { topupsRouter } from './modules/topups/topups.routes.js';
import { transfersRouter } from './modules/transfers/transfers.routes.js';
import { walletsRouter } from './modules/wallets/wallets.routes.js';
import { webhooksRouter } from './modules/webhooks/webhooks.routes.js';

export interface AppDeps {
  db: Db;
  webhookSecret: string;
  /** Called after a new webhook event lands in the inbox. */
  onWebhookStored?: () => void;
}

export function createApp({ db, webhookSecret, onWebhookStored = () => {} }: AppDeps): Express {
  const app = express();
  app.disable('x-powered-by');

  // Mounted before express.json(): webhook signatures are checked against the raw body.
  app.use(
    '/webhooks',
    webhooksRouter({ db, secret: webhookSecret, onEventStored: onWebhookStored }),
  );

  app.use(express.json({ limit: '32kb' }));

  app.get('/health', async (_req, res) => {
    await db.query('SELECT 1');
    res.json({ status: 'ok' });
  });

  app.use('/wallets', walletsRouter(db));
  app.use('/transfers', transfersRouter(db));
  app.use('/topups', topupsRouter(db));

  app.use((req, _res) => {
    throw new AppError(404, 'NOT_FOUND', `No route for ${req.method} ${req.path}`);
  });
  app.use(errorHandler);

  return app;
}
