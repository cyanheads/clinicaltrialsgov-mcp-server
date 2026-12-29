/**
 * @fileoverview Tests for clinicaltrials_find_eligible tool.
 * @module tests/mcp-server/tools/definitions/find-eligible.tool
 */

import { z } from '@cyanheads/mcp-ts-core';
import { JsonRpcErrorCode, rateLimited, validationError } from '@cyanheads/mcp-ts-core/errors';
import {
  createMockContext,
  getEnrichment,
  type MockContextLogger,
  runToolContract,
} from '@cyanheads/mcp-ts-core/testing';
import { afterEach, beforeEach, describe, expect, it, type Mock, vi } from 'vitest';

const { counters, mockGetService } = vi.hoisted(() => ({
  /** Every counter the tool module creates, by name, as each import creates it. */
  counters: new Map<string, { add: Mock; description: string; unit: string | undefined }>(),
  mockGetService: vi.fn(),
}));

vi.mock('@/services/clinical-trials/clinical-trials-service.js', () => ({
  getClinicalTrialsService: mockGetService,
}));

vi.mock('@cyanheads/mcp-ts-core/utils', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@cyanheads/mcp-ts-core/utils')>()),
  createCounter: (name: string, description: string, unit?: string) => {
    const counter = { add: vi.fn(), description, unit };
    counters.set(name, counter);
    return { add: counter.add };
  },
}));

import { findEligible, placeWords } from '@/mcp-server/tools/definitions/find-eligible.tool.js';
import { searchStudies } from '@/mcp-server/tools/definitions/search-studies.tool.js';
import { AREA_METADATA, areaIndex } from '../../../helpers/area-metadata.js';
import { readMarkdown } from '../../../helpers/commonmark.js';
import { expectLinearGrowth, LINE_BREAK_SHAPES } from '../../../helpers/cpu-timing.js';
import { loadStudyFixture, missingLeaves } from '../../../helpers/format-parity.js';
import { completeRecord, MARKDOWN_LOOKALIKES, misreadLines } from '../../../helpers/plain-text.js';

/** The counter the statically imported tool records to (#213). */
const ageAbove120Counter = counters.get('clinicaltrials.find_eligible.age_above_120');

/** A rejected call's structuredContent. */
interface Rejection {
  error: {
    code: number;
    data?: { issues?: unknown[]; reason?: string };
    message: string;
  };
}

/** How 2.11.5 refuses 121 years, from the age field's own bound (#213). */
const REFUSED_121_YEARS = {
  message:
    'Input validation error: Invalid arguments for tool clinicaltrials_find_eligible: age: Too big: expected number to be <=120',
  issues:
    '[{"origin":"number","code":"too_big","maximum":120,"inclusive":true,"path":["age"],"message":"Too big: expected number to be <=120"}]',
  text: 'Error: Input validation error: Invalid arguments for tool clinicaltrials_find_eligible: age: Too big: expected number to be <=120\n\n(reason invalid_arguments)',
};

/** The age property 2.11.5 advertises, byte for byte (#213). */
const AGE_SCHEMA_2_11_5 =
  '{"type":"integer","minimum":0,"maximum":120,"description":"Patient age as a whole number in ageUnit (years unless ageUnit says otherwise)."}';

/** The once-per-response caveat on the results path (#147), pinned verbatim. */
const CANDIDATE_NOTICE =
  'Candidates are matched on age, location, recruitment status, and a fuzzy condition search only. Inclusion/exclusion criteria were not checked, and a candidate can exclude the requested condition. Review each with clinicaltrials_get_study_record (nctId) before treating it as a match.';

const baseInput = {
  age: 30,
  sex: 'ALL' as const,
  conditions: ['Type 2 Diabetes'],
  location: { country: 'United States', state: 'Washington', city: 'Seattle' },
};

/** The queryLocn `baseInput.location` builds (#164). */
const BASE_LOCATION_QUERY =
  'SEARCH[Location](Seattle AND (AREA[LocationState]"Washington" OR AREA[LocationState]MISSING) AND AREA[LocationCountry]"United States")';

