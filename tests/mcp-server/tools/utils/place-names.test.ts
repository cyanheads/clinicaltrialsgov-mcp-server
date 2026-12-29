/**
 * @fileoverview Tests for the registry spellings of country and US state
 * synonyms — every row tabled once here; find_eligible's suite proves the wiring.
 * @module tests/mcp-server/tools/utils/place-names
 */

import { describe, expect, it } from 'vitest';
import {
  countryFieldValue,
  countryOfCode,
  countryParts,
  isCountryInitials,
  isCountryName,
  isPartOfCountry,
  isPartReadAsWhole,
  isRegionName,
  isSameCountry,
  isUnitedStates,
  isUnmistakableCountry,
  isWiderThanCity,
  registryCountry,
  registryState,
  resolvableCountry,
  territoryIn,
  territoryOf,
} from '@/mcp-server/tools/utils/place-names.js';
import { expectLinearGrowth, LINE_BREAK_SHAPES } from '../../../helpers/cpu-timing.js';

/** Every country synonym row, as measured upstream (symmetric difference 0). */
const COUNTRY_ROWS = [
  ['USA', 'United States'],
  ['US', 'United States'],
  ['U.S.A.', 'United States'],
  ['United States of America', 'United States'],
  ['UK', 'United Kingdom'],
  ['U.K.', 'United Kingdom'],
  ['GB', 'United Kingdom'],
  ['Great Britain', 'United Kingdom'],
  ['Britain', 'United Kingdom'],
  ['England', 'United Kingdom'],
  ['Czech Republic', 'Czechia'],
  ['Republic of Korea', 'South Korea'],
  ['Korea, Republic of', 'South Korea'],
  ['Russian Federation', 'Russia'],
  ['Iran, Islamic Republic of', 'Iran'],
  ['Islamic Republic of Iran', 'Iran'],
  ['Viet Nam', 'Vietnam'],
  ['Holland', 'Netherlands'],
  ['The Netherlands', 'Netherlands'],
  ['Taiwan, Province of China', 'Taiwan'],
  ['Myanmar', 'Burma'],
  ['Swaziland', 'Eswatini'],
  ['Ivory Coast', 'Côte d’Ivoire'],
  ['Cape Verde', 'Cabo Verde'],
  ['PR', 'Puerto Rico'],
  ['GU', 'Guam'],
  ['VI', 'Virgin Islands'],
  ['AS', 'American Samoa'],
  ['MP', 'Northern Mariana Islands'],
] as const;

/** The 50 state abbreviations and DC, as measured bound to the United States. */
const US_STATE_ROWS = [
  ['AL', 'Alabama'],
  ['AK', 'Alaska'],
  ['AZ', 'Arizona'],
  ['AR', 'Arkansas'],
  ['CA', 'California'],
  ['CO', 'Colorado'],
  ['CT', 'Connecticut'],
  ['DE', 'Delaware'],
  ['FL', 'Florida'],
  ['GA', 'Georgia'],
  ['HI', 'Hawaii'],
  ['ID', 'Idaho'],
  ['IL', 'Illinois'],
  ['IN', 'Indiana'],
  ['IA', 'Iowa'],
  ['KS', 'Kansas'],
  ['KY', 'Kentucky'],
  ['LA', 'Louisiana'],
  ['ME', 'Maine'],
  ['MD', 'Maryland'],
  ['MA', 'Massachusetts'],
  ['MI', 'Michigan'],
  ['MN', 'Minnesota'],
  ['MS', 'Mississippi'],
  ['MO', 'Missouri'],
  ['MT', 'Montana'],
  ['NE', 'Nebraska'],
  ['NV', 'Nevada'],
  ['NH', 'New Hampshire'],
  ['NJ', 'New Jersey'],
  ['NM', 'New Mexico'],
  ['NY', 'New York'],
  ['NC', 'North Carolina'],
  ['ND', 'North Dakota'],
  ['OH', 'Ohio'],
  ['OK', 'Oklahoma'],
  ['OR', 'Oregon'],
  ['PA', 'Pennsylvania'],
  ['RI', 'Rhode Island'],
  ['SC', 'South Carolina'],
  ['SD', 'South Dakota'],
  ['TN', 'Tennessee'],
  ['TX', 'Texas'],
  ['UT', 'Utah'],
  ['VT', 'Vermont'],
  ['VA', 'Virginia'],
  ['WA', 'Washington'],
  ['WV', 'West Virginia'],
  ['WI', 'Wisconsin'],
  ['WY', 'Wyoming'],
  ['DC', 'District of Columbia'],
] as const;

