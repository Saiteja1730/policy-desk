import { createHmac, timingSafeEqual } from 'node:crypto';
import { z } from 'zod';
import { roleSchema } from '../db/roles.js';

// The identity assertion is how the backend tells the MCP server who is calling.
//
// It exists because the MCP server must enforce authorization on its own, and it must not
// be able to learn the caller's identity from anything the caller controls. The assertion
// is minted by the backend from a validated session, signed with a secret that only the two
// processes hold, expires in under a minute, and is sent in the request `_meta` rather than
// in tool arguments - so no tool schema has an identity field for a prompt to fill in.
//
// The format is its own (sd1.<payload>.<signature>) rather than a JWT because there is no
// algorithm to negotiate: one prefix, one HMAC, no confusion.

const PREFIX = 'sd1';
const AUDIENCE = 'mcp';
const DEFAULT_TTL_SECONDS = 60;
const CLOCK_SKEW_SECONDS = 5;

const payloadSchema = z.object({
  aud: z.literal(AUDIENCE),
  sub: z.string().regex(/^E\d{3}$/),
  role: roleSchema,
  sid: z.string().min(16).max(128),
  iat: z.number().int(),
  exp: z.number().int(),
  jti: z.string().min(8).max(64),
}).strict();
export type AssertionPayload = z.infer<typeof payloadSchema>;

export class AssertionError extends Error {
  constructor(message: string) { super(message); this.name = 'AssertionError'; }
}

const sign = (data: string, secret: string): Buffer => createHmac('sha256', secret).update(data).digest();

export function mintAssertion(
  identity: { employeeId: string; role: AssertionPayload['role']; sessionId: string; jti: string },
  secret: string,
  ttlSeconds = DEFAULT_TTL_SECONDS,
  now = Date.now(),
): string {
  const iat = Math.floor(now / 1000);
  const payload: AssertionPayload = {
    aud: AUDIENCE, sub: identity.employeeId, role: identity.role, sid: identity.sessionId,
    iat, exp: iat + Math.min(Math.max(ttlSeconds, 1), 300), jti: identity.jti,
  };
  const body = `${PREFIX}.${Buffer.from(JSON.stringify(payload)).toString('base64url')}`;
  return `${body}.${sign(body, secret).toString('base64url')}`;
}

/** Throws AssertionError for anything it cannot fully verify. There is no partial trust. */
export function verifyAssertion(token: unknown, secret: string, now = Date.now()): AssertionPayload {
  if (typeof token !== 'string' || token.length < 32 || token.length > 2048) throw new AssertionError('missing identity assertion');
  const parts = token.split('.');
  if (parts.length !== 3 || parts[0] !== PREFIX) throw new AssertionError('malformed identity assertion');
  const [, rawPayload, rawSignature] = parts as [string, string, string];
  const expected = sign(`${PREFIX}.${rawPayload}`, secret);
  let provided: Buffer;
  try { provided = Buffer.from(rawSignature, 'base64url'); }
  catch { throw new AssertionError('malformed identity signature'); }
  if (provided.length !== expected.length || !timingSafeEqual(provided, expected)) {
    throw new AssertionError('identity assertion signature rejected');
  }
  let decoded: unknown;
  try { decoded = JSON.parse(Buffer.from(rawPayload, 'base64url').toString('utf8')); }
  catch { throw new AssertionError('malformed identity payload'); }
  const parsed = payloadSchema.safeParse(decoded);
  if (!parsed.success) throw new AssertionError('identity assertion claims rejected');
  const seconds = Math.floor(now / 1000);
  if (parsed.data.exp <= seconds - CLOCK_SKEW_SECONDS) throw new AssertionError('identity assertion expired');
  if (parsed.data.iat > seconds + CLOCK_SKEW_SECONDS) throw new AssertionError('identity assertion issued in the future');
  if (parsed.data.exp - parsed.data.iat > 300) throw new AssertionError('identity assertion lifetime too long');
  return parsed.data;
}
