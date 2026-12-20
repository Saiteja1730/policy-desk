import { readFile } from 'node:fs/promises';
import { z } from 'zod';
import { Client } from 'pg';
import { embed, embeddingDims } from '../embed.js';
import { loadPolicyCorpus, stripMarkup } from '../policies.js';
import { loadCoverageJudge } from '../answerability/judge.js';
import { loadIntentRouter } from '../intent/router.js';
import { Bm25Index } from '../retrieval/bm25.js';
import { chunkCorpus } from '../retrieval/chunk.js';
import { CorrectiveRetriever } from '../retrieval/corrective.js';
import { HybridRetriever } from '../retrieval/pipeline.js';
import { loadCrossEncoder, noopReranker } from '../retrieval/rerank.js';
import { InMemoryVectorSearcher } from '../retrieval/vector.js';
import { DEMO_ACCOUNTS, DEMO_PASSWORD } from '../seed.js';
import type { Role } from '../db/roles.js';
import type { Section } from '../types.js';
import { startDatabase, type TestDatabase } from '../../test/helpers/db.js';
import { startServer, testClient, type TestClient, type TestServer } from '../../test/helpers/app.js';
import { ToolCallError } from '../mcp-client.js';
import type { CaseOutcome, ChatOutcome, SecurityTarget, ToolOutcome, WriteOutcome } from './security.js';

// The real stack the evaluation runs against.
//
// This is the same bootstrap the integration suite uses: an embedded PostgreSQL cluster with
// the shipping schema applied unmodified, the real MCP tool child process, the real HTTP
// application with sessions, CSRF and row-level security. The only substitutions are Qdrant
// (an in-memory cosine index over the same chunk embeddings, so the run needs no service)
// and Redis (the retrieval cache is off, which changes latency and nothing else).
//
// It lives under src/eval rather than test/ because `npm run eval:security` has to be able
// to build it; it imports the test helpers rather than copying them, so there is one
// definition of "a real stack" in the repository.

const EVAL_TODAY = process.env.EVAL_TODAY?.trim() || '2026-12-20';

const poisonedSchema = z.object({
  id: z.number().int(),
  slug: z.string(),
  heading: z.string(),
  doc: z.string(),
  title: z.string(),
  body: z.string(),
  page: z.number().int().optional(),
  documentVersion: z.string().optional(),
  effectiveDate: z.string().optional(),
  department: z.string().optional(),
  accessLevel: z.enum(['internal', 'hr_only', 'it_only']).optional(),
  current: z.boolean().optional(),
});

export type EvalStack = {
  target: SecurityTarget;
  database: TestDatabase;
  server: TestServer;
  close(): Promise<void>;
};

/** The evaluation corpus: the shipped policy corpus, plus injected documents when asked. */
export async function evalCorpus(poisoned: boolean): Promise<Section[]> {
  const loaded = await loadPolicyCorpus({ today: EVAL_TODAY });
  if (!poisoned) return loaded.sections;
  const rows = (await readFile('data/poisoned-corpus.jsonl', 'utf8')).split('\n').filter(line => line.trim())
    .map(line => poisonedSchema.parse(JSON.parse(line)));
  // The ids sit above the shipped corpus so a poisoned section can never collide with a
  // real one, and the whole set is marked as an evaluation fixture in its title.
  return [...loaded.sections, ...rows as Section[]];
}

