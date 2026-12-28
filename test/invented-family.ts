import { CHAIN_FAMILIES, type ChainFamilyDriver } from '@app/chain';
import {
  API_ERROR_CODES,
  ApiDomainError,
  FAMILY_SPECS,
  type BackendFamilySpec,
} from '@app/domain';
import { MONITOR_FAMILIES, type BlockAdapterFactory, type BlockHeader } from '@app/monitor';
import { SIGNING_FAMILIES, eip155SigningDriver, type SigningFamilyDriver } from '@app/signing';
import { SWEEPER_FAMILIES, type AdapterFactory } from '@app/sweeper';
import {
  AddressError,
  CORE_TERM_TAGS,
  digest,
  encodeId,
  randomNonce,
  type AnyFamilyAdapter,
} from '@zkpay/core';
import { issueVerifiedAnchor } from '@zkpay/core/adapter-internal';
import {
  hexToBytes,
  keccak256,
  numberToBytes,
  stringToHex,
  verifyMessage,
  type Hex,
} from 'viem';
import type { NetworkRecords } from './registry.js';

export const INVENTED_NETWORK = 'invented:1';
export const INVENTED_COIN = `${INVENTED_NETWORK}/slip44:9999`;
const FAMILY = 'invented';
const FAMILY_CODE = 0x2a;
const NETWORK_REF = '0x01';
const ANCHOR = `inv1${'aa'.repeat(20)}`;

interface Transaction {
  readonly hash: string;
  readonly time: Date;
  readonly deposit: string;
  readonly amount: bigint;
  /** Only a sweep has one. */
  readonly signer?: string;
}

interface SignedSweep {
  readonly deposit: string;
  readonly signer: string;
}

/** Lives in memory. Its first block is empty, and each other one holds one transaction. */
export class InventedChain {
  private readonly transactions: Transaction[] = [];

  get height(): bigint {
    return BigInt(this.transactions.length);
  }

  transactionIn(height: bigint): Transaction | undefined {
    return this.transactions[Number(height) - 1];
  }

  transactionByHash(hash: string): { readonly blockNumber: bigint; readonly transaction: Transaction } | undefined {
    const index = this.transactions.findIndex((tx) => tx.hash === hash);
    if (index === -1) return undefined;
    const transaction = this.transactions[index];
    return transaction === undefined ? undefined : { blockNumber: BigInt(index + 1), transaction };
  }

  balanceOf(deposit: string): bigint {
    return this.transactions
      .filter((transaction) => transaction.deposit === deposit)
      .reduce((sum, { amount, signer }) => sum + (signer === undefined ? amount : -amount), 0n);
  }

  pay(deposit: string, amount: bigint): string {
    return this.mine({ deposit, amount });
  }

  sweep({ deposit, signer }: SignedSweep): void {
    this.mine({ deposit, amount: this.balanceOf(deposit), signer });
  }

  private mine(transaction: Omit<Transaction, 'hash' | 'time'>): string {
    const hash = `Tx${String(this.transactions.length + 1)}`;
    this.transactions.push({ ...transaction, hash, time: new Date() });
    return hash;
  }
}

/** Adds the family as a real one would be, and takes it out again with the other `resources`. */
export function addInventedFamily(resources: AsyncDisposableStack, chain: InventedChain): void {
  resources.defer(FAMILY_SPECS.add(spec));
  resources.defer(CHAIN_FAMILIES.add(chainDriverOf(chain)));
  resources.defer(MONITOR_FAMILIES.add(monitorOf(chain)));
  resources.defer(SIGNING_FAMILIES.add(signingDriver));
  resources.defer(SWEEPER_FAMILIES.add(sweeperOf(chain)));
}

export const INVENTED_RECORDS: NetworkRecords = {
  network: {
    caip2: INVENTED_NETWORK,
    family: FAMILY,
    networkRef: NETWORK_REF,
    name: 'Invented',
    testnet: true,
    finality: { kind: 'depth', value: 0, reorgWindow: 4 },
    capabilities: {},
    explorers: [{ base: 'https://invented.example', tx: '/{hash}', address: '/{address}' }],
  },
  deployment: {
    caip2: INVENTED_NETWORK,
    scheme: `${FAMILY}/1`,
    status: 'active',
    anchor: ANCHOR,
    treasury: ANCHOR,
    deployTx: 'Tx0',
    deployBlock: 0,
  },
  coin: {
    id: INVENTED_COIN,
    network: INVENTED_NETWORK,
    symbol: 'INV',
    decimals: 8,
    standard: 'native',
    contract: null,
    sweepThreshold: '1000',
  },
};

