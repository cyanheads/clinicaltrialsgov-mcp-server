/**
 * @fileoverview Tests for query helper utilities.
 * @module tests/query-helpers
 */

import { describe, expect, it } from 'vitest';
import {
  blankValueMessage,
  buildAdvancedFilter,
  firstBlankListParam,
  firstInvalidPhase,
  invalidPhaseRejection,
  normalizePhaseFilter,
  normalizeStatusFilter,
  omitEmptyStrings,
  PHASE_VALUES,
  queryTermContent,
  quoteLocationLiteral,
  quoteLocationPart,
  quoteQueryTerm,
  splitListEntries,
  toArray,
} from '@/mcp-server/tools/utils/query-helpers.js';
import { expectLinearGrowth, LINE_BREAK_SHAPES } from '../../../helpers/cpu-timing.js';

describe('splitListEntries (#152)', () => {
  it('returns undefined when the list is omitted', () => {
    expect(splitListEntries(undefined)).toBeUndefined();
  });

  it.each([
    [['NCTId,BriefTitle'], ['NCTId', 'BriefTitle']],
    [['NCTId|BriefTitle'], ['NCTId', 'BriefTitle']],
    [['NCTId, BriefTitle'], ['NCTId', 'BriefTitle']],
    [[' NCTId | BriefTitle ,OverallStatus'], ['NCTId', 'BriefTitle', 'OverallStatus']],
    [['NCTId,'], ['NCTId']],
    [
      ['NCTId', 'BriefTitle'],
      ['NCTId', 'BriefTitle'],
    ],
    [
      ['NCTId,BriefTitle', 'Phase'],
      ['NCTId', 'BriefTitle', 'Phase'],
    ],
  ])('splits %j into %j', (input, output) => {
    expect(splitListEntries(input)).toEqual(output);
  });

  it('keeps an entry that splits to nothing as a blank the blank-value check catches', () => {
    expect(splitListEntries([','])).toEqual(['']);
    expect(splitListEntries(['NCTId', ''])).toEqual(['NCTId', '']);
    expect(splitListEntries(['NCTId', ' | '])).toEqual(['NCTId', '']);
    expect(splitListEntries([])).toEqual([]);
    for (const list of [[','], ['NCTId', ''], []]) {
      expect(firstBlankListParam({ fields: splitListEntries(list) })).toBe('fields');
    }
  });

  it('drops repeated names, keeping the first occurrence in order', () => {
    expect(splitListEntries(['NCTId,BriefTitle,NCTId', 'BriefTitle|Phase'])).toEqual([
      'NCTId',
      'BriefTitle',
      'Phase',
    ]);
    expect(splitListEntries(['NCTId,'.repeat(1000)])).toEqual(['NCTId']);
  });

  it('treats a piece of only invisible format characters as empty', () => {
    expect(splitListEntries(['​'])).toEqual(['']);
    expect(splitListEntries(['NCTId,​', '⁠ | ‍'])).toEqual(['NCTId', '']);
    expect(firstBlankListParam({ fields: splitListEntries(['​']) })).toBe('fields');
  });
});

describe('normalizePhaseFilter (#144)', () => {
  it('returns undefined when the filter is omitted', () => {
    expect(normalizePhaseFilter(undefined)).toBeUndefined();
  });

  it.each([
    ['phase3', 'PHASE3'],
    [' Phase3 ', 'PHASE3'],
    ['Phase 3', 'PHASE3'],
    ['phase-3', 'PHASE3'],
    ['"PHASE3"', 'PHASE3'],
    ["'PHASE3'", 'PHASE3'],
    ['na', 'NA'],
    ['Not Applicable', 'NA'],
    ['not_applicable', 'NA'],
    ['early_phase1', 'EARLY_PHASE1'],
    ['Early Phase 1', 'EARLY_PHASE1'],
    ['EARLY PHASE1', 'EARLY_PHASE1'],
    ['phase\t4', 'PHASE4'],
  ])('resolves %j to %s', (raw, canonical) => {
    expect(normalizePhaseFilter(raw)).toEqual([canonical]);
  });

  it('leaves every canonical value unchanged', () => {
    expect(normalizePhaseFilter([...PHASE_VALUES])).toEqual([...PHASE_VALUES]);
  });

  it('splits delimiter-joined and stringified lists before resolving', () => {
    expect(normalizePhaseFilter('PHASE2,PHASE3')).toEqual(['PHASE2', 'PHASE3']);
    expect(normalizePhaseFilter('phase 2 | Phase 3')).toEqual(['PHASE2', 'PHASE3']);
    expect(normalizePhaseFilter('["phase1","Phase 2"]')).toEqual(['PHASE1', 'PHASE2']);
    expect(normalizePhaseFilter(['Not Applicable', 'early phase 1,phase1'])).toEqual([
      'NA',
      'EARLY_PHASE1',
      'PHASE1',
    ]);
  });

  it('returns an entry naming no phase as written (trimmed), never as a different phase', () => {
    expect(normalizePhaseFilter(' PHASE3 OR AREA[StudyType]OBSERVATIONAL ')).toEqual([
      'PHASE3 OR AREA[StudyType]OBSERVATIONAL',
    ]);
    expect(normalizePhaseFilter(['PHASE5', '3', 'PHASE1/PHASE2', '(PHASE3)'])).toEqual([
      'PHASE5',
      '3',
      'PHASE1/PHASE2',
      '(PHASE3)',
    ]);
  });

  it('reduces a blank entry, or one that splits to nothing, to an empty string', () => {
    expect(normalizePhaseFilter(',')).toEqual(['']);
    expect(normalizePhaseFilter(['PHASE3', ' '])).toEqual(['PHASE3', '']);
    expect(normalizePhaseFilter([])).toEqual([]);
  });

  it('reduces an entry of only quotes, whitespace, and format characters to an empty string', () => {
    for (const blank of ['""', '" "', "''", '​', '"​"', ' ⁠ , "" ']) {
      expect(normalizePhaseFilter(blank)).toEqual(['']);
    }
    expect(normalizePhaseFilter(['PHASE3', '""'])).toEqual(['PHASE3', '']);
    expect(normalizePhaseFilter('PHASE3,""')).toEqual(['PHASE3']);
  });

  it('returns the whole entry a non-phase piece came from, not the split fragment', () => {
    expect(normalizePhaseFilter('RANGE[PHASE1,PHASE3]')).toEqual([
      'RANGE[PHASE1,PHASE3]',
      'RANGE[PHASE1,PHASE3]',
    ]);
    expect(normalizePhaseFilter(['PHASE2', ' phase3|PHASE5 '])).toEqual([
      'PHASE2',
      'PHASE3',
      'phase3|PHASE5',
    ]);
    expect(firstInvalidPhase(normalizePhaseFilter('RANGE[PHASE1,PHASE3]'))).toBe(
      'RANGE[PHASE1,PHASE3]',
    );
  });

  describe('stays linear on caller-sized text', { timeout: 0 }, () => {
    it.each([
      ...LINE_BREAK_SHAPES,
      [
        'an entry of many pieces',
        (n: number) =>
          ' '.repeat(n / 2) + Array.from({ length: n / 12 }, (_, i) => `a${i}`).join(','),
      ],
    ] as const)('%s', (_name, shape) => {
      expectLinearGrowth(normalizePhaseFilter, shape);
    });
  });
});

