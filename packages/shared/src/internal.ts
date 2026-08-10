/**
 * Internal re-exports that break an import cycle between `enums.ts`, `money.ts` and
 * `conditions.ts`. Not part of the public surface.
 */
import type { PartyRole, ResolutionType } from './enums.js';

export { CONDITION_INERT, CONDITION_SATISFIED, CONDITION_SUPERSEDABLE } from './enums.js';

/** Duplicated from `money.ts` to keep `conditions.ts` free of the money import. */
export const LIABLE_PARTY_BY_TYPE_KEYS: Record<ResolutionType, PartyRole> = {
  cancellation: 'buyer',
  replacement: 'buyer',
  revision: 'seller',
  discount_refund: 'seller',
};
