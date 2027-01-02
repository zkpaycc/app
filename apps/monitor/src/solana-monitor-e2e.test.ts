import { RegistryProvider } from '@app/chain';
import { PaymentEntity, TransferEntity } from '@app/db';
import { createLogger } from '@app/domain';
import { generateKeyPairSigner, type Address } from '@solana/kit';
import { CORE_TERM_TAGS, FAMILY_CODES, decodeId, digest as digestOf, encodeId } from '@zkpay/core';
import { createRegistryClient, type RegistryClient } from '@zkpay/registry';
import { decodeSolanaPubkeyRaw, formatSolanaAddress } from '@zkpay/chains/solana';
import { Redis } from 'ioredis';
import type { DataSource } from 'typeorm';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { eventually } from '../../../test/eventually.js';
import { SolanaChain } from '../../../test/solana/solana-chain.js';
import { SolanaVm, type Mint, type ZkpayDeposit } from '../../../test/solana/solana-vm.js';
import {
  startYellowstoneNode,
  type YellowstoneNode,
} from '../../../test/solana/yellowstone-node.js';
import { REDIS_URL, openEmptyDatabase } from '../../../test/stores.js';
import { createSolanaAdapter } from './adapters/solana/solana-adapter.js';
import { ChainMonitor } from './core/chain-monitor.js';

const NETWORK = 'solana:EtWTRABZaYq6iMfeYKouRu166VU2xqa1';
const SOL = `${NETWORK}/slip44:501`;

function amountBytes(amount: bigint): Buffer {
  const hex = amount.toString(16);
  return Buffer.from(hex.padStart(hex.length + (hex.length % 2), '0'), 'hex');
}