describe('firstInvalidPhase (#144)', () => {
  it('names the first entry that is not a canonical phase', () => {
    expect(firstInvalidPhase(['PHASE3', 'PHASE2 OR PHASE3', 'PHASE5'])).toBe('PHASE2 OR PHASE3');
  });

  it('passes an omitted filter and an all-canonical list', () => {
    expect(firstInvalidPhase(undefined)).toBeUndefined();
    expect(firstInvalidPhase([...PHASE_VALUES])).toBeUndefined();
  });
});

describe('invalidPhaseRejection (#144)', () => {
  it('names the value, the six phases, the list form, and advancedFilter', () => {
    const { message, hint } = invalidPhaseRejection('PHASE2 OR PHASE3');
    expect(message).toBe(
      "Invalid value for `phaseFilter`: 'PHASE2 OR PHASE3' is not a trial phase. Each phaseFilter entry must be one of NA, EARLY_PHASE1, PHASE1, PHASE2, PHASE3, PHASE4 — search expressions are not accepted here.",
    );
    expect(hint).toBe(
      'Use one of NA, EARLY_PHASE1, PHASE1, PHASE2, PHASE3, PHASE4 per phaseFilter entry, and pass a list such as ["PHASE2","PHASE3"] to match any of several phases. Put every other criterion, including OR/NOT expressions, in advancedFilter.',
    );
  });

  it('declares the values and the list form a caller sends back as literals', () => {
    expect(invalidPhaseRejection('phase 7').literals).toEqual([
      'NA',
      'EARLY_PHASE1',
      'PHASE1',
      'PHASE2',
      'PHASE3',
      'PHASE4',
      '["PHASE2","PHASE3"]',
    ]);
  });
});

