import type { AccessLevel } from '../policies.js';
import type { Citation, Section } from '../types.js';

// Shared shapes for the retrieval layer.

/** A child chunk: the unit that is embedded and searched. */
export type Chunk = {
  /** Numeric id, because Qdrant point ids must be integers or UUIDs. */
  id: number;
  /** Stable string id: document#section#child. */
  chunkId: string;
  sectionId: number;
  doc: string;
  slug: string;
  heading: string;
  title: string;
  text: string;
  page: number;
  version: string;
  effectiveDate: string;
  /** Epoch seconds, so Qdrant can range-filter on it without parsing dates. */
  effectiveTs: number;
  department: string;
  accessLevel: AccessLevel;
  current: boolean;
};

/** A ranked candidate. `score` means whatever the producing stage means by it. */
export type Scored = { chunkId: string; score: number };

/** One returned section, with the passage that answered and the citation for it. */
export type RetrievalHit = {
  chunk: Chunk;
  section: Section;
  score: number;
  rerankScore?: number;
  citation: Citation;
  passage: string;
};

export type RetrievalDiagnostics = {
  method: string;
  queries: string[];
  variants: string[];
  subQuestions: string[];
  candidates: { vector: number; bm25: number; fused: number; reranked: number; authorized: number };
  /** Rerank score of the top candidate (the reranker's sigmoid, 0 when reranking is off). */
  topScore: number;
  /** Raw signals for the top candidate, so abstention can be explained. */
  topVector: number;
  topBm25: number;
  abstained: boolean;
  /**
   * Set when a dependency failed and retrieval continued without it. A hosted embedder that
   * is rate-limited or briefly down lands here: the keyword half of the fusion still runs,
   * so the answer is cited from policy text rather than the request failing.
   */
  degraded?: string;
  timingsMs: Record<string, number>;
};

export type RetrievalResult = { hits: RetrievalHit[]; diagnostics: RetrievalDiagnostics };
