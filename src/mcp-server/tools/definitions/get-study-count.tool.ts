/**
 * @fileoverview Study count tool — the total for a query, and with groupBy the values its studies hold.
 * @module mcp-server/tools/definitions/get-study-count.tool
 */

import { tool, z } from '@cyanheads/mcp-ts-core';
import { JsonRpcErrorCode } from '@cyanheads/mcp-ts-core/errors';
import { getClinicalTrialsService } from '@/services/clinical-trials/clinical-trials-service.js';
import {
  type FieldBreakdown,
  GROUPING_MAX_FIELDS,
  GROUPING_MAX_STUDIES,
  GROUPING_MAX_VALUES,
} from '@/services/clinical-trials/study-groups.js';
import { countLabel, formatSearchCriteria, inlineText } from '../utils/format-helpers.js';
import {
  capGeoFilterRadius,
  describeGeoFilterRejection,
  normalizeGeoFilter,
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
  omitEmptyStrings,
  PHASE_VALUES,
  splitListEntries,
  toArray,
} from '../utils/query-helpers.js';
import {
  accentNotice,
  blankRangeSideRejection,
  idLookupNotice,
  impossibleDateRejection,
  type QueryTexts,
  readQueryTexts,
  sentQueryTexts,
} from '../utils/query-text.js';
import { RECOVERY_HINTS } from '../utils/recovery-hints.js';

const MAX_STUDIES = GROUPING_MAX_STUDIES.toLocaleString('en-US');
const MAX_VALUES = GROUPING_MAX_VALUES.toLocaleString('en-US');

/** The expressions that search study sites by place, which any query parameter takes. */
const PLACE_SEARCHES = [
  'SEARCH[Location]',
  ...['City', 'Country', 'Facility', 'GeoPoint', 'Search', 'State', 'Zip'].map(
    (part) => `AREA[Location${part}]`,
  ),
];

/** Whether a query looks for its studies by place: a geoFilter, a locationQuery, or an expression in any text. */
function searchesByPlace(texts: QueryTexts, geoFilter: string | undefined): boolean {
  return (
    Boolean(geoFilter || texts.locationQuery) ||
    Object.values(texts).some((text) => PLACE_SEARCHES.some((search) => text?.includes(search)))
  );
}

/** What a reader of the breakdowns would otherwise miss: values left out, and sites outside the place searched for. */
function breakdownNotices(breakdowns: FieldBreakdown[], limit: number, byPlace: boolean) {
  const notices: string[] = [];
  const cut = breakdowns.filter(({ distinctValues }) => distinctValues > limit);
  if (cut.length > 0) {
    const listed = limit === 1 ? 'value' : `${limit} values`;
    const totals = cut.map(({ distinctValues, field }) => `${distinctValues} for ${field}`);
    notices.push(
      `Only the ${listed} held by the most studies ${limit === 1 ? 'is' : 'are'} listed, of ${totals.join(', ')}. Pass a larger groupLimit to list more.`,
    );
  }
  const sites = breakdowns.filter(
    ({ distinctValues, field }) => distinctValues > 0 && field.startsWith('Location'),
  );
  if (byPlace && sites.length > 0) {
    notices.push(
      `${sites.map(({ field }) => field).join(', ')} ${sites.length === 1 ? 'counts' : 'count'} every site of the matching studies, not only those in the place searched for.`,
    );
  }
  return notices;
}

