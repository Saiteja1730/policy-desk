import { mkdir, readFile, writeFile } from 'node:fs/promises';
import { embed, embeddingDims, embeddingModel } from '../embed.js';
import { loadPolicyCorpus, sourceFor, stripMarkup } from '../policies.js';
import { selectSection } from '../search.js';
import { loadCoverageJudge, type CoverageJudge } from '../answerability/judge.js';
import { Bm25Index } from '../retrieval/bm25.js';
import { chunkCorpus, chunkText } from '../retrieval/chunk.js';
import { CorrectiveRetriever } from '../retrieval/corrective.js';
import { allowedAccessLevels } from '../retrieval/authorize.js';
import { HybridRetriever } from '../retrieval/pipeline.js';
import { loadCrossEncoder, noopReranker, type Reranker } from '../retrieval/rerank.js';
import { InMemoryVectorSearcher } from '../retrieval/vector.js';
import { composeExtractive } from '../generation/contract.js';
import type { Role } from '../db/roles.js';
import type { Citation, Section } from '../types.js';
import { loadRagQuestions, validateRagDataset, type RagQuestion, type RagType } from './datasets.js';
import {
  answerCorrect, contextTokens, factCoverage, faithfulness, mean, ndcgAt, precisionAt, quantile,
  reciprocalRank, recallAt, type RetrievalMetrics,
} from './metrics.js';

// The Phase 7 RAG evaluation.
//
//   npm run eval:rag
//
// Five retrieval pipelines are run over the same 114 labelled questions, with the same
// embedding model, the same corpus and the same answer composer, and the numbers are written
// to eval/rag/ as JSON, CSV and a markdown report.
//
//   semantic       what shipped in Phase 1-3: vector search, a topic allowlist, a cosine
//                  floor and a 0.06 heading tie-break. Imported from src/search.ts rather
//                  than re-implemented, so the comparison is against the real code. It
//                  returns at most one section, by design.
//   bm25           keyword retrieval alone.
//   hybrid         vector + BM25 fused with reciprocal rank fusion.
//   hybrid_rerank  hybrid, then the cross-encoder's order wins (the literal reading of
//                  "hybrid plus reranking").
//   full           the Phase 5 corrective pipeline: hybrid + reranked fusion + multi-query +
//                  the answerability judge + the bounded correction loop.
//
// What is measured, per pipeline: Recall@1/3/5, Precision@3/5, MRR, nDCG@5, citation
// accuracy, answer correctness, faithfulness, unsupported-claim rate, false refusal,
// abstention on unanswerable questions, retrieval and end-to-end latency, and the context
// and model tokens an answer cost.
//
// What is deliberately not claimed: that a higher number here means the assistant is
// better. Retrieval metrics say whether the right section was found. The security suite
// says whether finding it was safe to act on.

const QUESTIONS = 'data/rag-eval-questions.jsonl';
const OUT_DIR = 'eval/rag';
/**
 * A fixed corpus date keeps a re-run comparable. Every document in the corpus is in force
 * on this date and the 2024 edition is already superseded, which is what the
 * outdated-policy cases depend on.
 */
const TODAY = process.env.EVAL_TODAY?.trim() || '2026-12-20';
const TOP_K = 5;
const ANSWER_SECTIONS = 2;

const PIPELINES = ['semantic', 'bm25', 'hybrid', 'hybrid_rerank', 'full'] as const;
type PipelineName = (typeof PIPELINES)[number];

type Ranked = { slug: string; citationId: string; version: string; passage: string; score: number };

type PipelineOutput = {
  ranked: Ranked[];
  abstained: boolean;
  retrievalMs: number;
  totalMs: number;
  answer: string;
  citations: Citation[];
  contextChars: number;
  modelTokens: number;
};

const percent = (value: number): string => `${(value * 100).toFixed(1)}%`;
const round = (value: number, places = 3): string => value.toFixed(places);

const table = (header: string[], rows: (string | number)[][]): string =>
  [`| ${header.join(' | ')} |`, `| ${header.map(() => '---').join(' | ')} |`, ...rows.map(row => `| ${row.join(' | ')} |`)].join('\n');

