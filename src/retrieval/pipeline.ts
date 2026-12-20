import { sourceFor } from '../policies.js';
import type { Role } from '../db/roles.js';
import type { Embedder } from '../search.js';
import type { Section } from '../types.js';
import { allowedAccessLevels, filterAuthorized } from './authorize.js';
import { Bm25Index } from './bm25.js';
import { chunkText } from './chunk.js';
import { compressPassage } from './compress.js';
import { reciprocalRankFusion } from './fusion.js';
import { noopReranker, type Reranker } from './rerank.js';
import { planQuery } from './rewrite.js';
import type { Chunk, RetrievalDiagnostics, RetrievalHit, RetrievalResult, Scored } from './types.js';
import type { VectorSearcher } from './vector.js';

// The hybrid retrieval pipeline.
//
//   authorize -> rewrite -> multi-query -> vector + BM25 -> RRF -> rerank -> parent -> compress
//
// Each stage is separable and testable. The order matters:
//   * authorization comes first, so a section the role cannot see never enters an index, a
//     candidate list or a reranker batch;
//   * fusion happens before reranking, so the cross-encoder only ever sees the shortlist
//     that both retrievers already agree on;
//   * the answer and the citation come from the parent section, while ranking happens on
//     children, so a precise match still cites a complete section with a page number.
//
// Reranking has two modes, and the choice is measured rather than assumed:
//   replace  the cross-encoder's order wins outright. Highest precision when it is right,
//            and it loses recall when the reranker does not recognise a paraphrase.
//   fuse     the reranker becomes one more ranked list inside RRF. A confident reranker
//            reorders the top of the list; a reranker that dislikes a legitimate paraphrase
//            cannot delete a section that both retrievers ranked first.
// `npm run eval:retrieval` reports both.

export type RerankMode = 'replace' | 'fuse';

export type RetrieverDeps = {
  chunks: readonly Chunk[];
  sections: readonly Section[];
  embed: Embedder;
  vector: VectorSearcher;
  bm25?: Bm25Index;
  reranker?: Reranker;
  rerankMode?: RerankMode;
  /** Fusion constant. 60 is the value from the original RRF paper. */
  rrfK?: number;
  /** How many candidates each retriever contributes per query variant. */
  perQuery?: number;
  /** How many fused candidates go to the reranker. */
  shortlist?: number;
  /** replace mode: abstain below this rerank score. */
  abstainBelow?: number;
  /** fuse mode: abstain only when every signal is weak. */
  rerankFloor?: number;
  vectorFloor?: number;
  bm25Floor?: number;
  multiQuery?: boolean;
  rewriteWith?: (question: string) => string;
};

export type RetrieveOptions = { role: Role; today?: string; limit?: number };

const unique = (values: readonly string[]): string[] => [...new Set(values.filter(Boolean))];

export class HybridRetriever {
  private readonly deps: Required<Omit<RetrieverDeps, 'bm25' | 'reranker' | 'rewriteWith'>> & Pick<RetrieverDeps, 'bm25' | 'reranker' | 'rewriteWith'>;

  constructor(deps: RetrieverDeps) {
    if (!deps.chunks.length) throw Error('retrieval needs at least one chunk');
    this.deps = {
      chunks: deps.chunks,
      sections: deps.sections,
      embed: deps.embed,
      vector: deps.vector,
      bm25: deps.bm25,
      reranker: deps.reranker ?? noopReranker,
      rerankMode: deps.rerankMode ?? 'fuse',
      rrfK: deps.rrfK ?? 60,
      perQuery: deps.perQuery ?? 12,
      shortlist: deps.shortlist ?? 12,
      abstainBelow: deps.abstainBelow ?? 0.5,
      rerankFloor: deps.rerankFloor ?? 0.2,
      vectorFloor: deps.vectorFloor ?? 0.3,
      bm25Floor: deps.bm25Floor ?? 2,
      multiQuery: deps.multiQuery ?? true,
      rewriteWith: deps.rewriteWith,
    };
  }

