import { z } from 'zod';
import { amountMinorSchema, currencySchema } from '../../lib/money.js';

/**
 * Shape of the events our (made-up) payment provider sends. Kept close to what
 * Paystack/Flutterwave do: our reference comes back on every event, and
 * refunds carry their own id so partial refunds can be told apart.
 */
const envelope = {
  id: z.string().min(1),
  createdAt: z.iso.datetime({ offset: true }),
};

export const providerEventSchema = z.discriminatedUnion('type', [
  z.object({
    ...envelope,
    type: z.literal('charge.succeeded'),
    data: z.object({
      reference: z.string().min(1),
      amountMinor: amountMinorSchema,
      currency: currencySchema,
    }),
  }),
  z.object({
    ...envelope,
    type: z.literal('charge.failed'),
    data: z.object({
      reference: z.string().min(1),
      reason: z.string().optional(),
    }),
  }),
  z.object({
    ...envelope,
    type: z.literal('charge.refunded'),
    data: z.object({
      reference: z.string().min(1),
      refundId: z.string().min(1),
      amountMinor: amountMinorSchema,
      currency: currencySchema,
    }),
  }),
]);

export type ProviderEvent = z.infer<typeof providerEventSchema>;

/** The bare minimum we need to store an event before acknowledging it. */
export const eventEnvelopeSchema = z.object({
  id: z.string().min(1).max(255),
  type: z.string().min(1).max(100),
});
