import { createHash, randomInt } from 'node:crypto';

const KEY_PATTERN = /^zk_(live|test)_([0-9A-Za-z]{8})_[0-9A-Za-z]{32}$/;
const ALPHABET = '0123456789ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz';

export interface ApiKeyToken {
  readonly prefix: string;
  readonly fullKey: string;
  readonly secretHash: Buffer;
}

export function generateApiKeyToken(testMode: boolean): ApiKeyToken {
  const prefix = randomText(8);
  const fullKey = `zk_${testMode ? 'test' : 'live'}_${prefix}_${randomText(32)}`;
  return { prefix, fullKey, secretHash: hashApiKey(fullKey) };
}

export interface ParsedApiKey {
  readonly prefix: string;
  readonly testMode: boolean;
}

export function parseApiKey(text: string): ParsedApiKey | null {
  const [, mode, prefix] = KEY_PATTERN.exec(text) ?? [];
  return prefix === undefined ? null : { prefix, testMode: mode === 'test' };
}

export function hashApiKey(fullKey: string): Buffer {
  return createHash('sha256').update(fullKey, 'utf8').digest();
}

function randomText(length: number): string {
  return Array.from({ length }, () => ALPHABET.charAt(randomInt(ALPHABET.length))).join('');
}
