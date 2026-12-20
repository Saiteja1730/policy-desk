// Cookie helpers. No dependency: the subset of RFC 6265 needed here is small, and the
// attributes that matter for session safety are then explicit at the call site.

export const SESSION_COOKIE = 'sd_session';
export const CSRF_COOKIE = 'sd_csrf';

export type CookieOptions = {
  maxAgeSeconds: number;
  httpOnly: boolean;
  secure: boolean;
  sameSite: 'Strict' | 'Lax';
  path?: string;
};

export function parseCookies(header: string | undefined): Map<string, string> {
  const cookies = new Map<string, string>();
  if (!header) return cookies;
  for (const part of header.split(';')) {
    const index = part.indexOf('=');
    if (index < 1) continue;
    const name = part.slice(0, index).trim();
    const value = part.slice(index + 1).trim();
    if (!name || cookies.has(name)) continue;
    try { cookies.set(name, decodeURIComponent(value)); } catch { cookies.set(name, value); }
  }
  return cookies;
}

export function serialiseCookie(name: string, value: string, options: CookieOptions): string {
  const parts = [
    `${name}=${encodeURIComponent(value)}`,
    `Path=${options.path ?? '/'}`,
    `Max-Age=${Math.max(0, Math.floor(options.maxAgeSeconds))}`,
    `SameSite=${options.sameSite}`,
  ];
  if (options.httpOnly) parts.push('HttpOnly');
  if (options.secure) parts.push('Secure');
  return parts.join('; ');
}

export function sessionSetCookies(input: { sid: string; csrfToken: string; maxAgeSeconds: number; secure: boolean }): string[] {
  return [
    // The session token is unreadable to JavaScript and not sent on cross-site requests.
    serialiseCookie(SESSION_COOKIE, input.sid, { maxAgeSeconds: input.maxAgeSeconds, httpOnly: true, secure: input.secure, sameSite: 'Strict' }),
    // The CSRF token must be readable by the page so it can be echoed in a header. It is
    // useless on its own: the server compares it against the session row, not the cookie.
    serialiseCookie(CSRF_COOKIE, input.csrfToken, { maxAgeSeconds: input.maxAgeSeconds, httpOnly: false, secure: input.secure, sameSite: 'Strict' }),
  ];
}

export function sessionClearCookies(secure: boolean): string[] {
  return [SESSION_COOKIE, CSRF_COOKIE].map(name =>
    serialiseCookie(name, '', { maxAgeSeconds: 0, httpOnly: name === SESSION_COOKIE, secure, sameSite: 'Strict' }));
}
