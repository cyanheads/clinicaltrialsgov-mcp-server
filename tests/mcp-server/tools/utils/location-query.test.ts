/**
 * @fileoverview Tests for the country-field search a plain `locationQuery` gains
 * (#264): every form tabled once here; the search and count suites prove the
 * wiring.
 * @module tests/mcp-server/tools/utils/location-query
 */

import { describe, expect, it } from 'vitest';
import { withCountryField } from '@/mcp-server/tools/utils/location-query.js';
import { toIndexedText } from '@/mcp-server/tools/utils/query-text.js';

/** `X OR AREA[LocationCountry]"X"`, the form that reaches a country by any name upstream resolves. */
const either = (text: string, country = text) => `${text} OR AREA[LocationCountry]"${country}"`;

/** A list as text, or its other places at a site in the country it names. */
const inCountry = (others: string[], name: string, country = name) =>
  `(${[...others, name].join(' AND ')}) OR ${site(others, country)}`;

const site = (places: string[], country: string) =>
  `SEARCH[Location](${[...places, `AREA[LocationCountry]"${country}"`].join(' AND ')})`;

describe('withCountryField', () => {
  it.each([
    'USA',
    'US',
    'usa',
    'UK',
    'U.K.',
    'U.S.A.',
    'Czech Republic',
    'Holland',
    "Cote d'Ivoire",
    'Ivory Coast',
    'The Netherlands',
    'FR',
    'CAN',
    'PR',
    'Trinidad & Tobago',
    // A name that is no country costs nothing: the added search matches no study.
    'Boston',
    'New York',
    'Georgia',
    'Mayo Clinic',
    // An organization whose name ends in country initials is not split at them.
    'Cancer Research UK',
    'Winston-Salem',
    "L'Aquila",
    '東京',
  ])('also searches the country field for %j', (place) => {
    expect(withCountryField(place)).toBe(either(place));
  });

  it('trims the text and accepts a separator with nothing beside it', () => {
    expect(withCountryField('  USA ')).toBe(either('USA'));
    expect(withCountryField('USA,')).toBe(either('USA'));
    expect(withCountryField(', USA')).toBe(either('USA'));
    expect(withCountryField('Boston, , USA')).toBe(inCountry(['Boston'], 'USA'));
  });

  // An operand with nothing to match on empties the whole AND.
  it('drops an entry that holds no letter or digit', () => {
    expect(withCountryField('Paris, -, France')).toBe(inCountry(['Paris'], 'France'));
    expect(withCountryField('., UK')).toBe(either('UK'));
    expect(withCountryField('Boston, *')).toBe(either('Boston'));
  });

  // Upstream reads a quoted phrase that a line break splits as never closed.
  it('searches the country field for a name written over two lines on one', () => {
    expect(withCountryField('New\nYork')).toBe(either('New\nYork', 'New York'));
    expect(withCountryField('Lyon, "Czech\r\n Republic"')).toBe(
      inCountry(['Lyon'], '"Czech\r\n Republic"', 'Czech Republic'),
    );
  });

  it.each([
    ['the USA', 'USA'],
    ['The United States', 'United States'],
    ['the U.K.', 'UK'],
    ['U.S.', 'US'],
    ['u.s.', 'us'],
    ['U.S', 'US'],
    ['U. S.', 'US'],
    ['UAE', 'United Arab Emirates'],
    ['U.A.E.', 'United Arab Emirates'],
    ['the UAE', 'United Arab Emirates'],
    // The other unresolved names are tabled in the place-names suite.
    ['PR China', 'China'],
    ['P. R. China', 'China'],
    ['S. Korea', 'South Korea'],
    ['N.Z.', 'NZ'],
    ['Turkiye', 'Turkey'],
    ['Türkiye', 'Turkey'],
    // The country field folds no accent, so a country loses its own there.
    ['México', 'Mexico'],
    ['PERÚ', 'PERU'],
    ['Viêt Nam', 'Viet Nam'],
  ])('searches the country field for %j as %j, which it resolves', (place, country) => {
    expect(withCountryField(place)).toBe(either(place, country));
  });

  it.each(['Montréal', 'São Paulo', 'Besançon'])(
    'keeps the accents of %j, which names no country, in both searches',
    (place) => {
      expect(withCountryField(place)).toBe(either(place));
    },
  );

  it.each([
    ['"USA"', 'USA'],
    ['"the USA"', 'USA'],
    ['"Korea, Republic of"', 'Korea, Republic of'],
    ['"United States of America"', 'United States of America'],
  ])('searches the country field for the quoted name %s', (phrase, country) => {
    expect(withCountryField(phrase)).toBe(either(phrase, country));
  });

  describe('a list of places', () => {
    it.each([
      ['Boston, USA', inCountry(['Boston'], 'USA')],
      ['Seattle, WA, USA', inCountry(['Seattle', 'WA'], 'USA')],
      ['New York, USA', inCountry(['New York'], 'USA')],
      ['Paris, FR', inCountry(['Paris'], 'FR')],
      ['Dubai, UAE', inCountry(['Dubai'], 'UAE', 'United Arab Emirates')],
      ['Monterrey, México', inCountry(['Monterrey'], 'México', 'Mexico')],
      ['Prague, Czech Republic', inCountry(['Prague'], 'Czech Republic')],
      ['Atlanta, Georgia, USA', inCountry(['Atlanta', 'Georgia'], 'USA')],
      ['Holland, Michigan, USA', inCountry(['Holland', 'Michigan'], 'USA')],
      ['Edinburgh, Scotland, UK', inCountry(['Edinburgh', 'Scotland'], 'UK')],
      ['Vancouver, BC, Canada', inCountry(['Vancouver', 'BC'], 'Canada')],
    ])(
      'reads the last place of %j as the country of the site the others name',
      (list, expected) => {
        expect(withCountryField(list)).toBe(expected);
      },
    );

    it.each([
      ['USA, Canada', `(${either('USA')}) AND (${either('Canada')})`],
      ['UK, USA', `(${either('UK')}) AND (${either('USA')})`],
      ['Czech Republic, Poland', `(${either('Czech Republic')}) AND (${either('Poland')})`],
      [
        'USA, Korea, Republic of',
        `(${either('USA')}) AND (${either('(Korea, Republic of)', 'Korea, Republic of')})`,
      ],
      // Names the runtime's own English list spells otherwise.
      ['USA, China', `(${either('USA')}) AND (${either('China')})`],
      ['UK, Turkey', `(${either('UK')}) AND (${either('Turkey')})`],
      [
        'USA, Bosnia and Herzegovina',
        `(${either('USA')}) AND (${either('Bosnia and Herzegovina')})`,
      ],
      // A name the registry itself uses needs no country search to be found.
      ['China, USA', `China AND (${either('USA')})`],
      ['Canada, USA', `Canada AND (${either('USA')})`],
      ['France, Germany, UK', `France AND Germany AND (${either('UK')})`],
      ['Georgia, USA', `Georgia AND (${either('USA')})`],
      ['Boston, USA, México', `Boston AND (${either('USA')}) AND (${either('México', 'Mexico')})`],
    ])('gives each country of %j a site of its own', (list, expected) => {
      expect(withCountryField(list)).toBe(expected);
    });

    it.each([
      ['USA, Boston', `(USA AND Boston) OR ${site(['Boston'], 'USA')}`],
      ['UK, Boston', `(UK AND Boston) OR ${site(['Boston'], 'UK')}`],
      ['USA, MA', `(USA AND MA) OR ${site(['MA'], 'USA')}`],
      ['USA, Boston, MA', `(USA AND Boston AND MA) OR ${site(['Boston', 'MA'], 'USA')}`],
    ])('reads the country that %j opens with as the country of the site', (list, expected) => {
      expect(withCountryField(list)).toBe(expected);
    });

    // Upstream matches nothing across a comma between two quoted phrases.
    it.each([
      ['"Boston", "United States"', inCountry(['"Boston"'], '"United States"', 'United States')],
      ['"Seattle", "WA"', '"Seattle" AND "WA"'],
      ['"Seattle", "WA", 98109', '"Seattle" AND "WA" AND 98109'],
    ])('joins the quoted places of %s with AND', (list, expected) => {
      expect(withCountryField(list)).toBe(expected);
    });

    it('leaves an earlier country name that is also a city to the text search', () => {
      expect(withCountryField('Holland, Michigan')).toBe(`Holland AND (${either('Michigan')})`);
      expect(withCountryField('Mexico, Missouri')).toBe(`Mexico AND (${either('Missouri')})`);
    });

    it.each([
      ['Boston USA', inCountry(['Boston'], 'USA')],
      ['boston usa', inCountry(['boston'], 'usa')],
      ['Boston U.S.A.', inCountry(['Boston'], 'U.S.A.')],
      ['Dubai UAE', inCountry(['Dubai'], 'UAE', 'United Arab Emirates')],
      ['Sarah Cannon Research Institute UK', inCountry(['Sarah Cannon Research Institute'], 'UK')],
      ['Boston, MA USA', inCountry(['Boston', 'MA'], 'USA')],
      ['Mayo Clinic, Rochester USA', inCountry(['Mayo Clinic', 'Rochester'], 'USA')],
      ['"New York" USA', inCountry(['"New York"'], 'USA')],
      ['London UK, Boston', `(London AND UK AND Boston) OR ${site(['London', 'Boston'], 'UK')}`],
      ['London UK, Boston USA', `London AND (${either('UK')}) AND Boston AND (${either('USA')})`],
    ])('reads the country initials ending %j as a place of their own', (list, expected) => {
      expect(withCountryField(list)).toBe(expected);
    });

    // Upstream refuses the parts sent twice for some names that hold digits.
    it.each([
      ['98109, USA', `98109 AND (${either('USA')})`],
      ['Boston, MA 02114, USA', `Boston AND MA 02114 AND (${either('USA')})`],
      [
        '1160.71.0186 Investigational Site, Baltimore',
        `1160.71.0186 Investigational Site AND (${either('Baltimore')})`,
      ],
      [
        'Comete U1075 Inserm Unicaen, Caen, France',
        `Comete U1075 Inserm Unicaen AND Caen AND (${either('France')})`,
      ],
      ['Research Site 12 UK', `Research Site 12 AND (${either('UK')})`],
    ])('sends the parts of %j, one of them holding a digit, once', (list, expected) => {
      expect(withCountryField(list)).toBe(expected);
    });

    it.each([
      ['Korea, Republic of', `(Korea, Republic of) OR AREA[LocationCountry]"Korea, Republic of"`],
      [
        'Iran, Islamic Republic of',
        `(Iran, Islamic Republic of) OR AREA[LocationCountry]"Iran, Islamic Republic of"`,
      ],
      [
        'Congo, The Democratic Republic of the',
        `(Congo, The Democratic Republic of the) OR AREA[LocationCountry]"Congo, The Democratic Republic of the"`,
      ],
      [
        'Taiwan, Province of China',
        `(Taiwan, Province of China) OR AREA[LocationCountry]"Taiwan, Province of China"`,
      ],
      ['Netherlands, The', `(Netherlands, The) OR AREA[LocationCountry]"Netherlands"`],
      [
        'Seoul, Korea, Republic of',
        inCountry(['Seoul'], '(Korea, Republic of)', 'Korea, Republic of'),
      ],
      [
        'Korea, Republic of, Japan',
        `((Korea, Republic of) OR AREA[LocationCountry]"Korea, Republic of") AND (${either('Japan')})`,
      ],
    ])('reads the inverted country name in %j as one place', (list, expected) => {
      expect(withCountryField(list)).toBe(expected);
    });
  });

  describe('OR as Oregon', () => {
    it.each([
      ['Portland, OR', 'Portland AND "OR"'],
      ['Portland OR', 'Portland AND "OR"'],
      ['Portland, OR, USA', inCountry(['Portland', '"OR"'], 'USA')],
      ['Portland OR, USA', inCountry(['Portland', '"OR"'], 'USA')],
      ['OR, USA', inCountry(['"OR"'], 'USA')],
      ['OR', '"OR"'],
      ['Portland, OR 97239', 'Portland AND "OR" AND 97239'],
      ['Portland OR 97239', 'Portland AND "OR" AND 97239'],
      ['Portland, OR, 97239', 'Portland AND "OR" AND 97239'],
      ['OR 97239', '"OR" AND 97239'],
      ['Portland, OR USA', inCountry(['Portland', '"OR"'], 'USA')],
      ['Portland, OR United States', inCountry(['Portland', '"OR"'], 'United States')],
      ['Portland OR 97239 USA', `Portland AND "OR" AND 97239 AND (${either('USA')})`],
      ['Portland, OR 97239-3098, USA', `Portland AND "OR" AND 97239-3098 AND (${either('USA')})`],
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
      'OR Boston',
      'Canada OR USA',
      // After a comma too, where what stands before it is no city.
      'Canada, OR United States',
      'Canada, OR, USA',
      'Canada, Mexico, OR the United States',
      'Toronto, Canada, OR USA',
      '"China", OR "United States"',
      'Turkey, OR USA',
      'UAE, OR US',
      'Trinidad and Tobago, OR USA',
      'Scotland, OR United States',
      'WA, OR, USA',
      'California, OR United States',
      'Texas, OR USA',
      'Ontario, OR, USA',
      'New South Wales, OR USA',
      'Republic of the Congo, OR United States',
      'Europe, OR United States',
      '98109, OR 97239',
      'Seattle, WA 98109, OR, 97239',
    ])('leaves %j, where OR joins two places, as written', (given) => {
      expect(withCountryField(given)).toBe(given);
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
    'Northern Ireland',
    'North Ireland',
    'West Bank',
    'the West Bank',
    'Bohemia',
    'Bohemia, NY',
    'Ramallah, The West Bank',
    '"the West Bank"',
    'Berlin, DE',
    'San Diego, CA',
    'Toronto, ON, CA',
    'Edinburgh, Scotland',
    '"CA"',
  ])('leaves %j, the name of part of a country, as written', (place) => {
    expect(withCountryField(place)).toBe(place);
  });

  it.each([
    // Digits: ZIP codes, street addresses, and NCT IDs, whose lookup by ID
    // ends when anything stands beside them.
    '98109',
    'NCT00000102',
    'NCT00000102, NCT00000103',
    'nct00000102 NCT00000103',
    // Query syntax.
    'AREA[LocationCountry]"Mexico"',
    'SEARCH[Location](Seattle AND AREA[LocationCountry]"United States")',
    'Boston AND USA',
    'USA OR Canada',
    'NOT USA',
    'ALL',
    'MISSING',
    '(USA)',
    'Boston (USA)',
    "(Côte d'Ivoire OR Côte d’Ivoire)",
    "Abidjan, (Côte d'Ivoire OR Côte d’Ivoire)",
    'USA]',
    'USA\\',
    '"USA\\""',
    // Malformed, for ClinicalTrials.gov to refuse.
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
  ])('leaves %j as written', (text) => {
    expect(withCountryField(text)).toBe(text);
  });

  it('leaves text longer than any place name and address as written', () => {
    const at = 'x'.repeat(250);
    expect(withCountryField(at)).toBe(either(at));
    expect(withCountryField(`${at}x`)).toBe(`${at}x`);
    const list = `${'Boston, '.repeat(40)}USA`;
    expect(withCountryField(list)).toBe(list);
  });

  // searchCriteria echoes the text as sent, so a caller who sends the echo back
  // must reach the same studies.
  it.each([
    'USA',
    'U.S.',
    '"USA"',
    'México',
    'Boston, USA',
    'Boston USA',
    'London UK, Boston',
    'USA, Canada',
    'USA, Boston',
    'Seoul, Korea, Republic of',
    'Portland, OR',
    'Portland, OR, USA',
    'OR',
  ])('sends its own answer for %j back unchanged', (given) => {
    const sent = withCountryField(given);
    expect(sent).not.toBe(given);
    expect(withCountryField(toIndexedText(sent))).toBe(sent);
  });
});
