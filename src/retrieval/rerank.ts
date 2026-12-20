import { AutoModelForSequenceClassification, AutoTokenizer, env } from '@huggingface/transformers';
import { modelDirectory } from '../embed.js';
import type { Scored } from './types.js';

// Cross-encoder reranking.
//
// A bi-encoder embeds the question and the passage separately, so it never sees them
// together. A cross-encoder scores the pair jointly, which is much better at deciding
// whether a passage actually answers the question - and much too slow to run over the whole
// corpus. So it runs on the fused shortlist only.
//
// The model is ms-marco-MiniLM-L-6-v2, run locally on ONNX. It emits a single logit, so the
// score is its sigmoid: 1.0 is "this passage answers the query", 0.0 is "it does not".
// (transformers.js's text-classification pipeline applies softmax to that single logit and
// always reports 1.0, which is why the logits are read directly here.)

export type RerankDoc = { chunkId: string; text: string };

export type Reranker = {
  readonly name: string;
  rerank(query: string, docs: readonly RerankDoc[]): Promise<Scored[]>;
};

/** Keeps the incoming order. Used when reranking is deliberately off, and by tests. */
export const noopReranker: Reranker = {
  name: 'none',
  rerank: async (_query, docs) => docs.map((doc, index) => ({ chunkId: doc.chunkId, score: 1 / (index + 1) })),
};

export const DEFAULT_RERANK_MODEL = 'Xenova/ms-marco-MiniLM-L-6-v2';

const cache = new Map<string, Promise<Reranker>>();

export function loadCrossEncoder(options: { modelId?: string; maxLength?: number } = {}): Promise<Reranker> {
  const modelId = options.modelId ?? DEFAULT_RERANK_MODEL;
  const key = `${modelId}:${options.maxLength ?? 256}`;
  const existing = cache.get(key);
  if (existing) return existing;
  const loading = (async (): Promise<Reranker> => {
    env.cacheDir = modelDirectory;
    env.localModelPath = modelDirectory;
    env.allowLocalModels = true;
    // Once the weights are on disk this never reaches the network again.
    env.allowRemoteModels = true;
    const tokenizer = await AutoTokenizer.from_pretrained(modelId);
    const model = await AutoModelForSequenceClassification.from_pretrained(modelId, { dtype: 'fp32' });
    const maxLength = options.maxLength ?? 256;
    return {
      name: `cross-encoder:${modelId.split('/').at(-1)}`,
      async rerank(query: string, docs: readonly RerankDoc[]): Promise<Scored[]> {
        const scored: Scored[] = [];
        for (const doc of docs) {
          const inputs = tokenizer(query, { text_pair: doc.text, padding: true, truncation: true, max_length: maxLength });
          const output = await model(inputs);
          const logit = Number(output.logits.data[0] ?? Number.NEGATIVE_INFINITY);
          scored.push({ chunkId: doc.chunkId, score: 1 / (1 + Math.exp(-logit)) });
        }
        return scored.sort((a, b) => b.score - a.score || a.chunkId.localeCompare(b.chunkId));
      },
    };
  })();
  cache.set(key, loading);
  return loading;
}
