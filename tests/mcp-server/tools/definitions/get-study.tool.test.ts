/**
 * @fileoverview Tests for clinicaltrials_get_study_record tool.
 * @module tests/mcp-server/tools/definitions/get-study.tool
 */

import { z } from '@cyanheads/mcp-ts-core';
import { createMockContext, runToolContract } from '@cyanheads/mcp-ts-core/testing';
import { beforeEach, describe, expect, it, vi } from 'vitest';

const { mockGetService } = vi.hoisted(() => ({
  mockGetService: vi.fn(),
}));

vi.mock('@/services/clinical-trials/clinical-trials-service.js', () => ({
  getClinicalTrialsService: mockGetService,
}));

import { getStudy } from '@/mcp-server/tools/definitions/get-study.tool.js';
import { readMarkdown } from '../../../helpers/commonmark.js';
import {
  loadStudyFixture,
  missingBooleanLeaves,
  missingLeaves,
} from '../../../helpers/format-parity.js';
import { completeRecord, MARKDOWN_LOOKALIKES, misreadLines } from '../../../helpers/plain-text.js';

type StudyOutput = Parameters<NonNullable<typeof getStudy.format>>[0];

/** The rendered `content[]` text of a record payload. */
const renderStudy = (output: StudyOutput) => (getStudy.format!(output)[0] as { text: string }).text;

