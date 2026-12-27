/**
 * @fileoverview Finds a caller's words in the text of a PDF, page by page: what
 * counts as the same text, where a match may start and end, and the passage it
 * is shown in.
 * @module mcp-server/tools/utils/document-search
 */
import { singularOf, unaccentLatin } from './text-fold.js';

/** A page's text as matching reads it, with the source index each folded character came from. */
interface FoldedText {
  at: number[];
  text: string;
}

/** Lines of one page that hold one or more matches, with the lines asked for around them. */
export interface Passage {
  /** Matches in these lines, of every term. */
  matches: number;
  page: number;
  /** The terms found in these lines, as the caller wrote them. */
  terms: string[];
  text: string;
}

/** What one term found across the pages searched. */
export interface TermCount {
  matches: number;
  /** The pages holding it, ascending. */
  pages: number[];
  term: string;
}

const HYPHEN = /[-\u2010-\u2015\u2212\ufe63\uff0d]/;
/** What may stand between two characters of a match: whitespace, hyphens, and invisible marks such as a soft hyphen. */
const GAP = /[\s\p{Cf}\-\u2010-\u2015\u2212\ufe63\uff0d]/u;
const WORD_CHAR = /[\p{L}\p{M}\p{N}]/u;
const WORD_RUN = /[\p{L}\p{N}]+/gu;
/**
 * Accents and vowel points, which a word is read without. Left out are the marks
 * that make another letter, as in Thai, Hindi, and Japanese (が is not か), and
 * U+0338, which negates the sign it crosses.
 */
const ACCENTS = /[\u0300-\u0337\u0339-\u036f\u0591-\u05c7\u064b-\u065f\u0670]/g;
/**
 * Scripts where the characters around a word say nothing about where it starts:
 * written without spaces, or with articles, prepositions, and particles joined to it.
 */
const JOINED_SCRIPT =
  /[\p{Script=Han}\p{Script=Hiragana}\p{Script=Katakana}\p{Script=Thai}\p{Script=Lao}\p{Script=Khmer}\p{Script=Myanmar}\p{Script=Hangul}\p{Script=Hebrew}\p{Script=Arabic}]/u;
/**
 * Letters in a row from which a run is read as several words the PDF prints without
 * spaces (`thesamplesizeforthestudyis`), so a match may start inside it. A few single
 * words are as long (`esophagogastroduodenoscopy`), and are matched inside as well.
 */
const RUN_TOGETHER_CHARS = 22;
/**
 * Mean length of a page's words under which the PDF prints spaces inside them
 * (`S a m pl e Si z e`). Such pages stay under 1.5; a page of a visit table, all
 * numbers and marks, comes to 2 or more.
 */
const SPACED_OUT_WORD_CHARS = 1.8;
/** Words a page needs before their mean length says anything. */
const SPACED_OUT_MIN_WORDS = 20;
/** A term this short is an abbreviation as often as a word, and matches whole words only. */
const SHORT_TERM_CHARS = 3;
/** Words of up to four letters whose `s` makes no plural of the letters before it. */
const NOT_PLURALS = new Set(
  'aids as axis bias bus does gas has his is its less loss mass pass plus pus sars this thus us was yes'.split(
    ' ',
  ),
);
/** The other number of a word whose plural no ending shows: `exclusion criterion 4`, `a pregnant woman`. */
const IRREGULAR = new Map([
  ['criteria', 'criterion'],
  ['criterion', 'criteria'],
  ['woman', 'women'],
  ['women', 'woman'],
]);
const QUOTES = new Map([
  ['‘', "'"],
  ['’', "'"],
  ['‛', "'"],
  ['ʼ', "'"],
  ['´', "'"],
  ['`', "'"],
  ['′', "'"],
  ['“', '"'],
  ['”', '"'],
  ['„', '"'],
  ['‟', '"'],
  ['″', '"'],
]);

/**
 * What stands before the point of a decimal written without its zero (`p < .05`).
 * After a letter, a bracket, or another point, the point ends a sentence, stands
 * before a footnote mark, or leads to a page number.
 */