describe('registryCountry', () => {
  it.each(COUNTRY_ROWS)('compares %j as %j', (synonym, registry) => {
    expect(registryCountry(synonym)).toBe(registry);
  });

  // The #166 fold runs before the lookup: case, diacritics, periods,
  // apostrophes, punctuation, and spacing reach the same row.
  it.each([
    ['usa', 'United States'],
    ['u.s.a', 'United States'],
    ['  united   STATES of america ', 'United States'],
    ['u.k.', 'United Kingdom'],
    ['Ü.K.', 'United Kingdom'],
    ['great-britain', 'United Kingdom'],
    ['KOREA, REPUBLIC OF', 'South Korea'],
    ['korea republic of', 'South Korea'],
    ['Iran (Islamic Republic of)', 'Iran'],
    ['VIET-NAM', 'Vietnam'],
    ['p.r.', 'Puerto Rico'],
    ['U.S.', 'United States'],
  ])('folds %j to its row', (spelling, registry) => {
    expect(registryCountry(spelling)).toBe(registry);
  });

  it.each([
    'United States',
    'United Kingdom',
    'Czechia',
    'South Korea',
    'Russia',
    'Iran',
    'Vietnam',
    'Netherlands',
    'Taiwan',
    'Burma',
    'Eswatini',
    'Côte d’Ivoire',
    'Cabo Verde',
    'Puerto Rico',
    'Guam',
    'Virgin Islands',
    'American Samoa',
    'Northern Mariana Islands',
  ])('keeps the registry spelling %j as it is', (registry) => {
    expect(registryCountry(registry)).toBe(registry);
  });

  // Spellings outside the table rank as before: the gate's word test (Korea
  // on South Korea, México on Mexico) or the ungated fallback (CZ).
  it.each([
    'Korea',
    'México',
    'Mexico',
    'Canada',
    'CZ',
    'Turkey',
    'Macedonia',
    'America',
    'United',
    'States',
    'United States Minor Outlying Islands',
    'Korea Republic',
    'USA UK',
    '',
    '.',
    '__proto__',
    'constructor',
    'toString',
  ])('returns %j unchanged', (spelling) => {
    expect(registryCountry(spelling)).toBe(spelling);
  });
});

describe('registryState', () => {
  it.each(US_STATE_ROWS)('compares %j as %j in the United States', (abbreviation, name) => {
    expect(registryState(abbreviation, 'United States')).toBe(name);
  });

  it.each(['United States', 'united states', 'USA', 'us', 'U.S.A.', 'United States of America'])(
    'applies the state rows when the country is %j',
    (country) => {
      expect(registryState('WA', country)).toBe('Washington');
    },
  );

  it.each([
    ['wa', 'Washington'],
    ['W.A.', 'Washington'],
    [' Wa ', 'Washington'],
    ['d.c.', 'District of Columbia'],
    ['N.Y.', 'New York'],
  ])('folds %j to its row', (spelling, name) => {
    expect(registryState(spelling, 'United States')).toBe(name);
  });

  // Unbound, WA is not Washington: it also covers Western Australia. The rows
  // apply only when the country is or resolves to the United States.
  it.each([
    'Australia',
    'Canada',
    'UK',
    'States',
    'United',
    'America',
    'United States Minor Outlying Islands',
    'Puerto Rico',
    'PR',
    'CZ',
  ])('leaves WA as it is when the country is %j', (country) => {
    expect(registryState('WA', country)).toBe('WA');
  });

  it.each([
    'Washington',
    'Ontario',
    'Western Australia',
    'Washington DC',
    // The territories are filed as countries, never as US states.
    'PR',
    'GU',
    'VI',
    'AS',
    'MP',
    'USA',
    '',
    '__proto__',
    'constructor',
  ])('returns %j unchanged in the United States', (state) => {
    expect(registryState(state, 'United States')).toBe(state);
  });
});

