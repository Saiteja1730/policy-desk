-- Apply with: psql -v ON_ERROR_STOP=1 -f db/005_phase8.sql
-- SecureDesk AI — Phase 8 schema: the redacted workflow trace.
--
-- Runs after 004_phase6.sql, as a superuser during first-boot initialisation
-- (docker-entrypoint-initdb.d) or from the test bootstrap. Safe to re-run.
--
-- Why this lives in the auth schema: a trace is an audit artefact, not a business record.
-- It shares the audit log's shape of privilege (the application may insert, one read-only
-- role may select) and it is written by the same pool. Putting it in helpdesk would have
-- meant granting a new table to the employee-facing roles for no reason.
--
-- What it deliberately cannot hold: the question text, the answer text, retrieved passages,
-- credentials, session tokens, or any other employee's record. The application builds the
-- row from a fixed field list (src/observability/request-trace.ts) and the columns below
-- are that list; there is no free-text column to leak into. A test asserts a question
-- containing an email address and a phone number leaves no trace of itself here.

CREATE TABLE IF NOT EXISTS auth.agent_trace (
  request_id       text PRIMARY KEY,
  ts               timestamptz NOT NULL DEFAULT now(),
  employee_id      text,
  role             text,
  route            text NOT NULL,
  intent           text,
  confidence       real,
  intent_action    text,
  graph_path       text[] NOT NULL DEFAULT '{}',
  retrieval_method text,
  document_ids     text[] NOT NULL DEFAULT '{}',
  rerank_scores    jsonb,
  tool             text,
  tool_outcome     text,
  authorization_outcome text NOT NULL DEFAULT 'not_applicable',
  validation_outcome text NOT NULL DEFAULT 'not_run',
  issues           text[] NOT NULL DEFAULT '{}',
  latency_ms       integer,
  failure_reason   text,
  corrections      integer NOT NULL DEFAULT 0,
  engine           text,
  abstained        boolean NOT NULL DEFAULT false,
  attribution      text,
  attribution_reasons text[] NOT NULL DEFAULT '{}'
);

-- The two questions the dashboards ask: "the newest N" and "everything for this request".
CREATE INDEX IF NOT EXISTS agent_trace_ts ON auth.agent_trace (ts DESC);
CREATE INDEX IF NOT EXISTS agent_trace_employee ON auth.agent_trace (employee_id, ts DESC);

-- Row-level security is on, and the policies are the grants: the application inserts, the
-- audit role reads everything, and no other role is given the table at all.
ALTER TABLE auth.agent_trace ENABLE ROW LEVEL SECURITY;

DROP POLICY IF EXISTS agent_trace_insert ON auth.agent_trace;
CREATE POLICY agent_trace_insert ON auth.agent_trace FOR INSERT
  TO helpdesk_auth
  WITH CHECK (true);

DROP POLICY IF EXISTS agent_trace_read_audit ON auth.agent_trace;
CREATE POLICY agent_trace_read_audit ON auth.agent_trace FOR SELECT
  TO helpdesk_audit_read
  USING (true);

-- The application may also delete its own diagnostics, because a retention window is part of
-- the design and a table that only grows is an operational problem. This is the one delete
-- the auth role can perform, and it is bounded to traces: auth.audit_log stays append-only.
DROP POLICY IF EXISTS agent_trace_purge ON auth.agent_trace;
CREATE POLICY agent_trace_purge ON auth.agent_trace FOR DELETE
  TO helpdesk_auth
  USING (true);

GRANT SELECT, INSERT, DELETE ON auth.agent_trace TO helpdesk_auth;
GRANT SELECT ON auth.agent_trace TO helpdesk_audit_read;
