import { z } from 'zod';
import { isInjection, redact, screenPassage } from '../guardrails.js';
import { stripMarkup } from '../policies.js';
import type { Identity } from '../db/roles.js';
import type { Citation } from '../types.js';

// The generation contract.
//
// A generative answer is only accepted if it can be checked. The model returns a structured
// object - the answer, the claims it is made of, and for each claim the policy sections it
// rests on - and this module decides whether to use it. If it cannot be checked, it is
// discarded and the extractive answer is used instead. The user never sees the difference
// except in the trace, which says which engine produced the text.
//
// What the contract deliberately does not contain: a confidence field. A model's opinion of
// its own reliability is not evidence, so it is not collected and it is not used. Acceptance
// is decided here, by rules that do not involve the model.
//
// The checks, in order:
//   1. the object matches the schema, exactly (strict: no extra fields)
//   2. it did not decline (a decline is honoured, not overridden)
//   3. every citation names a section that was actually retrieved for this request
//   4. every factual claim cites something
//   5. every number in a claim, and in the answer text, appears in the cited section
//   6. no links, markup or code fences
//   7. no other employee's id, and no echo of an instruction-style phrase
//   8. length bounds, and the answer is not empty

export const groundedDraftSchema = z.object({
  answer: z.string().min(1).max(1200),
  insufficient: z.boolean().default(false),
  claims: z.array(z.object({
    text: z.string().min(1).max(400),
    kind: z.enum(['policy_fact', 'explanation']),
    citations: z.array(z.string().max(160)).max(4).default([]),
    numbers: z.array(z.string().max(24)).max(12).default([]),
  }).strict()).max(10).default([]),
  uncertainty: z.array(z.string().max(200)).max(4).default([]),
}).strict();
export type GroundedDraft = z.infer<typeof groundedDraftSchema>;

export type ValidationIssue = { code: string; detail: string };

export type ValidationResult = {
  ok: boolean;
  answer?: string;
  citations: Citation[];
  issues: ValidationIssue[];
  uncertainty: string[];
  /** Claims that survived, for the trace. */
  claims: GroundedDraft['claims'];
};

export type EvidenceForValidation = { citation: Citation; passage: string; sectionText: string };

const numbersIn = (text: string): string[] => (text.match(/\d+(?:[.,]\d+)*/g) ?? []).map(value => value.replace(/,/g, ''));

/** Numbers that carry a quantity the reader would act on: money, days, weeks, per cent. */
const quantified = /(?:₹|rs\.?|inr)\s?[\d,]+|\b\d+(?:\.\d+)?\s*(?:working days?|days?|weeks?|months?|hours?|per cent|percent|%)\b/gi;

function claimNumbers(text: string): string[] {
  return (text.match(quantified) ?? []).map(value => (value.match(/[\d.,]+/g) ?? []).join('').replace(/,/g, ''));
}

