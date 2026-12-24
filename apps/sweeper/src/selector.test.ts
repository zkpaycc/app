import { PaymentEntity, TransferEntity, createAppDataSource, createRedisClient } from '@app/db';
import { FAMILY_CODES, digest as computeDigest, decodeId, encodeId, paymentRef } from '@zkpay/core';
import {
  deriveSolanaDepositPda,
  formatSolanaAddress,
  parseSolanaAddress,
} from '@zkpay/family-solana';
import {
  createRegistryClient,
  getSnapshot,
  type RegistryClient,
  type SchemeDeployment,
} from '@zkpay/registry';
import type { Redis } from 'ioredis';
import type { DataSource } from 'typeorm';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { recordSweepDepositFailure, selectSweepCandidates } from './selector.js';

const DATABASE_URL =
  process.env['DATABASE_URL'] ?? 'postgresql://zkpay:zkpay_dev_password@127.0.0.1:5432/zkpay';
const REDIS_URL = process.env['REDIS_URL'] ?? 'redis://127.0.0.1:6379';
const NETWORK = 'solana:EtWTRABZaYq6iMfeYKouRu166VU2xqa1';
const NATIVE_SOL = `${NETWORK}/slip44:501`;
const DEPLOYED_PROGRAM = parseSolanaAddress(
  createRegistryClient(getSnapshot()).getSchemeDeployment(NETWORK, 'solana/1')?.anchor ?? '',
);
const REPLACED_PROGRAM = new Uint8Array(32).fill(0x11);
const DESTINATION = new Uint8Array(32).fill(0x31);

function registryWith(changes: Partial<SchemeDeployment>): RegistryClient {
  const snapshot = getSnapshot();
  return createRegistryClient({
    ...snapshot,
    schemeDeployments: snapshot.schemeDeployments.map((deployment) =>
      deployment.caip2 === NETWORK ? { ...deployment, ...changes } : deployment,
    ),
  });
}

describe('selectSweepCandidates', () => {
  let dataSource: DataSource;
  let redis: Redis;

  beforeAll(async () => {
    dataSource = createAppDataSource(DATABASE_URL);
    await dataSource.initialize();
    await dataSource.runMigrations();
    redis = createRedisClient(REDIS_URL);
  });

  afterAll(async () => {
    await redis.quit();
    await dataSource.destroy();
  });

  beforeEach(async () => {
    await dataSource.query('TRUNCATE TABLE operator_txs, transfers, payments CASCADE');
    await redis.flushdb();
  });

  async function savePaidPayment(
    program: Uint8Array,
    paidAt: Date,
    nonceByte = 0x42,
  ): Promise<string> {
    const decoded = decodeId(
      encodeId({
        family: FAMILY_CODES.solana,
        scheme: 1,
        networkRef: parseSolanaAddress('EtWTRABZaYq6iMfeYKouRu166VU2xqa1VcaWoxPkrZBG'),
        anchor: program,
        destination: DESTINATION,
        nonce: new Uint8Array(16).fill(nonceByte),
        terms: [],
      }),
    );
    const digest = Buffer.from(computeDigest(decoded.payload));
    const deposit = deriveSolanaDepositPda(program, DESTINATION, digest);
    await dataSource.getRepository(PaymentEntity).save({
      digest,
      idBytes: Buffer.from(decoded.payload),
      format: 2,
      family: 'solana',
      scheme: 1,
      networkRef: Buffer.from(decoded.fields.networkRef),
      network: NETWORK,
      anchor: Buffer.from(program),
      destination: Buffer.from(DESTINATION),
      destinationCaip10: `${NETWORK}:${formatSolanaAddress(DESTINATION)}`,
      nonce: Buffer.from(decoded.fields.nonce),
      terms: Buffer.alloc(0),
      asset: NATIVE_SOL,
      amount: '5000000',
      quoteExpiry: null,
      depositBytes: Buffer.from(deposit.addressBytes),
      depositAddress: deposit.address,
      watchAddress: deposit.address,
      ref: paymentRef(digest).replace(/-/g, ''),
      kind: 'single',
      livemode: false,
      registeredVia: 'merchant',
    });
    await dataSource.getRepository(TransferEntity).save({
      digest,
      network: NETWORK,
      txHash: `tx-${deposit.address}`,
      source: `delta:${deposit.address}`,
      depositBytes: Buffer.from(deposit.addressBytes),
      method: 'delta',
      direction: 'in',
      role: 'payment',
      match: 'expected',
      status: 'confirmed',
      asset: NATIVE_SOL,
      amount: '5000000',
      blockNumber: '1',
      blockHash: 'block-1',
      blockTime: paidAt,
      confirmedAt: paidAt,
    });
    return deposit.address;
  }

  async function selectDeposits(registry: RegistryClient, limit = 50): Promise<readonly string[]> {
    const candidates = await selectSweepCandidates(dataSource, redis, registry, NETWORK, limit);
    return candidates.map((candidate) => candidate.depositAddress);
  }

  it('gives the whole pass to deposits of the deployed contract', async () => {
    await savePaidPayment(REPLACED_PROGRAM, new Date('2026-12-20T00:00:00Z'));
    await savePaidPayment(new Uint8Array(32).fill(0x12), new Date('2026-12-21T00:00:00Z'));
    const current = await savePaidPayment(DEPLOYED_PROGRAM, new Date('2026-12-22T00:00:00Z'));

    expect(await selectDeposits(registryWith({}), 1)).toEqual([current]);
  });

  it('still sweeps a contract that issues no new payment IDs', async () => {
    const current = await savePaidPayment(DEPLOYED_PROGRAM, new Date('2026-12-22T00:00:00Z'));

    expect(await selectDeposits(registryWith({ status: 'issuance-closed' }))).toEqual([current]);
  });

  it('selects nothing while the contract is only planned', async () => {
    await savePaidPayment(DEPLOYED_PROGRAM, new Date('2026-12-22T00:00:00Z'));

    expect(await selectDeposits(registryWith({ status: 'planned', anchor: 'TBD-SOL' }))).toEqual([]);
  });

  it('skips only the deposit whose last sweep just failed', async () => {
    const paidAt = new Date('2026-12-22T00:00:00Z');
    const failed = await savePaidPayment(DEPLOYED_PROGRAM, paidAt, 0x01);
    const healthy = await savePaidPayment(DEPLOYED_PROGRAM, paidAt, 0x02);
    await recordSweepDepositFailure(
      redis,
      NETWORK,
      Buffer.from(parseSolanaAddress(failed)),
      'simulation_failed',
    );

    expect(await selectDeposits(registryWith({}))).toEqual([healthy]);
  });
});
