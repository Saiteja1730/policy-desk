import { terms } from '../policies.js';
import type { Section } from '../types.js';
import { splitSentences } from './chunk.js';

// Contextual compression.
//
// A section can contain four rules; a question usually asks about one. Returning the whole
// section costs generation tokens, buries the answer, and makes the citation look vague.
// This keeps the sentences of the parent section that actually bear on the question, in
// their original order, and nothing else.
//
// Selection is lexical and deterministic on purpose: the compressed passage is what the
// user reads and what the extractive fallback answers with, so it must not depend on a
// model that could be steered. The parent section is still cited in full, and the policy
// text is never edited - only sentences are dropped.

const numeric = /\d+(?:[.,]\d+)*/g;

export function compressPassage(query: string, section: Section, chunkText: string, maxChars = 420): string {
  const sentences = splitSentences(section.body);
  if (!sentences.length) return section.body;
  const queryTerms = new Set(terms(query));
  const headingTerms = new Set(terms(section.heading));
  const queryNumbers = new Set(query.match(numeric) ?? []);

  const scored = sentences.map((sentence, index) => {
    const sentenceTerms = terms(sentence);
    const overlap = new Set(sentenceTerms.filter(term => queryTerms.has(term))).size;
    const headingOverlap = [...headingTerms].filter(term => queryTerms.has(term)).length;
    const numberMatch = (sentence.match(numeric) ?? []).some(value => queryNumbers.has(value)) ? 1 : 0;
    const inChunk = chunkText.includes(sentence) ? 1 : 0;
    return { sentence, index, score: overlap + 0.3 * headingOverlap + 0.4 * inChunk + 0.4 * numberMatch };
  });

  // Best sentence always survives, then the rest by score while they fit.
  const ranked = [...scored].sort((a, b) => b.score - a.score || a.index - b.index);
  const kept = new Map<number, string>();
  let length = 0;
  for (const item of ranked) {
    if (kept.size > 0 && length + item.sentence.length > maxChars) continue;
    kept.set(item.index, item.sentence);
    length += item.sentence.length + 1;
    if (length >= maxChars) break;
  }
  if (!kept.size) kept.set(scored[0]!.index, scored[0]!.sentence);
  return [...kept.entries()].sort((a, b) => a[0] - b[0]).map(([, sentence]) => sentence).join(' ');
}
