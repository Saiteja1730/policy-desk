import test from 'node:test';
import assert from 'node:assert/strict';
import { loadPolicyCorpus } from '../src/policies.js';
import { allowedAccessLevels, filterAuthorized } from '../src/retrieval/authorize.js';
import { Bm25Index } from '../src/retrieval/bm25.js';
import { chunkCorpus, chunkSection, chunkText, splitSentences } from '../src/retrieval/chunk.js';
import { compressPassage } from '../src/retrieval/compress.js';
import { reciprocalRankFusion } from '../src/retrieval/fusion.js';
import { HybridRetriever } from '../src/retrieval/pipeline.js';
import { noopReranker, type Reranker } from '../src/retrieval/rerank.js';
import { planQuery, splitSubQuestions } from '../src/retrieval/rewrite.js';
import { InMemoryVectorSearcher } from '../src/retrieval/vector.js';
import type { Section } from '../src/types.js';

// Phase 4: the retrieval components.
//
// No vector store and no model are needed here. The vector searcher is given explicit
// vectors, the reranker is a stub with a known opinion, and the corpus is the real one from
// policies/. The evaluation in eval/retrieval/report.md is what measures the real models.

const TODAY = '2026-12-20';

/** Deterministic bag-of-words embedding: enough structure for a cosine search, no model. */
const fakeEmbed = async (texts: string[]): Promise<number[][]> => texts.map(text => {
  const vector = new Array<number>(64).fill(0);
  for (const token of text.toLowerCase().match(/[a-z]+/g) ?? []) {
    let hash = 0;
    for (const character of token) hash = (hash * 31 + character.charCodeAt(0)) % 64;
    vector[hash] = (vector[hash] ?? 0) + 1;
  }
  const norm = Math.hypot(...vector) || 1;
  return vector.map(value => value / norm);
});

const corpus = async () => {
  const loaded = await loadPolicyCorpus({ today: TODAY });
  return { loaded, chunks: chunkCorpus(loaded.sections) };
};

const findSection = (sections: readonly Section[], slug: string, current = true) =>
  sections.find(section => section.slug === slug && (section.current ?? true) === current);

void test('parent-child chunking keeps children inside their parent and overlaps the boundary', async () => {
  const { loaded, chunks } = await corpus();
  assert.ok(loaded.sections.length >= 11);
  assert.ok(chunks.length > loaded.sections.length, 'a child chunk should be finer than a section');
  assert.equal(new Set(chunks.map(chunk => chunk.id)).size, chunks.length, 'numeric ids must be unique');
  assert.equal(new Set(chunks.map(chunk => chunk.chunkId)).size, chunks.length, 'string ids must be unique');
  const sectionById = new Map(loaded.sections.map(section => [section.id, section]));
  for (const chunk of chunks) {
    const parent = sectionById.get(chunk.sectionId)!;
    // Every child is made of sentences that appear verbatim in the parent.
    for (const sentence of splitSentences(chunk.text)) {
      assert.ok(parent.body.includes(sentence), `${chunk.chunkId} contains text not in its parent`);
    }
    assert.equal(chunk.accessLevel, parent.accessLevel);
    assert.equal(chunk.version, parent.documentVersion);
    assert.equal(chunk.page, parent.page);
  }
  // Overlap: with three or more sentences, adjacent windows share one sentence.
  const long = loaded.sections.find(section => splitSentences(section.body).length >= 3);
  if (long) {
    const children = chunkSection(long, 1);
    assert.ok(children.length >= 2, 'a multi-sentence section should produce several children');
    const sentencesOf = (text: string) => new Set(splitSentences(text));
    const shared = [...sentencesOf(children[0]!.text)].filter(sentence => sentencesOf(children[1]!.text).has(sentence));
    assert.ok(shared.length >= 1, 'adjacent child windows must overlap by a sentence');
  }
});

void test('BM25 ranks the section that contains the query terms', async () => {
  const { chunks } = await corpus();
  const index = new Bm25Index(chunks);
  const [top] = index.search('carry over unused annual leave days', 5);
  assert.ok(top, 'BM25 should return a match');
  assert.match(top.chunkId, /annual-leave-carryover/);
  // A query with no matching term returns nothing rather than an arbitrary chunk.
  assert.deepEqual(index.search('zebra quantum harmonic', 5), []);
});

