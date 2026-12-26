import { withTimeLimit } from '@app/domain';

export interface StopTask {
  readonly name: string;
  stop(): Promise<unknown>;
}

export function reasonOf(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

export async function stopAll(tasks: readonly StopTask[], timeoutMs?: number): Promise<void> {
  const results = await Promise.allSettled(
    tasks.map((task) =>
      timeoutMs === undefined ? task.stop() : withTimeLimit(timeoutMs, () => task.stop()),
    ),
  );
  const failures = results.flatMap((result, index) =>
    result.status === 'rejected'
      ? [new Error(`${tasks[index]?.name ?? 'task'}: ${reasonOf(result.reason)}`, { cause: result.reason })]
      : [],
  );
  if (failures.length > 0) {
    throw new AggregateError(failures, `Could not stop ${failures.map((failure) => failure.message).join('; ')}`);
  }
}
