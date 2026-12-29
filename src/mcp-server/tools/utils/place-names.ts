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
export function foldedKey(name: string): string {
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
  China: ['PRC', 'PR China', 'Peoples Republic of China', 'Mainland China', 'China mainland'],
  'South Korea': ['ROK', 'S Korea'],
  'South Africa': ['RSA'],
  'Democratic Republic of the Congo': ['DRC'],
  Turkey: ['Turkiye'],
  'Hong Kong': ['Hongkong', 'Hong Kong SAR', 'Hong Kong SAR China', 'HKSAR', 'HK SAR'],
  Macau: ['Macao', 'Macau SAR', 'Macau SAR China', 'Macao SAR', 'Macao SAR China'],
  'Virgin Islands': ['US Virgin Islands', 'United States Virgin Islands', 'USVI'],
  Reunion: ['La Réunion', 'La Reunion', 'Réunion Island', 'Reunion Island'],
  'Faroe Islands': ['Faeroe Islands'],
};

/**
 * The territories the registry files as countries, by the country each belongs to. Saint
 * Martin is left out: one study is filed under it, and many towns in France hold its name.
 */
const TERRITORIES: Record<string, readonly string[]> = {
  'United States': [
    'Puerto Rico',
    'Guam',
    'Virgin Islands',
    'American Samoa',
    'Northern Mariana Islands',
  ],
  China: ['Hong Kong', 'Macau', 'Taiwan'],
  France: [
    'Martinique',
    'Reunion',
    'Guadeloupe',
    'French Guiana',
    'Mayotte',
    'New Caledonia',
    'French Polynesia',
  ],
  'United Kingdom': ['Jersey', 'Bermuda', 'Cayman Islands', 'Gibraltar', 'Anguilla', 'Montserrat'],
  Netherlands: ['Aruba', 'Curacao', 'Netherlands Antilles'],
  Denmark: ['Greenland', 'Faroe Islands'],
  Finland: ['Aland Islands'],
  'New Zealand': ['Niue'],
  Australia: ['Christmas Island'],
};

/**
 * What a site filed under a territory's country can hold in place of the territory's
 * name: its name there, or a town that no other part of the country has. Upstream
 * matches an accented name apart from the plain one, and the registry files both.
 */
const TERRITORY_MARKS: Record<string, readonly string[]> = {
  'Hong Kong': ['Kowloon', 'Shatin'],
  Macau: ['Macao'],
  Taiwan: ['Taipei'],
  Reunion: ['Réunion'],
  Martinique: ['Fort-de-France'],
  Guadeloupe: ['Pointe-à-Pitre', 'Pointe-a-Pitre'],
  'French Guiana': ['Guyane', 'Cayenne'],
  'New Caledonia': ['Noumea'],
  'French Polynesia': ['Papeete'],
  Curacao: ['Curaçao'],
};

/**
 * The codes of the Canadian provinces and territories. `NL`, `PE`, and `SK` are
 * country codes too, as many US state codes are.
 */
const CANADIAN_PROVINCES: Record<string, string> = {
  AB: 'Alberta',
  BC: 'British Columbia',
  MB: 'Manitoba',
  NB: 'New Brunswick',
  NL: 'Newfoundland and Labrador',
  NS: 'Nova Scotia',
  NT: 'Northwest Territories',
  NU: 'Nunavut',
  ON: 'Ontario',
  PE: 'Prince Edward Island',
  QC: 'Quebec',
  SK: 'Saskatchewan',
  YT: 'Yukon',
};

/** The codes of the Australian states. `WA` is Washington too, and `SA` Saudi Arabia. */
const AUSTRALIAN_STATES: Record<string, string> = {
  NSW: 'New South Wales',
  VIC: 'Victoria',
  QLD: 'Queensland',
  SA: 'South Australia',
  WA: 'Western Australia',
  TAS: 'Tasmania',
  NT: 'Northern Territory',
  ACT: 'Australian Capital Territory',
};

/**
 * Names of part of a country that `AREA[LocationCountry]` reads as all of it,
 * by that country. Bohemia is a town in New York as well.
 */
const PARTS_READ_AS_WHOLE: Record<string, string> = {
  England: 'United Kingdom',
  Scotland: 'United Kingdom',
  Wales: 'United Kingdom',
  'Northern Ireland': 'United Kingdom',
  'North Ireland': 'United Kingdom',
  'West Bank': 'Palestinian Territories',
  Bohemia: 'Czechia',
};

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

/** The states and provinces known by a code, by the country each is part of. */
const CODED_PARTS = [
  ['United States', US_STATE_ABBREVIATIONS],
  ['Canada', CANADIAN_PROVINCES],
  ['Australia', AUSTRALIAN_STATES],
] as const;

const PART_OF_COUNTRY_KEYS = new Set(
  [
    ...CODED_PARTS.flatMap(([, names]) => Object.keys(names)),
    ...Object.keys(PARTS_READ_AS_WHOLE),
  ].map(foldedKey),
);

/**
 * A folded name without `and` and `the`, which not every spelling of a country or
 * region holds, and with `Saint` as `St`.
 */
