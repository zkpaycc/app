import { describe, expect, it } from 'vitest';
import { cleanForeignText } from './foreign-text.js';

describe('cleanForeignText', () => {
  it('keeps a short line as it is', () => {
    expect(cleanForeignText('execution reverted: für heute zu')).toBe(
      'execution reverted: für heute zu',
    );
  });

  it('puts a space where characters stood that Postgres refuses or a terminal obeys', () => {
    expect(cleanForeignText('no\0thanks\r\n\u001b[31mreally\u007f\u009f')).toBe(
      'no thanks [31mreally ',
    );
  });

  it('keeps the first 500 characters', () => {
    expect(cleanForeignText(`${'a'.repeat(499)}bc`)).toBe(`${'a'.repeat(499)}b`);
  });

  it('leaves no half of a character behind', () => {
    expect(cleanForeignText(`${'a'.repeat(499)}\u{1f44b}`)).toBe(`${'a'.repeat(499)}\ufffd`);
  });
});
