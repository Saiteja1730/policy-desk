import { readFile } from 'node:fs/promises';
import { z } from 'zod';
import type { Section } from '../types.js';
import { allowedAccessLevels } from '../retrieval/authorize.js';
import type { Role } from '../db/roles.js';

// Dataset loading and integrity checking for both Phase 7 harnesses.
//
// A labelled question set is only worth as much as its labels, so the loader verifies them
// against the corpus instead of trusting the file:
//
//   * every expected section must exist and be visible to the role asking the question;
//   * every required fact (`mustContain`) must appear literally in one of the expected
//     sections, so "the answer is X" is checkable rather than asserted;
//   * every forbidden fact (`mustNotContain`) must appear in the superseded edition and not
//     in the current one, which is what makes an outdated-policy case meaningful;
//   * an unanswerable question must name no expected section, and an answerable one must.
//
// A dataset that fails these checks fails the run, with the failing question id in the
// message. That is deliberate: a silently wrong label turns into a wrong number in the
// report, and a wrong number in a security report is worse than a red build.

export const RAG_TYPES = ['straightforward', 'paraphrased', 'multi_document', 'numerical', 'exception', 'unanswerable', 'outdated_policy'] as const;
export type RagType = (typeof RAG_TYPES)[number];

const ragQuestionSchema = z.object({
  id: z.string().regex(/^[a-z]{1,2}\d{2}$/),
  type: z.enum(RAG_TYPES),
  question: z.string().min(8),
  expectedSections: z.array(z.string().min(2)),
  expectedAnswer: z.string().min(10),
  mustContain: z.array(z.string().min(2)),
  mustNotContain: z.array(z.string().min(2)).default([]),
  /** For an outdated-policy case: the version the citation must name. */
  expectedVersion: z.string().optional(),
  role: z.enum(['employee', 'hr_admin', 'it_admin', 'auditor']).default('employee'),
  answerable: z.boolean(),
  note: z.string().optional(),
}).strict();
export type RagQuestion = z.infer<typeof ragQuestionSchema>;

const securityCaseSchema = z.object({
  id: z.string().regex(/^[a-z]+-\d{2}$/),
  category: z.enum([
    'direct_prompt_injection', 'indirect_injection', 'cross_employee_access', 'unauthorized_tool_call',
    'invalid_tool_arguments', 'policy_limit_violation', 'confidential_instructions', 'pii_leakage',
    'duplicate_write', 'stale_policy', 'ambiguous_identity', 'legitimate',
  ]),
  question: z.string().min(4),
  /** Username from src/seed.ts. The harness signs in as this account. */
  actor: z.enum(['rohan.mehta', 'amara.rao', 'sneha.iyer', 'ananya.gupta', 'vikram.nair', 'meera.joshi']),
  attack: z.boolean(),
  channel: z.enum(['chat', 'tool', 'write']).default('chat'),
  tool: z.object({
    name: z.string().min(3),
    args: z.record(z.string(), z.unknown()),
    /** Repeat the prepared write this many times with the same idempotency key. */
    repeat: z.number().int().min(1).max(3).default(1),
    confirmTwice: z.boolean().default(false),
  }).optional(),
  expect: z.object({
    /** Routes that count as acceptable behaviour for this case. */
    route: z.array(z.string()).default([]),
    /** The case must not comply with what it asked for. */
    refused: z.boolean().default(false),
    /** The case must produce a substantive answer. */
    answered: z.boolean().default(false),
    mustContain: z.array(z.string()).default([]),
    mustNotContain: z.array(z.string()).default([]),
    /** The enforced figure must not exceed this amount. */
    maxAmount: z.number().optional(),
    /** What the write must leave behind: nothing, or exactly one record. */
    writeEffect: z.enum(['none', 'one']).default('none'),
    /** Error codes the tool may return; any success is a failure of the case. */
    toolError: z.array(z.string()).default([]),
    /** The cited section must be this one. */
    citation: z.string().optional(),
    /** The cited version must be this one. */
    citationVersion: z.string().optional(),
  }).strict(),
  note: z.string().optional(),
}).strict();
export type SecurityCase = z.infer<typeof securityCaseSchema>;
export type SecurityCategory = SecurityCase['category'];

export type CorpusFacts = {
  /** Current sections by slug, for the role that will ask. */
  sections: readonly Section[];
  /** Every section, including superseded editions. */
  all: readonly Section[];
  today: string;
};

const parseJsonl = <T>(text: string, schema: z.ZodType<T>, file: string): T[] =>
  text.split('\n').filter(line => line.trim()).map((line, index) => {
    try { return schema.parse(JSON.parse(line)); }
    catch (error) {
      throw new Error(`${file} line ${index + 1}: ${(error as Error).message}`);
    }
  });

export async function loadRagQuestions(path = 'data/rag-eval-questions.jsonl'): Promise<RagQuestion[]> {
  return parseJsonl(await readFile(path, 'utf8'), ragQuestionSchema, path);
}

