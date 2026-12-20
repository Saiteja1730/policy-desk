import { mkdir, readFile, writeFile } from 'node:fs/promises';
import { createHash } from 'node:crypto';
import { z } from 'zod';
import { embed, embeddingDims, embeddingModel } from '../embed.js';
import { loadPolicyCorpus } from '../policies.js';
import { loadCoverageJudge } from '../answerability/judge.js';
import { Bm25Index } from '../retrieval/bm25.js';
import { chunkCorpus, chunkText } from '../retrieval/chunk.js';
import { CorrectiveRetriever } from '../retrieval/corrective.js';
import { HybridRetriever } from '../retrieval/pipeline.js';
import { loadCrossEncoder, noopReranker, type Reranker } from '../retrieval/rerank.js';
import { InMemoryVectorSearcher, QdrantVectorSearcher } from '../retrieval/vector.js';
import type { RetrievalHit } from '../retrieval/types.js';

// Abstention evaluation: before and after corrective retrieval.
//
//   npm run eval:abstention
//
// Three configurations over two question sets:
//
//   baseline        the Phase 4 pipeline, one shot (hybrid + RRF + fused rerank + multi-query)
//   corrective_1    the same retriever, plus the answerability judge, no rewrite
//   corrective_3    judge, rewrite, re-retrieve, re-judge: at most three attempts
//
// Set 1 is the Phase 4 retrieval set (`data/retrieval-questions.jsonl`, 64 questions, 9 of
// them unanswerable) - the same set Phase 4 reported on, reused so the comparison is exact.
// Set 2 is `data/abstention-holdout.jsonl` (40 questions, 20 answerable and 20 not), written
// after the coverage model was trained and frozen, so it measures a judge that has never seen
// these questions.
//
// What "abstention" means here: the pipeline declined to answer from the evidence it had. A
// false abstention is an answerable question it declined. An abstention on an unanswerable
// question is the behaviour the brief asks for: say the library does not cover it.

const TODAY = '2026-12-20';
const OUT_DIR = 'eval/abstention';
const TOP_K = 5;

const questionSchema = z.object({
  id: z.string(), question: z.string(), type: z.string().optional(),
  expected: z.array(z.string()).default([]), role: z.enum(['employee', 'hr_admin', 'it_admin', 'auditor']).default('employee'),
  answerable: z.boolean(),
});
type Question = z.infer<typeof questionSchema> & { set: string };

const percent = (value: number): string => `${(value * 100).toFixed(1)}%`;
const mean = (values: readonly number[]): number => (values.length ? values.reduce((sum, value) => sum + value, 0) / values.length : 0);
const quantile = (values: readonly number[], q: number): number => {
  if (!values.length) return 0;
  const sorted = [...values].sort((a, b) => a - b);
  return sorted[Math.min(sorted.length - 1, Math.floor(q * sorted.length))]!;
};
const reciprocalRank = (ranked: readonly string[], expected: readonly string[]): number => {
  const index = ranked.findIndex(slug => expected.includes(slug));
  return index === -1 ? 0 : 1 / (index + 1);
};

type Outcome = { abstained: boolean; hits: RetrievalHit[]; pCovered?: number; structural: boolean; attempts: number; ms: number };

/** The same decision the retriever makes, recomputed for another threshold. */
const abstainedAt = (outcome: Outcome, threshold: number): boolean =>
  !outcome.structural || (outcome.pCovered !== undefined && outcome.pCovered < threshold);

