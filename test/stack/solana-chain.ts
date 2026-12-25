import { randomBytes } from 'node:crypto';
import { join } from 'node:path';
import {
  address,
  createKeyPairSignerFromPrivateKeyBytes,
  createSolanaRpc,
  generateKeyPairSigner,
  getBase58Encoder,
  type Address,
  type Rpc,
  type SolanaRpcApi,
} from '@solana/kit';
import { getSnapshot, type Snapshot } from '@zkpay/registry';
import { schemeConstants } from '@zkpay/sdk/solana';
import { toHex } from 'viem';
import { vi } from 'vitest';
import { findProgram, runInBackground } from '../child-process.js';
import { findFreePort } from '../free-port.js';
import { openTemporaryFolder } from '../temporary-folder.js';
import type { Coin, LocalChain, Transfer } from './local-chain.js';
import { SolanaBank, usdcAccountOf } from './solana-bank.js';
import { writeGenesis } from './solana-genesis.js';

const DEVNET = 'solana:EtWTRABZaYq6iMfeYKouRu166VU2xqa1';
const TREASURY = schemeConstants().treasury;
const SOL = 1_000_000_000n;
const TREASURY_STARTS_WITH = SOL;
const STARTS_WITHIN_MS = 30_000;

export class SolanaChain implements LocalChain {
  readonly network: string;
  readonly family = 'solana';
  readonly nativeSymbol = 'SOL';
  readonly nativePrice = SOL / 10n;

  private constructor(
    readonly node: { readonly url: string; readonly transport: 'json-rpc' },
    readonly operatorKey: { readonly LOCAL_SOLANA_KEYPAIR_JSON: string },
    private readonly genesisHash: string,
    private readonly rpc: Rpc<SolanaRpcApi>,
    private readonly bank: SolanaBank,
  ) {
    this.network = `solana:${genesisHash.slice(0, 32)}`;
  }

  static async start(resources: AsyncDisposableStack): Promise<SolanaChain> {
    const validator = findProgram({
      name: 'solana-test-validator',
      release: 'Agave v4.5.2',
      folder: '.local/share/solana/install/active_release/bin',
    });
    const folder = await openTemporaryFolder(resources);
    const wallet = await generateKeyPairSigner();
    const genesis = join(folder, 'genesis');
    await writeGenesis(genesis, { bank: wallet.address, programId: readProgramId() });
    const port = String(await findFreePort());
    await runInBackground(resources, validator, [
      ...['--ledger', join(folder, 'ledger'), '--quiet'],
      ...['--rpc-port', port],
      ...['--faucet-port', String(await findFreePort())],
      ...['--gossip-port', String(await findFreePort())],
      ...['--mint', wallet.address],
      ...['--account-dir', genesis],
    ]);
    const url = `http://127.0.0.1:${port}`;
    const rpc = createSolanaRpc(url);
    await waitForFirstBlock(rpc);

    const bank = new SolanaBank(rpc, wallet);
    const secret = randomBytes(32);
    const operator = await createKeyPairSignerFromPrivateKeyBytes(secret);
    await bank.pay(
      { to: operator.address, coin: 'native', amount: 1_000n * SOL },
      { to: TREASURY, coin: 'native', amount: TREASURY_STARTS_WITH },
      { to: TREASURY, coin: 'USDC', amount: 0n },
    );
    return new SolanaChain(
      { url, transport: 'json-rpc' },
      { LOCAL_SOLANA_KEYPAIR_JSON: JSON.stringify([...secret]) },
      await rpc.getGenesisHash().send(),
      rpc,
      bank,
    );
  }

  describeIn(registry: Snapshot): Snapshot {
    const text = JSON.stringify(registry).replaceAll(DEVNET, this.network);
    const renamed = JSON.parse(text) as Snapshot;
    const networkRef = toHex(new Uint8Array(getBase58Encoder().encode(this.genesisHash)));
    return {
      ...renamed,
      networks: renamed.networks.map((network) =>
        network.caip2 === this.network ? { ...network, networkRef } : network,
      ),
    };
  }

  async createWallet(): Promise<string> {
    return (await generateKeyPairSigner()).address;
  }

  pay(transfer: Transfer): Promise<void> {
    return this.bank.pay(transfer);
  }

  async balanceOf(holder: string, coin: Coin): Promise<bigint> {
    const owner = address(holder);
    return coin === 'native' ? readBalance(this.rpc, owner) : this.readUsdc(owner);
  }

  async readFeesSinceStart(coin: Coin): Promise<bigint> {
    const balance = await this.balanceOf(TREASURY, coin);
    return coin === 'native' ? balance - TREASURY_STARTS_WITH : balance;
  }

  private async readUsdc(owner: Address): Promise<bigint> {
    const { value: account } = await this.rpc
      .getAccountInfo(await usdcAccountOf(owner), { commitment: 'confirmed', encoding: 'jsonParsed' })
      .send();
    if (account === null || !('parsed' in account.data)) return 0n;
    const { tokenAmount } = account.data.parsed.info as { tokenAmount: { amount: string } };
    return BigInt(tokenAmount.amount);
  }
}

function readProgramId(): Address {
  const deployment = getSnapshot().schemeDeployments.find(({ caip2 }) => caip2 === DEVNET);
  if (deployment === undefined) throw new Error('The registry has no program on devnet');
  return address(deployment.anchor);
}

/** Until then, the validator refuses transactions of accounts that genesis made. */
async function waitForFirstBlock(rpc: Rpc<SolanaRpcApi>): Promise<void> {
  await vi.waitFor(
    async () => {
      const slot = await rpc.getSlot({ commitment: 'confirmed' }).send();
      if (slot === 0n) throw new Error('The validator has made no block yet');
    },
    { timeout: STARTS_WITHIN_MS },
  );
}

async function readBalance(rpc: Rpc<SolanaRpcApi>, owner: Address): Promise<bigint> {
  return (await rpc.getBalance(owner, { commitment: 'confirmed' }).send()).value;
}
