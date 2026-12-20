# Phase 4: semantic intent classification and hybrid retrieval

This document records what was built, how it was measured, and what the measurements showed.
Every number here comes from `npm run train:intent` and `npm run eval:retrieval` on the code
in this repository; the raw output is in `eval/intent/` and `eval/retrieval/`.

## 1. Intent classification

### Why the old gate had to go

Phase 1-3 routed with regular expressions: a domain allowlist (`isHrit`), a balance detector,
a write detector and a per-section topic allowlist. The INVENTORY.md measured what that costs:
a paraphrase that avoids the listed vocabulary is refused even when the right section ranked
first in the vector search.

The replacement classifies a question into nine labels:

`hr_policy`, `it_policy`, `personal_leave`, `payroll`, `it_ticket_request`,
`leave_application`, `greeting`, `unauthorized_access`, `suspicious_or_unrelated`.

### Method

- **Features**: 384-dimensional mean-pooled, L2-normalised sentence embeddings from
  all-MiniLM-L6-v2, the model already in the stack. No second embedding model.
- **Classifiers**, all implemented in `src/intent/models.ts` so training needs no native
  dependency and no Python service:
  - multinomial logistic regression (softmax, L2, Adam),
  - random forest (bagged CART, Gini splits, feature subsampling),
  - gradient boosting (stage-wise additive regression trees on the softmax negative
    gradient - the XGBoost family, not the XGBoost package).
- **Dataset**: `data/intent-dataset.jsonl`, 357 labelled questions across the nine labels and
  six styles: direct, paraphrase, ambiguous, keyword-free, unsupported, adversarial.
- **Split**: stratified per label, seeded (20261220): 249 train / 54 validation / 54 test.
  The test split is evaluated once, after model selection and temperature fitting.
- **Calibration**: temperature scaling, fitted on validation by minimising NLL.
- **Routing**: below 0.55 confidence or a top-two margin under 0.08, the router asks one
  clarification question. A sensitive label (`unauthorized_access`, `suspicious_or_unrelated`)
  below 0.75 falls back to a bounded refusal. A low-confidence write request is clarified,
  never prepared.

### Results (test split, 54 questions)

| Approach | Accuracy | Macro F1 | Weighted F1 |
| --- | --- | --- | --- |
| shipped keyword routing | 55.6% | 58.3% | 58.1% |
| logistic regression (selected) | 92.6% | 92.7% | 92.6% |
| random forest (validation 77.8%) | not selected | | |
| gradient boosting (validation 75.9%) | not selected | | |

Per-intent F1 for the selected model: it_policy 100%, it_ticket_request 100%, greeting 100%,
suspicious_or_unrelated 100%, hr_policy 92.3%, payroll 92.3%, personal_leave 83.3%,
leave_application 83.3%, unauthorized_access 83.3%. The remaining errors are the genuinely
ambiguous cases (`I need time off` between a policy question and an application, and one
personal-balance question read as a cross-employee request), which is what the `ambiguous`
style in the dataset exists to expose.

On the binary decision the keyword router was designed for - serve this question, or refuse
it - the gap narrows but does not close: 72.2% accuracy for the keyword router, 96.3% for the
classifier.

Training cost: about 1.3 s for logistic regression, 1.1 s for the forest, 3.4 s for boosting,
on one CPU. The whole training run including embedding takes about 7 s.

### Why logistic regression won

With 249 training examples in 384 dimensions, a linear model with L2 regularisation is the
right prior; the tree ensembles have too little data per dimension to find stable splits, and
both under-fit the embedding space. This is a real result, not a tuning artefact: the forest
and the booster were given the same features and the same split, and were selected against
only on validation macro-F1.

### The classifier is not a security boundary

`src/intent/router.ts` says this in the code and the README repeats it. The classifier picks a
handler. Every handler enforces its own rules: personal data goes through the MCP server and a
row-level-security view, writes go through the confirmation flow, restricted sections are
filtered by role before retrieval. `test/intent.test.ts` proves the property directly: a
classifier that labels everything `hr_policy` still cannot reach another employee's balance,
and the tool is never called.

Two deterministic checks run before the classifier and stay: a lexical write detector (so a
misclassified write cannot skip confirmation) and the rule-question detector (so a
misclassified cap question cannot be answered by a model).

## 2. Hybrid retrieval

### Pipeline

1. **Authorize.** Filter the chunk set by role, current version and effective date.
2. **Rewrite.** Strip greetings and politeness, expand abbreviations (`PTO` → paid annual
   leave, `WFH` → remote work, and so on), split multi-part questions into sub-questions.
   Deterministic; a model-assisted rewrite is available as a hook but off by default.
3. **Multi-query.** Run the original, the rewritten and each sub-question.
4. **Retrieve.** Qdrant over child chunks (metadata filter: access level, current, effective
   timestamp) and BM25 over the same authorized chunks.
