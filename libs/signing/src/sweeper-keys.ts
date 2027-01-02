import type { SweeperConfig } from '@app/domain';
import type { RegistryClient } from '@zkpay/registry';
import { DailyGasCap, type DailyGasCapOptions } from './daily-gas-cap.js';
import { SIGNING_FAMILIES } from './families/index.js';
import { GcpKms, LocalKms, type Kms } from './kms.js';
import { SigningService } from './signing-service.js';

type Env = Readonly<Record<string, string | undefined>>;

interface FamilyKeys {
  readonly kms: Kms;
  readonly familyKeyIds: Readonly<Record<string, string>>;
}

export function createSweeperSigningService(options: {
  readonly config: Pick<
    SweeperConfig,
    'NODE_ENV' | 'SIGNER_BACKEND' | 'dailyGasFeeCaps' | 'signerEvacuateTo'
  > & { readonly signerEvacuateToByFamily?: Readonly<Record<string, string>> | undefined };
  readonly env: Env;
  readonly registry: RegistryClient;
  readonly readSpentToday: DailyGasCapOptions['readSpent'];
}): SigningService {
  const { config, env, registry, readSpentToday } = options;
  const { SIGNER_BACKEND, NODE_ENV, dailyGasFeeCaps, signerEvacuateTo, signerEvacuateToByFamily } =
    config;
  return new SigningService({
    ...(SIGNER_BACKEND === 'kms' ? nameKmsKeys(env) : readLocalKeys(env, NODE_ENV)),
    registry,
    dailyGasCap: new DailyGasCap({ caps: dailyGasFeeCaps, readSpent: readSpentToday }),
    evacuateTo: signerEvacuateTo,
    evacuateToByFamily: signerEvacuateToByFamily,
  });
}

function nameKmsKeys(env: Env): FamilyKeys {
  const keys = SIGNING_FAMILIES.all().flatMap(({ family, keyEnv }) => {
    const name = env[keyEnv.kmsEnvVar]?.trim() ?? '';
    return name === '' ? [] : [[family, name] as const];
  });
  return { kms: new GcpKms(), familyKeyIds: Object.fromEntries(keys) };
}

function readLocalKeys(env: Env, nodeEnv: string): FamilyKeys {
  const familyKeyIds: Record<string, string> = {};
  const secp256k1Keys: Record<string, string> = {};
  const ed25519Seeds: Record<string, Uint8Array> = {};
  for (const { family, keyEnv } of SIGNING_FAMILIES.all()) {
    const { localEnvVar, localKeyId, curve } = keyEnv;
    const key = env[localEnvVar]?.trim() ?? '';
    if (key === '') continue;
    familyKeyIds[family] = localKeyId;
    if (curve === 'secp256k1') secp256k1Keys[localKeyId] = key.replace(/^0x/, '');
    else ed25519Seeds[localKeyId] = parseKeypair(key, localEnvVar);
  }
  return {
    kms: new LocalKms({ secp256k1Keys, ed25519Seeds, nodeEnv }),
    familyKeyIds,
  };
}

function parseKeypair(json: string, name: string): Uint8Array {
  const bytes: unknown = JSON.parse(json);
  if (!Array.isArray(bytes) || (bytes.length !== 32 && bytes.length !== 64)) {
    throw new RangeError(`${name} must be a JSON array of 32 or 64 bytes`);
  }
  return Uint8Array.from(bytes as number[]);
}
