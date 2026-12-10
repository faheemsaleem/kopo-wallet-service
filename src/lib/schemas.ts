import { z } from 'zod';

/** KOPO ID of a user. Owned by the identity service; opaque to us. */
export const userIdSchema = z.string().trim().min(1).max(64);
