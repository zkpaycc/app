# Solana test programs

The tests load these three programs into a local Solana VM (`test/solana/solana-vm.ts`).

| File | What it is | Where it comes from |
| --- | --- | --- |
| `zkpay.so` | The program that forwards payments | `artifacts/solana-1/` in the `contracts` repo. `apps/monitor/src/adapters/solana/solana-sweeps.test.ts` checks that it is the one `@zkpay/sdk/solana` verifies |
| `zkpay_test_hook.so` | A Token-2022 transfer hook | `solana/tests-litesvm/fixtures/` in the `contracts` repo at commit `3506dba`, with its source in `solana/tests-litesvm/test-hook/`. Later commits have neither |
| `cpi_proxy.so` | Calls another program with the accounts and data that it was given | `cpi-proxy/` in this folder |

Rebuild the proxy from this folder with:

```sh
docker run --rm --platform linux/amd64 -v "$PWD:/src" -w /src/cpi-proxy \
  solanafoundation/solana-verifiable-build:4.3.0 \
  sh -c 'cargo-build-sbf --arch v3 -- --locked && cp target/deploy/cpi_proxy.so .. && rm -rf target'
```
