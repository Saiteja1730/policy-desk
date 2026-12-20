import test from 'node:test';
import assert from 'node:assert/strict';
import { createHmac } from 'node:crypto';
import { hashPassword, MIN_PASSWORD_LENGTH, needsRehash, passwordPolicyIssues, verifyPassword } from '../src/auth/passwords.js';
import { SESSION_AUDIENCE, signSessionToken, TokenError, verifySessionToken } from '../src/auth/jwt.js';
import { AssertionError, mintAssertion, verifyAssertion } from '../src/auth/assertion.js';
import { csrfMatches, hashToken } from '../src/auth/sessions.js';
import { lockoutMinutes, SlidingWindowLimiter } from '../src/auth/rate-limit.js';
import { parseCookies, serialiseCookie, sessionSetCookies } from '../src/auth/cookies.js';
import { identitySchema } from '../src/db/roles.js';

const SECRET = 'unit-test-secret-0123456789abcdef0123456789';

test('passwords hash with a unique salt and verify in constant time', async () => {
  const first = await hashPassword('Correct-Horse-2026');
  const second = await hashPassword('Correct-Horse-2026');
  assert.notEqual(first, second, 'two hashes of the same password must differ (unique salt)');
  assert.match(first, /^scrypt\$32768\$8\$1\$[^$]+\$[^$]+$/);
  assert.equal(await verifyPassword('Correct-Horse-2026', first), true);
  assert.equal(await verifyPassword('correct-horse-2026', first), false);
  assert.equal(await verifyPassword('Correct-Horse-2026', second), true);
  assert.equal(needsRehash(first), false);
});

test('password verification rejects malformed and downgraded hashes instead of throwing', async () => {
  for (const bad of ['', 'plaintext', 'scrypt$1$2$3$4', 'bcrypt$32768$8$1$aaaa$bbbb', 'scrypt$1024$8$1$YWJjZGVmZ2hpamts$YWJjZGVmZ2hpamts']) {
    assert.equal(await verifyPassword('anything', bad), false, `should reject ${bad}`);
  }
  assert.equal(needsRehash('scrypt$16384$8$1$YWJjZGVmZ2hpamts$aGFzaGhhc2hoYXNoaGFzaGhhc2hoYXNo'), true);
});

test('the password policy is enforced by code, not by documentation', () => {
  assert.ok(passwordPolicyIssues('short1').length >= 1);
  assert.deepEqual(passwordPolicyIssues('SecureDesk#2026'), []);
  assert.ok(passwordPolicyIssues('alllettersonly').some(issue => issue.includes('digit')));
  assert.ok(passwordPolicyIssues('1'.repeat(MIN_PASSWORD_LENGTH)).some(issue => issue.includes('letter')));
});

test('session tokens round-trip and refuse every tampering attempt', () => {
  const signed = signSessionToken({ sub: 'E102', sid: 'session-id-0123456789', role: 'employee', jti: 'jti-0123456789' }, SECRET, 3600);
  const claims = verifySessionToken(signed.token, SECRET);
  assert.equal(claims.sub, 'E102');
  assert.equal(claims.aud, SESSION_AUDIENCE);

  const [header, payload, signature] = signed.token.split('.') as [string, string, string];

  // Payload swapped for a different employee, original signature kept.
  const forgedPayload = Buffer.from(JSON.stringify({ ...claims, sub: 'E103' })).toString('base64url');
  assert.throws(() => verifySessionToken(`${header}.${forgedPayload}.${signature}`, SECRET), TokenError);

  // Signature byte flipped.
  const flipped = `${signature.slice(0, -2)}${signature.endsWith('AA') ? 'BB' : 'AA'}`;
  assert.throws(() => verifySessionToken(`${header}.${payload}.${flipped}`, SECRET), TokenError);

  // Different signing key.
  assert.throws(() => verifySessionToken(signed.token, `${SECRET}-other`), TokenError);

  // alg=none, the classic confusion attack.
  const noneHeader = Buffer.from(JSON.stringify({ alg: 'none', typ: 'JWT' })).toString('base64url');
  assert.throws(() => verifySessionToken(`${noneHeader}.${payload}.`, SECRET), TokenError);

  // Wrong audience, correctly signed: rejected by claim validation, not by luck.
  const badAudience = { iss: 'securedesk', aud: 'somewhere-else', sub: 'E102', sid: 'session-id-0123456789', role: 'employee', iat: Math.floor(Date.now() / 1000), exp: Math.floor(Date.now() / 1000) + 3600, jti: 'jti-0123456789' };
  const body = `${Buffer.from(JSON.stringify({ alg: 'HS256', typ: 'JWT' })).toString('base64url')}.${Buffer.from(JSON.stringify(badAudience)).toString('base64url')}`;
  const mac = createHmac('sha256', SECRET).update(body).digest('base64url');
  assert.throws(() => verifySessionToken(`${body}.${mac}`, SECRET), TokenError);
});