describe('resolvableCountry', () => {
  it.each([
    ['UAE', 'United Arab Emirates'],
    ['U.A.E.', 'United Arab Emirates'],
    ['uae', 'United Arab Emirates'],
    ['KSA', 'Saudi Arabia'],
    ['PRC', 'China'],
    ['PR China', 'China'],
    ['P.R. China', 'China'],
    ['P. R. China', 'China'],
    ['Peoples Republic of China', 'China'],
    ['mainland China', 'China'],
    ['ROK', 'South Korea'],
    ['S. Korea', 'South Korea'],
    ['RSA', 'South Africa'],
    ['DRC', 'Democratic Republic of the Congo'],
    ['the DRC', 'Democratic Republic of the Congo'],
    ['Turkiye', 'Turkey'],
    ['The United States', 'United States'],
    ['the  Philippines', 'Philippines'],
    ['the USA', 'USA'],
    ['Netherlands, The', 'Netherlands'],
    ['Bahamas , the ', 'Bahamas'],
    ['U.S.', 'US'],
    ['U.S', 'US'],
    ['N.Z.', 'NZ'],
  ])('gives %j, which matches no study, as %j', (requested, resolved) => {
    expect(resolvableCountry(requested)).toBe(resolved);
  });

  it.each([
    'USA',
    'U.S.A.',
    'U.K.',
    'u.k.',
    'The Netherlands',
    'The Gambia',
    'The Bahamas',
    'Czech Republic',
    'Korea, Republic of',
    'Türkiye',
    'México',
    'Côte d’Ivoire',
    'Theland',
    'St. Lucia',
    '',
    'the',
    'the ',
    ', the',
    '.',
    '__proto__',
    'constructor',
  ])('returns %j as given', (requested) => {
    expect(resolvableCountry(requested)).toBe(requested);
  });
});

describe('countryFieldValue', () => {
  it.each([
    ['México', 'Mexico'],
    ['Perú', 'Peru'],
    ['CANADÁ', 'CANADA'],
    ['Türkiye', 'Turkey'],
    ['Réunion', 'Reunion'],
    ['Sénégal', 'Senegal'],
    ['Viêt Nam', 'Viet Nam'],
    ['the México', 'Mexico'],
    ['UAE', 'United Arab Emirates'],
  ])('takes the accents off the country %j: %j', (place, value) => {
    expect(countryFieldValue(place)).toBe(value);
  });

  it.each(['Montréal', 'São Paulo', 'Nuevo León', 'Boston', 'España', '東京'])(
    'returns %j, no country’s English name, as given',
    (place) => {
      expect(countryFieldValue(place)).toBe(place);
    },
  );
});

describe('isUnitedStates', () => {
  it.each(['United States', 'USA', 'us', 'U.S.', 'the United States', 'United States of America'])(
    'is true for %j',
    (place) => {
      expect(isUnitedStates(place)).toBe(true);
    },
  );

  it.each(['Canada', 'US Virgin Islands', 'Puerto Rico', 'Oregon', ''])(
    'is false for %j',
    (place) => {
      expect(isUnitedStates(place)).toBe(false);
    },
  );
});

// The runtime's English names differ by version: `China mainland`, `Türkiye`, `Hong Kong SAR China`.
describe('isCountryName', () => {
  it.each([
    'China',
    'Turkey',
    'Türkiye',
    'Hong Kong',
    'Burma',
    'Myanmar',
    'Bosnia and Herzegovina',
    'Trinidad & Tobago',
    'The Gambia',
    'Democratic Republic of the Congo',
    'Republic of the Congo',
    'Saint Lucia',
    'St. Lucia',
    'Holy See',
    'Serbia and Montenegro',
    'Netherlands Antilles',
    'the Philippines',
    'UAE',
    'Holland',
    '"Canada"',
  ])('is true for %j', (place) => {
    expect(isCountryName(place)).toBe(true);
  });

  it.each(['Boston', 'Scotland', 'CA', 'Europe', 'China Lake', 'the', 'and', ''])(
    'is false for %j',
    (place) => {
      expect(isCountryName(place)).toBe(false);
    },
  );
});

describe('isWiderThanCity', () => {
  it.each([
    'Canada',
    'UAE',
    'Scotland',
    'WA',
    'California',
    'District of Columbia',
    'Ontario',
    'Québec',
    'New South Wales',
    'Europe',
    'the Middle East',
    'EU',
  ])('is true for %j', (place) => {
    expect(isWiderThanCity(place)).toBe(true);
  });

  it.each(['Portland', 'Oregon Health & Science University', ''])('is false for %j', (place) => {
    expect(isWiderThanCity(place)).toBe(false);
  });
});

