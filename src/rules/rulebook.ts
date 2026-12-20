import { z } from 'zod';

// The rule book is trusted configuration, versioned and effective-dated, stored in
// helpdesk.business_rule and read by the backend. Every rule has a schema here, and a rule
// that is missing or malformed stops the request instead of being skipped: an unreadable
// cap must never become "no cap".
//
// Nothing in this file reads the question, the model output or any request argument. It
// describes what the rules are; engine.ts computes with them.

export const RULE_KEYS = [
  'leave.annual_entitlement',
  'leave.notice',
  'leave.types',
  'leave.approval',
  'leave.sick_certificate',
  'leave.carryover',
  'leave.max_days_per_request',
  'expense.submission_window',
  'expense.reimbursement_cap',
  'equipment.eligibility',
  'ticket.categories',
] as const;
export type RuleKey = (typeof RULE_KEYS)[number];

const isoDate = z.string().regex(/^\d{4}-\d{2}-\d{2}$/, 'expected YYYY-MM-DD');
const positiveInt = z.number().int().positive();

const schemas: Record<RuleKey, z.ZodTypeAny> = {
  'leave.annual_entitlement': z.object({ days: positiveInt }).strict(),
  'leave.notice': z.object({
    annualWorkingDays: positiveInt,
    sickRetrospectiveDays: z.number().int().min(0),
    unpaidWorkingDays: z.number().int().min(0),
  }).strict(),
  'leave.types': z.object({
    allowed: z.array(z.enum(['annual', 'sick', 'unpaid', 'compassionate'])).min(1),
    selfService: z.array(z.enum(['annual', 'sick', 'unpaid', 'compassionate'])),
  }).strict(),
  'leave.approval': z.object({
    managerApprovalAboveDays: positiveInt,
    directorApprovalAboveDays: positiveInt,
  }).strict(),
  'leave.sick_certificate': z.object({ afterConsecutiveDays: positiveInt }).strict(),
  'leave.carryover': z.object({ maxDays: positiveInt, expiresMonth: z.number().int().min(1).max(12), expiresDay: z.number().int().min(1).max(31) }).strict(),
  'leave.max_days_per_request': z.object({ days: positiveInt }).strict(),
  'expense.submission_window': z.object({ calendarDays: positiveInt }).strict(),
  'expense.reimbursement_cap': z.object({
    period: z.literal('calendar_year'),
    caps: z.record(z.enum(['home_internet', 'travel_local', 'equipment', 'meals', 'training']), z.number().int().positive()),
  }).strict(),
  'equipment.eligibility': z.object({
    laptopRefreshYears: positiveInt,
    newJoinerWindowDays: z.number().int().min(0),
    kinds: z.array(z.enum(['laptop', 'monitor', 'headset', 'keyboard'])).min(1),
    headsetRoles: z.array(z.enum(['employee', 'hr_admin', 'it_admin', 'auditor'])),
  }).strict(),
  'ticket.categories': z.object({
    allowed: z.array(z.enum(['access', 'hardware', 'software', 'security', 'other'])).min(1),
  }).strict(),
};

export type RuleValues = {
  'leave.annual_entitlement': { days: number };
  'leave.notice': { annualWorkingDays: number; sickRetrospectiveDays: number; unpaidWorkingDays: number };
  'leave.types': { allowed: string[]; selfService: string[] };
  'leave.approval': { managerApprovalAboveDays: number; directorApprovalAboveDays: number };
  'leave.sick_certificate': { afterConsecutiveDays: number };
  'leave.carryover': { maxDays: number; expiresMonth: number; expiresDay: number };
  'leave.max_days_per_request': { days: number };
  'expense.submission_window': { calendarDays: number };
  'expense.reimbursement_cap': { period: 'calendar_year'; caps: Record<string, number> };
  'equipment.eligibility': { laptopRefreshYears: number; newJoinerWindowDays: number; kinds: string[]; headsetRoles: string[] };
  'ticket.categories': { allowed: string[] };
};

export type RuleVersion<K extends RuleKey = RuleKey> = {
  key: K;
  version: number;
  value: RuleValues[K];
  effectiveFrom: string;
  effectiveTo: string | null;
};

export type RuleBook = {
  asOf: string;
  rules: { [K in RuleKey]: RuleVersion<K> };
};

export class RuleConfigurationError extends Error {
  constructor(message: string) { super(message); this.name = 'RuleConfigurationError'; }
}

/** One row as it comes back from helpdesk.business_rule. */
export type RuleRow = { key: string; version: number; value: unknown; effective_from: string; effective_to: string | null };

export const isRuleKey = (key: string): key is RuleKey => (RULE_KEYS as readonly string[]).includes(key);

/**
 * Builds a rule book from rows already filtered to one effective date. Every key must be
 * present exactly once; a duplicate or a missing key is a configuration error, not a
 * default. Unknown keys are ignored so a later phase can add rules without breaking this
 * one, but a known key with an invalid value fails loudly.
 */
export function buildRuleBook(rows: RuleRow[], asOf: string): RuleBook {
  const picked = new Map<string, RuleRow>();
  for (const row of rows) {
    if (!isRuleKey(row.key)) continue;
    if (picked.has(row.key)) throw new RuleConfigurationError(`duplicate rule ${row.key} for ${asOf}`);
    picked.set(row.key, row);
  }
  const rules = {} as RuleBook['rules'];
  for (const key of RULE_KEYS) {
    const row = picked.get(key);
    if (!row) throw new RuleConfigurationError(`rule ${key} has no version effective on ${asOf}`);
    const parsed = schemas[key].safeParse(row.value);
    if (!parsed.success) throw new RuleConfigurationError(`rule ${key} is malformed: ${parsed.error.issues.map(issue => issue.message).join('; ')}`);
    (rules as Record<string, RuleVersion>)[key] = {
      key, version: row.version, value: parsed.data as RuleValues[RuleKey],
      effectiveFrom: row.effective_from, effectiveTo: row.effective_to,
    };
  }
  return { asOf, rules };
}

export { isoDate };
