/**
 * @fileoverview Tests for the reading of ClinicalTrials.gov query syntax.
 * @module tests/mcp-server/tools/utils/expression-syntax
 */

import { describe, expect, it } from 'vitest';
import {
  expandCoteDIvoire,
  firstBlankRangeSide,
  firstImpossibleDate,
  joinOperands,
  quoteOperatorWords,
  quoteSexAll,
} from '@/mcp-server/tools/utils/expression-syntax.js';
import { expectLinearGrowth, LINE_BREAK_SHAPES } from '../../../helpers/cpu-timing.js';

/** Shapes that make a scanner over query syntax reread its input. */
const SYNTAX_SHAPES: ReadonlyArray<[name: string, shape: (n: number) => string]> = [
  ...LINE_BREAK_SHAPES,
  ['unclosed parentheses', (n) => '('.repeat(n)],
  ['unclosed brackets', (n) => '['.repeat(n)],
  ['unclosed quotes and escapes', (n) => `"${'\\"'.repeat(n / 2)}`],
  ['repeated unclosed quotes', (n) => '"x'.repeat(n / 2)],
  ['trailing backslashes', (n) => '\\'.repeat(n)],
  ['one long word', (n) => 'A'.repeat(n)],
  ['one long run of spaces', (n) => `ALL${' '.repeat(n)}x`],
  ['field names with no value', (n) => 'AREA[Sex]'.repeat(n / 9)],
  ['nested groups under a field', (n) => `AREA[Sex]${'('.repeat(n / 2)}ALL${')'.repeat(n / 2)}`],
  ['operator words in a list', (n) => 'ALL,'.repeat(n / 4)],
  ['unclosed date ranges', (n) => 'RANGE['.repeat(n / 6)],
  ['closed date ranges', (n) => 'RANGE[2024-01-01, MAX] '.repeat(n / 23)],
  ['a long range bound', (n) => `RANGE[${'1'.repeat(n)}, MAX]`],
  ['a bound of spaces', (n) => `RANGE[${' '.repeat(n)}x, MAX]`],
  ['many comma-separated non-blank range bounds', (n) => `RANGE[${'a,'.repeat(n / 2)}a]`],
  ['unclosed blank range', (n) => `RANGE[${'a'.repeat(n)},`],
  ["repeated Côte d'Ivoire", (n) => "Côte d'Ivoire ".repeat(n / 14)],
  ["repeated quoted Côte d'Ivoire", (n) => '"Côte d\'Ivoire" '.repeat(n / 16)],
  ["Côte followed by spaces without d'Ivoire", (n) => `Côte${' '.repeat(n - 5)}x`],
  ["already paired Côte d'Ivoire", (n) => "(Côte d'Ivoire OR Côte d’Ivoire) ".repeat(n / 33)],
];

