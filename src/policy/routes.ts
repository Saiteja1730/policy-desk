import { Router, type Request, type RequestHandler } from 'express';
import multer from 'multer';
import { z } from 'zod';
import type { Config } from '../config.js';
import type { Role } from '../db/roles.js';
import type { IndexQueue } from '../indexing/queue.js';
import { ActivationError } from './store.js';
import { PolicyValidationError } from './parse.js';
import type { PolicyAdminService } from './service.js';
import type { AuditOutcome } from '../auth/audit.js';

// The policy administration API.
//
// Every route is behind a session, a role check and - for anything that writes - the CSRF
// token. The service decides whether a role may manage a category; the router only decides
// that the caller is an administrator at all. Both checks exist because they answer different
// questions: "is this an admin?" and "is this admin allowed to touch HR policy?".

export type PolicyRouterDeps = {
  service: PolicyAdminService;
  queue: IndexQueue;
  config: Config;
  rbac: (...roles: Role[]) => RequestHandler;
  requireAuth: () => RequestHandler;
  requireCsrf: () => RequestHandler;
  rateLimit: RequestHandler;
  audit: (req: Request, entry: { event: string; outcome: AuditOutcome; detail?: Record<string, string | number | boolean | null> }) => void;
};

const pageMapSchema = z.record(z.string(), z.number().int().positive());