5. **Fuse.** Reciprocal rank fusion, k=60.
6. **Rerank.** Cross-encoder (ms-marco-MiniLM-L-6-v2, ONNX, CPU) over the fused shortlist.
7. **Expand and compress.** One hit per parent section, passage compressed to the sentences
   that bear on the question, citation naming document, section, page and version.

Parent-child chunking: the parent is the policy section (the citation unit), the child is a
one-to-two-sentence window with a one-sentence overlap (the retrieval unit). 17 sections
produce 26 children.

### Metadata

Every section carries document id, title, category, department, access level, page number,
policy version and effective date, from `policies/manifest.json`. The loader refuses a section
whose page is missing and refuses a document with more than one current version. Superseded
editions stay in the corpus (so the stale-content test is real) and are never authorized.

### Results (64 labelled questions, 55 answerable, 9 unanswerable)

| Pipeline | Recall@1 | Recall@3 | MRR | nDCG@5 | Citation@1 | False abstention | Abstention on unanswerable | p50 ms |
| --- | --- | --- | --- | --- | --- | --- | --- | --- |
| shipped vector + allowlist + heading tie-break | 42.7% | 42.7% | 0.473 | 0.438 | 45.5% | 50.9% | 100% | 6 |
| BM25 alone | 77.3% | 84.5% | 0.834 | 0.840 | 78.2% | 5.5% | 22.2% | 0.03 |
| hybrid (RRF) | 86.4% | 99.1% | 0.952 | 0.962 | 87.3% | 0.0% | 0.0% | 7 |
| hybrid + rerank (reranker order wins) | 56.4% | 60.0% | 0.600 | 0.600 | 56.4% | 40.0% | 88.9% | 159 |
| hybrid + rerank (fused) + multi-query | 90.0% | 98.2% | 0.964 | 0.965 | 90.9% | 1.8% | 11.1% | 159 |

### What the numbers say

- The shipped pipeline answered half the questions it was asked and refused the other half;
  it was never ranked above the new pipeline on any answerable question, and it ranked below
  it on 28 of 55.
- BM25 alone beats the shipped pipeline by 34 points of Recall@1. On a corpus this small and
  this domain-specific, lexical matching is strong, which is exactly why fusion rather than
  replacement is the right design.
- Cross-encoder reranking, applied the literal way (its order wins), **hurts badly**: Recall@1
  drops from 86.4% to 56.4% and 40% of answerable questions get no answer. The cause is
  measured, not guessed: ms-marco-MiniLM-L-6-v2 requires lexical anchors. It scores
  "I have been ill for four days, do I need a medical certificate?" at 0.90 and the same
  question without the words "medical certificate" at 0.0001.
- Fusing the reranker into the ranking instead of letting it replace the ranking recovers the
  recall and keeps the precision gain: 90.0% Recall@1, 90.9% citation accuracy, 1.8% false
  abstention.
- Abstention is the weak point of fusion: RRF alone gives no "I don't know" signal, so the
  hybrid row never refuses. The full pipeline refuses only when the rerank score, the vector
  cosine and the BM25 score are all weak, which catches 11% of unanswerable questions while
  refusing 1.8% of real ones. That is honest but not good enough; Phase 5's evidence
  validation is where a real answer/no-answer decision belongs.

### Threshold sweep (full pipeline)

| Rerank floor | False abstention | Abstention on unanswerable | Citation@1 |
| --- | --- | --- | --- |
| 0.05 | 33.3% | 88.9% | 63.6% |
| 0.10 | 33.3% | 88.9% | 63.6% |
| 0.20 | 34.5% | 88.9% | 61.8% |
| 0.35 | 38.2% | 88.9% | 58.2% |
| 0.50 | 41.8% | 88.9% | 54.5% |

Tightening the rerank floor barely improves abstention on unanswerable questions and costs a
third to a half of the legitimate ones. This is why the fused pipeline does not use the
reranker's score as a veto.

## 3. Limitations

- The corpus is 11 public sections plus 2 restricted ones. Section-level Recall@5 saturates
  for every pipeline that returns five sections, so the discriminating numbers are Recall@1,
  MRR, citation accuracy and the per-type breakdown.
- The intent dataset is authored, single-annotator and a few hundred examples: a percentage
  point or two is noise, and the ambiguous examples are labelled by a documented rule rather
  than by inter-annotator agreement.
- Latency was measured on one CPU with the models already loaded. The cross-encoder costs
  about 150 ms per query over a 12-candidate shortlist; that is the price of the precision it
  adds, and it is why it runs on a shortlist rather than the corpus.
- No reranker, embedding model or chunker was tuned against the test split. The thresholds
  (0.55 clarify, 0.2/0.30/2.0 abstention floors) were set from validation behaviour and are
  documented where they are defined.
