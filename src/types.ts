export type Citation = { id: string; label: string; url?: string };
export type Route =
  | 'policy' | 'employee' | 'rules' | 'action' | 'blocked' | 'privacy' | 'out_of_scope'
  | 'unanswerable' | 'unavailable'
  /** The question was understood but not well enough to act on: ask for one clarification. */
  | 'clarify'
  /** A greeting or a thank-you, answered without retrieval or tools. */
  | 'greeting'
  /** The request needs a person (grievance, disciplinary, emergency) or the policy conflicts. */
  | 'escalate';

/** A prepared write, waiting for the signed-in employee to confirm the exact details. */
export type PendingAction = {
  id: string;
  tool: string;
  summary: string;
  preview: Record<string, unknown>;
  digest: string;
  expiresAt: string;
  requiresConfirmation: true;
};

export type Reply = {
  route: Route;
  answer: string;
  citations: Citation[];
  redacted: boolean;
  engine?: 'extractive' | 'model' | 'rules';
  /** Present only when a write has been prepared. Nothing has been written yet. */
  pendingAction?: PendingAction;
  /**
   * Diagnostic trace for the decision that produced this reply. Authorized diagnostics
   * only: intent label and confidence, retrieval method, document ids, never the question
   * text and never another employee's data.
   */
  trace?: ReplyTrace;
};

export type ReplyTrace = {
  /** Phase 5: the lifecycle steps taken, and what the evidence check decided. */
  workflow?: {
    steps: string[];
    retrievals: number;
    corrections: number;
    sufficient?: boolean;
    pCovered?: number;
    engine?: string;
    risk?: string;
  };
  intent?: string;
  confidence?: number;
  intentAction?: 'route' | 'clarify' | 'fallback';
  intentSource?: 'model' | 'keyword';
  retrieval?: {
    method: string;
    documents: string[];
    topScore?: number;
    abstained: boolean;
    variants?: number;
    candidates?: { vector: number; bm25: number; fused: number; reranked: number; authorized?: number };
    /** Section slugs the answer may cite, so a citation can be checked against them. */
    sections?: string[];
    /** Fused and cross-encoder scores for the top candidates. Numbers only. */
    scores?: { id: string; fused: number; rerank: number }[];
    cache?: 'hit' | 'miss' | 'off';
    durationMs?: number;
  };
};

/**
 * One policy section. The metadata fields are optional because a caller may hand the graph
 * a section that did not come from the manifest (the fixtures in tests do exactly that);
 * the loader always populates them.
 */
export type Section = {
  id: number;
  slug: string;
  heading: string;
  doc: string;
  title: string;
  body: string;
  page?: number;
  documentVersion?: string;
  effectiveDate?: string;
  supersededOn?: string;
  department?: string;
  accessLevel?: 'internal' | 'hr_only' | 'it_only';
  current?: boolean;
  defaultCorpus?: boolean;
};
export type LeaveBalance = { annualDaysLeft: number; annualEntitlement: number; annualUsed: number; asOf: string };
