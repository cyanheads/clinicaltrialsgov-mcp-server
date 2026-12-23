/**
 * @fileoverview Accent folding and the word split shared by everything that
 * compares registry text with a caller's: place names, condition ranking, the
 * unaccented spelling a condition is also searched under, and adverse-event
 * terms.
 * @module mcp-server/tools/utils/text-fold
 */

/**
 * Latin letters whose stroke or join is part of the letter, so decomposing them
 * removes nothing. ClinicalTrials.gov reads each as a letter of its own, so a
 * search for `Guðmundsson` does not find `Gudmundsson`.
 */
const UNDECOMPOSED = new Map([
  ['ß', 'ss'],
  ['ẞ', 'SS'],
  ['æ', 'ae'],
  ['Æ', 'AE'],
  ['œ', 'oe'],
  ['Œ', 'OE'],
  ['ø', 'o'],
  ['Ø', 'O'],
  ['ł', 'l'],
  ['Ł', 'L'],
  ['đ', 'd'],
  ['Đ', 'D'],
  ['ð', 'd'],
  ['Ð', 'D'],
  ['þ', 'th'],
  ['Þ', 'TH'],
  ['ħ', 'h'],
  ['Ħ', 'H'],
  ['ı', 'i'],
]);

/** A Latin letter that may carry an accent: an ASCII one only when a mark follows it. */
const ACCENTABLE = /[A-Za-z]\p{M}+|(?![A-Za-z])\p{Script=Latin}\p{M}*/gu;

/**
 * Every combining mark removed, those inside a composed letter included. The
 * text's own marks go first, so what is left to decompose carries none.
 */
export function withoutMarks(text: string): string {
  return text.replace(/\p{M}/gu, '').normalize('NFD').replace(/\p{M}/gu, '');
}

/**
 * The text with the accents taken off its Latin letters: `Sjögren` as
 * `Sjogren`, `Łódź` as `Lodz`, composed or not. Case, punctuation, spacing, and
 * every other script stay as written, so a result equal to its input means there
 * was nothing to take off. A digraph is never folded: `Sjoegren` stays itself.
 */
export function unaccentLatin(text: string): string {
  return text.replace(ACCENTABLE, (letter) => {
    const base = withoutMarks(letter);
    return UNDECOMPOSED.get(base) ?? base;
  });
}

/** One word of a text as `wordsOf` reads it, in its two spellings. */
export interface Word {
  /** The word without a possessive ending: `parkinson` for `Parkinson's`. */
  base: string;
  /** The word with one, joined on: `parkinsons`. Equal to `base` when it has none. */
  full: string;
}

/** Each apostrophe registry text and callers write, the registry's own HTML entity included. */
const APOSTROPHES = /&#39;|[´‘’\u02BB-\u02BF′＇]/g;

/** A run of letters, marks, and digits, with the possessive `'s` that ends it. */
const WORD = /([\p{L}\p{M}\p{N}]+)('s(?![\p{L}\p{M}\p{N}]))?/gu;

/** The name each Greek letter goes by where one stands alone, as in `β-thalassemia`. */
const GREEK_NAMES = new Map([
  ['α', 'alpha'],
  ['β', 'beta'],
  ['γ', 'gamma'],
  ['δ', 'delta'],
  ['ε', 'epsilon'],
  ['ζ', 'zeta'],
  ['η', 'eta'],
  ['θ', 'theta'],
  ['ι', 'iota'],
  ['κ', 'kappa'],
  ['λ', 'lambda'],
  ['μ', 'mu'],
  ['ν', 'nu'],
  ['ξ', 'xi'],
  ['ο', 'omicron'],
  ['π', 'pi'],
  ['ρ', 'rho'],
  ['σ', 'sigma'],
  ['ς', 'sigma'],
  ['τ', 'tau'],
  ['υ', 'upsilon'],
  ['φ', 'phi'],
  ['χ', 'chi'],
  ['ψ', 'psi'],
  ['ω', 'omega'],
]);

/** A lone Greek letter's name; NFKC reads its symbol forms, such as the micro sign, as the letter. */
function greekName(word: string): string | undefined {
  // Two code units at most: a mathematical alphanumeric letter takes both.
  return word.length > 2 ? undefined : GREEK_NAMES.get(word.normalize('NFKC'));
}

/**
 * A text's words for comparing one name with another, whatever case, accents,
 * and punctuation each was written with. A word is a run of letters, marks, and
 * digits in any script; a lone Greek letter is read as its name; and a
 * possessive keeps both spellings it stands for (`Word`), since the registry
 * files `Parkinson's`, `Parkinsons`, and `Parkinson` alike. No other trailing
 * `s` is taken off.
 */
export function wordsOf(text: string): Word[] {
  const folded = unaccentLatin(text.toLowerCase()).replace(APOSTROPHES, "'");
  return Array.from(folded.matchAll(WORD), ([, run = '', possessive]) => {
    const base = greekName(run) ?? run;
    return { base, full: possessive ? `${base}s` : base };
  });
}
