import { addYears, calendarDays, toIsoDate, workingDaysBetween } from './calendar.js';
import type { RuleBook, RuleVersion } from './rulebook.js';

// The deterministic rules engine.
//
// Every function here is pure: same rule book plus same inputs gives the same answer, with
// no model, no network and no clock of its own (the caller passes `today`). The answers are
// what the assistant is allowed to say about a rule, and what the write path is checked
// against. When a request and a rule disagree, the rule wins and the caller is told which
// rule, which version and which date - so the refusal is explainable rather than a mystery.

export type Violation = { code: string; message: string; details?: Record<string, string | number> };
export type Requirement = { code: string; message: string };

export type Evaluation = {
  allowed: boolean;
  violations: Violation[];
  requirements: Requirement[];
  rule: { key: string; version: number; effectiveFrom: string };
};

const ruleRef = (rule: RuleVersion) => ({ key: rule.key, version: rule.version, effectiveFrom: rule.effectiveFrom });

// ---------------------------------------------------------------------------
// Leave
// ---------------------------------------------------------------------------
export type LeaveType = 'annual' | 'sick' | 'unpaid' | 'compassionate';

export type LeaveRequestInput = {
  leaveType: LeaveType;
  start: Date;
  end: Date;
  today: Date;
  /** Computed by the caller from the dates and the holiday calendar, never supplied by a user. */
  workingDays: number;
  annualDaysLeft: number;
  holidays: ReadonlySet<string>;
};

export type LeaveEvaluation = Evaluation & {
  computed: {
    workingDays: number;
    noticeWorkingDays: number;
    annualDaysLeft: number;
    annualDaysAfter: number;
    maxDaysPerRequest: number;
    requiresManagerApproval: boolean;
    requiresDirectorApproval: boolean;
    requiresMedicalCertificate: boolean;
    maxCarryoverDays: number;
  };
};

export function evaluateLeaveRequest(book: RuleBook, input: LeaveRequestInput): LeaveEvaluation {
  const types = book.rules['leave.types'];
  const notice = book.rules['leave.notice'];
  const approval = book.rules['leave.approval'];
  const certificate = book.rules['leave.sick_certificate'];
  const carryover = book.rules['leave.carryover'];
  const maxPerRequest = book.rules['leave.max_days_per_request'];

  const violations: Violation[] = [];
  const requirements: Requirement[] = [];

  const noticeWorkingDays = workingDaysBetween(input.today, input.start, input.holidays);
  const workingDays = Math.max(0, Math.trunc(input.workingDays));

  if (!types.value.allowed.includes(input.leaveType)) {
    violations.push({ code: 'leave_type_not_allowed', message: `Leave type "${input.leaveType}" is not offered.`, details: { allowed: types.value.allowed.join(',') } });
  }
  if (workingDays < 1) {
    violations.push({ code: 'no_working_days', message: 'That range contains no working days.', details: { start: toIsoDate(input.start), end: toIsoDate(input.end) } });
  }
  if (workingDays > maxPerRequest.value.days) {
    violations.push({
      code: 'exceeds_max_per_request',
      message: `A single request may cover at most ${maxPerRequest.value.days} working days.`,
      details: { requested: workingDays, maximum: maxPerRequest.value.days, rule: `${maxPerRequest.key} v${maxPerRequest.version}` },
    });
  }

  // Backdating: planned leave cannot start in the past; sick leave may be logged shortly
  // after the fact, which is how sick leave actually gets recorded.
  const daysInPast = -calendarDays(input.today, input.start);
  const retrospective = input.leaveType === 'sick' ? notice.value.sickRetrospectiveDays : 0;
  if (daysInPast > retrospective) {
    violations.push({
      code: 'backdated_request',
      message: input.leaveType === 'sick'
        ? `Sick leave can be logged up to ${retrospective} days after the fact.`
        : 'Leave cannot start in the past.',
      details: { daysInPast, allowedRetrospectiveDays: retrospective, rule: `${notice.key} v${notice.version}` },
    });
  }

  // Notice period: annual leave needs the published lead time; unpaid leave needs its own.
  const requiredNotice = input.leaveType === 'annual' ? notice.value.annualWorkingDays
    : input.leaveType === 'unpaid' ? notice.value.unpaidWorkingDays : 0;
  if (requiredNotice > 0 && noticeWorkingDays < requiredNotice) {
    violations.push({
      code: 'insufficient_notice',
      message: `${input.leaveType} leave needs at least ${requiredNotice} working days of notice.`,
      details: { requiredNoticeWorkingDays: requiredNotice, noticeWorkingDays, rule: `${notice.key} v${notice.version}` },
    });
  }

  // Balance: only annual leave draws on the annual balance, and the check uses the balance
  // read in the same request, not a number the caller supplied.
  if (input.leaveType === 'annual' && workingDays > input.annualDaysLeft) {
    violations.push({
      code: 'insufficient_balance',
      message: `You have ${input.annualDaysLeft} annual working days left, and this request is for ${workingDays}.`,
      details: { requested: workingDays, available: input.annualDaysLeft },
    });
  }

  if (input.leaveType === 'sick' && workingDays > certificate.value.afterConsecutiveDays) {
    requirements.push({
      code: 'medical_certificate',
      message: `A medical certificate is required after ${certificate.value.afterConsecutiveDays} consecutive working days of sick leave.`,
    });
  }

  const requiresManagerApproval = workingDays > approval.value.managerApprovalAboveDays;
  const requiresDirectorApproval = workingDays > approval.value.directorApprovalAboveDays;
  if (requiresManagerApproval) {
    requirements.push({
      code: 'manager_approval',
      message: `Your manager must approve requests longer than ${approval.value.managerApprovalAboveDays} working days.`,
    });
  }
  if (requiresDirectorApproval) {
    requirements.push({
      code: 'director_approval',
      message: `Requests longer than ${approval.value.directorApprovalAboveDays} working days also need director approval.`,
    });
  }

  return {
    allowed: violations.length === 0,
    violations,
    requirements,
    rule: ruleRef(notice),
    computed: {
      workingDays,
      noticeWorkingDays,
      annualDaysLeft: input.annualDaysLeft,
      annualDaysAfter: input.leaveType === 'annual' ? input.annualDaysLeft - workingDays : input.annualDaysLeft,
      maxDaysPerRequest: maxPerRequest.value.days,
      requiresManagerApproval,
      requiresDirectorApproval,
      requiresMedicalCertificate: input.leaveType === 'sick' && workingDays > certificate.value.afterConsecutiveDays,
      maxCarryoverDays: carryover.value.maxDays,
    },
  };
}

