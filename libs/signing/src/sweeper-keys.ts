import type { SweeperConfig } from '@app/domain';
import type { RegistryClient } from '@zkpay/registry';
import type { Hex } from 'viem';
import { DailyGasCap, type DailyGasCapOptions } from './daily-gas-cap.js';
import { listSigningFamilies } from './families/index.js';
import { CloudKmsKeyBackend, LocalDevKeyBackend, type KeyBackend } from './kms.js';
import { SigningService } from './signing-service.js';

type Env = Readonly<Record<string, string | undefined>>;

interface FamilyKeys {
  readonly backend: KeyBackend;
  readonly familyKeyIds: Readonly<Record<string, string>>;
}

export function createSweeperSigningService(options: {
  readonly config: Pick<
    SweeperConfig,
    'NODE_ENV' | 'SIGNER_BACKEND' | 'dailyGasFeeCaps' | 'signerEvacuateTo'
  >;
  readonly env: Env;
  readonly registry: RegistryClient;
  readonly readSpentToday: DailyGasCapOptions['readSpent'];
}): SigningService {
  const { config, env, registry, readSpentToday } = options;
  const { SIGNER_BACKEND, NODE_ENV, dailyGasFeeCaps, signerEvacuateTo } = config;
  return new SigningService({
    ...(SIGNER_BACKEND === 'kms' ? nameKmsKeys(env) : readLocalKeys(env, NODE_ENV)),
    registry,
    dailyGasCap: new DailyGasCap({ caps: dailyGasFeeCaps, readSpent: readSpentToday }),
    evacuateTo: signerEvacuateTo,
  });
}

function nameKmsKeys(env: Env): FamilyKeys {
  const keys = listSigningFamilies().flatMap(({ family, keyEnv }) => {
    const name = env[keyEnv.kmsEnvVar]?.trim() ?? '';
    return name === '' ? [] : [[family, name]];
  });
  return {
    backend: new CloudKmsKeyBackend(),
    familyKeyIds: Object.fromEntries(keys) as Record<string, string>,
  };
}

function readLocalKeys(env: Env, nodeEnv: string): FamilyKeys {
  const familyKeyIds: Record<string, string> = {};
  const secp256k1Keys: Record<string, Hex> = {};
  const ed25519Seeds: Record<string, Uint8Array> = {};
  for (const { family, keyEnv } of listSigningFamilies()) {
    const { localEnvVar, localKeyId, curve } = keyEnv;
    const key = env[localEnvVar]?.trim() ?? '';
    if (key === '') continue;
    familyKeyIds[family] = localKeyId;
    if (curve === 'secp256k1') secp256k1Keys[localKeyId] = `0x${key.replace(/^0x/, '')}`;
    else ed25519Seeds[localKeyId] = parseKeypair(key, localEnvVar);
  }
  return {
    backend: new LocalDevKeyBackend({ secp256k1Keys, ed25519Seeds, nodeEnv }),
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
