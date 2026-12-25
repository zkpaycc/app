import js from '@eslint/js';
import { defineConfig } from 'eslint/config';
import tseslint from 'typescript-eslint';

const FAMILY_NAMES = new Set([
  'eip155',
  'solana',
  'sui',
  'tron',
  'tvm',
  'near',
  'aptos',
  'starknet',
  'stellar',
  'cosmwasm',
]);

const CHAIN_NEUTRAL_SDK_ENTRIES = new Set(['@zkpay/sdk', '@zkpay/sdk/mint']);

const FAMILY_PREFIX_OR_TOKEN_RE =
  /^(?:eip155|solana|sui|tron|tvm|near):|\/(?:erc20|trc20|trc10|jetton|nep141|token-2022|slip44:(?:60|195|501|607|784|397)):?/i;

const HARDCODED_NETWORK_RE =
  /^(?:eip155:[0-9]+|solana:[1-9A-HJ-NP-Za-km-z]{32}|sui:(?:mainnet|testnet|devnet)|tron:[0-9]+|tvm:-?[0-9]+|near:(?:mainnet|testnet))(?:$|[:/])/;

const FAMILY_ADAPTER_IGNORES = [
  'libs/*/src/families/**/*.ts',
  'apps/*/src/families/**/*.ts',
  'apps/*/src/executors/**/*.ts',
  '**/*.test.ts',
  '**/*.spec.ts',
];

const RETIRED_PACKAGES = [
  { name: 'ethers', message: 'ethers is forbidden everywhere (D-93); use viem.' },
  { name: 'siwe', message: 'siwe is retired v1 code (D-168); use viem/siwe.' },
  { name: 'sqlite3', message: 'sqlite3 is retired v1 code (D-105); test on Postgres 18.' },
  {
    name: '@mysten/sui/jsonRpc',
    message: 'Sui JSON-RPC is deprecated/removed; use @mysten/sui/grpc (D-91).',
  },
];

function forbidImport(files, name, message) {
  return {
    files,
    ignores: ['**/*.test.ts'],
    rules: {
      'no-restricted-imports': ['error', { paths: [...RETIRED_PACKAGES, { name, message }] }],
    },
  };
}