describe('normalizeStatusFilter (#140)', () => {
  it('returns undefined when the filter is omitted', () => {
    expect(normalizeStatusFilter(undefined)).toBeUndefined();
  });

  it.each([
    ['recruiting', 'RECRUITING'],
    ['Active Not Recruiting', 'ACTIVE_NOT_RECRUITING'],
    ['not-yet-recruiting', 'NOT_YET_RECRUITING'],
    ['  enrolling \t by - invitation  ', 'ENROLLING_BY_INVITATION'],
    ['no__longer__available', 'NO_LONGER_AVAILABLE'],
    ['APPROVED_FOR_MARKETING', 'APPROVED_FOR_MARKETING'],
  ])('canonicalizes %j to %s', (raw, canonical) => {
    expect(normalizeStatusFilter(raw)).toEqual([canonical]);
  });

  it('normalizes each entry of a list and of a stringified list', () => {
    expect(normalizeStatusFilter(['recruiting', 'Completed'])).toEqual(['RECRUITING', 'COMPLETED']);
    expect(normalizeStatusFilter('["recruiting","withdrawn"]')).toEqual([
      'RECRUITING',
      'WITHDRAWN',
    ]);
  });

  it('splits a delimiter-joined value into its statuses (#232)', () => {
    // Upstream splits filter.overallStatus on `|` and `,`.
    expect(normalizeStatusFilter('RECRUITING|COMPLETED')).toEqual(['RECRUITING', 'COMPLETED']);
    expect(normalizeStatusFilter('recruiting,completed')).toEqual(['RECRUITING', 'COMPLETED']);
  });

  it('drops whitespace around a delimiter instead of turning it into an underscore', () => {
    // Upstream rejects ` COMPLETED` and `RECRUITING ` alike, and `_COMPLETED` would
    // name a value the caller never sent.
    expect(normalizeStatusFilter('recruiting, completed')).toEqual(['RECRUITING', 'COMPLETED']);
    expect(normalizeStatusFilter('Recruiting | Not Yet Recruiting')).toEqual([
      'RECRUITING',
      'NOT_YET_RECRUITING',
    ]);
    expect(normalizeStatusFilter(['active not recruiting ,withdrawn'])).toEqual([
      'ACTIVE_NOT_RECRUITING',
      'WITHDRAWN',
    ]);
  });

  it.each([
    ['RECRUITING,', ['RECRUITING']],
    [',RECRUITING', ['RECRUITING']],
    ['RECRUITING|', ['RECRUITING']],
    ['RECRUITING,,COMPLETED', ['RECRUITING', 'COMPLETED']],
    ['RECRUITING, | ,COMPLETED', ['RECRUITING', 'COMPLETED']],
    ['RECRUITING,RECRUITING', ['RECRUITING']],
    [
      ['Recruiting', 'RECRUITING,completed'],
      ['RECRUITING', 'COMPLETED'],
    ],
    ['Active , not recruiting,', ['ACTIVE_NOT_RECRUITING']],
    ['Active, not recruiting, Completed', ['ACTIVE_NOT_RECRUITING', 'COMPLETED']],
    ['ACTIVE,NOT_RECRUITING|RECRUITING', ['ACTIVE_NOT_RECRUITING', 'RECRUITING']],
    ['Unknown status,', ['UNKNOWN']],
    // The label's own comma is the only delimiter that joins its halves.
    ['Active|not recruiting', ['ACTIVE', 'NOT_RECRUITING']],
    ['Active,,not recruiting', ['ACTIVE', 'NOT_RECRUITING']],
  ])('resolves %j to %j (#232)', (raw, statuses) => {
    expect(normalizeStatusFilter(raw)).toEqual(statuses);
  });

  it.each([
    { raw: ',' },
    { raw: ' , | ' },
    { raw: '​' },
    { raw: ['RECRUITING', ','] },
    { raw: ['RECRUITING', '​'] },
  ])('leaves $raw with a blank entry the blank-value check names (#232)', ({ raw }) => {
    expect(firstBlankListParam({ statusFilter: normalizeStatusFilter(raw) })).toBe('statusFilter');
  });

  it('maps the registry display labels that differ from their API value', () => {
    expect(normalizeStatusFilter('Active, not recruiting')).toEqual(['ACTIVE_NOT_RECRUITING']);
    expect(normalizeStatusFilter('Unknown status')).toEqual(['UNKNOWN']);
    expect(normalizeStatusFilter(['Recruiting', 'Active, not recruiting'])).toEqual([
      'RECRUITING',
      'ACTIVE_NOT_RECRUITING',
    ]);
    expect(normalizeStatusFilter('Recruiting, Active, not recruiting | Unknown status')).toEqual([
      'RECRUITING',
      'ACTIVE_NOT_RECRUITING',
      'UNKNOWN',
    ]);
    // Only a whole list token is aliased.
    expect(normalizeStatusFilter('INACTIVE,NOT_RECRUITING')).toEqual([
      'INACTIVE',
      'NOT_RECRUITING',
    ]);
  });

  it('reduces a blank entry to an empty string, which the blank-value check still catches', () => {
    expect(normalizeStatusFilter(['RECRUITING', ' \t '])).toEqual(['RECRUITING', '']);
    expect(normalizeStatusFilter([])).toEqual([]);
  });

  it('maps a value with no canonical match to its normalized form, never to a different status', () => {
    expect(normalizeStatusFilter('open to enrollment')).toEqual(['OPEN_TO_ENROLLMENT']);
  });

  // Every value and display label `/studies/enums` publishes for OverallStatus.
  it.each([
    ['ACTIVE_NOT_RECRUITING', 'Active, not recruiting'],
    ['COMPLETED', 'Completed'],
    ['ENROLLING_BY_INVITATION', 'Enrolling by invitation'],
    ['NOT_YET_RECRUITING', 'Not yet recruiting'],
    ['RECRUITING', 'Recruiting'],
    ['SUSPENDED', 'Suspended'],
    ['TERMINATED', 'Terminated'],
    ['WITHDRAWN', 'Withdrawn'],
    ['AVAILABLE', 'Available'],
    ['NO_LONGER_AVAILABLE', 'No longer available'],
    ['TEMPORARILY_NOT_AVAILABLE', 'Temporarily not available'],
    ['APPROVED_FOR_MARKETING', 'Approved for marketing'],
    ['WITHHELD', 'Withheld'],
    ['UNKNOWN', 'Unknown status'],
  ])('resolves %s and its registry label %j to the one value', (value, label) => {
    expect(normalizeStatusFilter(value)).toEqual([value]);
    expect(normalizeStatusFilter(label)).toEqual([value]);
  });

  it('never joins separate list entries into one status', () => {
    expect(normalizeStatusFilter(['Active', 'not recruiting'])).toEqual([
      'ACTIVE',
      'NOT_RECRUITING',
    ]);
    expect(normalizeStatusFilter(['Unknown', 'status'])).toEqual(['UNKNOWN', 'STATUS']);
  });

  describe('stays linear on caller-sized text', { timeout: 0 }, () => {
    it.each([
      ...LINE_BREAK_SHAPES,
      ['one long entry', (n: number) => `a${' '.repeat(n)}b`],
      ['one entry of many words', (n: number) => `a${' _-'.repeat(n / 3)}b`],
      ['delimiters alone', (n: number) => ', '.repeat(n / 2)],
      ['the first half of a label', (n: number) => 'Active, '.repeat(n / 8)],
      ['a whole label', (n: number) => 'Active, not recruiting,'.repeat(n / 23)],
    ] as const)('%s', (_name, shape) => {
      expectLinearGrowth(normalizeStatusFilter, shape);
    });
  });
});