const OPENS_DECIMAL = /[\s(<>=≤≥±~/-]/;

const isDigit = (c: string | undefined) => c !== undefined && c >= '0' && c <= '9';

/** Whether a page's PDF prints spaces inside words, so that a space says nothing about where one ends. */
function isSpacedOut(source: string): boolean {
  let words = 0;
  let chars = 0;
  for (const [word] of source.matchAll(WORD_RUN)) {
    words++;
    chars += word.length;
  }
  return words >= SPACED_OUT_MIN_WORDS && chars < words * SPACED_OUT_WORD_CHARS;
}

/** One character past ASCII letters and digits as matching reads it. A sign keeps what makes it one: `≠` is not `=`. */
function foldChar(char: string): string {
  if (char < '\u0080') return char.toLowerCase();
  return unaccentLatin(char.normalize(/\p{S}/u.test(char) ? 'NFKC' : 'NFKD').replace(ACCENTS, ''))
    .normalize('NFC')
    .toLowerCase()
    .replace(/\s/g, '');
}

/**
 * Case, accents, ligatures, sub- and superscript forms, and quote style folded;
 * whitespace, line breaks, and hyphens dropped, so a phrase matches across a line
 * break, a hyphenated word, and a PDF that prints a space inside words or none
 * between them. Between two digits they stay, as one hyphen or one space, since
 * they part two numbers: `10-15` is not `1015`, nor is a table's `4 8` week `48`.
 *
 * @param spacedOut - The text prints spaces inside numbers too, so a space parts none.
 */
function foldText(source: string, spacedOut: boolean): FoldedText {
  const at: number[] = [];
  let text = '';
  // Kept beside `text`: reading the end of a string being built copies all of it.
  let afterDigit = false;
  for (let i = 0; i < source.length; i++) {
    const code = source.charCodeAt(i);
    // ASCII letters and digits, the bulk of every page, need no lookup.
    if ((code >= 97 && code <= 122) || (code >= 48 && code <= 57)) {
      text += source[i];
      at.push(i);
      afterDigit = code <= 57;
      continue;
    }
    const char = String.fromCodePoint(source.codePointAt(i) ?? 0);
    let folded: string;
    let end = i + char.length;
    if (GAP.test(char)) {
      let hyphen = HYPHEN.test(char);
      for (; GAP.test(source[end] ?? ''); end++) hyphen ||= HYPHEN.test(source[end] ?? '');
      const parts = afterDigit && isDigit(source[end]);
      folded = !parts ? '' : hyphen ? '-' : spacedOut ? '' : ' ';
    } else {
      folded = QUOTES.get(char) ?? foldChar(char);
    }
    if (folded) afterDigit = isDigit(folded.at(-1));
    for (let k = 0; k < folded.length; k++) at.push(i);
    text += folded;
    i = end - 1;
  }
  return { at, text };
}

/** A term without the quotation marks some callers put around a phrase. */
function unquoted(term: string): string {
  const trimmed = term.trim();
  const [open = '', close = ''] = [trimmed[0], trimmed.at(-1)].map((c = '') => QUOTES.get(c) ?? c);
  return trimmed.length > 2 && open === close && /["']/.test(open) ? trimmed.slice(1, -1) : trimmed;
}

/**
 * A word in the singular, short plurals included: `AEs` as `AE`, `arms` as `arm`.
 * `singularOf` leaves those alone, since a term that short may be an abbreviation;
 * here its case tells, and the stem then matches whole words only.
 */
function singularWord(word: string): string {
  const lower = word.toLowerCase();
  const singular = singularOf(lower);
  if (singular !== lower) return singular;
  const plural =
    /^\p{Lu}{2,}s$/u.test(word) ||
    (word.length === 4 &&
      lower.endsWith('s') &&
      word !== word.toUpperCase() &&
      !NOT_PLURALS.has(lower));
  return plural ? word.slice(0, -1) : word;
}

/**
 * The other ways documents print the numbers of a term: `1500` as `1,500`, `0.05`
 * as `.05`, and each back. `0,05` is read as `0.05` too, but no other comma as a
 * decimal point, nor a point as one of thousands: in English `0,12` can be two
 * weeks of a list, and `1.500` is one and a half.
 */
function otherNumbers(form: string): string[] {
  return [
    form.replace(/(?<![\d.,])\d{1,3}(?:,\d{3}){1,3}(?!,?\d)/g, (n) => n.replaceAll(',', '')),
    form.replace(/(?<![\p{L}\d.,])\d{4,9}(?!\d)/gu, (n) => n.replace(/\B(?=(?:\d{3})+$)/g, ',')),
    form.replace(/(?<![\p{L}\d.,])0(?=\.\d)/gu, ''),
    form.replace(/(?<![\p{L}\d.])(?=\.\d)/gu, '0'),
    form.replace(/(?<![\p{L}\d.,])0\.(?=0\d)/gu, '0,'),
    form.replace(/(?<![\p{L}\d.,])0,(?=0\d)/gu, '0.'),
  ];
}

/** One way a term is looked for. */
interface Spelling {
  /** Typed in capitals, as an abbreviation is. */
  capitals: boolean;
  /** Given a comma of thousands here, which no space may follow: `1, 500` is two numbers. */
  grouped: boolean;
  short: boolean;
  /** As `foldText` writes it. */
  text: string;
}

/**
 * The spellings one term is looked for in: as written, in the other number of
 * its last word where that is not the start of it (`endpoints` finds `endpoint`,
 * `biopsy` finds `biopsies`, `analysis` finds `analyses`), and each of those
 * with its figures printed the other ways (otherNumbers).
 */
function spellingsOf(term: string, spacedOut: boolean): Spelling[] {
  const phrase = unquoted(term);
  let cut = phrase.length;
  while (cut > 0 && /[\p{L}\p{M}]/u.test(phrase[cut - 1] ?? '')) cut--;
  const stem = phrase.slice(0, cut);
  const last = phrase.slice(cut);
  const forms = [phrase, stem + singularWord(last)];
  if (/[sx]is$/i.test(last)) forms.push(`${stem}${last.slice(0, -2)}es`);
  if (/[^aeiou]y$/i.test(last)) forms.push(`${stem}${last.slice(0, -1)}ies`);
  const irregular = IRREGULAR.get(last.toLowerCase());
  if (irregular) forms.push(stem + irregular);
  const spellings = new Map(
    forms
      .flatMap((form) => [form, ...otherNumbers(form)])
      .map((form) => {
        const { text } = foldText(form, spacedOut);
        const capitals = /\p{Lu}/u.test(form) && !/\p{Ll}/u.test(form);
        const grouped = /\d,\d{3}/.test(form) && !phrase.includes(',');
        return [text, { capitals, grouped, short: text.length <= SHORT_TERM_CHARS, text }];
      }),
  );
  spellings.delete('');
  return [...spellings.values()];
}

/** Whether a term has any letter or digit to match on. */
export function isSearchable(term: string): boolean {
  return /[\p{L}\p{N}]/u.test(foldText(term, false).text);
}

/** Whether RUN_TOGETHER_CHARS letters or more run on around `index`. Looks no further than that in either direction. */
function isRunTogether(source: string, index: number): boolean {
  let start = index;
  let end = index;
  while (end - start < RUN_TOGETHER_CHARS && WORD_CHAR.test(source[start - 1] ?? '')) start--;
  while (end - start < RUN_TOGETHER_CHARS && WORD_CHAR.test(source[end] ?? '')) end++;
  return end - start >= RUN_TOGETHER_CHARS;
}

/** Whether the digits at `from` go on a number begun before them: the `5` of `15`, `2.5`, or `.5`, the `500` of `1,500`. */
function goesOnNumber(source: string, from: number): boolean {
  const before = source[from - 1];
  if (isDigit(before)) return true;
  if (!isDigit(source[from - 2])) {
    return before === '.' && OPENS_DECIMAL.test(source[from - 2] ?? ' ');
  }
  const digits = source.slice(from, from + 4);
  // No more than three digits, so that the year of 12.05.2021 is a number of its own.
  return (
    (before === '.' && /^\d{1,3}(?!\d)/.test(digits)) ||
    (before === ',' && /^\d{3}(?!\d)/.test(digits))
  );
}

/** Whether a match may start at `from`: at the start of a word or number, or where letters and digits meet (`10mg/kg`). */
function startsWord(source: string, from: number, short: boolean): boolean {
  const first = source[from] ?? '';
  const before = source[from - 1] ?? '';
  if (isDigit(first) && goesOnNumber(source, from)) return false;
  if (first === '.' && /^\.[^\p{L}\p{N}]*\d/u.test(source.slice(from, from + 6)))
    return isDigit(source[from + 1]) && OPENS_DECIMAL.test(source[from - 1] ?? ' ');
  if (!WORD_CHAR.test(first) || !WORD_CHAR.test(before)) return true;
  if (JOINED_SCRIPT.test(first) || JOINED_SCRIPT.test(before)) return true;
  if (!short && isDigit(first) !== isDigit(before)) return true;
  return isRunTogether(source, from);
}

/** Whether the number that `matched` ends with goes on in `after`: the `.5` of `1500.5`, the `,300` of `1,200,300`. */
function numberGoesOn(matched: string, after: string, short: boolean): boolean {
  // A point after a year or after another point parts a date, a citation, or a section number.
  const whole = short || !(matched.includes('.') || /^(?:19|20)\d\d$/.test(matched));
  if (whole && /^\.\d/.test(after)) return true;
  return /^,\d{3}(?!\d)/.test(after) && !/\d{4}$/.test(matched);
}

/**
 * Whether a match may end at `to`. A term that is a number ends where the number
 * does, and any term's last figure whole (`day 1` is not `day 14`); a longer
 * term may stop inside a word, as `endpoint` in `endpoints`, and a short one only
 * before a plural `s`.
 */
function endsWord(source: string, from: number, to: number, short: boolean): boolean {
  const last = source[to] ?? '';
  const after = source.slice(to + 1, to + 6);
  if (isDigit(last) && isDigit(after[0])) return false;
  if (isDigit(last)) {
    const matched = source.slice(from, to + 1);
    if ((short || /^[\d\s.,]+$/.test(matched)) && numberGoesOn(matched, after, short)) return false;
  }
  if (!short) return true;
  if (!WORD_CHAR.test(last) || !WORD_CHAR.test(after[0] ?? '') || JOINED_SCRIPT.test(last))
    return true;
  if (isRunTogether(source, from)) return true;
  if (!/^s/i.test(after) || WORD_CHAR.test(after[1] ?? '')) return false;
  const letters = source.slice(from, to + 1);
  // Capitals and a small s are a plural whatever they spell: HAs, not has.
  if (/^\p{Lu}{2,}$/u.test(letters) && after[0] === 's') return true;
  return !NOT_PLURALS.has(`${letters}s`.toLowerCase());
}

/** Every place on one page a term stands, as source ranges in reading order. */
function locate(
  source: string,
  folded: FoldedText,
  spellings: readonly Spelling[],
  spacedOut: boolean,
): Array<[number, number]> {
  const ends = new Map<number, number>();
  for (const { capitals, grouped, short, text } of spellings) {
    for (let i = folded.text.indexOf(text); i >= 0; ) {
      const from = folded.at[i] ?? 0;
      const to = folded.at[i + text.length - 1] ?? from;
      // Where the PDF shows no word's edges, capitals alone tell ITT from the letters of committee.
      const lost =
        short &&
        capitals &&
        /\p{Ll}/u.test(source.slice(from, to + 1)) &&
        (spacedOut || isRunTogether(source, from));
      const apart = grouped && /\d,\s/.test(source.slice(from, to + 1));
      const stands =
        !lost && !apart && startsWord(source, from, short) && endsWord(source, from, to, short);
      if (stands) ends.set(from, Math.max(to, ends.get(from) ?? 0));
      i = folded.text.indexOf(text, i + (stands ? text.length : 1));
    }
  }
  return [...ends].sort(([a], [b]) => a - b);
}

/** One place a term stands on a page. */
interface Hit {
  from: number;
  term: string;
  to: number;
}

/** A page's hits, in reading order, as the lines around them. Hits whose lines touch share a passage. */
function passagesOf(
  page: number,
  text: string,
  hits: readonly Hit[],
  contextLines: number,
): Passage[] {
  const lines = text.split('\n');
  /** The line holding `index`, looking on from the line `at`. */
  const seek = (at: { line: number; start: number }, index: number) => {
    let { line, start } = at;
    for (let next = start + (lines[line]?.length ?? 0) + 1; next <= index; ) {
      line++;
      start = next;
      next += (lines[line]?.length ?? 0) + 1;
    }
    return { line, start };
  };
  const spans: Array<{ first: number; last: number; matches: number; terms: Set<string> }> = [];
  let at = { line: 0, start: 0 };
  for (const { from, term, to } of hits) {
    at = seek(at, from);
    const first = Math.max(0, at.line - contextLines);
    const last = Math.min(lines.length - 1, seek(at, to).line + contextLines);
    const open = spans.at(-1);
    if (open && first <= open.last + 1) {
      open.last = Math.max(open.last, last);
      open.matches++;
      open.terms.add(term);
    } else {
      spans.push({ first, last, matches: 1, terms: new Set([term]) });
    }
  }
  return spans.map(({ first, last, matches, terms }) => ({
    page,
    terms: [...terms],
    matches,
    text: lines.slice(first, last + 1).join('\n'),
  }));
}

/**
 * Look for each term in the given pages. A phrase is looked for within one page:
 * a running header or footer stands between the end of one and the start of the next.
 */
export function searchPages(
  pages: ReadonlyArray<{ page: number; text: string }>,
  terms: readonly string[],
  contextLines: number,
): { passages: Passage[]; terms: TermCount[] } {
  const wanted = terms.map((term) => ({
    count: { term, matches: 0, pages: [] } as TermCount,
    spellings: spellingsOf(term, false),
    spacedOutSpellings: spellingsOf(term, true),
  }));
  const passages = pages.flatMap(({ page, text }) => {
    const spacedOut = isSpacedOut(text);
    const folded = foldText(text, spacedOut);
    const hits = wanted.flatMap(({ count, spacedOutSpellings, spellings }) => {
      const found = locate(text, folded, spacedOut ? spacedOutSpellings : spellings, spacedOut);
      if (found.length > 0) {
        count.matches += found.length;
        count.pages.push(page);
      }
      return found.map(([from, to]) => ({ from, term: count.term, to }));
    });
    return passagesOf(
      page,
      text,
      hits.sort((a, b) => a.from - b.from),
      contextLines,
    );
  });
  return { passages, terms: wanted.map(({ count }) => count) };
}
