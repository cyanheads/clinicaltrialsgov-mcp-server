/**
 * @fileoverview Tests for the search a plain `locationQuery` is sent as (#264,
 * #267, #270, #274, #275, #276): every form tabled once here, through the modules that read and
 * render it; the search and count suites prove the wiring.
 * @module tests/mcp-server/tools/utils/location-query
 */

import { describe, expect, it } from 'vitest';
import { expandCoteDIvoire, joinOperands } from '@/mcp-server/tools/utils/expression-syntax.js';
import { searchCountryField, withCountryField } from '@/mcp-server/tools/utils/location-query.js';
import { type QueryTexts, toIndexedText } from '@/mcp-server/tools/utils/query-text.js';
import { cpuMicros, expectLinearGrowth, LINE_BREAK_SHAPES } from '../../../helpers/cpu-timing.js';

/** `X OR AREA[LocationCountry]"X"`, the form that reaches a country by any name upstream resolves. */
const either = (text: string, country = text) => `${text} OR AREA[LocationCountry]"${country}"`;

/** A name of several words, which is searched for as a phrase too. */
const phrased = (name: string) => `${name} OR "${name}"`;

/** One site that matches every operand. */
const site = (...operands: string[]) => `SEARCH[Location](${operands.join(' AND ')})`;

/** Places as text, or the first ones at a site in the country the last may be. */
const textOrSite = (others: string[], last: string) =>
  `(${[...others, last.includes(' ') ? `(${phrased(last)})` : last].join(' AND ')}) OR ${site(...others, `AREA[LocationCountry]"${last}"`)}`;

/** What a tool sends for a location: `toIndexedText` first, the passes over its answer last. */
const sent = (given: string) =>
  joinOperands(expandCoteDIvoire(withCountryField(toIndexedText(given))));

const US = '(United States OR "United States" OR AREA[LocationCountry]"United States")';
const USA = '(USA OR AREA[LocationCountry]"USA")';
const FRANCE = '(France OR AREA[LocationCountry]"France")';

/** The city of New York, by every name the registry files its sites under. */
const NEW_YORK_CITY =
  'AREA[LocationCity]("New York" OR Bronx OR Brooklyn OR Queens OR "Staten Island" OR Manhattan OR Flushing OR Jamaica OR "Fresh Meadows" OR "Glen Oaks" OR "Long Island City" OR Elmhurst OR "Forest Hills" OR Rosedale OR "Kew Gardens" OR Bayside OR Astoria OR "Jackson Heights" OR "Rego Park" OR "Springfield Gardens" OR Ridgewood OR "Richmond Hill" OR Hollis OR "Queens Village" OR Maspeth)';
const QUEBEC_CITY = 'AREA[LocationCity](Quebec OR "Sainte-Foy" OR "Ste-Foy")';

const HONG_KONG = 'Hong Kong OR "Hong Kong" OR AREA[LocationCountry]"Hong Kong"';
const PUERTO_RICO = 'Puerto Rico OR "Puerto Rico" OR AREA[LocationCountry]"Puerto Rico"';
const CHINA = 'China OR AREA[LocationCountry]"China"';

/** The forms the issues name, each with the text that is sent for it. */
const LISTS: [given: string, expected: string][] = [
  ['Paris, United States', site('Paris', US)],
  ['Paris, USA', site('Paris', USA)],
  ['London, Canada', site('London', `(${either('Canada')})`)],
  [
    'Birmingham, United Kingdom',
    'SEARCH[Location](Birmingham AND (United Kingdom OR "United Kingdom" OR AREA[LocationCountry]"United Kingdom"))',
  ],
  ['Hyderabad, Pakistan', site('Hyderabad', `(${either('Pakistan')})`)],
  ['Boston, United States', site('Boston', US)],
  ['Boston, USA', site('Boston', USA)],
  ['Boston USA', site('Boston', USA)],
  [
    '"Boston", "United States"',
    'SEARCH[Location]("Boston" AND ("United States" OR AREA[LocationCountry]"United States"))',
  ],
  ['New York, United States', site('(New York OR "New York")', US)],
  ['Atlanta, Georgia', 'SEARCH[Location](Atlanta AND (Georgia OR AREA[LocationCountry]"Georgia"))'],
  ['Atlanta, Georgia, United States', site('Atlanta', 'Georgia', US)],
  ['Georgia, United States', site('Georgia', US)],
  ['Mexico City, Mexico', site('(Mexico City OR "Mexico City")', `(${either('Mexico')})`)],
  ['Singapore, Singapore', site('Singapore', `(${either('Singapore')})`)],
  [
    'Seoul, Korea, Republic of',
    'SEARCH[Location](Seoul AND ((Korea, Republic of) OR AREA[LocationCountry]"Korea, Republic of"))',
  ],
  [
    `"Abidjan", "Côte d'Ivoire"`,
    `SEARCH[Location]("Abidjan" AND ("Côte d'Ivoire" OR AREA[LocationCountry]"Cote d'Ivoire"))`,
  ],
  ['Paris, Texas', site('Paris', 'Texas')],
  ['Paris, Lyon, France', `${site('Paris', FRANCE)} AND ${site('Lyon', FRANCE)}`],
  ['Boston, Chicago, United States', `${site('Boston', US)} AND ${site('Chicago', US)}`],
  [
    'Hospital de Santa Maria, Lisbon, Portugal',
    'SEARCH[Location]((Hospital de Santa Maria OR "Hospital de Santa Maria") AND (Portugal OR AREA[LocationCountry]"Portugal")) AND SEARCH[Location](Lisbon AND (Portugal OR AREA[LocationCountry]"Portugal"))',
  ],
  [
    'San Juan, Puerto Rico, United States',
    `${site('(San Juan OR "San Juan")', `(${US.slice(1, -1)} OR ${PUERTO_RICO})`)} AND (${PUERTO_RICO})`,
  ],
  ['London UK, Boston', `${site('London', `(${either('UK')})`)} AND Boston`],
  ['France, United States', `France AND ${US}`],
  ['California, Texas, United States', `California AND Texas AND ${US}`],
  ['Boston, MA 02114, USA', `Boston AND MA 02114 AND ${USA}`],
  ['Boston, Seattle', textOrSite(['Boston'], 'Seattle')],
  ['Paris United States', site('Paris', US)],
];

const JOINED: [given: string, expected: string][] = [
  ['USA OR Canada', `${either('USA')} OR ${either('Canada')}`],
  ['USA or Canada', `${either('USA')} OR ${either('Canada')}`],
  ['UK OR Ireland', `${either('UK')} OR ${either('Ireland')}`],
  ['US, UK, OR Canada', `${either('US')} OR ${either('UK')} OR ${either('Canada')}`],
  ['Boston AND USA', `Boston AND ${USA}`],
  ['USA AND Canada', `${USA} AND (${either('Canada')})`],
  ['USA & Canada', `${USA} AND (${either('Canada')})`],
  ['Boston AND USA OR Canada', `Boston AND ${USA} OR ${either('Canada')}`],
  [
    'Boston, USA OR Toronto, Canada',
    `${site('Boston', USA)} OR ${site('Toronto', `(${either('Canada')})`)}`,
  ],
  [
    'Boston, USA AND Toronto, Canada',
    `${site('Boston', USA)} AND ${site('Toronto', `(${either('Canada')})`)}`,
  ],
  ['Boston OR New York, USA', `Boston OR ${site('(New York OR "New York")', USA)}`],
  ['Paris, France OR Lyon, France', `${site('Paris', FRANCE)} OR ${site('Lyon', FRANCE)}`],
  ['(USA OR Canada) AND Boston', `(${either('USA')} OR ${either('Canada')}) AND Boston`],
  ['Canada NOT USA', `(${either('Canada')}) NOT ${USA}`],
  ['NOT USA', `NOT ${USA}`],
  ['NOT Boston, USA', `NOT ${site('Boston', USA)}`],
  ['Canada, OR United States', `${either('Canada')} OR ${US.slice(1, -1)}`],
  [
    '"China", OR "United States"',
    `${either('"China"', 'China')} OR ${either('"United States"', 'United States')}`,
  ],
  ['California, OR United States', `California OR ${US.slice(1, -1)}`],
  ['New York OR Los Angeles', 'New York OR "New York" OR Los Angeles OR "Los Angeles"'],
  ['Boston or Seattle', 'Boston OR Seattle'],
  ['USA/Canada', `${USA} AND (${either('Canada')})`],
];

