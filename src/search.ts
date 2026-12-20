import { z } from 'zod';
import { terms, stripMarkup } from './policies.js';
import { embed as embedWithModel, embeddingDims } from './embed.js';
import type { Section } from './types.js';

const qdrantResults = z.object({ result: z.object({ points: z.array(z.object({ id: z.number().int(), score: z.number() })) }) });
const collectionInfo = z.object({ result: z.object({ config: z.object({ params: z.object({ vectors: z.object({ size: z.number().int() }) }) }) }) });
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
// Cosine floor for all-MiniLM-L6-v2: a supported question against its own section
// scores about 0.5 to 0.8, while unrelated sections stay below 0.25.
const minScore = 0.3;
const rerankWeight = 0.06;
export type PolicySearch = (question: string) => Promise<Section[]>;
export type Embedder = (texts: string[]) => Promise<number[][]>;

// The topic allowlist, the similarity floor and the heading-overlap rerank are all
// applied here, so a plausible vector hit alone can never produce an answer.
export function selectSection(hits: readonly { id: number; score: number }[], sections: Section[], question: string): Section | undefined {
  const byId = new Map(sections.map(section => [section.id, section]));
  const queryTerms = new Set(terms(question));
  const ranked = hits.flatMap(hit => {
    const section = byId.get(hit.id);
    if (!section || !topics[section.slug]?.test(question) || hit.score < minScore) return [];
    const headingTerms = new Set(terms(section.heading));
    const shared = [...queryTerms].filter(term => headingTerms.has(term)).length;
    return [{ section, rank: hit.score + rerankWeight * shared }];
  }).sort((a, b) => b.rank - a.rank || a.section.id - b.section.id);
  // One cited policy section per question keeps the demo's evidence easy to check.
  return ranked[0]?.section;
}

export async function qdrantSearch(url: string, collection: string, sections: Section[], embed: Embedder = embedWithModel, apiKey?: string): Promise<PolicySearch> {
  const base = url.replace(/\/+$/, '');
  const path = `/collections/${collection}`;
  const call = (route: string, method: string, data?: unknown) => fetch(base + route, {
    method, headers: { 'Content-Type': 'application/json', ...(apiKey ? { 'api-key': apiKey } : {}) }, body: data === undefined ? undefined : JSON.stringify(data),
    redirect: 'error', signal: AbortSignal.timeout(4500),
  });
  let ready = false;
  for (let attempt = 0; attempt < 20; attempt++) {
    try { ready = (await call('/readyz', 'GET')).ok; } catch { /* Wait for Compose startup. */ }
    if (ready) break;
    await new Promise(resolve => setTimeout(resolve, 1000));
  }
  if (!ready) throw Error('Qdrant is not ready');
  const create = async () => {
    const created = await call(path, 'PUT', { vectors: { size: embeddingDims, distance: 'Cosine' } });
    if (!created.ok && created.status !== 409) throw Error('Could not create policy collection');
  };
  const exists = await call(path, 'GET');
  if (exists.status === 404) await create();
  else if (!exists.ok) throw Error('Could not inspect policy collection');
  else {
    // A collection left from an older vector space would fail every query; rebuild it.
    const current = collectionInfo.safeParse(await exists.json().catch(() => undefined));
    if (current.success && current.data.result.config.params.vectors.size !== embeddingDims) {
      await call(path, 'DELETE');
      await create();
    }
  }
  // Embed the indexed sections once at startup, with the same model that embeds questions.
  // Headings are repeated so their wording weighs more than generic policy prose.
  const vectors = await embed(sections.map(section => `${section.heading} ${section.heading} ${stripMarkup(section.body)}`));
  if (vectors.length !== sections.length || vectors.some(vector => vector.length !== embeddingDims)) throw Error('Policy embeddings are malformed');
  const indexed = await call(`${path}/points?wait=true`, 'PUT', { points: vectors.map((vector, index) => ({
    id: sections[index]?.id, vector, payload: {
      section: sections[index]?.slug, title: sections[index]?.title, document: sections[index]?.doc, text: sections[index]?.body,
    },
  })) });
  if (!indexed.ok) throw Error('Could not index policy sections');
  return async question => {
    if (unsupported.test(question)) return [];
    const [vector] = await embed([question]);
    if (!vector || vector.length !== embeddingDims) throw Error('Question embedding is malformed');
    const response = await call(`${path}/points/query`, 'POST', {
      query: vector, limit: Math.min(8, sections.length), with_payload: false,
    });
    if (!response.ok) throw Error('Policy retrieval unavailable');
    const result = qdrantResults.parse(await response.json());
    // Never let vector-store payload author text or links: the cited section comes from the local corpus.
    const section = selectSection(result.result.points, sections, question);
    return section ? [section] : [];
  };
}
