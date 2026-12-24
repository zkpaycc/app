/** Finds real native coin transfers with requests of its own, so the monitor is not checked by itself. */

export interface PublicTransfer {
  readonly txHash: string;
  readonly height: bigint;
  readonly to: string;
  readonly amount: bigint;
}

const BLOCKS_TO_SEARCH = 20n;
const SUI_PAGES_TO_SEARCH = 20;

interface EvmBlock {
  readonly transactions: readonly {
    readonly hash: string;
    readonly from: string;
    readonly to: string | null;
    readonly value: string;
  }[];
}

interface SolanaBlock {
  readonly transactions: readonly {
    readonly transaction: {
      readonly signatures: readonly string[];
      readonly message: { readonly accountKeys: readonly { readonly pubkey: string }[] };
    };
    readonly meta: {
      readonly err: unknown;
      readonly preBalances: readonly number[];
      readonly postBalances: readonly number[];
    };
  }[];
}

interface SuiPage {
  readonly transactions: {
    readonly pageInfo: { readonly startCursor: string };
    readonly nodes: readonly {
      readonly digest: string;
      readonly effects: {
        readonly status: string;
        readonly checkpoint: { readonly sequenceNumber: number };
        readonly balanceChanges: {
          readonly nodes: readonly {
            readonly amount: string;
            readonly coinType: { readonly repr: string };
            readonly owner: { readonly address: string } | null;
          }[];
        };
      };
    }[];
  };
}

async function post<T>(url: string, body: object): Promise<T> {
  const response = await fetch(url, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify(body),
  });
  if (!response.ok) throw new Error(`HTTP ${String(response.status)}`);
  return (await response.json()) as T;
}

async function call<T>(url: string, method: string, params: readonly unknown[]): Promise<T> {
  const { result } = await post<{ result: T }>(url, { jsonrpc: '2.0', id: 1, method, params });
  return result;
}

async function readEvm(url: string, height: bigint): Promise<PublicTransfer | undefined> {
  const block = await call<EvmBlock>(url, 'eth_getBlockByNumber', [
    `0x${height.toString(16)}`,
    true,
  ]);
  for (const { hash, from, to, value } of block.transactions) {
    const isPayment = to !== null && to !== from && BigInt(value) > 0n;
    if (!isPayment) continue;
    const receipt = await call<{ status: string }>(url, 'eth_getTransactionReceipt', [hash]);
    if (receipt.status === '0x1') return { txHash: hash, height, to, amount: BigInt(value) };
  }
  return undefined;
}

async function readSolana(url: string, height: bigint): Promise<PublicTransfer | undefined> {
  const options = {
    commitment: 'finalized',
    encoding: 'jsonParsed',
    maxSupportedTransactionVersion: 1,
    rewards: false,
  };
  const block = await call<SolanaBlock | undefined>(url, 'getBlock', [Number(height), options]);
  for (const { transaction, meta } of block?.transactions ?? []) {
    if (meta.err !== null) continue;
    const gained = meta.postBalances.map((balance, i) => balance - (meta.preBalances[i] ?? 0));
    const index = gained.findIndex((amount) => amount > 0);
    const to = transaction.message.accountKeys[index]?.pubkey;
    const [txHash] = transaction.signatures;
    if (to === undefined || txHash === undefined) continue;
    return { txHash, height, to, amount: BigInt(gained[index] ?? 0) };
  }
  return undefined;
}

async function findSui(url: string, finalHeight: bigint): Promise<PublicTransfer | undefined> {
  let before = '';
  for (let page = 0; page < SUI_PAGES_TO_SEARCH; page += 1) {
    const query = `{ transactions(last: 50${before}, filter: {
      beforeCheckpoint: ${(finalHeight + 1n).toString(10)}, kind: PROGRAMMABLE_TX
    }) { pageInfo { startCursor } nodes { digest effects { status checkpoint { sequenceNumber }
      balanceChanges { nodes { amount coinType { repr } owner { address } } } } } } }`;
    const { data } = await post<{ data: SuiPage }>(url, { query });
    const { nodes, pageInfo } = data.transactions;
    for (const { digest, effects } of nodes.toReversed()) {
      if (effects.status !== 'SUCCESS') continue;
      const gain = effects.balanceChanges.nodes.find(
        ({ amount, coinType, owner }) =>
          BigInt(amount) > 0n && coinType.repr.endsWith('::sui::SUI') && owner !== null,
      );
      if (gain?.owner == null) continue;
      return {
        txHash: digest,
        height: BigInt(effects.checkpoint.sequenceNumber),
        to: gain.owner.address,
        amount: BigInt(gain.amount),
      };
    }
    before = `, before: ${JSON.stringify(pageInfo.startCursor)}`;
  }
  return undefined;
}

function searchBlocks(read: typeof readEvm): typeof findSui {
  return async (url, finalHeight) => {
    for (let height = finalHeight; height > finalHeight - BLOCKS_TO_SEARCH; height -= 1n) {
      const transfer = await read(url, height);
      if (transfer !== undefined) return transfer;
    }
    return undefined;
  };
}

const FINDERS: Readonly<Record<string, typeof findSui>> = {
  eip155: searchBlocks(readEvm),
  solana: searchBlocks(readSolana),
  sui: findSui,
};

/** A recent transfer at or below `finalHeight`. */
export async function findTransfer(
  family: string,
  url: string,
  finalHeight: bigint,
): Promise<PublicTransfer> {
  const transfer = await FINDERS[family]?.(url, finalHeight);
  if (transfer === undefined) throw new Error(`No recent transfer found on ${family}`);
  return transfer;
}
