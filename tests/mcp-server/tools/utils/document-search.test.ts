/**
 * @fileoverview Tests for finding words in a PDF's text: what a term matches and
 * what it must not, the counts and pages of each term, the passages matches are
 * shown in, and growth no faster than the text or the term.
 * @module tests/mcp-server/tools/utils/document-search
 */

import { describe, expect, it } from 'vitest';
import { isSearchable, searchPages } from '@/mcp-server/tools/utils/document-search.js';
import { expectLinearGrowth, LINE_BREAK_SHAPES } from '../../../helpers/cpu-timing.js';

const matchesIn = (text: string, term: string) =>
  searchPages([{ page: 1, text }], [term], 0).terms[0]?.matches;

describe('what a term matches', () => {
  it.each([
    // Case, accents, quote style, line breaks, hyphens, and spaces are ignored.
    ['sample size', 'SAMPLE SIZE determination', 1],
    ['sample size', 'the sample\nsize was', 1],
    ['sample size', 'the sam-\nple size was', 1],
    ['sample size', 'the sam\u00adple size was', 1],
    ['noninferiority', 'a non-inferiority margin', 1],
    ['non-inferiority', 'a non\u2013inferiority or noninferiority margin', 2],
    ['Sjögren', 'Sjogren and Sjo\u0308gren', 2],
    ['Sjogren', 'Sjögren’s syndrome', 1],
    ["investigator's", 'the investigator’s judgement', 1],
    ['m2', '375 mg/m² per dose of m2', 2],
    ['efficacy', 'e\ufb03cacy endpoint', 1],
    // Quotation marks around a phrase are the caller's, not the document's.
    ['"sample size"', 'the sample size was', 1],
    ['“sample size”', 'the sample size was', 1],
    // Characters a pattern would read as syntax are themselves.
    ['p (two-sided) = 0.05', 'with p (two-sided) = 0.05.', 1],
    ['a.b', 'axb', 0],
    ['[C14]', 'the [C14] label', 1],
    ['dose*', 'dose escalation', 0],
    // A PDF that prints spaces inside words, or none between them.
    ['sample size', 'S a m pl e Si z e D et er mi n ati o n', 1],
    ['sample size', 'thesamplesizeforthestudyiscalculatedfrom', 1],
    ['interim analysis', 'Aninterimanalysiswillbeperformedafterhalf', 1],
  ])('%j in %j: %i', (term, text, matches) => {
    expect(matchesIn(text, term)).toBe(matches);
  });

  it.each([
    // The start of a word, or where letters and digits meet.
    ['endpoint', 'endpoint, endpoints, end-points', 3],
    ['blind', 'unblinded', 0],
    ['blind', 'a double-blind trial', 1],
    ['mg/kg', '10mg/kg or 10 mg/kg', 2],
    ['28 days', 'every28days', 1],
    // Three characters or fewer: whole words, and their plurals.
    ['ITT', 'the ITT population', 1],
    ['ITT', 'the committee permitted', 0],
    ['ITT', '(ITT)', 1],
    ['AE', 'AEs and an AE, not AESI', 2],
    ['arm', 'the arm, both arms, a pharmacy, and army', 2],
    ['mg', '10mg', 0],
    ['HA', 'she has HAs or HA', 2],
    ['IT', 'in its own IT system', 1],
    ['A', 'As planned, arm A', 1],
    ['WA', 'was in WA', 1],
  ])('starts and ends of words: %j in %j: %i', (term, text, matches) => {
    expect(matchesIn(text, term)).toBe(matches);
  });

  it.each([
    ['endpoints', 'the primary endpoint and endpoints', 2],
    ['AEs', 'an AE or SAEs or AEs', 2],
    ['treatment arms', 'each treatment arm', 1],
    ['biopsies', 'a biopsy', 1],
    ['exclusion criteria', 'exclusion criterion 4', 1],
    ['exclusion criterion', 'Exclusion Criteria:', 1],
    ['pregnant women', 'a pregnant woman', 1],
    ['criterion', 'a criterion and other criteria', 2],
    ['children', 'women of childbearing potential', 0],
    ['biopsy', 'two biopsies and a biopsy', 2],
    ['analysis', 'the analyses', 1],
    ['interim analyses', 'one interim analysis', 1],
    // An abbreviation that ends in s is no plural.
    ['AIDS', 'a first aid kit', 0],
    ['aids', 'a first aid kit', 0],
    ['aid', 'HIV/AIDS', 0],
    ['bias', 'BIA method', 0],
    ['diagnosis', 'diagnostic', 0],
  ])('singular and plural: %j in %j: %i', (term, text, matches) => {
    expect(matchesIn(text, term)).toBe(matches);
  });

  it.each([
    ['10-15', '10-15 mg, 10 – 15 mg, 10\n- 15 mg', 3],
    ['10-15', '1015', 0],
    ['1015', '10-15', 0],
    ['day 1', 'Day 1, Day 14, Day 106', 1],
    ['table 1', 'Table 1 and Table 10', 1],
    ['5 mg', '15 mg, 2.5 mg, 12.5 mg, 5 mg, 10/5 mg', 2],
    // A decimal written without its zero, against a point that ends a sentence.
    ['5 mg', 'take .5 mg, (.5 mg), <.5 mg, daily.5 mg', 1],
    // The comma of thousands, on either side.
    ['1500', 'a total of 1,500 participants', 1],
    ['1500 participants', 'a total of 1,500 participants', 1],
    ['1,500', 'a total of 1500 participants', 1],
    ['12000000', '12,000,000', 1],
    ['1500', '11,500 or 1,500.5 or 1,5001 or 1500.5', 0],
    ['1,500', '11,500 or 1,500.5 or 1,500,000', 0],
    ['1500', 'enrolled 1,500. Of these', 1],
    ['5 mg', '5mg, (5 mg), 5 mg.', 3],
    ['0.05', '<.05, (.05), =.05', 3],
    ['2015', 'January 1,2015', 1],
    ['12015', 'January 1,2015', 0],
    ['1200', 'at 1,200,300 cells', 0],
    ['1200300', 'at 1,200,300 cells', 1],
    ['2021', '2021.05.12', 1],
    ['1500', 'a hazard ratio of 1.500', 0],
    // A comma for the point is certain only before a zero: 0,12 can be two weeks of a list.
    ['0.05', 'α = 0,05', 1],
    ['0,05', 'alpha = 0.05', 1],
    ['0.12', 'weeks 0,12,24', 0],
    // A point that ends a sentence, leads to a page number, or stands before a footnote mark is no decimal.
    ['0.16', 'J Clin Oncol. 16: 1310', 0],
    ['0.5', 'dietary fat.\n5. To examine', 0],
    ['0.25', 'Schedule ........25, (SF-MPQ).25', 0],
    ['.16', 'J Clin Oncol. 16: 1310', 0],
    ['0.1', '10 min. - 1 hr', 0],
    // Sections under a section, and years in a citation.
    ['11.1', '11.1 Appendix, 11.1.3 Tests, 11.10', 2],
    ['5.1.1', 'Section 5.1.1.1', 1],
    ['2013', '1547691X.2013.839587, published in 2013.15 The', 2],
    ['100200', 'at 100, 200 mg', 0],
    ['100, 200', 'at 100,200 mg', 1],
    ['2019', 'in 2019,100 more', 1],
    ['0.05', 'p < .05, p < 0.05, p < 10.05, p < .055', 2],
    ['.05', 'p < .05, p < 0.05, p < 10.05', 2],
    ['5', 'Sample size ......5', 1],
    ['NCT04184622', 'NCT04184622', 1],
    ['500 patients', '1,500 patients', 0],
    ['500 patients', 'arms 1, 500 patients', 1],
    ['12', '12, 12.5, 112, 6.12.1', 1],
    ['12', '12,000', 0],
    ['2021', '12.05.2021', 1],
    ['section 5', 'section 5.2', 1],
    // Two numbers of a table are not one.
    ['week 48', 'Study Week 4 8 12 16', 0],
    ['4 8', 'Study Week 4 8 12 16', 1],
    ['week 12', 'Week 1\n2 patients', 0],
    ['COVID-19', 'COVID 19, COVID19, covid-19', 3],
    ['≥ 18', 'age ≥18 years, ≥ 18 years, ≥ 180, > 18', 2],
    ['≥ 18', 'BMI ≥ 18.5', 0],
    ['p = 0.05', 'p ≠ 0.05', 0],
    ['p = 0.05', 'p =\u0338 0.05', 0],
  ])('numbers and signs: %j in %j: %i', (term, text, matches) => {
    expect(matchesIn(text, term)).toBe(matches);
  });

  it('joins the digits of a page that prints a space inside every word', () => {
    const page =
      'A d os e of 1 0 0 m g is gi v e n at w e e k 1 2 a n d d os e es c al ati o n is all o w e d i n t his st u d y f or 2 0 0 m g';

    expect(matchesIn(page, '100 mg')).toBe(1);
    expect(matchesIn(page, 'week 12')).toBe(1);
    expect(matchesIn(page, '200 mg')).toBe(1);
  });

  it('holds an abbreviation to its capitals where a page shows no edge of a word', () => {
    const spaced =
      't h e c o m m itt e e a p p r o v e d a n I T T p o p ul ati o n a n d i t s s u b m itt e d pl a n f or t h e tri al';
    const joined = 'theethicscommitteeapprovedtheITTpopulationandthesubmittedplan';

    expect(matchesIn(spaced, 'ITT')).toBe(1);
    expect(matchesIn(joined, 'ITT')).toBe(1);
    // Typed in small letters, it could be any of them.
    expect(matchesIn(joined, 'itt')).toBe(3);
    // Edges in sight, case is ignored.
    expect(matchesIn('the itt population', 'ITT')).toBe(1);
  });

  it.each([
    ['安全性', '主要终点为安全性和有效性。', 1],
    ['安全', '安全性', 1],
    // Another letter, not an accented one: cancer is not liver.
    ['がん', '肺がん', 1],
    ['かん', '肺がん', 0],
    ['ความปลอดภัย', 'การประเมินความปลอดภัยของยา', 1],
    // Articles and particles are written onto the word.
    ['מטופל', 'המטופלים', 1],
    ['עמוד', 'עַמּוּד 3', 1],
    ['الدراسة', 'أهداف الدراسة', 1],
    ['임상시험', '본임상시험은', 1],
    ['환자', '환자는', 1],
    ['하', '한', 0],
    ['исследование', 'цель исследования, Исследование', 1],
  ])('other scripts: %j in %j: %i', (term, text, matches) => {
    expect(matchesIn(text, term)).toBe(matches);
  });

  it('counts a repeated term once per place', () => {
    expect(matchesIn('安安安安', '安安')).toBe(2);
    expect(matchesIn('dose dose dose', 'dose')).toBe(3);
  });

  it.each([
    ['≥', false],
    ['---', false],
    ['…', false],
    ['≥ 18', true],
    ['α', true],
    ['安', true],
  ])('takes %j as searchable: %s', (term, searchable) => {
    expect(isSearchable(term)).toBe(searchable);
  });
});

