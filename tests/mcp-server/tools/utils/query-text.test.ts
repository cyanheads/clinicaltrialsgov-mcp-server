/**
 * @fileoverview Tests for the preparation of text bound for ClinicalTrials.gov.
 * @module tests/mcp-server/tools/utils/query-text
 */

import { describe, expect, it } from 'vitest';
import {
  accentNotice,
  blankRangeSideRejection,
  idLookupNotice,
  impossibleDateRejection,
  isNctIdList,
  mapQueryTexts,
  readQueryTexts,
  toIndexedText,
  underFilters,
} from '@/mcp-server/tools/utils/query-text.js';
import { expectLinearGrowth, LINE_BREAK_SHAPES } from '../../../helpers/cpu-timing.js';

const codePoints = (from: number, to: number) =>
  Array.from({ length: to - from + 1 }, (_, i) => String.fromCodePoint(from + i));

describe('toIndexedText (#243)', () => {
  it.each([0x2018, 0x2019, 0x02bb, 0x02bc, 0x02bd, 0x02be, 0x02bf, 0xff07])(
    'writes the apostrophe U+%s straight',
    (code) => {
      expect(toIndexedText(`Crohn${String.fromCodePoint(code)}s disease`)).toBe("Crohn's disease");
    },
  );

  it.each([
    ['zero-width space', '\u200b'],
    ['narrow no-break space', '\u202f'],
  ])('reads a %s as a space', (_name, character) => {
    expect(toIndexedText(`lung${character}cancer`)).toBe('lung cancer');
  });

  it('removes every character that shows as nothing and matches nothing', () => {
    const invisible = [
      '\u00ad',
      '\u034f',
      '\u061c',
      ...codePoints(0x180b, 0x180e),
      ...codePoints(0x200c, 0x200f),
      ...codePoints(0x202a, 0x202e),
      ...codePoints(0x2060, 0x2064),
      ...codePoints(0x2066, 0x206f),
      ...codePoints(0xfe00, 0xfe0f),
      '\ufeff',
      '\u{e0001}',
      ...codePoints(0xe0020, 0xe007f),
      ...codePoints(0xe0100, 0xe01ef),
    ];
    const kept = invisible.filter((character) => toIndexedText(`can${character}cer`) !== 'cancer');
    expect(kept.map((character) => character.codePointAt(0)?.toString(16))).toEqual([]);
    expect(toIndexedText(invisible.join(''))).toBe('');
  });

  it.each([
    ['acute accent', 'Crohn´s'],
    ['prime', 'Crohn′s'],
    ['backtick', 'Crohn`s'],
    ['German low-high quotes', '„lung cancer“'],
    ['guillemets', '«lung cancer»'],
    ['fullwidth quotes', '＂lung cancer＂'],
    ['dashes', 'COVID–19 — non‐small'],
    ['no-break space', 'lung\u00a0cancer'],
    ['line breaks and tabs', 'lung\r\n\tcancer'],
    ['Greek and Japanese letters', 'β-thalassemia 東京 ALL'],
    ['a straight quote and a phrase', '"Crohn\'s disease" OR AREA[Phase]PHASE2'],
    ['a surrogate standing alone', 'x\ud800y'],
  ])('leaves %s as written', (_name, text) => {
    expect(toIndexedText(text)).toBe(text);
  });

  it.each([
    ['Alzheimer’s disease', "Alzheimer's disease"],
    ['Children’s Oncology Group', "Children's Oncology Group"],
    ['St. Jude Children’s Research Hospital', "St. Jude Children's Research Hospital"],
    ['L’Aquila', "L'Aquila"],
  ])('straightens curly apostrophe in %s', (input, expected) => {
    expect(toIndexedText(input)).toBe(expected);
  });

  it('rewrites phrases and field names alike', () => {
    expect(toIndexedText('AREA[Cond\u00adition]"Crohn’s disease"')).toBe(
      'AREA[Condition]"Crohn\'s disease"',
    );
    expect(toIndexedText('ALL\u200b')).toBe('ALL ');
  });

  it('composes a letter with the marks typed after it', () => {
    expect(toIndexedText('Sjo\u0308gren')).toBe('Sj\u00f6gren');
    expect(toIndexedText('Me\u0301nie\u0300re')).toBe('M\u00e9ni\u00e8re');
    // An invisible character between the two does not keep them apart.
    expect(toIndexedText('Sjo\u200d\u0308gren')).toBe('Sj\u00f6gren');
  });

  it('leaves text with a run of more than 30 marks uncomposed', () => {
    const run = (marks: number) => `e${'\u0301'.repeat(marks)}`;
    expect(toIndexedText(run(30))).toBe(`\u00e9${'\u0301'.repeat(29)}`);
    expect(toIndexedText(run(31))).toBe(run(31));
  });
});

