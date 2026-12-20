import type { Identity } from '../db/roles.js';
import type { Embedder } from '../search.js';
import { sourceFor } from '../policies.js';
import type { CorpusSnapshot } from '../policy/store.js';
import { retrievalCacheKey, type CacheConfig, type CachePolicy, type CacheScope, type CachedHit, type CachedVerdict, type RetrievalCache } from '../cache/retrieval-cache.js';
import { allowedAccessLevels } from './authorize.js';
import { Bm25Index } from './bm25.js';
import { CHUNKER_VERSION, chunkText } from './chunk.js';
import { compressPassage } from './compress.js';
import { CorrectiveRetriever } from './corrective.js';
import { HybridRetriever } from './pipeline.js';
import { noopReranker, type Reranker } from './rerank.js';
import type { Chunk } from './types.js';
import type { VectorStore } from '../indexing/vector-store.js';
import type { CoverageJudge } from '../answerability/judge.js';
import type { VectorSearcher } from './vector.js';
import type { Section } from '../types.js';

// Evidence retrieval over the active corpus, with the retrieval cache in front of it.
//
// The service owns one snapshot at a time. `use(snapshot)` swaps it and rebuilds the retriever
// over the new chunks, which is what happens after an activation; requests that started
// before the swap finish on the snapshot they began with.
//
// The cache is checked before retrieval and written after it. A hit is rehydrated from the
// current snapshot - the cache stores chunk ids and scores, never text - so a chunk that no
// longer exists is a miss, not a stale citation.

export type Evidence = { section: Section; citation: ReturnType<typeof sourceFor>; passage: string };

export type EvidenceVerdict = {
  sufficient: boolean;
  pCovered?: number;
  reasons: string[];
  contradictions: string[];
};

export type EvidenceResult = {
  evidence: Evidence[];
  verdict: EvidenceVerdict;
  /** Where the evidence came from: the cache or a fresh retrieval. Diagnostics only. */
  source: 'cache' | 'retrieval' | 'cache-unavailable';
  method: string;
  /**
   * What the ranking actually did, for the trace. Scores and candidate counts only: no
   * passage text, so this can be logged and stored without redaction.
   */
  diagnostics: {
    candidates: { vector: number; bm25: number; fused: number; reranked: number; authorized: number };
    scores: { id: string; fused: number; rerank: number }[];
    topScore: number;
    abstained: boolean;
    durationMs: number;
    corrections: number;
  };
};

export type EvidenceServiceDeps = {
  embed: Embedder;
  vectors: VectorStore;
  reranker?: Reranker;
  cache?: RetrievalCache;
  snapshot: CorpusSnapshot;
  embeddingModel: string;
  cacheable?: (question: string) => boolean;
  judge?: CoverageJudge;
  maxAttempts?: number;
  evidenceBudgetChars?: number;
  logger?: (event: Record<string, unknown>) => void;
};

/** A question that asks for the employee's own records is not cached. */
export const personalQuestion = (question: string): boolean =>
  /\b(?:my|our|mine)\b[^.?!]{0,60}\b(?:payslip|salary|pay|leave balance|leave request|leave history|ticket|profile|employee id|attendance|reimbursement status)\b/i.test(question)
  || /\b(?:payslip|leave balance|leave history|my tickets?)\b/i.test(question);

class SnapshotVectorSearcher implements VectorSearcher {
  readonly name = 'vector-qdrant';
  constructor(private readonly vectors: VectorStore, private readonly snapshot: () => CorpusSnapshot) {}

  async search(vector: number[], limit: number, allowed: readonly string[], todayTs: number): Promise<{ chunkId: string; score: number }[]> {
    const snapshot = this.snapshot();
    const versionIds = snapshot.versions.map(version => version.versionId);
    if (!versionIds.length) return [];
    // The filter carries the active version ids, so a point from a superseded edition is not
    // a candidate at all - not even one that would have scored highest.
    return await this.vectors.search(vector, limit, { versionIds, accessLevels: allowed, todayTs });
  }
}

export class EvidenceService {
  private snapshot: CorpusSnapshot;
  private retriever: HybridRetriever;
  private corrective: CorrectiveRetriever;
  private readonly vectors: VectorStore;

  constructor(private readonly deps: EvidenceServiceDeps) {
    this.snapshot = deps.snapshot;
    this.vectors = deps.vectors;
    this.retriever = this.build(this.snapshot);
    this.corrective = this.buildCorrective(this.retriever, this.snapshot);
  }

  private build(snapshot: CorpusSnapshot): HybridRetriever {
    return new HybridRetriever({
      chunks: snapshot.chunks,
      sections: snapshot.sections,
      embed: this.deps.embed,
      vector: new SnapshotVectorSearcher(this.vectors, () => this.snapshot),
      bm25: new Bm25Index(snapshot.chunks),
      reranker: this.deps.reranker ?? noopReranker,
      rerankMode: 'fuse',
      multiQuery: true,
    });
  }

  private buildCorrective(retriever: HybridRetriever, snapshot: CorpusSnapshot): CorrectiveRetriever {
    return new CorrectiveRetriever({
      retriever, sections: snapshot.sections, embed: this.deps.embed, judge: this.deps.judge,
      maxAttempts: this.deps.maxAttempts ?? 3,
      evidenceBudgetChars: this.deps.evidenceBudgetChars ?? 6000,
    });
  }

