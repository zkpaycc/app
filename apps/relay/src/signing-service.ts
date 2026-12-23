import type { RegistryProvider } from '@app/chain';
import type { RelayConfig } from '@app/domain';
import {
  CloudKmsKeyBackend,
  LocalDevKeyBackend,
  SigningService,
  type KeyBackend,
} from '@app/signing';
import type { Hex } from 'viem';

export function createRelaySigningService(
  config: RelayConfig,
  registry: RegistryProvider,
  kmsBackend?: KeyBackend,
): SigningService | undefined {
  if (config.SIGNER_BACKEND === 'kms') {
    if (config.kmsWebhookKeyNames.length === 0) {
      return undefined;
    }
    return new SigningService({
      backend: kmsBackend ?? new CloudKmsKeyBackend(),
      registry: registry.client,
      webhookKeyIds: config.kmsWebhookKeyNames,
    });
  }

  if (config.localWebhookPrivateKeys.length === 0) {
    return undefined;
  }
  const secp256k1Keys = Object.fromEntries(
    config.localWebhookPrivateKeys.map((key, index) => [
      `local-webhook-${String(index)}`,
      (key.startsWith('0x') ? key : `0x${key}`) as Hex,
    ]),
  );
  return new SigningService({
    backend: new LocalDevKeyBackend({ secp256k1Keys, nodeEnv: config.NODE_ENV }),
    registry: registry.client,
    webhookKeyIds: Object.keys(secp256k1Keys),
  });
}
