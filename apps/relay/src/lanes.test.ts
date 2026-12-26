import { describe, expect, it } from 'vitest';
import { LANE_NAMES, paceOf } from './lanes.js';

describe('the lanes', () => {
  it.each([2, 10, 30, 47, 1_000])('together sign at most %i times a second', (signaturesPerSecond) => {
    const paces = LANE_NAMES.map((lane) =>
      paceOf(lane, { signaturesPerSecond, signaturesPerWebhook: 1 }),
    );

    const total = paces.reduce((sum, { max, duration }) => sum + (max * 1_000) / duration, 0);
    expect(total).toBeLessThanOrEqual(signaturesPerSecond);
    expect(total).toBeGreaterThan(0.8 * signaturesPerSecond);
    expect(Math.min(...paces.map(({ max }) => max))).toBeGreaterThanOrEqual(1);
  });

  it('let what comes every five seconds out at once, or every ten while two keys sign', () => {
    const [one, two] = [1, 2].map((signaturesPerWebhook) =>
      paceOf('answering', { signaturesPerSecond: 30, signaturesPerWebhook }),
    );

    expect(one).toEqual({ max: 90, duration: 5_000 });
    expect(two).toEqual({ max: 90, duration: 10_000 });
  });
});
