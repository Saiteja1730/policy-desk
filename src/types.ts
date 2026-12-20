export type Citation = { id: string; label: string; url?: string };
export type Route = 'policy' | 'employee' | 'rules' | 'action' | 'blocked' | 'privacy' | 'out_of_scope' | 'unanswerable' | 'unavailable';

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
};
export type Section = { id: number; slug: string; heading: string; doc: string; title: string; body: string };
export type LeaveBalance = { annualDaysLeft: number; annualEntitlement: number; annualUsed: number; asOf: string };
