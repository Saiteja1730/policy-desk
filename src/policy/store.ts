import type { Pool, PoolClient } from 'pg';
import type { LoadedPolicy } from '../policies.js';
import type { Chunk } from '../retrieval/types.js';
import type { Section } from '../types.js';
import { documentHash, sectionHash } from './hash.js';
import type { ParsedSection } from './parse.js';
import { slugify } from './parse.js';

// The policy store: the database side of document versioning.
//
// The database, not the vector index, decides which policy text is in force. A version moves
// pending -> indexing -> indexed only after every chunk is written, and indexed -> active only
// through `activate`, which re-proves the counts inside the transaction that flips the switch.
// Retrieval loads the active set from here and resolves every candidate against it, so a
// point that is left in Qdrant by an old edition can never be cited.

export type VersionStatus = 'pending' | 'indexing' | 'indexed' | 'active' | 'superseded' | 'failed';

export type PolicyVersion = {
  id: string;
  documentId: string;
  title: string;
  category: 'hr' | 'it' | 'payroll' | 'finance' | 'security';
  department: string;
  accessLevel: 'internal' | 'hr_only' | 'it_only';
  version: string;
  effectiveDate: string;
  sourceFormat: 'markdown' | 'pdf';
  sourceFilename: string;
  sourceBytes: number;
  contentHash: string;
  sectionCount: number;
  chunkCount: number;
  status: VersionStatus;
  failureReason?: string;
  duplicateOf?: string;
  createdBy?: string;
  createdAt: string;
  indexedAt?: string;
  activatedAt?: string;
  supersededAt?: string;
};

export type StoredChunk = {
  chunkId: string;
  versionId: string;
  sectionSlug: string;
  ordinal: number;
  text: string;
  textHash: string;
  vectorId: string;
};

export type CorpusSnapshot = {
  sections: Section[];
  chunks: Chunk[];
  versions: { documentId: string; versionId: string; version: string; contentHash: string; title: string; accessLevel: string; effectiveDate: string }[];
  epoch: number;
  /** Identifies the exact corpus content; part of every retrieval cache key. */
  fingerprint: string;
  today: string;
};

export type ActivationFailure = 'not_found' | 'not_indexed' | 'incomplete' | 'retired' | 'future_dated';

export class ActivationError extends Error {
  constructor(readonly reason: ActivationFailure, message: string) {
    super(message);
    this.name = 'ActivationError';
  }
}

type Row = Record<string, unknown>;

const text = (value: unknown): string => String(value);
const optional = (value: unknown): string | undefined => (value === null || value === undefined ? undefined : String(value));

const versionFromRow = (row: Row): PolicyVersion => ({
  id: text(row.id),
  documentId: text(row.document_id),
  title: text(row.title),
  category: text(row.category) as PolicyVersion['category'],
  department: text(row.department),
  accessLevel: text(row.access_level) as PolicyVersion['accessLevel'],
  version: text(row.version),
  effectiveDate: text(row.effective_date),
  sourceFormat: text(row.source_format) as PolicyVersion['sourceFormat'],
  sourceFilename: text(row.source_filename),
  sourceBytes: Number(row.source_bytes),
  contentHash: text(row.content_hash),
  sectionCount: Number(row.section_count),
  chunkCount: Number(row.chunk_count),
  status: text(row.status) as VersionStatus,
  failureReason: optional(row.failure_reason),
  duplicateOf: optional(row.duplicate_of),
  createdBy: optional(row.created_by),
  createdAt: new Date(String(row.created_at)).toISOString(),
  indexedAt: row.indexed_at ? new Date(String(row.indexed_at)).toISOString() : undefined,
  activatedAt: row.activated_at ? new Date(String(row.activated_at)).toISOString() : undefined,
  supersededAt: row.superseded_at ? new Date(String(row.superseded_at)).toISOString() : undefined,
});

const VERSION_COLUMNS = `id::text, document_id, title, category, department, access_level, version,
  to_char(effective_date, 'YYYY-MM-DD') AS effective_date, source_format, source_filename, source_bytes,
  content_hash, section_count, chunk_count, status, failure_reason, duplicate_of::text, created_by,
  created_at, indexed_at, activated_at, superseded_at`;

export class PolicyStore {
  constructor(private readonly pool: Pool) {}

