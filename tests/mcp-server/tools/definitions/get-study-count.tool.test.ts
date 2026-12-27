/**
 * @fileoverview Tests for clinicaltrials_get_study_count tool.
 * @module tests/mcp-server/tools/definitions/get-study-count.tool
 */

import { JsonRpcErrorCode } from '@cyanheads/mcp-ts-core/errors';
import { createMockContext, getEnrichment, runToolContract } from '@cyanheads/mcp-ts-core/testing';
import { beforeEach, describe, expect, it, vi } from 'vitest';

const { mockGetService } = vi.hoisted(() => ({
  mockGetService: vi.fn(),
}));

vi.mock('@/services/clinical-trials/clinical-trials-service.js', () => ({
  getClinicalTrialsService: mockGetService,
}));

import { getStudyCount } from '@/mcp-server/tools/definitions/get-study-count.tool.js';
import { searchStudies } from '@/mcp-server/tools/definitions/search-studies.tool.js';
import { RECOVERY_HINTS } from '@/mcp-server/tools/utils/recovery-hints.js';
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

describe('getStudyCount', () => {
  const mockService = {
    countStudies: vi.fn(),
    getAreaIndex: vi.fn(),
    maxPageSize: 200,
    searchStudies: vi.fn(),
  };

  beforeEach(() => {
    vi.clearAllMocks();
    // No AREA index unless a test supplies one: AREA[] names pass through as written.
    mockService.getAreaIndex.mockResolvedValue(undefined);
    mockGetService.mockReturnValue(mockService as never);
  });

  // Upstream matches AREA[] names case-sensitively; the handler corrects them
  // before the count and echoes the corrected text (#170).
  describe('AREA[] field-name correction (#170)', () => {
    it('counts and echoes every expression in its corrected spelling', async () => {
      mockService.countStudies.mockResolvedValue(64566);
      mockService.getAreaIndex.mockResolvedValue(areaIndex());
      const ctx = createMockContext({ errors: getStudyCount.errors });
      await getStudyCount.handler(
        getStudyCount.input!.parse({
          sponsorQuery: 'AREA[sponsor]Pfizer',
          advancedFilter: 'AREA[overallstatus]RECRUITING',
          phaseFilter: 'PHASE3',
        }),
        ctx,
      );

      expect(mockService.countStudies).toHaveBeenCalledWith(
        expect.objectContaining({
          querySpons: 'AREA[LeadSponsorName]Pfizer',
          filterAdvanced: 'AREA[Phase]PHASE3 AND (AREA[OverallStatus]RECRUITING)',
        }),
        ctx,
      );
      expect(getEnrichment(ctx).searchCriteria).toMatchObject({
        sponsorQuery: 'AREA[LeadSponsorName]Pfizer',
        advancedFilter: 'AREA[OverallStatus]RECRUITING',
      });
    });

    it('counts and echoes an index-only piece off by case in its canonical spelling (#179)', async () => {
      mockService.countStudies.mockResolvedValue(6221);
      const tier = buildExtendedIndex(flattenMetadata(AREA_METADATA), [
        ...indexOnlyNames(INDEXED_METADATA),
        ...searchAreaNames(SEARCH_AREAS),
      ]);
      const extended = vi.fn().mockResolvedValue(tier);
      mockService.getAreaIndex.mockResolvedValue({ ...areaIndex(), extended });
      const ctx = createMockContext({ errors: getStudyCount.errors });
      await getStudyCount.handler(
        getStudyCount.input!.parse({
          advancedFilter: 'AREA[numlocations]RANGE[100,MAX] AND AREA[overallstatus]RECRUITING',
        }),
        ctx,
      );

      const sent = 'AREA[NumLocations]RANGE[100,MAX] AND AREA[OverallStatus]RECRUITING';
      expect(mockService.countStudies).toHaveBeenCalledWith(
        expect.objectContaining({ filterAdvanced: sent }),
        ctx,
      );
      expect(getEnrichment(ctx).searchCriteria).toMatchObject({ advancedFilter: sent });
      expect(extended).toHaveBeenCalledTimes(1);
    });

    it('never asks for the AREA index when no expression names an AREA[] field', async () => {
      mockService.countStudies.mockResolvedValue(1);
      const ctx = createMockContext({ errors: getStudyCount.errors });
      await getStudyCount.handler(
        getStudyCount.input!.parse({ conditionQuery: 'asthma', phaseFilter: 'PHASE3' }),
        ctx,
      );
      expect(mockService.getAreaIndex).not.toHaveBeenCalled();
    });

    it('describes the correction on advancedFilter and the AREA[] failure on field_invalid', () => {
      const shape = getStudyCount.input!.shape as Record<string, { description?: string }>;
      expect(shape.advancedFilter?.description).toContain('only by case (AREA[overallstatus])');
      // #179 extended the correction past the record fields.
      expect(shape.advancedFilter?.description).toContain(
        'an index-only piece such as NumLocations, or a search area such as ConditionSearch',
      );
      expect(shape.advancedFilter?.description).not.toContain('not case-corrected');
      expect(getStudyCount.errors?.find((e) => e.reason === 'field_invalid')?.when).toContain(
        'LeadSponsorName',
      );
    });
  });

  describe('handler', () => {
    it('returns total count from service', async () => {
      mockService.countStudies.mockResolvedValue(42);
      const ctx = createMockContext({ errors: getStudyCount.errors });
      const input = getStudyCount.input!.parse({ conditionQuery: 'diabetes' });
      const result = await getStudyCount.handler(input, ctx);

      expect(result.totalCount).toBe(42);
    });

    it('returns a zero count as 0', async () => {
      mockService.countStudies.mockResolvedValue(0);
      const ctx = createMockContext({ errors: getStudyCount.errors });
      const result = await getStudyCount.handler(getStudyCount.input!.parse({}), ctx);

      expect(result.totalCount).toBe(0);
    });

    it('routes the count through the service count path, never a study search (#160)', async () => {
      // The count path owns countTotal, pageSize, and the NCTId projection; a
      // study search with pageSize 0 fetched ten full studies per count.
      mockService.countStudies.mockResolvedValue(10);
      const ctx = createMockContext({ errors: getStudyCount.errors });
      await getStudyCount.handler(getStudyCount.input!.parse({ query: 'test' }), ctx);

      expect(mockService.countStudies).toHaveBeenCalledTimes(1);
      expect(mockService.countStudies).toHaveBeenCalledWith(
        {
          queryTerm: 'test',
          queryCond: undefined,
          queryIntr: undefined,
          queryLocn: undefined,
          querySpons: undefined,
          queryTitles: undefined,
          queryOutc: undefined,
          filterOverallStatus: undefined,
          filterAdvanced: undefined,
          includeUnknownEnrollment: false,
        },
        ctx,
      );
      expect(mockService.searchStudies).not.toHaveBeenCalled();
    });

    it('echoes populated criteria in enrichment', async () => {
      mockService.countStudies.mockResolvedValue(5);
      const ctx = createMockContext({ errors: getStudyCount.errors });
      const input = getStudyCount.input!.parse({
        conditionQuery: 'cancer',
        statusFilter: 'RECRUITING',
      });
      await getStudyCount.handler(input, ctx);

      const enrichment = getEnrichment(ctx);
      expect(enrichment.searchCriteria).toEqual({
        conditionQuery: 'cancer',
        statusFilter: 'RECRUITING',
        sentinelFilterActive: true,
      });
    });

    it('echoes all provided criteria in enrichment', async () => {
      mockService.countStudies.mockResolvedValue(1);
      const ctx = createMockContext({ errors: getStudyCount.errors });
      const input = getStudyCount.input!.parse({
        query: 'test',
        conditionQuery: 'cancer',
        interventionQuery: 'chemo',
        locationQuery: 'Seattle',
        sponsorQuery: 'NIH',
        titleQuery: 'phase 3',
        outcomeQuery: 'survival',
        statusFilter: 'RECRUITING',
        phaseFilter: 'PHASE3',
        advancedFilter: 'AREA[StudyType]INTERVENTIONAL',
      });
      await getStudyCount.handler(input, ctx);

      const enrichment = getEnrichment(ctx);
      expect(enrichment.searchCriteria).toEqual({
        query: 'test',
        conditionQuery: 'cancer',
        interventionQuery: 'chemo',
        locationQuery: 'Seattle OR AREA[LocationCountry]"Seattle"',
        sponsorQuery: 'NIH',
        titleQuery: 'phase 3',
        outcomeQuery: 'survival',
        statusFilter: 'RECRUITING',
        phaseFilter: 'PHASE3',
        advancedFilter: 'AREA[StudyType]INTERVENTIONAL',
        sentinelFilterActive: true,
      });
    });

    it('echoes sentinelFilterActive by default even with no query criteria (#78)', async () => {
      mockService.countStudies.mockResolvedValue(100);
      const ctx = createMockContext({ errors: getStudyCount.errors });
      await getStudyCount.handler(getStudyCount.input!.parse({}), ctx);

      const enrichment = getEnrichment(ctx);
      expect(enrichment.searchCriteria).toEqual({ sentinelFilterActive: true });
    });

    it('omits sentinelFilterActive when includeUnknownEnrollment=true (#78)', async () => {
      mockService.countStudies.mockResolvedValue(100);
      const ctx = createMockContext({ errors: getStudyCount.errors });
      await getStudyCount.handler(
        getStudyCount.input!.parse({ includeUnknownEnrollment: true }),
        ctx,
      );

      const enrichment = getEnrichment(ctx);
      // Exclusion off and no other criteria → nothing to echo.
      expect(enrichment.searchCriteria).toBeUndefined();
    });

    it('passes phase filter through buildAdvancedFilter', async () => {
      mockService.countStudies.mockResolvedValue(0);
      const ctx = createMockContext({ errors: getStudyCount.errors });
      await getStudyCount.handler(
        getStudyCount.input!.parse({ phaseFilter: ['PHASE1', 'PHASE2'] }),
        ctx,
      );

      expect(mockService.countStudies).toHaveBeenCalledWith(
        expect.objectContaining({
          filterAdvanced: '(AREA[Phase]PHASE1 OR AREA[Phase]PHASE2)',
        }),
        ctx,
      );
    });

    it('groups a joined phaseFilter + advancedFilter so an OR cannot escape the phase (#117)', async () => {
      // Ungrouped, Essie reads this as
      // `(PHASE3 AND INTERVENTIONAL) OR OBSERVATIONAL` and the count swells
      // with phase-less observational studies the caller never asked for.
      mockService.countStudies.mockResolvedValue(0);
      const ctx = createMockContext({ errors: getStudyCount.errors });
      await getStudyCount.handler(
        getStudyCount.input!.parse({
          phaseFilter: 'PHASE3',
          advancedFilter: 'AREA[StudyType]INTERVENTIONAL OR AREA[StudyType]OBSERVATIONAL',
        }),
        ctx,
      );

      expect(mockService.countStudies).toHaveBeenCalledWith(
        expect.objectContaining({
          filterAdvanced:
            'AREA[Phase]PHASE3 AND (AREA[StudyType]INTERVENTIONAL OR AREA[StudyType]OBSERVATIONAL)',
        }),
        ctx,
      );
    });

    it('groups a joined AND-only advancedFilter the same way (#117)', async () => {
      mockService.countStudies.mockResolvedValue(0);
      const ctx = createMockContext({ errors: getStudyCount.errors });
      await getStudyCount.handler(
        getStudyCount.input!.parse({
          phaseFilter: ['PHASE1', 'PHASE2'],
          advancedFilter: 'AREA[StudyType]INTERVENTIONAL',
        }),
        ctx,
      );

      expect(mockService.countStudies).toHaveBeenCalledWith(
        expect.objectContaining({
          filterAdvanced:
            '(AREA[Phase]PHASE1 OR AREA[Phase]PHASE2) AND (AREA[StudyType]INTERVENTIONAL)',
        }),
        ctx,
      );
    });

    it('forwards locationQuery, titleQuery, outcomeQuery to service (#59)', async () => {
      mockService.countStudies.mockResolvedValue(3);
      const ctx = createMockContext({ errors: getStudyCount.errors });
      await getStudyCount.handler(
        getStudyCount.input!.parse({
          locationQuery: 'Boston',
          titleQuery: 'vaccine',
          outcomeQuery: 'mortality',
        }),
        ctx,
      );

      expect(mockService.countStudies).toHaveBeenCalledWith(
        expect.objectContaining({
          queryLocn: 'Boston OR AREA[LocationCountry]"Boston"',
          queryTitles: 'vaccine',
          queryOutc: 'mortality',
        }),
        ctx,
      );
    });

    it('provides notice in enrichment when totalCount is 0', async () => {
      mockService.countStudies.mockResolvedValue(0);
      const ctx = createMockContext({ errors: getStudyCount.errors });
      await getStudyCount.handler(getStudyCount.input!.parse({ conditionQuery: 'xyz' }), ctx);

      const enrichment = getEnrichment(ctx);
      expect(enrichment.notice).toBeDefined();
      expect(enrichment.notice).toContain('Try broader search terms or fewer filters.');
    });

    it('omits notice enrichment when totalCount > 0', async () => {
      mockService.countStudies.mockResolvedValue(5);
      const ctx = createMockContext({ errors: getStudyCount.errors });
      await getStudyCount.handler(getStudyCount.input!.parse({ conditionQuery: 'diabetes' }), ctx);

      const enrichment = getEnrichment(ctx);
      expect(enrichment.notice).toBeUndefined();
    });

    it('converts statusFilter string to array', async () => {
      mockService.countStudies.mockResolvedValue(0);
      const ctx = createMockContext({ errors: getStudyCount.errors });
      await getStudyCount.handler(getStudyCount.input!.parse({ statusFilter: 'RECRUITING' }), ctx);

      expect(mockService.countStudies).toHaveBeenCalledWith(
        expect.objectContaining({ filterOverallStatus: ['RECRUITING'] }),
        ctx,
      );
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
      mockService.countStudies.mockResolvedValue(0);
    });

    // Form-driven clients send '' for a field left empty (#233).
    it.each([...QUERY_PARAMS, 'advancedFilter', 'geoFilter', 'statusFilter', 'phaseFilter'])(
      'reads an empty %s as omitted beside the filter that was set',
      async (param) => {
        const other = param === 'conditionQuery' ? 'titleQuery' : 'conditionQuery';
        const ctx = createMockContext({ errors: getStudyCount.errors });
        const omittedCtx = createMockContext({ errors: getStudyCount.errors });
        await getStudyCount.handler(
          getStudyCount.input!.parse({ [other]: 'obesity', [param]: '' }),
          ctx,
        );
        await getStudyCount.handler(getStudyCount.input!.parse({ [other]: 'obesity' }), omittedCtx);

        const [blankCall, omittedCall] = mockService.countStudies.mock.calls;
        expect(blankCall![0]).toEqual(omittedCall![0]);
        expect(Object.values(blankCall![0])).toContain('obesity');
        expect(getEnrichment(ctx)).toEqual(getEnrichment(omittedCtx));
        expect(getEnrichment(ctx).searchCriteria).toEqual({
          [other]: 'obesity',
          sentinelFilterActive: true,
        });
      },
    );

    it.each(QUERY_PARAMS)('rejects a whitespace-only %s', (param) => {
      const ctx = createMockContext({ errors: getStudyCount.errors });
      return expectBlankValue(
        getStudyCount.handler(getStudyCount.input!.parse({ [param]: '  ' }), ctx),
        param,
      );
    });

    it('rejects a whitespace-only advancedFilter instead of splicing it into the filter', async () => {
      const ctx = createMockContext({ errors: getStudyCount.errors });
      await expectBlankValue(
        getStudyCount.handler(getStudyCount.input!.parse({ advancedFilter: '   ' }), ctx),
        'advancedFilter',
      );
      expect(mockService.countStudies).not.toHaveBeenCalled();
    });

    it('leaves a non-blank advancedFilter untouched', async () => {
      const ctx = createMockContext({ errors: getStudyCount.errors });
      await expect(
        getStudyCount.handler(
          getStudyCount.input!.parse({ advancedFilter: 'AREA[StudyType]INTERVENTIONAL' }),
          ctx,
        ),
      ).resolves.toBeDefined();
      expect(mockService.countStudies).toHaveBeenCalledWith(
        expect.objectContaining({ filterAdvanced: 'AREA[StudyType]INTERVENTIONAL' }),
        ctx,
      );
    });

    it('never reaches the service when a query value is blank', async () => {
      const ctx = createMockContext({ errors: getStudyCount.errors });
      await expectBlankValue(
        getStudyCount.handler(getStudyCount.input!.parse({ query: ' ' }), ctx),
        'query',
      );
      expect(mockService.countStudies).not.toHaveBeenCalled();
    });

    it.each(['statusFilter', 'phaseFilter'] as const)(
      'rejects a stringified empty %s array',
      (param) => {
        const ctx = createMockContext({ errors: getStudyCount.errors });
        return expectBlankValue(
          getStudyCount.handler(getStudyCount.input!.parse({ [param]: '[]' }), ctx),
          param,
        );
      },
    );

    // Through the real `.input.parse()` path: the schema lets `[]` through and
    // the handler raises the declared blank_value contract. A schema `.min(1)`
    // would preempt the handler and surface a bare -32602 carrying no reason
    // and no recovery hint (#109).
    it.each(['statusFilter', 'phaseFilter'] as const)(
      'answers an empty %s with the typed blank_value contract, not a bare schema rejection',
      async (param) => {
        const ctx = createMockContext({ errors: getStudyCount.errors });
        await expectBlankValue(
          getStudyCount.handler(getStudyCount.input!.parse({ [param]: [] }), ctx),
          param,
        );
        expect(mockService.countStudies).not.toHaveBeenCalled();
      },
    );

    it('rejects a statusFilter carrying a blank entry', () => {
      const ctx = createMockContext({ errors: getStudyCount.errors });
      return expectBlankValue(
        getStudyCount.handler(
          getStudyCount.input!.parse({ statusFilter: ['RECRUITING', ''] }),
          ctx,
        ),
        'statusFilter',
      );
    });

    it('rejects a phaseFilter carrying a blank entry', () => {
      const ctx = createMockContext({ errors: getStudyCount.errors });
      return expectBlankValue(
        getStudyCount.handler(getStudyCount.input!.parse({ phaseFilter: ['PHASE3', ' '] }), ctx),
        'phaseFilter',
      );
    });

    it('leaves omission untouched — every narrowed parameter stays optional', async () => {
      const ctx = createMockContext({ errors: getStudyCount.errors });
      await expect(
        getStudyCount.handler(getStudyCount.input!.parse({}), ctx),
      ).resolves.toBeDefined();
      expect(mockService.countStudies).toHaveBeenCalledWith(
        expect.objectContaining({
          queryTerm: undefined,
          filterOverallStatus: undefined,
          filterAdvanced: undefined,
        }),
        ctx,
      );
    });

    it('leaves non-blank values untouched', async () => {
      const ctx = createMockContext({ errors: getStudyCount.errors });
      await expect(
        getStudyCount.handler(
          getStudyCount.input!.parse({
            query: 'diabetes',
            statusFilter: 'RECRUITING',
            phaseFilter: ['PHASE1', 'PHASE2'],
          }),
          ctx,
        ),
      ).resolves.toBeDefined();
      expect(mockService.countStudies).toHaveBeenCalledWith(
        expect.objectContaining({
          queryTerm: 'diabetes',
          filterOverallStatus: ['RECRUITING'],
          filterAdvanced: '(AREA[Phase]PHASE1 OR AREA[Phase]PHASE2)',
        }),
        ctx,
      );
    });

    it('declares the blank_value reason on the tool contract', () => {
      expect(getStudyCount.errors?.map((e) => e.reason)).toContain('blank_value');
    });
  });

  // The seven *Query descriptions are literal duplicates of search_studies'
  // — no shared constant holds them, so they drift silently unless pinned.
  // Both tools front the same ClinicalTrials.gov search areas, so a caller
  // reading either one must learn the same match surface (#108).
  describe('*Query match-surface descriptions (#108)', () => {
    const QUERY_PARAMS = [
      'query',
      'conditionQuery',
      'interventionQuery',
      'locationQuery',
      'sponsorQuery',
      'titleQuery',
      'outcomeQuery',
    ] as const;

    it.each(QUERY_PARAMS)('%s carries the same description as search_studies', (param) => {
      const countShape = getStudyCount.input!.shape as Record<string, { description?: string }>;
      const searchShape = searchStudies.input!.shape as Record<string, { description?: string }>;
      expect(countShape[param]?.description).toBe(searchShape[param]?.description);
    });

    it('names ConditionAncestorTerm and its broadening effect on conditionQuery', () => {
      const shape = getStudyCount.input!.shape as Record<string, { description?: string }>;
      expect(shape.conditionQuery?.description).toContain('ConditionAncestorTerm');
      expect(shape.conditionQuery?.description).toMatch(/broader than/i);
    });

    // Every clause was checked against the live parser on 2026-12-16 (#235), and
    // for phrases and groups as terms on 2026-12-27 (#265).
    it.each([
      ['search_studies', searchStudies],
      ['get_study_count', getStudyCount],
    ] as const)('%s states the query syntax once, in its own description (#235)', (_name, tool) => {
      const rule =
        'Query syntax, in query, the *Query parameters, and advancedFilter: terms separated by spaces or `,` must all match, themselves or as a synonym of the concept they name together (heart attack also finds myocardial infarction); uppercase AND, OR, and NOT combine terms, AND binding before OR, and `( )` group them; `[ ]` hold only the argument of an uppercase operator, as in AREA[FieldName]value, AREA[FieldName]RANGE[min, max], or SEARCH[Location](…), and a bracket anywhere else fails unless quoted. Double quotes keep a term from being read as syntax, so quote one that would be: "ALL" (bare, it matches every study) or "HER2(+)" (bare, it matches none).';
      const shape = tool.input!.shape as Record<string, { description?: string }>;

      expect(tool.description.split(rule)).toHaveLength(2);
      for (const param of QUERY_PARAMS) {
        expect(shape[param]?.description, param).not.toMatch(
          /plain words|`\[ \]`|`\( \)`|`,`|stray bracket|RANGE\[|double quotes/i,
        );
      }
      expect(shape.query?.description).toContain('AREA[Phase]PHASE2 is accepted in this parameter');
    });
  });

  // Same normalization as search_studies: upstream matches filter.overallStatus
  // case-sensitively, so each entry is canonicalized in the handler.
  describe('statusFilter case and spacing variants (#140)', () => {
    beforeEach(() => {
      mockService.countStudies.mockResolvedValue(7);
    });

    it.each([
      ['recruiting', 'RECRUITING'],
      ['Recruiting', 'RECRUITING'],
      ['not_yet_recruiting', 'NOT_YET_RECRUITING'],
      ['active not recruiting', 'ACTIVE_NOT_RECRUITING'],
      ['Enrolling-By-Invitation', 'ENROLLING_BY_INVITATION'],
      [' temporarily  not - available ', 'TEMPORARILY_NOT_AVAILABLE'],
      ['COMPLETED', 'COMPLETED'],
    ])('counts %j as %s', async (variant, canonical) => {
      const ctx = createMockContext({ errors: getStudyCount.errors });
      await getStudyCount.handler(getStudyCount.input!.parse({ statusFilter: variant }), ctx);
      expect(mockService.countStudies).toHaveBeenCalledWith(
        expect.objectContaining({ filterOverallStatus: [canonical] }),
        ctx,
      );
      expect(getEnrichment(ctx).searchCriteria).toMatchObject({ statusFilter: canonical });
    });

    it('canonicalizes every entry of a list and echoes the list', async () => {
      const ctx = createMockContext({ errors: getStudyCount.errors });
      await getStudyCount.handler(
        getStudyCount.input!.parse({ statusFilter: ['recruiting', 'Completed', 'WITHDRAWN'] }),
        ctx,
      );
      expect(mockService.countStudies).toHaveBeenCalledWith(
        expect.objectContaining({ filterOverallStatus: ['RECRUITING', 'COMPLETED', 'WITHDRAWN'] }),
        ctx,
      );
      expect(getEnrichment(ctx).searchCriteria).toMatchObject({
        statusFilter: ['RECRUITING', 'COMPLETED', 'WITHDRAWN'],
      });
    });

    it('forwards a value with no canonical match unchanged in meaning for upstream to reject', async () => {
      const ctx = createMockContext({ errors: getStudyCount.errors });
      await getStudyCount.handler(getStudyCount.input!.parse({ statusFilter: 'open' }), ctx);
      expect(mockService.countStudies).toHaveBeenCalledWith(
        expect.objectContaining({ filterOverallStatus: ['OPEN'] }),
        ctx,
      );
    });
  });

  describe('phaseFilter resolves to canonical phases or fails before any request (#144)', () => {
    beforeEach(() => {
      mockService.countStudies.mockResolvedValue(99);
    });

    it.each([
      ['phase3', 'PHASE3'],
      [' Phase3 ', 'PHASE3'],
      ['Phase 3', 'PHASE3'],
      ['phase-3', 'PHASE3'],
      ['"PHASE3"', 'PHASE3'],
      ['na', 'NA'],
      ['Not Applicable', 'NA'],
      ['early_phase1', 'EARLY_PHASE1'],
      ['Early Phase 1', 'EARLY_PHASE1'],
    ])('counts %j as AREA[Phase]%s', async (variant, canonical) => {
      const ctx = createMockContext({ errors: getStudyCount.errors });
      const result = await getStudyCount.handler(
        getStudyCount.input!.parse({ phaseFilter: variant }),
        ctx,
      );
      expect(result.totalCount).toBe(99);
      expect(mockService.countStudies).toHaveBeenCalledWith(
        expect.objectContaining({ filterAdvanced: `AREA[Phase]${canonical}` }),
        ctx,
      );
    });

    it.each(['PHASE2,PHASE3', 'PHASE2|PHASE3'])(
      'counts %j the same as ["PHASE2","PHASE3"]',
      async (variant) => {
        const ctx = createMockContext({ errors: getStudyCount.errors });
        await getStudyCount.handler(getStudyCount.input!.parse({ phaseFilter: variant }), ctx);
        await getStudyCount.handler(
          getStudyCount.input!.parse({ phaseFilter: ['PHASE2', 'PHASE3'] }),
          ctx,
        );
        const sent = mockService.countStudies.mock.calls.map((c) => c[0].filterAdvanced);
        expect(sent).toEqual([
          '(AREA[Phase]PHASE2 OR AREA[Phase]PHASE3)',
          '(AREA[Phase]PHASE2 OR AREA[Phase]PHASE3)',
        ]);
        expect(getEnrichment(ctx).searchCriteria).toMatchObject({
          phaseFilter: ['PHASE2', 'PHASE3'],
        });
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
      const ctx = createMockContext({ errors: getStudyCount.errors });
      await expect(
        getStudyCount.handler(getStudyCount.input!.parse({ phaseFilter: ['PHASE3', value] }), ctx),
      ).rejects.toMatchObject({
        code: JsonRpcErrorCode.ValidationError,
        data: {
          reason: 'enum_invalid',
          param: 'phaseFilter',
          value,
          validValues: ['NA', 'EARLY_PHASE1', 'PHASE1', 'PHASE2', 'PHASE3', 'PHASE4'],
          recovery: { hint: expect.stringContaining('advancedFilter') },
        },
      });
      expect(mockService.countStudies).not.toHaveBeenCalled();
    });

    it('answers "," with blank_value, never enum_invalid', async () => {
      const ctx = createMockContext({ errors: getStudyCount.errors });
      await expect(
        getStudyCount.handler(getStudyCount.input!.parse({ phaseFilter: ',' }), ctx),
      ).rejects.toMatchObject({ data: { reason: 'blank_value', param: 'phaseFilter' } });
      expect(mockService.countStudies).not.toHaveBeenCalled();
    });

    it.each([['""'], ['" "'], ['​'], [['PHASE3', '""']]])(
      'answers the content-less entry %j with blank_value, never enum_invalid',
      async (phaseFilter) => {
        const ctx = createMockContext({ errors: getStudyCount.errors });
        await expect(
          getStudyCount.handler(getStudyCount.input!.parse({ phaseFilter }), ctx),
        ).rejects.toMatchObject({ data: { reason: 'blank_value', param: 'phaseFilter' } });
        expect(mockService.countStudies).not.toHaveBeenCalled();
      },
    );

    it('names the caller’s whole entry when a split fragment names no phase', async () => {
      const ctx = createMockContext({ errors: getStudyCount.errors });
      await expect(
        getStudyCount.handler(
          getStudyCount.input!.parse({ phaseFilter: ['PHASE2', 'PHASE3|PHASE5'] }),
          ctx,
        ),
      ).rejects.toMatchObject({
        message: expect.stringContaining("'PHASE3|PHASE5' is not a trial phase"),
        data: { reason: 'enum_invalid', param: 'phaseFilter', value: 'PHASE3|PHASE5' },
      });
      expect(mockService.countStudies).not.toHaveBeenCalled();
    });

    it('echoes a scalar phase as the canonical scalar', async () => {
      const ctx = createMockContext({ errors: getStudyCount.errors });
      await getStudyCount.handler(getStudyCount.input!.parse({ phaseFilter: 'Phase 3' }), ctx);
      expect(getEnrichment(ctx).searchCriteria).toMatchObject({ phaseFilter: 'PHASE3' });
    });

    it('declares enum_invalid as handler-thrown as well as service-thrown', () => {
      const entry = getStudyCount.errors?.find((e) => e.reason === 'enum_invalid');
      expect(entry).toBeDefined();
      expect(entry).not.toHaveProperty('thrownBy');
    });
  });

  // The searchCriteria trailer writes each value through formatEchoValue, which
  // the format-helpers suite tables; this proves the wiring (#177).
  it("reads find_eligible's replayed location and a SEARCH[] advancedFilter back from the trailer as sent (#177)", async () => {
    mockService.countStudies.mockResolvedValue(0);
    const input = {
      locationQuery: 'SEARCH[Location](AREA[LocationCountry]"Mexico")',
      advancedFilter: 'SEARCH[Location](AREA[LocationCity]Seattle)',
      phaseFilter: ['PHASE2', 'PHASE3'],
    };

    const result = await runToolContract(getStudyCount, input);

    expect((result.structuredContent as { searchCriteria: unknown }).searchCriteria).toEqual({
      ...input,
      sentinelFilterActive: true,
    });
    expect(readMarkdown((result.content as { text: string }[]).at(-1)!.text)).toContain(
      [
        'Search Criteria:',
        `locationQuery: ${input.locationQuery}`,
        'phaseFilter: [PHASE2, PHASE3]',
        `advancedFilter: ${input.advancedFilter}`,
        'sentinelFilterActive: true',
      ].join('\n'),
    );
  });

  // The geo validation, cap, and notice sentence are tabled at the
  // geo-helpers seam and through search_studies (#123, #211); these prove the
  // count tool wires each one, on both surfaces.
  describe('geoFilter (#218)', () => {
    const SEATTLE = 'distance(47.6062,-122.3321,50mi)';
    const CAPPED = 'distance(47.6062,-122.3321,12451mi)';
    const MI_SENTENCE =
      'The geoFilter radius is past 12,451 mi, and no two points on Earth lie farther apart than that, so it was sent as 12451 mi: both reach every site that publishes coordinates.';
    const run = async (input: Record<string, unknown>, count: number) => {
      mockService.countStudies.mockResolvedValue(count);
      const result = await runToolContract(getStudyCount, input as never);
      const sc = result.structuredContent as Record<string, unknown> & {
        searchCriteria?: Record<string, unknown>;
      };
      const seen = readMarkdown(
        (result.content as { text: string }[]).map((b) => b.text).join('\n'),
      );
      return { result, sc, seen };
    };

    it('counts within the radius, echoes the geoFilter sent, and keeps the sentinel exclusion', async () => {
      const { sc, seen } = await run(
        {
          conditionQuery: 'non-small cell lung cancer',
          statusFilter: 'RECRUITING',
          geoFilter: SEATTLE,
        },
        99,
      );

      expect(mockService.countStudies).toHaveBeenCalledWith(
        expect.objectContaining({ filterGeo: SEATTLE, includeUnknownEnrollment: false }),
        expect.anything(),
      );
      expect(sc.totalCount).toBe(99);
      expect(sc.searchCriteria).toEqual({
        conditionQuery: 'non-small cell lung cancer',
        statusFilter: 'RECRUITING',
        geoFilter: SEATTLE,
        sentinelFilterActive: true,
      });
      expect(sc).not.toHaveProperty('notice');
      expect(seen).toContain(`geoFilter: ${SEATTLE}\nsentinelFilterActive: true`);
    });

    it('lifts the sentinel exclusion beside a geoFilter when includeUnknownEnrollment is set', async () => {
      const { sc } = await run({ geoFilter: SEATTLE, includeUnknownEnrollment: true }, 157);

      expect(mockService.countStudies).toHaveBeenCalledWith(
        expect.objectContaining({ filterGeo: SEATTLE, includeUnknownEnrollment: true }),
        expect.anything(),
      );
      expect(sc.searchCriteria).toEqual({ geoFilter: SEATTLE });
    });

    it('rejects a unit-less radius as geo_invalid with its recovery hint, before any request', async () => {
      const { result, seen } = await run({ geoFilter: 'distance(47.6062,-122.3321,50)' }, 0);

      expect(result.isError).toBe(true);
      expect(result.structuredContent).toMatchObject({
        error: {
          code: JsonRpcErrorCode.ValidationError,
          data: { reason: 'geo_invalid', recovery: { hint: RECOVERY_HINTS.geo_invalid } },
        },
      });
      expect(seen).toContain(`Recovery: ${RECOVERY_HINTS.geo_invalid}`);
      expect(mockService.countStudies).not.toHaveBeenCalled();
    });

    it('answers a whitespace-only geoFilter with blank_value, not geo_invalid', async () => {
      const ctx = createMockContext({ errors: getStudyCount.errors });
      await expect(
        getStudyCount.handler(getStudyCount.input!.parse({ geoFilter: '   ' }), ctx),
      ).rejects.toMatchObject({ data: { reason: 'blank_value', param: 'geoFilter' } });
      expect(mockService.countStudies).not.toHaveBeenCalled();
    });

    it('sends a radius at the cap as written, with no notice', async () => {
      const { sc } = await run({ geoFilter: CAPPED }, 5);

      expect(mockService.countStudies).toHaveBeenCalledWith(
        expect.objectContaining({ filterGeo: CAPPED }),
        expect.anything(),
      );
      expect(sc.searchCriteria?.geoFilter).toBe(CAPPED);
      expect(sc).not.toHaveProperty('notice');
    });

    it.each([
      { count: 288, notice: MI_SENTENCE },
      { count: 0, notice: `Try broader search terms or fewer filters. ${MI_SENTENCE}` },
    ])(
      'sends a radius past the cap at the cap, echoes it, and says so on a count of $count',
      async ({ count, notice }) => {
        const { sc, seen } = await run({ geoFilter: 'distance(47.6062,-122.3321,20000mi)' }, count);

        expect(mockService.countStudies).toHaveBeenCalledWith(
          expect.objectContaining({ filterGeo: CAPPED }),
          expect.anything(),
        );
        expect(sc.totalCount).toBe(count);
        expect(sc.searchCriteria?.geoFilter).toBe(CAPPED);
        expect(sc.notice).toBe(notice);
        expect(seen).toContain(notice);
        expect(seen).toContain(`geoFilter: ${CAPPED}`);
        expect(seen).not.toContain('20000mi');
      },
    );

    it.each([
      ['search_studies', searchStudies],
      ['get_study_count', getStudyCount],
    ] as const)(
      '%s rejects filter.geo sent beside geoFilter before any request',
      async (_name, definition) => {
        const result = await runToolContract(
          definition as typeof getStudyCount,
          { 'filter.geo': SEATTLE, geoFilter: SEATTLE } as never,
        );

        expect(result.isError).toBe(true);
        expect((result.structuredContent as { error: { code: number } }).error.code).toBe(-32602);
        expect(readMarkdown((result.content as { text: string }[])[0]!.text)).toContain(
          'filter.geo is an alias of geoFilter; send one of them, not both.',
        );
        expect(mockService.countStudies).not.toHaveBeenCalled();
        expect(mockService.searchStudies).not.toHaveBeenCalled();
      },
    );

    it('describes geoFilter as search_studies does, less the location re-sort a count has no studies for', () => {
      const countShape = getStudyCount.input!.shape as Record<string, { description?: string }>;
      const searchShape = searchStudies.input!.shape as Record<string, { description?: string }>;
      const description = countShape.geoFilter?.description;

      expect(description).toMatch(/^Geographic proximity filter\. /);
      expect(
        searchShape.geoFilter?.description?.startsWith(
          `${description} When set, each study's locations are re-sorted`,
        ),
      ).toBe(true);
    });
  });

  // What each rule does to a text is tabled beside the rule, in
  // query-text.test.ts and expression-syntax.test.ts.
  describe.each([
    { name: 'search_studies', definition: searchStudies, request: 'searchStudies' as const },
    { name: 'get_study_count', definition: getStudyCount, request: 'countStudies' as const },
  ])('$name prepares every query-syntax parameter', ({ definition, request }) => {
    type Reply = {
      error?: { code: number; message: string; data?: Record<string, unknown> };
      notice?: string;
      searchCriteria?: Record<string, unknown>;
    };
    const run = async (args: Record<string, unknown>, total = 12) => {
      mockService.countStudies.mockResolvedValue(total);
      mockService.searchStudies.mockResolvedValue({
        studies: total === 0 ? [] : [{ protocolSection: {} }],
        totalCount: total,
      });
      const result = await runToolContract(definition as typeof getStudyCount, args as never);
      return {
        reply: result.structuredContent as Reply,
        seen: readMarkdown((result.content as { text: string }[]).map((b) => b.text).join('\n')),
        sent: mockService[request].mock.lastCall?.[0] as Record<string, unknown> | undefined,
      };
    };
    const PARAMS = [
      ['query', 'queryTerm'],
      ['conditionQuery', 'queryCond'],
      ['interventionQuery', 'queryIntr'],
      ['locationQuery', 'queryLocn'],
      ['sponsorQuery', 'querySpons'],
      ['titleQuery', 'queryTitles'],
      ['outcomeQuery', 'queryOutc'],
      ['advancedFilter', 'filterAdvanced'],
    ] as const;

    it.each(PARAMS)('sends and echoes %s as rewritten (#242, #243)', async (param, key) => {
      const { reply, seen, sent } = await run({
        [param]: 'Crohn’s AND AREA[Se\u00adx](ALL OR FEMALE)',
      });
      const text = 'Crohn\'s AND AREA[Sex]("ALL" OR FEMALE)';
      expect(sent?.[key]).toBe(text);
      expect(reply.searchCriteria?.[param]).toBe(text);
      expect(seen).toContain(`${param}: ${text}`);
    });

    it.each(PARAMS)('refuses %s of only invisible characters as blank (#243)', async (param) => {
      for (const text of ['\u200b', '\u2060\ufeff']) {
        const { reply, sent } = await run({ [param]: text });
        expect(reply.error?.data).toMatchObject({ reason: 'blank_value', param });
        expect(sent).toBeUndefined();
      }
    });

    it.each(PARAMS)('refuses an impossible date in %s before any request (#246)', async (param) => {
      const { reply, seen, sent } = await run({
        [param]: 'AREA[StartDate]RANGE[15/01/2024,31/12/2024]',
      });
      expect(reply.error?.code).toBe(JsonRpcErrorCode.ValidationError);
      expect(reply.error?.data).toMatchObject({
        reason: 'query_parse_error',
        param,
        value: '15/01/2024',
        recovery: { hint: expect.stringContaining('yyyy-MM-dd') },
      });
      expect(seen).toContain(`Invalid date in \`${param}\`: '15/01/2024'`);
      expect(seen).toContain('Write the date as yyyy-MM-dd');
      expect(sent).toBeUndefined();
      expect(mockService.getAreaIndex).not.toHaveBeenCalled();
    });

    it('sends a date ClinicalTrials.gov reads correctly as written (#246)', async () => {
      const advancedFilter = 'AREA[StartDate]RANGE[2024-04-01, 2024-04-31]';
      const { reply, sent } = await run({ advancedFilter });
      expect(sent?.filterAdvanced).toBe(advancedFilter);
      expect(reply.error).toBeUndefined();
    });

    it('names the date rule where a caller writes a RANGE[] (#246)', () => {
      const shape = definition.input!.shape as Record<string, { description?: string }>;
      expect(shape.advancedFilter?.description).toContain(
        'Write each date in RANGE[] as yyyy-MM-dd',
      );
      expect(shape.advancedFilter?.description).toContain('month first');
    });

    it('tells of an accented word, on any count, and sends it unchanged (#244)', async () => {
      const sentence =
        'ClinicalTrials.gov can match different studies for a word written with and without its accents, and only one spelling was sent: "Montréal", not "Montreal", in locationQuery. Join the two spellings with OR to cover both.';
      const { reply, seen, sent } = await run({ locationQuery: 'Montréal' });
      expect(sent?.queryLocn).toBe('Montréal OR AREA[LocationCountry]"Montréal"');
      expect(reply.notice).toBe(sentence);
      expect(seen).toContain(sentence);

      const none = await run({ locationQuery: 'Montréal' }, 0);
      expect(none.reply.notice).toMatch(/^Try /);
      expect(none.reply.notice?.endsWith(sentence)).toBe(true);
    });

    // ClinicalTrials.gov resolves a country's other names only in its country
    // field. The forms are tabled in the location-query suite.
    it.each([
      ['USA', 'USA OR AREA[LocationCountry]"USA"'],
      [
        'Czech Republic',
        'Czech Republic OR "Czech Republic" OR AREA[LocationCountry]"Czech Republic"',
      ],
      ['UAE', 'UAE OR AREA[LocationCountry]"United Arab Emirates"'],
      ['Boston, USA', 'SEARCH[Location](Boston AND (USA OR AREA[LocationCountry]"USA"))'],
      ['Berlin, DE', 'SEARCH[Location](Berlin AND (DE OR AREA[LocationCountry]"DE"))'],
      ['Boston AND USA', 'Boston AND (USA OR AREA[LocationCountry]"USA")'],
      ['Portland, OR', 'SEARCH[Location](Portland AND "OR")'],
      // Both spellings are searched, so neither is missing.
      ['México', 'México OR AREA[LocationCountry]"Mexico"'],
      [
        'Montréal, Canada',
        'SEARCH[Location]((Montréal OR Montreal) AND (Canada OR AREA[LocationCountry]"Canada"))',
      ],
    ])('sends and echoes locationQuery %s as %s (#267)', async (locationQuery, text) => {
      const { reply, seen, sent } = await run({ locationQuery });
      expect(sent?.queryLocn).toBe(text);
      expect(reply.searchCriteria?.locationQuery).toBe(text);
      expect(seen).toContain(`locationQuery: ${text}`);
      expect(reply).not.toHaveProperty('notice');
      // The name it adds needs no check against the field metadata.
      expect(mockService.getAreaIndex).not.toHaveBeenCalled();

      const replay = await run({ locationQuery: text });
      expect(replay.sent?.queryLocn).toBe(text);
    });

    it.each(['CA', 'Scotland', 'Boston OR Seattle', '98109'])(
      'sends locationQuery %s as written (#264)',
      async (locationQuery) => {
        const { reply, sent } = await run({ locationQuery });
        expect(sent?.queryLocn).toBe(locationQuery);
        expect(reply.searchCriteria?.locationQuery).toBe(locationQuery);
      },
    );

    it('leaves a locationQuery of NCT IDs a lookup by ID, and says so (#264)', async () => {
      const locationQuery = 'NCT00000102, NCT00000104';
      const { reply, sent } = await run({ locationQuery, statusFilter: 'COMPLETED' });
      expect(sent?.queryLocn).toBe(locationQuery);
      expect(reply.notice).toContain('locationQuery holds only NCT IDs');
    });

    it('adds the country search to locationQuery alone (#264)', async () => {
      const { sent } = await run({ query: 'USA', sponsorQuery: 'USA' });
      expect(sent).toMatchObject({ queryTerm: 'USA', querySpons: 'USA' });
      expect(sent?.queryLocn).toBeUndefined();
    });

    it('says nothing when both spellings are there (#244)', async () => {
      const { reply } = await run({ conditionQuery: '"Sjögren" OR "Sjogren"' });
      expect(reply).not.toHaveProperty('notice');
    });

    it.each([
      ['distance(39.7392, -104.9903, 100mi)', 'distance(39.7392,-104.9903,100mi)'],
      ['DISTANCE(39.7392,-104.9903,160 Kilometers)', 'distance(39.7392,-104.9903,160km)'],
    ])('sends and echoes geoFilter %s as %s (#249)', async (geoFilter, sent) => {
      const call = await run({ geoFilter });
      expect(call.sent?.filterGeo).toBe(sent);
      expect(call.reply.searchCriteria?.geoFilter).toBe(sent);
      expect(call.reply).not.toHaveProperty('notice');
    });

    it('caps a radius written in a spelling it rewrites (#249)', async () => {
      const call = await run({ geoFilter: 'Distance(39.7392, -104.9903, 20000 Miles)' });
      expect(call.sent?.filterGeo).toBe('distance(39.7392,-104.9903,12451mi)');
      expect(call.reply.notice).toContain('is past 12,451 mi');
    });

    it.each(['100', '100m', '100 meters', '100 nmi', '1,000mi', '1 000mi'])(
      'refuses the radius %s, telling only a bare one it is read as meters (#249)',
      async (radius) => {
        const { reply, seen, sent } = await run({
          geoFilter: `distance(39.7392, -104.9903, ${radius})`,
        });
        expect(reply.error?.data?.reason).toBe('geo_invalid');
        expect(seen.includes('read as meters')).toBe(radius === '100');
        expect(sent).toBeUndefined();
      },
    );

    it('says that a lone NCT ID switched the filters off (#250)', async () => {
      const { reply, sent } = await run({ query: 'NCT00000102', statusFilter: 'RECRUITING' }, 1);
      expect(sent).toMatchObject({
        queryTerm: 'NCT00000102',
        filterOverallStatus: ['RECRUITING'],
      });
      expect(reply.notice).toMatch(
        /^query holds only NCT IDs, which ClinicalTrials\.gov looks up by ID, ignoring every other filter in the call\. To apply the filters as well, /,
      );
    });

    it('does not advise fewer filters when a lookup that ignored them finds nothing (#250)', async () => {
      const { reply } = await run({ query: 'NCT99999999', statusFilter: 'RECRUITING' }, 0);
      expect(reply.notice).toMatch(/^query holds only NCT IDs/);
      expect(reply.notice).not.toMatch(/broad|fewer|[Rr]emov/);
    });

    it.each([
      ['an ID alone', { query: 'NCT00000102' }],
      ['an ID in parentheses', { query: '(NCT00000102)', statusFilter: 'RECRUITING' }],
    ])('says nothing for %s (#250)', async (_case, args) => {
      const { reply } = await run(args, 1);
      expect(reply).not.toHaveProperty('notice');
    });
  });

  // Only query and conditionQuery index the NCT ID: in parentheses it matches nothing in the other five.
  it('sends the IDs of a titleQuery lookup to query, in parentheses (#250)', async () => {
    mockService.countStudies.mockResolvedValue(1);
    const result = await runToolContract(getStudyCount, {
      titleQuery: 'NCT00000102',
      statusFilter: 'RECRUITING',
    });
    expect((result.structuredContent as { notice?: string }).notice).toBe(
      'titleQuery holds only NCT IDs, which ClinicalTrials.gov looks up by ID, ignoring every other filter in the call. To apply the filters as well, put the IDs in query in parentheses, as in (NCT00000102).',
    );
  });

  describe('groupBy (#272)', () => {
    const grouping = {
      ...mockService,
      groupStudies: vi.fn(),
      resolveGroupFields: vi.fn(),
    };

    type Breakdown = NonNullable<
      ReturnType<NonNullable<typeof getStudyCount.output>['parse']>['breakdowns']
    >[number];

    /** `n` values in one breakdown of `distinctValues`, each held by one study. */
    const breakdown = (field: string, distinctValues: number, n = distinctValues): Breakdown => ({
      field,
      distinctValues,
      missingCount: 0,
      otherCount: distinctValues - n,
      groups: Array.from({ length: n }, (_, i) => ({ value: `value ${i}`, count: 1 })),
    });

    beforeEach(() => {
      mockGetService.mockReturnValue(grouping as never);
      mockService.countStudies.mockResolvedValue(42);
      grouping.resolveGroupFields.mockImplementation((names: string[]) =>
        Promise.resolve(names.map((name) => ({ piece: name, path: `at.${name}` }))),
      );
      grouping.groupStudies.mockResolvedValue({ totalCount: 0, breakdowns: [] });
    });

    const textOf = (result: { content: unknown }) =>
      (result.content as { text: string }[])[0]!.text;
    const answerWith = (totalCount: number, ...breakdowns: Breakdown[]) =>
      grouping.groupStudies.mockResolvedValue({ totalCount, breakdowns });
    /** A call as a client sends it, its arguments not checked against the input type. */
    const send = (input: Record<string, unknown>) => runToolContract(getStudyCount, input);
    const noticeOf = async (input: Record<string, unknown>) =>
      ((await send(input)).structuredContent as { notice?: string }).notice;

    it.each([
      ['no groupBy', {}],
      ['an empty one', { groupBy: '' }],
      ['a groupLimit alone', { groupLimit: 3 }],
    ])('answers a plain count as it always has: %s', async (_label, extra) => {
      const result = await runToolContract(getStudyCount, { conditionQuery: 'obesity', ...extra });

      expect(result.structuredContent).toEqual({
        totalCount: 42,
        searchCriteria: { conditionQuery: 'obesity', sentinelFilterActive: true },
      });
      expect(result.content).toEqual([
        { type: 'text', text: '42 studies match the specified criteria.' },
        {
          type: 'text',
          text: '\n\n**Search Criteria:**\n- **conditionQuery:** `obesity`\n- **sentinelFilterActive:** true',
        },
      ]);
      expect(mockService.countStudies).toHaveBeenCalledTimes(1);
      expect(grouping.resolveGroupFields).not.toHaveBeenCalled();
      expect(grouping.groupStudies).not.toHaveBeenCalled();
    });

    it.each([
      ['one name', 'Phase', ['Phase']],
      ['a list', ['Phase', 'Sex'], ['Phase', 'Sex']],
      ['names joined by a comma', 'Phase, Sex', ['Phase', 'Sex']],
      ['names joined by a pipe', 'Phase|Sex', ['Phase', 'Sex']],
      ['a list sent as JSON text', '["Phase","Sex"]', ['Phase', 'Sex']],
      ['a joined entry inside a list', ['Phase,Sex', 'StdAge'], ['Phase', 'Sex', 'StdAge']],
      ['one name repeated past five', Array(6).fill('Phase'), ['Phase']],
      ['five names', ['A', 'B', 'C', 'D', 'E'], ['A', 'B', 'C', 'D', 'E']],
    ])('reads %s', async (_label, groupBy, names) => {
      await runToolContract(getStudyCount, { conditionQuery: 'obesity', groupBy });

      expect(grouping.resolveGroupFields).toHaveBeenCalledWith(names, expect.anything());
      expect(grouping.groupStudies).toHaveBeenCalledTimes(1);
      expect(mockService.countStudies).not.toHaveBeenCalled();
    });

    it('takes group_by as groupBy, and limit as no parameter of its own', async () => {
      const folded = await send({ query: 'x', group_by: 'Phase' });
      expect(folded.isError).toBeFalsy();
      expect(grouping.resolveGroupFields).toHaveBeenCalledWith(['Phase'], expect.anything());

      const limited = await send({ query: 'x', groupBy: 'Phase', limit: 3 });
      expect(limited.isError).toBe(true);
      expect(grouping.groupStudies).toHaveBeenCalledTimes(1);
    });

    it.each([
      ['whitespace', '  '],
      ['a lone delimiter', ','],
      ['an empty list', []],
      ['a blank entry', ['Phase', ' ']],
    ])('refuses %s as blank_value before any request', async (_label, groupBy) => {
      const result = await runToolContract(getStudyCount, { conditionQuery: 'obesity', groupBy });

      expect(result.structuredContent).toMatchObject({
        error: { data: { reason: 'blank_value', param: 'groupBy' } },
      });
      expect(mockGetService).not.toHaveBeenCalled();
    });

    it('refuses six fields before any request, on both surfaces', async () => {
      const result = await runToolContract(getStudyCount, {
        conditionQuery: 'obesity',
        groupBy: ['A', 'B', 'C', 'D', 'E', 'F'],
      });

      expect(result.structuredContent).toMatchObject({
        error: {
          code: JsonRpcErrorCode.ValidationError,
          message: 'groupBy takes at most 5 fields a call, and 6 were given.',
          data: {
            reason: 'field_invalid',
            recovery: { hint: 'Name up to 5 fields a call, and the rest in further calls.' },
          },
        },
      });
      const text = readMarkdown(textOf(result));
      expect(text).toContain('groupBy takes at most 5 fields a call, and 6 were given.');
      expect(text).toContain(
        'Recovery: Name up to 5 fields a call, and the rest in further calls.',
      );
      expect(mockGetService).not.toHaveBeenCalled();
    });

    it('reads no study when a name is refused', async () => {
      grouping.resolveGroupFields.mockRejectedValue(new Error('refused'));

      const result = await runToolContract(getStudyCount, { query: 'x', groupBy: 'NCTId' });

      expect(result.isError).toBe(true);
      expect(grouping.groupStudies).not.toHaveBeenCalled();
      expect(mockService.countStudies).not.toHaveBeenCalled();
    });

    it('groups over the query and filters a plain count would send', async () => {
      const input = {
        conditionQuery: 'obesity',
        locationQuery: 'Seattle',
        statusFilter: 'recruiting',
        phaseFilter: ['Phase 2', 'PHASE3'],
        advancedFilter: 'AREA[StudyType]INTERVENTIONAL',
        geoFilter: 'distance(47.6,-122.3,50mi)',
        includeUnknownEnrollment: true,
      };
      await runToolContract(getStudyCount, input);
      await runToolContract(getStudyCount, { ...input, groupBy: ['Phase', 'Sex'], groupLimit: 7 });

      const [counted] = mockService.countStudies.mock.calls[0]!;
      expect(grouping.groupStudies).toHaveBeenCalledWith(
        counted,
        [
          { piece: 'Phase', path: 'at.Phase' },
          { piece: 'Sex', path: 'at.Sex' },
        ],
        7,
        expect.anything(),
      );
    });

    it('lists 25 values a field unless told otherwise, with no maximum', async () => {
      await runToolContract(getStudyCount, { query: 'x', groupBy: 'Phase' });
      await runToolContract(getStudyCount, { query: 'x', groupBy: 'Phase', groupLimit: 1_000_000 });

      expect(grouping.groupStudies.mock.calls.map(([, , limit]) => limit)).toEqual([25, 1_000_000]);
    });

    it.each([0, -1, 2.5])('refuses a groupLimit of %s', async (groupLimit) => {
      const result = await runToolContract(getStudyCount, {
        query: 'x',
        groupBy: 'Phase',
        groupLimit,
      });

      expect(result.isError).toBe(true);
      expect(grouping.groupStudies).not.toHaveBeenCalled();
    });

    it('carries every field, count, and value on both surfaces', async () => {
      const breakdowns: Breakdown[] = [
        {
          field: 'LocationCountry',
          multiValued: true,
          distinctValues: 3,
          missingCount: 1,
          otherCount: 1,
          groups: [
            { value: 'United States', count: 4 },
            { value: 'France', count: 2 },
          ],
        },
        {
          field: 'StartDate',
          interval: 'year',
          distinctValues: 1,
          missingCount: 0,
          otherCount: 0,
          groups: [{ value: '2024', count: 6 }],
        },
      ];
      answerWith(6, ...breakdowns);

      const result = await runToolContract(getStudyCount, {
        conditionQuery: 'obesity',
        groupBy: 'LocationCountry,StartDate',
        groupLimit: 2,
      });

      expect(result.structuredContent).toEqual({
        totalCount: 6,
        breakdowns,
        searchCriteria: { conditionQuery: 'obesity', sentinelFilterActive: true },
        notice:
          'Only the 2 values held by the most studies are listed, of 3 for LocationCountry. Pass a larger groupLimit to list more.',
      });
      expect(textOf(result)).toBe(
        [
          '6 studies match the specified criteria.',
          '',
          '**LocationCountry**: 3 distinct values, 2 listed; 1 study with none of the listed values; 1 study with no value; multi-valued, so a study can count in several groups.',
          '',
          '| value | studies |',
          '|:--|--:|',
          '| United States | 4 |',
          '| France | 2 |',
          '',
          '**StartDate**: 1 year, 1 listed; 0 studies with none of the listed values; 0 studies with no value.',
          '',
          '| year | studies |',
          '|:--|--:|',
          '| 2024 | 6 |',
        ].join('\n'),
      );
    });

    it('returns each breakdown with zeros, and no table, when nothing matches', async () => {
      answerWith(0, breakdown('LocationCity', 0), {
        ...breakdown('StartDate', 0),
        interval: 'year',
      });

      const result = await runToolContract(getStudyCount, {
        conditionQuery: 'nosuch',
        locationQuery: 'Seattle',
        groupBy: 'LocationCity,StartDate',
      });

      expect(result.structuredContent).toMatchObject({
        totalCount: 0,
        breakdowns: [
          { field: 'LocationCity', groups: [] },
          { field: 'StartDate', groups: [] },
        ],
        notice: 'Try broader search terms or fewer filters.',
      });
      expect(textOf(result)).toBe(
        [
          '0 studies match the specified criteria.',
          '**LocationCity**: 0 distinct values, 0 listed; 0 studies with none of the listed values; 0 studies with no value.',
          '**StartDate**: 0 years, 0 listed; 0 studies with none of the listed values; 0 studies with no value.',
        ].join('\n\n'),
      );
    });

    it('reads every value back from content[] as registered', async () => {
      const values = [
        'a|b *c*',
        '__proto__',
        'constructor',
        '[link](http://x) <b>',
        '\\| `x` #1',
        '| 9 | 9 |',
      ];
      answerWith(12, {
        ...breakdown('Keyword', values.length),
        groups: values.map((value, i) => ({ value, count: i + 1 })),
      });

      const result = await runToolContract(getStudyCount, { query: 'x', groupBy: 'Keyword' });

      const rows = textOf(result)
        .split('\n')
        .slice(6)
        .map((row) => {
          // A cell ends at a `|` no backslash escapes, as a table reader splits it.
          const cells = row.split(/(?<!(?:^|[^\\])(?:\\\\)*\\)\|/).map((cell) => cell.trim());
          return [readMarkdown(cells[1]!), Number(cells[2]), cells.length];
        });
      expect(rows).toEqual(values.map((value, i) => [value, i + 1, 4]));
    });

    it('keeps a value holding a line break on its own row', async () => {
      answerWith(1, {
        ...breakdown('Keyword', 1),
        groups: [{ value: 'two\n| x | 9 |', count: 1 }],
      });

      const result = await runToolContract(getStudyCount, { query: 'x', groupBy: 'Keyword' });

      expect(result.structuredContent).toMatchObject({
        breakdowns: [{ groups: [{ value: 'two\n| x | 9 |', count: 1 }] }],
      });
      expect(textOf(result).split('\n').slice(6)).toHaveLength(1);
    });

    describe('what the notice says', () => {
      it('names each field that was cut, and nothing of one listed whole', async () => {
        answerWith(
          3600,
          breakdown('LeadSponsorName', 3540, 25),
          breakdown('Phase', 25),
          breakdown('StartDate', 58, 25),
        );

        expect(await noticeOf({ query: 'x', groupBy: 'LeadSponsorName,Phase,StartDate' })).toBe(
          'Only the 25 values held by the most studies are listed, of 3540 for LeadSponsorName, 58 for StartDate. Pass a larger groupLimit to list more.',
        );
      });

      it('speaks of one value when one is listed', async () => {
        answerWith(6, breakdown('Phase', 6, 1));

        expect(await noticeOf({ query: 'x', groupBy: 'Phase', groupLimit: 1 })).toBe(
          'Only the value held by the most studies is listed, of 6 for Phase. Pass a larger groupLimit to list more.',
        );
      });

      it('says nothing when every value is listed', async () => {
        answerWith(6, breakdown('Phase', 6));

        expect(await noticeOf({ query: 'x', groupBy: 'Phase' })).toBeUndefined();
      });

      const everySite =
        'LocationCity counts every site of the matching studies, not only those in the place searched for.';

      it.each([
        ['locationQuery', { locationQuery: 'Seattle' }],
        ['geoFilter', { geoFilter: 'distance(47.6,-122.3,50mi)' }],
        [
          'SEARCH[Location] in advancedFilter',
          { advancedFilter: 'SEARCH[Location](AREA[LocationCity]Seattle)' },
        ],
        ['AREA[LocationCountry] in query', { query: 'obesity AND AREA[LocationCountry]France' }],
        [
          'a DISTANCE[] in advancedFilter',
          { advancedFilter: 'AREA[LocationGeoPoint]DISTANCE[47.6,-122.3,50mi]' },
        ],
      ])('says that a site field reaches past a place searched by %s', async (_label, input) => {
        answerWith(3, breakdown('LocationCity', 3));

        expect(await noticeOf({ ...input, groupBy: 'LocationCity' })).toBe(everySite);
      });

      it.each([
        ['no place is searched for', { conditionQuery: 'obesity' }, 'LocationCity'],
        [
          'only the status of a site is',
          { advancedFilter: 'AREA[LocationStatus]RECRUITING' },
          'LocationCity',
        ],
        ['the field holds no site', { locationQuery: 'Seattle' }, 'LeadSponsorName'],
      ])('says nothing of sites when %s', async (_label, input, field) => {
        answerWith(3, breakdown(field, 3));

        expect(await noticeOf({ ...input, groupBy: field })).toBeUndefined();
      });

      it('names every site field once, after what it says of the cut', async () => {
        answerWith(9, breakdown('LocationCity', 9, 2), breakdown('LocationCountry', 2));

        expect(
          await noticeOf({
            locationQuery: 'Seattle',
            groupBy: 'LocationCity,LocationCountry',
            groupLimit: 2,
          }),
        ).toBe(
          'Only the 2 values held by the most studies are listed, of 9 for LocationCity. Pass a larger groupLimit to list more. LocationCity, LocationCountry count every site of the matching studies, not only those in the place searched for.',
        );
      });
    });

    it('declares field_invalid as thrown by the handler as well as the service', () => {
      const entry = getStudyCount.errors?.find((e) => e.reason === 'field_invalid');

      expect(entry).not.toHaveProperty('thrownBy');
      expect(entry?.when).toContain('names more than 5 fields');
    });
  });

  describe('format', () => {
    it('shows count for non-zero results', () => {
      const blocks = getStudyCount.format!({ totalCount: 42 });
      expect((blocks[0] as { text: string }).text).toBe('42 studies match the specified criteria.');
    });

    it('agrees with a count of one', () => {
      const blocks = getStudyCount.format!({ totalCount: 1 });
      expect((blocks[0] as { text: string }).text).toBe('1 study matches the specified criteria.');
    });

    it('shows count for zero results', () => {
      const blocks = getStudyCount.format!({ totalCount: 0 });
      expect((blocks[0] as { text: string }).text).toContain('0 studies match');
    });
  });
});