describe('quoteOperatorWords (#242)', () => {
  it.each([
    ['ALL(relapsed)', '"ALL"(relapsed)'],
    ['ALL,AML', '"ALL",AML'],
    ['AML,ALL', 'AML,"ALL"'],
    ['(ALL)OR(AML)', '("ALL")OR(AML)'],
    ['relapsed(ALL)', 'relapsed("ALL")'],
    ['((ALL)(relapsed))', '(("ALL")(relapsed))'],
    ['NOT(ALL)', 'NOT("ALL")'],
    ['(asthma)NOT(ALL)', '(asthma)NOT("ALL")'],
    ['AREA[Condition]ALL', 'AREA[Condition]"ALL"'],
    ['AREA[Condition](ALL)', 'AREA[Condition]("ALL")'],
    ['asthma,MISSING', 'asthma,"MISSING"'],
    ['MISSING(relapsed)', '"MISSING"(relapsed)'],
    ['asthma,RANGE', 'asthma,"RANGE"'],
    // A field ends at the comma after its value, and SEARCH[] names none.
    ['AREA[Condition]asthma,MISSING', 'AREA[Condition]asthma,"MISSING"'],
    ['AREA[LocationState]MISSING,ALL', 'AREA[LocationState]MISSING,"ALL"'],
    ['(AREA[LocationState]MISSING),MISSING', '(AREA[LocationState]MISSING),"MISSING"'],
    ['SEARCH[Location](MISSING)', 'SEARCH[Location]("MISSING")'],
  ])('quotes the word in place: %s', (term, expected) => {
    expect(quoteOperatorWords(term)).toBe(expected);
  });

  it.each(['TILT', 'AREA', 'SEARCH', 'DISTANCE', 'EXPANSION', 'EXPAND', 'COVERAGE', 'COVER'])(
    'quotes %s, which takes a bracket it does not have',
    (word) => {
      expect(quoteOperatorWords(`asthma,${word}`)).toBe(`asthma,"${word}"`);
      expect(quoteOperatorWords(`${word}(relapsed)`)).toBe(`"${word}"(relapsed)`);
    },
  );

  it.each([
    // A test for a field that files no value, directly or in the field's group.
    'AREA[LocationState]MISSING',
    'AREA[LocationState](MISSING)',
    'AREA[LocationState]((MISSING))',
    'AREA[LocationState]COVERAGE[FullMatch]MISSING',
    'AREA[LocationState]NOT(MISSING)',
    'SEARCH[Location](AREA[LocationState]MISSING)',
    // Words that join operands.
    'asthma,OR,copd',
    'asthma,AND,copd',
    'asthma,OR',
    'AND(relapsed)',
    // An operator with its argument, and what the argument holds.
    'AREA[StartDate]RANGE[MIN,MAX]',
    'TILT[StudyFirstPostDate]melanoma',
    'AREA[ALL]x',
    '(asthma)OR(ALL[x])',
    // Not the word on its own.
    'B-ALL',
    'ALL/LBL',
    '\\ALL',
    'all(relapsed)',
    'Missing,asthma',
    'asthma,MIN',
  ])('leaves %s as written', (term) => {
    expect(quoteOperatorWords(term)).toBe(term);
  });
});

describe('quoteSexAll (#242)', () => {
  // Bare, each matched all 617,293 studies; quoted, the 531,370 that file ALL.
  it.each([
    ['AREA[Sex]ALL', 'AREA[Sex]"ALL"'],
    ['AREA[Sex] ALL', 'AREA[Sex] "ALL"'],
    ['AREA[ Sex ]ALL', 'AREA[ Sex ]"ALL"'],
    ['AREA [Sex]ALL', 'AREA [Sex]"ALL"'],
    ['AREA[sex]ALL', 'AREA[sex]"ALL"'],
    ['AREA[Gender]ALL', 'AREA[Gender]"ALL"'],
    [
      'AREA[protocolSection.eligibilityModule.sex]ALL',
      'AREA[protocolSection.eligibilityModule.sex]"ALL"',
    ],
    ['AREA[Sex](ALL OR FEMALE)', 'AREA[Sex]("ALL" OR FEMALE)'],
    ['AREA[Sex](FEMALE OR (ALL))', 'AREA[Sex](FEMALE OR ("ALL"))'],
    ['AREA[Sex]("FEMALE" OR ALL)', 'AREA[Sex]("FEMALE" OR "ALL")'],
    ['AREA[Sex](AREA[Condition]asthma OR ALL)', 'AREA[Sex](AREA[Condition]asthma OR "ALL")'],
    ['AREA[Sex]NOT ALL', 'AREA[Sex]NOT "ALL"'],
    ['AREA[Sex]COVERAGE[FullMatch]ALL', 'AREA[Sex]COVERAGE[FullMatch]"ALL"'],
    ['AREA[Sex]TILT[StudyFirstPostDate](ALL)', 'AREA[Sex]TILT[StudyFirstPostDate]("ALL")'],
    ['asthma AND (AREA[Sex]ALL OR AREA[Sex]MALE)', 'asthma AND (AREA[Sex]"ALL" OR AREA[Sex]MALE)'],
  ])('quotes ALL as a value of the sex field: %s', (expression, expected) => {
    expect(quoteSexAll(expression)).toBe(expected);
    expect(quoteSexAll(expected)).toBe(expected);
  });

  it.each([
    'ALL',
    'ALL AND AREA[Sex]FEMALE',
    'AREA[Condition]ALL',
    // Past the field's value, ALL is a term of its own.
    'AREA[Sex]FEMALE ALL',
    'AREA[Sex]FEMALE,ALL',
    'AREA[Sex]FEMALE AND ALL',
    '(AREA[Sex]FEMALE) ALL',
    'AREA[Sex]"FEMALE" ALL',
    'AREA[Sex](AREA[Condition]ALL)',
    '"AREA[Sex]ALL"',
    'AREA[Sex]"ALL OF THEM"',
    'AREA[Sex]all',
    'AREA[Sex]ALLERGY',
    'AREA[SexDescription]ALL',
  ])('sends %s as written', (expression) => {
    expect(quoteSexAll(expression)).toBe(expression);
  });
});

