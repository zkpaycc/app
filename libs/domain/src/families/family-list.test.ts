import { describe, expect, it } from 'vitest';
import { FamilyList } from './family-list.js';

describe('FamilyList', () => {
  const eip155 = { family: 'eip155' };
  const solana = { family: 'solana' };
  const sui = { family: 'sui' };
  const aptos = { family: 'aptos' };
  const openList = () => new FamilyList({ eip155, solana, sui });

  it('gives the entry of a family, and none for a family it does not know', () => {
    const list = openList();

    expect(list.get('solana')).toBe(solana);
    expect(list.get('aptos')).toBeUndefined();
    expect(list.get('toString')).toBeUndefined();
  });

  it('knows an added family until it is taken out again', () => {
    const list = openList();
    const remove = list.add(aptos);

    expect(list.get('aptos')).toBe(aptos);
    expect(list.all()).toEqual([eip155, solana, sui, aptos]);

    remove();
    expect(list.all()).toEqual([eip155, solana, sui]);
  });

  it('refuses a second entry for a family', () => {
    const list = openList();
    list.add(aptos);

    expect(() => list.add({ family: 'sui' })).toThrow('There is an entry for "sui" already');
    expect(() => list.add({ family: 'aptos' })).toThrow('There is an entry for "aptos" already');
  });

  it('refuses an entry under the name of another family', () => {
    expect(() => new FamilyList({ eip155, solana: sui, sui })).toThrow(
      'The entry for "solana" is for "sui"',
    );
  });
});
