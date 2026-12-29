# `@app/monitor`

The monitor reads the chains and writes down which payments arrived and which were forwarded. It follows EVM chains, Solana and Sui, and stores what it finds in Postgres. It signs nothing and needs no key of zkpay, so anybody can run it for their own payments: [SELF_HOSTING.md](SELF_HOSTING.md) says how. It is licensed under [Apache-2.0](LICENSE), unlike the rest of this repo.

## Running it

`node dist/main.js monitor` from the root of the repo, after `pnpm build`. It needs `DATABASE_URL` and `REDIS_URL`, and `RPC_CONFIG_PATH` or `RPC_CONFIG_JSON` with the RPC providers of each network. Without providers it watches the testnets of the registry over public nodes, which production refuses. `docker compose up -d --build` in the root starts it with everything around it, and `pnpm vitest run apps/monitor` runs its tests, which need Docker.

## How it works

Each network has a `ChainMonitor` (`src/core/chain-monitor.ts`) with loops that don't wait for each other:

- The feed puts every new block on a queue in Valkey. Six blocks are read at a time, and their transfers are stored as `detected`. On Solana a gRPC provider can stream the blocks instead, and only those that the stream left out are read.
- Transfers that only show in traces are added by a second queue, on EVM chains that don't log transfers of their own coin.
- Every five seconds the stored blocks are compared with the final chain. Their transfers become `confirmed`, or `dropped` when the block is not part of it.

`src/core` holds everything that is the same on every chain. `src/adapters` holds what differs, and may import neither the database nor the queue. [docs/extending-chains-and-families.md](../../docs/extending-chains-and-families.md) says how to add a chain.

## What it can miss

A payment is never confirmed without proof that its block is final, but a block can be left out:

- After falling more than 1,000 blocks behind, the monitor goes on 1,000 blocks below the tip and logs `monitor_jumped`.
- A block that could not be read in seven attempts, which takes about four minutes, is given up with `monitor_block_skipped`.

Nothing reads these blocks again later.
