/**
 * @fileoverview Tests for which study fields group, and the tally of one over the studies read (#272).
 * @module tests/services/clinical-trials/study-groups
 */

import { describe, expect, it } from 'vitest';
import type { FieldIndexEntry } from '@/services/clinical-trials/field-search.js';
import {
  FieldTally,
  type GroupField,
  groupFieldOf,
  ungrouped,
} from '@/services/clinical-trials/study-groups.js';
import type { Study } from '@/services/clinical-trials/types.js';

/** A leaf as `/studies/metadata` describes it (types and paths captured 2026-12-27). */
const leaf = (
  piece: string,
  type: string,
  path: string,
  rest: Partial<FieldIndexEntry> = {},
): FieldIndexEntry => ({
  piece,
  type,
  path,
  name: path.split('.').pop() as string,
  sourceType: 'TEXT',
  ...rest,
});

const inArray = { hasArrayAncestor: true };

const COUNTRY: GroupField = {
  piece: 'LocationCountry',
  path: 'protocolSection.contactsLocationsModule.locations.country',
  multiValued: true,
};
const KEYWORD: GroupField = {
  piece: 'Keyword',
  path: 'protocolSection.conditionsModule.keywords',
  multiValued: true,
};
const START: GroupField = {
  piece: 'StartDate',
  path: 'protocolSection.statusModule.startDateStruct.date',
  interval: 'year',
};
const SPONSOR: GroupField = {
  piece: 'LeadSponsorName',
  path: 'protocolSection.sponsorCollaboratorsModule.leadSponsor.name',
};

const inCountries = (...countries: string[]): Study =>
  ({
    protocolSection: {
      contactsLocationsModule: { locations: countries.map((country) => ({ country })) },
    },
  }) as Study;
const withKeywords = (...keywords: string[]): Study =>
  ({ protocolSection: { conditionsModule: { keywords } } }) as Study;
const startedOn = (date: string): Study =>
  ({ protocolSection: { statusModule: { startDateStruct: { date } } } }) as Study;
const runBy = (name: string): Study =>
  ({ protocolSection: { sponsorCollaboratorsModule: { leadSponsor: { name } } } }) as Study;

function tally(field: GroupField, studies: Study[], limit = 25) {
  const counted = new FieldTally(field);
  for (const study of studies) counted.add(study);
  return counted.breakdown(limit);
}

describe('which leaves group (#272)', () => {
  it.each([
    ['LeadSponsorName', 'text', {}, {}],
    ['LeadSponsorClass', 'AgencyClass', {}, {}],
    ['MinimumAge', 'NormalizedTime', {}, {}],
    ['HasResults', 'boolean', {}, {}],
    ['Phase', 'Phase[]', {}, { multiValued: true }],
    ['Condition', 'text[]', {}, { multiValued: true }],
    ['LocationCountry', 'text', inArray, { multiValued: true }],
    ['LocationCity', 'GeoName', inArray, { multiValued: true }],
    ['StartDate', 'PartialDate', {}, { interval: 'year' }],
    ['VersionHolder', 'NormalizedDate', {}, { interval: 'year' }],
    ['LargeDocUploadDate', 'DateTimeMinutes', inArray, { interval: 'year', multiValued: true }],
  ] as const)('%s (%s)', (piece, type, rest, grouping) => {
    const entry = leaf(piece, type, 'section.module.field', rest);

    expect(ungrouped(entry)).toBeUndefined();
    expect(groupFieldOf(entry)).toEqual({ piece, path: 'section.module.field', ...grouping });
  });

  it.each([
    [
      'BriefSummary',
      'markup',
      'is free text, which rarely repeats between studies; count the studies with a word in it instead, one call each, as advancedFilter AREA[BriefSummary]funding does',
      'AREA[BriefSummary]funding',
    ],
    [
      'EnrollmentCount',
      'integer',
      'is a number; count ranges of it instead, one call each, as advancedFilter AREA[EnrollmentCount]RANGE[100, 499] does',
      'AREA[EnrollmentCount]RANGE[100, 499]',
    ],
    [
      'LargeDocSize',
      'long',
      'is a number; count ranges of it instead, one call each, as advancedFilter AREA[LargeDocSize]RANGE[100, 499] does',
      'AREA[LargeDocSize]RANGE[100, 499]',
    ],
    [
      'NCTId',
      'nct',
      'holds NCT IDs, which identify single studies; list them instead, as clinicaltrials_search_studies with fields=["NCTId"] does',
      'fields=["NCTId"]',
    ],
    [
      'NCTIdAlias',
      'nct[]',
      'holds NCT IDs, which identify single studies; list them instead, as clinicaltrials_search_studies with fields=["NCTIdAlias"] does',
      'fields=["NCTIdAlias"]',
    ],
    [
      'LocationGeoPoint',
      'GeoPoint',
      'holds coordinates; group by LocationCity, LocationState, or LocationCountry instead',
      undefined,
    ],
  ])('refuses %s (%s), saying why and what to do instead', (piece, type, reason, argument) => {
    const refused = ungrouped(leaf(piece, type, 'section.module.field'));

    expect(refused?.reason).toBe(reason);
    expect(refused?.argument).toBe(argument);
  });
});