describe('expandCoteDIvoire (#258)', () => {
  it.each([
    ["Côte d'Ivoire", "(Côte d'Ivoire OR Côte d’Ivoire)"],
    ["côte d'ivoire", "(côte d'ivoire OR côte d’ivoire)"],
    ["CÔTE D'IVOIRE", "(CÔTE D'IVOIRE OR CÔTE D’IVOIRE)"],
    ["Côte  d'Ivoire", "(Côte  d'Ivoire OR Côte  d’Ivoire)"],
    ['"Côte d\'Ivoire"', '("Côte d\'Ivoire" OR "Côte d’Ivoire")'],
    ['"côte d\'ivoire"', '("côte d\'ivoire" OR "côte d’ivoire")'],
    ["Côte d'Ivoire AND malaria", "(Côte d'Ivoire OR Côte d’Ivoire) AND malaria"],
    ["malaria AND Côte d'Ivoire", "malaria AND (Côte d'Ivoire OR Côte d’Ivoire)"],
    ["NOT Côte d'Ivoire", "NOT (Côte d'Ivoire OR Côte d’Ivoire)"],
    ["Côte d'Ivoire OR Ghana", "(Côte d'Ivoire OR Côte d’Ivoire) OR Ghana"],
    ["Côte d'Ivoire, malaria", "(Côte d'Ivoire OR Côte d’Ivoire), malaria"],
    ["SEARCH[Location](Côte d'Ivoire)", "SEARCH[Location]((Côte d'Ivoire OR Côte d’Ivoire))"],
    [
      'AREA[LocationCountry]"Ghana" OR Côte d\'Ivoire',
      'AREA[LocationCountry]"Ghana" OR (Côte d\'Ivoire OR Côte d’Ivoire)',
    ],
    [
      "AREA[LocationCountry]Ghana Côte d'Ivoire",
      "AREA[LocationCountry]Ghana (Côte d'Ivoire OR Côte d’Ivoire)",
    ],
    ['AREA[Condition]"Côte d\'Ivoire"', 'AREA[Condition]("Côte d\'Ivoire" OR "Côte d’Ivoire")'],
    [
      "Côte d'Ivoire AND (Côte d'Ivoire OR Côte d’Ivoire)",
      "(Côte d'Ivoire OR Côte d’Ivoire) AND (Côte d'Ivoire OR Côte d’Ivoire)",
    ],
  ])('expands %s idempotently', (expression, expected) => {
    expect(expandCoteDIvoire(expression)).toBe(expected);
    expect(expandCoteDIvoire(expected)).toBe(expected);
  });

  it.each([
    // Longer quoted phrases and unclosed quotes stay untouched.
    '"Centre Suisse en Côte d\'Ivoire"',
    '"Côte d\'Ivoire trial"',
    '"Côte d\'Ivoire',
    // Inside brackets.
    "AREA[Côte d'Ivoire]x",
    "RANGE[Côte d'Ivoire, MAX]",
    // Inside AREA[LocationCountry] (quoted, unquoted, grouped, case-insensitive, aliases).
    'AREA[LocationCountry]"Côte d\'Ivoire"',
    "AREA[LocationCountry]Côte d'Ivoire",
    "AREA[LocationCountry](Côte d'Ivoire)",
    'AREA[LocationCountry]("Côte d\'Ivoire")',
    'AREA[LocationCountry]("Ghana" OR "Côte d\'Ivoire")',
    'AREA[locationcountry]"Côte d\'Ivoire"',
    'AREA[ LocationCountry ]"Côte d\'Ivoire"',
    'AREA[LocationCountry]NOT "Côte d\'Ivoire"',
    'AREA[LocationCountry]COVERAGE[FullMatch]"Côte d\'Ivoire"',
    'AREA[Country]"Côte d\'Ivoire"',
    'AREA[LOCATION-COUNTRY]"Côte d\'Ivoire"',
    'AREA[protocolSection.contactsLocationsModule.locations.country]"Côte d\'Ivoire"',
    // Already paired in either order (strict idempotence).
    "(Côte d'Ivoire OR Côte d’Ivoire)",
    '("Côte d\'Ivoire" OR "Côte d’Ivoire")',
    "(Côte d’Ivoire OR Côte d'Ivoire)",
    '("Côte d’Ivoire" OR "Côte d\'Ivoire")',
    "Côte d'Ivoire OR Côte d’Ivoire",
    '"Côte d\'Ivoire" OR "Côte d’Ivoire"',
    // Delimiters, suffix, operator bracket, unaccented, and other apostrophe terms (#243).
    "Côte, d'Ivoire",
    "(Côte) d'Ivoire",
    "Côte d'Ivoire's",
    "Côte d'Ivoire[x]",
    "Cote d'Ivoire",
    "L'Aquila",
    "Crohn's disease",
    "Alzheimer's disease",
    "Children's Oncology Group",
    "St. Jude Children's Research Hospital",
  ])('leaves %s untouched', (expression) => {
    expect(expandCoteDIvoire(expression)).toBe(expression);
  });

  it.each([
    [
      'bare pair straightened by toIndexedText',
      "(Côte d'Ivoire OR Côte d'Ivoire)",
      "(Côte d'Ivoire OR Côte d’Ivoire)",
    ],
    [
      'quoted pair straightened by toIndexedText',
      '("Côte d\'Ivoire" OR "Côte d\'Ivoire")',
      '("Côte d\'Ivoire" OR "Côte d’Ivoire")',
    ],
    [
      'unparenthesized pair straightened by toIndexedText',
      "Côte d'Ivoire OR Côte d'Ivoire",
      "Côte d'Ivoire OR Côte d’Ivoire",
    ],
    [
      'mixed bare and quoted pair straightened by toIndexedText',
      'Côte d\'Ivoire OR "Côte d\'Ivoire"',
      'Côte d\'Ivoire OR "Côte d’Ivoire"',
    ],
    [
      'three straight copies do not re-wrap the trailing arm',
      "Côte d'Ivoire OR Côte d'Ivoire OR Côte d'Ivoire",
      "Côte d'Ivoire OR Côte d’Ivoire OR Côte d'Ivoire",
    ],
  ])('normalizes an already-paired %s without double-wrapping', (_label, expression, expected) => {
    expect(expandCoteDIvoire(expression)).toBe(expected);
    expect(expandCoteDIvoire(expected)).toBe(expected);
  });
});

