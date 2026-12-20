import { randomUUID } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import { fileURLToPath } from 'node:url';
import express, { Router, type ErrorRequestHandler, type Request, type RequestHandler, type Response } from 'express';
import multer from 'multer';
import { z } from 'zod';
import type { Config } from './config.js';
import { recordAudit, type AuditOutcome } from './auth/audit.js';
import { sessionClearCookies, sessionSetCookies } from './auth/cookies.js';
import { hashPassword, needsRehash, verifyPassword } from './auth/passwords.js';
import { lockoutMinutes, SlidingWindowLimiter } from './auth/rate-limit.js';
import { signSessionToken } from './auth/jwt.js';
import { createSession, revokeSession } from './auth/sessions.js';
import {
  authenticate, rateLimit, requestContext, requestIp, requireAuth, requireCsrf, requirePageAuth,
  sameOriginOnly, securityHeaders,
} from './auth/middleware.js';
import { withIdentity, type Pools } from './db/pool.js';
import type { Identity, Role } from './db/roles.js';
import { buildAgent, type EvidenceBundle, type PolicyEvidence } from './graph.js';
import type { IntentClassifier } from './intent/router.js';
import type { McpTools } from './mcp-client.js';
import type { PolicySearch } from './search.js';
import { normalize, redact } from './guardrails.js';
import { ActionError, confirmAction, getAction, prepareAction, type ActionDeps, type ActionPreview } from './actions/service.js';
import { answerRuleQuestion } from './rules/answers.js';
import { toolByName } from './mcp/catalogue.js';
import { createPolicyRouter } from './policy/routes.js';
import type { PolicyAdminService } from './policy/service.js';
import type { IndexQueue } from './indexing/queue.js';
import type { PendingAction, Reply, Section } from './types.js';
import type { Voice } from './voice.js';
import { createTelemetry, type Telemetry } from './observability/telemetry.js';
import { buildRequestTrace } from './observability/request-trace.js';
import { requestTimeout } from './http/timeout.js';
import { apiErrorHandler } from './http/errors.js';
import { createInsightsRouter, type WorkflowStatus } from './api/insights.js';

// A placeholder hash with the current parameters, verified against a random password that
// is thrown away. Unknown usernames still pay the full scrypt cost, so response timing does
// not reveal whether an account exists.
const DUMMY_PASSWORD_HASH = 'scrypt$32768$8$1$xdIppPl+8z7sQ5y2869zjw==$foScnOU2eF93jUBr5OROMvQ22gqTXLoS8gX/lHGcnF4=';

export type AppDeps = {
  config: Config;
  pools: Pools;
  search: PolicySearch;
  sections: Section[];
  tools: McpTools;
  voice?: Voice;
  generate?: (question: string, section: Section) => Promise<string | undefined>;
  /** Phase 4: hybrid retrieval and the semantic intent classifier (optional). */
  retrieve?: (question: string, identity: Identity) => Promise<PolicyEvidence[]>;
  /** Phase 5: corrective retrieval, which reports whether the evidence is sufficient. */
  retrieveEvidence?: (question: string, identity: Identity) => Promise<EvidenceBundle>;
  /** Phase 5: structured generation from a local model. Validated before it is used. */
  generator?: (question: string, passages: readonly { id: string; heading: string; text: string }[]) => Promise<unknown>;
  intent?: IntentClassifier;
  /** Confirmed write path: prepared actions and the secret their tokens are signed with. */
  actions: ActionDeps;
  /** Phase 6: policy administration, present only when the indexing pipeline is configured. */
  policies?: PolicyAdminService;
  indexQueue?: IndexQueue;
  /**
   * Phase 8. All four are optional so a test can supply a tracer, a metric registry and a
   * trace store of its own; when they are absent the app builds an in-memory set, which
   * keeps tracing on everywhere without making it a dependency of every test.
   */
  telemetry?: Telemetry;
  /** Dependency detail for /readyz, supplied by the bootstrap that owns those connections. */
  readiness?: () => Promise<{ ready: boolean; checks: Record<string, string> }>;
  /** What the admin workflow screen shows. Absent in a harness that has no indexer. */
  workflowStatus?: () => Promise<WorkflowStatus>;
  flushCache?: (identity: Identity) => Promise<number>;
  reindex?: (identity: Identity) => Promise<{ queued: number; alreadyQueued: number }>;
  version?: string;
  evalDir?: string;
};