  private async tx<T>(fn: (client: PoolClient) => Promise<T>): Promise<T> {
    const client = await this.pool.connect();
    let open = false;
    try {
      await client.query('BEGIN');
      open = true;
      const result = await fn(client);
      await client.query('COMMIT');
      open = false;
      return result;
    } catch (error) {
      if (open) await client.query('ROLLBACK').catch(() => undefined);
      throw error;
    } finally {
      client.release();
    }
  }

  async ensureRegistry(documentId: string, actor: string | null): Promise<void> {
    await this.pool.query(
      `INSERT INTO helpdesk.policy_document_registry (document_id, created_by) VALUES ($1, $2)
       ON CONFLICT (document_id) DO NOTHING`, [documentId, actor]);
  }

  async registry(documentId: string): Promise<{ documentId: string; retiredAt?: string } | undefined> {
    const result = await this.pool.query(
      'SELECT document_id, retired_at FROM helpdesk.policy_document_registry WHERE document_id = $1', [documentId]);
    const row = result.rows[0];
    return row ? { documentId: text(row.document_id), retiredAt: optional(row.retired_at) } : undefined;
  }

  async getVersion(versionId: string): Promise<PolicyVersion | undefined> {
    const result = await this.pool.query(`SELECT ${VERSION_COLUMNS} FROM helpdesk.policy_document_version WHERE id = $1`, [versionId]);
    return result.rows[0] ? versionFromRow(result.rows[0]) : undefined;
  }

  async findVersion(documentId: string, version: string): Promise<PolicyVersion | undefined> {
    const result = await this.pool.query(
      `SELECT ${VERSION_COLUMNS} FROM helpdesk.policy_document_version WHERE document_id = $1 AND version = $2`, [documentId, version]);
    return result.rows[0] ? versionFromRow(result.rows[0]) : undefined;
  }

  async findVersionByHash(documentId: string, contentHash: string): Promise<PolicyVersion | undefined> {
    const result = await this.pool.query(
      `SELECT ${VERSION_COLUMNS} FROM helpdesk.policy_document_version WHERE document_id = $1 AND content_hash = $2`, [documentId, contentHash]);
    return result.rows[0] ? versionFromRow(result.rows[0]) : undefined;
  }

  async listVersions(documentId: string): Promise<PolicyVersion[]> {
    const result = await this.pool.query(
      `SELECT ${VERSION_COLUMNS} FROM helpdesk.policy_document_version WHERE document_id = $1 ORDER BY created_at DESC`, [documentId]);
    return result.rows.map(versionFromRow);
  }

  async listDocuments(): Promise<{ documentId: string; retiredAt?: string; activeVersionId?: string; activeVersion?: string; title?: string; accessLevel?: string }[]> {
    const result = await this.pool.query(
      `SELECT r.document_id, r.retired_at, a.version_id::text AS active_version_id, v.version, v.title, v.access_level
       FROM helpdesk.policy_document_registry r
       LEFT JOIN helpdesk.policy_active a ON a.document_id = r.document_id
       LEFT JOIN helpdesk.policy_document_version v ON v.id = a.version_id
       ORDER BY r.document_id`);
    return result.rows.map(row => ({
      documentId: text(row.document_id), retiredAt: optional(row.retired_at),
      activeVersionId: optional(row.active_version_id), activeVersion: optional(row.version),
      title: optional(row.title), accessLevel: optional(row.access_level),
    }));
  }

