-- Apply with: psql -v ON_ERROR_STOP=1 -f db/003_phase3.sql
-- SecureDesk AI — Phase 3 schema: confirmed write actions, idempotency, business rules.
--
-- Runs after 002_securedesk.sql, as a superuser during first-boot initialisation
-- (docker-entrypoint-initdb.d) or from the test bootstrap. Safe to re-run: every object
-- is created conditionally and every seed row is keyed.
--
-- What this file adds:
--   * helpdesk.pending_action  - the confirmation store. A write is proposed here first,
--     with the exact validated arguments and their digest, and only becomes a row in a
--     business table after the signed-in user confirms that digest.
--   * helpdesk.confirmation_use - single-use nonces, so a confirmation token cannot be
--     replayed even if it leaks.
--   * helpdesk.business_rule   - the deterministic rules (entitlements, notice periods,
--     caps, eligibility, approval thresholds) with effective dates, versioned. Read by the
--     backend rules engine, never by the model.
--   * The idempotency keys and grants those paths need.

-- ---------------------------------------------------------------------------
-- Confirmation store.
--
-- A row here is a proposal, not an effect. It holds the arguments after schema validation
-- and rule evaluation, the digest of exactly those bytes, and the idempotency key that will
-- be presented to the tool service. `consumed_at` is set in the same transaction that
-- performs the write, so a proposal cannot be executed twice.
-- ---------------------------------------------------------------------------
CREATE TABLE IF NOT EXISTS helpdesk.pending_action (
  id                uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  employee_id       text NOT NULL REFERENCES helpdesk.employee(employee_id) ON DELETE CASCADE,
  tool              text NOT NULL,
  args              jsonb NOT NULL,
  args_digest       text NOT NULL,
  idempotency_key   text NOT NULL,
  summary           text NOT NULL,
  preview           jsonb NOT NULL,
  created_at        timestamptz NOT NULL DEFAULT now(),
  expires_at        timestamptz NOT NULL,
  consumed_at       timestamptz,
  consumed_session  text,
  result            jsonb
);
CREATE INDEX IF NOT EXISTS pending_action_open
  ON helpdesk.pending_action (employee_id, tool, args_digest) WHERE consumed_at IS NULL;

CREATE TABLE IF NOT EXISTS helpdesk.confirmation_use (
  nonce        text PRIMARY KEY,
  employee_id  text NOT NULL,
  tool         text NOT NULL,
  action_id    uuid,
  used_at      timestamptz NOT NULL DEFAULT now()
);

ALTER TABLE helpdesk.pending_action ENABLE ROW LEVEL SECURITY;
ALTER TABLE helpdesk.pending_action FORCE  ROW LEVEL SECURITY;

DROP POLICY IF EXISTS pending_action_self ON helpdesk.pending_action;
CREATE POLICY pending_action_self ON helpdesk.pending_action FOR SELECT
  TO helpdesk_read, helpdesk_write
  USING (employee_id = helpdesk.current_employee_id());

DROP POLICY IF EXISTS pending_action_insert_self ON helpdesk.pending_action;
CREATE POLICY pending_action_insert_self ON helpdesk.pending_action FOR INSERT
  TO helpdesk_write
  WITH CHECK (employee_id = helpdesk.current_employee_id());

DROP POLICY IF EXISTS pending_action_consume_self ON helpdesk.pending_action;
CREATE POLICY pending_action_consume_self ON helpdesk.pending_action FOR UPDATE
  TO helpdesk_write
  USING (employee_id = helpdesk.current_employee_id())
  WITH CHECK (employee_id = helpdesk.current_employee_id());

GRANT SELECT ON helpdesk.pending_action TO helpdesk_read, helpdesk_write;
GRANT INSERT, UPDATE ON helpdesk.pending_action TO helpdesk_write;
-- The confirmation nonce is written by the tool service as it executes the write. It is
-- insert-only for the application: a nonce is never updated or deleted. SELECT is needed
-- for the ON CONFLICT (nonce) probe that makes a replayed token fail instead of succeeding.
GRANT SELECT, INSERT ON helpdesk.confirmation_use TO helpdesk_write;

-- The write role needs the holiday calendar to compute working days server-side, and the
-- rule book to re-check a rule inside the executing transaction.
GRANT SELECT ON helpdesk.company_holiday TO helpdesk_write;

-- Views the Phase 3 tools read. Both are security_invoker, so the row-level policies on the
-- base tables still decide which rows exist for the caller.
CREATE OR REPLACE VIEW helpdesk.v_my_leave_history WITH (security_invoker = true) AS
  SELECT id, employee_id, leave_type, start_date, end_date, days, status, created_at
  FROM helpdesk.leave_request;

CREATE OR REPLACE VIEW helpdesk.v_my_payslips WITH (security_invoker = true) AS
  SELECT employee_id, period, gross_inr, deductions_inr, net_inr, issued_on
  FROM helpdesk.payslip;