describe('countryParts', () => {
  it.each([
    ['Texas', [['United States', 'Texas']]],
    ['d.c.', [['United States', 'District of Columbia']]],
    ['OR', [['United States', 'Oregon']]],
    ['Georgia', [['United States', 'Georgia']]],
    ['ON', [['Canada', 'Ontario']]],
    ['Québec', [['Canada', 'Quebec']]],
    ['Newfoundland', [['Canada', 'Newfoundland and Labrador']]],
    ['NSW', [['Australia', 'New South Wales']]],
    ['Victoria', [['Australia', 'Victoria']]],
    ['Scotland', [['United Kingdom', 'Scotland']]],
    ['the West Bank', [['Palestinian Territories', 'West Bank']]],
    // Two states of two countries share these codes.
    [
      'WA',
      [
        ['United States', 'Washington'],
        ['Australia', 'Western Australia'],
      ],
    ],
    [
      'NT',
      [
        ['Canada', 'Northwest Territories'],
        ['Australia', 'Northern Territory'],
      ],
    ],
    ['Boston', []],
    ['Canada', []],
    ['Washington DC', []],
    ['constructor', []],
    ['', []],
  ] as const)('gives %j as %j', (place, parts) => {
    expect(countryParts(place)).toEqual(parts.map(([country, name]) => ({ country, name })));
  });
});

describe('isPartReadAsWhole', () => {
  it.each([
    ['Scotland', true],
    ['the West Bank', true],
    ['Bohemia', true],
    ['CA', false],
    ['Ontario', false],
    ['United Kingdom', false],
    ['toString', false],
  ])('%j: %j', (place, expected) => {
    expect(isPartReadAsWhole(place)).toBe(expected);
  });
});

describe('countryOfCode', () => {
  it.each([
    ['CA', 'Canada'],
    ['de', 'Germany'],
    ['AU', 'Australia'],
    ['WA', undefined],
    ['ON', undefined],
    // Withdrawn, and named by some runtimes only.
    ['NH', undefined],
    ['USA', undefined],
    ['C', undefined],
    ['98', undefined],
    ['', undefined],
  ])('gives %j as %j', (code, country) => {
    expect(countryOfCode(code)).toBe(country);
  });
});

describe('isSameCountry', () => {
  it.each([
    ['USA', 'United States', true],
    ['the U.K.', 'Great Britain', true],
    ['México', 'Mexico', true],
    ['Türkiye', 'Turkey', true],
    ['Trinidad & Tobago', 'Trinidad and Tobago', true],
    ['Georgia', 'United States', false],
    ['South Korea', 'North Korea', false],
  ])('%j and %j: %j', (a, b, expected) => {
    expect(isSameCountry(a, b)).toBe(expected);
  });
});

describe('territories the registry files as countries (#276)', () => {
  // Every row, as the registry files each: a country of its own on its site records.
  it.each([
    ['United States', 'Puerto Rico|Guam|Virgin Islands|American Samoa|Northern Mariana Islands'],
    ['China', 'Hong Kong|Macau|Taiwan'],
    [
      'France',
      'Martinique|Réunion|Guadeloupe|French Guiana|Mayotte|New Caledonia|French Polynesia',
    ],
    ['United Kingdom', 'Jersey|Bermuda|Cayman Islands|Gibraltar|Anguilla|Montserrat'],
    ['Netherlands', 'Aruba|Curaçao|Netherlands Antilles'],
    ['Denmark', 'Greenland|Faroe Islands'],
    ['Finland', 'Åland Islands'],
    ['New Zealand', 'Niue'],
    ['Australia', 'Christmas Island'],
  ])('holds those of %s', (country, names) => {
    for (const name of names.split('|')) expect(territoryIn(name, country), name).toBeDefined();
    expect(territoryIn(country, country)).toBeUndefined();
  });

  it.each([
    ['PR', 'USA'],
    ['Hong Kong SAR', 'PR China'],
    ['La Réunion', 'France'],
    ['Aruba', 'The Netherlands'],
  ])('reads %s and %s by any name for either', (territory, country) => {
    expect(territoryIn(territory, country)).toBeDefined();
  });

  it.each([
    ['China', 'Hong Kong'],
    ['Hong Kong', 'Japan'],
    ['Ontario', 'Canada'],
    ['', 'China'],
  ])('is none for %j in %j', (place, country) => {
    expect(territoryIn(place, country)).toBeUndefined();
  });

  it.each([
    ['PR', 'United States', 'Puerto Rico'],
    ['HK', 'China', 'Hong Kong'],
    ['TW', 'China', 'Taiwan'],
    ['US Virgin Islands', 'US', 'Virgin Islands'],
    ['Réunion', 'France', 'Reunion'],
    // Missouri by the same code.
    ['MO', 'United States', undefined],
    ['Texas', 'United States', undefined],
    // A name that many towns in France hold.
    ['Saint Martin', 'France', undefined],
  ])('gives the country to search for %s in %s: %s', (place, country, expected) => {
    expect(territoryIn(place, country)?.name).toBe(expected);
  });

  it.each([
    ['Hong Kong SAR', 'China', ['Hong Kong', 'Kowloon', 'Shatin']],
    ['Reunion', 'France', ['Reunion', 'Réunion']],
    ['PR', 'United States', ['Puerto Rico']],
    ['Boston', undefined, undefined],
    ['China', undefined, undefined],
  ])('knows %s by itself as part of %s, whose sites there hold %j', (place, country, marks) => {
    expect(territoryOf(place)?.country).toBe(country);
    expect(territoryOf(place)?.marks).toEqual(marks);
  });

  // The country field matches no study under these.
  it.each([
    ['Hong Kong', 'Hongkong|Hong Kong SAR|Hong Kong S.A.R.|Hong Kong SAR China|HKSAR|HK SAR'],
    ['Macau', 'Macao|Macau SAR|Macao SAR|Macau SAR China|Macao SAR China'],
    ['Virgin Islands', 'US Virgin Islands|U.S. Virgin Islands|United States Virgin Islands|USVI'],
    ['Reunion', 'La Réunion|La Reunion|Réunion Island|Reunion Island'],
    ['Faroe Islands', 'Faeroe Islands'],
  ])('sends other names of %s as it', (country, names) => {
    for (const name of names.split('|')) expect(resolvableCountry(name), name).toBe(country);
  });
});

