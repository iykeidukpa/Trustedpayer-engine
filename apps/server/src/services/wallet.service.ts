import { AppError, type LienType, type PartyRole } from '@trustedpayer/shared';
import { prisma, type Db } from '../db.js';

/**
 * Fund separation (v177/v178). A wallet has a total `balance` and a `locked` portion immobilised
 * by escrow or liens; every fee, lien and penalty may only draw on `balance - locked`. This is the
 * rule the v220 engine stated in copy ("locked escrow funds untouched") but never enforced.
 */
export async function ensureWallet(db: Db, userId: string) {
  return db.walletAccount.upsert({ where: { userId }, create: { userId }, update: {} });
}

export const availableOf = (w: { balance: number; locked: number }): number => w.balance - w.locked;

export interface PostingInput {
  userId: string;
  type: string;
  amount: number;
  memo: string;
  disputeId?: string | null;
}

export async function credit(db: Db, input: PostingInput) {
  const wallet = await ensureWallet(db, input.userId);
  await db.walletAccount.update({
    where: { id: wallet.id },
    data: { balance: { increment: input.amount } },
  });
  await db.ledgerEntry.create({
    data: {
      walletId: wallet.id,
      disputeId: input.disputeId ?? null,
      type: input.type,
      direction: 'credit',
      amount: input.amount,
      memo: input.memo,
    },
  });
}

export async function debit(db: Db, input: PostingInput) {
  const wallet = await ensureWallet(db, input.userId);
  if (availableOf(wallet) < input.amount) {
    throw new AppError('INSUFFICIENT_FUNDS', {
      required: input.amount,
      available: availableOf(wallet),
      memo: input.memo,
    });
  }
  await db.walletAccount.update({
    where: { id: wallet.id },
    data: { balance: { decrement: input.amount } },
  });
  await db.ledgerEntry.create({
    data: {
      walletId: wallet.id,
      disputeId: input.disputeId ?? null,
      type: input.type,
      direction: 'debit',
      amount: input.amount,
      memo: input.memo,
    },
  });
}

/**
 * Claws back a credit the platform should not have made (premature-release reversal, v181).
 * Unlike `debit` this bypasses the availability check — the money was ours to begin with, and a
 * party who has already spent it goes negative rather than the platform absorbing the loss.
 */
export async function recoverCredit(db: Db, input: PostingInput) {
  const wallet = await ensureWallet(db, input.userId);
  await db.walletAccount.update({
    where: { id: wallet.id },
    data: { balance: { decrement: input.amount } },
  });
  await db.ledgerEntry.create({
    data: {
      walletId: wallet.id,
      disputeId: input.disputeId ?? null,
      type: input.type,
      direction: 'debit',
      amount: input.amount,
      memo: input.memo,
    },
  });
}

/**
 * Places a hold rather than taking the money. Tier-2 fees are liens precisely because the admin
 * later decides how much is captured as a penalty and how much goes back (source line 4890).
 */
export async function placeLien(
  db: Db,
  input: { disputeId: string; userId: string; role: PartyRole; type: LienType; amount: number },
) {
  const wallet = await ensureWallet(db, input.userId);
  if (availableOf(wallet) < input.amount) {
    throw new AppError('INSUFFICIENT_FUNDS', {
      required: input.amount,
      available: availableOf(wallet),
      memo: `${input.type} lien`,
    });
  }
  await db.walletAccount.update({ where: { id: wallet.id }, data: { locked: { increment: input.amount } } });
  return db.lien.create({
    data: {
      disputeId: input.disputeId,
      userId: input.userId,
      role: input.role,
      type: input.type,
      amount: input.amount,
      status: 'held',
    },
  });
}

/**
 * Splits a held lien into a captured penalty and a refund. `captured + refunded` must equal the
 * lien; the caller validates the admin's allocation before getting here.
 */
export async function settleLien(db: Db, lienId: string, captured: number) {
  const lien = await db.lien.findUniqueOrThrow({ where: { id: lienId } });
  if (lien.status !== 'held') return lien;
  const capture = Math.max(0, Math.min(lien.amount, Math.round(captured)));
  const refund = lien.amount - capture;
  const wallet = await ensureWallet(db, lien.userId);

  await db.walletAccount.update({
    where: { id: wallet.id },
    data: { locked: { decrement: lien.amount }, ...(capture > 0 ? { balance: { decrement: capture } } : {}) },
  });
  if (capture > 0) {
    await db.ledgerEntry.create({
      data: {
        walletId: wallet.id,
        disputeId: lien.disputeId,
        type: `${lien.type}_capture`,
        direction: 'debit',
        amount: capture,
        memo: `${lien.type} captured as penalty`,
      },
    });
  }
  if (refund > 0) {
    // Not a balance movement — the money never left the wallet, the hold did.
    await db.ledgerEntry.create({
      data: {
        walletId: wallet.id,
        disputeId: lien.disputeId,
        type: `${lien.type}_refund`,
        direction: 'credit',
        amount: refund,
        memo: `${lien.type} hold released — returned to available balance`,
      },
    });
  }
  return db.lien.update({
    where: { id: lienId },
    data: {
      status: capture === lien.amount ? 'captured' : capture === 0 ? 'refunded' : 'partially_captured',
      capturedAmount: capture,
      refundedAmount: refund,
      settledAt: new Date(),
    },
  });
}

/** Releases a hold without capturing anything (dispute closed with no penalty). */
export const releaseLien = (db: Db, lienId: string) => settleLien(db, lienId, 0);

export async function walletView(userId: string, db: Db = prisma) {
  const wallet = await ensureWallet(db, userId);
  const entries = await db.ledgerEntry.findMany({
    where: { walletId: wallet.id },
    orderBy: { createdAt: 'desc' },
    take: 100,
  });
  return {
    userId,
    balance: wallet.balance,
    locked: wallet.locked,
    available: availableOf(wallet),
    entries: entries.map((e) => ({
      id: e.id,
      type: e.type,
      amount: e.amount,
      direction: e.direction as 'credit' | 'debit',
      disputeId: e.disputeId,
      memo: e.memo,
      createdAt: e.createdAt.toISOString(),
    })),
  };
}
