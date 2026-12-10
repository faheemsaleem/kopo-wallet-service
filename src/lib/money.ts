import { z } from 'zod';

export const CURRENCIES = ['NGN', 'USD'] as const;
export type Currency = (typeof CURRENCIES)[number];

export const currencySchema = z.enum(CURRENCIES);

/** A strictly positive amount in minor units (kobo, cents). */
export const amountMinorSchema = z
  .number()
  .int('amountMinor must be an integer number of minor units')
  .positive()
  .max(Number.MAX_SAFE_INTEGER);

/** Converts a pg int8/numeric string into a JS number, refusing to lose precision. */
export function toMinorUnits(value: string | number | bigint): number {
  const n = Number(value);
  if (!Number.isSafeInteger(n)) {
    throw new RangeError(`Amount ${value} is outside the safe integer range`);
  }
  return n;
}
