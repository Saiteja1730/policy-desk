import { readFile } from 'node:fs/promises';
import { createHash } from 'node:crypto';
import type { Citation, Section } from './types.js';
import { isInjection, redact } from './guardrails.js';

const docs = ['hr-leave', 'hr-workplace', 'it-access', 'it-devices'] as const;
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
const slugify = (s: string) => s.toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-|-$/g, '');
export const stripMarkup = (s: string) => s.replaceAll('**', '');
export function sourceFor(section: Section): Citation {
  return { id: `${section.doc}#${section.slug}`, label: `${section.title} · ${section.heading}`,
    url: `/policy/${section.doc}#${section.slug}` };
}
export async function corpus() {
  const sections: Section[] = [];
  const digest = createHash('sha256').update('features-v1-dim256');
  for (const doc of docs) {
    const source = (await readFile(`policies/${doc}.md`, 'utf8')).replace(/\r\n/g, '\n');
    const [header, ...parts] = source.trim().split(/^## /m);
    const title = (header ?? '').trim().replace(/^# /, '');
    if (!title || !parts.length) throw Error(`Invalid policy document: ${doc}`);
    for (const part of parts) {
      const firstBreak = part.indexOf('\n');
      const heading = part.slice(0, firstBreak).trim();
      const body = part.slice(firstBreak + 1).trim();
      // Never send flagged or PII-bearing sections to retrieval/generation.
      if (firstBreak === -1 || !heading || !body || body.length > 1400 || isInjection(part) || redact(part).changed) {
        throw Error(`Invalid policy section in ${doc}`);
      }
      sections.push({ id: sections.length + 1, slug: slugify(heading), heading, doc, title, body });
    }
    digest.update(doc).update(source);
  }
  return { sections, collection: `helpdesk_${digest.digest('hex').slice(0, 16)}` };
}
export const dims = 256;
export function featureVector(text: string) {
  const vec = Array<number>(dims).fill(0);
  for (const [term, weight] of terms(text).flatMap((term, i, all): [string, number][] => i < all.length - 1 ? [[term, 1], [`${term}_${all[i+1]}`, 0.45]] : [[term, 1]])) {
    const key = createHash('sha256').update(term).digest().readUInt32BE(0);
    const bucket = key % dims;
    vec[bucket] = (vec[bucket] ?? 0) + (key & 256 ? weight : -weight);
  }
  const norm = Math.hypot(...vec);
  return norm ? vec.map(value => value / norm) : vec;
}
