/**
 * @fileoverview Tests for page lists: the spellings a caller may write one in,
 * the pages of a document it covers, and the list an answer gives back.
 * @module tests/mcp-server/tools/utils/page-ranges
 */

import { describe, expect, it } from 'vitest';
import {
  formatPageList,
  pagesWithin,
  parsePageRanges,
} from '@/mcp-server/tools/utils/page-ranges.js';
import { cpuMicros, expectLinearGrowth } from '../../../helpers/cpu-timing.js';

describe('parsePageRanges', () => {
  it.each([
    ['82', [[82, 82]]],
    [' 82 ', [[82, 82]]],
    ['82-84', [[82, 84]]],
    ['82 - 84', [[82, 84]]],
    ['82–84', [[82, 84]]],
    ['82—84', [[82, 84]]],
    ['82\u221284', [[82, 84]]],
    ['84-82', [[82, 84]]],
    ['82 to 84', [[82, 84]]],
    ['82 through 84', [[82, 84]]],
    [
      '82-84, 90',
      [
        [82, 84],
        [90, 90],
      ],
    ],
    [
      '82;84 & 90',
      [
        [82, 82],
        [84, 84],
        [90, 90],
      ],
    ],
    [
      'Pages 82 and 90',
      [
        [82, 82],
        [90, 90],
      ],
    ],
    ['p. 82', [[82, 82]]],
    ['p82', [[82, 82]]],
    ['pp. 82-84', [[82, 84]]],
    ['page 82-page 84', [[82, 84]]],
    ['82,,', [[82, 82]]],
    [
      '[82, "90"]',
      [
        [82, 82],
        [90, 90],
      ],
    ],
  ])('reads %j', (list, ranges) => {
    expect(parsePageRanges(list)).toEqual(ranges.map(([from, to]) => ({ from, to })));
  });

  it.each([
    '0',
    '0-5',
    '-5',
    '82-',
    '-',
    ',',
    '82-84-86',
    '82 84',
    '1.5',
    '1e3',
    'all',
    'p',
    '82, x',
  ])('refuses %j', (list) => {
    expect(parsePageRanges(list)).toBeUndefined();
  });

  it('stays linear over a number and a blank run that no range ends', () => {
    expectLinearGrowth(parsePageRanges, (n) => `1${' '.repeat(n)}x`);
  }, 0);
});

describe('pagesWithin', () => {
  const pages = (list: string, total: number) => pagesWithin(parsePageRanges(list)!, total);

  it.each([
    ['82', 132, [82], false],
    ['3, 1-2, 2-4', 132, [1, 2, 3, 4], false],
    ['1-10, 2-3, 5', 6, [1, 2, 3, 4, 5, 6], true],
    ['131-140', 132, [131, 132], true],
    ['132', 132, [132], false],
    ['133', 132, [], true],
    ['5, 200', 132, [5], true],
    ['1-999999999', 3, [1, 2, 3], true],
    ['9'.repeat(400), 3, [], true],
  ])('covers %j of %i pages', (list, total, covered, pastEnd) => {
    expect(pages(list, total)).toEqual({ pages: covered, pastEnd });
  });

  it('walks a document once however many runs cover it', () => {
    const ranges = parsePageRanges('1-900,'.repeat(20_000))!;

    expect(pagesWithin(ranges, 900).pages).toHaveLength(900);
    // One walk per run would be 18 million pages, over a second.
    expect(cpuMicros(1, () => pagesWithin(ranges, 900))).toBeLessThan(200_000);
  }, 0);
});

describe('formatPageList', () => {
  it.each([
    [[], ''],
    [[7], '7'],
    [[7, 8], '7-8'],
    [[1, 2, 3, 5, 9, 10], '1-3, 5, 9-10'],
  ])('writes %j as %j', (pages, list) => {
    expect(formatPageList(pages)).toBe(list);
  });

  it('writes a list a caller can pass back', () => {
    const pages = [1, 5, 9, 10, 11, 23, 24, 104];

    expect(pagesWithin(parsePageRanges(formatPageList(pages))!, 104)).toEqual({
      pages,
      pastEnd: false,
    });
  });
});
