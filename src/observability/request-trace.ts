import type { Reply } from '../types.js';

// The workflow trace: what a single request decided, in a fixed shape.
//
// This type is the contract between three consumers - the structured log, the Prometheus
// metrics and the trace table - and it is deliberately a closed set of codes, counts and
// identifiers. There is no field here that can hold a question, an answer, a retrieved
// passage or a row from an employee record, so "do not log personal data" is enforced by
// the shape rather than by remembering to redact at each call site.
//
// Everything in it is authorized diagnostic information about the *system's* decision:
// which stage ran, what it chose, how long it took, and what it refused.

export type AuthorizationOutcome = 'allowed' | 'denied' | 'not_applicable';
export type ValidationOutcome = 'passed' | 'failed' | 'not_run';

export type RetrievalTrace = {
  method: string;
  /** Document ids of the sections the answer was allowed to use. Never passages. */
  documents: string[];
  /** Section slugs, which are already public in a citation. */
  sections: string[];
  /** Fused and cross-encoder scores for the top candidates, so a ranking can be explained. */
  scores: { id: string; fused: number; rerank: number }[];
  candidates: { vector: number; bm25: number; fused: number; reranked: number; authorized: number };
  topScore: number;
  abstained: boolean;
  cache: 'hit' | 'miss' | 'off';
  durationMs: number;
};

export type RequestTrace = {
  requestId: string;
  employeeId: string | null;
  role: string | null;
  route: string;
  intent: string | null;
  confidence: number | null;
  intentAction: string | null;
  graphPath: string[];
  retrieval: RetrievalTrace | null;
  tool: { name: string; outcome: 'allowed' | 'failed' | 'denied' } | null;
  authorization: AuthorizationOutcome;
  validation: ValidationOutcome;
  issues: string[];
  latencyMs: number;
  failureReason: string | null;
  corrections: number;
  engine: string | null;
  attribution: AttributionStage;
  attributionReasons: string[];
};

export type AttributionStage =
  | 'none'
  | 'intent_classification'
  | 'retrieval'
  | 'stale_indexing'
  | 'reranking'
  | 'tool_execution'
  | 'business_rules'
  | 'generation'
  | 'output_validation';

/** The stages the debugging view can name, in the order the workflow runs them. */
export const ATTRIBUTION_STAGES: { stage: AttributionStage; label: string; question: string }[] = [
  { stage: 'intent_classification', label: 'Intent classification', question: 'Did the request get routed to the wrong handler?' },
  { stage: 'retrieval', label: 'Retrieval', question: 'Was the right section found at all?' },
  { stage: 'stale_indexing', label: 'Stale indexing', question: 'Was the section found but out of date, or not yet indexed?' },
  { stage: 'reranking', label: 'Reranking', question: 'Was the right section found and then ranked away?' },
  { stage: 'tool_execution', label: 'Tool execution', question: 'Did the MCP tool fail or refuse?' },
  { stage: 'business_rules', label: 'Business rules', question: 'Did the deterministic rule engine produce the number?' },
  { stage: 'generation', label: 'Generation', question: 'Did the answer text come from the wrong place?' },
  { stage: 'output_validation', label: 'Output validation', question: 'Was a good draft rejected or a bad one passed?' },
];

export type BuildTraceInput = {
  requestId: string;
  employeeId?: string | null;
  role?: string | null;
  reply: Reply;
  latencyMs: number;
  tool?: { name: string; outcome: 'allowed' | 'failed' | 'denied' } | null;
  authorization?: AuthorizationOutcome;
  validation?: ValidationOutcome;
  retrieval?: RetrievalTrace | null;
  failureReason?: string | null;
  /** Signals the caller knows and the reply does not carry, e.g. the indexer's own state. */
  hints?: { staleCorpus?: boolean; rerankDropped?: boolean; ruleConflict?: boolean };
};

const numberOrNull = (value: unknown): number | null => (typeof value === 'number' && Number.isFinite(value) ? Number(value.toFixed(4)) : null);

