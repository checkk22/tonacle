# Merge-blocking invariants

## Sub-features

- Domain isolation
- Encryption at rest
- Default-deny / zero error oracle
- Aggregate suppression + canary absence
- Audit HMAC chain tamper cases
- Ingest compartmentalization

## How to get to it (user POV)

Same serve/admin surfaces; failures must leave deny rows in `audit.db`.

## Driving it with the harness

`harness/scenarios/b-invariants.test.ts`. Every refusal includes a positive witness read on the same server.

## Gotchas

A server that refuses everything must not turn these green.
