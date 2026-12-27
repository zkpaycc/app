# `zkpaycc/app` (v2)

zkpay is software for taking crypto payments. Your customer pays a contract that can only pay you, and zkpay never holds or controls the money.

This is the backend: one image that runs as three processes, on Node 26 with NestJS, TypeORM, BullMQ, Postgres 18 and Valkey 9.1.

## What is where

- `apps/api`: the HTTP API. People sign in with their wallet, servers with an API key (`zk_live_`, `zk_test_`).
- `apps/monitor`: reads the chains, and stores the payments that arrive and the forwards that leave. A payment is confirmed once its block is final.
- `apps/sweeper`: forwards what has arrived, with one transaction for many deposits where the chain allows it.
- `apps/relay`: verifies payment events against on-chain truth via `@app/chain`'s generic `getTransaction()`, sends signed webhooks to merchants with isolated lanes and a 5s hard timeout, and pushes live updates to the Cloudflare Worker `apps/realtime` in the web repo. See [apps/relay/README.md](apps/relay/README.md).
- `libs/domain`: the settings, what a payment is and how it moves from one state to the next, and what payers and webhooks see of it.
- `libs/db`: the tables, `applyTransitions`, which is the only code that moves payments on, and the queries of the API. Those for the rows of a merchant take an `OwnerScope`.
- `libs/chain`: the registry of networks and tokens, pure generic blockchain primitives (`getTransaction()`, `finalityOf()`), and the pool that asks one RPC provider after the other.
- `libs/signing`: signs webhooks and sweeps with keys in Cloud KMS, and refuses every other transaction.
- `libs/http`: an HTTP client that reaches no private address, and the server for `/livez` and `/readyz`.
- `libs/process-host`: runs one or more modules as one process.

Only the worker can sign. The service accounts of `api` and `monitor` have no right to use a key, and ESLint refuses the import of `@app/signing` there. See [docs/generic-chain-adapters.md](docs/generic-chain-adapters.md) for the Generic Chain Adapter architecture and [docs/extending-chains-and-families.md](docs/extending-chains-and-families.md) for how to add a chain or family.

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
  API & MON & SWP & REL --> RPC["RPC providers"]
  REL -- "live push" --> RT["zkpay-realtime<br/>Cloudflare"]
  REL -- "webhooks" --> M["Merchant servers"]
```

`sweeper` and `relay` are the only roles that may share a process. Each still writes its own Redis heartbeat, and `main.js sweeper` and `main.js relay` still run alone, so splitting the worker into two pools needs no application change. It takes a second pool in Terraform, and that pool added to `scripts/deploy-live.sh`, `rollout-and-verify.sh` and the Cloud Build config. `main.js migrate` applies migrations and exits. `main.js check-readiness` waits until `monitor`, `sweeper` and `relay` all report the expected image tag.

For local signing, `LOCAL_EVM_PRIVATE_KEY`, `LOCAL_SOLANA_KEYPAIR_JSON` and `LOCAL_SUI_PRIVATE_KEY` are the sweeper's operator keys, and `LOCAL_WEBHOOK_PRIVATE_KEYS` (comma-separated, first one is primary) holds the relay's webhook keys. Without one the relay sends nothing and never reports ready, and neither does the sweeper while an open network has no key. Compose sets only the webhook key, the first account of Anvil, which everybody knows. Production accepts only Cloud KMS.

## Quickstart

```bash
pnpm install
pnpm build
pnpm test
```

The tests start their own Postgres and Valkey through Testcontainers, so Docker has to be running. With `DATABASE_URL` and `REDIS_URL` they use yours, and empty them.

| Command | What it does | Needs |
| --- | --- | --- |
| `pnpm test` | Tests every package | `anvil` of Foundry `v1.11.0` |
| `pnpm test:fork` | Takes payments from the API to the webhook, on two local Anvil chains that stand in for Ethereum and Base | `anvil` of Foundry `v1.11.0` |
| `pnpm test:sui` | Sweeps deposits on a Sui network that it starts on your machine | Sui CLI `mainnet-v1.86.1` |
| `pnpm test:scale` | Measures reads and writes in a database of the live size that holds a year of payments. It writes 200,000 of them first, or `SCALE_PAYMENTS`, and a database that you name keeps them for the next run | A few minutes |
| `pnpm test:live` | Takes a recent transfer from each public testnet and checks that the monitor confirms the payment. CI leaves it out, because public nodes can be down | Nothing |

For a local stack, run `docker compose up -d postgres redis` and `pnpm db:migrate`. `docker compose up -d --build` starts the processes too, on the public nodes of every testnet that is open in `@zkpay/registry`.

## Deploy

A push to `main` queues a Cloud Build that a maintainer approves in Google Cloud. It builds the image, runs the migrations, updates `api`, `monitor` and `worker`, and puts the previous `monitor` and `worker` images back if the new ones do not report ready. `pnpm rollback:live <tag>` goes back to an earlier version. Infrastructure and commands are in [terraform/README.md](terraform/README.md). The design and the reasons are in the `docs` repo (`02-architecture.md`, `09-operations.md`).

## License

Business Source License 1.1 with an additional use grant, see [LICENSE](LICENSE). `apps/monitor` is Apache-2.0.
