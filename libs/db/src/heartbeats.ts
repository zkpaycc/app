import { setTimeout as sleep } from 'node:timers/promises';
import type { WorkerRole } from '@app/domain';
import type { Redis } from 'ioredis';

const LIFETIME_SECONDS = 20;

export interface ProcessHeartbeat {
  readonly role: WorkerRole;
  readonly instanceId: string;
  readonly imageDigest: string;
  readonly ready: boolean;
}

export interface AwaitedWorkers {
  readonly roles: readonly WorkerRole[];
  readonly expectedImageTag: string;
  readonly timeoutMs: number;
  readonly pollIntervalMs: number;
}

export interface WorkerHeartbeats {
  readonly ok: boolean;
  readonly readyRoles: readonly WorkerRole[];
  readonly missingRoles: readonly WorkerRole[];
}

export async function writeRedisProcessHeartbeat(
  redis: Redis,
  { role, instanceId, imageDigest, ready }: ProcessHeartbeat,
): Promise<void> {
  if (!ready) return;
  await redis.set(heartbeatKey(role, imageDigest), instanceId, 'EX', LIFETIME_SECONDS);
}

export async function waitForWorkerHeartbeats(
  redis: Redis,
  { roles, expectedImageTag, timeoutMs, pollIntervalMs }: AwaitedWorkers,
): Promise<WorkerHeartbeats> {
  const deadline = performance.now() + timeoutMs;
  for (;;) {
    const heartbeats = await redis.mget(roles.map((role) => heartbeatKey(role, expectedImageTag)));
    const readyRoles = roles.filter((_role, index) => heartbeats[index] !== null);
    const missingRoles = roles.filter((role) => !readyRoles.includes(role));
    const remainingMs = deadline - performance.now();
    if (missingRoles.length === 0 || remainingMs <= 0) {
      return { ok: missingRoles.length === 0, readyRoles, missingRoles };
    }
    await sleep(Math.min(pollIntervalMs, remainingMs));
  }
}

function heartbeatKey(role: WorkerRole, imageTag: string): string {
  return `zkpay:heartbeat:${role}:${imageTag}`;
}
