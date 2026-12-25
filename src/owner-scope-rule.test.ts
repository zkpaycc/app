import { fileURLToPath } from 'node:url';
import { ESLint } from 'eslint';
import { describe, expect, it } from 'vitest';

describe('the lint rule for the rows of merchants', () => {
  const eslint = new ESLint({ cwd: fileURLToPath(new URL('..', import.meta.url)) });

  const isRefused = async (code: string, file = 'apps/api/src/controllers/health.controller.ts') => {
    const [result] = await eslint.lintText(code, { filePath: file });
    return result?.messages.some(({ ruleId }) => ruleId === 'no-restricted-syntax');
  };

  it.each([
    [
      'finds rows by their entity',
      `import { PaymentEntity } from '@app/db';
       export const list = (manager) => manager.find(PaymentEntity);`,
    ],
    [
      'opens a repository',
      `export const list = (dataSource) => dataSource.getRepository('payments').find();`,
    ],
    [
      'builds a query',
      `export const list = (manager) => manager.createQueryBuilder('payments', 'p').getMany();`,
    ],
    ['writes SQL', `export const list = (manager) => manager.query('SELECT * FROM payments');`],
  ])('refuses code of the api that %s', async (_name, code) => {
    expect(await isRefused(code)).toBe(true);
  });

  it.each([
    [
      'uses a function that takes a scope',
      `import { listOwnerPayments, type PaymentEntity } from '@app/db';
       export const list = (manager, scope, page): Promise<{ rows: PaymentEntity[] }> =>
         listOwnerPayments(manager, scope, {}, page);`,
    ],
    [
      'only needs the type of a row',
      `import type { PaymentEntity } from '@app/db';
       export const idOf = ({ digest }: PaymentEntity) => digest;`,
    ],
  ])('lets in code that %s', async (_name, code) => {
    expect(await isRefused(code)).toBe(false);
  });
});