  /**
   * Create the version row and its parsed sections. Duplicate content is caught by the unique
   * constraint rather than by a read-then-write check, so two concurrent uploads of the same
   * document cannot both become versions.
   */
  async createVersion(input: {
    documentId: string; title: string; category: PolicyVersion['category']; department: string;
    accessLevel: PolicyVersion['accessLevel']; version: string; effectiveDate: string;
    sourceFormat: 'markdown' | 'pdf'; sourceFilename: string; sourceBytes: number; contentHash: string;
    createdBy: string | null; sections: ParsedSection[];
  }): Promise<{ version: PolicyVersion; duplicate: boolean }> {
    return await this.tx(async client => {
      await client.query(
        `INSERT INTO helpdesk.policy_document_registry (document_id, created_by) VALUES ($1, $2)
         ON CONFLICT (document_id) DO NOTHING`, [input.documentId, input.createdBy]);
      const existing = await client.query(
        `SELECT ${VERSION_COLUMNS} FROM helpdesk.policy_document_version WHERE document_id = $1 AND content_hash = $2`,
        [input.documentId, input.contentHash]);
      if (existing.rows[0]) return { version: versionFromRow(existing.rows[0]), duplicate: true };

      const inserted = await client.query(
        `INSERT INTO helpdesk.policy_document_version
           (document_id, title, category, department, access_level, version, effective_date, source_format,
            source_filename, source_bytes, content_hash, section_count, created_by, status)
         VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13, 'pending')
         RETURNING ${VERSION_COLUMNS}`,
        [input.documentId, input.title, input.category, input.department, input.accessLevel, input.version,
          input.effectiveDate, input.sourceFormat, input.sourceFilename, input.sourceBytes, input.contentHash,
          input.sections.length, input.createdBy]);
      const version = versionFromRow(inserted.rows[0]!);
      for (const [index, section] of input.sections.entries()) {
        await client.query(
          `INSERT INTO helpdesk.policy_version_section (version_id, ordinal, slug, heading, body, page, content_hash)
           VALUES ($1, $2, $3, $4, $5, $6, $7)`,
          [version.id, index + 1, slugify(section.heading), section.heading, section.body, section.page,
            sectionHash(section.heading, section.body, section.page)]);
      }
      return { version, duplicate: false };
    });
  }

  async loadSections(versionId: string): Promise<ParsedSection[]> {
    const result = await this.pool.query(
      'SELECT heading, body, page FROM helpdesk.policy_version_section WHERE version_id = $1 ORDER BY ordinal', [versionId]);
    return result.rows.map(row => ({ heading: text(row.heading), body: text(row.body), page: Number(row.page) }));
  }

  /** Replace the chunk rows for a version. Idempotent: a re-run rewrites the same ids. */
  async replaceChunks(versionId: string, chunks: readonly Omit<StoredChunk, 'versionId'>[]): Promise<void> {
    await this.tx(async client => {
      await client.query('DELETE FROM helpdesk.policy_chunk WHERE version_id = $1', [versionId]);
      for (const chunk of chunks) {
        await client.query(
          `INSERT INTO helpdesk.policy_chunk (chunk_id, version_id, section_slug, ordinal, text, text_hash, embedding_model, vector_id)
           VALUES ($1, $2, $3, $4, $5, $6, $7, $8)`,
          [chunk.chunkId, versionId, chunk.sectionSlug, chunk.ordinal, chunk.text, chunk.textHash, 'all-MiniLM-L6-v2', chunk.vectorId]);
      }
      await client.query('UPDATE helpdesk.policy_document_version SET chunk_count = $2 WHERE id = $1', [versionId, chunks.length]);
    });
  }

  async listChunks(versionId: string): Promise<StoredChunk[]> {
    const result = await this.pool.query(
      `SELECT chunk_id, version_id::text, section_slug, ordinal, text, text_hash, vector_id::text
       FROM helpdesk.policy_chunk WHERE version_id = $1 ORDER BY section_slug, ordinal`, [versionId]);
    return result.rows.map(row => ({
      chunkId: text(row.chunk_id), versionId: text(row.version_id), sectionSlug: text(row.section_slug),
      ordinal: Number(row.ordinal), text: text(row.text), textHash: text(row.text_hash), vectorId: text(row.vector_id),
    }));
  }

  async markIndexing(versionId: string): Promise<void> {
    await this.pool.query(`UPDATE helpdesk.policy_document_version SET status = 'indexing', failure_reason = NULL WHERE id = $1 AND status IN ('pending', 'indexing', 'failed')`, [versionId]);
  }

  async markIndexed(versionId: string, counts: { chunkCount: number; sectionCount: number }): Promise<void> {
    await this.pool.query(
      `UPDATE helpdesk.policy_document_version
       SET status = CASE WHEN status = 'active' THEN 'active' ELSE 'indexed' END,
           chunk_count = $2, section_count = $3, indexed_at = now(), failure_reason = NULL
       WHERE id = $1 AND status IN ('pending', 'indexing', 'failed', 'indexed', 'active')`,
      [versionId, counts.chunkCount, counts.sectionCount]);
  }

