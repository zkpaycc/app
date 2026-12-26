import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

export async function openTemporaryFolder(resources: AsyncDisposableStack): Promise<string> {
  return resources.adopt(await mkdtemp(join(tmpdir(), 'zkpay-')), (folder) =>
    rm(folder, { recursive: true, force: true }),
  );
}
