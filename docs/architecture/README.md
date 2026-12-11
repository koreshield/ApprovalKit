# ApprovalKit architecture

The TypeScript library implements request, inspection, approval, revocation, and consumption. The production PostgreSQL adapter serializes competing transitions across application instances using row locks and the database clock. SQLite remains an optional local adapter. The synthetic refund example uses no external provider.

The host owns identity, reviewer authorization, business schemas, storage access, and tool execution. Consumption grants at most one successful claim; it does not make an external action exactly-once.

- [Approval contract](approval-contract.md): API, trust boundaries, canonical encoding, storage invariants, and recovery responsibilities.
- [ADR-001: Initial scope](ADR-001-initial-scope.md).
- [ADR-003: Production PostgreSQL](ADR-003-production-postgres.md).
- [ADR-002: Runtime and storage](ADR-002-runtime-and-storage.md).

Integration tests exercise a real PostgreSQL server with independent clients. Provider integrations and package publication are separate from database provisioning.
