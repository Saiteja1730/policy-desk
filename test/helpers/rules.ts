import type { RuleRow } from '../../src/rules/rulebook.js';

// The same values db/003_phase3.sql seeds, as rows, so the rules engine can be tested as a
// pure function without a database. An integration test loads the real table and compares,
// so this fixture cannot drift away from what ships.

export function ruleRows(): RuleRow[] {
  return [
    { key: 'leave.annual_entitlement', version: 1, value: { days: 18 }, effective_from: '2026-01-01', effective_to: null },
    { key: 'leave.notice', version: 1, value: { annualWorkingDays: 5, sickRetrospectiveDays: 2, unpaidWorkingDays: 10 }, effective_from: '2026-01-01', effective_to: null },
    { key: 'leave.types', version: 1, value: { allowed: ['annual', 'sick', 'unpaid', 'compassionate'], selfService: ['annual', 'sick', 'unpaid', 'compassionate'] }, effective_from: '2026-01-01', effective_to: null },
    { key: 'leave.approval', version: 1, value: { managerApprovalAboveDays: 5, directorApprovalAboveDays: 10 }, effective_from: '2026-01-01', effective_to: null },
    { key: 'leave.sick_certificate', version: 1, value: { afterConsecutiveDays: 3 }, effective_from: '2026-01-01', effective_to: null },
    { key: 'leave.carryover', version: 1, value: { maxDays: 5, expiresMonth: 3, expiresDay: 31 }, effective_from: '2026-01-01', effective_to: null },
    { key: 'leave.max_days_per_request', version: 1, value: { days: 20 }, effective_from: '2026-01-01', effective_to: null },
    { key: 'expense.submission_window', version: 1, value: { calendarDays: 30 }, effective_from: '2026-01-01', effective_to: null },
    { key: 'expense.reimbursement_cap', version: 1, value: { period: 'calendar_year', caps: { home_internet: 15000, travel_local: 5000, equipment: 15000, meals: 2000, training: 25000 } }, effective_from: '2026-01-01', effective_to: '2027-01-01' },
    { key: 'equipment.eligibility', version: 1, value: { laptopRefreshYears: 3, newJoinerWindowDays: 30, kinds: ['laptop', 'monitor', 'headset', 'keyboard'], headsetRoles: ['employee', 'hr_admin', 'it_admin'] }, effective_from: '2026-01-01', effective_to: null },
    { key: 'ticket.categories', version: 1, value: { allowed: ['access', 'hardware', 'software', 'security', 'other'] }, effective_from: '2026-01-01', effective_to: null },
  ];
}

/** The 2027 version of the reimbursement cap, for effective-date tests. */
export function ruleRows2027(): RuleRow[] {
  return ruleRows()
    .filter(row => row.key !== 'expense.reimbursement_cap')
    .concat([{
      key: 'expense.reimbursement_cap', version: 2,
      value: { period: 'calendar_year', caps: { home_internet: 18000, travel_local: 6000, equipment: 18000, meals: 2500, training: 30000 } },
      effective_from: '2027-01-01', effective_to: null,
    }]);
}

export const iso = (value: string): Date => new Date(`${value}T00:00:00.000Z`);