describe('counts and passages', () => {
  const lines = (from: number, to: number) =>
    Array.from({ length: to - from + 1 }, (_, i) => `line ${String.fromCharCode(96 + from + i)}`);
  const page = (at: Record<number, string>) =>
    lines(1, 20)
      .map((line, i) => at[i + 1] ?? line)
      .join('\n');

  it('reports each term apart, with its pages, and every passage in page order', () => {
    const found = searchPages(
      [
        { page: 3, text: page({ 5: 'the sample size', 15: 'a power of 90%' }) },
        { page: 4, text: page({}) },
        { page: 9, text: page({ 1: 'sample size and power' }) },
      ],
      ['sample size', 'power', 'futility'],
      1,
    );

    expect(found.terms).toEqual([
      { term: 'sample size', matches: 2, pages: [3, 9] },
      { term: 'power', matches: 2, pages: [3, 9] },
      { term: 'futility', matches: 0, pages: [] },
    ]);
    expect(found.passages).toEqual([
      { page: 3, terms: ['sample size'], matches: 1, text: 'line d\nthe sample size\nline f' },
      { page: 3, terms: ['power'], matches: 1, text: 'line n\na power of 90%\nline p' },
      {
        page: 9,
        terms: ['sample size', 'power'],
        matches: 2,
        text: 'sample size and power\nline b',
      },
    ]);
  });

  it('joins matches whose context touches and parts those a line further', () => {
    const at = (second: number) =>
      searchPages([{ page: 1, text: page({ 5: 'dose', [second]: 'dose' }) }], ['dose'], 2).passages;

    // Lines 3-7 and 8-12 touch; 3-7 and 9-13 leave line 8 out.
    expect(at(10)).toHaveLength(1);
    expect(at(10)[0]).toMatchObject({ matches: 2 });
    expect(at(10)[0]?.text.split('\n')).toHaveLength(10);
    expect(at(11)).toHaveLength(2);
  });

  it('keeps the whole of a match that runs over several lines', () => {
    const [passage] = searchPages(
      [{ page: 1, text: page({ 5: 'the statistical', 6: 'analysis', 7: 'plan says' }) }],
      ['statistical analysis plan'],
      0,
    ).passages;

    expect(passage).toEqual({
      page: 1,
      terms: ['statistical analysis plan'],
      matches: 1,
      text: 'the statistical\nanalysis\nplan says',
    });
  });

  it('counts a term inside another on its own, in one passage', () => {
    const found = searchPages(
      [{ page: 1, text: 'primary efficacy endpoint' }],
      ['primary efficacy endpoint', 'efficacy', 'endpoint'],
      0,
    );

    expect(found.terms.map(({ matches }) => matches)).toEqual([1, 1, 1]);
    expect(found.passages).toMatchObject([
      { matches: 3, terms: ['primary efficacy endpoint', 'efficacy', 'endpoint'] },
    ]);
  });

  it('does not find a phrase parted by a page break', () => {
    const found = searchPages(
      [
        { page: 1, text: 'the sample' },
        { page: 2, text: 'size was' },
      ],
      ['sample size', 'sample'],
      0,
    );

    expect(found.terms.map(({ matches }) => matches)).toEqual([0, 1]);
  });

  it('finds nothing for a term longer than the page', () => {
    expect(searchPages([{ page: 1, text: 'dose' }], ['dose '.repeat(5000)], 2)).toMatchObject({
      passages: [],
      terms: [{ matches: 0 }],
    });
  });

  it('shows whole pages for more context than a page has', () => {
    const text = page({ 5: 'dose' });

    expect(searchPages([{ page: 1, text }], ['dose'], 1e9).passages[0]?.text).toBe(text);
  });

  it('shows the lines as the page has them', () => {
    const text = '  • Dose:\t≥ 5 mg  \n\n`x` *y*';

    expect(searchPages([{ page: 1, text }], ['dose'], 5).passages[0]?.text).toBe(text);
  });
});

describe('caller-sized text', () => {
  const search = (term: string) => (text: string) => searchPages([{ page: 1, text }], [term], 2);
  const texts: Array<[string, string, (n: number) => string]> = [
    ['one letter run', 'aaaa', (n) => 'a'.repeat(n)],
    ['a digit and hyphens without end', '1-1', (n) => `1${' -'.repeat(n / 2)}`],
    ['a match on every line', 'dose', (n) => 'dose\n'.repeat(n / 5)],
    ...LINE_BREAK_SHAPES.map(([name, shape]): [string, string, (n: number) => string] => [
      name,
      'x',
      shape,
    ]),
  ];

  it.each(texts)(
    'stays linear on %s',
    (_name, term, shape) => {
      expectLinearGrowth(search(term), shape);
    },
    0,
  );

  it.each<[string, (n: number) => string]>([
    ['letters ending in a digit', (n) => `${'a'.repeat(n)}1`],
    ['a blank run', (n) => `a${' '.repeat(n)}b`],
  ])(
    'stays linear on a term of %s',
    (_name, shape) => {
      expectLinearGrowth((term) => [isSearchable(term), search(term)('a page')], shape);
    },
    0,
  );
});
