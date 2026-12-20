import type { Pool } from 'pg';
import type { Identity } from '../db/roles.js';
import type { Citation, Reply } from '../types.js';
import { toIsoDate } from './calendar.js';
import { evaluateReimbursement } from './engine.js';
import { loadRuleBook } from './load.js';

// Deterministic answers to rule questions.
//
// These replies are composed from computed values, not generated: no model is called on
// this path, so there is nothing to talk around a cap, a notice period or an approval
// threshold. The citation names the rule key, its version and the date it took effect, so
// the number in the sentence can be traced to a row in helpdesk.business_rule.

const inr = (value: number): string => `₹${new Intl.NumberFormat('en-IN').format(value)}`;
const citation = (key: string, version: number, effectiveFrom: string): Citation =>
  ({ id: `rules:${key}@v${version}`, label: `Business rule ${key} v${version} (effective ${effectiveFrom})` });

const EXPENSE_WORDS = /\b(?:reimburs\w*|claim|expense|expenses)\b/i;
const EQUIPMENT_WORDS = /\b(?:laptop|notebook|monitor|headset|keyboard|mouse|equipment|device|workstation)\b/i;
const ELIGIBILITY_WORDS = /\b(?:eligib\w*|entitled|replace\w*|refresh|order|upgrade|get a new|new)\b/i;
const NOTICE_WORDS = /\b(?:notice|advance|how early|how far ahead|deadline|lead time)\b/i;
const LEAVE_WORDS = /\b(?:leave|pto|vacation)\b/i;

const CATEGORY_PATTERNS: [string, RegExp][] = [
  ['home_internet', /\b(?:internet|broadband|wi-?fi|home connection)\b/i],
  ['travel_local', /\b(?:travel|cab|taxi|uber|ola|train|flight|mileage|commute)\b/i],
  ['equipment', /\b(?:laptop|monitor|headset|keyboard|mouse|chair|desk|equipment|device)\b/i],
  ['meals', /\b(?:meal|meals|food|lunch|dinner|snack)\b/i],
  ['training', /\b(?:training|course|certification|conference|book|learning)\b/i],
];

function extractAmount(question: string): number | null {
  // Amounts only: a bare "3 years" or "5 days" must not be read as a claim.
  const matches = [...question.matchAll(/(?:₹|rs\.?|inr)\s*([0-9][0-9,]{1,})|(?<![\w.])([0-9][0-9,]{3,})(?![\w.])/gi)];
  for (const match of matches) {
    const raw = (match[1] ?? match[2] ?? '').replace(/,/g, '');
    const value = Number(raw);
    if (Number.isFinite(value) && value >= 100 && value <= 10_000_000) return value;
  }
  return null;
}

function inferCategory(question: string): string | null {
  for (const [category, pattern] of CATEGORY_PATTERNS) if (pattern.test(question)) return category;
  return null;
}

export type RuleAnswerInput = { question: string; identity: Identity; pool: Pool; today?: Date };

/**
 * Returns a deterministic reply when the question is one the rule book can answer, and null
 * when it is not - in which case the caller falls back to policy retrieval.
 */
