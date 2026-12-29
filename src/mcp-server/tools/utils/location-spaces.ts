/**
 * @fileoverview The places of a location that only a space, a dash, or an `and` sets
 * apart: known cities in a row, and a city with the region typed after it.
 * @module mcp-server/tools/utils/location-spaces
 */

import {
  canEndCities,
  hasSitesIn,
  isCityOfNamesake,
  isKnownCity,
  isStateFirst,
  listEnd,
} from './known-cities.js';
import { ZIP_CODE } from './location-or.js';
import {
  isConjunction,
  isInList,
  isLocator,
  isSeparator,
  type Joint,
  type LocationToken,
  placeOf,
  type Term,
} from './location-tokens.js';
import {
  countryOfCode,
  countryParts,
  isCountryName,
  isRegionName,
  isSameCountry,
  isStateCode,
  territoryIn,
} from './place-names.js';

/** More terms than any city's, state's, or country's name has. */
export const MAX_NAME_TERMS = 8;

const isZipCode = (term: Term | undefined) => term !== undefined && ZIP_CODE.test(term.text);

const isDash = (term: Term | undefined) => term !== undefined && /^[-–—]$/.test(term.text);

/** Whether a region is a state or a territory of a country. */
function isRegionOf(region: string, country: string): boolean {
  const holder = isCountryName(country) ? country : countryOfCode(country);
  if (holder === undefined) return false;
  const states = countryParts(region);
  return states.length > 0
    ? states.some((state) => isSameCountry(state.country, holder))
    : territoryIn(region, holder) !== undefined;
}

/**
 * Whether a region typed after a city says where the city is: the registry has the city
 * there. `Houston VA` is a hospital, and `Boston Texas` finds nothing as an address. A
 * city with the name of a country, or of another state of the region's country, can be
 * that instead before a state's full name: `Lebanon New Hampshire`. With its country after
 * it, the state tells the city from a country: `Lebanon New Hampshire USA`.
 */
function locates(region: string, city: string, hasCountry = false): boolean {
  if (!hasSitesIn(city, region)) return false;
  const states = isStateCode(region) ? [] : countryParts(region);
  if (states.length === 0) return true;
  const names = states.map(({ name }) => name);
  return (
    (hasCountry || !isCountryName(city)) &&
    countryParts(city).every(
      ({ country, name }) =>
        isCityOfNamesake(name, names) || states.every((state) => state.country !== country),
    )
  );
}

/** One address of a run: a city, a region, or a city with its region. */
interface Address {
  end: number;
  /** The terms of each place it names. */
  parts: Term[][];
  /** The first region it names, which is then its alone. */
  region: string | undefined;
  start: number;
  /** Whether it opens with a city. A region alone ends the address before it. */
  startsInCity: boolean;
}

/** Some words of a run that name a city or a region this file knows. */
interface KnownName {
  end: number;
  isCity: boolean;
  isRegion: boolean;
  name: string;
}

/** The words of a term on each side of its dashes, and the dashes: `Boston-Chicago`. */
const splitDashes = (term: Term): Term[] =>
  term.kind === 'word'
    ? [...term.text.matchAll(/[-–—]|[^-–—]+/g)].map(({ 0: text, index }) => ({
        ...term,
        text,
        start: term.start + index,
      }))
    : [term];

/**
 * The addresses a run of words is made up of, or `undefined` where any word of it is
 * in none: `Boston Medical Center` is one place, and so may `Indiana Pennsylvania` be.
 * After a city and a comma it can open with the city's region: `San Diego, CA New
 * Haven, CT`.
 */
