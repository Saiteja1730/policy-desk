import { getDocument } from 'pdfjs-dist/legacy/build/pdf.mjs';
import { isInjection, redact } from '../guardrails.js';

// Policy document parsing: Markdown and PDF in, validated sections out.
//
// Everything a document contributes to retrieval passes through here first, so this is where
// the corpus's structural rules live:
//   * a section has a heading, a page and a body, and nothing else;
//   * a body is bounded, because the retriever's evidence budget assumes sections are small
//     enough to cite whole;
//   * text that carries a prompt-injection pattern or personal data is rejected at the door
//     rather than indexed and filtered later.
//
// A PDF has no headings to trust, so its structure is taken from pages: the first line of a
// page is its heading, the rest is its body. That is a real limitation and the parse result
// says so, rather than inventing a hierarchy the document does not have.

export const LIMITS = {
  maxSections: 200,
  maxBodyChars: 1400,
  minBodyChars: 40,
  maxHeadingChars: 120,
  maxDocumentChars: 300_000,
} as const;

export type ParsedSection = { heading: string; body: string; page: number };
export type ParsedDocument = {
  title: string;
  format: 'markdown' | 'pdf';
  sections: ParsedSection[];
  pages: number;
  /** Normalised plain text, used for the content hash and for duplicate detection. */
  text: string;
  warnings: string[];
};

export class PolicyValidationError extends Error {
  constructor(readonly reasons: string[]) {
    super(`Policy document rejected: ${reasons.join('; ')}`);
    this.name = 'PolicyValidationError';
  }
}

export const slugify = (value: string): string =>
  value.toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-|-$/g, '').slice(0, 80);

const normaliseSpace = (value: string): string => value.replace(/\r\n/g, '\n').replace(/[ \t]+/g, ' ').replace(/\n{3,}/g, '\n\n').trim();

const oneLine = (value: string): string => value.replace(/\s+/g, ' ').trim();

