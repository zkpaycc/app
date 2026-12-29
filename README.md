# The backend of zkpay

zkpay is software for taking crypto payments. Your customer pays a contract that can only pay you, and zkpay never holds or controls the money.

This repo is the backend: the HTTP API, the processes that watch the chains, forward the money and send webhooks, and the Terraform they run on. It uses Node 26, NestJS, TypeORM, BullMQ, Postgres 18 and Valkey 9.1. The API reference is on [docs.zkpay.cc](https://docs.zkpay.cc).

## Run it

You need Node 26, pnpm, Docker and `anvil` of Foundry `v1.11.0`.

```bash
pnpm install
pnpm build
pnpm test
```

The tests start their own Postgres and Valkey in Docker. If `DATABASE_URL` and `REDIS_URL` are set, they use those instead, **and empty them**.

`docker compose up -d --build` starts everything on your machine, with the API on port 3000. It reads the public nodes of every testnet that is open in `@zkpay/registry`. To run the processes yourself, start only the stores and create the tables:

```bash
docker compose up -d postgres redis
DATABASE_URL=postgresql://zkpay:zkpay_dev_password@localhost:5432/zkpay pnpm db:migrate
```

The settings that each process needs are in `docker-compose.yml`.

### Keys on your machine

The worker signs with keys from the environment. Production refuses them and takes only Cloud KMS.

| Variable | Signs |
| --- | --- |
| `LOCAL_EVM_PRIVATE_KEY`, `LOCAL_SOLANA_KEYPAIR_JSON`, `LOCAL_SUI_PRIVATE_KEY` | The transactions that forward money, for each network family |
| `LOCAL_WEBHOOK_PRIVATE_KEYS` | Webhooks. Separate several keys with commas, the first one is the primary |

A worker with a key missing keeps running but never reports ready. Compose sets only the webhook key, which is the first account of Anvil and known to everybody, so it sends webhooks and forwards nothing.

### More tests

| Command | What it does | Needs |
| --- | --- | --- |
| `pnpm test:fork` | Takes payments from the API to the webhook on two local Anvil chains, which stand in for Ethereum and Base | `anvil` |
| `pnpm test:sui` | Forwards deposits on a Sui network that it starts on your machine | Sui CLI `mainnet-v1.86.1` |
| `pnpm test:scale` | Measures reads and writes in a database of the live size with 200,000 payments, or as many as `SCALE_PAYMENTS` says. A database that you name keeps them for the next run | A few minutes |
| `pnpm test:live` | Takes a recent transfer from each public testnet and checks that the monitor confirms it. CI leaves it out, because public nodes can be down | The internet |

`pnpm lint` runs ESLint and the checks in `tools/`. After a change to a route or a description, run `pnpm build` and `pnpm openapi:generate`, and commit `apps/api/openapi.json`.

## What is where

| Folder | What it does |
| --- | --- |
| `apps/api` | The HTTP API. People sign in with their wallet, servers use an API key (`zk_live_`, `zk_test_`) |
| `apps/monitor` | Reads the chains and stores the payments that arrive and the forwards that leave. When a payment counts as confirmed is set for each network in `@zkpay/registry` |
| `apps/sweeper` | Forwards what has arrived, which the code calls a sweep. One transaction covers many deposits where the chain allows it |
| `apps/relay` | Looks each payment up on the chain once more, then sends the signed webhook. It also pushes live updates to checkout pages, through the Worker `apps/realtime` in the `web` repo. See [its README](apps/relay/README.md) |
| `libs/domain` | The settings, the states of a payment, and what payers and webhooks see of it |
| `libs/db` | The tables and queries. Only `applyTransitions` changes the state of a payment, and queries for the rows of an account take an `OwnerScope` |
| `libs/chain` | The networks and tokens, reading a transaction on any chain, and the pool that asks one RPC provider after the other |
| `libs/signing` | Signs with keys in Cloud KMS: webhooks, sweeps, and the few transactions that cancel a sweep or empty the worker's own wallet. It refuses everything else |
| `libs/http` | An HTTP client that reaches no private address, and the server for `/livez` and `/readyz` |
| `libs/process-host` | Runs one or more modules as one process |
| `terraform/` | The infrastructure, see [its README](terraform/README.md) |

Only the worker can sign. The service accounts of `api` and `monitor` have no right to use a key, and ESLint refuses the import of `@app/signing` there.

Two guides explain the chain code: [where it goes](docs/generic-chain-adapters.md), and [how to add a chain or a family](docs/extending-chains-and-families.md).

## Processes

One image runs as three processes. The arguments of `node dist/main.js` pick which one:

| Arguments | What runs |
| --- | --- |
| `api` | The HTTP API |
| `monitor` | The monitor |
| `sweeper relay` | The process `worker`, with the sweeper and the relay together. Each can also run alone |
| `migrate` | Applies the migrations and exits |
| `check-readiness` | Waits until `monitor`, `sweeper` and `relay` all report the expected image tag |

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
  REL -- "live updates" --> RT["zkpay-realtime<br/>Cloudflare"]
  REL -- "webhooks" --> M["Webhook endpoints"]
```

## Deploy

A push to `main` queues a Cloud Build, which a maintainer approves in Google Cloud. It builds the image, runs the migrations and updates `monitor` and `worker`, then `api` once those two report ready. If they don't, their previous images come back and `api` stays as it was. `pnpm rollback:live <tag>` goes back to an earlier version. Read [terraform/README.md](terraform/README.md#planning-applying-and-rolling-back) first, because some versions cannot come back.

## License

Business Source License 1.1 with an additional use grant, see [LICENSE](LICENSE). `apps/monitor` is Apache-2.0.
