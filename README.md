# `zkpaycc/app` (v2)

zkpay is software for taking crypto payments. Your customer pays a contract that can only pay you, and zkpay never holds or controls the money.

This is the backend, built from one image and run as three processes (`api`, `monitor`, `worker`) on Node 26, NestJS 12, TypeScript 7.1, TypeORM 1.1, BullMQ 6, Postgres 18.6, and Valkey 9.1 over the Redis protocol (`D-153`, `D-167`, `D-168`, `D-169`, `D-181`, `D-186`).

## Architecture

- `apps/api`: HTTP API v2, payment reads with `ETag`/`304`, auth (CAIP-122 + HS256 JWT + scoped `zk_live_`/`zk_test_` API keys). Zero Cloud KMS permissions; ESLint bans importing `@app/signing`.
- `apps/monitor`: Registry-driven chain workers (`eip155`, `solana`, `sui`), transfer store + matcher, ledger of forwards from finalized sweep events. Zero Cloud KMS permissions; ESLint bans importing `@app/signing`.
- `apps/sweeper`: Work selection, sweep economics, EVM/Solana/Sui sweep execution via `@app/signing`.
- `apps/relay`: Postgres outbox poller, live updates pushed to the `zkpay-realtime` Cloudflare Worker (`apps/realtime` in the web repo), EIP-712 signed webhook delivery via `@app/signing` + `@app/http` SSRF-safe client.
- `libs/domain`: Config schemas, known-example secret guard, IP HMAC, account canonicalization, payment state rules (`computeState`), what a payer sees of a payment (`projectPayment`), webhook bodies (`renderEvent`), destination validation.
- `libs/db`: TypeORM 1.1 `DataSource`, v2 entities, the migration and its linter, the one place that moves payments on (`applyTransitions`), `OwnerScope` owner-scoped query helpers (`AUTH-03`).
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

```mermaid
flowchart LR
  API["api"] --> DB[("Postgres, Valkey")]
  MON["monitor"] --> DB
  subgraph WRK["worker"]
    SWP["sweeper"]
    REL["relay"]
  end
  WRK --> DB
  WRK -- "sign" --> KMS["Cloud KMS"]
  API & MON & SWP --> RPC["RPC providers"]
  REL -- "live push" --> RT["zkpay-realtime<br/>Cloudflare"]
  REL -- "webhooks" --> M["Merchant servers"]
```

`sweeper` and `relay` are the only roles that may share a process. Each still writes its own Redis heartbeat, and `main.js sweeper` and `main.js relay` still run alone, so splitting the worker into two pools needs no application change. It takes a second pool in Terraform, and that pool added to `scripts/deploy-live.sh`, `rollout-and-verify.sh` and the Cloud Build config. `main.js migrate` applies migrations and exits. `main.js check-readiness` waits until `monitor`, `sweeper` and `relay` all report the expected image tag.

For local signing, `LOCAL_EVM_PRIVATE_KEY` is the sweeper's operator key and `LOCAL_WEBHOOK_PRIVATE_KEYS` (comma-separated, first one is primary) holds the relay's webhook keys. Without one the relay sends nothing and never reports ready. Compose uses the first account of Anvil, which everybody knows. Production accepts only Cloud KMS.

## Quickstart

```bash
pnpm install
pnpm build
pnpm test
```

The tests start their own Postgres and Valkey through Testcontainers, so Docker has to be running, and some need the `anvil` of Foundry `v1.11.0`. Set `DATABASE_URL` and `REDIS_URL` to use other databases. `pnpm test:fork` runs the whole payment flow on two local Anvil chains that stand in for Ethereum and Base. `pnpm test:sui` sweeps deposits on a Sui network that it starts on your machine, for which it needs the Sui CLI `mainnet-v1.86.1`. `pnpm test:live` takes a recent transfer from each public testnet, watches its recipient, and checks that the monitor confirms the payment. It needs no key or funds, and CI leaves it out because public nodes can be down. `pnpm test:scale` measures our reads and writes on a database of the live size that holds a year of payments. It writes 200,000 of them first (`SCALE_PAYMENTS` changes the number), and a database that you name keeps them for the next run. For a local stack, run `docker compose up -d postgres redis` and `pnpm db:migrate`.

## Deploy

A push to `main` queues a Cloud Build that a maintainer approves in Google Cloud. It builds the image, runs the migrations, updates `api`, `monitor` and `worker`, and puts the previous `monitor` and `worker` images back if the new ones do not report ready. `pnpm rollback:live <tag>` goes back to an earlier version. Infrastructure and commands are in [terraform/README.md](terraform/README.md). The design and the reasons are in the `docs` repo (`02-architecture.md`, `09-operations.md`).

## License

Business Source License 1.1 with an additional use grant, see [LICENSE](LICENSE). `apps/monitor` is Apache-2.0.
