/**
 * @fileoverview End-to-end input normalization for statusFilter, phaseFilter,
 * fields, NCT IDs, AREA[] field names, and parameter-name aliases.
 * Each case runs a definition through its public contract boundary (input
 * parse → handler → output parse → format / error envelope) against the real
 * `ClinicalTrialsService` with `fetch` stubbed, and asserts the request URL the
 * service actually builds — the seam that includes the handler normalization,
 * the schema canonicalization, and the service's query construction and
 * enum_invalid translation together.
 * @module tests/mcp-server/tools/input-normalization
 */

import { createMockContext, runToolContract } from '@cyanheads/mcp-ts-core/testing';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { ServerConfig } from '@/config/server-config.js';
import {
  AREA_METADATA,
  INDEXED_METADATA,
  RECORD_METADATA,
  SEARCH_AREAS,
} from '../../helpers/area-metadata.js';
import { readMarkdown } from '../../helpers/commonmark.js';
import { nctIds as ids } from '../../helpers/nct-ids.js';

const { mockGetService } = vi.hoisted(() => ({ mockGetService: vi.fn() }));

vi.mock('@/services/clinical-trials/clinical-trials-service.js', async (importOriginal) => ({
  ...(await importOriginal<object>()),
  getClinicalTrialsService: mockGetService,
}));

import { studyResource } from '@/mcp-server/resources/definitions/study.resource.js';
import { findEligible } from '@/mcp-server/tools/definitions/find-eligible.tool.js';
import { getFieldValues } from '@/mcp-server/tools/definitions/get-field-values.tool.js';
import { getStudy } from '@/mcp-server/tools/definitions/get-study.tool.js';
import { getStudyCount } from '@/mcp-server/tools/definitions/get-study-count.tool.js';
import { getStudyResults } from '@/mcp-server/tools/definitions/get-study-results.tool.js';
import { searchStudies } from '@/mcp-server/tools/definitions/search-studies.tool.js';
import { RECOVERY_HINTS } from '@/mcp-server/tools/utils/recovery-hints.js';
import { ClinicalTrialsService } from '@/services/clinical-trials/clinical-trials-service.js';
import type { FieldNode } from '@/services/clinical-trials/types.js';

const mockFetch = vi.fn();
vi.stubGlobal('fetch', mockFetch);

const config: ServerConfig = {
  apiBaseUrl: 'https://test.api/v2',
  requestTimeoutMs: 5000,
  maxPageSize: 200,
};

const jsonResponse = (body: unknown) => ({
  ok: true,
  status: 200,
  statusText: 'OK',
  headers: new Headers({ 'content-type': 'application/json' }),
  json: () => Promise.resolve(body),
  text: () => Promise.resolve(JSON.stringify(body)),
});

/** Verbatim shape of the upstream answer to an unrecognized overallStatus value. */
const enumRejection = (value: string) => ({
  ok: false,
  status: 400,
  statusText: 'HTTP 400',
  headers: new Headers({ 'content-type': 'text/plain' }),
  json: () => Promise.reject(new Error('Not JSON')),
  text: () => Promise.resolve(`Invalid value in parameter \`overallStatus\`: \`${value}\``),
});

const study = (nctId: string) => ({
  protocolSection: { identificationModule: { nctId, briefTitle: `Study ${nctId}` } },
  hasResults: false,
});

/** Every URL the service fetched, in order. */
const fetchedUrls = () => mockFetch.mock.calls.map((c) => new URL(String(c[0])));

const text = (result: { content: unknown }) =>
  (result.content as Array<{ type: string; text?: string }>).map((b) => b.text ?? '').join('\n');

/** content[] as a CommonMark reader sees it — error and hint text arrive Markdown-encoded. */
const seenText = (result: { content: unknown }) => readMarkdown(text(result));

/** Run with fake timers standing in for the pacer's one-second gaps between request starts. */
async function throttled<T>(run: () => Promise<T>): Promise<T> {
  vi.useFakeTimers();
  try {
    const pending = run();
    await vi.advanceTimersByTimeAsync(10_000);
    return await pending;
  } finally {
    vi.useRealTimers();
  }
}

beforeEach(() => {
  mockFetch.mockReset();
  // A fresh instance per test keeps its 1 req/sec pacer from ever waiting:
  // each test issues its first request against a zeroed clock.
  mockGetService.mockReturnValue(
    new ClinicalTrialsService(config, { maxRetries: 0, validateFieldsLocally: false }),
  );
});

describe('statusFilter reaches upstream canonicalized', () => {
  it('search_studies sends a spaced lowercase status as the canonical enum', async () => {
    mockFetch.mockResolvedValue(jsonResponse({ studies: [], totalCount: 0 }));
    const result = await runToolContract(searchStudies, { statusFilter: 'active not recruiting' });

    expect(result.isError).toBeFalsy();
    expect(fetchedUrls()[0]?.searchParams.get('filter.overallStatus')).toBe(
      'ACTIVE_NOT_RECRUITING',
    );
  });

  it('get_study_count sends every entry of a mixed-case list canonicalized and pipe-joined', async () => {
    mockFetch.mockResolvedValue(jsonResponse({ studies: [], totalCount: 64958 }));
    const result = await runToolContract(getStudyCount, {
      statusFilter: ['recruiting', 'Not-Yet-Recruiting'],
    });

    expect(result.structuredContent).toMatchObject({ totalCount: 64958 });
    expect(fetchedUrls()[0]?.searchParams.get('filter.overallStatus')).toBe(
      'RECRUITING|NOT_YET_RECRUITING',
    );
  });

  /** Answers as upstream does: 400 naming the first `,`/`|` piece that is no status, else one match. */
  const answerStatusFilter = () =>
    mockFetch.mockImplementation((url: unknown) => {
      const sent = new URL(String(url)).searchParams.get('filter.overallStatus') ?? 'RECRUITING';
      const known = new Set(['RECRUITING', 'COMPLETED', 'ACTIVE_NOT_RECRUITING', 'UNKNOWN']);
      const bad = sent.split(/[,|]/).find((piece) => !known.has(piece));
      return Promise.resolve(
        bad === undefined
          ? jsonResponse({ studies: [study('NCT00000001')], totalCount: 1 })
          : enumRejection(bad),
      );
    });

  it.each([
    ['search_studies', searchStudies],
    ['get_study_count', getStudyCount],
  ] as const)(
    '%s fails ["Active","not recruiting"] as enum_invalid naming ACTIVE',
    async (_name, def) => {
      answerStatusFilter();
      const result = await runToolContract(
        def as typeof searchStudies,
        { statusFilter: ['Active', 'not recruiting'] },
        { context: { errors: def.errors } },
      );

      expect(fetchedUrls()[0]?.searchParams.get('filter.overallStatus')).toBe(
        'ACTIVE|NOT_RECRUITING',
      );
      expect(result.structuredContent).toMatchObject({
        error: { data: { reason: 'enum_invalid', param: 'statusFilter', value: 'ACTIVE' } },
      });
    },
  );

  it('search_studies splits a spaced comma-joined list and sends it pipe-joined', async () => {
    mockFetch.mockResolvedValue(jsonResponse({ studies: [], totalCount: 0 }));
    const result = await runToolContract(searchStudies, { statusFilter: 'recruiting, completed' });

    expect(result.isError).toBeFalsy();
    expect(fetchedUrls()[0]?.searchParams.get('filter.overallStatus')).toBe('RECRUITING|COMPLETED');
  });

  // A joined string echoes as the list it was split into, as phaseFilter does;
  // one that comes down to a single status stays a scalar.
  it.each([
    ['search_studies', 'RECRUITING,', 'RECRUITING', 'RECRUITING'],
    ['search_studies', ',RECRUITING', 'RECRUITING', 'RECRUITING'],
    ['search_studies', 'RECRUITING,RECRUITING', 'RECRUITING', 'RECRUITING'],
    [
      'search_studies',
      'Active , not recruiting,',
      'ACTIVE_NOT_RECRUITING',
      'ACTIVE_NOT_RECRUITING',
    ],
    ['search_studies', 'RECRUITING,COMPLETED', 'RECRUITING|COMPLETED', ['RECRUITING', 'COMPLETED']],
    ['get_study_count', 'RECRUITING|', 'RECRUITING', 'RECRUITING'],
    [
      'get_study_count',
      'RECRUITING,,COMPLETED',
      'RECRUITING|COMPLETED',
      ['RECRUITING', 'COMPLETED'],
    ],
  ] as const)(
    '%s sends %j as %s and echoes %j (#232)',
    async (name, statusFilter, sent, echoed) => {
      answerStatusFilter();
      const def = name === 'search_studies' ? searchStudies : getStudyCount;
      const result = await runToolContract(def as typeof searchStudies, { statusFilter });

      expect(fetchedUrls()[0]?.searchParams.get('filter.overallStatus')).toBe(sent);
      expect(result.structuredContent).toMatchObject({
        totalCount: 1,
        searchCriteria: { statusFilter: echoed },
      });
      expect(seenText(result)).toContain(
        `statusFilter: ${typeof echoed === 'string' ? echoed : `[${echoed.join(', ')}]`}`,
      );
    },
  );

  it.each([
    ['search_studies', ',', searchStudies],
    ['search_studies', ['RECRUITING', '​'], searchStudies],
    ['get_study_count', ',', getStudyCount],
  ] as [string, string | string[], typeof searchStudies][])(
    '%s fails statusFilter %j as blank_value and sends nothing (#232)',
    async (_name, statusFilter, def) => {
      answerStatusFilter();
      const result = await runToolContract(
        def,
        { statusFilter },
        { context: { errors: def.errors } },
      );

      expect(result.structuredContent).toMatchObject({
        error: { data: { reason: 'blank_value', param: 'statusFilter' } },
      });
      expect(mockFetch).not.toHaveBeenCalled();
    },
  );

  it.each([
    ['search_studies', searchStudies],
    ['get_study_count', getStudyCount],
  ] as const)(
    '%s keeps the enum_invalid contract and recovery hint for a value with no canonical match',
    async (_name, def) => {
      mockFetch.mockResolvedValue(enumRejection('PENDING_REVIEW'));
      const result = await runToolContract(
        def as typeof searchStudies,
        { statusFilter: 'pending review' },
        { context: { errors: def.errors } },
      );

      expect(result.isError).toBe(true);
      const error = (result.structuredContent as { error: { data: Record<string, unknown> } })
        .error;
      expect(error.data.reason).toBe('enum_invalid');
      expect(error.data.param).toBe('statusFilter');
      expect(error.data.value).toBe('PENDING_REVIEW');
      expect(seenText(result)).toContain(
        'Recovery: Call clinicaltrials_get_field_values with fields=["OverallStatus"] to see valid values.',
      );
      // The argument to send next arrives as a code span, never as `fields=\["OverallStatus"\]`.
      expect(text(result)).toContain('with `fields=["OverallStatus"]` to see valid values.');
      expect(text(result)).not.toContain('fields=\\[');
      expect(fetchedUrls()).toHaveLength(1);
      expect(fetchedUrls()[0]?.searchParams.get('filter.overallStatus')).toBe('PENDING_REVIEW');
    },
  );
});

describe('NCT IDs reach upstream canonicalized on every surface', () => {
  it('search_studies nctIds', async () => {
    mockFetch.mockResolvedValue(jsonResponse({ studies: [study('NCT03722472')], totalCount: 1 }));
    const result = await runToolContract(searchStudies, {
      nctIds: ['nct03722472', ' Nct06323538'],
    });

    expect(result.isError).toBeFalsy();
    expect(fetchedUrls()[0]?.searchParams.get('filter.ids')).toBe('NCT03722472|NCT06323538');
  });

  it('get_study_record nctId', async () => {
    mockFetch.mockResolvedValue(jsonResponse(study('NCT03722472')));
    const result = await runToolContract(getStudy, { nctId: 'nct03722472' });

    expect(result.isError).toBeFalsy();
    expect(fetchedUrls()[0]?.pathname).toBe('/v2/studies/NCT03722472');
    expect(text(result)).toContain('NCT03722472');
  });

  it('get_study_results collapses a mixed-case duplicate pair into one batched lookup', async () => {
    mockFetch.mockResolvedValue(jsonResponse({ studies: [study('NCT03722472')], totalCount: 1 }));
    const result = await runToolContract(getStudyResults, {
      nctIds: ['NCT03722472', 'nct03722472'],
    });

    expect(result.isError).toBeFalsy();
    expect(fetchedUrls()).toHaveLength(1);
    expect(fetchedUrls()[0]?.searchParams.get('filter.ids')).toBe('NCT03722472');
    const results = (result.structuredContent as { results: Array<{ nctId: string }> }).results;
    expect(results.map((r) => r.nctId)).toEqual(['NCT03722472']);
    expect(result.structuredContent).not.toHaveProperty('fetchErrors');
  });

  it('clinicaltrials://{nctId} resource params', async () => {
    mockFetch.mockResolvedValue(jsonResponse(study('NCT03722472')));
    const params = studyResource.params!.parse({ nctId: 'nct03722472' });
    const read = (await studyResource.handler(
      params,
      createMockContext({ errors: studyResource.errors }),
    )) as { nctId: string };

    expect(fetchedUrls()[0]?.pathname).toBe('/v2/studies/NCT03722472');
    expect(read.nctId).toBe('NCT03722472');
  });

  it('a malformed ID never reaches upstream', async () => {
    const result = await runToolContract(getStudy, { nctId: 'ABC123' });

    expect(result.isError).toBe(true);
    expect(text(result)).toContain('NCT IDs must match format NCTxxxxxxxx (8 digits).');
    expect(mockFetch).not.toHaveBeenCalled();
  });
});

