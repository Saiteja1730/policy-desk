// Sentence embeddings, with two interchangeable backends.
//
//   local  (default) - a sentence-embedding model run in this process on ONNX. No API key,
//                      no network at run time, but it costs a few hundred MB of RSS.
//   hf-api           - Hugging Face's hosted Inference API. Nothing is loaded in the
//                      process, which is what lets the app fit a 512 MB instance; the cost
//                      is a network round trip per batch and a token.
//
// Both return 384-dimension vectors, mean-pooled and L2-normalized, so Qdrant's cosine
// distance works the same either way and a collection built by one backend is readable by
// the other.
import { existsSync } from 'node:fs';
import { join } from 'node:path';

export const embeddingModel = process.env.EMBEDDING_MODEL?.trim() || 'Xenova/all-MiniLM-L6-v2';
export const embeddingDims = 384;
const dtype = 'q8';
// The Docker image bakes the model into this folder at build time. A host checkout
// downloads it on first run and reuses the same folder afterwards.
export const modelDirectory = process.env.EMBEDDING_MODEL_DIR?.trim() || 'models';

export type EmbeddingBackend = 'local' | 'hf-api' | 'cohere';
const configuredBackend = process.env.EMBEDDING_BACKEND?.trim();
export const embeddingBackend: EmbeddingBackend =
  configuredBackend === 'hf-api' ? 'hf-api' : configuredBackend === 'cohere' ? 'cohere' : 'local';

// The hosted model is the sentence-transformers original; the local one is its ONNX port.
const apiModel = process.env.EMBEDDING_API_MODEL?.trim() || 'sentence-transformers/all-MiniLM-L6-v2';
const apiUrl = process.env.EMBEDDING_API_URL?.trim() || `https://api-inference.huggingface.co/models/${apiModel}`;
const apiToken = process.env.HF_TOKEN?.trim();
const apiTimeoutMs = Number(process.env.EMBEDDING_API_TIMEOUT_MS ?? 20_000);

type Extractor = (texts: string[], options: { pooling: 'mean'; normalize: boolean })
  => Promise<{ dims: number[]; data: Float32Array }>;
let loading: Promise<Extractor> | undefined;

// The local runtime is imported lazily so the hf-api backend never loads onnxruntime into
// the process. Importing it at the top would keep the very memory we are trying to save.
async function loadLocal(): Promise<Extractor> {
  const { env, pipeline } = await import('@huggingface/transformers');
  const baked = existsSync(join(modelDirectory, ...embeddingModel.split('/')));
  env.cacheDir = modelDirectory;
  env.localModelPath = modelDirectory;
  env.allowLocalModels = true;
  // Once the model is on disk, never reach for the network: the container runs offline.
  env.allowRemoteModels = !baked;
  return await pipeline('feature-extraction', embeddingModel, { dtype }) as unknown as Extractor;
}

function normalize(vector: number[]): number[] {
  const norm = Math.sqrt(vector.reduce((sum, value) => sum + value * value, 0));
  return norm === 0 ? vector : vector.map(value => value / norm);
}

async function embedLocal(texts: string[]): Promise<number[][]> {
  const extractor = await (loading ??= loadLocal());
  const output = await extractor(texts, { pooling: 'mean', normalize: true });
  const dims = output.dims.at(-1) ?? 0;
  if (dims !== embeddingDims) throw Error(`Embedding model returned ${dims} dimensions, expected ${embeddingDims}`);
  return texts.map((_, row) => Array.from(output.data.slice(row * embeddingDims, (row + 1) * embeddingDims)));
}

async function embedRemote(texts: string[]): Promise<number[][]> {
  if (!apiToken) throw Error('EMBEDDING_BACKEND=hf-api needs HF_TOKEN');
  for (let attempt = 0; attempt < 3; attempt++) {
    const response = await fetch(apiUrl, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${apiToken}` },
      body: JSON.stringify({ inputs: texts, options: { wait_for_model: true } }),
      signal: AbortSignal.timeout(apiTimeoutMs),
    });
    // A cold model answers 503 with an estimated load time; waiting and retrying is the
    // documented behaviour, and it happens once per process in practice.
    if (response.status === 503 || response.status === 429) {
      const retryAfter = Number(response.headers.get('retry-after') ?? 5);
      await new Promise(resolve => setTimeout(resolve, Math.min(retryAfter, 20) * 1000));
      continue;
    }
    if (!response.ok) {
      const detail = (await response.text()).slice(0, 300);
      throw Error(`Hugging Face embeddings failed: ${response.status} ${detail}`);
    }
    const payload = await response.json() as number[][] | number[];
    const rows = Array.isArray(payload[0]) ? payload as number[][] : [payload as number[]];
    if (rows.length !== texts.length) throw Error(`Hugging Face returned ${rows.length} vectors for ${texts.length} inputs`);
    return rows.map(normalize);
  }
  throw Error('Hugging Face embeddings unavailable after three attempts');
}

// --- Cohere --------------------------------------------------------------------------
// The same 384 dimensions as the local model, so a collection built by either backend is
// readable by the other. Cohere distinguishes document and query embeddings; this function
// serves both sides of retrieval, so everything goes in as a document - the conservative
// choice: query-to-document scoring still works, it is just not the tuned pairing.
const cohereKey = process.env.COHERE_API_KEY?.trim();
const cohereEmbedModel = process.env.COHERE_EMBED_MODEL?.trim() || 'embed-english-light-v3.0';
const cohereEmbedUrl = process.env.COHERE_EMBED_URL?.trim() || 'https://api.cohere.com/v2/embed';

async function embedCohere(texts: string[]): Promise<number[][]> {
  if (!cohereKey) throw Error('EMBEDDING_BACKEND=cohere needs COHERE_API_KEY');
  const out: number[][] = [];
  // The endpoint accepts at most 96 texts per request.
  for (let start = 0; start < texts.length; start += 96) {
    const batch = texts.slice(start, start + 96);
    const response = await fetch(cohereEmbedUrl, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${cohereKey}` },
      body: JSON.stringify({ model: cohereEmbedModel, texts: batch, input_type: 'search_document', embedding_types: ['float'] }),
      signal: AbortSignal.timeout(apiTimeoutMs),
    });
    if (!response.ok) {
      const detail = (await response.text()).slice(0, 300);
      throw Error(`Cohere embeddings failed: ${response.status} ${detail}`);
    }
    const payload = await response.json() as { embeddings?: { float?: number[][] } };
    const rows = payload.embeddings?.float;
    if (!rows || rows.length !== batch.length) throw Error('Cohere returned an unexpected embedding shape');
    out.push(...rows.map(normalize));
  }
  return out;
}

export async function embed(texts: string[]): Promise<number[][]> {
  if (!texts.length) return [];
  const vectors = embeddingBackend === 'hf-api'
    ? await embedRemote(texts)
    : embeddingBackend === 'cohere'
      ? await embedCohere(texts)
      : await embedLocal(texts);
  for (const vector of vectors) {
    if (vector.length !== embeddingDims) throw Error(`Embedding returned ${vector.length} dimensions, expected ${embeddingDims}`);
  }
  return vectors;
}