export const getStudyCount = tool('clinicaltrials_get_study_count', {
  description: `Count the ClinicalTrials.gov studies matching a query and, with groupBy, rank the sponsors, countries, start years, or other field values among them. Without groupBy a count is one fast request that fetches no study data, so a comparison of a few known values (recruiting vs completed, one phase vs another) can be one call per filter. With groupBy every matching study is read, up to ${MAX_STUDIES}, about a second per 1,000. Query syntax, in query, the *Query parameters, and advancedFilter: terms separated by spaces or \`,\` must all match, themselves or as a synonym of the concept they name together (heart attack also finds myocardial infarction); uppercase AND, OR, and NOT combine terms, AND binding before OR, and \`( )\` group them; \`[ ]\` hold only the argument of an uppercase operator, as in AREA[FieldName]value, AREA[FieldName]RANGE[min, max], or SEARCH[Location](…), and a bracket anywhere else fails unless quoted. Double quotes keep a term from being read as syntax, so quote one that would be: "ALL" (bare, it matches every study) or "HER2(+)" (bare, it matches none).`,
  annotations: {
    readOnlyHint: true,
    idempotentHint: true,
    openWorldHint: true,
  },

  errors: [
    {
      reason: 'blank_value',
      code: JsonRpcErrorCode.ValidationError,
      when: 'A parameter was supplied with a whitespace-only value, an empty list, or a list carrying a blank entry. A query parameter or advancedFilter of only invisible format characters (zero-width space) is blank, and so are a statusFilter or phaseFilter entry of only those or delimiters and a phaseFilter entry of only quotes. An empty string on a text or list parameter is read as that parameter omitted.',
      recovery: RECOVERY_HINTS.blank_value,
    },
    {
      reason: 'field_invalid',
      code: JsonRpcErrorCode.ValidationError,
      when: `An AREA[] expression in advancedFilter or a query parameter names a field ClinicalTrials.gov does not recognize or cannot search by value — often a module or group such as LeadSponsor instead of a leaf piece such as LeadSponsorName — or puts a valid field where upstream refuses it: a study-level field, a search area, or a DISTANCE[] or RANGE[] term inside SEARCH[Location](…), RANGE[] on a field that is not a date, number, or age, or DISTANCE[] on any field but LocationGeoPoint. Also when groupBy names no field of the study record, a group of fields, or a field of free text, numbers, NCT IDs, or coordinates, or names more than ${GROUPING_MAX_FIELDS} fields.`,
      recovery: RECOVERY_HINTS.field_invalid,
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
      when: 'A free-text query or advancedFilter expression uses syntax the upstream Essie parser rejects — typically a `[` or `]` that is not the argument of an operator such as AREA[…], RANGE[…], or SEARCH[Location](…), an unmatched `(` / `)`, or an unterminated quote in a query/conditionQuery/etc. value — or carries a DISTANCE[] operand it cannot read: a latitude or longitude that is not a number or is out of range, a radius under 1, past 500 mi or 805 km, or with no mi or km unit, or no radius at all — or a RANGE[] with a blank side (such as RANGE[2015-01-01,] instead of MIN/MAX) or a bound that is not a date on the calendar, such as 2024-13-01 — or an age with no unit or an unrecognized unit (such as 0 or 18 yrs instead of 0 years or 18 years), or a date format ClinicalTrials.gov cannot read (such as 20150101 instead of yyyy-MM-dd). It is also the reason when ClinicalTrials.gov names no cause: it only repeats an expression that holds no SEARCH[Location](…), or answers a bare “Search error”.',
      recovery: RECOVERY_HINTS.query_parse_error,
    },
    {
      reason: 'geo_invalid',
      code: JsonRpcErrorCode.ValidationError,
      when: 'geoFilter is not a distance(lat,lon,radius) expression with its radius in miles or kilometers, or its latitude, longitude, or radius is out of range.',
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
      reason: 'cohort_too_large',
      code: JsonRpcErrorCode.ValidationError,
      when: `groupBy was given, and more than ${MAX_STUDIES} studies match or the fields named hold more than ${MAX_VALUES} distinct values among them. The error carries the totalCount.`,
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
    {
      reason: 'rate_limited',
      code: JsonRpcErrorCode.RateLimited,
      when: 'ClinicalTrials.gov answered the last attempt with HTTP 429, and no other could follow: the retries were spent, the call’s time budget ran out, or this server’s own request queue had no place in time.',
      recovery: RECOVERY_HINTS.rate_limited,
      retryable: true,
      thrownBy: 'service',
    },
    {
      reason: 'request_queue_full',
      code: JsonRpcErrorCode.RateLimited,
      when: 'This server’s own request queue had no place within the call’s time budget for the count, for the rest of the studies groupBy reads, or for a field-metadata read that checks its AREA[] or groupBy names, so that request was not sent.',
      recovery: RECOVERY_HINTS.request_queue_full,
      retryable: true,
      thrownBy: 'service',
    },
    {
      reason: 'retry_deadline_exceeded',
      code: JsonRpcErrorCode.Timeout,
      when: 'ClinicalTrials.gov did not answer within the call’s time budget, which covers every request, retry, and wait the call makes, or too little of that budget was left to send the next request.',
      recovery: RECOVERY_HINTS.retry_deadline_exceeded,
      retryable: true,
      thrownBy: 'service',
    },
    {
      reason: 'upstream_timeout',
      code: JsonRpcErrorCode.Timeout,
      when: 'ClinicalTrials.gov answered the last attempt with HTTP 504 (gateway timeout) or 408 (request timeout), or sent no answer to it within the per-attempt timeout, and no other could follow: the retries were spent, or this server’s own request queue had no place for another within the call’s time budget.',
      recovery: RECOVERY_HINTS.upstream_timeout,
      retryable: true,
      thrownBy: 'service',
    },
    {
      reason: 'upstream_unavailable',
      code: JsonRpcErrorCode.ServiceUnavailable,
      when: 'The last attempt failed on ClinicalTrials.gov’s side — HTTP 500, 502, or 503, a dropped connection or one the network gave up opening, or a 200 body that is not the JSON the route serves (an HTML page, unparseable text, the wrong shape) — and no other could follow: the retries were spent, or this server’s own request queue had no place for another within the call’s time budget. Also when ClinicalTrials.gov answered with another 5xx, such as 505, or the connection was refused or its host name did not resolve, none of which is retried.',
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
    status: 'statusFilter',
    location: 'locationQuery',
    title: 'titleQuery',
    outcome: 'outcomeQuery',
    'filter.geo': 'geoFilter',
    filter_geo: 'geoFilter',
  },

  input: z.object({
    query: z
      .string()
      .optional()
      .describe(
        'General free-text search across all fields. Runs the 57-field relevance search ClinicalTrials.gov publishes for this parameter — NCTId, NCTIdAlias, OrgStudyId, SecondaryId, Acronym, BriefTitle, OfficialTitle, Condition, InterventionName, InterventionOtherName, Phase, StdAge, StudyType, BriefSummary, outcome measures and their descriptions, LeadSponsorName, CollaboratorName, the Location* fields, the Design* fields, and the ConditionAncestorTerm/InterventionAncestorTerm MeSH umbrellas — so a hit need not carry your term in the field you had in mind. AREA[FieldName]value expressions work here as well as in advancedFilter, so AREA[Phase]PHASE2 is accepted in this parameter. The dedicated *Query parameters (conditionQuery, interventionQuery, etc.) scope a search to one field.',
      ),
    conditionQuery: z
      .string()
      .optional()
      .describe(
        'Condition/disease-specific search. E.g., "Type 2 Diabetes", "non-small cell lung cancer". Matches Condition, BriefTitle, OfficialTitle, ConditionMeshTerm, ConditionAncestorTerm, Keyword, and NCTId. ConditionAncestorTerm is the MeSH umbrella above the conditions a study itself lists, so results run broader than those lists — a study can match a parent term it never names.',
      ),
    interventionQuery: z
      .string()
      .optional()
      .describe(
        'Intervention/treatment search. E.g., "pembrolizumab", "cognitive behavioral therapy". Matches InterventionName, InterventionType, ArmGroupType, InterventionOtherName, BriefTitle, OfficialTitle, ArmGroupLabel, InterventionMeshTerm, Keyword, InterventionAncestorTerm, InterventionDescription, and ArmGroupDescription. InterventionAncestorTerm is the MeSH umbrella above the interventions a study itself lists, so results run broader than those lists.',
      ),
    locationQuery: z
      .string()
      .optional()
      .describe(
        'Location search — city, state, country, or facility name. Matches LocationCity, LocationState, LocationCountry, LocationFacility, and LocationZip; a study matches when any of its sites does. A comma asks for a site at every place listed, and OR joins alternatives. A well-known city needs no comma before its state or country (San Diego CA, São Paulo Brazil), and such cities in a row are separate places (Boston Chicago, USA). A country is also found by another name or a code (USA, UK, Czech Republic, FR). In a list that ends in a country, state, or province (Boston, USA; Paris, Texas), each other place has to match at a site there, unless a part holds a digit. A list ending in a Canadian province or an Australian state also counts a site in that country whose record names no state. A last name that is also a city’s (New York, Washington, Singapore) is the city after a major city elsewhere (Boston, New York), and the state or country otherwise (Rochester, New York). New York, NY is the city, its boroughs included. A list naming two countries, or two states, asks for a site in each, but a territory before its country (Hong Kong, China; San Juan, Puerto Rico, United States) is one of the places, since the registry usually files its sites under its own name as a country (Taiwan, China with no other place still asks for a site in each). AND asks for a site at each place and OR for a site at either, and each can be a list: Boston, USA OR Toronto, Canada. By itself, a state or province code (CA, DE) or a part of the UK (Scotland) is searched for as text alone. After a city, OR is Oregon when it ends the place or comes before an Oregon ZIP code or the United States (Portland, OR). Text holding [ ] is read as query syntax only, where a country’s other names match in AREA[LocationCountry] alone. searchCriteria shows the query sent.',
      ),
    sponsorQuery: z
      .string()
      .optional()
      .describe(
        'Sponsor/collaborator name search. Matches LeadSponsorName, CollaboratorName, and OrgFullName.',
      ),
    titleQuery: z
      .string()
      .optional()
      .describe(
        'Search within study titles and acronyms only. Matches Acronym, BriefTitle, and OfficialTitle.',
      ),
    outcomeQuery: z
      .string()
      .optional()
      .describe(
        'Search within outcome measure fields. Matches PrimaryOutcomeMeasure, SecondaryOutcomeMeasure, OtherOutcomeMeasure, and OutcomeMeasureTitle, plus their description counterparts PrimaryOutcomeDescription, SecondaryOutcomeDescription, OtherOutcomeDescription, OutcomeMeasureDescription, and OutcomeMeasurePopulationDescription — so a term appearing only in outcome prose still matches.',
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
        'Advanced filter using AREA[FieldName]value syntax. Examples: "AREA[StudyType]INTERVENTIONAL", "AREA[EnrollmentCount]RANGE[100, 1000]", "AREA[Phase]PHASE2 AND AREA[StudyType]INTERVENTIONAL", "(AREA[Phase]PHASE3 OR AREA[Phase]PHASE4) AND AREA[StudyType]INTERVENTIONAL". AND/OR/NOT join complete AREA[FieldName]value expressions; parentheses group them. Call clinicaltrials_get_field_definitions to find AREA[]-compatible field names. A field name — a record field, an index-only piece such as NumLocations, or a search area such as ConditionSearch — that differs from the spelling AREA[] accepts only by case (AREA[overallstatus]) is corrected before the request, here and in the query parameters, and searchCriteria shows the expression as sent. Write each date in RANGE[] as yyyy-MM-dd: a date with slashes is read month first (MM/dd/yyyy), and one not on the calendar is rejected.',
      ),
    geoFilter: z
      .string()
      .optional()
      .describe(
        `Geographic proximity filter. Format: distance(lat,lon,radius), where radius carries a \`mi\` or \`km\` suffix — e.g. "distance(47.6062,-122.3321,50mi)" for studies within 50 miles of Seattle. Spaces, letter case, and spelled-out units (100 miles, 160 kilometers) are accepted and sent in that form. The unit is required: a radius with no unit is rejected, as are any other unit, a non-positive radius, a latitude outside [-90, 90], and a longitude outside [-180, 180]. No two points on Earth lie more than 12,451 mi (20,039 km) apart, so a larger radius is sent as 12451mi (20039km), which reaches the same sites; searchCriteria.geoFilter shows the value sent and the notice says so.`,
      ),
    includeUnknownEnrollment: z
      .boolean()
      .default(false)
      .describe(
        'Include studies whose EnrollmentCount is the upstream "unknown" sentinel (99999999). Excluded by default — the sentinel pollutes RANGE[N, MAX] queries. Set true for data-quality audits.',
      ),
    groupBy: z
      .union([
        z.string().describe('A single field name.'),
        z.array(z.string()).describe('Several field names, each ranked on its own.'),
      ])
      .optional()
      .describe(
        `Field(s) to break the matching studies down by, up to ${GROUPING_MAX_FIELDS}, such as LeadSponsorName, LocationCountry, StartDate, Phase, or ConditionMeshTerm. Each is ranked on its own by how many studies hold each value; fields are never combined. One reading of the studies serves every field named, so name them in one call. At most ${MAX_STUDIES} studies may match, holding at most ${MAX_VALUES} distinct values. Takes a leaf piece of the study record holding a name, category, age, yes/no value, or date (grouped by year), not free text, a number, an NCT ID, or coordinates. A study counts once per distinct value. Values are as registered: spellings that differ only in letter case are merged, the several names of one company or drug are not. A study-site field counts every site of a matching study, not only those in the place searched for.`,
      ),
    groupLimit: z
      .number()
      .int()
      .min(1)
      .default(25)
      .describe(
        'Most values listed per groupBy field; no upper limit. The studies are read again on each call, so ask for as many as you need at once.',
      ),
  }),

  output: z.object({
    totalCount: z.number().describe('Total studies matching the query/filters.'),
    breakdowns: z
      .array(
        z
          .object({
            field: z.string().describe('Piece name of the field grouped by.'),
            interval: z
              .literal('year')
              .optional()
              .describe('Present for a date field, whose values are calendar years.'),
            multiValued: z
              .literal(true)
              .optional()
              .describe(
                'Present when one study can hold several values, so counts can sum above totalCount.',
              ),
            distinctValues: z.number().describe('Distinct values among the matching studies.'),
            missingCount: z.number().describe('Matching studies that hold no value.'),
            otherCount: z
              .number()
              .describe(
                'Matching studies whose every value is outside groups. 0 when groups lists them all.',
              ),
            groups: z
              .array(
                z
                  .object({
                    value: z.string().describe('The value as registered, or the year.'),
                    count: z
                      .number()
                      .describe(
                        'Matching studies that hold it. A filter on the value, such as AREA[Condition]"Obesity", also matches synonyms and longer names, so it can count more.',
                      ),
                  })
                  .describe('A value and its study count.'),
              )
              .describe(
                'The values held by the most studies, up to groupLimit: most first and ties in alphabetical order, capitals before lowercase, or for a date in year order.',
              ),
          })
          .describe('The matching studies by one field.'),
      )
      .optional()
      .describe('One entry per groupBy field. Absent without groupBy.'),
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
        'Recovery guidance when totalCount is 0 — suggests how to broaden the query or filters. At any count, it says when a query parameter holding only NCT IDs made ClinicalTrials.gov ignore the filters, names each accented word sent without its unaccented spelling, which can match different studies, and says when the geoFilter radius was past 12,451 mi (20,039 km) and sent at that cap. With groupBy, it says when a field has more values than were listed, and when a site field counts sites outside the place searched for.',
      ),
  },

  enrichmentTrailer: {
    // Each value reads back as sent, so a content[]-only caller can replay it (#177).
    searchCriteria: { render: formatSearchCriteria },
  },

  async handler(rawInput, ctx) {
    // An exact '' is a form field left empty, read as omitted by every line
    // below. Any other blank is a value the caller meant to send: a whitespace
    // query constrains nothing and would return the size of the whole registry
    // as if it were the answer to the caller's question, and a whitespace
    // advancedFilter splices a blank term into a joined boolean expression.
    // Reject in the handler — a schema-only rejection surfaces as a bare -32602
    // with no reason and no recovery hint.
    const input = omitEmptyStrings(rawInput);
    // Everything below, searchCriteria included, reads the text as it is sent.
    const texts = readQueryTexts(input);
    const statusFilter = normalizeStatusFilter(input.statusFilter);
    const phaseFilter = normalizePhaseFilter(input.phaseFilter);
    const groupBy = splitListEntries(toArray(input.groupBy));
    const blankParam =
      firstBlankParam({
        ...texts,
        geoFilter: input.geoFilter,
      }) ?? firstBlankListParam({ statusFilter, phaseFilter, groupBy });
    if (blankParam) {
      throw ctx.fail('blank_value', blankValueMessage(blankParam), { param: blankParam });
    }

    if (groupBy && groupBy.length > GROUPING_MAX_FIELDS) {
      throw ctx.fail(
        'field_invalid',
        `groupBy takes at most ${GROUPING_MAX_FIELDS} fields a call, and ${groupBy.length} were given.`,
        {
          recovery: {
            hint: `Name up to ${GROUPING_MAX_FIELDS} fields a call, and the rest in further calls.`,
          },
        },
      );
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
    const givenGeo = input.geoFilter && normalizeGeoFilter(input.geoFilter);
    const cappedGeo = givenGeo ? capGeoFilterRadius(givenGeo) : undefined;
    const geoFilter = cappedGeo?.geoFilter ?? givenGeo;

    // Upstream answers a blank RANGE[] side across five parser errors without
    // naming MIN/MAX, and reads an impossible lower bound as a later date that
    // answers another question, so both are refused before any request.
    const rangeRejection = blankRangeSideRejection(texts) ?? impossibleDateRejection(texts);
    if (rangeRejection) {
      const { param, value, message, hint, literals } = rangeRejection;
      throw ctx.fail(
        'query_parse_error',
        message,
        { param, value, recovery: { hint } },
        { literals },
      );
    }

    const service = getClinicalTrialsService();
    // What is sent is also what searchCriteria echoes.
    const essie = await sentQueryTexts(texts, () => service.getAreaIndex(ctx), ctx.log);
    const groupFields = groupBy && (await service.resolveGroupFields(groupBy, ctx));
    const params = {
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
    };
    const result: { breakdowns?: FieldBreakdown[]; totalCount: number } = groupFields
      ? await service.groupStudies(params, groupFields, input.groupLimit, ctx)
      : { totalCount: await service.countStudies(params, ctx) };
    const { breakdowns = [], totalCount } = result;
    ctx.log.info('Count completed', { totalCount });

    const { advancedFilter, ...queries } = essie;
    const criteria: Record<string, unknown> = { ...queries };
    // The canonical status and phase values actually sent, in the caller's scalar/list shape.
    if (statusFilter) criteria.statusFilter = inCallerShape(input.statusFilter, statusFilter);
    if (phaseFilter) criteria.phaseFilter = inCallerShape(input.phaseFilter, phaseFilter);
    if (advancedFilter) criteria.advancedFilter = advancedFilter;
    if (geoFilter) criteria.geoFilter = geoFilter;
    // Flag the default unknown-enrollment exclusion (EnrollmentCount=99999999),
    // mirroring search_studies — otherwise a count silently differs from an
    // unfiltered /stats total with no signal that a filter was applied.
    if (!input.includeUnknownEnrollment) criteria.sentinelFilterActive = true;

    if (Object.keys(criteria).length > 0) ctx.enrich({ searchCriteria: criteria });
    // Broader terms or fewer filters cannot help a lookup by ID, which none of
    // the other criteria took part in. The radius cap closes whatever is said.
    const idLookup = idLookupNotice(
      essie,
      Boolean(statusFilter || phaseFilter || geoFilter),
      'To apply the filters as well, put the IDs in query in parentheses, as in (NCT00000102).',
    );
    const notice = [
      totalCount === 0 && !idLookup ? 'Try broader search terms or fewer filters.' : undefined,
      idLookup,
      accentNotice(essie),
      cappedGeo && radiusCapNotice('The geoFilter radius', cappedGeo.unit),
      ...breakdownNotices(breakdowns, input.groupLimit, searchesByPlace(essie, geoFilter)),
    ].filter((sentence) => sentence !== undefined);
    if (notice.length > 0) ctx.enrich.notice(notice.join(' '));

    return result;
  },

  format: ({ breakdowns = [], totalCount }) => {
    const total = `${countLabel(totalCount, 'study matches', 'studies match')} the specified criteria.`;
    const sections = breakdowns.map((b) => {
      const facts = [
        `${countLabel(b.distinctValues, b.interval ?? 'distinct value')}, ${b.groups.length} listed`,
        `${countLabel(b.otherCount, 'study', 'studies')} with none of the listed values`,
        `${countLabel(b.missingCount, 'study', 'studies')} with no value`,
        ...(b.multiValued ? ['multi-valued, so a study can count in several groups'] : []),
      ];
      const rows = b.groups.map(({ count, value }) => `| ${inlineText(value)} | ${count} |`);
      const table =
        rows.length > 0
          ? `\n\n| ${b.interval ?? 'value'} | studies |\n|:--|--:|\n${rows.join('\n')}`
          : '';
      return `**${b.field}**: ${facts.join('; ')}.${table}`;
    });
    return [{ type: 'text', text: [total, ...sections].join('\n\n') }];
  },
});