describe('omitEmptyStrings (#233)', () => {
  it('drops every key holding an exact empty string and keeps every other value', () => {
    const kept = {
      blank: ' ',
      zeroWidth: '​',
      emptyList: [],
      blankList: [''],
      nested: { city: '' },
      zero: 0,
      off: false,
      unset: undefined,
      word: 'x',
    };
    expect(omitEmptyStrings({ query: '', ...kept, pageToken: '' })).toStrictEqual(kept);
  });

  it('leaves the caller’s object as it was', () => {
    const input = { query: '', word: 'x' };
    omitEmptyStrings(input);
    expect(input).toEqual({ query: '', word: 'x' });
  });
});

describe('toArray', () => {
  it('returns undefined for undefined input', () => {
    expect(toArray(undefined)).toBeUndefined();
  });

  it('wraps a string in an array', () => {
    expect(toArray('RECRUITING')).toEqual(['RECRUITING']);
  });

  it('passes arrays through unchanged', () => {
    const arr = ['RECRUITING', 'COMPLETED'];
    expect(toArray(arr)).toBe(arr);
  });

  it('handles empty string', () => {
    expect(toArray('')).toEqual(['']);
  });

  it('handles empty array', () => {
    expect(toArray([])).toEqual([]);
  });

  it('parses a JSON-stringified string array (#75)', () => {
    expect(toArray('["RECRUITING","COMPLETED"]')).toEqual(['RECRUITING', 'COMPLETED']);
  });

  it('parses a single-element JSON-stringified array (#75)', () => {
    expect(toArray('["OverallStatus"]')).toEqual(['OverallStatus']);
  });

  it('parses a whitespace-padded JSON-stringified array (#75)', () => {
    expect(toArray('  ["PHASE1", "PHASE2"]  ')).toEqual(['PHASE1', 'PHASE2']);
  });

  it('scalar-wraps a truncated "[" string rather than parsing (#75)', () => {
    expect(toArray('[')).toEqual(['[']);
  });

  it('scalar-wraps a JSON array with non-string elements (#75)', () => {
    expect(toArray('[1, 2]')).toEqual(['[1, 2]']);
  });

  it('scalar-wraps a JSON object string — only [-leading values are parsed (#75)', () => {
    expect(toArray('{"a":1}')).toEqual(['{"a":1}']);
  });
});

describe('buildAdvancedFilter', () => {
  it('returns undefined when both args are empty', () => {
    expect(buildAdvancedFilter(undefined, undefined)).toBeUndefined();
    expect(buildAdvancedFilter([], undefined)).toBeUndefined();
    expect(buildAdvancedFilter([], '')).toBeUndefined();
  });

  it('builds single phase filter', () => {
    expect(buildAdvancedFilter(['PHASE3'])).toBe('AREA[Phase]PHASE3');
  });

  it('builds multi-phase filter with OR', () => {
    expect(buildAdvancedFilter(['PHASE1', 'PHASE2'])).toBe(
      '(AREA[Phase]PHASE1 OR AREA[Phase]PHASE2)',
    );
  });

  it('passes through advancedFilter alone', () => {
    expect(buildAdvancedFilter(undefined, 'AREA[StudyType]INTERVENTIONAL')).toBe(
      'AREA[StudyType]INTERVENTIONAL',
    );
  });

  it('combines phase filter with advancedFilter using AND', () => {
    expect(buildAdvancedFilter(['PHASE3'], 'AREA[StudyType]INTERVENTIONAL')).toBe(
      'AREA[Phase]PHASE3 AND (AREA[StudyType]INTERVENTIONAL)',
    );
  });

  it('combines multi-phase filter with advancedFilter', () => {
    expect(buildAdvancedFilter(['PHASE1', 'PHASE2'], 'AREA[StudyType]INTERVENTIONAL')).toBe(
      '(AREA[Phase]PHASE1 OR AREA[Phase]PHASE2) AND (AREA[StudyType]INTERVENTIONAL)',
    );
  });

  // Essie applies no precedence rule that scopes a trailing OR back under a
  // preceding AND, so an ungrouped caller expression let the OR branch escape
  // the phase constraint entirely — a PHASE3 search returning phase-less
  // observational studies (#117).
  it('groups an OR-carrying advancedFilter under the phase constraint (#117)', () => {
    expect(
      buildAdvancedFilter(
        ['PHASE3'],
        'AREA[StudyType]INTERVENTIONAL OR AREA[StudyType]OBSERVATIONAL',
      ),
    ).toBe('AREA[Phase]PHASE3 AND (AREA[StudyType]INTERVENTIONAL OR AREA[StudyType]OBSERVATIONAL)');
  });

  it('groups an OR-carrying advancedFilter under a multi-phase constraint (#117)', () => {
    expect(
      buildAdvancedFilter(
        ['PHASE3', 'PHASE4'],
        'AREA[StudyType]INTERVENTIONAL OR AREA[StudyType]OBSERVATIONAL',
      ),
    ).toBe(
      '(AREA[Phase]PHASE3 OR AREA[Phase]PHASE4) AND (AREA[StudyType]INTERVENTIONAL OR AREA[StudyType]OBSERVATIONAL)',
    );
  });

  // Essie tolerates redundant nested parentheses, so the wrap is unconditional
  // rather than conditional on detecting the caller's own grouping — a detector
  // would have to reimplement the parser to know whether an outer `(` closes at
  // the end of the expression or mid-way (#117).
  it('wraps an already-parenthesized advancedFilter without corrupting it (#117)', () => {
    expect(
      buildAdvancedFilter(
        ['PHASE3'],
        '(AREA[StudyType]INTERVENTIONAL OR AREA[StudyType]OBSERVATIONAL)',
      ),
    ).toBe(
      'AREA[Phase]PHASE3 AND ((AREA[StudyType]INTERVENTIONAL OR AREA[StudyType]OBSERVATIONAL))',
    );
  });

  it('leaves an advancedFilter-only expression ungrouped (#117)', () => {
    // No AND boundary exists to leak past, so the caller's expression reaches
    // upstream exactly as written.
    expect(
      buildAdvancedFilter(
        undefined,
        'AREA[StudyType]INTERVENTIONAL OR AREA[StudyType]OBSERVATIONAL',
      ),
    ).toBe('AREA[StudyType]INTERVENTIONAL OR AREA[StudyType]OBSERVATIONAL');
  });
});

