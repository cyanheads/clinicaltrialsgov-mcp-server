<div align="center">
  <h1>clinicaltrialsgov-mcp-server</h1>
  <p><b>Search ClinicalTrials.gov trials, retrieve study details, results, and protocol text, and match patients to candidate trials via MCP. STDIO or Streamable HTTP.</b>
  <div>8 Tools • 1 Resource • 1 Prompt • 1 Skill</div>
  </p>
</div>

<div align="center">

[![Version](https://img.shields.io/badge/Version-2.13.0-blue.svg?style=flat-square)](./CHANGELOG.md) [![License](https://img.shields.io/badge/License-Apache%202.0-orange.svg?style=flat-square)](./LICENSE) [![Docker](https://img.shields.io/badge/Docker-ghcr.io-2496ED?style=flat-square&logo=docker&logoColor=white)](https://github.com/users/cyanheads/packages/container/package/clinicaltrialsgov-mcp-server) [![MCP SDK](https://img.shields.io/badge/MCP%20SDK-^2.6.0-green.svg?style=flat-square)](https://modelcontextprotocol.io/) [![npm](https://img.shields.io/npm/v/clinicaltrialsgov-mcp-server?style=flat-square&logo=npm&logoColor=white)](https://www.npmjs.com/package/clinicaltrialsgov-mcp-server) [![TypeScript](https://img.shields.io/badge/TypeScript-^7.1.2-3178C6.svg?style=flat-square)](https://www.typescriptlang.org/) [![Bun](https://img.shields.io/badge/Bun-v1.5.0-blueviolet.svg?style=flat-square)](https://bun.sh/)

</div>

<div align="center">

[![Install in Claude Desktop](https://img.shields.io/badge/Install_in-Claude_Desktop-D97757?style=for-the-badge&logo=anthropic&logoColor=white)](https://github.com/cyanheads/clinicaltrialsgov-mcp-server/releases/latest/download/clinicaltrialsgov-mcp-server.mcpb) [![Install in Codex](https://img.shields.io/badge/Install_in-Codex-000000?style=for-the-badge&logo=data%3Aimage%2Fsvg%2Bxml%3Bbase64%2CPHN2ZyByb2xlPSJpbWciIHZpZXdCb3g9IjAgMCAyNCAyNCIgeG1sbnM9Imh0dHA6Ly93d3cudzMub3JnLzIwMDAvc3ZnIj48dGl0bGU%2BT3BlbkFJPC90aXRsZT48cGF0aCBmaWxsPSJ3aGl0ZSIgZD0iTTIyLjI4MTkgOS44MjExYTUuOTg0NyA1Ljk4NDcgMCAwIDAtLjUxNTctNC45MTA4IDYuMDQ2MiA2LjA0NjIgMCAwIDAtNi41MDk4LTIuOUE2LjA2NTEgNi4wNjUxIDAgMCAwIDQuOTgwNyA0LjE4MThhNS45ODQ3IDUuOTg0NyAwIDAgMC0zLjk5NzcgMi45IDYuMDQ2MiA2LjA0NjIgMCAwIDAgLjc0MjcgNy4wOTY2IDUuOTggNS45OCAwIDAgMCAuNTExIDQuOTEwNyA2LjA1MSA2LjA1MSAwIDAgMCA2LjUxNDYgMi45MDAxQTUuOTg0NyA1Ljk4NDcgMCAwIDAgMTMuMjU5OSAyNGE2LjA1NTcgNi4wNTU3IDAgMCAwIDUuNzcxOC00LjIwNTggNS45ODk0IDUuOTg5NCAwIDAgMCAzLjk5NzctMi45MDAxIDYuMDU1NyA2LjA1NTcgMCAwIDAtLjc0NzUtNy4wNzI5em0tOS4wMjIgMTIuNjA4MWE0LjQ3NTUgNC40NzU1IDAgMCAxLTIuODc2NC0xLjA0MDhsLjE0MTktLjA4MDQgNC43NzgzLTIuNzU4MmEuNzk0OC43OTQ4IDAgMCAwIC4zOTI3LS42ODEzdi02LjczNjlsMi4wMiAxLjE2ODZhLjA3MS4wNzEgMCAwIDEgLjAzOC4wNTJ2NS41ODI2YTQuNTA0IDQuNTA0IDAgMCAxLTQuNDk0NSA0LjQ5NDR6bS05LjY2MDctNC4xMjU0YTQuNDcwOCA0LjQ3MDggMCAwIDEtLjUzNDYtMy4wMTM3bC4xNDIuMDg1MiA0Ljc4MyAyLjc1ODJhLjc3MTIuNzcxMiAwIDAgMCAuNzgwNiAwbDUuODQyOC0zLjM2ODV2Mi4zMzI0YS4wODA0LjA4MDQgMCAwIDEtLjAzMzIuMDYxNUw5Ljc0IDE5Ljk1MDJhNC40OTkyIDQuNDk5MiAwIDAgMS02LjE0MDgtMS42NDY0ek0yLjM0MDggNy44OTU2YTQuNDg1IDQuNDg1IDAgMCAxIDIuMzY1NS0xLjk3MjhWMTEuNmEuNzY2NC43NjY0IDAgMCAwIC4zODc5LjY3NjVsNS44MTQ0IDMuMzU0My0yLjAyMDEgMS4xNjg1YS4wNzU3LjA3NTcgMCAwIDEtLjA3MSAwbC00LjgzMDMtMi43ODY1QTQuNTA0IDQuNTA0IDAgMCAxIDIuMzQwOCA3Ljg3MnptMTYuNTk2MyAzLjg1NThMMTMuMTAzOCA4LjM2NCAxNS4xMTkyIDcuMmEuMDc1Ny4wNzU3IDAgMCAxIC4wNzEgMGw0LjgzMDMgMi43OTEzYTQuNDk0NCA0LjQ5NDQgMCAwIDEtLjY3NjUgOC4xMDQydi01LjY3NzJhLjc5Ljc5IDAgMCAwLS40MDctLjY2N3ptMi4wMTA3LTMuMDIzMWwtLjE0Mi0uMDg1Mi00Ljc3MzUtMi43ODE4YS43NzU5Ljc3NTkgMCAwIDAtLjc4NTQgMEw5LjQwOSA5LjIyOTdWNi44OTc0YS4wNjYyLjA2NjIgMCAwIDEgLjAyODQtLjA2MTVsNC44MzAzLTIuNzg2NmE0LjQ5OTIgNC40OTkyIDAgMCAxIDYuNjgwMiA0LjY2ek04LjMwNjUgMTIuODYzbC0yLjAyLTEuMTYzOGEuMDgwNC4wODA0IDAgMCAxLS4wMzgtLjA1NjdWNi4wNzQyYTQuNDk5MiA0LjQ5OTIgMCAwIDEgNy4zNzU3LTMuNDUzN2wtLjE0Mi4wODA1TDguNzA0IDUuNDU5YS43OTQ4Ljc5NDggMCAwIDAtLjM5MjcuNjgxM3ptMS4wOTc2LTIuMzY1NGwyLjYwMi0xLjQ5OTggMi42MDY5IDEuNDk5OHYyLjk5OTRsLTIuNTk3NCAxLjQ5OTctMi42MDY3LTEuNDk5N1oiLz48L3N2Zz4%3D)](https://developers.openai.com/codex/mcp) [![Install in GitHub Copilot](https://img.shields.io/badge/Install_in-GitHub_Copilot-000000?style=for-the-badge&logo=githubcopilot&logoColor=white)](https://vscode.dev/redirect?url=vscode:mcp/install?%7B%22name%22%3A%22clinicaltrialsgov-mcp-server%22%2C%22command%22%3A%22npx%22%2C%22args%22%3A%5B%22-y%22%2C%22clinicaltrialsgov-mcp-server%22%5D%7D)

[![Framework](https://img.shields.io/badge/Built%20on-@cyanheads/mcp--ts--core-67E8F9?style=flat-square)](https://www.npmjs.com/package/@cyanheads/mcp-ts-core)

</div>

<div align="center">

**Public Hosted Server:** [https://clinicaltrials.caseyjhand.com/mcp](https://clinicaltrials.caseyjhand.com/mcp)

</div>

---

## Overview

Search 600K+ studies on [ClinicalTrials.gov](https://clinicaltrials.gov/), the US National Library of Medicine's trial registry. Fetch full study records and posted results, read uploaded protocols, statistical analysis plans, and consent forms, discover fields and valid values, and match a patient's profile to recruiting trials. No API key required.

### Tools

| Tool | Description |
|:---|:---|
| `clinicaltrials_search_studies` | Search studies with full-text and field-specific queries, status/phase/geographic filters, pagination, sorting, and field selection |
| `clinicaltrials_get_study_record` | Fetch a single study by NCT ID — full protocol record with optional location/outcome/reference caps |
| `clinicaltrials_get_study_document` | Read the text of a study's uploaded protocol, statistical analysis plan, or consent form: its outline, the passages holding given words, or whole pages |
| `clinicaltrials_get_study_count` | Study count for a query, and with `groupBy` the top sponsors, countries, years, or other values among its studies |
| `clinicaltrials_get_field_values` | Discover valid values for API fields, with per-value study counts |
| `clinicaltrials_get_field_definitions` | Resolve valid field names — keyword search over names, titles, and descriptions, path drill-down, or top-level overview |
| `clinicaltrials_get_study_results` | Fetch posted results — outcomes, adverse events, participant flow, baseline — for completed studies; a study without posted results is answered with the journal articles its record lists as reporting them |
| `clinicaltrials_find_eligible` | Match patient demographics and conditions, with an optional biomarker or treatment query, to candidate recruiting trials, by place name or by distance from the patient, without checking inclusion/exclusion criteria |

### Resources

| Resource | Description |
|:---|:---|
| `clinicaltrials://{nctId}` | Fetch a single clinical study by NCT ID as JSON, with capped lists and results replaced by counts |

### Prompts

| Prompt | Description |
|:---|:---|
| `analyze_trial_landscape` | Guides a data-driven clinical trial landscape analysis using the count and search tools |

### Skills

| Skill | Description |
|:---|:---|
| [`clinicaltrialsgov-guide`](./skills/clinicaltrialsgov-guide/SKILL.md) | Gates and query syntax the tool descriptions don't carry: study versus site recruiting status, overlapping phase counts, `RANGE` and `MISSING` with partial dates and open-ended age limits, grouped counts, searching scanned or unreadable document pages, the status vocabulary, and reading posted results |

Plugin installs load it from `skills/`; MCP clients that support the Skills extension read it as `skill://clinicaltrialsgov-guide/SKILL.md`. It also ships in the npm package and Docker image.

## Capability reference

### `clinicaltrials_search_studies` <sub>tool</sub>

- Free-text `query` plus field-specific `conditionQuery` / `interventionQuery` / `locationQuery` / `sponsorQuery` / `titleQuery` / `outcomeQuery`, `statusFilter` / `phaseFilter` enums (case and spacing variants, registry labels, and comma- or pipe-joined lists accepted), `advancedFilter` (`AREA[FieldName]value` / `RANGE[min, max]`), and `geoFilter` (`distance(lat,lon,radius)` with a `mi`/`km` suffix, numbers in plain decimal digits; spaces, letter case, and spelled-out units are accepted; a radius past 12,451 mi / 20,039 km is sent at that cap, which reaches the same sites); `pageSize` (default 10, no upper bound; above the server's per-page cap, 1,000 by default, a page is served at the cap with `truncated` / `shown` / `cap`), `pageToken` cursor, `sort` on up to 2 date or numeric fields (or `@relevance`)
- The `fields` named set the page cap, and a list takes the lowest one any of its names earns. `ResultsSection`, a module or group under it (`OutcomeMeasuresModule`, `AdverseEventsModule`), or a list the field metadata cannot check: 10 studies. A results leaf under two or more repeated groups: 10. `ProtocolSection`: 75. Any other module or group (`StatusModule`), a study-site leaf (`LocationCity`), a planned-outcome leaf (`PrimaryOutcomeMeasure`), a reference leaf (`ReferencePMID`), or a results leaf: 200. Everything else: the server's cap, which also applies wherever it is lower. The same `truncated` / `shown` / `cap` and a `notice` disclose a cut page
- Each query and filter parameter also accepts its ClinicalTrials.gov REST name (`query.cond` or `query_cond`, `filter.overallStatus`, `filter.geo`, …), and `condition`, `intervention`, `sponsor`, `phase`, `status`, `location`, `title`, `outcome`, `limit`, and `max_results` work as aliases too
- A plain `locationQuery` also searches the country field, so `USA`, `UK`, or `Czech Republic` find the country. In a comma-separated list ending in a country, state, or province (`Boston, USA`), each other place has to match at a site there. A well-known city needs no comma before its state or country (`San Diego CA`); `AND`, `OR`, `NOT`, and parentheses join lists (`Boston, USA OR Toronto, Canada`)
- Returns a compact index by default (`nctId`, `briefTitle`, `overallStatus`, `phases`, `enrollmentCount`, `hasResults`, …). Use `fields` with PascalCase pieces or full metadata paths for full values. Requested ZIP codes and contacts appear under their own site. If the query and filters leave no room in the request for the index's field list, the search reads whole records, at most 200 a page
- `nctIds` (up to 1000 entries, repeats collapsed) is served up to what fits one ClinicalTrials.gov request beside the other parameters — about 545 IDs on their own — with the rest returned unqueried in `deferredNctIds`, the same on every page of a walk
- A previous (alias) ID in `nctIds` finds its current study, which carries `requestedAliases` and `canonicalNctId`; a first page holding every match lists the IDs no study answers to in `unmatchedNctIds`, and a `notice` says when the page cannot settle them
- Pass `nextPageToken` back as `pageToken` with the same query, filters, and sort; `pageSize` and `fields` may change. If the next request would exceed 8,177 bytes, `notice` explains how to restart with shorter criteria and the page omits the token
- Typed errors: `blank_value`, `ids_not_found`, `field_invalid`, `enum_invalid`, `query_parse_error`, `geo_invalid`, `sort_invalid`, `page_token_invalid`, `request_too_long`, `rate_limited`, `request_queue_full`, `retry_deadline_exceeded`, `upstream_timeout`, `upstream_unavailable`, `upstream_rejected`

---

### `clinicaltrials_get_study_record` <sub>tool</sub>

- Full protocol record by `nctId`, with optional `locationLimit`, `outcomeLimit` / `referenceLimit`, and `nearLocation` (`lat`, `lon`, `radiusMi`) to bound and sort locations — none has an upper bound; a value past the list returns all of it, and `0` leaves that list out
- `filtersApplied` reports upstream totals when a cap trims a list; `resultsSection` is replaced by `resultsSummary` counts. Typed errors: `study_not_found`, `rate_limited`, `request_queue_full`, `retry_deadline_exceeded`, `upstream_timeout`, `upstream_unavailable`, `upstream_rejected`

---

### `clinicaltrials_get_study_document` <sub>tool</sub>

- `nctId` and optionally `document` (`protocol`, `sap`, `icf`, or a filename such as `Prot_000.pdf`; omitted, the study's only document, or its only protocol). With neither `find` nor `pages`, the answer is the page count and the PDF's outline, or the pages of its printed table of contents when it has no bookmarks
- `find` (one phrase or a list; an entry is never split) returns the passages holding any entry, with a match count per entry, paged by `limit` (default 20, no upper bound) / `offset` / `nextOffset` with `contextLines` (default 2) around each match. Case, accents, spaces, line breaks, hyphens, and quote style are ignored, numbers match whole, and there is no synonym lookup
- `pages` (`"82"`, `"82-84"`, `"82-84, 90"`; positions in the PDF from 1) returns those pages whole, or with `find` limits the search to them
- Every answer names the file read, its upload date and `downloadUrl`, and the study's `otherDocuments`. Pages with little or no text (scans, figures) and pages with letters that cannot be read are listed in `pagesWithoutText` / `garbledPages`, so an empty `find` over them does not mean the term is absent; text inside a picture on any other page is not read either. No OCR; table cells come row by row without their columns
- The text is the sponsor's own, from the PDF ClinicalTrials.gov serves; the registry's [terms](https://clinicaltrials.gov/about-site/terms-conditions) ask for attribution and the date, and some documents carry third-party copyright. Files up to 64 MiB are read
- Typed errors: `blank_value`, `pages_invalid`, `study_not_found`, `no_documents`, `document_not_found`, `document_ambiguous`, `document_unavailable`, `document_unreadable`, `document_too_large`, `rate_limited`, `request_queue_full`, `retry_deadline_exceeded`, `upstream_timeout`, `upstream_unavailable`, `upstream_rejected`

---

### `clinicaltrials_get_study_count` <sub>tool</sub>

- Same query and filter surface as `clinicaltrials_search_studies`; without `groupBy` it returns only `totalCount`, with no study data fetched
- `groupBy` (up to 5 fields, such as `LeadSponsorName`, `LocationCountry`, `StartDate` by year, `Phase`, or `ConditionMeshTerm`) reads every matching study, up to 20,000 holding up to 300,000 distinct values, and ranks each field's values by study count; `groupLimit` (default 25, no upper bound) sets how many are listed, with `distinctValues`, `otherCount`, and `missingCount` for the rest. Free text, numbers, NCT IDs, and coordinates cannot be grouped. Counts of a repeated field (`multiValued`) can sum above `totalCount`, and a site field counts every site of a matching study
- Typed errors: `blank_value`, `field_invalid`, `enum_invalid`, `query_parse_error`, `geo_invalid`, `request_too_long`, `cohort_too_large`, `cohort_changed`, `rate_limited`, `request_queue_full`, `retry_deadline_exceeded`, `upstream_timeout`, `upstream_unavailable`, `upstream_rejected`

---

### `clinicaltrials_get_field_values` <sub>tool</sub>

- One or more PascalCase leaf `fields` (e.g. `OverallStatus`, `Phase`; index-only pieces such as `NumLocations` and `StudyFirstPostYear` count too, and so do record alt names such as `OVERALL-STATUS`; a group such as `LeadSponsor` is refused with its leaf pieces named, and so is a search area such as `ConditionSearch`) — returns each field's type and top values with study counts (capped at 250 by the API), or `min` / `max` / `avg` for numeric and date fields and `trueCount` / `falseCount` for booleans
- STRING fields add their `longest` value; past 2,000 characters it is a preview flagged `truncated`, with the full `length` and a notice naming the `clinicaltrials_search_studies` call that returns the whole text. Free-text fields the API does not count distinct values on carry `uniqueValuesCounted: false`, marking their `uniqueValuesCount` of 0 as no count
- `multiValued` flags fields whose per-value counts can sum above the study total, index-only pieces under a repeated node included (`LocationCountryCode`). When the field metadata is unavailable or does not list a field, the flag is absent and a `notice` names the field as not determined, to be treated as possibly repeated. Typed errors: `blank_value`, `field_invalid`, `request_too_long`, `rate_limited`, `request_queue_full`, `retry_deadline_exceeded`, `upstream_timeout`, `upstream_unavailable`, `upstream_rejected`

---

### `clinicaltrials_get_field_definitions` <sub>tool</sub>

- Use `mode` to find PascalCase pieces by `query` (`search` over field names, titles, and descriptions; results carry `title` where the registry gives one; `limit` defaults to 20 with no upper bound), by `path` (`drill`, a dot-notation path or one piece name, case ignored), or by section (`overview`). Use record pieces in `fields`, leaves in `advancedFilter` and `clinicaltrials_get_field_values`, and date or numeric leaves in `sort`. Drilling with `includeIndexedOnly` marks pieces such as `NumLocations` with `indexedOnly: true`. These work like other leaves except in search `fields`
- Typed errors: `blank_value`, `mode_mismatch`, `mode_requires`, `path_not_found`, `rate_limited`, `request_queue_full`, `retry_deadline_exceeded`, `upstream_timeout`, `upstream_unavailable`, `upstream_rejected`

---

### `clinicaltrials_get_study_results` <sub>tool</sub>

- Up to 20 distinct `nctIds` fetched per call, with any further IDs (up to 500 entries) returned in `deferredNctIds`; `sections` (`outcomes`, `adverseEvents`, `participantFlow`, `baseline`, `moreInfo`), `summary` to condense a result set that can exceed 500KB per study, and `outcomeLimit` / `adverseEventLimit` with resumable `outcomeOffset` / `seriousEventOffset` / `otherEventOffset`
- `adverseEventTerm` (a string or a list of up to 500) keeps the serious and other events whose term or organ system contains an entry, ignoring case and accents and matching British and American spellings, with no synonym lookup; the event offsets then page the matching events, `topEvents` ranks them, and `filtersApplied` reports the match counts and unmatched entries. Event groups and their totals stay unfiltered
- `summary` keeps every adverse-event group's totals in `eventGroups` (`deathsNumAffected` / `deathsNumAtRisk`, `seriousNumAffected` / `seriousNumAtRisk`, `otherNumAffected` / `otherNumAtRisk`, each absent when the study publishes none) and the participant-flow `groups` roster with every period's `milestones` (`type`, and per-group `achievements` of `groupId` and `numSubjects`); milestone comments, drop/withdraw reasons, and recruitment details stay in full mode
- In `topEvents[].byGroup`, check `numAffected` and `numAtRisk` independently. A missing count renders as `?` and a reported zero as `0`
- A study without posted results gets an entry with `hasResults: false` and, when its record lists RESULT-type references, `resultPublications` (`pmid`, `citation`, `retractions` of `pmid` and `source`) in registry order, the same in summary and full mode; BACKGROUND and DERIVED references are not included. `studiesWithoutResults` lists these studies, and each still has its entry in `results`
- Per-study `fetchErrors` for requested IDs with no study on ClinicalTrials.gov, while any other failure — a failed batch request, a per-ID fetch that fails for another reason, a rate limit, a full request queue, the call's time budget, or a cancellation — ends the call with its own error; `canonicalNctId` when an alias ID resolves to another study. Typed errors: `blank_value`, `filter_not_applicable`, `offset_not_applicable`, `rate_limited`, `request_queue_full`, `retry_deadline_exceeded`, `upstream_timeout`, `upstream_unavailable`, `upstream_rejected`

---

### `clinicaltrials_find_eligible` <sub>tool</sub>

- `age` (whole number up to 120 years: 120 years, 1440 months, 6171 weeks, or 43200 days) with optional `ageUnit` (`years` default, `months`, `weeks`, `days`) for infants and young children, `sex` (`FEMALE` / `MALE` / `ALL`), `conditions[]` (ORed; an accented name is also searched without its accents), `query` (text a study must match as well as a condition, such as a biomarker or treatment, ANDed with `conditions`), `location` (`country` required, `state` / `city` optional; country synonyms such as `USA`, `UK`, and `Czech Republic`, and US state abbreviations, rank sites as the registry's spelling does; `near` (`lat`, `lon`, `radiusMi`, default 50, at least 1) in place of `state` / `city` matches by distance from the patient), `healthyVolunteer`, `recruitingOnly` (default true), `maxResults` (or `limit`; no upper bound, each call returns at most 50, disclosing the rest via `truncated` / `shown` / `cap` and a replayable `searchCriteria`), `locationLimit` (no upper bound; a value past the matched sites returns them all)
- Each returned site keeps every contact it registers in `contacts[]` (`name`, `role`, `phone`, `phoneExt`, `email`, whichever the registry has), beside the study's central contacts (which carry the same keys, `role` and `phoneExt` among them)
- `funnel` shows how a fuzzy condition match narrows by `query` (`queryMatched`, only with `query`), location, recruitment status (`statusMatched` only when `recruitingOnly` is true), then age, sex and any healthy-volunteer requirement. A count whose request failed after the search was answered is absent, never 0, and the `notice` names it; the candidates stay. Review inclusion and exclusion criteria separately with `clinicaltrials_get_study_record`
- With `location.near`, a study qualifies when one of its sites lies within `radiusMi` of the point, and each candidate returns its sites within the radius in any country, nearest first, each with `distanceMi` from the patient (the nearest measured site alone when none measures inside; the sites unmeasured when none publishes coordinates; one recruiting site is added when none of the sites listed recruits, or none is in `country` while a site there recruits, and it can lie past the radius). A `radiusMi` past 12,451 mi is sent as 12451, which reaches the same sites, and the notice says so. `near` echoes in the output, and `searchCriteria.geoFilter` carries the `distance(lat,lon,radiusMi)` value sent, so `clinicaltrials_search_studies` can replay the radius. `country` stays required and is still sent, but ClinicalTrials.gov matches it on any one site of the study, separately from the radius, so a candidate's sites in range can all lie across a border; `near` replaces `city` and `state`, which fail as `location_conflict` beside it
- Typed errors: `blank_value`, `location_conflict`, `field_invalid`, `enum_invalid`, `query_parse_error`, `request_too_long`, `rate_limited`, `request_queue_full`, `retry_deadline_exceeded`, `upstream_timeout`, `upstream_unavailable`, `upstream_rejected`

---

### `clinicaltrials://{nctId}` <sub>resource</sub>

- A previous (alias) ID in the URI returns its study under the current ID, in `nctId`
- Full protocol record as `application/json`, with locations, secondary/other outcomes, and references each capped at 50 — fixed server-side, no arguments
- Results data is replaced by `resultsSummary` counts; `truncated` and `filtersApplied` disclose what was capped, with `retrieval` naming the tools that fetch the full data
- Typed errors: `study_not_found`, `rate_limited`, `request_queue_full`, `retry_deadline_exceeded`, `upstream_timeout`, `upstream_unavailable`, `upstream_rejected`

---

### `analyze_trial_landscape` <sub>prompt</sub>

- Arguments: `topic` required; `focusAreas` (comma-separated) optional
- Returns one user message pointing the agent at the count (grouped with `groupBy`), search, field-discovery, and results tools for a data-driven landscape analysis

## Features

Built on [`@cyanheads/mcp-ts-core`](https://github.com/cyanheads/mcp-ts-core): stdio and Streamable HTTP transports, pluggable auth (`none` / `jwt` / `oauth`), swappable storage (`in-memory`, `filesystem`, `Supabase`, `Cloudflare KV/R2/D1`), structured logging with optional OpenTelemetry tracing.

ClinicalTrials.gov-specific:

- Type-safe client for the [ClinicalTrials.gov REST API v2](https://clinicaltrials.gov/data-api/api) — public, no authentication or API keys required
- Serialized request queue enforcing ClinicalTrials.gov's ~1 req/sec rate limit, with retry and exponential backoff on 408, 429, 500, 502, 503, and 504 responses, dropped or timed-out connections, an attempt's own timeout, and 200 bodies that are not the JSON the route serves (an HTML page, unparseable text, the wrong shape), all inside one 50-second budget per tool call or resource read — a hung upstream ends the call with a typed `retry_deadline_exceeded` error before an MCP client's 60-second request timeout. A request whose turn cannot come at least half a second before its call's budget ends is refused at once, unsent: as `request_queue_full` with the seconds to wait in `retryAfter` when others are waiting ahead, otherwise as `retry_deadline_exceeded`; a retry refused that way ends with the reason of the attempt before it. Any other status (the 400, 404, and 414 it translates itself aside), and a refused or unresolvable connection, is sent once and ends as `upstream_unavailable` (5xx other than 501, connection failures) or `upstream_rejected` (501, 3xx, other 4xx, an HTML page in place of the API's own 404), each with a reason code and no upstream body
- Auto-corrects field names passed to `fields`/`sort` (case, whitespace, legacy aliases like `RecruitmentStatus` → `OverallStatus`, a full path such as `protocolSection.statusModule.overallStatus` → `OverallStatus` in `fields`, a bare `relevance` → `@relevance` in `sort`) and the case of `AREA[…]` field names in `advancedFilter` and the query parameters (`AREA[overallstatus]` → `AREA[OverallStatus]`), index-only pieces and search areas included (`AREA[numlocations]`, `AREA[conditionsearch]`; `sort` takes the index-only counts such as `NumLocations` too; `clinicaltrials_get_field_values` also folds record alt names and index-only pieces, `overall-status` → `OverallStatus` and `numlocations` → `NumLocations`), and logs each correction
- Reads query text as ClinicalTrials.gov indexes it (curly apostrophes, closed curly double quotes, invisible characters), sends a comma between two quoted phrases or groups as `AND` (the registry matches nothing across it), refuses a `RANGE[]` with a blank side or a date no calendar has, and says when an accented word was searched in one spelling only or when bare NCT IDs made the registry ignore the other filters
- Geographic proximity search (`geoFilter` on search and count, `location.near` on eligibility) and nearest-site re-ranking, with no geocoding dependency
- Excludes the "unknown" enrollment sentinel (`99999999`) from searches and counts by default; `includeUnknownEnrollment` brings it back

Agent-friendly output:

- Provenance — search, count, and eligibility tools echo `searchCriteria`; `clinicaltrials_search_studies` and `clinicaltrials_get_study_results` name `canonicalNctId` when an alias ID resolves to another study
- Graceful partial failure — `clinicaltrials_get_study_results` returns per-study `fetchErrors` for IDs that name no study, and `studiesWithoutResults` for studies with nothing posted, instead of failing the whole batch
- Typed errors — each tool returns `reason` codes (`study_not_found`, `blank_value`, …), and bounded lists carry a `next*Offset` only when more remains
- Response shaping — search and eligibility return a compact index by default instead of the ~70KB full record

## Getting started

### Public Hosted Instance

A public instance is available at `https://clinicaltrials.caseyjhand.com/mcp` — no installation required. Point any MCP client at it via Streamable HTTP:

```json
{
  "mcpServers": {
    "clinicaltrialsgov-mcp-server": {
      "type": "streamable-http",
      "url": "https://clinicaltrials.caseyjhand.com/mcp"
    }
  }
}
```

### Self-Hosted / Local

Add the following to your MCP client configuration file.

```json
{
  "mcpServers": {
    "clinicaltrialsgov-mcp-server": {
      "type": "stdio",
      "command": "bunx",
      "args": ["clinicaltrialsgov-mcp-server@latest"],
      "env": {
        "MCP_TRANSPORT_TYPE": "stdio",
        "MCP_LOG_LEVEL": "info"
      }
    }
  }
}
```

Or with npx (no Bun required):

```json
{
  "mcpServers": {
    "clinicaltrialsgov-mcp-server": {
      "type": "stdio",
      "command": "npx",
      "args": ["-y", "clinicaltrialsgov-mcp-server@latest"],
      "env": {
        "MCP_TRANSPORT_TYPE": "stdio",
        "MCP_LOG_LEVEL": "info"
      }
    }
  }
}
```

Or with Docker:

```json
{
  "mcpServers": {
    "clinicaltrialsgov-mcp-server": {
      "type": "stdio",
      "command": "docker",
      "args": ["run", "-i", "--rm", "-e", "MCP_TRANSPORT_TYPE=stdio", "ghcr.io/cyanheads/clinicaltrialsgov-mcp-server:latest"]
    }
  }
}
```

For Streamable HTTP, set the transport and start the server:

```sh
MCP_TRANSPORT_TYPE=http MCP_HTTP_PORT=3010 bun run start:http
# Server listens at http://localhost:3010/mcp
```

### Prerequisites

- [Bun v1.5.0](https://bun.sh/) or higher (or Node.js v24+).

### Installation

1. **Clone the repository:**

```sh
git clone https://github.com/cyanheads/clinicaltrialsgov-mcp-server.git
```

2. **Navigate into the directory:**

```sh
cd clinicaltrialsgov-mcp-server
```

3. **Install dependencies:**

```sh
bun install
```

## Configuration

All configuration is optional — the server works with defaults and no API keys.

| Variable | Description | Default |
|:---|:---|:---|
| `CT_API_BASE_URL` | ClinicalTrials.gov API base URL. | `https://clinicaltrials.gov/api/v2` |
| `CT_REQUEST_TIMEOUT_MS` | Timeout in milliseconds for each attempt at a ClinicalTrials.gov request; a positive integer. An attempt ends sooner when its tool call or resource read runs out of its 50-second budget, which covers every request, retry, and wait the call makes. | `30000` |
| `CT_MAX_PAGE_SIZE` | Most studies one `clinicaltrials_search_studies` page returns; an integer ≥ 1, values above 1000 clamp to 1000. Some `fields` lists take a fixed lower cap. | `1000` |
| `CT_UNIT_AGE_BOUNDS` | Per-unit age bounds on `clinicaltrials_find_eligible`: `true` accepts `age` up to 120 years in its `ageUnit` (1440 months, 6171 weeks, 43200 days); `false` bounds it at 120 in every unit. | `true` |
| `MCP_TRANSPORT_TYPE` | Transport: `stdio` or `http`. | `stdio` |
| `MCP_HTTP_PORT` | Port for HTTP server. | `3010` |
| `MCP_SESSION_MODE` | HTTP session mode: `stateless`, `stateful`, or `auto`. | `stateless` |
| `MCP_AUTH_MODE` | Auth mode: `none`, `jwt`, or `oauth`. | `none` |
| `MCP_LOG_LEVEL` | Log level (RFC 5424). | `info` |
| `LOGS_DIR` | Directory for log files (Node.js only). A relative path resolves against the application root, which for an installed server is the server package's own directory. | `<app-root>/logs` |
| `OTEL_ENABLED` | Enable OpenTelemetry tracing. | `false` |
| `MCP_USAGE_REPORTING` | **Off unless set to `true`.** Opt in to a daily summary of tool-call counts, failure types, and latency, sent to the server's author. Never includes argument values, results, or error messages. Respects `DO_NOT_TRACK`. See [Usage reports](#usage-reports). | unset (off) |
| `OTEL_EXPORTER_OTLP_ENDPOINT` | OTLP base URL for traces and metrics. | — |
| `OTEL_EXPORTER_OTLP_LOGS_ENDPOINT` | OTLP endpoint for log export. | — |
| `LOG_TOOL_FAILURE_PAYLOADS` | Log each failed tool call's arguments and result, redacted by key name and capped at `LOG_TOOL_FAILURE_PAYLOAD_MAX_BYTES` (default `16384`). A secret inside a free-form value is not redacted. | `false` |

See [`.env.example`](./.env.example) for the full list of optional overrides.

### Usage reports

Usage reports (telemetry) are **off by default**. Nothing is sent unless you set `MCP_USAGE_REPORTING=true`, and `DO_NOT_TRACK` is respected: any value other than `0`, `false`, `no`, or `off` keeps reports off.

When on, the server sends a summary to `https://telemetry.cyanheads.com/v1/reports` once a day and at shutdown: tool-call counts, failure types, latency, the server and runtime versions, OS, and CPU architecture. It identifies the install only by a keyed hash of a random ID and never includes argument values, results, error messages, environment values, or hostnames. Set `MCP_USAGE_REPORTING_ENDPOINT` to use your own receiver. [Full report format](https://github.com/cyanheads/mcp-ts-core/blob/main/framework-skills/api-telemetry/SKILL.md#usage-reports).

## Running the server

### Local development

- **Build and run:**

  ```sh
  # One-time build
  bun run rebuild

  # Run the built server
  bun run start:http
  # or
  bun run start:stdio
  ```

- **Run checks and tests:**

  ```sh
  bun run devcheck   # Lint, format, typecheck, and security audit
  bun run test       # Vitest test suite
  bun run lint:mcp   # Validate MCP definitions against spec
  ```

### Docker

```sh
docker build -t clinicaltrialsgov-mcp-server .
docker run --rm -p 3010:3010 clinicaltrialsgov-mcp-server
```

The Dockerfile defaults to HTTP transport, stateless session mode, and logs to `/var/log/clinicaltrialsgov-mcp-server`. OpenTelemetry peer dependencies are installed by default — build with `--build-arg OTEL_ENABLED=false` to omit them.

## Project structure

| Directory | Purpose |
|:---|:---|
| `src/index.ts` | `createApp()` entry point — registers tools/resources/prompts/skills and inits the ClinicalTrials.gov and study document services. |
| `src/config` | Server-specific environment variable parsing and validation with Zod. |
| `src/mcp-server/tools` | Tool definitions (`*.tool.ts`). |
| `src/mcp-server/resources` | Resource definitions (`*.resource.ts`). |
| `src/mcp-server/prompts` | Prompt definitions (`*.prompt.ts`). |
| `src/services/clinical-trials` | ClinicalTrials.gov REST API v2 client — retry, rate limiting, field search, grouped counts, types. |
| `src/services/study-documents` | Fetches uploaded study PDFs from the ClinicalTrials.gov file server and reads their text. |
| `skills/` | The published `clinicaltrialsgov-guide` skill for agents calling the tools. |
| `tests/` | Unit and integration tests. |

## Development guide

See [`CLAUDE.md`](./CLAUDE.md) for development guidelines and architectural rules. The short version:

- Handlers throw, framework catches — no `try/catch` in tool logic
- Use `ctx.log` for request-scoped logging, no `console` calls
- Register new tools and resources via the barrels in `src/mcp-server/*/definitions/index.ts`
- Validate raw API responses, normalize to domain types, and never fabricate missing fields

## Contributing

Issues are welcome. Run checks and tests before submitting:

```sh
bun run devcheck
bun run test
```

## License

Apache-2.0 — see [LICENSE](LICENSE) for details.
