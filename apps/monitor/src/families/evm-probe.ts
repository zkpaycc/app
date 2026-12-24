import type { RpcProviderPool } from '@app/chain';
import type { RegistryClient } from '@zkpay/registry';
import { EIP7708_SYSTEM_ADDRESS, ERC20_TRANSFER_TOPIC } from './evm-logs.js';

const NICKS_PROXY_ADDRESS = '0x4e59b44847b379578588920cA78FbF26c0B4956C';
const NICKS_PROXY_RUNTIME =
  '0x7fffffffffffffffffffffffffffffffffffffffffffffffffffffffffffffffe03601600081602082378035828234f58015156039578182fd5b8082525050506014600cf3';
const FRESH_PROBE_TARGET = '0x7a6b70617970726f626566726573683030303031';
const DEAD_SENDER = '0x000000000000000000000000000000000000dEaD';
const EIP8037_NEW_ACCOUNT_GAS_THRESHOLD = 180_000;

export interface ChainWatchProbeReport {
  readonly network: string;
  readonly family: string;
  readonly ok: boolean;
  readonly observed: Readonly<Record<string, unknown>>;
  readonly expected: Readonly<Record<string, unknown>>;
  readonly discrepancies: readonly string[];
}

export async function probeEvmChainCapabilities(
  network: string,
  pool: RpcProviderPool,
  registry: RegistryClient,
): Promise<ChainWatchProbeReport> {
  const net = registry.getNetwork(network);
  const expectedCaps = (net?.capabilities ?? {}) as Readonly<Record<string, unknown>>;

  const [{ value: headHex }, { value: nickCodeRaw }] = await Promise.all([
    pool.jsonRpc<string>('eth_blockNumber', [], { methodClass: 'head' }),
    pool.jsonRpc<string>('eth_getCode', [NICKS_PROXY_ADDRESS, 'latest'], { methodClass: 'block' }),
  ]);

  const headHeight = Number.parseInt(headHex, 16);
  const nickCode = nickCodeRaw.toLowerCase();

  let estimateGas: number | undefined;
  for (const params of [
    [{ from: DEAD_SENDER, to: FRESH_PROBE_TARGET, value: '0x1' }],
    [{ to: FRESH_PROBE_TARGET, value: '0x0' }],
  ] as const) {
    try {
      const { value: estHex } = await pool.jsonRpc<string>('eth_estimateGas', params, {
        methodClass: 'block',
      });
      estimateGas = Number.parseInt(estHex, 16);
      break;
    } catch {
      continue;
    }
  }
  if (estimateGas === undefined || estimateGas === 21_000) {
    try {
      const { value: estHex } = await pool.jsonRpc<string>(
        'eth_estimateGas',
        [
          { from: DEAD_SENDER, to: FRESH_PROBE_TARGET, value: '0x1' },
          'latest',
          { [DEAD_SENDER]: { balance: '0xde0b6b3a7640000' } },
        ],
        { methodClass: 'block' },
      );
      estimateGas = Number.parseInt(estHex, 16);
    } catch {
      // State overrides are optional on some RPC endpoints
    }
  }

  const effectiveEstimateGas = estimateGas ?? 21_000;
  const eip8037Rules = effectiveEstimateGas >= EIP8037_NEW_ACCOUNT_GAS_THRESHOLD;
  const nickProxy: 'present' | 'installable' | 'blocked' =
    nickCode === NICKS_PROXY_RUNTIME
      ? 'present'
      : eip8037Rules
        ? 'blocked'
        : 'installable';

  let eip7708HeadLogCount: number;
  try {
    const fromHex = `0x${Math.max(0, headHeight - 2).toString(16)}`;
    const { value: logs } = await pool.jsonRpc<unknown[]>(
      'eth_getLogs',
      [
        {
          address: EIP7708_SYSTEM_ADDRESS,
          topics: [ERC20_TRANSFER_TOPIC],
          fromBlock: fromHex,
          toBlock: headHex,
        },
      ],
      { methodClass: 'block' },
    );
    eip7708HeadLogCount = Array.isArray(logs) ? logs.length : 0;
  } catch {
    eip7708HeadLogCount = 0;
  }

  const expectedNickProxy = expectedCaps['nickProxy'];
  const expectedEip8037 = expectedCaps['eip8037Rules'];
  const expectedEip7708 = expectedCaps['eip7708Logs'];

  let eip7708ActivationConfirmed: boolean | undefined;
  if (typeof expectedEip7708 === 'number' && headHeight >= expectedEip7708) {
    try {
      const beforeHex = `0x${Math.max(0, expectedEip7708 - 1).toString(16)}`;
      const atHex = `0x${expectedEip7708.toString(16)}`;
      const [{ value: beforeLogs }, { value: atLogs }] = await Promise.all([
        pool.jsonRpc<unknown[]>(
          'eth_getLogs',
          [
            {
              address: EIP7708_SYSTEM_ADDRESS,
              topics: [ERC20_TRANSFER_TOPIC],
              fromBlock: beforeHex,
              toBlock: beforeHex,
            },
          ],
          { methodClass: 'block' },
        ),
        pool.jsonRpc<unknown[]>(
          'eth_getLogs',
          [
            {
              address: EIP7708_SYSTEM_ADDRESS,
              topics: [ERC20_TRANSFER_TOPIC],
              fromBlock: atHex,
              toBlock: atHex,
            },
          ],
          { methodClass: 'block' },
        ),
      ]);
      eip7708ActivationConfirmed =
        Array.isArray(beforeLogs) &&
        beforeLogs.length === 0 &&
        Array.isArray(atLogs) &&
        atLogs.length > 0;
    } catch {
      eip7708ActivationConfirmed = undefined;
    }
  }

  const discrepancies: string[] = [];
  if (typeof expectedNickProxy === 'string' && expectedNickProxy !== nickProxy) {
    discrepancies.push(`nickProxy mismatch: registry=${expectedNickProxy}, observed=${nickProxy}`);
  }
  if (typeof expectedEip8037 === 'boolean' && expectedEip8037 !== eip8037Rules) {
    discrepancies.push(
      `eip8037Rules mismatch: registry=${String(expectedEip8037)}, observed=${String(eip8037Rules)} (estimateGas=${String(effectiveEstimateGas)})`,
    );
  }
  if (expectedEip7708 === null && eip7708HeadLogCount > 0) {
    discrepancies.push(
      `eip7708Logs mismatch: registry=null, observed ${String(eip7708HeadLogCount)} system Transfer logs at head`,
    );
  }
  if (eip7708ActivationConfirmed === false) {
    discrepancies.push(
      `eip7708Logs activation block ${String(expectedEip7708)} failed verification`,
    );
  }

  return {
    network,
    family: 'eip155',
    ok: discrepancies.length === 0,
    observed: {
      headHeight,
      nickProxy,
      freshSendEstimateGas: effectiveEstimateGas,
      eip8037Rules,
      eip7708HeadLogCount,
      ...(eip7708ActivationConfirmed !== undefined ? { eip7708ActivationConfirmed } : {}),
    },
    expected: {
      nickProxy: expectedNickProxy ?? null,
      eip8037Rules: expectedEip8037 ?? null,
      eip7708Logs: expectedEip7708 ?? null,
    },
    discrepancies,
  };
}
