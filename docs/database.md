# Database schema and isolation

PostgreSQL is the source of truth for identity, records, rules, policy text and audit. The
vector index is a cache of it.

## Roles

The application holds four connection strings and no owner connection. A bug in the app cannot
grant itself privileges it was not given at deploy time.

| Role | May | May not |
| --- | --- | --- |
| `helpdesk_read` | `SELECT` on the employee-facing tables and views, inside an identity transaction | Write anything |
| `helpdesk_write` | `SELECT` plus `INSERT`/`UPDATE` on leave requests, tickets, pending actions and the policy tables | Read another employee's rows, touch credentials |
| `helpdesk_auth` | Credentials, sessions, the audit log (insert only), the trace table (insert, purge) | Read employee records |
| `helpdesk_audit_read` | `SELECT` on `auth.audit_log`, `auth.v_audit` and `auth.agent_trace` | Anything else |

## Row-level security

Every employee table has `ENABLE ROW LEVEL SECURITY` and `FORCE ROW LEVEL SECURITY`, so the
policies apply to the table owner too. Identity is set per transaction:

```sql
SELECT set_config('app.employee_id', $1, true);   -- is_local => true
```

`is_local` is the whole point. A pooled connection outlives a request, so a session-level
setting would leak the previous user's identity to the next borrower. `COMMIT` and `ROLLBACK`
both discard it, and `withIdentity` always ends the transaction before releasing the client.

A missing context makes `current_setting('app.employee_id', true)` NULL, every policy compares
against NULL, and the default is deny.

```mermaid
erDiagram
  department ||--o{ employee : has
  employee ||--|| leave_balance : has
  employee ||--o{ leave_request : submits
  employee ||--o{ it_ticket : raises
  employee ||--o{ payslip : receives
  employee ||--|| auth_credential : authenticates
  employee ||--o{ auth_session : holds
  employee ||--o{ pending_action : proposes
  policy_document_registry ||--o{ policy_document_version : versions
  policy_document_version ||--o{ policy_version_section : contains
  policy_document_version ||--o{ policy_chunk : chunks
  policy_document_registry ||--o| policy_active : active_version
  policy_document_version ||--o{ index_job : indexed_by
  business_rule }o--|| department : scoped_to
```

## Tables added by phase

| File | Adds |
| --- | --- |
| `002_securedesk.sql` | departments, employees, leave, payslips, tickets, holidays, policy sections, credentials, sessions, audit log, the four roles and every RLS policy |
| `003_phase3.sql` | `pending_action` (the confirmation store), `confirmation_use` (single-use nonces), `business_rule` (effective-dated), the views the tool service reads |
| `004_phase6.sql` | `policy_document_registry`, `policy_document_version`, `policy_version_section`, `policy_chunk`, `embedding_cache`, `policy_active`, `policy_corpus_epoch`, `index_job` |
| `005_phase8.sql` | `auth.agent_trace`, the redacted workflow trace, with RLS and per-role policies |

## The trace table

`auth.agent_trace` is an audit artefact, not a business record, so it lives in `auth` with the
audit log and shares its privilege shape: the application may insert, the audit role may read,
and the application may delete for retention (the one delete it can perform, bounded to this
table; `auth.audit_log` stays append-only).

Its columns are a fixed list: request id, employee, role, route, intent, confidence, graph
path, retrieval method, document ids, rerank scores, tool, authorization outcome, validation
outcome, issues, latency, failure reason, corrections, engine, abstention, attribution. There
is **no free-text column**, so a question, an answer or a passage cannot be stored even by
mistake. `test/api.v1.test.ts` sends a question containing an email address and asserts it
does not appear anywhere in the trace payload.

## Transactional writes

`submit_leave_request` and `create_it_ticket` run inside one transaction that:

1. sets the identity for the transaction;
2. inserts with the idempotency key from the confirmation token (`UNIQUE` constraint);
3. records the consumed nonce;
4. re-reads the row and returns it.

A retry with the same key returns the original row with `duplicate: true`. A second confirm of
the same proposal returns `action_already_confirmed`. Neither path can create a second record.

## Migrations

The schema files are idempotent (`CREATE ... IF NOT EXISTS`, `DROP POLICY IF EXISTS` before
`CREATE POLICY`, keyed seed rows). Docker applies them in filename order on first boot; the
test bootstrap applies the same files in the same order, so a test database is built the way a
deployment is built. There is no separate migration tool, which is a limitation for a real
production rollout: a schema change here is a new numbered file plus a note in the release
notes.
