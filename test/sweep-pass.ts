import type { SweepEngine } from '@app/sweeper';

/** A run of the queue, one batch after the other. As there, a batch that fails holds up no other. */
export async function runSweepPass(
  engine: Pick<SweepEngine, 'planRun' | 'executeBatch'>,
): Promise<void> {
  const canSign = () => true;
  const { batches } = await engine.planRun(canSign);
  const executions: Promise<unknown>[] = [];
  for (const keys of batches) {
    executions.push(engine.executeBatch(keys, canSign));
    await Promise.allSettled(executions);
  }
  await Promise.all(executions);
}
