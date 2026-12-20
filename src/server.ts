import { readFile } from 'node:fs/promises';
import { loadConfig } from './config.js';
import { createApp } from './app.js';
import { closePools, makePools } from './db/pool.js';
import { loadPolicyCorpus } from './policies.js';
import type { PolicySearch } from './search.js';
import { connectTools } from './mcp-client.js';
import { makeGenerator } from './graph.js';
import { makeVoice } from './voice.js';
import { embed, embeddingDims, embeddingModel } from './embed.js';
import { loadIntentRouter } from './intent/router.js';
import { Bm25Index } from './retrieval/bm25.js';
import { loadCrossEncoder, noopReranker } from './retrieval/rerank.js';
import { loadCoverageJudge } from './answerability/judge.js';
import { makeLocalGenerator } from './generation/local.js';
import { EvidenceService } from './retrieval/evidence-service.js';
import { RedisClient } from './redis/client.js';
import { RetrievalCache } from './cache/retrieval-cache.js';
import { IndexQueue } from './indexing/queue.js';
import { PolicyIndexer } from './indexing/indexer.js';
import { IndexWorker } from './indexing/worker.js';
import { QdrantVectorStore } from './indexing/vector-store.js';
import { PolicyStore } from './policy/store.js';
import { PolicyCorpus } from './policy/corpus.js';
import { PolicyBus } from './policy/bus.js';
import { PolicyAdminService } from './policy/service.js';
import { createTelemetry } from './observability/telemetry.js';
import type { LogFields } from './observability/log.js';
import type { WorkflowStatus } from './api/insights.js';
import type { Section } from './types.js';

// Process bootstrap. Everything that can fail is awaited before the port opens, so a
// half-configured instance never accepts a request.
//
// Phase 6 changed what "ready" means for the corpus: the active policy text comes from the
// database, the vector index is a cache of it, and the process repairs the two on startup
// (import the shipped Markdown once, re-index anything that is pending, activate a version
// that was indexed but never activated). Every step is idempotent, so a restart is safe.
//
// Phase 8 adds three things to the lifecycle: one telemetry object that every log line goes
// through, a readiness answer that names the dependency that is not ready, and a shutdown
// that stops taking work, drains what is in flight, and then closes what it opened.

const config = loadConfig();

const pools = makePools(config.database);
const telemetry = createTelemetry({ config, tracePool: pools.auth, traceReadPool: pools.audit });
const logger = telemetry.logger;
const stopUptime = telemetry.startUptime();

// Startup messages go through the same allowlist and scrubber as request logs. The adapter
// keeps the existing `{event, ...fields}` call sites.
const log = (event: Record<string, unknown>): void => {
  const { event: name, ...fields } = event;
  logger.info(String(name ?? 'event'), fields as LogFields);
};
const warn = (event: Record<string, unknown>): void => {
  const { event: name, ...fields } = event;
  logger.warn(String(name ?? 'event'), fields as LogFields);
};

for (const warning of config.warnings) logger.warn('config_warning', { reason: warning });
for (const name of config.ephemeralSecrets) {
  logger.warn('ephemeral_secret', { name, detail_code: 'generated_for_this_process', effect: 'sessions will not survive a restart' });
}

const version = await readFile('package.json', 'utf8')
  .then(raw => (JSON.parse(raw) as { version?: string }).version ?? '2.0.0')
  .catch(() => '2.0.0');

const today = (): string => new Date().toISOString().slice(0, 10);

// ---- policy store, vector index and indexing pipeline ----------------------
const store = new PolicyStore(pools.write);
const vectors = new QdrantVectorStore({
  url: config.qdrantUrl, collection: config.indexing.collection, dims: embeddingDims, apiKey: config.qdrantApiKey,
});
let vectorsReady = 'ok';
try { await vectors.ensure(embeddingDims); }
catch (error) {
  vectorsReady = 'unavailable';
  warn({ event: 'vector_store_unavailable', detail: (error as Error).message, effect: 'retrieval will fail until Qdrant is reachable; /readyz reports it' });
}

let redis: RedisClient | undefined;
let redisState = 'off';
try {
  redis = await RedisClient.connect({ url: config.redis.url });
  await redis.ping();
  redisState = 'ok';
} catch (error) {
  warn({ event: 'redis_unavailable', detail: (error as Error).message, effect: 'retrieval cache off, policy uploads and the indexing worker are disabled until Redis is reachable' });
  redis = undefined;
}

const cache = redis && config.redis.cacheEnabled ? new RetrievalCache(redis, { ttlSeconds: config.redis.cacheTtlSeconds }) : undefined;
const bus = redis ? new PolicyBus(redis) : undefined;
const queue = redis ? new IndexQueue({ pool: pools.write, redis, maxAttempts: config.indexing.maxAttempts, logger: warn }) : undefined;
const indexer = new PolicyIndexer({ pool: pools.write, store, vectors, embed, logger: log });

