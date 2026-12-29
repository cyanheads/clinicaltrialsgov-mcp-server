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
  type SearchStudiesResult,
  type StudyIdentity,
} from '@/services/clinical-trials/clinical-trials-service.js';
import type { RawStudyShape, StudyLocation } from '@/services/clinical-trials/types.js';
import { nctIdSchema } from '../utils/_schemas.js';
import {
  contactLine,
  formatRemainingStudyFields,
  formatSearchCriteria,
  inlineText,
  inlineUrl,
  oneLine,
  UNCAPPED_FIELDS,
} from '../utils/format-helpers.js';
import {
  capGeoFilterRadius,
  describeGeoFilterRejection,
  haversineMi,
  type LocationWithDistance,
  normalizeGeoFilter,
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
  readQueryTexts,
  sentQueryTexts,
} from '../utils/query-text.js';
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
 * Most studies one page carries when `fields` names posted results, a group
 * under them, or a results leaf nested in two or more repeated groups, or cannot
 * be checked for them (#198, #252), unless the server's own cap is lower.
 */
const RESULTS_PAGE_CAP = 10;

/**
 * Most studies one page carries when `fields` names the protocol section itself
 * and nothing that takes the results cap (#199), unless the server's own cap is
 * lower.
 */
const PROTOCOL_PAGE_CAP = 75;

/**
 * Most studies one page carries when `fields` names any other module or group, a
 * study-site, planned-outcome, or reference leaf, or any other results leaf, and
 * of whole records when a compact search has no room for COMPACT_INDEX_FIELDS
 * (#252), unless the server's own cap is lower.
 */
const GROUP_PAGE_CAP = 200;

/** The cap each projection class earns before the server's own; `other` earns none. */
const PROJECTION_PAGE_CAP = {
  other: Number.POSITIVE_INFINITY,
  group: GROUP_PAGE_CAP,
  protocol: PROTOCOL_PAGE_CAP,
  results: RESULTS_PAGE_CAP,
  unclassifiable: RESULTS_PAGE_CAP,
} satisfies Record<ProjectionClass, number>;

/**
 * Which cap a page is served under: the server's own, or, where that is higher,
 * the one its `fields` list earns or the one for whole records.
 */
type PageCapBasis = Exclude<ProjectionClass, 'other'> | 'fullRecords' | 'server';

/** The notice on a page served at `cap` studies in place of the `requested` pageSize. */
function pageCapNotice(requested: number, cap: number, shown: number, basis: PageCapBasis): string {
  const held = `${shown} ${shown === 1 ? 'study' : 'studies'}`;
  const qualifier = {
    server: '',
    fullRecords:
      ' for a search whose query and filters leave no room in the request for the compact index’s field list',
    group:
      ' for fields that name a module or group, or a study-site, planned-outcome, reference, or posted-results field',
    protocol: ' for fields that name ProtocolSection',
    results:
      ' for fields that name ResultsSection, a module or group under it, or a results field that repeats within a repeated group',
    unclassifiable:
      ' for fields it could not check for results groups (the field metadata could not be read)',
  } satisfies Record<PageCapBasis, string>;
  return `Requested pageSize ${requested} is above this server's per-page cap of ${cap}${qualifier[basis]}, so this page holds ${held}.`;
}

/**
 * The leaves the compact index reads (projectStudyIndex, pickNearest), requested
 * in place of whole records when the caller names no `fields`. A leaf either of
 * them starts reading joins the list.
 */
const COMPACT_INDEX_FIELDS = [
  'NCTId',
  'BriefTitle',
  'OverallStatus',
  'HasResults',
  'StartDate',
  'PrimaryCompletionDate',
  'Phase',
  'EnrollmentCount',
  'LeadSponsorName',
  'Condition',
  'LocationFacility',
  'LocationCity',
  'LocationState',
  'LocationCountry',
  'LocationStatus',
];

/** The notice sentence when an unmatched ID may be a study the rest of the search left out. */
const EXCLUDED_IDS_NOTICE =
  'An ID in unmatchedNctIds may be registered and excluded by the other search criteria. Send it in nctIds alone to check.';

/** The notice sentence when the request had no room for the leaves that say which IDs a study answers to. */
const UNCHECKED_IDS_NOTICE =
  'The request had no room for the two ID fields that show which nctIds each study answers to, so this search names no unmatched or previous ID. Name fewer fields, or shorten the query or filter text, to make room.';

/** A first page of an nctIds search, as far as accounting for the IDs goes. */
interface QueriedIdsPage {
  /** Whether a query or filter other than nctIds narrowed the search. */
  hasOtherCriteria: boolean;
  holdsEveryMatch: boolean;
  identities: SearchStudiesResult['identities'] | undefined;
  pageCap: number;
  /** Studies on the page. */
  shown: number;
  totalCount: number | undefined;
}

/** The notice sentence for a page that holds only some of the matches of `queried` IDs. */
function unsettledIdsNotice(queried: number, { pageCap, shown, totalCount }: QueriedIdsPage) {
  const held =
    totalCount === undefined
      ? `This page holds ${shown} of the studies the ${queried} queried nctIds match, and how many match was not computed, so it does not settle which IDs match no study.`
      : `This page holds ${shown} of the ${totalCount} studies the ${queried} queried nctIds match, so some of the IDs match no study or share one, and it does not settle which.`;
  const covering = totalCount ?? queried;
  const advice =
    covering <= pageCap
      ? `Set pageSize to ${covering}, or send a shorter nctIds list, to settle every ID on one page.`
      : 'Send a shorter nctIds list to settle every ID on one page.';
  return `${held} ${advice}`;
}

/**
 * What a first page settles about the IDs it was queried with: the ones no study
 * in the search answers to, or the notice saying why it cannot tell.
 *
 * An ID is unmatched only when the page holds every match and none carries it, as
 * its own ID or a previous one; an empty page proves that of every ID. While
 * matches remain, an ID missing here can be on a later page. An ID, previous or
 * current, names exactly one study, so a total equal to the IDs queried means
 * each has a study of its own and nothing is open.
 */
function accountForIds(
  queried: string[],
  page: QueriedIdsPage,
): { notice?: string; unmatched: string[] } {
  const identities = page.shown === 0 ? [] : page.identities;
  if (identities === undefined) return { unmatched: [] };
  if (identities === 'no_room') return { notice: UNCHECKED_IDS_NOTICE, unmatched: [] };
  const answered = new Set(identities.flatMap(({ aliases, nctId }) => [nctId, ...aliases]));
  const open = queried.filter((id) => !answered.has(id));
  if (open.length === 0) return { unmatched: [] };
  if (page.holdsEveryMatch) {
    return { unmatched: open, ...(page.hasOtherCriteria ? { notice: EXCLUDED_IDS_NOTICE } : {}) };
  }
  if (page.totalCount !== undefined && page.totalCount >= queried.length) return { unmatched: [] };
  return { notice: unsettledIdsNotice(queried.length, page), unmatched: [] };
}

/** On a record matched through a previous ID: the queried IDs it used to have, and its current one. */
interface AliasLink {
  canonicalNctId?: string | undefined;
  requestedAliases?: string[] | undefined;
}

/** The link for a study some of the `queried` IDs are previous IDs of; nothing for any other. */
function aliasLink(queried: string[], { aliases, nctId }: StudyIdentity): AliasLink {
  const requestedAliases = queried.filter((id) => aliases.includes(id));
  return requestedAliases.length > 0 ? { requestedAliases, canonicalNctId: nctId } : {};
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
 * Keep the fallback open to unrendered siblings such as `enrollmentInfo.type`,
 * `leadSponsor.class` and any new contact fields (#120). The path omits array
 * indices, so each contact leaf applies to every contact at every site. The two
 * AliasLink keys are the handler's own, rendered in the headline.
 */
const SEARCH_RENDERED = new Set([
  'requestedAliases',
  'canonicalNctId',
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
  'protocolSection.contactsLocationsModule.locations.zip',
  'protocolSection.contactsLocationsModule.locations.contacts.name',
  'protocolSection.contactsLocationsModule.locations.contacts.role',
  'protocolSection.contactsLocationsModule.locations.contacts.phone',
  'protocolSection.contactsLocationsModule.locations.contacts.phoneExt',
  'protocolSection.contactsLocationsModule.locations.contacts.email',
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
interface StudyHeaderFields extends AliasLink {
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
 * data. The full ~70KB record is not carried, and is not requested either when
 * the request has room for COMPACT_INDEX_FIELDS: search is an index.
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
 * Project a study record to the compact index entry the formatter renders. Reads
 * the leaves in COMPACT_INDEX_FIELDS, whether the record holds only those or all.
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
 * `extraMeta` appends caller-specific segments to the meta line. The title,
 * sponsor, and conditions are plain registry text, each escaped on its own so
 * what joins them stays as written (#248). Each of the two lines is folded too,
 * since an NCT ID or enum value could hold a break, so neither can add a third.
 */
function renderStudyHeaderLine(e: StudyHeaderFields, extraMeta: string[] = []): string {
  // A record matched through a previous ID names its current one even where the
  // requested fields do not.
  const nctId = e.nctId ?? e.canonicalNctId ?? 'Unknown';
  const aliasStr = e.requestedAliases?.length
    ? ` (requested as ${e.requestedAliases.join(', ')})`
    : '';
  const titleStr = e.briefTitle ? `: ${inlineText(e.briefTitle)}` : '';
  const statusStr = e.overallStatus ? ` [${e.overallStatus}]` : '';
  const meta: string[] = [];
  if (e.phases?.length) meta.push(e.phases.join('/'));
  if (e.enrollmentCount != null) meta.push(`N=${e.enrollmentCount}`);
  if (e.leadSponsor) meta.push(inlineText(e.leadSponsor));
  if (e.conditions?.length) meta.push(inlineText(e.conditions.join(', ')));
  meta.push(...extraMeta);
  const metaStr = meta.length ? `\n  ${oneLine(meta.join(' | '))}` : '';
  return `${oneLine(`- **${nctId}**${aliasStr}${titleStr}${statusStr}`)}${metaStr}`;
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
      inlineText([near.facility, near.city, near.state, near.country].filter(Boolean).join(', ')) ||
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
 * Keep each contact with its site in the projected order. A projection of
 * a single contact leaf can leave empty objects where that leaf is absent.
 */
function renderSiteLines(locations: LocationWithDistance[]): string[] {
  const lines = [`  Locations (${locations.length}):`];
  for (const loc of locations) {
    const place = inlineText(
      [loc.facility, loc.city, loc.state, loc.country, loc.zip].filter(Boolean).join(', '),
    );
    const statusNote = loc.status ? ` [${loc.status}]` : '';
    const distNote = loc.distanceMi != null ? ` (${loc.distanceMi.toFixed(1)} mi)` : '';
    const geoNote = loc.geoPoint ? ` @${loc.geoPoint.lat},${loc.geoPoint.lon}` : '';
    lines.push(oneLine(`    - ${place || '(unnamed site)'}${statusNote}${distNote}${geoNote}`));
    for (const contact of loc.contacts ?? []) {
      const line = contactLine(contact);
      if (line) lines.push(`      Contact: ${line}`);
    }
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
  const s = study as AliasLink & RawStudyShape;
  const ps = s.protocolSection;
  const lines: string[] = [
    renderStudyHeaderLine({
      canonicalNctId: s.canonicalNctId,
      requestedAliases: s.requestedAliases,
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
  description:
    'Search for clinical trial studies from ClinicalTrials.gov. Supports full-text and field-specific queries, status/phase/geographic filters, pagination, sorting, and field selection. Returns a compact per-study index by default; pass the fields parameter to get specific leaves at full fidelity — full study records are ~70KB each. Query syntax, in query, the *Query parameters, and advancedFilter: terms separated by spaces or `,` must all match, themselves or as a synonym of the concept they name together (heart attack also finds myocardial infarction); uppercase AND, OR, and NOT combine terms, AND binding before OR, and `( )` group them; `[ ]` hold only the argument of an uppercase operator, as in AREA[FieldName]value, AREA[FieldName]RANGE[min, max], or SEARCH[Location](…), and a bracket anywhere else fails unless quoted. Double quotes keep a term from being read as syntax, so quote one that would be: "ALL" (bare, it matches every study) or "HER2(+)" (bare, it matches none).',
  annotations: {
    readOnlyHint: true,
    idempotentHint: true,
    openWorldHint: true,
  },

  errors: [
    {
      reason: 'blank_value',
      code: JsonRpcErrorCode.ValidationError,
      when: 'A parameter was supplied with a whitespace-only value, an empty list, or a list carrying a blank entry. A query parameter or advancedFilter of only invisible format characters (zero-width space) is blank, and so are a fields, statusFilter, or phaseFilter entry of only those or delimiters and a phaseFilter entry of only quotes. An empty string on a text or list parameter other than nctIds is read as that parameter omitted.',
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
      reason: 'sort_invalid',
      code: JsonRpcErrorCode.ValidationError,
      when: 'sort is not FieldName:asc / FieldName:desc, names more than 2 fields, or names a field ClinicalTrials.gov does not recognize or does not sort on — only date and numeric fields sort, plus @relevance.',
      recovery: RECOVERY_HINTS.sort_invalid,
      thrownBy: 'service',
    },
    {
      reason: 'page_token_invalid',
      code: JsonRpcErrorCode.ValidationError,
      when: 'ClinicalTrials.gov rejected pageToken as malformed (not a token it issued), or as unresumable (issued before a data refresh, altered after issue, or sent with a sort other than the one it was issued under).',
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
      when: 'ClinicalTrials.gov answered the last attempt with HTTP 429, and no other could follow: the retries were spent, the call’s time budget ran out, or this server’s own request queue had no place in time.',
      recovery: RECOVERY_HINTS.rate_limited,
      retryable: true,
      thrownBy: 'service',
    },
    {
      reason: 'request_queue_full',
      code: JsonRpcErrorCode.RateLimited,
      when: 'This server’s own request queue had no place within the call’s time budget for the search, or for a field-metadata read that checks the names in fields, sort, or AREA[], so that request was not sent.',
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
    status: 'statusFilter',
    location: 'locationQuery',
    title: 'titleQuery',
    outcome: 'outcomeQuery',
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
          `Advanced filter using AREA[FieldName]value syntax. Examples: "AREA[StudyType]INTERVENTIONAL", "AREA[EnrollmentCount]RANGE[100, 1000]", "AREA[Phase]PHASE2 AND AREA[StudyType]INTERVENTIONAL", "(AREA[Phase]PHASE3 OR AREA[Phase]PHASE4) AND AREA[StudyType]INTERVENTIONAL". "AREA[HasResults]true" restricts to studies with posted results. AND/OR/NOT join complete AREA[FieldName]value expressions; parentheses group them. Call clinicaltrials_get_field_definitions to find AREA[]-compatible field names. A field name — a record field, an index-only piece such as NumLocations, or a search area such as ConditionSearch — that differs from the spelling AREA[] accepts only by case (AREA[overallstatus]) is corrected before the request, here and in the query parameters, and searchCriteria shows the expression as sent. Write each date in RANGE[] as yyyy-MM-dd: a date with slashes is read month first (MM/dd/yyyy), and one not on the calendar is rejected.`,
        ),
      geoFilter: z
        .string()
        .optional()
        .describe(
          `Geographic proximity filter. Format: distance(lat,lon,radius), where radius carries a \`mi\` or \`km\` suffix — e.g. "distance(47.6062,-122.3321,50mi)" for studies within 50 miles of Seattle. Spaces, letter case, and spelled-out units (100 miles, 160 kilometers) are accepted and sent in that form. The unit is required: a radius with no unit is rejected, as are any other unit, a non-positive radius, a latitude outside [-90, 90], and a longitude outside [-180, 180]. No two points on Earth lie more than 12,451 mi (20,039 km) apart, so a larger radius is sent as 12451mi (20039km), which reaches the same sites; searchCriteria.geoFilter shows the value sent and the notice says so. When set, each study's locations are re-sorted by proximity to the center so the nearest matched site leads, annotated with its distance in miles; the full location list is preserved. With fields that name site fields but not LocationGeoPoint, the sites are sorted too: when the field metadata can be read, the server requests LocationGeoPoint beside them for the sort and leaves it out of the result; when the request has no room for it, sites keep registration order and the notice says so.`,
        ),
      /**
       * An exact `''` becomes an empty list here, for the handler to refuse as
       * `blank_value`. Refused by the schema instead, it would be read as
       * unset, as the framework reads a blank any optional field of a read-only
       * tool refuses, and a call for named studies would search every study.
       * The advertised schema stays the union's.
       */
      nctIds: z
        .preprocess(
          (v) => (v === '' ? [] : v),
          z.union([
            nctIdSchema.describe('A single NCT ID.'),
            z
              .array(nctIdSchema)
              .meta({ maxItems: NCT_ID_ENTRY_CEILING })
              .describe(
                `Multiple NCT IDs (OR), at most ${NCT_ID_ENTRY_CEILING} entries counting repeats.`,
              ),
          ]),
        )
        .optional()
        .describe(
          `Filter to specific NCT IDs for batch lookups. Omit to search every study — an empty list is rejected, not treated as "no filter". Repeated IDs collapse to one, first occurrence kept. A previous (alias) ID finds its current study, whose record then carries requestedAliases and canonicalNctId, and an ID no study answers to is listed in unmatchedNctIds by a first page that holds every match. One request carries as many leading IDs as fit ClinicalTrials.gov's URL length limit beside the other parameters — about 545 when nothing else is set, fewer beside long queries or field lists — and the rest come back unqueried in deferredNctIds, in order, for a follow-up call; every page of a walk queries the same IDs. A list over ${NCT_ID_ENTRY_CEILING} entries, repeats included, is rejected. Supplying this lifts the default unknown-enrollment exclusion, so an ID you name is never filtered out of its own lookup.`,
        ),
      /**
       * A lone string is wrapped as a one-element list here, comma or not, so the
       * handler can split `"NCTId,BriefTitle"`; the framework's own lone-string
       * repair refuses a string holding a comma. A `[`-leading string is left for
       * the framework's stringified-array repair. An exact `''` becomes
       * `undefined` here, since once wrapped it could not be told from `['']`;
       * the inner array is optional to let it through. The advertised schema
       * stays `type: array`.
       */
      fields: z
        .preprocess((v) => {
          if (v === '') return;
          return typeof v === 'string' && !v.trim().startsWith('[') ? [v] : v;
        }, z.array(z.string()).optional())
        .optional()
        .describe(
          `PascalCase piece names to return, leaves or groups (a group such as StatusModule returns all of its fields). Full study records are ~70KB. Omit for the compact index projection — an empty list is rejected, not treated as omission. A comma- or pipe-joined entry ("NCTId,BriefTitle") is split into separate names, and a full path as clinicaltrials_get_field_definitions prints it ("protocolSection.statusModule.overallStatus") is sent as its piece name. Common leaves: NCTId, BriefTitle, BriefSummary, OverallStatus, Phase, LeadSponsorName, Condition. Call clinicaltrials_get_field_definitions with a concept query (e.g., "adverse events", "eligibility") to find the exact leaf for any concept. The names set the page cap. Most leaves take the server's own, as the compact index does; a module or group (StatusModule), a study-site leaf (LocationCity), a planned-outcome leaf (PrimaryOutcomeMeasure), a reference leaf (ReferencePMID), or a posted-results leaf (OutcomeMeasureTitle) caps the page at 200; ProtocolSection at 75; and ResultsSection, a module or group under it, or a results leaf that repeats within a repeated group (OutcomeMeasurementValue) at 10. A list takes the lowest cap any of its names earns.`,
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
          `Results per page. Default 10; a larger value returns at most the per-page cap and says so in truncated/shown/cap. The cap is ${UPSTREAM_MAX_PAGE_SIZE}, ClinicalTrials.gov's own page maximum, unless the operator set a lower one; some fields lists take a fixed lower cap (200, 75, or 10 — see fields), 10 also applies when they cannot be checked, and 200 when query and filter text leaves no room in the request for the compact index's field list. Use nextPageToken when present.`,
        ),
      pageToken: z
        .string()
        .optional()
        .describe(
          "Pagination cursor: a previous response's nextPageToken, passed back unchanged with the same query, filters, and sort. A token sent under a different sort with the same number of keys returns a normal page from the wrong place, which the server cannot detect. pageSize and fields may change between pages. Tokens expire when ClinicalTrials.gov refreshes its data.",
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
        "Matching studies. By default each entry is a COMPACT index projection — nctId, briefTitle, overallStatus, phases, enrollmentCount, leadSponsor, conditions, hasResults, startDate and primaryCompletionDate (YYYY-MM or YYYY-MM-DD, as registered), and a bounded locations summary ({ total, nearest: { facility, city, state, country, status, distanceMi } }). nearest is the site closest to the geoFilter center, carrying distanceMi, or the lead registered site when no geoFilter is set; its status is that one site's own recruitment status, which can differ from the study's overallStatus, and is absent when the site publishes none. Keys the study does not publish are omitted — mirroring the rendered result, NOT the full ~70KB record. Pass the fields parameter to receive exactly the requested leaves at full fidelity instead (e.g. all locations). Either way, a study matched through a previous (alias) ID in nctIds also carries requestedAliases, the queried IDs it used to have, and canonicalNctId, its current one. Fetch a full single record with clinicaltrials_get_study_record.",
      ),
    totalCount: z
      .number()
      .optional()
      .describe('Total matching studies (first page only when countTotal=true).'),
    nextPageToken: z
      .string()
      .optional()
      .describe(
        'Token for the next page. Omitted when the first page covers the reported total or adding the token would exceed the request length limit. ClinicalTrials.gov issues a cursor whenever a page fills, so a token can still lead to an empty page.',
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
    unmatchedNctIds: z
      .array(z.string())
      .optional()
      .describe(
        'IDs from nctIds that no study in this search answers to, by its current ID or a previous one, in queried order. Only a first page that holds every match lists them, so its absence is not proof that every ID matched: the notice on a first page says when some are not settled. With other criteria set, a listed ID may be registered and excluded by them. An ID in deferredNctIds was not queried and is never listed here.',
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
        'Recovery guidance when no studies matched — echoes the constraint and suggests how to broaden, and names nctIds as part of the unmatched criteria when an ID list was supplied. On a capped page, states the requested and served page sizes and which cap applied. If the next page would exceed the request length limit, explains how to shorten the search and restart. On a geoFilter page of studies whose fields reach the sites without LocationGeoPoint, when the request had no room to add it, a sentence says the sites keep registration order without distanceMi. On a first page under nctIds, a sentence says when an unmatched ID may be excluded by the other criteria, when the page does not settle which IDs are unmatched and what would, or when the request had no room to check. On every page, closing sentences say when a query parameter holding only NCT IDs made ClinicalTrials.gov ignore the other criteria, name each accented word sent without its unaccented spelling, which can match different studies, and say when the geoFilter radius was past 12,451 mi (20,039 km) and sent at that cap. Otherwise absent on other pages with results, and on an exhausted continuation page, where the cohort already matched and there is nothing to broaden.',
      ),
    truncated: z
      .boolean()
      .optional()
      .describe(
        'True when pageSize was above the per-page cap this page was served under (see cap) and the registry returned a cursor past this page, even one whose request would exceed the length limit. Absent when the first page covers the reported total. Without a total to check against (countTotal: false, or a continuation page), that next page can be empty. Absent otherwise.',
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
        "The per-page cap this page was served under, in place of the requested pageSize, when truncated is true: the server's own, or a fixed one where that is lower — 200, 75, or 10 by what fields names (see fields), 10 for fields that could not be checked, or 200 when the request had no room for the compact index's field list. The notice says which.",
      ),
  },

  enrichmentTrailer: {
    // Each value reads back as sent, so a content[]-only caller can replay it (#177).
    searchCriteria: { render: formatSearchCriteria },
  },

  async handler(rawInput, ctx) {
    // An exact '' is a form field left empty, read as omitted by every line
    // below; `fields` maps its own in the schema's preprocess. Any other blank
    // is a value the caller meant to send: a whitespace query constrains
    // nothing and would search the entire registry, an empty `nctIds` list
    // (which an `''` there arrives as) would drop `filter.ids` and answer an
    // ID-scoped question with that same whole registry, and an empty `fields`
    // list would silently fall back to the default projection. A whitespace
    // constraint is forwarded, splicing a blank term into a joined boolean
    // expression (advancedFilter) or sending upstream a value it can only
    // reject (geoFilter, sort, pageToken). Every list arm here judges `[]` in
    // the handler rather than at the schema: a schema-only rejection runs
    // before the handler and surfaces as a bare -32602 with no reason and no
    // recovery hint, leaving the declared blank_value contract unreachable for
    // exactly the input form it names.
    // List entries are split on `,`/`|` before the check, so `[","]` is judged
    // blank rather than as a field named ",".
    const input = omitEmptyStrings(rawInput);
    // Everything below, searchCriteria included, reads the text as it is sent.
    const texts = readQueryTexts(input);
    const fields = splitListEntries(input.fields);
    const statusFilter = normalizeStatusFilter(input.statusFilter);
    const phaseFilter = normalizePhaseFilter(input.phaseFilter);
    // Repeats collapse in first-occurrence order: one only lengthens the
    // request, costing a distinct ID its room in it.
    const filterIds = input.nctIds === undefined ? undefined : [...new Set(toArray(input.nctIds))];
    const blankParam =
      firstBlankParam({
        ...texts,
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
    const givenGeo = input.geoFilter && normalizeGeoFilter(input.geoFilter);
    const cappedGeo = givenGeo ? capGeoFilterRadius(givenGeo) : undefined;
    const geoFilter = cappedGeo?.geoFilter ?? givenGeo;
    const radiusCap = cappedGeo && radiusCapNotice('The geoFilter radius', cappedGeo.unit);

    // An ID-targeted lookup must never silently filter the caller's selection,
    // so supplying nctIds lifts the default unknown-enrollment exclusion — the
    // rule getStudiesBatch and find_eligible already follow. Without it, an
    // explicit ID filter answered "no such study" for any study that publishes
    // no EnrollmentCount, while get_study_record returned it. Keyed on the
    // filter actually reaching upstream, matching buildSearchQuery's own test.
    const includeUnknownEnrollment = input.includeUnknownEnrollment || Boolean(filterIds?.length);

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
    // What is sent is also what the ID fit measures and searchCriteria echoes.
    const essie = await sentQueryTexts(texts, () => service.getAreaIndex(ctx), ctx.log, fields);
    // The per-call page cap applies to this caller-facing page only, and is
    // the one bound on pageSize: the schema sets no maximum above it. A fields
    // list takes the cap its projection earns when that is the lower one
    // (PROJECTION_PAGE_CAP); the compact index's own leaves earn none. A tie goes
    // to the server's cap and notice. The capped size goes upstream as the page
    // size, so nextPageToken continues at it.
    const projection = fields ? await service.classifyProjection(fields, ctx) : 'other';
    const projectionCap = Math.min(service.maxPageSize, PROJECTION_PAGE_CAP[projection]);
    const fullRecordCap = Math.min(service.maxPageSize, GROUP_PAGE_CAP);
    // The proximity re-rank below reads each site's coordinates, so under a
    // geoFilter the compact index asks for LocationGeoPoint, and the service adds
    // it to a fields list that reaches the sites without it, when the request has
    // room, and says whether it did.
    const geoCenter = parseGeoFilterCenter(geoFilter);
    // The service sends the leading IDs that fit one request and names the rest;
    // the same criteria fit the same IDs on every page of a walk.
    const {
      continuationTooLong,
      deferredIds = [],
      fullRecords,
      identities,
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
        ...(fields
          ? { fields }
          : {
              fields: [...COMPACT_INDEX_FIELDS, ...(geoCenter ? ['LocationGeoPoint'] : [])],
              fixedFields: true,
              fullRecordPageSize: fullRecordCap,
            }),
        sort: input.sort,
        countTotal: input.countTotal,
        pageSize: Math.min(input.pageSize, projectionCap),
        pageToken: input.pageToken,
        includeUnknownEnrollment,
        addSiteGeoPoint: fields !== undefined && geoCenter !== undefined,
        identifyStudies: filterIds !== undefined,
      },
      ctx,
    );
    const pageCap = fullRecords ? fullRecordCap : projectionCap;
    const earned = fullRecords ? 'fullRecords' : projection;
    const capBasis: PageCapBasis =
      earned === 'other' || pageCap === service.maxPageSize ? 'server' : earned;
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
    const { advancedFilter, ...queries } = essie;
    const criteria: Record<string, unknown> = { ...queries };
    // The canonical status and phase values actually sent, in the caller's scalar/list shape.
    if (statusFilter) criteria.statusFilter = inCallerShape(input.statusFilter, statusFilter);
    if (phaseFilter) criteria.phaseFilter = inCallerShape(input.phaseFilter, phaseFilter);
    if (advancedFilter) criteria.advancedFilter = advancedFilter;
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
    const hasCursor = nextPageToken !== undefined && !exhausted;

    const hasQuery = Boolean(
      input.query ||
        input.conditionQuery ||
        input.interventionQuery ||
        input.titleQuery ||
        input.outcomeQuery ||
        input.sponsorQuery,
    );
    const hasFilter = Boolean(
      input.statusFilter ||
        input.phaseFilter ||
        input.advancedFilter ||
        input.geoFilter ||
        input.locationQuery,
    );

    // Text of only NCT IDs is looked up by ID with every other parameter
    // ignored, which the echo above cannot show.
    const idLookup = idLookupNotice(
      essie,
      Boolean(statusFilter || phaseFilter || geoFilter || filterIds),
      'To apply the filters as well, pass the IDs in nctIds.',
    );

    // Only a first page can say which queried IDs no study answers to: a
    // continuation page cannot see the ones before it. A lookup by query text
    // sent the registry no nctIds at all, so it settles none of them (#247).
    const account =
      queriedIds && input.pageToken === undefined && !idLookup
        ? accountForIds(queriedIds, {
            hasOtherCriteria: hasQuery || hasFilter,
            holdsEveryMatch: !hasCursor,
            identities,
            pageCap,
            shown: result.studies.length,
            totalCount: result.totalCount,
          })
        : { unmatched: [] };

    // The sentences that close whichever notice this page carries, the radius
    // cap last (#153's rule), after what the page leaves open about nctIds, what
    // the query text itself was read as and, on a page of studies whose sites the
    // request had no room to fetch coordinates for, that they keep registration
    // order. A page with no studies says why in the no-match notice instead of
    // the nctIds sentence.
    const closing = [
      result.studies.length > 0 ? account.notice : undefined,
      idLookup,
      accentNotice(essie),
      siteGeoPoint === 'no_room' && result.studies.length > 0 ? SITES_ORDER_NOTICE : undefined,
      radiusCap,
    ].filter((sentence) => sentence !== undefined);

    // Recovery guidance only when nothing matched. Withheld on an exhausted
    // continuation: that cohort already matched on earlier pages, so telling
    // the caller to broaden the query misreads finished pagination as failure.
    // Withheld on a lookup by ID too, which no filter took part in.
    const noMatch = result.studies.length === 0 && !pageExhausted && !idLookup;
    if (noMatch) {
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
      // does not make. So the combined case names the combination without
      // asserting anything about whether the IDs exist. An ID-only miss is
      // final: the filter resolves a previous ID to its study too.
      if (filterIds?.length) {
        noticeParts.push(
          hasQuery || hasFilter
            ? 'The nctIds filter combined with the other search criteria matched no study — the ID(s) may not exist, or the other criteria may have excluded them. Drop the other filters and query terms to check the ID(s) alone.'
            : 'The listed NCT ID(s) matched no study, as a current ID or a previous one. Verify each ID at clinicaltrials.gov, or confirm a single ID with clinicaltrials_get_study_record.',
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
    // fidelity and format() renders all of them. In either shape, a study matched
    // through a previous ID carries the link to the ID that was asked for.
    const links = Array.isArray(identities) ? identities : [];
    const studies = result.studies.map((study, i): Record<string, unknown> => {
      const identity = links[i];
      return {
        ...(fields ? study : projectStudyIndex(study as RawStudyShape)),
        ...(queriedIds && identity ? aliasLink(queriedIds, identity) : {}),
      };
    });

    if (hasCursor && continuationTooLong) {
      closing.unshift(
        'The next page would exceed the ClinicalTrials.gov request length limit. Shorten the query, filters or fields list and restart the search.',
      );
    }

    // The cap withheld studies only when the caller asked past it and a next
    // page remains; a page the match set ran out on lost nothing to the cap.
    // A capped page holds at least one study, so this notice and the no-match
    // notice above never both fire.
    if (input.pageSize > pageCap && hasCursor) {
      const shown = result.studies.length;
      const pageCapped = pageCapNotice(input.pageSize, pageCap, shown, capBasis);
      if (!continuationTooLong) closing.unshift('Pass nextPageToken to continue.');
      ctx.enrich.truncated({ shown, cap: pageCap, guidance: [pageCapped, ...closing].join(' ') });
    } else if (closing.length > 0 && !noMatch) {
      // No other notice applies to this page, so the closing sentences stand alone.
      ctx.enrich.notice(closing.join(' '));
    }

    return {
      ...page,
      studies,
      ...(hasCursor && !continuationTooLong ? { nextPageToken } : {}),
      ...(fields ? { requestedFields: fields } : {}),
      ...(pageExhausted ? { pageExhausted } : {}),
      ...(deferredIds.length > 0 ? { deferredNctIds: deferredIds } : {}),
      ...(account.unmatched.length > 0 ? { unmatchedNctIds: account.unmatched } : {}),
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
    if (result.unmatchedNctIds?.length) {
      const unmatched = result.unmatchedNctIds;
      const noun = unmatched.length === 1 ? 'NCT ID matches' : 'NCT IDs match';
      lines.push(
        `Unmatched: ${unmatched.length} queried ${noun} no study in this search: ${unmatched.join(', ')}`,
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
      const total = result.totalCount === undefined ? '' : ` (${result.totalCount} total matching)`;
      lines.push(`Found ${count} ${count === 1 ? 'study' : 'studies'}${total}`);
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
      lines.push(`nextPageToken: ${inlineUrl(result.nextPageToken)}`);
    }
    return [{ type: 'text', text: lines.join('\n') }];
  },
});
