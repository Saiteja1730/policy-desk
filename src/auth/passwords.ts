import { randomBytes, scrypt as scryptCallback, timingSafeEqual } from 'node:crypto';
import { promisify } from 'node:util';

// Password storage uses scrypt from the Node standard library: memory-hard, no native
// build step, and nothing to keep in sync in the container image.
//
// Parameters follow the current OWASP guidance for scrypt: N=2^15, r=8, p=1, 128-bit salt,
// 256-bit derived key. The encoded string carries its own parameters so a future increase
// can be applied on next login without a flag day.

type Params = { N: number; r: number; p: number };
const CURRENT: Params = { N: 32768, r: 8, p: 1 };
const SALT_BYTES = 16;
const KEY_BYTES = 32;
// scrypt needs roughly 128 * N * r bytes of memory (32 MiB here) plus working space.
const maxmem = 128 * CURRENT.N * CURRENT.r * 2;

const scrypt = promisify(scryptCallback) as (
  password: string | Buffer,
  salt: Buffer,
  keylen: number,
  options: { N: number; r: number; p: number; maxmem: number },
) => Promise<Buffer>;

export const MIN_PASSWORD_LENGTH = 12;

export function passwordPolicyIssues(password: string): string[] {
  const issues: string[] = [];
  if (password.length < MIN_PASSWORD_LENGTH) issues.push(`must be at least ${MIN_PASSWORD_LENGTH} characters`);
  if (password.length > 200) issues.push('must be at most 200 characters');
  if (!/\p{L}/u.test(password)) issues.push('must contain a letter');
  if (!/\p{N}/u.test(password)) issues.push('must contain a digit');
  if (/^\s|\s$/.test(password)) issues.push('must not start or end with whitespace');
  return issues;
}

export async function hashPassword(password: string): Promise<string> {
  const salt = randomBytes(SALT_BYTES);
  const derived = await scrypt(password.normalize('NFKC'), salt, KEY_BYTES, { ...CURRENT, maxmem });
  return `scrypt$${CURRENT.N}$${CURRENT.r}$${CURRENT.p}$${salt.toString('base64')}$${derived.toString('base64')}`;
}

/** Constant-time verification. Returns false for any malformed or unknown hash format. */
export async function verifyPassword(password: string, stored: string): Promise<boolean> {
  const parts = stored.split('$');
  if (parts.length !== 6 || parts[0] !== 'scrypt') return false;
  const N = Number(parts[1]);
  const r = Number(parts[2]);
  const p = Number(parts[3]);
  if (!Number.isInteger(N) || !Number.isInteger(r) || !Number.isInteger(p)) return false;
  if (N < 16384 || N > 1048576 || r < 1 || r > 32 || p < 1 || p > 16) return false;
  let salt: Buffer;
  let expected: Buffer;
  try {
    salt = Buffer.from(parts[4] ?? '', 'base64');
    expected = Buffer.from(parts[5] ?? '', 'base64');
  } catch { return false; }
  if (salt.length < 8 || expected.length < 16) return false;
  const derived = await scrypt(password.normalize('NFKC'), salt, expected.length, { N, r, p, maxmem: 128 * N * r * 2 });
  return derived.length === expected.length && timingSafeEqual(derived, expected);
}

/** True when a stored hash was produced with weaker parameters than the current policy. */
export function needsRehash(stored: string): boolean {
  const parts = stored.split('$');
  if (parts.length !== 6 || parts[0] !== 'scrypt') return true;
  return Number(parts[1]) < CURRENT.N || Number(parts[2]) < CURRENT.r;
}
