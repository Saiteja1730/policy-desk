import { readFile } from 'node:fs/promises';
import { createHash } from 'node:crypto';
import { z } from 'zod';
import type { Citation, Section } from './types.js';
import { isInjection, redact } from './guardrails.js';
import { embeddingDims, embeddingModel } from './embed.js';

// Policy loading.
//
// The markdown files are still the source of truth for the text: nothing in this module
// rewrites a policy sentence. What the manifest adds is the metadata the retrieval layer
// needs in order to filter and cite honestly - which document a section belongs to, which
// page it renders on, which version is in force, who may see it - plus the archived
// editions that must never be retrieved.
//
// Two rules are enforced here rather than left to callers:
//   * every section in a manifest document must be named in its page map, so a new section
//     cannot ship with an invented or missing citation page;
//   * every document id must have exactly one current version, and it must be the one with
//     the newest effective date. Anything else is a stale-content bug waiting to happen.

export const ACCESS_LEVELS = ['internal', 'hr_only', 'it_only'] as const;
export type AccessLevel = (typeof ACCESS_LEVELS)[number];

const documentSchema = z.object({
  documentId: z.string().min(2),
  title: z.string().min(2),
  category: z.enum(['hr', 'it', 'payroll', 'finance', 'security']),
  department: z.string().min(2),
  accessLevel: z.enum(ACCESS_LEVELS),
  version: z.string().regex(/^\d+\.\d+$/, 'version must look like 3.2'),
  effectiveDate: z.iso.date(),
  supersededOn: z.iso.date().optional(),
  owner: z.string().min(2),
  source: z.string().min(4),
  defaultCorpus: z.boolean().default(true),
  pages: z.record(z.string(), z.number().int().positive()),
}).strict();

export const manifestSchema = z.object({
  manifestVersion: z.number().int().positive(),
  documents: z.array(documentSchema).min(1),
}).strict();

export type PolicyDocument = z.infer<typeof documentSchema>;

export type LoadedPolicy = {
  /** Every section in the manifest, including restricted and superseded editions. */
  sections: Section[];
  documents: PolicyDocument[];
  collection: string;
  today: string;
};

const slugify = (s: string) => s.toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-|-$/g, '');
export const stripMarkup = (s: string) => s.replaceAll('**', '');

const aliases: Record<string, string> = {
  wfh: 'remote', remotely: 'remote', vacations: 'leave', vacation: 'leave', pto: 'leave',
  carried: 'carryover', roll: 'carryover', rollover: 'carryover', reimbursed: 'reimbursement',
  reimburse: 'reimbursement', expenses: 'expense', receipts: 'receipt', lost: 'lost', stolen: 'lost',
  notebook: 'laptop', reset: 'reset', resetting: 'reset', phishing: 'phishing', install: 'install',
  installing: 'install', sick: 'sick', illness: 'sick', sickday: 'sick', certification: 'certificate',
  days: 'day', working: 'work', requesting: 'request', request: 'request', entitled: 'entitlement',
  submit: 'submit', submission: 'submit', travel: 'travel', approval: 'approve', approved: 'approve',
};
const stop = new Set('a an the and or in do does is am are it at as to of if for from with i my me i\'m you your can may how what when which who tell do so many much should need get has have had about like does us our company would please policy employee employees'.split(' '));
const rawTokens = (text: string) => text.toLowerCase().replace(/carry\s+over/g, 'carryover')
  .replace(/work from home/g, 'remote').replace(/paid time off/g, 'leave').match(/[a-z]+/g) ?? [];
export const terms = (text: string) => rawTokens(text).filter(t => !stop.has(t) && t.length > 1).map(t => aliases[t] ?? t);

