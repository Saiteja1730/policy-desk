import { modelDirectory } from '../embed.js';
import type { Scored } from './types.js';

// Cross-encoder reranking, with two interchangeable backends.
//
// A bi-encoder embeds the question and the passage separately, so it never sees them
// together. A cross-encoder scores the pair jointly, which is much better at deciding
// whether a passage actually answers the question - and much too slow to run over the whole
// corpus. So it runs on the fused shortlist only.
//
//   local  (default) - ms-marco-MiniLM-L-6-v2 on ONNX inside this process.
//   hf-api           - the same cross-encoder on Hugging Face's hosted Inference API. The
//                      model is not loaded here at all, which is the point: on a 512 MB
//                      instance the local weights do not fit alongside everything else.
//
// The model emits a single logit, so the score is its sigmoid: 1.0 is "this passage answers
// the query", 0.0 is "it does not". (transformers.js's text-classification pipeline applies
// softmax to that single logit and always reports 1.0, which is why the logits are read
// directly here.)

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

export type RerankBackend = 'local' | 'hf-api' | 'cohere';
const configuredRerank = process.env.RERANK_BACKEND?.trim();
export const rerankBackend: RerankBackend =
  configuredRerank === 'hf-api' ? 'hf-api' : configuredRerank === 'cohere' ? 'cohere' : 'local';

const cache = new Map<string, Promise<Reranker>>();

const order = (docs: readonly RerankDoc[]): Scored[] =>
  docs.map((doc, index) => ({ chunkId: doc.chunkId, score: 1 / (index + 1) }));

// --- hosted -------------------------------------------------------------------------
const apiModel = process.env.RERANK_API_MODEL?.trim() || 'cross-encoder/ms-marco-MiniLM-L-6-v2';
const apiUrl = process.env.RERANK_API_URL?.trim() || `https://api-inference.huggingface.co/models/${apiModel}`;
const apiToken = process.env.HF_TOKEN?.trim();
const apiTimeoutMs = Number(process.env.RERANK_API_TIMEOUT_MS ?? 20_000);

/** Read either `[{score}]` or `[[{label, score}]]` into one score per pair. */
function readScores(payload: unknown, expected: number): number[] {
  const rows = Array.isArray(payload) ? payload : [];
  const flat = rows.map(row => (Array.isArray(row) ? row[0] : row)) as Array<Record<string, unknown>>;
  const scores = flat.map(row => {
    if (typeof row?.score === 'number') return row.score;
    const logit = row?.logit ?? row?.logits;
    return typeof logit === 'number' ? 1 / (1 + Math.exp(-logit)) : Number.NaN;
  });
  if (scores.length !== expected || scores.some(value => Number.isNaN(value))) {
    throw Error(`unexpected reranker response: ${JSON.stringify(payload).slice(0, 200)}`);
  }
  return scores;
}

