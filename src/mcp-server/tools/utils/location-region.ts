/**
 * @fileoverview The country and state that a comma-separated list of places ends
 * in, and which of its other entries are places there.
 * @module mcp-server/tools/utils/location-region
 */

import { cityNamesIn, isCityOfNamesake, isOutside, type ListEnd, listEnd } from './known-cities.js';
import type { Entry } from './location-entries.js';
import {
  countryOfCode,
  isSameCountry,
  isStateCode,
  isUnmistakableCountry,
  territoryIn,
} from './place-names.js';

/** The country and state that hold the other places of a list. At least one is named. */
export interface Region {
  country: Entry | undefined;
  /** What the name it ends in is, which a city can have as well. `city` asks for places anywhere. */
  end: ListEnd;
  places: Entry[];
  state: RegionState | undefined;
  /** The country's territories that the list names, each a country to the registry. */
  territories: Entry[];
}

/** A state, with the countries it can be in here: two for `WA` where the list names none. */
interface RegionState {
  countries: string[];
  entry: Entry;
  /** Its name in each of them. */
  names: string[];
}

/** The state's or province's names an entry can have in `countries`. */
const stateNamesIn = ({ parts }: Entry, countries: string[]): string[] =>
  parts
    .filter((part) => countries.some((country) => isSameCountry(part.country, country)))
    .map(({ name }) => name);

/** The country an entry names, a code's included. */
const countryNamed = ({ isCountry, name }: Entry): string | undefined =>
  isCountry ? name : countryOfCode(name);

/** Whether an entry is a territory of a country: `Hong Kong` of `China`. */
const isTerritoryIn = (entry: Entry, country: string): boolean =>
  (entry.isCountry || entry.isCountryCode) && territoryIn(entry.name, country) !== undefined;

/** The entries that name a list's country and state: its last, or the country it opens with. */
function readEnds(
  entries: Entry[],
): { country: Entry | undefined; state: Entry | undefined } | undefined {
  const [first] = entries;
  const [beforeLast, last] = entries.slice(-2);
  if (!first || !beforeLast || !last) return;

  // `USA, Boston, MA`
  const earlierCountry = entries.find(
    (entry) => entry !== last && entry.isCountry && stateNamesIn(last, [entry.name]).length > 0,
  );
  if (earlierCountry) return { country: earlierCountry, state: last };

  const named = countryNamed(last);
  const isAfterState = named !== undefined && stateNamesIn(beforeLast, [named]).length > 0;
  const isAfterTerritory = named !== undefined && isTerritoryIn(beforeLast, named);
  // `CA` is Canada after a province of it (`Toronto, ON, CA`), and California elsewhere.
  if (last.isCountry || isAfterState || isAfterTerritory)
    return { country: last, state: isAfterState ? beforeLast : undefined };
  if (last.parts.length > 0) return { country: undefined, state: last };
  if (isUnmistakableCountry(first.name)) return { country: first, state: undefined };
  return;
}

/**
 * The region a list puts its places in, or `undefined` for a list that ends in
 * none, that names two countries or two states and so asks for a site in each, or
 * that holds a digit, since upstream refuses some such names inside `SEARCH[]`.
 *
 * A country's or a state's name is a city's where the list is written as an
 * address: a country's before a state's code or a state and its country (`Lebanon,
 * NH`; `Lebanon, New Hampshire, United States`), a state's before one in another
 * country (`Ontario, California`), before itself (`New York, NY`), or before the code
 * of one with a city of that name (`Washington, PA`), and Washington's before DC.
 * `Holland, Michigan` can be either, and asks for each.
 *
 * A territory before its country is a place there, though the registry files the two
 * as two countries: `Hong Kong, China`. `Taiwan, China` can be either, unless another
 * place makes it an address. A city in neither makes the list one of places anywhere:
 * `Seoul, Hong Kong, China`.
 */
export function readRegion(entries: Entry[]): Region | undefined {
  if (entries.some(({ hasDigit }) => hasDigit)) return;
  const ends = readEnds(entries);
  if (!ends) return;
  const { country, state } = ends;
  const others = entries.filter((entry) => entry !== country && entry !== state);

  const home = country && countryNamed(country);
  const countries = home === undefined ? (state?.parts ?? []).map((part) => part.country) : [home];
  const stateNames = state ? stateNamesIn(state, countries) : [];

  const isHome = (entry: Entry) =>
    home !== undefined && entry.isCountry && isSameCountry(entry.name, home);
  const isTerritory = (entry: Entry) =>
    home !== undefined && state === undefined && isTerritoryIn(entry, home);
  const abroad = others.filter(
    (entry) =>
      !isHome(entry) &&
      !isTerritory(entry) &&
      stateNamesIn(entry, countries).length === 0 &&
      (entry.isCountry || entry.isCountryCode || isStateCode(entry.name)),
  );
  const isAddress = state !== undefined && (country !== undefined || isStateCode(state.name));
  const isCity = (entry: Entry) => isAddress && entry.isCountry && !entry.isCountryCode;
  if (abroad.length > 1 || !abroad.every(isCity)) return;

  const isSameState = (entry: Entry) =>
    stateNamesIn(entry, countries).some((name) => isCityOfNamesake(name, stateNames));
  const isCityOfState = ({ name }: Entry) =>
    state !== undefined && isStateCode(state.name) && cityNamesIn(name, stateNames) !== undefined;
  const otherStates = new Set(
    others
      .filter((entry) => !isSameState(entry) && !isCityOfState(entry))
      .flatMap((entry) => stateNamesIn(entry, countries).slice(0, 1)),
  );
  if (otherStates.size > (state ? 0 : 1)) return;

  // `Paris, France, Lyon, France` names one country, `Singapore, Singapore` the city in it.
  const territories = others.filter(isTerritory);
  const places = others.filter(
    (entry) =>
      !isHome(entry) && !isTerritory(entry) && !(isSameState(entry) && isStateCode(entry.name)),
  );
  const isTaiwanAlone =
    places.length === 0 && territories.some(({ name }) => isSameCountry(name, 'Taiwan'));
  if (isTaiwanAlone) return;
  const territoryNames = [...new Set(territories.map(({ name }) => name))];
  const isCityOutside = ({ name }: Entry) =>
    home !== undefined && isOutside(name, territoryNames, home);
  const end =
    territories.length > 0 && places.some(isCityOutside)
      ? 'city'
      : listEnd(
          (state ?? country)?.name ?? '',
          places.map(({ name }) => name),
        );
  // `Boston, New York, USA` lists two cities of one country.
  if (country && state && end === 'city')
    return { country, places: [...places, state], state: undefined, territories, end: 'region' };
  const isOnlyRegion = places.length === 0 && territories.length === 0;
  return {
    country,
    places: isOnlyRegion ? others.filter(({ name }) => !isUnmistakableCountry(name)) : places,
    state: state && { entry: state, countries, names: stateNames },
    territories,
    end: country && state ? 'region' : end,
  };
}
