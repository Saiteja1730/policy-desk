import { createHash } from 'node:crypto';
import { loadConfig } from './config.js';
import { createApp } from './app.js';
import { closePools, makePools } from './db/pool.js';
import { loadPolicyCorpus } from './policies.js';
import { qdrantSearch } from './search.js';
import { connectTools } from './mcp-client.js';
import { makeGenerator } from './graph.js';
import { makeVoice } from './voice.js';
import { embed, embeddingDims, embeddingModel } from './embed.js';
import { loadIntentRouter } from './intent/router.js';
import { Bm25Index } from './retrieval/bm25.js';
import { chunkCorpus, chunkText } from './retrieval/chunk.js';
import { HybridRetriever } from './retrieval/pipeline.js';
import { loadCrossEncoder, noopReranker } from './retrieval/rerank.js';
import { QdrantVectorSearcher } from './retrieval/vector.js';
import { CorrectiveRetriever } from './retrieval/corrective.js';
import { loadCoverageJudge } from './answerability/judge.js';
import { makeLocalGenerator } from './generation/local.js';

// Process bootstrap. Everything that can fail is awaited before the port opens, so a
// half-configured instance never accepts a request.

const config = loadConfig();
for (const warning of config.warnings) {
  console.warn(JSON.stringify({ level: 'warn', event: 'config_warning', detail: warning }));
}
for (const name of config.ephemeralSecrets) {
  console.warn(JSON.stringify({ level: 'warn', event: 'ephemeral_secret', name, detail: 'generated for this process; sessions will not survive a restart' }));
}

const pools = makePools(config.database);

// Policy corpus: every section the manifest names, including restricted and superseded
// editions. Retrieval filters them by role, version and effective date.
const loaded = await loadPolicyCorpus();
const sections = loaded.sections.filter(section => section.current && section.defaultCorpus);
const search = await qdrantSearch(config.qdrantUrl, loaded.collection, sections);

// Phase 4 retrieval: child-chunk vector index + BM25, fused, then cross-encoder reranked.
const chunks = chunkCorpus(loaded.sections);
const chunkVectors: number[][] = [];
for (let index = 0; index < chunks.length; index += 32) chunkVectors.push(...await embed(chunks.slice(index, index + 32).map(chunkText)));
const chunkCollection = `helpdesk_chunks_${createHash('sha256')
  .update(`${embeddingModel}:${embeddingDims}:${chunks.map(chunk => `${chunk.chunkId}:${chunk.text}`).join('|')}`).digest('hex').slice(0, 16)}`;
const vectorSearcher = await QdrantVectorSearcher.connect({ url: config.qdrantUrl, collection: chunkCollection, chunks, vectors: chunkVectors, dims: embeddingDims });
let reranker = noopReranker;
try { reranker = await loadCrossEncoder(); }
catch (error) { console.warn(JSON.stringify({ level: 'warn', event: 'reranker_unavailable', detail: (error as Error).message })); }
const retriever = new HybridRetriever({
  chunks, sections: loaded.sections, embed, vector: vectorSearcher, bm25: new Bm25Index(chunks), reranker,
  rerankMode: 'fuse', multiQuery: true,
});
// The classifier is not a security boundary; it only chooses a handler. Without a trained
// model the graph falls back to the shipped keyword router.
const intent = await loadIntentRouter({ embed });
if (!intent) console.warn(JSON.stringify({ level: 'warn', event: 'intent_model_missing', detail: 'run npm run train:intent; falling back to keyword routing' }));

// Phase 5: the same Phase 4 retriever, wrapped in the bounded corrective loop. The judge is
// optional; without it the structural checks still run and the process says so.
const judge = await loadCoverageJudge();
if (!judge) console.warn(JSON.stringify({ level: 'warn', event: 'coverage_model_missing', detail: 'run npm run train:coverage; abstention falls back to structural checks' }));
const corrective = new CorrectiveRetriever({
  retriever, sections: loaded.sections.filter(section => section.current && section.defaultCorpus), embed, judge,
  maxAttempts: 3, evidenceBudgetChars: 6000,
});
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
  config, pools, search, sections, tools, voice, generate, intent,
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
  generator,
  actions: { pools, tools, confirmationSecret: config.mcpAssertionSecret },
});

const server = app.listen(config.port, config.host, () => {
  console.log(JSON.stringify({ level: 'info', event: 'listening', port: config.port, host: config.host, policies: sections.length, collection: loaded.collection, chunks: chunks.length, intent: intent ? 'model' : 'keyword', reranker: reranker.name }));
});
server.requestTimeout = 45_000;
server.headersTimeout = 50_000;

let closing = false;
for (const signal of ['SIGINT', 'SIGTERM'] as const) {
  process.once(signal, () => {
    if (closing) return;
    closing = true;
    console.log(JSON.stringify({ level: 'info', event: 'shutdown', signal }));
    // Stop accepting work, then release the MCP child and every pool.
    server.close(() => {
      void tools.close()
        .catch(() => undefined)
        .finally(() => closePools(pools))
        .finally(() => process.exit(0));
    });
    setTimeout(() => process.exit(1), 10_000).unref();
  });
}
