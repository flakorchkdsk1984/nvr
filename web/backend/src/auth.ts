import { FastifyRequest, FastifyReply } from 'fastify';
import bcrypt from 'bcryptjs';
import jwt from 'jsonwebtoken';
import { config } from './config.js';
import { addLog } from './logger.js';

const COOKIE_NAME = 'nvr_token';

export async function verifyUserCredentials(username: string, pass: string): Promise<boolean> {
  if (username !== config.AUTH_USER) {
    return false;
  }
  return bcrypt.compare(pass, config.AUTH_PASS_HASH);
}

export function createToken(username: string): string {
  return jwt.sign({ user: username }, config.JWT_SECRET, { expiresIn: '7d' });
}

export function verifyToken(token: string): { user: string } | null {
  try {
    return jwt.verify(token, config.JWT_SECRET) as { user: string };
  } catch {
    return null;
  }
}

export async function requireAuth(req: FastifyRequest, reply: FastifyReply) {
  const cookieToken = req.cookies[COOKIE_NAME];
  let token = cookieToken;

  if (!token && req.headers.authorization?.startsWith('Bearer ')) {
    token = req.headers.authorization.substring(7);
  }

  if (!token) {
    reply.status(401).send({ error: 'Unauthorized: missing authentication token' });
    return;
  }

  const payload = verifyToken(token);
  if (!payload || payload.user !== config.AUTH_USER) {
    reply.status(401).send({ error: 'Unauthorized: invalid or expired session' });
    return;
  }

  // Attach user to request
  (req as any).user = payload.user;
}

export const AUTH_COOKIE_OPTS = {
  path: '/',
  httpOnly: true,
  secure: false, // Local LAN
  sameSite: 'lax' as const,
  maxAge: 7 * 24 * 3600, // 7 days in seconds
};

/**
 * Lightweight sliding-window rate limiter preHandler for sensitive endpoints.
 */
export function createRateLimiter(maxRequests: number = 120, windowMs: number = 60_000) {
  const hits = new Map<string, number[]>();

  return async function rateLimitPreHandler(req: FastifyRequest, reply: FastifyReply) {
    const key = req.ip || 'unknown';
    const now = Date.now();
    const windowStart = now - windowMs;

    const prev = hits.get(key) || [];
    const recent = prev.filter((t) => t > windowStart);

    if (recent.length >= maxRequests) {
      reply.status(429).send({ error: 'Too many requests, please slow down.' });
      return reply;
    }

    recent.push(now);
    hits.set(key, recent);
  };
}
