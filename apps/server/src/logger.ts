import pino from 'pino';
import { env } from './env.js';

/**
 * Root logger for code that runs outside a request (boot, shutdown, scheduler ticks, background
 * services). Request-scoped code should keep using `req.log` so lines carry the request id.
 */
export const logger = pino({
  level: env.LOG_LEVEL,
  redact: ['req.headers.authorization', 'req.headers.cookie', 'req.headers["x-api-key"]'],
});
