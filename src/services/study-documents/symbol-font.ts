/**
 * @fileoverview Unicode for the characters a PDF leaves in the private use area
 * because they are set in a picture font. Word processors write `≥`, `≤`, `±`,
 * list bullets, and check boxes this way, so an eligibility criterion reads
 * `BMI \uf0b3 30` until they are decoded.
 * @module services/study-documents/symbol-font
 */

/** Characters the Symbol font draws at their own ASCII codes. */
const SAME_AS_ASCII = ' !#%&()+,./0123456789:;<=>?[]_{|}';

/** What each other code stands for in the characters protocols use. */
const SYMBOL_CODES = new Map([
  ...Array.from(SAME_AS_ASCII, (char): [number, string] => [char.charCodeAt(0), char]),
  [0x2d, '\u2212'],
  [0x44, 'Δ'],
  [0x46, 'Φ'],
  [0x53, 'Σ'],
  [0x57, 'Ω'],
  [0x61, 'α'],
  [0x62, 'β'],
  [0x63, 'χ'],
  [0x64, 'δ'],
  [0x65, 'ε'],
  [0x66, 'φ'],
  [0x67, 'γ'],
  [0x68, 'η'],
  [0x6b, 'κ'],
  [0x6c, 'λ'],
  [0x6d, 'μ'],
  [0x70, 'π'],
  [0x72, 'ρ'],
  [0x73, 'σ'],
  [0x74, 'τ'],
  [0x77, 'ω'],
  [0x7e, '\u223c'],
  [0xa3, '≤'],
  [0xa5, '∞'],
  [0xac, '←'],
  [0xad, '↑'],
  [0xae, '→'],
  [0xaf, '↓'],
  [0xb0, '°'],
  [0xb1, '±'],
  [0xb3, '≥'],
  [0xb4, '×'],
  [0xb7, '•'],
  [0xb8, '÷'],
  [0xb9, '≠'],
  [0xbb, '≈'],
  [0xd2, '®'],
  [0xd3, '©'],
  [0xd4, '™'],
  [0xe2, '®'],
  [0xe3, '©'],
  [0xe4, '™'],
  // Wingdings, at codes Symbol gives to nothing a line of text holds.
  [0x6f, '☐'],
  [0xa8, '☐'],
  [0xe0, '→'],
  [0xf0, '⇨'],
  [0xfb, '✗'],
  [0xfc, '✓'],
  [0xfd, '☒'],
  [0xfe, '☑'],
]);

/**
 * What a code stands for where it opens a line before a space: the bullets of
 * Symbol and Wingdings, some at the codes of Symbol's letters (0x6c is `λ` inside
 * a line), and the shadowed box of a check list, which is `θ` in Symbol and so is
 * decoded only here.
 */
const LINE_OPENERS = new Map([
  ...[0x6c, 0x6e, 0x75, 0x76, 0x77, 0x9f, 0xa7, 0xb7, 0xd8, 0xe8].map((code): [number, string] => [
    code,
    '•',
  ]),
  [0x71, '❑'],
]);

/** A picture-font character: one that opens a line before a space, with its indent, or any other. */
const SYMBOL_CHAR = /^([^\S\r\n\u2028\u2029]*)([\uf020-\uf0ff])(?=\s)|[\uf020-\uf0ff]/gm;

/** Text with its picture-font characters decoded. One neither table holds stays as the PDF has it. */
export function decodeSymbolFont(text: string): string {
  return text.replace(SYMBOL_CHAR, (match: string, indent = '', opener?: string) => {
    const code = (opener ?? match).charCodeAt(0) - 0xf000;
    const decoded = (opener && LINE_OPENERS.get(code)) ?? SYMBOL_CODES.get(code);
    return decoded === undefined ? match : `${indent}${decoded}`;
  });
}
