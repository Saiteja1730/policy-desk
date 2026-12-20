import { z } from 'zod';

// The vector index, behind an interface with two implementations.
//
// Qdrant is what the application runs. The in-memory store is what the tests use, and it is
// not a toy: it applies the same filter (active version ids, allowed access levels, effective
// date) in the same place, so a test that proves isolation against it proves the filter, not
// the storage engine.
//
// The filter is the point. A point carries the version it belongs to, and a search only ever
// looks at versions the caller named. Points from a superseded edition are therefore not
// "deprioritised" - they are not candidates. That is what makes a stale citation impossible
// rather than unlikely.

export type IndexPoint = {
  id: string;
  vector: number[];
  payload: {
    chunkId: string;
    versionId: string;
    documentId: string;
    sectionSlug: string;
    accessLevel: string;
    effectiveTs: number;
    textHash: string;
    current: boolean;
  };
};

export type VectorFilter = {
  /** Active version ids. Never empty: an empty filter must search nothing. */
  versionIds: readonly string[];
  accessLevels: readonly string[];
  todayTs: number;
};

export type VectorHit = { chunkId: string; score: number };

export interface VectorStore {
  readonly name: string;
  ensure(dims: number): Promise<void>;
  upsert(points: readonly IndexPoint[]): Promise<void>;
  deleteByVersion(versionId: string): Promise<number>;
  countByVersion(versionId: string): Promise<number>;
  search(vector: readonly number[], limit: number, filter: VectorFilter): Promise<VectorHit[]>;
}

const cosine = (a: readonly number[], b: readonly number[]): number => {
  let dot = 0;
  let na = 0;
  let nb = 0;
  for (let index = 0; index < a.length; index++) {
    dot += a[index]! * (b[index] ?? 0);
    na += a[index]! * a[index]!;
    nb += (b[index] ?? 0) ** 2;
  }
  return na && nb ? dot / Math.sqrt(na * nb) : 0;
};

export class MemoryVectorStore implements VectorStore {
  readonly name = 'memory';
  private readonly points = new Map<string, IndexPoint>();

  async ensure(): Promise<void> { /* nothing to create */ }

  async upsert(points: readonly IndexPoint[]): Promise<void> {
    for (const point of points) this.points.set(point.id, point);
  }

  async deleteByVersion(versionId: string): Promise<number> {
    let removed = 0;
    for (const [id, point] of this.points) {
      if (point.payload.versionId === versionId) { this.points.delete(id); removed++; }
    }
    return removed;
  }

  async countByVersion(versionId: string): Promise<number> {
    let count = 0;
    for (const point of this.points.values()) if (point.payload.versionId === versionId) count++;
    return count;
  }

  async search(vector: readonly number[], limit: number, filter: VectorFilter): Promise<VectorHit[]> {
    if (!filter.versionIds.length) return [];
    const versions = new Set(filter.versionIds);
    const levels = new Set(filter.accessLevels);
    const hits: VectorHit[] = [];
    for (const point of this.points.values()) {
      if (!versions.has(point.payload.versionId)) continue;
      if (!levels.has(point.payload.accessLevel)) continue;
      if (point.payload.effectiveTs > filter.todayTs) continue;
      hits.push({ chunkId: point.payload.chunkId, score: cosine(vector, point.vector) });
    }
    return hits.sort((a, b) => b.score - a.score || a.chunkId.localeCompare(b.chunkId)).slice(0, limit);
  }

  /** Test helper: the ids currently stored, so a test can prove a delete happened. */
  ids(): string[] { return [...this.points.keys()].sort(); }
}

const countReply = z.object({ result: z.object({ count: z.number().int() }) });
const searchReply = z.object({
  result: z.object({
    points: z.array(z.object({ score: z.number(), payload: z.object({ chunkId: z.string() }).catchall(z.unknown()).nullish() })),
  }),
});
const collectionInfo = z.object({ result: z.object({ config: z.object({ params: z.object({ vectors: z.object({ size: z.number().int() }) }) }) }) });

export type QdrantOptions = {
  url: string;
  /** Qdrant Cloud API key. Absent for a self-hosted instance. */
  apiKey?: string;
  collection: string;
  dims: number;
  /** Per-request deadline. A slow index update must fail visibly, not hang a worker. */
  timeoutMs?: number;
  readyAttempts?: number;
};

export class QdrantVectorStore implements VectorStore {
  readonly name = 'qdrant';
  private readonly timeoutMs: number;

