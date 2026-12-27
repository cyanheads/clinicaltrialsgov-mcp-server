/**
 * @fileoverview Tests for the search a plain `locationQuery` is sent as (#264,
 * #267, #270): every form tabled once here, through the modules that read and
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
  `(${[...others, last].join(' AND ')}) OR ${site(...others, `AREA[LocationCountry]"${last}"`)}`;

/** What a tool sends for a location: `toIndexedText` first, the passes over its answer last. */
const sent = (given: string) =>
  joinOperands(expandCoteDIvoire(withCountryField(toIndexedText(given))));

const US = '(United States OR "United States" OR AREA[LocationCountry]"United States")';
const USA = '(USA OR AREA[LocationCountry]"USA")';
const FRANCE = '(France OR AREA[LocationCountry]"France")';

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
    `(San Juan OR "San Juan") AND (Puerto Rico OR "Puerto Rico") AND ${US}`,
  ],
  ['London UK, Boston', `London AND (${either('UK')}) AND Boston`],
  ['France, United States', `France AND ${US}`],
  ['California, Texas, United States', `California AND Texas AND ${US}`],
  ['Boston, MA 02114, USA', `Boston AND MA 02114 AND ${USA}`],
  ['Boston, Seattle', textOrSite(['Boston'], 'Seattle')],
  [
    'Paris United States',
    'Paris United States OR "Paris United States" OR AREA[LocationCountry]"Paris United States"',
  ],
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
    ['PR China', 'China'],
    ['P. R. China', 'China'],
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
      ['London UK, Boston USA', `London AND (${either('UK')}) AND Boston AND ${USA}`],
      // A code is found in the country field alone.
      ['USA, FR', `${USA} AND (${either('FR')})`],
      ['San Juan, PR, USA', `(San Juan OR "San Juan") AND (${either('PR')}) AND ${USA}`],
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
      ['New York, NY', site('(New York OR "New York")', 'NY')],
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
      [
        'Orchard Road, Singapore',
        site('(Orchard Road OR "Orchard Road")', `(${either('Singapore')})`),
      ],
      ['Rochester, New York, United States', site('Rochester', '(New York OR "New York")', US)],
      ['USA, Seattle, Washington', site('Seattle', 'Washington', USA)],
      [
        'Strong Memorial Hospital, Rochester, New York',
        `${site('(Strong Memorial Hospital OR "Strong Memorial Hospital")', '(New York OR "New York")')} AND ${site('Rochester', '(New York OR "New York")')}`,
      ],
      [
        'NYU, New York, New York',
        `${site('NYU', '(New York OR "New York")')} AND ${site('(New York OR "New York")', '(New York OR "New York")')}`,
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
      ['near Boston, USA', site('(Boston OR "near Boston")', USA)],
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
      // Part of a name where neither side is a region.
      ['Boston and Seattle', either(phrased('Boston and Seattle'), 'Boston and Seattle')],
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
      ['Boston and Chicago USA', 'Boston, Chicago, USA'],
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
      ['New York, NY, OR Boston', `${site('(New York OR "New York")', 'NY')} OR Boston`],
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
      ['Portland OR USA', 'Portland'],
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
    it.each([
      ...LINE_BREAK_SHAPES,
      ['one entry of OR', (n: number) => 'OR '.repeat(n / 3)],
      ['entries of OR', (n: number) => 'OR,'.repeat(n / 3)],
      ['inverted tails', (n: number) => `a,${' of'.repeat(n / 3)}`],
      ['countries joined by and', (n: number) => 'USA and '.repeat(n / 8)],
      ['open parentheses', (n: number) => '('.repeat(n)],
      ['one-letter entries', (n: number) => 'a, '.repeat(n / 3)],
      ['initials', (n: number) => 'U. S. '.repeat(n / 6)],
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