describe('toIndexedText — curly double quotes (#256)', () => {
  it.each([
    ['a single phrase', '“heart failure”', '"heart failure"'],
    ['another phrase', '“lung cancer”', '"lung cancer"'],
    ['a single-character phrase', '“a”', '"a"'],
    ['a phrase after AREA[]', 'AREA[Condition]“heart failure”', 'AREA[Condition]"heart failure"'],
    [
      'a phrase after AREA[] with invisible chars',
      'AREA[Cond\u00adition]“heart failure”',
      'AREA[Condition]"heart failure"',
    ],
    ['two separate curly pairs', '“heart” “failure”', '"heart" "failure"'],
    ['brackets inside a curly pair', '“HER2[2+]”', '"HER2[2+]"'],
    ['an unclosed bracket inside a curly pair', '“a [b” c]', '"a [b" c]'],
    ['a curly pair after a bracket-containing curly pair', '“a [b” “c”', '"a [b" "c"'],
    ['a curly apostrophe inside curly quotes', '“Crohn’s disease”', '"Crohn\'s disease"'],
    ['Côte d’Ivoire inside curly quotes', '“Côte d’Ivoire”', '"Côte d\'Ivoire"'],
    ['an even run of trailing backslashes', '“a\\\\”', '"a\\\\"'],
    [
      'a curly pair after an escaped straight quote',
      '"a \\"b" “heart failure”',
      '"a \\"b" "heart failure"',
    ],
    ['nested curly openers (inner pair only)', '“a “b”', '“a "b"'],
    ['empty pair followed by a valid pair', '“” “heart failure”', '“” "heart failure"'],
    ['odd-backslash pair followed by a valid pair', '“a\\” “b”', '“a\\” "b"'],
    ['escaped straight quote in curly pair then valid pair', '“a\\"b” “c”', '“a\\"b” "c"'],
    ['trailing lone closer after a valid pair', '“a””', '"a"”'],
    ['closed pair followed by unclosed opener', '“a” “b', '"a" “b'],
  ])('rewrites %s', (_name, input, expected) => {
    expect(toIndexedText(input)).toBe(expected);
  });

  it.each([
    ['unclosed opener', '“heart failure'],
    ['lone closer', 'heart failure”'],
    ['reversed pair', '”heart failure“'],
    ['empty pair', '“”'],
    ['trailing single backslash', '“a\\”'],
    ['trailing three backslashes', '“a\\\\\\”'],
    ['odd-backslash closer followed by another closer', '“a\\”b”'],
    ['embedded straight quote', '“a"b”'],
    ['curly pair inside straight quotes', '"heart “failure”"'],
    ['curly pair embedded in straight quotes', '"a“b”c"'],
    ['curly pair inside brackets', 'AREA[“heart failure”]'],
    ['nested opener inside brackets', '“a [“b”]'],
    ['backslash-escaped opener', '\\“heart failure”'],
    ['whitespace-only curly pair', '“ ”'],
    ['tab-and-nbsp curly pair', '“\t\u00a0”'],
  ])('leaves %s untouched', (_name, input) => {
    expect(toIndexedText(input)).toBe(input);
  });

  it('checks emptiness and trailing backslashes after stripping invisible characters', () => {
    expect(toIndexedText('“\u200d”')).toBe('“”');
    expect(toIndexedText('“\u200b”')).toBe('“ ”');
    expect(toIndexedText('“a\u200d\\”')).toBe('“a\\”');
  });
});

