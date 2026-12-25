import { fileURLToPath } from 'node:url';
import { ESLint } from 'eslint';
import { describe, expect, it } from 'vitest';

const CONTROLLER = 'apps/api/src/controllers/health.controller.ts';
const MONITOR = 'apps/monitor/src/chain-monitor.ts';
const MONITOR_OF_A_FAMILY = 'apps/monitor/src/families/solana.ts';
const OUR_RULES = /^(families\/|no-restricted-)/;

describe('the lint rules', () => {
  const eslint = new ESLint({ cwd: fileURLToPath(new URL('..', import.meta.url)) });

  async function listBrokenRules(file: string, code: string) {
    const [result] = await eslint.lintText(code, { filePath: file });
    return result?.messages
      .map(({ ruleId }) => ruleId ?? 'cannot be read')
      .filter((rule) => rule === 'cannot be read' || OUR_RULES.test(rule));
  }

  it.each([
    [
      'the api finds rows by their entity',
      'no-restricted-syntax',
      CONTROLLER,
      `import { PaymentEntity } from '@app/db';
       export const list = (manager) => manager.find(PaymentEntity);`,
    ],
    [
      'the api opens a repository',
      'no-restricted-syntax',
      CONTROLLER,
      `export const list = (dataSource) => dataSource.getRepository('payments').find();`,
    ],
    [
      'the api builds a query',
      'no-restricted-syntax',
      CONTROLLER,
      `export const list = (manager) => manager.createQueryBuilder('payments', 'p').getMany();`,
    ],
    [
      'the api writes SQL',
      'no-restricted-syntax',
      CONTROLLER,
      `export const list = (manager) => manager.query('SELECT * FROM payments');`,
    ],
    [
      'the api can reach a key',
      'no-restricted-imports',
      CONTROLLER,
      `import '@app/signing';`,
    ],
    [
      'the monitor can reach a key',
      'no-restricted-imports',
      MONITOR,
      `import '../../../libs/signing/src/kms.js';`,
    ],
    [
      'the sweeper needs the relay',
      'no-restricted-imports',
      'apps/sweeper/src/network-sweeper.ts',
      `import '@app/relay';`,
    ],
    [
      'the relay needs the sweeper',
      'no-restricted-imports',
      'apps/relay/src/relay.ts',
      `import '@app/sweeper';`,
    ],
    [
      'shared code imports the SDK of one chain',
      'families/no-family-sdk-import',
      CONTROLLER,
      `import { eip155Adapter } from '@zkpay/sdk/evm';
       export const { family } = eip155Adapter;`,
    ],
    [
      'shared code compares with a family',
      'families/no-family-branching',
      MONITOR,
      `export const isEvm = (family: string): boolean => family === 'eip155';`,
    ],
    [
      'shared code switches on a family',
      'families/no-family-branching',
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
      'families/no-family-branching',
      MONITOR,
      `export const isEvm = (network: string): boolean => network.startsWith('eip155:');`,
    ],
    [
      'shared code looks for a token standard',
      'families/no-family-branching',
      MONITOR,
      `export const isErc20 = (asset: string): boolean => asset.includes('/erc20:');`,
    ],
    [
      'a network is written down',
      'families/no-hardcoded-network',
      MONITOR_OF_A_FAMILY,
      `export const DEVNET = 'solana:EtWTRABZaYq6iMfeYKouRu166VU2xqa1';`,
    ],
    [
      'the names of networks are imported',
      'families/no-hardcoded-network',
      MONITOR,
      `import { NETWORKS } from '@zkpay/registry';
       export const network = NETWORKS.BASE;`,
    ],
    [
      'a method is called that Solana nodes drop',
      'no-restricted-syntax',
      MONITOR_OF_A_FAMILY,
      `export const METHOD = 'getProgramAccounts';`,
    ],
    [
      'Sui is read over JSON-RPC',
      'no-restricted-imports',
      'apps/monitor/src/families/sui.ts',
      `import '@mysten/sui/jsonRpc';`,
    ],
  ])('refuse code in which %s (%s)', async (_breach, rule, file, code) => {
    expect(await listBrokenRules(file, code)).toContain(rule);
  });

  it.each([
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
      `import { eip155Adapter } from '@zkpay/sdk/evm';
       export const isOurs = eip155Adapter.family === 'eip155';`,
    ],
    [
      'shared code compares two networks',
      MONITOR,
      `export const isSame = (left: string, right: string): boolean => left === right;`,
    ],
  ])('let in code in which %s', async (_use, file, code) => {
    expect(await listBrokenRules(file, code)).toEqual([]);
  });
});