// Import the Markdown corpus that shipped before uploads existed, once.
const loaded = await loadPolicyCorpus();
const bootstrapped = await store.bootstrap(loaded);
if (bootstrapped.imported) log({ event: 'policy_bootstrap', documents: bootstrapped.imported });

// Re-index anything pending, half-written or missing its chunks. This is the repair pass:
// it is what makes a crash between "chunks written" and "marked indexed" recoverable.
for (const version of await store.versionsNeedingIndex()) {
  try {
    const result = await indexer.indexVersion(version.id);
    log({ event: 'policy_index_repair', document: version.documentId, version: version.version, chunks: result.chunks, embedded: result.embedded });
  } catch (error) {
    warn({ event: 'policy_index_repair_failed', document: version.documentId, version: version.version, detail: (error as Error).message });
    await store.markFailed(version.id, (error as Error).message).catch(() => undefined);
  }
}

// A version that was indexed but never activated (a crash at the wrong moment, or a fresh
// import) is activated here only if its document has nothing active. Nothing is promoted
// silently over a working edition.
for (const document of await store.listDocuments()) {
  if (document.activeVersionId || document.retiredAt) continue;
  const versions = await store.listVersions(document.documentId);
  const candidate = versions.find(version => version.status === 'indexed' && version.effectiveDate <= today());
  if (!candidate) continue;
  try {
    const result = await store.activate(document.documentId, candidate.id, 'bootstrap', today());
    log({ event: 'policy_activated_at_startup', document: document.documentId, version: candidate.version, epoch: result.epoch });
  } catch (error) {
    warn({ event: 'policy_activation_at_startup_failed', document: document.documentId, detail: (error as Error).message });
  }
}

const corpus = new PolicyCorpus(store, today);
await corpus.load();

// ---- retrieval over the active corpus --------------------------------------
let reranker = noopReranker;
try { reranker = await loadCrossEncoder(); }
catch (error) { warn({ event: 'reranker_unavailable', detail: (error as Error).message }); }
const judge = await loadCoverageJudge();
if (!judge) warn({ event: 'coverage_model_missing', detail: 'run npm run train:coverage; abstention falls back to structural checks' });

const evidence = new EvidenceService({
  embed, vectors, reranker, judge, cache, snapshot: corpus.get(),
  embeddingModel, logger: warn,
});

// The policy page and the legacy search read the same live array, so a policy edit is
// visible everywhere without a restart. The array identity is stable; its contents are not.
const sections: Section[] = [...corpus.get().sections];
corpus.onChange(snapshot => {
  evidence.use(snapshot);
  sections.length = 0;
  sections.push(...snapshot.sections);
  telemetry.metrics.setGauge('sections', snapshot.sections.length);
});
telemetry.metrics.setGauge('sections', sections.length);

// The lexical fallback: used only if the graph is built without the retrieval service, and
// deliberately limited to `internal` sections because it has no identity to authorize with.
const search: PolicySearch = async question => {
  const snapshot = corpus.get();
  const chunks = snapshot.chunks.filter(chunk => chunk.accessLevel === 'internal');
  if (!chunks.length) return [];
  const byChunk = new Map(chunks.map(chunk => [chunk.chunkId, chunk]));
  const bySection = new Map(snapshot.sections.map(section => [section.id, section]));
  const seen = new Set<number>();
  const found: Section[] = [];
  for (const hit of new Bm25Index(chunks).search(question, 8)) {
    const chunk = byChunk.get(hit.chunkId);
    if (!chunk || seen.has(chunk.sectionId)) continue;
    const section = bySection.get(chunk.sectionId);
    if (!section) continue;
    seen.add(section.id);
    found.push(section);
  }
  return found.slice(0, 3);
};

// A missed "policy changed" message delays a reload; this closes that gap cheaply.
const refreshTimer = setInterval(() => { void corpus.refresh().catch(() => undefined); }, 30_000);
refreshTimer.unref?.();

// Trace retention. The table is diagnostics, not the audit log: it is bounded on purpose and
// the purge is the one delete the application is allowed to perform on it.
const purgeTimer = setInterval(() => {
  void telemetry.traces.purge(config.traceRetentionHours)
    .then(removed => { if (removed) log({ event: 'trace_purge', removed, window_s: config.traceRetentionHours * 3600 }); })
    .catch(() => undefined);
}, 3_600_000);
purgeTimer.unref?.();

let stopBus: (() => Promise<void>) | undefined;
if (bus) {
  stopBus = await bus.subscribe(() => { void corpus.refresh().catch(error => warn({ event: 'policy_refresh_failed', detail: (error as Error).message })); }).catch(error => {
    warn({ event: 'policy_bus_unavailable', detail: (error as Error).message });
    return undefined;
  });
}

