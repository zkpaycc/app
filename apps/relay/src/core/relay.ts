import { EVENTS_CHANNEL, PostgresListener } from '@app/db';
import { WakeUp, repeat, type StructuredLogger } from '@app/domain';
import type { Redis } from 'ioredis';
import { Courier, type CourierOptions } from './courier.js';
import { listDueReceivers } from './delivery-store.js';
import { handOutEvents } from './hand-out.js';
import { LaneQueue } from './lane-queue.js';
import { LANE_NAMES, type Lane } from './lanes.js';
import type { LiveUpdates } from './live-updates.js';

const EVENTS_AT_ONCE = 500;
const PAUSE = { pauseMs: 100 };
/** Looking for what is due takes the database longer the more there is. */
const LONGEST_SHARE_OF_DISPATCHING = 0.1;
const PASSES_AHEAD = 2;
const LONGEST_WAIT_MS = 10_000;
/**
 * Graceful drain window on SIGTERM before cutting off hanging webhooks (must stay below the 5s
 * HTTP timeout so cut-off deliveries are cleanly returned for immediate pickup by another relay).
 */
const CUT_OFF_AFTER_MS = 3_000;

export interface RelayOptions extends CourierOptions {
  readonly databaseUrl: string;
  readonly redis: Redis;
  readonly signaturesPerSecond: number;
  readonly pollMs: number;
  readonly liveUpdates: LiveUpdates | undefined;
  readonly logger: StructuredLogger;
}

/**
 * Postgres knows what is left to do, so any number of relays can run, and one goes on where another
 * stopped.
 */
export class Relay {
  private readonly stopping = new AbortController();
  private readonly handOutSoon = new WakeUp(PAUSE);
  private readonly dispatchSoon = new WakeUp({
    ...PAUSE,
    longestShare: LONGEST_SHARE_OF_DISPATCHING,
  });
  private readonly updatePagesSoon = new WakeUp(PAUSE);
  private readonly courier: Courier;
  private readonly lanes: ReadonlyMap<Lane, LaneQueue>;
  private readonly listener: PostgresListener;
  private readonly passed = new Set<string>();
  private loops: readonly Promise<void>[] = [];

  constructor(private readonly options: RelayOptions) {
    const handOutSoon = (): void => {
      this.handOutSoon.call();
    };
    this.courier = new Courier(options);
    this.lanes = new Map(LANE_NAMES.map((lane) => [lane, this.openLane(lane)]));
    this.listener = new PostgresListener({
      connectionString: options.databaseUrl,
      channel: EVENTS_CHANNEL,
      logger: options.logger,
      onNotification: handOutSoon,
      onListening: handOutSoon,
    });
  }

  start(): void {
    const { liveUpdates } = this.options;
    this.loops = [
      this.loop('hand_out', this.handOutSoon, () => this.handOut()),
      this.loop('dispatch', this.dispatchSoon, () => this.dispatch()),
      ...(liveUpdates === undefined
        ? []
        : [this.loop('live_updates', this.updatePagesSoon, () => liveUpdates.send())]),
    ];
    void this.listener.start();
  }

  isReady(): boolean {
    return this.loops.length > 0 && this.passed.size === this.loops.length;
  }

  /** Lanes stay open until the loops have ended, which can still add turns. */
  async stop(): Promise<void> {
    this.stopping.abort();
    this.listener.stop();
    const lanes = [...this.lanes.values()];
    const cutOff = setTimeout(() => {
      this.courier.cutOff();
      this.options.liveUpdates?.cutOff();
    }, CUT_OFF_AFTER_MS);
    await Promise.all([...this.loops, ...lanes.map((lane) => lane.stopTurns())]);
    clearTimeout(cutOff);
    await Promise.all(lanes.map((lane) => lane.close()));
    this.courier.close();
  }

  private openLane(lane: Lane): LaneQueue {
    const { redis, signing, signaturesPerSecond, pollMs, logger } = this.options;
    return new LaneQueue({
      lane,
      redis,
      budget: { signaturesPerSecond, signaturesPerWebhook: signing.webhookKeyCount },
      aheadMs: PASSES_AHEAD * pollMs,
      deliverNext: (receiver) => this.courier.deliverNext(lane, receiver),
      onTurnEnd: () => {
        this.dispatchSoon.call();
      },
      onError: (error) => {
        logger.error('webhook_turn_failed', { lane, error });
      },
    });
  }

  private loop(name: string, wakeUp: WakeUp, pass: () => Promise<void>): Promise<void> {
    const { pollMs, logger } = this.options;
    return repeat(
      async () => {
        await pass();
        this.passed.add(name);
      },
      {
        everyMs: pollMs,
        longestWaitMs: LONGEST_WAIT_MS,
        signal: this.stopping.signal,
        wakeUp,
        onError: (error) => {
          logger.warn('relay_pass_failed', { pass: name, error });
        },
      },
    );
  }

  /** Pings and repeated webhooks are announced as well, but come without a new event. */
  private async handOut(): Promise<void> {
    const { dataSource, liveUpdates } = this.options;
    let hasMore = true;
    while (hasMore && !this.stopping.signal.aborted) {
      const events = await handOutEvents(dataSource, EVENTS_AT_ONCE);
      this.dispatchSoon.call();
      liveUpdates?.add(events);
      this.updatePagesSoon.call();
      hasMore = events.length === EVENTS_AT_ONCE;
    }
  }

  private async dispatch(): Promise<void> {
    const lanes = [...this.lanes];
    const perLane = Math.max(...lanes.map(([, { mostReceivers }]) => mostReceivers));
    const due = await listDueReceivers(this.options.dataSource.manager, perLane);
    await Promise.all(
      lanes.map(([lane, queue]) => queue.fill(due.filter((of) => of.lane === lane))),
    );
  }
}