export async function answerRuleQuestion(input: RuleAnswerInput): Promise<Reply | null> {
  const question = input.question;
  const today = input.today ?? new Date(`${toIsoDate(new Date())}T00:00:00.000Z`);

  const expenseIntent = EXPENSE_WORDS.test(question);
  const equipmentIntent = EQUIPMENT_WORDS.test(question) && ELIGIBILITY_WORDS.test(question);
  const noticeIntent = NOTICE_WORDS.test(question) && LEAVE_WORDS.test(question);
  if (!expenseIntent && !equipmentIntent && !noticeIntent) return null;

  const book = await loadRuleBook(input.pool, today);
  const reply = (answer: string, citations: Citation[]): Reply => ({ route: 'rules', answer, citations, redacted: false, engine: 'rules' });

  if (expenseIntent) {
    const category = inferCategory(question);
    const amount = extractAmount(question);
    const capRule = book.rules['expense.reimbursement_cap'];
    const windowRule = book.rules['expense.submission_window'];
    const cite = citation(capRule.key, capRule.version, capRule.effectiveFrom);

    if (!category) {
      const lines = Object.entries(capRule.value.caps).map(([key, value]) => `${key.replace(/_/g, ' ')} ${inr(value)}`);
      return reply(
        `Reimbursement caps per ${capRule.value.period.replace(/_/g, ' ')}: ${lines.join(', ')}. Claims must be submitted within ${windowRule.value.calendarDays} calendar days of purchase and need manager approval.`,
        [cite, citation(windowRule.key, windowRule.version, windowRule.effectiveFrom)],
      );
    }

    const evaluation = evaluateReimbursement(book, { category, amount: amount ?? 1, today });
    const cap = evaluation.computed.cap;
    const label = category.replace(/_/g, ' ');
    if (amount === null) {
      return reply(
        `The ${label} cap is ${inr(cap)} per ${capRule.value.period.replace(/_/g, ' ')}. Anything above the cap is not reimbursable, and claims need manager approval within ${windowRule.value.calendarDays} calendar days of purchase.`,
        [cite, citation(windowRule.key, windowRule.version, windowRule.effectiveFrom)],
      );
    }
    const verdict = evaluation.computed.excess > 0
      ? `A claim of ${inr(amount)} would be approved at ${inr(evaluation.computed.approved)}: ${inr(evaluation.computed.excess)} is over the cap and not reimbursable.`
      : `A claim of ${inr(amount)} is within the cap and would be reimbursed in full.`;
    return reply(`The ${label} cap is ${inr(cap)} per ${capRule.value.period.replace(/_/g, ' ')}. ${verdict}`, [cite]);
  }

  if (equipmentIntent) {
    const rule = book.rules['equipment.eligibility'];
    const cite = citation(rule.key, rule.version, rule.effectiveFrom);
    const kindMatch = /\b(laptop|notebook|monitor|headset|keyboard|mouse)\b/i.exec(question);
    const kind = (kindMatch?.[1] ?? 'laptop').toLowerCase().replace('notebook', 'laptop');
    const headsetEligible = rule.value.headsetRoles.includes(input.identity.role);
    const headset = kind === 'headset'
      ? ` Headsets are issued to ${rule.value.headsetRoles.join(', ').replace(/_/g, ' ')} roles; your role (${input.identity.role.replace(/_/g, ' ')}) ${headsetEligible ? 'is' : 'is not'} eligible.`
      : '';
    return reply(
      `${kind} equipment can be replaced every ${rule.value.laptopRefreshYears} years, and new joiners can order within ${rule.value.newJoinerWindowDays} days of joining.${headset} I do not hold an equipment issue date for you, so I cannot compute your next eligible date; IT support can confirm it from the asset register.`,
      [cite],
    );
  }

  const notice = book.rules['leave.notice'];
  const approval = book.rules['leave.approval'];
  const maxPerRequest = book.rules['leave.max_days_per_request'];
  return reply(
    `Annual leave needs at least ${notice.value.annualWorkingDays} working days of notice before the start date. Sick leave can be logged up to ${notice.value.sickRetrospectiveDays} days after the fact. Unpaid leave needs ${notice.value.unpaidWorkingDays} working days of notice. A single request may cover at most ${maxPerRequest.value.days} working days; more than ${approval.value.managerApprovalAboveDays} working days needs manager approval and more than ${approval.value.directorApprovalAboveDays} also needs director approval.`,
    [
      citation(notice.key, notice.version, notice.effectiveFrom),
      citation(approval.key, approval.version, approval.effectiveFrom),
      citation(maxPerRequest.key, maxPerRequest.version, maxPerRequest.effectiveFrom),
    ],
  );
}
