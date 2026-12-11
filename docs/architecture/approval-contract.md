# Approval and execution contract

## Trust boundary

ApprovalKit is an in-process library for a trusted host. It does not authenticate users, authorize reviewers, or decide whether a refund is permissible. The host derives tenant and actor from authenticated context, allowlists tools, validates business arguments, and checks reviewer authority before calling `approve`. Do not expose this API directly to an agent or unauthenticated client. Possession of an approval ID does not confer reviewer authority.

Treat the database and adapter as trusted authorization infrastructure. A database writer can alter grants. SHA-256 detects action mismatches; it does not protect a compromised database. Restrict filesystem access, keep backups private, and avoid logging argument payloads. Records retain exact arguments for review and recovery, so the host must define retention and avoid embedding secrets.

## API

`new ApprovalKit(store)` accepts an `ApprovalStore`. Use `PostgresApprovalStore(pool)` in production. The host owns the node-postgres pool, configures connection timeouts and TLS, handles idle-pool errors, and calls `pool.end()` at shutdown. Apply migrations explicitly before starting consumers. `SqliteApprovalStore(path)` is an optional local adapter. All library methods return promises. PostgreSQL operations are asynchronous. The optional SQLite adapter is synchronous internally.

| Operation | Input | Result |
| --- | --- | --- |
| `request` | Action and integer TTL in milliseconds, 1 through 86400000 | Pending immutable approval snapshot |
| `inspect` | ID and authenticated tenant | Snapshot or null; expired records retain their stored state |
| `approve` | ID, authenticated tenant, authenticated reviewer identifier | Decision; only an unexpired pending request succeeds |
| `revoke` | ID and authenticated tenant | Decision; pending or approved records can be revoked, including expired records |
| `consume` | ID and exact action | Decision; only an unexpired approved matching action succeeds |

An action contains `tenant`, `actor`, `tool`, and `arguments`. Identifiers are nonempty, well-formed Unicode strings of at most 256 UTF-16 code units. They are compared exactly, without trimming or normalization. Include a version in the tool identity when changing its execution semantics.

A successful decision contains `approval`; denial returns `{ ok: false, reason: 'denied' }`. Denials intentionally do not disclose which binding or state failed. Invalid inputs throw `InvalidInputError`; database failures reject the promise. Neither error permits execution. The host can inspect records for authorized diagnostics.

The adapter returns frozen snapshots. `canonicalArguments` is the immutable JSON string to parse, validate against the tool schema, and execute after consumption. Never execute the caller's mutable object after checking a grant. The host should validate the tool schema before requesting approval and again when dispatching a stored action.

## State and atomicity

```mermaid
stateDiagram-v2
    [*] --> pending: request
    pending --> approved: authorized review before expiry
    pending --> revoked: revoke
    approved --> revoked: revoke
    approved --> consumed: exact action before expiry
```

Expiry is a predicate at transition time, not a background job. At `now === expiresAt`, approval and consumption fail. There is no transition out of consumed or revoked. Revocation cannot cancel an action after consumption has won the race. Each request creates a distinct grant; at-most-once consumption applies per grant, not globally to equivalent business actions. The host must enforce business-level uniqueness across separate approvals. Repeating an approval, revocation, or consumption returns denial after the first successful transition.

An adapter must atomically enforce tenant, state, digest, and expiry checks with the state change, and durably commit before reporting success. Revocation and consumption must serialize against one another. Failed matches must not spend a grant. Generate unique IDs, reject duplicate creation, and return independent snapshots. An adapter error must never be converted to success.

The PostgreSQL adapter checks out one connection per transaction. It locks the tenant's approval row with FOR UPDATE, then samples the database wall clock in a separate statement and applies the conditional state transition. It commits before returning success. Transaction-local lock and statement timeouts bound contention; timeout and database errors reject without authorizing execution. Different application instances use the same authoritative database writer. See ADR-003 for migration, connection, and failover requirements.

Database time determines request creation, expiry, and transition timestamps. Keep the database host's time synchronized. Clock rollback can extend apparent validity, so time discipline remains an operational requirement. API timestamps are integer Unix milliseconds. An expired record retains its stored state; expiry is not a background state change.

The optional SQLite adapter uses a write lock and the application clock. Its guarantee is confined to processes sharing one file on a local filesystem. Do not use that adapter as the production path for multiple application hosts.

## Canonical arguments

The version-one binding hashes a JSON array containing the domain string `approvalkit:v1`, tenant, actor, tool, and canonical argument text. Encoding the tuple as JSON avoids delimiter ambiguity. Use Node's SHA-256 implementation; no custom cryptography is involved.

The canonical encoder accepts a restricted JSON value model: null, booleans, well-formed strings, finite numbers, dense arrays, and plain objects. Object keys sort by UTF-16 code units; arrays preserve order; strings are not Unicode-normalized. Number serialization follows JavaScript JSON serialization. Negative zero and unsafe integers are rejected. Represent exact money in safe integer minor units or schema-validated decimal strings.

Undefined values, bigint, symbols, functions, non-plain objects, cycles, accessors, hidden properties, decorated arrays, and malformed surrogate sequences are rejected. Limits are 65536 encoded UTF-8 bytes, 10000 value nodes, 10000 own properties per container, and 32 nesting edges. This profile follows the relevant JSON canonicalization principles but is not advertised as full RFC 8785 conformance.

Accept decoded JSON data at the host boundary, not arbitrary executable JavaScript objects or proxies. The library does not parse raw JSON text and cannot detect duplicate keys already discarded by a parser. The host must reject ambiguous raw representations before review, or consistently review and execute the same parsed snapshot. Prototype mutation and hostile in-process code are outside this library's isolation boundary.

## Execution and recovery

Consumption records authorization use, not action completion. A crash between commit and dispatch leaves an unused but consumed grant. A crash after a provider accepts the action can leave an unknown outcome. Neither permits ordinary consumption again.

Persist the approval ID as the provider idempotency key and record the exact tool, payload, dispatch attempt, and provider receipt in the host execution ledger. If the provider supports durable idempotency, authorized recovery can reconcile and repeat the same action under the same key within the provider's retention window. If the provider cannot determine or deduplicate the outcome, require reconciliation before a new approval or another dispatch. Do not reset consumed grants or issue replacement approvals automatically.

Restoring a database backup can resurrect grants consumed after the backup. Stop executors and invalidate restored live grants before reopening traffic; reconcile external outcomes independently. For PostgreSQL, use supported logical or physical backups, rehearse restoration into an isolated database, and account for failover data loss. Asynchronous replication can lose acknowledged consumption records on promotion. Define recovery objectives and replication policy before treating a replica as a safe replacement writer.

The PostgreSQL example exercises approval transitions using synthetic data and makes no provider call. The optional SQLite example uses an in-memory provider ledger; it does not establish durable provider idempotency. Tests separately demonstrate database persistence and process termination after the consumption commit.
