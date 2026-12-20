# Authentication and authorization

Identity is provisioned, not self-registered: the organisation assigns an account, and the
caller never claims one. There is no sign-up route, and adding one would be a security
decision rather than a feature.

## Sign-in

```mermaid
sequenceDiagram
  autonumber
  participant B as Browser
  participant A as App
  participant D as PostgreSQL (helpdesk_auth)

  B->>A: POST /api/auth/login {username, password}
  A->>A: rate limit by account+address, then by address
  A->>D: auth.resolve_credential(username)
  D-->>A: employee id, scrypt hash, failed attempts, lock state
  alt locked
    A-->>B: 429, Retry-After
  else unknown user
    A->>A: verify against a dummy hash so the timing matches
    A-->>B: 401 "Username or password is incorrect."
  else bad password
    A->>D: increment failed attempts, maybe lock
    A-->>B: 401 (the same message)
  else correct
    A->>D: reset attempts, create session row (stores SHA-256 of the sid)
    A->>A: sign HS256 JWT {sub, sid, role, jti}
    A-->>B: Set-Cookie sd_session (HttpOnly, SameSite=Strict) + sd_csrf (readable)
  end
```

What is deliberate:

- **One message for every failure mode.** The response never says whether the username exists.
- **A dummy hash for unknown users**, so a missing account costs the same as a wrong password.
- **scrypt with per-hash parameters** (N=2^15, r=8) and rehash-on-login when the stored
  parameters are weaker than current policy.
- **The session row stores a hash of the id.** A database dump cannot be replayed as a session.
- **The token carries only `sid`.** Employee id and role are re-read from the session row on
  every request, so a role change or a suspension takes effect immediately.
- **CSRF is a double submit bound to the session row.** The header token must hash to the value
  stored on the session, not merely match a cookie an attacker could set.

## Authorization

Four roles, and each door checks one:

| Role | Doors | Notes |
| --- | --- | --- |
| `employee` | own records, chat, actions | The default |
| `hr_admin` | `/api/admin/employees`, `/api/admin/leave`, policy administration for HR and payroll documents | Sees `hr_only` policy sections |
| `it_admin` | `/api/it/tickets`, policy administration for IT and security documents | Sees `it_only` sections |
| `auditor` | `/api/audit/recent`, the trace and security dashboards | Read-only everywhere; refused on all three write tools |

Denials are audited with the route, the required role and the actual role. The auditor is
deliberately limited to `internal` retrieval: auditing means reading the audit trail, not
reading HR case notes.

```mermaid
flowchart LR
  R[Request] --> AU[authenticate<br/>session cookie → identity]
  AU --> RB{route requires a role?}
  RB -->|no| H[handler]
  RB -->|yes| CH{role allowed?}
  CH -->|no| D[403 + audit denial]
  CH -->|yes| H
  H --> Q{reads a record?}
  Q -->|yes| MCP[MCP tool: assertion + catalogue check]
  MCP --> RLS[PostgreSQL: RLS policy]
  Q -->|no| OUT[answer]
```

Three independent checks stand between a request and another employee's row: the route's role
check, the tool service's permission list, and the database's RLS policy. Each has its own
test, and `test/db-isolation.test.ts` runs every assertion as one of the four application
roles rather than as the owner.

## Sessions

| Property | Value |
| --- | --- |
| Idle expiry | 30 minutes (configurable) |
| Absolute expiry | 8 hours (configurable) |
| Revocation | on logout, and on any suspicion (a failed token verification clears the cookie) |
| Storage | server-side row, keyed by SHA-256 of the session id |
| Cookie | `HttpOnly`, `SameSite=Strict`, `Secure` when not development |

## Rate limits

| Scope | Limit | Why |
| --- | --- | --- |
| Login, per account+address | 5 per 15 minutes | The tight one |
| Login, per address | 50 per 15 minutes | A flood guard, not a lockout: a shared office address must not lock out a team |
| Chat and actions, per session | `API_RATE_LIMIT_PER_MINUTE` (60) | One client cannot starve the rest |
| Policy upload | same limiter | A large upload is expensive to parse and index |

The Phase 1 audit found the original rate limit was one global counter for the whole process.
That is fixed: every limit is keyed.

## What is not here

No OAuth, no SSO, no MFA, no password reset flow, no self-registration. Those are real
requirements for a production deployment and are listed in `docs/limitations.md` rather than
implied by a login screen.
