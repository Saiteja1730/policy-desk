# Retrieval

Retrieval answers one question: which policy sections may this employee see, and which of them
supports an answer to this question. The order of operations is the design.

```mermaid
flowchart LR
  Q[question] --> RW[rewrite + multi-query]
  RW --> AU{authorize by role,<br/>version, effective date}
  AU --> V[vector search<br/>Qdrant + payload filter]
  AU --> B[BM25 over authorized chunks]
  V --> F[reciprocal rank fusion]
  B --> F
  F --> RR[cross-encoder rerank<br/>fused, not replacing]
  RR --> P[parent section + compressed passage]
  P --> J{evidence sufficient?}
  J -->|no, attempts left| RW2[rewrite from what was found] --> AU
  J -->|yes| C[citation: document, section, page, version]
```

## Authorization first

A section the role cannot read is removed before anything is embedded, indexed, ranked or
reranked. It is filtered out of the chunk set that BM25 searches, sent to Qdrant as a payload
filter on access level and active version, and checked again on the way out. Three checks
because the cost of one being wrong is a leak.

Access levels: `internal` (everyone), `hr_only` (HR administrators), `it_only` (IT
administrators). The auditor role sees `internal` only.

## Parent-child chunking

Documents are split into parent sections (the citation unit) and child chunks (the retrieval
unit, with overlap). Ranking happens on children, so a precise match is found; the answer and
the citation come from the parent, so the reader gets a complete section with a page number.
`CHUNKER_VERSION` is part of the cache key, so changing the chunker invalidates cached results
rather than silently mixing two chunkings.

## Hybrid retrieval, and why the reranker is fused

Vector search alone missed paraphrases that did not share vocabulary with the policy; BM25
alone missed paraphrases entirely but was excellent on exact terms and numbers. Reciprocal
rank fusion combines the two ranked lists without needing comparable scores.

The cross-encoder has two modes, and the choice was measured rather than assumed:

- **replace**: the reranker's order wins. Highest precision when it is right, and it loses
  recall when it does not recognise a legitimate paraphrase.
- **fuse** (the default): the reranker becomes one more ranked list inside RRF. A confident
  reranker reorders the top; a reranker that dislikes a paraphrase cannot delete a section
  both retrievers ranked first.

`eval/rag/results.json` shows the consequence: `hybrid_rerank` (replace) loses recall against
`hybrid`, while the full corrective pipeline recovers it. That is reported rather than hidden.

## Evidence validation

Before an answer is composed, a verdict decides whether the evidence is sufficient:

- **Structural checks**: is there any evidence; does the question contain a concept the corpus
  never mentions (a temporal gap); do two *current* sections disagree on the same concept and
  unit.
- **A coverage judge**: a small logistic regression over MiniLM embeddings and six retrieval
  features, trained on `data/answerability-dataset.jsonl`, producing a probability that the
  corpus covers the topic.

Two current sections disagreeing on the same limit is treated as a contradiction and routed to
a human, not resolved by picking one.

## Correction

When the verdict is insufficient and the budget allows, the query is rewritten from what was
found (the headings and the uncovered concepts) and retrieval runs again. The merge keeps the
best hits across attempts, capped by a character budget. Bounds: 2 graph retrievals (max 3),
3 corrective attempts, 6000 characters.

## Citations

A citation names the document, section, page, version and effective date, and its URL resolves
to the section on the source page. For a generated answer, the contract checks every citation
against the sections actually retrieved for that request; a citation to a section that was not
retrieved is a validation failure, not a citation.

## What the cache may and may not do

Retrieval results are cached in Redis under a key that includes the question, the corpus epoch
and fingerprint, the employee's scope (a hash of employee id, role and allowed access levels),
and the retrieval configuration (method, limits, embedding model, chunker version, reranker).
Exact-key lookups only: a similar embedding is never enough to serve a cached answer, and a
question that asks for the employee's own records is never cached at all. Activation of a new
version increments the epoch and deletes entries from the old one.