export function nameKey(name: string): string {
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

/** A state, province, or other part of a country, and the country it is part of. */
export interface CountryPart {
  country: string;
  name: string;
}

/** The parts of countries by code and by name. `WA` names one in two countries. */
const COUNTRY_PARTS_BY_KEY = new Map<string, CountryPart[]>();
for (const [spelling, part] of [
  ...CODED_PARTS.flatMap(([country, names]) =>
    Object.entries(names).flatMap(([code, name]) =>
      [code, name].map((spelling) => [spelling, { country, name }] as const),
    ),
  ),
  ['Newfoundland', { country: 'Canada', name: 'Newfoundland and Labrador' }] as const,
  ...Object.entries(PARTS_READ_AS_WHOLE).map(
    ([name, country]) => [name, { country, name }] as const,
  ),
]) {
  const key = nameKey(spelling);
  COUNTRY_PARTS_BY_KEY.set(key, [...(COUNTRY_PARTS_BY_KEY.get(key) ?? []), part]);
}

const WORLD_REGION_KEYS = new Set(WORLD_REGIONS.map(nameKey));

/** Every name of a country, a state, or another part of a country. */
const REGION_KEYS = new Set([
  ...COUNTRY_NAME_KEYS,
  ...COUNTRY_PARTS_BY_KEY.keys(),
  ...[...Object.values(COUNTRY_SYNONYMS), ...Object.values(UNRESOLVED_COUNTRY_NAMES)]
    .flat()
    .map(nameKey),
]);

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
 * The registry's name for a country where a place is that name and other words, or
 * another name of a territory: `Hong Kong` for `Hong Kong SAR` and `Hongkong`. Most
 * sites write it alone.
 */
export function registryNameBeside(place: string): string | undefined {
  const name = resolvableCountry(place);
  const [whole, part] = [nameKey(place), nameKey(name)];
  if (whole === part) return;
  return ` ${whole} `.includes(` ${part} `) || territoryOf(name) ? name : undefined;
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
  return (
    isCountryName(place) || countryParts(place).length > 0 || WORLD_REGION_KEYS.has(nameKey(place))
  );
}

/**
 * The parts of countries a place can be, by name or code: none for a city, and
 * two for `WA`, Washington and Western Australia.
 */
export function countryParts(place: string): readonly CountryPart[] {
  return COUNTRY_PARTS_BY_KEY.get(nameKey(place)) ?? [];
}

/** Whether a place is a country's, a state's, or another part of a country's name or code. */
export function isRegionName(place: string): boolean {
  return (
    REGION_KEYS.has(nameKey(place)) ||
    countryOfCode(place) !== undefined ||
    // `U. S.`, `P. R. China`: initials a space sets apart.
    (/^\p{L}\.\s/u.test(place) && isCountryName(place))
  );
}

/**
 * Whether a place is part of a country whose name `AREA[LocationCountry]` reads
 * as the whole one, as it does `Scotland`.
 */
export function isPartReadAsWhole(place: string): boolean {
  return countryParts(place).some(({ name }) => Object.hasOwn(PARTS_READ_AS_WHOLE, name));
}

/** Whether a place is a state's code. Its name can be a city's as well, its code cannot. */
export function isStateCode(place: string): boolean {
  return isPartOfCountry(place) && !isPartReadAsWhole(place);
}

/**
 * The country a two-letter code stands for, `Canada` for `CA`, whatever else the
 * code names. `NH`, withdrawn with the New Hebrides, is New Hampshire alone,
 * though some runtimes still name a country for it.
 */
export function countryOfCode(place: string): string | undefined {
  const code = place.toUpperCase();
  return /^[A-Z]{2}$/.test(code) && code !== 'NH' ? REGION_NAMES.of(code) : undefined;
}

/** One key for every name of a country. */
export const countryKey = (name: string) => nameKey(registryCountry(countryFieldValue(name)));

/** Whether two names are of one country: `USA` and `United States`. */
export function isSameCountry(a: string, b: string): boolean {
  return countryKey(a) === countryKey(b);
}

/** A territory that the registry files as a country, and at some sites as part of one. */
export interface Territory {
  /** The country it belongs to. */
  country: string;
  /** What says that a site filed under its country is in it: its names, and towns only it has. */
  marks: readonly string[];
  /** Its name in the country field. */
  name: string;
}

const TERRITORY_BY_KEY = new Map<string, Territory>(
  Object.entries(TERRITORIES).flatMap(([country, names]) =>
    names.map((name) => [
      countryKey(name),
      { country, name, marks: [name, ...(TERRITORY_MARKS[name] ?? [])] },
    ]),
  ),
);

/** The territory a place is, by name or code: `Puerto Rico` for `PR`. */
export function territoryOf(place: string): Territory | undefined {
  return TERRITORY_BY_KEY.get(countryKey(countryOfCode(place) ?? place));
}

/** The territory of `country` that a place is: `Hong Kong` in China. */
export function territoryIn(place: string, country: string): Territory | undefined {
  const territory = territoryOf(place);
  return territory && isSameCountry(territory.country, country) ? territory : undefined;
}

/** The territories that belong to a country. */
export function territoriesOf(country: string): readonly Territory[] {
  return [...TERRITORY_BY_KEY.values()].filter((territory) =>
    isSameCountry(territory.country, country),
  );
}

/** Whether a place is the United States, by any name for it that this file holds. */
export function isUnitedStates(place: string): boolean {
  return foldedKey(registryCountry(resolvableCountry(place))) === UNITED_STATES_KEY;
}

/** Whether a word is the initials of a country: `USA`, `U.K.`, `uae`. */
export function isCountryInitials(word: string): boolean {
  return COUNTRY_INITIALS.has(foldedKey(word));
}

const COTE_DIVOIRE_KEY = foldedKey('Côte d’Ivoire');

/**
 * Whether a place can only be a country, by its initials or by a name of more than
 * one word that the registry's text does not hold: a synonym (`Czech Republic`), or
 * `Côte d'Ivoire`, filed with a `’`. `Holland` is a city in Michigan as well.
 */
export function isUnmistakableCountry(place: string): boolean {
  const key = foldedKey(place);
  return (
    COUNTRY_INITIALS.has(key) ||
    (key.includes(' ') && (COUNTRY_BY_KEY.has(key) || key === COTE_DIVOIRE_KEY))
  );
}
