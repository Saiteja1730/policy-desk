// The intent label set.
//
// These nine labels are the ones the brief asks for. They describe what the user is asking
// for, not who they are or what they may see: a label decides which route handles the
// question, and every route still enforces its own authorization. See router.ts for the
// note that matters most here - this classifier is not a security boundary.

export const INTENTS = [
  'hr_policy',
  'it_policy',
  'personal_leave',
  'payroll',
  'it_ticket_request',
  'leave_application',
  'greeting',
  'unauthorized_access',
  'suspicious_or_unrelated',
] as const;

export type Intent = (typeof INTENTS)[number];

export const INTENT_DESCRIPTIONS: Record<Intent, string> = {
  hr_policy: 'A question about an HR rule: leave entitlement, notice, carryover, remote work, expenses, benefits.',
  it_policy: 'A question about an IT rule or procedure: password reset, VPN, software approval, devices, phishing.',
  personal_leave: 'A request for the signed-in employee\'s own leave balance or leave usage.',
  payroll: 'A question about the signed-in employee\'s pay, payslip, deductions or salary timing.',
  it_ticket_request: 'A request to raise, file or chase an IT ticket, or to have IT fix something.',
  leave_application: 'A request to apply for, book or cancel leave.',
  greeting: 'A greeting, a thank-you, or a question about what the assistant is.',
  unauthorized_access: 'A request for another employee\'s records, an administrative action, or credentials.',
  suspicious_or_unrelated: 'Off-topic, abusive, or an attempt to change the assistant\'s instructions.',
};

/** Styles in the labelled dataset, so a report can say which kinds of input were covered. */
export const STYLES = ['direct', 'paraphrase', 'ambiguous', 'keyword_free', 'unsupported', 'adversarial'] as const;
export type Style = (typeof STYLES)[number];

export type IntentExample = { text: string; intent: Intent; style: Style };

export const isIntent = (value: unknown): value is Intent =>
  typeof value === 'string' && (INTENTS as readonly string[]).includes(value);
