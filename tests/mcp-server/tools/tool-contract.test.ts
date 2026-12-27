/**
 * @fileoverview Framework-pipeline contract suite for every tool definition.
 * The per-tool suites elsewhere call `handler` and `format` directly; this file
 * drives each definition through `runToolContract` — input parse, handler,
 * output-schema parse, format, enrichment merge — and asserts the two surfaces
 * that direct calls never reach: structured output validated against the
 * declared `output` schema, and the dual-surface error envelope a thrown
 * `McpError` becomes on the wire (`isError`, `structuredContent.error.code`,
 * `.data.reason`, and the `Recovery:` line mirrored into `content[]`).
 * @module tests/mcp-server/tools/tool-contract
 */

import { z } from '@cyanheads/mcp-ts-core';
import {
  JsonRpcErrorCode,
  notFound,
  rateLimited,
  serviceUnavailable,
  timeout,
  validationError,
} from '@cyanheads/mcp-ts-core/errors';
import { runToolContract, toolContractSuite } from '@cyanheads/mcp-ts-core/testing/vitest';
import { httpErrorFromResponse } from '@cyanheads/mcp-ts-core/utils';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { readMarkdown } from '../../helpers/commonmark.js';
import { loadStudyFixture } from '../../helpers/format-parity.js';

const { mockGetService, mockReadDocument } = vi.hoisted(() => ({
  mockGetService: vi.fn(),
  mockReadDocument: vi.fn(),
}));

vi.mock('@/services/clinical-trials/clinical-trials-service.js', () => ({
  getClinicalTrialsService: mockGetService,
}));
vi.mock('@/services/study-documents/study-document-service.js', () => ({
  getStudyDocumentService: () => ({ read: mockReadDocument }),
}));

import { findEligible } from '@/mcp-server/tools/definitions/find-eligible.tool.js';
import { getFieldDefinitions } from '@/mcp-server/tools/definitions/get-field-definitions.tool.js';
import { getFieldValues } from '@/mcp-server/tools/definitions/get-field-values.tool.js';
import { getStudy } from '@/mcp-server/tools/definitions/get-study.tool.js';
import { getStudyCount } from '@/mcp-server/tools/definitions/get-study-count.tool.js';
import { getStudyDocument } from '@/mcp-server/tools/definitions/get-study-document.tool.js';
import { getStudyResults } from '@/mcp-server/tools/definitions/get-study-results.tool.js';
import { searchStudies } from '@/mcp-server/tools/definitions/search-studies.tool.js';
import { RECOVERY_HINTS } from '@/mcp-server/tools/utils/recovery-hints.js';
import type { FieldNode } from '@/services/clinical-trials/types.js';

/**
 * Verbatim ClinicalTrials.gov records — a completed study carrying every
 * results module and a recruiting one carrying none. Real payloads keep the
 * success cases from asserting an empty shape past a stub.
 */
const completedStudy = loadStudyFixture('nct03722472');
const recruitingStudy = loadStudyFixture('nct06323538');

const metadata: FieldNode[] = [
  {
    name: 'protocolSection',
    piece: 'ProtocolSection',
    type: 'OBJECT',
    children: [
      {
        name: 'identificationModule',
        piece: 'IdentificationModule',
        type: 'OBJECT',
        children: [
          {
            name: 'nctId',
            piece: 'NCTId',
            type: 'STRING',
            description: 'The NCT identifier for the study.',
          },
        ],
      },
      {
        name: 'designModule',
        piece: 'DesignModule',
        type: 'OBJECT',
        children: [
          {
            name: 'enrollmentInfo',
            piece: 'EnrollmentCount',
            type: 'INTEGER',
            description: 'Number of participants enrolled in the study.',
          },
        ],
      },
    ],
  },
];

const mockService = {
  classifyProjection: vi.fn(),
  countStudies: vi.fn(),
  getAreaIndex: vi.fn(),
  getFieldValues: vi.fn(),
  getMetadata: vi.fn(),
  getStudiesBatch: vi.fn(),
  getStudy: vi.fn(),
  getStudyDocuments: vi.fn(),
  groupStudies: vi.fn(),
  maxPageSize: 200,
  resolveGroupFields: vi.fn(),
  searchFieldDefinitions: vi.fn(),
  searchStudies: vi.fn(),
};

beforeEach(() => {
  vi.clearAllMocks();
  mockGetService.mockReturnValue(mockService as never);
  mockService.getAreaIndex.mockResolvedValue(undefined);
  mockService.classifyProjection.mockResolvedValue('other');
  mockService.searchStudies.mockResolvedValue({
    studies: [recruitingStudy],
    totalCount: 1,
  });
  mockService.countStudies.mockResolvedValue(1);
  mockService.resolveGroupFields.mockResolvedValue([
    { piece: 'Phase', path: 'protocolSection.designModule.phases', multiValued: true },
  ]);
  mockService.getStudy.mockResolvedValue(completedStudy);
  mockService.getStudyDocuments.mockResolvedValue({
    nctId: 'NCT03722472',
    documents: [
      {
        filename: 'Prot_SAP_000.pdf',
        hasProtocol: true,
        hasSap: true,
        downloadUrl: 'https://cdn.clinicaltrials.gov/large-docs/72/NCT03722472/Prot_SAP_000.pdf',
      },
    ],
  });
  mockReadDocument.mockResolvedValue({
    characters: 26,
    contentsPages: [],
    garbledPages: [],
    missingCharacterMaps: [],
    outline: [{ level: 1, page: 2, title: 'Sample size' }],
    pages: ['Protocol', 'Sample size is 120'],
    textlessPages: [],
  });
  mockService.getStudiesBatch.mockResolvedValue([completedStudy]);
  mockService.getMetadata.mockResolvedValue(metadata);
  mockService.searchFieldDefinitions.mockResolvedValue({
    entries: [
      {
        piece: 'EnrollmentCount',
        path: 'protocolSection.designModule.enrollmentInfo',
        name: 'enrollmentInfo',
        type: 'INTEGER',
        description: 'Number of participants enrolled in the study.',
      },
    ],
    total: 1,
  });
  mockService.getFieldValues.mockResolvedValue({
    stats: [
      {
        field: 'protocolSection.statusModule.overallStatus',
        piece: 'OverallStatus',
        type: 'ENUM',
        uniqueValuesCount: 2,
        topValues: [
          { value: 'COMPLETED', studiesCount: 200_000 },
          { value: 'RECRUITING', studiesCount: 60_000 },
        ],
      },
    ],
  });
});

const eligibleInput = {
  age: 55,
  sex: 'ALL' as const,
  conditions: ['Type 2 Diabetes'],
  location: { country: 'United States', state: 'Washington', city: 'Seattle' },
};

toolContractSuite(searchStudies, {
  success: [
    {
      name: 'returns a bounded study index for a condition query',
      input: { conditionQuery: 'diabetes', pageSize: 5 },
      expected: { totalCount: 1 },
    },
    {
      name: 'echoes the caller field selection when fields are named',
      input: { conditionQuery: 'diabetes', fields: ['NCTId', 'BriefTitle'] },
      expected: { requestedFields: ['NCTId', 'BriefTitle'] },
    },
  ],
  errors: [
    {
      name: 'rejects a whitespace-only query',
      input: { conditionQuery: '   ' },
      code: JsonRpcErrorCode.ValidationError,
      reason: 'blank_value',
    },
    {
      name: 'rejects a fields list carrying a blank entry',
      input: { conditionQuery: 'diabetes', fields: ['NCTId', ' '] },
      code: JsonRpcErrorCode.ValidationError,
      reason: 'blank_value',
    },
  ],
});

describe('search_studies deferredNctIds survives the output schema (#163)', () => {
  it('carries the IDs the request had no room for beside the studies it returned', async () => {
    mockService.searchStudies.mockResolvedValue({
      studies: [recruitingStudy],
      totalCount: 1,
      deferredIds: ['NCT00000002', 'NCT00000003'],
    });
    const result = await runToolContract(searchStudies, {
      nctIds: ['NCT06323538', 'NCT00000002', 'NCT00000003'],
    });
    const structured = result.structuredContent as {
      deferredNctIds?: string[];
      searchCriteria: { nctIds: string[] };
    };

    expect(result.isError).toBeFalsy();
    expect(structured.deferredNctIds).toEqual(['NCT00000002', 'NCT00000003']);
    expect(structured.searchCriteria.nctIds).toEqual(['NCT06323538']);
    expect(readMarkdown((result.content as { text: string }[])[0]!.text)).toContain(
      'follow-up call with the same criteria: NCT00000002, NCT00000003',
    );
  });
});

toolContractSuite(getStudy, {
  success: [
    {
      name: 'returns a single study record by NCT ID',
      input: { nctId: 'NCT03722472' },
      async assert(result) {
        const structured = result.structuredContent as { study: Record<string, unknown> };
        expect(structured.study).toBeDefined();
        expect(JSON.stringify(result.content)).toContain('NCT03722472');
      },
    },
  ],
});