test('expired and future-dated session tokens are refused', () => {
  const past = Date.now() - 7_200_000;
  const expired = signSessionToken({ sub: 'E102', sid: 'session-id-0123456789', role: 'employee', jti: 'jti-0123456789' }, SECRET, 3600, past);
  assert.throws(() => verifySessionToken(expired.token, SECRET), /expired/);

  const future = signSessionToken({ sub: 'E102', sid: 'session-id-0123456789', role: 'employee', jti: 'jti-0123456789' }, SECRET, 3600, Date.now() + 3_600_000);
  assert.throws(() => verifySessionToken(future.token, SECRET), /future/);
});

test('MCP identity assertions are signed, scoped and short-lived', () => {
  const identity = { employeeId: 'E102', role: 'employee' as const, sessionId: 'session-id-0123456789', jti: 'jti-0123456789' };
  const token = mintAssertion(identity, SECRET, 60);
  const claims = verifyAssertion(token, SECRET);
  assert.equal(claims.sub, 'E102');
  assert.equal(claims.aud, 'mcp');
  assert.ok(claims.exp - claims.iat <= 60);

  // Any claim change invalidates the signature.
  const [prefix, payload, signature] = token.split('.') as [string, string, string];
  const swapped = Buffer.from(JSON.stringify({ ...claims, sub: 'E103' })).toString('base64url');
  assert.throws(() => verifyAssertion(`${prefix}.${swapped}.${signature}`, SECRET), AssertionError);

  // Wrong secret, wrong prefix, expired, missing and absurdly long-lived.
  assert.throws(() => verifyAssertion(token, `${SECRET}-other`), AssertionError);
  assert.throws(() => verifyAssertion(`sd2.${payload}.${signature}`, SECRET), AssertionError);
  assert.throws(() => verifyAssertion(mintAssertion(identity, SECRET, 60, Date.now() - 600_000), SECRET), AssertionError);
  assert.throws(() => verifyAssertion(undefined, SECRET), AssertionError);
  assert.throws(() => verifyAssertion({ sub: 'E102' }, SECRET), AssertionError);
});

test('a crafted identity object is rejected before it can reach the database', () => {
  for (const bad of [
    { employeeId: 'E102; DROP TABLE helpdesk.employee', role: 'employee', sessionId: 'session-id-0123456789' },
    { employeeId: "E102' OR '1'='1", role: 'employee', sessionId: 'session-id-0123456789' },
    { employeeId: 'e102', role: 'employee', sessionId: 'session-id-0123456789' },
    { employeeId: 'E102', role: 'superuser', sessionId: 'session-id-0123456789' },
    { employeeId: 'E102', role: 'employee', sessionId: 'short' },
  ]) {
    assert.equal(identitySchema.safeParse(bad).success, false, `should reject ${JSON.stringify(bad)}`);
  }
});

test('the login limiter blocks one key without affecting another', () => {
  const limiter = new SlidingWindowLimiter({ limit: 3, windowMs: 60_000 });
  for (let attempt = 0; attempt < 3; attempt++) assert.equal(limiter.consume('1.2.3.4|rohan.mehta').allowed, true);
  const blocked = limiter.consume('1.2.3.4|rohan.mehta');
  assert.equal(blocked.allowed, false);
  assert.ok(blocked.retryAfterSeconds >= 1);
  assert.equal(limiter.consume('1.2.3.4|amara.rao').allowed, true);
  limiter.reset('1.2.3.4|rohan.mehta');
  assert.equal(limiter.consume('1.2.3.4|rohan.mehta').allowed, true);
});

test('lockout grows with repeated failures and is capped', () => {
  assert.equal(lockoutMinutes(1, 5), 0);
  assert.equal(lockoutMinutes(5, 5), 5);
  assert.equal(lockoutMinutes(6, 5), 10);
  assert.equal(lockoutMinutes(50, 5), 60);
});

test('session cookies carry the attributes that matter', () => {
  const [session, csrf] = sessionSetCookies({ sid: 'sid-value', csrfToken: 'csrf-value', maxAgeSeconds: 3600, secure: true });
  assert.match(session!, /HttpOnly/);
  assert.match(session!, /SameSite=Strict/);
  assert.match(session!, /Secure/);
  assert.doesNotMatch(csrf!, /HttpOnly/, 'the CSRF cookie must be readable by the page');
  assert.equal(serialiseCookie('a', 'b c', { maxAgeSeconds: 0, httpOnly: true, secure: false, sameSite: 'Strict' }), 'a=b%20c; Path=/; Max-Age=0; SameSite=Strict; HttpOnly');
  const parsed = parseCookies('sd_session=abc; sd_csrf=def; broken; =x');
  assert.equal(parsed.get('sd_session'), 'abc');
  assert.equal(parsed.get('sd_csrf'), 'def');
  assert.equal(parsed.size, 2);
});

test('CSRF tokens are compared against the stored hash, not against themselves', () => {
  const token = 'csrf-token-0123456789abcdef';
  const stored = hashToken(token);
  assert.equal(csrfMatches(token, stored), true);
  assert.equal(csrfMatches(`${token}x`, stored), false);
  assert.equal(csrfMatches('', stored), false);
  assert.equal(csrfMatches('short', stored), false);
});
