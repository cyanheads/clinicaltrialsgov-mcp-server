/**
 * @fileoverview Tests for clinicaltrials_search_studies tool.
 * @module tests/mcp-server/tools/definitions/search-studies.tool
 */

import { JsonRpcErrorCode, validationError } from '@cyanheads/mcp-ts-core/errors';
import { createMockContext, getEnrichment, runToolContract } from '@cyanheads/mcp-ts-core/testing';
import { beforeEach, describe, expect, it, vi } from 'vitest';

const { mockGetService } = vi.hoisted(() => ({
  mockGetService: vi.fn(),
}));

vi.mock('@/services/clinical-trials/clinical-trials-service.js', () => ({
  getClinicalTrialsService: mockGetService,
}));

import { searchStudies } from '@/mcp-server/tools/definitions/search-studies.tool.js';
import { haversineMi } from '@/mcp-server/tools/utils/geo-helpers.js';
import {
  buildExtendedIndex,
  flattenMetadata,
  indexOnlyNames,
  searchAreaNames,
} from '@/services/clinical-trials/field-search.js';
import {
  AREA_METADATA,
  areaIndex,
  INDEXED_METADATA,
  SEARCH_AREAS,
} from '../../../helpers/area-metadata.js';
import { readMarkdown } from '../../../helpers/commonmark.js';
import { loadStudyFixture, missingLeaves } from '../../../helpers/format-parity.js';
import { nctIds as ids } from '../../../helpers/nct-ids.js';
import { completeRecord, MARKDOWN_LOOKALIKES, misreadLines } from '../../../helpers/plain-text.js';

