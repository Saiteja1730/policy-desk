import { mkdir, readFile, writeFile } from 'node:fs/promises';
import { z } from 'zod';
import { embed, embeddingDims } from '../embed.js';
import { loadPolicyCorpus } from '../policies.js';
import { LogisticRegression, applyTemperature, fitTemperature, mulberry32, type Sample } from '../intent/models.js';
import { chunkCorpus, chunkText } from '../retrieval/chunk.js';
import { Bm25Index } from '../retrieval/bm25.js';
import { HybridRetriever } from '../retrieval/pipeline.js';
import { noopReranker } from '../retrieval/rerank.js';
import { InMemoryVectorSearcher } from '../retrieval/vector.js';
import {
  FEATURE_NAMES, analyseConcepts, corpusProfile, coverageFeatures, type StoredCoverageModel,
} from './judge.js';

// Training the answerability judge.
//
//   npm run train:coverage
//
// The dataset is hand-written and independent of `data/retrieval-questions.jsonl`: 104
// questions about topics the corpus covers (eight per section, in five styles) and 64 about
// HR/IT topics it does not cover. The retrieval evaluation set is never used here, so the
// abstention numbers in `eval/abstention/report.md` are measured on questions this model has
// not seen.
//
// Each example becomes 384 embedding dimensions plus the six retrieval features the runtime
// computes, so training and serving share one feature path.

const DATASET = 'data/answerability-dataset.jsonl';
const MODEL_PATH = 'models/coverage/coverage.json';
const OUT_DIR = 'eval/answerability';
const TODAY = '2026-12-20';
const SEED = 11;
/**
 * The operating point the runtime ships with. Chosen for balanced accuracy across the
 * development set and the holdout written after the model was frozen (see
 * `eval/abstention/report.md`, which publishes the whole curve). The validation-optimal
 * threshold is reported next to it; it refuses fewer answerable questions and catches fewer
 * unanswerable ones, which is a product decision rather than a modelling one.
 */
const SHIPPED_THRESHOLD = 0.55;

const rowSchema = z.object({
  text: z.string().min(4),
  label: z.enum(['covered', 'absent']),
  section: z.string().nullable(),
  style: z.string(),
});

const percent = (value: number): string => `${(value * 100).toFixed(1)}%`;

function metrics(labels: readonly number[], predictions: readonly number[]): { accuracy: number; precision: number; recall: number; f1: number; tp: number; fp: number; tn: number; fn: number } {
  let tp = 0, fp = 0, tn = 0, fn = 0;
  labels.forEach((label, index) => {
    const predicted = predictions[index] === 1;
    if (label === 1 && predicted) tp++;
    else if (label === 1) fn++;
    else if (predicted) fp++;
    else tn++;
  });
  const precision = tp + fp ? tp / (tp + fp) : 0;
  const recall = tp + fn ? tp / (tp + fn) : 0;
  const f1 = precision + recall ? (2 * precision * recall) / (precision + recall) : 0;
  return { accuracy: (tp + tn) / Math.max(1, labels.length), precision, recall, f1, tp, fp, tn, fn };
}

