import type { Scored } from './types.js';

// Reciprocal Rank Fusion.
//
// Vector scores are cosine similarities in [-1, 1]; BM25 scores are unbounded and depend on
// the query's term frequencies. Adding them, or normalising them, invites one retriever to
// dominate on a query where its scale happens to be large. RRF only looks at positions:
// each list contributes 1/(k + rank), so a document that both retrievers put near the top
// wins, and a document that one retriever loves but the other ignores cannot outrank it.

export const RRF_K = 60;

export function reciprocalRankFusion(lists: readonly (readonly Scored[])[], k = RRF_K): Scored[] {
  const fused = new Map<string, number>();
  for (const list of lists) {
    list.forEach((item, index) => {
      fused.set(item.chunkId, (fused.get(item.chunkId) ?? 0) + 1 / (k + index + 1));
    });
  }
  return [...fused.entries()]
    .map(([chunkId, score]) => ({ chunkId, score }))
    .sort((a, b) => b.score - a.score || a.chunkId.localeCompare(b.chunkId));
}
