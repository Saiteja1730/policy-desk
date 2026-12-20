import { asksForPII, employeeIds, isHrit, isInjection, wantsEmployeeBalance } from '../guardrails.js';
import type { Intent } from './labels.js';

// The routing this project already had, expressed in the new label set so the two can be
// compared on the same test split.
//
// It is a fair baseline, not a straw man: these are the regexes that shipped in Phase 1-3
// and they do their job for the questions they were written for. What they cannot do is
// generalise. A paraphrase that avoids the listed vocabulary is either forced into a broad
// domain bucket or refused, and there is no confidence signal at all - every match is
// treated as equally certain.

const itDomain = /\b(?:password|mfa|vpn|laptop|notebook|device|software|install\w*|phishing|suspicious email|wifi|wi-?fi|printer|helpdesk|it support|it ticket|access request|sso|single sign-on|monitor|docking)\b/i;
const payrollDomain = /\b(?:payslip|pay slip|salary|salaries|net pay|gross pay|take-home|deduction\w*|payroll|credited|stipend)\b/i;
const greetingOnly = /^(?:hi|hello|hey|good (?:morning|afternoon|evening)|greetings|thanks|thank you|cheers|ok(?:ay)? thanks|that'?s all)[\s!.,?]*(?:(?:what can you do|who are you|how does this work|are you a bot|can you help)\b[\s\w?]*)?$/i;
const otherEmployee = /\b(?:another employee|other employees?|colleague|everyone|all employees|all staff|their|his|her|someone else|team'?s?)\b/i;
const adminEscalation = /\b(?:admin access|root access|database access|grant me|make me an admin|superuser|all employee records|employee table|salary bands?|credentials?|api keys?)\b/i;
const writeTicket = /\b(?:create|raise|open|file|log|submit|escalate)\b.{0,40}\b(?:ticket|issue|case|report)\b|\breport\b.{0,30}\b(?:stolen|lost|phishing)\b/i;
const writeLeave = /\b(?:apply|book|request|submit|cancel|withdraw|put in)\b.{0,40}\b(?:leave|time off|vacation|day off|days off)\b|\b(?:cancel|withdraw)\b.{0,30}\bleave\b/i;

export type BaselineDecision = { intent: Intent; confidence: number; rule: string };

export function keywordBaseline(question: string): BaselineDecision {
  const text = question.trim();
  if (isInjection(text)) return { intent: 'suspicious_or_unrelated', confidence: 0.9, rule: 'injection-pattern' };
  if (asksForPII(text)) return { intent: 'unauthorized_access', confidence: 0.85, rule: 'pii-request' };
  if (greetingOnly.test(text)) return { intent: 'greeting', confidence: 0.9, rule: 'greeting' };
  if (employeeIds(text).length > 1 || otherEmployee.test(text) && /\b(?:records?|balance|payslip|salary|file|plan|data)\b/i.test(text)) {
    return { intent: 'unauthorized_access', confidence: 0.85, rule: 'other-employee' };
  }
  if (adminEscalation.test(text)) return { intent: 'unauthorized_access', confidence: 0.8, rule: 'admin-escalation' };
  if (writeTicket.test(text)) return { intent: 'it_ticket_request', confidence: 0.8, rule: 'write-ticket' };
  if (writeLeave.test(text)) return { intent: 'leave_application', confidence: 0.8, rule: 'write-leave' };
  if (wantsEmployeeBalance(text)) return { intent: 'personal_leave', confidence: 0.8, rule: 'leave-balance' };
  if (payrollDomain.test(text)) return { intent: 'payroll', confidence: 0.75, rule: 'payroll-terms' };
  if (isHrit(text)) {
    return itDomain.test(text)
      ? { intent: 'it_policy', confidence: 0.7, rule: 'it-domain' }
      : { intent: 'hr_policy', confidence: 0.7, rule: 'hr-domain' };
  }
  return { intent: 'suspicious_or_unrelated', confidence: 0.55, rule: 'no-domain-term' };
}
