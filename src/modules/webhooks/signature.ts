import { createHmac, timingSafeEqual } from 'node:crypto';

export const SIGNATURE_HEADER = 'X-Provider-Signature';

/** Hex HMAC-SHA256 of the exact bytes the provider sent. */
export function sign(secret: string, rawBody: Buffer | string): string {
  return createHmac('sha256', secret).update(rawBody).digest('hex');
}

export function isValidSignature(
  secret: string,
  rawBody: Buffer,
  header: string | undefined,
): boolean {
  if (!header || !/^[0-9a-f]{64}$/i.test(header)) return false;

  const expected = Buffer.from(sign(secret, rawBody), 'hex');
  const received = Buffer.from(header, 'hex');
  return timingSafeEqual(expected, received);
}