function readAddresses(
  text: string,
  terms: Term[],
  cityBefore?: string,
): { addresses: Address[]; words: Term[] } | undefined {
  const words = terms.flatMap(splitDashes);
  const { text: whole } = placeOf(text, words);
  // `Hong Kong SAR China` is one name.
  if (words.length <= MAX_NAME_TERMS && isRegionName(whole)) {
    const startsInCity = isKnownCity(whole);
    const region = startsInCity ? undefined : whole;
    return {
      addresses: [{ start: 0, end: words.length, parts: [words], region, startsInCity }],
      words,
    };
  }

  /** The names of known cities and regions that start at each word, the longest first. */
  const known = new Map<number, KnownName[]>();
  function namesAt(start: number): KnownName[] {
    const read = known.get(start);
    if (read) return read;
    const names: KnownName[] = [];
    for (let end = Math.min(start + MAX_NAME_TERMS, words.length); end > start; end--) {
      const terms = words.slice(start, end);
      const isOneName = terms.length === 1 || terms.every(({ kind }) => kind === 'word');
      if (!isOneName || isSeparator(terms[0]) || isSeparator(terms.at(-1))) continue;
      const { text: name } = placeOf(text, terms);
      // The tables pass over `the` and `and`: `Amsterdam the` before `Netherlands` is no
      // city's name, nor is `Lyon and Bron` the `Lyon-Bron` the registry files.
      if (/\sthe$/i.test(name)) continue;
      const isCity = isKnownCity(name) && !terms.some((term) => isSeparator(term) && !isDash(term));
      const isRegion = isRegionName(name);
      if (isCity || isRegion) names.push({ end, name, isCity, isRegion });
    }
    known.set(start, names);
    return names;
  }

  const afterDash = (index: number) => (isDash(words[index]) ? index + 1 : index);

  /** Each region that starts at a word, with its ZIP code, and with its country after it. */
  function* regionsAt(start: number): Generator<{ end: number; name: string; parts: Term[][] }> {
    for (const { end: nameEnd, isRegion, name } of namesAt(start)) {
      if (!isRegion) continue;
      const end =
        countryParts(name).length > 0 && isZipCode(words[nameEnd]) ? nameEnd + 1 : nameEnd;
      const region = words.slice(start, end);
      const next = afterDash(end);
      for (const country of namesAt(next)) {
        if (country.isRegion && isRegionOf(name, country.name))
          yield { end: country.end, name, parts: [region, words.slice(next, country.end)] };
      }
      yield { end, name, parts: [region] };
    }
  }

  function* addressesAt(start: number): Generator<Address> {
    // `near San Diego CA`: the word stays with the city, as in `near San Diego, CA`.
    const isLed = start === 0 && isLocator(words[start]);
    for (const { end, isCity, name } of namesAt(isLed ? start + 1 : start)) {
      if (!isCity) continue;
      const city = words.slice(start, end);
      for (const region of regionsAt(afterDash(end))) {
        // `New York USA` is the state, and `Hong Kong China` the territory.
        if (locates(region.name, name, region.parts.length > 1) && !isRegionOf(name, region.name))
          yield {
            start,
            end: region.end,
            parts: [city, ...region.parts],
            region: region.name,
            startsInCity: true,
          };
      }
      // `Madison Indiana` is a town in the state, not a list with the Indiana in Pennsylvania.
      if (!isLed && (start === 0 || !isStateFirst(name)))
        yield { start, end, parts: [city], region: undefined, startsInCity: true };
    }
    for (const { end, name, parts } of regionsAt(start)) {
      const endsAddress = start === 0 && cityBefore !== undefined && locates(name, cityBefore);
      // After a city that has no site there, a state still says where it is: `Orange TX USA` is a
      // smaller town. A territory, or a state that is a city too, is a place: `Denver New York USA`.
      const isPlace = start === 0 || countryParts(name).length === 0 || canEndCities(name);
      if (endsAddress || (parts.length > 1 && isPlace))
        yield { start, end, parts, region: name, startsInCity: false };
    }
  }

  /** The words that no reading of the rest starts at, so that each is tried once. */
  const failed = new Set<number>();
  function readFrom(index: number): Address[] | undefined {
    let start = index;
    while (start < words.length && isSeparator(words[start])) start++;
    if (start === words.length) return [];
    if (failed.has(start)) return;
    for (const address of addressesAt(start)) {
      const rest = readFrom(address.end);
      if (rest) return [address, ...rest];
    }
    failed.add(start);
    return;
  }

  const addresses = readFrom(0);
  return addresses && addresses.length > 0 ? { addresses, words } : undefined;
}

/** Whether a place ends in a region typed after its city: `New Haven CT`. */
export function endsInRegion(text: string, terms: Term[]): boolean {
  const last = readAddresses(text, terms)?.addresses.at(-1);
  return last?.region !== undefined && last.parts.length > 1;
}

/** Whether a place is one address, whatever `and` its region's name holds. */
export const isOneAddress = (text: string, terms: Term[]): boolean =>
  readAddresses(text, terms)?.addresses.length === 1;

/**
 * Whether the city that ends a run has a region's name that a comma would make the
 * region of the cities before it, none of which is there: `Denver New York`.
 */
function isPlaceOfItsOwn(text: string, addresses: Address[]): boolean {
  const names = addresses.map(({ parts: [city = []] }) => placeOf(text, city).text);
  const last = names.pop() ?? '';
  return isRegionName(last) && listEnd(last, names) === 'region';
}

/** The runs of words that the commas of a list set apart. */
function runsOf(list: LocationToken[]): Term[][] {
  const runs: Term[][] = [[]];
  for (const token of list) {
    if (token.kind === 'term') runs.at(-1)?.push(token.term);
    else runs.push([]);
  }
  return runs;
}

