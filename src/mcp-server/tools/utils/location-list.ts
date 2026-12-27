/**
 * @fileoverview The search for one comma-separated list of places: each place at
 * a site in the region the list ends in, a site in each of several countries or
 * states, or a site in any of them.
 * @module mcp-server/tools/utils/location-list
 */

import { type Entry, readEntries } from './location-entries.js';
import { type Region, readRegion } from './location-region.js';
import type { Place, Term } from './location-tokens.js';
import {
  cityOf,
  countryOfCode,
  isPartOfCountry,
  isPartReadAsWhole,
  isUnitedStates,
  isUnmistakableCountry,
} from './place-names.js';
import { unaccentLatin } from './text-fold.js';

/** Longer text is no place name or address. */
const MAX_LIST_CHARS = 250;

/** What around a list decides how it is searched. */
export interface ListContext {
  /** Whether its last comma stands before an `OR`: `US, UK, OR Canada`. */
  endsBeforeOr: boolean;
  /** Whether the location holds a quoted phrase, which says that its author chose the spelling. */
  hasQuotes: boolean;
  /** Whether to keep it short: its country searched for once, and no name as a phrase. */
  isCompact: boolean;
  /** Whether `AND`, `OR`, or `NOT` stands in the location. */
  isJoined: boolean;
  /** Whether a lowercase `or` makes it the start of a series: `Boston, Chicago or Seattle`. */
  isSeries: boolean;
}

/** The search for a list, with the operator that joins its operands where it has several. */
export interface ListSearch {
  joinedBy: 'AND' | 'OR' | undefined;
  text: string;
}

/** The search for a country by any name upstream resolves. */
const countryField = (country: string) => `AREA[LocationCountry]"${country}"`;

/** One site that matches every operand. */
const siteSearch = (operands: string[]) => `SEARCH[Location](${operands.join(' AND ')})`;

/** Alternatives as one operand of an `AND`. */
const operand = (alternatives: string[]) =>
  alternatives.length > 1 ? `(${alternatives.join(' OR ')})` : alternatives.join('');

/**
 * The spellings a place is searched by as text. Upstream does not find the second
 * word of a city's name by itself, so its words alone lose most of its studies
 * (`New York`), and a phrase alone loses `Seattle WA` and a facility's name in
 * another order. A name that holds a digit goes once: upstream refuses some of
 * those as too complicated.
 */
