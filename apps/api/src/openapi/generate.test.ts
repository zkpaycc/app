import type { OpenAPIObject } from '@nestjs/swagger';
import { beforeAll, describe, expect, it } from 'vitest';
import { buildOpenApiDocument } from './generate.js';

function sentencesIn(node: unknown): string[] {
  if (typeof node !== 'object' || node === null) return [];
  return Object.entries(node).flatMap(([key, value]) =>
    typeof value === 'string' && ['summary', 'description', 'name'].includes(key)
      ? [value]
      : sentencesIn(value),
  );
}

describe('buildOpenApiDocument', () => {
  let document: OpenAPIObject;

  beforeAll(async () => {
    document = await buildOpenApiDocument();
  });

  it('says what zkpay is and where the guides are, for a reader who finds this document first', () => {
    expect(document.info.description).toMatch(
      /^zkpay is software for taking crypto payments\. Your customer pays a contract that can only pay you, and zkpay never holds or controls the money\. /,
    );
    expect(document.externalDocs?.url).toBe('https://docs.zkpay.cc');
  });

  it('calls the money that reaches a merchant a forward', () => {
    expect(sentencesIn(document).filter((text) => /payout|settlement|sweep/i.test(text))).toEqual([]);
  });
});