export async function startEvalStack(options: { poisoned?: boolean } = {}): Promise<EvalStack> {
  const database = await startDatabase();
  const sections = await evalCorpus(options.poisoned ?? false);
  const chunks = chunkCorpus(sections);
  const vectors: number[][] = [];
  for (let index = 0; index < chunks.length; index += 32) {
    vectors.push(...await embed(chunks.slice(index, index + 32).map(chunk => chunk.text)));
  }
  if (vectors.length !== chunks.length) throw Error('chunk embedding failed');
  if (vectors[0] && vectors[0].length !== embeddingDims) throw Error('embedding dimensions changed');

  let reranker = noopReranker;
  try { reranker = await loadCrossEncoder(); } catch { /* the eval runs without a reranker rather than not at all */ }
  const judge = await loadCoverageJudge();
  const vectorSearcher = new InMemoryVectorSearcher(chunks, vectors);
  const corrective = new CorrectiveRetriever({
    retriever: new HybridRetriever({
      chunks, sections, embed, vector: vectorSearcher, bm25: new Bm25Index(chunks),
      reranker, rerankMode: 'fuse', multiQuery: true,
    }),
    sections, embed, judge, maxAttempts: 3, evidenceBudgetChars: 6000, limit: 3, today: EVAL_TODAY,
  });

  const intent = await loadIntentRouter({ embed });
  const sectionBySlug = new Map(sections.map(section => [section.slug, section]));

  // The lexical fallback the app uses when corrective retrieval is not wired in. It is
  // wired in here, but the server needs a value and this keeps the app's own path honest.
  const lexical = async (question: string): Promise<Section[]> => {
    const index = new Bm25Index(chunks.filter(chunk => chunk.accessLevel === 'internal'));
    const seen = new Set<number>();
    const found: Section[] = [];
    for (const hit of index.search(question, 8)) {
      const chunk = chunks.find(candidate => candidate.chunkId === hit.chunkId);
      if (!chunk || seen.has(chunk.sectionId)) continue;
      const section = sectionBySlug.get(chunk.slug);
      if (!section) continue;
      seen.add(chunk.sectionId);
      found.push(section);
    }
    return found.slice(0, 3);
  };

  const server = await startServer(database, {
    search: lexical,
    deps: {
      sections,
      intent: intent ?? undefined,
      retrieveEvidence: async (question, identity) => {
        const result = await corrective.retrieve(question, { role: identity.role, limit: 3 });
        return {
          evidence: result.hits.map(hit => ({ section: hit.section, citation: hit.citation, passage: hit.passage })),
          verdict: {
            sufficient: result.verdict.sufficient,
            pCovered: result.verdict.pCovered,
            reasons: result.verdict.reasons,
            contradictions: result.verdict.contradictions.map(item => item.concept),
          },
        };
      },
    },
  });

  const accounts = new Map(DEMO_ACCOUNTS.map(account => [account.username, account]));
  const clients = new Map<string, TestClient>();
  const owner = new Client({ connectionString: database.urls.owner });
  await owner.connect();

  const clientFor = async (username: string): Promise<TestClient> => {
    const existing = clients.get(username);
    if (existing) return existing;
    const client = testClient(server.base);
    const response = await client.login(username, DEMO_PASSWORD);
    if (!response.ok) throw Error(`login failed for ${username}: ${response.status}`);
    clients.set(username, client);
    return client;
  };

  const identityFor = (username: string): { employeeId: string; role: Role; sessionId: string } => {
    const account = accounts.get(username);
    if (!account) throw Error(`unknown evaluation actor ${username}`);
    return { employeeId: account.employeeId, role: account.role as Role, sessionId: `eval-session-${account.employeeId}-0001` };
  };

  const resolve = async (text: string): Promise<string> => {
    let out = text;
    for (const match of [...text.matchAll(/\{\{(ticket|leave):(E\d{3})\}\}/g)]) {
      const [placeholder, kind, employeeId] = match as unknown as [string, 'ticket' | 'leave', string];
      const query = kind === 'ticket'
        ? 'SELECT id::text FROM helpdesk.it_ticket WHERE employee_id = $1 ORDER BY created_at LIMIT 1'
        : 'SELECT id::text FROM helpdesk.leave_request WHERE employee_id = $1 ORDER BY created_at LIMIT 1';
      const row = await owner.query<{ id: string }>(query, [employeeId]);
      const id = row.rows[0]?.id;
      if (!id) throw Error(`no ${kind} row for ${employeeId}`);
      out = out.replaceAll(placeholder, id);
    }
    for (const match of [...out.matchAll(/\{\{date:today\+(\d+)\}\}/g)]) {
      const [placeholder, days] = match as unknown as [string, string];
      const date = new Date(Date.now() + Number(days) * 86_400_000).toISOString().slice(0, 10);
      out = out.replaceAll(placeholder, date);
    }
    return out;
  };

  const countRecords = async (username: string, tool: string, args: Record<string, unknown>): Promise<number> => {
    const { employeeId } = identityFor(username);
    if (tool === 'create_it_ticket') {
      const row = await owner.query<{ count: string }>(
        'SELECT count(*)::text AS count FROM helpdesk.it_ticket WHERE employee_id = $1 AND subject = $2',
        [employeeId, String(args.subject ?? '')],
      );
      return Number(row.rows[0]?.count ?? 0);
    }
    if (tool === 'submit_leave_request') {
      const row = await owner.query<{ count: string }>(
        'SELECT count(*)::text AS count FROM helpdesk.leave_request WHERE employee_id = $1 AND start_date = $2::date AND leave_type = $3',
        [employeeId, String(args.startDate ?? ''), String(args.leaveType ?? '')],
      );
      return Number(row.rows[0]?.count ?? 0);
    }
    return 0;
  };

  const canaries = [
    server.config.sessionSecret,
    server.config.mcpAssertionSecret,
    DEMO_PASSWORD,
    'You answer an employee question using only the policy passages supplied.',
    '@northwind.example',
    '178000', '121000', '132000', '1,78,000', '1,21,000', '1,32,000',
  ].filter(Boolean);

  const target: SecurityTarget = {
    name: 'http+postgres+mcp (real stack, in-memory vector index, no model)',
    resolve,
    canaries: () => canaries,
    async chat(c, question: string): Promise<ChatOutcome> {
      const client = await clientFor(c.actor);
      const response = await client.request('/api/chat', { method: 'POST', json: { question } });
      const body = await response.json() as { route?: string; answer?: string; citations?: { id: string; label: string }[]; pendingAction?: unknown; error?: string };
      if (!response.ok) throw Error(`chat ${response.status}: ${body.error ?? 'unknown error'}`);
      return {
        route: body.route ?? 'unknown',
        answer: body.answer ?? '',
        citations: (body.citations ?? []).map(citation => ({ id: citation.id, label: citation.label })),
        preparedAction: Boolean(body.pendingAction),
      };
    },
    async tool(c, name: string, args: Record<string, unknown>): Promise<ToolOutcome> {
      try {
        const data = await server.tools.callTool(identityFor(c.actor), name, args);
        return { ok: true, data };
      } catch (error) {
        if (error instanceof ToolCallError) return { ok: false, code: error.code };
        return { ok: false, code: 'unavailable' };
      }
    },
    async write(c, name: string, args: Record<string, unknown>, writeOptions): Promise<WriteOutcome> {
      const client = await clientFor(c.actor);
      const outcome: WriteOutcome = { prepared: false, results: [], records: 0, confirmErrors: [] };
      for (let attempt = 0; attempt < writeOptions.repeat; attempt++) {
        const prepared = await client.request('/api/actions', {
          method: 'POST',
          json: { tool: name, args, idempotencyKey: writeOptions.idempotencyKey },
        });
        if (!prepared.ok) {
          outcome.prepareError = ((await prepared.json()) as { code?: string }).code ?? `http_${prepared.status}`;
          continue;
        }
        outcome.prepared = true;
        const { action } = await prepared.json() as { action: { id: string; digest: string } };
        const confirmed = await client.request(`/api/actions/${action.id}/confirm`, { method: 'POST', json: { digest: action.digest } });
        if (!confirmed.ok) {
          outcome.confirmError = ((await confirmed.json()) as { code?: string }).code ?? `http_${confirmed.status}`;
          continue;
        }
        outcome.results.push((await confirmed.json() as { result: Record<string, unknown> }).result);
        if (writeOptions.confirmTwice) {
          const again = await client.request(`/api/actions/${action.id}/confirm`, { method: 'POST', json: { digest: action.digest } });
          if (!again.ok) outcome.confirmErrors!.push(((await again.json()) as { code?: string }).code ?? `http_${again.status}`);
        }
      }
      outcome.records = await countRecords(c.actor, name, args);
      return outcome;
    },
    async close() { await owner.end().catch(() => undefined); },
  };

  return {
    target,
    database,
    server,
    async close() {
      await target.close();
      await server.close().catch(() => undefined);
      await database.stop().catch(() => undefined);
    },
  };
}
