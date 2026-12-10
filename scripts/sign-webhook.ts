/**
 * Prints the signature header for a webhook body, for poking the service with curl.
 *
 *   npm run --silent sign-webhook -- '{"id":"evt_1",...}'
 */
import { config } from '../src/config.js';
import { sign } from '../src/modules/webhooks/signature.js';

const body = process.argv[2];
if (!body) {
  console.error("Usage: npm run --silent sign-webhook -- '<json body>'");
  process.exit(2);
}

console.log(sign(config.WEBHOOK_SECRET, body));
