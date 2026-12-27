/**
 * @fileoverview What a tool does to text before ClinicalTrials.gov reads it, and
 * what it tells the caller about how that text is read: characters the registry
 * indexes under another form, blank `RANGE[]` sides and dates no calendar has,
 * accents that narrow a match, and an NCT ID that switches every other filter
 * off.
 * @module mcp-server/tools/utils/query-text
 */

import type { Context } from '@cyanheads/mcp-ts-core';
import { type AreaLookup, normalizeAreaNames } from '@/services/clinical-trials/field-search.js';
import {
  expandCoteDIvoire,
  firstBlankRangeSide,
  firstImpossibleDate,
  joinOperands,
  quoteSexAll,
} from './expression-syntax.js';
import { searchCountryField } from './location-query.js';
import { isExpression, quoteQueryTerm } from './query-helpers.js';
import { unaccentLatin } from './text-fold.js';

/** Curly and modifier-letter apostrophes; the registry indexes `'`. */
const APOSTROPHES = /[\u02BB-\u02BF\u2018\u2019\uFF07]/g;

/** Spaces that no whitespace test sees (U+200B), or that match nothing inside a word (U+202F). */
const UNSEEN_SPACES = /[\u200B\u202F]/g;

/**
 * Characters that show as nothing and make a word match nothing: the soft
 * hyphen, joiners, directional marks, variation selectors, the byte order mark,
 * and tags.
 */
const INVISIBLE =
  /\u00AD|\u034F|\u061C|[\u180B-\u180E]|[\u200C-\u200F]|[\u202A-\u202E]|[\u2060-\u2064]|[\u2066-\u206F]|[\uFE00-\uFE0F]|\uFEFF|\u{E0001}|[\u{E0020}-\u{E007F}]|[\u{E0100}-\u{E01EF}]/gu;

/** A run of combining marks longer than any script writes, which is not composed. */
const LONG_MARK_RUN = /\p{M}{31}/u;

const LEFT_CURLY_QUOTE = '\u201c';
const RIGHT_CURLY_QUOTE = '\u201d';

/**
 * Rewrite each closed, non-empty `“`…`”` pair outside straight `"…"` and `[…]`
 * to straight `"…"`. Pairs containing `"`, another `“`/`”`, or ending in an odd
 * run of backslashes stay untouched so no rewrite can split an existing phrase
 * or produce an unclosed straight quote (which upstream rejects with HTTP 400).
 * Single-pass linear time (#256).
 */
function rewriteCurlyDoubleQuotes(text: string): string {
  if (!text.includes(LEFT_CURLY_QUOTE) || !text.includes(RIGHT_CURLY_QUOTE)) return text;

  const parts: string[] = [];
  let copied = 0;
  let inStraight = false;
  let inBracket = false;
  let curlyStart = -1;
  let hasNonSpace = false;
  let trailingBackslashes = 0;

  for (let i = 0; i < text.length; i++) {
    const ch = text[i];

    if (inStraight) {
      if (ch === '\\') {
        i++;
      } else if (ch === '"') {
        inStraight = false;
      }
      continue;
    }

    if (ch === '\\') {
      trailingBackslashes++;
      if (curlyStart !== -1) hasNonSpace = true;
      continue;
    }

    const escaped = trailingBackslashes % 2 === 1;
    trailingBackslashes = 0;

    if (ch === '[' && !inBracket) {
      inBracket = true;
      if (curlyStart !== -1) hasNonSpace = true;
    } else if (ch === ']' && inBracket) {
      inBracket = false;
      if (curlyStart !== -1) hasNonSpace = true;
    } else if (ch === '"') {
      curlyStart = -1;
      hasNonSpace = false;
      if (!inBracket && !escaped) inStraight = true;
    } else if (ch === LEFT_CURLY_QUOTE) {
      curlyStart = inBracket || escaped ? -1 : i;
      hasNonSpace = false;
    } else if (ch === RIGHT_CURLY_QUOTE) {
      if (curlyStart !== -1 && hasNonSpace && !escaped) {
        parts.push(text.slice(copied, curlyStart), '"', text.slice(curlyStart + 1, i), '"');
        copied = i + 1;
        inBracket = false;
      }
      curlyStart = -1;
      hasNonSpace = false;
    } else if (curlyStart !== -1 && ch !== undefined && /\S/.test(ch)) {
      hasNonSpace = true;
    }
  }

  if (copied === 0) return text;
  parts.push(text.slice(copied));
  return parts.join('');
}

/**
 * The text as ClinicalTrials.gov indexes it: a curly apostrophe straight, an
 * invisible character gone, an unseen space a space, a letter typed with
 * separate combining marks composed, and each closed, non-empty pair of curly
 * double quotes (`“`…`”`) outside straight quotes and `[…]` straightened to
 * `"…"` (#243, #256). `Côte d’Ivoire` is the one `LocationCountry` value
 * indexed with `’` and is handled at the Essie layer (`expandCoteDIvoire`,
 * #258). Quoted phrases and `AREA[]` names are rewritten too, so run this
 * before any check or quoting reads the text. Dashes, primes, other locale
 * quote marks, and the no-break space stay: upstream reads those itself. Linear
 * in the length of the text.
 */