/**
 * The pairs that name real terms were counted live on 2026-12-27: the text on the
 * left finds nothing or a wrong count.
 */
describe('joinOperands (#265)', () => {
  it.each([
    // Between two operands: phrases, groups, and operators with their brackets.
    ['"diabetes", "obesity"', '"diabetes" AND "obesity"'],
    ['"diabetes","obesity"', '"diabetes" AND "obesity"'],
    ['"diabetes" \t,\n "obesity"', '"diabetes" AND "obesity"'],
    ['(aspirin), (warfarin)', '(aspirin) AND (warfarin)'],
    ['"diabetes", (obesity)', '"diabetes" AND (obesity)'],
    ['(diabetes), "obesity"', '(diabetes) AND "obesity"'],
    ['HER2(positive), "breast cancer"', 'HER2(positive) AND "breast cancer"'],
    ['"diabetes", "obesity", "asthma"', '"diabetes" AND "obesity" AND "asthma"'],
    ['diabetes, "obesity", "asthma"', 'diabetes, "obesity" AND "asthma"'],
    ['"diabetes", "obesity" OR "asthma"', '"diabetes" AND "obesity" OR "asthma"'],
    ['"a, b", "c"', '"a, b" AND "c"'],
    ['"a \\", b", "c"', '"a \\", b" AND "c"'],
    [
      'AREA[EnrollmentCount]RANGE[100, 1000], AREA[StudyType]INTERVENTIONAL',
      'AREA[EnrollmentCount]RANGE[100, 1000] AND AREA[StudyType]INTERVENTIONAL',
    ],
    [
      'AREA[LocationGeoPoint]DISTANCE[47.6,-122.3,50mi], AREA[StudyType]INTERVENTIONAL',
      'AREA[LocationGeoPoint]DISTANCE[47.6,-122.3,50mi] AND AREA[StudyType]INTERVENTIONAL',
    ],
    ['"diabetes", EXPANSION [None]"obesity"', '"diabetes" AND EXPANSION [None]"obesity"'],
    ['AREA[Phase]MISSING, "obesity"', 'AREA[Phase]MISSING AND "obesity"'],
    ['"diabetes", ALL patients', '"diabetes" AND ALL patients'],
    // Inside groups, at any depth.
    ['AREA[Condition]("diabetes", "obesity")', 'AREA[Condition]("diabetes" AND "obesity")'],
    [
      'SEARCH[Location](AREA[LocationCity]"Paris", AREA[LocationCountry]"France"), "x"',
      'SEARCH[Location](AREA[LocationCity]"Paris" AND AREA[LocationCountry]"France") AND "x"',
    ],
    ['(("a", "b"), ("c", ("d", "e")))', '(("a" AND "b") AND ("c" AND ("d" AND "e")))'],
    // Commas in a row are one.
    ['"diabetes",, "obesity"', '"diabetes" AND "obesity"'],
    ['"diabetes" , , , "obesity"', '"diabetes" AND "obesity"'],
    // NOT opens an operand.
    ['"diabetes", NOT "obesity"', '"diabetes" AND NOT "obesity"'],
    ['NOT "diabetes", "obesity"', 'NOT "diabetes" AND "obesity"'],
    // Beside a joining word, where an operand follows or comes before.
    ['"diabetes", OR "obesity"', '"diabetes" OR "obesity"'],
    ['"diabetes" OR, "obesity"', '"diabetes" OR "obesity"'],
    ['"diabetes", AND, "obesity"', '"diabetes" AND "obesity"'],
    ['(diabetes),OR,(obesity)', '(diabetes) OR (obesity)'],
    ['"diabetes" NOT, "obesity"', '"diabetes" NOT "obesity"'],
    ['"diabetes" AND, NOT "obesity"', '"diabetes" AND NOT "obesity"'],
    // Just inside a parenthesis, and at an end of the text.
    ['("diabetes",) AND "obesity"', '("diabetes") AND "obesity"'],
    ['( , "diabetes" ,, ) AND "obesity"', '("diabetes") AND "obesity"'],
    ['(, NOT "diabetes")', '(NOT "diabetes")'],
    ['"diabetes",', '"diabetes"'],
    [' ,"diabetes" , ', '"diabetes"'],
    [', NOT "diabetes"', 'NOT "diabetes"'],
  ])('%j is sent as %j', (expression, expected) => {
    expect(joinOperands(expression)).toBe(expected);
    expect(joinOperands(expected)).toBe(expected);
  });

  it.each([
    // A bare word on either side: upstream passes over the comma.
    'diabetes, obesity',
    '"diabetes", obesity',
    'diabetes, "obesity"',
    '"diabetes", obesity, "asthma"',
    '"diabetes", , obesity',
    'diabetes,',
    ', diabetes',
    '(diabetes, obesity)',
    'diabetes, OR "obesity"',
    'AREA[Phase]PHASE2, AREA[StudyType]INTERVENTIONAL',
    'NCT00000102, NCT00000103,',
    '"diabetes", and "obesity"',
    // Inside quotes, brackets, and an escape.
    '"diabetes, type 2"',
    'AREA[EnrollmentCount]RANGE[100, 1000]',
    'AREA[LocationGeoPoint]DISTANCE[47.6,-122.3,50mi]',
    '"diabetes" \\, "obesity"',
    // After an operator still waiting for its value.
    'AREA[Condition], "diabetes"',
    'EXPANSION[None], "obesity"',
    'SEARCH[Location], (Boston)',
    // With an operand on neither side, where upstream refuses the text without it.
    ',',
    ' , ,, ',
    '(,)',
    '"diabetes" OR,',
    ', OR "diabetes"',
    '("diabetes" OR,)',
    '"diabetes" OR, OR "obesity"',
    'NOT, NOT "obesity"',
    // Upstream refuses each of these, and says why about the text as written.
    '"diabetes", "obesity',
    '"diabetes", AREA[Condition',
    '"diabetes", foo[x]',
    '"diabetes", ]',
    // Other separators.
    '"diabetes"; "obesity"',
    '"diabetes" | "obesity"',
    '"diabetes" / "obesity"',
    '"diabetes" & "obesity"',
    '"diabetes"， "obesity"',
    '"diabetes", & "obesity"',
    // No comma at all.
    '',
    '"diabetes"  "obesity"',
  ])('%j is sent as written', (expression) => {
    expect(joinOperands(expression)).toBe(expression);
  });
});

