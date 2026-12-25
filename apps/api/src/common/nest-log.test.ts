import { createLogger } from '@app/domain';
import { Logger } from '@nestjs/common';
import { afterAll, beforeEach, describe, expect, it } from 'vitest';
import { nestLogInto } from './nest-log.js';

describe('nestLogInto', () => {
  let lines: unknown[];

  beforeEach(() => {
    lines = [];
    const sink = (line: string): void => void lines.push(JSON.parse(line));
    Logger.overrideLogger(nestLogInto(createLogger('api', { sink })));
  });

  afterAll(() => {
    Logger.overrideLogger(false);
  });

  it('writes a warning and an error of Nest as lines of our log', () => {
    const nest = new Logger('Router');

    nest.warn('Two routes have the same path');
    nest.error(new Error('Could not start'));

    expect(lines).toMatchObject([
      { severity: 'WARNING', warning: 'Two routes have the same path', context: 'Router' },
      { severity: 'ERROR', error: { message: 'Could not start' }, context: 'Router' },
    ]);
  });

  it('leaves out what Nest tells about a normal start', () => {
    new Logger('Router').log('Mapped {/v2/payments, POST} route');

    expect(lines).toEqual([]);
  });
});