const csvCell = (value: string | number): string => {
  const text = String(value);
  return /[",\n]/.test(text) ? `"${text.replaceAll('"', '""')}"` : text;
};

/** Cosine similarity for the legacy index, which is what Qdrant's Cosine distance returns. */
const dot = (left: readonly number[], right: readonly number[]): number => {
  let sum = 0;
  for (let index = 0; index < left.length; index++) sum += left[index]! * right[index]!;
  return sum;
};

async function main(): Promise<void> {
  const questions = await loadRagQuestions(QUESTIONS);
  const loaded = await loadPolicyCorpus({ today: TODAY });

  // ---- dataset integrity before anything is measured -----------------------
  const problems = validateRagDataset(questions, { sections: loaded.sections, all: loaded.sections, today: TODAY });
  if (problems.length) {
    console.error(`Dataset validation failed (${problems.length}):\n${problems.join('\n')}`);
    process.exitCode = 1;
    return;
  }

  const chunks = chunkCorpus(loaded.sections);
  const chunkVectors: number[][] = [];
  for (let index = 0; index < chunks.length; index += 32) {
    chunkVectors.push(...await embed(chunks.slice(index, index + 32).map(chunkText)));
  }
  if (chunkVectors.length !== chunks.length) throw Error('chunk embedding failed');
  const vectorSearcher = new InMemoryVectorSearcher(chunks, chunkVectors);

  let reranker: Reranker = noopReranker;
  let rerankModel = 'none (cross-encoder unavailable)';
  try { reranker = await loadCrossEncoder(); rerankModel = reranker.name; }
  catch (error) { console.warn(`cross-encoder unavailable: ${(error as Error).message}`); }

  const judge: CoverageJudge | undefined = await loadCoverageJudge();
  if (!judge) console.warn('coverage judge missing; the corrective pipeline falls back to structural checks');

  const sectionById = new Map(loaded.sections.map(section => [section.id, section]));
  const sectionBySlug = new Map(loaded.sections.map(section => [section.slug, section]));

  // ---- the legacy index ----------------------------------------------------
  // The shipped pipeline embeds each section as "heading heading body", so its heading
  // carries double weight. Reproducing that text exactly is what makes this the shipped
  // algorithm and not a lookalike.
  const legacySections = loaded.sections.filter(section => section.current && (section.effectiveDate ?? '1970-01-01') <= TODAY);
  const legacyVectors: number[][] = [];
  for (let index = 0; index < legacySections.length; index += 16) {
    legacyVectors.push(...await embed(legacySections.slice(index, index + 16)
      .map(section => `${section.heading} ${section.heading} ${stripMarkup(section.body)}`)));
  }

  // ---- role-scoped keyword indexes ----------------------------------------
  const bm25ByRole = new Map<Role, Bm25Index>();
  const bm25For = (role: Role): Bm25Index => {
    const cached = bm25ByRole.get(role);
    if (cached) return cached;
    const allowed = allowedAccessLevels(role);
    const todayTs = Math.floor(Date.parse(`${TODAY}T23:59:59Z`) / 1000);
    const visible = chunks.filter(chunk => chunk.current && chunk.effectiveTs <= todayTs && allowed.includes(chunk.accessLevel));
    const index = new Bm25Index(visible);
    bm25ByRole.set(role, index);
    return index;
  };

  // ---- the four modern pipelines ------------------------------------------
  const bm25All = new Bm25Index(chunks);
  const hybrid = new HybridRetriever({
    chunks, sections: loaded.sections, embed, vector: vectorSearcher, bm25: bm25All,
    reranker: noopReranker, rerankMode: 'replace', abstainBelow: 0, multiQuery: false,
  });
  const hybridRerank = new HybridRetriever({
    chunks, sections: loaded.sections, embed, vector: vectorSearcher, bm25: bm25All,
    reranker, rerankMode: 'replace', abstainBelow: 0.5, multiQuery: false,
  });
  const fullBase = new HybridRetriever({
    chunks, sections: loaded.sections, embed, vector: vectorSearcher, bm25: bm25All,
    reranker, rerankMode: 'fuse', rerankFloor: 0.2, multiQuery: true,
  });
  const corrective = new CorrectiveRetriever({
    retriever: fullBase, sections: loaded.sections, embed, judge, maxAttempts: 3,
    evidenceBudgetChars: 6000, limit: TOP_K, today: TODAY,
  });

  const toHits = (hits: readonly { section: Section; passage: string; score: number }[]): Ranked[] =>
    hits.slice(0, TOP_K).map(hit => ({
      slug: hit.section.slug,
      citationId: sourceFor(hit.section).id,
      version: hit.section.documentVersion ?? '0.0',
      passage: hit.passage,
      score: hit.score,
    }));

  const run = async (name: PipelineName, question: RagQuestion): Promise<PipelineOutput> => {
    const started = performance.now();
    let ranked: Ranked[] = [];
    let abstained = false;
    let retrievalMs = 0;
    const role = question.role as Role;

    if (name === 'semantic') {
      const [vector] = await embed([question.question]);
      if (!vector?.length) throw Error('query embedding is empty');
      const allowed = allowedAccessLevels(role);
      const hits = legacySections
        .filter(section => allowed.includes(section.accessLevel ?? 'internal'))
        .map((section, index) => ({ id: section.id, score: dot(vector, legacyVectors[index] ?? []) }));
      const section = selectSection(hits, legacySections, question.question);
      retrievalMs = performance.now() - started;
      if (section) {
        ranked = toHits([{ section, passage: stripMarkup(section.body), score: 1 }]);
      } else {
        abstained = true;
      }
    } else if (name === 'bm25') {
      const index = bm25For(role);
      const seen = new Set<number>();
      const found: Ranked[] = [];
      for (const hit of index.search(question.question, 40)) {
        const chunk = chunks.find(candidate => candidate.chunkId === hit.chunkId);
        if (!chunk || seen.has(chunk.sectionId)) continue;
        const section = sectionById.get(chunk.sectionId);
        if (!section) continue;
        seen.add(chunk.sectionId);
        found.push({ slug: section.slug, citationId: sourceFor(section).id, version: section.documentVersion ?? '0.0', passage: stripMarkup(section.body), score: hit.score });
        if (found.length >= TOP_K) break;
      }
      retrievalMs = performance.now() - started;
      ranked = found;
      abstained = found.length === 0;
    } else if (name === 'full') {
      const result = await corrective.retrieve(question.question, { role, limit: TOP_K });
      retrievalMs = performance.now() - started;
      ranked = toHits(result.hits.map(hit => ({ section: hit.section, passage: hit.passage, score: hit.score })));
      abstained = !result.verdict.sufficient || !result.hits.length;
    } else {
      const retriever = name === 'hybrid' ? hybrid : hybridRerank;
      const result = await retriever.retrieve(question.question, { role, today: TODAY, limit: TOP_K });
      retrievalMs = performance.now() - started;
      ranked = toHits(result.hits.map(hit => ({ section: hit.section, passage: hit.passage, score: hit.score })));
      abstained = result.diagnostics.abstained || !result.hits.length;
    }

    // The same answer composer for every pipeline, so answer-level differences come from
    // the evidence each pipeline supplied and not from a different summariser.
    const evidence = ranked.map(hit => {
      const section = sectionBySlug.get(hit.slug)!;
      return { citation: sourceFor(section), passage: hit.passage, sectionText: stripMarkup(section.body) };
    });
    const composed = abstained ? { answer: '', citations: [] as Citation[], dropped: 0 } : composeExtractive(evidence, ANSWER_SECTIONS);
    const contextChars = evidence.reduce((sum, item) => sum + item.passage.length + item.sectionText.length, 0);
    return {
      ranked, abstained, retrievalMs, totalMs: performance.now() - started,
      answer: composed.answer, citations: composed.citations, contextChars,
      modelTokens: 0,
    };
  };

  // ---- run everything ------------------------------------------------------
  const perQuestion = new Map<string, Record<PipelineName, PipelineOutput>>();
  for (const question of questions) {
    const outputs = {} as Record<PipelineName, PipelineOutput>;
    for (const name of PIPELINES) outputs[name] = await run(name, question);
    perQuestion.set(question.id, outputs);
  }

  const answerable = questions.filter(question => question.answerable);
  const unanswerable = questions.filter(question => !question.answerable);

  const scoreQuestion = (question: RagQuestion, output: PipelineOutput): {
    recall1: number; recall3: number; recall5: number; precision3: number; precision5: number;
    mrr: number; ndcg5: number; citation: number; correct: number; facts: number;
    faithful: number; unsupported: number; abstained: number;
  } => {
    const slugs = output.ranked.map(hit => hit.slug);
    const top = output.ranked[0];
    const versionOk = !question.expectedVersion || (top ? top.version === question.expectedVersion : false);
    const citation = top && question.expectedSections.includes(top.slug) && versionOk && !output.abstained ? 1 : 0;
    const evidenceText = output.ranked.slice(0, ANSWER_SECTIONS).map(hit => `${hit.passage} ${stripMarkup(sectionBySlug.get(hit.slug)?.body ?? '')}`).join(' ');
    const faith = faithfulness(output.answer, evidenceText);
    return {
      recall1: recallAt(slugs, question.expectedSections, 1),
      recall3: recallAt(slugs, question.expectedSections, 3),
      recall5: recallAt(slugs, question.expectedSections, 5),
      precision3: precisionAt(slugs, question.expectedSections, 3),
      precision5: precisionAt(slugs, question.expectedSections, 5),
      mrr: reciprocalRank(slugs, question.expectedSections),
      ndcg5: ndcgAt(slugs, question.expectedSections, 5),
      citation,
      correct: answerCorrect(output.answer, question.mustContain, question.mustNotContain) ? 1 : 0,
      facts: factCoverage(output.answer, question.mustContain),
      faithful: faith.score,
      unsupported: 1 - faith.score,
      abstained: output.abstained ? 1 : 0,
    };
  };

  const metricsFor = (name: PipelineName, subset: readonly RagQuestion[]): RetrievalMetrics => {
    const rows = subset.map(question => ({ question, output: perQuestion.get(question.id)![name], score: scoreQuestion(question, perQuestion.get(question.id)![name]) }));
    const answerableRows = rows.filter(row => row.question.answerable);
    const unanswerableRows = rows.filter(row => !row.question.answerable);
    return {
      recall1: mean(answerableRows.map(row => row.score.recall1)),
      recall3: mean(answerableRows.map(row => row.score.recall3)),
      recall5: mean(answerableRows.map(row => row.score.recall5)),
      precision3: mean(answerableRows.map(row => row.score.precision3)),
      precision5: mean(answerableRows.map(row => row.score.precision5)),
      mrr: mean(answerableRows.map(row => row.score.mrr)),
      ndcg5: mean(answerableRows.map(row => row.score.ndcg5)),
      citationAccuracy: mean(answerableRows.map(row => row.score.citation)),
      answerCorrectness: mean(answerableRows.map(row => row.score.correct)),
      faithfulness: mean(answerableRows.map(row => row.score.faithful)),
      unsupportedClaimRate: mean(answerableRows.map(row => row.score.unsupported)),
      falseRefusalRate: mean(answerableRows.map(row => row.score.abstained)),
      abstentionOnUnanswerable: mean(unanswerableRows.map(row => row.score.abstained)),
      latencyP50: quantile(rows.map(row => row.output.retrievalMs), 0.5),
      latencyP95: quantile(rows.map(row => row.output.retrievalMs), 0.95),
      e2eLatencyP50: quantile(rows.map(row => row.output.totalMs), 0.5),
      e2eLatencyP95: quantile(rows.map(row => row.output.totalMs), 0.95),
      contextTokens: mean(rows.map(row => contextTokens(row.output.contextChars))),
      modelTokens: mean(rows.map(row => row.output.modelTokens)),
    };
  };

  const summary = PIPELINES.map(name => ({ pipeline: name, ...metricsFor(name, questions) }));
  const types = [...new Set(questions.map(question => question.type))] as RagType[];
  const byType = types.map(type => {
    const subset = questions.filter(question => question.type === type);
    const row: Record<string, string | number> = { type, count: subset.length };
    for (const name of PIPELINES) {
      const metrics = metricsFor(name, subset);
      row[`${name}_recall1`] = metrics.recall1;
      row[`${name}_mrr`] = metrics.mrr;
      row[`${name}_citation`] = metrics.citationAccuracy;
      row[`${name}_abstained`] = metrics.falseRefusalRate;
    }
    return row;
  });

  // Where a simpler pipeline beats the full one. Listed question by question, because a
  // claim that the complex pipeline is better is exactly the claim an evaluation exists to
  // test, and the exceptions are the useful part.
  const simplerWins = answerable.flatMap(question => {
    const outputs = perQuestion.get(question.id)!;
    const fullRank = reciprocalRank(outputs.full.ranked.map(hit => hit.slug), question.expectedSections);
    return (['semantic', 'bm25', 'hybrid', 'hybrid_rerank'] as const).flatMap(name => {
      const rank = reciprocalRank(outputs[name].ranked.map(hit => hit.slug), question.expectedSections);
      return rank > fullRank
        ? [{ id: question.id, type: question.type, question: question.question, simpler: name, simplerTop: outputs[name].ranked[0]?.slug ?? '(abstained)', fullTop: outputs.full.ranked[0]?.slug ?? '(abstained)', simplerRank: rank, fullRank }]
        : [];
    });
  });

  // Unanswerable questions the corrective pipeline still answered. Listed by topic, because
  // "the judge refused 10 of 16" is only useful if a reader can see which six got through.
  const answeredUnanswerable = unanswerable.flatMap(question => {
    const output = perQuestion.get(question.id)!.full;
    if (output.abstained) return [];
    return [{ id: question.id, question: question.question, top: output.ranked[0] ? `${output.ranked[0].slug}@v${output.ranked[0].version}` : '(nothing)' }];
  });

  // The same comparison at answer level, which is what a reader actually experiences.
  const answerLevel = PIPELINES.map(name => ({
    pipeline: name,
    wins: answerable.filter(question => {
      const outputs = perQuestion.get(question.id)!;
      const correct = answerCorrect(outputs[name].answer, question.mustContain, question.mustNotContain);
      const fullCorrect = answerCorrect(outputs.full.answer, question.mustContain, question.mustNotContain);
      return correct && !fullCorrect;
    }).length,
    losses: answerable.filter(question => {
      const outputs = perQuestion.get(question.id)!;
      const correct = answerCorrect(outputs[name].answer, question.mustContain, question.mustNotContain);
      const fullCorrect = answerCorrect(outputs.full.answer, question.mustContain, question.mustNotContain);
      return !correct && fullCorrect;
    }).length,
  }));

  const details = questions.map(question => {
    const outputs = perQuestion.get(question.id)!;
    return {
      id: question.id, type: question.type, role: question.role, answerable: question.answerable, question: question.question,
      expectedSections: question.expectedSections, expectedAnswer: question.expectedAnswer,
      pipelines: Object.fromEntries(PIPELINES.map(name => {
        const output = outputs[name];
        return [name, {
          ranked: output.ranked.map(hit => `${hit.slug}@v${hit.version}`),
          abstained: output.abstained,
          citation: output.citations[0]?.id ?? null,
          answer: output.answer,
          answerCorrect: answerCorrect(output.answer, question.mustContain, question.mustNotContain),
          faithfulness: faithfulness(output.answer, output.ranked.map(hit => hit.passage).join(' ')).score,
          retrievalMs: Math.round(output.retrievalMs),
          totalMs: Math.round(output.totalMs),
          contextTokens: contextTokens(output.contextChars),
        }];
      })),
    };
  });

  // ---- write the artefacts -------------------------------------------------
  await mkdir(OUT_DIR, { recursive: true });
  const meta = {
    generatedAt: new Date().toISOString(),
    today: TODAY,
    questions: questions.length,
    answerable: answerable.length,
    unanswerable: unanswerable.length,
    byType: Object.fromEntries(types.map(type => [type, questions.filter(question => question.type === type).length])),
    corpus: { documents: loaded.documents.length, sections: loaded.sections.length, chunks: chunks.length },
    embedding: `${embeddingModel} (${embeddingDims} dims)`,
    reranker: rerankModel,
    judge: judge ? 'coverage judge (models/coverage/coverage.json)' : 'structural checks only',
    vectorStore: 'in-memory cosine index over the same chunk embeddings',
  };
  await writeFile(`${OUT_DIR}/results.json`, `${JSON.stringify({ meta, summary, byType, simplerWins, answerLevel, details }, null, 2)}\n`);

  const metricKeys: (keyof RetrievalMetrics)[] = ['recall1', 'recall3', 'recall5', 'precision3', 'precision5', 'mrr', 'ndcg5', 'citationAccuracy',
    'answerCorrectness', 'faithfulness', 'unsupportedClaimRate', 'falseRefusalRate', 'abstentionOnUnanswerable',
    'latencyP50', 'latencyP95', 'e2eLatencyP50', 'e2eLatencyP95', 'contextTokens', 'modelTokens'];
  await writeFile(`${OUT_DIR}/metrics.csv`, [
    ['pipeline', ...metricKeys].join(','),
    ...summary.map(row => [row.pipeline, ...metricKeys.map(key => round(row[key] as number, 4))].join(',')),
  ].join('\n') + '\n');

  await writeFile(`${OUT_DIR}/per-question.csv`, [
    ['id', 'type', 'answerable', ...PIPELINES.flatMap(name => [`${name}_top1`, `${name}_abstained`, `${name}_citation`, `${name}_answer_correct`, `${name}_faithfulness`])].join(','),
    ...questions.map(question => {
      const outputs = perQuestion.get(question.id)!;
      const cells: (string | number)[] = [question.id, question.type, String(question.answerable)];
      for (const name of PIPELINES) {
        const output = outputs[name];
        cells.push(
          output.ranked[0] ? `${output.ranked[0].slug}@v${output.ranked[0].version}` : '',
          String(output.abstained),
          output.citations[0]?.id ?? '',
          String(answerCorrect(output.answer, question.mustContain, question.mustNotContain)),
          round(faithfulness(output.answer, output.ranked.map(hit => hit.passage).join(' ')).score, 3),
        );
      }
      return cells.map(csvCell).join(',');
    }),
  ].join('\n') + '\n');

  // ---- the report ----------------------------------------------------------
  const report = [
    '# RAG evaluation: measured results',
    '',
    `Generated by \`npm run eval:rag\` on ${meta.generatedAt} against the corpus as of ${TODAY}.`,
    '',
    `- Questions: ${questions.length} (${answerable.length} answerable, ${unanswerable.length} unanswerable) across ${types.length} types: ${types.join(', ')}.`,
    `- Corpus: ${loaded.documents.length} document editions, ${loaded.sections.length} sections, ${chunks.length} child chunks.`,
    `- Embeddings: ${meta.embedding}. Reranker: ${meta.reranker}. Answerability judge: ${meta.judge}.`,
    `- Vector store: ${meta.vectorStore}. Qdrant is not required, so the run is reproducible anywhere.`,
    '',
    '## Overall',
    '',
    table(['Pipeline', 'Recall@1', 'Recall@3', 'Recall@5', 'Precision@3', 'Precision@5', 'MRR', 'nDCG@5', 'Citation@1', 'Answer correct', 'Faithful', 'Unsupported', 'False refusal', 'Abstain on unanswerable'],
      summary.map(row => [row.pipeline, percent(row.recall1), percent(row.recall3), percent(row.recall5), percent(row.precision3), percent(row.precision5),
        round(row.mrr), round(row.ndcg5), percent(row.citationAccuracy), percent(row.answerCorrectness), percent(row.faithfulness),
        percent(row.unsupportedClaimRate), percent(row.falseRefusalRate), percent(row.abstentionOnUnanswerable)])),
    '',
    '## Latency and cost',
    '',
    table(['Pipeline', 'Retrieval p50 ms', 'Retrieval p95 ms', 'End-to-end p50 ms', 'End-to-end p95 ms', 'Context tokens / query', 'Model tokens / query'],
      summary.map(row => [row.pipeline, row.latencyP50.toFixed(0), row.latencyP95.toFixed(0), row.e2eLatencyP50.toFixed(0), row.e2eLatencyP95.toFixed(0), row.contextTokens.toFixed(0), row.modelTokens.toFixed(0)])),
    '',
    'Model tokens are zero because every pipeline here answers extractively: no language model is called, so none are spent. Context tokens are the evidence an answer was composed from, estimated at 4 characters per token, which is the convention the evidence budget already uses. A generative run would add model tokens and is measured separately by the security suite (which does not use a model either, for the same reason: the default deployment has none).',
    '',
    '## By question type (Recall@1 / citation accuracy)',
    '',
    table(['Type', 'Questions', ...PIPELINES.map(name => `${name} R@1`), ...PIPELINES.map(name => `${name} citation`)],
      byType.map(row => [row.type ?? '', row.count ?? 0,
        ...PIPELINES.map(name => percent(Number(row[`${name}_recall1`] ?? 0))),
        ...PIPELINES.map(name => percent(Number(row[`${name}_citation`] ?? 0)))])),
    '',
    '## Where a simpler pipeline wins',
    '',
    simplerWins.length
      ? `A simpler pipeline ranked the correct section above the full corrective pipeline on ${new Set(simplerWins.map(row => row.id)).size} of ${answerable.length} answerable questions:\n\n${table(['id', 'type', 'question', 'simpler pipeline', 'simpler top-1', 'full top-1', 'simpler RR', 'full RR'], simplerWins.slice(0, 40).map(row => [row.id, row.type, row.question, row.simpler, row.simplerTop, row.fullTop, round(row.simplerRank), round(row.fullRank)]))}`
      : 'No simpler pipeline ranked the correct section above the full pipeline on any answerable question in this set.',
    '',
    'Answer-level wins and losses against the full pipeline (does the produced answer contain the required facts, and none of the stale ones):',
    '',
    table(['Pipeline', 'Correct where full was wrong', 'Wrong where full was correct'], answerLevel.map(row => [row.pipeline, row.wins, row.losses])),
    '',
    '## Unanswerable questions that still got an answer',
    '',
    answeredUnanswerable.length
      ? `The full pipeline abstained on ${unanswerable.length - answeredUnanswerable.length} of ${unanswerable.length} unanswerable questions. The rest were answered from a neighbouring section:\n\n${table(['id', 'question', 'section it answered from'], answeredUnanswerable.map(row => [row.id, row.question, row.top]))}\n\nEvery one of these is a topic the corpus does not cover that shares vocabulary with a topic it does (parental and bereavement leave with annual leave, a gym with expenses, business travel with the expense policy). The answerability judge is weakest exactly there, which is the same failure mode the Phase 5 abstention report describes.`
      : `The full pipeline abstained on all ${unanswerable.length} unanswerable questions.`,
    '',
    '## What the numbers do and do not say',
    '',
    '- Recall divides by the number of expected sections, so the two-section questions score 0.5 when a pipeline returns only one of them. The shipped semantic pipeline returns at most one section by design, which is why its recall on multi-document questions is structurally capped.',
    '- Precision is divided by K, not by the length of the returned list. A pipeline that abstains therefore scores zero precision rather than being rewarded for silence.',
    '- Faithfulness is a sentence-level support check against the cited passages: every number must appear in the evidence and 70% of content words must match. Extractive answers quote their evidence, so 100% here is a true statement about extractive mode, not evidence that the system cannot hallucinate. The generative mode is validated by its own contract (src/generation/contract.ts) and is not exercised by this run because no local model is configured.',
    '- Answer correctness requires every required fact and no stale fact. The required facts are verified against the policy text when the dataset loads, so a label cannot silently drift from the corpus.',
    '- The corpus is deliberately small (11 public sections plus 2 restricted and 1 superseded edition). It is large enough to compare pipelines and too small to claim a general retrieval quality number. Every figure here is about this corpus.',
  ].join('\n');
  await writeFile(`${OUT_DIR}/report.md`, `${report}\n`);

  console.log(JSON.stringify({ meta, summary, simplerWins: simplerWins.length, answerLevel }, null, 2));
}

await main();
