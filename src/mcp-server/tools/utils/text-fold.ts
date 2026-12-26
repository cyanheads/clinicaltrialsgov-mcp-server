/**
 * @fileoverview Accent folding, regular-plural singularization, and the word
 * split shared by everything that compares registry text with a caller's: place
 * names, condition ranking, the unaccented spelling a condition is also searched
 * under, and adverse-event terms.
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

/**
 * Folded words ending in `s` that are singular, mass, or classical forms rather
 * than regular `-s` plurals: stripping `s` would leave a stem that collides with
 * unrelated words (`pancrea` inside `Pancreatitis`, `herpe` inside `Herpetic`,
 * `varice` inside `Varicella`).
 */
const NON_PLURAL_S = new Set([
  'ascites',
  'caries',
  'diabetes',
  'erysipelas',
  'facies',
  'faeces',
  'feces',
  'herpes',
  'measles',
  'meninges',
  'menses',
  'mumps',
  'pancreas',
  'psoas',
  'rabies',
  'rickets',
  'scabies',
  'series',
  'shingles',
  'species',
  'varices',
  'vertices',
]);

/** Longest word in `NON_PLURAL_S`, so long inputs skip Set hashing in O(1). */
const MAX_NON_PLURAL_S_CHARS = Math.max(...Array.from(NON_PLURAL_S, (w) => w.length));

/** Consonant + `-ies` (4-character tail). */
const CONSONANT_IES = /^[b-df-hj-np-tv-z]ies$/;

/**
 * Sibilant `-es` (up to 5-character tail; leaves `-aches` to strip `-s`). A
 * single `z` belongs to the singular: `sneezes` is `sneeze`, `buzzes` is `buzz`.
 */
const SIBILANT_ES = /(?:ss|sh|x|zz|[lnrt]ch)es$/;

/**
 * The plural of a noun in `-sis` or `-xis` (up to 7-character tail):
 * `metastases`, `diagnoses`, `prostheses`, `paralyses`, `crises`, `sepses`,
 * `urolithiases`, `epistaxes`. `diseases`, `phosphatases`, `relapses`, and
 * `reflexes` end in none of these.
 */
const SIS_PLURAL = /(?:(?:[^o]o|[^e]e|y|sta|ecta|hala|ia|cla|cri|schi|sep)s|(?:sta|yla|rhe)x)es$/;

/** The plural of a noun in `-us` (5-character tail): `viruses`, `sinuses`, but not `causes` or `spouses`. */
const US_PLURAL = /[^ao]uses$/;

/** Plurals of words in `-ose` and `-use` that `SIS_PLURAL` or `US_PLURAL` would read as another noun. */
const SE_PLURALS = new Set([
  'abuses',
  'closes',
  'disuses',
  'doses',
  'excuses',
  'fuses',
  'glucoses',
  'hoses',
  'misuses',
  'noses',
  'overdoses',
  'overuses',
  'poses',
  'purposes',
  'recluses',
  'refuses',
  'reuses',
  'roses',
  'underdoses',
]);

/** Longest word in `SE_PLURALS`, so long inputs skip Set hashing in O(1). */
const MAX_SE_PLURAL_CHARS = Math.max(...Array.from(SE_PLURALS, (w) => w.length));

/**
 * Regular English plural of a folded lowercase word reduced to its singular:
 * `burns` as `burn`, `allergies` as `allergy`, `abscesses` as `abscess`,
 * `headaches` as `headache`, `viruses` as `virus`. So is the plural of a noun in
 * `-sis` or `-xis`, `metastases` as `metastasis`: the registry files event terms
 * in both numbers (#263).
 * Leaves words under five characters (so four-letter acronyms such as `aids`
 * and `sars` and three-letter stems stay intact), non-`-s`, `-ss`/`-is`/`-us`,
 * and `NON_PLURAL_S` words unchanged. Never shortens a word below four
 * characters.
 */
export function singularOf(word: string): string {
  if (word.length < 5 || !word.endsWith('s')) return word;
  if (word.endsWith('ss') || word.endsWith('is') || word.endsWith('us')) return word;
  if (word.length <= MAX_NON_PLURAL_S_CHARS && NON_PLURAL_S.has(word)) return word;
  if (word.length <= MAX_SE_PLURAL_CHARS && SE_PLURALS.has(word)) return word.slice(0, -1);
  if (word.length >= 6 && CONSONANT_IES.test(word.slice(-4))) return `${word.slice(0, -3)}y`;
  if (SIS_PLURAL.test(word.slice(-7))) return `${word.slice(0, -2)}is`;
  if (word.length >= 6 && SIBILANT_ES.test(word.slice(-5))) return word.slice(0, -2);
  if (word.length >= 6 && US_PLURAL.test(word.slice(-5))) return word.slice(0, -2);
  return word.slice(0, -1);
}
