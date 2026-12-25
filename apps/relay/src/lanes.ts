import type { RateLimiterOptions } from 'bullmq';

export interface LaneLimits {
  readonly shareOfSignatures: number;
  readonly atOncePerReceiver: number;
}

export interface SigningBudget {
  readonly signaturesPerSecond: number;
  readonly signaturesPerWebhook: number;
}

/**
 * Deliveries wait in separate lanes, so that receivers that do not answer, and URLs that anyone can
 * name, cannot use up what the others need.
 */
export const LANES = {
  pings: { shareOfSignatures: 0.1, atOncePerReceiver: 1 },
  answering: { shareOfSignatures: 0.6, atOncePerReceiver: 4 },
  failing: { shareOfSignatures: 0.1, atOncePerReceiver: 1 },
  inline: { shareOfSignatures: 0.2, atOncePerReceiver: 4 },
} as const satisfies Readonly<Record<string, LaneLimits>>;

export type Lane = keyof typeof LANES;

export const LANE_NAMES = Object.keys(LANES) as readonly Lane[];

/** The sweeper forwards what is due every five seconds, so that many webhooks come at once. */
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
