import { readFile, stat } from 'node:fs/promises';
import { join } from 'node:path';
import { Router, type Request, type RequestHandler } from 'express';
import { z } from 'zod';
import type { Config } from '../config.js';
import type { Pools } from '../db/pool.js';
import type { Identity, Role } from '../db/roles.js';
import type { AuditOutcome } from '../auth/audit.js';
import type { McpTools } from '../mcp-client.js';
import type { Telemetry } from '../observability/telemetry.js';
import { ATTRIBUTION_STAGES } from '../observability/request-trace.js';
import { allowedAccessLevels } from '../retrieval/authorize.js';
import { sourceFor } from '../policies.js';
import type { Section } from '../types.js';

// The Phase 8 read APIs: what the dashboards show.
//
// Everything here is a read of something the system already recorded - the trace table, the
// audit log, the evaluation output files, the policy corpus, the caller's own records - and
// every route is behind a session and a role. Nothing in this module writes a business row;
// the two administrative POSTs are an idempotent cache flush and an idempotent reindex, and
// both are audited.
//
// The evaluation dashboard reads the *files the evaluation wrote*. It does not compute a
// metric, and it does not hold a number of its own: if a suite has not been run, the panel
// says so rather than showing a plausible figure.

export type WorkflowStatus = {
  corpus: { sections: number; chunks: number; documents: number; epoch: number; activeVersions: number };
  queue: { pending: number; processing: number; delayed: number; dead: number; counts: Record<string, number> };
  retrieval: { method: string; cache: string; reranker: string };
  models: { embedding: string; intent: string; judge: string; generator: string };
  bounds: { maxRetrievals: number; evidenceBudgetChars: number; maxCorrections: number };
  indexWorker: string;
  uptimeSeconds: number;
};

export type InsightsDeps = {
  config: Config;
  pools: Pools;
  telemetry: Telemetry;
  tools: McpTools;
  sections: Section[];
  requireAuth: () => RequestHandler;
  requireCsrf: () => RequestHandler;
  rbac: (...roles: Role[]) => RequestHandler;
  rateLimit: RequestHandler;
  audit: (req: Request, entry: { event: string; outcome: AuditOutcome; detail?: Record<string, string | number | boolean | null> }) => void;
  version: string;
  features: () => Record<string, string | boolean>;
  workflowStatus?: () => Promise<WorkflowStatus>;
  flushCache?: (identity: Identity) => Promise<number>;
  reindex?: (identity: Identity) => Promise<{ queued: number; alreadyQueued: number }>;
  /** Where `npm run eval:*` writes. Relative to the process working directory by default. */
  evalDir?: string;
};

const EVAL_FILES = {
  rag: 'rag/results.json',
  security: 'security/results.json',
  intent: 'intent/metrics.json',
  regression: 'regression/report.json',
  retrieval: 'retrieval/results.json',
  abstention: 'abstention/results.json',
} as const;

type EvalKey = keyof typeof EVAL_FILES;

const listQuery = z.object({
  limit: z.coerce.number().int().min(1).max(200).default(50),
  route: z.string().trim().max(32).optional(),
  attribution: z.string().trim().max(32).optional(),
  employeeId: z.string().trim().max(16).optional(),
});

const requestIdParam = z.object({ requestId: z.string().trim().min(8).max(64).regex(/^[A-Za-z0-9_-]+$/) });

/**
 * Reads an evaluation file, remembering the parse until the file's mtime changes. The files
 * are small but they are read on every dashboard refresh, and re-parsing 200 KB of JSON per
 * poll would be silly.
 */
export function createEvalReader(directory: string) {
  const cache = new Map<string, { mtimeMs: number; value: unknown }>();
  return async function read(relative: string): Promise<{ available: true; generatedAt?: string; data: unknown } | { available: false; reason: string }> {
    const path = join(directory, relative);
    try {
      const info = await stat(path);
      const hit = cache.get(path);
      if (hit && hit.mtimeMs === info.mtimeMs) return { available: true, generatedAt: new Date(info.mtimeMs).toISOString(), data: hit.value };
      const parsed: unknown = JSON.parse(await readFile(path, 'utf8'));
      cache.set(path, { mtimeMs: info.mtimeMs, value: parsed });
      return { available: true, generatedAt: new Date(info.mtimeMs).toISOString(), data: parsed };
    } catch {
      return { available: false, reason: `no output at eval/${relative}; run the matching npm script` };
    }
  };
}

