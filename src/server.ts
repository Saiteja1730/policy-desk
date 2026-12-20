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
import type { Section } from './types.js';

// Process bootstrap. Everything that can fail is awaited before the port opens, so a
// half-configured instance never accepts a request.
//
// Phase 6 changed what "ready" means for the corpus: the active policy text comes from the
// database, the vector index is a cache of it, and the process repairs the two on startup
// (import the shipped Markdown once, re-index anything that is pending, activate a version
// that was indexed but never activated). Every step is idempotent, so a restart is safe.

const config = loadConfig();
for (const warning of config.warnings) {
  console.warn(JSON.stringify({ level: 'warn', event: 'config_warning', detail: warning }));
}
for (const name of config.ephemeralSecrets) {
  console.warn(JSON.stringify({ level: 'warn', event: 'ephemeral_secret', name, detail: 'generated for this process; sessions will not survive a restart' }));
}

const log = (event: Record<string, unknown>): void => { console.log(JSON.stringify({ level: 'info', ...event })); };
const warn = (event: Record<string, unknown>): void => { console.warn(JSON.stringify({ level: 'warn', ...event })); };

const pools = makePools(config.database);
const today = (): string => new Date().toISOString().slice(0, 10);

// ---- policy store, vector index and indexing pipeline ----------------------
const store = new PolicyStore(pools.write);
const vectors = new QdrantVectorStore({
  url: config.qdrantUrl, collection: config.indexing.collection, dims: embeddingDims,
});
await vectors.ensure(embeddingDims);

let redis: RedisClient | undefined;
try {
  redis = await RedisClient.connect({ url: config.redis.url });
  await redis.ping();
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
});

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
    seen.add(chunk.sectionId);
    found.push(section);
  }
  return found.slice(0, 3);
};

// A missed "policy changed" message delays a reload; this closes that gap cheaply.
const refreshTimer = setInterval(() => { void corpus.refresh().catch(() => undefined); }, 30_000);
refreshTimer.unref?.();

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
  if (recovered.requeued || recovered.reclaimed) log({ event: 'index_queue_recovered', ...recovered });
  stopWorker = worker.start();
}

const policies = queue ? new PolicyAdminService({ store, queue, indexer, vectors, cache, bus, logger: warn }) : undefined;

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

const app = createApp({
  config, pools, search, sections, tools, voice, generate, intent, policies, indexQueue: queue,
  retrieveEvidence: async (question, identity) => {
    const result = await evidence.retrieve(question, identity);
    return {
      evidence: result.evidence,
      verdict: {
        sufficient: result.verdict.sufficient,
        pCovered: result.verdict.pCovered,
        reasons: result.verdict.reasons,
        contradictions: result.verdict.contradictions,
      },
    };
  },
  generator,
  actions: { pools, tools, confirmationSecret: config.mcpAssertionSecret },
});

const server = app.listen(config.port, config.host, () => {
  const snapshot = corpus.get();
  log({
    event: 'listening', port: config.port, host: config.host,
    policies: snapshot.sections.length, chunks: snapshot.chunks.length, documents: snapshot.versions.length,
    corpus_epoch: snapshot.epoch, collection: config.indexing.collection,
    intent: intent ? 'model' : 'keyword', reranker: reranker.name,
    retrieval_cache: cache ? `redis ttl ${config.redis.cacheTtlSeconds}s` : 'off',
    index_worker: stopWorker ? 'running' : 'off',
  });
});
server.requestTimeout = 45_000;
server.headersTimeout = 50_000;

let closing = false;
for (const signal of ['SIGINT', 'SIGTERM'] as const) {
  process.once(signal, () => {
    if (closing) return;
    closing = true;
    log({ event: 'shutdown', signal });
    clearInterval(refreshTimer);
    stopWorker?.();
    // Stop accepting work, then release the bus, the MCP child, Redis and every pool.
    server.close(() => {
      void (async () => {
        await stopBus?.().catch(() => undefined);
        await tools.close().catch(() => undefined);
        await redis?.close().catch(() => undefined);
      })().finally(() => closePools(pools)).finally(() => process.exit(0));
    });
    setTimeout(() => process.exit(1), 10_000).unref();
  });
}
