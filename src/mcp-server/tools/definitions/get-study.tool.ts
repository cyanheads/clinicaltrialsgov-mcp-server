/**
 * @fileoverview Single study lookup by NCT ID. Returns the full study record including
 * protocol details, eligibility criteria, outcomes, arms, interventions, contacts, and locations.
 * @module mcp-server/tools/definitions/get-study.tool
 */

import { tool, z } from '@cyanheads/mcp-ts-core';
import { JsonRpcErrorCode } from '@cyanheads/mcp-ts-core/errors';
import { getClinicalTrialsService } from '@/services/clinical-trials/clinical-trials-service.js';
import type {
  BrowseModule,
  DateStruct,
  ProtocolOutcome,
  RawStudyShape,
  StudyIdInfo,
} from '@/services/clinical-trials/types.js';
import { nctIdSchema } from '../utils/_schemas.js';
import {
  contactLine,
  countLabel,
  formatReferenceLines,
  formatRemainingStudyFields,
  inlineText,
  inlineUrl,
  oneLine,
  proseText,
  UNCAPPED_FIELDS,
} from '../utils/format-helpers.js';
import type { LocationWithDistance } from '../utils/geo-helpers.js';
import { RECOVERY_HINTS } from '../utils/recovery-hints.js';
import { applyFilters, summarizeResults } from '../utils/study-filters.js';

/* ------------------------------------------------------------------ */
/*  Format helpers                                                     */
/* ------------------------------------------------------------------ */

/** Render a `{ date, type }` struct as `date (TYPE)` — the ACTUAL/ESTIMATED qualifier matters. */
function dateWithType(struct: DateStruct | undefined): string | undefined {
  if (!struct?.date) return;
  return struct.type ? `${struct.date} (${struct.type})` : struct.date;
}

/** Render a boolean flag for display. */
function yesNo(value: boolean): string {
  return value ? 'Yes' : 'No';
}

/**
 * Join `[label, value]` pairs into `Label: value` segments, dropping pairs that
 * carry no value. Booleans render Yes/No — `false` is data, not absence.
 */
function labeledParts(pairs: Array<[string, boolean | string | undefined]>): string[] {
  return pairs
    .filter((pair): pair is [string, boolean | string] => pair[1] != null && pair[1] !== '')
    .map(([label, value]) => `${label}: ${typeof value === 'boolean' ? yesNo(value) : value}`);
}

/**
 * Render an identifier struct (`orgStudyIdInfo`, `secondaryIdInfos[]`) with its
 * registry provenance — `domain` names the issuing registry and `link` resolves
 * the ID there, so both are part of the identifier, not decoration. `after` is
 * the separator that follows it in a list, escaped together with the text it
 * touches: a bare `;` would complete an entity the ID ends in (`&amp`).
 */
function idWithProvenance(info: StudyIdInfo, after = ''): string {
  const core = [info.type, info.id].filter(Boolean).join(': ');
  const extras = [inlineText(info.domain), inlineUrl(info.link)].filter(Boolean);
  return extras.length
    ? `${inlineText(core)} (${extras.join(' — ')})${after}`
    : inlineText(`${core}${after}`);
}

/**
 * Render a derivedSection browse module. `meshes`, `browseLeaves`, `ancestors`,
 * and `browseBranches` are four distinct upstream views of the same
 * normalization — each gets its own line rather than one standing in for
 * another, so nothing in the structured payload is unreachable from text.
 */
function renderBrowseModule(
  noun: string,
  plural: string,
  mod: BrowseModule | undefined,
  lines: string[],
): void {
  if (!mod) return;
  const meshes = (mod.meshes ?? [])
    .map((m) => [m.term, m.id ? `(${m.id})` : ''].filter(Boolean).join(' '))
    .filter(Boolean);
  if (meshes.length) lines.push(`**MeSH ${plural}:** ${inlineText(meshes.join(', '))}`);

  const leaves = (mod.browseLeaves ?? [])
    .map((l) => {
      const notes = [l.id, l.relevance, l.asFound ? `as found: ${l.asFound}` : ''].filter(Boolean);
      return [l.name, notes.length ? `(${notes.join(', ')})` : ''].filter(Boolean).join(' ');
    })
    .filter(Boolean);
  if (leaves.length) lines.push(`**${noun} Browse Terms:** ${inlineText(leaves.join(', '))}`);

  const ancestors = (mod.ancestors ?? [])
    .map((a) => [a.term, a.id ? `(${a.id})` : ''].filter(Boolean).join(' '))
    .filter(Boolean);
  if (ancestors.length)
    lines.push(`**${noun} MeSH Ancestors:** ${inlineText(ancestors.join(', '))}`);

  const branches = (mod.browseBranches ?? [])
    .map((b) => [b.name, b.abbrev ? `(${b.abbrev})` : ''].filter(Boolean).join(' '))
    .filter(Boolean);
  if (branches.length)
    lines.push(`**${noun} Browse Branches:** ${inlineText(branches.join(', '))}`);
}

/**
 * The record's top-level keys format() renders section by section. Every other
 * top-level key is dumped under Other Fields, so a section ClinicalTrials.gov
 * adds reaches content[] as it reaches structuredContent.
 */