describe('firstImpossibleDate (#246)', () => {
  it.each([
    ['AREA[StartDate]RANGE[15/01/2024, MAX]', '15/01/2024'],
    ['AREA[StartDate]RANGE[13/2024, MAX]', '13/2024'],
    ['AREA[StartDate]RANGE[2024-13-01, MAX]', '2024-13-01'],
    ['AREA[StartDate]RANGE[2024-13, MAX]', '2024-13'],
    ['AREA[StartDate]RANGE[2024-02-30, MAX]', '2024-02-30'],
    ['AREA[StartDate]RANGE[02/30/2024, MAX]', '02/30/2024'],
    ['AREA[StartDate]RANGE[2023-02-29, MAX]', '2023-02-29'],
    ['AREA[StartDate]RANGE[1900-02-29, MAX]', '1900-02-29'],
    ['AREA[StartDate]RANGE[2024-4-31, MAX]', '2024-4-31'],
    ['AREA[StartDate]RANGE[2024-00-32, MAX]', '2024-00-32'],
    ['AREA[StartDate]RANGE[MIN, 2024-01-32]', '2024-01-32'],
    ['AREA[StartDate]RANGE[MIN, 31/12/2024]', '31/12/2024'],
    ['AREA[StartDate]RANGE[MIN, 2024-13]', '2024-13'],
    ['AREA[StartDate]RANGE[15/01/2024,31/12/2024]', '15/01/2024'],
    ['AREA[StartDate]RANGE[ 2024-13-01 ,MAX ]', '2024-13-01'],
    ['AREA[StartDate] RANGE [2024-13-01, MAX]', '2024-13-01'],
    [
      'asthma AND (AREA[StartDate]RANGE[2024-01-01, MAX] OR AREA[CompletionDate]RANGE[2024-02-31, MAX])',
      '2024-02-31',
    ],
  ])('names the bound of %s', (expression, bound) => {
    expect(firstImpossibleDate(expression)).toBe(bound);
  });

  it.each([
    'AREA[StartDate]RANGE[2024-02-29, MAX]',
    'AREA[StartDate]RANGE[2000-02-29, MAX]',
    'AREA[StartDate]RANGE[02/2024, MAX]',
    'AREA[StartDate]RANGE[2024-1-5, MAX]',
    'AREA[StartDate]RANGE[12/31/2024, MAX]',
    'AREA[StartDate]RANGE[2024, MAX]',
    // ClinicalTrials.gov reads a long day in an upper bound as the month's last.
    'AREA[StartDate]RANGE[2024-04-01, 2024-04-31]',
    'AREA[StartDate]RANGE[MIN, 2024-02-30]',
    // And 00 as the whole month or year.
    'AREA[StartDate]RANGE[2024-00-00, MAX]',
    'AREA[StartDate]RANGE[01/00/2024, 00/2024]',
    'AREA[StartDate]RANGE[2024-00-31, MAX]',
    'AREA[EnrollmentCount]RANGE[2024, 2025]',
    'AREA[EnrollmentCount]RANGE[1, 99999]',
    'AREA[MinimumAge]RANGE[18 years, MAX]',
    '"RANGE[15/01/2024, MAX]"',
    'asthma "AREA[StartDate]RANGE[2024-13-01, MAX]" copd',
    // Refused by ClinicalTrials.gov under its own message.
    'AREA[StartDate]range[2024-13-01, MAX]',
    'AREA[StartDate]RANGE["2024-13-01", MAX]',
    'AREA[StartDate]RANGE[13/45/24, MAX]',
    'AREA[StartDate]DISTANCE[2024-13-01, MAX]',
    'AREA[StartDate]2024-13-01',
    'AREA[StartDate]RANGE[]',
  ])('finds none in %s', (expression) => {
    expect(firstImpossibleDate(expression)).toBeUndefined();
  });
});

