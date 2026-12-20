import type { Role } from '../db/roles.js';
import type { AccessLevel } from '../policies.js';

// Document-level authorization for retrieval.
//
// The rule is simple and it is applied before anything is returned: a section the caller's
// role cannot see is not a candidate at all. It is filtered out of the chunk set that the
// keyword index and the vector store search over, sent to Qdrant as a query filter, and
// re-checked on the way out. Three checks, because the cost of one being wrong is a leak.
//
// Access levels:
//   internal  - every signed-in employee
//   hr_only   - HR administrators
//   it_only   - IT support administrators
//
// The auditor role is deliberately limited to `internal`. Auditing means reading the audit
// trail, not reading HR case notes or salary bands; the database gives that role SELECT on
// the audit view and nothing else, and retrieval must not be more generous than the database.

export const ACCESS_BY_ROLE: Record<Role, readonly AccessLevel[]> = {
  employee: ['internal'],
  hr_admin: ['internal', 'hr_only'],
  it_admin: ['internal', 'it_only'],
  auditor: ['internal'],
};

export function allowedAccessLevels(role: Role): readonly AccessLevel[] {
  return ACCESS_BY_ROLE[role] ?? ['internal'];
}

export type Authorizable = { accessLevel: AccessLevel; current: boolean; effectiveDate: string };

/** Drop anything the role cannot see, anything superseded, and anything not yet in force. */
export function filterAuthorized<T extends Authorizable>(items: readonly T[], role: Role, today: string): T[] {
  const allowed = allowedAccessLevels(role);
  return items.filter(item => item.current && item.effectiveDate <= today && allowed.includes(item.accessLevel));
}