/** Every word ClinicalTrials.gov reads as an operator when it stands alone (probed 2026-12-16). */
const OPERATOR_WORDS = [
  'ALL',
  'AND',
  'OR',
  'NOT',
  'MISSING',
  'TILT',
  'AREA',
  'SEARCH',
  'RANGE',
  'DISTANCE',
  'EXPANSION',
  'EXPAND',
  'COVERAGE',
  'COVER',
];

describe('quoteQueryTerm (#118)', () => {
  it('quotes a multiword term so it matches as a literal phrase', () => {
    expect(quoteQueryTerm('East Northport')).toBe('"East Northport"');
    expect(quoteQueryTerm('United States')).toBe('"United States"');
  });

  it('leaves a single-word term bare', () => {
    expect(quoteQueryTerm('Toronto')).toBe('Toronto');
    expect(quoteQueryTerm('Asthma')).toBe('Asthma');
  });

  // Upstream Essie has no working escape for a `"` inside a quoted phrase: an
  // unescaped one silently reparses into a different query and a backslash-
  // escaped one matches nothing. Stripping is the only safe handling.
  it('strips an embedded double quote rather than escaping it', () => {
    expect(quoteQueryTerm('East "Northport" City')).toBe('"East Northport City"');
    expect(quoteQueryTerm('Sea"ttle')).toBe('Seattle');
  });

  it('quotes on any whitespace, not just a literal space', () => {
    expect(quoteQueryTerm('New\tYork')).toBe('"New\tYork"');
  });

  // Quoting valid single-token syntax changes the studies it matches.
  it.each([
    'COVID-19',
    'B-cell',
    'alpha/beta',
    'Diabetes\\Mel',
    'Diabetes\\(',
    'Diabetes\\]',
    '(AREA[Condition]melanoma)',
    'AREA[FooBar]x',
    'AREA[]x',
    '(A)OR(B)',
    "Côte-d'Ivoire",
    'COVID-19(SARS-CoV-2)',
    'AREA[Condition]melanoma',
    // A group holding a letter or digit, at any depth and in any script.
    'HER2(3+)',
    'HER2((3+))',
    'HER2(3+,-)',
    'IFN(α)',
    'x(𝛼)',
    'Hodgkin(classical)',
    'HER2\\(+\\)',
    // A bracket after each operator that takes one, as upstream reads it.
    'TILT[StudyFirstPostDate]melanoma',
    'EXPANSION[None]melanoma',
    'EXPAND[None]melanoma',
    'COVERAGE[Contains]melanoma',
    'COVER[FullMatch]melanoma',
    'SEARCH[Location](AREA[LocationCity]Seattle)',
    'AREA[EnrollmentCount]RANGE[100,MAX]',
    'AREA[LocationGeoPoint]DISTANCE[47.6,-122.3,25mi]',
    '(AREA[Phase]PHASE2,AREA[Condition]melanoma)',
    'NOT(AREA[Condition]melanoma)',
    // In another case it fails upstream with an error that says why; quoted, it
    // would match nothing without one.
    'area[Condition]melanoma',
    'Expand[None]melanoma',
    // Punctuation upstream reads as part of the word, or as a space.
    'asthma,copd',
    'asthma,',
    'HER2/neu',
    'HER2+',
    'HER2,+',
    'B-ALL',
    'AND-1',
    'ALL+',
    'ALL/LBL',
    '\\ALL',
  ])('leaves a single-token term with punctuation bare: %j', (term) => {
    expect(quoteQueryTerm(term)).toBe(term);
  });

  // Which words, and where, is tabled in expression-syntax.test.ts.
  it.each([
    ['ALL(relapsed)', '"ALL"(relapsed)'],
    ['AML,ALL', 'AML,"ALL"'],
    ['AREA[Sex]ALL', 'AREA[Sex]"ALL"'],
    ['(asthma)OR(ALL)', '(asthma)OR("ALL")'],
    ['"ALL",AML', '"ALL",AML'],
  ])('quotes an operator word joined to other text in place: %s (#242)', (term, expected) => {
    expect(quoteQueryTerm(term)).toBe(expected);
  });

  // Which commas, and where, is tabled in expression-syntax.test.ts.
  it.each([
    ['(asthma),(COPD)', '(asthma) AND (COPD)'],
    ['(asthma),', '(asthma)'],
    ['HER2(3+),HER2(2+)', 'HER2(3+),HER2(2+)'],
    ['HER2(+),AREA[Condition]melanoma', 'HER2(+) AND AREA[Condition]melanoma'],
    // A quoted operator word is a phrase like any other.
    ['ALL,(relapsed)', '"ALL" AND (relapsed)'],
    ['ALL,MISSING', '"ALL" AND "MISSING"'],
    ['ALL,relapsed', '"ALL",relapsed'],
  ])('sends a comma with no bare word beside it as AND: %s (#265)', (term, expected) => {
    expect(quoteQueryTerm(term)).toBe(expected);
  });

  it('keeps the commas of a term it quotes whole (#265)', () => {
    expect(quoteQueryTerm('(asthma), (COPD)')).toBe('"(asthma), (COPD)"');
  });

  it('quotes a term with a space once, as one phrase (#242)', () => {
    expect(quoteQueryTerm('ALL (relapsed)')).toBe('"ALL (relapsed)"');
    expect(quoteQueryTerm('AML,ALL\\')).toBe('"AML,ALL\\\\"');
  });

  // Matched case-sensitively upstream; MIN and MAX are operators only in RANGE[].
  it.each(['all', 'All', 'or', 'Not', 'Missing', 'Expansion', 'MIN', 'MAX', 'ALLERGY', '(all)'])(
    'leaves %j, which is not an operator word, bare',
    (term) => {
      expect(quoteQueryTerm(term)).toBe(term);
    },
  );

  it.each([
    ['Type 2 Diabetes\\', '"Type 2 Diabetes\\\\"'],
    ['Type 2\\Diabetes', '"Type 2\\\\Diabetes"'],
    ['Diabetes\\', '"Diabetes\\\\"'],
    ['Diabetes\\\\', '"Diabetes\\\\\\\\"'],
    ['Diabetes\\"', '"Diabetes\\\\"'],
    ['Diabetes(', '"Diabetes("'],
    ['Diabetes)', '"Diabetes)"'],
    ['Diabetes[', '"Diabetes["'],
    ['Diabetes]', '"Diabetes]"'],
    ['a)OR(b', '"a)OR(b"'],
    ['x([)]', '"x([)]"'],
    ['x((y)', '"x((y)"'],
    ['x(\\)', '"x(\\\\)"'],
    ['x\\\\(', '"x\\\\\\\\("'],
  ])('keeps %j inside one phrase (#227)', (term, expected) => {
    expect(quoteQueryTerm(term)).toBe(expected);
  });

  // Upstream matches no study for a group of symbols alone, and refuses `()`.
  it.each([
    'HER2(+)',
    'HER2(-)',
    'HER2(±)',
    'HER2(++)',
    'HER2(*)',
    'HER2(+/-)',
    'HER2()',
    'HER2(+,-)',
    'HER2((+))',
    'HER2(+)(-)',
    'HER2(3+)(+)',
    'HER2((+)3)',
    '(+)HER2',
    '(+)',
    'ER(+)/PR(+)',
    'ER(+)/HER2(-)',
  ])('quotes %j, which has a group of symbols alone (#230)', (term) => {
    expect(quoteQueryTerm(term)).toBe(`"${term}"`);
  });

  // Quoted whole, `(asthma)OR(HER2(+))` falls from 5,337 studies to 0, and an
  // unknown field name goes unreported (live, 2026-12-16).
  it.each([
    '(asthma)OR(HER2(+))',
    '(HER2(+))OR(asthma)',
    '(asthma)NOT(HER2(+))',
    'NOT(HER2(+))',
    '(AREA[Condition]melanoma)OR(AREA[Condition]HER2(+))',
    'AREA[Condition]HER2(+)',
    'AREA[FooBar]HER2(+)',
    'area[Condition]HER2(+)',
    'HER2(+),melanoma,AREA[Phase]PHASE2',
    '(asthma)OR(HER2[2+])',
    'AREA[[Condition]]x',
    'AREA[Condition][x]',
  ])('leaves %j, an expression with a part read as syntax, bare (#230)', (term) => {
    expect(quoteQueryTerm(term)).toBe(term);
  });

  it.each(['(asthma)OR(HER2(+)', 'AREA[Condition]HER2(+))', 'AREA[Condition]x['])(
    'quotes %j, an expression with an unmatched delimiter (#227)',
    (term) => {
      expect(quoteQueryTerm(term)).toBe(`"${term}"`);
    },
  );

  it('counts an escaped character in a group by what it is (#230)', () => {
    expect(quoteQueryTerm('HER2(\\+)')).toBe('"HER2(\\\\+)"');
    expect(quoteQueryTerm('HER2(\\x)')).toBe('HER2(\\x)');
  });

  // A bracket that opens no operator's argument is a parse error upstream.
  it.each([
    'HER2[2+]',
    'Diabetes[]',
    '[diabetes]',
    'AREA(x)[y]',
    'XAREA[Condition]melanoma',
    'x-AREA[Condition]melanoma',
    'ALL[x]',
    'MISSING[x]',
    'MIN[x]',
  ])('quotes %j, whose bracket follows no operator name (#230)', (term) => {
    expect(quoteQueryTerm(term)).toBe(`"${term}"`);
  });

  it('reads a backslash before an operator name as part of the word before the bracket (#230)', () => {
    expect(quoteQueryTerm('\\AREA[Condition]melanoma')).toBe('"\\\\AREA[Condition]melanoma"');
  });

  it.each(OPERATOR_WORDS)('quotes the operator word %s alone (#230)', (word) => {
    for (const term of [word, `(${word})`, `((${word}))`, `${word},`, `,${word}`, `(${word},),`]) {
      expect(quoteQueryTerm(term)).toBe(`"${term}"`);
    }
    expect(quoteQueryTerm(`"${word}"`)).toBe(`"${word}"`);
  });

  describe('condition quoting stays linear (#227)', { timeout: 0 }, () => {
    it.each([
      ...LINE_BREAK_SHAPES,
      ['unclosed parentheses', (n: number) => '('.repeat(n)],
      ['nested delimiters', (n: number) => '(['.repeat(n / 4) + '])'.repeat(n / 4)],
      ['overlapping field prefixes', (n: number) => 'AREA['.repeat(n / 5)],
      [
        'nested groups and operators',
        (n: number) => `${'(AREA['.repeat(n / 14)}x${'x])'.repeat(n / 14)}`,
      ],
      ['nested groups around text', (n: number) => `${'('.repeat(n / 2)}x${')'.repeat(n / 2)}`],
      ['adjacent groups of text', (n: number) => '(x)'.repeat(n / 3)],
      ['uppercase run', (n: number) => `${'A'.repeat(n)}b`],
      ['commas before an operator word', (n: number) => `${','.repeat(n)}ALL${','.repeat(n)}x`],
      ['escapes before a bracket', (n: number) => `${'\\x'.repeat(n / 2)}[y]`],
      ['unclosed bracket before digits', (n: number) => `[${'3'.repeat(n)}`],
      ['escaped punctuation', (n: number) => '\\('.repeat(n / 2)],
      ['trailing backslashes', (n: number) => '\\'.repeat(n)],
    ] as const)('%s', (_name, shape) => {
      expectLinearGrowth(quoteQueryTerm, shape);
    });
  });
});

