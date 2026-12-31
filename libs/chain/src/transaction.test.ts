import { GrpcTypes } from '@mysten/sui/grpc';
import { createRegistryClient, getSnapshot } from '@zkpay/registry';
import { SUI_NATIVE_COIN_TYPE } from '@zkpay/sdk/sui';
import { encodeEventTopics, erc20Abi, numberToHex } from 'viem';
import { afterEach, describe, expect, it } from 'vitest';
import {
  finishResponse,
  grpcFrame,
  onGrpcMessage,
  startGrpcServer,
  startResponse,
  type GrpcTestServer,
} from '../../../test/grpc-server.js';
import { startJsonRpcServer, type JsonRpcTestServer } from '../../../test/json-rpc-server.js';
import { providerAt } from '../../../test/provider-at.js';
import { SOLANA_MAX_SUPPORTED_TRANSACTION_VERSION } from './families/index.js';
import { RpcProviderPool } from './provider-pool.js';
import { createTransactionReader, getTransaction } from './transaction.js';

const ETH = 'eip155:1';
const SOL = 'solana:EtWTRABZaYq6iMfeYKouRu166VU2xqa1';
const SUI = 'sui:testnet';
const TX_HASH = `0x${'ab'.repeat(32)}`;
const DEPOSIT = '0x1111111111111111111111111111111111111111';
const SENDER = '0x2222222222222222222222222222222222222222';
const USDC = '0xA0b86991c6218b36c1d19D4a2e9Eb0cE3606eB48';

