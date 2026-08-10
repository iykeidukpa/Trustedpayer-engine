import { expect, test } from '@playwright/test';
import {
  complementFeeShare,
  dependencyOptionsFor,
  durationToHours,
  feeSplitValid,
  nextRowDefaultOwner,
} from '@trustedpayer/shared';

/**
 * Pure-function regressions that Part 10 pins without needing the live server.
 * R6 fee split, R9 duration input, R14 dependency options.
 */
test.describe('Shared unit regressions (R6 / R9 / R14)', () => {
  test('R6 — fee 50,000; buyer 15,000 auto-fills seller 35,000 and validates', () => {
    const fee = 50_000;
    const buyer = 15_000;
    const seller = complementFeeShare(fee, buyer);
    expect(seller).toBe(35_000);
    expect(feeSplitValid(fee, buyer, seller)).toBe(true);
    expect(feeSplitValid(fee, 10_000, 10_000)).toBe(false);
  });

  test('R9 — structured duration stores correct absolute hours', () => {
    expect(durationToHours(3, 'Hours')).toBe(3);
    expect(durationToHours(2, 'Days')).toBe(48);
    expect(durationToHours(1, 'Weeks')).toBe(168);
    expect(durationToHours(0, 'Hours')).toBe(1); // floor of 1
  });

  test('R14 — Depends On lists only earlier tasks; owners alternate', () => {
    const rows = [{ task: 'Task A return item' }, { task: 'Task B dispatch replacement' }, { task: 'Task C inspect' }];
    // Options for index 2 (third sequencer row) include r0/r1 for earlier rows, never later.
    const opts = dependencyOptionsFor(2, 'Primary return the goods', rows);
    const values = opts.map((o) => o.value);
    expect(values).toContain('chain');
    expect(values).toContain('now');
    expect(values).toContain('t1');
    expect(values).toContain('r0');
    expect(values).toContain('r1');
    expect(values).not.toContain('r2');

    // Options for index 0 have no rN references to later/self.
    const first = dependencyOptionsFor(0, 'Primary', rows).map((o) => o.value);
    expect(first.some((v) => /^r\d+$/.test(String(v)))).toBe(false);

    expect(nextRowDefaultOwner([{ owner: 'buyer' }])).toBe('seller');
    expect(nextRowDefaultOwner([{ owner: 'buyer' }, { owner: 'seller' }])).toBe('buyer');
  });
});