describe('phaseFilter reaches upstream as canonical AREA[Phase] values (#144)', () => {
  it('get_study_count sends a spaced lowercase phase as the canonical value', async () => {
    mockFetch.mockResolvedValue(jsonResponse({ studies: [], totalCount: 99 }));
    const result = await runToolContract(getStudyCount, {
      conditionQuery: 'ALS',
      phaseFilter: 'phase 3',
      includeUnknownEnrollment: true,
    });

    expect(result.structuredContent).toMatchObject({ totalCount: 99 });
    expect(fetchedUrls()[0]?.searchParams.get('filter.advanced')).toBe('AREA[Phase]PHASE3');
  });

  it('search_studies sends a pipe-joined scalar as the grouped OR a list sends', async () => {
    mockFetch.mockResolvedValue(jsonResponse({ studies: [], totalCount: 0 }));
    const result = await runToolContract(searchStudies, {
      phaseFilter: 'PHASE2|Not Applicable',
      advancedFilter: 'AREA[StudyType]INTERVENTIONAL',
      includeUnknownEnrollment: true,
    });

    expect(result.isError).toBeFalsy();
    expect(fetchedUrls()[0]?.searchParams.get('filter.advanced')).toBe(
      '(AREA[Phase]PHASE2 OR AREA[Phase]NA) AND (AREA[StudyType]INTERVENTIONAL)',
    );
    expect(seenText(result)).toContain('phaseFilter: [PHASE2, NA]');
  });

  it.each([
    ['search_studies', searchStudies],
    ['get_study_count', getStudyCount],
  ] as const)(
    '%s refuses an expression in phaseFilter with enum_invalid and sends nothing',
    async (_name, def) => {
      const result = await runToolContract(
        def as typeof searchStudies,
        { conditionQuery: 'ALS', phaseFilter: 'PHASE3 OR AREA[StudyType]OBSERVATIONAL' },
        { context: { errors: def.errors } },
      );

      expect(result.isError).toBe(true);
      const error = (result.structuredContent as { error: { data: Record<string, unknown> } })
        .error;
      expect(error.data).toMatchObject({
        reason: 'enum_invalid',
        param: 'phaseFilter',
        value: 'PHASE3 OR AREA[StudyType]OBSERVATIONAL',
        validValues: ['NA', 'EARLY_PHASE1', 'PHASE1', 'PHASE2', 'PHASE3', 'PHASE4'],
      });
      expect(text(result)).toContain('Put every other criterion');
      // The values and the list form to send back arrive as code spans, not escaped text.
      expect(text(result)).toContain('a list such as `["PHASE2","PHASE3"]` to match');
      expect(text(result)).toContain('one of `NA`, `EARLY_PHASE1`, `PHASE1`, `PHASE2`');
      expect(text(result)).not.toContain('\\["PHASE2"');
      expect(seenText(result)).toContain('a list such as ["PHASE2","PHASE3"] to match');
      expect(mockFetch).not.toHaveBeenCalled();
    },
  );

  /** The Phase node of the live metadata tree (2026-11-09), where the enum rejection's path leads. */
  const PHASE_METADATA: FieldNode[] = [
    {
      name: 'protocolSection',
      piece: 'ProtocolSection',
      sourceType: 'STRUCT',
      type: 'ProtocolSection',
      children: [
        {
          name: 'designModule',
          piece: 'DesignModule',
          sourceType: 'STRUCT',
          type: 'DesignModule',
          children: [
            { name: 'phases', piece: 'Phase', sourceType: 'TEXT', type: 'Phase[]', isEnum: true },
          ],
        },
      ],
    },
  ];

  it.each([
    ['search_studies', searchStudies],
    ['get_study_count', getStudyCount],
  ] as const)(
    '%s names an invalid AREA[Phase] value by the expression, not phaseFilter, with the values as code spans',
    async (_name, def) => {
      mockGetService.mockReturnValue(new ClinicalTrialsService(config, { maxRetries: 0 }));
      mockFetch.mockImplementation((url: URL | string) =>
        Promise.resolve(
          new URL(String(url)).pathname === '/v2/studies/metadata'
            ? jsonResponse(PHASE_METADATA)
            : {
                ok: false,
                status: 400,
                statusText: 'HTTP 400',
                headers: new Headers({ 'content-type': 'text/plain' }),
                json: () => Promise.reject(new Error('Not JSON')),
                text: () =>
                  Promise.resolve(
                    'Error parsing query in advanced filter: Allowed values for enum field `protocolSection.designModule.phases` are `NA`, `EARLY_PHASE1`, `PHASE1`, `PHASE2`, `PHASE3`, `PHASE4`',
                  ),
              },
        ),
      );
      const result = await throttled(() =>
        runToolContract(
          def as typeof searchStudies,
          { advancedFilter: 'AREA[Phase]PHASE5' },
          { context: { errors: def.errors } },
        ),
      );

      expect(result.isError).toBe(true);
      const error = (result.structuredContent as { error: { data: Record<string, unknown> } })
        .error;
      expect(error.data.reason).toBe('enum_invalid');
      expect(error.data).not.toHaveProperty('param');
      expect(seenText(result)).toContain(
        'Invalid value in an AREA[Phase] expression. Valid values: NA, EARLY_PHASE1, PHASE1, PHASE2, PHASE3, PHASE4.',
      );
      expect(seenText(result)).not.toContain('phaseFilter');
      expect(text(result)).toContain(
        'Use one of the valid values inside `AREA[Phase]`: `NA`, `EARLY_PHASE1`, `PHASE1`, `PHASE2`, `PHASE3`, `PHASE4`.',
      );
      expect(text(result)).not.toContain('AREA\\[');
    },
  );
});

/**
 * `fields` entries split on `,`/`|` reach the real service, where the case and
 * legacy-alias auto-correction and the did-you-mean validation run per piece
 * against a stubbed /studies/metadata tree (#152).
 */
describe('comma- or pipe-joined fields reach upstream as separate names (#152)', () => {
  const metadata: FieldNode[] = [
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
          name: 'statusModule',
          children: [{ name: 'overallStatus', piece: 'OverallStatus', type: 'ENUM' }],
        },
        {
          name: 'designModule',
          children: [
            { name: 'studyType', piece: 'StudyType', type: 'ENUM' },
            { name: 'phases', piece: 'Phase', type: 'ENUM', isEnum: true },
          ],
        },
      ],
    },
  ];

  /** Route the metadata fetch to the stub tree and everything else to `primary`. */
  const route = (primary: unknown) =>
    mockFetch.mockImplementation((url: string | URL) =>
      Promise.resolve(
        String(url).includes('/studies/metadata') ? jsonResponse(metadata) : jsonResponse(primary),
      ),
    );
  const primaryUrls = () => fetchedUrls().filter((u) => !u.pathname.endsWith('/metadata'));

  beforeEach(() => {
    mockGetService.mockReturnValue(new ClinicalTrialsService(config, { maxRetries: 0 }));
  });

  it.each([
    [['NCTId,BriefTitle']],
    [['NCTId|BriefTitle']],
    [['NCTId, BriefTitle']],
    ['NCTId,BriefTitle'],
  ])('search_studies sends %j as NCTId|BriefTitle', async (fields) => {
    route({ studies: [study('NCT03722472')], totalCount: 1 });
    const result = await runToolContract(searchStudies, { query: 'baxdrostat', fields });

    expect(result.isError).toBeFalsy();
    expect(primaryUrls()[0]?.searchParams.get('fields')).toBe('NCTId|BriefTitle');
    expect(result.structuredContent).toMatchObject({ requestedFields: ['NCTId', 'BriefTitle'] });
  });

  // A repeated name only lengthens the URL: a 1,000-piece string runs past the
  // request length upstream accepts and fails as request_too_long.
  it('search_studies sends a name repeated 1,000 times once', async () => {
    route({ studies: [study('NCT03722472')], totalCount: 1 });
    const result = await runToolContract(searchStudies, {
      fields: ['NCTId,BriefTitle,'.repeat(1000)],
    });

    expect(result.isError).toBeFalsy();
    expect(primaryUrls()[0]?.searchParams.get('fields')).toBe('NCTId|BriefTitle');
    expect(result.structuredContent).toMatchObject({ requestedFields: ['NCTId', 'BriefTitle'] });
  });

  it('auto-corrects the case and legacy alias of each split piece', async () => {
    route({ studies: [study('NCT03722472')], totalCount: 1 });
    const result = await runToolContract(searchStudies, {
      fields: ['nctid, recruitment status|BRIEFTITLE'],
    });

    expect(result.isError).toBeFalsy();
    expect(primaryUrls()[0]?.searchParams.get('fields')).toBe('NCTId|OverallStatus|BriefTitle');
  });

  it('names only the misspelled piece of a joined entry', async () => {
    route({ studies: [] });
    const result = await runToolContract(
      searchStudies,
      { fields: ['NCTId,Bogus'] },
      { context: { errors: searchStudies.errors } },
    );

    expect(result.isError).toBe(true);
    const error = (result.structuredContent as { error: { data: Record<string, unknown> } }).error;
    expect(error.data.reason).toBe('field_invalid');
    expect(error.data.invalid).toEqual(['Bogus']);
    expect(text(result)).toContain("Invalid field name: 'Bogus'.");
    expect(primaryUrls()).toHaveLength(0);
  });

  it.each([['Phase,StudyType'], [['Phase|StudyType']]])(
    'get_field_values requests stats for both fields of %j',
    async (fields) => {
      route([
        { field: 'protocolSection.designModule.phases', piece: 'Phase', type: 'ENUM' },
        { field: 'protocolSection.designModule.studyType', piece: 'StudyType', type: 'ENUM' },
      ]);
      const result = await runToolContract(getFieldValues, { fields });

      expect(result.isError).toBeFalsy();
      expect(primaryUrls()[0]?.searchParams.get('fields')).toBe('Phase|StudyType');
      expect(
        (result.structuredContent as { fieldStats: Array<{ piece: string }> }).fieldStats.map(
          (s) => s.piece,
        ),
      ).toEqual(['Phase', 'StudyType']);
    },
  );

  it.each([
    ['search_studies', searchStudies],
    ['get_field_values', getFieldValues],
  ] as const)('%s answers [","] with blank_value and sends nothing', async (_name, def) => {
    const result = await runToolContract(
      def as typeof searchStudies,
      { fields: [','] },
      { context: { errors: def.errors } },
    );

    expect(result.isError).toBe(true);
    expect(
      (result.structuredContent as { error: { data: Record<string, unknown> } }).error.data,
    ).toMatchObject({ reason: 'blank_value', param: 'fields' });
    expect(mockFetch).not.toHaveBeenCalled();
  });
});

/** Form-driven clients send `""` for every field left empty. */
describe('an exact empty string on an optional parameter reads as omitted (#233)', () => {
  /** One call on a service of its own, so a test comparing two never waits on the pacer. */
  const call = async (def: unknown, args: object) => {
    mockFetch.mockClear();
    mockGetService.mockReturnValue(
      new ClinicalTrialsService(config, { maxRetries: 0, validateFieldsLocally: false }),
    );
    const { errors } = def as typeof searchStudies;
    const result = await runToolContract(def as typeof searchStudies, args, {
      context: { errors },
    });
    return {
      isError: result.isError === true,
      structured: result.structuredContent as Record<string, unknown>,
      text: text(result),
      urls: fetchedUrls().map(String),
    };
  };

  /** Upstream holding `studies`, minting a cursor for every page that fills, as the live API does. */
  const serve = (...studies: unknown[]) =>
    mockFetch.mockImplementation((url: unknown) => {
      const params = new URL(String(url)).searchParams;
      const full = studies.length > 0 && studies.length >= Number(params.get('pageSize'));
      return Promise.resolve(
        jsonResponse({
          studies,
          ...(params.has('pageToken') ? {} : { totalCount: studies.length }),
          ...(full ? { nextPageToken: 'next' } : {}),
        }),
      );
    });

  it.each([
    ['search_studies', searchStudies],
    ['get_study_count', getStudyCount],
  ])('%s with no arguments asks for the whole registry and says so', async (_name, def) => {
    serve(study('NCT00000001'));
    const { structured, urls } = await call(def, {});

    expect(urls).toHaveLength(1);
    expect(structured).toMatchObject({ totalCount: 1 });
    expect(structured.searchCriteria).toEqual({ sentinelFilterActive: true });
  });

  it.each([
    ['search_studies', { fields: [''] }, 'blank_value', 'fields', searchStudies],
    ['search_studies', { statusFilter: [''] }, 'blank_value', 'statusFilter', searchStudies],
    ['search_studies', { statusFilter: ' ' }, 'blank_value', 'statusFilter', searchStudies],
    // Read as omitted, these would search every study in place of the ones named.
    ['search_studies', { nctIds: '' }, 'blank_value', 'nctIds', searchStudies],
    ['search_studies', { nctIds: '', pageSize: '' }, 'blank_value', 'nctIds', searchStudies],
    [
      'search_studies',
      { nctIds: '', conditionQuery: 'obesity' },
      'blank_value',
      'nctIds',
      searchStudies,
    ],
    ['search_studies', { nctIds: ' ' }, 'invalid_arguments', undefined, searchStudies],
    ['get_study_count', { phaseFilter: ' ' }, 'blank_value', 'phaseFilter', getStudyCount],
    ['get_study_count', { phaseFilter: '[""]' }, 'blank_value', 'phaseFilter', getStudyCount],
    ['get_field_values', { fields: '' }, 'blank_value', 'fields', getFieldValues],
    ['get_study_results', { nctIds: '' }, 'invalid_arguments', undefined, getStudyResults],
    [
      'find_eligible',
      { age: 40, sex: 'ALL', conditions: [''], location: { country: 'Canada' } },
      'blank_value',
      'conditions',
      findEligible,
    ],
    [
      'find_eligible',
      { age: 40, sex: 'ALL', conditions: ['asthma'], location: { country: '' } },
      'blank_value',
      'location.country',
      findEligible,
    ],
  ])('%s still refuses %j as %s', async (_name, args, reason, param, def) => {
    serve(study('NCT00000001'));
    const { structured, urls } = await call(def, args);

    const { data } = (structured as { error: { data: Record<string, unknown> } }).error;
    expect(data.reason).toBe(reason);
    if (param) expect(data.param).toBe(param);
    expect(urls).toEqual([]);
  });

  const COUNT_FIELDS = [
    'query',
    'conditionQuery',
    'interventionQuery',
    'locationQuery',
    'sponsorQuery',
    'titleQuery',
    'outcomeQuery',
    'advancedFilter',
    'geoFilter',
    'statusFilter',
    'phaseFilter',
  ];
  const SEARCH_FIELDS = [...COUNT_FIELDS, 'sort', 'pageToken', 'fields'];
  const empty = (fields: string[]) => Object.fromEntries(fields.map((name) => [name, '']));

  it.each([
    ['search_studies', SEARCH_FIELDS, searchStudies],
    ['get_study_count', COUNT_FIELDS, getStudyCount],
  ])('%s answers a form with every field empty as it answers {}', async (_name, fields, def) => {
    serve(study('NCT00000001'));
    const omitted = await call(def, {});
    const blank = await call(def, empty(fields));

    expect(blank.urls).toHaveLength(1);
    expect(blank).toEqual(omitted);
    expect(blank.structured.searchCriteria).toEqual({ sentinelFilterActive: true });
  });

  it.each([
    ['search_studies', SEARCH_FIELDS, searchStudies],
    ['get_study_count', COUNT_FIELDS, getStudyCount],
  ])('%s applies the one filter a form filled in', async (_name, fields, def) => {
    serve(study('NCT00000001'));
    const omitted = await call(def, { conditionQuery: 'obesity' });
    const form = await call(def, { ...empty(fields), conditionQuery: 'obesity' });

    expect(new URL(form.urls[0]!).searchParams.get('query.cond')).toBe('obesity');
    expect(form).toEqual(omitted);
    expect(form.structured.searchCriteria).toEqual({
      conditionQuery: 'obesity',
      sentinelFilterActive: true,
    });
  });

  it('reads pageToken "" as a first page, never a finished walk', async () => {
    serve();
    const { structured, text: rendered } = await call(searchStudies, {
      conditionQuery: 'obesity',
      pageToken: '',
    });

    expect(structured).toMatchObject({
      studies: [],
      notice: 'Try broader or alternative search terms.',
    });
    expect(structured).not.toHaveProperty('pageExhausted');
    expect(rendered).toContain('No studies matched the search criteria.');
  });

  it('drops the spent cursor of a first page requested with pageToken ""', async () => {
    serve(study('NCT00000001'));
    const form = await call(searchStudies, { pageSize: 1, pageToken: '' });
    const continued = await call(searchStudies, { pageSize: 1, pageToken: 'next' });

    expect(form.structured).toMatchObject({ totalCount: 1 });
    expect(form.structured).not.toHaveProperty('nextPageToken');
    // A real cursor is still a continuation, whose next page stays open.
    expect(continued.structured).toMatchObject({ nextPageToken: 'next' });
  });

  it('get_study_results answers sections "" with every section, as it answers without it', async () => {
    serve({
      ...study('NCT00000001'),
      hasResults: true,
      resultsSection: {
        outcomeMeasuresModule: { outcomeMeasures: [{ type: 'PRIMARY', title: 'Weight change' }] },
        moreInfoModule: { limitationsAndCaveats: { description: 'Small sample.' } },
      },
    });
    const omitted = await call(getStudyResults, { nctIds: 'NCT00000001' });
    const blank = await call(getStudyResults, { nctIds: 'NCT00000001', sections: '' });

    expect(blank.isError).toBe(false);
    expect(blank).toEqual(omitted);
    expect(blank.text).toContain('Weight change');
    expect(blank.text).toContain('Small sample.');
  });
});

describe('an option in another case or padded reads as the listed one', () => {
  const patient = { age: 40, conditions: ['asthma'], location: { country: 'Canada' } };

  it.each(['female', 'Female', ' FEMALE '])('find_eligible sex %j', async (sex) => {
    mockFetch.mockResolvedValue(jsonResponse({ studies: [], totalCount: 0 }));
    const result = await throttled(() =>
      runToolContract(findEligible, { ...patient, sex } as never),
    );

    expect(result.isError).toBeFalsy();
    expect(fetchedUrls()[0]?.searchParams.get('filter.advanced')).toContain('AREA[Sex]FEMALE');
  });

  it('find_eligible still refuses a sex that names no option', async () => {
    const result = await runToolContract(findEligible, { ...patient, sex: 'F' } as never);

    expect(result.structuredContent).toMatchObject({
      error: { data: { reason: 'invalid_arguments' } },
    });
    expect(mockFetch).not.toHaveBeenCalled();
  });

  it.each(['Outcomes', ' OUTCOMES '])('get_study_results sections %j', async (sections) => {
    mockFetch.mockResolvedValue(
      jsonResponse({
        studies: [
          {
            ...study('NCT00000001'),
            hasResults: true,
            resultsSection: {
              outcomeMeasuresModule: {
                outcomeMeasures: [{ type: 'PRIMARY', title: 'Weight change' }],
              },
              moreInfoModule: { limitationsAndCaveats: { description: 'Small sample.' } },
            },
          },
        ],
      }),
    );
    const result = await runToolContract(getStudyResults, {
      nctIds: 'NCT00000001',
      sections,
    } as never);

    expect(result.isError).toBeFalsy();
    expect(text(result)).toContain('Weight change');
    expect(text(result)).not.toContain('Small sample.');
  });
});

