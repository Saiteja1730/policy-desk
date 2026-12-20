import { z } from 'zod';
import type { Identity } from '../db/roles.js';
import type { RetrievalCache } from '../cache/retrieval-cache.js';
import type { IndexQueue, IndexJob } from '../indexing/queue.js';
import type { PolicyIndexer } from '../indexing/indexer.js';
import type { VectorStore } from '../indexing/vector-store.js';
import { documentHash } from './hash.js';
import { parsePolicyDocument, PolicyValidationError } from './parse.js';
import type { PolicyBus } from './bus.js';
import { ActivationError, PolicyStore, type PolicyVersion } from './store.js';

// Policy administration: the operations a document goes through.
//
// Upload parses and validates before anything is stored, so a hostile or malformed file
// never becomes a version. Activation is the only operation that changes what the assistant
// can answer, and it refuses anything that is not completely indexed. Every step writes an
// audit entry at the route; this service is deliberately free of request context.

export const uploadInputSchema = z.object({
  documentId: z.string().trim().regex(/^[a-z][a-z0-9-]{2,48}$/, 'document id must look like hr-leave'),
  version: z.string().trim().regex(/^\d+\.\d+$/, 'version must look like 3.3'),
  effectiveDate: z.iso.date(),
  title: z.string().trim().min(3).max(120).optional(),
  category: z.enum(['hr', 'it', 'payroll', 'finance', 'security']),
  department: z.string().trim().min(2).max(40).default('all'),
  accessLevel: z.enum(['internal', 'hr_only', 'it_only']).default('internal'),
  pageMap: z.record(z.string(), z.number().int().positive()).optional(),
}).strict();

export type UploadInput = z.infer<typeof uploadInputSchema>;

/** Which administrator may manage which kind of policy. */
export const MANAGED_CATEGORIES: Record<string, readonly UploadInput['category'][]> = {
  hr_admin: ['hr', 'payroll', 'finance'],
  it_admin: ['it', 'security'],
};

export const canManage = (role: string, category: UploadInput['category']): boolean =>
  (MANAGED_CATEGORIES[role] ?? []).includes(category);

export type UploadResult = {
  version: PolicyVersion;
  job?: IndexJob;
  duplicate: boolean;
  warnings: string[];
};

export type PolicyAdminDeps = {
  store: PolicyStore;
  queue: IndexQueue;
  indexer: PolicyIndexer;
  vectors: VectorStore;
  cache?: RetrievalCache;
  bus?: PolicyBus;
  today?: () => string;
  logger?: (event: Record<string, unknown>) => void;
};

export class PolicyAdminService {
  private readonly today: () => string;
  private readonly log: (event: Record<string, unknown>) => void;

  constructor(private readonly deps: PolicyAdminDeps) {
    this.today = deps.today ?? (() => new Date().toISOString().slice(0, 10));
    this.log = deps.logger ?? (() => undefined);
  }

  /**
   * Upload a document. Validation happens before the version row exists; duplicate content
   * returns the existing version and creates no job, so a retried upload is a no-op.
   */
  async upload(input: {
    identity: Identity; filename: string; bytes: Buffer; contentType?: string; metadata: unknown;
  }): Promise<UploadResult> {
    const parsedInput = uploadInputSchema.safeParse(input.metadata);
    if (!parsedInput.success) {
      const reasons = parsedInput.error.issues.map(issue => `${issue.path.join('.') || 'field'}: ${issue.message}`);
      throw new PolicyValidationError(reasons);
    }
    const metadata = parsedInput.data;
    if (!canManage(input.identity.role, metadata.category)) {
      throw new PolicyValidationError([`the ${input.identity.role} role cannot manage ${metadata.category} policies`]);
    }
    const registry = await this.deps.store.registry(metadata.documentId);
    if (registry?.retiredAt) {
      throw new PolicyValidationError([`document ${metadata.documentId} is retired; upload it under a new document id`]);
    }
    const parsed = await parsePolicyDocument({
      filename: input.filename, bytes: input.bytes, contentType: input.contentType, pageMap: metadata.pageMap,
    });
    const contentHash = documentHash(parsed);
    const created = await this.deps.store.createVersion({
      documentId: metadata.documentId, title: metadata.title ?? parsed.title, category: metadata.category,
      department: metadata.department, accessLevel: metadata.accessLevel, version: metadata.version,
      effectiveDate: metadata.effectiveDate, sourceFormat: parsed.format, sourceFilename: input.filename.slice(0, 200),
      sourceBytes: input.bytes.byteLength, contentHash, createdBy: input.identity.employeeId,
      sections: parsed.sections,
    });
    if (created.duplicate) {
      this.log({ level: 'info', event: 'policy_upload_duplicate', document: metadata.documentId, version_id: created.version.id });
      return { version: created.version, duplicate: true, warnings: parsed.warnings };
    }
    const { job } = await this.deps.queue.enqueue({
      kind: 'index',
      documentId: metadata.documentId,
      versionId: created.version.id,
      idempotencyKey: `index:${created.version.id}:${contentHash}`,
      createdBy: input.identity.employeeId,
    });
    this.log({ level: 'info', event: 'policy_uploaded', document: metadata.documentId, version_id: created.version.id, job: job.id });
    return { version: created.version, job, duplicate: false, warnings: parsed.warnings };
  }