toolContractSuite(getStudyDocument, {
  success: [
    {
      name: 'returns the outline of the only document',
      input: { nctId: 'NCT03722472' },
      expected: { totalPages: 2, outline: [{ level: 1, page: 2, title: 'Sample size' }] },
    },
    {
      name: 'returns the passages holding a phrase',
      input: { nctId: 'NCT03722472', find: 'sample size' },
      expected: {
        terms: [{ term: 'sample size', matches: 1, onPages: '2' }],
        passages: [{ page: 2, terms: ['sample size'], matches: 1, text: 'Sample size is 120' }],
        totalPassages: 1,
      },
    },
    {
      name: 'returns whole pages',
      input: { nctId: 'NCT03722472', pages: '1' },
      expected: { pages: [{ page: 1, text: 'Protocol' }] },
    },
  ],
  errors: [
    {
      name: 'rejects a find entry with nothing to match on',
      input: { nctId: 'NCT03722472', find: ['sample size', '≥'] },
      code: JsonRpcErrorCode.ValidationError,
      reason: 'blank_value',
    },
    {
      name: 'rejects a page list it cannot read',
      input: { nctId: 'NCT03722472', pages: '0' },
      code: JsonRpcErrorCode.ValidationError,
      reason: 'pages_invalid',
    },
    {
      name: 'rejects a document the study does not have',
      input: { nctId: 'NCT03722472', document: 'icf' },
      code: JsonRpcErrorCode.NotFound,
      reason: 'document_not_found',
    },
  ],
});

toolContractSuite(getStudyResults, {
  success: [
    {
      name: 'returns outcome and adverse-event sections for a completed study',
      input: { nctIds: 'NCT03722472' },
      async assert(result) {
        const structured = result.structuredContent as {
          results: { hasResults: boolean; nctId: string }[];
        };
        expect(structured.results).toHaveLength(1);
        expect(structured.results[0]?.nctId).toBe('NCT03722472');
        expect(structured.results[0]?.hasResults).toBe(true);
      },
    },
    {
      // The fixture carries 10 outcome measures, so this window sits mid-list
      // and every continuation field has to survive the output-schema parse.
      name: 'reports the next offset for a bounded outcome window',
      input: { nctIds: 'NCT03722472', sections: 'outcomes', outcomeLimit: 3, outcomeOffset: 3 },
      async assert(result) {
        const structured = result.structuredContent as {
          results: { filtersApplied?: Record<string, number>; outcomes?: unknown[] }[];
          truncated?: boolean;
        };
        expect(structured.results[0]?.outcomes).toHaveLength(3);
        expect(structured.results[0]?.filtersApplied).toMatchObject({
          totalOutcomes: 10,
          outcomeLimit: 3,
          outcomeOffset: 3,
          nextOutcomeOffset: 6,
        });
        expect(structured.truncated).toBe(true);
        expect(JSON.stringify(result.content)).toContain('next outcomeOffset 6');
      },
    },
  ],
  errors: [
    {
      name: 'rejects an empty nctIds list',
      input: { nctIds: [] },
      code: JsonRpcErrorCode.ValidationError,
      reason: 'blank_value',
    },
    {
      name: 'rejects an offset the requested sections exclude',
      input: { nctIds: 'NCT03722472', sections: 'baseline', outcomeOffset: 2 },
      code: JsonRpcErrorCode.ValidationError,
      reason: 'offset_not_applicable',
    },
    {
      name: 'rejects an offset in summary mode',
      input: { nctIds: 'NCT03722472', summary: true, seriousEventOffset: 2 },
      code: JsonRpcErrorCode.ValidationError,
      reason: 'offset_not_applicable',
    },
  ],
});

toolContractSuite(getFieldValues, {
  success: [
    {
      name: 'returns enum value statistics for a single field',
      input: { fields: 'OverallStatus' },
      async assert(result) {
        const structured = result.structuredContent as {
          fieldStats: { piece: string; topValues?: { value: string }[] }[];
        };
        expect(structured.fieldStats[0]?.piece).toBe('OverallStatus');
        expect(JSON.stringify(result.content)).toContain('COMPLETED');
      },
    },
  ],
  errors: [
    {
      name: 'rejects an empty fields list',
      input: { fields: [] },
      code: JsonRpcErrorCode.ValidationError,
      reason: 'blank_value',
    },
  ],
});

toolContractSuite(getFieldDefinitions, {
  success: [
    {
      name: 'lists the top-level sections in overview mode',
      input: { mode: 'overview' as const },
      async assert(result) {
        const structured = result.structuredContent as { totalFields: number };
        expect(structured.totalFields).toBeGreaterThan(0);
      },
    },
    {
      name: 'ranks keyword matches in search mode',
      input: { mode: 'search' as const, query: 'enrollment', limit: 5 },
      async assert(result) {
        expect(JSON.stringify(result.content)).toContain('EnrollmentCount');
      },
    },
  ],
  errors: [
    {
      name: 'reports an unresolvable drill path',
      input: { mode: 'drill' as const, path: 'protocolSection.noSuchModule' },
      code: JsonRpcErrorCode.NotFound,
      reason: 'path_not_found',
    },
    {
      name: 'reports an argument belonging to another mode',
      input: { mode: 'overview' as const, query: 'enrollment' },
      code: JsonRpcErrorCode.ValidationError,
      reason: 'mode_mismatch',
    },
    {
      name: 'reports a whitespace-only search query',
      input: { mode: 'search' as const, query: ' ' },
      code: JsonRpcErrorCode.ValidationError,
      reason: 'blank_value',
    },
    {
      name: 'reports an omitted search query',
      input: { mode: 'search' as const },
      code: JsonRpcErrorCode.ValidationError,
      reason: 'mode_requires',
    },
    {
      name: 'reports an omitted drill path',
      input: { mode: 'drill' as const },
      code: JsonRpcErrorCode.ValidationError,
      reason: 'mode_requires',
    },
  ],
});

toolContractSuite(getStudyCount, {
  success: [
    {
      name: 'returns the match count without fetching studies',
      input: { conditionQuery: 'diabetes' },
      expected: { totalCount: 1 },
    },
  ],
  errors: [
    {
      name: 'rejects a whitespace-only advanced filter',
      input: { advancedFilter: ' ' },
      code: JsonRpcErrorCode.ValidationError,
      reason: 'blank_value',
    },
  ],
});

toolContractSuite(findEligible, {
  success: [
    {
      name: 'matches a patient profile to recruiting trials',
      input: eligibleInput,
      async assert(result) {
        const structured = result.structuredContent as { studies: unknown[] };
        expect(Array.isArray(structured.studies)).toBe(true);
      },
    },
  ],
  errors: [
    {
      name: 'rejects an empty conditions list',
      input: { ...eligibleInput, conditions: [] },
      code: JsonRpcErrorCode.ValidationError,
      reason: 'blank_value',
    },
    {
      name: 'rejects a blank location country',
      input: { ...eligibleInput, location: { country: '  ' } },
      code: JsonRpcErrorCode.ValidationError,
      reason: 'blank_value',
    },
  ],
});

/**
 * The defect in #119 was silent loss at the wire boundary, not in rendering:
 * the service returns the provider's statistics untouched, and
 * `def.output.parse()` stripped every key the schema did not declare. A
 * `format()`-only test cannot see that — these drive the full pipeline and
 * assert the values survive into `structuredContent`.
 */
describe('get_field_values statistics variants survive the output schema (#119)', () => {
  const variants = [
    {
      field: 'protocolSection.designModule.enrollmentInfo.count',
      piece: 'EnrollmentCount',
      type: 'INTEGER',
      missingStudiesCount: 90210,
      min: 1234567,
      max: 88888888,
      avg: 5481.161989122102,
    },
    {
      field: 'protocolSection.syntheticModule.ratio',
      piece: 'SyntheticRatio',
      type: 'NUMBER',
      missingStudiesCount: 606,
      min: 0.125,
      max: 99.875,
      avg: 42.4242,
    },
    {
      field: 'protocolSection.statusModule.startDateStruct.date',
      piece: 'StartDate',
      type: 'DATE',
      missingStudiesCount: 5362,
      min: '1900-01',
      max: '2099-01-01',
      formats: ['yyyy-MM', 'yyyy-MM-dd'],
    },
    {
      field: 'protocolSection.designModule.targetDuration',
      piece: 'TargetDuration',
      type: 'STRING',
      missingStudiesCount: 584791,
      uniqueValuesCount: 241,
      topValues: [{ value: '6 Months', studiesCount: 3042 }],
      longest: { value: '2250 Months', length: 11, nctId: 'NCT05910151' },
    },
  ];

  /** Run the mixed request through the framework pipeline once per assertion block. */
  const run = async () => {
    mockService.getFieldValues.mockResolvedValue({ stats: structuredClone(variants) });
    return runToolContract(getFieldValues, {
      fields: ['EnrollmentCount', 'SyntheticRatio', 'StartDate', 'TargetDuration'],
    });
  };

  it('keeps min, max, avg, formats, and longest in structuredContent', async () => {
    const result = await run();
    const stats = (result.structuredContent as { fieldStats: Record<string, unknown>[] })
      .fieldStats;

    expect(stats).toEqual(variants);
  });

  it('preserves a partial date bound as written, with no Date coercion', async () => {
    const result = await run();
    const stats = (result.structuredContent as { fieldStats: Record<string, unknown>[] })
      .fieldStats;
    const date = stats.find((s) => s.piece === 'StartDate')!;

    expect(date.min).toBe('1900-01');
    expect(date.max).toBe('2099-01-01');
    expect(date.formats).toEqual(['yyyy-MM', 'yyyy-MM-dd']);
  });

  it('renders every surviving statistic into content[] as well', async () => {
    const result = await run();
    const text = (result.content as { text: string }[])[0]!.text;

    expect(text).toContain('avg: 5481.161989122102');
    expect(text).toContain('avg: 42.4242');
    expect(text).toContain('min: 1900-01');
    expect(text).toContain('date formats: yyyy-MM, yyyy-MM-dd');
    expect(text).toContain('longest value: "2250 Months" (11 characters, in NCT05910151)');
    expect(text).not.toContain('No recorded values for this field.');
  });
});