/**
 * Every `nctIds` form get_study_results accepts, driven through the production
 * argument path — alias resolution, parse, and the representation repair that
 * decodes a JSON-stringified list — and read back from the batch request the
 * handler sends upstream (#154). `input.parse()` skips the alias stage, so the
 * `nctId` alias (#151) is only reachable here.
 */
describe('get_study_results nctIds forms reach upstream canonicalized (#154, #151)', () => {
  const forms = [
    ['a single ID', 'NCT03722472', 'NCT03722472'],
    ['a padded lowercase ID', ' nct03722472 ', 'NCT03722472'],
    ['a one-item list', ['NCT03722472'], 'NCT03722472'],
    ['a mixed-case padded list', ['nct03722472', ' Nct06323538'], 'NCT03722472|NCT06323538'],
    ['a JSON-stringified list', '["NCT03722472","nct06323538"]', 'NCT03722472|NCT06323538'],
  ] as const;

  it.each(
    (['nctIds', 'nctId'] as const).flatMap((key) =>
      forms.map(([label, value, sent]) => [key, label, value, sent] as const),
    ),
  )('%s: %s', async (key, _label, value, sent) => {
    mockFetch.mockResolvedValue(jsonResponse({ studies: [study('NCT03722472')], totalCount: 1 }));
    const result = await runToolContract(getStudyResults, {
      [key]: value,
    } as never);

    expect(result.isError).toBeFalsy();
    expect(fetchedUrls()).toHaveLength(1);
    expect(fetchedUrls()[0]?.searchParams.get('filter.ids')).toBe(sent);
  });

  it.each([
    ['equal', 'NCT03722472'],
    ['different', 'NCT06323538'],
  ])('rejects nctId sent beside nctIds with %s values', async (_label, nctIds) => {
    const result = await runToolContract(getStudyResults, {
      nctId: 'NCT03722472',
      nctIds,
    } as never);

    expect(result.isError).toBe(true);
    // -32602 Invalid params: a strict-input rejection, raised before the handler.
    expect((result.structuredContent as { error: { code: number } }).error.code).toBe(-32602);
    expect(text(result)).toContain('nctId is an alias of nctIds; send one of them, not both.');
    expect(mockFetch).not.toHaveBeenCalled();
  });

  it('reports a malformed ID under the alias as an nctIds format error', async () => {
    const result = await runToolContract(getStudyResults, {
      nctId: 'NCT123',
    } as never);

    expect(result.isError).toBe(true);
    expect(text(result)).toContain('nctIds: NCT IDs must match format NCTxxxxxxxx (8 digits).');
    expect(text(result)).not.toContain('Unrecognized key');
    expect(mockFetch).not.toHaveBeenCalled();
  });
});

/**
 * The REST parameter each field is sent as (`query.cond`, and `query_cond` for
 * callers that avoid dots) and the generic names callers reach for
 * (`condition`, `limit`) are declared `inputAliases` (#190). Driven through
 * the production argument path, since `input.parse()` skips the alias stage,
 * and read back from the request the service builds: the upstream parameter
 * carrying the value is the proof it reached its target.
 */
describe('REST and generic parameter names reach their targets as inputAliases (#190)', () => {
  /** [alias, value sent, upstream parameter, value it carries upstream]. */
  type Row = readonly [string, unknown, string, string];
  const rest = (dotted: string, value: unknown, param: string, sent: string): Row[] => [
    [dotted, value, param, sent],
    [dotted.replace('.', '_'), value, param, sent],
  ];
  const geo = 'distance(47.6062,-122.3321,50mi)';
  const COMMON: Row[] = [
    ...rest('query.term', 'covid', 'query.term', 'covid'),
    ...rest('query.cond', 'migraine', 'query.cond', 'migraine'),
    ['condition', 'migraine', 'query.cond', 'migraine'],
    ...rest('query.intr', 'erenumab', 'query.intr', 'erenumab'),
    ['intervention', 'erenumab', 'query.intr', 'erenumab'],
    // A plain place is also searched as a country (#264).
    ...rest('query.locn', 'Seattle', 'query.locn', 'Seattle OR AREA[LocationCountry]"Seattle"'),
    ...rest('query.spons', 'Pfizer', 'query.spons', 'Pfizer'),
    ['sponsor', 'Pfizer', 'query.spons', 'Pfizer'],
    ...rest('query.titles', 'headache', 'query.titles', 'headache'),
    ...rest('query.outc', 'pain', 'query.outc', 'pain'),
    // Canonicalized on the way, as statusFilter and phaseFilter values are.
    ...rest(
      'filter.overallStatus',
      'recruiting|completed',
      'filter.overallStatus',
      'RECRUITING|COMPLETED',
    ),
    ...rest('filter.advanced', 'heart failure', 'filter.advanced', 'heart failure'),
    ['phase', 'Phase 3', 'filter.advanced', 'AREA[Phase]PHASE3'],
    ...rest('filter.geo', geo, 'filter.geo', geo),
    // The short names (#266).
    ['location', 'Seattle', 'query.locn', 'Seattle OR AREA[LocationCountry]"Seattle"'],
    ['title', 'headache', 'query.titles', 'headache'],
    ['outcome', 'pain', 'query.outc', 'pain'],
    ['status', 'recruiting', 'filter.overallStatus', 'RECRUITING'],
    ['status', ['Recruiting', 'completed'], 'filter.overallStatus', 'RECRUITING|COMPLETED'],
    ['Status', 'RECRUITING', 'filter.overallStatus', 'RECRUITING'],
  ];
  const SEARCH_ONLY: Row[] = [
    ['limit', 5, 'pageSize', '5'],
    ['max_results', 5, 'pageSize', '5'],
  ];
  const patient = {
    age: 40,
    sex: 'ALL' as const,
    conditions: ['sickle cell'],
    location: { country: 'United States', state: 'Washington', city: 'Seattle' },
  };
  type ErrorWire = { error: { code: number } };

  it.each([
    ...[...COMMON, ...SEARCH_ONLY].map((row) => ['search_studies', ...row, searchStudies] as const),
    ...COMMON.map((row) => ['get_study_count', ...row, getStudyCount] as const),
  ])('%s: %s reaches upstream', async (_name, alias, value, param, sent, definition) => {
    mockFetch.mockResolvedValue(jsonResponse({ studies: [], totalCount: 0 }));
    // The sentinel exclusion stays off, so filter.advanced carries the value alone.
    const result = await runToolContract(
      definition as typeof searchStudies,
      {
        [alias]: value,
        includeUnknownEnrollment: true,
      } as never,
    );

    expect(result.isError).toBeFalsy();
    expect(fetchedUrls()).toHaveLength(1);
    expect(fetchedUrls()[0]?.searchParams.get(param)).toBe(sent);
  });

  it('answers the call in REST and generic names with the canonical call’s request and page', async () => {
    const page = {
      studies: [study('NCT04592952'), study('NCT06150781')],
      totalCount: 66,
      nextPageToken: 'tok_page2',
    };
    mockFetch.mockResolvedValue(jsonResponse(page));
    const aliased = await runToolContract(searchStudies, {
      condition: 'migraine',
      intervention: 'erenumab',
      limit: 2,
    } as never);
    // A fresh service, so the second request never waits on the first one's pacer.
    mockGetService.mockReturnValue(
      new ClinicalTrialsService(config, { maxRetries: 0, validateFieldsLocally: false }),
    );
    const canonical = await runToolContract(searchStudies, {
      conditionQuery: 'migraine',
      interventionQuery: 'erenumab',
      pageSize: 2,
    });

    expect(aliased.isError).toBeFalsy();
    const [sentAliased, sentCanonical] = fetchedUrls();
    expect(sentAliased?.searchParams.get('query.cond')).toBe('migraine');
    expect(sentAliased?.href).toBe(sentCanonical?.href);
    expect(aliased.structuredContent).toEqual(canonical.structuredContent);
    expect(aliased.content).toEqual(canonical.content);
  });

  it('find_eligible reads limit as maxResults beside locationLimit', async () => {
    const site = (facility: string) => ({
      facility,
      city: 'Seattle',
      state: 'Washington',
      country: 'United States',
      status: 'RECRUITING',
    });
    mockFetch.mockResolvedValue(
      jsonResponse({
        studies: [
          {
            protocolSection: {
              identificationModule: { nctId: 'NCT03722472' },
              contactsLocationsModule: { locations: [site('A'), site('B'), site('C')] },
            },
          },
        ],
        totalCount: 1,
      }),
    );
    const result = await throttled(() =>
      runToolContract(findEligible, { ...patient, limit: 5, locationLimit: 2 } as never),
    );

    expect(result.isError).toBeFalsy();
    // The main search goes first; the default maxResults would send 10.
    expect(fetchedUrls()[0]?.searchParams.get('pageSize')).toBe('5');
    const [candidate] = (
      result.structuredContent as {
        studies: Array<{ protocolSection: { contactsLocationsModule: { locations: unknown[] } } }>;
      }
    ).studies;
    expect(candidate?.protocolSection.contactsLocationsModule.locations).toHaveLength(2);
  });

  it.each([
    [
      'search_studies',
      'limit beside pageSize',
      { limit: 2, pageSize: 3 },
      'limit is an alias of pageSize; send one of them, not both.',
      searchStudies,
    ],
    [
      'search_studies',
      'limit beside max_results',
      { limit: 2, max_results: 3 },
      'limit and max_results are aliases of pageSize; send one of them, not both.',
      searchStudies,
    ],
    [
      'get_study_count',
      'query.cond beside conditionQuery',
      { 'query.cond': 'migraine', conditionQuery: 'asthma' },
      'query.cond is an alias of conditionQuery; send one of them, not both.',
      getStudyCount,
    ],
    ...(
      [
        ['search_studies', searchStudies],
        ['get_study_count', getStudyCount],
      ] as const
    ).flatMap(([name, definition]) =>
      (
        [
          ['status', 'statusFilter', 'RECRUITING', ['COMPLETED']],
          ['location', 'locationQuery', 'Seattle', 'Boston'],
          ['title', 'titleQuery', 'headache', 'migraine'],
          ['outcome', 'outcomeQuery', 'pain', 'nausea'],
        ] as const
      ).map(
        ([alias, target, value, other]) =>
          [
            name,
            `${alias} beside ${target}`,
            { [alias]: value, [target]: other },
            `${alias} is an alias of ${target}; send one of them, not both.`,
            definition,
          ] as const,
      ),
    ),
    [
      'find_eligible',
      'limit beside maxResults',
      { ...patient, limit: 5, maxResults: 3 },
      'limit is an alias of maxResults; send one of them, not both.',
      findEligible,
    ],
  ] as const)('%s rejects %s before any request', async (_name, _label, args, hint, definition) => {
    const result = await runToolContract(definition as typeof searchStudies, args as never);

    expect(result.isError).toBe(true);
    // -32602 Invalid params: a strict-input rejection, raised before the handler.
    expect((result.structuredContent as ErrorWire).error.code).toBe(-32602);
    expect(seenText(result)).toContain(hint);
    expect(mockFetch).not.toHaveBeenCalled();
  });

  it('get_study_count keeps rejecting limit, which has no page size there, as an unknown key', async () => {
    const result = await runToolContract(getStudyCount, {
      conditionQuery: 'migraine',
      limit: 2,
    } as never);

    expect(result.isError).toBe(true);
    expect((result.structuredContent as ErrorWire).error.code).toBe(-32602);
    expect(seenText(result)).toContain('Unrecognized key: "limit"');
    expect(seenText(result)).not.toContain('is an alias of');
    expect(mockFetch).not.toHaveBeenCalled();
  });

  it.each([
    ['Query.Term', 'covid', 'query.term'],
    ['QUERY_TERM', 'covid', 'query.term'],
    ['queryTerm', 'covid', 'query.term'],
    ['maxResults', 5, 'pageSize'],
    ['LIMIT', 5, 'pageSize'],
  ])('search_studies reads %s as the alias it is a case variant of', async (key, value, param) => {
    mockFetch.mockResolvedValue(jsonResponse({ studies: [], totalCount: 0 }));
    const result = await runToolContract(searchStudies, {
      conditionQuery: 'migraine',
      [key]: value,
    } as never);

    expect(result.isError).toBeFalsy();
    expect(fetchedUrls()).toHaveLength(1);
    expect(fetchedUrls()[0]?.searchParams.get(param)).toBe(String(value));
  });

  it.each([
    ['search_studies', searchStudies],
    ['get_study_count', getStudyCount],
    ['find_eligible', findEligible],
  ] as const)('%s advertises only its declared keys, none of its aliases', (_name, definition) => {
    const advertised = (
      definition.input['~standard'] as unknown as {
        jsonSchema: {
          input(o: { target: 'draft-2020-12' }): {
            additionalProperties?: boolean;
            properties: Record<string, unknown>;
          };
        };
      }
    ).jsonSchema.input({ target: 'draft-2020-12' });
    const keys = Object.keys(advertised.properties);

    expect(keys).toEqual(Object.keys(definition.input.shape));
    expect(advertised.additionalProperties).toBe(false);
    for (const alias of Object.keys(definition.inputAliases ?? {})) {
      expect(keys).not.toContain(alias);
    }
  });
});

/**
 * ClinicalTrials.gov answers a request target past 8,177 bytes with HTTP 414
 * (#163). Driven through each tool's contract boundary against the real
 * service: an ID list is served up to what fits, and every other over-long
 * request fails typed, with the declaring tool's hint and no upstream body.
 */
