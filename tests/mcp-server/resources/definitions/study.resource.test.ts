/**
 * @fileoverview Tests for clinicaltrials://{nctId} resource.
 * @module tests/mcp-server/resources/definitions/study.resource
 */

import {
  JsonRpcErrorCode,
  rateLimited,
  serviceUnavailable,
  timeout,
} from '@cyanheads/mcp-ts-core/errors';
import { createMockContext } from '@cyanheads/mcp-ts-core/testing';
import { httpErrorFromResponse } from '@cyanheads/mcp-ts-core/utils';
import { createWorkerHandler } from '@cyanheads/mcp-ts-core/worker';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const { mockGetService } = vi.hoisted(() => ({
  mockGetService: vi.fn(),
}));

vi.mock('@/services/clinical-trials/clinical-trials-service.js', () => ({
  getClinicalTrialsService: mockGetService,
}));

import { studyResource } from '@/mcp-server/resources/definitions/study.resource.js';
import { RECOVERY_HINTS } from '@/mcp-server/tools/utils/recovery-hints.js';

describe('studyResource', () => {
  const mockService = { getStudy: vi.fn() };

  beforeEach(() => {
    vi.clearAllMocks();
    mockGetService.mockReturnValue(mockService as never);
  });

  const params = studyResource.params!;

  describe('params validation', () => {
    it('accepts valid NCT ID', () => {
      expect(() => params.parse({ nctId: 'NCT03722472' })).not.toThrow();
    });

    it('rejects invalid NCT ID', () => {
      expect(() => params.parse({ nctId: 'bad' })).toThrow();
      expect(() => params.parse({ nctId: 'NCT1234' })).toThrow();
    });

    it('canonicalizes a lowercase or padded URI parameter (#140)', () => {
      // URI template matching hands the handler factory raw strings, which it
      // parses through this schema before the handler runs.
      expect(params.parse({ nctId: 'nct03722472' }).nctId).toBe('NCT03722472');
      expect(params.parse({ nctId: ' Nct03722472 ' }).nctId).toBe('NCT03722472');
    });

    it('rejects NCT ID with wrong digit count', () => {
      expect(() => params.parse({ nctId: 'NCT123456789' })).toThrow();
    });
  });

  const read = async (study: unknown, nctId = 'NCT03722472') => {
    mockService.getStudy.mockResolvedValue(study);
    const ctx = createMockContext({ errors: studyResource.errors });
    const parsed = params.parse({ nctId });
    return (await studyResource.handler(parsed, ctx)) as ReadResult;
  };

  it('names the study it read when the URI carried a previous ID (#247)', async () => {
    const result = await read(
      {
        protocolSection: {
          identificationModule: { nctId: 'NCT00080912', nctIdAliases: ['NCT00797173'] },
        },
        resultsSection: { outcomeMeasuresModule: { outcomeMeasures: [{ title: 'x' }] } },
      },
      'NCT00797173',
    );

    expect(mockService.getStudy).toHaveBeenCalledWith('NCT00797173', expect.anything());
    expect(result.nctId).toBe('NCT00080912');
    expect(result.retrieval?.nctId).toBe('NCT00080912');
    expect(result.study.protocolSection.identificationModule.nctIdAliases).toEqual(['NCT00797173']);
  });

  interface ReadResult {
    filtersApplied: Record<string, number>;
    nctId: string;
    resultsSummary?: Record<string, number>;
    retrieval?: Record<string, string>;
    study: Record<string, any>;
    truncated: boolean;
  }

  /** Build a study whose location, outcome, and reference lists exceed any cap. */
  const bulkStudy = (counts: { locations?: number; outcomes?: number; references?: number }) => ({
    protocolSection: {
      identificationModule: { nctId: 'NCT03722472', briefTitle: 'Bulk Study' },
      contactsLocationsModule: {
        locations: Array.from({ length: counts.locations ?? 0 }, (_, i) => ({
          facility: `Site ${i}`,
          city: 'Boston',
          country: 'United States',
        })),
      },
      outcomesModule: {
        primaryOutcomes: [{ measure: 'Primary' }],
        secondaryOutcomes: Array.from({ length: counts.outcomes ?? 0 }, (_, i) => ({
          measure: `Secondary ${i}`,
        })),
      },
      referencesModule: {
        references: Array.from({ length: counts.references ?? 0 }, (_, i) => ({
          pmid: String(i),
          citation: `Citation ${i}`,
        })),
      },
    },
  });

  describe('handler', () => {
    it('returns study data for valid params', async () => {
      const study = { protocolSection: { identificationModule: { nctId: 'NCT03722472' } } };
      const result = await read(study);

      expect(result.study).toEqual(study);
      expect(result.nctId).toBe('NCT03722472');
      expect(mockService.getStudy).toHaveBeenCalledWith('NCT03722472', expect.anything());
    });

    it('reads a lowercase URI by its canonical ID in the lookup, echo, and retrieval pointer (#140)', async () => {
      const result = await read(
        {
          hasResults: true,
          protocolSection: { identificationModule: { nctId: 'NCT03722472' } },
          resultsSection: { outcomeMeasuresModule: { outcomeMeasures: [{ title: 'A' }] } },
        },
        'nct03722472',
      );
      expect(mockService.getStudy).toHaveBeenCalledWith('NCT03722472', expect.anything());
      expect(result.nctId).toBe('NCT03722472');
      expect(result.retrieval?.nctId).toBe('NCT03722472');
    });

    it('reports an untrimmed study as complete, with no retrieval pointers (#102)', async () => {
      const result = await read({
        hasResults: false,
        protocolSection: { identificationModule: { nctId: 'NCT03722472' } },
      });

      expect(result.truncated).toBe(false);
      expect(result.retrieval).toBeUndefined();
      expect(result.resultsSummary).toBeUndefined();
      expect(result.filtersApplied).toEqual({});
    });

    it('drops resultsSection and reports its counts plus a retrieval route (#102)', async () => {
      const result = await read({
        hasResults: true,
        protocolSection: { identificationModule: { nctId: 'NCT03722472' } },
        resultsSection: {
          outcomeMeasuresModule: { outcomeMeasures: [{ title: 'A' }, { title: 'B' }] },
          adverseEventsModule: {
            seriousEvents: [{ term: 'S1' }],
            otherEvents: [{ term: 'O1' }, { term: 'O2' }, { term: 'O3' }],
          },
          participantFlowModule: { periods: [{ title: 'P1' }] },
          baselineCharacteristicsModule: { measures: [{ title: 'Age' }] },
        },
      });

      expect(result.study.resultsSection).toBeUndefined();
      expect(result.study.hasResults).toBe(true);
      expect(result.resultsSummary).toEqual({
        outcomeMeasures: 2,
        seriousAdverseEvents: 1,
        otherAdverseEvents: 3,
        participantFlowPeriods: 1,
        baselineMeasures: 1,
      });
      expect(result.truncated).toBe(true);
      expect(result.retrieval).toEqual({
        nctId: 'NCT03722472',
        studyRecordTool: 'clinicaltrials_get_study_record',
        studyResultsTool: 'clinicaltrials_get_study_results',
      });
    });

    it('caps locations and preserves the upstream total (#102)', async () => {
      const result = await read(bulkStudy({ locations: 120 }));
      const locations = result.study.protocolSection.contactsLocationsModule.locations;

      expect(locations).toHaveLength(50);
      expect(locations[0].facility).toBe('Site 0');
      expect(result.filtersApplied.totalLocations).toBe(120);
      expect(result.filtersApplied.locationLimit).toBe(50);
      expect(result.truncated).toBe(true);
      expect(result.retrieval!.studyRecordTool).toBe('clinicaltrials_get_study_record');
    });

    it('caps secondary outcomes and references, never primary outcomes (#102)', async () => {
      const result = await read(bulkStudy({ outcomes: 80, references: 90 }));
      const outcomes = result.study.protocolSection.outcomesModule;

      expect(outcomes.secondaryOutcomes).toHaveLength(50);
      expect(outcomes.primaryOutcomes).toHaveLength(1);
      expect(result.study.protocolSection.referencesModule.references).toHaveLength(50);
      expect(result.filtersApplied.totalSecondaryOutcomes).toBe(80);
      expect(result.filtersApplied.outcomeLimit).toBe(50);
      expect(result.filtersApplied.totalReferences).toBe(90);
      expect(result.filtersApplied.referenceLimit).toBe(50);
    });

    it('reports no cap for lists at or below the limit (#80)', async () => {
      const result = await read(bulkStudy({ locations: 50, outcomes: 3, references: 2 }));

      expect(result.study.protocolSection.contactsLocationsModule.locations).toHaveLength(50);
      expect(result.filtersApplied).toEqual({});
      expect(result.truncated).toBe(false);
    });

    it('handles a study with no protocolSection at all', async () => {
      const result = await read({ hasResults: false });

      expect(result.truncated).toBe(false);
      expect(result.study).toEqual({ hasResults: false });
    });

    it('carries a downloadUrl on every document in the JSON output (#125)', async () => {
      const result = await read({
        protocolSection: { identificationModule: { nctId: 'NCT03722472' } },
        documentSection: {
          largeDocumentModule: {
            largeDocs: [
              { label: 'Study Protocol', filename: 'Prot_000.pdf', size: 812496 },
              { label: 'Statistical Analysis Plan', filename: 'SAP_001.pdf', size: 504746 },
            ],
          },
        },
      });

      // Same shared builder as clinicaltrials_get_study_record, so the two
      // surfaces cannot disagree about where a document lives.
      expect(
        result.study.documentSection.largeDocumentModule.largeDocs.map(
          (d: { downloadUrl?: string }) => d.downloadUrl,
        ),
      ).toEqual([
        'https://cdn.clinicaltrials.gov/large-docs/72/NCT03722472/Prot_000.pdf',
        'https://cdn.clinicaltrials.gov/large-docs/72/NCT03722472/SAP_001.pdf',
      ]);
      // An added field is not an omission — the read is still complete.
      expect(result.truncated).toBe(false);
    });

    it('introduces no new fields for a study with no documents (#125)', async () => {
      const study = {
        hasResults: false,
        protocolSection: { identificationModule: { nctId: 'NCT03722472' } },
      };
      const result = await read(study);

      expect(result.study).toEqual(study);
      expect(JSON.stringify(result)).not.toContain('downloadUrl');
    });

    it('validates against its own output schema', async () => {
      const result = await read(bulkStudy({ locations: 120 }));
      expect(() => studyResource.output!.parse(result)).not.toThrow();
    });

    it('propagates service errors', async () => {
      mockService.getStudy.mockRejectedValue(new Error('Not found'));
      const ctx = createMockContext({ errors: studyResource.errors });
      const parsed = params.parse({ nctId: 'NCT03722472' });

      await expect(studyResource.handler(parsed, ctx)).rejects.toThrow('Not found');
    });
  });

  const PROTOCOL_REVISION = '2026-07-28';
  const URI = 'clinicaltrials://NCT03722472';

  /**
   * Read the resource through the framework's resource factory — the path that
   * fills a declared reason's hint in as `data.recovery.hint` — and return the
   * JSON-RPC error, the one a client receives.
   */
  async function readThroughServer() {
    const server = createWorkerHandler({
      name: 'clinicaltrialsgov-mcp-server',
      title: 'clinicaltrialsgov-mcp-server',
      resources: [studyResource],
    });
    const response = await server.fetch(
      new Request('http://localhost/mcp', {
        method: 'POST',
        headers: {
          accept: 'application/json, text/event-stream',
          'content-type': 'application/json',
          'mcp-protocol-version': PROTOCOL_REVISION,
          'mcp-method': 'resources/read',
          'mcp-name': URI,
        },
        body: JSON.stringify({
          jsonrpc: '2.0',
          id: 1,
          method: 'resources/read',
          params: {
            uri: URI,
            _meta: {
              'io.modelcontextprotocol/protocolVersion': PROTOCOL_REVISION,
              'io.modelcontextprotocol/clientCapabilities': {},
            },
          },
        }),
      }) as never,
      // Copied into `process.env.MCP_LOG_LEVEL`, which each test stubs so it is restored.
      { LOG_LEVEL: 'error' } as never,
      { waitUntil() {}, passThroughOnException() {} } as never,
    );
    const body = (await response.json()) as {
      error?: { code: number; data?: Record<string, unknown>; message: string };
    };
    return body.error;
  }

  /**
   * A read runs inside the same per-call time budget as a tool call, and can
   * meet ClinicalTrials.gov's own 504 on every attempt (#181).
   */
  describe('timeouts through resources/read (#181)', () => {
    afterEach(() => {
      vi.unstubAllEnvs();
    });

    it.each([
      [
        'retry_deadline_exceeded',
        () =>
          timeout(
            "ClinicalTrials.gov did not answer within this call's 50000 ms time budget, which covers every request, retry, and wait the call makes.",
            {
              reason: 'retry_deadline_exceeded',
              deadlineMs: 50_000,
              path: '/studies/NCT03722472',
            },
          ),
      ],
      [
        'upstream_timeout',
        () =>
          timeout('ClinicalTrials.gov timed out (HTTP 504) on the last attempt', {
            path: '/studies/NCT03722472',
            lastError: 'Error: HTTP 504',
            lastStatus: 504,
            reason: 'upstream_timeout',
          }),
      ],
    ] as const)(
      'answers %s with its code, data, the declared hint, and retryable',
      async (reason, error) => {
        vi.stubEnv('MCP_LOG_LEVEL', 'error');
        const thrown = error();
        // The service sets no retryable, so the one on the wire is the contract entry's.
        expect(thrown.data).not.toHaveProperty('retryable');
        mockService.getStudy.mockRejectedValue(thrown);

        const wire = await readThroughServer();

        expect(wire).toMatchObject({
          code: JsonRpcErrorCode.Timeout,
          message: thrown.message,
          data: { ...thrown.data, recovery: { hint: RECOVERY_HINTS[reason] }, retryable: true },
        });
      },
    );
  });

  /**
   * A read waits in the same request queue as every tool call, and is refused
   * when it asks for a place that cannot come in its time (#236).
   */
  describe('a full request queue through resources/read (#236)', () => {
    afterEach(() => {
      vi.unstubAllEnvs();
    });

    it('declares request_queue_full, and answers it with the seconds to wait and the hint to repeat', async () => {
      vi.stubEnv('MCP_LOG_LEVEL', 'error');
      const declared = (studyResource.errors ?? []) as readonly { reason: string }[];
      expect(declared.filter((e) => e.reason === 'request_queue_full')).toEqual([
        {
          reason: 'request_queue_full',
          code: JsonRpcErrorCode.RateLimited,
          when: expect.stringMatching(/^This server’s own request queue had no place/),
          recovery: RECOVERY_HINTS.request_queue_full,
          retryable: true,
          thrownBy: 'service',
        },
      ]);
      const thrown = rateLimited(
        "This server's own request queue is full, and this request was not sent: no place in it opens in time for the call's 50000 ms budget.",
        { path: '/studies/NCT03722472', reason: 'request_queue_full', retryAfter: 50 },
      );
      mockService.getStudy.mockRejectedValue(thrown);

      const wire = await readThroughServer();

      expect(wire).toMatchObject({
        code: JsonRpcErrorCode.RateLimited,
        message: thrown.message,
        data: {
          path: '/studies/NCT03722472',
          reason: 'request_queue_full',
          recovery: { hint: 'Wait retryAfter seconds, then repeat the same call unchanged.' },
          retryAfter: 50,
          retryable: true,
        },
      });
    });
  });

  /**
   * An outage that outlasts every retry and a status the API never answers a
   * bad query with are faults on the registry's side, each with its own reason.
   * Both answer resources/read as -32000, which the SDK passes through
   * unchanged, and the page a refusal came with stays on the server (#196).
   */
  describe('upstream failures through resources/read (#196)', () => {
    afterEach(() => {
      vi.unstubAllEnvs();
    });

    it('declares upstream_unavailable and upstream_rejected beside a widened upstream_timeout', () => {
      const declared = (studyResource.errors ?? []) as readonly { reason: string; when: string }[];

      expect(
        declared.filter(
          (e) => e.reason === 'upstream_unavailable' || e.reason === 'upstream_rejected',
        ),
      ).toEqual([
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
      const timeoutWhen = declared.find((e) => e.reason === 'upstream_timeout')?.when;
      expect(timeoutWhen).toMatch(/\b408\b/);
      expect(timeoutWhen).toMatch(/per-attempt timeout/);
    });

    it.each([
      [
        'upstream_unavailable',
        // The outage sets none, so this is the contract entry's.
        true,
        async () =>
          serviceUnavailable(
            'ClinicalTrials.gov API unavailable after retries: /studies/NCT03722472 returned JSON of an unexpected shape.',
            {
              path: '/studies/NCT03722472',
              lastError: 'Error: API returned JSON of an unexpected shape',
              reason: 'upstream_unavailable',
            },
          ),
      ],
      [
        'upstream_rejected',
        false,
        () =>
          httpErrorFromResponse(
            new Response('<html><body><h1>404 Not Found</h1></body></html>', {
              status: 404,
              statusText: 'Not Found',
              headers: { 'content-type': 'text/html' },
            }),
            {
              service: 'ClinicalTrials.gov',
              codeOverride: () => JsonRpcErrorCode.ServiceUnavailable,
              data: { path: '/studies/NCT03722472', reason: 'upstream_rejected', retryable: false },
            },
          ),
      ],
    ] as const)(
      'answers %s as -32000 with its data, the declared hint, and retryable',
      async (reason, retryable, error) => {
        vi.stubEnv('MCP_LOG_LEVEL', 'error');
        const thrown = await error();
        mockService.getStudy.mockRejectedValue(thrown);
        // The thrown data as a client may see it: its string keys, less the captured page.
        const clientData = Object.fromEntries(
          Object.entries(thrown.data ?? {}).filter(
            ([key]) => key !== 'body' && key !== 'responseBody',
          ),
        );

        const wire = await readThroughServer();

        expect(wire).toMatchObject({
          code: -32000,
          message: thrown.message,
          data: { ...clientData, reason, recovery: { hint: RECOVERY_HINTS[reason] }, retryable },
        });
        expect(wire?.data).not.toHaveProperty('body');
        expect(wire?.data).not.toHaveProperty('responseBody');
      },
    );
  });

  describe('metadata', () => {
    it('has correct MIME type', () => {
      expect(studyResource.mimeType).toBe('application/json');
    });

    it('has description', () => {
      expect(studyResource.description).toBeTruthy();
    });
  });
});