  get method(): string {
    return ['vector', this.deps.bm25 ? 'bm25' : undefined, 'rrf',
      this.deps.reranker?.name !== 'none' ? `rerank(${this.deps.rerankMode})` : undefined].filter(Boolean).join('+');
  }

  async retrieve(question: string, options: RetrieveOptions): Promise<RetrievalResult> {
    const started = performance.now();
    const timings: Record<string, number> = {};
    const today = options.today ?? new Date().toISOString().slice(0, 10);
    const todayTs = Math.floor(Date.parse(`${today}T23:59:59Z`) / 1000);
    const limit = options.limit ?? 3;
    const allowed = allowedAccessLevels(options.role);

    // 1. Authorization before anything else. The chunk set the retrievers can see is the
    //    chunk set this role is allowed to see.
    const authorized = filterAuthorized(this.deps.chunks, options.role, today);
    const authorizedIds = new Set(authorized.map(chunk => chunk.chunkId));
    const byChunkId = new Map(authorized.map(chunk => [chunk.chunkId, chunk]));

    // 2. Rewrite and expand. Multi-query only adds queries; it never removes the original.
    const plan = planQuery(question, { multiQuery: this.deps.multiQuery, rewriteWith: this.deps.rewriteWith });
    const queries = unique([plan.normalized, ...plan.variants]).slice(0, 4);
    timings.plan = performance.now() - started;

    // 3. Retrieve per query, from both retrievers, and fuse by rank.
    const searchStarted = performance.now();
    const lists: Scored[][] = [];
    let vectorCandidates = 0;
    let bm25Candidates = 0;
    const vectorBest = new Map<string, number>();
    const bm25Best = new Map<string, number>();
    const bm25 = this.deps.bm25 ?? new Bm25Index(authorized);
    let degraded: string | undefined;
    for (const query of queries) {
      // A hosted embedder can be rate-limited (a free tier running out of its monthly calls)
      // or briefly unreachable. Losing the vector half of the fusion degrades ranking; it
      // must not turn a policy question into an error, so retrieval continues on the keyword
      // index and the diagnostics say so.
      try {
        const [vector] = await this.deps.embed([query]);
        if (!vector?.length) throw Error('query embedding is empty');
        const vectorHits = (await this.deps.vector.search(vector, this.deps.perQuery, allowed, todayTs))
          .filter(hit => authorizedIds.has(hit.chunkId));
        vectorCandidates += vectorHits.length;
        for (const hit of vectorHits) vectorBest.set(hit.chunkId, Math.max(vectorBest.get(hit.chunkId) ?? -1, hit.score));
        lists.push(vectorHits);
      } catch (error) {
        degraded = `vector: ${(error as Error).message}`.slice(0, 200);
      }
      const keywordHits = bm25.search(query, this.deps.perQuery).filter(hit => authorizedIds.has(hit.chunkId));
      bm25Candidates += keywordHits.length;
      for (const hit of keywordHits) bm25Best.set(hit.chunkId, Math.max(bm25Best.get(hit.chunkId) ?? 0, hit.score));
      lists.push(keywordHits);
    }
    const fused = reciprocalRankFusion(lists, this.deps.rrfK);
    const fusedScoreOf = new Map(fused.map(hit => [hit.chunkId, hit.score]));
    timings.retrieve = performance.now() - searchStarted;

    // 4. Rerank the shortlist. Both modes only ever see authorized candidates, and the
    //    authorization filter is applied again on what comes back.
    const rerankStarted = performance.now();
    const shortlist = fused.slice(0, this.deps.shortlist)
      .flatMap(hit => {
        const chunk = byChunkId.get(hit.chunkId);
        return chunk && authorizedIds.has(chunk.chunkId) ? [chunk] : [];
      });
    const reranked = await this.deps.reranker!.rerank(plan.normalized, shortlist.map(chunk => ({
      chunkId: chunk.chunkId, text: chunkText(chunk),
    })));
    const rerankScoreOf = new Map(reranked.map(hit => [hit.chunkId, hit.score]));

    const ordered: { chunk: Chunk; score: number; fusedScore: number; rerankScore: number }[] = [];
    if (this.deps.rerankMode === 'replace') {
      for (const chunk of shortlist) {
        ordered.push({ chunk, score: rerankScoreOf.get(chunk.chunkId) ?? 0, fusedScore: fusedScoreOf.get(chunk.chunkId) ?? 0, rerankScore: rerankScoreOf.get(chunk.chunkId) ?? 0 });
      }
      ordered.sort((a, b) => b.rerankScore - a.rerankScore || b.fusedScore - a.fusedScore);
    } else {
      const combined = reciprocalRankFusion([fused.slice(0, this.deps.shortlist), reranked], this.deps.rrfK);
      for (const hit of combined) {
        const chunk = byChunkId.get(hit.chunkId);
        if (!chunk || !authorizedIds.has(chunk.chunkId)) continue;
        ordered.push({ chunk, score: hit.score, fusedScore: fusedScoreOf.get(chunk.chunkId) ?? 0, rerankScore: rerankScoreOf.get(chunk.chunkId) ?? 0 });
      }
    }
    timings.rerank = performance.now() - rerankStarted;

    const top = ordered[0];
    // The identity reranker returns 1/rank, which is not evidence about relevance. Treat it
    // as absent so abstention falls back to the two real retrieval signals.
    const rerankerActive = this.deps.reranker?.name !== 'none';
    const topRerank = top?.rerankScore ?? 0;
    const topVector = top ? (vectorBest.get(top.chunk.chunkId) ?? 0) : 0;
    const topBm25 = top ? (bm25Best.get(top.chunk.chunkId) ?? 0) : 0;
    // Abstention. In replace mode the reranker's own score decides. In fuse mode every
    // signal has to be weak before the pipeline refuses, because a single brittle signal
    // (the reranker) is not allowed to veto a section both retrievers ranked first.
    const rerankWeak = rerankerActive ? topRerank < (this.deps.rerankMode === 'replace' ? this.deps.abstainBelow : this.deps.rerankFloor) : true;
    const abstained = !top || (this.deps.rerankMode === 'replace'
      ? rerankerActive && topRerank < this.deps.abstainBelow
      : rerankWeak && topVector < this.deps.vectorFloor && topBm25 < this.deps.bm25Floor);

    // 5. One hit per section: the best-scoring child represents it, the passage is compressed
    //    from the parent, and the citation names document, section, page and version.
    const sectionById = new Map(this.deps.sections.map(section => [section.id, section]));
    const hits: RetrievalHit[] = [];
    const seen = new Set<number>();
    for (const candidate of abstained ? [] : ordered) {
      if (seen.has(candidate.chunk.sectionId)) continue;
      const section = sectionById.get(candidate.chunk.sectionId);
      if (!section) continue;
      // Final authorization gate: role, current version, effective date.
      if (!filterAuthorized([{ accessLevel: section.accessLevel ?? 'internal', current: section.current ?? true, effectiveDate: section.effectiveDate ?? '1970-01-01' }], options.role, today).length) continue;
      seen.add(candidate.chunk.sectionId);
      hits.push({
        chunk: candidate.chunk,
        section,
        score: candidate.score,
        rerankScore: candidate.rerankScore,
        citation: sourceFor(section),
        passage: compressPassage(question, section, candidate.chunk.text),
      });
      if (hits.length >= limit) break;
    }

    const diagnostics: RetrievalDiagnostics = {
      method: this.method,
      queries,
      variants: plan.variants,
      subQuestions: plan.subQuestions,
      candidates: { vector: vectorCandidates, bm25: bm25Candidates, fused: fused.length, reranked: reranked.length, authorized: authorized.length },
      topScore: topRerank,
      topVector,
      topBm25,
      abstained,
      ...(degraded ? { degraded } : {}),
      timingsMs: { ...timings, total: performance.now() - started },
    };
    return { hits, diagnostics };
  }
}
