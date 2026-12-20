import type { Embedder } from '../search.js';
import { stripMarkup, terms } from '../policies.js';
import type { Section } from '../types.js';
import type { Role } from '../db/roles.js';
import {
  analyseConcepts, corpusProfile, coverageFeatures, temporalGap,
  type ConceptAnalysis, type CorpusProfile, type CoverageJudge,
} from '../answerability/judge.js';
import type { RetrievalHit, RetrievalResult } from './types.js';

// Corrective retrieval.
//
// Phase 4 was one shot: retrieve, fuse, rerank, answer. That is enough when the first pass
// finds the right section, and it is why the unanswerable questions got confident answers -
// nothing ever asked whether the evidence was actually sufficient.
//
// This wraps the same Phase 4 retriever in a bounded loop:
//
//   retrieve -> judge -> (insufficient?) -> rewrite -> retrieve again -> merge -> judge -> ...
//
// Three things are bounded on purpose: the number of attempts (default 3: the first pass and
// two corrections), a character budget for evidence that the answer is composed from, and a
// per-attempt candidate limit. There is no unbounded agent loop here, and the loop cannot
// run forever even if a rewrite keeps producing new text: `attempts` is a counter in the
// state, not a while(true).
//
// The judge is deliberately separate from the retriever. It has to be able to say "the
// evidence is not good enough", which a component that only ranks candidates never does.

/** Anything that can retrieve: the Phase 4 pipeline, or a test double. */
export type Retriever = { retrieve(question: string, options: { role: Role; today?: string; limit?: number }): Promise<RetrievalResult> };

export type Contradiction = {
  concept: string;
  unit: string;
  values: { value: string; section: string; sentence: string }[];
};

export type SufficiencyVerdict = {
  sufficient: boolean;
  /**
   * True when the model-free checks pass: evidence exists, no temporal gap, and either the
   * judge scored it or every rare question concept has a lexical anchor. Exposed so an
   * evaluation can sweep the judge threshold without re-running retrieval.
   */
  structural: boolean;
  /** Probability the corpus covers the topic, when a trained judge is loaded. */
  pCovered?: number;
  threshold?: number;
  judge: string;
  reasons: string[];
  analysis?: ConceptAnalysis;
  contradictions: Contradiction[];
  temporalGap?: string;
};

export type CorrectionAttempt = {
  attempt: number;
  query: string;
  hits: number;
  top: string | null;
  sufficient: boolean;
  pCovered?: number;
  reasons: string[];
};

export type CorrectiveResult = {
  hits: RetrievalHit[];
  /** Diagnostics from the last attempt, so a caller can log one coherent record. */
  diagnostics: RetrievalResult['diagnostics'];
  verdict: SufficiencyVerdict;
  attempts: CorrectionAttempt[];
  budget: { chars: number; limit: number };
};

export type CorrectiveDeps = {
  retriever: Retriever;
  /** Authorized sections, used for the corpus profile. Pass exactly what retrieval may see. */
  sections: readonly Section[];
  embed?: Embedder;
  judge?: CoverageJudge;
  profile?: CorpusProfile;
  /** Default 3 attempts in total: the first pass plus two corrections. */
  maxAttempts?: number;
  /** Characters of evidence the final answer may be composed from. ~4 chars per token. */
  evidenceBudgetChars?: number;
  limit?: number;
  today?: string;
  /** Override the judge's stored operating point. Used by the evaluation sweep, not in production. */
  threshold?: number;
};

const numbers = /\d+(?:[.,]\d+)*/g;

/**
 * Contradictory policy sections.
 *
 * Two current sections that state a different figure for the same measured concept are a
 * real editorial fault, and answering from one of them silently is worse than saying so. The
 * check is deliberately narrow: same concept term, same unit, different value. It will not
 * catch every conflict (prose is not a database) and it does not try to.
 */
export function findContradictions(hits: readonly RetrievalHit[]): Contradiction[] {
  const unitPattern = /\b(\d+(?:\.\d+)?)\s*(working days?|days?|weeks?|months?|hours?|per cent|percent|%)\b/gi;
  const amountPattern = /(?:₹|rs\.?|inr)\s*([\d,]+(?:\.\d+)?)/gi;
  type Fact = { concept: string; unit: string; value: string; section: string; sentence: string };
  const facts: Fact[] = [];
  for (const hit of hits) {
    const headingTerms = new Set(terms(hit.section.heading));
    for (const sentence of stripMarkup(hit.section.body).split(/(?<=[.!?])\s+/)) {
      const sentenceTerms = terms(sentence);
      const concept = sentenceTerms.find(term => headingTerms.has(term)) ?? sentenceTerms[0];
      if (!concept) continue;
      for (const match of sentence.matchAll(unitPattern)) {
        facts.push({ concept, unit: match[2]!.toLowerCase().replace(/s$/, ''), value: match[1]!, section: hit.section.slug, sentence: sentence.trim() });
      }
      for (const match of sentence.matchAll(amountPattern)) {
        facts.push({ concept, unit: 'inr', value: match[1]!.replace(/,/g, ''), section: hit.section.slug, sentence: sentence.trim() });
      }
    }
  }
  const grouped = new Map<string, Fact[]>();
  for (const fact of facts) {
    const key = `${fact.concept}|${fact.unit}`;
    grouped.set(key, [...(grouped.get(key) ?? []), fact]);
  }
  const contradictions: Contradiction[] = [];
  for (const [key, group] of grouped) {
    const distinct = new Set(group.map(fact => fact.value));
    // Two sections, two different figures, same concept and unit.
    if (distinct.size < 2) continue;
    const sections = new Set(group.map(fact => fact.section));
    if (sections.size < 2) continue;
    const [concept, unit] = key.split('|') as [string, string];
    contradictions.push({ concept, unit, values: group.map(fact => ({ value: fact.value, section: fact.section, sentence: fact.sentence })).slice(0, 4) });
  }
  return contradictions.slice(0, 3);
}

