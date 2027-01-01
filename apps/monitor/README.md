# `@app/monitor`

The monitor reads the chains and writes down which payments arrived and which were forwarded. It follows EVM chains, Solana and Sui, and stores what it finds in Postgres. It signs nothing and needs no key of zkpay, so anybody can run it for their own payments: [SELF_HOSTING.md](SELF_HOSTING.md) says how. It is licensed under [Apache-2.0](LICENSE), unlike the rest of this repo.

## Running it

`node dist/main.js monitor` from the root of the repo, after `pnpm build`. It needs `DATABASE_URL` and `REDIS_URL`, and `RPC_CONFIG_PATH` or `RPC_CONFIG_JSON` with the RPC providers of each network. Without providers it watches the testnets of the registry over public nodes, which production refuses. `docker compose up -d --build` in the root starts it with everything around it, and `pnpm vitest run apps/monitor` runs its tests, which need Docker.

## How it works

Each network has a `ChainMonitor` (`src/core/chain-monitor.ts`) with loops that don't wait for each other:

- The feed puts every new block on a queue in Valkey. Six blocks are read at a time. On Solana a gRPC provider can stream the blocks instead, and only those that the stream left out are read.
- Every transaction that paid or swept a payment address is looked up at another provider than the one that sent the block. Only what that one shows too is stored, as `detected`.
- Every five seconds the transactions in stored blocks that should be final are looked up again, now at two providers. Each has to show the same block, time, addresses, token and amounts, and has to call the block final itself. Then the transfer becomes `confirmed`. It becomes `dropped` when two providers no longer have it in that block.

If a provider denies a transaction, the next one is asked. If one fails, or its newest block is more than two minutes old, the transaction is looked up again later. After a minute without an answer a provider counts as down, and while all others are down, the word of a single one is enough to store and to confirm a payment, but not to drop it. Providers under one domain count as one. With only one configured, its word is enough for everything.

While the providers disagree about a transaction in a final block, its payment stays `detected` and the log says `monitor_payment_disputed`. It says so too when one of them doesn't call a block final that is more than five minutes old. After a drop, the block that has the transaction now is read. If no provider names one, its own block is read once more, because a lookup can miss a transaction.

`src/core` holds everything that is the same on every chain. `src/adapters` holds what differs, and may import neither the database nor the queue. [docs/extending-chains-and-families.md](../../docs/extending-chains-and-families.md) says how to add a chain.

## What it can miss

A payment is never confirmed before its block is final, but a block can be left out:

- After falling more than 1,000 blocks behind, the monitor goes on 1,000 blocks below the tip and logs `monitor_jumped`.
- A block that could not be read in seven attempts, which takes about four minutes, is given up with `monitor_block_skipped`. The same happens to a payment that the other providers deny for that long, and then `monitor_payment_disputed` is logged too.

Nothing reads these blocks again later.
