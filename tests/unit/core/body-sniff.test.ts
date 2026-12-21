import { describe, it, expect } from '@jest/globals';
import { startsLikeJson } from '../../../src/core/http/utils/body-sniff.js';

// The function stands in for /^\s*[{[]/ in res.send(): it must give the same
// answer for every string.
const reference = /^\s*[{[]/;

describe('startsLikeJson', () => {
  it('answers the ordinary bodies', () => {
    expect(startsLikeJson('{"a":1}')).toBe(true);
    expect(startsLikeJson('[1,2]')).toBe(true);
    expect(startsLikeJson('  \r\n\t{"a":1}')).toBe(true);
    expect(startsLikeJson('ok')).toBe(false);
    expect(startsLikeJson('15')).toBe(false);
    expect(startsLikeJson('')).toBe(false);
    expect(startsLikeJson('   ')).toBe(false);
    expect(startsLikeJson('x{')).toBe(false);
    expect(startsLikeJson('<html>{')).toBe(false);
  });

  it('agrees with the regular expression for every code unit in front of a brace', () => {
    for (let c = 0; c <= 0xffff; c++) {
      const ch = String.fromCharCode(c);
      for (const text of [ch, ch + '{', ch + '[', ch + ch + '{', ' ' + ch + '[', ch + 'x{']) {
        if (startsLikeJson(text) !== reference.test(text)) {
          throw new Error(`differs for U+${c.toString(16)} in ${JSON.stringify(text)}`);
        }
      }
    }
  });

  it('agrees with the regular expression on random text', () => {
    const alphabet = ' \t\n\r\v\f       　﻿{[]}x1"\u0085​';
    let seed = 12345;
    const next = () => (seed = (seed * 1103515245 + 12345) & 0x7fffffff);
    for (let i = 0; i < 20000; i++) {
      let text = '';
      const len = next() % 6;
      for (let k = 0; k < len; k++) text += alphabet[next() % alphabet.length];
      expect(startsLikeJson(text)).toBe(reference.test(text));
    }
  });
});
