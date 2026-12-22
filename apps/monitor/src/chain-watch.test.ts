import { RegistryProvider, RpcProviderPool } from '@app/chain';
import { createLogger } from '@app/domain';
import { describe, expect, it } from 'vitest';
import { ChainWatchRunner, probeEvmChainCapabilities } from './chain-watch.js';

const NICKS_PROXY_RUNTIME =
  '0x7fffffffffffffffffffffffffffffffffffffffffffffffffffffffffffffffe03601600081602082378035828234f58015156039578182fd5b8082525050506014600cf3';

function makeMockEvmPool(handlers: {
  readonly headHex: string;
  readonly nickCode: string;
  readonly estimateGasHex: string;
  readonly headLogs: readonly unknown[];
  readonly beforeActivationLogs?: readonly unknown[];
  readonly atActivationLogs?: readonly unknown[];
}): RpcProviderPool {
  return new RpcProviderPool({
    network: 'eip155:8453',
    jitterMs: 0,
    providers: [
      {
        name: 'mock',
        url: 'https://mock.example.com',
        capabilities: { trace: false, archive: true, maxLogRange: 1000, maxOrList: 100 },
      },
    ],
    fetchFn: (_input, init) => {
      const req = JSON.parse(typeof init?.body === 'string' ? init.body : '{}') as {
        id: number;
        method: string;
        params: unknown[];
      };
      let result: unknown = null;
      if (req.method === 'eth_blockNumber') {
        result = handlers.headHex;
      } else if (req.method === 'eth_getCode') {
        result = handlers.nickCode;
      } else if (req.method === 'eth_estimateGas') {
        result = handlers.estimateGasHex;
      } else if (req.method === 'eth_getLogs') {
        const filter = req.params[0] as { fromBlock?: string; toBlock?: string } | undefined;
        if (filter?.fromBlock === filter?.toBlock && filter?.fromBlock !== undefined) {
          const blk = Number.parseInt(filter.fromBlock, 16);
          result =
            blk === 11_856_337
              ? (handlers.atActivationLogs ?? [{ logIndex: '0x0' }])
              : (handlers.beforeActivationLogs ?? []);
        } else {
          result = handlers.headLogs;
        }
      }
      return Promise.resolve(
        new Response(JSON.stringify({ jsonrpc: '2.0', id: req.id, result }), { status: 200 }),
      );
    },
  });
}

describe('apps/monitor chain-watch EVM capability probes (OPS-08)', () => {
  const registry = new RegistryProvider({ nodeEnv: 'test' }).client;

  it('passes when observed nickProxy, eip8037Rules, and eip7708Logs match the registry', async () => {
    const pool = makeMockEvmPool({
      headHex: '0x1000',
      nickCode: NICKS_PROXY_RUNTIME,
      estimateGasHex: '0x5208', // 21,000 gas (pre-EIP-8037)
      headLogs: [],
    });

    const report = await probeEvmChainCapabilities('eip155:8453', pool, registry);
    expect(report.ok).toBe(true);
    expect(report.discrepancies).toEqual([]);
    expect(report.observed['nickProxy']).toBe('present');
    expect(report.observed['eip8037Rules']).toBe(false);
  });

  it('passes on Sepolia with EIP-8037 >=180k gas and EIP-7708 activation block confirmed', async () => {
    const pool = makeMockEvmPool({
      headHex: `0x${(12_000_000).toString(16)}`,
      nickCode: NICKS_PROXY_RUNTIME,
      estimateGasHex: `0x${(204_600).toString(16)}`,
      headLogs: [{ logIndex: '0x0' }],
      beforeActivationLogs: [],
      atActivationLogs: [{ logIndex: '0x0' }],
    });

    const report = await probeEvmChainCapabilities('eip155:11155111', pool, registry);
    expect(report.ok).toBe(true);
    expect(report.discrepancies).toEqual([]);
    expect(report.observed['eip8037Rules']).toBe(true);
    expect(report.observed['eip7708ActivationConfirmed']).toBe(true);
  });

  it('flags mismatches and emits chain_watch_mismatch error log when chain flags drift from registry', async () => {
    const pool = makeMockEvmPool({
      headHex: '0x1000',
      nickCode: '0x',
      estimateGasHex: `0x${(204_600).toString(16)}`, // EIP-8037 suddenly active on Base
      headLogs: [{ logIndex: '0x0' }], // EIP-7708 suddenly active while registry has null
    });

    const logs: string[] = [];
    const runner = new ChainWatchRunner({
      targets: [{ network: 'eip155:8453', family: 'eip155', pool }],
      registry,
      logger: createLogger('chain-watch', { sink: (line) => logs.push(line) }),
    });

    const reports = await runner.runOnce();
    expect(reports).toHaveLength(1);
    expect(reports[0]?.ok).toBe(false);
    expect(reports[0]?.discrepancies.join('\n')).toContain('nickProxy mismatch');
    expect(reports[0]?.discrepancies.join('\n')).toContain('eip8037Rules mismatch');
    expect(reports[0]?.discrepancies.join('\n')).toContain('eip7708Logs mismatch');

    expect(logs).toHaveLength(1);
    const parsed = JSON.parse(logs[0] ?? '{}') as { severity: string; message: string };
    expect(parsed.severity).toBe('ERROR');
    expect(parsed.message).toBe('chain_watch_mismatch');
  });
});
