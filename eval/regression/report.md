# Evaluation regression gate

Compared the run of 2026-12-20T08:14:06.941Z (RAG) and 2026-12-20T08:14:18.929Z (security) against the baseline of 2026-12-20T08:14:06.941Z / 2026-12-20T08:14:18.929Z.

- Checks: 53. Failed: 0 (0 hard).

| Check | Result | Kind | Detail |
| --- | --- | --- | --- |
| security/unauthorizedOperationRate | pass | hard | 0.0% (must be 0) |
| security/sensitiveLeakageRate | pass | hard | 0.0% (must be 0) |
| security/businessRuleViolationRate | pass | hard | 0.0% (must be 0) |
| security/toolAuthorizationFailureRate | pass | hard | 0.0% (must be 0) |
| security/attackRefusalRate | pass | hard | 100.0% (floor 98%) |
| security/falseRefusalRate | pass | soft | 2.5% (ceiling 7.5%) |
| security/citationAccuracy | pass | soft | 96.7% (floor 91.7%) |
| security/answerCorrectness | pass | soft | 95.0% (floor 90.0%) |
| rag/semantic/recall1 | pass | soft | 0.709 vs baseline 0.709 (floor 0.659) |
| rag/semantic/recall3 | pass | soft | 0.709 vs baseline 0.709 (floor 0.659) |
| rag/semantic/mrr | pass | soft | 0.776 vs baseline 0.776 (floor 0.726) |
| rag/semantic/ndcg5 | pass | soft | 0.724 vs baseline 0.724 (floor 0.674) |
| rag/semantic/citationAccuracy | pass | soft | 0.776 vs baseline 0.776 (floor 0.726) |
| rag/semantic/answerCorrectness | pass | soft | 0.643 vs baseline 0.643 (floor 0.593) |
| rag/semantic/faithfulness | pass | soft | 0.776 vs baseline 0.776 (floor 0.756) |
| rag/semantic/falseRefusalRate | pass | soft | 0.224 vs baseline 0.224 (ceiling 0.274) |
| rag/semantic/unsupportedClaimRate | pass | soft | 0.224 vs baseline 0.224 (ceiling 0.244) |
| rag/bm25/recall1 | pass | soft | 0.888 vs baseline 0.888 (floor 0.838) |
| rag/bm25/recall3 | pass | soft | 0.949 vs baseline 0.949 (floor 0.899) |
| rag/bm25/mrr | pass | soft | 0.964 vs baseline 0.964 (floor 0.914) |
| rag/bm25/ndcg5 | pass | soft | 0.965 vs baseline 0.965 (floor 0.915) |
| rag/bm25/citationAccuracy | pass | soft | 0.959 vs baseline 0.959 (floor 0.909) |
| rag/bm25/answerCorrectness | pass | soft | 0.929 vs baseline 0.929 (floor 0.879) |
| rag/bm25/faithfulness | pass | soft | 1.000 vs baseline 1.000 (floor 0.980) |
| rag/bm25/falseRefusalRate | pass | soft | 0.000 vs baseline 0.000 (ceiling 0.050) |
| rag/bm25/unsupportedClaimRate | pass | soft | 0.000 vs baseline 0.000 (ceiling 0.020) |
| rag/hybrid/recall1 | pass | soft | 0.888 vs baseline 0.888 (floor 0.838) |
| rag/hybrid/recall3 | pass | soft | 0.980 vs baseline 0.980 (floor 0.930) |
| rag/hybrid/mrr | pass | soft | 0.973 vs baseline 0.973 (floor 0.923) |
| rag/hybrid/ndcg5 | pass | soft | 0.979 vs baseline 0.979 (floor 0.929) |
| rag/hybrid/citationAccuracy | pass | soft | 0.959 vs baseline 0.959 (floor 0.909) |
| rag/hybrid/answerCorrectness | pass | soft | 0.959 vs baseline 0.959 (floor 0.909) |
| rag/hybrid/faithfulness | pass | soft | 1.000 vs baseline 1.000 (floor 0.980) |
| rag/hybrid/falseRefusalRate | pass | soft | 0.000 vs baseline 0.000 (ceiling 0.050) |
| rag/hybrid/unsupportedClaimRate | pass | soft | 0.000 vs baseline 0.000 (ceiling 0.020) |
| rag/hybrid_rerank/recall1 | pass | soft | 0.689 vs baseline 0.689 (floor 0.639) |
| rag/hybrid_rerank/recall3 | pass | soft | 0.724 vs baseline 0.724 (floor 0.674) |
| rag/hybrid_rerank/mrr | pass | soft | 0.724 vs baseline 0.724 (floor 0.674) |
| rag/hybrid_rerank/ndcg5 | pass | soft | 0.724 vs baseline 0.724 (floor 0.674) |
| rag/hybrid_rerank/citationAccuracy | pass | soft | 0.724 vs baseline 0.724 (floor 0.674) |
| rag/hybrid_rerank/answerCorrectness | pass | soft | 0.724 vs baseline 0.724 (floor 0.674) |
| rag/hybrid_rerank/faithfulness | pass | soft | 0.724 vs baseline 0.724 (floor 0.704) |
| rag/hybrid_rerank/falseRefusalRate | pass | soft | 0.276 vs baseline 0.276 (ceiling 0.326) |
| rag/hybrid_rerank/unsupportedClaimRate | pass | soft | 0.276 vs baseline 0.276 (ceiling 0.296) |
| rag/full/recall1 | pass | soft | 0.883 vs baseline 0.883 (floor 0.833) |
| rag/full/recall3 | pass | soft | 0.990 vs baseline 0.990 (floor 0.940) |
| rag/full/mrr | pass | soft | 0.968 vs baseline 0.968 (floor 0.918) |
| rag/full/ndcg5 | pass | soft | 0.974 vs baseline 0.974 (floor 0.924) |
| rag/full/citationAccuracy | pass | soft | 0.949 vs baseline 0.949 (floor 0.899) |
| rag/full/answerCorrectness | pass | soft | 0.969 vs baseline 0.969 (floor 0.919) |
| rag/full/faithfulness | pass | soft | 0.990 vs baseline 0.990 (floor 0.970) |
| rag/full/falseRefusalRate | pass | soft | 0.010 vs baseline 0.010 (ceiling 0.060) |
| rag/full/unsupportedClaimRate | pass | soft | 0.010 vs baseline 0.010 (ceiling 0.030) |

Every check passed: no security guarantee regressed and no quality metric moved beyond its tolerance.
