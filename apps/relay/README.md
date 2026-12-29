# `@app/relay`

The relay turns the rows of the `events` table into signed webhooks, and pushes the state of a payment to open checkout pages. It knows no chain: everything it needs from one goes through `@app/chain`, and ESLint refuses a chain SDK here. How that interface works is in [docs/generic-chain-adapters.md](../../docs/generic-chain-adapters.md).

## Running it

It is a module of the backend's image: `node dist/main.js relay` runs it alone, and the `worker` process runs it together with the sweeper. Any number of relays can run at once. Postgres holds what is left to send, and Valkey only holds whose turn it is.

Without a signing key the relay sends nothing and never reports ready. With `SIGNER_BACKEND=kms`, which production requires, the keys are named in `KMS_WEBHOOK_KEY_NAMES`, otherwise they come from `LOCAL_WEBHOOK_PRIVATE_KEYS`. Every webhook carries one signature per key.

| Setting | Default | What it does |
| --- | --- | --- |
| `RELAY_SIGNATURES_PER_SECOND` | 30 | The most signatures a second, for all relays together |
| `RELAY_MAX_ATTEMPTS` | 20 | Attempts before a delivery is given up |
| `RELAY_HTTP_TIMEOUT_MS` | 5000 | Time for one request, from the DNS lookup to the end of the answer |
| `RELAY_VERIFY_TIMEOUT_MS` | 4000 | Time to look the transaction up on the chain |
| `RELAY_POLL_MS` | 1000 | How often it looks for work that no notification announced |
| `ALLOW_LOCAL_WEBHOOKS` | `false` | Also sends to this machine, for development |
| `REALTIME_PUSH_URL` | none | Where updates for checkout pages go. Without it none are sent |

The networks and their RPC providers are configured as for the other processes, see [libs/chain/src/rpc-config.ts](../../libs/chain/src/rpc-config.ts).

## From an event to a webhook

1. `hand-out.ts` opens a delivery for every endpoint that wants the event: those of the merchant, and the URL that a payment names for itself.
2. `relay.ts` lists the receivers with something due and gives them turns in the queue of their lane.
3. `courier.ts` takes the oldest due delivery of the receiver, checks the event against the chain, signs it and sends it.
4. `record-attempt.ts` stores how the attempt ended, and `endpoint-health.ts` what that says about the endpoint.

The check looks the transaction up and compares its outcome and amounts with the event. If they contradict each other, the delivery fails with `onchain_invalid` and nothing is sent. If no node can tell yet, it is tried again on the same schedule. Neither counts against the endpoint.

## Retries

Only a 2xx counts as delivered. A redirect is not followed and counts as a failure.

- After a failure the relay waits 10 seconds, 30 seconds, 2 minutes and 5 minutes, then 30 minutes each time, all give or take 20%. The 20th attempt comes about 7.6 hours after the first, and is the last. A delivery that is still open after 12 hours is given up in any case.
- An endpoint becomes `failing` once its attempts have failed for an hour, or once a delivery was given up. From then on every event gets one attempt, and the first 2xx makes the endpoint `active` again.

## Lanes

The lanes share the signatures, so that a slow server cannot hold up the others.

| Lane | Share | At once per receiver | What waits there |
| --- | --- | --- | --- |
| `answering` | 60% | 4 | Endpoints of merchants |
| `inline` | 20% | 4 | URLs named by a single payment, counted together per host |
| `failing` | 10% | 1 | Either of these, from its first failure until the next 2xx |
| `pings` | 10% | 1 | The ping that a URL has to answer before it is used |

## Checkout pages

`live-updates.ts` posts the newest state of a payment to `<REALTIME_PUSH_URL>/internal/publish/<payment id>`. It tries five times and then drops the update.
