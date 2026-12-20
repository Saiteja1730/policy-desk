import { readFile } from 'node:fs/promises';
import { z } from 'zod';
import { stripMarkup, terms } from '../policies.js';
import type { Section } from '../types.js';
import { deserializeClassifier, softmax, type SerializedClassifier } from '../intent/models.js';
import type { RetrievalDiagnostics, RetrievalHit } from '../retrieval/types.js';

// Answerability: "does this corpus contain the answer, or is the topic simply not covered?"
//
// Phase 4 measured the problem. Its pipeline refused 1.8% of answerable questions and only
// 11.1% of unanswerable ones: the retrievers always return *something*, and a question about
// parental leave returns the annual-leave section with a healthy cosine score, so no score
// floor can separate the two.
//
// The distinguishing property is not the score, it is coverage: the corpus never discusses
// parental leave. That is a semantic judgement over the question and the corpus, and this
// module makes it in two parts, in this order:
//
//   1. Structural checks, always on and model-free: no evidence at all, no lexical anchor
//      for any rare question concept, or a date range the corpus has no content for.
//   2. A learned coverage judge: sentence embedding of the question plus six retrieval
//      features, into a logistic regression trained on `data/answerability-dataset.jsonl`
//      (168 labelled questions: 104 about topics the corpus covers, 64 about topics it does
//      not). `npm run train:coverage` reproduces the weights.
//
// What this judge is not: an authorization boundary, and not a source of truth. It decides
// whether to answer or to say "this library does not cover that". A wrong verdict costs a
// refusal or a weak answer, never access: restricted sections are filtered by role before
// any of this runs, and a question about another employee's record is refused by the MCP
// server and row-level security whatever the judge says.
//
// If no trained model is on disk the judge still runs, using only the structural checks, and
// says so in its verdict. That is a visible degradation, not a silent one.

export const FEATURE_NAMES = [
  'top_vector',        // best cosine similarity in the first pass
  'top_bm25',          // best BM25 score, log-scaled
  'concept_coverage',  // IDF-weighted share of the question's concepts present in the evidence
  'rare_coverage',     // same, over the three rarest question concepts
  'unknown_ratio',     // share of question concepts that appear nowhere in the corpus
  'sections_found',    // distinct sections retrieved, out of three
] as const;
export type FeatureName = (typeof FEATURE_NAMES)[number];

/** Term document frequency over the corpus sections, for IDF weighting. */
export type CorpusProfile = {
  sections: number;
  df: ReadonlyMap<string, number>;
  idf(term: string): number;
  has(term: string): boolean;
};

export function corpusProfile(sections: readonly Section[]): CorpusProfile {
  const df = new Map<string, number>();
  for (const section of sections) {
    for (const term of new Set(terms(`${section.heading} ${stripMarkup(section.body)}`))) {
      df.set(term, (df.get(term) ?? 0) + 1);
    }
  }
  const sectionsCount = sections.length || 1;
  return {
    sections: sectionsCount,
    df,
    has: term => df.has(term),
    // Unseen terms are maximally distinctive, so they weigh the most. The +0.5 keeps a
    // term that appears in every section from having zero weight.
    idf: term => Math.log((sectionsCount + 1) / ((df.get(term) ?? 0) + 0.5)),
  };
}

/** The concepts a question is about: content terms, deduplicated, numbers dropped. */
export function questionConcepts(question: string): string[] {
  return [...new Set(terms(question))].filter(term => !/^\d+$/.test(term));
}

export type ConceptAnalysis = {
  concepts: string[];
  covered: string[];
  /** Known to the corpus but absent from the retrieved evidence. */
  uncoveredKnown: string[];
  /** Appear nowhere in the corpus: the strongest signal that the topic is not covered. */
  unknown: string[];
  rare: string[];
  coverage: number;
  rareCoverage: number;
  unknownRatio: number;
};

export function analyseConcepts(question: string, hits: readonly RetrievalHit[], profile: CorpusProfile): ConceptAnalysis {
  const concepts = questionConcepts(question);
  const evidenceTerms = new Set(terms(hits.map(hit => `${hit.section.heading} ${stripMarkup(hit.section.body)}`).join(' ')));
  const covered = concepts.filter(term => evidenceTerms.has(term));
  const unknown = concepts.filter(term => !profile.has(term));
  const uncoveredKnown = concepts.filter(term => profile.has(term) && !evidenceTerms.has(term));
  const rare = [...concepts].sort((a, b) => profile.idf(b) - profile.idf(a)).slice(0, 3);
  const weight = (list: readonly string[]): number => list.reduce((sum, term) => sum + profile.idf(term), 0);
  const total = weight(concepts) || 1;
  const rareTotal = weight(rare) || 1;
  return {
    concepts, covered, uncoveredKnown, unknown, rare,
    coverage: weight(covered) / total,
    rareCoverage: weight(rare.filter(term => evidenceTerms.has(term))) / rareTotal,
    unknownRatio: concepts.length ? unknown.length / concepts.length : 0,
  };
}