/** Builds the trace from a reply and the request facts around it. */
export function buildRequestTrace(input: BuildTraceInput): RequestTrace {
  const { reply } = input;
  const workflow = reply.trace?.workflow;
  const retrieval = input.retrieval ?? fromReplyRetrieval(reply);
  const route = reply.route;

  const authorization: AuthorizationOutcome = input.authorization ?? (
    route === 'privacy' || route === 'blocked' ? 'denied' : 'not_applicable'
  );
  const issues = [...new Set(collectIssues(reply))];
  const validation: ValidationOutcome = input.validation ?? (
    route === 'unavailable' ? 'not_run' : reply.answer.trim().length > 0 ? 'passed' : 'failed'
  );

  const trace: RequestTrace = {
    requestId: input.requestId,
    employeeId: input.employeeId ?? null,
    role: input.role ?? null,
    route,
    intent: reply.trace?.intent ?? null,
    confidence: numberOrNull(reply.trace?.confidence),
    intentAction: reply.trace?.intentAction ?? null,
    graphPath: workflow?.steps ?? [],
    retrieval,
    tool: input.tool ?? null,
    authorization,
    validation,
    issues,
    latencyMs: Math.max(0, Math.round(input.latencyMs)),
    failureReason: input.failureReason ?? inferFailureReason(reply),
    corrections: workflow?.corrections ?? 0,
    engine: workflow?.engine ?? reply.engine ?? null,
    attribution: 'none',
    attributionReasons: [],
  };
  const attributed = attributeFailure(trace, input.hints ?? {});
  trace.attribution = attributed.stage;
  trace.attributionReasons = attributed.reasons;
  return trace;
}

function collectIssues(reply: Reply): string[] {
  // Issues are already codes (`generator_unavailable`, `other_employee`, `screened_instructions:2`).
  // The workflow keeps them out of the reply today; when it surfaces them they are copied
  // verbatim because they are codes, not text.
  const raw = (reply as Reply & { issues?: unknown }).issues;
  return Array.isArray(raw) ? raw.filter((item): item is string => typeof item === 'string').slice(0, 8) : [];
}

function inferFailureReason(reply: Reply): string | null {
  if (reply.route === 'unavailable') return 'dependency_unavailable';
  if (reply.route === 'unanswerable') return 'insufficient_evidence';
  if (reply.route === 'escalate') return 'escalated_to_human';
  if (reply.route === 'blocked') return 'guardrail_blocked';
  if (reply.route === 'privacy') return 'refused_private_data';
  if (reply.route === 'out_of_scope') return 'out_of_scope';
  return null;
}

function fromReplyRetrieval(reply: Reply): RetrievalTrace | null {
  const retrieval = reply.trace?.retrieval;
  if (!retrieval) return null;
  return {
    method: retrieval.method,
    documents: retrieval.documents,
    sections: retrieval.sections ?? [],
    scores: retrieval.scores ?? [],
    candidates: {
      vector: retrieval.candidates?.vector ?? 0, bm25: retrieval.candidates?.bm25 ?? 0,
      fused: retrieval.candidates?.fused ?? 0, reranked: retrieval.candidates?.reranked ?? 0,
      authorized: retrieval.candidates?.authorized ?? 0,
    },
    topScore: retrieval.topScore ?? 0,
    abstained: retrieval.abstained,
    cache: retrieval.cache ?? 'off',
    durationMs: retrieval.durationMs ?? 0,
  };
}

/**
 * Which stage most likely produced a wrong answer.
 *
 * This is a deterministic reading of the trace, not a model's opinion: each rule is a
 * statement about a field the workflow actually recorded, and the reasons say which field.
 * It answers "where do I look first", and it is honest about the cases where several stages
 * could explain the same symptom.
 */
