import { z } from 'zod';
import { dims, featureVector, terms, stripMarkup } from './policies.js';
import type { Section } from './types.js';

const qdrantResults = z.object({ result: z.object({ points: z.array(z.object({ id: z.number().int(), score: z.number() })) }) });
const topics: Record<string, RegExp> = {
  'annual-leave-entitlement': /\b(?:leave|pto|vacation)\b.*\b(?:entitl\w*|full[- ]time|part[- ]time|per (?:calendar )?year|allot\w*|allow\w*)\b|\b(?:entitl\w*|full[- ]time|part[- ]time|per (?:calendar )?year|how many|days of)\b.*\b(?:leave|pto|vacation)\b/i,
  'requesting-annual-leave': /(?=.*\b(?:leave|pto|vacation)\b)(?=.*\b(?:request\w*|apply|submit|notice|in advance|book)\b)/i,
  'sick-leave-and-medical-certificates': /\b(?:sick|medical certificate|doctor.s note|illness)\b/i,
  'annual-leave-carryover': /\b(?:carry\s*over|roll\s*over|carry .*? leave|unused (?:annual )?leave|carried (?:leave|days))\b/i,
  'remote-work': /\b(?:remote\w*|work from home|wfh)\b/i,
  'business-expense-reimbursement': /\b(?:expense\w*|reimburs\w*|itemized receipt|business receipt)\b/i,
  'password-reset': /(?=.*\b(?:password|mfa|account)\b)(?=.*\b(?:forgot|reset|locked|recovery|lost|recover|verification)\b)/i,
  'vpn-setup': /\bvpn\b/i,
  'software-installation': /(?=.*\b(?:software|app|application)\b)(?=.*\b(?:install\w*|approv\w*|request\w*)\b)/i,
  'lost-or-stolen-laptop': /(?=.*\b(?:laptop|notebook|company device|work computer)\b)(?=.*\b(?:lost|missing|stolen|theft)\b)/i,
  'suspicious-email': /\b(?:phishing|suspicious (?:email|message))\b/i,
};
const unsupported = /\b(?:parental|paternity|maternity|adoption|bereavement|sabbatical|military|jury duty|unpaid leave|tax|visa|medical insurance|health insurance|expense limits?|reimbursement cap|vpn error|holiday calendar)\b/i;
export type PolicySearch = (question: string) => Promise<Section[]>;
export async function qdrantSearch(url: string, collection: string, sections: Section[]): Promise<PolicySearch> {
  const base = url.replace(/\/+$/, '');
  const path = `/collections/${collection}`;
  const call = (route: string, method: string, data?: unknown) => fetch(base + route, {
    method, headers: { 'Content-Type': 'application/json' }, body: data === undefined ? undefined : JSON.stringify(data),
    redirect: 'error', signal: AbortSignal.timeout(4500),
  });
  let ready = false;
  for (let attempt = 0; attempt < 20; attempt++) {
    try { ready = (await call('/readyz', 'GET')).ok; } catch { /* Wait for Compose startup. */ }
    if (ready) break;
    await new Promise(resolve => setTimeout(resolve, 1000));
  }
  if (!ready) throw Error('Qdrant is not ready');
  const exists = await call(path, 'GET');
  if (exists.status === 404) {
    const created = await call(path, 'PUT', { vectors: { size: dims, distance: 'Cosine' } });
    if (!created.ok && created.status !== 409) throw Error('Could not create policy collection');
  } else if (!exists.ok) throw Error('Could not inspect policy collection');
  const indexed = await call(`${path}/points?wait=true`, 'PUT', { points: sections.map(section => ({
    id: section.id,
    // Give headings extra weight: policy body prose contains many generic terms.
    vector: featureVector(`${section.heading} ${section.heading} ${stripMarkup(section.body)}`),
    payload: { section: section.slug, title: section.title, document: section.doc, text: section.body },
  })) });
  if (!indexed.ok) throw Error('Could not index policy sections');
  const byId = new Map(sections.map(section => [section.id, section]));
  return async question => {
    if (unsupported.test(question)) return [];
    const response = await call(`${path}/points/query`, 'POST', {
      query: featureVector(question), limit: Math.min(8, sections.length), with_payload: false,
    });
    if (!response.ok) throw Error('Policy retrieval unavailable');
    const result = qdrantResults.parse(await response.json());
    const queryTerms = new Set(terms(question));
    const ranked = result.result.points.flatMap(hit => {
      const section = byId.get(hit.id);
      // A plausible vector hit alone is not enough; require a supported topic
      // and at least one shared term. Never let vector-store payload author text or links.
      if (!section || !topics[section.slug]?.test(question) || hit.score < 0.05) return [];
      const headingTerms = new Set(terms(section.heading));
      const shared = [...queryTerms].filter(term => headingTerms.has(term)).length;
      return shared > 0 ? [{ section, rank: hit.score + 0.08 * shared }] : [];
    }).sort((a,b) => b.rank - a.rank || a.section.id - b.section.id);
    // One cited policy section per question keeps the demo's evidence easy to check.
    return ranked.slice(0,1).map(candidate => candidate.section);
  };
}
