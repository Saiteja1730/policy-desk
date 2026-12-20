import type { Intent } from './labels.js';
import { INTENTS } from './labels.js';

// Classification metrics, computed the same way for every model and for the keyword
// baseline, so the comparison in the report is like for like.

export type PerClass = { precision: number; recall: number; f1: number; support: number };
export type Metrics = {
  count: number;
  accuracy: number;
  macroF1: number;
  weightedF1: number;
  perClass: Record<string, PerClass>;
  confusion: number[][];
  labels: readonly string[];
};

const divide = (numerator: number, denominator: number): number => (denominator === 0 ? 0 : numerator / denominator);
const round = (value: number): number => Math.round(value * 10_000) / 10_000;

export function computeMetrics(pairs: readonly { expected: string; predicted: string }[], labels: readonly string[] = INTENTS): Metrics {
  const index = new Map(labels.map((label, position) => [label, position]));
  const confusion = labels.map(() => labels.map(() => 0));
  let correct = 0;
  for (const pair of pairs) {
    const expected = index.get(pair.expected);
    const predicted = index.get(pair.predicted);
    if (expected === undefined || predicted === undefined) continue;
    const row = confusion[expected]!;
    row[predicted] = (row[predicted] ?? 0) + 1;
    if (expected === predicted) correct += 1;
  }
  const perClass: Record<string, PerClass> = {};
  labels.forEach((label, position) => {
    const truePositive = confusion[position]![position]!;
    const predictedTotal = confusion.reduce((sum, row) => sum + (row[position] ?? 0), 0);
    const actualTotal = confusion[position]!.reduce((sum, value) => sum + value, 0);
    const precision = divide(truePositive, predictedTotal);
    const recall = divide(truePositive, actualTotal);
    perClass[label] = {
      precision: round(precision), recall: round(recall),
      f1: round(divide(2 * precision * recall, precision + recall)), support: actualTotal,
    };
  });
  const supported = labels.filter(label => perClass[label]!.support > 0);
  const total = pairs.length || 1;
  const macroF1 = divide(supported.reduce((sum, label) => sum + perClass[label]!.f1, 0), supported.length || 1);
  const weightedF1 = labels.reduce((sum, label) => sum + perClass[label]!.f1 * perClass[label]!.support, 0) / total;
  return {
    count: pairs.length, accuracy: round(divide(correct, pairs.length)),
    macroF1: round(macroF1), weightedF1: round(weightedF1),
    perClass, confusion, labels,
  };
}

/** Probability calibration bins: does a 0.8-confidence prediction actually hit 80% of the time? */
export type CalibrationBin = { lower: number; upper: number; count: number; accuracy: number; meanConfidence: number };

export function calibrationBins(pairs: readonly { expected: string; predicted: string; confidence: number }[], edges = [0, 0.5, 0.7, 0.85, 0.95, 1.0001]): CalibrationBin[] {
  const bins: CalibrationBin[] = [];
  for (let i = 0; i < edges.length - 1; i++) {
    const lower = edges[i]!;
    const upper = edges[i + 1]!;
    const inBin = pairs.filter(pair => pair.confidence >= lower && pair.confidence < upper);
    bins.push({
      lower, upper: Math.min(upper, 1), count: inBin.length,
      accuracy: round(divide(inBin.filter(pair => pair.expected === pair.predicted).length, inBin.length)),
      meanConfidence: round(divide(inBin.reduce((sum, pair) => sum + pair.confidence, 0), inBin.length)),
    });
  }
  return bins;
}

export type IntentPrediction = { intent: Intent; confidence: number; scores: number[] };
