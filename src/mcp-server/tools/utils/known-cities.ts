/**
 * @fileoverview What is known of cities: which names are a city's, the regions each has
 * sites in, and the cities that share the name of a country or a state.
 * @module mcp-server/tools/utils/known-cities
 */

import { MAJOR_CITIES, OTHER_CITIES } from './city-names.js';
import {
  countryKey,
  countryOfCode,
  countryParts,
  foldedKey,
  isPartReadAsWhole,
  isSameCountry,
  isStateCode,
  isUnitedStates,
  nameKey,
  territoriesOf,
  territoryOf,
} from './place-names.js';

/** A city that has the name of a state or province. */
interface StateNamedCity {
  /** Other names callers give it. */
  aliases?: readonly string[];
  /** What the registry files its sites under besides its name: boroughs, neighborhoods. */
  districts?: readonly string[];
  /** The states and provinces it is in, from the registry's sites in each. */
  states: readonly string[];
}

const STATE_NAMED_CITIES: Record<string, StateNamedCity> = {
  'New York': {
    states: ['New York'],
    aliases: ['New York City', 'NYC', 'Nueva York'],
    districts: [
      'Bronx',
      'Brooklyn',
      'Queens',
      'Staten Island',
      'Manhattan',
      'Flushing',
      'Jamaica',
      'Fresh Meadows',
      'Glen Oaks',
      'Long Island City',
      'Elmhurst',
      'Forest Hills',
      'Rosedale',
      'Kew Gardens',
      'Bayside',
      'Astoria',
      'Jackson Heights',
      'Rego Park',
      'Springfield Gardens',
      'Ridgewood',
      'Richmond Hill',
      'Hollis',
      'Queens Village',
      'Maspeth',
    ],
  },
  Quebec: { states: ['Quebec'], aliases: ['Quebec City'], districts: ['Sainte-Foy', 'Ste-Foy'] },
  Delaware: { states: ['Ohio'] },
  Indiana: { states: ['Pennsylvania'] },
  Oregon: { states: ['Ohio', 'Wisconsin'] },
  Virginia: { states: ['Minnesota'] },
  Washington: { states: ['Illinois', 'Missouri', 'North Carolina', 'Pennsylvania'] },
  Wyoming: { states: ['Michigan', 'Minnesota'] },
};

/** A country or state with a city of the same name that a list of cities can end in. */
interface CityToo {
  /** The value to search the city field for. The other ones, countries, are found by their name. */
  city?: string;
  /** The major cities filed in it in ten studies or more. */
  holds: readonly string[];
}

/** `Boston, New York`; `Beijing, Shanghai, Hong Kong`. */
const CITIES_TOO: Record<string, CityToo> = {
  'New York': { city: 'New York', holds: ['New York', 'Rochester', 'Rome'] },
  Washington: { city: 'Washington', holds: ['Washington', 'Seattle', 'Vancouver'] },
  DC: { city: 'Washington', holds: ['Washington'] },
  Quebec: { city: 'Quebec', holds: ['Montreal'] },
  Victoria: { city: 'Victoria', holds: ['Melbourne'] },
  Singapore: { holds: ['Singapore'] },
  'Hong Kong': { holds: [] },
  Macau: { holds: [] },
  Luxembourg: { holds: [] },
  Monaco: { holds: [] },
};

/** The cities of a list, each with the codes in parentheses after it: `London (ON KY gb)`. */
const citiesOf = (list: string) =>
  list.split(', ').map((city) => {
    const [name = '', codes] = city.split(/ \(|\)/);
    return [nameKey(name), codes?.split(' ') ?? []] as const;
  });

const MAJOR_CITY_KEYS = new Set(citiesOf(MAJOR_CITIES).map(([key]) => key));

const STATE_NAMED_CITY_BY_KEY = new Map(
  Object.entries(STATE_NAMED_CITIES).flatMap(([city, { aliases = [], districts = [], states }]) =>
    [city, ...aliases].map(
      (name) => [nameKey(name), { filedAs: [city, ...districts], states }] as const,
    ),
  ),
);

/** By `countryKey`, so that `Hongkong` and `Hong Kong SAR` reach the row of `Hong Kong`. */
const CITY_TOO_BY_KEY = new Map(
  Object.entries(CITIES_TOO).map(([name, { city, holds }]) => {
    const key = countryKey(name);
    return [key, { city, holds: new Set([key, ...holds.map(nameKey)]) }] as const;
  }),
);

/**
 * The keys of the regions a city's codes stand for: each code in capitals, and the names
 * of the states and countries. `WA` is Washington, or Western Australia for a city with
 * `au` as well.
 */
function regionKeys(codes: readonly string[]): Set<string> {
  const countries = codes
    .filter((code) => code === code.toLowerCase())
    .map((code) => countryKey(countryOfCode(code) ?? code));
  const states = codes
    .filter((code) => code !== code.toLowerCase())
    .flatMap((code) => {
      const parts = countryParts(code);
      const named = parts.filter(({ country }) => countries.includes(countryKey(country)));
      return named.length > 0 ? named : parts.filter(({ country }) => isUnitedStates(country));
    });
  return new Set([
    ...codes.map((code) => code.toUpperCase()),
    ...countries,
    ...states.flatMap(({ country, name }) => [nameKey(name), countryKey(country)]),
  ]);
}

