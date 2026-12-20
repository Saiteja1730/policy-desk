import { mkdir, writeFile } from 'node:fs/promises';
import { embed } from '../embed.js';
import { keywordBaseline } from './baseline.js';
import { classBalance, loadDataset, stratifiedSplit } from './dataset.js';
import { INTENTS, type Intent, type IntentExample } from './labels.js';
import { calibrationBins, computeMetrics, type Metrics } from './metrics.js';
import {
  GradientBoosting, LogisticRegression, RandomForest, applyTemperature, argmax, fitTemperature,
  type Classifier, type Sample,
} from './models.js';
import { DEFAULT_THRESHOLDS, type StoredIntentModel } from './router.js';

// Reproducible training, validation and test run for the intent classifier.
//
//   npm run train:intent
//
// Everything is fixed by the seed in this file: the train/validation/test split, the
// logistic regression initialisation, the forest bootstrap and the boosting subsampling.
// Running it twice on the same dataset produces the same weights and the same numbers.
//
// The model is selected on validation macro-F1, its temperature is fitted on validation,
// and the test split is touched exactly once - at the end - so the reported test numbers
// are not the result of picking whichever run looked best.

const DATASET = 'data/intent-dataset.jsonl';
const MODEL_PATH = 'models/intent/classifier.json';
const EVAL_DIR = 'eval/intent';
const SEED = 20261220;

const embedAll = async (texts: string[]): Promise<number[][]> => {
  const vectors: number[][] = [];
  for (let index = 0; index < texts.length; index += 32) {
    vectors.push(...await embed(texts.slice(index, index + 32)));
  }
  return vectors;
};

const toSamples = (examples: readonly IntentExample[], vectors: readonly number[][]): Sample[] =>
  examples.map((example, index) => ({ x: vectors[index]!, y: INTENTS.indexOf(example.intent) }));

const predictions = (model: Classifier, temperature: number, samples: readonly Sample[]) =>
  samples.map(sample => {
    const probabilities = applyTemperature(model.logits(sample.x), temperature);
    const index = argmax(probabilities);
    return { expected: INTENTS[sample.y]!, predicted: INTENTS[index]!, confidence: probabilities[index]! };
  });

const metricsFor = (model: Classifier, temperature: number, samples: readonly Sample[]): Metrics =>
  computeMetrics(predictions(model, temperature, samples).map(({ expected, predicted }) => ({ expected, predicted })));

const percent = (value: number): string => `${(value * 100).toFixed(1)}%`;

const table = (header: string[], rows: (string | number)[][]): string =>
  [`| ${header.join(' | ')} |`, `| ${header.map(() => '---').join(' | ')} |`, ...rows.map(row => `| ${row.join(' | ')} |`)].join('\n');

const csv = (header: string[], rows: (string | number)[][]): string =>
  [header.join(','), ...rows.map(row => row.map(value => (typeof value === 'string' && value.includes(',') ? `"${value}"` : String(value))).join(','))].join('\n');

