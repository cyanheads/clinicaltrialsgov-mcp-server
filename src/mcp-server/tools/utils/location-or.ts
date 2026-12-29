/**
 * @fileoverview What an `OR` in a location is: the word that joins alternatives,
 * or Oregon, whose code upstream refuses unquoted.
 * @module mcp-server/tools/utils/location-or
 */

import { hasSitesIn } from './known-cities.js';
import {
  isInList,
  type LocationToken,
  type Place,
  placesOf,
  type Term,
} from './location-tokens.js';
import { isUnitedStates, isWiderThanCity } from './place-names.js';

/** A ZIP code of the United States, with or without its four more digits. */
export const ZIP_CODE = /^\d{5}(?:-\d{4})?$/;

/** A ZIP code of Oregon. */
const OREGON_ZIP_CODE = /^97\d{3}(?:-\d{4})?$/;

export const isOregonZipCode = (term: Term | undefined): boolean =>
  term !== undefined && OREGON_ZIP_CODE.test(term.text);

/** Whether a token is `OR`, or the lowercase `or` that upstream reads as Oregon everywhere. */
const isOrWord = (token: LocationToken | undefined): boolean =>
  token?.kind === 'term' && token.term.kind === 'word' && /^(?:OR|or)$/.test(token.term.text);

/** Whether a place is what follows a state in an address: `97239`, `USA`, `97239 USA`. */
function followsOregon({ terms, text }: Place): boolean {
  if (!isOregonZipCode(terms[0])) return isUnitedStates(text);
  return terms.length === 1 || isUnitedStates(text.slice(terms[0]?.text.length).trim());
}

/** What stands around an `OR` in its list. */
interface OrNeighbors {
  /** The places after it, up to the next `OR` or the end of the list. */
  after: Place[];
  /** The place before it. */
  before: Place | undefined;
  hasCommaAfter: boolean;
  hasCommaBefore: boolean;
  /** The token that ends `after`. */
  next: LocationToken | undefined;
}

/**
 * Whether an `OR` is Oregon: where it ends a place, or goes on to an Oregon ZIP
 * code or the United States. It joins alternatives before any other place, after
 * a ZIP code or another `OR` (`97201 OR 97239`), between two places with no comma
 * (`Seattle OR USA`), and between a country, or another place wider than a city,
 * and the United States (`Canada, OR USA`). Right after a known city in Oregon it is the
 * state before a comma or the United States: `Portland OR, Seattle WA`; `Portland OR USA`.
 */
function isOregon({ after, before, hasCommaAfter, hasCommaBefore, next }: OrNeighbors): boolean {
  const [first] = after;
  if (!first)
    return next === undefined || next.kind === ')' || next.kind === 'AND' || isOrWord(next);
  const isAfterCityThere = before !== undefined && !hasCommaBefore && hasSitesIn(before.text, 'OR');
  if (isAfterCityThere && hasCommaAfter) return true;
  if (!after.every(followsOregon)) return false;
  const last = before?.terms.at(-1)?.text;
  if (!before || last === undefined) return true;
  return isOregonZipCode(first.terms[0])
    ? !/^"?OR"?$/.test(last) && !ZIP_CODE.test(last)
    : (hasCommaAfter || hasCommaBefore || isAfterCityThere) && !isWiderThanCity(before.text);
}

/** The last place that the tokens of one list from `start` to `end` name. */
function lastPlace(
  text: string,
  tokens: LocationToken[],
  start: number,
  end: number,
): Place | undefined {
  for (let stop = end; stop > start; ) {
    let from = stop;
    while (from > start && tokens[from - 1]?.kind === 'term') from--;
    const [place] = placesOf(text, tokens.slice(from, stop));
    if (place) return place;
    stop = from - 1;
  }
  return;
}

/**
 * The tokens with each `OR` that joins alternatives made an operator. Lowercase
 * `or` joins where it has a place on each side; anywhere else it stays the word it is.
 */
export function resolveOrs(text: string, tokens: LocationToken[]): LocationToken[] {
  const resolved = [...tokens];
  /** Where the list being read starts. */
  let listStart = 0;
  for (const [i, token] of tokens.entries()) {
    if (!isInList(token)) listStart = i + 1;
    if (!isOrWord(token)) continue;
    let end = i + 1;
    while (isInList(tokens[end]) && !isOrWord(tokens[end])) end++;
    const before = lastPlace(text, tokens, listStart, i);
    const after = placesOf(text, tokens.slice(i + 1, end));
    const hasCommaBefore = tokens[i - 1]?.kind === ',';
    const hasCommaAfter = tokens[i + 1]?.kind === ',';
    if (isOregon({ after, before, hasCommaAfter, hasCommaBefore, next: tokens[end] })) continue;
    const isImplied = token.kind === 'term' && token.term.text === 'or';
    if (isImplied && (!before || after.length === 0)) continue;
    resolved[i] = { kind: 'OR', isImplied };
    listStart = i + 1;
  }
  return resolved;
}