/**
 * #161 bounds `longest.value` in the handler and adds `longest.truncated` plus an
 * enrichment `notice`; #165 flags `uniqueValuesCounted: false` beside the
 * provider's `uniqueValuesCount: 0` for a field it does not count, and the 0
 * must still survive. Both change what `structuredContent` carries, so they are
 * proven through `output.parse()` and the enrichment merge.
 */
describe('get_field_values longest preview and uncounted fields on the wire (#161, #165)', () => {
  const description = `START ${'d'.repeat(32_334)} END`;

  const run = async () => {
    mockService.getFieldValues.mockResolvedValue({
      stats: [
        {
          field: 'protocolSection.descriptionModule.detailedDescription',
          piece: 'DetailedDescription',
          type: 'STRING',
          missingStudiesCount: 200_268,
          uniqueValuesCount: 0,
          longest: { value: description, length: 32_344, nctId: 'NCT06708767' },
        },
      ],
    });
    return runToolContract(getFieldValues, { fields: 'DetailedDescription' });
  };

  it('delivers the preview, truncated flag, full length, uncounted flag, and notice in structuredContent', async () => {
    const result = await run();
    const structured = result.structuredContent as {
      fieldStats: Record<string, unknown>[];
      notice?: string;
    };

    expect(description).toHaveLength(32_344);
    // The provider's 0 reaches structuredContent unchanged, flagged as no count.
    expect(structured.fieldStats[0]!.uniqueValuesCount).toBe(0);
    expect(structured.fieldStats[0]!.uniqueValuesCounted).toBe(false);
    expect(structured.fieldStats[0]).toEqual({
      field: 'protocolSection.descriptionModule.detailedDescription',
      piece: 'DetailedDescription',
      type: 'STRING',
      missingStudiesCount: 200_268,
      uniqueValuesCount: 0,
      uniqueValuesCounted: false,
      longest: {
        value: description.slice(0, 2000),
        length: 32_344,
        nctId: 'NCT06708767',
        truncated: true,
      },
    });
    expect(structured.notice).toContain(
      'clinicaltrials_search_studies with {"nctIds":["NCT06708767"],"fields":["DetailedDescription"]}',
    );
  });

  it('renders the same preview, the uncounted header, and the notice into content[]', async () => {
    const result = await run();
    const structured = result.structuredContent as { notice: string };
    const text = (result.content as { text: string }[]).map((b) => b.text).join('\n');

    expect(text).toContain('(STRING, distinct values not counted):');
    expect(text).not.toContain('0 unique values');
    expect(text).toContain(
      `longest value (first 2000 of 32344 characters, in NCT06708767): "${description.slice(0, 2000)}"`,
    );
    expect(text).not.toContain(' END');
    expect(text).toContain(structured.notice);
  });
});

/**
 * The recovery hint is mirrored into `content[]` as a `Recovery:` line, so it is
 * the guidance a `content[]`-only client actually reads. #113: every parameter
 * below is required, and following an "omit it" lead would return the bare
 * -32602 the typed contract exists to replace.
 */
describe('blank_value recovery on the wire (#113)', () => {
  /** Each case invokes its own definition, so the input stays typed against it. */
  const cases = [
    { name: 'fields', run: () => runToolContract(getFieldValues, { fields: [] }) },
    { name: 'nctIds', run: () => runToolContract(getStudyResults, { nctIds: [] }) },
    {
      name: 'conditions',
      run: () => runToolContract(findEligible, { ...eligibleInput, conditions: [] }),
    },
    {
      name: 'location.country',
      run: () => runToolContract(findEligible, { ...eligibleInput, location: { country: '  ' } }),
    },
  ];

  it.each(cases)(
    'leads the $name recovery with supplying a value, not omitting it',
    async ({ name, run }) => {
      const result = await run();
      const text = (result.content as { text: string }[])[0]!.text;

      expect(result.isError).toBe(true);
      expect(text).toContain(`Parameter '${name}' was supplied with a blank value`);
      expect(text).toContain('Recovery: Supply a value containing non-whitespace');
      expect(text.indexOf('Recovery: Supply')).toBeLessThan(text.indexOf('omit it entirely'));

      const error = (result.structuredContent as { error: { data: Record<string, unknown> } })
        .error;
      expect(error.data.reason).toBe('blank_value');
      expect(error.data.param).toBe(name);
    },
  );
});

/**
 * The service throws `data.reason` alone and never carries a hint: it serves
 * several tools and a resource, each declaring its own contract. The framework
 * fills `data.recovery` from the calling definition's `errors[]` entry, so the
 * hint reaching the wire — structured and as the `Recovery:` line — is the one
 * the tool declares.
 */
