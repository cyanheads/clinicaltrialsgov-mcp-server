/**
 * @fileoverview Tests for clinicaltrials_get_field_definitions tool.
 * @module tests/mcp-server/tools/definitions/get-field-definitions.tool
 */

import { z } from '@cyanheads/mcp-ts-core';
import {
  createMockContext,
  getEnrichment,
  type MockContextLogger,
} from '@cyanheads/mcp-ts-core/testing';
import { runToolContract } from '@cyanheads/mcp-ts-core/testing/vitest';
import { beforeEach, describe, expect, it, vi } from 'vitest';

const { mockGetService } = vi.hoisted(() => ({
  mockGetService: vi.fn(),
}));

vi.mock('@/services/clinical-trials/clinical-trials-service.js', () => ({
  getClinicalTrialsService: mockGetService,
}));

import { getFieldDefinitions } from '@/mcp-server/tools/definitions/get-field-definitions.tool.js';
import { flattenMetadata, searchFields } from '@/services/clinical-trials/field-search.js';
import type { FieldNode } from '@/services/clinical-trials/types.js';
import { INDEXED_METADATA, RECORD_METADATA } from '../../../helpers/area-metadata.js';
import { readMarkdown } from '../../../helpers/commonmark.js';

const sampleTree: FieldNode[] = [
  {
    name: 'protocolSection',
    children: [
      {
        name: 'identificationModule',
        piece: 'IdentificationModule',
        type: 'OBJECT',
        children: [
          {
            name: 'nctId',
            piece: 'NCTId',
            sourceType: 'STRING',
            type: 'STRING',
            isEnum: false,
            description: 'The NCT identifier',
          },
          {
            name: 'briefTitle',
            piece: 'BriefTitle',
            sourceType: 'STRING',
            type: 'STRING',
            isEnum: false,
          },
        ],
      },
      {
        name: 'statusModule',
        piece: 'StatusModule',
        type: 'OBJECT',
        children: [
          {
            name: 'overallStatus',
            piece: 'OverallStatus',
            sourceType: 'STRING',
            type: 'STRING',
            isEnum: true,
          },
        ],
      },
    ],
  },
  {
    name: 'resultsSection',
    children: [
      {
        name: 'outcomeMeasuresModule',
        piece: 'OutcomeMeasuresModule',
        type: 'OBJECT',
      },
    ],
  },
];

