import { AppError, cleanText } from '@trustedpayer/shared';
import type { FastifyInstance } from 'fastify';
import { z } from 'zod';
import { prisma } from '../db.js';
import { env } from '../env.js';
import {
  REFRESH_COOKIE,
  SESSION_COOKIE,
  currentUser,
  hashPassword,
  hashToken,
  signAccessToken,
  signRefreshToken,
  verifyPassword,
} from '../plugins/auth.js';
import { ensureWallet } from '../services/wallet.service.js';
import { writeAudit } from '../services/audit.service.js';

const credentials = z.object({
  email: z.string().email(),
  password: z.string().min(8, 'Password must be at least 8 characters'),
});

const registration = credentials.extend({
  name: z.string().min(2),
  role: z.enum(['buyer', 'seller', 'integrator']).default('buyer'),
});

const cookieOptions = {
  httpOnly: true,
  sameSite: 'lax' as const,
  secure: env.COOKIE_SECURE,
  path: '/',
};

export async function authRoutes(app: FastifyInstance) {
  app.post('/auth/register', { config: { rateLimit: { max: env.AUTH_RATE_LIMIT_MAX, timeWindow: env.AUTH_RATE_LIMIT_WINDOW } } }, async (req, reply) => {
    const body = registration.parse(req.body);
    const email = body.email.toLowerCase().trim();
    const existing = await prisma.user.findUnique({ where: { email } });
    if (existing) throw new AppError('INVALID_STATUS_TRANSITION', undefined, 'An account with that email already exists.');

    const user = await prisma.user.create({
      data: {
        name: cleanText(body.name, 120),
        email,
        passwordHash: await hashPassword(body.password),
        role: body.role,
      },
    });
    await ensureWallet(prisma, user.id);
    await writeAudit(prisma, { actorRole: user.role, actorId: user.id, action: 'auth.registered', payload: { email } });
    return reply.status(201).send(await issueSession(reply, user));
  });

  app.post('/auth/login', { config: { rateLimit: { max: env.AUTH_RATE_LIMIT_MAX, timeWindow: env.AUTH_RATE_LIMIT_WINDOW } } }, async (req, reply) => {
    const body = credentials.parse(req.body);
    const user = await prisma.user.findUnique({ where: { email: body.email.toLowerCase().trim() } });
    // Same error either way: never disclose whether an address is registered.
    if (!user || !user.active || !(await verifyPassword(body.password, user.passwordHash))) {
      throw new AppError('INVALID_CREDENTIALS');
    }
    await writeAudit(prisma, { actorRole: user.role, actorId: user.id, action: 'auth.login', payload: {}, ip: req.ip });
    return issueSession(reply, user);
  });

  app.post('/auth/refresh', async (req, reply) => {
    const token =
      (req.cookies as Record<string, string | undefined>)?.[REFRESH_COOKIE] ??
      (req.body as { refreshToken?: string } | undefined)?.refreshToken;
    if (!token) throw new AppError('UNAUTHENTICATED');
    const row = await prisma.refreshToken.findUnique({ where: { tokenHash: hashToken(token) }, include: { user: true } });
    if (!row || row.revokedAt || row.expiresAt < new Date()) throw new AppError('TOKEN_EXPIRED');
    // Rotate: a refresh token is single-use, so a stolen one is detectable and short-lived.
    await prisma.refreshToken.update({ where: { id: row.id }, data: { revokedAt: new Date() } });
    return issueSession(reply, row.user);
  });

  app.post('/auth/logout', async (req, reply) => {
    const token = (req.cookies as Record<string, string | undefined>)?.[REFRESH_COOKIE];
    let revoked = true;
    if (token) {
      try {
        await prisma.refreshToken.updateMany({
          where: { tokenHash: hashToken(token) },
          data: { revokedAt: new Date() },
        });
      } catch (err) {
        // The cookies still get cleared, but the refresh token remains usable until it expires:
        // a security-relevant outcome that must never be reported as a clean sign-out.
        revoked = false;
        req.log.error({ err }, 'auth.logout_revoke_failed');
      }
    }
    reply.clearCookie(SESSION_COOKIE, cookieOptions).clearCookie(REFRESH_COOKIE, cookieOptions);
    return { ok: true, revoked };
  });

  app.get('/auth/me', { preHandler: [app.authenticate] }, async (req) => {
    const user = currentUser(req);
    const wallet = await ensureWallet(prisma, user.id);
    return {
      user,
      wallet: { balance: wallet.balance, locked: wallet.locked, available: wallet.balance - wallet.locked },
    };
  });
}

async function issueSession(reply: import('fastify').FastifyReply, user: { id: string; name: string; email: string; role: string; sandbox: boolean }) {
  const accessToken = signAccessToken(user);
  const refreshToken = signRefreshToken(user);
  await prisma.refreshToken.create({
    data: {
      userId: user.id,
      tokenHash: hashToken(refreshToken),
      expiresAt: new Date(Date.now() + 30 * 86_400_000),
    },
  });
  reply
    .setCookie(SESSION_COOKIE, accessToken, { ...cookieOptions, maxAge: 60 * 60 })
    .setCookie(REFRESH_COOKIE, refreshToken, { ...cookieOptions, maxAge: 30 * 86_400 });
  return {
    accessToken,
    refreshToken,
    user: { id: user.id, name: user.name, email: user.email, role: user.role, sandbox: user.sandbox },
  };
}
