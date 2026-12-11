# ADR-001: Initial scope

## Status

Accepted. Implemented and tested locally with the TypeScript library and PostgreSQL production adapter. SQLite is optional for local use.

## Context

Approval can become invalid between review and execution: the amount, recipient, tenant, or tool arguments may change. Retries and concurrent workers can also reuse a grant. An approval therefore needs to identify one exact action and support atomic consumption.

## Decision

Provide a standalone approval library that binds each grant to a tenant, actor, tool, and canonical action arguments. Grants expire and can be revoked. The storage contract requires atomic consumption. Demonstrate the lifecycle with a synthetic refund action. The host application owns identity, authorization, durable storage, and tool execution.

## Consequences

Atomic consumption prevents two workers from claiming the same grant. It does not make an external action execute exactly once. The host application must handle idempotency and recovery when execution fails after a grant is consumed.

## Validation

- Changing the amount, recipient, tenant, actor, or tool invalidates the grant.
- Expiry and revocation are enforced at consumption time.
- Concurrent attempts consume a grant no more than once.
- Serialization ambiguity and crash/retry behavior have explicit tests and documented limits.