export function toIndexedText(text: string): string {
  const visible = text.replace(APOSTROPHES, "'").replace(UNSEEN_SPACES, ' ').replace(INVISIBLE, '');
  const composed = LONG_MARK_RUN.test(visible) ? visible : visible.normalize('NFC');
  return rewriteCurlyDoubleQuotes(composed);
}

/** The parameters clinicaltrials_search_studies and clinicaltrials_get_study_count send as query syntax. */
const QUERY_TEXT_PARAMS = [
  'query',
  'conditionQuery',
  'interventionQuery',
  'locationQuery',
  'sponsorQuery',
  'titleQuery',
  'outcomeQuery',
  'advancedFilter',
] as const;

/** One of the parameters sent as query syntax. */
export type QueryTextParam = (typeof QUERY_TEXT_PARAMS)[number];

/** Each query-syntax parameter's text. A parameter the caller left unset has no key. */
export type QueryTexts = Record<QueryTextParam, string | undefined>;

/** The query-syntax parameters set on a tool's input, each as ClinicalTrials.gov indexes it. */
export function readQueryTexts(
  input: { [K in QueryTextParam]?: string | undefined } & Record<string, unknown>,
): QueryTexts {
  return Object.fromEntries(
    QUERY_TEXT_PARAMS.flatMap((param) => {
      const text = input[param];
      return text === undefined ? [] : [[param, toIndexedText(text)]];
    }),
  ) as QueryTexts;
}

/** The same parameters with `change` applied to each text. */
export function mapQueryTexts(texts: QueryTexts, change: (text: string) => string): QueryTexts {
  return Object.fromEntries(
    Object.entries(texts).map(([param, text]) => [param, text && change(text)]),
  ) as QueryTexts;
}

/**
 * The query texts as clinicaltrials_search_studies and
 * clinicaltrials_get_study_count send and echo them. Upstream matches AREA[]
 * field names case-sensitively, so a name that misses only by case is corrected
 * in the caller's own text. A location then gains its search of the country
 * field, after that check, so that adding it never fetches the field metadata,
 * and before Côte d’Ivoire gains its second spelling, which it would read as
 * another place. Commas go last: the location reads them as separators, and the
 * group of the two spellings can stand beside one.
 *
 * @param fields - The caller's field list, which the location shares the request with.
 */
export async function sentQueryTexts(
  texts: QueryTexts,
  loadIndex: () => Promise<AreaLookup | undefined>,
  log: Context['log'],
  fields?: readonly string[],
): Promise<QueryTexts> {
  const corrected = await normalizeAreaNames(mapQueryTexts(texts, quoteSexAll), loadIndex, log);
  return mapQueryTexts(searchCountryField(corrected, fields), (text) =>
    joinOperands(expandCoteDIvoire(text)),
  );
}

/** A pre-request rejection of a malformed `RANGE[]` expression. */
interface RangeRejection {
  hint: string;
  /** What the caller reads or sends back as written, for content[] to show as code. */
  literals: string[];
  message: string;
  param: string;
  value: string;
}

/**
 * The rejection for the first `RANGE[]` date in the parameters that no calendar
 * has, or `undefined`. Sent, one in a lower bound is read as a later date and
 * answers another question without saying so (#246).
 */
export function impossibleDateRejection(
  params: Record<string, string | undefined>,
): RangeRejection | undefined {
  for (const [param, text] of Object.entries(params)) {
    const value = text === undefined ? undefined : firstImpossibleDate(text);
    if (value === undefined) continue;
    return {
      param,
      value,
      message: `Invalid date in \`${param}\`: '${value}', a bound of RANGE[], is not a date on the calendar. Write dates as yyyy-MM-dd. ClinicalTrials.gov reads a date with slashes month first, as MM/dd/yyyy.`,
      hint: 'Write the date as yyyy-MM-dd, with a month from 01 to 12 and a day that month has, such as 2024-01-15 for 15 January 2024.',
      literals: [value, 'RANGE[]', 'yyyy-MM-dd', 'MM/dd/yyyy'],
    };
  }
  return undefined;
}

/**
 * The rejection for the first closed `RANGE[]` outside quotes whose comma has a
 * blank side (`RANGE[2015-01-01,]`, `RANGE[,18 years]`, `RANGE[,]`), or
 * `undefined` (#261). Sent, ClinicalTrials.gov answers across five distinct
 * parser errors depending on the field and side, none naming `MIN` or `MAX`.
 */
export function blankRangeSideRejection(
  params: Record<string, string | undefined>,
): RangeRejection | undefined {
  for (const [param, text] of Object.entries(params)) {
    const value = text === undefined ? undefined : firstBlankRangeSide(text);
    if (value === undefined) continue;
    return {
      param,
      value,
      message: `Invalid RANGE[] in ${param}: '${value}' leaves a bound blank. RANGE[] requires both bounds — write MIN for no lower limit or MAX for no upper limit, as in RANGE[2015-01-01, MAX] or RANGE[MIN, 18 years].`,
      hint: 'Write both bounds of RANGE[min, max], using MIN for no lower limit or MAX for no upper limit, such as RANGE[2015-01-01, MAX] or RANGE[MIN, 18 years].',
      literals: [
        param,
        value,
        'RANGE[]',
        'RANGE[min, max]',
        'RANGE[2015-01-01, MAX]',
        'RANGE[MIN, 18 years]',
        'MIN',
        'MAX',
      ],
    };
  }
  return undefined;
}

