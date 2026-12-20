import { createHmac, timingSafeEqual } from 'node:crypto';
import { z } from 'zod';
import { roleSchema } from '../db/roles.js';

// A deliberately small HS256 JWT implementation on node:crypto.
//
// Why not a library: the token format here is three fields and one signature, and every
// decision that matters (which algorithm is accepted, what the audience is, how clock skew
// is treated) is safer when it is explicit and tested. The verifier accepts exactly one
// algorithm and rejects everything else, which removes the alg-confusion class entirely.

export const SESSION_ISSUER = 'securedesk';
export const SESSION_AUDIENCE = 'securedesk-web';

const claimsSchema = z.object({
  iss: z.literal(SESSION_ISSUER),
  aud: z.literal(SESSION_AUDIENCE),
  sub: z.string().regex(/^E\d{3}$/),
  sid: z.string().min(16).max(128),
  role: roleSchema,
  iat: z.number().int(),
  exp: z.number().int(),
  jti: z.string().min(8).max(64),
}).strict();
export type SessionClaims = z.infer<typeof claimsSchema>;

export class TokenError extends Error {
  constructor(message: string) { super(message); this.name = 'TokenError'; }
}

const b64url = (value: Buffer | string): string => Buffer.from(value).toString('base64url');
const mac = (data: string, secret: string): Buffer => createHmac('sha256', secret).update(data).digest();

const header = b64url(JSON.stringify({ alg: 'HS256', typ: 'JWT' }));

export function signSessionToken(
  input: { sub: string; sid: string; role: SessionClaims['role']; jti: string },
  secret: string,
  ttlSeconds: number,
  now = Date.now(),
): { token: string; expiresAt: Date } {
  const iat = Math.floor(now / 1000);
  const exp = iat + ttlSeconds;
  const payload: SessionClaims = { iss: SESSION_ISSUER, aud: SESSION_AUDIENCE, ...input, iat, exp };
  const body = `${header}.${b64url(JSON.stringify(payload))}`;
  return { token: `${body}.${mac(body, secret).toString('base64url')}`, expiresAt: new Date(exp * 1000) };
}

/** Throws TokenError on any malformed, tampered, expired or wrongly-scoped token. */
export function verifySessionToken(token: string, secret: string, now = Date.now()): SessionClaims {
  const parts = token.split('.');
  if (parts.length !== 3) throw new TokenError('malformed token');
  const [rawHeader, rawPayload, rawSignature] = parts as [string, string, string];

  let parsedHeader: unknown;
  try { parsedHeader = JSON.parse(Buffer.from(rawHeader, 'base64url').toString('utf8')); }
  catch { throw new TokenError('malformed header'); }
  const alg = (parsedHeader as { alg?: unknown } | null)?.alg;
  const typ = (parsedHeader as { typ?: unknown } | null)?.typ;
  // Exactly one algorithm. `none`, HS384/512 and RS256 are all refused before any crypto.
  if (alg !== 'HS256' || typ !== 'JWT') throw new TokenError('unsupported token algorithm');

  const expected = mac(`${rawHeader}.${rawPayload}`, secret);
  let provided: Buffer;
  try { provided = Buffer.from(rawSignature, 'base64url'); }
  catch { throw new TokenError('malformed signature'); }
  if (provided.length !== expected.length || !timingSafeEqual(provided, expected)) {
    throw new TokenError('bad signature');
  }

  let payload: unknown;
  try { payload = JSON.parse(Buffer.from(rawPayload, 'base64url').toString('utf8')); }
  catch { throw new TokenError('malformed payload'); }
  const parsed = claimsSchema.safeParse(payload);
  if (!parsed.success) throw new TokenError('unexpected claims');
  const claims = parsed.data;

  const seconds = Math.floor(now / 1000);
  if (claims.exp <= seconds) throw new TokenError('token expired');
  if (claims.iat > seconds + 60) throw new TokenError('token issued in the future');
  if (claims.exp - claims.iat > 60 * 60 * 24 * 2) throw new TokenError('token lifetime too long');
  return claims;
}