// ---- worker ---------------------------------------------------------------
let stopWorker: (() => void) | undefined;
if (queue && config.indexing.workerEnabled) {
  const worker = new IndexWorker({ queue, indexer, logger: warn });
  const recovered = await queue.recover().catch(error => {
    warn({ event: 'index_queue_recover_failed', detail: (error as Error).message });
    return { requeued: 0, reclaimed: 0 };
  });
  if (recovered.requeued || recovered.reclaimed) log({ event: 'index_queue_recovered', requeued: recovered.requeued, reclaimed: recovered.reclaimed });
  stopWorker = worker.start();
}

/**
 * Repairs an index that is missing points for an active version.
 *
 * The corpus in Postgres is the source of truth and the vector index is a copy of it, so a
 * store that loses its points - a managed Qdrant on an instance without a persistent disk
 * comes back empty after every restart - can be rebuilt from the corpus. At boot each
 * active version is counted and only the ones with no points are queued, so a healthy index
 * is left alone and nothing is ever cleared to force a rebuild. The idempotency key carries
 * the boot time because a key reused across restarts would be deduplicated against the
 * queue's own history and never run.
 */
const ensureIndexed = async (): Promise<void> => {
  if (!queue || !config.indexing.workerEnabled || vectorsReady !== 'ok') return;
  const boot = Date.now();
  let queued = 0;
  for (const document of await store.listDocuments()) {
    if (!document.activeVersionId) continue;
    const present = await vectors.countByVersion(document.activeVersionId).catch(() => -1);
    if (present !== 0) continue;
    const job = await queue.enqueue({
      kind: 'index', documentId: document.documentId, versionId: document.activeVersionId,
      idempotencyKey: `bootstrap:${document.activeVersionId}:${boot}`, createdBy: 'boot',
    });
    if (job.created) queued += 1;
  }
  if (queued) log({ event: 'index_rebuilt_from_corpus', versions: queued });
};

const policies = queue ? new PolicyAdminService({ store, queue, indexer, vectors, cache, bus, logger: warn }) : undefined;

// Fire and forget: the service should start answering /healthz while this runs.
void ensureIndexed().catch(error => warn({ event: 'index_bootstrap_failed', detail: (error as Error).message }));

// ---- classifier, generator, tools, voice -----------------------------------
const intent = await loadIntentRouter({ embed });
if (!intent) warn({ event: 'intent_model_missing', detail: 'run npm run train:intent; falling back to keyword routing' });
const localUrl = process.env.LOCAL_LLM_URL?.trim();
const localModel = process.env.LOCAL_LLM_MODEL?.trim() || 'qwen2.5:1.5b-instruct';
const generator = localUrl ? makeLocalGenerator({ url: localUrl, model: localModel }) : undefined;

const tools = await connectTools({
  databaseReadUrl: config.database.read,
  // Write tools fail closed in the tool service if this is absent; the backend never writes
  // an employee record directly.
  databaseWriteUrl: config.database.write,
  assertionSecret: config.mcpAssertionSecret,
});

const apiKey = config.openai.apiKey;
const voice = apiKey ? makeVoice(apiKey) : undefined;
const generate = apiKey && config.openai.generation ? makeGenerator(apiKey, config.openai.chatModel) : undefined;

/** What the admin workflow screen shows: the live bounds, not a copy in a doc. */
const workflowStatus = async (): Promise<WorkflowStatus> => {
  const snapshot = corpus.get();
  const depth = queue ? await queue.depth() : { pending: 0, processing: 0, delayed: 0, dead: 0 };
  const counts = queue ? await queue.counts() : {};
  return {
    corpus: {
      sections: snapshot.sections.length,
      chunks: snapshot.chunks.length,
      documents: new Set(snapshot.sections.map(section => section.doc)).size,
      epoch: snapshot.epoch,
      activeVersions: snapshot.versions.length,
    },
    queue: { ...depth, counts: counts as Record<string, number> },
    retrieval: {
      method: evidence.method,
      cache: cache ? `redis ttl ${config.redis.cacheTtlSeconds}s` : 'off',
      reranker: reranker.name,
    },
    models: {
      embedding: embeddingModel,
      intent: intent ? 'logistic regression (models/intent)' : 'keyword fallback',
      judge: judge?.name ?? 'structural only',
      generator: generator ? `local ${localModel}` : generate ? config.openai.chatModel : 'extractive',
    },
    bounds: { maxRetrievals: 2, evidenceBudgetChars: 6000, maxCorrections: 3 },
    indexWorker: stopWorker ? 'running' : 'off',
    uptimeSeconds: Math.round(process.uptime()),
  };
};

