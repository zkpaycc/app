import { readFileSync } from 'node:fs';
import { parseSuiAddress } from '@zkpay/chains/sui';
import type { JsonRpcTestServer } from './json-rpc-server.js';

const VECTORS = new URL('../spec-vectors/deposit/', import.meta.url);
const SUI_TESTNET_ROOT_ID = '0x368129d792a527d36f5169eaed36fca6fa682cb619324773212635a7474001e4';
const SUI_TESTNET_PACKAGE_ID = '0xa9ece30c23be04afd72972f0defae5d5774083f3c31ca8e4f8ef14b57fb5518a';

interface SolanaReads {
  readonly getGenesisHash: string;
  readonly getAccountInfo: Readonly<
    Record<string, { readonly owner: string; readonly executable: boolean; readonly dataBase64: string }>
  >;
}

interface SuiReads {
  readonly getObject: Readonly<
    Record<string, { readonly type: string; readonly ownerType: string; readonly bcs?: string }>
  >;
  readonly getPublishTransaction: Readonly<Record<string, string>>;
}

interface VectorCase {
  readonly anchorCheck?: { readonly status: string };
  readonly chainRead: unknown;
}

export function devnetAnswers(
  others: Readonly<Record<string, object>> = {},
): JsonRpcTestServer['answers'] {
  const { getGenesisHash, getAccountInfo } = readRecorded(
    'solana-1/solana_EtWTRABZaYq6iMfeYKouRu166VU2xqa1.json',
  ) as SolanaReads;
  const program = Object.entries(getAccountInfo).map(
    ([address, { owner, executable, dataBase64 }]) => {
      const data = [dataBase64, 'base64'];
      return [address, { lamports: 1, owner, executable, rentEpoch: 0, data }] as const;
    },
  );
  const accounts = new Map<string, object>([...program, ...Object.entries(others)]);
  return {
    getGenesisHash: { result: getGenesisHash },
    getAccountInfo: (address: string) => ({
      result: { context: { slot: 1 }, value: accounts.get(address) ?? null },
    }),
  };
}

export function suiTestnetObjects(): ReadonlyMap<unknown, object> {
  const cases = readAllCases('sui-1/sui_testnet.json').filter(
    (entry) => entry.anchorCheck?.status === 'verified',
  );
  const entries = new Map<unknown, object>();
  for (const entry of cases) {
    const { getObject, getPublishTransaction } = entry.chainRead as SuiReads;
    for (const [address, { type, ownerType, bcs }] of Object.entries(getObject)) {
      const contents = { type: { repr: type }, ...(bcs === undefined ? {} : { bcs }) };
      entries.set(address, { address, owner: { __typename: ownerType }, asMoveObject: { contents } });
    }
    for (const [address, transactionBcs] of Object.entries(getPublishTransaction)) {
      entries.set(address, { address, previousTransaction: { transactionBcs } });
    }
  }
  const rootBcs = new Uint8Array(40);
  rootBcs.set(parseSuiAddress(SUI_TESTNET_ROOT_ID), 0);
  new DataView(rootBcs.buffer).setBigUint64(32, 2n, true);
  entries.set(SUI_TESTNET_ROOT_ID, {
    address: SUI_TESTNET_ROOT_ID,
    owner: { __typename: 'Shared' },
    asMoveObject: {
      contents: {
        type: { repr: `${SUI_TESTNET_PACKAGE_ID}::deposit::Root` },
        bcs: Buffer.from(rootBcs).toString('base64'),
      },
    },
  });
  return entries;
}

function readAllCases(file: string): readonly VectorCase[] {
  const { cases } = JSON.parse(readFileSync(new URL(file, VECTORS), 'utf8')) as {
    readonly cases: readonly VectorCase[];
  };
  return cases;
}

function readRecorded(file: string): unknown {
  const [first] = readAllCases(file);
  if (first === undefined) throw new Error(`${file} has no cases`);
  return first.chainRead;
}
