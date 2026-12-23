export interface StopTask {
  readonly name: string;
  stop(): Promise<unknown>;
}

async function stopWithin(task: StopTask, timeoutMs: number | undefined): Promise<void> {
  if (timeoutMs === undefined) {
    await task.stop();
    return;
  }
  let timer: ReturnType<typeof setTimeout> | undefined;
  const deadline = new Promise<never>((_resolve, reject) => {
    timer = setTimeout(() => {
      reject(new Error(`still running after ${String(timeoutMs)}ms`));
    }, timeoutMs);
  });
  try {
    await Promise.race([task.stop(), deadline]);
  } finally {
    clearTimeout(timer);
  }
}

export function reasonOf(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

export async function stopAll(tasks: readonly StopTask[], timeoutMs?: number): Promise<void> {
  const results = await Promise.allSettled(tasks.map((task) => stopWithin(task, timeoutMs)));
  const failures = results.flatMap((result, index) =>
    result.status === 'rejected'
      ? [new Error(`${tasks[index]?.name ?? 'task'}: ${reasonOf(result.reason)}`, { cause: result.reason })]
      : [],
  );
  if (failures.length > 0) {
    throw new AggregateError(failures, `Could not stop ${failures.map((failure) => failure.message).join('; ')}`);
  }
}