describe('getTransaction', () => {
  const registry = createRegistryClient(getSnapshot());
  const jsonServers: JsonRpcTestServer[] = [];
  const grpcServers: GrpcTestServer[] = [];

  afterEach(async () => {
    for (const server of jsonServers.splice(0)) server.close();
    await Promise.all(grpcServers.splice(0).map((server) => server.close()));
  });

  async function openJsonPool(
    network: string,
    answers: JsonRpcTestServer['answers'],
  ): Promise<{ readonly server: JsonRpcTestServer; readonly pool: RpcProviderPool }> {
    const server = await startJsonRpcServer();
    server.answers = answers;
    jsonServers.push(server);
    return {
      server,
      pool: new RpcProviderPool({ network, providers: [providerAt(server.url)] }),
    };
  }

  describe('EVM (eip155)', () => {
    it('reads the receipt and the transfers, and counts the depth that the registry asks for', async () => {
      const transferLog = {
        address: USDC.toLowerCase(),
        topics: encodeEventTopics({
          abi: erc20Abi,
          eventName: 'Transfer',
          args: { from: SENDER, to: DEPOSIT },
        }),
        data: numberToHex(50_000_000n, { size: 32 }),
      };
      const { pool } = await openJsonPool(ETH, {
        eth_getTransactionReceipt: {
          result: {
            transactionHash: TX_HASH,
            blockNumber: '0x64',
            status: '0x1',
            logs: [transferLog],
          },
        },
        eth_getTransactionByHash: {
          result: {
            hash: TX_HASH,
            from: SENDER,
            to: DEPOSIT,
            value: '0xde0b6b3a7640000',
          },
        },
        eth_blockNumber: { result: '0x6a' },
      });

      const reader = createTransactionReader({
        registry,
        pools: new Map([[ETH, pool]]),
      });

      const result = await reader.getTransaction(ETH, TX_HASH);
      expect(result).toEqual({
        status: 'found',
        transaction: {
          network: ETH,
          txHash: TX_HASH,
          status: 'succeeded',
          finalized: true,
          blockNumber: 100n,
          transfers: [
            {
              asset: `${ETH}/slip44:60`,
              to: DEPOSIT,
              from: SENDER,
              amount: 1_000_000_000_000_000_000n,
              source: 'tx',
            },
            {
              asset: `${ETH}/erc20:${USDC}`,
              to: DEPOSIT,
              from: SENDER,
              amount: 50_000_000n,
              source: 'log:0',
            },
          ],
        },
      });
    });

    it('marks transaction unfinalized when confirmations have not yet been reached', async () => {
      const { pool } = await openJsonPool(ETH, {
        eth_getTransactionReceipt: {
          result: { transactionHash: TX_HASH, blockNumber: '0x64', status: '0x1', logs: [] },
        },
        eth_getTransactionByHash: { result: null },
        eth_blockNumber: { result: '0x67' },
      });

      const result = await getTransaction(ETH, TX_HASH, {
        registry,
        getPool: () => pool,
      });

      expect(result).toMatchObject({
        status: 'found',
        transaction: { status: 'succeeded', finalized: false, blockNumber: 100n },
      });
    });

    it('reports reverted transactions as failed with no transfers', async () => {
      const { pool } = await openJsonPool(ETH, {
        eth_getTransactionReceipt: {
          result: { transactionHash: TX_HASH, blockNumber: '0x64', status: '0x0', logs: [] },
        },
        eth_getTransactionByHash: { result: null },
        eth_blockNumber: { result: '0x70' },
      });

      const result = await getTransaction(ETH, TX_HASH, {
        registry,
        getPool: () => pool,
      });

      expect(result).toMatchObject({
        status: 'found',
        transaction: { status: 'failed', transfers: [] },
      });
    });

    it('returns not_found with current headBlock when receipt is absent', async () => {
      const { pool } = await openJsonPool(ETH, {
        eth_getTransactionReceipt: { result: null },
        eth_blockNumber: { result: '0xc8' },
      });

      const result = await getTransaction(ETH, TX_HASH, {
        registry,
        getPool: () => pool,
      });

      expect(result).toEqual({ status: 'not_found', headBlock: 200n });
    });
  });

  describe('Solana (solana)', () => {
    const SIG = '5eykt4UsFv8P8NJdTREpY1vzqKqZKvdpKuc147dw2N9d1234567890abcdef';
    const SOL_DEPOSIT = 'GthHv5Dkk15SvJVU1uPhChJDwSEQKpqkqzkgNouJQC2m';
    const SOL_SENDER = '11111111111111111111111111111111';
    const MINT = '4zMMC9srt5Ri5X14GAgXhaHii3GnPAEERYPJgZJDncDU';
    const SECOND_MINT = 'Es9vMFrzaCERmJfrF4H2FYD4KCoNkY11McCe8BenwNYB';

    const finalizedStatus = (slot: number, err: unknown = null) => ({
      result: { value: [{ slot, confirmationStatus: 'finalized', err }] },
    });

    it('extracts SOL and SPL balance credits and reads finalized commitment status', async () => {
      const { pool } = await openJsonPool(SOL, {
        getTransaction: {
          result: {
            slot: 300,
            transaction: {
              message: {
                accountKeys: [SOL_SENDER, SOL_DEPOSIT],
              },
            },
            meta: {
              err: null,
              fee: 5_000,
              preBalances: [5_000_000, 0],
              postBalances: [3_995_000, 1_000_000],
              preTokenBalances: [],
              postTokenBalances: [
                {
                  accountIndex: 1,
                  mint: MINT,
                  owner: SOL_DEPOSIT,
                  programId: 'TokenkegQfeZyiNwAJbNbGKPFXCWuBvf9Ss623VQ5DA',
                  uiTokenAmount: { amount: '25000000' },
                },
              ],
            },
          },
        },
        getSignatureStatuses: finalizedStatus(300),
      });

      const result = await getTransaction(SOL, SIG, { registry, getPool: () => pool });

      expect(result).toEqual({
        status: 'found',
        transaction: {
          network: SOL,
          txHash: SIG,
          status: 'succeeded',
          finalized: true,
          blockNumber: 300n,
          transfers: [
            {
              asset: `${SOL}/slip44:501`,
              to: SOL_DEPOSIT,
              from: SOL_SENDER,
              amount: 1_000_000n,
              source: 'balance',
            },
            {
              asset: `${SOL}/token:${MINT}`,
              to: SOL_DEPOSIT,
              from: SOL_SENDER,
              amount: 25_000_000n,
              source: 'token-balance',
            },
          ],
        },
      });
    });

    it('returns not_found with current slot when signature is absent', async () => {
      const { pool } = await openJsonPool(SOL, {
        getTransaction: { result: null },
        getSlot: { result: 420 },
      });

      const result = await getTransaction(SOL, SIG, { registry, getPool: () => pool });

      expect(result).toEqual({ status: 'not_found', headBlock: 420n });
    });

    it('reads a version 1 transaction with json encoding and the shared max version constant', async () => {
      const seenOptions: unknown[] = [];
      const { pool } = await openJsonPool(SOL, {
        getTransaction: (_signature: string, options: { maxSupportedTransactionVersion?: number }) => {
          seenOptions.push(options);
          return options.maxSupportedTransactionVersion === 1
            ? {
                result: {
                  slot: 300,
                  version: 1,
                  transaction: {
                    message: {
                      accountKeys: [SOL_SENDER, SOL_DEPOSIT],
                      transactionConfig: { computeUnitLimit: 200_000, priorityFee: 324 },
                    },
                  },
                  meta: {
                    err: null,
                    fee: 5_324,
                    loadedAddresses: { writable: [], readonly: [] },
                    preBalances: [5_000_000, 0],
                    postBalances: [3_994_676, 1_000_000],
                    preTokenBalances: [],
                    postTokenBalances: [
                      {
                        accountIndex: 1,
                        mint: MINT,
                        owner: SOL_DEPOSIT,
                        programId: 'TokenzQdBNbLqP5VEhdkAS6EPFLC1PHnBqCXEpPxuEb',
                        uiTokenAmount: { amount: '7000000' },
                      },
                    ],
                  },
                },
              }
            : {
                error: {
                  code: -32015,
                  message: 'Transaction version (1) is not supported by the requesting client.',
                },
              };
        },
        getSignatureStatuses: finalizedStatus(300),
      });

      const result = await getTransaction(SOL, SIG, { registry, getPool: () => pool });

      expect(seenOptions).toEqual([
        {
          encoding: 'json',
          maxSupportedTransactionVersion: SOLANA_MAX_SUPPORTED_TRANSACTION_VERSION,
          commitment: 'confirmed',
        },
      ]);
      expect(result).toMatchObject({
        status: 'found',
        transaction: {
          transfers: [
            { asset: `${SOL}/slip44:501`, to: SOL_DEPOSIT, amount: 1_000_000n },
            { asset: `${SOL}/token:${MINT}`, to: SOL_DEPOSIT, amount: 7_000_000n },
          ],
        },
      });
    });

    it('uses /token:<mint> for Token-2022 and resolves v0 loadedAddresses from json encoding', async () => {
      const ALT_DEPOSIT = '3Bxs4h24hyamTj9cjR2p8y4qW1i2mG2iW3Bxs4h24hya';
      const { pool } = await openJsonPool(SOL, {
        getTransaction: {
          result: {
            slot: 310,
            version: 0,
            transaction: { message: { accountKeys: [SOL_SENDER] } },
            meta: {
              err: null,
              fee: 5_000,
              loadedAddresses: { writable: [ALT_DEPOSIT], readonly: [] },
              preBalances: [5_000_000, 0],
              postBalances: [3_995_000, 1_000_000],
              preTokenBalances: [],
              postTokenBalances: [
                {
                  accountIndex: 1,
                  mint: MINT,
                  owner: ALT_DEPOSIT,
                  programId: 'TokenzQdBNbLqP5VEhdkAS6EPFLC1PHnBqCXEpPxuEb',
                  uiTokenAmount: { amount: '12000000' },
                },
              ],
            },
          },
        },
        getSignatureStatuses: finalizedStatus(310),
      });

      const result = await getTransaction(SOL, SIG, { registry, getPool: () => pool });

      expect(result).toEqual({
        status: 'found',
        transaction: {
          network: SOL,
          txHash: SIG,
          status: 'succeeded',
          finalized: true,
          blockNumber: 310n,
          transfers: [
            {
              asset: `${SOL}/slip44:501`,
              to: ALT_DEPOSIT,
              from: SOL_SENDER,
              amount: 1_000_000n,
              source: 'balance',
            },
            {
              asset: `${SOL}/token:${MINT}`,
              to: ALT_DEPOSIT,
              from: SOL_SENDER,
              amount: 12_000_000n,
              source: 'token-balance',
            },
          ],
        },
      });
    });

    it('returns unavailable on a future unsupported version (-32015) without pausing the provider', async () => {
      const { server, pool } = await openJsonPool(SOL, {
        getTransaction: {
          error: {
            code: -32015,
            message: 'Transaction version (2) is not supported by the requesting client.',
          },
        },
      });

      for (let i = 0; i < 12; i += 1) {
        expect(await getTransaction(SOL, SIG, { registry, getPool: () => pool })).toMatchObject({
          status: 'unavailable',
        });
      }

      server.answers = {
        getTransaction: {
          result: {
            slot: 315,
            version: 1,
            transaction: { message: { accountKeys: [SOL_SENDER, SOL_DEPOSIT] } },
            meta: {
              err: null,
              fee: 5_000,
              preBalances: [5_000_000, 0],
              postBalances: [3_995_000, 1_000_000],
              preTokenBalances: [],
              postTokenBalances: [],
            },
          },
        },
        getSignatureStatuses: finalizedStatus(315),
      };

      expect(await getTransaction(SOL, SIG, { registry, getPool: () => pool })).toMatchObject({
        status: 'found',
        transaction: {
          blockNumber: 315n,
          transfers: [{ to: SOL_DEPOSIT, amount: 1_000_000n }],
        },
      });
    });

    it.each([
      ['meta is null', { slot: 316, transaction: { message: { accountKeys: [SOL_SENDER] } }, meta: null }],
      [
        'meta.err is missing',
        {
          slot: 316,
          transaction: { message: { accountKeys: [SOL_SENDER, SOL_DEPOSIT] } },
          meta: {
            fee: 5_000,
            preBalances: [5_000_000, 0],
            postBalances: [3_995_000, 1_000_000],
            preTokenBalances: [],
            postTokenBalances: [],
          },
        },
      ],
      [
        'preBalances length mismatches accounts (e.g. missing loadedAddresses)',
        {
          slot: 316,
          transaction: { message: { accountKeys: [SOL_SENDER] } },
          meta: {
            err: null,
            fee: 5_000,
            preBalances: [5_000_000, 0],
            postBalances: [3_995_000, 1_000_000],
            preTokenBalances: [],
            postTokenBalances: [],
          },
        },
      ],
      [
        'postTokenBalances is null',
        {
          slot: 316,
          transaction: { message: { accountKeys: [SOL_SENDER, SOL_DEPOSIT] } },
          meta: {
            err: null,
            fee: 5_000,
            preBalances: [5_000_000, 0],
            postBalances: [3_995_000, 1_000_000],
            preTokenBalances: [],
            postTokenBalances: null,
          },
        },
      ],
      [
        'a postTokenBalances entry lacks owner',
        {
          slot: 316,
          transaction: { message: { accountKeys: [SOL_SENDER, SOL_DEPOSIT] } },
          meta: {
            err: null,
            fee: 5_000,
            preBalances: [5_000_000, 0],
            postBalances: [3_995_000, 1_000_000],
            preTokenBalances: [],
            postTokenBalances: [
              {
                accountIndex: 1,
                mint: MINT,
                uiTokenAmount: { amount: '100' },
              },
            ],
          },
        },
      ],
    ])('fails over to the next provider when %s', async (_reason, malformed) => {
      const broken = await startJsonRpcServer();
      const healthy = await startJsonRpcServer();
      jsonServers.push(broken, healthy);
      broken.answers = { getTransaction: { result: malformed } };
      healthy.answers = {
        getTransaction: {
          result: {
            slot: 316,
            transaction: { message: { accountKeys: [SOL_SENDER, SOL_DEPOSIT] } },
            meta: {
              err: null,
              fee: 5_000,
              preBalances: [5_000_000, 0],
              postBalances: [3_995_000, 1_000_000],
              preTokenBalances: [],
              postTokenBalances: [],
            },
          },
        },
        getSignatureStatuses: finalizedStatus(316),
      };
      const pool = new RpcProviderPool({
        network: SOL,
        providers: [providerAt(broken.url, { name: 'broken' }), providerAt(healthy.url, { name: 'healthy' })],
      });

      const result = await getTransaction(SOL, SIG, { registry, getPool: () => pool });

      expect(result).toMatchObject({
        status: 'found',
        transaction: {
          status: 'succeeded',
          finalized: true,
          blockNumber: 316n,
          transfers: [{ to: SOL_DEPOSIT, amount: 1_000_000n }],
        },
      });
    });

    it('fails over when the first provider lags on finality and rejects slot mismatches', async () => {
      const txResult = {
        slot: 317,
        transaction: { message: { accountKeys: [SOL_SENDER, SOL_DEPOSIT] } },
        meta: {
          err: null,
          fee: 5_000,
          preBalances: [5_000_000, 0],
          postBalances: [3_995_000, 1_000_000],
          preTokenBalances: [],
          postTokenBalances: [],
        },
      };

      const laggingNull = await startJsonRpcServer();
      const laggingConfirmed = await startJsonRpcServer();
      const caughtUp = await startJsonRpcServer();
      jsonServers.push(laggingNull, laggingConfirmed, caughtUp);

      laggingNull.answers = {
        getTransaction: { result: txResult },
        getSignatureStatuses: { result: { value: [null] } },
      };
      laggingConfirmed.answers = {
        getTransaction: { result: txResult },
        getSignatureStatuses: { result: { value: [{ slot: 317, confirmationStatus: 'confirmed', err: null }] } },
      };
      caughtUp.answers = {
        getTransaction: { result: txResult },
        getSignatureStatuses: finalizedStatus(317),
      };

      const pool = new RpcProviderPool({
        network: SOL,
        providers: [
          providerAt(laggingNull.url, { name: 'lagging-null' }),
          providerAt(laggingConfirmed.url, { name: 'lagging-confirmed' }),
          providerAt(caughtUp.url, { name: 'caught-up' }),
        ],
      });
      expect(await getTransaction(SOL, SIG, { registry, getPool: () => pool })).toMatchObject({
        status: 'found',
        transaction: { finalized: true, blockNumber: 317n },
      });

      const { pool: mismatchedPool } = await openJsonPool(SOL, {
        getTransaction: { result: txResult },
        getSignatureStatuses: finalizedStatus(318),
      });
      expect(await getTransaction(SOL, SIG, { registry, getPool: () => mismatchedPool })).toMatchObject({
        status: 'found',
        transaction: { finalized: false, blockNumber: 317n },
      });
    });

    it('keys preTokenBalances by accountIndex and mint so a reused account does not corrupt deltas', async () => {
      const { pool } = await openJsonPool(SOL, {
        getTransaction: {
          result: {
            slot: 319,
            transaction: { message: { accountKeys: [SOL_SENDER, SOL_DEPOSIT] } },
            meta: {
              err: null,
              fee: 5_000,
              preBalances: [5_000_000, 0],
              postBalances: [4_995_000, 0],
              preTokenBalances: [
                {
                  accountIndex: 1,
                  mint: MINT,
                  owner: SOL_DEPOSIT,
                  uiTokenAmount: { amount: '1000000' },
                },
              ],
              postTokenBalances: [
                {
                  accountIndex: 1,
                  mint: SECOND_MINT,
                  owner: SOL_DEPOSIT,
                  uiTokenAmount: { amount: '250000' },
                },
              ],
            },
          },
        },
        getSignatureStatuses: finalizedStatus(319),
      });

      const result = await getTransaction(SOL, SIG, { registry, getPool: () => pool });

      expect(result).toMatchObject({
        status: 'found',
        transaction: {
          transfers: [
            {
              asset: `${SOL}/token:${SECOND_MINT}`,
              to: SOL_DEPOSIT,
              from: SOL_SENDER,
              amount: 250_000n,
              source: 'token-balance',
            },
          ],
        },
      });
    });

    it('accepts whale lamport balances above Number.MAX_SAFE_INTEGER', async () => {
      const { pool } = await openJsonPool(SOL, {
        getTransaction: {
          result: {
            slot: 319,
            transaction: { message: { accountKeys: [SOL_SENDER, SOL_DEPOSIT] } },
            meta: {
              err: null,
              fee: 5_000,
              preBalances: [10_000_000_000_000_000, 0],
              postBalances: [10_000_000_000_000_000, 0],
              preTokenBalances: [],
              postTokenBalances: [],
            },
          },
        },
        getSignatureStatuses: finalizedStatus(319),
      });

      const result = await getTransaction(SOL, SIG, { registry, getPool: () => pool });

      expect(result).toMatchObject({
        status: 'found',
        transaction: {
          status: 'succeeded',
          finalized: true,
          transfers: [{ to: SOL_SENDER, amount: 5_000n, source: 'balance' }],
        },
      });
    });

    it('reports failed Solana transactions with no transfers', async () => {
      const { pool } = await openJsonPool(SOL, {
        getTransaction: {
          result: {
            slot: 319,
            transaction: { message: { accountKeys: [SOL_SENDER, SOL_DEPOSIT] } },
            meta: {
              err: { InstructionError: [0, { Custom: 1 }] },
            },
          },
        },
        getSignatureStatuses: finalizedStatus(319, { InstructionError: [0, { Custom: 1 }] }),
      });

      const result = await getTransaction(SOL, SIG, { registry, getPool: () => pool });

      expect(result).toEqual({
        status: 'found',
        transaction: {
          network: SOL,
          txHash: SIG,
          status: 'failed',
          finalized: true,
          blockNumber: 319n,
          transfers: [],
        },
      });
    });

    it('adds meta.fee back for account 0 so fee-payer receipts reflect gross SOL credited', async () => {
      const { pool } = await openJsonPool(SOL, {
        getTransaction: {
          result: {
            slot: 320,
            transaction: {
              message: {
                accountKeys: [SOL_DEPOSIT, SOL_SENDER],
              },
            },
            meta: {
              err: null,
              fee: 5_278,
              preBalances: [1_000_000_000, 10_000_000],
              postBalances: [1_009_944_722, 0],
              preTokenBalances: [],
              postTokenBalances: [],
            },
          },
        },
        getSignatureStatuses: finalizedStatus(320),
      });

      const result = await getTransaction(SOL, SIG, { registry, getPool: () => pool });

      expect(result).toMatchObject({
        status: 'found',
        transaction: {
          transfers: [
            {
              asset: `${SOL}/slip44:501`,
              to: SOL_DEPOSIT,
              from: SOL_DEPOSIT,
              amount: 9_950_000n,
              source: 'balance',
            },
          ],
        },
      });
    });

    it('recovers a positive gross SOL credit when fee payer receives less than meta.fee', async () => {
      const { pool } = await openJsonPool(SOL, {
        getTransaction: {
          result: {
            slot: 321,
            transaction: {
              message: {
                accountKeys: [SOL_DEPOSIT, SOL_SENDER],
              },
            },
            meta: {
              err: null,
              fee: 5_000,
              preBalances: [1_000_000, 10_000],
              postBalances: [997_000, 8_000],
              preTokenBalances: [],
              postTokenBalances: [],
            },
          },
        },
        getSignatureStatuses: finalizedStatus(321),
      });

      const result = await getTransaction(SOL, SIG, { registry, getPool: () => pool });

      expect(result).toMatchObject({
        status: 'found',
        transaction: {
          transfers: [
            {
              asset: `${SOL}/slip44:501`,
              to: SOL_DEPOSIT,
              amount: 2_000n,
              source: 'balance',
            },
          ],
        },
      });
    });

    it('does not fabricate a positive credit when a normal sender only pays meta.fee', async () => {
      const { pool } = await openJsonPool(SOL, {
        getTransaction: {
          result: {
            slot: 322,
            transaction: {
              message: {
                accountKeys: [SOL_SENDER, SOL_DEPOSIT],
              },
            },
            meta: {
              err: null,
              fee: 5_000,
              preBalances: [1_000_000, 0],
              postBalances: [995_000, 0],
              preTokenBalances: [],
              postTokenBalances: [],
            },
          },
        },
        getSignatureStatuses: finalizedStatus(322),
      });

      const result = await getTransaction(SOL, SIG, { registry, getPool: () => pool });

      expect(result).toMatchObject({
        status: 'found',
        transaction: { transfers: [] },
      });
    });
  });

  describe('Sui (sui over gRPC)', () => {
    const DIGEST = '9fW6q8jK3n2mP4r5t6v7w8x9y0z1A2B3C4D5E6F7G8H9';
    const SUI_OWNER = `0x${'11'.repeat(32)}`;
    const SUI_SENDER = `0x${'22'.repeat(32)}`;

    it('reads transaction status, checkpoint finality, and balance changes over gRPC', async () => {
      const server = await startGrpcServer();
      grpcServers.push(server);
      server.handle = (stream, headers) => {
        onGrpcMessage(stream, () => {
          if (headers[':path'] === '/sui.rpc.v2.LedgerService/GetTransaction') {
            const payload = GrpcTypes.GetTransactionResponse.toBinary({
              transaction: {
                digest: DIGEST,
                checkpoint: 88n,
                signatures: [],
                transaction: { sender: SUI_SENDER },
                effects: {
                  status: { success: true },
                  dependencies: [],
                  changedObjects: [],
                  unchangedConsensusObjects: [],
                  unchangedLoadedRuntimeObjects: [],
                },
                balanceChanges: [
                  { address: SUI_OWNER, coinType: SUI_NATIVE_COIN_TYPE, amount: '500000000' },
                ],
              },
            });
            startResponse(stream);
            stream.write(grpcFrame(payload));
            finishResponse(stream, 0);
          }
        });
      };

      const pool = new RpcProviderPool({
        network: SUI,
        providers: [providerAt(server.url, { transport: 'grpc' })],
      });
      const result = await getTransaction(SUI, DIGEST, { registry, getPool: () => pool });

      expect(result).toEqual({
        status: 'found',
        transaction: {
          network: SUI,
          txHash: DIGEST,
          status: 'succeeded',
          finalized: true,
          blockNumber: 88n,
          transfers: [
            {
              asset: `${SUI}/slip44:784`,
              to: SUI_OWNER,
              from: SUI_SENDER,
              amount: 500_000_000n,
              source: 'balance',
            },
          ],
        },
      });
    });

    it('returns not_found with current checkpoint height on gRPC NOT_FOUND', async () => {
      const server = await startGrpcServer();
      grpcServers.push(server);
      server.handle = (stream, headers) => {
        onGrpcMessage(stream, () => {
          if (headers[':path'] === '/sui.rpc.v2.LedgerService/GetTransaction') {
            startResponse(stream);
            finishResponse(stream, 5, 'transaction not found');
            return;
          }
          if (headers[':path'] === '/sui.rpc.v2.LedgerService/GetServiceInfo') {
            const payload = GrpcTypes.GetServiceInfoResponse.toBinary({ checkpointHeight: 150n });
            startResponse(stream);
            stream.write(grpcFrame(payload));
            finishResponse(stream, 0);
          }
        });
      };

      const pool = new RpcProviderPool({
        network: SUI,
        providers: [providerAt(server.url, { transport: 'grpc' })],
      });
      const result = await getTransaction(SUI, DIGEST, { registry, getPool: () => pool });

      expect(result).toEqual({ status: 'not_found', headBlock: 150n });
    });

    it('falls back to a second gRPC provider when the primary lags with NOT_FOUND', async () => {
      const lagging = await startGrpcServer();
      const caughtUp = await startGrpcServer();
      grpcServers.push(lagging, caughtUp);

      lagging.handle = (stream) => {
        onGrpcMessage(stream, () => {
          startResponse(stream);
          finishResponse(stream, 5, 'transaction not found');
        });
      };
      caughtUp.handle = (stream, headers) => {
        onGrpcMessage(stream, () => {
          if (headers[':path'] === '/sui.rpc.v2.LedgerService/GetTransaction') {
            const payload = GrpcTypes.GetTransactionResponse.toBinary({
              transaction: {
                digest: DIGEST,
                checkpoint: 90n,
                signatures: [],
                transaction: { sender: SUI_SENDER },
                effects: {
                  status: { success: true },
                  dependencies: [],
                  changedObjects: [],
                  unchangedConsensusObjects: [],
                  unchangedLoadedRuntimeObjects: [],
                },
                balanceChanges: [
                  { address: SUI_OWNER, coinType: SUI_NATIVE_COIN_TYPE, amount: '250000000' },
                ],
              },
            });
            startResponse(stream);
            stream.write(grpcFrame(payload));
            finishResponse(stream, 0);
          }
        });
      };

      const pool = new RpcProviderPool({
        network: SUI,
        providers: [
          providerAt(lagging.url, { name: 'lagging', transport: 'grpc' }),
          providerAt(caughtUp.url, { name: 'caught-up', transport: 'grpc' }),
        ],
      });
      const result = await getTransaction(SUI, DIGEST, { registry, getPool: () => pool });

      expect(result).toMatchObject({
        status: 'found',
        transaction: { txHash: DIGEST, blockNumber: 90n, finalized: true },
      });
    });

    it.each([
      {
        name: 'adds netGas back for the gas owner receiving native SUI',
        sender: SUI_OWNER,
        gasOwner: SUI_OWNER,
        balanceChanges: [{ address: SUI_OWNER, coinType: SUI_NATIVE_COIN_TYPE, amount: '993999746' }],
        gasUsed: {
          computationCost: 1_000_000n,
          storageCost: 2_538_400n,
          storageRebate: 2_538_146n,
        },
        expected: [{ asset: `${SUI}/slip44:784`, to: SUI_OWNER, from: SUI_OWNER, amount: 995_000_000n, source: 'balance' }],
      },
      {
        name: 'uses gasPayment.owner for sponsored transactions',
        sender: SUI_SENDER,
        gasOwner: SUI_OWNER,
        balanceChanges: [{ address: SUI_OWNER, coinType: SUI_NATIVE_COIN_TYPE, amount: '993999746' }],
        gasUsed: {
          computationCost: 1_000_000n,
          storageCost: 2_538_400n,
          storageRebate: 2_538_146n,
        },
        expected: [{ asset: `${SUI}/slip44:784`, to: SUI_OWNER, from: SUI_SENDER, amount: 995_000_000n, source: 'balance' }],
      },
      {
        name: 'does not fabricate or inflate credit when storageRebate exceeds gas costs',
        sender: SUI_OWNER,
        gasOwner: SUI_OWNER,
        balanceChanges: [{ address: SUI_OWNER, coinType: SUI_NATIVE_COIN_TYPE, amount: '500000' }],
        gasUsed: {
          computationCost: 1_000_000n,
          storageCost: 1_000_000n,
          storageRebate: 2_500_000n,
        },
        expected: [],
      },
      {
        name: 'recovers positive gross SUI credit when raw balanceChange is negative due to gas',
        sender: SUI_OWNER,
        gasOwner: SUI_OWNER,
        balanceChanges: [{ address: SUI_OWNER, coinType: SUI_NATIVE_COIN_TYPE, amount: '-400000' }],
        gasUsed: {
          computationCost: 1_000_000n,
          storageCost: 0n,
          storageRebate: 0n,
        },
        expected: [{ asset: `${SUI}/slip44:784`, to: SUI_OWNER, from: SUI_OWNER, amount: 600_000n, source: 'balance' }],
      },
    ])('$name', async ({ sender, gasOwner, balanceChanges, gasUsed, expected }) => {
      const server = await startGrpcServer();
      grpcServers.push(server);
      server.handle = (stream, headers) => {
        onGrpcMessage(stream, () => {
          if (headers[':path'] === '/sui.rpc.v2.LedgerService/GetTransaction') {
            const payload = GrpcTypes.GetTransactionResponse.toBinary({
              transaction: {
                digest: DIGEST,
                checkpoint: 91n,
                signatures: [],
                transaction: { sender, gasPayment: { owner: gasOwner, objects: [] } },
                effects: {
                  status: { success: true },
                  gasUsed,
                  dependencies: [],
                  changedObjects: [],
                  unchangedConsensusObjects: [],
                  unchangedLoadedRuntimeObjects: [],
                },
                balanceChanges,
              },
            });
            startResponse(stream);
            stream.write(grpcFrame(payload));
            finishResponse(stream, 0);
          }
        });
      };

      const pool = new RpcProviderPool({
        network: SUI,
        providers: [providerAt(server.url, { transport: 'grpc' })],
      });
      const result = await getTransaction(SUI, DIGEST, { registry, getPool: () => pool });

      expect(result).toMatchObject({
        status: 'found',
        transaction: { transfers: expected },
      });
    });

    it.each([
      {
        name: 'omits a pure party-object payment',
        sender: SUI_SENDER,
        gasOwner: SUI_SENDER,
        gasUsed: { computationCost: 0n, storageCost: 0n, storageRebate: 0n },
        balanceChanges: [{ address: SUI_OWNER, coinType: SUI_NATIVE_COIN_TYPE, amount: '7000' }],
        changedObjects: [
          {
            objectId: `0x${'aa'.repeat(32)}`,
            outputVersion: 2n,
            outputOwner: { kind: GrpcTypes.Owner_OwnerKind.CONSENSUS_ADDRESS, address: SUI_OWNER },
            objectType: '0x2::coin::Coin<0x2::sui::SUI>',
          },
        ],
        objects: [
          {
            objectId: `0x${'aa'.repeat(32)}`,
            version: 2n,
            objectType: '0x2::coin::Coin<0x2::sui::SUI>',
            balance: 7_000n,
          },
        ],
        expected: [],
      },
      {
        name: 'keeps only the normal portion of a mixed party + normal transaction',
        sender: SUI_SENDER,
        gasOwner: SUI_SENDER,
        gasUsed: { computationCost: 0n, storageCost: 0n, storageRebate: 0n },
        balanceChanges: [{ address: SUI_OWNER, coinType: SUI_NATIVE_COIN_TYPE, amount: '12000' }],
        changedObjects: [
          {
            objectId: `0x${'bb'.repeat(32)}`,
            outputVersion: 3n,
            outputOwner: { kind: GrpcTypes.Owner_OwnerKind.CONSENSUS_ADDRESS, address: SUI_OWNER },
            objectType: '0x2::coin::Coin<0x2::sui::SUI>',
          },
        ],
        objects: [
          {
            objectId: `0x${'bb'.repeat(32)}`,
            version: 3n,
            objectType: '0x2::coin::Coin<0x2::sui::SUI>',
            balance: 7_000n,
          },
        ],
        expected: [
          {
            asset: `${SUI}/slip44:784`,
            to: SUI_OWNER,
            from: SUI_SENDER,
            amount: 5_000n,
            source: 'balance',
          },
        ],
      },
      {
        name: 'credits normal coin produced when an EOA converts its own party coin (net balanceChange 0)',
        sender: SUI_OWNER,
        gasOwner: SUI_OWNER,
        gasUsed: { computationCost: 0n, storageCost: 0n, storageRebate: 0n },
        balanceChanges: [],
        changedObjects: [
          {
            objectId: `0x${'cc'.repeat(32)}`,
            inputVersion: 4n,
            inputOwner: { kind: GrpcTypes.Owner_OwnerKind.CONSENSUS_ADDRESS, address: SUI_OWNER },
            outputVersion: 5n,
            outputOwner: { kind: GrpcTypes.Owner_OwnerKind.ADDRESS, address: SUI_OWNER },
            objectType: '0x2::coin::Coin<0x2::sui::SUI>',
          },
        ],
        objects: [
          {
            objectId: `0x${'cc'.repeat(32)}`,
            version: 4n,
            objectType: '0x2::coin::Coin<0x2::sui::SUI>',
            balance: 9_000n,
          },
        ],
        expected: [
          {
            asset: `${SUI}/slip44:784`,
            to: SUI_OWNER,
            from: SUI_OWNER,
            amount: 9_000n,
            source: 'balance',
          },
        ],
      },
      {
        name: 'preserves negative pre-gas delta for gasOwner after subtracting party coin before adding netGas',
        sender: SUI_OWNER,
        gasOwner: SUI_OWNER,
        gasUsed: { computationCost: 1_000_000n, storageCost: 0n, storageRebate: 0n },
        // Raw balanceChange = +500_000 party - 1_000_000 gas = -500_000; after removing party (+500_000) -> -1_000_000; + netGas (+1_000_000) = 0.
        balanceChanges: [{ address: SUI_OWNER, coinType: SUI_NATIVE_COIN_TYPE, amount: '-500000' }],
        changedObjects: [
          {
            objectId: `0x${'dd'.repeat(32)}`,
            outputVersion: 6n,
            outputOwner: { kind: GrpcTypes.Owner_OwnerKind.CONSENSUS_ADDRESS, address: SUI_OWNER },
            objectType: '0x2::coin::Coin<0x2::sui::SUI>',
          },
        ],
        objects: [
          {
            objectId: `0x${'dd'.repeat(32)}`,
            version: 6n,
            objectType: '0x2::coin::Coin<0x2::sui::SUI>',
            balance: 500_000n,
          },
        ],
        expected: [],
      },
    ])('party coins: $name', async ({ sender, gasOwner, gasUsed, balanceChanges, changedObjects, objects, expected }) => {
      const server = await startGrpcServer();
      grpcServers.push(server);
      server.handle = (stream, headers) => {
        onGrpcMessage(stream, () => {
          if (headers[':path'] === '/sui.rpc.v2.LedgerService/GetTransaction') {
            const payload = GrpcTypes.GetTransactionResponse.toBinary({
              transaction: {
                digest: DIGEST,
                checkpoint: 92n,
                signatures: [],
                transaction: { sender, gasPayment: { owner: gasOwner, objects: [] } },
                effects: {
                  status: { success: true },
                  gasUsed,
                  dependencies: [],
                  changedObjects,
                  unchangedConsensusObjects: [],
                  unchangedLoadedRuntimeObjects: [],
                },
                objects: { objects },
                balanceChanges,
              },
            });
            startResponse(stream);
            stream.write(grpcFrame(payload));
            finishResponse(stream, 0);
          }
        });
      };

      const pool = new RpcProviderPool({
        network: SUI,
        providers: [providerAt(server.url, { transport: 'grpc' })],
      });
      const result = await getTransaction(SUI, DIGEST, { registry, getPool: () => pool });

      expect(result).toMatchObject({
        status: 'found',
        transaction: { transfers: expected },
      });
    });
  });

  it('is unavailable for an unknown network or one without RPC providers', async () => {
    expect(await getTransaction('eip155:999999', TX_HASH, { registry, getPool: () => undefined }))
      .toMatchObject({ status: 'unavailable' });
    expect(await getTransaction(ETH, TX_HASH, { registry, getPool: () => undefined }))
      .toMatchObject({ status: 'unavailable' });
  });
});
