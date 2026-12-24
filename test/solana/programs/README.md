# Solana test programs

- `zkpay.so` is the sweep program, copied from `artifacts/solana-1/` in the `contracts` repo. `solana-sweeps.test.ts` pins its hash, because `@zkpay/family-solana` 2.0.0 still names the program before it.
- `zkpay_test_hook.so` is the transfer hook from `solana/tests-litesvm/fixtures/` in the same repo at commit `3506dba`, with its source in `solana/tests-litesvm/test-hook/`. Later commits no longer have either.
- `cpi_proxy.so` is built from `cpi-proxy/`. It calls another program with the accounts and data it was given.

Rebuild the proxy from this folder with:

```sh
docker run --rm --platform linux/amd64 -v "$PWD:/src" -w /src/cpi-proxy \
  solanafoundation/solana-verifiable-build:4.3.0 \
  sh -c 'cargo-build-sbf --arch v3 -- --locked && cp target/deploy/cpi_proxy.so .. && rm -rf target'
```
