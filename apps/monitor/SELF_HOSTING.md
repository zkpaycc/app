# Running the monitor yourself

The monitor watches the chains for your payments. It needs nothing from zkpay: no account, no key and no zkpay server. You give it the `zkpay1...` payment ids you minted and your own RPC endpoints, and it writes the transfers, the state of each payment and its events to your own PostgreSQL database. It is licensed under Apache-2.0.

It only watches. It forwards nothing and sends no webhooks. The `monitor-selfhost` image that you build here leaves out the api, the sweeper, the relay and everything that signs.

## What you need

- Docker Engine with Compose v2 (`docker compose`)
- `zkpay1...` payment ids, minted with `@zkpay/sdk`
- At least one RPC endpoint for every network that these ids are on

## Start it

1. Copy the example files:

   ```bash
   cd apps/monitor
   cp .env.selfhost.example .env.selfhost
   cp rpc.selfhost.example.json rpc.selfhost.json
   ```

2. Set `POSTGRES_PASSWORD` in `.env.selfhost`. `openssl rand -hex 32` makes one without characters that break a database URL.

3. List your RPC providers in `rpc.selfhost.json`, as described below.

4. Create `watch-ids.txt` with one payment id on a line. Lines that start with `#` are ignored. Leave the file empty if your own service adds payments to the database, but create it, because Compose does not start without it.

5. Start Postgres and Valkey, create the tables and start the monitor:

   ```bash
   docker compose -f docker-compose.selfhost.yml --env-file .env.selfhost up -d --build
   ```

## RPC providers

The monitor watches the networks that `rpc.selfhost.json` names, each by its CAIP-2 id, for example `eip155:11155111`. It does not start with a network on which `@zkpay/registry` lists no contract.

Name two or more providers per network where you can, each with a name of its own. They are asked in the order you list them, and one that is slow, limited or failing comes after the others. A provider that serves another chain than the one it is listed under is left out, with `rpc_provider_on_other_network` in the log.

If a provider needs a key, name a variable in its entry (`"auth": "ETHEREUM_RPC_AUTH"`) and set it in `.env.selfhost` as `'<header>: <key>'`, for example `'x-api-key: abc123'`. The name has to end in `RPC_AUTH`, or in `RPC_AUTH_2` and so on. The monitor does not start while a named variable is empty.

What the chains need:

- EVM providers have to serve `eth_getBlockReceipts`. Token transfers, direct top-level native sends, and factory `Received` events are always detected. On chains that have activated EIP-7708 native transfer logs, internal native coin sends from contracts are detected automatically from those logs.
- Solana is read over JSON-RPC. You can add a Yellowstone gRPC endpoint (`"transport": "grpc"`), which sends the blocks as they are made.
- Sui is followed over gRPC (`"transport": "grpc"`). At least one provider has to work without a key or any other header, because the objects of a payment are read without one. On mainnet also name a GraphQL endpoint without a key (`"transport": "graphql"`), because full nodes drop old transactions, and one of those is needed to check the contract.

A payment is stored and confirmed only when a second provider shows it too, so that no single one can make up a payment. Name providers of two companies for that: those under one domain count as one. With a single one per network, or when all others have been down for a minute, that one is trusted. A provider that refuses most calls because of its limits makes payments wait for that minute. Follow Solana with a key: its public nodes serve only some of the blocks, and payments in the others are missed. A payment is confirmed once its block is final. The registry says when that is on each network.

## Is it working

The monitor answers on port 9101 of this machine:

- `GET http://127.0.0.1:9101/livez`: the process runs and does not hang.
- `GET http://127.0.0.1:9101/readyz`: Postgres and Valkey answer, and every network you watch makes progress. It fails when a network has stored no block for five minutes, or could prove none of the blocks that should be final for as long. That is nearly always a provider problem, and the monitor goes on by itself once one answers again.

Keep it running, because it does not go back for blocks it left out. If a network falls more than 1,000 blocks behind, the monitor goes on 1,000 blocks below the tip and logs `monitor_jumped`. A block that no provider could serve in seven attempts, over about four minutes, is given up with `monitor_block_skipped`. `monitor_payment_disputed` in the log means that the providers disagree about a payment. It stays unconfirmed while they do, and one that was never stored is given up together with its block. Look the transaction up on an explorer and replace the provider that is wrong.

## Adding payments to watch

- From a file: add the ids to `watch-ids.txt` and restart the monitor. It stores the ones it does not know yet, with `registered_via = 'selfhost'`. It does not start while a line is no payment id, or names a network that is not in `rpc.selfhost.json`, a token that the registry does not list or a contract that the chain does not confirm. The error names those lines.
- From your own service: insert into `payments`, with `watch_address` in lower case for an EVM address and as it is for the other chains. Every block is matched against that table, so a new row counts from the next block on. With a Solana gRPC endpoint, commit the insert within a minute. A payment whose transaction stays open longer is only seen after a restart.

Only transfers in blocks read after a payment was added are found, so add a payment before you show its address.

## Reading the results

- `transfers` with `direction = 'in'`: money that reached a payment address. `status` is `detected` until the block is final, then `confirmed`, or `dropped` if the block was replaced. `match` says whether it is what the payment asked for: `expected`, `wrong_asset`, `wrong_network` or `unknown_asset`. A row is unique by `(network, tx_hash, direction, source)`.
- `transfers` with `direction = 'sweep'`: the contract forwarded the money (`match = 'swept'`) or could not (`deferred`), whoever made the call.
- `payments`: `status` (`waiting`, `seen`, `below_minimum`, `partial`, `paid`, `paid_within_tolerance`, `paid_late`, `overpaid`, `wrong_asset`, `wrong_network`, `held`, and `arrivals` for a payment that takes any amount), `received_confirmed`, `received_pending` and `settlement_status`. Amounts are in the smallest unit of the token.
- `events`: one row for each change of a payment, such as `payment.seen`, `payment.confirmed` or `payment.forwarded`, written in the same transaction as the change. `payment.state_changed` stands for a change that has no event of its own, and its `data` is empty.

The newest confirmed and forwarded payments:

```sql
SELECT seq, id, type, created_at, data->'payment'->>'id' AS payment_id, data->'payment'->>'status' AS status
FROM events
WHERE type IN ('payment.confirmed', 'payment.forwarded', 'payment.deferred')
ORDER BY seq DESC
LIMIT 20;
```

## Upgrading

Pull the new version, run its migrations, then restart the monitor:

```bash
docker compose -f docker-compose.selfhost.yml --env-file .env.selfhost run --rm --build migrate
docker compose -f docker-compose.selfhost.yml --env-file .env.selfhost up -d --build monitor
```

Until the first release for mainnets, a new version can need an empty database. From then on a migration only adds to the tables.