const SECTIONS_RENDERED = new Set([
  'protocolSection',
  'derivedSection',
  'documentSection',
  'annotationSection',
  'hasResults',
]);

export const getStudy = tool('clinicaltrials_get_study_record', {
  description:
    'Fetch a single clinical trial study by NCT ID from ClinicalTrials.gov. Returns the full study record including protocol details, eligibility criteria, outcomes, arms, interventions, contacts, and locations. documentSection lists the uploaded protocol, SAP, and consent form; read their text with clinicaltrials_get_study_document. Optional locationLimit / outcomeLimit / referenceLimit / nearLocation parameters trim locations, outcomes, and references — original totals are preserved in `filtersApplied` only when a cap actually trims the set.',
  annotations: {
    readOnlyHint: true,
    idempotentHint: true,
    openWorldHint: true,
  },

  errors: [
    {
      reason: 'study_not_found',
      code: JsonRpcErrorCode.NotFound,
      when: 'The provided NCT ID does not match any study at ClinicalTrials.gov.',
      recovery: RECOVERY_HINTS.study_not_found,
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
      when: 'This server’s own request queue had no place within the call’s time budget for the study request, so it was not sent.',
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

  input: z.object({
    nctId: nctIdSchema.describe(
      'NCT identifier — format `NCT` followed by 8 digits (e.g., `NCT03722472`).',
    ),
    locationLimit: z
      .number()
      .int()
      .min(0)
      .optional()
      .describe(
        'Optional cap on the number of locations returned. Omit for no cap (full upstream list); 0 leaves the locations out; a value at or past the list length also returns every location. Pairs naturally with nearLocation for narrowing a large multi-site trial. Original total preserved in filtersApplied.totalLocations only when the cap trims the list.',
      ),
    outcomeLimit: z
      .number()
      .int()
      .min(0)
      .optional()
      .describe(
        'Optional cap on the number of secondary and other outcomes returned. Omit for no cap (full upstream lists); 0 leaves the secondary and other outcomes out; a value at or past a list length also returns that whole list. Primary outcomes are never capped. Original totals preserved in filtersApplied.totalSecondaryOutcomes / totalOtherOutcomes only when the cap trims a list.',
      ),
    referenceLimit: z
      .number()
      .int()
      .min(0)
      .optional()
      .describe(
        'Optional cap on the number of references returned. Omit for no cap (full upstream list); 0 leaves the references out; a value at or past the list length also returns every reference. Original total preserved in filtersApplied.totalReferences only when the cap trims the list. seeAlsoLinks are never capped.',
      ),
    nearLocation: z
      .object({
        lat: z.number().min(-90).max(90).describe('Latitude in decimal degrees.'),
        lon: z.number().min(-180).max(180).describe('Longitude in decimal degrees.'),
        radiusMi: z
          .number()
          .min(1)
          .default(50)
          .describe(
            'Radius in miles, at least 1. Default 50. A radius past the farthest site keeps every site with published coordinates.',
          ),
      })
      .strict()
      .optional()
      .describe(
        'Filter returned locations to those within radius of (lat, lon) and sort by distance. Adds distanceMi to each location. Locations without published coordinates are dropped — most US sites carry them; international sites less reliably so. Distances reflect ClinicalTrials.gov geocoding granularity — typically city-centroid, not facility-level — so multiple sites in the same city resolve to near-identical distances. For broader geographic filtering across studies, use clinicaltrials_search_studies with geoFilter.',
      ),
  }),

  output: z.object({
    study: z
      .record(z.string(), z.unknown())
      .describe(
        'Full study record with caller-requested filters already applied to locations and outcomes. Top-level keys: protocolSection (identification, status, sponsor, conditions, design, arms/interventions, outcomes, eligibility, contacts/locations), derivedSection (MeSH-normalized terms), hasResults, documentSection (uploaded documents, whose text clinicaltrials_get_study_document reads). The heavy resultsSection is omitted — see resultsSummary for counts and clinicaltrials_get_study_results for full results data. Use clinicaltrials_get_field_definitions to explore the schema.',
      ),
    filtersApplied: z
      .object({
        totalLocations: z
          .number()
          .int()
          .optional()
          .describe('Upstream location count before any filter was applied.'),
        locationsWithoutGeo: z
          .number()
          .int()
          .optional()
          .describe(
            'Number of upstream locations dropped because they lacked geoPoint when nearLocation was provided.',
          ),
        totalSecondaryOutcomes: z
          .number()
          .int()
          .optional()
          .describe('Upstream secondary outcomes count before outcomeLimit was applied.'),
        totalOtherOutcomes: z
          .number()
          .int()
          .optional()
          .describe('Upstream other outcomes count before outcomeLimit was applied.'),
        totalReferences: z
          .number()
          .int()
          .optional()
          .describe('Upstream reference count before referenceLimit was applied.'),
        locationLimit: z
          .number()
          .int()
          .optional()
          .describe(
            'Echo of the locationLimit input — present only when the cap trimmed the list.',
          ),
        outcomeLimit: z
          .number()
          .int()
          .optional()
          .describe('Echo of the outcomeLimit input — present only when the cap trimmed a list.'),
        referenceLimit: z
          .number()
          .int()
          .optional()
          .describe(
            'Echo of the referenceLimit input — present only when the cap trimmed the list.',
          ),
        nearLocation: z
          .object({
            lat: z.number().describe('Latitude in decimal degrees.'),
            lon: z.number().describe('Longitude in decimal degrees.'),
            radiusMi: z.number().describe('Radius in miles.'),
          })
          .optional()
          .describe('Echo of the nearLocation input.'),
      })
      .describe('Metadata about the filtering applied to `study`.'),
    resultsSummary: z
      .object({
        outcomeMeasures: z.number().int().optional().describe('Posted outcome measures.'),
        seriousAdverseEvents: z
          .number()
          .int()
          .optional()
          .describe('Distinct serious adverse-event terms.'),
        otherAdverseEvents: z
          .number()
          .int()
          .optional()
          .describe('Distinct other (non-serious) adverse-event terms.'),
        participantFlowPeriods: z.number().int().optional().describe('Participant-flow periods.'),
        baselineMeasures: z.number().int().optional().describe('Baseline characteristic measures.'),
      })
      .optional()
      .describe(
        'Compact counts of posted results, present when hasResults is true. The full resultsSection is intentionally omitted from this record-level tool — fetch it via clinicaltrials_get_study_results.',
      ),
  }),

  async handler(input, ctx) {
    const service = getClinicalTrialsService();
    const raw = await service.getStudy(input.nctId, ctx);
    const { study, meta } = applyFilters(raw as RawStudyShape, input);

    // Drop the heavy resultsSection (can exceed ~450KB) from this record-level
    // tool — carry only compact counts so structuredContent and format() stay
    // in parity. Full results live in clinicaltrials_get_study_results and the
    // clinicaltrials://{nctId} resource.
    const resultsSummary = summarizeResults(study);
    const studyOut: Record<string, unknown> = { ...study };
    delete studyOut.resultsSection;

    ctx.log.info('Study fetched', {
      nctId: input.nctId,
      locationLimit: input.locationLimit,
      outcomeLimit: input.outcomeLimit,
      nearLocation: input.nearLocation != null,
    });
    return {
      study: studyOut,
      ...(resultsSummary ? { resultsSummary } : {}),
      filtersApplied: meta,
    };
  },

  format: (result) => {
    const s = result.study as RawStudyShape;
    const meta = result.filtersApplied ?? {};
    const ps = s.protocolSection ?? {};
    const id = ps.identificationModule ?? {};
    const status = ps.statusModule ?? {};
    const sponsor = ps.sponsorCollaboratorsModule ?? {};
    const desc = ps.descriptionModule ?? {};
    const cond = ps.conditionsModule ?? {};
    const design = ps.designModule ?? {};
    const armsInterv = ps.armsInterventionsModule ?? {};
    const outcomes = ps.outcomesModule ?? {};
    const elig = ps.eligibilityModule ?? {};
    const contacts = ps.contactsLocationsModule ?? {};
    const oversight = ps.oversightModule ?? {};
    const ipd = ps.ipdSharingStatementModule ?? {};
    const references = ps.referencesModule ?? {};

    const lines: string[] = [];

    // Header
    const nctId = id.nctId ?? 'Unknown';
    const title = id.briefTitle ?? id.officialTitle ?? 'Untitled';
    // Plain registry text goes through inlineText, which folds its line breaks
    // and escapes it, so it cannot forge a heading, bullet, or row and reads back
    // as structuredContent holds it (#180, #248). The MARKUP_FIELDS arrive
    // escaped and stay as they are: one under its own heading or label keeps its
    // breaks, one sharing a line with other values (an arm's description) is
    // folded with that line by oneLine, as enum values and dates are.
    lines.push(`# ${inlineText(`Study ${nctId}: ${title}`)}`);
    if (id.acronym) lines.push(`**Acronym:** ${inlineText(id.acronym)}`);
    // Only surface officialTitle when briefTitle is the primary — otherwise
    // the header already shows officialTitle and duplicating would be noise.
    if (id.briefTitle && id.officialTitle && id.officialTitle !== id.briefTitle)
      lines.push(`**Official Title:** ${inlineText(id.officialTitle)}`);
    if (id.nctIdAliases?.length)
      lines.push(`**Previous NCT IDs:** ${inlineText(id.nctIdAliases.join(', '))}`);
    const orgStudyId = id.orgStudyIdInfo ? idWithProvenance(id.orgStudyIdInfo) : '';
    if (orgStudyId) lines.push(`**Org Study ID:** ${orgStudyId}`);
    if (id.organization?.fullName) {
      const orgClass = id.organization.class ? ` (${id.organization.class})` : '';
      lines.push(oneLine(`**Organization:** ${inlineText(id.organization.fullName)}${orgClass}`));
    }
    const secondaryIds = (id.secondaryIdInfos ?? []).filter((info) => idWithProvenance(info));
    if (secondaryIds.length) {
      const last = secondaryIds.length - 1;
      const parts = secondaryIds.map((info, i) => idWithProvenance(info, i < last ? ';' : ''));
      lines.push(`**Secondary IDs:** ${parts.join(' ')}`);
    }

    // Status / Design
    const enrollment = design.enrollmentInfo;
    const statusParts: string[] = [
      status.overallStatus,
      design.studyType,
      ...(design.phases ?? []),
      enrollment?.count != null
        ? `N=${enrollment.count}${enrollment.type ? ` (${enrollment.type})` : ''}`
        : undefined,
    ].filter((v): v is string => v != null);
    if (statusParts.length) lines.push(oneLine(`**Status:** ${statusParts.join(' | ')}`));
    if (status.lastKnownStatus)
      lines.push(oneLine(`**Last Known Status:** ${status.lastKnownStatus}`));
    if (status.whyStopped) lines.push(oneLine(`**Why Stopped:** ${status.whyStopped}`));

    // Design details — interventional and observational sub-fields are disjoint,
    // so both sets render; an observational record would otherwise show nothing.
    const di = design.designInfo;
    if (di) {
      const maskingInfo = di.maskingInfo;
      const masking = maskingInfo?.masking
        ? `Masking: ${maskingInfo.masking}${
            maskingInfo.whoMasked?.length ? ` (${maskingInfo.whoMasked.join(', ')})` : ''
          }`
        : '';
      const designParts = [
        di.allocation && `Allocation: ${di.allocation}`,
        di.interventionModel && `Model: ${di.interventionModel}`,
        di.primaryPurpose && `Purpose: ${di.primaryPurpose}`,
        di.observationalModel && `Observational Model: ${di.observationalModel}`,
        di.timePerspective && `Time Perspective: ${di.timePerspective}`,
        masking,
      ].filter(Boolean);
      if (designParts.length) lines.push(oneLine(`**Design:** ${designParts.join(' | ')}`));
      if (di.interventionModelDescription)
        lines.push(`**Model Description:** ${di.interventionModelDescription}`);
      if (maskingInfo?.maskingDescription)
        lines.push(`**Masking Description:** ${maskingInfo.maskingDescription}`);
    }
    if (design.targetDuration)
      lines.push(`**Target Duration:** ${inlineText(design.targetDuration)}`);
    if (design.patientRegistry != null)
      lines.push(`**Patient Registry:** ${yesNo(design.patientRegistry)}`);
    if (design.bioSpec) {
      const bioParts = [design.bioSpec.retention, design.bioSpec.description].filter(Boolean);
      if (bioParts.length) lines.push(oneLine(`**Biospecimens:** ${bioParts.join(' — ')}`));
    }

    // Dates
    const dateParts = labeledParts([
      ['Start', dateWithType(status.startDateStruct)],
      ['Primary Completion', dateWithType(status.primaryCompletionDateStruct)],
      ['Completion', dateWithType(status.completionDateStruct)],
    ]);
    if (dateParts.length) lines.push(oneLine(`**Dates:** ${dateParts.join(' | ')}`));

    // Submission / update dates
    const submissionParts = labeledParts([
      ['First Submit', status.studyFirstSubmitDate],
      ['First Submit QC', status.studyFirstSubmitQcDate],
      ['First Post', dateWithType(status.studyFirstPostDateStruct)],
      ['Results First Submit', status.resultsFirstSubmitDate],
      ['Results First Submit QC', status.resultsFirstSubmitQcDate],
      ['Results First Post', dateWithType(status.resultsFirstPostDateStruct)],
      ['Disposition First Submit', status.dispFirstSubmitDate],
      ['Disposition First Submit QC', status.dispFirstSubmitQcDate],
      ['Disposition First Post', dateWithType(status.dispFirstPostDateStruct)],
      ['Last Update Submit', status.lastUpdateSubmitDate],
      ['Last Update Post', dateWithType(status.lastUpdatePostDateStruct)],
      ['Verified', status.statusVerifiedDate],
    ]);
    if (submissionParts.length)
      lines.push(oneLine(`**Submission:** ${submissionParts.join(' | ')}`));

    // Results availability — chaining signal for clinicaltrials_get_study_results
    if (s.hasResults != null) {
      lines.push(
        `**Has Results:** ${s.hasResults ? 'yes — fetch via clinicaltrials_get_study_results' : 'no'}`,
      );
    }
    // Posting flags — delayed posting marks a withheld device study (a sparse record).
    const postingParts = labeledParts([
      ['Delayed Posting', status.delayedPosting],
      ['Results Waived', status.resultsWaived],
    ]);
    if (postingParts.length) lines.push(`**Posting:** ${postingParts.join(' | ')}`);

    // Expanded access — an EAP record is a separate NCT ID worth surfacing.
    const expandedAccess = status.expandedAccessInfo;
    if (expandedAccess) {
      const eaParts = labeledParts([
        ['Available', expandedAccess.hasExpandedAccess],
        ['Record', expandedAccess.nctId],
        ['Status', expandedAccess.statusForNctId],
      ]);
      if (eaParts.length) lines.push(oneLine(`**Expanded Access:** ${eaParts.join(' | ')}`));
    }
    if (design.nPtrsToThisExpAccNctId != null)
      lines.push(`**Studies Referencing This Expanded Access:** ${design.nPtrsToThisExpAccNctId}`);
    const eaTypes = design.expandedAccessTypes;
    const eaTypeParts = labeledParts([
      ['Individual', eaTypes?.individual],
      ['Intermediate', eaTypes?.intermediate],
      ['Treatment', eaTypes?.treatment],
    ]);
    if (eaTypeParts.length) lines.push(`**Expanded Access Types:** ${eaTypeParts.join(' | ')}`);

    // Sponsor + collaborators
    if (sponsor.leadSponsor?.name) {
      const cls = sponsor.leadSponsor.class ? ` (${sponsor.leadSponsor.class})` : '';
      lines.push(oneLine(`**Sponsor:** ${inlineText(sponsor.leadSponsor.name)}${cls}`));
    }
    if (sponsor.collaborators?.length) {
      const parts = sponsor.collaborators
        .map((c) => (c.class ? `${c.name} (${c.class})` : c.name))
        .filter(Boolean);
      if (parts.length) lines.push(`**Collaborators:** ${inlineText(parts.join(', '))}`);
    }
    const responsibleParty = sponsor.responsibleParty;
    if (responsibleParty) {
      const parts = [
        responsibleParty.type,
        responsibleParty.investigatorFullName,
        responsibleParty.investigatorTitle,
        responsibleParty.investigatorAffiliation,
        responsibleParty.oldNameTitle,
        responsibleParty.oldOrganization,
      ]
        .map((part) => inlineText(part))
        .filter(Boolean);
      if (parts.length) lines.push(`**Responsible Party:** ${parts.join(' | ')}`);
    }

    // Conditions + keywords
    if (cond.conditions?.length)
      lines.push(`**Conditions:** ${inlineText(cond.conditions.join(', '))}`);
    if (cond.keywords?.length) lines.push(`**Keywords:** ${inlineText(cond.keywords.join(', '))}`);

    // MeSH-normalized terms from derivedSection.
    renderBrowseModule('Condition', 'Conditions', s.derivedSection?.conditionBrowseModule, lines);
    renderBrowseModule(
      'Intervention',
      'Interventions',
      s.derivedSection?.interventionBrowseModule,
      lines,
    );

    // Oversight
    const oversightParts = labeledParts([
      ['DMC', oversight.oversightHasDmc],
      ['FDA-Regulated Drug', oversight.isFdaRegulatedDrug],
      ['FDA-Regulated Device', oversight.isFdaRegulatedDevice],
      ['Unapproved Device', oversight.isUnapprovedDevice],
      ['US Export', oversight.isUsExport],
      ['Pediatric Postmarket Surveillance', oversight.isPpsd],
      ['FDAAA 801 Violation', oversight.fdaaa801Violation],
    ]);
    if (oversightParts.length) lines.push(`**Oversight:** ${oversightParts.join(' | ')}`);

    // Brief summary
    if (desc.briefSummary) {
      lines.push('');
      lines.push('## Summary');
      lines.push(desc.briefSummary.trim());
    }

    // Detailed description
    if (desc.detailedDescription) {
      lines.push('');
      lines.push('## Detailed Description');
      lines.push(desc.detailedDescription.trim());
    }

    // Eligibility — the heading renders only over a line: a withheld record
    // publishes no eligibilityModule at all.
    const eligLines: string[] = [];
    const minAge = inlineText(elig.minimumAge);
    const maxAge = inlineText(elig.maximumAge);
    if (minAge && maxAge) eligLines.push(`**Age:** ${minAge} – ${maxAge}`);
    else if (minAge) eligLines.push(`**Age:** ≥ ${minAge}`);
    else if (maxAge) eligLines.push(`**Age:** ≤ ${maxAge}`);
    if (elig.sex) eligLines.push(oneLine(`**Sex:** ${elig.sex}`));
    if (elig.genderBased != null) eligLines.push(`**Gender Based:** ${yesNo(elig.genderBased)}`);
    if (elig.genderDescription) eligLines.push(`**Gender Description:** ${elig.genderDescription}`);
    if (elig.healthyVolunteers != null)
      eligLines.push(`**Healthy Volunteers:** ${yesNo(elig.healthyVolunteers)}`);
    if (elig.stdAges?.length) eligLines.push(oneLine(`**Std Ages:** ${elig.stdAges.join(', ')}`));
    // Observational studies define their cohort here, separately from
    // eligibilityCriteria — for those records this is the eligibility surface.
    if (elig.samplingMethod) eligLines.push(oneLine(`**Sampling Method:** ${elig.samplingMethod}`));
    if (elig.studyPopulation)
      eligLines.push('', '**Study Population:**', elig.studyPopulation.trim());
    if (elig.eligibilityCriteria) eligLines.push('', elig.eligibilityCriteria.trim());
    if (eligLines.length) lines.push('', '## Eligibility', ...eligLines);

    // Interventions
    if (armsInterv.interventions?.length) {
      lines.push('');
      lines.push('## Interventions');
      for (const interv of armsInterv.interventions) {
        // The description shares the bullet's line, so it folds with it.
        const desc2 = interv.description ? ` — ${interv.description}` : '';
        lines.push(
          oneLine(`- **${interv.type ?? 'Intervention'}:** ${inlineText(interv.name)}${desc2}`),
        );
        if (interv.otherNames?.length)
          lines.push(`  Other names: ${inlineText(interv.otherNames.join(', '))}`);
        if (interv.armGroupLabels?.length)
          lines.push(`  Arms: ${inlineText(interv.armGroupLabels.join(', '))}`);
      }
    }

    // Arms
    if (armsInterv.armGroups?.length) {
      lines.push('');
      lines.push('## Arms');
      for (const arm of armsInterv.armGroups) {
        const type = arm.type ? ` (${arm.type})` : '';
        const description = arm.description ? `: ${arm.description}` : '';
        lines.push(oneLine(`- **${inlineText(arm.label)}**${type}${description}`));
        if (arm.interventionNames?.length)
          lines.push(`  Interventions: ${inlineText(arm.interventionNames.join(', '))}`);
      }
    }

    // Outcomes — render every item present in the (already filtered) study. A
    // list outcomeLimit=0 emptied keeps its heading and total, and says so: a
    // missing section would read as a study that registers no such outcomes.
    const renderOutcomeList = (heading: string, list: ProtocolOutcome[], total?: number) => {
      lines.push('');
      const suffix = total != null && total > list.length ? ` (${list.length} of ${total})` : '';
      lines.push(`## ${heading}${suffix}`);
      if (list.length === 0 && total != null)
        lines.push(
          `Left out by outcomeLimit=${meta.outcomeLimit}. Omit outcomeLimit to see all ${total}.`,
        );
      for (const o of list) {
        const timeFrame = o.timeFrame ? ` [${inlineText(o.timeFrame)}]` : '';
        lines.push(`- ${inlineText(o.measure)}${timeFrame}`);
        if (o.description) lines.push(`  ${o.description.trim()}`);
      }
    };
    if (outcomes.primaryOutcomes?.length)
      renderOutcomeList('Primary Outcomes', outcomes.primaryOutcomes);
    if (outcomes.secondaryOutcomes?.length || meta.totalSecondaryOutcomes != null)
      renderOutcomeList(
        'Secondary Outcomes',
        outcomes.secondaryOutcomes ?? [],
        meta.totalSecondaryOutcomes,
      );
    if (outcomes.otherOutcomes?.length || meta.totalOtherOutcomes != null)
      renderOutcomeList('Other Outcomes', outcomes.otherOutcomes ?? [], meta.totalOtherOutcomes);

    // Results summary — compact counts mirrored from the resultsSummary output
    // field (the heavy resultsSection is omitted from this tool). Renders every
    // resultsSummary field so content[] and structuredContent stay in parity.
    const rsum = result.resultsSummary;
    if (rsum) {
      const parts = [
        rsum.outcomeMeasures != null ? countLabel(rsum.outcomeMeasures, 'outcome measure') : '',
        rsum.seriousAdverseEvents != null
          ? countLabel(rsum.seriousAdverseEvents, 'serious adverse event')
          : '',
        rsum.otherAdverseEvents != null
          ? countLabel(rsum.otherAdverseEvents, 'other adverse event')
          : '',
        rsum.participantFlowPeriods != null
          ? countLabel(rsum.participantFlowPeriods, 'participant flow period')
          : '',
        rsum.baselineMeasures != null ? countLabel(rsum.baselineMeasures, 'baseline measure') : '',
      ].filter(Boolean);
      if (parts.length) {
        lines.push('');
        lines.push('## Results Summary');
        lines.push(parts.join(' | '));
        lines.push('Use clinicaltrials_get_study_results for full data.');
      }
    }

    // Central contacts
    if (contacts.centralContacts?.length) {
      lines.push('');
      lines.push('## Contacts');
      for (const c of contacts.centralContacts) {
        lines.push(`- ${contactLine(c)}`);
      }
    }

    // Overall officials — study leadership, distinct from the central contacts.
    if (contacts.overallOfficials?.length) {
      lines.push('');
      lines.push('## Overall Officials');
      for (const official of contacts.overallOfficials) {
        const parts = [official.name, official.role, official.affiliation]
          .map((part) => inlineText(part))
          .filter(Boolean);
        if (parts.length) lines.push(`- ${parts.join(' | ')}`);
      }
    }

    // Locations — render every site present in the (already filtered) study.
    // A filter that left no site — a nearLocation radius, or locationLimit=0 —
    // still renders the header and the reason: omitting the section makes "sites
    // exist, none returned" indistinguishable from "this study publishes no sites
    // at all", which is the opposite conclusion. Either filter records
    // the upstream total when it drops a site, and a study with no upstream sites
    // never runs one, so it still renders nothing.
    const locs = (contacts.locations ?? []) as LocationWithDistance[];
    if (locs.length || meta.totalLocations != null) {
      const total = meta.totalLocations ?? locs.length;
      lines.push('');
      let header = `## Locations (${locs.length}`;
      if (meta.nearLocation) {
        const around = `${meta.nearLocation.radiusMi} mi of ${meta.nearLocation.lat.toFixed(3)},${meta.nearLocation.lon.toFixed(3)}`;
        // A limit that trimmed the in-range sites makes the count the shown
        // sites, not the in-range ones: "0 within 50 mi" would deny sites
        // the limit only left out.
        header +=
          meta.locationLimit != null
            ? ` shown by locationLimit=${meta.locationLimit} of the sites within ${around}; ${total} total`
            : ` within ${around} of ${total} total`;
        if (meta.locationsWithoutGeo) {
          header += `, ${meta.locationsWithoutGeo} without coordinates skipped`;
        }
        header += ')';
      } else if (total > locs.length) {
        header += ` of ${total} total)`;
      } else {
        header += ` total)`;
      }
      lines.push(header);
      if (locs.length === 0) {
        // The limit, missing coordinates, and distance each empty the list for a
        // different reason and get different recovery guidance. The limit is
        // echoed only when sites reached it, so it is the cause whenever present.
        const noun = total === 1 ? 'site' : 'sites';
        if (meta.locationLimit != null)
          lines.push(
            meta.nearLocation
              ? `Left out by locationLimit=${meta.locationLimit}. Omit locationLimit to see the sites within the radius.`
              : `Left out by locationLimit=${meta.locationLimit}. Omit locationLimit to see all ${total} ${noun}.`,
          );
        else
          lines.push(
            meta.locationsWithoutGeo === total
              ? `No sites could be matched by distance — all ${total} published ${noun} lack coordinates. Omit nearLocation to see the full list.`
              : `No sites within the requested radius. Widen radiusMi, or omit nearLocation to see all ${total} ${noun}.`,
          );
      }
      for (const loc of locs) {
        const parts = [loc.facility, loc.city, loc.state, loc.zip, loc.country].filter(Boolean);
        const statusNote = loc.status ? ` [${loc.status}]` : '';
        const geoNote = loc.geoPoint ? ` (${loc.geoPoint.lat}, ${loc.geoPoint.lon})` : '';
        const distNote = loc.distanceMi != null ? ` (${loc.distanceMi.toFixed(1)} mi)` : '';
        lines.push(oneLine(`- ${inlineText(parts.join(', '))}${statusNote}${geoNote}${distNote}`));
        for (const c of loc.contacts ?? []) {
          const line = contactLine(c);
          if (line) lines.push(`  Contact: ${line}`);
        }
      }
    }

    // IPD sharing
    if (
      ipd.ipdSharing ||
      ipd.description ||
      ipd.timeFrame ||
      ipd.infoTypes?.length ||
      ipd.accessCriteria ||
      ipd.url
    ) {
      lines.push('');
      lines.push('## IPD Sharing');
      if (ipd.ipdSharing) lines.push(oneLine(`**Plan:** ${ipd.ipdSharing}`));
      if (ipd.infoTypes?.length) lines.push(oneLine(`**Info Types:** ${ipd.infoTypes.join(', ')}`));
      if (ipd.timeFrame) lines.push(oneLine(`**Time Frame:** ${ipd.timeFrame}`));
      if (ipd.accessCriteria) lines.push(`**Access Criteria:** ${ipd.accessCriteria}`);
      if (ipd.url) lines.push(`**URL:** ${inlineUrl(ipd.url)}`);
      if (ipd.description) lines.push(ipd.description.trim());
    }

    // Documents (protocol, consent, SAP, etc.)
    const docModule = s.documentSection?.largeDocumentModule;
    const docs = docModule?.largeDocs;
    if (docModule?.noSap != null)
      lines.push(`**No Statistical Analysis Plan:** ${yesNo(docModule.noSap)}`);
    if (docs?.length) {
      lines.push('');
      lines.push(`## Documents (${docs.length})`);
      for (const d of docs) {
        const kinds = [
          d.hasProtocol ? 'Protocol' : '',
          d.hasSap ? 'SAP' : '',
          d.hasIcf ? 'ICF' : '',
        ].filter(Boolean);
        const label = d.label ?? d.typeAbbrev ?? d.filename ?? 'Document';
        const kindStr = kinds.length ? ` (${kinds.join('+')})` : '';
        const date = d.uploadDate ? ` [${d.uploadDate}]` : '';
        lines.push(oneLine(`- ${inlineText(label)}${kindStr}${date}`));
        const detail = [
          d.typeAbbrev && d.typeAbbrev !== label ? `type: ${inlineText(d.typeAbbrev)}` : '',
          d.date ? `document date: ${d.date}` : '',
          d.filename && d.filename !== label ? `file: ${inlineText(d.filename)}` : '',
          d.size != null ? `${d.size} bytes` : '',
          // Whole, not shortened or linkified: the URL is the retrieval path a
          // content[]-only client has, and it has to survive as literal text.
          d.downloadUrl ? `download: ${inlineUrl(d.downloadUrl)}` : '',
        ].filter(Boolean);
        if (detail.length) lines.push(`  ${oneLine(detail.join(' | '))}`);
      }
    }
    // References — a list referenceLimit=0 emptied keeps its heading, total, and
    // the reason, whether or not seeAlsoLinks or availIpds would render it.
    if (
      references.references?.length ||
      references.seeAlsoLinks?.length ||
      references.availIpds?.length ||
      meta.totalReferences != null
    ) {
      lines.push('');
      const refCount = references.references?.length ?? 0;
      const refSuffix =
        meta.totalReferences != null && meta.totalReferences > refCount
          ? ` (${refCount} of ${meta.totalReferences})`
          : '';
      lines.push(`## References${refSuffix}`);
      if (refCount === 0 && meta.totalReferences != null)
        lines.push(
          `Left out by referenceLimit=${meta.referenceLimit}. Omit referenceLimit to see all ${meta.totalReferences}.`,
        );
      for (const r of references.references ?? []) lines.push(...formatReferenceLines(r));
      for (const link of references.seeAlsoLinks ?? []) {
        const url = inlineUrl(link.url);
        lines.push(oneLine(`- See also: ${link.label ?? url}${url ? ` — ${url}` : ''}`));
      }
      for (const availIpd of references.availIpds ?? []) {
        const parts = [
          inlineText(availIpd.type),
          inlineText(availIpd.id),
          inlineUrl(availIpd.url),
          availIpd.comment,
        ].filter(Boolean);
        if (parts.length) lines.push(oneLine(`- Available IPD: ${parts.join(' — ')}`));
      }
    }

    // Annotations — unposted-results and FDAAA violation notices. Rare, but the
    // reason a completed study has no results is exactly what a caller asking
    // about results needs to see.
    const annotation = s.annotationSection?.annotationModule;
    const unposted = annotation?.unpostedAnnotation;
    const violation = annotation?.violationAnnotation;
    if (unposted || violation) {
      lines.push('');
      lines.push('## Annotations');
      if (unposted?.unpostedResponsibleParty)
        lines.push(
          `**Unposted Responsible Party:** ${inlineText(unposted.unpostedResponsibleParty)}`,
        );
      for (const event of unposted?.unpostedEvents ?? []) {
        const parts = [event.type, event.date, event.dateUnknown ? 'date unknown' : ''].filter(
          Boolean,
        );
        if (parts.length) lines.push(oneLine(`- Unposted: ${parts.join(' | ')}`));
      }
      for (const event of violation?.violationEvents ?? []) {
        const parts = [
          event.type,
          event.creationDate ? `created ${event.creationDate}` : '',
          event.issuedDate ? `issued ${event.issuedDate}` : '',
          event.releaseDate ? `released ${event.releaseDate}` : '',
          event.postedDate ? `posted ${event.postedDate}` : '',
          event.resetDate ? `reset ${event.resetDate}` : '',
          event.dateUnknown ? 'date unknown' : '',
        ].filter(Boolean);
        lines.push(oneLine(`- Violation: ${parts.join(' | ')}`));
        if (event.description) lines.push(`  ${proseText(event.description.trim())}`);
      }
    }

    // Registry submission tracking from derivedSection.
    const misc = s.derivedSection?.miscInfoModule;
    if (misc?.removedCountries?.length)
      lines.push(`**Removed Countries:** ${inlineText(misc.removedCountries.join(', '))}`);
    const tracking = misc?.submissionTracking;
    if (tracking) {
      const trackingParts = labeledParts([
        ['Estimated Results First Submit', tracking.estimatedResultsFirstSubmitDate],
        ['First MCP Post', dateWithType(tracking.firstMcpInfo?.postDateStruct)],
      ]);
      if (trackingParts.length)
        lines.push(oneLine(`**Submission Tracking:** ${trackingParts.join(' | ')}`));
      for (const info of tracking.submissionInfos ?? []) {
        const parts = [
          info.mcpReleaseN != null ? `MCP release ${info.mcpReleaseN}` : '',
          info.releaseDate ? `released ${info.releaseDate}` : '',
          info.unreleaseDate ? `unreleased ${info.unreleaseDate}` : '',
          info.unreleaseDateUnknown ? 'unrelease date unknown' : '',
          info.resetDate ? `reset ${info.resetDate}` : '',
        ].filter(Boolean);
        if (parts.length) lines.push(oneLine(`- Submission: ${parts.join(' | ')}`));
      }
    }

    const otherFields = formatRemainingStudyFields(
      result.study,
      SECTIONS_RENDERED,
      UNCAPPED_FIELDS,
    );
    if (otherFields.length) {
      lines.push('');
      lines.push('## Other Fields');
      lines.push(...otherFields);
    }

    // Filters Applied footer — guarantees every filtersApplied field appears
    // in content[] too (format-parity), independent of which sections rendered.
    const filterParts: string[] = [];
    if (meta.locationLimit != null) filterParts.push(`locationLimit=${meta.locationLimit}`);
    if (meta.outcomeLimit != null) filterParts.push(`outcomeLimit=${meta.outcomeLimit}`);
    if (meta.referenceLimit != null) filterParts.push(`referenceLimit=${meta.referenceLimit}`);
    if (meta.totalLocations != null) filterParts.push(`totalLocations=${meta.totalLocations}`);
    if (meta.locationsWithoutGeo != null)
      filterParts.push(`locationsWithoutGeo=${meta.locationsWithoutGeo}`);
    if (meta.totalSecondaryOutcomes != null)
      filterParts.push(`totalSecondaryOutcomes=${meta.totalSecondaryOutcomes}`);
    if (meta.totalOtherOutcomes != null)
      filterParts.push(`totalOtherOutcomes=${meta.totalOtherOutcomes}`);
    if (meta.totalReferences != null) filterParts.push(`totalReferences=${meta.totalReferences}`);
    if (meta.nearLocation) {
      filterParts.push(
        `nearLocation=(lat=${meta.nearLocation.lat}, lon=${meta.nearLocation.lon}, radiusMi=${meta.nearLocation.radiusMi})`,
      );
    }
    if (filterParts.length) {
      lines.push('');
      lines.push(`*Filters applied: ${filterParts.join(', ')}*`);
    }

    const versionHolder = misc?.versionHolder;
    if (versionHolder) {
      lines.push('');
      lines.push(oneLine(`*Data version: ${versionHolder}*`));
    }

    return [{ type: 'text', text: lines.join('\n') }];
  },
});