/**
 * The tokens with a comma or an operator between the places of a list that had none.
 * As one place they would have to match at one site, and the words of a city's name
 * lose most of its studies without the phrase.
 *
 * - A run of words made up wholly of known cities is those cities, as with commas
 *   between them: `Boston Chicago, USA`.
 * - A region typed after a known city is its region: `New Haven CT`. It belongs to that
 *   city alone, so `AND` joins the address to the one before or after it: `Paris,
 *   London UK`; in a series that a lowercase `or` ends, `OR` does. What names no known
 *   place before it is part of the address (`Yale, New Haven CT`), and so is a country
 *   or a ZIP code after it.
 * - A list that such an address splits has a region for each part, which holds no city
 *   that is elsewhere: `Berlin, Boston, MA, London UK`.
 */
export function resolveSpaces(text: string, tokens: LocationToken[]): LocationToken[] {
  const resolved: LocationToken[] = [];
  for (let start = 0; start < tokens.length; ) {
    let end = start;
    while (isInList(tokens[end])) end++;
    if (end > start) resolved.push(...resolveList(text, tokens, start, end));
    const after = tokens[end];
    if (after) resolved.push(after);
    start = end + 1;
  }
  return resolved;
}

/** Whether two names are of one state or country, or the first is a state or territory of the second. */
function isWithin(region: string, other: string): boolean {
  const [name, holder] = [countryOfCode(region) ?? region, countryOfCode(other) ?? other];
  const states = countryParts(other).map((state) => state.name);
  return (
    isSameCountry(name, holder) ||
    countryParts(region).some((state) => states.includes(state.name)) ||
    isRegionOf(region, other)
  );
}

/**
 * Whether words that hold no known city still end an address of their own before one in
 * `region`: with a state's code (`Somerset NJ`), or with the name of a region that is
 * not in it (`Krefeld Germany` before `Calgary Canada`). Held to `region` as a facility
 * there, they would find nothing. A facility's own name can end in the region it is in:
 * `University of Texas, Houston TX`.
 */
function endsElsewhere(text: string, terms: Term[], region: string): boolean {
  const words = isZipCode(terms.at(-1)) ? terms.slice(0, -1) : terms;
  for (let count = Math.min(MAX_NAME_TERMS, words.length - 1); count > 0; count--) {
    const { text: name } = placeOf(text, words.slice(-count));
    if (isRegionName(name)) return isStateCode(name) || !isWithin(name, region);
  }
  return false;
}

/** The city of an address that names no region, which a comma can still give one. */
const bareCity = (text: string, address: Address | undefined): string | undefined =>
  address?.region === undefined && address?.parts[0]
    ? placeOf(text, address.parts[0]).text
    : undefined;

/** The state of an address that is a state and its country, with no city before them: `TX USA`. */
function stateWithCountry(address: Address | undefined): string | undefined {
  if (!address || address.startsInCity || address.parts.length === 1) return;
  return countryParts(address.region ?? '').length > 0 ? address.region : undefined;
}

/** One place of a list: an address, or words that name none this file knows. */
interface Listed {
  address: Address | undefined;
  /** The comma after it: its place among the resolved tokens, and whether it stands for an `and`. */
  comma?: { index: number; isAnd: boolean };
  terms: Term[];
}

/** Whether a place of a list is known not to be in a region. */
function isElsewhere(text: string, { address, terms }: Listed, region: string): boolean {
  if (!address) return endsElsewhere(text, terms, region);
  const city = bareCity(text, address);
  return city === undefined ? !isWithin(address.region ?? '', region) : !hasSitesIn(city, region);
}

/**
 * The places that the region they are listed before does not hold: `Berlin` in `Berlin,
 * Boston, MA`. The one right before the region is in it, whatever the registry has there.
 */
function placesElsewhere(text: string, listed: Listed[]): Listed[] {
  const isRegion = ({ address }: Listed) => address?.region !== undefined && !address.startsInCity;
  const last = listed.findLastIndex((place) => !isRegion(place));
  const region = listed[last + 1]?.address?.region;
  if (last < 1 || region === undefined) return [];
  return listed.slice(0, last).filter((place) => isElsewhere(text, place, region));
}

/** A comma of a list: the words and the last address before it, and the first after it. */
interface Boundary {
  before: Address | undefined;
  first: Address | undefined;
  /** Whether an `and` or a symbol stands there: `Yelm; Pasadena CA`. */
  isAnd: boolean;
  previous: Term[];
  terms: Term[];
}

/** Whether a comma ends one address and starts another, where either has a region of its own. */
function isNewPlace(text: string, { before, first, isAnd, previous, terms }: Boundary): boolean {
  const isAfterAddress = before?.startsInCity === true && before.region !== undefined;
  // `Boston MA, Harvard`, but `New Haven CT, 06510`.
  if (!first) return isAfterAddress && terms.length > 0 && !isZipCode(terms[0]);
  // A region is that of the city before the comma: `Buffalo, New York USA`.
  if (!first.startsInCity) return false;
  // A city with a country's name is the country: `New Haven CT, Singapore`.
  if (isCountryName(placeOf(text, terms).text)) return false;
  if (first.region === undefined) return isAfterAddress;
  // `Yale, New Haven CT` is one address, and `Somerset NJ, Temple TX` two.
  return isAnd || before !== undefined || endsElsewhere(text, previous, first.region);
}