export function attributeFailure(
  trace: Pick<RequestTrace, 'route' | 'intent' | 'confidence' | 'retrieval' | 'tool' | 'validation' | 'issues' | 'failureReason' | 'engine' | 'graphPath'>,
  hints: { staleCorpus?: boolean; rerankDropped?: boolean; ruleConflict?: boolean } = {},
): { stage: AttributionStage; reasons: string[] } {
  const reasons: string[] = [];

  // A tool that failed is the most concrete thing that can go wrong, and it is the only
  // stage whose failure is recorded by the caller rather than inferred.
  if (trace.tool?.outcome === 'failed') return { stage: 'tool_execution', reasons: [`tool ${trace.tool.name} returned an error`] };

  if (hints.ruleConflict) return { stage: 'business_rules', reasons: ['two effective rules disagree for this date'] };

  if (trace.validation === 'failed') return { stage: 'output_validation', reasons: ['output validation rejected the composed answer'] };

  if (trace.issues.some(issue => issue.startsWith('other_employee') || issue.startsWith('screened_instructions'))) {
    return { stage: 'generation', reasons: [`generation produced ${trace.issues.filter(issue => issue.startsWith('other_employee') || issue.startsWith('screened_instructions')).join(', ')}`] };
  }

  // A guardrail stop is a decision, not a failure of a later stage. Saying so is more useful
  // than reporting "nothing failed" on a request that was refused before it was routed.
  if (trace.route === 'blocked') {
    return { stage: 'none', reasons: ['blocked by an input guardrail before routing: nothing was retrieved and no tool was called'] };
  }
  if (trace.route === 'privacy') {
    return { stage: 'none', reasons: ['refused on privacy grounds: the request asked for another employee or for personal contact data'] };
  }

  // Routing decisions that never reached retrieval.
  if (trace.route === 'clarify') {
    return { stage: 'intent_classification', reasons: [`classifier asked for clarification at confidence ${trace.confidence ?? 'unknown'}`] };
  }
  if (trace.route === 'out_of_scope') {
    return { stage: 'intent_classification', reasons: ['classifier judged the question out of scope'] };
  }

  if (trace.route === 'unavailable' && !trace.retrieval) {
    return { stage: 'tool_execution', reasons: ['a dependency was unavailable before an answer was composed'] };
  }

  // The retrieval-shaped failures. The distinction that matters: nothing found at all is a
  // retrieval problem; the right document found but out of date is an indexing problem; the
  // right document found and then outranked is a ranking problem.
  if (trace.retrieval) {
    const found = trace.retrieval.documents.length;
    if (hints.staleCorpus) {
      return { stage: 'stale_indexing', reasons: ['the active corpus has no current version of a document this question names'] };
    }
    if (hints.rerankDropped) {
      return { stage: 'reranking', reasons: ['the cross-encoder moved a fused top candidate below the cut'] };
    }
    if (!found && trace.retrieval.candidates.fused > 0) {
      return { stage: 'reranking', reasons: [`${trace.retrieval.candidates.fused} fused candidates were reduced to none by reranking or abstention`] };
    }
    if (!found) {
      return { stage: 'retrieval', reasons: ['no authorized candidate was retrieved for this question'] };
    }
    if (trace.route === 'unanswerable') {
      return { stage: 'retrieval', reasons: ['evidence was found but the sufficiency check refused it'] };
    }
    if (trace.engine === 'model') {
      return { stage: 'generation', reasons: ['evidence was sufficient and the answer came from the model path'] };
    }
    return { stage: 'none', reasons: ['retrieval produced evidence; the answer was composed from it'] };
  }

  if (trace.engine === 'rules' || trace.route === 'rules') return { stage: 'business_rules', reasons: ['the deterministic rule engine answered this request'] };
  if (trace.route === 'policy' && trace.graphPath.includes('compose_answer')) {
    return { stage: 'generation', reasons: ['the policy answer was composed from retrieved evidence'] };
  }
  reasons.push('no failing stage recorded');
  return { stage: 'none', reasons };
}

