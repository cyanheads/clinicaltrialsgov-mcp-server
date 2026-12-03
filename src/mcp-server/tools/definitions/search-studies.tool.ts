/**
 * @fileoverview Search clinical trial studies from ClinicalTrials.gov.
 * @module mcp-server/tools/definitions/search-studies.tool
 */

import { tool, z } from '@cyanheads/mcp-ts-core';
import { JsonRpcErrorCode } from '@cyanheads/mcp-ts-core/errors';
import { UPSTREAM_MAX_PAGE_SIZE } from '@/config/server-config.js';
import {
  getClinicalTrialsService,
  type ProjectionClass,
} from '@/services/clinical-trials/clinical-trials-service.js';
import { normalizeAreaNames } from '@/services/clinical-trials/field-search.js';
import type { RawStudyShape, StudyLocation } from '@/services/clinical-trials/types.js';
import { nctIdSchema } from '../utils/_schemas.js';
import {
  formatRemainingStudyFields,
  formatSearchCriteria,
  oneLine,
  UNCAPPED_FIELDS,
} from '../utils/format-helpers.js';
import {
  capGeoFilterRadius,
  describeGeoFilterRejection,
  haversineMi,
  type LocationWithDistance,
  parseGeoFilterCenter,
  radiusCapNotice,
  roundMi,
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
  splitListEntries,
  toArray,
} from '../utils/query-helpers.js';
import { RECOVERY_HINTS } from '../utils/recovery-hints.js';

/**
 * Hard ceiling on `nctIds` entries, repeats included — counted on what the
 * caller sent, against absurd input. One request carries far fewer (the
 * service fits the list to the upstream URL limit and defers the rest), so the
 * ceiling also bounds the `deferredNctIds` echo.
 *
 * Enforced by a root-level check rather than `.max()` on the array arm, which
 * carries it only as advertised `maxItems`. The framework undoes a stringified
 * list only when the repaired call validates, and an issue at `nctIds` refuses
 * that repair, so the caller would be told about the call as sent — a string
 * failing the single-ID format. Raised at the root, the issue leaves the
 * repair standing and every input shape reports the same ceiling rejection.
 */
const NCT_ID_ENTRY_CEILING = 1000;

/**
 * Most studies one page carries when `fields` reaches into posted results, or
 * cannot be checked for them (#198), unless the server's own cap is lower. A
 * typical results-bearing record is ~30 KB and a heavy one runs past 1 MB, so
 * ten typical records render about 1 MB per surface, where a page of 200 heavy
 * ones built a response too large for Node to serialize.
 */
const RESULTS_PAGE_CAP = 10;

/**
 * Most studies one page carries when `fields` names the protocol section
 * itself and nothing that takes the results cap (#199), unless the server's
 * own cap is lower. A typical page of 200 protocol sections renders 2.0–2.6 MB
 * per surface, and 75 render 0.8–0.9 MB, near the 1 MB the results cap is
 * sized to. Its modules and leaves keep the server's cap: the largest module,
 * OutcomesModule, renders at most 0.69 MB at 200.
 */
const PROTOCOL_PAGE_CAP = 75;

/** The cap each projection class earns before the server's own; `other` earns none. */
const PROJECTION_PAGE_CAP = {
  other: Number.POSITIVE_INFINITY,
  protocol: PROTOCOL_PAGE_CAP,
  results: RESULTS_PAGE_CAP,
  unclassifiable: RESULTS_PAGE_CAP,
} satisfies Record<ProjectionClass, number>;

/**
 * Which cap a page is served under: the server's own, or the one its `fields`
 * list earns where that is lower — the results cap for a list that reaches
 * into posted results or that the field metadata could not check, the
 * protocol cap for one that names the protocol section.
 */
type PageCapBasis = Exclude<ProjectionClass, 'other'> | 'server';

/** The notice on a page served at `cap` studies in place of the `requested` pageSize. */
function pageCapNotice(requested: number, cap: number, shown: number, basis: PageCapBasis): string {
  const held = `${shown} ${shown === 1 ? 'study' : 'studies'}`;
  switch (basis) {
    case 'server':
      return `Requested pageSize ${requested} is above this server's per-page cap of ${cap}, so this page holds ${held}. Pass nextPageToken to continue.`;
    case 'protocol':
      return `Requested pageSize ${requested} is above this server's per-page cap of ${cap} for fields that name ProtocolSection, so this page holds ${held}. Pass nextPageToken to continue.`;
    case 'results':
      return `Requested pageSize ${requested} is above this server's per-page cap of ${cap} for fields that name ResultsSection or a module or group under it, so this page holds ${held}. Pass nextPageToken to continue.`;
    case 'unclassifiable':
      return `Requested pageSize ${requested} is above this server's per-page cap of ${cap} for fields it could not check for results groups (the field metadata could not be read), so this page holds ${held}. Pass nextPageToken to continue.`;
  }
}

/**
 * The notice sentence for a geoFilter page whose `fields` reach the sites
 * without LocationGeoPoint, when the request had no room for the service to add
 * it: the sites are not re-ranked (#217).
 */
const SITES_ORDER_NOTICE =
  'Sites keep registration order without distanceMi: sorting them by distance needs LocationGeoPoint, which fields does not name, and adding it would run the request past the length ClinicalTrials.gov accepts. Name fewer fields, or shorten the query or filter text, to make room.';

/**
 * Dot-notation prefixes already rendered by the search formatter, named at the
 * leaf the dedicated renderers actually emit.
 *
 * Excluding a whole subtree here drops every leaf under it from the field-dump
 * fallback, so a subtree the renderers cover only partly lost the rest —
 * `enrollmentInfo.type`, `leadSponsor.class`, `locations[].zip` and
 * `locations[].contacts[]` survived in structuredContent but never reached
 * content[], even when the caller named them in `fields`. Leaf-level prefixes
 * route everything the renderers skip back through the shared fallback, which
 * already carries the array-entry attribution and label widening those leaves
 * need. Array indices sit outside the dotted path, so one entry here covers
 * every entry of `locations[]`.
 */
