export const WORKER_ROLES = ['monitor', 'sweeper', 'relay'] as const;

export type WorkerRole = (typeof WORKER_ROLES)[number];

export type ProcessCommand =
  | { readonly kind: 'migrate' }
  | { readonly kind: 'check-readiness'; readonly args: readonly string[] }
  | { readonly kind: 'api' }
  | { readonly kind: 'workers'; readonly roles: readonly WorkerRole[] };

const COMBINABLE_ROLES: ReadonlySet<string> = new Set<WorkerRole>(['sweeper', 'relay']);
const STANDALONE_COMMANDS: ReadonlySet<string> = new Set(['migrate', 'api']);
const USAGE =
  'Usage: main.js api | monitor | sweeper | relay | sweeper relay | migrate | check-readiness [flags]';

export function isWorkerRole(value: string): value is WorkerRole {
  return (WORKER_ROLES as readonly string[]).includes(value);
}

export function parseProcessCommand(argv: readonly string[]): ProcessCommand {
  const [first, ...rest] = argv;
  if (first === undefined) {
    throw new Error(`No process role given. ${USAGE}`);
  }
  if (first === 'check-readiness') {
    return { kind: 'check-readiness', args: rest };
  }

  const unknown = argv.filter((arg) => !isWorkerRole(arg) && !STANDALONE_COMMANDS.has(arg));
  if (unknown.length > 0) {
    throw new Error(`Unknown process role: ${unknown.join(', ')}. ${USAGE}`);
  }
  if (new Set(argv).size !== argv.length) {
    throw new Error(`Duplicate process role in "${argv.join(' ')}". ${USAGE}`);
  }
  if (argv.length > 1 && !argv.every((arg) => COMBINABLE_ROLES.has(arg))) {
    throw new Error(
      `Roles "${argv.join(' ')}" cannot share a process; only sweeper and relay can. ${USAGE}`,
    );
  }

  if (first === 'migrate' || first === 'api') {
    return { kind: first };
  }
  return { kind: 'workers', roles: argv.filter(isWorkerRole) };
}
