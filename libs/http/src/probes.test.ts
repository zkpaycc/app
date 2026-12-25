import { afterEach, describe, expect, it, vi } from 'vitest';
import { startProbeServer, type RunningProbeServer } from './probes.js';

describe('startProbeServer', () => {
  let probes: RunningProbeServer | undefined;
  const onError = vi.fn();

  afterEach(async () => {
    await probes?.close();
  });

  async function ask(
    path: string,
    answers: { readonly isAlive?: boolean; readonly checkReady?: () => Promise<{ ok: boolean }> },
  ): Promise<{ status: number; body: unknown }> {
    probes = await startProbeServer({
      role: 'worker',
      port: 0,
      isAlive: () => answers.isAlive ?? true,
      checkReady: async () => ({
        ...((await answers.checkReady?.()) ?? { ok: true }),
        checks: { postgres: { ok: true } },
      }),
      onError,
    });
    const response = await fetch(`http://127.0.0.1:${String(probes.port)}${path}`);
    return { status: response.status, body: await response.json() };
  }

  it('can be asked from outside the machine, as the platform does', async () => {
    await ask('/livez', {});

    expect(probes?.server.address()).toMatchObject({ address: '0.0.0.0' });
  });

  it('says that the process is alive', async () => {
    expect(await ask('/livez', {})).toEqual({
      status: 200,
      body: { status: 'ok', role: 'worker' },
    });
  });

  it('says that the process hangs, so that it gets replaced', async () => {
    expect(await ask('/livez', { isAlive: false })).toEqual({
      status: 503,
      body: { status: 'hanging', role: 'worker' },
    });
  });

  it('says what is ready', async () => {
    expect(await ask('/readyz', {})).toEqual({
      status: 200,
      body: { status: 'ready', role: 'worker', checks: { postgres: { ok: true } } },
    });
  });

  it('is not ready while a check says so', async () => {
    const { status, body } = await ask('/readyz', {
      checkReady: () => Promise.resolve({ ok: false }),
    });
    expect(status).toBe(503);
    expect(body).toMatchObject({ status: 'not_ready' });
  });

  it('is not ready when the check itself fails, and keeps the reason to itself', async () => {
    const error = new Error('connect ECONNREFUSED 10.0.0.5:5432');
    const { status, body } = await ask('/readyz', { checkReady: () => Promise.reject(error) });

    expect(status).toBe(503);
    expect(body).toEqual({ status: 'not_ready', role: 'worker' });
    expect(onError).toHaveBeenCalledExactlyOnceWith(error);
  });

  it('knows no other path', async () => {
    expect(await ask('/metrics', {})).toMatchObject({ status: 404 });
  });
});
