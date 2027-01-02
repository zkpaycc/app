import { randomBytes } from 'node:crypto';
import { Secp256k1Keypair } from '@mysten/sui/keypairs/secp256k1';
import { Transaction } from '@mysten/sui/transactions';
import { decodeId, digest as digestOf, encodeId } from '@zkpay/core';
import { createRegistryClient, getSnapshot } from '@zkpay/registry';
import { mintId } from '@zkpay/sdk/mint';
import {
  SUI_NATIVE_COIN_TYPE,
  deriveSuiRegistryIdRaw,
  findSuiRegistryIndex,
  formatSuiAddress,
  parseSuiAddress,
  schemeConstants,
} from '@zkpay/chains/sui';
import { bytesToHex } from 'viem';
import { beforeAll, describe, expect, it } from 'vitest';
import {
  DailyGasCap,
  LocalKms,
  SigningService,
  suiSigningDriver,
  type SuiSweepRequest,
} from '../index.js';

const NETWORK = 'sui:testnet';
const DAILY_LIMIT = 1_000_000_000n;
const BUDGET = 5_000_000n;
const OBJECT_DIGEST = '11111111111111111111111111111111';

const registry = createRegistryClient(getSnapshot());
const deployment = registry.getSchemeDeployment(NETWORK, 'sui/1');
if (deployment?.rootId === undefined) throw new Error(`No package is deployed on ${NETWORK}`);
const { anchor: registryId, packageId = '', rootId } = deployment;
const { accumulatorRootObjectId } = schemeConstants();

const randomAddress = (): string => formatSuiAddress(randomBytes(32));

interface Sweep {
  readonly id: string;
  readonly destination: string;
  readonly digest: Uint8Array;
  readonly registryId: string;
  readonly registryIndex: number;
}

type Program = (transaction: Transaction) => void;

