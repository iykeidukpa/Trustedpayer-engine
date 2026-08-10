/**
 * `@trustedpayer/shared` — the single source of truth.
 *
 * The server enforces these rules; the web, admin, mobile and widget clients use the same
 * definitions to gate their UI. One definition, zero drift (master prompt Part 11).
 */

export * from './enums.js';
export * from './config.js';
export * from './money.js';
export * from './conditions.js';
export * from './errors.js';
export * from './strings.js';
export * from './types.js';
export * from './utils.js';
export * from './machines/index.js';