const SEARCH_RENDERED = new Set([
  'protocolSection.identificationModule.nctId',
  'protocolSection.identificationModule.briefTitle',
  'protocolSection.statusModule.overallStatus',
  'protocolSection.designModule.phases',
  'protocolSection.designModule.enrollmentInfo.count',
  'protocolSection.sponsorCollaboratorsModule.leadSponsor.name',
  'protocolSection.conditionsModule.conditions',
  'protocolSection.contactsLocationsModule.locations.facility',
  'protocolSection.contactsLocationsModule.locations.city',
  'protocolSection.contactsLocationsModule.locations.state',
  'protocolSection.contactsLocationsModule.locations.country',
  'protocolSection.contactsLocationsModule.locations.status',
  'protocolSection.contactsLocationsModule.locations.geoPoint',
  'protocolSection.contactsLocationsModule.locations.distanceMi',
]);

/**
 * When a geoFilter is active, re-rank each study's `locations[]` by proximity to
 * the filter center so the matched site leads instead of the upstream-order first
 * entry — mirroring get_study_record's nearLocation → distanceMi annotation.
 * Sites with a geoPoint are sorted nearest-first and annotated with distanceMi,
 * rounded to the one decimal content[] renders so both surfaces carry the same
 * number; the exact distance decides the order. Sites without coordinates are
 * preserved at the end (re-rank only, never filter). `dropGeoPoint` takes the
 * coordinates off each site once measured, when the server added them to the
 * caller's `fields` for this sort. Mutates each study's locations array in
 * place.
 */
function reRankLocationsByProximity(
  studies: RawStudyShape[],
  center: { lat: number; lon: number },
  dropGeoPoint: boolean,
): void {
  for (const study of studies) {
    const locationsModule = study.protocolSection?.contactsLocationsModule;
    const locations = locationsModule?.locations;
    if (!locationsModule || !locations?.length) continue;
    const withGeo = locations
      .filter(
        (l): l is StudyLocation & { geoPoint: { lat: number; lon: number } } => l.geoPoint != null,
      )
      .map((site) => ({ site, exactMi: haversineMi(center, site.geoPoint) }))
      .sort((a, b) => a.exactMi - b.exactMi)
      .map(({ site, exactMi }) => {
        const distanceMi = roundMi(exactMi);
        if (!dropGeoPoint) return { ...site, distanceMi };
        const { geoPoint: _measured, ...unplaced } = site;
        return { ...unplaced, distanceMi };
      });
    const withoutGeo = locations.filter((l) => l.geoPoint == null);
    locationsModule.locations = [...withGeo, ...withoutGeo];
  }
}

/** The lead/nearest site of a study, bounded to the fields the formatter renders. */
interface NearestSite {
  city?: string;
  country?: string;
  distanceMi?: number;
  facility?: string;
  state?: string;
  /** The site's own recruitment status, verbatim from upstream; it can differ from the study's. */
  status?: string;
}

/**
 * The headline fields shared by the compact index projection and the
 * requested-fields renderer. Loosely optional (`| undefined`) so both a clean
 * projection and inline record reads (which yield explicit `undefined`) satisfy
 * it under exactOptionalPropertyTypes.
 */
interface StudyHeaderFields {
  briefTitle?: string | undefined;
  conditions?: string[] | undefined;
  enrollmentCount?: number | undefined;
  leadSponsor?: string | undefined;
  nctId?: string | undefined;
  overallStatus?: string | undefined;
  phases?: string[] | undefined;
}

/**
 * Compact per-study index projection returned when the caller passes no explicit
 * `fields`. It carries exactly what `format()` renders — no more — so a client
 * reading only `structuredContent` and one reading only `content[]` see the same
 * data. The full ~70KB record is intentionally NOT carried: search is an index.
 * Callers who need specific leaves at full fidelity pass `fields`; callers who
 * need one complete record use clinicaltrials_get_study_record.
 */
interface StudyIndexEntry extends StudyHeaderFields {
  /** Whether results are posted — clinicaltrials_get_study_results returns them only when true. */
  hasResults?: boolean;
  /** Bounded locations summary — the lead/nearest site plus the total site count. */
  locations?: { nearest?: NearestSite; total: number };
  /** `statusModule.primaryCompletionDateStruct.date`, as upstream sends it (YYYY-MM or YYYY-MM-DD). */
  primaryCompletionDate?: string;
  /** `statusModule.startDateStruct.date`, as upstream sends it (YYYY-MM or YYYY-MM-DD). */
  startDate?: string;
}

/** Pick the rendered subset of the lead/nearest site for the index projection. */
function pickNearest(loc: LocationWithDistance): NearestSite {
  const site: NearestSite = {};
  if (loc.facility != null) site.facility = loc.facility;
  if (loc.city != null) site.city = loc.city;
  if (loc.state != null) site.state = loc.state;
  if (loc.country != null) site.country = loc.country;
  if (loc.status != null) site.status = loc.status;
  if (loc.distanceMi != null) site.distanceMi = loc.distanceMi;
  return site;
}

/**
 * Project a full study record to the compact index entry the formatter renders.
 * Only keys with a value are set, mirroring the get-study `applyFilters()` /
 * `summarizeResults()` structural-projection style. With an active geoFilter the
 * handler has already re-ranked `locations[]`, so `locations[0]` is the nearest
 * matched site and its `distanceMi` rides along.
 */
function projectStudyIndex(study: RawStudyShape): Record<string, unknown> {
  const ps = study.protocolSection;
  const id = ps?.identificationModule;
  const design = ps?.designModule;
  const statusModule = ps?.statusModule;
  const entry: StudyIndexEntry = {};
  if (id?.nctId != null) entry.nctId = id.nctId;
  if (id?.briefTitle != null) entry.briefTitle = id.briefTitle;
  if (statusModule?.overallStatus != null) entry.overallStatus = statusModule.overallStatus;
  if (study.hasResults != null) entry.hasResults = study.hasResults;
  const startDate = statusModule?.startDateStruct?.date;
  if (startDate != null) entry.startDate = startDate;
  const primaryCompletionDate = statusModule?.primaryCompletionDateStruct?.date;
  if (primaryCompletionDate != null) entry.primaryCompletionDate = primaryCompletionDate;
  if (design?.phases?.length) entry.phases = design.phases;
  const enrollment = design?.enrollmentInfo?.count;
  if (enrollment != null) entry.enrollmentCount = enrollment;
  const sponsor = ps?.sponsorCollaboratorsModule?.leadSponsor?.name;
  if (sponsor != null) entry.leadSponsor = sponsor;
  const conditions = ps?.conditionsModule?.conditions;
  if (conditions?.length) entry.conditions = conditions;

  const locations = ps?.contactsLocationsModule?.locations as LocationWithDistance[] | undefined;
  if (locations?.length) {
    const lead = locations[0];
    const nearest = lead ? pickNearest(lead) : undefined;
    entry.locations = {
      total: locations.length,
      ...(nearest && Object.keys(nearest).length > 0 ? { nearest } : {}),
    };
  }
  // Fresh object literal — assignable to the opaque Record<string, unknown> the
  // output schema declares (mirrors get-study's `{ ...study }`).
  return { ...entry };
}

