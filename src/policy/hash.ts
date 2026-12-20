import { createHash } from 'node:crypto';
import type { ParsedDocument } from './parse.js';
import { slugify } from './parse.js';

// Content identity.
//
// A hash is what makes indexing idempotent and duplicate detection exact: the same bytes
// parsed the same way produce the same hash, a changed sentence produces a different one, and
// no comparison depends on file names, timestamps or version numbers.

export const sha256 = (data: string | Buffer): string => createHash('sha256').update(data).digest('hex');

/** Canonical form of a parsed document: format, title, and every section's heading, page and body. */
export function documentHash(document: ParsedDocument): string {
  const canonical = [
    `format:${document.format}`,
    `title:${document.title.replace(/\s+/g, ' ').trim()}`,
    ...document.sections.map(section => `section:${slugify(section.heading)}:${section.page}:${section.body.replace(/\s+/g, ' ').trim()}`),
  ].join('\n');
  return sha256(canonical);
}

export const sectionHash = (heading: string, body: string, page: number): string =>
  sha256(`${slugify(heading)}:${page}:${body.replace(/\s+/g, ' ').trim()}`);

export const chunkHash = (text: string): string => sha256(text.replace(/\s+/g, ' ').trim());

/** A deterministic UUID for a Qdrant point: the same chunk gets the same id on every re-index. */
export function pointId(...parts: (string | number)[]): string {
  const hex = sha256(parts.join('\u0000')).slice(0, 32).split('');
  // Version 4 variant bits, so the value is a well-formed UUID rather than only hex.
  hex[12] = '4';
  hex[16] = ((parseInt(hex[16]!, 16) & 0x3) | 0x8).toString(16);
  const value = hex.join('');
  return `${value.slice(0, 8)}-${value.slice(8, 12)}-${value.slice(12, 16)}-${value.slice(16, 20)}-${value.slice(20)}`;
}