describe('query text parameters', () => {
  it('reads the parameters that are set, rewritten, and nothing else', () => {
    const all = {
      query: 'Crohn’s',
      conditionQuery: 'b',
      interventionQuery: 'c',
      locationQuery: 'd',
      sponsorQuery: 'e',
      titleQuery: 'f',
      outcomeQuery: 'g',
      advancedFilter: 'AREA[Phase]PHASE2',
    };
    expect(readQueryTexts({ ...all, geoFilter: 'x', statusFilter: ['y'] })).toEqual({
      ...all,
      query: "Crohn's",
    });
    expect(Object.keys(readQueryTexts({ titleQuery: 'f', query: undefined }))).toEqual([
      'titleQuery',
    ]);
  });

  it('keeps a text of only invisible characters, blank, for the blank check to refuse', () => {
    expect(readQueryTexts({ query: '\u2060' }).query).toBe('');
    expect(readQueryTexts({ query: '\u200b' }).query).toBe(' ');
  });

  it('maps the texts that are set', () => {
    const texts = mapQueryTexts(readQueryTexts({ query: 'a', titleQuery: 'b' }), (text) =>
      text.toUpperCase(),
    );
    expect(texts).toStrictEqual({ query: 'A', titleQuery: 'B' });
  });
});

describe('impossibleDateRejection (#246)', () => {
  it('names the parameter and the bound, and the format to write it in', () => {
    const rejection = impossibleDateRejection({
      query: 'asthma',
      advancedFilter: 'AREA[StartDate]RANGE[15/01/2024, MAX]',
    });
    expect(rejection?.param).toBe('advancedFilter');
    expect(rejection?.value).toBe('15/01/2024');
    expect(rejection?.message).toBe(
      "Invalid date in `advancedFilter`: '15/01/2024', a bound of RANGE[], is not a date on the calendar. Write dates as yyyy-MM-dd. ClinicalTrials.gov reads a date with slashes month first, as MM/dd/yyyy.",
    );
    expect(rejection?.hint).toContain('yyyy-MM-dd');
    expect(rejection?.literals).toContain('15/01/2024');
  });

  it('is undefined when every bound is a date', () => {
    expect(
      impossibleDateRejection({ query: 'AREA[StartDate]RANGE[2024-02-29, MAX]' }),
    ).toBeUndefined();
    expect(impossibleDateRejection({ query: undefined })).toBeUndefined();
  });
});

describe('blankRangeSideRejection (#261)', () => {
  it('names the parameter and RANGE[], directing to MIN and MAX', () => {
    const rejection = blankRangeSideRejection({
      query: 'asthma',
      advancedFilter: 'AREA[StartDate]RANGE[2015-01-01,]',
    });
    expect(rejection?.param).toBe('advancedFilter');
    expect(rejection?.value).toBe('RANGE[2015-01-01,]');
    expect(rejection?.message).toBe(
      "Invalid RANGE[] in advancedFilter: 'RANGE[2015-01-01,]' leaves a bound blank. RANGE[] requires both bounds — write MIN for no lower limit or MAX for no upper limit, as in RANGE[2015-01-01, MAX] or RANGE[MIN, 18 years].",
    );
    expect(rejection?.hint).toContain('MIN');
    expect(rejection?.hint).toContain('MAX');
    expect(rejection?.hint).toContain('RANGE[2015-01-01, MAX]');
    expect(rejection?.literals).toContain('advancedFilter');
    expect(rejection?.literals).toContain('RANGE[2015-01-01,]');
    expect(rejection?.literals).toContain('RANGE[2015-01-01, MAX]');
    expect(rejection?.literals).toContain('MIN');
    expect(rejection?.literals).toContain('MAX');
  });

  it('is undefined for valid ranges, quoted blank ranges (curly quotes included), and unclosed brackets', () => {
    expect(
      blankRangeSideRejection({
        advancedFilter: 'AREA[StartDate]RANGE[2015-01-01, MAX]',
        query: '"RANGE[2015-01-01,]"',
        conditionQuery: toIndexedText('“RANGE[2015-01-01,]”'),
        titleQuery: 'AREA[StartDate]RANGE[2015-01-01,',
        outcomeQuery: undefined,
      }),
    ).toBeUndefined();
  });
});

