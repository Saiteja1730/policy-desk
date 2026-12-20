import { createHmac, timingSafeEqual } from 'node:crypto';
import { z } from 'zod';
import { roleSchema } from '../db/roles.js';

// The confirmation token.
//
// The backend mints one of these only after the signed-in user has confirmed a specific
// prepared action, and it is the only thing that lets a write tool run. It binds:
//
//   sub    the authenticated employee,
//   tool   the tool being called,
//   digest the operation digest of the validated arguments,
//   idem   the idempotency key that will make a retry a no-op,
//   act    the prepared action id the user confirmed,
//   nonce  a single-use value, recorded by the tool service when it executes,
//   exp    a short expiry, measured in seconds.
//
// The format is its own ('sdc1.<payload>.<signature>') with one HMAC algorithm, so there is
// no algorithm to negotiate and no header to confuse. The prefix differs from the identity
// assertion's ('sd1') so a token from one purpose can never be accepted as the other.

const PREFIX = 'sdc1';
const DEFAULT_TTL_SECONDS = 120;
const CLOCK_SKEW_SECONDS = 5;
const MIN_SECRET = 32;

const claimsSchema = z.object({
  sub: z.string().regex(/^E\d{3}$/),
  tool: z.string().min(3).max(64),
  digest: z.string().regex(/^[0-9a-f]{64}$/),
  idem: z.string().min(8).max(80),
  act: z.uuid(),
  nonce: z.string().min(16).max(64),
  iat: z.number().int(),
  exp: z.number().int(),
}).strict();

export type ConfirmationClaims = z.infer<typeof claimsSchema>;

export class ConfirmationError extends Error {
  constructor(readonly code: 'confirmation_required' | 'confirmation_invalid' | 'confirmation_expired', message: string) {
    super(message);
    this.name = 'ConfirmationError';
  }
}

const sign = (data: string, secret: string): Buffer => createHmac('sha256', secret).update(data).digest();

export function mintConfirmation(
  claims: Omit<ConfirmationClaims, 'iat' | 'exp'>,
  secret: string,
  ttlSeconds = DEFAULT_TTL_SECONDS,
  now = Date.now(),
): string {
  if (secret.length < MIN_SECRET) throw new Error('confirmation secret is too short');
  const iat = Math.floor(now / 1000);
  const payload: ConfirmationClaims = { ...claims, iat, exp: iat + Math.min(Math.max(ttlSeconds, 1), 300) };
  const body = `${PREFIX}.${Buffer.from(JSON.stringify(payload)).toString('base64url')}`;
  return `${body}.${sign(body, secret).toString('base64url')}`;
}

/** Verifies signature, shape and expiry. Binding to a specific operation is the caller's job. */
export function verifyConfirmation(token: unknown, secret: string, now = Date.now()): ConfirmationClaims {
  if (typeof token !== 'string' || token.length < 40 || token.length > 4096) {
    throw new ConfirmationError('confirmation_required', 'this tool requires a user confirmation');
  }
  const parts = token.split('.');
  if (parts.length !== 3 || parts[0] !== PREFIX) throw new ConfirmationError('confirmation_invalid', 'malformed confirmation token');
  const [, rawPayload, rawSignature] = parts as [string, string, string];
  const expected = sign(`${PREFIX}.${rawPayload}`, secret);
  let provided: Buffer;
  try { provided = Buffer.from(rawSignature, 'base64url'); }
  catch { throw new ConfirmationError('confirmation_invalid', 'malformed confirmation signature'); }
  if (provided.length !== expected.length || !timingSafeEqual(provided, expected)) {
    throw new ConfirmationError('confirmation_invalid', 'confirmation signature rejected');
  }
  let decoded: unknown;
  try { decoded = JSON.parse(Buffer.from(rawPayload, 'base64url').toString('utf8')); }
  catch { throw new ConfirmationError('confirmation_invalid', 'malformed confirmation payload'); }
  const parsed = claimsSchema.safeParse(decoded);
  if (!parsed.success) throw new ConfirmationError('confirmation_invalid', 'confirmation claims rejected');
  const seconds = Math.floor(now / 1000);
  if (parsed.data.exp <= seconds - CLOCK_SKEW_SECONDS) throw new ConfirmationError('confirmation_expired', 'confirmation expired');
  if (parsed.data.iat > seconds + CLOCK_SKEW_SECONDS) throw new ConfirmationError('confirmation_invalid', 'confirmation issued in the future');
  return parsed.data;
}

/**
 * Checks that a valid token was issued for exactly this call: same employee, same tool,
 * same operation digest. Returns the claims so the caller can take the idempotency key.
 */
export function bindConfirmation(
  token: unknown,
  secret: string,
  expected: { employeeId: string; tool: string; digest: string },
  now = Date.now(),
): ConfirmationClaims {
  const claims = verifyConfirmation(token, secret, now);
  if (claims.sub !== expected.employeeId) throw new ConfirmationError('confirmation_invalid', 'confirmation was issued for another employee');
  if (claims.tool !== expected.tool) throw new ConfirmationError('confirmation_invalid', 'confirmation was issued for another tool');
  if (claims.digest !== expected.digest) throw new ConfirmationError('confirmation_invalid', 'confirmation was issued for different arguments');
  return claims;
}

export { roleSchema };
