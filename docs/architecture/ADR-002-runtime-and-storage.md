# ADR-002: TypeScript library and SQLite storage

## Status

Runtime decision retained. SQLite is now an optional local adapter; ADR-003 defines the production storage architecture.

## Context

The first consumer is a trusted agent application. It needs a typed library and a durable approval boundary without a new network service. The repository had no runtime, package layout, or dependencies.

## Decision

Use strict TypeScript, ESM, and Node.js 26. Compile library code and declarations with TypeScript 6.0, which is supported by the selected lint tooling. Test on the installed Node.js 26 runtime. The core and optional SQLite adapter use Node's standard library. The PostgreSQL adapter uses pg, as described in ADR-003.

Go is suitable for a separately operated service but would require a process or network boundary for JavaScript consumers. Rust is suitable for native embedding but adds build and binding work that this milestone does not require.

Use a trusted storage interface for request, approval, inspection, revocation, and consumption. The SQLite implementation uses transactions with an immediate write lock and conditional state transitions. Sample time after acquiring the lock. Only one consumer may transition an approved record to consumed. Revocation competes for the same write lock.

Bind records to a versioned SHA-256 digest over tenant, actor, tool, and canonical JSON arguments. Hashes are equality checks, not signatures or proof of identity. Grant identifiers use Node's cryptographic random UUID implementation. The host must authorize every library operation.

## Consequences

SQLite supports multiple processes sharing one database on a local filesystem. This adapter does not establish multi-host or replicated-database correctness. Synchronous transactions briefly block the Node event loop; services needing higher throughput should implement the storage contract against their database.

The package remains private and unlicensed. There is no provider integration, hosted service, or UI in this library milestone.

## Validation

Test changed bindings, expiry at the exact boundary, revocation, concurrent processes, persistence across reopen, and interrupted execution after consumption. Check the compiled exports and declaration files.

## Sources

- [Node SQLite API](https://nodejs.org/api/sqlite.html)
- [SQLite transactions](https://www.sqlite.org/lang_transaction.html)
- [JSON canonicalization](https://www.rfc-editor.org/rfc/rfc8785)
