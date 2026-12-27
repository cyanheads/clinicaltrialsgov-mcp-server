/**
 * @fileoverview What an `and`, an `in`, or a symbol between two places of a location
 * is: the word that joins two lists or two places of one, or part of a name.
 * @module mcp-server/tools/utils/location-and
 */

import {
  isConjunction,
  isInList,
  isSeparator,
  type LocationToken,
  placesOf,
  type Term,
} from './location-tokens.js';
import { countryOfCode, countryParts, isCountryInitials, isCountryName } from './place-names.js';

/** More terms than any country's or state's name has on one side of its `and`. */
const MAX_NAME_TERMS = 8;

/** Whether a term sets places apart wherever it stands, as a comma does. */
const isListSeparator = (term: Term): boolean => term.text === ';' || term.text === '|';

/** Whether a term says that what is before it is at the place after it: `hospitals in Boston`. */
const isLocator = (term: Term): boolean =>
  term.kind === 'word' && (term.text === 'in' || term.text === 'near');

/** Whether a term can stand between two places: `Paris and Lyon`, `Paris/Lyon`. A dash is a name's. */
const canJoinPlaces = (term: Term): boolean =>
  isConjunction(term) || term.text === '/' || term.text === '+';

const isRegionName = (name: string): boolean =>
  isCountryName(name) || countryParts(name).length > 0 || countryOfCode(name) !== undefined;

/** The place some neighboring tokens name, or `undefined` for more of them than a region's name has. */
const nameOf = (text: string, tokens: LocationToken[]): string | undefined =>
  tokens.length > MAX_NAME_TERMS ? undefined : placesOf(text, tokens)[0]?.text;

/** A ZIP code at the end of an address, or by itself after Oregon's `OR`. */
const ZIP_AT_END = /(?:^|\s+)\d{5}(?:-\d{4})?$/;

/** Whether a place ends an address: a region, with its ZIP code or a city before `OR`. */
function endsAddress(place: string): boolean {
  const region = place.replace(ZIP_AT_END, '');
  return region === '' || /\bOR$/.test(region) || isRegionName(region);
}

/** Where a list ends, and what the reading of an `and` in it depends on. */
interface ListSpan {
  end: number;
  /** Whether it names several places before its `and` is read. */
  isSeveral: boolean;
  /** The last of its terms that names something. */
  lastName: number;
}

/** The list that starts at a token: up to an operator, a parenthesis, or an `or` between places. */
function listFrom(text: string, tokens: LocationToken[], start: number): ListSpan {
  let end = start;
  let lastName = start;
  let hasSeparator = false;
  for (let token = tokens[end]; token && isInList(token); token = tokens[++end]) {
    if (token.kind !== 'term') continue;
    if (end > start && isOrBetween(tokens, end)) break;
    if (!isSeparator(token.term)) lastName = end;
    else hasSeparator ||= isListSeparator(token.term);
  }
  const places = placesOf(text, tokens.slice(start, end));
  const last = places.at(-1)?.terms.at(-1);
  const isSeveral =
    places.length > 1 || hasSeparator || (last !== undefined && isCountryInitials(last.text));
  return { end, isSeveral, lastName };
}

/** Whether a token is an `or` that a place follows. Before an `and` it is Oregon. */
function isOrBetween(tokens: LocationToken[], i: number): boolean {
  const token = tokens[i];
  const next = tokens[i + 1];
  return (
    token?.kind === 'term' &&
    /^or$/i.test(token.term.text) &&
    next?.kind === 'term' &&
    !isSeparator(next.term)
  );
}

/**
 * The tokens with each `and`, `&`, or symbol that joins places made the operator or
 * the comma it stands for. As part of a place it would ask for both of its sides at
 * one site, which no study with a site in each has.
 *
 * - After a country, a state, or a code it joins the list that ends there to the
 *   next: `Boston, MA and Chicago, IL`; `USA & Canada`. An `and` before a country
 *   alone does too: `Paris and USA`.
 * - Between other places of a list it is a comma: `Paris and Lyon, France`. So is it
 *   in `Brigham and Women's Hospital, Boston, MA`, whose two halves the hospital's
 *   own sites both match.
 * - In a country's or a state's own name (`Trinidad & Tobago`), and in a location
 *   that is one place (`Boston and Seattle`), it stays.
 * - `in` and `near`, which upstream asks for as well, `in` as Indiana, stand between
 *   what is looked for and the list of where: `hospitals in Boston, MA`.
 */
export function resolveAnds(text: string, tokens: LocationToken[]): LocationToken[] {
  const resolved = [...tokens];
  /** Where the place being read starts. */
  let placeStart = 0;
  let list: ListSpan = { end: 0, isSeveral: false, lastName: 0 };
  for (const [i, token] of tokens.entries()) {
    if (i >= list.end) {
      placeStart = isOrBetween(tokens, i) ? i + 1 : i;
      list = listFrom(text, tokens, i);
    }
    if (token.kind !== 'term') placeStart = i + 1;
    if (token.kind !== 'term' || i <= placeStart) continue;
    if (!isSeparator(token.term) && !isLocator(token.term)) continue;

    let end = i + 1;
    while (end < list.end && end - i <= MAX_NAME_TERMS + 1) {
      const next = tokens[end];
      if (next?.kind !== 'term' || isSeparator(next.term)) break;
      end++;
    }
    if (end === i + 1) continue;
    const before = nameOf(text, tokens.slice(placeStart, i));
    const after = nameOf(text, tokens.slice(i + 1, end));
    const whole = nameOf(text, tokens.slice(placeStart, end));
    if (whole !== undefined && (isCountryName(whole) || countryParts(whole).length > 0)) continue;

    const isLast = end > list.lastName;
    const isRegionNext = isLast && after !== undefined && endsAddress(after);
    let joint: ',' | 'AND' | undefined;
    if (isLocator(token.term)) {
      if (list.isSeveral) joint = isRegionNext ? ',' : 'AND';
    } else if (
      (before !== undefined && endsAddress(before)) ||
      (isConjunction(token.term) && isLast && after !== undefined && isCountryName(after))
    ) {
      joint = 'AND';
    } else if (isListSeparator(token.term) || (list.isSeveral && canJoinPlaces(token.term))) {
      joint = ',';
    }
    if (!joint) continue;
    resolved[i] = joint === ',' ? { kind: ',', isAnd: true } : { kind: 'AND', isImplied: true };
    placeStart = i + 1;
  }
  return resolved;
}