describe('signing a Sui sweep', () => {
  const key = randomBytes(32);
  const keypair = Secp256k1Keypair.fromSecretKey(key);
  const wallet = keypair.toSuiAddress();
  const createSigning = (leftToday = DAILY_LIMIT): SigningService =>
    new SigningService({
      kms: new LocalKms({
        secp256k1Keys: { ours: bytesToHex(key) },
        nodeEnv: 'test',
      }),
      registry,
      familyKeyIds: { sui: 'ours' },
      dailyGasCap: new DailyGasCap({
        caps: { [NETWORK]: DAILY_LIMIT },
        readSpent: (_, signer) => Promise.resolve(signer === wallet ? DAILY_LIMIT - leftToday : 0n),
      }),
    });
  const signing = createSigning();
  let sweep: Sweep;

  beforeAll(async () => {
    sweep = await mintSweep();
  });

  async function mintSweep(index?: number): Promise<Sweep> {
    const destination = randomAddress();
    const { id } = await mintId({ network: 'sui-testnet', asset: 'USDC' }, { destination });
    const decoded = decodeId(id);
    if (index === undefined) {
      const found = findSuiRegistryIndex(parseSuiAddress(rootId), decoded.fields.anchor);
      if (found === undefined) throw new Error('Minted Sui payment has unlisted registry index');
      return {
        id,
        destination,
        digest: digestOf(decoded.payload),
        registryId: formatSuiAddress(decoded.fields.anchor),
        registryIndex: found,
      };
    }
    const anchor = deriveSuiRegistryIdRaw(parseSuiAddress(rootId), BigInt(index));
    const reId = encodeId({ ...decoded.fields, anchor });
    const reDecoded = decodeId(reId);
    return {
      id: reId,
      destination,
      digest: digestOf(reDecoded.payload),
      registryId: formatSuiAddress(anchor),
      registryIndex: index,
    };
  }

  const shared = (transaction: Transaction, objectId: string, mutable = false) =>
    transaction.sharedObjectRef({ objectId, initialSharedVersion: 1, mutable });

  const own = (transaction: Transaction) =>
    transaction.objectRef({ objectId: randomAddress(), version: 1, digest: OBJECT_DIGEST });

  const receive = (transaction: Transaction) =>
    transaction.receivingRef({ objectId: randomAddress(), version: 1, digest: OBJECT_DIGEST });

  const sweeping =
    (
      { destination, digest, registryId: sweepRegistryId }: Pick<Sweep, 'destination' | 'digest' | 'registryId'> = sweep,
      through = sweepRegistryId,
    ): Program =>
    (transaction) => {
      const contract = shared(transaction, through, true);
      const payment = [
        transaction.pure.address(destination),
        transaction.pure.vector('u8', [...digest]),
      ];
      const coins = transaction.makeMoveVec({
        type: `0x2::transfer::Receiving<0x2::coin::Coin<${SUI_NATIVE_COIN_TYPE}>>`,
        elements: [receive(transaction), receive(transaction)],
      });
      transaction.moveCall({
        target: `${packageId}::deposit::sweep_coins`,
        typeArguments: [SUI_NATIVE_COIN_TYPE],
        arguments: [contract, coins, ...payment],
      });
      transaction.moveCall({
        target: `${packageId}::deposit::sweep_balance`,
        typeArguments: [SUI_NATIVE_COIN_TYPE],
        arguments: [contract, shared(transaction, accumulatorRootObjectId), ...payment],
      });
    };

  const sendingGasTo =
    (recipient: string): Program =>
    (transaction) =>
      transaction.moveCall({
        target: '0x2::coin::send_funds',
        typeArguments: [SUI_NATIVE_COIN_TYPE],
        arguments: [transaction.gas, transaction.pure.address(recipient)],
      });

  function encode(
    programs: readonly Program[],
    { sender = wallet, owner = wallet, budget = BUDGET } = {},
  ): Promise<Uint8Array> {
    const transaction = new Transaction();
    for (const program of programs) program(transaction);
    transaction.setSender(sender);
    transaction.setGasOwner(owner);
    transaction.setGasBudget(budget);
    transaction.setGasPrice(1_000);
    transaction.setGasPayment([
      { objectId: randomAddress(), version: 1, digest: OBJECT_DIGEST },
    ]);
    return transaction.build();
  }

  const request = async (change: Partial<SuiSweepRequest> = {}): Promise<SuiSweepRequest> => ({
    network: NETWORK,
    paymentIds: [sweep.id],
    registryIndex: sweep.registryIndex,
    transaction: await encode([sweeping()]),
    ...change,
  });

  const outcomeOf = async (
    change: Partial<SuiSweepRequest>,
    signer: SigningService = signing,
  ): Promise<unknown> =>
    signer.signSweep(suiSigningDriver, await request(change)).then(
      () => 'signed',
      (error: unknown) => (error as { readonly code?: string }).code ?? error,
    );

  it('signs exactly the bytes of the transaction', async () => {
    const signed = await request();
    const signature = await signing.signSweep(suiSigningDriver, signed);

    expect(await signing.getAddress(suiSigningDriver)).toBe(wallet);
    expect(await keypair.getPublicKey().verifyTransaction(signed.transaction, signature)).toBe(true);
  });

  it('signs a sweep that moves the rest of the gas coin into the balance of our wallet', async () => {
    const transaction = await encode([sweeping(), sendingGasTo(wallet)]);

    expect(await outcomeOf({ transaction })).toBe('signed');
  });

  describe('refuses a transaction', () => {
    it.each<[string, Program]>([
      ['splits the gas coin', (t) => t.splitCoins(t.gas, [1])],
      ['transfers the gas coin', (t) => t.transferObjects([t.gas], randomAddress())],
      ['merges coins', (t) => t.mergeCoins(t.gas, [receive(t)])],
      ['publishes a package', (t) => t.publish({ modules: [[1]], dependencies: [] })],
      ['makes a list of the gas coin', (t) => t.makeMoveVec({ elements: [t.gas] })],
      ['makes a list of a coin that we own', (t) => t.makeMoveVec({ elements: [own(t)] })],
    ])('that %s next to the sweep', async (_, program) => {
      expect(await outcomeOf({ transaction: await encode([sweeping(), program]) })).toBe(
        'disallowed_sui_command',
      );
    });

    it.each([
      ['another package', () => `${randomAddress()}::deposit::sweep_coins`],
      ['our registry instead of our package', () => `${registryId}::deposit::sweep_coins`],
      ['another module', () => `${packageId}::other::sweep_coins`],
      ['another function', () => `${packageId}::deposit::collect_fees`],
    ])('that calls %s', async (_, target) => {
      const call: Program = (t) => t.moveCall({ target: target() });

      expect(await outcomeOf({ transaction: await encode([sweeping(), call]) })).toBe(
        'disallowed_sui_function',
      );
    });

    it('that sends the gas coin to somebody else', async () => {
      const transaction = await encode([sweeping(), sendingGasTo(randomAddress())]);

      expect(await outcomeOf({ transaction })).toBe('disallowed_sui_function');
    });

    it.each([
      ['of a payment it does not name', () => mintSweep()],
      ['to another destination', () => ({ ...sweep, destination: randomAddress() })],
      ['of another digest', () => ({ ...sweep, digest: randomBytes(32) })],
    ])('with a sweep %s', async (_, other) => {
      const transaction = await encode([sweeping(), sweeping(await other())]);

      expect(await outcomeOf({ transaction })).toBe('payment_id_mismatch');
    });

    it('with a sweep through a registry whose fees somebody else collects', async () => {
      const transaction = await encode([sweeping(sweep, randomAddress())]);

      expect(await outcomeOf({ transaction })).toBe('payment_id_mismatch');
    });

    it.each([
      ['is empty', []],
      ['only moves our own money', [sendingGasTo(wallet)]],
    ])('that sweeps nothing because it %s', async (_, programs) => {
      expect(await outcomeOf({ transaction: await encode(programs) })).toBe(
        'empty_sui_transaction',
      );
    });

    it.each([
      ['sends', { sender: randomAddress() }],
      ['pays for', { owner: randomAddress() }],
    ])('that another wallet %s', async (_, parties) => {
      expect(await outcomeOf({ transaction: await encode([sweeping()], parties) })).toBe(
        'not_our_sui_transaction',
      );
    });

    it('that is none', async () => {
      expect(await outcomeOf({ transaction: randomBytes(64) })).toBe('not_our_sui_transaction');
    });
  });

  it('refuses a transaction whose gas budget would pass the daily limit', async () => {
    expect(await outcomeOf({}, createSigning(BUDGET))).toBe('signed');
    expect(await outcomeOf({}, createSigning(BUDGET - 1n))).toBe('daily_gas_cap_exceeded');
  });

  it('refuses a payment that the registry does not serve', async () => {
    const { fields } = decodeId(sweep.id);
    const other = encodeId({ ...fields, anchor: randomBytes(32) });

    expect(await outcomeOf({ paymentIds: [other] })).toBe('payment_id_anchor_mismatch');
  });

  it('signs a sweep for an unlisted future shard derived from rootId without updating the snapshot', async () => {
    const futureSweep = await mintSweep(7);
    const transaction = await encode([sweeping(futureSweep)]);

    expect(
      await outcomeOf({
        paymentIds: [futureSweep.id],
        registryIndex: 7,
        transaction,
      }),
    ).toBe('signed');
  });

  it('refuses a mismatched, negative, or non-integer registryIndex', async () => {
    expect(await outcomeOf({ registryIndex: sweep.registryIndex + 1 })).toBe(
      'payment_id_anchor_mismatch',
    );
    expect(await outcomeOf({ registryIndex: -1 })).toBe('invalid_registry_index');
    expect(await outcomeOf({ registryIndex: 1.5 })).toBe('invalid_registry_index');
  });
});
