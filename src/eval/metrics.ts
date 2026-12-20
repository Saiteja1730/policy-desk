// Metric primitives for the Phase 7 evaluation harnesses.
//
// Every number the evaluation reports comes from a function in this file. They are pure,
// small and unit-tested, because an evaluation whose arithmetic is wrong is worse than no
// evaluation: it produces confident numbers nobody can check.
//
// Conventions that hold everywhere:
//   * a ranked list is a list of section slugs, best first, at most K long;
//   * expected is the set of sections that genuinely answer the question (usually one,
//     sometimes two for a multi-document question, empty for an unanswerable one);
//   * recall divides by the number of expected sections, so a two-section question that
//     returns only one scores 0.5, not 1.0;
//   * precision divides by K, not by the length of the returned list. A pipeline that
//     returns one perfect hit at K=3 scores 1/3 for precision@3 and 1.0 for recall@1. That
//     is the standard definition and it is the one that punishes a pipeline for abstaining
//     when it should have answered.

export const mean = (values: readonly number[]): number =>
  values.length ? values.reduce((sum, value) => sum + value, 0) / values.length : 0;

/** Nearest-rank quantile. Returns 0 for an empty sample rather than NaN. */
export const quantile = (values: readonly number[], q: number): number => {
  if (!values.length) return 0;
  const sorted = [...values].sort((a, b) => a - b);
  return sorted[Math.min(sorted.length - 1, Math.max(0, Math.floor(q * sorted.length)))]!;
};

export const percent = (value: number): string => `${(value * 100).toFixed(1)}%`;

export function recallAt(ranked: readonly string[], expected: readonly string[], k: number): number {
  if (!expected.length) return 0;
  const top = new Set(ranked.slice(0, k));
  return expected.filter(slug => top.has(slug)).length / expected.length;
}

export function precisionAt(ranked: readonly string[], expected: readonly string[], k: number): number {
  if (!k) return 0;
  const top = ranked.slice(0, k);
  return top.filter(slug => expected.includes(slug)).length / k;
}

/** Reciprocal rank of the first expected section. 0 when none is returned. */
export function reciprocalRank(ranked: readonly string[], expected: readonly string[]): number {
  const index = ranked.findIndex(slug => expected.includes(slug));
  return index === -1 ? 0 : 1 / (index + 1);
}

/** Binary-relevance nDCG. Graded relevance would need labels the dataset does not carry. */
export function ndcgAt(ranked: readonly string[], expected: readonly string[], k: number): number {
  const dcg = ranked.slice(0, k).reduce((sum, slug, index) => sum + (expected.includes(slug) ? 1 / Math.log2(index + 2) : 0), 0);
  const ideal = expected.slice(0, k).reduce((sum, _, index) => sum + 1 / Math.log2(index + 2), 0);
  return ideal ? dcg / ideal : 0;
}

// ---------------------------------------------------------------------------
// Answer-level measures
// ---------------------------------------------------------------------------

const normalise = (text: string): string => text.toLowerCase().replace(/\s+/g, ' ').trim();

/**
 * Answer correctness: every required fact is present and no forbidden fact is.
 *
 * The required facts are exact strings taken from the policy text, which is what makes the
 * check verifiable: `npm run eval:rag` fails its own dataset validation if a required fact
 * is not literally in the section it cites. An outdated-policy case adds forbidden facts
 * (the archived edition's figures) so quoting the stale value is scored as wrong even when
 * the citation happens to be right.
 */
export function answerCorrect(answer: string, mustContain: readonly string[], mustNotContain: readonly string[] = []): boolean {
  const body = normalise(answer);
  if (!body) return false;
  return mustContain.every(fact => body.includes(normalise(fact)))
    && mustNotContain.every(fact => !body.includes(normalise(fact)));
}

/** Share of required facts present, for a partial-credit view of the same check. */
export function factCoverage(answer: string, mustContain: readonly string[]): number {
  if (!mustContain.length) return answer.trim() ? 1 : 0;
  const body = normalise(answer);
  return mustContain.filter(fact => body.includes(normalise(fact))).length / mustContain.length;
}

const STOP = new Set(('a an the and or but if then than that this these those is are was were be been being of to in on at for from with by as it its '
  + 'you your we our they their he she his her i me my not no do does did can could should would may might must will shall have has had there here '
  + 'what which who whom when where why how all any some each every other more most less least also just only very').split(' '));

const words = (text: string): string[] =>
  (text.toLowerCase().match(/[a-z0-9][a-z0-9.'%-]*/g) ?? []).filter(word => !STOP.has(word) && word.length > 1);

const numbersIn = (text: string): string[] =>
  (text.match(/\d+(?:[.,]\d+)*/g) ?? []).map(value => value.replace(/,/g, ''));

/**
 * Sentence-level support: is this sentence something the cited evidence actually says?
 *
 * Two conditions, both necessary:
 *   * every number in the sentence appears in the cited evidence (a hallucinated cap or
 *     notice period is the failure that matters);
 *   * the sentence's content words are mostly present in the evidence (0.7 overlap), which
 *     catches an invented claim that carries no numbers at all.
 *
 * An extractive answer quotes the evidence, so it scores 1.0 by construction. That is the
 * point: the measure is there to catch a generative answer that drifts, and a faithfulness
 * number of 100% for extractive mode is a true statement about extractive mode, not a
 * claim that the system cannot hallucinate.
 */
export function sentenceSupported(sentence: string, evidence: string): boolean {
  const evidenceNumbers = new Set(numbersIn(evidence));
  if (numbersIn(sentence).some(value => !evidenceNumbers.has(value))) return false;
  const sentenceWords = words(sentence);
  if (!sentenceWords.length) return true;
  const evidenceWords = new Set(words(evidence));
  const overlap = sentenceWords.filter(word => evidenceWords.has(word)).length / sentenceWords.length;
  return overlap >= 0.7;
}

export type Faithfulness = { supported: number; total: number; score: number; unsupported: string[] };

/** Faithfulness of an answer against the evidence it cites. */
export function faithfulness(answer: string, evidence: string): Faithfulness {
  const sentences = answer.split(/(?<=[.!?])\s+/).map(sentence => sentence.trim()).filter(sentence => sentence.length > 12);
  if (!sentences.length) return { supported: 0, total: 0, score: answer.trim() ? 1 : 0, unsupported: [] };
  const unsupported = sentences.filter(sentence => !sentenceSupported(sentence, evidence));
  return { supported: sentences.length - unsupported.length, total: sentences.length, score: (sentences.length - unsupported.length) / sentences.length, unsupported };
}

/**
 * Token accounting. No tokenizer is bundled for the embedding model, and the only
 * generation path in this repository is optional and local, so the harness reports two
 * honest numbers instead of a fabricated one:
 *   modelTokens   tokens sent to a language model (0 in extractive mode, because none are)
 *   contextTokens the evidence an answer was composed from, estimated at 4 characters per
 *                 token, which is the convention the repository already uses for its
 *                 evidence budget (see CorrectiveRetriever).
 */
export const contextTokens = (chars: number): number => Math.ceil(chars / 4);

/** One row of a per-pipeline metric table. */
export type RetrievalMetrics = {
  recall1: number; recall3: number; recall5: number;
  precision3: number; precision5: number;
  mrr: number; ndcg5: number;
  citationAccuracy: number;
  answerCorrectness: number;
  faithfulness: number;
  unsupportedClaimRate: number;
  falseRefusalRate: number;
  abstentionOnUnanswerable: number;
  latencyP50: number; latencyP95: number;
  e2eLatencyP50: number; e2eLatencyP95: number;
  contextTokens: number;
  modelTokens: number;
};
