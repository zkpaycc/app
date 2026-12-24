import { setImmediate } from 'node:timers/promises';

/** Knows when all requests to a scripted node are answered, so that a chosen one can come last. */
export class RequestQueue {
  private answering = 0;

  /** Counts as work until the body of the response has been read. */
  async serve(answer: () => Promise<Response>): Promise<Response> {
    this.answering += 1;
    try {
      const response = await answer();
      const readJson = response.json.bind(response);
      if (response.ok) this.answering += 1;
      return Object.assign(response, {
        json: () =>
          readJson().finally(() => {
            this.answering -= 1;
          }),
      });
    } finally {
      this.answering -= 1;
    }
  }

  /** Lets an answer come after all others that are on their way. */
  async waitForOthers(): Promise<void> {
    this.answering -= 1;
    do await setImmediate();
    while (this.answering > 0);
    this.answering += 1;
  }
}