/** The regions each known city has sites in. */
const REGIONS_BY_CITY = new Map(
  [...citiesOf(OTHER_CITIES), ...citiesOf(MAJOR_CITIES)].map(
    ([city, codes]) => [city, regionKeys(codes)] as const,
  ),
);

/**
 * Whether a state's name before one of `states` is that of the city there: `New York`
 * in New York, `Washington` in the District of Columbia.
 */
export function isCityOfNamesake(name: string, states: readonly string[]): boolean {
  return (
    states.includes(name) || (name === 'Washington' && states.includes('District of Columbia'))
  );
}

/** What the name that ends a list is there: a region, a city, or either. */
export type ListEnd = 'city' | 'either' | 'region';

/**
 * What a country's or state's name is at the end of a list of `places`. It is a
 * city's where a major city it does not hold is one of them (`Boston, New York`),
 * and the region's where it holds one (`Rochester, New York`) or only one place is
 * named (`Strong Memorial Hospital, New York`). Several places that say neither
 * leave it open. A name that is no city's is the region's, but a territory with a major
 * city elsewhere before it is a place of its own as a city is: `Paris, Réunion`.
 */
export function listEnd(region: string, places: readonly string[]): ListEnd {
  const keys = places.map(nameKey);
  const holds = CITY_TOO_BY_KEY.get(countryKey(region))?.holds;
  if (!holds) {
    const isElsewhere = (place: string) =>
      MAJOR_CITY_KEYS.has(nameKey(place)) && !hasSitesIn(place, region);
    // `KY` is Kentucky, though the Cayman Islands have the code too.
    const isTerritory = !isStateCode(region) && territoryOf(region) !== undefined;
    return isTerritory && places.some(isElsewhere) ? 'city' : 'region';
  }
  if (keys.some((key) => MAJOR_CITY_KEYS.has(key) && !holds.has(key))) return 'city';
  return keys.length < 2 || keys.some((key) => holds.has(key)) ? 'region' : 'either';
}

/** The city field's value for a region's name that is a city's, none for a country's. */
export function cityOf(region: string): string | undefined {
  return CITY_TOO_BY_KEY.get(countryKey(region))?.city;
}

/** Whether a list of cities can end in a country's or state's name, as in one more of them. */
export function canEndCities(region: string): boolean {
  return CITY_TOO_BY_KEY.has(countryKey(region));
}

/** Whether a name is a state's before it is that of a small city elsewhere: `Indiana`, not `New York`. */
export function isStateFirst(name: string): boolean {
  return (
    STATE_NAMED_CITY_BY_KEY.has(nameKey(name)) &&
    countryParts(name).length > 0 &&
    !canEndCities(name)
  );
}

/** Whether a name is that of a city many studies have a site in. */
export function isKnownCity(place: string): boolean {
  return REGIONS_BY_CITY.has(nameKey(place));
}

/** Whether a known city has sites in a state, province, or country, by its name or code. */
export function hasSitesIn(city: string, region: string): boolean {
  const regions = REGIONS_BY_CITY.get(nameKey(city));
  if (!regions) return false;
  return (
    regions.has(foldedKey(region).toUpperCase()) ||
    regions.has(countryKey(region)) ||
    countryParts(region).some(
      ({ country, name }) =>
        regions.has(nameKey(name)) || (isPartReadAsWhole(name) && regions.has(countryKey(country))),
    )
  );
}

/**
 * Whether a known city is in none of some territories, nor in the rest of the country they
 * belong to: `Seoul` for Hong Kong and China. So is Taipei, though the registry files a few
 * of its sites under China: it is in a territory that is not among them.
 */
export function isOutside(city: string, territories: readonly string[], country: string): boolean {
  if (!isKnownCity(city) || territories.some((name) => hasSitesIn(city, name))) return false;
  return (
    !hasSitesIn(city, country) || territoriesOf(country).some(({ name }) => hasSitesIn(city, name))
  );
}

/**
 * The names the city field files a city under that has a state's name, its own first,
 * where it is in one of `states`: `New York` in New York, `Washington` in Pennsylvania.
 * The registry files many sites in New York under a borough or a neighborhood.
 */
export function cityNamesIn(
  place: string,
  states: readonly string[],
): readonly string[] | undefined {
  const city = STATE_NAMED_CITY_BY_KEY.get(nameKey(place));
  return city?.states.some((state) => states.includes(state)) ? city.filedAs : undefined;
}

/**
 * The city that shares its state's name, by the names the city field files it under,
 * with that state: `New York` and `Quebec`. None where `country` or `state` is another.
 */
export function cityOfOwnState(
  place: string,
  country: string,
  state: string | undefined,
): { names: readonly string[]; state: string } | undefined {
  const city = STATE_NAMED_CITY_BY_KEY.get(nameKey(place));
  const own = countryParts(city?.filedAs[0] ?? '').find(
    (part) => city?.states.includes(part.name) && isSameCountry(part.country, country),
  );
  if (!city || !own) return;
  if (state !== undefined && !countryParts(state).some(({ name }) => name === own.name)) return;
  return { names: city.filedAs, state: own.name };
}