/**
 * Render the shared `- **NCT**: title [status]` headline + meta line.
 * `extraMeta` appends caller-specific segments to the meta line. Each of the
 * two lines is folded on its own, so registry text cannot add a third.
 */
function renderStudyHeaderLine(e: StudyHeaderFields, extraMeta: string[] = []): string {
  const nctId = e.nctId ?? 'Unknown';
  const titleStr = e.briefTitle ? `: ${e.briefTitle}` : '';
  const statusStr = e.overallStatus ? ` [${e.overallStatus}]` : '';
  const meta: string[] = [];
  if (e.phases?.length) meta.push(e.phases.join('/'));
  if (e.enrollmentCount != null) meta.push(`N=${e.enrollmentCount}`);
  if (e.leadSponsor) meta.push(e.leadSponsor);
  if (e.conditions?.length) meta.push(e.conditions.join(', '));
  meta.push(...extraMeta);
  const metaStr = meta.length ? `\n  ${oneLine(meta.join(' | '))}` : '';
  return `${oneLine(`- **${nctId}**${titleStr}${statusStr}`)}${metaStr}`;
}

/** Render one compact index entry (the default, no-`fields` search projection). */
function renderIndexEntry(entry: StudyIndexEntry): string[] {
  // `false` is data, not absence — it renders as "no results"; an absent flag renders nothing.
  const indexMeta: string[] = [];
  if (entry.hasResults != null) indexMeta.push(entry.hasResults ? 'results posted' : 'no results');
  if (entry.startDate) indexMeta.push(`start ${entry.startDate}`);
  if (entry.primaryCompletionDate)
    indexMeta.push(`primary completion ${entry.primaryCompletionDate}`);
  const lines: string[] = [renderStudyHeaderLine(entry, indexMeta)];

  // Surface the study's site — the headline carries no location. With an active
  // geoFilter the projection's nearest site is annotated with distanceMi: lead
  // with it. Without one, show the lead registered site. Either way the site's
  // own status follows its place, as in the requested-fields site lines, and
  // the total site count discloses how many sites the full record holds. A site
  // naming no place still renders, so its status or distance never reaches
  // structuredContent alone.
  const near = entry.locations?.nearest;
  if (near) {
    const place =
      [near.facility, near.city, near.state, near.country].filter(Boolean).join(', ') ||
      '(unnamed site)';
    const statusNote = near.status ? ` [${near.status}]` : '';
    const total = entry.locations?.total ?? 0;
    if (near.distanceMi != null) {
      const totalStr = total > 1 ? ` of ${total} sites` : '';
      lines.push(
        oneLine(
          `  Nearest site: ${place}${statusNote} (${near.distanceMi.toFixed(1)} mi from geoFilter center${totalStr})`,
        ),
      );
    } else {
      const totalStr = total > 1 ? ` (1 of ${total} sites)` : '';
      lines.push(oneLine(`  Site: ${place}${statusNote}${totalStr}`));
    }
  }
  return lines;
}

/**
 * Render the place, status and distance of every site in a requested-`fields`
 * study. The field-dump fallback dedups object-array leaves by label (so it
 * would collapse these to the lead site), which is why the loop is dedicated;
 * the leaves it emits are the ones SEARCH_RENDERED suppresses. Every other
 * location leaf — `zip`, `contacts[]`, anything upstream adds — flows through
 * the fallback, which attributes it to its own site. Mirrors get-study's
 * Locations loop.
 */
function renderSiteLines(locations: LocationWithDistance[]): string[] {
  const lines = [`  Locations (${locations.length}):`];
  for (const loc of locations) {
    const place = [loc.facility, loc.city, loc.state, loc.country].filter(Boolean).join(', ');
    const statusNote = loc.status ? ` [${loc.status}]` : '';
    const distNote = loc.distanceMi != null ? ` (${loc.distanceMi.toFixed(1)} mi)` : '';
    const geoNote = loc.geoPoint ? ` @${loc.geoPoint.lat},${loc.geoPoint.lon}` : '';
    lines.push(oneLine(`    - ${place || '(unnamed site)'}${statusNote}${distNote}${geoNote}`));
  }
  return lines;
}

/**
 * Render a study when the caller passed explicit `fields` — the record is the
 * upstream projection (just the requested leaves), carried at full fidelity in
 * structuredContent. Renders the standard index line, every requested site
 * distinctly, then the remaining requested leaves via the field dump with the
 * truncation cap lifted, so content[] mirrors the record leaf-for-leaf.
 */
function renderRequestedFieldsStudy(study: Record<string, unknown>): string[] {
  const s = study as RawStudyShape;
  const ps = s.protocolSection;
  const lines: string[] = [
    renderStudyHeaderLine({
      nctId: ps?.identificationModule?.nctId,
      briefTitle: ps?.identificationModule?.briefTitle,
      overallStatus: ps?.statusModule?.overallStatus,
      phases: ps?.designModule?.phases,
      enrollmentCount: ps?.designModule?.enrollmentInfo?.count,
      leadSponsor: ps?.sponsorCollaboratorsModule?.leadSponsor?.name,
      conditions: ps?.conditionsModule?.conditions,
    }),
  ];

  const locations = ps?.contactsLocationsModule?.locations as LocationWithDistance[] | undefined;
  if (locations?.length) lines.push(...renderSiteLines(locations));

  // The caller opted into payload control, so render every remaining requested
  // leaf at full length — silently dropping or clipping any of them is the wrong
  // default. Lift both caps: maxLines so no leaf is omitted, maxValueLen so a long
  // primitive (e.g. a 543-char BriefSummary) reaches content[] intact, matching
  // structuredContent (#89).
  lines.push(...formatRemainingStudyFields(study, SEARCH_RENDERED, UNCAPPED_FIELDS));
  return lines;
}

