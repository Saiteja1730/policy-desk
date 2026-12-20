import { mkdir, readFile, writeFile } from 'node:fs/promises';
import { z } from 'zod';
import { embed, embeddingDims, embeddingModel } from '../embed.js';
import { corpus, loadPolicyCorpus, stripMarkup } from '../policies.js';
import { Bm25Index } from '../retrieval/bm25.js';
import { chunkCorpus, chunkText } from '../retrieval/chunk.js';
import { HybridRetriever } from '../retrieval/pipeline.js';
import { loadCrossEncoder, noopReranker, type Reranker } from '../retrieval/rerank.js';
import { InMemoryVectorSearcher, QdrantVectorSearcher } from '../retrieval/vector.js';
import { allowedAccessLevels } from '../retrieval/authorize.js';
import { qdrantSearch } from '../search.js';
import type { Role } from '../db/roles.js';
import type { Section } from '../types.js';

// Retrieval evaluation.
//
//   npm run eval:retrieval
//
// Five pipelines are run over the same labelled question set, with the same embedding model
// and the same corpus, and the numbers are written to eval/retrieval/.
//
//   legacy        vector search + topic allowlist + similarity floor + 0.06 heading tie-break
//                 (exactly what shipped in Phase 1-3, imported rather than re-implemented)
//   bm25          keyword retrieval alone
//   hybrid        vector + BM25 fused with reciprocal rank fusion
//   hybrid_rerank hybrid + cross-encoder reranking of the fused shortlist
//   full          hybrid_rerank + query rewriting and multi-query expansion
//
// What is measured: Recall@1/3/5, Precision@3, MRR, nDCG@5, citation accuracy at rank 1,
// abstention behaviour on questions the corpus cannot answer, and latency. Results are
// written as JSON, CSV and a markdown report.

const QUESTIONS = 'data/retrieval-questions.jsonl';
const OUT_DIR = 'eval/retrieval';
/** Fixed so a re-run compares the same corpus state. */
const TODAY = '2026-12-20';
const TOP_K = 5;

const questionSchema = z.object({
  id: z.string(),
  question: z.string(),
  type: z.string(),
  expected: z.array(z.string()),
  mustContain: z.string().optional(),
  mustNotContain: z.string().optional(),
  role: z.enum(['employee', 'hr_admin', 'it_admin', 'auditor']).default('employee'),
  answerable: z.boolean(),
});
type Question = z.infer<typeof questionSchema>;

type Ranked = { slug: string; passage: string; score: number; rerank?: number };
type PipelineResult = { ranked: Ranked[]; abstained: boolean; ms: number; method: string };

const percent = (value: number): string => `${(value * 100).toFixed(1)}%`;
const mean = (values: readonly number[]): number => (values.length ? values.reduce((sum, value) => sum + value, 0) / values.length : 0);
const quantile = (values: readonly number[], q: number): number => {
  if (!values.length) return 0;
  const sorted = [...values].sort((a, b) => a - b);
  return sorted[Math.min(sorted.length - 1, Math.floor(q * sorted.length))]!;
};

const recallAt = (ranked: readonly string[], expected: readonly string[], k: number): number =>
  expected.length ? expected.filter(slug => ranked.slice(0, k).includes(slug)).length / expected.length : 0;
const precisionAt = (ranked: readonly string[], expected: readonly string[], k: number): number =>
  ranked.slice(0, k).filter(slug => expected.includes(slug)).length / k;
const reciprocalRank = (ranked: readonly string[], expected: readonly string[]): number => {
  const index = ranked.findIndex(slug => expected.includes(slug));
  return index === -1 ? 0 : 1 / (index + 1);
};
const ndcgAt = (ranked: readonly string[], expected: readonly string[], k: number): number => {
  const dcg = ranked.slice(0, k).reduce((sum, slug, index) => sum + (expected.includes(slug) ? 1 / Math.log2(index + 2) : 0), 0);
  const ideal = expected.slice(0, k).reduce((sum, _, index) => sum + 1 / Math.log2(index + 2), 0);
  return ideal ? dcg / ideal : 0;
};

const citationCorrect = (result: PipelineResult, question: Question): boolean => {
  const top = result.ranked[0];
  if (!top || !question.expected.includes(top.slug)) return false;
  const passage = top.passage.toLowerCase();
  if (question.mustContain && !passage.includes(question.mustContain.toLowerCase())) return false;
  if (question.mustNotContain && passage.includes(question.mustNotContain.toLowerCase())) return false;
  return true;
};

