# `@app/monitor`

Open-source (Apache-2.0) chain block and checkpoint follower for zkpay v2 payment channels (`eip155`, `solana`, `sui`).

- Reads chain blocks, receipts, traces/EIP-7708 logs, Solana slots, and Sui gRPC checkpoints.
- Writes idempotent `transfers`, updates `payments`, and records `events` in PostgreSQL 18.6.
- Holds zero private keys, zero Cloud KMS permissions, and requires zero zkpay secrets.

See [SELF_HOSTING.md](./SELF_HOSTING.md) for full self-hosting instructions, Docker Compose setup, and configuration examples.
