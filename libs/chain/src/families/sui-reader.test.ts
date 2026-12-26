import { GrpcTypes } from '@mysten/sui/grpc';
import { TransactionDataBuilder } from '@mysten/sui/transactions';
import { getPublicRpcs } from '@zkpay/registry/public-rpcs';
import { buildImmutablePublishTx } from '@zkpay/sdk/sui/sweep';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { providerAt } from '../../../../test/provider-at.js';
import { RpcProviderPool } from '../provider-pool.js';
import { createPoolSuiReader } from './sui-reader.js';

const NETWORK = 'sui:testnet';
const PACKAGE_ID = `0x${'aa'.repeat(32)}`;
const PUBLISHER = `0x${'22'.repeat(32)}`;
const PUBLIC_GRAPHQL_URL = getPublicRpcs(NETWORK).find((url) => url.endsWith('/graphql'));
const GRPC_HEADER_BYTES = 5;

const FULLNODE = providerAt('https://fullnode.example.test', {
  name: 'fullnode',
  transport: 'grpc',
});
const GRAPHQL = providerAt('https://sui.example.test/query', {
  name: 'graphql',
  transport: 'graphql',
});
const PAID_FULLNODE = providerAt('https://paid-fullnode.example.test', {
  name: 'paid fullnode',
  transport: 'grpc',
  headers: { 'x-token': 'key' },
});
const PAID_GRAPHQL = providerAt('https://paid.example.test/graphql', {
  name: 'paid graphql',
  transport: 'graphql',
  headers: { 'x-api-key': 'key' },
});

async function buildPublishBytes(): Promise<Uint8Array> {
  const tx = buildImmutablePublishTx(PUBLISHER);
  tx.setGasPrice(1);
  tx.setGasBudget(1);
  tx.setGasPayment([
    { objectId: PUBLISHER, version: '1', digest: '11111111111111111111111111111112' },
  ]);
  return tx.build();
}

function grpcFrame(flag: number, payload: Uint8Array): Buffer {
  const header = Buffer.alloc(GRPC_HEADER_BYTES);
  header.writeUInt8(flag, 0);
  header.writeUInt32BE(payload.length, 1);
  return Buffer.concat([header, payload]);
}

function grpcReply(message: Uint8Array): Response {
  const trailers = grpcFrame(0x80, Buffer.from('grpc-status: 0\r\n'));
  return new Response(Buffer.concat([grpcFrame(0, message), trailers]), {
    headers: { 'content-type': 'application/grpc-web+proto' },
  });
}

function prunedFullnode(method: string, publishDigest: string): Response {
  if (method === 'BatchGetObjects') {
    const object = GrpcTypes.Object.create({
      objectId: PACKAGE_ID,
      previousTransaction: publishDigest,
      package: { storageId: PACKAGE_ID, modules: [] },
    });
    return grpcReply(
      GrpcTypes.BatchGetObjectsResponse.toBinary({
        objects: [GrpcTypes.GetObjectResult.create({ result: { oneofKind: 'object', object } })],
      }),
    );
  }
  const error = { code: 5, message: 'Transaction not found', details: [] };
  return grpcReply(
    GrpcTypes.BatchGetTransactionsResponse.toBinary({
      transactions: [
        GrpcTypes.GetTransactionResult.create({ result: { oneofKind: 'error', error } }),
      ],
    }),
  );
}

describe('createPoolSuiReader on a full node that pruned the publish transaction', () => {
  let historyUrls: string[];

  beforeEach(async () => {
    historyUrls = [];
    const publishBytes = await buildPublishBytes();
    const publishDigest = TransactionDataBuilder.getDigestFromBytes(publishBytes);
    vi.stubGlobal('fetch', (input: string | URL) => {
      const url = String(input);
      if (url.startsWith(FULLNODE.url)) {
        return Promise.resolve(prunedFullnode(url.split('/').at(-1) ?? '', publishDigest));
      }
      historyUrls.push(url);
      const transactionBcs = Buffer.from(publishBytes).toString('base64');
      return Promise.resolve(Response.json({ data: { transaction: { transactionBcs } } }));
    });
  });

  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it.each([
    { source: 'the configured GraphQL provider', providers: [FULLNODE, GRAPHQL], url: GRAPHQL.url },
    { source: 'the public GraphQL URL', providers: [FULLNODE], url: PUBLIC_GRAPHQL_URL },
    {
      source: 'the public GraphQL URL when the configured one needs a key',
      providers: [FULLNODE, PAID_GRAPHQL],
      url: PUBLIC_GRAPHQL_URL,
    },
  ])('proves the package immutable from $source', async ({ providers, url }) => {
    const pool = new RpcProviderPool({ network: NETWORK, providers });

    const suiPackage = await createPoolSuiReader(pool).getPackage(PACKAGE_ID);

    expect(suiPackage).toMatchObject({ packageId: PACKAGE_ID, immutable: true });
    expect(historyUrls).toEqual([url]);
  });

  it('asks no public node on a mainnet', async () => {
    const pool = new RpcProviderPool({ network: 'sui:mainnet', providers: [FULLNODE] });

    await expect(createPoolSuiReader(pool).getPackage(PACKAGE_ID)).rejects.toThrow(
      'could not be read: Incomplete answer from https://fullnode.example.test: Transaction not found',
    );
    expect(historyUrls).toEqual([]);
  });

  it('passes over a provider that needs a key, as the reader sends none', async () => {
    const pool = new RpcProviderPool({
      network: NETWORK,
      providers: [PAID_FULLNODE, FULLNODE, GRAPHQL],
    });

    expect(await createPoolSuiReader(pool).getPackage(PACKAGE_ID)).toMatchObject({
      immutable: true,
    });
    expect(historyUrls).toEqual([GRAPHQL.url]);
  });
});