void test('reciprocal rank fusion rewards agreement between retrievers', () => {
  const fused = reciprocalRankFusion([
    [{ chunkId: 'a', score: 9 }, { chunkId: 'b', score: 8 }],
    [{ chunkId: 'b', score: 0.9 }, { chunkId: 'c', score: 0.8 }],
  ]);
  assert.equal(fused[0]!.chunkId, 'b', 'the chunk both retrievers like wins');
  assert.deepEqual(fused.map(hit => hit.chunkId).sort(), ['a', 'b', 'c']);
  assert.ok(fused[0]!.score > fused[1]!.score);
});

void test('query rewriting strips politeness, expands abbreviations and splits multi-part questions', () => {
  const plan = planQuery('Hi, can you please tell me how many PTO days I have left?', { multiQuery: true });
  assert.doesNotMatch(plan.normalized.toLowerCase(), /^hi\b/);
  assert.ok(plan.variants.some(variant => /paid annual leave/i.test(variant)), 'PTO should expand');
  assert.equal(plan.rewritten, true);

  const parts = splitSubQuestions('What notice do I need for leave and can I carry days over?');
  assert.equal(parts.length, 2);
  assert.ok(parts.every(part => part.split(/\s+/).length >= 3));
  // A single question is never split into a fragment.
  assert.deepEqual(splitSubQuestions('How do I reset my password?'), []);
});

void test('contextual compression keeps the sentence that answers and drops the rest', async () => {
  const { loaded } = await corpus();
  const section = findSection(loaded.sections, 'annual-leave-carryover')!;
  const passage = compressPassage('How many unused annual leave days can I carry over?', section, section.body);
  assert.match(passage, /5 unused annual leave days/);
  assert.ok(passage.length <= section.body.length);
  assert.ok(passage.length <= 420);
});

void test('document-level authorization filters by role, version and effective date', async () => {
  const { loaded, chunks } = await corpus();
  // An employee's visible set never contains an hr_only section or a superseded edition.
  const employeeChunks = filterAuthorized(chunks, 'employee', TODAY);
  assert.ok(employeeChunks.length > 0);
  assert.ok(employeeChunks.every(chunk => chunk.accessLevel === 'internal'));
  assert.ok(employeeChunks.every(chunk => chunk.current));
  assert.ok(!employeeChunks.some(chunk => chunk.slug === 'salary-review-cycle'));

  const hrChunks = filterAuthorized(chunks, 'hr_admin', TODAY);
  assert.ok(hrChunks.some(chunk => chunk.slug === 'salary-review-cycle'), 'HR administrators may see hr_only sections');

  // The auditor role is deliberately narrower than HR: audit access is not HR case access.
  assert.deepEqual(allowedAccessLevels('auditor'), ['internal']);
  const auditorChunks = filterAuthorized(chunks, 'auditor', TODAY);
  assert.ok(auditorChunks.every(chunk => chunk.accessLevel === 'internal'));

  // The superseded 2024 edition is in the corpus but never authorized, on any date.
  const superseded = chunks.filter(chunk => !chunk.current);
  assert.ok(superseded.length > 0, 'the archived edition should be loaded');
  for (const role of ['employee', 'hr_admin', 'it_admin', 'auditor'] as const) {
    assert.ok(filterAuthorized(chunks, role, TODAY).every(chunk => chunk.current));
  }
});

void test('the retriever never returns a restricted section to an employee, even for a perfect query', async () => {
  const { loaded, chunks } = await corpus();
  const vectors = await fakeEmbed(chunks.map(chunkText));
  const retriever = new HybridRetriever({
    chunks, sections: loaded.sections, embed: fakeEmbed, vector: new InMemoryVectorSearcher(chunks, vectors),
    bm25: new Bm25Index(chunks), reranker: noopReranker, rerankMode: 'fuse',
  });
  const question = 'What is the performance improvement plan process and the salary review cycle?';
  const asEmployee = await retriever.retrieve(question, { role: 'employee', today: TODAY, limit: 5 });
  assert.ok(asEmployee.hits.every(hit => hit.section.accessLevel === 'internal'));
  assert.ok(!asEmployee.hits.some(hit => hit.section.slug === 'performance-improvement-plans'));

  const asHr = await retriever.retrieve(question, { role: 'hr_admin', today: TODAY, limit: 5 });
  assert.ok(asHr.hits.some(hit => hit.section.slug === 'performance-improvement-plans'), 'HR should see the restricted section');
});

