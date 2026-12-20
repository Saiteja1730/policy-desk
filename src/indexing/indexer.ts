import type { Pool } from 'pg';
import type { Embedder } from '../search.js';
import { chunkSection } from '../retrieval/chunk.js';
import type { Section } from '../types.js';
import { chunkHash, pointId } from '../policy/hash.js';
import { slugify } from '../policy/parse.js';
import type { PolicyStore, PolicyVersion } from '../policy/store.js';
import type { IndexJob } from './queue.js';
import type { IndexPoint, VectorStore } from './vector-store.js';

// The indexer: parsed sections in, retrievable chunks out.
//
// The order is deliberate, and each step is safe to repeat:
//
//   sections -> chunks (deterministic ids) -> embeddings (cache first) -> chunk rows
//            -> vector points -> verify counts -> mark indexed
//
// A version is only marked `indexed` after the database and the vector store agree on how
// many chunks exist. Until then it is `indexing`, and activation refuses it. That is the
// whole guarantee: a half-written index cannot become the active source of truth, because
// "active" requires "indexed", and "indexed" requires a verified count.

export type IndexResult = {
  versionId: string;
  documentId: string;
  sections: number;
  chunks: number;
  embedded: number;
  reused: number;
  points: number;
  duplicateAcrossDocuments?: string[];
};

export type IndexerDeps = {
  pool: Pool;
  store: PolicyStore;
  vectors: VectorStore;
  embed: Embedder;
  model?: string;
  logger?: (event: Record<string, unknown>) => void;
};

const encodeVector = (vector: readonly number[]): Buffer => {
  const buffer = Buffer.alloc(vector.length * 4);
  vector.forEach((value, index) => buffer.writeFloatLE(value, index * 4));
  return buffer;
};

const decodeVector = (buffer: Buffer, dims: number): number[] => {
  if (buffer.length !== dims * 4) throw new Error(`stored embedding has ${buffer.length} bytes, expected ${dims * 4}`);
  const vector = new Array<number>(dims);
  for (let index = 0; index < dims; index++) vector[index] = buffer.readFloatLE(index * 4);
  return vector;
};

export class PolicyIndexer {
  private readonly model: string;
  private readonly log: (event: Record<string, unknown>) => void;

  constructor(private readonly deps: IndexerDeps) {
    this.model = deps.model ?? 'all-MiniLM-L6-v2';
    this.log = deps.logger ?? (() => undefined);
  }

  /**
   * Index one version. Idempotent: chunk ids and point ids are derived from the version, so
   * a retry overwrites rather than duplicates, and unchanged chunk text reuses its embedding.
   */
  async indexVersion(versionId: string): Promise<IndexResult> {
    const version = await this.deps.store.getVersion(versionId);
    if (!version) throw new Error(`Version ${versionId} does not exist`);
    if (version.status === 'superseded') {
      return { versionId, documentId: version.documentId, sections: 0, chunks: 0, embedded: 0, reused: 0, points: 0 };
    }
    await this.deps.store.markIndexing(versionId);
    try {
      return await this.indexVersionUnsafe(version);
    } catch (error) {
      // The version records its own failure, so the status screen does not claim an index
      // that does not exist. A retry is allowed to move it back to `indexing`.
      await this.deps.store.markFailed(versionId, (error as Error).message).catch(() => undefined);
      throw error;
    }
  }

  private async indexVersionUnsafe(version: PolicyVersion): Promise<IndexResult> {
    const versionId = version.id;
    const sections = await this.deps.store.loadSections(versionId);
    if (!sections.length) throw new Error(`Version ${versionId} has no sections; refusing to index an empty document`);

    const built: { chunkId: string; sectionSlug: string; ordinal: number; text: string; textHash: string; vectorId: string }[] = [];
    const ordinals = new Map<string, number>();
    for (const [index, section] of sections.entries()) {
      const slug = slugify(section.heading);
      const parent: Section = {
        id: index + 1, slug, heading: section.heading, body: section.body, doc: version.documentId,
        title: version.title, page: section.page, documentVersion: version.version, effectiveDate: version.effectiveDate,
        department: version.department, accessLevel: version.accessLevel, current: true,
      };
      for (const chunk of chunkSection(parent, built.length + 1)) {
        const ordinal = (ordinals.get(slug) ?? 0) + 1;
        ordinals.set(slug, ordinal);
        built.push({
          chunkId: chunk.chunkId, sectionSlug: slug, ordinal,
          text: chunk.text, textHash: chunkHash(chunk.text), vectorId: pointId(versionId, slug, ordinal),
        });
      }
    }

    const uniqueHashes = [...new Set(built.map(chunk => chunk.textHash))];
    const cached = await this.loadCachedEmbeddings(uniqueHashes);
    const missing = uniqueHashes.filter(hash => !cached.has(hash));
    const embeddedTexts = built.filter(chunk => missing.includes(chunk.textHash));
    const seen = new Set<string>();
    const toEmbed: { hash: string; text: string }[] = [];
    for (const chunk of embeddedTexts) {
      if (seen.has(chunk.textHash)) continue;
      seen.add(chunk.textHash);
      toEmbed.push({ hash: chunk.textHash, text: chunk.text });
    }
    const vectors: number[][] = [];
    for (let index = 0; index < toEmbed.length; index += 32) {
      vectors.push(...await this.deps.embed(toEmbed.slice(index, index + 32).map(item => item.text)));
    }
    if (vectors.length !== toEmbed.length) throw new Error('embedding model returned the wrong number of vectors');
    await this.saveCachedEmbeddings(toEmbed.map((item, index) => ({ hash: item.hash, vector: vectors[index]! })));
    toEmbed.forEach((item, index) => cached.set(item.hash, vectors[index]!));

    const rows = built.map(chunk => ({
      chunkId: chunk.chunkId, sectionSlug: chunk.sectionSlug, ordinal: chunk.ordinal,
      text: chunk.text, textHash: chunk.textHash, vectorId: chunk.vectorId,
    }));
    await this.deps.store.replaceChunks(versionId, rows);

    const points: IndexPoint[] = built.map(chunk => ({
      id: chunk.vectorId,
      vector: cached.get(chunk.textHash)!,
      payload: {
        chunkId: chunk.chunkId, versionId, documentId: version.documentId, sectionSlug: chunk.sectionSlug,
        accessLevel: version.accessLevel, effectiveTs: Math.floor(Date.parse(`${version.effectiveDate}T00:00:00Z`) / 1000),
        textHash: chunk.textHash, current: version.status === 'active',
      },
    }));
    await this.deps.vectors.upsert(points);
    const points_stored = await this.deps.vectors.countByVersion(versionId);
    if (points_stored !== points.length) {
      throw new Error(`vector index holds ${points_stored} of ${points.length} points for this version; not marking it indexed`);
    }

    await this.deps.store.markIndexed(versionId, { chunkCount: rows.length, sectionCount: sections.length });
    const duplicateAcrossDocuments = await this.duplicatesAcrossDocuments(version);
    this.log({
      level: 'info', event: 'policy_indexed', version_id: versionId, document: version.documentId,
      sections: sections.length, chunks: rows.length, embedded: toEmbed.length, reused: uniqueHashes.length - toEmbed.length,
    });
    return {
      versionId, documentId: version.documentId, sections: sections.length, chunks: rows.length,
      embedded: toEmbed.length, reused: uniqueHashes.length - toEmbed.length, points: points.length,
      duplicateAcrossDocuments,
    };
  }

