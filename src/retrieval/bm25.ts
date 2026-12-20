import { terms } from '../policies.js';
import type { Chunk, Scored } from './types.js';

// Okapi BM25 over the child chunks.
//
// Why it is here: embeddings match meaning but blur exact tokens. A question about the
// "5 working days" notice period, or about a specific system name, is answered by the
// section that contains those tokens, and a small bi-encoder can rank a thematically
// similar section above it. BM25 is the cheap, deterministic counterweight; reciprocal
// rank fusion combines the two without pretending their scores share a scale.
//
// The tokenizer is the same one the legacy pipeline uses (aliases, stop words, plural
// folding), so a comparison between pipelines is not secretly a comparison of tokenizers.

export type Bm25Options = { k1?: number; b?: number };

export class Bm25Index {
  readonly name = 'bm25';
  private readonly k1: number;
  private readonly b: number;
  private readonly postings = new Map<string, Map<string, number>>();
  private readonly lengths = new Map<string, number>();
  private readonly ids: string[] = [];
  private readonly avgLength: number;

  constructor(chunks: readonly Chunk[], options: Bm25Options = {}) {
    this.k1 = options.k1 ?? 1.2;
    this.b = options.b ?? 0.75;
    let total = 0;
    for (const chunk of chunks) {
      const tokens = terms(`${chunk.heading} ${chunk.text}`);
      this.ids.push(chunk.chunkId);
      this.lengths.set(chunk.chunkId, tokens.length);
      total += tokens.length;
      for (const token of tokens) {
        const posting = this.postings.get(token) ?? new Map<string, number>();
        posting.set(chunk.chunkId, (posting.get(chunk.chunkId) ?? 0) + 1);
        this.postings.set(token, posting);
      }
    }
    this.avgLength = this.ids.length ? total / this.ids.length : 0;
  }

  get size(): number { return this.ids.length; }

  /** Ranked chunk ids for a query. Chunks matching no query term are not returned at all. */
  search(query: string, limit = 20): Scored[] {
    const queryTerms = [...new Set(terms(query))];
    const scores = new Map<string, number>();
    const documents = this.ids.length;
    for (const token of queryTerms) {
      const posting = this.postings.get(token);
      if (!posting) continue;
      const df = posting.size;
      // Lucene-style idf: never negative, so a term present in most chunks cannot punish them.
      const idf = Math.log(1 + (documents - df + 0.5) / (df + 0.5));
      for (const [chunkId, tf] of posting) {
        const length = this.lengths.get(chunkId) ?? 0;
        const norm = 1 - this.b + this.b * (length / (this.avgLength || 1));
        const score = idf * ((tf * (this.k1 + 1)) / (tf + this.k1 * norm));
        scores.set(chunkId, (scores.get(chunkId) ?? 0) + score);
      }
    }
    return [...scores.entries()]
      .map(([chunkId, score]) => ({ chunkId, score }))
      .sort((a, b) => b.score - a.score || a.chunkId.localeCompare(b.chunkId))
      .slice(0, limit);
  }
}
