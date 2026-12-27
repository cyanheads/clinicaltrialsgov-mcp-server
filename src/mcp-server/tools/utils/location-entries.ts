/**
 * @fileoverview The entries of one comma-separated list of places, each with what
 * its name can stand for: names a comma cut in two put back together, and entries
 * that hold several places split.
 * @module mcp-server/tools/utils/location-entries
 */

import { isOregonZipCode } from './location-or.js';
import { namedPlace, type Place, placeOf, type Term } from './location-tokens.js';
import {
  type CountryPart,
  countryFieldValue,
  countryOfCode,
  countryParts,
  isCountryInitials,
  isCountryName,
  isPartOfCountry,
} from './place-names.js';

/** One place of a list, and what its name can stand for. */
export interface Entry extends Place {
  /** The value to search the country field for, or `undefined` for a name no country has. */
  fieldValue: string | undefined;
  /** Whether it holds a digit: a ZIP code, a street address, an NCT ID. */
  hasDigit: boolean;
  /** Whether it is a country's name. `Georgia` is; `Scotland`, part of one, is not. */
  isCountry: boolean;
  /** Whether it is a two-letter country code that is no state's or province's: `FR`. */
  isCountryCode: boolean;
  /** Its name unquoted, or `''` for a quoted phrase among other words. */
  name: string;
  /** The states and provinces it can be, by name or code. */
  parts: readonly CountryPart[];
}

/** What follows the comma of an inverted country name: `Korea, Republic of`, `Bahamas, The`. */
const INVERTED_TAIL = /^(?:the|occupied|province of china|(?:.*\s)?of(?:\s+the)?)$/i;

const isWord = (term: Term | undefined): boolean => term?.kind === 'word';

/** The entries with each inverted country name, which a comma cut in two, put back together. */
function joinInvertedNames(text: string, places: Place[]): Place[] {
  const joined: Place[] = [];
  for (const place of places) {
    const head = joined.at(-1);
    const isTail =
      head !== undefined &&
      INVERTED_TAIL.test(place.text) &&
      [...head.terms, ...place.terms].every(isWord);
    if (isTail) joined[joined.length - 1] = placeOf(text, [...head.terms, ...place.terms]);
    else joined.push(place);
  }
  return joined;
}

/** An entry that holds Oregon's `OR` as the places it names: `Portland OR 97239 USA`. */
function splitOregon(text: string, place: Place): Place[] {
  const groups: Term[][] = [[]];
  let isAfterOregon = false;
  for (const term of place.terms) {
    const isOregon = term.kind === 'word' && term.text === 'OR';
    const isApart = isOregon || (isAfterOregon && isOregonZipCode(term));
    if (isApart) groups.push([term], []);
    else groups.at(-1)?.push(term);
    isAfterOregon = isOregon;
  }
  return groups.flatMap((terms) => namedPlace(text, terms));
}

/**
 * A place that ends in a country's initials (`Boston USA`) as the two places it
 * names. Upstream finds the same studies for both, so nothing is lost where it is
 * one organization's name (`Sarah Cannon Research Institute UK`).
 */
function splitInitials(text: string, place: Place): Place[] {
  const last = place.terms.at(-1);
  const before = place.terms.at(-2);
  if (last?.kind !== 'word' || !before || !isCountryInitials(last.text)) return [place];
  if (!/[\p{L}\p{N}."]$/u.test(before.text)) return [place];
  if (place.terms.length === 2 && before.text.toLowerCase() === 'the') return [place];
  if (place.text.toLowerCase() === 'cancer research uk') return [place];
  return [...namedPlace(text, place.terms.slice(0, -1)), placeOf(text, [last])];
}

/** A place with what its name can stand for. */
function toEntry(place: Place): Entry {
  const { terms, text } = place;
  const isPhrase = terms.length === 1 && terms[0]?.kind === 'phrase';
  const isPlain = isPhrase || terms.every(isWord);
  // Upstream reads a quoted value that a line break splits as never closed.
  const name = isPlain ? (isPhrase ? text.slice(1, -1) : text).replace(/\s+/g, ' ').trim() : '';
  const hasDigit = /\p{N}/u.test(text);
  const fieldValue = /\p{L}/u.test(name) && !hasDigit ? countryFieldValue(name) : undefined;
  const isPart = isPartOfCountry(fieldValue ?? '');
  return {
    terms,
    text,
    name,
    hasDigit,
    fieldValue,
    isCountry: fieldValue !== undefined && !isPart && isCountryName(name),
    isCountryCode: !isPart && countryOfCode(name) !== undefined,
    parts: countryParts(name),
  };
}

/** The entries of a list whose commas set `places` apart. */
export function readEntries(text: string, places: Place[]): Entry[] {
  return joinInvertedNames(text, places)
    .flatMap((place) => splitOregon(text, place))
    .flatMap((place) => splitInitials(text, place))
    .map(toEntry);
}
