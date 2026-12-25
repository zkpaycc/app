import { setTimeout as sleep } from 'node:timers/promises';
import type { Phase } from './phases.js';
import type { Stack } from './stack.js';

const QUIET_FOR_MS = 15_000;
const RECOVERS_WITHIN_MS = 10_000;
const AWAY_FOR_MS = 5_000;
const NODES_HANG_FOR_MS = 15_000;

const ACCIDENTS: Readonly<Record<string, (stack: Stack) => Promise<unknown>>> = {
  'monitor killed': async ({ monitor }) => {
    await monitor.kill();
    await sleep(AWAY_FOR_MS);
    await monitor.start();
  },
  'worker killed': async ({ worker }) => {
    await worker.kill();
    await sleep(AWAY_FOR_MS);
    await worker.start();
  },
  'Valkey emptied': ({ valkey }) => valkey.flushall(),
  'database connections dropped': ({ dataSource }) =>
    dataSource.query(
      'SELECT pg_terminate_backend(pid) FROM pg_stat_activity WHERE pid <> pg_backend_pid()',
    ),
  'first nodes hang': async ({ waysToFirstNodes }) => {
    const resume = waysToFirstNodes.map((way) => way.hang());
    await sleep(NODES_HANG_FOR_MS);
    for (const answerAgain of resume) answerAgain();
  },
  'api deployed': (stack) => stack.deployApi(),
};

export async function haveAccidents(stack: Stack, phases: Phase[]): Promise<void> {
  const begin = (name: string): void => {
    phases.push({ name, from: Date.now() });
  };
  begin('quiet');
  await sleep(QUIET_FOR_MS);
  for (const [name, happen] of Object.entries(ACCIDENTS)) {
    begin(name);
    await happen(stack);
    await sleep(RECOVERS_WITHIN_MS);
  }
  begin('quiet again');
  await sleep(QUIET_FOR_MS);
  begin('after the last customer');
}