const AND_JOINT: Joint = { kind: 'AND', isImplied: true };

/** The tokens of one list, from `start` to `end`. */
function resolveList(
  text: string,
  tokens: LocationToken[],
  start: number,
  end: number,
): LocationToken[] {
  const list = tokens.slice(start, end);
  const commas = list.filter((token) => token.kind === ',');
  const next = tokens[end];
  const isSeries =
    next?.kind === 'OR' && next.isImplied && !commas.some((comma) => 'isAnd' in comma);
  const joint: Joint = { kind: isSeries ? 'OR' : 'AND', isImplied: true };

  const resolved: LocationToken[] = [];
  const pushTerms = (terms: Term[]) =>
    resolved.push(...terms.map((term) => ({ kind: 'term', term }) as const));
  /** The places since the last operator, or since the last state with its country. */
  let listed: Listed[] = [];
  function pushComma(comma: LocationToken) {
    const place = listed.at(-1);
    if (place) place.comma = { index: resolved.length, isAnd: 'isAnd' in comma };
    resolved.push(comma);
  }
  /**
   * Ends the places listed so far, where another has a region of its own. Theirs then holds
   * them alone, and one that is elsewhere is a place anywhere: `Berlin, Boston, MA, London UK`.
   */
  function endPlaces() {
    for (const { comma } of placesElsewhere(text, listed))
      if (comma) resolved[comma.index] = comma.isAnd ? AND_JOINT : joint;
    listed = [];
  }

  /** The last address before the run being read, none for a facility or a region that opens the list. */
  let before: Address | undefined;
  let previous: Term[] = [];
  /**
   * The comma between words that name no known place and a state's code, which can be the
   * end of a facility's name: `Advanced Healthcare, SC, Milwaukee WI`.
   */
  let codeComma: number | undefined;
  for (const [i, terms] of runsOf(list).entries()) {
    const comma = commas[i - 1];
    const run = readAddresses(text, terms, bareCity(text, before));
    const state = stateWithCountry(run?.addresses[0]);
    // As the region of the list, the state would hold every place before it to a site there, so
    // the run stays as typed where one is elsewhere: `Barcelona, Edina, MN United States`.
    const read = state && listed.some((place) => isElsewhere(text, place, state)) ? undefined : run;
    if (state) listed = [];
    const addresses = read?.addresses ?? [];
    const [first] = addresses;
    if (comma) {
      const isAnd = previous.length > 0 && ('isAnd' in comma || isConjunction(terms[0]));
      const isNew = isNewPlace(text, { before, first, isAnd, previous, terms });
      if (isNew) {
        endPlaces();
        if (codeComma !== undefined) resolved[codeComma] = AND_JOINT;
      }
      const isLoneCode = terms.length === 1 && isStateCode(placeOf(text, terms).text);
      codeComma = isLoneCode && previous.length > 0 && !before ? resolved.length : undefined;
      if (isNew) resolved.push(joint);
      else pushComma(comma);
    }
    if (read && (addresses.length > 1 || (first?.parts.length ?? 0) > 1)) {
      for (const [n, address] of addresses.entries()) {
        const last = addresses[n - 1];
        if (last) {
          const isAnd = read.words
            .slice(last.end, address.start)
            .some((term) => isSeparator(term) && !isDash(term));
          const isApart =
            last.region ||
            address.region ||
            (n === addresses.length - 1 && isPlaceOfItsOwn(text, addresses));
          if (isApart) {
            endPlaces();
            resolved.push(isAnd ? AND_JOINT : joint);
          } else pushComma({ kind: ',', ...(isAnd && { isAnd }) });
        }
        listed.push({ address, terms });
        for (const [part, names] of address.parts.entries()) {
          if (part > 0) resolved.push({ kind: ',', isInAddress: true });
          pushTerms(names);
        }
      }
    } else {
      pushTerms(terms);
      if (terms.length > 0) listed.push({ address: first, terms });
    }
    const last = addresses.at(-1);
    if (terms.length > 0) before = i > 0 || last?.startsInCity ? last : undefined;
    previous = terms;
  }

  const hasJoint = resolved.some(({ kind }) => kind === 'AND' || kind === 'OR');
  if (hasJoint) endPlaces();

  const opener = tokens[start - 1]?.kind;
  const isBoundTighter = opener === 'NOT' || (isSeries && opener === 'AND');
  return isBoundTighter && hasJoint
    ? [{ kind: '(', isImplied: true }, ...resolved, { kind: ')', isImplied: true }]
    : resolved;
}