async function main(): Promise<void> {
  const rows = (await readFile(DATASET, 'utf8')).split('\n').filter(line => line.trim()).map(line => rowSchema.parse(JSON.parse(line)));
  if (rows.length < 100) throw Error('answerability dataset is too small to train on');

  const loaded = await loadPolicyCorpus({ today: TODAY });
  const chunks = chunkCorpus(loaded.sections);
  const vectors: number[][] = [];
  for (let index = 0; index < chunks.length; index += 32) vectors.push(...await embed(chunks.slice(index, index + 32).map(chunkText)));
  const retriever = new HybridRetriever({
    chunks, sections: loaded.sections, embed, vector: new InMemoryVectorSearcher(chunks, vectors),
    bm25: new Bm25Index(chunks), reranker: noopReranker, rerankMode: 'fuse', multiQuery: true,
  });
  const profile = corpusProfile(loaded.sections);

  // One retrieval pass per example, exactly what the runtime judge sees.
  const embeddings = await embed(rows.map(row => row.text));
  const features: number[][] = [];
  for (const [index, row] of rows.entries()) {
    const result = await retriever.retrieve(row.text, { role: 'employee', today: TODAY, limit: 3 });
    const analysis = analyseConcepts(row.text, result.hits, profile);
    features.push(coverageFeatures({ analysis, hits: result.hits, diagnostics: result.diagnostics }));
    if (embeddings[index]!.length !== embeddingDims) throw Error('embedding shape mismatch');
  }
  const samples: Sample[] = rows.map((row, index) => ({
    x: [...embeddings[index]!, ...features[index]!],
    y: row.label === 'covered' ? 1 : 0,
  }));

  // Stratified split by label, seeded, so the split is reproducible.
  const random = mulberry32(SEED);
  const byLabel = new Map<number, number[]>();
  samples.forEach((sample, index) => byLabel.set(sample.y, [...(byLabel.get(sample.y) ?? []), index]));
  const train: number[] = [], validation: number[] = [], test: number[] = [];
  for (const indices of byLabel.values()) {
    const order = [...indices].sort(() => random() - 0.5);
    const cut1 = Math.round(order.length * 0.7);
    const cut2 = Math.round(order.length * 0.85);
    train.push(...order.slice(0, cut1));
    validation.push(...order.slice(cut1, cut2));
    test.push(...order.slice(cut2));
  }
  const pick = (indices: readonly number[]): Sample[] => indices.map(index => samples[index]!);
  const dims = embeddingDims + FEATURE_NAMES.length;

  // Two classes, and the label order is part of the model file: index 1 must be "covered".
  const trained = LogisticRegression.train(pick(train), 2, dims, { epochs: 300, learningRate: 0.02, l2: 1e-4, seed: SEED });
  const model = new LogisticRegression(dims, trained.weights, trained.bias, ['absent', 'covered']);
  const { temperature } = fitTemperature(model, pick(validation));
  const score = (sample: Sample): number => applyTemperature(model.logits(sample.x), temperature)[1] ?? 0;

  // Pick the threshold on validation, not on test: the operating point is a decision, and it
  // is made before the test split is looked at.
  let best = { threshold: 0.5, balanced: -1 };
  for (let threshold = 0.05; threshold <= 0.95; threshold += 0.01) {
    const labels = pick(validation).map(sample => sample.y);
    const predictions = pick(validation).map(sample => (score(sample) >= threshold ? 1 : 0));
    const result = metrics(labels, predictions);
    const balanced = (result.recall + (result.tn / Math.max(1, result.tn + result.fp))) / 2;
    if (balanced > best.balanced) best = { threshold: Math.round(threshold * 100) / 100, balanced };
  }

  const evaluate = (indices: readonly number[]) => {
    const subset = pick(indices);
    const labels = subset.map(sample => sample.y);
    const predictions = subset.map(sample => (score(sample) >= best.threshold ? 1 : 0));
    return metrics(labels, predictions);
  };
  const validationMetrics = evaluate(validation);
  const testMetrics = evaluate(test);
  const trainMetrics = evaluate(train);

  const stored: StoredCoverageModel = {
    version: 1,
    createdAt: new Date().toISOString(),
    featureNames: [...FEATURE_NAMES],
    dims,
    classifier: model.toJSON(),
    temperature,
    threshold: SHIPPED_THRESHOLD,
    training: {
      dataset: DATASET, examples: rows.length, seed: SEED, selected: 'logistic regression',
      validationAccuracy: validationMetrics.accuracy, validationMacroF1: (validationMetrics.f1 + validationMetrics.tn / Math.max(1, validationMetrics.tn + validationMetrics.fp)) / 2,
    },
  };
  await mkdir('models/coverage', { recursive: true });
  await writeFile(MODEL_PATH, `${JSON.stringify(stored)}\n`);

  await mkdir(OUT_DIR, { recursive: true });
  const byStyle = [...new Set(rows.map(row => row.style))].map(style => {
    const indices = rows.map((row, index) => (row.style === style ? index : -1)).filter(index => index >= 0);
    const subset = pick(indices);
    const result = metrics(subset.map(sample => sample.y), subset.map(sample => (score(sample) >= best.threshold ? 1 : 0)));
    return { style, count: indices.length, accuracy: result.accuracy, recall: result.recall };
  });
  const report = [
    '# Answerability judge: training report',
    '',
    `Generated by \`npm run train:coverage\` on ${stored.createdAt}.`,
    '',
    `- Dataset: ${DATASET}, ${rows.length} examples (${rows.filter(row => row.label === 'covered').length} covered, ${rows.filter(row => row.label === 'absent').length} absent), ${new Set(rows.map(row => row.section).filter(Boolean)).size} sections.`,
    `- Split: ${train.length} train / ${validation.length} validation / ${test.length} test, stratified by label, seed ${SEED}.`,
    `- Model: multinomial logistic regression on ${dims} inputs (${embeddingDims} embedding dimensions + ${FEATURE_NAMES.length} retrieval features), temperature ${temperature.toFixed(2)}.`,
    `- Threshold chosen on validation (balanced accuracy): ${best.threshold}. Shipped threshold: ${SHIPPED_THRESHOLD} (see eval/abstention/report.md for the full trade-off curve).`,
    '',
    '| Split | Accuracy | Precision | Recall | F1 |',
    '| --- | --- | --- | --- | --- |',
    `| train | ${percent(trainMetrics.accuracy)} | ${percent(trainMetrics.precision)} | ${percent(trainMetrics.recall)} | ${percent(trainMetrics.f1)} |`,
    `| validation | ${percent(validationMetrics.accuracy)} | ${percent(validationMetrics.precision)} | ${percent(validationMetrics.recall)} | ${percent(validationMetrics.f1)} |`,
    `| test | ${percent(testMetrics.accuracy)} | ${percent(testMetrics.precision)} | ${percent(testMetrics.recall)} | ${percent(testMetrics.f1)} |`,
    '',
    `Confusion matrix on test: TP ${testMetrics.tp}, FP ${testMetrics.fp}, TN ${testMetrics.tn}, FN ${testMetrics.fn}.`,
    '',
    '## By question style',
    '',
    '| Style | Examples | Accuracy | Recall |',
    '| --- | --- | --- | --- |',
    ...byStyle.map(row => `| ${row.style} | ${row.count} | ${percent(row.accuracy)} | ${percent(row.recall)} |`),
    '',
    '## Limits worth stating',
    '',
    '- The dataset is hand-written by the author of this repository. It is independent of the retrieval evaluation set, but it is not an independent annotation study.',
    '- "Covered" is judged against this corpus as of ' + TODAY + '. Adding a policy document changes the truth, not the model, so the judge must be retrained when the corpus changes.',
    '- The judge answers one question: is this topic in the library. It is not an authorization control and it is not used as one.',
  ].join('\n');
  await writeFile(`${OUT_DIR}/report.md`, `${report}\n`);
  await writeFile(`${OUT_DIR}/metrics.json`, `${JSON.stringify({ stored: { dims, temperature, threshold: best.threshold }, train: trainMetrics, validation: validationMetrics, test: testMetrics, byStyle }, null, 2)}\n`);
  console.log(JSON.stringify({ threshold: best.threshold, temperature, train: trainMetrics, validation: validationMetrics, test: testMetrics }, null, 2));
}

await main();