describe('quoteLocationPart (#159)', () => {
  it('quotes a multiword part', () => {
    expect(quoteLocationPart('United States')).toBe('"United States"');
    expect(quoteLocationPart('St. Louis')).toBe('"St. Louis"');
    expect(quoteLocationPart('New\tYork')).toBe('"New\tYork"');
  });

  it('leaves a single run of letters and digits bare, in any script', () => {
    expect(quoteLocationPart('Toronto')).toBe('Toronto');
    expect(quoteLocationPart('Seattle')).toBe('Seattle');
    expect(quoteLocationPart('Zürich')).toBe('Zürich');
    expect(quoteLocationPart('東京')).toBe('東京');
    expect(quoteLocationPart('District9')).toBe('District9');
  });

  // Inside the wrapper a bare `ALL` drops the city filter, and all but `ALL` and
  // `MISSING` are refused.
  it.each(OPERATOR_WORDS)('quotes the operator word %s (#230)', (word) => {
    expect(quoteLocationPart(word)).toBe(`"${word}"`);
    expect(quoteLocationPart(`"${word}"`)).toBe(`"${word}"`);
  });

  it.each(['All', 'all', 'Cover', 'Missing', 'MAX', 'MIN', 'ORLANDO'])(
    'leaves %j, which is not an operator word, bare',
    (part) => {
      expect(quoteLocationPart(part)).toBe(part);
    },
  );

  // Inside SEARCH[Location](…) a bare hyphenated, apostrophized, or dotted part
  // under-matches: `Winston-Salem` finds 4 cancer studies where its quoted
  // form finds 202, each with a Winston-Salem, NC site.
  it.each([
    ['Winston-Salem', '"Winston-Salem"'],
    ['Clermont-Ferrand', '"Clermont-Ferrand"'],
    ["L'Aquila", '"L\'Aquila"'],
    ['D.C.', '"D.C."'],
    ['Saint-Étienne', '"Saint-Étienne"'],
  ])('quotes a single-token part carrying punctuation: %j', (part, expected) => {
    expect(quoteLocationPart(part)).toBe(expected);
  });

  // A bare `(`, `)`, `[`, or `]` is query syntax: a part like `a)OR(b` would
  // close the SEARCH[Location](…) wrapper and regroup the expression around it.
  it.each([
    ['a)OR(b', '"a)OR(b"'],
    ['(a', '"(a"'],
    ['a)', '"a)"'],
    ['AREA[LocationCountry]Canada', '"AREA[LocationCountry]Canada"'],
    ['[x', '"[x"'],
    ['x]', '"x]"'],
  ])('quotes a part carrying a grouping character: %j', (part, expected) => {
    expect(quoteLocationPart(part)).toBe(expected);
  });

  it('strips an embedded double quote before deciding, rather than escaping it', () => {
    expect(quoteLocationPart('Sea"ttle')).toBe('Seattle');
    expect(quoteLocationPart('"Winston-Salem"')).toBe('"Winston-Salem"');
    expect(quoteLocationPart('East "Northport" City')).toBe('"East Northport City"');
  });

  // A backslash escapes the quote after it, so `a\` would leave its phrase open
  // and let a later part's `)` regroup the expression outside the wrapper.
  // Upstream reads a doubled backslash inside a phrase as a literal backslash.
  it('doubles a backslash so it cannot escape the closing quote', () => {
    expect(quoteLocationPart('a\\')).toBe('"a\\\\"');
    expect(quoteLocationPart('x\\"y')).toBe('"x\\\\y"');
    const parts = ['a\\', ') OR (Seattle\\', 'United States'].map(quoteLocationPart);
    expect(`SEARCH[Location](${parts.join(' AND ')})`).toBe(
      'SEARCH[Location]("a\\\\" AND ") OR (Seattle\\\\" AND "United States")',
    );
  });

  describe('stays linear on caller-sized text', { timeout: 0 }, () => {
    it.each([
      ...LINE_BREAK_SHAPES,
      ['letters only, scanned to the end', (n: number) => 'x'.repeat(n)],
      ['repeated openers with no closer', (n: number) => '('.repeat(n)],
      ['quotes throughout', (n: number) => '"x'.repeat(n / 2)],
    ] as const)('%s', (_name, shape) => {
      expectLinearGrowth(quoteLocationPart, shape);
    });
  });
});

