/**
 * @fileoverview What place names mean to ClinicalTrials.gov: their folding, the
 * registry spellings of the country and US state synonyms it resolves, for
 * ranking a study's sites against a requested location, and the spellings of a
 * country its country field does not resolve or reads as another place.
 * @module mcp-server/tools/utils/place-names
 */

import { unaccentLatin, withoutMarks } from './text-fold.js';

/**
 * The words of a place name, folded the way upstream folds a location match so
 * a site ranks the way it was found: `Montréal` and `Montreal`, `Wrocław` and
 * `Wroclaw`, `St. Louis` and `St Louis`. Lowercased first, since stripping
 * marks before lowercasing changes context-dependent case mappings (`İ`); then
 * the accents taken off, the marks of every other script with them; then
 * periods and apostrophes deleted, so `D.C.` is one word, `dc`; then split on
 * every run of anything but letters and digits. Each step is one linear pass
 * over the name.
 */
export function foldedWords(name: string): string[] {
  return withoutMarks(unaccentLatin(name.toLowerCase()))
    .replace(/[.'’‘ʼ]/g, '')
    .split(/[^\p{L}\p{N}]+/u)
    .filter((w) => w.length > 0);
}

/** A place name's folded words joined by single spaces, the form the tables are keyed by. */
function foldedKey(name: string): string {
  return foldedWords(name).join(' ');
}

/**
 * Country synonyms, by the spelling the registry files on its site records.
 * Each synonym was measured to match exactly the registry spelling's studies
 * through `AREA[LocationCountry]` (symmetric difference 0); a row is added only
 * after the same check. The registry files the US territories as countries,
 * never as US states, so their codes are country rows.
 */
const COUNTRY_SYNONYMS: Record<string, readonly string[]> = {
  'United States': ['USA', 'US', 'U.S.A.', 'United States of America'],
  'United Kingdom': ['UK', 'U.K.', 'GB', 'Great Britain', 'Britain', 'England'],
  Czechia: ['Czech Republic'],
  'South Korea': ['Republic of Korea', 'Korea, Republic of'],
  Russia: ['Russian Federation'],
  Iran: ['Iran, Islamic Republic of', 'Islamic Republic of Iran'],
  Vietnam: ['Viet Nam'],
  Netherlands: ['Holland', 'The Netherlands'],
  Taiwan: ['Taiwan, Province of China'],
  Burma: ['Myanmar'],
  Eswatini: ['Swaziland'],
  'Côte d’Ivoire': ['Ivory Coast'],
  'Cabo Verde': ['Cape Verde'],
  'Puerto Rico': ['PR'],
  Guam: ['GU'],
  'Virgin Islands': ['VI'],
  'American Samoa': ['AS'],
  'Northern Mariana Islands': ['MP'],
};

/**
 * The 50 state abbreviations and DC, by the name the registry files. Each was
 * measured bound to the United States, as find_eligible binds a state:
 * `AREA[LocationState]"WA"` with `AREA[LocationCountry]"United States"` matches
 * exactly the studies `Washington` does. Unbound they differ (`WA` also covers
 * Western Australia), so these rows apply only to a United States request.
 */
const US_STATE_ABBREVIATIONS: Record<string, string> = {
  AL: 'Alabama',
  AK: 'Alaska',
  AZ: 'Arizona',
  AR: 'Arkansas',
  CA: 'California',
  CO: 'Colorado',
  CT: 'Connecticut',
  DE: 'Delaware',
  FL: 'Florida',
  GA: 'Georgia',
  HI: 'Hawaii',
  ID: 'Idaho',
  IL: 'Illinois',
  IN: 'Indiana',
  IA: 'Iowa',
  KS: 'Kansas',
  KY: 'Kentucky',
  LA: 'Louisiana',
  ME: 'Maine',
  MD: 'Maryland',
  MA: 'Massachusetts',
  MI: 'Michigan',
  MN: 'Minnesota',
  MS: 'Mississippi',
  MO: 'Missouri',
  MT: 'Montana',
  NE: 'Nebraska',
  NV: 'Nevada',
  NH: 'New Hampshire',
  NJ: 'New Jersey',
  NM: 'New Mexico',
  NY: 'New York',
  NC: 'North Carolina',
  ND: 'North Dakota',
  OH: 'Ohio',
  OK: 'Oklahoma',
  OR: 'Oregon',
  PA: 'Pennsylvania',
  RI: 'Rhode Island',
  SC: 'South Carolina',
  SD: 'South Dakota',
  TN: 'Tennessee',
  TX: 'Texas',
  UT: 'Utah',
  VT: 'Vermont',
  VA: 'Virginia',
  WA: 'Washington',
  WV: 'West Virginia',
  WI: 'Wisconsin',
  WY: 'Wyoming',
  DC: 'District of Columbia',
};

/**
 * Spellings of a country that `AREA[LocationCountry]` was measured to match no
 * study under (#264), by a name it resolves. Keyed with periods and spaces gone,
 * so `U.A.E.` and `P. R. China` reach their rows.
 */
const UNRESOLVED_COUNTRY_NAMES: Record<string, readonly string[]> = {
  'United Arab Emirates': ['UAE'],
  'Saudi Arabia': ['KSA'],
  China: ['PRC', 'PR China', 'Peoples Republic of China', 'Mainland China'],
  'South Korea': ['ROK', 'S Korea'],
  'South Africa': ['RSA'],
  'Democratic Republic of the Congo': ['DRC'],
  Turkey: ['Turkiye'],
};

/**
 * The codes of the Canadian provinces and territories and the Australian states.
 * `NL`, `PE`, `SK`, and `SA` are country codes too, as US state codes are.
 */
const PROVINCE_CODES = 'AB BC MB NB NL NS NT NU ON PE QC SK YT NSW VIC QLD SA WA TAS ACT'.split(
  ' ',
);

/** The names behind `PROVINCE_CODES`. */
const PROVINCE_NAMES = [
  'Alberta',
  'British Columbia',
  'Manitoba',
  'New Brunswick',
  'Newfoundland',
  'Newfoundland and Labrador',
  'Nova Scotia',
  'Northwest Territories',
  'Nunavut',
  'Ontario',
  'Prince Edward Island',
  'Quebec',
  'Saskatchewan',
  'Yukon',
  'New South Wales',
  'Victoria',
  'Queensland',
  'South Australia',
  'Western Australia',
  'Tasmania',
  'Northern Territory',
  'Australian Capital Territory',
];

/**
 * Names of part of a country that `AREA[LocationCountry]` reads as all of it:
 * the parts of the United Kingdom, the West Bank as the Palestinian Territories,
 * and Bohemia, a town in New York as well, as Czechia.
 */
const PARTS_READ_AS_WHOLE = [
  'England',
  'Scotland',
  'Wales',
  'Northern Ireland',
  'North Ireland',
  'West Bank',
  'Bohemia',
];

/** Regions of more than one country that a caller sets beside one. */
const WORLD_REGIONS = [
  'Africa',
  'Asia',
  'EU',
  'Europe',
  'Latin America',
  'Middle East',
  'North America',
  'Oceania',
  'South America',
];

/** Initials that name a country wherever they stand in a location. */
const COUNTRY_INITIALS = new Set(['usa', 'us', 'uk', 'uae']);

const COUNTRY_BY_KEY = new Map(
  Object.entries(COUNTRY_SYNONYMS).flatMap(([registry, synonyms]) =>
    synonyms.map((synonym) => [foldedKey(synonym), registry] as const),
  ),
);

const US_STATE_BY_KEY = new Map(
  Object.entries(US_STATE_ABBREVIATIONS).map(([abbr, name]) => [foldedKey(abbr), name] as const),
);

const UNITED_STATES_KEY = foldedKey('United States');

/** A country name in lowercase without its periods and spaces, accents kept. */
function compactKey(name: string): string {
  return name.toLowerCase().replace(/[.\s]/g, '');
}

const RESOLVED_BY_COMPACT_KEY = new Map(
  Object.entries(UNRESOLVED_COUNTRY_NAMES).flatMap(([resolved, names]) =>
    names.map((name) => [compactKey(name), resolved] as const),
  ),
);

/** The country names `AREA[LocationCountry]` was measured to resolve as written, in lowercase. */
const RESOLVED_AS_WRITTEN = new Set(
  [...Object.values(COUNTRY_SYNONYMS).flat(), 'The Bahamas', 'The Gambia'].map((name) =>
    name.toLowerCase(),
  ),
);

const PART_OF_COUNTRY_KEYS = new Set([
  ...US_STATE_BY_KEY.keys(),
  ...[...PROVINCE_CODES, ...PARTS_READ_AS_WHOLE].map(foldedKey),
]);

/**
 * A folded name without `and` and `the`, which not every spelling of a country or
 * region holds, and with `Saint` as `St`.
 */
function nameKey(name: string): string {
  return foldedWords(name)
    .filter((word) => word !== 'and' && word !== 'the')
    .map((word) => (word === 'saint' ? 'st' : word))
    .join(' ');
}

const REGION_NAMES = new Intl.DisplayNames(['en'], { type: 'region', fallback: 'none' });

/**
 * The English name of every country and territory that has a two-letter code, and
 * the registry's own where a runtime can have another (`China mainland`,
 * `Türkiye`, `Hong Kong SAR China`, `Congo - Brazzaville`) or none, as for a
 * country that is no more.
 */
const COUNTRY_NAME_KEYS = new Set(
  [
    ...Array.from({ length: 26 * 26 }, (_, i) =>
      REGION_NAMES.of(String.fromCharCode(65 + Math.floor(i / 26), 65 + (i % 26))),
    ).filter((name) => name !== undefined),
    ...Object.keys(COUNTRY_SYNONYMS),
    ...Object.keys(UNRESOLVED_COUNTRY_NAMES),
    'Hong Kong',
    'Macau',
    'Congo',
    'Republic of the Congo',
    'Holy See',
    'French Southern and Antarctic Lands',
    'United States Minor Outlying Islands',
    'Netherlands Antilles',
    'Serbia and Montenegro',
    'Yugoslavia',
    'Federal Republic of Yugoslavia',
  ].map(nameKey),
);

/** The names of places wider than a city that are neither a country nor in `PART_OF_COUNTRY_KEYS`. */
const WIDE_AREA_KEYS = new Set(
  [...Object.values(US_STATE_ABBREVIATIONS), ...PROVINCE_NAMES, ...WORLD_REGIONS].map(nameKey),
);

/** A name written as initials with periods: `U.S.`, `U. S`. */
const DOTTED_INITIALS = /^(?:\p{L}\.\s*)+\p{L}?$/u;

/**
 * The registry's spelling of a requested country when it folds (`foldedWords`)
 * to a synonym row — `USA` and `u.s.a.` give `United States` — else the request
 * as given.
 */
export function registryCountry(requested: string): string {
  return COUNTRY_BY_KEY.get(foldedKey(requested)) ?? requested;
}

/**
 * The registry's spelling of a requested state: a US state or DC abbreviation
 * (`WA`, `d.c.`) gives its name when `country` is, or resolves through
 * `registryCountry` to, the United States; anything else is returned as given.
 */
export function registryState(requested: string, country: string): string {
  if (foldedKey(registryCountry(country)) !== UNITED_STATES_KEY) return requested;
  return US_STATE_BY_KEY.get(foldedKey(requested)) ?? requested;
}

/** `the` before a country's name, or after its comma as in `Netherlands, The`. */
const ARTICLE = /^\s*the\s+(?=\S)|(?<=\S)\s?,\s*the\s*$/i;

/**
 * A spelling of a requested country that `AREA[LocationCountry]` resolves, for
 * one it matches no study under: `UAE`, `the United States`, `U.S.` (#264). Any
 * other name is returned as given.
 */
export function resolvableCountry(requested: string): string {
  if (RESOLVED_AS_WRITTEN.has(requested.trim().toLowerCase())) return requested;
  const name = requested.replace(ARTICLE, '');
  const resolved = RESOLVED_BY_COMPACT_KEY.get(compactKey(name));
  if (resolved !== undefined) return resolved;
  return DOTTED_INITIALS.test(name.trim()) ? name.replace(/[.\s]/g, '') : name;
}

/**
 * The value to search `AREA[LocationCountry]` for when a caller names a place
 * that may be a country: `resolvableCountry`'s spelling, without the accents the
 * field does not fold (`México` matches no study there). A name that is no
 * country keeps its accents, so an unaccented spelling of a city never appears
 * in a query that did not search the city by it.
 */
export function countryFieldValue(place: string): string {
  const name = resolvableCountry(place);
  const plain = unaccentLatin(name);
  if (plain === name) return name;
  return isCountryName(plain) ? resolvableCountry(plain) : name;
}

/**
 * Whether a place is a country's name in English, or a synonym this file holds.
 * `Georgia` and `Holland` are, whatever else they name.
 */
export function isCountryName(place: string): boolean {
  const name = resolvableCountry(place);
  return COUNTRY_BY_KEY.has(foldedKey(name)) || COUNTRY_NAME_KEYS.has(nameKey(name));
}

/**
 * Whether a place is part of a country whose name or code
 * `AREA[LocationCountry]` reads as a whole one: `CA` is Canada there, `DE`
 * Germany, `Scotland` the United Kingdom.
 */
export function isPartOfCountry(place: string): boolean {
  return PART_OF_COUNTRY_KEYS.has(foldedKey(place));
}

/**
 * Whether a place is known to be wider than a city: a country, a state, province,
 * or other part of one, or a region of several. An `OR` after it joins it to what
 * follows (`Canada, OR USA`), where after a city it is Oregon (`Portland, OR USA`).
 * `Ontario`, a city in Oregon too, is read as the province.
 */
export function isWiderThanCity(place: string): boolean {
  return isCountryName(place) || isPartOfCountry(place) || WIDE_AREA_KEYS.has(nameKey(place));
}

/** Whether a place is the United States, by any name for it that this file holds. */
export function isUnitedStates(place: string): boolean {
  return foldedKey(registryCountry(resolvableCountry(place))) === UNITED_STATES_KEY;
}

/** Whether a word is the initials of a country: `USA`, `U.K.`, `uae`. */
export function isCountryInitials(word: string): boolean {
  return COUNTRY_INITIALS.has(foldedKey(word));
}

/**
 * Whether a place can only be a country, by its initials or by a synonym of more
 * than one word (`Czech Republic`). `Holland` is a city in Michigan as well.
 */
export function isUnmistakableCountry(place: string): boolean {
  const key = foldedKey(place);
  return COUNTRY_INITIALS.has(key) || (key.includes(' ') && COUNTRY_BY_KEY.has(key));
}