describe('firstBlankRangeSide (#261)', () => {
  it.each([
    ['AREA[StartDate]RANGE[2015-01-01,]', 'RANGE[2015-01-01,]'],
    ['AREA[StartDate]RANGE[,2015-01-01]', 'RANGE[,2015-01-01]'],
    ['AREA[StartDate]RANGE[,]', 'RANGE[,]'],
    ['AREA[StartDate]RANGE[ , ]', 'RANGE[ , ]'],
    ['AREA[MaximumAge]RANGE[,18 years]', 'RANGE[,18 years]'],
    ['AREA[MaximumAge]RANGE[18 years,]', 'RANGE[18 years,]'],
    ['AREA[EnrollmentCount]RANGE[100,]', 'RANGE[100,]'],
    ['AREA[EnrollmentCount]RANGE[,100]', 'RANGE[,100]'],
    ['AREA[StartDate]RANGE[2015-01-01, , 2020]', 'RANGE[2015-01-01, , 2020]'],
    ['AREA[StartDate] RANGE [2015-01-01,]', 'RANGE[2015-01-01,]'],
    ['AREA[StartDate]RANGE[2015-01-01,\t\n ]', 'RANGE[2015-01-01,\t\n ]'],
    [
      'asthma AND (AREA[StartDate]RANGE[2015-01-01, MAX] OR AREA[EnrollmentCount]RANGE[100,])',
      'RANGE[100,]',
    ],
  ])('names the blank RANGE[] of %s', (expression, expected) => {
    expect(firstBlankRangeSide(expression)).toBe(expected);
  });

  it.each([
    // Valid ranges (dates, ages, counts, single-digit dates, whitespace around bounds).
    'AREA[StartDate]RANGE[2015-01-01, MAX]',
    'AREA[StartDate]RANGE[MIN, 2015-01-01]',
    'AREA[StartDate]RANGE[2024-1-5, MAX]',
    'AREA[MinimumAge]RANGE[0 years, 18 years]',
    'AREA[EnrollmentCount]RANGE[100, 1000]',
    'AREA[StartDate]RANGE[ 2015-01-01 , MAX ]',
    'AREA[StartDate]RANGE[2015-01-01, 2020-01-01, 2021-01-01]',
    // Quoted literal text is not an operator expression.
    '"RANGE[2015-01-01,]"',
    'asthma "AREA[StartDate]RANGE[,2015-01-01]" copd',
    // Unclosed bracket stays for upstream's missing-']' syntax error.
    'AREA[StartDate]RANGE[2015-01-01,',
    'AREA[StartDate]RANGE[,2015-01-01',
    'AREA[StartDate]RANGE[,',
    // No comma, lowercase operator, or different operator.
    'AREA[StartDate]RANGE[]',
    'AREA[StartDate]RANGE[2015-01-01]',
    'AREA[StartDate]range[2015-01-01,]',
    'AREA[LocationGeoPoint]DISTANCE[47.6,-122.3,]',
    'AREA[StartDate]2015-01-01',
  ])('finds none in %s', (expression) => {
    expect(firstBlankRangeSide(expression)).toBeUndefined();
  });
});