export const searchStudies = tool('clinicaltrials_search_studies', {
  description: `Search for clinical trial studies from ClinicalTrials.gov. Supports full-text and field-specific queries, status/phase/geographic filters, pagination, sorting, and field selection. Returns a compact per-study index by default; pass the fields parameter to get specific leaves at full fidelity — full study records are ~70KB each.`,
  annotations: {
    readOnlyHint: true,
    idempotentHint: true,
    openWorldHint: true,
  },

  errors: [
    {
      reason: 'blank_value',
      code: JsonRpcErrorCode.ValidationError,
      when: 'A parameter was supplied with a blank, whitespace-only, or empty-list value. A fields or phaseFilter entry of only invisible format characters (zero-width space) is blank, and so is a phaseFilter entry of only quotes.',
      recovery: RECOVERY_HINTS.blank_value,
    },
    {
      reason: 'ids_not_found',
      code: JsonRpcErrorCode.NotFound,
      when: 'ClinicalTrials.gov refused an nctIds entry as malformed although it fits the NCT + 8 digits pattern (NCT00000000 is refused this way); data.invalid names the refused ID when upstream names it. A well-formed ID with no study is not this error: it matches no study.',
      recovery: RECOVERY_HINTS.ids_not_found,
      thrownBy: 'service',
    },
    {
      reason: 'field_invalid',
      code: JsonRpcErrorCode.ValidationError,
      when: 'A name in the fields parameter is not a field; an AREA[] expression names a field ClinicalTrials.gov does not recognize or cannot search by value — often a module or group such as LeadSponsor instead of a leaf piece such as LeadSponsorName; or a valid field sits where upstream refuses it: a study-level field, a search area, or a DISTANCE[] or RANGE[] term inside SEARCH[Location](…), RANGE[] on a field that is not a date, number, or age, or DISTANCE[] on any field but LocationGeoPoint.',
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
      reason: 'sort_invalid',
      code: JsonRpcErrorCode.ValidationError,
      when: 'sort is not FieldName:asc / FieldName:desc, names more than 2 fields, or names a field ClinicalTrials.gov does not recognize or does not sort on — only date and numeric fields sort, plus @relevance.',
      recovery: RECOVERY_HINTS.sort_invalid,
      thrownBy: 'service',
    },
    {
      reason: 'page_token_invalid',
      code: JsonRpcErrorCode.ValidationError,
      when: 'ClinicalTrials.gov rejected pageToken as malformed (not a token it issued), or as unresumable (issued before a data refresh, or altered after issue).',
      recovery: RECOVERY_HINTS.page_token_invalid,
      thrownBy: 'service',
    },
    {
      reason: 'request_too_long',
      code: JsonRpcErrorCode.ValidationError,
      when: 'The request URL runs past the length ClinicalTrials.gov accepts — long free-text queries, advancedFilter, or fields — or the other parameters leave no room for even one nctIds entry.',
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
   * beside the generic names callers reach for.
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
    limit: 'pageSize',
    max_results: 'pageSize',
  },

  input: z
    .object({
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
          `Filter by study status. Omit to search all statuses — an empty list is rejected, not treated as "no filter". Values: RECRUITING, COMPLETED, ACTIVE_NOT_RECRUITING, NOT_YET_RECRUITING, ENROLLING_BY_INVITATION, SUSPENDED, TERMINATED, WITHDRAWN, UNKNOWN, WITHHELD, NO_LONGER_AVAILABLE, AVAILABLE, APPROVED_FOR_MARKETING, TEMPORARILY_NOT_AVAILABLE.`,
        ),
      phaseFilter: z
        .union([
          z.string().describe('A single phase value.'),
          z.array(z.string()).describe('Multiple phase values (OR).'),
        ])
        .optional()
        .describe(
          'Filter by trial phase. Omit to search all phases — an empty list is rejected, not treated as "no filter". Values: EARLY_PHASE1, PHASE1, PHASE2, PHASE3, PHASE4, NA. Case and spacing variants ("Phase 3", "early phase 1", "Not Applicable") are accepted, and a list or a comma- or pipe-joined string matches any of the phases. Each entry must name a phase — put search expressions (OR, NOT, AREA[…]) in advancedFilter.',
        ),
      advancedFilter: z
        .string()
        .optional()
        .describe(
          `Advanced filter using AREA[FieldName]value syntax. Examples: "AREA[StudyType]INTERVENTIONAL", "AREA[EnrollmentCount]RANGE[100, 1000]", "AREA[Phase]PHASE2 AND AREA[StudyType]INTERVENTIONAL", "(AREA[Phase]PHASE3 OR AREA[Phase]PHASE4) AND AREA[StudyType]INTERVENTIONAL". "AREA[HasResults]true" restricts to studies with posted results. AND/OR/NOT join complete AREA[FieldName]value expressions; parentheses group them. Call clinicaltrials_get_field_definitions to find AREA[]-compatible field names. A field name — a record field, an index-only piece such as NumLocations, or a search area such as ConditionSearch — that differs from the spelling AREA[] accepts only by case (AREA[overallstatus]) is corrected before the request, here and in the query parameters, and searchCriteria shows the expression as sent.`,
        ),
      geoFilter: z
        .string()
        .optional()
        .describe(
          `Geographic proximity filter. Format: distance(lat,lon,radius), where radius carries a \`mi\` or \`km\` suffix — e.g. "distance(47.6062,-122.3321,50mi)" for studies within 50 miles of Seattle. The suffix is required: a radius with no unit is rejected, as are a non-positive radius, a latitude outside [-90, 90], and a longitude outside [-180, 180]. No two points on Earth lie more than 12,451 mi (20,039 km) apart, so a larger radius is sent as 12451mi (20039km), which reaches the same sites; searchCriteria.geoFilter shows the value sent and the notice says so. When set, each study's locations are re-sorted by proximity to the center so the nearest matched site leads, annotated with its distance in miles; the full location list is preserved. With fields that name site fields but not LocationGeoPoint, the sites are sorted too: when the field metadata can be read, the server requests LocationGeoPoint beside them for the sort and leaves it out of the result; when the request has no room for it, sites keep registration order and the notice says so.`,
        ),
      nctIds: z
        .union([
          nctIdSchema.describe('A single NCT ID.'),
          z
            .array(nctIdSchema)
            .meta({ maxItems: NCT_ID_ENTRY_CEILING })
            .describe(
              `Multiple NCT IDs (OR), at most ${NCT_ID_ENTRY_CEILING} entries counting repeats.`,
            ),
        ])
        .optional()
        .describe(
          `Filter to specific NCT IDs for batch lookups. Omit to search every study — an empty list is rejected, not treated as "no filter". Repeated IDs collapse to one, first occurrence kept. One request carries as many leading IDs as fit ClinicalTrials.gov's URL length limit beside the other parameters — about 560 when nothing else is set, fewer beside long queries or field lists — and the rest come back unqueried in deferredNctIds, in order, for a follow-up call; every page of a walk queries the same IDs. A list over ${NCT_ID_ENTRY_CEILING} entries, repeats included, is rejected. Supplying this lifts the default unknown-enrollment exclusion, so an ID you name is never filtered out of its own lookup.`,
        ),
      /**
       * A lone string is wrapped as a one-element list here, comma or not, so the
       * handler can split `"NCTId,BriefTitle"`; the framework's own lone-string
       * repair refuses a string holding a comma. A `[`-leading string is left for
       * the framework's stringified-array repair. The advertised schema stays
       * `type: array`.
       */
      fields: z
        .preprocess(
          (v) => (typeof v === 'string' && !v.trim().startsWith('[') ? [v] : v),
          z.array(z.string()),
        )
        .optional()
        .describe(
          `PascalCase piece names to return, leaves or groups (a group such as StatusModule returns all of its fields); strongly recommended since full records are ~70KB. Omit for the compact index projection — an empty list is rejected, not treated as omission. A comma- or pipe-joined entry ("NCTId,BriefTitle") is split into separate names, and a full path as clinicaltrials_get_field_definitions prints it ("protocolSection.statusModule.overallStatus") is sent as its piece name. Common leaves: NCTId, BriefTitle, BriefSummary, OverallStatus, Phase, LeadSponsorName, Condition. Call clinicaltrials_get_field_definitions with a concept query (e.g., "adverse events", "eligibility") to find the exact leaf for any concept. Naming ResultsSection, or a module or group under it (OutcomeMeasuresModule, AdverseEventsModule), caps the page at 10 studies, since one record with posted results can run past 1 MB; a leaf under it (OutcomeMeasureTitle) keeps the server's usual cap. Naming ProtocolSection caps the page at 75, since a page of 200 runs past 2 MB; a module or leaf under it (StatusModule, BriefTitle) keeps the server's usual cap. A list takes the lowest cap any of its names earns.`,
        ),
      sort: z
        .string()
        .optional()
        .describe(
          `Sort order. Format: FieldName:asc or FieldName:desc. E.g., "LastUpdatePostDate:desc", "EnrollmentCount:desc". Max 2 fields comma-separated. Only date and numeric fields sort — those whose clinicaltrials_get_field_definitions type is NormalizedDate, PartialDate, DateTimeMinutes, integer, long, or short — plus "@relevance", which ranks by match to the query; a bare "relevance" is sent as "@relevance". For "largest trials" queries, pair EnrollmentCount:desc with advancedFilter "AREA[StudyType]INTERVENTIONAL" — the top enrollment counts are observational registry/claims studies enrolling tens of millions. Enrollment counts are sponsor-reported and not validated upstream beyond the unknown-enrollment sentinel exclusion.`,
        ),
      pageSize: z
        .number()
        .int()
        .min(1)
        .default(10)
        .describe(
          `Results per page. Default 10; a larger value returns at most this server's per-page cap (200 unless the operator changed it; 10 when fields names ResultsSection or a module or group under it, or cannot be checked for one; otherwise 75 when it names ProtocolSection; the operator's cap when that is lower) and says so in truncated/shown/cap, with nextPageToken to page the rest. The cap sits below ClinicalTrials.gov's own page maximum of ${UPSTREAM_MAX_PAGE_SIZE} because full study records run to tens of KB each, and one with posted results can run past 1 MB.`,
        ),
      pageToken: z
        .string()
        .optional()
        .describe(
          "Pagination cursor: a previous response's nextPageToken, passed back unchanged with the same criteria. Tokens expire when ClinicalTrials.gov refreshes its data.",
        ),
      countTotal: z
        .boolean()
        .default(true)
        .describe('Include total study count in response. Only computed on the first page.'),
      includeUnknownEnrollment: z
        .boolean()
        .default(false)
        .describe(
          'Include studies whose EnrollmentCount is the upstream "unknown" sentinel (99999999). Excluded by default — the sentinel pollutes RANGE[N, MAX] queries and EnrollmentCount:desc sorts. Set true for data-quality audits or when targeting unknown-enrollment studies specifically.',
        ),
    })
    // The nctIds ceiling, at the root so a repaired stringified list reports it (see NCT_ID_ENTRY_CEILING).
    .check((ctx) => {
      const { nctIds } = ctx.value;
      if (!Array.isArray(nctIds) || nctIds.length <= NCT_ID_ENTRY_CEILING) return;
      ctx.issues.push({
        code: 'too_big',
        origin: 'array',
        maximum: NCT_ID_ENTRY_CEILING,
        inclusive: true,
        input: nctIds,
        path: [],
        message: `nctIds: Too big: expected at most ${NCT_ID_ENTRY_CEILING} entries, repeats included (received ${nctIds.length}). Each call queries as many distinct IDs as fit in one request and returns the rest in deferredNctIds; send a longer list across several calls.`,
      });
    }),

  output: z.object({
    studies: z
      .array(z.record(z.string(), z.unknown()))
      .describe(
        "Matching studies. By default each entry is a COMPACT index projection — nctId, briefTitle, overallStatus, phases, enrollmentCount, leadSponsor, conditions, hasResults, startDate and primaryCompletionDate (YYYY-MM or YYYY-MM-DD, as registered), and a bounded locations summary ({ total, nearest: { facility, city, state, country, status, distanceMi } }). nearest is the site closest to the geoFilter center, carrying distanceMi, or the lead registered site when no geoFilter is set; its status is that one site's own recruitment status, which can differ from the study's overallStatus, and is absent when the site publishes none. Keys the study does not publish are omitted — mirroring the rendered result, NOT the full ~70KB record. Pass the fields parameter to receive exactly the requested leaves at full fidelity instead (e.g. all locations). Fetch a full single record with clinicaltrials_get_study_record.",
      ),
    totalCount: z
      .number()
      .optional()
      .describe('Total matching studies (first page only when countTotal=true).'),
    nextPageToken: z
      .string()
      .optional()
      .describe(
        'Token for the next page. Absent when this response already carries every matching study; otherwise it mirrors the upstream cursor, which ClinicalTrials.gov emits whenever a page fills to pageSize — so on a continuation page a token can still lead to an empty page.',
      ),
    requestedFields: z
      .array(z.string())
      .optional()
      .describe(
        'Echo of the explicit fields parameter, with comma- or pipe-joined entries split into separate names and repeated names listed once — present only when the caller passed fields. Signals that studies carry the requested leaves at full fidelity (not the default compact index) and that the rendered truncation cap is lifted so all of them appear.',
      ),
    pageExhausted: z
      .boolean()
      .optional()
      .describe(
        'True when this call supplied a pageToken and the continuation page came back empty — the walk is finished and no further pages exist. Absent on every other response, including an empty first page, which is an unmatched search rather than exhausted pagination.',
      ),
    deferredNctIds: z
      .array(z.string())
      .optional()
      .describe(
        'IDs from nctIds that did not fit in one ClinicalTrials.gov request beside the other parameters, deduplicated, in first-occurrence order. Not queried — studies and totalCount cover only the IDs that went out; pass these as nctIds in a follow-up call with the same criteria. Every page of a walk defers the same IDs. Absent when every requested ID was queried.',
      ),
  }),

  // Agent-facing context — query echo and empty-result guidance, disjoint from output.
  enrichment: {
    searchCriteria: z
      .record(z.string(), z.unknown())
      .optional()
      .describe(
        'Echo of active query/filter criteria applied to this search, including sentinelFilterActive when the default unknown-enrollment exclusion is in effect. Present on every response.',
      ),
    notice: z
      .string()
      .optional()
      .describe(
        'Recovery guidance when no studies matched — echoes the constraint and suggests how to broaden, and names nctIds as part of the unmatched criteria when an ID list was supplied. On a page cut to a per-page cap, states the requested and served page sizes and which cap applied, and points at nextPageToken. On a geoFilter page of studies whose fields reach the sites without LocationGeoPoint, when the request had no room to add it, a sentence says the sites keep registration order without distanceMi. When the geoFilter radius was past 12,451 mi (20,039 km), a closing sentence says it was sent at that cap, on every page. Otherwise absent on other pages with results, and on an exhausted continuation page, where the cohort already matched and there is nothing to broaden.',
      ),
    truncated: z
      .boolean()
      .optional()
      .describe(
        "True when pageSize was above the per-page cap this page was served under — the server's, 10 for fields that name ResultsSection or a group under it or cannot be checked for one, or 75 for fields that name ProtocolSection — and this page filled to the cap with a nextPageToken. Without a total to check against (countTotal: false, or a continuation page), that next page can be empty. Absent otherwise.",
      ),
    shown: z
      .number()
      .int()
      .nonnegative()
      .optional()
      .describe('Studies on this page when truncated is true.'),
    cap: z
      .number()
      .int()
      .positive()
      .optional()
      .describe(
        "The per-page cap this page was served under, in place of the requested pageSize, when truncated is true: the server's own, 10 for fields that name ResultsSection or a group under it or cannot be checked for one, or 75 for fields that name ProtocolSection (the server's own when lower). The notice says which.",
      ),
  },

  enrichmentTrailer: {
    // Each value reads back as sent, so a content[]-only caller can replay it (#177).
    searchCriteria: { render: formatSearchCriteria },
  },

  async handler(input, ctx) {
    // A supplied-but-blank value is not an omitted one: buildSearchQuery drops
    // falsy values, so a blank query would widen the search to the entire
    // registry, an empty `nctIds` list would drop `filter.ids` and answer an
    // ID-scoped question with that same whole registry, and an empty `fields`
    // list would silently fall back to the default projection. The constraint
    // strings fail both ways — '' is falsy and dropped, while ' ' is truthy and
    // forwarded, splicing a blank term into a joined boolean expression
    // (advancedFilter) or sending upstream a whitespace value it can only
    // reject (geoFilter, sort). Every list arm here judges `[]` in the handler
    // rather than at the schema: a schema-only rejection runs before the
    // handler and surfaces as a bare -32602 with no reason and no recovery
    // hint, leaving the declared blank_value contract unreachable for exactly
    // the input form it names. List entries are split on `,`/`|` before the
    // check, so `[","]` is judged blank rather than as a field named ",".
    const fields = splitListEntries(input.fields);
    const statusFilter = normalizeStatusFilter(input.statusFilter);
    const phaseFilter = normalizePhaseFilter(input.phaseFilter);
    // Repeats collapse in first-occurrence order: one only lengthens the
    // request, costing a distinct ID its room in it.
    const filterIds = input.nctIds === undefined ? undefined : [...new Set(toArray(input.nctIds))];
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
        sort: input.sort,
        pageToken: input.pageToken,
      }) ?? firstBlankListParam({ fields, statusFilter, phaseFilter, nctIds: filterIds });
    if (blankParam) {
      throw ctx.fail('blank_value', blankValueMessage(blankParam), { param: blankParam });
    }

    // Each phase entry is interpolated into AREA[Phase]<entry>, so one that is
    // not a phase value would reach upstream as a search expression — and an
    // OR / NOT / AREA[] clause there widens the cohort instead of failing.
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

    // Validate the geo expression before spending a round trip on it.
    // ClinicalTrials.gov answers a unit-less radius with a near-empty 200 (read
    // as metres), a zero radius with a 500 through the whole retry budget, and an
    // out-of-range coordinate with an unclassifiable 400 — so three ordinary
    // input mistakes reached the caller as a near-empty cohort, a service outage,
    // and a reason-less validation error respectively. Handler-level, like the
    // blank check above: a schema-level constraint is classified InvalidParams
    // before the handler runs, where the declared geo_invalid contract and its
    // recovery hint are unreachable.
    if (input.geoFilter) {
      const geoRejection = describeGeoFilterRejection(input.geoFilter);
      if (geoRejection) {
        throw ctx.fail('geo_invalid', geoRejection);
      }
    }
    // A radius past every distance on Earth reaches the same sites as the cap,
    // and upstream refuses one too large to hold in meters, so the value sent,
    // and echoed, carries the cap; the notice says so (#211).
    const cappedGeo = input.geoFilter ? capGeoFilterRadius(input.geoFilter) : undefined;
    const geoFilter = cappedGeo?.geoFilter ?? input.geoFilter;
    const radiusCap = cappedGeo && radiusCapNotice('The geoFilter radius', cappedGeo.unit);

    // An ID-targeted lookup must never silently filter the caller's selection,
    // so supplying nctIds lifts the default unknown-enrollment exclusion — the
    // rule getStudiesBatch and find_eligible already follow. Without it, an
    // explicit ID filter answered "no such study" for any study that publishes
    // no EnrollmentCount, while get_study_record returned it. Keyed on the
    // filter actually reaching upstream, matching buildSearchQuery's own test.
    const includeUnknownEnrollment = input.includeUnknownEnrollment || Boolean(filterIds?.length);

    const service = getClinicalTrialsService();
    // Upstream matches AREA[] field names case-sensitively; a name that misses
    // only by case is corrected here, in the caller's own text, so it is what
    // gets sent, what the ID fit measures, and what searchCriteria echoes.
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
    // The per-call page cap applies to this caller-facing page only, and is
    // the one bound on pageSize: the schema sets no maximum above it. A fields
    // list takes the cap its projection earns when that is the lower one: the
    // results cap where it reaches into posted results or the field metadata
    // cannot check it, the protocol cap where it names the protocol section.
    // A tie goes to the server's cap and notice. The capped size goes upstream
    // as the page size, so nextPageToken continues at it.
    const projection = fields?.length ? await service.classifyProjection(fields, ctx) : 'other';
    const projectionCap = PROJECTION_PAGE_CAP[projection];
    const capBasis: PageCapBasis =
      projection === 'other' || service.maxPageSize <= projectionCap ? 'server' : projection;
    const pageCap = Math.min(service.maxPageSize, projectionCap);
    // The proximity re-rank below reads each site's coordinates, so under a
    // geoFilter the service adds LocationGeoPoint to a fields list that reaches
    // the sites without it, when the request has room, and says whether it did.
    const geoCenter = parseGeoFilterCenter(geoFilter);
    // The service sends the leading IDs that fit one request and names the rest;
    // the same criteria fit the same IDs on every page of a walk.
    const {
      deferredIds = [],
      siteGeoPoint,
      ...result
    } = await service.searchStudies(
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
        filterIds,
        filterAdvanced: buildAdvancedFilter(phaseFilter, essie.advancedFilter),
        fields,
        sort: input.sort,
        countTotal: input.countTotal,
        pageSize: Math.min(input.pageSize, pageCap),
        pageToken: input.pageToken,
        includeUnknownEnrollment,
        addSiteGeoPoint: geoCenter !== undefined,
      },
      ctx,
    );
    const queriedIds = filterIds?.slice(0, filterIds.length - deferredIds.length);
    ctx.log.info('Search completed', {
      count: result.studies.length,
      totalCount: result.totalCount,
      deferredIds: deferredIds.length,
    });

    // With an active geoFilter, lead each study with its matched (nearest) site:
    // upstream returns locations in registration order, so the first entry is
    // often a far-away site and the filter reads as broken. Re-rank only — the
    // full locations[] set is preserved. Coordinates the service added leave
    // every site once measured, before either surface renders, so the caller
    // gets the fields it named plus distanceMi.
    if (geoCenter) {
      reRankLocationsByProximity(
        result.studies as RawStudyShape[],
        geoCenter,
        siteGeoPoint === 'added',
      );
    }

    // Echo the applied search criteria on every response (not only empty ones)
    // so agents can confirm which filters were actually in effect when a result
    // set is smaller than expected. sentinelFilterActive flags the default
    // unknown-enrollment exclusion, which silently drops EnrollmentCount=99999999
    // studies from RANGE/EnrollmentCount:desc queries. Query and advancedFilter
    // text is echoed as sent, AREA[] name corrections included.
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
    // The IDs actually queried — deferred ones are named in deferredNctIds instead.
    if (queriedIds) criteria.nctIds = inCallerShape(input.nctIds, queriedIds);
    // Reports the exclusion that actually ran, so it stays absent on the
    // ID-targeted path where the override lifted it.
    if (!includeUnknownEnrollment) criteria.sentinelFilterActive = true;
    if (Object.keys(criteria).length > 0) ctx.enrich({ searchCriteria: criteria });

    // An empty continuation page is pagination finishing, not a search failing.
    // Upstream offers nothing to tell the two apart — an exhausted page carries
    // neither totalCount nor nextPageToken — so whether this call itself
    // supplied a cursor is the only available signal, and no look-ahead request
    // or cross-call state is needed to read it.
    const pageExhausted = input.pageToken !== undefined && result.studies.length === 0;

    // The sentences that close whichever notice this page carries, the radius
    // cap last (#153's rule): on a page of studies whose sites the request had
    // no room to fetch coordinates for, that they keep registration order; then
    // the radius cap.
    const closing = [
      siteGeoPoint === 'no_room' && result.studies.length > 0 ? SITES_ORDER_NOTICE : undefined,
      radiusCap,
    ].filter((sentence) => sentence !== undefined);

    // Recovery guidance only when nothing matched. Withheld on an exhausted
    // continuation: that cohort already matched on earlier pages, so telling
    // the caller to broaden the query misreads finished pagination as failure.
    const noMatch = result.studies.length === 0 && !pageExhausted;
    if (noMatch) {
      const hasQuery =
        input.query ||
        input.conditionQuery ||
        input.interventionQuery ||
        input.titleQuery ||
        input.outcomeQuery ||
        input.sponsorQuery;
      const hasFilter =
        input.statusFilter ||
        input.phaseFilter ||
        input.advancedFilter ||
        input.geoFilter ||
        input.locationQuery;

      const noticeParts: string[] = [];
      if (hasQuery && hasFilter)
        noticeParts.push('Try removing filters to broaden results, or use broader search terms.');
      else if (hasQuery) noticeParts.push('Try broader or alternative search terms.');
      else if (hasFilter) noticeParts.push('Try removing or broadening filters.');
      if (input.statusFilter)
        noticeParts.push(
          'Remove statusFilter to include studies in all statuses (completed, terminated, etc.).',
        );
      if (input.phaseFilter) noticeParts.push('Remove phaseFilter to include all trial phases.');

      // An ID list is a third kind of constraint, and the broadening advice
      // above covers neither of its failure modes. Upstream answers a
      // well-formed but unregistered ID with an empty 200, so nothing upstream
      // distinguishes "no such study" from "the study exists but the other
      // criteria excluded it" — and settling that costs a request this handler
      // does not make. So the ID-only case points at the two tools that resolve
      // an ID directly, and the combined case names the combination without
      // asserting anything about whether the IDs exist.
      if (filterIds?.length) {
        noticeParts.push(
          hasQuery || hasFilter
            ? 'The nctIds filter combined with the other search criteria matched no study — the ID(s) may not exist, or the other criteria may have excluded them. Drop the other filters and query terms to check the ID(s) alone.'
            : 'The listed NCT ID(s) matched no study. Verify each ID at clinicaltrials.gov, or confirm a single ID with clinicaltrials_get_study_record — a previous (alias) ID resolves to its canonical study through clinicaltrials_get_study_results.',
        );
      }

      noticeParts.push(...closing);
      if (noticeParts.length > 0) ctx.enrich.notice(noticeParts.join(' '));
    }

    // Bound structuredContent to what format() renders. Without explicit fields,
    // search is an index: project each study to the compact entry (rendered
    // summary + a bounded nearest-site/total-count locations summary) so a
    // content[]-only client and a structuredContent client see the same data,
    // not a full ~70KB record in one channel and a summary in the other. With
    // explicit fields the caller opted into a projection — upstream already
    // trimmed each record to the requested leaves, so those flow through at full
    // fidelity and format() renders all of them.
    const studies: Record<string, unknown>[] = fields?.length
      ? result.studies
      : (result.studies as RawStudyShape[]).map(projectStudyIndex);

    // Upstream emits nextPageToken whenever a page fills to pageSize, without
    // looking ahead — so a first page that already holds every match still gets
    // a cursor whose next page is empty, and both channels then promise more
    // results (#98). Drop it only where exhaustion is provable: a fresh search
    // (no incoming pageToken) whose computed totalCount this page already
    // covers. A continuation page is out of reach — totalCount is first-page
    // only and the upstream cursor is opaque, so there is no consumed count to
    // compare against, and firing there would strand real results.
    const { nextPageToken, ...page } = result;
    const exhausted =
      input.pageToken === undefined &&
      result.totalCount !== undefined &&
      result.studies.length >= result.totalCount;
    const servedToken = nextPageToken !== undefined && !exhausted ? nextPageToken : undefined;

    // The cap withheld studies only when the caller asked past it and a next
    // page remains; a page the match set ran out on lost nothing to the cap.
    // A capped page holds at least one study, so this notice and the no-match
    // notice above never both fire.
    if (input.pageSize > pageCap && servedToken !== undefined) {
      const shown = result.studies.length;
      const pageCapped = pageCapNotice(input.pageSize, pageCap, shown, capBasis);
      ctx.enrich.truncated({ shown, cap: pageCap, guidance: [pageCapped, ...closing].join(' ') });
    } else if (closing.length > 0 && !noMatch) {
      // No other notice applies to this page, so the closing sentences stand alone.
      ctx.enrich.notice(closing.join(' '));
    }

    return {
      ...page,
      studies,
      ...(servedToken !== undefined ? { nextPageToken: servedToken } : {}),
      ...(fields?.length ? { requestedFields: fields } : {}),
      ...(pageExhausted ? { pageExhausted } : {}),
      ...(deferredIds.length > 0 ? { deferredNctIds: deferredIds } : {}),
    };
  },

  format: (result) => {
    const lines: string[] = [];
    // Leads the output, as in clinicaltrials_get_study_results: a reader learns
    // that part of the ID list went unqueried before any count or study.
    if (result.deferredNctIds?.length) {
      const deferred = result.deferredNctIds;
      const one = deferred.length === 1;
      lines.push(
        `Deferred: ${deferred.length} NCT ${one ? 'ID' : 'IDs'} did not fit in one ClinicalTrials.gov request beside the other parameters and ${one ? 'was' : 'were'} not queried — the studies and total below cover only the IDs that went out. Pass ${one ? 'it' : 'them'} as nctIds in a follow-up call with the same criteria: ${deferred.join(', ')}\n`,
      );
    }
    const count = result.studies.length;
    // What kind of page this is and how many studies it holds are separate
    // lines, not one if/else chain. A finished walk and an unmatched search are
    // different answers, so the exhaustion line replaces the no-match line
    // rather than joining it — an exhausted page is always empty, so only one
    // of the two ever fires. Keeping the count out of that chain is also what
    // lets the definition linter's synthetic sample reach both pageExhausted
    // and totalCount and confirm each one renders.
    if (result.pageExhausted) {
      lines.push(
        'This continuation page is past the end of the results — the previous page was the last one carrying studies, and no further pages exist.',
      );
    } else if (count === 0) {
      lines.push('No studies matched the search criteria.');
    }
    if (count > 0) {
      lines.push(
        result.totalCount === undefined
          ? `Found ${count} studies`
          : `Found ${count} studies (${result.totalCount} total matching)`,
      );
    }
    if (result.requestedFields?.length) {
      lines.push(`Requested fields: ${result.requestedFields.join(', ')}`);
    }

    // Two render modes, matching the two structuredContent shapes the handler
    // produces. Default: each study is a compact index entry. Explicit fields:
    // each study is the upstream-trimmed record, rendered leaf-for-leaf.
    const explicitFields = Boolean(result.requestedFields?.length);
    for (const study of result.studies) {
      lines.push(
        ...(explicitFields
          ? renderRequestedFieldsStudy(study as Record<string, unknown>)
          : renderIndexEntry(study as StudyIndexEntry)),
      );
    }

    if (result.nextPageToken) {
      lines.push('\n(More results available — pass pageToken to paginate)');
      lines.push(`nextPageToken: ${result.nextPageToken}`);
    }
    return [{ type: 'text', text: lines.join('\n') }];
  },
});