describe('over-long requests (#163)', () => {
  /** A fresh instance per call, so a walk's next request never waits on the previous one's pacer. */
  const freshService = () =>
    mockGetService.mockReturnValue(
      new ClinicalTrialsService(config, { maxRetries: 0, validateFieldsLocally: false }),
    );
  const sentIds = (call: number) => fetchedUrls()[call]?.searchParams.get('filter.ids')?.split('|');
  /** A pageToken as long as the longest measured (100 characters, two-key date sort). */
  const longToken =
    'ZVJ76sWHmqU2wRk2CJf6_LLvwtOWKd8od7KrgP4enT2Tu_0-KXvIFvHRzo5F2CyTasQDTLISRQHVdLwLYomsxf2DUA-SJ6pLPyK4';
  const uriTooLong = () => ({
    ok: false,
    status: 414,
    statusText: 'URI Too Long',
    headers: new Headers({ 'content-type': 'text/html' }),
    json: () => Promise.reject(new Error('Not JSON')),
    text: () =>
      Promise.resolve(
        '<html>\r\n<head><title>414 Request-URI Too Large</title></head>\r\n<body>\r\n<center><h1>414 Request-URI Too Large</h1></center>\r\n<hr><center>nginx/1.26.2</center>\r\n</body>\r\n</html>\r\n',
      ),
  });
  type Wire = {
    deferredNctIds?: string[];
    nextPageToken?: string;
    searchCriteria?: { nctIds?: string[] };
    studies: unknown[];
  };

  it('search_studies queries the leading 546 of 1,000 IDs and names the other 454 on both surfaces', async () => {
    // `/v2/studies` (11) + `?format=json` (12) + `&filter.ids=` (12) + 14n − 3 +
    // the compact index's field list (232) and `%7CNCTIdAlias` (13), with 256 of
    // the 8,177 bytes held for the paging parameters: n ≤ 546.
    mockFetch.mockResolvedValue(jsonResponse({ studies: [study('NCT00000000')], totalCount: 546 }));
    const requested = ids(1000);
    const result = await runToolContract(searchStudies, { nctIds: requested });
    const sc = result.structuredContent as Wire;

    expect(result.isError).toBeFalsy();
    expect(sentIds(0)).toEqual(ids(546));
    expect(sc.deferredNctIds).toEqual(ids(454, 546));
    expect([...(sentIds(0) ?? []), ...(sc.deferredNctIds ?? [])]).toEqual(requested);
    expect(sc.searchCriteria?.nctIds).toEqual(ids(546));
    expect(seenText(result)).toContain(
      `Pass them as nctIds in a follow-up call with the same criteria: ${ids(454, 546).join(', ')}`,
    );
  });

  it('search_studies queries the same IDs on the next page of a deferring walk', async () => {
    freshService();
    mockFetch.mockResolvedValueOnce(
      jsonResponse({ studies: [study('NCT00000000')], totalCount: 546, nextPageToken: longToken }),
    );
    const first = await runToolContract(searchStudies, { nctIds: ids(1000), pageSize: 1 });
    freshService();
    mockFetch.mockResolvedValueOnce(jsonResponse({ studies: [study('NCT00000001')] }));
    const next = await runToolContract(searchStudies, {
      nctIds: ids(1000),
      pageSize: 1,
      pageToken: (first.structuredContent as Wire).nextPageToken,
    });

    expect(fetchedUrls()[1]?.searchParams.get('pageToken')).toBe(longToken);
    expect(sentIds(1)).toEqual(sentIds(0));
    expect((next.structuredContent as Wire).deferredNctIds).toHaveLength(454);
    expect((next.structuredContent as Wire).deferredNctIds).toEqual(
      (first.structuredContent as Wire).deferredNctIds,
    );
  });

  it('search_studies walks 500 IDs at pageSize 500 as 200, 200, 100 with every ID on every page', async () => {
    const pages = [
      { studies: ids(200).map(study), totalCount: 500, nextPageToken: longToken },
      { studies: ids(200, 200).map(study), nextPageToken: `${longToken.slice(0, -1)}X` },
      { studies: ids(100, 400).map(study) },
    ];
    const served: string[] = [];
    let pageToken: string | undefined;
    for (const page of pages) {
      freshService();
      mockFetch.mockResolvedValueOnce(jsonResponse(page));
      const result = await runToolContract(searchStudies, {
        nctIds: ids(500),
        pageSize: 500,
        ...(pageToken ? { pageToken } : {}),
      });
      const sc = result.structuredContent as Wire;
      expect(sc).not.toHaveProperty('deferredNctIds');
      served.push(...sc.studies.map((s) => (s as { nctId: string }).nctId));
      pageToken = sc.nextPageToken;
    }

    expect(fetchedUrls().map((u) => u.searchParams.get('pageSize'))).toEqual(['200', '200', '200']);
    expect([0, 1, 2].map(sentIds)).toEqual([ids(500), ids(500), ids(500)]);
    expect(served).toEqual(ids(500));
    expect(pageToken).toBeUndefined();
  });

  it('search_studies serves the first ID when the other parameters fill the paging reserve but the request fits', async () => {
    mockFetch.mockResolvedValue(jsonResponse({ studies: [study(ids(1)[0]!)], totalCount: 1 }));
    const result = await runToolContract(
      searchStudies,
      { query: 'a'.repeat(7900), nctIds: ids(3) },
      { context: { errors: searchStudies.errors } },
    );
    const sc = result.structuredContent as { deferredNctIds?: string[] };

    expect(result.isError).toBeFalsy();
    expect(sentIds(0)).toEqual(ids(1));
    expect(sc.deferredNctIds).toEqual(ids(2, 1));
    expect(seenText(result)).toContain(ids(2, 1).join(', '));
  });

  it('search_studies fails request_too_long before any request when the other parameters leave no room for an ID', async () => {
    const result = await runToolContract(
      searchStudies,
      { query: 'a'.repeat(8150), nctIds: ids(3) },
      { context: { errors: searchStudies.errors } },
    );
    const error = (result.structuredContent as { error: { data: Record<string, unknown> } }).error;

    expect(result.isError).toBe(true);
    expect(error.data.reason).toBe('request_too_long');
    expect(seenText(result)).toContain('None of the 3 NCT IDs fits');
    expect(seenText(result)).toContain('Recovery: Shorten query, the other free-text queries');
    expect(mockFetch).not.toHaveBeenCalled();
  });

  it.each([
    ['search_studies', () => runToolContract(searchStudies, { query: 'a'.repeat(9099) })],
    ['get_study_count', () => runToolContract(getStudyCount, { query: 'a'.repeat(9099) })],
    [
      'get_field_values',
      () =>
        runToolContract(getFieldValues, {
          fields: Array.from({ length: 700 }, (_, i) => `Piece${i}`),
        }),
    ],
  ] as const)(
    '%s fails an upstream 414 as request_too_long, with no upstream body',
    async (_name, run) => {
      mockFetch.mockResolvedValue(uriTooLong());
      const result = await run();
      const error = (result.structuredContent as { error: { data: Record<string, unknown> } })
        .error;

      expect(result.isError).toBe(true);
      expect(error.data.reason).toBe('request_too_long');
      expect(error.data).not.toHaveProperty('body');
      expect(error.data).not.toHaveProperty('responseBody');
      expect(JSON.stringify(result)).not.toContain('nginx');
      expect(seenText(result)).toContain(`Recovery: ${RECOVERY_HINTS.request_too_long}`);
      expect(fetchedUrls()).toHaveLength(1);
    },
  );
});

/**
 * The compact index asks ClinicalTrials.gov for the leaves it reads instead of
 * whole records, when the request has room for the list (#252). Driven through
 * the real service, so the request asserted is the one that goes out.
 */
describe('the compact index requests its own leaves (#252)', () => {
  const LEAVES =
    'NCTId|BriefTitle|OverallStatus|HasResults|StartDate|PrimaryCompletionDate|Phase|EnrollmentCount|LeadSponsorName|Condition|LocationFacility|LocationCity|LocationState|LocationCountry|LocationStatus';
  /** A service that checks names, with a page cap of ClinicalTrials.gov's own 1,000. */
  const checking = () =>
    mockGetService.mockReturnValue(
      new ClinicalTrialsService({ ...config, maxPageSize: 1000 }, { maxRetries: 0 }),
    );
  const targetBytes = (url: URL) => url.pathname.length + url.search.length;

  it.each([
    { name: 'a plain search', input: {}, fields: LEAVES },
    {
      name: 'a geoFilter search',
      input: { geoFilter: 'distance(47.6062,-122.3321,50mi)' },
      fields: `${LEAVES}|LocationGeoPoint`,
    },
    { name: 'an ID lookup', input: { nctIds: 'NCT00000001' }, fields: `${LEAVES}|NCTIdAlias` },
  ])('in one request, with no metadata read, for $name', async ({ input, fields }) => {
    checking();
    mockFetch.mockResolvedValue(jsonResponse({ studies: [study('NCT00000001')], totalCount: 1 }));
    const result = await runToolContract(searchStudies, { pageSize: 1000, ...input });

    expect(result.isError).toBeFalsy();
    expect(fetchedUrls().map((url) => url.pathname)).toEqual(['/v2/studies']);
    expect(fetchedUrls()[0]?.searchParams.get('fields')).toBe(fields);
    expect(fetchedUrls()[0]?.searchParams.get('pageSize')).toBe('1000');
    expect(result.structuredContent).not.toHaveProperty('requestedFields');
  });

  /**
   * `/v2/studies` (11) + `?format=json` (12) + `&query.term=` (12) + the pad +
   * the enrollment exclusion (`&filter.advanced=NOT+AREA%5BEnrollmentCount%5D99999999`,
   * 54) + `&countTotal=true` (16) + `&pageSize=1000` (14) comes to 119 + pad, and
   * the list adds 232.
   */
  it.each([
    { pad: 7826, bytes: 8177, fields: LEAVES, pageSize: '1000' },
    { pad: 7827, bytes: 7945, fields: null, pageSize: '200' },
    { pad: 7925, bytes: 8043, fields: null, pageSize: '200' },
  ])(
    'answers a $pad-byte query in one request of $bytes bytes at $pageSize a page',
    async ({ pad, bytes, fields, pageSize }) => {
      checking();
      mockFetch.mockResolvedValue(
        jsonResponse({
          studies: ids(200).map(study),
          totalCount: 900,
          nextPageToken: 'tok_page2',
        }),
      );
      const result = await runToolContract(searchStudies, {
        query: 'a'.repeat(pad),
        pageSize: 1000,
      });
      const sc = result.structuredContent as { cap?: number; studies: unknown[] };

      expect(result.isError).toBeFalsy();
      expect(fetchedUrls()).toHaveLength(1);
      expect(targetBytes(fetchedUrls()[0]!)).toBe(bytes);
      expect(fetchedUrls()[0]?.searchParams.get('fields')).toBe(fields);
      expect(fetchedUrls()[0]?.searchParams.get('pageSize')).toBe(pageSize);
      expect(sc.studies[0]).toEqual({
        nctId: 'NCT00000000',
        briefTitle: 'Study NCT00000000',
        hasResults: false,
      });
      expect(sc.cap).toBe(fields ? undefined : 200);
    },
  );
});

/**
 * A registry of four studies answering `filter.ids` as ClinicalTrials.gov does
 * (2026-12-22): a previous ID resolves to its study, repeats of a study collapse,
 * an unknown ID is dropped, and each record holds the requested leaves alone.
 */
describe('search_studies accounts for every queried ID (#247)', () => {
  const REGISTRY = [
    { nctId: 'NCT00000102' },
    { nctId: 'NCT00080912', nctIdAliases: ['NCT00797173'] },
    { nctId: 'NCT00359619', nctIdAliases: ['NCT00359502', 'NCT00359528'] },
    { nctId: 'NCT03548935' },
  ];
  const answer = (url: URL) => {
    const { searchParams: q } = url;
    const asked = q.get('filter.ids')?.split('|') ?? [];
    const matched = REGISTRY.filter(
      ({ nctId, nctIdAliases = [] }) =>
        [nctId, ...nctIdAliases].some((id) => asked.includes(id)) &&
        (!q.has('query.cond') || nctId === 'NCT03548935'),
    );
    const fields = q.get('fields')?.split('|') ?? [];
    const start = Number(q.get('pageToken')?.slice('tok_'.length) ?? 0);
    const end = start + Number(q.get('pageSize'));
    return jsonResponse({
      studies: matched.slice(start, end).map(({ nctId, nctIdAliases }) => {
        const identificationModule = {
          ...(fields.includes('NCTId') ? { nctId } : {}),
          ...(fields.includes('NCTIdAlias') && nctIdAliases ? { nctIdAliases } : {}),
          ...(fields.includes('BriefTitle') ? { briefTitle: `Title of ${nctId}` } : {}),
        };
        return {
          ...(fields.some((name) => name !== 'HasResults')
            ? { protocolSection: { identificationModule } }
            : {}),
          ...(fields.includes('HasResults') ? { hasResults: true } : {}),
        };
      }),
      ...(q.get('countTotal') === 'true' && !q.has('pageToken')
        ? { totalCount: matched.length }
        : {}),
      ...(end <= matched.length ? { nextPageToken: `tok_${end}` } : {}),
    });
  };
  type Wire = {
    deferredNctIds?: string[];
    nextPageToken?: string;
    notice?: string;
    studies: { canonicalNctId?: string; requestedAliases?: string[] }[];
    unmatchedNctIds?: string[];
  };
  const search = async (input: Record<string, unknown>) => {
    mockGetService.mockReturnValue(
      new ClinicalTrialsService(config, { maxRetries: 0, validateFieldsLocally: false }),
    );
    mockFetch.mockImplementation((url: string) => Promise.resolve(answer(new URL(url))));
    const result = await runToolContract(searchStudies, input);
    expect(result.isError).toBeFalsy();
    return { sc: result.structuredContent as Wire, seen: seenText(result) };
  };
  const SIX = [
    'NCT00797173',
    'NCT99999999',
    'NCT00080912',
    'NCT00359502',
    'NCT00359528',
    'NCT03548935',
  ];

  describe.each([
    { shape: 'the compact index', fields: undefined, records: undefined },
    {
      shape: 'BriefTitle alone',
      fields: ['BriefTitle'],
      records: (nctId: string) => ({
        protocolSection: { identificationModule: { briefTitle: `Title of ${nctId}` } },
      }),
    },
    { shape: 'HasResults alone', fields: ['HasResults'], records: () => ({ hasResults: true }) },
  ])('with $shape', ({ fields, records }) => {
    const run = (input: Record<string, unknown>) => search({ ...input, fields });

    it('names an unregistered ID and links a previous one', async () => {
      const { sc, seen } = await run({ nctIds: ['NCT00797173', 'NCT99999999', 'NCT00000102'] });

      expect(sc.unmatchedNctIds).toEqual(['NCT99999999']);
      expect(seen).toContain('matches no study in this search: NCT99999999');
      expect(sc.studies[1]).toMatchObject({
        requestedAliases: ['NCT00797173'],
        canonicalNctId: 'NCT00080912',
      });
      expect(seen).toContain('NCT00080912 (requested as NCT00797173)');
      expect(sc).not.toHaveProperty('notice');
      if (records) {
        expect(sc.studies).toEqual([
          records('NCT00000102'),
          {
            ...records('NCT00080912'),
            requestedAliases: ['NCT00797173'],
            canonicalNctId: 'NCT00080912',
          },
        ]);
      }
    });

    it.each([
      { nctIds: ['NCT00797173', 'NCT00080912'], aliases: ['NCT00797173'] },
      { nctIds: ['NCT00359502', 'NCT00359528'], aliases: ['NCT00359502', 'NCT00359528'] },
    ])('returns one study for $nctIds, with nothing unmatched', async ({ nctIds, aliases }) => {
      const { sc } = await run({ nctIds });
      expect(sc.studies.map((s) => s.requestedAliases)).toEqual([aliases]);
      expect(sc).not.toHaveProperty('unmatchedNctIds');
      expect(sc).not.toHaveProperty('notice');
    });

    it('says an unmatched ID may be excluded by the condition', async () => {
      const { sc } = await run({
        nctIds: ['NCT03548935', 'NCT00797173'],
        conditionQuery: 'obesity',
      });
      expect(sc.unmatchedNctIds).toEqual(['NCT00797173']);
      expect(sc.notice).toContain('may be registered and excluded by the other search criteria');
    });

    it('settles six IDs of three studies at a pageSize of 3, not 2', async () => {
      const short = await run({ nctIds: SIX, pageSize: 2 });
      expect(short.sc).not.toHaveProperty('unmatchedNctIds');
      expect(short.sc.notice).toContain('2 of the 3 studies');
      expect(short.sc.notice).toContain('Set pageSize to 3');

      const next = await run({ nctIds: SIX, pageSize: 2, pageToken: short.sc.nextPageToken });
      expect(next.sc.studies).toHaveLength(1);
      expect(next.sc).not.toHaveProperty('unmatchedNctIds');
      expect(next.sc).not.toHaveProperty('notice');

      const whole = await run({ nctIds: SIX, pageSize: 3 });
      expect(whole.sc.unmatchedNctIds).toEqual(['NCT99999999']);
      expect(whole.sc).not.toHaveProperty('notice');
      expect(whole.sc).not.toHaveProperty('nextPageToken');
    });
  });

  it('defers the same IDs on every page of a walk, counting the leaves it added', async () => {
    // 11 + 12 + 12 + 14n − 3 + `&fields=BriefTitle` (18) + `%7CNCTId%7CNCTIdAlias` (21) ≤ 7921.
    const list = [...SIX, ...ids(700, 90_000_000)];
    const first = await search({ nctIds: list, fields: ['BriefTitle'], pageSize: 1 });
    const next = await search({
      nctIds: list,
      fields: ['BriefTitle'],
      pageSize: 1,
      pageToken: first.sc.nextPageToken,
    });
    expect(first.sc.deferredNctIds).toEqual(list.slice(560));
    expect(next.sc.deferredNctIds).toEqual(first.sc.deferredNctIds);
  });

  it('says so when the IDs could not be checked, and answers as it did without the leaves', async () => {
    const { sc, seen } = await search({
      nctIds: ['NCT00797173'],
      fields: ['BriefTitle'],
      query: 'a'.repeat(7830),
    });
    expect(fetchedUrls()[0]?.searchParams.get('fields')).toBe('BriefTitle');
    expect(sc.studies).toEqual([
      { protocolSection: { identificationModule: { briefTitle: 'Title of NCT00080912' } } },
    ]);
    expect(sc.notice).toMatch(/^The request had no room for the two ID fields/);
    expect(seen).toContain(sc.notice);
    expect(sc).not.toHaveProperty('unmatchedNctIds');
  });
});

