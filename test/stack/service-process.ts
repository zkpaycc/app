import { execFile, spawn, type ChildProcess } from 'node:child_process';
import { once } from 'node:events';
import { createInterface } from 'node:readline';
import { setTimeout as sleep } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import { vi } from 'vitest';
import { findFreePort } from '../free-port.js';

const ENTRY_POINT = fileURLToPath(new URL('../../dist/main.js', import.meta.url));
const READY_WITHIN_MS = 30_000;
const WEIGHED_EVERY_MS = 1_000;
const run = promisify(execFile);

export interface LogEntry {
  readonly severity: string;
  readonly message: string;
  readonly [field: string]: unknown;
}

export interface Complaint extends LogEntry {
  readonly at: number;
}

type Env = Readonly<Record<string, string>>;

interface Service {
  readonly roles: readonly string[];
  readonly memoryMb: number;
}

export async function migrate(env: Env): Promise<void> {
  const child = spawn(process.execPath, [ENTRY_POINT, 'migrate'], { env, stdio: 'inherit' });
  const [code] = (await once(child, 'exit')) as [number | null];
  if (code !== 0) throw new Error(`The migration ended with ${String(code)}`);
}

export class ServiceProcess {
  readonly log: string[] = [];
  readonly complaints: Complaint[] = [];
  readonly name: string;
  readonly memoryMb: number;
  mostMemoryMb = 0;
  private child: ChildProcess | undefined;

  private constructor(
    private readonly service: Service,
    private readonly env: Env,
    readonly url: string,
  ) {
    this.name = service.roles.join(' ');
    this.memoryMb = service.memoryMb;
  }

  static async start(
    resources: AsyncDisposableStack,
    service: Service,
    env: Env,
  ): Promise<ServiceProcess> {
    const port = String(await findFreePort());
    const started = resources.adopt(
      new ServiceProcess(
        service,
        { ...env, PORT: port, PROBE_PORT: port },
        `http://127.0.0.1:${port}`,
      ),
      (process) => process.stop(),
    );
    await started.start();
    return started;
  }

  async start(): Promise<void> {
    // In a container, Node takes half of its memory for the heap.
    const heap = `--max-old-space-size=${String(this.memoryMb / 2)}`;
    const child = spawn(process.execPath, [heap, ENTRY_POINT, ...this.service.roles], {
      env: this.env,
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    this.child = child;
    void this.weigh(child);
    for (const input of [child.stdout, child.stderr]) {
      createInterface({ input }).on('line', (line) => {
        this.read(line);
      });
    }
    await this.waitUntilReady(child);
  }

  async kill(): Promise<void> {
    await this.end('SIGKILL');
  }

  async stop(): Promise<void> {
    const code = await this.end('SIGTERM');
    if (code !== 0) throw new Error(`${this.name} ended with ${String(code)}`);
  }

  private async end(signal: NodeJS.Signals): Promise<number | null> {
    const { child } = this;
    this.child = undefined;
    if (child === undefined) return 0;
    if (hasEnded(child)) return child.exitCode;
    const exit = once(child, 'exit');
    child.kill(signal);
    const [code] = (await exit) as [number | null];
    return code;
  }

  private read(line: string): void {
    this.log.push(line);
    const entry = parseLogLine(line);
    if (entry.severity !== 'INFO') this.complaints.push({ ...entry, at: Date.now() });
  }

  private async weigh(child: ChildProcess): Promise<void> {
    while (!hasEnded(child)) {
      this.mostMemoryMb = Math.max(this.mostMemoryMb, await readMemoryMb(child));
      await sleep(WEIGHED_EVERY_MS);
    }
  }

  private async waitUntilReady(child: ChildProcess): Promise<void> {
    const isUp = await vi.waitUntil(
      async () => {
        if (hasEnded(child)) return 'no';
        const answer = await fetch(`${this.url}/readyz`).catch(() => undefined);
        return answer?.ok === true && 'yes';
      },
      { timeout: READY_WITHIN_MS },
    );
    if (isUp === 'no') {
      throw new Error(`${this.name} did not start: ${JSON.stringify(this.complaints)}`);
    }
  }
}

function hasEnded({ exitCode, signalCode }: ChildProcess): boolean {
  return exitCode !== null || signalCode !== null;
}

async function readMemoryMb({ pid }: ChildProcess): Promise<number> {
  const { stdout } = await run('ps', ['-o', 'rss=', '-p', String(pid)]).catch(() => ({ stdout: '0' }));
  return Math.round(Number(stdout) / 1_024);
}

function parseLogLine(line: string): LogEntry {
  try {
    return JSON.parse(line) as LogEntry;
  } catch {
    return { severity: 'ERROR', message: line };
  }
}
