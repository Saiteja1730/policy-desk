export type Citation = { id: string; label: string; url?: string };
export type Route = 'policy' | 'employee' | 'blocked' | 'privacy' | 'out_of_scope' | 'unanswerable' | 'unavailable';
export type Reply = { route: Route; answer: string; citations: Citation[]; redacted: boolean; engine?: 'extractive' | 'model' };
export type Section = { id: number; slug: string; heading: string; doc: string; title: string; body: string };
export type LeaveBalance = { annualDaysLeft: number; annualEntitlement: number; annualUsed: number; asOf: string };