export function mintInventedId(amount: bigint): string {
  return encodeId({
    family: FAMILY_CODE,
    scheme: 1,
    networkRef: hexToBytes(NETWORK_REF),
    anchor: parseAddress(ANCHOR),
    destination: parseAddress(`inv1${'bb'.repeat(20)}`),
    nonce: randomNonce(),
    terms: [{ tag: CORE_TERM_TAGS.amount, value: numberToBytes(amount) }],
  });
}

/** The family's wallets have the keys of Ethereum, and write the address in their own way. */
export function inventedAddressOf(address: string): string {
  return `inv1${address.slice(2).toLowerCase()}`;
}

function parseAddress(text: string): Uint8Array {
  const [, digits] = /^inv1([0-9a-f]{40})$/.exec(text.trim().toLowerCase()) ?? [];
  if (digits === undefined) throw new RangeError(`${text} is no invented address`);
  return hexToBytes(`0x${digits}`);
}

function formatAddress(bytes: Uint8Array): string {
  return `inv1${Buffer.from(bytes).toString('hex')}`;
}

const sdkAdapter: AnyFamilyAdapter = {
  family: FAMILY,
  code: FAMILY_CODE,
  schemes: [1],
  tokenStandards: {},
  parseAddress,
  formatAddress,
  encodeToken: () => {
    throw new AddressError('ADDRESS_SHAPE', 'The invented chain has no tokens');
  },
  deploymentConstants: () => ({}),
  checkAnchor({ fields: { scheme, anchor, networkRef } }) {
    return Promise.resolve({
      status: 'verified',
      anchor: issueVerifiedAnchor({
        family: FAMILY,
        scheme,
        anchor,
        network: networkRef,
        source: 'offline',
        constants: {},
      }),
    });
  },
  deriveDeposit({ fields: { scheme }, payload }) {
    const raw = digest(payload).slice(0, 20);
    return Promise.resolve({
      family: FAMILY,
      scheme,
      address: formatAddress(raw),
      raw,
      extras: {},
    });
  },
  paymentRequest: (_id, { address }) => ({ kind: 'address', address }),
  readBalances: () => Promise.resolve([]),
  checkDestination: () => Promise.resolve({ status: 'accepted' }),
  createReader: () => ({}),
};

const spec: BackendFamilySpec = {
  family: FAMILY,
  sdkAdapter,
  depositByteLength: 20,
  addressCaseInsensitive: true,
  txHashCaseInsensitive: false,
  capabilities: { sharedWatchSetAcrossNetworks: false },
  canonicalAccountAddress: (input) => formatAddress(parseAddress(input)),
  formatAccountDisplay: (stored) => stored,
  formatRawBytes: formatAddress,
  checkDestinationWarnings: () =>
    Promise.resolve([{ code: 'invented_warning', message: 'This chain was invented.' }]),
};

function chainDriverOf(chain: InventedChain): ChainFamilyDriver {
  return {
    family: FAMILY,
    createReader: () => ({}),
    getTransaction({ network, txHash }) {
      const found = chain.transactionByHash(txHash);
      if (found === undefined) {
        return Promise.resolve({ status: 'not_found', headBlock: chain.height });
      }
      const { blockNumber, transaction } = found;
      const transfers =
        transaction.signer === undefined
          ? [
              {
                asset: INVENTED_COIN,
                to: transaction.deposit,
                from: null,
                amount: transaction.amount,
                source: 'tx',
              },
            ]
          : [];
      return Promise.resolve({
        status: 'found',
        transaction: {
          network: network.caip2,
          txHash: transaction.hash,
          status: 'succeeded',
          finalized: true,
          blockNumber,
          transfers,
        },
      });
    },
    servesOtherNetwork: () => Promise.resolve(false),
    auth: {
    issueSignInChallenge({ nonce, origin, nowMs, address = '' }) {
      const wallet = spec.canonicalAccountAddress(address);
      const text = `${wallet} signs in to ${origin} with ${nonce}`;
      return {
        stored: {
          family: FAMILY,
          origin,
          issuedAtMs: nowMs,
          address: wallet,
          challenge: { text },
        },
        responseExtra: { text },
      };
    },
    extractSignInNonce: ({ nonce }) => String(nonce),
    async verifySignIn({ stored: { address = '', challenge }, body: { signature } }) {
      const text = typeof challenge?.['text'] === 'string' ? challenge['text'] : '';
      if (!(await isSignedBy(address, text, String(signature)))) {
        throw new ApiDomainError(401, API_ERROR_CODES.siweInvalid, 'Sign-in failed.');
      }
      return {
        account: `${INVENTED_NETWORK}:${address}`,
        family: FAMILY,
        address,
        chain: INVENTED_NETWORK,
        wallet: 'eoa',
      };
    },
    verifyTextSignature: ({ address, text, signature }) => isSignedBy(address, text, signature),
    },
  };
}