describe('AREA[] field names reach upstream in the spelling it accepts (#170)', () => {
  const TOOLS = [
    ['search_studies', searchStudies],
    ['get_study_count', getStudyCount],
  ] as const;
  type Criteria = { searchCriteria?: Record<string, unknown> };
  type ErrorWire = { error: { data: Record<string, unknown> } };

  /**
   * A field-validating service: the default /studies/metadata read answers with
   * the AREA fixture, the second tier's two reads (#179) with theirs, and the
   * /studies search with `primary`.
   */
  const validating = (
    primary: () => unknown = () => jsonResponse({ studies: [], totalCount: 7 }),
  ) => {
    mockGetService.mockReturnValue(new ClinicalTrialsService(config, { maxRetries: 0 }));
    mockFetch.mockImplementation((url: URL | string) => {
      const { pathname, searchParams } = new URL(String(url));
      if (pathname === '/v2/studies/metadata') {
        const indexedOnly = searchParams.get('includeIndexedOnly') === 'true';
        return Promise.resolve(jsonResponse(indexedOnly ? INDEXED_METADATA : AREA_METADATA));
      }
      if (pathname === '/v2/studies/search-areas') {
        return Promise.resolve(jsonResponse(SEARCH_AREAS));
      }
      if (pathname === '/v2/studies') return Promise.resolve(primary());
      return Promise.reject(new Error('unmocked fetch'));
    });
  };
  const searches = () => fetchedUrls().filter((u) => u.pathname === '/v2/studies');
  /** Every request but the search: the metadata read, and the second tier's two when a name misses. */
  const metadataRequests = () => fetchedUrls().length - searches().length;
  const rejection400 = (body: string) => ({
    ok: false,
    status: 400,
    statusText: 'HTTP 400',
    headers: new Headers({ 'content-type': 'text/plain' }),
    json: () => Promise.reject(new Error('Not JSON')),
    text: () => Promise.resolve(body),
  });

  it.each(TOOLS)(
    '%s sends and echoes the canonical spelling in advancedFilter and a query parameter',
    async (_name, definition) => {
      validating();
      const result = await throttled(() =>
        runToolContract(definition, {
          advancedFilter: 'AREA[overallstatus]RECRUITING',
          query: 'AREA[StudyFirstSubmitQcDate]RANGE[2024-01-01,MAX]',
          conditionQuery: 'SEARCH[Location](AREA[locationcity]Seattle)',
        }),
      );
      const [sent] = searches();

      expect(result.isError).toBeFalsy();
      expect(sent?.searchParams.get('filter.advanced')).toBe(
        '(AREA[OverallStatus]RECRUITING) AND (NOT AREA[EnrollmentCount]99999999)',
      );
      expect(sent?.searchParams.get('query.term')).toBe(
        'AREA[StudyFirstSubmitQCDate]RANGE[2024-01-01,MAX]',
      );
      expect(sent?.searchParams.get('query.cond')).toBe(
        'SEARCH[Location](AREA[LocationCity]Seattle)',
      );
      expect((result.structuredContent as Criteria).searchCriteria).toMatchObject({
        advancedFilter: 'AREA[OverallStatus]RECRUITING',
        query: 'AREA[StudyFirstSubmitQCDate]RANGE[2024-01-01,MAX]',
        conditionQuery: 'SEARCH[Location](AREA[LocationCity]Seattle)',
      });
      expect(seenText(result)).toContain('advancedFilter: AREA[OverallStatus]RECRUITING');
      expect(seenText(result)).toContain(
        'query: AREA[StudyFirstSubmitQCDate]RANGE[2024-01-01,MAX]',
      );
      expect(metadataRequests()).toBe(1);
    },
  );

  it.each(TOOLS)(
    '%s sends names upstream accepts, and quoted literals, byte-identical',
    async (_name, definition) => {
      validating();
      const advancedFilter =
        'AREA[COLLABORATOR]Pfizer AND AREA[OVERALL-STATUS]RECRUITING AND AREA[NumLocations]RANGE[100,MAX] AND AREA[ConditionSearch]diabetes AND AREA[numlocations]RANGE[1,MAX]';
      // `numlocations` misses the index-only piece NumLocations only by case, which #179 corrects.
      const sentFilter =
        'AREA[COLLABORATOR]Pfizer AND AREA[OVERALL-STATUS]RECRUITING AND AREA[NumLocations]RANGE[100,MAX] AND AREA[ConditionSearch]diabetes AND AREA[NumLocations]RANGE[1,MAX]';
      const query = '"AREA[overallstatus]RECRUITING"';
      const result = await throttled(() =>
        runToolContract(definition, { advancedFilter, query, includeUnknownEnrollment: true }),
      );
      const [sent] = searches();

      expect(sent?.searchParams.get('filter.advanced')).toBe(sentFilter);
      expect(sent?.searchParams.get('query.term')).toBe(query);
      expect((result.structuredContent as Criteria).searchCriteria).toMatchObject({
        advancedFilter: sentFilter,
        query,
      });
    },
  );

  it.each(TOOLS)(
    '%s sends a legacy alt name in another case as the piece it names',
    async (_name, definition) => {
      validating();
      await throttled(() =>
        runToolContract(definition, {
          advancedFilter: 'AREA[Sponsor]Pfizer OR AREA[Collaborator]Pfizer',
          includeUnknownEnrollment: true,
        }),
      );

      expect(searches()[0]?.searchParams.get('filter.advanced')).toBe(
        'AREA[LeadSponsorName]Pfizer OR AREA[CollaboratorName]Pfizer',
      );
    },
  );

  it.each(TOOLS)(
    '%s requests no metadata for a call naming no AREA[] field of its own',
    async (_name, definition) => {
      validating();
      const result = await runToolContract(definition, {
        conditionQuery: 'asthma',
        phaseFilter: 'phase 3',
      });

      expect(result.isError).toBeFalsy();
      expect(fetchedUrls()).toHaveLength(1);
      expect(searches()[0]?.searchParams.get('filter.advanced')).toContain('AREA[Phase]PHASE3');
    },
  );

  it.each(TOOLS)(
    '%s answers a STRUCT piece with field_invalid naming its leaves on both surfaces',
    async (_name, definition) => {
      validating(() =>
        rejection400(
          'Error parsing query in advanced filter: This type of query is not allowed for LeadSponsor',
        ),
      );
      const result = await throttled(() =>
        runToolContract(
          definition,
          { advancedFilter: 'AREA[LeadSponsor]Pfizer' },
          { context: { errors: definition.errors } },
        ),
      );
      const { data } = (result.structuredContent as ErrorWire).error;

      expect(result.isError).toBe(true);
      expect(data).toMatchObject({
        reason: 'field_invalid',
        invalid: ['LeadSponsor'],
        suggestions: {
          LeadSponsor: ['LeadSponsorName', 'LeadSponsorClass', 'AgreementPISponsorEmployee'],
        },
      });
      expect(seenText(result)).toContain(
        "'LeadSponsor' — did you mean 'LeadSponsorName', 'LeadSponsorClass', 'AgreementPISponsorEmployee'?",
      );
      expect(seenText(result)).toContain(`Recovery: ${RECOVERY_HINTS.field_invalid}`);
      expect(seenText(result)).not.toContain('Query syntax error');
      expect(metadataRequests()).toBe(1);
    },
  );

  it.each(TOOLS)(
    '%s keeps today’s message and hint for an unknown name nothing resembles',
    async (_name, definition) => {
      validating(() =>
        rejection400('Error parsing query in advanced filter: Unknown area name: `NotARealField`'),
      );
      const result = await throttled(() =>
        runToolContract(
          definition,
          { advancedFilter: 'AREA[NotARealField]x' },
          { context: { errors: definition.errors } },
        ),
      );

      expect((result.structuredContent as ErrorWire).error.data).toMatchObject({
        reason: 'field_invalid',
        invalid: ['NotARealField'],
      });
      expect((result.structuredContent as ErrorWire).error.data).not.toHaveProperty('suggestions');
      expect(seenText(result)).toContain(
        "Unknown area name: `NotARealField` 'NotARealField' is not a recognized AREA[]-compatible field. Call clinicaltrials_get_field_definitions to look up valid PascalCase piece names.",
      );
      expect(seenText(result)).toContain(`Recovery: ${RECOVERY_HINTS.field_invalid}`);
    },
  );

  it('search_studies fits nctIds on the corrected text, which a fold to a longer piece lengthens', async () => {
    /**
     * `/v2/studies?format=json` (23) + `&query.term=` (12) + 6,183 + `&filter.ids=`
     * (12) + 14n − 3 + `&filter.advanced=` (17) + `AREA%5BLeadSponsorName%5Dx` (26)
     * + the compact index's field list with NCTIdAlias (245), within the 7,921
     * bytes left after the paging reserve: n ≤ 100. Measured on
     * `AREA%5Bsponsor%5Dx` (18), the fit would have taken 101.
     */
    validating();
    const nctIds = ids(200);
    const run = (advancedFilter: string) =>
      runToolContract(searchStudies, { query: 'a'.repeat(6183), nctIds, advancedFilter });
    const [corrected, canonical] = await throttled(async () => [
      await run('AREA[sponsor]x'),
      await run('AREA[LeadSponsorName]x'),
    ]);
    const [first, second] = searches();

    expect(first?.searchParams.get('filter.advanced')).toBe('AREA[LeadSponsorName]x');
    expect(first?.searchParams.get('filter.ids')?.split('|')).toEqual(nctIds.slice(0, 100));
    expect(second?.searchParams.get('filter.ids')).toBe(first?.searchParams.get('filter.ids'));
    expect((corrected.structuredContent as { deferredNctIds?: string[] }).deferredNctIds).toEqual(
      nctIds.slice(100),
    );
    expect((canonical.structuredContent as { deferredNctIds?: string[] }).deferredNctIds).toEqual(
      nctIds.slice(100),
    );
  });
});

/**
 * A valid field named where ClinicalTrials.gov refuses it — inside
 * SEARCH[Location](…) when no site holds it (#183), under RANGE[] when its type
 * takes no range (#187) — reaches the caller as field_invalid with the hint
 * written for that refusal on both surfaces, through each tool's AREA[] name
 * pass and the real service, with `fetch` answering the upstream body verbatim.
 */
