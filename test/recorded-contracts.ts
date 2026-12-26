import { readFileSync } from 'node:fs';
import type { JsonRpcTestServer } from './json-rpc-server.js';

const VECTORS = new URL('../spec-vectors/deposit/', import.meta.url);
const MAKE_IMMUTABLE = `0x${'2'.padStart(64, '0')}::package::make_immutable`;

interface SolanaReads {
  readonly getGenesisHash: string;
  readonly getAccountInfo: Readonly<
    Record<string, { readonly owner: string; readonly executable: boolean; readonly dataBase64: string }>
  >;
}

interface SuiReads {
  readonly getObject: Readonly<
    Record<string, { readonly type: string; readonly ownerType: string; readonly contentsBase64: string }>
  >;
  readonly getPackage: Readonly<Record<string, { readonly modulesBase64: Readonly<Record<string, string>> }>>;
}

/** The answers of a node that has the program as it is on devnet, and these other accounts. */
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

/** What the GraphQL API says about the objects of the contract on Sui's testnet, by their id. */
export function suiTestnetObjects(): ReadonlyMap<unknown, object> {
  const { getObject, getPackage } = readRecorded('sui-1/sui_testnet.json') as SuiReads;
  const objects = Object.entries(getObject).map(([address, { type, ownerType, contentsBase64 }]) => {
    const contents = { type: { repr: type }, bcs: contentsBase64 };
    return [address, { address, owner: { __typename: ownerType }, asMoveObject: { contents } }] as const;
  });
  const packages = Object.entries(getPackage).map(([address, { modulesBase64 }]) => {
    const modules = Object.entries(modulesBase64).map(([name, bytes]) => ({ name, bytes }));
    return [
      address,
      {
        address,
        asMovePackage: { address, modules: { nodes: modules } },
        previousTransaction: { kind: { commands: IMMUTABLE_PUBLISH } },
      },
    ] as const;
  });
  return new Map<unknown, object>([...objects, ...packages]);
}

const IMMUTABLE_PUBLISH = {
  pageInfo: { hasNextPage: false },
  nodes: [
    { __typename: 'PublishCommand' },
    {
      __typename: 'MoveCallCommand',
      function: { fullyQualifiedName: MAKE_IMMUTABLE },
      arguments: [{ cmd: 0 }],
    },
  ],
};

/** The vectors of the spec hold what the testnets answered to the check of the contract. */
function readRecorded(file: string): unknown {
  const { cases } = JSON.parse(readFileSync(new URL(file, VECTORS), 'utf8')) as {
    readonly cases: readonly { readonly chainRead: unknown }[];
  };
  const [first] = cases;
  if (first === undefined) throw new Error(`${file} has no cases`);
  return first.chainRead;
}