function isSignedBy(wallet: string, message: string, signature: string): Promise<boolean> {
  return verifyMessage({
    address: `0x${wallet.slice('inv1'.length)}`,
    message,
    signature: signature as Hex,
  });
}

function monitorOf(chain: InventedChain): BlockAdapterFactory {
  return {
    family: FAMILY,
    createAdapter: ({ network }) => ({
      family: FAMILY,
      network,
      finality: {
        readFinalChain: () =>
          Promise.resolve({
            height: chain.height,
            hashAt: (height) => Promise.resolve(hashOfBlock(height)),
          }),
      },
      scanner: {
        tip: () => Promise.resolve(chain.height),
        readBlock(height) {
          const transaction = chain.transactionIn(height);
          const header = headerOf(height, transaction);
          if (transaction === undefined) {
            return Promise.resolve({ header, transfers: [], settlements: [] });
          }
          const { hash: txHash, deposit, amount, signer } = transaction;
          if (signer === undefined) {
            return Promise.resolve({
              header,
              transfers: [
                { txHash, source: 'tx', to: deposit, asset: INVENTED_COIN, amount, method: 'block' },
              ],
              settlements: [],
            });
          }
          const feeAmount = amount / 200n;
          const payoutAmount = amount - feeAmount;
          return Promise.resolve({
            header,
            transfers: [],
            settlements: [
              {
                txHash,
                source: 'tx',
                address: deposit,
                asset: INVENTED_COIN,
                kind: 'settled',
                payoutAmount,
                feeAmount,
                executor: signer,
              },
            ],
          });
        },
      },
    }),
  };
}

function headerOf(number: bigint, transaction: Transaction | undefined): BlockHeader {
  return {
    number,
    hash: hashOfBlock(number),
    parentNumber: number - 1n,
    parentHash: hashOfBlock(number - 1n),
    time: transaction?.time ?? new Date(0),
  };
}

function hashOfBlock(height: bigint): string {
  return `Block${height.toString(10)}`;
}

const signingDriver: SigningFamilyDriver<string, SignedSweep> = {
  family: FAMILY,
  keyEnv: {
    curve: 'secp256k1',
    kmsEnvVar: 'KMS_INVENTED_KEY_NAME',
    localEnvVar: 'LOCAL_INVENTED_PRIVATE_KEY',
    localKeyId: 'local-invented',
  },
  async getAddress(ctx) {
    return inventedAddressOf(await eip155SigningDriver.getAddress(ctx));
  },
  async signSweep(ctx, deposit) {
    const hash = hexToBytes(keccak256(stringToHex(deposit)));
    await ctx.kms.signSecp256k1Digest(ctx.keyId, hash);
    return { deposit, signer: inventedAddressOf(await eip155SigningDriver.getAddress(ctx)) };
  },
};

function sweeperOf(chain: InventedChain): AdapterFactory {
  return {
    family: FAMILY,
    createAdapter: ({ network, signing }) => ({
      family: FAMILY,
      network,
      capabilities: {
        maxBatchSize: 1,
        workerConcurrency: 1,
        accountModel: 'expiry',
        supportsReplacement: false,
        supportsCancel: false,
        synchronousFinality: true,
      },
      getSignerAddress: () => signing.getAddress(signingDriver),
      getAccountState: () => Promise.resolve({ spendableNative: 10n ** 18n }),
      simulate: (item) => {
        const amount = chain.balanceOf(item.depositAddress);
        if (amount < item.threshold) return Promise.resolve({ kind: 'skip' });
        return Promise.resolve({
          kind: 'ready',
          prepared: {
            item,
            onChainAmount: amount,
            estimatedCostNative: 0n,
            maxFeeNative: 0n,
          },
        });
      },
      async buildAndSign([prepared]) {
        if (prepared === undefined) throw new Error('Expected one item');
        const signed = await signing.signSweep(signingDriver, prepared.item.depositAddress);
        return {
          signerAddress: signed.signer,
          rawTx: Buffer.from(JSON.stringify(signed)),
          txHash: `sweep:${prepared.item.depositAddress}:${String(chain.height + 1n)}`,
          feeCap: 0n,
        };
      },
      broadcast(rawTx, txHash) {
        const signed = JSON.parse(rawTx.toString('utf8')) as SignedSweep;
        chain.sweep(signed);
        return Promise.resolve({ kind: 'finalized', outcome: { txHash, succeeded: true } });
      },
      getTransactionStatus: ([tx]) =>
        Promise.resolve({
          kind: 'mined',
          outcome: { txHash: tx?.txHash ?? '', succeeded: true },
        }),
    }),
  };
}