describe('accentNotice (#244)', () => {
  it('names each accented word, its unaccented spelling, and the parameter', () => {
    expect(accentNotice({ locationQuery: 'México' })).toBe(
      'ClinicalTrials.gov can match different studies for a word written with and without its accents, and only one spelling was sent: "México", not "Mexico", in locationQuery. Join the two spellings with OR to cover both.',
    );
    expect(
      accentNotice({
        query: 'naïve asthma',
        conditionQuery: 'Sjögren OR Ménière',
        titleQuery: 'plain',
      }),
    ).toBe(
      'ClinicalTrials.gov can match different studies for a word written with and without its accents, and only one spelling was sent: "naïve", not "naive", in query; "Sjögren", not "Sjogren", and "Ménière", not "Meniere", in conditionQuery. Join the two spellings with OR to cover both.',
    );
  });

  it.each([
    ['both spellings', '"Sjögren" OR "Sjogren"'],
    ['the other spelling in another case', 'SJÖGREN OR sjogren'],
    ['no accented letter', "Crohn's disease AREA[Phase]PHASE2"],
    ['an accented letter of another script', 'が й έ'],
    ['nothing', undefined],
  ])('says nothing for %s', (_name, value) => {
    expect(accentNotice({ query: value })).toBeUndefined();
  });

  it('judges each parameter on its own text', () => {
    expect(accentNotice({ query: 'Sjögren', conditionQuery: 'Sjogren' })).toContain('in query.');
  });

  it('names a repeated word once and reads letters with no accent to drop', () => {
    const notice = accentNotice({ query: 'Tromsø OR TROMSØ OR Łódź' });
    expect(notice).toContain('"Tromsø", not "Tromso", and "Łódź", not "Lodz", in query.');
  });

  it('reads the word inside a phrase and a field value', () => {
    expect(accentNotice({ advancedFilter: 'AREA[Condition]"Sjögren\'s syndrome"' })).toContain(
      '"Sjögren", not "Sjogren", in advancedFilter.',
    );
  });
});

describe('isNctIdList (#250)', () => {
  it.each([
    'NCT00000104',
    'nct00000104',
    ' NCT00000104 ',
    'NCT00000104,NCT00000102',
    'NCT00000104 NCT00000102',
    'NCT00000104, NCT00000102',
    'NCT00000104\n\tNCT00000102',
  ])('reads %j as IDs alone', (text) => {
    expect(isNctIdList(text)).toBe(true);
  });

  // Live, ClinicalTrials.gov applies the other parameters beside each of these.
  it.each([
    '',
    ' , ',
    '(NCT00000104)',
    '"NCT00000104"',
    'AREA[NCTId]NCT00000104',
    'NCT00000104 OR NCT00000102',
    'NCT00000104;NCT00000102',
    'NCT00000104\u00a0NCT00000102',
    'NCT00000104.',
    'NCT0000010',
    'NCT000001040',
    'NCT00000104 melanoma',
  ])('does not read %j as IDs alone', (text) => {
    expect(isNctIdList(text)).toBe(false);
  });
});

