import { readFileSync } from 'node:fs';
import type { JsonRpcTestServer } from './json-rpc-server.js';

const VECTORS = new URL('../spec-vectors/deposit/', import.meta.url);

interface SolanaReads {
  readonly getGenesisHash: string;
  readonly getAccountInfo: Readonly<
    Record<string, { readonly owner: string; readonly executable: boolean; readonly dataBase64: string }>
  >;
}

interface SuiReads {
  readonly getObject: Readonly<Record<string, { readonly type: string; readonly ownerType: string }>>;
  readonly getPublishTransaction: Readonly<Record<string, string>>;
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
  const { getObject, getPublishTransaction } = readRecorded('sui-1/sui_testnet.json') as SuiReads;
  const objects = Object.entries(getObject).map(([address, { type, ownerType }]) => {
    const contents = { type: { repr: type } };
    return [address, { address, owner: { __typename: ownerType }, asMoveObject: { contents } }] as const;
  });
  const packages = Object.entries(getPublishTransaction).map(
    ([address, transactionBcs]) =>
      [address, { address, previousTransaction: { transactionBcs } }] as const,
  );
  return new Map<unknown, object>([...objects, ...packages]);
}

function readRecorded(file: string): unknown {
  const { cases } = JSON.parse(readFileSync(new URL(file, VECTORS), 'utf8')) as {
    readonly cases: readonly { readonly chainRead: unknown }[];
  };
  const [first] = cases;
  if (first === undefined) throw new Error(`${file} has no cases`);
  return first.chainRead;
}
