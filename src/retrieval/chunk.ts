import type { Section } from '../types.js';
import type { Chunk } from './types.js';

// Parent-child chunking.
//
// The parent is the policy section: it is what a citation points at, and it is what the
// answer is composed from. The children are short windows of one to three sentences inside
// that section. Retrieval ranks children, because a 40-word window matches a specific
// question far better than a whole section does; the answer and the citation still come
// from the parent, so the reader always sees a complete section heading and page.
//
// Windows overlap by one sentence. Without the overlap, a fact that straddles a window
// boundary becomes invisible to the search; with it, the fact appears in at least one
// window intact.

export const CHUNKER_VERSION = 'parent-child-v1';
const maxSentences = 2;
const maxChars = 420;

/** Split policy prose into sentences without dropping abbreviations-free numbers. */
export function splitSentences(text: string): string[] {
  return text
    .replace(/\s+/g, ' ')
    .trim()
    .split(/(?<=[.!?;:])\s+(?=[A-Z0-9("'])/)
    .map(sentence => sentence.trim())
    .filter(Boolean);
}

const windowsFor = (sentences: string[]): string[] => {
  if (sentences.length === 0) return [];
  if (sentences.length === 1) return [sentences[0]!];
  // Two-sentence windows with a one-sentence stride. The overlap is what stops a fact that
  // straddles a boundary from disappearing: every adjacent pair of sentences appears intact
  // in at least one window.
  const windows: string[] = [];
  for (let start = 0; start < sentences.length; start += maxSentences - 1) {
    const window = sentences.slice(start, start + maxSentences).join(' ');
    if (window) windows.push(window);
    if (start + maxSentences >= sentences.length) break;
  }
  return windows;
};

/** Split a window that is still too long at a word boundary rather than truncating it. */
const splitLong = (text: string): string[] => {
  if (text.length <= maxChars) return [text];
  const parts: string[] = [];
  let rest = text;
  while (rest.length > maxChars) {
    const cut = rest.lastIndexOf(' ', maxChars);
    const at = cut > maxChars * 0.5 ? cut : maxChars;
    parts.push(rest.slice(0, at).trim());
    rest = rest.slice(at).trim();
  }
  if (rest) parts.push(rest);
  return parts;
};

export function chunkSection(section: Section, firstId: number): Chunk[] {
  const effectiveTs = Math.floor(Date.parse(`${section.effectiveDate ?? '1970-01-01'}T00:00:00Z`) / 1000);
  const texts = windowsFor(splitSentences(section.body)).flatMap(splitLong);
  return texts.map((text, index) => ({
    id: firstId + index,
    chunkId: `${section.doc}#${section.slug}@v${section.documentVersion ?? '0.0'}#c${index + 1}`,
    sectionId: section.id,
    doc: section.doc,
    slug: section.slug,
    heading: section.heading,
    title: section.title,
    text,
    page: section.page ?? 1,
    version: section.documentVersion ?? '0.0',
    effectiveDate: section.effectiveDate ?? '1970-01-01',
    effectiveTs,
    department: section.department ?? 'all',
    accessLevel: section.accessLevel ?? 'internal',
    current: section.current ?? true,
  }));
}

/** Chunk a whole corpus, keeping ids stable and unique across documents and versions. */
export function chunkCorpus(sections: readonly Section[]): Chunk[] {
  const chunks: Chunk[] = [];
  let nextId = 1;
  for (const section of sections) {
    const produced = chunkSection(section, nextId);
    chunks.push(...produced);
    nextId += produced.length;
  }
  return chunks;
}

/** The text a reranker or a compressed answer sees for one child: heading plus window. */
export const chunkText = (chunk: Chunk): string => `${chunk.heading}. ${chunk.text}`;
