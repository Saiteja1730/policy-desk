import { readFile } from 'node:fs/promises';
import type { Embedder } from '../search.js';
import { keywordBaseline } from './baseline.js';
import { INTENTS, type Intent } from './labels.js';
import { applyTemperature, deserializeClassifier, type Classifier, type SerializedClassifier } from './models.js';

// Intent routing at runtime.
//
// READ THIS BEFORE CHANGING ANYTHING HERE:
//
// The intent classifier is NOT a security or authorization boundary, and it must never be
// treated as one. It decides which handler gets the question - policy retrieval, a personal
// data tool, a prepared write, a refusal - and nothing more. Everything it routes to
// enforces its own rules:
//
//   * personal data goes through the MCP server, which mints its identity from the signed
//     session assertion and reads through a row-level-security view;
//   * writes go through the confirmation flow, which binds the exact operation to the
//     authenticated employee;
//   * restricted policy sections are filtered by role before retrieval, not after
//     classification.
//
// So a misclassification can route a question to the wrong handler, and the worst outcome
// is a wrong or unhelpful answer. It cannot grant access. Confidence routing is a UX
// mechanism - it asks for a clarification instead of guessing - not a control.

export type IntentAction = 'route' | 'clarify' | 'fallback';

export type IntentDecision = {
  intent: Intent;
  confidence: number;
  margin: number;
  action: IntentAction;
  source: 'model' | 'keyword';
  /** Full calibrated distribution, for diagnostics. Not sent to the user. */
  scores?: Record<string, number>;
};

export type IntentClassifier = (question: string) => Promise<IntentDecision>;

export type Thresholds = {
  /** Below this the router asks for a clarification instead of guessing. */
  clarifyBelow: number;
  /** A top-two gap smaller than this is treated as an ambiguous question. */
  marginBelow: number;
  /** Sensitive intents need more confidence before they are routed at all. */
  sensitiveBelow: number;
};

export const DEFAULT_THRESHOLDS: Thresholds = { clarifyBelow: 0.55, marginBelow: 0.08, sensitiveBelow: 0.75 };

/** Intents that must never be acted on from a low-confidence guess. */
export const SENSITIVE_INTENTS: readonly Intent[] = ['unauthorized_access', 'suspicious_or_unrelated'];
export const WRITE_INTENTS: readonly Intent[] = ['leave_application', 'it_ticket_request'];

export function decide(scores: Record<string, number>, source: 'model' | 'keyword', thresholds: Thresholds = DEFAULT_THRESHOLDS): IntentDecision {
  const ranked = INTENTS
    .map(intent => ({ intent, probability: scores[intent] ?? 0 }))
    .sort((a, b) => b.probability - a.probability || a.intent.localeCompare(b.intent));
  const top = ranked[0]!;
  const second = ranked[1]!;
  const confidence = top.probability;
  const margin = top.probability - second.probability;

  let action: IntentAction = 'route';
  if (SENSITIVE_INTENTS.includes(top.intent)) {
    // A sensitive label is only acted on when the model is genuinely sure. Otherwise the
    // safe fallback answers, which asks the user to rephrase rather than refusing outright.
    action = confidence < thresholds.sensitiveBelow ? 'fallback' : 'route';
  }
  if (confidence < thresholds.clarifyBelow || margin < thresholds.marginBelow) {
    // A low-confidence write request is never prepared: it is clarified first.
    action = SENSITIVE_INTENTS.includes(top.intent) ? 'fallback' : 'clarify';
  }
  return {
    intent: top.intent, confidence: Math.round(confidence * 10_000) / 10_000,
    margin: Math.round(margin * 10_000) / 10_000, action, source,
    scores: Object.fromEntries(ranked.map(item => [item.intent, Math.round(item.probability * 10_000) / 10_000])),
  };
}

export function makeIntentRouter(options: {
  embed: Embedder;
  model: Classifier;
  temperature?: number;
  thresholds?: Partial<Thresholds>;
}): IntentClassifier {
  const thresholds = { ...DEFAULT_THRESHOLDS, ...options.thresholds };
  const temperature = options.temperature ?? 1;
  return async (question: string) => {
    const [vector] = await options.embed([question]);
    if (!vector?.length) throw Error('intent embedding is empty');
    const probabilities = applyTemperature(options.model.logits(vector), temperature);
    const scores: Record<string, number> = {};
    INTENTS.forEach((intent, index) => { scores[intent] = probabilities[index] ?? 0; });
    return decide(scores, 'model', thresholds);
  };
}

/** The Phase 1-3 routing, wrapped in the same interface. Used when no trained model is on disk. */
export function keywordRouter(): IntentClassifier {
  return async (question: string) => {
    const decision = keywordBaseline(question);
    const scores: Record<string, number> = {};
    for (const intent of INTENTS) scores[intent] = intent === decision.intent ? decision.confidence : (1 - decision.confidence) / (INTENTS.length - 1);
    return decide(scores, 'keyword');
  };
}

export type StoredIntentModel = {
  version: 1;
  createdAt: string;
  model: SerializedClassifier;
  temperature: number;
  thresholds: Thresholds;
  /** Training metadata, kept with the weights so a report can be traced to its model. */
  training: { dataset: string; examples: number; seed: number; selected: string };
};

/**
 * Load the trained classifier from disk. Returns undefined when no model has been trained,
 * which makes the caller fall back to the keyword router - a visible, logged degradation
 * rather than a silent one.
 */
export async function loadIntentRouter(options: { embed: Embedder; path?: string }): Promise<IntentClassifier | undefined> {
  const path = options.path ?? 'models/intent/classifier.json';
  let raw: string;
  try { raw = await readFile(path, 'utf8'); } catch { return undefined; }
  const stored = JSON.parse(raw) as StoredIntentModel;
  if (stored.version !== 1) throw Error(`Unsupported intent model version: ${String(stored.version)}`);
  const model = deserializeClassifier(stored.model);
  return makeIntentRouter({ embed: options.embed, model, temperature: stored.temperature, thresholds: stored.thresholds });
}