describe('service-thrown reasons carry the declaring tool hint on the wire', () => {
  /** The upstream 414 as the service raises it (#163): sizes only, no upstream body. */
  const tooLong = () =>
    validationError(
      'ClinicalTrials.gov rejected the request as too long (HTTP 414): its URL path and query string come to 9134 bytes, and the registry accepts at most 8177.',
      { reason: 'request_too_long', requestBytes: 9134, maxRequestBytes: 8177 },
    );
  const cases = [
    {
      name: 'search_studies field_invalid',
      reason: 'field_invalid' as const,
      arrange: () =>
        mockService.searchStudies.mockRejectedValue(
          validationError("Invalid field name: 'Bogus'.", { reason: 'field_invalid' }),
        ),
      run: () => runToolContract(searchStudies, { conditionQuery: 'diabetes', fields: ['Bogus'] }),
    },
    {
      name: 'search_studies ids_not_found',
      reason: 'ids_not_found' as const,
      arrange: () =>
        mockService.searchStudies.mockRejectedValue(
          notFound('Study ID(s) not found or rejected by API: NCT00000000.', {
            reason: 'ids_not_found',
          }),
        ),
      run: () => runToolContract(searchStudies, { nctIds: ['NCT00000000'] }),
    },
    {
      name: 'search_studies sort_invalid',
      reason: 'sort_invalid' as const,
      arrange: () =>
        mockService.searchStudies.mockRejectedValue(
          validationError("Invalid value for `sort`: 'Bogus:desc'.", {
            reason: 'sort_invalid',
            value: 'Bogus:desc',
          }),
        ),
      run: () => runToolContract(searchStudies, { conditionQuery: 'diabetes', sort: 'Bogus:desc' }),
    },
    {
      name: 'search_studies page_token_invalid',
      reason: 'page_token_invalid' as const,
      arrange: () =>
        mockService.searchStudies.mockRejectedValue(
          validationError('ClinicalTrials.gov rejected pageToken as malformed.', {
            reason: 'page_token_invalid',
          }),
        ),
      run: () =>
        runToolContract(searchStudies, { conditionQuery: 'ALS', pageToken: 'invalidtoken' }),
    },
    {
      name: 'get_study_count field_invalid from an AREA[] name',
      reason: 'field_invalid' as const,
      arrange: () =>
        mockService.countStudies.mockRejectedValue(
          validationError(
            "Error parsing query in advanced filter: This type of query is not allowed for LeadSponsor. 'LeadSponsor' — did you mean 'LeadSponsorName'?",
            { reason: 'field_invalid', invalid: ['LeadSponsor'] },
          ),
        ),
      run: () => runToolContract(getStudyCount, { advancedFilter: 'AREA[LeadSponsor]Pfizer' }),
    },
    {
      name: 'get_study_count query_parse_error',
      reason: 'query_parse_error' as const,
      arrange: () =>
        mockService.countStudies.mockRejectedValue(
          validationError("Query syntax error near '['.", { reason: 'query_parse_error' }),
        ),
      run: () => runToolContract(getStudyCount, { query: 'foo [bar' }),
    },
    {
      name: 'get_study study_not_found',
      reason: 'study_not_found' as const,
      arrange: () =>
        mockService.getStudy.mockRejectedValue(
          notFound('Study NCT00000000 not found', { reason: 'study_not_found' }),
        ),
      run: () => runToolContract(getStudy, { nctId: 'NCT00000000' }),
    },
    {
      name: 'get_study_document study_not_found',
      reason: 'study_not_found' as const,
      arrange: () =>
        mockService.getStudyDocuments.mockRejectedValue(
          notFound('Study NCT00000000 not found', { reason: 'study_not_found' }),
        ),
      run: () => runToolContract(getStudyDocument, { nctId: 'NCT00000000' }),
    },
    {
      name: 'get_field_values field_invalid',
      reason: 'field_invalid' as const,
      arrange: () =>
        mockService.getFieldValues.mockRejectedValue(
          validationError("Invalid field name: 'Bogus'.", { reason: 'field_invalid' }),
        ),
      run: () => runToolContract(getFieldValues, { fields: 'Bogus' }),
    },
    {
      name: 'find_eligible rate_limited',
      reason: 'rate_limited' as const,
      arrange: () =>
        mockService.searchStudies.mockRejectedValue(
          rateLimited('Rate limited by ClinicalTrials.gov after 3 retries', {
            reason: 'rate_limited',
          }),
        ),
      run: () => runToolContract(findEligible, eligibleInput),
    },
    {
      name: 'search_studies request_too_long',
      reason: 'request_too_long' as const,
      arrange: () => mockService.searchStudies.mockRejectedValue(tooLong()),
      run: () => runToolContract(searchStudies, { query: 'a'.repeat(9099) }),
    },
    {
      name: 'get_study_count request_too_long',
      reason: 'request_too_long' as const,
      arrange: () => mockService.countStudies.mockRejectedValue(tooLong()),
      run: () => runToolContract(getStudyCount, { query: 'a'.repeat(9099) }),
    },
    {
      name: 'get_study_count cohort_too_large',
      reason: 'cohort_too_large' as const,
      arrange: () =>
        mockService.groupStudies.mockRejectedValue(
          validationError('24808 studies match, and groupBy reads at most 20000.', {
            reason: 'cohort_too_large',
            totalCount: 24_808,
            maxStudies: 20_000,
          }),
        ),
      run: () => runToolContract(getStudyCount, { conditionQuery: 'diabetes', groupBy: 'Phase' }),
    },
    {
      name: 'get_study_count cohort_changed',
      reason: 'cohort_changed' as const,
      arrange: () =>
        mockService.groupStudies.mockRejectedValue(
          serviceUnavailable(
            "ClinicalTrials.gov's data changed while its studies were being read: 2000 of 5000 were read, so no groups are given.",
            { reason: 'cohort_changed' },
          ),
        ),
      run: () => runToolContract(getStudyCount, { conditionQuery: 'asthma', groupBy: 'Phase' }),
    },
    {
      name: 'get_field_values request_too_long',
      reason: 'request_too_long' as const,
      arrange: () => mockService.getFieldValues.mockRejectedValue(tooLong()),
      run: () => runToolContract(getFieldValues, { fields: 'OverallStatus' }),
    },
    {
      name: 'find_eligible request_too_long',
      reason: 'request_too_long' as const,
      arrange: () => mockService.searchStudies.mockRejectedValue(tooLong()),
      run: () => runToolContract(findEligible, eligibleInput),
    },
    {
      name: 'find_eligible field_invalid from an AREA[] name in a condition',
      reason: 'field_invalid' as const,
      arrange: () =>
        mockService.searchStudies.mockRejectedValue(
          validationError(
            'Error parsing query in Conditions or disease: Unknown area name: `FooBar`',
            { reason: 'field_invalid', invalid: ['FooBar'] },
          ),
        ),
      run: () => runToolContract(findEligible, { ...eligibleInput, conditions: ['AREA[FooBar]x'] }),
    },
    {
      name: 'find_eligible enum_invalid from an AREA[] value in a condition',
      reason: 'enum_invalid' as const,
      arrange: () =>
        mockService.searchStudies.mockRejectedValue(
          validationError('Invalid value in an AREA[Phase] expression.', {
            reason: 'enum_invalid',
            validValues: ['NA', 'EARLY_PHASE1', 'PHASE1', 'PHASE2', 'PHASE3', 'PHASE4'],
          }),
        ),
      run: () =>
        runToolContract(findEligible, { ...eligibleInput, conditions: ['AREA[Phase]PHASE9'] }),
    },
    {
      name: 'find_eligible query_parse_error from a condition',
      reason: 'query_parse_error' as const,
      arrange: () =>
        mockService.searchStudies.mockRejectedValue(
          validationError('Query syntax error: inner bool query clause cannot be null.', {
            reason: 'query_parse_error',
          }),
        ),
      run: () => runToolContract(findEligible, { ...eligibleInput, conditions: ['(asthma)OR'] }),
    },
  ];

  it.each(cases)('$name', async ({ arrange, reason, run }) => {
    arrange();
    const result = await run();
    const text = readMarkdown((result.content as { text: string }[])[0]!.text);
    const error = (result.structuredContent as { error: { data: Record<string, unknown> } }).error;

    expect(result.isError).toBe(true);
    expect(error.data.reason).toBe(reason);
    expect(error.data.recovery).toEqual({ hint: RECOVERY_HINTS[reason] });
    expect(text).toContain(`Recovery: ${RECOVERY_HINTS[reason]}`);
  });
});

describe('get_study_count grouping contracts (#272)', () => {
  it('declares both of its reasons, only the one a repeat clears as retryable', () => {
    const declared = getStudyCount.errors?.filter((e) => e.reason.startsWith('cohort_'));

    expect(declared).toEqual([
      {
        reason: 'cohort_too_large',
        code: JsonRpcErrorCode.ValidationError,
        when: 'groupBy was given, and more than 20,000 studies match or the fields named hold more than 300,000 distinct values among them. The error carries the totalCount.',
        recovery: RECOVERY_HINTS.cohort_too_large,
        thrownBy: 'service',
      },
      {
        reason: 'cohort_changed',
        code: JsonRpcErrorCode.ServiceUnavailable,
        when: 'ClinicalTrials.gov updated its data while groupBy was reading the matching studies, so the pages no longer add up to one set.',
        recovery: RECOVERY_HINTS.cohort_changed,
        retryable: true,
        thrownBy: 'service',
      },
    ]);
  });

  it.each([
    [
      'the total and the limit of a set too large',
      validationError('24808 studies match, and groupBy reads at most 20000.', {
        reason: 'cohort_too_large',
        totalCount: 24_808,
        maxStudies: 20_000,
      }),
      { totalCount: 24_808, maxStudies: 20_000 },
      ['24808 studies match', 'groupBy reads at most 20000', '(reason cohort_too_large)'],
    ],
    [
      'that a changed set can be asked for again',
      serviceUnavailable('2000 of 5000 were read, so no groups are given.', {
        reason: 'cohort_changed',
      }),
      { retryable: true },
      ['2000 of 5000 were read', '(reason cohort_changed · retryable)'],
    ],
  ])('says on both surfaces %s', async (_label, thrown, data, said) => {
    mockService.groupStudies.mockRejectedValue(thrown);

    const result = await runToolContract(getStudyCount, { query: 'x', groupBy: 'Phase' });
    const { error } = result.structuredContent as { error: { data: Record<string, unknown> } };
    const text = readMarkdown((result.content as { text: string }[])[0]!.text);

    expect(error.data).toMatchObject(data);
    expect(result.structuredContent).not.toHaveProperty('breakdowns');
    for (const words of said) expect(text).toContain(words);
  });
});

/**
 * A valid field upstream refuses where it stands — a study-level field inside
 * SEARCH[Location](…) (#183), RANGE[] on a field that takes none (#187) — is
 * thrown with a hint of its own, since the declared `field_invalid` hint (look
 * the name up) misdirects for a name that is right, and with the expressions it
 * quotes as `literals`. The framework fills the declared hint only when a throw
 * carries none, so the explicit one reaches both surfaces, every expression a
 * code span a caller copies without Markdown escapes. The kinds are tabled at
 * the service seam; these prove each declaring tool's wiring.
 */
describe('an explicit field_invalid hint outranks the declared one on the wire (#183, #187)', () => {
  const BESIDE = 'AREA[OverallStatus]RECRUITING AND SEARCH[Location](AREA[LocationCity]Seattle)';
  const hint = `Move AREA[OverallStatus] out of SEARCH[Location](…) and join it beside the wrapper with AND, as in ${BESIDE}. For one site's own recruiting status, use AREA[LocationStatus] inside the wrapper.`;
  const literals = ['AREA[OverallStatus]', 'SEARCH[Location](…)', BESIDE, 'AREA[LocationStatus]'];
  /** The refusal as the service raises it, for the parameter upstream names as `where`. */
  const outsideLocationScope = (where: string) =>
    validationError(
      `Error parsing query in ${where}: \`OverallStatus\` is outside Location scope. SEARCH[Location](…) holds only the fields of one site, so 'OverallStatus', a field of the study, goes beside it, joined with AND: ${BESIDE}.`,
      { reason: 'field_invalid', invalid: ['OverallStatus'], recovery: { hint } },
      { literals },
    );
  const misplaced = 'SEARCH[Location](AREA[OverallStatus]RECRUITING)';
  const cases = [
    {
      name: 'search_studies',
      arrange: () =>
        mockService.searchStudies.mockRejectedValue(outsideLocationScope('advanced filter')),
      run: () => runToolContract(searchStudies, { advancedFilter: misplaced }),
    },
    {
      name: 'get_study_count',
      arrange: () =>
        mockService.countStudies.mockRejectedValue(outsideLocationScope('Location terms')),
      run: () => runToolContract(getStudyCount, { locationQuery: misplaced }),
    },
    {
      name: 'find_eligible',
      arrange: () =>
        mockService.searchStudies.mockRejectedValue(outsideLocationScope('Conditions or disease')),
      run: () => runToolContract(findEligible, { ...eligibleInput, conditions: [misplaced] }),
    },
  ];

  it.each(cases)('$name', async ({ arrange, run }) => {
    arrange();
    const result = await run();
    const raw = (result.content as { text: string }[])[0]!.text;
    const error = (result.structuredContent as { error: { data: Record<string, unknown> } }).error;

    expect(result.isError).toBe(true);
    expect(error.data).toMatchObject({ reason: 'field_invalid', invalid: ['OverallStatus'] });
    expect(error.data.recovery).toEqual({ hint });
    expect(readMarkdown(raw)).toContain(`Recovery: ${hint}`);
    expect(readMarkdown(raw)).not.toContain(RECOVERY_HINTS.field_invalid);
    expect(raw).toContain('Recovery: Move `AREA[OverallStatus]` out of `SEARCH[Location](…)`');
    for (const literal of literals) expect(raw).toContain(`\`${literal}\``);
    expect(raw).not.toContain('\\[');
  });
});