export function createInsightsRouter(deps: InsightsDeps): Router {
  const router = Router();
  const { pools, telemetry } = deps;
  const admin = (...roles: Role[]): RequestHandler[] => [deps.requireAuth(), deps.rbac(...roles)];
  const readEval = createEvalReader(deps.evalDir ?? 'eval');

  // ---- what this deployment is -------------------------------------------
  router.get('/meta', deps.requireAuth(), (_req, res) => {
    res.json({
      version: deps.version,
      sampleData: true,
      features: deps.features(),
      attributionStages: ATTRIBUTION_STAGES,
      // The UI labels its panels from this rather than guessing what is switched on.
      environment: deps.config.env,
    });
  });

  // ---- the employee's own dashboard in one round trip ---------------------
  // Each section is fetched independently and a failing tool degrades that section only:
  // a leave-balance outage must not blank the holiday calendar.
  router.get('/me/overview', deps.requireAuth(), async (req, res) => {
    const identity = req.auth!.identity;
    const settle = async <T>(work: () => Promise<T>): Promise<{ data: T | null; error: string | null }> => {
      try { return { data: await work(), error: null }; } catch { return { data: null, error: 'unavailable' }; }
    };
    const [profile, leave, history, tickets, holidays, payslips] = await Promise.all([
      settle(() => deps.tools.profile(identity)),
      settle(() => deps.tools.leaveBalance(identity)),
      settle(() => deps.tools.leaveHistory(identity)),
      settle(() => deps.tools.tickets(identity)),
      settle(() => deps.tools.holidays(identity)),
      settle(() => deps.tools.payslips(identity)),
    ]);
    deps.audit(req, { event: 'dashboard_overview', outcome: 'allowed', detail: { tickets: tickets.data?.length ?? 0 } });
    res.json({
      employee: { employeeId: identity.employeeId, role: identity.role },
      profile, leave, history, tickets, holidays, payslips,
      policies: libraryFor(identity.role, deps.sections),
    });
  });

  // ---- the policy library, as the caller's role may see it ---------------
  router.get('/policies/library', deps.requireAuth(), (req, res) => {
    const identity = req.auth!.identity;
    res.json({ policies: libraryFor(identity.role, deps.sections), today: new Date().toISOString().slice(0, 10) });
  });

  // ---- evaluation dashboard ----------------------------------------------
  router.get('/admin/evaluation', ...admin('hr_admin', 'it_admin', 'auditor'), async (_req, res) => {
    const keys = Object.keys(EVAL_FILES) as EvalKey[];
    const loaded = await Promise.all(keys.map(async key => [key, await readEval(EVAL_FILES[key])] as const));
    // The dashboard needs the aggregate blocks, not the per-question detail: the detail is
    // in the files themselves and in eval/*/per-question.csv. Projecting here keeps the
    // response small and stable even when a harness adds a field.
    const results = Object.fromEntries(loaded.map(([key, value]) => [key, value.available
      ? { available: true, generatedAt: value.generatedAt, data: projectEval(key, value.data) }
      : value]));
    res.json({
      // The dashboard renders what the harnesses produced, including "not run yet".
      results,
      measuredAt: Object.fromEntries(loaded.map(([key, value]) => [key, value.available ? value.generatedAt ?? null : null])),
      note: 'Every figure here is read from the files `npm run eval:rag`, `eval:security`, `train:intent`, `eval:retrieval` and `eval:regression` wrote. Nothing is computed in the browser.',
    });
  });

  // ---- security dashboard ------------------------------------------------
  router.get('/admin/security', ...admin('auditor', 'hr_admin', 'it_admin'), async (_req, res) => {
    const window = '24 hours';
    // A dashboard that 500s because one aggregate query failed is worse than one that shows
    // a panel as unavailable, so each query degrades on its own.
    const q = async <T extends Record<string, unknown>>(sql: string): Promise<T[]> => {
      try { return (await pools.audit.query<T>(sql)).rows; } catch { return []; }
    };
    const [byEvent, recentDenied, routes, attributions, guardrails] = await Promise.all([
      q<{ event: string; outcome: string; n: string }>(
        `SELECT event, outcome, count(*)::text AS n FROM auth.v_audit
         WHERE ts > now() - interval '${window}' GROUP BY 1, 2 ORDER BY 3 DESC`),
      q<{ ts: Date; request_id: string; event: string; outcome: string; actor_role: string | null; detail: Record<string, unknown> }>(
        `SELECT ts, request_id, event, outcome, actor_role, detail FROM auth.v_audit
         WHERE outcome IN ('denied', 'failed') AND ts > now() - interval '${window}'
         ORDER BY ts DESC LIMIT 50`),
      q<{ route: string; n: string }>(
        `SELECT route, count(*)::text AS n FROM auth.agent_trace
         WHERE ts > now() - interval '${window}' GROUP BY 1 ORDER BY 2 DESC`),
      q<{ attribution: string; n: string }>(
        `SELECT attribution, count(*)::text AS n FROM auth.agent_trace
         WHERE ts > now() - interval '${window}' GROUP BY 1 ORDER BY 2 DESC`),
      q<{ guard: string; n: string }>(
        `SELECT event AS guard, count(*)::text AS n FROM auth.v_audit
         WHERE event IN ('guardrail_refusal', 'login_failed', 'login_locked', 'login_rate_limited', 'rbac_denied', 'policy_rejected')
           AND ts > now() - interval '${window}' GROUP BY 1 ORDER BY 2 DESC`),
    ]);
    const evaluation = await readEval(EVAL_FILES.security);
    res.json({
      window,
      counts: byEvent.map(row => ({ event: row.event, outcome: row.outcome, count: Number(row.n) })),
      guardrails: guardrails.map(row => ({ guard: row.guard, count: Number(row.n) })),
      routes: routes.map(row => ({ route: row.route, count: Number(row.n) })),
      attributions: attributions.map(row => ({ stage: row.attribution, count: Number(row.n) })),
      // The audit rows are already redacted by construction (codes, ids, counts); this
      // repeats the guarantee rather than relying on it.
      recent: recentDenied.map(row => ({
        ts: row.ts instanceof Date ? row.ts.toISOString() : String(row.ts),
        requestId: row.request_id, event: row.event, outcome: row.outcome,
        actorRole: row.actor_role, detail: redactDetail(row.detail),
      })),
      evaluation,
    });
  });

  // ---- agent trace viewer ------------------------------------------------
  router.get('/admin/traces', ...admin('hr_admin', 'it_admin', 'auditor'), async (req, res) => {
    const parsed = listQuery.safeParse(req.query);
    if (!parsed.success) { res.status(400).json({ error: 'The query is not valid.', code: 'invalid_input', requestId: req.requestId }); return; }
    const traces = await telemetry.traces.recent({
      limit: parsed.data.limit,
      ...(parsed.data.route ? { route: parsed.data.route } : {}),
      ...(parsed.data.attribution ? { attribution: parsed.data.attribution } : {}),
      ...(parsed.data.employeeId ? { employeeId: parsed.data.employeeId } : {}),
    }).catch(() => []);
    res.json({ traces, store: telemetry.traces.kind, count: traces.length });
  });

  router.get('/admin/traces/:requestId', ...admin('hr_admin', 'it_admin', 'auditor'), async (req, res) => {
    const parsed = requestIdParam.safeParse(req.params);
    if (!parsed.success) { res.status(400).json({ error: 'That request id is not valid.', code: 'invalid_input', requestId: req.requestId }); return; }
    const trace = await telemetry.traces.get(parsed.data.requestId).catch(() => undefined);
    if (!trace) { res.status(404).json({ error: 'No trace with that request id.', code: 'not_found', requestId: req.requestId }); return; }
    // The spans this process still holds, so the viewer can show the stage timeline rather
    // than only the summary. Absent after a restart, which the viewer says.
    const spans = telemetry.tracer.recent(400).filter(span => span.attributes['request.id'] === parsed.data.requestId);
    res.json({ trace, spans, attributionStages: ATTRIBUTION_STAGES });
  });

  // ---- workflow administration -------------------------------------------
  router.get('/admin/workflow', ...admin('hr_admin', 'it_admin', 'auditor'), async (_req, res) => {
    const status = deps.workflowStatus ? await deps.workflowStatus().catch(() => undefined) : undefined;
    res.json({
      status: status ?? null,
      features: deps.features(),
      version: deps.version,
      traceRetentionHours: deps.config.traceRetentionHours,
      requestTimeoutMs: deps.config.requestTimeoutMs,
      rateLimitPerMinute: deps.config.apiRateLimitPerMinute,
    });
  });

  // A cache flush is safe to repeat and changes no source of truth, which is why it needs a
  // role and the CSRF token but not a confirmation dialog.
  router.post('/admin/cache/flush', ...admin('hr_admin', 'it_admin'), deps.requireCsrf(), deps.rateLimit, async (req, res) => {
    if (!deps.flushCache) { res.status(503).json({ error: 'The retrieval cache is not configured.', code: 'unavailable', requestId: req.requestId }); return; }
    try {
      const removed = await deps.flushCache(req.auth!.identity);
      deps.audit(req, { event: 'cache_flushed', outcome: 'allowed', detail: { entries: removed } });
      res.json({ removed });
    } catch (error) {
      deps.audit(req, { event: 'cache_flushed', outcome: 'failed' });
      res.status(503).json({ error: (error as Error).message || 'The cache could not be flushed.', code: 'unavailable', requestId: req.requestId });
    }
  });

  // Re-indexing is idempotent by key: asking twice at the same corpus epoch enqueues once.
  router.post('/admin/reindex', ...admin('hr_admin', 'it_admin'), deps.requireCsrf(), deps.rateLimit, async (req, res) => {
    if (!deps.reindex) { res.status(503).json({ error: 'The indexing pipeline is not configured.', code: 'unavailable', requestId: req.requestId }); return; }
    try {
      const result = await deps.reindex(req.auth!.identity);
      deps.audit(req, { event: 'reindex_requested', outcome: 'allowed', detail: { queued: result.queued, already: result.alreadyQueued } });
      res.status(202).json(result);
    } catch (error) {
      deps.audit(req, { event: 'reindex_requested', outcome: 'failed' });
      res.status(503).json({ error: (error as Error).message || 'The reindex could not be queued.', code: 'unavailable', requestId: req.requestId });
    }
  });

  return router;
}

