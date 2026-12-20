import { INTENTS } from './labels.js';

// Three classifiers over sentence embeddings, written here rather than pulled from a
// library so training is reproducible from the repository with no Python service, no
// native build and no hidden hyper-parameter defaults.
//
//   logistic regression  - multinomial softmax, L2, Adam. The honest baseline for
//                          "embeddings plus a lightweight classifier".
//   random forest        - bagged CART trees with Gini splits. Non-linear, robust to
//                          feature scale, and a fair second opinion.
//   gradient boosting    - the same family as XGBoost (stage-wise additive trees on the
//                          negative gradient), implemented directly. The xgboost package
//                          itself is not used: it would add a native dependency and a
//                          Python service for a comparison the brief marks optional.
//
// All three expose `logits(x)`, so temperature calibration is one code path, and all three
// serialise to plain JSON that the runtime loads without retraining.

export type Sample = { x: number[]; y: number };

export type Classifier = {
  kind: 'logistic' | 'forest' | 'boosted';
  labels: readonly string[];
  dims: number;
  logits(x: number[]): number[];
};

export const softmax = (logits: readonly number[]): number[] => {
  const max = Math.max(...logits);
  const exps = logits.map(value => Math.exp(value - max));
  const total = exps.reduce((sum, value) => sum + value, 0) || 1;
  return exps.map(value => value / total);
};

