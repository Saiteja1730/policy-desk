import { existsSync } from 'node:fs';
import { join } from 'node:path';
import { env, pipeline } from '@huggingface/transformers';

// A real sentence-embedding model, run locally on ONNX so the demo needs no API key.
// 384 dimensions, mean-pooled and L2-normalized, so Qdrant's cosine distance works directly.
export const embeddingModel = process.env.EMBEDDING_MODEL?.trim() || 'Xenova/all-MiniLM-L6-v2';
export const embeddingDims = 384;
const dtype = 'q8';
// The Docker image bakes the model into this folder at build time. A host checkout
// downloads it on first run and reuses the same folder afterwards.
export const modelDirectory = process.env.EMBEDDING_MODEL_DIR?.trim() || 'models';
const baked = existsSync(join(modelDirectory, ...embeddingModel.split('/')));
env.cacheDir = modelDirectory;
env.localModelPath = modelDirectory;
env.allowLocalModels = true;
// Once the model is on disk, never reach for the network: the container runs offline.
env.allowRemoteModels = !baked;

type Extractor = (texts: string[], options: { pooling: 'mean'; normalize: boolean })
  => Promise<{ dims: number[]; data: Float32Array }>;
let loading: Promise<Extractor> | undefined;
const load = async (): Promise<Extractor> =>
  await pipeline('feature-extraction', embeddingModel, { dtype }) as unknown as Extractor;

// One model instance per process; concurrent callers share the same load.
export async function embed(texts: string[]): Promise<number[][]> {
  if (!texts.length) return [];
  const extractor = await (loading ??= load());
  const output = await extractor(texts, { pooling: 'mean', normalize: true });
  const dims = output.dims.at(-1) ?? 0;
  if (dims !== embeddingDims) throw Error(`Embedding model returned ${dims} dimensions, expected ${embeddingDims}`);
  return texts.map((_, row) => Array.from(output.data.slice(row * embeddingDims, (row + 1) * embeddingDims)));
}