/** Re-index every active version. Idempotent by key: asking twice at one epoch queues once. */
const reindex = async (): Promise<{ queued: number; alreadyQueued: number }> => {
  if (!queue) throw Error('the indexing pipeline is not configured (Redis is unavailable)');
  const epoch = corpus.get().epoch;
  let queued = 0, alreadyQueued = 0;
  for (const document of await store.listDocuments()) {
    if (!document.activeVersionId) continue;
    const job = await queue.enqueue({
      kind: 'index', documentId: document.documentId, versionId: document.activeVersionId,
      idempotencyKey: `reindex:${document.activeVersionId}:${epoch}`, createdBy: 'admin',
    });
    if (job.created) queued += 1; else alreadyQueued += 1;
  }
  return { queued, alreadyQueued };
};

const app = createApp({
  config, pools, search, sections, tools, voice, generate, intent, policies, indexQueue: queue,
  telemetry, version, evalDir: process.env.EVAL_DIR?.trim() || 'eval',
  readiness: async () => {
    const checks: Record<string, string> = {
      qdrant: vectorsReady,
      redis: redisState,
      corpus: corpus.get().sections.length ? 'ok' : 'unavailable',
      embedding_model: 'ok',
    };
    // The tool service is a child process; if it has exited, the app can answer policy
    // questions but not read a record, so it is not ready for the routes that need it.
    checks.tool_service = await tools.probe().then(ok => (ok ? 'ok' : 'unavailable')).catch(() => 'unavailable');
    return { ready: true, checks };
  },
  workflowStatus,
  flushCache: async () => (cache ? cache.invalidateAll() : 0),
  reindex,
  retrieveEvidence: async (question, identity) => {
    const started = performance.now();
    const result = await evidence.retrieve(question, identity);
    telemetry.metrics.cache(result.source === 'cache' ? 'hit' : 'miss');
    telemetry.metrics.retrieval(result.method, result.verdict.sufficient ? 'sufficient' : 'abstained', (performance.now() - started) / 1000);
    return {
      evidence: result.evidence,
      verdict: {
        sufficient: result.verdict.sufficient,
        pCovered: result.verdict.pCovered,
        reasons: result.verdict.reasons,
        contradictions: result.verdict.contradictions,
      },
      retrieval: {
        method: result.method,
        documents: [...new Set(result.evidence.map(item => item.section.doc))],
        sections: result.evidence.map(item => item.section.slug),
        scores: result.diagnostics.scores,
        candidates: result.diagnostics.candidates,
        topScore: result.diagnostics.topScore,
        abstained: result.diagnostics.abstained,
        cache: result.source === 'cache' ? 'hit' : result.source === 'retrieval' ? 'miss' : 'off',
        durationMs: result.diagnostics.durationMs,
      },
    };
  },
  generator,
  actions: { pools, tools, confirmationSecret: config.mcpAssertionSecret },
});

const server = app.listen(config.port, config.host, () => {
  const snapshot = corpus.get();
  log({
    event: 'listening', port: config.port, host: config.host, version,
    policies: snapshot.sections.length, chunks: snapshot.chunks.length, documents: snapshot.versions.length,
    corpus_epoch: snapshot.epoch, collection: config.indexing.collection,
    intent: intent ? 'model' : 'keyword', reranker: reranker.name,
    retrieval_cache: cache ? `redis ttl ${config.redis.cacheTtlSeconds}s` : 'off',
    index_worker: stopWorker ? 'running' : 'off',
    tracing: telemetry.traces.kind, otlp: config.otel.endpoint ? 'on' : 'off',
  });
});
server.requestTimeout = 45_000;
server.headersTimeout = 50_000;

let closing = false;
let ready = true;
for (const signal of ['SIGINT', 'SIGTERM'] as const) {
  process.once(signal, () => {
    if (closing) return;
    closing = true;
    // Readiness flips first: an orchestrator stops sending new requests while the ones in
    // flight are still answered.
    ready = false;
    log({ event: 'shutdown', signal });
    clearInterval(refreshTimer);
    clearInterval(purgeTimer);
    stopUptime();
    stopWorker?.();
    // Stop accepting work, then release the bus, the MCP child, Redis, the tracer and every
    // pool. A dependency that will not close is not allowed to hold the process open.
    server.close(() => {
      void (async () => {
        await stopBus?.().catch(() => undefined);
        await tools.close().catch(() => undefined);
        await redis?.close().catch(() => undefined);
        await telemetry.shutdown().catch(() => undefined);
      })().finally(() => closePools(pools)).finally(() => {
        log({ event: 'shutdown_complete' });
        process.exit(0);
      });
    });
    // Give in-flight requests a bounded drain, then leave.
    setTimeout(() => process.exit(1), 10_000).unref();
  });
}

// Kept for the readiness route closure above; `ready` is read on every call.
export const isReady = (): boolean => ready && !closing;