describe('what a place name can stand for', () => {
  // `isRegionName` reads each name once, `isCountryName` and the rest several times.
  it('knows a region by every name the other lookups do', () => {
    const names = [
      ...COUNTRY_ROWS.flat(),
      ...US_STATE_ROWS.flat(),
      ...'ON QC BC Ontario Quebec NSW VIC Victoria Newfoundland'.split(' '),
      'UAE',
      'U. S.',
      'P. R. China',
      'S. Korea',
      'Türkiye',
      'Scotland',
      'the West Bank',
      'Trinidad & Tobago',
      'FR',
    ];
    for (const name of names) expect(isRegionName(name), name).toBe(true);
    for (const name of ['Boston', '', '-', 'New', 'Europe']) expect(isRegionName(name)).toBe(false);
  });

  const PROVINCES = 'AB BC MB NB NL NS NT NU ON PE QC SK YT NSW VIC QLD SA WA TAS ACT';
  it.each([
    ...US_STATE_ROWS.map(([code]) => code),
    ...PROVINCES.split(' '),
    'ca',
    'D.C.',
    'England',
    'SCOTLAND',
    'Wales',
    'Northern Ireland',
    'North Ireland',
    'West Bank',
    'Bohemia',
  ])('reads %j as part of a country', (place) => {
    expect(isPartOfCountry(place)).toBe(true);
  });

  it.each(['USA', 'UK', 'FR', 'PR', 'California', 'New South Wales', 'Ireland', 'Gaza', ''])(
    'does not read %j as a part the country field widens',
    (place) => {
      expect(isPartOfCountry(place)).toBe(false);
    },
  );

  it.each([
    ['USA', true, true],
    ['u.s.', true, true],
    ['UK', true, true],
    ['U.A.E.', true, true],
    ['Czech Republic', false, true],
    ['Korea, Republic of', false, true],
    ["Côte d'Ivoire", false, true],
    ['Holland', false, false],
    ['GB', false, false],
    ['Canada', false, false],
    ['', false, false],
  ])('%j: initials %j, only a country %j', (place, initials, unmistakable) => {
    expect(isCountryInitials(place)).toBe(initials);
    expect(isUnmistakableCountry(place)).toBe(unmistakable);
  });
});

describe('place-name lookups stay linear on caller-sized text', { timeout: 0 }, () => {
  const lookups: Array<[name: string, fn: (input: string) => unknown]> = [
    ['registryCountry', registryCountry],
    ['registryState, state', (s) => registryState(s, 'United States')],
    ['registryState, country', (s) => registryState('WA', s)],
    ['resolvableCountry', resolvableCountry],
  ];
  const SHAPES = [
    ...LINE_BREAK_SHAPES,
    ['initials', (n: number) => `${'U. '.repeat(n / 3)}!`],
    ['the and spaces', (n: number) => `the${' '.repeat(n)}`],
    ['articles after commas', (n: number) => `${', the '.repeat(n / 6)}!`],
    ['a comma and spaces', (n: number) => `a,${' '.repeat(n)}!`],
  ] as const;
  for (const [name, fn] of lookups) {
    it.each(SHAPES)(`${name}: %s`, (_shape, shape) => {
      expectLinearGrowth(fn, shape);
    });
  }
});