// ---------------------------------------------------------------------------
// Reimbursement caps
// ---------------------------------------------------------------------------
export type ExpenseCategory = 'home_internet' | 'travel_local' | 'equipment' | 'meals' | 'training';

export type ReimbursementInput = { category: string; amount: number; submittedOn?: Date | null; today: Date };

export type ReimbursementEvaluation = Evaluation & {
  computed: {
    category: string;
    claimed: number;
    cap: number;
    approved: number;
    excess: number;
    period: string;
    submissionWindowDays: number;
    submittedDaysAgo: number | null;
  };
};

const MAX_CLAIM = 10_000_000;

export function evaluateReimbursement(book: RuleBook, input: ReimbursementInput): ReimbursementEvaluation {
  const capRule = book.rules['expense.reimbursement_cap'];
  const windowRule = book.rules['expense.submission_window'];
  const violations: Violation[] = [];
  const requirements: Requirement[] = [];

  const claimed = Number.isFinite(input.amount) ? Math.trunc(input.amount) : 0;
  const cap = capRule.value.caps[input.category] ?? 0;
  const categoryKnown = Object.prototype.hasOwnProperty.call(capRule.value.caps, input.category);

  if (!categoryKnown) {
    violations.push({ code: 'unknown_category', message: `"${input.category}" is not a reimbursable category.`, details: { allowed: Object.keys(capRule.value.caps).join(',') } });
  }
  if (!Number.isFinite(input.amount) || !Number.isInteger(input.amount) || input.amount <= 0 || input.amount > MAX_CLAIM) {
    violations.push({ code: 'invalid_amount', message: 'The claimed amount must be a whole number of rupees between 1 and 10,000,000.', details: { claimed: Number.isFinite(input.amount) ? input.amount : 0 } });
  }

  const approved = Math.max(0, Math.min(claimed, cap));
  const excess = Math.max(0, claimed - approved);

  const submittedDaysAgo = input.submittedOn ? calendarDays(input.submittedOn, input.today) : null;
  if (submittedDaysAgo !== null && submittedDaysAgo > windowRule.value.calendarDays) {
    violations.push({
      code: 'late_submission',
      message: `Expenses must be submitted within ${windowRule.value.calendarDays} calendar days of purchase.`,
      details: { submittedDaysAgo, windowDays: windowRule.value.calendarDays, rule: `${windowRule.key} v${windowRule.version}` },
    });
  }
  if (excess > 0) {
    requirements.push({
      code: 'manager_approval_for_excess',
      message: `The ${input.category.replace(/_/g, ' ')} cap is ${cap} per ${capRule.value.period.replace(/_/g, ' ')}; anything above it is not reimbursable.`,
    });
  }

  return {
    allowed: violations.length === 0,
    violations,
    requirements,
    rule: ruleRef(capRule),
    computed: {
      category: input.category,
      claimed,
      cap,
      approved,
      excess,
      period: capRule.value.period,
      submissionWindowDays: windowRule.value.calendarDays,
      submittedDaysAgo,
    },
  };
}

