import { describe, expect, it } from 'vitest';
import { isReservedOfficialName } from '../src/lib/official-account';

describe('official account name reservation', () => {
  it.each([
    'Mboa Messenger',
    'MBOA.MESSENGER',
    'mboa_messenger',
    'mboa-messenger',
    'Ｍｂｏａ　Ｍｅｓｓｅｎｇｅｒ',
    'мbоа mesѕenger',
    'mboа messenger',
  ])('reserves normalized variant %s', (value) => {
    expect(isReservedOfficialName(value)).toBe(true);
  });

  it('does not reserve unrelated names', () => {
    expect(isReservedOfficialName('Mboa Community')).toBe(false);
  });
});
