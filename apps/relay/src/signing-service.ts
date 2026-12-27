import type { RegistryProvider } from '@app/chain';
import type { RelayConfig } from '@app/domain';
import { GcpKms, LocalKms, SigningService, type Kms } from '@app/signing';

export function createRelaySigningService(
  config: RelayConfig,
  registry: RegistryProvider,
  kms?: Kms,
): SigningService | undefined {
  if (config.SIGNER_BACKEND === 'kms') {
    if (config.kmsWebhookKeyNames.length === 0) {
      return undefined;
    }
    return new SigningService({
      kms: kms ?? new GcpKms(),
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
      key.replace(/^0x/, ''),
    ]),
  );
  return new SigningService({
    kms: new LocalKms({ secp256k1Keys, nodeEnv: config.NODE_ENV }),
    registry: registry.client,
    webhookKeyIds: Object.keys(secp256k1Keys),
  });
}