  async markFailed(versionId: string, reason: string): Promise<void> {
    await this.pool.query(
      `UPDATE helpdesk.policy_document_version SET status = 'failed', failure_reason = $2 WHERE id = $1 AND status <> 'active'`,
      [versionId, reason.slice(0, 500)]);
  }

  async activeVersionId(documentId: string): Promise<string | undefined> {
    const result = await this.pool.query('SELECT version_id::text FROM helpdesk.policy_active WHERE document_id = $1', [documentId]);
    return result.rows[0] ? text(result.rows[0].version_id) : undefined;
  }

  async currentEpoch(): Promise<number> {
    const result = await this.pool.query('SELECT epoch FROM helpdesk.policy_corpus_epoch WHERE id = 1');
    return Number(result.rows[0]?.epoch ?? 0);
  }

  /**
   * Activate a version.
   *
   * Every guard that matters is inside this transaction: the version row is locked, its
   * status must be `indexed`, the chunk and section rows must match the counts the indexer
   * recorded, and the document must not be retired. A version whose index was interrupted is
   * still `indexing` or `failed`, so it cannot be activated even if a caller asks directly.
   */
  async activate(documentId: string, versionId: string, actor: string | null, today: string): Promise<{ epoch: number; previousVersionId?: string; alreadyActive: boolean }> {
    return await this.tx(async client => {
      const locked = await client.query(
        `SELECT v.id::text, v.status, v.chunk_count, v.section_count, v.indexed_at,
                to_char(v.effective_date, 'YYYY-MM-DD') AS effective_date, r.retired_at,
                (SELECT count(*)::int FROM helpdesk.policy_chunk c WHERE c.version_id = v.id) AS actual_chunks,
                (SELECT count(*)::int FROM helpdesk.policy_version_section s WHERE s.version_id = v.id) AS actual_sections
         FROM helpdesk.policy_document_version v
         JOIN helpdesk.policy_document_registry r ON r.document_id = v.document_id
         WHERE v.id = $1 AND v.document_id = $2
         FOR UPDATE OF v`, [versionId, documentId]);
      const row = locked.rows[0];
      if (!row) throw new ActivationError('not_found', 'That version does not belong to that document.');
      if (row.retired_at) throw new ActivationError('retired', 'That document has been retired and cannot be activated.');
      if (row.effective_date > today) throw new ActivationError('future_dated', `That version is effective from ${row.effective_date}, which has not started yet.`);
      if (row.status === 'active') return { epoch: await this.epoch(client), alreadyActive: true };
      if (row.status !== 'indexed' || !row.indexed_at) {
        throw new ActivationError('not_indexed', `That version is ${row.status}, not indexed; a partially indexed version can never become the active source of truth.`);
      }
      if (Number(row.actual_chunks) === 0 || Number(row.actual_chunks) !== Number(row.chunk_count) || Number(row.actual_sections) !== Number(row.section_count)) {
        throw new ActivationError('incomplete', `The index is incomplete: ${row.actual_chunks}/${row.chunk_count} chunks and ${row.actual_sections}/${row.section_count} sections are stored.`);
      }
      const previous = await client.query('SELECT version_id::text FROM helpdesk.policy_active WHERE document_id = $1', [documentId]);
      const previousVersionId = previous.rows[0] ? text(previous.rows[0].version_id) : undefined;
      if (previousVersionId && previousVersionId !== versionId) {
        await client.query(
          `UPDATE helpdesk.policy_document_version SET status = 'superseded', superseded_at = now() WHERE id = $1 AND status = 'active'`,
          [previousVersionId]);
      }
      const flipped = await client.query(
        `UPDATE helpdesk.policy_document_version SET status = 'active', activated_at = now() WHERE id = $1 AND status = 'indexed'`,
        [versionId]);
      if (flipped.rowCount !== 1) throw new ActivationError('not_indexed', 'The version changed state while activation was running.');
      await client.query(
        `INSERT INTO helpdesk.policy_active (document_id, version_id, activated_by) VALUES ($1, $2, $3)
         ON CONFLICT (document_id) DO UPDATE SET version_id = EXCLUDED.version_id, activated_at = now(), activated_by = EXCLUDED.activated_by`,
        [documentId, versionId, actor]);
      const epoch = await client.query('UPDATE helpdesk.policy_corpus_epoch SET epoch = epoch + 1, updated_at = now() WHERE id = 1 RETURNING epoch');
      return { epoch: Number(epoch.rows[0]!.epoch), previousVersionId, alreadyActive: false };
    });
  }