/** Deterministic PRNG: same seed, same split, same trees, every run. */
export const mulberry32 = (seed: number): (() => number) => {
  let state = seed >>> 0;
  return () => {
    state = (state + 0x6d2b79f5) >>> 0;
    let t = state;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
};

const shuffled = <T>(items: readonly T[], random: () => number): T[] => {
  const copy = [...items];
  for (let i = copy.length - 1; i > 0; i--) {
    const j = Math.floor(random() * (i + 1));
    [copy[i], copy[j]] = [copy[j]!, copy[i]!];
  }
  return copy;
};

const argmax = (values: readonly number[]): number => values.reduce((best, value, index) => (value > values[best]! ? index : best), 0);

// ---------------------------------------------------------------- logistic regression

export type LogisticOptions = { epochs?: number; learningRate?: number; l2?: number; batchSize?: number; seed?: number };

export class LogisticRegression implements Classifier {
  readonly kind = 'logistic' as const;
  readonly labels: readonly string[];

  constructor(readonly dims: number, readonly weights: number[][], readonly bias: number[], labels: readonly string[] = INTENTS) {
    this.labels = labels;
  }

  static train(samples: readonly Sample[], classes: number, dims: number, options: LogisticOptions = {}): LogisticRegression {
    const epochs = options.epochs ?? 240;
    const learningRate = options.learningRate ?? 0.01;
    const l2 = options.l2 ?? 1e-4;
    const batchSize = options.batchSize ?? 32;
    const random = mulberry32(options.seed ?? 7);
    const weights = Array.from({ length: classes }, () => new Array<number>(dims).fill(0));
    const bias = new Array<number>(classes).fill(0);
    // Adam state.
    const mW = weights.map(row => row.map(() => 0));
    const vW = weights.map(row => row.map(() => 0));
    const mB = new Array<number>(classes).fill(0);
    const vB = new Array<number>(classes).fill(0);
    const beta1 = 0.9, beta2 = 0.999, epsilon = 1e-8;
    let step = 0;

    for (let epoch = 0; epoch < epochs; epoch++) {
      const order = shuffled(samples.map((_, index) => index), random);
      for (let start = 0; start < order.length; start += batchSize) {
        const batch = order.slice(start, start + batchSize);
        const gradW = weights.map(row => new Array<number>(row.length).fill(0));
        const gradB = new Array<number>(classes).fill(0);
        for (const index of batch) {
          const sample = samples[index]!;
          const logits = weights.map((row, classIndex) => row.reduce((sum, weight, feature) => sum + weight * sample.x[feature]!, bias[classIndex]!));
          const probabilities = softmax(logits);
          for (let classIndex = 0; classIndex < classes; classIndex++) {
            const error = probabilities[classIndex]! - (sample.y === classIndex ? 1 : 0);
            gradB[classIndex] = gradB[classIndex]! + error;
            const row = gradW[classIndex]!;
            for (let feature = 0; feature < dims; feature++) row[feature] = row[feature]! + error * sample.x[feature]!;
          }
        }
        step += 1;
        const scale = 1 / batch.length;
        for (let classIndex = 0; classIndex < classes; classIndex++) {
          bias[classIndex] = bias[classIndex]! - learningRate * (gradB[classIndex]! * scale);
          for (let feature = 0; feature < dims; feature++) {
            const gradient = gradW[classIndex]![feature]! * scale + l2 * weights[classIndex]![feature]!;
            mW[classIndex]![feature] = beta1 * mW[classIndex]![feature]! + (1 - beta1) * gradient;
            vW[classIndex]![feature] = beta2 * vW[classIndex]![feature]! + (1 - beta2) * gradient * gradient;
            const mHat = mW[classIndex]![feature]! / (1 - Math.pow(beta1, step));
            const vHat = vW[classIndex]![feature]! / (1 - Math.pow(beta2, step));
            weights[classIndex]![feature] = weights[classIndex]![feature]! - learningRate * mHat / (Math.sqrt(vHat) + epsilon);
          }
          mB[classIndex] = beta1 * mB[classIndex]! + (1 - beta1) * gradB[classIndex]! * scale;
          vB[classIndex] = beta2 * vB[classIndex]! + (1 - beta2) * (gradB[classIndex]! * scale) ** 2;
          const mBHat = mB[classIndex]! / (1 - Math.pow(beta1, step));
          const vBHat = vB[classIndex]! / (1 - Math.pow(beta2, step));
          bias[classIndex] = bias[classIndex]! - learningRate * mBHat / (Math.sqrt(vBHat) + epsilon);
        }
      }
    }
    return new LogisticRegression(dims, weights, bias);
  }

  logits(x: number[]): number[] {
    return this.weights.map((row, classIndex) => row.reduce((sum, weight, feature) => sum + weight * x[feature]!, this.bias[classIndex]!));
  }

  toJSON() { return { kind: this.kind, labels: this.labels, dims: this.dims, weights: this.weights, bias: this.bias }; }
  static fromJSON(data: { dims: number; weights: number[][]; bias: number[]; labels: readonly string[] }): LogisticRegression {
    return new LogisticRegression(data.dims, data.weights, data.bias, data.labels);
  }
}

// ---------------------------------------------------------------- random forest

type TreeNode = {
  feature?: number;
  threshold?: number;
  left?: TreeNode;
  right?: TreeNode;
  /** Leaf class distribution. */
  probs?: number[];
};

const classCounts = (samples: readonly Sample[], index: readonly number[], classes: number): number[] => {
  const counts = new Array<number>(classes).fill(0);
  for (const position of index) {
    const label = samples[position]!.y;
    counts[label] = counts[label]! + 1;
  }
  return counts;
};

const gini = (counts: readonly number[]): number => {
  const total = counts.reduce((sum, value) => sum + value, 0) || 1;
  return 1 - counts.reduce((sum, value) => sum + (value / total) ** 2, 0);
};

const quantiles = (values: readonly number[], parts: number): number[] => {
  const sorted = [...values].sort((a, b) => a - b);
  const cuts: number[] = [];
  for (let i = 1; i <= parts; i++) {
    const value = sorted[Math.floor((i / (parts + 1)) * (sorted.length - 1))];
    if (value !== undefined) cuts.push(value);
  }
  return [...new Set(cuts)];
};

export type ForestOptions = { trees?: number; maxDepth?: number; minLeaf?: number; features?: number; thresholds?: number; seed?: number };

export class RandomForest implements Classifier {
  readonly kind = 'forest' as const;
  readonly labels: readonly string[];

  constructor(readonly dims: number, readonly trees: TreeNode[], readonly classes: number, labels: readonly string[] = INTENTS) {
    this.labels = labels;
  }

  static train(samples: readonly Sample[], classes: number, dims: number, options: ForestOptions = {}): RandomForest {
    const treeCount = options.trees ?? 60;
    const maxDepth = options.maxDepth ?? 8;
    const minLeaf = options.minLeaf ?? 2;
    const featureCount = options.features ?? Math.max(8, Math.round(Math.sqrt(dims) * 2));
    const thresholdCount = options.thresholds ?? 4;
    const random = mulberry32(options.seed ?? 11);
    const trees: TreeNode[] = [];

    const build = (index: readonly number[], depth: number): TreeNode => {
      const counts = classCounts(samples, index, classes);
      const probs = counts.map(count => count / (index.length || 1));
      if (depth >= maxDepth || index.length < minLeaf * 2 || gini(counts) === 0) return { probs };

      let best: { feature: number; threshold: number; gain: number } | undefined;
      const features = shuffled(Array.from({ length: dims }, (_, i) => i), random).slice(0, featureCount);
      const parentImpurity = gini(counts);
      for (const feature of features) {
        const values = index.map(position => samples[position]!.x[feature]!);
        for (const threshold of quantiles(values, thresholdCount)) {
          const leftCounts = new Array<number>(classes).fill(0);
          const rightCounts = new Array<number>(classes).fill(0);
          let leftSize = 0;
          for (const position of index) {
            const label = samples[position]!.y;
            if (samples[position]!.x[feature]! <= threshold) { leftCounts[label] = leftCounts[label]! + 1; leftSize += 1; }
            else rightCounts[label] = rightCounts[label]! + 1;
          }
          if (leftSize < minLeaf || index.length - leftSize < minLeaf) continue;
          const weighted = (leftSize / index.length) * gini(leftCounts) + ((index.length - leftSize) / index.length) * gini(rightCounts);
          const gain = parentImpurity - weighted;
          if (!best || gain > best.gain) best = { feature, threshold, gain };
        }
      }
      if (!best || best.gain <= 1e-9) return { probs };
      const leftIndex: number[] = [];
      const rightIndex: number[] = [];
      for (const position of index) {
        if (samples[position]!.x[best.feature]! <= best.threshold) leftIndex.push(position);
        else rightIndex.push(position);
      }
      return { feature: best.feature, threshold: best.threshold, left: build(leftIndex, depth + 1), right: build(rightIndex, depth + 1) };
    };

    for (let tree = 0; tree < treeCount; tree++) {
      // Bootstrap sample with replacement: the bagging half of bagged trees.
      const bootstrap = Array.from({ length: samples.length }, () => Math.floor(random() * samples.length));
      trees.push(build(bootstrap, 0));
    }
    return new RandomForest(dims, trees, classes);
  }

  private static leafFor(node: TreeNode, x: number[]): number[] {
    let current = node;
    while (current.probs === undefined) {
      const feature = current.feature!;
      current = x[feature]! <= current.threshold! ? current.left! : current.right!;
    }
    return current.probs;
  }

  predict(x: number[]): number[] {
    const total = new Array<number>(this.classes).fill(0);
    for (const tree of this.trees) {
      const probs = RandomForest.leafFor(tree, x);
      for (let i = 0; i < total.length; i++) total[i] = total[i]! + (probs[i] ?? 0);
    }
    return total.map(value => value / this.trees.length);
  }

  logits(x: number[]): number[] {
    return this.predict(x).map(probability => Math.log(Math.max(probability, 1e-12)));
  }

  toJSON() { return { kind: this.kind, labels: this.labels, dims: this.dims, classes: this.classes, trees: this.trees }; }
  static fromJSON(data: { dims: number; classes: number; trees: TreeNode[]; labels: readonly string[] }): RandomForest {
    return new RandomForest(data.dims, data.trees, data.classes, data.labels);
  }
}

// ---------------------------------------------------------------- gradient boosting

type RegTreeNode = { feature?: number; threshold?: number; left?: RegTreeNode; right?: RegTreeNode; value?: number };

export type BoostOptions = { rounds?: number; depth?: number; learningRate?: number; features?: number; thresholds?: number; seed?: number };

export class GradientBoosting implements Classifier {
  readonly kind = 'boosted' as const;
  readonly labels: readonly string[];

  constructor(
    readonly dims: number,
    readonly classes: number,
    readonly rounds: number,
    readonly learningRate: number,
    /** trees[class][round] */
    readonly trees: RegTreeNode[][],
    readonly base: number[],
    labels: readonly string[] = INTENTS,
  ) {
    this.labels = labels;
  }

  static train(samples: readonly Sample[], classes: number, dims: number, options: BoostOptions = {}): GradientBoosting {
    const rounds = options.rounds ?? 40;
    const depth = options.depth ?? 3;
    const learningRate = options.learningRate ?? 0.15;
    const featureCount = options.features ?? Math.max(8, Math.round(Math.sqrt(dims) * 2));
    const thresholdCount = options.thresholds ?? 4;
    const random = mulberry32(options.seed ?? 13);
    const base = new Array<number>(classes).fill(0);
    const scores = samples.map(() => [...base]);
    const trees: RegTreeNode[][] = Array.from({ length: classes }, () => []);

    const buildRegressionTree = (targets: readonly number[], indexes: readonly number[], currentDepth: number): RegTreeNode => {
      const mean = indexes.reduce((sum, index) => sum + targets[index]!, 0) / (indexes.length || 1);
      if (currentDepth >= depth || indexes.length < 4) return { value: mean };
      const variance = (subset: readonly number[]): number => {
        const subsetMean = subset.reduce((sum, index) => sum + targets[index]!, 0) / (subset.length || 1);
        return subset.reduce((sum, index) => sum + (targets[index]! - subsetMean) ** 2, 0);
      };
      const parent = variance(indexes);
      let best: { feature: number; threshold: number; gain: number } | undefined;
      for (const feature of shuffled(Array.from({ length: dims }, (_, i) => i), random).slice(0, featureCount)) {
        for (const threshold of quantiles(indexes.map(index => samples[index]!.x[feature]!), thresholdCount)) {
          const left = indexes.filter(index => samples[index]!.x[feature]! <= threshold);
          const right = indexes.filter(index => samples[index]!.x[feature]! > threshold);
          if (left.length < 2 || right.length < 2) continue;
          const gain = parent - variance(left) - variance(right);
          if (!best || gain > best.gain) best = { feature, threshold, gain };
        }
      }
      if (!best || best.gain <= 1e-9) return { value: mean };
      const left = indexes.filter(index => samples[index]!.x[best.feature]! <= best.threshold);
      const right = indexes.filter(index => samples[index]!.x[best.feature]! > best.threshold);
      return {
        feature: best.feature, threshold: best.threshold,
        left: buildRegressionTree(targets, left, currentDepth + 1),
        right: buildRegressionTree(targets, right, currentDepth + 1),
      };
    };

    const predictTree = (node: RegTreeNode, x: number[]): number => {
      let current = node;
      while (current.value === undefined) {
        current = x[current.feature!]! <= current.threshold! ? current.left! : current.right!;
      }
      return current.value;
    };

    const allIndexes = samples.map((_, index) => index);
    for (let round = 0; round < rounds; round++) {
      for (let classIndex = 0; classIndex < classes; classIndex++) {
        // Negative gradient of the softmax cross-entropy: target minus current probability.
        const targets = samples.map((sample, index) => {
          const probability = softmax(scores[index]!)[classIndex]!;
          return (sample.y === classIndex ? 1 : 0) - probability;
        });
        const tree = buildRegressionTree(targets, allIndexes, 0);
        trees[classIndex]!.push(tree);
        samples.forEach((sample, index) => {
          const row = scores[index]!;
          row[classIndex] = row[classIndex]! + learningRate * predictTree(tree, sample.x);
        });
      }
    }
    return new GradientBoosting(dims, classes, rounds, learningRate, trees, base);
  }

  logits(x: number[]): number[] {
    const scores = [...this.base];
    for (let classIndex = 0; classIndex < this.classes; classIndex++) {
      for (const tree of this.trees[classIndex]!) {
        let current: RegTreeNode = tree;
        while (current.value === undefined) {
          current = x[current.feature!]! <= current.threshold! ? current.left! : current.right!;
        }
        scores[classIndex] = scores[classIndex]! + this.learningRate * current.value;
      }
    }
    return scores;
  }

  toJSON() {
    return { kind: this.kind, labels: this.labels, dims: this.dims, classes: this.classes, rounds: this.rounds, learningRate: this.learningRate, trees: this.trees, base: this.base };
  }
  static fromJSON(data: { dims: number; classes: number; rounds: number; learningRate: number; trees: RegTreeNode[][]; base: number[]; labels: readonly string[] }): GradientBoosting {
    return new GradientBoosting(data.dims, data.classes, data.rounds, data.learningRate, data.trees, data.base, data.labels);
  }
}

// ---------------------------------------------------------------- serialisation

export type SerializedClassifier =
  | ReturnType<LogisticRegression['toJSON']>
  | ReturnType<RandomForest['toJSON']>
  | ReturnType<GradientBoosting['toJSON']>;

export function deserializeClassifier(data: SerializedClassifier): Classifier {
  switch (data.kind) {
    case 'logistic': return LogisticRegression.fromJSON(data);
    case 'forest': return RandomForest.fromJSON(data);
    case 'boosted': return GradientBoosting.fromJSON(data);
    default: throw Error(`Unknown classifier kind: ${(data as { kind: string }).kind}`);
  }
}

/** Temperature scaling: divide the logits by T. T > 1 softens an overconfident model. */
export function applyTemperature(logits: readonly number[], temperature: number): number[] {
  return softmax(logits.map(value => value / temperature));
}

/** Pick T on a validation split by minimising negative log-likelihood. */
export function fitTemperature(model: Classifier, samples: readonly Sample[], grid: readonly number[] = [0.5, 0.6, 0.7, 0.8, 0.9, 1, 1.1, 1.25, 1.5, 1.75, 2, 2.5, 3]): { temperature: number; nll: number } {
  let best = { temperature: 1, nll: Number.POSITIVE_INFINITY };
  for (const temperature of grid) {
    let nll = 0;
    for (const sample of samples) {
      const probabilities = applyTemperature(model.logits(sample.x), temperature);
      nll -= Math.log(Math.max(probabilities[sample.y] ?? 0, 1e-12));
    }
    nll /= samples.length || 1;
    if (nll < best.nll) best = { temperature, nll };
  }
  return best;
}

export { argmax };