describe('FieldTally (#272)', () => {
  it('counts a study once for each country it has sites in', () => {
    expect(tally(COUNTRY, [inCountries('United States', 'United States', 'Canada')])).toEqual({
      field: 'LocationCountry',
      multiValued: true,
      distinctValues: 2,
      missingCount: 0,
      otherCount: 0,
      groups: [
        { value: 'Canada', count: 1 },
        { value: 'United States', count: 1 },
      ],
    });
  });

  it('reads values past nested arrays, as posted results hold them', () => {
    const units: GroupField = {
      piece: 'OutcomeMeasurementValue',
      path: 'resultsSection.outcomeMeasuresModule.outcomeMeasures.classes.categories.measurements.value',
      multiValued: true,
    };
    const measured = (...values: string[][]): Study =>
      ({
        resultsSection: {
          outcomeMeasuresModule: {
            outcomeMeasures: values.map((of) => ({
              classes: [
                { categories: [{ measurements: of.map((value) => ({ value })) }] },
                { categories: [{}, { measurements: [{ value: 'NA' }] }] },
              ],
            })),
          },
        },
      }) as unknown as Study;

    expect(tally(units, [measured(['4', '4'], ['9']), measured(['4'])])).toMatchObject({
      distinctValues: 3,
      groups: [
        { value: '4', count: 2 },
        { value: 'NA', count: 2 },
        { value: '9', count: 1 },
      ],
    });
  });

  it('merges spellings that differ only in letter case, shown in the commonest', () => {
    const studies = [withKeywords('obesity', 'Obesity', 'Obesity'), withKeywords('OBESITY')];

    expect(tally(KEYWORD, studies)).toMatchObject({
      distinctValues: 1,
      groups: [{ value: 'Obesity', count: 2 }],
    });
  });

  it('shows the first in code-unit order of two spellings as common as each other', () => {
    expect(tally(KEYWORD, [withKeywords('pain'), withKeywords('Pain')]).groups).toEqual([
      { value: 'Pain', count: 2 },
    ]);
  });

  it('keeps values apart that differ by more than letter case', () => {
    const studies = [runBy('Pfizer'), runBy('Pfizer Inc.'), runBy('Côte'), runBy('Cote')];

    expect(tally(SPONSOR, studies).distinctValues).toBe(4);
  });

  it('counts a date by its year, whatever its precision', () => {
    expect(tally(START, [startedOn('2015-03'), startedOn('2015-03-14')])).toEqual({
      field: 'StartDate',
      interval: 'year',
      distinctValues: 1,
      missingCount: 0,
      otherCount: 0,
      groups: [{ value: '2015', count: 2 }],
    });
  });

  it('chooses the years with the most studies, and lists them in year order', () => {
    const studies = [
      ...Array.from({ length: 4 }, () => startedOn('2025-01')),
      startedOn('2100-01'),
      ...Array.from({ length: 5 }, () => startedOn('2024-06-01')),
    ];

    expect(tally(START, studies, 2)).toMatchObject({
      distinctValues: 3,
      otherCount: 1,
      groups: [
        { value: '2024', count: 5 },
        { value: '2025', count: 4 },
      ],
    });
  });

  it('breaks ties alphabetically with capitals first, before the cut', () => {
    const studies = [runBy('b'), runBy('a'), runBy('B2'), runBy('Top'), runBy('Top')];

    expect(tally(SPONSOR, studies).groups.map((g) => g.value)).toEqual(['Top', 'B2', 'a', 'b']);
    expect(tally(SPONSOR, studies, 2)).toMatchObject({
      distinctValues: 4,
      otherCount: 2,
      groups: [
        { value: 'Top', count: 2 },
        { value: 'B2', count: 1 },
      ],
    });
  });

  it('counts in otherCount the studies with none of the listed values, not the values left out', () => {
    const studies = [
      inCountries('United States'),
      inCountries('United States'),
      inCountries('United States', 'France'),
      inCountries('France', 'Spain', 'Italy'),
      inCountries(),
    ];

    expect(tally(COUNTRY, studies, 1)).toEqual({
      field: 'LocationCountry',
      multiValued: true,
      distinctValues: 4,
      missingCount: 1,
      otherCount: 1,
      groups: [{ value: 'United States', count: 3 }],
    });
  });

  it('counts a study without the module, the field, or any entry of it as missing', () => {
    const studies = [
      {} as Study,
      { protocolSection: {} } as Study,
      { protocolSection: { conditionsModule: {} } } as Study,
      withKeywords(),
      { protocolSection: { conditionsModule: { keywords: null } } } as unknown as Study,
      withKeywords('pain'),
    ];

    expect(tally(KEYWORD, studies)).toMatchObject({
      distinctValues: 1,
      missingCount: 5,
      otherCount: 0,
      groups: [{ value: 'pain', count: 1 }],
    });
  });

  it('counts false as a value and an absent boolean as missing', () => {
    const field: GroupField = { piece: 'HasResults', path: 'hasResults' };
    const studies = [{ hasResults: false }, { hasResults: true }, { hasResults: false }, {}];

    expect(tally(field, studies as Study[])).toMatchObject({
      missingCount: 1,
      groups: [
        { value: 'false', count: 2 },
        { value: 'true', count: 1 },
      ],
    });
  });

  it('answers no studies with zeros and no groups', () => {
    expect(tally(SPONSOR, [])).toEqual({
      field: 'LeadSponsorName',
      distinctValues: 0,
      missingCount: 0,
      otherCount: 0,
      groups: [],
    });
  });

  it('keeps hostile values as data', () => {
    const values = ['__proto__', 'constructor', 'a|b *c*', 'two\nlines', 'toString'];

    expect(tally(SPONSOR, [...values, '__proto__'].map(runBy))).toMatchObject({
      distinctValues: 5,
      otherCount: 0,
      groups: [
        { value: '__proto__', count: 2 },
        { value: 'a|b *c*', count: 1 },
        { value: 'constructor', count: 1 },
        { value: 'toString', count: 1 },
        { value: 'two\nlines', count: 1 },
      ],
    });
  });

  it('gives each limit its own answer from one tally', () => {
    const counted = new FieldTally(SPONSOR);
    for (const name of ['A', 'A', 'B', 'C']) counted.add(runBy(name));

    expect(counted.breakdown(1)).toMatchObject({ otherCount: 2, distinctValues: 3 });
    expect(counted.breakdown(3)).toMatchObject({ otherCount: 0, distinctValues: 3 });
    expect(counted.breakdown(1_000_000).groups).toHaveLength(3);
  });
});