  private async epoch(client: PoolClient): Promise<number> {
    const result = await client.query('SELECT epoch FROM helpdesk.policy_corpus_epoch WHERE id = 1');
    return Number(result.rows[0]?.epoch ?? 0);
  }

  /** Retire a document: it leaves the corpus and stops being activatable. Nothing is deleted. */
  async retire(documentId: string, actor: string | null): Promise<{ previousVersionId?: string; epoch: number }> {
    return await this.tx(async client => {
      const previous = await client.query('SELECT version_id::text FROM helpdesk.policy_active WHERE document_id = $1 FOR UPDATE', [documentId]);
      const previousVersionId = previous.rows[0] ? text(previous.rows[0].version_id) : undefined;
      await client.query('UPDATE helpdesk.policy_document_registry SET retired_at = now(), retired_by = $2 WHERE document_id = $1', [documentId, actor]);
      if (previousVersionId) {
        await client.query(`UPDATE helpdesk.policy_document_version SET status = 'superseded', superseded_at = now() WHERE id = $1 AND status = 'active'`, [previousVersionId]);
        await client.query('DELETE FROM helpdesk.policy_active WHERE document_id = $1', [documentId]);
      }
      const epoch = await client.query('UPDATE helpdesk.policy_corpus_epoch SET epoch = epoch + 1, updated_at = now() WHERE id = 1 RETURNING epoch');
      return { previousVersionId, epoch: Number(epoch.rows[0]!.epoch) };
    });
  }

  /** Delete a version that never became active (a draft, a failed index, a wrong upload). */
  async deleteVersion(documentId: string, versionId: string): Promise<boolean> {
    const result = await this.pool.query(
      `DELETE FROM helpdesk.policy_document_version WHERE id = $1 AND document_id = $2 AND status IN ('pending', 'indexing', 'indexed', 'failed')
       RETURNING id`, [versionId, documentId]);
    return result.rowCount === 1;
  }

  /**
   * Load the active corpus. This is the only place the application decides what policy text
   * exists, and it reads the decision from `policy_active`.
   */
  async loadActiveCorpus(today: string): Promise<CorpusSnapshot> {
    const versions = await this.pool.query(
      `SELECT v.id::text, v.document_id, v.title, v.access_level, v.version, v.content_hash, v.department,
              to_char(v.effective_date, 'YYYY-MM-DD') AS effective_date
       FROM helpdesk.policy_active a
       JOIN helpdesk.policy_document_version v ON v.id = a.version_id
       JOIN helpdesk.policy_document_registry r ON r.document_id = a.document_id
       WHERE r.retired_at IS NULL AND v.status = 'active' AND v.effective_date <= $1
       ORDER BY v.document_id`, [today]);
    const epoch = await this.currentEpoch();
    if (!versions.rows.length) {
      return { sections: [], chunks: [], versions: [], epoch, fingerprint: `empty:${epoch}`, today };
    }
    const ids = versions.rows.map(row => text(row.id));
    const sections = await this.pool.query(
      `SELECT version_id::text, ordinal, slug, heading, body, page
       FROM helpdesk.policy_version_section WHERE version_id = ANY($1::uuid[]) ORDER BY version_id, ordinal`, [ids]);
    const chunks = await this.pool.query(
      `SELECT chunk_id, version_id::text, section_slug, ordinal, text, text_hash
       FROM helpdesk.policy_chunk WHERE version_id = ANY($1::uuid[]) ORDER BY version_id, section_slug, ordinal`, [ids]);

    const meta = new Map(versions.rows.map(row => [text(row.id), row]));
    const sectionRows: Section[] = [];
    const sectionIdByVersionSlug = new Map<string, number>();
    for (const row of sections.rows) {
      const versionId = text(row.version_id);
      const parent = meta.get(versionId);
      if (!parent) continue;
      const id = sectionRows.length + 1;
      sectionIdByVersionSlug.set(`${versionId}\u0000${text(row.slug)}`, id);
      sectionRows.push({
        id,
        slug: text(row.slug),
        heading: text(row.heading),
        doc: text(parent.document_id),
        title: text(parent.title),
        body: text(row.body),
        page: Number(row.page),
        documentVersion: text(parent.version),
        effectiveDate: text(parent.effective_date),
        department: text(parent.department),
        accessLevel: text(parent.access_level) as Section['accessLevel'],
        current: true,
        defaultCorpus: true,
      });
    }
    const chunkRows: Chunk[] = [];
    for (const row of chunks.rows) {
      const versionId = text(row.version_id);
      const parent = meta.get(versionId);
      const sectionId = sectionIdByVersionSlug.get(`${versionId}\u0000${text(row.section_slug)}`);
      if (!parent || !sectionId) continue;
      const section = sectionRows.find(item => item.id === sectionId)!;
      chunkRows.push({
        id: chunkRows.length + 1,
        chunkId: text(row.chunk_id),
        sectionId,
        doc: text(parent.document_id),
        slug: text(row.section_slug),
        heading: section.heading,
        title: text(parent.title),
        text: text(row.text),
        page: section.page ?? 1,
        version: text(parent.version),
        effectiveDate: text(parent.effective_date),
        effectiveTs: Math.floor(Date.parse(`${text(parent.effective_date)}T00:00:00Z`) / 1000),
        department: text(parent.department),
        accessLevel: text(parent.access_level) as Chunk['accessLevel'],
        current: true,
      });
    }
    const fingerprint = [
      `epoch:${epoch}`,
      ...versions.rows.map(row => `${text(row.document_id)}@${text(row.version)}:${text(row.content_hash)}`).sort(),
    ].join('|');
    return {
      sections: sectionRows,
      chunks: chunkRows,
      versions: versions.rows.map(row => ({
        documentId: text(row.document_id), versionId: text(row.id), version: text(row.version),
        contentHash: text(row.content_hash), title: text(row.title), accessLevel: text(row.access_level),
        effectiveDate: text(row.effective_date),
      })),
      epoch,
      fingerprint,
      today,
    };
  }

