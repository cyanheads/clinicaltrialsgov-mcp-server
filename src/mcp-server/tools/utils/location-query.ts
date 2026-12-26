/**
 * @fileoverview The country-field search a plain `locationQuery` gains before it
 * is sent, so that a country is found by any name ClinicalTrials.gov resolves.
 * @module mcp-server/tools/utils/location-query
 */

import {
  type BareWord,
  OPERATOR_WORDS,
  type QuotedPhrase,
  readSyntax,
} from './expression-syntax.js';
import {
  countryFieldValue,
  isCountryInitials,
  isCountryName,
  isPartOfCountry,
  isUnitedStates,
  isUnmistakableCountry,
  isWiderThanCity,
} from './place-names.js';
import type { QueryTexts } from './query-text.js';

/** Longer text is no place name or address, and doubling it could outgrow the request. */
const MAX_PLACE_CHARS = 250;

/** What follows the comma of an inverted country name: `Korea, Republic of`, `Bahamas, The`. */
const INVERTED_TAIL = /^(?:the|occupied|province of china|(?:.*\s)?of(?:\s+the)?)$/i;

const ZIP_CODE = /^\d{5}(?:-\d{4})?$/;

/** A ZIP code of Oregon, the state whose code is an operator word. */
const OREGON_ZIP_CODE = /^97\d{3}(?:-\d{4})?$/;

/** One place of a location: its words and quoted phrases, and the text they span. */
interface Place {
  parts: (BareWord | QuotedPhrase)[];
  text: string;
}

/** The place a run of words and phrases spells in `text`. */
function placeOf(text: string, parts: Place['parts']): Place {
  const last = parts.at(-1);
  return { parts, text: last ? text.slice(parts[0]?.start, last.start + last.text.length) : '' };
}

/**
 * The places a comma-separated location lists, or `undefined` when it is
 * anything else: query syntax, or a quote left open.
 */
function readPlaces(text: string): Place[] | undefined {
  if (text.includes('\\')) return;
  const places: Place[] = [];
  let parts: Place['parts'] = [];
  for (const part of readSyntax(text)) {
    if (part.kind === 'word' || part.kind === 'phrase') {
      if (part.kind === 'phrase' && !/^".+"$/s.test(part.text)) return;
      parts.push(part);
    } else if (part.kind === 'delimiter' && part.text === ',') {
      places.push(placeOf(text, parts));
      parts = [];
    } else return;
  }
  places.push(placeOf(text, parts));
  // Upstream passes over a `-` between commas, but as an operand of AND it matches nothing.
  return places.filter((place) => /[\p{L}\p{N}]/u.test(place.text));
}

/**
 * The places one comma-separated entry holds: more than one where it has `OR`
 * for Oregon, with nothing after it or what follows a state in an address, as in
 * `Portland OR 97239` and `OR USA`. An `OR` with a place on each side and no ZIP
 * code (`Canada OR USA`) joins alternatives.
 */
function splitOregon(text: string, place: Place): Place[] {
  const { parts } = place;
  const at = parts.findIndex((part) => part.text === 'OR');
  if (at === -1) return [place];
  const zipEnd = OREGON_ZIP_CODE.test(parts[at + 1]?.text ?? '') ? at + 2 : at + 1;
  const country = parts.slice(zipEnd);
  if (country.length > 0) {
    const isAlternative = at > 0 && zipEnd === at + 1;
    if (isAlternative || !isUnitedStates(placeOf(text, country).text)) return [place];
  }
  return [parts.slice(0, at), parts.slice(at, at + 1), parts.slice(at + 1, zipEnd), country]
    .filter((group) => group.length > 0)
    .map((group) => placeOf(text, group));
}

/**
 * Whether an entry that is `OR` alone is Oregon: where the list ends, or goes on
 * to an Oregon ZIP code or the United States. It joins alternatives before any
 * other place, between two ZIP codes, and between a country, or another place
 * wider than a city, and the United States (`Canada, OR USA`).
 */
function isOregon(before: Place | undefined, rest: Place[]): boolean {
  if (!rest.every(({ text }) => OREGON_ZIP_CODE.test(text) || isUnitedStates(text))) return false;
  const [after] = rest;
  if (!before || !after) return true;
  return isUnitedStates(after.text)
    ? !isWiderThanCity(before.text)
    : !ZIP_CODE.test(before.parts.at(-1)?.text ?? '');
}

/** The entries with each inverted country name, which a comma cut in two, put back together. */
function joinInvertedNames(text: string, places: Place[]): Place[] {
  const joined: Place[] = [];
  for (const place of places) {
    const head = joined.at(-1);
    const isTail =
      head !== undefined &&
      INVERTED_TAIL.test(place.text) &&
      [...head.parts, ...place.parts].every((part) => part.kind === 'word');
    if (isTail) joined[joined.length - 1] = placeOf(text, [...head.parts, ...place.parts]);
    else joined.push(place);
  }
  return joined;
}

/**
 * The value to search the country field for under a place, or `undefined` for one
 * that is not a country's name: part of a country, anything holding a digit (a
 * ZIP code, a street address, an NCT ID), or a phrase among other words.
 */