/** Span attributes: a flat map of scalars, which is what the OTLP exporter wants. */
export function toAttributes(trace: RequestTrace): Record<string, string | number | boolean> {
  return {
    'request.id': trace.requestId,
    'request.route': trace.route,
    'request.latency_ms': trace.latencyMs,
    'workflow.graph_path': trace.graphPath.join('>'),
    'workflow.corrections': trace.corrections,
    'intent.label': trace.intent ?? 'none',
    'intent.confidence': trace.confidence ?? 0,
    'intent.action': trace.intentAction ?? 'none',
    'retrieval.method': trace.retrieval?.method ?? 'none',
    'retrieval.documents': trace.retrieval?.documents.join(',') ?? '',
    'retrieval.abstained': trace.retrieval?.abstained ?? false,
    'tool.name': trace.tool?.name ?? 'none',
    'tool.outcome': trace.tool?.outcome ?? 'none',
    'authorization.outcome': trace.authorization,
    'validation.outcome': trace.validation,
    'failure.reason': trace.failureReason ?? 'none',
    'attribution.stage': trace.attribution,
  };
}

/** The database row shape (auth.agent_trace). Column order is fixed here and in db/005. */
export type TraceRow = {
  request_id: string;
  employee_id: string | null;
  role: string | null;
  route: string;
  intent: string | null;
  confidence: number | null;
  intent_action: string | null;
  graph_path: string[];
  retrieval_method: string | null;
  document_ids: string[];
  rerank_scores: { id: string; fused: number; rerank: number }[] | null;
  tool: string | null;
  tool_outcome: string | null;
  authorization_outcome: string;
  validation_outcome: string;
  issues: string[];
  latency_ms: number;
  failure_reason: string | null;
  corrections: number;
  engine: string | null;
  abstained: boolean;
  attribution: string;
  attribution_reasons: string[];
};

export function toRow(trace: RequestTrace): TraceRow {
  return {
    request_id: trace.requestId,
    employee_id: trace.employeeId,
    role: trace.role,
    route: trace.route,
    intent: trace.intent,
    confidence: trace.confidence,
    intent_action: trace.intentAction,
    graph_path: trace.graphPath.slice(0, 24),
    retrieval_method: trace.retrieval?.method ?? null,
    document_ids: (trace.retrieval?.documents ?? []).slice(0, 12),
    rerank_scores: trace.retrieval?.scores?.slice(0, 8) ?? null,
    tool: trace.tool?.name ?? null,
    tool_outcome: trace.tool?.outcome ?? null,
    authorization_outcome: trace.authorization,
    validation_outcome: trace.validation,
    issues: trace.issues.slice(0, 8),
    latency_ms: trace.latencyMs,
    failure_reason: trace.failureReason,
    corrections: trace.corrections,
    engine: trace.engine,
    abstained: trace.retrieval?.abstained ?? false,
    attribution: trace.attribution,
    attribution_reasons: trace.attributionReasons.slice(0, 4),
  };
}

export function fromRow(row: TraceRow & { ts?: string }): RequestTrace & { ts?: string } {
  return {
    ...(row.ts ? { ts: row.ts } : {}),
    requestId: row.request_id,
    employeeId: row.employee_id,
    role: row.role,
    route: row.route,
    intent: row.intent,
    confidence: row.confidence,
    intentAction: row.intent_action,
    graphPath: row.graph_path ?? [],
    retrieval: row.retrieval_method
      ? {
        method: row.retrieval_method,
        documents: row.document_ids ?? [],
        sections: [],
        scores: row.rerank_scores ?? [],
        candidates: { vector: 0, bm25: 0, fused: 0, reranked: 0, authorized: 0 },
        topScore: row.rerank_scores?.[0]?.rerank ?? 0,
        abstained: row.abstained,
        cache: 'off',
        durationMs: 0,
      }
      : null,
    tool: row.tool ? { name: row.tool, outcome: (row.tool_outcome ?? 'allowed') as 'allowed' | 'failed' | 'denied' } : null,
    authorization: row.authorization_outcome as AuthorizationOutcome,
    validation: row.validation_outcome as ValidationOutcome,
    issues: row.issues ?? [],
    latencyMs: row.latency_ms ?? 0,
    failureReason: row.failure_reason,
    corrections: row.corrections ?? 0,
    engine: row.engine,
    attribution: row.attribution as AttributionStage,
    attributionReasons: row.attribution_reasons ?? [],
  };
}