function loadHosted(modelId: string): Promise<Reranker> {
  return Promise.resolve({
    name: `cross-encoder:${modelId.split('/').at(-1)}@hf-api`,
    async rerank(query: string, docs: readonly RerankDoc[]): Promise<Scored[]> {
      if (!apiToken) return order(docs);
      const inputs = docs.map(doc => [query, doc.text]);
      for (let attempt = 0; attempt < 3; attempt++) {
        try {
          const response = await fetch(apiUrl, {
            method: 'POST',
            headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${apiToken}` },
            body: JSON.stringify({ inputs, options: { wait_for_model: true } }),
            signal: AbortSignal.timeout(apiTimeoutMs),
          });
          if (response.status === 503 || response.status === 429) {
            const retryAfter = Number(response.headers.get('retry-after') ?? 5);
            await new Promise(resolve => setTimeout(resolve, Math.min(retryAfter, 20) * 1000));
            continue;
          }
          if (!response.ok) throw Error(`status ${response.status}`);
          const scores = readScores(await response.json(), docs.length);
          return docs
            .map((doc, index) => ({ chunkId: doc.chunkId, score: scores[index]! }))
            .sort((a, b) => b.score - a.score || a.chunkId.localeCompare(b.chunkId));
        } catch {
          // A reranker is an ordering improvement, not a correctness requirement: if the
          // hosted model cannot answer, keep the fused order rather than fail the request.
          if (attempt === 2) return order(docs);
          await new Promise(resolve => setTimeout(resolve, 1000));
        }
      }
      return order(docs);
    },
  });
}

// --- Cohere -------------------------------------------------------------------------
// The same idea as the hosted Hugging Face path, against Cohere's rerank endpoint: it scores
// every (query, passage) pair jointly and returns a relevance score per document.
const cohereKey = process.env.COHERE_API_KEY?.trim();
const cohereRerankModel = process.env.COHERE_RERANK_MODEL?.trim() || 'rerank-english-v3.0';
const cohereRerankUrl = process.env.COHERE_RERANK_URL?.trim() || 'https://api.cohere.com/v2/rerank';

function loadCohere(): Promise<Reranker> {
  return Promise.resolve({
    name: `cross-encoder:${cohereRerankModel}@cohere`,
    async rerank(query: string, docs: readonly RerankDoc[]): Promise<Scored[]> {
      if (!cohereKey) return order(docs);
      for (let attempt = 0; attempt < 3; attempt++) {
        try {
          const response = await fetch(cohereRerankUrl, {
            method: 'POST',
            headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${cohereKey}` },
            body: JSON.stringify({ model: cohereRerankModel, query, documents: docs.map(doc => doc.text), top_n: docs.length }),
            signal: AbortSignal.timeout(apiTimeoutMs),
          });
          if (response.status === 429 || response.status === 503) {
            await new Promise(resolve => setTimeout(resolve, 2000 * (attempt + 1)));
            continue;
          }
          if (!response.ok) throw Error(`status ${response.status}`);
          const payload = await response.json() as { results?: Array<{ index: number; relevance_score: number }> };
          const results = payload.results;
          if (!Array.isArray(results) || results.length !== docs.length) throw Error('unexpected rerank shape');
          return results
            .map(result => ({ chunkId: docs[result.index]!.chunkId, score: result.relevance_score }))
            .sort((a, b) => b.score - a.score || a.chunkId.localeCompare(b.chunkId));
        } catch {
          if (attempt === 2) return order(docs);
          await new Promise(resolve => setTimeout(resolve, 1000));
        }
      }
      return order(docs);
    },
  });
}

// --- local --------------------------------------------------------------------------
function loadLocal(modelId: string, maxLength: number): Promise<Reranker> {
  return (async (): Promise<Reranker> => {
    // Imported lazily: the hf-api backend must not pull onnxruntime into the process.
    const { AutoModelForSequenceClassification, AutoTokenizer, env } = await import('@huggingface/transformers');
    env.cacheDir = modelDirectory;
    env.localModelPath = modelDirectory;
    env.allowLocalModels = true;
    // Once the weights are on disk this never reaches the network again.
    env.allowRemoteModels = true;
    const tokenizer = await AutoTokenizer.from_pretrained(modelId);
    const model = await AutoModelForSequenceClassification.from_pretrained(modelId, { dtype: 'fp32' });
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
}

export function loadCrossEncoder(options: { modelId?: string; maxLength?: number } = {}): Promise<Reranker> {
  const modelId = options.modelId ?? (rerankBackend === 'hf-api' ? apiModel : DEFAULT_RERANK_MODEL);
  const key = `${rerankBackend}:${modelId}:${options.maxLength ?? 256}`;
  const existing = cache.get(key);
  if (existing) return existing;
  const loading = rerankBackend === 'hf-api'
    ? loadHosted(modelId)
    : rerankBackend === 'cohere'
      ? loadCohere()
      : loadLocal(modelId, options.maxLength ?? 256);
  cache.set(key, loading);
  return loading;
}