/** A citation that names the document, the section, the page and the version in force. */
export function sourceFor(section: Section): Citation {
  const page = section.page ? ` · p.${section.page}` : '';
  const version = section.documentVersion ? ` · v${section.documentVersion}` : '';
  const effective = section.effectiveDate ? ` · effective ${section.effectiveDate}` : '';
  return {
    id: `${section.doc}#${section.slug}`,
    label: `${section.title} · ${section.heading}${page}${version}${effective}`,
    url: `/policy/${section.doc}#${section.slug}`,
  };
}

/**
 * Load every section named by the manifest.
 *
 * `today` decides which edition is current. It is a parameter rather than a call to the
 * clock so tests can ask what the corpus looked like on another date.
 */
export async function loadPolicyCorpus(options: { today?: string } = {}): Promise<LoadedPolicy> {
  const today = options.today ?? new Date().toISOString().slice(0, 10);
  const manifest = manifestSchema.parse(JSON.parse(await readFile('policies/manifest.json', 'utf8')));

  // Exactly one current version per document id, and it must be the newest effective date.
  const byDocument = new Map<string, PolicyDocument[]>();
  for (const doc of manifest.documents) byDocument.set(doc.documentId, [...(byDocument.get(doc.documentId) ?? []), doc]);
  for (const [documentId, versions] of byDocument) {
    const ordered = [...versions].sort((a, b) => a.effectiveDate.localeCompare(b.effectiveDate));
    const newest = ordered.at(-1)!;
    const current = ordered.filter(doc => !doc.supersededOn);
    if (current.length !== 1 || current[0] !== newest) {
      throw Error(`Manifest document ${documentId} must have exactly one current version, and it must be the newest`);
    }
  }

  const sections: Section[] = [];
  const digest = createHash('sha256').update(`embeddings-v1:${embeddingModel}:${embeddingDims}:manifest-${manifest.manifestVersion}`);
  for (const doc of manifest.documents) {
    const source = (await readFile(doc.source, 'utf8')).replace(/\r\n/g, '\n');
    const [header, ...parts] = source.trim().split(/^## /m);
    const title = (header ?? '').trim().replace(/^# /, '');
    if (!title || !parts.length) throw Error(`Invalid policy document: ${doc.documentId}`);
    const current = !doc.supersededOn && doc.effectiveDate <= today;
    const seen = new Set<string>();
    for (const part of parts) {
      const firstBreak = part.indexOf('\n');
      const heading = part.slice(0, firstBreak).trim();
      const body = part.slice(firstBreak + 1).trim();
      // Never send flagged or PII-bearing sections to retrieval/generation.
      if (firstBreak === -1 || !heading || !body || body.length > 1400 || isInjection(part) || redact(part).changed) {
        throw Error(`Invalid policy section in ${doc.documentId}`);
      }
      const page = doc.pages[heading];
      if (!page) throw Error(`Manifest ${doc.documentId} v${doc.version} has no page for section "${heading}"`);
      seen.add(heading);
      sections.push({
        id: sections.length + 1, slug: slugify(heading), heading, doc: doc.documentId, title: doc.title, body,
        page, documentVersion: doc.version, effectiveDate: doc.effectiveDate, supersededOn: doc.supersededOn,
        department: doc.department, accessLevel: doc.accessLevel, current, defaultCorpus: doc.defaultCorpus,
      });
    }
    for (const heading of Object.keys(doc.pages)) {
      if (!seen.has(heading)) throw Error(`Manifest ${doc.documentId} names a page for a missing section "${heading}"`);
    }
    digest.update(doc.documentId).update(doc.version).update(source);
  }
  return { sections, documents: manifest.documents, collection: `helpdesk_${digest.digest('hex').slice(0, 16)}`, today };
}

/**
 * The corpus the legacy pipeline and the tooling have always used: current, default,
 * unrestricted sections only. Superseded editions and restricted documents are excluded,
 * so adding them to the manifest does not change what the old pipeline sees.
 */
export async function corpus() {
  const loaded = await loadPolicyCorpus();
  const sections = loaded.sections.filter(section => section.current && section.defaultCorpus && section.accessLevel === 'internal');
  return { sections, collection: loaded.collection };
}
