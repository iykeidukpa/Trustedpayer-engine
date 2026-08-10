import crypto from 'node:crypto';
import bcrypt from 'bcryptjs';
import type { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify';
import fp from 'fastify-plugin';
import jwt from 'jsonwebtoken';
import { AppError, isAppError, type Role } from '@trustedpayer/shared';
import { prisma } from '../db.js';
import { env } from '../env.js';

export interface AuthUser {
  id: string;
  name: string;
  email: string;
  role: Role;
  sandbox: boolean;
}

export interface ApiKeyContext {
  id: string;
  integratorName: string;
  scopes: string[];
  sandbox: boolean;
  ownerId: string | null;
}

declare module 'fastify' {
  interface FastifyRequest {
    user?: AuthUser;
    apiKey?: ApiKeyContext;
  }
  interface FastifyInstance {
    authenticate: (req: FastifyRequest, reply: FastifyReply) => Promise<void>;
    authenticateAdmin: (req: FastifyRequest, reply: FastifyReply) => Promise<void>;
    authenticateApiKey: (req: FastifyRequest, reply: FastifyReply) => Promise<void>;
    /** Session cookie or bearer token — whichever the caller presented. */
    optionalAuth: (req: FastifyRequest, reply: FastifyReply) => Promise<void>;
  }
}

export const SESSION_COOKIE = 'tp_session';
export const REFRESH_COOKIE = 'tp_refresh';

export const hashPassword = (plain: string): Promise<string> => bcrypt.hash(plain, env.BCRYPT_ROUNDS);
export const verifyPassword = (plain: string, hash: string): Promise<boolean> => bcrypt.compare(plain, hash);

export const signAccessToken = (user: { id: string; role: string }): string =>
  jwt.sign({ sub: user.id, role: user.role }, env.JWT_ACCESS_SECRET, {
    expiresIn: env.ACCESS_TOKEN_TTL as jwt.SignOptions['expiresIn'],
  });

export const signRefreshToken = (user: { id: string }): string =>
  jwt.sign({ sub: user.id, kind: 'refresh' }, env.JWT_REFRESH_SECRET, {
    expiresIn: env.REFRESH_TOKEN_TTL as jwt.SignOptions['expiresIn'],
  });

export const hashToken = (token: string): string => crypto.createHash('sha256').update(token).digest('hex');

/** `tp_live_<prefix>_<secret>` — only the hash of the secret half is stored. */
export function generateApiKey(sandbox: boolean): { plain: string; prefix: string; hash: string } {
  const prefix = crypto.randomBytes(6).toString('hex');
  const secret = crypto.randomBytes(24).toString('hex');
  const plain = `tp_${sandbox ? 'test' : 'live'}_${prefix}_${secret}`;
  return { plain, prefix, hash: hashToken(secret) };
}

async function resolveBearer(token: string): Promise<AuthUser> {
  let payload: jwt.JwtPayload;
  try {
    payload = jwt.verify(token, env.JWT_ACCESS_SECRET) as jwt.JwtPayload;
  } catch (err) {
    throw new AppError((err as Error).name === 'TokenExpiredError' ? 'TOKEN_EXPIRED' : 'UNAUTHENTICATED');
  }
  const user = await prisma.user.findUnique({ where: { id: String(payload.sub) } });
  if (!user || !user.active) throw new AppError('UNAUTHENTICATED');
  return { id: user.id, name: user.name, email: user.email, role: user.role as Role, sandbox: user.sandbox };
}

function tokenFrom(req: FastifyRequest): string | null {
  const header = req.headers.authorization;
  if (header?.startsWith('Bearer ')) return header.slice(7);
  const cookie = (req.cookies as Record<string, string | undefined>)?.[SESSION_COOKIE];
  return cookie ?? null;
}

/**
 * Hybrid auth: JWT bearer tokens for the API, mobile and SDK; an httpOnly cookie carrying the same
 * token for the browser apps so no token is ever exposed to page scripts.
 */
export const authPlugin = fp(async (app: FastifyInstance) => {
  app.decorateRequest('user', undefined);
  app.decorateRequest('apiKey', undefined);

  app.decorate('authenticate', async (req: FastifyRequest) => {
    const token = tokenFrom(req);
    if (!token) throw new AppError('UNAUTHENTICATED');
    req.user = await resolveBearer(token);
  });

  app.decorate('optionalAuth', async (req: FastifyRequest) => {
    const token = tokenFrom(req);
    if (!token) return;
    try {
      req.user = await resolveBearer(token);
    } catch (err) {
      // A rejected token legitimately means "treat this caller as anonymous". Anything else (the
      // database being unreachable, for example) must not be laundered into an anonymous request:
      // that would silently downgrade the response instead of reporting the failure.
      if (!isAppError(err)) throw err;
      req.log.debug({ code: err.code }, 'auth.optional_rejected');
      req.user = undefined;
    }
  });

  app.decorate('authenticateAdmin', async (req: FastifyRequest) => {
    const token = tokenFrom(req);
    if (!token) throw new AppError('UNAUTHENTICATED');
    req.user = await resolveBearer(token);
    if (req.user.role !== 'admin' && req.user.role !== 'superadmin') throw new AppError('ADMIN_ONLY');
  });

  app.decorate('authenticateApiKey', async (req: FastifyRequest) => {
    const raw = (req.headers['x-api-key'] as string | undefined) ?? null;
    if (!raw) throw new AppError('UNAUTHENTICATED', undefined, 'Provide your API key in the x-api-key header.');
    const parts = raw.split('_');
    const prefix = parts[2];
    const secret = parts.slice(3).join('_');
    if (!prefix || !secret) throw new AppError('UNAUTHENTICATED', undefined, 'Malformed API key.');
    const key = await prisma.apiKey.findUnique({ where: { prefix } });
    if (!key || key.revokedAt || key.keyHash !== hashToken(secret)) throw new AppError('UNAUTHENTICATED');
    req.apiKey = {
      id: key.id,
      integratorName: key.integratorName,
      scopes: key.scopes,
      sandbox: key.sandbox,
      ownerId: key.ownerId,
    };
    await prisma.apiKey.update({ where: { id: key.id }, data: { lastUsedAt: new Date() } });
  });
});

export function requireScope(req: FastifyRequest, scope: string): void {
  if (!req.apiKey) throw new AppError('UNAUTHENTICATED');
  if (!req.apiKey.scopes.includes(scope) && !req.apiKey.scopes.includes('*')) {
    throw new AppError('API_KEY_SCOPE', { required: scope, granted: req.apiKey.scopes });
  }
}

export function currentUser(req: FastifyRequest): AuthUser {
  if (!req.user) throw new AppError('UNAUTHENTICATED');
  return req.user;
}

export const isAdmin = (user: AuthUser): boolean => user.role === 'admin' || user.role === 'superadmin';
