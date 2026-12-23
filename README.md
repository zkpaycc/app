# `zkpaycc/app` (v2)

Backend built from one image and run as three processes (`api`, `monitor`, `worker`) on Node 26, NestJS 12, TypeScript 7.1, TypeORM 1.1, BullMQ 6, Postgres 18.6, and Redis 8.12.2 (`D-153`, `D-167`, `D-168`, `D-169`).

## Architecture

- `apps/api`: HTTP API v2, SSE streams, auth (CAIP-122 + HS256 JWT + scoped `zk_live_`/`zk_test_` API keys). Zero Cloud KMS permissions; ESLint bans importing `@app/signing`.
- `apps/monitor`: Registry-driven chain workers (`eip155`, `solana`, `sui`), transfer store + matcher, settlement ledger from finalized sweep events. Zero Cloud KMS permissions; ESLint bans importing `@app/signing`.
- `apps/sweeper`: Work selection, sweep economics, EVM/Solana/Sui sweep execution via `@app/signing`, pre-funding executor.
- `apps/relay`: Postgres outbox poller, Redis SSE fan-out, EIP-712 signed webhook delivery via `@app/signing` + `@app/http` SSRF-safe client.
- `libs/domain`: Config schemas, known-example secret guard, IP HMAC, account canonicalization, payment state machine (`computeState` / `applyTransition`), payer projection, deterministic webhook renderer (`renderEvent`), destination validation.
- `libs/db`: TypeORM 1.1 `DataSource`, v2 entities, expand-only migrations + linter + drift checker, `OwnerScope` owner-scoped query helpers (`AUTH-03`).
- `libs/http`: SSRF-safe HTTP client (`WH-04`) and the `/livez` + `/readyz` probe server.
- `libs/process-host`: Runs one or more worker modules in one process on one Postgres pool, one Redis client, one registry, one probe server and one shutdown.
- `libs/chain`: Hash-verified `RegistryProvider` and multi-provider RPC pool (`MON-03`).
- `libs/signing`: `@app/signing` Cloud KMS + local-dev signer with strict tx allow-list and gas/fee caps (`SWP-03`).

## Processes

`node dist/main.js <role>` picks what an image runs.

| Process | Command | Contents |
| --- | --- | --- |
| `api` | `main.js api` | HTTP API |
| `monitor` | `main.js monitor` | Chain followers |
| `worker` | `main.js sweeper relay` | Sweeper and relay modules together |

`sweeper` and `relay` are the only roles that may share a process. Each still writes its own Redis heartbeat, and `main.js sweeper` and `main.js relay` still run alone, so splitting the worker into two pools changes only Terraform. `main.js migrate` applies migrations and exits. `main.js check-readiness` waits until `monitor`, `sweeper` and `relay` all report the expected image tag.

For local signing, `LOCAL_EVM_PRIVATE_KEY` is the sweeper's operator key and `LOCAL_WEBHOOK_PRIVATE_KEYS` (comma-separated, first one is primary) holds the relay's webhook keys. Production accepts only Cloud KMS.

## Quickstart

```bash
pnpm install
docker compose up -d postgres redis
pnpm db:migrate
pnpm build
pnpm test
```
