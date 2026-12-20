import { z } from 'zod';
import type { AccessLevel } from '../policies.js';
import type { Chunk, Scored } from './types.js';

// Vector retrieval.
//
// Two implementations of one interface: Qdrant, which is what the application runs, and an
// in-memory cosine index, which lets the unit tests exercise fusion and reranking without a
// vector store. Both take the same authorization filter, so a caller cannot accidentally
// skip it by swapping the store.

export type VectorSearcher = {
  readonly name: string;
  search(vector: number[], limit: number, allowed: readonly AccessLevel[], todayTs: number): Promise<Scored[]>;
};

export const isVisible = (chunk: Chunk, allowed: readonly AccessLevel[], todayTs: number): boolean =>
  chunk.current && chunk.effectiveTs <= todayTs && allowed.includes(chunk.accessLevel);

export class InMemoryVectorSearcher implements VectorSearcher {
  readonly name = 'vector-memory';
  private readonly vectors = new Map<string, number[]>();

  constructor(chunks: readonly Chunk[], vectors: readonly number[][]) {
    if (chunks.length !== vectors.length) throw Error('vector index needs one vector per chunk');
    chunks.forEach((chunk, index) => this.vectors.set(chunk.chunkId, vectors[index]!));
    this.chunks = chunks;
  }

  private readonly chunks: readonly Chunk[];

  async search(vector: number[], limit: number, allowed: readonly AccessLevel[], todayTs: number): Promise<Scored[]> {
    const scored: Scored[] = [];
    for (const chunk of this.chunks) {
      if (!isVisible(chunk, allowed, todayTs)) continue;
      const candidate = this.vectors.get(chunk.chunkId);
      if (!candidate) continue;
      let dot = 0;
      for (let i = 0; i < vector.length; i++) dot += vector[i]! * candidate[i]!;
      scored.push({ chunkId: chunk.chunkId, score: dot });
    }
    return scored.sort((a, b) => b.score - a.score || a.chunkId.localeCompare(b.chunkId)).slice(0, limit);
  }
}

const queryResponse = z.object({
  result: z.object({ points: z.array(z.object({ id: z.union([z.number().int(), z.string()]), score: z.number() })) }),
});
const collectionInfo = z.object({ result: z.object({ config: z.object({ params: z.object({ vectors: z.object({ size: z.number().int() }) }) }) }) });

export class QdrantVectorSearcher implements VectorSearcher {
  readonly name = 'vector-qdrant';

  private constructor(
    private readonly url: string,
    private readonly collection: string,
    private readonly byId: Map<number, string>,
    private readonly apiKey?: string,
  ) {}

  static async connect(options: {
    url: string; collection: string; chunks: readonly Chunk[]; vectors: readonly number[][]; dims: number; apiKey?: string;
  }): Promise<QdrantVectorSearcher> {
    const base = options.url.replace(/\/+$/, '');
    const path = `/collections/${options.collection}`;
    const call = (route: string, method: string, body?: unknown) => fetch(base + route, {
      method,
      headers: { 'Content-Type': 'application/json', ...(options.apiKey ? { 'api-key': options.apiKey } : {}) },
      body: body === undefined ? undefined : JSON.stringify(body),
      redirect: 'error',
      signal: AbortSignal.timeout(4500),
    });

    let ready = false;
    for (let attempt = 0; attempt < 20; attempt++) {
      try { ready = (await call('/readyz', 'GET')).ok; } catch { /* wait for startup */ }
      if (ready) break;
      await new Promise(resolve => setTimeout(resolve, 1000));
    }
    if (!ready) throw Error('Qdrant is not ready');

    const create = async () => {
      const created = await call(path, 'PUT', { vectors: { size: options.dims, distance: 'Cosine' } });
      if (!created.ok && created.status !== 409) throw Error('Could not create the chunk collection');
    };
    const exists = await call(path, 'GET');
    if (exists.status === 404) await create();
    else if (!exists.ok) throw Error('Could not inspect the chunk collection');
    else {
      const info = collectionInfo.safeParse(await exists.json().catch(() => undefined));
      if (info.success && info.data.result.config.params.vectors.size !== options.dims) {
        await call(path, 'DELETE');
        await create();
      }
    }

    if (options.vectors.length !== options.chunks.length) throw Error('chunk index needs one vector per chunk');
    const indexed = await call(`${path}/points?wait=true`, 'PUT', {
      points: options.chunks.map((chunk, index) => ({
        id: chunk.id,
        vector: options.vectors[index],
        // Only what filtering needs. The text is never read back from the store: the cited
        // passage always comes from the local corpus, so a tampered payload cannot author
        // an answer or a link.
        payload: {
          chunkId: chunk.chunkId, sectionId: chunk.sectionId, doc: chunk.doc, slug: chunk.slug,
          accessLevel: chunk.accessLevel, current: chunk.current, effectiveTs: chunk.effectiveTs,
        },
      })),
    });
    if (!indexed.ok) throw Error('Could not index policy chunks');

    return new QdrantVectorSearcher(base, options.collection, new Map(options.chunks.map(chunk => [chunk.id, chunk.chunkId])), options.apiKey);
  }

  async search(vector: number[], limit: number, allowed: readonly AccessLevel[], todayTs: number): Promise<Scored[]> {
    const response = await fetch(`${this.url}/collections/${this.collection}/points/query`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', ...(this.apiKey ? { 'api-key': this.apiKey } : {}) },
      body: JSON.stringify({
        query: vector,
        limit,
        with_payload: false,
        // Authorization is a filter on the query itself, not a post-processing step: a
        // disallowed section is never a candidate, so it cannot leak through a limit or a
        // re-ranking pass that forgets to re-check.
        filter: {
          must: [
            { key: 'accessLevel', match: { any: [...allowed] } },
            { key: 'current', match: { value: true } },
            { key: 'effectiveTs', range: { lte: todayTs } },
          ],
        },
      }),
      redirect: 'error',
      signal: AbortSignal.timeout(4500),
    });
    if (!response.ok) throw Error('Policy vector search unavailable');
    const parsed = queryResponse.parse(await response.json());
    return parsed.result.points.flatMap(point => {
      const chunkId = typeof point.id === 'number' ? this.byId.get(point.id) : undefined;
      return chunkId ? [{ chunkId, score: point.score }] : [];
    });
  }
}