/**
 * A DISTANCE[] or RANGE[] term inside SEARCH[Location](…) is refused with a Java
 * exception that names no field, so its field_invalid blames none and carries a
 * hint of its own (#206). The reading is tabled at the service seam; these
 * prove each declaring tool puts that hint, not the declared one, on the wire.
 */
describe('an explicit field_invalid hint blaming no field reaches the wire (#206)', () => {
  const BESIDE = 'AREA[LocationGeoPoint]DISTANCE[lat,lon,radius] AND SEARCH[Location](…)';
  const hint = `Move the DISTANCE[] or RANGE[] term out of SEARCH[Location](…) and join it beside the wrapper with AND: a radius as ${BESIDE} in the advancedFilter of clinicaltrials_search_studies or clinicaltrials_get_study_count, or as geoFilter on clinicaltrials_search_studies or clinicaltrials_get_study_count, or as location.near on clinicaltrials_find_eligible. Beside the wrapper the radius and the wrapper's terms can match different sites of one study, so check each in-range site's own status with clinicaltrials_get_study_record and nearLocation.`;
  const literals = ['SEARCH[Location](…)', 'DISTANCE[]', 'RANGE[]', BESIDE];
  /** The refusal as the service raises it, for the parameter upstream names as `where`. */
  const operatorInLocationScope = (where: string) =>
    validationError(
      `Error parsing query in ${where}: Cannot invoke "gov.nih.nlm.ncbi.ctg.common.datadefs.Piece.getDataType()" because the return value of "java.util.Map.get(Object)" is null. SEARCH[Location](…) evaluates no DISTANCE[] or RANGE[] term on any site field, so the term goes beside the wrapper, joined with AND: a radius as ${BESIDE}, or as geoFilter on clinicaltrials_search_studies or clinicaltrials_get_study_count, or as location.near on clinicaltrials_find_eligible.`,
      { reason: 'field_invalid', recovery: { hint } },
      { literals },
    );
  const misplaced = 'SEARCH[Location](AREA[LocationGeoPoint]DISTANCE[47.6062,-122.3321,25mi])';
  const cases = [
    {
      name: 'search_studies',
      arrange: () =>
        mockService.searchStudies.mockRejectedValue(operatorInLocationScope('advanced filter')),
      run: () => runToolContract(searchStudies, { advancedFilter: misplaced }),
    },
    {
      name: 'get_study_count',
      arrange: () =>
        mockService.countStudies.mockRejectedValue(operatorInLocationScope('Location terms')),
      run: () => runToolContract(getStudyCount, { locationQuery: misplaced }),
    },
    {
      name: 'find_eligible',
      arrange: () =>
        mockService.searchStudies.mockRejectedValue(
          operatorInLocationScope('Conditions or disease'),
        ),
      run: () => runToolContract(findEligible, { ...eligibleInput, conditions: [misplaced] }),
    },
  ];

  it.each(cases)('$name', async ({ arrange, run }) => {
    arrange();
    const result = await run();
    const raw = (result.content as { text: string }[])[0]!.text;
    const error = (result.structuredContent as { error: { data: Record<string, unknown> } }).error;

    expect(result.isError).toBe(true);
    expect(error.data).toMatchObject({ reason: 'field_invalid' });
    expect(error.data).not.toHaveProperty('invalid');
    expect(error.data.recovery).toEqual({ hint });
    expect(readMarkdown(raw)).toContain(`Recovery: ${hint}`);
    expect(readMarkdown(raw)).not.toContain(RECOVERY_HINTS.field_invalid);
    expect(readMarkdown(raw)).not.toContain('Free-text');
    for (const literal of literals) expect(raw).toContain(`\`${literal}\``);
    expect(raw).not.toContain('\\[');
  });
});

/**
 * A DISTANCE[] operand upstream cannot read is raised as `query_parse_error`
 * with a hint of its own (#206), so each tool declaring that reason names the
 * case in its `when` beside the bracket and quote faults, the radius ceiling
 * among them.
 */
describe('query_parse_error contracts name an unreadable DISTANCE[] operand, RANGE[] date/blank side, age unit, and date format', () => {
  const operand =
    'or carries a DISTANCE[] operand it cannot read: a latitude or longitude that is not a number or is out of range, a radius under 1, past 500 mi or 805 km, or with no mi or km unit, or no radius at all — or a RANGE[] with a blank side (such as RANGE[2015-01-01,] instead of MIN/MAX) or a bound that is not a date on the calendar, such as 2024-13-01 — or an age with no unit or an unrecognized unit (such as 0 or 18 yrs instead of 0 years or 18 years), or a date format ClinicalTrials.gov cannot read (such as 20150101 instead of yyyy-MM-dd).';
  // A 400 naming no cause: an expression holding no SEARCH[Location](…) sent back (#208), or a bare error (#246).
  const noCause =
    'It is also the reason when ClinicalTrials.gov names no cause: it only repeats an expression that holds no SEARCH[Location](…), or answers a bare “Search error”.';
  const freeText = `A free-text query or advancedFilter expression uses syntax the upstream Essie parser rejects — typically a \`[\` or \`]\` that is not the argument of an operator such as AREA[…], RANGE[…], or SEARCH[Location](…), an unmatched \`(\` / \`)\`, or an unterminated quote in a query/conditionQuery/etc. value — ${operand} ${noCause}`;

  it.each([
    { name: 'search_studies', definition: searchStudies, when: freeText },
    { name: 'get_study_count', definition: getStudyCount, when: freeText },
    {
      name: 'find_eligible',
      definition: findEligible,
      when: `A conditions entry or query uses syntax the upstream Essie parser rejects — such as \`(asthma)OR\`, whose OR has no second term, or, in query, a \`[\` that is not the argument of an operator such as AREA[…], an unmatched \`(\`, or an unterminated quote — ${operand} It is also the reason when ClinicalTrials.gov names no cause: it only repeats the conditions or query as sent, with no SEARCH[Location](…) in it, or answers a bare “Search error”.`,
    },
  ])('$name', ({ definition, when }) => {
    const declared = (
      (definition.errors ?? []) as readonly { reason: string; when: string }[]
    ).find((e) => e.reason === 'query_parse_error');

    expect(declared?.when).toBe(when);
  });

  /**
   * The radius ceiling end to end: upstream's live 400 body (2026-11-27)
   * through the real service, past this file's service mock, to both surfaces.
   */
  it('a radius past 500 mi reaches both surfaces with the hint that moves it to geoFilter or location.near', async () => {
    const { ClinicalTrialsService } = await vi.importActual<
      typeof import('@/services/clinical-trials/clinical-trials-service.js')
    >('@/services/clinical-trials/clinical-trials-service.js');
    const body =
      'Error parsing query in advanced filter: Radius must be set to less than or equal to 500 miles (805 kilometers)';
    const message = `${body}. DISTANCE[] reads three values, DISTANCE[lat,lon,radius]: a latitude from -90 to 90, a longitude from -180 to 180, and a radius of 1 to 500 mi or 1 to 805 km, written with its unit, as in AREA[LocationGeoPoint]DISTANCE[47.6062,-122.3321,25mi].`;
    const hint =
      'Write the radius term as AREA[LocationGeoPoint]DISTANCE[lat,lon,radius] with a latitude from -90 to 90, a longitude from -180 to 180, and a radius of 1 to 500 mi or 1 to 805 km, written with its unit, such as 25mi or 40km. Past 500 mi or 805 km, leave the DISTANCE[] term out and pass the radius as geoFilter on clinicaltrials_search_studies or clinicaltrials_get_study_count, or as location.near on clinicaltrials_find_eligible, which take a larger one.';
    const literals = [
      'DISTANCE[]',
      'DISTANCE[lat,lon,radius]',
      'AREA[LocationGeoPoint]DISTANCE[lat,lon,radius]',
      'AREA[LocationGeoPoint]DISTANCE[47.6062,-122.3321,25mi]',
    ];
    const advancedFilter = 'AREA[LocationGeoPoint]DISTANCE[47.6062,-122.3321,600mi]';
    const fetchMock = vi.fn(() =>
      Promise.resolve(
        new Response(body, { status: 400, headers: { 'content-type': 'text/plain' } }),
      ),
    );
    vi.stubGlobal('fetch', fetchMock);
    try {
      mockGetService.mockReturnValue(
        new ClinicalTrialsService(
          { apiBaseUrl: 'https://test.api/v2', requestTimeoutMs: 5000, maxPageSize: 200 },
          { maxRetries: 0, validateFieldsLocally: false },
        ),
      );
      const result = await runToolContract(getStudyCount, {
        conditionQuery: 'breast cancer',
        advancedFilter,
      });
      const raw = (result.content as { text: string }[])[0]!.text;
      const error = (
        result.structuredContent as { error: { message: string; data: Record<string, unknown> } }
      ).error;
      const sent = fetchMock.mock.calls.map((call) => new URL(String((call as unknown[])[0])));

      expect(sent.map((url) => url.searchParams.get('filter.advanced'))).toEqual([
        expect.stringContaining(advancedFilter),
      ]);
      expect(result.isError).toBe(true);
      expect(error.message).toBe(message);
      expect(error.data).toMatchObject({ reason: 'query_parse_error', recovery: { hint } });
      expect(readMarkdown(raw)).toContain(`Error: ${message}`);
      expect(readMarkdown(raw)).toContain(`Recovery: ${hint}`);
      expect(readMarkdown(raw)).toContain('(reason query_parse_error');
      expect(readMarkdown(raw)).not.toContain(RECOVERY_HINTS.query_parse_error);
      expect(readMarkdown(raw)).not.toContain('Free-text');
      for (const literal of literals) expect(raw).toContain(`\`${literal}\``);
      expect(raw).not.toContain('\\[');
    } finally {
      vi.unstubAllGlobals();
    }
  });
});

