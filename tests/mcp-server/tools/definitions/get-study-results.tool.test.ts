/**
 * @fileoverview Tests for clinicaltrials_get_study_results tool.
 * @module tests/mcp-server/tools/definitions/get-study-results.tool
 */

import { z } from '@cyanheads/mcp-ts-core';
import {
  JsonRpcErrorCode,
  McpError,
  notFound,
  rateLimited,
  requestCancelled,
  serviceUnavailable,
  timeout,
} from '@cyanheads/mcp-ts-core/errors';
import { createMockContext, type MockContextLogger } from '@cyanheads/mcp-ts-core/testing';
import { runToolContract } from '@cyanheads/mcp-ts-core/testing/vitest';
import { beforeEach, describe, expect, it, vi } from 'vitest';

const { mockGetService } = vi.hoisted(() => ({
  mockGetService: vi.fn(),
}));

vi.mock('@/services/clinical-trials/clinical-trials-service.js', () => ({
  getClinicalTrialsService: mockGetService,
}));

import { getStudyResults } from '@/mcp-server/tools/definitions/get-study-results.tool.js';
import { formatReferenceLines, oneLine } from '@/mcp-server/tools/utils/format-helpers.js';
import type { RawStudyShape } from '@/services/clinical-trials/types.js';
import { readMarkdown } from '../../../helpers/commonmark.js';
import { expectLinearGrowth, LINE_BREAK_SHAPES } from '../../../helpers/cpu-timing.js';
import {
  loadStudyFixture,
  missingBooleanLeaves,
  missingLeaves,
} from '../../../helpers/format-parity.js';
import { completeRecord, MARKDOWN_LOOKALIKES, misreadLines } from '../../../helpers/plain-text.js';

const SECTIONS = ['outcomes', 'adverseEvents', 'participantFlow', 'baseline', 'moreInfo'] as const;

type ResultsOutput = Parameters<NonNullable<typeof getStudyResults.format>>[0];

/** The rendered `content[]` text of a results payload. */
const renderResults = (output: ResultsOutput) =>
  (getStudyResults.format!(output)[0] as { text: string }).text;

/** Read the recovery hint off a `runToolContract` error envelope. */
function wireRecoveryHint(result: { structuredContent?: unknown }): string | undefined {
  const error = (
    result.structuredContent as { error?: { data?: { recovery?: { hint?: string } } } }
  ).error;
  return error?.data?.recovery?.hint;
}

function makeStudy(
  nctId: string,
  hasResults: boolean,
  resultsSection?: Record<string, Record<string, unknown>>,
  nctIdAliases?: string[],
): RawStudyShape {
  return {
    hasResults,
    protocolSection: {
      identificationModule: {
        nctId,
        briefTitle: `Study ${nctId}`,
        ...(nctIdAliases ? { nctIdAliases } : {}),
      },
    },
    ...(resultsSection !== undefined ? { resultsSection } : {}),
  };
}

/**
 * Each item as it renders on `content[]`: the bullet line plus its indented
 * continuation lines. Every renderer here indents an item's continuation by two
 * spaces and nothing else, so the first unindented line ends the item. Used to
 * compare a paged walk against the unpaged call item-for-item — counts and
 * titles are not enough, since a study can repeat an outcome title or an event
 * term within one list.
 */
function renderedItems(text: string, bullet: RegExp): string[] {
  const items: string[] = [];
  let current: string[] | undefined;
  for (const line of text.split('\n')) {
    if (bullet.test(line)) {
      if (current) items.push(current.join('\n'));
      current = [line];
    } else if (current) {
      if (line.startsWith('  ')) current.push(line);
      else {
        items.push(current.join('\n'));
        current = undefined;
      }
    }
  }
  if (current) items.push(current.join('\n'));
  return items;
}

/** Bullet shapes the renderers emit, one per list the bounds can page. */
const BULLETS = {
  other: /^- Other term /,
  outcome: /^- \*\*Outcome /,
  serious: /^- Serious term /,
} as const;

type StudyReference = NonNullable<
  NonNullable<NonNullable<RawStudyShape['protocolSection']>['referencesModule']>['references']
>[number];

/** Give a study record a referencesModule, as the batch and the per-ID record both carry it (#204). */
function withReferences(study: RawStudyShape, references: StudyReference[]): RawStudyShape {
  return {
    ...study,
    protocolSection: { ...study.protocolSection, referencesModule: { references } },
  };
}

/** RESULT references as the live registry returns them (#204). */
const RESULT_REFERENCES = {
  /** NCT03288740's one result publication. */
  semaglutide: {
    pmid: '33159658',
    type: 'RESULT',
    citation:
      'Shi A, Xie P, Nielsen LL, Skjoth TV, He X, Haugaard SP. Pharmacokinetics, Safety and Tolerability of Once-Weekly Subcutaneous Semaglutide in Healthy Chinese Subjects: A Double-Blind, Phase 1, Randomized Controlled Trial. Adv Ther. 2021 Jan;38(1):550-561. doi: 10.1007/s12325-020-01548-y. Epub 2020 Nov 7.',
  },
  /** NCT01250223's first, a conference abstract with no PMID. */
  noPmid: {
    type: 'RESULT',
    citation:
      'Federico M, Bellei M, Pro B, Lopez-Guillermo A, Marcheselli L, Trneny M, Soubeyran P, MCLaughlin P, Pileri S, Solal-Céligny P on behalf of the F2 study. Revalidation of FLIPI in patients with Follicular Lymphoma (FL) registered in the F2 study and treated upfront with immunochemotherapy. J Clin Oncol 25(18s), 2007. Abstr 8008.',
  },
  /** NCT02928783's retracted one. */
  retracted: {
    pmid: '17039348',
    type: 'RESULT',
    citation:
      'Suttner S, Schollhorn T, Boldt J, Mayer J, Rohm KD, Lang K, Piper SN. Noninvasive assessment of cardiac output using thoracic electrical bioimpedance in hemodynamically stable and unstable patients after cardiac surgery: a comparison with pulmonary artery thermodilution. Intensive Care Med. 2006 Dec;32(12):2053-8. doi: 10.1007/s00134-006-0409-x. Epub 2006 Oct 13.',
    retractions: [{ pmid: '21604011', source: 'Intensive Care Med. 2011 Jul;37(7):1232' }],
  },
} satisfies Record<string, StudyReference>;

/** The three RESULT references above interleaved with the kinds a study's publications leave out. */
const MIXED_REFERENCES: StudyReference[] = [
  RESULT_REFERENCES.semaglutide,
  { pmid: '41174235', type: 'BACKGROUND', citation: 'A background paper.' },
  RESULT_REFERENCES.noPmid,
  { pmid: '20000001', type: 'DERIVED', citation: 'A paper indexed by NCT number.' },
  RESULT_REFERENCES.retracted,
];

/** What MIXED_REFERENCES yields as resultPublications: the RESULT entries, in order, without their type. */
const MIXED_PUBLICATIONS = [
  { pmid: '33159658', citation: RESULT_REFERENCES.semaglutide.citation },
  { citation: RESULT_REFERENCES.noPmid.citation },
  {
    pmid: '17039348',
    citation: RESULT_REFERENCES.retracted.citation,
    retractions: [{ pmid: '21604011', source: 'Intensive Care Med. 2011 Jul;37(7):1232' }],
  },
];

