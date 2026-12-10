import express, { Router } from 'express';
import type { Db } from '../../db/pool.js';
import { AppError } from '../../lib/errors.js';
import { eventEnvelopeSchema } from './provider-events.js';
import { isValidSignature, SIGNATURE_HEADER } from './signature.js';
import { storeEvent } from './webhook-inbox.js';

interface WebhookDeps {
  db: Db;
  secret: string;
  onEventStored: () => void;
}

/**
 * Verify, store, acknowledge. Nothing slow happens before the 200: one HMAC
 * and one INSERT. Processing is done by WebhookProcessor.
 */
export function webhooksRouter({ db, secret, onEventStored }: WebhookDeps): Router {
  const router = Router();

  // The signature covers the exact bytes sent, so we must see the raw body
  // before any JSON parsing or re-serialising touches it.
  router.post('/provider', express.raw({ type: '*/*', limit: '64kb' }), async (req, res) => {
    const rawBody: Buffer = Buffer.isBuffer(req.body) ? req.body : Buffer.alloc(0);

    if (!isValidSignature(secret, rawBody, req.get(SIGNATURE_HEADER))) {
      throw new AppError(401, 'INVALID_SIGNATURE', 'Webhook signature verification failed');
    }

    let payload: unknown;
    try {
      payload = JSON.parse(rawBody.toString('utf8'));
    } catch {
      throw new AppError(400, 'VALIDATION_ERROR', 'Webhook body is not valid JSON');
    }

    const envelope = eventEnvelopeSchema.safeParse(payload);
    if (!envelope.success) {
      throw new AppError(400, 'VALIDATION_ERROR', 'Webhook body must have an id and a type');
    }

    const stored = await storeEvent(db, {
      providerEventId: envelope.data.id,
      type: envelope.data.type,
      payload,
    });
    if (stored) onEventStored();

    // Duplicates also get a 200, otherwise the provider keeps retrying them.
    res.status(200).json({ received: true, duplicate: !stored });
  });

  return router;
}