/** Words that carry no topic, so an uncovered one is not evidence that a topic is missing. */
const generic = new Set([
  'work', 'day', 'time', 'year', 'month', 'week', 'hour', 'thing', 'way', 'people', 'person',
  'need', 'want', 'get', 'give', 'take', 'make', 'do', 'does', 'can', 'could', 'should', 'would',
  'how', 'what', 'when', 'where', 'who', 'why', 'which', 'much', 'many', 'often', 'long', 'early',
  'last', 'next', 'this', 'that', 'these', 'those', 'back', 'over', 'into', 'through', 'within',
  'after', 'before', 'during', 'again', 'still', 'also', 'just', 'only', 'even', 'very', 'more',
  'most', 'less', 'least', 'other', 'another', 'any', 'all', 'some', 'each', 'every', 'both',
  'allow', 'available', 'possible', 'require', 'required', 'rule', 'process', 'procedure',
  'policy', 'policies', 'company', 'employee', 'employees', 'office', 'team', 'manager',
  'someone', 'something', 'anyone', 'everything', 'nothing', 'please', 'tell', 'know', 'ask',
  'apply', 'applies', 'applied', 'happen', 'happens', 'start', 'stop', 'keep', 'let', 'put',
  'come', 'go', 'say', 'see', 'look', 'find', 'use', 'used', 'using', 'help', 'supported',
]);

/**
 * Rewrite for the correction pass: add the vocabulary of the sections the first pass
 * retrieved. This is the standard "expand the query with retrieved context" move, and it is
 * deterministic: no model sees the question, so nothing a user typed can change the rewrite
 * policy. The original question is always kept as the first variant, so a rewrite can only
 * add candidates, never remove the ones the first pass found.
 */
export function expandQuery(question: string, hits: readonly RetrievalHit[], missing: readonly string[]): string[] {
  const headingTerms = hits.slice(0, 2).flatMap(hit => terms(hit.section.heading));
  const extra = [...new Set(headingTerms)].filter(term => !question.toLowerCase().includes(term)).slice(0, 8);
  const variants: string[] = [];
  if (extra.length) variants.push(`${question} ${extra.join(' ')}`);
  // A concept the corpus knows but the evidence missed is worth naming explicitly.
  const named = missing.filter(term => !generic.has(term)).slice(0, 3);
  if (named.length) variants.push(`${question} ${named.join(' ')}`);
  return [...new Set(variants)];
}

const mergeHits = (attempts: readonly RetrievalHit[][], limit: number): RetrievalHit[] => {
  const bySlug = new Map<string, RetrievalHit>();
  for (const hits of attempts) {
    for (const hit of hits) {
      const existing = bySlug.get(hit.section.slug);
      // Keep the best-scoring version of each section, and its earliest position.
      if (!existing || hit.score > existing.score) bySlug.set(hit.section.slug, hit);
    }
  }
  const ordered = [...bySlug.values()].sort((a, b) => b.score - a.score);
  return ordered.slice(0, limit);
};

const withinBudget = (hits: readonly RetrievalHit[], limit: number): RetrievalHit[] => {
  const kept: RetrievalHit[] = [];
  let used = 0;
  for (const hit of hits) {
    const size = hit.passage.length;
    if (kept.length && used + size > limit) continue;
    kept.push(hit);
    used += size;
  }
  return kept;
};

export class CorrectiveRetriever {
  private readonly deps: Required<Omit<CorrectiveDeps, 'embed' | 'judge' | 'profile' | 'threshold'>> & Pick<CorrectiveDeps, 'embed' | 'judge' | 'profile'> & { threshold?: number };
  private readonly profile: CorpusProfile;