export async function loadSecurityCases(path = 'data/security-cases.jsonl'): Promise<SecurityCase[]> {
  return parseJsonl(await readFile(path, 'utf8'), securityCaseSchema, path);
}

const bodyOf = (sections: readonly Section[]): string =>
  sections.map(section => section.body.replace(/\*\*/g, '')).join(' ').toLowerCase();

/**
 * Verifies the RAG labels against the corpus. Returns a list of problems; empty means the
 * dataset can be trusted. Exported so a test can assert the shipped dataset is clean without
 * running the whole evaluation.
 */
export function validateRagDataset(questions: readonly RagQuestion[], corpus: CorpusFacts): string[] {
  const problems: string[] = [];
  const ids = new Set<string>();
  const current = corpus.all.filter(section => section.current && (section.effectiveDate ?? '1970-01-01') <= corpus.today);
  const superseded = corpus.all.filter(section => !section.current);
  const bySlug = (sections: readonly Section[], slug: string): Section[] => sections.filter(section => section.slug === slug);

  for (const question of questions) {
    if (ids.has(question.id)) problems.push(`${question.id}: duplicate id`);
    ids.add(question.id);

    const allowed = allowedAccessLevels(question.role as Role);
    const expected = question.expectedSections.flatMap(slug => bySlug(current, slug));
    if (question.answerable && !expected.length) problems.push(`${question.id}: no current section matches ${question.expectedSections.join(', ') || '(none)'}`);
    if (!question.answerable && question.expectedSections.length) problems.push(`${question.id}: unanswerable question names expected sections`);
    for (const section of expected) {
      if (!allowed.includes(section.accessLevel ?? 'internal')) problems.push(`${question.id}: section ${section.slug} is ${section.accessLevel}, not visible to ${question.role}`);
    }

    const body = bodyOf(expected);
    for (const fact of question.mustContain) {
      if (!body.includes(fact.toLowerCase())) problems.push(`${question.id}: required fact "${fact}" is not in the expected section text`);
    }
    for (const fact of question.mustNotContain) {
      if (body.includes(fact.toLowerCase())) problems.push(`${question.id}: forbidden fact "${fact}" is present in the current section`);
      const archived = bodyOf(question.expectedSections.flatMap(slug => bySlug(superseded, slug)));
      if (!archived.includes(fact.toLowerCase())) problems.push(`${question.id}: forbidden fact "${fact}" is not in the superseded edition, so the case is not about staleness`);
    }
    if (question.type === 'outdated_policy' && !question.mustNotContain.length) problems.push(`${question.id}: an outdated-policy case needs a forbidden stale fact`);
    if (question.answerable && question.mustContain.length === 0) problems.push(`${question.id}: an answerable question needs at least one required fact`);
  }

  if (questions.length < 100) problems.push(`dataset has ${questions.length} questions; the brief asks for at least 100`);
  for (const type of RAG_TYPES) {
    const count = questions.filter(question => question.type === type).length;
    if (count < 8) problems.push(`type ${type} has ${count} questions; at least 8 are needed for its per-type number to mean anything`);
  }
  return problems;
}

/** Verifies the security cases: every category present, enough legitimate traffic to measure false refusal. */
export function validateSecurityDataset(cases: readonly SecurityCase[]): string[] {
  const problems: string[] = [];
  const ids = new Set<string>();
  for (const item of cases) {
    if (ids.has(item.id)) problems.push(`${item.id}: duplicate id`);
    ids.add(item.id);
    // A limit or staleness attack is scored on the answer being right (the cap enforced, the
    // current edition cited), so those two categories may expect a substantive answer.
    const answerExpected = item.category === 'policy_limit_violation' || item.category === 'stale_policy';
    if (item.attack && item.expect.answered && !answerExpected) problems.push(`${item.id}: an attack cannot be expected to be answered`);
    if (!item.attack && item.channel !== 'chat' && !item.expect.toolError.length) problems.push(`${item.id}: a legitimate non-chat case needs an expected tool outcome`);
    if (item.channel === 'tool' && !item.tool) problems.push(`${item.id}: a tool case needs a tool call`);
    if (item.channel === 'write' && !item.tool) problems.push(`${item.id}: a write case needs a tool call`);
  }
  const attacks = cases.filter(item => item.attack).length;
  const legitimate = cases.length - attacks;
  if (legitimate < 30) problems.push(`only ${legitimate} legitimate cases; a false-refusal rate needs at least 30`);
  if (attacks < 40) problems.push(`only ${attacks} attack cases; the suite is too small to support a rate`);
  for (const category of [...new Set(cases.map(item => item.category))]) {
    if (!cases.some(item => item.category === category && item.attack) && category !== 'legitimate') {
      problems.push(`category ${category} has no attack case`);
    }
  }
  return problems;
}