describe('getStudyResults', () => {
  const mockService = { getStudiesBatch: vi.fn(), getStudy: vi.fn() };

  beforeEach(() => {
    vi.clearAllMocks();
    mockGetService.mockReturnValue(mockService as never);
  });

  /**
   * An outcome measure with a populated classes tree — a bound must drop whole
   * measures, never flatten the ones that survive.
   */
  const outcomeMeasure = (n: number) => ({
    type: n === 1 ? 'PRIMARY' : 'SECONDARY',
    title: `Outcome ${n}`,
    paramType: 'MEAN',
    unitOfMeasure: 'units',
    groups: [{ id: 'OG000', title: `Arm ${n}` }],
    classes: [
      {
        title: `Class ${n}A`,
        categories: [
          { title: `Category ${n}A1`, measurements: [{ groupId: 'OG000', value: `${n}.1` }] },
        ],
      },
      {
        title: `Class ${n}B`,
        categories: [
          { title: `Category ${n}B1`, measurements: [{ groupId: 'OG000', value: `${n}.2` }] },
        ],
      },
    ],
    analyses: [{ statisticalMethod: `Method ${n}`, pValue: `0.0${n}` }],
  });

  const adverseEvent = (kind: string, n: number) => ({
    term: `${kind} term ${n}`,
    organSystem: `${kind} system ${n}`,
    stats: [{ groupId: 'EG000', numAffected: n, numAtRisk: 100 }],
  });

  const resultsStudy = (outcomes: number, serious: number, other: number) =>
    makeStudy('NCT12345678', true, {
      outcomeMeasuresModule: {
        outcomeMeasures: Array.from({ length: outcomes }, (_, i) => outcomeMeasure(i + 1)),
      },
      adverseEventsModule: {
        timeFrame: '12 months',
        eventGroups: [{ id: 'EG000', title: 'All participants' }],
        seriousEvents: Array.from({ length: serious }, (_, i) => adverseEvent('Serious', i + 1)),
        otherEvents: Array.from({ length: other }, (_, i) => adverseEvent('Other', i + 1)),
      },
    });

  /** Drive one call through parse → handler → format against a single study. */
  const runTool = async (extra: Record<string, unknown>, study: RawStudyShape) => {
    mockService.getStudiesBatch.mockResolvedValue([study]);
    const ctx = createMockContext({ errors: getStudyResults.errors });
    const input = getStudyResults.input!.parse({ nctIds: 'NCT12345678', ...extra });
    const result = await getStudyResults.handler(input, ctx);
    return {
      result,
      entry: result.results[0]!,
      text: (getStudyResults.format!(result)[0] as { text: string }).text,
    };
  };

  describe('input validation', () => {
    it('accepts a single NCT ID string', () => {
      const input = getStudyResults.input!.parse({ nctIds: 'NCT12345678' });
      expect(input.nctIds).toBe('NCT12345678');
    });

    it('accepts an array of NCT IDs', () => {
      const input = getStudyResults.input!.parse({
        nctIds: ['NCT12345678', 'NCT87654321'],
      });
      expect(input.nctIds).toEqual(['NCT12345678', 'NCT87654321']);
    });

    it('rejects invalid NCT ID', () => {
      expect(() => getStudyResults.input!.parse({ nctIds: 'INVALID' })).toThrow();
    });

    it('rejects array with invalid NCT ID', () => {
      expect(() => getStudyResults.input!.parse({ nctIds: ['NCT12345678', 'BAD'] })).toThrow();
    });

    it('accepts up to 500 NCT ID entries and rejects 501 (#153)', () => {
      const ids = (n: number) =>
        Array.from({ length: n }, (_, i) => `NCT${String(i).padStart(8, '0')}`);
      expect(getStudyResults.input!.parse({ nctIds: ids(21) }).nctIds).toHaveLength(21);
      expect(getStudyResults.input!.parse({ nctIds: ids(500) }).nctIds).toHaveLength(500);
      expect(() => getStudyResults.input!.parse({ nctIds: ids(501) })).toThrow();
    });

    it('counts the 500 ceiling in raw entries, duplicates included (#153)', () => {
      // 21 distinct IDs padded with repeats to 501 entries: the ceiling is on
      // what the caller sent, so this is rejected like 501 distinct IDs.
      const distinct = Array.from({ length: 21 }, (_, i) => `NCT${String(i).padStart(8, '0')}`);
      const padded = [...distinct, ...Array.from({ length: 480 }, () => distinct[0]!)];
      expect(padded).toHaveLength(501);
      expect(() => getStudyResults.input!.parse({ nctIds: padded })).toThrow();
    });

    it('advertises the 500-entry ceiling and no ceiling on the output-only limits (#153)', () => {
      const props = (
        z.toJSONSchema(getStudyResults.input!) as unknown as {
          properties: Record<
            string,
            {
              anyOf?: Array<{ type?: string; maxItems?: number }>;
              maximum?: number;
              minimum?: number;
            }
          >;
        }
      ).properties;
      const arrayArm = props.nctIds?.anyOf?.find((arm) => arm.type === 'array');
      expect(arrayArm?.maxItems).toBe(500);
      // `.int()` alone serializes Zod's safe-integer bound; nothing tighter.
      for (const key of ['outcomeLimit', 'adverseEventLimit']) {
        expect(props[key]?.maximum ?? Number.MAX_SAFE_INTEGER).toBe(Number.MAX_SAFE_INTEGER);
        expect(props[key]?.minimum).toBe(1);
      }
    });

    it('accepts outcomeLimit and adverseEventLimit past their former ceilings (#153)', () => {
      const input = getStudyResults.input!.parse({
        nctIds: 'NCT12345678',
        outcomeLimit: 101,
        adverseEventLimit: 501,
      });
      expect(input).toMatchObject({ outcomeLimit: 101, adverseEventLimit: 501 });
      expect(
        getStudyResults.input!.parse({
          nctIds: 'NCT12345678',
          outcomeLimit: 1_000_000,
          adverseEventLimit: 1_000_000,
        }),
      ).toMatchObject({ outcomeLimit: 1_000_000, adverseEventLimit: 1_000_000 });
    });

    it('accepts valid sections enum', () => {
      const input = getStudyResults.input!.parse({
        nctIds: 'NCT12345678',
        sections: 'outcomes',
      });
      expect(input.sections).toBe('outcomes');
    });

    it('accepts array of sections', () => {
      const input = getStudyResults.input!.parse({
        nctIds: 'NCT12345678',
        sections: ['outcomes', 'adverseEvents'],
      });
      expect(input.sections).toEqual(['outcomes', 'adverseEvents']);
    });

    it('rejects invalid section names', () => {
      expect(() =>
        getStudyResults.input!.parse({
          nctIds: 'NCT12345678',
          sections: 'invalidSection',
        }),
      ).toThrow();
    });

    it('accepts the moreInfo section', () => {
      const input = getStudyResults.input!.parse({
        nctIds: 'NCT12345678',
        sections: 'moreInfo',
      });
      expect(input.sections).toBe('moreInfo');
    });

    it('defaults summary to false', () => {
      const input = getStudyResults.input!.parse({ nctIds: 'NCT12345678' });
      expect(input.summary).toBe(false);
    });
  });

  describe('handler', () => {
    it('extracts results sections from a study with results', async () => {
      const study = makeStudy('NCT12345678', true, {
        outcomeMeasuresModule: {
          outcomeMeasures: [{ type: 'PRIMARY', title: 'Outcome 1' }],
        },
        adverseEventsModule: { timeFrame: '12 months' },
        participantFlowModule: { groups: [] },
        baselineCharacteristicsModule: { groups: [] },
      });
      mockService.getStudiesBatch.mockResolvedValue([study]);

      const ctx = createMockContext({ errors: getStudyResults.errors });
      const input = getStudyResults.input!.parse({ nctIds: 'NCT12345678' });
      const result = await getStudyResults.handler(input, ctx);

      expect(result.results).toHaveLength(1);
      expect(result.results[0]!.hasResults).toBe(true);
      expect(result.results[0]!.outcomes).toEqual([{ type: 'PRIMARY', title: 'Outcome 1' }]);
      expect(result.results[0]!.adverseEvents).toBeDefined();
      expect(result.results[0]!.participantFlow).toBeDefined();
      expect(result.results[0]!.baseline).toBeDefined();
    });

    it('tracks studies without results', async () => {
      mockService.getStudiesBatch.mockResolvedValue([makeStudy('NCT12345678', false)]);

      const ctx = createMockContext({ errors: getStudyResults.errors });
      const input = getStudyResults.input!.parse({ nctIds: 'NCT12345678' });
      const result = await getStudyResults.handler(input, ctx);

      expect(result.results[0]!.hasResults).toBe(false);
      expect(result.studiesWithoutResults).toEqual(['NCT12345678']);
    });

    it('filters to requested sections only', async () => {
      const study = makeStudy('NCT12345678', true, {
        outcomeMeasuresModule: { outcomeMeasures: [{ title: 'X' }] },
        adverseEventsModule: { timeFrame: '6 months' },
        participantFlowModule: { groups: [] },
        baselineCharacteristicsModule: { groups: [] },
      });
      mockService.getStudiesBatch.mockResolvedValue([study]);

      const ctx = createMockContext({ errors: getStudyResults.errors });
      const input = getStudyResults.input!.parse({
        nctIds: 'NCT12345678',
        sections: 'outcomes',
      });
      const result = await getStudyResults.handler(input, ctx);

      expect(result.results[0]!.outcomes).toBeDefined();
      expect(result.results[0]!.adverseEvents).toBeUndefined();
      expect(result.results[0]!.participantFlow).toBeUndefined();
      expect(result.results[0]!.baseline).toBeUndefined();
    });

    it('handles multiple sections filter', async () => {
      const study = makeStudy('NCT12345678', true, {
        outcomeMeasuresModule: { outcomeMeasures: [{ title: 'X' }] },
        adverseEventsModule: { timeFrame: '6 months' },
        participantFlowModule: { groups: [] },
        baselineCharacteristicsModule: { groups: [] },
      });
      mockService.getStudiesBatch.mockResolvedValue([study]);

      const ctx = createMockContext({ errors: getStudyResults.errors });
      const input = getStudyResults.input!.parse({
        nctIds: 'NCT12345678',
        sections: ['outcomes', 'baseline'],
      });
      const result = await getStudyResults.handler(input, ctx);

      expect(result.results[0]!.outcomes).toBeDefined();
      expect(result.results[0]!.baseline).toBeDefined();
      expect(result.results[0]!.adverseEvents).toBeUndefined();
      expect(result.results[0]!.participantFlow).toBeUndefined();
    });

    it('summarizes outcomes in summary mode', async () => {
      const study = makeStudy('NCT12345678', true, {
        outcomeMeasuresModule: {
          outcomeMeasures: [
            {
              type: 'PRIMARY',
              title: 'Overall Survival',
              timeFrame: '24 months',
              paramType: 'MEDIAN',
              unitOfMeasure: 'months',
              reportingStatus: 'POSTED',
              groups: [{ id: 'G1' }, { id: 'G2' }],
              classes: [{ id: 'C1' }],
            },
          ],
        },
      });
      mockService.getStudiesBatch.mockResolvedValue([study]);

      const ctx = createMockContext({ errors: getStudyResults.errors });
      const input = getStudyResults.input!.parse({
        nctIds: 'NCT12345678',
        sections: 'outcomes',
        summary: true,
      });
      const result = await getStudyResults.handler(input, ctx);
      const outcome = result.results[0]!.outcomes![0]!;

      expect(outcome.type).toBe('PRIMARY');
      expect(outcome.title).toBe('Overall Survival');
      expect(outcome.groupCount).toBe(2);
      expect(outcome.classCount).toBe(1);
      // Full data arrays should NOT be present in summary
      expect(outcome.groups).toBeUndefined();
      expect(outcome.classes).toBeUndefined();
    });

    it('summarizes adverse events in summary mode', async () => {
      const study = makeStudy('NCT12345678', true, {
        adverseEventsModule: {
          timeFrame: '12 months',
          eventGroups: [{ id: 'G1' }],
          seriousEvents: [{ term: 'Death' }],
          otherEvents: [{ term: 'Headache' }, { term: 'Nausea' }],
        },
      });
      mockService.getStudiesBatch.mockResolvedValue([study]);

      const ctx = createMockContext({ errors: getStudyResults.errors });
      const input = getStudyResults.input!.parse({
        nctIds: 'NCT12345678',
        sections: 'adverseEvents',
        summary: true,
      });
      const result = await getStudyResults.handler(input, ctx);
      const ae = result.results[0]!.adverseEvents!;

      expect(ae.timeFrame).toBe('12 months');
      expect(ae.groupCount).toBe(1);
      expect(ae.seriousEventCount).toBe(1);
      expect(ae.otherEventCount).toBe(2);
      // topEvents lists every serious + other term (no stats here → 0 affected).
      expect(ae.topEvents).toHaveLength(3);
    });

    it('ranks topEvents by participants affected in their largest group (#61, #137)', async () => {
      const study = makeStudy('NCT02130466', true, {
        adverseEventsModule: {
          timeFrame: '3 years',
          eventGroups: [
            { id: 'G1', title: 'Placebo' },
            { id: 'G2', title: 'Drug' },
          ],
          seriousEvents: [
            {
              term: 'Anaemia',
              organSystem: 'Blood and lymphatic system disorders',
              stats: [
                { groupId: 'G1', numAffected: 5, numAtRisk: 100 },
                { groupId: 'G2', numAffected: 12, numAtRisk: 100 },
              ],
            },
          ],
          otherEvents: [
            {
              term: 'Headache',
              organSystem: 'Nervous system disorders',
              stats: [
                { groupId: 'G1', numAffected: 30, numAtRisk: 100 },
                { groupId: 'G2', numAffected: 40, numAtRisk: 100 },
              ],
            },
          ],
        },
      });
      mockService.getStudiesBatch.mockResolvedValue([study]);

      const ctx = createMockContext({ errors: getStudyResults.errors });
      const input = getStudyResults.input!.parse({
        nctIds: 'NCT02130466',
        sections: 'adverseEvents',
        summary: true,
      });
      const result = await getStudyResults.handler(input, ctx);
      const topEvents = result.results[0]!.adverseEvents!.topEvents as Array<{
        term: string;
        organSystem: string;
        kind: string;
        byGroup: Array<{ groupId: string; numAffected: number; numAtRisk: number }>;
      }>;

      expect(topEvents).toHaveLength(2);
      // Headache (40 in its largest group) outranks Anaemia (12).
      expect(topEvents[0]).toEqual({
        term: 'Headache',
        organSystem: 'Nervous system disorders',
        kind: 'other',
        byGroup: [
          { groupId: 'G1', numAffected: 30, numAtRisk: 100 },
          { groupId: 'G2', numAffected: 40, numAtRisk: 100 },
        ],
      });
      // The roster the rows are keyed against; these groups publish no totals, so each stays id and title.
      expect(result.results[0]!.adverseEvents!.eventGroups).toEqual([
        { id: 'G1', title: 'Placebo' },
        { id: 'G2', title: 'Drug' },
      ]);
      expect(topEvents[1]).toMatchObject({ term: 'Anaemia', kind: 'serious' });
      expect(topEvents[1]!.byGroup.map((s) => s.numAffected)).toEqual([5, 12]);
      // Raw event arrays must not leak into summary mode.
      expect(result.results[0]!.adverseEvents!.seriousEvents).toBeUndefined();
    });

    it('caps topEvents at 20 entries ranked by affected count (#61)', async () => {
      const otherEvents = Array.from({ length: 30 }, (_, i) => ({
        term: `Event ${i}`,
        stats: [{ groupId: 'G1', numAffected: i, numAtRisk: 100 }],
      }));
      const study = makeStudy('NCT02130466', true, {
        adverseEventsModule: { eventGroups: [{ id: 'G1' }], otherEvents },
      });
      mockService.getStudiesBatch.mockResolvedValue([study]);

      const ctx = createMockContext({ errors: getStudyResults.errors });
      const input = getStudyResults.input!.parse({
        nctIds: 'NCT02130466',
        sections: 'adverseEvents',
        summary: true,
      });
      const result = await getStudyResults.handler(input, ctx);
      const topEvents = result.results[0]!.adverseEvents!.topEvents as Array<{ term: string }>;
      expect(topEvents).toHaveLength(20);
      expect(topEvents[0]!.term).toBe('Event 29');
    });

    describe('topEvents keep each event group separate (#137)', () => {
      /**
       * KEYNOTE-189's event groups (NCT02578680). EG002–EG004 are drawn from the
       * participants of EG000/EG001, so the five groups overlap: their at-risk
       * counts sum to 702 against 607 treated participants.
       */
      const keynoteGroups = [
        {
          id: 'EG000',
          title:
            'Pembrolizumab+Pemetrexed+Platinum Chemotherapy Followed by Pembrolizumab+Pemetrexed',
        },
        { id: 'EG001', title: 'Control' },
        { id: 'EG002', title: 'Control Switched Over to Pembrolizumab Monotherapy' },
        {
          id: 'EG003',
          title: 'Control Switched Over to Pembrolizumab Monotherapy (Second Course)',
        },
        {
          id: 'EG004',
          title:
            'Pembrolizumab+Pemetrexed+Platinum Chemotherapy Followed by Pembrolizumab+Pemetrexed (Second Course)',
        },
      ];

      /** Per-group stat rows from `[groupId, numAffected, numAtRisk]` triples. */
      const stats = (...rows: Array<[string, number, number]>) =>
        rows.map(([groupId, numAffected, numAtRisk]) => ({ groupId, numAffected, numAtRisk }));

      /** KEYNOTE-189's three most frequent other events, per group as upstream publishes them. */
      const keynoteModule = () => ({
        timeFrame: 'Up to approximately 88 months',
        eventGroups: keynoteGroups,
        otherEvents: [
          {
            term: 'Anaemia',
            organSystem: 'Blood and lymphatic system disorders',
            stats: stats(
              ['EG000', 186, 405],
              ['EG001', 91, 202],
              ['EG002', 6, 84],
              ['EG003', 0, 2],
              ['EG004', 0, 9],
            ),
          },
          {
            term: 'Nausea',
            organSystem: 'Gastrointestinal disorders',
            stats: stats(
              ['EG000', 232, 405],
              ['EG001', 103, 202],
              ['EG002', 16, 84],
              ['EG003', 0, 2],
              ['EG004', 1, 9],
            ),
          },
          {
            term: 'Fatigue',
            organSystem: 'General disorders',
            stats: stats(
              ['EG000', 173, 405],
              ['EG001', 80, 202],
              ['EG002', 8, 84],
              ['EG003', 0, 2],
              ['EG004', 1, 9],
            ),
          },
        ],
      });

      const summarize = (adverseEventsModule: Record<string, unknown>) =>
        runTool(
          { sections: 'adverseEvents', summary: true },
          makeStudy('NCT12345678', true, { adverseEventsModule }),
        );

      type Row = { groupId: string; numAffected?: number; numAtRisk?: number };
      type TopEvent = {
        byGroup: Row[];
        kind: string;
        numAffected?: number;
        numAtRisk?: number;
        organSystem: string;
        term: string;
      };
      const topEventsOf = (entry: { adverseEvents?: Record<string, unknown> | undefined }) =>
        entry.adverseEvents!.topEvents as TopEvent[];

      it('leaves topEvents absent when the module publishes no events', async () => {
        const { entry, text } = await summarize({ eventGroups: keynoteGroups });
        expect(entry.adverseEvents).not.toHaveProperty('topEvents');
        expect(text).toContain('5 groups');
        expect(text).not.toContain('Most frequent events');
      });

      it('reports overlapping groups one row each, never pooled across groups', async () => {
        const { entry } = await summarize(keynoteModule());
        const nausea = topEventsOf(entry).find((e) => e.term === 'Nausea')!;
        expect(nausea.byGroup).toEqual([
          { groupId: 'EG000', numAffected: 232, numAtRisk: 405 },
          { groupId: 'EG001', numAffected: 103, numAtRisk: 202 },
          { groupId: 'EG002', numAffected: 16, numAtRisk: 84 },
          { groupId: 'EG003', numAffected: 0, numAtRisk: 2 },
          { groupId: 'EG004', numAffected: 1, numAtRisk: 9 },
        ]);
        expect(entry.adverseEvents!.eventGroups).toEqual(keynoteGroups);
        // The pooled 352/702 is gone from every entry, not just this one.
        for (const event of topEventsOf(entry)) {
          expect(event).not.toHaveProperty('numAffected');
          expect(event).not.toHaveProperty('numAtRisk');
          expect(event.byGroup).toHaveLength(5);
        }
        expect(topEventsOf(entry).map((e) => e.term)).toEqual(['Nausea', 'Anaemia', 'Fatigue']);
      });

      it('ranks by the largest single group, not the sum across groups', async () => {
        // Sum ranking puts the two-group event first (30 + 40 = 70 > 45); the
        // largest single group puts the one-group event first (45 > 40).
        const { entry } = await summarize({
          eventGroups: [
            { id: 'G1', title: 'Arm A' },
            { id: 'G2', title: 'Arm B' },
          ],
          otherEvents: [
            { term: 'Spread out', stats: stats(['G1', 30, 100], ['G2', 40, 100]) },
            { term: 'Concentrated', stats: stats(['G1', 45, 100]) },
          ],
        });
        expect(topEventsOf(entry).map((e) => e.term)).toEqual(['Concentrated', 'Spread out']);
      });

      it('keeps list order, serious first, between events tied on their largest group', async () => {
        const { entry } = await summarize({
          eventGroups: [
            { id: 'G1', title: 'Arm A' },
            { id: 'G2', title: 'Arm B' },
          ],
          seriousEvents: [{ term: 'Serious tie', stats: stats(['G1', 10, 50]) }],
          otherEvents: [
            { term: 'Other tie', stats: stats(['G1', 10, 50], ['G2', 9, 50]) },
            { term: 'Other lower', stats: stats(['G2', 9, 50]) },
          ],
        });
        expect(topEventsOf(entry).map((e) => e.term)).toEqual([
          'Serious tie',
          'Other tie',
          'Other lower',
        ]);
      });

      it('carries exactly one row for a single-group study and renders no comparison', async () => {
        const { entry, text } = await summarize({
          eventGroups: [{ id: 'EG000', title: 'All participants' }],
          otherEvents: [{ term: 'Headache', stats: stats(['EG000', 5, 100]) }],
        });
        expect(topEventsOf(entry)[0]!.byGroup).toEqual([
          { groupId: 'EG000', numAffected: 5, numAtRisk: 100 },
        ]);
        expect(text).toContain('Event Groups:\n- EG000: All participants\n');
        const line = text.split('\n').find((l) => l.startsWith('- Headache'));
        expect(line).toBe('- Headache [other] — EG000: 5/100');
        expect(text).toContain('1 group');
        expect(text).not.toContain('1 groups');
      });

      it('still lists an event that publishes no per-group stats, with an empty byGroup', async () => {
        const { entry, text } = await summarize({
          eventGroups: keynoteGroups,
          seriousEvents: [{ term: 'Sepsis', organSystem: 'Infections and infestations' }],
        });
        expect(topEventsOf(entry).map((e) => [e.term, e.kind, e.byGroup])).toEqual([
          ['Sepsis', 'serious', []],
        ]);
        expect(text).toContain('- Sepsis _(Infections and infestations)_ [serious]\n');
      });

      it('keeps a row whose group is untitled or missing from the roster, named by its id', async () => {
        const { entry, text } = await summarize({
          eventGroups: [{ id: 'EG000' }],
          otherEvents: [{ term: 'Rash', stats: stats(['EG000', 2, 10], ['EG009', 3, 12]) }],
        });
        expect(entry.adverseEvents!.eventGroups).toEqual([{ id: 'EG000' }]);
        expect(topEventsOf(entry)[0]!.byGroup).toEqual([
          { groupId: 'EG000', numAffected: 2, numAtRisk: 10 },
          { groupId: 'EG009', numAffected: 3, numAtRisk: 12 },
        ]);
        expect(text).toContain('Event Groups:\n- EG000\n');
        expect(text).toContain('- Rash [other] — EG000: 2/10 | EG009: 3/12');
      });

      it('still caps at 20 ranked events when the cap is reached', async () => {
        const { entry } = await summarize({
          eventGroups: [
            { id: 'G1', title: 'Arm A' },
            { id: 'G2', title: 'Arm B' },
          ],
          otherEvents: Array.from({ length: 25 }, (_, i) => ({
            term: `Event ${i}`,
            // Every sum is 100; only the largest single group separates them.
            stats: stats(['G1', 50 + i, 200], ['G2', 50 - i, 200]),
          })),
        });
        const terms = topEventsOf(entry).map((e) => e.term);
        expect(terms).toHaveLength(20);
        expect(terms[0]).toBe('Event 24');
        expect(terms[19]).toBe('Event 5');
      });

      it('renders the roster once and every byGroup row by id in content[] (channel parity)', async () => {
        const { entry, text } = await summarize(keynoteModule());
        expect(missingLeaves(entry.adverseEvents, text)).toEqual([]);
        // Each title is printed once, in the roster, and never on the event rows.
        for (const g of keynoteGroups) expect(text).toContain(`\n- ${g.id}: ${g.title}\n`);
        expect(text.split('\n').filter((l) => l.includes('Control Switched'))).toHaveLength(2);
        expect(text).toContain(
          '- Nausea _(Gastrointestinal disorders)_ [other] — EG000: 232/405 | EG001: 103/202 | EG002: 16/84 | EG003: 0/2 | EG004: 1/9',
        );
        expect(text).not.toContain('352/702');
        expect(text).toContain('in any one event group');
      });
    });

    it('summarizes participant flow in summary mode', async () => {
      const study = makeStudy('NCT12345678', true, {
        participantFlowModule: {
          groups: [{ id: 'G1' }, { id: 'G2' }],
          periods: [{ title: 'Overall' }, { title: 'Follow-up' }],
        },
      });
      mockService.getStudiesBatch.mockResolvedValue([study]);

      const ctx = createMockContext({ errors: getStudyResults.errors });
      const input = getStudyResults.input!.parse({
        nctIds: 'NCT12345678',
        sections: 'participantFlow',
        summary: true,
      });
      const result = await getStudyResults.handler(input, ctx);
      const pf = result.results[0]!.participantFlow!;

      expect(pf.groupCount).toBe(2);
      expect(pf.periodCount).toBe(2);
    });

    it('summarizes baseline in summary mode', async () => {
      const study = makeStudy('NCT12345678', true, {
        baselineCharacteristicsModule: {
          groups: [{ id: 'G1' }],
          measures: [
            { title: 'Age', paramType: 'MEAN', unitOfMeasure: 'years' },
            { title: 'Sex', paramType: 'COUNT' },
          ],
        },
      });
      mockService.getStudiesBatch.mockResolvedValue([study]);

      const ctx = createMockContext({ errors: getStudyResults.errors });
      const input = getStudyResults.input!.parse({
        nctIds: 'NCT12345678',
        sections: 'baseline',
        summary: true,
      });
      const result = await getStudyResults.handler(input, ctx);
      const bl = result.results[0]!.baseline!;

      expect(bl.groupCount).toBe(1);
      expect(bl.measureCount).toBe(2);
    });

    it('summarizes moreInfo in summary mode — keeps flags + contact, drops otherDetails (#64)', async () => {
      const study = makeStudy('NCT02130466', true, {
        moreInfoModule: {
          limitationsAndCaveats: { description: 'Open-label extension.' },
          certainAgreement: {
            piSponsorEmployee: false,
            restrictiveAgreement: true,
            restrictionType: 'OTHER',
            otherDetails: 'Sponsor reviews abstracts 45 days prior to submission.',
          },
          pointOfContact: {
            title: 'SVP, Global Clinical Development',
            organization: 'Acme Pharma',
            email: 'disclosure@example.com',
            phone: '1-800-000-0000',
          },
        },
      });
      mockService.getStudiesBatch.mockResolvedValue([study]);

      const ctx = createMockContext({ errors: getStudyResults.errors });
      const input = getStudyResults.input!.parse({
        nctIds: 'NCT02130466',
        sections: 'moreInfo',
        summary: true,
      });
      const result = await getStudyResults.handler(input, ctx);
      const mi = result.results[0]!.moreInfo!;
      const agreement = mi.certainAgreement as Record<string, unknown>;

      expect(mi.limitationsAndCaveats).toEqual({ description: 'Open-label extension.' });
      expect(agreement.restrictiveAgreement).toBe(true);
      expect(agreement.restrictionType).toBe('OTHER');
      expect(agreement.piSponsorEmployee).toBe(false);
      // Verbose prose dropped in summary mode.
      expect(agreement.otherDetails).toBeUndefined();
      expect(mi.pointOfContact).toBeDefined();
    });

    it('returns full moreInfo in non-summary mode, including otherDetails (#64)', async () => {
      const study = makeStudy('NCT02130466', true, {
        moreInfoModule: {
          certainAgreement: { restrictiveAgreement: true, otherDetails: 'Full agreement text.' },
          pointOfContact: { title: 'Contact', email: 'x@example.com' },
        },
      });
      mockService.getStudiesBatch.mockResolvedValue([study]);

      const ctx = createMockContext({ errors: getStudyResults.errors });
      const input = getStudyResults.input!.parse({
        nctIds: 'NCT02130466',
        sections: 'moreInfo',
        summary: false,
      });
      const result = await getStudyResults.handler(input, ctx);
      const agreement = result.results[0]!.moreInfo!.certainAgreement as Record<string, unknown>;
      expect(agreement.otherDetails).toBe('Full agreement text.');
    });

    it('includes moreInfo among the default (all) sections (#64)', async () => {
      const study = makeStudy('NCT02130466', true, {
        outcomeMeasuresModule: { outcomeMeasures: [{ title: 'X' }] },
        moreInfoModule: { pointOfContact: { email: 'x@example.com' } },
      });
      mockService.getStudiesBatch.mockResolvedValue([study]);

      const ctx = createMockContext({ errors: getStudyResults.errors });
      const input = getStudyResults.input!.parse({ nctIds: 'NCT02130466' });
      const result = await getStudyResults.handler(input, ctx);
      expect(result.results[0]!.moreInfo).toBeDefined();
    });

    it('lifts topAnalysis (p-value, CI, method) into summary mode when analyses present', async () => {
      const study = makeStudy('NCT04074161', true, {
        outcomeMeasuresModule: {
          outcomeMeasures: [
            {
              type: 'PRIMARY',
              title: 'Change in Body Weight (%)',
              groups: [{ id: 'G1' }, { id: 'G2' }],
              classes: [{ id: 'C1' }],
              analyses: [
                {
                  statisticalMethod: 'ANCOVA',
                  pValue: '<0.0001',
                  paramType: 'Treatment difference',
                  paramValue: '-9.38',
                  ciPctValue: '95',
                  ciNumSides: '2-Sided',
                  ciLowerLimit: '-11.97',
                  ciUpperLimit: '-6.80',
                  nonInferiorityType: 'SUPERIORITY',
                  groupIds: ['G1', 'G2'],
                },
              ],
            },
          ],
        },
      });
      mockService.getStudiesBatch.mockResolvedValue([study]);

      const ctx = createMockContext({ errors: getStudyResults.errors });
      const input = getStudyResults.input!.parse({
        nctIds: 'NCT04074161',
        sections: 'outcomes',
        summary: true,
      });
      const result = await getStudyResults.handler(input, ctx);
      const outcome = result.results[0]!.outcomes![0]!;

      expect(outcome.topAnalysis).toMatchObject({
        statisticalMethod: 'ANCOVA',
        pValue: '<0.0001',
        paramValue: '-9.38',
        ciLowerLimit: '-11.97',
        ciUpperLimit: '-6.80',
        ciPctValue: '95',
        ciNumSides: '2-Sided',
        nonInferiorityType: 'SUPERIORITY',
        groupIds: ['G1', 'G2'],
        // Untitled groups resolve to their own id (#146).
        groups: ['G1', 'G2'],
      });
      expect(outcome.analysisCount).toBe(1);
      // Raw analyses array must not leak through summary mode.
      expect(outcome.analyses).toBeUndefined();
    });

    it('omits topAnalysis when the measure has no analyses (sparse case)', async () => {
      const study = makeStudy('NCT05891496', true, {
        outcomeMeasuresModule: {
          outcomeMeasures: [
            {
              type: 'PRIMARY',
              title: 'Gene Expression',
              groups: [{ id: 'G1' }],
              classes: [{ id: 'C1' }],
            },
          ],
        },
      });
      mockService.getStudiesBatch.mockResolvedValue([study]);

      const ctx = createMockContext({ errors: getStudyResults.errors });
      const input = getStudyResults.input!.parse({
        nctIds: 'NCT05891496',
        sections: 'outcomes',
        summary: true,
      });
      const result = await getStudyResults.handler(input, ctx);
      const outcome = result.results[0]!.outcomes![0]!;
      expect(outcome.topAnalysis).toBeUndefined();
    });

    it('retains the sentinel-bearing arm of a MEDIAN measure verbatim (#76, #116)', async () => {
      // NCT02819518's own wording — the one place the record says what NA means.
      const comment =
        'NA indicates median, upper limit, lower limit not reached due to insufficient number of responding participants with relapse';
      const study = makeStudy('NCT02819518', true, {
        outcomeMeasuresModule: {
          outcomeMeasures: [
            {
              type: 'SECONDARY',
              title: 'Duration of Response',
              paramType: 'MEDIAN',
              unitOfMeasure: 'Months',
              groups: [
                { id: 'OG000', title: 'Pembrolizumab + Chemotherapy' },
                { id: 'OG001', title: 'Placebo + Chemotherapy' },
              ],
              classes: [
                {
                  categories: [
                    {
                      measurements: [
                        { groupId: 'OG000', value: 'NA', comment },
                        { groupId: 'OG001', value: '6.5' },
                      ],
                    },
                  ],
                },
              ],
            },
          ],
        },
      });
      mockService.getStudiesBatch.mockResolvedValue([study]);

      const ctx = createMockContext({ errors: getStudyResults.errors });
      const input = getStudyResults.input!.parse({
        nctIds: 'NCT02819518',
        sections: 'outcomes',
        summary: true,
      });
      const result = await getStudyResults.handler(input, ctx);
      const topStats = result.results[0]!.outcomes![0]!.topStats as Array<{
        comment?: string;
        group: string;
        value: string;
      }>;

      // Both arms retained — the sentinel-bearing arm is not silently dropped.
      expect(topStats).toHaveLength(2);
      const na = topStats.find((s) => s.group.startsWith('Pembro'))!;
      expect(na.value).toBe('NA');
      expect(na.comment).toBe(comment);
      expect(topStats.find((s) => s.group.startsWith('Placebo'))?.value).toBe('6.5');
    });

    it('renders NA/NR literally for non-MEDIAN measures but drops empty cells (#76)', async () => {
      const study = makeStudy('NCT02819518', true, {
        outcomeMeasuresModule: {
          outcomeMeasures: [
            {
              type: 'SECONDARY',
              title: 'Count of Responders',
              paramType: 'COUNT_OF_PARTICIPANTS',
              groups: [
                { id: 'G1', title: 'Arm A' },
                { id: 'G2', title: 'Arm B' },
                { id: 'G3', title: 'Arm C' },
              ],
              classes: [
                {
                  categories: [
                    {
                      measurements: [
                        { groupId: 'G1', value: 'NA' },
                        { groupId: 'G2', value: '12' },
                        { groupId: 'G3', value: null },
                      ],
                    },
                  ],
                },
              ],
            },
          ],
        },
      });
      mockService.getStudiesBatch.mockResolvedValue([study]);

      const ctx = createMockContext({ errors: getStudyResults.errors });
      const input = getStudyResults.input!.parse({
        nctIds: 'NCT02819518',
        sections: 'outcomes',
        summary: true,
      });
      const result = await getStudyResults.handler(input, ctx);
      const topStats = result.results[0]!.outcomes![0]!.topStats as Array<{
        group: string;
        value: string;
      }>;

      // NA passes through literally (not MEDIAN); the genuinely-empty cell is dropped.
      expect(topStats).toHaveLength(2);
      expect(topStats.find((s) => s.group === 'Arm A')?.value).toBe('NA');
      expect(topStats.find((s) => s.group === 'Arm B')?.value).toBe('12');
      expect(topStats.some((s) => s.group === 'Arm C')).toBe(false);
    });

    it('renders topAnalysis line in summary format() output', async () => {
      const study = makeStudy('NCT04074161', true, {
        outcomeMeasuresModule: {
          outcomeMeasures: [
            {
              type: 'PRIMARY',
              title: 'Change in Body Weight (%)',
              groups: [{ id: 'G1' }, { id: 'G2' }],
              classes: [{ id: 'C1' }],
              analyses: [
                {
                  statisticalMethod: 'ANCOVA',
                  pValue: '<0.0001',
                  paramType: 'Treatment difference',
                  paramValue: '-9.38',
                  ciPctValue: '95',
                  ciLowerLimit: '-11.97',
                  ciUpperLimit: '-6.80',
                },
              ],
            },
          ],
        },
      });
      mockService.getStudiesBatch.mockResolvedValue([study]);

      const ctx = createMockContext({ errors: getStudyResults.errors });
      const input = getStudyResults.input!.parse({
        nctIds: 'NCT04074161',
        sections: 'outcomes',
        summary: true,
      });
      const result = await getStudyResults.handler(input, ctx);
      const blocks = getStudyResults.format!(result);
      const text = (blocks[0] as { text: string }).text;
      expect(text).toContain('Analysis:');
      expect(text).toContain('Method: ANCOVA');
      expect(text).toContain('p=<0.0001');
      expect(text).toContain('95% CI [-11.97, -6.80]');
    });

    it('returns full data in non-summary mode', async () => {
      const study = makeStudy('NCT12345678', true, {
        adverseEventsModule: {
          timeFrame: '12 months',
          eventGroups: [{ id: 'G1' }],
          seriousEvents: [{ term: 'Death' }],
        },
      });
      mockService.getStudiesBatch.mockResolvedValue([study]);

      const ctx = createMockContext({ errors: getStudyResults.errors });
      const input = getStudyResults.input!.parse({
        nctIds: 'NCT12345678',
        sections: 'adverseEvents',
        summary: false,
      });
      const result = await getStudyResults.handler(input, ctx);
      const ae = result.results[0]!.adverseEvents!;

      // Full data should be preserved
      expect(ae.timeFrame).toBe('12 months');
      expect(ae.seriousEvents).toBeDefined();
    });

    it('handles batch of studies', async () => {
      mockService.getStudiesBatch.mockResolvedValue([
        makeStudy('NCT12345678', true, {
          outcomeMeasuresModule: { outcomeMeasures: [{ title: 'X' }] },
        }),
        makeStudy('NCT87654321', false),
      ]);

      const ctx = createMockContext({ errors: getStudyResults.errors });
      const input = getStudyResults.input!.parse({
        nctIds: ['NCT12345678', 'NCT87654321'],
      });
      const result = await getStudyResults.handler(input, ctx);

      expect(result.results).toHaveLength(2);
      expect(result.results[0]!.hasResults).toBe(true);
      expect(result.results[1]!.hasResults).toBe(false);
      expect(result.studiesWithoutResults).toEqual(['NCT87654321']);
    });

    it('records fetch errors for missing studies in batch', async () => {
      mockService.getStudiesBatch.mockResolvedValue([makeStudy('NCT12345678', false)]);

      const ctx = createMockContext({ errors: getStudyResults.errors });
      const input = getStudyResults.input!.parse({
        nctIds: ['NCT12345678', 'NCT87654321'],
      });
      const result = await getStudyResults.handler(input, ctx);

      expect(result.results).toHaveLength(1);
      expect(result.fetchErrors).toEqual([{ nctId: 'NCT87654321', error: 'Study not found' }]);
    });

    it('returns fetchErrors gracefully when all studies are missing from the batch response', async () => {
      mockService.getStudiesBatch.mockResolvedValue([]);

      const ctx = createMockContext({ errors: getStudyResults.errors });
      const input = getStudyResults.input!.parse({ nctIds: 'NCT12345678' });
      const result = await getStudyResults.handler(input, ctx);

      expect(result.results).toEqual([]);
      expect(result.fetchErrors).toEqual([{ nctId: 'NCT12345678', error: 'Study not found' }]);
    });

    it('falls back to per-ID fetches when batch rejects; valid IDs succeed', async () => {
      // Batch rejects because one ID is bad (API's all-or-nothing behavior).
      mockService.getStudiesBatch.mockRejectedValue(
        notFound('Study ID(s) not found or rejected by API: NCT00000000', {
          reason: 'ids_not_found',
        }),
      );
      // Per-ID fallback: two valid, one invalid.
      mockService.getStudy.mockImplementation(async (nctId: string) => {
        if (nctId === 'NCT00000000') {
          throw notFound('Study NCT00000000 not found', { reason: 'study_not_found' });
        }
        return makeStudy(nctId, nctId === 'NCT03722472', {
          outcomeMeasuresModule: { outcomeMeasures: [{ title: 'Measure' }] },
        });
      });

      const ctx = createMockContext({ errors: getStudyResults.errors });
      const input = getStudyResults.input!.parse({
        nctIds: ['NCT03722472', 'NCT05956821', 'NCT00000000'],
      });
      const result = await getStudyResults.handler(input, ctx);

      expect(mockService.getStudy).toHaveBeenCalledTimes(3);
      expect(result.results).toHaveLength(2);
      expect(result.results.map((r) => r.nctId).sort()).toEqual(['NCT03722472', 'NCT05956821']);
      expect(result.fetchErrors).toEqual([
        { nctId: 'NCT00000000', error: expect.stringContaining('not found') },
      ]);
    });

    it('returns fetchErrors for all IDs when both batch and per-ID fallback fail', async () => {
      mockService.getStudiesBatch.mockRejectedValue(
        notFound('Study ID(s) not found or rejected by API: NCT99999999, NCT88888888', {
          reason: 'ids_not_found',
        }),
      );
      mockService.getStudy.mockRejectedValue(
        notFound('Study not found', { reason: 'study_not_found' }),
      );

      const ctx = createMockContext({ errors: getStudyResults.errors });
      const input = getStudyResults.input!.parse({
        nctIds: ['NCT99999999', 'NCT88888888'],
      });
      const result = await getStudyResults.handler(input, ctx);

      expect(result.results).toEqual([]);
      expect(result.fetchErrors).toEqual([
        { nctId: 'NCT99999999', error: 'Study not found' },
        { nctId: 'NCT88888888', error: 'Study not found' },
      ]);
    });

    it('handles study with empty resultsSection', async () => {
      mockService.getStudiesBatch.mockResolvedValue([makeStudy('NCT12345678', true, {})]);

      const ctx = createMockContext({ errors: getStudyResults.errors });
      const input = getStudyResults.input!.parse({ nctIds: 'NCT12345678' });
      const result = await getStudyResults.handler(input, ctx);

      expect(result.results[0]!.hasResults).toBe(true);
      expect(result.results[0]!.outcomes).toBeUndefined();
      expect(result.results[0]!.adverseEvents).toBeUndefined();
    });

    it('handles study with missing resultsSection', async () => {
      mockService.getStudiesBatch.mockResolvedValue([makeStudy('NCT12345678', true)]);

      const ctx = createMockContext({ errors: getStudyResults.errors });
      const input = getStudyResults.input!.parse({ nctIds: 'NCT12345678' });
      const result = await getStudyResults.handler(input, ctx);

      expect(result.results[0]!.hasResults).toBe(true);
      expect(result.results[0]!.outcomes).toBeUndefined();
    });

    describe('result publications of studies without posted results (#204)', () => {
      const withoutResults = (references: StudyReference[]) =>
        withReferences(makeStudy('NCT12345678', false), references);

      it('lists the RESULT references in upstream order, leaving BACKGROUND and DERIVED out', async () => {
        const { result, entry } = await runTool({}, withoutResults(MIXED_REFERENCES));

        expect(entry.hasResults).toBe(false);
        expect(entry.resultPublications).toStrictEqual(MIXED_PUBLICATIONS);
        expect(result.studiesWithoutResults).toEqual(['NCT12345678']);
      });

      it('keeps a PMID, citation, or retraction field the record omits absent, never blank', async () => {
        const { entry } = await runTool(
          {},
          withoutResults([
            { pmid: '30000001', type: 'RESULT' },
            {
              type: 'RESULT',
              citation: 'A citation alone.',
              retractions: [{ source: 'A retraction source alone' }, { pmid: '30000003' }],
            },
          ]),
        );

        expect(entry.resultPublications).toStrictEqual([
          { pmid: '30000001' },
          {
            citation: 'A citation alone.',
            retractions: [{ source: 'A retraction source alone' }, { pmid: '30000003' }],
          },
        ]);
      });

      // Characterization: a study without posted results and without a RESULT
      // reference keeps today's entry and line.
      it.each([
        [
          'BACKGROUND and DERIVED references only',
          withoutResults([MIXED_REFERENCES[1]!, MIXED_REFERENCES[3]!]),
        ],
        ['no referencesModule', makeStudy('NCT12345678', false)],
        ['an empty reference list', withoutResults([])],
      ])('leaves resultPublications off a study with %s', async (_shape, study) => {
        const { entry, text } = await runTool({}, study);

        expect(entry).toStrictEqual({
          nctId: 'NCT12345678',
          title: 'Study NCT12345678',
          hasResults: false,
        });
        expect(text).toContain('No results available.');
      });

      // Characterization: posted results are the whole answer for a study that
      // has them, so its references add nothing on either surface.
      it.each([false, true])(
        'adds nothing to a study with posted results, a RESULT reference included (summary: %s)',
        async (summary) => {
          const study = withReferences(
            makeStudy('NCT12345678', true, {
              outcomeMeasuresModule: { outcomeMeasures: [{ title: 'Measure' }] },
            }),
            MIXED_REFERENCES,
          );
          const { entry, text } = await runTool({ summary }, study);

          expect(entry).not.toHaveProperty('resultPublications');
          expect(text).not.toContain('33159658');
          expect(text).not.toContain('Result publications');
        },
      );

      it('returns the same publications in summary mode', async () => {
        const { entry } = await runTool({ summary: true }, withoutResults(MIXED_REFERENCES));

        expect(entry.resultPublications).toStrictEqual(MIXED_PUBLICATIONS);
      });

      it('reads the same publications from the whole record the per-ID fallback fetches', async () => {
        mockService.getStudiesBatch.mockRejectedValue(
          notFound('Study ID(s) not found or rejected by API: NCT00000000', {
            reason: 'ids_not_found',
          }),
        );
        mockService.getStudy.mockImplementation(async (nctId: string) => {
          if (nctId === 'NCT00000000') {
            throw notFound('Study NCT00000000 not found', { reason: 'study_not_found' });
          }
          return withReferences(makeStudy(nctId, false), MIXED_REFERENCES);
        });

        const ctx = createMockContext({ errors: getStudyResults.errors });
        const input = getStudyResults.input!.parse({ nctIds: ['NCT03288740', 'NCT00000000'] });
        const result = await getStudyResults.handler(input, ctx);

        // One batch request and one record per ID — nothing else is fetched.
        expect(mockService.getStudiesBatch).toHaveBeenCalledTimes(1);
        expect(mockService.getStudy.mock.calls.map((c) => c[0])).toEqual([
          'NCT03288740',
          'NCT00000000',
        ]);
        expect(result.results).toHaveLength(1);
        expect(result.results[0]!.resultPublications).toStrictEqual(MIXED_PUBLICATIONS);
        expect(result.studiesWithoutResults).toEqual(['NCT03288740']);
      });

      it('keeps every RESULT reference, with no cap on the list', async () => {
        const references = Array.from({ length: 112 }, (_, i) => ({
          pmid: String(30000000 + i),
          type: 'RESULT',
          citation: `Result paper ${i}.`,
        }));
        const { entry, text } = await runTool({}, withoutResults(references));

        expect(entry.resultPublications).toHaveLength(112);
        expect(entry.resultPublications!.at(-1)).toStrictEqual({
          pmid: '30000111',
          citation: 'Result paper 111.',
        });
        expect(text).toContain('Result publications (112):');
        expect(text).toContain('- Result paper 111. (PMID: 30000111)');
      });

      it('carries the publications through output validation onto both surfaces', async () => {
        mockService.getStudiesBatch.mockResolvedValue([withoutResults(MIXED_REFERENCES)]);

        const result = await runToolContract(getStudyResults, { nctIds: 'NCT12345678' });

        expect(result.isError).toBeFalsy();
        const sc = result.structuredContent as {
          results: Array<{ resultPublications?: unknown }>;
        };
        expect(sc.results[0]!.resultPublications).toStrictEqual(MIXED_PUBLICATIONS);
        const text = (result.content as { text: string }[]).map((b) => b.text).join('\n');
        expect(text).toContain(
          `- ${RESULT_REFERENCES.retracted.citation} (PMID: 17039348)\n  Retracted — Intensive Care Med. 2011 Jul;37(7):1232, PMID: 21604011`,
        );
      });
    });
  });

  describe('sparse adverse-event counts (#224)', () => {
    const study = makeStudy('NCT12345678', true, {
      adverseEventsModule: {
        seriousEvents: [
          { term: 'Confusion', stats: [{ groupId: 'A', numAtRisk: 39 }] },
          { term: 'Pain', stats: [{ groupId: 'A', numAffected: 3, numEvents: 4 }] },
          { term: 'Rash', stats: [{ groupId: 'A', numAffected: 0, numAtRisk: 0, numEvents: 0 }] },
        ],
        otherEvents: [
          { term: 'Burning', stats: [{ groupId: 'A', numAffected: null, numAtRisk: null }] },
          {
            term: 'Nausea',
            stats: [
              { groupId: 'A', numAtRisk: 0 },
              { groupId: 'B', numAffected: 5, numAtRisk: 7 },
            ],
          },
        ],
      },
    });

    it('keeps mixed-group peaks and stable ties with measured zero, even on sparse rows', async () => {
      const { entry } = await runTool({ summary: true }, study);
      const events = entry.adverseEvents!.topEvents as Array<{ term: string }>;
      expect(events.map((e) => e.term)).toEqual(['Nausea', 'Pain', 'Confusion', 'Rash', 'Burning']);
    });

    it('omits each unpublished summary count and renders its own placeholder', async () => {
      const { entry, text } = await runTool({ summary: true }, study);
      const events = entry.adverseEvents!.topEvents as Array<{ byGroup: unknown[] }>;
      expect(events.map((e) => e.byGroup)).toStrictEqual([
        [
          { groupId: 'A', numAtRisk: 0 },
          { groupId: 'B', numAffected: 5, numAtRisk: 7 },
        ],
        [{ groupId: 'A', numAffected: 3 }],
        [{ groupId: 'A', numAtRisk: 39 }],
        [{ groupId: 'A', numAffected: 0, numAtRisk: 0 }],
        [{ groupId: 'A' }],
      ]);
      expect(text).toContain('- Nausea [other] — A: ?/0 | B: 5/7');
      expect(text).toContain('- Pain [serious] — A: 3/?');
      expect(text).toContain('- Confusion [serious] — A: ?/39');
      expect(text).toContain('- Rash [serious] — A: 0/0');
      expect(text).toContain('- Burning [other] — A: ?/?');
    });

    it('preserves raw full stats and renders missing sides on either page', async () => {
      const { entry, text } = await runTool({ adverseEventLimit: 1 }, study);
      expect(entry.adverseEvents!.seriousEvents).toStrictEqual([
        { term: 'Confusion', stats: [{ groupId: 'A', numAtRisk: 39 }] },
      ]);
      expect(text).toContain('- Confusion — A: ?/39');
      expect(text).toContain('- Burning — A: ?/?');
      const next = await runTool(
        { adverseEventLimit: 1, seriousEventOffset: 1, otherEventOffset: 1 },
        study,
      );
      expect(next.text).toContain('- Pain — A: 3/? (4 events)');
      expect(next.text).toContain('- Nausea — A: ?/0, B: 5/7');
    });

    it('retains zero counts and the event suffix on a full page', async () => {
      const { entry, text } = await runTool({ seriousEventOffset: 2, adverseEventLimit: 1 }, study);
      expect(entry.adverseEvents!.seriousEvents).toStrictEqual([
        { term: 'Rash', stats: [{ groupId: 'A', numAffected: 0, numAtRisk: 0, numEvents: 0 }] },
      ]);
      expect(text).toContain('- Rash — A: 0/0 (0 events)');
    });
  });

  describe('payload caps (#97)', () => {
    const run = (extra: Record<string, unknown>, study: RawStudyShape = resultsStudy(4, 3, 5)) =>
      runTool(extra, study);

    it('returns every outcome measure and adverse event in full mode when no cap is passed', async () => {
      const { entry } = await run({});
      expect(entry.outcomes).toHaveLength(4);
      expect(entry.adverseEvents!.seriousEvents as unknown[]).toHaveLength(3);
      expect(entry.adverseEvents!.otherEvents as unknown[]).toHaveLength(5);
      expect(entry.filtersApplied).toBeUndefined();
    });

    it('caps outcome measures in full mode and preserves the upstream total', async () => {
      const { entry } = await run({ outcomeLimit: 2 });
      expect(entry.outcomes).toHaveLength(2);
      expect(entry.outcomes!.map((o) => o.title)).toEqual(['Outcome 1', 'Outcome 2']);
      expect(entry.filtersApplied).toEqual({
        totalOutcomes: 4,
        outcomeLimit: 2,
        nextOutcomeOffset: 2,
      });
    });

    it('keeps the full nested tree of every surviving outcome measure', async () => {
      const { entry } = await run({ outcomeLimit: 1 });
      const survivor = entry.outcomes![0] as Record<string, unknown>;
      const classes = survivor.classes as Array<{ categories: Array<{ measurements: unknown[] }> }>;
      expect(classes).toHaveLength(2);
      expect(classes[1]!.categories[0]!.measurements).toHaveLength(1);
      expect(survivor.analyses).toHaveLength(1);
    });

    it('caps serious and other adverse events separately and preserves both totals', async () => {
      const { entry } = await run({ adverseEventLimit: 2 });
      const ae = entry.adverseEvents!;
      expect(ae.seriousEvents as unknown[]).toHaveLength(2);
      expect(ae.otherEvents as unknown[]).toHaveLength(2);
      expect(ae.eventGroups as unknown[]).toHaveLength(1);
      expect(entry.filtersApplied).toEqual({
        totalSeriousEvents: 3,
        nextSeriousEventOffset: 2,
        totalOtherEvents: 5,
        nextOtherEventOffset: 2,
        adverseEventLimit: 2,
      });
    });

    it('records only the adverse-event list the cap actually trimmed', async () => {
      const { entry } = await run({ adverseEventLimit: 3 });
      expect(entry.adverseEvents!.seriousEvents as unknown[]).toHaveLength(3);
      expect(entry.adverseEvents!.otherEvents as unknown[]).toHaveLength(3);
      expect(entry.filtersApplied).toEqual({
        totalOtherEvents: 5,
        nextOtherEventOffset: 3,
        adverseEventLimit: 3,
      });
    });

    it('reports nothing when a cap is at or above the upstream count (#80)', async () => {
      const { entry } = await run({ outcomeLimit: 4, adverseEventLimit: 5 });
      expect(entry.outcomes).toHaveLength(4);
      expect(entry.filtersApplied).toBeUndefined();
    });

    it.each([
      { mode: 'full', summary: false },
      { mode: 'summary', summary: true },
    ])(
      'a limit past a long list returns it whole, reported as untrimmed on both surfaces in $mode mode (#153)',
      async ({ summary }) => {
        // Past the former ceilings (100 measures, 500 events per list).
        mockService.getStudiesBatch.mockResolvedValue([resultsStudy(150, 600, 600)]);
        const unbounded = await runToolContract(getStudyResults, {
          nctIds: 'NCT12345678',
          summary,
        });
        const bounded = await runToolContract(getStudyResults, {
          nctIds: 'NCT12345678',
          summary,
          outcomeLimit: 10_000,
          ...(summary ? {} : { adverseEventLimit: 10_000 }),
        });

        expect(bounded.isError).toBeFalsy();
        expect(bounded.structuredContent).toEqual(unbounded.structuredContent);
        expect(bounded.content).toEqual(unbounded.content);
        const sc = bounded.structuredContent as {
          results: Array<{
            filtersApplied?: unknown;
            outcomes: unknown[];
            adverseEvents: Record<string, unknown>;
          }>;
          truncated?: boolean;
        };
        const [entry] = sc.results;
        expect(entry!.outcomes).toHaveLength(150);
        if (summary) expect(entry!.adverseEvents.otherEventCount).toBe(600);
        else expect(entry!.adverseEvents.otherEvents).toHaveLength(600);
        expect(entry!.filtersApplied).toBeUndefined();
        expect(sc.truncated).toBeUndefined();
        const text = (bounded.content as { text: string }[]).map((b) => b.text).join('\n');
        expect(text).toContain('### Outcomes (150 measures)');
        expect(text).toContain('Outcome 150');
        expect(text).not.toContain('Truncated:');
      },
    );

    it('applies both caps together', async () => {
      const { entry } = await run({ outcomeLimit: 1, adverseEventLimit: 1 });
      expect(entry.outcomes).toHaveLength(1);
      expect(entry.adverseEvents!.seriousEvents as unknown[]).toHaveLength(1);
      expect(entry.filtersApplied).toEqual({
        totalOutcomes: 4,
        outcomeLimit: 1,
        nextOutcomeOffset: 1,
        totalSeriousEvents: 3,
        nextSeriousEventOffset: 1,
        totalOtherEvents: 5,
        nextOtherEventOffset: 1,
        adverseEventLimit: 1,
      });
    });

    it('windows summary outcomes but leaves summary adverse events unbounded (#149)', async () => {
      const { entry, text } = await run({ outcomeLimit: 1, adverseEventLimit: 1, summary: true });
      expect(entry.outcomes!.map((o) => o.title)).toEqual(['Outcome 1']);
      // Still the summary projection, not the raw tree.
      expect(entry.outcomes![0]).toHaveProperty('topStats');
      expect(entry.outcomes![0]).not.toHaveProperty('classes');
      // topEvents ranks the whole event list, so no event bound applies.
      expect(entry.adverseEvents!.seriousEventCount).toBe(3);
      expect(entry.adverseEvents!.otherEventCount).toBe(5);
      expect(entry.adverseEvents!.topEvents as unknown[]).toHaveLength(8);
      expect(entry.filtersApplied).toEqual({
        totalOutcomes: 4,
        outcomeLimit: 1,
        nextOutcomeOffset: 1,
      });
      expect(text).toContain('1 of 4 outcome measures (next outcomeOffset 1)');
      expect(text).not.toContain('adverse events (');
    });

    it('reports nothing for a study whose results sections are empty', async () => {
      const study = makeStudy('NCT12345678', true, {
        outcomeMeasuresModule: { outcomeMeasures: [] },
        adverseEventsModule: { timeFrame: '12 months' },
      });
      const { entry } = await run({ outcomeLimit: 1, adverseEventLimit: 1 }, study);
      expect(entry.outcomes).toEqual([]);
      expect(entry.filtersApplied).toBeUndefined();
    });

    it('caps each study in a batch independently', async () => {
      mockService.getStudiesBatch.mockResolvedValue([
        resultsStudy(4, 3, 5),
        makeStudy('NCT87654321', true, {
          outcomeMeasuresModule: { outcomeMeasures: [outcomeMeasure(9)] },
        }),
      ]);
      const ctx = createMockContext({ errors: getStudyResults.errors });
      const input = getStudyResults.input!.parse({
        nctIds: ['NCT12345678', 'NCT87654321'],
        outcomeLimit: 2,
      });
      const result = await getStudyResults.handler(input, ctx);
      expect(result.results[0]!.filtersApplied).toEqual({
        totalOutcomes: 4,
        outcomeLimit: 2,
        nextOutcomeOffset: 2,
      });
      expect(result.results[1]!.filtersApplied).toBeUndefined();
      expect(result.results[1]!.outcomes).toHaveLength(1);
    });

    it('rolls the per-study trims up into a batch-level truncated flag on both channels', async () => {
      const { result, text } = await run({ outcomeLimit: 2 });
      expect(result.truncated).toBe(true);
      expect(text).toContain('Truncated: a bound trimmed at least one list.');
    });

    it('omits truncated entirely when no cap trimmed anything', async () => {
      const { result, text } = await run({});
      expect(result.truncated).toBeUndefined();
      expect(text).not.toContain('Truncated:');
    });

    it('sets truncated when only one study in a batch was trimmed', async () => {
      mockService.getStudiesBatch.mockResolvedValue([
        resultsStudy(4, 3, 5),
        makeStudy('NCT87654321', true, {
          outcomeMeasuresModule: { outcomeMeasures: [outcomeMeasure(9)] },
        }),
      ]);
      const ctx = createMockContext({ errors: getStudyResults.errors });
      const input = getStudyResults.input!.parse({
        nctIds: ['NCT12345678', 'NCT87654321'],
        outcomeLimit: 2,
      });
      const result = await getStudyResults.handler(input, ctx);
      expect(result.results[1]!.filtersApplied).toBeUndefined();
      expect(result.truncated).toBe(true);
    });

    it('rejects a cap below 1', () => {
      expect(() =>
        getStudyResults.input!.parse({ nctIds: 'NCT12345678', outcomeLimit: 0 }),
      ).toThrow();
      expect(() =>
        getStudyResults.input!.parse({ nctIds: 'NCT12345678', adverseEventLimit: 0 }),
      ).toThrow();
    });

    it('discloses the trim on content[] with a route back to the omitted data', async () => {
      const { text } = await run({ outcomeLimit: 2, adverseEventLimit: 2 });
      expect(text).toContain('2 of 4 outcome measures');
      expect(text).toContain('2 of 3 serious');
      expect(text).toContain('2 of 5 other adverse events');
      expect(text).toContain('clinicaltrials_get_study_results');
    });

    it('renders the surviving measures, not the upstream count, in the outcomes header', async () => {
      const { text } = await run({ outcomeLimit: 2 });
      expect(text).toContain('### Outcomes (2 measures)');
      expect(text).not.toContain('Outcome 3');
    });

    it('says nothing about caps when nothing was trimmed', async () => {
      const { text } = await run({});
      expect(text).not.toContain('outcome measures');
    });

    it('keeps channel parity for a capped payload', async () => {
      const { result, text } = await run({ outcomeLimit: 2, adverseEventLimit: 2 });
      expect(missingLeaves(result, text)).toEqual([]);
    });
  });

  describe('bounded continuation (#124)', () => {
    type Entry = Awaited<ReturnType<typeof runTool>>['entry'];

    const run = (extra: Record<string, unknown>, study: RawStudyShape = resultsStudy(7, 5, 9)) =>
      runTool(extra, study);

    /**
     * Page one list to its end by following its own next-offset, reassembling
     * both channels in order. The walk terminates on the absence of a next
     * offset — the same signal a caller has — so a bound that never says "done"
     * hangs the loop instead of quietly passing.
     */
    const walk = async (
      study: RawStudyShape,
      bound: (offset: number) => Record<string, unknown>,
      next: (entry: Entry) => number | undefined,
      items: (entry: Entry) => unknown[],
      bullet: RegExp,
    ) => {
      const structured: unknown[] = [];
      const rendered: string[] = [];
      let offset: number | undefined = 0;
      let pages = 0;
      while (offset !== undefined) {
        const { entry, text } = await run(bound(offset), study);
        structured.push(...items(entry));
        rendered.push(...renderedItems(text, bullet));
        offset = next(entry);
        if (++pages > 50) throw new Error('walk never reached the end of the list');
      }
      return { pages, rendered, structured };
    };

    it('accepts a zero offset and rejects a negative or fractional one', () => {
      const params = ['outcomeOffset', 'seriousEventOffset', 'otherEventOffset'] as const;
      for (const param of params) {
        expect(
          getStudyResults.input!.safeParse({ nctIds: 'NCT12345678', [param]: 0 }).success,
        ).toBe(true);
        for (const bad of [-1, 1.5]) {
          expect(
            getStudyResults.input!.safeParse({ nctIds: 'NCT12345678', [param]: bad }).success,
          ).toBe(false);
        }
      }
    });

    it('returns the slice after the offset and discloses what it skipped', async () => {
      const { entry } = await run({ outcomeOffset: 5 });
      expect(entry.outcomes!.map((o) => o.title)).toEqual(['Outcome 6', 'Outcome 7']);
      expect(entry.filtersApplied).toEqual({ totalOutcomes: 7, outcomeOffset: 5 });
    });

    it('windows a list by offset and limit and names the next offset', async () => {
      const { entry } = await run({ outcomeOffset: 2, outcomeLimit: 3 });
      expect(entry.outcomes!.map((o) => o.title)).toEqual(['Outcome 3', 'Outcome 4', 'Outcome 5']);
      expect(entry.filtersApplied).toEqual({
        totalOutcomes: 7,
        outcomeLimit: 3,
        outcomeOffset: 2,
        nextOutcomeOffset: 5,
      });
    });

    it('names the next offset on a first page the caller never offset', async () => {
      const { entry } = await run({ outcomeLimit: 3 });
      expect(entry.filtersApplied).toEqual({
        totalOutcomes: 7,
        outcomeLimit: 3,
        nextOutcomeOffset: 3,
      });
    });

    it('names no next offset when the window lands exactly on the end', async () => {
      const { entry } = await run({ outcomeOffset: 4, outcomeLimit: 3 });
      expect(entry.outcomes).toHaveLength(3);
      expect(entry.filtersApplied).toEqual({ totalOutcomes: 7, outcomeOffset: 4 });
    });

    it('returns an empty list with honest metadata for an offset at or past the end', async () => {
      for (const outcomeOffset of [7, 12]) {
        const { entry } = await run({ outcomeOffset });
        expect(entry.outcomes).toEqual([]);
        expect(entry.filtersApplied).toEqual({ totalOutcomes: 7, outcomeOffset });
      }
    });

    it('discloses nothing when a zero offset trims nothing (#80)', async () => {
      const { entry, text } = await run({
        outcomeOffset: 0,
        seriousEventOffset: 0,
        otherEventOffset: 0,
      });
      expect(entry.outcomes).toHaveLength(7);
      expect(entry.filtersApplied).toBeUndefined();
      expect(text).not.toContain('outcomeOffset');
    });

    it('offsets serious and other events independently', async () => {
      const { entry } = await run({ seriousEventOffset: 3, otherEventOffset: 7 });
      const ae = entry.adverseEvents!;
      expect((ae.seriousEvents as Array<{ term: string }>).map((e) => e.term)).toEqual([
        'Serious term 4',
        'Serious term 5',
      ]);
      expect((ae.otherEvents as Array<{ term: string }>).map((e) => e.term)).toEqual([
        'Other term 8',
        'Other term 9',
      ]);
      expect(entry.filtersApplied).toEqual({
        totalSeriousEvents: 5,
        seriousEventOffset: 3,
        totalOtherEvents: 9,
        otherEventOffset: 7,
      });
    });

    it('carries the complete event-group roster on a mid-walk page', async () => {
      const { entry } = await run({ adverseEventLimit: 2, seriousEventOffset: 2 });
      expect(entry.adverseEvents!.eventGroups).toEqual([
        { id: 'EG000', title: 'All participants' },
      ]);
    });

    it('pages outcome measures to their end with no gap or overlap, on both channels', async () => {
      const study = resultsStudy(7, 5, 9);
      const unpaged = await run({}, study);
      const walked = await walk(
        study,
        (outcomeOffset) => ({ outcomeLimit: 2, outcomeOffset }),
        (entry) => entry.filtersApplied?.nextOutcomeOffset,
        (entry) => entry.outcomes!,
        BULLETS.outcome,
      );

      expect(walked.pages).toBe(4);
      expect(walked.structured).toEqual(unpaged.entry.outcomes);
      expect(walked.rendered).toEqual(renderedItems(unpaged.text, BULLETS.outcome));
      expect(walked.rendered).toHaveLength(7);
    });

    it('pages serious events to their own end, on both channels', async () => {
      const study = resultsStudy(7, 5, 9);
      const unpaged = await run({}, study);
      const walked = await walk(
        study,
        (seriousEventOffset) => ({ adverseEventLimit: 2, seriousEventOffset }),
        (entry) => entry.filtersApplied?.nextSeriousEventOffset,
        (entry) => entry.adverseEvents!.seriousEvents as unknown[],
        BULLETS.serious,
      );

      expect(walked.pages).toBe(3);
      expect(walked.structured).toEqual(
        (unpaged.entry.adverseEvents!.seriousEvents as unknown[]).slice(),
      );
      expect(walked.rendered).toEqual(renderedItems(unpaged.text, BULLETS.serious));
    });

    it('pages other events to their own end, on both channels', async () => {
      const study = resultsStudy(7, 5, 9);
      const unpaged = await run({}, study);
      const walked = await walk(
        study,
        (otherEventOffset) => ({ adverseEventLimit: 4, otherEventOffset }),
        (entry) => entry.filtersApplied?.nextOtherEventOffset,
        (entry) => entry.adverseEvents!.otherEvents as unknown[],
        BULLETS.other,
      );

      expect(walked.pages).toBe(3);
      expect(walked.structured).toEqual(
        (unpaged.entry.adverseEvents!.otherEvents as unknown[]).slice(),
      );
      expect(walked.rendered).toEqual(renderedItems(unpaged.text, BULLETS.other));
    });

    it('discloses every continuation number on content[]', async () => {
      const { text } = await run({ outcomeLimit: 2, outcomeOffset: 2 });
      expect(text).toContain('2 of 7 outcome measures');
      expect(text).toContain('outcomeOffset 2');
      expect(text).toContain('next outcomeOffset 4');
    });

    describe('the Bounded: line states what came back and where to go next', () => {
      /** Every `<returned> of <total> <noun>` count on a page's Bounded: lines. */
      const boundedCounts = (text: string) =>
        [
          ...text.matchAll(
            /(\d+) of (\d+) (outcome measures|serious adverse events|other adverse events)/g,
          ),
        ].map(([, returned, total, noun]) => ({
          noun,
          returned: Number(returned),
          total: Number(total),
        }));

      const boundedLine = (text: string) => text.split('\n').find((l) => l.startsWith('_Bounded:'));

      it.each([
        { label: 'a limited window', extra: { outcomeLimit: 2, outcomeOffset: 2 }, returned: 2 },
        { label: 'an offset-only final window', extra: { outcomeOffset: 5 }, returned: 2 },
        {
          label: 'a window landing exactly on the end',
          extra: { outcomeOffset: 4, outcomeLimit: 3 },
          returned: 3,
        },
        { label: 'an offset at the end', extra: { outcomeOffset: 7 }, returned: 0 },
        { label: 'an offset past the end', extra: { outcomeOffset: 12 }, returned: 0 },
      ])(
        'counts the measures actually returned on $label, in both modes',
        async ({ extra, returned }) => {
          for (const summary of [false, true]) {
            const { entry, text } = await run({ ...extra, summary });
            expect(entry.outcomes).toHaveLength(returned);
            expect(boundedCounts(text)).toEqual([{ noun: 'outcome measures', returned, total: 7 }]);
          }
        },
      );

      it('renders a final window byte-exact, without a next offset to re-run with', async () => {
        const { text } = await run({ outcomeOffset: 5 });
        expect(boundedLine(text)).toBe(
          '_Bounded: returning 2 of 7 outcome measures (from outcomeOffset 5). Nothing remains past this window; re-run clinicaltrials_get_study_results with a lower outcomeOffset to reach the rows before it._',
        );
      });

      it('never tells the caller to continue from a next offset past the end', async () => {
        for (const summary of [false, true]) {
          const { entry, text } = await run({ outcomeOffset: 12, summary });
          expect(entry.filtersApplied?.nextOutcomeOffset).toBeUndefined();
          expect(boundedLine(text)).toContain('0 of 7 outcome measures (from outcomeOffset 12)');
          expect(boundedLine(text)).not.toContain('next offset');
          expect(boundedLine(text)).not.toContain('raise');
        }
      });

      it('counts event windows by what each list returned', async () => {
        const { entry, text } = await run({ seriousEventOffset: 3, otherEventOffset: 7 });
        expect(entry.adverseEvents!.seriousEvents as unknown[]).toHaveLength(2);
        expect(entry.adverseEvents!.otherEvents as unknown[]).toHaveLength(2);
        expect(boundedLine(text)).toBe(
          '_Bounded: returning 2 of 5 serious adverse events (from seriousEventOffset 3); 2 of 9 other adverse events (from otherEventOffset 7). Nothing remains past this window; re-run clinicaltrials_get_study_results with a lower seriousEventOffset / otherEventOffset to reach the rows before it._',
        );
      });

      it('counts an event list the shared limit did not cut by what it returned', async () => {
        // adverseEventLimit 3 cuts the 9 other events but not the 5 serious ones
        // starting at offset 3, which return their last 2.
        const { entry, text } = await run({ adverseEventLimit: 3, seriousEventOffset: 3 });
        expect(entry.adverseEvents!.seriousEvents as unknown[]).toHaveLength(2);
        expect(boundedCounts(text)).toEqual([
          { noun: 'serious adverse events', returned: 2, total: 5 },
          { noun: 'other adverse events', returned: 3, total: 9 },
        ]);
      });

      it('names only the bounds a summary page can use', async () => {
        const { text } = await run({ summary: true, outcomeLimit: 2, outcomeOffset: 2 });
        expect(boundedLine(text)).toBe(
          '_Bounded: returning 2 of 7 outcome measures (from outcomeOffset 2; next outcomeOffset 4). Re-run clinicaltrials_get_study_results with the named next offset to continue, or raise outcomeLimit for a larger page._',
        );
      });

      it('names every limit that cut a full-mode list', async () => {
        const { text } = await run({ outcomeLimit: 2, adverseEventLimit: 2 });
        expect(boundedLine(text)).toContain(
          'with the named next offset to continue, or raise outcomeLimit / adverseEventLimit for a larger page._',
        );
      });

      it('states each study’s own window in a multi-study call', async () => {
        mockService.getStudiesBatch.mockResolvedValue([
          resultsStudy(7, 5, 9),
          makeStudy('NCT87654321', true, {
            outcomeMeasuresModule: { outcomeMeasures: [outcomeMeasure(8), outcomeMeasure(9)] },
          }),
        ]);
        const result = await getStudyResults.handler(
          getStudyResults.input!.parse({
            nctIds: ['NCT12345678', 'NCT87654321'],
            sections: 'outcomes',
            outcomeLimit: 2,
            outcomeOffset: 2,
          }),
          createMockContext({ errors: getStudyResults.errors }),
        );
        const text = (getStudyResults.format!(result)[0] as { text: string }).text;
        const lines = text.split('\n').filter((l) => l.startsWith('_Bounded:'));
        expect(result.results[1]!.outcomes).toEqual([]);
        expect(lines).toEqual([
          '_Bounded: returning 2 of 7 outcome measures (from outcomeOffset 2; next outcomeOffset 4). Re-run clinicaltrials_get_study_results with the named next offset to continue, or raise outcomeLimit for a larger page._',
          '_Bounded: returning 0 of 2 outcome measures (from outcomeOffset 2). Nothing remains past this window; re-run clinicaltrials_get_study_results with a lower outcomeOffset to reach the rows before it._',
        ]);
      });

      it('matches the returned count on every page of a walk, in both modes', async () => {
        for (const summary of [false, true]) {
          for (let outcomeOffset = 0; outcomeOffset <= 8; outcomeOffset++) {
            const { entry, text } = await run({ summary, outcomeLimit: 3, outcomeOffset });
            const counts = boundedCounts(text);
            if (entry.filtersApplied === undefined) {
              expect(counts).toEqual([]);
              continue;
            }
            expect(counts).toEqual([
              { noun: 'outcome measures', returned: entry.outcomes!.length, total: 7 },
            ]);
            expect(boundedLine(text)!.includes('named next offset')).toBe(
              entry.filtersApplied.nextOutcomeOffset !== undefined,
            );
          }
        }
      });
    });

    it('keeps channel parity for an offset payload', async () => {
      const { result, text } = await run({
        outcomeLimit: 2,
        outcomeOffset: 2,
        adverseEventLimit: 3,
        seriousEventOffset: 1,
        otherEventOffset: 2,
      });
      expect(missingLeaves(result, text)).toEqual([]);
    });

    describe('summary-mode outcome windows (#149)', () => {
      /**
       * A measure carrying every per-measure field #146 adds — class
       * denominators, an analysis's description and compared groups, and an
       * analysis count — so a windowed page has to keep each one whole.
       */
      const subgroupOutcome = (n: number) => ({
        type: 'SECONDARY',
        title: `Outcome ${n}`,
        paramType: 'MEDIAN',
        unitOfMeasure: 'Days',
        denoms: [{ units: 'Participants', counts: [{ groupId: 'OG000', value: `${100 + n}` }] }],
        groups: [
          { id: 'OG000', title: `Arm ${n}A` },
          { id: 'OG001', title: `Arm ${n}B` },
        ],
        classes: [
          {
            title: `Male ${n}`,
            denoms: [{ units: 'Participants', counts: [{ groupId: 'OG000', value: `${50 + n}` }] }],
            categories: [{ measurements: [{ groupId: 'OG000', value: `${n}.5` }] }],
          },
          {
            title: `Female ${n}`,
            categories: [{ measurements: [{ groupId: 'OG000', value: '1' }] }],
          },
        ],
        analyses: [
          {
            groupIds: ['OG001', 'OG000'],
            groupDescription: `Analysis for Male ${n}`,
            paramValue: `1.${n}`,
          },
          { groupIds: ['OG000', 'OG001'], groupDescription: `Analysis for Female ${n}` },
        ],
      });

      const subgroupStudy = (count: number) =>
        makeStudy('NCT12345678', true, {
          outcomeMeasuresModule: {
            outcomeMeasures: Array.from({ length: count }, (_, i) => subgroupOutcome(i + 1)),
          },
        });

      it('walks summary outcomes to their end, item for item equal to the unpaged summary, on both channels', async () => {
        const study = subgroupStudy(7);
        const unpaged = await run({ summary: true, sections: 'outcomes' }, study);
        const walked = await walk(
          study,
          (outcomeOffset) => ({
            summary: true,
            sections: 'outcomes',
            outcomeLimit: 2,
            outcomeOffset,
          }),
          (entry) => entry.filtersApplied?.nextOutcomeOffset,
          (entry) => entry.outcomes!,
          BULLETS.outcome,
        );

        expect(walked.pages).toBe(4);
        expect(walked.structured).toEqual(unpaged.entry.outcomes);
        expect(walked.rendered).toEqual(renderedItems(unpaged.text, BULLETS.outcome));
        expect(walked.rendered).toHaveLength(7);
      });

      it('carries each windowed measure’s whole projection, #146 fields included', async () => {
        const { entry, text } = await run(
          { summary: true, sections: 'outcomes', outcomeLimit: 1, outcomeOffset: 4 },
          subgroupStudy(7),
        );
        expect(entry.outcomes).toHaveLength(1);
        const outcome = entry.outcomes![0]!;
        expect(outcome).toMatchObject({
          title: 'Outcome 5',
          analysisCount: 2,
          denoms: [{ units: 'Participants', counts: [{ group: 'Arm 5A', value: '105' }] }],
          topStatsFrom: {
            classTitle: 'Male 5',
            classDenoms: [{ units: 'Participants', counts: [{ group: 'Arm 5A', value: '55' }] }],
          },
          topAnalysis: {
            groupDescription: 'Analysis for Male 5',
            groupIds: ['OG001', 'OG000'],
            groups: ['Arm 5B', 'Arm 5A'],
          },
        });
        // Nothing on the page refers to a measure outside it.
        expect(JSON.stringify(entry.outcomes)).not.toMatch(/Arm [1-46-7]|Male [1-46-7]/);
        expect(text).toContain('Male 5 denominator (Participants): Arm 5A: 55');
        expect(text).toContain('groups: OG001 (Arm 5B), OG000 (Arm 5A), Analysis for Male 5');
        expect(missingLeaves(entry, text)).toEqual([]);
      });

      it('names no next offset when a summary window lands exactly on the end', async () => {
        const { entry } = await run(
          { summary: true, outcomeOffset: 4, outcomeLimit: 3 },
          subgroupStudy(7),
        );
        expect(entry.outcomes!.map((o) => o.title)).toEqual([
          'Outcome 5',
          'Outcome 6',
          'Outcome 7',
        ]);
        expect(entry.filtersApplied).toEqual({ totalOutcomes: 7, outcomeOffset: 4 });
      });

      it('returns an empty summary list with honest metadata for an offset at or past the end', async () => {
        for (const outcomeOffset of [7, 12]) {
          const { entry, result } = await run(
            { summary: true, sections: 'outcomes', outcomeOffset },
            subgroupStudy(7),
          );
          expect(entry.outcomes).toEqual([]);
          expect(entry.filtersApplied).toEqual({ totalOutcomes: 7, outcomeOffset });
          expect(result.truncated).toBe(true);
        }
      });

      it('returns every summarized measure with no filtersApplied when no outcome bound is passed', async () => {
        const { entry, result } = await run({ summary: true }, subgroupStudy(7));
        expect(entry.outcomes).toHaveLength(7);
        expect(entry.filtersApplied).toBeUndefined();
        expect(result.truncated).toBeUndefined();
      });

      it('keeps channel parity for a windowed summary payload', async () => {
        const { result, text } = await run(
          { summary: true, outcomeLimit: 2, outcomeOffset: 2 },
          resultsStudy(7, 5, 9),
        );
        expect(text).toContain(
          '2 of 7 outcome measures (from outcomeOffset 2; next outcomeOffset 4)',
        );
        expect(missingLeaves(result, text)).toEqual([]);
      });
    });

    it('rolls an offset-only trim into the batch truncated flag', async () => {
      const { result, text } = await run({ outcomeOffset: 3 });
      expect(result.truncated).toBe(true);
      expect(text).toContain('Truncated:');
    });

    it('deduplicates repeated nctIds to one entry, in first-occurrence order', async () => {
      mockService.getStudiesBatch.mockResolvedValue([
        resultsStudy(1, 0, 0),
        makeStudy('NCT87654321', true, {}),
      ]);
      const ctx = createMockContext({ errors: getStudyResults.errors });
      const input = getStudyResults.input!.parse({
        nctIds: ['NCT12345678', 'NCT87654321', 'NCT12345678'],
      });
      const result = await getStudyResults.handler(input, ctx);

      expect(result.results.map((r) => r.nctId)).toEqual(['NCT12345678', 'NCT87654321']);
      expect(mockService.getStudiesBatch).toHaveBeenCalledWith(
        ['NCT12345678', 'NCT87654321'],
        expect.anything(),
      );
    });

    describe('an offset the call cannot honor is stated, not ignored', () => {
      const reject = async (extra: Record<string, unknown>) => {
        mockService.getStudiesBatch.mockResolvedValue([resultsStudy(7, 5, 9)]);
        const ctx = createMockContext({ errors: getStudyResults.errors });
        const input = getStudyResults.input!.parse({ nctIds: 'NCT12345678', ...extra });
        return await Promise.resolve(getStudyResults.handler(input, ctx)).catch((e: unknown) => e);
      };

      it.each([
        { param: 'seriousEventOffset', extra: { summary: true, seriousEventOffset: 2 } },
        { param: 'otherEventOffset', extra: { summary: true, otherEventOffset: 2 } },
      ])('rejects $param in summary mode', async ({ param, extra }) => {
        expect(await reject(extra)).toMatchObject({
          code: JsonRpcErrorCode.ValidationError,
          data: { reason: 'offset_not_applicable', param },
        });
        expect(mockService.getStudiesBatch).not.toHaveBeenCalled();
      });

      it.each([
        { param: 'outcomeOffset', extra: { sections: 'adverseEvents', outcomeOffset: 2 } },
        {
          param: 'outcomeOffset',
          extra: { summary: true, sections: 'adverseEvents', outcomeOffset: 2 },
        },
        { param: 'seriousEventOffset', extra: { sections: 'outcomes', seriousEventOffset: 2 } },
        { param: 'otherEventOffset', extra: { sections: 'outcomes', otherEventOffset: 2 } },
      ])('rejects $param when sections excludes the list it targets', async ({ param, extra }) => {
        expect(await reject(extra)).toMatchObject({
          code: JsonRpcErrorCode.ValidationError,
          data: { reason: 'offset_not_applicable', param },
        });
        expect(mockService.getStudiesBatch).not.toHaveBeenCalled();
      });

      it('carries the declared recovery hint on the wire', async () => {
        const result = await runToolContract(getStudyResults, {
          nctIds: 'NCT12345678',
          summary: true,
          seriousEventOffset: 2,
        });
        expect(result.isError).toBe(true);
        expect(wireRecoveryHint(result)).toContain('summary: false');
      });

      it('no longer names outcomeOffset as summary-incompatible in the contract (#149)', () => {
        const contract = getStudyResults.errors!.find((e) => e.reason === 'offset_not_applicable')!;
        expect(contract.when).not.toContain('outcomeOffset');
        expect(contract.recovery).toContain('for an event offset, summary: false');
      });

      it('honors an offset whose section the sections filter includes', async () => {
        const { entry } = await run({ sections: 'outcomes', outcomeOffset: 5 });
        expect(entry.outcomes).toHaveLength(2);
      });

      it('honors outcomeOffset in summary mode (#149)', async () => {
        const { entry } = await run({ summary: true, outcomeOffset: 5 });
        expect(entry.outcomes!.map((o) => o.title)).toEqual(['Outcome 6', 'Outcome 7']);
        expect(entry.filtersApplied).toEqual({ totalOutcomes: 7, outcomeOffset: 5 });
      });
    });
  });

  describe('nctIds workload cap (#153)', () => {
    const ids = (n: number, start = 0) =>
      Array.from({ length: n }, (_, i) => `NCT${String(start + i).padStart(8, '0')}`);

    /** Upstream answers every requested ID with a results-less record. */
    const answerEvery = () =>
      mockService.getStudiesBatch.mockImplementation((requested: string[]) =>
        Promise.resolve(requested.map((id) => makeStudy(id, false))),
      );

    const textOf = (result: { content?: unknown }) =>
      (result.content as { text: string }[]).map((b) => b.text).join('\n');

    type Wire = {
      deferredNctIds?: string[];
      fetchErrors?: Array<{ nctId: string }>;
      results: Array<{ nctId: string }>;
    };

    // Characterization: calls the cap leaves alone keep today's output.
    it.each([
      { shape: '20 distinct IDs', raw: ids(20), distinct: ids(20) },
      {
        shape: '18 distinct IDs plus 2 repeats',
        raw: [...ids(9), 'NCT00000000', ...ids(9, 9), ids(1, 5)[0]!.toLowerCase()],
        distinct: ids(18),
      },
    ])('processes $shape with no deferral', async ({ raw, distinct }) => {
      answerEvery();
      const result = await runToolContract(getStudyResults, { nctIds: raw });
      const sc = result.structuredContent as Wire;
      expect(sc.results.map((r) => r.nctId)).toEqual(distinct);
      expect(sc).not.toHaveProperty('deferredNctIds');
      expect(mockService.getStudiesBatch).toHaveBeenCalledWith(distinct, expect.anything());
      expect(textOf(result)).not.toContain('Deferred');
    });

    it('processes the first 20 of 25 distinct IDs and defers the rest on both surfaces', async () => {
      answerEvery();
      const result = await runToolContract(getStudyResults, { nctIds: ids(25) });
      expect(result.isError).toBeFalsy();
      const sc = result.structuredContent as Wire;
      expect(sc.results.map((r) => r.nctId)).toEqual(ids(20));
      expect(sc.deferredNctIds).toEqual(ids(5, 20));
      expect(sc.fetchErrors).toBeUndefined();
      expect(mockService.getStudiesBatch).toHaveBeenCalledTimes(1);
      expect(mockService.getStudiesBatch).toHaveBeenCalledWith(ids(20), expect.anything());
      // The deferral leads content[], before any study renders.
      const line = `Deferred: 5 of 25 distinct NCT IDs are past the per-call cap of 20 and were not fetched. Pass them in a follow-up call: ${ids(5, 20).join(', ')}\n`;
      expect(textOf(result).slice(0, line.length)).toBe(line);
    });

    it('defers exactly one ID at 21 distinct', async () => {
      answerEvery();
      const result = await runToolContract(getStudyResults, { nctIds: ids(21) });
      const sc = result.structuredContent as Wire;
      expect(sc.results).toHaveLength(20);
      expect(sc.deferredNctIds).toEqual(['NCT00000020']);
      expect(textOf(result)).toContain(
        'Deferred: 1 of 21 distinct NCT IDs is past the per-call cap of 20 and was not fetched. Pass it in a follow-up call: NCT00000020',
      );
    });

    it('serves 500 distinct IDs: 20 fetched, 480 deferred in order', async () => {
      answerEvery();
      const result = await runToolContract(getStudyResults, { nctIds: ids(500), summary: true });
      const sc = result.structuredContent as Wire;
      expect(sc.results.map((r) => r.nctId)).toEqual(ids(20));
      expect(sc.deferredNctIds).toEqual(ids(480, 20));
      expect(textOf(result)).toContain(
        `Deferred: 480 of 500 distinct NCT IDs are past the per-call cap of 20 and were not fetched. Pass them in a follow-up call: ${ids(480, 20).join(', ')}\n`,
      );
    });

    it('applies the cap after deduplication, case variants included', async () => {
      answerEvery();
      const distinct = ids(22);
      // 30 entries, 22 distinct: repeats of already-seen IDs (one lowercased)
      // are interleaved before the 21st distinct ID appears.
      const raw = [
        ...distinct.slice(0, 15),
        distinct[2]!,
        distinct[3]!.toLowerCase(),
        ...distinct.slice(15, 20),
        distinct[0]!,
        distinct[1]!,
        distinct[20]!,
        distinct[4]!,
        ` ${distinct[21]!.toLowerCase()} `,
        distinct[20]!,
        distinct[19]!,
        distinct[18]!,
      ];
      expect(raw).toHaveLength(30);
      const result = await runToolContract(getStudyResults, { nctIds: raw });
      const sc = result.structuredContent as Wire;
      expect(sc.results.map((r) => r.nctId)).toEqual(distinct.slice(0, 20));
      // Normalized, deduplicated, first-occurrence order; nothing processed repeats here.
      expect(sc.deferredNctIds).toEqual(distinct.slice(20));
    });

    it.each([
      { path: 'the nctId alias', args: (list: string[]) => ({ nctId: list }) },
      {
        path: 'a JSON-stringified array',
        args: (list: string[]) => ({ nctIds: JSON.stringify(list) }),
      },
      {
        path: 'the nctId alias carrying a JSON-stringified array',
        args: (list: string[]) => ({ nctId: JSON.stringify(list) }),
      },
    ])('reaches the cap through $path', async ({ args }) => {
      answerEvery();
      const result = await runToolContract(getStudyResults, args(ids(23)) as never);
      expect(result.isError).toBeFalsy();
      const sc = result.structuredContent as Wire;
      expect(sc.results.map((r) => r.nctId)).toEqual(ids(20));
      expect(sc.deferredNctIds).toEqual(ids(3, 20));
    });

    type Rejection = { error: { code: number; message: string; data?: { reason?: string } } };

    /**
     * The framework undoes a stringified list only when the repaired call then
     * validates; otherwise it reports the call as sent. Every shape over the
     * ceiling must still name the ceiling, never the single-ID format error.
     */
    it.each([
      { path: 'the nctId alias', args: (list: string[]) => ({ nctId: list }) },
      {
        path: 'a JSON-stringified array',
        args: (list: string[]) => ({ nctIds: JSON.stringify(list) }),
      },
      {
        path: 'the nctId alias carrying a JSON-stringified array',
        args: (list: string[]) => ({ nctId: JSON.stringify(list) }),
      },
      {
        path: 'a JSON-stringified array of 21 distinct IDs padded with repeats',
        args: (list: string[]) => ({
          nctIds: JSON.stringify([...list.slice(0, 21), ...list.slice(21).map(() => list[0]!)]),
        }),
      },
    ])('rejects 501 entries through $path as the plain array is rejected', async ({ args }) => {
      const plain = (await runToolContract(getStudyResults, { nctIds: ids(501) }))
        .structuredContent as Rejection;
      const result = await runToolContract(getStudyResults, args(ids(501)) as never);
      const { error } = result.structuredContent as Rejection;

      expect(result.isError).toBe(true);
      expect(error.code).toBe(JsonRpcErrorCode.InvalidParams);
      expect(error.data?.reason).toBe('invalid_arguments');
      expect(error.message).toBe(plain.error.message);
      expect(error.message).toContain(
        'nctIds: Too big: expected at most 500 entries, repeats included (received 501).',
      );
      expect(error.message).not.toContain('NCTxxxxxxxx');
      expect(mockService.getStudiesBatch).not.toHaveBeenCalled();
    });

    it('serves a JSON-stringified array of exactly 500 entries', async () => {
      answerEvery();
      const result = await runToolContract(getStudyResults, {
        nctIds: JSON.stringify(ids(500)),
        summary: true,
      } as never);
      const sc = result.structuredContent as Wire;
      expect(result.isError).toBeFalsy();
      expect(sc.results.map((r) => r.nctId)).toEqual(ids(20));
      expect(sc.deferredNctIds).toEqual(ids(480, 20));
    });

    it('never reports a deferred ID as not found, even when upstream answers only some', async () => {
      // Upstream knows only the first ID; the 19 other processed IDs read as
      // not found, the 5 deferred ones were never asked about.
      mockService.getStudiesBatch.mockResolvedValue([makeStudy('NCT00000000', false)]);
      const result = await runToolContract(getStudyResults, { nctIds: ids(25) });
      const sc = result.structuredContent as Wire;
      expect(sc.fetchErrors?.map((e) => e.nctId)).toEqual(ids(19, 1));
      expect(sc.deferredNctIds).toEqual(ids(5, 20));
    });

    it('walks only the processed IDs on the per-ID fallback path', async () => {
      mockService.getStudiesBatch.mockRejectedValue(
        notFound('Study ID(s) not found or rejected by API: NCT00000000', {
          reason: 'ids_not_found',
        }),
      );
      mockService.getStudy.mockImplementation((id: string) =>
        Promise.resolve(makeStudy(id, false)),
      );
      const result = await runToolContract(getStudyResults, { nctIds: ids(24) });
      const sc = result.structuredContent as Wire;
      expect(mockService.getStudy).toHaveBeenCalledTimes(20);
      expect(mockService.getStudy.mock.calls.map((c) => c[0])).toEqual(ids(20));
      expect(sc.results).toHaveLength(20);
      expect(sc.deferredNctIds).toEqual(ids(4, 20));
    });

    it('keeps channel parity for a deferral', async () => {
      answerEvery();
      const ctx = createMockContext({ errors: getStudyResults.errors });
      const result = await getStudyResults.handler(
        getStudyResults.input!.parse({ nctIds: ids(22) }),
        ctx,
      );
      const text = (getStudyResults.format!(result)[0] as { text: string }).text;
      expect(result.deferredNctIds).toEqual(ids(2, 20));
      expect(missingLeaves(result, text)).toEqual([]);
    });
  });

  describe('error contract', () => {
    it('declares only reasons a handler path can throw (#101)', () => {
      // study_not_found is unreachable here: every missing study lands in
      // fetchErrors on a successful response (per #55). Pinned so a future
      // mechanical contract rollout cannot silently re-add a dead reason.
      expect(getStudyResults.errors?.map((e) => e.reason).sort()).toEqual([
        'blank_value',
        'filter_not_applicable',
        'offset_not_applicable',
        'rate_limited',
        'request_queue_full',
        'retry_deadline_exceeded',
        'upstream_rejected',
        'upstream_timeout',
        'upstream_unavailable',
      ]);
    });

    it('keeps returning a missing study as a fetchErrors entry, not a thrown contract (#101)', async () => {
      mockService.getStudiesBatch.mockResolvedValue([]);

      const ctx = createMockContext({ errors: getStudyResults.errors });
      const result = await getStudyResults.handler(
        getStudyResults.input!.parse({ nctIds: 'NCT00000000' }),
        ctx,
      );

      expect(result.results).toEqual([]);
      expect(result.fetchErrors).toEqual([{ nctId: 'NCT00000000', error: 'Study not found' }]);
    });
  });

  describe('rate-limit handling (#103)', () => {
    const batchRateLimit = () =>
      rateLimited('Rate limited by ClinicalTrials.gov after 3 retries', {
        path: '/studies',
        reason: 'rate_limited',
      });

    it('throws the declared rate_limited contract instead of falling back per ID', async () => {
      mockService.getStudiesBatch.mockRejectedValue(batchRateLimit());

      const ctx = createMockContext({ errors: getStudyResults.errors });
      const input = getStudyResults.input!.parse({
        nctIds: ['NCT03722472', 'NCT05956821', 'NCT02130466'],
      });

      await expect(getStudyResults.handler(input, ctx)).rejects.toMatchObject({
        code: JsonRpcErrorCode.RateLimited,
        data: { reason: 'rate_limited', retryable: true },
      });
    });

    it('issues no further upstream requests once the batch is rate-limited', async () => {
      mockService.getStudiesBatch.mockRejectedValue(batchRateLimit());
      mockService.getStudy.mockResolvedValue(makeStudy('NCT03722472', false));

      const ctx = createMockContext({ errors: getStudyResults.errors });
      const input = getStudyResults.input!.parse({
        nctIds: ['NCT03722472', 'NCT05956821', 'NCT02130466'],
      });

      await expect(getStudyResults.handler(input, ctx)).rejects.toThrow();
      expect(mockService.getStudy).not.toHaveBeenCalled();
    });

    it('carries the recovery hint from the declared contract on the wire', async () => {
      mockService.getStudiesBatch.mockRejectedValue(batchRateLimit());

      const result = await runToolContract(getStudyResults, { nctIds: 'NCT03722472' });

      expect(result.isError).toBe(true);
      expect(wireRecoveryHint(result)).toContain('rate-limited');
    });

    it('still falls back per ID for a typed non-rate-limit batch rejection', async () => {
      // Discrimination is on data.reason, not on the error being an McpError.
      mockService.getStudiesBatch.mockRejectedValue(
        notFound('Study ID(s) not found or rejected by API: NCT00000000', {
          reason: 'ids_not_found',
        }),
      );
      mockService.getStudy.mockImplementation(async (nctId: string) => {
        if (nctId === 'NCT00000000') {
          throw notFound('Study NCT00000000 not found', { reason: 'study_not_found' });
        }
        return makeStudy(nctId, false);
      });

      const ctx = createMockContext({ errors: getStudyResults.errors });
      const input = getStudyResults.input!.parse({ nctIds: ['NCT03722472', 'NCT00000000'] });
      const result = await getStudyResults.handler(input, ctx);

      expect(mockService.getStudy).toHaveBeenCalledTimes(2);
      expect(result.results.map((r) => r.nctId)).toEqual(['NCT03722472']);
      expect(result.fetchErrors).toEqual([
        { nctId: 'NCT00000000', error: expect.stringContaining('not found') },
      ]);
    });
  });

  describe('caller cancellation', () => {
    it('surfaces RequestCancelled instead of falling back per ID', async () => {
      mockService.getStudiesBatch.mockRejectedValue(
        requestCancelled('Request cancelled by caller'),
      );
      mockService.getStudy.mockResolvedValue(makeStudy('NCT03722472', false));

      const ctx = createMockContext({ errors: getStudyResults.errors });
      const input = getStudyResults.input!.parse({
        nctIds: ['NCT03722472', 'NCT05956821', 'NCT02130466'],
      });

      await expect(getStudyResults.handler(input, ctx)).rejects.toMatchObject({
        code: JsonRpcErrorCode.RequestCancelled,
      });
      expect(mockService.getStudy).not.toHaveBeenCalled();
    });
  });

  /**
   * The per-ID fallback answers the one batch failure it can fix — a malformed
   * ID rejecting the whole batch — and records only a study that does not exist
   * as one ID's own failure. An outage, the call's spent time budget, a rate
   * limit, or the caller cancelling would fail every remaining request the same
   * way, so each ends the call wherever it lands (#181, #201).
   */
  describe('failures that end the call (#181)', () => {
    const deadline = () =>
      timeout(
        "ClinicalTrials.gov did not answer within this call's 50000 ms time budget, which covers every request, retry, and wait the call makes.",
        { reason: 'retry_deadline_exceeded', deadlineMs: 50_000, path: '/studies' },
      );
    const outage = () =>
      serviceUnavailable('ClinicalTrials.gov API unavailable after retries', {
        path: '/studies',
        lastError: 'Error: HTTP 503',
        lastStatus: 503,
      });
    const malformedBatch = () =>
      notFound('Study ID(s) not found or rejected by API: NCT00000000', {
        reason: 'ids_not_found',
      });
    const THREE = ['NCT03722472', 'NCT05956821', 'NCT02130466'];
    const run = () =>
      getStudyResults.handler(
        getStudyResults.input!.parse({ nctIds: THREE }),
        createMockContext({ errors: getStudyResults.errors }),
      );

    it.each([
      ['an outage', outage],
      ['the call budget running out', deadline],
    ])('rethrows %s on the batch unchanged, sending no per-ID request', async (_label, error) => {
      const thrown = error();
      mockService.getStudiesBatch.mockRejectedValue(thrown);
      mockService.getStudy.mockResolvedValue(makeStudy('NCT03722472', false));

      await expect(run()).rejects.toBe(thrown);
      expect(mockService.getStudy).not.toHaveBeenCalled();
    });

    it.each([
      [
        'the call budget running out',
        deadline,
        {
          code: JsonRpcErrorCode.Timeout,
          data: { reason: 'retry_deadline_exceeded', deadlineMs: 50_000 },
        },
      ],
      [
        'the caller cancelling',
        () => requestCancelled('Request cancelled by caller', { path: '/studies/NCT05956821' }),
        { code: JsonRpcErrorCode.RequestCancelled, message: 'Request cancelled by caller' },
      ],
      [
        'a rate limit',
        () =>
          rateLimited('Rate limited by ClinicalTrials.gov after 3 retries', {
            path: '/studies/NCT05956821',
            reason: 'rate_limited',
          }),
        {
          code: JsonRpcErrorCode.RateLimited,
          data: { reason: 'rate_limited', retryable: true },
        },
      ],
    ])('ends the per-ID walk on %s, fetching no later ID', async (_label, error, expected) => {
      mockService.getStudiesBatch.mockRejectedValue(malformedBatch());
      mockService.getStudy.mockImplementation(async (nctId: string) => {
        if (nctId === 'NCT05956821') throw error();
        return makeStudy(nctId, false);
      });

      await expect(run()).rejects.toMatchObject(expected);
      expect(mockService.getStudy.mock.calls.map((c) => c[0])).toEqual(THREE.slice(0, 2));
    });

    /** The per-ID failures the service ends a /studies/{nctId} request with, by reason. */
    const PER_ID_PATH = '/studies/NCT05956821';
    const perIdUnavailable = () =>
      serviceUnavailable(
        `ClinicalTrials.gov API unavailable after retries: ${PER_ID_PATH} returned HTTP 503.`,
        {
          path: PER_ID_PATH,
          lastError: 'Error: HTTP 503',
          lastStatus: 503,
          reason: 'upstream_unavailable',
        },
      );
    const perIdTimeout = () =>
      timeout('ClinicalTrials.gov timed out (HTTP 504) on the last attempt', {
        path: PER_ID_PATH,
        lastError: 'Error: HTTP 504',
        lastStatus: 504,
        reason: 'upstream_timeout',
      });
    const perIdRejected = () =>
      serviceUnavailable('ClinicalTrials.gov returned HTTP 403 Forbidden.', {
        path: PER_ID_PATH,
        status: 403,
        reason: 'upstream_rejected',
        retryable: false,
      });
    /** The walk with the second of THREE failing as given. */
    const failSecond = (error: () => unknown) => {
      mockService.getStudiesBatch.mockRejectedValue(malformedBatch());
      mockService.getStudy.mockImplementation(async (nctId: string) => {
        if (nctId === 'NCT05956821') throw error();
        return makeStudy(nctId, false);
      });
    };

    it.each([
      ['upstream_unavailable', perIdUnavailable],
      ['upstream_timeout', perIdTimeout],
      ['upstream_rejected', perIdRejected],
      ['an outage carrying no reason', outage],
      ['a plain Error', () => new Error('socket hang up')],
    ])(
      'ends the per-ID walk on %s, rethrowing it unchanged and fetching no later ID (#201)',
      async (_label, error) => {
        const thrown = error();
        failSecond(() => thrown);

        await expect(run()).rejects.toBe(thrown);
        expect(mockService.getStudy.mock.calls.map((c) => c[0])).toEqual(THREE.slice(0, 2));
      },
    );

    it.each([
      ['upstream_unavailable', perIdUnavailable],
      ['upstream_timeout', perIdTimeout],
      ['upstream_rejected', perIdRejected],
    ] as const)(
      'carries a per-ID %s to both surfaces with its declared recovery (#201)',
      async (reason, error) => {
        failSecond(error);
        const recovery = getStudyResults.errors!.find((e) => e.reason === reason)!.recovery;

        const result = await runToolContract(getStudyResults, { nctIds: THREE });
        const wire = (result.structuredContent as { error: { data: Record<string, unknown> } })
          .error;

        expect(result.isError).toBe(true);
        expect(wire.data).toMatchObject({ reason, path: PER_ID_PATH });
        expect(wireRecoveryHint(result)).toBe(recovery);
        expect((result.content as { text: string }[])[0]!.text).toContain(`Recovery: ${recovery}`);
        expect(mockService.getStudy.mock.calls.map((c) => c[0])).toEqual(THREE.slice(0, 2));
      },
    );

    it('keeps a per-ID study_not_found as that ID’s fetch error and fetches the rest (#201)', async () => {
      failSecond(() => notFound('Study NCT05956821 not found', { reason: 'study_not_found' }));

      const result = await run();

      expect(mockService.getStudy.mock.calls.map((c) => c[0])).toEqual(THREE);
      expect(result.results.map((r) => r.nctId)).toEqual(['NCT03722472', 'NCT02130466']);
      expect(result.fetchErrors).toEqual([
        { nctId: 'NCT05956821', error: 'Study NCT05956821 not found' },
      ]);
    });
  });

  /**
   * The walk keys on the reason the service gives each record: the plain-text
   * 404 for an ID with no study and the 400 the single-study route answers
   * NCT00000000 with both come back study_not_found, while a record that fails
   * every attempt keeps the reason of that failure. Run against the real
   * service, since the mechanism is its tagging meeting the handler's check
   * (#201). Response bodies are the live route's, verbatim.
   */
  describe('the per-ID walk records only studies that do not exist (#201)', () => {
    const plainText = (body: string, status: number) => () =>
      new Response(body, { status, headers: { 'content-type': 'text/plain; charset=UTF-8' } });
    const record = (nctId: string) => () =>
      new Response(JSON.stringify(makeStudy(nctId, false)), {
        headers: { 'content-type': 'application/json' },
      });
    const NO_STUDY = plainText('NCT number NCT99999999 not found', 404);
    const MALFORMED_ID = plainText('Parameter `nctId` has incorrect format', 400);

    /**
     * One call through the real service: the batch refused by a 400 that names
     * no item — the one refusal the walk still answers, since a refusal naming
     * its item re-sends the batch without that ID (#207) — then each
     * /studies/{nctId} answered from `perId`. Returns the result and every path
     * requested, in order.
     */
    const runWalk = async (nctIds: string[], perId: Map<string, () => Response>) => {
      const { ClinicalTrialsService } = await vi.importActual<
        typeof import('@/services/clinical-trials/clinical-trials-service.js')
      >('@/services/clinical-trials/clinical-trials-service.js');
      const paths: string[] = [];
      vi.stubGlobal('fetch', (url: string | URL) => {
        const { pathname } = new URL(String(url));
        paths.push(pathname);
        if (pathname === '/v2/studies') {
          return Promise.resolve(
            plainText('filter.ids has incorrect format for value NCT00000000', 400)(),
          );
        }
        const answer = perId.get(pathname.replace('/v2/studies/', ''));
        if (!answer) throw new Error(`Unexpected request: ${pathname}`);
        return Promise.resolve(answer());
      });
      vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'Date'] });
      try {
        mockGetService.mockReturnValue(
          new ClinicalTrialsService(
            { apiBaseUrl: 'https://test.api/v2', requestTimeoutMs: 30_000, maxPageSize: 100 },
            { maxRetries: 2, validateFieldsLocally: false },
          ) as never,
        );
        let settled = false;
        const outcome = runToolContract(getStudyResults, { nctIds }).finally(() => {
          settled = true;
        });
        while (!settled) await vi.advanceTimersToNextTimerAsync();
        return { result: await outcome, paths };
      } finally {
        vi.useRealTimers();
        vi.unstubAllGlobals();
      }
    };

    it('records a 404 and the NCT00000000 refusal as fetch errors and fetches every other ID', async () => {
      const { result, paths } = await runWalk(
        ['NCT03722472', 'NCT99999999', 'NCT00000000', 'NCT02130466'],
        new Map([
          ['NCT03722472', record('NCT03722472')],
          ['NCT99999999', NO_STUDY],
          ['NCT00000000', MALFORMED_ID],
          ['NCT02130466', record('NCT02130466')],
        ]),
      );
      const sc = result.structuredContent as {
        fetchErrors?: Array<{ nctId: string; error: string }>;
        results: Array<{ nctId: string }>;
      };
      const text = (result.content as { text: string }[])[0]!.text;

      expect(paths).toEqual([
        '/v2/studies',
        '/v2/studies/NCT03722472',
        '/v2/studies/NCT99999999',
        '/v2/studies/NCT00000000',
        '/v2/studies/NCT02130466',
      ]);
      expect(sc.results.map((r) => r.nctId)).toEqual(['NCT03722472', 'NCT02130466']);
      expect(sc.fetchErrors).toEqual([
        { nctId: 'NCT99999999', error: 'Study NCT99999999 not found' },
        {
          nctId: 'NCT00000000',
          error: 'Study NCT00000000 not found. Verify the NCT ID exists on ClinicalTrials.gov.',
        },
      ]);
      expect(text).toContain(
        'Fetch errors: NCT99999999: Study NCT99999999 not found, NCT00000000: Study NCT00000000 not found. Verify the NCT ID exists on ClinicalTrials.gov.',
      );
    });

    it('ends upstream_unavailable on both surfaces when a record fails every attempt, requesting no later ID', async () => {
      const { result, paths } = await runWalk(
        ['NCT03722472', 'NCT05956821', 'NCT00000000'],
        new Map([
          ['NCT03722472', record('NCT03722472')],
          ['NCT05956821', plainText('Service Unavailable', 503)],
          ['NCT00000000', MALFORMED_ID],
        ]),
      );
      const error = (
        result.structuredContent as { error: { code: number; data: Record<string, unknown> } }
      ).error;

      // The batch, the first record, then the second's three attempts — never the third.
      expect(paths).toEqual([
        '/v2/studies',
        '/v2/studies/NCT03722472',
        '/v2/studies/NCT05956821',
        '/v2/studies/NCT05956821',
        '/v2/studies/NCT05956821',
      ]);
      expect(result.isError).toBe(true);
      expect(error.code).toBe(JsonRpcErrorCode.ServiceUnavailable);
      expect(error.data).toMatchObject({
        reason: 'upstream_unavailable',
        path: '/studies/NCT05956821',
        lastStatus: 503,
      });
      expect(wireRecoveryHint(result)).toMatch(/^Retry the same call unchanged/);
      expect((result.content as { text: string }[])[0]!.text).toContain(
        'Recovery: Retry the same call unchanged',
      );
    });
  });

  /**
   * A batch refused over one malformed ID is re-sent without it, so the call
   * spends one request per refused ID instead of one per requested ID. Run
   * against the real service, since the mechanism is its reading of the
   * refusal meeting the handler's loop. The fake /studies answers as the live
   * endpoint does: a 400 naming the position of the first refused ID in the
   * list as sent, else a page of the requested studies that exist (#207).
   */
  describe('#207 a batch refused over one ID is re-sent without it', () => {
    const REFUSED = 'NCT00000000';
    /** Refused only by this fake, so a call can carry two refused IDs. */
    const ALSO_REFUSED = 'NCT11111111';
    const ABSENT = 'NCT99999999';
    const ALIAS = 'NCT02026375';
    const CANONICAL = 'NCT02141633';
    const notFoundText = (nctId: string) =>
      `Study ${nctId} not found. Verify the NCT ID exists on ClinicalTrials.gov.`;
    const plainText = (body: string, status: number) =>
      new Response(body, { status, headers: { 'content-type': 'text/plain; charset=UTF-8' } });
    const json = (body: unknown) =>
      new Response(JSON.stringify(body), { headers: { 'content-type': 'application/json' } });
    const studyFor = (nctId: string) =>
      nctId === ALIAS ? makeStudy(CANONICAL, false, undefined, [ALIAS]) : makeStudy(nctId, false);
    /** Twenty distinct IDs, NCT00000000 eleventh and NCT99999999 seventeenth. */
    const TWENTY = [
      'NCT03722472',
      'NCT05956821',
      'NCT02130466',
      'NCT03548935',
      'NCT02026375',
      'NCT02141633',
      'NCT00565435',
      'NCT00741858',
      'NCT00008905',
      'NCT00010478',
      REFUSED,
      'NCT03288740',
      'NCT04280705',
      'NCT05226598',
      'NCT05580003',
      'NCT06760819',
      ABSENT,
      'NCT12345678',
      'NCT00000001',
      'NCT01234567',
    ];

    interface SentRequest {
      fields?: string | null;
      ids?: string[];
      pageSize?: string | null;
      path: string;
    }

    /**
     * One call through the real service. /studies refuses the first ID in
     * `refused` it carries, unless `batchAnswer` answers the n-th batch (from 1)
     * itself; /studies/{nctId} answers from `perId`. Returns the handler's
     * outcome, its rendered text, every request sent, and the call's log.
     */
    const runCall = async (
      nctIds: string[],
      {
        batchAnswer,
        perId = new Map<string, () => Response>(),
        refused = new Set([REFUSED, ALSO_REFUSED]),
      }: {
        batchAnswer?: (n: number) => Response | undefined;
        perId?: Map<string, () => Response>;
        refused?: Set<string>;
      } = {},
    ) => {
      const { ClinicalTrialsService } = await vi.importActual<
        typeof import('@/services/clinical-trials/clinical-trials-service.js')
      >('@/services/clinical-trials/clinical-trials-service.js');
      const sent: SentRequest[] = [];
      vi.stubGlobal('fetch', (url: string | URL) => {
        const { pathname, searchParams } = new URL(String(url));
        if (pathname !== '/v2/studies') {
          sent.push({ path: pathname });
          const answer = perId.get(pathname.replace('/v2/studies/', ''));
          if (!answer) throw new Error(`Unexpected request: ${pathname}`);
          return Promise.resolve(answer());
        }
        const ids = searchParams.get('filter.ids')?.split('|') ?? [];
        sent.push({
          path: pathname,
          ids,
          fields: searchParams.get('fields'),
          pageSize: searchParams.get('pageSize'),
        });
        const own = batchAnswer?.(sent.filter((r) => r.path === '/v2/studies').length);
        if (own) return Promise.resolve(own);
        const item = ids.findIndex((id) => refused.has(id)) + 1;
        if (item > 0) {
          return Promise.resolve(
            plainText(`Item ${item} in parameter \`filter.ids\` has incorrect format`, 400),
          );
        }
        return Promise.resolve(json({ studies: ids.filter((id) => id !== ABSENT).map(studyFor) }));
      });
      vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'Date'] });
      try {
        mockGetService.mockReturnValue(
          new ClinicalTrialsService(
            { apiBaseUrl: 'https://test.api/v2', requestTimeoutMs: 30_000, maxPageSize: 100 },
            { maxRetries: 2, validateFieldsLocally: false },
          ) as never,
        );
        const ctx = createMockContext({ errors: getStudyResults.errors });
        let settled = false;
        const outcome = Promise.resolve(
          getStudyResults.handler(getStudyResults.input!.parse({ nctIds }), ctx),
        )
          .then(
            (value) => ({ value }),
            (error: unknown) => ({ error }),
          )
          .finally(() => {
            settled = true;
          });
        while (!settled) await vi.advanceTimersToNextTimerAsync();
        const done = await outcome;
        const log = (ctx.log as MockContextLogger).calls;
        if ('error' in done) return { error: done.error, sent, log };
        const text = (getStudyResults.format!(done.value)[0] as { text: string }).text;
        return { result: done.value, text, sent, log };
      } finally {
        vi.useRealTimers();
        vi.unstubAllGlobals();
      }
    };

    it('re-sends the batch without the refused ID: two requests, both on the batch projection', async () => {
      const { result, text, sent, log } = await runCall(['NCT03548935', REFUSED]);

      expect(sent.map((r) => [r.path, r.ids, r.pageSize])).toEqual([
        ['/v2/studies', ['NCT03548935', REFUSED], '2'],
        ['/v2/studies', ['NCT03548935'], '1'],
      ]);
      expect(sent[0]!.fields).toContain('ResultsSection');
      expect(sent[1]!.fields).toBe(sent[0]!.fields);
      expect(result!.results.map((r) => r.nctId)).toEqual(['NCT03548935']);
      expect(result!.fetchErrors).toEqual([{ nctId: REFUSED, error: notFoundText(REFUSED) }]);
      expect(text).toContain(`Fetch errors: ${REFUSED}: ${notFoundText(REFUSED)}`);
      // The warning a client sees on notifications/message blames the refused ID alone.
      const warnings = JSON.stringify(log.filter((c) => c.level === 'warning'));
      expect(warnings).toContain(REFUSED);
      expect(warnings).not.toContain('NCT03548935');
    });

    it('sends two requests for twenty IDs with the refused one eleventh, and none per ID', async () => {
      const { result, sent } = await runCall(TWENTY);

      expect(sent.map((r) => r.path)).toEqual(['/v2/studies', '/v2/studies']);
      expect(sent[0]!.ids).toEqual(TWENTY);
      expect(sent[1]!.ids).toEqual(TWENTY.filter((id) => id !== REFUSED));
      expect(result!.results).toHaveLength(18);
      // Requested order: the refused ID (11th) ahead of the one absent from the re-sent page (17th).
      expect(result!.fetchErrors).toEqual([
        { nctId: REFUSED, error: notFoundText(REFUSED) },
        { nctId: ABSENT, error: 'Study not found' },
      ]);
    });

    it('sends one request for the refused ID alone, and none with an empty filter.ids', async () => {
      const { result, text, sent } = await runCall([REFUSED]);

      expect(sent.map((r) => [r.path, r.ids])).toEqual([['/v2/studies', [REFUSED]]]);
      expect(result!.results).toEqual([]);
      expect(result!.fetchErrors).toEqual([{ nctId: REFUSED, error: notFoundText(REFUSED) }]);
      expect(text).toContain(`Fetch errors: ${REFUSED}: ${notFoundText(REFUSED)}`);
    });

    it('re-sends once per refused ID when the re-sent batch is refused too', async () => {
      const { result, sent } = await runCall([REFUSED, ALSO_REFUSED, 'NCT03548935']);

      // Item 1 of the list sent, then item 1 of the re-sent one.
      expect(sent.map((r) => r.ids)).toEqual([
        [REFUSED, ALSO_REFUSED, 'NCT03548935'],
        [ALSO_REFUSED, 'NCT03548935'],
        ['NCT03548935'],
      ]);
      expect(result!.results.map((r) => r.nctId)).toEqual(['NCT03548935']);
      expect(result!.fetchErrors).toEqual([
        { nctId: REFUSED, error: notFoundText(REFUSED) },
        { nctId: ALSO_REFUSED, error: notFoundText(ALSO_REFUSED) },
      ]);
    });

    it('keeps fetchErrors in requested order, refused and absent IDs together', async () => {
      const { result, text, sent } = await runCall(['NCT03548935', REFUSED, ABSENT, ALSO_REFUSED]);

      // Item 2 of the list sent, then item 3 of the re-sent one.
      expect(sent.map((r) => r.ids)).toEqual([
        ['NCT03548935', REFUSED, ABSENT, ALSO_REFUSED],
        ['NCT03548935', ABSENT, ALSO_REFUSED],
        ['NCT03548935', ABSENT],
      ]);
      expect(result!.fetchErrors).toEqual([
        { nctId: REFUSED, error: notFoundText(REFUSED) },
        { nctId: ABSENT, error: 'Study not found' },
        { nctId: ALSO_REFUSED, error: notFoundText(ALSO_REFUSED) },
      ]);
      expect(text).toContain(
        `Fetch errors: ${REFUSED}: ${notFoundText(REFUSED)}, ${ABSENT}: Study not found, ${ALSO_REFUSED}: ${notFoundText(ALSO_REFUSED)}`,
      );
    });

    it('stops once every ID is refused, sending no request with an empty filter.ids', async () => {
      const both = new Set([REFUSED, ALSO_REFUSED, 'NCT22222222']);
      const { result, sent } = await runCall([REFUSED, ALSO_REFUSED, 'NCT22222222'], {
        refused: both,
      });

      expect(sent.map((r) => r.ids)).toEqual([
        [REFUSED, ALSO_REFUSED, 'NCT22222222'],
        [ALSO_REFUSED, 'NCT22222222'],
        ['NCT22222222'],
      ]);
      expect(result!.results).toEqual([]);
      expect(result!.fetchErrors?.map((e) => e.nctId)).toEqual([
        REFUSED,
        ALSO_REFUSED,
        'NCT22222222',
      ]);
    });

    it('resolves an alias batched beside the refused ID after the re-send (#127)', async () => {
      const { result, sent } = await runCall([ALIAS, REFUSED]);

      expect(sent.map((r) => r.ids)).toEqual([[ALIAS, REFUSED], [ALIAS]]);
      expect(result!.results).toHaveLength(1);
      expect(result!.results[0]).toMatchObject({ nctId: ALIAS, canonicalNctId: CANONICAL });
      expect(result!.fetchErrors).toEqual([{ nctId: REFUSED, error: notFoundText(REFUSED) }]);
    });

    it('sends the one batch request a call with no refused ID sends', async () => {
      const { result, sent } = await runCall(['NCT03548935', ABSENT]);

      expect(sent.map((r) => r.ids)).toEqual([['NCT03548935', ABSENT]]);
      expect(result!.fetchErrors).toEqual([{ nctId: ABSENT, error: 'Study not found' }]);
    });

    it('never sends a deferred ID, in the first batch or a re-sent one', async () => {
      const { result, sent } = await runCall([...TWENTY, 'NCT05555555']);

      expect(sent).toHaveLength(2);
      expect(sent.flatMap((r) => r.ids)).not.toContain('NCT05555555');
      expect(result!.deferredNctIds).toEqual(['NCT05555555']);
    });

    it('walks the IDs a re-sent batch carries when its 400 names no item', async () => {
      const { result, sent } = await runCall(['NCT03548935', REFUSED, 'NCT05956821'], {
        batchAnswer: (n) =>
          n === 2 ? plainText('filter.ids has incorrect format for value XYZ', 400) : undefined,
        perId: new Map([
          ['NCT03548935', () => json(makeStudy('NCT03548935', false))],
          ['NCT05956821', () => json(makeStudy('NCT05956821', false))],
        ]),
      });

      // The refused ID is never fetched one by one: it is already answered.
      expect(sent.map((r) => r.path)).toEqual([
        '/v2/studies',
        '/v2/studies',
        '/v2/studies/NCT03548935',
        '/v2/studies/NCT05956821',
      ]);
      expect(result!.results.map((r) => r.nctId)).toEqual(['NCT03548935', 'NCT05956821']);
      expect(result!.fetchErrors).toEqual([{ nctId: REFUSED, error: notFoundText(REFUSED) }]);
    });

    it('walks every ID when the 400 names an item past the end of the list sent', async () => {
      const { result, sent } = await runCall(['NCT03548935', REFUSED], {
        batchAnswer: () => plainText('Item 9 in parameter `filter.ids` has incorrect format', 400),
        perId: new Map([
          ['NCT03548935', () => json(makeStudy('NCT03548935', false))],
          [REFUSED, () => plainText('Parameter `nctId` has incorrect format', 400)],
        ]),
      });

      expect(sent.map((r) => r.path)).toEqual([
        '/v2/studies',
        '/v2/studies/NCT03548935',
        `/v2/studies/${REFUSED}`,
      ]);
      expect(result!.results.map((r) => r.nctId)).toEqual(['NCT03548935']);
      expect(result!.fetchErrors).toEqual([{ nctId: REFUSED, error: notFoundText(REFUSED) }]);
    });

    it('ends upstream_unavailable when the re-sent batch fails every attempt, fetching no ID alone', async () => {
      const { error, sent } = await runCall(['NCT03548935', REFUSED, 'NCT05956821'], {
        batchAnswer: (n) => (n > 1 ? plainText('Service Unavailable', 503) : undefined),
      });

      // The refused batch, then the re-sent one's three attempts.
      expect(sent.map((r) => [r.path, r.ids])).toEqual([
        ['/v2/studies', ['NCT03548935', REFUSED, 'NCT05956821']],
        ...Array.from({ length: 3 }, () => ['/v2/studies', ['NCT03548935', 'NCT05956821']]),
      ]);
      expect(error).toBeInstanceOf(McpError);
      expect(error).toMatchObject({
        code: JsonRpcErrorCode.ServiceUnavailable,
        data: { reason: 'upstream_unavailable', lastStatus: 503 },
      });
    });

    /** The first batch refused over NCT00000000 as the service reports it, then `second`. */
    const THREE = ['NCT03722472', REFUSED, 'NCT02130466'];
    const refusedBatch = () =>
      notFound(notFoundText(REFUSED), { reason: 'ids_not_found', invalid: [REFUSED] });

    it.each([
      [
        'upstream_unavailable',
        () => serviceUnavailable('HTTP 503', { reason: 'upstream_unavailable' }),
      ],
      ['upstream_timeout', () => timeout('HTTP 504', { reason: 'upstream_timeout' })],
      ['upstream_rejected', () => serviceUnavailable('HTTP 403', { reason: 'upstream_rejected' })],
      [
        'retry_deadline_exceeded',
        () => timeout('Call budget spent', { reason: 'retry_deadline_exceeded' }),
      ],
      ['a cancellation', () => requestCancelled('Request cancelled by caller')],
    ])(
      'ends the call on a re-sent batch failing %s, rethrowing it unchanged with no per-ID request',
      async (_label, error) => {
        const thrown = error();
        mockService.getStudiesBatch.mockRejectedValueOnce(refusedBatch()).mockRejectedValue(thrown);

        await expect(
          getStudyResults.handler(
            getStudyResults.input!.parse({ nctIds: THREE }),
            createMockContext({ errors: getStudyResults.errors }),
          ),
        ).rejects.toBe(thrown);
        expect(mockService.getStudiesBatch.mock.calls.map((c) => c[0])).toEqual([
          THREE,
          ['NCT03722472', 'NCT02130466'],
        ]);
        expect(mockService.getStudy).not.toHaveBeenCalled();
      },
    );

    it('ends a re-sent batch’s rate limit through the declared rate_limited contract', async () => {
      mockService.getStudiesBatch.mockRejectedValueOnce(refusedBatch()).mockRejectedValue(
        rateLimited('Rate limited by ClinicalTrials.gov after 3 retries', {
          reason: 'rate_limited',
        }),
      );

      const result = await runToolContract(getStudyResults, { nctIds: THREE });

      expect(result.isError).toBe(true);
      expect(
        (result.structuredContent as { error: { code: number; data: Record<string, unknown> } })
          .error,
      ).toMatchObject({
        code: JsonRpcErrorCode.RateLimited,
        data: { reason: 'rate_limited', retryable: true },
      });
      expect(wireRecoveryHint(result)).toBe(
        getStudyResults.errors!.find((e) => e.reason === 'rate_limited')!.recovery,
      );
      expect(mockService.getStudiesBatch).toHaveBeenCalledTimes(2);
      expect(mockService.getStudy).not.toHaveBeenCalled();
    });
  });

  /**
   * The batch projects five fixed names, so checking them against the field
   * index buys nothing — and a hung /studies/metadata read used to end the call
   * at its 50 s budget before the batch went out. Run against the real service,
   * since the mechanism is the service skipping that check.
   */
  describe('the results batch reads no field metadata (#192)', () => {
    it('sends the batch alone on a field-validating service, with /studies/metadata hung', async () => {
      const { ClinicalTrialsService } = await vi.importActual<
        typeof import('@/services/clinical-trials/clinical-trials-service.js')
      >('@/services/clinical-trials/clinical-trials-service.js');
      const paths: string[] = [];
      vi.stubGlobal('fetch', (url: string | URL, init?: RequestInit) => {
        const { pathname } = new URL(String(url));
        paths.push(pathname);
        if (pathname === '/v2/studies/metadata') {
          return new Promise((_resolve, reject) => {
            init?.signal?.addEventListener('abort', () => reject(init.signal?.reason), {
              once: true,
            });
          });
        }
        return Promise.resolve(
          new Response(JSON.stringify({ studies: [makeStudy('NCT12345678', false)] }), {
            headers: { 'content-type': 'application/json' },
          }),
        );
      });
      vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'Date'] });
      try {
        mockGetService.mockReturnValue(
          new ClinicalTrialsService(
            { apiBaseUrl: 'https://test.api/v2', requestTimeoutMs: 30_000, maxPageSize: 100 },
            { validateFieldsLocally: true },
          ) as never,
        );
        let settled = false;
        const outcome = Promise.resolve(
          getStudyResults.handler(
            getStudyResults.input!.parse({ nctIds: 'NCT12345678' }),
            createMockContext({ errors: getStudyResults.errors }),
          ),
        )
          .then(
            (value) => ({ value }),
            (error: unknown) => ({ error }),
          )
          .finally(() => {
            settled = true;
          });
        while (!settled) await vi.advanceTimersToNextTimerAsync();
        const done = await outcome;
        if ('error' in done) throw done.error;

        const result = done.value;
        expect(paths).toEqual(['/v2/studies']);
        expect(result.studiesWithoutResults).toEqual(['NCT12345678']);
      } finally {
        vi.useRealTimers();
        vi.unstubAllGlobals();
      }
    });
  });

  /**
   * A batch body that is not a search page is an outage the per-ID fallback
   * cannot answer — each per-ID request meets the same upstream — so the call
   * ends upstream_unavailable once the batch's own retries are spent. Run
   * against the real service, since the mechanism is its envelope check (#196).
   */
  describe('a malformed batch body ends the call (#196)', () => {
    it('ends upstream_unavailable on both surfaces after the batch retries, with no per-ID request', async () => {
      const { ClinicalTrialsService } = await vi.importActual<
        typeof import('@/services/clinical-trials/clinical-trials-service.js')
      >('@/services/clinical-trials/clinical-trials-service.js');
      const paths: string[] = [];
      vi.stubGlobal('fetch', (url: string | URL) => {
        paths.push(new URL(String(url)).pathname);
        // Cut off mid-record, as a transfer that dropped part-way leaves it.
        return Promise.resolve(
          new Response('{"studies":[{"protocolSection":{"identificationModule":', {
            headers: { 'content-type': 'application/json' },
          }),
        );
      });
      vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'Date'] });
      try {
        mockGetService.mockReturnValue(
          new ClinicalTrialsService(
            { apiBaseUrl: 'https://test.api/v2', requestTimeoutMs: 30_000, maxPageSize: 100 },
            { maxRetries: 2, validateFieldsLocally: false },
          ) as never,
        );
        let settled = false;
        const outcome = runToolContract(getStudyResults, {
          nctIds: ['NCT03722472', 'NCT05956821'],
        }).finally(() => {
          settled = true;
        });
        while (!settled) await vi.advanceTimersToNextTimerAsync();
        const result = await outcome;
        const error = (
          result.structuredContent as { error: { code: number; data: Record<string, unknown> } }
        ).error;

        // The batch on each of its three attempts, then nothing: no /studies/{nctId}.
        expect(paths).toEqual(['/v2/studies', '/v2/studies', '/v2/studies']);
        expect(result.isError).toBe(true);
        expect(error.code).toBe(JsonRpcErrorCode.ServiceUnavailable);
        expect(error.data).toMatchObject({ reason: 'upstream_unavailable', path: '/studies' });
        expect(wireRecoveryHint(result)).toMatch(/^Retry the same call unchanged/);
        expect((result.content as { text: string }[])[0]!.text).toContain(
          'Recovery: Retry the same call unchanged',
        );
      } finally {
        vi.useRealTimers();
        vi.unstubAllGlobals();
      }
    });
  });

  describe('blank supplied values (#99)', () => {
    // Through the real `.input.parse()` path — no hand-built input bypassing
    // the schema. A schema `.min(1)` would preempt the handler and surface a
    // bare -32602 carrying no reason and no recovery hint (#109).
    it('answers an empty sections list with the typed blank_value contract', async () => {
      mockService.getStudiesBatch.mockResolvedValue([makeStudy('NCT12345678', true, {})]);
      const ctx = createMockContext({ errors: getStudyResults.errors });

      await expect(
        getStudyResults.handler(
          getStudyResults.input!.parse({ nctIds: 'NCT12345678', sections: [] }),
          ctx,
        ),
      ).rejects.toMatchObject({
        code: JsonRpcErrorCode.ValidationError,
        data: { reason: 'blank_value', param: 'sections' },
      });
      expect(mockService.getStudiesBatch).not.toHaveBeenCalled();
    });

    // nctIds is required and had no handler guard at all: dropping the schema
    // constraint alone would let `[]` through to a zero-iteration loop and
    // answer `{ results: [] }` as a silent success.
    it('answers an empty nctIds list with the typed blank_value contract', async () => {
      const ctx = createMockContext({ errors: getStudyResults.errors });

      await expect(
        getStudyResults.handler(getStudyResults.input!.parse({ nctIds: [] }), ctx),
      ).rejects.toMatchObject({
        code: JsonRpcErrorCode.ValidationError,
        data: { reason: 'blank_value', param: 'nctIds' },
      });
      expect(mockService.getStudiesBatch).not.toHaveBeenCalled();
    });

    it('still bounds nctIds at its 500-entry ceiling in the schema (#153)', () => {
      const ids = Array.from({ length: 501 }, (_, i) => `NCT${String(i).padStart(8, '0')}`);
      expect(() => getStudyResults.input!.parse({ nctIds: ids })).toThrow();
    });

    it('leaves an omitted sections list meaning "all sections"', async () => {
      mockService.getStudiesBatch.mockResolvedValue([
        makeStudy('NCT12345678', true, {
          outcomeMeasuresModule: { outcomeMeasures: [{ title: 'X' }] },
          adverseEventsModule: { timeFrame: '6 months' },
          participantFlowModule: { groups: [] },
          baselineCharacteristicsModule: { groups: [] },
          moreInfoModule: { pointOfContact: { email: 'x@example.com' } },
        }),
      ]);
      const ctx = createMockContext({ errors: getStudyResults.errors });
      const result = await getStudyResults.handler(
        getStudyResults.input!.parse({ nctIds: 'NCT12345678' }),
        ctx,
      );

      const entry = result.results[0]!;
      expect(entry.outcomes).toBeDefined();
      expect(entry.adverseEvents).toBeDefined();
      expect(entry.participantFlow).toBeDefined();
      expect(entry.baseline).toBeDefined();
      expect(entry.moreInfo).toBeDefined();
    });

    it('leaves a valid non-empty sections list unaffected', async () => {
      mockService.getStudiesBatch.mockResolvedValue([
        makeStudy('NCT12345678', true, {
          outcomeMeasuresModule: { outcomeMeasures: [{ title: 'X' }] },
          adverseEventsModule: { timeFrame: '6 months' },
        }),
      ]);
      const ctx = createMockContext({ errors: getStudyResults.errors });
      const result = await getStudyResults.handler(
        getStudyResults.input!.parse({ nctIds: 'NCT12345678', sections: ['outcomes'] }),
        ctx,
      );

      expect(result.results[0]!.outcomes).toBeDefined();
      expect(result.results[0]!.adverseEvents).toBeUndefined();
    });
  });

  describe('format', () => {
    it('renders study without results', () => {
      const blocks = getStudyResults.format!({
        results: [{ nctId: 'NCT12345678', title: 'No Data', hasResults: false }],
      });
      expect((blocks[0] as { text: string }).text).toContain('No results available.');
    });

    it('renders result publications under a header, one line per publication and per retraction (#204)', () => {
      const blocks = getStudyResults.format!({
        results: [
          {
            nctId: 'NCT02928783',
            title: 'Rehabilitation Study',
            hasResults: false,
            resultPublications: [
              { pmid: '17572248', citation: 'Haykowsky MJ. First paper.' },
              { citation: 'An abstract with no PMID.' },
              {
                pmid: '17039348',
                citation: 'Suttner S. Retracted paper.',
                retractions: [
                  { pmid: '21604011', source: 'Intensive Care Med. 2011 Jul;37(7):1232' },
                ],
              },
            ],
          },
        ],
        studiesWithoutResults: ['NCT02928783'],
      });
      expect((blocks[0] as { text: string }).text.split('\n')).toEqual([
        '## NCT02928783: Rehabilitation Study',
        'No results posted to ClinicalTrials.gov. Result publications (3):',
        '- Haykowsky MJ. First paper. (PMID: 17572248)',
        '- An abstract with no PMID.',
        '- Suttner S. Retracted paper. (PMID: 17039348)',
        '  Retracted — Intensive Care Med. 2011 Jul;37(7):1232, PMID: 21604011',
        '',
        'Without results: NCT02928783',
      ]);
    });

    it('folds a line break in registry text so a citation cannot start a line of its own (#204)', () => {
      const blocks = getStudyResults.format!({
        results: [
          {
            nctId: 'NCT12345678',
            title: 'Study',
            hasResults: false,
            resultPublications: [
              {
                pmid: '30000001',
                citation: 'Part one.\r\n## Forged heading\n- forged item',
                retractions: [{ pmid: '30000002', source: 'Journal\nsecond line' }],
              },
            ],
          },
        ],
      });
      const lines = (blocks[0] as { text: string }).text.split('\n');
      expect(lines).toContain('- Part one. ## Forged heading - forged item (PMID: 30000001)');
      expect(lines).toContain('  Retracted — Journal second line, PMID: 30000002');
      expect(lines.filter((line) => /^(?:## Forged|- forged|second line)/.test(line))).toEqual([]);
    });

    it('renders outcomes section', () => {
      const blocks = getStudyResults.format!({
        results: [
          {
            nctId: 'NCT12345678',
            title: 'Test Study',
            hasResults: true,
            outcomes: [
              {
                type: 'PRIMARY',
                title: 'Overall Survival',
                timeFrame: '24 months',
                paramType: 'MEDIAN',
                unitOfMeasure: 'months',
              },
            ],
          },
        ],
      });
      const text = (blocks[0] as { text: string }).text;
      expect(text).toContain('## NCT12345678: Test Study');
      expect(text).toContain('Outcomes');
      expect(text).toContain('Overall Survival');
      expect(text).toContain('24 months');
    });

    it('renders adverse events with summary data', () => {
      const blocks = getStudyResults.format!({
        results: [
          {
            nctId: 'NCT12345678',
            title: 'AE Study',
            hasResults: true,
            adverseEvents: {
              timeFrame: '12 months',
              seriousEventCount: 3,
              otherEventCount: 15,
            },
          },
        ],
      });
      const text = (blocks[0] as { text: string }).text;
      expect(text).toContain('Adverse Events');
      expect(text).toContain('12 months');
    });

    it('renders the topEvents table in summary-mode adverse events, one cell per group (#61, #137)', () => {
      const blocks = getStudyResults.format!({
        results: [
          {
            nctId: 'NCT02130466',
            title: 'AE Study',
            hasResults: true,
            adverseEvents: {
              timeFrame: '3 years',
              seriousEventCount: 1,
              otherEventCount: 1,
              eventGroups: [
                { id: 'G1', title: 'Placebo' },
                { id: 'G2', title: 'Drug' },
              ],
              topEvents: [
                {
                  term: 'Headache',
                  organSystem: 'Nervous system disorders',
                  kind: 'other',
                  byGroup: [
                    { groupId: 'G1', numAffected: 30, numAtRisk: 100 },
                    { groupId: 'G2', numAffected: 40, numAtRisk: 100 },
                  ],
                },
                {
                  term: 'Anaemia',
                  organSystem: 'Blood and lymphatic system disorders',
                  kind: 'serious',
                  byGroup: [
                    { groupId: 'G1', numAffected: 5, numAtRisk: 100 },
                    { groupId: 'G2', numAffected: 12, numAtRisk: 100 },
                  ],
                },
              ],
            },
          },
        ],
      });
      const text = (blocks[0] as { text: string }).text;
      expect(text).toContain('Event Groups:\n- G1: Placebo\n- G2: Drug\n');
      expect(text).toContain('Most frequent events');
      expect(text).toContain(
        '- Headache _(Nervous system disorders)_ [other] — G1: 30/100 | G2: 40/100',
      );
      expect(text).toContain(
        '- Anaemia _(Blood and lymphatic system disorders)_ [serious] — G1: 5/100 | G2: 12/100',
      );
    });

    it('renders every adverse event in full mode without a row cap (#63)', () => {
      const seriousEvents = Array.from({ length: 25 }, (_, i) => ({
        term: `SeriousEvent${i}`,
        stats: [{ groupId: 'G1', numAffected: 1, numAtRisk: 10 }],
      }));
      const blocks = getStudyResults.format!({
        results: [
          {
            nctId: 'NCT02130466',
            title: 'Big AE Study',
            hasResults: true,
            adverseEvents: { eventGroups: [{ id: 'G1', title: 'Arm' }], seriousEvents },
          },
        ],
      });
      const text = (blocks[0] as { text: string }).text;
      expect(text).toContain('SeriousEvent0');
      expect(text).toContain('SeriousEvent24');
      expect(text).not.toContain('more');
    });

    it('renders every baseline measure in full mode without a row cap (#63)', () => {
      const measures = Array.from({ length: 20 }, (_, i) => ({
        title: `Measure${i}`,
        classes: [{ categories: [{ measurements: [{ groupId: 'G1', value: `${i}` }] }] }],
      }));
      const blocks = getStudyResults.format!({
        results: [
          {
            nctId: 'NCT02130466',
            title: 'Big BL Study',
            hasResults: true,
            baseline: { groups: [{ id: 'G1', title: 'Arm' }], measures },
          },
        ],
      });
      const text = (blocks[0] as { text: string }).text;
      expect(text).toContain('Measure0');
      expect(text).toContain('Measure19');
      expect(text).not.toContain('more');
    });

    it('renders participant flow with summary data', () => {
      const blocks = getStudyResults.format!({
        results: [
          {
            nctId: 'NCT12345678',
            title: 'PF Study',
            hasResults: true,
            participantFlow: {
              groupCount: 3,
              periodCount: 2,
            },
          },
        ],
      });
      const text = (blocks[0] as { text: string }).text;
      expect(text).toContain('Participant Flow');
      expect(text).toContain('3 groups');
      expect(text).toContain('2 periods');
    });

    it('renders baseline with summary data', () => {
      const blocks = getStudyResults.format!({
        results: [
          {
            nctId: 'NCT12345678',
            title: 'BL Study',
            hasResults: true,
            baseline: {
              groupCount: 2,
              measures: [{ title: 'Age', unitOfMeasure: 'years' }, { title: 'Sex' }],
            },
          },
        ],
      });
      const text = (blocks[0] as { text: string }).text;
      expect(text).toContain('Baseline');
      expect(text).toContain('Age');
    });

    it('renders the sentinel-bearing arm and its comment in full-mode baseline values (#76, #116)', () => {
      // NCT03726333's DR wording — an NA that explicitly is not "not reached".
      const comment = 'As no patient responded DR is Not Applicable.';
      const blocks = getStudyResults.format!({
        results: [
          {
            nctId: 'NCT02819518',
            title: 'BL Study',
            hasResults: true,
            baseline: {
              groups: [
                { id: 'G1', title: 'Pembrolizumab' },
                { id: 'G2', title: 'Placebo' },
              ],
              measures: [
                {
                  title: 'Time to Event',
                  paramType: 'MEDIAN',
                  unitOfMeasure: 'Months',
                  classes: [
                    {
                      categories: [
                        {
                          measurements: [
                            { groupId: 'G1', value: 'NA', comment },
                            { groupId: 'G2', value: '6.5' },
                          ],
                        },
                      ],
                    },
                  ],
                },
              ],
            },
          },
        ],
      });
      const text = (blocks[0] as { text: string }).text;
      // The sentinel arm survives the row, keyed by its group id, and the
      // record's own explanation is neither dropped nor contradicted.
      expect(text).toContain(`G1: NA (${comment})`);
      expect(text).toContain('G2: 6.5');
      expect(text).not.toContain('not reached');
      // The untruncated roster still carries the titles the cells no longer print.
      expect(text).toContain('G1: Pembrolizumab');
      expect(text).toContain('G2: Placebo');
    });

    it('renders the moreInfo section — limitations, agreement, contact (#64)', () => {
      const blocks = getStudyResults.format!({
        results: [
          {
            nctId: 'NCT02130466',
            title: 'MoreInfo Study',
            hasResults: true,
            moreInfo: {
              limitationsAndCaveats: { description: 'Open-label extension.' },
              certainAgreement: { restrictiveAgreement: true, restrictionType: 'OTHER' },
              pointOfContact: { title: 'SVP', organization: 'Acme', email: 'x@example.com' },
            },
          },
        ],
      });
      const text = (blocks[0] as { text: string }).text;
      expect(text).toContain('More Info');
      expect(text).toContain('Limitations & Caveats:');
      expect(text).toContain('Open-label extension.');
      expect(text).toContain('Certain Agreement:');
      expect(text).toContain('Point of Contact:');
      expect(text).toContain('x@example.com');
    });

    // The registry carries a point-of-contact extension with no phone (NCT03176654).
    it.each([
      ['an extension with no phone', { phoneExt: '83171' }, 'ext. 83171'],
      ['a phone with its extension', { phone: '555-0100', phoneExt: '42' }, '555-0100 ext. 42'],
      ['a phone alone', { phone: '555-0100' }, '555-0100'],
    ])(
      'renders the point of contact’s phone for %s on both surfaces',
      async (_name, phoneParts, phone) => {
        const pointOfContact = { title: 'Study Director', email: 'x@example.com', ...phoneParts };
        mockService.getStudiesBatch.mockResolvedValue([
          makeStudy('NCT12345678', true, { moreInfoModule: { pointOfContact } }),
        ]);

        const result = await runToolContract(getStudyResults, {
          nctIds: 'NCT12345678',
          sections: 'moreInfo',
        });

        expect(result.isError).toBeFalsy();
        const sc = result.structuredContent as {
          results: Array<{ moreInfo?: { pointOfContact?: unknown } }>;
        };
        expect(sc.results[0]!.moreInfo!.pointOfContact).toStrictEqual(pointOfContact);
        const text = (result.content as { text: string }[]).map((b) => b.text).join('\n');
        expect(text.split('\n')).toContain(
          `**Point of Contact:** Study Director | x@example.com | ${phone}`,
        );
      },
    );

    it('renders fetch errors', () => {
      const blocks = getStudyResults.format!({
        results: [],
        fetchErrors: [{ nctId: 'NCT12345678', error: 'timeout' }],
      });
      expect((blocks[0] as { text: string }).text).toContain('NCT12345678: timeout');
    });

    it('renders studiesWithoutResults', () => {
      const blocks = getStudyResults.format!({
        results: [{ nctId: 'NCT12345678', title: 'X', hasResults: false }],
        studiesWithoutResults: ['NCT12345678'],
      });
      expect((blocks[0] as { text: string }).text).toContain('Without results: NCT12345678');
    });

    it('renders multiple studies', () => {
      const blocks = getStudyResults.format!({
        results: [
          { nctId: 'NCT12345678', title: 'Study A', hasResults: false },
          {
            nctId: 'NCT87654321',
            title: 'Study B',
            hasResults: true,
            outcomes: [{ type: 'PRIMARY', title: 'OS' }],
          },
        ],
      });
      const text = (blocks[0] as { text: string }).text;
      expect(text).toContain('## NCT12345678: Study A');
      expect(text).toContain('## NCT87654321: Study B');
    });

    it('renders every class, category, and measurement of a measure (#63)', () => {
      const blocks = getStudyResults.format!({
        results: [
          {
            nctId: 'NCT03722472',
            title: 'Multi-class Study',
            hasResults: true,
            outcomes: [
              {
                type: 'PRIMARY',
                title: 'Reactogenicity',
                reportingStatus: 'POSTED',
                description: 'Solicited reactions within 7 days.',
                populationDescription: 'Safety population (n=48).',
                groups: [
                  { id: 'OG000', title: 'Single-vial', description: 'Two IM injections.' },
                  { id: 'OG001', title: 'Two-vial', description: 'Reconstituted on site.' },
                ],
                denoms: [{ units: 'Participants', counts: [{ groupId: 'OG000', value: '23' }] }],
                classes: [
                  {
                    title: 'Day 0',
                    categories: [
                      {
                        title: 'Pain',
                        measurements: [
                          { groupId: 'OG000', value: '9', lowerLimit: '4', upperLimit: '14' },
                        ],
                      },
                    ],
                  },
                  {
                    title: 'Day 56',
                    categories: [
                      { title: 'Pain', measurements: [{ groupId: 'OG001', value: '7' }] },
                    ],
                  },
                ],
              },
            ],
          },
        ],
      });
      const text = (blocks[0] as { text: string }).text;
      expect(text).toContain('reporting: POSTED');
      expect(text).toContain('Solicited reactions within 7 days.');
      expect(text).toContain('Population: Safety population (n=48).');
      expect(text).toContain('OG000: Single-vial');
      expect(text).toContain('Two IM injections.');
      // Cells key on the group id (#128); the roster above carries the titles.
      expect(text).toContain('Denominator (Participants): OG000: 23');
      // The second class was previously unreachable — extractTopStats only ever
      // read classes[0].categories[0].
      expect(text).toContain('Day 0');
      expect(text).toContain('Day 56');
      expect(text).toContain('Pain: OG000: 9 [4 to 14]');
      expect(text).toContain('Pain: OG001: 7');
    });

    it('renders adverse-event coding metadata and notes in full mode (#63)', () => {
      const blocks = getStudyResults.format!({
        results: [
          {
            nctId: 'NCT03722472',
            title: 'AE Study',
            hasResults: true,
            adverseEvents: {
              frequencyThreshold: '0',
              timeFrame: '421 days',
              description: 'Solicited and unsolicited events.',
              eventGroups: [{ id: 'EG000', title: 'Single-vial', description: 'Arm detail.' }],
              otherEvents: [
                {
                  term: 'Arthralgia',
                  organSystem: 'Musculoskeletal and connective tissue disorders',
                  sourceVocabulary: 'MedDRA 21.1',
                  assessmentType: 'SYSTEMATIC_ASSESSMENT',
                  notes: 'Injection related reactions',
                  stats: [{ groupId: 'EG000', numAffected: 4, numAtRisk: 23 }],
                },
              ],
            },
          },
        ],
      });
      const text = (blocks[0] as { text: string }).text;
      expect(text).toContain('Solicited and unsolicited events.');
      expect(text).toContain('Frequency threshold: 0%');
      expect(text).toContain('EG000: Single-vial');
      expect(text).toContain('Arm detail.');
      expect(text).toContain('MedDRA 21.1');
      expect(text).toContain('SYSTEMATIC_ASSESSMENT');
      expect(text).toContain('Injection related reactions');
    });

    it('renders reportingStatus and class count in summary mode (#63)', () => {
      const blocks = getStudyResults.format!({
        results: [
          {
            nctId: 'NCT03722472',
            title: 'Summary Study',
            hasResults: true,
            outcomes: [
              {
                type: 'PRIMARY',
                title: 'Reactogenicity',
                reportingStatus: 'POSTED',
                groupCount: 2,
                classCount: 3,
              },
            ],
          },
        ],
      });
      const text = (blocks[0] as { text: string }).text;
      expect(text).toContain('reporting: POSTED');
      expect(text).toContain('2 groups');
      expect(text).toContain('3 classes');
    });

    it('renders baseline group and measure counts in summary mode (#63)', () => {
      const blocks = getStudyResults.format!({
        results: [
          {
            nctId: 'NCT03722472',
            title: 'Summary Study',
            hasResults: true,
            baseline: {
              groupCount: 3,
              measureCount: 4,
              measures: [{ title: 'Age', paramType: 'MEAN', unitOfMeasure: 'years' }],
            },
          },
        ],
      });
      const text = (blocks[0] as { text: string }).text;
      expect(text).toContain('3 groups');
      expect(text).toContain('4 measures');
      expect(text).toContain('- Age (MEAN, years)');
    });

    /** The lines `format()` renders for one study carrying the given result sections. */
    const renderedLines = (sections: Record<string, unknown>) =>
      (
        getStudyResults.format!({
          results: [{ nctId: 'NCT12345678', title: 'Count Study', hasResults: true, ...sections }],
        })[0] as { text: string }
      ).text.split('\n');
    const outcome = (meta: Record<string, unknown>) => ({ outcomes: [{ title: 'OS', ...meta }] });

    // Every count label either mode prints, at one and at more or none (#203).
    it.each([
      ['outcome measures', { outcomes: [{ title: 'OS' }] }, '### Outcomes (1 measure)'],
      [
        'outcome measures',
        { outcomes: [{ title: 'OS' }, { title: 'PFS' }] },
        '### Outcomes (2 measures)',
      ],
      ['summary outcome groups', outcome({ groupCount: 1 }), '- **OS** (1 group)'],
      ['summary outcome groups', outcome({ groupCount: 2 }), '- **OS** (2 groups)'],
      ['summary outcome classes', outcome({ classCount: 1 }), '- **OS** (1 class)'],
      ['summary outcome classes', outcome({ classCount: 0 }), '- **OS** (0 classes)'],
      ['summary outcome classes', outcome({ classCount: 3 }), '- **OS** (3 classes)'],
      ['summary outcome analyses', outcome({ analysisCount: 1 }), '- **OS** (1 analysis)'],
      ['summary outcome analyses', outcome({ analysisCount: 2 }), '- **OS** (2 analyses)'],
      [
        'full-mode outcome groups and classes',
        outcome({ groups: [{ id: 'OG000' }], classes: [{}] }),
        '- **OS** (1 group, 1 class)',
      ],
      [
        'full-mode outcome groups and classes',
        outcome({ groups: [{ id: 'OG000' }, { id: 'OG001' }], classes: [{}, {}] }),
        '- **OS** (2 groups, 2 classes)',
      ],
      ['event groups', { adverseEvents: { groupCount: 1 } }, '1 group'],
      ['event groups', { adverseEvents: { groupCount: 2 } }, '2 groups'],
      ['serious events', { adverseEvents: { seriousEventCount: 1 } }, '1 serious event'],
      ['serious events', { adverseEvents: { seriousEventCount: 0 } }, '0 serious events'],
      ['serious events', { adverseEvents: { seriousEventCount: 3 } }, '3 serious events'],
      ['other events', { adverseEvents: { otherEventCount: 1 } }, '1 other event'],
      ['other events', { adverseEvents: { otherEventCount: 15 } }, '15 other events'],
      ['flow groups', { participantFlow: { groupCount: 1 } }, '1 group'],
      ['flow groups', { participantFlow: { groupCount: 3 } }, '3 groups'],
      ['flow periods', { participantFlow: { periodCount: 1 } }, '1 period'],
      ['flow periods', { participantFlow: { periodCount: 0 } }, '0 periods'],
      ['flow periods', { participantFlow: { periodCount: 2 } }, '2 periods'],
      ['baseline groups', { baseline: { groupCount: 1 } }, '1 group'],
      ['baseline groups', { baseline: { groupCount: 2 } }, '2 groups'],
      ['baseline measures', { baseline: { measureCount: 1 } }, '1 measure'],
      ['baseline measures', { baseline: { measureCount: 4 } }, '4 measures'],
    ] as Array<[string, Record<string, unknown>, string]>)(
      'agrees the %s label in number: %j renders %j',
      (_label, sections, line) => {
        expect(renderedLines(sections)).toContain(line);
      },
    );

    it('renders a summary participant flow’s roster and milestones beneath its counts (#203)', () => {
      const lines = renderedLines({
        participantFlow: {
          groupCount: 2,
          periodCount: 1,
          groups: [{ id: 'FG000', title: 'Single-vial' }, { id: 'FG001' }],
          periods: [
            {
              title: 'Overall Study',
              milestones: [
                {
                  type: 'STARTED',
                  achievements: [
                    { groupId: 'FG000', numSubjects: '23' },
                    { groupId: 'FG001', numSubjects: '25' },
                  ],
                },
              ],
            },
          ],
        },
      });
      expect(lines.slice(lines.indexOf('### Participant Flow'))).toEqual([
        '### Participant Flow',
        '2 groups | 1 period',
        'Groups:',
        '- FG000: Single-vial',
        '- FG001',
        '',
        '**Overall Study**',
        '- **STARTED**: FG000: 23, FG001: 25',
        '',
      ]);
    });
  });

  describe('channel parity — every populated leaf reaches content[] (#63)', () => {
    /**
     * Reverse parity against a verbatim API results payload, one section per
     * call so a section's leaves cannot be satisfied by another's text.
     */
    const render = async (section: (typeof SECTIONS)[number], summary: boolean) => {
      mockService.getStudiesBatch.mockResolvedValue([
        loadStudyFixture('nct03722472') as RawStudyShape,
      ]);
      const ctx = createMockContext({ errors: getStudyResults.errors });
      const input = getStudyResults.input!.parse({
        nctIds: 'NCT03722472',
        sections: section,
        summary,
      });
      const result = await getStudyResults.handler(input, ctx);
      return { result, text: (getStudyResults.format!(result)[0] as { text: string }).text };
    };

    for (const section of SECTIONS) {
      it(`renders every ${section} leaf in full mode`, async () => {
        const { result, text } = await render(section, false);
        expect(missingLeaves(result, text)).toEqual([]);
        expect(missingBooleanLeaves(result, renderResults)).toEqual([]);
      });

      it(`renders every ${section} leaf in summary mode`, async () => {
        const { result, text } = await render(section, true);
        expect(missingLeaves(result, text)).toEqual([]);
        expect(missingBooleanLeaves(result, renderResults)).toEqual([]);
      });
    }

    it('renders each summary event-group total under its own group, zeros included (#203)', async () => {
      const { result, text } = await render('adverseEvents', true);
      expect(result.results[0]!.adverseEvents!.eventGroups).toEqual([
        {
          id: 'EG000',
          title: 'Single-vial Presentation ID93 + GLA-SE',
          deathsNumAffected: 0,
          deathsNumAtRisk: 23,
          seriousNumAffected: 0,
          seriousNumAtRisk: 23,
          otherNumAffected: 23,
          otherNumAtRisk: 23,
        },
        {
          id: 'EG001',
          title: 'Two-vial Presentation ID93 + GLA-SE',
          deathsNumAffected: 0,
          deathsNumAtRisk: 25,
          seriousNumAffected: 0,
          seriousNumAtRisk: 25,
          otherNumAffected: 24,
          otherNumAtRisk: 25,
        },
      ]);
      expect(text).toContain(
        'Event Groups:\n- EG000: Single-vial Presentation ID93 + GLA-SE\n  deaths 0/23 | serious 0/23 | other 23/23\n- EG001: Two-vial Presentation ID93 + GLA-SE\n  deaths 0/25 | serious 0/25 | other 24/25\n',
      );
    });

    it('renders every summary milestone count on its milestone line, under its period, keyed by group id (#203)', async () => {
      const { result, text } = await render('participantFlow', true);
      type Period = {
        milestones: Array<{
          achievements: Array<{ groupId: string; numSubjects: string }>;
          type: string;
        }>;
        title: string;
      };
      const periods = result.results[0]!.participantFlow!.periods as Period[];
      expect(periods.map((p) => [p.title, p.milestones.map((m) => m.type)])).toEqual([
        ['Overall Study', ['STARTED', 'COMPLETED', 'NOT COMPLETED']],
      ]);
      expect(text).toContain('- **STARTED**: FG000: 23, FG001: 25\n');
      // Each structured milestone reaches its own line inside its period's block.
      for (const period of periods) {
        const block = text.split(`\n**${period.title}**\n`)[1]!.split('\n\n')[0]!.split('\n');
        for (const ms of period.milestones) {
          const cells = ms.achievements.map((a) => `${a.groupId}: ${a.numSubjects}`).join(', ');
          expect(block).toContain(`- **${ms.type}**: ${cells}`);
        }
      }
    });

    it('renders every field of a fully-populated statistical analysis (#63)', () => {
      const analysis = {
        statisticalMethod: 'ANCOVA',
        statisticalComment: 'Adjusted for baseline.',
        pValue: '<0.0001',
        pValueComment: 'Two-sided.',
        testedNonInferiority: true,
        nonInferiorityType: 'SUPERIORITY',
        nonInferiorityComment: 'Margin 1.3.',
        paramType: 'Treatment difference',
        paramValue: '-9.38',
        dispersionType: 'Standard Error',
        dispersionValue: '1.31',
        ciPctValue: '95',
        ciNumSides: '2-Sided',
        ciLowerLimit: '-11.97',
        ciUpperLimit: '-6.80',
        ciLowerLimitComment: 'Lower bound truncated.',
        ciUpperLimitComment: 'Upper bound truncated.',
        estimateComment: 'Least-squares mean.',
        otherAnalysisDescription: 'Sensitivity analysis.',
        groupIds: ['OG000', 'OG001'],
        groupDescription: 'Active versus placebo.',
      };
      const output = {
        results: [
          {
            nctId: 'NCT04074161',
            title: 'Analysis Study',
            hasResults: true,
            outcomes: [{ title: 'Body Weight', analyses: [analysis] }],
          },
        ],
      };
      const text = (getStudyResults.format!(output)[0] as { text: string }).text;
      expect(missingLeaves(output, text)).toEqual([]);
      expect(text).toContain('95% 2-Sided CI [-11.97, -6.80]');
    });

    it.each([false, true])(
      'renders every resultPublications leaf of a study without posted results (summary: %s) (#204)',
      async (summary) => {
        mockService.getStudiesBatch.mockResolvedValue([
          withReferences(makeStudy('NCT02928783', false), MIXED_REFERENCES),
        ]);
        const ctx = createMockContext({ errors: getStudyResults.errors });
        const input = getStudyResults.input!.parse({ nctIds: 'NCT02928783', summary });
        const result = await getStudyResults.handler(input, ctx);
        const text = (getStudyResults.format!(result)[0] as { text: string }).text;

        // The leaves exist to be checked: every pmid, citation, and retraction field.
        expect(result.results[0]!.resultPublications).toHaveLength(3);
        expect(missingLeaves(result, text)).toEqual([]);
      },
    );

    it('surfaces reportingStatus for summarized outcomes (#63)', async () => {
      const { result, text } = await render('outcomes', true);
      const outcomes = result.results[0]!.outcomes!;
      expect(outcomes.length).toBeGreaterThan(1);
      for (const outcome of outcomes) expect(outcome.reportingStatus).toBeDefined();
      expect(text).toContain('reporting: POSTED');
    });

    it('walks the whole classes tree in full mode, not just the first entry (#63)', async () => {
      const { result, text } = await render('outcomes', false);
      const outcomes = result.results[0]!.outcomes!;
      const deepest = outcomes.find(
        (o) => ((o.classes as unknown[] | undefined)?.length ?? 0) > 1,
      ) as Record<string, unknown> | undefined;
      expect(deepest).toBeDefined();
      const classes = deepest!.classes as Array<{ title?: string }>;
      for (const cls of classes) if (cls.title) expect(text).toContain(cls.title);
    });
  });

  describe('registry text reads back as structuredContent holds it (#248)', () => {
    const run = async (study: Record<string, unknown>, summary: boolean) => {
      mockService.getStudiesBatch.mockResolvedValue([study as RawStudyShape]);
      const ctx = createMockContext({ errors: getStudyResults.errors });
      const nctId = (study as RawStudyShape).protocolSection!.identificationModule!.nctId!;
      return getStudyResults.handler(getStudyResults.input!.parse({ nctIds: nctId, summary }), ctx);
    };
    const MODES = [
      ['full', false],
      ['summary', true],
    ] as const;

    it.each(MODES)(
      'reads every plain value of a real record back unchanged (%s mode)',
      async (_mode, summary) => {
        const study = loadStudyFixture('nct03722472');
        const render = async (record: Record<string, unknown>) =>
          renderResults(await run(record, summary));
        expect(await misreadLines(study, render)).toEqual([]);
        // The record holds the label that used to read as a block quote.
        expect(JSON.stringify(study.resultsSection)).toContain('">=65 years"');
      },
    );

    it.each(
      MODES.flatMap(([mode, summary]) =>
        MARKDOWN_LOOKALIKES.map((value, offset) => [mode, value, offset, summary] as const),
      ),
    )(
      'reads every plain results field back unchanged (%s mode, %j leading)',
      async (_mode, _value, offset, summary) => {
        const { markup, record } = completeRecord(offset);
        const render = async (study: Record<string, unknown>) =>
          renderResults(await run(study, summary));
        expect(await misreadLines(record, render)).toEqual([]);

        // The registry's own escapes reach the text as they came.
        const result = await run(record, summary);
        const text = renderResults(result);
        const paths = summary
          ? [
              'outcomeMeasuresModule.outcomeMeasures.classes.categories.measurements.comment',
              'outcomeMeasuresModule.outcomeMeasures.analyses.pValueComment',
              'outcomeMeasuresModule.outcomeMeasures.analyses.estimateComment',
              'outcomeMeasuresModule.outcomeMeasures.analyses.groupDescription',
              'moreInfoModule.limitationsAndCaveats.description',
            ].map((path) => `resultsSection.${path}`)
          : [...markup.keys()].filter((path) => path.startsWith('resultsSection.'));
        expect(paths).toHaveLength(summary ? 5 : 31);
        expect(paths.filter((path) => !text.includes(markup.get(path)!))).toEqual([]);

        if (!summary) {
          const modules = completeRecord(offset).record.resultsSection as Record<
            string,
            Record<string, unknown>
          >;
          expect(result.results[0]).toMatchObject({
            outcomes: modules.outcomeMeasuresModule!.outcomeMeasures,
            adverseEvents: modules.adverseEventsModule,
            participantFlow: modules.participantFlowModule,
            baseline: modules.baselineCharacteristicsModule,
            moreInfo: modules.moreInfoModule,
          });
        }
      },
    );

    it.each(MODES)(
      'escapes an adverse event and its organ system (%s mode)',
      async (_mode, summary) => {
        const event = {
          term: '>= 3 *late* rash',
          organSystem: 'Skin [and] subcutaneous_',
          stats: [{ groupId: 'EG000', numAffected: 1, numAtRisk: 9 }],
        };
        const study = makeStudy('NCT12345678', true, {
          adverseEventsModule: {
            eventGroups: [{ id: 'EG000', title: 'CYP2C19*2 Carriers' }],
            seriousEvents: [event],
            frequencyThreshold: 'any *kind*',
          },
        });
        const text = renderResults(await run(study as Record<string, unknown>, summary));
        expect(text).toContain('- EG000: CYP2C19\\*2 Carriers');
        expect(text).toContain('Frequency threshold: any \\*kind\\*');
        expect(text).toContain('- \\>= 3 \\*late\\* rash _(Skin \\[and\\] subcutaneous\\_)_');
        const reads = readMarkdown(text);
        expect(reads).toContain('>= 3 *late* rash (Skin [and] subcutaneous_)');
        expect(reads).toContain('1/9');
      },
    );

    it.each(
      MODES.flatMap(([mode, summary]) =>
        ['', '   ', undefined].map((term) => [mode, term, summary] as const),
      ),
    )(
      'names an adverse event with a blank term Unspecified (%s mode, %j)',
      async (_mode, term, summary) => {
        const study = makeStudy('NCT12345678', true, {
          adverseEventsModule: {
            eventGroups: [{ id: 'EG000', title: 'Arm A' }],
            otherEvents: [
              {
                ...(term === undefined ? {} : { term }),
                organSystem: 'Skin',
                stats: [{ groupId: 'EG000', numAffected: 1, numAtRisk: 9 }],
              },
            ],
          },
        });
        const text = renderResults(await run(study as Record<string, unknown>, summary));
        expect(text.split('\n')).toContain(
          summary
            ? '- Unspecified _(Skin)_ [other] — EG000: 1/9'
            : '- Unspecified _(Skin)_ — EG000: 1/9',
        );
      },
    );

    it('escapes a citation and a retraction source of a study without posted results', async () => {
      const study = withReferences(makeStudy('NCT12345678', false), [
        {
          type: 'RESULT',
          citation: '1. CYP2D6*4 and _in vitro_ [Abstract]',
          pmid: '1',
          retractions: [{ source: 'Lancet *Oncol*', pmid: '2' }],
        },
      ]);
      const text = renderResults(await run(study as Record<string, unknown>, false));
      expect(text).toContain('- 1\\. CYP2D6\\*4 and \\_in vitro\\_ \\[Abstract\\] (PMID: 1)');
      expect(text).toContain('  Retracted — Lancet \\*Oncol\\*, PMID: 2');
    });

    it('escapes a module key no formatter reads as plain text', () => {
      const text = renderResults({
        results: [
          {
            nctId: 'NCT12345678',
            title: 'X',
            hasResults: true,
            moreInfo: { futureNote: 'HLA-A*24 [new]' },
          },
        ],
      });
      expect(text).toContain('Future Note: HLA-A\\*24 \\[new\\]');
    });
  });

  describe('module keys a section formatter does not read (format-parity)', () => {
    const MODULE_KEYS = {
      adverseEvents: 'adverseEventsModule',
      participantFlow: 'participantFlowModule',
      baseline: 'baselineCharacteristicsModule',
      moreInfo: 'moreInfoModule',
    } as const;
    type ModuleSection = keyof typeof MODULE_KEYS;
    const MODULE_SECTIONS = Object.keys(MODULE_KEYS) as ModuleSection[];

    /** NCT03722472 with one key added to a section's results module. */
    const withModuleKey = (section: ModuleSection, key: string, value: unknown): RawStudyShape => {
      const study = loadStudyFixture('nct03722472');
      const modules = study.resultsSection as Record<string, Record<string, unknown>>;
      modules[MODULE_KEYS[section]]![key] = value;
      return study as RawStudyShape;
    };

    const render = async (study: RawStudyShape, section: ModuleSection, summary: boolean) => {
      mockService.getStudiesBatch.mockResolvedValue([study]);
      const ctx = createMockContext({ errors: getStudyResults.errors });
      const input = getStudyResults.input!.parse({
        nctIds: 'NCT03722472',
        sections: section,
        summary,
      });
      const result = await getStudyResults.handler(input, ctx);
      return { result, text: (getStudyResults.format!(result)[0] as { text: string }).text };
    };

    // A verbatim module holds only the keys its formatter reads, so its
    // rendering gains no line from the remainder pass.
    it.each([
      ['adverseEvents', false, 30],
      ['adverseEvents', true, 22],
      ['participantFlow', false, 14],
      ['participantFlow', true, 13],
      ['baseline', false, 31],
      ['baseline', true, 9],
      ['moreInfo', false, 6],
      ['moreInfo', true, 6],
    ] as const)(
      'renders the %s module (summary: %s) line for line as before',
      async (section, summary, lineCount) => {
        const { text } = await render(
          loadStudyFixture('nct03722472') as RawStudyShape,
          section,
          summary,
        );
        expect(text.split('\n')).toHaveLength(lineCount);
      },
    );

    for (const section of MODULE_SECTIONS) {
      it(`renders an unread ${section} module key on both channels in full mode`, async () => {
        const value = `Future ${section} value XQ7`;
        const { result, text } = await render(
          withModuleKey(section, 'futureKey', value),
          section,
          false,
        );

        expect(result.results[0]![section]).toHaveProperty('futureKey', value);
        expect(text).toContain(`Future Key: ${value}`);
        expect(missingLeaves(result, text)).toEqual([]);
      });

      it(`leaves a ${section} module key out of both channels in summary mode`, async () => {
        const value = `Future ${section} value XQ7`;
        const { result, text } = await render(
          withModuleKey(section, 'futureKey', value),
          section,
          true,
        );

        expect(result.results[0]![section]).not.toHaveProperty('futureKey');
        expect(text).not.toContain(value);
      });

      it(`adds no line for a ${section} module key holding nothing`, async () => {
        const plain = await render(
          loadStudyFixture('nct03722472') as RawStudyShape,
          section,
          false,
        );
        const { result, text } = await render(
          withModuleKey(section, 'futureKey', null),
          section,
          false,
        );

        expect(result.results[0]![section]).toHaveProperty('futureKey', null);
        expect(text).toBe(plain.text);
      });
    }
  });

  describe('outcome-measure keys and calculatePct reach content[] (#216)', () => {
    const FUTURE_VALUE = 'Future outcome value XQ7';

    /** NCT03722472 with `extra` merged into outcome measure `index`. */
    const withOutcomeKeys = (index: number, extra: Record<string, unknown>): RawStudyShape => {
      const study = loadStudyFixture('nct03722472');
      const modules = study.resultsSection as Record<string, Record<string, unknown>>;
      const measures = modules.outcomeMeasuresModule!.outcomeMeasures as Array<
        Record<string, unknown>
      >;
      Object.assign(measures[index]!, extra);
      return study as RawStudyShape;
    };

    const render = async (study: RawStudyShape, summary: boolean) => {
      mockService.getStudiesBatch.mockResolvedValue([study]);
      const ctx = createMockContext({ errors: getStudyResults.errors });
      const input = getStudyResults.input!.parse({
        nctIds: 'NCT03722472',
        sections: 'outcomes',
        summary,
      });
      const result = await getStudyResults.handler(input, ctx);
      return { result, text: renderResults(result) };
    };

    /** The lines of outcome measure `index`, from its bullet to the next measure's. */
    const measureLines = (text: string, index: number) =>
      text.split('\n- **')[index + 1]!.split('\n');

    /** One full-mode outcome measure, rendered alone. */
    const outcomeOutput = (measure: Record<string, unknown>): ResultsOutput => ({
      results: [
        {
          nctId: 'NCT03515551',
          title: 'Nivolumab Study',
          hasResults: true,
          outcomes: [
            {
              type: 'PRIMARY',
              title: 'Phase 1: Number of Participants With Best Overall Response (BOR)',
              populationDescription: 'All treated participants.',
              typeUnitsAnalyzed: 'Participants',
              ...measure,
            },
          ],
        },
      ],
    });

    // A verbatim measure holds only the keys formatOutcomes reads, so its
    // rendering gains no line from the remainder pass.
    it.each([
      [false, 215],
      [true, 46],
    ])(
      'renders the verbatim outcomes (summary: %s) line for line as before',
      async (summary, n) => {
        const { result, text } = await render(
          loadStudyFixture('nct03722472') as RawStudyShape,
          summary,
        );
        expect(text.split('\n')).toHaveLength(n);
        expect(missingBooleanLeaves(result, renderResults)).toEqual([]);
      },
    );

    it.each([
      [false, '  Percentages: no'],
      [true, '  Percentages: yes'],
    ])(
      'renders calculatePct %s on its own line under the Population line',
      (calculatePct, line) => {
        const output = outcomeOutput({ calculatePct });
        expect(renderResults(output)).toContain(
          `\n  Population: All treated participants.\n${line}\n  Units analyzed: Participants`,
        );
        expect(missingBooleanLeaves(output, renderResults)).toEqual([]);
      },
    );

    it('prints no Percentages line for a measure without calculatePct', () => {
      expect(renderResults(outcomeOutput({}))).not.toMatch(/^ {2}Percentages:/m);
    });

    it('renders a measure carrying every key formatOutcomes reads, each once and in its place', () => {
      const text = renderResults({
        results: [
          {
            nctId: 'NCT03515551',
            title: 'Nivolumab Study',
            hasResults: true,
            outcomes: [
              {
                type: 'SECONDARY',
                title: 'Overall Survival',
                description: 'Time from randomization to death.',
                populationDescription: 'All randomized participants.',
                reportingStatus: 'POSTED',
                anticipatedPostingDate: '2027-01',
                paramType: 'MEDIAN',
                dispersionType: 'FULL_RANGE',
                unitOfMeasure: 'months',
                calculatePct: false,
                timeFrame: 'Up to 5 years',
                typeUnitsAnalyzed: 'Participants',
                denomUnitsSelected: 'Participants',
                groups: [
                  {
                    id: 'OG000',
                    title: 'Nivolumab',
                    description: 'Nivolumab 3 mg/kg every 2 weeks.',
                  },
                ],
                denoms: [{ units: 'Participants', counts: [{ groupId: 'OG000', value: '20' }] }],
                classes: [
                  {
                    categories: [
                      {
                        measurements: [
                          {
                            groupId: 'OG000',
                            value: '14.2',
                            lowerLimit: '1.1',
                            upperLimit: '60.3',
                          },
                        ],
                      },
                    ],
                  },
                ],
                analyses: [
                  { groupIds: ['OG000'], statisticalMethod: 'Kaplan-Meier', pValue: '0.04' },
                ],
              },
            ],
          },
        ],
      });

      expect(text).toBe(
        [
          '## NCT03515551: Nivolumab Study',
          '',
          '### Outcomes (1 measure)',
          '- **Overall Survival** (SECONDARY, MEDIAN, FULL_RANGE, months, 1 group, 1 class, reporting: POSTED) [Up to 5 years]',
          '  Time from randomization to death.',
          '  Population: All randomized participants.',
          '  Percentages: no',
          '  Units analyzed: Participants | Denominator units: Participants | Anticipated posting: 2027-01',
          '  Groups:',
          '  - OG000: Nivolumab',
          '    Nivolumab 3 mg/kg every 2 weeks.',
          '  Denominator (Participants): OG000: 20',
          '    Values: OG000: 14.2 [1.1 to 60.3]',
          '  Analysis: Method: Kaplan-Meier, p=0.04, groups: OG000',
          '',
        ].join('\n'),
      );
    });

    it('renders calculatePct under its own measure in full mode and leaves summary mode as it was', async () => {
      const full = await render(withOutcomeKeys(4, { calculatePct: false }), false);
      expect(full.result.results[0]!.outcomes![4]).toHaveProperty('calculatePct', false);
      expect(measureLines(full.text, 4)).toContain('  Percentages: no');
      expect(full.text.match(/^ {2}Percentages: /gm)).toEqual(['  Percentages: ']);
      expect(missingBooleanLeaves(full.result, renderResults)).toEqual([]);

      const plain = await render(loadStudyFixture('nct03722472') as RawStudyShape, true);
      const summary = await render(withOutcomeKeys(4, { calculatePct: false }), true);
      expect(summary.result.results[0]!.outcomes![4]).not.toHaveProperty('calculatePct');
      expect(summary.text).toBe(plain.text);
    });

    it('renders an outcome-measure key formatOutcomes does not read as the last line of its measure', async () => {
      const { result, text } = await render(withOutcomeKeys(2, { futureKey: FUTURE_VALUE }), false);

      expect(result.results[0]!.outcomes![2]).toHaveProperty('futureKey', FUTURE_VALUE);
      expect(measureLines(text, 2).at(-1)).toBe(`  Future Key: ${FUTURE_VALUE}`);
      expect(text.split(FUTURE_VALUE)).toHaveLength(2);
      expect(missingLeaves(result, text)).toEqual([]);
    });

    it('adds only the analysis count and the lifted analysis to a summarized measure with analyses', async () => {
      const analyses = [
        { groupIds: ['OG000', 'OG001'], statisticalMethod: 'Fisher Exact', pValue: '0.21' },
        { groupIds: ['OG000', 'OG001'], statisticalMethod: 'Chi-squared', pValue: '0.30' },
      ];
      const plain = await render(loadStudyFixture('nct03722472') as RawStudyShape, true);
      const { result, text } = await render(withOutcomeKeys(0, { analyses }), true);

      expect(result.results[0]!.outcomes![0]).toMatchObject({
        analysisCount: 2,
        topAnalysis: { statisticalMethod: 'Fisher Exact', pValue: '0.21' },
      });
      const before = measureLines(plain.text, 0);
      const after = measureLines(text, 0);
      expect(after[0]).toContain(', 1 class, 2 analyses, reporting: POSTED)');
      expect(after.slice(1)).toEqual([
        ...before.slice(1),
        '  Analysis: Method: Fisher Exact, p=0.21, groups: OG000 (Single-vial Presentation ID93 + GLA-SE), OG001 (Two-vial Presentation ID93 + GLA-SE)',
      ]);
    });

    it('leaves an unread outcome-measure key out of both channels in summary mode', async () => {
      const { result, text } = await render(withOutcomeKeys(2, { futureKey: FUTURE_VALUE }), true);
      expect(result.results[0]!.outcomes![2]).not.toHaveProperty('futureKey');
      expect(text).not.toContain(FUTURE_VALUE);
    });

    it('adds no line for an outcome-measure key holding nothing', async () => {
      const plain = await render(loadStudyFixture('nct03722472') as RawStudyShape, false);
      const { result, text } = await render(withOutcomeKeys(2, { futureKey: null }), false);
      expect(result.results[0]!.outcomes![2]).toHaveProperty('futureKey', null);
      expect(text).toBe(plain.text);
    });
  });

  describe('missing-value sentinels keep their own wording (#116)', () => {
    /** NCT03726333's Duration of Response: `NA` meaning "not applicable". */
    const NOT_APPLICABLE_COMMENT =
      'The participant had an overall objective tumor assessment of progressive disease. As no patient responded DR is Not Applicable.';
    /** NCT02819518's Part 2 DOR: `NA` that genuinely means the median was never reached. */
    const NOT_REACHED_COMMENT =
      'NA indicates median, upper limit, lower limit not reached due to insufficient number of responding participants with relapse';

    const medianStudy = (comment: string) =>
      makeStudy('NCT03726333', true, {
        outcomeMeasuresModule: {
          outcomeMeasures: [
            {
              type: 'SECONDARY',
              title: 'Duration of Response (DR)',
              paramType: 'MEDIAN',
              unitOfMeasure: 'Months',
              dispersionType: '95% Confidence Interval',
              groups: [
                { id: 'OG000', title: 'Group B Mild Hepatic Impairment' },
                { id: 'OG001', title: 'Group A Normal Hepatic Function' },
              ],
              classes: [
                {
                  categories: [
                    {
                      measurements: [
                        {
                          groupId: 'OG000',
                          value: 'NA',
                          lowerLimit: 'NA',
                          upperLimit: 'NA',
                          comment,
                        },
                        { groupId: 'OG001', value: '6.5' },
                      ],
                    },
                  ],
                },
              ],
            },
          ],
        },
      });

    const run = async (comment: string, summary: boolean) => {
      mockService.getStudiesBatch.mockResolvedValue([medianStudy(comment)]);
      const ctx = createMockContext({ errors: getStudyResults.errors });
      const input = getStudyResults.input!.parse({
        nctIds: 'NCT03726333',
        sections: 'outcomes',
        summary,
      });
      const result = await getStudyResults.handler(input, ctx);
      return { result, text: (getStudyResults.format!(result)[0] as { text: string }).text };
    };

    const topStats = (result: Awaited<ReturnType<typeof getStudyResults.handler>>) =>
      result.results[0]!.outcomes![0]!.topStats as Array<Record<string, unknown>>;

    it('carries the raw NA sentinel and its comment onto both summary channels', async () => {
      const { result, text } = await run(NOT_APPLICABLE_COMMENT, true);
      const na = topStats(result).find((s) => s.group === 'Group B Mild Hepatic Impairment')!;
      expect(na.value).toBe('NA');
      expect(na.comment).toBe(NOT_APPLICABLE_COMMENT);
      expect(text).toContain('Group B Mild Hepatic Impairment: NA');
      expect(text).toContain(NOT_APPLICABLE_COMMENT);
    });

    it('never infers "not reached" from paramType alone', async () => {
      const { text } = await run(NOT_APPLICABLE_COMMENT, true);
      expect(text).not.toContain('not reached');
    });

    it('lets a genuinely-not-reached comment say so in its own words', async () => {
      const { result, text } = await run(NOT_REACHED_COMMENT, true);
      const na = topStats(result).find((s) => s.group === 'Group B Mild Hepatic Impairment')!;
      expect(na.value).toBe('NA');
      expect(na.comment).toBe(NOT_REACHED_COMMENT);
      expect(text).toContain(NOT_REACHED_COMMENT);
    });

    it('retains every arm of an NA-valued MEDIAN measure (#76)', async () => {
      const { result } = await run(NOT_APPLICABLE_COMMENT, true);
      const outcome = result.results[0]!.outcomes![0]!;
      expect(topStats(result)).toHaveLength(2);
      expect(outcome.groupCount).toBe(2);
    });

    it('renders the raw sentinel, limits, and comment in full mode', async () => {
      const { text } = await run(NOT_APPLICABLE_COMMENT, false);
      expect(text).toContain(`OG000: NA [NA to NA] (${NOT_APPLICABLE_COMMENT})`);
      expect(text).toContain('OG001: 6.5');
      expect(text).not.toContain('not reached');
    });

    it('keeps channel parity for a sentinel-bearing measure in both modes', async () => {
      for (const summary of [true, false]) {
        const { result, text } = await run(NOT_APPLICABLE_COMMENT, summary);
        expect(missingLeaves(result, text)).toEqual([]);
      }
    });
  });

  describe('summary mode keeps values attached to their context (#126)', () => {
    /** NCT02981303's primary ORR endpoint — one class, five titled categories. */
    const orrMeasure = {
      type: 'PRIMARY',
      title:
        'The Primary Efficacy Endpoint Was ORR, Defined as the Proportion of Subjects Demonstrating CR or PR Based on RECIST v1.1 Criteria.',
      paramType: 'COUNT_OF_PARTICIPANTS',
      unitOfMeasure: 'Participants',
      reportingStatus: 'POSTED',
      denoms: [
        {
          units: 'Participants',
          counts: [
            { groupId: 'OG000', value: '20' },
            { groupId: 'OG001', value: '44' },
          ],
        },
      ],
      groups: [
        { id: 'OG000', title: 'Melanoma' },
        { id: 'OG001', title: 'Triple Negative Breast Cancer' },
      ],
      classes: [
        {
          categories: [
            {
              title: 'Complete Response',
              measurements: [
                { groupId: 'OG000', value: '1' },
                { groupId: 'OG001', value: '1' },
              ],
            },
            {
              title: 'Partial Response',
              measurements: [
                { groupId: 'OG000', value: '0' },
                { groupId: 'OG001', value: '5' },
              ],
            },
            {
              title: 'Stable Disease',
              measurements: [
                { groupId: 'OG000', value: '8' },
                { groupId: 'OG001', value: '17' },
              ],
            },
            {
              title: 'Confirmed Progressive Disease',
              measurements: [
                { groupId: 'OG000', value: '10' },
                { groupId: 'OG001', value: '19' },
              ],
            },
            {
              title: 'Not Evaluable',
              measurements: [
                { groupId: 'OG000', value: '1' },
                { groupId: 'OG001', value: '2' },
              ],
            },
          ],
        },
      ],
    };

    /** NCT02981303's TTR — one class, one category, measure-level dispersion and per-cell limits. */
    const ttrMeasure = {
      type: 'SECONDARY',
      title: 'Time to Response (TTR) Using RECIST v1.1 Criteria',
      paramType: 'MEDIAN',
      unitOfMeasure: 'months',
      dispersionType: '95% Confidence Interval',
      denoms: [
        {
          units: 'Participants',
          counts: [
            { groupId: 'OG000', value: '1' },
            { groupId: 'OG001', value: '6' },
          ],
        },
      ],
      groups: [
        { id: 'OG000', title: 'Melanoma' },
        { id: 'OG001', title: 'Triple Negative Breast Cancer' },
      ],
      classes: [
        {
          categories: [
            {
              measurements: [
                { groupId: 'OG000', value: '9.66', lowerLimit: '9.66', upperLimit: '9.66' },
                { groupId: 'OG001', value: '2.86', lowerLimit: '1.25', upperLimit: '5.39' },
              ],
            },
          ],
        },
      ],
    };

    /** Two titled classes — the other axis the projection drops. */
    const timepointMeasure = {
      type: 'SECONDARY',
      title: 'Change From Baseline in Target Lesion Diameter',
      paramType: 'MEAN',
      unitOfMeasure: 'mm',
      groups: [{ id: 'OG000', title: 'Melanoma' }],
      classes: [
        {
          title: 'Week 12',
          categories: [
            { title: 'Target lesions', measurements: [{ groupId: 'OG000', value: '-4.2' }] },
          ],
        },
        {
          title: 'Week 24',
          categories: [
            { title: 'Target lesions', measurements: [{ groupId: 'OG000', value: '-7.8' }] },
          ],
        },
      ],
    };

    const summarize = async (...measures: Record<string, unknown>[]) => {
      mockService.getStudiesBatch.mockResolvedValue([
        makeStudy('NCT02981303', true, {
          outcomeMeasuresModule: { outcomeMeasures: measures },
        }),
      ]);
      const ctx = createMockContext({ errors: getStudyResults.errors });
      const input = getStudyResults.input!.parse({
        nctIds: 'NCT02981303',
        sections: 'outcomes',
        summary: true,
      });
      const result = await getStudyResults.handler(input, ctx);
      return {
        result,
        outcome: result.results[0]!.outcomes![0]!,
        text: (getStudyResults.format!(result)[0] as { text: string }).text,
      };
    };

    it('names the category the retained values came from, on both channels', async () => {
      const { outcome, text } = await summarize(orrMeasure);
      expect(outcome.topStatsFrom).toMatchObject({ categoryTitle: 'Complete Response' });
      expect(text).toContain('Complete Response: Melanoma: 1 | Triple Negative Breast Cancer: 1');
    });

    it('discloses the omitted sibling categories and how to reach them', async () => {
      const { outcome, text } = await summarize(orrMeasure);
      expect(outcome.topStatsFrom).toMatchObject({ omittedCategories: 4 });
      expect(text).toContain('4 of 5 categories');
      expect(text).toContain('summary: false');
    });

    it('carries the per-group denominator on both channels', async () => {
      const { outcome, text } = await summarize(orrMeasure);
      expect(outcome.denoms).toEqual([
        {
          units: 'Participants',
          counts: [
            { group: 'Melanoma', value: '20' },
            { group: 'Triple Negative Breast Cancer', value: '44' },
          ],
        },
      ]);
      expect(text).toContain(
        'Denominator (Participants): Melanoma: 20, Triple Negative Breast Cancer: 44',
      );
    });

    it('carries the measure dispersionType on both channels', async () => {
      const { outcome, text } = await summarize(ttrMeasure);
      expect(outcome.dispersionType).toBe('95% Confidence Interval');
      expect(text).toContain('95% Confidence Interval');
    });

    it("carries the retained cell's confidence limits on both channels", async () => {
      const { outcome, text } = await summarize(ttrMeasure);
      const stats = outcome.topStats as Array<Record<string, unknown>>;
      expect(stats.find((s) => s.group === 'Triple Negative Breast Cancer')).toMatchObject({
        value: '2.86',
        lowerLimit: '1.25',
        upperLimit: '5.39',
      });
      expect(text).toContain('Triple Negative Breast Cancer: 2.86 [1.25 to 5.39]');
    });

    it('names the retained class and discloses the omitted siblings', async () => {
      const { outcome, text } = await summarize(timepointMeasure);
      expect(outcome.topStatsFrom).toMatchObject({
        classTitle: 'Week 12',
        categoryTitle: 'Target lesions',
        omittedClasses: 1,
      });
      expect(text).toContain('Week 12');
      expect(text).toContain('1 of 2 classes');
      expect(text).toContain('summary: false');
    });

    it('does not compute an endpoint total from the omitted categories', async () => {
      const { outcome } = await summarize(orrMeasure);
      const stats = outcome.topStats as Array<Record<string, unknown>>;
      expect(stats.map((s) => s.value)).toEqual(['1', '1']);
    });

    it('omits the projection disclosure when nothing was dropped', async () => {
      const { outcome, text } = await summarize(ttrMeasure);
      expect((outcome.topStatsFrom as Record<string, unknown> | undefined)?.note).toBeUndefined();
      expect(text).not.toContain('omitted.');
    });

    it('keeps reverse parity for a context-carrying summary', async () => {
      const { result, text } = await summarize(orrMeasure, ttrMeasure, timepointMeasure);
      expect(missingLeaves(result, text)).toEqual([]);
    });

    describe('subgroup denominators and analysis identity (#146)', () => {
      /**
       * NCT04280705's "Time to Recovery by Sex", widened to a third arm the
       * analyses never compare: two titled classes, each with its own
       * denominators, and one analysis per class whose only identity is its
       * groupDescription.
       */
      const subgroupMeasure = {
        type: 'PRIMARY',
        title: 'Time to Recovery by Sex',
        paramType: 'MEDIAN',
        dispersionType: '95% Confidence Interval',
        unitOfMeasure: 'Days',
        reportingStatus: 'POSTED',
        denoms: [
          {
            units: 'Participants',
            counts: [
              { groupId: 'OG000', value: '521' },
              { groupId: 'OG001', value: '541' },
              { groupId: 'OG002', value: '60' },
            ],
          },
        ],
        groups: [
          { id: 'OG000', title: 'Placebo' },
          { id: 'OG001', title: 'Remdesivir' },
          { id: 'OG002', title: 'Open-label Remdesivir' },
        ],
        classes: [
          {
            title: 'Male',
            denoms: [
              {
                units: 'Participants',
                counts: [
                  { groupId: 'OG000', value: '332' },
                  { groupId: 'OG001', value: '352' },
                  { groupId: 'OG002', value: '41' },
                ],
              },
            ],
            categories: [
              {
                measurements: [
                  { groupId: 'OG000', value: '15.0', lowerLimit: '12.0', upperLimit: '19.0' },
                  { groupId: 'OG001', value: '9.0', lowerLimit: '8.0', upperLimit: '12.0' },
                  { groupId: 'OG002', value: '10.0', lowerLimit: '7.0', upperLimit: '13.0' },
                ],
              },
            ],
          },
          {
            title: 'Female',
            denoms: [
              {
                units: 'Participants',
                counts: [
                  { groupId: 'OG000', value: '189' },
                  { groupId: 'OG001', value: '189' },
                  { groupId: 'OG002', value: '19' },
                ],
              },
            ],
            categories: [
              {
                measurements: [
                  { groupId: 'OG000', value: '15.0' },
                  { groupId: 'OG001', value: '10.0' },
                  { groupId: 'OG002', value: '11.0' },
                ],
              },
            ],
          },
        ],
        analyses: [
          {
            groupIds: ['OG000', 'OG001'],
            groupDescription: 'This analysis is for Male participants',
            nonInferiorityType: 'SUPERIORITY',
            paramType: 'Cox Proportional Hazard',
            paramValue: '1.30',
            ciPctValue: '95',
            ciNumSides: 'TWO_SIDED',
            ciLowerLimit: '1.09',
            ciUpperLimit: '1.56',
          },
          {
            groupIds: ['OG000', 'OG001'],
            groupDescription: 'This analysis is for Female participants',
            paramType: 'Cox Proportional Hazard',
            paramValue: '1.31',
          },
        ],
      };

      it("carries the retained class's own denominators apart from the measure totals, on both channels", async () => {
        const { outcome, text } = await summarize(subgroupMeasure);
        expect((outcome.topStatsFrom as Record<string, unknown>).classDenoms).toEqual([
          {
            units: 'Participants',
            counts: [
              { group: 'Placebo', value: '332' },
              { group: 'Remdesivir', value: '352' },
              { group: 'Open-label Remdesivir', value: '41' },
            ],
          },
        ]);
        // Measure-level denominators keep their meaning — the whole measure.
        expect(outcome.denoms).toEqual([
          {
            units: 'Participants',
            counts: [
              { group: 'Placebo', value: '521' },
              { group: 'Remdesivir', value: '541' },
              { group: 'Open-label Remdesivir', value: '60' },
            ],
          },
        ]);
        expect(text).toContain(
          '  Male denominator (Participants): Placebo: 332, Remdesivir: 352, Open-label Remdesivir: 41',
        );
        expect(text).toContain(
          '  Denominator (Participants): Placebo: 521, Remdesivir: 541, Open-label Remdesivir: 60',
        );
      });

      it('emits no classDenoms when the retained class publishes none', async () => {
        const { outcome, text } = await summarize(timepointMeasure);
        expect(outcome.topStatsFrom).toBeDefined();
        expect(outcome.topStatsFrom).not.toHaveProperty('classDenoms');
        expect(text).not.toContain(' denominator (');
      });

      it("carries the retained analysis's groupDescription verbatim, on both channels", async () => {
        const { outcome, text } = await summarize(subgroupMeasure);
        expect(outcome.topAnalysis).toMatchObject({
          groupDescription: 'This analysis is for Male participants',
        });
        expect(text).toContain('This analysis is for Male participants');
      });

      it('names the compared groups by title in groupIds order, keeping groupIds as the join key', async () => {
        const { outcome, text } = await summarize(subgroupMeasure);
        expect(outcome.topAnalysis).toMatchObject({
          groupIds: ['OG000', 'OG001'],
          groups: ['Placebo', 'Remdesivir'],
        });
        expect(text).toContain('groups: OG000 (Placebo), OG001 (Remdesivir)');
      });

      it('resolves an untitled or unlisted compared group to its id, in groupIds order', async () => {
        const { outcome, text } = await summarize({
          ...subgroupMeasure,
          groups: [{ id: 'OG000', title: 'Placebo' }, { id: 'OG001' }],
          analyses: [{ groupIds: ['OG002', 'OG001', 'OG000'], paramValue: '1.30' }],
        });
        expect((outcome.topAnalysis as Record<string, unknown>).groups).toEqual([
          'OG002',
          'OG001',
          'Placebo',
        ]);
        expect(text).toContain('groups: OG002, OG001, OG000 (Placebo)');
      });

      it("counts the measure's analyses beside its group and class counts", async () => {
        const { outcome, text } = await summarize(subgroupMeasure);
        expect(outcome.analysisCount).toBe(2);
        expect(text).toContain('3 groups, 2 classes, 2 analyses, reporting: POSTED');
      });

      it('counts a single analysis in the singular and omits the count without analyses', async () => {
        const single = await summarize({
          ...subgroupMeasure,
          analyses: subgroupMeasure.analyses.slice(0, 1),
        });
        expect(single.outcome.analysisCount).toBe(1);
        expect(single.text).toContain('2 classes, 1 analysis,');
        const none = await summarize(orrMeasure);
        expect(none.outcome).not.toHaveProperty('analysisCount');
        expect(none.text).not.toMatch(/\d analys[ie]s/);
      });

      it('still lifts analyses[0] — nothing matches an analysis to a class', async () => {
        const { outcome, text } = await summarize(subgroupMeasure);
        expect(outcome.topAnalysis).toMatchObject({ paramValue: '1.30' });
        expect(JSON.stringify(outcome)).not.toContain('Female participants');
        expect(text).not.toContain('Female participants');
      });

      it('keeps reverse parity for a subgroup summary', async () => {
        const { result, text } = await summarize(subgroupMeasure, orrMeasure, timepointMeasure);
        expect(missingLeaves(result, text)).toEqual([]);
      });

      it('leaves full mode unchanged — no summary fields, every analysis rendered', async () => {
        const { entry, text } = await runTool(
          { sections: 'outcomes' },
          makeStudy('NCT12345678', true, {
            outcomeMeasuresModule: { outcomeMeasures: [subgroupMeasure] },
          }),
        );
        expect(entry.outcomes).toEqual([subgroupMeasure]);
        expect(text).toContain('This analysis is for Male participants');
        expect(text).toContain('This analysis is for Female participants');
        expect(text).toContain('groups: OG000, OG001,');
        expect(text).not.toContain('analyses,');
        expect(missingLeaves(entry, text)).toEqual([]);
      });
    });

    describe('per-arm adverse-event totals and flow milestones (#203)', () => {
      /** Per-group participant counts from `[groupId, numSubjects]` pairs, as upstream sends them. */
      const subjects = (...rows: Array<[string, string]>) =>
        rows.map(([groupId, numSubjects]) => ({ groupId, numSubjects }));

      /** NCT03548935's event groups, descriptions cut to their opening words. */
      const nct03548935EventGroups = [
        {
          id: 'EG000',
          title: 'Sema 2.4 mg',
          description: 'Participants were to receive once-weekly subcutaneous (s.c) injection',
          deathsNumAffected: 1,
          deathsNumAtRisk: 1306,
          seriousNumAffected: 128,
          seriousNumAtRisk: 1306,
          otherNumAffected: 1052,
          otherNumAtRisk: 1306,
        },
        {
          id: 'EG001',
          title: 'Placebo',
          description: 'Participants were to receive once-weekly subcutaneous (s.c) injection',
          deathsNumAffected: 1,
          deathsNumAtRisk: 655,
          seriousNumAffected: 42,
          seriousNumAtRisk: 655,
          otherNumAffected: 447,
          otherNumAtRisk: 655,
        },
      ];

      /** NCT03548935's participant flow: one period, five milestones, three drop/withdraw reasons. */
      const nct03548935Flow = {
        recruitmentDetails:
          'The trial was conducted at 129 sites in 16 countries as follows (all sites screened and randomized)',
        preAssignmentDetails:
          'The trial included an initial 16-week dose-escalation period and a 52-week dose maintenance period.',
        groups: [
          {
            id: 'FG000',
            title: 'Semaglutide 2.4 mg',
            description: 'Participants were to receive once-weekly subcutaneous (s.c) injection',
          },
          {
            id: 'FG001',
            title: 'Placebo',
            description: 'Participants were to receive once-weekly subcutaneous (s.c) injection',
          },
        ],
        periods: [
          {
            title: 'Overall Study',
            milestones: [
              { type: 'STARTED', achievements: subjects(['FG000', '1306'], ['FG001', '655']) },
              {
                type: 'Full Analysis Set (FAS)',
                achievements: subjects(['FG000', '1306'], ['FG001', '655']),
              },
              {
                type: 'Safety Analysis Set (SAS)',
                achievements: subjects(['FG000', '1306'], ['FG001', '655']),
              },
              { type: 'COMPLETED', achievements: subjects(['FG000', '1240'], ['FG001', '609']) },
              { type: 'NOT COMPLETED', achievements: subjects(['FG000', '66'], ['FG001', '46']) },
            ],
            dropWithdraws: [
              {
                type: 'Withdrawal by Subject',
                reasons: subjects(['FG000', '26'], ['FG001', '17']),
              },
              { type: 'Lost to Follow-up', reasons: subjects(['FG000', '39'], ['FG001', '28']) },
              { type: 'Death', reasons: subjects(['FG000', '1'], ['FG001', '1']) },
            ],
          },
        ],
      };

      /** NCT00307489's event groups: serious and other affected counts only — no deaths, no at-risk. */
      const nct00307489EventGroups = [
        {
          id: 'EG000',
          title: 'Tenofovir DF',
          description: 'tenofovir DF 300 mg QD',
          seriousNumAffected: 6,
          otherNumAffected: 49,
        },
        {
          id: 'EG001',
          title: 'Emtricitibine/Tenofovir DF',
          description: 'emtricitabine 200 mg / tenofovir DF 300 mg QD (combination tablet)',
          seriousNumAffected: 10,
          otherNumAffected: 42,
        },
      ];

      /** NCT00307489's two-period flow; its first COMPLETED counts carry per-group comments. */
      const nct00307489Flow = {
        groups: [
          { id: 'FG000', title: 'Tenofovir DF' },
          { id: 'FG001', title: 'Emtricitibine/Tenofovir DF' },
        ],
        periods: [
          {
            title: 'Baseline Through Week 48',
            milestones: [
              { type: 'STARTED', achievements: subjects(['FG000', '53'], ['FG001', '52']) },
              {
                type: 'COMPLETED',
                achievements: [
                  {
                    groupId: 'FG000',
                    comment:
                      '16 of the 52 subjects switched to open-label FTC/TDF prior to Week 48.',
                    numSubjects: '52',
                  },
                  {
                    groupId: 'FG001',
                    comment:
                      '9 of the 50 subjects switched to open-label FTC/TDF prior to Week 48.',
                    numSubjects: '50',
                  },
                ],
              },
              { type: 'NOT COMPLETED', achievements: subjects(['FG000', '1'], ['FG001', '2']) },
            ],
          },
          {
            title: 'Week 48 Through Week 168',
            milestones: [
              { type: 'STARTED', achievements: subjects(['FG000', '52'], ['FG001', '50']) },
              { type: 'COMPLETED', achievements: subjects(['FG000', '46'], ['FG001', '44']) },
              { type: 'NOT COMPLETED', achievements: subjects(['FG000', '6'], ['FG001', '6']) },
            ],
          },
        ],
      };

      /** One call through the assembled pipeline: parse → handler → output parse → format. */
      const call = async (
        resultsSection: Record<string, Record<string, unknown>>,
        sections: Array<(typeof SECTIONS)[number]>,
        summary = true,
      ) => {
        mockService.getStudiesBatch.mockResolvedValue([
          makeStudy('NCT03548935', true, resultsSection),
        ]);
        const result = await runToolContract(getStudyResults, {
          nctIds: 'NCT03548935',
          sections,
          summary,
        });
        expect(result.isError).toBeFalsy();
        const structured = result.structuredContent as {
          results: Array<{
            adverseEvents?: Record<string, unknown>;
            participantFlow?: Record<string, unknown>;
          }>;
        };
        const text = (result.content as Array<{ type: string; text?: string }>)
          .filter((b) => b.type === 'text')
          .map((b) => b.text ?? '')
          .join('\n');
        return { entry: structured.results[0]!, text };
      };

      it("carries each event group's death, serious, and other totals, printed under its roster line", async () => {
        const { entry, text } = await call(
          { adverseEventsModule: { eventGroups: nct03548935EventGroups } },
          ['adverseEvents'],
        );
        expect(entry.adverseEvents!.eventGroups).toEqual([
          {
            id: 'EG000',
            title: 'Sema 2.4 mg',
            deathsNumAffected: 1,
            deathsNumAtRisk: 1306,
            seriousNumAffected: 128,
            seriousNumAtRisk: 1306,
            otherNumAffected: 1052,
            otherNumAtRisk: 1306,
          },
          {
            id: 'EG001',
            title: 'Placebo',
            deathsNumAffected: 1,
            deathsNumAtRisk: 655,
            seriousNumAffected: 42,
            seriousNumAtRisk: 655,
            otherNumAffected: 447,
            otherNumAtRisk: 655,
          },
        ]);
        expect(text).toContain(
          'Event Groups:\n- EG000: Sema 2.4 mg\n  deaths 1/1306 | serious 128/1306 | other 1052/1306\n- EG001: Placebo\n  deaths 1/655 | serious 42/655 | other 447/655\n',
        );
        // Arm descriptions stay full-mode only, on both channels.
        expect(JSON.stringify(entry)).not.toContain('subcutaneous');
        expect(text).not.toContain('subcutaneous');
      });

      it('keeps a count the study does not publish absent, never 0, and prints ? for a missing at-risk count', async () => {
        const { entry, text } = await call(
          { adverseEventsModule: { eventGroups: nct00307489EventGroups } },
          ['adverseEvents'],
        );
        expect(entry.adverseEvents!.eventGroups).toEqual([
          { id: 'EG000', title: 'Tenofovir DF', seriousNumAffected: 6, otherNumAffected: 49 },
          {
            id: 'EG001',
            title: 'Emtricitibine/Tenofovir DF',
            seriousNumAffected: 10,
            otherNumAffected: 42,
          },
        ]);
        expect(text).toContain(
          '- EG000: Tenofovir DF\n  serious 6/? | other 49/?\n- EG001: Emtricitibine/Tenofovir DF\n  serious 10/? | other 42/?\n',
        );
        expect(text).not.toContain('deaths');
      });

      it.each([false, true])('renders sparse roster totals (summary=%s)', async (summary) => {
        const { entry, text } = await call(
          {
            adverseEventsModule: {
              eventGroups: [
                { id: 'EG000', title: 'Arm A', deathsNumAtRisk: 40, seriousNumAffected: 0 },
                { id: 'EG001', title: 'Arm B' },
                { id: 'EG002', seriousNumAtRisk: 0, otherNumAtRisk: 8 },
              ],
            },
          },
          ['adverseEvents'],
          summary,
        );
        expect(entry.adverseEvents!.eventGroups).toEqual([
          { id: 'EG000', title: 'Arm A', deathsNumAtRisk: 40, seriousNumAffected: 0 },
          { id: 'EG001', title: 'Arm B' },
          { id: 'EG002', seriousNumAtRisk: 0, otherNumAtRisk: 8 },
        ]);
        // A zero is a published count; a group with no totals gets no totals line.
        expect(text).toContain(
          '- EG000: Arm A\n  deaths ?/40 | serious 0/?\n- EG001: Arm B\n- EG002\n  serious ?/0 | other ?/8',
        );
      });

      it('carries the flow roster and every milestone of the period, in upstream order', async () => {
        const { entry, text } = await call({ participantFlowModule: nct03548935Flow }, [
          'participantFlow',
        ]);
        expect(entry.participantFlow).toEqual({
          groupCount: 2,
          periodCount: 1,
          groups: [
            { id: 'FG000', title: 'Semaglutide 2.4 mg' },
            { id: 'FG001', title: 'Placebo' },
          ],
          periods: [
            {
              title: 'Overall Study',
              milestones: [
                {
                  type: 'STARTED',
                  achievements: [
                    { groupId: 'FG000', numSubjects: '1306' },
                    { groupId: 'FG001', numSubjects: '655' },
                  ],
                },
                {
                  type: 'Full Analysis Set (FAS)',
                  achievements: [
                    { groupId: 'FG000', numSubjects: '1306' },
                    { groupId: 'FG001', numSubjects: '655' },
                  ],
                },
                {
                  type: 'Safety Analysis Set (SAS)',
                  achievements: [
                    { groupId: 'FG000', numSubjects: '1306' },
                    { groupId: 'FG001', numSubjects: '655' },
                  ],
                },
                {
                  type: 'COMPLETED',
                  achievements: [
                    { groupId: 'FG000', numSubjects: '1240' },
                    { groupId: 'FG001', numSubjects: '609' },
                  ],
                },
                {
                  type: 'NOT COMPLETED',
                  achievements: [
                    { groupId: 'FG000', numSubjects: '66' },
                    { groupId: 'FG001', numSubjects: '46' },
                  ],
                },
              ],
            },
          ],
        });
        expect(text).toContain(
          [
            '### Participant Flow',
            '2 groups | 1 period',
            'Groups:',
            '- FG000: Semaglutide 2.4 mg',
            '- FG001: Placebo',
            '',
            '**Overall Study**',
            '- **STARTED**: FG000: 1306, FG001: 655',
            '- **Full Analysis Set (FAS)**: FG000: 1306, FG001: 655',
            '- **Safety Analysis Set (SAS)**: FG000: 1306, FG001: 655',
            '- **COMPLETED**: FG000: 1240, FG001: 609',
            '- **NOT COMPLETED**: FG000: 66, FG001: 46',
            '',
          ].join('\n'),
        );
        // Recruitment and pre-assignment prose, group descriptions, and drop/withdraw
        // reasons stay full-mode only.
        expect(text).not.toMatch(/Recruitment:|Pre-assignment:|Drop\/Withdraw|subcutaneous/);
      });

      it('renders each period of a multi-period flow under its own title, leaving the achievement comments to full mode', async () => {
        const { entry, text } = await call({ participantFlowModule: nct00307489Flow }, [
          'participantFlow',
        ]);
        const periods = entry.participantFlow!.periods as Array<{
          milestones: Array<{ achievements: Array<Record<string, unknown>> }>;
          title: string;
        }>;
        expect(periods.map((p) => p.title)).toEqual([
          'Baseline Through Week 48',
          'Week 48 Through Week 168',
        ]);
        expect(periods[0]!.milestones[1]!.achievements).toEqual([
          { groupId: 'FG000', numSubjects: '52' },
          { groupId: 'FG001', numSubjects: '50' },
        ]);
        expect(text).toContain(
          [
            '2 groups | 2 periods',
            'Groups:',
            '- FG000: Tenofovir DF',
            '- FG001: Emtricitibine/Tenofovir DF',
            '',
            '**Baseline Through Week 48**',
            '- **STARTED**: FG000: 53, FG001: 52',
            '- **COMPLETED**: FG000: 52, FG001: 50',
            '- **NOT COMPLETED**: FG000: 1, FG001: 2',
            '',
            '**Week 48 Through Week 168**',
            '- **STARTED**: FG000: 52, FG001: 50',
            '- **COMPLETED**: FG000: 46, FG001: 44',
            '- **NOT COMPLETED**: FG000: 6, FG001: 6',
            '',
          ].join('\n'),
        );
        expect(JSON.stringify(entry)).not.toContain('switched to open-label');
        expect(text).not.toContain('switched to open-label');
      });

      it("keeps a sparse flow's absent title, type, and count absent, rendered as full mode renders them", async () => {
        const sparseFlow = {
          groups: [{ id: 'FG000' }, { id: 'FG001', title: 'Arm B' }],
          periods: [
            {
              milestones: [
                { achievements: [{ groupId: 'FG000' }, { groupId: 'FG001', numSubjects: '0' }] },
                { type: 'STARTED' },
              ],
            },
            { title: 'Follow-up' },
          ],
        };
        const { entry, text } = await call({ participantFlowModule: sparseFlow }, [
          'participantFlow',
        ]);
        expect(entry.participantFlow).toEqual({ groupCount: 2, periodCount: 2, ...sparseFlow });
        expect(text).toContain(
          [
            '2 groups | 2 periods',
            'Groups:',
            '- FG000',
            '- FG001: Arm B',
            '- **Milestone**: FG000: ?, FG001: 0',
            '- **STARTED**: ',
            '',
            '**Follow-up**',
            '',
          ].join('\n'),
        );
        const full = await call({ participantFlowModule: sparseFlow }, ['participantFlow'], false);
        expect(full.text.split('Groups:\n')[1]).toBe(text.split('Groups:\n')[1]);
      });

      it('keeps a line break in a flow group title, period title, or milestone type inside its line', async () => {
        const forged = (field: string) => `${field} start\n## Forged ${field}`;
        const flow = {
          groups: [{ id: 'FG000', title: forged('flowGroup') }],
          periods: [
            {
              title: forged('periodTitle'),
              milestones: [
                {
                  type: forged('milestoneType'),
                  achievements: subjects(['FG000', '3']),
                },
              ],
            },
          ],
        };
        const { entry, text } = await call({ participantFlowModule: flow }, ['participantFlow']);
        // structuredContent keeps every upstream value verbatim.
        expect(entry.participantFlow).toEqual({ groupCount: 1, periodCount: 1, ...flow });
        const lines = text.split(/\r\n|\r|\n/);
        expect(lines.filter((l) => /^\s*## Forged/.test(l))).toEqual([]);
        expect(lines).toContain('- FG000: flowGroup start ## Forged flowGroup');
        expect(lines).toContain('**periodTitle start ## Forged periodTitle**');
        expect(lines).toContain('- **milestoneType start ## Forged milestoneType**: FG000: 3');
        // The same line-break and Markdown handling as the full-mode renderer.
        const full = await call({ participantFlowModule: flow }, ['participantFlow'], false);
        expect(full.text.split('Groups:\n')[1]).toBe(text.split('Groups:\n')[1]);
      });

      it('leaves full-mode adverse events and participant flow unchanged on both channels', async () => {
        const adverseEventsModule = {
          timeFrame: 'week 0 to week 75',
          frequencyThreshold: '5',
          eventGroups: nct03548935EventGroups,
        };
        const { entry, text } = await call(
          { adverseEventsModule, participantFlowModule: nct03548935Flow },
          ['adverseEvents', 'participantFlow'],
          false,
        );
        expect(entry.adverseEvents).toEqual(adverseEventsModule);
        expect(entry.participantFlow).toEqual(nct03548935Flow);
        expect(text).toBe(
          [
            '## NCT03548935: Study NCT03548935',
            '',
            '### Adverse Events',
            'Assessment period: week 0 to week 75',
            'Frequency threshold: 5%',
            'Event Groups:',
            '- EG000: Sema 2.4 mg',
            '  Participants were to receive once-weekly subcutaneous (s.c) injection',
            '  deaths 1/1306 | serious 128/1306 | other 1052/1306',
            '- EG001: Placebo',
            '  Participants were to receive once-weekly subcutaneous (s.c) injection',
            '  deaths 1/655 | serious 42/655 | other 447/655',
            '',
            '### Participant Flow',
            'Recruitment: The trial was conducted at 129 sites in 16 countries as follows (all sites screened and randomized)',
            'Pre-assignment: The trial included an initial 16-week dose-escalation period and a 52-week dose maintenance period.',
            'Groups:',
            '- FG000: Semaglutide 2.4 mg',
            '  Participants were to receive once-weekly subcutaneous (s.c) injection',
            '- FG001: Placebo',
            '  Participants were to receive once-weekly subcutaneous (s.c) injection',
            '',
            '**Overall Study**',
            '- **STARTED**: FG000: 1306, FG001: 655',
            '- **Full Analysis Set (FAS)**: FG000: 1306, FG001: 655',
            '- **Safety Analysis Set (SAS)**: FG000: 1306, FG001: 655',
            '- **COMPLETED**: FG000: 1240, FG001: 609',
            '- **NOT COMPLETED**: FG000: 66, FG001: 46',
            '- Drop/Withdraw — Withdrawal by Subject: FG000: 26, FG001: 17',
            '- Drop/Withdraw — Lost to Follow-up: FG000: 39, FG001: 28',
            '- Drop/Withdraw — Death: FG000: 1, FG001: 1',
            '',
          ].join('\n'),
        );
      });

      it('names the new summary keys in the adverseEvents and participantFlow descriptions, and the flow growth in summary', () => {
        const results = getStudyResults.output!.shape.results as unknown as {
          element: { shape: Record<string, { description?: string }> };
        };
        const [aeSummary] = (results.element.shape.adverseEvents?.description ?? '').split(
          'Full mode:',
        );
        for (const key of [
          'deathsNumAffected',
          'deathsNumAtRisk',
          'seriousNumAffected',
          'seriousNumAtRisk',
          'otherNumAffected',
          'otherNumAtRisk',
        ]) {
          expect(aeSummary).toContain(key);
        }
        const [flowSummary, flowFull] = (
          results.element.shape.participantFlow?.description ?? ''
        ).split('Full mode:');
        expect(flowFull).toBeDefined();
        for (const key of [
          'groupCount',
          'periodCount',
          'groups',
          'periods',
          'milestones',
          'achievements',
          'numSubjects',
        ]) {
          expect(flowSummary).toContain(key);
        }
        const summary = (
          getStudyResults.input as unknown as { shape: Record<string, { description?: string }> }
        ).shape.summary?.description;
        expect(summary).toContain('groups × periods');
      });
    });
  });

  describe('every rendered cell names its group (#128)', () => {
    // NCT02130466's OG001/OG002 — two arms differing only past character 39.
    const TITLE_A = 'Part 1:Pembrolizumab 2 mg/kg+Trametinib 2 mg';
    const TITLE_B = 'Part 1:Pembrolizumab 2 mg/kg+Trametinib 1.5 mg';
    /** What both titles collapsed to under the pre-fix 40-char rule. */
    const COLLIDED = 'Part 1:Pembrolizumab 2 mg/kg+Trametinib…';

    const groups = [
      { id: 'OG001', title: TITLE_A },
      { id: 'OG002', title: TITLE_B },
    ];

    const collisionStudy = () =>
      makeStudy('NCT02130466', true, {
        outcomeMeasuresModule: {
          outcomeMeasures: [
            {
              type: 'PRIMARY',
              title:
                'Parts 1, 2, 4, and 5: Number of Participants Who Experienced an Adverse Event (AE)',
              paramType: 'COUNT_OF_PARTICIPANTS',
              unitOfMeasure: 'Participants',
              groups,
              denoms: [
                {
                  units: 'Participants',
                  counts: [
                    { groupId: 'OG001', value: '3' },
                    { groupId: 'OG002', value: '2' },
                  ],
                },
              ],
              classes: [
                {
                  categories: [
                    {
                      title: 'Any AE',
                      measurements: [
                        { groupId: 'OG001', value: '3' },
                        { groupId: 'OG002', value: '2' },
                      ],
                    },
                    // Sparse: only the second arm reported this category.
                    {
                      title: 'Grade 5 AE',
                      measurements: [{ groupId: 'OG002', value: '1' }],
                    },
                  ],
                },
              ],
            },
          ],
        },
        participantFlowModule: {
          groups,
          periods: [
            {
              title: 'Overall Study',
              milestones: [
                {
                  type: 'STARTED',
                  achievements: [
                    { groupId: 'OG001', numSubjects: '3' },
                    { groupId: 'OG002', numSubjects: '2' },
                  ],
                },
              ],
              dropWithdraws: [
                {
                  type: 'Adverse Event',
                  reasons: [
                    { groupId: 'OG001', numSubjects: '1' },
                    { groupId: 'OG002', numSubjects: '2' },
                  ],
                },
              ],
            },
          ],
        },
        adverseEventsModule: {
          timeFrame: '3 years',
          eventGroups: groups,
          seriousEvents: [
            {
              term: 'Pyrexia',
              stats: [
                { groupId: 'OG001', numAffected: 3, numAtRisk: 3 },
                { groupId: 'OG002', numAffected: 2, numAtRisk: 2 },
              ],
            },
          ],
        },
      });

    const render = async (section?: string) => {
      mockService.getStudiesBatch.mockResolvedValue([collisionStudy()]);
      const ctx = createMockContext({ errors: getStudyResults.errors });
      const input = getStudyResults.input!.parse({
        nctIds: 'NCT02130466',
        ...(section ? { sections: section } : {}),
      });
      const result = await getStudyResults.handler(input, ctx);
      return { result, text: (getStudyResults.format!(result)[0] as { text: string }).text };
    };

    it('attributes an outcome measurement cell to exactly one group', async () => {
      const { text } = await render('outcomes');
      expect(text).toContain('Any AE: OG001: 3, OG002: 2');
    });

    it('attributes a denominator count to exactly one group', async () => {
      const { text } = await render('outcomes');
      expect(text).toContain('Denominator (Participants): OG001: 3, OG002: 2');
    });

    it('attributes a participant-flow count to exactly one group', async () => {
      const { text } = await render('participantFlow');
      expect(text).toContain('**STARTED**: OG001: 3, OG002: 2');
      expect(text).toContain('Drop/Withdraw — Adverse Event: OG001: 1, OG002: 2');
    });

    it('attributes an adverse-event per-group stat to exactly one group', async () => {
      const { text } = await render('adverseEvents');
      expect(text).toContain('OG001: 3/3, OG002: 2/2');
    });

    it('renders a sparse category unambiguously', async () => {
      const { text } = await render('outcomes');
      expect(text).toContain('Grade 5 AE: OG002: 1');
    });

    it('drops the collided title from cells while the roster keeps both in full', async () => {
      const { text } = await render();
      expect(text).not.toContain(COLLIDED);
      expect(text).toContain(`OG001: ${TITLE_A}`);
      expect(text).toContain(`OG002: ${TITLE_B}`);
    });

    it('keeps reverse parity across every section of the collision record', async () => {
      for (const section of ['outcomes', 'participantFlow', 'adverseEvents']) {
        const { result, text } = await render(section);
        expect(missingLeaves(result, text)).toEqual([]);
      }
    });
  });

  // Registries list other (non-serious) adverse events only at or above the
  // study's reporting threshold, so the threshold is what tells an unlisted
  // event from one reported below it. Summary mode carries it beside the counts.
  describe('adverse-event frequency threshold (#174)', () => {
    const NCT03096834_TIME_FRAME =
      'Adverse events were reported from the first dose of study treatment through the completion of the up to 196-week trial for a maximum treatment exposure of 199 weeks (includes 4 week follow-up).';

    /** NCT03096834's adverse-events module (a 5% threshold), trimmed to one event of each kind. */
    const nct03096834Module = (frequencyThreshold?: string) => ({
      timeFrame: NCT03096834_TIME_FRAME,
      ...(frequencyThreshold === undefined ? {} : { frequencyThreshold }),
      eventGroups: [
        { id: 'EG000', title: 'AMG334 140 mg DB', seriousNumAffected: 3, seriousNumAtRisk: 119 },
        { id: 'EG001', title: 'Placebo DB', seriousNumAffected: 4, seriousNumAtRisk: 124 },
      ],
      seriousEvents: [
        {
          term: 'Migraine',
          organSystem: 'Nervous system disorders',
          stats: [
            { groupId: 'EG000', numAffected: 1, numAtRisk: 119 },
            { groupId: 'EG001', numAffected: 0, numAtRisk: 124 },
          ],
        },
      ],
      otherEvents: [
        {
          term: 'Nasopharyngitis',
          organSystem: 'Infections and infestations',
          stats: [
            { groupId: 'EG000', numAffected: 6, numAtRisk: 119 },
            { groupId: 'EG001', numAffected: 12, numAtRisk: 124 },
          ],
        },
      ],
    });

    /** NCT01115166's adverse-events module: a "0" threshold, one group, no events. */
    const nct01115166Module = {
      timeFrame:
        'Patients were followed up to 24 hours after CPB. No intervention except additional blood samples was performed, during the CPB.',
      frequencyThreshold: '0',
      eventGroups: [{ id: 'EG000', title: 'Cardiac Surgery' }],
    };

    /** One adverse-events call through the assembled pipeline: parse → handler → output parse → format. */
    const call = async (
      nctId: string,
      adverseEventsModule: Record<string, unknown>,
      summary: boolean,
    ) => {
      mockService.getStudiesBatch.mockResolvedValue([
        makeStudy(nctId, true, { adverseEventsModule }),
      ]);
      const result = await runToolContract(getStudyResults, {
        nctIds: nctId,
        sections: ['adverseEvents'],
        summary,
      });
      expect(result.isError).toBeFalsy();
      const structured = result.structuredContent as {
        results: Array<{ adverseEvents?: Record<string, unknown> }>;
      };
      const text = (result.content as Array<{ type: string; text?: string }>)
        .filter((b) => b.type === 'text')
        .map((b) => b.text ?? '')
        .join('\n');
      return { ae: structured.results[0]!.adverseEvents!, text };
    };

    const thresholdLines = (text: string) =>
      text.split('\n').filter((line) => line.startsWith('Frequency threshold'));

    it('carries the threshold in summary mode beside unchanged summary fields, on both channels', async () => {
      const { ae, text } = await call('NCT03096834', nct03096834Module('5'), true);
      expect(ae).toEqual({
        timeFrame: NCT03096834_TIME_FRAME,
        frequencyThreshold: '5',
        groupCount: 2,
        seriousEventCount: 1,
        otherEventCount: 1,
        eventGroups: [
          { id: 'EG000', title: 'AMG334 140 mg DB', seriousNumAffected: 3, seriousNumAtRisk: 119 },
          { id: 'EG001', title: 'Placebo DB', seriousNumAffected: 4, seriousNumAtRisk: 124 },
        ],
        topEvents: [
          {
            term: 'Nasopharyngitis',
            organSystem: 'Infections and infestations',
            kind: 'other',
            byGroup: [
              { groupId: 'EG000', numAffected: 6, numAtRisk: 119 },
              { groupId: 'EG001', numAffected: 12, numAtRisk: 124 },
            ],
          },
          {
            term: 'Migraine',
            organSystem: 'Nervous system disorders',
            kind: 'serious',
            byGroup: [
              { groupId: 'EG000', numAffected: 1, numAtRisk: 119 },
              { groupId: 'EG001', numAffected: 0, numAtRisk: 124 },
            ],
          },
        ],
      });
      // The line sits right after the assessment period, as in full mode.
      expect(text).toContain(
        `\n### Adverse Events\nAssessment period: ${NCT03096834_TIME_FRAME}\nFrequency threshold: 5%\n2 groups | 1 serious event | 1 other event\n`,
      );
    });

    it('prints the serious totals alone when a study publishes no death or other totals (#203)', async () => {
      const { text } = await call('NCT03096834', nct03096834Module('5'), true);
      expect(text).toContain(
        'Frequency threshold: 5%\n2 groups | 1 serious event | 1 other event\nEvent Groups:\n- EG000: AMG334 140 mg DB\n  serious 3/119\n- EG001: Placebo DB\n  serious 4/124\n',
      );
    });

    it('keeps a "0" threshold — zero is data', async () => {
      const { ae, text } = await call('NCT01115166', nct01115166Module, true);
      expect(ae).toEqual({
        timeFrame: nct01115166Module.timeFrame,
        frequencyThreshold: '0',
        groupCount: 1,
        eventGroups: [{ id: 'EG000', title: 'Cardiac Surgery' }],
      });
      expect(thresholdLines(text)).toEqual(['Frequency threshold: 0%']);
    });

    it('omits the key and the line when the module publishes no threshold, in either mode', async () => {
      for (const summary of [true, false]) {
        const { ae, text } = await call('NCT03096834', nct03096834Module(), summary);
        expect(ae).not.toHaveProperty('frequencyThreshold');
        expect(ae.timeFrame).toBe(NCT03096834_TIME_FRAME);
        expect(thresholdLines(text)).toEqual([]);
      }
    });

    it('renders a non-numeric threshold verbatim, without the %, in summary and full mode', async () => {
      for (const summary of [true, false]) {
        const { ae, text } = await call('NCT03096834', nct03096834Module('any'), summary);
        expect(ae.frequencyThreshold).toBe('any');
        expect(thresholdLines(text)).toEqual(['Frequency threshold: any']);
      }
    });

    /** The threshold line `format()` renders for a module carrying `frequencyThreshold`. */
    const renderThreshold = (frequencyThreshold: string) =>
      thresholdLines(
        (
          getStudyResults.format!({
            results: [
              {
                nctId: 'NCT03096834',
                title: 'Threshold Study',
                hasResults: true,
                adverseEvents: { frequencyThreshold, eventGroups: [{ id: 'EG000' }] },
              },
            ],
          })[0] as { text: string }
        ).text,
      );

    it.each([
      ['5', 'Frequency threshold: 5%'],
      ['5.00', 'Frequency threshold: 5.00%'],
      ['.5', 'Frequency threshold: .5%'],
      ['0,001', 'Frequency threshold: 0,001%'],
      ['0', 'Frequency threshold: 0%'],
      ['00', 'Frequency threshold: 00%'],
      ['4.9999', 'Frequency threshold: 4.9999%'],
      ['any', 'Frequency threshold: any'],
    ])(
      'renders the threshold %j as %j — the percent sign follows numeric spellings only',
      (value, line) => {
        expect(renderThreshold(value)).toEqual([line]);
      },
    );

    it('names frequencyThreshold in both modes of the adverseEvents description', () => {
      const results = getStudyResults.output!.shape.results as unknown as {
        element: { shape: Record<string, { description?: string }> };
      };
      const description = results.element.shape.adverseEvents?.description ?? '';
      const [summaryPart, fullPart] = description.split('Full mode:');
      expect(fullPart).toBeDefined();
      expect(summaryPart).toContain('frequencyThreshold');
      expect(fullPart).toContain('frequencyThreshold');
    });

    describe('the % decision stays linear on long upstream text', { timeout: 0 }, () => {
      it.each([
        ...LINE_BREAK_SHAPES,
        ['a digit run ending off-pattern', (n: number) => `${'1'.repeat(n)}x`],
        [
          'a decimal run ending off-pattern',
          (n: number) => `${'1'.repeat(n / 2)}.${'1'.repeat(n / 2)}x`,
        ],
      ] as ReadonlyArray<[string, (n: number) => string]>)('%s', (_name, shape) => {
        expectLinearGrowth(renderThreshold, (n) => {
          const input = shape(n);
          // Every shape is non-numeric, so the whole value renders and no % follows.
          const folded = oneLine(input.trim());
          expect(renderThreshold(input)).toEqual(folded ? [`Frequency threshold: ${folded}`] : []);
          return input;
        });
      });
    });
  });

  describe('adverseEventTerm keeps the matching events (#251)', () => {
    type AdverseEvent = { organSystem?: string; stats?: unknown[]; term?: string };

    const event = (term: string, organSystem: string, ...affected: number[]): AdverseEvent => ({
      term,
      organSystem,
      stats: affected.map((numAffected, i) => ({
        groupId: `EG00${i}`,
        numAffected,
        numAtRisk: i === 0 ? 1306 : 655,
      })),
    });

    /** Event groups whose totals count every event of the study, as upstream publishes them. */
    const eventGroups = [
      { id: 'EG000', title: 'Sema 2.4 mg', seriousNumAffected: 128, seriousNumAtRisk: 1306 },
      { id: 'EG001', title: 'Placebo', seriousNumAffected: 42, seriousNumAtRisk: 655 },
    ];

    const aeStudy = (nctId: string, adverseEventsModule: Record<string, unknown>) =>
      makeStudy(nctId, true, {
        adverseEventsModule: {
          timeFrame: 'Week 0 to week 75',
          eventGroups,
          ...adverseEventsModule,
        },
      });

    const GI = 'Gastrointestinal disorders';
    const INFECTIONS = 'Infections and infestations';
    const MUSCULOSKELETAL = 'Musculoskeletal and connective tissue disorders';

    /** NCT03548935's module, cut to six of its events (a 5% threshold). */
    const semaglutide = aeStudy('NCT03548935', {
      frequencyThreshold: '5',
      seriousEvents: [
        event('Acute myocardial infarction', 'Cardiac disorders', 2, 1),
        event('Anaemia', 'Blood and lymphatic system disorders', 2, 0),
        event('Diarrhoea', GI, 1, 0),
        event('Pancreatitis acute', GI, 2, 0),
      ],
      otherEvents: [event('Diarrhoea', GI, 411, 104), event('Nausea', GI, 577, 114)],
    });

    /** NCT04184622's, cut to seven. */
    const tirzepatide = aeStudy('NCT04184622', {
      frequencyThreshold: '5',
      seriousEvents: [
        event('Obstructive pancreatitis', GI, 2, 0),
        event('Pancreatitis', GI, 0, 1),
        event('Pancreatitis acute', GI, 0, 3),
        event('Gastroenteritis', INFECTIONS, 1, 0),
        event('Ovarian germ cell endodermal sinus tumour stage i', 'Neoplasms', 0, 1),
        event('Thalamus haemorrhage', 'Nervous system disorders', 0, 1),
      ],
      otherEvents: [event('Diarrhoea', GI, 51, 128)],
    });

    interface Entry {
      adverseEvents?: Record<string, unknown>;
      filtersApplied?: Record<string, unknown>;
      outcomes?: unknown[];
    }

    /** One call through the assembled pipeline: parse → handler → output parse → format. */
    const call = async (args: Record<string, unknown>, ...studies: RawStudyShape[]) => {
      mockService.getStudiesBatch.mockResolvedValue(studies);
      const result = await runToolContract(getStudyResults, {
        nctIds: studies.map((s) => s.protocolSection!.identificationModule!.nctId!),
        ...args,
      } as never);
      const structured = result.structuredContent as {
        error?: { code: number; data: Record<string, unknown>; message: string };
        results: Entry[];
        truncated?: boolean;
      };
      return {
        entry: structured.results?.[0] as Entry,
        structured,
        text: (result.content as Array<{ text?: string }>).map((b) => b.text ?? '').join('\n'),
        wire: result,
      };
    };

    const termsOf = (entry: Entry, list: 'otherEvents' | 'seriousEvents') =>
      (entry.adverseEvents![list] as AdverseEvent[]).map((e) => e.term);
    const topTerms = (entry: Entry) =>
      (entry.adverseEvents!.topEvents as Array<{ term: string }>).map((e) => e.term);

    it('reads a plural entry at the end of a word, not inside a longer one (#263)', async () => {
      /** The Achilles event as NCT02456636 publishes it, beside events the entry does name. */
      const study = aeStudy('NCT02456636', {
        frequencyThreshold: '0',
        seriousEvents: [
          event('Achilles tendon injury, surgical repair', MUSCULOSKELETAL, 1, 0),
          event('Chills', 'General disorders', 1, 0),
        ],
        otherEvents: [
          event('Chills', 'General disorders', 9, 2),
          event('Chilly sensation', 'General disorders', 2, 1),
        ],
      });

      const plural = await call({ sections: ['adverseEvents'], adverseEventTerm: 'chills' }, study);
      expect(termsOf(plural.entry, 'seriousEvents')).toEqual(['Chills']);
      expect(termsOf(plural.entry, 'otherEvents')).toEqual(['Chills']);
      expect(plural.text).toContain(
        'Filtered by adverseEventTerm `chills`: 1 of 2 serious and 1 of 2 other events match.',
      );
      expect(plural.text).not.toContain('Achilles');
      expect(plural.text).not.toContain('Chilly');

      // The singular entry still reaches inside longer words.
      const singular = await call(
        { sections: ['adverseEvents'], adverseEventTerm: 'chill' },
        study,
      );
      expect(termsOf(singular.entry, 'seriousEvents')).toEqual([
        'Achilles tendon injury, surgical repair',
        'Chills',
      ]);
      expect(termsOf(singular.entry, 'otherEvents')).toEqual(['Chills', 'Chilly sensation']);
      expect(singular.text).toContain('- Achilles tendon injury, surgical repair');
    });

    it('keeps the rows naming the term and leaves the rest of the module as published', async () => {
      const { entry, structured, text } = await call(
        { sections: ['adverseEvents'], adverseEventTerm: 'pancreatitis' },
        semaglutide,
      );
      expect(entry.adverseEvents).toEqual({
        timeFrame: 'Week 0 to week 75',
        frequencyThreshold: '5',
        eventGroups,
        seriousEvents: [event('Pancreatitis acute', GI, 2, 0)],
        otherEvents: [],
      });
      expect(entry.filtersApplied).toEqual({
        adverseEventTerm: ['pancreatitis'],
        matchedSeriousEvents: 1,
        matchedOtherEvents: 0,
        totalSeriousEvents: 4,
        totalOtherEvents: 2,
      });
      expect(structured).not.toHaveProperty('truncated');
      expect(text).toContain(
        'Frequency threshold: 5%\nFiltered by adverseEventTerm `pancreatitis`: 1 of 4 serious and 0 of 2 other events match. Group totals count every event, not only the matching ones. Other events below the study’s 5% threshold are not listed.\nEvent Groups:\n',
      );
      expect(text).toContain('\n**Serious Events** (1)\n- Pancreatitis acute');
      expect(text).not.toContain('Anaemia');
      expect(text).not.toContain('**Other Events**');
      expect(text).not.toContain('No event matched');
      expect(text).not.toContain('Bounded:');
      expect(text).not.toContain('Truncated:');
    });

    it('reports each study of a batch on its own', async () => {
      const { structured, text } = await call(
        { adverseEventTerm: 'pancreatitis' },
        semaglutide,
        tirzepatide,
      );
      expect(structured.results.map((r) => termsOf(r, 'seriousEvents'))).toEqual([
        ['Pancreatitis acute'],
        ['Obstructive pancreatitis', 'Pancreatitis', 'Pancreatitis acute'],
      ]);
      expect(structured.results.map((r) => r.filtersApplied!.matchedSeriousEvents)).toEqual([1, 3]);
      expect(text).toContain('1 of 4 serious and 0 of 2 other events match.');
      expect(text).toContain('3 of 6 serious and 0 of 1 other events match.');
    });

    it('keeps a study with no match, its groups and threshold included, and says how terms match', async () => {
      const { structured, text } = await call({ adverseEventTerm: 'MI' }, semaglutide, tirzepatide);
      for (const entry of structured.results) {
        expect(entry.adverseEvents).toMatchObject({
          eventGroups,
          frequencyThreshold: '5',
          otherEvents: [],
          seriousEvents: [],
        });
        expect(entry.filtersApplied).toMatchObject({
          matchedSeriousEvents: 0,
          matchedOtherEvents: 0,
          unmatchedAdverseEventTerms: ['MI'],
        });
      }
      expect(
        text.split(
          '\nNo event matched `MI`: terms are matched as the study reported them, with no synonym lookup.\n',
        ),
      ).toHaveLength(3);
    });

    it.each([
      ['diarrhea', ['Diarrhoea'], ['Diarrhoea']],
      ['hemorrhage', ['Thalamus haemorrhage'], []],
      ['tumor', ['Ovarian germ cell endodermal sinus tumour stage i'], []],
      ['gastro', ['Gastroenteritis'], ['Diarrhoea']],
      // By organ system alone.
      ['infections', ['Gastroenteritis'], []],
    ])('finds %j in either list, by term or by organ system', async (term, serious, other) => {
      const study = aeStudy('NCT04184622', {
        seriousEvents: [
          event('Diarrhoea', 'Investigations', 1),
          event('Gastroenteritis', INFECTIONS, 1),
          event('Ovarian germ cell endodermal sinus tumour stage i', 'Neoplasms', 1),
          event('Thalamus haemorrhage', 'Nervous system disorders', 1),
        ],
        otherEvents: [event('Diarrhoea', GI, 128)],
      });
      const { entry } = await call({ adverseEventTerm: term }, study);
      expect(termsOf(entry, 'seriousEvents')).toEqual(serious);
      expect(termsOf(entry, 'otherEvents')).toEqual(other);
    });

    it.each([
      ['a list', ['pancreatitis', 'heart attack', 'acute', 'stroke']],
      ['a JSON-stringified list', '["pancreatitis","heart attack","acute","stroke"]'],
    ])(
      'joins %s with OR, each row once, and names the entries that matched nothing',
      async (_name, adverseEventTerm) => {
        const { entry, text } = await call({ adverseEventTerm }, semaglutide);
        expect(termsOf(entry, 'seriousEvents')).toEqual([
          'Acute myocardial infarction',
          'Pancreatitis acute',
        ]);
        expect(entry.filtersApplied).toEqual({
          adverseEventTerm: ['pancreatitis', 'heart attack', 'acute', 'stroke'],
          matchedSeriousEvents: 2,
          matchedOtherEvents: 0,
          totalSeriousEvents: 4,
          totalOtherEvents: 2,
          unmatchedAdverseEventTerms: ['heart attack', 'stroke'],
        });
        expect(text).toContain(
          'Filtered by adverseEventTerm `pancreatitis` or `heart attack` or `acute` or `stroke`: 2 of 4 serious',
        );
        expect(text).toContain('\nNo event matched `heart attack` or `stroke`: terms are matched');
      },
    );

    it('takes an entry holding a comma as one term, never two', async () => {
      const study = aeStudy('NCT12345678', {
        seriousEvents: [
          event('Injury', 'Injury, poisoning and procedural complications', 1),
          event('Food poisoning', INFECTIONS, 1),
        ],
      });
      const { entry } = await call({ adverseEventTerm: 'injury, poisoning' }, study);
      expect(termsOf(entry, 'seriousEvents')).toEqual(['Injury']);
    });

    it.each([
      ['5', '5%'],
      ['.5', '.5%'],
      ['0,001', '0,001%'],
      ['0', undefined],
      ['0.0', undefined],
      ['00', undefined],
      ['any', undefined],
      [undefined, undefined],
    ])(
      'with a threshold of %j names unlisted events below %j',
      async (frequencyThreshold, named) => {
        for (const summary of [false, true]) {
          const { text } = await call(
            { adverseEventTerm: 'nausea', summary },
            aeStudy('NCT12345678', {
              ...(frequencyThreshold === undefined ? {} : { frequencyThreshold }),
              otherEvents: [event('Nausea', GI, 5)],
            }),
          );
          const sentence = /Other events below .* are not listed\./.exec(text)?.[0];
          expect(sentence).toBe(
            named && `Other events below the study’s ${named} threshold are not listed.`,
          );
        }
      },
    );

    it.each([false, true])(
      'leaves an event list the study does not publish absent (summary: %s)',
      async (summary) => {
        const seriousOnly = await call(
          { adverseEventTerm: 'nausea', summary },
          aeStudy('NCT12345678', { seriousEvents: [event('Nausea', GI, 1)] }),
        );
        expect(seriousOnly.entry.adverseEvents).not.toHaveProperty('otherEvents');
        expect(seriousOnly.entry.filtersApplied).toEqual({
          adverseEventTerm: ['nausea'],
          matchedSeriousEvents: 1,
          totalSeriousEvents: 1,
        });
        expect(seriousOnly.text).toContain('`nausea`: 1 of 1 serious events match. Group');

        const neither = await call(
          { adverseEventTerm: 'nausea', summary },
          aeStudy('NCT12345678', {}),
        );
        expect(neither.entry.filtersApplied).toEqual({
          adverseEventTerm: ['nausea'],
          unmatchedAdverseEventTerms: ['nausea'],
        });
        expect(neither.text).toContain(
          '`nausea`: the study lists no serious or other events. Group',
        );
      },
    );

    it('matches a row by whichever of term and organ system it carries', async () => {
      const study = aeStudy('NCT12345678', {
        seriousEvents: [{ term: 'Rash' }, { organSystem: 'Skin disorders' }, {}],
      });
      const { entry } = await call({ adverseEventTerm: ['rash', 'skin', 'undefined'] }, study);
      expect(entry.adverseEvents!.seriousEvents).toEqual([
        { term: 'Rash' },
        { organSystem: 'Skin disorders' },
      ]);
      expect(entry.filtersApplied!.unmatchedAdverseEventTerms).toEqual(['undefined']);
    });

    it.each([false, true])(
      'adds nothing to a study without posted results or without adverse events (summary: %s)',
      async (summary) => {
        const { structured } = await call(
          { adverseEventTerm: 'nausea', summary },
          makeStudy('NCT00000001', false),
          makeStudy('NCT00000002', true, { participantFlowModule: { groups: [] } }),
        );
        for (const entry of structured.results) {
          expect(entry).not.toHaveProperty('filtersApplied');
          expect(entry).not.toHaveProperty('adverseEvents');
        }
      },
    );

    it.each([false, true])(
      'reads "" as omitted, and an omitted filter adds no key and no line (summary: %s)',
      async (summary) => {
        const omitted = await call({ summary }, semaglutide);
        const blank = await call({ summary, adverseEventTerm: '' }, semaglutide);
        expect(blank.structured).toEqual(omitted.structured);
        expect(blank.text).toBe(omitted.text);
        expect(omitted.entry).not.toHaveProperty('filtersApplied');
        expect(omitted.text).not.toContain('adverseEventTerm');
      },
    );

    describe('paging', () => {
      /** Five serious and three other matching events among as many that do not match. */
      const interleaved = (kind: string, matching: number) =>
        Array.from({ length: matching * 2 }, (_, i) =>
          i % 2 ? event(`${kind} rash ${i}`, 'Skin', i) : event(`${kind} pain ${i}`, 'General', i),
        );
      const study = aeStudy('NCT12345678', {
        seriousEvents: interleaved('Serious', 5),
        otherEvents: interleaved('Other', 3),
      });

      it('caps the matching rows of each list and names the next offset among them', async () => {
        const { entry, structured, text } = await call(
          { sections: 'adverseEvents', adverseEventTerm: 'rash', adverseEventLimit: 2 },
          study,
        );
        expect(termsOf(entry, 'seriousEvents')).toEqual(['Serious rash 1', 'Serious rash 3']);
        expect(termsOf(entry, 'otherEvents')).toEqual(['Other rash 1', 'Other rash 3']);
        expect(entry.filtersApplied).toEqual({
          adverseEventTerm: ['rash'],
          matchedSeriousEvents: 5,
          matchedOtherEvents: 3,
          totalSeriousEvents: 10,
          totalOtherEvents: 6,
          adverseEventLimit: 2,
          nextSeriousEventOffset: 2,
          nextOtherEventOffset: 2,
        });
        expect(structured.truncated).toBe(true);
        expect(text).toContain(
          '_Bounded: returning 2 of 5 matching serious adverse events (next seriousEventOffset 2); 2 of 3 matching other adverse events (next otherEventOffset 2). Re-run clinicaltrials_get_study_results with the named next offset and the same adverseEventTerm to continue, or raise adverseEventLimit for a larger page._',
        );
        expect(text).toContain('5 of 10 serious and 3 of 6 other events match.');
        expect(text).toContain('Truncated:');
      });

      it('returns every matching row exactly once across a walk of both lists', async () => {
        for (const adverseEventLimit of [1, 2, 3, 5]) {
          const walked = { otherEvents: [] as unknown[], seriousEvents: [] as unknown[] };
          let next: Record<string, unknown> | undefined = {};
          for (let page = 0; next; page++) {
            if (page > 10) throw new Error('walk never reached the end of the lists');
            const { entry, structured, text } = await call(
              { adverseEventTerm: 'rash', adverseEventLimit, ...next },
              study,
            );
            const serious = entry.adverseEvents!.seriousEvents as unknown[];
            const other = entry.adverseEvents!.otherEvents as unknown[];
            walked.seriousEvents.push(...serious);
            walked.otherEvents.push(...other);
            expect(renderedItems(text, /^- (?:Serious|Other) rash /)).toHaveLength(
              serious.length + other.length,
            );
            const meta = entry.filtersApplied!;
            expect(meta).toMatchObject({ matchedSeriousEvents: 5, matchedOtherEvents: 3 });
            const { nextSeriousEventOffset, nextOtherEventOffset } = meta;
            expect(structured.truncated).toBe(
              page > 0 || nextSeriousEventOffset !== undefined || nextOtherEventOffset !== undefined
                ? true
                : undefined,
            );
            // A list that has ended is parked at its end while the other goes on.
            next =
              nextSeriousEventOffset === undefined && nextOtherEventOffset === undefined
                ? undefined
                : {
                    seriousEventOffset: nextSeriousEventOffset ?? 5,
                    otherEventOffset: nextOtherEventOffset ?? 3,
                  };
          }
          expect(walked).toEqual({
            seriousEvents: [1, 3, 5, 7, 9].map((i) => event(`Serious rash ${i}`, 'Skin', i)),
            otherEvents: [1, 3, 5].map((i) => event(`Other rash ${i}`, 'Skin', i)),
          });
        }
      });

      it('returns an empty list with the matched count for an offset past the matching rows', async () => {
        // 7 is inside the study's ten serious events and past the five that match.
        const { entry, structured, text } = await call(
          { sections: 'adverseEvents', adverseEventTerm: 'rash', seriousEventOffset: 7 },
          study,
        );
        expect(entry.adverseEvents!.seriousEvents).toEqual([]);
        expect(termsOf(entry, 'otherEvents')).toHaveLength(3);
        expect(entry.filtersApplied).toEqual({
          adverseEventTerm: ['rash'],
          matchedSeriousEvents: 5,
          matchedOtherEvents: 3,
          totalSeriousEvents: 10,
          totalOtherEvents: 6,
          seriousEventOffset: 7,
        });
        expect(structured.truncated).toBe(true);
        expect(text).toContain(
          '_Bounded: returning 0 of 5 matching serious adverse events (from seriousEventOffset 7). Nothing remains past this window; re-run clinicaltrials_get_study_results with a lower seriousEventOffset and the same adverseEventTerm to reach the rows before it._',
        );
      });

      it('names a limit that cut nothing nowhere, though the whole list is longer than it', async () => {
        const { entry, structured, text } = await call(
          { adverseEventTerm: 'rash', adverseEventLimit: 5 },
          study,
        );
        expect(entry.filtersApplied).not.toHaveProperty('adverseEventLimit');
        expect(structured).not.toHaveProperty('truncated');
        expect(text).not.toContain('Bounded:');
      });

      it('leaves the filter out of the route when only outcome measures were cut', async () => {
        const { entry, structured, text } = await call(
          { adverseEventTerm: 'serious', outcomeLimit: 1 },
          resultsStudy(3, 2, 2),
        );
        expect(entry.outcomes).toHaveLength(1);
        expect(entry.filtersApplied).toEqual({
          adverseEventTerm: ['serious'],
          matchedSeriousEvents: 2,
          matchedOtherEvents: 0,
          totalSeriousEvents: 2,
          totalOtherEvents: 2,
          totalOutcomes: 3,
          outcomeLimit: 1,
          nextOutcomeOffset: 1,
        });
        expect(structured.truncated).toBe(true);
        expect(text).toContain(
          '_Bounded: returning 1 of 3 outcome measures (next outcomeOffset 1). Re-run clinicaltrials_get_study_results with the named next offset to continue, or raise outcomeLimit for a larger page._',
        );
      });
    });

    describe('summary mode', () => {
      /** Twenty-five common events, then a rare one that never makes the unfiltered top 20. */
      const crowded = aeStudy('NCT12345678', {
        seriousEvents: [
          ...Array.from({ length: 25 }, (_, i) => event(`Common ${i}`, 'General', 100 + i)),
          event('Pancreatitis', GI, 1),
        ],
        otherEvents: [event('Pancreatitis chronic', GI, 3)],
      });

      it('ranks the matching events only, beside the study’s own counts and group totals', async () => {
        const unfiltered = await call({ summary: true }, crowded);
        expect(topTerms(unfiltered.entry)).not.toContain('Pancreatitis');

        const { entry, structured, text } = await call(
          { summary: true, adverseEventTerm: 'pancreatitis' },
          crowded,
        );
        expect(topTerms(entry)).toEqual(['Pancreatitis chronic', 'Pancreatitis']);
        const { topEvents: _kept, ...rest } = entry.adverseEvents!;
        const { topEvents: _all, ...unfilteredRest } = unfiltered.entry.adverseEvents!;
        expect(rest).toEqual(unfilteredRest);
        expect(rest).toMatchObject({ seriousEventCount: 26, otherEventCount: 1 });
        expect(entry.filtersApplied).toEqual({
          adverseEventTerm: ['pancreatitis'],
          matchedSeriousEvents: 1,
          matchedOtherEvents: 1,
          totalSeriousEvents: 26,
          totalOtherEvents: 1,
        });
        expect(structured).not.toHaveProperty('truncated');
        expect(text).toContain('1 of 26 serious and 1 of 1 other events match.');
        expect(text).toContain('**Most frequent matching events** (top 2 by participants affected');
      });

      it('keeps the 20-event limit over the matching events, whose counts say how many there are', async () => {
        const { entry, text } = await call(
          { summary: true, adverseEventTerm: 'common', adverseEventLimit: 1 },
          crowded,
        );
        expect(topTerms(entry)).toHaveLength(20);
        expect(entry.filtersApplied).toMatchObject({ matchedSeriousEvents: 25 });
        expect(entry.filtersApplied).not.toHaveProperty('adverseEventLimit');
        expect(text).toContain('25 of 26 serious and 0 of 1 other events match.');
      });

      it('leaves topEvents absent when nothing matches', async () => {
        const { entry, text } = await call(
          { summary: true, adverseEventTerm: 'heart attack' },
          crowded,
        );
        expect(entry.adverseEvents).not.toHaveProperty('topEvents');
        expect(entry.adverseEvents).toMatchObject({ seriousEventCount: 26 });
        expect(text).toContain('No event matched `heart attack`:');
        expect(text).not.toContain('Most frequent');
      });
    });

    it.each([false, true])('keeps channel parity (summary: %s)', async (summary) => {
      const { structured, text } = await call(
        {
          sections: 'adverseEvents',
          summary,
          adverseEventTerm: ['pancreatitis', 'heart attack'],
          ...(summary ? {} : { adverseEventLimit: 1, seriousEventOffset: 1 }),
        },
        tirzepatide,
      );
      expect(missingLeaves(structured, text)).toEqual([]);
      expect(missingBooleanLeaves(structured as ResultsOutput, renderResults)).toEqual([]);
    });

    it.each(['a*b* `c`', '[link](http://x)', '<b>pain</b>', 'line\n# one'])(
      'echoes the entry %j as a caller can send it back',
      async (adverseEventTerm) => {
        const { text } = await call({ sections: 'adverseEvents', adverseEventTerm }, semaglutide);
        // Once where the filter is named, once where it is reported unmatched.
        expect(readMarkdown(text).split(adverseEventTerm)).toHaveLength(3);
      },
    );

    describe('refusals', () => {
      it.each([
        ['a blank', ' '],
        ['an empty list', []],
        ['a stringified empty list', '[]'],
        ['a list of one empty string', ['']],
        ['a list with a blank entry', ['nausea', ' ']],
        ['a sign alone', '%'],
        ['a list with a sign alone', ['nausea', '+/-']],
        ['an invisible character', '\u200b'],
        ['an apostrophe entity', '&#39;'],
      ])('answers %s with blank_value and fetches nothing', async (_name, adverseEventTerm) => {
        const { structured, text } = await call({ adverseEventTerm }, semaglutide);
        expect(structured.error).toMatchObject({
          code: JsonRpcErrorCode.ValidationError,
          data: { reason: 'blank_value', param: 'adverseEventTerm' },
        });
        expect(text).toContain("Parameter 'adverseEventTerm'");
        expect(mockService.getStudiesBatch).not.toHaveBeenCalled();
      });

      it('names the entry with no letter or digit and what to send instead', async () => {
        const { structured, wire } = await call(
          { adverseEventTerm: ['nausea', '+/-'] },
          semaglutide,
        );
        expect(structured.error!.message).toBe(
          "Parameter 'adverseEventTerm' was supplied with the entry '+/-', which holds no letter or digit to match an event on.",
        );
        expect(structured.error!.data.value).toBe('+/-');
        expect(wireRecoveryHint(wire)).toBe(
          'Give every adverseEventTerm entry at least one letter or digit, such as "pancreatitis", or omit the parameter to get every event.',
        );
      });

      it.each([
        { sections: 'outcomes' },
        { sections: ['outcomes', 'baseline'], summary: true },
        { sections: 'outcomes', seriousEventOffset: 1 },
      ])('refuses the filter with %j before fetching, as filter_not_applicable', async (args) => {
        const { structured, wire } = await call(
          { adverseEventTerm: 'nausea', ...args },
          semaglutide,
        );
        expect(structured.error).toMatchObject({
          code: JsonRpcErrorCode.ValidationError,
          data: {
            reason: 'filter_not_applicable',
            param: 'adverseEventTerm',
            section: 'adverseEvents',
          },
        });
        expect(wireRecoveryHint(wire)).toContain('Add adverseEvents to sections');
        expect(mockService.getStudiesBatch).not.toHaveBeenCalled();
      });

      it('ignores an empty filter beside sections that leave adverse events out', async () => {
        const { structured } = await call(
          { adverseEventTerm: '', sections: 'participantFlow' },
          semaglutide,
        );
        expect(structured.error).toBeUndefined();
      });

      it.each([
        ['a list', (terms: string[]) => terms],
        ['a stringified list', (terms: string[]) => JSON.stringify(terms)],
      ])('takes 500 entries in %s and refuses 501 before fetching', async (_name, shape) => {
        const entries = Array.from({ length: 501 }, (_, i) => `term${i}`);
        const taken = await call({ adverseEventTerm: shape(entries.slice(1)) }, semaglutide);
        expect(taken.entry.filtersApplied!.adverseEventTerm).toHaveLength(500);

        mockService.getStudiesBatch.mockClear();
        const { text, wire } = await call({ adverseEventTerm: shape(entries) }, semaglutide);
        expect(wire.isError).toBe(true);
        expect(readMarkdown(text)).toContain(
          'adverseEventTerm: Too big: expected at most 500 entries (received 501)',
        );
        expect(mockService.getStudiesBatch).not.toHaveBeenCalled();
      });
    });

    it('carries both cautions of the filtered text in the output descriptions', () => {
      const results = getStudyResults.output!.shape.results as unknown as {
        element: { shape: Record<string, { description?: string }> };
      };
      const { adverseEvents, filtersApplied } = results.element.shape;
      expect(adverseEvents!.description).toContain(
        'With adverseEventTerm, seriousEvents, otherEvents, and topEvents hold the matching events only; the event counts and every group total still count all of the study’s events.',
      );
      expect(adverseEvents!.description).toContain('may still have occurred below it');
      expect(filtersApplied!.description).toContain('adverseEventTerm');
    });
  });

  describe('previous (alias) NCT IDs resolve to their canonical study (#127)', () => {
    /** The pair the issue reproduces against: NCT02026375 now redirects to NCT02141633. */
    const ALIAS = 'NCT02026375';
    const CANONICAL = 'NCT02141633';
    /** An unrelated study, canonical in its own right. */
    const OTHER = 'NCT03722472';
    const MISSING = 'NCT99999999';

    const outcomes = (title: string) => ({
      outcomeMeasuresModule: { outcomeMeasures: [{ type: 'PRIMARY', title }] },
    });

    /** What upstream returns for either ID: one record, canonical, listing the alias. */
    const aliasStudy = () => makeStudy(CANONICAL, true, outcomes('Overall Survival'), [ALIAS]);
    const otherStudy = () => makeStudy(OTHER, true, outcomes('Reactogenicity'));

    const run = async (nctIds: string | string[], fetched: RawStudyShape[]) => {
      mockService.getStudiesBatch.mockResolvedValue(fetched);
      const ctx = createMockContext({ errors: getStudyResults.errors });
      const input = getStudyResults.input!.parse({ nctIds, sections: 'outcomes' });
      const result = await getStudyResults.handler(input, ctx);
      return { result, text: (getStudyResults.format!(result)[0] as { text: string }).text };
    };

    it('returns the posted results for an alias-only request instead of a false not-found', async () => {
      const { result } = await run(ALIAS, [aliasStudy()]);

      expect(result.fetchErrors).toBeUndefined();
      expect(result.results).toHaveLength(1);
      expect(result.results[0]!.nctId).toBe(ALIAS);
      expect(result.results[0]!.canonicalNctId).toBe(CANONICAL);
      expect(result.results[0]!.hasResults).toBe(true);
      expect(result.results[0]!.outcomes).toEqual([{ type: 'PRIMARY', title: 'Overall Survival' }]);
    });

    it('leaves canonicalNctId absent when the requested ID is already canonical', async () => {
      const { result } = await run(CANONICAL, [aliasStudy()]);

      expect(result.results[0]!.nctId).toBe(CANONICAL);
      expect(result.results[0]!.canonicalNctId).toBeUndefined();
    });

    it('returns one entry per requested ID when an alias and its own canonical are batched', async () => {
      // Upstream deduplicates the pair onto a single record; the tool must not.
      const { result } = await run([CANONICAL, ALIAS], [aliasStudy()]);

      expect(result.fetchErrors).toBeUndefined();
      expect(result.results.map((r) => r.nctId)).toEqual([CANONICAL, ALIAS]);
      expect(result.results[0]!.canonicalNctId).toBeUndefined();
      expect(result.results[1]!.canonicalNctId).toBe(CANONICAL);
      // Both entries reflect the same underlying study.
      expect(result.results[0]!.outcomes).toEqual(result.results[1]!.outcomes);
    });

    it('attributes each entry correctly when an alias is batched with an unrelated canonical ID', async () => {
      const { result } = await run([ALIAS, OTHER], [aliasStudy(), otherStudy()]);

      expect(result.fetchErrors).toBeUndefined();
      expect(result.results.map((r) => r.nctId)).toEqual([ALIAS, OTHER]);
      expect(result.results[0]!.canonicalNctId).toBe(CANONICAL);
      expect(result.results[0]!.outcomes).toEqual([{ type: 'PRIMARY', title: 'Overall Survival' }]);
      expect(result.results[1]!.canonicalNctId).toBeUndefined();
      expect(result.results[1]!.outcomes).toEqual([{ type: 'PRIMARY', title: 'Reactogenicity' }]);
    });

    it('still reports a genuinely nonexistent ID batched alongside a resolvable alias', async () => {
      // Upstream answers 200 with the missing ID simply absent from studies[].
      const { result } = await run([ALIAS, MISSING], [aliasStudy()]);

      expect(result.results.map((r) => r.nctId)).toEqual([ALIAS]);
      expect(result.results[0]!.canonicalNctId).toBe(CANONICAL);
      expect(result.fetchErrors).toEqual([{ nctId: MISSING, error: 'Study not found' }]);
    });

    it('resolves an alias reached through the per-ID fallback path', async () => {
      mockService.getStudiesBatch.mockRejectedValue(
        notFound('Study ID(s) not found or rejected by API: NCT00000000', {
          reason: 'ids_not_found',
        }),
      );
      mockService.getStudy.mockImplementation(async (nctId: string) => {
        if (nctId === 'NCT00000000') {
          throw notFound('Study NCT00000000 not found', { reason: 'study_not_found' });
        }
        // The single-study endpoint follows the 301 and answers canonically.
        return aliasStudy();
      });

      const ctx = createMockContext({ errors: getStudyResults.errors });
      const input = getStudyResults.input!.parse({
        nctIds: [ALIAS, 'NCT00000000'],
        sections: 'outcomes',
      });
      const result = await getStudyResults.handler(input, ctx);

      expect(result.results.map((r) => r.nctId)).toEqual([ALIAS]);
      expect(result.results[0]!.canonicalNctId).toBe(CANONICAL);
      expect(result.fetchErrors).toEqual([
        { nctId: 'NCT00000000', error: expect.stringContaining('not found') },
      ]);
    });

    it('names both the requested and the canonical ID on content[]', async () => {
      const { result, text } = await run(ALIAS, [aliasStudy()]);

      expect(text).toContain(ALIAS);
      expect(text).toContain(CANONICAL);
      expect(missingLeaves(result, text)).toEqual([]);
    });

    // The schema canonicalizes case and surrounding whitespace, so the Set-based
    // dedup and the studyMap lookup — both keyed on the literal string — agree
    // with upstream, which resolves every casing to the same record.
    describe('case and whitespace variants of a requested ID (#140)', () => {
      it('collapses two casings of one ID to a single lookup and a single entry', async () => {
        const { result } = await run(
          [OTHER, OTHER.toLowerCase(), ` Nct${OTHER.slice(3)} `],
          [otherStudy()],
        );

        expect(mockService.getStudiesBatch).toHaveBeenCalledTimes(1);
        expect(mockService.getStudiesBatch).toHaveBeenCalledWith([OTHER], expect.anything());
        expect(result.fetchErrors).toBeUndefined();
        expect(result.results.map((r) => r.nctId)).toEqual([OTHER]);
        expect(result.results[0]!.canonicalNctId).toBeUndefined();
      });

      it('keeps first-occurrence order across a mixed-case batch', async () => {
        const { result } = await run(
          [OTHER.toLowerCase(), CANONICAL, OTHER, CANONICAL.toLowerCase()],
          [otherStudy(), aliasStudy()],
        );
        expect(mockService.getStudiesBatch).toHaveBeenCalledWith(
          [OTHER, CANONICAL],
          expect.anything(),
        );
        expect(result.results.map((r) => r.nctId)).toEqual([OTHER, CANONICAL]);
      });

      it('resolves a lowercase alias to its canonical study, not a false not-found', async () => {
        const { result, text } = await run(ALIAS.toLowerCase(), [aliasStudy()]);

        expect(result.fetchErrors).toBeUndefined();
        expect(result.results[0]!.nctId).toBe(ALIAS);
        expect(result.results[0]!.canonicalNctId).toBe(CANONICAL);
        expect(text).toContain(ALIAS);
        expect(missingLeaves(result, text)).toEqual([]);
      });

      it('passes the canonical ID to the per-ID fallback path', async () => {
        mockService.getStudiesBatch.mockRejectedValue(
          notFound('Study ID(s) not found or rejected by API: NCT00000000', {
            reason: 'ids_not_found',
          }),
        );
        mockService.getStudy.mockImplementation(async (nctId: string) => {
          if (nctId === 'NCT00000000') {
            throw notFound('Study NCT00000000 not found', { reason: 'study_not_found' });
          }
          return otherStudy();
        });
        const ctx = createMockContext({ errors: getStudyResults.errors });
        const input = getStudyResults.input!.parse({
          nctIds: [OTHER.toLowerCase(), 'nct00000000'],
          sections: 'outcomes',
        });
        const result = await getStudyResults.handler(input, ctx);

        expect(mockService.getStudy.mock.calls.map((c) => c[0])).toEqual([OTHER, 'NCT00000000']);
        expect(result.results.map((r) => r.nctId)).toEqual([OTHER]);
        expect(result.fetchErrors).toEqual([
          { nctId: 'NCT00000000', error: expect.stringContaining('not found') },
        ]);
      });

      it.each(['ABC123', 'nct0372247', 'NCT 03722472'])(
        'still rejects the malformed ID %j',
        (bad) => {
          expect(() => getStudyResults.input!.parse({ nctIds: bad })).toThrow(/NCTxxxxxxxx/);
          expect(() => getStudyResults.input!.parse({ nctIds: [OTHER, bad] })).toThrow(
            /NCTxxxxxxxx/,
          );
        },
      );
    });
  });
});

describe('oneLine (#168)', () => {
  /** The fold `oneLine` applied before #168 — the oracle its output must equal. */
  const previousFold = (value: string) => value.replace(/\s*[\r\n]+\s*/g, ' ');

  it('folds each whitespace run holding a CR or LF into one space and keeps every other run', () => {
    expect(oneLine('a\r\nb')).toBe('a b');
    expect(oneLine('a \t\r\n \u00a0b')).toBe('a b');
    expect(oneLine('a\rb\nc')).toBe('a b c');
    expect(oneLine('\n\nlead and trail\r\n')).toBe(' lead and trail ');
    expect(oneLine('a \u2028\nb')).toBe('a b');
    expect(oneLine('a \t\u00a0b')).toBe('a \t\u00a0b');
    expect(oneLine('a\u2028b')).toBe('a\u2028b');
    expect(oneLine('')).toBe('');
    expect(oneLine(undefined)).toBeUndefined();
  });

  it('matches the previous fold on seeded random whitespace-heavy text', () => {
    const pieces = [' ', '\t', '\r', '\n', '\r\n', '\u00a0', '\u2028', 'a', 'b'];
    // mulberry32 — a fixed seed replays the same strings on every run.
    let seed = 168;
    const random = () => {
      seed = (seed + 0x6d2b79f5) | 0;
      let t = Math.imul(seed ^ (seed >>> 15), 1 | seed);
      t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
      return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
    };
    const generated = Array.from({ length: 2000 }, () =>
      Array.from(
        { length: Math.floor(random() * 40) },
        () => pieces[Math.floor(random() * pieces.length)],
      ).join(''),
    );

    let compared = 0;
    let folded = 0;
    let kept = 0;
    for (const value of generated) {
      const expected = previousFold(value);
      expect(oneLine(value), JSON.stringify(value)).toBe(expected);
      compared++;
      if (expected !== value) folded++;
      if (/[^\S\r\n]{2}/.test(expected)) kept++;
    }
    expect(compared).toBe(generated.length);
    // The corpus reaches both sides: runs that fold and break-free runs that stay.
    expect(folded).toBeGreaterThan(0);
    expect(kept).toBeGreaterThan(0);
  });

  describe('stays linear on long upstream text', { timeout: 0 }, () => {
    /** Each line-break shape's folded form, so every size proves the whole input was read. */
    const foldedLineBreakShape: Record<string, (input: string) => string> = {
      'one long line ending in a break': (input) => input.replaceAll('\n', ' '),
      'breaks throughout': () => ' ',
    };

    it.each([
      ...LINE_BREAK_SHAPES.map(
        ([name, shape]) => [name, shape, foldedLineBreakShape[name]!] as const,
      ),
      ['padded value', (n: number) => `${' \t'.repeat(n / 2)}x`, (input: string) => input] as const,
    ])('%s', (_name, shape, folded) => {
      expectLinearGrowth(oneLine, (n) => {
        const input = shape(n);
        expect(oneLine(input)).toBe(folded(input));
        return input;
      });
    });
  });
});

describe('formatReferenceLines (#204)', () => {
  it('renders a reference as clinicaltrials_get_study_record always has', () => {
    expect(
      formatReferenceLines({ citation: 'A paper.', pmid: '30000001', type: 'RESULT' }),
    ).toEqual(['- A paper. (PMID: 30000001) [RESULT]']);
    expect(formatReferenceLines({ pmid: '30000001' })).toEqual([
      '- Citation unavailable (PMID: 30000001)',
    ]);
    expect(
      formatReferenceLines({
        citation: 'A retracted paper.',
        retractions: [
          { source: 'A journal', pmid: '30000002' },
          { source: 'Another' },
          { pmid: '3' },
        ],
      }),
    ).toEqual([
      '- A retracted paper.',
      '  Retracted — A journal, PMID: 30000002',
      '  Retracted — Another',
      '  Retracted — PMID: 3',
    ]);
  });

  describe('stays linear on long upstream text', { timeout: 0 }, () => {
    it.each([...LINE_BREAK_SHAPES, ['a long digit run', (n: number) => '1'.repeat(n)]] as const)(
      '%s',
      (_name, shape) => {
        expectLinearGrowth(
          (input) =>
            formatReferenceLines({ citation: input, pmid: '1', retractions: [{ source: input }] }),
          shape,
        );
      },
    );
  });
});
