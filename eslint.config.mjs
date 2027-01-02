import path from 'node:path';
import js from '@eslint/js';
import { FAMILY_CODES } from '@zkpay/core';
import { defineConfig, includeIgnoreFile } from 'eslint/config';
import tseslint from 'typescript-eslint';

const FAMILIES = Object.keys(FAMILY_CODES).join('|');
const TOKEN_STANDARDS = 'erc20|slip44|spl|token|token-2022|coin|trc10|trc20|jetton|nep141';

const TESTS = '**/*.test.ts';
const FAMILY_ADAPTERS = [
  'libs/*/src/families/**/*.ts',
  'apps/*/src/families/**/*.ts',
  'apps/*/src/adapters/**/*.ts',
];

const importOf = (name) =>
  `:matches(ImportDeclaration, ImportExpression, ExportNamedDeclaration, ExportAllDeclaration)[source.value=${name}]`;

/** Our own rules. Each refuses the code that its selectors find. */
const OUR_RULES = {
  'viem-only': {
    files: ['**/*.ts'],
    refuses: [importOf(/^(?:ethers|siwe)(?:\/|$)/)],
    message: 'Use viem, our one library for EVM chains.',
  },
  'sui-over-grpc': {
    files: ['**/*.ts'],
    refuses: [importOf(/^@mysten\/sui\/jsonRpc$/)],
    message: 'Sui nodes drop JSON-RPC. Use @mysten/sui/grpc.',
  },
  'no-solana-account-scan': {
    files: ['**/*.ts'],
    refuses: [`Literal[value=${/^get(?:ProgramAccounts|TokenAccountsByOwner)$/}]`],
    message: 'Solana nodes drop this method. Derive the address of the account and read that.',
  },
  'environment-in-the-entry-points': {
    files: ['{apps,libs}/**/*.ts'],
    ignores: [TESTS, 'libs/db/src/{revert-migration,seed/seed}.ts'],
    refuses: ["MemberExpression[object.name='process'][property.name='env']"],
    message: 'Take settings from the parsed config. Only the first file of a process reads process.env.',
  },
  'keys-only-in-the-worker': {
    files: ['apps/{api,monitor}/**/*.ts'],
    refuses: [importOf(/^@app\/signing$|\/libs\/signing\//)],
    message: 'Only the worker signs. The api and the monitor have no right to use a key.',
  },
  'sweeper-and-relay-apart': {
    files: ['apps/{sweeper,relay}/**/*.ts'],
    ignores: [TESTS],
    refuses: [importOf(/^@app\/(?:sweeper|relay)$/)],
    message: 'The sweeper and the relay can run in one process or in two.',
  },
  'api-no-chain-sdks': {
    files: ['apps/api/src/**/*.ts'],
    ignores: [TESTS],
    refuses: [importOf(/^(?:viem|@solana\/kit|@mysten\/sui)(?:\/|$)/)],
    message: 'API business logic is chain-agnostic; interact with blockchains through @app/chain.',
  },
  'monitor-core-no-chain-sdks': {
    files: ['apps/monitor/src/core/**/*.ts'],
    ignores: [TESTS],
    refuses: [
      importOf(/^(?:viem|@solana\/kit|@mysten\/sui)(?:\/|$)/),
      importOf(/^\.\.\/adapters\//),
    ],
    message: 'Monitor core business logic is chain-agnostic; keep chain SDKs and adapters under adapters/.',
  },
  'monitor-adapters-no-business-logic': {
    files: ['apps/monitor/src/adapters/**/*.ts'],
    ignores: [TESTS],
    refuses: [
      importOf(/^(?:@app\/db|bullmq)(?:\/|$)/),
      importOf(/^\.\.\/\.\.\/core\/(?!adapter\.js$)/),
    ],
    message: 'Monitor adapters talk to the chain only; keep DB, BullMQ, matching, and payment logic in core/.',
  },
  'signing-core-no-chain-sdks': {
    files: [
      'libs/signing/src/{signing-service,kms,sweeper-keys,daily-gas-cap,payment-ids,policy-error}.ts',
    ],
    refuses: [
      importOf(/^(?:viem|@solana\/kit|@mysten\/sui)(?:\/|$)/),
      importOf(/^\.\/families\/(?!contract\.js$|index\.js$)/),
    ],
    message: 'Signing core and KMS are chain-agnostic; keep chain SDKs and family signing logic under families/.',
  },
  'sweeper-core-no-chain-sdks': {
    files: ['apps/sweeper/src/core/**/*.ts'],
    ignores: [TESTS],
    refuses: [
      importOf(/^(?:viem|@solana\/kit|@mysten\/sui)(?:\/|$)/),
      importOf(/^\.\.\/adapters\//),
    ],
    message: 'Sweeper core business logic is chain-agnostic; keep chain SDKs and adapters under adapters/.',
  },
  'relay-no-chain-sdks': {
    files: ['apps/relay/src/**/*.ts'],
    ignores: [TESTS],
    refuses: [importOf(/^(?:viem|@solana\/kit|@mysten\/sui)(?:\/|$)/)],
    message: 'The relay reads no chain; it sends the events that the monitor wrote.',
  },
  'sweeper-adapters-no-business-logic': {
    files: ['apps/sweeper/src/adapters/**/*.ts'],
    ignores: [TESTS],
    refuses: [
      importOf(/^(?:@app\/db|bullmq)(?:\/|$)/),
      importOf(/^\.\.\/\.\.\/core\/(?:sweep-store|sweep-lease|sweep-engine|sweep-flow|reconciler|submitter|spend-budget|economics|batch-planner|inspection)\.js$/),
    ],
    message: 'Sweeper adapters talk to the chain only; keep DB, BullMQ, economics, and retry logic in core/.',
  },
  'family-sdk-in-its-adapter': {
    files: ['{apps,libs}/**/*.ts'],
    ignores: [TESTS, ...FAMILY_ADAPTERS],
    refuses: [importOf(/^@zkpay\/chains(?:\/|$)/), importOf(/^@zkpay\/sdk\/(?!mint$|webhooks$|openapi$)/)],
    message: 'Only the adapter of a family imports @zkpay/chains or chain SDKs.',
  },
  'no-hand-rolled-chain-primitives': {
    files: ['{apps,libs}/**/*.ts'],
    ignores: [TESTS],
    refuses: [
      "CallExpression[callee.property.name='struct'] > Literal[value=/^(?:Swept|FeesCollected)$/]",
      'Literal[value=/^(?:event (?:Received|Swept|PayoutDeferred|SweepFailed|DepositDeployed)\\(|SysvarRent111111111111111111111111111111111$|ComputeBudget111111111111111111111111111111$)/]',
      'ArrayExpression[elements.length=3][elements.0.value=239][elements.1.value=1][elements.2.value=0]',
    ],
    message: 'Import chain ABIs, event decoders, EIP-7702 checks, and system program constants from @zkpay/chains.',
  },
  'family-names-in-adapters': {
    files: ['{apps,libs}/**/*.ts'],
    ignores: [TESTS, ...FAMILY_ADAPTERS],
    refuses: [
      `BinaryExpression[operator=/^[!=]==?$/] > Literal[value=/^(?:${FAMILIES})$/]`,
      `SwitchCase > Literal[value=/^(?:${FAMILIES})$/]`,
      `CallExpression[callee.property.name=/^(?:startsWith|includes)$/] > Literal[value=/^(?:${FAMILIES}):|\\/(?:${TOKEN_STANDARDS})\\b/]`,
    ],
    message: 'Only the adapter of a family knows its name. Add what differs to the interface of the adapters.',
  },
  'networks-from-the-registry': {
    files: ['{apps,libs}/**/*.ts'],
    ignores: [TESTS, 'apps/api/src/openapi/*dto.ts'],
    refuses: [
      `Literal[value=/^(?:${FAMILIES}):[-\\w]+(?:$|[:\\/])/]`,
      "ImportDeclaration[source.value='@zkpay/registry'] > ImportSpecifier[imported.name='NETWORKS']",
    ],
    message: 'Read networks from the registry, so that a new one needs no change here.',
  },
  'rows-through-libs-db': {
    files: ['apps/api/src/**/*.ts'],
    ignores: [TESTS],
    refuses: [
      "ImportDeclaration[source.value='@app/db'][importKind!='type'] > ImportSpecifier[importKind!='type'][imported.name=/Entity$/]",
      'CallExpression[callee.property.name=/^(?:createQueryBuilder|getRepository|query)$/]',
    ],
    message:
      'The api reads and writes rows through the functions of libs/db. Those for the rows of a merchant take an OwnerScope.',
  },
};

const zkpay = {
  rules: Object.fromEntries(
    Object.entries(OUR_RULES).map(([name, { refuses, message }]) => [
      name,
      {
        meta: { type: 'problem', schema: [] },
        create: (context) =>
          Object.fromEntries(
            refuses.map((selector) => [selector, (node) => context.report({ node, message })]),
          ),
      },
    ]),
  ),
};

export default defineConfig(
  includeIgnoreFile(path.join(import.meta.dirname, '.gitignore')),
  js.configs.recommended,
  ...tseslint.configs.strictTypeChecked,
  {
    files: ['**/*.mjs'],
    ...tseslint.configs.disableTypeChecked,
  },
  {
    languageOptions: {
      parserOptions: {
        projectService: { allowDefaultProject: ['eslint.config.mjs'] },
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
    },
  },
  {
    files: [TESTS, 'test/**/*.ts', 'tools/**/*.ts', 'vitest.*.ts'],
    languageOptions: {
      parserOptions: {
        projectService: false,
        project: ['./tsconfig.test.json'],
      },
    },
  },
  {
    // Cloud Run takes the CPU away once an answer is sent, so the api has to await all that it starts.
    files: ['apps/api/src/**/*.ts'],
    ignores: [TESTS],
    rules: { '@typescript-eslint/no-floating-promises': ['error', { ignoreVoid: false }] },
  },
  { plugins: { zkpay } },
  ...Object.entries(OUR_RULES).map(([name, { files, ignores = [] }]) => ({
    files,
    ignores,
    rules: { [`zkpay/${name}`]: 'error' },
  })),
);