describe('searchStudies', () => {
  const mockService = {
    classifyProjection: vi.fn(),
    getAreaIndex: vi.fn(),
    searchStudies: vi.fn(),
    maxPageSize: 200,
  };

  beforeEach(() => {
    vi.clearAllMocks();
    mockService.maxPageSize = 200;
    // No AREA index unless a test supplies one: AREA[] names pass through as written.
    mockService.getAreaIndex.mockResolvedValue(undefined);
    // A fields list reaches no results group unless a test says so (#198).
    mockService.classifyProjection.mockResolvedValue('other');
    mockGetService.mockReturnValue(mockService as never);
  });

  // Upstream matches AREA[] names case-sensitively; the handler corrects them
  // before the search and echoes the corrected text (#170).
  describe('AREA[] field-name correction (#170)', () => {
    it('searches and echoes every expression in its corrected spelling, beside the ID list', async () => {
      mockService.searchStudies.mockResolvedValue({ studies: [], totalCount: 0 });
      mockService.getAreaIndex.mockResolvedValue(areaIndex());
      const ctx = createMockContext({ errors: searchStudies.errors });
      await searchStudies.handler(
        searchStudies.input!.parse({
          titleQuery: 'AREA[city]Seattle',
          advancedFilter: 'AREA[overall-status]RECRUITING',
          nctIds: ['NCT03722472'],
        }),
        ctx,
      );

      expect(mockService.searchStudies).toHaveBeenCalledWith(
        expect.objectContaining({
          queryTitles: 'AREA[LocationCity]Seattle',
          filterAdvanced: 'AREA[OverallStatus]RECRUITING',
          filterIds: ['NCT03722472'],
        }),
        ctx,
      );
      expect(getEnrichment(ctx).searchCriteria).toMatchObject({
        titleQuery: 'AREA[LocationCity]Seattle',
        advancedFilter: 'AREA[OverallStatus]RECRUITING',
      });
    });

    it('searches and echoes an index-only piece off by case in its canonical spelling (#179)', async () => {
      mockService.searchStudies.mockResolvedValue({ studies: [], totalCount: 0 });
      const tier = buildExtendedIndex(flattenMetadata(AREA_METADATA), [
        ...indexOnlyNames(INDEXED_METADATA),
        ...searchAreaNames(SEARCH_AREAS),
      ]);
      const extended = vi.fn().mockResolvedValue(tier);
      mockService.getAreaIndex.mockResolvedValue({ ...areaIndex(), extended });
      const ctx = createMockContext({ errors: searchStudies.errors });
      await searchStudies.handler(
        searchStudies.input!.parse({
          advancedFilter: 'AREA[numlocations]RANGE[100,MAX] AND AREA[overallstatus]RECRUITING',
        }),
        ctx,
      );

      const sent = 'AREA[NumLocations]RANGE[100,MAX] AND AREA[OverallStatus]RECRUITING';
      expect(mockService.searchStudies).toHaveBeenCalledWith(
        expect.objectContaining({ filterAdvanced: sent }),
        ctx,
      );
      expect(getEnrichment(ctx).searchCriteria).toMatchObject({ advancedFilter: sent });
      expect(extended).toHaveBeenCalledTimes(1);
    });

    it('never asks for the AREA index when no expression names an AREA[] field', async () => {
      mockService.searchStudies.mockResolvedValue({ studies: [], totalCount: 0 });
      const ctx = createMockContext({ errors: searchStudies.errors });
      await searchStudies.handler(
        searchStudies.input!.parse({ query: 'asthma', phaseFilter: 'PHASE3' }),
        ctx,
      );
      expect(mockService.getAreaIndex).not.toHaveBeenCalled();
    });

    it('describes the correction on advancedFilter and the AREA[] failure on field_invalid', () => {
      const shape = searchStudies.input!.shape as Record<string, { description?: string }>;
      expect(shape.advancedFilter?.description).toContain('only by case (AREA[overallstatus])');
      // #179 extended the correction past the record fields.
      expect(shape.advancedFilter?.description).toContain(
        'an index-only piece such as NumLocations, or a search area such as ConditionSearch',
      );
      expect(shape.advancedFilter?.description).not.toContain('not case-corrected');
      expect(searchStudies.errors?.find((e) => e.reason === 'field_invalid')?.when).toContain(
        'LeadSponsorName',
      );
    });
  });

  describe('input validation', () => {
    it('applies default pageSize of 10', () => {
      const input = searchStudies.input!.parse({});
      expect(input.pageSize).toBe(10);
    });

    it('applies default countTotal of true', () => {
      const input = searchStudies.input!.parse({});
      expect(input.countTotal).toBe(true);
    });

    it('rejects pageSize below 1', () => {
      expect(() => searchStudies.input!.parse({ pageSize: 0 })).toThrow();
    });

    it("accepts pageSize past ClinicalTrials.gov's page maximum of 1000 — the handler clamps it (#153)", () => {
      for (const pageSize of [999, 1000, 1001, 5000]) {
        expect(searchStudies.input!.parse({ pageSize }).pageSize).toBe(pageSize);
      }
    });

    it('rejects a fractional pageSize', () => {
      expect(() => searchStudies.input!.parse({ pageSize: 1.5 })).toThrow();
    });

    it('advertises no maximum on pageSize, and its default and minimum', () => {
      const pageSize = (
        searchStudies.input!.toJSONSchema({ io: 'input' }) as {
          properties: Record<string, { default?: number; maximum?: number; minimum?: number }>;
        }
      ).properties.pageSize!;
      // `.int()` alone serializes Zod's safe-integer bound; nothing tighter.
      expect(pageSize.maximum ?? Number.MAX_SAFE_INTEGER).toBe(Number.MAX_SAFE_INTEGER);
      expect(pageSize).toMatchObject({ minimum: 1, default: 10 });
    });

    it('describes pageSize by its default and the cap, and fields by the lower caps it earns (#252)', () => {
      const { fields, pageSize } = searchStudies.input!.shape;
      expect(pageSize.description).toMatch(
        /^Results per page\. Default 10; a larger value returns at most the per-page cap .* The cap is 1000, /,
      );
      expect(fields.description).toContain(
        'a module or group (StatusModule), a study-site leaf (LocationCity), a planned-outcome leaf (PrimaryOutcomeMeasure), a reference leaf (ReferencePMID), or a posted-results leaf (OutcomeMeasureTitle) caps the page at 200; ProtocolSection at 75; and ResultsSection, a module or group under it, or a results leaf that repeats within a repeated group (OutcomeMeasurementValue) at 10.',
      );
      for (const { description } of [fields, pageSize]) {
        expect(description).not.toContain("the server's usual cap");
      }
    });

    it('accepts valid pageSize', () => {
      expect(() => searchStudies.input!.parse({ pageSize: 50 })).not.toThrow();
    });

    it('validates NCT ID format', () => {
      expect(() => searchStudies.input!.parse({ nctIds: 'INVALID' })).toThrow();
      expect(() => searchStudies.input!.parse({ nctIds: 'NCT1234' })).toThrow();
      expect(() => searchStudies.input!.parse({ nctIds: 'NCT12345678' })).not.toThrow();
    });

    it('accepts array of NCT IDs', () => {
      const input = searchStudies.input!.parse({ nctIds: ['NCT12345678', 'NCT87654321'] });
      expect(input.nctIds).toEqual(['NCT12345678', 'NCT87654321']);
    });

    it('accepts all optional query fields', () => {
      expect(() =>
        searchStudies.input!.parse({
          query: 'test',
          conditionQuery: 'diabetes',
          interventionQuery: 'insulin',
          locationQuery: 'Seattle',
          sponsorQuery: 'NIH',
          titleQuery: 'phase 3',
          outcomeQuery: 'survival',
        }),
      ).not.toThrow();
    });

    it('accepts statusFilter as string or array', () => {
      expect(searchStudies.input!.parse({ statusFilter: 'RECRUITING' }).statusFilter).toBe(
        'RECRUITING',
      );
      expect(
        searchStudies.input!.parse({ statusFilter: ['RECRUITING', 'COMPLETED'] }).statusFilter,
      ).toEqual(['RECRUITING', 'COMPLETED']);
    });

    it('accepts phaseFilter as string or array', () => {
      expect(searchStudies.input!.parse({ phaseFilter: 'PHASE3' }).phaseFilter).toBe('PHASE3');
      expect(searchStudies.input!.parse({ phaseFilter: ['PHASE1', 'PHASE2'] }).phaseFilter).toEqual(
        ['PHASE1', 'PHASE2'],
      );
    });
  });

  describe('handler', () => {
    it('projects studies to compact index entries by default (#86)', async () => {
      const serviceResult = {
        studies: [
          {
            protocolSection: {
              identificationModule: { nctId: 'NCT12345678', briefTitle: 'Test' },
              statusModule: { overallStatus: 'RECRUITING' },
            },
          },
        ],
        totalCount: 1,
      };
      mockService.searchStudies.mockResolvedValue(serviceResult);

      const ctx = createMockContext({ errors: searchStudies.errors });
      const result = await searchStudies.handler(
        searchStudies.input!.parse({ conditionQuery: 'diabetes' }),
        ctx,
      );

      // Full record is replaced by the compact index projection.
      expect(result.studies).toEqual([
        { nctId: 'NCT12345678', briefTitle: 'Test', overallStatus: 'RECRUITING' },
      ]);
      expect(result.totalCount).toBe(1);
    });

    it('maps all input fields to service params', async () => {
      mockService.searchStudies.mockResolvedValue({ studies: [{}], totalCount: 1 });
      const ctx = createMockContext({ errors: searchStudies.errors });
      await searchStudies.handler(
        searchStudies.input!.parse({
          query: 'general',
          conditionQuery: 'cancer',
          interventionQuery: 'chemo',
          locationQuery: 'Seattle',
          sponsorQuery: 'NIH',
          titleQuery: 'phase 3',
          outcomeQuery: 'survival',
          statusFilter: 'RECRUITING',
          geoFilter: 'distance(47.6,-122.3,50mi)',
          sort: 'LastUpdatePostDate:desc',
          pageSize: 20,
          countTotal: false,
        }),
        ctx,
      );

      expect(mockService.searchStudies).toHaveBeenCalledWith(
        expect.objectContaining({
          queryTerm: 'general',
          queryCond: 'cancer',
          queryIntr: 'chemo',
          queryLocn: 'Seattle OR AREA[LocationCountry]"Seattle"',
          querySpons: 'NIH',
          queryTitles: 'phase 3',
          queryOutc: 'survival',
          filterOverallStatus: ['RECRUITING'],
          filterGeo: 'distance(47.6,-122.3,50mi)',
          sort: 'LastUpdatePostDate:desc',
          pageSize: 20,
          countTotal: false,
        }),
        ctx,
      );
    });

    it('holds a long location to the room its fields leave in the request', async () => {
      mockService.searchStudies.mockResolvedValue({ studies: [{}], totalCount: 1 });
      const sentWith = async (fields: string[]) => {
        await searchStudies.handler(
          searchStudies.input.parse({
            locationQuery:
              'Boston, Chicago, Houston, Dallas, Miami, Seattle, Denver, Phoenix, Tampa, Omaha, Tucson, Tulsa, Austin, Fresno, Mesa, Reno, United States',
            fields,
          }),
          createMockContext({ errors: searchStudies.errors }),
        );
        return mockService.searchStudies.mock.lastCall?.[0].queryLocn as string;
      };
      // Every city names its country again, unless a list of 270 field names needs the room.
      expect((await sentWith(['NCTId'])).match(/LocationCountry/g)).toHaveLength(16);
      const fields = Array.from({ length: 270 }, (_, i) => `OutcomeMeasure${i}`);
      expect((await sentWith(fields)).match(/LocationCountry/g)).toHaveLength(1);
    });

    it('converts phaseFilter to advanced filter', async () => {
      mockService.searchStudies.mockResolvedValue({ studies: [{}], totalCount: 1 });
      const ctx = createMockContext({ errors: searchStudies.errors });
      await searchStudies.handler(
        searchStudies.input!.parse({ phaseFilter: ['PHASE1', 'PHASE2'] }),
        ctx,
      );

      expect(mockService.searchStudies).toHaveBeenCalledWith(
        expect.objectContaining({
          filterAdvanced: '(AREA[Phase]PHASE1 OR AREA[Phase]PHASE2)',
        }),
        ctx,
      );
    });

    it('combines phaseFilter with advancedFilter', async () => {
      mockService.searchStudies.mockResolvedValue({ studies: [{}], totalCount: 1 });
      const ctx = createMockContext({ errors: searchStudies.errors });
      await searchStudies.handler(
        searchStudies.input!.parse({
          phaseFilter: 'PHASE3',
          advancedFilter: 'AREA[StudyType]INTERVENTIONAL',
        }),
        ctx,
      );

      expect(mockService.searchStudies).toHaveBeenCalledWith(
        expect.objectContaining({
          filterAdvanced: 'AREA[Phase]PHASE3 AND (AREA[StudyType]INTERVENTIONAL)',
        }),
        ctx,
      );
    });

    it('groups an OR-carrying advancedFilter under the phase constraint (#117)', async () => {
      // Ungrouped, the trailing OR branch escapes the AND boundary and the
      // search returns studies with no phase at all.
      mockService.searchStudies.mockResolvedValue({ studies: [{}], totalCount: 1 });
      const ctx = createMockContext({ errors: searchStudies.errors });
      await searchStudies.handler(
        searchStudies.input!.parse({
          phaseFilter: 'PHASE3',
          advancedFilter: 'AREA[StudyType]INTERVENTIONAL OR AREA[StudyType]OBSERVATIONAL',
        }),
        ctx,
      );

      expect(mockService.searchStudies).toHaveBeenCalledWith(
        expect.objectContaining({
          filterAdvanced:
            'AREA[Phase]PHASE3 AND (AREA[StudyType]INTERVENTIONAL OR AREA[StudyType]OBSERVATIONAL)',
        }),
        ctx,
      );
    });

    it('converts nctIds string to filterIds array', async () => {
      mockService.searchStudies.mockResolvedValue({ studies: [{}], totalCount: 1 });
      const ctx = createMockContext({ errors: searchStudies.errors });
      await searchStudies.handler(searchStudies.input!.parse({ nctIds: 'NCT12345678' }), ctx);

      expect(mockService.searchStudies).toHaveBeenCalledWith(
        expect.objectContaining({ filterIds: ['NCT12345678'] }),
        ctx,
      );
    });

    it('parses a JSON-stringified statusFilter array into filterOverallStatus (regression for #75)', async () => {
      mockService.searchStudies.mockResolvedValue({ studies: [{}], totalCount: 1 });
      const ctx = createMockContext({ errors: searchStudies.errors });
      await searchStudies.handler(
        searchStudies.input!.parse({ statusFilter: '["RECRUITING","COMPLETED"]' }),
        ctx,
      );

      expect(mockService.searchStudies).toHaveBeenCalledWith(
        expect.objectContaining({ filterOverallStatus: ['RECRUITING', 'COMPLETED'] }),
        ctx,
      );
    });

    it('parses a JSON-stringified phaseFilter array into the advanced filter (regression for #75)', async () => {
      mockService.searchStudies.mockResolvedValue({ studies: [{}], totalCount: 1 });
      const ctx = createMockContext({ errors: searchStudies.errors });
      await searchStudies.handler(
        searchStudies.input!.parse({ phaseFilter: '["PHASE1","PHASE2"]' }),
        ctx,
      );

      expect(mockService.searchStudies).toHaveBeenCalledWith(
        expect.objectContaining({ filterAdvanced: '(AREA[Phase]PHASE1 OR AREA[Phase]PHASE2)' }),
        ctx,
      );
    });

    it('echoes search criteria in enrichment when results are empty', async () => {
      mockService.searchStudies.mockResolvedValue({ studies: [], totalCount: 0 });
      const ctx = createMockContext({ errors: searchStudies.errors });
      const result = await searchStudies.handler(
        searchStudies.input!.parse({ conditionQuery: 'rare disease', statusFilter: 'RECRUITING' }),
        ctx,
      );

      expect(result.studies).toEqual([]);
      const enrichment = getEnrichment(ctx);
      expect(enrichment.searchCriteria).toEqual({
        conditionQuery: 'rare disease',
        statusFilter: 'RECRUITING',
        sentinelFilterActive: true,
      });
    });

    it('provides notice in enrichment for query + filter combo', async () => {
      mockService.searchStudies.mockResolvedValue({ studies: [], totalCount: 0 });
      const ctx = createMockContext({ errors: searchStudies.errors });
      await searchStudies.handler(
        searchStudies.input!.parse({
          conditionQuery: 'rare disease',
          statusFilter: 'RECRUITING',
          phaseFilter: 'PHASE3',
        }),
        ctx,
      );

      const enrichment = getEnrichment(ctx);
      expect(enrichment.notice).toBeDefined();
      expect(enrichment.notice).toContain('removing filters');
      expect(enrichment.notice).toContain('statusFilter');
      expect(enrichment.notice).toContain('phaseFilter');
    });

    it('provides notice in enrichment for query-only empty results', async () => {
      mockService.searchStudies.mockResolvedValue({ studies: [], totalCount: 0 });
      const ctx = createMockContext({ errors: searchStudies.errors });
      await searchStudies.handler(searchStudies.input!.parse({ conditionQuery: 'xyz' }), ctx);

      const enrichment = getEnrichment(ctx);
      expect(enrichment.notice).toBeDefined();
      expect(enrichment.notice).toContain('broader');
    });

    it('provides notice in enrichment for filter-only empty results', async () => {
      mockService.searchStudies.mockResolvedValue({ studies: [], totalCount: 0 });
      const ctx = createMockContext({ errors: searchStudies.errors });
      await searchStudies.handler(
        searchStudies.input!.parse({ statusFilter: 'SUSPENDED', geoFilter: 'distance(0,0,1mi)' }),
        ctx,
      );

      const enrichment = getEnrichment(ctx);
      expect(enrichment.notice).toBeDefined();
      expect(enrichment.notice).toContain('broadening filters');
    });

    it('echoes searchCriteria enrichment when results exist (regression for #58)', async () => {
      mockService.searchStudies.mockResolvedValue({
        studies: [{ nctId: 'NCT12345678' }],
        totalCount: 1,
      });
      const ctx = createMockContext({ errors: searchStudies.errors });
      await searchStudies.handler(searchStudies.input!.parse({ conditionQuery: 'diabetes' }), ctx);

      const enrichment = getEnrichment(ctx);
      expect(enrichment.searchCriteria).toEqual({
        conditionQuery: 'diabetes',
        sentinelFilterActive: true,
      });
      expect(enrichment.notice).toBeUndefined();
    });

    it('omits sentinelFilterActive when includeUnknownEnrollment=true (#58)', async () => {
      mockService.searchStudies.mockResolvedValue({
        studies: [{ nctId: 'NCT12345678' }],
        totalCount: 1,
      });
      const ctx = createMockContext({ errors: searchStudies.errors });
      await searchStudies.handler(
        searchStudies.input!.parse({ conditionQuery: 'diabetes', includeUnknownEnrollment: true }),
        ctx,
      );

      const enrichment = getEnrichment(ctx);
      expect(enrichment.searchCriteria).toEqual({ conditionQuery: 'diabetes' });
    });

    it('passes nextPageToken through', async () => {
      mockService.searchStudies.mockResolvedValue({
        studies: [{}],
        totalCount: 100,
        nextPageToken: 'abc123',
      });
      const ctx = createMockContext({ errors: searchStudies.errors });
      const result = await searchStudies.handler(searchStudies.input!.parse({}), ctx);

      expect(result.nextPageToken).toBe('abc123');
    });

    it('passes pageToken to service', async () => {
      mockService.searchStudies.mockResolvedValue({ studies: [{}], totalCount: 50 });
      const ctx = createMockContext({ errors: searchStudies.errors });
      await searchStudies.handler(searchStudies.input!.parse({ pageToken: 'tok_page2' }), ctx);

      expect(mockService.searchStudies).toHaveBeenCalledWith(
        expect.objectContaining({ pageToken: 'tok_page2' }),
        ctx,
      );
    });

    it('defaults includeUnknownEnrollment to false (regression for #41)', async () => {
      mockService.searchStudies.mockResolvedValue({ studies: [{}], totalCount: 1 });
      const ctx = createMockContext({ errors: searchStudies.errors });
      await searchStudies.handler(searchStudies.input!.parse({}), ctx);

      expect(mockService.searchStudies).toHaveBeenCalledWith(
        expect.objectContaining({ includeUnknownEnrollment: false }),
        ctx,
      );
    });

    it('forwards includeUnknownEnrollment=true to service', async () => {
      mockService.searchStudies.mockResolvedValue({ studies: [{}], totalCount: 1 });
      const ctx = createMockContext({ errors: searchStudies.errors });
      await searchStudies.handler(
        searchStudies.input!.parse({ includeUnknownEnrollment: true }),
        ctx,
      );

      expect(mockService.searchStudies).toHaveBeenCalledWith(
        expect.objectContaining({ includeUnknownEnrollment: true }),
        ctx,
      );
    });

    it('forces includeUnknownEnrollment when nctIds is supplied (#106)', async () => {
      // #41's rule: an ID-targeted lookup must never silently filter the
      // caller's selection. getStudiesBatch and find_eligible already opt out;
      // this path reached the same predicate without it, so an explicit ID
      // filter answered "no such study" for a study the record tool returns.
      mockService.searchStudies.mockResolvedValue({ studies: [{}], totalCount: 1 });
      const ctx = createMockContext({ errors: searchStudies.errors });
      await searchStudies.handler(searchStudies.input!.parse({ nctIds: 'NCT04586062' }), ctx);

      expect(mockService.searchStudies).toHaveBeenCalledWith(
        expect.objectContaining({
          filterIds: ['NCT04586062'],
          includeUnknownEnrollment: true,
        }),
        ctx,
      );
    });

    it('forces includeUnknownEnrollment for a multi-ID lookup too (#106)', async () => {
      mockService.searchStudies.mockResolvedValue({ studies: [{}], totalCount: 1 });
      const ctx = createMockContext({ errors: searchStudies.errors });
      await searchStudies.handler(
        searchStudies.input!.parse({ nctIds: ['NCT04586062', 'NCT01171079'] }),
        ctx,
      );

      expect(mockService.searchStudies).toHaveBeenCalledWith(
        expect.objectContaining({ includeUnknownEnrollment: true }),
        ctx,
      );
    });

    it('leaves the exclusion in force when nctIds is absent (#106)', async () => {
      // The override is scoped to ID-targeted lookups — a plain query keeps the
      // #41 default so the sentinel still cannot pollute a RANGE or sort.
      mockService.searchStudies.mockResolvedValue({ studies: [{}], totalCount: 1 });
      const ctx = createMockContext({ errors: searchStudies.errors });
      await searchStudies.handler(searchStudies.input!.parse({ conditionQuery: 'diabetes' }), ctx);

      expect(mockService.searchStudies).toHaveBeenCalledWith(
        expect.objectContaining({ includeUnknownEnrollment: false }),
        ctx,
      );
    });

    it('omits sentinelFilterActive from the echo when nctIds overrides the exclusion (#106, #78)', async () => {
      // The disclosure states whether the exclusion is actually in effect. On an
      // ID lookup it is not, so echoing it would report a filter that never ran.
      mockService.searchStudies.mockResolvedValue({ studies: [{}], totalCount: 1 });
      const ctx = createMockContext({ errors: searchStudies.errors });
      await searchStudies.handler(searchStudies.input!.parse({ nctIds: 'NCT04586062' }), ctx);

      const criteria = getEnrichment(ctx).searchCriteria as Record<string, unknown>;
      expect(criteria.nctIds).toBe('NCT04586062');
      expect(criteria.sentinelFilterActive).toBeUndefined();
    });

    it('echoes requestedFields when caller passed explicit fields (regression for #38)', async () => {
      mockService.searchStudies.mockResolvedValue({
        studies: [{ nctId: 'NCT12345678' }],
        totalCount: 1,
      });
      const ctx = createMockContext({ errors: searchStudies.errors });
      const result = await searchStudies.handler(
        searchStudies.input!.parse({ fields: ['NCTId', 'BriefTitle'] }),
        ctx,
      );
      expect(result.requestedFields).toEqual(['NCTId', 'BriefTitle']);
    });

    it('omits requestedFields when caller did not pass fields', async () => {
      mockService.searchStudies.mockResolvedValue({
        studies: [{ nctId: 'NCT12345678' }],
        totalCount: 1,
      });
      const ctx = createMockContext({ errors: searchStudies.errors });
      const result = await searchStudies.handler(searchStudies.input!.parse({}), ctx);
      expect(result.requestedFields).toBeUndefined();
    });
  });

  describe('next-page cursor suppression (#98)', () => {
    const renderText = (result: Parameters<NonNullable<typeof searchStudies.format>>[0]) =>
      (searchStudies.format!(result)[0] as { text: string }).text;

    const study = (nctId: string) => ({
      protocolSection: { identificationModule: { nctId } },
    });

    it('suppresses the cursor on both channels when the page already carries every match', async () => {
      // Upstream emits a token whenever the page fills to pageSize, without
      // looking ahead — following it here returns an empty page.
      mockService.searchStudies.mockResolvedValue({
        studies: [study('NCT03722472')],
        totalCount: 1,
        nextPageToken: 'ZVt07cGHkvI2wRk2CJf6',
      });
      const ctx = createMockContext({ errors: searchStudies.errors });
      const result = await searchStudies.handler(
        searchStudies.input!.parse({ nctIds: ['NCT03722472'], pageSize: 1 }),
        ctx,
      );

      expect(result.nextPageToken).toBeUndefined();
      const text = renderText(result);
      expect(text).not.toContain('nextPageToken');
      expect(text).not.toContain('More results available');
    });

    it('suppresses the cursor for a plain query search at the same exhaustion point', async () => {
      mockService.searchStudies.mockResolvedValue({
        studies: [study('NCT03722472')],
        totalCount: 1,
        nextPageToken: 'tok_false_cursor',
      });
      const ctx = createMockContext({ errors: searchStudies.errors });
      const result = await searchStudies.handler(
        searchStudies.input!.parse({ query: 'rare disease', pageSize: 1 }),
        ctx,
      );
      expect(result.nextPageToken).toBeUndefined();
      expect(renderText(result)).not.toContain('tok_false_cursor');
    });

    it('keeps the cursor when the caller supplied a pageToken', async () => {
      // Page 2+ carries no totalCount to compare against, and the upstream
      // cursor is opaque — suppressing there would strand real results.
      mockService.searchStudies.mockResolvedValue({
        studies: [study('NCT03722472')],
        totalCount: 1,
        nextPageToken: 'tok_page3',
      });
      const ctx = createMockContext({ errors: searchStudies.errors });
      const result = await searchStudies.handler(
        searchStudies.input!.parse({
          nctIds: ['NCT03722472'],
          pageSize: 1,
          pageToken: 'tok_page2',
        }),
        ctx,
      );

      expect(result.nextPageToken).toBe('tok_page3');
      expect(renderText(result)).toContain('nextPageToken: tok_page3');
    });

    it('keeps the cursor when totalCount was not computed (countTotal=false)', async () => {
      mockService.searchStudies.mockResolvedValue({
        studies: [study('NCT03722472')],
        nextPageToken: 'tok_no_total',
      });
      const ctx = createMockContext({ errors: searchStudies.errors });
      const result = await searchStudies.handler(
        searchStudies.input!.parse({ query: 'cancer', pageSize: 1, countTotal: false }),
        ctx,
      );

      expect(result.nextPageToken).toBe('tok_no_total');
      expect(renderText(result)).toContain('nextPageToken: tok_no_total');
    });

    it.each(['ZVd75-_GOmvk2_-wRk', '_ZVt07cGHkvI2wRk_'])(
      'prints a cursor that reads back whole from content[] (%s)',
      async (nextPageToken) => {
        mockService.searchStudies.mockResolvedValue({
          studies: [study('NCT03722472')],
          totalCount: 40,
          nextPageToken,
        });
        const ctx = createMockContext({ errors: searchStudies.errors });
        const result = await searchStudies.handler(
          searchStudies.input!.parse({ query: 'cancer', pageSize: 1 }),
          ctx,
        );

        expect(readMarkdown(renderText(result))).toContain(`nextPageToken: ${nextPageToken}`);
      },
    );

    it('keeps the cursor when the page is a partial slice of the match set', async () => {
      // A 3-ID walk at pageSize 1: pages 2 and 3 hold real data.
      mockService.searchStudies.mockResolvedValue({
        studies: [study('NCT03722472')],
        totalCount: 3,
        nextPageToken: 'tok_page2',
      });
      const ctx = createMockContext({ errors: searchStudies.errors });
      const result = await searchStudies.handler(
        searchStudies.input!.parse({
          nctIds: ['NCT03722472', 'NCT05956821', 'NCT02130466'],
          pageSize: 1,
        }),
        ctx,
      );

      expect(result.nextPageToken).toBe('tok_page2');
      expect(renderText(result)).toContain('nextPageToken: tok_page2');
    });

    it('leaves an already-absent cursor absent (no phantom key)', async () => {
      mockService.searchStudies.mockResolvedValue({
        studies: [study('NCT03722472')],
        totalCount: 1,
      });
      const ctx = createMockContext({ errors: searchStudies.errors });
      const result = await searchStudies.handler(searchStudies.input!.parse({}), ctx);
      expect(result.nextPageToken).toBeUndefined();
      expect(Object.hasOwn(result, 'nextPageToken')).toBe(false);
    });
  });

  // pageSize above the server's per-page cap is served at the cap and
  // disclosed, rather than rejected; the schema sets no maximum above it.
  describe('per-page cap (#153, #157)', () => {
    const page = (count: number) =>
      Array.from({ length: count }, (_, i) => ({
        protocolSection: {
          identificationModule: { nctId: `NCT${String(i + 1).padStart(8, '0')}` },
        },
      }));
    const textOf = (result: Awaited<ReturnType<typeof runToolContract>>) =>
      (result.content as { text: string }[]).map((b) => b.text).join('\n');

    it('requests the cap and discloses the cut on both surfaces when studies remain', async () => {
      mockService.searchStudies.mockResolvedValue({
        studies: page(200),
        totalCount: 4321,
        nextPageToken: 'tok_page2',
      });

      const result = await runToolContract(searchStudies, { query: 'cancer', pageSize: 500 });

      expect(mockService.searchStudies.mock.calls[0]![0]).toMatchObject({ pageSize: 200 });
      expect(result.isError).toBeFalsy();
      const sc = result.structuredContent as Record<string, unknown>;
      expect(sc).toMatchObject({
        truncated: true,
        shown: 200,
        cap: 200,
        nextPageToken: 'tok_page2',
      });
      expect((sc.studies as unknown[]).length).toBe(200);
      const notice = sc.notice as string;
      expect(notice).toBe(
        "Requested pageSize 500 is above this server's per-page cap of 200, so this page holds 200 studies. Pass nextPageToken to continue.",
      );
      const text = textOf(result);
      expect(text).toContain(notice);
      expect(text).toContain('nextPageToken: tok_page2');
      expect(`${JSON.stringify(sc)}\n${text}`).not.toMatch(/CT_[A-Z_]+/);
    });

    it('applies the cap the service reports, not a schema bound', async () => {
      mockService.maxPageSize = 1;
      mockService.searchStudies.mockResolvedValue({
        studies: page(1),
        totalCount: 7,
        nextPageToken: 'tok_page2',
      });

      const result = await runToolContract(searchStudies, { query: 'cancer' });

      expect(mockService.searchStudies.mock.calls[0]![0]).toMatchObject({ pageSize: 1 });
      expect(result.structuredContent).toMatchObject({ truncated: true, shown: 1, cap: 1 });
      expect((result.structuredContent as { notice: string }).notice).toBe(
        "Requested pageSize 10 is above this server's per-page cap of 1, so this page holds 1 study. Pass nextPageToken to continue.",
      );
    });

    it('discloses the cut on a continuation page that still has a cursor', async () => {
      mockService.searchStudies.mockResolvedValue({
        studies: page(200),
        nextPageToken: 'tok_page3',
      });

      const result = await runToolContract(searchStudies, {
        query: 'cancer',
        pageSize: 1000,
        pageToken: 'tok_page2',
      });

      expect(mockService.searchStudies.mock.calls[0]![0]).toMatchObject({
        pageSize: 200,
        pageToken: 'tok_page2',
      });
      expect(result.structuredContent).toMatchObject({ truncated: true, shown: 200, cap: 200 });
    });

    it('adds nothing when the match set ends on this page', async () => {
      mockService.searchStudies.mockResolvedValue({ studies: page(30), totalCount: 30 });

      const result = await runToolContract(searchStudies, { query: 'rare', pageSize: 500 });

      const sc = result.structuredContent as Record<string, unknown>;
      expect(mockService.searchStudies.mock.calls[0]![0]).toMatchObject({ pageSize: 200 });
      expect(result.isError).toBeFalsy();
      expect(sc).not.toHaveProperty('truncated');
      expect(sc).not.toHaveProperty('shown');
      expect(sc).not.toHaveProperty('cap');
      expect(sc).not.toHaveProperty('notice');
      expect(sc).not.toHaveProperty('nextPageToken');
    });

    it('adds nothing when the upstream cursor is dropped as exhausted', async () => {
      // A full page with a cursor that totalCount proves leads nowhere.
      mockService.searchStudies.mockResolvedValue({
        studies: page(200),
        totalCount: 200,
        nextPageToken: 'tok_empty_next',
      });

      const result = await runToolContract(searchStudies, { query: 'x', pageSize: 500 });

      expect(result.isError).toBeFalsy();
      expect((result.structuredContent as { studies: unknown[] }).studies).toHaveLength(200);
      expect(result.structuredContent).not.toHaveProperty('truncated');
      expect(result.structuredContent).not.toHaveProperty('nextPageToken');
    });

    it('keeps the no-match notice and adds no cap fields on an empty result', async () => {
      mockService.searchStudies.mockResolvedValue({ studies: [], totalCount: 0 });

      const result = await runToolContract(searchStudies, { query: 'zzzz', pageSize: 500 });

      const sc = result.structuredContent as Record<string, unknown>;
      expect(sc).not.toHaveProperty('truncated');
      expect(sc.notice).toBe('Try broader or alternative search terms.');
    });

    it('leaves a request at or under the cap untouched', async () => {
      mockService.searchStudies.mockResolvedValue({
        studies: page(200),
        totalCount: 4321,
        nextPageToken: 'tok_page2',
      });

      const result = await runToolContract(searchStudies, { query: 'cancer', pageSize: 200 });

      expect(mockService.searchStudies.mock.calls[0]![0]).toMatchObject({ pageSize: 200 });
      const sc = result.structuredContent as Record<string, unknown>;
      expect(sc).not.toHaveProperty('truncated');
      expect(sc).not.toHaveProperty('notice');
      expect(sc.nextPageToken).toBe('tok_page2');
    });

    it('serves pageSize far above the cap (5000) at the cap and discloses it on both surfaces', async () => {
      mockService.searchStudies.mockResolvedValue({
        studies: page(200),
        totalCount: 4321,
        nextPageToken: 'tok_page2',
      });

      const result = await runToolContract(searchStudies, { query: 'cancer', pageSize: 5000 });

      expect(result.isError).toBeFalsy();
      expect(mockService.searchStudies.mock.calls[0]![0]).toMatchObject({ pageSize: 200 });
      const sc = result.structuredContent as Record<string, unknown>;
      expect(sc).toMatchObject({
        truncated: true,
        shown: 200,
        cap: 200,
        nextPageToken: 'tok_page2',
      });
      const notice =
        "Requested pageSize 5000 is above this server's per-page cap of 200, so this page holds 200 studies. Pass nextPageToken to continue.";
      expect(sc.notice).toBe(notice);
      const text = textOf(result);
      expect(text).toContain(notice);
      for (const line of ['**truncated:** true', '**shown:** 200', '**cap:** 200']) {
        expect(text).toContain(line);
      }
    });

    it('rejects pageSize 0 before reaching the service', async () => {
      const result = await runToolContract(searchStudies, { query: 'cancer', pageSize: 0 });

      expect(result.isError).toBe(true);
      expect(mockService.searchStudies).not.toHaveBeenCalled();
    });
  });

  // A page whose fields reach into posted results holds at most 10 studies.
  // Which names do is the service's classification, tabled there.
  describe('results-page cap (#198)', () => {
    const resultsStudy = (n: number) => ({
      protocolSection: {
        identificationModule: { nctId: `NCT${String(n).padStart(8, '0')}` },
      },
      resultsSection: {
        outcomeMeasuresModule: { outcomeMeasures: [{ title: `Outcome of study ${n}` }] },
      },
    });
    const resultsPage = (count: number) =>
      Array.from({ length: count }, (_, i) => resultsStudy(i + 1));
    const textOf = (result: Awaited<ReturnType<typeof runToolContract>>) =>
      (result.content as { text: string }[]).map((b) => b.text).join('\n');
    const RESULTS_FIELDS = ['NCTId', 'ResultsSection'];

    it('requests 10 studies and discloses the cut on both surfaces', async () => {
      mockService.classifyProjection.mockResolvedValue('results');
      mockService.searchStudies.mockResolvedValue({
        studies: resultsPage(10),
        totalCount: 81009,
        nextPageToken: 'tok_page2',
      });

      const result = await runToolContract(searchStudies, {
        advancedFilter: 'AREA[HasResults]true',
        fields: 'NCTId,ResultsSection',
        pageSize: 200,
      });

      expect(mockService.classifyProjection.mock.calls[0]![0]).toEqual(RESULTS_FIELDS);
      expect(mockService.searchStudies.mock.calls[0]![0]).toMatchObject({
        fields: RESULTS_FIELDS,
        pageSize: 10,
      });
      expect(result.isError).toBeFalsy();
      const sc = result.structuredContent as Record<string, unknown>;
      expect(sc).toMatchObject({
        truncated: true,
        shown: 10,
        cap: 10,
        nextPageToken: 'tok_page2',
        requestedFields: RESULTS_FIELDS,
      });
      expect(sc.studies as unknown[]).toHaveLength(10);
      const notice =
        "Requested pageSize 200 is above this server's per-page cap of 10 for fields that name ResultsSection, a module or group under it, or a results field that repeats within a repeated group, so this page holds 10 studies. Pass nextPageToken to continue.";
      expect(sc.notice).toBe(notice);
      const text = textOf(result);
      expect(text).toContain(notice);
      for (const line of [
        '**truncated:** true',
        '**shown:** 10',
        '**cap:** 10',
        'nextPageToken: tok_page2',
        'Outcome Measures > Title: Outcome of study 10',
      ]) {
        expect(text).toContain(line);
      }
    });

    it('caps a fields list the field metadata could not check, and says so', async () => {
      mockService.classifyProjection.mockResolvedValue('unclassifiable');
      mockService.searchStudies.mockResolvedValue({
        studies: resultsPage(10),
        totalCount: 500,
        nextPageToken: 'tok_page2',
      });

      const result = await runToolContract(searchStudies, {
        fields: ['NCTId', 'BriefTitle'],
        pageSize: 50,
      });

      expect(mockService.searchStudies.mock.calls[0]![0]).toMatchObject({ pageSize: 10 });
      const sc = result.structuredContent as Record<string, unknown>;
      expect(sc).toMatchObject({ truncated: true, shown: 10, cap: 10 });
      const notice =
        "Requested pageSize 50 is above this server's per-page cap of 10 for fields it could not check for results groups (the field metadata could not be read), so this page holds 10 studies. Pass nextPageToken to continue.";
      expect(sc.notice).toBe(notice);
      expect(sc.notice).not.toContain('ResultsSection');
      expect(textOf(result)).toContain(notice);
    });

    it.each([5, 10])(
      'serves a results page under a server cap of %i with the server notice',
      async (maxPageSize) => {
        mockService.maxPageSize = maxPageSize;
        mockService.classifyProjection.mockResolvedValue('results');
        mockService.searchStudies.mockResolvedValue({
          studies: resultsPage(maxPageSize),
          totalCount: 500,
          nextPageToken: 'tok_page2',
        });

        const result = await runToolContract(searchStudies, {
          fields: RESULTS_FIELDS,
          pageSize: 200,
        });

        expect(mockService.searchStudies.mock.calls[0]![0]).toMatchObject({
          pageSize: maxPageSize,
        });
        const sc = result.structuredContent as Record<string, unknown>;
        expect(sc).toMatchObject({ truncated: true, shown: maxPageSize, cap: maxPageSize });
        expect(sc.notice).toBe(
          `Requested pageSize 200 is above this server's per-page cap of ${maxPageSize}, so this page holds ${maxPageSize} studies. Pass nextPageToken to continue.`,
        );
      },
    );

    it('keeps the server cap for leaves that earn no lower one', async () => {
      mockService.searchStudies.mockResolvedValue({
        studies: resultsPage(200),
        totalCount: 4321,
        nextPageToken: 'tok_page2',
      });

      const result = await runToolContract(searchStudies, {
        fields: ['NCTId', 'LeadSponsorName'],
        pageSize: 500,
      });

      expect(mockService.classifyProjection).toHaveBeenCalledTimes(1);
      expect(mockService.searchStudies.mock.calls[0]![0]).toMatchObject({ pageSize: 200 });
      expect(result.structuredContent).toMatchObject({ truncated: true, shown: 200, cap: 200 });
      expect((result.structuredContent as { notice: string }).notice).toBe(
        "Requested pageSize 500 is above this server's per-page cap of 200, so this page holds 200 studies. Pass nextPageToken to continue.",
      );
    });

    it('keeps the server cap for the compact default without classifying anything', async () => {
      mockService.searchStudies.mockResolvedValue({
        studies: resultsPage(200),
        totalCount: 4321,
        nextPageToken: 'tok_page2',
      });

      const result = await runToolContract(searchStudies, {
        advancedFilter: 'AREA[HasResults]true',
        pageSize: 500,
      });

      expect(mockService.classifyProjection).not.toHaveBeenCalled();
      expect(mockService.searchStudies.mock.calls[0]![0]).toMatchObject({ pageSize: 200 });
      expect(result.structuredContent).toMatchObject({ truncated: true, shown: 200, cap: 200 });
    });

    it('leaves a results page at or under 10 untouched', async () => {
      mockService.classifyProjection.mockResolvedValue('results');
      mockService.searchStudies.mockResolvedValue({
        studies: resultsPage(10),
        totalCount: 500,
        nextPageToken: 'tok_page2',
      });

      const result = await runToolContract(searchStudies, { fields: RESULTS_FIELDS, pageSize: 10 });

      expect(mockService.searchStudies.mock.calls[0]![0]).toMatchObject({ pageSize: 10 });
      const sc = result.structuredContent as Record<string, unknown>;
      expect(sc).not.toHaveProperty('truncated');
      expect(sc).not.toHaveProperty('cap');
      expect(sc).not.toHaveProperty('notice');
      expect(sc.nextPageToken).toBe('tok_page2');
    });

    it('walks every page at 10 studies and returns each study once', async () => {
      // A paging upstream: the token is the offset of the next page.
      const all = resultsPage(25);
      mockService.classifyProjection.mockResolvedValue('results');
      mockService.searchStudies.mockImplementation(
        async (params: { pageSize: number; pageToken?: string }) => {
          const start = params.pageToken ? Number(params.pageToken.slice('tok_'.length)) : 0;
          const next = start + params.pageSize;
          return {
            studies: all.slice(start, next),
            ...(params.pageToken ? {} : { totalCount: all.length }),
            ...(next < all.length ? { nextPageToken: `tok_${next}` } : {}),
          };
        },
      );

      const seen: string[] = [];
      const shownPerPage: unknown[] = [];
      let pageToken: string | undefined;
      do {
        const result = await runToolContract(searchStudies, {
          fields: RESULTS_FIELDS,
          pageSize: 200,
          ...(pageToken ? { pageToken } : {}),
        });
        const sc = result.structuredContent as {
          nextPageToken?: string;
          shown?: number;
          studies: ReturnType<typeof resultsStudy>[];
        };
        seen.push(...sc.studies.map((s) => s.protocolSection.identificationModule.nctId));
        shownPerPage.push(sc.shown);
        pageToken = sc.nextPageToken;
      } while (pageToken);

      expect(mockService.searchStudies.mock.calls.map(([params]) => params.pageSize)).toEqual([
        10, 10, 10,
      ]);
      expect(shownPerPage).toEqual([10, 10, undefined]);
      expect(seen).toEqual(all.map((s) => s.protocolSection.identificationModule.nctId));
      expect(new Set(seen).size).toBe(25);
    });
  });

  // A page whose fields name the protocol section holds at most 75 studies.
  // Which names reach it, and that results outranks it in a mixed list, is the
  // service's classification, tabled there.
  describe('protocol-page cap (#199)', () => {
    const protocolStudy = (n: number) => ({
      protocolSection: {
        identificationModule: {
          nctId: `NCT${String(n).padStart(8, '0')}`,
          briefTitle: `Protocol study ${n}`,
        },
        statusModule: { overallStatus: 'RECRUITING' },
      },
    });
    const protocolPage = (count: number) =>
      Array.from({ length: count }, (_, i) => protocolStudy(i + 1));
    const textOf = (result: Awaited<ReturnType<typeof runToolContract>>) =>
      (result.content as { text: string }[]).map((b) => b.text).join('\n');
    const PROTOCOL_FIELDS = ['ProtocolSection'];

    it.each([200, 1000])(
      'requests 75 studies under a server cap of %i and discloses the cut on both surfaces',
      async (maxPageSize) => {
        mockService.maxPageSize = maxPageSize;
        mockService.classifyProjection.mockResolvedValue('protocol');
        mockService.searchStudies.mockResolvedValue({
          studies: protocolPage(75),
          totalCount: 4321,
          nextPageToken: 'tok_page2',
        });

        const result = await runToolContract(searchStudies, {
          fields: PROTOCOL_FIELDS,
          pageSize: 500,
        });

        expect(mockService.classifyProjection.mock.calls[0]![0]).toEqual(PROTOCOL_FIELDS);
        expect(mockService.searchStudies.mock.calls[0]![0]).toMatchObject({
          fields: PROTOCOL_FIELDS,
          pageSize: 75,
        });
        expect(result.isError).toBeFalsy();
        const sc = result.structuredContent as Record<string, unknown>;
        expect(sc).toMatchObject({
          truncated: true,
          shown: 75,
          cap: 75,
          nextPageToken: 'tok_page2',
          requestedFields: PROTOCOL_FIELDS,
        });
        expect(sc.studies as unknown[]).toHaveLength(75);
        const notice =
          "Requested pageSize 500 is above this server's per-page cap of 75 for fields that name ProtocolSection, so this page holds 75 studies. Pass nextPageToken to continue.";
        expect(sc.notice).toBe(notice);
        const text = textOf(result);
        expect(text).toContain(notice);
        for (const line of [
          '**truncated:** true',
          '**shown:** 75',
          '**cap:** 75',
          'nextPageToken: tok_page2',
          '- **NCT00000075**: Protocol study 75 [RECRUITING]',
        ]) {
          expect(text).toContain(line);
        }
      },
    );

    it.each([50, 75])(
      'serves a protocol page under a server cap of %i with the server notice',
      async (maxPageSize) => {
        mockService.maxPageSize = maxPageSize;
        mockService.classifyProjection.mockResolvedValue('protocol');
        mockService.searchStudies.mockResolvedValue({
          studies: protocolPage(maxPageSize),
          totalCount: 4321,
          nextPageToken: 'tok_page2',
        });

        const result = await runToolContract(searchStudies, {
          fields: PROTOCOL_FIELDS,
          pageSize: 200,
        });

        expect(mockService.searchStudies.mock.calls[0]![0]).toMatchObject({
          pageSize: maxPageSize,
        });
        const sc = result.structuredContent as Record<string, unknown>;
        expect(sc).toMatchObject({ truncated: true, shown: maxPageSize, cap: maxPageSize });
        expect(sc.notice).toBe(
          `Requested pageSize 200 is above this server's per-page cap of ${maxPageSize}, so this page holds ${maxPageSize} studies. Pass nextPageToken to continue.`,
        );
      },
    );

    it('takes the results cap and notice for a list that also names ResultsSection', async () => {
      mockService.classifyProjection.mockResolvedValue('results');
      mockService.searchStudies.mockResolvedValue({
        studies: protocolPage(10),
        totalCount: 4321,
        nextPageToken: 'tok_page2',
      });

      const result = await runToolContract(searchStudies, {
        fields: ['ProtocolSection', 'ResultsSection'],
        pageSize: 200,
      });

      expect(mockService.searchStudies.mock.calls[0]![0]).toMatchObject({ pageSize: 10 });
      const sc = result.structuredContent as Record<string, unknown>;
      expect(sc).toMatchObject({ truncated: true, shown: 10, cap: 10 });
      expect(sc.notice).toBe(
        "Requested pageSize 200 is above this server's per-page cap of 10 for fields that name ResultsSection, a module or group under it, or a results field that repeats within a repeated group, so this page holds 10 studies. Pass nextPageToken to continue.",
      );
    });

    it('leaves a protocol page at or under 75 untouched', async () => {
      mockService.classifyProjection.mockResolvedValue('protocol');
      mockService.searchStudies.mockResolvedValue({
        studies: protocolPage(75),
        totalCount: 4321,
        nextPageToken: 'tok_page2',
      });

      const result = await runToolContract(searchStudies, {
        fields: PROTOCOL_FIELDS,
        pageSize: 75,
      });

      expect(mockService.searchStudies.mock.calls[0]![0]).toMatchObject({ pageSize: 75 });
      const sc = result.structuredContent as Record<string, unknown>;
      expect(sc).not.toHaveProperty('truncated');
      expect(sc).not.toHaveProperty('cap');
      expect(sc).not.toHaveProperty('notice');
      expect(sc.nextPageToken).toBe('tok_page2');
    });

    it('walks on from each page served, a page cut to 10 included, returning each study once', async () => {
      // A paging upstream: the token is the offset after the last study served,
      // whatever pageSize the next request carries.
      const all = protocolPage(160);
      mockService.classifyProjection
        .mockResolvedValueOnce('protocol')
        .mockResolvedValueOnce('protocol')
        // The field index could not be read on the third call.
        .mockResolvedValueOnce('unclassifiable');
      mockService.searchStudies.mockImplementation(
        async (params: { pageSize: number; pageToken?: string }) => {
          const start = params.pageToken ? Number(params.pageToken.slice('tok_'.length)) : 0;
          const next = start + params.pageSize;
          return {
            studies: all.slice(start, next),
            ...(params.pageToken ? {} : { totalCount: all.length }),
            ...(next < all.length ? { nextPageToken: `tok_${next}` } : {}),
          };
        },
      );

      const pages: string[][] = [];
      const shownPerPage: unknown[] = [];
      let pageToken: string | undefined;
      do {
        const result = await runToolContract(searchStudies, {
          fields: PROTOCOL_FIELDS,
          pageSize: 200,
          ...(pageToken ? { pageToken } : {}),
        });
        const sc = result.structuredContent as {
          nextPageToken?: string;
          shown?: number;
          studies: ReturnType<typeof protocolStudy>[];
        };
        pages.push(sc.studies.map((s) => s.protocolSection.identificationModule.nctId));
        shownPerPage.push(sc.shown);
        pageToken = sc.nextPageToken;
      } while (pageToken);

      const allIds = all.map((s) => s.protocolSection.identificationModule.nctId);
      expect(mockService.searchStudies.mock.calls.map(([params]) => params.pageSize)).toEqual([
        75, 75, 10,
      ]);
      expect(shownPerPage).toEqual([75, 75, undefined]);
      expect(pages[1]).toEqual(allIds.slice(75, 150));
      expect(pages.flat()).toEqual(allIds);
      expect(new Set(pages.flat()).size).toBe(160);
    });
  });

  // Leaf lists and the compact index take the server's cap, and a list naming a
  // module, a study site, or posted results takes a fixed 200. Which names do is
  // the service's classification, tabled there.
  describe('page caps by projection (#252)', () => {
    const page = (count: number) =>
      ids(count).map((nctId) => ({ protocolSection: { identificationModule: { nctId } } }));
    const GROUP =
      ' for fields that name a module or group, or a study-site, planned-outcome, reference, or posted-results field';
    const FULL =
      ' for a search whose query and filters leave no room in the request for the compact index’s field list';
    /** Run a search on a server whose own cap is `maxPageSize`; the mocked service serves a full page. */
    const search = async (
      input: Record<string, unknown>,
      maxPageSize: number,
      answer: Record<string, unknown> = {},
    ) => {
      mockService.maxPageSize = maxPageSize;
      mockService.searchStudies.mockImplementation(
        async ({ fullRecordPageSize, pageSize }: Record<string, number | undefined>) => ({
          studies: page(
            Math.min(
              pageSize!,
              answer.fullRecords ? fullRecordPageSize! : Number.POSITIVE_INFINITY,
            ),
          ),
          totalCount: 4321,
          nextPageToken: 'tok_page2',
          ...answer,
        }),
      );
      const result = await runToolContract(searchStudies, input);
      expect(result.isError).toBeFalsy();
      const sc = result.structuredContent as Record<string, unknown> & { studies: unknown[] };
      return {
        sc,
        sent: mockService.searchStudies.mock.calls[0]![0] as Record<string, unknown>,
        seen: readMarkdown(
          (result.content as { text: string }[]).map((block) => block.text).join('\n'),
        ),
      };
    };

    it.each([
      { name: 'the compact index', fields: undefined },
      { name: 'a leaf list', fields: ['NCTId', 'LeadSponsorName'] },
    ])('serves 1,000 studies of $name with nothing to disclose', async ({ fields }) => {
      const { sc, sent } = await search({ query: 'x', pageSize: 1000, fields }, 1000);

      expect(sent.pageSize).toBe(1000);
      expect(sc.studies).toHaveLength(1000);
      for (const key of ['truncated', 'shown', 'cap', 'notice']) expect(sc).not.toHaveProperty(key);
      expect(sc.nextPageToken).toBe('tok_page2');
    });

    it.each([
      { maxPageSize: 1000, cap: 200, qualifier: GROUP },
      { maxPageSize: 201, cap: 200, qualifier: GROUP },
      { maxPageSize: 200, cap: 200, qualifier: '' },
      { maxPageSize: 50, cap: 50, qualifier: '' },
    ])(
      'serves a module, site, or results leaf at $cap under a server cap of $maxPageSize',
      async ({ maxPageSize, cap, qualifier }) => {
        mockService.classifyProjection.mockResolvedValue('group');
        const { sc, seen, sent } = await search(
          { query: 'x', pageSize: 1000, fields: ['NCTId', 'LocationCity'] },
          maxPageSize,
        );

        expect(sent.pageSize).toBe(cap);
        expect(sc).toMatchObject({ truncated: true, shown: cap, cap });
        const notice = `Requested pageSize 1000 is above this server's per-page cap of ${cap}${qualifier}, so this page holds ${cap} studies. Pass nextPageToken to continue.`;
        expect(sc.notice).toBe(notice);
        expect(seen).toContain(notice);
      },
    );

    it.each([
      { maxPageSize: 1000, cap: 200, qualifier: FULL },
      { maxPageSize: 200, cap: 200, qualifier: '' },
      { maxPageSize: 50, cap: 50, qualifier: '' },
    ])(
      'discloses $cap for a compact page with no room for its field list, under a server cap of $maxPageSize',
      async ({ maxPageSize, cap, qualifier }) => {
        const { sc, seen, sent } = await search({ query: 'x', pageSize: 5000 }, maxPageSize, {
          fullRecords: true,
        });

        expect(sent).toMatchObject({ pageSize: maxPageSize, fullRecordPageSize: cap });
        expect(sc).toMatchObject({ truncated: true, shown: cap, cap });
        const notice = `Requested pageSize 5000 is above this server's per-page cap of ${cap}${qualifier}, so this page holds ${cap} studies. Pass nextPageToken to continue.`;
        expect(sc.notice).toBe(notice);
        expect(seen).toContain(notice);
        expect(sc).not.toHaveProperty('fullRecords');
        expect(sc).not.toHaveProperty('requestedFields');
      },
    );

    it('has nothing to disclose on such a page at or under its cap', async () => {
      const { sc } = await search({ query: 'x', pageSize: 200 }, 1000, { fullRecords: true });
      for (const key of ['truncated', 'shown', 'cap', 'notice']) expect(sc).not.toHaveProperty(key);
    });

    const COMPACT = [
      'NCTId',
      'BriefTitle',
      'OverallStatus',
      'HasResults',
      'StartDate',
      'PrimaryCompletionDate',
      'Phase',
      'EnrollmentCount',
      'LeadSponsorName',
      'Condition',
      'LocationFacility',
      'LocationCity',
      'LocationState',
      'LocationCountry',
      'LocationStatus',
    ];

    it.each([
      { name: 'on its own', input: {}, fields: COMPACT },
      {
        name: 'under a geoFilter',
        input: { geoFilter: 'distance(47.6062,-122.3321,50mi)' },
        fields: [...COMPACT, 'LocationGeoPoint'],
      },
    ])('asks for the leaves the compact index reads, $name', async ({ input, fields }) => {
      const { sc, sent } = await search({ query: 'x', ...input }, 1000);

      expect(sent).toMatchObject({
        addSiteGeoPoint: false,
        fields,
        fixedFields: true,
        fullRecordPageSize: 200,
      });
      expect(mockService.classifyProjection).not.toHaveBeenCalled();
      expect(sc).not.toHaveProperty('requestedFields');
    });

    it('sends a caller’s list to be checked, never as one it can go without', async () => {
      const { sent } = await search({ query: 'x', fields: ['NCTId'] }, 1000);
      expect(sent.fields).toEqual(['NCTId']);
      expect(sent).not.toHaveProperty('fixedFields');
      expect(sent).not.toHaveProperty('fullRecordPageSize');
    });
  });

  /**
   * Which study each record is comes from the service (`identities`), read off
   * leaves the caller may not have named; the accounting is the handler's. The
   * calls are the issue's, answered as ClinicalTrials.gov answered them on
   * 2026-12-22. input-normalization.test.ts runs them through the real service.
   */
  describe('every queried ID accounted for (#247)', () => {
    const PAIN = { nctId: 'NCT00080912', aliases: ['NCT00797173'] };
    const TWICE = { nctId: 'NCT00359619', aliases: ['NCT00359502', 'NCT00359528'] };
    const STEP = { nctId: 'NCT03548935', aliases: [] };
    const EXCLUDED =
      'An ID in unmatchedNctIds may be registered and excluded by the other search criteria. Send it in nctIds alone to check.';
    const UNCHECKED =
      'The request had no room for the two ID fields that show which nctIds each study answers to, so this search names no unmatched or previous ID. Name fewer fields, or shorten the query or filter text, to make room.';

    type Identity = { aliases: string[]; nctId: string };
    const record = ({ nctId }: Identity) => ({
      protocolSection: { identificationModule: { nctId, briefTitle: `Title of ${nctId}` } },
    });
    const search = async (
      input: Record<string, unknown>,
      identities: Identity[],
      answer: Record<string, unknown> = {},
    ) => {
      mockService.searchStudies.mockResolvedValue({
        studies: identities.map(record),
        totalCount: identities.length,
        identities,
        ...answer,
      });
      const result = await runToolContract(searchStudies, input);
      expect(result.isError).toBeFalsy();
      const text = (result.content as { text: string }[]).map((block) => block.text).join('\n');
      const sc = result.structuredContent as Record<string, unknown> & {
        notice?: string;
        studies: Record<string, unknown>[];
        unmatchedNctIds?: string[];
      };
      expect(sc).not.toHaveProperty('identities');
      return { lines: text.split('\n'), sc, seen: readMarkdown(text) };
    };

    it('asks the service which study each record is under nctIds, and only there', async () => {
      await search({ nctIds: 'NCT00797173' }, [PAIN]);
      await search({ query: 'pain' }, [PAIN]);
      expect(mockService.searchStudies.mock.calls.map(([p]) => p.identifyStudies)).toEqual([
        true,
        false,
      ]);
    });

    it('names an ID no study answers to, on both surfaces', async () => {
      const { lines, sc } = await search(
        { nctIds: ['NCT03548935', 'NCT99999999', 'NCT00000102'] },
        [{ nctId: 'NCT00000102', aliases: [] }, STEP],
      );

      expect(sc.unmatchedNctIds).toEqual(['NCT99999999']);
      expect(lines).toContain(
        'Unmatched: 1 queried NCT ID matches no study in this search: NCT99999999',
      );
      expect(sc).not.toHaveProperty('notice');
      expect(sc.studies[0]).toEqual({
        nctId: 'NCT00000102',
        briefTitle: 'Title of NCT00000102',
      });
    });

    it('lists several in the order they were queried', async () => {
      const { lines, sc } = await search(
        { nctIds: ['NCT99999999', 'NCT03548935', 'NCT88888888'] },
        [STEP],
      );
      expect(sc.unmatchedNctIds).toEqual(['NCT99999999', 'NCT88888888']);
      expect(lines).toContain(
        'Unmatched: 2 queried NCT IDs match no study in this search: NCT99999999, NCT88888888',
      );
    });

    it.each([
      { name: 'the compact index', fields: undefined },
      { name: 'requested fields', fields: ['BriefTitle'] },
    ])('links a previous ID to its study in $name', async ({ fields }) => {
      const { lines, sc } = await search({ nctIds: ['NCT00797173'], fields }, [PAIN]);

      expect(sc.studies).toEqual([
        {
          ...(fields ? record(PAIN) : { nctId: PAIN.nctId, briefTitle: 'Title of NCT00080912' }),
          requestedAliases: ['NCT00797173'],
          canonicalNctId: 'NCT00080912',
        },
      ]);
      expect(lines).toContain('- **NCT00080912** (requested as NCT00797173): Title of NCT00080912');
      expect(lines.join('\n').match(/NCT00797173/g)).toHaveLength(2); // the link and searchCriteria
      expect(sc).not.toHaveProperty('unmatchedNctIds');
      expect(sc).not.toHaveProperty('notice');
    });

    it('leads with the canonical ID when the record itself carries none', async () => {
      const { lines, sc } = await search(
        { nctIds: 'NCT00797173', fields: ['HasResults'] },
        [PAIN],
        {
          studies: [{ hasResults: true }],
        },
      );
      expect(sc.studies).toEqual([
        { hasResults: true, requestedAliases: ['NCT00797173'], canonicalNctId: 'NCT00080912' },
      ]);
      expect(lines).toContain('- **NCT00080912** (requested as NCT00797173)');
      expect(lines.join('\n')).not.toMatch(/Requested Aliases|Canonical N/i);
    });

    it.each([
      {
        name: 'a previous ID beside its own study’s',
        nctIds: ['NCT00797173', 'NCT00080912'],
        identities: [PAIN],
        aliases: [['NCT00797173']],
      },
      {
        name: 'two previous IDs of one study',
        nctIds: ['NCT00359528', 'NCT00359502'],
        identities: [TWICE],
        aliases: [['NCT00359528', 'NCT00359502']],
      },
      {
        name: 'one of a study’s two previous IDs, beside a study with none',
        nctIds: ['NCT03548935', 'NCT00359502'],
        identities: [TWICE, STEP],
        aliases: [['NCT00359502'], undefined],
      },
    ])('leaves nothing unmatched for $name', async ({ nctIds, identities, aliases }) => {
      const { sc } = await search({ nctIds }, identities);
      expect(sc.studies.map((study) => study.requestedAliases)).toEqual(aliases);
      expect(sc.studies.map((study) => study.canonicalNctId)).toEqual(
        identities.map(({ nctId }, i) => (aliases[i] ? nctId : undefined)),
      );
      expect(sc).not.toHaveProperty('unmatchedNctIds');
      expect(sc).not.toHaveProperty('notice');
    });

    it('says an unmatched ID may be excluded by the other criteria', async () => {
      const { sc, seen } = await search(
        { nctIds: ['NCT03548935', 'NCT00797173'], conditionQuery: 'obesity' },
        [STEP],
      );
      expect(sc.unmatchedNctIds).toEqual(['NCT00797173']);
      expect(sc.notice).toBe(EXCLUDED);
      expect(seen).toContain(EXCLUDED);
    });

    it.each([
      ['no other criteria', {}, 'matched no study, as a current ID or a previous one'],
      ['other criteria', { statusFilter: 'RECRUITING' }, 'may have excluded them'],
    ])(
      'names every ID when nothing matched, beside the no-match notice, with %s',
      async (_name, other, said) => {
        const { lines, sc } = await search(
          { nctIds: ['NCT99999999', 'NCT88888888'], ...other },
          [],
        );
        expect(sc.unmatchedNctIds).toEqual(['NCT99999999', 'NCT88888888']);
        expect(lines).toContain('No studies matched the search criteria.');
        expect(sc.notice).toContain(said);
        expect(sc.notice).not.toContain(EXCLUDED);
      },
    );

    it('proves an empty first page unmatched whatever the request had room for', async () => {
      const { sc } = await search({ nctIds: ['NCT99999999'] }, [], { identities: 'no_room' });
      expect(sc.unmatchedNctIds).toEqual(['NCT99999999']);
      expect(sc.notice).not.toContain(UNCHECKED);
    });

    const SIX = [
      'NCT00797173',
      'NCT99999999',
      'NCT00080912',
      'NCT00359502',
      'NCT00359528',
      'NCT03548935',
    ];

    it('claims nothing on a page with more to come, and names the page size that settles it', async () => {
      const { sc, seen } = await search({ nctIds: SIX, pageSize: 2 }, [PAIN, TWICE], {
        totalCount: 3,
        nextPageToken: 'tok_page2',
      });
      const notice =
        'This page holds 2 of the 3 studies the 6 queried nctIds match, so some of the IDs match no study or share one, and it does not settle which. Set pageSize to 3, or send a shorter nctIds list, to settle every ID on one page.';
      expect(sc.notice).toBe(notice);
      expect(seen).toContain(notice);
      expect(sc).not.toHaveProperty('unmatchedNctIds');
      expect(seen).not.toContain('Unmatched:');
      expect(sc.studies[1]).toMatchObject({ requestedAliases: ['NCT00359502', 'NCT00359528'] });
    });

    it('settles it at that page size, cursor or not', async () => {
      const { sc } = await search({ nctIds: SIX, pageSize: 3 }, [PAIN, TWICE, STEP], {
        nextPageToken: 'tok_empty',
      });
      expect(sc.unmatchedNctIds).toEqual(['NCT99999999']);
      expect(sc).not.toHaveProperty('notice');
    });

    it('names the ID count when the total was not computed', async () => {
      const { sc } = await search({ nctIds: SIX, pageSize: 2, countTotal: false }, [PAIN, TWICE], {
        totalCount: undefined,
        nextPageToken: 'tok_page2',
      });
      expect(sc.notice).toBe(
        'This page holds 2 of the studies the 6 queried nctIds match, and how many match was not computed, so it does not settle which IDs match no study. Set pageSize to 6, or send a shorter nctIds list, to settle every ID on one page.',
      );
      expect(sc).not.toHaveProperty('unmatchedNctIds');
    });

    it('advises a shorter list alone when no page can hold every match', async () => {
      mockService.classifyProjection.mockResolvedValue('results');
      const { sc } = await search(
        { nctIds: ids(30), fields: ['ResultsSection'], pageSize: 10 },
        ids(10).map((nctId) => ({ nctId, aliases: [] })),
        { totalCount: 29, nextPageToken: 'tok_page2' },
      );
      expect(sc.notice).toBe(
        'This page holds 10 of the 29 studies the 30 queried nctIds match, so some of the IDs match no study or share one, and it does not settle which. Send a shorter nctIds list to settle every ID on one page.',
      );
    });

    it('says nothing when every ID has a study of its own, or is already on the page', async () => {
      const partial = await search(
        { nctIds: ['NCT03548935', 'NCT00797173'], pageSize: 1 },
        [STEP],
        {
          totalCount: 2,
          nextPageToken: 'tok_page2',
        },
      );
      const uncounted = await search(
        { nctIds: ['NCT00797173', 'NCT00080912'], pageSize: 1, countTotal: false },
        [PAIN],
        { totalCount: undefined, nextPageToken: 'tok_page2' },
      );
      for (const { sc } of [partial, uncounted]) {
        expect(sc).not.toHaveProperty('unmatchedNctIds');
        expect(sc).not.toHaveProperty('notice');
      }
    });

    it.each([
      ['a last page', {}],
      ['a middle page', { nextPageToken: 'tok_page3' }],
      ['a page with no room for the ID leaves', { identities: 'no_room' }],
    ])('says nothing about the rest of the list on %s of a walk', async (_name, answer) => {
      const { sc } = await search({ nctIds: SIX, pageSize: 1, pageToken: 'tok_page2' }, [PAIN], {
        totalCount: undefined,
        ...answer,
      });
      expect(sc).not.toHaveProperty('unmatchedNctIds');
      expect(sc).not.toHaveProperty('notice');
      expect(sc.studies[0]?.requestedAliases).toEqual(
        'identities' in answer ? undefined : ['NCT00797173'],
      );
    });

    it('says the IDs were not checked when the request had no room for the ID leaves', async () => {
      const { sc, seen } = await search(
        { nctIds: SIX, fields: ['BriefTitle'] },
        [PAIN, TWICE, STEP],
        { identities: 'no_room' },
      );
      expect(sc.notice).toBe(UNCHECKED);
      expect(seen).toContain(UNCHECKED);
      expect(sc).not.toHaveProperty('unmatchedNctIds');
      expect(sc.studies[0]).not.toHaveProperty('requestedAliases');
    });

    it('never lists a deferred ID as unmatched', async () => {
      const { sc } = await search(
        { nctIds: ['NCT03548935', 'NCT99999999', 'NCT88888888'] },
        [STEP],
        {
          deferredIds: ['NCT88888888'],
        },
      );
      expect(sc.unmatchedNctIds).toEqual(['NCT99999999']);
      expect(sc.deferredNctIds).toEqual(['NCT88888888']);
    });

    // ClinicalTrials.gov ignores filter.ids beside query text it looks up by ID (2026-12-22).
    it('claims nothing about IDs the registry was never asked for', async () => {
      const { sc } = await search({ query: 'NCT00000102', nctIds: ['NCT03548935'] }, [
        { nctId: 'NCT00000102', aliases: [] },
      ]);
      expect(sc).not.toHaveProperty('unmatchedNctIds');
      expect(sc.notice).toMatch(/^query holds only NCT IDs.*pass the IDs in nctIds\.$/);
    });

    it('comes after the page-cap sentences and before the radius cap', async () => {
      mockService.maxPageSize = 2;
      const { sc } = await search(
        { nctIds: SIX, pageSize: 5, geoFilter: 'distance(47.6,-122.9,20000mi)' },
        [PAIN, TWICE],
        { totalCount: 3, nextPageToken: 'tok_page2' },
      );
      expect(sc.notice).toMatch(
        /^Requested pageSize 5 is above .*Pass nextPageToken to continue\. This page holds 2 of the 3 studies .*Send a shorter nctIds list to settle every ID on one page\. The geoFilter radius is past 12,451 mi.*coordinates\.$/,
      );
    });

    it('changes nothing on a call without nctIds', async () => {
      const { sc } = await search({ query: 'pain' }, [PAIN], { identities: undefined });
      expect(sc.studies).toEqual([{ nctId: 'NCT00080912', briefTitle: 'Title of NCT00080912' }]);
      expect(sc).not.toHaveProperty('unmatchedNctIds');
      expect(sc).not.toHaveProperty('notice');
    });

    it('describes both on the input and the output', () => {
      const input = searchStudies.input!.shape as Record<string, { description?: string }>;
      const output = searchStudies.output!.shape as Record<string, { description?: string }>;
      expect(input.nctIds?.description).toContain('unmatchedNctIds');
      expect(input.nctIds?.description).toContain('about 545');
      expect(output.studies?.description).toContain('requestedAliases');
      expect(output.studies?.description).toContain('canonicalNctId');
      expect(output.unmatchedNctIds?.description).toContain('its absence is not proof');
    });
  });

  /**
   * The service reads which nctIds entry a filter.ids refusal blames; this is
   * the wiring: the refusal reaches the caller as ids_not_found naming that ID
   * alone, in data.invalid, while a body naming no item still lists every ID
   * sent. Run against the real service, with the live API's 400 bodies (#207).
   */
  describe('#207 an nctIds refusal names the refused ID', () => {
    const refusedWith = async (body: string) => {
      const { ClinicalTrialsService } = await vi.importActual<
        typeof import('@/services/clinical-trials/clinical-trials-service.js')
      >('@/services/clinical-trials/clinical-trials-service.js');
      const sent: string[] = [];
      vi.stubGlobal('fetch', (url: string | URL) => {
        sent.push(new URL(String(url)).searchParams.get('filter.ids') ?? '');
        return Promise.resolve(
          new Response(body, { status: 400, headers: { 'content-type': 'text/plain' } }),
        );
      });
      try {
        mockGetService.mockReturnValue(
          new ClinicalTrialsService(
            { apiBaseUrl: 'https://test.api/v2', requestTimeoutMs: 30_000, maxPageSize: 100 },
            { validateFieldsLocally: false },
          ) as never,
        );
        const result = await runToolContract(searchStudies, {
          nctIds: ['NCT03548935', 'NCT00000000'],
        });
        const { error } = result.structuredContent as {
          error: { code: number; data: Record<string, unknown>; message: string };
        };
        return { result, error, sent, text: (result.content as { text: string }[])[0]!.text };
      } finally {
        vi.unstubAllGlobals();
      }
    };

    it('fails ids_not_found naming only the ID the body names, in data.invalid', async () => {
      const { result, error, sent, text } = await refusedWith(
        'Item 2 in parameter `filter.ids` has incorrect format',
      );

      expect(sent).toEqual(['NCT03548935|NCT00000000']);
      expect(result.isError).toBe(true);
      expect(error.code).toBe(JsonRpcErrorCode.NotFound);
      expect(error.message).toBe(
        'Study NCT00000000 not found. Verify the NCT ID exists on ClinicalTrials.gov.',
      );
      expect(error.data).toMatchObject({ reason: 'ids_not_found', invalid: ['NCT00000000'] });
      expect(text).toContain('Study NCT00000000 not found.');
      expect(text).not.toContain('NCT03548935');
    });

    it('fails ids_not_found listing every sent ID, with no invalid, when the body names no item', async () => {
      const { error } = await refusedWith('filter.ids has incorrect format for value XYZ');

      expect(error.message).toBe(
        'Study ID(s) not found or rejected by API: NCT03548935, NCT00000000. Verify the NCT IDs exist on ClinicalTrials.gov.',
      );
      expect(error.data).toMatchObject({ reason: 'ids_not_found' });
      expect(error.data).not.toHaveProperty('invalid');
    });
  });

  // An ID-targeted lookup that matches nothing is its own kind of empty: the
  // constraint is a list of identifiers, and broadening guidance aimed at
  // queries and filters says nothing about it.
  describe('ID-aware empty-result notice (#130)', () => {
    const emptyPage = () => mockService.searchStudies.mockResolvedValue({ studies: [] });

    const noticeFor = async (input: Record<string, unknown>) => {
      const ctx = createMockContext({ errors: searchStudies.errors });
      await searchStudies.handler(searchStudies.input!.parse(input), ctx);
      return getEnrichment(ctx).notice as string | undefined;
    };

    it('names the IDs when an ID-only lookup matches nothing', async () => {
      emptyPage();
      const notice = await noticeFor({ nctIds: ['NCT00000001'], fields: ['NCTId'] });

      expect(notice).toBeDefined();
      expect(notice).toContain('NCT ID');
      // A well-formed but unregistered ID is answered 200-with-nothing. A
      // previous ID would have matched its study, so no other tool resolves
      // one this lookup missed (#247).
      expect(notice).toContain('as a current ID or a previous one');
      expect(notice).toContain('clinicaltrials_get_study_record');
      expect(notice).not.toContain('clinicaltrials_get_study_results');
      // Nothing to broaden — no query or filter was in play.
      expect(notice).not.toContain('broaden');
    });

    it('adds an ID clause without displacing the filter guidance', async () => {
      emptyPage();
      const notice = await noticeFor({
        nctIds: ['NCT03722472'],
        statusFilter: 'RECRUITING',
        fields: ['NCTId', 'OverallStatus'],
      });

      expect(notice).toBeDefined();
      // The pre-existing advice is still correct on its own axis.
      expect(notice).toContain('Try removing or broadening filters.');
      expect(notice).toContain(
        'Remove statusFilter to include studies in all statuses (completed, terminated, etc.).',
      );
      // And the IDs are now part of the picture.
      expect(notice).toContain('nctIds');
      expect(notice).toContain('Drop the other filters');
    });

    it('claims nothing about whether a combined-lookup ID exists', async () => {
      emptyPage();
      const notice = await noticeFor({ nctIds: ['NCT03722472'], conditionQuery: 'diabetes' });

      // Settling that needs an extra upstream call this handler does not make.
      expect(notice).toContain('may not exist');
      expect(notice).toContain('may have excluded them');
    });

    it('stays silent when at least one ID resolves (partial match)', async () => {
      mockService.searchStudies.mockResolvedValue({
        studies: [{ protocolSection: { identificationModule: { nctId: 'NCT03722472' } } }],
        totalCount: 1,
      });
      const ctx = createMockContext({ errors: searchStudies.errors });
      const result = await searchStudies.handler(
        searchStudies.input!.parse({
          nctIds: ['NCT03722472', 'NCT00000001'],
          fields: ['NCTId'],
        }),
        ctx,
      );

      // A page with results is not an empty result, however many IDs missed.
      expect(result.studies).toHaveLength(1);
      expect(getEnrichment(ctx).notice).toBeUndefined();
    });

    it('stays silent on an exhausted continuation page carrying nctIds', async () => {
      emptyPage();
      const notice = await noticeFor({
        nctIds: ['NCT03722472', 'NCT06323538'],
        fields: ['NCTId'],
        pageSize: 1,
        pageToken: 'tok_page3',
      });

      // The IDs already matched on an earlier page — finished pagination, not
      // an unmatched lookup.
      expect(notice).toBeUndefined();
    });
  });

  // An empty continuation page is pagination finishing, not a search failing.
  // Upstream gives nothing to tell them apart — an exhausted page carries
  // neither totalCount nor nextPageToken — so the call's own input is the only
  // signal, and both channels have to carry the distinction.
  // The wiring both tools share is tested in get-study-count.tool.test.ts.
  describe('text ClinicalTrials.gov looks up by ID (#250)', () => {
    it.each([
      ['another query', { conditionQuery: 'melanoma' }],
      ['advancedFilter', { advancedFilter: 'AREA[Phase]PHASE2' }],
      ['phaseFilter', { phaseFilter: 'PHASE2' }],
      ['geoFilter', { geoFilter: 'distance(47.6,-122.9,50mi)' }],
      ['nctIds', { nctIds: 'NCT03722472' }],
    ])('points at nctIds when %s was ignored', async (_name, other) => {
      mockService.searchStudies.mockResolvedValue({
        studies: [{ protocolSection: {} }],
        totalCount: 1,
      });
      const ctx = createMockContext({ errors: searchStudies.errors });
      await searchStudies.handler(
        searchStudies.input!.parse({ titleQuery: 'nct00000102, NCT00000104', ...other }),
        ctx,
      );
      expect(getEnrichment(ctx).notice).toBe(
        'titleQuery holds only NCT IDs, which ClinicalTrials.gov looks up by ID, ignoring every other filter in the call. To apply the filters as well, pass the IDs in nctIds.',
      );
    });

    it('puts the sentences in order, the radius cap last', async () => {
      mockService.searchStudies.mockResolvedValue({
        studies: [{ protocolSection: {} }],
        totalCount: 1,
      });
      const ctx = createMockContext({ errors: searchStudies.errors });
      await searchStudies.handler(
        searchStudies.input!.parse({
          query: 'NCT00000102',
          locationQuery: 'Montréal',
          geoFilter: 'distance(47.6,-122.9,20000mi)',
        }),
        ctx,
      );
      expect(getEnrichment(ctx).notice).toMatch(
        /^query holds only NCT IDs.*"Montréal", not "Montreal", in locationQuery\..*is past 12,451 mi.*coordinates\.$/,
      );
    });
  });

  describe('exhausted continuation pages (#122)', () => {
    const renderText = (result: Parameters<NonNullable<typeof searchStudies.format>>[0]) =>
      (searchStudies.format!(result)[0] as { text: string }).text;

    it('flags an empty continuation page on both channels', async () => {
      mockService.searchStudies.mockResolvedValue({ studies: [], totalCount: undefined });
      const ctx = createMockContext({ errors: searchStudies.errors });
      const result = await searchStudies.handler(
        searchStudies.input!.parse({
          nctIds: ['NCT03722472', 'NCT06323538'],
          fields: ['NCTId'],
          pageSize: 1,
          pageToken: 'tok_page3',
        }),
        ctx,
      );

      expect(result.pageExhausted).toBe(true);
      const text = renderText(result);
      expect(text).not.toContain('No studies matched the search criteria.');
      expect(text).toMatch(/past the end/i);
    });

    it('offers no broaden-the-search guidance on an exhausted continuation', async () => {
      // The cohort already succeeded on earlier pages — telling the caller to
      // widen the query misreads finished pagination as a failed search.
      mockService.searchStudies.mockResolvedValue({ studies: [] });
      const ctx = createMockContext({ errors: searchStudies.errors });
      await searchStudies.handler(
        searchStudies.input!.parse({
          conditionQuery: 'diabetes',
          statusFilter: 'RECRUITING',
          pageToken: 'tok_page4',
        }),
        ctx,
      );

      expect(getEnrichment(ctx).notice).toBeUndefined();
    });

    it('leaves the empty first-page cohort exactly as it was', async () => {
      mockService.searchStudies.mockResolvedValue({ studies: [], totalCount: 0 });
      const ctx = createMockContext({ errors: searchStudies.errors });
      const result = await searchStudies.handler(
        searchStudies.input!.parse({ conditionQuery: 'rare disease', statusFilter: 'RECRUITING' }),
        ctx,
      );

      expect(result.pageExhausted).toBeUndefined();
      expect(Object.hasOwn(result, 'pageExhausted')).toBe(false);
      expect(renderText(result)).toContain('No studies matched the search criteria.');
      expect(getEnrichment(ctx).notice).toContain('broaden');
    });

    it('leaves a continuation page that still carries studies unflagged', async () => {
      mockService.searchStudies.mockResolvedValue({
        studies: [{ protocolSection: { identificationModule: { nctId: 'NCT03722472' } } }],
        nextPageToken: 'tok_page4',
      });
      const ctx = createMockContext({ errors: searchStudies.errors });
      const result = await searchStudies.handler(
        searchStudies.input!.parse({ query: 'diabetes', pageSize: 1, pageToken: 'tok_page3' }),
        ctx,
      );

      expect(result.pageExhausted).toBeUndefined();
      expect(renderText(result).split('\n')[0]).toBe('Found 1 study');
    });

    it('renders the exhaustion line from the output field alone (content[] parity)', () => {
      const text = renderText({ studies: [], pageExhausted: true });
      expect(text).not.toContain('No studies matched');
      expect(text).toMatch(/past the end/i);
      expect(text).toMatch(/no further pages/i);
    });
  });

  // The service classifies both upstream cursor rejections; the tool owns the
  // contract that turns `data.reason` into a recovery hint on both channels.
  describe('rejected pageToken (#148)', () => {
    it('declares page_token_invalid as a non-retryable service-thrown validation error', () => {
      const entry = searchStudies.errors?.find((e) => e.reason === 'page_token_invalid');
      expect(entry).toMatchObject({
        code: JsonRpcErrorCode.ValidationError,
        thrownBy: 'service',
      });
      expect(entry).not.toHaveProperty('retryable', true);
      expect(entry?.recovery).toMatch(/without pageToken/);
      expect(entry?.recovery).toMatch(/nextPageToken/);
    });

    it('ties a token to the sort it was issued under, in the contract and the input (#246)', () => {
      const entry = searchStudies.errors?.find((e) => e.reason === 'page_token_invalid');
      expect(entry?.when).toContain('or sent with a sort other than the one it was issued under');
      const { description } = searchStudies.input!.shape.pageToken;
      expect(description).toContain('with the same query, filters, and sort');
      expect(description).toContain(
        'a different sort with the same number of keys returns a normal page from the wrong place, which the server cannot detect',
      );
    });

    it.each([
      ['malformed', 'ClinicalTrials.gov rejected pageToken as malformed.'],
      [
        'unresumable',
        'ClinicalTrials.gov cannot resume pagination from this pageToken: it was issued before a data refresh, or it was altered after it was issued.',
      ],
    ])('carries the %s message and the declared hint on both channels', async (_, message) => {
      mockService.searchStudies.mockRejectedValue(
        validationError(message, { reason: 'page_token_invalid' }),
      );

      const result = await runToolContract(searchStudies, {
        conditionQuery: 'ALS',
        pageToken: 'invalidtoken',
      });
      const hint = searchStudies.errors?.find((e) => e.reason === 'page_token_invalid')?.recovery;
      const error = (
        result.structuredContent as {
          error: { code: number; message: string; data: Record<string, unknown> };
        }
      ).error;
      const text = (result.content as { text: string }[])[0]!.text;

      expect(result.isError).toBe(true);
      expect(error.code).toBe(JsonRpcErrorCode.ValidationError);
      expect(error.message).toBe(message);
      expect(error.data).toMatchObject({ reason: 'page_token_invalid', recovery: { hint } });
      expect(text).toContain(message);
      expect(text).toContain(`Recovery: ${hint}`);
    });
  });

  describe('blank supplied values (#99)', () => {
    const QUERY_PARAMS = [
      'query',
      'conditionQuery',
      'interventionQuery',
      'locationQuery',
      'sponsorQuery',
      'titleQuery',
      'outcomeQuery',
    ] as const;

    /** Assert a handler call fails with the shared blank_value contract for `param`. */
    const expectBlankValue = (call: unknown, param: string) =>
      expect(call).rejects.toMatchObject({
        code: JsonRpcErrorCode.ValidationError,
        data: { reason: 'blank_value', param },
      });

    beforeEach(() => {
      mockService.searchStudies.mockResolvedValue({ studies: [], totalCount: 0 });
    });

    // Form-driven clients send '' for a field left empty (#233).
    it.each([
      ...QUERY_PARAMS,
      'advancedFilter',
      'geoFilter',
      'sort',
      'pageToken',
      'statusFilter',
      'phaseFilter',
      'fields',
    ])('reads an empty %s as omitted beside the filter that was set', async (param) => {
      const other = param === 'conditionQuery' ? 'titleQuery' : 'conditionQuery';
      const ctx = createMockContext({ errors: searchStudies.errors });
      const omittedCtx = createMockContext({ errors: searchStudies.errors });
      const result = await searchStudies.handler(
        searchStudies.input!.parse({ [other]: 'obesity', [param]: '' }),
        ctx,
      );
      const omitted = await searchStudies.handler(
        searchStudies.input!.parse({ [other]: 'obesity' }),
        omittedCtx,
      );

      const [blankCall, omittedCall] = mockService.searchStudies.mock.calls;
      expect(blankCall![0]).toEqual(omittedCall![0]);
      expect(Object.values(blankCall![0])).toContain('obesity');
      expect(result).toEqual(omitted);
      expect(getEnrichment(ctx)).toEqual(getEnrichment(omittedCtx));
      expect(getEnrichment(ctx).searchCriteria).toEqual({
        [other]: 'obesity',
        sentinelFilterActive: true,
      });
    });

    it.each(QUERY_PARAMS)('rejects a whitespace-only %s', (param) => {
      const ctx = createMockContext({ errors: searchStudies.errors });
      return expectBlankValue(
        searchStudies.handler(searchStudies.input!.parse({ [param]: '   ' }), ctx),
        param,
      );
    });

    // Four strings whose consumers guard on plain truthiness: ' ' is truthy and
    // would be forwarded upstream, splicing a blank term into a joined boolean
    // expression for advancedFilter and sending a malformed value for
    // geoFilter and sort. A ' ' pageToken 400s upstream as a malformed token
    // (page_token_invalid) instead of naming the blank value (#122).
    const CONSTRAINT_PARAMS = ['advancedFilter', 'geoFilter', 'sort', 'pageToken'] as const;

    it.each(CONSTRAINT_PARAMS)(
      'rejects a whitespace-only %s instead of forwarding whitespace upstream',
      async (param) => {
        const ctx = createMockContext({ errors: searchStudies.errors });
        await expectBlankValue(
          searchStudies.handler(searchStudies.input!.parse({ [param]: '   ' }), ctx),
          param,
        );
        expect(mockService.searchStudies).not.toHaveBeenCalled();
      },
    );

    it('leaves non-blank constraint values untouched', async () => {
      const ctx = createMockContext({ errors: searchStudies.errors });
      await expect(
        searchStudies.handler(
          searchStudies.input!.parse({
            advancedFilter: 'AREA[StudyType]INTERVENTIONAL',
            geoFilter: 'distance(47.6062,-122.3321,50mi)',
            sort: 'LastUpdatePostDate:desc',
          }),
          ctx,
        ),
      ).resolves.toBeDefined();
      expect(mockService.searchStudies).toHaveBeenCalledWith(
        expect.objectContaining({
          filterAdvanced: 'AREA[StudyType]INTERVENTIONAL',
          filterGeo: 'distance(47.6062,-122.3321,50mi)',
          sort: 'LastUpdatePostDate:desc',
        }),
        ctx,
      );
    });

    it('never reaches the service when a query value is blank', async () => {
      const ctx = createMockContext({ errors: searchStudies.errors });
      await expectBlankValue(
        searchStudies.handler(searchStudies.input!.parse({ query: ' ' }), ctx),
        'query',
      );
      expect(mockService.searchStudies).not.toHaveBeenCalled();
    });

    it('rejects a fields array carrying a blank entry', () => {
      const ctx = createMockContext({ errors: searchStudies.errors });
      return expectBlankValue(
        searchStudies.handler(searchStudies.input!.parse({ fields: ['OverallStatus', ''] }), ctx),
        'fields',
      );
    });

    it.each(['statusFilter', 'phaseFilter'] as const)(
      'rejects a stringified empty %s array',
      (param) => {
        const ctx = createMockContext({ errors: searchStudies.errors });
        return expectBlankValue(
          searchStudies.handler(searchStudies.input!.parse({ [param]: '[]' }), ctx),
          param,
        );
      },
    );

    // Every list arm on this tool answers `[]` the same way, through the real
    // `.input.parse()` path: the schema lets it through and the handler raises
    // the declared blank_value contract. A schema `.min(1)` would preempt the
    // handler and surface a bare -32602 carrying no reason and no recovery hint
    // (#109). nctIds is the arm that never had either guard — an empty list was
    // dropped and the search widened to the whole registry (#110).
    it.each(['fields', 'statusFilter', 'phaseFilter', 'nctIds'] as const)(
      'answers an empty %s with the typed blank_value contract, not a bare schema rejection',
      async (param) => {
        const ctx = createMockContext({ errors: searchStudies.errors });
        await expectBlankValue(
          searchStudies.handler(searchStudies.input!.parse({ [param]: [] }), ctx),
          param,
        );
        expect(mockService.searchStudies).not.toHaveBeenCalled();
      },
    );

    it('never issues an unfiltered search for an empty nctIds list (#110)', async () => {
      // The sharper half: an empty list that errors costs a retry, one that
      // succeeds answers an ID-scoped question with the whole registry.
      const ctx = createMockContext({ errors: searchStudies.errors });
      await expectBlankValue(
        searchStudies.handler(searchStudies.input!.parse({ nctIds: [], pageSize: 1 }), ctx),
        'nctIds',
      );
      expect(mockService.searchStudies).not.toHaveBeenCalled();
    });

    it('states the empty-list behavior in the nctIds description (#110)', () => {
      const shape = searchStudies.input!.shape as Record<string, { description?: string }>;
      expect(shape.nctIds?.description).toContain('an empty list is rejected');
    });

    it('rejects a statusFilter carrying a blank entry', () => {
      const ctx = createMockContext({ errors: searchStudies.errors });
      return expectBlankValue(
        searchStudies.handler(
          searchStudies.input!.parse({ statusFilter: ['RECRUITING', ' '] }),
          ctx,
        ),
        'statusFilter',
      );
    });

    it('rejects a phaseFilter carrying a blank entry', () => {
      const ctx = createMockContext({ errors: searchStudies.errors });
      return expectBlankValue(
        searchStudies.handler(searchStudies.input!.parse({ phaseFilter: ['PHASE3', ''] }), ctx),
        'phaseFilter',
      );
    });

    it('leaves omission untouched — every narrowed parameter stays optional', async () => {
      const ctx = createMockContext({ errors: searchStudies.errors });
      await expect(
        searchStudies.handler(searchStudies.input!.parse({}), ctx),
      ).resolves.toBeDefined();
      expect(mockService.searchStudies).toHaveBeenCalledWith(
        expect.objectContaining({
          queryTerm: undefined,
          fields: expect.arrayContaining(['NCTId']),
          fixedFields: true,
          filterOverallStatus: undefined,
          filterAdvanced: undefined,
          filterGeo: undefined,
          sort: undefined,
        }),
        ctx,
      );
    });

    it('leaves non-blank values untouched', async () => {
      const ctx = createMockContext({ errors: searchStudies.errors });
      await expect(
        searchStudies.handler(
          searchStudies.input!.parse({
            query: 'diabetes',
            conditionQuery: 'Type 2 Diabetes',
            fields: ['NCTId'],
            statusFilter: ['RECRUITING'],
            phaseFilter: 'PHASE3',
          }),
          ctx,
        ),
      ).resolves.toBeDefined();
      expect(mockService.searchStudies).toHaveBeenCalledWith(
        expect.objectContaining({
          queryTerm: 'diabetes',
          queryCond: 'Type 2 Diabetes',
          fields: ['NCTId'],
          filterOverallStatus: ['RECRUITING'],
          filterAdvanced: 'AREA[Phase]PHASE3',
        }),
        ctx,
      );
    });

    it('declares the blank_value reason on the tool contract', () => {
      expect(searchStudies.errors?.map((e) => e.reason)).toContain('blank_value');
    });
  });

  // Each *Query parameter is backed by a ClinicalTrials.gov search area with a
  // published piece list (/studies/search-areas). A description that only says
  // "Condition/disease-specific search" reads as an exact-field match, so a
  // caller treats every hit as on-condition and never learns that the MeSH
  // ancestor umbrella pulls in tangential ones (#108).
  describe('*Query match-surface descriptions (#108)', () => {
    const MATCH_SURFACE: Array<[string, string[]]> = [
      ['query', ['NCTId', 'Acronym', 'Condition', 'InterventionName', 'BriefSummary', 'StudyType']],
      [
        'conditionQuery',
        [
          'Condition',
          'BriefTitle',
          'OfficialTitle',
          'ConditionMeshTerm',
          'ConditionAncestorTerm',
          'Keyword',
          'NCTId',
          'MeSH',
        ],
      ],
      [
        'interventionQuery',
        [
          'InterventionName',
          'InterventionType',
          'ArmGroupType',
          'InterventionOtherName',
          'BriefTitle',
          'OfficialTitle',
          'ArmGroupLabel',
          'InterventionMeshTerm',
          'Keyword',
          'InterventionAncestorTerm',
          'InterventionDescription',
          'ArmGroupDescription',
          'MeSH',
        ],
      ],
      [
        'locationQuery',
        ['LocationCity', 'LocationState', 'LocationCountry', 'LocationFacility', 'LocationZip'],
      ],
      ['sponsorQuery', ['LeadSponsorName', 'CollaboratorName', 'OrgFullName']],
      ['titleQuery', ['Acronym', 'BriefTitle', 'OfficialTitle']],
      [
        'outcomeQuery',
        [
          'PrimaryOutcomeMeasure',
          'SecondaryOutcomeMeasure',
          'OtherOutcomeMeasure',
          'OutcomeMeasureTitle',
          'PrimaryOutcomeDescription',
          'SecondaryOutcomeDescription',
          'OtherOutcomeDescription',
          'OutcomeMeasureDescription',
          'OutcomeMeasurePopulationDescription',
        ],
      ],
    ];

    it.each(MATCH_SURFACE)('%s names the fields it actually matches', (param, pieces) => {
      const shape = searchStudies.input!.shape as Record<string, { description?: string }>;
      const description = shape[param]?.description ?? '';
      for (const piece of pieces) expect(description).toContain(piece);
    });

    // The two MeSH-backed areas are the ones whose hits reach past the study's
    // own list; find_eligible carries conditionMatchScore precisely to re-rank
    // what ConditionAncestorTerm drags in.
    it.each(['conditionQuery', 'interventionQuery'] as const)(
      "warns that %s can match beyond the study's own list",
      (param) => {
        const shape = searchStudies.input!.shape as Record<string, { description?: string }>;
        expect(shape[param]?.description).toMatch(/broader than/i);
      },
    );
  });

  describe('geoFilter location re-ranking (#84)', () => {
    // A study whose upstream locations[0] is a far AZ site; the near WA site sits
    // later; one site has no geoPoint at all.
    const seattle = { lat: 47.6062, lon: -122.3321 };
    const studyWithLocations = () => ({
      protocolSection: {
        identificationModule: { nctId: 'NCT06897475', briefTitle: 'Multi-site trial' },
        contactsLocationsModule: {
          locations: [
            {
              facility: 'Phoenix Site',
              city: 'Phoenix',
              state: 'AZ',
              country: 'United States',
              geoPoint: { lat: 33.4484, lon: -112.074 },
            },
            {
              facility: 'Redmond Site',
              city: 'Redmond',
              state: 'WA',
              country: 'United States',
              geoPoint: { lat: 47.674, lon: -122.1215 },
            },
            { facility: 'No-Geo Site', city: 'Unknown', country: 'United States' },
          ],
        },
      },
    });

    // Default (no fields) projects to the compact index, so the re-rank surfaces
    // through locations.nearest / locations.total (the full array is projected away).
    const indexLocations = (result: { studies: unknown[] }) =>
      (
        result.studies[0] as {
          locations?: { nearest?: { city?: string; distanceMi?: number }; total: number };
        }
      ).locations;

    it('projects the nearest matched site as locations.nearest with distanceMi (#84)', async () => {
      mockService.searchStudies.mockResolvedValue({
        studies: [studyWithLocations()],
        totalCount: 1,
      });
      const ctx = createMockContext({ errors: searchStudies.errors });
      const result = await searchStudies.handler(
        searchStudies.input!.parse({ geoFilter: 'distance(47.6062,-122.3321,50mi)' }),
        ctx,
      );

      const loc = indexLocations(result);
      // Nearest (Redmond, WA) leads with an annotated distance; total discloses all 3 sites.
      expect(loc?.total).toBe(3);
      expect(loc?.nearest?.city).toBe('Redmond');
      expect(loc?.nearest?.distanceMi).toBeDefined();
      expect(loc?.nearest?.distanceMi).toBeLessThan(15);
    });

    it('annotates the projected nearest site with the great-circle distance (#84)', async () => {
      mockService.searchStudies.mockResolvedValue({
        studies: [studyWithLocations()],
        totalCount: 1,
      });
      const ctx = createMockContext({ errors: searchStudies.errors });
      const result = await searchStudies.handler(
        searchStudies.input!.parse({ geoFilter: 'distance(47.6062,-122.3321,50mi)' }),
        ctx,
      );
      // Rounded to the tenth content[] renders.
      expect(indexLocations(result)?.nearest?.distanceMi).toBeCloseTo(
        haversineMi(seattle, { lat: 47.674, lon: -122.1215 }),
        1,
      );
    });

    it('projects the first registered site (no re-rank, no distance) without a geoFilter (#84)', async () => {
      mockService.searchStudies.mockResolvedValue({
        studies: [studyWithLocations()],
        totalCount: 1,
      });
      const ctx = createMockContext({ errors: searchStudies.errors });
      const result = await searchStudies.handler(searchStudies.input!.parse({}), ctx);
      const loc = indexLocations(result);
      // Upstream order preserved — Phoenix leads, no distance annotation.
      expect(loc?.total).toBe(3);
      expect(loc?.nearest?.city).toBe('Phoenix');
      expect(loc?.nearest?.distanceMi).toBeUndefined();
    });

    it('preserves the full re-ranked locations array in explicit-fields mode (#84)', async () => {
      mockService.searchStudies.mockResolvedValue({
        studies: [studyWithLocations()],
        totalCount: 1,
      });
      const ctx = createMockContext({ errors: searchStudies.errors });
      const result = await searchStudies.handler(
        searchStudies.input!.parse({
          geoFilter: 'distance(47.6062,-122.3321,50mi)',
          fields: ['NCTId', 'LocationCity', 'LocationGeoPoint'],
        }),
        ctx,
      );
      // With explicit fields there is no projection — the full re-ranked array survives.
      const locs = (
        result.studies[0] as {
          protocolSection: {
            contactsLocationsModule: { locations: Array<{ city?: string; distanceMi?: number }> };
          };
        }
      ).protocolSection.contactsLocationsModule.locations;
      expect(locs.map((l) => l.city)).toEqual(['Redmond', 'Phoenix', 'Unknown']);
      expect(locs[0]!.distanceMi!).toBeLessThan(15);
      expect(locs[1]!.distanceMi!).toBeGreaterThan(1000);
      expect(locs).toHaveLength(3);
      expect(locs[2]!.city).toBe('Unknown');
      expect(locs[2]!.distanceMi).toBeUndefined();
    });

    const textOf = (result: Awaited<ReturnType<typeof runToolContract>>) =>
      (result.content as { text: string }[]).map((b) => b.text).join('\n');
    type FieldsStudy = {
      protocolSection: {
        contactsLocationsModule: { locations: Array<{ city?: string; distanceMi?: number }> };
      };
    };

    it('carries distanceMi to one decimal on both surfaces, the value content[] renders', async () => {
      // A fresh record per call: the re-rank rewrites locations[] in place.
      for (const _call of [1, 2]) {
        mockService.searchStudies.mockResolvedValueOnce({
          studies: [studyWithLocations()],
          totalCount: 1,
        });
      }
      const geoFilter = 'distance(47.6062,-122.3321,50mi)';

      // Redmond sits 10.865959… mi from the center, Phoenix 1114.480723… mi.
      const index = await runToolContract(searchStudies, { geoFilter });
      expect(indexLocations(index.structuredContent as { studies: unknown[] })?.nearest).toEqual(
        expect.objectContaining({ city: 'Redmond', distanceMi: 10.9 }),
      );
      expect(textOf(index)).toContain('(10.9 mi from geoFilter center of 3 sites)');

      const requested = await runToolContract(searchStudies, {
        geoFilter,
        fields: ['NCTId', 'LocationCity', 'LocationGeoPoint'],
      });
      const locs = (requested.structuredContent as { studies: FieldsStudy[] }).studies[0]!
        .protocolSection.contactsLocationsModule.locations;
      expect(locs.map((l) => [l.city, l.distanceMi])).toEqual([
        ['Redmond', 10.9],
        ['Phoenix', 1114.5],
        ['Unknown', undefined],
      ]);
      const text = textOf(requested);
      expect(text).toContain('Redmond, WA, United States (10.9 mi)');
      expect(text).toContain('Phoenix, AZ, United States (1114.5 mi)');
    });

    it('orders sites by exact distance when both round to the same tenth', async () => {
      const site = (city: string, lat: number) => ({ city, geoPoint: { lat, lon: -122.3321 } });
      // 5.0369… mi registered first, 5.0093… mi second; both carry 5.
      mockService.searchStudies.mockResolvedValue({
        studies: [
          {
            protocolSection: {
              identificationModule: { nctId: 'NCT00000001' },
              contactsLocationsModule: {
                locations: [site('Farther', 47.6791), site('Nearer', 47.6787)],
              },
            },
          },
        ],
        totalCount: 1,
      });

      const result = await runToolContract(searchStudies, {
        geoFilter: 'distance(47.6062,-122.3321,50mi)',
        fields: ['NCTId', 'LocationCity', 'LocationGeoPoint'],
      });
      const locs = (result.structuredContent as { studies: FieldsStudy[] }).studies[0]!
        .protocolSection.contactsLocationsModule.locations;
      expect(locs.map((l) => [l.city, l.distanceMi])).toEqual([
        ['Nearer', 5],
        ['Farther', 5],
      ]);
    });

    it('does not crash when a matched study carries no locations', async () => {
      mockService.searchStudies.mockResolvedValue({
        studies: [{ protocolSection: { identificationModule: { nctId: 'NCT00000001' } } }],
        totalCount: 1,
      });
      const ctx = createMockContext({ errors: searchStudies.errors });
      await expect(
        searchStudies.handler(
          searchStudies.input!.parse({ geoFilter: 'distance(47.6062,-122.3321,50mi)' }),
          ctx,
        ),
      ).resolves.toBeDefined();
    });
  });

  // Under a geoFilter the service adds LocationGeoPoint to a fields list that
  // reaches the sites without it; the handler sorts by it, then drops it (#217).
  describe('site coordinates the caller left out of fields (#217)', () => {
    const GEO = 'distance(47.6062,-122.3321,50mi)';
    const SITE_FIELDS = ['NCTId', 'LocationCity', 'LocationState', 'LocationStatus'];
    const SITES_ORDER =
      'Sites keep registration order without distanceMi: sorting them by distance needs LocationGeoPoint, which fields does not name, and adding it would run the request past the length ClinicalTrials.gov accepts. Name fewer fields, or shorten the query or filter text, to make room.';
    const MI_SENTENCE =
      'The geoFilter radius is past 12,451 mi, and no two points on Earth lie farther apart than that, so it was sent as 12451 mi: both reach every site that publishes coordinates.';
    type Site = { city?: string; distanceMi?: number; geoPoint?: unknown };
    type SitesStudy = {
      protocolSection: { contactsLocationsModule: { locations: Site[] } };
    };
    /** A study as upstream answers the site fields: registration order, coordinates when sent for. */
    const study = (withGeo: boolean) => {
      const at = (lat: number, lon: number) => (withGeo ? { geoPoint: { lat, lon } } : {});
      return {
        protocolSection: {
          identificationModule: { nctId: 'NCT00635505' },
          contactsLocationsModule: {
            locations: [
              { city: 'Phoenix', state: 'AZ', status: 'COMPLETED', ...at(33.4484, -112.074) },
              { city: 'Redmond', state: 'WA', status: 'RECRUITING', ...at(47.674, -122.1215) },
              { city: 'Unknown', status: 'RECRUITING' },
            ],
          },
        },
      };
    };
    const run = async (input: Record<string, unknown>, answer: Record<string, unknown>) => {
      mockService.searchStudies.mockResolvedValue(answer);
      const result = await runToolContract(searchStudies, input);
      expect(result.isError).toBeFalsy();
      const sc = result.structuredContent as Record<string, unknown> & { studies: SitesStudy[] };
      const text = (result.content as { text: string }[]).map((b) => b.text).join('\n');
      return {
        sc,
        sites: sc.studies[0]?.protocolSection.contactsLocationsModule.locations,
        lines: text.split('\n'),
        seen: readMarkdown(text),
      };
    };

    it('asks the service for site coordinates under a geoFilter, and only there', async () => {
      mockService.searchStudies.mockResolvedValue({ studies: [], totalCount: 0 });
      await runToolContract(searchStudies, { geoFilter: GEO, fields: SITE_FIELDS });
      await runToolContract(searchStudies, { fields: SITE_FIELDS });

      const sent = mockService.searchStudies.mock.calls.map(([params]) => params);
      expect(sent.map((p) => p.addSiteGeoPoint)).toEqual([true, false]);
      expect(sent.map((p) => p.fields)).toEqual([SITE_FIELDS, SITE_FIELDS]);
    });

    it('sorts by the coordinates it added, then drops them from both surfaces', async () => {
      const { sc, sites, lines } = await run(
        { geoFilter: GEO, fields: SITE_FIELDS },
        { studies: [study(true)], totalCount: 1, siteGeoPoint: 'added' },
      );

      expect(sites).toEqual([
        { city: 'Redmond', state: 'WA', status: 'RECRUITING', distanceMi: 10.9 },
        { city: 'Phoenix', state: 'AZ', status: 'COMPLETED', distanceMi: 1114.5 },
        { city: 'Unknown', status: 'RECRUITING' },
      ]);
      expect(lines).toEqual(
        expect.arrayContaining([
          '  Locations (3):',
          '    - Redmond, WA [RECRUITING] (10.9 mi)',
          '    - Phoenix, AZ [COMPLETED] (1114.5 mi)',
          '    - Unknown [RECRUITING]',
        ]),
      );
      expect(lines.join('\n')).not.toMatch(/@-?\d/);
      expect(sc.requestedFields).toEqual(SITE_FIELDS);
      expect(sc).not.toHaveProperty('siteGeoPoint');
      expect(sc).not.toHaveProperty('notice');
    });

    it('keeps the coordinates the caller named', async () => {
      const { sites, lines } = await run(
        { geoFilter: GEO, fields: [...SITE_FIELDS, 'LocationGeoPoint'] },
        { studies: [study(true)], totalCount: 1 },
      );

      expect(sites?.[0]).toEqual({
        city: 'Redmond',
        state: 'WA',
        status: 'RECRUITING',
        geoPoint: { lat: 47.674, lon: -122.1215 },
        distanceMi: 10.9,
      });
      expect(lines).toContain('    - Redmond, WA [RECRUITING] (10.9 mi) @47.674,-122.1215');
    });

    it('says sites keep registration order when the request had no room for them', async () => {
      const { sc, sites, seen } = await run(
        { geoFilter: GEO, fields: SITE_FIELDS },
        { studies: [study(false)], totalCount: 1, siteGeoPoint: 'no_room' },
      );

      expect(sites?.map((s) => [s.city, s.distanceMi])).toEqual([
        ['Phoenix', undefined],
        ['Redmond', undefined],
        ['Unknown', undefined],
      ]);
      expect(sc.notice).toBe(SITES_ORDER);
      expect(seen).toContain(SITES_ORDER);
      expect(sc).not.toHaveProperty('siteGeoPoint');
    });

    it('comes before the radius-cap sentence', async () => {
      const { sc, seen } = await run(
        { geoFilter: 'distance(47.6062,-122.3321,12452mi)', fields: SITE_FIELDS },
        { studies: [study(false)], totalCount: 1, siteGeoPoint: 'no_room' },
      );

      expect(sc.notice).toBe(`${SITES_ORDER} ${MI_SENTENCE}`);
      expect(seen).toContain(`${SITES_ORDER} ${MI_SENTENCE}`);
    });

    it('follows the page-cap notice', async () => {
      const { sc, seen } = await run(
        { geoFilter: GEO, fields: SITE_FIELDS, pageSize: 500 },
        {
          studies: [study(false)],
          totalCount: 546028,
          nextPageToken: 'tok_page2',
          siteGeoPoint: 'no_room',
        },
      );

      const notice = `Requested pageSize 500 is above this server's per-page cap of 200, so this page holds 1 study. Pass nextPageToken to continue. ${SITES_ORDER}`;
      expect(sc).toMatchObject({ truncated: true, shown: 1, cap: 200 });
      expect(sc.notice).toBe(notice);
      expect(seen).toContain(notice);
    });

    it.each([1, 2])(
      'withholds an oversized continuation and preserves other notices at cap %i (#221)',
      async (cap) => {
        mockService.maxPageSize = cap;
        const { sc, seen } = await run(
          {
            geoFilter: 'distance(47.6062,-122.3321,12452mi)',
            fields: SITE_FIELDS,
            pageSize: cap === 1 ? 10 : 1,
            pageToken: 'prior',
            countTotal: false,
          },
          {
            studies: [study(false)],
            nextPageToken: 'oversized',
            continuationTooLong: true,
            siteGeoPoint: 'no_room',
          },
        );
        expect(sc.studies).toEqual([study(false)]);
        expect(sc).not.toHaveProperty('continuationTooLong');
        expect(sc).not.toHaveProperty('nextPageToken');
        expect(seen).not.toMatch(/oversized|nextPageToken|More results available/);
        if (cap === 1) {
          expect(sc).toMatchObject({ truncated: true, shown: 1, cap });
          expect(sc.notice).toContain('per-page cap of 1');
        } else expect(sc).not.toHaveProperty('truncated');
        expect(sc.notice).toMatch(/shorten.*restart/i);
        expect(sc.notice).toContain(`${SITES_ORDER} ${MI_SENTENCE}`);
        expect(seen).toContain(sc.notice);
      },
    );

    it('gives no length warning for a provably exhausted first page (#221)', async () => {
      const { sc, seen } = await run(
        { fields: SITE_FIELDS, pageSize: 1 },
        {
          studies: [study(false)],
          totalCount: 1,
          nextPageToken: 'oversized',
          continuationTooLong: true,
        },
      );
      expect(sc).not.toHaveProperty('notice');
      expect(sc).not.toHaveProperty('nextPageToken');
      expect(seen).not.toMatch(/oversized|restart|More results available/);
    });

    it('adds nothing to a page with no studies', async () => {
      const { sc } = await run(
        { geoFilter: GEO, fields: SITE_FIELDS },
        { studies: [], totalCount: 0, siteGeoPoint: 'no_room' },
      );

      expect(sc.notice).toBe('Try removing or broadening filters.');
    });
  });

  // #93 routed the shapes upstream rejects with `incorrect format` to the typed
  // geo_invalid contract. The shapes upstream does NOT reject are the gap this
  // covers: a unit-less radius answers 200 with a near-empty set (read as metres),
  // a zero radius 500s through the whole retry budget, and an out-of-range
  // coordinate 400s with a bare `Search error` the service cannot classify.
  describe('geoFilter validation (#123)', () => {
    const expectGeoInvalid = (call: unknown) =>
      expect(call).rejects.toMatchObject({
        code: JsonRpcErrorCode.ValidationError,
        data: { reason: 'geo_invalid' },
      });

    beforeEach(() => {
      mockService.searchStudies.mockResolvedValue({ studies: [], totalCount: 0 });
    });

    const REJECTED = [
      'distance(47.6,-122.9,50)',
      'distance(47.6,-122.9,0mi)',
      'distance(47.6,-122.9,-50mi)',
      'distance(147.6,-122.9,50mi)',
      'distance(47.6,-222.9,50mi)',
      'distance(47.6,-122.9,50 meters)',
      'distance(47.6,-122.9,1 000mi)',
      'Seattle, WA',
    ] as const;

    it.each(REJECTED)('rejects %s as geo_invalid before the upstream call', async (geoFilter) => {
      const ctx = createMockContext({ errors: searchStudies.errors });
      await expectGeoInvalid(searchStudies.handler(searchStudies.input!.parse({ geoFilter }), ctx));
      expect(mockService.searchStudies).not.toHaveBeenCalled();
    });

    it('carries the geo_invalid recovery hint on the rejection', async () => {
      // The declared contract's hint is the actionable half — a reason with no
      // hint leaves the caller knowing only that something was wrong. The
      // framework fills it from the contract, so it is asserted on the wire.
      const result = await runToolContract(searchStudies, {
        geoFilter: 'distance(47.6,-122.9,50)',
      });
      expect(result.isError).toBe(true);
      expect(result.structuredContent).toMatchObject({
        error: {
          data: {
            reason: 'geo_invalid',
            recovery: { hint: expect.stringContaining('`mi` or `km` suffix') },
          },
        },
      });
    });

    const ACCEPTED = [
      'distance(47.6,-122.9,50mi)',
      'distance(47.6,-122.9,50km)',
      'distance(47.6,-122.9,50.5mi)',
    ] as const;

    it.each(ACCEPTED)('forwards %s to the service unchanged', async (geoFilter) => {
      const ctx = createMockContext({ errors: searchStudies.errors });
      await expect(
        searchStudies.handler(searchStudies.input!.parse({ geoFilter }), ctx),
      ).resolves.toBeDefined();
      expect(mockService.searchStudies).toHaveBeenCalledWith(
        expect.objectContaining({ filterGeo: geoFilter }),
        ctx,
      );
    });

    it('re-ranks sites from a center written in a spelling it rewrites (#249)', async () => {
      const site = (city: string, lat: number) => ({ city, geoPoint: { lat, lon: -122.9 } });
      mockService.searchStudies.mockResolvedValue({
        studies: [
          {
            protocolSection: {
              contactsLocationsModule: { locations: [site('Far', 40), site('Near', 47.6)] },
            },
          },
        ],
        totalCount: 1,
      });
      const ctx = createMockContext({ errors: searchStudies.errors });
      const result = await searchStudies.handler(
        searchStudies.input!.parse({ geoFilter: 'DISTANCE( 47.6, \u2212122.9, 1000 miles )' }),
        ctx,
      );
      expect(result.studies[0]).toMatchObject({
        locations: { total: 2, nearest: { city: 'Near', distanceMi: 0 } },
      });
    });

    it('still answers a blank geoFilter with blank_value, not geo_invalid (#99)', async () => {
      // A blank value is a different mistake with a different fix, and the
      // blank check runs first so it keeps naming the parameter.
      const ctx = createMockContext({ errors: searchStudies.errors });
      await expect(
        searchStudies.handler(searchStudies.input!.parse({ geoFilter: '   ' }), ctx),
      ).rejects.toMatchObject({ data: { reason: 'blank_value', param: 'geoFilter' } });
      expect(mockService.searchStudies).not.toHaveBeenCalled();
    });

    it('states that a unit-less radius is rejected in the geoFilter description', () => {
      const shape = searchStudies.input!.shape as Record<string, { description?: string }>;
      expect(shape.geoFilter?.description).toMatch(/rejected/i);
      expect(shape.geoFilter?.description).not.toContain('interpreted as meters');
    });
  });

  // No two points on Earth lie farther apart than 12,451 mi (20,039 km), so a
  // larger radius reaches the same sites and is sent at that cap; past about
  // 1.117e305 mi ClinicalTrials.gov refuses the radius outright (#211).
  describe('#211 a geoFilter radius past every distance on Earth', () => {
    /** `1e306` in the plain decimal a caller writes into a geoFilter. */
    const DIGITS_1E306 = `1${'0'.repeat(306)}`;
    const SEATTLE_1E306 = `distance(47.6062,-122.3321,${DIGITS_1E306}mi)`;
    const SEATTLE_CAP = 'distance(47.6062,-122.3321,12451mi)';
    const MI_SENTENCE =
      'The geoFilter radius is past 12,451 mi, and no two points on Earth lie farther apart than that, so it was sent as 12451 mi: both reach every site that publishes coordinates.';
    const KM_SENTENCE =
      'The geoFilter radius is past 20,039 km, and no two points on Earth lie farther apart than that, so it was sent as 20039 km: both reach every site that publishes coordinates.';
    const page = (count: number) =>
      Array.from({ length: count }, (_, i) => ({
        protocolSection: {
          identificationModule: { nctId: `NCT${String(i + 1).padStart(8, '0')}` },
        },
      }));
    const run = async (input: Record<string, unknown>, answer: Record<string, unknown>) => {
      mockService.searchStudies.mockResolvedValue(answer);
      const result = await runToolContract(searchStudies, input);
      expect(result.isError).toBeFalsy();
      const sc = result.structuredContent as Record<string, unknown> & {
        searchCriteria: Record<string, unknown>;
      };
      const text = (result.content as { text: string }[]).map((b) => b.text).join('\n');
      return { sc, text, seen: readMarkdown(text) };
    };
    const sentGeo = () =>
      (mockService.searchStudies.mock.calls[0]![0] as { filterGeo?: string }).filterGeo;

    it.each([
      'distance(47.6062,-122.3321,12451mi)',
      'distance(-40.4168,176.2962,20039km)',
      // Past the mile cap, but under the kilometre one.
      'distance(47.6062,-122.3321,12452km)',
    ])('sends and echoes %s as written, with no notice on a page of results', async (geoFilter) => {
      const { sc, seen } = await run(
        { conditionQuery: 'breast cancer', geoFilter },
        { studies: page(1), totalCount: 1 },
      );

      expect(sentGeo()).toBe(geoFilter);
      expect(sc.searchCriteria.geoFilter).toBe(geoFilter);
      expect(sc).not.toHaveProperty('notice');
      expect(seen).toContain(`geoFilter: ${geoFilter}`);
      expect(seen).not.toContain('is past');
    });

    it.each([
      {
        radius: '1e306 mi in digits',
        geoFilter: SEATTLE_1E306,
        sent: SEATTLE_CAP,
        sentence: MI_SENTENCE,
      },
      {
        radius: '12451.5 mi',
        geoFilter: 'distance(47.6062,-122.3321,12451.5mi)',
        sent: SEATTLE_CAP,
        sentence: MI_SENTENCE,
      },
      {
        radius: '20040 km',
        geoFilter: 'distance(-40.4168,176.2962,20040km)',
        sent: 'distance(-40.4168,176.2962,20039km)',
        sentence: KM_SENTENCE,
      },
    ])(
      'sends a radius of $radius as $sent, echoes the value sent, and says so',
      async ({ geoFilter, sent, sentence }) => {
        const { sc, text, seen } = await run(
          { conditionQuery: 'breast cancer', geoFilter, pageSize: 1 },
          { studies: page(1), totalCount: 546028, nextPageToken: 'tok_page2' },
        );

        expect(sentGeo()).toBe(sent);
        expect(sc.searchCriteria.geoFilter).toBe(sent);
        expect(sc.notice).toBe(sentence);
        expect(seen).toContain(sentence);
        expect(seen).toContain(`geoFilter: ${sent}`);
        expect(`${JSON.stringify(sc)}\n${text}`).not.toMatch(/\d{30,}/);
      },
    );

    it.each([
      [{}, 'Try removing or broadening filters.'],
      [
        { conditionQuery: 'breast cancer' },
        'Try removing filters to broaden results, or use broader search terms.',
      ],
    ])('ends the no-match notice (%o)', async (extra, broaden) => {
      const { sc, seen } = await run(
        { ...extra, geoFilter: SEATTLE_1E306 },
        { studies: [], totalCount: 0 },
      );
      const notice = `${broaden} ${MI_SENTENCE}`;
      expect(sc.notice).toBe(notice);
      expect(seen).toContain(notice);
    });

    it('follows the page-cap notice', async () => {
      const { sc, seen } = await run(
        { conditionQuery: 'breast cancer', geoFilter: SEATTLE_1E306, pageSize: 500 },
        { studies: page(200), totalCount: 546028, nextPageToken: 'tok_page2' },
      );
      expect(sc).toMatchObject({ truncated: true, shown: 200, cap: 200 });
      const notice = `Requested pageSize 500 is above this server's per-page cap of 200, so this page holds 200 studies. Pass nextPageToken to continue. ${MI_SENTENCE}`;
      expect(sc.notice).toBe(notice);
      expect(seen).toContain(notice);
    });

    it('stands alone on an exhausted continuation page', async () => {
      const { sc } = await run(
        { conditionQuery: 'breast cancer', geoFilter: SEATTLE_1E306, pageToken: 'tok_page9' },
        { studies: [] },
      );
      expect(sc).toMatchObject({ pageExhausted: true, notice: MI_SENTENCE });
    });

    it.each([
      { problem: 'latitude 147.6', geoFilter: `distance(147.6,-122.3321,${DIGITS_1E306}mi)` },
      { problem: 'no unit', geoFilter: `distance(47.6062,-122.3321,${DIGITS_1E306})` },
    ])(
      'still rejects a 1e306 radius with $problem as geo_invalid before any request',
      async ({ geoFilter }) => {
        const ctx = createMockContext({ errors: searchStudies.errors });
        await expect(
          searchStudies.handler(searchStudies.input!.parse({ geoFilter }), ctx),
        ).rejects.toMatchObject({ data: { reason: 'geo_invalid' } });
        expect(mockService.searchStudies).not.toHaveBeenCalled();
      },
    );
  });

  describe('format', () => {
    it('shows no-match message for empty results', () => {
      const blocks = searchStudies.format!({ studies: [] });
      expect((blocks[0] as { text: string }).text).toContain('No studies matched');
    });

    it('shows study count with totalCount', () => {
      const blocks = searchStudies.format!({
        studies: [{ nctId: 'NCT12345678', briefTitle: 'Test Study', overallStatus: 'RECRUITING' }],
        totalCount: 50,
      });
      expect((blocks[0] as { text: string }).text.split('\n')[0]).toBe(
        'Found 1 study (50 total matching)',
      );
      expect((blocks[0] as { text: string }).text).toContain('NCT12345678');
      expect((blocks[0] as { text: string }).text).toContain('Test Study');
      expect((blocks[0] as { text: string }).text).toContain('RECRUITING');
    });

    it('shows study count without totalCount', () => {
      const blocks = searchStudies.format!({
        studies: [{}],
      });
      expect((blocks[0] as { text: string }).text.split('\n')[0]).toBe('Found 1 study');
      expect((blocks[0] as { text: string }).text).not.toContain('total matching');
    });

    it('retains the plural for a page with multiple studies', () => {
      const blocks = searchStudies.format!({ studies: [{}, {}] });
      expect((blocks[0] as { text: string }).text.split('\n')[0]).toBe('Found 2 studies');
    });

    it('renders study metadata (phases, enrollment, sponsor, conditions)', () => {
      const blocks = searchStudies.format!({
        studies: [
          {
            nctId: 'NCT12345678',
            briefTitle: 'Study X',
            overallStatus: 'RECRUITING',
            phases: ['PHASE3'],
            enrollmentCount: 500,
            leadSponsor: 'NIH',
            conditions: ['Diabetes', 'Hypertension'],
          },
        ],
        totalCount: 1,
      });
      const text = (blocks[0] as { text: string }).text;
      expect(text).toContain('PHASE3');
      expect(text).toContain('N=500');
      expect(text).toContain('NIH');
      expect(text).toContain('Diabetes');
    });

    it('emits nextPageToken value and pagination hint when token present', () => {
      const blocks = searchStudies.format!({
        studies: [{}],
        nextPageToken: 'tok_abc123',
      });
      const text = (blocks[0] as { text: string }).text;
      expect(text).toContain('pass pageToken');
      expect(text).toContain('nextPageToken: tok_abc123');
    });

    it('omits pagination hint when nextPageToken absent', () => {
      const blocks = searchStudies.format!({ studies: [{}] });
      expect((blocks[0] as { text: string }).text).not.toContain('pageToken');
    });

    it('handles study with missing fields gracefully', () => {
      const blocks = searchStudies.format!({ studies: [{}], totalCount: 1 });
      expect((blocks[0] as { text: string }).text.split('\n')[0]).toBe(
        'Found 1 study (1 total matching)',
      );
      expect((blocks[0] as { text: string }).text).toContain('Unknown');
    });

    it('leads with the matched site and its distance when the projection is annotated (#84)', () => {
      const blocks = searchStudies.format!({
        studies: [
          {
            nctId: 'NCT06897475',
            briefTitle: 'Geo trial',
            overallStatus: 'RECRUITING',
            locations: {
              total: 2,
              nearest: {
                facility: 'Redmond Site',
                city: 'Redmond',
                state: 'WA',
                country: 'United States',
                distanceMi: 10.9,
              },
            },
          },
        ],
        totalCount: 1,
      });
      const text = (blocks[0] as { text: string }).text;
      expect(text).toContain('Nearest site: Redmond Site, Redmond, WA, United States');
      expect(text).toContain('10.9 mi from geoFilter center');
      expect(text).toContain('of 2 sites');
    });

    it('shows the registered site (not a nearest-site line) when no geoFilter is set (#84)', () => {
      const blocks = searchStudies.format!({
        studies: [
          {
            nctId: 'NCT12345678',
            locations: {
              total: 1,
              nearest: { facility: 'Phoenix Site', city: 'Phoenix', state: 'AZ' },
            },
          },
        ],
        totalCount: 1,
      });
      const text = (blocks[0] as { text: string }).text;
      // Location must still surface without a geoFilter — the headline carries no
      // location, so a missing Site line would silently drop where the trial runs.
      expect(text).toContain('Site: Phoenix Site, Phoenix, AZ');
      expect(text).not.toContain('Nearest site:');
    });

    it('discloses the site count on a multi-site study without a geoFilter (#84)', () => {
      const blocks = searchStudies.format!({
        studies: [
          {
            nctId: 'NCT12345678',
            locations: {
              total: 3,
              nearest: {
                facility: 'Boston Site',
                city: 'Boston',
                state: 'MA',
                country: 'United States',
              },
            },
          },
        ],
        totalCount: 1,
      });
      const text = (blocks[0] as { text: string }).text;
      expect(text).toContain('Site: Boston Site, Boston, MA, United States (1 of 3 sites)');
      expect(text).not.toContain('Nearest site:');
    });
  });

  describe('registry text reads back as structuredContent holds it (#248)', () => {
    /** The three ways a study renders: its lead site, its nearest site, and its requested fields. */
    const MODES = [
      ['index', {}],
      ['index under a geoFilter', { geoFilter: 'distance(47.6,-122.3,50mi)' }],
      ['requested fields', { fields: ['NCTId'] }],
    ] as const;
    const run = async (study: Record<string, unknown>, input: Record<string, unknown>) => {
      mockService.searchStudies.mockResolvedValue({
        studies: [structuredClone(study)],
        totalCount: 1,
      });
      const ctx = createMockContext({ errors: searchStudies.errors });
      return searchStudies.handler(searchStudies.input!.parse(input), ctx);
    };
    const textOf = (result: Awaited<ReturnType<typeof run>>) =>
      (searchStudies.format!(result)[0] as { text: string }).text;

    it.each(
      MODES.flatMap(([mode, input]) =>
        ['nct03722472', 'nct06323538', 'nct07062965'].map(
          (fixture) => [mode, fixture, input] as const,
        ),
      ),
    )(
      'reads every plain value of a real record back unchanged (%s, %s)',
      async (_mode, fixture, input) => {
        const render = async (study: Record<string, unknown>) => textOf(await run(study, input));
        expect(await misreadLines(loadStudyFixture(fixture), render)).toEqual([]);
      },
    );

    it.each(
      MODES.flatMap(([mode, input]) =>
        MARKDOWN_LOOKALIKES.map((value, offset) => [mode, value, offset, input] as const),
      ),
    )(
      'reads every plain field it renders back unchanged (%s, %j leading)',
      async (mode, _value, offset, input) => {
        const { record } = completeRecord(offset);
        const render = async (study: Record<string, unknown>) => textOf(await run(study, input));
        expect(await misreadLines(record, render)).toEqual([]);

        const [study] = (await run(record, input)).studies;
        if (mode === 'requested fields') {
          expect(study).toStrictEqual(record);
          return;
        }
        const protocol = record.protocolSection as Record<string, Record<string, unknown>>;
        const [site] = protocol.contactsLocationsModule!.locations as Record<string, unknown>[];
        expect(study).toMatchObject({
          briefTitle: protocol.identificationModule!.briefTitle,
          leadSponsor: (protocol.sponsorCollaboratorsModule!.leadSponsor as { name: string }).name,
          conditions: protocol.conditionsModule!.conditions,
          locations: {
            total: 1,
            nearest: {
              facility: site!.facility,
              city: site!.city,
              state: site!.state,
              country: site!.country,
            },
          },
        });
      },
    );

    it('renders every markup field as the registry escaped it', async () => {
      const { markup, record } = completeRecord(0);
      const text = textOf(await run(record, { fields: ['NCTId'] }));
      expect(markup.size).toBe(50);
      expect([...markup].filter(([, value]) => !text.includes(value))).toEqual([]);
    });

    it('escapes the title, intervention, and baseline category of requested fields', async () => {
      const study = {
        protocolSection: {
          identificationModule: {
            nctId: 'NCT01949688',
            briefTitle: 'Treat HLA-A*24 or A*02-positive Advanced Solid Tumors',
          },
          armsInterventionsModule: { interventions: [{ name: 'CYP2C19*2, CYP2C19*17' }] },
        },
        resultsSection: {
          baselineCharacteristicsModule: {
            measures: [{ classes: [{ categories: [{ title: '>=65 years' }] }] }],
          },
        },
      };
      const result = await run(study, {
        fields: ['NCTId', 'BriefTitle', 'InterventionName', 'BaselineCategoryTitle'],
      });
      expect(result.studies).toStrictEqual([study]);
      const text = textOf(result);
      expect(text).toContain(
        '- **NCT01949688**: Treat HLA-A\\*24 or A\\*02-positive Advanced Solid Tumors\n',
      );
      expect(readMarkdown(text).split('\n').slice(-3)).toEqual([
        'NCT01949688: Treat HLA-A*24 or A*02-positive Advanced Solid Tumors',
        'Interventions > Name: CYP2C19*2, CYP2C19*17',
        'Categories > Title: >=65 years',
      ]);
    });

    it('escapes each part of the headline, meta, and site lines, never what joins them', async () => {
      const site = {
        facility: '1. Clinic *A*',
        city: 'Seoul',
        state: 'Seoul-teukbyeolsi [seoul]',
        country: 'South Korea',
        zip: '_06351_',
        status: 'RECRUITING',
        geoPoint: { lat: 47.6, lon: -122.3 },
      };
      const study = {
        protocolSection: {
          identificationModule: { nctId: 'NCT07062965', briefTitle: '>= 2 *lines* of care' },
          statusModule: { overallStatus: 'RECRUITING' },
          designModule: { phases: ['PHASE2', 'PHASE3'], enrollmentInfo: { count: 80 } },
          sponsorCollaboratorsModule: { leadSponsor: { name: 'Sponsor [EU]' } },
          conditionsModule: { conditions: ['# HER2*', 'B_'] },
          contactsLocationsModule: { locations: [site, { status: 'COMPLETED' }] },
        },
      };
      const headline = [
        '- **NCT07062965**: \\>= 2 \\*lines\\* of care [RECRUITING]',
        '  PHASE2/PHASE3 | N=80 | Sponsor \\[EU\\] | \\# HER2\\*, B\\_',
      ];
      const place = '1\\. Clinic \\*A\\*, Seoul, Seoul-teukbyeolsi \\[seoul\\], South Korea';
      const linesOf = async (input: Record<string, unknown>) =>
        textOf(await run(study, input))
          .split('\n')
          .slice(1);

      expect(await linesOf({})).toEqual([
        ...headline,
        `  Site: ${place} [RECRUITING] (1 of 2 sites)`,
      ]);
      expect(await linesOf({ geoFilter: 'distance(47.6,-122.3,50mi)' })).toEqual([
        ...headline,
        `  Nearest site: ${place} [RECRUITING] (0.0 mi from geoFilter center of 2 sites)`,
      ]);
      expect((await linesOf({ fields: ['NCTId'] })).slice(1)).toEqual([
        ...headline,
        '  Locations (2):',
        `    - ${place}, \\_06351\\_ [RECRUITING] @47.6,-122.3`,
        '    - (unnamed site) [COMPLETED]',
      ]);
    });

    it('folds a line break before it escapes, leaving no stray backslash', async () => {
      const study = {
        protocolSection: {
          identificationModule: { nctId: 'NCT12345678', briefTitle: 'Arm A\r\n# x' },
          conditionsModule: { conditions: ['Asthma\n- y'] },
          contactsLocationsModule: { locations: [{ facility: 'Clinic\n> z' }] },
        },
      };
      expect(
        textOf(await run(study, {}))
          .split('\n')
          .slice(1),
      ).toEqual(['- **NCT12345678**: Arm A # x', '  Asthma - y', '  Site: Clinic > z']);
    });
  });

  // The searchCriteria trailer writes each value through formatEchoValue, which
  // the format-helpers suite tables; this proves the wiring (#177).
  it("reads find_eligible's replayed location and a SEARCH[] advancedFilter back from the trailer as sent (#177)", async () => {
    mockService.searchStudies.mockResolvedValue({ studies: [], totalCount: 0 });
    const input = {
      query: 'diabetes\n# heading',
      locationQuery: 'SEARCH[Location](AREA[LocationCountry]"Mexico")',
      advancedFilter: 'SEARCH[Location](AREA[LocationCity]Seattle)',
      statusFilter: ['RECRUITING', 'COMPLETED'],
    };

    const result = await runToolContract(searchStudies, input);

    expect((result.structuredContent as { searchCriteria: unknown }).searchCriteria).toEqual({
      ...input,
      sentinelFilterActive: true,
    });
    const seen = readMarkdown((result.content as { text: string }[]).at(-1)!.text).split('\n');
    expect(seen).toEqual(
      expect.arrayContaining([
        'query:',
        'diabetes',
        '# heading',
        `locationQuery: ${input.locationQuery}`,
        'statusFilter: [RECRUITING, COMPLETED]',
        `advancedFilter: ${input.advancedFilter}`,
        'sentinelFilterActive: true',
      ]),
    );
  });

  describe('output-channel parity — structuredContent and content[] carry the same data (#86)', () => {
    const seattleGeo = 'distance(47.6062,-122.3321,50mi)';

    // The full record upstream returns when no fields param is passed.
    const fullStudy = () => ({
      protocolSection: {
        identificationModule: { nctId: 'NCT03110133', briefTitle: 'Diabetes Prevention' },
        statusModule: { overallStatus: 'RECRUITING' },
        designModule: { phases: ['PHASE3'], enrollmentInfo: { count: 300 } },
        sponsorCollaboratorsModule: { leadSponsor: { name: 'NIDDK' } },
        conditionsModule: { conditions: ['Type 2 Diabetes'] },
        contactsLocationsModule: {
          locations: [
            {
              facility: 'Boston Clinic',
              city: 'Boston',
              state: 'MA',
              country: 'United States',
              geoPoint: { lat: 42.3601, lon: -71.0589 },
            },
            {
              facility: 'Seattle Center',
              city: 'Seattle',
              state: 'WA',
              country: 'United States',
              geoPoint: { lat: 47.6062, lon: -122.3321 },
            },
            { facility: 'Remote Site', city: 'Nowhere', country: 'United States' },
          ],
        },
        eligibilityModule: {
          eligibilityCriteria: 'Inclusion: adults with T2D',
          minimumAge: '18 Years',
        },
        descriptionModule: { briefSummary: 'A large prevention study.' },
      },
      derivedSection: { miscInfoModule: { versionHolder: '2026-06-30' } },
      hasResults: false,
    });

    const renderText = (result: Parameters<NonNullable<typeof searchStudies.format>>[0]) =>
      (searchStudies.format!(result)[0] as { text: string }).text;

    it('default (no fields): structuredContent is a compact index, not the full record, and content[] mirrors it', async () => {
      mockService.searchStudies.mockResolvedValue({ studies: [fullStudy()], totalCount: 1 });
      const ctx = createMockContext({ errors: searchStudies.errors });
      const result = await searchStudies.handler(
        searchStudies.input!.parse({ conditionQuery: 'diabetes' }),
        ctx,
      );

      const entry = result.studies[0] as Record<string, unknown>;
      // Bounded — the heavy record subtrees no longer ride in structuredContent.
      expect(entry.protocolSection).toBeUndefined();
      expect(entry.derivedSection).toBeUndefined();
      expect(entry.nctId).toBe('NCT03110133');
      expect(entry.overallStatus).toBe('RECRUITING');
      expect(entry.conditions).toEqual(['Type 2 Diabetes']);
      // Locations bounded to lead site + total count.
      expect(entry.locations).toEqual({
        total: 3,
        nearest: {
          facility: 'Boston Clinic',
          city: 'Boston',
          state: 'MA',
          country: 'United States',
        },
      });

      // content[] carries the same values reachable in structuredContent.
      const text = renderText(result);
      expect(text).toContain('NCT03110133');
      expect(text).toContain('Diabetes Prevention');
      expect(text).toContain('RECRUITING');
      expect(text).toContain('PHASE3');
      expect(text).toContain('N=300');
      expect(text).toContain('NIDDK');
      expect(text).toContain('Type 2 Diabetes');
      expect(text).toContain('Site: Boston Clinic, Boston, MA, United States (1 of 3 sites)');
      // Reverse parity: fields absent from structuredContent are absent from content[] too.
      expect(text).not.toContain('Inclusion:');
      expect(text).not.toContain('A large prevention study.');
    });

    it('default non-geoFilter: a multi-site study still renders its site in content[] (#84 non-geo common case)', async () => {
      mockService.searchStudies.mockResolvedValue({ studies: [fullStudy()], totalCount: 1 });
      const ctx = createMockContext({ errors: searchStudies.errors });
      const result = await searchStudies.handler(
        searchStudies.input!.parse({ conditionQuery: 'diabetes' }),
        ctx,
      );
      const entry = result.studies[0] as { locations?: { nearest?: { city?: string } } };
      const text = renderText(result);
      // The lead site reaches BOTH channels — the exact regression #84 guarded, here with no geoFilter.
      expect(entry.locations?.nearest?.city).toBe('Boston');
      expect(text).toContain('Boston Clinic');
      expect(text).not.toContain('Nearest site:');
    });

    it('explicit fields incl. a location leaf: every site (2..N) reaches content[] with value parity', async () => {
      const trimmed = {
        protocolSection: {
          identificationModule: { nctId: 'NCT03110133' },
          contactsLocationsModule: {
            locations: [
              { city: 'Boston', state: 'MA' },
              { city: 'Seattle', state: 'WA' },
              { city: 'Austin', state: 'TX' },
            ],
          },
        },
      };
      mockService.searchStudies.mockResolvedValue({ studies: [trimmed], totalCount: 1 });
      const ctx = createMockContext({ errors: searchStudies.errors });
      const result = await searchStudies.handler(
        searchStudies.input!.parse({
          conditionQuery: 'diabetes',
          fields: ['NCTId', 'LocationCity', 'LocationState'],
        }),
        ctx,
      );

      // structuredContent carries the full trimmed record — all 3 sites.
      const locs = (
        result.studies[0] as {
          protocolSection: { contactsLocationsModule: { locations: Array<{ city?: string }> } };
        }
      ).protocolSection.contactsLocationsModule.locations;
      expect(locs.map((l) => l.city)).toEqual(['Boston', 'Seattle', 'Austin']);

      // content[] renders EVERY site — sites 2..N no longer suppressed by SEARCH_RENDERED.
      const text = renderText(result);
      expect(text).toContain('Locations (3):');
      for (const city of ['Boston', 'Seattle', 'Austin']) expect(text).toContain(city);
    });

    it('geoFilter (default): the nearest site + distance reach both channels', async () => {
      mockService.searchStudies.mockResolvedValue({ studies: [fullStudy()], totalCount: 1 });
      const ctx = createMockContext({ errors: searchStudies.errors });
      const result = await searchStudies.handler(
        searchStudies.input!.parse({ conditionQuery: 'diabetes', geoFilter: seattleGeo }),
        ctx,
      );
      const entry = result.studies[0] as {
        locations?: { total: number; nearest?: { city?: string; distanceMi?: number } };
      };
      // Seattle sits on the filter center → nearest, ~0 mi.
      expect(entry.locations?.total).toBe(3);
      expect(entry.locations?.nearest?.city).toBe('Seattle');
      expect(entry.locations?.nearest?.distanceMi).toBeCloseTo(0, 0);

      const text = renderText(result);
      expect(text).toContain('Nearest site: Seattle Center, Seattle, WA, United States');
      expect(text).toContain('mi from geoFilter center of 3 sites');
    });

    it('geoFilter + explicit fields: every re-ranked site (nearest first, with distance) reaches both channels', async () => {
      const trimmed = {
        protocolSection: {
          identificationModule: { nctId: 'NCT03110133' },
          contactsLocationsModule: {
            locations: [
              { city: 'Boston', geoPoint: { lat: 42.3601, lon: -71.0589 } },
              { city: 'Seattle', geoPoint: { lat: 47.6062, lon: -122.3321 } },
            ],
          },
        },
      };
      mockService.searchStudies.mockResolvedValue({ studies: [trimmed], totalCount: 1 });
      const ctx = createMockContext({ errors: searchStudies.errors });
      const result = await searchStudies.handler(
        searchStudies.input!.parse({
          conditionQuery: 'diabetes',
          geoFilter: seattleGeo,
          fields: ['NCTId', 'LocationCity', 'LocationGeoPoint'],
        }),
        ctx,
      );

      // structuredContent: full re-ranked array, nearest first, annotated.
      const locs = (
        result.studies[0] as {
          protocolSection: {
            contactsLocationsModule: { locations: Array<{ city?: string; distanceMi?: number }> };
          };
        }
      ).protocolSection.contactsLocationsModule.locations;
      expect(locs.map((l) => l.city)).toEqual(['Seattle', 'Boston']);
      expect(locs[0]!.distanceMi).toBeCloseTo(0, 0);

      // content[]: both sites, nearest first, with distance.
      const text = renderText(result);
      const seattleIdx = text.indexOf('Seattle');
      const bostonIdx = text.indexOf('Boston');
      expect(seattleIdx).toBeGreaterThan(-1);
      expect(bostonIdx).toBeGreaterThan(seattleIdx);
      expect(text).toContain('0.0 mi');
    });

    it('explicit fields: repeated secondaryIdInfos entries stay attributed to their own entry in content[] (#86)', async () => {
      // NCT03722472 registers two secondary IDs with overlapping-but-not-identical
      // leaf sets — entry [0] has a `domain` and no `link`, entry [1] the reverse.
      // content[] rendered one four-line record splicing both entries together.
      const trimmed = {
        protocolSection: {
          identificationModule: {
            nctId: 'NCT03722472',
            secondaryIdInfos: [
              { id: 'DMID 17-0104', type: 'OTHER', domain: 'NIH/NIAID/DMID' },
              {
                id: '272201400041C-0-0-1',
                type: 'NIH',
                link: 'https://reporter.nih.gov/quickSearch/272201400041C-0-0-1',
              },
            ],
          },
        },
      };
      mockService.searchStudies.mockResolvedValue({ studies: [trimmed], totalCount: 1 });
      const ctx = createMockContext({ errors: searchStudies.errors });
      const result = await searchStudies.handler(
        searchStudies.input!.parse({
          nctIds: ['NCT03722472'],
          fields: [
            'NCTId',
            'SecondaryId',
            'SecondaryIdType',
            'SecondaryIdDomain',
            'SecondaryIdLink',
          ],
          pageSize: 1,
          includeUnknownEnrollment: true,
        }),
        ctx,
      );

      // structuredContent carries both entries untouched.
      const infos = (
        result.studies[0] as {
          protocolSection: {
            identificationModule: {
              secondaryIdInfos: Array<{ id?: string; domain?: string; link?: string }>;
            };
          };
        }
      ).protocolSection.identificationModule.secondaryIdInfos;
      expect(infos.map((i) => i.id)).toEqual(['DMID 17-0104', '272201400041C-0-0-1']);

      // content[] carries every leaf, each attributed to its originating entry.
      const text = renderText(result);
      expect(text).toContain('Secondary Id Infos[0] > Id: DMID 17-0104');
      expect(text).toContain('Secondary Id Infos[0] > Type: OTHER');
      expect(text).toContain('Secondary Id Infos[0] > Domain: NIH/NIAID/DMID');
      expect(text).toContain('Secondary Id Infos[1] > Id: 272201400041C-0-0-1');
      expect(text).toContain('Secondary Id Infos[1] > Type: NIH');
      expect(text).toContain(
        'Secondary Id Infos[1] > Link: https://reporter.nih.gov/quickSearch/272201400041C-0-0-1',
      );
      // No unattributed line — entry [1]'s link never rides under entry [0].
      expect(text).not.toMatch(/Secondary Id Infos > /);
    });

    it('explicit fields: the two browse modules render under distinct labels in content[] (#104)', async () => {
      // NCT02271776 carries meshes in both browse modules. Both arrays are named
      // `meshes` and both leaves are `term`, so the two-segment label window
      // rendered every line as `Meshes[i] > Term` — values stayed distinct and
      // separated, but a content[]-only reader could not tell which module a
      // given line came from.
      const trimmed = {
        protocolSection: { identificationModule: { nctId: 'NCT02271776' } },
        derivedSection: {
          conditionBrowseModule: {
            meshes: [
              { term: 'Obesity' },
              { term: 'Diabetes Mellitus, Type 2' },
              { term: 'Insulin Resistance' },
            ],
          },
          interventionBrowseModule: {
            meshes: [{ term: "4'-galactooligosaccharide" }, { term: 'maltodextrin' }],
          },
        },
      };
      mockService.searchStudies.mockResolvedValue({ studies: [trimmed], totalCount: 1 });
      const ctx = createMockContext({ errors: searchStudies.errors });
      const result = await searchStudies.handler(
        searchStudies.input!.parse({
          nctIds: ['NCT02271776'],
          fields: ['NCTId', 'ConditionMeshTerm', 'InterventionMeshTerm'],
          pageSize: 1,
        }),
        ctx,
      );

      const text = renderText(result);
      expect(text).toContain('Condition Browse > Meshes[0] > Term: Obesity');
      expect(text).toContain('Condition Browse > Meshes[2] > Term: Insulin Resistance');
      expect(text).toContain("Intervention Browse > Meshes[0] > Term: 4'-galactooligosaccharide");
      expect(text).toContain('Intervention Browse > Meshes[1] > Term: maltodextrin');
      // No line renders under the ambiguous label the two modules used to share.
      expect(text).not.toMatch(/^\s*Meshes\[\d+] > Term:/m);
    });

    it('explicit fields: a long string leaf (BriefSummary) renders unclipped in content[], matching structuredContent (#89)', async () => {
      // A 543-char summary — the reported NCT00225888 length. structuredContent
      // carries it whole; content[] must too, not a 200-char slice with an ellipsis.
      const longSummary = `The purpose of this study is ${'y'.repeat(520)}`;
      expect(longSummary.length).toBeGreaterThan(500);
      const trimmed = {
        protocolSection: {
          identificationModule: { nctId: 'NCT00225888', briefTitle: 'Food photography study' },
          descriptionModule: { briefSummary: longSummary },
        },
      };
      mockService.searchStudies.mockResolvedValue({ studies: [trimmed], totalCount: 1 });
      const ctx = createMockContext({ errors: searchStudies.errors });
      const result = await searchStudies.handler(
        searchStudies.input!.parse({
          conditionQuery: 'Type 2 Diabetes',
          fields: ['NCTId', 'BriefTitle', 'BriefSummary'],
        }),
        ctx,
      );

      // structuredContent carries the full summary (upstream-trimmed record passes through).
      const sc = result.studies[0] as {
        protocolSection: { descriptionModule: { briefSummary: string } };
      };
      expect(sc.protocolSection.descriptionModule.briefSummary).toBe(longSummary);

      // content[] renders it whole — no 200-char clip, no truncation ellipsis.
      const text = renderText(result);
      expect(text).toContain(longSummary);
      expect(text).not.toContain('…');
    });

    // The exclusion set suppressed three whole subtrees from the field dump
    // while the dedicated renderers covered only some of their leaves, so every
    // uncovered leaf was dropped from content[] despite being explicitly
    // requested. Values here are chosen not to collide with any other rendered
    // string — the parity walker is a literal-substring check, so a colliding
    // value passes while the leaf is never actually rendered.
    describe('explicitly requested leaves under a partly-rendered prefix (#120)', () => {
      const projection = () => ({
        protocolSection: {
          identificationModule: { nctId: 'NCT07770001', briefTitle: 'Renal cohort study' },
          designModule: { enrollmentInfo: { count: 4821, type: 'ESTIMATED' } },
          sponsorCollaboratorsModule: {
            leadSponsor: { name: 'Zephyr Biosciences', class: 'INDUSTRY' },
          },
          contactsLocationsModule: {
            locations: [
              {
                facility: 'Larkspur Research Center',
                city: 'Emeryville',
                state: 'California',
                country: 'United States',
                zip: '94608',
                contacts: [
                  {
                    name: 'Marisol Okonkwo',
                    phone: '555-0142',
                    email: 'okonkwo@larkspur.example',
                    role: 'STUDY_COORDINATOR',
                  },
                ],
              },
            ],
          },
        },
      });

      const runWithFields = async (fields: string[], study: unknown = projection()) => {
        mockService.searchStudies.mockResolvedValue({ studies: [study], totalCount: 1 });
        const ctx = createMockContext({ errors: searchStudies.errors });
        return await searchStudies.handler(
          searchStudies.input!.parse({ nctIds: ['NCT07770001'], fields, pageSize: 1 }),
          ctx,
        );
      };

      it('renders every requested leaf under its own label, with no parity gap', async () => {
        const result = await runWithFields([
          'NCTId',
          'BriefTitle',
          'EnrollmentCount',
          'EnrollmentType',
          'LeadSponsorName',
          'LeadSponsorClass',
          'LocationFacility',
          'LocationCity',
          'LocationState',
          'LocationCountry',
          'LocationZip',
          'LocationContactName',
          'LocationContactPhone',
          'LocationContactEMail',
          'LocationContactRole',
        ]);
        const text = renderText(result);

        expect(text).toContain('Enrollment > Type: ESTIMATED');
        expect(text).toContain('Lead Sponsor > Class: INDUSTRY');
        expect(text).toContain(
          'United States, 94608\n      Contact: Marisol Okonkwo | STUDY_COORDINATOR | 555-0142 | okonkwo@larkspur.example',
        );
        expect(text).not.toMatch(/ > (Zip|Contacts)/);
        // The leaves the dedicated renderers already cover stay where they are.
        expect(text).toContain('N=4821');
        expect(text).toContain('Zephyr Biosciences');
        expect(text).toContain('Larkspur Research Center, Emeryville, California, United States');
        expect(missingLeaves(result, text)).toEqual([]);
      });

      it('surfaces the requested leaf, not just the companion upstream bundles along', async () => {
        // Asking for LeadSponsorClass alone still returns leadSponsor.name from
        // upstream; the renderer used to show that unrequested half and drop the
        // requested one.
        const result = await runWithFields(['NCTId', 'LeadSponsorClass']);
        const text = renderText(result);
        expect(text).toContain('Lead Sponsor > Class: INDUSTRY');
        expect(missingLeaves(result, text)).toEqual([]);
      });

      it('surfaces EnrollmentType requested without EnrollmentCount', async () => {
        const result = await runWithFields(['NCTId', 'EnrollmentType']);
        const text = renderText(result);
        expect(text).toContain('Enrollment > Type: ESTIMATED');
        expect(missingLeaves(result, text)).toEqual([]);
      });

      it('attributes nested contacts to their own site when several sites carry several contacts', async () => {
        const multiSite = {
          protocolSection: {
            identificationModule: { nctId: 'NCT07770002' },
            contactsLocationsModule: {
              locations: [
                {
                  facility: 'Larkspur Research Center',
                  city: 'Emeryville',
                  zip: '94608',
                  contacts: [
                    { name: 'Marisol Okonkwo', phone: '555-0142' },
                    { name: 'Tobias Ferreira', phone: '555-0143' },
                  ],
                },
                {
                  facility: 'Windward Clinical',
                  city: 'Asheville',
                  zip: '28801',
                  contacts: [
                    { name: 'Priya Raghunathan', phone: '555-0144' },
                    { name: 'Desmond Achebe', phone: '555-0145' },
                  ],
                },
              ],
            },
          },
        };
        const result = await runWithFields(
          ['NCTId', 'LocationFacility', 'LocationCity', 'LocationZip', 'LocationContactName'],
          multiSite,
        );
        const text = renderText(result);

        // Each site's ZIP and each contact stay attributed to the site they
        // belong to — a flat label would splice two sites' staff together.
        expect(text.split('  Locations (2):\n')[1]?.split('\n')).toEqual([
          '    - Larkspur Research Center, Emeryville, 94608',
          '      Contact: Marisol Okonkwo | 555-0142',
          '      Contact: Tobias Ferreira | 555-0143',
          '    - Windward Clinical, Asheville, 28801',
          '      Contact: Priya Raghunathan | 555-0144',
          '      Contact: Desmond Achebe | 555-0145',
        ]);
        expect(missingLeaves(result, text)).toEqual([]);
      });

      it.each([
        ['LocationZip', { zip: '00842' }, '00842'],
        [
          'LocationContactPhoneExt',
          { contacts: [{}, { phoneExt: '042' }] },
          '(unnamed site)\n      Contact: ext. 042',
        ],
        [
          'LocationContactEMail',
          { contacts: [{ email: 'a@example.invalid' }] },
          '(unnamed site)\n      Contact: a@example.invalid',
        ],
        [
          'LocationContact',
          { contacts: [{ phone: '555', phoneExt: '19' }] },
          '(unnamed site)\n      Contact: 555 ext. 19',
        ],
      ] as const)(
        'renders sparse %s alone without empty contact lines (#226)',
        async (field, site, expected) => {
          const record = { protocolSection: { contactsLocationsModule: { locations: [site] } } };
          const result = await runWithFields([field], record);
          expect(result.studies).toEqual([record]);
          expect(renderText(result).split('  Locations (1):\n')[1]).toBe(`    - ${expected}`);
        },
      );

      it('keeps contacts with their sorted sites and preserves unknown leaves (#226)', async () => {
        const far = { zip: '01801', contacts: [{ name: 'Remote' }] };
        const near = {
          zip: '98101',
          status: 'RECRUITING',
          geoPoint: { lat: 47.6062, lon: -122.3321 },
          contacts: [{ name: 'Local\nteam', extra: 'retained' }, { role: 'CONTACT' }],
        };
        mockService.searchStudies.mockResolvedValue({
          studies: [{ protocolSection: { contactsLocationsModule: { locations: [far, near] } } }],
        });
        const result = await runToolContract(searchStudies, {
          fields: ['Location'],
          geoFilter: seattleGeo,
        });
        expect(result.structuredContent).toMatchObject({
          requestedFields: ['Location'],
          studies: [
            {
              protocolSection: {
                contactsLocationsModule: { locations: [{ ...near, distanceMi: 0 }, far] },
              },
            },
          ],
        });
        const text = (result.content as { text: string }[])[0]!.text;
        expect(text).toContain(
          '    - 98101 [RECRUITING] (0.0 mi) @47.6062,-122.3321\n      Contact: Local team\n      Contact: CONTACT\n    - 01801\n      Contact: Remote',
        );
        expect(text).toContain('Extra: retained');
        expect(text.match(/Contact:/g)).toHaveLength(3);
      });

      it('leaves the default no-fields index rendering untouched', async () => {
        // The exclusion set governs the requested-fields renderer only; the
        // compact index must render exactly as it did before.
        mockService.searchStudies.mockResolvedValue({
          studies: [projection()],
          totalCount: 1,
        });
        const ctx = createMockContext({ errors: searchStudies.errors });
        const result = await searchStudies.handler(
          searchStudies.input!.parse({ conditionQuery: 'renal' }),
          ctx,
        );
        const text = renderText(result);

        expect(text).toBe(
          [
            'Found 1 study (1 total matching)',
            '- **NCT07770001**: Renal cohort study',
            '  N=4821 | Zephyr Biosciences',
            '  Site: Larkspur Research Center, Emeryville, California, United States',
          ].join('\n'),
        );
      });
    });
  });

  // The results workflow gates on hasResults and timeline questions need the
  // start / primary-completion dates, so the default index carries all three —
  // read from the full record the default search already fetches. Every case
  // runs the real pipeline (input parse → handler → output parse → format).
  describe('compact index — results flag and key dates (#139)', () => {
    const record = (
      nctId: string,
      statusModule: Record<string, unknown>,
      hasResults?: boolean,
    ) => ({
      protocolSection: {
        identificationModule: { nctId, briefTitle: `Study ${nctId}` },
        statusModule: { overallStatus: 'COMPLETED', ...statusModule },
      } as Record<string, unknown>,
      ...(hasResults === undefined ? {} : { hasResults }),
    });

    const run = async (studies: unknown[], input: Record<string, unknown> = {}) => {
      mockService.searchStudies.mockResolvedValue({ studies, totalCount: studies.length });
      const result = await runToolContract(
        searchStudies,
        { conditionQuery: 'diabetes', ...input },
        { context: { errors: searchStudies.errors } },
      );
      expect(result.isError).toBeFalsy();
      const structured = result.structuredContent as { studies: Record<string, unknown>[] };
      const text = (result.content as Array<{ type: string; text?: string }>)
        .filter((b) => b.type === 'text')
        .map((b) => b.text ?? '')
        .join('\n');
      return { structured, text };
    };

    it('carries hasResults and both dates on the default index, verbatim, in both channels', async () => {
      const { structured, text } = await run([
        record(
          'NCT02000001',
          {
            startDateStruct: { date: '2016-02', type: 'ACTUAL' },
            primaryCompletionDateStruct: { date: '2017-11-01', type: 'ACTUAL' },
          },
          true,
        ),
      ]);
      expect(structured.studies[0]).toEqual({
        nctId: 'NCT02000001',
        briefTitle: 'Study NCT02000001',
        overallStatus: 'COMPLETED',
        hasResults: true,
        startDate: '2016-02',
        primaryCompletionDate: '2017-11-01',
      });
      expect(text).toContain(
        '- **NCT02000001**: Study NCT02000001 [COMPLETED]\n  results posted | start 2016-02 | primary completion 2017-11-01',
      );
      expect(missingLeaves(structured, text)).toEqual([]);
    });

    it('renders hasResults=false as "no results", never as "results posted"', async () => {
      const { structured, text } = await run([record('NCT02000002', {}, false)]);
      expect(structured.studies[0]?.hasResults).toBe(false);
      expect(text).toContain('  no results');
      expect(text).not.toContain('results posted');
    });

    it('omits every new key and meta segment when the record publishes none of them', async () => {
      const { structured, text } = await run([record('NCT02000003', {})]);
      expect(structured.studies[0]).toEqual({
        nctId: 'NCT02000003',
        briefTitle: 'Study NCT02000003',
        overallStatus: 'COMPLETED',
      });
      expect(text).not.toMatch(/results|start |primary completion/);
    });

    it('omits a date whose struct carries no date string (type-only struct)', async () => {
      const { structured, text } = await run([
        record('NCT02000004', {
          startDateStruct: { type: 'ESTIMATED' },
          primaryCompletionDateStruct: { date: '2031-06' },
        }),
      ]);
      expect(structured.studies[0]).not.toHaveProperty('startDate');
      expect(structured.studies[0]?.primaryCompletionDate).toBe('2031-06');
      expect(text).not.toContain('start ');
      expect(text).toContain('primary completion 2031-06');
    });

    it('keeps each study’s flag and dates attributed to its own entry across a mixed page', async () => {
      const { structured, text } = await run([
        record('NCT02000011', { startDateStruct: { date: '2004-10' } }, true),
        record('NCT02000012', {}),
        record('NCT02000013', { primaryCompletionDateStruct: { date: '2010-01-01' } }, false),
      ]);
      expect(
        structured.studies.map((s) => [s.hasResults, s.startDate, s.primaryCompletionDate]),
      ).toEqual([
        [true, '2004-10', undefined],
        [undefined, undefined, undefined],
        [false, undefined, '2010-01-01'],
      ]);
      // The study list ends where the Search Criteria trailer begins.
      const blocks = text.split('\n\n')[0]!.split('\n- **').slice(1);
      expect(blocks).toHaveLength(3);
      expect(blocks[0]).toContain('results posted | start 2004-10');
      expect(blocks[0]).not.toContain('primary completion');
      expect(blocks[1]).not.toMatch(/results|start |primary completion/);
      expect(blocks[2]).toContain('no results | primary completion 2010-01-01');
      expect(blocks[2]).not.toContain('start ');
      expect(missingLeaves(structured, text)).toEqual([]);
    });

    it('appends the new segments after the existing meta line fields', async () => {
      const study = record('NCT02000021', { startDateStruct: { date: '2019-03-15' } }, true);
      Object.assign(study.protocolSection, {
        designModule: { phases: ['PHASE2'], enrollmentInfo: { count: 40 } },
        sponsorCollaboratorsModule: { leadSponsor: { name: 'Acme Health' } },
        conditionsModule: { conditions: ['Asthma'] },
      });
      const { text } = await run([study]);
      expect(text).toContain(
        '  PHASE2 | N=40 | Acme Health | Asthma | results posted | start 2019-03-15',
      );
    });

    it('asks for its two dates and the results flag on the default path', async () => {
      await run([record('NCT02000031', {}, true)]);
      expect(mockService.searchStudies).toHaveBeenCalledTimes(1);
      expect(mockService.searchStudies.mock.calls[0]?.[0]?.fields).toEqual(
        expect.arrayContaining(['HasResults', 'StartDate', 'PrimaryCompletionDate']),
      );
    });

    it('describes the new index keys and the HasResults advanced filter', () => {
      const out = searchStudies.output!.shape as Record<string, { description?: string }>;
      for (const key of ['hasResults', 'startDate', 'primaryCompletionDate'])
        expect(out.studies?.description).toContain(key);
      const input = searchStudies.input!.shape as Record<string, { description?: string }>;
      expect(input.advancedFilter?.description).toContain('AREA[HasResults]true');
    });

    it('leaves the explicit-fields render unchanged — no index meta segments are added', async () => {
      const { text } = await run(
        [
          record(
            'NCT02000041',
            {
              startDateStruct: { date: '2016-02', type: 'ACTUAL' },
              primaryCompletionDateStruct: { date: '2017-11-01', type: 'ACTUAL' },
            },
            true,
          ),
        ],
        {
          fields: [
            'NCTId',
            'BriefTitle',
            'OverallStatus',
            'StartDate',
            'PrimaryCompletionDate',
            'HasResults',
          ],
        },
      );
      expect(text.split('\n\n')[0]).toBe(
        [
          'Found 1 study (1 total matching)',
          'Requested fields: NCTId, BriefTitle, OverallStatus, StartDate, PrimaryCompletionDate, HasResults',
          '- **NCT02000041**: Study NCT02000041 [COMPLETED]',
          '  Start Date > Date: 2016-02',
          '  Start Date > Type: ACTUAL',
          '  Primary Completion Date > Date: 2017-11-01',
          '  Primary Completion Date > Type: ACTUAL',
          '  Has Results: true',
        ].join('\n'),
      );
    });
  });

  // A study's recruiting status says nothing about the one site the index shows:
  // NCT06590467 is RECRUITING while its Seattle site is NOT_YET_RECRUITING. The
  // compact index carries that site's own status, read from the full record the
  // default search already fetches. Every case runs the real pipeline.
  describe('compact index — the nearest or lead site carries its status (#173)', () => {
    const seattleGeo = 'distance(47.6062,-122.3321,50mi)';

    type Site = {
      city?: string;
      country?: string;
      facility?: string;
      geoPoint?: { lat: number; lon: number };
      state?: string;
      status?: string;
    };

    const study = (nctId: string, overallStatus: string, locations: Site[]) => ({
      protocolSection: {
        identificationModule: { nctId, briefTitle: `Study ${nctId}` },
        statusModule: { overallStatus },
        contactsLocationsModule: { locations },
      },
    });

    /** University of Washington Medical Center, geocoded upstream to the Seattle centroid. */
    const uwSite: Site = {
      facility: 'University of Washington Medical Center',
      city: 'Seattle',
      state: 'Washington',
      country: 'United States',
      status: 'NOT_YET_RECRUITING',
      geoPoint: { lat: 47.60621, lon: -122.33207 },
    };

    /**
     * NCT06590467's shape: 36 sites, the registered lead far from Seattle and
     * the Seattle site part-way down the list, so only the proximity re-rank
     * makes it the nearest.
     */
    const nct06590467 = () =>
      study('NCT06590467', 'RECRUITING', [
        {
          facility: 'Mayo Clinic',
          city: 'Rochester',
          state: 'Minnesota',
          country: 'United States',
          status: 'ACTIVE_NOT_RECRUITING',
          geoPoint: { lat: 44.02163, lon: -92.4699 },
        },
        ...Array.from({ length: 17 }, (_, i) => ({
          facility: `Filler Site ${i}`,
          city: 'Philadelphia',
          state: 'Pennsylvania',
          country: 'United States',
          status: 'RECRUITING',
          geoPoint: { lat: 39.95233, lon: -75.16379 },
        })),
        uwSite,
        ...Array.from({ length: 17 }, (_, i) => ({
          facility: `Filler Site ${i + 17}`,
          city: 'Houston',
          state: 'Texas',
          country: 'United States',
          status: 'RECRUITING',
          geoPoint: { lat: 29.76328, lon: -95.36327 },
        })),
      ]);

    const run = async (studies: unknown[], input: Record<string, unknown> = {}) => {
      mockService.searchStudies.mockResolvedValue({ studies, totalCount: studies.length });
      const result = await runToolContract(searchStudies, input, {
        context: { errors: searchStudies.errors },
      });
      expect(result.isError).toBeFalsy();
      const structured = result.structuredContent as { studies: Record<string, unknown>[] };
      const text = (result.content as Array<{ type: string; text?: string }>)
        .filter((b) => b.type === 'text')
        .map((b) => b.text ?? '')
        .join('\n');
      return { structured, text };
    };

    /** Every compact-index site line, in study order. */
    const siteLines = (text: string) =>
      text.split('\n').filter((line) => /^ {2}(Nearest site|Site): /.test(line));

    it('carries the nearest site’s own status under geoFilter, after the re-rank, on both channels', async () => {
      const { structured, text } = await run([nct06590467()], {
        statusFilter: 'RECRUITING',
        geoFilter: seattleGeo,
      });
      expect(structured.studies[0]?.overallStatus).toBe('RECRUITING');
      expect(structured.studies[0]?.locations).toEqual({
        total: 36,
        nearest: {
          facility: 'University of Washington Medical Center',
          city: 'Seattle',
          state: 'Washington',
          country: 'United States',
          status: 'NOT_YET_RECRUITING',
          // 0.0016 mi from the center, carried to the tenth the text renders.
          distanceMi: 0,
        },
      });
      expect(siteLines(text)).toEqual([
        '  Nearest site: University of Washington Medical Center, Seattle, Washington, United States [NOT_YET_RECRUITING] (0.0 mi from geoFilter center of 36 sites)',
      ]);
      expect(mockService.searchStudies).toHaveBeenCalledTimes(1);
      expect(mockService.searchStudies.mock.calls[0]?.[0]?.fields).toEqual(
        expect.arrayContaining(['LocationStatus', 'LocationGeoPoint']),
      );
      expect(mockService.searchStudies.mock.calls[0]?.[0]?.filterGeo).toBe(seattleGeo);
    });

    it('carries the lead site’s status without geoFilter', async () => {
      const { structured, text } = await run([nct06590467()], { statusFilter: 'RECRUITING' });
      expect(structured.studies[0]?.locations).toEqual({
        total: 36,
        nearest: {
          facility: 'Mayo Clinic',
          city: 'Rochester',
          state: 'Minnesota',
          country: 'United States',
          status: 'ACTIVE_NOT_RECRUITING',
        },
      });
      expect(siteLines(text)).toEqual([
        '  Site: Mayo Clinic, Rochester, Minnesota, United States [ACTIVE_NOT_RECRUITING] (1 of 36 sites)',
      ]);
      expect(mockService.searchStudies.mock.calls[0]?.[0]?.fields).toContain('LocationStatus');
    });

    it('reads the bracket as literal text, not Markdown', async () => {
      const { text } = await run([nct06590467()], { geoFilter: seattleGeo });
      expect(readMarkdown(text)).toContain(
        'Nearest site: University of Washington Medical Center, Seattle, Washington, United States [NOT_YET_RECRUITING] (0.0 mi from geoFilter center of 36 sites)',
      );
    });

    it('gives a site that publishes no status no key and no bracket, with or without geoFilter', async () => {
      // NCT01452594 (COMPLETED): its one site, like every site on a COMPLETED
      // page, publishes no status.
      const rockefeller = study('NCT01452594', 'COMPLETED', [
        {
          facility: 'The Rockefeller University',
          city: 'New York',
          state: 'New York',
          country: 'United States',
          geoPoint: { lat: 40.71427, lon: -74.00597 },
        },
      ]);

      const lead = await run([rockefeller]);
      expect(lead.structured.studies[0]?.locations).toEqual({
        total: 1,
        nearest: {
          facility: 'The Rockefeller University',
          city: 'New York',
          state: 'New York',
          country: 'United States',
        },
      });
      expect(siteLines(lead.text)).toEqual([
        '  Site: The Rockefeller University, New York, New York, United States',
      ]);

      const near = await run([rockefeller], { geoFilter: 'distance(40.71427,-74.00597,25mi)' });
      const nearest = (near.structured.studies[0]!.locations as { nearest: object }).nearest;
      expect(nearest).not.toHaveProperty('status');
      expect(nearest).toHaveProperty('distanceMi');
      expect(siteLines(near.text)).toEqual([
        '  Nearest site: The Rockefeller University, New York, New York, United States (0.0 mi from geoFilter center)',
      ]);
    });

    it('keeps each status with its own study across a page of mixed site shapes', async () => {
      const { structured, text } = await run([
        study('NCT07000001', 'RECRUITING', [
          {
            facility: 'North Clinic',
            city: 'Portland',
            country: 'United States',
            status: 'SUSPENDED',
          },
          {
            facility: 'South Clinic',
            city: 'Eugene',
            country: 'United States',
            status: 'RECRUITING',
          },
        ]),
        study('NCT07000002', 'RECRUITING', [{ city: 'Lyon', country: 'France' }]),
        // A site upstream names by status alone still reaches content[].
        study('NCT07000003', 'RECRUITING', [{ status: 'WITHDRAWN' }, { city: 'Oslo' }]),
      ]);
      expect(structured.studies.map((s) => s.locations)).toEqual([
        {
          total: 2,
          nearest: {
            facility: 'North Clinic',
            city: 'Portland',
            country: 'United States',
            status: 'SUSPENDED',
          },
        },
        { total: 1, nearest: { city: 'Lyon', country: 'France' } },
        { total: 2, nearest: { status: 'WITHDRAWN' } },
      ]);
      expect(siteLines(text)).toEqual([
        '  Site: North Clinic, Portland, United States [SUSPENDED] (1 of 2 sites)',
        '  Site: Lyon, France',
        '  Site: (unnamed site) [WITHDRAWN] (1 of 2 sites)',
      ]);
      expect(missingLeaves(structured, text)).toEqual([]);
    });

    it('leaves requested-fields mode unchanged — every site, its status, no nearest summary', async () => {
      const trimmed = {
        protocolSection: {
          identificationModule: { nctId: 'NCT06590467' },
          contactsLocationsModule: {
            locations: [
              { facility: 'Mayo Clinic', city: 'Rochester', status: 'ACTIVE_NOT_RECRUITING' },
              { facility: 'University of Washington Medical Center', city: 'Seattle' },
            ],
          },
        },
      };
      const { structured, text } = await run([structuredClone(trimmed)], {
        fields: ['NCTId', 'LocationFacility', 'LocationCity', 'LocationStatus'],
      });
      expect(structured.studies[0]).toEqual(trimmed);
      expect(text.split('\n\n')[0]).toBe(
        [
          'Found 1 study (1 total matching)',
          'Requested fields: NCTId, LocationFacility, LocationCity, LocationStatus',
          '- **NCT06590467**',
          '  Locations (2):',
          '    - Mayo Clinic, Rochester [ACTIVE_NOT_RECRUITING]',
          '    - University of Washington Medical Center, Seattle',
        ].join('\n'),
      );
    });

    it('names the nearest site’s keys, status included, in the studies description', () => {
      const out = searchStudies.output!.shape as Record<string, { description?: string }>;
      expect(out.studies?.description).toContain(
        '{ total, nearest: { facility, city, state, country, status, distanceMi } }',
      );
    });
  });

  // statusFilter values upstream matches as case-sensitive literals, so the
  // handler canonicalizes each entry before the request: uppercase, separator
  // runs (whitespace, hyphen, underscore) collapsed to one underscore.
  describe('statusFilter case and spacing variants (#140)', () => {
    const STATUSES = [
      'RECRUITING',
      'COMPLETED',
      'ACTIVE_NOT_RECRUITING',
      'NOT_YET_RECRUITING',
      'ENROLLING_BY_INVITATION',
      'SUSPENDED',
      'TERMINATED',
      'WITHDRAWN',
      'UNKNOWN',
      'WITHHELD',
      'NO_LONGER_AVAILABLE',
      'AVAILABLE',
      'APPROVED_FOR_MARKETING',
      'TEMPORARILY_NOT_AVAILABLE',
    ] as const;
    const titleSpaced = (s: string) =>
      s
        .toLowerCase()
        .split('_')
        .map((w) => w[0]!.toUpperCase() + w.slice(1))
        .join(' ');
    const VARIANTS = STATUSES.flatMap((canonical) => [
      [canonical.toLowerCase(), canonical],
      [titleSpaced(canonical), canonical],
      [canonical.toLowerCase().replaceAll('_', '-'), canonical],
      [`  ${canonical.toLowerCase().replaceAll('_', '  ')}\t`, canonical],
      [canonical, canonical],
    ]);

    beforeEach(() => {
      mockService.searchStudies.mockResolvedValue({ studies: [], totalCount: 0 });
    });

    it.each(VARIANTS)('sends %j upstream as %s', async (variant, canonical) => {
      const ctx = createMockContext({ errors: searchStudies.errors });
      await searchStudies.handler(searchStudies.input!.parse({ statusFilter: variant }), ctx);
      expect(mockService.searchStudies).toHaveBeenCalledWith(
        expect.objectContaining({ filterOverallStatus: [canonical] }),
        ctx,
      );
    });

    it('canonicalizes every entry of a mixed array and a stringified array', async () => {
      const ctx = createMockContext({ errors: searchStudies.errors });
      await searchStudies.handler(
        searchStudies.input!.parse({
          statusFilter: ['recruiting', 'Not Yet Recruiting', 'ACTIVE_NOT_RECRUITING'],
        }),
        ctx,
      );
      await searchStudies.handler(
        searchStudies.input!.parse({ statusFilter: '["recruiting","completed"]' }),
        ctx,
      );
      expect(mockService.searchStudies.mock.calls.map((c) => c[0].filterOverallStatus)).toEqual([
        ['RECRUITING', 'NOT_YET_RECRUITING', 'ACTIVE_NOT_RECRUITING'],
        ['RECRUITING', 'COMPLETED'],
      ]);
    });

    it('echoes the canonical value in searchCriteria, keeping the caller’s scalar/list shape', async () => {
      const ctx = createMockContext({ errors: searchStudies.errors });
      await searchStudies.handler(searchStudies.input!.parse({ statusFilter: 'recruiting' }), ctx);
      expect(getEnrichment(ctx).searchCriteria).toMatchObject({ statusFilter: 'RECRUITING' });

      const listCtx = createMockContext({ errors: searchStudies.errors });
      await searchStudies.handler(
        searchStudies.input!.parse({ statusFilter: ['recruiting', 'completed'] }),
        listCtx,
      );
      expect(getEnrichment(listCtx).searchCriteria).toMatchObject({
        statusFilter: ['RECRUITING', 'COMPLETED'],
      });
    });

    it('forwards a value with no canonical match for upstream to reject (enum_invalid stays the service’s)', async () => {
      const ctx = createMockContext({ errors: searchStudies.errors });
      await searchStudies.handler(
        searchStudies.input!.parse({ statusFilter: 'pending review' }),
        ctx,
      );
      expect(mockService.searchStudies).toHaveBeenCalledWith(
        expect.objectContaining({ filterOverallStatus: ['PENDING_REVIEW'] }),
        ctx,
      );
    });

    it('still answers a blank entry with blank_value before any request', async () => {
      const ctx = createMockContext({ errors: searchStudies.errors });
      await expect(
        searchStudies.handler(
          searchStudies.input!.parse({ statusFilter: ['recruiting', ' \t'] }),
          ctx,
        ),
      ).rejects.toMatchObject({ data: { reason: 'blank_value', param: 'statusFilter' } });
      expect(mockService.searchStudies).not.toHaveBeenCalled();
    });
  });

  describe('nctIds case and whitespace variants (#140)', () => {
    beforeEach(() => {
      mockService.searchStudies.mockResolvedValue({ studies: [{}], totalCount: 1 });
    });

    it('canonicalizes a lowercase single ID before the filter and the echo', async () => {
      const ctx = createMockContext({ errors: searchStudies.errors });
      await searchStudies.handler(searchStudies.input!.parse({ nctIds: 'nct03722472' }), ctx);
      expect(mockService.searchStudies).toHaveBeenCalledWith(
        expect.objectContaining({ filterIds: ['NCT03722472'], includeUnknownEnrollment: true }),
        ctx,
      );
      expect(getEnrichment(ctx).searchCriteria).toMatchObject({ nctIds: 'NCT03722472' });
    });

    it('canonicalizes every entry of an ID list', async () => {
      const ctx = createMockContext({ errors: searchStudies.errors });
      await searchStudies.handler(
        searchStudies.input!.parse({ nctIds: [' nct03722472 ', 'Nct06323538', 'NCT01171079'] }),
        ctx,
      );
      expect(mockService.searchStudies).toHaveBeenCalledWith(
        expect.objectContaining({ filterIds: ['NCT03722472', 'NCT06323538', 'NCT01171079'] }),
        ctx,
      );
    });

    it.each(['ABC123', 'nct0372247', 'NCT 03722472', 'NCT0372247X', 'xnct03722472'])(
      'still rejects the malformed ID %j at the schema',
      (nctIds) => {
        expect(() => searchStudies.input!.parse({ nctIds })).toThrow(/NCTxxxxxxxx/);
        expect(() => searchStudies.input!.parse({ nctIds: [nctIds] })).toThrow(/NCTxxxxxxxx/);
      },
    );
  });

  // phaseFilter is interpolated into AREA[Phase]<entry>, so an entry carrying
  // OR / NOT / AREA[] used to reach upstream as an expression and widen the
  // cohort past the phase constraint instead of failing.
  describe('phaseFilter resolves to canonical phases or fails before any request (#144)', () => {
    beforeEach(() => {
      mockService.searchStudies.mockResolvedValue({ studies: [], totalCount: 0 });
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
      ['early_phase1', 'EARLY_PHASE1'],
      ['Early Phase 1', 'EARLY_PHASE1'],
    ])('sends %j as AREA[Phase]%s', async (variant, canonical) => {
      const ctx = createMockContext({ errors: searchStudies.errors });
      await searchStudies.handler(searchStudies.input!.parse({ phaseFilter: variant }), ctx);
      expect(mockService.searchStudies).toHaveBeenCalledWith(
        expect.objectContaining({ filterAdvanced: `AREA[Phase]${canonical}` }),
        ctx,
      );
    });

    it.each(['PHASE2,PHASE3', 'PHASE2|PHASE3', 'phase 2 , Phase3', '["PHASE2","PHASE3"]'])(
      'splits %j into the same OR group a two-entry list sends',
      async (variant) => {
        const ctx = createMockContext({ errors: searchStudies.errors });
        await searchStudies.handler(searchStudies.input!.parse({ phaseFilter: variant }), ctx);
        expect(mockService.searchStudies).toHaveBeenCalledWith(
          expect.objectContaining({
            filterAdvanced: '(AREA[Phase]PHASE2 OR AREA[Phase]PHASE3)',
          }),
          ctx,
        );
      },
    );

    it.each([
      'PHASE3 OR AREA[StudyType]OBSERVATIONAL',
      'PHASE2 OR PHASE3',
      'NOT AREA[StudyType]INTERVENTIONAL',
      'PHASE5',
      '3',
      'PHASE1/PHASE2',
    ])('rejects %j with enum_invalid before any request', async (value) => {
      const ctx = createMockContext({ errors: searchStudies.errors });
      await expect(
        searchStudies.handler(searchStudies.input!.parse({ phaseFilter: value }), ctx),
      ).rejects.toMatchObject({
        code: JsonRpcErrorCode.ValidationError,
        data: {
          reason: 'enum_invalid',
          param: 'phaseFilter',
          value,
          validValues: ['NA', 'EARLY_PHASE1', 'PHASE1', 'PHASE2', 'PHASE3', 'PHASE4'],
        },
      });
      expect(mockService.searchStudies).not.toHaveBeenCalled();
    });

    it('names the offending entry of a list, not the whole list', async () => {
      const ctx = createMockContext({ errors: searchStudies.errors });
      await expect(
        searchStudies.handler(
          searchStudies.input!.parse({
            phaseFilter: ['PHASE3', 'NOT AREA[StudyType]INTERVENTIONAL'],
          }),
          ctx,
        ),
      ).rejects.toMatchObject({
        data: { reason: 'enum_invalid', value: 'NOT AREA[StudyType]INTERVENTIONAL' },
      });
      expect(mockService.searchStudies).not.toHaveBeenCalled();
    });

    it('carries a recovery hint naming the six values, the list form, and advancedFilter', async () => {
      const result = await runToolContract(
        searchStudies,
        { phaseFilter: 'PHASE3 OR AREA[StudyType]OBSERVATIONAL' },
        { context: { errors: searchStudies.errors } },
      );
      expect(result.isError).toBe(true);
      const error = (result.structuredContent as { error: { data: Record<string, unknown> } })
        .error;
      const hint = (error.data.recovery as { hint: string }).hint;
      expect(hint).toContain('NA, EARLY_PHASE1, PHASE1, PHASE2, PHASE3, PHASE4');
      expect(hint).toContain('["PHASE2","PHASE3"]');
      expect(hint).toContain('advancedFilter');
      const text = readMarkdown(
        (result.content as Array<{ text?: string }>).map((b) => b.text).join('\n'),
      );
      expect(text).toContain("'PHASE3 OR AREA[StudyType]OBSERVATIONAL' is not a trial phase");
      expect(text).toContain(`Recovery: ${hint}`);
      expect(mockService.searchStudies).not.toHaveBeenCalled();
    });

    it.each([[','], [['PHASE3', ',']], [['PHASE3', ' ']]])(
      'answers %j with blank_value, never enum_invalid',
      async (phaseFilter) => {
        const ctx = createMockContext({ errors: searchStudies.errors });
        await expect(
          searchStudies.handler(searchStudies.input!.parse({ phaseFilter }), ctx),
        ).rejects.toMatchObject({ data: { reason: 'blank_value', param: 'phaseFilter' } });
        expect(mockService.searchStudies).not.toHaveBeenCalled();
      },
    );

    // Quotes are ignored when an entry is matched to a phase, so an entry of
    // only quotes carries no content — as find_eligible judges it (#145).
    it.each([['""'], ['" "'], ['​'], [['PHASE3', '""']]])(
      'answers the content-less entry %j with blank_value, never enum_invalid',
      async (phaseFilter) => {
        const ctx = createMockContext({ errors: searchStudies.errors });
        await expect(
          searchStudies.handler(searchStudies.input!.parse({ phaseFilter }), ctx),
        ).rejects.toMatchObject({ data: { reason: 'blank_value', param: 'phaseFilter' } });
        expect(mockService.searchStudies).not.toHaveBeenCalled();
      },
    );

    it('names the caller’s whole entry when a split fragment names no phase', async () => {
      const ctx = createMockContext({ errors: searchStudies.errors });
      await expect(
        searchStudies.handler(
          searchStudies.input!.parse({ phaseFilter: 'RANGE[PHASE1,PHASE3]' }),
          ctx,
        ),
      ).rejects.toMatchObject({
        message: expect.stringContaining("'RANGE[PHASE1,PHASE3]' is not a trial phase"),
        data: { reason: 'enum_invalid', param: 'phaseFilter', value: 'RANGE[PHASE1,PHASE3]' },
      });
      expect(mockService.searchStudies).not.toHaveBeenCalled();
    });

    it('echoes the canonical values in searchCriteria, keeping the caller’s scalar/list shape', async () => {
      const scalarCtx = createMockContext({ errors: searchStudies.errors });
      await searchStudies.handler(
        searchStudies.input!.parse({ phaseFilter: 'phase 3' }),
        scalarCtx,
      );
      expect(getEnrichment(scalarCtx).searchCriteria).toMatchObject({ phaseFilter: 'PHASE3' });

      const listCtx = createMockContext({ errors: searchStudies.errors });
      await searchStudies.handler(
        searchStudies.input!.parse({ phaseFilter: ['phase2', 'Phase 3'] }),
        listCtx,
      );
      expect(getEnrichment(listCtx).searchCriteria).toMatchObject({
        phaseFilter: ['PHASE2', 'PHASE3'],
      });

      // A scalar that splits into two phases is echoed as the list it ran as.
      const joinedCtx = createMockContext({ errors: searchStudies.errors });
      await searchStudies.handler(
        searchStudies.input!.parse({ phaseFilter: 'phase2|phase3' }),
        joinedCtx,
      );
      expect(getEnrichment(joinedCtx).searchCriteria).toMatchObject({
        phaseFilter: ['PHASE2', 'PHASE3'],
      });
    });

    it('declares enum_invalid as handler-thrown as well as service-thrown', () => {
      const entry = searchStudies.errors?.find((e) => e.reason === 'enum_invalid');
      expect(entry).toBeDefined();
      expect(entry).not.toHaveProperty('thrownBy');
    });
  });

  // ClinicalTrials.gov's own `fields` parameter is comma- or pipe-delimited, so
  // a caller carrying that convention sends one joined string; no field name
  // contains either delimiter.
  describe('comma- or pipe-joined fields (#152)', () => {
    const studyRow = { protocolSection: { identificationModule: { nctId: 'NCT00000001' } } };

    beforeEach(() => {
      mockService.searchStudies.mockResolvedValue({ studies: [studyRow], totalCount: 1 });
    });

    it.each([
      [['NCTId,BriefTitle'], ['NCTId', 'BriefTitle']],
      [['NCTId|BriefTitle'], ['NCTId', 'BriefTitle']],
      [['NCTId, BriefTitle'], ['NCTId', 'BriefTitle']],
      [['NCTId,'], ['NCTId']],
      ['NCTId,BriefTitle', ['NCTId', 'BriefTitle']],
      ['NCTId', ['NCTId']],
      ['["NCTId","BriefTitle"]', ['NCTId', 'BriefTitle']],
    ])('runs %j as %j through the production argument path', async (fields, split) => {
      const result = await runToolContract(searchStudies, { query: 'baxdrostat', fields });
      expect(result.isError).toBeFalsy();
      expect(mockService.searchStudies).toHaveBeenCalledWith(
        expect.objectContaining({ fields: split }),
        expect.anything(),
      );
      expect(result.structuredContent).toMatchObject({ requestedFields: split });
      const text = (result.content as Array<{ text?: string }>).map((b) => b.text).join('\n');
      // The whole line, so a longer list rendered on content[] cannot satisfy it.
      expect(text.split('\n')).toContain(`Requested fields: ${split.join(', ')}`);
      // The explicit-fields projection: the upstream row passes through untrimmed.
      expect((result.structuredContent as { studies: unknown[] }).studies).toEqual([studyRow]);
    });

    it.each([
      ['a joined entry', ['NCTId,BriefTitle,NCTId'], ['NCTId', 'BriefTitle']],
      ['a list', ['BriefTitle', 'NCTId|BriefTitle'], ['BriefTitle', 'NCTId']],
      ['"NCTId," x1000', ['NCTId,'.repeat(1000)], ['NCTId']],
    ])(
      'sends and echoes %s once per name, in first-seen order',
      async (_label, fields, deduped) => {
        const result = await runToolContract(searchStudies, { query: 'baxdrostat', fields });
        expect(result.isError).toBeFalsy();
        expect(mockService.searchStudies).toHaveBeenCalledWith(
          expect.objectContaining({ fields: deduped }),
          expect.anything(),
        );
        expect(result.structuredContent).toMatchObject({ requestedFields: deduped });
        const text = (result.content as Array<{ text?: string }>).map((b) => b.text).join('\n');
        expect(text).toContain(`Requested fields: ${deduped.join(', ')}\n`);
      },
    );

    it('answers a fields entry of only zero-width characters with blank_value', async () => {
      const result = await runToolContract(
        searchStudies,
        { fields: ['NCTId', '​'] },
        { context: { errors: searchStudies.errors } },
      );
      expect(result.isError).toBe(true);
      expect(
        (result.structuredContent as { error: { data: Record<string, unknown> } }).error.data,
      ).toMatchObject({ reason: 'blank_value', param: 'fields' });
      expect(mockService.searchStudies).not.toHaveBeenCalled();
    });

    it('treats fields: null as omitted — the default compact index', async () => {
      const result = await runToolContract(searchStudies, { query: 'baxdrostat', fields: null });
      expect(result.isError).toBeFalsy();
      expect(mockService.searchStudies).toHaveBeenCalledWith(
        expect.objectContaining({ fixedFields: true }),
        expect.anything(),
      );
      expect(result.structuredContent).not.toHaveProperty('requestedFields');
      expect((result.structuredContent as { studies: unknown[] }).studies).toEqual([
        { nctId: 'NCT00000001' },
      ]);
    });

    it('keeps the framework integer-to-string repair for an entry behind the preprocess', async () => {
      // The framework repairs `[123]` to `["123"]` for a plain z.array(z.string());
      // the preprocess wrapping `fields` must not cost that repair (mcp-ts-core#725).
      const result = await runToolContract(searchStudies, { fields: [123] });
      expect(result.isError).toBeFalsy();
      expect(mockService.searchStudies).toHaveBeenCalledWith(
        expect.objectContaining({ fields: ['123'] }),
        expect.anything(),
      );
    });

    it('still rejects a boolean entry at the schema', async () => {
      const result = await runToolContract(searchStudies, { fields: [true] });
      expect(result.isError).toBe(true);
      expect(
        (result.structuredContent as { error: { data: { reason: string } } }).error.data.reason,
      ).toBe('invalid_arguments');
      expect(mockService.searchStudies).not.toHaveBeenCalled();
    });

    it.each([[[',']], [['NCTId', '']], [[]], [['']], [' ']])(
      'answers %j with blank_value before any request',
      async (fields) => {
        const result = await runToolContract(
          searchStudies,
          { fields },
          { context: { errors: searchStudies.errors } },
        );
        expect(result.isError).toBe(true);
        expect(
          (result.structuredContent as { error: { data: Record<string, unknown> } }).error.data,
        ).toMatchObject({ reason: 'blank_value', param: 'fields' });
        expect(mockService.searchStudies).not.toHaveBeenCalled();
      },
    );

    it('advertises fields as a plain string array', () => {
      const props = (
        searchStudies.input!.toJSONSchema({ io: 'input' }) as {
          properties: Record<string, Record<string, unknown>>;
        }
      ).properties;
      const { description, ...shape } = props.fields!;
      expect(shape).toEqual({ type: 'array', items: { type: 'string' } });
      expect(description).toContain('comma- or pipe-joined');
    });
  });

  /**
   * The service maps a metadata path in `fields` to its piece and spells a
   * relevance sort as upstream accepts it (#184, #189); the mechanism is tabled
   * at the service seam. The handler passes both through as written.
   */
  describe('metadata paths in fields and relevance sorts (#184, #189)', () => {
    const studyRow = { protocolSection: { identificationModule: { nctId: 'NCT00000001' } } };

    beforeEach(() => {
      mockService.searchStudies.mockResolvedValue({ studies: [studyRow], totalCount: 1 });
    });

    it('hands a fields path and a bare relevance sort to the service as written', async () => {
      const paths = [
        'protocolSection.identificationModule.nctId',
        'protocolSection.statusModule.overallStatus',
      ];
      const result = await runToolContract(searchStudies, {
        query: 'type 2 diabetes mobile app',
        fields: paths,
        sort: 'relevance',
      });

      expect(result.isError).toBeFalsy();
      expect(mockService.searchStudies).toHaveBeenCalledWith(
        expect.objectContaining({ fields: paths, sort: 'relevance' }),
        expect.anything(),
      );
      expect(result.structuredContent).toMatchObject({ requestedFields: paths });
      const text = (result.content as Array<{ text?: string }>).map((b) => b.text).join('\n');
      expect(text.split('\n')).toContain(`Requested fields: ${paths.join(', ')}`);
    });

    it('describes the path in fields, what sorts, and the relevance spelling', () => {
      const shape = searchStudies.input!.shape as Record<string, { description?: string }>;
      expect(shape.fields?.description).toContain(
        '("protocolSection.statusModule.overallStatus") is sent as its piece name',
      );
      expect(shape.sort?.description).toContain('Only date and numeric fields sort');
      expect(shape.sort?.description).toContain('a bare "relevance" is sent as "@relevance"');
      expect(shape.sort?.description).not.toContain('to find sortable field names');
      expect(searchStudies.errors?.find((e) => e.reason === 'sort_invalid')?.when).toContain(
        'does not sort on',
      );
    });
  });

  /**
   * The service fits an ID list to one upstream request and names the IDs left
   * out; the handler dedupes before it, echoes only the queried IDs, and
   * carries the remainder on both surfaces.
   */
  describe('nctIds served up to what fits one request (#163)', () => {
    const firstBlock = (result: { content: unknown }) =>
      readMarkdown((result.content as Array<{ text: string }>)[0]!.text);
    type Wire = {
      deferredNctIds?: string[];
      searchCriteria?: { nctIds?: unknown };
      studies: unknown[];
    };

    it('collapses repeats in first-occurrence order before the service sees the list', async () => {
      mockService.searchStudies.mockResolvedValue({ studies: [], totalCount: 0 });
      await runToolContract(searchStudies, {
        nctIds: ['NCT00000002', 'nct00000001', 'NCT00000002', ' NCT00000001 ', 'NCT00000003'],
      });
      expect(mockService.searchStudies).toHaveBeenCalledWith(
        expect.objectContaining({ filterIds: ['NCT00000002', 'NCT00000001', 'NCT00000003'] }),
        expect.anything(),
      );
    });

    it.each([
      { deferred: ids(3, 4), lead: 'Deferred: 3 NCT IDs did not fit', pronoun: 'them' },
      { deferred: ids(1, 6), lead: 'Deferred: 1 NCT ID did not fit', pronoun: 'it' },
    ])(
      'carries $deferred.length deferred ID(s) on both surfaces and echoes only the queried ones',
      async ({ deferred, lead, pronoun }) => {
        mockService.searchStudies.mockResolvedValue({
          studies: [{ protocolSection: { identificationModule: { nctId: 'NCT00000000' } } }],
          totalCount: 1,
          deferredIds: deferred,
        });
        const result = await runToolContract(searchStudies, { nctIds: ids(7) });
        const sc = result.structuredContent as Wire;

        expect(result.isError).toBeFalsy();
        expect(sc.deferredNctIds).toEqual(deferred);
        expect(sc).not.toHaveProperty('deferredIds');
        expect(sc.searchCriteria?.nctIds).toEqual(ids(7 - deferred.length));
        const text = firstBlock(result);
        expect(text.startsWith(lead)).toBe(true);
        expect(text).toContain(
          `Pass ${pronoun} as nctIds in a follow-up call with the same criteria: ${deferred.join(', ')}`,
        );
      },
    );

    it('omits deferredNctIds when the service queried every ID', async () => {
      mockService.searchStudies.mockResolvedValue({ studies: [], totalCount: 0 });
      const result = await runToolContract(searchStudies, { nctIds: ids(2) });
      expect(result.structuredContent).not.toHaveProperty('deferredNctIds');
      expect(firstBlock(result)).not.toContain('Deferred');
      expect((result.structuredContent as Wire).searchCriteria?.nctIds).toEqual(ids(2));
    });

    it.each([
      { path: 'a plain array', args: (list: string[]) => ({ nctIds: list }) },
      {
        path: 'a JSON-stringified array',
        args: (list: string[]) => ({ nctIds: JSON.stringify(list) }),
      },
    ])('accepts exactly 1,000 entries through $path', async ({ args }) => {
      mockService.searchStudies.mockResolvedValue({ studies: [], totalCount: 0 });
      const result = await runToolContract(searchStudies, args(ids(1000)) as never);
      expect(result.isError).toBeFalsy();
      expect(mockService.searchStudies).toHaveBeenCalledWith(
        expect.objectContaining({ filterIds: ids(1000) }),
        expect.anything(),
      );
    });

    type Rejection = { error: { code: number; message: string; data?: { reason?: string } } };

    /**
     * The framework undoes a stringified list only when the repaired call then
     * validates; otherwise it reports the call as sent. Every shape over the
     * ceiling must still name the ceiling, never the single-ID format error.
     */
    it.each([
      {
        path: 'a JSON-stringified array',
        args: (list: string[]) => ({ nctIds: JSON.stringify(list) }),
      },
      {
        path: 'a JSON-stringified array of two distinct IDs padded with repeats',
        args: (list: string[]) => ({
          nctIds: JSON.stringify([list[0], ...list.slice(1).map(() => list[1]!)]),
        }),
      },
    ])('rejects 1,001 entries through $path as the plain array is rejected', async ({ args }) => {
      const plain = (await runToolContract(searchStudies, { nctIds: ids(1001) }))
        .structuredContent as Rejection;
      const result = await runToolContract(searchStudies, args(ids(1001)) as never);
      const { error } = result.structuredContent as Rejection;

      expect(result.isError).toBe(true);
      expect(error.code).toBe(JsonRpcErrorCode.InvalidParams);
      expect(error.data?.reason).toBe('invalid_arguments');
      expect(error.message).toBe(plain.error.message);
      expect(error.message).toContain(
        'nctIds: Too big: expected at most 1000 entries, repeats included (received 1001).',
      );
      expect(error.message).not.toContain('NCTxxxxxxxx');
      expect(mockService.searchStudies).not.toHaveBeenCalled();
    });

    it('advertises the ceiling on the array arm and the deferral in the description', () => {
      const nctIds = (
        searchStudies.input!.toJSONSchema({ io: 'input' }) as {
          properties: Record<
            string,
            { anyOf: Array<Record<string, unknown>>; description: string }
          >;
        }
      ).properties.nctIds!;
      expect(nctIds.anyOf.find((arm) => arm.type === 'array')).toMatchObject({ maxItems: 1000 });
      expect(nctIds.description).toContain('deferredNctIds');
      expect(nctIds.description).toContain('over 1000 entries, repeats included, is rejected');
    });
  });
});