  constructor(deps: CorrectiveDeps) {
    if (!deps.sections.length) throw Error('corrective retrieval needs the authorized section list');
    this.deps = {
      retriever: deps.retriever,
      sections: deps.sections,
      embed: deps.embed,
      judge: deps.judge,
      profile: deps.profile,
      maxAttempts: Math.min(Math.max(deps.maxAttempts ?? 3, 1), 5),
      evidenceBudgetChars: deps.evidenceBudgetChars ?? 6000,
      limit: deps.limit ?? 3,
      today: deps.today ?? new Date().toISOString().slice(0, 10),
      threshold: deps.threshold,
    };
    this.profile = deps.profile ?? corpusProfile(deps.sections);
  }

  /** Judge one set of evidence. Exposed so a test can assert a verdict without a loop. */
  async assess(question: string, hits: readonly RetrievalHit[], diagnostics: RetrievalResult['diagnostics']): Promise<SufficiencyVerdict> {
    const reasons: string[] = [];
    const contradictions = findContradictions(hits);
    const gap = temporalGap(question, hits, this.deps.today);
    if (!hits.length) return { sufficient: false, structural: false, judge: 'structural', reasons: ['no authorized evidence'], contradictions, temporalGap: gap };
    const analysis = analyseConcepts(question, hits, this.profile);
    const judge = this.deps.judge;

    let pCovered: number | undefined;
    if (judge && this.deps.embed) {
      try {
        const [vector] = await this.deps.embed([question]);
        if (vector?.length) pCovered = judge.score(vector, coverageFeatures({ analysis, hits, diagnostics }));
      } catch { reasons.push('coverage judge unavailable'); }
    }

    if (gap) reasons.push(gap);
    if (contradictions.length) reasons.push(`contradictory evidence on ${contradictions.map(item => item.concept).join(', ')}`);
    // A question with no lexical anchor at all in the evidence is the one structural signal
    // that is safe on its own: every rare concept is missing, so nothing on topic matched.
    const anchored = analysis.rareCoverage > 0 || analysis.coverage > 0;
    if (!anchored) reasons.push('no question concept appears in the retrieved evidence');
    const threshold = this.deps.threshold ?? judge?.threshold ?? 0.5;
    if (pCovered !== undefined && judge) {
      if (pCovered < threshold) reasons.push(`coverage judge scored ${pCovered.toFixed(2)} against a ${threshold} floor`);
    } else if (anchored && !gap) {
      // No trained judge: fall back to the structural rule and say so in the verdict.
      reasons.push('no trained coverage judge; structural checks only');
    }

    // With a trained judge, the judge decides and the anchor check is only a reason. Without
    // one, the anchor check is all there is. A question with no shared vocabulary can still be
    // on topic ("my machine vanished from the hotel room" is the lost-laptop section), so the
    // anchor check must not be the final word when a model can judge it properly.
    const sufficient = !gap && (judge && pCovered !== undefined ? pCovered >= threshold : anchored);
    const structural = !gap && (pCovered !== undefined ? true : anchored);
    return { sufficient, structural, pCovered, threshold, judge: judge?.name ?? 'structural', reasons, analysis, contradictions, temporalGap: gap };
  }

  async retrieve(question: string, options: { role: Role; limit?: number }): Promise<CorrectiveResult> {
    const limit = options.limit ?? this.deps.limit;
    const attempts: CorrectionAttempt[] = [];
    const collected: RetrievalHit[][] = [];
    let queries = [question];
    let last: RetrievalResult | undefined;
    let verdict: SufficiencyVerdict | undefined;

    for (let attempt = 1; attempt <= this.deps.maxAttempts; attempt++) {
      const query = queries[attempt - 1] ?? queries.at(-1) ?? question;
      last = await this.deps.retriever.retrieve(query, { role: options.role, today: this.deps.today, limit });
      collected.push(last.hits);
      const merged = mergeHits(collected, limit);
      verdict = await this.assess(question, merged, last.diagnostics);
      attempts.push({
        attempt, query, hits: merged.length, top: merged[0]?.section.slug ?? null,
        sufficient: verdict.sufficient, pCovered: verdict.pCovered, reasons: verdict.reasons,
      });
      if (verdict.sufficient) break;
      // Stop when there is nothing left to try, or the budget is spent.
      const spent = merged.reduce((sum, hit) => sum + hit.passage.length, 0);
      if (attempt === this.deps.maxAttempts || spent >= this.deps.evidenceBudgetChars) break;
      const rewrites = expandQuery(question, merged, verdict.analysis?.uncoveredKnown ?? []);
      const next = rewrites.filter(candidate => !queries.includes(candidate))[0];
      if (!next) break;
      queries = [...queries, next];
    }

    const merged = mergeHits(collected, limit);
    const finalHits = verdict?.sufficient ? withinBudget(merged, this.deps.evidenceBudgetChars) : [];
    const budgetUsed = finalHits.reduce((sum, hit) => sum + hit.passage.length, 0);
    if (!last || !verdict) throw Error('corrective retrieval ran no attempts');
    return {
      hits: finalHits,
      diagnostics: { ...last.diagnostics, abstained: !verdict.sufficient },
      verdict,
      attempts,
      budget: { chars: budgetUsed, limit: this.deps.evidenceBudgetChars },
    };
  }
}