describe('reading query syntax stays linear', { timeout: 0 }, () => {
  it.each(SYNTAX_SHAPES)('quoteOperatorWords: %s', (_name, shape) => {
    expectLinearGrowth(quoteOperatorWords, shape);
  });

  it.each(SYNTAX_SHAPES)('quoteSexAll: %s', (_name, shape) => {
    expectLinearGrowth(quoteSexAll, shape);
  });

  it.each(SYNTAX_SHAPES)('firstImpossibleDate: %s', (_name, shape) => {
    expectLinearGrowth(firstImpossibleDate, shape);
  });

  it.each(SYNTAX_SHAPES)('firstBlankRangeSide: %s', (_name, shape) => {
    expectLinearGrowth(firstBlankRangeSide, shape);
  });

  it.each(SYNTAX_SHAPES)('expandCoteDIvoire: %s', (_name, shape) => {
    expectLinearGrowth(expandCoteDIvoire, shape);
  });

  // The first comma keeps every shape past the early return.
  it.each([
    ...SYNTAX_SHAPES.map(([name, shape]) => [name, (n: number) => `"a",${shape(n - 4)}`] as const),
    ['commas between phrases', (n: number) => '"a",'.repeat(n / 4)] as const,
    ['commas between groups', (n: number) => '(a),'.repeat(n / 4)] as const,
    ['one run of commas', (n: number) => `"a"${','.repeat(n - 6)}"b"`] as const,
    ['one run of commas before a word', (n: number) => `"a"${','.repeat(n - 4)}b`] as const,
    ['spaces before a comma', (n: number) => `"a"${' '.repeat(n - 7)},"b"`] as const,
    ['spaces before each comma', (n: number) => `"a"${' '.repeat(12)},`.repeat(n / 16)] as const,
    ['spaces between commas', (n: number) => `"a"${' ,'.repeat(n / 2 - 3)}"b"`] as const,
    ['commas beside words, then a phrase', (n: number) => `${'a, '.repeat(n / 3)}"b","c"`] as const,
    ['nested groups', (n: number) => `${'("a",'.repeat(n / 6)}"b"${')'.repeat(n / 6)}`] as const,
  ])('joinOperands: %s', (_name, shape) => {
    expectLinearGrowth(joinOperands, shape);
  });
});