async function main(): Promise<void> {
  const examples = await loadDataset(DATASET);
  const split = stratifiedSplit(examples, { seed: SEED });
  const balance = classBalance(examples);

  // Embed once: the same vectors are reused by every model, so the comparison is about the
  // classifiers and not about which one happened to see different features.
  const allVectors = await embedAll(examples.map(example => example.text));
  const vectorOf = new Map(examples.map((example, index) => [example.text, allVectors[index]!]));
  const samplesFor = (subset: readonly IntentExample[]): Sample[] => toSamples(subset, subset.map(example => vectorOf.get(example.text)!));

  const trainSamples = samplesFor(split.train);
  const validationSamples = samplesFor(split.validation);
  const testSamples = samplesFor(split.test);
  const dims = allVectors[0]?.length ?? 0;
  if (!dims) throw Error('embedding model returned no vectors');

  console.log(`dataset ${examples.length} examples, ${dims} dims; train ${split.train.length}, validation ${split.validation.length}, test ${split.test.length}`);

  // Train the three candidates. Timings are printed because they are part of the story:
  // a 5-point accuracy gain that costs ten minutes of training is a different proposition.
  const candidates: { name: string; model: Classifier; trainMs: number }[] = [];
  let started = performance.now();
  const logistic = LogisticRegression.train(trainSamples, INTENTS.length, dims, { epochs: 240, learningRate: 0.01, seed: SEED });
  candidates.push({ name: 'logistic-regression', model: logistic, trainMs: performance.now() - started });

  started = performance.now();
  const forest = RandomForest.train(trainSamples, INTENTS.length, dims, { trees: 60, maxDepth: 8, seed: SEED });
  candidates.push({ name: 'random-forest', model: forest, trainMs: performance.now() - started });

  started = performance.now();
  const boosted = GradientBoosting.train(trainSamples, INTENTS.length, dims, { rounds: 40, depth: 3, learningRate: 0.15, seed: SEED });
  candidates.push({ name: 'gradient-boosting', model: boosted, trainMs: performance.now() - started });

  // Select on validation only.
  const validation = candidates.map(candidate => ({
    ...candidate,
    temperature: 1,
    metrics: metricsFor(candidate.model, 1, validationSamples),
  }));
  validation.sort((a, b) => b.metrics.macroF1 - a.metrics.macroF1 || b.metrics.accuracy - a.metrics.accuracy);
  const selected = validation[0]!;
  const calibration = fitTemperature(selected.model, validationSamples);
  const selectedTemperature = calibration.temperature;

  // The test split is evaluated once, after everything above is fixed.
  const testMetrics = metricsFor(selected.model, selectedTemperature, testSamples);
  const testPredictions = predictions(selected.model, selectedTemperature, testSamples);
  const bins = calibrationBins(testPredictions);

  // The baseline the project shipped with, on the same test questions.
  const baselinePredictions = split.test.map(example => ({ expected: example.intent, predicted: keywordBaseline(example.text).intent, confidence: keywordBaseline(example.text).confidence }));
  const baselineMetrics = computeMetrics(baselinePredictions.map(({ expected, predicted }) => ({ expected, predicted })));

  // The comparison the baseline was actually designed for: can the question be served at
  // all, versus should it be refused or is it off-topic. This is the fair fight.
  const serviceIntents = new Set<Intent>(['hr_policy', 'it_policy', 'personal_leave', 'payroll', 'it_ticket_request', 'leave_application']);
  const binary = (pairs: readonly { expected: string; predicted: string }[]) => {
    const toInScope = (intent: string) => (serviceIntents.has(intent as Intent) ? 'in_scope' : 'out_of_scope');
    const counts = { truePositive: 0, falsePositive: 0, trueNegative: 0, falseNegative: 0 };
    for (const pair of pairs) {
      const expected = toInScope(pair.expected);
      const predicted = toInScope(pair.predicted);
      if (expected === 'in_scope' && predicted === 'in_scope') counts.truePositive += 1;
      else if (expected === 'in_scope') counts.falseNegative += 1;
      else if (predicted === 'in_scope') counts.falsePositive += 1;
      else counts.trueNegative += 1;
    }
    const total = pairs.length || 1;
    const precision = counts.truePositive / (counts.truePositive + counts.falsePositive || 1);
    const recall = counts.truePositive / (counts.truePositive + counts.falseNegative || 1);
    return {
      ...counts, accuracy: (counts.truePositive + counts.trueNegative) / total,
      precision, recall, f1: (2 * precision * recall) / (precision + recall || 1),
    };
  };
  const modelBinary = binary(testPredictions.map(({ expected, predicted }) => ({ expected, predicted })));
  const baselineBinary = binary(baselinePredictions);

  // Confidence routing behaviour on the test split: how often would the router clarify, and
  // what happens to the answers it does route.
  const routed = testPredictions.filter(prediction => prediction.confidence >= DEFAULT_THRESHOLDS.clarifyBelow);
  const clarified = testPredictions.filter(prediction => prediction.confidence < DEFAULT_THRESHOLDS.clarifyBelow);
  const routedAccuracy = routed.filter(prediction => prediction.expected === prediction.predicted).length / (routed.length || 1);

  const stored: StoredIntentModel = {
    version: 1,
    createdAt: new Date().toISOString(),
    model: selected.model.kind === 'logistic'
      ? (selected.model as LogisticRegression).toJSON()
      : selected.model.kind === 'forest'
        ? (selected.model as RandomForest).toJSON()
        : (selected.model as GradientBoosting).toJSON(),
    temperature: selectedTemperature,
    thresholds: DEFAULT_THRESHOLDS,
    training: { dataset: DATASET, examples: examples.length, seed: SEED, selected: selected.name },
  };

  await mkdir('models/intent', { recursive: true });
  await mkdir(EVAL_DIR, { recursive: true });
  await writeFile(MODEL_PATH, `${JSON.stringify(stored)}\n`);
  await writeFile(`${EVAL_DIR}/metrics.json`, `${JSON.stringify({
    dataset: { path: DATASET, examples: examples.length, balance, split: { train: split.train.length, validation: split.validation.length, test: split.test.length } },
    candidates: validation.map(candidate => ({ name: candidate.name, trainMs: Math.round(candidate.trainMs), validation: candidate.metrics })),
    selected: { name: selected.name, temperature: selectedTemperature, validationNll: calibration.nll },
    test: testMetrics,
    baseline: baselineMetrics,
    binary: { model: modelBinary, baseline: baselineBinary },
    calibration: bins,
    routing: { clarifyBelow: DEFAULT_THRESHOLDS.clarifyBelow, routed: routed.length, clarified: clarified.length, routedAccuracy },
  }, null, 2)}\n`);

  await writeFile(`${EVAL_DIR}/confusion-matrix.csv`, `${csv(['expected\\predicted', ...INTENTS], testMetrics.confusion.map((row, index) => [INTENTS[index]!, ...row]))}\n`);
  await writeFile(`${EVAL_DIR}/per-intent.csv`, `${csv(['intent', 'precision', 'recall', 'f1', 'support'],
    INTENTS.map(intent => [intent, testMetrics.perClass[intent]!.precision, testMetrics.perClass[intent]!.recall, testMetrics.perClass[intent]!.f1, testMetrics.perClass[intent]!.support]))}\n`);

  const report = [
    '# Intent classifier: measured results',
    '',
    `Generated by \`npm run train:intent\` on ${stored.createdAt}. Dataset \`${DATASET}\`: ${examples.length} labelled questions, seed ${SEED}.`,
    `Split: ${split.train.length} train / ${split.validation.length} validation / ${split.test.length} test, stratified per intent.`,
    '',
    '## Models compared (validation, before calibration)',
    '',
    table(['Model', 'Validation accuracy', 'Validation macro F1', 'Train time (ms)'],
      validation.map(candidate => [candidate.name, percent(candidate.metrics.accuracy), percent(candidate.metrics.macroF1), Math.round(candidate.trainMs)])),
    '',
    `Selected on validation macro-F1: **${selected.name}**, temperature ${selectedTemperature} fitted on validation.`,
    '',
    '## Test results',
    '',
    table(['Model', 'Accuracy', 'Macro F1', 'Weighted F1'],
      [['keyword baseline (shipped routing)', percent(baselineMetrics.accuracy), percent(baselineMetrics.macroF1), percent(baselineMetrics.weightedF1)],
        [`${selected.name} (selected)`, percent(testMetrics.accuracy), percent(testMetrics.macroF1), percent(testMetrics.weightedF1)]]),
    '',
    '### Per-intent performance (selected model)',
    '',
    table(['Intent', 'Precision', 'Recall', 'F1', 'Support'],
      INTENTS.map(intent => {
        const row = testMetrics.perClass[intent]!;
        return [intent, percent(row.precision), percent(row.recall), percent(row.f1), row.support];
      })),
    '',
    '### Confusion matrix (selected model, rows = expected)',
    '',
    table(['expected \\ predicted', ...INTENTS.map(intent => intent.replaceAll('_', ' '))],
      testMetrics.confusion.map((row, index) => [INTENTS[index]!.replaceAll('_', ' '), ...row])),
    '',
    '### The comparison the old routing was designed for',
    '',
    'The keyword router was never built to separate nine intents; it was built to decide "is this an HR/IT question at all". On that binary question it is a fair comparison.',
    '',
    table(['Approach', 'Accuracy', 'Precision', 'Recall', 'F1'],
      [['keyword baseline', percent(baselineBinary.accuracy), percent(baselineBinary.precision), percent(baselineBinary.recall), percent(baselineBinary.f1)],
        [selected.name, percent(modelBinary.accuracy), percent(modelBinary.precision), percent(modelBinary.recall), percent(modelBinary.f1)]]),
    '',
    '## Confidence calibration (selected model, test split)',
    '',
    table(['Confidence band', 'Count', 'Accuracy', 'Mean confidence'],
      bins.map(bin => [`${bin.lower.toFixed(2)}-${bin.upper.toFixed(2)}`, bin.count, percent(bin.accuracy), percent(bin.meanConfidence)])),
    '',
    `With the routing threshold at ${DEFAULT_THRESHOLDS.clarifyBelow}, ${routed.length} of ${testPredictions.length} test questions would be routed directly and ${clarified.length} would get a clarification question. Of those routed directly, ${percent(routedAccuracy)} were labelled correctly.`,
    '',
    '## What this does and does not prove',
    '',
    '- The dataset is authored for this repository, not sampled from real traffic. It covers direct, paraphrased, ambiguous, keyword-free, unsupported and adversarial questions, but it is a few hundred examples, so a percentage point or two is noise.',
    '- The labels are single-annotator. Ambiguous questions (for example "I need time off") have a defensible second answer; the label rules are in `src/intent/labels.ts` and the ambiguous examples are marked `ambiguous` in the dataset so a reviewer can check them separately.',
    '- Sentence embeddings come from all-MiniLM-L6-v2, the same model the retrieval pipeline uses. A larger embedding model would likely raise accuracy; it would also raise the memory and CPU cost, which this project refuses to hide.',
    '- XGBoost is not used. Gradient boosting of the same family is implemented directly in `src/intent/models.ts` so the comparison needs no native dependency; it is not a claim to reproduce XGBoost tuning.',
    '- **This classifier is not an authorization boundary.** See `src/intent/router.ts`. It chooses a handler; every handler enforces its own authorization.',
  ].join('\n');
  await writeFile(`${EVAL_DIR}/report.md`, `${report}\n`);

  console.log(`selected ${selected.name} (temperature ${selectedTemperature})`);
  console.log(`test accuracy ${percent(testMetrics.accuracy)}, macro F1 ${percent(testMetrics.macroF1)}; baseline accuracy ${percent(baselineMetrics.accuracy)}, macro F1 ${percent(baselineMetrics.macroF1)}`);
  console.log(`wrote ${MODEL_PATH}, ${EVAL_DIR}/metrics.json, ${EVAL_DIR}/report.md`);
}

await main();
