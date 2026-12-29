import type { RateLimiterOptions } from 'bullmq';

export interface LaneLimits {
  readonly shareOfSignatures: number;
  readonly atOncePerReceiver: number;
}

export interface SigningBudget {
  readonly signaturesPerSecond: number;
  readonly signaturesPerWebhook: number;
}

export const LANES = {
  pings: { shareOfSignatures: 0.1, atOncePerReceiver: 1 },
  answering: { shareOfSignatures: 0.6, atOncePerReceiver: 4 },
  failing: { shareOfSignatures: 0.1, atOncePerReceiver: 1 },
  inline: { shareOfSignatures: 0.2, atOncePerReceiver: 4 },
} as const satisfies Readonly<Record<string, LaneLimits>>;

export type Lane = keyof typeof LANES;

export const LANE_NAMES = Object.keys(LANES) as readonly Lane[];

const WINDOW_SECONDS = 5;

export function paceOf(
  lane: Lane,
  { signaturesPerSecond, signaturesPerWebhook }: SigningBudget,
): RateLimiterOptions {
  return {
    max: Math.floor(signaturesPerSecond * WINDOW_SECONDS * LANES[lane].shareOfSignatures),
    duration: WINDOW_SECONDS * 1_000 * signaturesPerWebhook,
  };
}