  /**
   * Import the Markdown corpus that shipped before document uploads existed, so a fresh
   * database has the same policies as the files. Idempotent: it does nothing once any version
   * is active, and every insert is keyed.
   */
  async bootstrap(loaded: LoadedPolicy): Promise<{ imported: number; epoch: number }> {
    const active = await this.pool.query('SELECT count(*)::int AS count FROM helpdesk.policy_active');
    if (Number(active.rows[0]?.count ?? 0) > 0) return { imported: 0, epoch: await this.currentEpoch() };
    let imported = 0;
    const current = loaded.documents.filter(document => !document.supersededOn);
    for (const document of current) {
      const sections = loaded.sections.filter(section => section.doc === document.documentId && section.documentVersion === document.version);
      if (!sections.length) continue;
      const contentHash = documentHash({
        title: document.title, format: 'markdown', pages: 1, text: '', warnings: [],
        sections: sections.map(section => ({ heading: section.heading, body: section.body, page: section.page ?? 1 })),
      });
      await this.ensureRegistry(document.documentId, 'bootstrap');
      const existing = await this.findVersionByHash(document.documentId, contentHash);
      if (existing) continue;
      const created = await this.createVersion({
        documentId: document.documentId, title: document.title, category: document.category,
        department: document.department, accessLevel: document.accessLevel, version: document.version,
        effectiveDate: document.effectiveDate, sourceFormat: 'markdown', sourceFilename: document.source,
        sourceBytes: sections.reduce((sum, section) => sum + Buffer.byteLength(section.body), 0),
        contentHash, createdBy: 'bootstrap',
        sections: sections.map(section => ({ heading: section.heading, body: section.body, page: section.page ?? 1 })),
      });
      imported++;
      if (created.duplicate) continue;
    }
    return { imported, epoch: await this.currentEpoch() };
  }

  /** Versions that are active but have no chunk rows yet (a repair is needed). */
  async versionsNeedingIndex(): Promise<PolicyVersion[]> {
    const result = await this.pool.query(
      `SELECT ${VERSION_COLUMNS} FROM helpdesk.policy_document_version v
       WHERE v.status IN ('pending', 'indexing', 'failed')
          OR (v.status IN ('active', 'indexed') AND NOT EXISTS (SELECT 1 FROM helpdesk.policy_chunk c WHERE c.version_id = v.id))
       ORDER BY v.created_at`);
    return result.rows.map(versionFromRow);
  }
}