  constructor(private readonly options: QdrantOptions) {
    this.timeoutMs = options.timeoutMs ?? 8000;
  }

  private get base(): string { return this.options.url.replace(/\/+$/, ''); }
  private get path(): string { return `/collections/${this.options.collection}`; }

  private async call(route: string, method: string, body?: unknown): Promise<Response> {
    return await fetch(this.base + route, {
      method,
      headers: { 'Content-Type': 'application/json', ...(this.options.apiKey ? { 'api-key': this.options.apiKey } : {}) },
      body: body === undefined ? undefined : JSON.stringify(body),
      redirect: 'error',
      signal: AbortSignal.timeout(this.timeoutMs),
    });
  }

  /** Wait for Qdrant, then make sure the collection exists with the right vector size. */
  async ensure(dims: number): Promise<void> {
    let ready = false;
    for (let attempt = 0; attempt < (this.options.readyAttempts ?? 20); attempt++) {
      try { ready = (await this.call('/readyz', 'GET')).ok; } catch { /* wait for startup */ }
      if (ready) break;
      await new Promise(resolve => setTimeout(resolve, 1000));
    }
    if (!ready) throw new Error('Qdrant is not ready');
    const exists = await this.call(this.path, 'GET');
    if (exists.status === 404) {
      const created = await this.call(this.path, 'PUT', { vectors: { size: dims, distance: 'Cosine' } });
      if (!created.ok && created.status !== 409) throw new Error(`Could not create the policy collection (${created.status})`);
      return;
    }
    if (!exists.ok) throw new Error(`Could not inspect the policy collection (${exists.status})`);
    const info = collectionInfo.safeParse(await exists.json().catch(() => undefined));
    if (info.success && info.data.result.config.params.vectors.size !== dims) {
      // A collection built for a different embedding model can only produce wrong answers.
      await this.call(this.path, 'DELETE');
      const created = await this.call(this.path, 'PUT', { vectors: { size: dims, distance: 'Cosine' } });
      if (!created.ok) throw new Error('Could not recreate the policy collection');
    }
  }

  async upsert(points: readonly IndexPoint[]): Promise<void> {
    if (!points.length) return;
    for (let index = 0; index < points.length; index += 64) {
      const batch = points.slice(index, index + 64);
      const response = await this.call(`${this.path}/points?wait=true`, 'PUT', {
        points: batch.map(point => ({ id: point.id, vector: point.vector, payload: point.payload })),
      });
      if (!response.ok) throw new Error(`Qdrant upsert failed (${response.status}): ${(await response.text()).slice(0, 200)}`);
    }
  }

  async deleteByVersion(versionId: string): Promise<number> {
    const response = await this.call(`${this.path}/points/delete?wait=true`, 'POST', {
      filter: { must: [{ key: 'versionId', match: { value: versionId } }] },
    });
    if (!response.ok) throw new Error(`Qdrant delete failed (${response.status})`);
    // Qdrant reports the operation, not a row count; the caller verifies with countByVersion.
    return 0;
  }

  async countByVersion(versionId: string): Promise<number> {
    const response = await this.call(`${this.path}/points/count`, 'POST', {
      filter: { must: [{ key: 'versionId', match: { value: versionId } }] },
      exact: true,
    });
    if (!response.ok) throw new Error(`Qdrant count failed (${response.status})`);
    const parsed = countReply.safeParse(await response.json().catch(() => undefined));
    if (!parsed.success) throw new Error('Qdrant count reply was not understood');
    return parsed.data.result.count;
  }

  async search(vector: readonly number[], limit: number, filter: VectorFilter): Promise<VectorHit[]> {
    if (!filter.versionIds.length) return [];
    const must: unknown[] = [
      { key: 'versionId', match: { any: [...filter.versionIds] } },
      { key: 'accessLevel', match: { any: [...filter.accessLevels] } },
      { key: 'effectiveTs', range: { lte: filter.todayTs } },
    ];
    const response = await this.call(`${this.path}/points/query`, 'POST', {
      query: [...vector],
      limit,
      with_payload: true,
      filter: { must },
    });
    if (!response.ok) throw new Error(`Qdrant search failed (${response.status})`);
    const parsed = searchReply.safeParse(await response.json().catch(() => undefined));
    if (!parsed.success) throw new Error('Qdrant search reply was not understood');
    return parsed.data.result.points.flatMap(point =>
      point.payload?.chunkId ? [{ chunkId: point.payload.chunkId, score: point.score }] : []);
  }
}
