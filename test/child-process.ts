import { spawn } from 'node:child_process';
import { once } from 'node:events';

export async function runInBackground(
  resources: AsyncDisposableStack,
  command: string,
  args: readonly string[],
): Promise<void> {
  const child = spawn(command, args, { stdio: 'ignore' });
  await once(child, 'spawn');
  resources.defer(async () => {
    if (child.exitCode !== null || child.signalCode !== null) return;
    child.kill('SIGKILL');
    await once(child, 'exit');
  });
}