function countryOf({ parts, text }: Place): string | undefined {
  const [only] = parts;
  const isPhrase = parts.length === 1 && only?.kind === 'phrase';
  // Upstream reads a quoted value that a line break splits as never closed.
  const name = (isPhrase ? text.slice(1, -1) : text).replace(/\s+/g, ' ').trim();
  if (!isPhrase && parts.some((part) => part.kind === 'phrase')) return;
  if (!/\p{L}/u.test(name) || /\p{N}/u.test(name)) return;
  const value = countryFieldValue(name);
  return isPartOfCountry(value) ? undefined : value;
}

/**
 * A place that ends in a country's initials (`Boston USA`) as the two places it
 * names. Upstream finds the same studies for both, so nothing is lost where it is
 * one organization's name (`Sarah Cannon Research Institute UK`).
 */
function splitInitials(text: string, place: Place): Place[] {
  const last = place.parts.at(-1);
  const before = place.parts.at(-2);
  if (last?.kind !== 'word' || !before || !isCountryInitials(last.text)) return [place];
  if (!/[\p{L}\p{N}."]$/u.test(before.text)) return [place];
  if (place.parts.length === 2 && before.text.toLowerCase() === 'the') return [place];
  if (place.text.toLowerCase() === 'cancer research uk') return [place];
  return [placeOf(text, place.parts.slice(0, -1)), placeOf(text, [last])];
}

/** The search for a country by any name upstream resolves. */
const countryField = (country: string) => `AREA[LocationCountry]"${country}"`;

/** One place as it is sent, with the value to search the country field for. */
interface Entry {
  country?: string | undefined;
  text: string;
}

/**
 * A plain location with the country field searched beside its text (#264).
 *
 * ClinicalTrials.gov resolves a country's other names (`USA`, `Czech Republic`,
 * `FR`) only in `AREA[LocationCountry]`, so as text they match just the studies
 * that write them. A name that is no country matches none there, so any place can
 * be offered: `Boston OR AREA[LocationCountry]"Boston"` finds what `Boston` does.
 * The text always stays in the search, so none of its studies is lost.
 *
 * A list has its last place read as the country of the site the others name, or
 * an earlier one that can be nothing but a country: `Holland, Michigan` names a
 * city. As text its parts can each match at another site, and `Paris AND (USA OR
 * AREA[LocationCountry]"USA")` finds every study with a site in Paris, France, and
 * one in the United States; so the country is bound to the site of the rest. It is
 * not in a list of countries, which asks for a site in each, or beside a part that
 * holds a digit: that sends the rest twice, and upstream refuses some such names
 * (`1160.71.0186 Investigational Site`) as too complicated.
 *
 * The parts are joined with `AND`, which upstream reads the commas as, since it
 * matches nothing across a comma between two groups or two quoted phrases.
 *
 * Text that holds query syntax, an `OR` that is not Oregon (`isOregon`) included,
 * is returned as written, and so is this function's own answer.
 */
export function withCountryField(text: string): string {
  if (text.length > MAX_PLACE_CHARS) return text;
  const listed = readPlaces(text);
  if (!listed) return text;
  const places = joinInvertedNames(text, listed)
    .flatMap((place) => splitOregon(text, place))
    .flatMap((place) => splitInitials(text, place));

  const isQuoted = (place: Place) => place.parts.some((part) => part.kind === 'phrase');
  let needsAnd = places.filter(isQuoted).length > 1;
  const entries: Entry[] = [];
  for (const [i, place] of places.entries()) {
    if (place.text === 'OR') {
      if (!isOregon(places[i - 1], places.slice(i + 1))) return text;
      needsAnd = true;
      entries.push({ text: '"OR"' });
      continue;
    }
    if (place.parts.some((part) => part.kind === 'word' && OPERATOR_WORDS.has(part.text)))
      return text;
    // Beside a country already named, only another country's name is one.
    const isOffered =
      isUnmistakableCountry(place.text) ||
      (i === places.length - 1 &&
        (isCountryName(place.text) || entries.every((entry) => entry.country === undefined)));
    entries.push({
      text: place.text.includes(',') && place.parts.length > 1 ? `(${place.text})` : place.text,
      country: isOffered ? countryOf(place) : undefined,
    });
  }

  const sent = entries.map((entry) => entry.text).join(' AND ');
  const others = entries.filter((entry) => entry.country === undefined).map(({ text }) => text);
  const [country, ...moreCountries] = entries.flatMap((entry) => entry.country ?? []);
  if (country === undefined) return needsAnd ? sent : text;

  const isOneSite =
    moreCountries.length === 0 &&
    !others.every((other) => isCountryName(other)) &&
    !others.some((other) => /\p{N}/u.test(other));
  if (isOneSite)
    return `(${sent}) OR SEARCH[Location](${[...others, countryField(country)].join(' AND ')})`;

  return entries
    .map((entry) => {
      if (entry.country === undefined) return entry.text;
      const search = `${entry.text} OR ${countryField(entry.country)}`;
      return entries.length > 1 ? `(${search})` : search;
    })
    .join(' AND ');
}

/**
 * A tool's query texts with `withCountryField` applied to the location. Run it
 * after `normalizeAreaNames`, which would fetch the field index to check the
 * `AREA[]` name this adds.
 */
export function searchCountryField(texts: QueryTexts): QueryTexts {
  const { locationQuery } = texts;
  return locationQuery === undefined
    ? texts
    : { ...texts, locationQuery: withCountryField(locationQuery) };
}