describe('withCountryField', () => {
  it.each([
    'USA',
    'US',
    'usa',
    'UK',
    'U.K.',
    'U.S.A.',
    'Holland',
    'FR',
    'CAN',
    'PR',
    // A name that is no country costs nothing: the added search matches no study.
    'Boston',
    'Georgia',
    "L'Aquila",
    '東京',
  ])('also searches the country field for %j', (place) => {
    expect(withCountryField(place)).toBe(either(place));
  });

  // Upstream finds 6,769 studies for the words New York, and 40,682 with the phrase.
  it.each([
    'Czech Republic',
    "Cote d'Ivoire",
    'Ivory Coast',
    'The Netherlands',
    'Trinidad & Tobago',
    'New York',
    'Mayo Clinic',
    // An organization whose name ends in country initials is not split at them.
    'Cancer Research UK',
    'Winston-Salem',
  ])('searches for %j as a phrase as well', (place) => {
    expect(withCountryField(place)).toBe(
      `${place} OR "${place}" OR AREA[LocationCountry]"${place}"`,
    );
  });

  it('trims the text and accepts a separator with nothing beside it', () => {
    expect(withCountryField('  USA ')).toBe(either('USA'));
    expect(withCountryField('USA,')).toBe(either('USA'));
    expect(withCountryField(', USA')).toBe(either('USA'));
    expect(withCountryField('Boston, , USA')).toBe(site('Boston', USA));
  });

  // An operand with nothing to match on empties the whole AND.
  it('drops an entry that holds no letter or digit', () => {
    expect(withCountryField('Paris, -, France')).toBe(site('Paris', FRANCE));
    expect(withCountryField('., UK')).toBe(either('UK'));
    expect(withCountryField('Boston, *')).toBe(either('Boston'));
  });

  // Upstream reads a quoted phrase that a line break splits as never closed.
  it('searches the country field for a name written over two lines on one', () => {
    expect(withCountryField('New\nYork')).toBe(
      'New\nYork OR "New York" OR AREA[LocationCountry]"New York"',
    );
    expect(withCountryField('Lyon, "Czech\r\n Republic"')).toBe(
      site('Lyon', `(${either('"Czech\r\n Republic"', 'Czech Republic')})`),
    );
  });

  it.each([
    ['U.S.', 'US'],
    ['u.s.', 'us'],
    ['U.S', 'US'],
    ['UAE', 'United Arab Emirates'],
    ['U.A.E.', 'United Arab Emirates'],
    ['N.Z.', 'NZ'],
    // The other unresolved names are tabled in the place-names suite.
    ['Turkiye', 'Turkey'],
    ['Türkiye', 'Turkey'],
    // The country field folds no accent, so a country loses its own there.
    ['México', 'Mexico'],
    ['PERÚ', 'PERU'],
  ])('searches the country field for %j as %j, which it resolves', (place, country) => {
    expect(withCountryField(place)).toBe(either(place, country));
  });

  it.each([
    ['the USA', 'USA'],
    ['The United States', 'United States'],
    ['the U.K.', 'UK'],
    ['U. S.', 'US'],
    ['the UAE', 'United Arab Emirates'],
    ['S. Korea', 'South Korea'],
    ['Viêt Nam', 'Viet Nam'],
  ])('searches for %j as a phrase and in the country field as %j', (place, country) => {
    expect(withCountryField(place)).toBe(either(phrased(place), country));
  });

  it.each(['Montréal', 'Besançon'])(
    'keeps the accents of %j, which names no country, in both searches',
    (place) => {
      expect(withCountryField(place)).toBe(either(place));
    },
  );

  it('keeps the accents of a name of several words', () => {
    expect(withCountryField('São Paulo')).toBe(
      'São Paulo OR "São Paulo" OR AREA[LocationCountry]"São Paulo"',
    );
  });

  it.each([
    ['"USA"', 'USA'],
    ['"the USA"', 'USA'],
    ['"Korea, Republic of"', 'Korea, Republic of'],
    ['"United States of America"', 'United States of America'],
  ])('searches the country field for the quoted name %s', (phrase, country) => {
    expect(withCountryField(phrase)).toBe(either(phrase, country));
  });

  describe('a list of places (#267)', () => {
    it.each(LISTS)('sends %j as %j', (given, expected) => {
      expect(withCountryField(given)).toBe(expected);
    });

    it.each([
      ['Seattle, WA, USA', site('Seattle', 'WA', USA)],
      ['Dubai, UAE', site('Dubai', `(${either('UAE', 'United Arab Emirates')})`)],
      ['Monterrey, México', site('Monterrey', `(${either('México', 'Mexico')})`)],
      [
        'Mayo Clinic, Rochester USA',
        `${site('(Mayo Clinic OR "Mayo Clinic")', USA)} AND ${site('Rochester', USA)}`,
      ],
      ['"New York" USA', site('"New York"', USA)],
      ['boston usa', site('boston', `(${either('usa')})`)],
      ['Boston U.S.A.', site('Boston', `(${either('U.S.A.')})`)],
      [
        'Sarah Cannon Research Institute UK',
        site(
          '(Sarah Cannon Research Institute OR "Sarah Cannon Research Institute")',
          `(${either('UK')})`,
        ),
      ],
      // The country opens the list, and the state still ends it.
      ['USA, Boston', site('Boston', USA)],
      ['USA, Boston, MA', site('Boston', 'MA', USA)],
      ['USA, MA', site('MA', USA)],
      [
        'Canada, Toronto, Ontario',
        site('Toronto', '(Ontario OR AREA[LocationState]MISSING)', `(${either('Canada')})`),
      ],
      // Between the two it is the country of the state after it.
      ['Paris, USA, Texas', site('Paris', 'Texas', USA)],
      // A country or state named again adds nothing.
      ['Paris, France, Lyon, France', `${site('Paris', FRANCE)} AND ${site('Lyon', FRANCE)}`],
      ['USA, USA', either('USA')],
      // One state at the end holds every place; one earlier in the list is a place.
      [
        'Seattle, WA, Boston, USA',
        `${site('Seattle', USA)} AND ${site('WA', USA)} AND ${site('Boston', USA)}`,
      ],
      // Upstream finds 580 studies for `and Marseille`, 2,176 for `Marseille`.
      ['Paris, and Lyon, France', `${site('Paris', FRANCE)} AND ${site('Lyon', FRANCE)}`],
    ])('puts each other place of %j at a site in its country', (given, expected) => {
      expect(withCountryField(given)).toBe(expected);
    });

    it.each([
      ['USA, Canada', `${USA} AND (${either('Canada')})`],
      ['UK, USA', `(${either('UK')}) AND ${USA}`],
      [
        'USA, Korea, Republic of',
        `${USA} AND (${either('(Korea, Republic of)', 'Korea, Republic of')})`,
      ],
      // Names the runtime's own English list spells otherwise.
      ['USA, China', `${USA} AND (${either('China')})`],
      ['UK, Turkey', `(${either('UK')}) AND (${either('Turkey')})`],
      [
        'USA, Bosnia and Herzegovina',
        `${USA} AND (${either(phrased('Bosnia and Herzegovina'), 'Bosnia and Herzegovina')})`,
      ],
      [
        'Czech Republic, Poland',
        `(${either(phrased('Czech Republic'), 'Czech Republic')}) AND (${either('Poland')})`,
      ],
      // A name the registry itself uses needs no country search to be found.
      ['China, USA', `China AND ${USA}`],
      ['Canada, USA', `Canada AND ${USA}`],
      ['France, Germany, UK', `France AND Germany AND (${either('UK')})`],
      ['Boston, USA, México', `Boston AND ${USA} AND (${either('México', 'Mexico')})`],
      [
        'London UK, Boston USA',
        `${site('London', `(${either('UK')})`)} AND ${site('Boston', USA)}`,
      ],
      // A code is found in the country field alone.
      ['USA, FR', `${USA} AND (${either('FR')})`],
    ])('asks for a site in each country of %j', (list, expected) => {
      expect(withCountryField(list)).toBe(expected);
    });

    it.each([
      ['Boston, MA, Chicago, IL', 'Boston, MA, Chicago, IL'],
      ['Boston, MA, and Chicago, IL', 'Boston AND MA AND Chicago AND IL'],
      ['Toronto, ON, NY', 'Toronto, ON, NY'],
      ['Boston, MA, Chicago, IL, USA', `Boston AND MA AND Chicago AND IL AND ${USA}`],
      ['California, Texas', textOrSite(['California'], 'Texas')],
    ])('asks for a site in each state of %j', (given, expected) => {
      expect(withCountryField(given)).toBe(expected);
    });

    // One reading is left for each of these names in the list it stands in.
    it.each([
      [
        'Lebanon, New Hampshire, United States',
        site('Lebanon', '(New Hampshire OR "New Hampshire")', US),
      ],
      ['Lebanon, NH', site('Lebanon', 'NH')],
      ['Holland, Michigan, USA', site('Holland', 'Michigan', USA)],
      ['Ontario, California', site('Ontario', 'California')],
      ['Ontario, California, USA', site('Ontario', 'California', USA)],
      ['Bohemia, NY', site('Bohemia', 'NY')],
      ['Washington, DC', site('Washington', 'DC')],
      ['Washington, D.C., USA', site('Washington', 'D.C.', USA)],
      [
        'Victoria, British Columbia, Canada',
        site(
          'Victoria',
          '(British Columbia OR "British Columbia" OR AREA[LocationState]MISSING)',
          `(${either('Canada')})`,
        ),
      ],
    ])('reads the first place of %j as a city', (given, expected) => {
      expect(withCountryField(given)).toBe(expected);
    });

    it('leaves an earlier country name that can be a city to the text search', () => {
      expect(withCountryField('Holland, Michigan')).toBe(`Holland AND (${either('Michigan')})`);
      expect(withCountryField('Mexico, Missouri')).toBe(`Mexico AND (${either('Missouri')})`);
      expect(withCountryField('France, Germany, California, USA')).toBe(
        `France AND Germany AND California AND ${USA}`,
      );
    });

    // Each list ends in a name that is a city's as well as a region's, and a major city
    // that the region does not hold says that it is the city.
    it.each([
      ['Boston, New York', 'Boston AND AREA[LocationCity]"New York"'],
      ['Boston, DC', 'Boston AND AREA[LocationCity]"Washington"'],
      ['Seattle, Portland, Washington', 'Seattle AND Portland AND AREA[LocationCity]"Washington"'],
      ['Toronto, Montréal, Québec', 'Toronto AND Montréal AND AREA[LocationCity]"Quebec"'],
      ['Tokyo, Singapore', `Tokyo AND (${either('Singapore')})`],
      [
        'Beijing, Shanghai, Hong Kong',
        `Beijing AND Shanghai AND (${either(phrased('Hong Kong'), 'Hong Kong')})`,
      ],
      // By any other name for the city, and before a territory that holds no such city.
      [
        'Beijing, Hongkong',
        `Beijing AND (${either(`Hongkong OR ${phrased('Hong Kong')}`, 'Hong Kong')})`,
      ],
      [
        'Seoul, Tokyo, Hong Kong SAR',
        `Seoul AND Tokyo AND (${either(`${phrased('Hong Kong SAR')} OR ${phrased('Hong Kong')}`, 'Hong Kong')})`,
      ],
      ['Paris, Réunion', `Paris AND (${either('Réunion', 'Reunion')})`],
      [
        'Paris, La Réunion',
        `Paris AND (${either(`${phrased('La Réunion')} OR Reunion`, 'Reunion')})`,
      ],
      ['Boston, Puerto Rico', `Boston AND (${PUERTO_RICO})`],
      ['Boston, New York OR Paris', '(Boston AND AREA[LocationCity]"New York") OR Paris'],
      [
        'Boston, New York, USA',
        `${site('Boston', USA)} AND ${site('(New York OR "New York")', USA)}`,
      ],
    ])('asks for a site in each city of %j', (given, expected) => {
      expect(withCountryField(given)).toBe(expected);
    });

    it.each([
      ['Boston, NY', site('Boston', 'NY')],
      ['Rochester, New York', site('Rochester', '(New York OR "New York")')],
      ['Buffalo, New York', site('Buffalo', '(New York OR "New York")')],
      ['Vancouver, Washington', site('Vancouver', 'Washington')],
      // Codes that a territory has too: Montserrat, New Caledonia, the Cayman Islands, Macau.
      ['Cleveland, MS', site('Cleveland', `(${either('MS')})`)],
      ['Columbus, NC', site('Columbus', `(${either('NC')})`)],
      ['Paris, KY, USA', site('Paris', 'KY', USA)],
      ['Aurora, MO, USA', site('Aurora', 'MO', USA)],
      [
        'Orchard Road, Singapore',
        site('(Orchard Road OR "Orchard Road")', `(${either('Singapore')})`),
      ],
      ['San Juan, Puerto Rico', site('(San Juan OR "San Juan")', `(${PUERTO_RICO})`)],
      [
        'Ponce, Bayamón, Puerto Rico',
        `${site('Ponce', `(${PUERTO_RICO})`)} AND ${site('(Bayamón OR Bayamon)', `(${PUERTO_RICO})`)}`,
      ],
      ['Rochester, New York, United States', site('Rochester', '(New York OR "New York")', US)],
      ['USA, Seattle, Washington', site('Seattle', 'Washington', USA)],
      [
        'Strong Memorial Hospital, Rochester, New York',
        `${site('(Strong Memorial Hospital OR "Strong Memorial Hospital")', '(New York OR "New York")')} AND ${site('Rochester', '(New York OR "New York")')}`,
      ],
      [
        'NYU, New York, New York',
        `${site('NYU', '(New York OR "New York")')} AND ${site(NEW_YORK_CITY, '(New York OR "New York")')}`,
      ],
    ])('reads the end of the address %j as its region', (given, expected) => {
      expect(withCountryField(given)).toBe(expected);
    });

    it('reads the end of a list both ways where none of its places says which it is', () => {
      expect(withCountryField('Elmhurst, Astoria, New York')).toBe(
        `(Elmhurst AND Astoria AND AREA[LocationCity]"New York") OR (${site('Elmhurst', '(New York OR "New York")')} AND ${site('Astoria', '(New York OR "New York")')})`,
      );
    });

    // Upstream asks for each of these words at the site, and reads `in` as Indiana.
    it.each([
      ['hospitals in Boston, MA', `hospitals AND ${site('Boston', `(${either('MA')})`)}`],
      ['Clinics near Lyon, France', `Clinics AND ${site('Lyon', FRANCE)}`],
      ['near Boston, USA', site('Boston', USA)],
      ['near San Diego, CA', site('(San Diego OR "San Diego")', `(${either('CA')})`)],
      ['in the Bronx, NY', site('(Bronx OR "the Bronx")', 'NY')],
      ['Boston in USA', site('Boston', USA)],
      ['hospitals in the USA', site('hospitals', `(${either(phrased('the USA'), 'USA')})`)],
      [
        'University of Texas at Austin, TX',
        site('(University Texas Austin OR "University of Texas at Austin")', 'TX'),
      ],
      ['IN, USA', site('IN', USA)],
      ['Indianapolis, in', site('Indianapolis', `(${either('in')})`)],
    ])('does not hold a site of %j to the little words', (given, expected) => {
      expect(withCountryField(given)).toBe(expected);
    });

    // Many sites outside the United States file no state, so one in the state's country counts.
    it.each([
      [
        'Toronto, Ontario',
        site(
          'Toronto',
          '(Ontario OR (AREA[LocationState]MISSING AND AREA[LocationCountry]"Canada"))',
        ),
      ],
      [
        'Sydney, NSW',
        site(
          'Sydney',
          '(NSW OR (AREA[LocationState]MISSING AND AREA[LocationCountry]"Australia"))',
        ),
      ],
      [
        'Vancouver, BC, Canada',
        site('Vancouver', '(BC OR AREA[LocationState]MISSING)', `(${either('Canada')})`),
      ],
      // Washington and Western Australia, whichever the city is in.
      [
        'Seattle, WA',
        site(
          'Seattle',
          '(WA OR (AREA[LocationState]MISSING AND AREA[LocationCountry]"Australia"))',
        ),
      ],
      [
        '"Seattle", "WA"',
        site(
          '"Seattle"',
          '("WA" OR (AREA[LocationState]MISSING AND AREA[LocationCountry]"Australia"))',
        ),
      ],
      [
        'Perth, WA, Australia',
        site('Perth', '(WA OR AREA[LocationState]MISSING)', `(${either('Australia')})`),
      ],
      [
        'Darwin, NT',
        site(
          'Darwin',
          '(NT OR (AREA[LocationState]MISSING AND (AREA[LocationCountry]"Canada" OR AREA[LocationCountry]"Australia")))',
        ),
      ],
    ])('counts a site that names no state for %j', (given, expected) => {
      expect(withCountryField(given)).toBe(expected);
    });

    // With a city at the same site, a name the country field reads too widely is safe to offer.
    it.each([
      ['Berlin, DE', site('Berlin', `(${either('DE')})`)],
      ['San Diego, CA', site('(San Diego OR "San Diego")', `(${either('CA')})`)],
      ['Edinburgh, Scotland', site('Edinburgh', `(${either('Scotland')})`)],
      [
        'Edinburgh, Scotland, UK',
        site('Edinburgh', `(${either('Scotland')})`, `(${either('UK')})`),
      ],
      [
        'Ramallah, The West Bank',
        site('Ramallah', `(${either(phrased('The West Bank'), 'West Bank')})`),
      ],
      [
        'Toronto, ON, CA',
        site('Toronto', '(ON OR AREA[LocationState]MISSING)', `(${either('CA')})`),
      ],
      [
        'Adelaide, SA',
        site(
          'Adelaide',
          '(SA OR AREA[LocationCountry]"SA" OR (AREA[LocationState]MISSING AND AREA[LocationCountry]"Australia"))',
        ),
      ],
      // With the country named, or no city, it stays text.
      ['San Diego, CA, USA', site('(San Diego OR "San Diego")', 'CA', USA)],
      ['Scotland, UK', site('Scotland', `(${either('UK')})`)],
    ])(
      'offers the code or part of a country that ends %j to the country field',
      (given, expected) => {
        expect(withCountryField(given)).toBe(expected);
      },
    );

    // Upstream matches the two spellings apart, and the registry files both.
    it.each([
      [
        'Hôpital Henri Mondor, France',
        site(
          '(Hôpital Henri Mondor OR "Hôpital Henri Mondor" OR Hopital Henri Mondor OR "Hopital Henri Mondor")',
          FRANCE,
        ),
      ],
      [
        'Montréal, Québec',
        site(
          '(Montréal OR Montreal)',
          '(Québec OR Quebec OR (AREA[LocationState]MISSING AND AREA[LocationCountry]"Canada"))',
        ),
      ],
      // Quotes say that the author chose the spelling.
      ['"Montréal", Canada', site('"Montréal"', `(${either('Canada')})`)],
    ])('searches one site for %j with and without its accents', (given, expected) => {
      expect(withCountryField(given)).toBe(expected);
    });

    it.each([
      ['Paris, FR', textOrSite(['Paris'], 'FR')],
      ['New York, Seattle', textOrSite(['(New York OR "New York")'], 'Seattle')],
      ['Paris, Lyon, and Marseille', textOrSite(['Paris', 'Lyon'], 'Marseille')],
      ['Georgia, Atlanta', `Georgia AND (${either('Atlanta')})`],
    ])(
      'sends %j, which ends in no known country or state, as text or at one site',
      (given, expected) => {
        expect(withCountryField(given)).toBe(expected);
      },
    );

    // Upstream refuses some such names in SEARCH[], and when they are sent twice.
    it.each([
      ['98109, USA', `98109 AND ${USA}`],
      [
        '1160.71.0186 Investigational Site, Baltimore',
        `1160.71.0186 Investigational Site AND (${either('Baltimore')})`,
      ],
      [
        'Comete U1075 Inserm Unicaen, Caen, France',
        `Comete U1075 Inserm Unicaen AND Caen AND ${FRANCE}`,
      ],
      ['Research Site 12 UK', `Research Site 12 AND (${either('UK')})`],
      ['"Seattle", "WA", 98109', '"Seattle" AND "WA" AND 98109'],
      ['New York, NY 10001, USA', `(New York OR "New York") AND NY 10001 AND ${USA}`],
    ])('sends the parts of %j, one of them holding a digit, once', (list, expected) => {
      expect(withCountryField(list)).toBe(expected);
    });

    it.each([
      'Korea, Republic of',
      'Iran, Islamic Republic of',
      'Congo, The Democratic Republic of the',
      'Taiwan, Province of China',
    ])('reads the inverted country name %j as one place', (name) => {
      expect(withCountryField(name)).toBe(either(`(${name})`, name));
    });

    it('reads an inverted country name in a list as one place', () => {
      expect(withCountryField('Netherlands, The')).toBe(
        either('(Netherlands, The)', 'Netherlands'),
      );
      expect(withCountryField('Korea, Republic of, Japan')).toBe(
        `(${either('(Korea, Republic of)', 'Korea, Republic of')}) AND (${either('Japan')})`,
      );
    });
  });

  describe('places joined by AND, OR, and NOT (#270)', () => {
    it.each(JOINED)('sends %j as %j', (given, expected) => {
      expect(withCountryField(given)).toBe(expected);
    });

    it.each([
      ['(USA)', `(${either('USA')})`],
      ['((USA))', `((${either('USA')}))`],
      ['NOT (USA OR Canada)', `NOT (${either('USA')} OR ${either('Canada')})`],
      ['USA AND NOT Canada', `${USA} AND NOT (${either('Canada')})`],
      ['Boston, USA AND 98109', `${site('Boston', USA)} AND 98109`],
      ['USA OR NCT00000102', `${either('USA')} OR NCT00000102`],
      // Each place at its own site, so the two searches are one operand of what is around them.
      [
        'Berlin OR Paris, Lyon, France',
        `Berlin OR (${site('Paris', FRANCE)} AND ${site('Lyon', FRANCE)})`,
      ],
      ['NOT Paris, Lyon, France', `NOT (${site('Paris', FRANCE)} AND ${site('Lyon', FRANCE)})`],
      // Upstream reads a comma beside a parenthesis as AND: both find 475 studies as written.
      ['(Boston OR Chicago), USA', `(Boston OR Chicago) AND ${USA}`],
      ['Boston, (USA)', `Boston AND ${USA}`],
      ['(USA), (Canada)', `(${either('USA')}) AND (${either('Canada')})`],
      ['(USA),', `(${either('USA')})`],
      ['USA AND, Canada', `${USA} AND (${either('Canada')})`],
      // Text alone: part of a country, and a name that is no country's.
      ['CA OR USA', `CA OR ${either('USA')}`],
      ['Scotland OR Ireland', `Scotland OR ${either('Ireland')}`],
    ])('reads what joins and groups the places of %j', (given, expected) => {
      expect(withCountryField(given)).toBe(expected);
    });

    it.each([
      ['Canada and USA', `(${either('Canada')}) AND ${USA}`],
      ['USA, UK, and Canada', `${USA} AND (${either('UK')}) AND (${either('Canada')})`],
      ['USA and Canada and Mexico', `${USA} AND (${either('Canada')}) AND (${either('Mexico')})`],
      [
        'Bosnia and Herzegovina and Serbia',
        `(${either(phrased('Bosnia and Herzegovina'), 'Bosnia and Herzegovina')}) AND (${either('Serbia')})`,
      ],
      ['Holland and Belgium', `(${either('Holland')}) AND (${either('Belgium')})`],
      ['Boston and USA', `Boston AND ${USA}`],
      ['Paris and France', `Paris AND ${FRANCE}`],
      ['Texas and Oklahoma', 'Texas AND Oklahoma'],
      ['Boston and Seattle', textOrSite(['Boston'], 'Seattle')],
      // Part of a name where neither side is a known place.
      ['Smith and Nephew', either(phrased('Smith and Nephew'), 'Smith and Nephew')],
    ])('reads the `and` of %j', (given, expected) => {
      expect(withCountryField(given)).toBe(expected);
    });

    // As one place, `MA and Chicago` is asked for at one site, and no study is found.
    it.each([
      ['Boston, MA and Chicago, IL', 'Boston, MA AND Chicago, IL'],
      ['Boston, MA; Chicago, IL', 'Boston, MA AND Chicago, IL'],
      ['Boston, MA / Chicago, IL', 'Boston, MA AND Chicago, IL'],
      ['Boston, MA|Chicago, IL', 'Boston, MA AND Chicago, IL'],
      ['Boston, MA - Chicago, IL', 'Boston, MA AND Chicago, IL'],
      ['Paris, France and London, UK', 'Paris, France AND London, UK'],
      ['Boston, USA & Toronto, Canada', 'Boston, USA AND Toronto, Canada'],
      ['Boston, MA, USA; Toronto, ON, Canada', 'Boston, MA, USA AND Toronto, ON, Canada'],
      ['Portland, OR and Seattle, WA', 'Portland, OR AND Seattle, WA'],
      ['Portland, OR; Seattle, WA', 'Portland, OR AND Seattle, WA'],
      [
        "St. John's, Newfoundland and Labrador and Halifax, Nova Scotia",
        "St. John's, Newfoundland and Labrador AND Halifax, Nova Scotia",
      ],
      // Two places in one region: a comma and an `and` ask for the same.
      ['Paris and Lyon, France', 'Paris, Lyon, France'],
      ['Paris/Lyon, France', 'Paris, Lyon, France'],
      ['Boston, Chicago and Houston, USA', 'Boston, Chicago, Houston, USA'],
      ['Boston and Chicago USA', 'Boston AND Chicago, USA'],
      ["Brigham and Women's Hospital, Boston, MA", "Brigham, Women's Hospital, Boston, MA"],
      ['Boston; Chicago', 'Boston, Chicago'],
      ['Boston, Chicago and Seattle', 'Boston, Chicago, Seattle'],
      ['USA/Canada', 'USA AND Canada'],
      ['Portland OR and Seattle WA', 'Portland OR AND Seattle WA'],
      ['Portland, OR 97239 and Seattle, WA', 'Portland, OR 97239 AND Seattle, WA'],
      ['Boston or GA and Tbilisi', 'Boston OR GA AND Tbilisi'],
      ['Boston and Chicago or Seattle, USA', 'Boston and Chicago OR Seattle, USA'],
      ['Boston and USA,', 'Boston AND USA'],
      ['Site 12 & Lebanon; Boston', 'Site 12 AND Lebanon AND Boston'],
    ])('reads %j as %j', (given, asked) => {
      expect(withCountryField(given)).toBe(withCountryField(asked).replaceAll(', ', ' AND '));
    });

    it.each([
      'Port of Spain, Trinidad and Tobago',
      'Sarajevo, Bosnia & Herzegovina',
      "St. John's, Newfoundland and Labrador",
    ])('keeps the name in %j whole', (given) => {
      expect(withCountryField(given)).toContain(`"${given.split(', ')[1]}"`);
    });

    it.each([
      ['US, FR, OR Canada', `${either('US')} OR ${either('FR')} OR ${either('Canada')}`],
      [
        'Canada, Mexico, or the United States',
        `${either('Canada')} OR ${either('Mexico')} OR ${either(phrased('the United States'), 'United States')}`,
      ],
      ['California, Nevada, OR Arizona', 'California OR Nevada OR Arizona'],
      // With no comma there, or a list that is one address, only the last joins.
      ['US, UK OR Canada', `((${either('US')}) AND (${either('UK')})) OR ${either('Canada')}`],
      [
        'Toronto, Canada, OR USA',
        `${site('Toronto', `(${either('Canada')})`)} OR ${either('USA')}`,
      ],
      ['New York, NY, OR Boston', `${site(NEW_YORK_CITY, 'NY')} OR Boston`],
      ['Georgia, USA, OR Canada', `${site('Georgia', USA)} OR ${either('Canada')}`],
    ])('reads the commas before the OR of %j', (given, expected) => {
      expect(withCountryField(given)).toBe(expected);
    });

    // Lowercase `or` is no operator, so its list is read as the sentence it is part of.
    it.each([
      [
        'France, Germany or Italy',
        `${either('France')} OR ${either('Germany')} OR ${either('Italy')}`,
      ],
      ['Boston, Chicago or Seattle', 'Boston OR Chicago OR Seattle'],
      ['Boston, Chicago, or Seattle', 'Boston OR Chicago OR Seattle'],
      ['Boston, New York or Chicago', 'Boston OR New York OR "New York" OR Chicago'],
      ['Boston, Chicago or Seattle, USA', `Boston OR Chicago OR ${site('Seattle', USA)}`],
      [
        'Boston, MA or Chicago, IL',
        `${site('Boston', `(${either('MA')})`)} OR ${site('Chicago', `(${either('IL')})`)}`,
      ],
      // An address holding a digit, and a list on each side, stay lists.
      ['Boston, MA 02114 or Chicago', 'Boston, MA 02114 OR Chicago'],
      [
        'Mayo Clinic, Rochester or Cleveland Clinic, Cleveland',
        '((Mayo Clinic OR "Mayo Clinic") AND Rochester) OR ((Cleveland Clinic OR "Cleveland Clinic") AND Cleveland)',
      ],
      ['Boston, Chicago OR Seattle', 'Boston, Chicago OR Seattle'],
    ])('reads the lowercase or of %j', (given, expected) => {
      expect(withCountryField(given)).toBe(expected);
    });

    it('resolves an OR list of 27 countries, past the limit for one list', () => {
      const countries =
        'Austria,Belgium,Bulgaria,Croatia,Cyprus,Czech Republic,Denmark,Estonia,Finland,France,Germany,Greece,Hungary,Ireland,Italy,Latvia,Lithuania,Luxembourg,Malta,Netherlands,Poland,Portugal,Romania,Slovakia,Slovenia,Spain,Sweden'.split(
          ',',
        );
      const expected = countries
        .map((name) => either(name.includes(' ') ? phrased(name) : name, name))
        .join(' OR ');
      expect(withCountryField(countries.join(' OR '))).toBe(expected);
      expect(withCountryField(countries.join(', ').replace(/, Sweden$/, ', OR Sweden'))).toBe(
        expected,
      );
    });
  });

  // A comma is what tells two places from one, so each run of words is asked as the commas would.
  describe('places with only a space between them (#274)', () => {
    it.each([
      ['Boston Chicago, United States', 'Boston, Chicago, United States'],
      ['Los Angeles San Diego, California', 'Los Angeles, San Diego, California'],
      ['Lyon Marseille, France', 'Lyon, Marseille, France'],
      ['New York Boston', 'New York, Boston'],
      ['boston  chicago', 'boston, chicago'],
      ['Boston & Seattle', 'Boston, Seattle'],
      ['Boston-Chicago, USA', 'Boston, Chicago, USA'],
      ['Boston – Chicago, USA', 'Boston, Chicago, USA'],
      // The registry files `Campinas-Sao Paulo` and `Lyon-Bron` as cities too, with no `and` in them.
      ['Campinas and São Paulo, Brazil', 'Campinas, São Paulo, Brazil'],
      ['Bordeaux & Pessac, France', 'Bordeaux, Pessac, France'],
      ['Lyon/Bron, France', 'Lyon, Bron, France'],
      ['Ramat Gan and Tel Aviv', 'Ramat Gan, Tel Aviv'],
      ['Winston-Salem Durham, USA', 'Winston-Salem, Durham, USA'],
      ['"New York" Boston, USA', '"New York", Boston, USA'],
      ['St. Louis Saint Paul, USA', 'St. Louis, Saint Paul, USA'],
      ['Boston Chicago or Seattle', 'Boston, Chicago or Seattle'],
      ['Denver Omaha New York', 'Denver, Omaha, New York'],
      ['Denver New York Boston', 'Denver, New York, Boston'],
      // A known city and the region it is in, by any name for the region.
      ['New Haven CT', 'New Haven, CT'],
      ['new haven ct', 'new haven, ct'],
      ['San Diego California', 'San Diego, California'],
      ['São Paulo Brazil', 'São Paulo, Brazil'],
      ['Edinburgh Scotland', 'Edinburgh, Scotland'],
      ['Vancouver British Columbia', 'Vancouver, British Columbia'],
      ['Paris FR', 'Paris, FR'],
      ['Paris United States', 'Paris, United States'],
      ['Rochester New York', 'Rochester, New York'],
      ['Rome New York', 'Rome, New York'],
      ['Atlanta Georgia', 'Atlanta, Georgia'],
      ['Vancouver Washington', 'Vancouver, Washington'],
      ['Toronto Ontario Canada', 'Toronto, Ontario, Canada'],
      ['San Diego CA USA', 'San Diego, CA, USA'],
      ['San Diego CA, USA', 'San Diego, CA, USA'],
      ['New Haven - CT', 'New Haven, CT'],
      ['New Haven CT 06510', 'New Haven, CT 06510'],
      ['New Haven CT 06510 USA', 'New Haven, CT 06510, USA'],
      ['New Haven CT, 06510', 'New Haven, CT, 06510'],
      ['Portland OR 97239, USA', 'Portland, OR 97239, USA'],
      ['Santiago de Compostela Spain', 'Santiago de Compostela, Spain'],
      // The article is the country's, not the end of the city's name.
      ['Amsterdam the Netherlands', 'Amsterdam, the Netherlands'],
      ['The Hague The Netherlands', 'The Hague, The Netherlands'],
      ["St. John's Newfoundland and Labrador", "St. John's, Newfoundland and Labrador"],
      ['Washington District of Columbia', 'Washington, District of Columbia'],
      ['Washington PA', 'Washington, PA'],
      ['Lebanon NH', 'Lebanon, NH'],
      // A state or a territory, and its country.
      ['New York United States', 'New York, United States'],
      ['North Carolina United States', 'North Carolina, United States'],
      ['Hong Kong China', 'Hong Kong, China'],
      ['San Juan Puerto Rico United States', 'San Juan, Puerto Rico, United States'],
      // A facility before the city is part of its address.
      ['Yale, New Haven CT', 'Yale, New Haven, CT'],
      ['University of California, San Diego CA', 'University of California, San Diego, CA'],
      ['Krefeld Germany, Berlin Germany', 'Krefeld Germany, Berlin, Germany'],
      ['Davis California, Boston USA', 'Davis California, Boston, USA'],
      ['Mayo Clinic, Rochester Minnesota, USA', 'Mayo Clinic, Rochester, Minnesota, USA'],
      // So is one whose own name ends in the region.
      ['University of Texas, Houston TX', 'University of Texas, Houston, TX'],
      ['Klinikum Germany, Berlin Germany', 'Klinikum Germany, Berlin, Germany'],
      // So is a state or a territory typed before its country, after the city's comma.
      ['Buffalo, New York USA', 'Buffalo, New York, USA'],
      ['Toronto, Ontario Canada', 'Toronto, Ontario, Canada'],
      ['Shatin, Hong Kong China', 'Shatin, Hong Kong, China'],
      // A town that shares a known city's name is in the state typed after its comma.
      ['Orange, TX USA', 'Orange, TX, USA'],
      ['Orange, Texas USA', 'Orange, Texas, USA'],
      ['Hamilton, New York USA', 'Hamilton, New York, USA'],
      ['Baptist Hospital, Orange, TX USA', 'Baptist Hospital, Orange, TX, USA'],
      // With the country after it, a state's full name is where the city is, whatever else that names.
      ['Peru Illinois USA', 'Peru, Illinois, USA'],
      ['Lebanon New Hampshire United States', 'Lebanon, New Hampshire, United States'],
      ['USA, Boston MA', 'USA, Boston, MA'],
      [', and Boston MA', 'Boston, MA'],
      ['Berlin DE', 'Berlin, DE'],
      ['New Delhi IN', 'New Delhi, IN'],
      ['San Juan PR', 'San Juan, PR'],
      ['Indiana PA', 'Indiana, PA'],
      ['hospitals in San Diego CA', 'hospitals in San Diego, CA'],
      ['near San Diego CA', 'near San Diego, CA'],
      ['in New Haven Connecticut USA', 'in New Haven, Connecticut, USA'],
    ])('reads %j as %j', (given, asked) => {
      expect(withCountryField(given)).toBe(withCountryField(asked));
    });

    // The region belongs to the city it follows alone: `Paris, London UK` found no study.
    it.each([
      ['Boston, New York NY', 'Boston AND New York, NY'],
      ['Boston New York NY', 'Boston AND New York, NY'],
      ['Paris, London UK', 'Paris AND London, UK'],
      ['Paris Lyon France', 'Paris AND Lyon, France'],
      ['New Haven CT, San Diego CA', 'New Haven, CT AND San Diego, CA'],
      ['New Haven CT San Diego CA', 'New Haven, CT AND San Diego, CA'],
      ['New Haven CT and San Diego CA', 'New Haven, CT AND San Diego, CA'],
      ['New Haven CT & San Diego CA, USA', 'New Haven, CT AND San Diego, CA, USA'],
      ['New Haven CT, Boston', 'New Haven, CT AND Boston'],
      ['Boston MA and Chicago IL', 'Boston, MA AND Chicago, IL'],
      [
        'New Haven CT, Boston, Massachusetts United States',
        'New Haven, CT AND Boston, Massachusetts, United States',
      ],
      [
        'San Diego, CA Boston, Massachusetts United States',
        'San Diego, CA AND Boston, Massachusetts, United States',
      ],
      ['Boston, MA, San Diego CA', 'Boston, MA AND San Diego, CA'],
      ['Boston, MA 02114, San Diego CA', 'Boston, MA 02114 AND San Diego, CA'],
      ['New York, Boston MA', 'New York AND Boston, MA'],
      ['Paris, France, London UK', 'Paris, France AND London, UK'],
      ['San Diego, CA New Haven, CT', 'San Diego, CA AND New Haven, CT'],
      ['Atlanta, Georgia Boston, MA', 'Atlanta, Georgia AND Boston, MA'],
      [
        'Yale, New Haven CT, Scripps, San Diego CA',
        'Yale, New Haven, CT AND Scripps, San Diego, CA',
      ],
      ['NOT New Haven CT, San Diego CA', 'NOT (New Haven, CT AND San Diego, CA)'],
      ['New Haven CT, San Diego CA or Boston', 'New Haven, CT OR San Diego, CA OR Boston'],
      ['Texas AND Boston, San Diego CA or Reno', 'Texas AND (Boston OR San Diego, CA) OR Reno'],
      // A town this file does not hold, set in its state by a code.
      ['Somerset NJ, Temple TX', 'Somerset NJ AND Temple, TX'],
      ['Richmond Hill ON, London ON', 'Richmond Hill ON AND London, ON'],
      // The code can be the end of a facility's name too, so it is held to no place.
      ['Somerset, NJ, Temple TX', 'Somerset AND NJ AND Temple, TX'],
      ['Advanced Healthcare, SC, Milwaukee WI', 'Advanced Healthcare AND SC AND Milwaukee, WI'],
      ['David Holmes, MD, Rochester MN', 'David Holmes AND MD AND Rochester, MN'],
      ['Gastroenterology P.A., Plymouth MN', 'Gastroenterology P.A. AND Plymouth, MN'],
      [
        'Advanced Healthcare, SC, Milwaukee WI or Boston',
        'Advanced Healthcare AND SC OR Milwaukee, WI OR Boston',
      ],
      [
        'NOT Advanced Healthcare, SC, Milwaukee WI',
        'NOT (Advanced Healthcare AND SC AND Milwaukee, WI)',
      ],
      // A town this file does not hold, set in another region by the region's name.
      ['Krefeld Germany, Calgary Canada', 'Krefeld Germany AND Calgary, Canada'],
      ['Penzance UK, Paris France', 'Penzance UK AND Paris, France'],
      ['Lawrence Kansas, Kansas City MO', 'Lawrence Kansas AND Kansas City, MO'],
      ['Somerset New Jersey USA, Temple TX', 'Somerset New Jersey USA AND Temple, TX'],
      ['Somerset NJ 08873, Temple TX', 'Somerset NJ 08873 AND Temple, TX'],
      [
        'New Plymouth New Zealand; Tallinn Estonia',
        'New Plymouth New Zealand AND Tallinn, Estonia',
      ],
      ['Poway United States, Boston MA', 'Poway United States AND Boston, MA'],
      [
        'Silver Spring Maryland, Boston Massachusetts',
        'Silver Spring Maryland AND Boston, Massachusetts',
      ],
      // `;`, `and`, and a slash set no facility apart from its address.
      ['Yelm; Pasadena California', 'Yelm AND Pasadena, California'],
      ['Yelm, and Pasadena California', 'Yelm AND Pasadena, California'],
      ['Roma, RM; Chicago IL', 'Roma, RM AND Chicago, IL'],
      ['Pelotas, Rio Grande do Sul/Gdansk Poland', 'Pelotas, Rio Grande do Sul AND Gdansk, Poland'],
      [
        'Varanasi, Uttar Pradesh and São Paulo Brazil',
        'Varanasi, Uttar Pradesh AND São Paulo, Brazil',
      ],
      // A region ends the address before it, and holds no city that is elsewhere.
      ['Berlin, Boston, MA, London UK', 'Berlin AND Boston, MA AND London, UK'],
      ['London UK, Berlin, Boston, MA', 'London, UK AND Berlin AND Boston, MA'],
      ['Chicago, Boston, MA, USA, London UK', 'Chicago AND Boston, MA, USA AND London, UK'],
      ['Berlin, Paris, Boston, MA, London UK', 'Berlin AND Paris AND Boston, MA AND London, UK'],
      [
        'Heidelberg; Marseille, France San Antonio Texas',
        'Heidelberg AND Marseille, France AND San Antonio, Texas',
      ],
      ['Berlin Boston, MA London UK', 'Berlin AND Boston, MA AND London, UK'],
      ['Berlin, Boston, MA London UK or Seattle', 'Berlin OR Boston, MA OR London, UK OR Seattle'],
      // The city right before it is in it, whatever the registry has there, and so is a facility.
      ['Orange, TX, London UK', 'Orange, TX AND London, UK'],
      ['Yale, Boston, MA, London UK', 'Yale, Boston, MA AND London, UK'],
      ['Cambridge, Boston, MA, London UK', 'Cambridge, Boston, MA AND London, UK'],
      // A territory with its country, or a city's name that is a state's too, after a city
      // that is not in it.
      ['Seoul, Hong Kong China', 'Seoul AND Hong Kong, China'],
      ['Seoul Hong Kong China', 'Seoul AND Hong Kong, China'],
      ['Boston Puerto Rico USA', 'Boston AND Puerto Rico, USA'],
      ['Denver New York USA', 'Denver AND New York, USA'],
      // A city's name that is a region's too, after a city that is not in the region.
      ['Denver New York', 'Denver AND New York'],
      ['Denver New York, USA', 'Denver AND New York, USA'],
      ['Rochester Las Vegas New York', 'Rochester, Las Vegas AND New York'],
      ['Denver Washington', 'Denver AND Washington'],
      ['Boston Lebanon', 'Boston AND Lebanon'],
      ['NOT Denver New York', 'NOT (Denver AND New York)'],
      ['Denver New York or Boston', 'Denver OR New York OR Boston'],
      // An `and` joins the places on its sides, whatever a lowercase `or` after them does.
      ['Boston and Chicago IL or Seattle', 'Boston AND Chicago, IL OR Seattle'],
      ['Denver and New York or Boston', 'Denver AND New York OR Boston'],
      ['Denver & Boston MA or Seattle', 'Denver AND Boston, MA OR Seattle'],
      ['Boston/Seattle or Miami', 'Boston and Seattle or Miami'],
      ['NOT Boston and Chicago IL or Seattle', 'NOT (Boston AND Chicago, IL) OR Seattle'],
      // A city and its own region are one place of a series, not two.
      ['Paris FR or Berlin', 'Paris, FR OR Berlin'],
      ['London UK or Paris FR', 'London, UK OR Paris, FR'],
      ['Boston, Paris FR or Berlin', 'Boston OR Paris, FR OR Berlin'],
      ['Berlin DE or Vienna AT or Rome', 'Berlin, DE OR Vienna, AT OR Rome'],
    ])('reads %j as %j', (given, asked) => {
      expect(withCountryField(given)).toBe(withCountryField(asked));
    });

    it('asks for a site in each city, and holds a city to the region after it', () => {
      expect(withCountryField('Boston Chicago, United States')).toBe(
        `${site('Boston', US)} AND ${site('Chicago', US)}`,
      );
      expect(withCountryField('San Diego CA')).toBe(
        site('(San Diego OR "San Diego")', `(${either('CA')})`),
      );
      expect(withCountryField('Paris, London UK')).toBe(
        `Paris AND ${site('London', `(${either('UK')})`)}`,
      );
    });

    // Its other words may be part of the name, or the name of a place this file does not hold.
    it.each([
      'Boston Heights',
      'Paris Saint-Denis',
      'South San Francisco',
      'West Boston Chicago',
      'Boston Medical Center',
      'Houston Methodist Hospital',
      'Mayo Clinic Rochester',
      'Cleveland Clinic Florida',
      'Washington University',
      'Boston University Massachusetts',
      // One city whose name holds another's.
      'Kansas City',
      'New York City',
      'Santiago de Compostela',
      'Frankfurt am Main',
      // A state's or country's name before another state's: the first can be a city there.
      'Indiana Pennsylvania',
      'Washington Pennsylvania',
      'Lebanon New Hampshire',
      'California Texas',
      'Delaware Ohio United States',
      // The state, not the small city elsewhere that shares its name.
      'Madison Indiana',
      'Denver Delaware',
      // Letters that are no region's code after that city: Veterans Affairs, a hospital's
      // initials, an Italian and a Brazilian state.
      'Houston VA',
      'Le Mans CH',
      'Palermo PA',
      'Curitiba PR',
      'Beijing P.R.',
      'Santiago de Cali',
      // A region the registry has no site of that city in: as an address it finds nothing.
      'Denver California',
      'Boston Texas',
      'Seoul United States',
      'Madrid Italy',
      'Atlanta Ontario',
      'Lyon Luxembourg',
      'Boston Seoul United States',
      'Orange TX United States',
      'Denver Texas Boston',
      // Two known cities' names that the registry files as one city, found by the whole name alone.
      'Nantes-Saint Herblain',
      'Tokyo Bunkyo-ku',
      'Guildford Surrey',
      // Names that hold a region's.
      'Hong Kong SAR China',
      'New South Wales',
    ])('leaves %j one place', (place) => {
      expect(withCountryField(place).startsWith(phrased(place))).toBe(true);
    });

    // What follows a comma opens with a region only after a city that is in it.
    it.each([
      [
        'University of Texas, MD Anderson',
        textOrSite(['(University of Texas OR "University of Texas")'], 'MD Anderson'),
      ],
      ['Houston, MD Anderson', textOrSite(['Houston'], 'MD Anderson')],
      [
        'UZ Gasthuisberg, UZ Leuven',
        textOrSite(['(UZ Gasthuisberg OR "UZ Gasthuisberg")'], 'UZ Leuven'),
      ],
      [
        'Yale, Badalona-Barcelona, Spain',
        `${site('Yale', `(${either('Spain')})`)} AND ${site('(Badalona-Barcelona OR "Badalona-Barcelona")', `(${either('Spain')})`)}`,
      ],
      ['Curitiba PR, Brazil', site('(Curitiba PR OR "Curitiba PR")', `(${either('Brazil')})`)],
      ['San Diego, Texas Houston', textOrSite(['(San Diego OR "San Diego")'], 'Texas Houston')],
      // `München` is not in the table, so the run is none of its cities.
      [
        'Köln München Berlin, Germany',
        site(
          '(Köln München Berlin OR "Köln München Berlin" OR Koln Munchen Berlin OR "Koln Munchen Berlin")',
          `(${either('Germany')})`,
        ),
      ],
      // One site in the country, for a town no table row places in that state.
      ['Orange TX USA', site('(Orange TX OR "Orange TX")', USA)],
      ['Orange Texas USA', site('(Orange Texas OR "Orange Texas")', USA)],
      ['Madison Indiana USA', site('(Madison Indiana OR "Madison Indiana")', USA)],
      ['Madison Indiana, USA', site('(Madison Indiana OR "Madison Indiana")', USA)],
      ['Delaware Ohio USA', site('(Delaware Ohio OR "Delaware Ohio")', USA)],
      // As the region of the whole list, the state would hold a place that is not there to it.
      ['Augusta, New York United States', textOrSite(['Augusta'], 'New York United States')],
      [
        'Barcelona, Edina, MN United States',
        textOrSite(['Barcelona', 'Edina'], 'MN United States'),
      ],
      [
        'Genova Fullerton, California United States',
        textOrSite(['Genova', 'Fullerton'], 'California United States'),
      ],
      [
        'Norton Shores MI, Peoria, Illinois United States',
        textOrSite(
          ['(Norton Shores MI OR "Norton Shores MI")', 'Peoria'],
          'Illinois United States',
        ),
      ],
      [
        'Budapest, Hungary, Parkville, Victoria Australia',
        `Budapest AND Hungary AND Parkville AND (${either(phrased('Victoria Australia'), 'Victoria Australia')})`,
      ],
    ])('leaves the parts of %j as they are', (given, expected) => {
      expect(withCountryField(given)).toBe(expected);
    });

    it('leaves a quoted phrase one place', () => {
      expect(withCountryField('"Boston Chicago", USA')).toBe(site('"Boston Chicago"', USA));
      expect(withCountryField('"San Diego CA"')).toBe(either('"San Diego CA"', 'San Diego CA'));
    });
  });

  describe("a city that has a state's name (#275)", () => {
    it.each([
      ['New York, NY', site(NEW_YORK_CITY, 'NY')],
      ['new york, ny', site(NEW_YORK_CITY, 'ny')],
      ['New York, New York', site(NEW_YORK_CITY, '(New York OR "New York")')],
      ['New York City, NY', site(NEW_YORK_CITY, 'NY')],
      ['NYC, NY', site(NEW_YORK_CITY, 'NY')],
      ['Nueva York, NY', site(NEW_YORK_CITY, 'NY')],
      ['New York, NY, USA', site(NEW_YORK_CITY, 'NY', USA)],
      ['New York, New York, USA', site(NEW_YORK_CITY, '(New York OR "New York")', USA)],
      ['USA, New York, NY', site(NEW_YORK_CITY, 'NY', USA)],
      ['Montefiore, New York, NY', `${site('Montefiore', 'NY')} AND ${site(NEW_YORK_CITY, 'NY')}`],
      ['New York New York', site(NEW_YORK_CITY, '(New York OR "New York")')],
      [
        'Québec, QC',
        site(QUEBEC_CITY, '(QC OR (AREA[LocationState]MISSING AND AREA[LocationCountry]"Canada"))'),
      ],
      [
        'Quebec City, Québec, Canada',
        site(
          QUEBEC_CITY,
          '(Québec OR Quebec OR AREA[LocationState]MISSING)',
          `(${either('Canada')})`,
        ),
      ],
      ['Washington, PA', site('AREA[LocationCity]"Washington"', `(${either('PA')})`)],
      ['Washington, PA, USA', site('AREA[LocationCity]"Washington"', 'PA', USA)],
      ['Washington, MO', site('AREA[LocationCity]"Washington"', `(${either('MO')})`)],
      ['Washington, IL', site('AREA[LocationCity]"Washington"', `(${either('IL')})`)],
      ['Washington, NC', site('AREA[LocationCity]"Washington"', `(${either('NC')})`)],
      ['Indiana, PA', site('AREA[LocationCity]"Indiana"', `(${either('PA')})`)],
      ['Delaware, OH', site('AREA[LocationCity]"Delaware"', 'OH')],
      ['Oregon, OH', site('AREA[LocationCity]"Oregon"', 'OH')],
      ['Oregon, WI', site('AREA[LocationCity]"Oregon"', 'WI')],
      ['Virginia, MN', site('AREA[LocationCity]"Virginia"', `(${either('MN')})`)],
      ['Wyoming, MI', site('AREA[LocationCity]"Wyoming"', 'MI')],
      ['Wyoming, MN', site('AREA[LocationCity]"Wyoming"', `(${either('MN')})`)],
    ])('searches the city field for the city of %j', (given, expected) => {
      expect(withCountryField(given)).toBe(expected);
    });

    it('searches for the city by its own name alone where its other ones would outgrow the request', () => {
      expect(withCountryField('New York, NY', 100)).toBe(
        site('AREA[LocationCity]"New York"', 'NY'),
      );
    });

    // No such city is there, or the name after it can be another state's.
    it.each([
      [
        'Washington, WA',
        '(WA OR (AREA[LocationState]MISSING AND AREA[LocationCountry]"Australia"))',
      ],
      [
        'Victoria, VIC',
        '(VIC OR (AREA[LocationState]MISSING AND AREA[LocationCountry]"Australia"))',
      ],
      ['Washington, DC', 'DC'],
    ])('searches for the first name of %j as text', (given, state) => {
      expect(withCountryField(given)).toBe(site(given.split(',')[0] ?? '', state));
    });

    it.each([
      ['Delaware, Ohio', textOrSite(['Delaware'], 'Ohio')],
      ['Washington, Pennsylvania, USA', `Washington AND Pennsylvania AND ${USA}`],
      ['Texas, PA', 'Texas, PA'],
    ])('asks for a site in each state of %j', (given, expected) => {
      expect(withCountryField(given)).toBe(expected);
    });
  });

  // Most of its sites write the shorter name alone: `Hong Kong SAR` found 4,916 of 5,807 studies.
  it.each([
    ['Hong Kong SAR', 'Hong Kong SAR OR "Hong Kong SAR" OR Hong Kong OR "Hong Kong"', 'Hong Kong'],
    ['La Réunion', 'La Réunion OR "La Réunion" OR Reunion', 'Reunion'],
    ['Mainland China', 'Mainland China OR "Mainland China" OR China', 'China'],
    ['PR China', 'PR China OR "PR China" OR China', 'China'],
    ['P. R. China', 'P. R. China OR "P. R. China" OR China', 'China'],
    // The same name but for `the`, and one that does not hold the name it stands for.
    ['the United States', 'the United States OR "the United States"', 'United States'],
    ['UAE', 'UAE', 'United Arab Emirates'],
  ])('searches %j by the name inside it as well', (given, text, country) => {
    expect(withCountryField(given)).toBe(`${text} OR AREA[LocationCountry]"${country}"`);
    expect(withCountryField(`Shatin, ${given}`)).toBe(
      site('Shatin', `(${text} OR AREA[LocationCountry]"${country}")`),
    );
  });

  describe('a territory before its country (#276)', () => {
    /** A place that may be at a site in the territory or in the country. */
    const inEither = (place: string, country: string, territory: string) =>
      site(place, `(${country} OR ${territory})`);

    it.each([
      ['Hong Kong, China', HONG_KONG],
      ['Hong Kong, CN', HONG_KONG],
      ['Hong Kong China', HONG_KONG],
      ['Macau, China', either('Macau')],
      ['Macao, China', either('Macao OR Macau', 'Macau')],
      ['Puerto Rico, United States', PUERTO_RICO],
      ['PR, USA', either('PR')],
      ['Guam, USA', either('Guam')],
      ['Martinique, France', either('Martinique')],
      ['Greenland, Denmark', either('Greenland')],
      ['Jersey, UK', either('Jersey')],
      ['Aruba, Netherlands', either('Aruba')],
      [
        'Hong Kong SAR, China',
        either(`${phrased('Hong Kong SAR')} OR ${phrased('Hong Kong')}`, 'Hong Kong'),
      ],
      [
        'US Virgin Islands, USA',
        either(`${phrased('US Virgin Islands')} OR ${phrased('Virgin Islands')}`, 'Virgin Islands'),
      ],
    ])('asks for a site in the territory of %j alone', (given, expected) => {
      expect(withCountryField(given)).toBe(expected);
    });

    it.each([
      ['Shatin, Hong Kong, China', `${inEither('Shatin', CHINA, HONG_KONG)} AND (${HONG_KONG})`],
      ['Shatin Hong Kong China', `${inEither('Shatin', CHINA, HONG_KONG)} AND (${HONG_KONG})`],
      [
        'Taipei, Taiwan, China',
        `${inEither('Taipei', CHINA, either('Taiwan'))} AND (${either('Taiwan')})`,
      ],
      [
        'San Juan, PR, USA',
        `${inEither('(San Juan OR "San Juan")', either('USA'), either('PR'))} AND (${either('PR')})`,
      ],
      [
        'Fort-de-France, Martinique, FR',
        `${inEither('(Fort-de-France OR "Fort-de-France")', either('FR'), either('Martinique'))} AND (${either('Martinique')})`,
      ],
      [
        'Shatin, Hong Kong, Macau, China',
        `${inEither('Shatin', CHINA, `${HONG_KONG} OR ${either('Macau')}`)} AND (${HONG_KONG}) AND (${either('Macau')})`,
      ],
      ['Hong Kong, Macau, China', `(${HONG_KONG}) AND (${either('Macau')})`],
      [
        'Shenzhen, Hong Kong, China',
        `${inEither('Shenzhen', CHINA, HONG_KONG)} AND (${HONG_KONG})`,
      ],
    ])(
      'asks for a site in the territory of %j and for its other places in either',
      (given, expected) => {
        expect(withCountryField(given)).toBe(expected);
      },
    );

    it('asks for each place by itself where naming the country at each would outgrow the request', () => {
      expect(withCountryField('Shatin, Tuen Mun, Hong Kong, China', 200)).toBe(
        `Shatin AND Tuen Mun AND (Hong Kong OR AREA[LocationCountry]"Hong Kong")`,
      );
    });

    // Held to a site in either, no study has one: `Seoul, Hong Kong, China` found 618 without that.
    it.each([
      ['Seoul, Hong Kong, China', `Seoul AND (${HONG_KONG})`],
      ['Seoul, Hong Kong, CN', `Seoul AND (${HONG_KONG})`],
      ['Busan, Hong Kong, China', `Busan AND (${HONG_KONG})`],
      ['Toronto, Puerto Rico, USA', `Toronto AND (${PUERTO_RICO})`],
      ['London, Paris, Martinique, France', `London AND Paris AND (${either('Martinique')})`],
      // The registry files a few of its sites under China, but it is in Taiwan.
      ['Taipei, Hong Kong, China', `Taipei AND (${HONG_KONG})`],
    ])('asks for a site in each place of %j, whose city is elsewhere', (given, expected) => {
      expect(withCountryField(given)).toBe(expected);
    });

    // Written the other way round, or beside a third country, each name is a place of its own.
    it.each([
      ['China, Hong Kong', `China AND (${HONG_KONG})`],
      ['USA, Puerto Rico', `${USA} AND (${PUERTO_RICO})`],
      ['Japan, Hong Kong, China', `Japan AND (Hong Kong OR "Hong Kong") AND (${CHINA})`],
      ['Hong Kong, Japan', `(Hong Kong OR "Hong Kong") AND (${either('Japan')})`],
      ['Taiwan, China', `Taiwan AND (${CHINA})`],
      // Many towns in France hold the name, and one study is filed under the territory.
      ['Saint Martin, France', `(Saint Martin OR "Saint Martin") AND (${either('France')})`],
      ['Taiwan, Hong Kong, China', `Taiwan AND (Hong Kong OR "Hong Kong") AND (${CHINA})`],
    ])('asks for a site in each country of %j', (given, expected) => {
      expect(withCountryField(given)).toBe(expected);
    });

    it('leaves a territory beside a state one of the places', () => {
      expect(withCountryField('Puerto Rico, Florida, USA')).toBe(
        site('(Puerto Rico OR "Puerto Rico")', 'Florida', USA),
      );
    });
  });

  describe('OR as Oregon', () => {
    it.each([
      ['Portland, OR', site('Portland', '"OR"')],
      ['Portland OR', site('Portland', '"OR"')],
      ['Portland, OR, USA', site('Portland', '"OR"', USA)],
      ['Portland OR, USA', site('Portland', '"OR"', USA)],
      ['Portland, OR USA', site('Portland', '"OR"', USA)],
      ['Portland, OR United States', site('Portland', '"OR"', US)],
      ['OR, USA', site('"OR"', USA)],
      ['OR', '"OR"'],
      ['Portland, OR 97239', 'Portland AND "OR" AND 97239'],
      ['Portland OR 97239', 'Portland AND "OR" AND 97239'],
      ['Portland, OR, 97239', 'Portland AND "OR" AND 97239'],
      ['OR 97239', '"OR" AND 97239'],
      ['Portland OR 97239 USA', `Portland AND "OR" AND 97239 AND ${USA}`],
      ['Portland, OR 97239-3098, USA', `Portland AND "OR" AND 97239-3098 AND ${USA}`],
      // Where it ends a place before AND, OR, or a parenthesis.
      ['Portland, OR AND Boston', `${site('Portland', '"OR"')} AND Boston`],
      ['Portland, OR OR Boston, USA', `${site('Portland', '"OR"')} OR ${site('Boston', USA)}`],
      ['Portland OR or Boston', `${site('Portland', '"OR"')} OR Boston`],
      ['(Portland, OR) OR Boston', `(${site('Portland', '"OR"')}) OR Boston`],
      ['Boston OR Portland OR 97239', 'Boston OR (Portland AND "OR" AND 97239)'],
      // After a city there, a comma or the United States right after it says that it is the state.
      ['Portland OR USA', site('Portland', '"OR"', USA)],
      ['Portland OR, Columbus OH', `${site('Portland', '"OR"')} AND ${site('Columbus', 'OH')}`],
      ['Eugene OR, Boston', `${site('Eugene', '"OR"')} AND Boston`],
      ['portland or, columbus oh', `${site('portland', '"or"')} AND ${site('columbus', 'oh')}`],
      // Lowercase `or` with no place after it is the state upstream reads it as.
      ['Eugene, or', site('Eugene', '"or"')],
    ])('sends %j as %j', (given, expected) => {
      expect(withCountryField(given)).toBe(expected);
    });

    it.each([
      'Boston OR Seattle',
      'Boston, OR Seattle',
      'Boston, OR, Chicago',
      'Boston OR, Chicago',
      'Portland OR Seattle',
      'Portland, OR, Seattle',
      'Boston OR 02114',
      'Boston, OR 02114',
      '97201 OR 97239',
      '98109, OR 97239',
      'Seattle, WA 98109, OR, 97239',
    ])('leaves %j, where OR joins places with no country named, as written', (given) => {
      expect(withCountryField(given)).toBe(given);
    });

    it.each([
      ['Canada OR USA', either('Canada')],
      // After a comma too, where what stands before it is no city.
      ['Canada, OR, USA', either('Canada')],
      ['Turkey, OR USA', either('Turkey')],
      ['UAE, OR USA', either('UAE', 'United Arab Emirates')],
      [
        'Trinidad and Tobago, OR USA',
        either(phrased('Trinidad and Tobago'), 'Trinidad and Tobago'),
      ],
      ['Scotland, OR USA', 'Scotland'],
      ['WA, OR, USA', 'WA'],
      ['Texas, OR USA', 'Texas'],
      ['Ontario, OR, USA', 'Ontario'],
      ['New South Wales, OR USA', phrased('New South Wales')],
      ['Europe, OR USA', 'Europe'],
      ['Seattle OR USA', 'Seattle'],
      ['Boston OR USA', 'Boston'],
    ])('reads the OR of %j as joining the United States to %j', (given, first) => {
      expect(withCountryField(given)).toBe(`${first} OR ${either('USA')}`);
    });
  });

  // The country field reads each of these as a whole country (CA as Canada, DE
  // as Germany, Scotland as the United Kingdom), which is not what it names.
  it.each([
    'CA',
    'ca',
    'C.A.',
    'DE',
    'IN',
    'IL',
    'D.C.',
    'NL',
    'PE',
    'SK',
    'SA',
    'WA',
    'NSW',
    'England',
    'scotland',
    'Wales',
    'Bohemia',
    '"the West Bank"',
    '"CA"',
  ])('leaves %j, the name of part of a country, as written', (place) => {
    expect(withCountryField(place)).toBe(place);
  });

  it.each(['Northern Ireland', 'North Ireland', 'West Bank', 'the West Bank'])(
    'searches for %j, part of a country, as text alone',
    (place) => {
      expect(withCountryField(place)).toBe(phrased(place));
    },
  );

  it.each([
    // Digits: ZIP codes, street addresses, and NCT IDs, whose lookup by ID
    // ends when anything stands beside them.
    '98109',
    'NCT00000102',
    'NCT00000102, NCT00000103',
    'nct00000102 NCT00000103',
    'NCT00000102 OR NCT00000103',
    // Field syntax.
    'AREA[LocationCountry]"Mexico"',
    'SEARCH[Location](Seattle AND AREA[LocationCountry]"United States")',
    'SEARCH[Location](Boston) OR USA',
    'ALL',
    'MISSING',
    'USA OR ALL',
    'USA]',
    'USA\\',
    '"USA\\""',
    // Operators or parentheses that do not fit together, for ClinicalTrials.gov to refuse.
    'OR Boston',
    'Boston (USA)',
    '(USA',
    'USA)',
    'USA AND',
    'USA AND OR Canada',
    '() OR USA',
    // Malformed.
    '"USA',
    'Boston, "USA',
    '"',
    '""',
    // Nothing to search.
    '',
    '   ',
    ',',
    ', ,',
    '-',
    '&',
    'USA AND -',
  ])('leaves %j as written', (text) => {
    expect(withCountryField(text)).toBe(text);
  });

  describe('a location too long to search for in full', () => {
    it('leaves a list longer than any place name and address as written', () => {
      const at = 'x'.repeat(250);
      expect(withCountryField(at)).toBe(either(at));
      expect(withCountryField(`${at}x`)).toBe(`${at}x`);
      const list = `${'Boston, '.repeat(40)}USA`;
      expect(withCountryField(list)).toBe(list);
      expect(withCountryField(`${at}x OR USA`)).toBe(`${at}x OR ${either('USA')}`);
    });

    it('leaves a text of more than 1,000 characters as written', () => {
      const text = (length: number) => `USA OR ${'Boston OR '.repeat(98)}`.padEnd(length, 'x');
      expect(withCountryField(text(1000))).toContain('AREA[LocationCountry]"USA"');
      expect(withCountryField(text(1001))).toBe(text(1001));
    });

    const CITIES =
      'Boston,Chicago,Houston,Dallas,Miami,Atlanta,Denver,Seattle,Portland,Phoenix,Detroit,Tampa,Orlando,Cleveland,Columbus,Nashville,Memphis,Baltimore,Pittsburgh,Austin'.split(
        ',',
      );

    it('repeats the country at each of twenty cities', () => {
      expect(withCountryField(`${CITIES.join(', ')}, United States`)).toBe(
        CITIES.map((city) => site(city, US)).join(' AND '),
      );
    });

    it('searches for the country once where repeating it would outgrow the request', () => {
      const list = `${CITIES.join(', ')}, United States`;
      const once = `(${CITIES.join(' AND ')} AND United States) OR ${site(...CITIES, 'AREA[LocationCountry]"United States"')}`;
      expect(withCountryField(`${list} OR ${list} OR ${list}`)).toBe(
        [once, once, once].join(' OR '),
      );
      expect(withCountryField(list, 1000)).toBe(once);
      // One list always has the room for that; two take more than 1,000 bytes.
      expect(withCountryField(list, 0)).toBe(once);
      expect(withCountryField(`${list} OR ${list}`, 0)).toBe(`${list} OR ${list}`);
    });

    it('searches each place as text where a list ends in a state and would outgrow it', () => {
      expect(withCountryField('Boston, New Bedford, Lowell, Massachusetts', 150)).toBe(
        `Boston AND New Bedford AND Lowell AND (${either('Massachusetts')})`,
      );
      expect(withCountryField('Boston, New Bedford, Lowell, MA', 150)).toBe(
        'Boston, New Bedford, Lowell, MA',
      );
    });

    it('drops the boroughs of New York before it drops anything else', () => {
      const clinics = Array.from({ length: 20 }, (_, i) => `Clinic ${'ABCDEFGHIJKLMNOPQRST'[i]}`);
      const location = clinics.map((name) => `${name}, New York, NY`).join(' OR ');
      expect(withCountryField(location)).toBe(
        clinics
          .map(
            (name) =>
              `(${site(`(${phrased(name)})`, 'NY')} AND ${site('AREA[LocationCity]"New York"', 'NY')})`,
          )
          .join(' OR '),
      );
    });

    // Upstream refuses twenty addresses as written, and answered them read as text.
    it('reads addresses with no comma as text where even their short form would not fit', () => {
      const states = 'MA IL TX TX FL GA CO WA AZ MI FL FL OH OH TN TN MD PA TX CA'.split(' ');
      const cities =
        'Boston,Chicago,Houston,Dallas,Miami,Atlanta,Denver,Seattle,Phoenix,Detroit,Tampa,Orlando,Cleveland,Columbus,Nashville,Memphis,Baltimore,Pittsburgh,Austin,Fresno'.split(
          ',',
        );
      const places = cities.map((city, i) => `${city} ${states[i]}`);
      const beside = (length: number, location: string) =>
        searchCountryField({ query: 'x'.repeat(length), locationQuery: location } as QueryTexts)
          .locationQuery;
      expect(beside(0, places.join(' or '))).toContain('SEARCH[Location](Boston AND ');
      expect(beside(6000, places.join(' or '))).toBe(places.join(' OR '));
      expect(beside(6000, places.join(', '))?.startsWith(`(${places.join(' AND ')}) OR `)).toBe(
        true,
      );
    });

    it('keeps the longest rewrite inside the request', () => {
      const worst = Array.from({ length: 166 }, () => 'US').join(' OR ');
      const lists = `${'Rome, Bari, Pisa, '.repeat(13)}United States of America`;
      for (const text of [worst, lists, Array(4).fill(lists.slice(-240)).join(' OR ')])
        expect(new URLSearchParams({ v: withCountryField(text) }).toString().length).toBeLessThan(
          6602,
        );
    });

    it('leaves the room the other query texts take', () => {
      const locationQuery = `${CITIES.join(', ')}, United States`;
      const texts = (query: string) => ({ query, locationQuery }) as QueryTexts;
      expect(searchCountryField(texts('asthma')).locationQuery).toBe(
        withCountryField(locationQuery),
      );
      for (const length of [5000, 7000])
        expect(searchCountryField(texts('x'.repeat(length)))).toEqual({
          query: 'x'.repeat(length),
          locationQuery: expect.stringMatching(/^\(Boston AND .* AND United States\) OR SEARCH/),
        });
      expect(searchCountryField({ query: 'USA' } as QueryTexts)).toEqual({ query: 'USA' });
    });

    it('leaves the room a list of fields takes', () => {
      const texts = { locationQuery: `${CITIES.join(', ')}, United States` } as QueryTexts;
      const sent = (count: number) =>
        searchCountryField(texts, Array<string>(count).fill('BriefTitle')).locationQuery;
      expect(sent(20)).toBe(withCountryField(texts.locationQuery ?? ''));
      expect(sent(400)).toMatch(/^\(Boston AND .* AND United States\) OR SEARCH/);
    });

    it('looks up a short location however much the rest takes', () => {
      const texts = { query: 'x'.repeat(7000), locationQuery: 'USA' } as QueryTexts;
      expect(searchCountryField(texts).locationQuery).toBe('USA OR AREA[LocationCountry]"USA"');
      expect(
        searchCountryField({ locationQuery: 'Boston, USA' } as QueryTexts, ['x'.repeat(7000)])
          .locationQuery,
      ).toBe('SEARCH[Location](Boston AND (USA OR AREA[LocationCountry]"USA"))');
    });
  });

  // searchCriteria echoes the text as sent, so a caller who sends the echo back
  // must reach the same studies.
  it.each([
    ...[...LISTS, ...JOINED].map(([given]) => given),
    'U.S.',
    '"USA"',
    'México',
    'New York',
    'USA, Boston',
    'Portland, OR',
    'Portland, OR 97239',
    'Portland, OR OR Seattle, WA',
    'OR',
    'Toronto, Ontario',
    'Montréal, Québec',
    'New York, NY, Los Angeles, CA',
    'Boston Chicago',
    'Boston-Chicago, USA',
    'New Haven CT, San Diego CA, USA',
    'NOT New Haven CT, San Diego CA',
    'New York, NY',
    'Québec, QC',
    'Washington, PA, USA',
    'Hong Kong, China',
    'Shatin, Hong Kong, China',
    '"France", "98109"',
    'Canada, OR, 97239',
    '(USA), (Canada)',
    "(Côte d'Ivoire OR Côte d’Ivoire)",
    "Abidjan, Côte d'Ivoire",
    "Abidjan, Côte d'Ivoire, 98109",
    'Boston OR Seattle',
    `${'"Boston", '.repeat(30)}"France"`,
  ])('sends its own answer for %j back unchanged', (given) => {
    const once = sent(given);
    expect(sent(once)).toBe(once);
    const alone = withCountryField(toIndexedText(given));
    expect(withCountryField(alone)).toBe(alone);
  });

  describe('stays linear on caller-sized text', { timeout: 0 }, () => {
    it.each(LINE_BREAK_SHAPES)('past the limit: %s', (_name, shape) => {
      expectLinearGrowth(withCountryField, shape);
    });

    // A longer text goes as written, so the 64× span that is read ends at the limit.
    // Counts round up: one entry at the smallest size would stretch the span past 64×.
    it.each([
      ...LINE_BREAK_SHAPES,
      ['one entry of OR', (n: number) => 'OR '.repeat(Math.ceil(n / 3))],
      ['entries of OR', (n: number) => 'OR,'.repeat(Math.ceil(n / 3))],
      ['inverted tails', (n: number) => `a,${' of'.repeat(Math.ceil(n / 3))}`],
      ['countries joined by and', (n: number) => 'USA and '.repeat(Math.ceil(n / 8))],
      ['open parentheses', (n: number) => '('.repeat(n)],
      ['one-letter entries', (n: number) => 'a, '.repeat(Math.ceil(n / 3))],
      ['initials', (n: number) => 'U. S. '.repeat(Math.ceil(n / 6))],
      ['cities', (n: number) => 'York '.repeat(Math.ceil(n / 5))],
      [
        'cities and a last word that is none',
        (n: number) => `${'New York '.repeat(Math.ceil(n / 9))}x`,
      ],
      ['addresses', (n: number) => 'Bath UK '.repeat(Math.ceil(n / 8))],
      [
        'towns, each before an address elsewhere',
        (n: number) => 'a New Zealand,Bath UK,'.repeat(Math.ceil(n / 22)),
      ],
      [
        'cities elsewhere, before an address of two that a third ends',
        (n: number) => `${'Oslo,'.repeat(Math.ceil(n / 5))}Boston,MA,Bath UK`,
      ],
      [
        'towns, each before its state and country',
        (n: number) => 'a,Dallas,TX USA,'.repeat(Math.ceil(n / 16)),
      ],
      [
        'towns, each before a territory, and their country',
        (n: number) => `${'Bath,Jersey,'.repeat(Math.ceil(n / 12))}UK`,
      ],
    ] as const)('up to the limit: %s', (_name, shape) => {
      const perRunMicros = [15, 60, 240, 960].map((chars) => {
        const text = shape(chars);
        const runs = Math.ceil(9600 / chars);
        withCountryField(text);
        const least = Math.min(
          ...[1, 2, 3].map(() => cpuMicros(runs, () => void withCountryField(text))),
        );
        expect(least / runs).toBeLessThan(50_000);
        return Math.max(least, 1) / runs;
      });
      expect(perRunMicros[3]! / perRunMicros[0]!).toBeLessThan(256);
    });
  });
});