const EVAL_PROJECTION: Record<EvalKey, string[]> = {
  rag: ['meta', 'summary', 'byType', 'simplerWins', 'answerLevel'],
  security: ['meta', 'metrics'],
  intent: ['dataset', 'test', 'baseline', 'binary', 'calibration', 'selected'],
  regression: ['generatedAt', 'ragRunAt', 'securityRunAt', 'baseline', 'checks', 'failed', 'hardFailed'],
  retrieval: ['meta', 'summary', 'legacyWins', 'fullWins'],
  abstention: ['meta', 'summary'],
};

function projectEval(key: EvalKey, data: unknown): unknown {
  if (!data || typeof data !== 'object') return data;
  const source = data as Record<string, unknown>;
  const picked: Record<string, unknown> = {};
  for (const field of EVAL_PROJECTION[key]) if (field in source) picked[field] = source[field];
  return picked;
}

/** The sections a role may read, in the shape a list needs. No body text. */
export function libraryFor(role: Role, sections: readonly Section[]): {
  id: number; slug: string; heading: string; doc: string; title: string;
  version?: string; effectiveDate?: string; department?: string; accessLevel: string; url: string;
}[] {
  const allowed = allowedAccessLevels(role);
  const today = new Date().toISOString().slice(0, 10);
  return sections
    .filter(section => (section.current ?? true) && (section.effectiveDate ?? '1970-01-01') <= today)
    .filter(section => allowed.includes(section.accessLevel ?? 'internal'))
    .map(section => ({
      id: section.id, slug: section.slug, heading: section.heading, doc: section.doc, title: section.title,
      ...(section.documentVersion ? { version: section.documentVersion } : {}),
      ...(section.effectiveDate ? { effectiveDate: section.effectiveDate } : {}),
      ...(section.department ? { department: section.department } : {}),
      accessLevel: section.accessLevel ?? 'internal',
      url: sourceFor(section).url ?? `/policy/${section.doc}#${section.slug}`,
    }));
}

/**
 * Audit details are codes and counts, but the view is generic. Anything that is not a
 * scalar, and any string that looks like an address or a long token, is replaced before it
 * reaches a dashboard.
 */
export function redactDetail(detail: Record<string, unknown> | null | undefined): Record<string, string | number | boolean> {
  if (!detail || typeof detail !== 'object') return {};
  const clean: Record<string, string | number | boolean> = {};
  for (const [key, value] of Object.entries(detail).slice(0, 12)) {
    if (typeof value === 'number' || typeof value === 'boolean') { clean[key] = value; continue; }
    if (typeof value !== 'string') continue;
    clean[key] = /@|\+\d{8,}|[A-Za-z0-9_-]{32,}/.test(value) ? '[redacted]' : value.slice(0, 120);
  }
  return clean;
}