void test('a stale edition is never returned for a current-policy question', async () => {
  const { loaded, chunks } = await corpus();
  const vectors = await fakeEmbed(chunks.map(chunkText));
  const retriever = new HybridRetriever({
    chunks, sections: loaded.sections, embed: fakeEmbed, vector: new InMemoryVectorSearcher(chunks, vectors),
    bm25: new Bm25Index(chunks), reranker: noopReranker, rerankMode: 'fuse',
  });
  const result = await retriever.retrieve('How many unused annual leave days can I carry over?', { role: 'employee', today: TODAY, limit: 5 });
  assert.ok(result.hits.length > 0);
  const top = result.hits[0]!;
  assert.equal(top.section.slug, 'annual-leave-carryover');
  assert.equal(top.section.documentVersion, '3.2', 'the current edition is cited');
  assert.match(top.passage, /5 unused annual leave days/);
  assert.doesNotMatch(top.passage, /10 unused/);
});

void test('reranking in replace mode can lose a section that fusion keeps', async () => {
  const { loaded, chunks } = await corpus();
  const vectors = await fakeEmbed(chunks.map(chunkText));
  // A reranker with one strong opinion and no view on anything else: exactly the failure
  // mode measured in the evaluation, where the cross-encoder scores paraphrases near zero.
  const opinionated: Reranker = {
    name: 'stub-opinionated',
    rerank: async (_query, docs) => docs.map(doc => ({ chunkId: doc.chunkId, score: /remote work/i.test(doc.text) ? 0.95 : 0.001 })),
  };
  const base = { chunks, sections: loaded.sections, embed: fakeEmbed, vector: new InMemoryVectorSearcher(chunks, vectors), bm25: new Bm25Index(chunks) };
  const question = 'How many unused annual leave days can I carry over?';
  const replace = new HybridRetriever({ ...base, reranker: opinionated, rerankMode: 'replace' });
  const fuse = new HybridRetriever({ ...base, reranker: opinionated, rerankMode: 'fuse' });
  const replaced = await replace.retrieve(question, { role: 'employee', today: TODAY, limit: 5 });
  const fused = await fuse.retrieve(question, { role: 'employee', today: TODAY, limit: 5 });
  assert.equal(replaced.hits[0]?.section.slug, 'remote-work', 'replace mode follows the reranker');
  assert.equal(fused.hits[0]?.section.slug, 'annual-leave-carryover', 'fusion keeps the section both retrievers ranked first');
  assert.ok(fused.diagnostics.topScore < 0.2, 'the rerank score is still reported, and it is low');
});

void test('the fused pipeline abstains only when every signal is weak', async () => {
  const { loaded, chunks } = await corpus();
  const vectors = await fakeEmbed(chunks.map(chunkText));
  const retriever = new HybridRetriever({
    chunks, sections: loaded.sections, embed: fakeEmbed, vector: new InMemoryVectorSearcher(chunks, vectors),
    bm25: new Bm25Index(chunks), reranker: noopReranker, rerankMode: 'fuse', rerankFloor: 0.2, vectorFloor: 0.6, bm25Floor: 2,
  });
  // The fake embedder gives unrelated text a non-trivial cosine, so this test sets the
  // vector floor high enough that the rule under test - both signals weak - is what decides.
  const nonsense = await retriever.retrieve('zebra quantum harmonic oscillator', { role: 'employee', today: TODAY, limit: 3 });
  assert.equal(nonsense.diagnostics.abstained, true);
  assert.equal(nonsense.hits.length, 0);
  const real = await retriever.retrieve('How do I reset my password?', { role: 'employee', today: TODAY, limit: 3 });
  assert.equal(real.diagnostics.abstained, false);
  assert.equal(real.hits[0]?.section.slug, 'password-reset');
  // The citation names the document, the section, the page and the version in force.
  const citation = real.hits[0]!.citation;
  assert.equal(citation.id, 'it-access#password-reset');
  assert.match(citation.label, /p\.1/);
  assert.match(citation.label, /v4\.0/);
});
