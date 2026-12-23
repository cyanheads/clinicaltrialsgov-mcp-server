/**
 * @fileoverview Tests for the reading of ClinicalTrials.gov query syntax.
 * @module tests/mcp-server/tools/utils/expression-syntax
 */

import { describe, expect, it } from 'vitest';
import {
  firstImpossibleDate,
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
});
