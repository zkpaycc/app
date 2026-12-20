import js from '@eslint/js';
import { defineConfig } from 'eslint/config';
import tseslint from 'typescript-eslint';

export default defineConfig(
  {
    ignores: [
      '**/dist/**',
      '**/node_modules/**',
      '**/coverage/**',
      '.nx/**',
      'apps/api/openapi.json',
    ],
  },
  js.configs.recommended,
  ...tseslint.configs.strictTypeChecked,
  {
    languageOptions: {
      parserOptions: {
        projectService: {
          allowDefaultProject: ['eslint.config.mjs', 'vitest.config.ts', 'tools/*.ts'],
        },
        tsconfigRootDir: import.meta.dirname,
      },
    },
    rules: {
      '@typescript-eslint/no-explicit-any': 'error',
      '@typescript-eslint/no-unused-vars': [
        'error',
        { argsIgnorePattern: '^_', varsIgnorePattern: '^_' },
      ],
      '@typescript-eslint/ban-ts-comment': [
        'error',
        {
          'ts-expect-error': 'allow-with-description',
          'ts-ignore': true,
          'ts-nocheck': true,
          'ts-check': false,
          minimumDescriptionLength: 10,
        },
      ],
      '@typescript-eslint/no-extraneous-class': 'off',
      '@typescript-eslint/no-unsafe-class-instance-assignment': 'off',
      'no-restricted-imports': [
        'error',
        {
          paths: [
            { name: 'ethers', message: 'ethers is forbidden everywhere (D-93); use viem.' },
            { name: 'siwe', message: 'siwe is retired v1 code (D-168); use viem/siwe.' },
            { name: 'sqlite3', message: 'sqlite3 is retired v1 code (D-105); test on Postgres 18.' },
          ],
        },
      ],
      'no-restricted-syntax': [
        'error',
        {
          selector: "Literal[value='getTokenAccountsByOwner']",
          message: 'getTokenAccountsByOwner is deprecated in Agave 4.5 (D-89).',
        },
      ],
    },
  },
  {
    files: ['**/*.test.ts'],
    languageOptions: {
      parserOptions: {
        projectService: false,
        project: ['./tsconfig.test.json'],
        tsconfigRootDir: import.meta.dirname,
      },
    },
  },
  // Strict D-167 / API-01 boundary: api and monitor NEVER import @app/signing (zero Cloud KMS IAM)
  {
    files: ['apps/api/**/*.ts', 'apps/monitor/**/*.ts'],
    rules: {
      'no-restricted-imports': [
        'error',
        {
          paths: [
            { name: 'ethers', message: 'ethers is forbidden everywhere (D-93); use viem.' },
            { name: 'siwe', message: 'siwe is retired v1 code (D-168); use viem/siwe.' },
            { name: 'sqlite3', message: 'sqlite3 is retired v1 code (D-105); test on Postgres 18.' },
            {
              name: '@app/signing',
              message:
                'D-167 / API-01 boundary violation: apps/api and apps/monitor hold zero Cloud KMS IAM permissions and must never import @app/signing.',
            },
          ],
          patterns: [
            {
              group: ['**/libs/signing/**'],
              message:
                'D-167 / API-01 boundary violation: apps/api and apps/monitor must never import libs/signing.',
            },
          ],
        },
      ],
    },
  },
  // AUTH-03: forbid raw TypeORM list queries on owner-scoped repositories outside libs/db/src/owner/
  {
    files: ['apps/**/*.ts'],
    ignores: ['**/*.test.ts', '**/*.spec.ts'],
    rules: {
      'no-restricted-syntax': [
        'error',
        {
          selector: "Literal[value='getTokenAccountsByOwner']",
          message: 'getTokenAccountsByOwner is deprecated in Agave 4.5 (D-89).',
        },
        {
          selector:
            "CallExpression[callee.property.name='createQueryBuilder'][callee.object.name=/^(paymentsRepo|ordersRepo|deliveriesRepo|endpointsRepo|destinationsRepo|apiKeysRepo|walletsRepo)$/]",
          message:
            'AUTH-03: Owner-scoped queries must go through libs/db/src/owner/ helpers taking an OwnerScope.',
        },
      ],
    },
  },
);