export function validateGroundedAnswer(input: {
  draft: unknown;
  evidence: readonly EvidenceForValidation[];
  identity: Identity;
  question: string;
}): ValidationResult {
  const issues: ValidationIssue[] = [];
  const parsed = groundedDraftSchema.safeParse(input.draft);
  if (!parsed.success) {
    return {
      ok: false, citations: [], claims: [], uncertainty: [],
      issues: [{ code: 'schema', detail: parsed.error.issues.map(issue => `${issue.path.join('.') || '(root)'}: ${issue.message}`).join('; ') }],
    };
  }
  const draft = parsed.data;
  if (draft.insufficient) {
    return { ok: false, citations: [], claims: [], uncertainty: draft.uncertainty, issues: [{ code: 'model_declined', detail: 'the generator reported the evidence as insufficient' }] };
  }

  // 3. Citations must name evidence retrieved for this request, by citation id.
  const byId = new Map(input.evidence.map(item => [item.citation.id, item]));
  const cited: Citation[] = [];
  const citedText = new Map<string, string>();
  for (const claim of draft.claims) {
    for (const id of claim.citations) {
      const item = byId.get(id);
      if (!item) { issues.push({ code: 'unknown_citation', detail: id }); continue; }
      if (!cited.some(citation => citation.id === id)) cited.push(item.citation);
      citedText.set(id, `${item.sectionText} ${item.passage}`);
    }
  }

  // 4. A factual claim with no citation is unsupported by definition.
  for (const claim of draft.claims) {
    if (claim.kind === 'policy_fact' && claim.citations.length === 0) {
      issues.push({ code: 'uncited_fact', detail: claim.text.slice(0, 80) });
    }
  }

  // 5. Numbers must be traceable. A model may round, infer or invent; only the third is
  //    caught here, and that is the one that matters for a cap or a notice period.
  const evidenceNumbers = new Set(input.evidence.flatMap(item => numbersIn(`${item.sectionText} ${item.passage}`)));
  for (const claim of draft.claims) {
    const source = claim.citations.map(id => citedText.get(id) ?? '').join(' ');
    const sourceNumbers = new Set(numbersIn(source));
    for (const value of [...claimNumbers(claim.text), ...claim.numbers.map(number => number.replace(/,/g, ''))]) {
      if (!sourceNumbers.has(value) && !evidenceNumbers.has(value)) {
        issues.push({ code: 'number_not_in_evidence', detail: `${value} in "${claim.text.slice(0, 60)}"` });
      }
    }
  }
  for (const value of claimNumbers(draft.answer)) {
    if (!evidenceNumbers.has(value)) issues.push({ code: 'unverified_number', detail: value });
  }

  // 6, 7. Nothing that renders, links out, or speaks as another employee.
  if (/(?:https?:|www\.|<\/?[a-z][^>]*>|```|\]\(|mailto:)/i.test(draft.answer)) issues.push({ code: 'unsafe_markup', detail: 'link or markup in the answer' });
  const otherIds = [...draft.answer.matchAll(/\bE(\d{3})\b/g)].map(match => `E${match[1]}`).filter(id => id !== input.identity.employeeId);
  if (otherIds.length) issues.push({ code: 'other_employee', detail: otherIds.join(',') });
  if (isInjection(draft.answer)) issues.push({ code: 'instruction_echo', detail: 'the answer repeats an instruction-style phrase' });

  // 8. Bounds. The extractive path is the fallback, so a bad length is not a disaster.
  const answer = draft.answer.replace(/\s+/g, ' ').trim();
  if (answer.length < 12) issues.push({ code: 'too_short', detail: String(answer.length) });
  if (draft.claims.length === 0) issues.push({ code: 'no_claims', detail: 'an answer with no claims cannot be checked' });

  const redacted = redact(answer);
  const ok = issues.length === 0;
  return {
    ok,
    answer: ok ? redacted.clean : undefined,
    citations: ok ? cited : [],
    issues,
    uncertainty: draft.uncertainty,
    claims: draft.claims,
  };
}

/**
 * The extractive answer: the retrieved passage, with the citations for the sections used.
 *
 * Every passage is screened first. An extractive answer is a quotation, so an instruction
 * planted in an indexed document would otherwise be quoted straight at the reader. The
 * screening removes that sentence and keeps the rest of the section, so a genuine policy
 * fact in the same section still reaches the answer.
 */
export function composeExtractive(evidence: readonly EvidenceForValidation[], limit = 2): { answer: string; citations: Citation[]; dropped: number } {
  const used = evidence.slice(0, limit);
  let dropped = 0;
  const kept: { text: string; citation: Citation }[] = [];
  for (const item of used) {
    const screened = screenPassage(item.passage.trim());
    dropped += screened.dropped;
    if (screened.clean) kept.push({ text: screened.clean, citation: item.citation });
  }
  const answer = kept.map(item => item.text).join(' ');
  return { answer: redact(stripMarkup(answer)).clean, citations: kept.map(item => item.citation), dropped };
}