describe('findEligible', () => {
  const mockService = {
    countStudies: vi.fn(),
    getAreaIndex: vi.fn(),
    searchFits: vi.fn(),
    searchStudies: vi.fn(),
  };

  beforeEach(() => {
    vi.clearAllMocks();
    mockGetService.mockReturnValue(mockService as never);
    mockService.searchFits.mockReturnValue(true);
    // Tests that read the funnel set their own counts.
    mockService.countStudies.mockResolvedValue(0);
  });

  describe('input validation', () => {
    it('requires the conditions parameter', () => {
      const { conditions: _omitted, ...withoutConditions } = baseInput;
      expect(() => findEligible.input!.parse(withoutConditions)).toThrow();
    });

    it('rejects age outside 0-120', () => {
      expect(() => findEligible.input!.parse({ ...baseInput, age: -1 })).toThrow();
      expect(() => findEligible.input!.parse({ ...baseInput, age: 121 })).toThrow();
    });

    it('accepts boundary ages', () => {
      expect(() => findEligible.input!.parse({ ...baseInput, age: 0 })).not.toThrow();
      expect(() => findEligible.input!.parse({ ...baseInput, age: 120 })).not.toThrow();
    });

    it('rejects invalid sex', () => {
      expect(() => findEligible.input!.parse({ ...baseInput, sex: 'Other' })).toThrow();
    });

    it('accepts all valid sex values', () => {
      for (const sex of ['FEMALE', 'MALE', 'ALL'] as const) {
        expect(() => findEligible.input!.parse({ ...baseInput, sex })).not.toThrow();
      }
    });

    it('applies defaults for recruitingOnly, healthyVolunteer, and maxResults', () => {
      const input = findEligible.input!.parse(baseInput);
      expect(input.recruitingOnly).toBe(true);
      expect(input.healthyVolunteer).toBe(false);
      expect(input.maxResults).toBe(10);
    });

    it('keeps the maxResults minimum of 1 and sets no maximum (#153)', () => {
      expect(() => findEligible.input!.parse({ ...baseInput, maxResults: 0 })).toThrow();
      expect(() => findEligible.input!.parse({ ...baseInput, maxResults: 1.5 })).toThrow();
      for (const maxResults of [1, 50, 51, 1000, 1001, 5000]) {
        expect(findEligible.input!.parse({ ...baseInput, maxResults }).maxResults).toBe(maxResults);
      }
    });

    it('defaults locationLimit, keeps its minimum of 1, and sets no maximum (#100, #153)', () => {
      expect(findEligible.input!.parse(baseInput).locationLimit).toBe(10);
      expect(() => findEligible.input!.parse({ ...baseInput, locationLimit: 0 })).toThrow();
      expect(() => findEligible.input!.parse({ ...baseInput, locationLimit: 1.5 })).toThrow();
      for (const locationLimit of [1, 500, 501, 1_000_000]) {
        expect(() => findEligible.input!.parse({ ...baseInput, locationLimit })).not.toThrow();
      }
    });

    it('requires location.country', () => {
      expect(() =>
        findEligible.input!.parse({ ...baseInput, location: { state: 'WA' } }),
      ).toThrow();
    });
  });

  describe('handler', () => {
    it('returns studies from the API', async () => {
      const study = { protocolSection: { identificationModule: { nctId: 'NCT12345678' } } };
      mockService.searchStudies.mockResolvedValue({ studies: [study], totalCount: 1 });

      const ctx = createMockContext({ errors: findEligible.errors });
      const result = await findEligible.handler(findEligible.input!.parse(baseInput), ctx);

      expect(result.studies).toHaveLength(1);
      expect(result.totalCount).toBe(1);
    });

    it('builds condition query with quoting and OR', async () => {
      mockService.searchStudies.mockResolvedValue({ studies: [], totalCount: 0 });
      const ctx = createMockContext({ errors: findEligible.errors });
      await findEligible.handler(
        findEligible.input!.parse({
          ...baseInput,
          conditions: ['Type 2 Diabetes', 'Hypertension'],
        }),
        ctx,
      );

      expect(mockService.searchStudies).toHaveBeenCalledWith(
        expect.objectContaining({ queryCond: '"Type 2 Diabetes" OR Hypertension' }),
        ctx,
      );
    });

    it('does not quote single-word conditions', async () => {
      mockService.searchStudies.mockResolvedValue({ studies: [], totalCount: 0 });
      const ctx = createMockContext({ errors: findEligible.errors });
      await findEligible.handler(
        findEligible.input!.parse({ ...baseInput, conditions: ['Asthma'] }),
        ctx,
      );

      expect(mockService.searchStudies).toHaveBeenCalledWith(
        expect.objectContaining({ queryCond: 'Asthma' }),
        ctx,
      );
    });

    it('keeps the next OR operand separate in every query and the replay (#227)', async () => {
      mockService.searchStudies.mockResolvedValue({ studies: [], totalCount: 0 });
      const result = await runToolContract(findEligible, {
        ...baseInput,
        conditions: ['Type 2 Diabetes\\', 'ALS'],
      });
      const expected = '"Type 2 Diabetes\\\\" OR ALS';
      expect(mockService.searchStudies.mock.calls[0]![0].queryCond).toBe(expected);
      expect(mockService.countStudies.mock.calls.map(([p]) => p.queryCond)).toEqual([
        expected,
        expected,
        expected,
      ]);
      expect(result.structuredContent).toMatchObject({
        searchCriteria: { conditionQuery: expected },
      });
      expect(
        readMarkdown((result.content as { text: string }[]).map((b) => b.text).join('\n')),
      ).toContain(`conditionQuery=${expected}`);
    });

    it('sends a single-token condition carrying punctuation or balanced ( ) [ ] exactly as written', async () => {
      mockService.searchStudies.mockResolvedValue({ studies: [], totalCount: 0 });
      const ctx = createMockContext({ errors: findEligible.errors });
      await findEligible.handler(
        findEligible.input!.parse({
          ...baseInput,
          conditions: ['COVID-19(SARS-CoV-2)', 'AREA[Condition]melanoma', 'Non-Hodgkin Lymphoma'],
        }),
        ctx,
      );

      const expected = 'COVID-19(SARS-CoV-2) OR AREA[Condition]melanoma OR "Non-Hodgkin Lymphoma"';
      expect(mockService.searchStudies).toHaveBeenCalledWith(
        expect.objectContaining({ queryCond: expected }),
        ctx,
      );
      expect(
        mockService.countStudies.mock.calls.map(
          (call) => (call[0] as { queryCond: string }).queryCond,
        ),
      ).toEqual([expected, expected, expected]);
      expect((getEnrichment(ctx).searchCriteria as { conditionQuery: string }).conditionQuery).toBe(
        expected,
      );
    });

    // One case per side of each test quoteQueryTerm applies; query-helpers.test.ts
    // holds the full table (#230).
    it.each([
      [['Acute Lymphoblastic Leukemia', 'ALL'], '"Acute Lymphoblastic Leukemia" OR "ALL"'],
      [['Acute Lymphoblastic Leukemia', 'all'], '"Acute Lymphoblastic Leukemia" OR all'],
      [['HER2(+)', 'HER2(3+)'], '"HER2(+)" OR HER2(3+)'],
      [['HER2[2+]', 'TILT[StudyFirstPostDate]x'], '"HER2[2+]" OR TILT[StudyFirstPostDate]x'],
    ])(
      'quotes what upstream misreads as syntax in %j on the search, every funnel count, and the replay (#230)',
      async (conditions, expected) => {
        mockService.searchStudies.mockResolvedValue({ studies: [], totalCount: 0 });
        const result = await runToolContract(findEligible, { ...baseInput, conditions });

        expect(mockService.searchStudies.mock.calls.map(([p]) => p.queryCond)).toEqual([expected]);
        expect(mockService.countStudies.mock.calls.map(([p]) => p.queryCond)).toEqual([
          expected,
          expected,
          expected,
        ]);
        expect(result.structuredContent).toMatchObject({
          searchCriteria: { conditions, conditionQuery: expected },
        });
        expect(
          readMarkdown((result.content as { text: string }[]).map((b) => b.text).join('\n')),
        ).toContain(`conditionQuery=${expected}`);
      },
    );

    it('builds location query from city, state, country', async () => {
      mockService.searchStudies.mockResolvedValue({ studies: [], totalCount: 0 });
      const ctx = createMockContext({ errors: findEligible.errors });
      await findEligible.handler(findEligible.input!.parse(baseInput), ctx);

      expect(mockService.searchStudies).toHaveBeenCalledWith(
        expect.objectContaining({
          queryLocn: BASE_LOCATION_QUERY,
        }),
        ctx,
      );
    });

    it('builds location from country only', async () => {
      mockService.searchStudies.mockResolvedValue({ studies: [], totalCount: 0 });
      const ctx = createMockContext({ errors: findEligible.errors });
      await findEligible.handler(
        findEligible.input!.parse({
          ...baseInput,
          location: { country: 'United States' },
        }),
        ctx,
      );

      expect(mockService.searchStudies).toHaveBeenCalledWith(
        expect.objectContaining({
          queryLocn: 'SEARCH[Location](AREA[LocationCountry]"United States")',
        }),
        ctx,
      );
    });

    it('builds status filter when recruitingOnly is true', async () => {
      mockService.searchStudies.mockResolvedValue({ studies: [], totalCount: 0 });
      const ctx = createMockContext({ errors: findEligible.errors });
      await findEligible.handler(findEligible.input!.parse(baseInput), ctx);

      expect(mockService.searchStudies).toHaveBeenCalledWith(
        expect.objectContaining({
          filterOverallStatus: ['RECRUITING'],
        }),
        ctx,
      );
    });

    it('omits status filter when recruitingOnly is false', async () => {
      mockService.searchStudies.mockResolvedValue({ studies: [], totalCount: 0 });
      const ctx = createMockContext({ errors: findEligible.errors });
      await findEligible.handler(
        findEligible.input!.parse({ ...baseInput, recruitingOnly: false }),
        ctx,
      );

      expect(mockService.searchStudies).toHaveBeenCalledWith(
        expect.objectContaining({ filterOverallStatus: undefined }),
        ctx,
      );
    });

    it('includes sex filter in advancedFilter when sex is not All', async () => {
      mockService.searchStudies.mockResolvedValue({ studies: [], totalCount: 0 });
      const ctx = createMockContext({ errors: findEligible.errors });
      await findEligible.handler(findEligible.input!.parse({ ...baseInput, sex: 'FEMALE' }), ctx);

      const call = mockService.searchStudies.mock.calls[0]![0];
      expect(call.filterAdvanced).toContain('(AREA[Sex]"ALL" OR AREA[Sex]FEMALE)');
    });

    // Bare, ALL is "every study": the filter let a FEMALE request match male-only trials (#242).
    it.each(['FEMALE', 'MALE'] as const)(
      'quotes the ALL of the %s filter on the search and in the replay',
      async (sex) => {
        mockService.searchStudies.mockResolvedValue({ studies: [], totalCount: 0 });
        const result = await runToolContract(findEligible, { ...baseInput, sex });
        const filter = `(AREA[MinimumAge]RANGE[MIN, 30 years] OR AREA[MinimumAge]MISSING) AND (AREA[MaximumAge]RANGE[30 years, MAX] OR AREA[MaximumAge]MISSING) AND (AREA[Sex]"ALL" OR AREA[Sex]${sex})`;

        expect(mockService.searchStudies.mock.calls[0]![0].filterAdvanced).toBe(filter);
        expect(result.structuredContent).toMatchObject({
          searchCriteria: { advancedFilter: filter },
        });
        expect(
          readMarkdown((result.content as { text: string }[]).map((b) => b.text).join('\n')),
        ).toContain(`advancedFilter=${filter}`);
      },
    );

    it('omits sex filter when sex is All', async () => {
      mockService.searchStudies.mockResolvedValue({ studies: [], totalCount: 0 });
      const ctx = createMockContext({ errors: findEligible.errors });
      await findEligible.handler(findEligible.input!.parse(baseInput), ctx);

      const call = mockService.searchStudies.mock.calls[0]![0];
      expect(call.filterAdvanced).not.toContain('AREA[Sex]');
    });

    it('includes healthy volunteer filter when set', async () => {
      mockService.searchStudies.mockResolvedValue({ studies: [], totalCount: 0 });
      const ctx = createMockContext({ errors: findEligible.errors });
      await findEligible.handler(
        findEligible.input!.parse({ ...baseInput, healthyVolunteer: true }),
        ctx,
      );

      const call = mockService.searchStudies.mock.calls[0]![0];
      expect(call.filterAdvanced).toContain('AREA[HealthyVolunteers]true');
    });

    it('includes age range filters in advancedFilter', async () => {
      mockService.searchStudies.mockResolvedValue({ studies: [], totalCount: 0 });
      const ctx = createMockContext({ errors: findEligible.errors });
      await findEligible.handler(findEligible.input!.parse(baseInput), ctx);

      const call = mockService.searchStudies.mock.calls[0]![0];
      expect(call.filterAdvanced).toContain('AREA[MinimumAge]RANGE[MIN, 30 years]');
      expect(call.filterAdvanced).toContain('AREA[MaximumAge]RANGE[30 years, MAX]');
    });

    it('ORs each age bound with its MISSING counterpart so an open-ended bound qualifies (#105)', async () => {
      // An AREA[Field]RANGE[…] predicate matches only studies that publish the
      // field, so a closed range on MaximumAge drops every "18 Years and older"
      // study — the majority shape among recruiting trials. An absent bound is
      // unbounded, not disqualifying.
      mockService.searchStudies.mockResolvedValue({ studies: [], totalCount: 0 });
      const ctx = createMockContext({ errors: findEligible.errors });
      await findEligible.handler(findEligible.input!.parse(baseInput), ctx);

      const call = mockService.searchStudies.mock.calls[0]![0];
      expect(call.filterAdvanced).toContain(
        '(AREA[MinimumAge]RANGE[MIN, 30 years] OR AREA[MinimumAge]MISSING)',
      );
      expect(call.filterAdvanced).toContain(
        '(AREA[MaximumAge]RANGE[30 years, MAX] OR AREA[MaximumAge]MISSING)',
      );
    });

    it('keeps the Sex and HealthyVolunteers arms strict — no MISSING widening (#105)', async () => {
      // An unstated healthy-volunteer policy is not an affirmative yes, and an
      // unrestricted study registers a literal Sex: ALL rather than omitting the
      // field. Neither arm takes the MISSING widening the age bounds need —
      // guards against it being applied by pattern across every AREA[] predicate.
      mockService.searchStudies.mockResolvedValue({ studies: [], totalCount: 0 });
      const ctx = createMockContext({ errors: findEligible.errors });
      await findEligible.handler(
        findEligible.input!.parse({ ...baseInput, healthyVolunteer: true, sex: 'FEMALE' }),
        ctx,
      );

      const call = mockService.searchStudies.mock.calls[0]![0];
      expect(call.filterAdvanced).toContain('AREA[HealthyVolunteers]true');
      expect(call.filterAdvanced).not.toContain('AREA[HealthyVolunteers]MISSING');
      expect(call.filterAdvanced).toContain('(AREA[Sex]"ALL" OR AREA[Sex]FEMALE)');
      expect(call.filterAdvanced).not.toContain('AREA[Sex]MISSING');
    });

    it('carries an open-ended-age study through both channels without inventing a bound (#105)', async () => {
      // The shape the widened predicate now admits: minimumAge published,
      // maximumAge absent. structuredContent must carry the record verbatim and
      // format() must render the one-sided bound as "≥", never fabricate an
      // upper bound or drop the field.
      const openEnded = {
        protocolSection: {
          identificationModule: { nctId: 'NCT06907862', briefTitle: '18 and older trial' },
          statusModule: { overallStatus: 'RECRUITING' },
          eligibilityModule: { minimumAge: '18 Years', sex: 'ALL' },
        },
      };
      mockService.searchStudies.mockResolvedValue({ studies: [openEnded], totalCount: 1 });
      const ctx = createMockContext({ errors: findEligible.errors });
      const result = await findEligible.handler(
        findEligible.input!.parse({ ...baseInput, age: 58 }),
        ctx,
      );

      const elig = (result.studies[0] as typeof openEnded).protocolSection.eligibilityModule;
      expect(elig.minimumAge).toBe('18 Years');
      expect(elig).not.toHaveProperty('maximumAge');

      const text = (findEligible.format!(result)[0] as { text: string }).text;
      expect(text).toContain('Demographic criteria: Age: ≥18 Years');
      expect(text).not.toMatch(/Age: 18 Years–/);
    });

    it('uses maxResults as pageSize', async () => {
      mockService.searchStudies.mockResolvedValue({ studies: [], totalCount: 0 });
      const ctx = createMockContext({ errors: findEligible.errors });
      await findEligible.handler(findEligible.input!.parse({ ...baseInput, maxResults: 25 }), ctx);

      expect(mockService.searchStudies).toHaveBeenCalledWith(
        expect.objectContaining({ pageSize: 25 }),
        ctx,
      );
    });

    it('opts out of the EnrollmentCount sentinel filter (regression for #41)', async () => {
      // Eligibility matches care about who can enroll, not whether the
      // sponsor published an enrollment count. The sentinel filter would
      // drop otherwise-valid matches.
      mockService.searchStudies.mockResolvedValue({ studies: [], totalCount: 0 });
      const ctx = createMockContext({ errors: findEligible.errors });
      await findEligible.handler(findEligible.input!.parse(baseInput), ctx);

      expect(mockService.searchStudies).toHaveBeenCalledWith(
        expect.objectContaining({ includeUnknownEnrollment: true }),
        ctx,
      );
    });

    it('requests the eligibility field set', async () => {
      mockService.searchStudies.mockResolvedValue({ studies: [], totalCount: 0 });
      const ctx = createMockContext({ errors: findEligible.errors });
      await findEligible.handler(findEligible.input!.parse(baseInput), ctx);

      const call = mockService.searchStudies.mock.calls[0]![0];
      expect(call.fields).toContain('NCTId');
      expect(call.fields).toContain('MinimumAge');
      expect(call.fields).toContain('LocationCity');
      expect(call.fields).toContain('HealthyVolunteers');
      expect(call.fields).toContain('CentralContact');
    });

    it('echoes search criteria including the reproducible query strings in enrichment (#91)', async () => {
      mockService.searchStudies.mockResolvedValue({ studies: [], totalCount: 0 });
      const ctx = createMockContext({ errors: findEligible.errors });
      await findEligible.handler(findEligible.input!.parse(baseInput), ctx);

      const enrichment = getEnrichment(ctx);
      // The exact upstream query strings ride alongside the normalized echo so a
      // caller can reproduce the full match set via clinicaltrials_search_studies.
      expect(enrichment.searchCriteria).toEqual({
        conditions: ['Type 2 Diabetes'],
        location: BASE_LOCATION_QUERY,
        age: 30,
        sex: 'ALL',
        conditionQuery: '"Type 2 Diabetes"',
        statusFilter: ['RECRUITING'],
        advancedFilter:
          '(AREA[MinimumAge]RANGE[MIN, 30 years] OR AREA[MinimumAge]MISSING) AND (AREA[MaximumAge]RANGE[30 years, MAX] OR AREA[MaximumAge]MISSING)',
      });
    });

    it('omits statusFilter and folds sex + healthy-volunteer into the echoed advancedFilter (#91)', async () => {
      mockService.searchStudies.mockResolvedValue({ studies: [], totalCount: 0 });
      const ctx = createMockContext({ errors: findEligible.errors });
      await findEligible.handler(
        findEligible.input!.parse({
          ...baseInput,
          sex: 'FEMALE',
          healthyVolunteer: true,
          recruitingOnly: false,
        }),
        ctx,
      );

      const sc = getEnrichment(ctx).searchCriteria as Record<string, unknown>;
      // recruitingOnly=false → no status filter applied, so none is echoed.
      expect(sc.statusFilter).toBeUndefined();
      expect(sc.conditionQuery).toBe('"Type 2 Diabetes"');
      expect(sc.advancedFilter).toContain('(AREA[Sex]"ALL" OR AREA[Sex]FEMALE)');
      expect(sc.advancedFilter).toContain('AREA[HealthyVolunteers]true');
    });

    it('provides notice in enrichment when no studies found', async () => {
      mockService.searchStudies.mockResolvedValue({ studies: [], totalCount: 0 });
      const ctx = createMockContext({ errors: findEligible.errors });
      await findEligible.handler(findEligible.input!.parse(baseInput), ctx);

      const enrichment = getEnrichment(ctx);
      expect(enrichment.notice).toEqual(expect.any(String));
      expect(enrichment.notice).not.toBe('');
    });

    // Each hint is proven on the stage it widens: condition and location both
    // match and the demographics stage is the one that collapsed (#50).
    describe('hints on a demographics-stage collapse', () => {
      beforeEach(() => {
        mockService.searchStudies.mockResolvedValue({ studies: [], totalCount: 0 });
        mockService.countStudies.mockResolvedValue(5);
      });

      const noticeFor = async (overrides: Record<string, unknown>) => {
        const ctx = createMockContext({ errors: findEligible.errors });
        await findEligible.handler(findEligible.input!.parse({ ...baseInput, ...overrides }), ctx);
        return getEnrichment(ctx).notice as string;
      };

      it('hints about extreme age in enrichment notice', async () => {
        expect(await noticeFor({ age: 120 })).toContain('extreme');
      });

      it('notes that all-sexes studies are already included for MALE and FEMALE, and omits it for ALL (#259)', async () => {
        for (const sex of ['MALE', 'FEMALE'] as const) {
          const notice = await noticeFor({ sex });
          expect(notice).toContain('Studies open to all sexes are already included.');
          expect(notice).not.toContain('sex="ALL"');
        }
        const allNotice = await noticeFor({ sex: 'ALL' });
        expect(allNotice).not.toContain('open to all sexes');
        expect(allNotice).not.toContain('sex="ALL"');
      });

      it('carries the updated sex notice on both structuredContent.notice and content[] (#259)', async () => {
        mockService.countStudies
          .mockResolvedValueOnce(503)
          .mockResolvedValueOnce(29)
          .mockResolvedValueOnce(3);
        const result = await runToolContract(findEligible, {
          age: 30,
          sex: 'MALE',
          conditions: ['postpartum hemorrhage'],
          location: { country: 'France' },
        });
        const notice = (result.structuredContent as { notice: string }).notice;
        const text = (result.content as { text: string }[]).map((b) => b.text).join('\n');
        expect(notice).toBe(
          'No studies found for "postpartum hemorrhage" matching the specified criteria. 3 studies match condition + location + status, but none pass the age/sex filters. Studies open to all sexes are already included.',
        );
        expect(notice).not.toContain('sex="ALL"');
        expect(text).toContain('Studies open to all sexes are already included.');
        expect(text).not.toContain('sex="ALL"');
      });

      it('hints about healthy volunteer restriction in enrichment notice', async () => {
        expect(await noticeFor({ healthyVolunteer: true })).toContain('healthy volunteers');
      });

      it('does not blame recruiting status when every local study recruits', async () => {
        expect(await noticeFor({})).not.toContain('recruitingOnly=false');
      });

      it('names the filters applied after status', async () => {
        expect(await noticeFor({ age: 120, sex: 'MALE', healthyVolunteer: true })).toBe(
          'No studies found for "Type 2 Diabetes" matching the specified criteria. 5 studies match condition + location + status, but none pass the age/sex/healthy volunteer filters. Age 120 is at the extreme of typical trial ranges. Few trials enroll this age group. Studies open to all sexes are already included. Many studies do not accept healthy volunteers. Set healthyVolunteer=false if the patient has a relevant condition.',
        );
      });
    });

    it('hints about widening the location in enrichment notice', async () => {
      mockService.searchStudies.mockResolvedValue({ studies: [], totalCount: 0 });
      mockService.countStudies.mockImplementation(async (params: { queryLocn?: string }) =>
        params.queryLocn ? 0 : 40,
      );
      const ctx = createMockContext({ errors: findEligible.errors });
      await findEligible.handler(findEligible.input!.parse(baseInput), ctx);

      const enrichment = getEnrichment(ctx);
      expect(enrichment.notice).toContain('Remove city/state to search the whole country');
      expect(enrichment.notice).toContain('location.near');
    });

    it.each([
      [
        { city: 'San Juan', state: 'Puerto Rico', country: 'United States' },
        'Remove city/state and set country to Puerto Rico, as the registry files it, to search all of it, or replace city/state with location.near',
      ],
      [
        { city: 'Hong Kong', country: 'China' },
        'Remove city/state and set country to Hong Kong, as the registry files it, to search all of it, or replace city/state with location.near',
      ],
      // The territory is all that was asked for, so only a radius reaches past it.
      [{ state: 'Puerto Rico', country: 'United States' }, 'To widen the search past the country'],
      [{ city: 'Shatin', country: 'Hong Kong' }, 'Remove city/state to search the whole country'],
    ])('names a wider location for %j (#276)', async (location, advice) => {
      mockService.searchStudies.mockResolvedValue({ studies: [], totalCount: 0 });
      mockService.countStudies.mockImplementation(async (params: { queryLocn?: string }) =>
        params.queryLocn ? 0 : 40,
      );
      const ctx = createMockContext({ errors: findEligible.errors });
      await findEligible.handler(findEligible.input!.parse({ ...baseInput, location }), ctx);
      expect(getEnrichment(ctx).notice).toContain(advice);
    });

    // Every step the no-match notice names must widen the stage where the
    // funnel collapsed: advice for a later stage cannot help, and advice that
    // repeats the request sends the caller round in a circle (#185).
    describe('no-match notice names only steps that widen the collapsed stage (#185)', () => {
      const GEO_STEP =
        "geocode the patient's location and replay searchCriteria through clinicaltrials_search_studies with geoFilter=distance(lat,lon,radius), the radius carrying a mi or km suffix (distance(47.6,-122.3,50mi)), in place of locationQuery and with includeUnknownEnrollment=true";
      const occurrences = (text: string, needle: string) => text.split(needle).length - 1;

      const run = async (input: z.input<typeof findEligible.input>) => {
        const result = await runToolContract(findEligible, input);
        const notice = (result.structuredContent as { notice: string }).notice;
        const text = (result.content as { text: string }[]).map((b) => b.text).join('\n');
        return { notice, text };
      };

      beforeEach(() => {
        mockService.searchStudies.mockResolvedValue({ studies: [], totalCount: 0 });
      });

      describe('location stage — the condition matches, the location does not', () => {
        beforeEach(() => {
          mockService.countStudies.mockImplementation(async (params: { queryLocn?: string }) =>
            params.queryLocn ? 0 : 1224,
          );
        });

        it('gives a country-only request the geoFilter replay and no country advice', async () => {
          const { notice } = await run({
            ...baseInput,
            conditions: ['sickle cell'],
            location: { country: 'Tuvalu' },
          });

          expect(notice).toBe(
            `No studies found for "sickle cell" matching the specified criteria. 1224 studies match the condition, but none are in the specified location. To widen the search past the country, ${GEO_STEP}.`,
          );
          expect(notice).not.toContain('just the country');
          expect(notice).not.toContain('Remove city/state');
        });

        it.each([
          { shape: 'city', location: { country: 'United States', city: 'Nome' } },
          { shape: 'state', location: { country: 'United States', state: 'Wyoming' } },
          {
            shape: 'city and state',
            location: { country: 'United States', state: 'Alaska', city: 'Nome' },
          },
        ])(
          'names removing city/state once for a $shape request, then location.near (#205)',
          async ({ location }) => {
            const { notice } = await run({ ...baseInput, conditions: ['sickle cell'], location });

            expect(notice).toBe(
              `No studies found for "sickle cell" matching the specified criteria. 1224 studies match the condition, but none are in the specified location. Remove city/state to search the whole country, or replace them with location.near — the patient's coordinates and a radiusMi, default 50 — to match sites by distance.`,
            );
            expect(notice).not.toContain('geoFilter');
            expect(occurrences(notice, 'city/state')).toBe(1);
            expect(notice).not.toContain('just the country');
          },
        );

        it('reaches content[] once, through the enrichment trailer', async () => {
          const { notice, text } = await run({ ...baseInput, location: { country: 'Tuvalu' } });

          expect(occurrences(text, 'replay searchCriteria')).toBe(1);
          expect(text).toContain('No candidate studies found.');
          expect(notice).toContain('replay searchCriteria');
        });
      });

      describe('condition stage — nothing matches the condition alone', () => {
        // Every later-stage hint would fire here if the branch still offered them.
        const everyLaterHint = {
          ...baseInput,
          conditions: ['qqzxvw nonexistent disorder'],
          age: 120,
          sex: 'MALE' as const,
          healthyVolunteer: true,
          recruitingOnly: true,
        };

        it('names only condition-level steps', async () => {
          const { notice } = await run(everyLaterHint);

          expect(notice).toBe(
            'No studies found for "qqzxvw nonexistent disorder" matching the specified criteria. No study matches the condition alone, before any location, age, sex, healthy-volunteer, or status filter, so relaxing those cannot help. Add a synonym, a broader term, or a MeSH term as another conditions entry (entries are ORed), or use fewer words: an entry with spaces matches as a phrase. A biomarker or treatment named in the same entry belongs in query, which is combined with conditions by AND.',
          );
        });

        it.each([
          'extreme',
          'sex="ALL"',
          'open to all sexes',
          'healthyVolunteer=false',
          'recruitingOnly=false',
          'just the country',
          'city/state',
          'geoFilter',
        ])('offers no %s step', async (step) => {
          const { notice } = await run(everyLaterHint);
          expect(notice).not.toContain(step);
        });
      });
    });

    it('sets the candidate notice when studies are found (#147)', async () => {
      const study = { protocolSection: { identificationModule: { nctId: 'NCT12345678' } } };
      mockService.searchStudies.mockResolvedValue({ studies: [study], totalCount: 1 });

      const ctx = createMockContext({ errors: findEligible.errors });
      await findEligible.handler(findEligible.input!.parse(baseInput), ctx);

      const enrichment = getEnrichment(ctx);
      expect(enrichment.notice).toBe(CANDIDATE_NOTICE);
    });
  });

  // `age` is read in `ageUnit`, passed upstream unconverted; ClinicalTrials.gov
  // compares ages across units itself. Years stays the default and its requests
  // and surfaces are unchanged.
  describe('age units (#162)', () => {
    const textOf = (result: Awaited<ReturnType<typeof runToolContract>>) =>
      (result.content as { text: string }[]).map((b) => b.text).join('\n');
    const yearsFilter =
      '(AREA[MinimumAge]RANGE[MIN, 30 years] OR AREA[MinimumAge]MISSING) AND (AREA[MaximumAge]RANGE[30 years, MAX] OR AREA[MaximumAge]MISSING)';

    beforeEach(() => {
      mockService.searchStudies.mockResolvedValue({ studies: [], totalCount: 0 });
    });

    it('sends and echoes a years age with no unit field when ageUnit is omitted', async () => {
      const result = await runToolContract(findEligible, baseInput);

      expect(mockService.searchStudies.mock.calls[0]![0].filterAdvanced).toBe(yearsFilter);
      const sc = (result.structuredContent as { searchCriteria: Record<string, unknown> })
        .searchCriteria;
      expect(sc.age).toBe(30);
      expect(sc).not.toHaveProperty('ageUnit');
      expect(sc.advancedFilter).toBe(yearsFilter);
      expect(readMarkdown(textOf(result))).toContain(
        `Search: conditions=[Type 2 Diabetes] | location=${BASE_LOCATION_QUERY} | age=30 | sex=ALL`,
      );
    });

    it('names an extreme years age without a unit', async () => {
      // The demographics stage collapsed: the one the age note can widen.
      mockService.countStudies.mockResolvedValue(5);
      const result = await runToolContract(findEligible, { ...baseInput, age: 120 });

      expect((result.structuredContent as { notice: string }).notice).toContain(
        ' Age 120 is at the extreme of typical trial ranges. Few trials enroll this age group.',
      );
    });

    it.each(['years', '', ' ', 'Years', 'year', ' YEARS '])(
      'treats ageUnit %j exactly as an omitted unit on both surfaces',
      async (ageUnit) => {
        const omitted = await runToolContract(findEligible, baseInput);
        const omittedCall = mockService.searchStudies.mock.calls[0]![0];
        vi.clearAllMocks();
        mockService.searchStudies.mockResolvedValue({ studies: [], totalCount: 0 });
        mockService.countStudies.mockResolvedValue(0);

        const given = await runToolContract(findEligible, { ...baseInput, ageUnit });

        expect(given.isError).toBeFalsy();
        expect(mockService.searchStudies.mock.calls[0]![0]).toEqual(omittedCall);
        expect(given.structuredContent).toEqual(omitted.structuredContent);
        expect(textOf(given)).toBe(textOf(omitted));
      },
    );

    it('sends months unconverted in both age clauses and echoes the unit', async () => {
      const result = await runToolContract(findEligible, {
        ...baseInput,
        age: 7,
        ageUnit: 'months',
      });
      const monthsFilter =
        '(AREA[MinimumAge]RANGE[MIN, 7 months] OR AREA[MinimumAge]MISSING) AND (AREA[MaximumAge]RANGE[7 months, MAX] OR AREA[MaximumAge]MISSING)';

      expect(result.isError).toBeFalsy();
      expect(mockService.searchStudies.mock.calls[0]![0].filterAdvanced).toBe(monthsFilter);
      const sc = (result.structuredContent as { searchCriteria: Record<string, unknown> })
        .searchCriteria;
      expect(sc).toMatchObject({ age: 7, ageUnit: 'months', advancedFilter: monthsFilter });
      const seen = readMarkdown(textOf(result));
      expect(seen).toContain('| age=7 months | sex=ALL');
      expect(seen).toContain(`advancedFilter=${monthsFilter}`);
    });

    it.each(['weeks', 'days'] as const)('sends and echoes %s the same way', async (ageUnit) => {
      const result = await runToolContract(findEligible, { ...baseInput, age: 30, ageUnit });

      const filter = mockService.searchStudies.mock.calls[0]![0].filterAdvanced as string;
      expect(filter).toContain(`AREA[MinimumAge]RANGE[MIN, 30 ${ageUnit}]`);
      expect(filter).toContain(`AREA[MaximumAge]RANGE[30 ${ageUnit}, MAX]`);
      expect(filter).not.toContain('years');
      expect(result.structuredContent).toMatchObject({ searchCriteria: { age: 30, ageUnit } });
      expect(readMarkdown(textOf(result))).toContain(`| age=30 ${ageUnit} | sex=ALL`);
    });

    // ClinicalTrials.gov reads a 7-day week, a 30-day month, and a 360-day
    // year, so each unit's maximum is 120 of its years and one past it reads
    // past 120 years upstream (#213).
    it.each([
      ['years', 120],
      ['months', 1440],
      ['weeks', 6171],
      ['days', 43_200],
    ] as const)(
      'keeps age an integer from 0 to 120 years in %s, at most %i',
      async (ageUnit, maximum) => {
        for (const age of [0, maximum]) {
          expect(() => findEligible.input!.parse({ ...baseInput, age, ageUnit })).not.toThrow();
        }
        for (const age of [-1, 0.5, 6.5]) {
          expect(() => findEligible.input!.parse({ ...baseInput, age, ageUnit })).toThrow();
        }

        const result = await runToolContract(findEligible, {
          ...baseInput,
          age: maximum + 1,
          ageUnit,
        });
        const { error } = result.structuredContent as Rejection;
        expect(result.isError).toBe(true);
        expect(error.code).toBe(JsonRpcErrorCode.InvalidParams);
        expect(error.data?.reason).toBe('invalid_arguments');
        expect(error.message).toBe(
          `Input validation error: Invalid arguments for tool clinicaltrials_find_eligible: age: Too big: expected number to be <=${maximum}`,
        );
        expect(mockService.searchStudies).not.toHaveBeenCalled();
      },
    );

    it('accepts 180 days, sends it unconverted, and returns candidates (#213)', async () => {
      mockService.searchStudies.mockResolvedValue({
        studies: [
          {
            protocolSection: {
              identificationModule: { nctId: 'NCT00000001', briefTitle: 'Infant leukemia study' },
              statusModule: { overallStatus: 'RECRUITING' },
            },
          },
        ],
        totalCount: 1,
      });
      const daysFilter =
        '(AREA[MinimumAge]RANGE[MIN, 180 days] OR AREA[MinimumAge]MISSING) AND (AREA[MaximumAge]RANGE[180 days, MAX] OR AREA[MaximumAge]MISSING)';

      const result = await runToolContract(findEligible, {
        age: 180,
        ageUnit: 'days',
        sex: 'ALL',
        conditions: ['leukemia'],
        location: { country: 'United States' },
      });

      expect(result.isError).toBeFalsy();
      expect(mockService.searchStudies.mock.calls[0]![0].filterAdvanced).toBe(daysFilter);
      const structured = result.structuredContent as {
        searchCriteria: Record<string, unknown>;
        studies: unknown[];
      };
      expect(structured.studies).toHaveLength(1);
      expect(structured.searchCriteria).toMatchObject({
        age: 180,
        ageUnit: 'days',
        advancedFilter: daysFilter,
      });
      expect(readMarkdown(textOf(result))).toContain('| age=180 days | sex=ALL');
    });

    it('refuses 121 years with the code, reason, message, and issue it always has (#213)', async () => {
      const result = await runToolContract(findEligible, { ...baseInput, age: 121 });
      const { error } = result.structuredContent as Rejection;

      expect(result.isError).toBe(true);
      expect(error.code).toBe(JsonRpcErrorCode.InvalidParams);
      expect(error.data?.reason).toBe('invalid_arguments');
      expect(error.message).toBe(REFUSED_121_YEARS.message);
      expect(JSON.stringify(error.data?.issues)).toBe(REFUSED_121_YEARS.issues);
      expect(textOf(result)).toBe(REFUSED_121_YEARS.text);
    });

    // The per-unit bound sits on the root, which Zod skips after another
    // field's error unless told otherwise; the age field's own bound never was.
    it.each([
      { age: 121, ageUnit: undefined, maximum: 120 },
      { age: 43_201, ageUnit: 'days', maximum: 43_200 },
    ])(
      'reports $age $ageUnit past its maximum beside an error in another field (#213)',
      ({ age, ageUnit, maximum }) => {
        const parsed = findEligible.input!.safeParse({ ...baseInput, age, ageUnit, sex: 'X' });

        expect(
          parsed.error?.issues.map(({ code, path, message }) => ({ code, path, message })),
        ).toEqual(
          expect.arrayContaining([
            expect.objectContaining({ code: 'invalid_value', path: ['sex'] }),
            {
              code: 'too_big',
              path: ['age'],
              message: `Too big: expected number to be <=${maximum}`,
            },
          ]),
        );
        expect(parsed.error?.issues).toHaveLength(2);
      },
    );

    it('reports only the age field error when age is not a whole number (#213)', () => {
      const parsed = findEligible.input!.safeParse({
        ...baseInput,
        age: 43_200.5,
        ageUnit: 'days',
      });

      expect(parsed.error?.issues.map(({ code, path }) => ({ code, path }))).toEqual([
        { code: 'invalid_type', path: ['age'] },
      ]);
    });

    it.each([null, undefined, [], 'age 30'])(
      'rejects arguments %j that are not an object before the age bound reads them (#213)',
      (args) => {
        const parsed = findEligible.input!.safeParse(args);

        expect(parsed.error?.issues.map(({ code, path }) => ({ code, path }))).toEqual([
          { code: 'invalid_type', path: [] },
        ]);
      },
    );

    it('advertises age without the 120 bound, naming each unit maximum (#213)', () => {
      const { age, ageUnit } = (
        z.toJSONSchema(findEligible.input!) as unknown as {
          properties: Record<string, Record<string, unknown>>;
        }
      ).properties;

      expect(JSON.stringify(age)).toBe(
        JSON.stringify({
          type: 'integer',
          minimum: 0,
          maximum: Number.MAX_SAFE_INTEGER,
          description:
            'Patient age as a whole number in ageUnit (years unless ageUnit says otherwise), at most 120 years: 120 years, 1440 months, 6171 weeks, or 43200 days.',
        }),
      );
      expect(ageUnit?.description).toMatch(
        / ClinicalTrials\.gov compares ages across units on a 7-day week, a 30-day month, and a 360-day year, so a day or week count taken from a birth date reads about 5 days older per year of age than the calendar age; give an older child or adult in months or years\.$/,
      );
    });

    describe('an age above 120 (#213)', () => {
      const AGE_ABOVE_120_LOG = 'Age above 120 accepted under per-unit bounds';

      const loggedFor = async (age: number, ageUnit: string | undefined) => {
        const ctx = createMockContext({ errors: findEligible.errors });
        await findEligible.handler(findEligible.input!.parse({ ...baseInput, age, ageUnit }), ctx);
        return (ctx.log as MockContextLogger).calls.filter(({ msg }) => msg === AGE_ABOVE_120_LOG);
      };

      it('is counted in {calls} on clinicaltrials.find_eligible.age_above_120', () => {
        expect(ageAbove120Counter).toMatchObject({
          unit: '{calls}',
          description: expect.stringContaining('age above 120'),
        });
      });

      it.each([
        [121, 'months'],
        [6171, 'weeks'],
        [43_200, 'days'],
      ] as const)('logs %i %s once at info and counts it once', async (age, ageUnit) => {
        const logged = await loggedFor(age, ageUnit);

        expect(logged).toEqual([{ level: 'info', msg: AGE_ABOVE_120_LOG, data: { age, ageUnit } }]);
        expect(ageAbove120Counter?.add.mock.calls).toEqual([
          [1, { 'clinicaltrials.age_unit': ageUnit }],
        ]);
      });

      it.each([
        [120, 'months'],
        [120, 'days'],
        [120, undefined],
        [0, 'weeks'],
      ] as const)('neither logs nor counts %i %s', async (age, ageUnit) => {
        expect(await loggedFor(age, ageUnit)).toEqual([]);
        expect(ageAbove120Counter?.add).not.toHaveBeenCalled();
      });
    });

    it.each(['Months', 'month', ' MONTH '])(
      'reads ageUnit %j as months on both surfaces',
      async (ageUnit) => {
        const canonical = await runToolContract(findEligible, {
          ...baseInput,
          age: 7,
          ageUnit: 'months',
        });
        const canonicalCall = mockService.searchStudies.mock.calls[0]![0];
        vi.clearAllMocks();
        mockService.searchStudies.mockResolvedValue({ studies: [], totalCount: 0 });
        mockService.countStudies.mockResolvedValue(0);

        const given = await runToolContract(findEligible, { ...baseInput, age: 7, ageUnit });

        expect(given.isError).toBeFalsy();
        expect(mockService.searchStudies.mock.calls[0]![0]).toEqual(canonicalCall);
        expect(given.structuredContent).toEqual(canonical.structuredContent);
        expect(textOf(given)).toBe(textOf(canonical));
      },
    );

    it.each(['fortnights', 'hours', 'mo', 's', 'monthss', 7])(
      'rejects ageUnit %j',
      async (ageUnit) => {
        const result = await runToolContract(findEligible, { ...baseInput, ageUnit });

        expect(result.isError).toBe(true);
        expect(mockService.searchStudies).not.toHaveBeenCalled();
      },
    );

    // The note judges the age in years: a raw count read as years would call
    // 120 months (10 years) extreme and miss nothing else.
    it.each([
      { age: 7, ageUnit: 'months', extreme: true },
      { age: 12, ageUnit: 'months', extreme: true },
      { age: 13, ageUnit: 'months', extreme: false },
      { age: 120, ageUnit: 'months', extreme: false },
      { age: 52, ageUnit: 'weeks', extreme: true },
      { age: 53, ageUnit: 'weeks', extreme: false },
      { age: 120, ageUnit: 'days', extreme: true },
      // Each unit's maximum (#213): 120 upstream years, 118.3 calendar years in days.
      { age: 1440, ageUnit: 'months', extreme: true },
      { age: 6171, ageUnit: 'weeks', extreme: true },
      { age: 43_200, ageUnit: 'days', extreme: true },
    ])(
      'judges $age $ageUnit extreme=$extreme on the demographics stage, never the condition stage',
      async ({ age, ageUnit, extreme }) => {
        const note = `Age ${age} ${ageUnit} is at the extreme of typical trial ranges. Few trials enroll this age group.`;
        // Nothing matches the condition, so no age can widen it (#185).
        const none = await runToolContract(findEligible, { ...baseInput, age, ageUnit });
        // Condition + location match, demographics do not: the stage branch.
        mockService.countStudies.mockResolvedValue(5);
        const staged = await runToolContract(findEligible, { ...baseInput, age, ageUnit });

        const noneNotice = (none.structuredContent as { notice: string }).notice;
        expect(noneNotice).not.toContain('is at the extreme');
        const notice = (staged.structuredContent as { notice: string }).notice;
        expect(notice.includes(note)).toBe(extreme);
        expect(notice).not.toMatch(/Age \d+ is at the extreme/);
        expect(textOf(staged).includes(note)).toBe(extreme);
      },
    );
  });

  // The off switch restores 2.11.5's age, advertised and enforced. The schema
  // is built at import, so each case loads the tool fresh under the variable.
  describe('CT_UNIT_AGE_BOUNDS (#213)', () => {
    afterEach(() => {
      vi.unstubAllEnvs();
      vi.resetModules();
    });

    async function loadWith(value: string) {
      vi.resetModules();
      vi.stubEnv('CT_UNIT_AGE_BOUNDS', value);
      return (await import('@/mcp-server/tools/definitions/find-eligible.tool.js')).findEligible;
    }

    const ageSchemaOf = (tool: typeof findEligible) =>
      JSON.stringify(
        (z.toJSONSchema(tool.input!) as unknown as { properties: { age: unknown } }).properties.age,
      );

    it('false advertises the age property 2.11.5 advertises, byte for byte', async () => {
      expect(ageSchemaOf(await loadWith('false'))).toBe(AGE_SCHEMA_2_11_5);
    });

    it.each([
      [121, 'days'],
      [43_200, 'days'],
      [121, 'months'],
      [121, 'weeks'],
      [999, 'years'],
    ] as const)('false refuses %i %s at 120, as 2.11.5 does', async (age, ageUnit) => {
      const tool = await loadWith('false');
      const result = await runToolContract(tool, { ...baseInput, age, ageUnit });
      const { error } = result.structuredContent as Rejection;

      expect(result.isError).toBe(true);
      expect(error.code).toBe(JsonRpcErrorCode.InvalidParams);
      expect(error.data?.reason).toBe('invalid_arguments');
      expect(error.message).toBe(REFUSED_121_YEARS.message);
      expect(JSON.stringify(error.data?.issues)).toBe(REFUSED_121_YEARS.issues);
      expect((result.content as { text: string }[]).map(({ text }) => text).join('\n')).toBe(
        REFUSED_121_YEARS.text,
      );
      expect(mockService.searchStudies).not.toHaveBeenCalled();
    });

    it('false accepts 0 and 120 in every unit, and refuses -1, 0.5, and 6.5', async () => {
      const tool = await loadWith('false');
      for (const ageUnit of ['years', 'months', 'weeks', 'days']) {
        for (const age of [0, 120]) {
          expect(() => tool.input!.parse({ ...baseInput, age, ageUnit })).not.toThrow();
        }
        for (const age of [-1, 0.5, 6.5]) {
          expect(() => tool.input!.parse({ ...baseInput, age, ageUnit })).toThrow();
        }
      }
    });

    it('false reports 121 years once, first, beside an error in another field', async () => {
      const tool = await loadWith('false');
      const parsed = tool.input!.safeParse({ ...baseInput, age: 121, sex: 'X' });

      expect(parsed.error?.issues.map(({ code, path }) => ({ code, path }))).toEqual([
        { code: 'too_big', path: ['age'] },
        { code: 'invalid_value', path: ['sex'] },
      ]);
    });

    it.each(['true', 'maybe', '', `\${user_config.CT_UNIT_AGE_BOUNDS}`])(
      '%j bounds age per unit, the default',
      async (value) => {
        const tool = await loadWith(value);

        expect(ageSchemaOf(tool)).not.toBe(AGE_SCHEMA_2_11_5);
        expect(() =>
          tool.input!.parse({ ...baseInput, age: 43_200, ageUnit: 'days' }),
        ).not.toThrow();
        expect(() => tool.input!.parse({ ...baseInput, age: 43_201, ageUnit: 'days' })).toThrow(
          'Too big: expected number to be <=43200',
        );
      },
    );
  });

  // maxResults above the per-call cap is served at the cap and disclosed,
  // rather than rejected; the schema sets no maximum above it.
  describe('maxResults cap (#153)', () => {
    const textOf = (result: Awaited<ReturnType<typeof runToolContract>>) =>
      (result.content as { text: string }[]).map((b) => b.text).join('\n');
    const candidates = (n: number) =>
      Array.from({ length: n }, (_, i) => ({
        protocolSection: {
          identificationModule: { nctId: `NCT${String(i + 1).padStart(8, '0')}` },
          statusModule: { overallStatus: 'RECRUITING' },
        },
      }));
    const capNotice = (requested: number, shown: number, total: number) =>
      `Requested maxResults ${requested} is above this tool's per-call cap of 50, so this response holds ${shown} of ${total} candidates. Replay searchCriteria through clinicaltrials_search_studies with includeUnknownEnrollment=true to page through the rest.`;

    it.each([
      [false, false, 'age, sex, location'],
      [true, false, 'age, sex, location, recruitment status'],
      [false, true, 'age, sex, location, acceptance of healthy volunteers'],
      [true, true, 'age, sex, location, recruitment status, acceptance of healthy volunteers'],
    ] as const)(
      'names applied filters with recruitingOnly=%s and healthyVolunteer=%s (#223)',
      async (recruitingOnly, healthyVolunteer, filters) => {
        const sentence = `Candidates are matched on ${filters}, and a fuzzy condition search only.`;
        for (const maxResults of [50, 51]) {
          mockService.searchStudies.mockResolvedValue({ studies: candidates(50), totalCount: 51 });
          const result = await runToolContract(findEligible, {
            ...baseInput,
            sex: 'FEMALE',
            recruitingOnly,
            healthyVolunteer,
            maxResults,
          });
          expect(result.structuredContent).toMatchObject({
            notice: expect.stringContaining(sentence),
          });
          expect(textOf(result)).toContain(
            `> ${sentence} Inclusion/exclusion criteria were not checked`,
          );
        }
      },
    );

    it('leaves maxResults 50 untouched when more studies match', async () => {
      mockService.searchStudies.mockResolvedValue({ studies: candidates(50), totalCount: 312 });

      const result = await runToolContract(findEligible, { ...baseInput, maxResults: 50 });

      expect(mockService.searchStudies.mock.calls[0]![0]).toMatchObject({ pageSize: 50 });
      const sc = result.structuredContent as Record<string, unknown>;
      expect(sc).not.toHaveProperty('truncated');
      expect(sc).not.toHaveProperty('shown');
      expect(sc).not.toHaveProperty('cap');
      expect(sc.notice).toBe(CANDIDATE_NOTICE);
    });

    it('fetches the cap and discloses the cut on both surfaces, after the candidate caveat', async () => {
      mockService.searchStudies.mockResolvedValue({ studies: candidates(50), totalCount: 312 });

      const result = await runToolContract(findEligible, { ...baseInput, maxResults: 200 });

      expect(result.isError).toBeFalsy();
      expect(mockService.searchStudies.mock.calls[0]![0]).toMatchObject({ pageSize: 50 });
      const sc = result.structuredContent as Record<string, unknown>;
      expect(sc).toMatchObject({ truncated: true, shown: 50, cap: 50, totalCount: 312 });
      expect(sc.studies as unknown[]).toHaveLength(50);
      const notice = `${CANDIDATE_NOTICE} ${capNotice(200, 50, 312)}`;
      expect(sc.notice).toBe(notice);
      const text = textOf(result);
      expect(text).toContain('Found 312 candidate studies (showing 50)');
      expect(text).toContain(`> ${notice}`);
      for (const line of ['**truncated:** true', '**shown:** 50', '**cap:** 50']) {
        expect(text).toContain(line);
      }
      expect(text.split(CANDIDATE_NOTICE)).toHaveLength(2);
      expect(`${JSON.stringify(sc)}\n${text}`).not.toMatch(/CT_[A-Z_]+/);
    });

    it('discloses a one-study cut at the lower edge of the band', async () => {
      mockService.searchStudies.mockResolvedValue({ studies: candidates(50), totalCount: 51 });

      const result = await runToolContract(findEligible, { ...baseInput, maxResults: 51 });

      expect(mockService.searchStudies.mock.calls[0]![0]).toMatchObject({ pageSize: 50 });
      expect(result.structuredContent).toMatchObject({ truncated: true, shown: 50, cap: 50 });
      expect((result.structuredContent as { notice: string }).notice).toBe(
        `${CANDIDATE_NOTICE} ${capNotice(51, 50, 51)}`,
      );
    });

    it('serves maxResults far above the cap (5000) at the cap and discloses it on both surfaces', async () => {
      mockService.searchStudies.mockResolvedValue({ studies: candidates(50), totalCount: 4000 });

      const result = await runToolContract(findEligible, { ...baseInput, maxResults: 5000 });

      expect(result.isError).toBeFalsy();
      expect(mockService.searchStudies.mock.calls[0]![0]).toMatchObject({ pageSize: 50 });
      const sc = result.structuredContent as Record<string, unknown>;
      expect(sc).toMatchObject({ truncated: true, shown: 50, cap: 50, totalCount: 4000 });
      expect(sc.studies as unknown[]).toHaveLength(50);
      const notice = `${CANDIDATE_NOTICE} ${capNotice(5000, 50, 4000)}`;
      expect(sc.notice).toBe(notice);
      const text = textOf(result);
      expect(text).toContain(`> ${notice}`);
      for (const line of ['**truncated:** true', '**shown:** 50', '**cap:** 50']) {
        expect(text).toContain(line);
      }
    });

    it('adds nothing when every match fits under the cap', async () => {
      mockService.searchStudies.mockResolvedValue({ studies: candidates(30), totalCount: 30 });

      const result = await runToolContract(findEligible, { ...baseInput, maxResults: 200 });

      const sc = result.structuredContent as Record<string, unknown>;
      expect(sc.studies as unknown[]).toHaveLength(30);
      expect(sc).not.toHaveProperty('truncated');
      expect(sc).not.toHaveProperty('shown');
      expect(sc).not.toHaveProperty('cap');
      expect(sc.notice).toBe(CANDIDATE_NOTICE);
    });

    it('keeps the no-match notice and adds no cap fields on an empty result', async () => {
      mockService.searchStudies.mockResolvedValue({ studies: [], totalCount: 0 });

      const result = await runToolContract(findEligible, { ...baseInput, maxResults: 200 });

      const sc = result.structuredContent as Record<string, unknown>;
      expect(sc).not.toHaveProperty('truncated');
      expect(sc.notice).toMatch(/^No studies found for "Type 2 Diabetes"/);
      expect(sc.notice).not.toContain('per-call cap');
    });

    it.each([0, 50.5])('rejects maxResults %j before reaching the service', async (bad) => {
      const result = await runToolContract(findEligible, { ...baseInput, maxResults: bad });

      expect(result.isError).toBe(true);
      expect(mockService.searchStudies).not.toHaveBeenCalled();
    });

    it('advertises no maximum on maxResults or locationLimit', () => {
      type Bounds = { default?: number; maximum?: number; minimum?: number };
      const props = (
        z.toJSONSchema(findEligible.input!) as unknown as { properties: Record<string, Bounds> }
      ).properties;

      for (const key of ['maxResults', 'locationLimit']) {
        // `.int()` alone serializes Zod's safe-integer bound; nothing tighter.
        expect(props[key]?.maximum ?? Number.MAX_SAFE_INTEGER).toBe(Number.MAX_SAFE_INTEGER);
        expect(props[key]).toMatchObject({ minimum: 1, default: 10 });
      }
    });

    it('describes maxResults by its default and the cap, stated once', () => {
      const { description } = findEligible.input!.shape.maxResults;
      expect(description).toMatch(/^Maximum candidates to return\. Default 10; a larger value/);
      expect(description?.match(/\b50\b/g)).toHaveLength(1);
      expect(description).not.toContain('1000');
    });
  });

  // The tool matches demographics and a fuzzy condition search; it never reads
  // inclusion/exclusion criteria, so a returned study can exclude the very
  // condition requested. Results are candidates, not eligibility determinations.
  describe('candidate framing (#147)', () => {
    const studyWith = (nctId: string) => ({
      protocolSection: {
        identificationModule: { nctId, briefTitle: `Study ${nctId}` },
        statusModule: { overallStatus: 'RECRUITING' },
      },
    });

    const countOf = (text: string, needle: string) => text.split(needle).length - 1;

    it.each([1, 3])('carries the notice once on both surfaces for %i studies', async (n) => {
      const studies = Array.from({ length: n }, (_, i) => studyWith(`NCT0000000${i}`));
      mockService.searchStudies.mockResolvedValue({ studies, totalCount: n });

      const result = await runToolContract(findEligible, baseInput);
      const structured = result.structuredContent as { notice?: string; studies: unknown[] };
      const text = (result.content as { text: string }[]).map((b) => b.text).join('\n');

      expect(structured.studies).toHaveLength(n);
      expect(text.split('\n')[0]).toBe(
        n === 1 ? 'Found 1 candidate study' : 'Found 3 candidate studies',
      );
      expect(structured.notice).toBe(CANDIDATE_NOTICE);
      expect(countOf(text, CANDIDATE_NOTICE)).toBe(1);
      expect(text).toContain(`> ${CANDIDATE_NOTICE}`);
    });

    it('keeps the stage-specific recovery notice, with no eligibility caveat, on zero results', async () => {
      mockService.searchStudies.mockResolvedValue({ studies: [], totalCount: 0 });

      const result = await runToolContract(findEligible, baseInput);
      const structured = result.structuredContent as { notice?: string };
      const text = (result.content as { text: string }[]).map((b) => b.text).join('\n');

      expect(structured.notice).toMatch(/^No studies found for "Type 2 Diabetes"/);
      expect(structured.notice).not.toContain('Inclusion/exclusion');
      expect(text).not.toContain('Inclusion/exclusion');
    });

    it('never calls a result an eligible study on content[]', async () => {
      mockService.searchStudies.mockResolvedValue({
        studies: [studyWith('NCT00000001')],
        totalCount: 7,
      });
      const result = await runToolContract(findEligible, baseInput);
      const text = (result.content as { text: string }[]).map((b) => b.text).join('\n');

      expect(text).toContain('Found 7 candidate studies (showing 1)');
      expect(text).not.toMatch(/eligible stud/i);
    });

    it('mentions eligibility in the description only to say the criteria were not checked', () => {
      const description = findEligible.description;
      expect(description).toContain('inclusion/exclusion criteria are not checked');
      expect(description).toContain('clinicaltrials_get_study_record');
      expect(description).not.toMatch(/eligible (recruiting )?(clinical )?trials/i);
      expect(description).not.toMatch(/matching eligibility criteria/i);
    });

    it('says the same in the studies output description', () => {
      const studiesDescription = findEligible.output.shape.studies.description ?? '';
      expect(studiesDescription).toContain('Candidate studies');
      expect(studiesDescription).toContain('inclusion/exclusion criteria are not checked');
      expect(studiesDescription).toContain('clinicaltrials_get_study_record');
      expect(studiesDescription).not.toMatch(/eligibility (and location )?fields/i);
    });
  });

  describe('blank supplied values (#99)', () => {
    /** Assert a handler call fails with the shared blank_value contract for `param`. */
    const expectBlankValue = (call: unknown, param: string) =>
      expect(call).rejects.toMatchObject({
        code: JsonRpcErrorCode.ValidationError,
        data: { reason: 'blank_value', param },
      });

    beforeEach(() => {
      mockService.searchStudies.mockResolvedValue({ studies: [], totalCount: 0 });
    });

    // Through the real `.input.parse()` path. A schema `.min(1)` would preempt
    // the handler on the fully-empty form alone, splitting one class of input
    // across two error shapes — a typed blank_value for ['']  and a bare -32602
    // for [] (#109).
    it('answers an empty conditions list with the typed blank_value contract', async () => {
      const ctx = createMockContext({ errors: findEligible.errors });
      await expectBlankValue(
        findEligible.handler(findEligible.input!.parse({ ...baseInput, conditions: [] }), ctx),
        'conditions',
      );
      expect(mockService.searchStudies).not.toHaveBeenCalled();
    });

    it('rejects a conditions array whose only entry is blank', () => {
      const ctx = createMockContext({ errors: findEligible.errors });
      return expectBlankValue(
        findEligible.handler(findEligible.input!.parse({ ...baseInput, conditions: [''] }), ctx),
        'conditions',
      );
    });

    it('rejects a conditions array carrying a blank entry alongside a valid one', () => {
      const ctx = createMockContext({ errors: findEligible.errors });
      return expectBlankValue(
        findEligible.handler(
          findEligible.input!.parse({ ...baseInput, conditions: ['Diabetes', '  '] }),
          ctx,
        ),
        'conditions',
      );
    });

    it.each(['', '   '])('rejects a blank location.country (%j)', (country) => {
      const ctx = createMockContext({ errors: findEligible.errors });
      return expectBlankValue(
        findEligible.handler(
          findEligible.input!.parse({ ...baseInput, location: { country } }),
          ctx,
        ),
        'location.country',
      );
    });

    it('never reaches the service when a supplied value is blank', async () => {
      const ctx = createMockContext({ errors: findEligible.errors });
      await expectBlankValue(
        findEligible.handler(findEligible.input!.parse({ ...baseInput, conditions: [''] }), ctx),
        'conditions',
      );
      expect(mockService.searchStudies).not.toHaveBeenCalled();
    });

    it('leaves non-blank values untouched', async () => {
      const ctx = createMockContext({ errors: findEligible.errors });
      await expect(
        findEligible.handler(findEligible.input!.parse(baseInput), ctx),
      ).resolves.toBeDefined();
      expect(mockService.searchStudies).toHaveBeenCalledWith(
        expect.objectContaining({ queryCond: '"Type 2 Diabetes"' }),
        ctx,
      );
    });

    it('leaves the optional location parts untouched when omitted', async () => {
      const ctx = createMockContext({ errors: findEligible.errors });
      await expect(
        findEligible.handler(
          findEligible.input!.parse({ ...baseInput, location: { country: 'United States' } }),
          ctx,
        ),
      ).resolves.toBeDefined();
      expect(mockService.searchStudies).toHaveBeenCalledWith(
        expect.objectContaining({
          queryLocn: 'SEARCH[Location](AREA[LocationCountry]"United States")',
        }),
        ctx,
      );
    });

    it('declares the blank_value reason on the tool contract', () => {
      expect(findEligible.errors?.map((e) => e.reason)).toContain('blank_value');
    });
  });

  describe('text as ClinicalTrials.gov indexes it (#243)', () => {
    beforeEach(() => {
      mockService.searchStudies.mockResolvedValue({ studies: [], totalCount: 0 });
    });

    // One case per kind of rewrite; query-text.test.ts holds the full table.
    it.each([
      ['a curly apostrophe', 'Crohn\u2019s disease', "Crohn's disease", '"Crohn\'s disease"'],
      ['a byte order mark at the end', 'lung cancer\uFEFF', 'lung cancer', '"lung cancer"'],
      ['a soft hyphen', 'can\u00ADcer', 'cancer', 'cancer'],
      ['a zero-width space between words', 'lung\u200Bcancer', 'lung cancer', '"lung cancer"'],
      ['a zero-width space after an operator word', 'ALL\u200B', 'ALL ', '"ALL "'],
      ['an operator name', 'AREA[Cond\u00ADition]x', 'AREA[Condition]x', 'AREA[Condition]x'],
    ])(
      'rewrites %s in a condition for every request and the echo',
      async (_what, given, text, sent) => {
        const result = await runToolContract(findEligible, { ...baseInput, conditions: [given] });

        expect(mockService.searchStudies.mock.calls.map(([p]) => p.queryCond)).toEqual([sent]);
        expect(mockService.countStudies.mock.calls.map(([p]) => p.queryCond)).toEqual([
          sent,
          sent,
          sent,
        ]);
        expect(result.structuredContent).toMatchObject({
          searchCriteria: { conditions: [text], conditionQuery: sent },
        });
        expect((result.structuredContent as { notice: string }).notice).toContain(
          `No studies found for "${text}"`,
        );
      },
    );

    it('rewrites city, state, and country', async () => {
      const result = await runToolContract(findEligible, {
        ...baseInput,
        location: {
          city: 'L\u2019Aquila',
          state: 'Hawai\u02BBi',
          country: 'Lao People\u2019s\uFEFF',
        },
      });
      const sent =
        'SEARCH[Location]("L\'Aquila" AND (AREA[LocationState]"Hawai\'i" OR AREA[LocationState]MISSING) AND AREA[LocationCountry]"Lao People\'s")';

      expect(mockService.searchStudies.mock.calls[0]![0].queryLocn).toBe(sent);
      expect(result.structuredContent).toMatchObject({ searchCriteria: { location: sent } });
    });

    // A variation selector is a mark, not a format character, so only the rewrite sees it.
    it.each([
      ['conditions', { conditions: ['\uFE0F'] }],
      ['conditions', { conditions: ['ALS', '\u200B\uFE0F'] }],
      ['location.country', { location: { country: '\uFE0F\u{E0100}' } }],
    ])(
      'rejects %s holding only invisible characters with no request sent',
      async (param, overrides) => {
        const ctx = createMockContext({ errors: findEligible.errors });
        await expect(
          findEligible.handler(findEligible.input!.parse({ ...baseInput, ...overrides }), ctx),
        ).rejects.toMatchObject({ data: { reason: 'blank_value', param } });
        expect(mockService.searchStudies).not.toHaveBeenCalled();
      },
    );

    it('leaves a city and state of only invisible characters unset, beside location.near too', async () => {
      const location = { city: '\uFE0F', state: '\u{E0100}\u200B', country: 'France' };
      await runToolContract(findEligible, { ...baseInput, location });
      const near = { lat: 48.86, lon: 2.35, radiusMi: 25 };
      const underNear = await runToolContract(findEligible, {
        ...baseInput,
        location: { ...location, near },
      });

      expect(underNear.isError).toBeFalsy();
      expect(mockService.searchStudies.mock.calls.map(([p]) => p.queryLocn)).toEqual([
        'SEARCH[Location](AREA[LocationCountry]"France")',
        'SEARCH[Location](AREA[LocationCountry]"France")',
      ]);
    });
  });

  describe('both spellings of an accented condition (#244)', () => {
    beforeEach(() => {
      mockService.searchStudies.mockResolvedValue({ studies: [], totalCount: 0 });
    });

    /** The one condition query of a call, asserted equal on every request and the echo. */
    const conditionQueryOf = async (conditions: string[]) => {
      const result = await runToolContract(findEligible, { ...baseInput, conditions });
      const { conditionQuery } = (
        result.structuredContent as { searchCriteria: { conditionQuery: string } }
      ).searchCriteria;
      const sent = [
        ...mockService.searchStudies.mock.calls,
        ...mockService.countStudies.mock.calls,
      ];
      expect(sent.map(([p]) => p.queryCond)).toEqual(Array(4).fill(conditionQuery));
      expect(
        readMarkdown((result.content as { text: string }[]).map((b) => b.text).join('\n')),
      ).toContain(`conditionQuery=${conditionQuery}`);
      return conditionQuery;
    };

    it.each([
      [["Sjögren's syndrome"], `"Sjögren's syndrome" OR "Sjogren's syndrome"`],
      [["Sjøgren's syndrome"], `"Sjøgren's syndrome" OR "Sjogren's syndrome"`],
      [['Sjo\u0308gren'], 'Sjögren OR Sjogren'],
      [
        ['Asthma', 'Ménière disease', 'COPD'],
        'Asthma OR "Ménière disease" OR "Meniere disease" OR COPD',
      ],
      // Each spelling is quoted on its own: unaccented, this one is an operator word.
      [['ÀLL'], 'ÀLL OR "ALL"'],
    ])('sends %j with its unaccented spelling', async (conditions, expected) => {
      expect(await conditionQueryOf(conditions)).toBe(expected);
    });

    it.each([
      // Already given, in either order and any case.
      [
        ["Sjögren's syndrome", "Sjogren's syndrome"],
        `"Sjögren's syndrome" OR "Sjogren's syndrome"`,
      ],
      [
        ["sjogren's syndrome", "Sjögren's Syndrome"],
        `"sjogren's syndrome" OR "Sjögren's Syndrome"`,
      ],
      // Two entries with one unaccented spelling share it.
      [['Sjögren', 'Sjógren'], 'Sjögren OR Sjogren OR Sjógren'],
      // Nothing to take off: another script, a transliteration, a plain name.
      [['β-thalassemia', '糖尿病', 'Sjoegren'], 'β-thalassemia OR 糖尿病 OR Sjoegren'],
      // Repeats a caller sent stay as sent.
      [['Asthma', 'Asthma'], 'Asthma OR Asthma'],
    ])('adds nothing to %j that it already holds', async (conditions, expected) => {
      expect(await conditionQueryOf(conditions)).toBe(expected);
    });

    it('sends an expression as written and names its accented word in the notice', async () => {
      const result = await runToolContract(findEligible, {
        ...baseInput,
        conditions: ['AREA[Condition]Sjögren', 'Ménière'],
      });
      const { notice } = result.structuredContent as { notice: string };

      expect(mockService.searchStudies.mock.calls[0]![0].queryCond).toBe(
        'AREA[Condition]Sjögren OR Ménière OR Meniere',
      );
      expect(notice).toContain(
        'ClinicalTrials.gov can match different studies for a word written with and without its accents, and only one spelling was sent: "Sjögren", not "Sjogren", in conditions. Add the entry again in the other spelling to cover both.',
      );
      expect(
        readMarkdown((result.content as { text: string }[]).map((b) => b.text).join('\n')),
      ).toContain('Add the entry again in the other spelling to cover both.');
    });

    it.each([[['AREA[Condition]Sjögren', 'Sjogren']], [["Sjögren's syndrome"]], [['Asthma']]])(
      'gives %j no notice about spelling',
      async (conditions) => {
        const result = await runToolContract(findEligible, { ...baseInput, conditions });
        expect((result.structuredContent as { notice: string }).notice).not.toContain('accents');
      },
    );

    describe('when the added spellings do not fit in one request', () => {
      const conditions = ["Sjögren's syndrome", 'Ménière disease', 'AREA[Condition]Behçet'];
      const LEFT_OUT =
        'ClinicalTrials.gov can match different studies for a name written with and without its accents, and only the spellings given were searched: with the unaccented ones added, the request would be longer than ClinicalTrials.gov accepts. Split conditions across several calls to search both.';

      beforeEach(() => {
        mockService.searchFits.mockReturnValue(false);
      });

      it('leaves every one out, still answers, and says so once', async () => {
        const result = await runToolContract(findEligible, { ...baseInput, conditions });
        const expected = `"Sjögren's syndrome" OR "Ménière disease" OR AREA[Condition]Behçet`;

        expect(result.isError).toBeFalsy();
        expect(mockService.searchStudies.mock.calls.map(([p]) => p.queryCond)).toEqual([expected]);
        expect(mockService.countStudies.mock.calls.map(([p]) => p.queryCond)).toEqual([
          expected,
          expected,
          expected,
        ]);
        const { notice, searchCriteria } = result.structuredContent as {
          notice: string;
          searchCriteria: { conditionQuery: string };
        };
        expect(searchCriteria.conditionQuery).toBe(expected);
        expect(notice.endsWith(LEFT_OUT)).toBe(true);
        expect(notice.split('accents')).toHaveLength(2);
        expect(
          readMarkdown((result.content as { text: string }[]).map((b) => b.text).join('\n')),
        ).toContain(LEFT_OUT);
      });

      it('measures the search itself, the longest request of the call, with the spellings in it', async () => {
        await runToolContract(findEligible, { ...baseInput, sex: 'FEMALE', conditions });
        const [search] = mockService.searchStudies.mock.calls[0]!;

        expect(mockService.searchFits.mock.calls).toEqual([
          [
            {
              ...search,
              queryCond: `"Sjögren's syndrome" OR "Sjogren's syndrome" OR "Ménière disease" OR "Meniere disease" OR AREA[Condition]Behçet`,
            },
          ],
        ]);
      });

      it('does not measure a list with nothing to add', async () => {
        await runToolContract(findEligible, { ...baseInput, conditions: ['Asthma'] });
        expect(mockService.searchFits).not.toHaveBeenCalled();
      });

      it('follows the candidate caveat and precedes the radius cap', async () => {
        mockService.searchStudies.mockResolvedValue({ studies: [{}], totalCount: 1 });
        const result = await runToolContract(findEligible, {
          ...baseInput,
          conditions,
          location: { country: 'France', near: { lat: 48.86, lon: 2.35, radiusMi: 20_000 } },
        });
        const { notice } = result.structuredContent as { notice: string };

        expect(
          notice.startsWith(`${CANDIDATE_NOTICE} ${LEFT_OUT} location.near.radiusMi 20000`),
        ).toBe(true);
      });
    });
  });

  describe('a date no calendar has in a condition (#246)', () => {
    it.each([
      ['AREA[StartDate]RANGE[2024-13-01,MAX]', '2024-13-01'],
      ['AREA[StartDate]RANGE[MIN,31/12/2024]', '31/12/2024'],
    ])('rejects %s before any request, naming the date', async (condition, value) => {
      const result = await runToolContract(findEligible, {
        ...baseInput,
        conditions: ['Asthma', condition],
      });

      expect(result.isError).toBe(true);
      expect(result.structuredContent).toMatchObject({
        error: { data: { reason: 'query_parse_error', param: 'conditions', value } },
      });
      expect((result.content as { text: string }[])[0]!.text).toContain(`\`${value}\``);
      expect(mockGetService).not.toHaveBeenCalled();
    });

    it.each([
      ['AREA[StartDate]RANGE[2024-04-01,2024-04-31]'],
      ['AREA[EnrollmentCount]RANGE[2024,2025]'],
    ])('sends %s as written', async (condition) => {
      mockService.searchStudies.mockResolvedValue({ studies: [], totalCount: 0 });
      await runToolContract(findEligible, { ...baseInput, conditions: [condition] });
      expect(mockService.searchStudies.mock.calls[0]![0].queryCond).toBe(condition);
    });
  });

  describe('query, ANDed with the conditions (#250)', () => {
    const lungCancer = { ...baseInput, conditions: ['non-small cell lung cancer'] };
    const NONE_FOUND =
      'No studies found for "non-small cell lung cancer" with query "KRAS G12C" matching the specified criteria.';

    /**
     * One call's two surfaces, its counts answered in turn. `counts` holds the
     * number each count returns, or an Error it rejects with.
     */
    const run = async (
      input: Record<string, unknown>,
      { counts = [], candidates = 0 }: { candidates?: number; counts?: (Error | number)[] } = {},
    ) => {
      mockService.searchStudies.mockResolvedValue({
        studies: Array.from({ length: candidates }, () => ({})),
        totalCount: candidates,
      });
      for (const count of counts) {
        if (typeof count === 'number') mockService.countStudies.mockResolvedValueOnce(count);
        else mockService.countStudies.mockRejectedValueOnce(count);
      }
      const result = await runToolContract(findEligible, { ...lungCancer, ...input });
      const text = (result.content as { text: string }[]).map((b) => b.text).join('\n');
      const structured = result.structuredContent as {
        error?: { data: Record<string, unknown>; message: string };
        funnel: Record<string, unknown>;
        notice: string;
        searchCriteria: Record<string, unknown>;
      };
      return { ...structured, isError: result.isError, text, seen: readMarkdown(text) };
    };
    const search = () => mockService.searchStudies.mock.calls[0]![0];
    const counts = () => mockService.countStudies.mock.calls.map(([params]) => params);
    const failed = new Error('a count failed');

    beforeEach(() => {
      mockService.getAreaIndex.mockResolvedValue(undefined);
    });

    it('sends the text on the search and on every count after the condition one', async () => {
      await run({ query: 'KRAS G12C' });

      expect(search()).toMatchObject({
        queryCond: '"non-small cell lung cancer"',
        queryTerm: 'KRAS G12C',
      });
      const condition = {
        queryCond: '"non-small cell lung cancer"',
        includeUnknownEnrollment: true,
      };
      const location = { ...condition, queryTerm: 'KRAS G12C', queryLocn: BASE_LOCATION_QUERY };
      expect(counts()).toStrictEqual([
        condition,
        { ...condition, queryTerm: 'KRAS G12C' },
        location,
        { ...location, filterOverallStatus: ['RECRUITING'] },
      ]);
    });

    it.each([[{}], [{ query: '' }]])(
      'sends no query and no count for it when the call has %j',
      async (input) => {
        const { funnel, isError, searchCriteria, text } = await run(input, {
          counts: [8195, 900, 90],
          candidates: 3,
        });

        expect(isError).toBeFalsy();
        for (const params of [search(), ...counts()])
          expect(params).not.toHaveProperty('queryTerm');
        expect(counts()).toHaveLength(3);
        expect(funnel).toEqual({
          conditionMatched: 8195,
          locationMatched: 900,
          statusMatched: 90,
          demographicsMatched: 3,
        });
        expect(searchCriteria).not.toHaveProperty('query');
        expect(text).not.toMatch(/query=/);
        expect(text).toContain(
          '**Funnel:** 8195 condition → 900 + location → 90 + status → 3 + age/sex',
        );
      },
    );

    it('counts the condition with the query as its own funnel stage, on both surfaces', async () => {
      const { funnel, text } = await run(
        { query: 'KRAS G12C' },
        { counts: [8195, 133, 24, 11], candidates: 10 },
      );

      expect(funnel).toEqual({
        conditionMatched: 8195,
        queryMatched: 133,
        locationMatched: 24,
        statusMatched: 11,
        demographicsMatched: 10,
      });
      expect(text).toContain(
        '**Funnel:** 8195 condition → 133 + query → 24 + location → 11 + status → 10 + age/sex',
      );
    });

    it('echoes the text as sent in searchCriteria and on the replay line', async () => {
      const query = 'KRAS_G12C* OR "HER2[2+]"';
      const { searchCriteria, seen } = await run({ query });

      expect(search().queryTerm).toBe(query);
      expect(searchCriteria.query).toBe(query);
      expect(seen).toContain(
        `conditionQuery="non-small cell lung cancer" | query=${query} | locationQuery=`,
      );
    });

    describe('prepared as clinicaltrials_search_studies prepares its query', () => {
      it.each([
        ['a curly apostrophe', 'Crohn\u2019s', "Crohn's"],
        ['an invisible character in a phrase', '"KRAS\uFEFF G12C"', '"KRAS G12C"'],
        ['ALL as a value of the sex field', 'AREA[Sex]ALL', 'AREA[Sex]"ALL"'],
        ['an operator and double quotes, as written', 'NOT "KRAS G12C"', 'NOT "KRAS G12C"'],
      ])('sends %s', async (_what, given, sent) => {
        const { searchCriteria } = await run({ query: given });
        expect(search().queryTerm).toBe(sent);
        expect(searchCriteria.query).toBe(sent);
      });

      it('corrects the case of an AREA[] name, and of none in conditions', async () => {
        mockService.getAreaIndex.mockResolvedValue(areaIndex());
        const { searchCriteria } = await run({
          conditions: ['AREA[condition]melanoma'],
          query: 'AREA[overallstatus]RECRUITING',
        });

        expect(search()).toMatchObject({
          queryCond: 'AREA[condition]melanoma',
          queryTerm: 'AREA[OverallStatus]RECRUITING',
        });
        expect(searchCriteria).toMatchObject({
          conditionQuery: 'AREA[condition]melanoma',
          query: 'AREA[OverallStatus]RECRUITING',
        });
      });

      it('asks for the AREA index only when the query holds an AREA[] name', async () => {
        await run({ conditions: ['AREA[condition]melanoma'], query: 'KRAS G12C' });
        await run({ conditions: ['AREA[condition]melanoma'] });
        expect(mockService.getAreaIndex).not.toHaveBeenCalled();
      });

      it.each(['   ', '\n\t', '\u200B', '\uFEFF\uFE0F'])(
        'refuses %j as blank with no request sent',
        async (query) => {
          const { error, isError } = await run({ query });

          expect(isError).toBe(true);
          expect(error?.data).toMatchObject({ reason: 'blank_value', param: 'query' });
          expect(error?.message).toContain("Parameter 'query' was supplied with a blank value");
          // Quotes are sent in query, so the sentence on conditions does not apply.
          expect(error?.message).not.toContain('stripped');
          expect(mockGetService).not.toHaveBeenCalled();
        },
      );

      it('refuses a date no calendar has, naming the parameter', async () => {
        const { error, text } = await run({
          query: 'AREA[StartDate]RANGE[2024-13-01,MAX]',
        });

        expect(error?.data).toMatchObject({
          reason: 'query_parse_error',
          param: 'query',
          value: '2024-13-01',
        });
        expect(text).toContain('`2024-13-01`');
        expect(mockGetService).not.toHaveBeenCalled();
      });
    });

    describe('accents (#244)', () => {
      const lead =
        'ClinicalTrials.gov can match different studies for a word written with and without its accents, and only one spelling was sent: ';

      it('advises OR for a word in query, which is sent as written', async () => {
        const { notice } = await run({ query: 'Ménière' });
        expect(search().queryTerm).toBe('Ménière');
        expect(
          notice.endsWith(
            `${lead}"Ménière", not "Meniere", in query. Join the two spellings with OR to cover both.`,
          ),
        ).toBe(true);
      });

      it('gives each parameter its own advice', async () => {
        const { notice } = await run({ conditions: ['AREA[Condition]Sjögren'], query: 'Ménière' });
        expect(notice).toContain(
          `${lead}"Sjögren", not "Sjogren", in conditions. Add the entry again in the other spelling to cover both. ${lead}"Ménière", not "Meniere", in query. Join the two spellings with OR to cover both.`,
        );
      });

      it('measures the query in the request the added spellings must fit', async () => {
        mockService.searchFits.mockReturnValue(false);
        const { notice } = await run({ conditions: ['Sjögren'], query: 'KRAS G12C' });

        expect(mockService.searchFits.mock.calls).toEqual([
          [{ ...search(), queryCond: 'Sjögren OR Sjogren' }],
        ]);
        expect(search()).toMatchObject({ queryCond: 'Sjögren', queryTerm: 'KRAS G12C' });
        expect(notice).toContain(
          'Split conditions across several calls or shorten query to search both.',
        );
      });
    });

    // Text of only NCT IDs makes ClinicalTrials.gov ignore the rest of the
    // request, so a patient was offered a study none of the filters admit.
    describe('NCT IDs stay under the other filters', () => {
      it.each([
        [{ query: 'NCT00000104' }, '"non-small cell lung cancer"', '(NCT00000104)'],
        [
          { query: 'nct00000104, NCT00000102' },
          '"non-small cell lung cancer"',
          '(nct00000104, NCT00000102)',
        ],
        [{ conditions: ['NCT00000102'] }, '(NCT00000102)', undefined],
        [{ conditions: ['"NCT00000102"'] }, '(NCT00000102)', undefined],
        [{ conditions: ['NCT00000102,NCT00000104'] }, '(NCT00000102,NCT00000104)', undefined],
        [{ conditions: ['NCT00000102'], query: 'NCT00000104' }, '(NCT00000102)', '(NCT00000104)'],
        // Upstream applies the filters beside each of these already.
        [{ conditions: ['NCT00000102 NCT00000104'] }, '"NCT00000102 NCT00000104"', undefined],
        [{ conditions: ['NCT00000102', 'NCT00000104'] }, 'NCT00000102 OR NCT00000104', undefined],
        [{ conditions: ['NCT00000102', 'melanoma'] }, 'NCT00000102 OR melanoma', undefined],
        [{ conditions: ['(NCT00000102)'] }, '(NCT00000102)', undefined],
        [{ query: 'NCT00000104 OR KRAS' }, '"non-small cell lung cancer"', 'NCT00000104 OR KRAS'],
      ])('sends %j as %s and %s on every request', async (input, queryCond, queryTerm) => {
        const { searchCriteria } = await run(input);

        const sent = [search(), ...counts()];
        expect(sent.map((params) => params.queryCond)).toEqual(sent.map(() => queryCond));
        expect(search().queryTerm).toBe(queryTerm);
        expect(searchCriteria.conditionQuery).toBe(queryCond);
        expect(searchCriteria.query).toBe(queryTerm);
      });

      it('replays through clinicaltrials_search_studies as the same bound search', async () => {
        const { searchCriteria } = await run({ conditions: ['NCT00000102'], query: 'NCT00000104' });
        const { queryCond, queryTerm, queryLocn, filterAdvanced } = search();
        mockService.searchStudies.mockClear();
        mockGetService.mockReturnValue({ ...mockService, maxPageSize: 200 } as never);
        const replay = await runToolContract(searchStudies, {
          conditionQuery: searchCriteria.conditionQuery,
          query: searchCriteria.query,
          locationQuery: searchCriteria.location,
          statusFilter: searchCriteria.statusFilter,
          advancedFilter: searchCriteria.advancedFilter,
          includeUnknownEnrollment: true,
        } as never);

        expect(search()).toMatchObject({
          queryCond,
          queryTerm,
          queryLocn,
          filterAdvanced,
          filterOverallStatus: ['RECRUITING'],
        });
        expect((replay.structuredContent as { notice: string }).notice).not.toContain(
          'ignoring every other filter',
        );
      });
    });

    describe('notices', () => {
      it.each([
        [
          'the condition stage',
          [0, 0, 0, 0],
          'No study matches the condition alone, before query or any location, age, sex, healthy-volunteer, or status filter, so relaxing those cannot help. Add a synonym, a broader term, or a MeSH term as another conditions entry (entries are ORed), or use fewer words: an entry with spaces matches as a phrase.',
        ],
        [
          'the query stage',
          [8195, 0, 0, 0],
          '8195 studies match the condition, but none also match query. Try another name in query, join alternatives there with OR, or omit query.',
        ],
        [
          'the query stage, from one study',
          [1, 0, 0, 0],
          '1 study matches the condition, but it does not also match query. Try another name in query, join alternatives there with OR, or omit query.',
        ],
        [
          'the location stage',
          [8195, 133, 0, 0],
          "133 studies match condition + query, but none are in the specified location. Remove city/state to search the whole country, or replace them with location.near — the patient's coordinates and a radiusMi, default 50 — to match sites by distance.",
        ],
        [
          'the status stage',
          [8195, 133, 24, 0],
          '24 studies match condition + query + location, but none are recruiting. Set recruitingOnly=false to include other study statuses.',
        ],
        [
          'the demographics stage',
          [8195, 133, 24, 11],
          '11 studies match condition + query + location + status, but none pass the age/sex filters.',
        ],
      ])('names %s', async (_stage, stageCounts, guidance) => {
        const { notice, seen } = await run({ query: 'KRAS G12C' }, { counts: stageCounts });
        expect(notice).toBe(`${NONE_FOUND} ${guidance}`);
        expect(seen).toContain(notice);
      });

      it('names no status in the demographics stage when none was asked for', async () => {
        const { notice } = await run(
          { query: 'KRAS G12C', recruitingOnly: false },
          { counts: [8195, 133, 24] },
        );
        expect(notice).toBe(
          `${NONE_FOUND} 24 studies match condition + query + location, but none pass the age/sex filters.`,
        );
      });

      it('lists queryMatched among the missing counts, and says so in place of blaming query', async () => {
        const { funnel, notice, text } = await run(
          { query: 'KRAS G12C' },
          { counts: [8195, failed] },
        );

        expect(funnel).toEqual({ conditionMatched: 8195, demographicsMatched: 0 });
        expect(counts()).toHaveLength(2);
        expect(notice).toBe(
          `${NONE_FOUND} 8195 studies match the condition. The funnel counts queryMatched, locationMatched, and statusMatched are missing: a count request failed after the search was answered. Repeat the call to see which filter removed every study.`,
        );
        expect(text).toContain('**Funnel:** 8195 condition → location not counted → 0 + age/sex');
      });

      it('gives the query count as the last one obtained', async () => {
        const { funnel, notice, text } = await run(
          { query: 'KRAS G12C' },
          { counts: [8195, 133, failed] },
        );

        expect(funnel).toEqual({
          conditionMatched: 8195,
          queryMatched: 133,
          demographicsMatched: 0,
        });
        expect(notice).toContain(
          '133 studies match condition + query. The funnel counts locationMatched and statusMatched are missing',
        );
        expect(text).toContain(
          '**Funnel:** 8195 condition → 133 + query → location not counted → 0 + age/sex',
        );
      });

      it('says what a match on query does and does not mean, once, above the candidates', async () => {
        const { notice, seen } = await run(
          { query: 'KRAS G12C', sex: 'FEMALE' },
          { counts: [8195, 133, 24, 11], candidates: 10 },
        );

        expect(notice).toBe(
          'Candidates are matched on age, sex, location, recruitment status, a fuzzy condition search, and a text match on query only. Inclusion/exclusion criteria were not checked against the patient, and a candidate can exclude the requested condition or name what query asks for in order to exclude it. Review each with clinicaltrials_get_study_record (nctId) before treating it as a match.',
        );
        expect(seen.split(notice)).toHaveLength(2);
      });

      const HINT =
        'A biomarker or treatment named in the same entry belongs in query, which is combined with conditions by AND.';

      it.each([
        [['KRAS G12C non-small cell lung cancer'], true],
        [['melanoma', 'KRAS G12C melanoma'], true],
        [['melanoma'], false],
        [[' "melanoma" '], false],
        [['AREA[Condition]melanoma'], false],
      ])('offers query for %j: %s', async (conditions, offered) => {
        const { notice } = await run({ conditions }, { counts: [0, 0, 0] });
        expect(notice.endsWith(HINT)).toBe(offered);
        expect(notice.includes('query')).toBe(offered);
      });

      it('does not offer query to a call that has it', async () => {
        const { notice } = await run({ query: 'KRAS G12C' }, { counts: [0, 0, 0, 0] });
        expect(notice).not.toContain(HINT);
      });
    });

    it('says in its description where the text is matched and that it decides nothing', () => {
      const { description } = findEligible.input!.shape.query;
      expect(description).toContain(
        'titles, summary, conditions, keywords, interventions, and outcomes',
      );
      expect(description).toContain('not in its eligibility criteria');
      expect(description).toContain('AREA[EligibilityCriteria](KRAS G12C)');
      expect(description).toContain('in order to exclude it');
      expect(description).toContain('a bracket anywhere else fails unless quoted');
    });

    it.each([
      ['field_invalid', 'A conditions entry or query carries'],
      ['enum_invalid', 'A conditions entry or query carries'],
      ['query_parse_error', 'A conditions entry or query uses syntax'],
      ['request_too_long', 'The conditions list, query, or location'],
      ['blank_value', 'when query was supplied as only whitespace'],
    ])('names query under %s', (reason, clause) => {
      const declared = findEligible.errors?.find((e) => e.reason === reason);
      expect(declared?.when).toContain(clause);
    });
  });

  // A comma-joined location reaches upstream as loose tokens, so a study that
  // lists exactly the requested site can score zero — the tool then reports no
  // trials in a location that has them, and tells the patient to remove it.
  describe('location query composition (#118)', () => {
    /** The queryLocn of the main search and each stage count. */
    const locationArgs = () =>
      [...mockService.searchStudies.mock.calls, ...mockService.countStudies.mock.calls].map(
        (call) => (call[0] as { queryLocn?: string }).queryLocn,
      );

    const runWithLocation = async (location: Record<string, string>) => {
      mockService.searchStudies.mockResolvedValue({ studies: [], totalCount: 0 });
      const ctx = createMockContext({ errors: findEligible.errors });
      await findEligible.handler(findEligible.input!.parse({ ...baseInput, location }), ctx);
      return ctx;
    };

    it('quotes each multiword component and joins with AND', async () => {
      await runWithLocation({
        country: 'United States',
        state: 'New York',
        city: 'East Northport',
      });
      expect(locationArgs()).toContain(
        'SEARCH[Location]("East Northport" AND (AREA[LocationState]"New York" OR AREA[LocationState]MISSING) AND AREA[LocationCountry]"United States")',
      );
    });

    it('sends the identical expression to the main search and the location-stage funnel', async () => {
      // A funnel counting a different expression than the search returns is a
      // diagnostic that contradicts the result it is supposed to explain.
      await runWithLocation({
        country: 'United States',
        state: 'New York',
        city: 'East Northport',
      });
      const supplied = locationArgs().filter((locn) => locn !== undefined);
      // Only the condition-only stage omits the location.
      expect(supplied).toHaveLength(3);
      expect(new Set(supplied)).toEqual(
        new Set([
          'SEARCH[Location]("East Northport" AND (AREA[LocationState]"New York" OR AREA[LocationState]MISSING) AND AREA[LocationCountry]"United States")',
        ]),
      );
    });

    it('echoes the corrected expression as searchCriteria.location', async () => {
      const ctx = await runWithLocation({
        country: 'United States',
        state: 'New York',
        city: 'East Northport',
      });
      const sc = getEnrichment(ctx).searchCriteria as Record<string, unknown>;
      expect(sc.location).toBe(
        'SEARCH[Location]("East Northport" AND (AREA[LocationState]"New York" OR AREA[LocationState]MISSING) AND AREA[LocationCountry]"United States")',
      );
    });

    it('leaves a single-word city bare, AND-joined', async () => {
      await runWithLocation({ country: 'Canada', state: 'Ontario', city: 'Toronto' });
      expect(locationArgs()).toContain(
        'SEARCH[Location](Toronto AND (AREA[LocationState]"Ontario" OR AREA[LocationState]MISSING) AND AREA[LocationCountry]"Canada")',
      );
    });

    it('quotes a lone multiword country', async () => {
      await runWithLocation({ country: 'United States' });
      expect(locationArgs()).toContain('SEARCH[Location](AREA[LocationCountry]"United States")');
    });

    it('quotes a lone single-word country too (#164)', async () => {
      await runWithLocation({ country: 'Canada' });
      expect(locationArgs()).toContain('SEARCH[Location](AREA[LocationCountry]"Canada")');
    });

    it('strips an embedded double quote instead of letting it split the phrase', async () => {
      // Upstream has no working escape for a `"` inside a quoted phrase — an
      // unescaped one silently reparses into a plausible but wrong result set.
      await runWithLocation({
        country: 'United States',
        state: 'New York',
        city: 'East "Northport" City',
      });
      expect(locationArgs()).toContain(
        'SEARCH[Location]("East Northport City" AND (AREA[LocationState]"New York" OR AREA[LocationState]MISSING) AND AREA[LocationCountry]"United States")',
      );
    });

    it('renders the corrected expression in the content[] reproduce trailer', () => {
      // The trailer is the content[]-only caller's copy of the replay query —
      // it must carry the same expression the search actually ran.
      const text = findEligible.enrichmentTrailer!.searchCriteria!.render!({
        conditions: ['Type 2 Diabetes'],
        location: 'SEARCH[Location]("East Northport" AND "New York" AND "United States")',
        age: 60,
        sex: 'MALE',
        conditionQuery: '"Type 2 Diabetes"',
        statusFilter: ['RECRUITING'],
      });
      expect(readMarkdown(text)).toContain(
        'locationQuery=SEARCH[Location]("East Northport" AND "New York" AND "United States")',
      );
    });
  });

  // A bare AND across location parts matches them across a study's whole site
  // list — the city at one site, the country at another. SEARCH[Location](…)
  // binds every part to the same site (#159).
  describe('single-site location binding (#159)', () => {
    const run = async (location: Record<string, string>) => {
      mockService.searchStudies.mockResolvedValue({ studies: [], totalCount: 0 });
      const ctx = createMockContext({ errors: findEligible.errors });
      await findEligible.handler(findEligible.input!.parse({ ...baseInput, location }), ctx);
      return ctx;
    };
    const mainLocn = () =>
      (mockService.searchStudies.mock.calls[0]![0] as { queryLocn: string }).queryLocn;
    const stageLocns = () =>
      mockService.countStudies.mock.calls.map(
        (call) => (call[0] as { queryLocn?: string }).queryLocn,
      );

    it('wraps the AND-joined parts in SEARCH[Location](…) on the search, the stage count, and the echo', async () => {
      const ctx = await run({ city: 'London', country: 'Canada' });
      const expected = 'SEARCH[Location](London AND AREA[LocationCountry]"Canada")';
      expect(mainLocn()).toBe(expected);
      expect(stageLocns()).toEqual([undefined, expected, expected]);
      expect((getEnrichment(ctx).searchCriteria as { location: string }).location).toBe(expected);
    });

    it('carries the wrapped string into the content[] reproduce trailer', async () => {
      mockService.searchStudies.mockResolvedValue({ studies: [], totalCount: 0 });
      const result = await runToolContract(findEligible, {
        ...baseInput,
        location: { city: 'London', country: 'United Kingdom' },
      });
      const seen = readMarkdown(
        (result.content as { text: string }[]).map((b) => b.text).join('\n'),
      );
      const expected = 'SEARCH[Location](London AND AREA[LocationCountry]"United Kingdom")';
      expect(seen).toContain(`location=${expected}`);
      expect(seen).toContain(`locationQuery=${expected}`);
      expect(result.structuredContent).toMatchObject({ searchCriteria: { location: expected } });
    });

    // Bare, `ALL` would match every site in the country and `OR` fail the query (#230).
    it.each([
      ['ALL', '"ALL"'],
      ['OR', '"OR"'],
      ['Orlando', 'Orlando'],
    ])(
      'sends the city %j as %s on the search, the stage counts, and the replay (#230)',
      async (city, part) => {
        mockService.searchStudies.mockResolvedValue({ studies: [], totalCount: 0 });
        const result = await runToolContract(findEligible, {
          ...baseInput,
          location: { country: 'United States', city },
        });
        const expected = `SEARCH[Location](${part} AND AREA[LocationCountry]"United States")`;

        expect(mainLocn()).toBe(expected);
        expect(stageLocns()).toEqual([undefined, expected, expected]);
        expect(result.structuredContent).toMatchObject({ searchCriteria: { location: expected } });
        expect(
          readMarkdown((result.content as { text: string }[]).map((b) => b.text).join('\n')),
        ).toContain(`locationQuery=${expected}`);
      },
    );

    it('wraps a lone country too', async () => {
      await run({ country: 'United States' });
      expect(mainLocn()).toBe('SEARCH[Location](AREA[LocationCountry]"United States")');
    });

    // Bare inside the wrapper, a hyphenated part under-matches: 4 cancer studies
    // for Winston-Salem, NC against 202 with the part quoted.
    it.each([
      [
        { city: 'Winston-Salem', state: 'North Carolina' },
        '"Winston-Salem" AND (AREA[LocationState]"North Carolina" OR AREA[LocationState]MISSING)',
      ],
      [{ city: "L'Aquila" }, '"L\'Aquila"'],
      [
        { city: 'St.Louis', state: 'MO' },
        '"St.Louis" AND (AREA[LocationState]"MO" OR AREA[LocationState]MISSING)',
      ],
    ])(
      'quotes a single-token part carrying punctuation (%j) inside the wrapper',
      async (parts, quoted) => {
        await run({ ...parts, country: 'United States' });
        const expected = `SEARCH[Location](${quoted} AND AREA[LocationCountry]"United States")`;
        expect(mainLocn()).toBe(expected);
        expect(stageLocns()[1]).toBe(expected);
      },
    );

    it.each([
      ['a)OR(b', '"a)OR(b"'],
      ['(a', '"(a"'],
      ['a)', '"a)"'],
      ['AREA[LocationCountry]Canada', '"AREA[LocationCountry]Canada"'],
      ['x]y[', '"x]y["'],
    ])(
      'quotes a part containing a grouping character (%j) so it cannot close the wrapper',
      async (city, quoted) => {
        await run({ city, country: 'Canada' });
        const expected = `SEARCH[Location](${quoted} AND AREA[LocationCountry]"Canada")`;
        expect(mainLocn()).toBe(expected);
        expect(stageLocns()[1]).toBe(expected);
      },
    );

    it('keeps the grouping-character part inside the wrapper as one balanced phrase', async () => {
      await run({ city: 'a)OR(b', state: '[x', country: 'Canada' });
      const locn = mainLocn();
      // Outside quoted phrases, the only parentheses left are the wrapper's and
      // the state arm's own.
      const unquoted = locn.replace(/"[^"]*"/g, '');
      expect(unquoted).toBe(
        'SEARCH[Location]( AND (AREA[LocationState] OR AREA[LocationState]MISSING) AND AREA[LocationCountry])',
      );
    });
  });

  // As plain terms, state and country matched any field of a site: a state
  // named like a city or facility (Washington D.C., Washington University in
  // St. Louis) admitted studies with no site there, and Mexico matched New
  // Mexico. Each is bound to its own field and always quoted; a site that files
  // no state passes only when a city locates it (#164).
  describe('state and country bound to their site fields (#164)', () => {
    const run = async (location: Record<string, string>) => {
      mockService.searchStudies.mockResolvedValue({ studies: [], totalCount: 0 });
      const ctx = createMockContext({ errors: findEligible.errors });
      await findEligible.handler(findEligible.input!.parse({ ...baseInput, location }), ctx);
      return ctx;
    };
    const mainLocn = () =>
      (mockService.searchStudies.mock.calls[0]![0] as { queryLocn: string }).queryLocn;
    const stageLocns = () =>
      mockService.countStudies.mock.calls.map(
        (call) => (call[0] as { queryLocn?: string }).queryLocn,
      );
    /** The query with every quoted phrase emptied, reading `\` as an escape the way upstream does. */
    const skeleton = (locn: string) => locn.replace(/"(?:[^"\\]|\\.)*"/g, '""');

    it('binds state and country, with no MISSING arm, when no city is given', async () => {
      const ctx = await run({ state: 'Washington', country: 'United States' });
      const expected =
        'SEARCH[Location](AREA[LocationState]"Washington" AND AREA[LocationCountry]"United States")';
      expect(mainLocn()).toBe(expected);
      expect(stageLocns()).toEqual([undefined, expected, expected]);
      expect((getEnrichment(ctx).searchCriteria as { location: string }).location).toBe(expected);
    });

    it('lets a site that files no state pass when a city is given', async () => {
      await run({ city: 'London', state: 'England', country: 'United Kingdom' });
      expect(mainLocn()).toBe(
        'SEARCH[Location](London AND (AREA[LocationState]"England" OR AREA[LocationState]MISSING) AND AREA[LocationCountry]"United Kingdom")',
      );
    });

    it('keeps the city a search term and quotes a single-word country', async () => {
      await run({ city: 'London', country: 'Canada' });
      expect(mainLocn()).toBe('SEARCH[Location](London AND AREA[LocationCountry]"Canada")');
    });

    it('sends a state spelled like the MISSING operator as a literal', async () => {
      await run({ state: 'Missing', country: 'United States' });
      expect(mainLocn()).toBe(
        'SEARCH[Location](AREA[LocationState]"Missing" AND AREA[LocationCountry]"United States")',
      );
    });

    it('strips an embedded double quote from a bound state and country', async () => {
      await run({ state: 'New "York"', country: '"United" States' });
      expect(mainLocn()).toBe(
        'SEARCH[Location](AREA[LocationState]"New York" AND AREA[LocationCountry]"United States")',
      );
    });

    it.each([
      'a)OR(b',
      '(a',
      'x]y[',
      'AREA[LocationCountry]Canada',
      ') OR AREA[OverallStatus]COMPLETED OR (',
    ])('keeps a state and country carrying %j each one literal phrase', async (value) => {
      await run({ city: 'London', state: value, country: value });
      expect(skeleton(mainLocn())).toBe(
        'SEARCH[Location](London AND (AREA[LocationState]"" OR AREA[LocationState]MISSING) AND AREA[LocationCountry]"")',
      );
    });

    // A trailing backslash would escape its own closing quote and leave the
    // phrase open, so the next part's closer would regroup the query outside
    // the wrapper. Every quoted slot doubles it.
    it.each([
      [
        { city: 'Paris\\', state: ') OR (x', country: 'France' },
        'SEARCH[Location]("" AND (AREA[LocationState]"" OR AREA[LocationState]MISSING) AND AREA[LocationCountry]"")',
      ],
      [
        { state: 'Ile\\', country: ') OR AREA[OverallStatus]COMPLETED OR (' },
        'SEARCH[Location](AREA[LocationState]"" AND AREA[LocationCountry]"")',
      ],
      [
        { city: 'London', state: 'England\\', country: ']) OR (' },
        'SEARCH[Location](London AND (AREA[LocationState]"" OR AREA[LocationState]MISSING) AND AREA[LocationCountry]"")',
      ],
      [{ country: 'France\\' }, 'SEARCH[Location](AREA[LocationCountry]"")'],
      [
        { city: 'x\\', state: '\\', country: '\\\\' },
        'SEARCH[Location]("" AND (AREA[LocationState]"" OR AREA[LocationState]MISSING) AND AREA[LocationCountry]"")',
      ],
    ])(
      'keeps a trailing backslash in %j from escaping its closing quote',
      async (location, expected) => {
        await run(location);
        expect(skeleton(mainLocn())).toBe(expected);
        expect(stageLocns()[1]).toBe(mainLocn());
      },
    );

    it('doubles the backslash inside a bound state', async () => {
      await run({ state: 'Ile\\', country: 'France' });
      expect(mainLocn()).toBe(
        'SEARCH[Location](AREA[LocationState]"Ile\\\\" AND AREA[LocationCountry]"France")',
      );
    });

    // The country field resolves the registry's synonyms (UK, Türkiye) but
    // folds no diacritics, unlike the state field: México matches no study
    // while Mexico matches every Mexican site. A country carrying diacritics is
    // also tried without them, on the same site field.
    it.each([
      [
        { country: 'México' },
        'SEARCH[Location]((AREA[LocationCountry]"México" OR AREA[LocationCountry]"Mexico"))',
      ],
      [
        { city: 'Monterrey', state: 'Nuevo León', country: 'México' },
        'SEARCH[Location](Monterrey AND (AREA[LocationState]"Nuevo León" OR AREA[LocationState]MISSING) AND (AREA[LocationCountry]"México" OR AREA[LocationCountry]"Mexico"))',
      ],
      [
        { country: 'Türkiye' },
        'SEARCH[Location]((AREA[LocationCountry]"Türkiye" OR AREA[LocationCountry]"Turkiye"))',
      ],
    ])('also tries the country in %j without its diacritics', async (location, expected) => {
      const ctx = await run(location);
      expect(mainLocn()).toBe(expected);
      expect(stageLocns()).toEqual([undefined, expected, expected]);
      expect((getEnrichment(ctx).searchCriteria as { location: string }).location).toBe(expected);
    });

    // Upstream matches no study under these spellings, so the country is sent,
    // echoed, and ranked by a name it resolves. The rest of the table is in the
    // place-names suite.
    it.each([
      ['The United States', 'United States'],
      ['U.S.', 'US'],
      ['UAE', 'United Arab Emirates'],
      ['Turkiye', 'Turkey'],
      ['the México', 'México'],
    ])('sends the country %s as %s, which upstream resolves (#264)', async (country, resolved) => {
      const ctx = await run({ country });
      const area = `AREA[LocationCountry]"${resolved}"`;
      const expected =
        resolved === 'México'
          ? `SEARCH[Location]((${area} OR AREA[LocationCountry]"Mexico"))`
          : `SEARCH[Location](${area})`;
      expect(mainLocn()).toBe(expected);
      expect(stageLocns()).toEqual([undefined, expected, expected]);
      expect((getEnrichment(ctx).searchCriteria as { location: string }).location).toBe(expected);
    });

    it.each(['USA', 'U.S.A.', 'U.K.', 'The Netherlands', 'The Gambia', 'Czech Republic'])(
      'sends the country %s, which upstream resolves, as written (#172)',
      async (country) => {
        await run({ country });
        expect(mainLocn()).toBe(`SEARCH[Location](AREA[LocationCountry]"${country}")`);
      },
    );

    // Every site in the state of New York matches the text `New York`, and many of the
    // city's are filed under a borough or a neighborhood.
    const NEW_YORK_CITY =
      'AREA[LocationCity]("New York" OR Bronx OR Brooklyn OR Queens OR "Staten Island" OR Manhattan OR Flushing OR Jamaica OR "Fresh Meadows" OR "Glen Oaks" OR "Long Island City" OR Elmhurst OR "Forest Hills" OR Rosedale OR "Kew Gardens" OR Bayside OR Astoria OR "Jackson Heights" OR "Rego Park" OR "Springfield Gardens" OR Ridgewood OR "Richmond Hill" OR Hollis OR "Queens Village" OR Maspeth)';
    const QUEBEC_CITY = 'AREA[LocationCity](Quebec OR "Sainte-Foy" OR "Ste-Foy")';
    const inState = (state: string) =>
      `(AREA[LocationState]"${state}" OR AREA[LocationState]MISSING)`;

    it.each([
      [{ city: 'New York', state: 'New York' }, 'United States', NEW_YORK_CITY, 'New York'],
      [{ city: 'New York', state: 'NY' }, 'USA', NEW_YORK_CITY, 'NY'],
      // With no state given, the city brings its own: a Jamaica or a Manhattan is elsewhere too.
      [{ city: 'New York' }, 'United States', NEW_YORK_CITY, 'New York'],
      [{ city: 'NYC' }, 'United States', NEW_YORK_CITY, 'New York'],
      [{ city: 'new york city' }, 'US', NEW_YORK_CITY, 'New York'],
      [{ city: 'Québec', state: 'QC' }, 'Canada', QUEBEC_CITY, 'QC'],
      [{ city: 'Quebec City' }, 'Canada', QUEBEC_CITY, 'Quebec'],
    ])(
      'searches the city field for the city in %j, %s (#275)',
      async (place, country, city, state) => {
        const ctx = await run({ ...place, country });
        const expected = `SEARCH[Location](${city} AND ${inState(state)} AND AREA[LocationCountry]"${country}")`;
        expect(mainLocn()).toBe(expected);
        expect(stageLocns()).toEqual([undefined, expected, expected]);
        expect((getEnrichment(ctx).searchCriteria as { location: string }).location).toBe(expected);
      },
    );

    it.each([
      [{ city: 'New York', state: 'New Jersey' }, 'United States', '"New York"'],
      [{ city: 'Washington', state: 'PA' }, 'United States', 'Washington'],
      [{ city: 'Rochester', state: 'New York' }, 'United States', 'Rochester'],
    ])('searches for the city in %j, %s as text (#275)', async (place, country, city) => {
      await run({ ...place, country });
      expect(mainLocn()).toBe(
        `SEARCH[Location](${city} AND ${inState(place.state)} AND AREA[LocationCountry]"${country}")`,
      );
    });

    it('searches for a New York in another country as text (#275)', async () => {
      await run({ city: 'New York', country: 'United Kingdom' });
      expect(mainLocn()).toBe(
        'SEARCH[Location]("New York" AND AREA[LocationCountry]"United Kingdom")',
      );
    });

    // The registry files a territory's sites under it as a country, with no state, and some
    // under its country, where another field names the territory.
    const inTerritory = (own: string, name: string, country: string) =>
      `(AREA[LocationCountry]"${own}" OR (${name} AND AREA[LocationCountry]"${country}"))`;
    const HONG_KONG = inTerritory('Hong Kong', '("Hong Kong" OR Kowloon OR Shatin)', 'China');
    const MARTINIQUE = inTerritory('Martinique', '(Martinique OR "Fort-de-France")', 'France');
    const REUNION = inTerritory('Reunion', '(Reunion OR Réunion)', 'France');

    it.each([
      [
        { city: 'San Juan', state: 'Puerto Rico', country: 'United States' },
        '"San Juan"',
        inTerritory('Puerto Rico', '"Puerto Rico"', 'United States'),
      ],
      [
        { city: 'San Juan', state: 'PR', country: 'USA' },
        '"San Juan"',
        inTerritory('Puerto Rico', '"Puerto Rico"', 'USA'),
      ],
      [
        { state: 'US Virgin Islands', country: 'US' },
        undefined,
        inTerritory('Virgin Islands', '"Virgin Islands"', 'US'),
      ],
      [{ state: 'Hong Kong', country: 'China' }, undefined, HONG_KONG],
      [{ city: 'Shatin', state: 'Hong Kong', country: 'China' }, 'Shatin', HONG_KONG],
      [{ city: 'Shatin', state: 'HK', country: 'China' }, 'Shatin', HONG_KONG],
      [{ city: 'Hong Kong', country: 'China' }, '"Hong Kong"', HONG_KONG],
      [
        { city: 'Macau', country: 'PR China' },
        'Macau',
        inTerritory('Macau', '(Macau OR Macao)', 'China'),
      ],
      [
        { city: 'Fort-de-France', state: 'Martinique', country: 'France' },
        '"Fort-de-France"',
        MARTINIQUE,
      ],
      [{ city: 'Saint-Denis', state: 'La Réunion', country: 'France' }, '"Saint-Denis"', REUNION],
      // Given as the country itself.
      [{ country: 'Hong Kong' }, undefined, HONG_KONG],
      [{ city: 'Shatin', country: 'Hong Kong SAR' }, 'Shatin', HONG_KONG],
      [{ city: 'Saint-Denis', country: 'Réunion' }, '"Saint-Denis"', REUNION],
      [
        { city: 'Mong Kok', state: 'Kowloon', country: 'Hong Kong' },
        `"Mong Kok" AND ${inState('Kowloon')}`,
        HONG_KONG,
      ],
    ])(
      'searches for the territory of %j under its own name and its country (#276)',
      async (location, place, territory) => {
        const ctx = await run(location);
        const expected = `SEARCH[Location](${place ? `${place} AND ` : ''}${territory})`;
        expect(mainLocn()).toBe(expected);
        expect(stageLocns()).toEqual([undefined, expected, expected]);
        expect((getEnrichment(ctx).searchCriteria as { location: string }).location).toBe(expected);
      },
    );

    it.each([
      [{ city: 'San Juan', state: 'Texas', country: 'United States' }, '"San Juan"', 'Texas'],
      [{ city: 'Hong Kong', state: 'Guangdong', country: 'China' }, '"Hong Kong"', 'Guangdong'],
      [{ city: 'Shatin', state: 'Hong Kong', country: 'Japan' }, 'Shatin', 'Hong Kong'],
    ])(
      'keeps the country of %j, whose state is no territory of it (#276)',
      async (location, city, state) => {
        await run(location);
        expect(mainLocn()).toBe(
          `SEARCH[Location](${city} AND ${inState(state)} AND AREA[LocationCountry]"${location.country}")`,
        );
      },
    );

    it('keeps both country arms literal when the country carries grouping characters', async () => {
      await run({ city: 'London', state: 'x', country: 'Mé)x OR (ico\\' });
      expect(skeleton(mainLocn())).toBe(
        'SEARCH[Location](London AND (AREA[LocationState]"" OR AREA[LocationState]MISSING) AND (AREA[LocationCountry]"" OR AREA[LocationCountry]""))',
      );
    });
  });

  // The query builders strip every `"` while building the query, so a value made of
  // quotes and whitespace reaches upstream empty or as a bare `" "` phrase: the
  // filter drops, matches nothing, or breaks the parse. Blankness is judged on
  // the value the builder emits.
  describe('quote-only and whitespace-only values (#145)', () => {
    const usInput = {
      ...baseInput,
      location: { country: 'United States' },
    };

    /** The queryLocn of the main search and the location and status counts. */
    const sentLocations = () =>
      [...mockService.searchStudies.mock.calls, ...mockService.countStudies.mock.calls]
        .map((call) => (call[0] as { queryLocn?: string }).queryLocn)
        .filter((locn) => locn !== undefined);

    const run = async (overrides: Record<string, unknown>) => {
      const ctx = createMockContext({ errors: findEligible.errors });
      await findEligible.handler(findEligible.input!.parse({ ...usInput, ...overrides }), ctx);
      return ctx;
    };

    beforeEach(() => {
      mockService.searchStudies.mockResolvedValue({ studies: [], totalCount: 0 });
    });

    it.each([[['""']], [['" "']], [['""', 'ALS']], [['Diabetes', '" "']]])(
      'rejects conditions %j as blank_value before any upstream call',
      async (conditions) => {
        await expect(run({ conditions })).rejects.toMatchObject({
          code: JsonRpcErrorCode.ValidationError,
          data: { reason: 'blank_value', param: 'conditions' },
        });
        expect(mockService.searchStudies).not.toHaveBeenCalled();
      },
    );

    it.each(['""', '" "'])(
      'rejects location.country %j as blank_value before any upstream call',
      async (country) => {
        await expect(run({ location: { country } })).rejects.toMatchObject({
          code: JsonRpcErrorCode.ValidationError,
          data: { reason: 'blank_value', param: 'location.country' },
        });
        expect(mockService.searchStudies).not.toHaveBeenCalled();
      },
    );

    it('says that double-quote characters do not count as content', async () => {
      const error = await run({ conditions: ['""'] }).catch((e: unknown) => e);
      expect((error as Error).message).toContain(
        `Double-quote (") characters are stripped before the query is built and do not count as content`,
      );
    });

    // Unicode format characters (\p{Cf}: zero-width space, word joiner, BOM)
    // are invisible and survive String.trim(): a value made of them reaches
    // upstream as a term that answers a bare "Search error".
    it.each([[['​']], [['ALS', '​']], [['"​"']], [['⁠‍']]])(
      'rejects zero-width conditions %j as blank_value before any upstream call',
      async (conditions) => {
        await expect(run({ conditions })).rejects.toMatchObject({
          code: JsonRpcErrorCode.ValidationError,
          data: { reason: 'blank_value', param: 'conditions' },
        });
        expect(mockService.searchStudies).not.toHaveBeenCalled();
      },
    );

    it.each(['​', '﻿​', '"​"'])(
      'rejects a zero-width location.country %j as blank_value before any upstream call',
      async (country) => {
        await expect(run({ location: { country } })).rejects.toMatchObject({
          code: JsonRpcErrorCode.ValidationError,
          data: { reason: 'blank_value', param: 'location.country' },
        });
        expect(mockService.searchStudies).not.toHaveBeenCalled();
      },
    );

    it('says that invisible format characters do not count as content', async () => {
      const error = await run({ conditions: ['​'] }).catch((e: unknown) => e);
      expect((error as Error).message).toContain('zero-width');
    });

    it.each(['​', ' ⁠ '])(
      'unsets a zero-width city of %j, sending exactly what an omitted city sends',
      async (city) => {
        const ctx = await run({ location: { country: 'United States', city } });
        expect(sentLocations()).toEqual([
          'SEARCH[Location](AREA[LocationCountry]"United States")',
          'SEARCH[Location](AREA[LocationCountry]"United States")',
          'SEARCH[Location](AREA[LocationCountry]"United States")',
        ]);
        const sc = getEnrichment(ctx).searchCriteria as Record<string, unknown>;
        expect(sc.location).toBe('SEARCH[Location](AREA[LocationCountry]"United States")');
      },
    );

    it.each([' ', '""', '" "'])(
      'unsets a city of %j, sending exactly what an omitted city sends',
      async (city) => {
        const ctx = await run({ location: { country: 'United States', city } });
        expect(sentLocations()).toEqual([
          'SEARCH[Location](AREA[LocationCountry]"United States")',
          'SEARCH[Location](AREA[LocationCountry]"United States")',
          'SEARCH[Location](AREA[LocationCountry]"United States")',
        ]);
        const sc = getEnrichment(ctx).searchCriteria as Record<string, unknown>;
        expect(sc.location).toBe('SEARCH[Location](AREA[LocationCountry]"United States")');
      },
    );

    it('unsets a quote-only state between a city and a country', async () => {
      const ctx = await run({
        location: { city: 'Seattle', state: '""', country: 'United States' },
      });
      expect(sentLocations()).toEqual([
        'SEARCH[Location](Seattle AND AREA[LocationCountry]"United States")',
        'SEARCH[Location](Seattle AND AREA[LocationCountry]"United States")',
        'SEARCH[Location](Seattle AND AREA[LocationCountry]"United States")',
      ]);
      const sc = getEnrichment(ctx).searchCriteria as Record<string, unknown>;
      expect(sc.location).toBe(
        'SEARCH[Location](Seattle AND AREA[LocationCountry]"United States")',
      );
    });

    it.each([{ city: '" "' }, { state: '""' }, { city: ' ', state: ' ' }])(
      'gives an unset city or state %j the omitted-city notice, without city/state advice',
      async (parts) => {
        // condition matches, location stage empty: the branch that advises
        // removing city/state only when one was actually applied, and never
        // the country-only request's own location back to it (#185).
        mockService.countStudies.mockImplementation(async (params: { queryLocn?: string }) =>
          params.queryLocn ? 0 : 40,
        );
        const ctx = await run({ location: { country: 'United States', ...parts } });
        const notice = getEnrichment(ctx).notice as string;
        expect(notice).toContain('40 studies match the condition');
        expect(notice).not.toContain('Remove city/state');
        expect(notice).not.toContain('just the country');
        expect(notice).toContain('To widen the search past the country, geocode');
      },
    );

    it('keeps values with non-quote content on the #118 path', async () => {
      await run({
        conditions: ['"ALS"'],
        location: { country: 'United States', city: 'East "Northport" City' },
      });
      expect(mockService.searchStudies).toHaveBeenCalledWith(
        expect.objectContaining({
          queryCond: 'ALS',
          queryLocn:
            'SEARCH[Location]("East Northport City" AND AREA[LocationCountry]"United States")',
        }),
        expect.anything(),
      );
    });

    it('leaves an empty-string city unset, as before', async () => {
      await run({ location: { country: 'United States', city: '' } });
      expect(sentLocations()).toEqual([
        'SEARCH[Location](AREA[LocationCountry]"United States")',
        'SEARCH[Location](AREA[LocationCountry]"United States")',
        'SEARCH[Location](AREA[LocationCountry]"United States")',
      ]);
    });
  });

  describe('format', () => {
    it('renders study list with eligibility', () => {
      const blocks = findEligible.format!({
        studies: [
          {
            protocolSection: {
              identificationModule: { nctId: 'NCT12345678', briefTitle: 'Test Study' },
              statusModule: { overallStatus: 'RECRUITING' },
              eligibilityModule: {
                minimumAge: '18 Years',
                maximumAge: '65 Years',
                sex: 'ALL',
                healthyVolunteers: false,
              },
            },
          },
        ],
        totalCount: 1,
      });
      const text = (blocks[0] as { text: string }).text;
      expect(text.split('\n')[0]).toBe('Found 1 candidate study');
      expect(text).toContain(
        'Demographic criteria: Age: 18 Years–65 Years | Sex: ALL | Healthy Volunteers: No',
      );
      expect(text).not.toContain('Eligibility:');
      expect(text).toContain('NCT12345678');
      expect(text).toContain('RECRUITING');
      expect(text).toContain('18 Years');
      expect(text).toContain('65 Years');
      expect(text).toContain('Healthy Volunteers: No');
    });

    it('renders locations for studies', () => {
      const blocks = findEligible.format!({
        studies: [
          {
            protocolSection: {
              identificationModule: { nctId: 'NCT12345678', briefTitle: 'X' },
              statusModule: { overallStatus: 'RECRUITING' },
              contactsLocationsModule: {
                locations: [
                  { facility: 'Hospital A', city: 'Seattle', country: 'US', status: 'RECRUITING' },
                  { facility: 'Hospital B', city: 'Portland', country: 'US', status: 'RECRUITING' },
                ],
              },
            },
          },
        ],
        totalCount: 1,
      });
      expect((blocks[0] as { text: string }).text).toContain('Hospital A');
      expect((blocks[0] as { text: string }).text).toContain('Locations:');
    });

    it('renders central contacts', () => {
      const blocks = findEligible.format!({
        studies: [
          {
            protocolSection: {
              identificationModule: { nctId: 'NCT12345678', briefTitle: 'X' },
              statusModule: { overallStatus: 'RECRUITING' },
              contactsLocationsModule: {
                centralContacts: [
                  { name: 'Dr. Smith', phone: '555-1234', email: 'smith@test.com' },
                ],
              },
            },
          },
        ],
        totalCount: 1,
      });
      expect((blocks[0] as { text: string }).text).toContain('Contact:');
      expect((blocks[0] as { text: string }).text).toContain('Dr. Smith');
    });

    it('renders every central contact on one Contact line, comma-joined within a contact', () => {
      const blocks = findEligible.format!({
        studies: [
          {
            protocolSection: {
              identificationModule: { nctId: 'NCT12345678', briefTitle: 'X' },
              contactsLocationsModule: {
                centralContacts: [
                  { name: 'Dr. Smith', phone: '555-1234', email: 'smith@test.com' },
                  { name: 'Coordinator', email: 'coord@test.org' },
                ],
              },
            },
          },
        ],
        totalCount: 1,
      });
      const lines = (blocks[0] as { text: string }).text.split('\n');
      expect(lines).toContain(
        '  Contact: Dr. Smith, 555-1234, smith@test.com | Coordinator, coord@test.org',
      );
    });

    it("renders a central contact's role after its name, as the registry returns it", () => {
      const blocks = findEligible.format!({
        studies: [
          {
            protocolSection: {
              identificationModule: { nctId: 'NCT12345678', briefTitle: 'X' },
              contactsLocationsModule: {
                centralContacts: [
                  {
                    name: 'Dr. Smith',
                    role: 'CONTACT',
                    phone: '555-1234',
                    phoneExt: '9',
                    email: 'smith@test.com',
                  },
                ],
              },
            },
          },
        ],
        totalCount: 1,
      });
      const lines = (blocks[0] as { text: string }).text.split('\n');
      expect(lines).toContain('  Contact: Dr. Smith, CONTACT, 555-1234 ext. 9, smith@test.com');
    });

    it('renders all interventions, locations, contacts, and the full summary without caps (#91)', () => {
      // Reproduces the reported NCT07271186 shape: many sites/interventions and a
      // long summary that structuredContent carries in full. content[] must match —
      // no first-3/first-2 previews, no 200-char summary clip.
      const longSummary = `Study rationale: ${'x'.repeat(400)}`; // > 200 chars
      const blocks = findEligible.format!({
        studies: [
          {
            protocolSection: {
              identificationModule: { nctId: 'NCT07271186', briefTitle: 'Big multi-site trial' },
              statusModule: { overallStatus: 'RECRUITING' },
              descriptionModule: { briefSummary: longSummary },
              armsInterventionsModule: {
                interventions: [
                  { name: 'Drug A' },
                  { name: 'Drug B' },
                  { name: 'Drug C' },
                  { name: 'Drug D' }, // 4th — beyond the old slice(0, 3)
                ],
              },
              contactsLocationsModule: {
                locations: [
                  { facility: 'Site 1', city: 'Huntsville', state: 'Alabama', country: 'US' },
                  { facility: 'Site 2', city: 'Little Rock', state: 'Arkansas', country: 'US' },
                  {
                    facility: 'Site 3',
                    city: 'Huntington Beach',
                    state: 'California',
                    country: 'US',
                  },
                  { facility: 'Site 4', city: 'Denver', state: 'Colorado', country: 'US' }, // 4th, 5th —
                  { facility: 'Site 5', city: 'Miami', state: 'Florida', country: 'US' }, // beyond slice(0, 3)
                ],
                centralContacts: [
                  { name: 'Coord One', phone: '555-0001', email: 'one@test.org' },
                  { name: 'Coord Two', phone: '555-0002', email: 'two@test.org' },
                  { name: 'Coord Three', phone: '555-0003', email: 'three@test.org' }, // 3rd — beyond slice(0, 2)
                ],
              },
            },
          },
        ],
        totalCount: 1,
      });
      const text = (blocks[0] as { text: string }).text;
      // Full summary reaches content[] — not clipped at 200 chars, no ellipsis.
      expect(text).toContain(longSummary);
      expect(text).not.toContain('...');
      // Every intervention, including the 4th.
      for (const drug of ['Drug A', 'Drug B', 'Drug C', 'Drug D']) expect(text).toContain(drug);
      // Every site, including 4 and 5, with no "(+N more)" tail.
      for (const site of ['Site 1', 'Site 2', 'Site 3', 'Site 4', 'Site 5'])
        expect(text).toContain(site);
      expect(text).not.toContain('more)');
      // Every central contact, including the 3rd.
      for (const coord of ['Coord One', 'Coord Two', 'Coord Three']) expect(text).toContain(coord);
    });

    it('renders each site status alongside the site so a non-recruiting site is visible (#91)', () => {
      // The tool requests LocationStatus and returns it in structuredContent. A
      // site-level status can differ from the study's overall status, so a
      // content[]-only caller must see it — otherwise a NOT_YET_RECRUITING site
      // reads as currently open under recruitingOnly=true.
      const blocks = findEligible.format!({
        studies: [
          {
            protocolSection: {
              identificationModule: { nctId: 'NCT12345678', briefTitle: 'Mixed-status trial' },
              statusModule: { overallStatus: 'RECRUITING' },
              contactsLocationsModule: {
                locations: [
                  {
                    facility: 'Yale',
                    city: 'New Haven',
                    state: 'Connecticut',
                    country: 'United States',
                    status: 'RECRUITING',
                  },
                  {
                    facility: 'University of South Florida',
                    city: 'Tampa',
                    state: 'Florida',
                    country: 'United States',
                    status: 'NOT_YET_RECRUITING',
                  },
                  {
                    facility: 'Unstated Site',
                    city: 'Boston',
                    state: 'Massachusetts',
                    country: 'United States',
                  },
                ],
              },
            },
          },
        ],
        totalCount: 1,
      });
      const text = (blocks[0] as { text: string }).text;
      expect(text).toContain(
        '    - Yale, New Haven, Connecticut, United States [RECRUITING]\n    - University of South Florida, Tampa, Florida, United States [NOT_YET_RECRUITING]\n',
      );
      // A site with no published status renders bare — no fabricated status.
      expect(text).toContain('Unstated Site, Boston, Massachusetts, United States');
      expect(text).not.toMatch(/Unstated Site[^|\n]*\[/);
    });

    it('renders the reproducible query strings in the searchCriteria content[] trailer (#91)', () => {
      // The trailer is content[]'s twin of the searchCriteria enrichment — every
      // sub-field VALUE must render here, or it reaches structuredContent only.
      const text = readMarkdown(
        findEligible.enrichmentTrailer!.searchCriteria!.render!({
          conditions: ['Type 2 Diabetes'],
          location: 'SEARCH[Location](Seattle AND Washington AND "United States")',
          age: 30,
          sex: 'ALL',
          conditionQuery: '"Type 2 Diabetes"',
          statusFilter: ['RECRUITING'],
          advancedFilter:
            '(AREA[MinimumAge]RANGE[MIN, 30 years] OR AREA[MinimumAge]MISSING) AND (AREA[MaximumAge]RANGE[30 years, MAX] OR AREA[MaximumAge]MISSING)',
        }),
      );
      expect(text).toContain('conditions=[Type 2 Diabetes]');
      expect(text).toContain('conditionQuery="Type 2 Diabetes"');
      // location is an applied upstream filter (queryLocn) — it must ride in the
      // reproduce set, else a caller replays a broader, all-locations query (#91-C).
      expect(text).toContain(
        'locationQuery=SEARCH[Location](Seattle AND Washington AND "United States")',
      );
      expect(text).toContain('statusFilter=[RECRUITING]');
      expect(text).toContain(
        'advancedFilter=(AREA[MinimumAge]RANGE[MIN, 30 years] OR AREA[MinimumAge]MISSING) AND (AREA[MaximumAge]RANGE[30 years, MAX] OR AREA[MaximumAge]MISSING)',
      );
      // find_eligible always queries includeUnknownEnrollment=true; search_studies
      // defaults it false, so the reproduce set must carry it for a faithful replay (#91-C).
      expect(text).toContain('includeUnknownEnrollment=true');
    });

    it('shows no-match message for empty results', () => {
      const blocks = findEligible.format!({ studies: [], totalCount: 0 });
      expect((blocks[0] as { text: string }).text).toContain('No candidate studies found.');
    });

    it('shows total when more results exist', () => {
      const blocks = findEligible.format!({
        studies: [
          { protocolSection: { identificationModule: { nctId: 'NCT00000001', briefTitle: 'A' } } },
        ],
        totalCount: 50,
      });
      expect((blocks[0] as { text: string }).text).toContain(
        'Found 50 candidate studies (showing 1)',
      );
    });

    it('renders sites in pre-sorted order without recruiting-priority override (regression for #37)', () => {
      // Handler sorts locations by match score; format() must not re-filter
      // by status, or a city-matched non-recruiting site gets buried behind
      // recruiting non-matches.
      const blocks = findEligible.format!({
        studies: [
          {
            protocolSection: {
              identificationModule: { nctId: 'NCT1', briefTitle: 'X' },
              contactsLocationsModule: {
                locations: [
                  // Pre-sorted: Seattle match first even when not RECRUITING
                  { facility: 'Seattle Site', city: 'Seattle', status: 'COMPLETED' },
                  { facility: 'NY Site 1', city: 'New York', status: 'RECRUITING' },
                  { facility: 'NY Site 2', city: 'New York', status: 'RECRUITING' },
                  { facility: 'NY Site 3', city: 'New York', status: 'RECRUITING' },
                ],
              },
            },
          },
        ],
        totalCount: 1,
      });
      const text = (blocks[0] as { text: string }).text;
      const seattleIdx = text.indexOf('Seattle Site');
      const nySite3Idx = text.indexOf('NY Site 3');
      expect(seattleIdx).toBeGreaterThan(-1);
      // Seattle Site comes before NY Site 3 (or NY Site 3 is in the +N more bucket)
      if (nySite3Idx > -1) expect(seattleIdx).toBeLessThan(nySite3Idx);
    });
  });

  describe('registry text reads back as structuredContent holds it (#248)', () => {
    type Result = Awaited<ReturnType<typeof findEligible.handler>>;
    /** Requested by country, and by distance from the patient. */
    const LOCATIONS = [
      ['location', { country: 'South Korea' }],
      [
        'location.near',
        { country: 'South Korea', near: { lat: 37.57, lon: 126.98, radiusMi: 50 } },
      ],
    ] as const;
    const run = async (study: Record<string, unknown>, location: Record<string, unknown>) => {
      mockService.searchStudies.mockResolvedValue({
        studies: [structuredClone(study)],
        totalCount: 1,
      });
      const ctx = createMockContext({ errors: findEligible.errors });
      return findEligible.handler(findEligible.input!.parse({ ...baseInput, location }), ctx);
    };
    const textOf = (result: Result) => (findEligible.format!(result)[0] as { text: string }).text;
    /**
     * Lines of a returned candidate that read back changed. The candidate is
     * taken as the handler bounded it: a placeholder in place of a country would
     * change which sites match.
     */
    const misreadCandidate = (result: Result) =>
      misreadLines(result.studies[0]!, (study) => textOf({ ...result, studies: [study] }));

    it.each(
      LOCATIONS.flatMap(([mode, location]) =>
        ['nct03722472', 'nct06323538', 'nct07062965'].map(
          (fixture) => [mode, fixture, location] as const,
        ),
      ),
    )(
      'reads every plain value of a real candidate back unchanged (%s, %s)',
      async (_mode, fixture, location) => {
        const result = await run(loadStudyFixture(fixture), location);
        expect(await misreadCandidate(result)).toEqual([]);
        // This study's sites in Seoul register a state with brackets in it.
        if (fixture === 'nct07062965')
          expect(textOf(result)).toContain(
            'Samsung Medical Center, Seoul, Seoul-teukbyeolsi \\[seoul\\], South Korea [RECRUITING]',
          );
      },
    );

    it.each(
      LOCATIONS.flatMap(([mode, location]) =>
        MARKDOWN_LOOKALIKES.map((value, offset) => [mode, value, offset, location] as const),
      ),
    )(
      'reads every plain field it renders back unchanged (%s, %j leading)',
      async (_mode, _value, offset, location) => {
        const { markup, record } = completeRecord(offset);
        const result = await run(record, location);
        expect(await misreadCandidate(result)).toEqual([]);
        // The registry's own escapes reach the text as they came.
        expect(textOf(result)).toContain(
          `  Summary: ${markup.get('protocolSection.descriptionModule.briefSummary')}\n`,
        );
        // structuredContent holds every value as it came; only the site's
        // coordinates, requested to measure distances, are not returned.
        const { contactsLocationsModule, ...modules } = record.protocolSection as {
          contactsLocationsModule: { locations: Array<Record<string, unknown>> };
        };
        const [{ geoPoint: _geoPoint, ...site }] = contactsLocationsModule.locations as [
          Record<string, unknown>,
        ];
        expect(result.studies[0]).toMatchObject({
          ...record,
          protocolSection: {
            ...modules,
            contactsLocationsModule: { ...contactsLocationsModule, locations: [site] },
          },
        });
      },
    );

    it('escapes each value of a candidate, never what joins them', async () => {
      const study = {
        protocolSection: {
          identificationModule: { nctId: 'NCT07062965', briefTitle: '>= 2 *lines* of care' },
          statusModule: { overallStatus: 'RECRUITING' },
          designModule: { phases: ['PHASE2', 'PHASE3'], enrollmentInfo: { count: 80 } },
          sponsorCollaboratorsModule: { leadSponsor: { name: 'Sponsor [EU]' } },
          conditionsModule: { conditions: ['# HER2*', 'B_'] },
          armsInterventionsModule: {
            interventions: [{ name: 'CYP2C19*2, CYP2C19*17' }, { name: '[18F]FDG' }],
          },
          descriptionModule: { briefSummary: 'Dose \\> 5 \\*mg\\*\n\n* one\n* two' },
          eligibilityModule: { minimumAge: '18 *Years*', maximumAge: '_65_ Years', sex: 'ALL' },
          contactsLocationsModule: {
            centralContacts: [{ name: 'Dr. *A*', email: 'a_b_@x.org' }, { name: 'Lee [PI]' }],
            locations: [
              {
                facility: '1. Clinic *A*',
                city: 'Seoul',
                state: 'Seoul-teukbyeolsi [seoul]',
                country: 'South Korea',
                status: 'RECRUITING',
                contacts: [{ name: 'Kim *B*', role: 'CONTACT' }],
              },
            ],
          },
        },
      };
      const result = await run(study, { country: 'South Korea' });
      expect(result.studies).toStrictEqual([study]);
      expect(textOf(result).split('\n').slice(2)).toEqual([
        '**NCT07062965**: \\>= 2 \\*lines\\* of care [RECRUITING]',
        '  PHASE2/PHASE3 | N=80 | Sponsor \\[EU\\] | \\# HER2\\*, B\\_',
        '  Interventions: CYP2C19\\*2, CYP2C19\\*17, \\[18F\\]FDG',
        '  Summary: Dose \\> 5 \\*mg\\*',
        '',
        '* one',
        '* two',
        '  Demographic criteria: Age: 18 \\*Years\\*–\\_65\\_ Years | Sex: ALL',
        '  Locations:',
        '    - 1\\. Clinic \\*A\\*, Seoul, Seoul-teukbyeolsi \\[seoul\\], South Korea [RECRUITING]',
        '      Contact: Kim \\*B\\* | CONTACT',
        '  Contact: Dr. \\*A\\*, a_b\\_@x.org | Lee \\[PI\\]',
      ]);
    });

    it.each([
      [{ minimumAge: '*18* Years' }, 'Age: ≥\\*18\\* Years'],
      [{ maximumAge: '*65* Years' }, 'Age: ≤\\*65\\* Years'],
    ])('escapes a single age limit (%j)', async (eligibilityModule, line) => {
      const study = {
        protocolSection: { identificationModule: { nctId: 'NCT12345678' }, eligibilityModule },
      };
      expect(textOf(await run(study, { country: 'South Korea' }))).toContain(
        `  Demographic criteria: ${line}`,
      );
    });

    it('folds a line break before it escapes, leaving no stray backslash', async () => {
      const study = {
        protocolSection: {
          identificationModule: { nctId: 'NCT12345678', briefTitle: 'Arm A\r\n# x' },
          conditionsModule: { conditions: ['Asthma\n- y'] },
          armsInterventionsModule: { interventions: [{ name: 'Drug\n> z' }] },
          contactsLocationsModule: { locations: [{ facility: 'Clinic\r1. w' }] },
        },
      };
      expect(
        textOf(await run(study, { country: 'South Korea' }))
          .split('\n')
          .slice(2),
      ).toEqual([
        '**NCT12345678**: Arm A # x []',
        '  Asthma - y',
        '  Interventions: Drug > z',
        '  Locations:',
        '    - Clinic 1. w',
      ]);
    });
  });

  describe('site contacts (#202)', () => {
    const swedish = {
      facility: 'Swedish Medical Center-First Hill',
      city: 'Seattle',
      state: 'Washington',
      country: 'United States',
      status: 'RECRUITING',
      contacts: [
        {
          name: 'Site Public Contact',
          role: 'CONTACT',
          phone: '206-215-2343',
          email: 'PCRC-NCORP@Swedish.org',
        },
        { name: 'Charles W. Drescher', role: 'PRINCIPAL_INVESTIGATOR' },
      ],
    };
    const virginiaMason = {
      facility: 'Virginia Mason',
      city: 'Seattle',
      state: 'Washington',
      country: 'United States',
      status: 'RECRUITING',
    };

    /** One candidate carrying `locations` and, when given, central contacts. */
    const candidate = (locations: unknown[], centralContacts?: unknown[]) => ({
      protocolSection: {
        identificationModule: { nctId: 'NCT06058377', briefTitle: 'X' },
        contactsLocationsModule: { locations, ...(centralContacts ? { centralContacts } : {}) },
      },
    });
    const formattedLines = (study: Record<string, unknown>) =>
      (findEligible.format!({ studies: [study], totalCount: 1 })[0] as { text: string }).text.split(
        '\n',
      );
    /** A candidate's lines from its Locations header to its end. */
    const fromLocations = (lines: string[]) => lines.slice(lines.indexOf('  Locations:'));
    const contentText = (result: { content: unknown }) =>
      (result.content as { text: string }[]).map((b) => b.text).join('\n');
    const boundedLocations = (result: { structuredContent?: unknown }) =>
      (
        result.structuredContent as {
          studies: Array<{
            protocolSection: { contactsLocationsModule: { locations: Record<string, unknown>[] } };
          }>;
        }
      ).studies[0]!.protocolSection.contactsLocationsModule.locations;

    it("requests each site's contacts and the central contacts as groups, in a list no longer than before site contacts", async () => {
      mockService.searchStudies.mockResolvedValue({ studies: [], totalCount: 0 });
      const ctx = createMockContext({ errors: findEligible.errors });
      await findEligible.handler(findEligible.input!.parse(baseInput), ctx);

      const fields = mockService.searchStudies.mock.calls[0]![0].fields as string[];
      expect(fields).toEqual(expect.arrayContaining(['LocationContact', 'CentralContact']));
      // No contact leaf beside its group: the leaf names are what outgrew the request.
      expect(fields.filter((name) => /^(?:Location|Central)Contact./.test(name))).toEqual([]);
      // The list sent before site contacts joined it, 22 names, was 345 bytes
      // joined with `|` and percent-encoded. A longer one refuses a long
      // conditions call that fit ClinicalTrials.gov's 8,177-byte request limit.
      expect(encodeURIComponent(fields.join('|')).length).toBeLessThanOrEqual(345);
    });

    it('renders one line per site, each followed by its own contacts', () => {
      expect(fromLocations(formattedLines(candidate([swedish, virginiaMason])))).toEqual([
        '  Locations:',
        '    - Swedish Medical Center-First Hill, Seattle, Washington, United States [RECRUITING]',
        '      Contact: Site Public Contact | CONTACT | 206-215-2343 | PCRC-NCORP@Swedish.org',
        '      Contact: Charles W. Drescher | PRINCIPAL_INVESTIGATOR',
        // A site with no contacts has no Contact line.
        '    - Virginia Mason, Seattle, Washington, United States [RECRUITING]',
      ]);
    });

    it('renders an extension after its phone, and only the keys a sparse contact has', () => {
      const site = {
        facility: 'Clinique',
        country: 'France',
        contacts: [
          { name: 'Dana Lee', phone: '555-0100', phoneExt: '42' },
          { phoneExt: '6405' },
          { email: 'only@site.org' },
          {},
        ],
      };
      expect(fromLocations(formattedLines(candidate([site])))).toEqual([
        '  Locations:',
        '    - Clinique, France',
        '      Contact: Dana Lee | 555-0100 ext. 42',
        '      Contact: ext. 6405',
        '      Contact: only@site.org',
      ]);
    });

    it('renders every contact a site registers, with no per-site bound', () => {
      const contacts = Array.from({ length: 57 }, (_, i) => ({
        name: `Investigator ${i + 1}`,
        role: 'SUB_INVESTIGATOR',
      }));
      const site = {
        facility: 'Hôpitaux Universitaires de Strasbourg',
        city: 'Strasbourg',
        country: 'France',
        status: 'RECRUITING',
        contacts,
      };
      expect(fromLocations(formattedLines(candidate([site])))).toEqual([
        '  Locations:',
        '    - Hôpitaux Universitaires de Strasbourg, Strasbourg, France [RECRUITING]',
        ...contacts.map((c) => `      Contact: ${c.name} | SUB_INVESTIGATOR`),
      ]);
    });

    it("renders a central contact's extension after its phone, the line otherwise unchanged", () => {
      const lines = formattedLines(
        candidate(
          [],
          [
            { name: 'Dr. Smith', phone: '555-1234', phoneExt: '9', email: 'smith@test.com' },
            { name: 'Jianping Jia, Doctor', phoneExt: '010-83108650', email: 'jiajp@vip.126.com' },
          ],
        ),
      );
      expect(lines).toContain(
        '  Contact: Dr. Smith, 555-1234 ext. 9, smith@test.com | Jianping Jia, Doctor, ext. 010-83108650, jiajp@vip.126.com',
      );
    });

    it("returns each bounded site's contacts on both surfaces, and no dropped site's", async () => {
      const boston = {
        facility: 'Dana-Farber',
        city: 'Boston',
        state: 'Massachusetts',
        country: 'United States',
        status: 'RECRUITING',
        contacts: [{ name: 'Boston Coordinator', role: 'CONTACT' }],
      };
      mockService.searchStudies.mockResolvedValue({
        studies: [candidate([swedish, boston, virginiaMason])],
        totalCount: 1,
      });
      const result = await runToolContract(findEligible, baseInput);

      // Sites gain only contacts; every value is as upstream sent it.
      const locations = boundedLocations(result);
      expect(locations).toEqual([swedish, virginiaMason]);
      expect(locations[1]).not.toHaveProperty('contacts');
      const text = contentText(result);
      expect(text).toContain(
        [
          '    - Swedish Medical Center-First Hill, Seattle, Washington, United States [RECRUITING]',
          '      Contact: Site Public Contact | CONTACT | 206-215-2343 | PCRC-NCORP@Swedish.org',
          '      Contact: Charles W. Drescher | PRINCIPAL_INVESTIGATOR',
          '    - Virginia Mason, Seattle, Washington, United States [RECRUITING]',
        ].join('\n'),
      );
      expect(text).not.toContain('Boston Coordinator');
      expect(missingLeaves(locations, text)).toEqual([]);
      // The field dump skips contactsLocationsModule, so no contact value renders twice.
      expect(text.split('Site Public Contact')).toHaveLength(2);
      expect(text.split('PRINCIPAL_INVESTIGATOR')).toHaveLength(2);
    });

    it("keeps the added recruiting site's contacts, rendered after its distance note", async () => {
      const closed = {
        facility: 'Swedish Medical Center',
        city: 'Seattle',
        state: 'Washington',
        country: 'United States',
        status: 'NOT_YET_RECRUITING',
        geoPoint: { lat: 47.6062, lon: -122.3321 },
        contacts: [{ name: 'Closed Site Contact' }],
      };
      const renton = {
        facility: 'UW Medicine Valley Medical Center',
        city: 'Renton',
        state: 'Washington',
        country: 'United States',
        status: 'RECRUITING',
        geoPoint: { lat: 47.4829, lon: -122.2171 },
        contacts: [{ name: 'Renton Coordinator', role: 'CONTACT', phone: '425-228-3440' }],
      };
      mockService.searchStudies.mockResolvedValue({
        studies: [candidate([closed, renton])],
        totalCount: 1,
      });
      const result = await runToolContract(findEligible, baseInput);

      const admitted = boundedLocations(result)[1]!;
      expect(admitted).toMatchObject({ facility: renton.facility, contacts: renton.contacts });
      expect(admitted.distanceMi).toEqual(expect.any(Number));
      expect(contentText(result)).toContain(
        [
          '    - Swedish Medical Center, Seattle, Washington, United States [NOT_YET_RECRUITING]',
          '      Contact: Closed Site Contact',
          `    - UW Medicine Valley Medical Center, Renton, Washington, United States [RECRUITING] (${admitted.distanceMi} mi from the nearest matched site)`,
          '      Contact: Renton Coordinator | CONTACT | 425-228-3440',
        ].join('\n'),
      );
    });
  });

  describe('handler — funnel + location sort', () => {
    it.each([
      [1, 0, 0, '1 study matches the condition, but it is not in the specified location.'],
      [10, 1, 0, '1 study matches condition + location, but it is not recruiting.'],
      [
        10,
        4,
        1,
        '1 study matches condition + location + status, but it does not pass the age/sex filters.',
      ],
    ] as const)(
      'names a single study before a collapse (%i → %i → %i)',
      async (condition, location, status, phrase) => {
        mockService.searchStudies.mockResolvedValue({ studies: [], totalCount: 0 });
        mockService.countStudies
          .mockResolvedValueOnce(condition)
          .mockResolvedValueOnce(location)
          .mockResolvedValueOnce(status);
        const result = await runToolContract(findEligible, baseInput);
        expect(result.structuredContent).toMatchObject({ notice: expect.stringContaining(phrase) });
      },
    );

    it.each([undefined, null, '1', -1, 0.5])(
      'fails before counting when the main total is %j (#223)',
      async (totalCount) => {
        mockService.searchStudies.mockResolvedValue({ studies: [{}], totalCount });
        const result = await runToolContract(findEligible, baseInput);
        expect(result.isError).toBe(true);
        expect(result.structuredContent).toMatchObject({
          error: {
            code: JsonRpcErrorCode.ServiceUnavailable,
            data: {
              reason: 'upstream_unavailable',
              recovery: { hint: expect.stringMatching(/^Retry the same call unchanged/) },
            },
          },
        });
        const text = readMarkdown((result.content as { text: string }[])[0]!.text);
        expect(text).toContain('totalCount');
        expect(text).toContain('Recovery: Retry the same call unchanged');
        expect(mockService.countStudies).not.toHaveBeenCalled();
      },
    );

    it('identifies a status collapse before any demographic advice (#223)', async () => {
      mockService.searchStudies.mockResolvedValue({ studies: [], totalCount: 0 });
      mockService.countStudies
        .mockResolvedValueOnce(298)
        .mockResolvedValueOnce(47)
        .mockResolvedValueOnce(0);
      const result = await runToolContract(findEligible, {
        ...baseInput,
        age: 120,
        sex: 'MALE',
        healthyVolunteer: true,
      });
      const sc = result.structuredContent as { funnel: unknown; notice: string };
      expect(sc.funnel).toStrictEqual({
        conditionMatched: 298,
        locationMatched: 47,
        statusMatched: 0,
        demographicsMatched: 0,
        healthyVolunteer: true,
      });
      expect(sc.notice).toContain('recruitingOnly=false');
      expect(sc.notice).not.toMatch(/extreme|sex="ALL"|open to all sexes|healthyVolunteer=false/);
      const text = readMarkdown(
        (result.content as { text: string }[]).map((b) => b.text).join('\n'),
      );
      expect(text).toContain('47 + location → 0 + status → 0 + age/sex/healthy volunteer');
      expect(text).toContain('recruitingOnly=false');
    });

    it('does not request or report a status count for unrestricted searches', async () => {
      mockService.searchStudies.mockResolvedValue({ studies: [], totalCount: 0 });
      mockService.countStudies.mockResolvedValueOnce(298).mockResolvedValueOnce(47);
      const result = await runToolContract(findEligible, { ...baseInput, recruitingOnly: false });
      expect(mockService.countStudies).toHaveBeenCalledTimes(2);
      const sc = result.structuredContent as { funnel: unknown; notice: string };
      expect(sc.funnel).toStrictEqual({
        conditionMatched: 298,
        locationMatched: 47,
        demographicsMatched: 0,
      });
      expect(sc.notice).toContain(
        '47 studies match condition + location, but none pass the age/sex filters.',
      );
      expect(sc.notice).not.toContain('recruitingOnly=false');
      const text = readMarkdown(
        (result.content as { text: string }[]).map((b) => b.text).join('\n'),
      );
      expect(text).toContain('47 + location → 0 + age/sex');
      expect(text).not.toContain('+ status');
    });

    it('populates funnel enrichment from condition + location + main-search counts (regression for #37)', async () => {
      mockService.searchStudies.mockResolvedValue({ studies: [{}], totalCount: 2 });
      mockService.countStudies
        .mockResolvedValueOnce(298)
        .mockResolvedValueOnce(47)
        .mockResolvedValueOnce(13);

      const ctx = createMockContext({ errors: findEligible.errors });
      await findEligible.handler(findEligible.input!.parse(baseInput), ctx);

      const enrichment = getEnrichment(ctx);
      expect(enrichment.funnel).toEqual({
        conditionMatched: 298,
        locationMatched: 47,
        statusMatched: 13,
        demographicsMatched: 2,
      });
    });

    it('requests every funnel stage through the service count path, never a study search (#160)', async () => {
      mockService.searchStudies.mockResolvedValue({ studies: [], totalCount: 2 });
      mockService.countStudies.mockImplementation(async (params: { queryLocn?: string }) =>
        params.queryLocn ? 47 : 298,
      );

      const ctx = createMockContext({ errors: findEligible.errors });
      await findEligible.handler(findEligible.input!.parse(baseInput), ctx);

      // The status count omits every demographic predicate.
      expect(mockService.searchStudies).toHaveBeenCalledTimes(1);
      expect(mockService.countStudies.mock.calls.map((call) => call[0])).toEqual([
        { queryCond: '"Type 2 Diabetes"', includeUnknownEnrollment: true },
        {
          queryCond: '"Type 2 Diabetes"',
          queryLocn: BASE_LOCATION_QUERY,
          includeUnknownEnrollment: true,
        },
        {
          queryCond: '"Type 2 Diabetes"',
          queryLocn: BASE_LOCATION_QUERY,
          filterOverallStatus: ['RECRUITING'],
          includeUnknownEnrollment: true,
        },
      ]);

      // Funnel values render unchanged on content[].
      const result = await runToolContract(findEligible, baseInput);
      const text = (result.content as { text: string }[]).map((b) => b.text).join('\n');
      expect(text).toContain(
        '**Funnel:** 298 condition → 47 + location → 47 + status → 2 + age/sex',
      );
    });

    it('ranks on-condition studies above tangential MeSH-umbrella matches (regression for #72)', async () => {
      // Reproduces the reported case: query.cond="Obesity OR Cardiovascular
      // Disease" pulls a Von Willebrand bleeding-disorder trial to rank #1 via
      // a distant MeSH ancestor. The re-rank must push studies whose own
      // condition names a requested condition above it — without dropping any.
      const upstreamOrder = [
        { nctId: 'NCT05776069', conditions: ['Von Willebrand Diseases'] }, // tangential — was #1
        { nctId: 'NCT05611242', conditions: ['Acute Ischemic Stroke'] },
        { nctId: 'NCT06174389', conditions: ['Obesity'] }, // exact match
        { nctId: 'NCT06875973', conditions: ['Atherosclerotic Cardiovascular Disease'] }, // phrase contains
        { nctId: 'NCT06445608', conditions: ['Coronary Artery Disease'] },
      ];
      const studies = upstreamOrder.map((s) => ({
        protocolSection: {
          identificationModule: { nctId: s.nctId },
          conditionsModule: { conditions: s.conditions },
        },
      }));
      mockService.searchStudies.mockResolvedValue({ studies, totalCount: 5 });

      const ctx = createMockContext({ errors: findEligible.errors });
      const result = await findEligible.handler(
        findEligible.input!.parse({
          age: 56,
          sex: 'MALE',
          conditions: ['Obesity', 'Cardiovascular Disease'],
          location: { country: 'United States', state: 'Washington', city: 'Seattle' },
        }),
        ctx,
      );

      const order = (
        result.studies as Array<{ protocolSection: { identificationModule: { nctId: string } } }>
      ).map((s) => s.protocolSection.identificationModule.nctId);
      // Direct condition matches (Obesity exact, Atherosclerotic CVD phrase) lead;
      // the Von Willebrand trial is no longer first.
      expect(order.slice(0, 2)).toEqual(['NCT06174389', 'NCT06875973']);
      expect(order[0]).not.toBe('NCT05776069');
      // Recall preserved — every upstream study is still present.
      expect(order).toHaveLength(5);
      expect(new Set(order)).toEqual(new Set(upstreamOrder.map((s) => s.nctId)));
    });

    it('does not match conditions on the generic "Disease" token alone (regression for #72)', async () => {
      // "Cardiovascular Disease" must not rank a "Von Willebrand Diseases" trial
      // via the shared generic word "disease" — only significant tokens count.
      const studies = [
        {
          protocolSection: {
            identificationModule: { nctId: 'NCT_VWD' },
            conditionsModule: { conditions: ['Von Willebrand Diseases'] },
          },
        },
        {
          protocolSection: {
            identificationModule: { nctId: 'NCT_CVD' },
            conditionsModule: { conditions: ['Cardiovascular Disease, Other'] },
          },
        },
      ];
      mockService.searchStudies.mockResolvedValue({ studies, totalCount: 2 });

      const ctx = createMockContext({ errors: findEligible.errors });
      const result = await findEligible.handler(
        findEligible.input!.parse({
          age: 50,
          sex: 'ALL',
          conditions: ['Cardiovascular Disease'],
          location: { country: 'United States' },
        }),
        ctx,
      );

      const order = (
        result.studies as Array<{ protocolSection: { identificationModule: { nctId: string } } }>
      ).map((s) => s.protocolSection.identificationModule.nctId);
      // The genuine CVD study leads; the bleeding-disorder trial stays last
      // (scored 0 — "disease" is generic, "willebrand" ≠ "cardiovascular").
      expect(order).toEqual(['NCT_CVD', 'NCT_VWD']);
    });

    it('does not let a single-word false friend outrank a genuine subtype match (regression for #79)', async () => {
      // query.cond="Type 2 Diabetes" OR Hypertension pulls in a Pulmonary
      // Arterial Hypertension trial because "hypertension" is a substring of its
      // condition. The single-word "Hypertension" request must not credit PAH (a
      // distinct disease) as an on-condition match above a genuine Type 2
      // Diabetes trial. Upstream had PAH first — the reported bug.
      const upstreamOrder = [
        { nctId: 'NCT06053580', conditions: ['Pulmonary Arterial Hypertension'] }, // false friend — was #1
        { nctId: 'NCT_T2D', conditions: ['Type 2 Diabetes Mellitus'] }, // genuine subtype
      ];
      const studies = upstreamOrder.map((s) => ({
        protocolSection: {
          identificationModule: { nctId: s.nctId },
          conditionsModule: { conditions: s.conditions },
        },
      }));
      mockService.searchStudies.mockResolvedValue({ studies, totalCount: 2 });

      const ctx = createMockContext({ errors: findEligible.errors });
      const result = await findEligible.handler(
        findEligible.input!.parse({
          age: 58,
          sex: 'MALE',
          conditions: ['Type 2 Diabetes', 'Hypertension'],
          location: { country: 'United States', state: 'Washington', city: 'Seattle' },
        }),
        ctx,
      );

      const order = (
        result.studies as Array<{ protocolSection: { identificationModule: { nctId: string } } }>
      ).map((s) => s.protocolSection.identificationModule.nctId);
      // The genuine Type 2 Diabetes trial (tier 2) leads; PAH (tier 1 — the
      // shared single word "hypertension") no longer holds the top slot.
      expect(order).toEqual(['NCT_T2D', 'NCT06053580']);
      // Recall preserved — nothing dropped.
      expect(new Set(order)).toEqual(new Set(upstreamOrder.map((s) => s.nctId)));
    });

    it('does not split word-order variants of the same concept across tiers (regression for #79)', async () => {
      // "Type 2 Diabetes Mellitus" and "Diabetes Mellitus, Type 2" are the same
      // concept; both must score tier 2 for a "Type 2 Diabetes" request. The
      // reversed-word study is placed first upstream — before the fix it was
      // demoted to tier 1 (only shared tokens) and sank below the direct-order
      // study; now both are tier 2 and the stable sort preserves upstream order.
      const upstreamOrder = [
        { nctId: 'NCT05780905', conditions: ['Diabetes Mellitus, Type 2'] }, // reversed word order
        { nctId: 'NCT07228117', conditions: ['Type 2 Diabetes Mellitus'] },
      ];
      const studies = upstreamOrder.map((s) => ({
        protocolSection: {
          identificationModule: { nctId: s.nctId },
          conditionsModule: { conditions: s.conditions },
        },
      }));
      mockService.searchStudies.mockResolvedValue({ studies, totalCount: 2 });

      const ctx = createMockContext({ errors: findEligible.errors });
      const result = await findEligible.handler(
        findEligible.input!.parse({
          age: 58,
          sex: 'MALE',
          conditions: ['Type 2 Diabetes'],
          location: { country: 'United States', state: 'Washington', city: 'Seattle' },
        }),
        ctx,
      );

      const order = (
        result.studies as Array<{ protocolSection: { identificationModule: { nctId: string } } }>
      ).map((s) => s.protocolSection.identificationModule.nctId);
      // Both tier 2 → stable sort keeps the reversed-word study in its upstream
      // position rather than demoting it below the direct-order study.
      expect(order).toEqual(['NCT05780905', 'NCT07228117']);
    });

    it("sorts locations by match to the user's city (regression for #37)", async () => {
      const study = {
        protocolSection: {
          identificationModule: { nctId: 'NCT1' },
          contactsLocationsModule: {
            locations: [
              {
                facility: 'NY Site',
                city: 'New York',
                state: 'New York',
                country: 'United States',
              },
              {
                facility: 'Seattle Site',
                city: 'Seattle',
                state: 'Washington',
                country: 'United States',
              },
              {
                facility: 'Portland Site',
                city: 'Portland',
                state: 'Oregon',
                country: 'United States',
              },
            ],
          },
        },
      };
      mockService.searchStudies.mockResolvedValue({ studies: [study], totalCount: 1 });

      const ctx = createMockContext({ errors: findEligible.errors });
      const result = await findEligible.handler(findEligible.input!.parse(baseInput), ctx);

      const sortedStudy = result.studies[0] as typeof study;
      const locs = sortedStudy.protocolSection.contactsLocationsModule.locations;
      // Seattle (city match) wins over WA-state-only and US-country-only sites.
      expect(locs[0]!.facility).toBe('Seattle Site');
    });
  });

  // The main search and funnel counts go upstream one after another,
  // main search first, so once one fails the call sends nothing further (#176).
  // A failed search ends the call with its error; a failed count costs the
  // funnel its own number and the ones after it, never the candidates (#237).
  describe('upstream request sequence (#176)', () => {
    const limited = () =>
      rateLimited('Rate limited by ClinicalTrials.gov after 3 retries', { reason: 'rate_limited' });

    /**
     * Settle `run` with fake timers standing in for the pacer's one-second gap
     * between requests — long enough that a request left queued behind an
     * abort or a rejection would reach the fetch fake too.
     */
    async function throttled<T>(run: () => Promise<T>) {
      vi.useFakeTimers();
      try {
        const outcome = run().then(
          (value) => ({ value }),
          (error: unknown) => ({ error }),
        );
        await vi.advanceTimersByTimeAsync(10_000);
        return await outcome;
      } finally {
        vi.useRealTimers();
        vi.unstubAllGlobals();
      }
    }

    it('fails with the error of the main search and asks for nothing after it', async () => {
      mockService.searchStudies.mockRejectedValue(
        validationError(
          'Error parsing query in Conditions or disease: Unknown area name: `FooBar`',
          { reason: 'field_invalid' },
        ),
      );
      const result = await runToolContract(findEligible, baseInput);

      expect(result.isError).toBe(true);
      expect(result.structuredContent).toMatchObject({
        error: { data: { reason: 'field_invalid' } },
      });
      expect(mockService.searchStudies).toHaveBeenCalledTimes(1);
      expect(mockService.countStudies).not.toHaveBeenCalled();
    });

    describe('a count that fails after the search was answered (#237)', () => {
      const UNAFFECTED = 'The candidates and totalCount are not affected.';
      const STILL_EMPTY = 'The empty result is not affected.';
      const REPEAT = 'Repeat the call to see which filter removed every study.';
      const ALL_MISSING =
        'The funnel counts conditionMatched, locationMatched, and statusMatched are missing: a count request failed after the search was answered.';
      const TWO_MISSING =
        'The funnel counts locationMatched and statusMatched are missing: a count request failed after the search was answered.';
      const STATUS_MISSING =
        'The funnel count statusMatched is missing: a count request failed after the search was answered.';
      const NONE_FOUND = 'No studies found for "Type 2 Diabetes" matching the specified criteria.';

      /** The call's two surfaces after `counts` are answered and the next count fails. */
      const failAfter = async (
        counts: number[],
        candidates: number,
        overrides: Record<string, unknown> = {},
      ) => {
        mockService.searchStudies.mockResolvedValue({
          studies: Array.from({ length: candidates }, () => ({})),
          totalCount: candidates,
        });
        for (const count of counts) mockService.countStudies.mockResolvedValueOnce(count);
        mockService.countStudies.mockRejectedValueOnce(limited());
        const result = await runToolContract(findEligible, { ...baseInput, ...overrides });
        expect(result.isError).toBeFalsy();
        // Nothing is asked for after the count that failed.
        expect(mockService.countStudies).toHaveBeenCalledTimes(counts.length + 1);
        const text = (result.content as { text: string }[]).map((b) => b.text).join('\n');
        const structured = result.structuredContent as {
          funnel: Record<string, unknown>;
          notice: string;
          studies: unknown[];
          totalCount: number;
        };
        expect(structured.studies).toHaveLength(candidates);
        expect(structured.totalCount).toBe(candidates);
        expect(readMarkdown(text)).toContain(structured.notice);
        return { ...structured, text };
      };

      it.each([
        {
          counts: [],
          funnel: {},
          missing: ALL_MISSING,
          line: 'condition not counted → location not counted → 3 + age/sex',
        },
        {
          counts: [298],
          funnel: { conditionMatched: 298 },
          missing: TWO_MISSING,
          line: '298 condition → location not counted → 3 + age/sex',
        },
        {
          counts: [298, 47],
          funnel: { conditionMatched: 298, locationMatched: 47 },
          missing: STATUS_MISSING,
          line: '298 condition → 47 + location → 3 + age/sex',
        },
      ])(
        'keeps the candidates and names the counts missing after $counts',
        async ({ counts, funnel, missing, line }) => {
          const answer = await failAfter(counts, 3);

          expect(answer.funnel).toEqual({ ...funnel, demographicsMatched: 3 });
          expect(answer.notice).toBe(`${CANDIDATE_NOTICE} ${missing} ${UNAFFECTED}`);
          expect(answer.text).toContain(`**Funnel:** ${line}`);
        },
      );

      it.each([
        [[], `${NONE_FOUND} ${ALL_MISSING} ${REPEAT}`],
        [[298], `${NONE_FOUND} 298 studies match the condition. ${TWO_MISSING} ${REPEAT}`],
        [[1], `${NONE_FOUND} 1 study matches the condition. ${TWO_MISSING} ${REPEAT}`],
        [
          [298, 47],
          `${NONE_FOUND} 47 studies match condition + location. ${STATUS_MISSING} ${REPEAT}`,
        ],
      ])(
        'blames no filter for an empty result when the counts stop after %j, none of them 0',
        async (counts, notice) => {
          const answer = await failAfter(counts, 0, {
            age: 120,
            sex: 'MALE',
            healthyVolunteer: true,
          });
          expect(answer.notice).toBe(notice);
        },
      );

      it.each([
        [[0], 'No study matches the condition alone', TWO_MISSING],
        [
          [298, 0],
          '298 studies match the condition, but none are in the specified location. Remove city/state',
          STATUS_MISSING,
        ],
      ])(
        'names the stage an obtained count of 0 collapsed, then what is missing: %j',
        async (counts, stage, missing) => {
          const { notice } = await failAfter(counts, 0);
          expect(notice).toContain(stage);
          expect(notice.endsWith(` ${missing} ${STILL_EMPTY}`)).toBe(true);
          expect(notice).not.toContain('Repeat the call');
        },
      );

      it('names no status count when none was asked for', async () => {
        const { funnel, notice } = await failAfter([298], 0, { recruitingOnly: false });
        expect(funnel).toEqual({ conditionMatched: 298, demographicsMatched: 0 });
        expect(notice).toBe(
          `${NONE_FOUND} 298 studies match the condition. The funnel count locationMatched is missing: a count request failed after the search was answered. ${REPEAT}`,
        );
      });

      it('follows the maxResults sentence and precedes the spelling and radius sentences', async () => {
        mockService.searchStudies.mockResolvedValue({
          studies: Array.from({ length: 50 }, () => ({})),
          totalCount: 312,
        });
        mockService.countStudies.mockRejectedValueOnce(limited());
        const result = await runToolContract(findEligible, {
          ...baseInput,
          conditions: ['AREA[Condition]Sjögren'],
          location: { country: 'France', near: { lat: 48.86, lon: 2.35, radiusMi: 20_000 } },
          maxResults: 200,
        });

        expect(result.structuredContent).toMatchObject({
          truncated: true,
          shown: 50,
          cap: 50,
          notice: expect.stringContaining(
            `to page through the rest. ${ALL_MISSING} ${UNAFFECTED} ClinicalTrials.gov can match different studies for a word`,
          ),
        });
        expect((result.structuredContent as { notice: string }).notice).toMatch(
          /to cover both\. location\.near\.radiusMi 20000 [^\n]+$/,
        );
      });

      it('logs the error of the count that failed as a warning', async () => {
        mockService.searchStudies.mockResolvedValue({ studies: [{}], totalCount: 1 });
        mockService.countStudies.mockResolvedValueOnce(298).mockRejectedValueOnce(limited());
        const ctx = createMockContext({ errors: findEligible.errors });
        await findEligible.handler(findEligible.input!.parse(baseInput), ctx);

        const warnings = (ctx.log as MockContextLogger).calls.filter((c) => c.level === 'warning');
        expect(warnings).toEqual([
          expect.objectContaining({
            data: {
              error: 'Rate limited by ClinicalTrials.gov after 3 retries',
              missing: ['locationMatched', 'statusMatched'],
            },
          }),
        ]);
      });

      // Whatever the count rejects with once the caller has aborted, the call
      // ends as the cancellation: the abort is never one more missing count.
      it.each([
        ['the AbortError fetch throws', () => new DOMException('Aborted', 'AbortError')],
        ['the error of an attempt that failed as the abort came', limited],
        ['an error of no known shape', () => new Error('socket closed')],
      ])('ends as RequestCancelled when the abort arrives as %s', async (_shape, error) => {
        const controller = new AbortController();
        mockService.searchStudies.mockResolvedValue({ studies: [{}], totalCount: 1 });
        mockService.countStudies.mockImplementationOnce(async () => {
          controller.abort();
          throw error();
        });
        const result = await runToolContract(findEligible, baseInput, {
          context: { signal: controller.signal },
        });

        expect(result.isError).toBe(true);
        expect(result.structuredContent).toMatchObject({
          error: { code: JsonRpcErrorCode.RequestCancelled },
        });
        expect(mockService.countStudies).toHaveBeenCalledTimes(1);
      });

      it('counts an AbortError the caller did not cause as a failed count', async () => {
        mockService.searchStudies.mockResolvedValue({ studies: [{}], totalCount: 1 });
        mockService.countStudies.mockRejectedValueOnce(new DOMException('Aborted', 'AbortError'));
        const result = await runToolContract(findEligible, baseInput);

        expect(result.isError).toBeFalsy();
        expect(result.structuredContent).toMatchObject({
          funnel: { demographicsMatched: 1 },
          notice: expect.stringContaining(ALL_MISSING),
        });
      });

      // Every way a count can fail, over a real service: its retries, its
      // attempt timeout, its envelope check, its budget, and its queue.
      describe('over a real service', () => {
        const study = { protocolSection: { identificationModule: { nctId: 'NCT12345678' } } };
        const text = (body: string, status = 200, type = 'text/plain') =>
          new Response(body, { status, headers: { 'content-type': type } });
        /** A fetch that answers nothing until it is aborted. */
        const hang = (init?: RequestInit) =>
          new Promise<Response>((_resolve, reject) => {
            init?.signal?.addEventListener('abort', () => reject(init.signal?.reason), {
              once: true,
            });
          });

        /** Run the call with the search answered and every count answered by `count`. */
        async function runWithCounts(
          count: (init?: RequestInit) => Promise<Response> | Response,
          { requestTimeoutMs = 5000, crowd = 0 } = {},
        ) {
          const { ClinicalTrialsService } = await vi.importActual<
            typeof import('@/services/clinical-trials/clinical-trials-service.js')
          >('@/services/clinical-trials/clinical-trials-service.js');
          const service = new ClinicalTrialsService(
            { apiBaseUrl: 'https://test.api/v2', requestTimeoutMs, maxPageSize: 100 },
            { validateFieldsLocally: false },
          );
          const others: Promise<unknown>[] = [];
          const sent: (string | null)[] = [];
          vi.stubGlobal('fetch', async (input: string | URL | Request, init?: RequestInit) => {
            const url = new URL(input instanceof Request ? input.url : input);
            if (url.origin !== 'https://test.api' || url.pathname !== '/v2/studies') {
              throw new Error('unmocked fetch');
            }
            if (url.searchParams.get('query.term') === 'crowd') {
              return Response.json({ studies: [], totalCount: 1 });
            }
            sent.push(url.searchParams.get('pageSize'));
            if (url.searchParams.get('pageSize') === '1') return count(init);
            for (let i = 0; i < crowd; i++) {
              others.push(
                service
                  .countStudies({ queryTerm: 'crowd' }, createMockContext())
                  .catch(() => undefined),
              );
            }
            return Response.json({ studies: [study, study, study], totalCount: 3 });
          });
          mockGetService.mockReturnValue(service);
          vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'Date'] });
          try {
            let settled = false;
            const outcome = runToolContract(findEligible, baseInput).finally(() => {
              settled = true;
            });
            while (!settled) await vi.advanceTimersToNextTimerAsync();
            const result = await outcome;
            await vi.runAllTimersAsync();
            await Promise.all(others);
            return { result, sent };
          } finally {
            vi.useRealTimers();
            vi.unstubAllGlobals();
          }
        }

        it.each<
          [
            string,
            number,
            (init?: RequestInit) => Promise<Response> | Response,
            { crowd?: number; requestTimeoutMs?: number }?,
          ]
        >([
          ['HTTP 400', 1, () => text('Error parsing query in Conditions or disease: x', 400)],
          ['HTTP 403', 1, () => text('<html>Forbidden</html>', 403, 'text/html')],
          ['HTTP 404', 1, () => text('Not found', 404)],
          ['HTTP 414', 1, () => text('<html>Request-URI Too Large</html>', 414, 'text/html')],
          ['HTTP 429', 4, () => text('Too many requests', 429)],
          ['HTTP 503', 4, () => text('Unavailable', 503)],
          ['HTTP 504', 4, () => text('Gateway timeout', 504)],
          ['HTTP 505', 1, () => text('Not supported', 505)],
          ['an HTML page', 4, () => text('<html>Maintenance</html>', 200, 'text/html')],
          ['a body that is not JSON', 4, () => text('{"studies":', 200, 'application/json')],
          ['no totalCount', 4, () => Response.json({ studies: [] })],
          [
            'a refused connection',
            1,
            () => {
              throw Object.assign(new TypeError('Unable to connect'), {
                code: 'ConnectionRefused',
              });
            },
          ],
          ['the attempt timeout, every time', 4, hang],
          ['the call budget, spent on one hung count', 1, hang, { requestTimeoutMs: 60_000 }],
          ['no place in the request queue', 0, () => text('never sent'), { crowd: 60 }],
        ])(
          'keeps the candidates when a count ends in %s',
          async (_way, attempts, count, options) => {
            const { result, sent } = await runWithCounts(count, options);

            expect(result.isError).toBeFalsy();
            expect(sent).toEqual(['10', ...Array(attempts).fill('1')]);
            expect(result.structuredContent).toMatchObject({
              studies: [study, study, study],
              totalCount: 3,
              notice: `${CANDIDATE_NOTICE} ${ALL_MISSING} ${UNAFFECTED}`,
            });
            expect((result.structuredContent as { funnel: unknown }).funnel).toEqual({
              demographicsMatched: 3,
            });
          },
        );
      });
    });

    it('asks for each request only once the one before it has answered, main search first', async () => {
      const events: string[] = [];
      const answer =
        <T>(name: string, value: T) =>
        async () => {
          events.push(`ask ${name}`);
          await Promise.resolve();
          events.push(`answer ${name}`);
          return value;
        };
      mockService.searchStudies.mockImplementation(
        answer('search', { studies: [], totalCount: 2 }),
      );
      mockService.countStudies
        .mockImplementationOnce(answer('condition', 298))
        .mockImplementationOnce(answer('location', 47))
        .mockImplementationOnce(answer('status', 9));

      const ctx = createMockContext({ errors: findEligible.errors });
      await findEligible.handler(findEligible.input!.parse(baseInput), ctx);

      expect(events).toEqual([
        'ask search',
        'answer search',
        'ask condition',
        'answer condition',
        'ask location',
        'answer location',
        'ask status',
        'answer status',
      ]);
      expect(getEnrichment(ctx).funnel).toEqual({
        conditionMatched: 298,
        locationMatched: 47,
        statusMatched: 9,
        demographicsMatched: 2,
      });
    });

    // A real service over a fetch fake: the main search answers, then the caller
    // aborts during a funnel count.
    describe('caller cancellation mid-call', () => {
      const study = { protocolSection: { identificationModule: { nctId: 'NCT12345678' } } };

      async function cancelDuringCount(stage: 'condition' | 'status') {
        const { ClinicalTrialsService } = await vi.importActual<
          typeof import('@/services/clinical-trials/clinical-trials-service.js')
        >('@/services/clinical-trials/clinical-trials-service.js');
        const controller = new AbortController();
        const fetchFake = vi.fn(async (input: string | URL | Request) => {
          const url = new URL(input instanceof Request ? input.url : input);
          if (url.origin !== 'https://test.api' || url.pathname !== '/v2/studies') {
            throw new Error('unmocked fetch');
          }
          // A funnel count asks for one study; the main search for a page of them.
          if (
            url.searchParams.get('pageSize') !== '1' ||
            (stage === 'status' && !url.searchParams.has('filter.overallStatus'))
          ) {
            return Response.json({ studies: [study], totalCount: 1 });
          }
          controller.abort();
          throw new DOMException('This operation was aborted', 'AbortError');
        });
        vi.stubGlobal('fetch', fetchFake);
        mockGetService.mockReturnValue(
          new ClinicalTrialsService(
            { apiBaseUrl: 'https://test.api/v2', requestTimeoutMs: 5000, maxPageSize: 100 },
            { validateFieldsLocally: false },
          ),
        );
        return { fetchFake, signal: controller.signal };
      }

      it('rejects the handler with RequestCancelled and sends no request after the aborted one', async () => {
        const { fetchFake, signal } = await cancelDuringCount('condition');
        const ctx = createMockContext({ errors: findEligible.errors, signal });

        const outcome = await throttled(async () =>
          findEligible.handler(findEligible.input!.parse(baseInput), ctx),
        );

        expect(outcome).toMatchObject({
          error: {
            code: JsonRpcErrorCode.RequestCancelled,
            message: 'Request cancelled by caller',
            cause: { name: 'AbortError' },
          },
        });
        // The main search, then the aborted count — never the location count.
        expect(fetchFake).toHaveBeenCalledTimes(2);
      });

      it.each(['condition', 'status'] as const)(
        'answers RequestCancelled on both surfaces during %s count',
        async (stage) => {
          const { signal, fetchFake } = await cancelDuringCount(stage);

          const outcome = await throttled(() =>
            runToolContract(findEligible, baseInput, { context: { signal } }),
          );

          const result = (outcome as { value: Awaited<ReturnType<typeof runToolContract>> }).value;
          expect(fetchFake).toHaveBeenCalledTimes(stage === 'condition' ? 2 : 4);
          expect(result.isError).toBe(true);
          expect(result.structuredContent).toMatchObject({
            error: {
              code: JsonRpcErrorCode.RequestCancelled,
              message: 'Request cancelled by caller',
            },
          });
          expect(readMarkdown((result.content as { text: string }[])[0]!.text)).toContain(
            'Request cancelled by caller',
          );
        },
      );
    });

    // The issue's own observable, read at the fetch boundary of a real service:
    // the request ClinicalTrials.gov rejects is the call's last, so nothing it
    // would have sent waits in the pacer ahead of the next call's request.
    describe('a rejected request leaves nothing queued upstream', () => {
      it.each([
        {
          rejected: 'a condition ClinicalTrials.gov cannot parse (HTTP 400)',
          conditions: ['AREA[FooBar]x'],
          reason: 'field_invalid',
          answer: () =>
            new Response(
              'Error parsing query in Conditions or disease: Unknown area name: `FooBar`',
              { status: 400, headers: { 'content-type': 'text/plain' } },
            ),
        },
        {
          rejected: 'a condition list too long for one request (HTTP 414)',
          conditions: Array.from(
            { length: 700 },
            (_, i) => `condition${String(i).padStart(4, '0')}`,
          ),
          reason: 'request_too_long',
          answer: () => new Response('<html>414 Request-URI Too Large</html>', { status: 414 }),
        },
      ])(
        'sends one request for $rejected, and the next call’s request goes next',
        async ({ conditions, reason, answer }) => {
          const { ClinicalTrialsService } = await vi.importActual<
            typeof import('@/services/clinical-trials/clinical-trials-service.js')
          >('@/services/clinical-trials/clinical-trials-service.js');
          const sent: URL[] = [];
          vi.stubGlobal(
            'fetch',
            vi.fn(async (input: string | URL | Request) => {
              const url = new URL(input instanceof Request ? input.url : input);
              if (url.origin !== 'https://test.api' || url.pathname !== '/v2/studies') {
                throw new Error('unmocked fetch');
              }
              sent.push(url);
              return url.searchParams.get('query.cond') === 'diabetes'
                ? Response.json({ studies: [], totalCount: 5 })
                : answer();
            }),
          );
          const service = new ClinicalTrialsService(
            { apiBaseUrl: 'https://test.api/v2', requestTimeoutMs: 5000, maxPageSize: 100 },
            { validateFieldsLocally: false },
          );
          mockGetService.mockReturnValue(service);

          const outcome = await throttled(async () => {
            const result = await runToolContract(findEligible, { ...baseInput, conditions });
            // The next call: the count the issue's repro sends as soon as the first returns.
            const next = await service.countStudies({ queryCond: 'diabetes' }, createMockContext());
            return { result, next };
          });
          const { result, next } = (
            outcome as {
              value: { result: Awaited<ReturnType<typeof runToolContract>>; next: number };
            }
          ).value;

          expect(result.isError).toBe(true);
          expect(
            (result.structuredContent as { error: { data: { reason: string } } }).error.data.reason,
          ).toBe(reason);
          // find_eligible's one request is its main search, a page of ten — never a
          // one-study funnel count — and the next call's count follows it directly.
          expect(sent.map((u) => u.searchParams.get('pageSize'))).toEqual(['10', '1']);
          expect(sent[1]?.searchParams.get('query.cond')).toBe('diabetes');
          expect(next).toBe(5);
        },
      );
    });
  });

  // The eligibility search projects a fixed field list, so a field-validating
  // service sends it unchecked: no /studies/metadata read, which, hung, ended
  // the call at its 50 s budget before the search went out (#192). Read at the
  // fetch boundary of a real service, since the mechanism is the service
  // skipping that check. An AREA[] name in query is the one thing that reads it.
  describe('the eligibility search reads no field metadata (#192)', () => {
    /** The requests one call sends, in order, with /studies/metadata answered by `metadata`. */
    const requestsOf = async (
      input: Record<string, unknown>,
      metadata: (init?: RequestInit) => Promise<Response>,
    ) => {
      const { ClinicalTrialsService } = await vi.importActual<
        typeof import('@/services/clinical-trials/clinical-trials-service.js')
      >('@/services/clinical-trials/clinical-trials-service.js');
      const sent: URL[] = [];
      vi.stubGlobal('fetch', (request: string | URL | Request, init?: RequestInit) => {
        const url = new URL(request instanceof Request ? request.url : request);
        sent.push(url);
        return url.pathname === '/v2/studies/metadata'
          ? metadata(init)
          : Promise.resolve(Response.json({ studies: [], totalCount: 0 }));
      });
      vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'Date'] });
      try {
        mockGetService.mockReturnValue(
          new ClinicalTrialsService(
            { apiBaseUrl: 'https://test.api/v2', requestTimeoutMs: 30_000, maxPageSize: 100 },
            { validateFieldsLocally: true },
          ),
        );
        let settled = false;
        const outcome = runToolContract(findEligible, { ...baseInput, ...input }).finally(() => {
          settled = true;
        });
        while (!settled) await vi.advanceTimersToNextTimerAsync();
        const result = await outcome;
        expect(result.isError).toBeFalsy();
        expect(result.structuredContent).toMatchObject({ studies: [] });
        return sent;
      } finally {
        vi.useRealTimers();
        vi.unstubAllGlobals();
      }
    };

    it.each([
      ['the search and three counts', {}, 4],
      ['the same for an AREA[] name in a condition', { conditions: ['AREA[condition]x'] }, 4],
      ['one count more for a query (#250)', { query: 'KRAS G12C' }, 5],
    ])('sends %s alone, with /studies/metadata hung', async (_what, input, requests) => {
      const hung = (init?: RequestInit) =>
        new Promise<Response>((_resolve, reject) => {
          init?.signal?.addEventListener('abort', () => reject(init.signal?.reason), {
            once: true,
          });
        });
      const sent = await requestsOf(input, hung);
      expect(sent.map((url) => url.pathname)).toEqual(Array(requests).fill('/v2/studies'));
    });

    it('reads it once, before the search, to correct an AREA[] name in query (#250)', async () => {
      const sent = await requestsOf({ query: 'AREA[overallstatus]COMPLETED' }, () =>
        Promise.resolve(Response.json(AREA_METADATA)),
      );

      expect(sent.map((url) => url.pathname)).toEqual([
        '/v2/studies/metadata',
        ...Array(5).fill('/v2/studies'),
      ]);
      expect(sent.slice(1).map((url) => url.searchParams.get('query.term'))).toEqual([
        'AREA[OverallStatus]COMPLETED',
        null,
        ...Array(3).fill('AREA[OverallStatus]COMPLETED'),
      ]);
    });
  });

  // A main search answered with a body that is not a search page ends the call
  // once its retries are spent, before any funnel count goes out (#196).
  // Read at the fetch boundary of a real service, since the mechanism is the
  // service's envelope check.
  describe('a malformed main-search body ends the call (#196)', () => {
    it('ends upstream_unavailable on both surfaces and sends neither count', async () => {
      const { ClinicalTrialsService } = await vi.importActual<
        typeof import('@/services/clinical-trials/clinical-trials-service.js')
      >('@/services/clinical-trials/clinical-trials-service.js');
      const sent: URL[] = [];
      vi.stubGlobal('fetch', (input: string | URL | Request) => {
        sent.push(new URL(input instanceof Request ? input.url : input));
        return Promise.resolve(Response.json({}));
      });
      vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'Date'] });
      try {
        mockGetService.mockReturnValue(
          new ClinicalTrialsService(
            { apiBaseUrl: 'https://test.api/v2', requestTimeoutMs: 30_000, maxPageSize: 100 },
            { maxRetries: 2, validateFieldsLocally: false },
          ),
        );
        let settled = false;
        const outcome = runToolContract(findEligible, baseInput).finally(() => {
          settled = true;
        });
        while (!settled) await vi.advanceTimersToNextTimerAsync();
        const result = await outcome;
        const error = (
          result.structuredContent as { error: { code: number; data: Record<string, unknown> } }
        ).error;

        // The main search — a page of ten — on each of its three attempts, never
        // a one-study funnel count.
        expect(sent.map((u) => [u.pathname, u.searchParams.get('pageSize')])).toEqual([
          ['/v2/studies', '10'],
          ['/v2/studies', '10'],
          ['/v2/studies', '10'],
        ]);
        expect(result.isError).toBe(true);
        expect(error.code).toBe(JsonRpcErrorCode.ServiceUnavailable);
        expect(error.data).toMatchObject({
          reason: 'upstream_unavailable',
          path: '/studies',
          recovery: { hint: expect.stringMatching(/^Retry the same call unchanged/) },
        });
        expect(readMarkdown((result.content as { text: string }[])[0]!.text)).toContain(
          'Recovery: Retry the same call unchanged',
        );
      } finally {
        vi.useRealTimers();
        vi.unstubAllGlobals();
      }
    });
  });

  // Every string the searchCriteria trailer echoes reads back in content[] as
  // structuredContent carries it, and the no-match notice reads back the
  // conditions it quotes (#177). The value table lives with formatEchoValue in
  // the format-helpers suite; these prove the wiring.
  describe('content[] reads back the echoed criteria (#177)', () => {
    const textOf = (result: Awaited<ReturnType<typeof runToolContract>>) =>
      (result.content as { text: string }[]).map((b) => b.text).join('\n');
    const run = async (input: Record<string, unknown>) => {
      mockService.searchStudies.mockResolvedValue({ studies: [], totalCount: 0 });
      const result = await runToolContract(findEligible, { ...baseInput, ...input });
      const structured = result.structuredContent as {
        notice: string;
        searchCriteria: Record<string, unknown>;
      };
      return {
        notice: structured.notice,
        sc: structured.searchCriteria,
        seen: readMarkdown(textOf(result)),
      };
    };
    const ageFilter = (age: number) =>
      `(AREA[MinimumAge]RANGE[MIN, ${age} years] OR AREA[MinimumAge]MISSING) AND (AREA[MaximumAge]RANGE[${age} years, MAX] OR AREA[MaximumAge]MISSING)`;

    it('reads a country-only location back on the Search and Reproduce lines, structuredContent unchanged', async () => {
      const { sc, seen } = await run({
        age: 55,
        conditions: ['cancer'],
        location: { country: 'Mexico' },
      });
      const location = 'SEARCH[Location](AREA[LocationCountry]"Mexico")';

      expect(sc).toEqual({
        conditions: ['cancer'],
        location,
        age: 55,
        sex: 'ALL',
        conditionQuery: 'cancer',
        statusFilter: ['RECRUITING'],
        advancedFilter: ageFilter(55),
      });
      expect(seen).toContain(
        `Search: conditions=[cancer] | location=${location} | age=55 | sex=ALL`,
      );
      expect(seen).toContain(
        `Reproduce via clinicaltrials_search_studies: conditionQuery=cancer | locationQuery=${location} | statusFilter=[RECRUITING] | advancedFilter=${ageFilter(55)} | includeUnknownEnrollment=true`,
      );
    });

    it('reads back a condition shaped like a link', async () => {
      const { sc, seen } = await run({ conditions: ['AREA[Condition](cancer)'] });

      expect(sc.conditionQuery).toBe('AREA[Condition](cancer)');
      expect(seen).toContain('conditions=[AREA[Condition](cancer)] |');
      expect(seen).toContain('conditionQuery=AREA[Condition](cancer) |');
    });

    it('reads back an emphasis-shaped condition in the echo and the no-match notice, raw in structuredContent', async () => {
      const { notice, seen } = await run({ conditions: ['_x_'] });

      expect(notice).toMatch(/^No studies found for "_x_" matching the specified criteria\. /);
      expect(seen).toContain('conditions=[_x_] |');
      expect(seen).toContain('conditionQuery=_x_ |');
      expect(seen).toContain(notice);
    });

    it('reads back a state ending in a backslash, which the query doubles', async () => {
      const { sc, seen } = await run({ location: { country: 'France', state: 'Ile\\' } });
      const location =
        'SEARCH[Location](AREA[LocationState]"Ile\\\\" AND AREA[LocationCountry]"France")';

      expect(sc.location).toBe(location);
      expect(seen).toContain(`location=${location} |`);
      expect(seen).toContain(`locationQuery=${location} |`);
    });

    it('frames each condition on its own, a multi-line one as a block, which the notice quotes across a line break', async () => {
      const conditions = ['Type 2 Diabetes', 'x\n# y'];
      const { notice, sc, seen } = await run({ conditions });

      expect(sc.conditions).toEqual(conditions);
      expect(notice).toMatch(/^No studies found for "Type 2 Diabetes, x\n# y" matching /);
      expect(seen).toContain('Search: conditions=[Type 2 Diabetes,\nx\n# y\n\n] | location=');
      expect(seen).toContain(`conditionQuery=\n${sc.conditionQuery as string}\n`);
      expect(seen).toContain(notice);
    });

    describe('the notice render stays linear on caller-sized text', { timeout: 0 }, () => {
      const render = (notice: string) => findEligible.enrichmentTrailer!.notice!.render!(notice);

      it.each([
        ...LINE_BREAK_SHAPES,
        [
          'a heading-marker run inside quotes',
          (n: number) => `No studies found for "${'#'.repeat(n)}" matching`,
        ],
        ['autolink openers throughout', (n: number) => '<1@'.repeat(n / 3)],
        ['backslashes throughout', (n: number) => '\\'.repeat(n)],
        ['underscores throughout', (n: number) => '_'.repeat(n)],
        ['a long digit run', (n: number) => '1'.repeat(n)],
      ] as const)('%s', (_name, shape) => {
        expectLinearGrowth(render, shape);
      });
    });
  });

  describe('handler — bounded candidate locations (#100)', () => {
    type CandidateStudy = {
      locationSummary?: {
        locationsTruncated: boolean;
        matchedLocations: number;
        nearestRecruitingSiteAdded?: true;
        retrieveFullStudyWith: string;
        totalLocations: number;
      };
      protocolSection: {
        contactsLocationsModule?: { locations?: Array<Record<string, unknown>> };
        identificationModule: { briefTitle?: string; nctId: string };
      };
    };

    /** A study carrying `sites` locations under one identification module. */
    const studyWith = (nctId: string, sites: Array<Record<string, unknown>>) => ({
      protocolSection: {
        identificationModule: { nctId, briefTitle: `${nctId} trial` },
        contactsLocationsModule: { locations: sites },
      },
    });

    const site = (
      facility: string,
      city: string,
      state: string,
      country = 'United States',
      status = 'RECRUITING',
      geoPoint?: { lat: number; lon: number },
    ) => ({
      facility,
      city,
      state,
      country,
      status,
      ...(geoPoint ? { geoPoint } : {}),
    });

    /** Run the handler and return the single bounded candidate it produced. */
    const runOne = async (
      study: unknown,
      overrides: Record<string, unknown> = {},
    ): Promise<CandidateStudy> => {
      mockService.searchStudies.mockResolvedValue({ studies: [study], totalCount: 1 });
      const ctx = createMockContext({ errors: findEligible.errors });
      const result = await findEligible.handler(
        findEligible.input!.parse({ ...baseInput, ...overrides }),
        ctx,
      );
      return result.studies[0] as CandidateStudy;
    };

    const facilities = (candidate: CandidateStudy) =>
      (candidate.protocolSection.contactsLocationsModule?.locations ?? []).map((l) => l.facility);

    it('keeps only the sites matching the requested city, dropping the rest', async () => {
      // The reported shape: a study qualifies on a Seattle site but carries every
      // site it ever registered, so distant sites dominate a local eligibility
      // answer and the payload.
      const candidate = await runOne(
        studyWith('NCT05929768', [
          site('Seattle A', 'Seattle', 'Washington'),
          site('Spokane', 'Spokane', 'Washington'),
          site('Seattle B', 'Seattle', 'Washington'),
          site('Boston', 'Boston', 'Massachusetts'),
          site('Miami', 'Miami', 'Florida'),
        ]),
      );
      expect(facilities(candidate)).toEqual(['Seattle A', 'Seattle B']);
      expect(candidate.locationSummary).toEqual({
        totalLocations: 5,
        matchedLocations: 2,
        locationsTruncated: false,
        retrieveFullStudyWith: 'clinicaltrials_get_study_record',
      });
    });

    it('falls back to the state tier when no site is in the requested city', async () => {
      const candidate = await runOne(
        studyWith('NCT1', [
          site('Spokane', 'Spokane', 'Washington'),
          site('Boston', 'Boston', 'Massachusetts'),
          site('Tacoma', 'Tacoma', 'Washington'),
        ]),
      );
      expect(facilities(candidate)).toEqual(['Spokane', 'Tacoma']);
      expect(candidate.locationSummary?.matchedLocations).toBe(2);
    });

    it('falls back to the country tier when no site is in the requested state', async () => {
      const candidate = await runOne(
        studyWith('NCT1', [
          site('Boston', 'Boston', 'Massachusetts'),
          site('Toronto', 'Toronto', 'Ontario', 'Canada'),
        ]),
      );
      expect(facilities(candidate)).toEqual(['Boston']);
      expect(candidate.locationSummary?.totalLocations).toBe(2);
    });

    it('keeps every site bounded when none matches the requested location at all', async () => {
      // A study can qualify upstream through a facility or ZIP match with no
      // city/state/country hit. The payload must still be bounded, never dumped.
      const candidate = await runOne(
        studyWith(
          'NCT1',
          Array.from({ length: 30 }, (_, i) =>
            site(`Toronto ${i}`, 'Toronto', 'Ontario', 'Canada'),
          ),
        ),
        { locationLimit: 3 },
      );
      expect(facilities(candidate)).toHaveLength(3);
      expect(candidate.locationSummary).toEqual({
        totalLocations: 30,
        matchedLocations: 30,
        locationsTruncated: true,
        retrieveFullStudyWith: 'clinicaltrials_get_study_record',
      });
    });

    it('caps the matched sites at locationLimit and flags the truncation', async () => {
      const candidate = await runOne(
        studyWith(
          'NCT1',
          Array.from({ length: 40 }, (_, i) => site(`Seattle ${i}`, 'Seattle', 'Washington')),
        ),
        { locationLimit: 4 },
      );
      expect(facilities(candidate)).toHaveLength(4);
      expect(candidate.locationSummary).toEqual({
        totalLocations: 40,
        matchedLocations: 40,
        locationsTruncated: true,
        retrieveFullStudyWith: 'clinicaltrials_get_study_record',
      });
    });

    it('defaults to a bounded candidate without the caller passing locationLimit', async () => {
      const candidate = await runOne(
        studyWith(
          'NCT1',
          Array.from({ length: 200 }, (_, i) => site(`Seattle ${i}`, 'Seattle', 'Washington')),
        ),
      );
      expect(facilities(candidate).length).toBeLessThan(200);
      expect(candidate.locationSummary?.locationsTruncated).toBe(true);
    });

    // An output-only ceiling: a limit past the site count means "every site",
    // so it carries no maximum (#153).
    describe('locationLimit past the site count (#153)', () => {
      const seattleSites = (n: number) =>
        Array.from({ length: n }, (_, i) => site(`Seattle ${i}`, 'Seattle', 'Washington'));
      const surfaces = async (locationLimit: number, n: number) => {
        mockService.searchStudies.mockResolvedValue({
          studies: [studyWith('NCT1', seattleSites(n))],
          totalCount: 1,
        });
        const result = await runToolContract(findEligible, { ...baseInput, locationLimit });
        return {
          structured: result.structuredContent as { studies: CandidateStudy[] },
          text: (result.content as { text: string }[]).map((b) => b.text).join('\n'),
        };
      };

      it('returns a list at the limit untrimmed, with no summary or Sites line', async () => {
        const { structured, text } = await surfaces(12, 12);

        expect(facilities(structured.studies[0]!)).toHaveLength(12);
        expect(structured.studies[0]!.locationSummary).toBeUndefined();
        expect(text).not.toContain('Sites: showing');
        expect(text).toContain('Seattle 11, Seattle, Washington, United States [RECRUITING]');
      });

      it('renders a limit far past the site count exactly as a list at the limit', async () => {
        const atLimit = await surfaces(12, 12);
        const past = await surfaces(1_000_000, 12);

        expect(past.structured).toEqual(atLimit.structured);
        expect(past.text).toBe(atLimit.text);
      });

      it('returns every site of a study registering more than 500', async () => {
        const { structured } = await surfaces(100_000, 600);

        expect(facilities(structured.studies[0]!)).toHaveLength(600);
        expect(structured.studies[0]!.locationSummary).toBeUndefined();
      });
    });

    it('omits the summary entirely when nothing was dropped (#80 echo semantics)', async () => {
      const candidate = await runOne(
        studyWith('NCT1', [
          site('Seattle A', 'Seattle', 'Washington'),
          site('Seattle B', 'Seattle', 'Washington'),
        ]),
      );
      expect(facilities(candidate)).toEqual(['Seattle A', 'Seattle B']);
      expect(candidate.locationSummary).toBeUndefined();
    });

    it('leaves a study with no locations untouched', async () => {
      const candidate = await runOne({
        protocolSection: {
          identificationModule: { nctId: 'NCT1', briefTitle: 'No sites' },
          contactsLocationsModule: { locations: [] },
        },
      });
      expect(facilities(candidate)).toEqual([]);
      expect(candidate.locationSummary).toBeUndefined();
    });

    it('leaves a study with no contactsLocationsModule untouched', async () => {
      const candidate = await runOne({
        protocolSection: { identificationModule: { nctId: 'NCT1', briefTitle: 'No module' } },
      });
      expect(candidate.protocolSection.contactsLocationsModule).toBeUndefined();
      expect(candidate.locationSummary).toBeUndefined();
    });

    it('preserves every non-location field of the candidate', async () => {
      const candidate = (await runOne({
        protocolSection: {
          identificationModule: { nctId: 'NCT1', briefTitle: 'Keeps its data' },
          descriptionModule: { briefSummary: 'A summary' },
          armsInterventionsModule: { interventions: [{ name: 'Drug A' }] },
          eligibilityModule: { minimumAge: '18 Years', sex: 'ALL' },
          contactsLocationsModule: {
            centralContacts: [{ name: 'Dr. Smith' }],
            locations: [
              site('Seattle', 'Seattle', 'Washington'),
              site('Boston', 'Boston', 'Massachusetts'),
            ],
          },
        },
      })) as CandidateStudy & {
        protocolSection: {
          armsInterventionsModule: { interventions: Array<{ name: string }> };
          contactsLocationsModule: { centralContacts: Array<{ name: string }> };
          descriptionModule: { briefSummary: string };
          eligibilityModule: { minimumAge: string };
        };
      };
      expect(candidate.protocolSection.descriptionModule.briefSummary).toBe('A summary');
      expect(candidate.protocolSection.armsInterventionsModule.interventions[0]!.name).toBe(
        'Drug A',
      );
      expect(candidate.protocolSection.eligibilityModule.minimumAge).toBe('18 Years');
      expect(candidate.protocolSection.contactsLocationsModule.centralContacts[0]!.name).toBe(
        'Dr. Smith',
      );
    });

    it('renders exactly the bounded sites in content[], and no dropped one (channel parity, #46/#91)', async () => {
      mockService.searchStudies.mockResolvedValue({
        studies: [
          studyWith('NCT1', [
            site('Seattle A', 'Seattle', 'Washington'),
            site('Boston', 'Boston', 'Massachusetts'),
            site('Miami', 'Miami', 'Florida'),
          ]),
        ],
        totalCount: 1,
      });
      const ctx = createMockContext({ errors: findEligible.errors });
      const result = await findEligible.handler(findEligible.input!.parse(baseInput), ctx);
      const text = (findEligible.format!(result)[0] as { text: string }).text;

      expect(text).toContain('Seattle A');
      // A site absent from structuredContent must be absent from content[] too —
      // trimming one channel while the other keeps the full record is the defect
      // #46 fixed, and the cap here applies once at the handler boundary.
      expect(text).not.toContain('Boston');
      expect(text).not.toContain('Miami');
    });

    it('renders every locationSummary value in content[] (channel parity)', async () => {
      mockService.searchStudies.mockResolvedValue({
        studies: [
          studyWith('NCT05929768', [
            ...Array.from({ length: 6 }, (_, i) => site(`Seattle ${i}`, 'Seattle', 'Washington')),
            ...Array.from({ length: 957 }, (_, i) =>
              site(`Elsewhere ${i}`, 'Boston', 'Massachusetts'),
            ),
          ]),
        ],
        totalCount: 1,
      });
      const ctx = createMockContext({ errors: findEligible.errors });
      const result = await findEligible.handler(
        findEligible.input!.parse({ ...baseInput, locationLimit: 4 }),
        ctx,
      );
      const text = (findEligible.format!(result)[0] as { text: string }).text;

      // showing / totalLocations / matchedLocations / truncation / retrieval pointer.
      expect(text).toContain('4 of 963');
      expect(text).toContain('6 match the requested location');
      expect(text).toContain('truncated');
      expect(text).toContain('clinicaltrials_get_study_record');
      expect(text).toContain('NCT05929768');
    });

    it('does not render a sites line when nothing was dropped', async () => {
      mockService.searchStudies.mockResolvedValue({
        studies: [studyWith('NCT1', [site('Seattle A', 'Seattle', 'Washington')])],
        totalCount: 1,
      });
      const ctx = createMockContext({ errors: findEligible.errors });
      const result = await findEligible.handler(findEligible.input!.parse(baseInput), ctx);
      const text = (findEligible.format!(result)[0] as { text: string }).text;
      expect(text).not.toContain('registered');
      expect(text).toContain('Seattle A');
    });

    it('does not leak locationSummary into the field-dump fallback', async () => {
      mockService.searchStudies.mockResolvedValue({
        studies: [
          studyWith('NCT1', [
            site('Seattle A', 'Seattle', 'Washington'),
            site('Boston', 'Boston', 'Massachusetts'),
          ]),
        ],
        totalCount: 1,
      });
      const ctx = createMockContext({ errors: findEligible.errors });
      const result = await findEligible.handler(findEligible.input!.parse(baseInput), ctx);
      const text = (findEligible.format!(result)[0] as { text: string }).text;
      expect(text).not.toMatch(/Location Summary > /);
    });

    describe('nearest recruiting site (#114)', () => {
      /**
       * The reported shape — a RECRUITING study whose nearest site is closed and
       * whose only open site sits one tier out. Selecting on geography alone
       * returns the closed Seattle site and hides the open Renton one.
       */
      const closedCityOpenState = () =>
        studyWith('NCT07174336', [
          site(
            'Swedish Medical Center',
            'Seattle',
            'Washington',
            'United States',
            'NOT_YET_RECRUITING',
          ),
          site(
            'UW Medicine Valley Medical Center',
            'Renton',
            'Washington',
            'United States',
            'RECRUITING',
          ),
          site(
            'Deaconess Hospital',
            'Spokane',
            'Washington',
            'United States',
            'NOT_YET_RECRUITING',
          ),
          site('North Star Lodge', 'Yakima', 'Washington', 'United States', 'NOT_YET_RECRUITING'),
          site('MD Anderson', 'Houston', 'Texas', 'United States', 'NOT_YET_RECRUITING'),
        ]);

      it('admits the nearest recruiting site when every matched site is closed', async () => {
        const candidate = await runOne(closedCityOpenState());
        expect(facilities(candidate)).toEqual([
          'Swedish Medical Center',
          'UW Medicine Valley Medical Center',
        ]);
        expect(candidate.locationSummary).toEqual({
          totalLocations: 5,
          matchedLocations: 1,
          locationsTruncated: false,
          nearestRecruitingSiteAdded: true,
          retrieveFullStudyWith: 'clinicaltrials_get_study_record',
        });
      });

      it('admits the nearest recruiting site, not the first one it finds', async () => {
        const candidate = await runOne(
          studyWith('NCT1', [
            site('Seattle closed', 'Seattle', 'Washington', 'United States', 'NOT_YET_RECRUITING'),
            site('Boston open', 'Boston', 'Massachusetts', 'United States', 'RECRUITING'),
            site('Tacoma closed', 'Tacoma', 'Washington', 'United States', 'SUSPENDED'),
            site('Renton open', 'Renton', 'Washington', 'United States', 'RECRUITING'),
          ]),
        );
        // Renton matches at the state tier, Boston only at the country tier.
        expect(facilities(candidate)).toEqual(['Seattle closed', 'Renton open']);
        expect(candidate.locationSummary?.nearestRecruitingSiteAdded).toBe(true);
      });

      it('leaves the tier answer alone when a matched site is already recruiting', async () => {
        const candidate = await runOne(
          studyWith('NCT1', [
            site('Seattle open', 'Seattle', 'Washington'),
            site('Seattle closed', 'Seattle', 'Washington', 'United States', 'NOT_YET_RECRUITING'),
            site('Renton open', 'Renton', 'Washington'),
          ]),
        );
        expect(facilities(candidate)).toEqual(['Seattle open', 'Seattle closed']);
        expect(candidate.locationSummary?.nearestRecruitingSiteAdded).toBeUndefined();
      });

      it('admits nothing when the study registers no recruiting site anywhere', async () => {
        const candidate = await runOne(
          studyWith('NCT1', [
            site('Seattle closed', 'Seattle', 'Washington', 'United States', 'NOT_YET_RECRUITING'),
            site('Renton closed', 'Renton', 'Washington', 'United States', 'TERMINATED'),
            site('Boston closed', 'Boston', 'Massachusetts', 'United States', 'COMPLETED'),
          ]),
        );
        expect(facilities(candidate)).toEqual(['Seattle closed']);
        expect(candidate.locationSummary).toEqual({
          totalLocations: 3,
          matchedLocations: 1,
          locationsTruncated: false,
          retrieveFullStudyWith: 'clinicaltrials_get_study_record',
        });
      });

      it('treats enrolling-by-invitation as closed — a self-referring patient cannot enroll there', async () => {
        const candidate = await runOne(
          studyWith('NCT1', [
            site('Seattle closed', 'Seattle', 'Washington', 'United States', 'NOT_YET_RECRUITING'),
            site(
              'Renton invite-only',
              'Renton',
              'Washington',
              'United States',
              'ENROLLING_BY_INVITATION',
            ),
          ]),
        );
        expect(facilities(candidate)).toEqual(['Seattle closed']);
        expect(candidate.locationSummary?.nearestRecruitingSiteAdded).toBeUndefined();
      });

      it('adds one site alongside the cap, which still bounds the matched sites', async () => {
        const candidate = await runOne(
          studyWith('NCT1', [
            ...Array.from({ length: 12 }, (_, i) =>
              site(`Seattle ${i}`, 'Seattle', 'Washington', 'United States', 'NOT_YET_RECRUITING'),
            ),
            site('Renton open', 'Renton', 'Washington'),
          ]),
          { locationLimit: 3 },
        );
        expect(facilities(candidate)).toEqual([
          'Seattle 0',
          'Seattle 1',
          'Seattle 2',
          'Renton open',
        ]);
        expect(candidate.locationSummary).toEqual({
          totalLocations: 13,
          matchedLocations: 12,
          locationsTruncated: true,
          nearestRecruitingSiteAdded: true,
          retrieveFullStudyWith: 'clinicaltrials_get_study_record',
        });
      });

      it('keeps the summary absent when the admitted site completes the site list (#80)', async () => {
        const candidate = await runOne(
          studyWith('NCT1', [
            site('Seattle closed', 'Seattle', 'Washington', 'United States', 'NOT_YET_RECRUITING'),
            site('Renton open', 'Renton', 'Washington'),
          ]),
        );
        expect(facilities(candidate)).toEqual(['Seattle closed', 'Renton open']);
        expect(candidate.locationSummary).toBeUndefined();
      });

      it('leaves a lone closed site alone when the study registers no other', async () => {
        const candidate = await runOne(
          studyWith('NCT1', [
            site('Seattle closed', 'Seattle', 'Washington', 'United States', 'NOT_YET_RECRUITING'),
          ]),
        );
        expect(facilities(candidate)).toEqual(['Seattle closed']);
        expect(candidate.locationSummary).toBeUndefined();
      });

      it('admits nothing on the no-geographic-match path — every site already sits at the tier', async () => {
        const candidate = await runOne(
          studyWith('NCT1', [
            ...Array.from({ length: 5 }, (_, i) =>
              site(`Toronto ${i}`, 'Toronto', 'Ontario', 'Canada', 'NOT_YET_RECRUITING'),
            ),
            site('Montreal open', 'Montreal', 'Quebec', 'Canada'),
          ]),
          { locationLimit: 2 },
        );
        // Recruiting sites sort ahead of closed ones inside a tier, so the cap
        // cannot bury the open site behind closed peers at the same tier.
        expect(facilities(candidate)).toEqual(['Montreal open', 'Toronto 0']);
        expect(candidate.locationSummary?.nearestRecruitingSiteAdded).toBeUndefined();
      });

      it('renders the admitted site and the reason it was added in content[] (#46/#91)', async () => {
        mockService.searchStudies.mockResolvedValue({
          studies: [closedCityOpenState()],
          totalCount: 1,
        });
        const ctx = createMockContext({ errors: findEligible.errors });
        const result = await findEligible.handler(findEligible.input!.parse(baseInput), ctx);
        const text = (findEligible.format!(result)[0] as { text: string }).text;

        expect(text).toContain(
          'Swedish Medical Center, Seattle, Washington, United States [NOT_YET_RECRUITING]',
        );
        expect(text).toContain(
          'UW Medicine Valley Medical Center, Renton, Washington, United States [RECRUITING]',
        );
        expect(text).toContain('showing 2 of 5');
        expect(text).toContain('1 match the requested location');
        // No site here publishes coordinates, so the admission is by match
        // order and the text makes no distance claim (#138).
        expect(text).toContain('none of them is recruiting, so one recruiting site');
        expect(text).not.toContain('nearest');
        expect(text).not.toContain('Deaconess');
      });

      it('surfaces a matched-tier recruiting site listed past the cap inside the cap, admitting nothing', async () => {
        // The recruiting tie-break sorts an open matched site ahead of its
        // closed peers, so it can never sit past the cap while the cap shows
        // only closed sites — the admission rule is never reached for it.
        const candidate = await runOne(
          studyWith('NCT1', [
            ...Array.from({ length: 12 }, (_, i) =>
              site(`Seattle ${i}`, 'Seattle', 'Washington', 'United States', 'NOT_YET_RECRUITING'),
            ),
            site('Seattle open', 'Seattle', 'Washington'),
            site('Renton open', 'Renton', 'Washington'),
          ]),
          { locationLimit: 3 },
        );
        expect(facilities(candidate)).toEqual(['Seattle open', 'Seattle 0', 'Seattle 1']);
        expect(candidate.locationSummary?.nearestRecruitingSiteAdded).toBeUndefined();
      });
    });

    describe('recruiting site admitted by distance (#138)', () => {
      const at = (lat: number, lon: number) => ({ lat, lon });
      // Published coordinates from NCT07062965's own site list.
      const SEATTLE = at(47.60621, -122.33207);
      const CHANDLER = at(33.30616, -111.84125);
      const SALT_LAKE_CITY = at(40.76078, -111.89105);

      type Located = Record<string, unknown> & { distanceMi?: number; facility?: string };
      const admittedSite = (candidate: CandidateStudy) =>
        candidate.protocolSection.contactsLocationsModule!.locations!.at(-1) as Located;

      const run = async (study: unknown, overrides: Record<string, unknown> = {}) => {
        mockService.searchStudies.mockResolvedValue({ studies: [study], totalCount: 1 });
        const ctx = createMockContext({ errors: findEligible.errors });
        const result = await findEligible.handler(
          findEligible.input!.parse({ ...baseInput, ...overrides }),
          ctx,
        );
        return {
          candidate: result.studies[0] as CandidateStudy,
          text: (findEligible.format!(result)[0] as { text: string }).text,
        };
      };

      it('requests LocationGeoPoint alongside the eligibility fields', async () => {
        mockService.searchStudies.mockResolvedValue({ studies: [], totalCount: 0 });
        const ctx = createMockContext({ errors: findEligible.errors });
        await findEligible.handler(findEligible.input!.parse(baseInput), ctx);
        const fields = mockService.searchStudies.mock.calls[0]![0].fields as string[];
        expect(fields).toContain('LocationGeoPoint');
        expect(fields).toContain('LocationStatus');
      });

      it('admits the nearest recruiting site on the reported study, not the first listed', async () => {
        // NCT07062965 as ClinicalTrials.gov returns it for these fields: one
        // closed Seattle site, and 118 recruiting sites with coordinates, where
        // Chandler, AZ (~1,129 mi) is listed first and Salt Lake City (~700 mi)
        // is the nearest.
        const { candidate, text } = await run(loadStudyFixture('nct07062965'), {
          age: 58,
          sex: 'FEMALE',
          conditions: ['breast cancer'],
          locationLimit: 3,
        });
        expect(facilities(candidate)).toEqual([
          'Fred Hutchinson Cancer Center',
          'Huntsman Cancer Institute',
        ]);
        expect(admittedSite(candidate)).toMatchObject({
          city: 'Salt Lake City',
          status: 'RECRUITING',
          distanceMi: 699.8,
        });
        expect(candidate.locationSummary).toEqual({
          totalLocations: 202,
          matchedLocations: 1,
          locationsTruncated: false,
          nearestRecruitingSiteAdded: true,
          retrieveFullStudyWith: 'clinicaltrials_get_study_record',
        });
        expect(text).toContain(
          'none of them is recruiting, so the nearest recruiting site in the requested country is included, or the nearest anywhere when none recruits there',
        );
        expect(text).toContain(
          'Huntsman Cancer Institute, Salt Lake City, Utah, United States [RECRUITING] (699.8 mi from the nearest matched site)',
        );
        expect(text).not.toContain('Chandler');
      });

      it('lets a nearer site listed later beat a farther site listed earlier', async () => {
        const { candidate } = await run(
          studyWith('NCT07062965', [
            site(
              'Fred Hutch',
              'Seattle',
              'Washington',
              'United States',
              'NOT_YET_RECRUITING',
              SEATTLE,
            ),
            site('Ironwood', 'Chandler', 'Arizona', 'United States', 'RECRUITING', CHANDLER),
            site(
              'Huntsman',
              'Salt Lake City',
              'Utah',
              'United States',
              'RECRUITING',
              SALT_LAKE_CITY,
            ),
          ]),
        );
        expect(facilities(candidate)).toEqual(['Fred Hutch', 'Huntsman']);
        expect(admittedSite(candidate).distanceMi).toBe(699.8);
      });

      it('carries the same distance in structuredContent and content[] (#46/#91)', async () => {
        const { candidate, text } = await run(
          studyWith('NCT1', [
            site(
              'Fred Hutch',
              'Seattle',
              'Washington',
              'United States',
              'NOT_YET_RECRUITING',
              SEATTLE,
            ),
            site('Ironwood', 'Chandler', 'Arizona', 'United States', 'RECRUITING', CHANDLER),
          ]),
        );
        const distance = admittedSite(candidate).distanceMi;
        expect(distance).toBe(1129.2);
        // The admitted site completes the study's list, so no Sites line renders
        // (#80) — the distance still reaches content[] on the site itself.
        expect(candidate.locationSummary).toBeUndefined();
        expect(text).not.toContain('registered');
        expect(text).toContain(
          `Ironwood, Chandler, Arizona, United States [RECRUITING] (${distance} mi from the nearest matched site)`,
        );
        // Coordinates are an input to the ranking, not an output: no site in
        // either channel carries them, so neither channel has a leaf the other lacks.
        for (const loc of candidate.protocolSection.contactsLocationsModule!.locations!)
          expect(loc).not.toHaveProperty('geoPoint');
        expect(text).not.toContain('47.60621');
      });

      it('keeps list order between candidates tied on distance', async () => {
        const { candidate } = await run(
          studyWith('NCT1', [
            site(
              'Fred Hutch',
              'Seattle',
              'Washington',
              'United States',
              'NOT_YET_RECRUITING',
              SEATTLE,
            ),
            site('Ironwood', 'Chandler', 'Arizona', 'United States', 'RECRUITING', CHANDLER),
            site(
              'Huntsman A',
              'Salt Lake City',
              'Utah',
              'United States',
              'RECRUITING',
              SALT_LAKE_CITY,
            ),
            site(
              'Huntsman B',
              'Salt Lake City',
              'Utah',
              'United States',
              'RECRUITING',
              SALT_LAKE_CITY,
            ),
          ]),
        );
        expect(facilities(candidate)).toEqual(['Fred Hutch', 'Huntsman A']);
      });

      it('measures from the nearest matched site, including matched sites past the cap', async () => {
        // Two closed matched sites far apart. The first listed — the only one the
        // cap shows — is nearest the Washington candidate; the second, past the
        // cap, is nearest the Oregon one, which is closer still. Measuring from
        // the first listed or only from the shown sites would pick Washington.
        const north = at(48.75, -122.48);
        const south = at(45.52, -122.68);
        const washington = at(48.42, -122.33);
        const oregon = at(45.44, -122.62);
        const { candidate, text } = await run(
          studyWith('NCT1', [
            site(
              'Seattle north',
              'Seattle',
              'Washington',
              'United States',
              'NOT_YET_RECRUITING',
              north,
            ),
            site(
              'Seattle south',
              'Seattle',
              'Washington',
              'United States',
              'NOT_YET_RECRUITING',
              south,
            ),
            site(
              'Washington open',
              'Mount Vernon',
              'Washington',
              'United States',
              'RECRUITING',
              washington,
            ),
            site('Oregon open', 'Milwaukie', 'Oregon', 'United States', 'RECRUITING', oregon),
          ]),
          { locationLimit: 1 },
        );
        expect(facilities(candidate)).toEqual(['Seattle north', 'Oregon open']);
        expect(admittedSite(candidate).distanceMi).toBe(6.2);
        expect(candidate.locationSummary).toMatchObject({
          matchedLocations: 2,
          locationsTruncated: true,
          nearestRecruitingSiteAdded: true,
        });
        expect(text).toContain('6.2 mi from the nearest matched site');
      });

      it('ranks only the candidates that publish coordinates', async () => {
        const { candidate } = await run(
          studyWith('NCT1', [
            site(
              'Fred Hutch',
              'Seattle',
              'Washington',
              'United States',
              'NOT_YET_RECRUITING',
              SEATTLE,
            ),
            site('Renton open', 'Renton', 'Washington'),
            site(
              'Huntsman',
              'Salt Lake City',
              'Utah',
              'United States',
              'RECRUITING',
              SALT_LAKE_CITY,
            ),
          ]),
        );
        expect(facilities(candidate)).toEqual(['Fred Hutch', 'Huntsman']);
        expect(admittedSite(candidate).distanceMi).toBe(699.8);
      });

      it('keeps the admitted site in the requested country while one there recruits', async () => {
        // Vancouver, BC is ~119 mi from Seattle and Duarte, CA ~957 mi; distance
        // alone would send a patient who named the United States to Canada.
        const { candidate } = await run(
          studyWith('NCT1', [
            site(
              'Fred Hutch',
              'Seattle',
              'Washington',
              'United States',
              'NOT_YET_RECRUITING',
              SEATTLE,
            ),
            site('BC Cancer', 'Vancouver', '', 'Canada', 'RECRUITING', at(49.24966, -123.11934)),
            site(
              'City of Hope',
              'Duarte',
              'California',
              'United States',
              'RECRUITING',
              at(34.13945, -117.97729),
            ),
          ]),
        );
        expect(facilities(candidate)).toEqual(['Fred Hutch', 'City of Hope']);
        expect(admittedSite(candidate).distanceMi).toBeGreaterThan(900);
      });

      it('crosses the border when no site in the requested country recruits', async () => {
        const { candidate } = await run(
          studyWith('NCT1', [
            site(
              'Fred Hutch',
              'Seattle',
              'Washington',
              'United States',
              'NOT_YET_RECRUITING',
              SEATTLE,
            ),
            site('Boston', 'Boston', 'Massachusetts', 'United States', 'NOT_YET_RECRUITING'),
            site('BC Cancer', 'Vancouver', '', 'Canada', 'RECRUITING', at(49.24966, -123.11934)),
          ]),
        );
        expect(facilities(candidate)).toEqual(['Fred Hutch', 'BC Cancer']);
        expect(admittedSite(candidate).distanceMi).toBeLessThan(150);
      });

      it('prefers a nearer out-of-state site over a farther in-state one', async () => {
        // Portland, OR: Vancouver, WA sits across the river; Salem, OR is ~44 mi out.
        const { candidate } = await run(
          studyWith('NCT1', [
            site(
              'OHSU',
              'Portland',
              'Oregon',
              'United States',
              'NOT_YET_RECRUITING',
              at(45.52345, -122.67621),
            ),
            site(
              'Salem clinic',
              'Salem',
              'Oregon',
              'United States',
              'RECRUITING',
              at(44.9429, -123.0351),
            ),
            site(
              'Vancouver clinic',
              'Vancouver',
              'Washington',
              'United States',
              'RECRUITING',
              at(45.63873, -122.66149),
            ),
          ]),
          { location: { country: 'United States', state: 'Oregon', city: 'Portland' } },
        );
        expect(facilities(candidate)).toEqual(['OHSU', 'Vancouver clinic']);
        expect(admittedSite(candidate).distanceMi).toBeLessThan(10);
      });

      it('falls back to match order with no distance when no matched site has coordinates', async () => {
        const { candidate, text } = await run(
          studyWith('NCT1', [
            site('Fred Hutch', 'Seattle', 'Washington', 'United States', 'NOT_YET_RECRUITING'),
            site('Ironwood', 'Chandler', 'Arizona', 'United States', 'RECRUITING', CHANDLER),
            site(
              'Huntsman',
              'Salt Lake City',
              'Utah',
              'United States',
              'RECRUITING',
              SALT_LAKE_CITY,
            ),
            site('Elsewhere', 'Boston', 'Massachusetts', 'United States', 'NOT_YET_RECRUITING'),
          ]),
        );
        expect(facilities(candidate)).toEqual(['Fred Hutch', 'Ironwood']);
        expect(admittedSite(candidate)).not.toHaveProperty('distanceMi');
        expect(candidate.locationSummary?.nearestRecruitingSiteAdded).toBe(true);
        expect(text).toContain(
          'none of them is recruiting, so one recruiting site from a wider area',
        );
        expect(text).not.toContain('nearest');
        expect(text).not.toContain(' mi ');
      });

      it('falls back to match order with no distance when no recruiting candidate has coordinates', async () => {
        const { candidate, text } = await run(
          studyWith('NCT1', [
            site(
              'Fred Hutch',
              'Seattle',
              'Washington',
              'United States',
              'NOT_YET_RECRUITING',
              SEATTLE,
            ),
            site('Ironwood', 'Chandler', 'Arizona'),
            site('Huntsman', 'Salt Lake City', 'Utah'),
            site('Elsewhere', 'Boston', 'Massachusetts', 'United States', 'NOT_YET_RECRUITING'),
          ]),
        );
        expect(facilities(candidate)).toEqual(['Fred Hutch', 'Ironwood']);
        expect(admittedSite(candidate)).not.toHaveProperty('distanceMi');
        expect(text).not.toContain('nearest');
      });

      it('still admits nothing when a matched site is recruiting, coordinates or not', async () => {
        const { candidate } = await run(
          studyWith('NCT1', [
            site('Fred Hutch', 'Seattle', 'Washington', 'United States', 'RECRUITING', SEATTLE),
            site(
              'Huntsman',
              'Salt Lake City',
              'Utah',
              'United States',
              'RECRUITING',
              SALT_LAKE_CITY,
            ),
          ]),
        );
        expect(facilities(candidate)).toEqual(['Fred Hutch']);
        expect(candidate.locationSummary?.nearestRecruitingSiteAdded).toBeUndefined();
      });
    });

    // The query strips `"` from each location part, so a quoted part finds the
    // same studies as the bare one. Sites must be scored against that same
    // stripped value, or the quoted call bounds every study to a coarser tier.
    describe('quoted location parts (#155)', () => {
      const SEATTLE = { lat: 47.60621, lon: -122.33207 };
      const cases = [
        {
          name: 'city',
          bare: { country: 'United States', state: 'Washington', city: 'Seattle' },
          quoted: { country: 'United States', state: 'Washington', city: '"Seattle"' },
          sites: () => [
            site('Seattle A', 'Seattle', 'Washington'),
            site('Spokane', 'Spokane', 'Washington'),
            site('Boston', 'Boston', 'Massachusetts'),
          ],
          expected: ['Seattle A'],
        },
        {
          name: 'state',
          bare: { country: 'United States', state: 'Washington', city: 'Seattle' },
          quoted: { country: 'United States', state: '"Washington"', city: 'Seattle' },
          sites: () => [
            site('Spokane', 'Spokane', 'Washington'),
            site('Boston', 'Boston', 'Massachusetts'),
          ],
          expected: ['Spokane'],
        },
        {
          name: 'country',
          bare: { country: 'United States' },
          quoted: { country: '"United States"' },
          sites: () => [
            site('Boston', 'Boston', 'Massachusetts'),
            site('Toronto', 'Toronto', 'Ontario', 'Canada'),
          ],
          expected: ['Boston'],
        },
        {
          // The recruiting-site fallback keeps candidates in the requested
          // country first; a quoted country must not send the patient to Canada.
          name: 'country, at the recruiting-site fallback',
          bare: { country: 'United States', state: 'Washington', city: 'Seattle' },
          quoted: { country: '"United States"', state: 'Washington', city: 'Seattle' },
          sites: () => [
            site(
              'Fred Hutch',
              'Seattle',
              'Washington',
              'United States',
              'NOT_YET_RECRUITING',
              SEATTLE,
            ),
            site('BC Cancer', 'Vancouver', '', 'Canada', 'RECRUITING', {
              lat: 49.24966,
              lon: -123.11934,
            }),
            site('City of Hope', 'Duarte', 'California', 'United States', 'RECRUITING', {
              lat: 34.13945,
              lon: -117.97729,
            }),
          ],
          expected: ['Fred Hutch', 'City of Hope'],
        },
      ];

      it.each(cases)(
        'a quoted $name returns the same per-study locations as the bare one',
        async ({ bare, quoted, sites, expected }) => {
          const bareCandidate = await runOne(studyWith('NCT1', sites()), { location: bare });
          const quotedCandidate = await runOne(studyWith('NCT1', sites()), { location: quoted });

          expect(facilities(bareCandidate)).toEqual(expected);
          expect(quotedCandidate.protocolSection.contactsLocationsModule?.locations).toEqual(
            bareCandidate.protocolSection.contactsLocationsModule?.locations,
          );
          expect(quotedCandidate.locationSummary).toEqual(bareCandidate.locationSummary);
        },
      );

      it('sends the identical upstream location for the quoted and bare forms', async () => {
        await runOne(studyWith('NCT1', []), {
          location: { country: '"United States"', state: '"Washington"', city: '"Seattle"' },
        });
        expect(mockService.searchStudies).toHaveBeenCalledWith(
          expect.objectContaining({
            queryLocn: BASE_LOCATION_QUERY,
          }),
          expect.anything(),
        );
      });
    });

    // A study qualifies on its whole site list, so a city named in the request
    // can sit in another country (London, UK for a London, Canada request).
    // City and state points go only to sites in the requested country, so a
    // foreign namesake never leads the matched tier (#159).
    describe('country gate on city and state credit (#159)', () => {
      it('bounds a London + Canada request to the Canadian site, not London, UK', async () => {
        const candidate = await runOne(
          studyWith('NCT06898450', [
            site('Guy’s Hospital', 'London', '', 'United Kingdom'),
            site('Princess Margaret', 'Toronto', 'Ontario', 'Canada'),
          ]),
          { location: { city: 'London', country: 'Canada' } },
        );
        expect(facilities(candidate)).toEqual(['Princess Margaret']);
        expect(candidate.locationSummary).toMatchObject({
          totalLocations: 2,
          matchedLocations: 1,
        });
      });

      it('ranks an in-country city site first and keeps it alone in the tier', async () => {
        const candidate = await runOne(
          studyWith('NCT1', [
            site('St Thomas', 'London', '', 'United Kingdom'),
            site('Victoria Hospital', 'London', 'Ontario', 'Canada'),
            site('Princess Margaret', 'Toronto', 'Ontario', 'Canada'),
          ]),
          { location: { city: 'London', country: 'Canada' } },
        );
        expect(facilities(candidate)).toEqual(['Victoria Hospital']);
      });

      it('gives no state credit to a site in another country', async () => {
        // Victoria is a state in Australia; the request names Canada.
        const candidate = await runOne(
          studyWith('NCT1', [
            site('Peter Mac', 'Melbourne', 'Victoria', 'Australia'),
            site('Princess Margaret', 'Toronto', 'Ontario', 'Canada'),
          ]),
          { location: { state: 'Victoria', country: 'Canada' } },
        );
        expect(facilities(candidate)).toEqual(['Princess Margaret']);
      });

      it('keeps a Seoul, South Korea site in the city tier for a Seoul + Korea request', async () => {
        // The registry spells the country "South Korea"; every word of the
        // requested country appears in it, so the gate applies and the Korean
        // city sites earn credit while the out-of-country namesake does not. A
        // gate that missed "South Korea" would leave the study ungated, and the
        // namesake would join the tier.
        const candidate = await runOne(
          studyWith('NCT1', [
            site('Asan', 'Seoul', '', 'South Korea'),
            site('Pusan National', 'Busan', '', 'South Korea'),
            site('Namesake', 'Seoul', '', 'Japan'),
            site('Samsung', 'Seoul', '', 'South Korea'),
          ]),
          { location: { city: 'Seoul', country: 'Korea' } },
        );
        expect(facilities(candidate)).toEqual(['Asan', 'Samsung']);
        expect(candidate.locationSummary).toMatchObject({ totalLocations: 4, matchedLocations: 2 });
      });

      it('compares country words case-insensitively and ignores punctuation', async () => {
        // `KOREA` must pass the gate on `Korea, Republic of` for the namesake to
        // be dropped; a case- or comma-sensitive gate passes no site, and the
        // ungated study keeps both Seoul sites.
        const candidate = await runOne(
          studyWith('NCT1', [
            site('Asan', 'Seoul', '', 'Korea, Republic of'),
            site('Pusan National', 'Busan', '', 'Korea, Republic of'),
            site('Namesake', 'Seoul', '', 'Japan'),
          ]),
          { location: { city: 'seoul', country: 'KOREA' } },
        );
        expect(facilities(candidate)).toEqual(['Asan']);
      });

      it('gives no city credit when the site publishes no country', async () => {
        const candidate = await runOne(
          studyWith('NCT1', [
            { facility: 'No country', city: 'London', status: 'RECRUITING' },
            site('Princess Margaret', 'Toronto', 'Ontario', 'Canada'),
          ]),
          { location: { city: 'London', country: 'Canada' } },
        );
        expect(facilities(candidate)).toEqual(['Princess Margaret']);
      });

      // A study can match a country spelled differently from the registry
      // through a synonym upstream resolves and the synonym table does not carry
      // (CZ for Czechia). With no site passing the gate, the gate would score
      // every site 0 and keep the whole list; the study is scored ungated
      // instead, so the city still bounds it.
      describe('a requested country no site of the study spells the same way', () => {
        const pragueStudy = () =>
          studyWith('NCT06607458', [
            site('City of Hope', 'Duarte', 'California', 'United States'),
            site('Saint John’s', 'Santa Monica', 'California', 'United States'),
            site('Motol', 'Prague', '', 'Czechia'),
            site('Masaryk', 'Brno', '', 'Czechia'),
            site('Bulovka', 'Prague', '', 'Czechia', 'NOT_YET_RECRUITING'),
          ]);

        it('bounds a Prague + CZ request to the Prague sites', async () => {
          const candidate = await runOne(pragueStudy(), {
            location: { city: 'Prague', country: 'CZ' },
          });
          expect(facilities(candidate)).toEqual(['Motol', 'Bulovka']);
          expect(candidate.locationSummary).toMatchObject({
            totalLocations: 5,
            matchedLocations: 2,
            locationsTruncated: false,
          });
        });

        it('renders the same bounded sites on content[]', async () => {
          mockService.searchStudies.mockResolvedValue({ studies: [pragueStudy()], totalCount: 1 });
          const result = await runToolContract(findEligible, {
            ...baseInput,
            location: { city: 'Prague', country: 'CZ' },
          });
          const text = (result.content as { text: string }[]).map((b) => b.text).join('\n');
          expect(text).toContain('Motol, Prague, Czechia');
          expect(text).not.toContain('Duarte');
          expect(text).not.toContain('Santa Monica');
        });

        it('still gates a study that has a site passing it', async () => {
          // One Canadian site is enough to apply the gate, so the London, UK
          // namesake earns no city credit.
          const candidate = await runOne(
            studyWith('NCT1', [
              site('Guy’s Hospital', 'London', '', 'United Kingdom'),
              site('Bulovka', 'Prague', '', 'Czechia'),
              site('Princess Margaret', 'Toronto', 'Ontario', 'Canada'),
            ]),
            { location: { city: 'London', country: 'Canada' } },
          );
          expect(facilities(candidate)).toEqual(['Princess Margaret']);
        });
      });

      it('does not count a partial country-word match ("United Kingdom" vs "United States")', async () => {
        // "United" alone is not the requested country.
        const candidate = await runOne(
          studyWith('NCT1', [
            site('Guy’s Hospital', 'London', '', 'United Kingdom'),
            site('Boston', 'Boston', 'Massachusetts', 'United States'),
          ]),
          { location: { city: 'London', country: 'United States' } },
        );
        expect(facilities(candidate)).toEqual(['Boston']);
      });

      it('renders the bounded in-country site on content[] too', async () => {
        const study = studyWith('NCT06898450', [
          site('Guy’s Hospital', 'London', '', 'United Kingdom'),
          site('Princess Margaret', 'Toronto', 'Ontario', 'Canada'),
        ]);
        mockService.searchStudies.mockResolvedValue({ studies: [study], totalCount: 1 });
        const result = await runToolContract(findEligible, {
          ...baseInput,
          location: { city: 'London', country: 'Canada' },
        });
        const text = (result.content as { text: string }[]).map((b) => b.text).join('\n');
        expect(text).toContain('Princess Margaret, Toronto, Ontario, Canada');
        expect(text).not.toContain('Guy’s Hospital');
      });

      it('splits a country into distinct folded words on non-letter, non-digit runs', () => {
        expect(placeWords('Korea, Republic of')).toEqual(new Set(['korea', 'republic', 'of']));
        expect(placeWords("  Côte d'Ivoire ")).toEqual(new Set(['cote', 'divoire']));
        expect(placeWords('Korea Korea')).toEqual(new Set(['korea']));
        expect(placeWords('--')).toEqual(new Set());
      });

      // Upstream folds case, diacritics, the letters that do not decompose,
      // and periods and apostrophes inside a name; the site ranking folds the
      // same way, so it agrees with the match (#166).
      it.each([
        ['Montréal', ['montreal']],
        ['QUÉBEC', ['quebec']],
        ['Wrocław', ['wroclaw']],
        ['Gießen', ['giessen']],
        ['Næstved', ['naestved']],
        ['Tromsø', ['tromso']],
        ['Diyarbakır', ['diyarbakir']],
        ['İstanbul', ['istanbul']],
        ['ŁÓDŹ', ['lodz']],
        ['Đà Nẵng', ['da', 'nang']],
        ['Hafnarfjörður', ['hafnarfjordur']],
        ['Washington D.C.', ['washington', 'dc']],
        ['St. Louis', ['st', 'louis']],
        ['‘Aiea', ['aiea']],
        ['Côte d’Ivoire', ['cote', 'divoire']],
        ['Hradec Králové', ['hradec', 'kralove']],
        ['ʼ.’', []],
      ])('folds %j to its plain words', (name, words) => {
        expect(placeWords(name)).toEqual(new Set(words));
      });

      describe('the requested-country split stays linear on caller-sized text', {
        timeout: 0,
      }, () => {
        it.each([
          ...LINE_BREAK_SHAPES,
          ['separators throughout', (n: number) => ', '.repeat(n / 2)],
          ['one long word', (n: number) => 'k'.repeat(n)],
          [
            'distinct words',
            (n: number) => Array.from({ length: n / 8 }, (_, i) => `w${i}`).join(' '),
          ],
          ['accented letters throughout', (n: number) => 'é'.repeat(n)],
          ['one letter under a long run of combining marks', (n: number) => `a${'́'.repeat(n - 1)}`],
          ['periods and apostrophes throughout', (n: number) => ".'’‘ʼ".repeat(n / 5)],
          ['letters folded by mapping throughout', (n: number) => 'ßæøłı'.repeat(n / 5)],
        ] as const)('%s', (_name, shape) => {
          expectLinearGrowth(placeWords, shape);
        });
      });
    });

    // The registry mixes spellings — Montreal and Quebec, St Louis, Washington
    // D.C., but São Paulo, and Québec for Quebec City — and upstream folds them,
    // so a study is found whichever way the caller writes the place. The site
    // ranking compares the same folded words, so the city sites lead (#166).
    describe('folded place-name spellings (#166)', () => {
      it.each([
        {
          name: 'Montréal / Québec against Montreal / Quebec',
          location: { city: 'Montréal', state: 'Québec', country: 'Canada' },
          sites: () => [
            site('Barrie', 'Barrie', 'Ontario', 'Canada'),
            site('MUHC', 'Montreal', 'Quebec', 'Canada'),
            site('Kitchener', 'Kitchener', 'Ontario', 'Canada'),
            site('CHUM', 'Montreal', 'Quebec', 'Canada'),
          ],
          expected: ['MUHC', 'CHUM'],
        },
        {
          name: 'St. Louis against St Louis',
          location: { city: 'St. Louis', state: 'Missouri', country: 'United States' },
          sites: () => [
            site('Ballwin', 'Ballwin', 'Missouri'),
            site('Siteman', 'St Louis', 'Missouri'),
            site('Cape Girardeau', 'Cape Girardeau', 'Missouri'),
            site('SLU', 'St Louis', 'Missouri'),
          ],
          expected: ['Siteman', 'SLU'],
        },
        {
          name: 'Sao Paulo against São Paulo',
          location: { city: 'Sao Paulo', country: 'Brazil' },
          sites: () => [
            site('Belém', 'Belém', 'Pará', 'Brazil'),
            site('ICESP', 'São Paulo', 'São Paulo', 'Brazil'),
            site('Fortaleza', 'Fortaleza', 'Ceará', 'Brazil'),
          ],
          expected: ['ICESP'],
        },
        {
          name: 'Washington DC against Washington D.C.',
          location: { city: 'Washington DC', country: 'United States' },
          sites: () => [
            site('Bethesda', 'Bethesda', 'Maryland'),
            site('Georgetown', 'Washington D.C.', 'District of Columbia'),
          ],
          expected: ['Georgetown'],
        },
        {
          name: 'Wroclaw against Wrocław',
          location: { city: 'Wroclaw', country: 'Poland' },
          sites: () => [
            site('Warsaw', 'Warsaw', 'Masovian', 'Poland'),
            site('Wrocław Medical', 'Wrocław', 'Lower Silesian', 'Poland'),
          ],
          expected: ['Wrocław Medical'],
        },
        {
          name: 'Quebec against the city filed Québec',
          location: { city: 'Quebec', state: 'Quebec', country: 'Canada' },
          sites: () => [
            site('CHUM', 'Montreal', 'Quebec', 'Canada'),
            site('CHU de Québec', 'Québec', 'Quebec', 'Canada'),
          ],
          expected: ['CHU de Québec'],
        },
        {
          name: "New York against the city's boroughs (#275)",
          location: { city: 'New York', state: 'NY', country: 'United States' },
          sites: () => [
            site('Roswell Park', 'Buffalo', 'New York'),
            site('Montefiore', 'The Bronx', 'New York'),
            site('Mount Sinai', 'New York', 'New York'),
            site('Queens Hospital', 'Jamaica', 'New York'),
          ],
          expected: ['Montefiore', 'Mount Sinai', 'Queens Hospital'],
        },
        {
          name: 'New York with no state against its boroughs, not their namesakes (#275)',
          location: { city: 'New York', country: 'United States' },
          sites: () => [
            site('Elmhurst Hospital', 'Elmhurst', 'Illinois'),
            site('Montefiore', 'The Bronx', 'New York'),
            site('Site With No State', 'New York', ''),
            site('Manhattan Clinic', 'Manhattan', 'Kansas'),
          ],
          expected: ['Montefiore', 'Site With No State'],
        },
        {
          name: 'New York with a state against a site that files none, not a namesake (#275)',
          location: { city: 'New York', state: 'NY', country: 'United States' },
          sites: () => [
            site('Elmhurst Hospital', 'Elmhurst', 'Illinois'),
            site('Site With No State', 'New York', ''),
          ],
          expected: ['Site With No State'],
        },
        {
          name: 'San Juan, Puerto Rico, United States against the territory (#276)',
          location: { city: 'San Juan', state: 'Puerto Rico', country: 'United States' },
          sites: () => [
            site('Miami', 'Miami', 'Florida'),
            site('Ponce', 'Ponce', '', 'Puerto Rico'),
            site('San Juan', 'San Juan', '', 'Puerto Rico'),
          ],
          expected: ['San Juan'],
        },
        {
          name: 'Saint-Denis, Réunion, France under either country, not the one by Paris (#276)',
          location: { city: 'Saint-Denis', state: 'Réunion', country: 'France' },
          sites: () => [
            site('Hôpital Delafontaine', 'Saint-Denis', '', 'France'),
            site('CHU de La Réunion', 'Saint-Denis', '', 'France'),
            site('CHU Félix Guyon', 'Saint-Denis', '', 'Reunion'),
            site('CHU Sud', 'Saint-Pierre', '', 'Reunion'),
          ],
          expected: ['CHU de La Réunion', 'CHU Félix Guyon'],
        },
        {
          name: 'Fort-de-France under France with no mention of Martinique (#276)',
          location: { state: 'Martinique', country: 'France' },
          sites: () => [
            site('Hôpital Cochin', 'Paris', '', 'France'),
            site('CHU Pierre Zobda-Quitman', 'Fort de France', '', 'France'),
          ],
          expected: ['CHU Pierre Zobda-Quitman'],
        },
        {
          name: 'the state Hong Kong, China under either country, not Beijing (#276)',
          location: { state: 'Hong Kong', country: 'China' },
          sites: () => [
            site('Peking Union', 'Beijing', '', 'China'),
            site('Queen Mary', 'Hong Kong', '', 'China'),
            site('Prince of Wales', 'Shatin', '', 'Hong Kong'),
            site('Tuen Mun Hospital', 'Tuen Mun', 'Hong Kong', 'China'),
          ],
          expected: ['Queen Mary', 'Prince of Wales', 'Tuen Mun Hospital'],
        },
        {
          name: 'the country Hong Kong under either country (#276)',
          location: { country: 'Hong Kong' },
          sites: () => [
            site('Peking Union', 'Beijing', '', 'China'),
            site('Queen Mary', 'Hong Kong', '', 'China'),
            site('Prince of Wales', 'Shatin', '', 'Hong Kong'),
          ],
          expected: ['Queen Mary', 'Prince of Wales'],
        },
        {
          name: 'Hong Kong, China with no site in the city itself, before Beijing (#276)',
          location: { city: 'Hong Kong', country: 'China' },
          sites: () => [
            site('Peking Union', 'Beijing', '', 'China'),
            site('Prince of Wales', 'Shatin', '', 'Hong Kong'),
          ],
          expected: ['Prince of Wales'],
        },
      ])('ranks the city sites first for $name', async ({ location, sites, expected }) => {
        const candidate = await runOne(studyWith('NCT1', sites()), { location });
        expect(facilities(candidate)).toEqual(expected);
        expect(candidate.locationSummary).toMatchObject({ matchedLocations: expected.length });
      });

      it('renders the folded-spelling city sites on content[] too', async () => {
        const study = studyWith('NCT05879926', [
          site('Barrie', 'Barrie', 'Ontario', 'Canada'),
          site('MUHC', 'Montreal', 'Quebec', 'Canada'),
        ]);
        mockService.searchStudies.mockResolvedValue({ studies: [study], totalCount: 1 });
        const result = await runToolContract(findEligible, {
          ...baseInput,
          location: { city: 'Montréal', state: 'Québec', country: 'Canada' },
        });
        const text = (result.content as { text: string }[]).map((b) => b.text).join('\n');
        expect(text).toContain('MUHC, Montreal, Quebec, Canada');
        expect(text).not.toContain('Barrie');
        const sc = result.structuredContent as { studies: CandidateStudy[] };
        expect(facilities(sc.studies[0]!)).toEqual(['MUHC']);
      });

      it('ranks exact spellings as before', async () => {
        const candidate = await runOne(
          studyWith('NCT1', [
            site('Barrie', 'Barrie', 'Ontario', 'Canada'),
            site('MUHC', 'Montreal', 'Quebec', 'Canada'),
          ]),
          { location: { city: 'Montreal', state: 'Quebec', country: 'Canada' } },
        );
        expect(facilities(candidate)).toEqual(['MUHC']);
      });

      it('never matches a name that folds to no words, on either side', async () => {
        // `.` and `-` fold to nothing, as does a blank site city; were an empty
        // fold to match, the two cityless sites would take the city tier.
        const candidate = await runOne(
          studyWith('NCT1', [
            site('Blank city', '', 'Ontario', 'Canada'),
            site('Princess Margaret', 'Toronto', 'Ontario', 'Canada'),
            site('Dash city', '-', 'Ontario', 'Canada'),
          ]),
          { location: { city: '.', country: 'Canada' } },
        );
        expect(facilities(candidate)).toEqual(['Blank city', 'Princess Margaret', 'Dash city']);
        expect(candidate.locationSummary).toBeUndefined();
      });

      it('passes the country gate for México on sites filed Mexico', async () => {
        // Guadalajara is also a Spanish city; with the gate applied, the
        // Spanish namesake earns no city credit.
        const candidate = await runOne(
          studyWith('NCT1', [
            site('Namesake', 'Guadalajara', 'Castilla-La Mancha', 'Spain'),
            site('Hospital Civil', 'Guadalajara', 'Jalisco', 'Mexico'),
          ]),
          { location: { city: 'Guadalajara', country: 'México' } },
        );
        expect(facilities(candidate)).toEqual(['Hospital Civil']);
      });

      it('gives the country point to every site whose country carries the requested words', async () => {
        // `Korea` passes the gate on `South Korea`; the country tier is the
        // Korean sites, not every site the study registers.
        const candidate = await runOne(
          studyWith('NCT1', [
            site('Asan', 'Seoul', '', 'South Korea'),
            site('Tokyo', 'Tokyo', '', 'Japan'),
            site('Pusan National', 'Busan', '', 'South Korea'),
          ]),
          { location: { country: 'Korea' } },
        );
        expect(facilities(candidate)).toEqual(['Asan', 'Pusan National']);
        expect(candidate.locationSummary).toMatchObject({ totalLocations: 3, matchedLocations: 2 });
      });

      describe('the added recruiting site stays in the requested country', () => {
        const at = (lat: number, lon: number) => ({ lat, lon });

        it('takes it from South Korea for a Korea request, over a nearer site in China', async () => {
          // Dandong is ~362 km from Seoul, Jeju ~454 km.
          const candidate = await runOne(
            studyWith('NCT1', [
              site('Asan', 'Seoul', '', 'South Korea', 'NOT_YET_RECRUITING', at(37.5665, 126.978)),
              site('Dandong', 'Dandong', 'Liaoning', 'China', 'RECRUITING', at(40.1292, 124.3947)),
              site('Jeju National', 'Jeju', '', 'South Korea', 'RECRUITING', at(33.4996, 126.5312)),
            ]),
            { location: { city: 'Seoul', country: 'Korea' } },
          );
          expect(facilities(candidate)).toEqual(['Asan', 'Jeju National']);
          expect(candidate.locationSummary).toMatchObject({ nearestRecruitingSiteAdded: true });
        });

        it('takes it from Mexico for a México request, over a nearer site across the border', async () => {
          // San Diego is ~25 km from Tijuana, Mexico City ~2,300 km.
          const candidate = await runOne(
            studyWith('NCT1', [
              site(
                'Tijuana',
                'Tijuana',
                'Baja California',
                'Mexico',
                'NOT_YET_RECRUITING',
                at(32.5149, -117.0382),
              ),
              site(
                'UCSD',
                'San Diego',
                'California',
                'United States',
                'RECRUITING',
                at(32.7157, -117.1611),
              ),
              site(
                'INCan',
                'Mexico City',
                'Ciudad de México',
                'Mexico',
                'RECRUITING',
                at(19.4326, -99.1332),
              ),
            ]),
            { location: { city: 'Tijuana', country: 'México' } },
          );
          expect(facilities(candidate)).toEqual(['Tijuana', 'INCan']);
        });
      });
    });

    // ClinicalTrials.gov resolves country synonyms (USA, UK) and, bound to the
    // United States, state abbreviations (WA), so a study is found whichever
    // spelling the caller writes. The ranking compares each as the registry
    // spelling it resolves to, so its sites rank as that spelling's do, while
    // the query and its echo keep the caller's spelling (#172). The rows
    // themselves are tabled in the place-names suite; these prove the wiring.
    describe('synonyms upstream resolves (#172)', () => {
      /** NCT07864168's shape: the Washington sites file after a dozen others. */
      const washingtonStudy = () =>
        studyWith('NCT07864168', [
          site('Chula Vista', 'Chula Vista', 'California'),
          site('Santa Barbara', 'Santa Barbara', 'California'),
          site('Walnut Creek', 'Walnut Creek', 'California'),
          site('Aurora A', 'Aurora', 'Colorado'),
          site('Aurora B', 'Aurora', 'Colorado'),
          site('Atlanta', 'Atlanta', 'Georgia'),
          site('Idaho Falls', 'Idaho Falls', 'Idaho'),
          site('Austin', 'Austin', 'Texas'),
          site('San Antonio', 'San Antonio', 'Texas'),
          site('Charlottesville', 'Charlottesville', 'Virginia'),
          site('Portland', 'Portland', 'Oregon'),
          site('Boise', 'Boise', 'Idaho'),
          site('Renton', 'Renton', 'Washington'),
          site('Seattle', 'Seattle', 'Washington'),
        ]);

      it('ranks a WA request as Washington: the Washington sites, not the first ten', async () => {
        const abbreviated = await runOne(washingtonStudy(), {
          location: { state: 'WA', country: 'United States' },
        });
        const spelled = await runOne(washingtonStudy(), {
          location: { state: 'Washington', country: 'United States' },
        });
        expect(facilities(abbreviated)).toEqual(['Renton', 'Seattle']);
        expect(abbreviated.locationSummary).toEqual({
          totalLocations: 14,
          matchedLocations: 2,
          locationsTruncated: false,
          retrieveFullStudyWith: 'clinicaltrials_get_study_record',
        });
        expect(abbreviated).toEqual(spelled);
      });

      // The Perth site files state Washington, country Australia, as some
      // registry records do: the gate keeps it out of a United States tier.
      it.each([
        { state: 'WA', country: 'USA' },
        { state: 'wa', country: 'United States' },
      ])('ranks $state + $country as Washington + United States', async (location) => {
        const study = () =>
          studyWith('NCT1', [
            site('Perth', 'Perth', 'Washington', 'Australia'),
            site('Portland', 'Portland', 'Oregon'),
            site('Renton', 'Renton', 'Washington'),
          ]);
        const synonym = await runOne(study(), { location });
        const registry = await runOne(study(), {
          location: { state: 'Washington', country: 'United States' },
        });
        expect(facilities(synonym)).toEqual(['Renton']);
        expect(synonym.locationSummary).toMatchObject({ totalLocations: 3, matchedLocations: 1 });
        expect(synonym).toEqual(registry);
      });

      it('ranks a USA request as United States: the US site, not the Australian one', async () => {
        const study = () =>
          studyWith('NCT07873450', [
            site('Minneapolis', 'Minneapolis', 'Minnesota'),
            site('Nedlands', 'Nedlands', 'Western Australia', 'Australia'),
          ]);
        const synonym = await runOne(study(), { location: { country: 'USA' } });
        const registry = await runOne(study(), { location: { country: 'United States' } });
        expect(facilities(synonym)).toEqual(['Minneapolis']);
        expect(synonym.locationSummary).toMatchObject({ totalLocations: 2, matchedLocations: 1 });
        expect(synonym).toEqual(registry);
      });

      it.each([
        ['The United States', 'United States', 'Dubai', 'United Arab Emirates'],
        ['U.S.', 'United States', 'Dubai', 'United Arab Emirates'],
        ['UAE', 'United Arab Emirates', 'Minneapolis', 'United States'],
      ])(
        'ranks a request for %s as %s: its own site, not the other (#264)',
        async (country, registry, elsewhere, otherCountry) => {
          const study = () =>
            studyWith('NCT1', [
              site('Elsewhere', elsewhere, '', otherCountry),
              site('Requested', 'Somewhere', '', registry),
            ]);
          const candidate = await runOne(study(), { location: { country } });
          expect(facilities(candidate)).toEqual(['Requested']);
          expect(candidate.locationSummary).toMatchObject({
            totalLocations: 2,
            matchedLocations: 1,
          });
          expect(candidate).toEqual(await runOne(study(), { location: { country: registry } }));
        },
      );

      it('reads WA as Washington when the country is the United States by another name (#264)', async () => {
        const candidate = await runOne(washingtonStudy(), {
          location: { state: 'WA', country: 'the U.S.' },
        });
        expect(facilities(candidate)).toEqual(['Renton', 'Seattle']);
      });

      it.each(['UK', 'u.k.'])(
        'gates a London + %s request: London, Ontario earns no city credit',
        async (country) => {
          const candidate = await runOne(
            studyWith('NCT1', [
              site('Victoria Hospital', 'London', 'Ontario', 'Canada'),
              site('St Thomas', 'London', '', 'United Kingdom'),
              site('Christie', 'Manchester', '', 'United Kingdom'),
            ]),
            { location: { city: 'London', country } },
          );
          expect(facilities(candidate)).toEqual(['St Thomas']);
          expect(candidate.locationSummary).toMatchObject({
            totalLocations: 3,
            matchedLocations: 1,
          });
        },
      );

      it('gives a WA + Australia request no credit from the US state rows', async () => {
        // Read as Washington, WA would put the Perth site filed state
        // Washington alone in the tier.
        const candidate = await runOne(
          studyWith('NCT1', [
            site('Fiona Stanley', 'Perth', 'Western Australia', 'Australia'),
            site('Perth Washington', 'Perth', 'Washington', 'Australia'),
            site('Seattle', 'Seattle', 'Washington'),
          ]),
          { location: { state: 'WA', country: 'Australia' } },
        );
        expect(facilities(candidate)).toEqual(['Fiona Stanley', 'Perth Washington']);
        expect(candidate.locationSummary).toMatchObject({ totalLocations: 3, matchedLocations: 2 });
      });

      it('renders the synonym-ranked sites on content[] too', async () => {
        mockService.searchStudies.mockResolvedValue({
          studies: [washingtonStudy()],
          totalCount: 1,
        });
        const result = await runToolContract(findEligible, {
          ...baseInput,
          location: { state: 'WA', country: 'USA' },
        });
        const text = (result.content as { text: string }[]).map((b) => b.text).join('\n');
        expect(text).toContain(
          '  Sites: showing 2 of 14 registered (2 match the requested location). Full site list: clinicaltrials_get_study_record with NCT07864168.',
        );
        expect(text).toContain(
          '  Locations:\n    - Renton, Renton, Washington, United States [RECRUITING]\n    - Seattle, Seattle, Washington, United States [RECRUITING]\n',
        );
        expect(text).not.toContain('Chula Vista');
        const sc = result.structuredContent as { studies: CandidateStudy[] };
        expect(facilities(sc.studies[0]!)).toEqual(['Renton', 'Seattle']);
      });

      it('sends and echoes the caller spelling upstream, unchanged', async () => {
        mockService.searchStudies.mockResolvedValue({
          studies: [washingtonStudy()],
          totalCount: 1,
        });
        const ctx = createMockContext({ errors: findEligible.errors });
        await findEligible.handler(
          findEligible.input!.parse({
            ...baseInput,
            location: { city: 'Seattle', state: 'WA', country: 'USA' },
          }),
          ctx,
        );
        const expected =
          'SEARCH[Location](Seattle AND (AREA[LocationState]"WA" OR AREA[LocationState]MISSING) AND AREA[LocationCountry]"USA")';
        expect(mockService.searchStudies).toHaveBeenCalledWith(
          expect.objectContaining({ queryLocn: expected }),
          expect.anything(),
        );
        expect((getEnrichment(ctx).searchCriteria as { location: string }).location).toBe(expected);
      });
    });

    // A radius around the patient in place of city and state, with
    // clinicaltrials_get_study_record nearLocation's names, units, and bounds.
    describe('location.near — distance from the patient (#205)', () => {
      /** Miles in one degree of latitude on the sphere the distances are measured on. */
      const MI_PER_DEG_LAT = (3958.7613 * Math.PI) / 180;
      const SEATTLE = { lat: 47.6062, lon: -122.3321 };
      /** A point due north of SEATTLE, exactly `miles` away along the meridian. */
      const northMi = (miles: number) => ({
        lat: SEATTLE.lat + miles / MI_PER_DEG_LAT,
        lon: SEATTLE.lon,
      });
      const US = 'United States';
      const at = (facility: string, miles: number, status = 'RECRUITING', country = US) =>
        site(facility, `${facility} City`, 'Washington', country, status, northMi(miles));
      const nearInput = (
        near: Record<string, unknown> = {},
        extra: Record<string, unknown> = {},
      ) => ({
        ...baseInput,
        location: { country: US, near: { ...SEATTLE, radiusMi: 15, ...near } },
        ...extra,
      });
      const GEO_15 = 'distance(47.6062,-122.3321,15mi)';
      const COUNTRY_QUERY = 'SEARCH[Location](AREA[LocationCountry]"United States")';
      const LOCATION_CONFLICT_HINT =
        'Drop location.city and location.state and keep location.near with location.country to match sites by distance from the patient, or drop location.near to match by city and state.';

      type Site = Record<string, unknown> & { distanceMi?: number; facility?: string };
      const sitesOf = (candidate: CandidateStudy) =>
        (candidate.protocolSection.contactsLocationsModule?.locations ?? []) as Site[];
      const byDistance = (candidate: CandidateStudy) =>
        sitesOf(candidate).map((l) => [l.facility, l.distanceMi]);
      const textOf = (result: Awaited<ReturnType<typeof runToolContract>>) =>
        (result.content as { text: string }[]).map((b) => b.text).join('\n');
      /** Both surfaces of one call answering `studies`. */
      const surfaces = async (
        studies: unknown[],
        input: z.input<typeof findEligible.input> = nearInput(),
      ) => {
        mockService.searchStudies.mockResolvedValue({ studies, totalCount: studies.length });
        const result = await runToolContract(findEligible, input);
        expect(result.isError).toBeFalsy();
        const sc = result.structuredContent as {
          near?: unknown;
          searchCriteria: Record<string, unknown>;
          studies: CandidateStudy[];
        };
        return { sc, text: textOf(result) };
      };

      describe('input', () => {
        const parse = (near: Record<string, unknown>) =>
          findEligible.input!.parse({ ...baseInput, location: { country: US, near } }).location
            .near;

        it('defaults radiusMi to 50, allows decimals, and sets no maximum', () => {
          expect(parse({ lat: 47.6, lon: -122.3 })).toEqual({
            lat: 47.6,
            lon: -122.3,
            radiusMi: 50,
          });
          for (const radiusMi of [1, 1.5, 25, 1_000_000])
            expect(parse({ ...SEATTLE, radiusMi })?.radiusMi).toBe(radiusMi);
          for (const corner of [
            { lat: 90, lon: 180 },
            { lat: -90, lon: -180 },
          ])
            expect(parse(corner)).toEqual({ ...corner, radiusMi: 50 });
        });

        it.each([
          { problem: 'lat 91', near: { lat: 91, lon: 0 } },
          { problem: 'lat -90.5', near: { lat: -90.5, lon: 0 } },
          { problem: 'lon 181', near: { lat: 0, lon: 181 } },
          { problem: 'radiusMi 0', near: { ...SEATTLE, radiusMi: 0 } },
          { problem: 'radiusMi 0.5', near: { ...SEATTLE, radiusMi: 0.5 } },
          { problem: 'no lon', near: { lat: 47.6 } },
          { problem: 'an unknown key', near: { ...SEATTLE, radius: 15 } },
        ])('rejects $problem before any request, never clamping it', async ({ near }) => {
          // Deliberately schema-invalid, so it cannot carry the input type.
          const result = await runToolContract(findEligible, {
            ...baseInput,
            location: { country: US, near },
          } as never);
          expect(result.isError).toBe(true);
          expect((result.structuredContent as { error: { code: number } }).error.code).toBe(
            JsonRpcErrorCode.InvalidParams,
          );
          expect(mockService.searchStudies).not.toHaveBeenCalled();
          expect(mockService.countStudies).not.toHaveBeenCalled();
        });
      });

      describe('location_conflict', () => {
        it.each([
          { given: 'location.city', place: { city: 'Seattle' } },
          { given: 'location.state', place: { state: 'Washington' } },
          { given: 'location.city and location.state', place: { city: 'Seattle', state: 'WA' } },
          // A territory given as the state is still a state given (#276).
          { given: 'location.state', place: { state: 'Puerto Rico' } },
        ])(
          'fails with $given beside near, on both surfaces, before any request',
          async ({ given, place }) => {
            const result = await runToolContract(findEligible, {
              ...baseInput,
              location: { country: US, near: { ...SEATTLE, radiusMi: 15 }, ...place },
            });

            expect(result.isError).toBe(true);
            const error = (
              result.structuredContent as {
                error: { code: number; data: Record<string, unknown>; message: string };
              }
            ).error;
            expect(error.code).toBe(JsonRpcErrorCode.ValidationError);
            expect(error.data).toMatchObject({
              reason: 'location_conflict',
              recovery: { hint: LOCATION_CONFLICT_HINT },
            });
            expect(error.message).toContain(`location.near cannot be combined with ${given}:`);
            const text = readMarkdown(textOf(result));
            expect(text).toContain(`location.near cannot be combined with ${given}:`);
            expect(text).toContain(`Recovery: ${LOCATION_CONFLICT_HINT}`);
            expect(mockService.searchStudies).not.toHaveBeenCalled();
            expect(mockService.countStudies).not.toHaveBeenCalled();
          },
        );

        // A city or state with no content is unset (#145), so it does not conflict.
        it.each([{ city: '   ' }, { state: '""' }, { city: '​', state: ' " ' }])(
          'lets a city or state with no content ride with near: %o',
          async (place) => {
            mockService.searchStudies.mockResolvedValue({ studies: [], totalCount: 0 });
            const result = await runToolContract(findEligible, {
              ...baseInput,
              location: { country: US, near: { ...SEATTLE, radiusMi: 15 }, ...place },
            });
            expect(result.isError).toBeFalsy();
            expect(mockService.searchStudies).toHaveBeenCalledWith(
              expect.objectContaining({ queryLocn: COUNTRY_QUERY, filterGeo: GEO_15 }),
              expect.anything(),
            );
          },
        );
      });

      describe('upstream requests and the echo', () => {
        it('sends filter.geo beside the country on the main search, location and status counts', async () => {
          mockService.searchStudies.mockResolvedValue({ studies: [], totalCount: 0 });
          const ctx = createMockContext({ errors: findEligible.errors });
          await findEligible.handler(findEligible.input!.parse(nearInput()), ctx);

          expect(mockService.searchStudies).toHaveBeenCalledWith(
            expect.objectContaining({ queryLocn: COUNTRY_QUERY, filterGeo: GEO_15 }),
            ctx,
          );
          expect(mockService.countStudies.mock.calls.map(([params]) => params)).toEqual([
            { queryCond: '"Type 2 Diabetes"', includeUnknownEnrollment: true },
            {
              queryCond: '"Type 2 Diabetes"',
              queryLocn: COUNTRY_QUERY,
              filterGeo: GEO_15,
              includeUnknownEnrollment: true,
            },
            {
              queryCond: '"Type 2 Diabetes"',
              queryLocn: COUNTRY_QUERY,
              filterGeo: GEO_15,
              filterOverallStatus: ['RECRUITING'],
              includeUnknownEnrollment: true,
            },
          ]);
        });

        it('sends the default 50 mi radius when radiusMi is omitted', async () => {
          mockService.searchStudies.mockResolvedValue({ studies: [], totalCount: 0 });
          await runToolContract(findEligible, {
            ...baseInput,
            location: { country: US, near: SEATTLE },
          });
          expect(mockService.searchStudies).toHaveBeenCalledWith(
            expect.objectContaining({ filterGeo: 'distance(47.6062,-122.3321,50mi)' }),
            expect.anything(),
          );
        });

        it('reaches the upstream URL in plain decimal, never exponent notation', async () => {
          const { ClinicalTrialsService } = await vi.importActual<
            typeof import('@/services/clinical-trials/clinical-trials-service.js')
          >('@/services/clinical-trials/clinical-trials-service.js');
          const sent: URL[] = [];
          vi.stubGlobal('fetch', (input: string | URL | Request) => {
            const url = new URL(input instanceof Request ? input.url : input);
            sent.push(url);
            return Promise.resolve(
              url.searchParams.get('pageSize') === '1'
                ? Response.json({ studies: [], totalCount: 4 })
                : Response.json({ studies: [], totalCount: 0 }),
            );
          });
          vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'Date'] });
          try {
            mockGetService.mockReturnValue(
              new ClinicalTrialsService(
                { apiBaseUrl: 'https://test.api/v2', requestTimeoutMs: 30_000, maxPageSize: 100 },
                { validateFieldsLocally: false },
              ),
            );
            let settled = false;
            const outcome = runToolContract(
              findEligible,
              nearInput({ lat: 0.0000001, lon: -0.0000002, radiusMi: 1.5 }, { conditions: ['x'] }),
            ).finally(() => {
              settled = true;
            });
            while (!settled) await vi.advanceTimersToNextTimerAsync();
            expect((await outcome).isError).toBeFalsy();
          } finally {
            vi.useRealTimers();
            vi.unstubAllGlobals();
          }

          const geo = 'distance(0.0000001,-0.0000002,1.5mi)';
          // The main search, then the condition, location and status counts.
          expect(sent.map((u) => u.searchParams.get('filter.geo'))).toEqual([geo, null, geo, geo]);
          for (const url of sent) expect(url.href).not.toMatch(/e-7|e-0/i);
        });

        it('echoes geoFilter in searchCriteria and the replay line, and counts the radius in the funnel', async () => {
          mockService.countStudies.mockImplementation(async (params: { filterGeo?: string }) =>
            params.filterGeo ? 120 : 9000,
          );
          mockService.searchStudies.mockResolvedValue({
            studies: [studyWith('NCT1', [at('Renton', 3)])],
            totalCount: 78,
          });
          const result = await runToolContract(findEligible, nearInput());
          const sc = result.structuredContent as {
            funnel: Record<string, number>;
            searchCriteria: Record<string, unknown>;
          };

          expect(sc.searchCriteria).toMatchObject({ location: COUNTRY_QUERY, geoFilter: GEO_15 });
          expect(Object.keys(sc.searchCriteria).slice(-2)).toEqual(['advancedFilter', 'geoFilter']);
          expect(sc.funnel).toEqual({
            conditionMatched: 9000,
            locationMatched: 120,
            statusMatched: 120,
            demographicsMatched: 78,
          });
          const text = readMarkdown(textOf(result));
          expect(text).toMatch(
            /Reproduce via clinicaltrials_search_studies: .*locationQuery=SEARCH\[Location\]\(AREA\[LocationCountry\]"United States"\) \| .*advancedFilter=.* \| geoFilter=distance\(47\.6062,-122\.3321,15mi\) \| includeUnknownEnrollment=true/,
          );
        });

        it('leaves a call without near as it was: no filter.geo, no geoFilter echo, no near echo', async () => {
          mockService.searchStudies.mockResolvedValue({
            studies: [studyWith('NCT1', [site('Seattle A', 'Seattle', 'Washington')])],
            totalCount: 1,
          });
          const result = await runToolContract(findEligible, baseInput);
          const sc = result.structuredContent as Record<string, unknown> & {
            searchCriteria: Record<string, unknown>;
          };

          expect(mockService.searchStudies.mock.calls[0]![0]).not.toHaveProperty('filterGeo');
          expect(mockService.countStudies).toHaveBeenCalled();
          for (const [params] of mockService.countStudies.mock.calls)
            expect(params).not.toHaveProperty('filterGeo');
          expect(sc.searchCriteria).not.toHaveProperty('geoFilter');
          expect(sc.searchCriteria.location).toBe(BASE_LOCATION_QUERY);
          expect(sc).not.toHaveProperty('near');
          const text = textOf(result);
          expect(text).not.toContain('geoFilter');
          expect(text).not.toContain('location.near');
        });
      });

      describe('sites bounded to the radius', () => {
        it('keeps the sites within the radius, nearest first, each with distanceMi from the patient', async () => {
          const { sc, text } = await surfaces([
            studyWith('NCT1', [
              at('Twelve', 12),
              site('No Coords', 'Seattle', 'Washington'),
              at('Three', 3),
              at('Forty', 40),
              at('Seven', 7, 'ACTIVE_NOT_RECRUITING'),
              // A sparse registry site: no city, state, country, or status.
              { facility: 'Bare', geoPoint: northMi(5) },
            ]),
          ]);
          const [candidate] = sc.studies;

          expect(byDistance(candidate!)).toEqual([
            ['Three', 3],
            ['Bare', 5],
            ['Seven', 7],
            ['Twelve', 12],
          ]);
          expect(sitesOf(candidate!)[1]).toEqual({ facility: 'Bare', distanceMi: 5 });
          for (const loc of sitesOf(candidate!)) expect(loc).not.toHaveProperty('geoPoint');
          expect(candidate!.locationSummary).toEqual({
            totalLocations: 6,
            matchedLocations: 4,
            locationsTruncated: false,
            retrieveFullStudyWith: 'clinicaltrials_get_study_record',
          });
          expect(sc.near).toEqual({ ...SEATTLE, radiusMi: 15 });

          expect(text).toContain(
            "Sites within 15 mi of the patient at 47.6062,-122.3321 (location.near), nearest first, in any country: ClinicalTrials.gov matches location.country on any one site of a study, separately from the radius, so a candidate's sites in range can all lie in another country.",
          );
          expect(text).toContain(
            '  Sites: showing 4 of 6 registered (4 within 15 mi of the patient). Full site list: clinicaltrials_get_study_record with NCT1.',
          );
          expect(text).not.toContain('match the requested location');
          expect(text).toContain(
            [
              '  Locations:',
              '    - Three, Three City, Washington, United States [RECRUITING] (3 mi from the patient)',
              '    - Bare (5 mi from the patient)',
              '    - Seven, Seven City, Washington, United States [ACTIVE_NOT_RECRUITING] (7 mi from the patient)',
              '    - Twelve, Twelve City, Washington, United States [RECRUITING] (12 mi from the patient)',
            ].join('\n'),
          );
          expect(text).not.toContain('Forty');
          expect(text).not.toContain('No Coords');
          expect(text).not.toContain('nearest matched site');
        });

        it('caps at locationLimit and adds the recruiting site nearest the patient, home country first', async () => {
          const { sc, text } = await surfaces(
            [
              studyWith('NCT1', [
                at('Two', 2, 'COMPLETED'),
                at('Vancouver', 5, 'RECRUITING', 'Canada'),
                at('One', 1, 'NOT_YET_RECRUITING'),
                at('Nine', 9),
                at('Three', 3, 'COMPLETED'),
              ]),
            ],
            nearInput({}, { locationLimit: 2 }),
          );
          const [candidate] = sc.studies;

          // The cap keeps the nearest two, neither recruiting; the recruiting
          // site at 5 mi is across the border, so the one at 9 mi at home is added.
          expect(byDistance(candidate!)).toEqual([
            ['One', 1],
            ['Two', 2],
            ['Nine', 9],
          ]);
          expect(candidate!.locationSummary).toEqual({
            totalLocations: 5,
            matchedLocations: 5,
            locationsTruncated: true,
            nearestRecruitingSiteAdded: true,
            retrieveFullStudyWith: 'clinicaltrials_get_study_record',
          });
          // Vancouver, recruiting at 5 mi, is nearer than Nine: the added site is
          // the nearest in the requested country, and the line says so. Both
          // recruit within the radius, so the line names the two sites listed
          // before the added one, not the five in range.
          expect(text).toContain(
            '(5 within 15 mi of the patient, list truncated; none of the first 2 sites listed is recruiting, so the recruiting site in the requested country nearest the patient is added last, or the nearest anywhere when none recruits there)',
          );
          expect(text).toContain(
            '    - Nine, Nine City, Washington, United States [RECRUITING] (9 mi from the patient)',
          );
        });

        // The cap keeps sites in distance order, so a recruiting site within the
        // radius can sit past it and come back as the added site. The line then
        // names the sites listed before it, never "none of them" of the sites in
        // range, and a list that shows every site in range is not truncated.
        it('names the sites before an added site that lies within the radius', async () => {
          const { sc, text } = await surfaces(
            [
              studyWith('NCT1', [
                at('Two', 2),
                at('One', 1, 'COMPLETED'),
                at('Far', 500, 'COMPLETED'),
              ]),
            ],
            nearInput({}, { locationLimit: 1 }),
          );
          const [candidate] = sc.studies;

          expect(byDistance(candidate!)).toEqual([
            ['One', 1],
            ['Two', 2],
          ]);
          expect(candidate!.locationSummary).toEqual({
            totalLocations: 3,
            matchedLocations: 2,
            locationsTruncated: false,
            nearestRecruitingSiteAdded: true,
            retrieveFullStudyWith: 'clinicaltrials_get_study_record',
          });
          expect(text).toContain(
            '  Sites: showing 2 of 3 registered (2 within 15 mi of the patient; the first site listed is not recruiting, so the recruiting site in the requested country nearest the patient is added last, or the nearest anywhere when none recruits there). Full site list: clinicaltrials_get_study_record with NCT1.',
          );
        });

        it('adds a recruiting site from past the radius, with its distance from the patient', async () => {
          const { sc } = await surfaces([
            studyWith('NCT1', [
              at('Four', 4, 'COMPLETED'),
              at('Sixty', 60),
              at('Victoria', 20, 'RECRUITING', 'Canada'),
            ]),
          ]);
          const [candidate] = sc.studies;
          expect(byDistance(candidate!)).toEqual([
            ['Four', 4],
            ['Sixty', 60],
          ]);
          expect(candidate!.locationSummary).toMatchObject({
            matchedLocations: 1,
            nearestRecruitingSiteAdded: true,
          });
        });

        it('keeps the nearest measured site when none measures inside the radius', async () => {
          const { sc, text } = await surfaces([
            studyWith('NCT1', [at('Thirty', 30), at('Sixteen', 16, 'COMPLETED'), at('Fifty', 50)]),
          ]);
          const [candidate] = sc.studies;

          expect(byDistance(candidate!)).toEqual([
            ['Sixteen', 16],
            ['Thirty', 30],
          ]);
          expect(candidate!.locationSummary).toEqual({
            totalLocations: 3,
            matchedLocations: 0,
            locationsTruncated: false,
            nearestRecruitingSiteAdded: true,
            retrieveFullStudyWith: 'clinicaltrials_get_study_record',
          });
          expect(text).toContain('(16 mi from the patient)');
          expect(text).toContain(
            '(0 within 15 mi of the patient, so the nearest measured site is shown; the first site listed is not recruiting, so the recruiting site in the requested country nearest the patient is added last',
          );

          const lone = await surfaces([studyWith('NCT2', [at('Sixteen', 16)])]);
          expect(byDistance(lone.sc.studies[0]!)).toEqual([['Sixteen', 16]]);
          expect(lone.sc.studies[0]!.locationSummary).toBeUndefined();
        });

        it('keeps a site list that publishes no coordinates, capped, and measures nothing', async () => {
          const { sc, text } = await surfaces(
            [
              studyWith('NCT1', [
                site('A', 'Seattle', 'Washington', US, 'COMPLETED'),
                site('B', 'Tacoma', 'Washington', US, 'COMPLETED'),
                site('C', 'Everett', 'Washington', US, 'RECRUITING'),
              ]),
            ],
            nearInput({}, { locationLimit: 2 }),
          );
          const [candidate] = sc.studies;

          expect(byDistance(candidate!)).toEqual([
            ['A', undefined],
            ['B', undefined],
            ['C', undefined],
          ]);
          for (const loc of sitesOf(candidate!)) expect(loc).not.toHaveProperty('distanceMi');
          expect(candidate!.locationSummary).toBeUndefined();
          expect(text).not.toContain(' mi from ');
        });

        it('says the added site was picked by match order when it publishes no coordinates', async () => {
          const { sc, text } = await surfaces([
            studyWith('NCT1', [
              at('Two', 2, 'COMPLETED'),
              site('Open', 'Everett', 'Washington', US, 'RECRUITING'),
              at('Forty', 40, 'COMPLETED'),
            ]),
          ]);
          const [candidate] = sc.studies;
          expect(byDistance(candidate!)).toEqual([
            ['Two', 2],
            ['Open', undefined],
          ]);
          expect(text).toContain(
            '(1 within 15 mi of the patient; the first site listed is not recruiting, so one recruiting site is added last (picked by match order — coordinates to measure distance are missing))',
          );
        });

        // ClinicalTrials.gov matches the country on one site and filter.geo on
        // another, so a Seattle patient's only site in range can be in Canada
        // while the US match is a site 2,000 mi away. The count names the
        // radius, never "the requested location", which the site is not; the
        // nearest recruiting US site follows, outside that count (#210).
        it('counts the sites in range as within the radius, not as matching the requested country', async () => {
          const { sc, text } = await surfaces(
            [
              studyWith('NCT1', [
                at('Boston', 2400),
                at('Vancouver', 12, 'RECRUITING', 'Canada'),
                at('Denver', 1000),
              ]),
            ],
            nearInput(),
          );
          const [candidate] = sc.studies;

          expect(byDistance(candidate!)).toEqual([
            ['Vancouver', 12],
            ['Denver', 1000],
          ]);
          expect(candidate!.locationSummary).toEqual({
            totalLocations: 3,
            matchedLocations: 1,
            locationsTruncated: false,
            nearestRecruitingSiteAdded: true,
            retrieveFullStudyWith: 'clinicaltrials_get_study_record',
          });
          expect(text).toContain(
            '    - Vancouver, Vancouver City, Washington, Canada [RECRUITING] (12 mi from the patient)',
          );
          expect(text).toContain(
            '  Sites: showing 2 of 3 registered (1 within 15 mi of the patient; the first site listed is not in the requested country, so the recruiting site there nearest the patient is added last). Full site list: clinicaltrials_get_study_record with NCT1.',
          );
          expect(text).toContain('nearest first, in any country:');
          expect(text).not.toContain('match the requested location');
        });

        it('says no site publishes coordinates when the sites are kept unmeasured', async () => {
          const { sc, text } = await surfaces(
            [
              studyWith('NCT1', [
                site('A', 'Seattle', 'Washington', US, 'COMPLETED'),
                site('B', 'Tacoma', 'Washington', US, 'COMPLETED'),
                site('C', 'Everett', 'Washington', US, 'COMPLETED'),
                site('D', 'Olympia', 'Washington', US, 'RECRUITING'),
              ]),
            ],
            nearInput({}, { locationLimit: 2 }),
          );
          const [candidate] = sc.studies;

          expect(byDistance(candidate!)).toEqual([
            ['A', undefined],
            ['B', undefined],
            ['D', undefined],
          ]);
          expect(candidate!.locationSummary).toMatchObject({
            totalLocations: 4,
            matchedLocations: 0,
            nearestRecruitingSiteAdded: true,
          });
          expect(text).toContain(
            '(0 within 15 mi of the patient: no site publishes coordinates, so the sites are shown unmeasured; none of the first 2 sites listed is recruiting, so one recruiting site is added last (picked by match order — coordinates to measure distance are missing))',
          );
        });

        it('leaves candidate order to the condition re-rank, not to distance', async () => {
          const conditioned = (nctId: string, conditions: string[], miles: number) => ({
            protocolSection: {
              identificationModule: { nctId },
              conditionsModule: { conditions },
              contactsLocationsModule: { locations: [at(nctId, miles)] },
            },
          });
          // Upstream relevance puts the nearer, tangential match first.
          const studies = [
            conditioned('NCT_TANGENTIAL', ['Diabetes Insipidus'], 1),
            conditioned('NCT_EXACT', ['Type 2 Diabetes'], 14),
          ];
          const ids = (r: { sc: { studies: CandidateStudy[] } }) =>
            r.sc.studies.map((s) => s.protocolSection.identificationModule.nctId);

          const withNear = await surfaces(studies);
          const withCity = await surfaces(studies, baseInput);
          expect(ids(withNear)).toEqual(['NCT_EXACT', 'NCT_TANGENTIAL']);
          expect(ids(withCity)).toEqual(ids(withNear));
        });
      });

      /**
       * ClinicalTrials.gov matches location.country on any one site, apart from
       * the radius, so every site a candidate lists can lie across a border while
       * a site at home recruits. One admission, two triggers: no listed site
       * recruits (#114), or none is in the requested country while a site there
       * recruits. Both go through the same pick, home country first, so a
       * candidate never gets two added sites.
       */
      describe('#210 the recruiting site in location.country when no listed site is there', () => {
        const CANADA = 'Canada';
        const NOT_IN_COUNTRY =
          'the first site listed is not in the requested country, so the recruiting site there nearest the patient is added last';
        const sitesLine = (shown: number, total: number, counts: string, nctId = 'NCT1') =>
          `  Sites: showing ${shown} of ${total} registered (${counts}). Full site list: clinicaltrials_get_study_record with ${nctId}.`;
        const header = (radiusMi: number) =>
          `Sites within ${radiusMi} mi of the patient at 47.6062,-122.3321 (location.near), nearest first, in any country: ClinicalTrials.gov matches location.country on any one site of a study, separately from the radius, so a candidate's sites in range can all lie in another country. When none of a candidate's listed sites is in location.country and one of its sites there recruits, one recruiting site there is added last, the nearest the patient when coordinates allow.`;
        const SUMMARY = { retrieveFullStudyWith: 'clinicaltrials_get_study_record' };

        it('lists a lone Vancouver site, then the nearest recruiting US site, on both surfaces', async () => {
          // NCT05123482's shape: 67 sites, one within 130 mi (Vancouver, BC),
          // 14 in the US, 10 of them recruiting, the nearest at 633.6 mi.
          const sites = [
            ...Array.from({ length: 26 }, (_, i) =>
              at(`Madrid ${i}`, 5000 + i, 'RECRUITING', 'Spain'),
            ),
            site(
              'Research Site',
              'Vancouver',
              'British Columbia',
              CANADA,
              'RECRUITING',
              northMi(119.1),
            ),
            ...Array.from({ length: 4 }, (_, i) => at(`Closed ${i}`, 300 + i, 'COMPLETED')),
            site('Research Site', 'Santa Rosa', 'California', US, 'RECRUITING', northMi(633.6)),
            ...Array.from({ length: 9 }, (_, i) => at(`Open ${i}`, 700 + i * 10)),
            ...Array.from({ length: 26 }, (_, i) =>
              at(`Tokyo ${i}`, 5100 + i, 'COMPLETED', 'Japan'),
            ),
          ];
          expect(sites).toHaveLength(67);
          const { sc, text } = await surfaces(
            [studyWith('NCT05123482', sites)],
            nearInput({ radiusMi: 130 }),
          );
          const [candidate] = sc.studies;

          expect(sitesOf(candidate!)).toEqual([
            {
              facility: 'Research Site',
              city: 'Vancouver',
              state: 'British Columbia',
              country: CANADA,
              status: 'RECRUITING',
              distanceMi: 119.1,
            },
            {
              facility: 'Research Site',
              city: 'Santa Rosa',
              state: 'California',
              country: US,
              status: 'RECRUITING',
              distanceMi: 633.6,
            },
          ]);
          expect(candidate!.locationSummary).toEqual({
            totalLocations: 67,
            matchedLocations: 1,
            locationsTruncated: false,
            nearestRecruitingSiteAdded: true,
            ...SUMMARY,
          });
          expect(text).toContain(header(130));
          expect(text).toContain(
            sitesLine(2, 67, `1 within 130 mi of the patient; ${NOT_IN_COUNTRY}`, 'NCT05123482'),
          );
          expect(text).toContain(
            [
              '  Locations:',
              '    - Research Site, Vancouver, British Columbia, Canada [RECRUITING] (119.1 mi from the patient)',
              '    - Research Site, Santa Rosa, California, United States [RECRUITING] (633.6 mi from the patient)',
            ].join('\n'),
          );
        });

        // The body's boundary: the cap cuts the in-country site inside the
        // radius, so it was counted in range and the list shows every site there.
        it('counts an added site the cap cut inside the radius among the sites shown', async () => {
          const { sc, text } = await surfaces(
            [
              studyWith('NCT1', [
                at('Abroad', 5, 'RECRUITING', CANADA),
                at('Home', 10),
                at('Closed', 500, 'COMPLETED'),
              ]),
            ],
            nearInput({}, { locationLimit: 1 }),
          );
          const [candidate] = sc.studies;

          expect(byDistance(candidate!)).toEqual([
            ['Abroad', 5],
            ['Home', 10],
          ]);
          expect(candidate!.locationSummary).toEqual({
            totalLocations: 3,
            matchedLocations: 2,
            locationsTruncated: false,
            nearestRecruitingSiteAdded: true,
            ...SUMMARY,
          });
          expect(text).toContain(
            sitesLine(2, 3, `2 within 15 mi of the patient; ${NOT_IN_COUNTRY}`),
          );
        });

        it('adds one site past the cap, the nearest recruiting one at home, and names the sites listed', async () => {
          const { sc, text } = await surfaces(
            [
              studyWith('NCT1', [
                at('Spokane', 230),
                at('Surrey', 8, 'COMPLETED', CANADA),
                at('Tacoma', 25, 'COMPLETED'),
                at('Vancouver', 5, 'RECRUITING', CANADA),
                at('Portland', 145),
                // Recruiting within the radius, cut by the cap, and abroad.
                at('Victoria', 12, 'RECRUITING', CANADA),
              ]),
            ],
            nearInput({}, { locationLimit: 2 }),
          );
          const [candidate] = sc.studies;

          expect(byDistance(candidate!)).toEqual([
            ['Vancouver', 5],
            ['Surrey', 8],
            ['Portland', 145],
          ]);
          expect(candidate!.locationSummary).toEqual({
            totalLocations: 6,
            matchedLocations: 3,
            locationsTruncated: true,
            nearestRecruitingSiteAdded: true,
            ...SUMMARY,
          });
          expect(text).toContain(
            sitesLine(
              3,
              6,
              '3 within 15 mi of the patient, list truncated; none of the first 2 sites listed is in the requested country, so the recruiting site there nearest the patient is added last',
            ),
          );
        });

        it('reads location.country USA as United States, adding the same site', async () => {
          const study = studyWith('NCT1', [
            at('Abroad', 5, 'RECRUITING', CANADA),
            at('Home', 10),
            at('Closed', 500, 'COMPLETED'),
          ]);
          const candidateFor = async (country: string) =>
            (
              await surfaces([study], {
                ...baseInput,
                location: { country, near: { ...SEATTLE, radiusMi: 15 } },
                locationLimit: 1,
              })
            ).sc.studies[0]!;

          const usa = await candidateFor('USA');
          expect(byDistance(usa)).toEqual([
            ['Abroad', 5],
            ['Home', 10],
          ]);
          expect(usa).toEqual(await candidateFor(US));
        });

        it('prefers a measured recruiting site at home over an unmeasured one', async () => {
          const { sc, text } = await surfaces([
            studyWith('NCT1', [
              at('Vancouver', 5, 'RECRUITING', CANADA),
              site('Unmeasured', 'Everett', 'Washington', US, 'RECRUITING'),
              at('Measured', 400),
              at('Closed', 600, 'COMPLETED', CANADA),
            ]),
          ]);

          expect(byDistance(sc.studies[0]!)).toEqual([
            ['Vancouver', 5],
            ['Measured', 400],
          ]);
          expect(text).toContain(`(1 within 15 mi of the patient; ${NOT_IN_COUNTRY})`);
        });

        it('adds the first recruiting site at home in registry order, unmeasured, when none there publishes coordinates', async () => {
          const { sc, text } = await surfaces([
            studyWith('NCT1', [
              at('Vancouver', 5, 'RECRUITING', CANADA),
              site('First', 'Everett', 'Washington', US, 'COMPLETED'),
              site('Second', 'Olympia', 'Washington', US, 'RECRUITING'),
              site('Third', 'Tacoma', 'Washington', US, 'RECRUITING'),
              at('Closed', 600, 'COMPLETED', CANADA),
            ]),
          ]);
          const [candidate] = sc.studies;

          expect(byDistance(candidate!)).toEqual([
            ['Vancouver', 5],
            ['Second', undefined],
          ]);
          expect(sitesOf(candidate!)[1]).not.toHaveProperty('distanceMi');
          expect(candidate!.locationSummary).toEqual({
            totalLocations: 5,
            matchedLocations: 1,
            locationsTruncated: false,
            nearestRecruitingSiteAdded: true,
            ...SUMMARY,
          });
          expect(text).toContain(
            '(1 within 15 mi of the patient; the first site listed is not in the requested country, so one recruiting site there is added last (picked by match order — coordinates to measure distance are missing))',
          );
          expect(text).toContain('    - Second, Olympia, Washington, United States [RECRUITING]');
          expect(text).not.toContain('Second, Olympia, Washington, United States [RECRUITING] (');
        });

        // The bound reports nothing when the list holds every registered site,
        // added one included; the header says why a site at home follows.
        it('adds the site when it completes the list, leaving no locationSummary', async () => {
          const { sc, text } = await surfaces([
            studyWith('NCT1', [at('Vancouver', 5, 'RECRUITING', CANADA), at('Portland', 145)]),
          ]);
          const [candidate] = sc.studies;

          expect(byDistance(candidate!)).toEqual([
            ['Vancouver', 5],
            ['Portland', 145],
          ]);
          expect(candidate!.locationSummary).toBeUndefined();
          expect(text).not.toContain('  Sites: ');
          expect(text).toContain(header(15));
        });

        describe('combinations that stay as they were', () => {
          // NCT07360314's shape: the first trigger alone already adds the site
          // at home, so the second adds nothing more, and the clause is today's.
          it('keeps the one added site and its clause when the listed sites are abroad and none recruits', async () => {
            const { sc, text } = await surfaces(
              [
                studyWith('NCT1', [
                  at('Vancouver', 119.1, 'NOT_YET_RECRUITING', CANADA),
                  at('San Antonio', 1785.8),
                  at('Closed', 600, 'COMPLETED'),
                ]),
              ],
              nearInput({ radiusMi: 130 }),
            );
            const [candidate] = sc.studies;

            expect(byDistance(candidate!)).toEqual([
              ['Vancouver', 119.1],
              ['San Antonio', 1785.8],
            ]);
            expect(candidate!.locationSummary).toEqual({
              totalLocations: 3,
              matchedLocations: 1,
              locationsTruncated: false,
              nearestRecruitingSiteAdded: true,
              ...SUMMARY,
            });
            expect(text).toContain(
              sitesLine(
                2,
                3,
                '1 within 130 mi of the patient; the first site listed is not recruiting, so the recruiting site in the requested country nearest the patient is added last, or the nearest anywhere when none recruits there',
              ),
            );
          });

          it('adds nothing when the listed sites are abroad, one recruits, and none at home recruits', async () => {
            const { sc, text } = await surfaces([
              studyWith('NCT1', [
                at('Vancouver', 5, 'RECRUITING', CANADA),
                at('Boise', 400, 'COMPLETED'),
                at('Victoria', 300, 'RECRUITING', CANADA),
              ]),
            ]);
            const [candidate] = sc.studies;

            expect(byDistance(candidate!)).toEqual([['Vancouver', 5]]);
            expect(candidate!.locationSummary).toEqual({
              totalLocations: 3,
              matchedLocations: 1,
              locationsTruncated: false,
              ...SUMMARY,
            });
            expect(text).toContain(sitesLine(1, 3, '1 within 15 mi of the patient'));
          });

          it('adds nothing when a listed site is in the country, whatever its status', async () => {
            const { sc, text } = await surfaces([
              studyWith('NCT1', [
                at('Vancouver', 5, 'RECRUITING', CANADA),
                at('Seattle', 8, 'COMPLETED'),
                at('Spokane', 230),
              ]),
            ]);
            const [candidate] = sc.studies;

            expect(byDistance(candidate!)).toEqual([
              ['Vancouver', 5],
              ['Seattle', 8],
            ]);
            expect(candidate!.locationSummary).toEqual({
              totalLocations: 3,
              matchedLocations: 2,
              locationsTruncated: false,
              ...SUMMARY,
            });
            expect(text).toContain(sitesLine(2, 3, '2 within 15 mi of the patient'));
          });
        });
      });

      describe('no-match notice', () => {
        beforeEach(() => {
          mockService.searchStudies.mockResolvedValue({ studies: [], totalCount: 0 });
          mockService.countStudies.mockImplementation(async (params: { queryLocn?: string }) =>
            params.queryLocn ? 0 : 1224,
          );
        });

        it('names widening radiusMi when the radius collapsed the location stage', async () => {
          const result = await runToolContract(
            findEligible,
            nearInput({ radiusMi: 2.5 }, { conditions: ['sickle cell'] }),
          );
          const notice = (result.structuredContent as { notice: string }).notice;
          expect(notice).toBe(
            'No studies found for "sickle cell" matching the specified criteria. 1224 studies match the condition, but none are in the specified location. Widen location.near.radiusMi past 2.5 to reach sites farther from the patient.',
          );
          expect(textOf(result)).toContain('Widen location.near.radiusMi past 2.5');
        });
      });

      // No two points on Earth lie farther apart than 12,451 mi, so a larger
      // radius reaches the same sites and is sent at that cap; past about
      // 1.117e305 mi ClinicalTrials.gov refuses the radius outright (#211).
      describe('#211 a radius past every distance on Earth', () => {
        const GEO_CAP = 'distance(47.6062,-122.3321,12451mi)';
        /** The notice sentence a capped radius adds, naming the radius as `String()` writes it. */
        const capSentence = (written: string) =>
          `location.near.radiusMi ${written} is past 12,451 mi, and no two points on Earth lie farther apart than that, so it was sent as 12451 mi: both reach every site that publishes coordinates.`;
        /** Seattle's antipode: π × 3958.7613 = 12,436.8 mi away on the mean-radius sphere. */
        const ANTIPODE = { lat: -47.6062, lon: 57.6679 };
        const sites = () => [
          at('Renton', 3),
          site('No Coords', 'Seattle', 'Washington'),
          site('Antipode', 'Kerguelen', '', 'France', 'RECRUITING', ANTIPODE),
        ];
        /** filter.geo on the main search, then on each funnel count. */
        const sentGeo = () => [
          (mockService.searchStudies.mock.calls[0]![0] as { filterGeo?: string }).filterGeo,
          ...mockService.countStudies.mock.calls.map(
            ([params]) => (params as { filterGeo?: string }).filterGeo,
          ),
        ];
        const noticeOf = (sc: object) => (sc as { notice?: string }).notice;
        const occurrences = (text: string, needle: string) => text.split(needle).length - 1;

        it.each([12000, 12451])(
          'sends, echoes, and renders %s mi as written, with no notice past the caveat',
          async (radiusMi) => {
            const { sc, text } = await surfaces(
              [studyWith('NCT1', sites())],
              nearInput({ radiusMi }),
            );
            const geo = `distance(47.6062,-122.3321,${radiusMi}mi)`;

            expect(sentGeo()).toEqual([geo, undefined, geo, geo]);
            expect(sc.near).toEqual({ ...SEATTLE, radiusMi });
            expect(sc.searchCriteria.geoFilter).toBe(geo);
            expect(noticeOf(sc)).toBe(CANDIDATE_NOTICE);
            const seen = readMarkdown(text);
            expect(seen).toContain(
              `Sites within ${radiusMi} mi of the patient at 47.6062,-122.3321`,
            );
            expect(seen).toContain(`geoFilter=${geo}`);
            expect(seen).not.toContain('12,451');
          },
        );

        it.each([
          [1e306, '1e+306'],
          [Number.MAX_VALUE, '1.7976931348623157e+308'],
          [12451.5, '12451.5'],
        ])(
          'sends radiusMi %s as 12451 on every location request, the echoes, and every line, and says so after the caveat',
          async (radiusMi, written) => {
            const { sc, text } = await surfaces(
              [studyWith('NCT1', sites())],
              nearInput({ radiusMi }),
            );

            expect(sentGeo()).toEqual([GEO_CAP, undefined, GEO_CAP, GEO_CAP]);
            expect(sc.near).toEqual({ ...SEATTLE, radiusMi: 12451 });
            expect(sc.searchCriteria.geoFilter).toBe(GEO_CAP);
            const notice = `${CANDIDATE_NOTICE} ${capSentence(written)}`;
            expect(noticeOf(sc)).toBe(notice);
            const seen = readMarkdown(text);
            expect(seen).toContain(notice);
            expect(seen).toContain(
              'Sites within 12451 mi of the patient at 47.6062,-122.3321 (location.near)',
            );
            // The header and the candidate's Sites: line.
            expect(occurrences(seen, 'within 12451 mi of the patient')).toBe(2);
            expect(seen).toContain(`geoFilter=${GEO_CAP}`);
            // No radius in plain decimal past the cap on either surface.
            expect(`${JSON.stringify(sc)}\n${text}`).not.toMatch(/\d{30,}/);
          },
        );

        it('bounds sites, distances, and locationSummary as a 1e305 request does', async () => {
          const capped = await surfaces(
            [studyWith('NCT1', sites())],
            nearInput({ radiusMi: 1e306 }),
          );
          const uncapped = await surfaces(
            [studyWith('NCT1', sites())],
            nearInput({ radiusMi: 1e305 }),
          );

          expect(capped.sc.studies).toEqual(uncapped.sc.studies);
          expect(byDistance(capped.sc.studies[0]!)).toEqual([
            ['Renton', 3],
            ['Antipode', 12436.8],
          ]);
          expect(capped.sc.studies[0]!.locationSummary).toMatchObject({
            totalLocations: 3,
            matchedLocations: 2,
          });
        });

        it('follows the candidate caveat and the maxResults cap sentence', async () => {
          mockService.searchStudies.mockResolvedValue({
            studies: Array.from({ length: 50 }, (_, i) => studyWith(`NCT${i}`, [at('Renton', 3)])),
            totalCount: 312,
          });
          const result = await runToolContract(
            findEligible,
            nearInput({ radiusMi: 1e306 }, { maxResults: 200 }),
          );

          expect(result.structuredContent).toMatchObject({ truncated: true, shown: 50, cap: 50 });
          const notice = `${CANDIDATE_NOTICE} Requested maxResults 200 is above this tool's per-call cap of 50, so this response holds 50 of 312 candidates. Replay searchCriteria through clinicaltrials_search_studies with includeUnknownEnrollment=true to page through the rest. ${capSentence('1e+306')}`;
          expect(noticeOf(result.structuredContent!)).toBe(notice);
          expect(readMarkdown(textOf(result))).toContain(notice);
        });

        describe('when nothing matches', () => {
          const NOTHING = 'No studies found for "breast cancer" matching the specified criteria.';
          const PAST_THE_COUNTRY =
            'The radius already reaches every site that publishes coordinates, so to search past the country, replay searchCriteria through clinicaltrials_search_studies with its geoFilter, without locationQuery, and with includeUnknownEnrollment=true.';
          const run = (radiusMi: number) =>
            runToolContract(
              findEligible,
              nearInput({ radiusMi }, { conditions: ['breast cancer'] }),
            );

          beforeEach(() => {
            mockService.searchStudies.mockResolvedValue({ studies: [], totalCount: 0 });
          });

          it.each([
            [20000, ` ${capSentence('20000')}`],
            [12451, ''],
          ])(
            'at radiusMi %s, gives the replay past the country in place of widening the radius',
            async (radiusMi, capped) => {
              mockService.countStudies.mockImplementation(async (params: { queryLocn?: string }) =>
                params.queryLocn ? 0 : 16876,
              );
              const result = await run(radiusMi);

              const notice = `${NOTHING} 16876 studies match the condition, but none are in the specified location. ${PAST_THE_COUNTRY}${capped}`;
              expect(noticeOf(result.structuredContent!)).toBe(notice);
              const seen = readMarkdown(textOf(result));
              expect(seen).toContain(notice);
              expect(seen).not.toContain('Widen location.near.radiusMi');
            },
          );

          it('still names widening the radius just under the cap', async () => {
            mockService.countStudies.mockImplementation(async (params: { queryLocn?: string }) =>
              params.queryLocn ? 0 : 16876,
            );
            const result = await run(12450);
            expect(noticeOf(result.structuredContent!)).toBe(
              `${NOTHING} 16876 studies match the condition, but none are in the specified location. Widen location.near.radiusMi past 12450 to reach sites farther from the patient.`,
            );
          });

          it('ends the notice of another collapsed stage', async () => {
            const result = await run(1e306);
            expect(noticeOf(result.structuredContent!)).toBe(
              `${NOTHING} No study matches the condition alone, before any location, age, sex, healthy-volunteer, or status filter, so relaxing those cannot help. Add a synonym, a broader term, or a MeSH term as another conditions entry (entries are ORed), or use fewer words: an entry with spaces matches as a phrase. A biomarker or treatment named in the same entry belongs in query, which is combined with conditions by AND. ${capSentence('1e+306')}`,
            );
          });
        });
      });
    });
  });

  // The condition query strips `"`, so a quoted condition finds the same
  // studies as the bare one and must re-rank them the same way (#155 mechanism).
  describe('quoted conditions keep their re-rank tier', () => {
    const conditionStudy = (nctId: string, conditions: string[]) => ({
      protocolSection: { identificationModule: { nctId }, conditionsModule: { conditions } },
    });

    const rankedIds = async (conditions: string[]) => {
      vi.clearAllMocks();
      mockGetService.mockReturnValue(mockService as never);
      // Upstream relevance order puts the subtype (tier 2) ahead of the exact match.
      mockService.searchStudies.mockResolvedValue({
        studies: [
          conditionStudy('NCT_SUBTYPE', ['Type 2 Diabetes Mellitus']),
          conditionStudy('NCT_EXACT', ['Type 2 Diabetes']),
        ],
        totalCount: 2,
      });
      const ctx = createMockContext({ errors: findEligible.errors });
      const result = await findEligible.handler(
        findEligible.input!.parse({ ...baseInput, conditions }),
        ctx,
      );
      return result.studies.map(
        (s) =>
          (s as { protocolSection: { identificationModule: { nctId: string } } }).protocolSection
            .identificationModule.nctId,
      );
    };

    it('ranks the exact match first for "\\"Type 2 Diabetes\\"" as for the bare condition', async () => {
      const bare = await rankedIds(['Type 2 Diabetes']);
      const quoted = await rankedIds(['"Type 2 Diabetes"']);
      expect(bare).toEqual(['NCT_EXACT', 'NCT_SUBTYPE']);
      expect(quoted).toEqual(bare);
    });
  });
});
