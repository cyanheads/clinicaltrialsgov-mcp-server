/**
 * @fileoverview Tests for cleaning a PDF page's text and for the pages set apart
 * as textless, garbled, or a table of contents.
 * @module tests/services/study-documents/page-text
 */
import { describe, expect, it } from 'vitest';
import {
  cleanText,
  findContentsPages,
  findGarbledPages,
  findTextlessPages,
} from '@/services/study-documents/page-text.js';
import { expectLinearGrowth, LINE_BREAK_SHAPES } from '../../helpers/cpu-timing.js';

/** `length` characters of a page's own words, different for each `seed`. */
const own = (length: number, seed = 'a') => seed.repeat(length);

describe('cleanText', () => {
  it('writes every line break as \\n and decodes picture-font characters', () => {
    expect(cleanText('BMI \uf0b3 30\r\nor\r\uf0b7 27')).toBe('BMI ≥ 30\nor\n• 27');
  });

  it('puts U+FFFD for each control character and keeps tabs', () => {
    expect(cleanText('a\u0000b\u0003c\u000cd\u007fe\u0085f\tg')).toBe(
      'a\ufffdb\ufffdc\ufffdd\ufffde\ufffdf\tg',
    );
  });

  it('mends half a surrogate pair, which JSON and UTF-8 would write differently', () => {
    expect(cleanText('x\ud83dy')).toBe('x\ufffdy');
  });

  it('drops the blank lines around the text and keeps the first line’s indent', () => {
    expect(cleanText('  \n\n   Title\n\nBody\n \n')).toBe('   Title\n\nBody');
    expect(cleanText(' \n \n')).toBe('');
  });

  it.each([
    ...LINE_BREAK_SHAPES,
    ['spaces alone', (n: number) => ' '.repeat(n)],
    ['controls alone', (n: number) => '\u0003'.repeat(n)],
    ['half pairs alone', (n: number) => '\ud83d'.repeat(n)],
  ] as [string, (n: number) => string][])('stays linear on %s', { timeout: 0 }, (_, shape) => {
    expectLinearGrowth(cleanText, shape);
  });
});

describe('findTextlessPages', () => {
  it('counts a page under 50 characters, whitespace aside', () => {
    expect(findTextlessPages(['', own(49), `${own(25)} \n ${own(24)}`, own(50)])).toEqual([
      1, 2, 3,
    ]);
  });

  it('sets aside a header and footer that differ only by the page number', () => {
    const framed = (number: number, body: string) =>
      `Acme Pharmaceuticals, Inc. Protocol ACM-1234 Amendment 6\n${body}\nConfidential Page ${number} of 101`;
    const bodies = [own(400, 'a'), own(400, 'b'), '', own(400, 'c'), '1.1.3 Summary of Data'];
    expect(findTextlessPages(bodies.map((body, index) => framed(index + 9, body)))).toEqual([3, 5]);
  });

  it('sets aside headers that alternate between left and right pages', () => {
    const left = 'Left-hand running title of a clinical study protocol, version 3';
    const right = 'Right-hand running title of a clinical study protocol, version 3';
    const pages = [left, right, left, right, left, right].map((title, index) =>
      index === 3 ? title : `${title}\n${own(100, String.fromCharCode(97 + index))}`,
    );
    expect(findTextlessPages(pages)).toEqual([4]);
  });

  it('keeps a line that is on two pages only', () => {
    const shared = own(60, 's');
    expect(findTextlessPages([shared, shared, own(100, 'b')])).toEqual([]);
  });

  it('keeps a cover repeated through a file of several consent forms', () => {
    const cover = 'Consent to take part in a research study at the Example Medical Center';
    const pages = Array.from({ length: 12 }, (_, index) =>
      index % 4 === 0 ? cover : own(300, String.fromCharCode(97 + index)),
    );
    expect(findTextlessPages(pages)).toEqual([]);
  });

  it('keeps a page of visit procedures printed again for each visit', () => {
    // 601 characters, whitespace aside.
    const visit = `Visit procedures\n${Array.from({ length: 13 }, (_, line) => `• ${own(44, String.fromCharCode(97 + line))}`).join('\n')}\n•`;
    expect(visit.replace(/\s/g, '').length).toBe(601);
    expect(findTextlessPages([visit, visit, visit, visit])).toEqual([]);
  });

  it('still sets aside the longest form header, 494 characters over fifteen lines', () => {
    const lines = Array.from({ length: 15 }, (_, line) => own(33, String.fromCharCode(97 + line)));
    const header = lines.join('\n').slice(0, -1);
    expect(header.replace(/\s/g, '').length).toBe(494);
    const body = (seed: string) => `${header}\n${own(900, seed)}`;
    expect(findTextlessPages([body('p'), body('q'), body('r'), header])).toEqual([4]);
  });

  it('stays linear in pages that all repeat the same lines', { timeout: 0 }, () => {
    expectLinearGrowth(
      (text) => findTextlessPages(text.split('\f')),
      (n) => Array.from({ length: n / 20 }, () => 'Header 1\nFooter 2').join('\f'),
    );
  });
});

