import { ApiDomainError } from '@app/domain';
import { describe, expect, it } from 'vitest';
import { z } from 'zod';
import { InputPipe, parseInput } from './input.js';

const schema = z.strictObject({
  name: z.string().min(1).max(5),
  limit: z.int().min(1).max(100).optional(),
  mode: z.enum(['live', 'test']).optional(),
  tags: z.array(z.string()).min(1).max(2).optional(),
  code: z.string().regex(/^\d+$/, 'must be digits, such as "10"').optional(),
  wallets: z.array(z.strictObject({ family: z.string() })).optional(),
});

function refusalOf(read: () => unknown): { message: string; param: string | undefined } {
  try {
    read();
  } catch (error) {
    if (error instanceof ApiDomainError && error.status === 400) {
      return { message: error.message, param: error.param };
    }
    throw error;
  }
  throw new Error('The input was accepted');
}

describe('parseInput', () => {
  it('gives the checked value back', () => {
    expect(parseInput(schema, { name: 'Shop', limit: 5 })).toEqual({ name: 'Shop', limit: 5 });
  });

  it.each([
    [{}, 'name', 'name is required.'],
    [{ name: 7 }, 'name', 'name must be text.'],
    [{ name: '' }, 'name', 'name must have at least 1 character.'],
    [{ name: 'abcdef' }, 'name', 'name must have at most 5 characters.'],
    [{ name: 'a', limit: 500 }, 'limit', 'limit must be at most 100.'],
    [{ name: 'a', limit: 0 }, 'limit', 'limit must be at least 1.'],
    [{ name: 'a', limit: 1.5 }, 'limit', 'limit must be a whole number.'],
    [{ name: 'a', mode: 'both' }, 'mode', 'mode must be "live" or "test".'],
    [{ name: 'a', tags: [] }, 'tags', 'tags must have at least 1 entry.'],
    [{ name: 'a', tags: ['a', 'b', 'c'] }, 'tags', 'tags must have at most 2 entries.'],
    [{ name: 'a', tags: 'a' }, 'tags', 'tags must be a list.'],
    [{ name: 'a', code: 'x' }, 'code', 'code must be digits, such as "10".'],
    [{ name: 'a', wallets: [{ family: 1 }] }, 'wallets[0].family', 'wallets[0].family must be text.'],
    [{ name: 'a', nmae: 'b' }, 'nmae', 'This route does not take "nmae".'],
    [
      { name: 'a', wallets: [{ family: 'x', adress: 'y' }] },
      'wallets[0].adress',
      'This route does not take "wallets[0].adress".',
    ],
  ])('refuses %j and names the field', (input, param, message) => {
    expect(refusalOf(() => parseInput(schema, input))).toEqual({ param, message });
  });

  it.each([undefined, null, 'text', ['a'], 7])('asks for an object instead of %j', (input) => {
    expect(refusalOf(() => parseInput(schema, input))).toEqual({
      param: undefined,
      message: 'Send a JSON object, with the header "content-type: application/json".',
    });
  });

  it('names a field inside the part of the request it was given', () => {
    expect(refusalOf(() => parseInput(schema, { name: 7 }, 'params')).param).toBe('params.name');
  });
});

describe('InputPipe', () => {
  const pipe = new InputPipe();

  it('names a path parameter that has the wrong form', () => {
    const refusal = refusalOf(() =>
      pipe.transform('7', { type: 'param', data: 'id', schema: z.uuid('must be a uuid') }),
    );

    expect(refusal).toEqual({ param: 'id', message: 'id must be a uuid.' });
  });

  it('leaves values alone that have no schema', () => {
    const request = { any: 'thing' };

    expect(pipe.transform(request, { type: 'custom' })).toBe(request);
  });
});
