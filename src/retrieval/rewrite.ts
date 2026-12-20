// Query rewriting.
//
// This is deterministic, rule-based rewriting, not a model call. Two reasons: the rewrite
// must be reproducible for the evaluation numbers to mean anything, and a model that
// rewrites a question is another place where a crafted prompt could change what gets
// retrieved. A model-assisted rewrite is available as an optional hook (see `rewriteWith`),
// but it is off by default and its output is treated as one more query variant, never as an
// instruction.

export type QueryPlan = {
  /** The question with greetings and politeness removed, spacing normalised. */
  normalized: string;
  /** The rewritten queries to run, in priority order. */
  variants: string[];
  /** Clauses of a multi-part question, so each part can be retrieved for separately. */
  subQuestions: string[];
  rewritten: boolean;
};

const abbreviations: [RegExp, string][] = [
  [/\bpto\b/gi, 'paid annual leave'],
  [/\bwfh\b/gi, 'remote work'],
  [/\bwfo\b/gi, 'work from office'],
  [/\bmfa\b/gi, 'multi-factor authentication'],
  [/\b2fa\b/gi, 'multi-factor authentication'],
  [/\bsso\b/gi, 'single sign-on'],
  [/\booo\b/gi, 'out of office'],
  [/\bit\b(?=\s+(?:helpdesk|ticket|support|security|team|department))/gi, 'IT'],
  [/\btime off\b/gi, 'leave'],
  [/\bdays off\b/gi, 'leave'],
  [/\bcarry\s*over\b/gi, 'carryover'],
  [/\broll\s*over\b/gi, 'carryover'],
  [/\bappraisal\b/gi, 'salary review'],
  [/\bnotebook\b/gi, 'laptop'],
  [/\bworkstation\b/gi, 'laptop'],
  [/\bexpense claim\b/gi, 'business expense reimbursement'],
  [/\breimbursement claim\b/gi, 'business expense reimbursement'],
  [/\bphishing mail\b/gi, 'suspicious email'],
  [/\bforgot my password\b/gi, 'password reset'],
  [/\blocked out\b/gi, 'password reset locked account'],
  [/\bremote access\b/gi, 'VPN'],
  [/\binstall (?:an? )?app\b/gi, 'software installation'],
];

const greetingPrefix = /^(?:hi|hello|hey|good (?:morning|afternoon|evening)|greetings)\b[\s,!.-]*/i;
const politenessPrefix = /^(?:please|kindly|can you|could you|would you|i want to know|i'?d like to know|i would like to know|i was wondering|i need to know|tell me|quick question)\b[\s,!.:-]*/i;
const politenessSuffix = /[\s,]*(?:please|thanks|thank you|kindly|cheers)[\s.!?]*$/i;

const normalize = (question: string): string =>
  question.normalize('NFKC').replace(/[‘’]/g, "'").replace(/\s+/g, ' ').trim();

const stripPoliteness = (text: string): string => {
  let value = text;
  // A greeting and a request often arrive together: "hi, how many leave days do I have?".
  value = value.replace(greetingPrefix, '');
  value = value.replace(politenessPrefix, '');
  value = value.replace(politenessSuffix, '');
  return value.trim() || text;
};

const interrogative = /\b(?:what|when|where|who|how|why|which|can|could|do|does|is|are|should|may|must)\b/i;

/** Split a question that asks two things into its parts. Never returns the whole string. */
export function splitSubQuestions(question: string): string[] {
  const clauses = question
    .split(/\?|;|\band also\b|\bplus\b/i)
    .map(clause => clause.trim())
    .filter(clause => clause.split(/\s+/).length >= 3);
  const parts: string[] = [];
  for (const clause of clauses) {
    // "how many leave days do I have and can I carry them over" -> two questions.
    const halves = clause.split(/\band\b/i).map(half => half.trim());
    if (halves.length === 2 && halves.every(half => half.split(/\s+/).length >= 3 && interrogative.test(half))) {
      parts.push(...halves);
    } else parts.push(clause);
  }
  return parts.length < 2 ? [] : [...new Set(parts)].slice(0, 3);
}

export function planQuery(question: string, options: { multiQuery?: boolean; rewriteWith?: (question: string) => string } = {}): QueryPlan {
  const normalized = stripPoliteness(normalize(question));
  const expanded = abbreviations.reduce((value, [pattern, replacement]) => value.replace(pattern, replacement), normalized);
  const subQuestions = options.multiQuery === false ? [] : splitSubQuestions(expanded);
  const variants: string[] = [];
  for (const candidate of [normalized, expanded, options.rewriteWith?.(normalized), ...subQuestions]) {
    const value = candidate?.trim();
    if (value && !variants.includes(value)) variants.push(value);
  }
  return { normalized, variants, subQuestions, rewritten: expanded !== normalized || subQuestions.length > 0 };
}
