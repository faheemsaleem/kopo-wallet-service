import { z } from 'zod';
import { amountMinorSchema, currencySchema } from '../../lib/money.js';

// Made-up provider, modelled loosely on Paystack: our reference comes back on
// every event and refunds have their own id.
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

// all we need to store an event before acking it
export const eventEnvelopeSchema = z.object({
  id: z.string().min(1).max(255),
  type: z.string().min(1).max(100),
});