describe('a valid field upstream refuses where it stands (#183, #187)', () => {
  const TOOLS = [
    ['search_studies', searchStudies],
    ['get_study_count', getStudyCount],
  ] as const;
  type ErrorWire = { error: { data: Record<string, unknown>; message: string } };

  /** A field-validating service whose /studies search answers HTTP 400 with `body`. */
  const refusing = (body: string) => {
    mockGetService.mockReturnValue(new ClinicalTrialsService(config, { maxRetries: 0 }));
    mockFetch.mockImplementation((url: URL | string) => {
      const { pathname, searchParams } = new URL(String(url));
      if (pathname === '/v2/studies/metadata') {
        const indexedOnly = searchParams.get('includeIndexedOnly') === 'true';
        return Promise.resolve(jsonResponse(indexedOnly ? INDEXED_METADATA : RECORD_METADATA));
      }
      if (pathname === '/v2/studies/search-areas')
        return Promise.resolve(jsonResponse(SEARCH_AREAS));
      if (pathname === '/v2/studies') {
        return Promise.resolve({
          ok: false,
          status: 400,
          statusText: 'HTTP 400',
          headers: new Headers({ 'content-type': 'text/plain' }),
          json: () => Promise.reject(new Error('Not JSON')),
          text: () => Promise.resolve(body),
        });
      }
      return Promise.reject(new Error('unmocked fetch'));
    });
  };
  const call = (definition: (typeof TOOLS)[number][1], input: Record<string, unknown>) =>
    throttled(() =>
      runToolContract(definition as typeof searchStudies, input, {
        context: { errors: definition.errors },
      }),
    );
  const wire = (result: { structuredContent?: unknown }) =>
    (result.structuredContent as ErrorWire).error;

  it.each(TOOLS)(
    '%s answers a study-level field inside SEARCH[Location](…) with the site fields and the form beside it',
    async (_name, definition) => {
      refusing('Error parsing query in advanced filter: `OverallStatus` is outside Location scope');
      const result = await call(definition, {
        advancedFilter: 'SEARCH[Location](AREA[OverallStatus]RECRUITING)',
      });
      const { data, message } = wire(result);
      const hint = (data.recovery as { hint: string }).hint;

      expect(result.isError).toBe(true);
      expect(data).toMatchObject({ reason: 'field_invalid', invalid: ['OverallStatus'] });
      for (const surface of [message, hint]) {
        expect(surface).toContain('LocationStatus');
        expect(surface).toContain(
          'AREA[OverallStatus]RECRUITING AND SEARCH[Location](AREA[LocationCity]Seattle)',
        );
      }
      expect(hint).not.toBe(RECOVERY_HINTS.field_invalid);
      expect(seenText(result)).toContain(`Recovery: ${hint}`);
      expect(seenText(result)).not.toContain('Free-text');
      expect(seenText(result)).not.toContain(RECOVERY_HINTS.query_parse_error);
      // Each expression a caller copies arrives as a code span, never with escaped brackets.
      expect(text(result)).toContain(
        '`AREA[OverallStatus]RECRUITING AND SEARCH[Location](AREA[LocationCity]Seattle)`',
      );
      expect(text(result)).toContain('use `AREA[LocationStatus]` inside the wrapper');
      expect(text(result)).not.toContain('AREA\\[');
    },
  );

  it.each(TOOLS)(
    '%s reads the same refusal in locationQuery, naming the field upstream names',
    async (_name, definition) => {
      refusing('Error parsing query in Location terms: `Phase` is outside Location scope');
      const result = await call(definition, {
        locationQuery: 'SEARCH[Location](AREA[Phase]PHASE2)',
      });

      expect(wire(result).data).toMatchObject({ reason: 'field_invalid', invalid: ['Phase'] });
      expect(seenText(result)).toContain('Error parsing query in Location terms:');
      expect(seenText(result)).toContain('Move AREA[Phase] out of SEARCH[Location](…)');
    },
  );

  it.each(TOOLS)(
    '%s answers a search area inside SEARCH[Location](…) with no did-you-mean',
    async (_name, definition) => {
      refusing('Error parsing query in advanced filter: Unknown area name: `LocationSearch`');
      const result = await call(definition, {
        advancedFilter: 'SEARCH[Location](AREA[LocationSearch]Seattle)',
      });
      const { data } = wire(result);

      expect(data).toMatchObject({ reason: 'field_invalid', invalid: ['LocationSearch'] });
      expect(data).not.toHaveProperty('suggestions');
      expect(seenText(result)).toContain('search areas go outside SEARCH[Location](…)');
      expect(seenText(result)).not.toContain('did you mean');
      expect(text(result)).not.toContain('AREA\\[');
    },
  );

  it.each(TOOLS)(
    '%s answers RANGE[] on NCTId with the StudyFirstPostDate window, not the bracket hint',
    async (_name, definition) => {
      refusing(
        'Error parsing query in advanced filter: RANGE is not supported for nct field protocolSection.identificationModule.nctId',
      );
      const result = await call(definition, {
        conditionQuery: 'tuberculosis',
        advancedFilter: 'AREA[NCTId]RANGE[NCT03000000, NCT04000000]',
      });
      const { data, message } = wire(result);

      expect(data).toMatchObject({ reason: 'field_invalid', invalid: ['NCTId'] });
      expect(message).toContain('bound StudyFirstPostDate instead');
      expect(message).not.toContain('Free-text');
      expect(seenText(result)).not.toContain(RECOVERY_HINTS.query_parse_error);
      expect(seenText(result)).toContain(
        'Recovery: Bound the first posting date instead of the NCT ID, since NCT IDs are assigned in first-posting order: AREA[StudyFirstPostDate]RANGE[2017-01-01, 2018-12-31].',
      );
      expect(text(result)).toContain('`AREA[StudyFirstPostDate]RANGE[2017-01-01, 2018-12-31]`');
      expect(text(result)).not.toContain('RANGE\\[');
    },
  );

  it.each(TOOLS)(
    '%s names BriefTitle from the path of a RANGE[] on it',
    async (_name, definition) => {
      refusing(
        'Error parsing query in advanced filter: RANGE is not supported for text field protocolSection.identificationModule.briefTitle',
      );
      const result = await call(definition, {
        conditionQuery: 'tuberculosis',
        advancedFilter: 'AREA[BriefTitle]RANGE[a, z]',
      });

      expect(wire(result).data).toMatchObject({ reason: 'field_invalid', invalid: ['BriefTitle'] });
      expect(seenText(result)).toContain(
        "Recovery: Match 'BriefTitle' by value instead of by range",
      );
    },
  );

  it.each(TOOLS)(
    '%s names LeadSponsor for a RANGE[] upstream refuses before the group refusal',
    async (_name, definition) => {
      refusing(
        'Error parsing query in advanced filter: RANGE is not supported for Sponsor field protocolSection.sponsorCollaboratorsModule.leadSponsor',
      );
      const result = await call(definition, { advancedFilter: 'AREA[LeadSponsor]RANGE[a, z]' });

      expect(wire(result).data).toMatchObject({
        reason: 'field_invalid',
        invalid: ['LeadSponsor'],
      });
      expect(seenText(result)).toContain("Name one of the leaf pieces of 'LeadSponsor' instead");
    },
  );

  it.each(
    TOOLS.flatMap(([name, definition]) => [
      [
        name,
        'advanced filter',
        definition,
        { advancedFilter: 'AREA[ConditionSearch]RANGE[1, 2]' },
      ] as const,
      [name, 'Conditions or disease', definition, { conditionQuery: 'RANGE[1, 2]' }] as const,
    ]),
  )(
    '%s answers a RANGE[] over several fields in %s with the AREA[Field] guidance and no field blamed',
    async (_name, where, definition, input) => {
      refusing(`Error parsing query in ${where}: RANGE is not supported for multiple (7) fields`);
      const result = await call(definition, input);
      const { data } = wire(result);

      expect(data).toMatchObject({ reason: 'field_invalid' });
      expect(data).not.toHaveProperty('invalid');
      expect(seenText(result)).toContain('RANGE[] needs AREA[Field] naming one of the date');
      expect(seenText(result)).toContain(
        'Recovery: Name one field before the range with AREA[Field], as in AREA[StartDate]RANGE[2020-01-01, MAX];',
      );
      expect(text(result)).toContain('`AREA[StartDate]RANGE[2020-01-01, MAX]`');
      expect(text(result)).not.toContain('RANGE\\[');
    },
  );

  it.each(TOOLS)(
    '%s keeps a bad RANGE bound a query_parse_error, its declared hint’s expressions as code spans',
    async (_name, definition) => {
      refusing(
        'Error parsing query in advanced filter: Cannot parse number for `protocolSection.designModule.enrollmentInfo.count` field',
      );
      const result = await call(definition, { advancedFilter: 'AREA[EnrollmentCount]RANGE[a, z]' });

      expect(wire(result).data).toMatchObject({
        reason: 'query_parse_error',
        recovery: { hint: RECOVERY_HINTS.query_parse_error },
      });
      expect(seenText(result)).toContain(
        'Query syntax error: Cannot parse number for `protocolSection.designModule.enrollmentInfo.count` field.',
      );
      expect(seenText(result)).toContain(`Recovery: ${RECOVERY_HINTS.query_parse_error}`);
      expect(text(result)).toContain(
        '`AREA[FieldName]value`, `SEARCH[Location](…)`, or `AREA[FieldName]RANGE[min, max]` with each bound a number',
      );
      expect(text(result)).toContain('in double quotes, as `"HER2[2+]"`, in query');
      expect(text(result)).not.toContain('\\[2');
      expect(text(result)).not.toContain('AREA\\[');
    },
  );

  it.each(TOOLS)(
    '%s keeps an unknown name inside SEARCH[Location](…) today’s message and declared hint',
    async (_name, definition) => {
      refusing('Error parsing query in advanced filter: Unknown area name: `Bogus`');
      const result = await call(definition, { advancedFilter: 'SEARCH[Location](AREA[Bogus]x)' });

      expect(wire(result).data).toMatchObject({ reason: 'field_invalid', invalid: ['Bogus'] });
      expect(seenText(result)).toContain(
        "Unknown area name: `Bogus` 'Bogus' is not a recognized AREA[]-compatible field.",
      );
      expect(seenText(result)).toContain(`Recovery: ${RECOVERY_HINTS.field_invalid}`);
    },
  );

  /**
   * A DISTANCE[] or RANGE[] term inside SEARCH[Location](…), which upstream
   * answers with a Java exception naming no field, is field_invalid with no
   * field blamed and a hint of its own (#206).
   */
  describe('a DISTANCE[] or RANGE[] term inside SEARCH[Location](…) (#206)', () => {
    const NULL_PIECE =
      'Cannot invoke "gov.nih.nlm.ncbi.ctg.common.datadefs.Piece.getDataType()" because the return value of "java.util.Map.get(Object)" is null';
    const BESIDE = 'AREA[LocationGeoPoint]DISTANCE[lat,lon,radius] AND SEARCH[Location](…)';
    const radiusInside = 'SEARCH[Location](AREA[LocationGeoPoint]DISTANCE[47.6062,-122.3321,25mi])';

    it.each(TOOLS)(
      '%s answers a radius inside the wrapper with the form beside it, geoFilter, and no field blamed',
      async (_name, definition) => {
        refusing(`Error parsing query in advanced filter: ${NULL_PIECE}`);
        const result = await call(definition, {
          conditionQuery: 'breast cancer',
          advancedFilter:
            'SEARCH[Location](AREA[LocationGeoPoint]DISTANCE[47.6062,-122.3321,25mi] AND AREA[LocationStatus]RECRUITING)',
        });
        const { data, message } = wire(result);
        const hint = (data.recovery as { hint: string }).hint;

        expect(result.isError).toBe(true);
        expect(data).toMatchObject({ reason: 'field_invalid' });
        expect(data).not.toHaveProperty('invalid');
        for (const surface of [message, hint]) {
          for (const named of [
            'DISTANCE[]',
            'RANGE[]',
            'SEARCH[Location](…)',
            'geoFilter',
            BESIDE,
          ]) {
            expect(surface).toContain(named);
          }
        }
        expect(hint).toContain('clinicaltrials_get_study_record and nearLocation');
        expect(hint).not.toBe(RECOVERY_HINTS.field_invalid);
        expect(seenText(result)).toContain(`Recovery: ${hint}`);
        expect(seenText(result)).not.toContain('Free-text');
        expect(seenText(result)).not.toContain(RECOVERY_HINTS.query_parse_error);
        expect(text(result)).toContain(`\`${BESIDE}\``);
        expect(text(result)).toContain('no `DISTANCE[]` or `RANGE[]` term');
        expect(text(result)).not.toContain('\\[');
      },
    );

    it.each(TOOLS)('%s reads the same refusal in locationQuery', async (_name, definition) => {
      refusing(`Error parsing query in Location terms: ${NULL_PIECE}`);
      const result = await call(definition, { locationQuery: radiusInside });
      const { data } = wire(result);

      expect(data).toMatchObject({ reason: 'field_invalid' });
      expect(data).not.toHaveProperty('invalid');
      expect(seenText(result)).toContain('Error parsing query in Location terms:');
      expect(seenText(result)).toContain(
        'Recovery: Move the DISTANCE[] or RANGE[] term out of SEARCH[Location](…)',
      );
    });
  });

  it.each(TOOLS)(
    '%s answers DISTANCE[] on LocationCity with the one field it takes, not the bracket hint',
    async (_name, definition) => {
      refusing(
        'Error parsing query in advanced filter: DISTANCE is not supported for GeoName field protocolSection.contactsLocationsModule.locations.city',
      );
      const result = await call(definition, {
        advancedFilter: 'AREA[LocationCity]DISTANCE[47.6062,-122.3321,25mi]',
      });
      const { data, message } = wire(result);

      expect(data).toMatchObject({ reason: 'field_invalid', invalid: ['LocationCity'] });
      expect(message).toContain("'LocationCity' takes no DISTANCE[]");
      expect(seenText(result)).toContain(
        'Recovery: Name LocationGeoPoint for a radius, as in AREA[LocationGeoPoint]DISTANCE[lat,lon,radius]',
      );
      expect(seenText(result)).not.toContain(RECOVERY_HINTS.query_parse_error);
      expect(seenText(result)).not.toContain('Free-text');
      expect(text(result)).toContain('`AREA[LocationGeoPoint]DISTANCE[lat,lon,radius]`');
      expect(text(result)).not.toContain('\\[');
    },
  );

  it.each(TOOLS)(
    '%s answers an unreadable DISTANCE[] operand as a query_parse_error restating the operand, not the bracket hint',
    async (_name, definition) => {
      refusing('Error parsing query in advanced filter: Invalid radius in DISTANCE operator');
      const result = await call(definition, {
        advancedFilter: 'AREA[LocationGeoPoint]DISTANCE[47.6062,-122.3321,25]',
      });
      const { data, message } = wire(result);
      const hint = (data.recovery as { hint: string }).hint;

      expect(data).toMatchObject({ reason: 'query_parse_error' });
      expect(hint).not.toBe(RECOVERY_HINTS.query_parse_error);
      expect(message).toContain('DISTANCE[] reads three values, DISTANCE[lat,lon,radius]');
      expect(seenText(result)).toContain(
        'Recovery: Write the radius term as AREA[LocationGeoPoint]DISTANCE[lat,lon,radius] with a latitude from -90 to 90',
      );
      expect(seenText(result)).not.toContain('Free-text');
      expect(text(result)).toContain('`AREA[LocationGeoPoint]DISTANCE[47.6062,-122.3321,25mi]`');
      expect(text(result)).not.toContain('\\[');
    },
  );

  /**
   * find_eligible corrects AREA[] names in query alone and takes no
   * advancedFilter, but a conditions entry without whitespace reaches query.cond
   * as written, so it can carry either refusal; the main search is the request
   * upstream refuses. Its fields lie outside the AREA fixture, so its service
   * skips the local field check, as this file's default service does, and
   * neither refusal reads the field index.
   */
  describe('find_eligible, through a conditions entry', () => {
    const patient = {
      age: 40,
      sex: 'ALL' as const,
      location: { country: 'United States', state: 'Washington', city: 'Seattle' },
    };
    /** Upstream answers the main search HTTP 400 with `body`. */
    const refusingSearch = (body: string) => {
      refusing(body);
      mockGetService.mockReturnValue(
        new ClinicalTrialsService(config, { maxRetries: 0, validateFieldsLocally: false }),
      );
    };
    const eligible = (conditions: string[]) =>
      throttled(() =>
        runToolContract(
          findEligible,
          { ...patient, conditions },
          { context: { errors: findEligible.errors } },
        ),
      );
    /** query.cond as the main search, the call's first request, sent it. */
    const sentConditions = () => fetchedUrls()[0]?.searchParams.get('query.cond');

    it('answers a study-level field inside SEARCH[Location](…) with the site fields and the form beside it', async () => {
      refusingSearch(
        'Error parsing query in Conditions or disease: `Phase` is outside Location scope',
      );
      const result = await eligible(['SEARCH[Location](AREA[Phase]PHASE2)']);
      const { data, message } = wire(result);

      expect(sentConditions()).toBe('SEARCH[Location](AREA[Phase]PHASE2)');
      expect(data).toMatchObject({ reason: 'field_invalid', invalid: ['Phase'] });
      expect(message).toContain('Error parsing query in Conditions or disease:');
      expect(message).toContain('LocationStatus');
      expect(seenText(result)).toContain(
        'Recovery: Move AREA[Phase] out of SEARCH[Location](…) and join it beside the wrapper with AND',
      );
      expect(seenText(result)).not.toContain(RECOVERY_HINTS.field_invalid);
      expect(seenText(result)).not.toContain('Free-text');
      expect(text(result)).toContain('Move `AREA[Phase]` out of `SEARCH[Location](…)`');
      expect(text(result)).not.toContain('AREA\\[');
    });

    it('answers a bare RANGE[] with the AREA[Field] guidance and no field blamed', async () => {
      refusingSearch(
        'Error parsing query in Conditions or disease: RANGE is not supported for multiple (7) fields',
      );
      const result = await eligible(['RANGE[1,2]']);
      const { data } = wire(result);

      expect(sentConditions()).toBe('RANGE[1,2]');
      expect(data).toMatchObject({ reason: 'field_invalid' });
      expect(data).not.toHaveProperty('invalid');
      expect(seenText(result)).toContain('RANGE[] needs AREA[Field] naming one of the date');
      expect(seenText(result)).toContain(
        'Recovery: Name one field before the range with AREA[Field], as in AREA[StartDate]RANGE[2020-01-01, MAX];',
      );
      expect(seenText(result)).not.toContain(RECOVERY_HINTS.query_parse_error);
      expect(seenText(result)).not.toContain('Free-text');
      expect(text(result)).toContain('`AREA[StartDate]RANGE[2020-01-01, MAX]`');
      expect(text(result)).not.toContain('RANGE\\[');
    });

    it('answers a radius inside SEARCH[Location](…) naming the tools that take each radius form (#206)', async () => {
      refusingSearch(
        'Error parsing query in Conditions or disease: Cannot invoke "gov.nih.nlm.ncbi.ctg.common.datadefs.Piece.getDataType()" because the return value of "java.util.Map.get(Object)" is null',
      );
      const entry = 'SEARCH[Location](AREA[LocationGeoPoint]DISTANCE[47.6062,-122.3321,25mi])';
      const result = await eligible([entry]);
      const { data, message } = wire(result);

      expect(sentConditions()).toBe(entry);
      expect(data).toMatchObject({ reason: 'field_invalid' });
      expect(data).not.toHaveProperty('invalid');
      expect(message).toContain('Error parsing query in Conditions or disease:');
      // find_eligible takes neither an advancedFilter nor a geoFilter, so the hint names the tools that do, and its own location.near.
      expect(seenText(result)).toContain(
        'in the advancedFilter of clinicaltrials_search_studies or clinicaltrials_get_study_count, or as geoFilter on clinicaltrials_search_studies or clinicaltrials_get_study_count, or as location.near on clinicaltrials_find_eligible.',
      );
      expect(seenText(result)).not.toContain(RECOVERY_HINTS.field_invalid);
      expect(seenText(result)).not.toContain('Free-text');
      expect(text(result)).toContain(
        '`AREA[LocationGeoPoint]DISTANCE[lat,lon,radius] AND SEARCH[Location](…)`',
      );
      expect(text(result)).not.toContain('\\[');
    });

    it('answers DISTANCE[] on LocationCity naming the path, since it reads no field index', async () => {
      refusingSearch(
        'Error parsing query in Conditions or disease: DISTANCE is not supported for GeoName field protocolSection.contactsLocationsModule.locations.city',
      );
      const entry = 'AREA[LocationCity]DISTANCE[47.6062,-122.3321,25mi]';
      const result = await eligible([entry]);

      expect(sentConditions()).toBe(entry);
      expect(wire(result).data).toMatchObject({
        reason: 'field_invalid',
        invalid: ['protocolSection.contactsLocationsModule.locations.city'],
      });
      expect(seenText(result)).toContain('Recovery: Name LocationGeoPoint for a radius');
      expect(seenText(result)).not.toContain(RECOVERY_HINTS.field_invalid);
      expect(seenText(result)).not.toContain('Free-text');
    });

    it('answers a DISTANCE[] with no radius restating the operand, not the Java exception alone', async () => {
      refusingSearch(
        'Error parsing query in Conditions or disease: Cannot read field "exception" because "radius" is null',
      );
      const entry = 'AREA[LocationGeoPoint]DISTANCE[47.6062,-122.3321]';
      const result = await eligible([entry]);

      expect(sentConditions()).toBe(entry);
      expect(wire(result).data).toMatchObject({ reason: 'query_parse_error' });
      expect(seenText(result)).toContain(
        'Recovery: Write the radius term as AREA[LocationGeoPoint]DISTANCE[lat,lon,radius]',
      );
      expect(seenText(result)).not.toContain(RECOVERY_HINTS.query_parse_error);
      expect(seenText(result)).not.toContain('Free-text');
    });
  });
});

/**
 * ClinicalTrials.gov answers a RANGE[] term inside SEARCH[Location](…) at times
 * with a 400 that names no cause and only repeats the parameter's value as sent
 * (#208). Here `fetch` builds that body from the request it receives, as
 * upstream does, so each case runs through the tool's AREA[] name pass, the
 * service's enrollment sentinel, and the real recognition: the call ends as the
 * Java sentence does (#206), field_invalid blaming no field, the expression as
 * sent a code span, with the levers that take a RANGE[] term's place (#208
 * fold-in); one holding no SEARCH[Location](…) stays a query_parse_error with a
 * hint of its own.
 */
