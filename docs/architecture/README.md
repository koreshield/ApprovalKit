# ApprovalKit architecture

A standalone approval library that binds authorization to tenant, actor, tool, and canonical action arguments. The host owns identity, authorization, durable storage, and tool execution.

## Design constraints

- Each approval binds the tenant, actor, tool, and canonical action arguments.
- Changed arguments, expired grants, revoked grants, and consumed grants are rejected.
- Storage permits at most one successful consumption under concurrency.
- The host owns authentication, authorization, tool execution, and recovery after consumption.

## Decisions

- [ADR-001: Initial scope](ADR-001-initial-scope.md).
