/**
 * @fileoverview Tests for ClinicalTrialsService API client.
 * @module tests/services/clinical-trials/clinical-trials-service
 */

import { JsonRpcErrorCode, McpError } from '@cyanheads/mcp-ts-core/errors';
import { createMockContext } from '@cyanheads/mcp-ts-core/testing';
import { runToolContract } from '@cyanheads/mcp-ts-core/testing/vitest';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { ServerConfig } from '@/config/server-config.js';
import { findEligible } from '@/mcp-server/tools/definitions/find-eligible.tool.js';
import { getFieldDefinitions } from '@/mcp-server/tools/definitions/get-field-definitions.tool.js';
import { getFieldValues } from '@/mcp-server/tools/definitions/get-field-values.tool.js';
import { getStudy } from '@/mcp-server/tools/definitions/get-study.tool.js';
import { getStudyCount } from '@/mcp-server/tools/definitions/get-study-count.tool.js';
import { getStudyResults } from '@/mcp-server/tools/definitions/get-study-results.tool.js';
import { searchStudies } from '@/mcp-server/tools/definitions/search-studies.tool.js';
import { RECOVERY_HINTS } from '@/mcp-server/tools/utils/recovery-hints.js';
import {
  type AreaRejection,
  ClinicalTrialsService,
  getClinicalTrialsService,
  initClinicalTrialsService,
  isDistanceOperandRejection,
  parseAgeUnitRejection,
  parseAreaRejection,
  parseEnumRejection,
  parseUnknownDateFormat,
  parseUnsupportedFieldType,
  rangeInLocationScope,
  repeatedExpression,
  type SearchStudiesParams,
} from '@/services/clinical-trials/clinical-trials-service.js';
import { normalizeAreaNames } from '@/services/clinical-trials/field-search.js';
import type { GroupField } from '@/services/clinical-trials/study-groups.js';
import type { FieldNode } from '@/services/clinical-trials/types.js';
import {
  AREA_METADATA,
  INDEXED_METADATA,
  RECORD_METADATA,
  SEARCH_AREAS,
  STRUCT_PIECES,
} from '../../helpers/area-metadata.js';
import { readMarkdown } from '../../helpers/commonmark.js';
import { expectLinearGrowth, LINE_BREAK_SHAPES } from '../../helpers/cpu-timing.js';
import { nctIds as ids } from '../../helpers/nct-ids.js';

type MockContext = ReturnType<typeof createMockContext>;

const mockFetch = vi.fn();
vi.stubGlobal('fetch', mockFetch);

const testConfig: ServerConfig = {
  apiBaseUrl: 'https://test.api/v2',
  requestTimeoutMs: 5000,
  maxPageSize: 100,
};

function jsonResponse(body: unknown, status = 200) {
  return {
    ok: status >= 200 && status < 300,
    status,
    statusText: status === 200 ? 'OK' : `HTTP ${status}`,
    headers: new Headers({ 'content-type': 'application/json' }),
    json: () => Promise.resolve(body),
    text: () => Promise.resolve(JSON.stringify(body)),
  };
}

function textResponse(body: string, status = 400) {
  return {
    ok: false,
    status,
    statusText: `HTTP ${status}`,
    headers: new Headers({ 'content-type': 'text/plain' }),
    json: () => Promise.reject(new Error('Not JSON')),
    text: () => Promise.resolve(body),
  };
}

function htmlResponse(body: string, status = 200) {
  return {
    ok: true,
    status,
    statusText: 'OK',
    headers: new Headers({ 'content-type': 'text/html' }),
    json: () => Promise.reject(new Error('Not JSON')),
    text: () => Promise.resolve(body),
  };
}

// Backoff stays under the service's 1 s gap between request starts, so a
// retry's start is set by that gap alone; the backoff tests set their own, and
// the production defaults are pinned under "constructor options".
// validateFieldsLocally=false skips the lazy /studies/metadata fetch — tests
// that exercise the validation path opt back in explicitly via a fresh service.
const fastOptions = {
  maxRetries: 3,
  baseBackoffMs: 10,
  maxBackoffMs: 50,
  validateFieldsLocally: false,
};

/** Advance the fake clock one timer at a time until `pending` settles, then resolve or reject as it did. */
async function advanceUntilSettled<T>(pending: Promise<T>): Promise<T> {
  let done = false;
  const outcome = pending
    .then(
      (value) => ({ value }),
      (error: unknown) => ({ error }),
    )
    .finally(() => {
      done = true;
    });
  while (!done) await vi.advanceTimersToNextTimerAsync();
  const settled = await outcome;
  if ('error' in settled) throw settled.error;
  return settled.value;
}

/**
 * Answer the requests in turn with `answers`, the last repeating — fetch rejects
 * with an Error and resolves with anything else — and return the fake-clock
 * instant each request started, filled in as they go out.
 */
function answerInTurn(...answers: unknown[]): number[] {
  const starts: number[] = [];
  mockFetch.mockImplementation(() => {
    starts.push(Date.now());
    const answer = answers[Math.min(starts.length, answers.length) - 1];
    return answer instanceof Error ? Promise.reject(answer) : Promise.resolve(answer);
  });
  return starts;
}

/** Milliseconds between consecutive request starts. */
const gaps = (starts: number[]) => starts.slice(1).map((at, i) => at - starts[i]!);

describe('ClinicalTrialsService', () => {
  let service: ClinicalTrialsService;

  // Every test runs on the fake clock: the service's gap between request starts
  // and its retry backoff elapse only when a test advances it, so a call that
  // crosses one without advanceUntilSettled hangs instead of sleeping.
  beforeEach(() => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'Date'] });
    service = new ClinicalTrialsService(testConfig, fastOptions);
    mockFetch.mockReset();
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  describe('searchStudies', () => {
    it('returns paged study results', async () => {
      const body = { studies: [{ nctId: 'NCT12345678' }], totalCount: 1 };
      mockFetch.mockResolvedValue(jsonResponse(body));

      const ctx = createMockContext();
      const result = await service.searchStudies({ queryCond: 'diabetes' }, ctx);

      expect(result.studies).toEqual([{ nctId: 'NCT12345678' }]);
      expect(result.totalCount).toBe(1);
    });

    it('builds query parameters from SearchParams', async () => {
      mockFetch.mockResolvedValue(jsonResponse({ studies: [] }));
      const ctx = createMockContext();

      await service.searchStudies(
        {
          queryTerm: 'general',
          queryCond: 'cancer',
          queryIntr: 'chemo',
          queryLocn: 'Seattle',
          querySpons: 'NIH',
          queryTitles: 'phase 3',
          queryOutc: 'survival',
          filterOverallStatus: ['RECRUITING', 'COMPLETED'],
          filterGeo: 'distance(47.6,-122.3,50mi)',
          filterIds: ['NCT12345678'],
          filterAdvanced: 'AREA[StudyType]INTERVENTIONAL',
          fields: ['NCTId', 'BriefTitle'],
          sort: 'LastUpdatePostDate:desc',
          countTotal: true,
          pageSize: 20,
          pageToken: 'tok123',
        },
        ctx,
      );

      const calledUrl = new URL(mockFetch.mock.calls[0]![0] as string);
      expect(calledUrl.searchParams.get('query.term')).toBe('general');
      expect(calledUrl.searchParams.get('query.cond')).toBe('cancer');
      expect(calledUrl.searchParams.get('query.intr')).toBe('chemo');
      expect(calledUrl.searchParams.get('query.locn')).toBe('Seattle');
      expect(calledUrl.searchParams.get('query.spons')).toBe('NIH');
      expect(calledUrl.searchParams.get('query.titles')).toBe('phase 3');
      expect(calledUrl.searchParams.get('query.outc')).toBe('survival');
      expect(calledUrl.searchParams.get('filter.overallStatus')).toBe('RECRUITING|COMPLETED');
      expect(calledUrl.searchParams.get('filter.geo')).toBe('distance(47.6,-122.3,50mi)');
      expect(calledUrl.searchParams.get('filter.ids')).toBe('NCT12345678');
      // Sentinel filter is appended unless the caller opts in.
      expect(calledUrl.searchParams.get('filter.advanced')).toBe(
        '(AREA[StudyType]INTERVENTIONAL) AND (NOT AREA[EnrollmentCount]99999999)',
      );
      expect(calledUrl.searchParams.get('fields')).toBe('NCTId|BriefTitle');
      expect(calledUrl.searchParams.get('sort')).toBe('LastUpdatePostDate:desc');
      expect(calledUrl.searchParams.get('countTotal')).toBe('true');
      expect(calledUrl.searchParams.get('pageSize')).toBe('20');
      expect(calledUrl.searchParams.get('pageToken')).toBe('tok123');
    });

    it('appends the EnrollmentCount sentinel filter by default', async () => {
      mockFetch.mockResolvedValue(jsonResponse({ studies: [] }));
      const ctx = createMockContext();

      await service.searchStudies({ queryCond: 'diabetes' }, ctx);

      const calledUrl = new URL(mockFetch.mock.calls[0]![0] as string);
      expect(calledUrl.searchParams.get('filter.advanced')).toBe(
        'NOT AREA[EnrollmentCount]99999999',
      );
    });

    it('negates the sentinel instead of bounding a range, so a study with no EnrollmentCount survives (#106)', async () => {
      // A closed AREA[EnrollmentCount]RANGE[…] predicate matches only studies
      // that publish the field, so it excluded two disjoint sets: the sentinel
      // rows it was written for, and every study carrying no EnrollmentCount at
      // all — the whole of expanded access among them. The negated sentinel
      // match expresses the documented intent directly and needs no MISSING arm.
      mockFetch.mockResolvedValue(jsonResponse({ studies: [] }));
      const ctx = createMockContext();

      await service.searchStudies({ queryCond: 'diabetes' }, ctx);

      const advanced = new URL(mockFetch.mock.calls[0]![0] as string).searchParams.get(
        'filter.advanced',
      );
      expect(advanced).toBe('NOT AREA[EnrollmentCount]99999999');
      // The old bounded form is what dropped the missing-enrollment studies.
      expect(advanced).not.toContain('RANGE[0, 99999998]');
    });

    it('parenthesizes the negated sentinel clause alongside a caller-supplied filter (#106)', async () => {
      // NOT must stay bound to its own clause under the service's join pattern —
      // a leak across the AND boundary would negate the caller's filter too.
      mockFetch.mockResolvedValue(jsonResponse({ studies: [] }));
      const ctx = createMockContext();

      await service.searchStudies({ filterAdvanced: 'AREA[OverallStatus]AVAILABLE' }, ctx);

      expect(
        new URL(mockFetch.mock.calls[0]![0] as string).searchParams.get('filter.advanced'),
      ).toBe('(AREA[OverallStatus]AVAILABLE) AND (NOT AREA[EnrollmentCount]99999999)');
    });

    it('excludes the sentinel value alone, so a registered enrollment above it stays (#214)', async () => {
      // A range from the sentinel up also dropped NCT05697705, an ACTUAL
      // enrollment of 188,814,085: only the exact value 99999999 means unknown.
      mockFetch.mockResolvedValue(jsonResponse({ totalCount: 0, studies: [] }));
      const ctx = createMockContext();

      await service.searchStudies({ queryCond: 'covid' }, ctx);
      // The second request waits out the service's gap between request starts.
      await advanceUntilSettled(
        service.countStudies({ filterAdvanced: 'AREA[EnrollmentCount]RANGE[1000, MAX]' }, ctx),
      );

      const sent = mockFetch.mock.calls.map((call) =>
        new URL(call[0] as string).searchParams.get('filter.advanced'),
      );
      expect(sent).toEqual([
        'NOT AREA[EnrollmentCount]99999999',
        '(AREA[EnrollmentCount]RANGE[1000, MAX]) AND (NOT AREA[EnrollmentCount]99999999)',
      ]);
    });

    it('skips the sentinel filter when includeUnknownEnrollment=true', async () => {
      mockFetch.mockResolvedValue(jsonResponse({ studies: [] }));
      const ctx = createMockContext();

      await service.searchStudies({ queryCond: 'diabetes', includeUnknownEnrollment: true }, ctx);

      const calledUrl = new URL(mockFetch.mock.calls[0]![0] as string);
      expect(calledUrl.searchParams.has('filter.advanced')).toBe(false);
    });

    it('preserves a user-supplied filter.advanced when includeUnknownEnrollment=true', async () => {
      mockFetch.mockResolvedValue(jsonResponse({ studies: [] }));
      const ctx = createMockContext();

      await service.searchStudies(
        {
          filterAdvanced: 'AREA[StudyType]INTERVENTIONAL',
          includeUnknownEnrollment: true,
        },
        ctx,
      );

      const calledUrl = new URL(mockFetch.mock.calls[0]![0] as string);
      expect(calledUrl.searchParams.get('filter.advanced')).toBe('AREA[StudyType]INTERVENTIONAL');
    });

    it('exposes the configured page cap without applying it to the request (#153)', async () => {
      // The cap belongs to a caller's own page request, which the search tool
      // applies; an internal fetch sized by its own input (the eligibility
      // candidate fetch) sends its pageSize unchanged.
      mockFetch.mockResolvedValue(jsonResponse({ studies: [] }));
      const ctx = createMockContext();

      await service.searchStudies({ pageSize: 999 }, ctx);

      expect(service.maxPageSize).toBe(100);
      const calledUrl = new URL(mockFetch.mock.calls[0]![0] as string);
      expect(calledUrl.searchParams.get('pageSize')).toBe('999');
    });

    it('sets format=json by default', async () => {
      mockFetch.mockResolvedValue(jsonResponse({ studies: [] }));
      const ctx = createMockContext();

      await service.searchStudies({}, ctx);

      const calledUrl = new URL(mockFetch.mock.calls[0]![0] as string);
      expect(calledUrl.searchParams.get('format')).toBe('json');
    });

    it('omits undefined params from URL', async () => {
      mockFetch.mockResolvedValue(jsonResponse({ studies: [] }));
      const ctx = createMockContext();

      await service.searchStudies({ queryCond: 'test' }, ctx);

      const calledUrl = new URL(mockFetch.mock.calls[0]![0] as string);
      expect(calledUrl.searchParams.has('query.term')).toBe(false);
      expect(calledUrl.searchParams.has('filter.overallStatus')).toBe(false);
    });
  });

  describe('countStudies (#160)', () => {
    // Upstream treats pageSize=0 as its default page — ten full studies — so a
    // count asks for one study projected to its ID: the total rides the same
    // response either way.
    it('requests one NCTId-only study with countTotal and returns the total', async () => {
      mockFetch.mockResolvedValue(
        jsonResponse({ totalCount: 12_014, studies: [{ protocolSection: {} }] }),
      );
      const ctx = createMockContext();

      const total = await service.countStudies({ queryCond: 'Type 2 Diabetes' }, ctx);

      expect(total).toBe(12_014);
      const calledUrl = new URL(mockFetch.mock.calls[0]![0] as string);
      expect(calledUrl.pathname).toBe('/v2/studies');
      expect(calledUrl.searchParams.get('countTotal')).toBe('true');
      expect(calledUrl.searchParams.get('pageSize')).toBe('1');
      expect(calledUrl.searchParams.get('fields')).toBe('NCTId');
      expect(calledUrl.searchParams.get('query.cond')).toBe('Type 2 Diabetes');
    });

    it("forwards the caller's query, filters, and the default unknown-enrollment exclusion", async () => {
      mockFetch.mockResolvedValue(jsonResponse({ totalCount: 7, studies: [] }));
      const ctx = createMockContext();

      await service.countStudies(
        {
          queryTerm: 'general',
          queryLocn: 'SEARCH[Location](Seattle AND "United States")',
          filterOverallStatus: ['RECRUITING'],
          filterAdvanced: 'AREA[Phase]PHASE3',
        },
        ctx,
      );

      const calledUrl = new URL(mockFetch.mock.calls[0]![0] as string);
      expect(calledUrl.searchParams.get('query.term')).toBe('general');
      expect(calledUrl.searchParams.get('query.locn')).toBe(
        'SEARCH[Location](Seattle AND "United States")',
      );
      expect(calledUrl.searchParams.get('filter.overallStatus')).toBe('RECRUITING');
      expect(calledUrl.searchParams.get('filter.advanced')).toBe(
        '(AREA[Phase]PHASE3) AND (NOT AREA[EnrollmentCount]99999999)',
      );
    });

    it('drops the unknown-enrollment exclusion when includeUnknownEnrollment is set', async () => {
      mockFetch.mockResolvedValue(jsonResponse({ totalCount: 99, studies: [] }));
      const ctx = createMockContext();

      await service.countStudies({ queryCond: 'asthma', includeUnknownEnrollment: true }, ctx);

      const calledUrl = new URL(mockFetch.mock.calls[0]![0] as string);
      expect(calledUrl.searchParams.has('filter.advanced')).toBe(false);
    });

    it('returns 0 for a zero-match query', async () => {
      mockFetch.mockResolvedValue(jsonResponse({ totalCount: 0, studies: [] }));
      const ctx = createMockContext();

      await expect(service.countStudies({ queryCond: 'zzqxnomatch' }, ctx)).resolves.toBe(0);
    });

    it('retries a count answered without totalCount, then ends upstream_unavailable — never a false 0 (#196)', async () => {
      // A count page always carries the total; one without it is a fault, not
      // zero matches. A search page may omit it, so only the count requires it.
      mockFetch.mockResolvedValue(jsonResponse({ studies: [] }));

      const err = await advanceUntilSettled(service.countStudies({}, createMockContext())).catch(
        (e: unknown) => e,
      );

      expect(err).toMatchObject({
        code: JsonRpcErrorCode.ServiceUnavailable,
        data: { reason: 'upstream_unavailable', path: '/studies' },
      });
      expect(mockFetch).toHaveBeenCalledTimes(4);
    });

    it.each([
      ['a string', { totalCount: '7495', studies: [] }],
      ['a negative value', { totalCount: -1, studies: [] }],
      ['a fraction', { totalCount: 1.5, studies: [] }],
      ['an unsafe integer', { totalCount: 9007199254740992, studies: [] }],
      ['no studies array', { totalCount: 12 }],
    ])('refuses a count whose totalCount comes with %s (#196)', async (_label, body) => {
      mockFetch.mockResolvedValue(jsonResponse(body));

      const err = await advanceUntilSettled(service.countStudies({}, createMockContext())).catch(
        (e: unknown) => e,
      );

      expect((err as McpError).data?.reason).toBe('upstream_unavailable');
    });

    it('retries a negative count and preserves a valid zero on the next attempt', async () => {
      mockFetch.mockResolvedValueOnce(jsonResponse({ studies: [], totalCount: -1 }));
      mockFetch.mockResolvedValueOnce(jsonResponse({ studies: [], totalCount: 0 }));
      const pending = service.countStudies({}, createMockContext());
      await expect(advanceUntilSettled(pending)).resolves.toBe(0);
      expect(mockFetch).toHaveBeenCalledTimes(2);
    });

    it('makes exactly one upstream request on a fresh field-validating service', async () => {
      // The fixed NCTId projection never goes through local field validation,
      // which would otherwise fetch /studies/metadata on the server's first count.
      const fresh = new ClinicalTrialsService(testConfig, {
        ...fastOptions,
        validateFieldsLocally: true,
      });
      mockFetch.mockResolvedValue(jsonResponse({ totalCount: 3, studies: [] }));
      const ctx = createMockContext();

      await fresh.countStudies({ queryCond: 'asthma' }, ctx);

      expect(mockFetch).toHaveBeenCalledTimes(1);
      expect(new URL(mockFetch.mock.calls[0]![0] as string).pathname).toBe('/v2/studies');
    });

    it('surfaces an upstream parse error with the same reason as a search', async () => {
      mockFetch.mockResolvedValue(
        textResponse("Error parsing query in query.term: extraneous input ']' expecting <EOF>"),
      );
      const ctx = createMockContext();

      const err = await service.countStudies({ queryTerm: 'foo ]' }, ctx).catch((e) => e);
      expect(err).toBeInstanceOf(McpError);
      expect((err as McpError).data?.reason).toBe('query_parse_error');
    });

    it('surfaces exhausted 429 retries as rate_limited', async () => {
      // Zero retries: the retry loop itself is covered under error handling.
      const noRetry = new ClinicalTrialsService(testConfig, { ...fastOptions, maxRetries: 0 });
      mockFetch.mockResolvedValue(jsonResponse(null, 429));
      const ctx = createMockContext();

      const err = await noRetry.countStudies({ queryCond: 'asthma' }, ctx).catch((e) => e);
      expect((err as McpError).data?.reason).toBe('rate_limited');
    });
  });

  describe('grouped counts (#272)', () => {
    const SPONSOR: GroupField = {
      piece: 'LeadSponsorName',
      path: 'protocolSection.sponsorCollaboratorsModule.leadSponsor.name',
    };
    const PHASE: GroupField = {
      piece: 'Phase',
      path: 'protocolSection.designModule.phases',
      multiValued: true,
    };

    interface PageRequest {
      /** Milliseconds from `servePages` to the request's start. */
      at: number;
      /** Its place among the requests sent, from 1. */
      nth: number;
      params: URLSearchParams;
      term: string;
    }
    interface PageRule {
      latencyMs?: number;
      /** Sent in place of the page. */
      response?: unknown;
      /** Studies the page lacks. */
      short?: number;
    }
    interface Outcome {
      /** Milliseconds from the call to its end. */
      at: number;
      err?: McpError;
      value?: Awaited<ReturnType<ClinicalTrialsService['groupStudies']>>;
    }

    /** Studies `from` to `from + n` of a cohort: three sponsors in turn, and a phase on every other one. */
    const studies = (from: number, n: number) =>
      Array.from({ length: Math.max(0, n) }, (_, i) => ({
        protocolSection: {
          sponsorCollaboratorsModule: { leadSponsor: { name: `Sponsor ${(from + i) % 3}` } },
          designModule: (from + i) % 2 === 0 ? { phases: ['PHASE2', 'PHASE3'] } : {},
        },
      }));

    /**
     * Page a cohort as ClinicalTrials.gov does, its size read from a query such
     * as `n3000`: 0.7 s a page, the total on the first page alone, and a token on
     * every full page, the last one included. `rule` changes one request's answer.
     */
    function servePages(rule: (request: PageRequest) => PageRule | undefined = () => undefined) {
      const sent: PageRequest[] = [];
      const origin = Date.now();
      mockFetch.mockImplementation((target: string | URL, init?: RequestInit) => {
        const params = new URL(String(target)).searchParams;
        const term = params.get('query.term') ?? '';
        const request = { at: Date.now() - origin, nth: sent.length + 1, params, term };
        sent.push(request);
        const { latencyMs = 700, response, short = 0 } = rule(request) ?? {};
        const total = Number(term.slice(1));
        const size = Number(params.get('pageSize'));
        const from = Number(params.get('pageToken') ?? 0);
        const length = Math.min(size, total - from);
        const page = jsonResponse({
          ...(params.has('countTotal') ? { totalCount: total } : {}),
          studies: studies(from, length - short),
          ...(length === size ? { nextPageToken: String(from + size) } : {}),
        });
        return new Promise((resolve, reject) => {
          const timer = setTimeout(() => resolve(response ?? page), latencyMs);
          init?.signal?.addEventListener(
            'abort',
            () => {
              clearTimeout(timer);
              reject(init.signal?.reason);
            },
            { once: true },
          );
        });
      });
      return sent;
    }

    const make = (requestTimeoutMs = 30_000) =>
      new ClinicalTrialsService({ ...testConfig, requestTimeoutMs }, fastOptions);

    /** Group `size` studies by sponsor, asking `delayMs` from now, and note how and when that call ends. */
    async function group(
      s: ClinicalTrialsService,
      size: number,
      { ctx = createMockContext(), delayMs = 0, fields = [SPONSOR], limit = 25 } = {},
    ): Promise<Outcome> {
      if (delayMs > 0) await new Promise((resolve) => setTimeout(resolve, delayMs));
      const origin = Date.now();
      return s.groupStudies({ queryTerm: `n${size}` }, fields, limit, ctx).then(
        (value) => ({ at: Date.now() - origin, value }),
        (err: McpError) => ({ at: Date.now() - origin, err }),
      );
    }

    /** Each call's end: the studies counted, or the reason it failed. */
    const ends = (outcomes: Outcome[]) =>
      outcomes.map(({ err, value }) => value?.totalCount ?? err?.data?.reason);

    /**
     * Three grouped counts at the ceiling, asked together of a service with
     * nothing under way: two finish and the third is refused for the 38 pages
     * ahead of it. Pages an earlier call left counted would change that.
     */
    async function expectFreeTurn(s: ClinicalTrialsService) {
      await vi.advanceTimersByTimeAsync(1000);
      const three = await advanceUntilSettled(Promise.all([1, 2, 3].map(() => group(s, 20_000))));
      expect(ends(three)).toEqual([20_000, 20_000, 'request_queue_full']);
      expect(three[2]?.err?.data?.retryAfter).toBe(38);
    }

    describe('the studies read', () => {
      it('reads every page once, each with the same criteria, and tallies all of them', async () => {
        const sent = servePages();

        const result = await advanceUntilSettled(
          make().groupStudies(
            {
              queryTerm: 'n15333',
              filterOverallStatus: ['COMPLETED'],
              filterAdvanced: 'AREA[Phase]PHASE2',
            },
            [SPONSOR, PHASE],
            2,
            createMockContext(),
          ),
        );

        expect(sent).toHaveLength(16);
        const criteria = {
          format: 'json',
          'query.term': 'n15333',
          'filter.overallStatus': 'COMPLETED',
          'filter.advanced': '(AREA[Phase]PHASE2) AND (NOT AREA[EnrollmentCount]99999999)',
          fields: 'LeadSponsorName|Phase',
          // The upstream page, not CT_MAX_PAGE_SIZE (100 here), which bounds what a caller gets.
          pageSize: '1000',
        };
        const [first, ...later] = sent.map(({ params }) => Object.fromEntries(params));
        expect(first).toEqual({ ...criteria, countTotal: 'true' });
        expect(later).toEqual(
          Array.from({ length: 15 }, (_, i) => ({ ...criteria, pageToken: `${(i + 1) * 1000}` })),
        );
        expect(result).toEqual({
          totalCount: 15_333,
          breakdowns: [
            {
              field: 'LeadSponsorName',
              distinctValues: 3,
              missingCount: 0,
              otherCount: 5111,
              groups: [
                { value: 'Sponsor 0', count: 5111 },
                { value: 'Sponsor 1', count: 5111 },
              ],
            },
            {
              field: 'Phase',
              multiValued: true,
              distinctValues: 2,
              missingCount: 7666,
              otherCount: 0,
              groups: [
                { value: 'PHASE2', count: 7667 },
                { value: 'PHASE3', count: 7667 },
              ],
            },
          ],
        });
      });

      it.each([
        [0, 1],
        [1, 1],
        [1000, 1],
        [1001, 2],
        [3000, 3],
        [20_000, 20],
      ])(
        'reads %i studies in %i requests, a token on a full last page or not',
        async (size, requests) => {
          const sent = servePages();

          const { value } = await advanceUntilSettled(group(make(), size));

          expect(sent).toHaveLength(requests);
          expect(value?.totalCount).toBe(size);
          const counted = value?.breakdowns[0]?.groups.reduce((sum, { count }) => sum + count, 0);
          expect(counted).toBe(size);
        },
      );

      it('leaves the sentinel filter out when unknown enrollment is included', async () => {
        const sent = servePages();

        await advanceUntilSettled(
          make().groupStudies(
            { queryTerm: 'n5', includeUnknownEnrollment: true },
            [SPONSOR],
            25,
            createMockContext(),
          ),
        );

        expect(sent[0]?.params.has('filter.advanced')).toBe(false);
      });

      it('refuses one study past the ceiling on the first page, with the total', async () => {
        const sent = servePages();

        const { err } = await advanceUntilSettled(group(make(), 20_001));

        expect(sent).toHaveLength(1);
        expect(err).toMatchObject({
          code: JsonRpcErrorCode.ValidationError,
          message: '20001 studies match, and groupBy reads at most 20000.',
          data: { reason: 'cohort_too_large', totalCount: 20_001, maxStudies: 20_000 },
        });
      });

      describe('at most 300,000 distinct values, all fields together', () => {
        /** A page of 1,000 studies that hold 150 values each, half per field, none held twice; `extra` goes to the first. */
        const wide = (page: number, extra: string[] = []) =>
          jsonResponse({
            totalCount: 3000,
            nextPageToken: String((page + 1) * 1000),
            studies: Array.from({ length: 1000 }, (_, i) => {
              const values = (kind: string) =>
                Array.from({ length: 75 }, (_, n) => `${kind} ${page}-${i}-${n}`);
              return {
                protocolSection: {
                  designModule: { phases: [...values('phase'), ...(i === 0 ? extra : [])] },
                  conditionsModule: { conditions: values('condition') },
                },
              };
            }),
          });
        const CONDITION: GroupField = {
          piece: 'Condition',
          path: 'protocolSection.conditionsModule.conditions',
          multiValued: true,
        };
        const fields = [PHASE, CONDITION];

        it('counts exactly that many', async () => {
          // The last page repeats the second's values.
          servePages(({ nth }) => ({ response: wide(Math.min(nth, 2) - 1) }));

          const { value } = await advanceUntilSettled(group(make(), 3000, { fields, limit: 1 }));

          expect(value?.breakdowns.map(({ distinctValues }) => distinctValues)).toEqual([
            150_000, 150_000,
          ]);
        });

        it('stops at the page that passes it, and gives its turn back', async () => {
          const sent = servePages(({ nth, term }) =>
            term === 'n3000' && nth < 3
              ? { response: wide(nth - 1, nth === 2 ? ['one more'] : []) }
              : undefined,
          );
          const s = make();

          const { err } = await advanceUntilSettled(group(s, 3000, { fields }));

          expect(sent).toHaveLength(2);
          expect(err).toMatchObject({
            code: JsonRpcErrorCode.ValidationError,
            message:
              'Phase and Condition hold more than 300000 distinct values among the 3000 studies matching.',
            data: { reason: 'cohort_too_large', totalCount: 3000, maxValues: 300_000 },
          });
          await expectFreeTurn(s);
        });
      });
    });

    describe('pages that do not add up', () => {
      const tokenRefusals = [
        [
          'an outdated token',
          textResponse(
            'The data have probably changed while you were paginating. Please restart from the first page.',
          ),
        ],
        ['a malformed token', textResponse('Incorrect pageToken format')],
      ] as const;

      it.each(tokenRefusals)('fails as cohort_changed on %s', async (_label, response) => {
        const s = make();
        servePages(({ nth }) => (nth === 3 ? { response } : undefined));

        const { err, value } = await advanceUntilSettled(group(s, 5000));

        expect(value).toBeUndefined();
        expect(err).toMatchObject({
          code: JsonRpcErrorCode.ServiceUnavailable,
          message:
            "ClinicalTrials.gov's data changed while its studies were being read: 2000 of 5000 were read, so no groups are given.",
          data: { reason: 'cohort_changed' },
        });
        servePages();
        await expectFreeTurn(s);
      });

      it.each([
        ['a page in the middle', 5000, 2, 4996, 5],
        ['the last page', 2500, 3, 2496, 3],
        ['a lone page', 300, 1, 296, 1],
      ])(
        'fails as cohort_changed when %s is four studies short',
        async (_label, size, nth, read, requests) => {
          const s = make();
          const sent = servePages((request) => (request.nth === nth ? { short: 4 } : undefined));

          const { err, value } = await advanceUntilSettled(group(s, size));

          expect(value).toBeUndefined();
          expect(sent).toHaveLength(requests);
          expect(err?.data).toEqual({ reason: 'cohort_changed' });
          expect(err?.message).toContain(`${read} of ${size} were read`);
          servePages();
          await expectFreeTurn(s);
        },
      );

      it('says so at once when no page follows a short first one, whoever has the turn', async () => {
        const s = make();
        servePages(({ term }) => (term === 'n300' ? { short: 4 } : undefined));
        const ahead = [group(s, 20_000), group(s, 20_000)];

        const { at, err } = await advanceUntilSettled(group(s, 300, { delayMs: 3000 }));

        expect(err?.data?.reason).toBe('cohort_changed');
        expect(at).toBeLessThan(3000);
        await advanceUntilSettled(Promise.all(ahead));
      });
    });

    describe('a walk that meets trouble', () => {
      const withoutJitter = async <T>(run: () => Promise<T>): Promise<T> => {
        const jitter = vi.spyOn(Math, 'random').mockReturnValue(0);
        try {
          return await run();
        } finally {
          jitter.mockRestore();
        }
      };

      it('retries one page and goes on', async () => {
        const sent = servePages(({ nth }) =>
          nth === 10 ? { response: jsonResponse(null, 429) } : undefined,
        );

        const { value } = await withoutJitter(() => advanceUntilSettled(group(make(), 20_000)));

        expect(value?.totalCount).toBe(20_000);
        expect(sent).toHaveLength(21);
        expect(sent[10]?.params.get('pageToken')).toBe(sent[9]?.params.get('pageToken'));
      });

      it('ends at the budget without groups when a page hangs, and frees its turn', async () => {
        const s = make();
        servePages(({ nth }) => (nth >= 5 ? { latencyMs: 60_000 } : undefined));

        const { at, err, value } = await withoutJitter(() => advanceUntilSettled(group(s, 20_000)));

        expect(value).toBeUndefined();
        expect(err?.data).toMatchObject({ reason: 'retry_deadline_exceeded', deadlineMs: 50_000 });
        expect(at).toBe(50_000);
        servePages();
        await expectFreeTurn(s);
      });

      it('reports an outage as what it is, and frees its turn', async () => {
        const s = make();
        servePages(({ nth }) => (nth >= 2 ? { response: jsonResponse(null, 503) } : undefined));

        const { err } = await withoutJitter(() => advanceUntilSettled(group(s, 3000)));

        expect(err?.data?.reason).toBe('upstream_unavailable');
        servePages();
        await expectFreeTurn(s);
      });

      // 19 more pages and an answer take 19.5 s, and the first page answers 0.7 s after it is asked for.
      it.each([
        ['reads the rest when the budget left just holds it', 29_800, 20, undefined],
        [
          'refuses the rest at once when it does not, naming the budget and no queue',
          29_801,
          1,
          { reason: 'retry_deadline_exceeded', deadlineMs: 50_000, path: '/studies' },
        ],
      ])('%s', async (_label, usedMs, requests, data) => {
        const s = make();
        servePages(() => ({ latencyMs: 0 }));
        const ctx = createMockContext();
        await advanceUntilSettled(s.countStudies({ queryTerm: 'n1' }, ctx));
        await vi.advanceTimersByTimeAsync(usedMs);
        const sent = servePages();

        const { err } = await advanceUntilSettled(group(s, 20_000, { ctx }));

        expect(sent).toHaveLength(requests);
        expect(err?.data).toEqual(data);
      });
    });

    describe('one walk at a time', () => {
      it.each([
        [3, [21_700, 40_700]],
        [10, [28_700, 47_700]],
      ])(
        'finishes two of %i at the ceiling, and refuses each other after one request',
        async (calls, finishedAt) => {
          const sent = servePages();
          const s = make();

          const all = await advanceUntilSettled(
            Promise.all(Array.from({ length: calls }, () => group(s, 20_000))),
          );

          expect(all.slice(0, 2).map(({ at, value }) => [at, value?.totalCount])).toEqual(
            finishedAt.map((at) => [at, 20_000]),
          );
          for (const [i, { at, err }] of all.entries()) {
            if (i < 2) continue;
            // Its first page answers 0.7 s after its slot, one a second.
            expect(at).toBe(i * 1000 + 700);
            expect(err).toMatchObject({
              code: JsonRpcErrorCode.RateLimited,
              data: { path: '/studies', reason: 'request_queue_full', retryAfter: 38 },
            });
          }
          expect(sent).toHaveLength(calls + 38);
        },
      );

      it('answers a set of one page, and a plain count, without waiting for the turn', async () => {
        servePages();
        const s = make();
        const walk = group(s, 20_000);
        const small = group(s, 900, { delayMs: 3000 });
        const plain = (async () => {
          await new Promise((resolve) => setTimeout(resolve, 8000));
          const origin = Date.now();
          await s.countStudies({ queryTerm: 'n5' }, createMockContext());
          return Date.now() - origin;
        })();

        const [first, second, countMs] = await advanceUntilSettled(
          Promise.all([walk, small, plain]),
        );

        expect(ends([first, second])).toEqual([20_000, 900]);
        expect(second.at).toBeLessThanOrEqual(2700);
        expect(countMs).toBeLessThanOrEqual(2700);
      });

      it('takes the walks in the order they asked', async () => {
        const sent = servePages();
        const s = make();

        await advanceUntilSettled(
          Promise.all([
            group(s, 4000),
            group(s, 9000, { delayMs: 100 }),
            group(s, 2000, { delayMs: 200 }),
          ]),
        );

        const later = sent.filter(({ params }) => params.has('pageToken')).map(({ term }) => term);
        expect(later).toEqual([
          ...Array.from({ length: 3 }, () => 'n4000'),
          ...Array.from({ length: 8 }, () => 'n9000'),
          'n2000',
        ]);
      });

      it('refuses a waiting walk once the one ahead has run too slowly to leave it time', async () => {
        const s = make();
        const sent = servePages(() => ({ latencyMs: 2400 }));

        const [slow, waiting] = await advanceUntilSettled(
          Promise.all([group(s, 20_000), group(s, 10_000, { delayMs: 1000 })]),
        );

        expect(slow.value?.totalCount).toBe(20_000);
        // Its nine pages and an answer need the last 9.5 s of its budget, and 17
        // of the 20 pages ahead are read by then, at 41.5 s.
        expect(waiting.at).toBe(40_500);
        expect(waiting.err?.data).toEqual({
          path: '/studies',
          reason: 'request_queue_full',
          retryAfter: 3,
        });
        expect(sent.filter(({ term }) => term === 'n10000')).toHaveLength(1);
      });

      it.each([
        ['waiting', 1],
        ['running', 0],
      ])('frees the turn when a %s walk is cancelled', async (_state, cancelled) => {
        servePages();
        const s = make();
        const caller = new AbortController();
        const sizes = [20_000, 10_000, 10_000];
        setTimeout(() => caller.abort(), 6000);

        const all = await advanceUntilSettled(
          Promise.all(
            sizes.map((size, i) =>
              group(s, size, {
                delayMs: i * 100,
                ctx: createMockContext(i === cancelled ? { signal: caller.signal } : {}),
              }),
            ),
          ),
        );

        expect(all[cancelled]?.err?.message).toBe('Request cancelled by caller');
        expect(all[cancelled]?.at).toBe(6000 - cancelled * 100);
        expect(all.filter((_, i) => i !== cancelled).map(({ value }) => value?.totalCount)).toEqual(
          sizes.filter((_, i) => i !== cancelled),
        );
        await expectFreeTurn(s);
      });
    });

    describe('the names groupBy takes', () => {
      const node = (
        name: string,
        piece: string,
        type: string,
        rest: Partial<FieldNode> = {},
      ): FieldNode => ({ name, piece, type, sourceType: 'TEXT', ...rest });
      const struct = (name: string, piece: string, children: FieldNode[], type = piece) =>
        node(name, piece, type, { sourceType: 'STRUCT', children });

      /** Node fields verbatim from the live tree (2026-12-27), beside the ones RECORD_METADATA holds. */
      const metadata: FieldNode[] = [
        ...RECORD_METADATA,
        {
          name: 'protocolSection',
          children: [
            {
              name: 'statusModule',
              children: [
                struct(
                  'startDateStruct',
                  'StartDateStruct',
                  [
                    node('date', 'StartDate', 'PartialDate', { sourceType: 'DATE' }),
                    node('type', 'StartDateType', 'DateType'),
                  ],
                  'PartialDateStruct',
                ),
                struct(
                  'studyFirstPostDateStruct',
                  'StudyFirstPostDateStruct',
                  [node('date', 'StudyFirstPostDate', 'NormalizedDate', { sourceType: 'DATE' })],
                  'DateStruct',
                ),
              ],
            },
            struct('descriptionModule', 'DescriptionModule', [
              node('briefSummary', 'BriefSummary', 'markup', { sourceType: 'MARKUP' }),
              node('detailedDescription', 'DetailedDescription', 'markup', {
                sourceType: 'MARKUP',
              }),
            ]),
            struct('designModule', 'DesignModule', [
              node('phases', 'Phase', 'Phase[]', { altPieceNames: ['PHASE'] }),
              struct('enrollmentInfo', 'EnrollmentInfo', [
                node('count', 'EnrollmentCount', 'integer', { sourceType: 'NUMERIC' }),
                node('type', 'EnrollmentType', 'EnrollmentType'),
              ]),
            ]),
            {
              name: 'contactsLocationsModule',
              children: [
                {
                  name: 'locations',
                  type: 'Location[]',
                  children: [
                    node('country', 'LocationCountry', 'text', { altPieceNames: ['COUNTRY'] }),
                    node('geoPoint', 'LocationGeoPoint', 'GeoPoint'),
                  ],
                },
              ],
            },
          ],
        },
      ];

      const resolve = (names: string[], s = make(), ctx = createMockContext()) =>
        advanceUntilSettled(s.resolveGroupFields(names, ctx));
      const refusal = (names: string[]): Promise<McpError> =>
        resolve(names).then(
          () => {
            throw new Error('expected a rejection');
          },
          (err: McpError) => err,
        );

      beforeEach(() => {
        mockFetch.mockImplementation(() => Promise.resolve(jsonResponse(metadata)));
      });

      it.each([
        ['LeadSponsorName'],
        ['leadsponsorname'],
        ['sponsor'],
        ['LEAD-SPONSOR'],
        ['protocolSection.sponsorCollaboratorsModule.leadSponsor.name'],
        ['PROTOCOLSECTION.sponsorCollaboratorsModule.leadsponsor.name'],
      ])('reads %s as LeadSponsorName', async (name) => {
        expect(await resolve([name])).toEqual([SPONSOR]);
      });

      it.each([
        ['country', 'LocationCountry', { multiValued: true }],
        ['city', 'LocationCity', { multiValued: true }],
        ['phase', 'Phase', { multiValued: true }],
        ['Recruitment Status', 'OverallStatus', {}],
        // The alt name as written; the group Collaborator has it only in another case.
        ['COLLABORATOR', 'CollaboratorName', { multiValued: true }],
        ['INTERVENTION', 'InterventionName', { multiValued: true }],
        ['StartDate', 'StartDate', { interval: 'year' }],
        ['StartYear', 'StartDate', { interval: 'year' }],
        ['startyear', 'StartDate', { interval: 'year' }],
        ['StudyFirstPostYear', 'StudyFirstPostDate', { interval: 'year' }],
        ['LastUpdatePostYear', 'LastUpdatePostDate', { interval: 'year' }],
      ])('reads %s as %s', async (name, piece, grouping) => {
        const [field, ...others] = await resolve([name]);

        expect(others).toEqual([]);
        expect(field).toEqual({ piece, path: expect.any(String), ...grouping });
      });

      it('gives a field named twice one place, in the order first named', async () => {
        const fields = await resolve(['StartYear', 'sponsor', 'StartDate', 'LeadSponsorName']);

        expect(fields.map(({ piece }) => piece)).toEqual(['StartDate', 'LeadSponsorName']);
      });

      it.each([
        [
          'EnrollmentCount',
          "groupBy cannot use 'EnrollmentCount': it is a number; count ranges of it instead, one call each, as advancedFilter AREA[EnrollmentCount]RANGE[100, 499] does.",
        ],
        [
          'BriefSummary',
          "groupBy cannot use 'BriefSummary': it is free text, which rarely repeats between studies; count the studies with a word in it instead, one call each, as advancedFilter AREA[BriefSummary]funding does.",
        ],
        [
          'nctid',
          'groupBy cannot use \'NCTId\': it holds NCT IDs, which identify single studies; list them instead, as clinicaltrials_search_studies with fields=["NCTId"] does.',
        ],
        [
          'LocationGeoPoint',
          "groupBy cannot use 'LocationGeoPoint': it holds coordinates; group by LocationCity, LocationState, or LocationCountry instead.",
        ],
        [
          'LeadSponsor',
          "'LeadSponsor' is a group of fields; group by one of its leaf pieces: 'LeadSponsorName', 'LeadSponsorClass'.",
        ],
        [
          'collaborator',
          "'Collaborator' is a group of fields; group by one of its leaf pieces: 'CollaboratorName', 'CollaboratorClass'.",
        ],
        // Only a leaf that can be grouped by is offered: EnrollmentCount is a number.
        [
          'EnrollmentInfo',
          "'EnrollmentInfo' is a group of fields; group by one of its leaf pieces: 'EnrollmentType'.",
        ],
        [
          'DescriptionModule',
          "'DescriptionModule' is a group of fields, and groupBy can use none of its leaf pieces: 'BriefSummary', 'DetailedDescription'.",
        ],
        [
          'SponsorCollaboratorsModule',
          '\'SponsorCollaboratorsModule\' holds only groups of fields; call clinicaltrials_get_field_definitions with mode="drill" and path="protocolSection.sponsorCollaboratorsModule" to find its leaf pieces.',
        ],
        [
          'status',
          "'status' is not a field of the study record, and groupBy takes no index-only piece such as NumLocations. Did you mean 'OverallStatus', 'LocationStatus'?",
        ],
        [
          'year',
          "'year' is not a field of the study record, and groupBy takes no index-only piece such as NumLocations. Name one such as LeadSponsorName, LocationCountry, Phase, or StartDate, which groups by year.",
        ],
        [
          'constructor',
          "'constructor' is not a field of the study record, and groupBy takes no index-only piece such as NumLocations. Name one such as LeadSponsorName, LocationCountry, Phase, or StartDate, which groups by year.",
        ],
      ])('refuses %s, naming what to use instead', async (name, message) => {
        const err = await refusal([name]);

        expect(err.message).toBe(message);
        expect(err).toMatchObject({
          code: JsonRpcErrorCode.ValidationError,
          data: {
            reason: 'field_invalid',
            invalid: [name],
            recovery: { hint: expect.stringMatching(/^Give groupBy leaf pieces /) },
          },
        });
      });

      it('never suggests a field it would refuse', async () => {
        const { message } = await refusal(['Enrollment']);

        expect(message).toContain("Did you mean 'EnrollmentType'?");
      });

      it('names every refused field in one error, and marks each argument to send back', async () => {
        const err = await refusal(['EnrollmentCount', 'Phase', 'NumLocations', 'BriefSummary']);

        expect(err.data?.invalid).toEqual(['EnrollmentCount', 'NumLocations', 'BriefSummary']);
        expect(err.message).toMatch(
          /^groupBy cannot use 'EnrollmentCount'.* 'NumLocations' is not/,
        );
        expect(err.message).toMatch(/groupBy cannot use 'BriefSummary': [^']+ does\.$/);
        expect(err.literals).toEqual([
          'AREA[EnrollmentCount]RANGE[100, 499]',
          'AREA[BriefSummary]funding',
        ]);
      });

      it('reads the metadata once, and no index-only tier for a name it does not know', async () => {
        const s = make();
        await resolve(['LeadSponsorName'], s);
        await expect(resolve(['NumLocations'], s)).rejects.toThrow();

        expect(mockFetch.mock.calls.map(([url]) => new URL(String(url)).search)).toEqual([
          '?includeHistoricOnly=true',
        ]);
      });

      it('reads the metadata again when the first read fails, and keeps it for later calls', async () => {
        const s = make();
        mockFetch.mockImplementationOnce(() => Promise.resolve(jsonResponse(null, 503)));

        expect(await resolve(['sponsor'], s)).toEqual([SPONSOR]);
        expect(await resolve(['LeadSponsorName'], s)).toEqual([SPONSOR]);
        expect(mockFetch).toHaveBeenCalledTimes(2);
      });

      it('fails rather than guess when the metadata cannot be read', async () => {
        mockFetch.mockImplementation(() => Promise.resolve(jsonResponse(null, 503)));

        const err = await refusal(['LeadSponsorName']);

        expect(err.data?.reason).toBe('upstream_unavailable');
      });

      it("ends on the caller's cancellation without a second read", async () => {
        const caller = new AbortController();
        mockFetch.mockImplementation(() => {
          caller.abort();
          return Promise.resolve(jsonResponse(null, 503));
        });

        await expect(
          resolve(['LeadSponsorName'], make(), createMockContext({ signal: caller.signal })),
        ).rejects.toThrow('Request cancelled by caller');
        expect(mockFetch).toHaveBeenCalledTimes(1);
      });
    });
  });

  describe('getStudy', () => {
    it('fetches a single study by NCT ID', async () => {
      const study = { protocolSection: { identificationModule: { nctId: 'NCT12345678' } } };
      mockFetch.mockResolvedValue(jsonResponse(study));

      const ctx = createMockContext();
      const result = await service.getStudy('NCT12345678', ctx);

      expect(result).toEqual(study);
      const calledUrl = new URL(mockFetch.mock.calls[0]![0] as string);
      expect(calledUrl.pathname).toBe('/v2/studies/NCT12345678');
    });

    it('throws McpError with NotFound on 404', async () => {
      mockFetch.mockResolvedValue(jsonResponse(null, 404));

      const err = await service
        .getStudy('NCT12345678', createMockContext())
        .catch((e: unknown) => e);
      expect(err).toBeInstanceOf(McpError);
      expect((err as McpError).code).toBe(JsonRpcErrorCode.NotFound);
      expect((err as McpError).message).toContain('not found');
    });

    it('URL-encodes the NCT ID', async () => {
      mockFetch.mockResolvedValue(jsonResponse({ protocolSection: {} }));
      const ctx = createMockContext();

      await service.getStudy('NCT12345678', ctx);

      const calledUrl = new URL(mockFetch.mock.calls[0]![0] as string);
      expect(calledUrl.pathname).toContain('NCT12345678');
    });
  });

  // Record bodies as /studies/{nctId}?fields=NCTId,LargeDocumentModule answered them (2026-12-27).
  describe('getStudyDocuments (#271)', () => {
    const protocol = {
      typeAbbrev: 'Prot',
      hasProtocol: true,
      hasSap: false,
      hasIcf: false,
      label: 'Study Protocol',
      date: '2021-10-04',
      uploadDate: '2023-01-19T15:00',
      filename: 'Prot_000.pdf',
      size: 4878676,
    };
    const analysisPlan = {
      typeAbbrev: 'SAP',
      hasProtocol: false,
      hasSap: true,
      hasIcf: false,
      label: 'Statistical Analysis Plan',
      date: '2021-09-28',
      uploadDate: '2023-01-19T15:01',
      filename: 'SAP_001.pdf',
      size: 8100911,
    };
    const record = (nctId: string, largeDocs?: unknown[]) => ({
      protocolSection: { identificationModule: { nctId } },
      ...(largeDocs ? { documentSection: { largeDocumentModule: { largeDocs } } } : {}),
    });

    it('lists the documents in record order, each with where its file is served', async () => {
      mockFetch.mockResolvedValue(jsonResponse(record('NCT04184622', [protocol, analysisPlan])));

      expect(await service.getStudyDocuments('NCT04184622', createMockContext())).toEqual({
        nctId: 'NCT04184622',
        documents: [
          {
            ...protocol,
            downloadUrl: 'https://cdn.clinicaltrials.gov/large-docs/22/NCT04184622/Prot_000.pdf',
          },
          {
            ...analysisPlan,
            downloadUrl: 'https://cdn.clinicaltrials.gov/large-docs/22/NCT04184622/SAP_001.pdf',
          },
        ],
      });
      const calledUrl = new URL(mockFetch.mock.calls[0]![0] as string);
      expect(calledUrl.pathname).toBe('/v2/studies/NCT04184622');
      expect(calledUrl.searchParams.get('fields')).toBe('NCTId,LargeDocumentModule');
    });

    it('answers a previous ID with the current one, where the files are', async () => {
      mockFetch.mockResolvedValue(jsonResponse(record('NCT00756652', [protocol])));

      const { documents, nctId } = await service.getStudyDocuments(
        'NCT00495534',
        createMockContext(),
      );
      expect(nctId).toBe('NCT00756652');
      expect(documents.map(({ downloadUrl }) => downloadUrl)).toEqual([
        'https://cdn.clinicaltrials.gov/large-docs/52/NCT00756652/Prot_000.pdf',
      ]);
    });

    it('answers a study with nothing uploaded with no documents', async () => {
      mockFetch.mockResolvedValue(jsonResponse(record('NCT00000102')));

      expect(await service.getStudyDocuments('NCT00000102', createMockContext())).toEqual({
        nctId: 'NCT00000102',
        documents: [],
      });
    });

    it('leaves out an entry with no filename, which has no file to read', async () => {
      const { filename: _filename, ...unnamed } = protocol;
      mockFetch.mockResolvedValue(jsonResponse(record('NCT04184622', [unnamed, analysisPlan])));

      const { documents } = await service.getStudyDocuments('NCT04184622', createMockContext());
      expect(documents.map(({ filename }) => filename)).toEqual(['SAP_001.pdf']);
    });

    it('reports an unknown study as study_not_found', async () => {
      mockFetch.mockResolvedValue(textResponse('NCT number NCT99999999 not found', 404));

      await expect(
        service.getStudyDocuments('NCT99999999', createMockContext()),
      ).rejects.toMatchObject({
        code: JsonRpcErrorCode.NotFound,
        data: { reason: 'study_not_found' },
      });
    });
  });

  describe('getStudiesBatch', () => {
    it('fetches multiple studies via searchStudies', async () => {
      const body = {
        studies: [{ nctId: 'NCT12345678' }, { nctId: 'NCT87654321' }],
      };
      mockFetch.mockResolvedValue(jsonResponse(body));

      const ctx = createMockContext();
      const result = await service.getStudiesBatch(['NCT12345678', 'NCT87654321'], ctx);

      expect(result).toHaveLength(2);
      const calledUrl = new URL(mockFetch.mock.calls[0]![0] as string);
      expect(calledUrl.searchParams.get('filter.ids')).toBe('NCT12345678|NCT87654321');
    });

    it('sets pageSize to match nctIds count', async () => {
      mockFetch.mockResolvedValue(jsonResponse({ studies: [] }));
      const ctx = createMockContext();

      await service.getStudiesBatch(['NCT12345678', 'NCT87654321'], ctx);

      const calledUrl = new URL(mockFetch.mock.calls[0]![0] as string);
      expect(calledUrl.searchParams.get('pageSize')).toBe('2');
    });

    it('sizes the batch page to the ID count even past the page cap (#153)', async () => {
      // A page clamped below the ID count dropped every study past the cap, and
      // the results tool reported the missing ones as "Study not found".
      const smallCap = new ClinicalTrialsService({ ...testConfig, maxPageSize: 1 }, fastOptions);
      mockFetch.mockResolvedValue(jsonResponse({ studies: [] }));
      const ctx = createMockContext();

      await smallCap.getStudiesBatch(['NCT12345678', 'NCT87654321'], ctx);

      const calledUrl = new URL(mockFetch.mock.calls[0]![0] as string);
      expect(calledUrl.searchParams.get('pageSize')).toBe('2');
    });

    it('requests specific fields for batch', async () => {
      mockFetch.mockResolvedValue(jsonResponse({ studies: [] }));
      const ctx = createMockContext();

      await service.getStudiesBatch(['NCT12345678'], ctx);

      const calledUrl = new URL(mockFetch.mock.calls[0]![0] as string);
      const fields = calledUrl.searchParams.get('fields')!;
      expect(fields).toContain('NCTId');
      expect(fields).toContain('HasResults');
      expect(fields).toContain('ResultsSection');
      // Without it a record fetched under a previous (alias) ID comes back keyed
      // only by its canonical ID, with nothing tying it to the request (#127).
      expect(fields).toContain('NCTIdAlias');
    });

    it('sends a full 20-ID results batch in a 481-byte request target, nowhere near the limit (#163, #204)', async () => {
      // `/v2/studies` (11) + `?format=json` (12) + `&filter.ids=` (12) + 20 IDs
      // at 11 bytes with 19 `%7C` separators (277) + `&fields=` and ten
      // pieces joined by `%7C` (157) + `&pageSize=20` (12) = 481 of 8,177.
      mockFetch.mockResolvedValue(jsonResponse({ studies: [] }));
      const ctx = createMockContext();
      const batch = ids(20);

      await service.getStudiesBatch(batch, ctx);

      const calledUrl = new URL(mockFetch.mock.calls[0]![0] as string);
      expect(calledUrl.pathname.length + calledUrl.search.length).toBe(481);
      expect(calledUrl.searchParams.get('filter.ids')?.split('|')).toEqual(batch);
    });

    it('sends its fixed projection unchecked, reading no /studies/metadata (#192)', async () => {
      // The ten names never change, so checking them against the field index
      // costs a fresh server a metadata read before every first batch, and a
      // hung one the whole call.
      const validating = new ClinicalTrialsService(testConfig, {
        ...fastOptions,
        validateFieldsLocally: true,
      });
      mockFetch.mockResolvedValue(jsonResponse({ studies: [] }));

      await advanceUntilSettled(validating.getStudiesBatch(['NCT12345678'], createMockContext()));

      expect(mockFetch.mock.calls.map(([url]) => new URL(String(url)).pathname)).toEqual([
        '/v2/studies',
      ]);
      expect(new URL(String(mockFetch.mock.calls[0]![0])).searchParams.get('fields')).toBe(
        'NCTId|NCTIdAlias|BriefTitle|HasResults|ResultsSection|ReferencePMID|ReferenceType|ReferenceCitation|RetractionPMID|RetractionSource',
      );
    });
  });

  /**
   * ClinicalTrials.gov answers a request target (path plus query string) past
   * 8,177 bytes with HTTP 414, whichever parameter carries the bytes. An ID
   * list is fitted to what is left; every other over-long request maps to the
   * typed request_too_long reason.
   */
  describe('request length (#163)', () => {
    const sentUrl = (call = 0) => new URL(mockFetch.mock.calls[call]![0] as string);
    const sentIds = (call = 0) => sentUrl(call).searchParams.get('filter.ids')?.split('|');
    /** The request target as the upstream front end counts it. */
    const targetBytes = (url: URL) => url.pathname.length + url.search.length;

    /**
     * `/v2/studies` (11) + `?format=json` (12) + `&query.term=` (12) + the pad
     * + `&filter.ids=` (12) + 11 bytes per ID and 3 (`%7C`) between IDs comes
     * to 44 + pad + 14 × IDs, and 256 of the 8,177 bytes stay reserved for the
     * paging parameters. So n IDs fit while pad + 14n ≤ 7877.
     */
    const fitted = (pad: number, count: number) => ({
      queryTerm: 'a'.repeat(pad),
      filterIds: ids(count),
      includeUnknownEnrollment: true,
    });
    /** A second instance, so a test's second request never waits out the first one's pacer slot. */
    const another = () => new ClinicalTrialsService(testConfig, fastOptions);

    it('keeps the fitted ID slice when following an encoded token (#221)', async () => {
      const token = `${'t'.repeat(205)}+/=`;
      const params = { ...fitted(7737, 15), pageSize: 1000, countTotal: false };
      mockFetch.mockResolvedValueOnce(jsonResponse({ studies: [{}], nextPageToken: token }));
      mockFetch.mockResolvedValueOnce(jsonResponse({ studies: [{}] }));
      const first = await service.searchStudies(params, createMockContext());
      expect(first.nextPageToken).toBe(token);
      expect(first).not.toHaveProperty('continuationTooLong');
      const next = await another().searchStudies(
        { ...params, pageToken: first.nextPageToken },
        createMockContext(),
      );
      expect(targetBytes(sentUrl(1))).toBe(8177);
      expect(sentUrl(1).search).toContain(`&pageToken=${'t'.repeat(205)}%2B%2F%3D`);
      expect(sentIds(1)).toEqual(ids(10));
      expect(first.deferredIds).toEqual(ids(5, 10));
      expect(next.deferredIds).toEqual(first.deferredIds);
      expect(next).not.toHaveProperty('continuationTooLong');
      expect(mockFetch).toHaveBeenCalledTimes(2);
    });

    it.each([205, 206])(
      'replaces the incoming cursor with an encoded %i-character prefix (#221)',
      async (size) => {
        const nextPageToken = `${'t'.repeat(size)}+/=`;
        mockFetch.mockResolvedValue(jsonResponse({ studies: [{}], nextPageToken }));
        const result = await service.searchStudies(
          { ...fitted(7737, 15), pageSize: 1000, countTotal: false, pageToken: 'old' },
          createMockContext(),
        );
        expect(mockFetch).toHaveBeenCalledTimes(1);
        expect(result.deferredIds).toEqual(ids(5, 10));
        expect(result.studies).toEqual([{}]);
        expect(result.continuationTooLong).toBe(size === 206 ? true : undefined);
      },
    );

    it('sends the leading IDs that fit to the byte and returns the rest in order', async () => {
      mockFetch.mockResolvedValue(jsonResponse({ studies: [], totalCount: 0 }));
      const result = await service.searchStudies(fitted(7737, 15), createMockContext());

      expect(sentIds()).toEqual(ids(10));
      expect(result.deferredIds).toEqual(ids(5, 10));
    });

    it('fits one ID fewer once the other parameters grow by a byte', async () => {
      mockFetch.mockResolvedValue(jsonResponse({ studies: [], totalCount: 0 }));
      const result = await service.searchStudies(fitted(7738, 15), createMockContext());

      expect(sentIds()).toEqual(ids(9));
      expect(result.deferredIds).toEqual(ids(6, 9));
    });

    it('fits 563 of 1,000 IDs when nothing else is set, and defers nothing for 500', async () => {
      // 32 + 14n + 256 ≤ 8177 → n ≤ 563.
      mockFetch.mockResolvedValue(jsonResponse({ studies: [] }));
      const thousand = await service.searchStudies(
        { filterIds: ids(1000), includeUnknownEnrollment: true },
        createMockContext(),
      );
      const fiveHundred = await another().searchStudies(
        { filterIds: ids(500), includeUnknownEnrollment: true },
        createMockContext(),
      );

      expect(sentIds(0)).toEqual(ids(563));
      expect(thousand.deferredIds).toEqual(ids(437, 563));
      expect(sentIds(1)).toEqual(ids(500));
      expect(fiveHundred).not.toHaveProperty('deferredIds');
    });

    it('fits the same IDs on every page of a walk, whatever the paging parameters carry', async () => {
      mockFetch.mockResolvedValue(jsonResponse({ studies: [], totalCount: 0 }));
      const ctx = createMockContext();
      await service.searchStudies({ ...fitted(7737, 15), pageSize: 10, countTotal: true }, ctx);
      // The widest paging parameters the reserve covers: a 214-character token
      // beside pageSize=1000 and countTotal=false lands exactly on 8,177.
      const last = await another().searchStudies(
        { ...fitted(7737, 15), pageSize: 1000, countTotal: false, pageToken: 't'.repeat(214) },
        ctx,
      );

      expect(sentIds(1)).toEqual(sentIds(0));
      expect(last.deferredIds).toEqual(ids(5, 10));
      expect(targetBytes(sentUrl(1))).toBe(8177);
    });

    it('fits on the fields as given, so field normalization never moves the fit between pages', async () => {
      /**
       * Normalization strips 17 bytes from these fields — ten leading spaces
       * (each encoded `+`) and two legacy labels renamed to the shorter
       * OverallStatus — room for an eleventh ID were the fit measured after it.
       * A page whose metadata lookup succeeds sends the normalized names, one
       * whose lookup fails sends them as given, and both must query the same
       * IDs: with the fields as given, pad + 14n ≤ 7815 fits 10.
       */
      const metadata: FieldNode[] = [
        {
          name: 'protocolSection',
          children: [
            {
              name: 'identificationModule',
              children: [{ name: 'nctId', piece: 'NCTId', type: 'STRING' }],
            },
            {
              name: 'statusModule',
              children: [{ name: 'overallStatus', piece: 'OverallStatus', type: 'ENUM' }],
            },
          ],
        },
      ];
      mockFetch.mockImplementation((url: URL) =>
        Promise.resolve(
          String(url).includes('/studies/metadata')
            ? jsonResponse(metadata)
            : jsonResponse({ studies: [] }),
        ),
      );
      const params = {
        ...fitted(7675, 15),
        fields: ['          NCTId', 'recruitmentstatus', 'recruitingstatus'],
      };

      // The metadata fetch takes the normalizing instance's first request slot,
      // so its search waits out one gap on the fake clock.
      const normalizing = new ClinicalTrialsService(testConfig, {
        ...fastOptions,
        validateFieldsLocally: true,
      });
      await advanceUntilSettled(normalizing.searchStudies(params, createMockContext()));
      await service.searchStudies(params, createMockContext());

      const searches = mockFetch.mock.calls
        .map((c) => new URL(String(c[0])))
        .filter((u) => !u.pathname.endsWith('/metadata'));
      expect(searches.map((u) => u.searchParams.get('fields'))).toEqual([
        'NCTId|OverallStatus|OverallStatus',
        '          NCTId|recruitmentstatus|recruitingstatus',
      ]);
      expect(searches[0]?.searchParams.get('filter.ids')?.split('|')).toEqual(ids(10));
      expect(searches[1]?.searchParams.get('filter.ids')?.split('|')).toEqual(ids(10));
    });

    it.each([95, 96])(
      'checks a %i-byte cursor against the normalized one-ID exception (#221)',
      async (size) => {
        const nextPageToken = 't'.repeat(size);
        const params = {
          ...fitted(8000, 3),
          fields: ['protocolSection.identificationModule.nctId'],
        };
        const normalizing = new ClinicalTrialsService(testConfig, {
          ...fastOptions,
          validateFieldsLocally: true,
        });
        mockFetch.mockResolvedValueOnce(jsonResponse(structuredClone(RECORD_METADATA)));
        mockFetch.mockResolvedValueOnce(jsonResponse({ studies: [{}], nextPageToken }));
        mockFetch.mockResolvedValueOnce(jsonResponse({ studies: [] }));
        const first = await advanceUntilSettled(
          normalizing.searchStudies(params, createMockContext()),
        );
        expect(first.deferredIds).toEqual(ids(2, 1));
        expect(sentIds(1)).toEqual(ids(1));
        expect(sentUrl(1).searchParams.get('fields')).toBe('NCTId');
        // 8058 + &fields=NCTId (13) + &pageToken= (11) leaves exactly 95 bytes.
        expect(targetBytes(sentUrl(1))).toBe(8071);
        expect(first.continuationTooLong).toBe(size === 95 ? undefined : true);
        const replay = advanceUntilSettled(
          normalizing.searchStudies(
            { ...params, pageToken: first.nextPageToken },
            createMockContext(),
          ),
        );
        if (size === 95) {
          expect((await replay).deferredIds).toEqual(ids(2, 1));
          expect(sentIds(2)).toEqual(ids(1));
          expect(targetBytes(sentUrl(2))).toBe(8177);
        } else {
          await expect(replay).rejects.toMatchObject({
            data: { reason: 'request_too_long', requestBytes: 8178 },
          });
          expect(mockFetch).toHaveBeenCalledTimes(2);
        }
      },
    );

    it('uses the raw one-ID size when the field metadata is unavailable (#221)', async () => {
      const normalizing = new ClinicalTrialsService(testConfig, {
        ...fastOptions,
        validateFieldsLocally: true,
      });
      mockFetch.mockImplementation(() => Promise.resolve(textResponse('Unavailable', 503)));
      const params = {
        ...fitted(8000, 3),
        fields: ['protocolSection.identificationModule.nctId'],
        pageToken: 't'.repeat(95),
      };
      await expect(
        advanceUntilSettled(normalizing.searchStudies(params, createMockContext())),
      ).rejects.toMatchObject({ data: { reason: 'request_too_long', requestBytes: 8214 } });
      expect(mockFetch.mock.calls.map(([url]) => new URL(url).pathname)).toEqual([
        '/v2/studies/metadata',
      ]);
    });

    it('sends the first ID alone when the criteria leave no room for the paging reserve but the request fits', async () => {
      mockFetch.mockResolvedValue(jsonResponse({ studies: [], totalCount: 0 }));

      // One byte past the reserve's room for an ID, far inside the limit itself.
      const result = await service.searchStudies(fitted(7864, 3), createMockContext());

      expect(mockFetch).toHaveBeenCalledTimes(1);
      expect(sentIds()).toEqual(ids(1));
      expect(targetBytes(sentUrl())).toBe(7922);
      expect(result.deferredIds).toEqual(ids(2, 1));
    });

    it('keeps that one-ID fit on every page and fails request_too_long when a token runs the page past the limit', async () => {
      mockFetch.mockResolvedValue(jsonResponse({ studies: [], totalCount: 0 }));
      const ctx = createMockContext();

      // 8,058 bytes with one ID: a 100-character token still fits, a 200-character one does not.
      const short = await service.searchStudies(
        { ...fitted(8000, 3), pageToken: 't'.repeat(100) },
        ctx,
      );
      expect(sentIds()).toEqual(ids(1));
      expect(short.deferredIds).toEqual(ids(2, 1));

      const err = await another()
        .searchStudies({ ...fitted(8000, 3), pageToken: 't'.repeat(200) }, ctx)
        .catch((e: unknown) => e);
      expect(err).toBeInstanceOf(McpError);
      expect((err as McpError).data).toMatchObject({
        reason: 'request_too_long',
        requestBytes: 8269,
        maxRequestBytes: 8177,
      });
      expect(mockFetch).toHaveBeenCalledTimes(1);
    });

    it('fails request_too_long before any request when not even one ID fits the whole request', async () => {
      mockFetch.mockResolvedValue(jsonResponse({ studies: [], totalCount: 0 }));
      const ctx = createMockContext();

      const err = await service.searchStudies(fitted(8120, 3), ctx).catch((e: unknown) => e);
      expect(err).toBeInstanceOf(McpError);
      expect((err as McpError).code).toBe(JsonRpcErrorCode.ValidationError);
      expect((err as McpError).data).toMatchObject({
        reason: 'request_too_long',
        requestBytes: 8178,
        maxRequestBytes: 8177,
      });
      expect((err as McpError).message).toContain('None of the 3 NCT IDs');
      expect(mockFetch).not.toHaveBeenCalled();

      // A byte shorter, the first ID fits and the request goes out.
      const result = await another().searchStudies(fitted(8119, 3), ctx);
      expect(sentIds()).toEqual(ids(1));
      expect(targetBytes(sentUrl())).toBe(8177);
      expect(result.deferredIds).toEqual(ids(2, 1));
    });

    // `/v2/studies` (11) + `?format=json` (12) + `&query.cond=` (12) + `é` as
    // `%C3%A9` (6) = 41, so 8,136 more characters land on 8,177.
    it.each([
      [8136, true],
      [8137, false],
    ])(
      'searchFits measures the encoded request, sending none: é and %i letters, %s',
      (letters, fits) => {
        const queryCond = `é${'a'.repeat(letters)}`;
        expect(service.searchFits({ queryCond, includeUnknownEnrollment: true })).toBe(fits);
        expect(mockFetch).not.toHaveBeenCalled();
      },
    );

    const NGINX_414 =
      '<html>\r\n<head><title>414 Request-URI Too Large</title></head>\r\n<body>\r\n<center><h1>414 Request-URI Too Large</h1></center>\r\n<hr><center>nginx/1.26.2</center>\r\n</body>\r\n</html>\r\n';

    it('maps an upstream 414 to request_too_long carrying the request size, never the upstream body', async () => {
      mockFetch.mockResolvedValue(textResponse(NGINX_414, 414));
      const ctx = createMockContext();

      const err = await service
        .searchStudies({ queryTerm: 'a'.repeat(9000), includeUnknownEnrollment: true }, ctx)
        .catch((e: unknown) => e);

      expect(err).toBeInstanceOf(McpError);
      expect((err as McpError).code).toBe(JsonRpcErrorCode.ValidationError);
      // `/v2/studies` (11) + `?format=json` (12) + `&query.term=` (12) + 9,000.
      expect((err as McpError).data).toEqual({
        reason: 'request_too_long',
        requestBytes: 9035,
        maxRequestBytes: 8177,
      });
      expect((err as McpError).message).toContain('9035 bytes');
      expect((err as McpError).message).not.toContain('nginx');
      // A 414 is final: the same URL would fail the same way.
      expect(mockFetch).toHaveBeenCalledTimes(1);
    });

    it.each([
      [
        'countStudies',
        (s: ClinicalTrialsService) => s.countStudies({ queryTerm: 'a' }, createMockContext()),
      ],
      [
        'getFieldValues',
        (s: ClinicalTrialsService) => s.getFieldValues(['Phase'], createMockContext()),
      ],
    ] as const)('%s surfaces an upstream 414 as request_too_long', async (_name, call) => {
      mockFetch.mockResolvedValue(textResponse(NGINX_414, 414));
      const err = await call(service).catch((e: unknown) => e);

      expect(err).toBeInstanceOf(McpError);
      expect(((err as McpError).data as Record<string, unknown>).reason).toBe('request_too_long');
    });
  });

  /**
   * A sort by distance reads each site's coordinates, so under
   * `addSiteGeoPoint` a `fields` list that reaches the sites without them gets
   * LocationGeoPoint beside it, judged on the names as normalized and only when
   * the request carrying it fits.
   */
  describe('site coordinates for a distance sort (#217)', () => {
    /**
     * The slice of the live `/studies/metadata` tree (captured 2026-12-03) the
     * judgment reads: the sites, their contacts beneath them, and the central
     * contacts beside them under the same module.
     */
    const SITES_METADATA: FieldNode[] = [
      {
        name: 'protocolSection',
        piece: 'ProtocolSection',
        sourceType: 'STRUCT',
        type: 'ProtocolSection',
        children: [
          {
            name: 'identificationModule',
            piece: 'IdentificationModule',
            sourceType: 'STRUCT',
            type: 'IdentificationModule',
            children: [
              { name: 'nctId', piece: 'NCTId', sourceType: 'TEXT', type: 'nct' },
              { name: 'briefTitle', piece: 'BriefTitle', sourceType: 'TEXT', type: 'text' },
            ],
          },
          {
            name: 'contactsLocationsModule',
            piece: 'ContactsLocationsModule',
            sourceType: 'STRUCT',
            type: 'ContactsLocationsModule',
            children: [
              {
                name: 'centralContacts',
                piece: 'CentralContact',
                sourceType: 'STRUCT',
                type: 'Contact[]',
                children: [
                  { name: 'name', piece: 'CentralContactName', sourceType: 'TEXT', type: 'text' },
                ],
              },
              {
                name: 'locations',
                piece: 'Location',
                sourceType: 'STRUCT',
                type: 'Location[]',
                children: [
                  { name: 'facility', piece: 'LocationFacility', sourceType: 'TEXT', type: 'text' },
                  {
                    name: 'status',
                    piece: 'LocationStatus',
                    sourceType: 'TEXT',
                    type: 'RecruitmentStatus',
                  },
                  { name: 'city', piece: 'LocationCity', sourceType: 'TEXT', type: 'GeoName' },
                  { name: 'state', piece: 'LocationState', sourceType: 'TEXT', type: 'GeoName' },
                  { name: 'zip', piece: 'LocationZip', sourceType: 'TEXT', type: 'text' },
                  {
                    name: 'contacts',
                    piece: 'LocationContact',
                    sourceType: 'STRUCT',
                    type: 'Contact[]',
                    children: [
                      {
                        name: 'name',
                        piece: 'LocationContactName',
                        sourceType: 'TEXT',
                        type: 'text',
                      },
                      {
                        name: 'email',
                        piece: 'LocationContactEMail',
                        sourceType: 'TEXT',
                        type: 'text',
                      },
                    ],
                  },
                  {
                    name: 'geoPoint',
                    piece: 'LocationGeoPoint',
                    sourceType: 'FUNC GeoPoint(LocationCity, LocationState, LocationCountry)',
                    type: 'GeoPoint',
                  },
                ],
              },
            ],
          },
        ],
      },
    ];
    const PAGE = {
      studies: [{ protocolSection: { identificationModule: { nctId: 'NCT00635505' } } }],
    };
    const GEO = 'distance(47.6062,-122.3321,25mi)';

    /** Answer /studies/metadata with `metadata`, and every search with PAGE. */
    const serve = (metadata: unknown = jsonResponse(SITES_METADATA)) =>
      mockFetch.mockImplementation((url: string) =>
        Promise.resolve(
          new URL(url).pathname === '/v2/studies/metadata' ? metadata : jsonResponse(PAGE),
        ),
      );
    const searches = () =>
      mockFetch.mock.calls
        .map(([url]) => new URL(String(url)))
        .filter((url) => url.pathname === '/v2/studies');
    const sentFields = () => searches().map((url) => url.searchParams.get('fields'));
    const targetBytes = (url: URL) => url.pathname.length + url.search.length;
    /** A search on a validating instance of its own, its index read and search on the fake clock. */
    const search = (params: SearchStudiesParams) =>
      advanceUntilSettled(
        new ClinicalTrialsService(testConfig, {
          ...fastOptions,
          validateFieldsLocally: true,
        }).searchStudies(params, createMockContext()),
      );

    it('sends the fields as given when nothing asks for the coordinates', async () => {
      serve();
      const result = await search({ filterGeo: GEO, fields: ['NCTId', 'LocationCity'] });

      expect(sentFields()).toEqual(['NCTId|LocationCity']);
      expect(result).not.toHaveProperty('siteGeoPoint');
    });

    it.each([
      [
        'site leaves',
        ['NCTId', 'BriefTitle', 'LocationCity', 'LocationState', 'LocationStatus'],
        'NCTId|BriefTitle|LocationCity|LocationState|LocationStatus|LocationGeoPoint',
      ],
      [
        'a site leaf in lower case',
        ['nctid', 'locationcity'],
        'NCTId|LocationCity|LocationGeoPoint',
      ],
      ['a padded site leaf', ['  LocationFacility '], 'LocationFacility|LocationGeoPoint'],
      [
        'a site leaf as its metadata path',
        ['protocolSection.contactsLocationsModule.locations.city'],
        'LocationCity|LocationGeoPoint',
      ],
      [
        'a metadata path in upper case',
        ['PROTOCOLSECTION.CONTACTSLOCATIONSMODULE.LOCATIONS.ZIP'],
        'LocationZip|LocationGeoPoint',
      ],
      [
        'the site contacts group',
        ['NCTId', 'LocationContact'],
        'NCTId|LocationContact|LocationGeoPoint',
      ],
      [
        'a leaf under the site contacts',
        ['locationcontactemail'],
        'LocationContactEMail|LocationGeoPoint',
      ],
      [
        'a site contact leaf as its metadata path',
        ['protocolSection.contactsLocationsModule.locations.contacts.name'],
        'LocationContactName|LocationGeoPoint',
      ],
    ])('adds LocationGeoPoint beside %s', async (_label, fields, sent) => {
      serve();
      const result = await search({ filterGeo: GEO, fields, addSiteGeoPoint: true });

      expect(sentFields()).toEqual([sent]);
      expect(result.siteGeoPoint).toBe('added');
      expect(result.studies).toEqual(PAGE.studies);
    });

    it.each([
      ['LocationGeoPoint', ['NCTId', 'LocationGeoPoint'], 'NCTId|LocationGeoPoint'],
      ['the sites group', ['NCTId', 'Location'], 'NCTId|Location'],
      [
        'the module above the sites',
        ['NCTId', 'ContactsLocationsModule'],
        'NCTId|ContactsLocationsModule',
      ],
      ['the protocol section', ['NCTId', 'ProtocolSection'], 'NCTId|ProtocolSection'],
      [
        'LocationGeoPoint in lower case',
        ['locationcity', 'locationgeopoint'],
        'LocationCity|LocationGeoPoint',
      ],
      [
        'LocationGeoPoint as its metadata path',
        ['LocationCity', 'protocolSection.contactsLocationsModule.locations.geoPoint'],
        'LocationCity|LocationGeoPoint',
      ],
      [
        'a site leaf beside the module',
        ['LocationCity', 'ContactsLocationsModule'],
        'LocationCity|ContactsLocationsModule',
      ],
    ])(
      'adds nothing to a list naming %s, which carries the coordinates',
      async (_label, fields, sent) => {
        serve();
        const result = await search({ filterGeo: GEO, fields, addSiteGeoPoint: true });

        expect(sentFields()).toEqual([sent]);
        expect(result).not.toHaveProperty('siteGeoPoint');
      },
    );

    it.each([
      ['study-level leaves', ['NCTId', 'BriefTitle'], 'NCTId|BriefTitle'],
      [
        'a central contact beside the sites',
        ['CentralContact', 'centralcontactname'],
        'CentralContact|CentralContactName',
      ],
    ])('adds nothing to %s, which reach no site', async (_label, fields, sent) => {
      serve();
      const result = await search({ filterGeo: GEO, fields, addSiteGeoPoint: true });

      expect(sentFields()).toEqual([sent]);
      expect(result).not.toHaveProperty('siteGeoPoint');
    });

    it('adds nothing when the field index cannot be read, and sends the names as given', async () => {
      serve(jsonResponse(null, 403));
      const result = await search({
        filterGeo: GEO,
        fields: ['locationcity'],
        addSiteGeoPoint: true,
      });

      expect(sentFields()).toEqual(['locationcity']);
      expect(result).not.toHaveProperty('siteGeoPoint');
    });

    it('adds nothing when local field validation is off', async () => {
      serve();
      const result = await service.searchStudies(
        { filterGeo: GEO, fields: ['LocationCity'], addSiteGeoPoint: true },
        createMockContext(),
      );

      expect(sentFields()).toEqual(['LocationCity']);
      expect(result).not.toHaveProperty('siteGeoPoint');
    });

    /**
     * `/v2/studies` (11) + `?format=json` (12) + `&query.term=` (12) + the pad +
     * `&fields=LocationCity` (20) comes to 55 + pad, and `%7CLocationGeoPoint`
     * adds 19: the leaf rides while pad ≤ 8103.
     */
    const edge = (pad: number) => ({
      queryTerm: 'a'.repeat(pad),
      fields: ['LocationCity'],
      includeUnknownEnrollment: true,
      addSiteGeoPoint: true,
    });

    it.each([
      { pad: 8103, explicit: false, blocked: undefined },
      { pad: 8104, explicit: false, blocked: true },
      { pad: 8103, explicit: true, blocked: true },
    ])(
      'measures normalized fields without dropping requested coordinates (#221) $pad $explicit',
      async ({ pad, explicit, blocked }) => {
        answerInTurn(
          jsonResponse(SITES_METADATA),
          jsonResponse({ ...PAGE, nextPageToken: '12345678' }),
        );
        const fields = ['protocolSection.contactsLocationsModule.locations.city'];
        if (explicit) fields.push('LocationGeoPoint');
        const result = await search({ ...edge(pad), fields });
        expect(searches()).toHaveLength(1);
        expect(sentFields()).toEqual([
          pad === 8103 ? 'LocationCity|LocationGeoPoint' : 'LocationCity',
        ]);
        expect(result.continuationTooLong).toBe(blocked);
      },
    );

    it('adds the leaf when the request carrying it lands exactly on 8,177 bytes', async () => {
      serve();
      const result = await search(edge(8103));

      expect(sentFields()).toEqual(['LocationCity|LocationGeoPoint']);
      expect(targetBytes(searches()[0]!)).toBe(8177);
      expect(result.siteGeoPoint).toBe('added');
    });

    it('sends the request without the leaf a byte past that, and returns its page', async () => {
      serve();
      const result = await search(edge(8104));

      expect(sentFields()).toEqual(['LocationCity']);
      expect(targetBytes(searches()[0]!)).toBe(8159);
      expect(result.siteGeoPoint).toBe('no_room');
      expect(result.studies).toEqual(PAGE.studies);
    });

    it("measures the page's own request, its paging parameters included", async () => {
      serve();
      // `&pageSize=10` (12) takes the pad's place; `&pageToken=t` (12) then leaves no room.
      const first = await search({ ...edge(8091), pageSize: 10 });
      const next = await search({ ...edge(8091), pageSize: 10, pageToken: 't' });

      expect(sentFields()).toEqual(['LocationCity|LocationGeoPoint', 'LocationCity']);
      expect(searches().map(targetBytes)).toEqual([8177, 8170]);
      expect([first.siteGeoPoint, next.siteGeoPoint]).toEqual(['added', 'no_room']);
    });

    /**
     * The ID fit measures the fields as given, before the leaf: with
     * `&fields=LocationCity` (20) beside a 7,717-byte pad, pad + 20 + 14n ≤ 7877
     * fits 10 of 15 IDs, where measuring the leaf too would fit 8.
     */
    it('defers the same IDs with the leaf as without it', async () => {
      serve();
      const params = {
        queryTerm: 'a'.repeat(7717),
        filterIds: ids(15),
        fields: ['LocationCity'],
        includeUnknownEnrollment: true,
      };
      const plain = await search(params);
      const withLeaf = await search({ ...params, addSiteGeoPoint: true });

      const sentIds = searches().map((url) => url.searchParams.get('filter.ids')?.split('|'));
      expect(sentIds).toEqual([ids(10), ids(10)]);
      expect([plain.deferredIds, withLeaf.deferredIds]).toEqual([ids(5, 10), ids(5, 10)]);
      expect(sentFields()).toEqual(['LocationCity', 'LocationCity|LocationGeoPoint']);
      expect(withLeaf.siteGeoPoint).toBe('added');
    });

    it('keeps the one-ID fit on a page whose token leaves no room for the leaf', async () => {
      serve();
      // 8,078 bytes with one ID and `&fields=LocationCity`; an 80-character token brings it to 8,169.
      const result = await search({
        queryTerm: 'a'.repeat(8000),
        filterIds: ids(3),
        fields: ['LocationCity'],
        includeUnknownEnrollment: true,
        addSiteGeoPoint: true,
        pageToken: 't'.repeat(80),
      });

      expect(searches()[0]!.searchParams.get('filter.ids')).toBe(ids(1)[0]);
      expect(result.deferredIds).toEqual(ids(2, 1));
      expect(sentFields()).toEqual(['LocationCity']);
      expect(targetBytes(searches()[0]!)).toBe(8169);
      expect(result.siteGeoPoint).toBe('no_room');
    });
  });

  /**
   * `fullRecordPageSize` marks a `fields` list that only trims records the
   * caller can also read whole: a request with no room for it goes out without
   * it, at that many studies a page at most, and is still one request (#252).
   *
   * `/v2/studies` (11) + `?format=json` (12) + `&query.term=` (12) + the pad +
   * `&fields=NCTId%7CBriefTitle` (26) + `&pageSize=1000` (14) comes to 75 + pad,
   * so the list rides while pad ≤ 8102.
   */
  describe('a fields list the request can do without (#252)', () => {
    const LIST = ['NCTId', 'BriefTitle'];
    const trimmed = (pad: number, rest: Partial<SearchStudiesParams> = {}) => ({
      queryTerm: 'a'.repeat(pad),
      fields: LIST,
      fixedFields: true,
      fullRecordPageSize: 200,
      includeUnknownEnrollment: true,
      pageSize: 1000,
      ...rest,
    });
    const searches = () => mockFetch.mock.calls.map(([url]) => new URL(String(url)));
    const sent = (call = 0) => {
      const url = searches()[call]!;
      return {
        bytes: url.pathname.length + url.search.length,
        fields: url.searchParams.get('fields'),
        ids: url.searchParams.get('filter.ids')?.split('|'),
        pageSize: url.searchParams.get('pageSize'),
      };
    };
    /** A second instance, so a test's second request never waits out the first one's pacer slot. */
    const another = () => new ClinicalTrialsService(testConfig, fastOptions);

    it('sends the list when the request carrying it lands exactly on 8,177 bytes', async () => {
      mockFetch.mockResolvedValue(jsonResponse({ studies: [{}] }));
      const result = await service.searchStudies(trimmed(8102), createMockContext());

      expect(sent()).toMatchObject({ bytes: 8177, fields: 'NCTId|BriefTitle', pageSize: '1000' });
      expect(result).not.toHaveProperty('fullRecords');
    });

    it('sends one request without it a byte past that, for 200 whole records', async () => {
      mockFetch.mockResolvedValue(jsonResponse({ studies: [{}] }));
      const result = await service.searchStudies(trimmed(8103), createMockContext());

      expect(mockFetch).toHaveBeenCalledTimes(1);
      expect(sent()).toMatchObject({ bytes: 8151, fields: null, pageSize: '200' });
      expect(result.fullRecords).toBe(true);
    });

    it('keeps a pageSize below the whole-record one', async () => {
      mockFetch.mockResolvedValue(jsonResponse({ studies: [{}] }));
      await service.searchStudies(trimmed(8140, { pageSize: 10 }), createMockContext());

      expect(sent()).toMatchObject({ fields: null, pageSize: '10' });
    });

    // Without the list, 35 + pad + `&pageSize=200` (13) + `&pageToken=` (11) leaves 16 bytes.
    it.each([
      [16, undefined],
      [17, true],
    ])(
      'measures the next page as it would go out: a %i-byte cursor, too long %s',
      async (size, tooLong) => {
        const nextPageToken = 't'.repeat(size);
        mockFetch.mockResolvedValueOnce(jsonResponse({ studies: [{}], nextPageToken }));
        mockFetch.mockResolvedValueOnce(jsonResponse({ studies: [{}] }));
        const first = await service.searchStudies(trimmed(8102), createMockContext());
        expect(first.continuationTooLong).toBe(tooLong);
        if (tooLong) return;

        const next = await another().searchStudies(
          trimmed(8102, { pageToken: nextPageToken }),
          createMockContext(),
        );
        expect(sent(1)).toMatchObject({ bytes: 8177, fields: null, pageSize: '200' });
        expect(next.fullRecords).toBe(true);
      },
    );

    it('reports the size without the list when even that request is too long', async () => {
      mockFetch.mockResolvedValue(textResponse('<html>414 Request-URI Too Large</html>', 414));
      const err = await service
        .searchStudies(trimmed(8200), createMockContext())
        .catch((e: unknown) => e);

      expect(err).toMatchObject({ data: { reason: 'request_too_long', requestBytes: 8248 } });
    });

    it('reads no /studies/metadata for the list', async () => {
      const validating = new ClinicalTrialsService(testConfig, {
        ...fastOptions,
        validateFieldsLocally: true,
      });
      mockFetch.mockResolvedValue(jsonResponse({ studies: [{}] }));
      await advanceUntilSettled(validating.searchStudies(trimmed(10), createMockContext()));

      expect(searches().map((url) => url.pathname)).toEqual(['/v2/studies']);
    });

    /**
     * Beside IDs the list is kept or dropped with the paging reserve held back
     * and the paging parameters left out, so every page decides alike: pad +
     * 14n ≤ 7851 with the list, and pad + 14n ≤ 7877 without it.
     */
    it.each([
      { pad: 7837, count: 1, fields: 'NCTId|BriefTitle', pageSize: '1000', full: undefined },
      { pad: 7838, count: 2, fields: null, pageSize: '200', full: true },
    ])(
      'queries the same $count of 5 IDs on every page beside a $pad-byte query',
      async ({ pad, count, fields, pageSize, full }) => {
        mockFetch.mockResolvedValue(jsonResponse({ studies: [{}] }));
        const params = trimmed(pad, { filterIds: ids(5), countTotal: false });
        const first = await service.searchStudies(params, createMockContext());
        const next = await another().searchStudies(
          { ...params, pageToken: 't'.repeat(214) },
          createMockContext(),
        );

        for (const call of [0, 1]) {
          expect(sent(call)).toMatchObject({ fields, ids: ids(count), pageSize });
        }
        expect(sent(1).bytes).toBeLessThanOrEqual(8177);
        for (const page of [first, next]) {
          expect(page.deferredIds).toEqual(ids(5 - count, count));
          expect(page.fullRecords).toBe(full);
        }
      },
    );

    it('drops the list, not an ID, on a page whose cursor outgrows the paging reserve', async () => {
      mockFetch.mockResolvedValue(jsonResponse({ studies: [{}] }));
      const result = await service.searchStudies(
        trimmed(7837, { filterIds: ids(5), countTotal: false, pageToken: 't'.repeat(215) }),
        createMockContext(),
      );

      expect(sent()).toMatchObject({ bytes: 8151, fields: null, ids: ids(1), pageSize: '200' });
      expect(result.deferredIds).toEqual(ids(4, 1));
      expect(result.fullRecords).toBe(true);
    });
  });

  /**
   * `identifyStudies` asks, beside `filterIds`, which study each record is.
   * NCTId and NCTIdAlias go out beside a `fields` list that lacks them, and
   * whatever was added comes off the records again (#247).
   */
  describe('which study each record is (#247)', () => {
    /** The slice of the live `/studies/metadata` tree these lists name (2026-12-22). */
    const METADATA: FieldNode[] = [
      {
        name: 'protocolSection',
        piece: 'ProtocolSection',
        sourceType: 'STRUCT',
        type: 'ProtocolSection',
        children: [
          {
            name: 'identificationModule',
            piece: 'IdentificationModule',
            sourceType: 'STRUCT',
            type: 'IdentificationModule',
            children: [
              { name: 'nctId', piece: 'NCTId', sourceType: 'TEXT', type: 'nct' },
              { name: 'nctIdAliases', piece: 'NCTIdAlias', sourceType: 'TEXT', type: 'nct[]' },
              { name: 'briefTitle', piece: 'BriefTitle', sourceType: 'TEXT', type: 'text' },
              { name: 'acronym', piece: 'Acronym', sourceType: 'TEXT', type: 'text' },
            ],
          },
          {
            name: 'statusModule',
            piece: 'StatusModule',
            sourceType: 'STRUCT',
            type: 'StatusModule',
            children: [
              { name: 'whyStopped', piece: 'WhyStopped', sourceType: 'TEXT', type: 'text' },
            ],
          },
        ],
      },
      { name: 'hasResults', piece: 'HasResults', sourceType: 'BOOLEAN', type: 'boolean' },
    ];
    const ALIASED = { nctId: 'NCT00080912', nctIdAliases: ['NCT00797173'] };
    const IDENTITY = { nctId: 'NCT00080912', aliases: ['NCT00797173'] };

    const sent = () => {
      const url = mockFetch.mock.calls
        .map(([called]) => new URL(String(called)))
        .findLast((called) => called.pathname === '/v2/studies')!;
      return {
        fields: url.searchParams.get('fields'),
        ids: url.searchParams.get('filter.ids')?.split('|'),
      };
    };
    /** Search on a validating instance of its own, with `study` as the one match. */
    const search = (
      study: Record<string, unknown>,
      params: Partial<SearchStudiesParams>,
      metadata: unknown = jsonResponse(METADATA),
    ) => {
      mockFetch.mockImplementation((url: string) =>
        Promise.resolve(
          new URL(url).pathname === '/v2/studies/metadata'
            ? metadata
            : jsonResponse({ studies: [study], totalCount: 1 }),
        ),
      );
      return advanceUntilSettled(
        new ClinicalTrialsService(testConfig, {
          ...fastOptions,
          validateFieldsLocally: true,
        }).searchStudies(
          {
            filterIds: ['NCT00797173'],
            identifyStudies: true,
            includeUnknownEnrollment: true,
            ...params,
          },
          createMockContext(),
        ),
      );
    };

    // The records are the live answers for NCT00797173, with the leaves and without them.
    it.each([
      {
        fields: ['BriefTitle'],
        sends: 'BriefTitle|NCTId|NCTIdAlias',
        answer: { protocolSection: { identificationModule: { ...ALIASED, briefTitle: 'T' } } },
        record: { protocolSection: { identificationModule: { briefTitle: 'T' } } },
      },
      {
        fields: ['HasResults'],
        sends: 'HasResults|NCTId|NCTIdAlias',
        answer: { protocolSection: { identificationModule: ALIASED }, hasResults: true },
        record: { hasResults: true },
      },
      {
        // A study without the field keeps the module that would hold it, empty.
        fields: ['WhyStopped'],
        sends: 'WhyStopped|NCTId|NCTIdAlias',
        answer: { protocolSection: { identificationModule: ALIASED, statusModule: {} } },
        record: { protocolSection: { statusModule: {} } },
      },
      {
        fields: ['Acronym'],
        sends: 'Acronym|NCTId|NCTIdAlias',
        answer: { protocolSection: { identificationModule: ALIASED } },
        record: { protocolSection: { identificationModule: {} } },
      },
      {
        fields: ['NCTId'],
        sends: 'NCTId|NCTIdAlias',
        answer: { protocolSection: { identificationModule: ALIASED } },
        record: { protocolSection: { identificationModule: { nctId: 'NCT00080912' } } },
      },
      {
        fields: ['nctidalias'],
        sends: 'NCTIdAlias|NCTId',
        answer: { protocolSection: { identificationModule: ALIASED } },
        record: { protocolSection: { identificationModule: { nctIdAliases: ['NCT00797173'] } } },
      },
    ])(
      'adds the ID leaves $fields lacks, and takes them off the record',
      async ({ fields, sends, answer, record }) => {
        const result = await search(answer, { fields });

        expect(sent().fields).toBe(sends);
        expect(result.studies).toEqual([record]);
        expect(result.identities).toEqual([IDENTITY]);
      },
    );

    it.each([
      [['NCTId', 'NCTIdAlias'], 'NCTId|NCTIdAlias'],
      [
        [
          ' protocolSection.identificationModule.nctId',
          'PROTOCOLSECTION.identificationmodule.NCTIDALIASES',
        ],
        'NCTId|NCTIdAlias',
      ],
      [['identificationmodule'], 'IdentificationModule'],
      [['protocolSection.identificationModule'], 'IdentificationModule'],
      [['BriefTitle', 'ProtocolSection'], 'BriefTitle|ProtocolSection'],
    ])('adds nothing to %j, which carries both, and keeps them', async (fields, sends) => {
      const record = { protocolSection: { identificationModule: ALIASED } };
      const result = await search(record, { fields });

      expect(sent().fields).toBe(sends);
      expect(result.studies).toEqual([record]);
      expect(result.identities).toEqual([IDENTITY]);
    });

    it('answers a study with no previous ID, in the order of the page', async () => {
      const page = {
        studies: [
          { protocolSection: { identificationModule: { nctId: 'NCT03548935' } }, hasResults: true },
          { protocolSection: { identificationModule: ALIASED }, hasResults: false },
        ],
      };
      mockFetch.mockResolvedValue(jsonResponse(page));
      const result = await service.searchStudies(
        { filterIds: ids(3), fields: ['HasResults'], identifyStudies: true },
        createMockContext(),
      );

      expect(result.studies).toEqual([{ hasResults: true }, { hasResults: false }]);
      expect(result.identities).toEqual([{ nctId: 'NCT03548935', aliases: [] }, IDENTITY]);
    });

    it('reads them off whole records, which it leaves alone', async () => {
      const record = {
        protocolSection: { identificationModule: ALIASED, statusModule: { overallStatus: 'X' } },
      };
      const result = await search(record, {
        queryTerm: 'a'.repeat(7850),
        fields: ['BriefTitle'],
        fixedFields: true,
        fullRecordPageSize: 200,
        pageSize: 1000,
      });

      expect(sent().fields).toBeNull();
      expect(result.fullRecords).toBe(true);
      expect(result.studies).toEqual([record]);
      expect(result.identities).toEqual([IDENTITY]);
    });

    it('asks for nothing, and reports nothing, unless the search says so', async () => {
      const record = { protocolSection: { identificationModule: ALIASED } };
      const result = await search(record, { fields: ['NCTId'], identifyStudies: false });

      expect(sent().fields).toBe('NCTId');
      expect(result.studies).toEqual([record]);
      expect(result).not.toHaveProperty('identities');
    });

    /**
     * `/v2/studies` (11) + `?format=json` (12) + `&query.term=` (12) + the pad +
     * `&filter.ids=` (12) + 14n − 3 + `&fields=BriefTitle` (18) +
     * `%7CNCTId%7CNCTIdAlias` (21) ≤ 7921: pad + 14n ≤ 7838 with the leaves,
     * and pad + 14n ≤ 7859 without them.
     */
    it('fits the IDs beside the leaves, the same on every page and with the index out of reach', async () => {
      const params = {
        queryTerm: 'a'.repeat(7698),
        filterIds: ids(15),
        fields: ['  BriefTitle'],
      };
      const study = { protocolSection: { identificationModule: { ...ALIASED, briefTitle: 'T' } } };
      const pages = [
        await search(study, { ...params, fields: ['BriefTitle'] }),
        await search(study, { ...params, fields: ['BriefTitle'], pageToken: 't'.repeat(214) }),
        await search(study, { ...params, fields: ['BriefTitle'] }, jsonResponse(null, 403)),
      ];

      for (const page of pages) {
        expect(page.deferredIds).toEqual(ids(5, 10));
        expect(page.identities).toEqual([IDENTITY]);
        expect(page.studies).toEqual([
          { protocolSection: { identificationModule: { briefTitle: 'T' } } },
        ]);
      }
      // Two leading spaces are fitted as given: one ID fewer, before normalization drops them.
      const padded = await search(study, params);
      expect(padded.deferredIds).toEqual(ids(6, 9));
    });

    it.each([
      { pad: 7824, sends: 'BriefTitle|NCTId|NCTIdAlias', identities: [IDENTITY] },
      { pad: 7825, sends: 'BriefTitle', identities: 'no_room' },
    ])(
      'leaves them out when not even one ID fits beside them ($pad-byte query)',
      async ({ pad, sends, identities }) => {
        const study = { protocolSection: { identificationModule: { briefTitle: 'T' } } };
        const result = await search(
          identities === 'no_room'
            ? study
            : { protocolSection: { identificationModule: { ...ALIASED, briefTitle: 'T' } } },
          { queryTerm: 'a'.repeat(pad), filterIds: ids(3), fields: ['BriefTitle'] },
        );

        expect(sent()).toEqual({
          fields: sends,
          ids: identities === 'no_room' ? ids(2) : ids(1),
        });
        expect(result.studies).toEqual([study]);
        expect(result.identities).toEqual(identities);
      },
    );
  });

  describe('getMetadata', () => {
    it('fetches metadata tree', async () => {
      const tree = [{ name: 'protocolSection', children: [] }];
      mockFetch.mockResolvedValue(jsonResponse(tree));

      const ctx = createMockContext();
      const result = await service.getMetadata(false, ctx);

      expect(result).toEqual(tree);
      const calledUrl = new URL(mockFetch.mock.calls[0]![0] as string);
      expect(calledUrl.pathname).toBe('/v2/studies/metadata');
    });

    it('passes includeIndexedOnly param', async () => {
      mockFetch.mockResolvedValue(jsonResponse(RECORD_METADATA));
      const ctx = createMockContext();

      await service.getMetadata(true, ctx);

      const calledUrl = new URL(mockFetch.mock.calls[0]![0] as string);
      expect(calledUrl.searchParams.get('includeIndexedOnly')).toBe('true');
    });

    it('omits includeIndexedOnly when false', async () => {
      mockFetch.mockResolvedValue(jsonResponse(RECORD_METADATA));
      const ctx = createMockContext();

      await service.getMetadata(false, ctx);

      const calledUrl = new URL(mockFetch.mock.calls[0]![0] as string);
      expect(calledUrl.searchParams.has('includeIndexedOnly')).toBe(false);
    });

    it('does not set format=json for metadata', async () => {
      mockFetch.mockResolvedValue(jsonResponse(RECORD_METADATA));
      const ctx = createMockContext();

      await service.getMetadata(false, ctx);

      const calledUrl = new URL(mockFetch.mock.calls[0]![0] as string);
      expect(calledUrl.searchParams.has('format')).toBe(false);
    });

    // Upstream describes most record fields only in the includeHistoricOnly
    // read, which also lists pieces no record holds (#253).
    describe('the full descriptions (#253)', () => {
      const RETIRED: FieldNode = {
        name: 'oldModule',
        piece: 'OldModule',
        historicOnly: true,
        children: [{ name: 'oldLeaf', piece: 'OldLeaf', historicOnly: true }],
      };
      const TREE: FieldNode[] = [
        {
          name: 'protocolSection',
          piece: 'ProtocolSection',
          sourceType: 'STRUCT',
          children: [
            RETIRED,
            {
              name: 'whyStopped',
              piece: 'WhyStopped',
              sourceType: 'TEXT',
              title: 'Why Study Stopped',
              description: 'Reason given.',
            },
            { name: 'oldTop', piece: 'OldTop', historicOnly: true },
          ],
        },
        RETIRED,
      ];
      const KEPT = [{ ...TREE[0], children: [(TREE[0] as FieldNode).children?.[1]] }];

      it.each([false, true])(
        'reads them and drops the historic-only pieces at every depth (indexed: %s)',
        async (indexed) => {
          mockFetch.mockResolvedValue(jsonResponse(TREE));

          await expect(service.getMetadata(indexed, createMockContext())).resolves.toEqual(KEPT);

          const { searchParams } = new URL(mockFetch.mock.calls[0]![0] as string);
          expect(searchParams.get('includeHistoricOnly')).toBe('true');
        },
      );

      it('builds the field index from them, without the historic-only pieces', async () => {
        mockFetch.mockResolvedValue(jsonResponse(TREE));

        const { entries } = await service.searchFieldDefinitions(
          'stopped',
          20,
          createMockContext(),
        );
        expect(entries).toMatchObject([{ piece: 'WhyStopped', description: 'Reason given.' }]);
        const old = await service.searchFieldDefinitions('old', 20, createMockContext());
        expect(old.entries).toEqual([]);

        const { searchParams } = new URL(mockFetch.mock.calls[0]![0] as string);
        expect(searchParams.get('includeHistoricOnly')).toBe('true');
        expect(mockFetch).toHaveBeenCalledTimes(1);
      });
    });
  });

  describe('getFieldValues', () => {
    it('returns field value statistics', async () => {
      const stats = [
        {
          field: 'OverallStatus',
          piece: 'OverallStatus',
          type: 'ENUM',
          uniqueValuesCount: 14,
          topValues: [{ value: 'COMPLETED', studiesCount: 200000 }],
        },
      ];
      mockFetch.mockResolvedValue(jsonResponse(stats));

      const ctx = createMockContext();
      const result = await service.getFieldValues(['OverallStatus'], ctx);

      expect(result.stats).toEqual(stats);
      // Local validation is off here, so no field index says whether it repeats.
      expect(result.multiValuedUndetermined).toEqual(['OverallStatus']);
      const calledUrl = new URL(mockFetch.mock.calls[0]![0] as string);
      expect(calledUrl.pathname).toBe('/v2/stats/field/values');
      expect(calledUrl.searchParams.get('fields')).toBe('OverallStatus');
      expect(calledUrl.searchParams.has('format')).toBe(false);
    });

    it('joins multiple fields with pipe', async () => {
      mockFetch.mockResolvedValue(
        jsonResponse([{ field: 'OverallStatus', piece: 'OverallStatus', type: 'ENUM' }]),
      );
      const ctx = createMockContext();

      await service.getFieldValues(['OverallStatus', 'Phase'], ctx);

      const calledUrl = new URL(mockFetch.mock.calls[0]![0] as string);
      expect(calledUrl.searchParams.get('fields')).toBe('OverallStatus|Phase');
    });

    it('rethrows 404 as validation error with helpful message', async () => {
      mockFetch.mockResolvedValue(textResponse('Unknown piece name of field path: BadField', 404));
      const ctx = createMockContext();

      await expect(service.getFieldValues(['BadField'], ctx)).rejects.toThrow(
        /Invalid field name: 'BadField'/,
      );
    });

    it('extracts offending field name on multi-field 404 without flagging valid inputs', async () => {
      mockFetch.mockResolvedValue(
        textResponse('Unknown piece name of field path: BogusPiece', 404),
      );
      const ctx = createMockContext();

      await expect(service.getFieldValues(['Phase', 'BogusPiece'], ctx)).rejects.toThrow(
        /Invalid field name: 'BogusPiece'\. Other submitted fields \(Phase\) may also be invalid/,
      );
    });

    it('falls back to input list when upstream body lacks the offender name', async () => {
      mockFetch.mockResolvedValue(textResponse('', 404));
      const ctx = createMockContext();

      await expect(service.getFieldValues(['Phase', 'Foo'], ctx)).rejects.toThrow(
        /Invalid field name\(s\): Phase, Foo/,
      );
    });

    it('ends a 403 as the untranslated-status error', async () => {
      // 403 is neither retried nor a 404: it ends as the status it was
      mockFetch.mockResolvedValue({
        ok: false,
        status: 403,
        statusText: 'Forbidden',
        headers: new Headers({ 'content-type': 'text/plain' }),
        text: () => Promise.resolve('Forbidden'),
        json: () => Promise.reject(new Error('Not JSON')),
      });
      const ctx = createMockContext();

      await expect(service.getFieldValues(['Test'], ctx)).rejects.toThrow(/HTTP 403/);
    });

    // multiValued is read off the field index; without an entry for a piece the
    // answer cannot say whether it repeats, and says so instead of leaving an
    // absent flag to read as single-valued (#192).
    describe('pieces whose multi-valued status went undetermined (#192)', () => {
      const conditionStat = {
        field: 'protocolSection.conditionsModule.conditions',
        piece: 'Condition',
        type: 'STRING',
      };
      const statusStat = {
        field: 'protocolSection.statusModule.overallStatus',
        piece: 'OverallStatus',
        type: 'ENUM',
      };
      /** `/studies/metadata` answers `metadata`; the statistics answer `stats`. */
      const routes = (metadata: unknown, stats: unknown[]) =>
        mockFetch.mockImplementation((url: string | URL) =>
          Promise.resolve(
            new URL(String(url)).pathname === '/v2/studies/metadata'
              ? metadata
              : jsonResponse(structuredClone(stats)),
          ),
        );
      const validating = () =>
        new ClinicalTrialsService(testConfig, { ...fastOptions, validateFieldsLocally: true });

      it('names every piece when the field index is unavailable, flagging none', async () => {
        routes(jsonResponse(null, 503), [conditionStat, statusStat]);

        const result = await advanceUntilSettled(
          validating().getFieldValues(['Condition', 'OverallStatus'], createMockContext()),
        );

        expect(result.stats.map((s) => s.multiValued)).toEqual([undefined, undefined]);
        expect(result.multiValuedUndetermined).toEqual(['Condition', 'OverallStatus']);
      });

      it('names none when the field index checked every piece', async () => {
        routes(jsonResponse(RECORD_METADATA), [conditionStat, statusStat]);

        const result = await advanceUntilSettled(
          validating().getFieldValues(['Condition', 'OverallStatus'], createMockContext()),
        );

        expect(result.stats.map((s) => s.multiValued)).toEqual([true, undefined]);
        expect(result.multiValuedUndetermined).toBeUndefined();
      });

      it('names only a piece upstream answered that the field index does not hold', async () => {
        routes(jsonResponse(RECORD_METADATA), [
          statusStat,
          { field: 'unlisted', piece: 'Unlisted', type: 'ENUM' },
        ]);

        const result = await advanceUntilSettled(
          validating().getFieldValues(['OverallStatus'], createMockContext()),
        );

        expect(result.multiValuedUndetermined).toEqual(['Unlisted']);
      });
    });
  });

  describe('error handling', () => {
    it('throws validation error on 400', async () => {
      mockFetch.mockResolvedValue(textResponse('Bad request body'));

      const ctx = createMockContext();
      await expect(service.getStudy('NCT12345678', ctx)).rejects.toThrow(McpError);
    });

    it('throws notFound with ID list on incorrect format error for filter.ids', async () => {
      // Body that names no parameter — exercises the presence-based fallback.
      mockFetch.mockResolvedValue(textResponse('filter.ids has incorrect format for value XYZ'));

      const ctx = createMockContext();
      await expect(service.searchStudies({ filterIds: ['XYZ'] }, ctx)).rejects.toThrow(
        /not found or rejected by API: XYZ/,
      );
    });

    it('wraps bad AREA[] field name with the field_invalid reason', async () => {
      mockFetch.mockResolvedValue(
        textResponse('Error parsing query in advanced filter: Unknown area name: `NotARealField`'),
      );
      const ctx = createMockContext();
      try {
        await service.searchStudies({ filterAdvanced: 'AREA[NotARealField]value' }, ctx);
        expect.fail('should have thrown');
      } catch (err) {
        expect(err).toBeInstanceOf(McpError);
        const msg = (err as McpError).message;
        expect(msg).toContain("'NotARealField'");
        expect(msg).toContain('clinicaltrials_get_field_definitions');
        const data = (err as McpError).data as Record<string, unknown>;
        expect(data?.reason).toBe('field_invalid');
        expect(data?.recovery).toBeUndefined();
      }
    });

    const queryParseErrorCtx = () =>
      createMockContext({
        errors: [
          {
            reason: 'query_parse_error',
            code: JsonRpcErrorCode.ValidationError,
            when: 'Free-text query rejected by upstream parser.',
            recovery:
              'Free-text fields take plain words plus AND/OR/NOT; reserved chars are [ ] ( ) ,',
          },
        ],
      });

    it('wraps Essie free-text parser error with the query_parse_error reason', async () => {
      // Combined shape (both a `no viable alternative` line and a `mismatched input`
      // line). `mismatched input` extraction takes precedence per the documented
      // order, so the offender is the reserved `[`; the grammar dump is stripped.
      mockFetch.mockResolvedValue(
        textResponse(
          "Error parsing query in Other terms: no viable alternative at input 'rosuvastatin BCRP OATP1B1 ['\nmismatched input '[' expecting {<EOF>, '(', ','}",
        ),
      );
      const ctx = queryParseErrorCtx();
      try {
        await service.searchStudies({ queryTerm: 'foo [diag:0]' }, ctx);
        expect.fail('should have thrown');
      } catch (err) {
        expect(err).toBeInstanceOf(McpError);
        const msg = (err as McpError).message;
        // Offender extracted, grammar dump dropped.
        expect(msg).toContain("near '['");
        expect(msg).not.toContain('expecting {');
        expect(msg).not.toContain('StringLiteral');
        const data = (err as McpError).data as Record<string, unknown>;
        expect(data?.reason).toBe('query_parse_error');
        expect(data?.recovery).toBeUndefined();
      }
    });

    it('wraps the standalone `no viable alternative` shape without the grammar dump (#83)', async () => {
      // Standalone `no viable alternative` line — exercises that regex branch
      // directly (no `mismatched input` line to take precedence).
      mockFetch.mockResolvedValue(
        textResponse(
          "Error parsing query in Other terms: no viable alternative at input 'foo bar ['",
        ),
      );
      const ctx = queryParseErrorCtx();
      try {
        await service.searchStudies({ queryTerm: 'foo bar [' }, ctx);
        expect.fail('should have thrown');
      } catch (err) {
        expect(err).toBeInstanceOf(McpError);
        const msg = (err as McpError).message;
        expect(msg).toContain("near 'foo bar ['");
        expect(msg).not.toContain('expecting');
        expect((err as McpError).data).toMatchObject({ reason: 'query_parse_error' });
      }
    });

    it('wraps the `mismatched input` bracket shape without the grammar dump (#83)', async () => {
      // Exact live-API string for a `[` in query.term — a 22-token grammar list.
      mockFetch.mockResolvedValue(
        textResponse(
          "Error parsing query in Other terms: mismatched input '[' expecting {<EOF>, '(', ',', 'NOT', 'AND', 'OR', 'SEARCH', 'AREA', 'RANGE', 'DISTANCE', Coverage, Expansion, 'TILT', 'ALL', 'MISSING', 'MIN', 'MAX', EscapedKeyword, BooleanLiteral, DecimalLiteral, DateLiteral, TimeLiteral, RadiusLiteral, StringLiteral, Term}",
        ),
      );
      const ctx = queryParseErrorCtx();
      try {
        await service.searchStudies({ queryTerm: 'diabetes [bracket]' }, ctx);
        expect.fail('should have thrown');
      } catch (err) {
        expect(err).toBeInstanceOf(McpError);
        const msg = (err as McpError).message;
        expect(msg).toContain("near '['");
        // The bracket rule states where brackets ARE valid, and that the
        // free-text params accept AREA[]/RANGE[] too (#94-C).
        expect(msg).toContain('AREA[FieldName]value');
        expect(msg).toContain('as well as advancedFilter');
        expect(msg).not.toContain('reserved for advancedFilter AREA[]');
        expect(msg).not.toContain('expecting {');
        expect(msg).not.toContain('StringLiteral');
        expect((err as McpError).data).toMatchObject({ reason: 'query_parse_error' });
      }
    });

    it("reports the unclosed delimiter, not the expected token, for `missing 'X' at` (#94-A)", async () => {
      // Live-API string for an unbalanced `(` in query.term. ANTLR quotes the
      // token it WANTED, so `)` is absent from the input — naming it as the
      // offender points at a character the caller never typed.
      mockFetch.mockResolvedValue(
        textResponse("Error parsing query in Other terms: missing ')' at '<EOF>'"),
      );
      const ctx = queryParseErrorCtx();
      try {
        await service.searchStudies({ queryTerm: 'diabetes (unmatched' }, ctx);
        expect.fail('should have thrown');
      } catch (err) {
        expect(err).toBeInstanceOf(McpError);
        const msg = (err as McpError).message;
        expect(msg).toContain("missing a closing ')'");
        expect(msg).not.toContain("near ')'");
        expect(msg).not.toContain('expecting');
        expect((err as McpError).data).toMatchObject({ reason: 'query_parse_error' });
      }
    });

    it("names the offending token for `extraneous input 'X'` (#94-B)", async () => {
      // Live-API string for a trailing stray `)` in query.cond — a shape none of
      // the #83 regexes matched, so it fell to the token-less generic message.
      mockFetch.mockResolvedValue(
        textResponse(
          "Error parsing query in Conditions or disease: extraneous input ')' expecting <EOF>",
        ),
      );
      const ctx = queryParseErrorCtx();
      try {
        await service.searchStudies({ queryCond: 'diabetes)' }, ctx);
        expect.fail('should have thrown');
      } catch (err) {
        expect(err).toBeInstanceOf(McpError);
        const msg = (err as McpError).message;
        expect(msg).toContain("near ')'");
        expect(msg).not.toContain('the upstream parser rejected the query');
        // A paren offender gets the paren rule, not the bracket rule.
        expect(msg).toContain('Parentheses only group sub-expressions');
        expect(msg).not.toContain('AREA[FieldName]value');
        expect((err as McpError).data).toMatchObject({ reason: 'query_parse_error' });
      }
    });

    it("names the opening bracket for the two-line `extraneous input '['` shape (#94-B)", async () => {
      // Live-API body for `[diabetes]` — upstream emits one line per stray
      // bracket. The opening `[` is the informative one, so it must win.
      mockFetch.mockResolvedValue(
        textResponse(
          "Error parsing query in Conditions or disease: extraneous input '[' expecting {<EOF>, '(', ',', 'NOT', 'SEARCH', 'AREA', 'RANGE', 'DISTANCE', Coverage, Expansion, 'TILT', 'ALL', 'MISSING', 'MIN', 'MAX', EscapedKeyword, BooleanLiteral, DecimalLiteral, DateLiteral, TimeLiteral, RadiusLiteral, StringLiteral, Term}\nextraneous input ']' expecting <EOF>",
        ),
      );
      const ctx = queryParseErrorCtx();
      try {
        await service.searchStudies({ queryCond: '[diabetes]' }, ctx);
        expect.fail('should have thrown');
      } catch (err) {
        const msg = (err as McpError).message;
        expect(msg).toContain("near '['");
        expect(msg).not.toContain("near ']'");
        expect(msg).not.toContain('expecting {');
        expect((err as McpError).data).toMatchObject({ reason: 'query_parse_error' });
      }
    });

    it("treats `mismatched input '<EOF>' expecting 'X'` as an unclosed delimiter (#94-A)", async () => {
      // Live-API string for an unclosed AREA[ — `<EOF>` is a position, not a
      // token, so it never makes a usable offender.
      mockFetch.mockResolvedValue(
        textResponse(
          "Error parsing query in Conditions or disease: mismatched input '<EOF>' expecting ']'",
        ),
      );
      const ctx = queryParseErrorCtx();
      try {
        await service.searchStudies({ queryCond: 'AREA[Phase' }, ctx);
        expect.fail('should have thrown');
      } catch (err) {
        const msg = (err as McpError).message;
        expect(msg).toContain("ends before its closing ']'");
        expect(msg).not.toContain("near '<EOF>'");
        expect((err as McpError).data).toMatchObject({ reason: 'query_parse_error' });
      }
    });

    it("treats a grammar-dump `mismatched input '<EOF>'` as an unclosed delimiter (#94-A)", async () => {
      // Live-API string for `(a OR (b` — same unclosed condition, but upstream
      // lists a token set instead of naming one expected delimiter.
      mockFetch.mockResolvedValue(
        textResponse(
          "Error parsing query in Conditions or disease: mismatched input '<EOF>' expecting {'(', ')', ',', 'NOT', 'AND', 'OR', 'SEARCH', 'AREA', StringLiteral, Term}",
        ),
      );
      const ctx = queryParseErrorCtx();
      try {
        await service.searchStudies({ queryCond: '(a OR (b' }, ctx);
        expect.fail('should have thrown');
      } catch (err) {
        const msg = (err as McpError).message;
        expect(msg).toContain('ends mid-expression');
        expect(msg).not.toContain("near '<EOF>'");
        expect(msg).not.toContain('StringLiteral');
        expect((err as McpError).data).toMatchObject({ reason: 'query_parse_error' });
      }
    });

    it('names the unparseable literal for a token-recognition error', async () => {
      // Live-API string for an unterminated quote in query.cond — a fourth shape
      // that also fell to the generic message.
      mockFetch.mockResolvedValue(
        textResponse(
          "Error parsing query in Conditions or disease: token recognition error at: '\"unterminated'",
        ),
      );
      const ctx = queryParseErrorCtx();
      try {
        await service.searchStudies({ queryCond: '"unterminated' }, ctx);
        expect.fail('should have thrown');
      } catch (err) {
        expect((err as McpError).message).toContain("near '\"unterminated'");
        expect((err as McpError).data).toMatchObject({ reason: 'query_parse_error' });
      }
    });

    // Live-API bodies of 2026-12-16, each for the query beside it. The token set
    // after `expecting` is what tells a missing term from an unclosed delimiter:
    // `)` is in it only while a `(` is open.
    it.each([
      [
        '(asthma "copd',
        "token recognition error at: '\"copd'\nmissing ')' at '<EOF>'",
        'Query syntax error: a double quote is opened and never closed.',
      ],
      [
        'AREA[Condition]',
        "mismatched input '<EOF>' expecting {'(', ',', 'NOT', 'SEARCH', 'AREA', StringLiteral, Term}",
        'Query syntax error: the query ends where a term is still due, such as the value in AREA[FieldName]value.',
      ],
      [
        '(a OR (b',
        "mismatched input '<EOF>' expecting {'(', ')', ',', 'NOT', 'AND', 'OR', 'SEARCH', 'AREA', StringLiteral, Term}",
        "Query syntax error: the query ends mid-expression, leaving a '(' unclosed.",
      ],
      [
        'AND',
        "extraneous input 'AND' expecting {<EOF>, '(', ',', 'NOT', 'SEARCH', 'AREA', StringLiteral, Term}",
        "Query syntax error near 'AND'. AND and OR need a term on each side, and NOT one after it.",
      ],
      [
        'asthma AND OR copd',
        "extraneous input 'OR' expecting {'(', ',', 'NOT', 'SEARCH', 'AREA', StringLiteral, Term}",
        "Query syntax error near 'OR'. AND and OR need a term on each side, and NOT one after it.",
      ],
      [
        'asthma OR',
        'inner bool query clause cannot be null',
        "Query syntax error: inner bool query clause cannot be null, as when nothing follows an AND, OR, NOT, or '(', or an AREA[FieldName]value has no value.",
      ],
      [
        // What `advancedFilter: "AREA[Phase]"` draws once wrapped in the service's own parentheses.
        '(AREA[Phase]) AND (NOT AREA[EnrollmentCount]99999999)',
        'inner bool query clause cannot be null',
        "Query syntax error: inner bool query clause cannot be null, as when nothing follows an AND, OR, NOT, or '(', or an AREA[FieldName]value has no value.",
      ],
    ])('names what %j lacks, not an unrelated delimiter', async (queryCond, refusal, lead) => {
      mockFetch.mockResolvedValue(
        textResponse(`Error parsing query in Conditions or disease: ${refusal}`),
      );
      const err = (await service
        .searchStudies({ queryCond }, queryParseErrorCtx())
        .catch((e: unknown) => e)) as McpError;

      expect(err.message.startsWith(`${lead} `), err.message).toBe(true);
      expect(err.message).not.toContain('StringLiteral');
      expect(err.data).toMatchObject({ reason: 'query_parse_error' });
    });

    it('preserves an unrecognized upstream explanation instead of replacing it', async () => {
      // Live-API string for `SEARCH[Foo](…)` in query.cond. It matches no ANTLR
      // shape but says something specific — discarding it for a generic sentence
      // loses the only actionable detail in the response.
      mockFetch.mockResolvedValue(
        textResponse(
          'Error parsing query in Conditions or disease: Search scope must be `Study` or `Location`',
        ),
      );
      const ctx = queryParseErrorCtx();
      try {
        await service.searchStudies({ queryCond: 'SEARCH[Foo](AREA[LocationCity]Seattle)' }, ctx);
        expect.fail('should have thrown');
      } catch (err) {
        const msg = (err as McpError).message;
        expect(msg).toContain('Search scope must be `Study` or `Location`');
        expect(msg).not.toContain('Error parsing query in');
        expect((err as McpError).data).toMatchObject({ reason: 'query_parse_error' });
      }
    });

    it('declares the expression forms its message and the declared hint quote as literals', async () => {
      mockFetch.mockResolvedValue(
        textResponse(
          "Error parsing query in Conditions or disease: mismatched input '[' expecting {<EOF>, '(', ',', 'NOT', 'AND', 'OR'}",
        ),
      );
      const err = (await service
        .searchStudies({ queryCond: 'diabetes [bracket]' }, queryParseErrorCtx())
        .catch((e: unknown) => e)) as McpError;

      expect(err.message).toBe(
        "Query syntax error near '['. `[ ]` hold only the argument of an uppercase operator, as in AREA[FieldName]value, AREA[FieldName]RANGE[min, max], or SEARCH[Location](…), which the free-text params accept as well as advancedFilter; a bracket anywhere else fails unless quoted. Free-text fields otherwise take plain words plus AND, OR, NOT.",
      );
      expect(err.literals).toEqual([
        'AREA[FieldName]value',
        'AREA[FieldName]RANGE[min, max]',
        'SEARCH[Location](…)',
        '"HER2[2+]"',
      ]);
      // Each literal is quoted by the message or by the hint the tools declare.
      for (const literal of err.literals ?? []) {
        expect(`${err.message} ${RECOVERY_HINTS.query_parse_error}`).toContain(literal);
      }
    });

    it('applies the same parse-error shaping to an alternate free-text param (conditionQuery parity, #83)', async () => {
      // The catch-all is shared by every free-text param; conditionQuery routes
      // through the identical 400 path with a different `where` prefix.
      mockFetch.mockResolvedValue(
        textResponse(
          "Error parsing query in Conditions or disease: mismatched input '[' expecting {<EOF>, '(', ',', 'NOT', 'AND', 'OR'}",
        ),
      );
      const ctx = queryParseErrorCtx();
      try {
        await service.searchStudies({ queryCond: 'diabetes [bracket]' }, ctx);
        expect.fail('should have thrown');
      } catch (err) {
        expect(err).toBeInstanceOf(McpError);
        const msg = (err as McpError).message;
        expect(msg).toContain("near '['");
        expect(msg).not.toContain('expecting {');
        expect((err as McpError).data).toMatchObject({ reason: 'query_parse_error' });
      }
    });

    it('wraps 400 invalid field name with piece-name hint and field definitions pointer', async () => {
      mockFetch.mockResolvedValue(
        textResponse("Parameter 'fields' contains invalid field name: 'StudyDesign'"),
      );

      const ctx = createMockContext();
      try {
        await service.searchStudies({ fields: ['StudyDesign'] }, ctx);
        expect.fail('should have thrown');
      } catch (err) {
        expect(err).toBeInstanceOf(McpError);
        const msg = (err as McpError).message;
        expect(msg).toContain("'StudyDesign'");
        expect(msg).toContain('piece name');
        expect(msg).toContain('clinicaltrials_get_field_definitions');
      }
    });

    it('wraps 400 invalid field name without offender parse when body lacks quoted name', async () => {
      mockFetch.mockResolvedValue(
        textResponse('Parameter fields contains invalid field name somewhere'),
      );

      const ctx = createMockContext();
      try {
        await service.searchStudies({ fields: ['BadName'] }, ctx);
        expect.fail('should have thrown');
      } catch (err) {
        expect(err).toBeInstanceOf(McpError);
        const msg = (err as McpError).message;
        expect(msg).toContain('piece names');
        expect(msg).toContain('clinicaltrials_get_field_definitions');
      }
    });

    it('throws notFound for 400 with incorrect format on study path', async () => {
      mockFetch.mockResolvedValue(textResponse('has incorrect format', 400));

      const ctx = createMockContext();
      await expect(service.getStudy('BADID', ctx)).rejects.toThrow(/not found.*Verify/);
    });

    it('throws generic validation error for 400 without incorrect format', async () => {
      mockFetch.mockResolvedValue(textResponse('some other bad request'));

      const ctx = createMockContext();
      await expect(service.getStudy('NCT12345678', ctx)).rejects.toThrow(McpError);
    });

    // ClinicalTrials.gov answers these two words alone, with no label and no
    // cause, to a date or a number it cannot read in any query parameter, and
    // to a page token sent under another sort (probed 2026-12-22).
    describe('a body that is only `Search error` (#246)', () => {
      const failureOf = (call: Promise<unknown>) =>
        call.then(
          () => expect.fail('should have thrown'),
          (err: unknown) => err as McpError,
        );
      const MESSAGE =
        'ClinicalTrials.gov answered the query with only "Search error" and named no cause. The usual one is a date it cannot read, such as one with a month past 12: write dates as yyyy-MM-dd, as in AREA[StartDate]RANGE[2020-01-01, MAX]. A number past 2147483647 fails the same way.';
      const BAD_DATE = 'AREA[StartDate]RANGE[MIN, 31/12/2024]';

      it.each([
        'filterAdvanced',
        'queryCond',
        'queryIntr',
        'queryLocn',
        'queryOutc',
        'querySpons',
        'queryTerm',
        'queryTitles',
      ])('is a query_parse_error for a request carrying %s', async (param) => {
        mockFetch.mockResolvedValue(textResponse('Search error\n'));

        const err = await failureOf(
          service.countStudies({ [param]: BAD_DATE }, createMockContext()),
        );

        expect(err.code).toBe(JsonRpcErrorCode.ValidationError);
        expect(err.message).toBe(MESSAGE);
        expect(err.data).toEqual({
          reason: 'query_parse_error',
          recovery: {
            hint: 'Write each date in the query as yyyy-MM-dd, with a month from 01 to 12 and a day that month has, and keep each number at or below 2147483647. If the query holds neither, send its terms one at a time to find the one ClinicalTrials.gov refuses.',
          },
        });
        expect(err.literals).toEqual(['AREA[StartDate]RANGE[2020-01-01, MAX]']);
        expect(mockFetch).toHaveBeenCalledTimes(1);
      });

      it.each<[string, SearchStudiesParams]>([
        ['no filter', {}],
        ['a status filter', { filterOverallStatus: ['RECRUITING'] }],
        ['a radius', { filterGeo: 'distance(95,0,50mi)' }],
        [
          'a radius, the enrollment clause left out',
          { filterGeo: 'distance(95,0,50mi)', includeUnknownEnrollment: true },
        ],
        ['a list of IDs', { filterIds: ['NCT03722472'] }],
      ])('blames no query when the request carries only %s', async (_label, params) => {
        mockFetch.mockResolvedValue(textResponse('Search error'));

        const err = await failureOf(service.searchStudies(params, createMockContext()));

        expect(err.code).toBe(JsonRpcErrorCode.ValidationError);
        expect(err.message).toBe('Search error');
        expect(err.data).toBeUndefined();
      });

      it.each<[string, string, SearchStudiesParams]>([
        ['a query', 'Search error', { queryTerm: 'asthma' }],
        ['no query text', 'Search error', { filterOverallStatus: ['RECRUITING'] }],
        ['another sort', 'Search error', { queryTerm: 'asthma', sort: 'EnrollmentCount:desc' }],
        ['no sort', 'Incorrect pageToken', { includeUnknownEnrollment: true }],
      ])('is a page_token_invalid beside a page token: %s', async (_label, body, params) => {
        mockFetch.mockResolvedValue(textResponse(`${body}\n`));

        const err = await failureOf(
          service.searchStudies({ ...params, pageToken: 'ZVd75sGOmvk2' }, createMockContext()),
        );

        expect(err.code).toBe(JsonRpcErrorCode.ValidationError);
        expect(err.message).toBe(
          `ClinicalTrials.gov could not continue from this pageToken and answered only "${body}". The usual cause is a sort that differs from the one on the page that returned the token.`,
        );
        expect(err.data).toEqual({
          reason: 'page_token_invalid',
          recovery: {
            hint: 'Repeat the call with the query, filters, and sort of the page that returned this token, or drop pageToken to start again from the first page.',
          },
        });
      });

      it('reads only the whole body, on the search route alone', async () => {
        mockFetch.mockResolvedValue(textResponse('Search error in the statistics index'));
        const longer = await failureOf(
          service.countStudies({ queryTerm: BAD_DATE }, createMockContext()),
        );
        expect(longer.message).toBe('Search error in the statistics index');
        expect(longer.data).toBeUndefined();

        await vi.advanceTimersByTimeAsync(1000);
        mockFetch.mockResolvedValue(textResponse('Search error'));
        const statistics = await failureOf(
          service.getFieldValues(['OverallStatus'], createMockContext()),
        );
        expect(statistics.message).toBe('Search error');
        expect(statistics.data).toBeUndefined();
      });
    });

    // ClinicalTrials.gov answers a rejected cursor with one of two 400 bodies,
    // captured verbatim: a token it never issued (invented, truncated, edited)
    // and one issued before a data refresh.
    describe('rejected pageToken (#148)', () => {
      const MALFORMED_BODY = 'Incorrect pageToken format';
      const EXPIRED_BODY =
        'The data have probably changed while you were paginating. Please, start over from the first page.';

      it('classifies the malformed-token body as page_token_invalid', async () => {
        mockFetch.mockResolvedValue(textResponse(MALFORMED_BODY));
        const ctx = createMockContext();

        const err = await service
          .searchStudies({ queryCond: 'ALS', pageToken: 'invalidtoken' }, ctx)
          .catch((e: unknown) => e);

        expect(err).toBeInstanceOf(McpError);
        expect((err as McpError).code).toBe(JsonRpcErrorCode.ValidationError);
        expect((err as McpError).data).toMatchObject({ reason: 'page_token_invalid' });
        expect((err as McpError).message).toMatch(/malformed/i);
        expect((err as McpError).message).not.toMatch(/expired/i);
        // A 400 is terminal — the same token never succeeds on retry.
        expect(mockFetch).toHaveBeenCalledTimes(1);
      });

      it('classifies the data-changed body as page_token_invalid naming both causes', async () => {
        mockFetch.mockResolvedValue(textResponse(EXPIRED_BODY));
        const ctx = createMockContext();

        const err = await service
          .searchStudies(
            {
              filterIds: ['NCT03722472'],
              pageSize: 5,
              pageToken: 'ZVt07cGHkvI2wRk2CJf6_LLqwNCYItMod7KrgP4Znj6avPo1IQ',
            },
            ctx,
          )
          .catch((e: unknown) => e);

        expect((err as McpError).code).toBe(JsonRpcErrorCode.ValidationError);
        expect((err as McpError).data).toMatchObject({ reason: 'page_token_invalid' });
        // Upstream sends this body for a token issued before a data refresh and
        // also for a fresh token altered by one character, so the message names
        // both causes rather than asserting expiry.
        expect((err as McpError).message).toBe(
          'ClinicalTrials.gov cannot resume pagination from this pageToken: it was issued before a data refresh, or it was altered after it was issued.',
        );
        expect((err as McpError).message).not.toMatch(/expired|malformed/i);
      });

      it.each([
        ['malformed', MALFORMED_BODY],
        ['expired', EXPIRED_BODY],
      ])('leaves the %s body unclassified when no pageToken was sent', async (_, body) => {
        mockFetch.mockResolvedValue(textResponse(body));
        const ctx = createMockContext();

        const err = await service.searchStudies({ queryCond: 'ALS' }, ctx).catch((e: unknown) => e);

        // Unclassified: the generic validation error relaying the upstream body,
        // with no reason for any contract to key a recovery hint on.
        expect(err).toBeInstanceOf(McpError);
        expect((err as McpError).code).toBe(JsonRpcErrorCode.ValidationError);
        expect((err as McpError).message).toBe(body);
        expect(
          ((err as McpError).data as Record<string, unknown> | undefined)?.reason,
        ).toBeUndefined();
      });

      it('keeps sort_invalid classification when the request also carried a pageToken', async () => {
        mockFetch.mockResolvedValue(
          textResponse('Item 1 in parameter `sort` has incorrect format'),
        );
        const ctx = createMockContext();

        await expect(
          service.searchStudies({ queryCond: 'ALS', sort: 'Bogus', pageToken: 'tok_page2' }, ctx),
        ).rejects.toMatchObject({ data: { reason: 'sort_invalid', value: 'Bogus' } });
      });
    });

    it('throws RequestCancelled on request cancellation', async () => {
      const controller = new AbortController();
      controller.abort();
      const ctx = createMockContext({ signal: controller.signal });

      await expect(service.getStudy('NCT12345678', ctx)).rejects.toMatchObject({
        code: JsonRpcErrorCode.RequestCancelled,
      });
      expect(mockFetch).not.toHaveBeenCalled();
    });

    it('throws on non-retryable HTTP errors', async () => {
      mockFetch.mockResolvedValue(jsonResponse(null, 403));

      const ctx = createMockContext();
      await expect(service.getStudy('NCT12345678', ctx)).rejects.toThrow(/HTTP 403/);
    });

    /**
     * A status fetchJson does not translate itself is sent once and answered as
     * ServiceUnavailable: the API is public and keyless, so Unauthorized,
     * Forbidden, Conflict, or InvalidRequest would put the fault on credentials
     * or a request the caller cannot change. The reason tells an outage from a
     * refusal, and the upstream body stays out of the message (#196).
     */
    describe('statuses fetchJson does not translate (#196)', () => {
      const PAGE = '<!DOCTYPE html><html><body>Request blocked by policy</body></html>';
      const answer = (status: number) => ({
        ...textResponse(PAGE, status),
        statusText: `Status ${status}`,
      });

      it.each([
        [304, 'upstream_rejected', false],
        [401, 'upstream_rejected', false],
        [403, 'upstream_rejected', false],
        [409, 'upstream_rejected', false],
        [410, 'upstream_rejected', false],
        [425, 'upstream_rejected', false],
        [501, 'upstream_rejected', false],
        [505, 'upstream_unavailable', undefined],
        [520, 'upstream_unavailable', undefined],
      ])('answers HTTP %i once as ServiceUnavailable %s', async (status, reason, retryable) => {
        mockFetch.mockResolvedValue(answer(status));

        const err = (await advanceUntilSettled(
          service.searchStudies({}, createMockContext()),
        ).catch((e: unknown) => e)) as McpError;

        expect(err).toBeInstanceOf(McpError);
        expect(err.code).toBe(JsonRpcErrorCode.ServiceUnavailable);
        expect(err.message).toBe(`ClinicalTrials.gov returned HTTP ${status} Status ${status}.`);
        expect(err.data).toMatchObject({ reason, status, path: '/studies' });
        expect(err.data?.retryable).toBe(retryable);
        expect(mockFetch).toHaveBeenCalledTimes(1);
      });
    });

    /**
     * A 404 that is a front-end error page names no study and no field: the
     * route was refused before the API answered. The API's own 404s are plain
     * text (verbatim bodies below) and keep their translation (#196).
     */
    describe('a 404 page from the front end, not the API (#196)', () => {
      const PAGE =
        '<!DOCTYPE html><html lang=en><meta charset=utf-8><title>Error 404 (Not Found)!!1</title><p><b>404.</b> <ins>That’s an error.</ins><p>The requested URL was not found on this server.';
      const page404 = () => ({
        ...htmlResponse(PAGE),
        ok: false,
        status: 404,
        statusText: 'Not Found',
      });
      const calls = [
        ['a search', () => service.searchStudies({}, createMockContext()), '/studies'],
        [
          'a study',
          () => service.getStudy('NCT12345678', createMockContext()),
          '/studies/NCT12345678',
        ],
        [
          'value statistics',
          () => service.getFieldValues(['OverallStatus'], createMockContext()),
          '/stats/field/values',
        ],
      ] as const;

      it.each(calls)(
        'ends %s upstream_rejected, sent once, quoting none of the page',
        async (_label, call, path) => {
          mockFetch.mockResolvedValue(page404());

          // Advanced, so a retry shows as a second request rather than a hang on the pacer gap.
          const err = (await advanceUntilSettled<unknown>(call()).catch(
            (e: unknown) => e,
          )) as McpError;

          expect(err).toBeInstanceOf(McpError);
          expect(err.code).toBe(JsonRpcErrorCode.ServiceUnavailable);
          expect(err.message).toBe('ClinicalTrials.gov returned HTTP 404 Not Found.');
          expect(err.data).toMatchObject({ reason: 'upstream_rejected', status: 404, path });
          expect(mockFetch).toHaveBeenCalledTimes(1);
        },
      );

      it('keeps the API’s own plain-text study 404 as study_not_found', async () => {
        mockFetch.mockResolvedValue(textResponse('NCT number NCT09999998 not found', 404));

        await expect(service.getStudy('NCT09999998', createMockContext())).rejects.toMatchObject({
          code: JsonRpcErrorCode.NotFound,
          data: { reason: 'study_not_found' },
        });
      });

      it('keeps the API’s own plain-text statistics 404 as field_invalid naming the field', async () => {
        mockFetch.mockResolvedValue(
          textResponse('Unknown piece name of field path: BogusPieceXyz', 404),
        );

        await expect(
          service.getFieldValues(['BogusPieceXyz'], createMockContext()),
        ).rejects.toMatchObject({
          message: expect.stringContaining("Invalid field name: 'BogusPieceXyz'."),
          data: { reason: 'field_invalid' },
        });
      });
    });

    /**
     * Field validation reads /studies/metadata only to check and correct names:
     * a read that fails any way — the new reasons included — leaves the search
     * to go out as written, and a refused body is never kept as the index (#196).
     */
    describe('field validation fails open on a metadata read that fails (#196)', () => {
      const validating = () =>
        new ClinicalTrialsService(testConfig, { ...fastOptions, validateFieldsLocally: true });
      /** Answer /studies/metadata with `metadata()`, and every search with an empty page. */
      const serve = (metadata: () => unknown) =>
        mockFetch.mockImplementation((url: string) =>
          Promise.resolve(
            new URL(url).pathname === '/v2/studies/metadata'
              ? metadata()
              : jsonResponse({ studies: [] }),
          ),
        );
      const searches = () =>
        mockFetch.mock.calls
          .map(([url]) => new URL(String(url)))
          .filter((url) => url.pathname === '/v2/studies');

      it.each([
        ['an empty array', () => jsonResponse([])],
        ['an HTML page', () => htmlResponse('<html><body>Maintenance</body></html>')],
        [
          'a body that is not JSON',
          () => ({ ...jsonResponse(null), text: () => Promise.resolve('not json') }),
        ],
        ['HTTP 403', () => jsonResponse(null, 403)],
      ])(
        'sends the search with its fields as written when the metadata read answers %s',
        async (_label, metadata) => {
          serve(metadata);

          const page = await advanceUntilSettled(
            validating().searchStudies({ fields: ['NCTId', 'BriefTitle'] }, createMockContext()),
          );

          expect(page.studies).toEqual([]);
          expect(searches().map((url) => url.searchParams.get('fields'))).toEqual([
            'NCTId|BriefTitle',
          ]);
        },
      );

      it('keeps no empty metadata array as the index: the next call validates against a healthy one', async () => {
        const svc = validating();
        let metadata = jsonResponse([]);
        serve(() => metadata);
        await advanceUntilSettled(svc.searchStudies({ fields: ['NCTId'] }, createMockContext()));
        metadata = jsonResponse(RECORD_METADATA);
        mockFetch.mockClear();

        const err = await advanceUntilSettled(
          svc.searchStudies({ fields: ['NotAField'] }, createMockContext()),
        ).catch((e: unknown) => e);

        expect(err).toMatchObject({ data: { reason: 'field_invalid' } });
        expect(searches()).toEqual([]);
      });
    });
  });

  // Observed through the public methods only — the requests fetch sees and when
  // each one starts on the fake clock — so these hold whatever implements the
  // retry loop and the gap between starts.
  describe('retry logic', () => {
    const study = { protocolSection: { identificationModule: { nctId: 'NCT12345678' } } };

    it.each([408, 429, 500, 502, 503, 504])(
      'retries HTTP %i one gap later and returns the next answer',
      async (status) => {
        const starts = answerInTurn(jsonResponse(null, status), jsonResponse({ studies: [] }));

        const result = await advanceUntilSettled(service.searchStudies({}, createMockContext()));

        expect(result.studies).toEqual([]);
        expect(gaps(starts)).toEqual([1000]);
      },
    );

    it.each([
      [400, textResponse('Bad request body')],
      [401, jsonResponse(null, 401)],
      [403, jsonResponse(null, 403)],
      [404, textResponse('No such endpoint', 404)],
      [414, textResponse('Request-URI Too Large', 414)],
      [501, jsonResponse(null, 501)],
    ])('does not retry HTTP %i', async (_status, response) => {
      mockFetch.mockResolvedValue(response);

      await expect(
        advanceUntilSettled(service.searchStudies({}, createMockContext())),
      ).rejects.toBeInstanceOf(McpError);
      expect(mockFetch).toHaveBeenCalledTimes(1);
    });

    it.each([
      ['ECONNRESET', Object.assign(new Error('connection reset'), { code: 'ECONNRESET' })],
      ['ETIMEDOUT', Object.assign(new Error('timed out'), { code: 'ETIMEDOUT' })],
      ['a TimeoutError', Object.assign(new Error('timed out'), { name: 'TimeoutError' })],
      ['an AbortError', Object.assign(new Error('aborted'), { name: 'AbortError' })],
      ["Bun's connection reset (code on the TypeError)", bunFetchError('ECONNRESET')],
      ["Node's connection reset (code on its cause)", nodeFetchError('ECONNRESET')],
      ["Node's ETIMEDOUT (code on its cause)", nodeFetchError('ETIMEDOUT')],
      ["Node's socket the other side closed (code on its cause)", nodeFetchError('UND_ERR_SOCKET')],
      ["Node's connect timeout (code on its cause)", nodeFetchError('UND_ERR_CONNECT_TIMEOUT')],
    ])('retries a fetch that fails with %s', async (_label, error) => {
      const starts = answerInTurn(error, jsonResponse(study));

      const result = await advanceUntilSettled(
        service.getStudy('NCT12345678', createMockContext()),
      );

      expect(result).toEqual(study);
      expect(gaps(starts)).toEqual([1000]);
    });

    // The last failure decides (#181, #196): a 429 a rate limit; a 408 or 504 an
    // upstream timeout; a 5xx, a dropped connection, or a body no consumer can
    // read an outage, named for its route and carrying a fixed lastError or the
    // transport code — never upstream or parser text.
    const outage = (what: string) => `ClinicalTrials.gov API unavailable after retries: ${what}.`;
    it.each([
      [
        'HTTP 500',
        jsonResponse(null, 500),
        JsonRpcErrorCode.ServiceUnavailable,
        outage('/studies returned HTTP 500'),
        {
          path: '/studies',
          lastError: 'Error: HTTP 500',
          lastStatus: 500,
          reason: 'upstream_unavailable',
        },
      ],
      [
        'HTTP 502',
        jsonResponse(null, 502),
        JsonRpcErrorCode.ServiceUnavailable,
        outage('/studies returned HTTP 502'),
        {
          path: '/studies',
          lastError: 'Error: HTTP 502',
          lastStatus: 502,
          reason: 'upstream_unavailable',
        },
      ],
      [
        'HTTP 503',
        jsonResponse(null, 503),
        JsonRpcErrorCode.ServiceUnavailable,
        outage('/studies returned HTTP 503'),
        {
          path: '/studies',
          lastError: 'Error: HTTP 503',
          lastStatus: 503,
          reason: 'upstream_unavailable',
        },
      ],
      [
        'HTTP 429',
        jsonResponse(null, 429),
        JsonRpcErrorCode.RateLimited,
        'Rate limited by ClinicalTrials.gov after 3 retries',
        { path: '/studies', lastError: 'Error: HTTP 429', reason: 'rate_limited' },
      ],
      [
        'an HTML page',
        htmlResponse('<html><body>Error</body></html>'),
        JsonRpcErrorCode.ServiceUnavailable,
        outage('/studies returned HTML instead of JSON'),
        {
          path: '/studies',
          lastError: 'Error: API returned HTML instead of JSON',
          reason: 'upstream_unavailable',
        },
      ],
      [
        'a body that is not JSON',
        { ...jsonResponse(null), text: () => Promise.resolve('not json') },
        JsonRpcErrorCode.ServiceUnavailable,
        outage('/studies returned a body that is not JSON'),
        {
          path: '/studies',
          lastError: 'Error: API returned a body that is not JSON',
          reason: 'upstream_unavailable',
        },
      ],
      [
        'JSON of the wrong shape',
        jsonResponse({}),
        JsonRpcErrorCode.ServiceUnavailable,
        outage('/studies returned JSON of an unexpected shape'),
        {
          path: '/studies',
          lastError: 'Error: API returned JSON of an unexpected shape',
          reason: 'upstream_unavailable',
        },
      ],
      [
        'ECONNRESET',
        Object.assign(new Error('connection reset'), { code: 'ECONNRESET' }),
        JsonRpcErrorCode.ServiceUnavailable,
        outage('the connection for /studies failed (ECONNRESET)'),
        { path: '/studies', lastError: 'ECONNRESET', reason: 'upstream_unavailable' },
      ],
      [
        "Bun's connection reset",
        bunFetchError('ECONNRESET'),
        JsonRpcErrorCode.ServiceUnavailable,
        outage('the connection for /studies failed (ECONNRESET)'),
        { path: '/studies', lastError: 'ECONNRESET', reason: 'upstream_unavailable' },
      ],
      [
        "Node's connection reset",
        nodeFetchError('ECONNRESET'),
        JsonRpcErrorCode.ServiceUnavailable,
        outage('the connection for /studies failed (ECONNRESET)'),
        { path: '/studies', lastError: 'ECONNRESET', reason: 'upstream_unavailable' },
      ],
      [
        "Node's socket the other side closed",
        nodeFetchError('UND_ERR_SOCKET'),
        JsonRpcErrorCode.ServiceUnavailable,
        outage('the connection for /studies failed (UND_ERR_SOCKET)'),
        { path: '/studies', lastError: 'UND_ERR_SOCKET', reason: 'upstream_unavailable' },
      ],
      // A gateway or request timeout that outlasts the ladder is an upstream timeout, not an outage.
      [
        'HTTP 504',
        jsonResponse(null, 504),
        JsonRpcErrorCode.Timeout,
        'ClinicalTrials.gov timed out (HTTP 504) on the last attempt',
        {
          path: '/studies',
          lastError: 'Error: HTTP 504',
          lastStatus: 504,
          reason: 'upstream_timeout',
        },
      ],
      [
        'HTTP 408',
        jsonResponse(null, 408),
        JsonRpcErrorCode.Timeout,
        'ClinicalTrials.gov timed out (HTTP 408) on the last attempt',
        {
          path: '/studies',
          lastError: 'Error: HTTP 408',
          lastStatus: 408,
          reason: 'upstream_timeout',
        },
      ],
    ])(
      'gives up after 1 + maxRetries attempts, one gap apart, on %s',
      async (_label, answer, code, message, data) => {
        const starts = answerInTurn(answer);

        const err = await advanceUntilSettled(service.searchStudies({}, createMockContext())).catch(
          (e: unknown) => e,
        );

        expect(err).toBeInstanceOf(McpError);
        expect((err as McpError).code).toBe(code);
        expect((err as McpError).message).toBe(message);
        expect((err as McpError).data).toEqual(data);
        expect(gaps(starts)).toEqual([1000, 1000, 1000]);
      },
    );

    it('blames a gateway timeout on the last attempt alone when the ones before it failed another way', async () => {
      answerInTurn(
        jsonResponse(null, 500),
        jsonResponse(null, 500),
        jsonResponse(null, 500),
        jsonResponse(null, 504),
      );

      const err = (await advanceUntilSettled(service.searchStudies({}, createMockContext())).catch(
        (e: unknown) => e,
      )) as McpError;

      expect(err.message).toBe('ClinicalTrials.gov timed out (HTTP 504) on the last attempt');
      expect(err.data).toMatchObject({ lastStatus: 504, reason: 'upstream_timeout' });
      expect(mockFetch).toHaveBeenCalledTimes(4);
    });

    // Backoff above the 1 s gap between starts, so each retry starts exactly
    // its backoff after the attempt before it. Math.random() = 1 stands for the
    // top of its range, which it approaches but never returns.
    it.each([
      [0, [1500, 3000, 3750]],
      [0.5, [2000, 4000, 5000]],
      [1, [2500, 5000, 5000]],
    ])(
      'backs off base × 2^(n−1) with ±25% jitter, never past maxBackoffMs: Math.random() = %s',
      async (random, expected) => {
        const backingOff = new ClinicalTrialsService(testConfig, {
          ...fastOptions,
          baseBackoffMs: 2000,
          maxBackoffMs: 5000,
        });
        const starts = answerInTurn(jsonResponse(null, 503));
        const jitter = vi.spyOn(Math, 'random').mockReturnValue(random);
        try {
          await expect(
            advanceUntilSettled(backingOff.searchStudies({}, createMockContext())),
          ).rejects.toThrow(McpError);
        } finally {
          jitter.mockRestore();
        }

        expect(gaps(starts)).toEqual(expected);
      },
    );

    it('exhausts four attempts that each ran out CT_REQUEST_TIMEOUT_MS as upstream_timeout (#196)', async () => {
      const shortAttempts = new ClinicalTrialsService(
        { ...testConfig, requestTimeoutMs: 2000 },
        fastOptions,
      );
      // Never answers; fails only when the attempt's signal aborts.
      mockFetch.mockImplementation(
        (_url: string, init?: RequestInit) =>
          new Promise((_resolve, reject) => {
            init?.signal?.addEventListener('abort', () => reject(init.signal?.reason), {
              once: true,
            });
          }),
      );

      const err = (await advanceUntilSettled(
        shortAttempts.getStudy('NCT12345678', createMockContext()),
      ).catch((e: unknown) => e)) as McpError;

      expect(err.code).toBe(JsonRpcErrorCode.Timeout);
      expect(err.message).toBe(
        'ClinicalTrials.gov sent no complete answer to /studies/NCT12345678 within 2000 ms on the last attempt',
      );
      expect(err.data).toEqual({
        path: '/studies/NCT12345678',
        lastError: 'TimeoutError',
        timeoutMs: 2000,
        reason: 'upstream_timeout',
      });
      expect(mockFetch).toHaveBeenCalledTimes(4);
    });

    it('keeps one 50 s budget across retries of a body it cannot read (#196)', async () => {
      const manyRetries = new ClinicalTrialsService(testConfig, {
        ...fastOptions,
        maxRetries: 100,
      });
      mockFetch.mockResolvedValue(jsonResponse(null));
      const t0 = Date.now();

      const err = (await advanceUntilSettled(
        manyRetries.searchStudies({}, createMockContext()),
      ).catch((e: unknown) => e)) as McpError;

      // One attempt per 1 s request slot. The 50th fails at 49 s, and the slot
      // after it opens too late for another, so the request ends on that failure.
      expect(mockFetch).toHaveBeenCalledTimes(50);
      expect(Date.now() - t0).toBeGreaterThanOrEqual(49_000);
      expect(Date.now() - t0).toBeLessThan(49_100);
      expect(err.code).toBe(JsonRpcErrorCode.ServiceUnavailable);
      expect(err.data).toEqual({
        path: '/studies',
        lastError: 'Error: API returned JSON of an unexpected shape',
        reason: 'upstream_unavailable',
      });
    });

    it('does not retry an AbortError raised by the caller going away', async () => {
      const controller = new AbortController();
      const abortError = Object.assign(new Error('aborted'), { name: 'AbortError' });
      mockFetch.mockImplementation(async () => {
        controller.abort();
        throw abortError;
      });

      const ctx = createMockContext({ signal: controller.signal });
      await expect(advanceUntilSettled(service.getStudy('NCT12345678', ctx))).rejects.toMatchObject(
        { code: JsonRpcErrorCode.RequestCancelled },
      );
      expect(mockFetch).toHaveBeenCalledTimes(1);
    });

    it('does not retry McpError (non-retryable)', async () => {
      mockFetch.mockResolvedValue(jsonResponse(null, 404));

      await expect(
        advanceUntilSettled(service.getStudy('NCT12345678', createMockContext())),
      ).rejects.toThrow(McpError);
      // 404 → notFound McpError is thrown immediately, no retries
      expect(mockFetch).toHaveBeenCalledTimes(1);
    });

    it('rethrows a TypeError it does not recognize untouched and unretried', async () => {
      const error = new TypeError('Invalid URL');
      mockFetch.mockRejectedValue(error);

      await expect(
        advanceUntilSettled(service.getStudy('NCT12345678', createMockContext())),
      ).rejects.toBe(error);
      expect(mockFetch).toHaveBeenCalledTimes(1);
    });

    /**
     * A refused connection or a host name that does not resolve fails the same
     * way on every attempt, so it is sent once — and still ends as an outage
     * with its transport code, never Bun's message (which names the URL).
     */
    it.each([
      ["Bun's refused connection", bunFetchError('ECONNREFUSED'), 'ECONNREFUSED'],
      ["Node's refused connection", nodeFetchError('ECONNREFUSED'), 'ECONNREFUSED'],
      ["Bun's unresolved host name", bunFetchError('ENOTFOUND'), 'ENOTFOUND'],
      ["Node's unresolved host name", nodeFetchError('ENOTFOUND'), 'ENOTFOUND'],
    ])('ends %s as upstream_unavailable, sent once (#196)', async (_label, error, code) => {
      mockFetch.mockRejectedValue(error);

      const err = (await advanceUntilSettled(
        service.getStudy('NCT12345678', createMockContext()),
      ).catch((e: unknown) => e)) as McpError;

      expect(err).toBeInstanceOf(McpError);
      expect(err.code).toBe(JsonRpcErrorCode.ServiceUnavailable);
      expect(err.message).toBe(
        `ClinicalTrials.gov API unavailable: the connection for /studies/NCT12345678 failed (${code}).`,
      );
      expect(err.data).toEqual({
        path: '/studies/NCT12345678',
        lastError: code,
        reason: 'upstream_unavailable',
      });
      expect(mockFetch).toHaveBeenCalledTimes(1);
    });

    it('checks cancellation before each attempt', async () => {
      const controller = new AbortController();
      mockFetch.mockImplementation(async () => {
        controller.abort();
        return jsonResponse(null, 503);
      });

      const ctx = createMockContext({ signal: controller.signal });
      await expect(advanceUntilSettled(service.searchStudies({}, ctx))).rejects.toMatchObject({
        code: JsonRpcErrorCode.RequestCancelled,
        message: 'Request cancelled by caller',
      });
      expect(mockFetch).toHaveBeenCalledTimes(1);
    });
  });

  describe('request throttling (#92)', () => {
    // MIN_INTERVAL_MS in the service. Held as a local literal rather than
    // exported — the spacing between outbound requests is what callers observe,
    // and asserting it here keeps the constant private.
    const MIN_INTERVAL_MS = 1000;

    /** The `query.cond` of each request, in the order the requests went out. */
    const conditions = () =>
      mockFetch.mock.calls.map(([url]) => new URL(String(url)).searchParams.get('query.cond'));

    it('starts three concurrent callers MIN_INTERVAL_MS apart, in call order', async () => {
      const starts = answerInTurn(jsonResponse({ studies: [] }));
      const ctx = createMockContext();

      const all = Promise.all(
        ['a', 'b', 'c'].map((queryCond) => service.searchStudies({ queryCond }, ctx)),
      );
      // Concurrent callers queue for request slots in arrival order; none may
      // start beside another, so the gaps are MIN_INTERVAL_MS, never ~0ms.
      await vi.advanceTimersByTimeAsync(MIN_INTERVAL_MS - 1);
      expect(starts).toHaveLength(1);
      await vi.advanceTimersByTimeAsync(1);
      expect(starts).toHaveLength(2);
      await advanceUntilSettled(all);

      expect(gaps(starts)).toEqual([MIN_INTERVAL_MS, MIN_INTERVAL_MS]);
      expect(conditions()).toEqual(['a', 'b', 'c']);
    });

    it('starts a caller arriving mid-wait after the one already waiting', async () => {
      const starts = answerInTurn(jsonResponse({ studies: [] }));
      const ctx = createMockContext();

      // The first starts at once and the second waits out the interval. The
      // third arrives halfway through that wait and must land behind it rather
      // than share the second's slot.
      const first = service.searchStudies({ queryCond: 'a' }, ctx);
      const second = service.searchStudies({ queryCond: 'b' }, ctx);
      await vi.advanceTimersByTimeAsync(MIN_INTERVAL_MS / 2);
      const third = service.searchStudies({ queryCond: 'c' }, ctx);
      await vi.advanceTimersByTimeAsync(MIN_INTERVAL_MS / 2);
      expect(starts).toHaveLength(2);
      await vi.advanceTimersByTimeAsync(MIN_INTERVAL_MS - 1);
      expect(starts).toHaveLength(2);
      await advanceUntilSettled(Promise.all([first, second, third]));

      expect(gaps(starts)).toEqual([MIN_INTERVAL_MS, MIN_INTERVAL_MS]);
      expect(conditions()).toEqual(['a', 'b', 'c']);
    });

    it.each([
      ['an upstream rejection', textResponse('Bad request body'), McpError],
      ['a fetch that throws', new TypeError('fetch failed'), TypeError],
    ])(
      'releases the slot of a request that fails with %s, one gap before the next start',
      async (_label, failure, thrown) => {
        const starts = answerInTurn(failure, jsonResponse({ studies: [] }));
        const ctx = createMockContext();

        await expect(service.getStudy('NCT12345678', ctx)).rejects.toBeInstanceOf(thrown);
        const next = service.searchStudies({ queryCond: 'a' }, ctx);
        await vi.advanceTimersByTimeAsync(MIN_INTERVAL_MS - 1);
        expect(starts).toHaveLength(1);
        await expect(advanceUntilSettled(next)).resolves.toMatchObject({ studies: [] });

        expect(gaps(starts)).toEqual([MIN_INTERVAL_MS]);
      },
    );
  });

  describe('HTML response handling', () => {
    it('retries when API returns HTML instead of JSON', async () => {
      mockFetch
        .mockResolvedValueOnce(htmlResponse('<html><body>Error</body></html>'))
        .mockResolvedValueOnce(jsonResponse({ studies: [] }));

      const ctx = createMockContext();
      const result = await advanceUntilSettled(service.searchStudies({}, ctx));

      expect(result.studies).toEqual([]);
      expect(mockFetch).toHaveBeenCalledTimes(2);
    });

    const study = { protocolSection: { identificationModule: { nctId: 'NCT12345678' } } };
    /** A 200 carrying `text` verbatim under `contentType`, read as a real Response reads it. */
    const bodyResponse = (text: string, contentType = 'application/json') => ({
      ok: true,
      status: 200,
      statusText: 'OK',
      headers: new Headers({ 'content-type': contentType }),
      json: () => Promise.resolve(text).then((t) => JSON.parse(t) as unknown),
      text: () => Promise.resolve(text),
    });

    it('retries on DOCTYPE HTML response', async () => {
      mockFetch
        .mockResolvedValueOnce(htmlResponse('<!DOCTYPE html><html>...'))
        .mockResolvedValueOnce(jsonResponse(study));

      const ctx = createMockContext();
      const result = await advanceUntilSettled(service.getStudy('NCT12345678', ctx));

      expect(result).toEqual(study);
      expect(mockFetch).toHaveBeenCalledTimes(2);
    });

    it('parses non-HTML text as JSON when content-type is not json', async () => {
      mockFetch.mockResolvedValue({
        ...bodyResponse(JSON.stringify(study), 'text/plain'),
        json: () => Promise.reject(new Error('nope')),
      });

      const ctx = createMockContext();
      const result = await service.getStudy('NCT12345678', ctx);
      expect(result).toEqual(study);
    });

    it.each([
      ['an HTML page labelled JSON', bodyResponse('<!DOCTYPE html><html><body>Down</body></html>')],
      ['a lowercase doctype', bodyResponse('<!doctype html>\n<title>Down</title>', 'text/html')],
      ['truncated JSON', bodyResponse('{"protocolSection":{"identificationModule":')],
      ['an empty body', bodyResponse('')],
    ])('retries %s one gap later and returns the next answer (#196)', async (_label, first) => {
      const starts = answerInTurn(first, jsonResponse(study));

      const result = await advanceUntilSettled(
        service.getStudy('NCT12345678', createMockContext()),
      );

      expect(result).toEqual(study);
      expect(gaps(starts)).toEqual([1000]);
    });

    /**
     * Each route's 200 body passes an envelope check before anything reads it:
     * the top level only, never each record. One that fails to parse or fails
     * the check is retried as a 503 is, then ends `upstream_unavailable` naming
     * the route — never quoting the body or the parser (#196).
     */
    describe('a 200 body its route cannot read (#196)', () => {
      const html = 'HTML instead of JSON';
      const notJson = 'a body that is not JSON';
      const shape = 'JSON of an unexpected shape';
      const anyRoute: Array<[string, string, string]> = [
        ['not json', 'text/plain', notJson],
        ['{"totalCount":7495,"studies":[{"protocolSection":', 'application/json', notJson],
        ['', 'application/json', notJson],
        ['<!DOCTYPE html><html><body>Down for maintenance</body></html>', 'application/json', html],
        ['<html><body>Down for maintenance</body></html>', 'text/html', html],
        ['null', 'application/json', shape],
        ['42', 'application/json', shape],
        ['"ok"', 'application/json', shape],
      ];
      const objectRoute: Array<[string, string, string]> = [
        ['[]', 'application/json', shape],
        ['{}', 'application/json', shape],
      ];
      const listRoute: Array<[string, string, string]> = [
        ['[]', 'application/json', shape],
        ['{}', 'application/json', shape],
        ['{"x":[]}', 'application/json', shape],
      ];
      const routes = [
        {
          route: 'a search',
          path: '/studies',
          call: () => service.searchStudies({}, createMockContext()),
          bodies: [
            ...objectRoute,
            ['{"totalCount":5}', 'application/json', shape],
            ['{"studies":"x"}', 'application/json', shape],
          ] as Array<[string, string, string]>,
        },
        {
          route: 'a count',
          path: '/studies',
          call: () => service.countStudies({}, createMockContext()),
          bodies: [...objectRoute, ['{"studies":[]}', 'application/json', shape]] as Array<
            [string, string, string]
          >,
        },
        {
          route: 'a study',
          path: '/studies/NCT12345678',
          call: () => service.getStudy('NCT12345678', createMockContext()),
          bodies: [
            ...objectRoute,
            ['{"ok":true}', 'application/json', shape],
            ['{"protocolSection":null}', 'application/json', shape],
            ['{"protocolSection":[]}', 'application/json', shape],
          ] as Array<[string, string, string]>,
        },
        {
          route: 'the field tree',
          path: '/studies/metadata',
          call: () => service.getMetadata(false, createMockContext()),
          bodies: listRoute,
        },
        {
          route: 'the field tree with index-only pieces',
          path: '/studies/metadata',
          call: () => service.getMetadata(true, createMockContext()),
          bodies: listRoute,
        },
        {
          route: 'value statistics',
          path: '/stats/field/values',
          call: () => service.getFieldValues(['OverallStatus'], createMockContext()),
          bodies: listRoute,
        },
      ];
      const cases = routes.flatMap(({ bodies, ...route }) =>
        [...anyRoute, ...bodies].map(([text, contentType, fault]) => ({
          ...route,
          text,
          contentType,
          fault,
        })),
      );

      it.each(cases)(
        'ends $route answered $text ($contentType) upstream_unavailable after retries',
        async ({ call, path, contentType, fault, text }) => {
          mockFetch.mockResolvedValue(bodyResponse(text, contentType));

          const err = (await advanceUntilSettled<unknown>(call()).catch(
            (e: unknown) => e,
          )) as McpError;

          expect(err).toBeInstanceOf(McpError);
          expect(err.code).toBe(JsonRpcErrorCode.ServiceUnavailable);
          expect(err.message).toBe(
            `ClinicalTrials.gov API unavailable after retries: ${path} returned ${fault}.`,
          );
          expect(err.data).toEqual({
            path,
            lastError: `Error: API returned ${fault}`,
            reason: 'upstream_unavailable',
          });
          // Neither runtime's parser text (Bun `JSON Parse error: Unexpected identifier`,
          // Node `Unexpected token`) nor any of the body reaches the message.
          expect(err.message).not.toMatch(
            /Unexpected (token|identifier|EOF)|Parse error|maintenance/,
          );
          expect(mockFetch).toHaveBeenCalledTimes(4);
        },
      );

      /** A field-validating service whose /studies/search-areas read answers `areas()`. */
      function servingSearchAreas(areas: () => unknown) {
        mockFetch.mockImplementation((url: string) => {
          const { pathname, searchParams } = new URL(url);
          if (pathname === '/v2/studies/search-areas') return Promise.resolve(areas());
          if (pathname === '/v2/studies/metadata') {
            return Promise.resolve(
              jsonResponse(
                searchParams.has('includeIndexedOnly') ? INDEXED_METADATA : RECORD_METADATA,
              ),
            );
          }
          return Promise.resolve(jsonResponse({ studies: [] }));
        });
        return new ClinicalTrialsService(testConfig, {
          ...fastOptions,
          validateFieldsLocally: true,
        });
      }

      it.each([
        ['an empty array', '[]'],
        ['an object', '{}'],
        ['unparseable text', 'not json'],
      ])(
        'treats a search-areas read answering %s as failed and keeps nothing of it',
        async (_label, text) => {
          let areas: unknown = bodyResponse(text);
          const svc = servingSearchAreas(() => areas);

          const lookup = await advanceUntilSettled(svc.getAreaIndex(createMockContext()));
          await expect(advanceUntilSettled(lookup!.extended!())).resolves.toBeUndefined();

          // The next call reads it afresh, and keeps it once it reads.
          areas = jsonResponse(SEARCH_AREAS);
          const next = await advanceUntilSettled(svc.getAreaIndex(createMockContext()));
          await expect(advanceUntilSettled(next!.extended!())).resolves.toBeDefined();
        },
      );
    });

    /**
     * The envelope check reads only the top level, so it refuses no 200 the
     * registry serves. Bodies verbatim from ClinicalTrials.gov (2026-11-13);
     * the study records and metadata slices are the suite's own live captures.
     */
    describe('no live 200 is refused (#196)', () => {
      const COUNT_PAGE =
        '{"totalCount":7495,"studies":[\n{"protocolSection":{"identificationModule":{"nctId":"NCT06233123"}}}\n],"nextPageToken":"ZVNj7o2Elu8o3lpyWN2mp7LumpOQJJxuZvCk0A"}';
      const ZERO_COUNT = '{"totalCount":0,"studies":[\n\n]}';
      const SEARCH_PAGE =
        '{"studies":[\n{"protocolSection":{"identificationModule":{"nctId":"NCT06233123","briefTitle":"Efficacy of a Phone Application on Treatment Adherence in Asthmatic Patients in Upper Egypt"}}},\n{"protocolSection":{"identificationModule":{"nctId":"NCT07457762","briefTitle":"AIRDROP: Can we Improve Adherence to Inhaled Treatment for Pulmonary Arterial Hypertension?"}}}\n],"nextPageToken":"ZVNj7o2Elu8o3lpyWN2mp7LumpOQJJxuYPah0A"}';
      const ZERO_SEARCH = '{"studies":[\n\n]}';
      // Page 2 of a walk sent countTotal=true: upstream sends no totalCount past page 1.
      const CONTINUATION_PAGE =
        '{"studies":[\n{"protocolSection":{"identificationModule":{"nctId":"NCT07457762"}}}\n],"nextPageToken":"ZVNj7o2Elu8o3lpyWN2mp7LumpOQJJxuYPah0A"}';
      const OVERALL_STATUS =
        '{"type":"ENUM","piece":"OverallStatus","field":"protocolSection.statusModule.overallStatus","missingStudiesCount":0,"uniqueValuesCount":14,"topValues":[{"value":"COMPLETED","studiesCount":334851},{"value":"UNKNOWN","studiesCount":98754},{"value":"RECRUITING","studiesCount":64888},{"value":"TERMINATED","studiesCount":34718},{"value":"NOT_YET_RECRUITING","studiesCount":30109},{"value":"ACTIVE_NOT_RECRUITING","studiesCount":22148},{"value":"WITHDRAWN","studiesCount":16992},{"value":"ENROLLING_BY_INVITATION","studiesCount":5268},{"value":"SUSPENDED","studiesCount":1757},{"value":"WITHHELD","studiesCount":991},{"value":"NO_LONGER_AVAILABLE","studiesCount":545},{"value":"AVAILABLE","studiesCount":249},{"value":"APPROVED_FOR_MARKETING","studiesCount":245},{"value":"TEMPORARILY_NOT_AVAILABLE","studiesCount":37}]}';
      const PHASE =
        '{"type":"ENUM","piece":"Phase","field":"protocolSection.designModule.phases","missingStudiesCount":145000,"uniqueValuesCount":6,"topValues":[{"value":"NA","studiesCount":241248},{"value":"PHASE2","studiesCount":91006},{"value":"PHASE1","studiesCount":66284},{"value":"PHASE3","studiesCount":50227},{"value":"PHASE4","studiesCount":36106},{"value":"EARLY_PHASE1","studiesCount":6543}]}';

      it.each([
        ['a first count page', COUNT_PAGE, 7495],
        ['a zero-match count', ZERO_COUNT, 0],
      ])('counts %s', async (_label, text, total) => {
        mockFetch.mockResolvedValue(bodyResponse(text));

        await expect(service.countStudies({}, createMockContext())).resolves.toBe(total);
        expect(mockFetch).toHaveBeenCalledTimes(1);
      });

      it.each([
        ['a search page without totalCount', SEARCH_PAGE, {}],
        ['a zero-match search', ZERO_SEARCH, {}],
        [
          'a continuation page sent countTotal=true',
          CONTINUATION_PAGE,
          { countTotal: true, pageToken: 'ZVNj7o2Elu8o3lpyWN2mp7LumpOQJJxuZvCk0A' },
        ],
        ['a first count page read as a search', COUNT_PAGE, { countTotal: true }],
      ])('returns %s', async (_label, text, params) => {
        mockFetch.mockResolvedValue(bodyResponse(text));

        await expect(service.searchStudies(params, createMockContext())).resolves.toEqual(
          JSON.parse(text),
        );
        expect(mockFetch).toHaveBeenCalledTimes(1);
      });

      it.each([
        ['with resultsSection', 'nct03722472'],
        ['without resultsSection', 'nct06323538'],
      ])('returns a study %s', async (_label, fixture) => {
        const { loadStudyFixture } = await import('../../helpers/format-parity.js');
        const record = loadStudyFixture(fixture);
        mockFetch.mockResolvedValue(bodyResponse(JSON.stringify(record)));

        await expect(service.getStudy('NCT03722472', createMockContext())).resolves.toEqual(record);
      });

      it.each([
        ['the field tree', false, RECORD_METADATA],
        ['the field tree with index-only pieces', true, INDEXED_METADATA],
      ])('returns %s', async (_label, includeIndexedOnly, tree) => {
        mockFetch.mockResolvedValue(bodyResponse(JSON.stringify(tree)));

        await expect(service.getMetadata(includeIndexedOnly, createMockContext())).resolves.toEqual(
          tree,
        );
      });

      it.each([
        ['one field', ['OverallStatus'], `[${OVERALL_STATUS}]`],
        ['two fields', ['OverallStatus', 'Phase'], `[${OVERALL_STATUS},${PHASE}]`],
      ])('returns value statistics for %s', async (_label, fields, text) => {
        mockFetch.mockResolvedValue(bodyResponse(text));

        // No field index here, so every piece goes undetermined (#192).
        await expect(service.getFieldValues(fields, createMockContext())).resolves.toEqual({
          stats: JSON.parse(text),
          multiValuedUndetermined: fields,
        });
      });

      it('reads the search areas', async () => {
        mockFetch.mockImplementation((url: string) => {
          const { pathname, searchParams } = new URL(url);
          if (pathname === '/v2/studies/search-areas') {
            return Promise.resolve(bodyResponse(JSON.stringify(SEARCH_AREAS)));
          }
          return Promise.resolve(
            jsonResponse(
              searchParams.has('includeIndexedOnly') ? INDEXED_METADATA : RECORD_METADATA,
            ),
          );
        });
        const svc = new ClinicalTrialsService(testConfig, {
          ...fastOptions,
          validateFieldsLocally: true,
        });

        const lookup = await advanceUntilSettled(svc.getAreaIndex(createMockContext()));

        await expect(advanceUntilSettled(lookup!.extended!())).resolves.toBeDefined();
      });
    });
  });

  /**
   * A /studies 400 refusing a `filter.ids` entry numbers the list from 1 by
   * position in the value sent, repeats counted, and names only the first
   * refused entry. The service names the ID at that position alone, in
   * `data.invalid`; a body that names no item, or one past the end of the
   * list, names every ID sent and no `invalid`. Bodies are the live API's,
   * verbatim (#207).
   */
  describe('#207 a filter.ids refusal names the refused item', () => {
    const refusal = (item: number) =>
      textResponse(`Item ${item} in parameter \`filter.ids\` has incorrect format`);
    /** Twenty IDs as the results tool sends them, NCT00000000 eleventh. */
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
      'NCT00000000',
      'NCT03288740',
      'NCT04280705',
      'NCT05226598',
      'NCT05580003',
      'NCT06760819',
      'NCT99999999',
      'NCT12345678',
      'NCT00000001',
      'NCT01234567',
    ];
    /** The error a search for `filterIds` ends with when /studies answers `response`. */
    const rejectionOf = async (filterIds: string[], response: unknown) => {
      mockFetch.mockResolvedValue(response);
      const outcome = await advanceUntilSettled(
        service.searchStudies({ filterIds }, createMockContext()),
      ).then(
        () => undefined,
        (err: unknown) => err,
      );
      expect(outcome).toBeInstanceOf(McpError);
      return outcome as McpError;
    };

    it.each([
      ['the last of two', ['NCT03548935', 'NCT00000000'], 2],
      ['the first of two', ['NCT00000000', 'NCT03548935'], 1],
      ['the eleventh of twenty', TWENTY, 11],
      ['the third, a repeat counted before it', ['NCT03548935', 'NCT03548935', 'NCT00000000'], 3],
    ])('names only the ID at the item when the body names %s', async (_label, filterIds, item) => {
      const err = await rejectionOf(filterIds, refusal(item));

      expect(mockFetch).toHaveBeenCalledTimes(1);
      expect(err.code).toBe(JsonRpcErrorCode.NotFound);
      expect(err.message).toBe(
        'Study NCT00000000 not found. Verify the NCT ID exists on ClinicalTrials.gov.',
      );
      expect(err.data).toEqual({ reason: 'ids_not_found', invalid: ['NCT00000000'] });
    });

    it.each([
      ['an item past the end of the list', refusal(3)],
      ['item 0', refusal(0)],
      ['the parameter and no item', textResponse('Parameter `filter.ids` has incorrect format')],
      ['no parameter', textResponse('filter.ids has incorrect format for value XYZ')],
    ])(
      'names every sent ID and no invalid one when the body names %s',
      async (_label, response) => {
        const err = await rejectionOf(['NCT03548935', 'NCT00000000'], response);

        expect(err.code).toBe(JsonRpcErrorCode.NotFound);
        expect(err.message).toBe(
          'Study ID(s) not found or rejected by API: NCT03548935, NCT00000000. Verify the NCT IDs exist on ClinicalTrials.gov.',
        );
        expect(err.data).toEqual({ reason: 'ids_not_found' });
      },
    );
  });

  describe('error data wire shape', () => {
    // The service sets `data.reason` and leaves `data.recovery` to the framework,
    // which fills it from the tool or resource contract declaring that reason.
    // These tests attach a synthetic contract covering every reason the service
    // throws and assert the service itself still attaches no hint — a direct
    // service call never reaches the fill. The hint on the wire is asserted
    // through `runToolContract` in tool-contract.test.ts.
    const allReasons = [
      {
        reason: 'study_not_found' as const,
        code: JsonRpcErrorCode.NotFound,
        when: 'No study matched.',
        recovery: 'Verify the NCT ID at clinicaltrials.gov or use the search tool to discover one.',
      },
      {
        reason: 'ids_not_found' as const,
        code: JsonRpcErrorCode.NotFound,
        when: 'Some IDs missing.',
        recovery: 'Verify each NCT ID exists, or call the search tool first to discover valid IDs.',
      },
      {
        reason: 'field_invalid' as const,
        code: JsonRpcErrorCode.ValidationError,
        when: 'Field name not valid.',
        recovery: 'Call the field-definitions tool to browse valid PascalCase piece names instead.',
      },
      {
        reason: 'enum_invalid' as const,
        code: JsonRpcErrorCode.ValidationError,
        when: 'statusFilter or phaseFilter value not accepted.',
        recovery:
          'Call clinicaltrials_get_field_values with fields=["OverallStatus"] to see valid values.',
      },
      {
        reason: 'geo_invalid' as const,
        code: JsonRpcErrorCode.ValidationError,
        when: 'geoFilter is not a well-formed distance() expression.',
        recovery:
          'Build geoFilter as distance(lat,lon,radius) with a mi or km suffix on the radius.',
      },
      {
        reason: 'sort_invalid' as const,
        code: JsonRpcErrorCode.ValidationError,
        when: 'sort is not FieldName:asc or FieldName:desc.',
        recovery:
          'Set sort to FieldName:asc or FieldName:desc, at most two fields comma-separated.',
      },
      {
        reason: 'rate_limited' as const,
        code: JsonRpcErrorCode.RateLimited,
        when: 'Rate limited after retries.',
        recovery:
          'Wait about a minute before retrying; the upstream API enforces a tight rate limit.',
        retryable: true,
      },
    ];

    it('attaches reason=study_not_found, leaving recovery to the contract, on 404 /studies/', async () => {
      mockFetch.mockResolvedValue(jsonResponse(null, 404));
      const ctx = createMockContext({ errors: allReasons });
      try {
        await service.getStudy('NCT12345678', ctx);
        expect.fail('should have thrown');
      } catch (err) {
        expect(err).toBeInstanceOf(McpError);
        const data = (err as McpError).data as Record<string, unknown> | undefined;
        expect(data?.reason).toBe('study_not_found');
        expect(data?.recovery).toBeUndefined();
      }
    });

    it('attaches reason=study_not_found on 400 with "incorrect format" for /studies/', async () => {
      mockFetch.mockResolvedValue(textResponse('has incorrect format', 400));
      const ctx = createMockContext({ errors: allReasons });
      try {
        await service.getStudy('BADID', ctx);
        expect.fail('should have thrown');
      } catch (err) {
        const data = (err as McpError).data as Record<string, unknown> | undefined;
        expect(data?.reason).toBe('study_not_found');
        expect(data?.recovery).toBeUndefined();
      }
    });

    it('attaches reason=ids_not_found for filter.ids rejection', async () => {
      // Verbatim live-API body, which names the parameter in backticks.
      mockFetch.mockResolvedValue(
        textResponse('Item 1 in parameter `filter.ids` has incorrect format'),
      );
      const ctx = createMockContext({ errors: allReasons });
      try {
        await service.searchStudies({ filterIds: ['XYZ'] }, ctx);
        expect.fail('should have thrown');
      } catch (err) {
        const data = (err as McpError).data as Record<string, unknown> | undefined;
        expect(data?.reason).toBe('ids_not_found');
        expect(data?.recovery).toBeUndefined();
      }
    });

    it('attaches reason=field_invalid for "contains invalid field name" 400', async () => {
      mockFetch.mockResolvedValue(
        textResponse("Parameter 'fields' contains invalid field name: 'StudyDesign'"),
      );
      const ctx = createMockContext({ errors: allReasons });
      try {
        await service.searchStudies({ fields: ['StudyDesign'] }, ctx);
        expect.fail('should have thrown');
      } catch (err) {
        const data = (err as McpError).data as Record<string, unknown> | undefined;
        expect(data?.reason).toBe('field_invalid');
        expect(data?.recovery).toBeUndefined();
      }
    });

    it('attaches reason=field_invalid for getFieldValues 404 unknown piece', async () => {
      mockFetch.mockResolvedValue(textResponse('Unknown piece name of field path: BadField', 404));
      const ctx = createMockContext({ errors: allReasons });
      try {
        await service.getFieldValues(['BadField'], ctx);
        expect.fail('should have thrown');
      } catch (err) {
        const data = (err as McpError).data as Record<string, unknown> | undefined;
        expect(data?.reason).toBe('field_invalid');
        expect(data?.recovery).toBeUndefined();
      }
    });

    it('attaches reason=enum_invalid + param/value/recovery on a 400 invalid status value (#57)', async () => {
      mockFetch.mockResolvedValue(
        textResponse('Invalid value in parameter `overallStatus`: `BADSTATUS`'),
      );
      const ctx = createMockContext({ errors: allReasons });
      try {
        await service.searchStudies({ filterOverallStatus: ['BADSTATUS'] }, ctx);
        expect.fail('should have thrown');
      } catch (err) {
        expect(err).toBeInstanceOf(McpError);
        expect((err as McpError).code).toBe(JsonRpcErrorCode.ValidationError);
        const data = (err as McpError).data as Record<string, unknown> | undefined;
        expect(data?.reason).toBe('enum_invalid');
        expect(data?.param).toBe('statusFilter');
        expect(data?.value).toBe('BADSTATUS');
        expect((data?.recovery as { hint?: string } | undefined)?.hint).toContain('OverallStatus');
        // The argument the caller sends next, rendered as a code span in content[].
        expect((err as McpError).literals).toEqual(['fields=["OverallStatus"]']);
      }
    });

    // phaseFilter entries are validated in the tool handlers before any request
    // (#144), so this upstream rejection can only come from the caller's own
    // AREA[Phase] expression in advancedFilter or a query parameter — naming
    // phaseFilter would send the caller to a parameter they never set. The
    // AREA[Phase] spelling comes from the field index; this service runs
    // without one, which names the path (see "an enum value an AREA[]
    // expression carries" for the indexed message).
    it('translates the Essie phase enum error without naming phaseFilter (#71, #144)', async () => {
      mockFetch.mockResolvedValue(
        textResponse(
          'Error parsing query in advanced filter: Allowed values for enum field `protocolSection.designModule.phases` are `NA`, `EARLY_PHASE1`, `PHASE1`, `PHASE2`, `PHASE3`, `PHASE4`',
        ),
      );
      const ctx = createMockContext({ errors: allReasons });
      try {
        await service.searchStudies({ filterAdvanced: 'AREA[Phase]PHASE5' }, ctx);
        expect.fail('should have thrown');
      } catch (err) {
        expect(err).toBeInstanceOf(McpError);
        expect((err as McpError).code).toBe(JsonRpcErrorCode.ValidationError);
        const msg = (err as McpError).message;
        expect(msg).toBe(
          'Invalid value in an AREA[] expression for enum field `protocolSection.designModule.phases`. Valid values: NA, EARLY_PHASE1, PHASE1, PHASE2, PHASE3, PHASE4.',
        );
        expect(msg).not.toContain('phaseFilter');
        const data = (err as McpError).data as Record<string, unknown> | undefined;
        expect(data?.reason).toBe('enum_invalid');
        expect(data).not.toHaveProperty('param');
        expect(data?.validValues).toEqual([
          'NA',
          'EARLY_PHASE1',
          'PHASE1',
          'PHASE2',
          'PHASE3',
          'PHASE4',
        ]);
        expect((data?.recovery as { hint?: string } | undefined)?.hint).toBe(
          'Use one of the valid values: NA, EARLY_PHASE1, PHASE1, PHASE2, PHASE3, PHASE4.',
        );
      }
    });

    it('names an enum field by its upstream path, with no param, when local validation is off', async () => {
      mockFetch.mockResolvedValue(
        textResponse(
          'Error parsing query in advanced filter: Allowed values for enum field `protocolSection.designModule.studyType` are `EXPANDED_ACCESS`, `INTERVENTIONAL`, `OBSERVATIONAL`',
        ),
      );
      const ctx = createMockContext({ errors: allReasons });
      const err = await service
        .searchStudies({ filterAdvanced: 'AREA[StudyType]FOO' }, ctx)
        .catch((e: unknown) => e);
      expect(err).toBeInstanceOf(McpError);
      expect((err as McpError).message).toBe(
        'Invalid value in an AREA[] expression for enum field `protocolSection.designModule.studyType`. Valid values: EXPANDED_ACCESS, INTERVENTIONAL, OBSERVATIONAL.',
      );
      const data = (err as McpError).data as Record<string, unknown>;
      expect(data.reason).toBe('enum_invalid');
      expect(data).not.toHaveProperty('param');
    });

    it('translates sort "incorrect format" error to param-named message with format hint (#71)', async () => {
      mockFetch.mockResolvedValue(textResponse('Item 1 in parameter `sort` has incorrect format'));
      const ctx = createMockContext({ errors: allReasons });
      try {
        await service.searchStudies({ sort: 'EnrollmentCount:descending' }, ctx);
        expect.fail('should have thrown');
      } catch (err) {
        expect(err).toBeInstanceOf(McpError);
        const msg = (err as McpError).message;
        expect(msg).toContain('sort');
        expect(msg).toContain('EnrollmentCount:descending');
        expect(msg).toContain('FieldName:asc');
        expect(msg).toContain('FieldName:desc');
        // sort was the one validation error arriving with no Recovery: line (#93);
        // the typed reason is what lets the contract's hint reach it.
        const data = (err as McpError).data as Record<string, unknown> | undefined;
        expect(data?.reason).toBe('sort_invalid');
        expect(data?.recovery).toBeUndefined();
      }
    });

    it('translates the "Unknown sort field" rejection to the sort_invalid contract (#107)', async () => {
      // Upstream answers a bad sort field name with a bare body that names no
      // parameter, so it matched none of the 400 branches and reached the caller
      // as untyped text — no reason, no recovery, no statement of the shape.
      mockFetch.mockResolvedValue(textResponse('Unknown sort field'));
      const ctx = createMockContext({ errors: allReasons });
      try {
        await service.searchStudies({ sort: 'Bogus:desc' }, ctx);
        expect.fail('should have thrown');
      } catch (err) {
        expect(err).toBeInstanceOf(McpError);
        expect((err as McpError).code).toBe(JsonRpcErrorCode.ValidationError);
        const msg = (err as McpError).message;
        expect(msg).toContain('sort');
        expect(msg).toContain("'Bogus:desc'");
        expect(msg).toContain('FieldName:asc');
        expect(msg).toContain('FieldName:desc');
        expect(msg).toContain('clinicaltrials_get_field_definitions');
        const data = (err as McpError).data as Record<string, unknown> | undefined;
        expect(data?.reason).toBe('sort_invalid');
        expect(data?.value).toBe('Bogus:desc');
        expect(data?.recovery).toBeUndefined();
      }
    });

    it('translates a directionless "Unknown sort field" rejection the same way (#107)', async () => {
      // `EnrollmentCount descending` (no colon) reaches upstream as one opaque
      // field name and draws the same body.
      mockFetch.mockResolvedValue(textResponse('Unknown sort field'));
      const ctx = createMockContext({ errors: allReasons });
      try {
        await service.searchStudies({ sort: 'EnrollmentCount descending' }, ctx);
        expect.fail('should have thrown');
      } catch (err) {
        const data = (err as McpError).data as Record<string, unknown> | undefined;
        expect(data?.reason).toBe('sort_invalid');
        expect((err as McpError).message).toContain("'EnrollmentCount descending'");
      }
    });

    it('translates the 2-item cap rejection and states the cap (#107)', async () => {
      // Upstream names `sort` in backticks here, but through a phrase the
      // `incorrect format` branch never sees.
      mockFetch.mockResolvedValue(
        textResponse('Parameter `sort` must contain no more than 2 items'),
      );
      const ctx = createMockContext({ errors: allReasons });
      try {
        await service.searchStudies({ sort: 'A:desc,B:desc,C:desc' }, ctx);
        expect.fail('should have thrown');
      } catch (err) {
        const msg = (err as McpError).message;
        expect(msg).toContain("'A:desc,B:desc,C:desc'");
        expect(msg).toContain('3');
        expect(msg).toContain('2');
        const data = (err as McpError).data as Record<string, unknown> | undefined;
        expect(data?.reason).toBe('sort_invalid');
      }
    });

    it('translates the "Unsupported sort field type" rejection for a real but unsortable field (#107)', async () => {
      // BriefTitle is a valid piece name that upstream refuses to sort on, so
      // no field-name index can catch it ahead of the call.
      mockFetch.mockResolvedValue(textResponse('Unsupported sort field type: text'));
      const ctx = createMockContext({ errors: allReasons });
      try {
        await service.searchStudies({ sort: 'BriefTitle:desc' }, ctx);
        expect.fail('should have thrown');
      } catch (err) {
        const msg = (err as McpError).message;
        expect(msg).toContain("'BriefTitle:desc'");
        expect(msg).toContain('text');
        const data = (err as McpError).data as Record<string, unknown> | undefined;
        expect(data?.reason).toBe('sort_invalid');
      }
    });

    it('leaves an unrelated 400 body on the generic tail rather than blaming sort (#107)', async () => {
      // The sort branch keys on sort-specific bodies, not merely on a sort being
      // present — an unrelated rejection must not be relabelled sort_invalid.
      mockFetch.mockResolvedValue(textResponse('Something else went wrong'));
      const ctx = createMockContext({ errors: allReasons });
      try {
        await service.searchStudies({ sort: 'LastUpdatePostDate:desc' }, ctx);
        expect.fail('should have thrown');
      } catch (err) {
        const data = (err as McpError).data as Record<string, unknown> | undefined;
        expect(data?.reason).toBeUndefined();
        expect((err as McpError).message).toContain('Something else went wrong');
      }
    });

    // A bare radius is accepted upstream but read as meters, so it alone is told so.
    it.each([
      ['near Seattle', false],
      ['distance(47.6062,-122.3321,50)', true],
    ])(
      'names geoFilter and its shape on a filter.geo "incorrect format" rejection of %s (#93)',
      async (filterGeo, readAsMeters) => {
        // Live-API body for every malformed geoFilter value.
        mockFetch.mockResolvedValue(textResponse('Parameter `filter.geo` has incorrect format'));
        const ctx = createMockContext({ errors: allReasons });
        try {
          await service.searchStudies({ filterGeo }, ctx);
          expect.fail('should have thrown');
        } catch (err) {
          expect(err).toBeInstanceOf(McpError);
          expect((err as McpError).code).toBe(JsonRpcErrorCode.ValidationError);
          const msg = (err as McpError).message;
          expect(msg).toContain('geoFilter');
          expect(msg).toContain(`'${filterGeo}'`);
          expect(msg).toContain('distance(lat,lon,radius)');
          expect(msg.includes('meters')).toBe(readAsMeters);
          // The raw upstream body no longer passes through verbatim.
          expect(msg).not.toContain('Invalid request format');
          const data = (err as McpError).data as Record<string, unknown> | undefined;
          expect(data?.reason).toBe('geo_invalid');
          expect(data?.recovery).toBeUndefined();
        }
      },
    );

    it('blames the parameter upstream names when a bad geoFilter rides with a valid sort (#93)', async () => {
      // Upstream answers this pair by naming filter.geo only. Inferring the
      // offender from which params were sent would report a sort error for a
      // perfectly good sort value.
      mockFetch.mockResolvedValue(textResponse('Parameter `filter.geo` has incorrect format'));
      const ctx = createMockContext({ errors: allReasons });
      try {
        await service.searchStudies(
          { filterGeo: 'near Seattle', sort: 'LastUpdatePostDate:desc' },
          ctx,
        );
        expect.fail('should have thrown');
      } catch (err) {
        const data = (err as McpError).data as Record<string, unknown> | undefined;
        expect(data?.reason).toBe('geo_invalid');
        expect((err as McpError).message).not.toContain('LastUpdatePostDate');
      }
    });

    it('blames sort when upstream names sort and a geoFilter is also present (#93)', async () => {
      mockFetch.mockResolvedValue(textResponse('Item 1 in parameter `sort` has incorrect format'));
      const ctx = createMockContext({ errors: allReasons });
      try {
        await service.searchStudies(
          { filterGeo: 'distance(47.6062,-122.3321,50mi)', sort: 'EnrollmentCount:descending' },
          ctx,
        );
        expect.fail('should have thrown');
      } catch (err) {
        const data = (err as McpError).data as Record<string, unknown> | undefined;
        expect(data?.reason).toBe('sort_invalid');
      }
    });

    it('dead code: "Invalid value in parameter `phase`" never fires (phase always routes through filter.advanced)', async () => {
      // Verify the upstreamParamInfo no longer has a `phase` entry — the API
      // only uses filter.advanced (AREA[Phase]) so this error shape never
      // appears in practice. The test confirms the removed mapping doesn't
      // silently restore itself.
      mockFetch.mockResolvedValue(textResponse('Invalid value in parameter `phase`: `PHASE5`'));
      const ctx = createMockContext({ errors: allReasons });
      try {
        await service.searchStudies({}, ctx);
        expect.fail('should have thrown');
      } catch (err) {
        expect(err).toBeInstanceOf(McpError);
        const data = (err as McpError).data as Record<string, unknown> | undefined;
        // Should still surface as enum_invalid but WITHOUT a `param` entry
        // since the `phase` upstream key is no longer in upstreamParamInfo.
        expect(data?.reason).toBe('enum_invalid');
        expect(data?.param).toBeUndefined();
      }
    });

    // The parameter name is upstream's, read out of the body; a name an object
    // literal's prototype carries must read as no known parameter, not as one.
    it.each(['constructor', '__proto__'])(
      'reads an upstream parameter named %s as no parameter the caller set',
      async (upstreamParam) => {
        mockFetch.mockResolvedValue(
          textResponse(`Invalid value in parameter \`${upstreamParam}\`: \`BADSTATUS\``),
        );
        const err = await advanceUntilSettled(
          service.searchStudies({ filterOverallStatus: ['BADSTATUS'] }, createMockContext()),
        ).catch((e: unknown) => e);

        expect(err).toBeInstanceOf(McpError);
        expect((err as McpError).message).toBe(
          'Invalid value for the filter parameter. \'BADSTATUS\' is not a valid value. Call clinicaltrials_get_field_values with fields=["OverallStatus"] to discover valid enum values.',
        );
        expect((err as McpError).data).toEqual({
          reason: 'enum_invalid',
          recovery: {
            hint: 'Call clinicaltrials_get_field_values with fields=["OverallStatus"] to see valid values.',
          },
          value: 'BADSTATUS',
        });
      },
    );

    it('attaches reason=rate_limited after 429 retries exhaust', async () => {
      mockFetch.mockResolvedValue(jsonResponse(null, 429));
      const ctx = createMockContext({ errors: allReasons });
      try {
        await advanceUntilSettled(service.searchStudies({}, ctx));
        expect.fail('should have thrown');
      } catch (err) {
        const data = (err as McpError).data as Record<string, unknown> | undefined;
        expect(data?.reason).toBe('rate_limited');
        expect(data?.recovery).toBeUndefined();
      }
    });

    // The two upstream-failure reasons (#196) ride data.reason alone, as every
    // service reason does: the declaring contract supplies the hint.
    it.each([
      ['a 503 on every attempt', jsonResponse(null, 503), 'upstream_unavailable'],
      ['a body that is not the route’s JSON', jsonResponse({}), 'upstream_unavailable'],
      ['HTTP 403', jsonResponse(null, 403), 'upstream_rejected'],
    ])('attaches its reason and no recovery for %s', async (_label, answer, reason) => {
      mockFetch.mockResolvedValue(answer);
      const ctx = createMockContext({ errors: allReasons });

      const err = (await advanceUntilSettled(service.searchStudies({}, ctx)).catch(
        (e: unknown) => e,
      )) as McpError;

      expect(err.code).toBe(JsonRpcErrorCode.ServiceUnavailable);
      expect(err.data?.reason).toBe(reason);
      expect(err.data?.recovery).toBeUndefined();
    });

    it('omits recovery.hint when no contract is attached (service stays contract-agnostic)', async () => {
      mockFetch.mockResolvedValue(jsonResponse(null, 404));
      const ctx = createMockContext();
      try {
        await service.getStudy('NCT12345678', ctx);
        expect.fail('should have thrown');
      } catch (err) {
        const data = (err as McpError).data as Record<string, unknown> | undefined;
        expect(data?.reason).toBe('study_not_found');
        expect(data?.recovery).toBeUndefined();
      }
    });
  });

  describe('field validation (validateFieldsLocally=true)', () => {
    const sampleMetadata: FieldNode[] = [
      {
        name: 'protocolSection',
        children: [
          {
            name: 'identificationModule',
            children: [
              { name: 'nctId', piece: 'NCTId', type: 'STRING' },
              { name: 'briefTitle', piece: 'BriefTitle', type: 'STRING' },
            ],
          },
          {
            name: 'conditionsModule',
            children: [{ name: 'conditions', piece: 'Condition', type: 'STRING' }],
          },
          {
            name: 'designModule',
            children: [
              {
                name: 'enrollmentInfo',
                piece: 'EnrollmentCount',
                // The live tree's type: `sort` suggestions come only from date
                // and numeric types (#184), and upstream lists no `INTEGER`.
                type: 'integer',
                description: 'Number of participants enrolled in the study.',
              },
            ],
          },
        ],
      },
    ];
    /** The includeIndexedOnly form: the same tree plus one index-only piece. */
    const sampleIndexed: FieldNode[] = [
      ...sampleMetadata,
      { name: 'numLocations', piece: 'NumLocations', type: 'short', indexedOnly: true },
    ];

    /**
     * Answer each endpoint by its path: both metadata reads with `metadata`
     * (by default the sample tree, with its index-only piece on the
     * includeIndexedOnly read), the search-areas read with SEARCH_AREAS, the
     * search and the field-values read with `primary`; anything else is an
     * unmocked request.
     */
    function mockByRoute(routes: { metadata?: unknown; primary?: unknown } = {}) {
      mockFetch.mockImplementation((url: string | URL) => {
        const { pathname, searchParams } = new URL(String(url));
        if (pathname === '/v2/studies/metadata') {
          return Promise.resolve(
            routes.metadata ??
              jsonResponse(searchParams.has('includeIndexedOnly') ? sampleIndexed : sampleMetadata),
          );
        }
        if (pathname === '/v2/studies/search-areas') {
          return Promise.resolve(jsonResponse(SEARCH_AREAS));
        }
        if (pathname === '/v2/studies' || pathname === '/v2/stats/field/values') {
          return Promise.resolve(routes.primary ?? jsonResponse({ studies: [] }));
        }
        return Promise.reject(new Error('unmocked fetch'));
      });
    }

    let validatingService: ClinicalTrialsService;
    beforeEach(() => {
      validatingService = new ClinicalTrialsService(testConfig, {
        ...fastOptions,
        validateFieldsLocally: true,
      });
    });

    it('rejects searchStudies with an invalid field name before hitting the API', async () => {
      mockByRoute();
      const ctx = createMockContext();
      await expect(
        validatingService.searchStudies({ fields: ['ConditionList'] }, ctx),
      ).rejects.toThrow(/Invalid field name: 'ConditionList'/);
      // Only the metadata fetch should have happened — no /studies call.
      const studiesCalls = mockFetch.mock.calls.filter((c) => {
        const u = typeof c[0] === 'string' ? c[0] : (c[0] as URL).toString();
        return !u.includes('/studies/metadata');
      });
      expect(studiesCalls).toHaveLength(0);
    });

    it('case-folds a sort field name before the request, the way fields are (#107)', async () => {
      // `fields` has had this since #44; `sort` reached upstream raw and drew an
      // `Unknown sort field` rejection for a pure casing mistake.
      mockByRoute();
      const ctx = createMockContext();
      await advanceUntilSettled(
        validatingService.searchStudies({ sort: 'enrollmentCount:desc' }, ctx),
      );

      const studiesCall = mockFetch.mock.calls
        .map((c) => (typeof c[0] === 'string' ? c[0] : (c[0] as URL).toString()))
        .find((u) => !u.includes('/studies/metadata'));
      expect(new URL(studiesCall!).searchParams.get('sort')).toBe('EnrollmentCount:desc');
    });

    it('trims the whitespace upstream rejects around a sort item (#107)', async () => {
      // ClinicalTrials.gov answers `A:desc, B:asc` with "Item 2 in parameter
      // `sort` has incorrect format" — the space is the whole defect.
      mockByRoute();
      const ctx = createMockContext();
      await advanceUntilSettled(
        validatingService.searchStudies({ sort: ' NCTId:asc, briefTitle:desc' }, ctx),
      );

      const studiesCall = mockFetch.mock.calls
        .map((c) => (typeof c[0] === 'string' ? c[0] : (c[0] as URL).toString()))
        .find((u) => !u.includes('/studies/metadata'));
      expect(new URL(studiesCall!).searchParams.get('sort')).toBe('NCTId:asc,BriefTitle:desc');
    });

    it('lowercases an ASC/DESC direction suffix (#107)', async () => {
      // Upstream accepts only lowercase; `EnrollmentCount:DESC` is rejected.
      mockByRoute();
      const ctx = createMockContext();
      await advanceUntilSettled(
        validatingService.searchStudies({ sort: 'EnrollmentCount:DESC' }, ctx),
      );

      const studiesCall = mockFetch.mock.calls
        .map((c) => (typeof c[0] === 'string' ? c[0] : (c[0] as URL).toString()))
        .find((u) => !u.includes('/studies/metadata'));
      expect(new URL(studiesCall!).searchParams.get('sort')).toBe('EnrollmentCount:desc');
    });

    it('leaves @relevance and an unrecognized sort field untouched (#107)', async () => {
      // The index knows which pieces exist, not which upstream will sort on, so
      // normalization never rejects — it only applies exact, ambiguity-free
      // fixes and lets upstream judge the rest. `@relevance` names no field.
      mockByRoute();
      const ctx = createMockContext();
      await advanceUntilSettled(validatingService.searchStudies({ sort: '@relevance' }, ctx));
      const first = mockFetch.mock.calls
        .map((c) => (typeof c[0] === 'string' ? c[0] : (c[0] as URL).toString()))
        .find((u) => !u.includes('/studies/metadata'));
      expect(new URL(first!).searchParams.get('sort')).toBe('@relevance');

      mockFetch.mockClear();
      mockByRoute();
      // An unrecognized name also reads the index-only and search-area sources
      // first (#179), one gap apart on the fake clock.
      const next = createMockContext();
      await advanceUntilSettled(validatingService.searchStudies({ sort: 'Bogus:desc' }, next));
      const paths = mockFetch.mock.calls.map(([u]) => {
        const url = new URL(String(u));
        return `${url.pathname}${url.searchParams.has('includeIndexedOnly') ? '?indexed' : ''}`;
      });
      // The field index is cached from the first call; the second tier is read,
      // and loads, before the search goes out with the name as written.
      expect(paths).toEqual([
        '/v2/studies/metadata?indexed',
        '/v2/studies/search-areas',
        '/v2/studies',
      ]);
      expect(
        (next.log as unknown as { calls: Array<{ level: string }> }).calls.filter(
          (c) => c.level === 'warning',
        ),
      ).toEqual([]);
      const second = mockFetch.mock.calls
        .map((c) => (typeof c[0] === 'string' ? c[0] : (c[0] as URL).toString()))
        .find((u) => new URL(u).pathname === '/v2/studies');
      expect(new URL(second!).searchParams.get('sort')).toBe('Bogus:desc');
    });

    it('offers did-you-mean suggestions on an unknown sort field name (#107)', async () => {
      // The same nearestPieces machinery an invalid `fields` entry gets.
      mockByRoute({ primary: textResponse('Unknown sort field') });
      const ctx = createMockContext();
      try {
        await advanceUntilSettled(validatingService.searchStudies({ sort: 'Enrolment:desc' }, ctx));
        expect.fail('should have thrown');
      } catch (err) {
        const msg = (err as McpError).message;
        expect(msg).toContain('did you mean');
        expect(msg).toContain("'EnrollmentCount'");
        expect((err as McpError).data).toMatchObject({ reason: 'sort_invalid' });
      }
    });

    it('omits the did-you-mean clause when nothing is close to the bad field (#112)', async () => {
      // 'Bogus' shares no token and no meaningful edit distance with any piece.
      // Naming three unrelated fields sent the caller after a name the scorer
      // had no reason to propose; the bare header plus the recovery hint is the
      // honest answer.
      mockByRoute();
      const ctx = createMockContext();
      try {
        await validatingService.searchStudies({ fields: ['Bogus'] }, ctx);
        expect.fail('should have thrown');
      } catch (err) {
        const error = err as McpError;
        expect(error.message).toBe("Invalid field name: 'Bogus'.");
        expect(error.message).not.toContain('did you mean');
        const data = error.data as Record<string, unknown>;
        expect(data.reason).toBe('field_invalid');
        expect(data.invalid).toEqual(['Bogus']);
        expect(data.suggestions).toBeUndefined();
      }
    });

    it('omits the blame clause on an unknown sort field with no close piece (#112)', async () => {
      // #107 gave nearestPieces a second consumer. Not every piece is sortable,
      // so an unrelated suggestion here costs a caller two failures: the field
      // name, then `Unsupported sort field type`.
      mockByRoute({ primary: textResponse('Unknown sort field') });
      const ctx = createMockContext();
      try {
        await advanceUntilSettled(validatingService.searchStudies({ sort: 'Bogus:desc' }, ctx));
        expect.fail('should have thrown');
      } catch (err) {
        const msg = (err as McpError).message;
        expect(msg).not.toContain('did you mean');
        expect(msg).toContain('does not recognize the sort field name.');
        expect(msg).toContain('clinicaltrials_get_field_definitions');
        expect((err as McpError).data).toMatchObject({ reason: 'sort_invalid' });
      }
    });

    it('suggests nearest matches for a typo', async () => {
      mockByRoute();
      const ctx = createMockContext();
      try {
        await validatingService.searchStudies({ fields: ['ConditionList'] }, ctx);
        expect.fail('should have thrown');
      } catch (err) {
        const msg = (err as McpError).message;
        expect(msg).toContain('did you mean');
        expect(msg).toContain("'Condition'");
      }
    });

    it('passes through when all fields are valid', async () => {
      mockByRoute();
      const ctx = createMockContext();
      const result = await advanceUntilSettled(
        validatingService.searchStudies({ fields: ['NCTId', 'BriefTitle'] }, ctx),
      );
      expect(result.studies).toEqual([]);
    });

    it('rejects getFieldValues with an invalid field name', async () => {
      mockByRoute();
      const ctx = createMockContext();
      // A record-tier miss reads the index-only pieces first, a pacer gap later (#194).
      await expect(
        advanceUntilSettled(validatingService.getFieldValues(['NotAField'], ctx)),
      ).rejects.toThrow(/Invalid field name: 'NotAField'/);
      const sent = mockFetch.mock.calls.map(([u]) => new URL(String(u)).pathname);
      expect(sent).not.toContain('/v2/stats/field/values');
    });

    it('fails open when metadata is unreachable so the request still proceeds', async () => {
      mockByRoute({
        metadata: jsonResponse(null, 404),
        primary: jsonResponse({ studies: [] }),
      });
      const ctx = createMockContext();
      const result = await advanceUntilSettled(
        validatingService.searchStudies({ fields: ['BadName'] }, ctx),
      );
      expect(result.studies).toEqual([]);
    });

    it('caches the field index across multiple calls', async () => {
      let metadataCalls = 0;
      mockFetch.mockImplementation((url: string | URL) => {
        const u = typeof url === 'string' ? url : url.toString();
        if (u.includes('/studies/metadata')) {
          metadataCalls += 1;
          return Promise.resolve(jsonResponse(sampleMetadata));
        }
        return Promise.resolve(jsonResponse({ studies: [] }));
      });
      const ctx = createMockContext();
      await advanceUntilSettled(validatingService.searchStudies({ fields: ['NCTId'] }, ctx));
      await advanceUntilSettled(validatingService.searchStudies({ fields: ['BriefTitle'] }, ctx));
      expect(metadataCalls).toBe(1);
    });

    it('silently normalizes case-only field-name mismatches before validation', async () => {
      mockByRoute();
      const ctx = createMockContext();
      // `nctid` and `BRIEFTITLE` both have unambiguous case-folded canonicals
      // in the sample metadata. Should pass through without throwing.
      const result = await advanceUntilSettled(
        validatingService.searchStudies({ fields: ['nctid', 'BRIEFTITLE'] }, ctx),
      );
      expect(result.studies).toEqual([]);
      // Confirm the upstream call used the canonical names.
      const studiesCall = mockFetch.mock.calls.find((c) => {
        const u = typeof c[0] === 'string' ? c[0] : (c[0] as URL).toString();
        return u.includes('/studies') && !u.includes('/metadata');
      });
      expect(studiesCall).toBeDefined();
      const url = new URL(studiesCall![0] as string);
      expect(url.searchParams.get('fields')).toBe('NCTId|BriefTitle');
    });

    it('silently strips leading/trailing whitespace before validation', async () => {
      mockByRoute();
      const ctx = createMockContext();
      const result = await advanceUntilSettled(
        validatingService.searchStudies({ fields: [' NCTId ', 'BriefTitle\t'] }, ctx),
      );
      expect(result.studies).toEqual([]);
      const studiesCall = mockFetch.mock.calls.find((c) => {
        const u = typeof c[0] === 'string' ? c[0] : (c[0] as URL).toString();
        return u.includes('/studies') && !u.includes('/metadata');
      });
      const url = new URL(studiesCall![0] as string);
      expect(url.searchParams.get('fields')).toBe('NCTId|BriefTitle');
    });

    it('still throws on truly invalid names that are not case- or whitespace-correctable', async () => {
      mockByRoute();
      const ctx = createMockContext();
      await expect(
        validatingService.searchStudies({ fields: ['BriefSubtitle'] }, ctx),
      ).rejects.toThrow(/Invalid field name: 'BriefSubtitle'/);
    });

    it('auto-corrects a colloquial alias to its canonical piece (#60)', async () => {
      // "RecruitmentStatus" is the CT.gov UI label for the OverallStatus enum but
      // is not a v2 piece name. The rename map rewrites it before validation, like
      // the case/whitespace fixes, so the call succeeds instead of erroring.
      const metadata: FieldNode[] = [
        {
          name: 'protocolSection',
          children: [
            {
              name: 'statusModule',
              children: [{ name: 'overallStatus', piece: 'OverallStatus', type: 'STRING' }],
            },
          ],
        },
      ];
      mockByRoute({
        metadata: jsonResponse(metadata),
        primary: jsonResponse([
          {
            field: 'protocolSection.statusModule.overallStatus',
            piece: 'OverallStatus',
            type: 'ENUM',
            missingStudiesCount: 0,
            uniqueValuesCount: 14,
            topValues: [{ value: 'COMPLETED', studiesCount: 334_851 }],
          },
        ]),
      });
      const ctx = createMockContext();

      await advanceUntilSettled(validatingService.getFieldValues(['RecruitmentStatus'], ctx));

      const valuesCall = mockFetch.mock.calls
        .map((c) => (typeof c[0] === 'string' ? c[0] : (c[0] as URL).toString()))
        .find((u) => u.includes('/stats/field/values'));
      expect(valuesCall).toBeDefined();
      expect(new URL(valuesCall!).searchParams.get('fields')).toBe('OverallStatus');
    });

    // Metadata fixture covering every cardinality shape the flag must read:
    // an array-typed piece (Phase → Phase[], #85), a scalar piece with no
    // repeated ancestor (OverallStatus → Status), a scalar piece one array
    // ancestor deep (LocationCountry under Location[], #121), and one two
    // array ancestors deep (LocationContactName under Contact[] under
    // Location[]). Mirrors the live tree's shapes.
    const cardinalityMetadata: FieldNode[] = [
      {
        name: 'protocolSection',
        children: [
          {
            name: 'statusModule',
            children: [{ name: 'overallStatus', piece: 'OverallStatus', type: 'Status' }],
          },
          {
            name: 'designModule',
            children: [{ name: 'phases', piece: 'Phase', type: 'Phase[]', isEnum: true }],
          },
          {
            name: 'contactsLocationsModule',
            children: [
              {
                name: 'locations',
                piece: 'Location',
                type: 'Location[]',
                children: [
                  { name: 'country', piece: 'LocationCountry', type: 'text' },
                  {
                    name: 'contacts',
                    piece: 'LocationContact',
                    type: 'Contact[]',
                    children: [{ name: 'name', piece: 'LocationContactName', type: 'text' }],
                  },
                ],
              },
            ],
          },
        ],
      },
    ];

    it('flags array-typed fields as multiValued, leaving scalar fields unflagged (#85)', async () => {
      mockFetch.mockImplementation((url: string | URL) => {
        const u = typeof url === 'string' ? url : url.toString();
        if (u.includes('/studies/metadata')) {
          return Promise.resolve(jsonResponse(cardinalityMetadata));
        }
        // /stats/field/values response — type here is the value domain, not the
        // array marker, so multiValued must come from the metadata node type.
        return Promise.resolve(
          jsonResponse([
            { field: 'Phase', piece: 'Phase', type: 'ENUM', missingStudiesCount: 139770 },
            {
              field: 'OverallStatus',
              piece: 'OverallStatus',
              type: 'ENUM',
              missingStudiesCount: 0,
            },
          ]),
        );
      });
      const ctx = createMockContext();

      const result = await advanceUntilSettled(
        validatingService.getFieldValues(['Phase', 'OverallStatus'], ctx),
      );

      const phase = result.stats.find((s) => s.piece === 'Phase');
      const status = result.stats.find((s) => s.piece === 'OverallStatus');
      expect(phase?.multiValued).toBe(true);
      // Scalar field: flag is absent (not set to false).
      expect(status?.multiValued).toBeUndefined();
    });

    // A scalar leaf under a repeated object occurs once per repetition, so its
    // value buckets sum above the study total exactly as an array leaf's do —
    // the leaf's own type is not the cardinality signal (#121).
    it('flags a scalar field nested under an array-typed ancestor as multiValued (#121)', async () => {
      mockFetch.mockImplementation((url: string | URL) => {
        const u = typeof url === 'string' ? url : url.toString();
        if (u.includes('/studies/metadata')) {
          return Promise.resolve(jsonResponse(cardinalityMetadata));
        }
        return Promise.resolve(
          jsonResponse([
            {
              field: 'protocolSection.contactsLocationsModule.locations.country',
              piece: 'LocationCountry',
              type: 'STRING',
              missingStudiesCount: 60566,
              uniqueValuesCount: 226,
              topValues: [{ value: 'United States', studiesCount: 300000 }],
            },
          ]),
        );
      });
      const ctx = createMockContext();

      const result = await advanceUntilSettled(
        validatingService.getFieldValues(['LocationCountry'], ctx),
      );
      expect(result.stats[0]?.multiValued).toBe(true);
    });

    it('flags a field two array-typed ancestors deep (#121)', async () => {
      mockFetch.mockImplementation((url: string | URL) => {
        const u = typeof url === 'string' ? url : url.toString();
        if (u.includes('/studies/metadata')) {
          return Promise.resolve(jsonResponse(cardinalityMetadata));
        }
        return Promise.resolve(
          jsonResponse([
            {
              field: 'protocolSection.contactsLocationsModule.locations.contacts.name',
              piece: 'LocationContactName',
              type: 'STRING',
              missingStudiesCount: 1,
            },
          ]),
        );
      });
      const ctx = createMockContext();

      const result = await advanceUntilSettled(
        validatingService.getFieldValues(['LocationContactName'], ctx),
      );
      expect(result.stats[0]?.multiValued).toBe(true);
    });

    it('leaves the provider counts byte-for-byte unchanged when flagging (#121)', async () => {
      const upstream = {
        field: 'protocolSection.contactsLocationsModule.locations.country',
        piece: 'LocationCountry',
        type: 'STRING',
        missingStudiesCount: 60566,
        uniqueValuesCount: 226,
        topValues: [
          { value: 'United States', studiesCount: 300000 },
          { value: 'France', studiesCount: 40000 },
        ],
      };
      mockFetch.mockImplementation((url: string | URL) => {
        const u = typeof url === 'string' ? url : url.toString();
        if (u.includes('/studies/metadata')) {
          return Promise.resolve(jsonResponse(cardinalityMetadata));
        }
        return Promise.resolve(jsonResponse([structuredClone(upstream)]));
      });
      const ctx = createMockContext();

      const result = await advanceUntilSettled(
        validatingService.getFieldValues(['LocationCountry'], ctx),
      );
      // Only multiValued is added; every provider-supplied number survives.
      expect(result.stats[0]).toEqual({ ...upstream, multiValued: true });
    });

    it('keeps a field with no array-typed ancestor at any depth unflagged (#121)', async () => {
      mockFetch.mockImplementation((url: string | URL) => {
        const u = typeof url === 'string' ? url : url.toString();
        if (u.includes('/studies/metadata')) {
          return Promise.resolve(jsonResponse(cardinalityMetadata));
        }
        return Promise.resolve(
          jsonResponse([
            {
              field: 'protocolSection.statusModule.overallStatus',
              piece: 'OverallStatus',
              type: 'ENUM',
              missingStudiesCount: 0,
            },
          ]),
        );
      });
      const ctx = createMockContext();

      const result = await advanceUntilSettled(
        validatingService.getFieldValues(['OverallStatus'], ctx),
      );
      expect(result.stats[0]?.multiValued).toBeUndefined();
    });

    it('does not flag multiValued when the metadata index is unreachable (#85 fail-open)', async () => {
      mockFetch.mockImplementation((url: string | URL) => {
        const u = typeof url === 'string' ? url : url.toString();
        if (u.includes('/studies/metadata')) {
          return Promise.resolve(jsonResponse(null, 404));
        }
        return Promise.resolve(
          jsonResponse([{ field: 'Phase', piece: 'Phase', type: 'ENUM', missingStudiesCount: 0 }]),
        );
      });
      const ctx = createMockContext();

      const result = await advanceUntilSettled(validatingService.getFieldValues(['Phase'], ctx));
      expect(result.stats[0]?.multiValued).toBeUndefined();
    });

    it('attaches reason=field_invalid on validation failure, leaving recovery to the contract', async () => {
      mockByRoute();
      const ctx = createMockContext();
      try {
        await validatingService.searchStudies({ fields: ['Bogus'] }, ctx);
        expect.fail('should have thrown');
      } catch (err) {
        const data = (err as McpError).data as Record<string, unknown>;
        expect(data?.reason).toBe('field_invalid');
        expect(Array.isArray(data?.invalid)).toBe(true);
        expect(data?.recovery).toBeUndefined();
      }
    });
  });

  // What a name's metadata type decides: which pieces a `sort` suggestion may
  // name (#184), which paths `fields` maps to a piece (#189), and which pieces
  // clinicaltrials_get_field_values refuses as groups of fields (#191).
  describe('field and sort names against the live data model (#184, #189, #191)', () => {
    type Ctx = ReturnType<typeof createMockContext>;
    /** A live node: name, piece, sourceType, type, and altPieceNames verbatim (captured 2026-11-09). */
    const leaf = (
      name: string,
      piece: string,
      sourceType: string,
      type: string,
      altPieceNames?: string[],
    ): FieldNode => ({
      name,
      piece,
      sourceType,
      type,
      ...(altPieceNames ? { altPieceNames } : {}),
    });
    /** A live `STRUCT` node, a group of fields. */
    const group = (
      name: string,
      piece: string,
      type: string,
      children: FieldNode[],
    ): FieldNode => ({
      name,
      piece,
      sourceType: 'STRUCT',
      type,
      children,
    });

    /**
     * A slice of `/studies/metadata`: the pieces the three issues name, beside
     * the near misses a suggestion must never land on — groups, text, enums,
     * `DateType`. `indexed` is the `includeIndexedOnly=true` read, which adds
     * three index-only nodes where upstream puts them.
     */
    const model = (indexed: boolean): FieldNode[] => {
      const io = (node: FieldNode) => (indexed ? [{ ...node, indexedOnly: true }] : []);
      return [
        group('protocolSection', 'ProtocolSection', 'ProtocolSection', [
          group('identificationModule', 'IdentificationModule', 'IdentificationModule', [
            leaf('nctId', 'NCTId', 'TEXT', 'nct', ['NCT-ID']),
            leaf('briefTitle', 'BriefTitle', 'TEXT', 'text', ['BRIEF-TITLE']),
            leaf('officialTitle', 'OfficialTitle', 'TEXT', 'text', ['OFFICIAL-TITLE']),
          ]),
          group('statusModule', 'StatusModule', 'StatusModule', [
            leaf('statusVerifiedDate', 'StatusVerifiedDate', 'DATE', 'PartialDate', [
              'VERIFICATION-DATE',
            ]),
            leaf('overallStatus', 'OverallStatus', 'TEXT', 'Status', ['OVERALL-STATUS']),
            group('startDateStruct', 'StartDateStruct', 'PartialDateStruct', [
              leaf('date', 'StartDate', 'DATE', 'PartialDate', ['START-DATE']),
              leaf('type', 'StartDateType', 'TEXT', 'DateType'),
            ]),
            group('completionDateStruct', 'CompletionDateStruct', 'PartialDateStruct', [
              leaf('date', 'CompletionDate', 'DATE', 'PartialDate', ['COMPLETION-DATE']),
              leaf('type', 'CompletionDateType', 'TEXT', 'DateType'),
            ]),
            group('studyFirstPostDateStruct', 'StudyFirstPostDateStruct', 'DateStruct', [
              leaf('date', 'StudyFirstPostDate', 'DATE', 'NormalizedDate', ['STUDY-FIRST-POSTED']),
            ]),
            leaf('lastUpdateSubmitDate', 'LastUpdateSubmitDate', 'DATE', 'NormalizedDate', [
              'LAST-UPDATE-SUBMITTED',
              'LAST-RELEASE-DATE',
            ]),
            group('lastUpdatePostDateStruct', 'LastUpdatePostDateStruct', 'DateStruct', [
              leaf('date', 'LastUpdatePostDate', 'DATE', 'NormalizedDate', ['LAST-UPDATE-POSTED']),
              leaf('type', 'LastUpdatePostDateType', 'TEXT', 'DateType'),
              ...io(
                leaf(
                  'lastUpdatePostYear',
                  'LastUpdatePostYear',
                  'FUNC MinYear(LastUpdatePostDate)',
                  'short',
                ),
              ),
            ]),
          ]),
          group(
            'sponsorCollaboratorsModule',
            'SponsorCollaboratorsModule',
            'SponsorCollaboratorsModule',
            [
              group('leadSponsor', 'LeadSponsor', 'Sponsor', [
                leaf('name', 'LeadSponsorName', 'TEXT', 'text', ['SPONSOR', 'LEAD-SPONSOR']),
                leaf('class', 'LeadSponsorClass', 'TEXT', 'AgencyClass', ['LEAD-SPONSOR-CLASS']),
              ]),
            ],
          ),
          group('conditionsModule', 'ConditionsModule', 'ConditionsModule', [
            leaf('conditions', 'Condition', 'TEXT', 'text[]', ['CONDITIONS']),
          ]),
          group('designModule', 'DesignModule', 'DesignModule', [
            leaf('phases', 'Phase', 'TEXT', 'Phase[]', ['PHASE']),
            group('enrollmentInfo', 'EnrollmentInfo', 'EnrollmentInfo', [
              leaf('count', 'EnrollmentCount', 'NUMERIC', 'integer', ['ENROLLMENT']),
              leaf('type', 'EnrollmentType', 'TEXT', 'EnrollmentType'),
            ]),
          ]),
          group('armsInterventionsModule', 'ArmsInterventionsModule', 'ArmsInterventionsModule', [
            group('armGroups', 'ArmGroup', 'ArmGroup[]', [
              leaf('label', 'ArmGroupLabel', 'TEXT', 'text', ['ARM-GROUP-LABEL']),
              leaf('type', 'ArmGroupType', 'TEXT', 'ArmGroupType', [
                'ARM-GROUP-TYPE',
                'ARM-GROUP-TYPES',
              ]),
            ]),
          ]),
          group('contactsLocationsModule', 'ContactsLocationsModule', 'ContactsLocationsModule', [
            group('locations', 'Location', 'Location[]', [
              leaf('facility', 'LocationFacility', 'TEXT', 'text', ['LOCATION-NAME', 'FACILITY']),
              leaf('status', 'LocationStatus', 'TEXT', 'RecruitmentStatus', ['LOCATION-STATUS']),
              leaf(
                'geoPoint',
                'LocationGeoPoint',
                'FUNC GeoPoint(LocationCity, LocationState, LocationCountry)',
                'GeoPoint',
              ),
              ...io(
                leaf(
                  'countryCode',
                  'LocationCountryCode',
                  'FUNC CountryCode(LocationCountry)',
                  'keyword',
                ),
              ),
            ]),
            ...io(
              leaf('numLocations', 'NumLocations', 'FUNC NOccrs(Location)', 'short', [
                'NUMBER-OF-LOCATIONS',
              ]),
            ),
          ]),
        ]),
        group('derivedSection', 'DerivedSection', 'DerivedSection', [
          group('conditionBrowseModule', 'ConditionBrowseModule', 'BrowseModule', [
            group('meshes', 'ConditionMesh', 'Mesh[]', [
              leaf('id', 'ConditionMeshId', 'TEXT', 'text'),
              leaf('term', 'ConditionMeshTerm', 'TEXT', 'text'),
            ]),
            group('browseLeaves', 'ConditionBrowseLeaf', 'BrowseLeaf[]', [
              leaf('relevance', 'ConditionBrowseLeafRelevance', 'TEXT', 'BrowseLeafRelevance'),
            ]),
          ]),
          group('interventionBrowseModule', 'InterventionBrowseModule', 'BrowseModule', [
            group('browseLeaves', 'InterventionBrowseLeaf', 'BrowseLeaf[]', [
              leaf('relevance', 'InterventionBrowseLeafRelevance', 'TEXT', 'BrowseLeafRelevance'),
            ]),
          ]),
        ]),
      ];
    };

    /** Each piece's node in the indexed read, walked here rather than by the code under test. */
    const nodeOf = new Map<string, FieldNode>();
    const walk = (nodes: FieldNode[]): void => {
      for (const node of nodes) {
        if (node.piece) nodeOf.set(node.piece, node);
        walk(node.children ?? []);
      }
    };
    walk(model(true));
    /** The types upstream sorts on, `[]` stripped (#184's upstream table, 2026-11-09). */
    const SORTABLE = new Set([
      'NormalizedDate',
      'PartialDate',
      'DateTimeMinutes',
      'integer',
      'long',
      'short',
    ]);
    const sorts = (piece: string) =>
      SORTABLE.has(nodeOf.get(piece)?.type?.replace(/\[\]$/, '') ?? '');

    /** Answer each endpoint by its path; a search and a field-values read get `primary`. */
    const routes = ({
      metadata = jsonResponse(model(false)),
      primary = jsonResponse({ studies: [] }),
    }: {
      metadata?: unknown;
      primary?: unknown;
    } = {}) =>
      mockFetch.mockImplementation((url: string | URL) => {
        const { pathname, searchParams } = new URL(String(url));
        if (pathname === '/v2/studies/metadata') {
          return Promise.resolve(
            searchParams.get('includeIndexedOnly') === 'true'
              ? jsonResponse(model(true))
              : metadata,
          );
        }
        if (pathname === '/v2/studies/search-areas') {
          return Promise.resolve(jsonResponse(SEARCH_AREAS));
        }
        if (pathname === '/v2/studies' || pathname === '/v2/stats/field/values') {
          return Promise.resolve(primary);
        }
        return Promise.reject(new Error('unmocked fetch'));
      });

    /** Every request sent, as URLs. */
    const requests = () => mockFetch.mock.calls.map(([url]) => new URL(String(url)));
    /** The searches and field-values reads sent — every request but a reference read. */
    const primaryRequests = () =>
      requests().filter(
        ({ pathname }) => pathname === '/v2/studies' || pathname === '/v2/stats/field/values',
      );
    /** Whether either second-tier source was read. */
    const readSecondTier = () =>
      requests().some(
        (u) =>
          u.pathname === '/v2/studies/search-areas' || u.searchParams.has('includeIndexedOnly'),
      );

    /** Settle `pending` on the fake clock and return the error it rejects with. */
    const rejection = (pending: Promise<unknown>): Promise<McpError> =>
      advanceUntilSettled(pending).then(
        () => {
          throw new Error('expected a rejection');
        },
        (err: unknown) => err as McpError,
      );

    /** The names each `'X' — did you mean …?` clause in `message` offers, keyed by X. */
    const didYouMean = (message: string) =>
      Object.fromEntries(
        [...message.matchAll(/'([^']+)' — did you mean ((?:'[^']+'(?:, )?)+)\?/g)].map(
          ([, name, list]) => [name, [...list!.matchAll(/'([^']+)'/g)].map(([, p]) => p)],
        ),
      );

    const SORTABLE_GUIDANCE =
      'Sort on a date or numeric field (e.g. LastUpdatePostDate, EnrollmentCount), or use "@relevance".';

    let validating: ClinicalTrialsService;
    beforeEach(() => {
      validating = new ClinicalTrialsService(testConfig, {
        ...fastOptions,
        validateFieldsLocally: true,
      });
    });

    describe('sort suggestions name only fields upstream sorts on (#184)', () => {
      // Each list is what this slice answers. The full live tree leads each with
      // the same pieces and may add more this slice omits (StudyFirstPostDate
      // for StartDateStruct ranks on its description, which the slice leaves
      // out). Before the fix, the pool was every record piece: `Enrolment` drew
      // EnrollmentInfo (STRUCT) and EnrollmentType (enum) too.
      it.each([
        ['conditionsearch', 'Unknown sort field', {}],
        ['title:asc', 'Unknown sort field', {}],
        ['Bogus:desc', 'Unknown sort field', {}],
        ['Enrolment:desc', 'Unknown sort field', { Enrolment: ['EnrollmentCount'] }],
        ['NumLocation:desc', 'Unknown sort field', { NumLocation: ['NumLocations'] }],
        ['NumberOfLocations:desc', 'Unknown sort field', { NumberOfLocations: ['NumLocations'] }],
        [
          'lastupdate:desc',
          'Unknown sort field',
          { lastupdate: ['LastUpdatePostDate', 'LastUpdateSubmitDate'] },
        ],
        ['startdat:desc', 'Unknown sort field', { startdat: ['StartDate'] }],
        ['Status:desc', 'Unknown sort field', { Status: ['StatusVerifiedDate'] }],
        [
          'StartDateStruct:desc',
          'Unsupported sort field type: PartialDateStruct',
          { StartDateStruct: ['StartDate', 'CompletionDate'] },
        ],
        [
          'OverallStatus:asc',
          'Unsupported sort field type: Status',
          { OverallStatus: ['StatusVerifiedDate'] },
        ],
        ['LeadSponsor:asc', 'Unsupported sort field type: Sponsor', {}],
        ['LocationCountryCode:asc', 'Unsupported sort field type: keyword', {}],
        ['BriefTitle:asc', 'Unsupported sort field type: text', {}],
      ] as const)('%s (%s)', async (sort, body, offered) => {
        routes({ primary: textResponse(body) });
        const err = await rejection(validating.searchStudies({ sort }, createMockContext()));

        expect(err.data).toEqual({ reason: 'sort_invalid', value: sort });
        expect(didYouMean(err.message)).toEqual(offered);
        for (const piece of Object.values(offered).flat()) {
          expect(sorts(piece), `${piece} sorts`).toBe(true);
        }
        // Both branches say what sorts, the unknown-name one included.
        expect(err.message).toContain(SORTABLE_GUIDANCE);
      });

      it('keeps today’s message, with no suggestion, for an unsortable piece no sortable one resembles', async () => {
        routes({ primary: textResponse('Unsupported sort field type: text') });
        const err = await rejection(
          validating.searchStudies({ sort: 'Condition:asc' }, createMockContext()),
        );

        expect(err.message).toBe(
          `Invalid value for \`sort\`: 'Condition:asc'. ClinicalTrials.gov does not sort on text fields. ${SORTABLE_GUIDANCE} Format must be FieldName:asc or FieldName:desc (e.g. "LastUpdatePostDate:desc", "EnrollmentCount:asc"). Max 2 fields comma-separated.`,
        );
      });
    });

    describe('a relevance sort goes out as @relevance (#184)', () => {
      const rewrites = [
        ['relevance', '@relevance'],
        ['Relevance:desc', '@relevance:desc'],
        ['RELEVANCE:ASC', '@relevance:asc'],
        ['@Relevance', '@relevance'],
      ] as const;

      it.each([
        [
          'with local validation disabled',
          () => service,
          () => mockFetch.mockResolvedValue(jsonResponse({ studies: [] })),
        ],
        ['with the field index loaded', () => validating, () => routes()],
        [
          'with the metadata unavailable',
          () => validating,
          () => routes({ metadata: jsonResponse(null, 404) }),
        ],
      ] as const)('%s', async (_name, subject, mock) => {
        mock();
        const logs: Array<ReturnType<typeof logCallsOf>> = [];
        for (const sort of [...rewrites.map(([from]) => from), '@relevance']) {
          const ctx = createMockContext();
          await advanceUntilSettled(subject().searchStudies({ sort }, ctx));
          logs.push(logCallsOf(ctx).filter((c) => c.msg === 'Sort field auto-corrected'));
        }

        expect(primaryRequests().map((u) => u.searchParams.get('sort'))).toEqual([
          ...rewrites.map(([, to]) => to),
          '@relevance',
        ]);
        expect(logs).toEqual([
          ...rewrites.map(([from, to]) => [
            {
              level: 'notice',
              msg: 'Sort field auto-corrected',
              data: { corrections: [{ from, to }] },
            },
          ]),
          [],
        ]);
        // `@relevance` names no field, so it never reads the second tier.
        expect(readSecondTier()).toBe(false);
      });

      it('logs one notice carrying the relevance rewrite beside the field-name fold', async () => {
        routes();
        const ctx = createMockContext();
        await advanceUntilSettled(
          validating.searchStudies({ sort: 'relevance,enrollmentCount:desc' }, ctx),
        );

        expect(primaryRequests().map((u) => u.searchParams.get('sort'))).toEqual([
          '@relevance,EnrollmentCount:desc',
        ]);
        expect(logCallsOf(ctx).filter((c) => c.msg === 'Sort field auto-corrected')).toEqual([
          {
            level: 'notice',
            msg: 'Sort field auto-corrected',
            data: {
              corrections: [
                { from: 'relevance', to: '@relevance' },
                { from: 'enrollmentCount:desc', to: 'EnrollmentCount:desc' },
              ],
            },
          },
        ]);
      });

      it('fits filter IDs to the rewritten sort, which is three bytes longer (#163)', async () => {
        /**
         * The #163 arithmetic: n IDs fit while pad + sort + 14n ≤ 7877, where
         * `&sort=%40relevance` takes 18 bytes and `&sort=relevance` 15. With a
         * 7707-byte pad, 10 IDs fit the sort that goes out; measured on the sort
         * as written, 11 would, leaving the paging reserve 3 bytes short.
         */
        mockFetch.mockResolvedValue(jsonResponse({ studies: [] }));
        const result = await service.searchStudies(
          {
            queryTerm: 'a'.repeat(7707),
            filterIds: ids(15),
            includeUnknownEnrollment: true,
            sort: 'relevance',
          },
          createMockContext(),
        );

        const [sent] = primaryRequests();
        expect(sent?.searchParams.get('filter.ids')?.split('|')).toEqual(ids(10));
        expect(result.deferredIds).toEqual(ids(5, 10));
        expect(sent?.searchParams.get('sort')).toBe('@relevance');
      });
    });

    describe('a metadata path in fields goes out as its piece (#189)', () => {
      it('sends the reproduction’s two paths as NCTId|OverallStatus, naming both in one notice', async () => {
        routes();
        const ctx = createMockContext();
        const fields = [
          'protocolSection.identificationModule.nctId',
          'protocolSection.statusModule.overallStatus',
        ];
        await advanceUntilSettled(validating.searchStudies({ fields }, ctx));

        expect(primaryRequests().map((u) => u.searchParams.get('fields'))).toEqual([
          'NCTId|OverallStatus',
        ]);
        expect(logCallsOf(ctx)).toContainEqual({
          level: 'notice',
          msg: 'Field names auto-corrected',
          data: {
            corrections: [
              { from: fields[0], to: 'NCTId' },
              { from: fields[1], to: 'OverallStatus' },
            ],
          },
        });
      });

      it.each([
        // A module or section path names its own piece, which a search returns whole.
        ['protocolSection.statusModule', 'StatusModule'],
        ['protocolSection.StatusModule.OverallStatus', 'OverallStatus'],
        ['PROTOCOLSECTION.STATUSMODULE.OVERALLSTATUS', 'OverallStatus'],
        [' protocolSection.statusModule.overallStatus\t', 'OverallStatus'],
        ['protocolSection.sponsorCollaboratorsModule.leadSponsor.name', 'LeadSponsorName'],
        ['derivedSection.conditionBrowseModule.meshes.term', 'ConditionMeshTerm'],
      ])('sends %j as %s', async (path, piece) => {
        routes();
        await advanceUntilSettled(
          validating.searchStudies({ fields: [path] }, createMockContext()),
        );

        expect(primaryRequests().map((u) => u.searchParams.get('fields'))).toEqual([piece]);
      });

      it('reads value statistics for a leaf path as its piece', async () => {
        const stats = [{ field: 'OverallStatus', piece: 'OverallStatus', type: 'ENUM' }];
        routes({ primary: jsonResponse(stats) });
        const result = await advanceUntilSettled(
          validating.getFieldValues(
            ['protocolSection.statusModule.overallStatus'],
            createMockContext(),
          ),
        );

        expect(result).toEqual({ stats });
        expect(primaryRequests().map((u) => u.searchParams.get('fields'))).toEqual([
          'OverallStatus',
        ]);
      });

      it('refuses a module path on value statistics as the group it names', async () => {
        routes({ primary: jsonResponse([]) });
        const err = await rejection(
          validating.getFieldValues(['protocolSection.statusModule'], createMockContext()),
        );

        expect(err.data).toEqual({
          reason: 'field_invalid',
          invalid: ['StatusModule'],
          suggestions: {
            StatusModule: ['StatusVerifiedDate', 'OverallStatus', 'LastUpdateSubmitDate'],
          },
        });
        expect(primaryRequests()).toEqual([]);
      });

      it('ranks a dotted name no path matches on its last segment, never on a module or section', async () => {
        routes();
        const phase = await rejection(
          validating.searchStudies(
            { fields: ['protocolSection.designModule.phase'] },
            createMockContext(),
          ),
        );
        const nope = await rejection(
          validating.searchStudies(
            { fields: ['protocolSection.statusModule.nope'] },
            createMockContext(),
          ),
        );

        expect(phase.message).toBe(
          "Invalid field name: 'protocolSection.designModule.phase'. 'protocolSection.designModule.phase' — did you mean 'Phase'?",
        );
        expect(phase.data).toEqual({
          reason: 'field_invalid',
          invalid: ['protocolSection.designModule.phase'],
          suggestions: { 'protocolSection.designModule.phase': ['Phase'] },
        });
        expect(nope.message).toBe("Invalid field name: 'protocolSection.statusModule.nope'.");
        expect(nope.data).toEqual({
          reason: 'field_invalid',
          invalid: ['protocolSection.statusModule.nope'],
        });
        expect(primaryRequests()).toEqual([]);
      });

      it('sends a path unchanged when the metadata is unavailable', async () => {
        const path = 'protocolSection.statusModule.overallStatus';
        const unavailable = jsonResponse(null, 503);
        routes({ metadata: unavailable });
        await advanceUntilSettled(
          validating.searchStudies({ fields: [path] }, createMockContext()),
        );
        routes({
          metadata: unavailable,
          primary: jsonResponse([{ field: path, piece: 'OverallStatus', type: 'ENUM' }]),
        });
        await advanceUntilSettled(validating.getFieldValues([path], createMockContext()));

        expect(primaryRequests().map((u) => u.searchParams.get('fields'))).toEqual([path, path]);
      });
    });

    describe('value statistics refuse a group of fields (#191)', () => {
      it('names a group with its leaf pieces before any request', async () => {
        routes({ primary: jsonResponse([]) });
        const err = await rejection(
          validating.getFieldValues(['ConditionMesh'], createMockContext()),
        );

        expect(err.code).toBe(JsonRpcErrorCode.ValidationError);
        expect(err.message).toBe(
          "'ConditionMesh' is a group of fields; ClinicalTrials.gov counts values in its leaf pieces only: 'ConditionMeshId', 'ConditionMeshTerm'.",
        );
        expect(err.data).toEqual({
          reason: 'field_invalid',
          invalid: ['ConditionMesh'],
          suggestions: { ConditionMesh: ['ConditionMeshId', 'ConditionMeshTerm'] },
        });
        expect(primaryRequests()).toEqual([]);
      });

      it('names every group in the call, and only the groups, beside a valid leaf', async () => {
        routes({ primary: jsonResponse([]) });
        const err = await rejection(
          validating.getFieldValues(['Phase', 'LeadSponsor', 'ArmGroup'], createMockContext()),
        );

        expect(err.message).toBe(
          "'LeadSponsor' is a group of fields; ClinicalTrials.gov counts values in its leaf pieces only: 'LeadSponsorName', 'LeadSponsorClass'. 'ArmGroup' is a group of fields; ClinicalTrials.gov counts values in its leaf pieces only: 'ArmGroupLabel', 'ArmGroupType'.",
        );
        expect(err.data).toEqual({
          reason: 'field_invalid',
          invalid: ['LeadSponsor', 'ArmGroup'],
          suggestions: {
            LeadSponsor: ['LeadSponsorName', 'LeadSponsorClass'],
            ArmGroup: ['ArmGroupLabel', 'ArmGroupType'],
          },
        });
        expect(primaryRequests()).toEqual([]);
      });

      it('points a group holding only groups at its drill path, listing no leaves', async () => {
        routes({ primary: jsonResponse([]) });
        const err = await rejection(
          validating.getFieldValues(['ProtocolSection'], createMockContext()),
        );

        expect(err.message).toBe(
          `'ProtocolSection' holds only groups of fields; call clinicaltrials_get_field_definitions with mode="drill" and path="protocolSection" to find its leaf pieces.`,
        );
        expect(err.data).toEqual({ reason: 'field_invalid', invalid: ['ProtocolSection'] });
        expect(primaryRequests()).toEqual([]);
      });

      it('reports an unknown name and a group in one refusal, in input order', async () => {
        routes({ primary: jsonResponse([]) });
        const err = await rejection(
          validating.getFieldValues(['ConditionMesh', 'Bogus', 'Phase'], createMockContext()),
        );

        expect(err.message).toBe(
          "Invalid field name: 'Bogus'. 'ConditionMesh' is a group of fields; ClinicalTrials.gov counts values in its leaf pieces only: 'ConditionMeshId', 'ConditionMeshTerm'.",
        );
        expect(err.data).toEqual({
          reason: 'field_invalid',
          invalid: ['ConditionMesh', 'Bogus'],
          suggestions: { ConditionMesh: ['ConditionMeshId', 'ConditionMeshTerm'] },
        });
      });

      it('never suggests a group for an unknown name there, though a search still does', async () => {
        routes({ primary: jsonResponse([]) });
        const values = await rejection(validating.getFieldValues(['Status'], createMockContext()));
        const search = await rejection(
          validating.searchStudies({ fields: ['Status'] }, createMockContext()),
        );

        const offered = (err: McpError) =>
          (err.data as { suggestions: { Status: string[] } }).suggestions.Status;
        expect(offered(values)).toEqual(['StatusVerifiedDate', 'OverallStatus', 'LocationStatus']);
        for (const piece of offered(values)) {
          expect(nodeOf.get(piece)?.sourceType, piece).not.toBe('STRUCT');
        }
        expect(offered(search)).toContain('StatusModule');
      });

      it('still sends a group in a search’s fields, which returns it whole', async () => {
        routes();
        await advanceUntilSettled(
          validating.searchStudies(
            { fields: ['ConditionMesh', 'StatusModule'] },
            createMockContext(),
          ),
        );

        expect(primaryRequests().map((u) => u.searchParams.get('fields'))).toEqual([
          'ConditionMesh|StatusModule',
        ]);
      });

      describe('the upstream refusal, `Unsupported field type`', () => {
        const NOTE =
          'It counts values in leaf pieces of other types: a group of fields such as LeadSponsor or ConditionMesh is refused the same way, and its leaf pieces (LeadSponsorName, ConditionMeshTerm) are counted.';

        it.each([[['LocationGeoPoint']], [['Phase', 'LocationGeoPoint']]])(
          'names the leaf whose type it reports among %j',
          async (fields) => {
            routes({ primary: textResponse('Unsupported field type: GeoPoint') });
            const err = await rejection(validating.getFieldValues(fields, createMockContext()));

            expect(err.message).toBe(
              `Invalid field for value statistics: 'LocationGeoPoint' has type GeoPoint, which ClinicalTrials.gov does not count. ${NOTE}`,
            );
            expect(err.data).toEqual({ reason: 'field_invalid', invalid: ['LocationGeoPoint'] });
            expect(primaryRequests()).toHaveLength(1);
          },
        );

        it('names the one field sent when the metadata is unavailable', async () => {
          routes({
            metadata: jsonResponse(null, 404),
            primary: textResponse('Unsupported field type: Mesh'),
          });
          const err = await rejection(
            validating.getFieldValues(['ConditionMesh'], createMockContext()),
          );

          expect(err.message).toBe(
            `Invalid field for value statistics: 'ConditionMesh' has type Mesh, which ClinicalTrials.gov does not count. ${NOTE}`,
          );
          expect(err.data).toEqual({ reason: 'field_invalid', invalid: ['ConditionMesh'] });
        });

        it('names none of several fields sent without local validation, since upstream does not say', async () => {
          mockFetch.mockResolvedValue(textResponse('Unsupported field type: Sponsor'));
          const err = await rejection(
            service.getFieldValues(['Phase', 'LeadSponsor'], createMockContext()),
          );

          expect(err.message).toBe(
            `Invalid field for value statistics: ClinicalTrials.gov does not count fields of type Sponsor, and does not say which of 'Phase', 'LeadSponsor' has it. ${NOTE}`,
          );
          expect(err.data).toEqual({ reason: 'field_invalid' });
        });
      });
    });

    it.each([
      ['a search', (fields: string[], ctx: Ctx) => validating.searchStudies({ fields }, ctx)],
      ['value statistics', (fields: string[], ctx: Ctx) => validating.getFieldValues(fields, ctx)],
    ] as const)('refuses `constructor` on %s as unknown, never a rename', async (_, call) => {
      // The rename table was an object literal, so `constructor` read Object's
      // prototype and went on as a function.
      routes({ primary: jsonResponse([]) });
      for (const name of ['constructor', 'Constructor']) {
        const err = await rejection(call([name], createMockContext()));
        expect(err.message).toBe(`Invalid field name: '${name}'.`);
        expect(err.data).toEqual({ reason: 'field_invalid', invalid: [name] });
      }
      expect(primaryRequests()).toEqual([]);
    });

    describe("the caller's cancellation during the field-index load", () => {
      it.each([
        ['value statistics', (ctx: Ctx) => validating.getFieldValues(['Phase'], ctx)],
        [
          'a search with fields',
          (ctx: Ctx) => validating.searchStudies({ fields: ['NCTId'] }, ctx),
        ],
        // No warning was logged here before either: upstream would have been
        // spared only by the cancellation check ahead of each request.
        [
          'a search with a sort',
          (ctx: Ctx) => validating.searchStudies({ sort: 'enrollmentCount:desc' }, ctx),
        ],
      ] as const)('ends %s as RequestCancelled, never as metadata unavailable', async (_, call) => {
        const controller = new AbortController();
        mockFetch.mockImplementation((_url: string | URL, init?: RequestInit) => {
          const pending = new Promise((_resolve, reject) => {
            init?.signal?.addEventListener('abort', () => reject(init.signal?.reason));
          });
          controller.abort();
          return pending;
        });
        const ctx = createMockContext({ signal: controller.signal });
        const err = await rejection(call(ctx));

        expect(err.code).toBe(JsonRpcErrorCode.RequestCancelled);
        expect(logCallsOf(ctx).filter((c) => c.level === 'warning')).toEqual([]);
        expect(primaryRequests()).toEqual([]);
      });
    });

    describe('parseUnsupportedFieldType', () => {
      it.each([
        ['Unsupported field type: Mesh', 'Mesh'],
        ['Unsupported field type: GeoPoint', 'GeoPoint'],
        ['Unsupported field type:IdentificationModule', 'IdentificationModule'],
        ['Unsupported field type: ArmGroup', 'ArmGroup'],
      ])('reads %j', (text, type) => {
        expect(parseUnsupportedFieldType(text)).toBe(type);
      });

      it.each([
        'Unsupported sort field type: text',
        'Unknown piece name of field path: Bogus',
        'Unsupported field type: ',
        '',
      ])('reads no type in %j', (text) => {
        expect(parseUnsupportedFieldType(text)).toBeUndefined();
      });

      describe('stays linear on caller-sized text', { timeout: 0 }, () => {
        it.each([
          ...LINE_BREAK_SHAPES.map(([name, shape]) => [name, shape, undefined] as const),
          [
            'a whitespace run after the colon',
            (n: number) => `Unsupported field type:${' '.repeat(n)}`,
            undefined,
          ],
          [
            'a whitespace run after the colon, then a type',
            (n: number) => `Unsupported field type:${'\n \t'.repeat(n / 3)}GeoPoint`,
            'GeoPoint',
          ],
          // Each prefix's type is the next prefix's first word.
          [
            'repeated prefixes',
            (n: number) => 'Unsupported field type: '.repeat(n / 24),
            'Unsupported',
          ],
          [
            'repeated prefixes with no space or type',
            (n: number) => 'Unsupported field type:'.repeat(n / 23).replaceAll(':', ':.'),
            undefined,
          ],
        ] as const)('%s', (_name, shape, type) => {
          expectLinearGrowth((input) => {
            if (parseUnsupportedFieldType(input) !== type) throw new Error('unexpected type');
          }, shape);
        });

        it('a type as long as the request allows', () => {
          expectLinearGrowth(
            (input) => {
              if (parseUnsupportedFieldType(input)?.length !== input.length - 24) {
                throw new Error('type cut short');
              }
            },
            (n) => `Unsupported field type: ${'X'.repeat(n)}`,
          );
        });
      });
    });
  });

  describe('AREA[] field names (#170)', () => {
    const parseError = (detail: string, where = 'advanced filter') =>
      textResponse(`Error parsing query in ${where}: ${detail}`);

    /** Answer /studies/metadata with `metadata` and every other request with `primary`. */
    const route = (primary: unknown, metadata: unknown = jsonResponse(AREA_METADATA)) =>
      mockFetch.mockImplementation((url: string | URL) =>
        Promise.resolve(String(url).includes('/studies/metadata') ? metadata : primary),
      );
    const metadataRequests = () =>
      mockFetch.mock.calls.filter((c) => String(c[0]).includes('/studies/metadata')).length;

    /** The error `call` rejects with. */
    const rejection = async (call: () => Promise<unknown>): Promise<McpError> => {
      try {
        await call();
      } catch (err) {
        return err as McpError;
      }
      throw new Error('expected a rejection');
    };

    /** Requests beside the search: metadata and search-area reads. */
    const reads = () => mockFetch.mock.calls.filter((c) => !String(c[0]).includes('/v2/studies?'));
    /** filter.advanced as the service sends a caller's expression, the enrollment sentinel beside it. */
    const withSentinel = (expression: string) =>
      `(${expression}) AND (NOT AREA[EnrollmentCount]99999999)`;
    /** A rejection as one string to compare: its kind, then the name or path it carries. */
    const summary = (rejection: AreaRejection | undefined) =>
      rejection &&
      [
        rejection.kind,
        'name' in rejection ? rejection.name : '',
        'path' in rejection ? rejection.path : '',
      ]
        .filter(Boolean)
        .join(':');

    /** The Java exception upstream answers a DISTANCE[] or RANGE[] term inside SEARCH[Location](…) with. */
    const NULL_PIECE =
      'Cannot invoke "gov.nih.nlm.ncbi.ctg.common.datadefs.Piece.getDataType()" because the return value of "java.util.Map.get(Object)" is null';
    const BESIDE = 'AREA[LocationGeoPoint]DISTANCE[lat,lon,radius] AND SEARCH[Location](…)';
    const ZIP_VALUES = 'SEARCH[Location](AREA[LocationZip]98101 OR AREA[LocationZip]98102)';
    /** What a DISTANCE[] term inside the wrapper gets, and any term the scan places nowhere: move it beside the wrapper. */
    const MOVE = {
      tail: `SEARCH[Location](…) evaluates no DISTANCE[] or RANGE[] term on any site field, so the term goes beside the wrapper, joined with AND: a radius as ${BESIDE}, or as geoFilter on clinicaltrials_search_studies or clinicaltrials_get_study_count, or as location.near on clinicaltrials_find_eligible.`,
      hint: `Move the DISTANCE[] or RANGE[] term out of SEARCH[Location](…) and join it beside the wrapper with AND: a radius as ${BESIDE} in the advancedFilter of clinicaltrials_search_studies or clinicaltrials_get_study_count, or as geoFilter on clinicaltrials_search_studies or clinicaltrials_get_study_count, or as location.near on clinicaltrials_find_eligible. Beside the wrapper the radius and the wrapper's terms can match different sites of one study, so check each in-range site's own status with clinicaltrials_get_study_record and nearLocation.`,
      literals: ['SEARCH[Location](…)', 'DISTANCE[]', 'RANGE[]', BESIDE],
    };
    /** What a RANGE[] term inside the wrapper gets: the levers that work in its place. */
    const RANGE = {
      tail: `SEARCH[Location](…) evaluates no DISTANCE[] or RANGE[] term on any site field, and beside the wrapper RANGE[] takes date, numeric, and age fields (StartDate, EnrollmentCount, MinimumAge), which no site field is but the count NumLocationContacts. Bound the place by a radius beside the wrapper, joined with AND, as ${BESIDE}, or as geoFilter on clinicaltrials_search_studies or clinicaltrials_get_study_count, or as location.near on clinicaltrials_find_eligible; or match the site field by value, OR-joined inside the wrapper, as in ${ZIP_VALUES}.`,
      hint: `Inside SEARCH[Location](…) RANGE[] takes no site field, and beside it none but the count NumLocationContacts: bound the place by a radius beside the wrapper, joined with AND, as ${BESIDE} in the advancedFilter of clinicaltrials_search_studies or clinicaltrials_get_study_count, or as geoFilter on clinicaltrials_search_studies or clinicaltrials_get_study_count, or as location.near on clinicaltrials_find_eligible; or match the site field by value, OR-joining the values inside the wrapper, as in ${ZIP_VALUES}. Beside the wrapper the radius and the wrapper's terms can match different sites of one study, so check each in-range site's own status with clinicaltrials_get_study_record and nearLocation.`,
      literals: ['SEARCH[Location](…)', 'DISTANCE[]', 'RANGE[]', BESIDE, ZIP_VALUES],
    };

    let validating: ClinicalTrialsService;
    beforeEach(() => {
      validating = new ClinicalTrialsService(testConfig, {
        ...fastOptions,
        validateFieldsLocally: true,
      });
    });

    describe('rejections upstream returns', () => {
      it('suggests the nearest searchable pieces for an unknown name', async () => {
        route(parseError('Unknown area name: `SponsorName`'));
        const err = await advanceUntilSettled(
          rejection(() =>
            validating.countStudies(
              { filterAdvanced: 'AREA[SponsorName]Pfizer' },
              createMockContext(),
            ),
          ),
        );

        expect(err.message).toBe(
          "Error parsing query in advanced filter: Unknown area name: `SponsorName` 'SponsorName' is not a recognized AREA[]-compatible field. 'SponsorName' — did you mean 'LeadSponsorName', 'CollaboratorName', 'InterventionName'? Call clinicaltrials_get_field_definitions to look up valid PascalCase piece names.",
        );
        expect(err.data).toEqual({
          reason: 'field_invalid',
          invalid: ['SponsorName'],
          suggestions: { SponsorName: ['LeadSponsorName', 'CollaboratorName', 'InterventionName'] },
        });
      });

      it('answers a STRUCT piece refusal as field_invalid with its leaves, not as a syntax error', async () => {
        route(parseError('This type of query is not allowed for LeadSponsor'));
        const err = await advanceUntilSettled(
          rejection(() =>
            validating.searchStudies(
              { filterAdvanced: 'AREA[LeadSponsor]Pfizer' },
              createMockContext(),
            ),
          ),
        );

        expect(err.message).toBe(
          "Error parsing query in advanced filter: This type of query is not allowed for LeadSponsor. 'LeadSponsor' cannot be searched by value with AREA[]. 'LeadSponsor' — did you mean 'LeadSponsorName', 'LeadSponsorClass', 'AgreementPISponsorEmployee'? Call clinicaltrials_get_field_definitions to look up valid PascalCase piece names.",
        );
        expect(err.data).toEqual({
          reason: 'field_invalid',
          invalid: ['LeadSponsor'],
          suggestions: {
            LeadSponsor: ['LeadSponsorName', 'LeadSponsorClass', 'AgreementPISponsorEmployee'],
          },
        });
      });

      it('keeps the parameter upstream names for a rejection in a query parameter', async () => {
        route(parseError('Unknown area name: `Status`', 'Conditions or disease'));
        const err = await advanceUntilSettled(
          rejection(() =>
            validating.countStudies({ queryCond: 'AREA[Status]RECRUITING' }, createMockContext()),
          ),
        );

        expect(err.message).toContain('Error parsing query in Conditions or disease:');
        expect(err.message).toContain("'Status' — did you mean 'OverallStatus', 'LocationStatus'?");
        expect(err.data).toMatchObject({ reason: 'field_invalid', invalid: ['Status'] });
      });

      it('keeps today’s message for a name no searchable piece resembles', async () => {
        route(parseError('Unknown area name: `NotARealField`'));
        const err = await advanceUntilSettled(
          rejection(() =>
            validating.countStudies(
              { filterAdvanced: 'AREA[NotARealField]x' },
              createMockContext(),
            ),
          ),
        );

        expect(err.message).toBe(
          "Error parsing query in advanced filter: Unknown area name: `NotARealField` 'NotARealField' is not a recognized AREA[]-compatible field. Call clinicaltrials_get_field_definitions to look up valid PascalCase piece names.",
        );
        expect(err.data).toEqual({ reason: 'field_invalid', invalid: ['NotARealField'] });
      });

      it('never suggests a STRUCT piece upstream would refuse in turn', async () => {
        const names = ['LeadSponsor', 'Collaborator', 'Intervention', 'SponsorCollaboratorsModule'];
        const suggested: string[] = [];
        for (const name of names) {
          for (const detail of [
            `Unknown area name: \`${name}\``,
            `This type of query is not allowed for ${name}`,
          ]) {
            route(parseError(detail));
            const err = await advanceUntilSettled(
              rejection(() =>
                validating.countStudies({ filterAdvanced: `AREA[${name}]x` }, createMockContext()),
              ),
            );
            expect(err.data).toMatchObject({ reason: 'field_invalid', invalid: [name] });
            const { suggestions } = err.data as { suggestions?: Record<string, string[]> };
            suggested.push(...(suggestions?.[name] ?? []));
          }
        }

        expect(suggested.length).toBeGreaterThan(0);
        expect(suggested.filter((piece) => STRUCT_PIECES.has(piece))).toEqual([]);
      });

      it('suggests nothing, and fetches no metadata, with local validation disabled', async () => {
        route(parseError('This type of query is not allowed for LeadSponsor'));
        const err = await rejection(() =>
          service.countStudies({ filterAdvanced: 'AREA[LeadSponsor]Pfizer' }, createMockContext()),
        );

        expect(err.data).toEqual({ reason: 'field_invalid', invalid: ['LeadSponsor'] });
        expect(err.message).not.toContain('did you mean');
        expect(mockFetch).toHaveBeenCalledTimes(1);
      });

      it('still answers field_invalid when the metadata lookup fails on the error path', async () => {
        route(parseError('Unknown area name: `SponsorName`'), jsonResponse(null, 404));
        const ctx = createMockContext();
        const err = await advanceUntilSettled(
          rejection(() => validating.countStudies({ filterAdvanced: 'AREA[SponsorName]x' }, ctx)),
        );

        expect(err.data).toEqual({ reason: 'field_invalid', invalid: ['SponsorName'] });
        expect(metadataRequests()).toBe(1);
        expect(
          (ctx.log as unknown as { calls: Array<{ level: string; msg: string }> }).calls,
        ).toContainEqual(
          expect.objectContaining({
            level: 'warning',
            msg: 'AREA[] field-name lookup skipped — metadata unavailable',
          }),
        );
      });

      it('lets the caller’s cancellation through rather than reporting a field_invalid', async () => {
        const controller = new AbortController();
        mockFetch.mockImplementation(() => {
          controller.abort();
          return Promise.resolve(parseError('Unknown area name: `SponsorName`'));
        });
        const err = await rejection(() =>
          validating.countStudies(
            { filterAdvanced: 'AREA[SponsorName]x' },
            createMockContext({ signal: controller.signal }),
          ),
        );

        expect(err.code).toBe(JsonRpcErrorCode.RequestCancelled);
        expect(mockFetch).toHaveBeenCalledTimes(1);
      });
    });

    // A valid field named where upstream refuses it: inside SEARCH[Location](…)
    // when no site holds it (#183), or under RANGE[] when its type takes no
    // range (#187). Each is field_invalid with a hint of its own, since the
    // declared one (look the name up) misdirects for a name already right.
    describe('a valid field upstream refuses where it stands (#183, #187)', () => {
      /** RECORD_METADATA plus the enum and boolean nodes these bodies name, verbatim from the live tree (2026-11-09). */
      const REFUSAL_METADATA: FieldNode[] = [
        ...RECORD_METADATA.map((node) =>
          node.name === 'protocolSection'
            ? {
                ...node,
                children: [
                  ...(node.children ?? []),
                  {
                    name: 'designModule',
                    piece: 'DesignModule',
                    sourceType: 'STRUCT',
                    type: 'DesignModule',
                    children: [
                      {
                        name: 'studyType',
                        piece: 'StudyType',
                        sourceType: 'TEXT',
                        type: 'StudyType',
                        isEnum: true,
                      },
                      {
                        name: 'phases',
                        piece: 'Phase',
                        sourceType: 'TEXT',
                        type: 'Phase[]',
                        isEnum: true,
                      },
                    ],
                  },
                ],
              }
            : node,
        ),
        {
          name: 'hasResults',
          piece: 'HasResults',
          sourceType: 'FUNC Present(ResultsFirstSubmitDate)',
          type: 'boolean',
        },
      ];
      /** Answer both metadata reads and the search-area list, and every search with `primary`. */
      const refusing = (primary: unknown, metadata: unknown = jsonResponse(REFUSAL_METADATA)) =>
        mockFetch.mockImplementation((url: string | URL) => {
          const { pathname, searchParams } = new URL(String(url));
          if (pathname === '/v2/studies/metadata') {
            return Promise.resolve(
              searchParams.get('includeIndexedOnly') === 'true'
                ? jsonResponse(INDEXED_METADATA)
                : metadata,
            );
          }
          if (pathname === '/v2/studies/search-areas') {
            return Promise.resolve(jsonResponse(SEARCH_AREAS));
          }
          return Promise.resolve(primary);
        });
      const hint = (err: McpError) => (err.data as { recovery?: { hint?: string } }).recovery?.hint;

      describe('a field inside SEARCH[Location](…) that no site holds (#183)', () => {
        it('names the field, the site fields, and the form beside the wrapper, with no index read', async () => {
          refusing(parseError('`OverallStatus` is outside Location scope'));
          const err = await advanceUntilSettled(
            rejection(() =>
              validating.countStudies(
                { filterAdvanced: 'SEARCH[Location](AREA[OverallStatus]RECRUITING)' },
                createMockContext(),
              ),
            ),
          );

          expect(err.message).toBe(
            "Error parsing query in advanced filter: `OverallStatus` is outside Location scope. SEARCH[Location](…) holds only the fields of one site — LocationFacility, LocationCity, LocationState, LocationZip, LocationCountry, LocationStatus, and the LocationContact… fields — so 'OverallStatus', a field of the study, goes beside it, joined with AND: AREA[OverallStatus]RECRUITING AND SEARCH[Location](AREA[LocationCity]Seattle).",
          );
          expect(err.data).toEqual({
            reason: 'field_invalid',
            invalid: ['OverallStatus'],
            recovery: {
              hint: "Move AREA[OverallStatus] out of SEARCH[Location](…) and join it beside the wrapper with AND, as in AREA[OverallStatus]RECRUITING AND SEARCH[Location](AREA[LocationCity]Seattle). For one site's own recruiting status, use AREA[LocationStatus] inside the wrapper.",
            },
          });
          expect(err.literals).toEqual([
            'AREA[OverallStatus]',
            'SEARCH[Location](…)',
            'AREA[OverallStatus]RECRUITING AND SEARCH[Location](AREA[LocationCity]Seattle)',
            'AREA[LocationStatus]',
          ]);
          expect(reads()).toEqual([]);
        });

        it.each([
          ['Location terms', { queryLocn: 'SEARCH[Location](AREA[Phase]PHASE2)' }, 'Phase'],
          ['Other terms', { queryTerm: 'SEARCH[Location](AREA[Condition]asthma)' }, 'Condition'],
          // Upstream names the first of several offenders, and so does the message.
          [
            'advanced filter',
            {
              filterAdvanced:
                'SEARCH[Location](AREA[LocationCity]Seattle AND AREA[Phase]PHASE2 AND AREA[OverallStatus]RECRUITING)',
            },
            'Phase',
          ],
        ] as const)('reads the same refusal in %s', async (where, params, name) => {
          refusing(parseError(`\`${name}\` is outside Location scope`, where));
          const err = await advanceUntilSettled(
            rejection(() => validating.searchStudies(params, createMockContext())),
          );

          expect(err.message).toMatch(new RegExp(`^Error parsing query in ${where}: `));
          expect(err.message).toContain(`so '${name}', a field of the study, goes beside it`);
          expect(err.message).not.toContain('Free-text');
          expect(err.data).toMatchObject({ reason: 'field_invalid', invalid: [name] });
          expect(hint(err)).toContain(`Move AREA[${name}] out of SEARCH[Location](…)`);
        });

        it('tells a search area named inside the wrapper to go outside it, with no did-you-mean', async () => {
          refusing(parseError('Unknown area name: `LocationSearch`'));
          const err = await advanceUntilSettled(
            rejection(() =>
              validating.countStudies(
                { filterAdvanced: 'SEARCH[Location](AREA[LocationSearch]Seattle)' },
                createMockContext(),
              ),
            ),
          );

          expect(err.message).toBe(
            "Error parsing query in advanced filter: Unknown area name: `LocationSearch`. 'LocationSearch' is a search area, and search areas go outside SEARCH[Location](…), which holds only the fields of one site: LocationFacility, LocationCity, LocationState, LocationZip, LocationCountry, LocationStatus, and the LocationContact… fields.",
          );
          expect(err.data).toEqual({
            reason: 'field_invalid',
            invalid: ['LocationSearch'],
            recovery: {
              hint: 'Move AREA[LocationSearch] out of SEARCH[Location](…) and join it beside the wrapper with AND, or name a site field such as AREA[LocationCity] inside the wrapper.',
            },
          });
          expect(err.literals).toEqual([
            'AREA[LocationSearch]',
            'SEARCH[Location](…)',
            'AREA[LocationCity]',
          ]);
        });

        it('keeps an unknown name inside the wrapper the unknown-name field_invalid, with the declared hint', async () => {
          refusing(parseError('Unknown area name: `Bogus`'));
          const err = await advanceUntilSettled(
            rejection(() =>
              validating.countStudies(
                { filterAdvanced: 'SEARCH[Location](AREA[Bogus]x)' },
                createMockContext(),
              ),
            ),
          );

          expect(err.message).toBe(
            "Error parsing query in advanced filter: Unknown area name: `Bogus` 'Bogus' is not a recognized AREA[]-compatible field. Call clinicaltrials_get_field_definitions to look up valid PascalCase piece names.",
          );
          expect(err.data).toEqual({ reason: 'field_invalid', invalid: ['Bogus'] });
          // The name missed the record tier, so the second tier was read to rule out a search area.
          expect(reads().map((c) => new URL(String(c[0])).pathname)).toEqual([
            '/v2/studies/metadata',
            '/v2/studies/metadata',
            '/v2/studies/search-areas',
          ]);
        });

        it('keeps an unknown search scope the parse error it is, with the upstream sentence', async () => {
          refusing(parseError('Search scope must be `Study` or `Location`'));
          const err = await advanceUntilSettled(
            rejection(() =>
              validating.countStudies(
                { filterAdvanced: 'SEARCH[Foo](AREA[LocationCity]Seattle)' },
                createMockContext(),
              ),
            ),
          );

          expect(err.message).toBe(
            'Query syntax error: Search scope must be `Study` or `Location`. Free-text fields take plain words plus AND, OR, NOT.',
          );
          expect(err.data).toEqual({ reason: 'query_parse_error' });
        });
      });

      describe('RANGE[] on a field whose type takes no range (#187)', () => {
        it('names NCTId from the path, and the StudyFirstPostDate window an ID range stands for', async () => {
          refusing(
            parseError(
              'RANGE is not supported for nct field protocolSection.identificationModule.nctId',
            ),
          );
          const err = await advanceUntilSettled(
            rejection(() =>
              validating.countStudies(
                {
                  queryCond: 'tuberculosis',
                  filterAdvanced: 'AREA[NCTId]RANGE[NCT03000000, NCT04000000]',
                },
                createMockContext(),
              ),
            ),
          );

          expect(err.message).toBe(
            "Error parsing query in advanced filter: RANGE is not supported for nct field protocolSection.identificationModule.nctId. 'NCTId' takes no RANGE[]: RANGE[] takes date, numeric, and age fields (StartDate, EnrollmentCount, MinimumAge). Any other field takes a value, and an enum several values OR-joined: AREA[Phase]PHASE2 OR AREA[Phase]PHASE3. NCT IDs follow first-posting order, so bound StudyFirstPostDate instead: AREA[StudyFirstPostDate]RANGE[2017-01-01, 2018-12-31].",
          );
          expect(err.data).toEqual({
            reason: 'field_invalid',
            invalid: ['NCTId'],
            recovery: {
              hint: 'Bound the first posting date instead of the NCT ID, since NCT IDs are assigned in first-posting order: AREA[StudyFirstPostDate]RANGE[2017-01-01, 2018-12-31].',
            },
          });
          expect(err.literals).toEqual([
            'RANGE[]',
            'AREA[]',
            'AREA[Phase]PHASE2 OR AREA[Phase]PHASE3',
            'AREA[StudyFirstPostDate]RANGE[2017-01-01, 2018-12-31]',
          ]);
        });

        it.each([
          ['text', 'protocolSection.identificationModule.briefTitle', 'BriefTitle'],
          ['Phase', 'protocolSection.designModule.phases', 'Phase'],
          ['boolean', 'hasResults', 'HasResults'],
        ] as const)(
          'names the piece at a %s field path and says to match it by value',
          async (type, path, piece) => {
            refusing(parseError(`RANGE is not supported for ${type} field ${path}`));
            const err = await advanceUntilSettled(
              rejection(() =>
                validating.countStudies(
                  { filterAdvanced: `AREA[${piece}]RANGE[a, z]` },
                  createMockContext(),
                ),
              ),
            );

            expect(err.message).toContain(
              `'${piece}' takes no RANGE[]: RANGE[] takes date, numeric, and age fields (StartDate, EnrollmentCount, MinimumAge). Any other field takes a value, and an enum several values OR-joined: AREA[Phase]PHASE2 OR AREA[Phase]PHASE3.`,
            );
            expect(err.message).not.toContain('StudyFirstPostDate');
            expect(err.message).not.toContain('Free-text');
            expect(err.data).toEqual({
              reason: 'field_invalid',
              invalid: [piece],
              recovery: {
                hint: `Match '${piece}' by value instead of by range, OR-joining several values of an enum as in AREA[Phase]PHASE2 OR AREA[Phase]PHASE3; keep RANGE[] for date, numeric, and age fields (StartDate, EnrollmentCount, MinimumAge).`,
              },
            });
          },
        );

        it('names a group by its STRUCT piece and points at its leaf pieces, not at a value', async () => {
          // Upstream answers RANGE on LeadSponsor before its group refusal.
          refusing(
            parseError(
              'RANGE is not supported for Sponsor field protocolSection.sponsorCollaboratorsModule.leadSponsor',
            ),
          );
          const err = await advanceUntilSettled(
            rejection(() =>
              validating.countStudies(
                { filterAdvanced: 'AREA[LeadSponsor]RANGE[a, z]' },
                createMockContext(),
              ),
            ),
          );

          expect(err.message).toContain(
            "'LeadSponsor' takes no RANGE[]: RANGE[] takes date, numeric, and age fields (StartDate, EnrollmentCount, MinimumAge). 'LeadSponsor' is a group of fields, which AREA[] refuses whatever follows it.",
          );
          expect(err.data).toEqual({
            reason: 'field_invalid',
            invalid: ['LeadSponsor'],
            recovery: {
              hint: 'Name one of the leaf pieces of \'LeadSponsor\' instead; clinicaltrials_get_field_definitions with mode="drill" and path="protocolSection.sponsorCollaboratorsModule.leadSponsor" lists them.',
            },
          });
        });

        it('names a path the field index does not hold by the path itself', async () => {
          refusing(
            parseError(
              'RANGE is not supported for keyword field protocolSection.contactsLocationsModule.locations.countryCode',
            ),
          );
          const err = await advanceUntilSettled(
            rejection(() =>
              validating.countStudies(
                { filterAdvanced: 'AREA[LocationCountryCode]RANGE[A, Z]' },
                createMockContext(),
              ),
            ),
          );

          expect(err.data).toMatchObject({
            reason: 'field_invalid',
            invalid: ['protocolSection.contactsLocationsModule.locations.countryCode'],
          });
          expect(hint(err)).toContain(
            "Match 'protocolSection.contactsLocationsModule.locations.countryCode' by value",
          );
        });

        it('names the path, and reads no metadata, with local validation disabled', async () => {
          mockFetch.mockResolvedValue(
            parseError(
              'RANGE is not supported for nct field protocolSection.identificationModule.nctId',
            ),
          );
          const err = await rejection(() =>
            service.countStudies(
              { filterAdvanced: 'AREA[NCTId]RANGE[NCT03000000, NCT04000000]' },
              createMockContext(),
            ),
          );

          expect(err.data).toMatchObject({
            reason: 'field_invalid',
            invalid: ['protocolSection.identificationModule.nctId'],
          });
          expect(err.message).toContain('bound StudyFirstPostDate instead');
          expect(mockFetch).toHaveBeenCalledTimes(1);
        });

        it('still answers field_invalid, naming the path, when the metadata lookup fails on the error path', async () => {
          refusing(
            parseError(
              'RANGE is not supported for text field protocolSection.identificationModule.briefTitle',
            ),
            jsonResponse(null, 404),
          );
          const ctx = createMockContext();
          const err = await advanceUntilSettled(
            rejection(() =>
              validating.countStudies({ filterAdvanced: 'AREA[BriefTitle]RANGE[a, z]' }, ctx),
            ),
          );

          expect(err.data).toMatchObject({
            reason: 'field_invalid',
            invalid: ['protocolSection.identificationModule.briefTitle'],
          });
          expect(
            (ctx.log as unknown as { calls: Array<{ level: string; msg: string }> }).calls,
          ).toContainEqual(
            expect.objectContaining({
              level: 'warning',
              msg: 'AREA[] field-name lookup skipped — metadata unavailable',
            }),
          );
        });

        it('lets the caller’s cancellation through the path lookup', async () => {
          const controller = new AbortController();
          mockFetch.mockImplementation(() => {
            controller.abort();
            return Promise.resolve(
              parseError(
                'RANGE is not supported for nct field protocolSection.identificationModule.nctId',
              ),
            );
          });
          const err = await rejection(() =>
            validating.countStudies(
              { filterAdvanced: 'AREA[NCTId]RANGE[NCT03000000, NCT04000000]' },
              createMockContext({ signal: controller.signal }),
            ),
          );

          expect(err.code).toBe(JsonRpcErrorCode.RequestCancelled);
          expect(mockFetch).toHaveBeenCalledTimes(1);
        });

        /** The guidance for a RANGE[] or DISTANCE[] spanning several fields, which upstream cannot tell apart. */
        const SEVERAL_FIELDS_TAIL =
          'A bare RANGE[] or DISTANCE[], or one after a search area, spans several fields; RANGE[] needs AREA[Field] naming one of the date, numeric, and age fields (StartDate, EnrollmentCount, MinimumAge), and DISTANCE[] needs AREA[LocationGeoPoint], as in AREA[LocationGeoPoint]DISTANCE[lat,lon,radius].';
        const SEVERAL_FIELDS_HINT =
          'Name one field before the range with AREA[Field], as in AREA[StartDate]RANGE[2020-01-01, MAX]; RANGE[] takes date, numeric, and age fields (StartDate, EnrollmentCount, MinimumAge). Name LocationGeoPoint for a radius, as in AREA[LocationGeoPoint]DISTANCE[lat,lon,radius] in the advancedFilter of clinicaltrials_search_studies or clinicaltrials_get_study_count, or as geoFilter on clinicaltrials_search_studies or clinicaltrials_get_study_count, or as location.near on clinicaltrials_find_eligible.';
        const SEVERAL_FIELDS_LITERALS = [
          'RANGE[]',
          'AREA[Field]',
          'AREA[StartDate]RANGE[2020-01-01, MAX]',
          'DISTANCE[]',
          'AREA[LocationGeoPoint]',
          'AREA[LocationGeoPoint]DISTANCE[lat,lon,radius]',
        ];

        it.each([
          ['advanced filter', { filterAdvanced: 'AREA[ConditionSearch]RANGE[1, 2]' }],
          ['Conditions or disease', { queryCond: 'RANGE[1, 2]' }],
        ] as const)(
          'asks for AREA[Field] naming one field, blaming none, in %s',
          async (where, params) => {
            refusing(parseError('RANGE is not supported for multiple (7) fields', where));
            const err = await advanceUntilSettled(
              rejection(() => validating.countStudies(params, createMockContext())),
            );

            expect(err.message).toBe(
              `Error parsing query in ${where}: RANGE is not supported for multiple (7) fields. ${SEVERAL_FIELDS_TAIL}`,
            );
            expect(err.data).toEqual({
              reason: 'field_invalid',
              recovery: { hint: SEVERAL_FIELDS_HINT },
            });
            expect(err.literals).toEqual(SEVERAL_FIELDS_LITERALS);
            expect(reads()).toEqual([]);
          },
        );

        // Live bodies (2026-11-21): upstream answers a DISTANCE[] with no field before it
        // exactly as it answers such a RANGE[], naming RANGE, so the reading covers both.
        it.each([
          ['bare', 'DISTANCE[47.6062,-122.3321,25mi]', 26],
          ['after a search area', 'AREA[ConditionSearch]DISTANCE[47.6062,-122.3321,25mi]', 7],
        ] as const)(
          'reads a DISTANCE[] %s as spanning several fields, with the radius form beside the range one',
          async (_label, filterAdvanced, count) => {
            refusing(parseError(`RANGE is not supported for multiple (${count}) fields`));
            const err = await advanceUntilSettled(
              rejection(() => validating.searchStudies({ filterAdvanced }, createMockContext())),
            );

            expect(err.message).toBe(
              `Error parsing query in advanced filter: RANGE is not supported for multiple (${count}) fields. ${SEVERAL_FIELDS_TAIL}`,
            );
            expect(err.message).not.toContain('Free-text');
            expect(err.data).toEqual({
              reason: 'field_invalid',
              recovery: { hint: SEVERAL_FIELDS_HINT },
            });
            expect(err.literals).toEqual(SEVERAL_FIELDS_LITERALS);
            expect(reads()).toEqual([]);
          },
        );

        it('keeps a bad RANGE bound the parse error it is, with the upstream sentence', async () => {
          refusing(
            parseError(
              'Cannot parse number for `protocolSection.designModule.enrollmentInfo.count` field',
            ),
          );
          const err = await advanceUntilSettled(
            rejection(() =>
              validating.countStudies(
                { filterAdvanced: 'AREA[EnrollmentCount]RANGE[a, z]' },
                createMockContext(),
              ),
            ),
          );

          expect(err.message).toBe(
            'Query syntax error: Cannot parse number for `protocolSection.designModule.enrollmentInfo.count` field. Free-text fields take plain words plus AND, OR, NOT.',
          );
          expect(err.data).toEqual({ reason: 'query_parse_error' });
        });
      });

      // Upstream evaluates no DISTANCE[] or RANGE[] term inside SEARCH[Location](…),
      // on any site field, and answers with a Java exception that names neither the
      // operator nor the field, the same sentence in every parameter (#206). A
      // RANGE[] term there gets the levers that take its place (#208 fold-in).
      describe('a DISTANCE[] or RANGE[] term inside SEARCH[Location](…) (#206)', () => {
        it('names the wrapper, both operators, and the radius beside it, blaming no field and reading no index', async () => {
          refusing(parseError(NULL_PIECE));
          const err = await advanceUntilSettled(
            rejection(() =>
              validating.countStudies(
                {
                  queryCond: 'breast cancer',
                  filterAdvanced:
                    'SEARCH[Location](AREA[LocationGeoPoint]DISTANCE[47.6062,-122.3321,25mi] AND AREA[LocationStatus]RECRUITING)',
                },
                createMockContext(),
              ),
            ),
          );

          expect(err.message).toBe(
            `Error parsing query in advanced filter: ${NULL_PIECE}. ${MOVE.tail}`,
          );
          expect(err.data).toEqual({ reason: 'field_invalid', recovery: { hint: MOVE.hint } });
          expect(err.literals).toEqual(MOVE.literals);
          expect(reads()).toEqual([]);
        });

        it.each([
          [
            'DISTANCE[] in locationQuery',
            'Location terms',
            {
              queryLocn: 'SEARCH[Location](AREA[LocationGeoPoint]DISTANCE[47.6062,-122.3321,25mi])',
            },
            MOVE,
          ],
          [
            'DISTANCE[] in a conditions query',
            'Conditions or disease',
            {
              queryCond: 'SEARCH[Location](AREA[LocationGeoPoint]DISTANCE[47.6062,-122.3321,25mi])',
            },
            MOVE,
          ],
          // RANGE[] on a site field, whenever upstream answers it with the same
          // sentence: the same refusal, with the levers that take its place.
          [
            'RANGE[] on LocationZip',
            'advanced filter',
            { filterAdvanced: 'SEARCH[Location](AREA[LocationZip]RANGE[98000, 98199])' },
            RANGE,
          ],
          [
            'DISTANCE[] on LocationCity after a value',
            'advanced filter',
            {
              filterAdvanced:
                'SEARCH[Location](AREA[LocationCity]Seattle AND AREA[LocationCity]DISTANCE[47.6062,-122.3321,25mi])',
            },
            MOVE,
          ],
        ] as const)('reads the same refusal for %s', async (_label, where, params, expected) => {
          refusing(parseError(NULL_PIECE, where));
          const err = await advanceUntilSettled(
            rejection(() => validating.searchStudies(params, createMockContext())),
          );

          expect(err.message).toBe(
            `Error parsing query in ${where}: ${NULL_PIECE}. ${expected.tail}`,
          );
          expect(err.message).not.toContain('Free-text');
          expect(err.data).toEqual({ reason: 'field_invalid', recovery: { hint: expected.hint } });
        });

        it('blames no field, and reads no metadata, with local validation disabled', async () => {
          mockFetch.mockResolvedValue(parseError(NULL_PIECE));
          const err = await rejection(() =>
            service.countStudies(
              { filterAdvanced: 'SEARCH[Location](AREA[LocationGeoPoint]RANGE[1, 2])' },
              createMockContext(),
            ),
          );

          expect(err.data).toEqual({ reason: 'field_invalid', recovery: { hint: RANGE.hint } });
          expect(mockFetch).toHaveBeenCalledTimes(1);
        });

        it('keeps the other Java exception, a DISTANCE[] with no radius outside the wrapper, off this reading', async () => {
          refusing(parseError('Cannot read field "exception" because "radius" is null'));
          const err = await advanceUntilSettled(
            rejection(() =>
              validating.countStudies(
                { filterAdvanced: 'AREA[LocationGeoPoint]DISTANCE[47.6062,-122.3321]' },
                createMockContext(),
              ),
            ),
          );

          expect(err.data).toMatchObject({ reason: 'query_parse_error' });
          expect(err.message).not.toContain(MOVE.tail);
          expect(hint(err)).not.toBe(MOVE.hint);
        });

        it('reads the body that only repeats the expression as sent as the same refusal, naming no cause (#208)', async () => {
          const repeated =
            '(SEARCH[Location](AREA[LocationZip]RANGE[98000, 98199])) AND (NOT AREA[EnrollmentCount]99999999)';
          refusing(parseError(`Error parsing query: ${repeated}`));
          const err = await advanceUntilSettled(
            rejection(() =>
              validating.countStudies(
                { filterAdvanced: 'SEARCH[Location](AREA[LocationZip]RANGE[98000, 98199])' },
                createMockContext(),
              ),
            ),
          );

          expect(err.message).toBe(
            `Error parsing query in advanced filter: ClinicalTrials.gov named no cause and only repeated the expression as sent: ${repeated}. ${RANGE.tail}`,
          );
          expect(err.message).not.toContain('Free-text');
          expect(err.data).toEqual({ reason: 'field_invalid', recovery: { hint: RANGE.hint } });
          expect(err.literals).toEqual([...RANGE.literals, repeated]);
          expect(reads()).toEqual([]);
        });
      });

      describe('DISTANCE[] on a field that is not LocationGeoPoint (fold-in)', () => {
        const HINT =
          'Name LocationGeoPoint for a radius, as in AREA[LocationGeoPoint]DISTANCE[lat,lon,radius] in the advancedFilter of clinicaltrials_search_studies or clinicaltrials_get_study_count, or as geoFilter on clinicaltrials_search_studies or clinicaltrials_get_study_count, or as location.near on clinicaltrials_find_eligible; DISTANCE[] takes no other field.';

        it('names LocationCity from the path, and the one field DISTANCE[] takes', async () => {
          refusing(
            parseError(
              'DISTANCE is not supported for GeoName field protocolSection.contactsLocationsModule.locations.city',
            ),
          );
          const err = await advanceUntilSettled(
            rejection(() =>
              validating.countStudies(
                { filterAdvanced: 'AREA[LocationCity]DISTANCE[47.6062,-122.3321,25mi]' },
                createMockContext(),
              ),
            ),
          );

          expect(err.message).toBe(
            "Error parsing query in advanced filter: DISTANCE is not supported for GeoName field protocolSection.contactsLocationsModule.locations.city. 'LocationCity' takes no DISTANCE[]: DISTANCE[] takes LocationGeoPoint only, the point each site carries, as in AREA[LocationGeoPoint]DISTANCE[lat,lon,radius].",
          );
          expect(err.message).not.toContain('Free-text');
          expect(err.data).toEqual({
            reason: 'field_invalid',
            invalid: ['LocationCity'],
            recovery: { hint: HINT },
          });
          expect(err.literals).toEqual([
            'DISTANCE[]',
            'AREA[LocationGeoPoint]DISTANCE[lat,lon,radius]',
          ]);
        });

        it('names a path the field index does not hold by the path itself', async () => {
          const path = 'protocolSection.designModule.enrollmentInfo.count';
          refusing(
            parseError(`DISTANCE is not supported for integer field ${path}`, 'Other terms'),
          );
          const err = await advanceUntilSettled(
            rejection(() =>
              validating.searchStudies(
                { queryTerm: 'AREA[EnrollmentCount]DISTANCE[47.6062,-122.3321,25mi]' },
                createMockContext(),
              ),
            ),
          );

          expect(err.message).toMatch(/^Error parsing query in Other terms: /);
          expect(err.data).toEqual({
            reason: 'field_invalid',
            invalid: [path],
            recovery: { hint: HINT },
          });
        });

        it('names the path, and reads no metadata, with local validation disabled', async () => {
          mockFetch.mockResolvedValue(
            parseError(
              'DISTANCE is not supported for GeoName field protocolSection.contactsLocationsModule.locations.city',
            ),
          );
          const err = await rejection(() =>
            service.countStudies(
              { filterAdvanced: 'AREA[LocationCity]DISTANCE[47.6062,-122.3321,25mi]' },
              createMockContext(),
            ),
          );

          expect(err.data).toMatchObject({
            reason: 'field_invalid',
            invalid: ['protocolSection.contactsLocationsModule.locations.city'],
          });
          expect(mockFetch).toHaveBeenCalledTimes(1);
        });
      });

      describe('an enum value an AREA[] expression carries (fold-in)', () => {
        const enumBody = (path: string, values: string[]) =>
          parseError(
            `Allowed values for enum field \`${path}\` are ${values.map((v) => `\`${v}\``).join(', ')}`,
          );

        it.each([
          [
            'protocolSection.designModule.phases',
            'Phase',
            ['NA', 'EARLY_PHASE1', 'PHASE1', 'PHASE2', 'PHASE3', 'PHASE4'],
          ],
          [
            'protocolSection.designModule.studyType',
            'StudyType',
            ['EXPANDED_ACCESS', 'INTERVENTIONAL', 'OBSERVATIONAL'],
          ],
          [
            'protocolSection.statusModule.overallStatus',
            'OverallStatus',
            ['ACTIVE_NOT_RECRUITING', 'COMPLETED', 'NOT_YET_RECRUITING', 'RECRUITING'],
          ],
        ] as const)(
          'names the expression by the piece at %s, the values as literals',
          async (path, piece, values) => {
            refusing(enumBody(path, [...values]));
            const err = await advanceUntilSettled(
              rejection(() =>
                validating.countStudies(
                  { filterAdvanced: `AREA[${piece}]FOO` },
                  createMockContext(),
                ),
              ),
            );
            const list = values.join(', ');

            expect(err.message).toBe(
              `Invalid value in an AREA[${piece}] expression. Valid values: ${list}.`,
            );
            expect(err.data).toEqual({
              reason: 'enum_invalid',
              recovery: { hint: `Use one of the valid values inside AREA[${piece}]: ${list}.` },
              validValues: values,
            });
            expect(err.literals).toEqual([`AREA[${piece}]`, ...values]);
          },
        );

        it('keeps the path wording when the field index holds no such path', async () => {
          refusing(enumBody('protocolSection.designModule.allocation', ['RANDOMIZED', 'NA']));
          const err = await advanceUntilSettled(
            rejection(() =>
              validating.countStudies(
                { filterAdvanced: 'AREA[DesignAllocation]FOO' },
                createMockContext(),
              ),
            ),
          );

          expect(err.message).toBe(
            'Invalid value in an AREA[] expression for enum field `protocolSection.designModule.allocation`. Valid values: RANDOMIZED, NA.',
          );
          expect(err.literals).toEqual(['RANDOMIZED', 'NA']);
        });
      });
    });

    // A DISTANCE[] operand upstream cannot read is answered with a sentence of
    // its own, a missing radius with a Java exception; each is the one operand
    // shape to restate, not free-text syntax (fold-in). A radius past 500 mi or
    // 805 km draws a sentence of its own too, whose hint moves a larger radius
    // to the two inputs that take one.
    describe('a DISTANCE[] operand upstream cannot read (fold-in)', () => {
      const MESSAGE_TAIL =
        'DISTANCE[] reads three values, DISTANCE[lat,lon,radius]: a latitude from -90 to 90, a longitude from -180 to 180, and a radius of 1 to 500 mi or 1 to 805 km, written with its unit, as in AREA[LocationGeoPoint]DISTANCE[47.6062,-122.3321,25mi].';
      const HINT =
        'Write the radius term as AREA[LocationGeoPoint]DISTANCE[lat,lon,radius] with a latitude from -90 to 90, a longitude from -180 to 180, and a radius of 1 to 500 mi or 1 to 805 km, written with its unit, such as 25mi or 40km.';
      // Live bodies (2026-11-27): 500mi and 805km answer; 500.1mi, 600mi,
      // 805.1km, and 806km draw this, in advancedFilter and every query
      // parameter probed.
      const CEILING = 'Radius must be set to less than or equal to 500 miles (805 kilometers)';
      const CEILING_HINT = `${HINT} Past 500 mi or 805 km, leave the DISTANCE[] term out and pass the radius as geoFilter on clinicaltrials_search_studies or clinicaltrials_get_study_count, or as location.near on clinicaltrials_find_eligible, which take a larger one.`;
      const OPERAND_LITERALS = [
        'DISTANCE[]',
        'DISTANCE[lat,lon,radius]',
        'AREA[LocationGeoPoint]DISTANCE[lat,lon,radius]',
        'AREA[LocationGeoPoint]DISTANCE[47.6062,-122.3321,25mi]',
      ];

      it.each([
        ['Latitude must be a number', 'DISTANCE[abc,def,25mi]'],
        ['Latitude must be between -90 and 90', 'DISTANCE[95,-122.3321,25mi]'],
        ['Longitude must be a number', 'DISTANCE[47.6062,abc,25mi]'],
        ['Longitude must be between -180 and 180', 'DISTANCE[47.6062,-200,25mi]'],
        ['Invalid radius in DISTANCE operator', 'DISTANCE[47.6062,-122.3321,25]'],
        ['Radius must be set to at least 1 mile or 1 kilometer', 'DISTANCE[47.6062,-122.3321,0mi]'],
        ['Cannot read field "exception" because "radius" is null', 'DISTANCE[47.6062,-122.3321]'],
      ] as const)(
        'restates the operand shape for %j, with its hint',
        async (sentence, distance) => {
          route(parseError(sentence));
          const err = await advanceUntilSettled(
            rejection(() =>
              validating.countStudies(
                { filterAdvanced: `AREA[LocationGeoPoint]${distance}` },
                createMockContext(),
              ),
            ),
          );

          expect(err.message).toBe(
            `Error parsing query in advanced filter: ${sentence}. ${MESSAGE_TAIL}`,
          );
          expect(err.message).not.toContain('Free-text');
          expect(err.data).toEqual({ reason: 'query_parse_error', recovery: { hint: HINT } });
          expect(err.literals).toEqual(OPERAND_LITERALS);
        },
      );

      it('keeps the parameter upstream names', async () => {
        route(parseError('Invalid radius in DISTANCE operator', 'Other terms'));
        const err = await advanceUntilSettled(
          rejection(() =>
            validating.searchStudies(
              { queryTerm: 'AREA[LocationGeoPoint]DISTANCE[47.6062,-122.3321,25]' },
              createMockContext(),
            ),
          ),
        );

        expect(err.message).toBe(
          `Error parsing query in Other terms: Invalid radius in DISTANCE operator. ${MESSAGE_TAIL}`,
        );
        expect(err.data).toEqual({ reason: 'query_parse_error', recovery: { hint: HINT } });
      });

      it.each([
        [
          'advanced filter',
          { filterAdvanced: 'AREA[LocationGeoPoint]DISTANCE[47.6062,-122.3321,500.1mi]' },
        ],
        ['Other terms', { queryTerm: 'AREA[LocationGeoPoint]DISTANCE[47.6062,-122.3321,600mi]' }],
        [
          'Conditions or disease',
          { queryCond: 'AREA[LocationGeoPoint]DISTANCE[47.6062,-122.3321,806km]' },
        ],
      ] as const)(
        'reads a radius past the ceiling in %s as an operand, moving a larger radius to geoFilter or location.near',
        async (where, params) => {
          route(parseError(CEILING, where));
          const err = await advanceUntilSettled(
            rejection(() => validating.searchStudies(params, createMockContext())),
          );

          expect(err.message).toBe(`Error parsing query in ${where}: ${CEILING}. ${MESSAGE_TAIL}`);
          expect(err.message).not.toMatch(/Query syntax error|Free-text/);
          expect(err.data).toEqual({
            reason: 'query_parse_error',
            recovery: { hint: CEILING_HINT },
          });
          expect(err.literals).toEqual(OPERAND_LITERALS);
        },
      );

      it('reads the repeated expression, not an operand sentence in the caller’s own text it repeats (#208)', async () => {
        const filterAdvanced =
          'SEARCH[Location](AREA[LocationZip]RANGE[98000, 98199]) AND AREA[BriefTitle]"Latitude must be a number"';
        // Live (2026-11-21): the body that only repeats the expression as sent.
        const repeated = `(${filterAdvanced}) AND (NOT AREA[EnrollmentCount]99999999)`;
        route(parseError(`Error parsing query: ${repeated}`));
        const err = await advanceUntilSettled(
          rejection(() => validating.countStudies({ filterAdvanced }, createMockContext())),
        );

        expect(err.message).toMatch(
          /^Error parsing query in advanced filter: ClinicalTrials\.gov named no cause and only repeated the expression as sent: /,
        );
        expect(err.message).not.toContain(MESSAGE_TAIL);
        expect(err.data).toMatchObject({ reason: 'field_invalid' });
        expect(err.data).not.toHaveProperty('invalid');
        expect((err.data as { recovery: { hint: string } }).recovery.hint).not.toBe(HINT);
      });

      it('reads the repeated expression, not a DISTANCE[] refusal in the caller’s own text it repeats (#208)', async () => {
        const filterAdvanced =
          'SEARCH[Location](AREA[LocationZip]RANGE[98000, 98199]) AND AREA[BriefTitle]"DISTANCE is not supported for text field Foo"';
        const repeated = `(${filterAdvanced}) AND (NOT AREA[EnrollmentCount]99999999)`;
        route(parseError(`Error parsing query: ${repeated}`));
        const err = await advanceUntilSettled(
          rejection(() => validating.countStudies({ filterAdvanced }, createMockContext())),
        );

        expect(err.data).toMatchObject({ reason: 'field_invalid' });
        expect(err.data).not.toHaveProperty('invalid');
        expect(err.message).toContain('ClinicalTrials.gov named no cause');
        expect(err.message).not.toContain('takes no DISTANCE[]');
      });
    });

    describe('an age without a unit or with an unrecognized unit (#261)', () => {
      const UNITS = 'years, months, weeks, days, hours, or minutes';
      const HINT = `Write every age with one of the valid units (${UNITS}), zero included, such as RANGE[0 years, 18 years], or use MIN for no lower limit (RANGE[MIN, 18 years]) and MAX for no upper limit.`;

      it.each([
        [
          'unitless RANGE[0, 18]',
          'AREA[MaximumAge]RANGE[0, 18]',
          'No enum constant gov.nih.nlm.ncbi.ctg.esplugin.essie.TimeParts.Unit.',
        ],
        [
          'unitless zero in RANGE[0, 6 years]',
          'AREA[MinimumAge]RANGE[0, 6 years]',
          'No enum constant gov.nih.nlm.ncbi.ctg.esplugin.essie.TimeParts.Unit.',
        ],
        [
          'unitless bare age 18',
          'AREA[MinimumAge]18',
          'No enum constant gov.nih.nlm.ncbi.ctg.esplugin.essie.TimeParts.Unit.',
        ],
      ] as const)(
        'explains missing unit for %s with no Java class name or free-text tail',
        async (_label, filterAdvanced, sentence) => {
          route(parseError(sentence));
          const err = await advanceUntilSettled(
            rejection(() => validating.countStudies({ filterAdvanced }, createMockContext())),
          );

          expect(err.message).toBe(
            `Error parsing query in advanced filter: Invalid age value: every age must include a unit, zero included (for example, RANGE[0 years, 18 years], or MIN for no lower limit as in RANGE[MIN, 18 years]). Valid age units: ${UNITS}.`,
          );
          expect(err.message).not.toMatch(/gov\.nih\.nlm|TimeParts|No enum constant|Free-text/);
          expect(err.data).toEqual({ reason: 'query_parse_error', recovery: { hint: HINT } });
          expect(err.literals).toEqual([
            'RANGE[0 years, 18 years]',
            'RANGE[MIN, 18 years]',
            'MIN',
            'MAX',
            'years',
            'months',
            'weeks',
            'days',
            'hours',
            'minutes',
          ]);
        },
      );

      it('explains an unrecognized age unit (18 yrs -> YR) with no Java class name', async () => {
        route(
          parseError(
            'No enum constant gov.nih.nlm.ncbi.ctg.esplugin.essie.TimeParts.Unit.YR',
            'Other terms',
          ),
        );
        const err = await advanceUntilSettled(
          rejection(() =>
            validating.searchStudies({ queryTerm: 'AREA[MinimumAge]18 yrs' }, createMockContext()),
          ),
        );

        expect(err.message).toBe(
          `Error parsing query in Other terms: Unrecognized age unit 'YR': every age must use a full unit name, zero included (for example, RANGE[0 years, 18 years], or MIN for no lower limit as in RANGE[MIN, 18 years]). Valid age units: ${UNITS}.`,
        );
        expect(err.message).not.toMatch(/gov\.nih\.nlm|TimeParts|No enum constant|Free-text/);
        expect(err.data).toEqual({ reason: 'query_parse_error', recovery: { hint: HINT } });
        expect(err.literals).toContain('YR');
        expect(err.literals).toContain('RANGE[0 years, 18 years]');
      });

      it('does not false-match TimeParts.Unit embedded in a repeated expression or quoted token', async () => {
        const filterAdvanced =
          'SEARCH[Location](AREA[LocationZip]RANGE[98000, 98199]) AND AREA[BriefTitle]"No enum constant gov.nih.nlm.ncbi.ctg.esplugin.essie.TimeParts.Unit."';
        const repeated = `(${filterAdvanced}) AND (NOT AREA[EnrollmentCount]99999999)`;
        route(parseError(`Error parsing query: ${repeated}`));
        const err = await advanceUntilSettled(
          rejection(() => validating.countStudies({ filterAdvanced }, createMockContext())),
        );

        expect(err.data).toMatchObject({ reason: 'field_invalid' });
        expect(err.message).not.toContain('Valid age units');
      });

      it('keeps non-blank Cannot parse time for field in the generic parse error catch-all', async () => {
        route(
          parseError('Cannot parse time for field `protocolSection.eligibilityModule.maximumAge`'),
        );
        const err = await advanceUntilSettled(
          rejection(() =>
            validating.countStudies(
              { filterAdvanced: 'AREA[MaximumAge]RANGE[abc, 18 years]' },
              createMockContext(),
            ),
          ),
        );

        expect(err.data).toEqual({ reason: 'query_parse_error' });
        expect(err.message).toContain('Cannot parse time for field');
      });
    });

    describe('an unreadable date format (#261)', () => {
      const startDateTree: FieldNode = {
        name: 'protocolSection',
        piece: 'ProtocolSection',
        sourceType: 'STRUCT',
        type: 'ProtocolSection',
        children: [
          {
            name: 'statusModule',
            piece: 'StatusModule',
            sourceType: 'STRUCT',
            type: 'StatusModule',
            children: [
              {
                name: 'startDateStruct',
                piece: 'StartDateStruct',
                sourceType: 'STRUCT',
                type: 'PartialDateStruct',
                children: [
                  {
                    name: 'date',
                    piece: 'StartDate',
                    sourceType: 'DATE',
                    type: 'PartialDate',
                  },
                ],
              },
            ],
          },
        ],
      };

      it.each([
        ['compact 20150101', 'AREA[StartDate]RANGE[20150101, MAX]'],
        ['month name Jan 2015', 'AREA[StartDate]RANGE[Jan 2015, MAX]'],
        ['bare AREA[StartDate]20150101', 'AREA[StartDate]20150101'],
      ] as const)(
        'resolves StartDate from the metadata path for %s and directs to yyyy-MM-dd',
        async (_label, filterAdvanced) => {
          route(
            parseError(
              'Unknown date format for field `protocolSection.statusModule.startDateStruct.date`',
            ),
            jsonResponse([startDateTree]),
          );
          const err = await advanceUntilSettled(
            rejection(() => validating.countStudies({ filterAdvanced }, createMockContext())),
          );

          expect(err.message).toBe(
            "Error parsing query in advanced filter: Unreadable date for 'StartDate': write dates as yyyy-MM-dd, as in AREA[StartDate]RANGE[2015-01-01, MAX] (or yyyy-MM for a month, yyyy for a year, and MIN or MAX for an open range bound).",
          );
          expect(err.message).not.toContain('Free-text');
          expect(err.data).toEqual({
            reason: 'query_parse_error',
            recovery: {
              hint: "Write each date for 'StartDate' as yyyy-MM-dd, such as AREA[StartDate]RANGE[2015-01-01, MAX], using MIN or MAX for an open bound.",
            },
          });
          expect(err.literals).toEqual([
            'StartDate',
            'yyyy-MM-dd',
            'yyyy-MM',
            'yyyy',
            'MIN',
            'MAX',
            'AREA[StartDate]RANGE[2015-01-01, MAX]',
          ]);
        },
      );

      it('falls back to the metadata path when the index is unavailable', async () => {
        route(
          parseError(
            'Unknown date format for field `protocolSection.statusModule.startDateStruct.date`',
            'Other terms',
          ),
          jsonResponse(null, 404),
        );
        const err = await advanceUntilSettled(
          rejection(() =>
            validating.searchStudies(
              { queryTerm: 'AREA[StartDate]RANGE[20150101, MAX]' },
              createMockContext(),
            ),
          ),
        );

        expect(err.message).toBe(
          "Error parsing query in Other terms: Unreadable date for 'protocolSection.statusModule.startDateStruct.date': write dates as yyyy-MM-dd, as in AREA[StartDate]RANGE[2015-01-01, MAX] (or yyyy-MM for a month, yyyy for a year, and MIN or MAX for an open range bound).",
        );
        expect(err.message).not.toContain('Free-text');
        expect(err.data).toEqual({
          reason: 'query_parse_error',
          recovery: {
            hint: "Write each date for 'protocolSection.statusModule.startDateStruct.date' as yyyy-MM-dd, such as AREA[StartDate]RANGE[2015-01-01, MAX], using MIN or MAX for an open bound.",
          },
        });
        expect(err.literals).toContain('protocolSection.statusModule.startDateStruct.date');
        expect(err.literals).toContain('AREA[StartDate]RANGE[2015-01-01, MAX]');
      });

      it('does not false-match Unknown date format embedded in a repeated expression', async () => {
        const filterAdvanced =
          'SEARCH[Location](AREA[LocationZip]RANGE[98000, 98199]) AND AREA[BriefTitle]"Unknown date format for field `protocolSection.statusModule.startDateStruct.date`"';
        const repeated = `(${filterAdvanced}) AND (NOT AREA[EnrollmentCount]99999999)`;
        route(parseError(`Error parsing query: ${repeated}`));
        const err = await advanceUntilSettled(
          rejection(() => validating.countStudies({ filterAdvanced }, createMockContext())),
        );

        expect(err.data).toMatchObject({ reason: 'field_invalid' });
        expect(err.message).not.toContain('Unreadable date for');
      });
    });

    describe('getAreaIndex', () => {
      it('resolves the AREA index, sharing one metadata request with field validation', async () => {
        route(jsonResponse({ studies: [] }));
        const ctx = createMockContext();
        const index = await validating.getAreaIndex(ctx);
        await advanceUntilSettled(validating.searchStudies({ fields: ['NCTId'] }, ctx));

        expect(index?.names.has('OVERALL-STATUS')).toBe(true);
        expect(index?.fold.get('overallstatus')).toBe('OverallStatus');
        expect(metadataRequests()).toBe(1);
      });

      it('is undefined, with no request, when local validation is disabled', async () => {
        await expect(service.getAreaIndex(createMockContext())).resolves.toBeUndefined();
        expect(mockFetch).not.toHaveBeenCalled();
      });

      it('is undefined when metadata cannot be fetched, and retries on the next call', async () => {
        route(jsonResponse({ studies: [] }), jsonResponse(null, 404));
        await expect(validating.getAreaIndex(createMockContext())).resolves.toBeUndefined();

        route(jsonResponse({ studies: [] }));
        const index = await advanceUntilSettled(validating.getAreaIndex(createMockContext()));
        expect(index?.names.has('LeadSponsorName')).toBe(true);
        expect(metadataRequests()).toBe(2);
      });

      it('rethrows the caller’s cancellation instead of passing it off as no index', async () => {
        route(jsonResponse({ studies: [] }));
        const controller = new AbortController();
        controller.abort();
        const err = await rejection(() =>
          validating.getAreaIndex(createMockContext({ signal: controller.signal })),
        );

        expect(err.code).toBe(JsonRpcErrorCode.RequestCancelled);
        expect(mockFetch).not.toHaveBeenCalled();
      });
    });

    describe('parseAreaRejection', () => {
      it.each([
        [
          'Error parsing query in advanced filter: Unknown area name: `Sponsor`',
          'unknown',
          'Sponsor',
        ],
        [
          'Error parsing query in Other terms: Unknown area name: `overall-status`',
          'unknown',
          'overall-status',
        ],
        [
          'Error parsing query in advanced filter: This type of query is not allowed for DesignInfo',
          'unsearchable',
          'DesignInfo',
        ],
      ] as const)('reads %j', (text, kind, name) => {
        expect(parseAreaRejection(text)).toEqual({ kind, name });
      });

      // Live bodies (2026-11-09): the sentence is the same in every parameter,
      // only the `<where>` label differs (#183, #187).
      it.each([
        [
          'Error parsing query in advanced filter: `OverallStatus` is outside Location scope',
          { kind: 'location-scope', name: 'OverallStatus' },
        ],
        [
          'Error parsing query in Location terms: `Phase` is outside Location scope',
          { kind: 'location-scope', name: 'Phase' },
        ],
        [
          'Error parsing query in Other terms: `Condition` is outside Location scope',
          { kind: 'location-scope', name: 'Condition' },
        ],
        [
          'Error parsing query in advanced filter: RANGE is not supported for text field protocolSection.identificationModule.briefTitle',
          { kind: 'range-type', path: 'protocolSection.identificationModule.briefTitle' },
        ],
        [
          'Error parsing query in Other terms: RANGE is not supported for nct field protocolSection.identificationModule.nctId',
          { kind: 'range-type', path: 'protocolSection.identificationModule.nctId' },
        ],
        [
          'Error parsing query in advanced filter: RANGE is not supported for Phase field protocolSection.designModule.phases',
          { kind: 'range-type', path: 'protocolSection.designModule.phases' },
        ],
        [
          'Error parsing query in advanced filter: RANGE is not supported for boolean field hasResults',
          { kind: 'range-type', path: 'hasResults' },
        ],
        [
          'Error parsing query in advanced filter: RANGE is not supported for Sponsor field protocolSection.sponsorCollaboratorsModule.leadSponsor',
          { kind: 'range-type', path: 'protocolSection.sponsorCollaboratorsModule.leadSponsor' },
        ],
        [
          'Error parsing query in Conditions or disease: RANGE is not supported for multiple (7) fields',
          { kind: 'range-fields' },
        ],
        [
          'Error parsing query in advanced filter: RANGE is not supported for multiple (26) fields',
          { kind: 'range-fields' },
        ],
      ] as const)('reads %j', (text, rejection) => {
        expect(parseAreaRejection(text)).toEqual(rejection);
      });

      it.each([
        'Error parsing query in advanced filter: Allowed values for enum field `protocolSection.designModule.phases` are `NA`, `PHASE1`',
        "Error parsing query in Other terms: mismatched input '[' expecting {<EOF>, '('}",
        'Error parsing query in advanced filter: Unknown area name: ``',
        'Error parsing query in advanced filter: Search scope must be `Study` or `Location`',
        'Error parsing query in advanced filter: Cannot parse number for `protocolSection.designModule.enrollmentInfo.count` field',
        'Error parsing query in advanced filter: `` is outside Location scope',
        '',
      ])('reads no refused field in %j', (text) => {
        expect(parseAreaRejection(text)).toBeUndefined();
      });

      // Live bodies (2026-11-21): one Java exception for any DISTANCE[] or RANGE[]
      // term inside SEARCH[Location](…), whatever parameter carried it (#206).
      it.each([
        'Error parsing query in advanced filter: Cannot invoke "gov.nih.nlm.ncbi.ctg.common.datadefs.Piece.getDataType()" because the return value of "java.util.Map.get(Object)" is null',
        'Error parsing query in Location terms: Cannot invoke "gov.nih.nlm.ncbi.ctg.common.datadefs.Piece.getDataType()" because the return value of "java.util.Map.get(Object)" is null',
        'Error parsing query in Conditions or disease: Cannot invoke "gov.nih.nlm.ncbi.ctg.common.datadefs.Piece.getDataType()" because the return value of "java.util.Map.get(Object)" is null',
      ])('reads a DISTANCE[] or RANGE[] term inside SEARCH[Location](…) in %j', (text) => {
        expect(parseAreaRejection(text)).toEqual({ kind: 'location-operator' });
      });

      it.each([
        // The one other Java exception upstream answers with: a DISTANCE[] with no radius, outside the wrapper.
        'Error parsing query in advanced filter: Cannot read field "exception" because "radius" is null',
        // Another method of the same class is another sentence.
        'Error parsing query in advanced filter: Cannot invoke "gov.nih.nlm.ncbi.ctg.common.datadefs.Piece.getName()" because the return value of "java.util.Map.get(Object)" is null',
        'Error parsing query in advanced filter: Cannot invoke "gov.nih.nlm.ncbi.ctg.common.datadefs.Piece.getDataType()"',
        // The body that only repeats the expression as sent.
        'Error parsing query in advanced filter: Error parsing query: (SEARCH[Location](AREA[LocationZip]RANGE[98000, 98199])) AND (NOT AREA[EnrollmentCount]99999999)',
        // That body again, the sentence inside the caller's own expression it repeats.
        'Error parsing query in advanced filter: Error parsing query: (AREA[BriefTitle]Cannot invoke "gov.nih.nlm.ncbi.ctg.common.datadefs.Piece.getDataType()" because the return value of "java.util.Map.get(Object)" is null) AND (NOT AREA[EnrollmentCount]99999999)',
      ])('reads no DISTANCE[] or RANGE[] term inside SEARCH[Location](…) in %j', (text) => {
        expect(parseAreaRejection(text)).toBeUndefined();
      });

      // Upstream repeats the caller's text in two bodies: the one that only
      // repeats the expression as sent, and an ANTLR error quoting a token. A
      // refusal sentence there is the caller's, never upstream's (live,
      // 2026-11-21: the first body answers the expression below).
      it.each([
        'Error parsing query in advanced filter: Error parsing query: (SEARCH[Location](AREA[LocationZip]RANGE[98000, 98199]) AND AREA[BriefTitle]"DISTANCE is not supported for text field Foo") AND (NOT AREA[EnrollmentCount]99999999)',
        `Error parsing query in advanced filter: token recognition error at: '"DISTANCE is not supported for text field Foo'`,
      ])('reads no DISTANCE[] refusal in caller text upstream repeats: %j', (text) => {
        expect(parseAreaRejection(text)).toBeUndefined();
      });

      // Live bodies (2026-11-21): DISTANCE[] outside the wrapper on a field that is not a point.
      it.each([
        [
          'Error parsing query in advanced filter: DISTANCE is not supported for GeoName field protocolSection.contactsLocationsModule.locations.city',
          { kind: 'distance-type', path: 'protocolSection.contactsLocationsModule.locations.city' },
        ],
        [
          'Error parsing query in Other terms: DISTANCE is not supported for integer field protocolSection.designModule.enrollmentInfo.count',
          { kind: 'distance-type', path: 'protocolSection.designModule.enrollmentInfo.count' },
        ],
      ] as const)('reads %j', (text, rejection) => {
        expect(parseAreaRejection(text)).toEqual(rejection);
      });

      describe('stays linear on caller-sized text', { timeout: 0 }, () => {
        it.each([
          ...LINE_BREAK_SHAPES.map(([name, shape]) => [name, shape, undefined] as const),
          [
            'an opening backtick never closed',
            (n: number) => `Unknown area name: \`${'x'.repeat(n)}`,
            undefined,
          ],
          [
            'a whitespace run after the colon',
            (n: number) => `Unknown area name:${' '.repeat(n)}x`,
            undefined,
          ],
          [
            'repeated prefixes with no name',
            (n: number) => 'Unknown area name: '.repeat(n / 19),
            undefined,
          ],
          // Each refusal's `for ` runs into the next one's `This`.
          [
            'overlapping refusal prefixes',
            (n: number) => 'This type of query is not allowed for '.repeat(n / 38),
            'unsearchable:This',
          ],
          [
            'a scope name whose backtick never closes',
            (n: number) => `\`${'x'.repeat(n)} is outside Location scope`,
            undefined,
          ],
          [
            'repeated scope sentences naming no scope',
            (n: number) => '`x` is outside '.repeat(n / 15),
            undefined,
          ],
          // Every closing backtick is also the next name's opening one, so no
          // sentence follows the first name, where the refusal starts (#208).
          [
            'backticked names edge to edge',
            (n: number) => `${'`x`'.repeat(n / 3)} is outside Location scope`,
            undefined,
          ],
          [
            'repeated RANGE prefixes',
            (n: number) => 'RANGE is not supported for '.repeat(n / 27),
            undefined,
          ],
          [
            'a type that runs on with no field',
            (n: number) => `RANGE is not supported for ${'x'.repeat(n)}`,
            undefined,
          ],
          [
            'a field count never closed',
            (n: number) => `RANGE is not supported for multiple (${'1'.repeat(n)}`,
            undefined,
          ],
          // Each sentence's path is the next one's `RANGE`.
          [
            'overlapping RANGE sentences',
            (n: number) => 'RANGE is not supported for x field '.repeat(n / 35),
            'range-type:RANGE',
          ],
        ] as const)('%s', (_name, shape, expected) => {
          expectLinearGrowth((input) => {
            if (summary(parseAreaRejection(input)) !== expected) {
              throw new Error('unexpected rejection');
            }
          }, shape);
        });

        it.each([
          [
            'a name as long as the request allows',
            (n: number) => `This type of query is not allowed for ${'X'.repeat(n)}`,
            38,
          ],
          [
            'a scope name as long as the request allows',
            (n: number) => `\`${'X'.repeat(n)}\` is outside Location scope`,
            '`` is outside Location scope'.length,
          ],
          [
            'a RANGE path as long as the request allows',
            (n: number) => `RANGE is not supported for text field ${'p'.repeat(n)}`,
            'RANGE is not supported for text field '.length,
          ],
        ] as const)('%s', (_name, shape, around) => {
          expectLinearGrowth((input) => {
            const rejection = parseAreaRejection(input);
            const carried =
              rejection &&
              ('name' in rejection ? rejection.name : 'path' in rejection ? rejection.path : '');
            if (carried?.length !== input.length - around) throw new Error('cut short');
          }, shape);
        });

        const NULL_PIECE_LEAD = 'Cannot invoke "gov.nih.nlm.ncbi.ctg.common.datadefs.Piece.';
        // The Java exception read as a whole sentence (#206).
        it.each([
          [
            'repeated leads of the Java sentence',
            (n: number) => NULL_PIECE_LEAD.repeat(n / NULL_PIECE_LEAD.length),
            undefined,
          ],
          // Each copy matches all but the sentence's last character.
          [
            'repeated near-misses of the Java sentence',
            (n: number) => `${NULL_PIECE.slice(0, -1)}X`.repeat(n / NULL_PIECE.length),
            undefined,
          ],
          [
            'the Java sentence after a long parameter label',
            (n: number) => `Error parsing query in ${'x'.repeat(n)}: ${NULL_PIECE}`,
            'location-operator',
          ],
          [
            'repeated DISTANCE prefixes',
            (n: number) => 'DISTANCE is not supported for '.repeat(n / 30),
            undefined,
          ],
          [
            'a DISTANCE type that runs on with no field',
            (n: number) => `DISTANCE is not supported for ${'x'.repeat(n)}`,
            undefined,
          ],
          // Each sentence's path is the next one's `DISTANCE`.
          [
            'overlapping DISTANCE sentences',
            (n: number) => 'DISTANCE is not supported for x field '.repeat(n / 38),
            'distance-type:DISTANCE',
          ],
        ] as const)('%s', (_name, shape, expected) => {
          expectLinearGrowth((input) => {
            if (summary(parseAreaRejection(input)) !== expected) {
              throw new Error('unexpected rejection');
            }
          }, shape);
        });

        it('a DISTANCE path as long as the request allows', () => {
          const lead = 'DISTANCE is not supported for GeoName field ';
          expectLinearGrowth(
            (input) => {
              const rejection = parseAreaRejection(input);
              const carried = rejection && 'path' in rejection ? rejection.path : '';
              if (carried.length !== input.length - lead.length) throw new Error('cut short');
            },
            (n) => `${lead}${'p'.repeat(n)}`,
          );
        });
      });
    });

    // Live bodies (2026-11-21; the radius ceiling 2026-11-27): DISTANCE[] on
    // LocationGeoPoint, outside the wrapper.
    describe('isDistanceOperandRejection', () => {
      const OPERAND_SENTENCES = [
        'Latitude must be a number',
        'Latitude must be between -90 and 90',
        'Longitude must be a number',
        'Longitude must be between -180 and 180',
        'Invalid radius in DISTANCE operator',
        'Radius must be set to at least 1 mile or 1 kilometer',
        'Radius must be set to less than or equal to 500 miles (805 kilometers)',
        'Cannot read field "exception" because "radius" is null',
      ];

      it.each(
        OPERAND_SENTENCES.flatMap((sentence) => [
          `Error parsing query in advanced filter: ${sentence}`,
          `Error parsing query in Other terms: ${sentence}`,
        ]),
      )('reads %j', (text) => {
        expect(isDistanceOperandRejection(text)).toBe(true);
      });

      it.each([
        'Error parsing query in advanced filter: Cannot invoke "gov.nih.nlm.ncbi.ctg.common.datadefs.Piece.getDataType()" because the return value of "java.util.Map.get(Object)" is null',
        'Error parsing query in advanced filter: Cannot parse number for `protocolSection.designModule.enrollmentInfo.count` field',
        'Error parsing query in advanced filter: DISTANCE is not supported for GeoName field protocolSection.contactsLocationsModule.locations.city',
        'Error parsing query in advanced filter: Latitude must be',
        'Error parsing query in advanced filter: Radius must be set to at least 1 mile',
        'Error parsing query in advanced filter: Radius must be set to less than or equal to 500 miles',
        // Caller text upstream repeats (live, 2026-11-21): the body that repeats
        // the expression as sent, and an unterminated quote's ANTLR error.
        'Error parsing query in advanced filter: Error parsing query: (SEARCH[Location](AREA[LocationZip]RANGE[98000, 98199]) AND AREA[BriefTitle]"Latitude must be a number") AND (NOT AREA[EnrollmentCount]99999999)',
        `Error parsing query in advanced filter: token recognition error at: '"Latitude must be a number'\nmismatched input '<EOF>' expecting {'(', ',', 'NOT', 'SEARCH', 'AREA', 'RANGE', 'DISTANCE', Term}`,
        '',
      ])('reads no DISTANCE[] operand in %j', (text) => {
        expect(isDistanceOperandRejection(text)).toBe(false);
      });

      describe('stays linear on caller-sized text', { timeout: 0 }, () => {
        it.each([
          ...LINE_BREAK_SHAPES.map(([name, shape]) => [name, shape, false] as const),
          // Each copy matches all but the sentence's last character.
          ...OPERAND_SENTENCES.map(
            (sentence) =>
              [
                `repeated near-misses of ${JSON.stringify(sentence)}`,
                (n: number) => `${sentence.slice(0, -1)}X`.repeat(n / sentence.length),
                false,
              ] as const,
          ),
          [
            'an operand sentence after a long parameter label',
            (n: number) =>
              `Error parsing query in ${'x'.repeat(n)}: Invalid radius in DISTANCE operator`,
            true,
          ],
        ] as const)('%s', (_name, shape, expected) => {
          expectLinearGrowth((input) => {
            if (isDistanceOperandRejection(input) !== expected)
              throw new Error('unexpected reading');
          }, shape);
        });
      });
    });

    // ClinicalTrials.gov answers a RANGE[] term inside SEARCH[Location](…) at
    // times with a body that names no cause and only repeats the parameter's
    // value as sent, `Error parsing query: <expression>` after the label: in
    // filter.advanced on some requests (the Java sentence on others), in every
    // query parameter probed each time. Read against the parameters the request
    // sent, ahead of every other reading, it ends as the Java sentence does; and
    // every reading counts only where the refusal starts, so caller text a body
    // repeats or quotes is never read as a refused field (#208).
    describe('#208 a 400 that names no cause and only repeats the expression as sent', () => {
      const NO_CAUSE_HINT =
        'Send the AREA[…], RANGE[…], and DISTANCE[…] terms of the expression one at a time to find the one ClinicalTrials.gov refuses, then look up the field it names with clinicaltrials_get_field_definitions.';
      const ZIP_RANGE = 'SEARCH[Location](AREA[LocationZip]RANGE[98000, 98199])';
      /** The body that only repeats `expression`, for the parameter upstream names as `where`. */
      const repeating = (expression: string, where = 'advanced filter') =>
        parseError(`Error parsing query: ${expression}`, where);
      /** The lead of the message for that body. */
      const noCause = (expression: string, where = 'advanced filter') =>
        `Error parsing query in ${where}: ClinicalTrials.gov named no cause and only repeated the expression as sent: ${expression}.`;
      const ctx = () => createMockContext();

      it.each([
        [
          'advancedFilter on a count, the enrollment sentinel beside it',
          'advanced filter',
          withSentinel(ZIP_RANGE),
          (s: ClinicalTrialsService) => s.countStudies({ filterAdvanced: ZIP_RANGE }, ctx()),
        ],
        [
          'advancedFilter on a search with unknown enrollment included',
          'advanced filter',
          ZIP_RANGE,
          (s: ClinicalTrialsService) =>
            s.searchStudies({ filterAdvanced: ZIP_RANGE, includeUnknownEnrollment: true }, ctx()),
        ],
        [
          'locationQuery on a search',
          'Location terms',
          ZIP_RANGE,
          (s: ClinicalTrialsService) => s.searchStudies({ queryLocn: ZIP_RANGE }, ctx()),
        ],
        // Upstream trims the trailing whitespace of the value it repeats.
        [
          'locationQuery on a count, sent with trailing whitespace',
          'Location terms',
          ZIP_RANGE,
          (s: ClinicalTrialsService) => s.countStudies({ queryLocn: `${ZIP_RANGE}  ` }, ctx()),
        ],
        [
          'conditionQuery',
          'Conditions or disease',
          ZIP_RANGE,
          (s: ClinicalTrialsService) => s.countStudies({ queryCond: ZIP_RANGE }, ctx()),
        ],
        [
          'query',
          'Other terms',
          ZIP_RANGE,
          (s: ClinicalTrialsService) => s.searchStudies({ queryTerm: ZIP_RANGE }, ctx()),
        ],
      ] as const)(
        'ends as the Java sentence does for %s, quoting the expression as sent',
        async (_label, where, sent, call) => {
          route(repeating(sent, where));
          const err = await advanceUntilSettled(rejection(() => call(validating)));

          expect(err.message).toBe(`${noCause(sent, where)} ${RANGE.tail}`);
          expect(err.message).not.toContain('Free-text');
          expect(err.data).toEqual({ reason: 'field_invalid', recovery: { hint: RANGE.hint } });
          expect(err.literals).toContain(sent);
          expect(reads()).toEqual([]);
        },
      );

      it('gives the hint and data the Java sentence gets for the same request', async () => {
        const call = () =>
          rejection(() => validating.countStudies({ filterAdvanced: ZIP_RANGE }, ctx()));
        route(parseError(NULL_PIECE));
        const java = await advanceUntilSettled(call());
        route(repeating(withSentinel(ZIP_RANGE)));
        const repeated = await advanceUntilSettled(call());

        expect(java.data).toEqual({ reason: 'field_invalid', recovery: { hint: RANGE.hint } });
        expect(repeated.data).toEqual(java.data);
        expect(repeated.code).toBe(java.code);
        expect(repeated.literals).toEqual([...(java.literals ?? []), withSentinel(ZIP_RANGE)]);
      });

      // What upstream repeats is the parameter as sent, so the caller's own
      // input, which lacks the enrollment sentinel, is no match.
      it.each([
        ['the caller’s expression without the sentinel the request carried', ZIP_RANGE],
        ['an expression the request never sent', 'SEARCH[Location](AREA[LocationCity]RANGE[a, z])'],
      ])(
        'keeps today’s parse error, upstream sentence and all, for a body repeating %s',
        async (_label, echoed) => {
          route(repeating(echoed));
          const err = await advanceUntilSettled(
            rejection(() => validating.countStudies({ filterAdvanced: ZIP_RANGE }, ctx())),
          );

          expect(err.message).toBe(
            `Query syntax error: Error parsing query: ${echoed}. Free-text fields take plain words plus AND, OR, NOT.`,
          );
          expect(err.data).toEqual({ reason: 'query_parse_error' });
        },
      );

      it('names no cause, with a hint of its own, for a repeated expression holding no SEARCH[Location](…)', async () => {
        const sent = withSentinel('AREA[Phase]PHASE2');
        route(repeating(sent));
        const err = await advanceUntilSettled(
          rejection(() => validating.countStudies({ filterAdvanced: 'AREA[Phase]PHASE2' }, ctx())),
        );

        expect(err.message).toBe(noCause(sent));
        expect(err.data).toEqual({
          reason: 'query_parse_error',
          recovery: { hint: NO_CAUSE_HINT },
        });
        expect(err.literals).toEqual([sent, 'AREA[…]', 'RANGE[…]', 'DISTANCE[…]']);
        expect(reads()).toEqual([]);
      });

      // Each refusal sentence a reading looks for, as a caller's quoted phrase.
      const CALLER_PHRASES = [
        'RANGE is not supported for text field Foo',
        'Unknown area name: `Foo`',
        'This type of query is not allowed for Foo',
        '`Foo` is outside Location scope',
        'RANGE is not supported for multiple (7) fields',
        'Allowed values for enum field `protocolSection.designModule.phases` are `NA`, `PHASE1`',
        'DISTANCE is not supported for text field Foo',
        'Latitude must be a number',
        NULL_PIECE,
      ];

      it.each(CALLER_PHRASES)(
        'reads the repeated expression, not %j in the caller’s quoted phrase, with no metadata read',
        async (phrase) => {
          const queryLocn = `(AREA[BriefTitle]"${phrase}") AND ${ZIP_RANGE}`;
          route(repeating(queryLocn, 'Location terms'));
          const err = await advanceUntilSettled(
            rejection(() => validating.countStudies({ queryLocn }, ctx())),
          );

          expect(err.message).toBe(`${noCause(queryLocn, 'Location terms')} ${RANGE.tail}`);
          expect(err.data).toEqual({ reason: 'field_invalid', recovery: { hint: RANGE.hint } });
          expect(reads()).toEqual([]);
        },
      );

      // Live tail (2026-11-27) of the ANTLR error for an unterminated quote.
      const EOF_TAIL =
        "\nmismatched input '<EOF>' expecting {'(', ',', 'NOT', 'SEARCH', 'AREA', 'RANGE', 'DISTANCE', Coverage, Expansion, 'TILT', 'ALL', 'MISSING', 'MIN', 'MAX', EscapedKeyword, BooleanLiteral, DecimalLiteral, DateLiteral, TimeLiteral, RadiusLiteral, StringLiteral, Term}";

      it.each(CALLER_PHRASES)(
        'keeps an unterminated quote around %j the parse error it is, reading no field from the token it quotes',
        async (phrase) => {
          const filterAdvanced = `AREA[BriefTitle]"${phrase}`;
          route(
            parseError(
              `token recognition error at: '"${phrase}) AND (NOT AREA[EnrollmentCount]99999999)'${EOF_TAIL}`,
            ),
          );
          const err = await advanceUntilSettled(
            rejection(() => validating.countStudies({ filterAdvanced }, ctx())),
          );

          expect(err.message).toBe(
            'Query syntax error: a double quote is opened and never closed. Free-text fields otherwise take plain words plus AND, OR, NOT.',
          );
          expect(err.data).toEqual({ reason: 'query_parse_error' });
          expect(reads()).toEqual([]);
        },
      );

      describe('repeatedExpression', () => {
        // Live bodies (2026-11-21, 2026-11-27): filter.advanced as sent, the
        // sentinel included, and query.locn with its trailing spaces trimmed.
        it.each([
          [
            'Error parsing query in advanced filter: Error parsing query: (SEARCH[Location](AREA[LocationZip]RANGE[98000, 98199])) AND (NOT AREA[EnrollmentCount]99999999)',
            { 'filter.advanced': withSentinel(ZIP_RANGE), pageSize: '1' },
            withSentinel(ZIP_RANGE),
          ],
          [
            'Error parsing query in Location terms: Error parsing query: SEARCH[Location](AREA[LocationZip]RANGE[98000,    98199])',
            {
              'query.locn': 'SEARCH[Location](AREA[LocationZip]RANGE[98000,    98199])   ',
              'filter.advanced': 'NOT AREA[EnrollmentCount]99999999',
            },
            'SEARCH[Location](AREA[LocationZip]RANGE[98000,    98199])',
          ],
        ])('reads %j', (text, params, expected) => {
          expect(repeatedExpression(text, params)).toBe(expected);
        });

        it.each([
          // The caller's own expression, without the sentinel the request carried.
          [
            `Error parsing query in advanced filter: Error parsing query: ${ZIP_RANGE}`,
            { 'filter.advanced': withSentinel(ZIP_RANGE) },
          ],
          // Text inside a parameter, not the whole of it.
          [
            'Error parsing query in advanced filter: Error parsing query: AREA[LocationZip]RANGE[98000, 98199]',
            { 'filter.advanced': withSentinel(ZIP_RANGE) },
          ],
          // The lead inside a token an ANTLR error quotes, not where the refusal starts.
          [
            `Error parsing query in advanced filter: token recognition error at: '"Error parsing query: ${ZIP_RANGE}'`,
            { 'filter.advanced': ZIP_RANGE },
          ],
          [
            `Error parsing query in advanced filter: ${NULL_PIECE}`,
            { 'filter.advanced': ZIP_RANGE },
          ],
          ['', { 'filter.advanced': ZIP_RANGE }],
        ])('reads no repeated expression in %j', (text, params) => {
          expect(repeatedExpression(text, params)).toBeUndefined();
        });

        describe('stays linear on caller-sized text', { timeout: 0 }, () => {
          const BODY_LEAD = 'Error parsing query in advanced filter: Error parsing query: ';
          /** The sent value a body repeats: everything after its lead. */
          const sentAs = (input: string) => ({ 'filter.advanced': input.slice(BODY_LEAD.length) });

          it.each([
            ...LINE_BREAK_SHAPES.map(([name, shape]) => [name, shape] as const),
            ['repeated leads', (n: number) => BODY_LEAD.repeat(n / BODY_LEAD.length)],
            ['a long parameter label', (n: number) => `Error parsing query in ${'x'.repeat(n)}: x`],
            ['a whitespace run after the lead', (n: number) => `${BODY_LEAD}${' '.repeat(n)}x`],
          ] as const)('%s, matching no parameter', (_name, shape) => {
            expectLinearGrowth((input) => {
              if (repeatedExpression(input, { 'filter.advanced': ZIP_RANGE }) !== undefined)
                throw new Error('unexpected reading');
            }, shape);
          });

          it('an expression as long as the request allows, sent as repeated', () => {
            expectLinearGrowth(
              (input) => {
                if (repeatedExpression(input, sentAs(input)) === undefined)
                  throw new Error('missed reading');
              },
              (n) => `${BODY_LEAD}${'AREA[x]y '.repeat(n / 9)}z`,
            );
          });

          // Sent and repeated alike but for the last character.
          it('an expression as long as the request allows, sent otherwise', () => {
            expectLinearGrowth(
              (input) => {
                const params = { 'filter.advanced': `${input.slice(BODY_LEAD.length, -1)}Z` };
                if (repeatedExpression(input, params) !== undefined)
                  throw new Error('unexpected reading');
              },
              (n) => `${BODY_LEAD}${'AREA[x]y '.repeat(n / 9)}z`,
            );
          });
        });
      });

      describe('every reading counts only where the refusal starts', () => {
        /** Each sentence parseAreaRejection reads, with the reading it gets where the refusal starts. */
        const SENTENCES = [
          ['Unknown area name: `Foo`', 'unknown:Foo'],
          ['This type of query is not allowed for Foo', 'unsearchable:Foo'],
          ['`Foo` is outside Location scope', 'location-scope:Foo'],
          ['RANGE is not supported for text field Foo', 'range-type:Foo'],
          ['RANGE is not supported for multiple (7) fields', 'range-fields'],
          [NULL_PIECE, 'location-operator'],
          ['DISTANCE is not supported for text field Foo', 'distance-type:Foo'],
        ] as const;
        const ENUM_SENTENCE =
          'Allowed values for enum field `protocolSection.designModule.phases` are `NA`, `PHASE1`';
        /** The two bodies that carry caller text: one repeating the expression, one quoting a token. */
        const inCallerText = (sentence: string) => [
          `Error parsing query in advanced filter: Error parsing query: (AREA[BriefTitle]"${sentence}") AND ${ZIP_RANGE}`,
          `Error parsing query in advanced filter: token recognition error at: '"${sentence}'${EOF_TAIL}`,
        ];

        it.each(SENTENCES)('reads %j right after the label', (sentence, expected) => {
          expect(
            summary(parseAreaRejection(`Error parsing query in Other terms: ${sentence}`)),
          ).toBe(expected);
        });

        it.each(SENTENCES.flatMap(([sentence]) => inCallerText(sentence)))(
          'reads no refused field in %j',
          (text) => {
            expect(parseAreaRejection(text)).toBeUndefined();
          },
        );

        it('reads the enum refusal right after the label, and only there', () => {
          expect(
            parseEnumRejection(`Error parsing query in advanced filter: ${ENUM_SENTENCE}`),
          ).toEqual({ path: 'protocolSection.designModule.phases', values: '`NA`, `PHASE1`' });
          for (const text of inCallerText(ENUM_SENTENCE)) {
            expect(parseEnumRejection(text)).toBeUndefined();
          }
        });

        it('reads TimeParts.Unit and Unknown date format right after the label, and only there (#261)', () => {
          const UNITLESS = 'No enum constant gov.nih.nlm.ncbi.ctg.esplugin.essie.TimeParts.Unit.';
          const BAD_UNIT = 'No enum constant gov.nih.nlm.ncbi.ctg.esplugin.essie.TimeParts.Unit.YR';
          const BAD_DATE =
            'Unknown date format for field `protocolSection.statusModule.startDateStruct.date`';

          expect(parseAgeUnitRejection(`Error parsing query in advanced filter: ${UNITLESS}`)).toBe(
            '',
          );
          expect(parseAgeUnitRejection(`Error parsing query in advanced filter: ${BAD_UNIT}`)).toBe(
            'YR',
          );
          expect(
            parseUnknownDateFormat(`Error parsing query in advanced filter: ${BAD_DATE}`),
          ).toBe('protocolSection.statusModule.startDateStruct.date');

          for (const text of [...inCallerText(UNITLESS), ...inCallerText(BAD_UNIT)]) {
            expect(parseAgeUnitRejection(text)).toBeUndefined();
          }
          for (const text of inCallerText(BAD_DATE)) {
            expect(parseUnknownDateFormat(text)).toBeUndefined();
          }
        });

        describe('stays linear on caller-sized text', { timeout: 0 }, () => {
          it.each(SENTENCES)('%j after caller-sized text reads nothing', (sentence) => {
            expectLinearGrowth(
              (input) => {
                if (parseAreaRejection(input) !== undefined)
                  throw new Error('unexpected rejection');
              },
              (n) =>
                `Error parsing query in advanced filter: Error parsing query: ${'x '.repeat(n / 2)}${sentence}`,
            );
          });

          it.each(SENTENCES)('%j after a long parameter label', (sentence, expected) => {
            expectLinearGrowth(
              (input) => {
                if (summary(parseAreaRejection(input)) !== expected)
                  throw new Error('unexpected rejection');
              },
              (n) => `Error parsing query in ${'x'.repeat(n)}: ${sentence}`,
            );
          });

          it.each([
            ...LINE_BREAK_SHAPES.map(([name, shape]) => [name, shape, false] as const),
            [
              'an opening backtick never closed',
              (n: number) => `Allowed values for enum field \`${'x'.repeat(n)}`,
              false,
            ],
            [
              'a whitespace run before the path',
              (n: number) => `Allowed values for enum field${' '.repeat(n)}\`x\` are y`,
              true,
            ],
            [
              'a whitespace run after the path, never followed by are',
              (n: number) => `Allowed values for enum field \`x\`${' '.repeat(n)}y`,
              false,
            ],
            [
              'a values list as long as the request allows',
              (n: number) => `Allowed values for enum field \`x\` are ${'`V`, '.repeat(n / 5)}`,
              true,
            ],
            [
              'the enum sentence after caller-sized text',
              (n: number) =>
                `Error parsing query in advanced filter: Error parsing query: ${'x '.repeat(n / 2)}${ENUM_SENTENCE}`,
              false,
            ],
          ] as const)('parseEnumRejection on %s', (_name, shape, read) => {
            expectLinearGrowth((input) => {
              if ((parseEnumRejection(input) !== undefined) !== read)
                throw new Error('unexpected reading');
            }, shape);
          });

          it.each([
            ...LINE_BREAK_SHAPES.map(([name, shape]) => [name, shape, false] as const),
            [
              'a long unrecognized unit suffix',
              (n: number) =>
                `Error parsing query in advanced filter: No enum constant gov.nih.nlm.ncbi.ctg.esplugin.essie.TimeParts.Unit.${'X'.repeat(n)}`,
              true,
            ],
            [
              'a long parameter label before TimeParts.Unit.',
              (n: number) =>
                `Error parsing query in ${'x'.repeat(n)}: No enum constant gov.nih.nlm.ncbi.ctg.esplugin.essie.TimeParts.Unit.`,
              true,
            ],
            [
              'TimeParts.Unit. after caller-sized text',
              (n: number) =>
                `Error parsing query in advanced filter: Error parsing query: ${'x '.repeat(n / 2)}No enum constant gov.nih.nlm.ncbi.ctg.esplugin.essie.TimeParts.Unit.`,
              false,
            ],
          ] as const)('parseAgeUnitRejection on %s (#261)', (_name, shape, read) => {
            expectLinearGrowth((input) => {
              if ((parseAgeUnitRejection(input) !== undefined) !== read)
                throw new Error('unexpected reading');
            }, shape);
          });

          it.each([
            ...LINE_BREAK_SHAPES.map(([name, shape]) => [name, shape, false] as const),
            [
              'an opening backtick never closed',
              (n: number) => `Unknown date format for field \`${'x'.repeat(n)}`,
              false,
            ],
            [
              'a long path inside backticks',
              (n: number) => `Unknown date format for field \`${'x'.repeat(n)}\``,
              true,
            ],
            [
              'a long parameter label before Unknown date format',
              (n: number) =>
                `Error parsing query in ${'x'.repeat(n)}: Unknown date format for field \`a.b\``,
              true,
            ],
            [
              'Unknown date format after caller-sized text',
              (n: number) =>
                `Error parsing query in advanced filter: Error parsing query: ${'x '.repeat(n / 2)}Unknown date format for field \`a.b\``,
              false,
            ],
          ] as const)('parseUnknownDateFormat on %s (#261)', (_name, shape, read) => {
            expectLinearGrowth((input) => {
              if ((parseUnknownDateFormat(input) !== undefined) !== read)
                throw new Error('unexpected reading');
            }, shape);
          });
        });
      });
    });

    // Upstream refuses a DISTANCE[] and a RANGE[] term inside SEARCH[Location](…)
    // alike, naming neither. Beside the wrapper a radius works, but a RANGE[]
    // there takes no site field but the count NumLocationContacts (probed
    // 2026-11-27), so once upstream has refused, the expressions the request
    // sent are scanned for a RANGE[] term inside the wrapper to pick the levers
    // the refusal names, on both bodies that reach it (#208 fold-in).
    describe('#208 fold-in: a RANGE[] term inside SEARCH[Location](…)', () => {
      const RADIUS = 'AREA[LocationGeoPoint]DISTANCE[47.6062,-122.3321,25mi]';
      const ZIP_RANGE = 'AREA[LocationZip]RANGE[98000, 98199]';
      const ctx = () => createMockContext();

      /** [case, advancedFilter, what the refusal says]. */
      const CASES = [
        // Pinned before the scan existed: each passes on the code without it.
        ['a DISTANCE[] term alone', `SEARCH[Location](${RADIUS})`, MOVE],
        [
          'a DISTANCE[] term inside, a RANGE[] term before the wrapper',
          `AREA[StartDate]RANGE[2020-01-01, MAX] AND SEARCH[Location](${RADIUS})`,
          MOVE,
        ],
        [
          'a DISTANCE[] term inside, a RANGE[] term after the wrapper closes',
          `SEARCH[Location](${RADIUS}) AND AREA[StartDate]RANGE[2020-01-01, MAX]`,
          MOVE,
        ],
        [
          'a DISTANCE[] term inside, RANGE[ in a quoted phrase inside',
          `SEARCH[Location](AREA[LocationFacility]"RANGE[1, 2] Clinic" AND ${RADIUS})`,
          MOVE,
        ],
        [
          'a DISTANCE[] term inside, RANGE[ between escaped quotes in a phrase',
          `SEARCH[Location](AREA[LocationFacility]"the \\"RANGE[1, 2]\\" clinic" AND ${RADIUS})`,
          MOVE,
        ],
        [
          'a wrapper with no paren, whose scope the scan does not read',
          `SEARCH[Location]${ZIP_RANGE}`,
          MOVE,
        ],
        // A RANGE[] term inside the wrapper, at any depth.
        ['a RANGE[] term on LocationZip', `SEARCH[Location](${ZIP_RANGE})`, RANGE],
        [
          'a RANGE[] term two parens below the wrapper',
          `SEARCH[Location]((${ZIP_RANGE}) OR AREA[LocationCity]Seattle)`,
          RANGE,
        ],
        ['a wrapper inside parens', `((SEARCH[Location](${ZIP_RANGE})))`, RANGE],
        ['a space before the wrapper’s paren', `SEARCH[Location] (${ZIP_RANGE})`, RANGE],
        [
          'the second of two wrappers',
          `SEARCH[Location](AREA[LocationCity]Seattle) AND SEARCH[Location](${ZIP_RANGE})`,
          RANGE,
        ],
        [
          'a RANGE[] term after a quoted ) inside the wrapper',
          `SEARCH[Location](AREA[LocationFacility]"Clinic (East)" AND ${ZIP_RANGE})`,
          RANGE,
        ],
        [
          'a RANGE[] term beside a DISTANCE[] term inside',
          `SEARCH[Location](${RADIUS} AND AREA[LocationCity]RANGE[A, C])`,
          RANGE,
        ],
        [
          'a RANGE[] term on the count NumLocationContacts',
          'SEARCH[Location](AREA[NumLocationContacts]RANGE[1, MAX])',
          RANGE,
        ],
      ] as const;

      it.each(CASES)(
        'words the Java sentence for %s, reading no metadata',
        async (_label, filterAdvanced, expected) => {
          route(parseError(NULL_PIECE));
          const err = await advanceUntilSettled(
            rejection(() => validating.countStudies({ filterAdvanced }, ctx())),
          );

          expect(err.message).toBe(
            `Error parsing query in advanced filter: ${NULL_PIECE}. ${expected.tail}`,
          );
          expect(err.data).toEqual({ reason: 'field_invalid', recovery: { hint: expected.hint } });
          expect(err.literals).toEqual(expected.literals);
          expect(reads()).toEqual([]);
        },
      );

      // Upstream sends the body that only repeats the expression for a RANGE[]
      // term in Location scope alone (a DISTANCE[] term there draws the Java
      // sentence), so that body takes the RANGE[] levers whatever the scan
      // places: a wrapper with no paren included, whose scope it does not read.
      it.each(CASES)(
        'words the body that only repeats the expression for %s as a RANGE[] term',
        async (_label, filterAdvanced) => {
          const sent = withSentinel(filterAdvanced);
          route(parseError(`Error parsing query: ${sent}`));
          const err = await advanceUntilSettled(
            rejection(() => validating.countStudies({ filterAdvanced }, ctx())),
          );

          expect(err.message).toBe(
            `Error parsing query in advanced filter: ClinicalTrials.gov named no cause and only repeated the expression as sent: ${sent}. ${RANGE.tail}`,
          );
          expect(err.data).toEqual({ reason: 'field_invalid', recovery: { hint: RANGE.hint } });
          expect(err.literals).toEqual([...RANGE.literals, sent]);
          expect(reads()).toEqual([]);
        },
      );

      // The Java sentence repeats nothing, so the scan reads every parameter the
      // request sent: here filter.advanced carries only the sentinel.
      it('reads the RANGE[] term in locationQuery under the Java sentence', async () => {
        route(parseError(NULL_PIECE, 'Location terms'));
        const err = await advanceUntilSettled(
          rejection(() =>
            validating.searchStudies({ queryLocn: `SEARCH[Location](${ZIP_RANGE})` }, ctx()),
          ),
        );

        expect(err.message).toBe(
          `Error parsing query in Location terms: ${NULL_PIECE}. ${RANGE.tail}`,
        );
        expect(err.data).toEqual({ reason: 'field_invalid', recovery: { hint: RANGE.hint } });
      });

      describe('rangeInLocationScope', () => {
        it.each([
          ['SEARCH[Location](AREA[LocationZip]RANGE[1, 2])', true],
          ['SEARCH[Location]((AREA[LocationZip]RANGE[1, 2]))', true],
          ['SEARCH[Location]\r\n\t(AREA[LocationZip]RANGE[1, 2])', true],
          // Unclosed, as upstream never accepts: the wrapper stays open to the end.
          ['SEARCH[Location](AREA[LocationZip]RANGE[1, 2]', true],
          // A wrapper inside the wrapper closes, and the outer scope holds.
          [
            'SEARCH[Location](SEARCH[Location](AREA[LocationCity]x) AND AREA[LocationZip]RANGE[1, 2])',
            true,
          ],
          // A phrase ending in an escaped backslash closes at its quote.
          [
            'SEARCH[Location](AREA[LocationFacility]"a\\\\" AND AREA[LocationZip]RANGE[1, 2])',
            true,
          ],
          ['', false],
          ['AREA[LocationZip]RANGE[1, 2]', false],
          ['SEARCH[Location](AREA[LocationGeoPoint]DISTANCE[1,2,3mi])', false],
          [
            'SEARCH[Location](AREA[LocationCity]x) AND AREA[StartDate]RANGE[2020-01-01, MAX]',
            false,
          ],
          [withSentinel('SEARCH[Location](AREA[LocationCity]x)'), false],
          ['SEARCH[Location](AREA[LocationFacility]"RANGE[1, 2]")', false],
          ['SEARCH[Location](AREA[LocationFacility]"\\"RANGE[1, 2]")', false],
          // An unclosed phrase leaves the rest unscanned.
          ['SEARCH[Location](AREA[LocationFacility]"RANGE[1, 2]', false],
          // A quoted ( opens nothing, so the wrapper closes before the RANGE[].
          [
            'SEARCH[Location](AREA[LocationFacility]"(" AND AREA[LocationCity]x)) AND AREA[StartDate]RANGE[1, 2]',
            false,
          ],
          ['SEARCH[Location]AREA[LocationZip]RANGE[1, 2]', false],
          // Upstream's keywords are uppercase only.
          ['SEARCH[location](AREA[LocationZip]RANGE[1, 2])', false],
          ['SEARCH[Location](AREA[LocationZip]range[1, 2])', false],
        ])('reads %j as %s', (expression, expected) => {
          expect(rangeInLocationScope(expression)).toBe(expected);
        });

        describe('stays linear on caller-sized text', { timeout: 0 }, () => {
          const ZIP = 'AREA[LocationZip]RANGE[1, 2]';
          it.each([
            ...LINE_BREAK_SHAPES.map(([name, shape]) => [name, shape, false] as const),
            [
              'one long line ending in a break, inside the wrapper',
              (n: number) => `SEARCH[Location](${'§1 x'.repeat(n / 4)}\n${ZIP})`,
              true,
            ],
            [
              'breaks throughout, inside the wrapper',
              (n: number) => `SEARCH[Location](${'  \r\n'.repeat(n / 4)}${ZIP})`,
              true,
            ],
            [
              'a long phrase of escaped quotes inside the wrapper',
              (n: number) =>
                `SEARCH[Location](AREA[LocationFacility]"${'\\"'.repeat(n / 2)}" AND ${ZIP})`,
              true,
            ],
            [
              'an unclosed phrase of RANGE[ inside the wrapper',
              (n: number) => `SEARCH[Location]("${'RANGE[ '.repeat(n / 7)}`,
              false,
            ],
            [
              'many wrappers',
              (n: number) => `${'SEARCH[Location](AREA[LocationCity]x) AND '.repeat(n / 42)}y`,
              false,
            ],
            [
              'many wrappers, the last holding the RANGE[]',
              (n: number) =>
                `${'SEARCH[Location](AREA[LocationCity]x) AND '.repeat(n / 42)}SEARCH[Location](${ZIP})`,
              true,
            ],
            [
              'nested parens inside the wrapper, the RANGE[] at the bottom',
              (n: number) => `SEARCH[Location](${'('.repeat(n / 2)}${ZIP}${')'.repeat(n / 2)})`,
              true,
            ],
            [
              'nested parens inside the wrapper, every one closed, no RANGE[]',
              (n: number) => `SEARCH[Location](${'('.repeat(n / 2)}x${')'.repeat(n / 2)})`,
              false,
            ],
            ['an unclosed wrapper', (n: number) => `SEARCH[Location](${'x '.repeat(n / 2)}`, false],
            [
              'wrapper names with no paren, each before a whitespace run',
              (n: number) => `${'SEARCH[Location]    '.repeat(n / 20)}x`,
              false,
            ],
            [
              'one wrapper name before a whitespace run',
              (n: number) => `SEARCH[Location]${' '.repeat(n)}x`,
              false,
            ],
            [
              'RANGE with no bracket, repeated inside the wrapper',
              (n: number) => `SEARCH[Location](${'RANGE '.repeat(n / 6)})`,
              false,
            ],
            [
              'closing parens past the wrapper',
              (n: number) => `SEARCH[Location](x${')'.repeat(n)} ${ZIP}`,
              false,
            ],
          ] as const)('%s', (_name, shape, expected) => {
            expectLinearGrowth((input) => {
              if (rangeInLocationScope(input) !== expected) throw new Error('unexpected reading');
            }, shape);
          });
        });
      });
    });
  });

  // Names AREA[] and `sort` resolve beyond the record pieces: the index-only
  // pieces `/studies/metadata?includeIndexedOnly=true` flags, and the areas
  // `/studies/search-areas` lists. Read only on a record-tier miss, one attempt
  // each, and any failure leaves the call as it was without them (#179).
  describe('index-only pieces and search areas (#179)', () => {
    const STUDIES = '/v2/studies';
    /** A response, or a function of the request's init that builds one. */
    type Answer = unknown;
    interface Routes {
      indexed?: Answer;
      metadata?: Answer;
      searchAreas?: Answer;
      /** `/stats/field/values`, answered from the request's URL; unmocked unless given. */
      stats?: (url: URL) => unknown;
      studies?: Answer;
    }

    /** Answer each endpoint by its path; anything else is an unmocked request. */
    const routes = ({
      metadata = jsonResponse(RECORD_METADATA),
      indexed = jsonResponse(INDEXED_METADATA),
      searchAreas = jsonResponse(SEARCH_AREAS),
      stats,
      studies = jsonResponse({ studies: [], totalCount: 7 }),
    }: Routes = {}) =>
      mockFetch.mockImplementation((url: string | URL, init?: RequestInit) => {
        const { pathname, searchParams } = new URL(String(url));
        if (pathname === '/v2/stats/field/values' && stats) {
          return Promise.resolve(stats(new URL(String(url))));
        }
        const answer =
          pathname === `${STUDIES}/metadata`
            ? searchParams.get('includeIndexedOnly') === 'true'
              ? indexed
              : metadata
            : pathname === `${STUDIES}/search-areas`
              ? searchAreas
              : pathname === STUDIES
                ? studies
                : undefined;
        if (answer === undefined) return Promise.reject(new Error('unmocked fetch'));
        return Promise.resolve(typeof answer === 'function' ? answer(init) : answer);
      });

    /** A request that never answers: it fails only when its own signal aborts. */
    const hang = (init?: RequestInit) =>
      new Promise((_resolve, reject) => {
        init?.signal?.addEventListener('abort', () => reject(init.signal?.reason));
      });

    /** Requests sent to each endpoint. */
    const requestCounts = () => {
      const counts = { metadata: 0, indexed: 0, searchAreas: 0, studies: 0 };
      for (const [url] of mockFetch.mock.calls) {
        const { pathname, searchParams } = new URL(String(url));
        if (pathname === `${STUDIES}/metadata`) {
          counts[searchParams.has('includeIndexedOnly') ? 'indexed' : 'metadata']++;
        } else if (pathname === `${STUDIES}/search-areas`) counts.searchAreas++;
        else if (pathname === STUDIES) counts.studies++;
      }
      return counts;
    };
    const studyRequests = () =>
      mockFetch.mock.calls
        .map(([url]) => new URL(String(url)))
        .filter((u) => u.pathname === STUDIES);

    const logCalls = (ctx: ReturnType<typeof createMockContext>) =>
      (ctx.log as unknown as { calls: Array<{ level: string; msg: string; data?: unknown }> })
        .calls;

    /** The error `call` rejects with. */
    const rejection = async (call: () => Promise<unknown>): Promise<McpError> => {
      try {
        await call();
      } catch (err) {
        return err as McpError;
      }
      throw new Error('expected a rejection');
    };

    let validating: ClinicalTrialsService;
    beforeEach(() => {
      validating = new ClinicalTrialsService(testConfig, {
        ...fastOptions,
        validateFieldsLocally: true,
        extendedReadTimeoutMs: 1,
      });
    });

    /** The AREA[] correction a tool handler runs, against this service. */
    const correct = (
      expressions: Record<string, string | undefined>,
      ctx: ReturnType<typeof createMockContext>,
    ) => normalizeAreaNames(expressions, () => validating.getAreaIndex(ctx), ctx.log);

    describe('AREA[] correction', () => {
      it('corrects a mis-cased index-only piece, its alt name, and a search area, reading each source once', async () => {
        routes();
        const ctx = createMockContext();
        const next = createMockContext();
        const [first, second] = await advanceUntilSettled(
          (async () => [
            await correct(
              {
                advancedFilter: 'AREA[numlocations]RANGE[100,MAX]',
                query: 'AREA[conditionsearch]diabetes',
                conditionQuery: 'AREA[number-of-locations]RANGE[100,MAX]',
                titleQuery:
                  'AREA[NumLocations]x AND AREA[ConditionSearch]y AND AREA[NUMBER-OF-LOCATIONS]z',
              },
              ctx,
            ),
            await correct({ advancedFilter: 'AREA[numconditions]RANGE[3,MAX]' }, next),
          ])(),
        );

        expect(first).toEqual({
          advancedFilter: 'AREA[NumLocations]RANGE[100,MAX]',
          query: 'AREA[ConditionSearch]diabetes',
          conditionQuery: 'AREA[NumLocations]RANGE[100,MAX]',
          titleQuery:
            'AREA[NumLocations]x AND AREA[ConditionSearch]y AND AREA[NUMBER-OF-LOCATIONS]z',
        });
        expect(second).toEqual({ advancedFilter: 'AREA[NumConditions]RANGE[3,MAX]' });
        expect(logCalls(ctx)).toContainEqual({
          level: 'notice',
          msg: 'AREA[] field names auto-corrected',
          data: {
            rewrites: [
              { param: 'advancedFilter', from: 'numlocations', to: 'NumLocations' },
              { param: 'query', from: 'conditionsearch', to: 'ConditionSearch' },
              { param: 'conditionQuery', from: 'number-of-locations', to: 'NumLocations' },
            ],
          },
        });
        // A success is kept: the second call reads neither source again.
        expect(requestCounts()).toEqual({ metadata: 1, indexed: 1, searchAreas: 1, studies: 0 });
      });

      it('requests neither new endpoint while every name resolves in the record tier', async () => {
        routes();
        const ctx = createMockContext();
        const out = await advanceUntilSettled(
          correct(
            {
              advancedFilter:
                'AREA[OverallStatus]RECRUITING AND AREA[overallstatus]COMPLETED AND AREA[Sponsor]x AND AREA[LeadSponsor]y',
            },
            ctx,
          ),
        );

        expect(out.advancedFilter).toBe(
          'AREA[OverallStatus]RECRUITING AND AREA[OverallStatus]COMPLETED AND AREA[LeadSponsorName]x AND AREA[LeadSponsor]y',
        );
        expect(requestCounts()).toEqual({ metadata: 1, indexed: 0, searchAreas: 0, studies: 0 });
      });

      it.each([
        ['NumLocation', ['NumLocations', 'LocationStatus', 'LocationCity']],
        ['NumberOfLocations', ['NumLocations', 'LocationStatus', 'LocationCity']],
        ['ConditionSearches', ['ConditionSearch', 'Condition']],
      ])(
        'leads the suggestions for %s with the extended name it nearly matches',
        async (name, near) => {
          routes({
            studies: textResponse(
              `Error parsing query in advanced filter: Unknown area name: \`${name}\``,
            ),
          });
          const err = await advanceUntilSettled(
            rejection(() =>
              validating.countStudies({ filterAdvanced: `AREA[${name}]x` }, createMockContext()),
            ),
          );

          expect(err.data).toEqual({
            reason: 'field_invalid',
            invalid: [name],
            suggestions: { [name]: near },
          });
          expect(err.message).toContain(
            `'${name}' — did you mean ${near.map((p) => `'${p}'`).join(', ')}?`,
          );
        },
      );
    });

    describe('sort', () => {
      it('sorts on a mis-cased index-only piece or alt name as its canonical spelling', async () => {
        routes();
        const ctx = createMockContext();
        await advanceUntilSettled(
          (async () => {
            await validating.searchStudies({ sort: 'numlocations:desc' }, ctx);
            await validating.searchStudies({ sort: 'number-of-locations:DESC,NCTId:asc' }, ctx);
          })(),
        );

        expect(studyRequests().map((u) => u.searchParams.get('sort'))).toEqual([
          'NumLocations:desc',
          'NumLocations:desc,NCTId:asc',
        ]);
        expect(logCalls(ctx)).toContainEqual({
          level: 'notice',
          msg: 'Sort field auto-corrected',
          data: { corrections: [{ from: 'numlocations:desc', to: 'NumLocations:desc' }] },
        });
      });

      it('sends an index-only piece, its alt name, and any search area exactly as written', async () => {
        routes();
        await advanceUntilSettled(
          (async () => {
            for (const sort of [
              'NumLocations:desc',
              'NUMBER-OF-LOCATIONS:desc',
              'ConditionSearch:asc',
              'conditionsearch:asc',
            ]) {
              await validating.searchStudies({ sort }, createMockContext());
            }
          })(),
        );

        expect(studyRequests().map((u) => u.searchParams.get('sort'))).toEqual([
          'NumLocations:desc',
          'NUMBER-OF-LOCATIONS:desc',
          'ConditionSearch:asc',
          'conditionsearch:asc',
        ]);
      });

      it('sends record fields and @relevance as before, reading neither new endpoint', async () => {
        routes();
        await advanceUntilSettled(
          (async () => {
            for (const sort of ['BriefTitle:asc', 'LastUpdatePostDate:desc', '@relevance']) {
              await validating.searchStudies({ sort }, createMockContext());
            }
          })(),
        );

        expect(studyRequests().map((u) => u.searchParams.get('sort'))).toEqual([
          'BriefTitle:asc',
          'LastUpdatePostDate:desc',
          '@relevance',
        ]);
        expect(requestCounts()).toEqual({ metadata: 1, indexed: 0, searchAreas: 0, studies: 3 });
      });

      it('suggests an index-only near miss first, and never a search area', async () => {
        routes({ studies: textResponse('Unknown sort field') });
        const [indexOnly, area] = await advanceUntilSettled(
          (async () => [
            await rejection(() =>
              validating.searchStudies({ sort: 'NumLocation:desc' }, createMockContext()),
            ),
            await rejection(() =>
              validating.searchStudies({ sort: 'ConditionSearches:asc' }, createMockContext()),
            ),
          ])(),
        );

        expect(indexOnly.data).toMatchObject({ reason: 'sort_invalid' });
        // Only pieces upstream sorts on are offered (#184): the STRUCT Location
        // and the text LocationStatus no longer follow, nor Condition (text[])
        // and ConditionsModule (STRUCT) for the search-area near miss.
        expect(indexOnly.message).toContain(
          "does not recognize the sort field name. 'NumLocation' — did you mean 'NumLocations'? Sort on a date",
        );
        expect(area.message).toContain(
          'does not recognize the sort field name. Sort on a date or numeric field',
        );
        expect(area.message).not.toContain('did you mean');
      });

      it('never suggests an index-only piece upstream refuses to sort on (#184)', async () => {
        // LocationCountryCode is index-only and `keyword`, which upstream answers
        // `Unsupported sort field type: keyword`, so a near miss of it is offered
        // nothing rather than a piece that fails in turn.
        routes({ studies: textResponse('Unknown sort field') });
        const err = await advanceUntilSettled(
          rejection(() =>
            validating.searchStudies({ sort: 'LocationCountryCod:asc' }, createMockContext()),
          ),
        );

        expect(err.data).toMatchObject({ reason: 'sort_invalid' });
        expect(requestCounts().indexed).toBe(1);
        expect(err.message).not.toContain('LocationCountryCode');
        expect(err.message).toContain(
          'does not recognize the sort field name. Sort on a date or numeric field',
        );
      });
    });

    describe('when a read fails', () => {
      const failures = [
        ['404', () => jsonResponse(null, 404)],
        ['403', () => textResponse('Forbidden', 403)],
        ['500', () => jsonResponse(null, 500)],
        ['a hang past the read timeout', () => hang],
        // The search route's parse-error shape, read as a plain 400 here: taken
        // for an AREA[] rejection, its suggestions would wait on this very read.
        [
          'a 400 in the search route’s parse-error shape',
          () => textResponse('Error parsing query in advanced filter: Unknown area name: `x`'),
        ],
      ] as const;
      const sources = ['indexed', 'searchAreas'] as const;

      it.each(
        sources.flatMap((source) =>
          failures.map(([label, answer]) => [source, label, answer] as const),
        ),
      )(
        'answers as without them when the %s read fails with %s, once per call',
        async (source, _label, answer) => {
          routes({
            [source]: answer(),
            studies: textResponse(
              'Error parsing query in advanced filter: Unknown area name: `numlocations`',
            ),
          });
          const ctx = createMockContext();
          const next = createMockContext();
          const { corrected, err, retried } = await advanceUntilSettled(
            (async () => {
              const corrected = await correct(
                {
                  advancedFilter:
                    'AREA[numlocations]RANGE[100,MAX] AND AREA[overallstatus]RECRUITING',
                },
                ctx,
              );
              const err = await rejection(() =>
                validating.countStudies({ filterAdvanced: corrected.advancedFilter }, ctx),
              );
              const before = requestCounts()[source];
              await correct({ advancedFilter: 'AREA[numlocations]x' }, next);
              return { corrected, err, retried: requestCounts()[source] - before };
            })(),
          );

          // The record tier still corrects; the index-only name goes out as written.
          expect(corrected.advancedFilter).toBe(
            'AREA[numlocations]RANGE[100,MAX] AND AREA[OverallStatus]RECRUITING',
          );
          // The rejection is the one 2.11.0 gave: nothing from the failed tier.
          expect(err.data).toEqual({ reason: 'field_invalid', invalid: ['numlocations'] });
          expect(logCalls(ctx)).toContainEqual(
            expect.objectContaining({
              level: 'warning',
              msg: 'Index-only piece and search-area lookup skipped — read failed',
            }),
          );
          // One attempt for the whole call, error path included; the next call reads afresh.
          expect(requestCounts()[source] - retried).toBe(1);
          expect(retried).toBe(1);
        },
      );

      it('still answers a search area and a record fix, and never reports a study, when search areas 404', async () => {
        routes({
          searchAreas: jsonResponse(null, 404),
          studies: textResponse(
            'Error parsing query in advanced filter: Unknown area name: `conditionsearch`',
          ),
        });
        const ctx = createMockContext();
        const { err, sent } = await advanceUntilSettled(
          (async () => {
            const sent = await correct(
              {
                advancedFilter: 'AREA[conditionsearch]diabetes',
                query: 'AREA[ConditionSearch]diabetes',
                conditionQuery: 'AREA[overallstatus]RECRUITING',
              },
              ctx,
            );
            return {
              sent,
              err: await rejection(() =>
                validating.countStudies({ filterAdvanced: sent.advancedFilter }, ctx),
              ),
            };
          })(),
        );

        expect(sent).toEqual({
          advancedFilter: 'AREA[conditionsearch]diabetes',
          query: 'AREA[ConditionSearch]diabetes',
          conditionQuery: 'AREA[OverallStatus]RECRUITING',
        });
        expect(err.data).toEqual({
          reason: 'field_invalid',
          invalid: ['conditionsearch'],
          suggestions: { conditionsearch: ['Condition'] },
        });
        const warning = logCalls(ctx).find((c) => c.level === 'warning');
        expect(JSON.stringify(warning?.data)).not.toMatch(/study/i);
      });

      it('still answers an index-only name and validates fields locally when the index-only read hangs', async () => {
        routes({ indexed: hang });
        const ctx = createMockContext();
        const { count, err } = await advanceUntilSettled(
          (async () => {
            const { advancedFilter } = await correct(
              { advancedFilter: 'AREA[NumLocations]RANGE[100,MAX]' },
              ctx,
            );
            const count = await validating.countStudies({ filterAdvanced: advancedFilter }, ctx);
            const err = await rejection(() =>
              validating.searchStudies({ fields: ['Sponsor'] }, createMockContext()),
            );
            return { count, err };
          })(),
        );

        expect(count).toBe(7);
        expect(studyRequests()[0]?.searchParams.get('filter.advanced')).toBe(
          '(AREA[NumLocations]RANGE[100,MAX]) AND (NOT AREA[EnrollmentCount]99999999)',
        );
        expect(err.data).toEqual({
          reason: 'field_invalid',
          invalid: ['Sponsor'],
          suggestions: {
            Sponsor: ['SponsorCollaboratorsModule', 'LeadSponsor', 'LeadSponsorName'],
          },
        });
        expect(studyRequests()).toHaveLength(1);
      });

      it('ends a hung read with its one attempt at the 5 s read timeout, not the request timeout', async () => {
        // The default read timeout, beside a request timeout and a call budget
        // that both lie past it, so only the read's own bound can end it at 5 s.
        const defaults = new ClinicalTrialsService(
          { ...testConfig, requestTimeoutMs: 120_000 },
          { ...fastOptions, validateFieldsLocally: true },
        );
        let read: { abortedAt?: number; startedAt: number } | undefined;
        routes({
          indexed: (init?: RequestInit) => {
            const started = { startedAt: Date.now() } as NonNullable<typeof read>;
            read = started;
            init?.signal?.addEventListener('abort', () => {
              started.abortedAt = Date.now();
            });
            return hang(init);
          },
        });
        const ctx = createMockContext();

        const area = await advanceUntilSettled(defaults.getAreaIndex(ctx));
        const extended = await advanceUntilSettled(area!.extended!());

        expect(extended).toBeUndefined();
        expect(read!.abortedAt! - read!.startedAt).toBe(5000);
        expect(requestCounts().indexed).toBe(1);
      });
    });

    describe('cancellation', () => {
      /**
       * Abort the caller's controller as `response`'s request is sent, then
       * answer as fetch would: rejecting when that request's own signal aborted
       * with it, so a read bound to the caller's signal fails here as it would
       * upstream.
       */
      const abortAs = (controller: AbortController, response: unknown) => (init?: RequestInit) => {
        controller.abort();
        return init?.signal?.aborted ? Promise.reject(init.signal.reason) : response;
      };

      it('rejects as cancelled when the caller aborts mid-load, and keeps the read for the next caller', async () => {
        const controller = new AbortController();
        routes({ indexed: abortAs(controller, jsonResponse(INDEXED_METADATA)) });
        const ctx = createMockContext({ signal: controller.signal });
        const { err, next } = await advanceUntilSettled(
          (async () => ({
            err: await rejection(() => correct({ advancedFilter: 'AREA[numlocations]x' }, ctx)),
            next: await correct({ advancedFilter: 'AREA[numlocations]x' }, createMockContext()),
          }))(),
        );

        expect(err.code).toBe(JsonRpcErrorCode.RequestCancelled);
        expect(err.message).toContain('cancelled by caller');
        expect(logCalls(ctx).filter((c) => c.level === 'warning')).toEqual([]);
        expect(next).toEqual({ advancedFilter: 'AREA[NumLocations]x' });
        expect(requestCounts()).toMatchObject({ indexed: 1, searchAreas: 1 });
      });

      it('lets a concurrent caller finish the load another caller abandoned', async () => {
        const controller = new AbortController();
        routes({ searchAreas: abortAs(controller, jsonResponse(SEARCH_AREAS)) });
        const leaving = createMockContext({ signal: controller.signal });
        const staying = createMockContext();
        const [left, stayed] = await advanceUntilSettled(
          Promise.allSettled([
            correct({ advancedFilter: 'AREA[conditionsearch]x' }, leaving),
            correct({ advancedFilter: 'AREA[conditionsearch]x' }, staying),
          ]),
        );

        expect(left.status).toBe('rejected');
        expect((left as PromiseRejectedResult).reason).toMatchObject({
          code: JsonRpcErrorCode.RequestCancelled,
        });
        expect(stayed).toEqual({
          status: 'fulfilled',
          value: { advancedFilter: 'AREA[ConditionSearch]x' },
        });
        expect(requestCounts()).toEqual({ metadata: 1, indexed: 1, searchAreas: 1, studies: 0 });
      });
    });

    // An index-only piece holds no record value, so `fields` cannot return it and
    // field search must not offer it — whether or not this call read the tier.
    describe('fields and field search', () => {
      /** The index-only pieces INDEXED_METADATA flags. */
      const INDEX_ONLY = [
        'LastUpdatePostYear',
        'LocationCountryCode',
        'NumLocations',
        'NumConditions',
      ];

      it('keeps index-only pieces out of fields validation and field search after the second tier loads', async () => {
        routes();
        const ctx = createMockContext();
        const { corrected, exact, folded, found } = await advanceUntilSettled(
          (async () => {
            // A record-tier miss reads the second tier for this call first.
            const corrected = await correct({ advancedFilter: 'AREA[numlocations]x' }, ctx);
            const exact = await rejection(() =>
              validating.searchStudies({ fields: ['NumLocations'] }, ctx),
            );
            const folded = await rejection(() =>
              validating.searchStudies({ fields: ['numlocations'] }, ctx),
            );
            const found = await validating.searchFieldDefinitions('LastUpdatePost', 50, ctx);
            return { corrected, exact, folded, found };
          })(),
        );

        expect(corrected).toEqual({ advancedFilter: 'AREA[NumLocations]x' });
        expect(requestCounts()).toEqual({ metadata: 1, indexed: 1, searchAreas: 1, studies: 0 });
        expect(exact.data).toMatchObject({ reason: 'field_invalid', invalid: ['NumLocations'] });
        // Not folded to the index-only piece, the way AREA[] and sort fold it.
        expect(folded.data).toMatchObject({ reason: 'field_invalid', invalid: ['numlocations'] });
        for (const err of [exact, folded]) {
          const suggested = Object.values(
            (err.data as { suggestions?: Record<string, string[]> }).suggestions ?? {},
          ).flat();
          expect(suggested.filter((piece) => INDEX_ONLY.includes(piece))).toEqual([]);
        }
        // The record piece the query names is found; its index-only sibling is not.
        const pieces = found.entries.map((e) => e.piece);
        expect(pieces).toContain('LastUpdatePostDate');
        expect(pieces.filter((piece) => INDEX_ONLY.includes(piece))).toEqual([]);
      });
    });

    // `/stats/field/values` counts every index-only piece and every alt name as
    // written, and refuses a mis-cased name and a search area (`Unknown piece
    // name`, live 2026-11-13). So value statistics look a record-tier miss up
    // among the index-only pieces before refusing it, and never read or suggest
    // a search area.
    describe('value statistics (#194)', () => {
      /** `tree` with `nodes` appended to the children of the node at dot path `path`. */
      const addAt = (tree: FieldNode[], path: string, nodes: FieldNode[]): FieldNode[] => {
        const [head, ...rest] = path.split('.');
        return tree.map((node) =>
          node.name !== head
            ? node
            : {
                ...node,
                children:
                  rest.length > 0
                    ? addAt(node.children ?? [], rest.join('.'), nodes)
                    : [...(node.children ?? []), ...nodes],
              },
        );
      };
      /** Live nodes (2026-11-13): Phase repeats itself; StudyFirstPostYear is index-only under no repeated node. */
      const designModule: FieldNode = {
        name: 'designModule',
        piece: 'DesignModule',
        sourceType: 'STRUCT',
        type: 'DesignModule',
        children: [
          {
            name: 'phases',
            piece: 'Phase',
            sourceType: 'TEXT',
            type: 'Phase[]',
            altPieceNames: ['PHASE'],
          },
        ],
      };
      const studyFirstPost = (indexed: boolean): FieldNode => ({
        name: 'studyFirstPostDateStruct',
        piece: 'StudyFirstPostDateStruct',
        sourceType: 'STRUCT',
        type: 'DateStruct',
        children: [
          {
            name: 'date',
            piece: 'StudyFirstPostDate',
            sourceType: 'DATE',
            type: 'NormalizedDate',
            altPieceNames: ['STUDY-FIRST-POSTED'],
          },
          ...(indexed
            ? [
                {
                  name: 'studyFirstPostYear',
                  piece: 'StudyFirstPostYear',
                  indexedOnly: true,
                  sourceType: 'FUNC MinYear(StudyFirstPostDate)',
                  type: 'short',
                },
              ]
            : []),
        ],
      });
      const withStatsPieces = (tree: FieldNode[], indexed: boolean) =>
        addAt(addAt(tree, 'protocolSection', [designModule]), 'protocolSection.statusModule', [
          studyFirstPost(indexed),
        ]);
      const STATS_RECORD = withStatsPieces(RECORD_METADATA, false);
      const STATS_INDEXED = withStatsPieces(INDEXED_METADATA, true);

      /** Live statistics (2026-11-13, top values cut), keyed by the piece upstream echoes. */
      const LIVE_STATS = new Map<string, Record<string, unknown>>([
        [
          'Phase',
          {
            type: 'ENUM',
            piece: 'Phase',
            field: 'protocolSection.designModule.phases',
            missingStudiesCount: 145000,
            uniqueValuesCount: 6,
            topValues: [{ value: 'NA', studiesCount: 241248 }],
          },
        ],
        [
          'NumLocations',
          {
            type: 'INTEGER',
            piece: 'NumLocations',
            field: 'protocolSection.contactsLocationsModule.numLocations',
            missingStudiesCount: 18653,
            min: 0,
            max: 3510,
            avg: 6.008053659788436,
          },
        ],
        [
          'StudyFirstPostYear',
          {
            type: 'INTEGER',
            piece: 'StudyFirstPostYear',
            field: 'protocolSection.statusModule.studyFirstPostDateStruct.studyFirstPostYear',
            missingStudiesCount: 0,
            min: 1999,
            max: 2026,
            avg: 2017.7153880547705,
          },
        ],
        [
          'LocationCountryCode',
          {
            type: 'STRING',
            piece: 'LocationCountryCode',
            field: 'protocolSection.contactsLocationsModule.locations.countryCode',
            missingStudiesCount: 61219,
            uniqueValuesCount: 226,
            topValues: [{ value: 'US', studiesCount: 197011 }],
            longest: { value: 'US', length: 2, nctId: 'NCT00587535' },
          },
        ],
        [
          'OverallStatus',
          {
            type: 'ENUM',
            piece: 'OverallStatus',
            field: 'protocolSection.statusModule.overallStatus',
            missingStudiesCount: 0,
            uniqueValuesCount: 14,
            topValues: [{ value: 'COMPLETED', studiesCount: 334851 }],
          },
        ],
        [
          'CollaboratorName',
          {
            type: 'STRING',
            piece: 'CollaboratorName',
            field: 'protocolSection.sponsorCollaboratorsModule.collaborators.name',
            missingStudiesCount: 418974,
            uniqueValuesCount: 64367,
            topValues: [{ value: 'National Cancer Institute (NCI)', studiesCount: 10890 }],
          },
        ],
      ]);
      /** Alt names upstream resolves as written, each to the piece it echoes (live 2026-11-13). */
      const ALT_PIECE = new Map([
        ['NUMBER-OF-LOCATIONS', 'NumLocations'],
        ['OVERALL-STATUS', 'OverallStatus'],
        ['COLLABORATOR', 'CollaboratorName'],
      ]);
      /** `/stats/field/values` as upstream answers: each name resolved as written, or a 404 naming the first that is not. */
      const upstream = (url: URL) => {
        const names = url.searchParams.get('fields')?.split('|') ?? [];
        const unknown = names.find((name) => !LIVE_STATS.has(ALT_PIECE.get(name) ?? name));
        return unknown === undefined
          ? jsonResponse(
              names.map((name) => structuredClone(LIVE_STATS.get(ALT_PIECE.get(name) ?? name))),
            )
          : textResponse(`Unknown piece name of field path: ${unknown}`, 404);
      };
      /** The live statistic for `piece`, flagged multiValued when `multiValued`. */
      const liveStat = (piece: string, multiValued?: true) => ({
        ...LIVE_STATS.get(piece),
        ...(multiValued ? { multiValued } : {}),
      });
      const statsRoutes = (overrides: Routes = {}) =>
        routes({
          metadata: jsonResponse(STATS_RECORD),
          indexed: jsonResponse(STATS_INDEXED),
          stats: upstream,
          ...overrides,
        });
      /** The `fields` each statistics request sent. */
      const sentFields = () =>
        mockFetch.mock.calls
          .map(([url]) => new URL(String(url)))
          .filter((u) => u.pathname === '/v2/stats/field/values')
          .map((u) => u.searchParams.get('fields'));
      const suggestionsOf = (err: McpError) =>
        (err.data as { suggestions?: Record<string, string[]> }).suggestions ?? {};
      const SEARCH_AREA_NAMES = SEARCH_AREAS.flatMap(({ areas }) => areas.map((a) => a.name));
      const values = (
        fields: string[],
        ctx = createMockContext(),
        service: ClinicalTrialsService = validating,
      ) => advanceUntilSettled(service.getFieldValues(fields, ctx));

      it.each<[string[], Record<string, unknown>[]]>([
        [['NumLocations'], [liveStat('NumLocations')]],
        [
          ['StudyFirstPostYear', 'LocationCountryCode'],
          [liveStat('StudyFirstPostYear'), liveStat('LocationCountryCode', true)],
        ],
        [
          ['Phase', 'NumLocations'],
          [liveStat('Phase', true), liveStat('NumLocations')],
        ],
      ])(
        'answers %j with upstream’s statistics, every piece’s multiValued settled',
        async (fields, stats) => {
          statsRoutes();

          const result = await values(fields);

          expect(sentFields()).toEqual([fields.join('|')]);
          expect(result).toEqual({ stats });
          expect(requestCounts()).toMatchObject({ indexed: 1, searchAreas: 0 });
        },
      );

      it.each([
        ['numlocations', 'NumLocations'],
        ['number-of-locations', 'NumLocations'],
        ['NUMBER-OF-LOCATIONS', 'NUMBER-OF-LOCATIONS'],
        [' NumLocations\t', 'NumLocations'],
      ])('sends %j as %j, and upstream answers it', async (name, sent) => {
        statsRoutes();
        const ctx = createMockContext();

        const result = await values([name], ctx);

        expect(sentFields()).toEqual([sent]);
        expect(result).toEqual({ stats: [liveStat('NumLocations')] });
        expect(
          logCalls(ctx)
            .filter((c) => c.msg === 'Field names auto-corrected')
            .map((c) => c.data),
        ).toEqual(sent === name ? [] : [{ corrections: [{ from: name, to: sent }] }]);
      });

      it('settles multiValued whether upstream echoes the piece or the alt name sent', async () => {
        statsRoutes({
          stats: (url) =>
            jsonResponse(
              (url.searchParams.get('fields') ?? '')
                .split('|')
                .map((name) => ({ field: 'echoed', piece: name, type: 'STRING' })),
            ),
        });

        const result = await values(['CONDITIONS', 'NUMBER-OF-LOCATIONS']);

        expect(result).toEqual({
          stats: [
            { field: 'echoed', piece: 'CONDITIONS', type: 'STRING', multiValued: true },
            { field: 'echoed', piece: 'NUMBER-OF-LOCATIONS', type: 'STRING' },
          ],
        });
      });

      it('flags an index-only piece whose own type repeats, as it flags a record piece', async () => {
        statsRoutes({
          indexed: jsonResponse(
            addAt(STATS_INDEXED, 'protocolSection.conditionsModule', [
              {
                name: 'conditionCodes',
                piece: 'ConditionCode',
                indexedOnly: true,
                type: 'keyword[]',
              },
            ]),
          ),
          stats: (url) =>
            jsonResponse(
              (url.searchParams.get('fields') ?? '')
                .split('|')
                .map((name) => ({ field: 'counted', piece: name, type: 'STRING' })),
            ),
        });

        const result = await values(['ConditionCode', 'NumLocations']);

        expect(result).toEqual({
          stats: [
            { field: 'counted', piece: 'ConditionCode', type: 'STRING', multiValued: true },
            { field: 'counted', piece: 'NumLocations', type: 'STRING' },
          ],
        });
      });

      it('refuses a near miss of an index-only piece, suggesting the piece first, before any request', async () => {
        statsRoutes();

        const err = await rejection(() => values(['NumLocation']));

        expect(err.code).toBe(JsonRpcErrorCode.ValidationError);
        expect(err.data).toMatchObject({ reason: 'field_invalid', invalid: ['NumLocation'] });
        expect(suggestionsOf(err).NumLocation?.[0]).toBe('NumLocations');
        expect(err.message).toContain("'NumLocation' — did you mean 'NumLocations'");
        expect(sentFields()).toEqual([]);
      });

      it.each([['ConditionSearch'], ['conditionsearch'], ['ConditionSearches']])(
        'refuses the search-area name %j, never reading or suggesting a search area',
        async (name) => {
          statsRoutes();

          const err = await rejection(() => values([name]));

          expect(err.data).toMatchObject({ reason: 'field_invalid', invalid: [name] });
          const suggested = Object.values(suggestionsOf(err)).flat();
          expect(suggested.filter((piece) => SEARCH_AREA_NAMES.includes(piece))).toEqual([]);
          expect(requestCounts().searchAreas).toBe(0);
          expect(sentFields()).toEqual([]);
        },
      );

      it.each([['OverallStatus'], ['overallstatus']])(
        'reads no index-only piece for %j, which the record pieces resolve',
        async (name) => {
          statsRoutes();

          await values([name]);

          expect(sentFields()).toEqual(['OverallStatus']);
          expect(requestCounts()).toMatchObject({ metadata: 1, indexed: 0, searchAreas: 0 });
        },
      );

      // Fold-in: upstream counts a record alt name as written, too.
      it.each<[string, string, Record<string, unknown>]>([
        ['OVERALL-STATUS', 'OVERALL-STATUS', liveStat('OverallStatus')],
        ['overall-status', 'OverallStatus', liveStat('OverallStatus')],
        // Its lowered form names the group Collaborator; as written it is CollaboratorName's.
        ['COLLABORATOR', 'COLLABORATOR', liveStat('CollaboratorName', true)],
      ])(
        'sends the record alt name %j as %j, read from the record pieces alone',
        async (name, sent, stat) => {
          statsRoutes();

          const result = await values([name]);

          expect(sentFields()).toEqual([sent]);
          expect(result).toEqual({ stats: [stat] });
          expect(requestCounts().indexed).toBe(0);
        },
      );

      it('still refuses a lowered name that folds to a group, as that group (#191)', async () => {
        statsRoutes();

        const err = await rejection(() => values(['collaborator']));

        expect(err.data).toEqual({
          reason: 'field_invalid',
          invalid: ['Collaborator'],
          suggestions: { Collaborator: ['CollaboratorName', 'CollaboratorClass'] },
        });
        expect(sentFields()).toEqual([]);
      });

      describe('when the index-only read fails', () => {
        /** The production 5 s bound, beside a request timeout past it, so only that bound ends a hang. */
        const production = () =>
          new ClinicalTrialsService(
            { ...testConfig, requestTimeoutMs: 120_000 },
            { ...fastOptions, validateFieldsLocally: true },
          );
        // The metadata read starts at 0 and the index-only read a pacer gap later;
        // the statistics go out a gap after it fails, or as its 5 s bound ends it.
        const failures = [
          ['404', () => jsonResponse(null, 404), 2000],
          ['503', () => jsonResponse(null, 503), 2000],
          ['a hang', () => hang, 6000],
        ] as const;

        it.each(failures)(
          'sends NumLocations as written when the read answers %s, its multiValued undetermined',
          async (_label, answer, at) => {
            const sentAt: number[] = [];
            statsRoutes({
              indexed: answer(),
              stats: (url) => {
                sentAt.push(Date.now());
                return upstream(url);
              },
            });
            const ctx = createMockContext();
            const startedAt = Date.now();

            const result = await values(['NumLocations'], ctx, production());

            expect(sentAt.map((t) => t - startedAt)).toEqual([at]);
            expect(result).toEqual({
              stats: [liveStat('NumLocations')],
              multiValuedUndetermined: ['NumLocations'],
            });
            expect(requestCounts()).toMatchObject({ indexed: 1, searchAreas: 0 });
            expect(logCalls(ctx)).toContainEqual(
              expect.objectContaining({
                level: 'warning',
                msg: 'Index-only piece lookup skipped — read failed',
              }),
            );
          },
        );

        it.each(failures)(
          'sends Bogus when the read answers %s, and upstream’s 404 refuses it field_invalid',
          async (_label, answer) => {
            statsRoutes({ indexed: answer() });

            const err = await rejection(() => values(['Bogus'], createMockContext(), production()));

            expect(sentFields()).toEqual(['Bogus']);
            expect(err.code).toBe(JsonRpcErrorCode.ValidationError);
            expect(err.message).toMatch(
              /^Invalid field name: 'Bogus'\. Use PascalCase piece names/,
            );
            expect(err.data).toEqual({ reason: 'field_invalid' });
          },
        );

        it('still refuses a group locally beside a name it could not check', async () => {
          statsRoutes({ indexed: jsonResponse(null, 503) });

          const err = await rejection(() => values(['LeadSponsor', 'NumLocations']));

          expect(err.data).toEqual({
            reason: 'field_invalid',
            invalid: ['LeadSponsor'],
            suggestions: { LeadSponsor: ['LeadSponsorName', 'LeadSponsorClass'] },
          });
          expect(sentFields()).toEqual([]);
        });

        it('reads it once per call, for every name the call checks, and afresh on the next call', async () => {
          statsRoutes({ indexed: jsonResponse(null, 503) });
          const result = await values(['numlocations', 'NumLocations']).catch((e: unknown) => e);
          const once = requestCounts().indexed;
          statsRoutes();
          const next = await values(['NumLocations']);

          // Unchecked, the mis-cased name went out as written and upstream refused it.
          expect(result).toMatchObject({ data: { reason: 'field_invalid' } });
          expect(sentFields()).toEqual(['numlocations|NumLocations', 'NumLocations']);
          expect(once).toBe(1);
          expect(requestCounts().indexed).toBe(2);
          expect(next).toEqual({ stats: [liveStat('NumLocations')] });
        });

        it('treats a tree that flags no index-only piece as a failed read, kept for no later call', async () => {
          // The default tree in place of the includeIndexedOnly one: a non-empty array, so it parses.
          statsRoutes({ indexed: () => jsonResponse(STATS_RECORD) });
          const first = await values(['NumLocations']);
          const second = await values(['NumLocations']);

          expect(first).toEqual({
            stats: [liveStat('NumLocations')],
            multiValuedUndetermined: ['NumLocations'],
          });
          expect(second).toEqual(first);
          expect(sentFields()).toEqual(['NumLocations', 'NumLocations']);
          expect(requestCounts().indexed).toBe(2);
        });

        it('ends as RequestCancelled when the caller aborts during the read, logging no warning', async () => {
          const controller = new AbortController();
          statsRoutes({
            indexed: (init?: RequestInit) => {
              controller.abort();
              return hang(init);
            },
          });
          const ctx = createMockContext({ signal: controller.signal });

          const err = await rejection(() => values(['NumLocations'], ctx));

          expect(err.code).toBe(JsonRpcErrorCode.RequestCancelled);
          expect(logCalls(ctx).filter((c) => c.level === 'warning')).toEqual([]);
          expect(sentFields()).toEqual([]);
        });
      });
    });

    describe('rejections outside the single-study route', () => {
      it('reports a metadata 404 as a missing endpoint, never study_not_found', async () => {
        mockFetch.mockResolvedValue(textResponse('No such endpoint', 404));
        const err = await rejection(() => service.getMetadata(false, createMockContext()));

        expect(err.code).toBe(JsonRpcErrorCode.NotFound);
        expect(err.message).toBe('No such endpoint');
        expect((err.data as Record<string, unknown> | undefined)?.reason).toBeUndefined();
      });

      it('reports a metadata 400 "incorrect format" as the upstream body, never study_not_found', async () => {
        const body = 'Parameter `includeIndexedOnly` has incorrect format';
        mockFetch.mockResolvedValue(textResponse(body, 400));
        const err = await rejection(() => service.getMetadata(true, createMockContext()));

        expect(err.code).toBe(JsonRpcErrorCode.ValidationError);
        expect(err.message).toContain(body);
        expect((err.data as Record<string, unknown> | undefined)?.reason).toBeUndefined();
      });

      it('still reports a 404 for an NCT ID as study_not_found', async () => {
        mockFetch.mockResolvedValue(jsonResponse(null, 404));
        const err = await rejection(() => service.getStudy('NCT12345678', createMockContext()));

        expect(err.message).toBe('Study NCT12345678 not found');
        expect(err.data).toEqual({ reason: 'study_not_found' });
      });
    });
  });

  describe('searchFieldDefinitions', () => {
    const sampleMetadata: FieldNode[] = [
      {
        name: 'protocolSection',
        children: [
          {
            name: 'designModule',
            children: [
              {
                name: 'enrollmentInfo',
                piece: 'EnrollmentCount',
                type: 'INTEGER',
                description: 'Number of participants enrolled.',
              },
            ],
          },
          {
            name: 'sponsorCollaboratorsModule',
            children: [
              { name: 'leadSponsor', piece: 'LeadSponsorName', type: 'STRING' },
              { name: 'collaborators', piece: 'CollaboratorName', type: 'STRING' },
            ],
          },
        ],
      },
    ];

    let validatingService: ClinicalTrialsService;
    beforeEach(() => {
      validatingService = new ClinicalTrialsService(testConfig, {
        ...fastOptions,
        validateFieldsLocally: true,
      });
      mockFetch.mockResolvedValue(jsonResponse(sampleMetadata));
    });

    it('returns ranked matches for a keyword search', async () => {
      const ctx = createMockContext();
      const { entries: results } = await validatingService.searchFieldDefinitions(
        'enrollment',
        5,
        ctx,
      );
      expect(results.length).toBeGreaterThan(0);
      expect(results[0]!.piece).toBe('EnrollmentCount');
    });

    it('finds multiple matches sorted by relevance', async () => {
      const ctx = createMockContext();
      const { entries: results } = await validatingService.searchFieldDefinitions(
        'sponsor',
        5,
        ctx,
      );
      const pieces = results.map((r) => r.piece);
      expect(pieces).toContain('LeadSponsorName');
      expect(pieces).toContain('CollaboratorName');
    });

    it('respects the limit and reports the pre-cap total (#77)', async () => {
      const ctx = createMockContext();
      const { entries: results, total } = await validatingService.searchFieldDefinitions(
        'sponsor',
        1,
        ctx,
      );
      expect(results).toHaveLength(1);
      expect(total).toBe(2);
    });

    it('returns empty entries and zero total when nothing matches', async () => {
      const ctx = createMockContext();
      const { entries: results, total } = await validatingService.searchFieldDefinitions(
        'zzznomatchzzz',
        5,
        ctx,
      );
      expect(results).toEqual([]);
      expect(total).toBe(0);
    });

    it('reads the index on the full retry ladder once the bounded read fails, and keeps it (#192)', async () => {
      // The bounded read takes one 503; the search's own ladder takes two more
      // and the index. Its answer is the index, so it never ends on one attempt.
      const starts = answerInTurn(
        jsonResponse(null, 503),
        jsonResponse(null, 503),
        jsonResponse(null, 503),
        jsonResponse(sampleMetadata),
      );

      const found = await advanceUntilSettled(
        validatingService.searchFieldDefinitions('enrollment', 5, createMockContext()),
      );
      expect(found.entries[0]!.piece).toBe('EnrollmentCount');
      expect(starts).toHaveLength(4);

      await advanceUntilSettled(
        validatingService.searchFieldDefinitions('sponsor', 5, createMockContext()),
      );
      expect(starts).toHaveLength(4);
    });

    it.each([
      ['an empty list', []],
      ['a tree with no field pieces', [{ name: 'protocolSection', children: [] }]],
    ])(
      'refuses metadata holding %s as upstream_unavailable, never an empty answer (#196)',
      async (_label, tree) => {
        mockFetch.mockResolvedValue(jsonResponse(tree));

        const err = await advanceUntilSettled(
          validatingService.searchFieldDefinitions('status', 5, createMockContext()),
        ).catch((e: unknown) => e);

        expect(err).toBeInstanceOf(McpError);
        expect(err).toMatchObject({
          code: JsonRpcErrorCode.ServiceUnavailable,
          data: { reason: 'upstream_unavailable', path: '/studies/metadata' },
        });
      },
    );
  });

  // The tool reads a page's cap from this classification: 10 studies for
  // `results` (#198), 75 for `protocol` (#199), 200 for `group`, and the
  // server's own for `other` (#252).
  describe('projection classes (#198, #199, #252)', () => {
    /**
     * A slice of the live field tree (2026-11-13; the annotation and document
     * sections and ExpandedAccessInfo 2026-11-21; the sites, the planned outcomes,
     * the arms, the references, and the nested results groups 2026-12-22), node fields verbatim.
     */
    const RESULTS_METADATA: FieldNode[] = [
      {
        name: 'protocolSection',
        piece: 'ProtocolSection',
        sourceType: 'STRUCT',
        type: 'ProtocolSection',
        children: [
          {
            name: 'identificationModule',
            piece: 'IdentificationModule',
            sourceType: 'STRUCT',
            type: 'IdentificationModule',
            children: [{ name: 'nctId', piece: 'NCTId', sourceType: 'TEXT', type: 'nct' }],
          },
          {
            name: 'statusModule',
            piece: 'StatusModule',
            sourceType: 'STRUCT',
            type: 'StatusModule',
            children: [
              { name: 'overallStatus', piece: 'OverallStatus', sourceType: 'TEXT', type: 'Status' },
              {
                name: 'expandedAccessInfo',
                piece: 'ExpandedAccessInfo',
                sourceType: 'STRUCT',
                type: 'ExpandedAccessInfo',
                children: [
                  {
                    name: 'hasExpandedAccess',
                    piece: 'HasExpandedAccess',
                    sourceType: 'TEXT',
                    type: 'boolean',
                  },
                ],
              },
            ],
          },
          {
            name: 'conditionsModule',
            piece: 'ConditionsModule',
            sourceType: 'STRUCT',
            type: 'ConditionsModule',
            children: [
              { name: 'conditions', piece: 'Condition', sourceType: 'TEXT', type: 'text[]' },
            ],
          },
          {
            name: 'outcomesModule',
            piece: 'OutcomesModule',
            sourceType: 'STRUCT',
            type: 'OutcomesModule',
            children: [
              {
                name: 'primaryOutcomes',
                piece: 'PrimaryOutcome',
                sourceType: 'STRUCT',
                type: 'Outcome[]',
                children: [
                  {
                    name: 'measure',
                    piece: 'PrimaryOutcomeMeasure',
                    sourceType: 'TEXT',
                    type: 'text',
                  },
                ],
              },
              {
                name: 'secondaryOutcomes',
                piece: 'SecondaryOutcome',
                sourceType: 'STRUCT',
                type: 'Outcome[]',
                children: [
                  {
                    name: 'timeFrame',
                    piece: 'SecondaryOutcomeTimeFrame',
                    sourceType: 'TEXT',
                    type: 'text',
                  },
                ],
              },
              {
                name: 'otherOutcomes',
                piece: 'OtherOutcome',
                sourceType: 'STRUCT',
                type: 'Outcome[]',
                children: [
                  {
                    name: 'description',
                    piece: 'OtherOutcomeDescription',
                    sourceType: 'MARKUP',
                    type: 'markup',
                  },
                ],
              },
            ],
          },
          {
            name: 'armsInterventionsModule',
            piece: 'ArmsInterventionsModule',
            sourceType: 'STRUCT',
            type: 'ArmsInterventionsModule',
            children: [
              {
                name: 'armGroups',
                piece: 'ArmGroup',
                sourceType: 'STRUCT',
                type: 'ArmGroup[]',
                children: [
                  { name: 'label', piece: 'ArmGroupLabel', sourceType: 'TEXT', type: 'text' },
                ],
              },
              {
                name: 'interventions',
                piece: 'Intervention',
                sourceType: 'STRUCT',
                type: 'Intervention[]',
                children: [
                  { name: 'name', piece: 'InterventionName', sourceType: 'TEXT', type: 'text' },
                ],
              },
            ],
          },
          {
            name: 'referencesModule',
            piece: 'ReferencesModule',
            sourceType: 'STRUCT',
            type: 'ReferencesModule',
            children: [
              {
                name: 'references',
                piece: 'Reference',
                sourceType: 'STRUCT',
                type: 'Reference[]',
                children: [
                  { name: 'pmid', piece: 'ReferencePMID', sourceType: 'TEXT', type: 'text' },
                ],
              },
            ],
          },
          {
            name: 'contactsLocationsModule',
            piece: 'ContactsLocationsModule',
            sourceType: 'STRUCT',
            type: 'ContactsLocationsModule',
            children: [
              {
                name: 'centralContacts',
                piece: 'CentralContact',
                sourceType: 'STRUCT',
                type: 'Contact[]',
                children: [
                  { name: 'name', piece: 'CentralContactName', sourceType: 'TEXT', type: 'text' },
                ],
              },
              {
                name: 'locations',
                piece: 'Location',
                sourceType: 'STRUCT',
                type: 'Location[]',
                children: [
                  { name: 'city', piece: 'LocationCity', sourceType: 'TEXT', type: 'GeoName' },
                  {
                    name: 'contacts',
                    piece: 'LocationContact',
                    sourceType: 'STRUCT',
                    type: 'Contact[]',
                    children: [
                      {
                        name: 'name',
                        piece: 'LocationContactName',
                        sourceType: 'TEXT',
                        type: 'text',
                      },
                    ],
                  },
                  {
                    name: 'geoPoint',
                    piece: 'LocationGeoPoint',
                    sourceType: 'FUNC GeoPoint(LocationCity, LocationState, LocationCountry)',
                    type: 'GeoPoint',
                  },
                ],
              },
            ],
          },
        ],
      },
      {
        name: 'resultsSection',
        piece: 'ResultsSection',
        sourceType: 'STRUCT',
        type: 'ResultsSection',
        children: [
          {
            name: 'outcomeMeasuresModule',
            piece: 'OutcomeMeasuresModule',
            sourceType: 'STRUCT',
            type: 'OutcomeMeasuresModule',
            children: [
              {
                name: 'outcomeMeasures',
                piece: 'OutcomeMeasure',
                sourceType: 'STRUCT',
                type: 'OutcomeMeasure[]',
                children: [
                  { name: 'title', piece: 'OutcomeMeasureTitle', sourceType: 'TEXT', type: 'text' },
                  {
                    name: 'classes',
                    piece: 'OutcomeClass',
                    sourceType: 'STRUCT',
                    type: 'MeasureClass[]',
                    children: [
                      {
                        name: 'title',
                        piece: 'OutcomeClassTitle',
                        sourceType: 'TEXT',
                        type: 'text',
                      },
                      {
                        name: 'categories',
                        piece: 'OutcomeCategory',
                        sourceType: 'STRUCT',
                        type: 'MeasureCategory[]',
                        children: [
                          {
                            name: 'title',
                            piece: 'OutcomeCategoryTitle',
                            sourceType: 'TEXT',
                            type: 'text',
                          },
                          {
                            name: 'measurements',
                            piece: 'OutcomeMeasurement',
                            sourceType: 'STRUCT',
                            type: 'Measurement[]',
                            children: [
                              {
                                name: 'value',
                                piece: 'OutcomeMeasurementValue',
                                sourceType: 'TEXT',
                                type: 'text',
                              },
                            ],
                          },
                        ],
                      },
                    ],
                  },
                  {
                    name: 'analyses',
                    piece: 'OutcomeAnalysis',
                    sourceType: 'STRUCT',
                    type: 'MeasureAnalysis[]',
                    children: [
                      {
                        name: 'groupIds',
                        piece: 'OutcomeAnalysisGroupId',
                        sourceType: 'TEXT',
                        type: 'text[]',
                      },
                    ],
                  },
                ],
              },
            ],
          },
          {
            name: 'adverseEventsModule',
            piece: 'AdverseEventsModule',
            sourceType: 'STRUCT',
            type: 'AdverseEventsModule',
            children: [
              { name: 'timeFrame', piece: 'EventsTimeFrame', sourceType: 'TEXT', type: 'text' },
              {
                name: 'seriousEvents',
                piece: 'SeriousEvent',
                sourceType: 'STRUCT',
                type: 'AdverseEvent[]',
                children: [
                  { name: 'term', piece: 'SeriousEventTerm', sourceType: 'TEXT', type: 'text' },
                  {
                    name: 'stats',
                    piece: 'SeriousEventStats',
                    sourceType: 'STRUCT',
                    type: 'EventStats[]',
                    children: [
                      {
                        name: 'numAffected',
                        piece: 'SeriousEventStatsNumAffected',
                        sourceType: 'TEXT',
                        type: 'integer',
                      },
                    ],
                  },
                ],
              },
            ],
          },
        ],
      },
      {
        name: 'annotationSection',
        piece: 'AnnotationSection',
        sourceType: 'STRUCT',
        type: 'AnnotationSection',
        children: [
          {
            name: 'annotationModule',
            piece: 'AnnotationModule',
            sourceType: 'STRUCT',
            type: 'AnnotationModule',
          },
        ],
      },
      {
        name: 'documentSection',
        piece: 'DocumentSection',
        sourceType: 'STRUCT',
        type: 'DocumentSection',
        children: [
          {
            name: 'largeDocumentModule',
            piece: 'LargeDocumentModule',
            sourceType: 'STRUCT',
            type: 'LargeDocumentModule',
          },
        ],
      },
      {
        name: 'derivedSection',
        piece: 'DerivedSection',
        sourceType: 'STRUCT',
        type: 'DerivedSection',
      },
    ];

    let validating: ClinicalTrialsService;
    beforeEach(() => {
      validating = new ClinicalTrialsService(testConfig, {
        ...fastOptions,
        validateFieldsLocally: true,
      });
    });

    const requestsTo = (pathname: string) =>
      mockFetch.mock.calls.filter(([url]) => new URL(url as string).pathname === pathname).length;

    /** Answer /studies/metadata with `metadata`, and /studies with an empty page. */
    const serving = (metadata: unknown) =>
      mockFetch.mockImplementation((url: string) =>
        Promise.resolve(
          new URL(url).pathname === '/v2/studies/metadata'
            ? metadata
            : jsonResponse({ studies: [], totalCount: 0 }),
        ),
      );

    it.each([
      ['the results section', ['ResultsSection'], 'results'],
      [
        'a module under results, beside a protocol leaf',
        ['NCTId', 'OutcomeMeasuresModule'],
        'results',
      ],
      ['a group inside a results module', ['OutcomeMeasure'], 'results'],
      ['another results module', ['AdverseEventsModule'], 'results'],
      ['the results section off by case', ['resultssection'], 'results'],
      // A module's piece and path differ past case, so only the piece fold reaches it.
      ['a results module off by case', ['adverseeventsmodule'], 'results'],
      ['a group inside a results module off by case', ['outcomemeasure'], 'results'],
      ['the results section with surrounding whitespace', ['  ResultsSection '], 'results'],
      [
        'a results module by its metadata path',
        ['resultsSection.outcomeMeasuresModule'],
        'results',
      ],
      [
        'a results module by its path off by case',
        ['RESULTSSECTION.ADVERSEEVENTSMODULE'],
        'results',
      ],
      // A results leaf under two repeated groups or more; one under a single
      // group, or none, occurs once per measure, event, or study.
      ['a results leaf two repeated groups down', ['OutcomeClassTitle'], 'results'],
      ['a results leaf three repeated groups down', ['OutcomeCategoryTitle'], 'results'],
      [
        'a results leaf four repeated groups down, beside a protocol leaf',
        ['NCTId', 'OutcomeMeasurementValue'],
        'results',
      ],
      ['an event count', ['SeriousEventStatsNumAffected'], 'results'],
      ['a results leaf that is a list, two groups down', ['OutcomeAnalysisGroupId'], 'results'],
      ['a nested results leaf off by case', ['outcomemeasurementvalue'], 'results'],
      [
        'a nested results leaf by its metadata path off by case, padded',
        [
          ' ResultsSection.OutcomeMeasuresModule.OutcomeMeasures.Classes.Categories.Measurements.Value ',
        ],
        'results',
      ],
      [
        'a nested results leaf beside a name of every other class',
        ['NCTId', 'LocationCity', 'StatusModule', 'ProtocolSection', 'OutcomeClassTitle'],
        'results',
      ],
      ['a leaf once per outcome measure', ['NCTId', 'OutcomeMeasureTitle'], 'group'],
      ['a leaf once per outcome measure off by case', ['outcomemeasuretitle'], 'group'],
      ['a leaf once per adverse event', ['SeriousEventTerm'], 'group'],
      ['a results leaf outside every repeated group', ['EventsTimeFrame'], 'group'],
      ['a study-site leaf', ['NCTId', 'LocationCity'], 'group'],
      ['a study-site leaf off by case', ['locationcity'], 'group'],
      [
        'a study-site leaf by its metadata path',
        ['protocolSection.contactsLocationsModule.locations.city'],
        'group',
      ],
      ['a site contact leaf, two repeated groups down', ['LocationContactName'], 'group'],
      ['the site coordinates', ['LocationGeoPoint'], 'group'],
      ['a planned primary outcome leaf', ['NCTId', 'PrimaryOutcomeMeasure'], 'group'],
      ['a planned secondary outcome leaf', ['SecondaryOutcomeTimeFrame'], 'group'],
      ['a planned other outcome leaf', ['OtherOutcomeDescription'], 'group'],
      ['a reference leaf', ['NCTId', 'ReferencePMID'], 'group'],
      ['the arm and intervention leaves', ['InterventionName', 'ArmGroupLabel'], 'other'],
      ['the sites', ['Location'], 'group'],
      [
        'the protocol section beside a study-site leaf',
        ['LocationCity', 'ProtocolSection'],
        'protocol',
      ],
      ['the protocol section', ['ProtocolSection'], 'protocol'],
      ['the protocol section off by case', ['protocolsection'], 'protocol'],
      ['the protocol section in capitals', ['PROTOCOLSECTION'], 'protocol'],
      ['the protocol section by its metadata path', ['protocolSection'], 'protocol'],
      ['the protocol section with surrounding whitespace', [' ProtocolSection  '], 'protocol'],
      ['the protocol section beside a protocol leaf', ['NCTId', 'ProtocolSection'], 'protocol'],
      ['the protocol and derived sections', ['ProtocolSection', 'DerivedSection'], 'protocol'],
      [
        'the four non-results sections',
        ['ProtocolSection', 'DerivedSection', 'AnnotationSection', 'DocumentSection'],
        'protocol',
      ],
      // The lowest cap wins: results over protocol, whichever comes first.
      ['the protocol and results sections', ['ProtocolSection', 'ResultsSection'], 'results'],
      [
        'a results module by its path before the protocol section off by case',
        ['resultsSection.adverseEventsModule', 'protocolsection'],
        'results',
      ],
      ['a protocol module', ['StatusModule'], 'group'],
      ['a protocol module by its metadata path', ['protocolSection.statusModule'], 'group'],
      ['a group inside a protocol module', ['ExpandedAccessInfo'], 'group'],
      ['a protocol leaf beside a module', ['NCTId', 'StatusModule'], 'group'],
      ['a protocol leaf', ['NCTId'], 'other'],
      ['a protocol leaf inside a group', ['HasExpandedAccess'], 'other'],
      ['a protocol leaf that is a list', ['Condition'], 'other'],
      ['a central contact, which is no study site', ['CentralContactName'], 'other'],
      ['a legacy label the search renames to a protocol leaf', ['recruitment status'], 'other'],
      ['the derived section', ['DerivedSection'], 'group'],
      ['the annotation section', ['AnnotationSection'], 'group'],
      ['the document section', ['DocumentSection'], 'group'],
      [
        'the three other non-results sections',
        ['DerivedSection', 'AnnotationSection', 'DocumentSection'],
        'group',
      ],
      ['a name the field index does not hold', ['NotAField'], 'other'],
    ])('classifies %s (fields %j) as %s', async (_label, fields, expected) => {
      serving(jsonResponse(RESULTS_METADATA));

      const projection = await advanceUntilSettled(
        validating.classifyProjection(fields, createMockContext()),
      );

      expect(projection).toBe(expected);
      expect(requestsTo('/v2/studies/metadata')).toBe(1);
    });

    it("shares the call's one field-index read with the search that follows", async () => {
      serving(jsonResponse(RESULTS_METADATA));
      const ctx = createMockContext();

      await expect(
        advanceUntilSettled(validating.classifyProjection(['ResultsSection'], ctx)),
      ).resolves.toBe('results');
      await advanceUntilSettled(
        validating.searchStudies({ fields: ['ResultsSection'], pageSize: 10 }, ctx),
      );

      expect(requestsTo('/v2/studies/metadata')).toBe(1);
      expect(requestsTo('/v2/studies')).toBe(1);
      const search = mockFetch.mock.calls.find(
        ([url]) => new URL(url as string).pathname === '/v2/studies',
      );
      expect(new URL(search![0] as string).searchParams.get('pageSize')).toBe('10');
    });

    it('is unclassifiable when the field metadata cannot be read, and the search still goes out unchecked', async () => {
      serving(jsonResponse(null, 503));
      const ctx = createMockContext();

      await expect(
        advanceUntilSettled(validating.classifyProjection(['NCTId', 'ResultsSection'], ctx)),
      ).resolves.toBe('unclassifiable');
      await advanceUntilSettled(
        validating.searchStudies({ fields: ['NCTId', 'ResultsSection'], pageSize: 10 }, ctx),
      );

      expect(requestsTo('/v2/studies/metadata')).toBe(1);
      const search = mockFetch.mock.calls.find(
        ([url]) => new URL(url as string).pathname === '/v2/studies',
      );
      expect(new URL(search![0] as string).searchParams.get('fields')).toBe('NCTId|ResultsSection');
    });

    it('is unclassifiable without reading anything when local validation is off', async () => {
      await expect(
        service.classifyProjection(['ResultsSection'], createMockContext()),
      ).resolves.toBe('unclassifiable');
      expect(mockFetch).not.toHaveBeenCalled();
    });

    it("rethrows the caller's cancellation instead of reading it as unclassifiable", async () => {
      // The metadata read never answers; the caller cancels while it waits.
      mockFetch.mockImplementation(() => new Promise(() => {}));
      const controller = new AbortController();
      const pending = validating
        .classifyProjection(['ResultsSection'], createMockContext({ signal: controller.signal }))
        .catch((e: unknown) => e);
      await vi.advanceTimersByTimeAsync(0);
      controller.abort();

      const err = await pending;
      expect(err).toBeInstanceOf(McpError);
      expect(err).toMatchObject({ code: JsonRpcErrorCode.RequestCancelled });
    });

    it('rethrows a cancellation that arrived before the call', async () => {
      const controller = new AbortController();
      controller.abort();

      const err = await validating
        .classifyProjection(['ResultsSection'], createMockContext({ signal: controller.signal }))
        .catch((e: unknown) => e);

      expect(err).toMatchObject({ code: JsonRpcErrorCode.RequestCancelled });
      expect(mockFetch).not.toHaveBeenCalled();
    });
  });

  describe('singleton accessor', () => {
    it('throws when service not initialized', () => {
      expect(() => getClinicalTrialsService()).toThrow(/not initialized/);
    });
  });

  describe('a grouped count, through the tool (#272)', () => {
    /** The tool's answer to `groupBy` over a set of `totalCount` studies. */
    const answer = async (groupBy: string, totalCount: number) => {
      mockFetch.mockImplementation((url: string | URL) =>
        Promise.resolve(
          jsonResponse(
            String(url).includes('/studies/metadata')
              ? [
                  ...RECORD_METADATA,
                  { name: 'count', piece: 'EnrollmentCount', type: 'integer' },
                  { name: 'summary', piece: 'BriefSummary', type: 'markup' },
                ]
              : {
                  totalCount,
                  studies: Array.from({ length: Math.min(totalCount, 1000) }, () => ({
                    protocolSection: { statusModule: { overallStatus: 'COMPLETED' } },
                  })),
                },
          ),
        ),
      );
      initClinicalTrialsService();
      const result = await advanceUntilSettled(
        runToolContract(getStudyCount, { query: 'asthma', groupBy, groupLimit: 1 }),
      );
      return {
        structured: result.structuredContent,
        text: (result.content as { text: string }[])[0]!.text,
      };
    };

    it('answers with the groups on both surfaces', async () => {
      const { structured, text } = await answer('overallstatus', 3);

      expect(structured).toEqual({
        totalCount: 3,
        breakdowns: [
          {
            field: 'OverallStatus',
            distinctValues: 1,
            missingCount: 0,
            otherCount: 0,
            groups: [{ value: 'COMPLETED', count: 3 }],
          },
        ],
        searchCriteria: { query: 'asthma', sentinelFilterActive: true },
      });
      expect(text).toContain('| COMPLETED | 3 |');
    });

    // A Markdown escape inside one would travel back with a caller's next call.
    it('writes each argument it offers instead as a code span', async () => {
      const refused = await answer('EnrollmentCount,BriefSummary,NCTId', 3);
      expect(refused.text).toContain('`AREA[EnrollmentCount]RANGE[100, 499]`');
      expect(refused.text).toContain('`AREA[BriefSummary]funding`');
      expect(refused.text).toContain('`fields=["NCTId"]`');

      const tooLarge = await answer('OverallStatus', 24_808);
      expect(tooLarge.text).toContain('`AREA[StudyFirstPostDate]RANGE[2020-01-01, MAX]`');
      expect(tooLarge.text).toContain('`AREA[Phase]PHASE3`');
    });
  });

  describe('a body that is only `Search error`, through the tools (#246)', () => {
    const query = 'AREA[StartDate]2024-13-01';
    const unreadable = {
      reason: 'query_parse_error',
      message: /^ClinicalTrials\.gov answered the query with only "Search error"/,
      hint: /^Write each date in the query as yyyy-MM-dd/,
    };

    it.each([
      {
        tool: 'clinicaltrials_get_study_count',
        run: () => runToolContract(getStudyCount, { query }),
        ...unreadable,
      },
      {
        tool: 'clinicaltrials_search_studies',
        run: () => runToolContract(searchStudies, { query }),
        ...unreadable,
      },
      {
        tool: 'clinicaltrials_find_eligible',
        run: () =>
          runToolContract(findEligible, {
            age: 55,
            sex: 'ALL',
            conditions: [query],
            location: { country: 'United States' },
          }),
        ...unreadable,
      },
      {
        tool: 'clinicaltrials_search_studies, with a page token',
        run: () => runToolContract(searchStudies, { query: 'asthma', pageToken: 'ZVd75sGOmvk2' }),
        reason: 'page_token_invalid',
        message: /^ClinicalTrials\.gov could not continue from this pageToken/,
        hint: /^Repeat the call with the query, filters, and sort of the page/,
      },
    ])('carries its reason and hint on both surfaces: $tool', async (expected) => {
      mockFetch.mockImplementation((url: string | URL) =>
        Promise.resolve(
          String(url).includes('/studies/metadata')
            ? jsonResponse(RECORD_METADATA)
            : textResponse('Search error'),
        ),
      );
      initClinicalTrialsService();

      const result = await advanceUntilSettled(expected.run());

      expect(result.isError).toBe(true);
      const { error } = result.structuredContent as {
        error: {
          code: number;
          data: { reason: string; recovery: { hint: string } };
          message: string;
        };
      };
      expect(error.code).toBe(JsonRpcErrorCode.ValidationError);
      expect(error.data.reason).toBe(expected.reason);
      expect(error.message).toMatch(expected.message);
      expect(error.data.recovery.hint).toMatch(expected.hint);
      const text = readMarkdown((result.content as { text: string }[])[0]!.text);
      expect(text).toContain(error.message);
      expect(text).toContain(`Recovery: ${error.data.recovery.hint}`);
    });
  });

  describe('constructor options', () => {
    it('defaults to 3 retries backing off from 1 s, doubling, when options omitted', async () => {
      const defaultService = new ClinicalTrialsService(testConfig);
      const starts = answerInTurn(jsonResponse(null, 503));
      // Centres the ±25% jitter, so each backoff is its base exactly.
      const jitter = vi.spyOn(Math, 'random').mockReturnValue(0.5);
      try {
        await expect(
          advanceUntilSettled(defaultService.searchStudies({}, createMockContext())),
        ).rejects.toThrow(/unavailable after retries/);
      } finally {
        jitter.mockRestore();
      }
      // 1 initial + 3 retries; the 30 s cap lies past the third retry's 4 s.
      expect(gaps(starts)).toEqual([1000, 2000, 4000]);
    });
  });

  // One time budget per tool call or resource read, keyed to its Context: every
  // request, attempt, backoff, and gap the call spends comes out of it (#181).
  // Every bound runs on setTimeout, so the fake clock drives each one. The
  // per-attempt timeout sits well above the budget unless a test is about that
  // timeout, so what each assertion reads is the budget's own signal.
  describe('call budget (#181)', () => {
    const BUDGET_MS = 50_000;
    const slowAttempts: ServerConfig = { ...testConfig, requestTimeoutMs: 120_000 };

    interface Sent {
      abortedAt?: number;
      path: string;
      startedAt: number;
    }

    /**
     * Answer each request with the next of `answers`, the last repeating: `'hang'`
     * never answers and fails only when the request's signal aborts, a function
     * builds the answer from the request's init, an Error rejects, and anything
     * else resolves. Returns the requests as they go out, each one's abort
     * instant filled in when its signal fires.
     */
    function respond(...answers: unknown[]): Sent[] {
      const sent: Sent[] = [];
      mockFetch.mockImplementation((url: string | URL, init?: RequestInit) => {
        const request: Sent = { path: new URL(String(url)).pathname, startedAt: Date.now() };
        sent.push(request);
        init?.signal?.addEventListener(
          'abort',
          () => {
            request.abortedAt = Date.now();
          },
          { once: true },
        );
        const answer = answers[Math.min(sent.length, answers.length) - 1];
        if (answer === 'hang') {
          return new Promise((_resolve, reject) => {
            init?.signal?.addEventListener('abort', () => reject(init.signal?.reason), {
              once: true,
            });
          });
        }
        if (typeof answer === 'function') return (answer as (i?: RequestInit) => unknown)(init);
        return answer instanceof Error ? Promise.reject(answer) : Promise.resolve(answer);
      });
      return sent;
    }

    /** An answer that arrives `ms` after the request starts, on the fake clock. */
    const answerAfter = (ms: number, response: unknown) => () =>
      new Promise((resolve) => setTimeout(() => resolve(response), ms));

    /**
     * `call`'s rejection, and how far the fake clock had moved when it settled —
     * read on the call itself, since advanceUntilSettled can fire a later timer
     * before it sees a settle that takes many microtask turns.
     */
    async function failure(call: Promise<unknown>): Promise<{ at: number; err: McpError }> {
      const t0 = Date.now();
      let at = Number.NaN;
      const timed = call.finally(() => {
        at = Date.now() - t0;
      });
      const err = await advanceUntilSettled(timed).then(
        () => {
          throw new Error('expected a rejection');
        },
        (e: unknown) => e as McpError,
      );
      return { err, at };
    }

    const deadline = { reason: 'retry_deadline_exceeded', deadlineMs: BUDGET_MS };

    describe('a hung upstream', () => {
      it('fails retry_deadline_exceeded at 50 s, naming the budget, with no timer left armed', async () => {
        const budgeted = new ClinicalTrialsService(slowAttempts, fastOptions);
        const sent = respond('hang');

        const { err, at } = await failure(budgeted.searchStudies({}, createMockContext()));

        expect(at).toBe(BUDGET_MS);
        expect(err.code).toBe(JsonRpcErrorCode.Timeout);
        expect(err.data).toEqual({ ...deadline, path: '/studies' });
        expect(err.message).toContain(`${BUDGET_MS} ms`);
        expect(sent).toHaveLength(1);
        expect(sent[0]!.abortedAt! - sent[0]!.startedAt).toBe(BUDGET_MS);
        expect(vi.getTimerCount()).toBe(0);
      });

      it('fails at 50 s after two attempts at the default per-attempt timeout and backoff', async () => {
        const defaults = new ClinicalTrialsService({ ...testConfig, requestTimeoutMs: 30_000 });
        const sent = respond('hang');
        // Centres the ±25% jitter, so the one backoff is its 1 s base exactly.
        const jitter = vi.spyOn(Math, 'random').mockReturnValue(0.5);
        let outcome: Awaited<ReturnType<typeof failure>>;
        try {
          outcome = await failure(defaults.getStudy('NCT12345678', createMockContext()));
        } finally {
          jitter.mockRestore();
        }

        const origin = sent[0]!.startedAt;
        expect(outcome.at).toBe(BUDGET_MS);
        expect(outcome.err.data).toMatchObject(deadline);
        expect(sent.map((r) => [r.startedAt - origin, r.abortedAt! - origin])).toEqual([
          [0, 30_000],
          [31_000, BUDGET_MS],
        ]);
      });

      it('ends each attempt at CT_REQUEST_TIMEOUT_MS and retries inside the same budget', async () => {
        const shortAttempts = new ClinicalTrialsService(
          { ...testConfig, requestTimeoutMs: 2000 },
          { ...fastOptions, maxRetries: 100 },
        );
        const sent = respond('hang');

        const { err, at } = await failure(shortAttempts.searchStudies({}, createMockContext()));

        expect(at).toBe(BUDGET_MS);
        expect(err.data).toMatchObject(deadline);
        // 2 s per attempt plus a backoff of at most 62.5 ms: at least 24 attempts.
        expect(sent.length).toBeGreaterThanOrEqual(24);
        for (const request of sent.slice(0, -1)) {
          expect(request.abortedAt! - request.startedAt).toBe(2000);
        }
        const last = sent.at(-1)!;
        expect(last.abortedAt! - sent[0]!.startedAt).toBe(BUDGET_MS);
        expect(last.abortedAt! - last.startedAt).toBeLessThanOrEqual(2000);
      });

      it('exhausts four per-attempt timeouts as Timeout upstream_timeout naming the timeout', async () => {
        const shortAttempts = new ClinicalTrialsService(
          { ...testConfig, requestTimeoutMs: 2000 },
          fastOptions,
        );
        const sent = respond('hang');

        const { err } = await failure(shortAttempts.getStudy('NCT12345678', createMockContext()));

        expect(err.code).toBe(JsonRpcErrorCode.Timeout);
        expect(err.message).toBe(
          'ClinicalTrials.gov sent no complete answer to /studies/NCT12345678 within 2000 ms on the last attempt',
        );
        expect(err.data).toEqual({
          path: '/studies/NCT12345678',
          lastError: 'TimeoutError',
          timeoutMs: 2000,
          reason: 'upstream_timeout',
        });
        expect(sent.map((r) => r.abortedAt! - r.startedAt)).toEqual([2000, 2000, 2000, 2000]);
      });
    });

    describe('the last attempt that completed decides', () => {
      it('reports rate_limited when the budget runs out after a 429', async () => {
        const budgeted = new ClinicalTrialsService(slowAttempts, fastOptions);
        const sent = respond(jsonResponse(null, 429), 'hang');

        const { err, at } = await failure(budgeted.searchStudies({}, createMockContext()));

        expect(at).toBe(BUDGET_MS);
        expect(err.code).toBe(JsonRpcErrorCode.RateLimited);
        expect(err.data).toEqual({
          path: '/studies',
          lastError: 'Error: HTTP 429',
          reason: 'rate_limited',
        });
        expect(err.message).toContain(`${BUDGET_MS} ms`);
        expect(sent).toHaveLength(2);
      });

      it('reports the deadline when a 503 completed after the 429', async () => {
        const budgeted = new ClinicalTrialsService(slowAttempts, fastOptions);
        const sent = respond(jsonResponse(null, 429), jsonResponse(null, 503), 'hang');

        const { err } = await failure(budgeted.searchStudies({}, createMockContext()));

        expect(err.code).toBe(JsonRpcErrorCode.Timeout);
        expect(err.data).toMatchObject(deadline);
        expect(sent).toHaveLength(3);
      });

      // The jitter decides whether the budget cuts the 25th attempt short or that
      // attempt first times out by itself, with too little left for another.
      it.each([
        ['at the deadline, inside its last attempt', 0.5, BUDGET_MS],
        ['just before it, with no time for another attempt', 0.28, 49_976],
      ])(
        'reports the deadline when an attempt timed out after the 429: a call that ends %s',
        async (_end, random, endsAt) => {
          const shortAttempts = new ClinicalTrialsService(
            { ...testConfig, requestTimeoutMs: 2000 },
            { ...fastOptions, maxRetries: 100 },
          );
          respond(jsonResponse(null, 429), 'hang');
          const jitter = vi.spyOn(Math, 'random').mockReturnValue(random);
          let outcome: Awaited<ReturnType<typeof failure>>;
          try {
            outcome = await failure(shortAttempts.searchStudies({}, createMockContext()));
          } finally {
            jitter.mockRestore();
          }

          expect(outcome.at).toBe(endsAt);
          expect(outcome.err.code).toBe(JsonRpcErrorCode.Timeout);
          expect(outcome.err.data).toMatchObject(deadline);
        },
      );
    });

    describe('one budget per call', () => {
      it('sends nothing, and arms no timer, for a call with nothing left', async () => {
        const budgeted = new ClinicalTrialsService(slowAttempts, fastOptions);
        const sent = respond('hang');
        const ctx = createMockContext();
        await failure(budgeted.getStudy('NCT12345678', ctx));

        const err = await budgeted.countStudies({ queryCond: 'asthma' }, ctx).catch((e) => e);

        expect(err).toMatchObject({ code: JsonRpcErrorCode.Timeout, data: deadline });
        expect(sent).toHaveLength(1);
        expect(vi.getTimerCount()).toBe(0);
      });

      it('spans requests in sequence: the second gets what the first left', async () => {
        const budgeted = new ClinicalTrialsService(slowAttempts, fastOptions);
        respond(answerAfter(30_000, jsonResponse({ studies: [], totalCount: 3 })), 'hang');
        const ctx = createMockContext();

        await expect(
          advanceUntilSettled(budgeted.countStudies({ queryCond: 'a' }, ctx)),
        ).resolves.toBe(3);
        const { err, at } = await failure(budgeted.countStudies({ queryCond: 'b' }, ctx));

        expect(at).toBe(BUDGET_MS - 30_000);
        expect(err.data).toMatchObject(deadline);
      });

      it('gives a call of its own a budget of its own', async () => {
        const budgeted = new ClinicalTrialsService(slowAttempts, fastOptions);
        respond(answerAfter(30_000, jsonResponse({ studies: [], totalCount: 3 })), 'hang');

        await advanceUntilSettled(budgeted.countStudies({ queryCond: 'a' }, createMockContext()));
        const { at } = await failure(
          budgeted.countStudies({ queryCond: 'b' }, createMockContext()),
        );

        expect(at).toBe(BUDGET_MS);
      });

      it('charges the bounded field-index read to the call, whose own request gets the rest (#192)', async () => {
        const validating = new ClinicalTrialsService(slowAttempts, {
          ...fastOptions,
          validateFieldsLocally: true,
        });
        const sent = respond('hang');

        const { err, at } = await failure(
          validating.searchStudies({ queryCond: 'x', fields: ['NCTId'] }, createMockContext()),
        );

        expect(at).toBe(BUDGET_MS);
        expect(err.data).toEqual({ ...deadline, path: '/studies' });
        const origin = sent[0]!.startedAt;
        expect(sent.map((r) => [r.path, r.startedAt - origin, r.abortedAt! - origin])).toEqual([
          ['/v2/studies/metadata', 0, 5000],
          ['/v2/studies', 5000, BUDGET_MS],
        ]);
      });

      it('starts no second-tier read for a call with nothing left, though the field index is loaded', async () => {
        const validating = new ClinicalTrialsService(slowAttempts, {
          ...fastOptions,
          validateFieldsLocally: true,
        });
        mockFetch.mockImplementation((url: string | URL, init?: RequestInit) => {
          const { pathname, searchParams } = new URL(String(url));
          if (pathname === '/v2/studies/metadata') {
            return Promise.resolve(
              jsonResponse(
                searchParams.has('includeIndexedOnly') ? INDEXED_METADATA : RECORD_METADATA,
              ),
            );
          }
          if (pathname === '/v2/studies/search-areas') {
            return Promise.resolve(jsonResponse(SEARCH_AREAS));
          }
          return new Promise((_resolve, reject) => {
            init?.signal?.addEventListener('abort', () => reject(init.signal?.reason));
          });
        });
        await advanceUntilSettled(
          validating.searchFieldDefinitions('status', 5, createMockContext()),
        );
        const spent = createMockContext();
        await failure(validating.countStudies({ queryCond: 'x' }, spent));

        // A sort the record tier misses would read the second tier, on reads of
        // their own budget — so only the spent call's own check can stop them.
        const { err } = await failure(
          validating.searchStudies({ sort: 'numlocations:desc' }, spent),
        );
        await vi.advanceTimersByTimeAsync(10_000);

        expect(err.data).toMatchObject(deadline);
        expect(
          mockFetch.mock.calls.map(([url]) => {
            const { pathname, searchParams } = new URL(String(url));
            return searchParams.has('includeIndexedOnly') ? `${pathname}?indexed` : pathname;
          }),
        ).toEqual(['/v2/studies/metadata', '/v2/studies']);
      });
    });

    describe('waits on a load another call started', () => {
      it('ends a field-index wait at the waiting call’s own deadline and leaves the read running', async () => {
        const validating = new ClinicalTrialsService(slowAttempts, {
          ...fastOptions,
          validateFieldsLocally: true,
        });
        const sent = respond(
          answerAfter(47_000, jsonResponse({ studies: [], totalCount: 3 })),
          answerAfter(4500, jsonResponse(RECORD_METADATA)),
        );
        const waiter = createMockContext();
        const loader = createMockContext();

        // The waiter's budget starts with its count at 0 s; the loader starts the
        // field-index read at 46 s, which answers at 50.5 s; the waiter joins it
        // at 47 s with 3 s left.
        const counted = validating.countStudies({ queryCond: 'a' }, waiter);
        await vi.advanceTimersByTimeAsync(46_000);
        const loaded = validating.searchFieldDefinitions('status', 5, loader);
        await vi.advanceTimersByTimeAsync(1000);
        await expect(counted).resolves.toBe(3);
        const waited = validating.searchFieldDefinitions('status', 5, waiter).catch((e) => e);
        await vi.advanceTimersByTimeAsync(3000);

        expect(await waited).toMatchObject({ code: JsonRpcErrorCode.Timeout, data: deadline });
        expect(sent[1]?.abortedAt).toBeUndefined();
        const found = await advanceUntilSettled(loaded);
        expect(found.entries.map((e) => e.piece)).toContain('OverallStatus');
        expect(sent).toHaveLength(2);
      });

      it('ends a second-tier wait at the call’s own deadline and leaves the read to its own timeout', async () => {
        const validating = new ClinicalTrialsService(slowAttempts, {
          ...fastOptions,
          validateFieldsLocally: true,
          extendedReadTimeoutMs: 20_000,
        });
        mockFetch.mockImplementation((url: string | URL, init?: RequestInit) => {
          const { pathname, searchParams } = new URL(String(url));
          if (pathname === '/v2/studies') {
            return answerAfter(46_000, jsonResponse({ studies: [], totalCount: 3 }))();
          }
          if (pathname === '/v2/studies/metadata' && !searchParams.has('includeIndexedOnly')) {
            return Promise.resolve(jsonResponse(RECORD_METADATA));
          }
          if (pathname === '/v2/studies/search-areas') {
            return Promise.resolve(jsonResponse(SEARCH_AREAS));
          }
          return new Promise((_resolve, reject) => {
            init?.signal?.addEventListener('abort', () => reject(init.signal?.reason));
          });
        });
        const ctx = createMockContext();
        const origin = Date.now();

        await advanceUntilSettled(validating.countStudies({ queryCond: 'a' }, ctx));
        const area = await advanceUntilSettled(validating.getAreaIndex(ctx));
        const extended = await advanceUntilSettled(area!.extended!());

        // The wait ends with the call's budget, 50 s after its count started,
        // while the index-only read runs on toward its own 20 s timeout.
        expect(extended).toBeUndefined();
        expect(Date.now() - origin).toBe(BUDGET_MS);
        const indexed = mockFetch.mock.calls.findIndex(([url]) =>
          new URL(String(url)).searchParams.has('includeIndexedOnly'),
        );
        expect((mockFetch.mock.calls[indexed]![1] as RequestInit).signal?.aborted).toBe(false);
        expect(logCallsOf(ctx)).toContainEqual(
          expect.objectContaining({
            level: 'warning',
            msg: 'Index-only piece and search-area lookup skipped — read failed',
          }),
        );
      });

      it('answers a rejection whose suggestions outlast the budget with the rejection, not the deadline', async () => {
        const validating = new ClinicalTrialsService(slowAttempts, {
          ...fastOptions,
          validateFieldsLocally: true,
          extendedReadTimeoutMs: 20_000,
        });
        mockFetch.mockImplementation((url: string | URL, init?: RequestInit) => {
          const { pathname, searchParams } = new URL(String(url));
          if (pathname === '/v2/studies') {
            return answerAfter(
              46_000,
              textResponse(
                'Error parsing query in advanced filter: Unknown area name: `numlocation`',
              ),
            )();
          }
          if (pathname === '/v2/studies/metadata' && !searchParams.has('includeIndexedOnly')) {
            return Promise.resolve(jsonResponse(RECORD_METADATA));
          }
          if (pathname === '/v2/studies/search-areas') {
            return Promise.resolve(jsonResponse(SEARCH_AREAS));
          }
          return new Promise((_resolve, reject) => {
            init?.signal?.addEventListener('abort', () => reject(init.signal?.reason));
          });
        });

        // The 400 lands at 46 s; its did-you-mean waits on an index-only read
        // that hangs past the call's budget, so the rejection is built at 50 s.
        const { err, at } = await failure(
          validating.countStudies({ filterAdvanced: 'AREA[numlocation]x' }, createMockContext()),
        );

        expect(at).toBe(BUDGET_MS);
        expect(err.code).toBe(JsonRpcErrorCode.ValidationError);
        expect(err.data).toMatchObject({ reason: 'field_invalid', invalid: ['numlocation'] });
      });

      it('leaves the shared read running for the calls still waiting when the call that started it is cancelled (#192)', async () => {
        const validating = new ClinicalTrialsService(testConfig, {
          ...fastOptions,
          validateFieldsLocally: true,
        });
        const sent = respond(
          answerAfter(2000, jsonResponse(RECORD_METADATA)),
          jsonResponse({ studies: [], totalCount: 0 }),
        );
        const controller = new AbortController();

        const leaving = validating
          .searchStudies(
            { queryCond: 'a', fields: ['overallstatus'] },
            createMockContext({ signal: controller.signal }),
          )
          .catch((e) => e);
        const staying = validating.searchStudies(
          { queryCond: 'b', fields: ['overallstatus'] },
          createMockContext(),
        );
        await vi.advanceTimersByTimeAsync(100);
        controller.abort();

        expect(await leaving).toMatchObject({ code: JsonRpcErrorCode.RequestCancelled });
        await advanceUntilSettled(staying);
        // One read, never aborted, and the call still waiting folds its field from it.
        expect(sent.map((r) => r.path)).toEqual(['/v2/studies/metadata', '/v2/studies']);
        expect(sent[0]!.abortedAt).toBeUndefined();
        expect(new URL(String(mockFetch.mock.calls[1]![0])).searchParams.get('fields')).toBe(
          'OverallStatus',
        );
      });

      it('keeps the shared read to its own bound when the call that started it runs out of budget (#192)', async () => {
        const validating = new ClinicalTrialsService(slowAttempts, {
          ...fastOptions,
          validateFieldsLocally: true,
        });
        const sent = respond(
          answerAfter(47_000, jsonResponse({ studies: [], totalCount: 3 })),
          answerAfter(4500, jsonResponse(RECORD_METADATA)),
          jsonResponse({ studies: [], totalCount: 0 }),
        );
        const loader = createMockContext();

        // The loader spends 47 s on a count, then starts the field-index read
        // with 3 s left; a fresh search joins it a second later.
        const counted = validating.countStudies({ queryCond: 'a' }, loader);
        await vi.advanceTimersByTimeAsync(47_000);
        await expect(counted).resolves.toBe(3);
        const loaderLookup = validating.searchFieldDefinitions('status', 5, loader).catch((e) => e);
        await vi.advanceTimersByTimeAsync(1000);
        const search = validating.searchStudies(
          { queryCond: 'x', fields: ['overallstatus'] },
          createMockContext(),
        );

        // The loader's wait ends with its budget at 50 s; the read answers at
        // 51.5 s, and the search that joined it folds its field from it.
        expect(await advanceUntilSettled(loaderLookup)).toMatchObject({
          code: JsonRpcErrorCode.Timeout,
          data: deadline,
        });
        await advanceUntilSettled(search);
        expect(sent.map((r) => r.path)).toEqual([
          '/v2/studies',
          '/v2/studies/metadata',
          '/v2/studies',
        ]);
        expect(sent[1]!.abortedAt).toBeUndefined();
        expect(new URL(String(mockFetch.mock.calls[2]![0])).searchParams.get('fields')).toBe(
          'OverallStatus',
        );
      });

      it('starts no second read for a waiter when the shared read hangs past the call that started it (#192)', async () => {
        const validating = new ClinicalTrialsService(slowAttempts, {
          ...fastOptions,
          validateFieldsLocally: true,
        });
        const sent = respond(
          answerAfter(45_000, jsonResponse({ studies: [], totalCount: 3 })),
          'hang',
          jsonResponse({ studies: [], totalCount: 0 }),
        );
        const loader = createMockContext();

        const counted = validating.countStudies({ queryCond: 'a' }, loader);
        await vi.advanceTimersByTimeAsync(45_000);
        await counted;
        const loaderLookup = validating.searchFieldDefinitions('status', 5, loader).catch((e) => e);
        await vi.advanceTimersByTimeAsync(1000);
        const search = validating.searchStudies(
          { queryCond: 'x', fields: ['overallstatus'] },
          createMockContext(),
        );
        await advanceUntilSettled(loaderLookup);
        await advanceUntilSettled(search);

        // The read's 5 s bound ends it at 50 s, with the loader's budget. The
        // search, 46 s still left, sends its field as written rather than
        // reading the metadata again with the time it has.
        expect(sent.map((r) => r.path)).toEqual([
          '/v2/studies',
          '/v2/studies/metadata',
          '/v2/studies',
        ]);
        expect(sent[1]!.abortedAt! - sent[1]!.startedAt).toBe(5000);
        expect(new URL(String(mockFetch.mock.calls[2]![0])).searchParams.get('fields')).toBe(
          'overallstatus',
        );
      });
    });

    describe('a failed field-index load is remembered for the rest of the call', () => {
      /** Metadata answers 503; anything else answers a page or a stats list. */
      const metadataDown = () => {
        mockFetch.mockImplementation((url: string | URL) => {
          const { pathname } = new URL(String(url));
          if (pathname === '/v2/studies/metadata') return Promise.resolve(jsonResponse(null, 503));
          if (pathname === '/v2/stats/field/values') {
            return Promise.resolve(jsonResponse([{ piece: 'OverallStatus', topValues: [] }]));
          }
          return Promise.resolve(jsonResponse({ studies: [], totalCount: 0 }));
        });
      };
      const metadataRequests = () =>
        mockFetch.mock.calls.filter(
          ([url]) => new URL(String(url)).pathname === '/v2/studies/metadata',
        ).length;

      it.each([
        [
          'searchStudies with fields',
          (s: ClinicalTrialsService, ctx: ReturnType<typeof createMockContext>) =>
            s.searchStudies({ queryCond: 'x', fields: ['NCTId'] }, ctx),
        ],
        [
          'getFieldValues',
          (s: ClinicalTrialsService, ctx: ReturnType<typeof createMockContext>) =>
            s.getFieldValues(['OverallStatus'], ctx),
        ],
      ])(
        '%s: one load per call, failing open, and the next call loads afresh',
        async (_label, call) => {
          const validating = new ClinicalTrialsService(testConfig, {
            ...fastOptions,
            maxRetries: 0,
            validateFieldsLocally: true,
          });
          metadataDown();

          await advanceUntilSettled<unknown>(call(validating, createMockContext()));
          expect(metadataRequests()).toBe(1);
          await advanceUntilSettled<unknown>(call(validating, createMockContext()));
          expect(metadataRequests()).toBe(2);
        },
      );
    });

    describe('each way the field-index read fails, on the paths that read it', () => {
      const ENUM_BODY =
        'Error parsing query in advanced filter: Allowed values for enum field `protocolSection.designModule.phases` are `NA`, `PHASE1`, `PHASE2`';
      const failures: Array<[string, () => unknown]> = [
        ['404', () => jsonResponse(null, 404)],
        ['403', () => jsonResponse(null, 403)],
        ['429', () => jsonResponse(null, 429)],
        ['503', () => jsonResponse(null, 503)],
        ['504', () => jsonResponse(null, 504)],
        [
          'an HTML page',
          () => htmlResponse('<!DOCTYPE html><html><body>maintenance</body></html>'),
        ],
      ];

      /** `/studies/metadata` answers `metadata`; stats refuse a Mesh and /studies refuses an enum value. */
      function upstream(metadata: () => unknown) {
        mockFetch.mockImplementation((url: string | URL, init?: RequestInit) => {
          const { pathname } = new URL(String(url));
          if (pathname === '/v2/studies/metadata') {
            const answer = metadata();
            if (answer === 'hang') {
              return new Promise((_resolve, reject) => {
                init?.signal?.addEventListener('abort', () => reject(init.signal?.reason), {
                  once: true,
                });
              });
            }
            return Promise.resolve(answer);
          }
          if (pathname === '/v2/stats/field/values') {
            return Promise.resolve(textResponse('Unsupported field type: Mesh'));
          }
          return Promise.resolve(textResponse(ENUM_BODY));
        });
      }
      const requestsTo = (path: string) =>
        mockFetch.mock.calls.filter(([url]) => new URL(String(url)).pathname === path).length;
      const subject = () =>
        new ClinicalTrialsService(slowAttempts, { ...fastOptions, validateFieldsLocally: true });

      it.each(failures)(
        'metadata %s: a group of fields is still refused field_invalid, from the upstream 400',
        async (_label, metadata) => {
          upstream(metadata);
          const { err } = await failure(
            subject().getFieldValues(['ConditionMesh'], createMockContext()),
          );

          expect(err.data).toEqual({ reason: 'field_invalid', invalid: ['ConditionMesh'] });
          expect(requestsTo('/v2/stats/field/values')).toBe(1);
          // One attempt, whatever the failure: the read is optional here (#192).
          expect(requestsTo('/v2/studies/metadata')).toBe(1);
        },
      );

      it.each(failures)(
        'metadata %s on the error path: an AREA[] enum value is still enum_invalid, in path wording',
        async (_label, metadata) => {
          upstream(metadata);
          const { err } = await failure(
            subject().countStudies({ filterAdvanced: 'AREA[Phase]PHASE9' }, createMockContext()),
          );

          expect(err.data).toMatchObject({
            reason: 'enum_invalid',
            validValues: ['NA', 'PHASE1', 'PHASE2'],
          });
          expect(err.message).toContain('enum field `protocolSection.designModule.phases`');
          expect(requestsTo('/v2/studies/metadata')).toBe(1);
        },
      );

      it('a hung metadata read holds value statistics its 5 s bound, then the upstream 400 refuses the group (#192)', async () => {
        upstream(() => 'hang');
        const { err, at } = await failure(
          subject().getFieldValues(['ConditionMesh'], createMockContext()),
        );

        expect(at).toBe(5000);
        expect(err.data).toEqual({ reason: 'field_invalid', invalid: ['ConditionMesh'] });
        expect(requestsTo('/v2/stats/field/values')).toBe(1);
      });

      it('a hung metadata read on the error path delays the enum refusal by its 5 s bound and a gap, still enum_invalid (#192)', async () => {
        upstream(() => 'hang');
        // The count is refused at 0 s; the lookup for its path wording reads the
        // metadata a gap later, at 1 s, and gives up on it at 6 s.
        const { err, at } = await failure(
          subject().countStudies({ filterAdvanced: 'AREA[Phase]PHASE9' }, createMockContext()),
        );

        expect(at).toBe(6000);
        expect(err.data).toMatchObject({ reason: 'enum_invalid' });
        expect(err.message).toContain('enum field `protocolSection.designModule.phases`');
      });
    });

    describe('a field-index read that fails holds a call only its own bound (#192)', () => {
      type Ctx = ReturnType<typeof createMockContext>;
      /** `/studies/metadata` answers `metadata` — `'hang'` never answers; every other route answers a page. */
      function routes(metadata: unknown): Array<{ at: number; url: URL }> {
        const sent: Array<{ at: number; url: URL }> = [];
        mockFetch.mockImplementation((url: string | URL, init?: RequestInit) => {
          const request = new URL(String(url));
          sent.push({ at: Date.now(), url: request });
          if (request.pathname !== '/v2/studies/metadata') {
            return Promise.resolve(jsonResponse({ studies: [], totalCount: 0 }));
          }
          if (metadata === 'hang') {
            return new Promise((_resolve, reject) => {
              init?.signal?.addEventListener('abort', () => reject(init.signal?.reason), {
                once: true,
              });
            });
          }
          return Promise.resolve(metadata);
        });
        return sent;
      }
      const subject = () =>
        new ClinicalTrialsService(slowAttempts, { ...fastOptions, validateFieldsLocally: true });

      /** Each validating call, the parameter its own request carries, and the caller's text there. */
      const calls: Array<
        [string, (s: ClinicalTrialsService, ctx: Ctx) => Promise<unknown>, string, string]
      > = [
        [
          'a search with fields',
          (s, ctx) => s.searchStudies({ queryTerm: 'x', fields: ['overallstatus'] }, ctx),
          'fields',
          'overallstatus',
        ],
        [
          'a search with a mis-cased sort',
          (s, ctx) => s.searchStudies({ sort: 'lastupdatepostdate:desc' }, ctx),
          'sort',
          'lastupdatepostdate:desc',
        ],
        [
          'a count whose AREA[] name misses by case',
          async (s, ctx) => {
            // As clinicaltrials_get_study_count runs it: the name lookup first.
            const { advancedFilter } = await normalizeAreaNames(
              { advancedFilter: 'AREA[overallstatus]RECRUITING' },
              () => s.getAreaIndex(ctx),
              ctx.log,
            );
            return s.countStudies({ filterAdvanced: advancedFilter }, ctx);
          },
          'filter.advanced',
          'AREA[overallstatus]RECRUITING',
        ],
      ];

      it.each(calls)(
        'hung: %s waits the read’s 5 s bound, then sends the caller’s text unchanged',
        async (_label, run, param, text) => {
          const sent = routes('hang');
          const origin = Date.now();

          await advanceUntilSettled(run(subject(), createMockContext()));

          expect(sent.map(({ at, url }) => [url.pathname, at - origin])).toEqual([
            ['/v2/studies/metadata', 0],
            ['/v2/studies', 5000],
          ]);
          expect(sent[1]!.url.searchParams.get(param)).toContain(text);
        },
      );

      it.each(calls)(
        '503: %s sends one metadata request, not four, then the caller’s text unchanged',
        async (_label, run, param, text) => {
          const sent = routes(jsonResponse(null, 503));

          await advanceUntilSettled(run(subject(), createMockContext()));

          expect(sent.map(({ url }) => url.pathname)).toEqual([
            '/v2/studies/metadata',
            '/v2/studies',
          ]);
          expect(sent[1]!.url.searchParams.get(param)).toContain(text);
        },
      );

      it('reads a healthy metadata once for a call that validates, folds, and looks names up', async () => {
        const sent = routes(jsonResponse(RECORD_METADATA));
        const validating = subject();
        const ctx = createMockContext();

        await advanceUntilSettled(
          validating.searchStudies(
            { queryTerm: 'x', fields: ['overallstatus'], sort: 'lastupdatepostdate:desc' },
            ctx,
          ),
        );
        await advanceUntilSettled(validating.getAreaIndex(ctx));

        expect(sent.map(({ url }) => url.pathname)).toEqual([
          '/v2/studies/metadata',
          '/v2/studies',
        ]);
        expect(sent[1]!.url.searchParams.get('fields')).toBe('OverallStatus');
        expect(sent[1]!.url.searchParams.get('sort')).toBe('LastUpdatePostDate:desc');
      });
    });

    describe('a field search reads the index again on the full ladder (#192)', () => {
      it('hung: the bounded read, then two ladder attempts, ending retry_deadline_exceeded at 50 s', async () => {
        const defaults = new ClinicalTrialsService(
          { ...testConfig, requestTimeoutMs: 30_000 },
          { ...fastOptions, validateFieldsLocally: true },
        );
        const sent = respond('hang');

        const { err, at } = await failure(
          defaults.searchFieldDefinitions('status', 5, createMockContext()),
        );

        expect(at).toBe(BUDGET_MS);
        expect(err.data).toEqual({ ...deadline, path: '/studies/metadata' });
        const origin = sent[0]!.startedAt;
        expect(sent).toHaveLength(3);
        expect(sent.slice(0, 2).map((r) => [r.startedAt - origin, r.abortedAt! - origin])).toEqual([
          [0, 5000],
          [5000, 35_000],
        ]);
        expect(sent[2]!.abortedAt! - origin).toBe(BUDGET_MS);
      });

      it('503 three times, then the index: the field search answers from its own ladder', async () => {
        const validating = new ClinicalTrialsService(slowAttempts, {
          ...fastOptions,
          validateFieldsLocally: true,
        });
        const sent = respond(
          jsonResponse(null, 503),
          jsonResponse(null, 503),
          jsonResponse(null, 503),
          jsonResponse(RECORD_METADATA),
        );

        const found = await advanceUntilSettled(
          validating.searchFieldDefinitions('status', 5, createMockContext()),
        );

        expect(found.entries.map((e) => e.piece)).toContain('OverallStatus');
        expect(sent).toHaveLength(4);
      });

      it('falls back on its own when the read it joined fails, never surfacing that read’s 503, and keeps what it built', async () => {
        const validating = new ClinicalTrialsService(slowAttempts, {
          ...fastOptions,
          validateFieldsLocally: true,
        });
        let metadataAnswers = 0;
        mockFetch.mockImplementation((url: string | URL) => {
          if (new URL(String(url)).pathname !== '/v2/studies/metadata') {
            return Promise.resolve(jsonResponse({ studies: [], totalCount: 0 }));
          }
          metadataAnswers += 1;
          return Promise.resolve(
            metadataAnswers <= 2 ? jsonResponse(null, 503) : jsonResponse(RECORD_METADATA),
          );
        });
        const searched = () =>
          mockFetch.mock.calls
            .map(([url]) => new URL(String(url)))
            .filter((u) => u.pathname === '/v2/studies')
            .map((u) => u.searchParams.get('fields'));

        // The validating search starts the read; the field search joins it.
        const search = validating.searchStudies(
          { queryCond: 'x', fields: ['overallstatus'] },
          createMockContext(),
        );
        const lookup = validating.searchFieldDefinitions('status', 5, createMockContext());
        const [, found] = await advanceUntilSettled(Promise.all([search, lookup]));

        // The read's 503 sends the search out unchecked; the field search reads
        // the index again on its own ladder (503, then the index) and answers.
        expect(searched()).toEqual(['overallstatus']);
        expect(found.entries.map((e) => e.piece)).toContain('OverallStatus');
        expect(metadataAnswers).toBe(3);

        // Kept: a later validating call folds its field and reads nothing.
        await advanceUntilSettled(
          validating.searchStudies(
            { queryCond: 'y', fields: ['overallstatus'] },
            createMockContext(),
          ),
        );
        expect(metadataAnswers).toBe(3);
        expect(searched()).toEqual(['overallstatus', 'OverallStatus']);
      });

      it('keeps what it built when a load another call started meanwhile fails after it', async () => {
        const validating = new ClinicalTrialsService(slowAttempts, {
          ...fastOptions,
          validateFieldsLocally: true,
        });
        // In request order: the field search's bounded read, its ladder read, and
        // the load a search starts while that ladder waits for its slot.
        const metadata = [
          jsonResponse(null, 503),
          jsonResponse(RECORD_METADATA),
          jsonResponse(null, 503),
        ];
        let metadataAnswers = 0;
        mockFetch.mockImplementation((url: string | URL) => {
          if (new URL(String(url)).pathname !== '/v2/studies/metadata') {
            return Promise.resolve(jsonResponse({ studies: [], totalCount: 0 }));
          }
          metadataAnswers += 1;
          return Promise.resolve(metadata[metadataAnswers - 1] ?? jsonResponse(RECORD_METADATA));
        });
        const searched = () =>
          mockFetch.mock.calls
            .map(([url]) => new URL(String(url)))
            .filter((u) => u.pathname === '/v2/studies')
            .map((u) => u.searchParams.get('fields'));

        const lookup = validating.searchFieldDefinitions('status', 5, createMockContext());
        await vi.advanceTimersByTimeAsync(0);
        expect(metadataAnswers).toBe(1);
        const search = validating.searchStudies(
          { queryCond: 'x', fields: ['overallstatus'] },
          createMockContext(),
        );
        const [found] = await advanceUntilSettled(Promise.all([lookup, search]));

        expect(found.entries.map((e) => e.piece)).toContain('OverallStatus');
        expect(metadataAnswers).toBe(3);
        expect(searched()).toEqual(['overallstatus']);

        // That load's later failure leaves the built index: the next call folds and reads nothing.
        await advanceUntilSettled(
          validating.searchStudies(
            { queryCond: 'y', fields: ['overallstatus'] },
            createMockContext(),
          ),
        );
        expect(metadataAnswers).toBe(3);
        expect(searched()).toEqual(['overallstatus', 'OverallStatus']);
      });

      it('ends as RequestCancelled when its caller cancels during the ladder', async () => {
        const validating = new ClinicalTrialsService(slowAttempts, {
          ...fastOptions,
          validateFieldsLocally: true,
        });
        respond(jsonResponse(null, 503), 'hang');
        const controller = new AbortController();

        const lookup = validating
          .searchFieldDefinitions('status', 5, createMockContext({ signal: controller.signal }))
          .catch((e) => e);
        await vi.advanceTimersByTimeAsync(2000);
        controller.abort();

        expect(await lookup).toMatchObject({ code: JsonRpcErrorCode.RequestCancelled });
      });
    });

    describe('a metadata body with no fields is a failed read, never kept (#196)', () => {
      it.each([
        ['an empty list', []],
        ['a tree with no field pieces', [{ name: 'protocolSection', children: [] }]],
      ])(
        '%s: the call fails open, and the next call validates against a healthy upstream',
        async (_label, tree) => {
          const validating = new ClinicalTrialsService(slowAttempts, {
            ...fastOptions,
            validateFieldsLocally: true,
          });
          let healthy = false;
          mockFetch.mockImplementation((url: string | URL) =>
            Promise.resolve(
              new URL(String(url)).pathname === '/v2/studies/metadata'
                ? jsonResponse(healthy ? RECORD_METADATA : tree)
                : jsonResponse({ studies: [], totalCount: 0 }),
            ),
          );

          await advanceUntilSettled(
            validating.searchStudies({ queryCond: 'x', fields: ['Bogus'] }, createMockContext()),
          );
          expect(new URL(String(mockFetch.mock.calls.at(-1)![0])).searchParams.get('fields')).toBe(
            'Bogus',
          );

          healthy = true;
          const { err } = await failure(
            validating.searchStudies({ queryCond: 'x', fields: ['Bogus'] }, createMockContext()),
          );
          expect(err.data).toMatchObject({ reason: 'field_invalid', invalid: ['Bogus'] });
        },
      );
    });

    describe('cancellation', () => {
      it('ends a backoff at once, as RequestCancelled', async () => {
        const backingOff = new ClinicalTrialsService(slowAttempts, {
          ...fastOptions,
          baseBackoffMs: 5000,
          maxBackoffMs: 5000,
        });
        respond(jsonResponse(null, 503));
        const controller = new AbortController();
        const t0 = Date.now();

        const call = backingOff
          .searchStudies({}, createMockContext({ signal: controller.signal }))
          .catch((e) => e);
        await vi.advanceTimersByTimeAsync(500);
        controller.abort();

        expect(await call).toMatchObject({
          code: JsonRpcErrorCode.RequestCancelled,
          message: 'Request cancelled by caller',
        });
        expect(Date.now() - t0).toBe(500);
        expect(mockFetch).toHaveBeenCalledTimes(1);
        expect(vi.getTimerCount()).toBe(0);
      });

      it('ends a pacer wait at once, and the request that left spends no gap', async () => {
        const starts = answerInTurn(jsonResponse({ studies: [] }));
        const controller = new AbortController();

        const first = service.searchStudies({ queryCond: 'a' }, createMockContext());
        const leaving = service
          .searchStudies({ queryCond: 'b' }, createMockContext({ signal: controller.signal }))
          .catch((e) => e);
        await vi.advanceTimersByTimeAsync(200);
        controller.abort();

        expect(await leaving).toMatchObject({ code: JsonRpcErrorCode.RequestCancelled });
        const next = service.searchStudies({ queryCond: 'c' }, createMockContext());
        await advanceUntilSettled(Promise.all([first, next]));
        expect(gaps(starts)).toEqual([1000]);
        expect(
          mockFetch.mock.calls.map(([url]) => new URL(String(url)).searchParams.get('query.cond')),
        ).toEqual(['a', 'c']);
      });

      it('surfaces a cancellation mid-attempt as RequestCancelled, never as the deadline', async () => {
        const budgeted = new ClinicalTrialsService(slowAttempts, fastOptions);
        respond('hang');
        const controller = new AbortController();

        const call = budgeted
          .getStudy('NCT12345678', createMockContext({ signal: controller.signal }))
          .catch((e) => e);
        await vi.advanceTimersByTimeAsync(BUDGET_MS - 1);
        controller.abort();

        expect(await call).toMatchObject({ code: JsonRpcErrorCode.RequestCancelled });
        expect(vi.getTimerCount()).toBe(0);
      });
    });

    /**
     * Every request waits its turn in this server's own queue, one start a
     * second. A request whose turn cannot come in time for its call is refused
     * when it asks for a place, and the refusal blames the queue, never
     * ClinicalTrials.gov (#236). Requests are asserted by what went out and when.
     */
    describe('a place in the request queue (#236)', () => {
      type Route = 'areas' | 'index' | 'index-only' | 'stats' | 'studies' | 'study';
      interface Request {
        /** Milliseconds from `serve` to the request's start. */
        at: number;
        init: RequestInit | undefined;
        params: URLSearchParams;
        route: Route;
        term: string | null;
      }
      interface Outcome {
        /** Milliseconds from the call to its end. */
        at: number;
        err?: McpError;
        value?: unknown;
      }

      const page = () => jsonResponse({ studies: [], totalCount: 0 });

      function routeOf({ pathname, searchParams }: URL): Route {
        if (pathname.endsWith('/studies/search-areas')) return 'areas';
        if (pathname.endsWith('/stats/field/values')) return 'stats';
        if (pathname.endsWith('/studies/metadata')) {
          return searchParams.has('includeIndexedOnly') ? 'index-only' : 'index';
        }
        return pathname.endsWith('/studies') ? 'studies' : 'study';
      }

      /** Every route answering at once, but where `rule` gives an answer of its own: an Error rejects. */
      function serve(rule: (request: Request) => unknown = () => undefined): Request[] {
        const sent: Request[] = [];
        const origin = Date.now();
        const answers: Record<Route, (url: URL) => unknown> = {
          areas: () => jsonResponse(SEARCH_AREAS),
          index: () => jsonResponse(RECORD_METADATA),
          'index-only': () => jsonResponse(INDEXED_METADATA),
          stats: () => jsonResponse([{ piece: 'OverallStatus', field: 'x', type: 'ENUM' }]),
          studies: page,
          study: ({ pathname }) =>
            jsonResponse({
              protocolSection: { identificationModule: { nctId: pathname.slice(-11) } },
            }),
        };
        mockFetch.mockImplementation((target: string | URL, init?: RequestInit) => {
          const url = new URL(String(target));
          const request: Request = {
            at: Date.now() - origin,
            init,
            params: url.searchParams,
            route: routeOf(url),
            term: url.searchParams.get('query.term'),
          };
          sent.push(request);
          const answer = rule(request) ?? answers[request.route](url);
          return answer instanceof Error ? Promise.reject(answer) : Promise.resolve(answer);
        });
        return sent;
      }

      /** No answer: the request fails only when its signal aborts. */
      const hang = ({ init }: Request) =>
        new Promise((_resolve, reject) => {
          init?.signal?.addEventListener('abort', () => reject(init.signal?.reason), {
            once: true,
          });
        });

      function track(call: Promise<unknown>): Promise<Outcome> {
        const origin = Date.now();
        return call.then(
          (value) => ({ at: Date.now() - origin, value }),
          (err: McpError) => ({ at: Date.now() - origin, err }),
        );
      }

      const count = (s: ClinicalTrialsService, queryTerm: string, ctx = createMockContext()) =>
        track(s.countStudies({ queryTerm }, ctx));

      /** `n` calls of one request each, asking in this order. */
      const queue = (s: ClinicalTrialsService, n: number, name = 'ahead') =>
        Array.from({ length: n }, (_, i) => count(s, `${name}${i}`));

      /** `n` calls queued at once and one more every second, so whoever joins last always finds `n` ahead. */
      function standing(s: ClinicalTrialsService, n: number): void {
        queue(s, n);
        for (let second = 1; second <= 60; second++) {
          setTimeout(() => void count(s, `behind${second}`), second * 1000);
        }
      }

      /** Each wait for a gap between two starts ends `lateMs` late, as on a busy event loop. */
      function gapsRunLate(lateMs: number): () => void {
        const onTime = globalThis.setTimeout;
        const late = vi
          .spyOn(globalThis, 'setTimeout')
          .mockImplementation(((run: () => void, ms = 0) =>
            onTime(run, ms > 100 && ms <= 1000 ? ms + lateMs : ms)) as typeof setTimeout);
        return () => late.mockRestore();
      }

      const refused = (retryAfter: number, path = '/studies') => ({
        code: JsonRpcErrorCode.RateLimited,
        data: { path, reason: 'request_queue_full', retryAfter },
      });

      const make = (requestTimeoutMs = 120_000) =>
        new ClinicalTrialsService(
          { ...testConfig, requestTimeoutMs },
          { ...fastOptions, validateFieldsLocally: true },
        );

      /** A service whose field index is loaded, its next slot open and the clock at a fresh origin. */
      async function warm(): Promise<ClinicalTrialsService> {
        const s = make();
        serve();
        await advanceUntilSettled(s.searchFieldDefinitions('status', 1, createMockContext()));
        await vi.advanceTimersByTimeAsync(1000);
        return s;
      }

      /** Calls whose first request is answered and which have that many milliseconds of their budget left now. */
      async function aged<T extends number[]>(
        s: ClinicalTrialsService,
        ...leftMs: T
      ): Promise<{ [K in keyof T]: MockContext }> {
        const oldest = Math.min(...leftMs);
        const calls = leftMs.map((left) => {
          const ctx = createMockContext();
          setTimeout(() => void count(s, 'first', ctx), left - oldest);
          return ctx;
        });
        await vi.advanceTimersByTimeAsync(BUDGET_MS - oldest);
        return calls as { [K in keyof T]: MockContext };
      }

      /** Every call that reads the index first, its names in a spelling the index corrects. */
      const indexed: [string, (s: ClinicalTrialsService, ctx: MockContext) => Promise<unknown>][] =
        [
          [
            'fields',
            (s, ctx) => s.searchStudies({ queryTerm: 'subject', fields: ['overallstatus'] }, ctx),
          ],
          [
            'sort',
            (s, ctx) =>
              s.searchStudies({ queryTerm: 'subject', sort: 'lastupdatepostdate:desc' }, ctx),
          ],
          ['value statistics', (s, ctx) => s.getFieldValues(['overallstatus'], ctx)],
          ['a field search', (s, ctx) => s.searchFieldDefinitions('status', 5, ctx)],
          ['AREA[] names', (s, ctx) => s.getAreaIndex(ctx)],
          ['the page cap', (s, ctx) => s.classifyProjection(['protocolsection'], ctx)],
        ];

      /** The reads calls share, each with a service that holds every read before it and a call of one request behind it. */
      const reads: {
        call: (s: ClinicalTrialsService, ctx: MockContext) => Promise<unknown>;
        name: string;
        path: string;
        prepare: () => Promise<ClinicalTrialsService>;
        route: Route;
      }[] = [
        {
          name: 'the field index',
          route: 'index',
          path: '/studies/metadata',
          prepare: async () => {
            serve();
            return make();
          },
          call: (s, ctx) => s.searchStudies({ fields: ['overallstatus'] }, ctx),
        },
        {
          name: 'the index-only read',
          route: 'index-only',
          path: '/studies/metadata',
          prepare: warm,
          call: (s, ctx) => s.getFieldValues(['numlocations'], ctx),
        },
        {
          name: 'the search-areas read',
          route: 'areas',
          path: '/studies/search-areas',
          prepare: async () => {
            const s = await warm();
            await advanceUntilSettled(s.getFieldValues(['numlocations'], createMockContext()));
            await vi.advanceTimersByTimeAsync(1000);
            return s;
          },
          call: (s, ctx) => s.searchStudies({ sort: 'numlocations:desc' }, ctx),
        },
      ];

      const terms = (n: number, name = 'ahead') =>
        Array.from({ length: n }, (_, i) => `${name}${i}`);
      const everySecond = (n: number) => Array.from({ length: n }, (_, i) => i * 1000);

      describe('calls that fit', () => {
        it('serves 50 calls made together, in arrival order, 1 s apart', async () => {
          const sent = serve();

          const outcomes = await advanceUntilSettled(Promise.all(queue(make(), 50)));

          expect(outcomes.map((o) => o.at)).toEqual(everySecond(50));
          expect(outcomes.every((o) => o.value === 0)).toBe(true);
          expect(sent.map((r) => r.term)).toEqual(terms(50));
          expect(vi.getTimerCount()).toBe(0);
        });

        it('sends a request whose slot is open however little of the budget is left', async () => {
          const sent = serve((request) =>
            request.term === 'slow' ? answerAfter(49_700, page())() : hang(request),
          );
          const s = make();
          const ctx = createMockContext();

          const slow = await advanceUntilSettled(count(s, 'slow', ctx));
          const last = await advanceUntilSettled(count(s, 'last', ctx));

          expect(slow.value).toBe(0);
          expect(sent.map((r) => [r.term, r.at])).toEqual([
            ['slow', 0],
            ['last', 49_700],
          ]);
          expect(last).toMatchObject({
            at: 300,
            err: { code: JsonRpcErrorCode.Timeout, data: { ...deadline, path: '/studies' } },
          });
        });

        it('sends a retry that still has its place, and answers with it', async () => {
          let tries = 0;
          const sent = serve((request) =>
            request.term === 'subject' && ++tries === 1 ? jsonResponse(null, 503) : undefined,
          );
          const s = make();

          const subject = count(s, 'subject');
          const others = queue(s, 40);
          const outcome = await advanceUntilSettled(subject);
          await advanceUntilSettled(Promise.all(others));

          expect(outcome).toMatchObject({ at: 41_000, value: 0 });
          expect(sent.filter((r) => r.term === 'subject').map((r) => r.at)).toEqual([0, 41_000]);
        });

        it('ends a cancelled wait behind a full queue as RequestCancelled, spending no gap', async () => {
          const sent = serve();
          const s = make();
          const controller = new AbortController();

          const ahead = queue(s, 48);
          const leaving = count(s, 'leaving', createMockContext({ signal: controller.signal }));
          const last = count(s, 'last');
          await vi.advanceTimersByTimeAsync(500);
          controller.abort();

          expect(await leaving).toMatchObject({
            at: 500,
            err: { code: JsonRpcErrorCode.RequestCancelled },
          });
          await advanceUntilSettled(Promise.all([...ahead, last]));
          expect(sent.map((r) => r.term)).toEqual([...terms(48), 'last']);
          expect(sent.map((r) => r.at)).toEqual(everySecond(49));
        });
      });

      describe('a request that cannot be served in time', () => {
        it.each([60, 200])('is each one past the 50 that fit, of %i at once', async (calls) => {
          const sent = serve();
          // The server's own settings, retries and backoff included.
          const s = new ClinicalTrialsService({ ...testConfig, requestTimeoutMs: 30_000 });

          const outcomes = await advanceUntilSettled(Promise.all(queue(s, calls)));

          expect(sent.map((r) => r.term)).toEqual(terms(50));
          expect(sent.map((r) => r.at)).toEqual(everySecond(50));
          expect(outcomes.slice(0, 50).every((o) => o.value === 0)).toBe(true);
          for (const { at, err } of outcomes.slice(50)) {
            expect(at).toBe(0);
            expect(err).toMatchObject(refused(50));
            // Nothing else: the pacer's own reason and queue figures stay off the wire.
            expect(err?.data).toEqual(refused(50).data);
            expect(err?.message).toContain("This server's own request queue is full");
            expect(err?.message).toContain('this request was not sent');
            expect(err?.message).not.toContain('ClinicalTrials.gov');
          }
        });

        it('succeeds when every refused call waits retryAfter and asks again', async () => {
          serve();
          const s = make();
          const first = queue(s, 60);
          const turnedAway = await advanceUntilSettled(Promise.all(first.slice(50)));

          const waits = turnedAway.map((o) => Number(o.err?.data?.retryAfter) * 1000);
          expect(waits).toEqual(Array(10).fill(50_000));
          await vi.advanceTimersByTimeAsync(50_000);
          const again = await advanceUntilSettled(Promise.all(queue(s, 10, 'again')));

          expect(again.map((o) => [o.at, o.value])).toEqual(everySecond(10).map((at) => [at, 0]));
        });

        it('is one whose wait would leave under 500 ms of the budget for the answer', async () => {
          const sent = serve();
          const s = make();

          // The 51st place opens at 50 s: 499 ms before the first call's budget
          // ends, 500 ms before the second's.
          const ahead = queue(s, 50);
          await vi.advanceTimersByTimeAsync(499);
          const tooLate = count(s, 'too late');
          await vi.advanceTimersByTimeAsync(1);
          const inTime = count(s, 'in time');
          const outcomes = await advanceUntilSettled(Promise.all([tooLate, inTime]));
          await advanceUntilSettled(Promise.all(ahead));

          expect(outcomes).toMatchObject([
            { at: 0, err: refused(50) },
            { at: 49_500, value: 0 },
          ]);
          expect(sent.slice(50).map((r) => [r.term, r.at])).toEqual([['in time', 50_000]]);
        });

        it('keeps serving one call a second when calls arrive faster, refusing the rest on arrival', async () => {
          const sent = serve();
          const s = new ClinicalTrialsService({ ...testConfig, requestTimeoutMs: 30_000 });
          const arriving: Promise<Outcome>[] = [];
          for (let i = 0; i < 300; i++) {
            setTimeout(() => arriving.push(count(s, `${i}`)), i * 400);
          }
          await vi.advanceTimersByTimeAsync(300 * 400);
          const outcomes = await advanceUntilSettled(Promise.all(arriving));

          const served = outcomes.filter((o) => o.value === 0);
          const turnedAway = outcomes.filter((o) => o.err !== undefined);
          expect(outcomes).toHaveLength(300);
          expect(served).toHaveLength(sent.length);
          expect(sent.map((r) => r.at)).toEqual(everySecond(sent.length));
          const order = sent.map((r) => Number(r.term));
          expect(order).toEqual([...order].sort((a, b) => a - b));
          expect(Math.max(...served.map((o) => o.at))).toBeLessThanOrEqual(BUDGET_MS - 500);
          expect(turnedAway.length).toBeGreaterThan(100);
          for (const { at, err } of turnedAway) {
            expect(at).toBe(0);
            expect(err?.data).toEqual(refused(50).data);
          }
        });

        it('is still refused, never blamed on ClinicalTrials.gov, when late timers push its place past its call', async () => {
          const sent = serve();
          const restore = gapsRunLate(1);
          try {
            const s = make();
            const ahead = queue(s, 50);
            await vi.advanceTimersByTimeAsync(500);
            const late = count(s, 'late');
            // The refusal and the end of the budget fall due in one stalled turn
            // of the event loop, before either is read.
            await vi.advanceTimersByTimeAsync(49_499);
            vi.advanceTimersByTime(1000);

            expect(await late).toMatchObject({ err: refused(1) });
            await advanceUntilSettled(Promise.all(ahead));
          } finally {
            restore();
          }
          expect(sent.map((r) => r.term)).toEqual(terms(50));
        });
      });

      describe('a retry that cannot be served in time', () => {
        const outage = (lastError: string, lastStatus?: number) => ({
          code: JsonRpcErrorCode.ServiceUnavailable,
          data: {
            path: '/studies',
            lastError,
            ...(lastStatus === undefined ? {} : { lastStatus }),
            reason: 'upstream_unavailable',
          },
        });
        const gateway = (status: number) => ({
          code: JsonRpcErrorCode.Timeout,
          data: {
            path: '/studies',
            lastError: `Error: HTTP ${status}`,
            lastStatus: status,
            reason: 'upstream_timeout',
          },
        });
        const limited = {
          code: JsonRpcErrorCode.RateLimited,
          data: { path: '/studies', lastError: 'Error: HTTP 429', reason: 'rate_limited' },
        };
        /** What the attempt met, its answer, the code and data it earns, and the words that name it. */
        type Ended = [
          string,
          (request: Request) => unknown,
          { code: JsonRpcErrorCode; data: Record<string, unknown> },
          string,
        ];
        const dropped = [
          'ECONNRESET',
          'ETIMEDOUT',
          'UND_ERR_SOCKET',
          'UND_ERR_CONNECT_TIMEOUT',
        ].flatMap((code): Ended[] => [
          [`Bun's ${code}`, () => bunFetchError(code), outage(code), code],
          [`Node's ${code}`, () => nodeFetchError(code), outage(code), code],
        ]);

        it.each<Ended>([
          ['a 408', () => jsonResponse(null, 408), gateway(408), 'HTTP 408'],
          ['a 429', () => jsonResponse(null, 429), limited, 'HTTP 429'],
          ['a 500', () => jsonResponse(null, 500), outage('Error: HTTP 500', 500), 'HTTP 500'],
          ['a 502', () => jsonResponse(null, 502), outage('Error: HTTP 502', 502), 'HTTP 502'],
          ['a 503', () => jsonResponse(null, 503), outage('Error: HTTP 503', 503), 'HTTP 503'],
          ['a 504', () => jsonResponse(null, 504), gateway(504), 'HTTP 504'],
          [
            'an HTML page in a 200',
            () => htmlResponse('<html></html>'),
            outage('Error: API returned HTML instead of JSON'),
            'HTML instead of JSON',
          ],
          [
            'a 200 that does not parse',
            () => ({ ...textResponse('{"studies":[', 200), ok: true }),
            outage('Error: API returned a body that is not JSON'),
            'a body that is not JSON',
          ],
          [
            'a 200 of the wrong shape',
            () => jsonResponse({}),
            outage('Error: API returned JSON of an unexpected shape'),
            'JSON of an unexpected shape',
          ],
          [
            'its own timeout',
            hang,
            {
              code: JsonRpcErrorCode.Timeout,
              data: {
                path: '/studies',
                lastError: 'TimeoutError',
                timeoutMs: 2000,
                reason: 'upstream_timeout',
              },
            },
            '2000 ms',
          ],
          ...dropped,
        ])('ends at once for the reason of %s', async (_label, answer, ending, named) => {
          const sent = serve((request) =>
            request.term === 'subject' ? answer(request) : undefined,
          );
          const s = make(2000);

          const subject = count(s, 'subject');
          const others = queue(s, 49);
          const { at, err } = await advanceUntilSettled(subject);
          await advanceUntilSettled(Promise.all(others));

          expect(sent.filter((r) => r.term === 'subject')).toHaveLength(1);
          // The attempt's own time, then the one backoff of at most 62.5 ms.
          expect(at).toBeLessThanOrEqual((answer === hang ? 2000 : 0) + 63);
          expect(err?.code).toBe(ending.code);
          expect(err?.data).toEqual(ending.data);
          expect(err?.message).toContain(named);
          expect(err?.message).toContain("this server's own request queue");
          expect(err?.message).not.toMatch(/retries|every attempt|\b[03] retr/);
        });

        it('takes the reason of the last attempt that ran, not the first', async () => {
          const statuses = [503, 429];
          const sent = serve((request) =>
            request.term === 'subject' ? jsonResponse(null, statuses.shift()) : undefined,
          );
          const s = make();

          const subject = count(s, 'subject');
          const first = queue(s, 3);
          await vi.advanceTimersByTimeAsync(100);
          const rest = queue(s, 45, 'later');
          const { at, err } = await advanceUntilSettled(subject);
          await advanceUntilSettled(Promise.all([...first, ...rest]));

          expect(sent.filter((r) => r.term === 'subject').map((r) => r.at)).toEqual([0, 4000]);
          expect(at).toBeLessThanOrEqual(4063);
          expect(err).toMatchObject(limited);
          expect(err?.message).not.toMatch(/retries/);
        });

        it('keeps that reason when late timers push its place past its call', async () => {
          const jitter = vi.spyOn(Math, 'random').mockReturnValue(0.5);
          const restore = gapsRunLate(11);
          try {
            const sent = serve((request) =>
              request.term === 'subject' ? jsonResponse(null, 503) : undefined,
            );
            const s = make();
            const subject = count(s, 'subject');
            const others = queue(s, 48);
            await vi.advanceTimersByTimeAsync(49_499);
            vi.advanceTimersByTime(1000);

            expect(await subject).toMatchObject({ err: outage('Error: HTTP 503', 503) });
            await advanceUntilSettled(Promise.all(others));
            expect(sent.filter((r) => r.term === 'subject')).toHaveLength(1);
          } finally {
            restore();
            jitter.mockRestore();
          }
        });
      });

      describe('a request refused with nothing waiting ahead of it (#239)', () => {
        const spent = (path = '/studies') => ({
          code: JsonRpcErrorCode.Timeout,
          message:
            "This call's 50000 ms time budget ran out before its next request could be sent.",
          data: { ...deadline, path },
        });

        it('ends as retry_deadline_exceeded, never as a full queue', async () => {
          const s = make();
          serve();
          const [ctx] = await aged(s, 1499);
          const sent = serve();

          // The gap behind a request another call has just started is the one wait.
          const other = count(s, 'other');
          const last = await count(s, 'last', ctx);
          await other;

          expect(last).toMatchObject({ at: 0, err: spent() });
          expect(last.err?.data).toEqual(spent().data);
          expect(sent.map((r) => r.term)).toEqual(['other']);
        });

        it('is sent when the slot leaves the 500 ms reserve', async () => {
          const s = make();
          serve();
          const [ctx] = await aged(s, 1500);
          const sent = serve();

          const other = count(s, 'other');
          const last = await advanceUntilSettled(count(s, 'last', ctx));
          await other;

          expect(last).toEqual({ at: 1000, value: 0 });
          expect(sent.map((r) => r.term)).toEqual(['other', 'last']);
        });

        it('stays request_queue_full while another request waits', async () => {
          const s = make();
          serve();
          const [ctx] = await aged(s, 1499);
          serve();

          const others = queue(s, 2, 'other');
          const last = await count(s, 'last', ctx);
          await advanceUntilSettled(Promise.all(others));

          expect(last).toMatchObject({ at: 0, err: refused(2) });
          expect(last.err?.message).toContain("This server's own request queue is full");
        });

        it.each([
          [503, JsonRpcErrorCode.ServiceUnavailable, 'upstream_unavailable'],
          [504, JsonRpcErrorCode.Timeout, 'upstream_timeout'],
          [429, JsonRpcErrorCode.RateLimited, 'rate_limited'],
        ])(
          'keeps the reason of the attempt before a refused retry, and names the budget: HTTP %i',
          async (status, code, reason) => {
            const s = make();
            serve();
            const [ctx] = await aged(s, 1200);
            const sent = serve(() => jsonResponse(null, status));

            const { at, err } = await advanceUntilSettled(count(s, 'last', ctx));

            expect(sent).toHaveLength(1);
            // The one backoff, of at most 12.5 ms.
            expect(at).toBeLessThanOrEqual(13);
            expect(err).toMatchObject({ code, data: { path: '/studies', reason } });
            expect(err?.data).not.toHaveProperty('retryAfter');
            expect(err?.message).toBe(
              `ClinicalTrials.gov answered /studies with HTTP ${status}, and the call's 50000 ms time budget ran out before another attempt could be sent.`,
            );
          },
        );

        it.each(indexed)(
          'ends the call that needed the field index, its names never sent unchecked: %s',
          async (_label, call) => {
            const s = make();
            serve();
            const [ctx] = await aged(s, 1400);
            const sent = serve();

            const other = count(s, 'other');
            const last = await track(call(s, ctx));
            await other;

            expect(last).toMatchObject({ at: 0, err: spent('/studies/metadata') });
            await vi.advanceTimersByTimeAsync(2000);
            expect(sent.map((r) => r.term)).toEqual(['other']);
          },
        );

        it.each(reads)(
          'leaves a call that joined the refused read to ask on its own budget: $name',
          async ({ route, path, prepare, call }) => {
            const s = await prepare();
            const [ctx] = await aged(s, 1400);
            const sent = serve();

            const other = count(s, 'other');
            // One turn of the event loop: the second call joins the read before its refusal is known.
            const last = track(call(s, ctx));
            const joiner = track(call(s, createMockContext()));
            await advanceUntilSettled(Promise.all([other, last, joiner]));

            expect(await last).toMatchObject({ at: 0, err: spent(path) });
            expect((await joiner).err).toBeUndefined();
            // The other call's count, the joiner's read, and the joiner's own request.
            expect(sent.map((r) => r.at)).toEqual([0, 1000, 2000]);
            expect(sent[1]?.route).toBe(route);
          },
        );
      });

      describe('a reference read behind the queue', () => {
        it('checks the names of a search that joins a field-index read queued before it', async () => {
          const sent = serve();
          const s = make();

          const ahead = queue(s, 55);
          const opener = track(
            s.searchStudies({ queryTerm: 'opener', fields: ['NCTId'] }, createMockContext()),
          );
          await vi.advanceTimersByTimeAsync(15_000);
          const joiner = await advanceUntilSettled(
            track(
              s.searchStudies(
                { queryTerm: 'joiner', fields: ['overallstatus'] },
                createMockContext(),
              ),
            ),
          );
          await advanceUntilSettled(Promise.all(ahead));

          expect(await opener).toMatchObject({ at: 0, err: refused(50, '/studies/metadata') });
          expect(joiner.err).toBeUndefined();
          expect(
            sent.filter((r) => r.term === 'joiner').map((r) => [r.at, r.params.get('fields')]),
          ).toEqual([[51_000, 'OverallStatus']]);
        });

        it.each(indexed)('ends the call when the queue refuses it: %s', async (_label, call) => {
          const sent = serve();
          const s = make();
          const ahead = queue(s, 50);

          const outcome = await advanceUntilSettled(track(call(s, createMockContext())));
          await advanceUntilSettled(Promise.all(ahead));

          expect(outcome).toMatchObject({ at: 0, err: refused(50, '/studies/metadata') });
          expect(sent.map((r) => r.term)).toEqual(terms(50));
        });

        it.each(indexed)(
          'answers a joined call with budget left when its opener is refused: %s',
          async (_label, call) => {
            const sent = serve();
            const restore = gapsRunLate(1);
            try {
              const s = make();
              const ahead = queue(s, 50);
              await vi.advanceTimersByTimeAsync(500);
              const opener = track(
                s.searchStudies({ queryTerm: 'opener', fields: ['NCTId'] }, createMockContext()),
              );
              await vi.advanceTimersByTimeAsync(15_000);
              const joiner = track(call(s, createMockContext()));
              await advanceUntilSettled(Promise.all([...ahead, opener, joiner]));

              expect(await opener).toMatchObject({ err: refused(1, '/studies/metadata') });
              expect((await joiner).err).toBeUndefined();
            } finally {
              restore();
            }
            expect(sent.slice(0, 50).map((r) => r.term)).toEqual(terms(50));
            // One read for the joiner, asked for after the opener's was refused.
            expect(sent.filter((r) => r.route === 'index')).toHaveLength(1);
            expect(sent[50]?.route).toBe('index');
          },
        );

        it('reads the index afresh for the next call after a refusal', async () => {
          const sent = serve();
          const s = make();
          await Promise.all([
            advanceUntilSettled(Promise.all(queue(s, 50))),
            track(s.searchStudies({ fields: ['overallstatus'] }, createMockContext())),
          ]);
          await vi.advanceTimersByTimeAsync(1000);

          await advanceUntilSettled(
            s.searchStudies({ queryTerm: 'next', fields: ['overallstatus'] }, createMockContext()),
          );

          expect(sent.slice(50).map((r) => [r.route, r.params.get('fields')])).toEqual([
            ['index', null],
            ['studies', 'OverallStatus'],
          ]);
        });

        /** A second-tier read is the second request of a call that first waited for the index. */
        it.each([
          [
            'a sort',
            (s: ClinicalTrialsService) =>
              s.searchStudies(
                { queryTerm: 'subject', sort: 'numlocations:desc' },
                createMockContext(),
              ),
          ],
          [
            'value statistics',
            (s: ClinicalTrialsService) => s.getFieldValues(['numlocations'], createMockContext()),
          ],
          [
            'AREA[] names',
            async (s: ClinicalTrialsService) =>
              (await s.getAreaIndex(createMockContext()))?.extended?.(),
          ],
        ])('waits only as long as the call that starts it: %s', async (_label, call) => {
          const sent = serve();
          const s = make();
          standing(s, 30);

          const outcome = await advanceUntilSettled(track(call(s)));

          // The index arrives at 30 s, with 30 more ahead and 20 s of budget left.
          expect(outcome).toMatchObject({ at: 30_000, err: refused(31, '/studies/metadata') });
          expect(sent.filter((r) => r.route !== 'studies').map((r) => r.route)).toEqual(['index']);
          expect(sent.some((r) => r.term === 'subject')).toBe(false);
        });

        it('asks again on a joined call’s own budget for a read refused on its opener’s', async () => {
          const sent = serve();
          const s = make();
          const ahead = queue(s, 36);
          const search = (queryTerm: string) =>
            track(s.searchStudies({ queryTerm, sort: 'numlocations:desc' }, createMockContext()));
          const opener = search('opener');
          await vi.advanceTimersByTimeAsync(1000);
          const behind = queue(s, 14, 'behind');
          await vi.advanceTimersByTimeAsync(24_000);
          const joiner = search('joiner');

          await advanceUntilSettled(Promise.all([...ahead, ...behind, opener, joiner]));

          // Both hold the index at 36 s, with 14 requests ahead: 14 s of the
          // opener's budget is left and 39 s of the joiner's.
          expect(await opener).toMatchObject({
            at: 36_000,
            err: refused(15, '/studies/metadata'),
          });
          expect(await joiner).toMatchObject({ at: 28_000, value: { studies: [] } });
          expect(sent.slice(-3).map((r) => [r.at, r.route, r.term, r.params.get('sort')])).toEqual([
            [51_000, 'index-only', null, null],
            [52_000, 'areas', null, null],
            [53_000, 'studies', 'joiner', 'NumLocations:desc'],
          ]);
        });

        it('refuses only the opener of a second-tier read that calls with budget left share', async () => {
          initClinicalTrialsService();
          const s = getClinicalTrialsService();
          serve();
          await advanceUntilSettled(s.searchFieldDefinitions('status', 1, createMockContext()));
          await vi.advanceTimersByTimeAsync(1000);
          const sent = serve();
          const restore = gapsRunLate(1);
          try {
            const ahead = queue(s, 50);
            await vi.advanceTimersByTimeAsync(500);
            const opener = runToolContract(getFieldValues, { fields: ['numlocations'] });
            await vi.advanceTimersByTimeAsync(15_000);
            const [values, search, raw, again] = await advanceUntilSettled(
              Promise.all([
                opener,
                runToolContract(searchStudies, { query: 'subject', sort: 'numlocations:desc' }),
                track(s.getFieldValues(['numlocations'], createMockContext())),
                track(s.getFieldValues(['numlocations'], createMockContext())),
              ]),
            );
            await advanceUntilSettled(Promise.all(ahead));

            // 2 s: the search's other second-tier read is still in the queue.
            expect(values.structuredContent).toMatchObject({
              error: {
                code: JsonRpcErrorCode.RateLimited,
                data: {
                  ...refused(2, '/studies/metadata').data,
                  recovery: { hint: RECOVERY_HINTS.request_queue_full },
                  retryable: true,
                },
              },
            });
            expect(search.isError).toBeFalsy();
            expect([raw.err, again.err]).toEqual([undefined, undefined]);
            expect(sent.filter((r) => r.route === 'index-only')).toHaveLength(1);
            expect(
              sent.filter((r) => r.route === 'studies').map((r) => [r.term, r.params.get('sort')]),
            ).toEqual([...terms(50).map((t) => [t, null]), ['subject', 'NumLocations:desc']]);
          } finally {
            restore();
          }
        });

        describe('a call that joins it (#240)', () => {
          it.each(reads)(
            'is judged on its own budget, the read staying queued for the rest: $name',
            async ({ route, path, prepare, call }) => {
              const s = await prepare();
              const [old] = await aged(s, 20_000);
              const sent = serve();
              const ahead = queue(s, 30);

              const opener = track(call(s, createMockContext()));
              const tooLate = await track(call(s, old));
              const inTime = track(call(s, createMockContext()));
              await advanceUntilSettled(Promise.all([...ahead, opener, inTime]));

              // 29 counts and the read wait behind the count that started: 31 s until they have drained.
              expect(tooLate).toMatchObject({ at: 0, err: refused(31, path) });
              expect(tooLate.err?.data).toEqual(refused(31, path).data);
              expect(tooLate.err?.message).toContain("This server's own request queue is full");
              expect((await opener).err).toBeUndefined();
              expect((await inTime).err).toBeUndefined();
              expect(sent.filter((r) => r.route === route).map((r) => r.at)).toEqual([30_000]);
              // The counts, the read, and one request for each call it answered.
              expect(sent).toHaveLength(33);
            },
          );

          it.each(reads)(
            'waits for a slot that leaves it the 500 ms reserve, and for none that leaves less: $name',
            async ({ path, prepare, call }) => {
              const s = await prepare();
              const [short, exact] = await aged(s, 30_499, 30_500);
              serve();
              const ahead = queue(s, 30);

              const opener = track(call(s, createMockContext()));
              const refusedJoiner = track(call(s, short));
              const waitingJoiner = track(call(s, exact));
              await advanceUntilSettled(
                Promise.all([...ahead, opener, refusedJoiner, waitingJoiner]),
              );

              expect(await refusedJoiner).toMatchObject({ at: 0, err: refused(31, path) });
              // Answered at 30 s; what is left of its budget then holds no place for its own request.
              expect((await waitingJoiner).at).toBe(30_000);
            },
          );

          it.each(reads)(
            'ends for its spent budget when nothing waits ahead of the read: $name',
            async ({ path, prepare, call }) => {
              const s = await prepare();
              const [old] = await aged(s, 1400);
              serve();

              const other = count(s, 'other');
              const opener = track(call(s, createMockContext()));
              const joiner = await track(call(s, old));
              await advanceUntilSettled(Promise.all([other, opener]));

              expect(joiner).toMatchObject({
                at: 0,
                err: { code: JsonRpcErrorCode.Timeout, data: { ...deadline, path } },
              });
              expect(joiner.err?.message).toBe(
                "This call's 50000 ms time budget ran out before its next request could be sent.",
              );
              expect((await opener).err).toBeUndefined();
            },
          );

          it.each(reads)(
            'keeps the read in its place when the call that queued it is cancelled: $name',
            async ({ route, path, prepare, call }) => {
              const s = await prepare();
              const [old] = await aged(s, 20_000);
              const sent = serve();
              const ahead = queue(s, 30);
              const controller = new AbortController();

              const opener = track(call(s, createMockContext({ signal: controller.signal })));
              const before = track(call(s, createMockContext()));
              await vi.advanceTimersByTimeAsync(500);
              controller.abort();
              const tooLate = await track(call(s, old));
              const after = track(call(s, createMockContext()));
              await advanceUntilSettled(Promise.all([...ahead, before, after]));

              expect(await opener).toMatchObject({
                at: 500,
                err: { code: JsonRpcErrorCode.RequestCancelled },
              });
              expect(tooLate).toMatchObject({ at: 0, err: refused(31, path) });
              expect((await before).err).toBeUndefined();
              expect((await after).err).toBeUndefined();
              expect(sent.filter((r) => r.route === route).map((r) => r.at)).toEqual([30_000]);
              expect(sent).toHaveLength(33);
            },
          );

          it.each(reads)(
            'is judged on the slot the read has once a request ahead of it is cancelled: $name',
            async ({ route, path, prepare, call }) => {
              const s = await prepare();
              const [short, exact] = await aged(s, 29_499, 29_500);
              const sent = serve();
              const ahead = queue(s, 29);
              const controller = new AbortController();
              const leaving = count(s, 'leaving', createMockContext({ signal: controller.signal }));
              const opener = track(call(s, createMockContext()));
              await vi.advanceTimersByTimeAsync(0);
              controller.abort();
              await leaving;

              const refusedJoiner = track(call(s, short));
              const waitingJoiner = track(call(s, exact));
              await advanceUntilSettled(
                Promise.all([...ahead, opener, refusedJoiner, waitingJoiner]),
              );

              expect(await refusedJoiner).toMatchObject({ at: 0, err: refused(30, path) });
              expect((await waitingJoiner).at).toBe(29_000);
              expect(sent.filter((r) => r.route === route).map((r) => r.at)).toEqual([29_000]);
            },
          );

          it.each(reads)(
            'is never refused over a read already sent, and waits for it to the end of its budget: $name',
            async ({ route, prepare, call }) => {
              const s = await prepare();
              const [old] = await aged(s, 2500);
              const sent = serve((request) =>
                request.route === route ? hang(request) : undefined,
              );

              const opener = track(call(s, createMockContext()));
              await vi.advanceTimersByTimeAsync(0);
              expect(sent.map((r) => r.route)).toEqual([route]);
              const ahead = queue(s, 40);
              const joiner = await advanceUntilSettled(track(call(s, old)));
              await advanceUntilSettled(Promise.all([opener, ...ahead]));

              expect(joiner).toMatchObject({ at: 2500, err: { data: deadline } });
              expect(joiner.err?.message).toContain('ClinicalTrials.gov did not answer');
              expect(sent.filter((r) => r.route === route)).toHaveLength(1);
            },
          );

          it.each(reads)(
            'asks for nothing once cancelled, when the read it waited on is refused: $name',
            async ({ route, prepare, call }) => {
              const s = await prepare();
              const sent = serve();
              const restore = gapsRunLate(1);
              try {
                const ahead = queue(s, 50);
                await vi.advanceTimersByTimeAsync(500);
                const opener = track(call(s, createMockContext()));
                await vi.advanceTimersByTimeAsync(15_000);
                const controller = new AbortController();
                const joiner = track(call(s, createMockContext({ signal: controller.signal })));
                await vi.advanceTimersByTimeAsync(1000);
                controller.abort();
                await advanceUntilSettled(Promise.all([...ahead, opener, joiner]));
                await vi.advanceTimersByTimeAsync(5000);

                expect((await opener).err?.data).toMatchObject({ reason: 'request_queue_full' });
                expect((await joiner).err?.code).toBe(JsonRpcErrorCode.RequestCancelled);
              } finally {
                restore();
              }
              expect(sent.filter((r) => r.route === route)).toEqual([]);
            },
          );

          it.each(reads)(
            'is refused or answered by its own budget, of 40 that join in one turn: $name',
            async ({ route, path, prepare, call }) => {
              const s = await prepare();
              // 5 s to 44 s of budget left, a second apart.
              const joining = await aged(
                s,
                ...Array.from({ length: 40 }, (_, i) => 5000 + i * 1000),
              );
              const sent = serve();
              const ahead = queue(s, 20);

              const opener = track(call(s, createMockContext()));
              const outcomes = await advanceUntilSettled(
                Promise.all(joining.map((ctx) => track(call(s, ctx)))),
              );
              await advanceUntilSettled(Promise.all([...ahead, opener]));

              // The slot opens in 20 s, so a call needs 20.5 s: the 16 with 5 to 20 s left go without.
              for (const outcome of outcomes.slice(0, 16)) {
                expect(outcome).toMatchObject({ at: 0, err: refused(21, path) });
              }
              expect(outcomes.slice(16).every((o) => o.at >= 20_000)).toBe(true);
              expect((await opener).err).toBeUndefined();
              expect(sent.filter((r) => r.route === route).map((r) => r.at)).toEqual([20_000]);
            },
          );

          it.each(reads)(
            'is told the seconds the queue takes, calls refused in the same turn aside: $name',
            async ({ path, prepare, call }) => {
              const s = await prepare();
              const sent = serve();

              const counts = queue(s, 55);
              const joining = Array.from({ length: 5 }, () => track(call(s, createMockContext())));
              const outcomes = await advanceUntilSettled(Promise.all([...counts, ...joining]));

              expect(outcomes.slice(0, 50).every((o) => o.value === 0)).toBe(true);
              for (const outcome of outcomes.slice(50, 55)) {
                expect(outcome).toMatchObject({ at: 0, err: refused(50) });
              }
              for (const outcome of outcomes.slice(55)) {
                expect(outcome).toMatchObject({ at: 0, err: refused(50, path) });
              }
              expect(sent).toHaveLength(50);
            },
          );
        });

        it('still fails open when the read was sent and failed', async () => {
          const sent = serve((request) =>
            request.route === 'index' ? jsonResponse(null, 503) : undefined,
          );
          const s = make();
          const ahead = queue(s, 10);

          const outcome = await advanceUntilSettled(
            track(
              s.searchStudies(
                { queryTerm: 'subject', fields: ['overallstatus'] },
                createMockContext(),
              ),
            ),
          );
          await Promise.all(ahead);

          expect(outcome.err).toBeUndefined();
          expect(sent.slice(10).map((r) => [r.at, r.route, r.params.get('fields')])).toEqual([
            [10_000, 'index', null],
            [11_000, 'studies', 'overallstatus'],
          ]);
        });

        it('refuses a field search whose own read, after the shared one failed, has no place', async () => {
          const sent = serve((request) =>
            request.route === 'index' ? jsonResponse(null, 503) : undefined,
          );
          const s = make();
          standing(s, 40);

          const outcome = await advanceUntilSettled(
            track(s.searchFieldDefinitions('status', 5, createMockContext())),
          );

          expect(outcome).toMatchObject({ at: 40_000, err: refused(41, '/studies/metadata') });
          expect(sent.filter((r) => r.route === 'index')).toHaveLength(1);
        });
      });

      describe('a lookup that only words a suggestion', () => {
        const parseError = (cause: string) => `Error parsing query in advanced filter: ${cause}`;
        const PHASES = '`protocolSection.designModule.phases`';
        const NCT_ID = 'protocolSection.identificationModule.nctId';

        it.each([
          ['an unknown name', 'Unknown area name: `numlocation`', 'field_invalid'],
          ['an enum value', `Allowed values for enum field ${PHASES} are \`NA\``, 'enum_invalid'],
          ['a RANGE[]', `RANGE is not supported for nct field ${NCT_ID}`, 'field_invalid'],
          ['a DISTANCE[]', `DISTANCE is not supported for nct field ${NCT_ID}`, 'field_invalid'],
        ])('refused, leaves the rejection of %s standing', async (_label, cause, reason) => {
          const sent = serve((request) =>
            request.term === 'subject' ? textResponse(parseError(cause)) : undefined,
          );
          const s = make();

          const subject = count(s, 'subject');
          const others = queue(s, 49);
          const outcome = await advanceUntilSettled(subject);
          await advanceUntilSettled(Promise.all(others));

          expect(outcome).toMatchObject({
            at: 0,
            err: { code: JsonRpcErrorCode.ValidationError, data: { reason } },
          });
          expect(sent.map((r) => r.route)).toEqual(Array(50).fill('studies'));
        });

        it('keeps the suggestions of the tier it could read when the queue refuses the next', async () => {
          const s = await warm();
          serve((request) =>
            request.term === 'subject'
              ? textResponse(parseError('Unknown area name: `OverallStatuses`'))
              : undefined,
          );

          const subject = count(s, 'subject');
          const others = queue(s, 49);
          const outcome = await advanceUntilSettled(subject);
          await advanceUntilSettled(Promise.all(others));

          expect(outcome).toMatchObject({
            at: 0,
            err: {
              data: {
                reason: 'field_invalid',
                suggestions: { OverallStatuses: expect.arrayContaining(['OverallStatus']) },
              },
            },
          });
        });
      });

      describe('through the tools, at the default settings', () => {
        const eligible = {
          age: 55,
          sex: 'ALL' as const,
          conditions: ['diabetes'],
          location: { country: 'United States' },
        };
        /** One call of each tool, every name in a spelling the field index corrects. */
        const tools: ((i: number) => ReturnType<typeof runToolContract>)[] = [
          (i) => runToolContract(getStudyCount, { query: `q${i}` }),
          (i) => runToolContract(searchStudies, { query: `q${i}`, fields: ['overallstatus'] }),
          () => runToolContract(getStudy, { nctId: 'NCT03722472' }),
          () => runToolContract(getStudyResults, { nctIds: ['NCT03722472', 'NCT05956821'] }),
          () => runToolContract(getFieldValues, { fields: ['overallstatus'] }),
          () => runToolContract(getFieldDefinitions, { mode: 'search', query: 'status' }),
          () => runToolContract(findEligible, eligible),
        ];

        interface Failure {
          code: number;
          data: Record<string, unknown>;
          message: string;
        }
        const failureOf = (result: Awaited<ReturnType<typeof runToolContract>>) =>
          result.isError ? (result.structuredContent as { error: Failure }).error : undefined;

        it.each([
          ['a cold process', false],
          ['a process with its field index loaded', true],
        ])('answers or refuses each of 200 calls at once, on %s', async (_label, loaded) => {
          initClinicalTrialsService();
          if (loaded) {
            serve();
            await advanceUntilSettled(
              getClinicalTrialsService().searchFieldDefinitions('status', 1, createMockContext()),
            );
            await vi.advanceTimersByTimeAsync(1000);
          }
          const sent = serve();
          const origin = Date.now();

          const outcomes = await advanceUntilSettled(
            Promise.all(
              Array.from({ length: 200 }, async (_, i) => {
                const result = await tools[i % tools.length]!(i);
                return { at: Date.now() - origin, result };
              }),
            ),
          );

          expect(sent.map((r) => r.at)).toEqual(everySecond(sent.length));
          expect(sent).toHaveLength(50);
          // No name leaves unchecked, whatever the queue did to the read behind it.
          expect(sent.map((r) => r.params.get('fields'))).not.toContain('overallstatus');
          const answered = outcomes.filter((o) => !o.result.isError);
          const turnedAway = outcomes.filter((o) => o.result.isError);
          expect(answered.length).toBeGreaterThan(30);
          expect(turnedAway.length).toBeGreaterThan(100);
          const asked = new Set([0, ...sent.map((r) => r.at)]);
          for (const { at, result } of turnedAway) {
            const { code, data, message } = failureOf(result)!;
            // Refused as it asked — on arrival, or as the request before it was
            // answered — and told the seconds until the queue of 50 has drained.
            expect(asked.has(at)).toBe(true);
            expect(code).toBe(JsonRpcErrorCode.RateLimited);
            expect(data).toEqual({
              path: expect.stringMatching(/^\/st/),
              reason: 'request_queue_full',
              recovery: { hint: RECOVERY_HINTS.request_queue_full },
              retryAfter: 50 - at / 1000,
              retryable: true,
            });
            const text = readMarkdown((result.content as { text: string }[])[0]!.text);
            expect(text).toContain(message);
            expect(text).toContain(`Recovery: ${RECOVERY_HINTS.request_queue_full}`);
            expect(text).toContain(
              `(reason request_queue_full · retryable · retry after ${data.retryAfter} s)`,
            );
          }
        });

        it('refuses a search as it joins an index-only read whose slot opens past its budget (#240)', async () => {
          initClinicalTrialsService();
          const sent = serve();
          const origin = Date.now();
          const timed = async (call: ReturnType<typeof runToolContract>) => {
            const result = await call;
            return { at: Date.now() - origin, result };
          };
          const counts = (n: number, name: string) =>
            Array.from({ length: n }, (_, i) =>
              runToolContract(getStudyCount, { query: `${name}${i}` }),
            );

          const first = counts(30, 'first');
          const search = timed(
            runToolContract(searchStudies, { fields: ['NCTId'], sort: 'numlocations:desc' }),
          );
          await vi.advanceTimersByTimeAsync(15_000);
          const area = timed(
            runToolContract(getStudyCount, { advancedFilter: 'AREA[numlocations]RANGE[1, 5]' }),
          );
          await vi.advanceTimersByTimeAsync(1000);
          const rest = counts(22, 'rest');
          await advanceUntilSettled(Promise.all([...first, search, area, ...rest]));

          const { at, result } = await search;
          expect(at).toBe(30_000);
          expect(failureOf(result)).toMatchObject(refused(25, '/studies/metadata'));
          expect((await area).result.isError).toBeFalsy();
          expect(sent.filter((r) => r.route === 'index-only').map((r) => r.at)).toEqual([53_000]);
        });

        it('ends a call of one tool alone on the server for its spent budget, not a full queue (#239)', async () => {
          const slow = [29_000, 19_900];
          const refusal = textResponse('Item 1 in parameter `filter.ids` has incorrect format');
          const sent = serve(() => answerAfter(slow.shift() ?? 0, refusal)());
          initClinicalTrialsService();

          const result = await advanceUntilSettled(
            runToolContract(getStudyResults, {
              nctIds: ['NCT00000001', 'NCT00000002', 'NCT00000003', 'NCT03722472'],
            }),
          );

          expect(sent.map((r) => r.at)).toEqual([0, 29_000, 48_900]);
          expect(failureOf(result)).toEqual({
            code: JsonRpcErrorCode.Timeout,
            message:
              "This call's 50000 ms time budget ran out before its next request could be sent.",
            data: {
              ...deadline,
              path: '/studies',
              recovery: { hint: RECOVERY_HINTS.retry_deadline_exceeded },
              retryable: true,
            },
          });
          const text = readMarkdown((result.content as { text: string }[])[0]!.text);
          expect(text).toContain(
            "This call's 50000 ms time budget ran out before its next request could be sent.",
          );
          expect(text).toContain(`Recovery: ${RECOVERY_HINTS.retry_deadline_exceeded}`);
          expect(text).toContain('reason retry_deadline_exceeded');
          expect(JSON.stringify(result)).not.toContain('pacer_shed');
        });

        /** Each tool's call, and whether it sends another request after one is answered. */
        const everyTool: [string, () => ReturnType<typeof runToolContract>, boolean][] = [
          [
            'clinicaltrials_search_studies',
            () => runToolContract(searchStudies, { query: 'subject', fields: ['overallstatus'] }),
            true,
          ],
          [
            'clinicaltrials_get_study_record',
            () => runToolContract(getStudy, { nctId: 'NCT03722472' }),
            false,
          ],
          [
            'clinicaltrials_get_study_results',
            () => runToolContract(getStudyResults, { nctIds: ['NCT00000000', 'NCT03722472'] }),
            true,
          ],
          [
            'clinicaltrials_get_field_values',
            () => runToolContract(getFieldValues, { fields: ['overallstatus'] }),
            true,
          ],
          [
            'clinicaltrials_get_field_definitions',
            () => runToolContract(getFieldDefinitions, { mode: 'overview' }),
            false,
          ],
          [
            'clinicaltrials_get_study_count',
            () =>
              runToolContract(getStudyCount, { advancedFilter: 'AREA[overallstatus]COMPLETED' }),
            true,
          ],
          [
            'clinicaltrials_find_eligible',
            () =>
              runToolContract(findEligible, { ...eligible, query: 'AREA[overallstatus]COMPLETED' }),
            true,
          ],
        ];

        it.each(everyTool.filter(([, , chained]) => chained))(
          'reads a spent budget as retry_deadline_exceeded: %s',
          async (_tool, run) => {
            serve((request) =>
              request.params.get('filter.ids')?.includes('NCT00000000')
                ? textResponse('Item 1 in parameter `filter.ids` has incorrect format')
                : undefined,
            );
            initClinicalTrialsService();
            // Its first request starts at 49 s, and the next would have to wait a gap.
            queue(getClinicalTrialsService(), 49);

            const result = await advanceUntilSettled(run());

            expect(failureOf(result)).toMatchObject({
              code: JsonRpcErrorCode.Timeout,
              message:
                "This call's 50000 ms time budget ran out before its next request could be sent.",
              data: {
                ...deadline,
                recovery: { hint: RECOVERY_HINTS.retry_deadline_exceeded },
                retryable: true,
              },
            });
            expect(failureOf(result)?.data).not.toHaveProperty('retryAfter');
          },
        );

        it.each(
          everyTool.flatMap(([tool, run]) =>
            (
              [
                [503, JsonRpcErrorCode.ServiceUnavailable, 'upstream_unavailable'],
                [504, JsonRpcErrorCode.Timeout, 'upstream_timeout'],
                [429, JsonRpcErrorCode.RateLimited, 'rate_limited'],
              ] as const
            ).map(([status, code, reason]) => ({ tool, run, status, code, reason })),
          ),
        )(
          'reads a refused retry as its last attempt did: $tool, HTTP $status',
          async ({ run, status, code, reason }) => {
            initClinicalTrialsService();
            const s = getClinicalTrialsService();
            serve();
            // Loaded first, since a call goes on without an index it asked for and could not read.
            await advanceUntilSettled(s.searchFieldDefinitions('status', 1, createMockContext()));
            await vi.advanceTimersByTimeAsync(1000);
            serve((request) =>
              request.term?.startsWith('ahead') ? undefined : jsonResponse(null, status),
            );
            const jitter = vi.spyOn(Math, 'random').mockReturnValue(0);
            try {
              // Its request starts at 49 s with 1 s of budget left: the retry, 750 ms on, would need 250 ms more.
              queue(s, 49);
              const result = await advanceUntilSettled(run());

              expect(failureOf(result)).toMatchObject({
                code,
                message: expect.stringMatching(
                  new RegExp(
                    `^ClinicalTrials\\.gov answered /st\\S+ with HTTP ${status}, and the call's 50000 ms time budget ran out before another attempt could be sent\\.$`,
                  ),
                ),
                data: { reason, recovery: { hint: RECOVERY_HINTS[reason] }, retryable: true },
              });
            } finally {
              jitter.mockRestore();
            }
          },
        );

        /** Calls of several requests, the first of which is served. */
        const chains: [string, Route, () => ReturnType<typeof runToolContract>][] = [
          [
            'the search of clinicaltrials_find_eligible behind an AREA[] name in query',
            'index',
            () =>
              runToolContract(findEligible, { ...eligible, query: 'AREA[overallstatus]COMPLETED' }),
          ],
          [
            'the batch clinicaltrials_get_study_results re-sends without a refused ID',
            'studies',
            () => runToolContract(getStudyResults, { nctIds: ['NCT00000000', 'NCT03722472'] }),
          ],
          [
            'the search behind a field index',
            'index',
            () => runToolContract(searchStudies, { query: 'subject', fields: ['overallstatus'] }),
          ],
        ];

        it.each(chains)('ends the call at %s when it has no place', async (_label, first, run) => {
          const sent = serve((request) =>
            request.params.get('filter.ids')?.includes('NCT00000000')
              ? textResponse('Item 1 in parameter `filter.ids` has incorrect format')
              : undefined,
          );
          initClinicalTrialsService();
          standing(getClinicalTrialsService(), 40);
          const origin = Date.now();

          const result = await advanceUntilSettled(run());

          expect(Date.now() - origin).toBe(40_000);
          expect(failureOf(result)).toMatchObject(refused(41));
          const own = sent.filter((r) => !/^(ahead|behind)/.test(r.term ?? ''));
          expect(own.map((r) => [r.at, r.route])).toEqual([[40_000, first]]);
        });
      });
    });
  });
});

/**
 * A connection failure as Bun's fetch rejects with it: a TypeError carrying the
 * transport code itself. Measured against a loopback socket on Bun 1.4.4.
 */
function bunFetchError(code: string): Error {
  return Object.assign(new TypeError(`${code}: The socket connection was closed unexpectedly.`), {
    code,
  });
}

/**
 * The same failure as Node's fetch rejects with it: `TypeError: fetch failed`,
 * the transport code only on its cause. Measured against a loopback socket on
 * Node 26.
 */
function nodeFetchError(code: string): Error {
  return new TypeError('fetch failed', {
    cause: Object.assign(new Error(`read ${code}`), { code }),
  });
}

/** The log records a mock context captured. */
function logCallsOf(ctx: ReturnType<typeof createMockContext>) {
  return (ctx.log as unknown as { calls: Array<{ level: string; msg: string; data?: unknown }> })
    .calls;
}