describe('#208 a 400 that only repeats the expression as sent', () => {
  const ZIP_RANGE = 'SEARCH[Location](AREA[LocationZip]RANGE[98000, 98199])';
  const ZIP_VALUES = 'SEARCH[Location](AREA[LocationZip]98101 OR AREA[LocationZip]98102)';
  const TOOLS = [
    ['search_studies', searchStudies],
    ['get_study_count', getStudyCount],
  ] as const;
  type ErrorWire = { error: { data: Record<string, unknown>; message: string } };
  /** Upstream's label for each parameter a case carries the expression in. */
  const LABELS = new Map([
    ['filter.advanced', 'advanced filter'],
    ['query.locn', 'Location terms'],
    ['query.cond', 'Conditions or disease'],
    ['query.term', 'Other terms'],
  ]);
  /** Upstream answers the search HTTP 400, repeating `param` as sent, trailing whitespace trimmed. */
  const repeating = (param: string, validateFieldsLocally = true) => {
    mockGetService.mockReturnValue(
      new ClinicalTrialsService(config, { maxRetries: 0, validateFieldsLocally }),
    );
    mockFetch.mockImplementation((url: URL | string) => {
      const { pathname, searchParams } = new URL(String(url));
      if (pathname === '/v2/studies/metadata') {
        const indexedOnly = searchParams.get('includeIndexedOnly') === 'true';
        return Promise.resolve(jsonResponse(indexedOnly ? INDEXED_METADATA : RECORD_METADATA));
      }
      if (pathname === '/v2/studies/search-areas')
        return Promise.resolve(jsonResponse(SEARCH_AREAS));
      if (pathname === '/v2/studies') {
        const body = `Error parsing query in ${LABELS.get(param)}: Error parsing query: ${searchParams.get(param)?.trimEnd()}`;
        return Promise.resolve({
          ok: false,
          status: 400,
          statusText: 'HTTP 400',
          headers: new Headers({ 'content-type': 'text/plain' }),
          json: () => Promise.reject(new Error('Not JSON')),
          text: () => Promise.resolve(body),
        });
      }
      return Promise.reject(new Error('unmocked fetch'));
    });
  };
  /** `param` as the search request carried it. */
  const sent = (param: string) =>
    fetchedUrls()
      .find((u) => u.pathname === '/v2/studies')
      ?.searchParams.get(param);
  const call = (definition: (typeof TOOLS)[number][1], input: Record<string, unknown>) =>
    throttled(() =>
      runToolContract(definition as typeof searchStudies, input, {
        context: { errors: definition.errors },
      }),
    );
  const wire = (result: { structuredContent?: unknown }) =>
    (result.structuredContent as ErrorWire).error;
  const noCause = (where: string, expression: string) =>
    `Error parsing query in ${where}: ClinicalTrials.gov named no cause and only repeated the expression as sent: ${expression}.`;

  const quotedRefusal = `(AREA[BriefTitle]"RANGE is not supported for text field Foo") AND ${ZIP_RANGE}`;
  /** [where the expression goes, the parameter upstream repeats, the tool input, the value it repeats]. */
  const CASES: readonly (readonly [string, string, Record<string, unknown>, string])[] = [
    [
      'advancedFilter',
      'filter.advanced',
      { advancedFilter: ZIP_RANGE },
      `(${ZIP_RANGE}) AND (NOT AREA[EnrollmentCount]99999999)`,
    ],
    ['locationQuery', 'query.locn', { locationQuery: ZIP_RANGE }, ZIP_RANGE],
    ['conditionQuery', 'query.cond', { conditionQuery: ZIP_RANGE }, ZIP_RANGE],
    ['query', 'query.term', { query: ZIP_RANGE }, ZIP_RANGE],
    [
      'a locationQuery whose quoted phrase holds a refusal sentence',
      'query.locn',
      { locationQuery: quotedRefusal },
      quotedRefusal,
    ],
  ];
  it.each(
    TOOLS.flatMap(([name, definition]) =>
      CASES.map(
        ([where, param, input, expression]) =>
          [name, where, definition, param, input, expression] as const,
      ),
    ),
  )(
    '%s ends as the Java sentence does for %s, quoting the expression as sent',
    async (_name, _where, definition, param, input, expression) => {
      repeating(param);
      const result = await call(definition, input);
      const { data, message } = wire(result);
      const hint = (data.recovery as { hint: string }).hint;

      expect(sent(param)).toBe(expression);
      expect(result.isError).toBe(true);
      expect(data).toMatchObject({ reason: 'field_invalid' });
      expect(data).not.toHaveProperty('invalid');
      expect(message).toContain(noCause(LABELS.get(param) ?? '', expression));
      expect(message).toContain('which no site field is but the count NumLocationContacts');
      expect(message).not.toContain('so the term goes beside the wrapper');
      expect(hint).toMatch(
        /^Inside SEARCH\[Location\]\(…\) RANGE\[\] takes no site field, and beside it none but the count NumLocationContacts: /,
      );
      expect(hint).toContain(
        `or match the site field by value, OR-joining the values inside the wrapper, as in ${ZIP_VALUES}.`,
      );
      expect(hint).not.toBe(RECOVERY_HINTS.field_invalid);
      expect(seenText(result)).toContain(`Recovery: ${hint}`);
      expect(seenText(result)).not.toContain('Free-text');
      expect(seenText(result)).not.toContain(RECOVERY_HINTS.query_parse_error);
      expect(text(result)).toContain(`\`${expression}\``);
      expect(text(result)).toContain(`\`${ZIP_VALUES}\``);
      expect(text(result)).not.toContain('\\[');
    },
  );

  it.each(TOOLS)(
    '%s keeps a repeated expression holding no SEARCH[Location](…) a query_parse_error, with a hint of its own',
    async (_name, definition) => {
      repeating('filter.advanced');
      const result = await call(definition, { advancedFilter: 'AREA[Phase]PHASE2' });
      const { data, message } = wire(result);
      const hint = (data.recovery as { hint: string }).hint;
      const expression = '(AREA[Phase]PHASE2) AND (NOT AREA[EnrollmentCount]99999999)';

      expect(sent('filter.advanced')).toBe(expression);
      expect(data).toMatchObject({ reason: 'query_parse_error' });
      expect(message).toBe(noCause('advanced filter', expression));
      expect(hint).not.toBe(RECOVERY_HINTS.query_parse_error);
      expect(hint).toContain('one at a time');
      expect(seenText(result)).toContain(`Recovery: ${hint}`);
      expect(seenText(result)).not.toContain('Free-text');
      expect(text(result)).toContain(`\`${expression}\``);
      expect(text(result)).toContain('`AREA[…]`, `RANGE[…]`, and `DISTANCE[…]` terms');
      expect(text(result)).not.toContain('\\[');
    },
  );

  it('find_eligible ends the same way for a conditions entry without whitespace, sent as written', async () => {
    repeating('query.cond', false);
    const entry = 'SEARCH[Location](AREA[LocationZip]RANGE[98000,98199])';
    const result = await throttled(() =>
      runToolContract(
        findEligible,
        {
          age: 40,
          sex: 'ALL',
          location: { country: 'United States', state: 'Washington', city: 'Seattle' },
          conditions: [entry],
        },
        { context: { errors: findEligible.errors } },
      ),
    );
    const { data, message } = wire(result);

    expect(sent('query.cond')).toBe(entry);
    expect(data).toMatchObject({ reason: 'field_invalid' });
    expect(data).not.toHaveProperty('invalid');
    expect(message).toContain(noCause('Conditions or disease', entry));
    expect(seenText(result)).toContain(
      `in the advancedFilter of clinicaltrials_search_studies or clinicaltrials_get_study_count, or as geoFilter on clinicaltrials_search_studies or clinicaltrials_get_study_count, or as location.near on clinicaltrials_find_eligible; or match the site field by value, OR-joining the values inside the wrapper, as in ${ZIP_VALUES}.`,
    );
    expect(text(result)).toContain(`\`${ZIP_VALUES}\``);
    expect(seenText(result)).not.toContain(RECOVERY_HINTS.field_invalid);
    expect(seenText(result)).not.toContain('Free-text');
    expect(text(result)).toContain(`\`${entry}\``);
    expect(text(result)).not.toContain('\\[');
  });
});

describe('curly double quotes (#256) and Côte d’Ivoire expansion (#258)', () => {
  const TOOLS = [
    ['search_studies', searchStudies],
    ['get_study_count', getStudyCount],
  ] as const;
  const sent = (param: string) =>
    fetchedUrls()
      .filter((u) => u.pathname === '/v2/studies')
      .at(-1)
      ?.searchParams.get(param);

  it.each(TOOLS)(
    '%s rewrites closed curly double quotes and echoes them on both surfaces',
    async (_name, definition) => {
      mockFetch.mockResolvedValue(jsonResponse({ studies: [], totalCount: 13_981 }));
      const result = await runToolContract(definition, { query: '“heart failure”' });

      expect(sent('query.term')).toBe('"heart failure"');
      expect(result.structuredContent).toMatchObject({
        searchCriteria: { query: '"heart failure"' },
      });
      expect(seenText(result)).toContain('query: "heart failure"');
    },
  );

  it.each([
    [
      'AREA[] curly phrase',
      { advancedFilter: 'AREA[Condition]“heart failure”', includeUnknownEnrollment: true },
      'filter.advanced',
      'AREA[Condition]"heart failure"',
      { advancedFilter: 'AREA[Condition]"heart failure"' },
    ],
    [
      'brackets inside curly pair',
      { query: '“HER2[2+]”' },
      'query.term',
      '"HER2[2+]"',
      { query: '"HER2[2+]"' },
    ],
    [
      'curly pair inside straight quotes',
      { query: '"heart “failure”"' },
      'query.term',
      '"heart “failure”"',
      { query: '"heart “failure”"' },
    ],
    [
      'unclosed curly quote',
      { query: '“heart failure' },
      'query.term',
      '“heart failure',
      { query: '“heart failure' },
    ],
  ])(
    'search_studies handles %s',
    async (_label, input, upstreamParam, expectedUpstream, expectedCriteria) => {
      mockFetch.mockResolvedValue(jsonResponse({ studies: [], totalCount: 10 }));
      const result = await throttled(() => runToolContract(searchStudies, input));

      expect(sent(upstreamParam)).toBe(expectedUpstream);
      expect(result.structuredContent).toMatchObject({ searchCriteria: expectedCriteria });
    },
  );

  it('find_eligible rewrites curly quotes in query and strips them cleanly in conditions and location', async () => {
    mockFetch.mockResolvedValue(jsonResponse({ studies: [study('NCT00000001')], totalCount: 1 }));
    const res1 = await throttled(() =>
      runToolContract(findEligible, {
        age: 50,
        sex: 'ALL',
        conditions: ['“heart failure”'],
        query: '“KRAS G12C”',
        location: { country: 'United States', city: '“Seattle”' },
      }),
    );
    expect(sent('query.cond')).toBe('"heart failure"');
    expect(sent('query.term')).toBe('"KRAS G12C"');
    expect(sent('query.locn')).toBe(
      'SEARCH[Location](Seattle AND AREA[LocationCountry]"United States")',
    );
    expect(res1.structuredContent).toMatchObject({
      searchCriteria: {
        conditionQuery: '"heart failure"',
        query: '"KRAS G12C"',
      },
    });
  });

  it('find_eligible strips rewritten curly quotes on single-word conditions', async () => {
    mockFetch.mockResolvedValue(jsonResponse({ studies: [study('NCT00000002')], totalCount: 1 }));
    await throttled(() =>
      runToolContract(findEligible, {
        age: 50,
        sex: 'ALL',
        conditions: ['“melanoma”'],
        location: { country: 'United States' },
      }),
    );
    expect(sent('query.cond')).toBe('melanoma');
  });

  // Both spellings of the text, and the country field, which resolves the name
  // written without accents. As text that name finds no further study, so the
  // accent notice, which would send the caller to try it, stays away.
  it.each([
    ['bare curly', 'Côte d’Ivoire'],
    ['bare straight', "Côte d'Ivoire"],
    ['quoted curly', '"Côte d’Ivoire"'],
    ['quoted straight', '"Côte d\'Ivoire"'],
    ['curly-quoted curly (#256 + #258)', '“Côte d’Ivoire”'],
  ])(
    'search_studies and get_study_count search locationQuery (%s) in both spellings and as a country',
    async (_label, given) => {
      for (const [, definition] of TOOLS) {
        const answer = async (locationQuery: string) => {
          mockFetch.mockReset();
          mockFetch.mockResolvedValue(jsonResponse({ studies: [], totalCount: 114 }));
          return await throttled(() => runToolContract(definition, { locationQuery }));
        };
        const result = await answer(given);
        const locn = sent('query.locn') ?? '';

        expect(locn).toContain("Côte d'Ivoire");
        expect(locn).toContain('Côte d’Ivoire');
        expect(locn).toContain('OR AREA[LocationCountry]"Cote d\'Ivoire"');
        expect(result.structuredContent).toMatchObject({
          searchCriteria: { locationQuery: locn },
        });
        expect(seenText(result)).toContain(`locationQuery: ${locn}`);
        expect(seenText(result)).not.toContain('only one spelling was sent');

        await answer(locn);
        expect(sent('query.locn')).toBe(locn);
      }
    },
  );

  it.each(TOOLS)(
    '%s expands query for Côte d’Ivoire, skips AREA[LocationCountry], and keeps #243 straight apostrophes',
    async (_name, definition) => {
      mockFetch.mockReset();
      mockFetch.mockResolvedValue(jsonResponse({ studies: [], totalCount: 132 }));
      await throttled(() => runToolContract(definition, { query: 'Côte d’Ivoire' }));
      expect(sent('query.term')).toBe("(Côte d'Ivoire OR Côte d’Ivoire)");

      mockFetch.mockReset();
      mockFetch.mockResolvedValue(jsonResponse({ studies: [], totalCount: 114 }));
      await throttled(() =>
        runToolContract(definition, {
          advancedFilter: 'AREA[LocationCountry]“Côte d’Ivoire”',
          includeUnknownEnrollment: true,
        }),
      );
      expect(sent('filter.advanced')).toBe('AREA[LocationCountry]"Côte d\'Ivoire"');

      mockFetch.mockReset();
      mockFetch.mockResolvedValue(jsonResponse({ studies: [], totalCount: 233 }));
      await throttled(() =>
        runToolContract(definition, {
          locationQuery: 'L’Aquila',
          conditionQuery: 'Crohn’s disease',
          sponsorQuery: 'Children’s Oncology Group',
        }),
      );
      expect(sent('query.locn')).toBe('L\'Aquila OR AREA[LocationCountry]"L\'Aquila"');
      expect(sent('query.cond')).toBe("Crohn's disease");
      expect(sent('query.spons')).toBe("Children's Oncology Group");
    },
  );

  it('find_eligible keeps location.country as AREA[LocationCountry] while expanding query for Côte d’Ivoire', async () => {
    mockFetch.mockResolvedValue(jsonResponse({ studies: [study('NCT00000003')], totalCount: 1 }));
    const res = await throttled(() =>
      runToolContract(findEligible, {
        age: 35,
        sex: 'ALL',
        conditions: ['malaria'],
        query: '“Côte d’Ivoire”',
        location: { country: 'Côte d’Ivoire' },
      }),
    );

    expect(sent('query.locn')).toBe(
      'SEARCH[Location]((AREA[LocationCountry]"Côte d\'Ivoire" OR AREA[LocationCountry]"Cote d\'Ivoire"))',
    );
    expect(sent('query.term')).toBe('("Côte d\'Ivoire" OR "Côte d’Ivoire")');
    expect(res.structuredContent).toMatchObject({
      searchCriteria: {
        query: '("Côte d\'Ivoire" OR "Côte d’Ivoire")',
        location:
          'SEARCH[Location]((AREA[LocationCountry]"Côte d\'Ivoire" OR AREA[LocationCountry]"Cote d\'Ivoire"))',
      },
    });
  });

  it('replaying expanded searchCriteria through toIndexedText + expandCoteDIvoire stays idempotent across all 3 tools', async () => {
    for (const [, definition] of TOOLS) {
      for (const replayed of [
        "(Côte d'Ivoire OR Côte d’Ivoire)",
        '("Côte d\'Ivoire" OR "Côte d’Ivoire")',
      ]) {
        mockFetch.mockReset();
        mockFetch.mockResolvedValue(jsonResponse({ studies: [], totalCount: 114 }));
        const result = await throttled(() => runToolContract(definition, { query: replayed }));
        expect(sent('query.term')).toBe(replayed);
        expect(result.structuredContent).toMatchObject({ searchCriteria: { query: replayed } });
      }
    }

    mockFetch.mockReset();
    mockFetch.mockResolvedValue(jsonResponse({ studies: [study('NCT00000003')], totalCount: 1 }));
    await throttled(() =>
      runToolContract(findEligible, {
        age: 35,
        sex: 'ALL',
        conditions: ['malaria'],
        query: '("Côte d\'Ivoire" OR "Côte d’Ivoire")',
        location: { country: 'Côte d’Ivoire' },
      }),
    );
    expect(sent('query.term')).toBe('("Côte d\'Ivoire" OR "Côte d’Ivoire")');
  });
});