describe('getStudy', () => {
  const mockService = { getStudy: vi.fn() };

  beforeEach(() => {
    vi.clearAllMocks();
    mockGetService.mockReturnValue(mockService as never);
  });

  describe('input validation', () => {
    it('accepts valid NCT ID', () => {
      expect(() => getStudy.input!.parse({ nctId: 'NCT12345678' })).not.toThrow();
    });

    it('rejects invalid NCT ID format', () => {
      expect(() => getStudy.input!.parse({ nctId: 'INVALID' })).toThrow();
      expect(() => getStudy.input!.parse({ nctId: 'NCT1234' })).toThrow();
      expect(() => getStudy.input!.parse({ nctId: 'ABC123' })).toThrow(/NCTxxxxxxxx/);
    });

    it('canonicalizes a case or whitespace variant of the NCT ID (#140)', () => {
      expect(getStudy.input!.parse({ nctId: 'nct12345678' }).nctId).toBe('NCT12345678');
      expect(getStudy.input!.parse({ nctId: ' Nct12345678\n' }).nctId).toBe('NCT12345678');
    });

    it('looks up the canonical ID when the caller sends a lowercase one (#140)', async () => {
      const study = {
        protocolSection: { identificationModule: { nctId: 'NCT03722472', briefTitle: 'Test' } },
      };
      mockService.getStudy.mockResolvedValue(study);
      const ctx = createMockContext({ errors: getStudy.errors });
      const result = await getStudy.handler(getStudy.input!.parse({ nctId: 'nct03722472' }), ctx);
      expect(mockService.getStudy).toHaveBeenCalledWith('NCT03722472', ctx);
      expect(result.study).toStrictEqual(study);
    });

    it('rejects missing nctId', () => {
      expect(() => getStudy.input!.parse({})).toThrow();
    });

    // Output-only ceilings: the record bounds them, so a larger value means "no limit" (#153).
    it('accepts list limits and a radius past any former ceiling (#153)', () => {
      const input = getStudy.input!.parse({
        nctId: 'NCT12345678',
        locationLimit: 100_000,
        outcomeLimit: 5000,
        referenceLimit: 5000,
        nearLocation: { lat: 47.6, lon: -122.3, radiusMi: 25_000 },
      });
      expect(input).toMatchObject({
        locationLimit: 100_000,
        outcomeLimit: 5000,
        referenceLimit: 5000,
        nearLocation: { radiusMi: 25_000 },
      });
    });

    it.each([
      { locationLimit: -1 },
      { outcomeLimit: -1 },
      { referenceLimit: -1 },
      { locationLimit: 1.5 },
      { outcomeLimit: 1.5 },
      { referenceLimit: 1.5 },
      { nearLocation: { lat: 47.6, lon: -122.3, radiusMi: 0.5 } },
    ])('keeps the minimum: rejects %j', (bad) => {
      expect(() => getStudy.input!.parse({ nctId: 'NCT12345678', ...bad })).toThrow();
    });

    it('accepts 0 on each list limit, meaning leave that list out (#188)', () => {
      const input = getStudy.input!.parse({
        nctId: 'NCT12345678',
        locationLimit: 0,
        outcomeLimit: 0,
        referenceLimit: 0,
      });
      expect(input).toMatchObject({ locationLimit: 0, outcomeLimit: 0, referenceLimit: 0 });
    });

    it('advertises no maximum on the output-only limits (#153)', () => {
      type Bounds = { maximum?: number; minimum?: number };
      const props = (
        z.toJSONSchema(getStudy.input!) as unknown as {
          properties: Record<string, Bounds & { properties?: Record<string, Bounds> }>;
        }
      ).properties;
      // `.int()` alone serializes Zod's safe-integer bound; nothing tighter.
      // The floor is 0, which leaves that list out (#188).
      for (const key of ['locationLimit', 'outcomeLimit', 'referenceLimit']) {
        expect(props[key]?.maximum ?? Number.MAX_SAFE_INTEGER).toBe(Number.MAX_SAFE_INTEGER);
        expect(props[key]?.minimum).toBe(0);
      }
      expect(props.nearLocation?.properties?.radiusMi).not.toHaveProperty('maximum');
      expect(props.nearLocation?.properties?.radiusMi?.minimum).toBe(1);
    });
  });

  describe('handler', () => {
    it('returns study for valid nctId', async () => {
      const study = {
        protocolSection: { identificationModule: { nctId: 'NCT12345678', briefTitle: 'Test' } },
      };
      mockService.getStudy.mockResolvedValue(study);

      const ctx = createMockContext({ errors: getStudy.errors });
      const result = await getStudy.handler(getStudy.input!.parse({ nctId: 'NCT12345678' }), ctx);

      expect(result.study).toStrictEqual(study);
      expect(mockService.getStudy).toHaveBeenCalledWith('NCT12345678', ctx);
    });

    it('propagates service errors', async () => {
      mockService.getStudy.mockRejectedValue(new Error('Not found'));
      const ctx = createMockContext({ errors: getStudy.errors });
      await expect(
        getStudy.handler(getStudy.input!.parse({ nctId: 'NCT12345678' }), ctx),
      ).rejects.toThrow('Not found');
    });

    it('omits the heavy resultsSection and returns compact resultsSummary counts (#63)', async () => {
      const study = {
        hasResults: true,
        protocolSection: {
          identificationModule: { nctId: 'NCT02130466', briefTitle: 'Results Study' },
        },
        resultsSection: {
          outcomeMeasuresModule: { outcomeMeasures: [{ title: 'A' }, { title: 'B' }] },
          adverseEventsModule: {
            seriousEvents: Array.from({ length: 87 }, (_, i) => ({ term: `S${i}` })),
            otherEvents: Array.from({ length: 328 }, (_, i) => ({ term: `O${i}` })),
          },
          participantFlowModule: { periods: [{ title: 'Overall' }] },
          baselineCharacteristicsModule: { measures: [{ title: 'Age' }] },
        },
      };
      mockService.getStudy.mockResolvedValue(study);

      const ctx = createMockContext({ errors: getStudy.errors });
      const result = await getStudy.handler(getStudy.input!.parse({ nctId: 'NCT02130466' }), ctx);

      // The full resultsSection must not ride along in structuredContent.
      expect((result.study as { resultsSection?: unknown }).resultsSection).toBeUndefined();
      expect(result.resultsSummary).toEqual({
        outcomeMeasures: 2,
        seriousAdverseEvents: 87,
        otherAdverseEvents: 328,
        participantFlowPeriods: 1,
        baselineMeasures: 1,
      });
    });

    it('omits resultsSummary when the study has no posted results (#63)', async () => {
      mockService.getStudy.mockResolvedValue({
        hasResults: false,
        protocolSection: {
          identificationModule: { nctId: 'NCT12345678', briefTitle: 'No Results' },
        },
      });

      const ctx = createMockContext({ errors: getStudy.errors });
      const result = await getStudy.handler(getStudy.input!.parse({ nctId: 'NCT12345678' }), ctx);
      expect(result.resultsSummary).toBeUndefined();
    });
  });

  describe('filter parity — structuredContent and format() carry the same data (#46)', () => {
    const buildStudy = (overrides: Record<string, unknown> = {}) => ({
      protocolSection: {
        identificationModule: { nctId: 'NCT12345678', briefTitle: 'X' },
        ...overrides,
      },
    });

    const getStructuredLocations = (result: { study: Record<string, unknown> }) => {
      const ps = (
        result.study as {
          protocolSection?: { contactsLocationsModule?: { locations?: unknown[] } };
        }
      ).protocolSection;
      return ps?.contactsLocationsModule?.locations ?? [];
    };

    const getStructuredSecondary = (result: { study: Record<string, unknown> }) => {
      const ps = (
        result.study as { protocolSection?: { outcomesModule?: { secondaryOutcomes?: unknown[] } } }
      ).protocolSection;
      return ps?.outcomesModule?.secondaryOutcomes ?? [];
    };

    it('locationLimit caps locations in both surfaces and records the upstream total', async () => {
      const locations = Array.from({ length: 30 }, (_, i) => ({
        facility: `Hospital ${i}`,
        country: 'US',
      }));
      mockService.getStudy.mockResolvedValue(
        buildStudy({ contactsLocationsModule: { locations } }),
      );

      const ctx = createMockContext({ errors: getStudy.errors });
      const result = await getStudy.handler(
        getStudy.input!.parse({ nctId: 'NCT12345678', locationLimit: 5 }),
        ctx,
      );

      expect(getStructuredLocations(result)).toHaveLength(5);
      expect(result.filtersApplied.totalLocations).toBe(30);
      expect(result.filtersApplied.locationLimit).toBe(5);

      const text = (getStudy.format!(result)[0] as { text: string }).text;
      expect(text).toContain('## Locations (5 of 30 total)');
      for (let i = 0; i < 5; i++) expect(text).toContain(`Hospital ${i}`);
      expect(text).not.toContain('Hospital 5,');
      expect(text).not.toContain('Hospital 29');
    });

    it('locationLimit omitted (default) leaves the full list intact in both surfaces', async () => {
      const locations = Array.from({ length: 30 }, (_, i) => ({
        facility: `Hospital ${i}`,
        country: 'US',
      }));
      mockService.getStudy.mockResolvedValue(
        buildStudy({ contactsLocationsModule: { locations } }),
      );

      const ctx = createMockContext({ errors: getStudy.errors });
      const result = await getStudy.handler(getStudy.input!.parse({ nctId: 'NCT12345678' }), ctx);

      expect(getStructuredLocations(result)).toHaveLength(30);

      const text = (getStudy.format!(result)[0] as { text: string }).text;
      expect(text).toContain('## Locations (30 total)');
      for (let i = 0; i < 30; i++) expect(text).toContain(`Hospital ${i}`);
    });

    it('outcomeLimit caps secondary and other outcomes in both surfaces', async () => {
      const secondaryOutcomes = Array.from({ length: 20 }, (_, i) => ({
        measure: `Secondary ${i}`,
      }));
      const otherOutcomes = Array.from({ length: 8 }, (_, i) => ({
        measure: `Other ${i}`,
      }));
      mockService.getStudy.mockResolvedValue(
        buildStudy({ outcomesModule: { secondaryOutcomes, otherOutcomes } }),
      );

      const ctx = createMockContext({ errors: getStudy.errors });
      const result = await getStudy.handler(
        getStudy.input!.parse({ nctId: 'NCT12345678', outcomeLimit: 3 }),
        ctx,
      );

      expect(getStructuredSecondary(result)).toHaveLength(3);
      expect(result.filtersApplied.totalSecondaryOutcomes).toBe(20);
      expect(result.filtersApplied.totalOtherOutcomes).toBe(8);

      const text = (getStudy.format!(result)[0] as { text: string }).text;
      expect(text).toContain('## Secondary Outcomes (3 of 20)');
      expect(text).toContain('## Other Outcomes (3 of 8)');
      expect(text).toContain('Secondary 2');
      expect(text).not.toContain('Secondary 3');
    });

    it('nearLocation filters by radius, sorts by distance, and annotates distanceMi in both surfaces', async () => {
      mockService.getStudy.mockResolvedValue(
        buildStudy({
          contactsLocationsModule: {
            locations: [
              {
                facility: 'Boston General',
                country: 'US',
                geoPoint: { lat: 42.3601, lon: -71.0589 },
              },
              {
                facility: 'Portland Clinic',
                country: 'US',
                geoPoint: { lat: 45.5152, lon: -122.6784 },
              },
              {
                facility: 'Seattle Med',
                country: 'US',
                geoPoint: { lat: 47.6062, lon: -122.3321 },
              },
            ],
          },
        }),
      );

      const ctx = createMockContext({ errors: getStudy.errors });
      const result = await getStudy.handler(
        getStudy.input!.parse({
          nctId: 'NCT12345678',
          nearLocation: { lat: 47.6062, lon: -122.3321, radiusMi: 250 },
        }),
        ctx,
      );

      const locs = getStructuredLocations(result) as Array<{
        facility: string;
        distanceMi?: number;
      }>;
      expect(locs.map((l) => l.facility)).toEqual(['Seattle Med', 'Portland Clinic']);
      expect(locs[0]?.distanceMi).toBeCloseTo(0, 0);
      expect(locs[1]?.distanceMi).toBeGreaterThan(100);
      expect(result.filtersApplied.totalLocations).toBe(3);

      const text = (getStudy.format!(result)[0] as { text: string }).text;
      expect(text).toContain('within 250 mi');
      expect(text).toContain('of 3 total');
      expect(text).toContain('Seattle Med');
      expect(text).toContain('Portland Clinic');
      expect(text).not.toContain('Boston General');
      expect(text.indexOf('Seattle Med')).toBeLessThan(text.indexOf('Portland Clinic'));
      expect(text).toMatch(/Seattle Med.*\(0\.0 mi\)/);
    });

    it('nearLocation drops locations without coordinates and records the count', async () => {
      mockService.getStudy.mockResolvedValue(
        buildStudy({
          contactsLocationsModule: {
            locations: [
              { facility: 'Has Coords', geoPoint: { lat: 47.6062, lon: -122.3321 } },
              { facility: 'No Coords' },
              { facility: 'Also No Coords' },
            ],
          },
        }),
      );

      const ctx = createMockContext({ errors: getStudy.errors });
      const result = await getStudy.handler(
        getStudy.input!.parse({
          nctId: 'NCT12345678',
          nearLocation: { lat: 47.6062, lon: -122.3321, radiusMi: 50 },
        }),
        ctx,
      );

      expect(getStructuredLocations(result)).toHaveLength(1);
      expect(result.filtersApplied.locationsWithoutGeo).toBe(2);

      const text = (getStudy.format!(result)[0] as { text: string }).text;
      expect(text).toContain('Has Coords');
      expect(text).toContain('2 without coordinates skipped');
      expect(text).not.toContain('No Coords,');
    });

    it('nearLocation matching zero sites renders the header with the zero count and reason (#96)', async () => {
      mockService.getStudy.mockResolvedValue(
        buildStudy({
          contactsLocationsModule: {
            locations: [{ facility: 'Saint Louis Site', geoPoint: { lat: 38.627, lon: -90.1994 } }],
          },
        }),
      );

      const ctx = createMockContext({ errors: getStudy.errors });
      const result = await getStudy.handler(
        getStudy.input!.parse({
          nctId: 'NCT12345678',
          nearLocation: { lat: -33.8688, lon: 151.2093, radiusMi: 10 },
        }),
        ctx,
      );

      expect(getStructuredLocations(result)).toHaveLength(0);
      expect(result.filtersApplied.totalLocations).toBe(1);

      const text = (getStudy.format!(result)[0] as { text: string }).text;
      expect(text).toContain('## Locations (0 within 10 mi of -33.869,151.209 of 1 total)');
      expect(text).toContain('No sites within the requested radius.');
      expect(text).toContain('omit nearLocation to see all 1 site');
    });

    it('nearLocation with every site lacking coordinates names the coordinate gap as the reason (#96)', async () => {
      mockService.getStudy.mockResolvedValue(
        buildStudy({
          contactsLocationsModule: {
            locations: [{ facility: 'No Coords A' }, { facility: 'No Coords B' }],
          },
        }),
      );

      const ctx = createMockContext({ errors: getStudy.errors });
      const result = await getStudy.handler(
        getStudy.input!.parse({
          nctId: 'NCT12345678',
          nearLocation: { lat: 47.6062, lon: -122.3321, radiusMi: 50 },
        }),
        ctx,
      );

      expect(getStructuredLocations(result)).toHaveLength(0);
      expect(result.filtersApplied.locationsWithoutGeo).toBe(2);
      expect(result.filtersApplied.totalLocations).toBe(2);

      const text = (getStudy.format!(result)[0] as { text: string }).text;
      expect(text).toContain('## Locations (0 within 50 mi of 47.606,-122.332 of 2 total');
      expect(text).toContain('2 without coordinates skipped)');
      expect(text).toContain('all 2 published sites lack coordinates');
      // The far-away wording would be the wrong diagnosis here.
      expect(text).not.toContain('No sites within the requested radius.');
    });

    it('nearLocation combined with locationLimit matching zero sites still renders the header (#96)', async () => {
      mockService.getStudy.mockResolvedValue(
        buildStudy({
          contactsLocationsModule: {
            locations: [
              { facility: 'Far A', geoPoint: { lat: 42.3601, lon: -71.0589 } },
              { facility: 'Far B', geoPoint: { lat: 45.5152, lon: -122.6784 } },
            ],
          },
        }),
      );

      const ctx = createMockContext({ errors: getStudy.errors });
      const result = await getStudy.handler(
        getStudy.input!.parse({
          nctId: 'NCT12345678',
          nearLocation: { lat: -33.8688, lon: 151.2093, radiusMi: 25 },
          locationLimit: 3,
        }),
        ctx,
      );

      expect(getStructuredLocations(result)).toHaveLength(0);

      const text = (getStudy.format!(result)[0] as { text: string }).text;
      expect(text).toContain('## Locations (0 within 25 mi of -33.869,151.209 of 2 total)');
      expect(text).toContain('omit nearLocation to see all 2 sites');
    });

    it('a study that publishes no sites renders no Locations section even with nearLocation (#96)', async () => {
      mockService.getStudy.mockResolvedValue(buildStudy({ contactsLocationsModule: {} }));

      const ctx = createMockContext({ errors: getStudy.errors });
      const result = await getStudy.handler(
        getStudy.input!.parse({
          nctId: 'NCT12345678',
          nearLocation: { lat: 47.6062, lon: -122.3321, radiusMi: 50 },
        }),
        ctx,
      );

      // No upstream sites means no filter ran, so nothing is echoed and the
      // section stays silent — "no sites published" is not "none nearby" (#96).
      expect(result.filtersApplied).toEqual({});

      const text = (getStudy.format!(result)[0] as { text: string }).text;
      expect(text).not.toContain('## Locations');
    });

    it('referenceLimit caps references in both surfaces and records the upstream total (#73)', async () => {
      const references = Array.from({ length: 19 }, (_, i) => ({
        pmid: `${20000 + i}`,
        citation: `Reference ${i}.`,
      }));
      mockService.getStudy.mockResolvedValue(buildStudy({ referencesModule: { references } }));

      const ctx = createMockContext({ errors: getStudy.errors });
      const result = await getStudy.handler(
        getStudy.input!.parse({ nctId: 'NCT12345678', referenceLimit: 5 }),
        ctx,
      );

      const ps = (
        result.study as {
          protocolSection?: { referencesModule?: { references?: unknown[] } };
        }
      ).protocolSection;
      expect(ps?.referencesModule?.references).toHaveLength(5);
      expect(result.filtersApplied.totalReferences).toBe(19);
      expect(result.filtersApplied.referenceLimit).toBe(5);

      const text = (getStudy.format!(result)[0] as { text: string }).text;
      expect(text).toContain('## References (5 of 19)');
      for (let i = 0; i < 5; i++) expect(text).toContain(`Reference ${i}.`);
      expect(text).not.toContain('Reference 5.');
      expect(text).not.toContain('Reference 18.');
      expect(text).toContain('referenceLimit=5');
      expect(text).toContain('totalReferences=19');
    });

    it('referenceLimit omitted (default) leaves the full reference list intact in both surfaces', async () => {
      const references = Array.from({ length: 19 }, (_, i) => ({
        pmid: `${20000 + i}`,
        citation: `Reference ${i}.`,
      }));
      mockService.getStudy.mockResolvedValue(buildStudy({ referencesModule: { references } }));

      const ctx = createMockContext({ errors: getStudy.errors });
      const result = await getStudy.handler(getStudy.input!.parse({ nctId: 'NCT12345678' }), ctx);

      const ps = (
        result.study as {
          protocolSection?: { referencesModule?: { references?: unknown[] } };
        }
      ).protocolSection;
      expect(ps?.referencesModule?.references).toHaveLength(19);
      expect(result.filtersApplied.totalReferences).toBeUndefined();

      const text = (getStudy.format!(result)[0] as { text: string }).text;
      expect(text).toContain('## References');
      expect(text).not.toContain('## References (');
      for (let i = 0; i < 19; i++) expect(text).toContain(`Reference ${i}.`);
    });

    it('referenceLimit preserves seeAlsoLinks uncapped (#73)', async () => {
      mockService.getStudy.mockResolvedValue(
        buildStudy({
          referencesModule: {
            references: Array.from({ length: 4 }, (_, i) => ({ citation: `Reference ${i}.` })),
            seeAlsoLinks: Array.from({ length: 3 }, (_, i) => ({
              label: `Link ${i}`,
              url: `https://example.org/${i}`,
            })),
          },
        }),
      );

      const ctx = createMockContext({ errors: getStudy.errors });
      const result = await getStudy.handler(
        getStudy.input!.parse({ nctId: 'NCT12345678', referenceLimit: 2 }),
        ctx,
      );

      const ps = (
        result.study as {
          protocolSection?: {
            referencesModule?: { references?: unknown[]; seeAlsoLinks?: unknown[] };
          };
        }
      ).protocolSection;
      expect(ps?.referencesModule?.references).toHaveLength(2);
      expect(ps?.referencesModule?.seeAlsoLinks).toHaveLength(3);

      const text = (getStudy.format!(result)[0] as { text: string }).text;
      for (let i = 0; i < 3; i++) expect(text).toContain(`Link ${i}`);
    });

    it('omits filtersApplied caps when a limit does not trim anything (#80)', async () => {
      // 1 location, 2 secondary outcomes, 1 reference — every cap exceeds the data.
      mockService.getStudy.mockResolvedValue(
        buildStudy({
          contactsLocationsModule: { locations: [{ facility: 'Only Site', country: 'US' }] },
          outcomesModule: { secondaryOutcomes: [{ measure: 'S0' }, { measure: 'S1' }] },
          referencesModule: { references: [{ citation: 'Ref 0.' }] },
        }),
      );

      const ctx = createMockContext({ errors: getStudy.errors });
      const result = await getStudy.handler(
        getStudy.input!.parse({
          nctId: 'NCT12345678',
          locationLimit: 2,
          outcomeLimit: 5,
          referenceLimit: 5,
        }),
        ctx,
      );

      // Nothing was trimmed → no caps or totals are reported.
      expect(result.filtersApplied).toEqual({});
      // Full data is still returned intact.
      expect(getStructuredLocations(result)).toHaveLength(1);

      const text = (getStudy.format!(result)[0] as { text: string }).text;
      expect(text).not.toContain('Filters applied:');
    });

    it('limits past a long list return it whole, reported as untrimmed on both surfaces (#153)', async () => {
      mockService.getStudy.mockResolvedValue(
        buildStudy({
          contactsLocationsModule: {
            locations: Array.from({ length: 600 }, (_, i) => ({ facility: `Site ${i}` })),
          },
          outcomesModule: {
            secondaryOutcomes: Array.from({ length: 150 }, (_, i) => ({ measure: `S${i}` })),
          },
          referencesModule: {
            references: Array.from({ length: 150 }, (_, i) => ({ citation: `Ref ${i}.` })),
          },
        }),
      );

      const result = await runToolContract(getStudy, {
        nctId: 'NCT12345678',
        locationLimit: 10_000,
        outcomeLimit: 10_000,
        referenceLimit: 10_000,
      });

      expect(result.isError).toBeFalsy();
      const sc = result.structuredContent as {
        filtersApplied: Record<string, unknown>;
        study: { protocolSection: Record<string, Record<string, unknown[]>> };
      };
      expect(sc.filtersApplied).toEqual({});
      expect(sc.study.protocolSection.contactsLocationsModule?.locations).toHaveLength(600);
      expect(sc.study.protocolSection.outcomesModule?.secondaryOutcomes).toHaveLength(150);
      expect(sc.study.protocolSection.referencesModule?.references).toHaveLength(150);
      const text = (result.content as { text: string }[]).map((b) => b.text).join('\n');
      expect(text).toContain('## Locations (600 total)');
      expect(text).toContain('Site 599');
      expect(text).toContain('S149');
      expect(text).toContain('Ref 149.');
      expect(text).not.toContain('Filters applied:');
    });

    it('a radius past the farthest site returns what any covering radius returns (#153)', async () => {
      // Every site sits within ~250 mi of Seattle, so 300 mi already covers them all.
      const sites = [
        { facility: 'Seattle Med', geoPoint: { lat: 47.6062, lon: -122.3321 } },
        { facility: 'Portland Clinic', geoPoint: { lat: 45.5152, lon: -122.6784 } },
        { facility: 'Spokane Center', geoPoint: { lat: 47.6588, lon: -117.426 } },
        { facility: 'No Coords' },
      ];
      mockService.getStudy.mockResolvedValue(
        buildStudy({ contactsLocationsModule: { locations: sites } }),
      );
      const center = { lat: 47.6062, lon: -122.3321 };
      const run = (radiusMi: number) =>
        runToolContract(getStudy, { nctId: 'NCT12345678', nearLocation: { ...center, radiusMi } });

      const covering = await run(300);
      const huge = await run(1_000_000);

      const strip = (r: Awaited<ReturnType<typeof run>>) => {
        const sc = structuredClone(r.structuredContent) as {
          filtersApplied: { nearLocation?: { radiusMi?: number } };
        };
        delete sc.filtersApplied.nearLocation?.radiusMi;
        return sc;
      };
      expect(huge.isError).toBeFalsy();
      expect(strip(huge)).toEqual(strip(covering));
      const locs = (
        huge.structuredContent as {
          study: {
            protocolSection: { contactsLocationsModule: { locations: { facility: string }[] } };
          };
        }
      ).study.protocolSection.contactsLocationsModule.locations;
      expect(locs.map((l) => l.facility)).toEqual([
        'Seattle Med',
        'Portland Clinic',
        'Spokane Center',
      ]);
    });

    it('reports outcomeLimit only for the list it actually trims (#80)', async () => {
      // secondary (8) is trimmed by limit 3; other (2 ≤ 3) is not.
      mockService.getStudy.mockResolvedValue(
        buildStudy({
          outcomesModule: {
            secondaryOutcomes: Array.from({ length: 8 }, (_, i) => ({ measure: `S${i}` })),
            otherOutcomes: [{ measure: 'O0' }, { measure: 'O1' }],
          },
        }),
      );

      const ctx = createMockContext({ errors: getStudy.errors });
      const result = await getStudy.handler(
        getStudy.input!.parse({ nctId: 'NCT12345678', outcomeLimit: 3 }),
        ctx,
      );

      expect(result.filtersApplied.totalSecondaryOutcomes).toBe(8);
      expect(result.filtersApplied.totalOtherOutcomes).toBeUndefined();
      expect(result.filtersApplied.outcomeLimit).toBe(3);
      expect(getStructuredSecondary(result)).toHaveLength(3);
    });

    it('nearLocation combined with locationLimit applies both in both surfaces', async () => {
      const here = { lat: 47.6062, lon: -122.3321 };
      mockService.getStudy.mockResolvedValue(
        buildStudy({
          contactsLocationsModule: {
            locations: Array.from({ length: 6 }, (_, i) => ({
              facility: `Site ${i}`,
              geoPoint: { lat: here.lat + i * 0.01, lon: here.lon },
            })),
          },
        }),
      );

      const ctx = createMockContext({ errors: getStudy.errors });
      const result = await getStudy.handler(
        getStudy.input!.parse({
          nctId: 'NCT12345678',
          nearLocation: { ...here, radiusMi: 100 },
          locationLimit: 3,
        }),
        ctx,
      );

      const locs = getStructuredLocations(result) as Array<{ facility: string }>;
      expect(locs).toHaveLength(3);
      expect(locs.map((l) => l.facility)).toEqual(['Site 0', 'Site 1', 'Site 2']);

      const text = (getStudy.format!(result)[0] as { text: string }).text;
      expect(text).toContain('Site 0');
      expect(text).toContain('Site 2');
      expect(text).not.toContain('Site 3');
    });

    describe('a limit of 0 leaves that list out (#188)', () => {
      type Sc = {
        filtersApplied: Record<string, unknown>;
        study: {
          protocolSection: Record<string, Record<string, unknown[] | undefined> | undefined>;
        };
      };
      const textOf = (result: Awaited<ReturnType<typeof runToolContract>>) =>
        (result.content as { text: string }[]).map((b) => b.text).join('\n');
      const seattle = { lat: 47.6062, lon: -122.3321 };

      it('locationLimit 0 returns no sites and keeps the heading, total, and limit on both surfaces', async () => {
        mockService.getStudy.mockResolvedValue(
          buildStudy({
            contactsLocationsModule: {
              locations: Array.from({ length: 175 }, (_, i) => ({ facility: `Site ${i}` })),
            },
          }),
        );

        const result = await runToolContract(getStudy, { nctId: 'NCT12345678', locationLimit: 0 });

        expect(result.isError).toBeFalsy();
        const sc = result.structuredContent as Sc;
        expect(sc.study.protocolSection.contactsLocationsModule?.locations).toEqual([]);
        expect(sc.filtersApplied).toEqual({ totalLocations: 175, locationLimit: 0 });
        const text = textOf(result);
        expect(text).toContain(
          '## Locations (0 of 175 total)\nLeft out by locationLimit=0. Omit locationLimit to see all 175 sites.',
        );
        expect(text).not.toContain('Site 0');
        expect(text).not.toContain('No sites within the requested radius');
        expect(text).toContain('*Filters applied: locationLimit=0, totalLocations=175*');
      });

      it('outcomeLimit 0 keeps every primary outcome and leaves the secondary ones out', async () => {
        mockService.getStudy.mockResolvedValue(
          buildStudy({
            outcomesModule: {
              primaryOutcomes: Array.from({ length: 64 }, (_, i) => ({ measure: `Primary ${i}` })),
              secondaryOutcomes: Array.from({ length: 31 }, (_, i) => ({
                measure: `Secondary ${i}`,
              })),
            },
          }),
        );

        const result = await runToolContract(getStudy, { nctId: 'NCT12345678', outcomeLimit: 0 });

        const sc = result.structuredContent as Sc;
        expect(sc.study.protocolSection.outcomesModule?.primaryOutcomes).toHaveLength(64);
        expect(sc.study.protocolSection.outcomesModule?.secondaryOutcomes).toEqual([]);
        expect(sc.filtersApplied).toEqual({ totalSecondaryOutcomes: 31, outcomeLimit: 0 });
        const text = textOf(result);
        expect(text).toContain('## Primary Outcomes\n- Primary 0');
        expect(text).toContain('- Primary 63');
        expect(text).toContain(
          '## Secondary Outcomes (0 of 31)\nLeft out by outcomeLimit=0. Omit outcomeLimit to see all 31.',
        );
        expect(text).not.toContain('Secondary 0');
      });

      it('outcomeLimit 0 leaves the other outcomes out too, each list with its own total', async () => {
        mockService.getStudy.mockResolvedValue(
          buildStudy({
            outcomesModule: {
              secondaryOutcomes: [{ measure: 'S0' }, { measure: 'S1' }],
              otherOutcomes: [{ measure: 'O0' }, { measure: 'O1' }, { measure: 'O2' }],
            },
          }),
        );

        const result = await runToolContract(getStudy, { nctId: 'NCT12345678', outcomeLimit: 0 });

        const sc = result.structuredContent as Sc;
        expect(sc.study.protocolSection.outcomesModule?.otherOutcomes).toEqual([]);
        expect(sc.filtersApplied).toEqual({
          totalSecondaryOutcomes: 2,
          totalOtherOutcomes: 3,
          outcomeLimit: 0,
        });
        const text = textOf(result);
        expect(text).toContain('## Secondary Outcomes (0 of 2)\nLeft out by outcomeLimit=0.');
        expect(text).toContain(
          '## Other Outcomes (0 of 3)\nLeft out by outcomeLimit=0. Omit outcomeLimit to see all 3.',
        );
        expect(text).not.toMatch(/- [SO]\d/);
      });

      it.each([
        {
          shape: 'with a seeAlsoLink',
          extra: { seeAlsoLinks: [{ label: 'Site', url: 'https://example.org/s' }] },
        },
        { shape: 'with no seeAlsoLinks or availIpds', extra: {} },
      ])(
        'referenceLimit 0 leaves the references out and keeps the heading $shape',
        async ({ extra }) => {
          mockService.getStudy.mockResolvedValue(
            buildStudy({
              referencesModule: {
                references: Array.from({ length: 15 }, (_, i) => ({ citation: `Reference ${i}.` })),
                ...extra,
              },
            }),
          );

          const result = await runToolContract(getStudy, {
            nctId: 'NCT12345678',
            referenceLimit: 0,
          });

          const sc = result.structuredContent as Sc;
          expect(sc.study.protocolSection.referencesModule?.references).toEqual([]);
          expect(sc.study.protocolSection.referencesModule?.seeAlsoLinks).toEqual(
            extra.seeAlsoLinks,
          );
          expect(sc.filtersApplied).toEqual({ totalReferences: 15, referenceLimit: 0 });
          const text = textOf(result);
          expect(text).toContain(
            '## References (0 of 15)\nLeft out by referenceLimit=0. Omit referenceLimit to see all 15.',
          );
          expect(text).not.toContain('Reference 0.');
          if (extra.seeAlsoLinks) {
            expect(text).toContain('- See also: Site — https://example.org/s');
          }
        },
      );

      it('locationLimit 0 with nearLocation names the limit, not the radius, when sites were in range', async () => {
        mockService.getStudy.mockResolvedValue(
          buildStudy({
            contactsLocationsModule: {
              locations: [
                { facility: 'Seattle Med', geoPoint: seattle },
                { facility: 'Bellevue Clinic', geoPoint: { lat: 47.6101, lon: -122.2015 } },
                { facility: 'Boston General', geoPoint: { lat: 42.3601, lon: -71.0589 } },
                { facility: 'No Coords' },
              ],
            },
          }),
        );

        const result = await runToolContract(getStudy, {
          nctId: 'NCT12345678',
          nearLocation: { ...seattle, radiusMi: 50 },
          locationLimit: 0,
        });

        const sc = result.structuredContent as Sc;
        expect(sc.study.protocolSection.contactsLocationsModule?.locations).toEqual([]);
        expect(sc.filtersApplied).toEqual({
          locationsWithoutGeo: 1,
          nearLocation: { ...seattle, radiusMi: 50 },
          locationLimit: 0,
          totalLocations: 4,
        });
        const text = textOf(result);
        // Two sites are in range; the heading must not read as "none within 50 mi".
        expect(text).toContain(
          '## Locations (0 shown by locationLimit=0 of the sites within 50 mi of 47.606,-122.332; 4 total, 1 without coordinates skipped)\nLeft out by locationLimit=0. Omit locationLimit to see the sites within the radius.',
        );
        expect(text).not.toContain('0 within 50 mi');
        expect(text).not.toContain('No sites within the requested radius');
        expect(text).not.toContain('lack coordinates');
      });

      it('a locationLimit that trims the in-range sites heads the section with the shown count, not as the in-range count', async () => {
        mockService.getStudy.mockResolvedValue(
          buildStudy({
            contactsLocationsModule: {
              locations: [
                { facility: 'Seattle Med', geoPoint: seattle },
                { facility: 'Bellevue Clinic', geoPoint: { lat: 47.6101, lon: -122.2015 } },
                { facility: 'Boston General', geoPoint: { lat: 42.3601, lon: -71.0589 } },
              ],
            },
          }),
        );

        const result = await runToolContract(getStudy, {
          nctId: 'NCT12345678',
          nearLocation: { ...seattle, radiusMi: 50 },
          locationLimit: 1,
        });

        const sc = result.structuredContent as Sc;
        expect(sc.study.protocolSection.contactsLocationsModule?.locations).toHaveLength(1);
        expect(sc.filtersApplied).toMatchObject({ locationLimit: 1, totalLocations: 3 });
        const text = textOf(result);
        expect(text).toContain(
          '## Locations (1 shown by locationLimit=1 of the sites within 50 mi of 47.606,-122.332; 3 total)',
        );
        expect(text).toContain('- Seattle Med');
      });

      it.each([
        {
          cause: 'the radius',
          locations: [{ facility: 'Boston General', geoPoint: { lat: 42.3601, lon: -71.0589 } }],
          reason: 'No sites within the requested radius.',
        },
        {
          cause: 'missing coordinates',
          locations: [{ facility: 'No Coords A' }, { facility: 'No Coords B' }],
          reason: 'lack coordinates',
        },
      ])(
        'locationLimit 0 with nearLocation keeps the reason when $cause emptied the list',
        async ({ locations, reason }) => {
          mockService.getStudy.mockResolvedValue(
            buildStudy({ contactsLocationsModule: { locations } }),
          );

          const result = await runToolContract(getStudy, {
            nctId: 'NCT12345678',
            nearLocation: { ...seattle, radiusMi: 50 },
            locationLimit: 0,
          });

          const sc = result.structuredContent as Sc;
          // Nothing was left for the limit to trim, so it is not echoed.
          expect(sc.filtersApplied).not.toHaveProperty('locationLimit');
          const text = textOf(result);
          expect(text).toContain(reason);
          expect(text).not.toContain('Left out by locationLimit');
        },
      );

      it('0 on lists the study does not carry adds nothing and renders no section', async () => {
        mockService.getStudy.mockResolvedValue(
          buildStudy({
            contactsLocationsModule: { locations: [] },
            outcomesModule: { primaryOutcomes: [{ measure: 'Only Primary' }] },
          }),
        );

        const result = await runToolContract(getStudy, {
          nctId: 'NCT12345678',
          locationLimit: 0,
          outcomeLimit: 0,
          referenceLimit: 0,
        });

        const sc = result.structuredContent as Sc;
        expect(sc.filtersApplied).toEqual({});
        const text = textOf(result);
        expect(text).toContain('## Primary Outcomes\n- Only Primary');
        for (const heading of [
          '## Locations',
          '## Secondary Outcomes',
          '## Other Outcomes',
          '## References',
        ]) {
          expect(text).not.toContain(heading);
        }
        expect(text).not.toContain('Left out by');
        expect(text).not.toContain('Filters applied:');
      });

      it('keeps channel parity with every limit at 0 (NCT06323538)', async () => {
        mockService.getStudy.mockResolvedValue(loadStudyFixture('nct06323538'));

        const result = await runToolContract(getStudy, {
          nctId: 'NCT06323538',
          locationLimit: 0,
          outcomeLimit: 0,
          referenceLimit: 0,
        });

        const text = textOf(result);
        expect(missingLeaves(result.structuredContent, text)).toEqual([]);
        expect(text).toContain('## Locations (0 of 8 total)');
        expect(text).toContain('## Secondary Outcomes (0 of 42)');
        expect(text).toContain('## Other Outcomes (0 of 5)');
      });
    });

    describe('distanceMi carries one decimal on both surfaces', () => {
      /** Miles in one degree of latitude on the sphere the distances are measured on. */
      const MI_PER_DEG_LAT = (3958.7613 * Math.PI) / 180;
      const center = { lat: 47.6062, lon: -122.3321 };
      /** A site due north of `center`, exactly `miles` away along the meridian. */
      const north = (facility: string, miles: number) => ({
        facility,
        geoPoint: { lat: center.lat + miles / MI_PER_DEG_LAT, lon: center.lon },
      });
      const nearSites = async (locations: unknown[], radiusMi: number) => {
        mockService.getStudy.mockResolvedValue(
          buildStudy({ contactsLocationsModule: { locations } }),
        );
        const result = await runToolContract(getStudy, {
          nctId: 'NCT12345678',
          nearLocation: { ...center, radiusMi },
        });
        const sites = (
          result.structuredContent as {
            study: {
              protocolSection: {
                contactsLocationsModule: { locations: { distanceMi: number; facility: string }[] };
              };
            };
          }
        ).study.protocolSection.contactsLocationsModule.locations;
        const text = (result.content as { text: string }[]).map((b) => b.text).join('\n');
        return { sites, text };
      };

      it('rounds distanceMi to one decimal, the value content[] renders', async () => {
        // 0.1° of latitude is 6.909… mi.
        const { sites, text } = await nearSites(
          [{ facility: 'North Site', geoPoint: { lat: 47.7062, lon: center.lon } }],
          50,
        );
        expect(sites.map((s) => s.distanceMi)).toEqual([6.9]);
        expect(text).toContain('- North Site (47.7062, -122.3321) (6.9 mi)');
      });

      it('decides inclusion and order on the exact distance, not the rounded one', async () => {
        // 10.06 mi rounds to 10.1, past a 10.07 mi radius, and still belongs inside it.
        const inside = await nearSites(
          [north('Just Outside', 10.09), north('Just Inside', 10.06)],
          10.07,
        );
        expect(inside.sites.map((s) => [s.facility, s.distanceMi])).toEqual([
          ['Just Inside', 10.1],
        ]);
        expect(inside.text).toContain('Just Inside');
        expect(inside.text).not.toContain('Just Outside');

        // 10.04 mi rounds to 10.0 and still lies outside a 10 mi radius.
        const outside = await nearSites([north('Past The Edge', 10.04), north('Near', 3)], 10);
        expect(outside.sites.map((s) => s.facility)).toEqual(['Near']);

        // Both round to 3.0; the nearer one still leads.
        const tie = await nearSites([north('Farther', 3.04), north('Nearer', 3.01)], 50);
        expect(tie.sites.map((s) => [s.facility, s.distanceMi])).toEqual([
          ['Nearer', 3],
          ['Farther', 3],
        ]);
      });

      it('keeps channel parity with nearLocation (NCT06323538)', async () => {
        mockService.getStudy.mockResolvedValue(loadStudyFixture('nct06323538'));

        // Berlin: the fixture's German and Austrian sites fall at a range of distances.
        const result = await runToolContract(getStudy, {
          nctId: 'NCT06323538',
          nearLocation: { lat: 52.52, lon: 13.405, radiusMi: 400 },
        });

        const sc = result.structuredContent as {
          study: { protocolSection: { contactsLocationsModule: { locations: unknown[] } } };
        };
        expect(sc.study.protocolSection.contactsLocationsModule.locations.length).toBeGreaterThan(
          1,
        );
        const text = (result.content as { text: string }[]).map((b) => b.text).join('\n');
        expect(missingLeaves(result.structuredContent, text)).toEqual([]);
      });

      // The within-radius pass is shared with clinicaltrials_find_eligible's
      // location.near (#205); this record must read the same through it.
      it('keeps the nearLocation output whole: order, rounding, skipped sites, and the cap', async () => {
        const locations = [
          north('Five Oh Four', 5.04),
          { facility: 'No Coords One' },
          north('Five Oh One', 5.01),
          north('Twenty', 20),
          north('Just Past Ten', 10.04),
          { facility: 'No Coords Two' },
          north('Center', 0),
        ];
        mockService.getStudy.mockResolvedValue(
          buildStudy({ contactsLocationsModule: { locations } }),
        );
        const read = async (extra: Record<string, unknown>) => {
          const result = await runToolContract(getStudy, {
            nctId: 'NCT12345678',
            nearLocation: { ...center, radiusMi: 10 },
            ...extra,
          });
          const sc = result.structuredContent as {
            filtersApplied: Record<string, unknown>;
            study: {
              protocolSection: {
                contactsLocationsModule: { locations: { distanceMi: number; facility: string }[] };
              };
            };
          };
          return {
            filtersApplied: sc.filtersApplied,
            sites: sc.study.protocolSection.contactsLocationsModule.locations.map((s) => [
              s.facility,
              s.distanceMi,
            ]),
            text: (result.content as { text: string }[]).map((b) => b.text).join('\n'),
          };
        };

        const all = await read({});
        expect(all.sites).toEqual([
          ['Center', 0],
          ['Five Oh One', 5],
          ['Five Oh Four', 5],
        ]);
        expect(all.filtersApplied).toEqual({
          locationsWithoutGeo: 2,
          nearLocation: { ...center, radiusMi: 10 },
          totalLocations: 7,
        });
        expect(all.text).toContain(
          '## Locations (3 within 10 mi of 47.606,-122.332 of 7 total, 2 without coordinates skipped)',
        );

        const capped = await read({ locationLimit: 2 });
        expect(capped.sites).toEqual([
          ['Center', 0],
          ['Five Oh One', 5],
        ]);
        expect(capped.filtersApplied).toEqual({
          locationLimit: 2,
          locationsWithoutGeo: 2,
          nearLocation: { ...center, radiusMi: 10 },
          totalLocations: 7,
        });
        expect(capped.text).toContain(
          '## Locations (2 shown by locationLimit=2 of the sites within 10 mi of 47.606,-122.332; 7 total, 2 without coordinates skipped)',
        );
        for (const { text } of [all, capped]) {
          expect(text).not.toContain('Twenty');
          expect(text).not.toContain('Just Past Ten');
          expect(text).not.toContain('No Coords');
        }
      });
    });
  });

  describe('format', () => {
    it('renders study header with NCT ID and title', () => {
      const blocks = getStudy.format!({
        filtersApplied: {},
        study: {
          protocolSection: {
            identificationModule: { nctId: 'NCT12345678', briefTitle: 'My Study' },
          },
        },
      });
      expect((blocks[0] as { text: string }).text).toContain('# Study NCT12345678: My Study');
    });

    it('falls back to officialTitle when briefTitle missing', () => {
      const blocks = getStudy.format!({
        filtersApplied: {},
        study: {
          protocolSection: {
            identificationModule: { nctId: 'NCT12345678', officialTitle: 'Official Title' },
          },
        },
      });
      expect((blocks[0] as { text: string }).text).toContain('# Study NCT12345678: Official Title');
    });

    it('shows Untitled when no title', () => {
      const blocks = getStudy.format!({
        filtersApplied: {},
        study: {
          protocolSection: { identificationModule: { nctId: 'NCT12345678' } },
        },
      });
      expect((blocks[0] as { text: string }).text).toContain('# Study NCT12345678: Untitled');
    });

    it('shows Unknown when no nctId', () => {
      const blocks = getStudy.format!({ study: {}, filtersApplied: {} });
      expect((blocks[0] as { text: string }).text).toContain('# Study Unknown: Untitled');
    });

    it('renders acronym', () => {
      const blocks = getStudy.format!({
        filtersApplied: {},
        study: {
          protocolSection: {
            identificationModule: { nctId: 'NCT12345678', briefTitle: 'X', acronym: 'ACME' },
          },
        },
      });
      expect((blocks[0] as { text: string }).text).toContain('**Acronym:** ACME');
    });

    it('renders status with design info', () => {
      const blocks = getStudy.format!({
        filtersApplied: {},
        study: {
          protocolSection: {
            identificationModule: { nctId: 'NCT12345678', briefTitle: 'X' },
            statusModule: { overallStatus: 'RECRUITING' },
            designModule: {
              studyType: 'INTERVENTIONAL',
              phases: ['PHASE3'],
              enrollmentInfo: { count: 500 },
            },
          },
        },
      });
      const text = (blocks[0] as { text: string }).text;
      expect(text).toContain('RECRUITING');
      expect(text).toContain('INTERVENTIONAL');
      expect(text).toContain('PHASE3');
      expect(text).toContain('N=500');
    });

    it('renders dates', () => {
      const blocks = getStudy.format!({
        filtersApplied: {},
        study: {
          protocolSection: {
            identificationModule: { nctId: 'NCT12345678', briefTitle: 'X' },
            statusModule: {
              startDateStruct: { date: '2024-01-01' },
              primaryCompletionDateStruct: { date: '2025-06-01' },
              completionDateStruct: { date: '2025-12-31' },
            },
          },
        },
      });
      const text = (blocks[0] as { text: string }).text;
      expect(text).toContain('Start: 2024-01-01');
      expect(text).toContain('Primary Completion: 2025-06-01');
      expect(text).toContain('Completion: 2025-12-31');
    });

    it('renders sponsor with class', () => {
      const blocks = getStudy.format!({
        filtersApplied: {},
        study: {
          protocolSection: {
            identificationModule: { nctId: 'NCT12345678', briefTitle: 'X' },
            sponsorCollaboratorsModule: {
              leadSponsor: { name: 'Pfizer', class: 'INDUSTRY' },
            },
          },
        },
      });
      expect((blocks[0] as { text: string }).text).toContain('**Sponsor:** Pfizer (INDUSTRY)');
    });

    it('renders conditions', () => {
      const blocks = getStudy.format!({
        filtersApplied: {},
        study: {
          protocolSection: {
            identificationModule: { nctId: 'NCT12345678', briefTitle: 'X' },
            conditionsModule: { conditions: ['Diabetes', 'Hypertension'] },
          },
        },
      });
      expect((blocks[0] as { text: string }).text).toContain(
        '**Conditions:** Diabetes, Hypertension',
      );
    });

    it('renders summary', () => {
      const blocks = getStudy.format!({
        filtersApplied: {},
        study: {
          protocolSection: {
            identificationModule: { nctId: 'NCT12345678', briefTitle: 'X' },
            descriptionModule: { briefSummary: 'This study evaluates...' },
          },
        },
      });
      expect((blocks[0] as { text: string }).text).toContain('## Summary');
      expect((blocks[0] as { text: string }).text).toContain('This study evaluates...');
    });

    it('renders eligibility section', () => {
      const blocks = getStudy.format!({
        filtersApplied: {},
        study: {
          protocolSection: {
            identificationModule: { nctId: 'NCT12345678', briefTitle: 'X' },
            eligibilityModule: {
              minimumAge: '18 Years',
              maximumAge: '65 Years',
              sex: 'ALL',
              healthyVolunteers: false,
              stdAges: ['ADULT', 'OLDER_ADULT'],
            },
          },
        },
      });
      const text = (blocks[0] as { text: string }).text;
      expect(text).toContain('## Eligibility');
      expect(text).toContain('18 Years');
      expect(text).toContain('65 Years');
      expect(text).toContain('**Sex:** ALL');
      expect(text).toContain('**Healthy Volunteers:** No');
      expect(text).toContain('ADULT, OLDER_ADULT');
    });

    it('renders eligibility with only minAge', () => {
      const blocks = getStudy.format!({
        filtersApplied: {},
        study: {
          protocolSection: {
            identificationModule: { nctId: 'NCT12345678', briefTitle: 'X' },
            eligibilityModule: { minimumAge: '18 Years' },
          },
        },
      });
      expect((blocks[0] as { text: string }).text).toMatch(/≥ 18 Years/);
    });

    it('renders eligibility with only maxAge', () => {
      const blocks = getStudy.format!({
        filtersApplied: {},
        study: {
          protocolSection: {
            identificationModule: { nctId: 'NCT12345678', briefTitle: 'X' },
            eligibilityModule: { maximumAge: '65 Years' },
          },
        },
      });
      expect((blocks[0] as { text: string }).text).toMatch(/≤ 65 Years/);
    });

    it('renders interventions', () => {
      const blocks = getStudy.format!({
        filtersApplied: {},
        study: {
          protocolSection: {
            identificationModule: { nctId: 'NCT12345678', briefTitle: 'X' },
            armsInterventionsModule: {
              interventions: [
                { type: 'DRUG', name: 'Aspirin', description: 'Low dose aspirin' },
                { name: 'Placebo' },
              ],
            },
          },
        },
      });
      const text = (blocks[0] as { text: string }).text;
      expect(text).toContain('## Interventions');
      expect(text).toContain('**DRUG:** Aspirin');
      expect(text).toContain('Low dose aspirin');
      expect(text).toContain('**Intervention:** Placebo');
    });

    it('renders arm groups', () => {
      const blocks = getStudy.format!({
        filtersApplied: {},
        study: {
          protocolSection: {
            identificationModule: { nctId: 'NCT12345678', briefTitle: 'X' },
            armsInterventionsModule: {
              armGroups: [
                { label: 'Treatment', type: 'EXPERIMENTAL', description: 'Active drug' },
                { label: 'Control', type: 'PLACEBO_COMPARATOR' },
              ],
            },
          },
        },
      });
      const text = (blocks[0] as { text: string }).text;
      expect(text).toContain('## Arms');
      expect(text).toContain('**Treatment** (EXPERIMENTAL)');
      expect(text).toContain('Active drug');
      expect(text.split('\n')).toContain('- **Control** (PLACEBO_COMPARATOR)');
    });

    it('omits the type on untyped cohorts and preserves the arm details (#225)', async () => {
      const nctId = 'NCT06306261';
      mockService.getStudy.mockResolvedValue({
        protocolSection: {
          identificationModule: { nctId, briefTitle: 'Cohorts' },
          designModule: { studyType: 'OBSERVATIONAL' },
          armsInterventionsModule: {
            armGroups: [
              {
                label: 'Remission',
                description: 'Monthly\nsurvey',
                interventionNames: ['Other: Survey'],
              },
              { label: 'Relapse' },
            ],
          },
        },
      });
      const result = await runToolContract(getStudy, { nctId });
      expect(result.isError).toBeFalsy();
      expect(result.structuredContent).toHaveProperty(
        'study.protocolSection.armsInterventionsModule.armGroups',
        [
          {
            label: 'Remission',
            description: 'Monthly\nsurvey',
            interventionNames: ['Other: Survey'],
          },
          { label: 'Relapse' },
        ],
      );
      const text = (result.content as { text: string }[]).map((b) => b.text).join('\n');
      expect(text).toContain('- **Remission**: Monthly survey\n  Interventions: Other: Survey');
      expect(text.split('\n')).toContain('- **Relapse**');
    });

    it('renders primary and secondary outcomes', () => {
      const blocks = getStudy.format!({
        filtersApplied: {},
        study: {
          protocolSection: {
            identificationModule: { nctId: 'NCT12345678', briefTitle: 'X' },
            outcomesModule: {
              primaryOutcomes: [{ measure: 'Overall Survival', timeFrame: '24 months' }],
              secondaryOutcomes: [{ measure: 'PFS', timeFrame: '12 months' }, { measure: 'ORR' }],
            },
          },
        },
      });
      const text = (blocks[0] as { text: string }).text;
      expect(text).toContain('## Primary Outcomes');
      expect(text).toContain('Overall Survival [24 months]');
      expect(text).toContain('## Secondary Outcomes');
      expect(text).toContain('PFS [12 months]');
      expect(text).toContain('ORR');
    });

    it('renders every secondary outcome without truncation (regression for #46)', () => {
      const secondaryOutcomes = Array.from({ length: 8 }, (_, i) => ({
        measure: `Outcome ${i}`,
      }));
      const blocks = getStudy.format!({
        filtersApplied: {},
        study: {
          protocolSection: {
            identificationModule: { nctId: 'NCT12345678', briefTitle: 'X' },
            outcomesModule: { secondaryOutcomes },
          },
        },
      });
      const text = (blocks[0] as { text: string }).text;
      expect(text).not.toContain('... and');
      for (let i = 0; i < 8; i++) expect(text).toContain(`Outcome ${i}`);
    });

    it('renders central contacts', () => {
      const blocks = getStudy.format!({
        filtersApplied: {},
        study: {
          protocolSection: {
            identificationModule: { nctId: 'NCT12345678', briefTitle: 'X' },
            contactsLocationsModule: {
              centralContacts: [
                { name: 'Dr. Smith', role: 'PI', phone: '555-1234', email: 'smith@test.com' },
              ],
            },
          },
        },
      });
      const text = (blocks[0] as { text: string }).text;
      expect(text).toContain('## Contacts');
      expect(text).toContain('Dr. Smith');
      expect(text).toContain('smith@test.com');
    });

    it('renders locations with recruiting priority', () => {
      const blocks = getStudy.format!({
        filtersApplied: {},
        study: {
          protocolSection: {
            identificationModule: { nctId: 'NCT12345678', briefTitle: 'X' },
            contactsLocationsModule: {
              locations: [
                {
                  facility: 'General Hospital',
                  city: 'Seattle',
                  state: 'WA',
                  country: 'United States',
                  status: 'RECRUITING',
                },
                {
                  facility: 'Other Hospital',
                  city: 'Portland',
                  state: 'OR',
                  country: 'United States',
                  status: 'NOT_YET_RECRUITING',
                },
              ],
            },
          },
        },
      });
      const text = (blocks[0] as { text: string }).text;
      expect(text).toContain('## Locations (2 total)');
      expect(text).toContain('General Hospital');
      expect(text).toContain('[RECRUITING]');
    });

    it('renders detailedDescription section (regression for #18)', () => {
      const blocks = getStudy.format!({
        filtersApplied: {},
        study: {
          protocolSection: {
            identificationModule: { nctId: 'NCT12345678', briefTitle: 'X' },
            descriptionModule: {
              briefSummary: 'Short summary.',
              detailedDescription: 'Detailed multi-paragraph description goes here.',
            },
          },
        },
      });
      const text = (blocks[0] as { text: string }).text;
      expect(text).toContain('## Detailed Description');
      expect(text).toContain('Detailed multi-paragraph description');
    });

    it('renders submission and update dates (regression for #18)', () => {
      const blocks = getStudy.format!({
        filtersApplied: {},
        study: {
          protocolSection: {
            identificationModule: { nctId: 'NCT12345678', briefTitle: 'X' },
            statusModule: {
              studyFirstSubmitDate: '2020-01-15',
              studyFirstPostDateStruct: { date: '2020-02-01' },
              lastUpdateSubmitDate: '2024-06-10',
              lastUpdatePostDateStruct: { date: '2024-06-15' },
              statusVerifiedDate: '2024-06',
            },
          },
        },
      });
      const text = (blocks[0] as { text: string }).text;
      expect(text).toContain('First Submit: 2020-01-15');
      expect(text).toContain('Last Update Post: 2024-06-15');
      expect(text).toContain('Verified: 2024-06');
    });

    it('renders otherOutcomes (regression for #18)', () => {
      const blocks = getStudy.format!({
        filtersApplied: {},
        study: {
          protocolSection: {
            identificationModule: { nctId: 'NCT12345678', briefTitle: 'X' },
            outcomesModule: {
              otherOutcomes: [{ measure: 'Exploratory Biomarker', timeFrame: '6 months' }],
            },
          },
        },
      });
      expect((blocks[0] as { text: string }).text).toContain('## Other Outcomes');
      expect((blocks[0] as { text: string }).text).toContain('Exploratory Biomarker [6 months]');
    });

    it('renders oversight module (regression for #18)', () => {
      const blocks = getStudy.format!({
        filtersApplied: {},
        study: {
          protocolSection: {
            identificationModule: { nctId: 'NCT12345678', briefTitle: 'X' },
            oversightModule: {
              oversightHasDmc: true,
              isFdaRegulatedDrug: true,
              isFdaRegulatedDevice: false,
            },
          },
        },
      });
      const text = (blocks[0] as { text: string }).text;
      expect(text).toContain('**Oversight:**');
      expect(text).toContain('DMC: Yes');
      expect(text).toContain('FDA-Regulated Drug: Yes');
      expect(text).toContain('FDA-Regulated Device: No');
    });

    it('renders ipdSharingStatementModule (regression for #18)', () => {
      const blocks = getStudy.format!({
        filtersApplied: {},
        study: {
          protocolSection: {
            identificationModule: { nctId: 'NCT12345678', briefTitle: 'X' },
            ipdSharingStatementModule: {
              ipdSharing: 'YES',
              timeFrame: '6 months after publication',
              description: 'Individual participant data available upon request.',
            },
          },
        },
      });
      const text = (blocks[0] as { text: string }).text;
      expect(text).toContain('## IPD Sharing');
      expect(text).toContain('**Plan:** YES');
      expect(text).toContain('6 months after publication');
    });

    it('renders referencesModule (regression for #18)', () => {
      const blocks = getStudy.format!({
        filtersApplied: {},
        study: {
          protocolSection: {
            identificationModule: { nctId: 'NCT12345678', briefTitle: 'X' },
            referencesModule: {
              references: [
                {
                  pmid: '12345',
                  citation: 'Smith J. Relevant prior work. 2020.',
                  type: 'BACKGROUND',
                },
              ],
            },
          },
        },
      });
      const text = (blocks[0] as { text: string }).text;
      expect(text).toContain('## References');
      expect(text).toContain('Smith J. Relevant prior work');
      expect(text).toContain('PMID: 12345');
      expect(text).toContain('[BACKGROUND]');
    });

    it('renders collaborators (regression for #18)', () => {
      const blocks = getStudy.format!({
        filtersApplied: {},
        study: {
          protocolSection: {
            identificationModule: { nctId: 'NCT12345678', briefTitle: 'X' },
            sponsorCollaboratorsModule: {
              leadSponsor: { name: 'Pfizer', class: 'INDUSTRY' },
              collaborators: [
                { name: 'NIH', class: 'FEDERAL' },
                { name: 'Academic Partner', class: 'OTHER' },
              ],
            },
          },
        },
      });
      const text = (blocks[0] as { text: string }).text;
      expect(text).toContain('**Collaborators:** NIH (FEDERAL), Academic Partner (OTHER)');
    });

    it('renders keywords (regression for #18)', () => {
      const blocks = getStudy.format!({
        filtersApplied: {},
        study: {
          protocolSection: {
            identificationModule: { nctId: 'NCT12345678', briefTitle: 'X' },
            conditionsModule: {
              conditions: ['Diabetes'],
              keywords: ['insulin resistance', 'glycemic control'],
            },
          },
        },
      });
      expect((blocks[0] as { text: string }).text).toContain(
        '**Keywords:** insulin resistance, glycemic control',
      );
    });

    it('renders design details (regression for #18)', () => {
      const blocks = getStudy.format!({
        filtersApplied: {},
        study: {
          protocolSection: {
            identificationModule: { nctId: 'NCT12345678', briefTitle: 'X' },
            designModule: {
              designInfo: {
                allocation: 'RANDOMIZED',
                interventionModel: 'PARALLEL',
                primaryPurpose: 'TREATMENT',
                maskingInfo: { masking: 'DOUBLE' },
              },
            },
          },
        },
      });
      const text = (blocks[0] as { text: string }).text;
      expect(text).toContain('**Design:**');
      expect(text).toContain('Allocation: RANDOMIZED');
      expect(text).toContain('Model: PARALLEL');
      expect(text).toContain('Purpose: TREATMENT');
      expect(text).toContain('Masking: DOUBLE');
    });

    it('renders every location without truncation (regression for #46)', () => {
      const locations = Array.from({ length: 30 }, (_, i) => ({
        facility: `Hospital ${i}`,
        country: 'US',
      }));
      const blocks = getStudy.format!({
        filtersApplied: {},
        study: {
          protocolSection: {
            identificationModule: { nctId: 'NCT12345678', briefTitle: 'X' },
            contactsLocationsModule: { locations },
          },
        },
      });
      const text = (blocks[0] as { text: string }).text;
      expect(text).toContain('## Locations (30 total)');
      expect(text).not.toContain('... and');
      for (let i = 0; i < 30; i++) expect(text).toContain(`Hospital ${i}`);
    });

    it('renders every reference without truncation (regression for #46)', () => {
      const references = Array.from({ length: 15 }, (_, i) => ({
        pmid: `${10000 + i}`,
        citation: `Citation ${i}.`,
      }));
      const blocks = getStudy.format!({
        filtersApplied: {},
        study: {
          protocolSection: {
            identificationModule: { nctId: 'NCT12345678', briefTitle: 'X' },
            referencesModule: { references },
          },
        },
      });
      const text = (blocks[0] as { text: string }).text;
      expect(text).not.toContain('... and');
      for (let i = 0; i < 15; i++) expect(text).toContain(`Citation ${i}.`);
    });

    it('renders resultsSummary counts and points to get_study_results (#63)', () => {
      const blocks = getStudy.format!({
        filtersApplied: {},
        study: {
          protocolSection: { identificationModule: { nctId: 'NCT02130466', briefTitle: 'X' } },
          hasResults: true,
        },
        resultsSummary: {
          outcomeMeasures: 2,
          seriousAdverseEvents: 87,
          otherAdverseEvents: 328,
          participantFlowPeriods: 1,
          baselineMeasures: 1,
        },
      });
      const text = (blocks[0] as { text: string }).text;
      expect(text).toContain('## Results Summary');
      expect(text).toContain('2 outcome measures');
      expect(text).toContain('87 serious adverse events');
      expect(text).toContain('328 other adverse events');
      expect(text).toContain('| 1 participant flow period |');
      expect(text).toMatch(/\| 1 baseline measure$/m);
      expect(text).toContain('Use clinicaltrials_get_study_results for full data.');
    });

    // Each resultsSummary count agrees its noun in number: singular at one, plural otherwise.
    it.each([
      [{ outcomeMeasures: 1 }, '1 outcome measure'],
      [{ outcomeMeasures: 2 }, '2 outcome measures'],
      [{ seriousAdverseEvents: 1 }, '1 serious adverse event'],
      [{ seriousAdverseEvents: 0 }, '0 serious adverse events'],
      [{ otherAdverseEvents: 1 }, '1 other adverse event'],
      [{ otherAdverseEvents: 328 }, '328 other adverse events'],
      [{ participantFlowPeriods: 1 }, '1 participant flow period'],
      [{ participantFlowPeriods: 3 }, '3 participant flow periods'],
      [{ baselineMeasures: 1 }, '1 baseline measure'],
      [{ baselineMeasures: 0 }, '0 baseline measures'],
    ])('renders resultsSummary %j as the line %j', (resultsSummary, line) => {
      const blocks = getStudy.format!({
        filtersApplied: {},
        study: {
          protocolSection: { identificationModule: { nctId: 'NCT02130466', briefTitle: 'X' } },
          hasResults: true,
        },
        resultsSummary,
      });
      const lines = (blocks[0] as { text: string }).text.split('\n');
      expect(lines[lines.indexOf('## Results Summary') + 1]).toBe(line);
    });

    it('renders a date struct type alongside its date (#18)', () => {
      const blocks = getStudy.format!({
        filtersApplied: {},
        study: {
          protocolSection: {
            identificationModule: { nctId: 'NCT12345678', briefTitle: 'X' },
            statusModule: {
              startDateStruct: { date: '2024-01-01', type: 'ACTUAL' },
              completionDateStruct: { date: '2026-01-01', type: 'ESTIMATED' },
            },
          },
        },
      });
      const text = (blocks[0] as { text: string }).text;
      expect(text).toContain('Start: 2024-01-01 (ACTUAL)');
      expect(text).toContain('Completion: 2026-01-01 (ESTIMATED)');
    });

    it('renders outcome descriptions, not just measure and timeFrame (#18)', () => {
      const blocks = getStudy.format!({
        filtersApplied: {},
        study: {
          protocolSection: {
            identificationModule: { nctId: 'NCT12345678', briefTitle: 'X' },
            outcomesModule: {
              primaryOutcomes: [
                {
                  measure: 'Reactogenicity',
                  timeFrame: '7 days',
                  description: 'Number of subjects with solicited injection site reactions.',
                },
              ],
            },
          },
        },
      });
      const text = (blocks[0] as { text: string }).text;
      expect(text).toContain('Reactogenicity [7 days]');
      expect(text).toContain('Number of subjects with solicited injection site reactions.');
    });

    it('renders masking detail, secondary ID provenance, and arm interventions (#18)', () => {
      const blocks = getStudy.format!({
        filtersApplied: {},
        study: {
          protocolSection: {
            identificationModule: {
              nctId: 'NCT12345678',
              briefTitle: 'X',
              secondaryIdInfos: [
                { id: 'DMID 17-0104', type: 'OTHER', domain: 'NIH/NIAID/DMID' },
                { id: 'GRANT-1', type: 'NIH', link: 'https://reporter.nih.gov/x' },
              ],
            },
            designModule: {
              designInfo: {
                maskingInfo: {
                  masking: 'QUADRUPLE',
                  whoMasked: ['PARTICIPANT', 'INVESTIGATOR'],
                  maskingDescription: 'Pharmacist unblinded.',
                },
              },
            },
            armsInterventionsModule: {
              armGroups: [
                { label: 'Arm A', type: 'EXPERIMENTAL', interventionNames: ['Biological: ID93'] },
              ],
            },
          },
        },
      });
      const text = (blocks[0] as { text: string }).text;
      expect(text).toContain('Masking: QUADRUPLE (PARTICIPANT, INVESTIGATOR)');
      expect(text).toContain('**Masking Description:** Pharmacist unblinded.');
      expect(text).toContain('OTHER: DMID 17-0104 (NIH/NIAID/DMID)');
      expect(text).toContain('NIH: GRANT-1 (https://reporter.nih.gov/x)');
      expect(text).toContain('Interventions: Biological: ID93');
    });

    it('renders observational design and cohort fields (#18)', () => {
      const blocks = getStudy.format!({
        filtersApplied: {},
        study: {
          protocolSection: {
            identificationModule: { nctId: 'NCT12345678', briefTitle: 'X' },
            designModule: {
              studyType: 'OBSERVATIONAL',
              patientRegistry: false,
              designInfo: { observationalModel: 'COHORT', timePerspective: 'PROSPECTIVE' },
              bioSpec: { retention: 'SAMPLES_WITH_DNA', description: 'fasting blood samples' },
            },
            eligibilityModule: {
              samplingMethod: 'NON_PROBABILITY_SAMPLE',
              studyPopulation: 'Vegans, vegetarians, pescetarians, and omnivores.',
            },
            statusModule: { expandedAccessInfo: { hasExpandedAccess: false } },
          },
        },
      });
      const text = (blocks[0] as { text: string }).text;
      expect(text).toContain('Observational Model: COHORT');
      expect(text).toContain('Time Perspective: PROSPECTIVE');
      expect(text).toContain('**Patient Registry:** No');
      expect(text).toContain('**Biospecimens:** SAMPLES_WITH_DNA — fasting blood samples');
      expect(text).toContain('**Sampling Method:** NON_PROBABILITY_SAMPLE');
      expect(text).toContain('**Study Population:**');
      expect(text).toContain('Vegans, vegetarians, pescetarians, and omnivores.');
      expect(text).toContain('**Expanded Access:** Available: No');
    });
  });

  describe('document rendering — baseline', () => {
    /**
     * Pins the Documents block as it stood before downloadUrl existed: the
     * per-document heading and detail line, the noSap flag, and the absence of
     * any section at all when the study publishes no documents.
     */
    it('renders the document heading, kind flags, and detail line', () => {
      const text = (
        getStudy.format!({
          filtersApplied: {},
          study: {
            protocolSection: { identificationModule: { nctId: 'NCT03722472', briefTitle: 'X' } },
            documentSection: {
              largeDocumentModule: {
                noSap: false,
                largeDocs: [
                  {
                    typeAbbrev: 'Prot',
                    hasProtocol: true,
                    hasSap: false,
                    hasIcf: false,
                    label: 'Study Protocol',
                    date: '2018-10-05',
                    uploadDate: '2023-05-05T14:37',
                    filename: 'Prot_000.pdf',
                    size: 812496,
                  },
                ],
              },
            },
          },
        })[0] as { text: string }
      ).text;

      expect(text).toContain('**No Statistical Analysis Plan:** No');
      expect(text).toContain('## Documents (1)');
      expect(text).toContain('- Study Protocol (Protocol) [2023-05-05T14:37]');
      expect(text).toContain('type: Prot | document date: 2018-10-05');
      expect(text).toContain('file: Prot_000.pdf | 812496 bytes');
    });

    it('renders no Documents section for a study that publishes none', () => {
      const text = (
        getStudy.format!({
          filtersApplied: {},
          study: {
            protocolSection: { identificationModule: { nctId: 'NCT12345678', briefTitle: 'X' } },
          },
        })[0] as { text: string }
      ).text;

      expect(text).not.toContain('## Documents');
    });
  });

  describe('document download URLs (#125)', () => {
    const docStudy = (
      nctId: string,
      largeDocs: Record<string, unknown>[],
      extras: Record<string, unknown> = {},
    ) => ({
      protocolSection: { identificationModule: { nctId, briefTitle: 'Doc Study' } },
      documentSection: { largeDocumentModule: { largeDocs, ...extras } },
    });

    const run = async (study: Record<string, unknown>, nctId: string) => {
      mockService.getStudy.mockResolvedValue(study);
      const ctx = createMockContext({ errors: getStudy.errors });
      const result = await getStudy.handler(getStudy.input!.parse({ nctId }), ctx);
      return { result, text: (getStudy.format!(result)[0] as { text: string }).text };
    };

    /** The largeDocs array of a handler result, typed for assertion. */
    const docsOf = (result: { study: Record<string, unknown> }) =>
      (
        result.study as {
          documentSection?: { largeDocumentModule?: { largeDocs?: Record<string, unknown>[] } };
        }
      ).documentSection?.largeDocumentModule?.largeDocs;

    it('attaches a downloadUrl to every document in structuredContent', async () => {
      const { result } = await run(
        docStudy('NCT03722472', [
          { typeAbbrev: 'Prot', label: 'Study Protocol', filename: 'Prot_000.pdf', size: 812496 },
          {
            typeAbbrev: 'SAP',
            label: 'Statistical Analysis Plan',
            filename: 'SAP_001.pdf',
            size: 504746,
          },
        ]),
        'NCT03722472',
      );

      expect(docsOf(result)?.map((d) => d.downloadUrl)).toEqual([
        'https://cdn.clinicaltrials.gov/large-docs/72/NCT03722472/Prot_000.pdf',
        'https://cdn.clinicaltrials.gov/large-docs/72/NCT03722472/SAP_001.pdf',
      ]);
      // Every upstream field survives untouched alongside the added one.
      expect(docsOf(result)?.[0]).toMatchObject({
        typeAbbrev: 'Prot',
        label: 'Study Protocol',
        filename: 'Prot_000.pdf',
        size: 812496,
      });
    });

    it('renders each downloadUrl verbatim in content[]', async () => {
      const { result, text } = await run(
        docStudy('NCT03722472', [
          { label: 'Study Protocol', filename: 'Prot_000.pdf', hasProtocol: true },
        ]),
        'NCT03722472',
      );

      expect(text).toContain(
        'download: https://cdn.clinicaltrials.gov/large-docs/72/NCT03722472/Prot_000.pdf',
      );
      // The literal URL reaching content[] is what keeps a text-only client
      // level with a structuredContent one.
      expect(missingLeaves(result, text)).toEqual([]);
    });

    it('derives the prefix from the record, at the 00 boundary too', async () => {
      const { result, text } = await run(
        docStudy('NCT03607500', [{ label: 'Protocol and SAP', filename: 'Prot_SAP_000.pdf' }]),
        'NCT03607500',
      );

      expect(docsOf(result)?.[0]?.downloadUrl).toBe(
        'https://cdn.clinicaltrials.gov/large-docs/00/NCT03607500/Prot_SAP_000.pdf',
      );
      expect(text).toContain('/large-docs/00/NCT03607500/Prot_SAP_000.pdf');
    });

    it('encodes a filename that needs it', async () => {
      const { result, text } = await run(
        docStudy('NCT03722472', [{ label: 'Protocol', filename: 'Study Protocol v2.pdf' }]),
        'NCT03722472',
      );

      expect(docsOf(result)?.[0]?.downloadUrl).toBe(
        'https://cdn.clinicaltrials.gov/large-docs/72/NCT03722472/Study%20Protocol%20v2.pdf',
      );
      expect(text).toContain('Study%20Protocol%20v2.pdf');
    });

    it('adds no downloadUrl to a document carrying no filename', async () => {
      // Nothing to build the path from — an invented URL would be worse than none.
      const { result } = await run(
        docStudy('NCT03722472', [{ label: 'Unnamed', hasProtocol: true }]),
        'NCT03722472',
      );

      expect(docsOf(result)?.[0]).not.toHaveProperty('downloadUrl');
    });

    it('leaves a study with an empty largeDocs list untouched', async () => {
      const { result, text } = await run(
        docStudy('NCT03722472', [], { noSap: true }),
        'NCT03722472',
      );

      expect(docsOf(result)).toEqual([]);
      expect(text).not.toContain('## Documents');
      expect(text).not.toContain('cdn.clinicaltrials.gov');
    });

    it('leaves a study with no documentSection untouched', async () => {
      const study = {
        protocolSection: { identificationModule: { nctId: 'NCT12345678', briefTitle: 'No Docs' } },
      };
      const { result, text } = await run(study, 'NCT12345678');

      expect(result.study).toStrictEqual(study);
      expect(text).not.toContain('cdn.clinicaltrials.gov');
    });

    it('keys the URL to the record returned, not the ID requested', async () => {
      // Upstream resolves a previous (alias) ID to its canonical record, and the
      // CDN path follows the canonical ID — using the caller's ID would 404.
      const { result } = await run(
        docStudy('NCT03722472', [{ label: 'Study Protocol', filename: 'Prot_000.pdf' }]),
        'NCT01000021',
      );

      expect(docsOf(result)?.[0]?.downloadUrl).toBe(
        'https://cdn.clinicaltrials.gov/large-docs/72/NCT03722472/Prot_000.pdf',
      );
    });
  });

  describe('rarely-populated record sections (#18)', () => {
    it('renders annotations, submission tracking, removed countries, and retractions', () => {
      const output = {
        study: {
          protocolSection: {
            identificationModule: { nctId: 'NCT12345678', briefTitle: 'X' },
            statusModule: {
              dispFirstSubmitDate: '2021-03-01',
              dispFirstPostDateStruct: { date: '2021-03-15', type: 'ACTUAL' },
            },
            referencesModule: {
              references: [
                {
                  citation: 'Smith J. Withdrawn work. 2019.',
                  pmid: '30000001',
                  retractions: [{ pmid: '30000002', source: 'Journal of Retractions' }],
                },
              ],
            },
          },
          annotationSection: {
            annotationModule: {
              unpostedAnnotation: {
                unpostedResponsibleParty: 'Acme Sponsor',
                unpostedEvents: [{ type: 'RESET', date: '2020-05-01' }],
              },
              violationAnnotation: {
                violationEvents: [
                  {
                    type: 'VIOLATION_IDENTIFIED',
                    description: 'Results not submitted within the statutory deadline.',
                    creationDate: '2020-06-01',
                    issuedDate: '2020-06-15',
                  },
                ],
              },
            },
          },
          derivedSection: {
            miscInfoModule: {
              versionHolder: '2026-07-24',
              removedCountries: ['Denmark', 'Israel'],
              submissionTracking: {
                estimatedResultsFirstSubmitDate: '2021-01-01',
                firstMcpInfo: { postDateStruct: { date: '2020-12-01', type: 'ACTUAL' } },
                submissionInfos: [{ mcpReleaseN: 2, releaseDate: '2020-11-01' }],
              },
            },
          },
        },
        filtersApplied: {},
      };
      const text = (getStudy.format!(output)[0] as { text: string }).text;
      expect(missingLeaves(output, text)).toEqual([]);
      expect(text).toContain('Disposition First Post: 2021-03-15 (ACTUAL)');
      expect(text).toContain('Retracted — Journal of Retractions, PMID: 30000002');
      expect(text).toContain('## Annotations');
      expect(text).toContain('**Unposted Responsible Party:** Acme Sponsor');
      expect(text).toContain('Results not submitted within the statutory deadline.');
      expect(text).toContain('**Removed Countries:** Denmark, Israel');
      expect(text).toContain('First MCP Post: 2020-12-01 (ACTUAL)');
      expect(text).toContain('*Data version: 2026-07-24*');
    });
  });

  describe('channel parity — every populated leaf reaches content[] (#18)', () => {
    /**
     * Reverse parity against verbatim API records: walk structuredContent for
     * primitive leaves and require each one to appear in the rendered text. This
     * catches upstream fields the formatter has never been taught, which a
     * per-section assertion list cannot.
     */
    const renderFixture = async (fixture: string, nctId: string) => {
      mockService.getStudy.mockResolvedValue(loadStudyFixture(fixture));
      const ctx = createMockContext({ errors: getStudy.errors });
      const result = await getStudy.handler(getStudy.input!.parse({ nctId }), ctx);
      return { result, text: (getStudy.format!(result)[0] as { text: string }).text };
    };

    it('renders every leaf of an interventional record (NCT03722472)', async () => {
      const { result, text } = await renderFixture('nct03722472', 'NCT03722472');
      expect(missingLeaves(result, text)).toEqual([]);
      expect(missingBooleanLeaves(result, renderStudy)).toEqual([]);
      // Leaves the formatter previously dropped, spot-checked by value.
      expect(text).toContain(
        'The number of subjects experiencing solicited local injection site reactions within 7 days',
      );
      expect(text).toContain(
        'Masking: QUADRUPLE (PARTICIPANT, CARE_PROVIDER, INVESTIGATOR, OUTCOMES_ASSESSOR)',
      );
      expect(text).toContain('OTHER: DMID 17-0104 (NIH/NIAID/DMID)');
      expect(text).toContain('Interventions: Biological: ID93 + GLA-SE');
      expect(text).toContain('Start: 2018-10-02 (ACTUAL)');
      expect(text).toContain('N=48 (ACTUAL)');
      expect(text).toContain('**Expanded Access:** Available: No');
    });

    it('renders every leaf of an observational record (NCT06323538)', async () => {
      const { result, text } = await renderFixture('nct06323538', 'NCT06323538');
      expect(missingLeaves(result, text)).toEqual([]);
      expect(missingBooleanLeaves(result, renderStudy)).toEqual([]);
      // Observational studies exercise a design/eligibility subtree that
      // interventional records never populate.
      expect(text).toContain('Observational Model: COHORT');
      expect(text).toContain('Time Perspective: PROSPECTIVE');
      expect(text).toContain('**Patient Registry:** No');
      expect(text).toContain('SAMPLES_WITH_DNA');
      expect(text).toContain('**Sampling Method:** NON_PROBABILITY_SAMPLE');
      expect(text).toContain('Vegans - no consumption of animal products');
    });

    it('keeps parity when the caller applies handler-level limits (NCT06323538)', async () => {
      mockService.getStudy.mockResolvedValue(loadStudyFixture('nct06323538'));
      const ctx = createMockContext({ errors: getStudy.errors });
      const result = await getStudy.handler(
        getStudy.input!.parse({ nctId: 'NCT06323538', outcomeLimit: 2, locationLimit: 2 }),
        ctx,
      );
      const text = (getStudy.format!(result)[0] as { text: string }).text;
      // Limits shape both channels at the handler, so parity still holds.
      expect(missingLeaves(result, text)).toEqual([]);
      expect(text).toContain('outcomeLimit=2');
    });
  });

  describe('registry text reads back as structuredContent holds it (#248)', () => {
    const run = async (study: Record<string, unknown>) => {
      mockService.getStudy.mockResolvedValue(study);
      const ctx = createMockContext({ errors: getStudy.errors });
      return getStudy.handler(getStudy.input!.parse({ nctId: 'NCT01949688' }), ctx);
    };
    const render = async (study: Record<string, unknown>) => renderStudy(await run(study));
    const protocol = (protocolSection: Record<string, unknown>) =>
      render({
        protocolSection: {
          identificationModule: { nctId: 'NCT01949688', briefTitle: 'X' },
          ...protocolSection,
        },
      });

    it.each(['nct03722472', 'nct06323538', 'nct07062965'])(
      'reads every plain value of a real record back unchanged (%s)',
      async (fixture) => {
        expect(await misreadLines(loadStudyFixture(fixture), render)).toEqual([]);
      },
    );

    it.each(MARKDOWN_LOOKALIKES.map((value, offset) => [value, offset] as const))(
      'reads every plain field of the data model back unchanged, %j leading',
      async (_value, offset) => {
        const { markup, record } = completeRecord(offset);
        expect(await misreadLines(record, render)).toEqual([]);

        // The registry's own escapes reach the text as they came. This tool
        // answers with counts in place of the results section.
        const text = await render(record);
        const kept = [...markup].filter(([path]) => !path.startsWith('resultsSection.'));
        expect(kept).toHaveLength(19);
        expect(kept.filter(([, value]) => !text.includes(value))).toEqual([]);

        const { resultsSection: _results, ...rest } = completeRecord(offset).record;
        expect((await run(record)).study).toStrictEqual({
          ...rest,
          documentSection: {
            largeDocumentModule: {
              ...(rest.documentSection as { largeDocumentModule: object }).largeDocumentModule,
              largeDocs: [
                expect.objectContaining({
                  downloadUrl:
                    'https://cdn.clinicaltrials.gov/large-docs/88/NCT01949688/Prot_SAP_000.pdf',
                }),
              ],
            },
          },
        });
      },
    );

    it('escapes the title of NCT01949688 and the interventions of NCT03347435', async () => {
      const text = await protocol({
        identificationModule: {
          nctId: 'NCT01949688',
          briefTitle: 'Treat HLA-A*24 or A*02-positive Advanced Solid Tumors',
        },
        armsInterventionsModule: {
          interventions: [
            { type: 'GENETIC', name: 'genetic tests for CYP2C19*2, CYP2C19*17 and ABCB1 3435' },
          ],
        },
      });
      expect(text).toContain('# Study NCT01949688: Treat HLA-A\\*24 or A\\*02-positive Advanced');
      expect(readMarkdown(text).split('\n')).toEqual([
        'Study NCT01949688: Treat HLA-A*24 or A*02-positive Advanced Solid Tumors',
        'Interventions',
        'GENETIC: genetic tests for CYP2C19*2, CYP2C19*17 and ABCB1 3435',
      ]);
    });

    it('folds a line break before it escapes, leaving no stray backslash', async () => {
      const text = await protocol({ conditionsModule: { conditions: ['Arm A\r\n# x', 'B'] } });
      expect(text).toContain('**Conditions:** Arm A # x, B');
    });

    it('keeps a URL the escape would change whole, as a code span', async () => {
      const plain = 'https://example.org/data?tab=results_1';
      const special = 'https://example.org/a*b?x=1&amp;y=[2]';
      const text = await protocol({
        identificationModule: {
          nctId: 'NCT01949688',
          briefTitle: 'X',
          orgStudyIdInfo: { id: 'ORG-1', link: special },
          secondaryIdInfos: [{ type: 'NIH', id: 'R01*1', domain: 'NIH_', link: plain }],
        },
        ipdSharingStatementModule: { ipdSharing: 'YES', url: special },
        referencesModule: {
          seeAlsoLinks: [{ label: 'Trial \\*site\\*', url: special }, { url: plain }],
          availIpds: [{ type: 'Data [set]', id: 'D-1', url: special, comment: 'See \\[1\\]' }],
        },
      });
      expect(text.split('\n')).toEqual(
        expect.arrayContaining([
          `**Org Study ID:** ORG-1 (\`${special}\`)`,
          `**Secondary IDs:** NIH: R01\\*1 (NIH\\_ — ${plain})`,
          `**URL:** \`${special}\``,
          `- See also: Trial \\*site\\* — \`${special}\``,
          `- See also: ${plain} — ${plain}`,
          `- Available IPD: Data \\[set\\] — D-1 — \`${special}\` — See \\[1\\]`,
        ]),
      );
    });

    it('keeps an identifier ending in an entity name apart from the separator after it', async () => {
      const text = await protocol({
        identificationModule: {
          nctId: 'NCT01949688',
          briefTitle: 'X',
          secondaryIdInfos: [{ id: 'R&amp' }, { id: 'S&lt', domain: 'D&gt' }, { id: 'T' }],
        },
      });
      expect(readMarkdown(text)).toContain('Secondary IDs: R&amp; S&lt (D&gt); T');
    });

    it('keeps the line breaks of a violation notice, each line escaped', async () => {
      const text = await render({
        protocolSection: { identificationModule: { nctId: 'NCT01949688', briefTitle: 'X' } },
        annotationSection: {
          annotationModule: {
            violationAnnotation: {
              violationEvents: [
                { type: 'VIOLATION_IDENTIFIED', description: 'Failure to submit:\r\n# 1 *late*' },
              ],
            },
          },
        },
      });
      expect(text).toContain(
        '- Violation: VIOLATION_IDENTIFIED\n  Failure to submit:\r\n\\# 1 \\*late\\*',
      );
    });

    it('escapes a file name, and keeps its download link whole', async () => {
      const text = await render({
        protocolSection: { identificationModule: { nctId: 'NCT01949688', briefTitle: 'X' } },
        documentSection: {
          largeDocumentModule: { largeDocs: [{ label: 'SAP', filename: 'SAP *v2*.pdf' }] },
        },
      });
      const url = 'https://cdn.clinicaltrials.gov/large-docs/88/NCT01949688/SAP%20*v2*.pdf';
      expect(text).toContain(`  file: SAP \\*v2\\*.pdf | download: \`${url}\``);
    });

    it('escapes a key no section reads as plain text', async () => {
      const text = await render({
        protocolSection: { identificationModule: { nctId: 'NCT01949688', briefTitle: 'X' } },
        futureSection: { note: 'HLA-A*24 [new]', homeUrl: 'https://example.org/a*b' },
      });
      expect(text).toContain('Future Section > Note: HLA-A\\*24 \\[new\\]');
      expect(text).toContain('Future Section > Home Url: `https://example.org/a*b`');
    });
  });

  describe('top-level keys no section reads (format-parity)', () => {
    const render = async (study: Record<string, unknown>, nctId: string) => {
      mockService.getStudy.mockResolvedValue(study);
      const ctx = createMockContext({ errors: getStudy.errors });
      const result = await getStudy.handler(getStudy.input!.parse({ nctId }), ctx);
      return { result, text: (getStudy.format!(result)[0] as { text: string }).text };
    };

    // A verbatim record holds only the top-level keys the sections read, so its
    // rendering gains no line from the remainder pass.
    it.each([
      ['nct03722472', 'NCT03722472', 143],
      ['nct06323538', 'NCT06323538', 233],
      ['nct07062965', 'NCT07062965', 241],
    ])(
      'renders %s line for line as before, with no Other Fields section',
      async (fixture, nctId, lineCount) => {
        const { result, text } = await render(loadStudyFixture(fixture), nctId);
        expect(text).not.toContain('## Other Fields');
        expect(text.split('\n')).toHaveLength(lineCount);
        expect(missingBooleanLeaves(result, renderStudy)).toEqual([]);
      },
    );

    it('renders a top-level key no section reads on both channels', async () => {
      const futureSection = { futureModule: { reviewNote: 'Registry review pending XQ7' } };
      const { result, text } = await render(
        { ...loadStudyFixture('nct06323538'), futureSection, futureFlag: 'FUTURE-FLAG-XQ7' },
        'NCT06323538',
      );

      expect(result.study.futureSection).toStrictEqual(futureSection);
      expect(result.study.futureFlag).toBe('FUTURE-FLAG-XQ7');
      expect(text).toContain('## Other Fields');
      expect(text).toContain('Future > Review Note: Registry review pending XQ7');
      expect(text).toContain('Future Flag: FUTURE-FLAG-XQ7');
      expect(missingLeaves(result, text)).toEqual([]);
    });

    it('renders no Other Fields section for a top-level key holding nothing', async () => {
      const { result, text } = await render(
        { ...loadStudyFixture('nct06323538'), futureSection: null, futureNote: '' },
        'NCT06323538',
      );

      expect(result.study).toHaveProperty('futureNote', '');
      expect(text).not.toContain('## Other Fields');
    });
  });

  describe('posting, FDAAA 801, and expanded-access-type booleans (#216)', () => {
    const record = (protocolSection: Record<string, unknown>, hasResults?: boolean) => ({
      filtersApplied: {},
      study: {
        ...(hasResults == null ? {} : { hasResults }),
        protocolSection: {
          identificationModule: { nctId: 'NCT12345678', briefTitle: 'X' },
          ...protocolSection,
        },
      },
    });
    const lines = (protocolSection: Record<string, unknown>, hasResults?: boolean) =>
      renderStudy(record(protocolSection, hasResults)).split('\n');

    it('renders every boolean leaf, each on its own line and in its place', () => {
      const output = record(
        {
          statusModule: {
            delayedPosting: true,
            resultsWaived: true,
            expandedAccessInfo: { hasExpandedAccess: true },
          },
          designModule: {
            nPtrsToThisExpAccNctId: 2,
            patientRegistry: false,
            expandedAccessTypes: { individual: true, intermediate: true, treatment: true },
          },
          oversightModule: { oversightHasDmc: true, isPpsd: false, fdaaa801Violation: true },
          eligibilityModule: { healthyVolunteers: true, genderBased: false },
        },
        false,
      );
      const text = renderStudy(output);

      expect(text).toContain(
        '\n**Has Results:** no\n**Posting:** Delayed Posting: Yes | Results Waived: Yes\n**Expanded Access:** Available: Yes\n',
      );
      expect(text).toContain(
        '\n**Studies Referencing This Expanded Access:** 2\n**Expanded Access Types:** Individual: Yes | Intermediate: Yes | Treatment: Yes\n',
      );
      expect(text.split('\n')).toContain(
        '**Oversight:** DMC: Yes | Pediatric Postmarket Surveillance: No | FDAAA 801 Violation: Yes',
      );
      expect(missingBooleanLeaves(output, renderStudy)).toEqual([]);
    });

    it('leaves the payload it flips unmodified', () => {
      const output = record({ statusModule: { delayedPosting: true } });
      const before = structuredClone(output);
      missingBooleanLeaves(output, renderStudy);
      expect(output).toStrictEqual(before);
    });

    it.each([
      [{ statusModule: { delayedPosting: true } }, '**Posting:** Delayed Posting: Yes'],
      [{ statusModule: { resultsWaived: true } }, '**Posting:** Results Waived: Yes'],
      [{ statusModule: { resultsWaived: false } }, '**Posting:** Results Waived: No'],
      [
        { statusModule: { delayedPosting: false, resultsWaived: true } },
        '**Posting:** Delayed Posting: No | Results Waived: Yes',
      ],
      [
        { designModule: { expandedAccessTypes: { treatment: true } } },
        '**Expanded Access Types:** Treatment: Yes',
      ],
      [
        { designModule: { expandedAccessTypes: { individual: false, intermediate: true } } },
        '**Expanded Access Types:** Individual: No | Intermediate: Yes',
      ],
      [{ oversightModule: { fdaaa801Violation: true } }, '**Oversight:** FDAAA 801 Violation: Yes'],
      [{ oversightModule: { fdaaa801Violation: false } }, '**Oversight:** FDAAA 801 Violation: No'],
    ])(
      'renders %j as its own line, with no sibling line or field it would follow',
      (protocolSection, line) => {
        expect(lines(protocolSection)).toContain(line);
      },
    );

    it.each([
      ['**Posting:**', { statusModule: { overallStatus: 'RECRUITING' } }],
      ['**Expanded Access Types:**', { designModule: { expandedAccessTypes: {} } }],
      ['**Oversight:**', { oversightModule: {} }],
    ])('prints no %s line when no leaf of it is present', (label, protocolSection) => {
      expect(lines(protocolSection, false).filter((l) => l.startsWith(label))).toEqual([]);
    });

    it('renders a withheld record with its posting line and no empty Eligibility heading', () => {
      // NCT05395884 as ClinicalTrials.gov publishes it: a delayed-posting device
      // study whose details, eligibility included, are withheld.
      const text = renderStudy({
        filtersApplied: {},
        study: {
          hasResults: false,
          protocolSection: {
            identificationModule: { nctId: 'NCT05395884', briefTitle: '[Redacted]' },
            statusModule: {
              overallStatus: 'WITHHELD',
              delayedPosting: true,
              expandedAccessInfo: { hasExpandedAccess: false },
            },
            sponsorCollaboratorsModule: { leadSponsor: { name: '[Redacted]' } },
          },
          derivedSection: { miscInfoModule: { versionHolder: '2026-12-02' } },
        },
      });

      expect(text).toBe(
        [
          '# Study NCT05395884: \\[Redacted\\]',
          '**Status:** WITHHELD',
          '**Has Results:** no',
          '**Posting:** Delayed Posting: Yes',
          '**Expanded Access:** Available: No',
          '**Sponsor:** \\[Redacted\\]',
          '',
          '*Data version: 2026-12-02*',
        ].join('\n'),
      );
    });

    it('prints no Eligibility heading over an eligibilityModule holding nothing', () => {
      const text = renderStudy(record({ eligibilityModule: {} }));
      expect(text).not.toContain('## Eligibility');
    });

    it.each([
      [{ sex: 'ALL' }, '\n\n## Eligibility\n**Sex:** ALL'],
      [{ healthyVolunteers: false }, '\n\n## Eligibility\n**Healthy Volunteers:** No'],
      [{ studyPopulation: 'Adults.' }, '\n\n## Eligibility\n\n**Study Population:**\nAdults.'],
      [{ eligibilityCriteria: 'Inclusion: adults.' }, '\n\n## Eligibility\n\nInclusion: adults.'],
    ])('keeps the Eligibility heading directly above %j', (eligibilityModule, block) => {
      expect(renderStudy(record({ eligibilityModule }))).toContain(block);
    });
  });
});