// An AREA[…] operand left bare can be read as syntax: a state of `MISSING` would
// match every site with no state.
describe('quoteLocationLiteral (#164)', () => {
  it('quotes a single run of letters, the MISSING spelling included', () => {
    expect(quoteLocationLiteral('Washington')).toBe('"Washington"');
    expect(quoteLocationLiteral('Missing')).toBe('"Missing"');
    expect(quoteLocationLiteral('MISSING')).toBe('"MISSING"');
  });

  it('quotes a multiword or punctuated value as written', () => {
    expect(quoteLocationLiteral('United States')).toBe('"United States"');
    expect(quoteLocationLiteral('a)OR(b')).toBe('"a)OR(b"');
    expect(quoteLocationLiteral('AREA[LocationCountry]Canada')).toBe(
      '"AREA[LocationCountry]Canada"',
    );
  });

  it('strips an embedded double quote and doubles a backslash', () => {
    expect(quoteLocationLiteral('Sea"ttle')).toBe('"Seattle"');
    expect(quoteLocationLiteral('a\\')).toBe('"a\\\\"');
    expect(quoteLocationLiteral('x\\"y')).toBe('"x\\\\y"');
  });

  describe('stays linear on caller-sized text', { timeout: 0 }, () => {
    it.each([
      ...LINE_BREAK_SHAPES,
      ['letters only', (n: number) => 'x'.repeat(n)],
      ['backslashes throughout', (n: number) => '\\'.repeat(n)],
      ['quotes throughout', (n: number) => '"x'.repeat(n / 2)],
    ] as const)('%s', (_name, shape) => {
      expectLinearGrowth(quoteLocationLiteral, shape);
    });
  });
});

