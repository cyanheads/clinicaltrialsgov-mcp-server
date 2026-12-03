/**
 * @fileoverview Lightweight study count tool — no data fetched, just the total.
 * @module mcp-server/tools/definitions/get-study-count.tool
 */

import { tool, z } from '@cyanheads/mcp-ts-core';
import { JsonRpcErrorCode } from '@cyanheads/mcp-ts-core/errors';
import { getClinicalTrialsService } from '@/services/clinical-trials/clinical-trials-service.js';
import { normalizeAreaNames } from '@/services/clinical-trials/field-search.js';
import { formatSearchCriteria } from '../utils/format-helpers.js';
import {
  capGeoFilterRadius,
  describeGeoFilterRejection,
  radiusCapNotice,
} from '../utils/geo-helpers.js';
import {
  blankValueMessage,
  buildAdvancedFilter,
  firstBlankListParam,
  firstBlankParam,
  firstInvalidPhase,
  inCallerShape,
  invalidPhaseRejection,
  normalizePhaseFilter,
  normalizeStatusFilter,
  PHASE_VALUES,
} from '../utils/query-helpers.js';
import { RECOVERY_HINTS } from '../utils/recovery-hints.js';

export const getStudyCount = tool('clinicaltrials_get_study_count', {
  description: `Get total clinical trial study count from ClinicalTrials.gov matching a query, without fetching study data. Fast and lightweight. Use for quick statistics or to build breakdowns by calling multiple times with different filters (e.g., count by phase, count by status, count recruiting vs completed for a condition).`,
  annotations: {
    readOnlyHint: true,
    idempotentHint: true,
    openWorldHint: true,
  },

  errors: [
    {
      reason: 'blank_value',
      code: JsonRpcErrorCode.ValidationError,
      when: 'A parameter was supplied with a blank, whitespace-only, or empty-list value. A phaseFilter entry of only quotes or invisible format characters (zero-width space) is blank.',
      recovery: RECOVERY_HINTS.blank_value,
    },
    {
      reason: 'field_invalid',
      code: JsonRpcErrorCode.ValidationError,
      when: 'An AREA[] expression in advancedFilter or a query parameter names a field ClinicalTrials.gov does not recognize or cannot search by value — often a module or group such as LeadSponsor instead of a leaf piece such as LeadSponsorName — or puts a valid field where upstream refuses it: a study-level field, a search area, or a DISTANCE[] or RANGE[] term inside SEARCH[Location](…), RANGE[] on a field that is not a date, number, or age, or DISTANCE[] on any field but LocationGeoPoint.',
      recovery: RECOVERY_HINTS.field_invalid,
      thrownBy: 'service',
    },
    {
      reason: 'enum_invalid',
      code: JsonRpcErrorCode.ValidationError,
      when: 'A phaseFilter entry resolves to none of the six phase values, or statusFilter or an AREA[] expression carries a value ClinicalTrials.gov does not accept.',
      recovery: RECOVERY_HINTS.enum_invalid,
    },
    {
      reason: 'query_parse_error',
      code: JsonRpcErrorCode.ValidationError,
      when: 'A free-text query or advancedFilter expression uses syntax the upstream Essie parser rejects — typically a `[` or `]` outside an AREA[…] / RANGE[…] expression, an unmatched `(` / `)`, or an unterminated quote in a query/conditionQuery/etc. value — or carries a DISTANCE[] operand it cannot read: a latitude or longitude that is not a number or is out of range, a radius under 1, past 500 mi or 805 km, or with no mi or km unit, or no radius at all. It is also the reason when ClinicalTrials.gov names no cause and only repeats an expression that holds no SEARCH[Location](…).',
      recovery: RECOVERY_HINTS.query_parse_error,
      thrownBy: 'service',
    },
    {
      reason: 'geo_invalid',
      code: JsonRpcErrorCode.ValidationError,
      when: 'geoFilter is not a well-formed distance(lat,lon,radius) expression.',
      recovery: RECOVERY_HINTS.geo_invalid,
    },
    {
      reason: 'request_too_long',
      code: JsonRpcErrorCode.ValidationError,
      when: 'The request URL runs past the length ClinicalTrials.gov accepts — typically a very long free-text query or advancedFilter expression.',
      recovery: RECOVERY_HINTS.request_too_long,
      thrownBy: 'service',
    },
    {
      reason: 'rate_limited',
      code: JsonRpcErrorCode.RateLimited,
      when: 'ClinicalTrials.gov answered HTTP 429 on every attempt, or the call’s time budget ran out after a 429.',
      recovery: RECOVERY_HINTS.rate_limited,
      retryable: true,
      thrownBy: 'service',
    },
    {
      reason: 'retry_deadline_exceeded',
      code: JsonRpcErrorCode.Timeout,
      when: 'ClinicalTrials.gov did not answer within the call’s time budget, which covers every request, retry, and wait the call makes.',
      recovery: RECOVERY_HINTS.retry_deadline_exceeded,
      retryable: true,
      thrownBy: 'service',
    },
    {
      reason: 'upstream_timeout',
      code: JsonRpcErrorCode.Timeout,
      when: 'ClinicalTrials.gov answered HTTP 504 (gateway timeout) or 408 (request timeout), or sent no answer within the per-attempt timeout, on every attempt.',
      recovery: RECOVERY_HINTS.upstream_timeout,
      retryable: true,
      thrownBy: 'service',
    },
    {
      reason: 'upstream_unavailable',
      code: JsonRpcErrorCode.ServiceUnavailable,
      when: 'Every attempt failed on ClinicalTrials.gov’s side — HTTP 500, 502, or 503, a dropped connection or one the network gave up opening, or a 200 body that is not the JSON the route serves (an HTML page, unparseable text, the wrong shape) — or it answered with another 5xx, such as 505, or the connection was refused or its host name did not resolve, none of which is retried.',
      recovery: RECOVERY_HINTS.upstream_unavailable,
      retryable: true,
      thrownBy: 'service',
    },
    {
      reason: 'upstream_rejected',
      code: JsonRpcErrorCode.ServiceUnavailable,
      when: 'ClinicalTrials.gov refused the request with a status its API does not use for a bad query — HTTP 501, a 3xx, or a 4xx such as 401, 403, or 410 — or answered with an HTML error page in place of its own 404.',
      recovery: RECOVERY_HINTS.upstream_rejected,
      retryable: false,
      thrownBy: 'service',
    },
  ],

  /**
   * Each field's ClinicalTrials.gov REST parameter, dotted and with `_` for
   * `.` (the case-style fold strips `-` and `_` only, so it reaches neither),
   * beside the generic names callers reach for — clinicaltrials_search_studies'
   * set, less the pageSize names this tool has no field for.
   */
  inputAliases: {
    'query.term': 'query',
    query_term: 'query',
    'query.cond': 'conditionQuery',
    query_cond: 'conditionQuery',
    condition: 'conditionQuery',
    'query.intr': 'interventionQuery',
    query_intr: 'interventionQuery',
    intervention: 'interventionQuery',
    'query.locn': 'locationQuery',
    query_locn: 'locationQuery',
    'query.spons': 'sponsorQuery',
    query_spons: 'sponsorQuery',
    sponsor: 'sponsorQuery',
    'query.titles': 'titleQuery',
    query_titles: 'titleQuery',
    'query.outc': 'outcomeQuery',
    query_outc: 'outcomeQuery',
    'filter.overallStatus': 'statusFilter',
    filter_overallStatus: 'statusFilter',
    'filter.advanced': 'advancedFilter',
    filter_advanced: 'advancedFilter',
    phase: 'phaseFilter',
    'filter.geo': 'geoFilter',
    filter_geo: 'geoFilter',
  },

  input: z.object({
    query: z
      .string()
      .optional()
      .describe(
        'General free-text search across all fields. Runs the 57-field relevance search ClinicalTrials.gov publishes for this parameter — NCTId, NCTIdAlias, OrgStudyId, SecondaryId, Acronym, BriefTitle, OfficialTitle, Condition, InterventionName, InterventionOtherName, Phase, StdAge, StudyType, BriefSummary, outcome measures and their descriptions, LeadSponsorName, CollaboratorName, the Location* fields, the Design* fields, and the ConditionAncestorTerm/InterventionAncestorTerm MeSH umbrellas — so a hit need not carry your term in the field you had in mind. Plain words plus AND, OR, NOT. `[ ]` are valid only inside an AREA[FieldName]value or RANGE[min, max] expression — those work here as well as in advancedFilter, so AREA[Phase]PHASE2 is accepted in this parameter; a stray bracket fails. `( )` group sub-expressions and work when matched; `,` acts as AND. The dedicated *Query parameters (conditionQuery, interventionQuery, etc.) scope a search to one field.',
      ),
    conditionQuery: z
      .string()
      .optional()
      .describe(
        'Condition/disease-specific search. E.g., "Type 2 Diabetes", "non-small cell lung cancer". Matches Condition, BriefTitle, OfficialTitle, ConditionMeshTerm, ConditionAncestorTerm, Keyword, and NCTId. ConditionAncestorTerm is the MeSH umbrella above the conditions a study itself lists, so results run broader than those lists — a study can match a parent term it never names. Plain words plus AND/OR/NOT. `[ ]` are valid only inside an AREA[FieldName]value or RANGE[min, max] expression, which this parameter accepts; a stray bracket fails. `( )` group sub-expressions when matched; `,` acts as AND.',
      ),
    interventionQuery: z
      .string()
      .optional()
      .describe(
        'Intervention/treatment search. E.g., "pembrolizumab", "cognitive behavioral therapy". Matches InterventionName, InterventionType, ArmGroupType, InterventionOtherName, BriefTitle, OfficialTitle, ArmGroupLabel, InterventionMeshTerm, Keyword, InterventionAncestorTerm, InterventionDescription, and ArmGroupDescription. InterventionAncestorTerm is the MeSH umbrella above the interventions a study itself lists, so results run broader than those lists. Plain words plus AND/OR/NOT. `[ ]` are valid only inside an AREA[FieldName]value or RANGE[min, max] expression, which this parameter accepts; a stray bracket fails. `( )` group sub-expressions when matched; `,` acts as AND.',
      ),
    locationQuery: z
      .string()
      .optional()
      .describe(
        'Location search — city, state, country, or facility name. Matches LocationCity, LocationState, LocationCountry, LocationFacility, and LocationZip; a study matches when any of its sites does. Plain words plus AND/OR/NOT. `[ ]` are valid only inside an AREA[FieldName]value or RANGE[min, max] expression, which this parameter accepts; a stray bracket fails. `( )` group sub-expressions when matched; `,` acts as AND.',
      ),
    sponsorQuery: z
      .string()
      .optional()
      .describe(
        'Sponsor/collaborator name search. Matches LeadSponsorName, CollaboratorName, and OrgFullName. Plain words plus AND/OR/NOT. `[ ]` are valid only inside an AREA[FieldName]value or RANGE[min, max] expression, which this parameter accepts; a stray bracket fails. `( )` group sub-expressions when matched; `,` acts as AND.',
      ),
    titleQuery: z
      .string()
      .optional()
      .describe(
        'Search within study titles and acronyms only. Matches Acronym, BriefTitle, and OfficialTitle. Plain words plus AND/OR/NOT. `[ ]` are valid only inside an AREA[FieldName]value or RANGE[min, max] expression, which this parameter accepts; a stray bracket fails. `( )` group sub-expressions when matched; `,` acts as AND.',
      ),
    outcomeQuery: z
      .string()
      .optional()
      .describe(
        'Search within outcome measure fields. Matches PrimaryOutcomeMeasure, SecondaryOutcomeMeasure, OtherOutcomeMeasure, and OutcomeMeasureTitle, plus their description counterparts PrimaryOutcomeDescription, SecondaryOutcomeDescription, OtherOutcomeDescription, OutcomeMeasureDescription, and OutcomeMeasurePopulationDescription — so a term appearing only in outcome prose still matches. Plain words plus AND/OR/NOT. `[ ]` are valid only inside an AREA[FieldName]value or RANGE[min, max] expression, which this parameter accepts; a stray bracket fails. `( )` group sub-expressions when matched; `,` acts as AND.',
      ),
    statusFilter: z
      .union([
        z.string().describe('A single status value.'),
        z.array(z.string()).describe('Multiple status values (OR).'),
      ])
      .optional()
      .describe(
        `Filter by study status. Omit to count all statuses — an empty list is rejected, not treated as "no filter". Values: RECRUITING, COMPLETED, ACTIVE_NOT_RECRUITING, NOT_YET_RECRUITING, ENROLLING_BY_INVITATION, SUSPENDED, TERMINATED, WITHDRAWN, UNKNOWN, WITHHELD, NO_LONGER_AVAILABLE, AVAILABLE, APPROVED_FOR_MARKETING, TEMPORARILY_NOT_AVAILABLE.`,
      ),
    phaseFilter: z
      .union([
        z.string().describe('A single phase value.'),
        z.array(z.string()).describe('Multiple phase values (OR).'),
      ])
      .optional()
      .describe(
        'Filter by trial phase. Omit to count all phases — an empty list is rejected, not treated as "no filter". Values: EARLY_PHASE1, PHASE1, PHASE2, PHASE3, PHASE4, NA. Case and spacing variants ("Phase 3", "early phase 1", "Not Applicable") are accepted, and a list or a comma- or pipe-joined string matches any of the phases. Each entry must name a phase — put search expressions (OR, NOT, AREA[…]) in advancedFilter.',
      ),
    advancedFilter: z
      .string()
      .optional()
      .describe(
        'Advanced filter using AREA[FieldName]value syntax. Examples: "AREA[StudyType]INTERVENTIONAL", "AREA[EnrollmentCount]RANGE[100, 1000]", "AREA[Phase]PHASE2 AND AREA[StudyType]INTERVENTIONAL", "(AREA[Phase]PHASE3 OR AREA[Phase]PHASE4) AND AREA[StudyType]INTERVENTIONAL". AND/OR/NOT join complete AREA[FieldName]value expressions; parentheses group them. Call clinicaltrials_get_field_definitions to find AREA[]-compatible field names. A field name — a record field, an index-only piece such as NumLocations, or a search area such as ConditionSearch — that differs from the spelling AREA[] accepts only by case (AREA[overallstatus]) is corrected before the request, here and in the query parameters, and searchCriteria shows the expression as sent.',
      ),
    geoFilter: z
      .string()
      .optional()
      .describe(
        `Geographic proximity filter. Format: distance(lat,lon,radius), where radius carries a \`mi\` or \`km\` suffix — e.g. "distance(47.6062,-122.3321,50mi)" for studies within 50 miles of Seattle. The suffix is required: a radius with no unit is rejected, as are a non-positive radius, a latitude outside [-90, 90], and a longitude outside [-180, 180]. No two points on Earth lie more than 12,451 mi (20,039 km) apart, so a larger radius is sent as 12451mi (20039km), which reaches the same sites; searchCriteria.geoFilter shows the value sent and the notice says so.`,
      ),
    includeUnknownEnrollment: z
      .boolean()
      .default(false)
      .describe(
        'Include studies whose EnrollmentCount is the upstream "unknown" sentinel (99999999). Excluded by default — the sentinel pollutes RANGE[N, MAX] queries. Set true for data-quality audits.',
      ),
  }),

  output: z.object({
    totalCount: z.number().describe('Total studies matching the query/filters.'),
  }),

  // Agent-facing context — query echo and empty-result guidance, disjoint from output.
  enrichment: {
    searchCriteria: z
      .record(z.string(), z.unknown())
      .optional()
      .describe(
        'Echo of active query/filter criteria applied to this count, including sentinelFilterActive when the default unknown-enrollment exclusion is in effect.',
      ),
    notice: z
      .string()
      .optional()
      .describe(
        'Recovery guidance when totalCount is 0 — suggests how to broaden the query or filters. When the geoFilter radius was past 12,451 mi (20,039 km), a sentence saying it was sent at that cap closes the notice, or is the whole notice when totalCount is above 0.',
      ),
  },

  enrichmentTrailer: {
    // Each value reads back as sent, so a content[]-only caller can replay it (#177).
    searchCriteria: { render: formatSearchCriteria },
  },

  async handler(input, ctx) {
    // A supplied-but-blank value is not an omitted one: buildSearchQuery drops
    // falsy values, so a blank query would return the size of the whole
    // registry as if it were the answer to the caller's question. advancedFilter
    // fails both ways — '' is falsy and dropped, while ' ' is truthy and splices
    // a blank term into a joined boolean expression. Reject in the handler — a
    // schema-only rejection surfaces as a bare -32602 with no reason and no
    // recovery hint.
    const statusFilter = normalizeStatusFilter(input.statusFilter);
    const phaseFilter = normalizePhaseFilter(input.phaseFilter);
    const blankParam =
      firstBlankParam({
        query: input.query,
        conditionQuery: input.conditionQuery,
        interventionQuery: input.interventionQuery,
        locationQuery: input.locationQuery,
        sponsorQuery: input.sponsorQuery,
        titleQuery: input.titleQuery,
        outcomeQuery: input.outcomeQuery,
        advancedFilter: input.advancedFilter,
        geoFilter: input.geoFilter,
      }) ?? firstBlankListParam({ statusFilter, phaseFilter });
    if (blankParam) {
      throw ctx.fail('blank_value', blankValueMessage(blankParam), { param: blankParam });
    }

    // Each phase entry is interpolated into AREA[Phase]<entry>, so one that is
    // not a phase value would reach upstream as a search expression — and an
    // OR / NOT / AREA[] clause there widens the count instead of failing.
    const invalidPhase = firstInvalidPhase(phaseFilter);
    if (invalidPhase !== undefined) {
      const { message, hint, literals } = invalidPhaseRejection(invalidPhase);
      throw ctx.fail(
        'enum_invalid',
        message,
        {
          param: 'phaseFilter',
          value: invalidPhase,
          validValues: [...PHASE_VALUES],
          recovery: { hint },
        },
        { literals },
      );
    }

    // The same gate and cap as search_studies: upstream reads a unit-less radius
    // as meters and answers a zero radius or an out-of-range coordinate with an
    // error that names no cause, so the expression is checked before the round
    // trip; a radius past every distance on Earth is sent, and echoed, at the cap.
    if (input.geoFilter) {
      const geoRejection = describeGeoFilterRejection(input.geoFilter);
      if (geoRejection) throw ctx.fail('geo_invalid', geoRejection);
    }
    const cappedGeo = input.geoFilter ? capGeoFilterRadius(input.geoFilter) : undefined;
    const geoFilter = cappedGeo?.geoFilter ?? input.geoFilter;

    const service = getClinicalTrialsService();
    // Upstream matches AREA[] field names case-sensitively; a name that misses
    // only by case is corrected in the caller's own text, which is then both
    // sent and echoed in searchCriteria.
    const essie = await normalizeAreaNames(
      {
        query: input.query,
        conditionQuery: input.conditionQuery,
        interventionQuery: input.interventionQuery,
        locationQuery: input.locationQuery,
        sponsorQuery: input.sponsorQuery,
        titleQuery: input.titleQuery,
        outcomeQuery: input.outcomeQuery,
        advancedFilter: input.advancedFilter,
      },
      () => service.getAreaIndex(ctx),
      ctx.log,
    );
    const totalCount = await service.countStudies(
      {
        queryTerm: essie.query,
        queryCond: essie.conditionQuery,
        queryIntr: essie.interventionQuery,
        queryLocn: essie.locationQuery,
        querySpons: essie.sponsorQuery,
        queryTitles: essie.titleQuery,
        queryOutc: essie.outcomeQuery,
        filterOverallStatus: statusFilter,
        filterGeo: geoFilter,
        filterAdvanced: buildAdvancedFilter(phaseFilter, essie.advancedFilter),
        includeUnknownEnrollment: input.includeUnknownEnrollment,
      },
      ctx,
    );
    ctx.log.info('Count completed', { totalCount });

    const criteria: Record<string, unknown> = {};
    if (essie.query) criteria.query = essie.query;
    if (essie.conditionQuery) criteria.conditionQuery = essie.conditionQuery;
    if (essie.interventionQuery) criteria.interventionQuery = essie.interventionQuery;
    if (essie.locationQuery) criteria.locationQuery = essie.locationQuery;
    if (essie.sponsorQuery) criteria.sponsorQuery = essie.sponsorQuery;
    if (essie.titleQuery) criteria.titleQuery = essie.titleQuery;
    if (essie.outcomeQuery) criteria.outcomeQuery = essie.outcomeQuery;
    // The canonical status and phase values actually sent, in the caller's scalar/list shape.
    if (statusFilter) criteria.statusFilter = inCallerShape(input.statusFilter, statusFilter);
    if (phaseFilter) criteria.phaseFilter = inCallerShape(input.phaseFilter, phaseFilter);
    if (essie.advancedFilter) criteria.advancedFilter = essie.advancedFilter;
    if (geoFilter) criteria.geoFilter = geoFilter;
    // Flag the default unknown-enrollment exclusion (EnrollmentCount=99999999),
    // mirroring search_studies — otherwise a count silently differs from an
    // unfiltered /stats total with no signal that a filter was applied.
    if (!input.includeUnknownEnrollment) criteria.sentinelFilterActive = true;

    if (Object.keys(criteria).length > 0) ctx.enrich({ searchCriteria: criteria });
    // The radius cap closes the zero-count guidance, or stands alone on any other count.
    const noticeParts: string[] = [];
    if (totalCount === 0) noticeParts.push('Try broader search terms or fewer filters.');
    if (cappedGeo) noticeParts.push(radiusCapNotice('The geoFilter radius', cappedGeo.unit));
    if (noticeParts.length > 0) ctx.enrich.notice(noticeParts.join(' '));

    return { totalCount };
  },

  format: (result) => [
    { type: 'text', text: `${result.totalCount} studies match the specified criteria.` },
  ],
});