describe('the monitor on Solana', () => {
  const baseRegistry = new RegistryProvider().client;
  let registry: RegistryClient;
  let programId: string;
  let vm: SolanaVm;
  let usdc: Mint;
  let dataSource: DataSource;
  let redis: Redis;
  let chain: SolanaChain;
  let monitor: ChainMonitor | undefined;
  let yellowstone: YellowstoneNode | undefined;
  let logs: Record<string, unknown>[];
  let nextNonce = 1;

  const newWallet = async (): Promise<Address> => (await generateKeyPairSigner()).address;
  const tokenAsset = (mint: Mint): string => `${NETWORK}/token:${mint.address}`;

  beforeAll(async () => {
    const program = baseRegistry.getSchemeDeployment(NETWORK, 'solana/1')?.anchor;
    if (program === undefined) throw new Error(`No Solana deployment for ${NETWORK}`);
    programId = program;
    vm = await SolanaVm.create(program);
    usdc = await vm.createMint();
    await vm.run([vm.createTokenAccount(vm.treasury, usdc)]);
    const baseSnapshot = baseRegistry.getSnapshot();
    registry = createRegistryClient({
      ...baseSnapshot,
      assets: [
        ...baseSnapshot.assets,
        {
          id: tokenAsset(usdc),
          network: NETWORK,
          symbol: 'TESTUSDC',
          name: 'Test USD Coin',
          decimals: 6,
          standard: 'spl',
          contract: usdc.address,
          sweepThreshold: '1000',
        },
      ],
    });
    dataSource = await openEmptyDatabase();
    redis = new Redis(REDIS_URL);
  });

  beforeEach(async () => {
    await dataSource.query('TRUNCATE events, transfers, payments CASCADE');
    await redis.flushdb();
    logs = [];
    chain = await SolanaChain.start(NETWORK);
    chain.addBlock(99);
    chain.finalizedSlot = 99;
  });

  afterEach(async () => {
    await monitor?.stop();
    monitor = undefined;
    await yellowstone?.close();
    yellowstone = undefined;
    chain.stop();
  });

  afterAll(async () => {
    await redis.quit();
    await dataSource.destroy();
  });

  async function registerPayment(
    asset: string,
    amount: bigint,
  ): Promise<{ readonly deposit: ZkpayDeposit; readonly digest: Buffer }> {
    const destination = await newWallet();
    vm.fundWallet(destination);
    const network = registry.getNetwork(NETWORK);
    if (network === undefined) throw new Error(`Missing network ${NETWORK}`);
    const nonce = new Uint8Array(16).fill(nextNonce++);
    const anchorBytes = decodeSolanaPubkeyRaw(programId);
    const destinationBytes = decodeSolanaPubkeyRaw(destination);
    const encoded = encodeId({
      family: FAMILY_CODES.solana,
      scheme: 1,
      networkRef: Buffer.from(network.networkRef.slice(2), 'hex'),
      anchor: anchorBytes,
      destination: destinationBytes,
      nonce,
      terms: [{ tag: CORE_TERM_TAGS.amount, value: amountBytes(amount) }],
    });
    const { payload } = decodeId(encoded);
    const digestBytes = digestOf(payload);
    const deposit = vm.deposit(destination, digestBytes);
    const addressBytes = Buffer.from(decodeSolanaPubkeyRaw(deposit.address));
    const digest = Buffer.from(digestBytes);

    await dataSource.query(
      `INSERT INTO payments (digest, id_bytes, family, scheme, network, anchor,
         destination, destination_caip10, asset, amount, deposit_bytes,
         deposit_address, watch_address, ref, kind, livemode, registered_via)
       VALUES ($1, $2, 'solana', 1, $3, $4, $5, $6, $7, $8, $9, $10, $10,
         $11, 'single', false, 'anonymous')`,
      [
        digest,
        Buffer.from(payload),
        NETWORK,
        Buffer.from(anchorBytes),
        Buffer.from(destinationBytes),
        `${NETWORK}:${destination}`,
        asset,
        amount.toString(10),
        addressBytes,
        deposit.address,
        String(nextNonce).padStart(10, '0'),
      ],
    );
    return { deposit, digest };
  }

  function startMonitor(
    options: {
      readonly firstBlock?: bigint;
      readonly depth?: number;
      readonly grpcUrl?: string;
    } = {},
  ): ChainMonitor {
    const logger = createLogger('test', {
      sink: (line) => logs.push(JSON.parse(line) as Record<string, unknown>),
    });
    const effectiveRegistry =
      options.depth === undefined
        ? registry
        : createRegistryClient({
            ...registry.getSnapshot(),
            networks: registry.getSnapshot().networks.map((network) =>
              network.caip2 === NETWORK
                ? { ...network, finality: { kind: 'depth', value: options.depth ?? 0, reorgWindow: 64 } }
                : network,
            ),
          });
    const adapter = createSolanaAdapter({
      network: NETWORK,
      pool: chain.pool(options.grpcUrl === undefined ? undefined : { grpcUrl: options.grpcUrl }),
      registry: effectiveRegistry,
    });
    monitor = new ChainMonitor({
      adapter,
      dataSource,
      redis,
      registry: effectiveRegistry,
      firstBlock: options.firstBlock ?? 100n,
      pollIntervalMs: 25,
      retryDelayMs: 25,
      logger,
    });
    return monitor;
  }

  async function readPayment(digest: Buffer): Promise<PaymentEntity> {
    return dataSource.getRepository(PaymentEntity).findOneByOrFail({ digest });
  }

  it('follows SOL and token payments from seen to paid and forwarded', async () => {
    const solPayment = await registerPayment(SOL, 2_000_000n);
    const tokenPayment = await registerPayment(tokenAsset(usdc), 1_000_000n);

    const payTx = await vm.run([
      vm.transferSol(solPayment.deposit.address, 2_000_000n),
      ...vm.payToken(tokenPayment.deposit.address, usdc, 1_000_000n),
    ]);
    chain.addBlock(100, [payTx]);
    const mon = startMonitor({ firstBlock: 100n });

    await mon.runOnce();
    expect(await readPayment(solPayment.digest)).toMatchObject({
      status: 'seen',
      receivedPending: '2000000',
      receivedConfirmed: '0',
    });
    expect(await readPayment(tokenPayment.digest)).toMatchObject({
      status: 'seen',
      receivedPending: '1000000',
      receivedConfirmed: '0',
    });

    chain.finalizedSlot = 100;
    await mon.runOnce();
    expect(await readPayment(solPayment.digest)).toMatchObject({
      status: 'paid',
      receivedConfirmed: '2000000',
      settlementStatus: 'none',
    });
    expect(await readPayment(tokenPayment.digest)).toMatchObject({
      status: 'paid',
      receivedConfirmed: '1000000',
      settlementStatus: 'none',
    });

    const sweepTx = await vm.run([
      vm.sweepNative(solPayment.deposit),
      vm.createTokenAccount(tokenPayment.deposit.destination, usdc),
      vm.sweepToken(tokenPayment.deposit, usdc),
    ]);
    chain.addBlock(101, [sweepTx]);
    chain.finalizedSlot = 101;
    await mon.runOnce();

    expect(await readPayment(solPayment.digest)).toMatchObject({
      status: 'paid',
      settlementStatus: 'forwarded',
    });
    expect(await readPayment(tokenPayment.digest)).toMatchObject({
      status: 'paid',
      settlementStatus: 'forwarded',
    });
  });

  it('counts payments that reach the merchant at once as forwarded, with nothing left to sweep', async () => {
    const solPayment = await registerPayment(SOL, 2_000_000n);
    const tokenPayment = await registerPayment(tokenAsset(usdc), 1_000_000n);
    await vm.run(vm.payToken(vm.payerAddress, usdc, 2_000_000n));

    const directTx = await vm.run([
      vm.transferSol(solPayment.deposit.address, 2_000_000n),
      vm.sweepNative(solPayment.deposit),
      vm.createTokenAccount(tokenPayment.deposit.destination, usdc),
      vm.payTokenDirect(tokenPayment.deposit, usdc, 1_000_000n),
    ]);
    chain.addBlock(100, [directTx]);
    chain.finalizedSlot = 100;
    const mon = startMonitor({ firstBlock: 100n });

    await mon.runOnce();

    expect(await readPayment(solPayment.digest)).toMatchObject({
      status: 'paid',
      receivedConfirmed: '2000000',
      settlementStatus: 'forwarded',
    });
    expect(await readPayment(tokenPayment.digest)).toMatchObject({
      status: 'paid',
      receivedConfirmed: '1000000',
      settlementStatus: 'forwarded',
    });
    const unswept = await dataSource.query<{ count: string }[]>(
      'SELECT COUNT(*)::text AS count FROM unswept_balances',
    );
    expect(unswept[0]?.count).toBe('0');
  });

  it('detects and confirms a streamed payment over Yellowstone gRPC', async () => {
    const { deposit, digest } = await registerPayment(SOL, 3_000_000n);

    chain.addBlock(100, [await vm.run([vm.transferSol(deposit.address, 3_000_000n)])]);
    chain.finalizedSlot = 100;
    yellowstone = await startYellowstoneNode(chain, [99, 100]);

    const mon = startMonitor({ firstBlock: 100n, grpcUrl: yellowstone.url });
    mon.start();

    await eventually(async () => {
      expect(await readPayment(digest)).toMatchObject({
        status: 'paid',
        receivedConfirmed: '3000000',
      });
    });
  });

  it('ignores non-ATA token transfers in Postgres and logs monitor_other_token_account_paid', async () => {
    const { deposit, digest } = await registerPayment(tokenAsset(usdc), 1_000_000n);
    const otherAccount = await vm.createOtherTokenAccount(deposit.address, usdc);
    const paidOther = await vm.run([vm.mintToAccount(otherAccount, usdc, 700_000n)]);
    chain.addBlock(100, [paidOther]);
    chain.finalizedSlot = 100;

    const mon = startMonitor({ firstBlock: 100n });
    await mon.runOnce();

    expect(await readPayment(digest)).toMatchObject({
      status: 'waiting',
      receivedPending: '0',
      receivedConfirmed: '0',
    });
    expect(await dataSource.getRepository(TransferEntity).count()).toBe(0);
    expect(logs).toMatchObject([
      expect.objectContaining({
        level: 'warn',
        message: 'monitor_other_token_account_paid',
        network: NETWORK,
        deposit: deposit.address,
        mint: formatSolanaAddress(decodeSolanaPubkeyRaw(usdc.address)),
        account: otherAccount,
        tx_hash: paidOther.transaction.signatures[0],
      }),
    ]);
  });

  it('waits for registry depth finality before confirming', async () => {
    const { deposit, digest } = await registerPayment(SOL, 1_500_000n);

    chain.addBlock(100, [await vm.run([vm.transferSol(deposit.address, 1_500_000n)])]);
    chain.addBlock(101);
    const mon = startMonitor({ firstBlock: 100n, depth: 2 });

    await mon.runOnce();
    expect(await readPayment(digest)).toMatchObject({
      status: 'seen',
      receivedPending: '1500000',
      receivedConfirmed: '0',
    });

    chain.addBlock(102);
    await mon.runOnce();
    expect(await readPayment(digest)).toMatchObject({
      status: 'paid',
      receivedConfirmed: '1500000',
    });
  });
});