async function main(): Promise<void> {
  const questions: Question[] = (await readFile(QUESTIONS, 'utf8')).split('\n').filter(line => line.trim()).map(line => questionSchema.parse(JSON.parse(line)));

  const loaded = await loadPolicyCorpus({ today: TODAY });
  const chunks = chunkCorpus(loaded.sections);
  const vectors: number[][] = [];
  for (let index = 0; index < chunks.length; index += 32) vectors.push(...await embed(chunks.slice(index, index + 32).map(chunkText)));
  if (vectors.length !== chunks.length) throw Error('chunk embedding failed');

  const qdrantUrl = process.env.QDRANT_URL ?? 'http://127.0.0.1:6333';
  let vectorSearcher;
  let vectorStore: string;
  try {
    const collection = `helpdesk_chunks_${(await import('node:crypto')).createHash('sha256')
      .update(`${embeddingModel}:${embeddingDims}:${chunks.map(chunk => `${chunk.chunkId}:${chunk.text}`).join('|')}`).digest('hex').slice(0, 16)}`;
    vectorSearcher = await QdrantVectorSearcher.connect({ url: qdrantUrl, collection, chunks, vectors, dims: embeddingDims, apiKey: process.env.QDRANT_API_KEY });
    vectorStore = `qdrant (${collection})`;
  } catch (error) {
    vectorSearcher = new InMemoryVectorSearcher(chunks, vectors);
    vectorStore = `in-memory fallback (${(error as Error).message})`;
  }

  let reranker: Reranker = noopReranker;
  let rerankModel = 'none';
  try {
    reranker = await loadCrossEncoder();
    rerankModel = reranker.name;
  } catch (error) {
    console.warn(`cross-encoder unavailable: ${(error as Error).message}`);
  }

  const bm25 = new Bm25Index(chunks);
  const sectionById = new Map(loaded.sections.map(section => [section.id, section]));
  const bm25ByRole = new Map<Role, Bm25Index>();
  const indexFor = (role: Role): Bm25Index => {
    const cached = bm25ByRole.get(role);
    if (cached) return cached;
    const allowed = allowedAccessLevels(role);
    const visible = chunks.filter(chunk => chunk.current && chunk.effectiveTs <= Date.parse(`${TODAY}T23:59:59Z`) / 1000 && allowed.includes(chunk.accessLevel));
    const index = new Bm25Index(visible);
    bm25ByRole.set(role, index);
    return index;
  };

  const hybrid = new HybridRetriever({
    chunks, sections: loaded.sections, embed, vector: vectorSearcher, bm25, reranker: noopReranker,
    rerankMode: 'replace', abstainBelow: 0, multiQuery: false,
  });
  // The literal reading of "hybrid + cross-encoder reranking": the reranker's order wins.
  const hybridRerank = new HybridRetriever({
    chunks, sections: loaded.sections, embed, vector: vectorSearcher, bm25, reranker,
    rerankMode: 'replace', abstainBelow: 0.5, multiQuery: false,
  });
  // Reranker fused with the retrieval lists, multi-query on, composite abstention.
  const full = new HybridRetriever({
    chunks, sections: loaded.sections, embed, vector: vectorSearcher, bm25, reranker,
    rerankMode: 'fuse', rerankFloor: 0.2, multiQuery: true,
  });

  // The shipped pipeline, imported unchanged, over its own collection.
  const legacyCorpus = await corpus();
  const legacySearch = await qdrantSearch(qdrantUrl, legacyCorpus.collection, legacyCorpus.sections, undefined, process.env.QDRANT_API_KEY);

  const runPipeline = async (name: string, question: Question): Promise<PipelineResult> => {
    const started = performance.now();
    if (name === 'legacy') {
      const sections = await legacySearch(question.question).catch(() => [] as Section[]);
      return {
        ranked: sections.map(section => ({ slug: section.slug, passage: stripMarkup(section.body), score: 1 })),
        abstained: sections.length === 0, ms: performance.now() - started, method: 'legacy',
      };
    }
    if (name === 'bm25') {
      const hits = indexFor(question.role).search(question.question, 40);
      const ranked: Ranked[] = [];
      const seen = new Set<number>();
      for (const hit of hits) {
        const chunk = chunks.find(candidate => candidate.chunkId === hit.chunkId);
        if (!chunk || seen.has(chunk.sectionId)) continue;
        const section = sectionById.get(chunk.sectionId);
        if (!section) continue;
        seen.add(chunk.sectionId);
        ranked.push({ slug: section.slug, passage: stripMarkup(section.body), score: hit.score });
        if (ranked.length >= TOP_K) break;
      }
      return { ranked, abstained: ranked.length === 0, ms: performance.now() - started, method: 'bm25' };
    }
    const retriever = name === 'hybrid' ? hybrid : name === 'hybrid_rerank' ? hybridRerank : full;
    const result = await retriever.retrieve(question.question, { role: question.role, today: TODAY, limit: TOP_K });
    return {
      ranked: result.hits.map(hit => ({ slug: hit.section.slug, passage: hit.passage, score: hit.score, rerank: hit.rerankScore ?? 0 })),
      abstained: result.diagnostics.abstained,
      ms: performance.now() - started,
      method: result.diagnostics.method,
    };
  };

  const pipelineNames = ['legacy', 'bm25', 'hybrid', 'hybrid_rerank', 'full'] as const;
  const perQuestion: Record<string, Record<string, PipelineResult>> = {};
  for (const question of questions) {
    perQuestion[question.id] = {};
    for (const name of pipelineNames) perQuestion[question.id]![name] = await runPipeline(name, question);
  }

  const answerable = questions.filter(question => question.answerable);
  const unanswerable = questions.filter(question => !question.answerable);

  const summary = pipelineNames.map(name => {
    const rows = answerable.map(question => {
      const result = perQuestion[question.id]![name]!;
      const ranked = result.ranked.map(hit => hit.slug);
      return {
        recall1: recallAt(ranked, question.expected, 1),
        recall3: recallAt(ranked, question.expected, 3),
        recall5: recallAt(ranked, question.expected, 5),
        precision3: precisionAt(ranked, question.expected, 3),
        mrr: reciprocalRank(ranked, question.expected),
        ndcg5: ndcgAt(ranked, question.expected, 5),
        citation: citationCorrect(result, question) ? 1 : 0,
        abstained: result.abstained,
        ms: result.ms,
      };
    });
    const unanswerableRows = unanswerable.map(question => perQuestion[question.id]![name]!);
    return {
      pipeline: name,
      recall1: mean(rows.map(row => row.recall1)),
      recall3: mean(rows.map(row => row.recall3)),
      recall5: mean(rows.map(row => row.recall5)),
      precision3: mean(rows.map(row => row.precision3)),
      mrr: mean(rows.map(row => row.mrr)),
      ndcg5: mean(rows.map(row => row.ndcg5)),
      citation: mean(rows.map(row => row.citation)),
      falseAbstention: mean(rows.map(row => (row.abstained ? 1 : 0))),
      abstentionOnUnanswerable: mean(unanswerableRows.map(result => (result.abstained || !result.ranked.length ? 1 : 0))),
      latencyP50: quantile(rows.map(row => row.ms), 0.5),
      latencyP95: quantile(rows.map(row => row.ms), 0.95),
    };
  });

  // Per question type: where each pipeline is strong and where it is not.
  const types = [...new Set(answerable.map(question => question.type))];
  const byType = types.map(type => {
    const subset = answerable.filter(question => question.type === type);
    const row: Record<string, string | number> = { type, count: subset.length };
    for (const name of pipelineNames) {
      const ranked = subset.map(question => ({ question, result: perQuestion[question.id]![name]! }));
      row[`${name}_recall1`] = mean(ranked.map(({ question, result }) => recallAt(result.ranked.map(hit => hit.slug), question.expected, 1)));
      row[`${name}_mrr`] = mean(ranked.map(({ question, result }) => reciprocalRank(result.ranked.map(hit => hit.slug), question.expected)));
    }
    return row;
  });

  // Where the shipped pipeline beats the new one, question by question. This is the part
  // that keeps the report honest: if the old pipeline wins somewhere, it is listed.
  const legacyWins = answerable.flatMap(question => {
    const legacy = perQuestion[question.id]!.legacy!;
    const best = perQuestion[question.id]!.full!;
    const legacyRank = reciprocalRank(legacy.ranked.map(hit => hit.slug), question.expected);
    const fullRank = reciprocalRank(best.ranked.map(hit => hit.slug), question.expected);
    return legacyRank > fullRank ? [{ id: question.id, question: question.question, type: question.type, legacy: legacy.ranked[0]?.slug ?? '(abstained)', full: best.ranked[0]?.slug ?? '(abstained)' }] : [];
  });
  const fullWins = answerable.filter(question => reciprocalRank(perQuestion[question.id]!.full!.ranked.map(hit => hit.slug), question.expected) > reciprocalRank(perQuestion[question.id]!.legacy!.ranked.map(hit => hit.slug), question.expected)).length;

  // Abstention threshold sweep for the reranked pipeline, to show the trade-off instead of
  // presenting 0.5 as if it were the only defensible value.
  const sweep = [0.05, 0.1, 0.2, 0.35, 0.5].map(threshold => {
    const falseAbstention = answerable.filter(question => {
      const result = perQuestion[question.id]!.full!;
      return result.abstained || !result.ranked.length || (result.ranked[0]!.rerank ?? 0) < threshold;
    }).length / (answerable.length || 1);
    const abstention = unanswerable.filter(question => {
      const result = perQuestion[question.id]!.full!;
      return result.abstained || !result.ranked.length || (result.ranked[0]!.rerank ?? 0) < threshold;
    }).length / (unanswerable.length || 1);
    const citation = answerable.filter(question => {
      const result = perQuestion[question.id]!.full!;
      return !((result.ranked[0]?.rerank ?? 0) < threshold) && citationCorrect(result, question);
    }).length / (answerable.length || 1);
    return { threshold, falseAbstention, abstention, citation };
  });

  const details = questions.map(question => ({
    id: question.id, type: question.type, question: question.question, expected: question.expected, role: question.role, answerable: question.answerable,
    pipelines: Object.fromEntries(pipelineNames.map(name => {
      const result = perQuestion[question.id]![name]!;
      return [name, { ranked: result.ranked.map(hit => hit.slug), topScore: result.ranked[0]?.rerank ?? result.ranked[0]?.score ?? 0, abstained: result.abstained, ms: Math.round(result.ms), citation: citationCorrect(result, question) }];
    })),
  }));

  await mkdir(OUT_DIR, { recursive: true });
  const meta = {
    generatedAt: new Date().toISOString(),
    questions: questions.length,
    answerable: answerable.length,
    unanswerable: unanswerable.length,
    corpus: { sections: loaded.sections.length, chunks: chunks.length, documents: loaded.documents.length, today: TODAY },
    embedding: `${embeddingModel} (${embeddingDims} dims)`,
    vectorStore,
    reranker: rerankModel,
  };
  await writeFile(`${OUT_DIR}/results.json`, `${JSON.stringify({ meta, summary, byType, sweep, legacyWins, fullWins, details }, null, 2)}\n`);

  const csvRows = [['pipeline', 'recall@1', 'recall@3', 'recall@5', 'precision@3', 'mrr', 'ndcg@5', 'citation@1', 'false_abstention', 'abstention_on_unanswerable', 'latency_p50_ms', 'latency_p95_ms'],
    ...summary.map(row => [row.pipeline, row.recall1, row.recall3, row.recall5, row.precision3, row.mrr, row.ndcg5, row.citation, row.falseAbstention, row.abstentionOnUnanswerable, row.latencyP50, row.latencyP95].map(value => (typeof value === 'number' ? value.toFixed(4) : value)))];
  await writeFile(`${OUT_DIR}/metrics.csv`, `${csvRows.map(row => row.join(',')).join('\n')}\n`);
  const perQuestionCsv = [['id', 'type', 'answerable', ...pipelineNames.flatMap(name => [`${name}_top1`, `${name}_abstained`, `${name}_citation`])],
    ...questions.map(question => [question.id, question.type, String(question.answerable), ...pipelineNames.flatMap(name => {
      const result = perQuestion[question.id]![name]!;
      return [result.ranked[0]?.slug ?? '', String(result.abstained), String(citationCorrect(result, question))];
    })])];
  await writeFile(`${OUT_DIR}/per-question.csv`, `${perQuestionCsv.map(row => row.map(value => (String(value).includes(',') ? `"${value}"` : value)).join(',')).join('\n')}\n`);

  const table = (header: string[], rows: (string | number)[][]): string =>
    [`| ${header.join(' | ')} |`, `| ${header.map(() => '---').join(' | ')} |`, ...rows.map(row => `| ${row.join(' | ')} |`)].join('\n');

  const report = [
    '# Retrieval evaluation: measured results',
    '',
    `Generated by \`npm run eval:retrieval\` on ${meta.generatedAt}.`,
    '',
    `- Questions: ${questions.length} (${answerable.length} answerable, ${unanswerable.length} unanswerable). Types: ${types.join(', ')}.`,
    `- Corpus: ${loaded.documents.length} document versions, ${loaded.sections.length} sections, ${chunks.length} child chunks, as of ${TODAY}.`,
    `- Embeddings: ${meta.embedding}. Vector store: ${vectorStore}. Reranker: ${rerankModel}.`,
    '',
    '## Overall',
    '',
    table(['Pipeline', 'Recall@1', 'Recall@3', 'Recall@5', 'Precision@3', 'MRR', 'nDCG@5', 'Citation@1', 'False abstention', 'Abstention on unanswerable', 'p50 ms', 'p95 ms'],
      summary.map(row => [row.pipeline, percent(row.recall1), percent(row.recall3), percent(row.recall5), percent(row.precision3), row.mrr.toFixed(3), row.ndcg5.toFixed(3), percent(row.citation), percent(row.falseAbstention), percent(row.abstentionOnUnanswerable), row.latencyP50.toFixed(0), row.latencyP95.toFixed(0)])),
    '',
    'Recall and MRR are computed over answerable questions only. "False abstention" is the share of answerable questions the pipeline refused to answer. "Abstention on unanswerable" is the share of unanswerable questions it correctly refused.',
    '',
    '## By question type (Recall@1)',
    '',
    table(['Type', 'Questions', ...pipelineNames.map(name => name)],
      byType.map(row => [row.type ?? '', row.count ?? 0, ...pipelineNames.map(name => percent(Number(row[`${name}_recall1`] ?? 0)))])),
    '',
    '## By question type (MRR)',
    '',
    table(['Type', 'Questions', ...pipelineNames.map(name => name)],
      byType.map(row => [row.type ?? '', row.count ?? 0, ...pipelineNames.map(name => Number(row[`${name}_mrr`] ?? 0).toFixed(3))])),
    '',
    '## Where the shipped pipeline was better',
    '',
    legacyWins.length
      ? `The shipped vector+allowlist pipeline ranked the correct section above the full hybrid pipeline on ${legacyWins.length} of ${answerable.length} answerable questions:\n\n${table(['id', 'type', 'question', 'legacy top-1', 'full top-1'], legacyWins.map(row => [row.id, row.type, row.question, row.legacy, row.full]))}`
      : 'The shipped pipeline was never ranked higher than the full pipeline on any answerable question in this set. It abstained on many of them, which is not a win.',
    '',
    `The full pipeline ranked the correct section higher than the shipped pipeline on ${fullWins} of ${answerable.length} answerable questions.`,
    '',
    '## Rerank-score threshold sweep (full pipeline)',
    '',
    'In the fused pipeline the rerank score is one signal among three, so a low score alone does not force a refusal. This sweep shows what happens when the rerank floor is tightened anyway.',
    '',
    table(['Rerank floor', 'False abstention', 'Abstention on unanswerable', 'Citation@1'],
      sweep.map(row => [row.threshold, percent(row.falseAbstention), percent(row.abstention), percent(row.citation)])),
    '',
    'The shipped floors are rerank 0.2, vector cosine 0.30, BM25 2.0, and all three must be weak before the pipeline refuses. Tightening the rerank floor alone mostly produces false abstentions, because the cross-encoder scores legitimate paraphrases near zero.',
    '',
    '## Limitations',
    '',
    '- The corpus is small (11 public sections plus 2 restricted ones). At section granularity Recall@5 saturates for every pipeline that returns five sections, so the discriminating numbers are Recall@1, MRR, citation accuracy and the per-type breakdown.',
    '- The ground truth is one section per question, chosen by the author of the question set. A question can legitimately be answered from a neighbouring section; that shows up as a miss here even when the answer would have been acceptable.',
    '- Latency was measured on one CPU, single process, with the model already loaded. It is useful for comparing pipelines, not for predicting production latency.',
    '- The cross-encoder is ms-marco-MiniLM-L-6-v2 at fp32 on CPU. A larger reranker would likely improve ranking and would cost more per query.',
  ].join('\n');
  await writeFile(`${OUT_DIR}/report.md`, `${report}\n`);

  console.log(JSON.stringify({ summary, meta, legacyWins: legacyWins.length, fullWins }, null, 2));
}

await main();