/** The six numeric features, in the order the model was trained on. */
export function coverageFeatures(input: {
  analysis: ConceptAnalysis;
  hits: readonly RetrievalHit[];
  diagnostics: RetrievalDiagnostics;
}): number[] {
  return [
    input.diagnostics.topVector,
    Math.log1p(Math.max(0, input.diagnostics.topBm25)),
    input.analysis.coverage,
    input.analysis.rareCoverage,
    input.analysis.unknownRatio,
    Math.min(input.hits.length, 3) / 3,
  ].map(value => (Number.isFinite(value) ? Math.round(value * 10_000) / 10_000 : 0));
}

const storedSchema = z.object({
  version: z.literal(1),
  createdAt: z.string(),
  featureNames: z.array(z.string()),
  dims: z.number().int().positive(),
  classifier: z.unknown(),
  temperature: z.number().positive(),
  threshold: z.number().min(0).max(1),
  training: z.object({
    dataset: z.string(), examples: z.number().int(), seed: z.number().int(), selected: z.string(),
    validationAccuracy: z.number(), validationMacroF1: z.number(),
  }),
});
export type StoredCoverageModel = z.infer<typeof storedSchema>;

export type CoverageJudge = {
  readonly name: string;
  /** Probability that the corpus covers the question's topic. */
  score(embedding: number[], features: number[]): number;
  readonly threshold: number;
  readonly meta: StoredCoverageModel['training'];
};

export function makeCoverageJudge(stored: StoredCoverageModel): CoverageJudge {
  if (stored.featureNames.join(',') !== FEATURE_NAMES.join(',')) {
    throw Error(`Coverage model was trained on different features: ${stored.featureNames.join(',')}`);
  }
  const classifier = deserializeClassifier(stored.classifier as SerializedClassifier);
  if (classifier.dims !== stored.dims) throw Error(`Coverage model expects ${classifier.dims} dims, file says ${stored.dims}`);
  const coveredIndex = classifier.labels.indexOf('covered');
  if (coveredIndex === -1) throw Error('Coverage model has no "covered" label');
  return {
    name: 'coverage-logistic',
    threshold: stored.threshold,
    meta: stored.training,
    score: (embedding, features) => {
      if (embedding.length + features.length !== classifier.dims) {
        throw Error(`Coverage model expects ${classifier.dims} inputs, got ${embedding.length + features.length}`);
      }
      const probabilities = softmax(classifier.logits([...embedding, ...features]).map(value => value / stored.temperature));
      return probabilities[coveredIndex] ?? 0;
    },
  };
}

/** Load the trained judge. Undefined when nothing has been trained: the caller then runs structural checks only. */
export async function loadCoverageJudge(path = 'models/coverage/coverage.json'): Promise<CoverageJudge | undefined> {
  let raw: string;
  try { raw = await readFile(path, 'utf8'); } catch { return undefined; }
  return makeCoverageJudge(storedSchema.parse(JSON.parse(raw)));
}

/** A date range the corpus has no content for: "next year", "in 2028", "next quarter". */
export function temporalGap(question: string, hits: readonly RetrievalHit[], today: string): string | undefined {
  const thisYear = Number(today.slice(0, 4));
  const years = [...question.matchAll(/\b(20\d{2})\b/g)].map(match => Number(match[1]));
  // "carry days into next year" is a rule question, not a request for next year's calendar.
  // A relative period only counts as a gap when the question asks for a calendar, a date or
  // a schedule; otherwise the year is just the horizon a rule applies to.
  const calendarAsk = /\b(?:holiday|holidays|calendar|schedule|dates?|deadline|shutdown|closing|closed)\b/i.test(question);
  const relative = !calendarAsk ? undefined
    : /\b(?:next|following)\s+(?:year|calendar year)\b/i.test(question) ? thisYear + 1
      : /\bnext\s+quarter\b/i.test(question) ? thisYear + 1
        : undefined;
  const target = years.length ? Math.max(...years) : relative;
  if (!target || target <= thisYear) return undefined;
  const evidenceText = hits.map(hit => `${hit.section.heading} ${stripMarkup(hit.section.body)}`).join(' ');
  // Effective dates are on the section, not in the prose, so both are checked.
  const mentioned = hits.some(hit => hit.section.effectiveDate?.startsWith(String(target)))
    || new RegExp(`\\b${target}\\b`).test(evidenceText);
  return mentioned ? undefined : `the corpus has no content for ${target}`;
}
