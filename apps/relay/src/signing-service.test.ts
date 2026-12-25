import { RegistryProvider } from '@app/chain';
import { parseRelayConfig } from '@app/domain';
import { describe, expect, it } from 'vitest';
import { createRelaySigningService } from './signing-service.js';

const FIRST_KEY = '0xac0974bec39a17e36ba4a6b4d238ff944bacb478cbed5efcae784d7bf4f2ff80';
const SECOND_KEY = '0x59c6995e998f97a5a0044966f0945389dc9e86dae88c7a8412f4603b6b78690d';

describe('createRelaySigningService', () => {
  const create = (env: Readonly<Record<string, string>>) =>
    createRelaySigningService(
      parseRelayConfig({
        NODE_ENV: 'test',
        DATABASE_URL: 'postgresql://unused',
        REDIS_URL: 'redis://unused',
        ...env,
      }),
      new RegistryProvider({ nodeEnv: 'test' }),
    );

  it('signs with every key while a new one takes over', async () => {
    const signing = create({ LOCAL_WEBHOOK_PRIVATE_KEYS: `${FIRST_KEY},${SECOND_KEY}` });

    const signatures = await signing?.signWebhook({
      id: 'evt_01KDSYWEJRNZNVM0JSY01JJQXD',
      timestamp: BigInt(Math.floor(Date.now() / 1_000)),
      bodyHash: '0xf2da176c42c24cd1d26c3265b7da22a331136aa18c577c777d426c681b27a650',
    });

    expect(signatures?.map(({ signer }) => signer)).toEqual([
      '0xf39Fd6e51aad88F6F4ce6aB8827279cffFb92266',
      '0x70997970C51812dc3A010C7d01b50e0d17dc79C8',
    ]);
    expect(signing?.webhookKeyCount).toBe(2);
  });

  it.each(['local-dev', 'kms'])('does not exist without a %s key', (backend) => {
    expect(create({ SIGNER_BACKEND: backend })).toBeUndefined();
  });
});
