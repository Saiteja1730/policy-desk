import { randomUUID } from 'node:crypto';
import type { NextFunction, Request, RequestHandler, Response } from 'express';
import type { Pool } from 'pg';
import type { Config } from '../config.js';
import { identitySchema, type Role } from '../db/roles.js';
import { verifySessionToken } from './jwt.js';
import { CSRF_COOKIE, SESSION_COOKIE, parseCookies, sessionClearCookies } from './cookies.js';
import { csrfMatches, loadSession, touchSession } from './sessions.js';

// Middleware order matters and is asserted by tests:
//   requestContext -> securityHeaders -> sameOriginOnly -> authenticate -> requireAuth
//   -> requireCsrf -> requireRole -> handler
// Identity is attached by `authenticate` and by nothing else.

export function requestContext(): RequestHandler {
  return (req, res, next) => {
    const header = req.get('x-request-id');
    req.requestId = header && /^[A-Za-z0-9_-]{8,64}$/.test(header) ? header : randomUUID();
    res.setHeader('X-Request-Id', req.requestId);
    next();
  };
}

export function securityHeaders(): RequestHandler {
  return (_req, res, next) => {
    res.set({
      'Content-Security-Policy': "default-src 'none'; script-src 'self'; style-src 'self'; img-src 'self'; connect-src 'self'; media-src 'self' data:; frame-ancestors 'none'; base-uri 'none'; form-action 'self'",
      'X-Content-Type-Options': 'nosniff',
      'Referrer-Policy': 'no-referrer',
      'Cache-Control': 'no-store',
      'Permissions-Policy': 'microphone=(self)',
      'Cross-Origin-Opener-Policy': 'same-origin',
      'X-Frame-Options': 'DENY',
    });
    next();
  };
}

/**
 * Same-origin deployment guard. It is not a substitute for CSRF protection: it stops a
 * browser on another origin from driving this instance, and `requireCsrf` handles the
 * request-forgery case that survives that check.
 *
 * Local development binds to loopback, so loopback names are always accepted. A deployed
 * instance is reached at a public host instead and names it in ALLOWED_HOSTS; nothing else
 * is accepted, so the guard keeps the same shape in both places. When the browser sends an
 * Origin header it must still be the origin of the Host being requested.
 */
export function sameOriginOnly(config: Pick<Config, 'allowedHosts'>): RequestHandler {
  const allowed = new Set(config.allowedHosts);
  return (req, res, next) => {
    const host = (req.get('host') ?? '').toLowerCase();
    const origin = req.get('origin');
    const localHost = /^(?:127\.0\.0\.1|localhost|\[::1\])(?::\d{1,5})?$/.test(host);
    if ((!localHost && !allowed.has(host)) || (origin && origin !== `http://${host}` && origin !== `https://${host}`)) {
      res.status(403).json({ error: 'This service accepts same-origin requests from an allowed host only.' });
      return;
    }
    next();
  };
}

const clientIp = (req: Request): string | null => {
  const address = req.socket.remoteAddress ?? '';
  const normalised = address.replace(/^::ffff:/, '');
  return /^[0-9a-f.:]{3,45}$/i.test(normalised) ? normalised : null;
};

/**
 * Verifies the session cookie and re-reads the session row. Failure is silent: the request
 * continues unauthenticated and the route decides whether that is a 401 or a redirect.
 *
 * Nothing about the caller's identity is taken from the token except the session id. The
 * employee id and role come from the database row, so a token minted before a role change
 * or a suspension cannot keep its old privileges.
 */
export function authenticate(authPool: Pool, config: Config): RequestHandler {
  return (req, res, next) => {
    const sid = parseCookies(req.get('cookie'))?.get(SESSION_COOKIE);
    if (!sid) { next(); return; }
    let claims;
    try {
      claims = verifySessionToken(sid, config.sessionSecret);
    } catch {
      for (const cookie of sessionClearCookies(config.cookieSecure)) res.append('Set-Cookie', cookie);
      next();
      return;
    }
    void (async () => {
      try {
        const session = await loadSession(authPool, claims.sid, config.sessionIdleMinutes);
        if (!session) {
          for (const cookie of sessionClearCookies(config.cookieSecure)) res.append('Set-Cookie', cookie);
          return;
        }
        const identity = identitySchema.parse({ employeeId: session.employee_id, role: session.role, sessionId: claims.sid });
        req.auth = { identity, session };
        // Sliding expiry is a side effect of a valid request, not a reason to delay it.
        void touchSession(authPool, claims.sid, config.sessionIdleMinutes).catch(() => undefined);
      } catch {
        // A database blip must not authenticate anyone.
      } finally {
        next();
      }
    })();
  };
}

export function requireAuth(): RequestHandler {
  return (req, res, next) => {
    if (req.auth) { next(); return; }
    // The same envelope as every other error: a sentence, a stable code and the correlation
    // id, so a client can branch and a support engineer can find the request.
    res.status(401).json({ error: 'Sign in to continue.', code: 'unauthenticated', requestId: req.requestId });
  };
}

/** For HTML routes: send the browser to the sign-in page instead of returning JSON. */
export function requirePageAuth(): RequestHandler {
  return (req, res, next) => {
    if (req.auth) { next(); return; }
    res.redirect(302, '/login.html');
  };
}

/**
 * Double-submit CSRF check with a server-side binding. The header token must hash to the
 * value stored on the session row; comparing against the cookie alone would let an
 * attacker who can set cookies forge both halves.
 */
export function requireCsrf(): RequestHandler {
  return (req, res, next) => {
    if (!req.auth) { next(); return; }
    if (!['POST', 'PUT', 'PATCH', 'DELETE'].includes(req.method)) { next(); return; }
    const header = req.get('x-csrf-token') ?? '';
    const cookie = parseCookies(req.get('cookie'))?.get(CSRF_COOKIE) ?? '';
    if (!header || header !== cookie || !csrfMatches(header, req.auth.session.csrf_hash)) {
      res.status(403).json({ error: 'The request could not be verified. Reload the page and try again.' });
      return;
    }
    next();
  };
}

export function requireRole(...roles: Role[]): RequestHandler {
  return (req, res, next) => {
    if (!req.auth) { res.status(401).json({ error: 'Sign in to continue.' }); return; }
    if (!roles.includes(req.auth.identity.role)) {
      res.status(403).json({ error: 'Your role does not allow this action.' });
      return;
    }
    next();
  };
}

export const requestIp = clientIp;

/** Per-key limiter middleware with a JSON 429 and a Retry-After header. */
export function rateLimit(limiter: { consume(key: string): { allowed: boolean; retryAfterSeconds: number } }, keyFor: (req: Request) => string): RequestHandler {
  return (req, res, next) => {
    const result = limiter.consume(keyFor(req));
    if (result.allowed) { next(); return; }
    res.setHeader('Retry-After', String(result.retryAfterSeconds));
    res.status(429).json({ error: 'Too many requests. Try again shortly.' });
  };
}

export function notFoundJson(): RequestHandler {
  return (_req: Request, res: Response, _next: NextFunction) => {
    res.status(404).json({ error: 'Not found.' });
  };
}