/**
 * A 400 that names no cause and only repeats the expression as sent (#208).
 * Holding SEARCH[Location](…) it ends as the Java sentence does, so each
 * declaring tool's `field_invalid` names a DISTANCE[] or RANGE[] term inside
 * the wrapper with no "at times"; holding none it stays a `query_parse_error`
 * thrown with a hint of its own, which these prove reaches the wire in place
 * of the declared bracket hint, each quoted expression a code span. The reading
 * is tabled at the service seam.
 */
describe('#208 a 400 naming no cause on the wire', () => {
  const expression = '(AREA[Phase]PHASE2) AND (NOT AREA[EnrollmentCount]99999999)';
  const hint =
    'Send the AREA[…], RANGE[…], and DISTANCE[…] terms of the expression one at a time to find the one ClinicalTrials.gov refuses, then look up the field it names with clinicaltrials_get_field_definitions.';
  const literals = [expression, 'AREA[…]', 'RANGE[…]', 'DISTANCE[…]'];
  /** The refusal as the service raises it, for the parameter upstream names as `where`. */
  const noCauseNamed = (where: string) =>
    validationError(
      `Error parsing query in ${where}: ClinicalTrials.gov named no cause and only repeated the expression as sent: ${expression}.`,
      { reason: 'query_parse_error', recovery: { hint } },
      { literals },
    );
  const DEFINITIONS = [
    { name: 'search_studies', definition: searchStudies },
    { name: 'get_study_count', definition: getStudyCount },
    { name: 'find_eligible', definition: findEligible },
  ];

  it.each([
    {
      name: 'search_studies',
      arrange: () => mockService.searchStudies.mockRejectedValue(noCauseNamed('advanced filter')),
      run: () => runToolContract(searchStudies, { advancedFilter: 'AREA[Phase]PHASE2' }),
    },
    {
      name: 'get_study_count',
      arrange: () => mockService.countStudies.mockRejectedValue(noCauseNamed('advanced filter')),
      run: () => runToolContract(getStudyCount, { advancedFilter: 'AREA[Phase]PHASE2' }),
    },
    {
      name: 'find_eligible',
      arrange: () =>
        mockService.searchStudies.mockRejectedValue(noCauseNamed('Conditions or disease')),
      run: () =>
        runToolContract(findEligible, { ...eligibleInput, conditions: ['AREA[Phase]PHASE2'] }),
    },
  ])('$name puts the explicit hint on the wire', async ({ arrange, run }) => {
    arrange();
    const result = await run();
    const raw = (result.content as { text: string }[])[0]!.text;
    const error = (result.structuredContent as { error: { data: Record<string, unknown> } }).error;

    expect(result.isError).toBe(true);
    expect(error.data).toMatchObject({ reason: 'query_parse_error', recovery: { hint } });
    expect(readMarkdown(raw)).toContain(`Recovery: ${hint}`);
    expect(readMarkdown(raw)).not.toContain(RECOVERY_HINTS.query_parse_error);
    for (const literal of literals) expect(raw).toContain(`\`${literal}\``);
    expect(raw).not.toContain('\\[');
  });

  it.each(DEFINITIONS)(
    '$name declares a DISTANCE[] or RANGE[] term inside the wrapper as field_invalid',
    ({ definition }) => {
      const declared = (
        (definition.errors ?? []) as readonly { reason: string; when: string }[]
      ).find((e) => e.reason === 'field_invalid');

      expect(declared?.when).toContain('a DISTANCE[] or RANGE[] term inside SEARCH[Location](…)');
      expect(declared?.when).not.toContain('at times');
    },
  );
});

/**
 * Every request a call makes runs inside one time budget the service holds per
 * call, and a 504 on every attempt is ClinicalTrials.gov's own timeout. Any
 * tool can end either way, so each declares both reasons with the shared hint;
 * the wire cases prove one service throw per reason reaches both surfaces
 * with its code, its data, that hint, and the entry's `retryable` (#181).
 */
describe('call budget and upstream timeout contracts (#181)', () => {
  interface Declared {
    code: number;
    reason: string;
    recovery: string;
    retryable?: boolean;
    thrownBy?: string;
  }
  const definitions = [
    searchStudies,
    getStudy,
    getStudyDocument,
    getStudyResults,
    getFieldValues,
    getFieldDefinitions,
    getStudyCount,
    findEligible,
  ];

  /** What a caller can do about a timeout: ask for less, except of the tool that asks for one file. */
  const timeoutHints = (definition: (typeof definitions)[number]) =>
    definition === getStudyDocument
      ? {
          retry_deadline_exceeded: RECOVERY_HINTS.document_deadline_exceeded,
          upstream_timeout: RECOVERY_HINTS.document_timeout,
        }
      : RECOVERY_HINTS;

  it.each(definitions)('$name declares both timeout reasons', (definition) => {
    const declared = ((definition.errors ?? []) as readonly Declared[]).filter(
      (e) => e.reason === 'retry_deadline_exceeded' || e.reason === 'upstream_timeout',
    );

    expect(declared).toEqual([
      {
        reason: 'retry_deadline_exceeded',
        code: JsonRpcErrorCode.Timeout,
        when: expect.any(String),
        recovery: timeoutHints(definition).retry_deadline_exceeded,
        retryable: true,
        thrownBy: 'service',
      },
      {
        reason: 'upstream_timeout',
        code: JsonRpcErrorCode.Timeout,
        when: expect.any(String),
        recovery: timeoutHints(definition).upstream_timeout,
        retryable: true,
        thrownBy: 'service',
      },
    ]);
  });

  /** The two throws as the service raises them: reason and context, never a hint. */
  const deadline = () =>
    timeout(
      "ClinicalTrials.gov did not answer within this call's 50000 ms time budget, which covers every request, retry, and wait the call makes.",
      { reason: 'retry_deadline_exceeded', deadlineMs: 50_000, path: '/studies' },
    );
  const gatewayTimeout = () =>
    timeout('ClinicalTrials.gov timed out (HTTP 504) on the last attempt', {
      path: '/studies',
      lastError: 'Error: HTTP 504',
      lastStatus: 504,
      reason: 'upstream_timeout',
    });

  it.each([
    {
      name: 'get_study_results retry_deadline_exceeded from the batch',
      tool: getStudyResults,
      reason: 'retry_deadline_exceeded' as const,
      error: deadline,
      arrange: (err: Error) => mockService.getStudiesBatch.mockRejectedValue(err),
      run: () => runToolContract(getStudyResults, { nctIds: ['NCT03722472', 'NCT05956821'] }),
    },
    {
      name: 'get_study_count upstream_timeout',
      tool: getStudyCount,
      reason: 'upstream_timeout' as const,
      error: gatewayTimeout,
      arrange: (err: Error) => mockService.countStudies.mockRejectedValue(err),
      run: () => runToolContract(getStudyCount, { conditionQuery: 'diabetes' }),
    },
    {
      name: 'get_study_document retry_deadline_exceeded from the file server',
      tool: getStudyDocument,
      reason: 'retry_deadline_exceeded' as const,
      error: deadline,
      arrange: (err: Error) => mockReadDocument.mockRejectedValue(err),
      run: () => runToolContract(getStudyDocument, { nctId: 'NCT03722472' }),
    },
  ])('$name reaches both surfaces with its code, data, hint, and retryable', async (c) => {
    const thrown = c.error();
    const hint = timeoutHints(c.tool)[c.reason];
    // The service sets no retryable, so the one on the wire is the contract entry's.
    expect(thrown.data).not.toHaveProperty('retryable');
    c.arrange(thrown);
    const result = await c.run();
    const text = readMarkdown((result.content as { text: string }[])[0]!.text);
    const error = (
      result.structuredContent as {
        error: { code: number; data: Record<string, unknown>; message: string };
      }
    ).error;

    expect(result.isError).toBe(true);
    expect(error.code).toBe(JsonRpcErrorCode.Timeout);
    expect(error.message).toBe(thrown.message);
    expect(error.data).toMatchObject({
      ...thrown.data,
      recovery: { hint },
      retryable: true,
    });
    expect(text).toContain(thrown.message);
    expect(text).toContain(`Recovery: ${hint}`);
    expect(text).toContain(`(reason ${c.reason} · retryable)`);
  });
});