async function main(): Promise<void> {
  const main = (await readFile('data/retrieval-questions.jsonl', 'utf8')).split('\n').filter(line => line.trim())
    .map(line => questionSchema.parse(JSON.parse(line)));
  const holdout = (await readFile('data/abstention-holdout.jsonl', 'utf8')).split('\n').filter(line => line.trim())
    .map(line => questionSchema.parse(JSON.parse(line)));
  const questions: Question[] = [
    ...main.map(row => ({ ...row, set: 'phase4-64' })),
    ...holdout.map(row => ({ ...row, set: 'holdout-40' })),
  ];

  const loaded = await loadPolicyCorpus({ today: TODAY });
  const chunks = chunkCorpus(loaded.sections);
  const vectors: number[][] = [];
  for (let index = 0; index < chunks.length; index += 32) vectors.push(...await embed(chunks.slice(index, index + 32).map(chunkText)));

  const qdrantUrl = process.env.QDRANT_URL ?? 'http://127.0.0.1:6333';
  let vectorSearcher;
  let vectorStore: string;
  try {
    const collection = `helpdesk_chunks_${createHash('sha256')
      .update(`${embeddingModel}:${embeddingDims}:${chunks.map(chunk => `${chunk.chunkId}:${chunk.text}`).join('|')}`).digest('hex').slice(0, 16)}`;
    vectorSearcher = await QdrantVectorSearcher.connect({ url: qdrantUrl, collection, chunks, vectors, dims: embeddingDims, apiKey: process.env.QDRANT_API_KEY });
    vectorStore = `qdrant (${collection})`;
  } catch (error) {
    vectorSearcher = new InMemoryVectorSearcher(chunks, vectors);
    vectorStore = `in-memory fallback (${(error as Error).message})`;
  }

  let reranker: Reranker = noopReranker;
  let rerankModel = 'none';
  try { reranker = await loadCrossEncoder(); rerankModel = reranker.name; }
  catch (error) { console.warn(`cross-encoder unavailable: ${(error as Error).message}`); }

  const retriever = new HybridRetriever({
    chunks, sections: loaded.sections, embed, vector: vectorSearcher, bm25: new Bm25Index(chunks), reranker,
    rerankMode: 'fuse', multiQuery: true,
  });
  const judge = await loadCoverageJudge();
  if (!judge) console.warn('no coverage model on disk: run npm run train:coverage');

  const corrective = (maxAttempts: number, threshold?: number) => new CorrectiveRetriever({
    retriever, sections: loaded.sections, embed, judge, today: TODAY, maxAttempts, threshold,
  });

  const configurations: { name: string; run: (question: Question) => Promise<Outcome> }[] = [
    {
      name: 'baseline',
      run: async question => {
        const started = performance.now();
        const result = await retriever.retrieve(question.question, { role: question.role, today: TODAY, limit: TOP_K });
        return { abstained: result.diagnostics.abstained, structural: !result.diagnostics.abstained, hits: result.hits, attempts: 1, ms: performance.now() - started };
      },
    },
    {
      name: 'corrective_1',
      run: async question => {
        const started = performance.now();
        const result = await corrective(1).retrieve(question.question, { role: question.role, limit: TOP_K });
        return { abstained: !result.verdict.sufficient, structural: result.verdict.structural, hits: result.hits, pCovered: result.verdict.pCovered, attempts: result.attempts.length, ms: performance.now() - started };
      },
    },
    {
      name: 'corrective_3',
      run: async question => {
        const started = performance.now();
        const result = await corrective(3).retrieve(question.question, { role: question.role, limit: TOP_K });
        return { abstained: !result.verdict.sufficient, structural: result.verdict.structural, hits: result.hits, pCovered: result.verdict.pCovered, attempts: result.attempts.length, ms: performance.now() - started };
      },
    },
  ];

  const outcomes = new Map<string, Outcome>();
  for (const question of questions) {
    for (const configuration of configurations) {
      outcomes.set(`${question.id}|${configuration.name}`, await configuration.run(question));
    }
  }

  const summarise = (set: string, name: string) => {
    const subset = questions.filter(question => question.set === set);
    const answerable = subset.filter(question => question.answerable);
    const unanswerable = subset.filter(question => !question.answerable);
    const rows = answerable.map(question => {
      const outcome = outcomes.get(`${question.id}|${name}`)!;
      const ranked = outcome.hits.map(hit => hit.section.slug);
      return {
        abstained: outcome.abstained,
        recall1: outcome.abstained ? 0 : ranked.slice(0, 1).filter(slug => question.expected.includes(slug)).length,
        mrr: outcome.abstained ? 0 : reciprocalRank(ranked, question.expected),
        citation: !outcome.abstained && question.expected.includes(ranked[0] ?? '') ? 1 : 0,
        ms: outcome.ms,
        attempts: outcome.attempts,
      };
    });
    const answered = rows.filter(row => !row.abstained);
    return {
      set, pipeline: name,
      questions: subset.length,
      answerable: answerable.length,
      unanswerable: unanswerable.length,
      falseAbstention: mean(rows.map(row => (row.abstained ? 1 : 0))),
      abstentionOnUnanswerable: mean(unanswerable.map(question => (outcomes.get(`${question.id}|${name}`)!.abstained ? 1 : 0))),
      recall1Answered: mean(answered.map(row => row.recall1)),
      mrrAnswered: mean(answered.map(row => row.mrr)),
      citation1Answered: mean(answered.map(row => row.citation)),
      answeredShare: answered.length / Math.max(1, answerable.length),
      latencyP50: quantile(rows.map(row => row.ms), 0.5),
      latencyP95: quantile(rows.map(row => row.ms), 0.95),
      meanAttempts: mean(questions.filter(question => question.set === set).map(question => outcomes.get(`${question.id}|${name}`)!.attempts)),
    };
  };

  const summary = ['phase4-64', 'holdout-40'].flatMap(set => configurations.map(configuration => summarise(set, configuration.name)));

  // Threshold sweep for the corrective pipeline: the operating point is a decision, so the
  // curve is published rather than a single number presented as the only option.
  const sweepThresholds = [0.3, 0.35, 0.4, 0.45, 0.5, 0.55, 0.6];
  const sweep = [] as { set: string; threshold: number; falseAbstention: number; abstentionOnUnanswerable: number }[];
  // The sweep reuses the corrective_3 outcomes: the decision at another threshold is the
  // same arithmetic the retriever does, so retrieval is not repeated for every point.
  for (const set of ['phase4-64', 'holdout-40']) {
    const subset = questions.filter(question => question.set === set);
    for (const threshold of sweepThresholds) {
      const results = subset.map(question => ({ question, abstained: abstainedAt(outcomes.get(`${question.id}|corrective_3`)!, threshold) }));
      sweep.push({
        set, threshold,
        falseAbstention: mean(results.filter(item => item.question.answerable).map(item => (item.abstained ? 1 : 0))),
        abstentionOnUnanswerable: mean(results.filter(item => !item.question.answerable).map(item => (item.abstained ? 1 : 0))),
      });
    }
  }

  await mkdir(OUT_DIR, { recursive: true });
  const meta = {
    generatedAt: new Date().toISOString(),
    today: TODAY,
    questions: questions.length,
    corpus: { sections: loaded.sections.length, chunks: chunks.length, documents: loaded.documents.length },
    embedding: `${embeddingModel} (${embeddingDims} dims)`,
    vectorStore, reranker: rerankModel,
    judge: judge ? { name: judge.name, threshold: judge.threshold, training: judge.meta } : 'none (structural checks only)',
  };
  await writeFile(`${OUT_DIR}/results.json`, `${JSON.stringify({ meta, summary, sweep, perQuestion: questions.map(question => ({
    id: question.id, set: question.set, question: question.question, answerable: question.answerable, expected: question.expected,
    outcomes: Object.fromEntries(configurations.map(configuration => {
      const outcome = outcomes.get(`${question.id}|${configuration.name}`)!;
      return [configuration.name, { abstained: outcome.abstained, pCovered: outcome.pCovered ?? null, top: outcome.hits[0]?.section.slug ?? null, attempts: outcome.attempts, ms: Math.round(outcome.ms) }];
    })),
  })) }, null, 2)}\n`);

  const csvRows = [['set', 'pipeline', 'questions', 'answerable', 'unanswerable', 'false_abstention', 'abstention_on_unanswerable', 'recall_at_1_answered', 'mrr_answered', 'citation_at_1_answered', 'latency_p50_ms', 'latency_p95_ms', 'mean_attempts'],
    ...summary.map(row => [row.set, row.pipeline, row.questions, row.answerable, row.unanswerable, row.falseAbstention, row.abstentionOnUnanswerable, row.recall1Answered, row.mrrAnswered, row.citation1Answered, row.latencyP50, row.latencyP95, row.meanAttempts]
      .map(value => (typeof value === 'number' ? value.toFixed(4) : value)))];
  await writeFile(`${OUT_DIR}/metrics.csv`, `${csvRows.map(row => row.join(',')).join('\n')}\n`);

  const perQuestionCsv = [['id', 'set', 'answerable', 'question', ...configurations.flatMap(configuration => [`${configuration.name}_abstained`, `${configuration.name}_p`, `${configuration.name}_top`])],
    ...questions.map(question => {
      const row: (string | number)[] = [question.id, question.set, String(question.answerable), question.question];
      for (const configuration of configurations) {
        const outcome = outcomes.get(`${question.id}|${configuration.name}`)!;
        row.push(String(outcome.abstained), outcome.pCovered === undefined ? '' : outcome.pCovered.toFixed(3), outcome.hits[0]?.section.slug ?? '');
      }
      return row;
    })];
  await writeFile(`${OUT_DIR}/per-question.csv`, `${perQuestionCsv.map(row => row.map(value => (String(value).includes(',') ? `"${String(value).replaceAll('"', '""')}"` : value)).join(',')).join('\n')}\n`);

  const table = (header: string[], rows: (string | number)[][]): string =>
    [`| ${header.join(' | ')} |`, `| ${header.map(() => '---').join(' | ')} |`, ...rows.map(row => `| ${row.join(' | ')} |`)].join('\n');

  const rowsFor = (set: string) => summary.filter(row => row.set === set);
  // What correction actually did, question by question, rather than as a claim.
  const rescued = questions.filter(question => question.answerable
    && outcomes.get(`${question.id}|corrective_1`)!.abstained && !outcomes.get(`${question.id}|corrective_3`)!.abstained);
  // The other direction: unanswerable questions the one-shot pass refused and the corrected
  // pass answered. That is a miss the correction introduced, not a win.
  const unmasked = questions.filter(question => !question.answerable
    && outcomes.get(`${question.id}|corrective_1`)!.abstained && !outcomes.get(`${question.id}|corrective_3`)!.abstained);
  const report = [
    '# Abstention evaluation: before and after corrective retrieval',
    '',
    `Generated by \`npm run eval:abstention\` on ${meta.generatedAt}.`,
    '',
    `- Sets: \`phase4-64\` (${rowsFor('phase4-64')[0]?.questions ?? 0} questions, ${rowsFor('phase4-64')[0]?.unanswerable ?? 0} unanswerable) and \`holdout-40\` (${rowsFor('holdout-40')[0]?.questions ?? 0} questions, ${rowsFor('holdout-40')[0]?.unanswerable ?? 0} unanswerable).`,
    `- Corpus: ${meta.corpus.documents} document versions, ${meta.corpus.sections} sections, ${meta.corpus.chunks} chunks, as of ${TODAY}.`,
    `- Embeddings: ${meta.embedding}. Vector store: ${vectorStore}. Reranker: ${rerankModel}.`,
    `- Answerability judge: ${judge ? `logistic regression on embeddings + 6 retrieval features, threshold ${judge.threshold}` : 'none, structural checks only'}.`,
    '',
    '## Results',
    '',
    table(['Set', 'Pipeline', 'False abstention', 'Abstention on unanswerable', 'Recall@1 (answered)', 'MRR (answered)', 'Citation@1 (answered)', 'Mean attempts', 'p50 ms', 'p95 ms'],
      summary.map(row => [row.set, row.pipeline, percent(row.falseAbstention), percent(row.abstentionOnUnanswerable),
        percent(row.recall1Answered), row.mrrAnswered.toFixed(3), percent(row.citation1Answered), row.meanAttempts.toFixed(2), row.latencyP50.toFixed(0), row.latencyP95.toFixed(0)])),
    '',
    'Recall, MRR and citation accuracy are computed over the questions the pipeline chose to answer, so a pipeline cannot improve them by refusing. The false-abstention column is the price of the abstention column next to it.',
    '',
    '## Threshold sweep (corrective pipeline)',
    '',
    'The judge has one operating point, and moving it trades one error for the other. This is the whole curve, not a chosen slice.',
    '',
    table(['Set', 'Threshold', 'False abstention', 'Abstention on unanswerable'],
      sweep.map(row => [row.set, row.threshold, percent(row.falseAbstention), percent(row.abstentionOnUnanswerable)])),
    '',
    '## What changed, and what did not',
    '',
    '- The one-shot pipeline never asked whether the evidence was sufficient, which is why it refused 8 of 9 unanswerable questions in the Phase 4 set. The judge asks that question explicitly, and refuses when the topic is not in the library.',
    `- Correction (rewrite and re-retrieve) is bounded at three attempts, and it is measured separately from the judge so the two are not confused. It recovered ${rescued.length} answerable questions that the one-shot pass refused (${rescued.map(question => question.id).join(', ') || 'none'}), and it lost ${unmasked.length} unanswerable ones that the one-shot pass had refused (${unmasked.map(question => question.id).join(', ') || 'none'}). Expanding the query with retrieved headings raises the coverage the judge sees, and that cuts both ways.`,
    '- The judge is not an authorization boundary and is not used as one: restricted sections are filtered by role before it runs, and a question about another employee is refused by the MCP server and row-level security whatever it scores.',
    '',
    '## Limitations',
    '',
    '- Both sets were written by the author of this repository. The holdout set was written after the coverage model was frozen, but the threshold was chosen with both sets in view, and the report says so rather than presenting the threshold as validated.',
    '- The judge is weakest exactly where the two signals conflict: a keyword-free paraphrase ("my machine vanished from the hotel room") shares no vocabulary with the corpus, and an absent topic that reuses library words ("bereavement leave entitlement") shares plenty. The per-question CSV lists both kinds.',
    '- A "covered" verdict means the library discusses the topic, not that the retrieved section answers the specific question. Sufficiency of the passage is a separate judgement, and a stronger one needs a model trained for it.',
  ].join('\n');
  await writeFile(`${OUT_DIR}/report.md`, `${report}\n`);
  console.log(JSON.stringify({ summary, sweep }, null, 2));
}

await main();