describe('findGarbledPages', () => {
  it('counts a page past one unmapped character in ten, whitespace aside', () => {
    const page = (bad: number, good: number) => `${'\ufffd '.repeat(bad)} \n ${own(good)}`;
    expect(findGarbledPages([page(10, 90), page(11, 89), page(0, 100), ''])).toEqual([2]);
  });

  it('counts a readable page with one line in a font that names no letters', () => {
    // Glyph numbers read as letters: "power ≥ 90% to show", where digits and signs name none.
    const line = 'WKHUH LV H[FHOOHQW SRZHU \ufffd \ufffd\ufffd\ufffd WR VKRZ';
    expect(findGarbledPages([`${own(3000)}\n${line}\n${own(3000)}`])).toEqual([1]);
  });

  it('leaves out a page whose list bullets name no letter', () => {
    expect(findGarbledPages([`${'\ufffd An item of the list\n'.repeat(12)}${own(500)}`])).toEqual(
      [],
    );
  });
});

describe('findContentsPages', () => {
  const entries = (count: number, line: (index: number) => string) =>
    Array.from({ length: count }, (_, index) => line(index + 1)).join('\n');

  it('counts a page of five dotted lines that each end in a page number', () => {
    const dotted = (index: number) => `${index}. Section........................ ${index * 7}`;
    expect(findContentsPages([entries(5, dotted), entries(4, dotted)])).toEqual([1]);
  });

  it.each([
    ['spaced dots', (index: number) => `${index}. Section . . . . . . . . . ${index}`],
    ['a spaced page number', (index: number) => `${index}. S e ct i o n ........ 1 ${index}`],
    ['a space after the number', (index: number) => `${index}. Section........${index}  `],
  ])('reads %s', (_, line) => {
    expect(findContentsPages([entries(6, line)])).toEqual([1]);
  });

  it.each([
    ['a blank to fill in', (index: number) => `${index}. Name ................................`],
    ['a sentence that trails off', (index: number) => `${index}. and so on...`],
    ['numbered criteria', (index: number) => `${index}. Age of at least ${index} years`],
  ])('does not take %s for an entry', (_, line) => {
    expect(findContentsPages([entries(12, line)])).toEqual([]);
  });

  it.each([
    ...LINE_BREAK_SHAPES,
    ['dots alone', (n: number) => '.'.repeat(n)],
    ['dots and spaces', (n: number) => '. '.repeat(n / 2)],
    ['digits alone', (n: number) => '7'.repeat(n)],
    ['short dotted lines with no number', (n: number) => '....... x\n'.repeat(n / 10)],
  ] as [string, (n: number) => string][])('stays linear on %s', { timeout: 0 }, (_, shape) => {
    expectLinearGrowth((text) => findContentsPages([text]), shape);
  });
});
