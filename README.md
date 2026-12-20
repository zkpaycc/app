# `zkpaycc/app` (v2)

Four-process backend built from one image (`api`, `monitor`, `sweeper`, `relay`) on Node 26, NestJS 12, TypeScript 7.1, TypeORM 1.1, BullMQ 6, Postgres 18.6, and Redis 8.12.2 (`D-153`, `D-167`, `D-168`, `D-169`).

## Architecture

- `apps/api`: HTTP API v2, SSE streams, auth (CAIP-122 + HS256 JWT + scoped `zk_live_`/`zk_test_` API keys). Zero Cloud KMS permissions; ESLint bans importing `@app/signing`.
- `apps/monitor`: Registry-driven chain workers (`eip155`, `solana`, `sui`), transfer store + matcher, settlement ledger from finalized sweep events. Zero Cloud KMS permissions; ESLint bans importing `@app/signing`.
- `apps/sweeper`: Work selection, sweep economics, EVM/Solana/Sui sweep execution via `@app/signing`, pre-funding executor.
- `apps/relay`: Postgres outbox poller, Redis SSE fan-out, EIP-712 signed webhook delivery via `@app/signing` + `@app/http` SSRF-safe client.
- `libs/domain`: Config schemas, known-example secret guard, IP HMAC, account canonicalization, payment state machine (`computeState` / `applyTransition`), payer projection, deterministic webhook renderer (`renderEvent`), destination validation.
- `libs/db`: TypeORM 1.1 `DataSource`, v2 entities, expand-only migrations + linter + drift checker, `OwnerScope` owner-scoped query helpers (`AUTH-03`).
- `libs/http`: SSRF-safe HTTP client (`WH-04`).
- `libs/chain`: Hash-verified `RegistryProvider` and multi-provider RPC pool (`MON-03`).
- `libs/signing`: `@app/signing` Cloud KMS + local-dev signer with strict tx allow-list and gas/fee caps (`SWP-03`).

## Quickstart

```bash
pnpm install
docker compose up -d postgres redis
pnpm db:migrate
pnpm build
pnpm test
```