/**
 * ClinicalTrials.gov reads a comma with no bare word beside it as a term that
 * matches nothing (#265). Which commas those are is tabled in
 * expression-syntax.test.ts; these cases prove each parameter goes through the
 * pass, last, and is echoed as sent.
 */
describe('commas between phrases and groups (#265)', () => {
  const TOOLS = [
    ['search_studies', searchStudies],
    ['get_study_count', getStudyCount],
  ] as const;
  const SENT_AS: Record<string, string> = {
    query: 'query.term',
    conditionQuery: 'query.cond',
    interventionQuery: 'query.intr',
    locationQuery: 'query.locn',
    sponsorQuery: 'query.spons',
    titleQuery: 'query.titles',
    outcomeQuery: 'query.outc',
    advancedFilter: 'filter.advanced',
  };
  const search = () => fetchedUrls().find((u) => u.pathname === '/v2/studies')?.searchParams;
  const patient = { age: 50, sex: 'ALL' as const, location: { country: 'United States' } };

  it.each(
    TOOLS.flatMap(([name, definition]) =>
      (
        [
          ['query', '"diabetes", "obesity"', '"diabetes" AND "obesity"'],
          ['conditionQuery', '"diabetes", OR "obesity"', '"diabetes" OR "obesity"'],
          ['interventionQuery', '(aspirin), (warfarin)', '(aspirin) AND (warfarin)'],
          ['sponsorQuery', '"Pfizer", "BioNTech"', '"Pfizer" AND "BioNTech"'],
          ['titleQuery', '"migraine",', '"migraine"'],
          ['outcomeQuery', '"pain", NOT "nausea"', '"pain" AND NOT "nausea"'],
          [
            'locationQuery',
            'SEARCH[Location](Seattle), SEARCH[Location](Boston)',
            'SEARCH[Location](Seattle) AND SEARCH[Location](Boston)',
          ],
          [
            'advancedFilter',
            'AREA[EnrollmentCount]RANGE[100, 1000], AREA[StudyType]INTERVENTIONAL',
            'AREA[EnrollmentCount]RANGE[100, 1000] AND AREA[StudyType]INTERVENTIONAL',
          ],
          // A bare word beside the comma, as upstream reads it already.
          ['conditionQuery', '"diabetes", obesity', '"diabetes", obesity'],
          ['query', 'NCT00000102, NCT00000103', 'NCT00000102, NCT00000103'],
        ] as const
      ).map((row) => [name, ...row, definition] as const),
    ),
  )('%s sends and echoes %s %s as %s', async (_name, param, given, expected, definition) => {
    mockFetch.mockResolvedValue(jsonResponse({ studies: [], totalCount: 19 }));
    for (const value of [given, expected]) {
      mockFetch.mockClear();
      const result = await throttled(() =>
        runToolContract(definition as typeof searchStudies, {
          [param]: value,
          includeUnknownEnrollment: true,
        }),
      );

      expect(search()?.get(SENT_AS[param] as string)).toBe(expected);
      expect(result.structuredContent).toMatchObject({ searchCriteria: { [param]: expected } });
      expect(seenText(result)).toContain(`${param}: ${expected}`);
    }
  });

  it.each(TOOLS)(
    '%s joins what the earlier passes leave beside a comma: quoted ALL, Côte d’Ivoire',
    async (_name, definition) => {
      mockFetch.mockResolvedValue(jsonResponse({ studies: [], totalCount: 3 }));
      await throttled(() =>
        runToolContract(definition as typeof searchStudies, {
          query: '"Abidjan", "Côte d’Ivoire"',
          advancedFilter: 'AREA[Sex]ALL, AREA[Phase]"PHASE2"',
          includeUnknownEnrollment: true,
        }),
      );

      expect(search()?.get('query.term')).toBe(
        '"Abidjan" AND ("Côte d\'Ivoire" OR "Côte d’Ivoire")',
      );
      expect(search()?.get('filter.advanced')).toBe('AREA[Sex]"ALL" AND AREA[Phase]"PHASE2"');
    },
  );

  it.each(TOOLS)(
    '%s sends no comma between the parts of locationQuery "Abidjan", "Côte d’Ivoire"',
    async (_name, definition) => {
      mockFetch.mockResolvedValue(jsonResponse({ studies: [], totalCount: 85 }));
      const result = await throttled(() =>
        runToolContract(definition as typeof searchStudies, {
          locationQuery: '"Abidjan", "Côte d’Ivoire"',
        }),
      );
      const sent = search()?.get('query.locn') ?? '';

      expect(sent).toContain('"Abidjan" AND ');
      // Both spellings of the text, and the country field, which knows only the first (#258).
      expect(sent).toContain('("Côte d\'Ivoire" OR "Côte d’Ivoire")');
      expect(sent).toContain('AREA[LocationCountry]"Cote d\'Ivoire"');
      expect(sent).not.toContain(',');
      expect(result.structuredContent).toMatchObject({ searchCriteria: { locationQuery: sent } });
    },
  );

  it('find_eligible joins them in query and in a conditions entry sent bare, and echoes both', async () => {
    mockFetch.mockResolvedValue(jsonResponse({ studies: [study('NCT00000004')], totalCount: 1 }));
    const result = await throttled(() =>
      runToolContract(findEligible, {
        ...patient,
        conditions: ['(asthma),(COPD)', 'lung cancer'],
        query: '"KRAS G12C", "sotorasib"',
      }),
    );

    expect(search()?.get('query.cond')).toBe('(asthma) AND (COPD) OR "lung cancer"');
    expect(search()?.get('query.term')).toBe('"KRAS G12C" AND "sotorasib"');
    expect(result.structuredContent).toMatchObject({
      searchCriteria: {
        conditionQuery: '(asthma) AND (COPD) OR "lung cancer"',
        query: '"KRAS G12C" AND "sotorasib"',
      },
    });
    expect(seenText(result)).toContain('"KRAS G12C" AND "sotorasib"');
  });

  it('find_eligible keeps the commas of a phrase it quotes and of a list of NCT IDs', async () => {
    mockFetch.mockResolvedValue(jsonResponse({ studies: [study('NCT00000004')], totalCount: 1 }));
    await throttled(() =>
      runToolContract(findEligible, {
        ...patient,
        conditions: ['(asthma), (COPD)'],
        query: 'NCT00000102, NCT00000103',
      }),
    );

    expect(search()?.get('query.cond')).toBe('"(asthma), (COPD)"');
    expect(search()?.get('query.term')).toBe('(NCT00000102, NCT00000103)');
  });
});

describe('blank RANGE[] sides, unitless/invalid ages, and unreadable dates (#261)', () => {
  const TOOLS = [
    ['search_studies', searchStudies],
    ['get_study_count', getStudyCount],
  ] as const;

  const QUERY_PARAMS = [
    'query',
    'conditionQuery',
    'interventionQuery',
    'locationQuery',
    'sponsorQuery',
    'titleQuery',
    'outcomeQuery',
    'advancedFilter',
  ] as const;

  const wire = (result: { structuredContent?: unknown }) =>
    (
      result.structuredContent as {
        error: { message: string; data: Record<string, unknown> };
      }
    ).error;

  const sent = (param: string) =>
    fetchedUrls()
      .filter((u) => u.pathname === '/v2/studies')
      .at(-1)
      ?.searchParams.get(param);

  const refusing = (body: string) => {
    mockFetch.mockReset();
    mockFetch.mockResolvedValue({
      ok: false,
      status: 400,
      statusText: 'Bad Request',
      headers: new Headers({ 'content-type': 'text/plain' }),
      text: () => Promise.resolve(body),
      json: () => Promise.reject(new Error('plain text')),
    });
  };

  it.each(TOOLS)(
    '%s rejects blank RANGE[] sides across every query/filter parameter before any upstream request',
    async (_name, definition) => {
      for (const param of QUERY_PARAMS) {
        mockFetch.mockReset();
        const result = await throttled(() =>
          runToolContract(
            definition,
            { [param]: 'AREA[StartDate]RANGE[2015-01-01,]' },
            { context: { errors: definition.errors } },
          ),
        );

        expect(result.isError).toBe(true);
        expect(mockFetch).not.toHaveBeenCalled();
        const { data, message } = wire(result);
        const hint = (data.recovery as { hint: string }).hint;
        expect(data).toMatchObject({
          reason: 'query_parse_error',
          param,
          value: 'RANGE[2015-01-01,]',
        });
        expect(message).toContain(`Invalid RANGE[] in ${param}: 'RANGE[2015-01-01,]'`);
        expect(message).toContain('MIN');
        expect(message).toContain('MAX');
        expect(message).toContain('RANGE[2015-01-01, MAX]');
        expect(hint).not.toBe(RECOVERY_HINTS.query_parse_error);
        expect(seenText(result)).toContain(`Recovery: ${hint}`);
        expect(seenText(result)).not.toContain('Free-text');
        expect(text(result)).toContain(`\`${param}\``);
        expect(text(result)).not.toContain(`\\\`${param}\\\``);
        expect(text(result)).toContain('`RANGE[2015-01-01, MAX]`');
        expect(text(result)).toContain('`RANGE[2015-01-01,]`');
        expect(text(result)).not.toContain('RANGE\\[');
      }
    },
  );

  it.each([
    ['blank upper date', 'AREA[StartDate]RANGE[2015-01-01,]', 'RANGE[2015-01-01,]'],
    ['blank lower date', 'AREA[StartDate]RANGE[,2015-01-01]', 'RANGE[,2015-01-01]'],
    ['blank both', 'AREA[StartDate]RANGE[,]', 'RANGE[,]'],
    ['blank whitespace both', 'AREA[StartDate]RANGE[ , ]', 'RANGE[ , ]'],
    ['blank lower age', 'AREA[MaximumAge]RANGE[,18 years]', 'RANGE[,18 years]'],
    ['blank upper count', 'AREA[EnrollmentCount]RANGE[100,]', 'RANGE[100,]'],
  ] as const)(
    'search_studies rejects %s (%s) locally with 0 upstream requests',
    async (_label, advancedFilter, expectedValue) => {
      mockFetch.mockReset();
      const result = await throttled(() =>
        runToolContract(
          searchStudies,
          { advancedFilter },
          { context: { errors: searchStudies.errors } },
        ),
      );
      expect(result.isError).toBe(true);
      expect(mockFetch).not.toHaveBeenCalled();
      expect(wire(result).data).toMatchObject({
        reason: 'query_parse_error',
        param: 'advancedFilter',
        value: expectedValue,
      });
    },
  );

  it('find_eligible rejects blank RANGE[] sides in conditions and query before any upstream request', async () => {
    const base = {
      age: 40,
      sex: 'ALL' as const,
      location: { country: 'United States' },
    };

    mockFetch.mockReset();
    const fromCond = await throttled(() =>
      runToolContract(
        findEligible,
        { ...base, conditions: ['asthma', 'AREA[StartDate]RANGE[2015-01-01,]'] },
        { context: { errors: findEligible.errors } },
      ),
    );
    expect(fromCond.isError).toBe(true);
    expect(mockFetch).not.toHaveBeenCalled();
    expect(wire(fromCond).data).toMatchObject({
      reason: 'query_parse_error',
      param: 'conditions',
      value: 'RANGE[2015-01-01,]',
    });

    mockFetch.mockReset();
    const fromQuery = await throttled(() =>
      runToolContract(
        findEligible,
        { ...base, conditions: ['asthma'], query: 'AREA[MaximumAge]RANGE[,18 years]' },
        { context: { errors: findEligible.errors } },
      ),
    );
    expect(fromQuery.isError).toBe(true);
    expect(mockFetch).not.toHaveBeenCalled();
    expect(wire(fromQuery).data).toMatchObject({
      reason: 'query_parse_error',
      param: 'query',
      value: 'RANGE[,18 years]',
    });
  });

  it('allows straight-quoted, curly-quoted (#256), and unclosed RANGE[ forms to reach upstream', async () => {
    for (const query of ['"RANGE[2015-01-01,]"', '“RANGE[2015-01-01,]”']) {
      mockFetch.mockReset();
      mockFetch.mockResolvedValue(jsonResponse({ studies: [], totalCount: 0 }));
      const result = await throttled(() =>
        runToolContract(getStudyCount, { query }, { context: { errors: getStudyCount.errors } }),
      );
      expect(result.isError).toBeFalsy();
      expect(mockFetch).toHaveBeenCalledTimes(1);
      expect(sent('query.term')).toBe('"RANGE[2015-01-01,]"');
    }

    // Unclosed bracket is not caught by the blank-side check; upstream reports the missing ']'.
    refusing("Error parsing query in advanced filter: missing ']' at '<EOF>'");
    const unclosed = await throttled(() =>
      runToolContract(
        getStudyCount,
        { advancedFilter: 'AREA[StartDate]RANGE[2015-01-01,' },
        { context: { errors: getStudyCount.errors } },
      ),
    );
    expect(unclosed.isError).toBe(true);
    expect(mockFetch).toHaveBeenCalledTimes(1);
    expect(wire(unclosed).message).toContain("missing a closing ']'");
  });

  it.each(TOOLS)(
    '%s renders age-unit and unreadable-date 400s with dedicated hints and code spans',
    async (_name, definition) => {
      refusing(
        'Error parsing query in advanced filter: No enum constant gov.nih.nlm.ncbi.ctg.esplugin.essie.TimeParts.Unit.',
      );
      const unitless = await throttled(() =>
        runToolContract(
          definition,
          { advancedFilter: 'AREA[MinimumAge]RANGE[0, 6 years]' },
          { context: { errors: definition.errors } },
        ),
      );
      expect(unitless.isError).toBe(true);
      expect(wire(unitless).data).toMatchObject({ reason: 'query_parse_error' });
      expect(wire(unitless).message).not.toMatch(/gov\.nih\.nlm|TimeParts|Free-text/);
      expect(seenText(unitless)).not.toContain(RECOVERY_HINTS.query_parse_error);
      expect(text(unitless)).toContain('`RANGE[0 years, 18 years]`');
      expect(text(unitless)).not.toContain('RANGE\\[');

      refusing(
        'Error parsing query in advanced filter: No enum constant gov.nih.nlm.ncbi.ctg.esplugin.essie.TimeParts.Unit.YR',
      );
      const badUnit = await throttled(() =>
        runToolContract(
          definition,
          { advancedFilter: 'AREA[MinimumAge]18 yrs' },
          { context: { errors: definition.errors } },
        ),
      );
      expect(badUnit.isError).toBe(true);
      expect(wire(badUnit).message).toContain("Unrecognized age unit 'YR'");
      expect(wire(badUnit).message).not.toMatch(/gov\.nih\.nlm|TimeParts|Free-text/);
      expect(seenText(badUnit)).not.toContain(RECOVERY_HINTS.query_parse_error);

      refusing(
        'Error parsing query in advanced filter: Unknown date format for field `protocolSection.statusModule.startDateStruct.date`',
      );
      const badDate = await throttled(() =>
        runToolContract(
          definition,
          { advancedFilter: 'AREA[StartDate]RANGE[20150101, MAX]' },
          { context: { errors: definition.errors } },
        ),
      );
      expect(badDate.isError).toBe(true);
      expect(wire(badDate).data).toMatchObject({ reason: 'query_parse_error' });
      expect(wire(badDate).message).toContain('yyyy-MM-dd');
      expect(wire(badDate).message).not.toContain('Free-text');
      expect(seenText(badDate)).not.toContain(RECOVERY_HINTS.query_parse_error);
      expect(text(badDate)).toContain('`AREA[StartDate]RANGE[2015-01-01, MAX]`');
      expect(text(badDate)).not.toContain('AREA\\[');
    },
  );
});