const familiesPlugin = {
  rules: {
    'no-family-sdk-import': {
      meta: {
        type: 'problem',
        schema: [],
        messages: {
          forbidden:
            'Core code must not import "{{source}}" directly. Move family-specific logic into a family adapter under families/ or executors/ and access it through the family registry.',
        },
      },
      create(context) {
        return {
          ImportDeclaration(node) {
            const source = node.source?.value;
            if (
              typeof source === 'string' &&
              source.startsWith('@zkpay/sdk') &&
              !CHAIN_NEUTRAL_SDK_ENTRIES.has(source)
            ) {
              context.report({ node, messageId: 'forbidden', data: { source } });
            }
          },
        };
      },
    },

    'no-family-branching': {
      meta: {
        type: 'problem',
        schema: [],
        messages: {
          forbidden:
            'Core code must not branch on family or token-standard literal "{{literal}}". Express this capability on BackendFamilySpec, ChainFamilyDriver, MonitorFamilyFactory, SigningFamilyDriver, or SweeperFamilyFactory.',
        },
      },
      create(context) {
        const checkFamilyLiteral = (node) => {
          if (node?.type === 'Literal' && typeof node.value === 'string' && FAMILY_NAMES.has(node.value)) {
            context.report({ node, messageId: 'forbidden', data: { literal: node.value } });
          }
        };

        return {
          BinaryExpression(node) {
            if (node.operator === '===' || node.operator === '!==' || node.operator === '==' || node.operator === '!=') {
              checkFamilyLiteral(node.left);
              checkFamilyLiteral(node.right);
            }
          },
          SwitchCase(node) {
            checkFamilyLiteral(node.test);
          },
          CallExpression(node) {
            const prop = node.callee?.type === 'MemberExpression' ? node.callee.property : null;
            const methodName = prop?.type === 'Identifier' ? prop.name : null;
            if (methodName === 'startsWith' || methodName === 'includes') {
              const firstArg = node.arguments?.[0];
              if (
                firstArg?.type === 'Literal' &&
                typeof firstArg.value === 'string' &&
                FAMILY_PREFIX_OR_TOKEN_RE.test(firstArg.value)
              ) {
                context.report({
                  node: firstArg,
                  messageId: 'forbidden',
                  data: { literal: firstArg.value },
                });
              }
            }
          },
        };
      },
    },

    'no-hardcoded-network': {
      meta: {
        type: 'problem',
        schema: [],
        messages: {
          forbiddenImport:
            'Production code must not import NETWORKS from @zkpay/registry. Resolve networks dynamically from RegistryClient and ENABLED_NETWORKS so adding a chain requires config only.',
          forbiddenLiteral:
            'Production code must not hardcode network "{{value}}". Resolve networks dynamically from RegistryClient and ENABLED_NETWORKS so adding a chain requires config only.',
        },
      },
      create(context) {
        return {
          ImportDeclaration(node) {
            if (node.source?.value !== '@zkpay/registry') return;
            for (const spec of node.specifiers ?? []) {
              if (spec.type === 'ImportSpecifier' && spec.imported?.name === 'NETWORKS') {
                context.report({ node: spec, messageId: 'forbiddenImport' });
              }
            }
          },
          Literal(node) {
            if (typeof node.value === 'string' && HARDCODED_NETWORK_RE.test(node.value)) {
              context.report({ node, messageId: 'forbiddenLiteral', data: { value: node.value } });
            }
          },
        };
      },
    },
  },
};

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
    files: ['**/*.mjs'],
    ...tseslint.configs.disableTypeChecked,
  },
  {
    languageOptions: {
      parserOptions: {
        projectService: {
          allowDefaultProject: [
            'eslint.config.mjs',
            'vitest.config.ts',
            'vitest.fork.config.ts',
            'vitest.live.config.ts',
            'tools/*.ts',
          ],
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
          paths: RETIRED_PACKAGES,
        },
      ],
      'no-restricted-syntax': [
        'error',
        {
          selector: "Literal[value='getTokenAccountsByOwner']",
          message: 'getTokenAccountsByOwner is deprecated in Agave 4.5 (D-89).',
        },
        {
          selector: "Literal[value='getProgramAccounts']",
          message: 'getProgramAccounts is deprecated in Agave 4.5 (D-89).',
        },
      ],
    },
  },
  {
    files: ['**/*.test.ts', 'test/**/*.ts'],
    languageOptions: {
      parserOptions: {
        projectService: false,
        project: ['./tsconfig.test.json'],
        tsconfigRootDir: import.meta.dirname,
      },
    },
  },
  // Cloud Run takes the CPU away once a response is sent, so api must await everything it starts
  {
    files: ['apps/api/src/**/*.ts'],
    ignores: ['**/*.test.ts'],
    rules: { '@typescript-eslint/no-floating-promises': ['error', { ignoreVoid: false }] },
  },
  // Strict D-167 / API-01 boundary: api and monitor NEVER import @app/signing (zero Cloud KMS IAM)
  {
    files: ['apps/api/**/*.ts', 'apps/monitor/**/*.ts'],
    rules: {
      'no-restricted-imports': [
        'error',
        {
          paths: [
            ...RETIRED_PACKAGES,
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
  forbidImport(
    ['apps/sweeper/**/*.ts'],
    '@app/relay',
    'sweeper and relay can run in one process or two, so neither may import the other.',
  ),
  forbidImport(
    ['apps/relay/**/*.ts'],
    '@app/sweeper',
    'sweeper and relay can run in one process or two, so neither may import the other.',
  ),
  // Family extensibility boundaries: core business logic must stay family-agnostic
  {
    files: ['libs/**/*.ts', 'apps/**/*.ts'],
    ignores: FAMILY_ADAPTER_IGNORES,
    plugins: { families: familiesPlugin },
    rules: {
      'families/no-family-sdk-import': 'error',
      'families/no-family-branching': 'error',
    },
  },
  // Network extensibility boundary: production code never hardcodes a CAIP-2 network ID
  {
    files: ['libs/**/*.ts', 'apps/**/*.ts'],
    ignores: ['**/*.test.ts', '**/*.spec.ts', 'apps/api/src/openapi/dto.ts'],
    plugins: { families: familiesPlugin },
    rules: {
      'families/no-hardcoded-network': 'error',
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
          selector: "Literal[value='getProgramAccounts']",
          message: 'getProgramAccounts is deprecated in Agave 4.5 (D-89).',
        },
        {
          selector:
            "CallExpression[callee.property.name='createQueryBuilder'][callee.object.name=/^(paymentsRepo|deliveriesRepo|endpointsRepo|destinationsRepo|apiKeysRepo|walletsRepo)$/]",
          message:
            'AUTH-03: Owner-scoped queries must go through libs/db/src/owner/ helpers taking an OwnerScope.',
        },
      ],
    },
  },
);
