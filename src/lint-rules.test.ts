import { fileURLToPath } from 'node:url';
import { ESLint } from 'eslint';
import { describe, expect, it } from 'vitest';

const CONTROLLER = 'apps/api/src/controllers/health.controller.ts';
const MONITOR = 'apps/monitor/src/core/chain-monitor.ts';
const MONITOR_OF_A_FAMILY = 'apps/monitor/src/adapters/solana/solana-adapter.ts';
const PAYMENT_DTO = 'apps/api/src/openapi/payments.dto.ts';

describe('the lint rules', () => {
  const eslint = new ESLint({ cwd: fileURLToPath(new URL('..', import.meta.url)) });

  async function listBrokenRules(file: string, code: string) {
    const [result] = await eslint.lintText(code, { filePath: file });
    return result?.messages
      .map(({ ruleId }) => ruleId ?? 'cannot be read')
      .filter((rule) => rule === 'cannot be read' || rule.startsWith('zkpay/'));
  }

  it.each([
    [
      'the api finds rows by their entity',
      'zkpay/rows-through-libs-db',
      CONTROLLER,
      `import { PaymentEntity } from '@app/db';
       export const list = (manager) => manager.find(PaymentEntity);`,
    ],
    [
      'the api opens a repository',
      'zkpay/rows-through-libs-db',
      CONTROLLER,
      `export const list = (dataSource) => dataSource.getRepository('payments').find();`,
    ],
    [
      'the api builds a query',
      'zkpay/rows-through-libs-db',
      CONTROLLER,
      `export const list = (manager) => manager.createQueryBuilder('payments', 'p').getMany();`,
    ],
    [
      'the api writes SQL',
      'zkpay/rows-through-libs-db',
      CONTROLLER,
      `export const list = (manager) => manager.query('SELECT * FROM payments');`,
    ],
    [
      'the api can reach a key',
      'zkpay/keys-only-in-the-worker',
      CONTROLLER,
      `import '@app/signing';`,
    ],
    [
      'the monitor can reach a key',
      'zkpay/keys-only-in-the-worker',
      MONITOR,
      `import '../../../libs/signing/src/kms.js';`,
    ],
    [
      'the api can reach a key once it runs',
      'zkpay/keys-only-in-the-worker',
      CONTROLLER,
      `export const signing = () => import('@app/signing');`,
    ],
    [
      'the api hands a key on',
      'zkpay/keys-only-in-the-worker',
      CONTROLLER,
      `export * from '@app/signing';`,
    ],
    [
      'the sweeper needs the relay',
      'zkpay/sweeper-and-relay-apart',
      'apps/sweeper/src/core/sweep-flow.ts',
      `import '@app/relay';`,
    ],
    [
      'the api imports a chain SDK',
      'zkpay/api-no-chain-sdks',
      CONTROLLER,
      `import 'viem/siwe';`,
    ],
    [
      'the monitor core imports a chain SDK',
      'zkpay/monitor-core-no-chain-sdks',
      MONITOR,
      `import 'viem';`,
    ],
    [
      'the monitor core imports an adapter directly',
      'zkpay/monitor-core-no-chain-sdks',
      MONITOR,
      `import '../adapters/registry.js';`,
    ],
    [
      'a monitor adapter imports the database',
      'zkpay/monitor-adapters-no-business-logic',
      MONITOR_OF_A_FAMILY,
      `import '@app/db';`,
    ],
    [
      'a monitor adapter imports BullMQ',
      'zkpay/monitor-adapters-no-business-logic',
      MONITOR_OF_A_FAMILY,
      `import 'bullmq';`,
    ],
    [
      'a monitor adapter imports core business logic',
      'zkpay/monitor-adapters-no-business-logic',
      MONITOR_OF_A_FAMILY,
      `import '../../core/watched-payments.js';`,
    ],
    [
      'the signing core imports a chain SDK',
      'zkpay/signing-core-no-chain-sdks',
      'libs/signing/src/signing-service.ts',
      `import 'viem';`,
    ],
    [
      'the signing core imports a family driver directly',
      'zkpay/signing-core-no-chain-sdks',
      'libs/signing/src/signing-service.ts',
      `import './families/eip155.js';`,
    ],
    [
      'the sweeper core imports a chain SDK',
      'zkpay/sweeper-core-no-chain-sdks',
      'apps/sweeper/src/core/sweep-engine.ts',
      `import 'viem';`,
    ],
    [
      'the sweeper core imports an adapter directly',
      'zkpay/sweeper-core-no-chain-sdks',
      'apps/sweeper/src/core/sweep-engine.ts',
      `import '../adapters/registry.js';`,
    ],
    [
      'a sweeper adapter imports the database',
      'zkpay/sweeper-adapters-no-business-logic',
      'apps/sweeper/src/adapters/evm/evm-adapter.ts',
      `import '@app/db';`,
    ],
    [
      'a sweeper adapter imports BullMQ',
      'zkpay/sweeper-adapters-no-business-logic',
      'apps/sweeper/src/adapters/evm/evm-adapter.ts',
      `import 'bullmq';`,
    ],
    [
      'a sweeper adapter imports core business logic',
      'zkpay/sweeper-adapters-no-business-logic',
      'apps/sweeper/src/adapters/evm/evm-adapter.ts',
      `import '../../core/sweep-engine.js';`,
    ],
    [
      'the relay imports a chain SDK',
      'zkpay/relay-no-chain-sdks',
      'apps/relay/src/core/courier.ts',
      `import 'viem';`,
    ],
    [
      'the relay needs the sweeper',
      'zkpay/sweeper-and-relay-apart',
      'apps/relay/src/core/relay.ts',
      `import '@app/sweeper';`,
    ],
    [
      'shared code imports the SDK of one chain',
      'zkpay/family-sdk-in-its-adapter',
      CONTROLLER,
      `import { eip155Adapter } from '@zkpay/chains/evm';
       export const { family } = eip155Adapter;`,
    ],
    [
      'shared code hand-rolls a Sui event BCS struct',
      'zkpay/no-hand-rolled-chain-primitives',
      MONITOR_OF_A_FAMILY,
      `export const event = bcs.struct('Swept', {});`,
    ],
    [
      'shared code hand-rolls an EVM event ABI string',
      'zkpay/no-hand-rolled-chain-primitives',
      MONITOR_OF_A_FAMILY,
      `export const sig = 'event Swept(address)';`,
    ],
    [
      'shared code hand-rolls a Solana sysvar address',
      'zkpay/no-hand-rolled-chain-primitives',
      MONITOR_OF_A_FAMILY,
      `export const rent = 'SysvarRent111111111111111111111111111111111';`,
    ],
    [
      'shared code hand-rolls an EIP-7702 delegation prefix',
      'zkpay/no-hand-rolled-chain-primitives',
      MONITOR_OF_A_FAMILY,
      `export const prefix = [239, 1, 0];`,
    ],
    [
      'shared code compares with a family',
      'zkpay/family-names-in-adapters',
      MONITOR,
      `export const isEvm = (family: string): boolean => family === 'eip155';`,
    ],
    [
      'shared code switches on a family',
      'zkpay/family-names-in-adapters',
      MONITOR,
      `export function heightOf(family: string): string {
         switch (family) {
           case 'solana':
             return 'slot';
           default:
             return 'block';
         }
       }`,
    ],
    [
      'shared code looks at the prefix of a network',
      'zkpay/family-names-in-adapters',
      MONITOR,
      `export const isEvm = (network: string): boolean => network.startsWith('eip155:');`,
    ],
    [
      'shared code looks for a token standard',
      'zkpay/family-names-in-adapters',
      MONITOR,
      `export const isErc20 = (asset: string): boolean => asset.includes('/erc20:');`,
    ],
    [
      'a network is written down',
      'zkpay/networks-from-the-registry',
      MONITOR_OF_A_FAMILY,
      `export const DEVNET = 'solana:EtWTRABZaYq6iMfeYKouRu166VU2xqa1';`,
    ],
    [
      'the names of networks are imported',
      'zkpay/networks-from-the-registry',
      MONITOR,
      `import { NETWORKS } from '@zkpay/registry';
       export const network = NETWORKS.BASE;`,
    ],
    [
      'a method is called that Solana nodes drop',
      'zkpay/no-solana-account-scan',
      MONITOR_OF_A_FAMILY,
      `export const METHOD = 'getProgramAccounts';`,
    ],
    [
      'another method is called that Solana nodes drop',
      'zkpay/no-solana-account-scan',
      MONITOR_OF_A_FAMILY,
      `export const METHOD = 'getTokenAccountsByOwner';`,
    ],
    [
      'Sui is read over JSON-RPC',
      'zkpay/sui-over-grpc',
      'apps/monitor/src/adapters/sui/sui-adapter.ts',
      `import '@mysten/sui/jsonRpc';`,
    ],
    [
      'a library looks at the environment',
      'zkpay/environment-in-the-entry-points',
      'libs/http/src/probes.ts',
      `export const isProduction = process.env['NODE_ENV'] === 'production';`,
    ],
    [
      'a process looks at the environment by default',
      'zkpay/environment-in-the-entry-points',
      MONITOR,
      `export const start = (env = process.env) => env;`,
    ],
    [
      'an EVM chain is read with ethers',
      'zkpay/viem-only',
      MONITOR,
      `import 'ethers/providers';`,
    ],
    [
      'a sign-in is checked with siwe',
      'zkpay/viem-only',
      'libs/domain/src/families/eip155.ts',
      `import 'siwe';`,
    ],
  ])('refuse code in which %s (%s)', async (_breach, rule, file, code) => {
    expect(await listBrokenRules(file, code)).toEqual([rule]);
  });

  it.each([
    [
      'a sign-in is checked with viem',
      'libs/domain/src/families/eip155.ts',
      `import 'viem/siwe';`,
    ],
    [
      'the reference of the api shows a network',
      PAYMENT_DTO,
      `export const EXAMPLE = 'eip155:84532';`,
    ],
    [
      'shared code creates ids with the SDK',
      MONITOR,
      `import '@zkpay/sdk';
       import '@zkpay/sdk/mint';`,
    ],
    [
      'the api reads rows with a function that takes a scope',
      CONTROLLER,
      `import { listOwnerPayments, type PaymentEntity } from '@app/db';
       export const list = (manager, scope, page): Promise<{ rows: PaymentEntity[] }> =>
         listOwnerPayments(manager, scope, {}, page);`,
    ],
    [
      'the api only needs the type of a row',
      CONTROLLER,
      `import type { PaymentEntity } from '@app/db';
       export const idOf = ({ digest }: PaymentEntity) => digest;`,
    ],
    [
      'the adapter of a family imports its SDK and compares with its name',
      'libs/domain/src/families/eip155.ts',
      `import { eip155Adapter } from '@zkpay/chains/evm';
       export const isOurs = eip155Adapter.family === 'eip155';`,
    ],
    [
      'the first file of a process hands the environment on',
      'src/main.ts',
      `export const start = (run) => run(process.env);`,
    ],
    [
      'a module reads the environment that it was given',
      MONITOR,
      `export const urlOf = (options) => options.env['DATABASE_URL'];`,
    ],
    [
      'a database script reads the environment',
      'libs/db/src/revert-migration.ts',
      `export const url = process.env['DATABASE_URL'];`,
    ],
    [
      'shared code compares two networks',
      MONITOR,
      `export const isSame = (left: string, right: string): boolean => left === right;`,
    ],
    [
      'a sweeper adapter imports its chain SDK and the pure adapter contract',
      'apps/sweeper/src/adapters/evm/evm-adapter.ts',
      `import 'viem';
       import type { TxAdapter } from '../../core/adapter.js';
       export type Check = TxAdapter;`,
    ],
    [
      'a monitor adapter imports its chain SDK and the pure adapter contract',
      'apps/monitor/src/adapters/evm/evm-scanner.ts',
      `import 'viem';
       import type { BlockScanner } from '../../core/adapter.js';
       export type Check = BlockScanner;`,
    ],
    [
      'the signing service imports the pure family driver contract',
      'libs/signing/src/signing-service.ts',
      `import type { SigningFamilyDriver } from './families/contract.js';
       export type Check = SigningFamilyDriver;`,
    ],
  ])('let in code in which %s', async (_use, file, code) => {
    expect(await listBrokenRules(file, code)).toEqual([]);
  });
});