const escapeHtml = (value: string): string =>
  value.replace(/[&<>"']/g, character => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[character] ?? character));

export function createApp(deps: AppDeps): express.Express {
  const { config, pools, tools } = deps;
  // Created here, not imported as a singleton: the app owns its observability, and a test
  // owns the app. `tracePool` is the auth pool (INSERT) and `traceReadPool` the audit pool
  // (SELECT), which is the same split the grants make.
  const telemetry = deps.telemetry ?? createTelemetry({ config, tracePool: pools.auth, traceReadPool: pools.audit });
  const api = Router();
  // The outer deadline for every API request. It is registered first so it covers every
  // route below it, including the ones that wait on three dependencies.
  api.use(requestTimeout(config.requestTimeoutMs));
  const app = express();
  app.disable('x-powered-by');
  if (config.trustProxy) app.set('trust proxy', 'loopback');

  app.use(requestContext());
  app.use(securityHeaders());
  app.use(sameOriginOnly(config));
  // Identity is attached here and nowhere else: one verified session, one principal.
  app.use(authenticate(pools.auth, config));
  // Every request gets a root span, a latency observation and a status counter, and the
  // span is closed on `finish` so a slow dependency shows up in its duration.
  app.use(telemetry.middleware());

  const audit = (req: Request, entry: { event: string; outcome: AuditOutcome; subjectEmployeeId?: string | null; detail?: Record<string, string | number | boolean | null> }) =>
    recordAudit(pools.auth, {
      requestId: req.requestId,
      event: entry.event,
      outcome: entry.outcome,
      actorEmployeeId: req.auth?.identity.employeeId ?? null,
      actorRole: req.auth?.identity.role ?? null,
      sessionId: req.auth?.identity.sessionId ?? null,
      subjectEmployeeId: entry.subjectEmployeeId ?? null,
      ip: requestIp(req),
      detail: entry.detail,
    });

  const rbac = (...roles: Role[]): RequestHandler => (req, res, next) => {
    if (!req.auth) { res.status(401).json({ error: 'Sign in to continue.', code: 'unauthenticated', requestId: req.requestId }); return; }
    if (!roles.includes(req.auth.identity.role)) {
      void audit(req, { event: 'rbac_denied', outcome: 'denied', detail: { route: req.path, required: roles.join(','), actual: req.auth.identity.role } });
      res.status(403).json({ error: 'Your role does not allow this action.', code: 'forbidden', requestId: req.requestId });
      return;
    }
    next();
  };

  // Rate limits are per key, not global. Login is limited twice: per account+address, and
  // per address across all accounts.
  const loginLimiter = new SlidingWindowLimiter({ limit: config.login.maxAttempts, windowMs: config.login.windowMinutes * 60_000 });
  // The per-account limiter above is the tight one. The per-address limiter is a flood
  // guard only, because a shared office address must not lock out a whole team.
  const loginIpLimiter = new SlidingWindowLimiter({ limit: Math.max(50, config.login.maxAttempts * 10), windowMs: config.login.windowMinutes * 60_000 });
  const chatLimiter = new SlidingWindowLimiter({ limit: config.apiRateLimitPerMinute, windowMs: 60_000 });

  const answer = buildAgent({
    search: deps.search,
    leave: identity => tools.leaveBalance(identity),
    // Deterministic rule answers: computed from the rule book, never generated.
    rules: (question, identity) => answerRuleQuestion({ question, identity, pool: pools.read }),
    // A write request from chat becomes a prepared action, never an effect.
    propose: async (identity, question) => proposeTicketFromQuestion(deps, identity, question),
    generate: deps.generate,
    generator: deps.generator,
    retrieve: deps.retrieve,
    retrieveEvidence: deps.retrieveEvidence,
    intent: deps.intent,
    onRefusal: (reason, identity) => {
      // The refusal is recorded against the authenticated employee, never against text.
      recordAudit(pools.auth, {
        requestId: 'graph', event: 'guardrail_refusal', outcome: 'denied',
        actorEmployeeId: identity.employeeId, actorRole: identity.role, sessionId: identity.sessionId,
        detail: { reason },
      }).catch(() => undefined);
    },
  });

  // ---- health, readiness and metrics --------------------------------------
  // Liveness answers "is the process alive" and must not depend on anything else, or an
  // orchestrator will restart a healthy process because a dependency is down. Readiness
  // answers "can it serve", names the dependency that is not ready, and is the one an
  // orchestrator should use to take an instance out of rotation.
  app.get('/healthz', (_req, res) => {
    res.json({ status: 'ok', uptimeSeconds: Math.round(process.uptime()), version: deps.version ?? 'unknown' });
  });
  app.get('/readyz', async (_req, res) => {
    const checks: Record<string, string> = {};
    try { await pools.read.query('SELECT 1'); checks.database = 'ok'; } catch { checks.database = 'unavailable'; }
    if (deps.readiness) {
      try { Object.assign(checks, (await deps.readiness()).checks); }
      catch { checks.dependencies = 'unavailable'; }
    }
    const ready = !Object.values(checks).some(value => value !== 'ok' && value !== 'off');
    res.status(ready ? 200 : 503).json({ status: ready ? 'ready' : 'degraded', checks, inFlight: telemetry.inFlight() });
  });
  app.get('/metrics', telemetry.metricsHandler(config));

  // ---- authentication -----------------------------------------------------
  const loginInput = z.object({
    username: z.string().trim().toLowerCase().min(3).max(40).regex(/^[a-z][a-z0-9._-]{2,39}$/),
    password: z.string().min(1).max(200),
  }).strict();

  api.post('/auth/login', express.json({ limit: '2kb' }), rateLimit(loginIpLimiter, req => requestIp(req) ?? 'unknown'), async (req, res) => {
    const parsed = loginInput.safeParse(req.body);
    if (!parsed.success) { res.status(400).json({ error: 'Enter your username and password.' }); return; }
    const { username, password } = parsed.data;
    const address = requestIp(req) ?? 'unknown';

    const accountLimit = loginLimiter.consume(`${address}|${username}`);
    if (!accountLimit.allowed) {
      await audit(req, { event: 'login_rate_limited', outcome: 'denied', detail: { scope: 'account' } });
      res.setHeader('Retry-After', String(accountLimit.retryAfterSeconds));
      res.status(429).json({ error: 'Too many sign-in attempts. Try again in a few minutes.' });
      return;
    }

    const found = await pools.auth.query<{
      employee_id: string; password_hash: string; must_change: boolean; failed_attempts: number; locked_until: Date | null;
      status: string; role: Role; full_name: string;
    }>('SELECT employee_id, password_hash, must_change, failed_attempts, locked_until, status, role, full_name FROM auth.resolve_credential($1)', [username]);
    const row = found.rows[0];

    if (row?.locked_until && row.locked_until.getTime() > Date.now()) {
      await audit(req, { event: 'login_locked', outcome: 'denied', subjectEmployeeId: row.employee_id, detail: { retry_after_s: Math.ceil((row.locked_until.getTime() - Date.now()) / 1000) } });
      res.status(429).json({ error: 'This account is temporarily locked after repeated failed sign-ins.' });
      return;
    }

    const verified = await verifyPassword(password, row?.password_hash ?? DUMMY_PASSWORD_HASH);
    const usable = Boolean(row) && row?.status === 'active';
    if (!row || !verified || !usable) {
      if (row) {
        const attempts = row.failed_attempts + 1;
        const lockMinutes = lockoutMinutes(attempts, config.login.maxAttempts);
        await pools.auth.query(
          `UPDATE auth.credential
             SET failed_attempts = $2,
                 locked_until = CASE WHEN $3::int > 0 THEN now() + make_interval(mins => $3::int) ELSE locked_until END
           WHERE employee_id = $1`,
          [row.employee_id, attempts, lockMinutes],
        );
      }
      await audit(req, {
        event: 'login_failed', outcome: 'failed',
        subjectEmployeeId: row?.employee_id ?? null,
        detail: { reason: !row ? 'unknown_account' : !verified ? 'bad_password' : 'account_not_active' },
      });
      // One message for every failure mode: the response never says which part was wrong.
      res.status(401).json({ error: 'Username or password is incorrect.' });
      return;
    }

    // Rehash on login when the stored parameters are weaker than current policy.
    if (needsRehash(row.password_hash)) {
      const upgraded = await hashPassword(password);
      await pools.auth.query('UPDATE auth.credential SET password_hash = $2, password_changed_at = now() WHERE employee_id = $1', [row.employee_id, upgraded]);
    }
    await pools.auth.query('UPDATE auth.credential SET failed_attempts = 0, locked_until = NULL WHERE employee_id = $1', [row.employee_id]);
    loginLimiter.reset(`${address}|${username}`);

    const who = { role: row.role, full_name: row.full_name };

    const session = await createSession(pools.auth, {
      employeeId: row.employee_id, role: who.role, fullName: who.full_name,
      ttlMinutes: config.sessionTtlMinutes, ip: requestIp(req), userAgent: req.get('user-agent') ?? null,
    });
    // The cookie carries a signed JWT whose `sid` claim names the server-side session. The
    // raw session id never leaves the server; the database stores only its hash.
    const token = signSessionToken(
      { sub: row.employee_id, sid: session.sid, role: who.role, jti: randomUUID() },
      config.sessionSecret, config.sessionTtlMinutes * 60,
    ).token;
    for (const cookie of sessionSetCookies({ sid: token, csrfToken: session.csrfToken, maxAgeSeconds: config.sessionTtlMinutes * 60, secure: config.cookieSecure })) {
      res.append('Set-Cookie', cookie);
    }
    await audit(req, {
      event: 'login_success', outcome: 'allowed', subjectEmployeeId: row.employee_id,
      detail: { role: who.role },
    });
    // The session identity is not on the request yet, so the audit entry above records the
    // actor explicitly rather than from middleware state.
    await recordAudit(pools.auth, {
      requestId: req.requestId, event: 'session_created', outcome: 'allowed',
      actorEmployeeId: row.employee_id, actorRole: who.role, sessionId: session.sid, ip: requestIp(req),
      detail: { expires_at: session.expiresAt.toISOString() },
    });
    res.json({ employee: { employeeId: row.employee_id, fullName: who.full_name, role: who.role }, csrfToken: session.csrfToken, expiresAt: session.expiresAt.toISOString() });
  });

  api.get('/auth/session', requireAuth(), (req, res) => {
    const { identity, session } = req.auth!;
    res.json({
      employee: { employeeId: identity.employeeId, fullName: session.full_name, role: identity.role },
      expiresAt: session.expires_at.toISOString(),
    });
  });

  api.post('/auth/logout', requireAuth(), requireCsrf(), async (req, res) => {
    const { identity } = req.auth!;
    await revokeSession(pools.auth, identity.sessionId, 'logout');
    for (const cookie of sessionClearCookies(config.cookieSecure)) res.append('Set-Cookie', cookie);
    await audit(req, { event: 'logout', outcome: 'allowed' });
    res.json({ ok: true });
  });

  // ---- employee self-service (through MCP) --------------------------------
  api.get('/me', requireAuth(), async (req, res) => {
    try {
      const profile = await tools.profile(req.auth!.identity);
      await audit(req, { event: 'tool_call', outcome: 'allowed', detail: { tool: 'get_my_employee_profile' } });
      res.json({ profile });
    } catch { res.status(503).json({ error: 'Your profile is temporarily unavailable.' }); }
  });

  api.get('/me/leave', requireAuth(), async (req, res) => {
    try {
      const balance = await tools.leaveBalance(req.auth!.identity);
      await audit(req, { event: 'tool_call', outcome: 'allowed', detail: { tool: 'get_my_leave_balance' } });
      res.json({ balance });
    } catch {
      await audit(req, { event: 'tool_call', outcome: 'failed', detail: { tool: 'get_my_leave_balance' } });
      res.status(503).json({ error: 'Your leave balance is temporarily unavailable.' });
    }
  });

  api.get('/me/tickets', requireAuth(), async (req, res) => {
    try {
      const tickets = await tools.tickets(req.auth!.identity);
      await audit(req, { event: 'tool_call', outcome: 'allowed', detail: { tool: 'get_my_it_tickets', rows: tickets.length } });
      res.json({ tickets });
    } catch { res.status(503).json({ error: 'Your tickets are temporarily unavailable.' }); }
  });

  api.get('/holidays', requireAuth(), async (req, res) => {
    try {
      const holidays = await tools.holidays(req.auth!.identity);
      await audit(req, { event: 'tool_call', outcome: 'allowed', detail: { tool: 'get_company_holidays', rows: holidays.length } });
      res.json({ holidays });
    }
    catch { res.status(503).json({ error: 'The holiday calendar is temporarily unavailable.' }); }
  });

  api.get('/me/leave/history', requireAuth(), async (req, res) => {
    try {
      const requests = await tools.leaveHistory(req.auth!.identity);
      await audit(req, { event: 'tool_call', outcome: 'allowed', detail: { tool: 'get_my_leave_history', rows: requests.length } });
      res.json({ requests });
    } catch { res.status(503).json({ error: 'Your leave history is temporarily unavailable.' }); }
  });

  api.get('/me/payslips', requireAuth(), async (req, res) => {
    try {
      const payslips = await tools.payslips(req.auth!.identity);
      await audit(req, { event: 'tool_call', outcome: 'allowed', detail: { tool: 'get_my_payslip_summary', rows: payslips.length } });
      res.json({ payslips });
    } catch { res.status(503).json({ error: 'Your payslip summary is temporarily unavailable.' }); }
  });

  api.get('/me/tickets/:id', requireAuth(), async (req, res) => {
    const id = z.uuid().safeParse(req.params.id);
    if (!id.success) { res.status(400).json({ error: 'That ticket id is not valid.' }); return; }
    try {
      res.json({ ticket: await tools.ticketStatus(req.auth!.identity, id.data) });
    } catch (error) {
      // Another employee's ticket is reported as not found, exactly like an unknown id.
      const code = (error as { code?: string }).code;
      await audit(req, { event: 'tool_call', outcome: code === 'not_found' ? 'denied' : 'failed', detail: { tool: 'get_my_ticket_status', code: code ?? 'error' } });
      res.status(code === 'not_found' ? 404 : 503).json({ error: code === 'not_found' ? 'No ticket with that id belongs to your account.' : 'That ticket is temporarily unavailable.' });
    }
  });

  // ---- confirmed write actions -------------------------------------------
  // Prepare validates the arguments and the rules and returns a preview. Confirm is the
  // only path that writes, and it needs the session, the CSRF token and the digest of the
  // preview that was shown. The model cannot call either of them.
  const actionInput = z.object({
    tool: z.string().min(3).max(64),
    args: z.record(z.string(), z.unknown()).default({}),
    idempotencyKey: z.string().min(8).max(64).optional(),
  }).strict();

  const actionFailure = (req: Request, res: Response, error: unknown, event: string): void => {
    if (error instanceof ActionError) {
      void audit(req, { event, outcome: error.code === 'forbidden' ? 'denied' : 'failed', detail: { code: error.code } });
      res.status(error.status).json({ error: error.message, code: error.code, details: error.details });
      return;
    }
    void audit(req, { event, outcome: 'error', detail: { code: 'unexpected' } });
    res.status(503).json({ error: 'That action could not be completed right now.', code: 'unavailable' });
  };

  api.post('/actions', requireAuth(), requireCsrf(), rateLimit(chatLimiter, req => req.auth?.identity.sessionId ?? 'anonymous'), express.json({ limit: '8kb' }), async (req, res) => {
    const parsed = actionInput.safeParse(req.body);
    if (!parsed.success) { res.status(400).json({ error: 'Send a tool name and its arguments.', code: 'invalid_input' }); return; }
    try {
      const action = await prepareAction(deps.actions, req.auth!.identity, parsed.data);
      await audit(req, { event: 'action_prepared', outcome: 'allowed', detail: { tool: action.tool, action_id: action.id } });
      res.status(201).json({ action });
    } catch (error) { actionFailure(req, res, error, 'action_prepared'); }
  });

  api.get('/actions/:id', requireAuth(), async (req, res) => {
    const id = z.uuid().safeParse(req.params.id);
    if (!id.success) { res.status(400).json({ error: 'That action id is not valid.' }); return; }
    const action = await getAction(deps.actions, req.auth!.identity, id.data);
    if (!action) { res.status(404).json({ error: 'That action does not exist for this account.' }); return; }
    res.json({ action });
  });

  api.post('/actions/:id/confirm', requireAuth(), requireCsrf(), rateLimit(chatLimiter, req => req.auth?.identity.sessionId ?? 'anonymous'), express.json({ limit: '2kb' }), async (req, res) => {
    const id = z.uuid().safeParse(req.params.id);
    const body = z.object({ digest: z.string().regex(/^[0-9a-f]{64}$/) }).strict().safeParse(req.body);
    if (!id.success || !body.success) {
      res.status(400).json({ error: 'Send the digest of the prepared action you confirmed.', code: 'invalid_input' });
      return;
    }
    try {
      const result = await confirmAction(deps.actions, req.auth!.identity, {
        actionId: id.data, digest: body.data.digest, sessionId: req.auth!.identity.sessionId,
      });
      await audit(req, { event: 'action_confirmed', outcome: 'allowed', detail: { action_id: id.data } });
      res.json({ result });
    } catch (error) { actionFailure(req, res, error, 'action_confirmed'); }
  });

  // ---- administration, each role gets exactly one door -------------------
  api.get('/admin/employees', requireAuth(), rbac('hr_admin'), async (req, res) => {
    const rows = await withIdentity(pools.read, req.auth!.identity, client =>
      client.query<{ employee_id: string; full_name: string; job_title: string; department: string; role: string }>(
        'SELECT employee_id, full_name, job_title, department, role FROM helpdesk.v_my_profile ORDER BY employee_id'));
    res.json({ employees: rows.rows });
  });

  api.get('/admin/leave', requireAuth(), rbac('hr_admin'), async (req, res) => {
    const rows = await withIdentity(pools.read, req.auth!.identity, client =>
      client.query<{ employee_id: string; annual_days_left: string }>(
        'SELECT employee_id, annual_days_left FROM helpdesk.v_my_leave ORDER BY employee_id'));
    res.json({ balances: rows.rows });
  });

  api.get('/it/tickets', requireAuth(), rbac('it_admin'), async (req, res) => {
    const rows = await withIdentity(pools.read, req.auth!.identity, client =>
      client.query('SELECT id::text, employee_id, subject, category, status, created_at FROM helpdesk.v_my_tickets ORDER BY created_at DESC LIMIT 100'));
    res.json({ tickets: rows.rows });
  });

  api.get('/audit/recent', requireAuth(), rbac('auditor'), async (req, res) => {
    // The auditor role holds SELECT on this view and nothing else: no employee records, no
    // credentials, no sessions.
    const limit = Math.min(Number(req.query.limit ?? 50) || 50, 200);
    const rows = await pools.audit.query(
      `SELECT id, ts, request_id, event, outcome, actor_employee_id, subject_employee_id, actor_role, session_id, detail
       FROM auth.v_audit ORDER BY ts DESC LIMIT $1`, [limit]);
    res.json({ events: rows.rows });
  });

  // ---- policy administration (Phase 6) ------------------------------------
  // Uploading a document never changes what the assistant answers; activation does. The
  // router only admits administrators, the service decides which categories each may manage.
  if (deps.policies && deps.indexQueue) {
    api.use('/admin/policies', createPolicyRouter({
      service: deps.policies,
      queue: deps.indexQueue,
      config,
      rbac,
      requireAuth,
      requireCsrf,
      rateLimit: rateLimit(chatLimiter, req => req.auth?.identity.sessionId ?? 'anonymous'),
      audit,
    }));
  }

  // ---- chat and voice -----------------------------------------------------
  const input = z.object({ question: z.string().max(500).transform(normalize).pipe(z.string().min(1)) }).strict();
  const uploads = multer({ storage: multer.memoryStorage(), limits: { fileSize: 5 * 1024 * 1024, files: 1, fields: 0, parts: 2 } });

  api.post('/chat', requireAuth(), requireCsrf(), rateLimit(chatLimiter, req => req.auth?.identity.sessionId ?? 'anonymous'), express.json({ limit: '4kb' }), async (req, res) => {
    const parsed = input.safeParse(req.body);
    if (!parsed.success) {
      res.status(400).json({ error: 'Send one nonblank question of at most 500 characters.', code: 'invalid_input', requestId: req.requestId });
      return;
    }
    const identity = req.auth!.identity;
    const started = performance.now();
    let lastTool: { name: string; outcome: 'allowed' | 'failed' | 'denied' } | null = null;
    let result: Reply;
    try {
      // One span for the workflow, with each lifecycle step as an event on it. The graph
      // reports the steps it took; nothing here re-derives them.
      result = await telemetry.span('workflow.chat', { 'request.id': req.requestId }, async span => {
        const reply = await answer(parsed.data.question, identity, (tool, outcome) => {
          lastTool = { name: tool, outcome };
          telemetry.metrics.tool(tool, outcome);
          void audit(req, { event: 'tool_call', outcome, detail: { tool } });
        });
        span.setAttribute('request.route', reply.route);
        if (reply.trace?.intent) span.setAttribute('intent.label', reply.trace.intent);
        if (typeof reply.trace?.confidence === 'number') span.setAttribute('intent.confidence', reply.trace.confidence);
        if (reply.trace?.retrieval) {
          span.setAttribute('retrieval.method', reply.trace.retrieval.method);
          span.setAttribute('retrieval.abstained', reply.trace.retrieval.abstained);
        }
        for (const step of reply.trace?.workflow?.steps ?? []) span.addEvent(`step.${step}`);
        return reply;
      });
    } catch (error) {
      // The graph already turns a dependency failure into an `unavailable` reply; reaching
      // here means something it did not anticipate. Logged by name, never by content.
      telemetry.logger.error('chat_failed', { request_id: req.requestId, reason: (error as Error).name, status: 503 });
      telemetry.metrics.error('chat_failed');
      res.status(503).json({ error: 'The helpdesk could not answer that right now.', code: 'unavailable', requestId: req.requestId });
      return;
    }
    const trace = buildRequestTrace({
      requestId: req.requestId, employeeId: identity.employeeId, role: identity.role,
      reply: result, latencyMs: performance.now() - started, tool: lastTool,
    });
    telemetry.metrics.chat(result.route);
    if (result.trace?.intent) telemetry.metrics.intent(result.trace.intent, result.trace.intentAction ?? 'route');
    if (result.trace?.retrieval) {
      telemetry.metrics.retrieval(
        result.trace.retrieval.method,
        result.trace.retrieval.abstained ? 'abstained' : 'hit',
        (result.trace.retrieval.durationMs ?? 0) / 1000,
      );
    }
    // Recorded before the response is written: a trace that lands after the client has moved
    // on is a trace the viewer cannot open from the answer it describes.
    await telemetry.record(trace);
    await audit(req, { event: 'chat', outcome: 'allowed', detail: {
      route: result.route,
      // Authorized diagnostics only: the label and its confidence, never the question text.
      intent: result.trace?.intent ?? null,
      intent_confidence: result.trace?.confidence ?? null,
      retrieval_method: result.trace?.retrieval?.method ?? null,
      // Phase 5 lifecycle: which steps ran, how many retrievals, and what the evidence check
      // decided. Codes and counts only - never the question, never the answer.
      workflow_steps: result.trace?.workflow?.steps.join('>') ?? null,
      retrievals: result.trace?.workflow?.retrievals ?? null,
      evidence_sufficient: result.trace?.workflow?.sufficient ?? null,
      answer_engine: result.trace?.workflow?.engine ?? null,
      attribution: trace.attribution,
    } });
    res.json({ ...result, requestId: req.requestId });
  });

  api.post('/voice', requireAuth(), requireCsrf(), rateLimit(chatLimiter, req => req.auth?.identity.sessionId ?? 'anonymous'), uploads.single('audio'), async (req, res) => {
    const voice = deps.voice;
    if (!voice) { res.status(503).json({ error: 'Hosted voice is not configured. Use browser voice instead.' }); return; }
    if (!req.file?.size || !supportedAudioType(req.file.mimetype)) { res.status(400).json({ error: 'Send a supported microphone recording.' }); return; }
    let parsed;
    try { parsed = input.safeParse({ question: await voice.transcribe(req.file.buffer, req.file.mimetype) }); }
    catch { res.status(502).json({ error: 'Could not transcribe audio. Try again, switch to browser voice, or type your question.' }); return; }
    if (!parsed.success) { res.status(400).json({ error: 'No usable speech detected. Try a short English question.' }); return; }
    const result = await answer(parsed.data.question, req.auth!.identity, (tool, outcome) => {
      void audit(req, { event: 'tool_call', outcome, detail: { tool, route: 'voice' } });
    });
    let audio: string | undefined;
    try { audio = await voice.speak(result.answer); } catch { /* Browser can speak the same safe text. */ }
    const transcript = result.route === 'blocked' ? '[blocked input]' : redact(parsed.data.question).clean;
    // A voice request is traced like a typed one: the same workflow ran, and a bad spoken
    // answer needs the same "which stage" answer as a bad typed one.
    await telemetry.record(buildRequestTrace({
      requestId: req.requestId, employeeId: req.auth!.identity.employeeId, role: req.auth!.identity.role,
      reply: result, latencyMs: 0,
    }));
    telemetry.metrics.chat(result.route);
    await audit(req, { event: 'voice_chat', outcome: 'allowed', detail: { route: result.route } });
    res.json({ ...result, transcript, audio } satisfies Reply & { transcript: string; audio?: string });
  });

  api.get('/status', (_req, res) => { res.json({ voice: deps.voice ? 'hosted' : 'browser' }); });

  // ---- Phase 8: the dashboard read APIs and the two admin actions --------
  api.use(createInsightsRouter({
    config, pools, telemetry, tools, sections: deps.sections,
    requireAuth, requireCsrf, rbac, audit,
    rateLimit: rateLimit(chatLimiter, req => req.auth?.identity.sessionId ?? 'anonymous'),
    version: deps.version ?? '2.0.0',
    features: () => ({
      voice: deps.voice ? 'hosted' : 'browser',
      generator: deps.generator ? 'local' : deps.generate ? 'hosted' : 'extractive',
      retrieval: deps.retrieveEvidence ? 'corrective' : deps.retrieve ? 'hybrid' : 'lexical',
      intent: deps.intent ? 'model' : 'keyword',
      indexer: deps.indexQueue ? 'running' : 'off',
      policies: deps.policies ? 'manageable' : 'read-only',
      tracing: telemetry.traces.kind,
      metrics: config.metrics.enabled ? 'on' : 'off',
      otlp: config.otel.endpoint ? 'on' : 'off',
    }),
    ...(deps.workflowStatus ? { workflowStatus: deps.workflowStatus } : {}),
    ...(deps.flushCache ? { flushCache: deps.flushCache } : {}),
    ...(deps.reindex ? { reindex: deps.reindex } : {}),
    ...(deps.evalDir ? { evalDir: deps.evalDir } : {}),
  }));

  // The terminal error handler for everything above it, so a thrown error becomes
  // `{error, code, requestId}` rather than Express's HTML stack page.
  api.use(apiErrorHandler());

  // One router, two prefixes. `/api/v1` is the versioned contract the UI and any other
  // client should use; `/api` is the same handlers mounted for the clients that existed
  // before it. There is a single implementation, so the two cannot drift apart.
  app.use('/api/v1', api);
  app.use('/api', api);

  // ---- pages --------------------------------------------------------------
  const publicDirectory = process.env.PUBLIC_DIR ?? fileURLToPath(new URL('../../public', import.meta.url));

  app.get('/', requirePageAuth(), async (_req, res) => {
    res.type('html').send(await readFile(`${publicDirectory}/index.html`, 'utf8'));
  });

  app.get('/index.html', requirePageAuth(), async (_req, res) => {
    res.type('html').send(await readFile(`${publicDirectory}/index.html`, 'utf8'));
  });

  // The dashboard pages are served behind the session like the assistant is. They are static
  // shells with no data in them: every panel fetches from an API that checks the role, so a
  // page a role may not use renders a clear notice rather than a blank screen, and the HTML
  // itself leaks nothing.
  for (const page of ['dashboard', 'admin', 'evaluation', 'security', 'traces'] as const) {
    app.get(`/${page}.html`, requirePageAuth(), async (_req, res) => {
      res.type('html').send(await readFile(`${publicDirectory}/${page}.html`, 'utf8'));
    });
  }

  app.get('/policy/:name', requirePageAuth(), (req, res) => {
    const list = deps.sections.filter(section => section.doc === req.params.name);
    if (!list.length) { res.sendStatus(404); return; }
    res.type('html').send(policyPage(list));
  });

  app.use(express.static(publicDirectory, { index: false, etag: false, maxAge: 0 }));

  const errors: ErrorRequestHandler = (error, _req, res, _next) => {
    if (res.headersSent) { res.end(); return; }
    const bad = error instanceof multer.MulterError || (error as { status?: number })?.status === 400 || (error as { status?: number })?.status === 413;
    res.status(bad ? 400 : 500).json({ error: bad ? 'Invalid request or recording too large.' : 'Helpdesk request failed.' });
  };
  app.use(errors);

  return app;
}

function supportedAudioType(mime: string): boolean {
  return ['audio/webm', 'audio/ogg', 'audio/mp4', 'audio/wav'].includes(mime.split(';')[0] ?? '');
}

function policyPage(list: Section[]): string {
  const title = escapeHtml(list[0]?.title ?? 'Policy');
  return `<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>${title} | SecureDesk</title><link rel="stylesheet" href="/style.css"></head><body><main class="shell source-page"><a class="back" href="/">← Back to the assistant</a><p class="eyebrow">SOURCE DOCUMENT · SYNTHETIC</p><h1>${title}</h1>${list.map(section => `<section class="panel excerpt" id="${escapeHtml(section.slug)}"><h2>${escapeHtml(section.heading)}</h2><p>${escapeHtml(section.body).replace(/\*\*(.+?)\*\*/g, '<strong>$1</strong>')}</p></section>`).join('')}</main></body></html>`;
}

export type { Response };

/**
 * Turns a chat request to raise a ticket into a prepared action. The ticket text is the
 * question the employee typed and the category is inferred from keywords; both are shown in
 * the preview before anything happens, and the employee can reject them.
 */
async function proposeTicketFromQuestion(deps: AppDeps, identity: Identity, question: string): Promise<PendingAction | undefined> {
  // Leave needs dates the question rarely carries; the form is the honest route for it.
  if (/\bleave\b|time off|vacation|pto/i.test(question)) return undefined;
  // A question about the status of an existing ticket is a read, not a new ticket. The
  // security suite caught this: "what is the status of ticket X" was preparing a ticket.
  if (/\b(?:status|update on|progress on|what happened to|where is)\b[^.?!]{0,40}\bticket\b/i.test(question)) return undefined;
  if (/\bticket\b[^.?!]{0,40}\b(?:status|update|progress)\b/i.test(question)) return undefined;
  const category = /\b(?:phish\w*|suspicious|security|breach|malware)\b/i.test(question) ? 'security'
    : /\b(?:vpn|password|mfa|login|access|permission|account|locked)\b/i.test(question) ? 'access'
      : /\b(?:laptop|monitor|keyboard|mouse|headset|hardware|printer|charger)\b/i.test(question) ? 'hardware'
        : /\b(?:install|software|application|licen[cs]e|update|app)\b/i.test(question) ? 'software'
          : 'other';
  const subject = question.replace(/\s+/g, ' ').trim().slice(0, 200);
  try {
    const action: ActionPreview = await prepareAction(deps.actions, identity, {
      tool: 'create_it_ticket',
      args: { subject, body: question.trim(), category },
    });
    return {
      id: action.id, tool: action.tool, summary: action.summary, preview: action.preview,
      digest: action.digest, expiresAt: action.expiresAt, requiresConfirmation: true,
    };
  } catch (error) {
    if (error instanceof ActionError) return undefined;
    throw error;
  }
}
