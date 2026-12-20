import type { Identity } from './db/roles.js';
import type { SessionRecord } from './auth/sessions.js';

declare global {
  namespace Express {
    interface Request {
      /** Correlation id for logs, audit rows and the X-Request-Id response header. */
      requestId: string;
      /** Present only after a session cookie verified and the session row was re-read. */
      auth?: { identity: Identity; session: SessionRecord };
    }
  }
}

export {};
