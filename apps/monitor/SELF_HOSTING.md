# Self-Hosting the zkpay v2 Monitor (`MON-11`)

The zkpay v2 monitor is the protocol-mode chain watcher (`D-08`, Apache-2.0). It watches your locally-minted `zkpay1...` payment IDs directly against your own RPC endpoints and writes canonical `transfers`, payment state transitions, and `events` into your own PostgreSQL 18.6 database.

**Zero zkpay secrets, API keys, or hosted endpoints are required.** The `monitor-selfhost` container target excludes `@app/signing`, `@app/api`, `@app/sweeper`, `@app/relay`, and Cloud KMS entirely.

## Prerequisites

- Docker Engine with Compose v2 (`docker compose`)
- Your own RPC URL(s) for each CAIP-2 network you choose to enable (Ethereum, Base, BNB Smart Chain, Solana, Sui, or their testnets)
- Locally-minted `zkpay1...` payment IDs (from `@zkpay/sdk/mint` or `@zkpay/core`)

## Quickstart

1. Copy the self-host templates in `apps/monitor/`:

```bash
cd apps/monitor
cp .env.selfhost.example .env.selfhost
cp rpc.selfhost.example.json rpc.selfhost.json
```

2. Edit `.env.selfhost`:
   - Set strong local passwords (`POSTGRES_PASSWORD`) matching `DATABASE_URL`.
   - Set `ENABLED_NETWORKS` to a comma-separated list of CAIP-2 IDs from the bundled registry (for example `eip155:8453,eip155:1` or `eip155:11155111`).
   - Optionally point `WATCH_IDS_PATH` at a newline-separated file of `zkpay1...` IDs to seed on boot (blank lines and `#` comments are ignored).

3. Edit `rpc.selfhost.json` with your own RPC endpoints for every network listed in `ENABLED_NETWORKS`. For EVM internal native transfers below EIP-7708 activation, provide at least one trace-capable RPC (`"trace": true`). If a provider needs a key, name a variable in its entry (`"auth": "ETHEREUM_RPC_AUTH"`) and set it in `.env.selfhost` as `'<header>: <key>'`, for example `'x-api-key: abc123'`. The monitor stops at boot if a named variable is empty.

4. Create `watch-ids.txt` (or leave empty if your own application inserts rows directly into `payments`):

```text
# One canonical zkpay1... payment ID per line
```

5. Start Postgres 18.6, Valkey 9.1.5, run expand-only migrations, and start the monitor:

```bash
docker compose -f docker-compose.selfhost.yml --env-file .env.selfhost up -d --build
```

## Health Probes

The monitor exposes local HTTP probes on `PROBE_PORT` (default `9101`):

- `GET http://127.0.0.1:9101/livez` — process liveness
- `GET http://127.0.0.1:9101/readyz` — checks PostgreSQL 18.6 and Valkey 9.1.5 connectivity

## Adding Payment IDs to Watch

You have two options:

1. **Static or boot-seeded IDs (`WATCH_IDS_PATH`)**: add one canonical `zkpay1...` ID per line in `watch-ids.txt` and restart the monitor. Each ID is decoded, anchor-checked, derived locally, and inserted idempotently (`ON CONFLICT (digest) DO NOTHING`, `registered_via = 'selfhost'`).
2. **Dynamic registration from your own service**: insert into `payments` and run `SELECT pg_notify('zkpay_payments', encode(digest, 'hex'))`. Running monitor workers listen on `zkpay_payments` and immediately add new deposits to their in-memory Bloom filter and LRU watch cache without restarting. Insert with the monitor's own database role, or grant that role `pg_read_all_stats`. Otherwise a payment from a transaction open for over a minute can be missed until a restart if its notification is lost.

## Reading Transfers, Payment State, and Events

All outputs live in your PostgreSQL database:

- `transfers` (`direction = 'in'`): every confirmed and pending credit keyed uniquely by `(network, tx_hash, direction, source)`.
- `transfers` (`direction = 'sweep'`): every on-chain `Swept` or `PayoutDeferred` settlement (whether swept by your own wallet, `zkpay-recover`, or any third party).
- `payments`: canonical status (`waiting`, `seen`, `confirming`, `partial`, `paid`, `overpaid`, `paid_late`, `wrong_asset`, `wrong_network`, `held`), `received_confirmed`, `received_pending`, and `settlement_status`.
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

All schema changes are strictly expand-only. Pull the new version-tagged image, run the `migrate` service first, then restart `monitor`:

```bash
docker compose -f docker-compose.selfhost.yml --env-file .env.selfhost run --rm migrate
docker compose -f docker-compose.selfhost.yml --env-file .env.selfhost up -d monitor
```