/** A word as its author wrote it: letters, marks, and digits of any script. */
const WORD = /[\p{L}\p{M}\p{N}]+/gu;

/** The text's accented Latin words whose unaccented spelling it does not hold, with that spelling. */
function loneAccentedWords(text: string): [word: string, unaccented: string][] {
  /** Each word under its lowercase spelling, as first written. */
  const words = new Map<string, string>();
  for (const [word] of text.matchAll(WORD)) {
    const key = word.toLowerCase();
    if (!words.has(key)) words.set(key, word);
  }
  return [...words.values()].flatMap((word): [string, string][] => {
    const unaccented = unaccentLatin(word);
    return unaccented === word || words.has(unaccented.toLowerCase()) ? [] : [[word, unaccented]];
  });
}

/**
 * The notice for query syntax holding an accented word without its unaccented
 * spelling, or `undefined`. Syntax is sent as its author wrote it, and
 * ClinicalTrials.gov matches the two spellings against different sets of
 * studies in most fields, so a caller who gave one is told about the other
 * (#244). Whether the other one adds a study is not known without a second
 * request, so the sentence says only that it can. `advice` is the tool's own way
 * to send both.
 */
export function accentNotice(
  params: Record<string, string | undefined>,
  advice = 'Join the two spellings with OR to cover both.',
): string | undefined {
  const found = Object.entries(params).flatMap(([param, text]) => {
    const words = text === undefined ? [] : loneAccentedWords(text);
    if (words.length === 0) return [];
    const pairs = words.map(([word, unaccented]) => `"${word}", not "${unaccented}",`);
    return `${pairs.join(' and ')} in ${param}`;
  });
  if (found.length === 0) return;
  return `ClinicalTrials.gov can match different studies for a word written with and without its accents, and only one spelling was sent: ${found.join('; ')}. ${advice}`;
}

/**
 * A list of conditions as one `query.cond` value, the entries ORed: as given,
 * and with the unaccented spelling of each accented name beside it
 * (`Sjögren OR Sjogren`), equal to the first when there is none to add. A
 * spelling the list already holds, in any case, is not added again. An
 * expression is never respelled: joined by OR, a copy of one holding NOT would
 * readmit what it excludes. Each spelling is quoted by itself, since taking the
 * accents off can leave an operator word (#244).
 */
export function conditionQueries(conditions: string[]): { asGiven: string; bothSpellings: string } {
  const given = conditions.map(quoteQueryTerm);
  const held = new Set(given.map((term) => term.toLowerCase()));
  const both = conditions.flatMap((condition, i) => {
    const term = given[i] as string;
    const unaccented = quoteQueryTerm(unaccentLatin(condition));
    if (isExpression(condition) || held.has(unaccented.toLowerCase())) return [term];
    held.add(unaccented.toLowerCase());
    return [term, unaccented];
  });
  return { asGiven: given.join(' OR '), bothSpellings: both.join(' OR ') };
}

/**
 * Whether a query parameter's text is NCT IDs and nothing else, in any case,
 * with the separators upstream splits a list on: ASCII whitespace and commas.
 * ClinicalTrials.gov looks such text up by ID and ignores every other parameter
 * of the request. In parentheses, `(NCT00000102)`, it is a search term like any
 * other, and the rest of the request applies.
 */
export function isNctIdList(text: string): boolean {
  const pieces = text.split(/[\t-\r ,]+/).filter(Boolean);
  return pieces.length > 0 && pieces.every((piece) => /^NCT\d{8}$/i.test(piece));
}

/**
 * A query parameter's finished text as a search term the rest of the request
 * applies to: in parentheses when it is NCT IDs and nothing else
 * (`isNctIdList`), otherwise as given. For a tool whose other filters must hold
 * whatever the text says (#250).
 */
export function underFilters(text: string): string {
  return isNctIdList(text) ? `(${text})` : text;
}

/**
 * The notice that a query parameter holding only NCT IDs switched the rest of
 * the call off, or `undefined` when none does or there is no rest. `hasFilters`
 * says whether a filter outside `texts` is set; `advice` names the tool's own
 * way to look an ID up under the filters.
 */
export function idLookupNotice(
  texts: Partial<QueryTexts>,
  hasFilters: boolean,
  advice: string,
): string | undefined {
  const set = QUERY_TEXT_PARAMS.filter((param) => texts[param] !== undefined);
  const lookup = set.find(
    (param) => param !== 'advancedFilter' && isNctIdList(texts[param] as string),
  );
  if (!lookup || (set.length === 1 && !hasFilters)) return;
  return `${lookup} holds only NCT IDs, which ClinicalTrials.gov looks up by ID, ignoring every other filter in the call. ${advice}`;
}