function spellings(
  { hasDigit, terms, text }: Entry,
  { hasQuotes, isCompact }: ListContext,
): string[] {
  if (/^or$/i.test(text)) return [`"${text}"`];
  // The comma inside a name is an inverted one's: `Korea, Republic of`.
  if (text.includes(',') && terms.length > 1) return [`(${text})`];
  const isOneWord = /^[\p{L}\p{M}'.]+$/u.test(text);
  return hasQuotes || isCompact || hasDigit || isOneWord
    ? [text]
    : [text, `"${text.replace(/\s+/g, ' ')}"`];
}

/** The country search for an entry, none for one that cannot be looked up. */
const countryFieldOf = ({ fieldValue }: Entry): string[] =>
  fieldValue === undefined ? [] : [countryField(fieldValue)];

/**
 * The alternatives that find a place by itself. The country field reads part of a
 * country (`CA`, `Scotland`) as the whole of one, so that is text alone. Any other
 * name can be offered to it, since one that is no country matches nothing there.
 * Beside an operator only a country's name or a short code is, so that `Boston OR
 * Seattle` stays as it is.
 */
function alternativesFor(entry: Entry, context: ListContext): string[] {
  const isOffered =
    !isPartOfCountry(entry.fieldValue ?? '') &&
    (!context.isJoined || entry.isCountry || /^\p{L}{2,3}$/u.test(entry.name));
  return [...spellings(entry, context), ...(isOffered ? countryFieldOf(entry) : [])];
}

/** The little words of a place, which upstream asks for as it does any other. */
const LITTLE_WORDS = new Set(['at', 'in', 'near', 'of', 'the']);

/** A place's words without the little ones that lead or join them, if it has any. The last word stays: `IN`. */
function withoutLittleWords(terms: Term[]): string | undefined {
  const kept = terms.filter(({ text }, i) => i === terms.length - 1 || !LITTLE_WORDS.has(text));
  return kept.length < terms.length ? kept.map(({ text }) => text).join(' ') : undefined;
}

/**
 * The spellings one site is searched for, with and without a name's accents.
 * Upstream matches the two apart, and the registry files both: `Hôpital Henri
 * Mondor` is `Hopital Henri Mondor` at most of its sites.
 */
function siteSpellings(entry: Entry, context: ListContext): string[] {
  const [asWritten = '', ...phrases] = spellings(entry, context);
  if (context.hasQuotes || entry.text.includes(',')) return [asWritten, ...phrases];
  const given = [withoutLittleWords(entry.terms) ?? asWritten, ...phrases];
  return context.isCompact ? given : [...new Set([...given, ...given.map(unaccentLatin)])];
}

/**
 * The alternatives that hold a place to a state. As text a state misses the sites
 * that do not name theirs, which registry records leave out for many outside the
 * United States, so a site in the state's country that names no state counts too.
 * With a city beside it, the country field may read a part of the United Kingdom
 * as the whole, and a code as a country's: `Berlin, DE`, `Tel Aviv, IL`.
 */
function stateAlternatives({ country, state }: Region, context: ListContext): string[] {
  if (!state) return [];
  const text = siteSpellings(state.entry, context);
  if (isPartReadAsWhole(state.entry.name)) return [...text, ...countryFieldOf(state.entry)];
  const isCountryToo = !country && countryOfCode(state.entry.name) !== undefined;
  const abroad = state.countries.filter((name) => !isUnitedStates(name)).map(countryField);
  const unnamed = country
    ? 'AREA[LocationState]MISSING'
    : `(AREA[LocationState]MISSING AND ${operand(abroad)})`;
  return [
    ...text,
    ...(isCountryToo ? countryFieldOf(state.entry) : []),
    ...(abroad.length > 0 ? [unnamed] : []),
  ];
}

/**
 * One search per place, each for a site that is in the region too. Two places in
 * one country need not share a site: `Paris, Lyon, France` asks for one in each. A
 * region with no other place in it is one search: `Georgia, United States`.
 */
function searchRegion(region: Region, context: ListContext): ListSearch {
  const { country, places, state } = region;
  const countryNames = country ? [...spellings(country, context), ...countryFieldOf(country)] : [];
  if (places.length === 0) {
    return state
      ? {
          text: siteSearch([siteSpellings(state.entry, context), countryNames].map(operand)),
          joinedBy: undefined,
        }
      : { text: countryNames.join(' OR '), joinedBy: 'OR' };
  }
  const held = [stateAlternatives(region, context), countryNames].filter(
    (names) => names.length > 0,
  );
  const searches = new Set(
    places.map((place) => siteSearch([siteSpellings(place, context), ...held].map(operand))),
  );
  return { text: [...searches].join(' AND '), joinedBy: searches.size > 1 ? 'AND' : undefined };
}

/**
 * A list as text, or its other places at one site in the country that `country`
 * is or may be. As text the parts can each match at another site, so this is only
 * for a last place not known to be a country (`Boston, Seattle`; `Paris, FR`), and
 * for a list too long to repeat its country at every place.
 */
function searchTextOrSite(entries: Entry[], country: Entry, context: ListContext): ListSearch {
  const names = (listed: Entry[]) => listed.map((entry) => operand(spellings(entry, context)));
  const others = names(entries.filter((entry) => entry !== country));
  return {
    text: `(${names(entries).join(' AND ')}) OR ${siteSearch([...others, ...countryFieldOf(country)])}`,
    joinedBy: 'OR',
  };
}

/** Every entry at any site, each searched for as it would be between operators. */
function searchJoined(entries: Entry[], context: ListContext): ListSearch {
  const joined = { ...context, isJoined: true };
  return {
    text: entries.map((entry) => operand(alternativesFor(entry, joined))).join(' AND '),
    joinedBy: 'AND',
  };
}

/**
 * A list whose last name is a city's too, as places anywhere: `Boston, New York`
 * asks for a site in each city. By the region, it would ask for Boston in the state.
 */
function searchCities(entries: Entry[], context: ListContext): ListSearch {
  const last = entries.at(-1);
  const city = last && cityOf(last.name);
  if (!city) return searchJoined(entries, context);
  const { text } = searchJoined(entries.slice(0, -1), context);
  return { text: `${text} AND AREA[LocationCity]"${city}"`, joinedBy: 'AND' };
}

/** A list with a region, by what the name it ends in is. */
function searchByEnd(entries: Entry[], region: Region, context: ListContext): ListSearch {
  if (region.end === 'city') return searchCities(entries, context);
  const search = searchRegion(region, context);
  if (region.end === 'region') return search;
  const cities = searchCities(entries, context).text;
  return {
    text: `(${cities}) OR ${search.joinedBy ? `(${search.text})` : search.text}`,
    joinedBy: 'OR',
  };
}

const isQuoted = ({ terms }: Place) => terms.some((term) => term.kind === 'phrase');

/**
 * Every entry of a list at any site, or `undefined` where the list asks for that
 * as written. The country field is searched for the last entry and for one that
 * can be nothing but a country. An earlier name can be a city's as well (`Holland,
 * Michigan`), and one the registry itself uses for a country is found as text.
 */
function searchEach(
  entries: Entry[],
  written: string,
  context: ListContext,
): ListSearch | undefined {
  const last = entries.at(-1);
  const isCertain = (entry: Entry) => isUnmistakableCountry(entry.name) || entry.isCountryCode;
  const hasEarlierCountry = entries.some((entry) => entry !== last && isCertain(entry));
  const alternatives = entries.map((entry) =>
    isCertain(entry) || (entry === last && (entry.isCountry || !hasEarlierCountry))
      ? alternativesFor(entry, context)
      : spellings(entry, context),
  );
  const lettersOf = (name: string) => name.replace(/[\s,]+/g, '');
  const isRewritten =
    alternatives.some((names) => names.length > 1) ||
    // Upstream matches nothing across a comma between two quoted phrases.
    entries.filter(isQuoted).length > 1 ||
    // Oregon needs its quotes, and a list loses the `and` or `-` that names no place.
    entries.some(({ text }) => text === 'OR') ||
    lettersOf(entries.map(({ text }) => text).join('')) !== lettersOf(written);
  if (!isRewritten) return;
  const text = alternatives.map(operand).join(' AND ');
  // With no field in it, the text would be read as places joined by AND when it comes back.
  return text.includes('[') ? { text, joinedBy: 'AND' } : searchJoined(entries, context);
}

/** Whether every entry is a country, or every one a state. */
const isOneKind = (entries: Entry[]) =>
  entries.every((entry) => entry.isCountry || entry.isCountryCode) ||
  entries.every((entry) => entry.parts.length > 0);

/**
 * The search for one list of places of a location, or `undefined` where the list
 * goes as written. `places` are its comma-separated entries, `written` their text.
 */
export function searchList(
  text: string,
  written: string,
  places: Place[],
  context: ListContext,
): ListSearch | undefined {
  const entries = readEntries(text, places);
  const last = entries.at(-1);
  if (!last) return;
  const region = readRegion(entries);

  // Read strictly, `US, UK, OR Canada` is (US and UK) or Canada, but nobody writes that comma for it.
  const isAlternatives =
    (context.endsBeforeOr && isOneKind(entries)) ||
    (context.isSeries && !entries.some(({ hasDigit }) => hasDigit));
  if (isAlternatives && entries.length > 1 && region?.end !== 'region')
    return {
      text: entries.flatMap((entry) => alternativesFor(entry, context)).join(' OR '),
      joinedBy: 'OR',
    };

  if (written.length > MAX_LIST_CHARS)
    return entries.filter(isQuoted).length > 1 ? searchJoined(entries, context) : undefined;

  if (entries.length === 1) {
    const names = alternativesFor(last, context);
    if (names.length === 1 && last.text === written && written !== 'OR') return;
    return { text: names.join(' OR '), joinedBy: names.length > 1 ? 'OR' : undefined };
  }

  if (region) {
    if (!context.isCompact || region.places.length < 2 || region.end === 'city')
      return searchByEnd(entries, region, context);
    if (region.country) return searchTextOrSite(entries, region.country, context);
    return searchEach(entries, written, context);
  }
  const mayEndInCountry =
    !entries.some(({ hasDigit, isCountry }) => hasDigit || isCountry) &&
    alternativesFor(last, context).length > spellings(last, context).length;
  return mayEndInCountry
    ? searchTextOrSite(entries, last, context)
    : searchEach(entries, written, context);
}
