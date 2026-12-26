# Running the monitor yourself

The monitor watches the chains for payments. It is licensed under Apache-2.0 and needs nothing from zkpay: no account, no key and no zkpay server. It looks for the `zkpay1...` payment ids you minted, asks your own RPC endpoints, and writes the transfers, the state of each payment and its events to your own PostgreSQL database.

The `monitor-selfhost` container target leaves out the api, the sweeper, the relay and everything that signs.

## What you need

- Docker Engine with Compose v2 (`docker compose`)
- At least one RPC endpoint for every network you want to watch: Ethereum, Base, BNB Smart Chain, Solana, Sui or their testnets
- `zkpay1...` payment ids, minted with `@zkpay/sdk`

## Start it

1. Copy the example files in `apps/monitor/`:

```bash
cd apps/monitor
cp .env.selfhost.example .env.selfhost
cp rpc.selfhost.example.json rpc.selfhost.json
```

2. Set `POSTGRES_PASSWORD` in `.env.selfhost`. `openssl rand -hex 32` makes one without characters that break a database URL.

3. Edit `rpc.selfhost.json`. The monitor watches the networks that it names:
   - A network is named by its CAIP-2 id, for example `eip155:11155111`, and has to be open in the registry of `@zkpay/registry`. The monitor does not start with one that is not.
   - A network needs at least one provider. Name two or more where you can, each with a name of its own. They are asked in the order you list them, and one that is slow, limited or failing comes after the others. A provider that serves another chain than the one it is listed under is left out, with `rpc_provider_on_other_network` in the log.
   - EVM providers have to serve `eth_getBlockReceipts`.
   - An EVM chain that does not log transfers of its own coin yet (EIP-7708) shows the coin that a contract sends only in traces. To see such payments, mark a provider that serves `debug_traceBlockByHash` with `"capabilities": { "trace": true }`.
   - Sui is followed over gRPC (`"transport": "grpc"`). The objects of a payment are read without a key or any other header, so name at least one provider that needs none. Full nodes drop old transactions after about two weeks, so on mainnet also name a GraphQL endpoint that needs none (`"transport": "graphql"`).
   - If a provider needs a key, name a variable in its entry (`"auth": "ETHEREUM_RPC_AUTH"`) and set it in `.env.selfhost` as `'<header>: <key>'`, for example `'x-api-key: abc123'`. The monitor does not start while a named variable is empty.

4. Create `watch-ids.txt` with one payment id on a line. Leave it empty if your own service adds payments to the database, but create it, because Compose does not start without it.

5. Start Postgres and Valkey, create the tables and start the monitor:

```bash
docker compose -f docker-compose.selfhost.yml --env-file .env.selfhost up -d --build
```

## Health probes

The monitor answers on port 9101 of this machine:

- `GET http://127.0.0.1:9101/livez`: the process runs.
- `GET http://127.0.0.1:9101/readyz`: Postgres and Valkey answer, and every network you watch makes progress. It turns red when a network has stored no block for five minutes, or could prove none of the blocks that should be final for as long. That is nearly always a provider problem, and the monitor goes on by itself once one answers again.

## Adding payments to watch

- **From a file**: add the ids to `watch-ids.txt` and restart the monitor. It stores the ones it does not know yet, with `registered_via = 'selfhost'`. If a line is no payment id, or names a network that is not in `rpc.selfhost.json`, a token that the registry does not list or a contract that the chain does not confirm, the monitor does not start and names every such line.
- **From your own service**: insert into `payments`. The monitor looks the addresses of every block up in that table, so a new row counts from the next block on. On Solana it can take a block or two longer, and a payment inserted by a transaction that stays open for more than a minute is only seen after a restart, so keep those transactions short.

## Reading transfers, payments and events

Everything the monitor finds is in your PostgreSQL database:

- `transfers` (`direction = 'in'`): every confirmed and pending credit keyed uniquely by `(network, tx_hash, direction, source)`.
- `transfers` (`direction = 'sweep'`): every on-chain `Swept` or `PayoutDeferred` event, whoever triggered it (your own wallet, `zkpay-recover` or any third party).
- `payments`: `status` (`waiting`, `seen`, `below_minimum`, `partial`, `paid`, `paid_within_tolerance`, `paid_late`, `overpaid`, `wrong_asset`, `wrong_network`, `held`, and `arrivals` for a payment that takes any amount), `received_confirmed`, `received_pending`, and `settlement_status`.
- `events`: append-only transactional outbox (`payment.seen`, `payment.partial`, `payment.confirmed`, `payment.forwarded`, `payment.deferred`, etc.) written in the exact same database transaction as each state transition.

Example query for newly confirmed payments:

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