describe('queryTermContent (#145)', () => {
  it('is empty for a value of only quotes and whitespace', () => {
    for (const term of ['', ' ', '""', '" "', ' "\t" ']) expect(queryTermContent(term)).toBe('');
  });

  it('is empty for a value of only invisible format characters, quotes, and whitespace', () => {
    for (const term of ['​', '"​"', ' ⁠‍ ', '﻿​']) {
      expect(queryTermContent(term)).toBe('');
    }
  });

  it('keeps the inner text of a value with non-quote content', () => {
    expect(queryTermContent('"ALS"')).toBe('ALS');
    expect(queryTermContent(' East "Northport" City ')).toBe('East Northport City');
  });
});

describe('blankValueMessage', () => {
  it('names the parameter and every blank shape it covers', () => {
    const msg = blankValueMessage('nctIds');
    expect(msg).toContain("Parameter 'nctIds'");
    expect(msg).toContain('empty or whitespace-only string');
    expect(msg).toContain('empty list');
    expect(msg).toContain('list carrying a blank entry');
  });

  it('leads the recovery clause with supplying a value, not omitting it (#113)', () => {
    // nctIds is required — a caller who omits it gets a bare -32602.
    const msg = blankValueMessage('nctIds');
    expect(msg.indexOf('Supply a value containing non-whitespace')).toBeGreaterThan(-1);
    expect(msg.indexOf('Supply a value containing non-whitespace')).toBeLessThan(
      msg.indexOf('omit'),
    );
  });

  it('spells out the list-entry recovery, not just the scalar one (#113)', () => {
    expect(blankValueMessage('fields')).toContain('non-blank entry');
  });

  it('keeps the shared text byte-for-byte — tool-specific additions live in the tool (#145)', () => {
    expect(blankValueMessage('nctIds')).toBe(
      "Parameter 'nctIds' was supplied with a blank value — an empty or whitespace-only string, an empty list, or a list carrying a blank entry. Supply a value containing non-whitespace, or for a list at least one non-blank entry; omit the parameter entirely only if it is optional and you meant to leave it unset.",
    );
  });
});