export function parseMarkdown(input: { filename: string; text: string; pageMap?: Record<string, number> }): ParsedDocument {
  const source = input.text.replace(/\r\n/g, '\n');
  const lines = source.split('\n');
  const titleLine = lines.find(line => /^#\s+/.test(line));
  const title = titleLine ? oneLine(titleLine.replace(/^#\s+/, '')) : input.filename.replace(/\.(md|markdown)$/i, '');
  const parts: { heading: string; body: string }[] = [];
  let current: { heading: string; lines: string[] } | undefined;
  for (const line of lines) {
    const heading = /^##\s+(.*)$/.exec(line);
    if (heading) {
      if (current) parts.push({ heading: current.heading, body: current.lines.join('\n') });
      current = { heading: oneLine(heading[1] ?? ''), lines: [] };
      continue;
    }
    if (/^#\s+/.test(line) && !current) continue;
    if (current) current.lines.push(line);
  }
  if (current) parts.push({ heading: current.heading, body: current.lines.join('\n') });

  const sections = parts.map(part => ({
    heading: part.heading,
    body: normaliseSpace(part.body),
    page: input.pageMap?.[part.heading] ?? 1,
  }));
  const warnings: string[] = [];
  if (input.pageMap && Object.keys(input.pageMap).length < sections.length) {
    warnings.push('some sections have no page in the page map and cite page 1');
  }
  return {
    title, format: 'markdown', sections, pages: Math.max(1, ...sections.map(section => section.page)),
    text: `${title}\n${sections.map(section => `${section.heading}\n${section.body}`).join('\n')}`,
    warnings,
  };
}

/** Group positioned text items into lines. A PDF has no newline characters, only coordinates. */
function linesFrom(items: { str?: string; transform?: number[] }[]): string[] {
  const positioned = items
    .filter(item => typeof item.str === 'string' && item.str.trim().length)
    .map(item => ({ x: item.transform?.[4] ?? 0, y: Math.round((item.transform?.[5] ?? 0) * 2) / 2, text: item.str!.trim() }));
  const byLine = new Map<number, { x: number; text: string }[]>();
  for (const item of positioned) {
    const key = Math.round(item.y);
    const bucket = byLine.get(key) ?? [];
    bucket.push({ x: item.x, text: item.text });
    byLine.set(key, bucket);
  }
  return [...byLine.entries()]
    .sort((a, b) => b[0] - a[0])
    .map(([, words]) => words.sort((a, b) => a.x - b.x).map(word => word.text).join(' ').replace(/\s+/g, ' ').trim())
    .filter(Boolean);
}

export async function parsePdf(input: { filename: string; bytes: Uint8Array }): Promise<ParsedDocument> {
  const task = getDocument({ data: input.bytes, useSystemFonts: true, isEvalSupported: false, verbosity: 0 });
  const pdf = await task.promise;
  try {
    const warnings: string[] = [];
    const sections: ParsedSection[] = [];
    for (let pageNumber = 1; pageNumber <= pdf.numPages; pageNumber++) {
      const page = await pdf.getPage(pageNumber);
      const content = await page.getTextContent();
      const lines = linesFrom(content.items);
      if (!lines.length) {
        warnings.push(`page ${pageNumber} has no extractable text (a scanned page needs OCR, which this pipeline does not do)`);
        continue;
      }
      const heading = oneLine(lines[0] ?? '');
      const body = normaliseSpace(lines.slice(1).join('\n'));
      // A page whose body is a couple of lines is usually a continuation of the previous
      // section (or a cover page). Fold it into the previous body rather than inventing a
      // section that is too small to cite.
      if (body.length < LIMITS.minBodyChars && sections.length) {
        const previous = sections[sections.length - 1]!;
        previous.body = normaliseSpace(`${previous.body}\n${heading}\n${body}`);
        warnings.push(`page ${pageNumber} was folded into "${previous.heading}" because it had no section-sized body`);
        continue;
      }
      sections.push({ heading, body, page: pageNumber });
    }
    const title = sections[0]?.heading ?? input.filename.replace(/\.pdf$/i, '');
    return {
      title, format: 'pdf', sections, pages: pdf.numPages,
      text: `${title}\n${sections.map(section => `${section.heading}\n${section.body}`).join('\n')}`,
      warnings,
    };
  } finally {
    await pdf.destroy().catch(() => undefined);
  }
}

export async function parsePolicyDocument(input: {
  filename: string; bytes: Buffer; contentType?: string; pageMap?: Record<string, number>;
}): Promise<ParsedDocument> {
  const isPdf = /\.pdf$/i.test(input.filename) || input.contentType === 'application/pdf' || input.bytes.subarray(0, 5).toString('latin1') === '%PDF-';
  const parsed = isPdf
    ? await parsePdf({ filename: input.filename, bytes: new Uint8Array(input.bytes) })
    : parseMarkdown({ filename: input.filename, text: input.bytes.toString('utf8'), pageMap: input.pageMap });
  validate(parsed);
  return parsed;
}

/**
 * Structural and safety validation. A rejected document never becomes a version, so a
 * malformed or hostile upload cannot occupy the corpus or half-index.
 */
export function validate(document: ParsedDocument): void {
  const reasons: string[] = [];
  if (!document.title.trim()) reasons.push('the document has no title');
  if (!document.sections.length) reasons.push('the document has no sections (Markdown needs "## " headings, a PDF needs at least one text page)');
  if (document.sections.length > LIMITS.maxSections) reasons.push(`the document has ${document.sections.length} sections; the limit is ${LIMITS.maxSections}`);
  const seen = new Set<string>();
  for (const [index, section] of document.sections.entries()) {
    const where = `section ${index + 1}`;
    if (section.heading.length < 2 || section.heading.length > LIMITS.maxHeadingChars) reasons.push(`${where} has a heading of ${section.heading.length} characters (2 to ${LIMITS.maxHeadingChars})`);
    if (section.body.length < LIMITS.minBodyChars) reasons.push(`${where} ("${section.heading}") has a body of ${section.body.length} characters; the minimum is ${LIMITS.minBodyChars}`);
    if (section.body.length > LIMITS.maxBodyChars) reasons.push(`${where} ("${section.heading}") has a body of ${section.body.length} characters; split it, the limit is ${LIMITS.maxBodyChars}`);
    if (!Number.isInteger(section.page) || section.page < 1) reasons.push(`${where} has an invalid page`);
    const slug = slugify(section.heading);
    if (!slug) reasons.push(`${where} has a heading with no letters or digits`);
    if (seen.has(slug)) reasons.push(`the heading "${section.heading}" appears twice; headings are the citation anchor and must be unique`);
    seen.add(slug);
    if (isInjection(`${section.heading}\n${section.body}`)) reasons.push(`${where} ("${section.heading}") contains text that looks like a prompt-injection attempt and cannot be indexed`);
    const redacted = redact(`${section.heading}\n${section.body}`);
    if (redacted.changed) reasons.push(`${where} ("${section.heading}") contains personal data; policy documents must not carry employee data`);
  }
  const total = document.sections.reduce((sum, section) => sum + section.body.length, 0);
  if (total > LIMITS.maxDocumentChars) reasons.push(`the document is ${total} characters; the limit is ${LIMITS.maxDocumentChars}`);
  if (reasons.length) throw new PolicyValidationError(reasons);
}
