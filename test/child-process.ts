import { spawn, spawnSync } from 'node:child_process';
import { once } from 'node:events';
import { homedir } from 'node:os';
import { join } from 'node:path';

/** vitest kills a test process whose hook timed out before it can clean up, but the pipe still closes. */
const RUN_UNTIL_THE_PIPE_CLOSES = 'trap "" INT TERM HUP; "$@" & cat; kill -9 $!';

export async function runInBackground(
  resources: AsyncDisposableStack,
  command: string,
  args: readonly string[],
): Promise<void> {
  const child = spawn('sh', ['-c', RUN_UNTIL_THE_PIPE_CLOSES, 'sh', command, ...args], {
    stdio: ['pipe', 'ignore', 'ignore'],
  });
  await once(child, 'spawn');
  resources.defer(async () => {
    const ended = once(child, 'exit');
    child.stdin.end();
    await ended;
  });
}

interface Program {
  readonly name: string;
  readonly release: string;
  readonly folder: string;
}

export function findProgram({ name, release, folder }: Program): string {
  const found = [name, join(homedir(), folder, name)].find(
    (path) => spawnSync(path, ['--version']).status === 0,
  );
  if (found === undefined) throw new Error(`${name} was not found. Install ${release}.`);
  return found;
}
