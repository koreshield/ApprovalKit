# ADR-003: PostgreSQL production storage

## Status

Accepted and implemented. Supersedes ADR-002's SQLite storage choice for production. SQLite remains an optional local adapter.

## Context

ApprovalKit must coordinate production application instances through a shared database. A local file is not an appropriate deployment boundary for these consumers. Application clocks and process-local locks must not decide grant validity across instances.

## Decision

Use PostgreSQL 16 or newer through node-postgres. The host supplies a connection pool and owns its configuration, error handling, and shutdown. Use a dedicated approvalkit schema in a dedicated database. Provision separate migration and runtime roles. Runtime requires CONNECT, schema USAGE, and SELECT/INSERT/UPDATE on approvals; it has no schema ownership or DELETE privilege.

Each operation uses one checked-out connection and an explicit transaction. Transitions select the exact tenant and ID with FOR UPDATE, then evaluate conditions in a separate statement using clock_timestamp(). That time is evaluated after any lock wait. READ COMMITTED allows a waiting transition to observe the preceding committed state. The conditional update verifies state, binding, and expiry again.

Set transaction-local lock and statement timeouts, idle-in-transaction timeout, and synchronous_commit=on. Commit before returning a successful claim. Roll back errors and discard connections when rollback fails. Do not automatically retry ambiguous commits. Connection establishment and pool acquisition limits remain host configuration.

Apply numbered SQL migrations explicitly using the migration role. Serialize migrations with a transaction-scoped advisory lock. Record SHA-256 migration checksums and reject modified or unknown applied migrations. Constructors perform no DDL.

## Consequences

Multiple application hosts can coordinate against one authoritative PostgreSQL writer. They do not share local files or application clocks. Use the writer endpoint for all approval operations. Database access remains a trusted boundary; grants must not be writable by agents or untrusted callers.

synchronous_commit protects local commit durability under normal PostgreSQL durability settings. It does not make asynchronous replica promotion lossless. Use an appropriate synchronous replication and failover policy if committed-grant loss is unacceptable. Never restore stale grants and resume execution without reconciliation.

The host must configure TLS for remote database traffic, bounded pool sizes, idle-pool error handling, monitoring, backups, and recovery. Keep PostgreSQL on a private network. Approval consumption still does not make a provider call exactly-once.

## Validation

The PostgreSQL integration suite exercises migration integrity, binding rejection, lifecycle transitions, database-clock expiry after contention, competing processes with separate pools, lock timeout recovery, process death after commit, and runtime privilege limits. The same driver and adapter are used for deployment verification. Test results and deployment evidence are tracked separately from this design decision.

## References

- [PostgreSQL explicit locking](https://www.postgresql.org/docs/16/explicit-locking.html)
- [PostgreSQL current-time functions](https://www.postgresql.org/docs/16/functions-datetime.html#FUNCTIONS-DATETIME-CURRENT)
- [node-postgres transactions](https://node-postgres.com/features/transactions)