  /**
   * Activate a version. The database transaction proves the index is complete; this method
   * adds one more check against the vector store, then invalidates the retrieval cache and
   * tells every process to reload.
   */
  async activate(input: { identity: Identity; documentId: string; versionId: string }): Promise<{
    version: PolicyVersion; epoch: number; previousVersionId?: string; alreadyActive: boolean; cacheEntriesRemoved: number;
  }> {
    const version = await this.deps.store.getVersion(input.versionId);
    if (!version || version.documentId !== input.documentId) {
      throw new ActivationError('not_found', 'That version does not belong to that document.');
    }
    if (!canManage(input.identity.role, version.category)) {
      throw new ActivationError('not_found', 'That version does not belong to that document.');
    }
    if (version.status === 'indexed' && version.chunkCount > 0) {
      const points = await this.deps.vectors.countByVersion(input.versionId);
      if (points !== version.chunkCount) {
        throw new ActivationError('incomplete', `The vector index holds ${points} of ${version.chunkCount} points for this version; it is not safe to activate.`);
      }
    }
    const result = await this.deps.store.activate(input.documentId, input.versionId, input.identity.employeeId, this.today());
    let cacheEntriesRemoved = 0;
    if (!result.alreadyActive) {
      cacheEntriesRemoved = await this.deps.cache?.invalidateStaleEpochs(result.epoch).catch(() => 0) ?? 0;
      await this.deps.bus?.publish({ epoch: result.epoch, documentId: input.documentId, versionId: input.versionId, action: 'activated' }).catch(() => undefined);
    }
    const updated = await this.deps.store.getVersion(input.versionId);
    this.log({ level: 'info', event: 'policy_activated', document: input.documentId, version_id: input.versionId, epoch: result.epoch });
    return { version: updated ?? version, epoch: result.epoch, previousVersionId: result.previousVersionId, alreadyActive: result.alreadyActive, cacheEntriesRemoved };
  }

  /** Retire a document: it leaves the corpus immediately; point cleanup is a queued job. */
  async retire(input: { identity: Identity; documentId: string }): Promise<{ epoch: number; previousVersionId?: string; job?: IndexJob }> {
    const versions = await this.deps.store.listVersions(input.documentId);
    if (!versions.length) throw new ActivationError('not_found', 'No such document.');
    const category = versions[0]!.category;
    if (!canManage(input.identity.role, category)) throw new ActivationError('not_found', 'No such document.');
    const result = await this.deps.store.retire(input.documentId, input.identity.employeeId);
    const { job } = await this.deps.queue.enqueue({
      kind: 'retire', documentId: input.documentId,
      idempotencyKey: `retire:${input.documentId}:${result.epoch}`, createdBy: input.identity.employeeId,
    });
    await this.deps.cache?.invalidateStaleEpochs(result.epoch).catch(() => 0);
    await this.deps.bus?.publish({ epoch: result.epoch, documentId: input.documentId, versionId: result.previousVersionId ?? '', action: 'retired' }).catch(() => undefined);
    return { epoch: result.epoch, previousVersionId: result.previousVersionId, job };
  }

  /** Delete a version that never became active. */
  async deleteVersion(input: { identity: Identity; documentId: string; versionId: string }): Promise<{ job?: IndexJob; deleted: boolean }> {
    const version = await this.deps.store.getVersion(input.versionId);
    if (!version || version.documentId !== input.documentId) throw new ActivationError('not_found', 'That version does not belong to that document.');
    if (!canManage(input.identity.role, version.category)) throw new ActivationError('not_found', 'That version does not belong to that document.');
    if (version.status === 'active') throw new ActivationError('incomplete', 'An active version cannot be deleted; activate a replacement or retire the document.');
    const { job } = await this.deps.queue.enqueue({
      kind: 'delete', documentId: input.documentId, versionId: input.versionId,
      idempotencyKey: `delete:${input.versionId}`, createdBy: input.identity.employeeId,
    });
    return { job, deleted: true };
  }

  async document(documentId: string): Promise<{ documentId: string; retiredAt?: string; versions: PolicyVersion[]; jobs: IndexJob[] } | undefined> {
    const registry = await this.deps.store.registry(documentId);
    if (!registry) return undefined;
    return {
      documentId, retiredAt: registry.retiredAt,
      versions: await this.deps.store.listVersions(documentId),
      jobs: await this.deps.queue.jobsFor(documentId),
    };
  }

  /** The status screen: what is active, what is queued, what failed and why. */
  async status(): Promise<{
    documents: Awaited<ReturnType<PolicyStore['listDocuments']>>;
    jobs: { counts: Record<string, number>; depth: { pending: number; processing: number; delayed: number; dead: number }; recent: IndexJob[] };
    corpusEpoch: number;
  }> {
    return {
      documents: await this.deps.store.listDocuments(),
      jobs: { counts: await this.deps.queue.counts(), depth: await this.deps.queue.depth(), recent: await this.deps.queue.recent(20) },
      corpusEpoch: await this.deps.store.currentEpoch(),
    };
  }
}