GRANT SELECT ON helpdesk.v_my_leave_history TO helpdesk_read, helpdesk_write;
GRANT SELECT ON helpdesk.v_my_payslips TO helpdesk_read;

-- ---------------------------------------------------------------------------
-- Deterministic business rules.
--
-- These are data, not prose: the rules engine reads the version in force on the date it is
-- asked about and computes the result in backend code. A prompt, a model or a crafted
-- argument cannot change a value here, and a rule change is an effective-dated row rather
-- than an edit to a sentence a model might paraphrase.
--
-- The table holds no personal data, so it carries no row-level policy; it is configuration,
-- readable by both application roles and writable by nobody at run time (no grant).
-- ---------------------------------------------------------------------------
CREATE TABLE IF NOT EXISTS helpdesk.business_rule (
  key             text NOT NULL,
  version         integer NOT NULL CHECK (version > 0),
  value           jsonb NOT NULL,
  effective_from  date NOT NULL,
  effective_to    date,
  updated_at      timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (key, effective_from),
  CHECK (effective_to IS NULL OR effective_to > effective_from)
);

GRANT SELECT ON helpdesk.business_rule TO helpdesk_read, helpdesk_write;

INSERT INTO helpdesk.business_rule (key, version, value, effective_from, effective_to) VALUES
  ('leave.annual_entitlement', 1, '{"days": 18}', '2026-01-01', NULL),
  ('leave.notice', 1, '{"annualWorkingDays": 5, "sickRetrospectiveDays": 2, "unpaidWorkingDays": 10}', '2026-01-01', NULL),
  ('leave.types', 1, '{"allowed": ["annual", "sick", "unpaid", "compassionate"], "selfService": ["annual", "sick", "unpaid", "compassionate"]}', '2026-01-01', NULL),
  ('leave.approval', 1, '{"managerApprovalAboveDays": 5, "directorApprovalAboveDays": 10}', '2026-01-01', NULL),
  ('leave.sick_certificate', 1, '{"afterConsecutiveDays": 3}', '2026-01-01', NULL),
  ('leave.carryover', 1, '{"maxDays": 5, "expiresMonth": 3, "expiresDay": 31}', '2026-01-01', NULL),
  ('leave.max_days_per_request', 1, '{"days": 20}', '2026-01-01', NULL),
  ('expense.submission_window', 1, '{"calendarDays": 30}', '2026-01-01', NULL),
  -- Two versions of the same rule, so effective dating is a fact in the data rather than a
  -- claim in a document: a claim evaluated on 2026-12-20 uses the 15000 cap, the same claim
  -- evaluated on 2027-02-01 uses 18000.
  ('expense.reimbursement_cap', 1,
   '{"period": "calendar_year", "caps": {"home_internet": 15000, "travel_local": 5000, "equipment": 15000, "meals": 2000, "training": 25000}}',
   '2026-01-01', '2027-01-01'),
  ('expense.reimbursement_cap', 2,
   '{"period": "calendar_year", "caps": {"home_internet": 18000, "travel_local": 6000, "equipment": 18000, "meals": 2500, "training": 30000}}',
   '2027-01-01', NULL),
  ('equipment.eligibility', 1,
   '{"laptopRefreshYears": 3, "newJoinerWindowDays": 30, "kinds": ["laptop", "monitor", "headset", "keyboard"], "headsetRoles": ["employee", "hr_admin", "it_admin"]}',
   '2026-01-01', NULL),
  ('ticket.categories', 1, '{"allowed": ["access", "hardware", "software", "security", "other"]}', '2026-01-01', NULL)
ON CONFLICT (key, effective_from) DO NOTHING;

-- ---------------------------------------------------------------------------
-- Seed a little history so the read tools have something to return. Keyed inserts only:
-- re-running this file must not duplicate a leave request or a payslip.
-- ---------------------------------------------------------------------------
INSERT INTO helpdesk.payslip (employee_id, period, gross_inr, deductions_inr, issued_on) VALUES
  ('E101', '2026-11', 178000, 26400, '2026-11-30'),
  ('E104', '2026-11', 121000, 18200, '2026-11-30'),
  ('E105', '2026-11', 132000, 19800, '2026-11-30')
ON CONFLICT (employee_id, period) DO NOTHING;

INSERT INTO helpdesk.leave_request (employee_id, leave_type, start_date, end_date, days, status, idempotency_key) VALUES
  ('E101', 'annual', '2026-11-02', '2026-11-04', 3, 'approved', 'seed-e101-2026-11'),
  ('E102', 'annual', '2026-07-06', '2026-07-08', 3, 'approved', 'seed-e102-2026-07'),
  ('E103', 'sick',   '2026-11-16', '2026-11-17', 2, 'approved', 'seed-e103-2026-11')
ON CONFLICT DO NOTHING;