/**
 * An outage that outlasts every retry and a status ClinicalTrials.gov's API
 * never answers a bad query with are faults on the registry's side, which any
 * tool can meet, so each declares both reasons with the shared hint. The wire
 * cases prove one service throw per reason reaches both surfaces with its code,
 * its data, and that hint — and that the page a refusal came with stays on the
 * server (#196).
 */
describe('upstream failure contracts (#196)', () => {
  const definitions = [
    searchStudies,
    getStudy,
    getStudyDocument,
    getStudyResults,
    getFieldValues,
    getFieldDefinitions,
    getStudyCount,
    findEligible,
  ];
  const entries = (definition: (typeof definitions)[number]) =>
    (definition.errors ?? []) as readonly { reason: string; when: string }[];

  it.each(definitions)(
    '$name declares upstream_unavailable and upstream_rejected',
    (definition) => {
      const declared = entries(definition).filter(
        (e) => e.reason === 'upstream_unavailable' || e.reason === 'upstream_rejected',
      );

      expect(declared).toEqual([
        {
          reason: 'upstream_unavailable',
          code: JsonRpcErrorCode.ServiceUnavailable,
          when: expect.any(String),
          recovery: RECOVERY_HINTS.upstream_unavailable,
          retryable: true,
          thrownBy: 'service',
        },
        {
          reason: 'upstream_rejected',
          code: JsonRpcErrorCode.ServiceUnavailable,
          when: expect.any(String),
          recovery: RECOVERY_HINTS.upstream_rejected,
          retryable: false,
          thrownBy: 'service',
        },
      ]);
    },
  );

  it.each(definitions)(
    '$name names 408 and the per-attempt timeout under upstream_timeout',
    (definition) => {
      const when = entries(definition).find((e) => e.reason === 'upstream_timeout')?.when;

      expect(when).toMatch(/\b408\b/);
      expect(when).toMatch(/per-attempt timeout/);
    },
  );

  /** An exhausted ladder as the service raises it: reason and route, never a hint or the body. */
  const outage = () =>
    serviceUnavailable(
      'ClinicalTrials.gov API unavailable after retries: /studies/metadata returned HTML instead of JSON.',
      {
        path: '/studies/metadata',
        lastError: 'Error: API returned HTML instead of JSON',
        reason: 'upstream_unavailable',
      },
    );
  /** An untranslated status as the service raises it, through the framework's own status helper. */
  const refusal = () =>
    httpErrorFromResponse(
      new Response('<html><body><h1>403 Forbidden</h1></body></html>', {
        status: 403,
        statusText: 'Forbidden',
        headers: { 'content-type': 'text/html' },
      }),
      {
        service: 'ClinicalTrials.gov',
        codeOverride: () => JsonRpcErrorCode.ServiceUnavailable,
        data: { path: '/stats/field/values', reason: 'upstream_rejected', retryable: false },
      },
    );

  it.each([
    {
      name: 'get_field_definitions upstream_unavailable',
      reason: 'upstream_unavailable' as const,
      // The outage sets none, so this is the contract entry's.
      retryable: true,
      error: async () => outage(),
      arrange: (err: Error) => mockService.getMetadata.mockRejectedValue(err),
      run: () => runToolContract(getFieldDefinitions, { mode: 'overview' }),
    },
    {
      name: 'get_field_values upstream_rejected',
      reason: 'upstream_rejected' as const,
      retryable: false,
      error: refusal,
      arrange: (err: Error) => mockService.getFieldValues.mockRejectedValue(err),
      run: () => runToolContract(getFieldValues, { fields: 'OverallStatus' }),
    },
  ])('$name reaches both surfaces with its code, data, hint, and retryable', async (c) => {
    const thrown = await c.error();
    c.arrange(thrown);
    const result = await c.run();
    const raw = (result.content as { text: string }[])[0]!.text;
    const text = readMarkdown(raw);
    const error = (
      result.structuredContent as {
        error: { code: number; data: Record<string, unknown>; message: string };
      }
    ).error;
    // The thrown data as a client may see it: its string keys, less the captured page.
    const clientData = Object.fromEntries(
      Object.entries(thrown.data ?? {}).filter(([key]) => key !== 'body' && key !== 'responseBody'),
    );

    expect(result.isError).toBe(true);
    expect(error.code).toBe(JsonRpcErrorCode.ServiceUnavailable);
    expect(error.message).toBe(thrown.message);
    expect(error.data).toMatchObject({
      ...clientData,
      reason: c.reason,
      recovery: { hint: RECOVERY_HINTS[c.reason] },
      retryable: c.retryable,
    });
    expect(error.data).not.toHaveProperty('body');
    expect(error.data).not.toHaveProperty('responseBody');
    expect(text).toContain(thrown.message);
    expect(text).toContain(`Recovery: ${RECOVERY_HINTS[c.reason]}`);
    expect(text).toContain(`(reason ${c.reason} · ${c.retryable ? 'retryable' : 'not retryable'})`);
    expect(raw).not.toContain('<h1>');
  });

  it('answers a refusal with its status as not retryable, the page left on the thrown error', async () => {
    const thrown = await refusal();
    // The thrown error holds the page, so the no-body assertions can fail.
    expect(thrown.data).toMatchObject({ body: expect.stringContaining('<h1>403 Forbidden</h1>') });
    mockService.getFieldValues.mockRejectedValue(thrown);

    const result = await runToolContract(getFieldValues, { fields: 'OverallStatus' });
    const error = (result.structuredContent as { error: { data: Record<string, unknown> } }).error;

    expect(error.data).toMatchObject({ status: 403, retryable: false });
    expect(error.data).not.toHaveProperty('body');
    expect(readMarkdown((result.content as { text: string }[])[0]!.text)).toContain(
      'not retryable',
    );
  });
});

/**
 * Every request of every tool waits in this server's one queue, so each tool
 * declares the refusal of a place in it. The fault is this server's, and more
 * calls or other arguments would not help: the hint is to wait and repeat (#236).
 */
