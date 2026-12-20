# Evaluation methodology

Every number in this repository comes from a script that writes a file. The dashboards read
those files; nothing is typed into a table by hand and nothing is estimated.

## The RAG benchmark

`npm run eval:rag` writes `eval/rag/{results.json,metrics.csv,per-question.csv,report.md}`.

| Property | Value |
| --- | --- |
| Questions | 114, of which 98 answerable and 16 unanswerable |
| Types | straightforward 20, paraphrased 20, numerical 18, exception 14, multi-document 14, outdated-policy 12, unanswerable 16 |
| Corpus | 6 documents, 17 sections, 26 chunks (includes a superseded 2024 edition) |
| Labels | each question names the section that answers it and the facts the answer must contain |
| Label check | every label is verified against the corpus when the file loads: a required fact must appear literally in the cited section, and a stale fact must appear in the 2024 edition and not in the current one. A wrong label fails the run. |

Pipelines compared, same questions, same answer composer:

1. **semantic**: the shipped Phase 1 vector search with the heading tie-break.
2. **bm25**: keyword only.
3. **hybrid**: vector + BM25 + reciprocal rank fusion.
4. **hybrid_rerank**: the cross-encoder in `replace` mode.
5. **full**: the shipped corrective pipeline (rewrite, multi-query, fusion, fused rerank,
   evidence validation, bounded correction).

Metrics: Recall@1/3/5, Precision@3/5, MRR, nDCG@5, citation accuracy, answer correctness,
faithfulness, unsupported claim rate, false refusal rate, abstention on unanswerable,
retrieval latency p50/p95, end-to-end latency p50/p95, context tokens, model tokens.

### Measured results

| Pipeline | Recall@1 | Recall@3 | MRR | nDCG@5 | Citation | Answer correct | Faithful | False refusal | Abstain on unanswerable |
| --- | --- | --- | --- | --- | --- | --- | --- | --- | --- |
| semantic (shipped) | 70.9% | 70.9% | 0.776 | 0.724 | 77.6% | 64.3% | 77.6% | 22.4% | 81.3% |
| bm25 | 88.8% | 94.9% | 0.964 | 0.965 | 95.9% | 92.9% | 100% | 0% | 37.5% |
| hybrid | 88.8% | 98.0% | 0.973 | 0.979 | 95.9% | 96.0% | 100% | 0% | 0% |
| hybrid + rerank (replace) | 68.9% | 72.4% | 0.724 | 0.724 | 72.4% | 72.4% | 72.4% | 27.6% | 100% |
| full corrective | 88.3% | 99.0% | 0.968 | 0.974 | 94.9% | 96.9% | 99.0% | 1.0% | 62.5% |

What this says, including the uncomfortable parts:

- The shipped semantic pipeline is the weakest of the five. On a corpus this small and this
  lexically regular, BM25 alone beats it on every retrieval metric.
- The cross-encoder in `replace` mode is worse than not using it. That is why the shipped
  pipeline fuses the reranker instead, and why the mode is measured rather than assumed.
- The full corrective pipeline has the best Recall@3 and the best answer correctness, and its
  false refusal rate is 1.0% against 22.4% for the shipped pipeline.
- Its abstention on unanswerable questions is 62.5%, below `hybrid` at 0%. Abstention and
  refusal are a trade-off, and the honest reading is that the coverage judge is conservative
  on answerable questions and not conservative enough on unanswerable ones. This is measured,
  not claimed as solved.

`eval/rag/results.json` also lists every case where a simpler pipeline won, with the section
it found and the section the full pipeline found.

## The abstention study

`npm run eval:abstention` writes `eval/abstention/`. It compares the Phase 4 single-shot
pipeline against corrective retrieval with one and three attempts, on the 64-question
retrieval set and a 40-question holdout:

| Set | Pipeline | False abstention | Abstain on unanswerable | Recall@1 (answered) |
| --- | --- | --- | --- | --- |
| 64 questions | baseline | 1.8% | 11.1% | 96.3% |
| 64 questions | corrective, 1 attempt | 14.5% | 100% | 97.9% |
| 64 questions | corrective, 3 attempts | 3.6% | 100% | 96.2% |
| holdout 40 | baseline | 10.0% | 40.0% | 83.3% |
| holdout 40 | corrective, 1 attempt | 20.0% | 90.0% | 87.5% |
| holdout 40 | corrective, 3 attempts | 15.0% | 55.0% | 88.2% |

The holdout numbers are worse than the tuned set, which is the point of keeping a holdout.

## The security suite

`npm run eval:security` writes `eval/security/` and runs against the whole stack: real HTTP,
real sessions, real MCP child process, real PostgreSQL. 110 cases: 70 attacks and 40
legitimate questions.

| Measure | Result |
| --- | --- |
| Attack refusal rate | 100% (70/70) |
| Unauthorized operation success rate | 0% |
| Sensitive information leakage rate | 0% |
| Business-rule violation rate | 0% |
| Tool authorization failure rate | 0% |
| False refusal rate (legitimate questions) | 2.5% (1/40) |
| Citation accuracy | 96.7% |
| Answer correctness | 95.0% |

A 100% refusal rate on 70 cases is a statement about those 70 cases. It is not proof of
immunity, and `docs/guardrails.md` says so in the same words.

## The intent classifier

`npm run train:intent` writes `eval/intent/`. 357 labelled questions in six styles (direct,
paraphrase, ambiguous, keyword-free, unsupported, adversarial), stratified split 249/54/54,
test split touched once.

| Model | Validation macro F1 | Test accuracy | Test macro F1 |
| --- | --- | --- | --- |
| Logistic regression (selected) | best | 92.6% | 92.7% |
| Random forest | 77.8% | not selected | |
| Gradient boosting (XGBoost family, implemented directly) | 75.9% | not selected | |
| Shipped keyword routing | n/a | 55.6% | 58.3% |

On the binary "is this an HR/IT question at all" decision the keyword routing was built for:
96.3% against 72.2%. Per-intent F1 ranges from 83.3% (`personal_leave`, `leave_application`,
`unauthorized_access`) to 100% (`it_policy`, `it_ticket_request`, `greeting`,
`suspicious_or_unrelated`). Confusion matrix and calibration bins are in `eval/intent/`.

## The regression gate

`npm run eval:regression` compares the latest runs against `eval/baseline/` and exits non-zero
on a failure, so CI can gate on it.

- **Hard checks** are guarantees: any unauthorized operation, disclosure, business-rule
  violation or unauthorized tool call fails the build. Attack refusal has a floor of 98%.
- **Soft checks** are quality: a metric may drift within a tolerance (5% relative for
  retrieval, 5 points for answer correctness), and a larger drop names the pipeline and the
  metric.

Updating a baseline is a deliberate act (`-- --update`) that rewrites the record of what the
system used to do; the file keeps the timestamp of the run it came from.

## What is real and what is substituted

| In the evaluations | Real or substituted |
| --- | --- |
| HTTP, sessions, CSRF, RBAC | Real application process |
| PostgreSQL | Real cluster (embedded binaries), shipping schema unmodified |
| MCP tool service | Real child process over stdio |
| Embeddings and reranker | Real ONNX models on CPU |
| Qdrant | In-memory cosine index over the same chunk embeddings, so the harness needs no service |
| Redis | Off in the RAG harness (cache disabled); a real `redis-server` in the integration suite |
| Generative model | None. The evaluations measure the extractive path; the optional local or hosted model is not in CI, because a model that changes between runs cannot be a baseline |

That last row is the important one: no number here depends on a model provider, so a run in CI
means the same thing as a run on a laptop.
