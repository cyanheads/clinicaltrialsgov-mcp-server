/**
 * @fileoverview Tests for decoding the characters a PDF sets in a picture font.
 * @module tests/services/study-documents/symbol-font
 */
import { describe, expect, it } from 'vitest';
import { decodeSymbolFont } from '@/services/study-documents/symbol-font.js';
import { expectLinearGrowth, LINE_BREAK_SHAPES } from '../../helpers/cpu-timing.js';

describe('decodeSymbolFont', () => {
  it.each([
    ['a threshold', 'BMI \uf0b3 30 and \uf0a3 45', 'BMI ≥ 30 and ≤ 45'],
    ['a tolerance and a factor', 'Day 7 \uf0b1 2, ALT 5 \uf0b4 ULN', 'Day 7 ± 2, ALT 5 × ULN'],
    ['Greek letters', '\uf062-blocker, \uf061 = 0.05, IFN-\uf067', 'β-blocker, α = 0.05, IFN-γ'],
    ['digits and spaces', 'Age \uf0b3\uf020\uf031\uf038 years', 'Age ≥ 18 years'],
    ['a minus', 'Grade 1\uf02d4', 'Grade 1−4'],
    ['a check mark inside a line', 'Physical examination \uf0fc', 'Physical examination ✓'],
  ])('decodes %s', (_, raw, decoded) => {
    expect(decodeSymbolFont(raw)).toBe(decoded);
  });

  it.each([
    ['at the very start', '\uf0a7 item', '• item'],
    ['after a line break', 'Criteria:\n\uf0a7 one\n\uf0a7 two', 'Criteria:\n• one\n• two'],
    ['behind an indent', 'Criteria:\n  \uf0d8 one', 'Criteria:\n  • one'],
    ['on a line of its own', '\uf0b7\nitem', '•\nitem'],
    ['at the code of a Greek letter', '\uf06c Elbow joint', '• Elbow joint'],
  ])('reads a list bullet %s', (_, raw, decoded) => {
    expect(decodeSymbolFont(raw)).toBe(decoded);
  });

  it('keeps an operator that opens a line, where a bullet would lose a threshold', () => {
    expect(decodeSymbolFont('\uf0b3 18 years\n\uf0a3 6 weeks\n\uf0b1 3 days')).toBe(
      '≥ 18 years\n≤ 6 weeks\n± 3 days',
    );
  });

  it('tells a checked box from an empty one, wherever it stands', () => {
    expect(decodeSymbolFont('\uf0a8 Approve \uf0a8 Disapprove\n\uf0fe Yes \uf0fd No')).toBe(
      '☐ Approve ☐ Disapprove\n☑ Yes ☒ No',
    );
  });

  it('reads the letter, not the bullet, inside a line', () => {
    expect(decodeSymbolFont('rate \uf06c per year')).toBe('rate λ per year');
  });

  it('leaves a code neither table holds, and every other character, as the PDF has it', () => {
    const text = 'a \uf0c5 b\n\uf0c5 c\n\uf0c5d, \ue123, naïve ≥ 安全性';
    expect(decodeSymbolFont(text)).toBe(text);
  });

  it.each([
    ...LINE_BREAK_SHAPES,
    ['one long indent with no symbol', (n: number) => `${' '.repeat(n)}x`],
    ['Unicode line separators', (n: number) => '\u2028'.repeat(n)],
    ['symbols alone', (n: number) => '\uf0b7'.repeat(n)],
    ['bullets throughout', (n: number) => ' \uf0a7 a\n'.repeat(n / 5)],
  ] as [string, (n: number) => string][])('stays linear on %s', { timeout: 0 }, (_, shape) => {
    expectLinearGrowth(decodeSymbolFont, shape);
  });
});
