/**
 * @fileoverview Shared recovery hint strings for error contracts surfaced
 * across multiple tools and resources. Centralizing keeps wire-payload
 * guidance consistent when the same failure reason fires from different
 * surfaces — the service throws only `data.reason`, and the framework fills
 * `data.recovery` from whichever tool or resource contract declares it.
 * @module mcp-server/tools/utils/recovery-hints
 */

export const RECOVERY_HINTS = {
  blank_value:
    'Supply a value containing non-whitespace, or for a list parameter at least one non-blank entry. Only when the parameter is optional and you meant to leave it unset, omit it entirely instead — whitespace, an empty list, or a blank list entry does not leave it unset.',
  study_not_found:
    'Verify the NCT ID at clinicaltrials.gov or call clinicaltrials_search_studies to discover a valid identifier.',
  ids_not_found:
    'Verify each NCT ID exists at clinicaltrials.gov, or call clinicaltrials_search_studies first to discover valid identifiers.',
  field_invalid:
    'Call clinicaltrials_get_field_definitions to browse the field tree; use PascalCase piece names like OverallStatus, Phase, or StudyType. AREA expressions and clinicaltrials_get_field_values take leaf pieces only: LeadSponsorName, not the group LeadSponsor.',
  enum_invalid:
    'Call clinicaltrials_get_field_values with fields=["OverallStatus"] or fields=["Phase"] to see the valid enum values the filter accepts.',
  query_parse_error:
    'Close every `(`, `[`, and `"`, give each AND, OR, and NOT a term to join, and write operators in uppercase: AREA[FieldName]value, SEARCH[Location](…), or AREA[FieldName]RANGE[min, max] with each bound a number, an age such as 18 years, a yyyy-MM-dd date, MIN, or MAX. Text that only looks like syntax goes in double quotes, as "HER2[2+]", in query, a *Query parameter, or advancedFilter; in conditions, clinicaltrials_find_eligible strips double quotes, so give it plain condition names, one per entry. Call clinicaltrials_get_field_definitions to look up a FieldName.',
  geo_invalid:
    'Build geoFilter as distance(lat,lon,radius) with a `mi` or `km` suffix on the radius and every number in plain decimal digits, e.g. distance(47.6062,-122.3321,50mi). Keep latitude within [-90, 90], longitude within [-180, 180], and the radius above 0. Look up the city coordinates first.',
  sort_invalid:
    'Set sort to FieldName:asc or FieldName:desc on a date or numeric field, e.g. LastUpdatePostDate:desc or EnrollmentCount:desc, or to @relevance — at most 2 fields, comma-separated. Call clinicaltrials_get_field_definitions to confirm the PascalCase field name and its type.',
  page_token_invalid:
    'Re-run the same search criteria without pageToken to restart from the first page, then pass each nextPageToken back unchanged. Tokens expire when ClinicalTrials.gov refreshes its data, so continue a walk promptly rather than storing a token for later.',
  path_not_found:
    'Call clinicaltrials_get_field_definitions with mode="search" and query="phase" (or "enrollment") to find a path by concept, or mode="overview" for the top-level sections. An index-only piece such as NumLocations is found only by the same drill with includeIndexedOnly: true.',
  mode_mismatch:
    'Each mode reads its own arguments: "search" takes query (and limit), "drill" takes path (and includeIndexedOnly), "overview" takes none. Drop the argument the selected mode does not read, or re-issue the call under the mode that reads it.',
  mode_requires:
    'mode="search" needs `query` (a keyword such as "enrollment"); mode="drill" needs `path` (a dot-notation path such as "protocolSection.designModule"). Pass the argument the selected mode reads, or use mode="overview" to list the top-level sections first.',
  request_too_long:
    'Shorten the longest inputs — a free-text query, advancedFilter, or a long fields or conditions list — or split a long list across several calls with fewer entries each, so the request URL fits within the length ClinicalTrials.gov accepts.',
  cohort_too_large:
    'Narrow the query and repeat the call, for example with statusFilter, phaseFilter, or advancedFilter AREA[StudyFirstPostDate]RANGE[2020-01-01, MAX]; without groupBy, a call returns the total for a narrower query in one request. When the field has a few known values, count each one instead, as with AREA[Phase]PHASE3. For values across the whole registry, call clinicaltrials_get_field_values.',
  cohort_changed: 'Repeat the same call unchanged; the registry updates its data about once a day.',
  rate_limited:
    'ClinicalTrials.gov rate-limited the request; wait about a minute before trying again.',
  request_queue_full: 'Wait retryAfter seconds, then repeat the same call unchanged.',
  retry_deadline_exceeded:
    'Retry after a minute or two. If the call asked for a lot at once — a large pageSize, many fields, or many nctIds — ask for less.',
  upstream_timeout:
    'Retry after a few minutes. If it fails again, narrow the request — a more specific query or filter, a smaller pageSize, or fewer fields or nctIds — so ClinicalTrials.gov has less to compute and return.',
  // The two timeouts of a call for one document, which has nothing to narrow.
  document_deadline_exceeded:
    'Repeat the same call after a minute or two. If it fails again, give the user the file’s URL to open; clinicaltrials_get_study_record lists it as downloadUrl.',
  document_timeout:
    'Repeat the same call after a few minutes. If it fails again, give the user the file’s URL to open; clinicaltrials_get_study_record lists it as downloadUrl.',
  upstream_unavailable:
    'Retry the same call unchanged after a few minutes — the arguments were not at fault. If it keeps failing, ClinicalTrials.gov is down; tell the user rather than rewording the query.',
  upstream_rejected:
    'Do not retry the same call right away or reword it — ClinicalTrials.gov refused it for a reason unrelated to the arguments, and it will refuse again. Tell the user the registry is not serving this request, and try again later.',
} as const;
