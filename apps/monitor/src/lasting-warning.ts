import type { StructuredLogger } from '@app/domain';

/** Reports a condition that can last for many passes on `firstReported` and on every tenth. */
export class LastingWarning {
  private passes = 0;

  constructor(
    private readonly logger: StructuredLogger,
    private readonly message: string,
    private readonly firstReported = 1,
  ) {}

  report(fields: Readonly<Record<string, unknown>>): void {
    this.passes += 1;
    const isTenth = this.passes > this.firstReported && this.passes % 10 === 0;
    if (this.passes !== this.firstReported && !isTenth) return;
    this.logger.warn(this.message, { ...fields, consecutive_passes: this.passes });
  }

  clear(): void {
    this.passes = 0;
  }
}