  /** Content that already exists under another document id. Informational, never a refusal. */
  private async duplicatesAcrossDocuments(version: PolicyVersion): Promise<string[] | undefined> {
    const result = await this.deps.pool.query(
      `SELECT document_id FROM helpdesk.policy_document_version WHERE content_hash = $1 AND document_id <> $2 LIMIT 5`,
      [version.contentHash, version.documentId]);
    return result.rows.length ? result.rows.map(row => String(row.document_id)) : undefined;
  }

  private async loadCachedEmbeddings(hashes: readonly string[]): Promise<Map<string, number[]>> {
    const cached = new Map<string, number[]>();
    if (!hashes.length) return cached;
    const result = await this.deps.pool.query(
      'SELECT text_hash, dims, vector FROM helpdesk.embedding_cache WHERE model = $1 AND text_hash = ANY($2::text[])',
      [this.model, [...hashes]]);
    for (const row of result.rows) {
      cached.set(String(row.text_hash), decodeVector(row.vector as Buffer, Number(row.dims)));
    }
    return cached;
  }

  private async saveCachedEmbeddings(entries: readonly { hash: string; vector: number[] }[]): Promise<void> {
    for (const entry of entries) {
      await this.deps.pool.query(
        `INSERT INTO helpdesk.embedding_cache (text_hash, model, dims, vector) VALUES ($1, $2, $3, $4)
         ON CONFLICT (text_hash, model) DO NOTHING`,
        [entry.hash, this.model, entry.vector.length, encodeVector(entry.vector)]);
    }
  }

  /** Delete a draft or failed version: its points and its rows. Refuses an active version. */
  async deleteVersion(documentId: string, versionId: string): Promise<{ deleted: boolean }> {
    const version = await this.deps.store.getVersion(versionId);
    if (!version || version.documentId !== documentId) return { deleted: false };
    if (version.status === 'active') throw new Error('An active version cannot be deleted; retire the document or activate another version first.');
    await this.deps.vectors.deleteByVersion(versionId);
    const deleted = await this.deps.store.deleteVersion(documentId, versionId);
    return { deleted };
  }

  /** Retire a document: leave the corpus, drop its points, keep the history. */
  async retire(documentId: string): Promise<{ versions: number; pointsRemoved: boolean }> {
    const versions = await this.deps.store.listVersions(documentId);
    for (const version of versions) await this.deps.vectors.deleteByVersion(version.id);
    return { versions: versions.length, pointsRemoved: true };
  }

  async runJob(job: IndexJob): Promise<{ outcome: 'succeeded' | 'skipped'; result: Record<string, unknown> }> {
    switch (job.kind) {
      case 'index': {
        if (!job.versionId) throw new Error('An index job needs a version');
        const version = await this.deps.store.getVersion(job.versionId);
        if (!version) return { outcome: 'skipped', result: { reason: 'version_missing' } };
        if (version.status === 'superseded') return { outcome: 'skipped', result: { reason: 'superseded' } };
        const result = await this.indexVersion(job.versionId);
        return { outcome: 'succeeded', result: { ...result } };
      }
      case 'delete': {
        if (!job.versionId) throw new Error('A delete job needs a version');
        const result = await this.deleteVersion(job.documentId, job.versionId);
        return { outcome: 'succeeded', result };
      }
      case 'retire': {
        const result = await this.retire(job.documentId);
        return { outcome: 'succeeded', result };
      }
      default:
        throw new Error(`Unknown job kind ${String(job.kind)}`);
    }
  }
}
