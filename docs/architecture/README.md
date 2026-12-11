# ApprovalKit architecture

ApprovalKit consists of an independently usable TypeScript approval library, a PostgreSQL production storage and execution-ledger backend, an authenticated versioned HTTP API service, a transactional outbox worker with pluggable provider adapters, and a Reviewer and Operator console. SQLite remains an optional local adapter for the core library.

The core PostgreSQL adapter serializes competing approval transitions across application instances using row locks and the database clock. The execution ledger pairs approval consumption with outbox scheduling in a single PostgreSQL transaction, records every dispatch attempt and provider receipt, and supports authorized operator reconciliation without resetting consumed grants.

- [Approval contract](approval-contract.md): API, trust boundaries, canonical encoding, storage invariants, and recovery responsibilities.
- [ADR-001: Initial scope](ADR-001-initial-scope.md).
- [ADR-002: Runtime and storage](ADR-002-runtime-and-storage.md).
- [ADR-003: Production PostgreSQL](ADR-003-production-postgres.md).
- [ADR-004: Service, execution ledger, and review console](ADR-004-service-and-execution-ledger.md).

Integration tests exercise a real PostgreSQL 16 server with independent clients, worker lease expiry, provider contract failures, and least-privilege runtime database roles.