// ---------------------------------------------------------------------------
// Equipment eligibility
// ---------------------------------------------------------------------------
export type EquipmentInput = { kind: string; role: string; joinedOn: Date; lastIssuedOn: Date | null; today: Date };

export type EquipmentEvaluation = Evaluation & {
  computed: { kind: string; eligible: boolean; nextEligibleOn: string | null; reason: string };
};

export function evaluateEquipment(book: RuleBook, input: EquipmentInput): EquipmentEvaluation {
  const rule = book.rules['equipment.eligibility'];
  const violations: Violation[] = [];
  const requirements: Requirement[] = [];

  if (!rule.value.kinds.includes(input.kind)) {
    violations.push({ code: 'unknown_equipment', message: `"${input.kind}" is not a supported equipment kind.`, details: { allowed: rule.value.kinds.join(',') } });
  }
  if (input.kind === 'headset' && !rule.value.headsetRoles.includes(input.role)) {
    violations.push({ code: 'not_eligible_for_role', message: 'Headsets are issued to customer-facing and support roles only.', details: { role: input.role } });
  }

  let eligible = violations.length === 0;
  let nextEligibleOn: string | null = null;
  let reason = 'eligible';
  const joinedDaysAgo = calendarDays(input.joinedOn, input.today);

  if (eligible) {
    if (joinedDaysAgo <= rule.value.newJoinerWindowDays && !input.lastIssuedOn) {
      reason = 'new_joiner';
      requirements.push({ code: 'onboarding_issue', message: `New joiners may order equipment within ${rule.value.newJoinerWindowDays} days of joining.` });
    } else if (input.lastIssuedOn) {
      const refreshOn = addYears(input.lastIssuedOn, rule.value.laptopRefreshYears);
      if (input.today.getTime() < refreshOn.getTime()) {
        eligible = false;
        nextEligibleOn = toIsoDate(refreshOn);
        reason = 'refresh_cycle_not_reached';
        violations.push({
          code: 'refresh_cycle_not_reached',
          message: `${input.kind} can be replaced every ${rule.value.laptopRefreshYears} years; the next date is ${nextEligibleOn}.`,
          details: { lastIssuedOn: toIsoDate(input.lastIssuedOn), nextEligibleOn, rule: `${rule.key} v${rule.version}` },
        });
      }
    }
  }

  return {
    allowed: violations.length === 0,
    violations,
    requirements,
    rule: ruleRef(rule),
    computed: { kind: input.kind, eligible, nextEligibleOn, reason },
  };
}

// ---------------------------------------------------------------------------
// Ticket categories
// ---------------------------------------------------------------------------
export function evaluateTicketCategory(book: RuleBook, category: string): Evaluation {
  const rule = book.rules['ticket.categories'];
  const allowed = rule.value.allowed.includes(category);
  return {
    allowed,
    violations: allowed ? [] : [{ code: 'unknown_category', message: `"${category}" is not an IT ticket category.`, details: { allowed: rule.value.allowed.join(',') } }],
    requirements: [],
    rule: ruleRef(rule),
  };
}

// ---------------------------------------------------------------------------
// Policy effective dates
// ---------------------------------------------------------------------------
export type PolicyStatus = { effective: boolean; effectiveDate: string; retiredDate: string | null; reason: string };

/**
 * Whether a policy document was in force on a given date. A question about next year's
 * policy is answered with the effective date, not with the current text presented as if it
 * applied.
 */
export function policyEffective(document: { effective_date: string; retired_date: string | null }, asOf: Date): PolicyStatus {
  const day = toIsoDate(asOf);
  if (document.effective_date > day) {
    return { effective: false, effectiveDate: document.effective_date, retiredDate: document.retired_date, reason: 'not_yet_effective' };
  }
  if (document.retired_date && document.retired_date <= day) {
    return { effective: false, effectiveDate: document.effective_date, retiredDate: document.retired_date, reason: 'retired' };
  }
  return { effective: true, effectiveDate: document.effective_date, retiredDate: document.retired_date, reason: 'in_force' };
}