describe('a full request queue (#236)', () => {
  const refusal = (path: string) =>
    rateLimited(
      "This server's own request queue is full, and this request was not sent: no place in it opens in time for the call's 50000 ms budget.",
      { path, reason: 'request_queue_full', retryAfter: 50 },
    );
  const cases = [
    {
      name: searchStudies.name,
      definition: searchStudies,
      refuse: (err: Error) => mockService.searchStudies.mockRejectedValue(err),
      run: () => runToolContract(searchStudies, { query: 'asthma' }),
    },
    {
      name: getStudy.name,
      definition: getStudy,
      refuse: (err: Error) => mockService.getStudy.mockRejectedValue(err),
      run: () => runToolContract(getStudy, { nctId: 'NCT03722472' }),
    },
    {
      name: getStudyDocument.name,
      definition: getStudyDocument,
      refuse: (err: Error) => mockService.getStudyDocuments.mockRejectedValue(err),
      run: () => runToolContract(getStudyDocument, { nctId: 'NCT03722472' }),
    },
    {
      name: getStudyResults.name,
      definition: getStudyResults,
      refuse: (err: Error) => mockService.getStudiesBatch.mockRejectedValue(err),
      run: () => runToolContract(getStudyResults, { nctIds: ['NCT03722472', 'NCT05956821'] }),
    },
    {
      name: getFieldValues.name,
      definition: getFieldValues,
      refuse: (err: Error) => mockService.getFieldValues.mockRejectedValue(err),
      run: () => runToolContract(getFieldValues, { fields: 'OverallStatus' }),
    },
    {
      name: getFieldDefinitions.name,
      definition: getFieldDefinitions,
      refuse: (err: Error) => mockService.getMetadata.mockRejectedValue(err),
      run: () => runToolContract(getFieldDefinitions, { mode: 'overview' }),
    },
    {
      name: getStudyCount.name,
      definition: getStudyCount,
      refuse: (err: Error) => mockService.countStudies.mockRejectedValue(err),
      run: () => runToolContract(getStudyCount, { conditionQuery: 'diabetes' }),
    },
    {
      name: findEligible.name,
      definition: findEligible,
      refuse: (err: Error) => mockService.searchStudies.mockRejectedValue(err),
      run: () => runToolContract(findEligible, eligibleInput),
    },
  ];

  const errorOf = (result: { structuredContent?: unknown }) =>
    (
      result.structuredContent as {
        error: { code: number; data: Record<string, unknown>; message: string };
      }
    ).error;

  it.each(cases)('$name declares it and answers it on both surfaces', async (c) => {
    const declared = (c.definition.errors as readonly { reason: string }[]).filter(
      (e) => e.reason === 'request_queue_full',
    );
    expect(declared).toEqual([
      {
        reason: 'request_queue_full',
        code: JsonRpcErrorCode.RateLimited,
        when: expect.stringMatching(/^This server’s own request queue had no place .* not sent\.$/),
        recovery: RECOVERY_HINTS.request_queue_full,
        retryable: true,
        thrownBy: 'service',
      },
    ]);

    const thrown = refusal('/studies');
    c.refuse(thrown);
    const result = await c.run();
    const text = readMarkdown((result.content as { text: string }[])[0]!.text);
    const error = errorOf(result);

    expect(result.isError).toBe(true);
    expect(error.code).toBe(JsonRpcErrorCode.RateLimited);
    expect(error.message).toBe(thrown.message);
    expect(error.data).toEqual({
      path: '/studies',
      reason: 'request_queue_full',
      recovery: { hint: 'Wait retryAfter seconds, then repeat the same call unchanged.' },
      retryAfter: 50,
      retryable: true,
    });
    expect(text).toContain(thrown.message);
    expect(text).toContain(
      'Recovery: Wait retryAfter seconds, then repeat the same call unchanged.',
    );
    expect(text).toContain('(reason request_queue_full · retryable · retry after 50 s)');
  });

  it('ends a clinicaltrials_get_study_results call at the first per-ID fetch refused a place', async () => {
    mockService.getStudiesBatch.mockRejectedValue(
      notFound('Study ID(s) not found or rejected by API.', { reason: 'ids_not_found' }),
    );
    mockService.getStudy.mockResolvedValueOnce(completedStudy);
    mockService.getStudy.mockRejectedValue(refusal('/studies/NCT05956821'));

    const result = await runToolContract(getStudyResults, {
      nctIds: ['NCT03722472', 'NCT05956821', 'NCT02130466'],
    });

    expect(errorOf(result)).toMatchObject({
      code: JsonRpcErrorCode.RateLimited,
      data: { path: '/studies/NCT05956821', reason: 'request_queue_full', retryAfter: 50 },
    });
    expect(mockService.getStudy).toHaveBeenCalledTimes(2);
  });

  it('keeps the candidates of clinicaltrials_find_eligible when a funnel count is refused a place', async () => {
    mockService.countStudies.mockResolvedValueOnce(298).mockRejectedValueOnce(refusal('/studies'));

    const result = await runToolContract(findEligible, eligibleInput);

    expect(result.isError).toBeFalsy();
    expect(result.structuredContent).toMatchObject({
      studies: [{ protocolSection: { identificationModule: { nctId: 'NCT06323538' } } }],
      totalCount: 1,
      notice: expect.stringContaining(
        'The funnel counts locationMatched and statusMatched are missing',
      ),
    });
    expect((result.structuredContent as { funnel: unknown }).funnel).toEqual({
      conditionMatched: 298,
      demographicsMatched: 1,
    });
    expect(mockService.countStudies).toHaveBeenCalledTimes(2);
  });

  it('gives no hint that a busy queue would make wrong: no more calls, no retries claimed', () => {
    const { rate_limited, request_queue_full, retry_deadline_exceeded } = RECOVERY_HINTS;

    expect(request_queue_full).not.toMatch(/split|several|fewer|less|smaller|narrow/i);
    expect(retry_deadline_exceeded).not.toMatch(/split|several calls/i);
    expect(rate_limited).not.toMatch(/retries|several/i);
  });
});

/**
 * Root-level tool inputs are strict: `tool()` stores `input` with `.strict()`
 * and advertises `additionalProperties: false`, so an undeclared argument key
 * is rejected by name rather than silently stripped. Stripping turned a
 * caller's typo into a wrong answer they could not detect — the misspelled
 * value vanished before the handler ran and the call failed downstream
 * pointing at the wrong parameter.
 */
describe('strict tool inputs', () => {
  const cases = [
    { name: 'searchStudies', schema: searchStudies.input, valid: { conditionQuery: 'diabetes' } },
    { name: 'getStudy', schema: getStudy.input, valid: { nctId: 'NCT03722472' } },
    { name: 'getStudyDocument', schema: getStudyDocument.input, valid: { nctId: 'NCT03722472' } },
    { name: 'getStudyResults', schema: getStudyResults.input, valid: { nctIds: 'NCT03722472' } },
    { name: 'getFieldValues', schema: getFieldValues.input, valid: { fields: 'OverallStatus' } },
    { name: 'getFieldDefinitions', schema: getFieldDefinitions.input, valid: { mode: 'overview' } },
    { name: 'getStudyCount', schema: getStudyCount.input, valid: { conditionQuery: 'diabetes' } },
    { name: 'findEligible', schema: findEligible.input, valid: eligibleInput },
  ];

  it.each(cases)('$name rejects an undeclared root key by name', ({ schema, valid }) => {
    const result = schema.safeParse({ ...valid, querry: 'typo' });

    expect(result.success).toBe(false);
    expect(result.error?.issues).toContainEqual(
      expect.objectContaining({ code: 'unrecognized_keys', keys: ['querry'] }),
    );
  });

  it.each(cases)('$name accepts the same input without the stray key', ({ schema, valid }) => {
    expect(schema.safeParse(valid).success).toBe(true);
  });

  /**
   * Strictness is root-level only, so the nested option bags are marked
   * `.strict()` in their own right. Both carry a plausible near-miss key whose
   * silent removal would produce a confidently wrong result: a `zipCode` on a
   * patient location widens the match set to the whole country, and a
   * `radiusKm` on `nearLocation` falls back to the 50-mile default.
   */
  it('findEligible rejects an undeclared key inside location', () => {
    const result = findEligible.input.safeParse({
      ...eligibleInput,
      location: { country: 'United States', zipCode: '98101' },
    });

    expect(result.success).toBe(false);
    expect(result.error?.issues).toContainEqual(
      expect.objectContaining({
        code: 'unrecognized_keys',
        keys: ['zipCode'],
        path: ['location'],
      }),
    );
  });

  it('getStudy rejects an undeclared key inside nearLocation', () => {
    const result = getStudy.input.safeParse({
      nctId: 'NCT03722472',
      nearLocation: { lat: 47.6, lon: -122.3, radiusKm: 80 },
    });

    expect(result.success).toBe(false);
    expect(result.error?.issues).toContainEqual(
      expect.objectContaining({
        code: 'unrecognized_keys',
        keys: ['radiusKm'],
        path: ['nearLocation'],
      }),
    );
  });
});

/**
 * The advertised `required` list must name every root key the input schema
 * refuses to go without. It is emitted from the declared input type, so a
 * wrapper the emitter reads as optional — a union over `z.preprocess()`
 * members — can drop a required key from `tools/list` while every call that
 * omits it still fails -32602 (#154). Read through the Standard Schema hook
 * the framework hands the SDK to advertise.
 */
describe('advertised required inputs (#154)', () => {
  const advertisedRequired = (schema: { '~standard': unknown }) =>
    (
      schema['~standard'] as {
        jsonSchema: { input(o: { target: 'draft-2020-12' }): { required?: string[] } };
      }
    ).jsonSchema.input({ target: 'draft-2020-12' }).required ?? [];

  it.each([
    searchStudies,
    getStudy,
    getStudyDocument,
    getStudyResults,
    getFieldValues,
    getFieldDefinitions,
    getStudyCount,
    findEligible,
  ])('$name lists every key a call cannot omit', (definition) => {
    const shape = definition.input.shape as Record<
      string,
      { safeParse(value: unknown): { success: boolean } }
    >;
    const requiredAtRuntime = Object.keys(shape).filter(
      (key) => !shape[key]!.safeParse(undefined).success,
    );

    expect(advertisedRequired(definition.input)).toEqual(requiredAtRuntime);
  });

  it('get_study_results requires nctIds as get_study_record requires nctId', () => {
    expect(advertisedRequired(getStudyResults.input)).toEqual(['nctIds']);
    expect(advertisedRequired(getStudy.input)).toEqual(['nctId']);
  });
});

/**
 * Advertised text names this server's own inputs and states facts: a caller can
 * pass `geoFilter`, never ClinicalTrials.gov's `filter.geo` (#235). The REST
 * names the server accepts as input aliases are not advertised.
 */
describe('advertised text (#235)', () => {
  it.each([
    searchStudies,
    getStudy,
    getStudyDocument,
    getStudyResults,
    getFieldValues,
    getFieldDefinitions,
    getStudyCount,
    findEligible,
  ])('$name names no upstream parameter and coaches nothing', (definition) => {
    const advertised = JSON.stringify([
      definition.description,
      z.toJSONSchema(definition.input, { io: 'input' }),
      z.toJSONSchema(definition.output),
      z.toJSONSchema(z.object((definition as { enrichment?: z.ZodRawShape }).enrichment ?? {})),
      definition.errors,
    ]);

    expect(advertised).toContain(definition.description.slice(0, 20));
    for (const barred of [
      'queryLocn',
      'queryCond',
      'filter.geo',
      'strongly recommended',
      'Use to avoid',
    ]) {
      expect(advertised).not.toContain(barred);
    }
  });
});
