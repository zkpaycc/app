import { setTimeout as sleep } from 'node:timers/promises';
import type { WorkerRole } from '@app/domain';
import type { Redis } from 'ioredis';

const LIFETIME_SECONDS = 20;

export interface ProcessHeartbeat {
  readonly role: WorkerRole;
  readonly instanceId: string;
  readonly imageTag: string;
  readonly ready: boolean;
}

interface ExpectedWorkers {
  readonly roles: readonly WorkerRole[];
  readonly expectedImageTag: string;
}

export interface AwaitedWorkers extends ExpectedWorkers {
  readonly timeoutMs: number;
  readonly pollIntervalMs: number;
}

export interface WorkerHeartbeats {
  readonly ok: boolean;
  readonly readyRoles: readonly WorkerRole[];
  readonly missingRoles: readonly WorkerRole[];
  /** Why nobody could be asked in the end. */
  readonly error?: unknown;
}

export async function writeRedisProcessHeartbeat(
  redis: Redis,
  { role, instanceId, imageTag, ready }: ProcessHeartbeat,
): Promise<void> {
  if (!ready) return;
  await redis.set(heartbeatKey(role, imageTag), instanceId, 'EX', LIFETIME_SECONDS);
}

export async function waitForWorkerHeartbeats(
  redis: Redis,
  { timeoutMs, pollIntervalMs, ...expected }: AwaitedWorkers,
): Promise<WorkerHeartbeats> {
  const deadline = performance.now() + timeoutMs;
  for (;;) {
    const heartbeats = await readHeartbeats(redis, expected);
    const remainingMs = deadline - performance.now();
    if (heartbeats.ok || remainingMs <= 0) return heartbeats;
    await sleep(Math.min(pollIntervalMs, remainingMs));
  }
}

async function readHeartbeats(
  redis: Redis,
  { roles, expectedImageTag }: ExpectedWorkers,
): Promise<WorkerHeartbeats> {
  try {
    const instances = await redis.mget(roles.map((role) => heartbeatKey(role, expectedImageTag)));
    const missingRoles = roles.filter((_role, i) => instances[i] === null);
    return {
      ok: missingRoles.length === 0,
      readyRoles: roles.filter((role) => !missingRoles.includes(role)),
      missingRoles,
    };
  } catch (error) {
    return { ok: false, readyRoles: [], missingRoles: roles, error };
  }
}

function heartbeatKey(role: WorkerRole, imageTag: string): string {
  return `zkpay:heartbeat:${role}:${imageTag}`;
}