describe('underFilters (#250)', () => {
  // Live, each of these parenthesized forms finds the studies and keeps the other parameters.
  it.each([
    ['NCT00000104', '(NCT00000104)'],
    ['nct00000104', '(nct00000104)'],
    ['NCT00000104,NCT00000102', '(NCT00000104,NCT00000102)'],
    ['NCT00000104 NCT00000102', '(NCT00000104 NCT00000102)'],
    ['NCT00000104,', '(NCT00000104,)'],
  ])('puts %j in parentheses', (text, sent) => {
    expect(underFilters(text)).toBe(sent);
    expect(isNctIdList(sent)).toBe(false);
  });

  // The other parameters already hold beside each of these, a phrase of two IDs included.
  it.each([
    '(NCT00000104)',
    '"NCT00000104 NCT00000102"',
    'NCT00000104 OR NCT00000102',
    'NCT00000104 melanoma',
    'melanoma',
    '',
  ])('leaves %j as given', (text) => {
    expect(underFilters(text)).toBe(text);
  });
});

describe('idLookupNotice (#250)', () => {
  const advice = 'Do this instead.';

  it('names the parameter whose IDs took the call over', () => {
    expect(
      idLookupNotice({ query: 'NCT00000104', conditionQuery: 'melanoma' }, false, advice),
    ).toBe(
      'query holds only NCT IDs, which ClinicalTrials.gov looks up by ID, ignoring every other filter in the call. Do this instead.',
    );
    expect(idLookupNotice({ titleQuery: 'NCT00000104' }, true, advice)).toContain('titleQuery');
  });

  it('says nothing for an ID alone, or for text that is not one', () => {
    expect(idLookupNotice({ query: 'NCT00000104' }, false, advice)).toBeUndefined();
    expect(idLookupNotice({ query: 'melanoma' }, true, advice)).toBeUndefined();
    expect(idLookupNotice({ query: '(NCT00000104)' }, true, advice)).toBeUndefined();
  });

  it('does not look for IDs in advancedFilter, which applies beside the rest', () => {
    expect(idLookupNotice({ advancedFilter: 'NCT00000104' }, true, advice)).toBeUndefined();
  });
});

describe('query text stays linear on caller-sized text', { timeout: 0 }, () => {
  const shapes: ReadonlyArray<[name: string, shape: (n: number) => string]> = [
    ...LINE_BREAK_SHAPES,
    ['one run of marks', (n) => `e${'\u0301\u0327'.repeat(n / 2)}`],
    ['runs of 30 marks', (n) => `e${'\u0301\u0327'.repeat(15)}`.repeat(n / 31)],
    ['accented words', (n) => 'Sjögren '.repeat(n / 8)],
    ['one accented word', (n) => 'ö'.repeat(n)],
    ['invisible characters', (n) => '\u200d\u2060'.repeat(n / 2)],
    ['NCT IDs', (n) => 'NCT00000104,'.repeat(n / 12)],
    ['separators', (n) => ', '.repeat(n / 2)],
    ['repeated open curly quotes', (n) => '“'.repeat(n)],
    ['repeated empty curly pairs', (n) => '“”'.repeat(n / 2)],
    ['repeated closed curly pairs', (n) => '“a” '.repeat(n / 4)],
    ['long unclosed curly quote', (n) => `“${'a'.repeat(n - 1)}`],
    ['curly quote with trailing backslashes', (n) => `“${'\\'.repeat(n - 2)}”`],
    ['curly quotes inside straight quotes', (n) => `"${'“a”'.repeat(n / 3)}"`],
  ];

  it.each(shapes)('toIndexedText: %s', (_name, shape) => {
    expectLinearGrowth(toIndexedText, shape);
  });

  it.each(shapes)('accentNotice: %s', (_name, shape) => {
    expectLinearGrowth((query) => accentNotice({ query }), shape);
  });

  it.each(shapes)('isNctIdList: %s', (_name, shape) => {
    expectLinearGrowth(isNctIdList, shape);
  });
});