  get method(): string { return this.retriever.method; }
  get current(): CorpusSnapshot { return this.snapshot; }

  /** Swap the corpus. Called after an activation, and by a test directly. */
  use(snapshot: CorpusSnapshot): void {
    this.snapshot = snapshot;
    this.retriever = this.build(snapshot);
    this.corrective = this.buildCorrective(this.retriever, snapshot);
  }

  private cacheInputs(identity: Identity, question: string): { key: string; scope: CacheScope; policy: CachePolicy; config: CacheConfig } {
    const scope: CacheScope = {
      employeeId: identity.employeeId, role: identity.role, accessLevels: allowedAccessLevels(identity.role),
    };
    const policy: CachePolicy = { epoch: this.snapshot.epoch, fingerprint: this.snapshot.fingerprint };
    const config: CacheConfig = {
      method: this.retriever.method, limit: 3, today: this.snapshot.today,
      embeddingModel: this.deps.embeddingModel, chunkerVersion: CHUNKER_VERSION, reranker: this.deps.reranker?.name ?? 'none',
    };
    return { key: retrievalCacheKey({ query: question, scope, policy, config }), scope, policy, config };
  }

  private rehydrate(hits: readonly CachedHit[], question: string): Evidence[] | undefined {
    const chunkById = new Map(this.snapshot.chunks.map(chunk => [chunk.chunkId, chunk]));
    const sectionById = new Map(this.snapshot.sections.map(section => [section.id, section]));
    const evidence: Evidence[] = [];
    for (const hit of hits) {
      const chunk = chunkById.get(hit.chunkId);
      if (!chunk) continue;
      const section = sectionById.get(chunk.sectionId);
      if (!section) continue;
      evidence.push({ section, citation: sourceFor(section), passage: compressPassage(question, section, chunkText(chunk)) });
    }
    return evidence.length ? evidence : undefined;
  }

  async retrieve(question: string, identity: Identity): Promise<EvidenceResult> {
    const cache = this.deps.cache;
    const cacheable = cache ? (this.deps.cacheable ?? (q => !personalQuestion(q)))(question) : false;
    const inputs = cache ? this.cacheInputs(identity, question) : undefined;

    if (cache && inputs && cacheable) {
      const cached = await cache.get(inputs.key, { scope: inputs.scope, policy: inputs.policy }).catch(error => {
        this.deps.logger?.({ level: 'warn', event: 'retrieval_cache_read_failed', detail: (error as Error).message });
        return undefined;
      });
      if (cached) {
        const evidence = this.rehydrate(cached.hits, question);
        if (evidence) {
          return {
            evidence,
            verdict: cached.verdict ?? { sufficient: true, reasons: ['cached'], contradictions: [] },
            source: 'cache', method: this.retriever.method,
            diagnostics: {
              candidates: { vector: 0, bm25: 0, fused: cached.hits.length, reranked: 0, authorized: 0 },
              scores: cached.hits.slice(0, 5).map(hit => ({ id: hit.chunkId, fused: hit.score, rerank: hit.rerankScore ?? 0 })),
              topScore: cached.hits[0]?.rerankScore ?? cached.hits[0]?.score ?? 0,
              abstained: cached.verdict ? !cached.verdict.sufficient : false,
              durationMs: 0, corrections: 0,
            },
          };
        }
        // The corpus moved under the entry: treat it as a miss and let retrieval run.
      }
    }

    const result = await this.corrective.retrieve(question, { role: identity.role, limit: 3 });
    const evidence: Evidence[] = result.hits.map(hit => ({ section: hit.section, citation: hit.citation, passage: hit.passage }));
    const verdict: EvidenceVerdict = {
      sufficient: result.verdict.sufficient,
      pCovered: result.verdict.pCovered,
      reasons: result.verdict.reasons,
      contradictions: result.verdict.contradictions.map(item => item.concept),
    };
    if (cache && inputs && cacheable && evidence.length) {
      const hits: CachedHit[] = result.hits.map(hit => ({
        chunkId: hit.chunk.chunkId, score: hit.score, rerankScore: hit.rerankScore ?? 0,
      }));
      await cache.set(inputs.key, { hits, verdict }, { scope: inputs.scope, policy: inputs.policy, cacheable })
        .catch(error => {
          this.deps.logger?.({ level: 'warn', event: 'retrieval_cache_write_failed', detail: (error as Error).message });
          return false;
        });
    }
    return {
      evidence, verdict,
      source: cache ? 'retrieval' : 'cache-unavailable',
      method: this.retriever.method,
      diagnostics: {
        candidates: result.diagnostics.candidates,
        scores: result.hits.slice(0, 5).map(hit => ({
          id: hit.chunk.chunkId, fused: Number(hit.score.toFixed(4)), rerank: Number((hit.rerankScore ?? 0).toFixed(4)),
        })),
        topScore: result.diagnostics.topScore,
        abstained: result.diagnostics.abstained,
        durationMs: Math.round(result.diagnostics.timingsMs.total ?? 0),
        corrections: Math.max(0, result.attempts.length - 1),
      },
    };
  }
}
