import { readFile } from 'node:fs/promises';
import { z } from 'zod';
import { INTENTS, STYLES, type IntentExample } from './labels.js';

// Dataset loading and the reproducible split.
//
// The split is stratified per intent and seeded, so every intent appears in the training,
// validation and test sets in the same proportion on every run. Without that, a rare class
// can vanish from the test set and the reported per-class recall becomes a fiction.

const exampleSchema = z.object({
  text: z.string().min(2).max(400),
  intent: z.enum(INTENTS),
  style: z.enum(STYLES),
}).strict();

export async function loadDataset(path = 'data/intent-dataset.jsonl'): Promise<IntentExample[]> {
  const raw = await readFile(path, 'utf8');
  const examples: IntentExample[] = [];
  const seen = new Set<string>();
  raw.split('\n').forEach((line, index) => {
    const trimmed = line.trim();
    if (!trimmed) return;
    let parsed: unknown;
    try { parsed = JSON.parse(trimmed); } catch { throw Error(`${path}:${index + 1} is not valid JSON`); }
    const example = exampleSchema.parse(parsed);
    const key = example.text.toLowerCase();
    if (seen.has(key)) throw Error(`${path}:${index + 1} duplicates "${example.text}"`);
    seen.add(key);
    examples.push(example);
  });
  if (examples.length < 50) throw Error(`${path} has only ${examples.length} examples`);
  return examples;
}

export type Split = { train: IntentExample[]; validation: IntentExample[]; test: IntentExample[] };

export function stratifiedSplit(examples: readonly IntentExample[], options: { seed?: number; validation?: number; test?: number } = {}): Split {
  const seed = options.seed ?? 20261220;
  const validationShare = options.validation ?? 0.15;
  const testShare = options.test ?? 0.15;
  // mulberry32, same generator the models use, so the split is reproducible without a dependency.
  let state = seed >>> 0;
  const random = (): number => {
    state = (state + 0x6d2b79f5) >>> 0;
    let t = state;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
  const byIntent = new Map<string, IntentExample[]>();
  for (const example of examples) byIntent.set(example.intent, [...(byIntent.get(example.intent) ?? []), example]);

  const split: Split = { train: [], validation: [], test: [] };
  for (const group of byIntent.values()) {
    const shuffled = [...group];
    for (let i = shuffled.length - 1; i > 0; i--) {
      const j = Math.floor(random() * (i + 1));
      [shuffled[i], shuffled[j]] = [shuffled[j]!, shuffled[i]!];
    }
    const testCount = Math.max(1, Math.round(shuffled.length * testShare));
    const validationCount = Math.max(1, Math.round(shuffled.length * validationShare));
    split.test.push(...shuffled.slice(0, testCount));
    split.validation.push(...shuffled.slice(testCount, testCount + validationCount));
    split.train.push(...shuffled.slice(testCount + validationCount));
  }
  return split;
}

export function classBalance(examples: readonly IntentExample[]): Record<string, number> {
  const balance: Record<string, number> = {};
  for (const intent of INTENTS) balance[intent] = 0;
  for (const example of examples) balance[example.intent] = (balance[example.intent] ?? 0) + 1;
  return balance;
}