describe('getFieldDefinitions', () => {
  const mockService = { getMetadata: vi.fn(), searchFieldDefinitions: vi.fn() };

  beforeEach(() => {
    vi.clearAllMocks();
    mockGetService.mockReturnValue(mockService as never);
  });

  describe('input validation', () => {
    it('requires mode parameter', () => {
      expect(() => getFieldDefinitions.input!.parse({})).toThrow();
    });

    it('accepts overview mode', () => {
      const input = getFieldDefinitions.input!.parse({ mode: 'overview' });
      expect(input.mode).toBe('overview');
    });

    it('accepts drill mode with path', () => {
      const input = getFieldDefinitions.input!.parse({
        mode: 'drill',
        path: 'protocolSection.statusModule',
      });
      expect(input.path).toBe('protocolSection.statusModule');
    });

    it('accepts search mode with query', () => {
      const input = getFieldDefinitions.input!.parse({ mode: 'search', query: 'enrollment' });
      expect(input.query).toBe('enrollment');
    });

    it('accepts includeIndexedOnly flag with drill mode', () => {
      const input = getFieldDefinitions.input!.parse({
        mode: 'drill',
        path: 'protocolSection',
        includeIndexedOnly: true,
      });
      expect(input.includeIndexedOnly).toBe(true);
    });

    it('defaults limit to 20 in search mode', () => {
      const input = getFieldDefinitions.input!.parse({ mode: 'search', query: 'sponsor' });
      expect(input.limit).toBe(20);
    });

    // An output-only ceiling: the whole index is scored either way, so a larger
    // limit only means "return every match" (#153).
    it('accepts a limit past the size of the data model (#153)', () => {
      for (const limit of [101, 1000, 100_000]) {
        expect(getFieldDefinitions.input!.parse({ mode: 'search', query: 'x', limit }).limit).toBe(
          limit,
        );
      }
    });

    it('keeps the minimum of 1 and advertises no maximum (#153)', () => {
      expect(() =>
        getFieldDefinitions.input!.parse({ mode: 'search', query: 'x', limit: 0 }),
      ).toThrow();
      const limit = (
        z.toJSONSchema(getFieldDefinitions.input!) as unknown as {
          properties: { limit: { maximum?: number; minimum?: number } };
        }
      ).properties.limit;
      // `.int()` alone serializes Zod's safe-integer bound; nothing tighter.
      expect(limit.maximum ?? Number.MAX_SAFE_INTEGER).toBe(Number.MAX_SAFE_INTEGER);
      expect(limit.minimum).toBe(1);
    });
  });

  describe('handler', () => {
    it('returns top-level overview in overview mode', async () => {
      mockService.getMetadata.mockResolvedValue(sampleTree);
      const ctx = createMockContext({ errors: getFieldDefinitions.errors });
      const input = getFieldDefinitions.input!.parse({ mode: 'overview' });
      const result = await getFieldDefinitions.handler(input, ctx);

      expect(result.fields).toHaveLength(2);
      expect(result.fields[0]!.name).toBe('protocolSection');
      expect(result.fields[0]!.children).toBeDefined();
      expect(result.fields[0]!.children).toHaveLength(2);
      expect(result.resolvedPath).toBeUndefined();
    });

    it('includes child summaries in overview', async () => {
      mockService.getMetadata.mockResolvedValue(sampleTree);
      const ctx = createMockContext({ errors: getFieldDefinitions.errors });
      const result = await getFieldDefinitions.handler(
        getFieldDefinitions.input!.parse({ mode: 'overview' }),
        ctx,
      );

      const protocolChildren = result.fields[0]!.children!;
      expect(protocolChildren[0]!).toMatchObject({
        name: 'identificationModule',
        piece: 'IdentificationModule',
        hasChildren: true,
      });
    });

    it('returns totalFields count for overview', async () => {
      mockService.getMetadata.mockResolvedValue(sampleTree);
      const ctx = createMockContext({ errors: getFieldDefinitions.errors });
      const result = await getFieldDefinitions.handler(
        getFieldDefinitions.input!.parse({ mode: 'overview' }),
        ctx,
      );

      // 2 top-level sections + 2 children of protocolSection + 1 child of resultsSection = 5
      expect(result.totalFields).toBe(5);
    });

    it('navigates to a path in drill mode', async () => {
      mockService.getMetadata.mockResolvedValue(sampleTree);
      const ctx = createMockContext({ errors: getFieldDefinitions.errors });
      const input = getFieldDefinitions.input!.parse({
        mode: 'drill',
        path: 'protocolSection.identificationModule',
      });
      const result = await getFieldDefinitions.handler(input, ctx);

      expect(result.resolvedPath).toBe('protocolSection.identificationModule');
      expect(result.fields).toHaveLength(2);
      expect(result.fields[0]!.name).toBe('nctId');
      expect(result.fields[0]!.piece).toBe('NCTId');
      expect(result.fields[0]!.path).toBe('protocolSection.identificationModule.nctId');
      expect(result.fields[1]!.name).toBe('briefTitle');
    });

    it('throws on invalid path in drill mode', async () => {
      mockService.getMetadata.mockResolvedValue(sampleTree);
      const ctx = createMockContext({ errors: getFieldDefinitions.errors });
      const input = getFieldDefinitions.input!.parse({
        mode: 'drill',
        path: 'nonexistent.path',
      });

      await expect(getFieldDefinitions.handler(input, ctx)).rejects.toThrow(
        /Path 'nonexistent.path' not found/,
      );
    });

    it('includes available section names in error for invalid path', async () => {
      mockService.getMetadata.mockResolvedValue(sampleTree);
      const ctx = createMockContext({ errors: getFieldDefinitions.errors });
      const input = getFieldDefinitions.input!.parse({ mode: 'drill', path: 'badSection' });

      await expect(getFieldDefinitions.handler(input, ctx)).rejects.toThrow(
        /protocolSection.*resultsSection/,
      );
    });

    it('surfaces the current mode-based recovery hint on invalid drill path (#87)', async () => {
      mockService.getMetadata.mockResolvedValue(sampleTree);
      const result = await runToolContract(getFieldDefinitions, {
        mode: 'drill',
        path: 'bad.path',
      });

      expect(result.isError).toBe(true);
      const data = (result.structuredContent as { error: { data: Record<string, unknown> } }).error
        .data;
      expect(data.reason).toBe('path_not_found');
      const hint = (data.recovery as { hint?: string } | undefined)?.hint ?? '';
      // No-args overview was removed in #48/#49 — the hint must name the mode-based
      // shape, not the now-invalid "omit both arguments" call.
      expect(hint).toContain('mode="overview"');
      expect(hint).not.toContain('omit both arguments');
    });

    it('navigates single-level path', async () => {
      mockService.getMetadata.mockResolvedValue(sampleTree);
      const ctx = createMockContext({ errors: getFieldDefinitions.errors });
      const input = getFieldDefinitions.input!.parse({ mode: 'drill', path: 'protocolSection' });
      const result = await getFieldDefinitions.handler(input, ctx);

      expect(result.resolvedPath).toBe('protocolSection');
      expect(result.fields.some((f) => f.name === 'nctId')).toBe(true);
    });

    it('recursively flattens nested children', async () => {
      mockService.getMetadata.mockResolvedValue(sampleTree);
      const ctx = createMockContext({ errors: getFieldDefinitions.errors });
      const input = getFieldDefinitions.input!.parse({ mode: 'drill', path: 'protocolSection' });
      const result = await getFieldDefinitions.handler(input, ctx);

      // identificationModule + its 2 children + statusModule + its 1 child = 5
      expect(result.totalFields).toBe(5);
    });

    it('flattens a group depth-first, every descendant under its full path', async () => {
      mockService.getMetadata.mockResolvedValue(sampleTree);
      const ctx = createMockContext({ errors: getFieldDefinitions.errors });
      const result = await getFieldDefinitions.handler(
        getFieldDefinitions.input!.parse({ mode: 'drill', path: 'protocolSection' }),
        ctx,
      );

      expect(result.fields.map((f) => f.path)).toEqual([
        'protocolSection.identificationModule',
        'protocolSection.identificationModule.nctId',
        'protocolSection.identificationModule.briefTitle',
        'protocolSection.statusModule',
        'protocolSection.statusModule.overallStatus',
      ]);
    });

    it('reports a path continuing past a leaf as path_not_found', async () => {
      mockService.getMetadata.mockResolvedValue(sampleTree);
      const ctx = createMockContext({ errors: getFieldDefinitions.errors });
      const input = getFieldDefinitions.input!.parse({
        mode: 'drill',
        path: 'protocolSection.statusModule.overallStatus.code',
      });

      await expect(getFieldDefinitions.handler(input, ctx)).rejects.toMatchObject({
        data: { reason: 'path_not_found' },
      });
    });

    it('passes includeIndexedOnly to service in drill mode', async () => {
      mockService.getMetadata.mockResolvedValue(sampleTree);
      const ctx = createMockContext({ errors: getFieldDefinitions.errors });
      await getFieldDefinitions.handler(
        getFieldDefinitions.input!.parse({
          mode: 'drill',
          path: 'protocolSection',
          includeIndexedOnly: true,
        }),
        ctx,
      );

      expect(mockService.getMetadata).toHaveBeenCalledWith(true, ctx);
    });

    it('defaults includeIndexedOnly to false in drill mode', async () => {
      mockService.getMetadata.mockResolvedValue(sampleTree);
      const ctx = createMockContext({ errors: getFieldDefinitions.errors });
      await getFieldDefinitions.handler(
        getFieldDefinitions.input!.parse({ mode: 'drill', path: 'protocolSection' }),
        ctx,
      );

      expect(mockService.getMetadata).toHaveBeenCalledWith(false, ctx);
    });

    it('routes to searchFieldDefinitions in search mode', async () => {
      mockService.searchFieldDefinitions.mockResolvedValue({
        entries: [
          {
            name: 'enrollmentInfo',
            piece: 'EnrollmentCount',
            path: 'protocolSection.designModule.enrollmentInfo.count',
            type: 'INTEGER',
          },
        ],
        total: 1,
      });
      const ctx = createMockContext({ errors: getFieldDefinitions.errors });
      const input = getFieldDefinitions.input!.parse({
        mode: 'search',
        query: 'enrollment',
        limit: 5,
      });
      const result = await getFieldDefinitions.handler(input, ctx);

      expect(mockService.searchFieldDefinitions).toHaveBeenCalledWith('enrollment', 5, ctx);
      expect(mockService.getMetadata).not.toHaveBeenCalled();
      const enrichment = getEnrichment(ctx);
      expect(enrichment.searchQuery).toBe('enrollment');
      expect(enrichment.totalMatches).toBe(1);
      expect(result.fields).toHaveLength(1);
      expect(result.fields[0]!.piece).toBe('EnrollmentCount');
    });

    it('surfaces the pre-cap totalMatches on an uncapped search (#95)', async () => {
      mockService.searchFieldDefinitions.mockResolvedValue({
        entries: [
          { name: 'a', piece: 'A', path: 'x.a', type: 'STRING' },
          { name: 'b', piece: 'B', path: 'x.b', type: 'STRING' },
        ],
        total: 2,
      });
      const ctx = createMockContext({ errors: getFieldDefinitions.errors });
      const input = getFieldDefinitions.input!.parse({ mode: 'search', query: 'ab', limit: 20 });
      const result = await getFieldDefinitions.handler(input, ctx);

      const enrichment = getEnrichment(ctx);
      expect(enrichment.totalMatches).toBe(2);
      expect(enrichment.truncated).toBeUndefined();
      // totalFields is the returned count; totalMatches is the pre-cap match count.
      expect(result.totalFields).toBe(2);
    });

    it('surfaces the pre-cap totalMatches on a capped search, distinguishing depth (#95)', async () => {
      const entries = Array.from({ length: 3 }, (_, i) => ({
        name: `f${i}`,
        piece: `F${i}`,
        path: `x.f${i}`,
        type: 'STRING',
      }));
      mockService.searchFieldDefinitions.mockResolvedValue({ entries, total: 137 });
      const ctx = createMockContext({ errors: getFieldDefinitions.errors });
      const input = getFieldDefinitions.input!.parse({ mode: 'search', query: 'date', limit: 3 });
      const result = await getFieldDefinitions.handler(input, ctx);

      const enrichment = getEnrichment(ctx);
      // Without totalMatches, a 4-match and a 137-match capped search look identical.
      expect(enrichment.totalMatches).toBe(137);
      expect(enrichment.truncated).toBe(true);
      expect(enrichment.shown).toBe(3);
      expect(enrichment.cap).toBe(3);
      expect(result.totalFields).toBe(3);
    });

    it('omits totalMatches outside search mode (#95)', async () => {
      mockService.getMetadata.mockResolvedValue(sampleTree);
      for (const input of [
        getFieldDefinitions.input!.parse({ mode: 'overview' }),
        getFieldDefinitions.input!.parse({
          mode: 'drill',
          path: 'protocolSection.identificationModule',
        }),
      ]) {
        const ctx = createMockContext({ errors: getFieldDefinitions.errors });
        await getFieldDefinitions.handler(input, ctx);
        expect(getEnrichment(ctx).totalMatches).toBeUndefined();
      }
    });

    it('does not flag truncated when matches are at or below the cap (#77)', async () => {
      mockService.searchFieldDefinitions.mockResolvedValue({
        entries: [
          { name: 'a', piece: 'A', path: 'x.a', type: 'STRING' },
          { name: 'b', piece: 'B', path: 'x.b', type: 'STRING' },
          { name: 'c', piece: 'C', path: 'x.c', type: 'STRING' },
        ],
        total: 3,
      });
      const ctx = createMockContext({ errors: getFieldDefinitions.errors });
      const input = getFieldDefinitions.input!.parse({ mode: 'search', query: 'abc', limit: 20 });
      await getFieldDefinitions.handler(input, ctx);

      const enrichment = getEnrichment(ctx);
      expect(enrichment.truncated).toBeUndefined();
      expect(enrichment.notice).toBeUndefined();
    });

    it('returns every match, untruncated, for a limit past the match count (#153)', async () => {
      const entries = Array.from({ length: 448 }, (_, i) => ({
        name: `f${i}`,
        piece: `F${i}`,
        path: `x.f${i}`,
        type: 'STRING',
      }));
      mockService.searchFieldDefinitions.mockResolvedValue({ entries, total: 448 });

      const result = await runToolContract(getFieldDefinitions, {
        mode: 'search',
        query: 'module',
        limit: 1000,
      });

      expect(mockService.searchFieldDefinitions).toHaveBeenCalledWith(
        'module',
        1000,
        expect.anything(),
      );
      expect(result.isError).toBeFalsy();
      const sc = result.structuredContent as Record<string, unknown>;
      expect(sc.totalFields).toBe(448);
      expect(sc.totalMatches).toBe(448);
      expect(sc).not.toHaveProperty('truncated');
      const text = (result.content as { text: string }[]).map((b) => b.text).join('\n');
      expect(text).toContain('F447');
    });

    it('flags truncated only when the match set exceeds the cap (#77)', async () => {
      const entries = Array.from({ length: 5 }, (_, i) => ({
        name: `f${i}`,
        piece: `F${i}`,
        path: `x.f${i}`,
        type: 'STRING',
      }));
      mockService.searchFieldDefinitions.mockResolvedValue({ entries, total: 42 });
      const ctx = createMockContext({ errors: getFieldDefinitions.errors });
      const input = getFieldDefinitions.input!.parse({ mode: 'search', query: 'f', limit: 5 });
      await getFieldDefinitions.handler(input, ctx);

      const enrichment = getEnrichment(ctx);
      expect(enrichment.truncated).toBe(true);
      expect(enrichment.shown).toBe(5);
      expect(enrichment.cap).toBe(5);
    });

    it('rejects search mode without query', async () => {
      const ctx = createMockContext({ errors: getFieldDefinitions.errors });
      const input = getFieldDefinitions.input!.parse({ mode: 'search' });

      await expect(getFieldDefinitions.handler(input, ctx)).rejects.toThrow(/requires `query`/);
    });

    it('rejects drill mode without path', async () => {
      const ctx = createMockContext({ errors: getFieldDefinitions.errors });
      const input = getFieldDefinitions.input!.parse({ mode: 'drill' });

      await expect(getFieldDefinitions.handler(input, ctx)).rejects.toThrow(/requires `path`/);
    });

    // The tool re-exports each index entry's own declared `type`; cardinality
    // data threaded through the field index for get_field_values (#121) is
    // additive on the index and must not reach this surface.
    it('projects only the declared field keys from an index entry', async () => {
      mockService.searchFieldDefinitions.mockResolvedValue({
        entries: [
          {
            name: 'country',
            piece: 'LocationCountry',
            path: 'protocolSection.contactsLocationsModule.locations.country',
            type: 'text',
            hasArrayAncestor: true,
          },
        ],
        total: 1,
      });
      const ctx = createMockContext({ errors: getFieldDefinitions.errors });
      const result = await getFieldDefinitions.handler(
        getFieldDefinitions.input!.parse({ mode: 'search', query: 'country' }),
        ctx,
      );

      expect(Object.keys(result.fields[0]!).sort()).toEqual(['name', 'path', 'piece', 'type']);
      expect(result.fields[0]!.type).toBe('text');
    });
  });

  describe('index-only pieces in a drill (#219)', () => {
    const group = 'protocolSection.contactsLocationsModule';
    const leaf = `${group}.numLocations`;

    beforeEach(() => {
      mockService.getMetadata.mockResolvedValue([
        {
          name: 'protocolSection',
          children: [
            {
              name: 'contactsLocationsModule',
              children: [
                { name: 'locations', piece: 'Location', indexedOnly: false },
                {
                  name: 'numLocations',
                  piece: 'NumLocations',
                  sourceType: 'FUNC NOccrs(Location)',
                  type: 'short',
                  indexedOnly: true,
                },
                { name: 'contactType', isEnum: true, description: 'Contact type' },
              ],
            },
          ],
        },
      ] satisfies FieldNode[]);
    });

    it.each([
      ['protocolSection', 4, 2],
      [group, 3, 1],
      [leaf, 1, 0],
    ] as const)('marks NumLocations when drilling into %s', async (path, total, index) => {
      const result = await runToolContract(getFieldDefinitions, {
        mode: 'drill',
        path,
        includeIndexedOnly: true,
      });
      expect(result.structuredContent).toMatchObject({ resolvedPath: path, totalFields: total });
      expect(result.structuredContent).toHaveProperty(`fields.${index}`, {
        name: 'numLocations',
        piece: 'NumLocations',
        sourceType: 'FUNC NOccrs(Location)',
        type: 'short',
        indexedOnly: true,
        path: leaf,
      });
      expect(result.content[0]).toMatchObject({
        text: expect.stringContaining(
          `numLocations [NumLocations] (FUNC NOccrs(Location), short, index-only) — ${leaf}`,
        ),
      });
    });

    it('keeps record fields unmarked and preserves enum labels and descriptions', async () => {
      const result = await runToolContract(getFieldDefinitions, {
        mode: 'drill',
        path: group,
        includeIndexedOnly: true,
      });
      expect(result.structuredContent).toMatchObject({
        totalFields: 3,
        fields: [
          { path: `${group}.locations` },
          { path: leaf },
          { path: `${group}.contactType`, isEnum: true, description: 'Contact type' },
        ],
      });
      expect(result.structuredContent).not.toHaveProperty('fields.0.indexedOnly');
      expect(result.structuredContent).not.toHaveProperty('fields.2.indexedOnly');
      expect(result.content[0]).toMatchObject({
        text: expect.stringContaining(`locations [Location] — ${group}.locations`),
      });
      expect(result.content[0]).toMatchObject({
        text: expect.stringContaining(`contactType (ENUM) — ${group}.contactType\n  Contact type`),
      });
    });
  });

  // A drill path naming a node with no children answered an empty field list,
  // since only a node's children were flattened (#215).
  describe('drill into a node without children (#215)', () => {
    // The one top-level leaf upstream sends, as /studies/metadata sends it: no isEnum.
    const hasResults: FieldNode = {
      name: 'hasResults',
      piece: 'HasResults',
      sourceType: 'FUNC Present(ResultsFirstSubmitDate)',
      type: 'boolean',
      description: 'Flag that indicates if a study has posted results on public site',
    };

    const drill = (path: string) => runToolContract(getFieldDefinitions, { mode: 'drill', path });
    const textOf = (result: Awaited<ReturnType<typeof drill>>) =>
      (result.content[0] as { text: string }).text;

    it.each([
      [
        'a top-level leaf',
        [...sampleTree, hasResults],
        'hasResults',
        {
          name: 'hasResults',
          piece: 'HasResults',
          sourceType: 'FUNC Present(ResultsFirstSubmitDate)',
          type: 'boolean',
          description: 'Flag that indicates if a study has posted results on public site',
          path: 'hasResults',
        },
        [
          'hasResults [HasResults] (FUNC Present(ResultsFirstSubmitDate), boolean) — hasResults',
          '  Flag that indicates if a study has posted results on public site',
        ],
      ],
      [
        'a leaf two levels down',
        sampleTree,
        'protocolSection.identificationModule.nctId',
        {
          name: 'nctId',
          piece: 'NCTId',
          sourceType: 'STRING',
          type: 'STRING',
          isEnum: false,
          description: 'The NCT identifier',
          path: 'protocolSection.identificationModule.nctId',
        },
        [
          'nctId [NCTId] (STRING, STRING) — protocolSection.identificationModule.nctId',
          '  The NCT identifier',
        ],
      ],
      [
        'an enum leaf with no description',
        sampleTree,
        'protocolSection.statusModule.overallStatus',
        {
          name: 'overallStatus',
          piece: 'OverallStatus',
          sourceType: 'STRING',
          type: 'STRING',
          isEnum: true,
          path: 'protocolSection.statusModule.overallStatus',
        },
        [
          'overallStatus [OverallStatus] (STRING, STRING, ENUM) — protocolSection.statusModule.overallStatus',
        ],
      ],
      [
        'a module carrying no children key',
        sampleTree,
        'resultsSection.outcomeMeasuresModule',
        {
          name: 'outcomeMeasuresModule',
          piece: 'OutcomeMeasuresModule',
          type: 'OBJECT',
          path: 'resultsSection.outcomeMeasuresModule',
        },
        [
          'outcomeMeasuresModule [OutcomeMeasuresModule] (OBJECT) — resultsSection.outcomeMeasuresModule',
        ],
      ],
      [
        'a group whose children list is empty',
        [{ name: 'emptyGroup', piece: 'EmptyGroup', sourceType: 'STRUCT', children: [] }],
        'emptyGroup',
        { name: 'emptyGroup', piece: 'EmptyGroup', sourceType: 'STRUCT', path: 'emptyGroup' },
        ['emptyGroup [EmptyGroup] (STRUCT) — emptyGroup'],
      ],
    ] satisfies Array<[string, FieldNode[], string, Record<string, unknown>, string[]]>)(
      'returns %s as its own definition on both surfaces',
      async (_label, tree, path, field, lines) => {
        mockService.getMetadata.mockResolvedValue(tree);
        const result = await drill(path);

        expect(result.isError).toBeFalsy();
        expect(result.structuredContent).toEqual({
          fields: [field],
          totalFields: 1,
          resolvedPath: path,
        });
        expect(textOf(result)).toBe([`**${path}** (1 field):\n`, ...lines].join('\n'));
      },
    );

    it('still returns the one descendant of a group, counted as 1 field', async () => {
      mockService.getMetadata.mockResolvedValue(sampleTree);
      const result = await drill('protocolSection.statusModule');

      expect(result.structuredContent).toEqual({
        fields: [
          {
            name: 'overallStatus',
            piece: 'OverallStatus',
            sourceType: 'STRING',
            type: 'STRING',
            isEnum: true,
            path: 'protocolSection.statusModule.overallStatus',
          },
        ],
        totalFields: 1,
        resolvedPath: 'protocolSection.statusModule',
      });
      expect(textOf(result)).toBe(
        [
          '**protocolSection.statusModule** (1 field):\n',
          'overallStatus [OverallStatus] (STRING, STRING, ENUM) — protocolSection.statusModule.overallStatus',
        ].join('\n'),
      );
    });
  });

  // Every node carries a title but two, and the descriptions with line breaks are
  // the registry's own, apart from the CRLF one.
  describe('titles and full descriptions (#253)', () => {
    const AVAIL_IPD =
      'The type of data set or supporting information being shared.\n•\tIndividual Participant Data Set\n•\tStudy Protocol';
    const REFERENCES = 'Background and/or results.\r\n\r\nProviders enter the PMID.';
    const TREE: FieldNode[] = [
      {
        name: 'protocolSection',
        piece: 'ProtocolSection',
        sourceType: 'STRUCT',
        title: 'Protocol Section',
        description: 'First line.\nSecond line.',
        children: [
          {
            name: 'referencesModule',
            piece: 'ReferencesModule',
            sourceType: 'STRUCT',
            type: 'ReferencesModule',
            title: 'References Module',
            description: REFERENCES,
            children: [
              {
                name: 'type',
                piece: 'AvailIPDType',
                sourceType: 'TEXT',
                type: 'text',
                title: 'Available IPD Type',
                description: AVAIL_IPD,
              },
              { name: 'reasons', piece: 'FlowReason', sourceType: 'STRUCT' },
            ],
          },
          { name: 'extra', piece: 'Extra', type: 'text', title: 'Broken\n# Title', isEnum: true },
          { name: 'plain', piece: 'Plain', type: 'text', description: 'Has no title.' },
        ],
      },
    ];

    beforeEach(() => {
      mockService.getMetadata.mockResolvedValue(TREE);
      mockService.searchFieldDefinitions.mockImplementation(async (query: string, limit: number) =>
        searchFields(query, flattenMetadata(TREE), limit),
      );
    });

    const run = async (args: Parameters<typeof runToolContract<typeof getFieldDefinitions>>[1]) => {
      const { content, structuredContent } = await runToolContract(getFieldDefinitions, args);
      return {
        fields: (structuredContent as { fields: Array<Record<string, unknown>> }).fields,
        text: content.map((block) => ('text' in block ? block.text : '')).join('\n'),
      };
    };

    it('returns them from a drill, each line of a description indented under its field', async () => {
      const { fields, text } = await run({ mode: 'drill', path: 'protocolSection' });

      expect(fields).toEqual([
        {
          name: 'referencesModule',
          path: 'protocolSection.referencesModule',
          piece: 'ReferencesModule',
          title: 'References Module',
          sourceType: 'STRUCT',
          type: 'ReferencesModule',
          description: REFERENCES,
        },
        {
          name: 'type',
          path: 'protocolSection.referencesModule.type',
          piece: 'AvailIPDType',
          title: 'Available IPD Type',
          sourceType: 'TEXT',
          type: 'text',
          description: AVAIL_IPD,
        },
        {
          name: 'reasons',
          path: 'protocolSection.referencesModule.reasons',
          piece: 'FlowReason',
          sourceType: 'STRUCT',
        },
        {
          name: 'extra',
          path: 'protocolSection.extra',
          piece: 'Extra',
          title: 'Broken\n# Title',
          type: 'text',
          isEnum: true,
        },
        {
          name: 'plain',
          path: 'protocolSection.plain',
          piece: 'Plain',
          type: 'text',
          description: 'Has no title.',
        },
      ]);
      expect(text).toBe(
        [
          '**protocolSection** (5 fields):\n',
          'referencesModule [ReferencesModule] "References Module" (STRUCT, ReferencesModule) — protocolSection.referencesModule',
          '  Background and/or results.\r',
          '  \r',
          '  Providers enter the PMID.',
          'type [AvailIPDType] "Available IPD Type" (TEXT, text) — protocolSection.referencesModule.type',
          '  The type of data set or supporting information being shared.',
          '  •\tIndividual Participant Data Set',
          '  •\tStudy Protocol',
          'reasons [FlowReason] (STRUCT) — protocolSection.referencesModule.reasons',
          'extra [Extra] "Broken # Title" (text, ENUM) — protocolSection.extra',
          'plain [Plain] (text) — protocolSection.plain',
          '  Has no title.',
        ].join('\n'),
      );
      expect(readMarkdown(text)).toContain('•\tStudy Protocol');
    });

    // Every field of an answer sits in one paragraph, so a `*` in one
    // description pairs with a `*` in another and both are lost.
    it('keeps the Markdown characters of every title and description in one answer', async () => {
      const DROPPED =
        'Reason why participants did not complete.\nOther Reason [*]\nDefinition: text.';
      const METHOD = '•\tOther (Other Method Name [*]: If "Other" is selected.)\n# Limit: 40\n> 1';
      mockService.getMetadata.mockResolvedValue([
        {
          name: 'resultsSection',
          children: [
            {
              name: 'type',
              piece: 'FlowDropWithdrawType',
              title: 'Type *a*',
              description: DROPPED,
            },
            { name: 'method', piece: 'StatisticalMethod', title: '[b] *c*', description: METHOD },
          ],
        },
      ] satisfies FieldNode[]);
      const { fields, text } = await run({ mode: 'drill', path: 'resultsSection' });

      expect(fields).toMatchObject([{ description: DROPPED }, { description: METHOD }]);
      expect(readMarkdown(text).split('\n').slice(1)).toEqual([
        'type [FlowDropWithdrawType] "Type *a*" — resultsSection.type',
        ...DROPPED.split('\n'),
        'method [StatisticalMethod] "[b] *c*" — resultsSection.method',
        ...METHOD.split('\n'),
      ]);
    });

    it('returns them for a single leaf', async () => {
      const { fields, text } = await run({ mode: 'drill', path: 'AvailIPDType' });
      expect(fields).toMatchObject([{ title: 'Available IPD Type', description: AVAIL_IPD }]);
      expect(text).toContain('\n  •\tIndividual Participant Data Set\n  •\tStudy Protocol');
    });

    it('finds a field by its title or description, and returns both', async () => {
      for (const query of ['available ipd', 'supporting information']) {
        const { fields, text } = await run({ mode: 'search', query });
        expect(fields[0], query).toEqual({
          name: 'type',
          path: 'protocolSection.referencesModule.type',
          piece: 'AvailIPDType',
          title: 'Available IPD Type',
          sourceType: 'TEXT',
          type: 'text',
          description: AVAIL_IPD,
        });
        expect(text).toContain(
          'type [AvailIPDType] "Available IPD Type" (TEXT, text) — protocolSection.referencesModule.type\n  The type of data set or supporting information being shared.\n  •\tIndividual Participant Data Set\n  •\tStudy Protocol',
        );
      }
      const { fields, text } = await run({ mode: 'search', query: 'FlowReason' });
      expect(fields[0]).not.toHaveProperty('title');
      expect(text).toContain('reasons [FlowReason] (STRUCT) — ');
    });

    it('titles each section and child of the overview, and describes the sections alone', async () => {
      const { fields, text } = await run({ mode: 'overview' });

      expect(fields).toEqual([
        {
          name: 'protocolSection',
          path: 'protocolSection',
          piece: 'ProtocolSection',
          title: 'Protocol Section',
          sourceType: 'STRUCT',
          description: 'First line.\nSecond line.',
          children: [
            {
              name: 'referencesModule',
              piece: 'ReferencesModule',
              title: 'References Module',
              type: 'ReferencesModule',
              hasChildren: true,
            },
            {
              name: 'extra',
              piece: 'Extra',
              title: 'Broken\n# Title',
              type: 'text',
              isEnum: true,
              hasChildren: false,
            },
            { name: 'plain', piece: 'Plain', type: 'text', hasChildren: false },
          ],
        },
      ]);
      expect(text).toBe(
        [
          '4 fields:\n',
          'protocolSection [ProtocolSection] "Protocol Section" (STRUCT) — protocolSection',
          '  First line.',
          '  Second line.',
          '  children (3):',
          '    referencesModule [ReferencesModule] "References Module" (ReferencesModule) →',
          '    extra [Extra] "Broken # Title" (text, ENUM)',
          '    plain [Plain] (text)',
        ].join('\n'),
      );
    });
  });

  describe('drill path spellings (#234)', () => {
    const drill = (path: string, includeIndexedOnly?: boolean) =>
      runToolContract(getFieldDefinitions, {
        mode: 'drill',
        path,
        ...(includeIndexedOnly === undefined ? {} : { includeIndexedOnly }),
      });

    beforeEach(() => {
      mockService.getMetadata.mockImplementation(async (includeIndexedOnly: boolean) =>
        includeIndexedOnly ? INDEXED_METADATA : RECORD_METADATA,
      );
    });

    it.each([
      'protocolSection.noSuchModule',
      'protocolSection.statusModule.',
      '.protocolSection',
      'study.protocolSection.statusModule',
      'statusModule.overallStatus',
      'protocolSection . statusModule',
    ])('answers %j as path_not_found, quoting it as sent', async (path) => {
      const result = await drill(path);
      expect(result.structuredContent).toMatchObject({
        error: {
          message: `Path '${path}' not found. Top-level sections: protocolSection, resultsSection.`,
          data: { reason: 'path_not_found' },
        },
      });
      expect(mockService.getMetadata).toHaveBeenCalledOnce();
    });

    it.each([
      ' protocolSection.statusModule ',
      '\tprotocolSection.statusModule\n',
      'protocolSection.StatusModule',
      'PROTOCOLSECTION.STATUSMODULE',
      'StatusModule',
      'statusModule',
      ' STATUSMODULE ',
    ])('reads %j as protocolSection.statusModule on both surfaces', async (path) => {
      const result = await drill(path);

      expect(result.structuredContent).toMatchObject({
        resolvedPath: 'protocolSection.statusModule',
        fields: [
          { path: 'protocolSection.statusModule.overallStatus' },
          { path: 'protocolSection.statusModule.studyFirstSubmitQcDate' },
          { path: 'protocolSection.statusModule.lastUpdatePostDateStruct' },
          { path: 'protocolSection.statusModule.lastUpdatePostDateStruct.date' },
        ],
      });
      const { text } = result.content[0] as { text: string };
      expect(text.split('\n')[0]).toBe('**protocolSection.statusModule** (4 fields):');
      expect(text).toContain(
        'date [LastUpdatePostDate] (DATE, NormalizedDate) — protocolSection.statusModule.lastUpdatePostDateStruct.date',
      );
      expect(result).toEqual(await drill('protocolSection.statusModule'));
    });

    /** Every node of a tree beside its full path, depth-first. */
    const nodesOf = (nodes: FieldNode[], prefix = ''): Array<{ node: FieldNode; path: string }> =>
      nodes.flatMap((node) => {
        const path = `${prefix}${node.name}`;
        return [{ node, path }, ...nodesOf(node.children ?? [], `${path}.`)];
      });

    it.each([
      ['record', RECORD_METADATA, false],
      ['index-only', INDEXED_METADATA, true],
    ])(
      'resolves every node of the %s tree from its path and its piece in any case',
      async (_label, tree, includeIndexedOnly) => {
        const nodes = nodesOf(tree);
        expect(nodes.length).toBeGreaterThan(20);
        for (const { node, path } of nodes) {
          const exact = await drill(path, includeIndexedOnly);
          expect(exact.structuredContent).toMatchObject({ resolvedPath: path });
          const { piece } = node as { piece: string };
          for (const spelling of [
            path.toUpperCase(),
            path.toLowerCase(),
            ` ${path} `,
            piece,
            piece.toLowerCase(),
          ])
            expect(await drill(spelling, includeIndexedOnly), spelling).toEqual(exact);
        }
      },
    );

    it.each(['NumLocations', 'protocolSection.contactsLocationsModule.NUMLOCATIONS'])(
      'resolves the index-only %s only with includeIndexedOnly',
      async (path) => {
        expect((await drill(path, true)).structuredContent).toEqual({
          fields: [
            {
              name: 'numLocations',
              piece: 'NumLocations',
              indexedOnly: true,
              sourceType: 'FUNC NOccrs(Location)',
              type: 'short',
              path: 'protocolSection.contactsLocationsModule.numLocations',
            },
          ],
          totalFields: 1,
          resolvedPath: 'protocolSection.contactsLocationsModule.numLocations',
        });
        const missed = await drill(path);
        expect(missed.structuredContent).toMatchObject({
          error: { data: { reason: 'path_not_found' } },
        });
        // mode="search" and mode="overview" never list one, so the hint names the flag.
        expect(missed.content.map((block) => ('text' in block ? block.text : '')).join()).toContain(
          'includeIndexedOnly: true',
        );
      },
    );

    it('logs the canonical path', async () => {
      const ctx = createMockContext({ errors: getFieldDefinitions.errors });
      await getFieldDefinitions.handler(
        getFieldDefinitions.input!.parse({ mode: 'drill', path: 'overallstatus' }),
        ctx,
      );
      expect((ctx.log as MockContextLogger).calls).toContainEqual(
        expect.objectContaining({
          msg: 'Field path resolved',
          data: { path: 'protocolSection.statusModule.overallStatus', fieldCount: 1 },
        }),
      );
    });

    // No two names collide this way in the live tree; a later one could.
    describe('names that differ only by case', () => {
      const leaf = (name: string, piece: string) => ({ name, piece });

      beforeEach(() => {
        mockService.getMetadata.mockResolvedValue([
          {
            name: 'outer',
            piece: 'Outer',
            children: [
              { name: 'fooBar', piece: 'FirstFoo', children: [leaf('x', 'Twin')] },
              { name: 'FooBar', piece: 'SecondFoo', children: [leaf('x', 'TWIN')] },
              leaf('nested', 'OTHER'),
              leaf('shadow', 'SECTION'),
            ],
          },
          { name: 'other', piece: 'OtherSection' },
          { name: 'section', piece: 'LowerSection' },
          { name: 'Section', piece: 'UpperSection' },
        ] satisfies FieldNode[]);
      });

      it.each([
        ['outer.fooBar.x', 'outer.fooBar.x'],
        ['outer.FooBar.x', 'outer.FooBar.x'],
        ['OUTER.FooBar.X', 'outer.FooBar.x'],
        ['Twin', 'outer.fooBar.x'],
        ['TWIN', 'outer.FooBar.x'],
        ['Section', 'Section'],
        // A section by case fold comes before a piece matching exactly.
        ['OTHER', 'other'],
      ])('takes the exact match of %j, at %s', async (path, resolvedPath) => {
        expect((await drill(path)).structuredContent).toMatchObject({ resolvedPath });
      });

      it.each(['outer.FOOBAR.x', 'twin', 'SECTION'])(
        'resolves %j, which names two, to neither',
        async (path) => {
          expect((await drill(path)).structuredContent).toMatchObject({
            error: { data: { reason: 'path_not_found' } },
          });
        },
      );
    });
  });

  // Arguments that belong to another mode were accepted and silently dropped,
  // and a whitespace-only required value answered with an empty result set
  // instead of naming the malformed input (#49).
  describe('mode-argument validation (#49)', () => {
    /**
     * Drives the call through the framework pipeline, which fills a declared
     * reason's recovery hint — a direct `handler()` call never reaches the fill.
     */
    const failure = async (args: Record<string, unknown>) => {
      // Cases build cross-mode argument sets by computed key, so the literal is
      // untyped here; runToolContract parses it against the schema itself.
      const result = await runToolContract(
        getFieldDefinitions,
        args as Parameters<typeof runToolContract<typeof getFieldDefinitions>>[1],
      );
      expect(result.isError).toBe(true);
      return (result.structuredContent as { error: { data: Record<string, unknown> } }).error.data;
    };

    const hintOf = (data: Record<string, unknown>) =>
      (data.recovery as { hint?: string } | undefined)?.hint ?? '';

    beforeEach(() => {
      mockService.getMetadata.mockResolvedValue(sampleTree);
      mockService.searchFieldDefinitions.mockResolvedValue({ entries: [], total: 0 });
    });

    it.each([
      ['query', 'enrollment', 'search'],
      ['path', 'protocolSection', 'drill'],
      ['includeIndexedOnly', true, 'drill'],
    ])('rejects %s under overview mode with mode_mismatch', async (param, value, owner) => {
      const data = await failure({ mode: 'overview', [param]: value });
      expect(data.reason).toBe('mode_mismatch');
      expect(data.param).toBe(param);
      expect(data.mode).toBe('overview');
      expect(hintOf(data)).toContain(`'${param}'`);
      expect(hintOf(data)).toContain('mode="overview"');
      expect(hintOf(data)).toContain(`mode="${owner}"`);
      expect(mockService.getMetadata).not.toHaveBeenCalled();
    });

    it.each([
      ['path', 'protocolSection'],
      ['includeIndexedOnly', true],
    ])('rejects %s under search mode with mode_mismatch', async (param, value) => {
      const data = await failure({ mode: 'search', query: 'enrollment', [param]: value });
      expect(data.reason).toBe('mode_mismatch');
      expect(data.param).toBe(param);
      expect(hintOf(data)).toContain('mode="drill"');
      expect(mockService.searchFieldDefinitions).not.toHaveBeenCalled();
    });

    it('rejects query under drill mode with mode_mismatch', async () => {
      const data = await failure({
        mode: 'drill',
        path: 'protocolSection',
        query: 'enrollment',
      });
      expect(data.reason).toBe('mode_mismatch');
      expect(data.param).toBe('query');
      expect(hintOf(data)).toContain('mode="search"');
    });

    it('rejects a whitespace-only query under search mode with blank_value', async () => {
      const data = await failure({ mode: 'search', query: ' ' });
      expect(data.reason).toBe('blank_value');
      expect(data.param).toBe('query');
      expect(hintOf(data)).toContain('non-whitespace');
      expect(mockService.searchFieldDefinitions).not.toHaveBeenCalled();
    });

    it('rejects a whitespace-only path under drill mode with blank_value', async () => {
      const data = await failure({ mode: 'drill', path: '  ' });
      expect(data.reason).toBe('blank_value');
      expect(data.param).toBe('path');
      expect(hintOf(data)).toContain('non-whitespace');
    });

    it.each(['query', 'path'])(
      'rejects a whitespace-only cross-mode %s with mode_mismatch',
      async (param) => {
        const data = await failure({ mode: 'overview', [param]: ' ' });
        expect(data.reason).toBe('mode_mismatch');
        expect(data.param).toBe(param);
        expect(mockService.getMetadata).not.toHaveBeenCalled();
      },
    );

    it('names the cross-mode argument first when both checks would fire', async () => {
      const data = await failure({ mode: 'search', query: ' ', path: 'protocolSection' });
      expect(data.reason).toBe('mode_mismatch');
      expect(data.param).toBe('path');
    });

    it('declares both new reasons on the tool contract', () => {
      const reasons = getFieldDefinitions.errors?.map((e) => e.reason);
      expect(reasons).toContain('mode_mismatch');
      expect(reasons).toContain('blank_value');
    });

    // Form-driven clients send '' for an empty field and false for an unticked
    // box, so neither counts as an argument supplied to the wrong mode (#233).
    it.each([
      [{ mode: 'overview' }, { query: '', path: '', includeIndexedOnly: false }],
      [
        { mode: 'search', query: 'enrollment' },
        { path: '', includeIndexedOnly: false },
      ],
      [{ mode: 'drill', path: 'protocolSection.statusModule' }, { query: '' }],
    ] as const)('answers %j the same with %j beside it (#233)', async (args, blank) => {
      mockService.searchFieldDefinitions.mockResolvedValue({
        entries: [{ name: 'a', piece: 'A', path: 'x.a', type: 'STRING' }],
        total: 1,
      });
      const run = (input: object) =>
        runToolContract(
          getFieldDefinitions,
          input as Parameters<typeof runToolContract<typeof getFieldDefinitions>>[1],
        );
      const alone = await run(args);
      const form = await run({ ...args, ...blank });

      expect(form.isError).toBeFalsy();
      expect((form.structuredContent as { totalFields: number }).totalFields).toBeGreaterThan(0);
      expect(form.structuredContent).toEqual(alone.structuredContent);
      expect(form.content).toEqual(alone.content);
    });

    it.each([
      ['search', 'query'],
      ['drill', 'path'],
    ])(
      'answers an empty required argument under mode="%s" as an omitted one (#233)',
      async (mode, param) => {
        const data = await failure({ mode, [param]: '' });
        expect(data).toMatchObject({ reason: 'mode_requires', param, mode });
        expect(mockService.searchFieldDefinitions).not.toHaveBeenCalled();
        expect(mockService.getMetadata).not.toHaveBeenCalled();
      },
    );

    // limit carries a schema default, so the handler cannot tell an explicit
    // `limit: 20` from an omitted one — it stays out of the gate, and overview
    // and drill go on ignoring it. Passes both before and after the gate lands.
    it.each([
      [{ mode: 'overview' as const, limit: 50 }],
      [{ mode: 'drill' as const, path: 'protocolSection', limit: 50 }],
    ])('accepts an explicit limit outside search mode (%j)', async (args) => {
      mockService.getMetadata.mockResolvedValue(sampleTree);
      const ctx = createMockContext({ errors: getFieldDefinitions.errors });
      await expect(
        getFieldDefinitions.handler(getFieldDefinitions.input!.parse(args), ctx),
      ).resolves.toBeDefined();
    });

    it('leaves a well-formed search call and its enrichment untouched', async () => {
      mockService.searchFieldDefinitions.mockResolvedValue({
        entries: [{ name: 'a', piece: 'A', path: 'x.a', type: 'STRING' }],
        total: 9,
      });
      const ctx = createMockContext({ errors: getFieldDefinitions.errors });
      const result = await getFieldDefinitions.handler(
        getFieldDefinitions.input!.parse({ mode: 'search', query: 'enrollment', limit: 1 }),
        ctx,
      );

      expect(mockService.searchFieldDefinitions).toHaveBeenCalledWith('enrollment', 1, ctx);
      expect(result.totalFields).toBe(1);
      const enrichment = getEnrichment(ctx);
      expect(enrichment.searchQuery).toBe('enrollment');
      expect(enrichment.totalMatches).toBe(9);
      expect(enrichment.truncated).toBe(true);
    });

    it('leaves a well-formed drill call with includeIndexedOnly untouched', async () => {
      mockService.getMetadata.mockResolvedValue(sampleTree);
      const ctx = createMockContext({ errors: getFieldDefinitions.errors });
      const result = await getFieldDefinitions.handler(
        getFieldDefinitions.input!.parse({
          mode: 'drill',
          path: 'protocolSection.statusModule',
          includeIndexedOnly: true,
        }),
        ctx,
      );

      expect(mockService.getMetadata).toHaveBeenCalledWith(true, ctx);
      expect(result.resolvedPath).toBe('protocolSection.statusModule');
    });

    it('leaves a bare overview call untouched', async () => {
      mockService.getMetadata.mockResolvedValue(sampleTree);
      const ctx = createMockContext({ errors: getFieldDefinitions.errors });
      const result = await getFieldDefinitions.handler(
        getFieldDefinitions.input!.parse({ mode: 'overview' }),
        ctx,
      );
      expect(result.totalFields).toBe(5);
    });

    it('still reports a non-blank unresolvable drill path as path_not_found', async () => {
      mockService.getMetadata.mockResolvedValue(sampleTree);
      const data = await failure({ mode: 'drill', path: 'nonexistent.path' });
      expect(data.reason).toBe('path_not_found');
      expect(hintOf(data)).toContain('mode="overview"');
    });

    it('still reports an omitted required argument with its own message, not blank_value', async () => {
      const ctx = createMockContext({ errors: getFieldDefinitions.errors });
      await expect(
        getFieldDefinitions.handler(getFieldDefinitions.input!.parse({ mode: 'search' }), ctx),
      ).rejects.toThrow(/mode="search" requires `query`/);
      await expect(
        getFieldDefinitions.handler(getFieldDefinitions.input!.parse({ mode: 'drill' }), ctx),
      ).rejects.toThrow(/mode="drill" requires `path`/);
    });

    // The omitted case used to throw a bare validationError with no `data`, so a
    // client switching on `reason` saw nothing and content[]-only clients got no
    // Recovery line — the one input rejection on this tool outside the typed
    // contract, and the likeliest caller mistake of the three (#132).
    it.each([
      ['search', 'query'],
      ['drill', 'path'],
    ])(
      'types an omitted required argument under mode="%s" as mode_requires',
      async (mode, param) => {
        const data = await failure({ mode });
        expect(data.reason).toBe('mode_requires');
        expect(data.param).toBe(param);
        expect(data.mode).toBe(mode);
        expect(hintOf(data)).toContain(`\`${param}\``);
        expect(hintOf(data)).toContain('mode="overview"');
      },
    );
  });

  describe('format', () => {
    it('renders overview with children and arrows', () => {
      const blocks = getFieldDefinitions.format!({
        fields: [
          {
            name: 'protocolSection',
            children: [
              { name: 'identificationModule', piece: 'IdentificationModule', hasChildren: true },
              { name: 'statusModule', piece: 'StatusModule', type: 'OBJECT', isEnum: false },
            ],
          },
        ],
        totalFields: 3,
      });
      const text = (blocks[0] as { text: string }).text;
      expect(text).toContain('protocolSection');
      expect(text).toContain('identificationModule [IdentificationModule]');
      expect(text).toContain('→'); // arrow for hasChildren
    });

    it('renders path result with field details', () => {
      const blocks = getFieldDefinitions.format!({
        fields: [
          { name: 'nctId', piece: 'NCTId', sourceType: 'STRING' },
          { name: 'overallStatus', piece: 'OverallStatus', sourceType: 'STRING', isEnum: true },
        ],
        totalFields: 2,
        resolvedPath: 'protocolSection.identificationModule',
      });
      const text = (blocks[0] as { text: string }).text;
      expect(text).toContain('protocolSection.identificationModule');
      expect(text).toContain('2 fields');
      expect(text).toContain('nctId [NCTId]');
      expect(text).toContain('ENUM');
    });

    it.each([
      [
        'an overview',
        {
          fields: [{ name: 'protocolSection', children: [{ name: 'a' }, { name: 'b' }] }],
          totalFields: 3,
        },
        '3 fields:',
      ],
      [
        'a one-field search',
        { fields: [{ name: 'enrollmentInfo', piece: 'EnrollmentCount' }], totalFields: 1 },
        '1 field:',
      ],
      [
        'a two-field drill',
        {
          fields: [{ name: 'nctId' }, { name: 'briefTitle' }],
          totalFields: 2,
          resolvedPath: 'protocolSection.identificationModule',
        },
        '**protocolSection.identificationModule** (2 fields):',
      ],
      [
        'a one-field drill',
        { fields: [{ name: 'hasResults' }], totalFields: 1, resolvedPath: 'hasResults' },
        '**hasResults** (1 field):',
      ],
    ])(
      'states the totalFields of %s in content[], as structuredContent carries it',
      (_label, result, header) => {
        const text = (getFieldDefinitions.format!(result)[0] as { text: string }).text;
        expect(text.split('\n')[0]).toBe(header);
      },
    );

    // The handler builds each overview child from the keys format() reads, so
    // its rendering gains no line from the remainder pass.
    it('renders a handler-built overview line for line as before', async () => {
      mockService.getMetadata.mockResolvedValue(sampleTree);
      const ctx = createMockContext({ errors: getFieldDefinitions.errors });
      const result = await getFieldDefinitions.handler(
        getFieldDefinitions.input!.parse({ mode: 'overview' }),
        ctx,
      );

      expect((getFieldDefinitions.format!(result)[0] as { text: string }).text).toBe(
        [
          '5 fields:\n',
          'protocolSection — protocolSection',
          '  children (2):',
          '    identificationModule [IdentificationModule] (OBJECT) →',
          '    statusModule [StatusModule] (OBJECT) →',
          'resultsSection — resultsSection',
          '  children (1):',
          '    outcomeMeasuresModule [OutcomeMeasuresModule] (OBJECT)',
        ].join('\n'),
      );
    });

    it('renders an overview child key no line reads beneath its child', () => {
      const text = (
        getFieldDefinitions.format!({
          fields: [
            {
              name: 'protocolSection',
              children: [
                {
                  name: 'statusModule',
                  piece: 'StatusModule',
                  futureKey: 'Future child value XQ7',
                },
                { name: 'designModule', futureNote: null },
              ],
            },
          ],
          totalFields: 3,
        })[0] as { text: string }
      ).text;

      expect(text.split('\n').slice(2)).toEqual([
        'protocolSection',
        '  children (2):',
        '    statusModule [StatusModule]',
        '      Future Key: Future child value XQ7',
        '    designModule',
      ]);
    });

    it('renders empty result', () => {
      const blocks = getFieldDefinitions.format!({ fields: [], totalFields: 0 });
      expect((blocks[0] as { text: string }).text).toContain('No fields found');
    });

    it('renders search results with field piece names', () => {
      const blocks = getFieldDefinitions.format!({
        fields: [
          {
            name: 'enrollmentInfo',
            piece: 'EnrollmentCount',
            path: 'protocolSection.designModule.enrollmentInfo.count',
            type: 'INTEGER',
          },
        ],
        totalFields: 1,
      });
      const text = (blocks[0] as { text: string }).text;
      expect(text).toContain('EnrollmentCount');
      expect(text).toContain('enrollmentInfo');
    });
  });
});
