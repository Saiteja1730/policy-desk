# The MCP tool service

The tool service is a separate process (`src/mcp-server.ts`) started by the backend over stdio
with the MCP SDK. It exists because authorization that lives in the same process as the caller
is a suggestion; here the caller has to present an identity the tool service can verify, and
the tool service checks its own catalogue before it runs a query.

```mermaid
sequenceDiagram
  autonumber
  participant G as LangGraph / action service
  participant C as MCP client (backend)
  participant S as MCP server (child process)
  participant D as PostgreSQL

  G->>C: get_my_leave_balance(identity)
  C->>C: mint assertion {employeeId, role, sessionId, exp} signed HS256
  C->>S: tools/call {name, arguments} + _meta.assertion
  S->>S: verify signature, expiry, shape
  S->>S: look up tool in the catalogue
  S->>S: is this role permitted for this tool?
  alt not permitted
    S-->>C: error {code: forbidden}
  else permitted
    S->>D: BEGIN; set_config('app.employee_id', ...) is_local; SELECT ...; COMMIT
    D-->>S: rows visible to that identity only
    S-->>C: result validated against the tool's output schema
  end
  C-->>G: typed result or ToolCallError
```

## The ten tools

Seven reads and three writes. Each write requires a confirmation token minted by the backend
after a human confirmed the digest of exactly what was shown.

| Read | Write (confirmation required) |
| --- | --- |
| `get_my_employee_profile` | `create_it_ticket` |
| `get_my_leave_balance` | `submit_leave_request` |
| `get_my_leave_history` | `cancel_leave_request` |
| `get_my_payslip_summary` | |
| `get_my_it_tickets` | |
| `get_my_ticket_status` | |
| `get_company_holidays` | |

No tool schema has an employee, role, session or idempotency field. Identity arrives only in
the signed assertion; the idempotency key arrives in the confirmation token. A tool that took
an `employeeId` argument would be a tool that can be asked about someone else, which is why
none does.

`docs/phase3-tool-catalogue.md` is generated from the code by `npm run docs:tools`: every
tool's description, input and output schema, permissions, database operations, error codes,
audit fields, and the permissions matrix.

## Why a separate process

- **Blast radius.** The backend has no write credentials for business tables; the tool service
  has them and runs every statement inside an identity transaction.
- **Independent check.** The catalogue's permission list is checked in the process that will
  execute the query, so a bug in the router cannot authorize a call.
- **A real protocol.** stdio MCP is the same transport a third-party tool server would use, so
  the client code is the client code someone would deploy.

## Failure modes, and what the caller sees

| Failure | Tool service returns | The reply |
| --- | --- | --- |
| Assertion missing, expired or mis-signed | `unauthorized` | `unavailable`, audited as a denied tool call |
| Role not permitted | `forbidden` | refusal, audited |
| Row not visible to this identity | `not_found` (never `forbidden`, which would confirm it exists) | "No ticket with that id belongs to your account." |
| Duplicate write (same idempotency key) | the original record with `duplicate: true` | "already submitted" |
| Confirmation digest mismatch | `confirmation_mismatch` | refused, audited |
| Confirmation nonce already used | `confirmation_replayed` | refused, audited |
| Database down | `unavailable` | `unavailable`, never a stale cached row |

The client maps each of these to a typed `ToolCallError` carrying the code, so the graph can
decide between "refuse" and "unavailable" without parsing a message.