export function createPolicyRouter(deps: PolicyRouterDeps): Router {
  const router = Router();
  const { service, queue, config } = deps;
  const admin = [deps.requireAuth(), deps.rbac('hr_admin', 'it_admin')] as RequestHandler[];
  const uploads = multer({
    storage: multer.memoryStorage(),
    limits: { fileSize: config.indexing.maxUploadBytes, files: 1, fields: 20, parts: 22 },
  });

  const fail = (req: Request, res: import('express').Response, error: unknown): void => {
    if (error instanceof PolicyValidationError) {
      deps.audit(req, { event: 'policy_rejected', outcome: 'denied', detail: { reasons: error.reasons.join(' | ').slice(0, 400) } });
      res.status(422).json({ error: 'That document was rejected.', reasons: error.reasons });
      return;
    }
    if (error instanceof ActivationError) {
      deps.audit(req, { event: 'policy_activation_refused', outcome: 'denied', detail: { reason: error.reason } });
      res.status(error.reason === 'not_found' ? 404 : 409).json({ error: error.message, code: error.reason });
      return;
    }
    if (error instanceof multer.MulterError) {
      res.status(400).json({ error: error.code === 'LIMIT_FILE_SIZE' ? `That file is larger than ${Math.round(config.indexing.maxUploadBytes / 1024)} KB.` : 'That upload could not be read.' });
      return;
    }
    deps.audit(req, { event: 'policy_admin_failed', outcome: 'error', detail: { code: 'unexpected' } });
    res.status(503).json({ error: 'The policy operation could not be completed right now.' });
  };

  router.post('/upload', ...admin, deps.requireCsrf(), deps.rateLimit, uploads.single('file'), async (req, res) => {
    if (!req.auth) { res.status(401).json({ error: 'Sign in to continue.' }); return; }
    if (!req.file?.size) { res.status(400).json({ error: 'Attach one Markdown or PDF policy document.' }); return; }
    const body = req.body as Record<string, unknown>;
    let pageMap: Record<string, number> | undefined;
    if (typeof body.pageMap === 'string' && body.pageMap.trim()) {
      try { pageMap = pageMapSchema.parse(JSON.parse(body.pageMap)); }
      catch { res.status(400).json({ error: 'pageMap must be a JSON object of heading to page number.' }); return; }
    }
    const metadata = {
      documentId: body.documentId, version: body.version, effectiveDate: body.effectiveDate,
      title: typeof body.title === 'string' && body.title.trim() ? body.title : undefined,
      category: body.category, department: typeof body.department === 'string' && body.department.trim() ? body.department : 'all',
      accessLevel: typeof body.accessLevel === 'string' && body.accessLevel.trim() ? body.accessLevel : 'internal',
      pageMap,
    };
    try {
      const result = await service.upload({
        identity: req.auth.identity, filename: req.file.originalname || 'policy.md',
        bytes: req.file.buffer, contentType: req.file.mimetype, metadata,
      });
      deps.audit(req, {
        event: 'policy_uploaded', outcome: 'allowed',
        detail: { document: result.version.documentId, version: result.version.version, version_id: result.version.id, duplicate: result.duplicate, job: result.job?.id ?? null },
      });
      res.status(result.duplicate ? 200 : 202).json({
        duplicate: result.duplicate,
        warnings: result.warnings,
        version: result.version,
        job: result.job ?? null,
      });
    } catch (error) { fail(req, res, error); }
  });

  router.get('/', ...admin, async (req, res) => {
    try {
      const status = await service.status();
      deps.audit(req, { event: 'policy_status_read', outcome: 'allowed', detail: { documents: status.documents.length } });
      res.json(status);
    } catch (error) { fail(req, res, error); }
  });

  router.get('/indexing', ...admin, async (req, res) => {
    try {
      const status = await service.status();
      res.json({ jobs: status.jobs, corpusEpoch: status.corpusEpoch });
    } catch (error) { fail(req, res, error); }
  });

  router.post('/jobs/:jobId/retry', ...admin, deps.requireCsrf(), deps.rateLimit, async (req, res) => {
    const id = z.uuid().safeParse(String(req.params.jobId));
    if (!id.success) { res.status(400).json({ error: 'That job id is not valid.' }); return; }
    try {
      const job = await queue.retry(id.data);
      if (!job) { res.status(404).json({ error: 'No failed job with that id.' }); return; }
      deps.audit(req, { event: 'index_job_retried', outcome: 'allowed', detail: { job: job.id, document: job.documentId } });
      res.status(202).json({ job });
    } catch (error) { fail(req, res, error); }
  });

  router.get('/:documentId', ...admin, async (req, res) => {
    try {
      const detail = await service.document(String(req.params.documentId));
      if (!detail) { res.status(404).json({ error: 'No such policy document.' }); return; }
      res.json(detail);
    } catch (error) { fail(req, res, error); }
  });

  router.post('/:documentId/versions/:versionId/activate', ...admin, deps.requireCsrf(), deps.rateLimit, async (req, res) => {
    if (!req.auth) { res.status(401).json({ error: 'Sign in to continue.' }); return; }
    const versionId = z.uuid().safeParse(String(req.params.versionId));
    if (!versionId.success) { res.status(400).json({ error: 'That version id is not valid.' }); return; }
    try {
      const result = await service.activate({ identity: req.auth.identity, documentId: String(req.params.documentId), versionId: versionId.data });
      deps.audit(req, {
        event: 'policy_activated', outcome: 'allowed',
        detail: { document: String(req.params.documentId), version_id: versionId.data, epoch: result.epoch, already_active: result.alreadyActive, cache_entries_removed: result.cacheEntriesRemoved },
      });
      res.json({
        version: result.version, epoch: result.epoch, previousVersionId: result.previousVersionId ?? null,
        alreadyActive: result.alreadyActive, cacheEntriesRemoved: result.cacheEntriesRemoved,
      });
    } catch (error) { fail(req, res, error); }
  });

  router.delete('/:documentId/versions/:versionId', ...admin, deps.requireCsrf(), deps.rateLimit, async (req, res) => {
    if (!req.auth) { res.status(401).json({ error: 'Sign in to continue.' }); return; }
    const versionId = z.uuid().safeParse(String(req.params.versionId));
    if (!versionId.success) { res.status(400).json({ error: 'That version id is not valid.' }); return; }
    try {
      const result = await service.deleteVersion({ identity: req.auth.identity, documentId: String(req.params.documentId), versionId: versionId.data });
      deps.audit(req, { event: 'policy_version_deleted', outcome: 'allowed', detail: { document: String(req.params.documentId), version_id: versionId.data, job: result.job?.id ?? null } });
      res.status(202).json(result);
    } catch (error) { fail(req, res, error); }
  });

  router.delete('/:documentId', ...admin, deps.requireCsrf(), deps.rateLimit, async (req, res) => {
    if (!req.auth) { res.status(401).json({ error: 'Sign in to continue.' }); return; }
    try {
      const result = await service.retire({ identity: req.auth.identity, documentId: String(req.params.documentId) });
      deps.audit(req, { event: 'policy_retired', outcome: 'allowed', detail: { document: String(req.params.documentId), epoch: result.epoch, job: result.job?.id ?? null } });
      res.status(202).json(result);
    } catch (error) { fail(req, res, error); }
  });

  return router;
}
