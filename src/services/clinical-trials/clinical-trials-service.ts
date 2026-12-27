/**
 * @fileoverview ClinicalTrials.gov REST API v2 client with retry, rate limiting, and timeout.
 * @module services/clinical-trials/clinical-trials-service
 */

import type { Context } from '@cyanheads/mcp-ts-core';
import {
  internalError,
  JsonRpcErrorCode,
  McpError,
  notFound,
  rateLimited,
  requestCancelled,
  serviceUnavailable,
  timeout,
  validationError,
} from '@cyanheads/mcp-ts-core/errors';
import { createPacer, withRetry } from '@cyanheads/mcp-ts-core/utils';
import {
  getServerConfig,
  type ServerConfig,
  UPSTREAM_MAX_PAGE_SIZE,
} from '@/config/server-config.js';
import { CALL_BUDGET_MS, deadlineExceeded, remainingMs, untilCallEnds } from './call-budget.js';
import { buildDocumentDownloadUrl } from './document-url.js';
import {
  type AreaLookup,
  buildExtendedIndex,
  buildFieldIndex,
  buildStatisticsIndex,
  type ExtendedIndex,
  type ExtendedName,
  type FieldIndex,
  type FieldIndexEntry,
  indexOnlyNames,
  isArrayType,
  isSortable,
  isStruct,
  missesRecordTier,
  nearestPieces,
  resolveName,
  type StatisticsIndex,
  searchAreaNames,
  searchFields,
  valueType,
  withoutHistoric,
} from './field-search.js';
import { geoFilterShapeMessage } from './geo-filter-message.js';
import { queryEncodedBytes } from './query-bytes.js';
import {
  type FieldBreakdown,
  FieldTally,
  GROUP_BY_HINT,
  GROUPED_VALUES_HINT,
  GROUPING_MAX_STUDIES,
  GROUPING_MAX_VALUES,
  type GroupField,
  groupFieldOf,
  NARROWING_LITERALS,
  ungrouped,
} from './study-groups.js';
import {
  type CountParams,
  type FieldNode,
  type FieldValueStats,
  isStudyCount,
  type PagedStudiesResponse,
  type RawStudyShape,
  type SearchAreaGroup,
  type SearchParams,
  type Study,
  type StudyDocuments,
} from './types.js';
import {
  attemptFailed,
  connectionFailure,
  exhausted,
  type FailedAttempt,
  isMarkup,
  isRecord,
  RETRYABLE_STATUS,
  type RetryableFailure,
  untranslatedStatus,
} from './upstream-failures.js';

const DEFAULT_MAX_RETRIES = 3;
const DEFAULT_BASE_BACKOFF_MS = 1000;
const DEFAULT_MAX_BACKOFF_MS = 30_000;
/** Least time between two request starts — ClinicalTrials.gov allows about one a second. */
const MIN_INTERVAL_MS = 1000;
/**
 * Budget a wait for a request slot leaves for the answer. The pacer times each
 * gap from the previous start, so timers that run late add up along the queue
 * (61–91 ms over 49 gaps, measured 2026-12-16 on Bun and Node). Half a gap
 * covers that and most answers; a whole one would cost the queue its last place.
 */
const ANSWER_RESERVE_MS = MIN_INTERVAL_MS / 2;
/**
 * Parameters of every `/studies/metadata` read whose answer reaches a caller or
 * the field index. Upstream leaves the descriptions of 216 record fields out of
 * the default read and gives them only here, with the pieces of an earlier data
 * model beside them, which withoutHistoric drops (2026-12-22). The rest of the
 * tree is the same.
 */
const METADATA_PARAMS = { includeHistoricOnly: 'true' };
/**
 * Timeout for each reference read (shareRead): the field index's
 * `/studies/metadata?includeHistoricOnly=true` (~191 KB), and the two behind the
 * second AREA[] and `sort` tier, `/studies/metadata?includeIndexedOnly=true`
 * (~198 KB) and `/studies/search-areas` (~25 KB). Measured at 0.14–0.26 s (2026-12-22), and
 * 0.16–0.31 s and 0.12–0.66 s (2026-11-03); 5 s is many times the slowest.
 * Each read gets one attempt, timed from its pacer slot. A call that validates
 * or corrects names waits at most a gap plus this on the field index, and one
 * that misses the record tier two more gaps plus this on the second tier, whose
 * reads start a gap apart and are awaited together — or, for value statistics,
 * one more gap plus this on the index-only read alone — so a hung read cannot
 * spend the call's budget on work the call can do without.
 */
const EXTENDED_READ_TIMEOUT_MS = 5000;
/**
 * Longest request target — URL path plus query string — ClinicalTrials.gov
 * serves. Measured 2026-11-02: 8,177 bytes is answered and 8,178 gets HTTP 414
 * from its nginx front end, whether the bytes are NCT IDs, `query.term`, or
 * `filter.advanced` — nginx's 8,192-byte request line less `GET `, ` HTTP/1.1`,
 * and CRLF. There is no POST search to move a long list out of the URL.
 */
const UPSTREAM_MAX_REQUEST_TARGET_BYTES = 8177;
/**
 * Bytes an ID-fitted search keeps free for its paging parameters, so the same
 * criteria fit the same IDs on every page of a walk: `&pageSize=1000`,
 * `&countTotal=false`, and `&pageToken=` take 42, leaving 214 for the token.
 * The longest tokens measured (2026-11-02) ran 100 characters under a two-key
 * date sort, and a walk's tokens kept one length from page to page.
 */
const PAGING_RESERVE_BYTES = 256;
/**
 * ClinicalTrials.gov uses 99999999 as a sentinel for "unknown enrollment
 * count". The filter below excludes studies carrying the sentinel by
 * default — `RANGE[5000, MAX]` and `EnrollmentCount:desc` otherwise surface
 * sentinel-polluted results that look like the largest trials but aren't.
 *
 * Stated as a negated exact match on the sentinel value. An `AREA[Field]…`
 * predicate matches only studies that publish the field, so the bounded form
 * `RANGE[0, 99999998]` excluded a second, unintended set: every study carrying
 * no `EnrollmentCount` at all. Expanded-access records never publish one, so
 * every compassionate-use query answered zero. The negation needs no `MISSING`
 * arm. A range from the sentinel up (`RANGE[99999999, MAX]`) also dropped
 * NCT05697705, a registered ACTUAL enrollment of 188,814,085, so the match is
 * on the value alone (#214). It is also the shortest spelling, which matters
 * because the clause rides every default request toward the URL limit.
 */
const ENROLLMENT_SENTINEL_FILTER = 'NOT AREA[EnrollmentCount]99999999';

/**
 * Colloquial / legacy field labels that map unambiguously to a canonical v2
 * piece. ClinicalTrials.gov's UI and legacy facets surface labels like
 * "Recruitment Status" that aren't API v2 piece names, so models reach for them
 * by reflex. Applied in recordPiece as an auto-correct (mirroring the
 * case/whitespace fix) so the call succeeds instead of erroring with a
 * did-you-mean. Keyed by lowercased, separator-stripped input — a Map, since a
 * caller's `constructor` would otherwise read an object literal's prototype.
 */
const KNOWN_FIELD_RENAMES = new Map([
  ['recruitmentstatus', 'OverallStatus'],
  ['recruitingstatus', 'OverallStatus'],
]);

/**
 * The bracket rule, stated once, in the words the query tools' descriptions use.
 * The free-text query params (`query.term`, `query.cond`, …) accept every
 * bracketed operator exactly as `filter.advanced` does — verified against the
 * live API, which returns identical totals for the same expression in either —
 * so calling brackets advancedFilter-only would route a working query away from
 * the param it would have worked in. Upstream takes `SEARCH`, `DISTANCE`,
 * `EXPANSION`, `COVERAGE`, and `TILT` the same way; the rule names the three
 * forms a caller needs most.
 */
const BRACKET_RULE =
  '`[ ]` hold only the argument of an uppercase operator, as in AREA[FieldName]value, AREA[FieldName]RANGE[min, max], or SEARCH[Location](…), which the free-text params accept as well as advancedFilter; a bracket anywhere else fails unless quoted.';

/**
 * The expression forms a `query_parse_error` quotes — in its message
 * (BRACKET_RULE, describeQueryParseError) and in the `query_parse_error`
 * recovery hint the tools declare — passed as the throw's `literals`, which the
 * declared hint keeps when the framework fills it. content[] renders each as a
 * code span instead of `AREA\[FieldName\]value`, so a caller copying one
 * carries no Markdown escape into its next call.
 */
const PARSE_ERROR_LITERALS = [
  'AREA[FieldName]value',
  'AREA[FieldName]RANGE[min, max]',
  'SEARCH[Location](…)',
  '"HER2[2+]"',
];

/**
 * Reduce an upstream Essie/ANTLR parse-error body to one actionable sentence.
 *
 * The quoted token means something different in each shape, so extracting "the
 * quoted thing" and calling it the offender misreports several of them:
 *
 * | Upstream shape | Quoted token is |
 * |:--|:--|
 * | `extraneous input 'X' expecting …` | a stray X in the input |
 * | `no viable alternative at input 'X'` | the span that failed to parse |
 * | `token recognition error at: 'X'` | the unparseable literal (e.g. an unterminated quote) |
 * | `mismatched input 'X' expecting 'Y'` | the token found — `<EOF>` means input ran out with Y still due |
 * | `missing 'Y' at 'X'` | the token the parser **wanted**, so Y is the unclosed delimiter |
 *
 * An open double quote swallows the rest of the query, so a second complaint
 * about the end of the input can follow it; the quote is the fault, and its
 * token goes unnamed because in advancedFilter it runs on into the clause the
 * service appends. A set after `expecting` holds `)` only while a `(` is open;
 * without it, a term is what the query lacks.
 *
 * `<EOF>` is a position rather than a token, so it never makes a usable
 * offender. The `expecting {…}` grammar dump is dropped throughout — the token
 * list is noise to a caller. An unrecognized shape keeps the upstream
 * explanation (often specific, e.g. "Search scope must be `Study` or
 * `Location`") rather than being replaced by a content-free sentence.
 */
function describeQueryParseError(text: string): string {
  const tail = 'Free-text fields otherwise take plain words plus AND, OR, NOT.';
  const unclosedNote =
    "Every '(' needs a matching ')', and an operator's '[', as in AREA[FieldName]value, needs its ']'.";

  if (/^token recognition error at: '".*\n/.test(refusalSentence(text))) {
    return `Query syntax error: a double quote is opened and never closed. ${tail}`;
  }

  // `missing 'Y' at 'X'` quotes what the parser expected, never what the caller
  // typed — reporting Y as the offender names a character absent from the input.
  const missing = text.match(/missing '(.+?)' at /)?.[1];
  if (missing) {
    return `Query syntax error: the query is missing a closing '${missing}'. ${unclosedNote} ${tail}`;
  }

  // Input ended while a delimiter, or a term, was still due.
  if (text.includes("mismatched input '<EOF>'")) {
    const expected = text.match(/mismatched input '<EOF>' expecting '(.+?)'/)?.[1];
    if (expected) {
      return `Query syntax error: the query ends before its closing '${expected}'. ${unclosedNote} ${tail}`;
    }
    return /mismatched input '<EOF>' expecting \{[^}]*'\)'/.test(text)
      ? `Query syntax error: the query ends mid-expression, leaving a '(' unclosed. ${unclosedNote} ${tail}`
      : `Query syntax error: the query ends where a term is still due, such as the value in AREA[FieldName]value. ${tail}`;
  }

  const offender =
    text.match(/mismatched input '(.+?)'/)?.[1] ??
    text.match(/extraneous input '(.+?)'/)?.[1] ??
    text.match(/no viable alternative at input '(.+?)'/)?.[1] ??
    text.match(/token recognition error at: '(.+?)'/)?.[1];
  if (offender) {
    // State only the rule the offending token actually violates — leading a
    // stray ')' with the bracket rule reads as a non-sequitur.
    const rule = /[[\]]/.test(offender)
      ? BRACKET_RULE
      : /[()]/.test(offender)
        ? "Parentheses only group sub-expressions and must be matched; a stray '(' or ')' fails."
        : /^(?:AND|OR|NOT)$/.test(offender)
          ? 'AND and OR need a term on each side, and NOT one after it.'
          : 'Check for an unbalanced quote, bracket, or parenthesis.';
    return `Query syntax error near '${offender}'. ${rule} ${tail}`;
  }

  // Unrecognized shape — preserve whatever upstream said, minus any grammar dump.
  const detail = refusalSentence(text)
    .split(/\s*expecting [{(]/)[0]
    ?.trim();
  if (detail === 'inner bool query clause cannot be null') {
    return `Query syntax error: ${detail}, as when nothing follows an AND, OR, NOT, or '(', or an AREA[FieldName]value has no value. ${tail}`;
  }
  return detail
    ? `Query syntax error: ${detail}. Free-text fields take plain words plus AND, OR, NOT.`
    : 'Query syntax error: the upstream parser rejected the query. Free-text fields take plain words plus AND, OR, NOT.';
}

/** An AREA[], RANGE[], or DISTANCE[] term upstream refused for the field it names, or where it stands, and how. */
export type AreaRejection =
  /** No field by that name. */
  | { kind: 'unknown'; name: string }
  /** A field AREA[] cannot match a value in, such as the group LeadSponsor. */
  | { kind: 'unsearchable'; name: string }
  /** A field named inside `SEARCH[Location](…)` that is not a field of a site, such as OverallStatus. */
  | { kind: 'location-scope'; name: string }
  /** A DISTANCE[] or RANGE[] term inside `SEARCH[Location](…)`, on a site field upstream does not name. */
  | { kind: 'location-operator' }
  /** RANGE[] on one field whose type takes no range, named by its metadata path. */
  | { kind: 'range-type'; path: string }
  /** RANGE[] or DISTANCE[] spanning several fields: a bare one, or one after a search area. */
  | { kind: 'range-fields' }
  /** DISTANCE[] on one field that is not a point, named by its metadata path. */
  | { kind: 'distance-type'; path: string };

/**
 * Upstream's answer to a DISTANCE[] or RANGE[] term inside `SEARCH[Location](…)`,
 * on every site field probed (LocationGeoPoint, LocationCity, LocationZip,
 * LocationStatus, LocationCountryCode; 2026-11-21, 2026-11-27): a Java exception
 * naming neither the operator nor the field. A RANGE[] term there draws, on
 * some requests, the body that only repeats the expression instead
 * (REPEATED_EXPRESSION_LEAD). Read as this whole sentence, never as generic
 * exception text — a DISTANCE[] with no radius outside the wrapper answers with
 * another one, `Cannot read field "exception" because "radius" is null`.
 */
const LOCATION_OPERATOR_SENTENCE =
  'Cannot invoke "gov.nih.nlm.ncbi.ctg.common.datadefs.Piece.getDataType()" because the return value of "java.util.Map.get(Object)" is null';

const REFUSAL_LABEL = /^Error parsing query in [^:]*:\s*/;

/**
 * What a 400 body says after its `Error parsing query in <where>:` label, the
 * place upstream states a refusal; every refusal on record starts there. Two
 * bodies also carry the caller's own text further on — the one that only
 * repeats the expression as sent (repeatedExpression) and an ANTLR error
 * quoting a token (`token recognition error at: '"…'`) — so every reading of a
 * refusal counts only at this start, where no caller text stands.
 */
function refusalSentence(text: string): string {
  return text.replace(REFUSAL_LABEL, '');
}

/** The `Error parsing query in <where>:` label leading `text`, with one trailing space, or `''`. */
function refusalPrefix(text: string): string {
  const label = REFUSAL_LABEL.exec(text)?.[0].trim();
  return label ? `${label} ` : '';
}

/**
 * How upstream opens a refusal that names no cause and only repeats the
 * expression as sent: `Error parsing query: <expression>`, right after the
 * label. A RANGE[] term inside `SEARCH[Location](…)` draws it in every query
 * parameter probed, and in filter.advanced on some requests, where others
 * draw LOCATION_OPERATOR_SENTENCE; no other expression probed drew it
 * (2026-11-21, 2026-11-27).
 */
const REPEATED_EXPRESSION_LEAD = 'Error parsing query: ';

/**
 * The expression a 400 body only repeats, naming no cause: its refusal
 * (refusalSentence) opens with REPEATED_EXPRESSION_LEAD, and the rest is,
 * trimmed, the value of a parameter the request sent. Upstream repeats a value
 * as sent, trailing whitespace trimmed — the enrollment sentinel the service
 * adds and every AREA[] name correction included — so `params` is the
 * reference, never the caller's input. Undefined for any other body.
 */
export function repeatedExpression(
  text: string,
  params: Readonly<Record<string, string>>,
): string | undefined {
  const refusal = refusalSentence(text);
  if (!refusal.startsWith(REPEATED_EXPRESSION_LEAD)) return undefined;
  const expression = refusal.slice(REPEATED_EXPRESSION_LEAD.length).trim();
  return Object.values(params).some((value) => value.trim() === expression)
    ? expression
    : undefined;
}

/**
 * Read an upstream refusal of the field an AREA[], RANGE[], or DISTANCE[] term
 * names, or of the term where it stands, out of a 400 body, whatever parameter's
 * `Error parsing query in <where>:` leads it:
 *
 * | Body | Kind |
 * |:--|:--|
 * | `Unknown area name: \`X\`` | `unknown` — no field X; inside `SEARCH[Location](…)` also a search area such as LocationSearch |
 * | `This type of query is not allowed for X` | `unsearchable` — every `STRUCT` piece probed (LeadSponsor, SponsorCollaboratorsModule, DesignInfo) |
 * | `` `X` is outside Location scope `` | `location-scope` — the first field inside the wrapper that no site holds (OverallStatus, Phase, NumLocations) |
 * | LOCATION_OPERATOR_SENTENCE | `location-operator` — a DISTANCE[] or RANGE[] term inside the wrapper; a field of the study there is `location-scope` first |
 * | `RANGE is not supported for <type> field <path>` | `range-type` — a field neither date, number, nor age (`nct`, `text`, `boolean`, an enum's own type such as `Phase`, the group `Sponsor`) |
 * | `RANGE is not supported for multiple (N) fields` | `range-fields` — a bare RANGE[] or DISTANCE[], or one after a search area; upstream names RANGE for both |
 * | `DISTANCE is not supported for <type> field <path>` | `distance-type` — any field but LocationGeoPoint (`GeoName` LocationCity, `integer` EnrollmentCount) |
 *
 * Undefined for any other body: `Search scope must be \`Study\` or \`Location\``
 * and `Cannot parse number for \`…\` field` (a RANGE bound, not its field) stay
 * the parse error they are. Each sentence counts only where the refusal starts
 * (refusalSentence), so the same words in caller text a body repeats or quotes
 * never take its reading.
 */
export function parseAreaRejection(text: string): AreaRejection | undefined {
  const refusal = refusalSentence(text);
  const unknown = refusal.match(/^Unknown area name:\s*`([^`]+)`/)?.[1];
  if (unknown) return { kind: 'unknown', name: unknown };
  const unsearchable = refusal.match(/^This type of query is not allowed for ([\w-]+)/)?.[1];
  if (unsearchable) return { kind: 'unsearchable', name: unsearchable };
  const outside = refusal.match(/^`([^`]+)` is outside Location scope/)?.[1];
  if (outside) return { kind: 'location-scope', name: outside };
  if (refusal.startsWith(LOCATION_OPERATOR_SENTENCE)) return { kind: 'location-operator' };
  if (/^RANGE is not supported for multiple \(\d+\) fields/.test(refusal))
    return { kind: 'range-fields' };
  const rangePath = refusal.match(/^RANGE is not supported for \S+ field (\S+)/)?.[1];
  if (rangePath) return { kind: 'range-type', path: rangePath };
  const distancePath = refusal.match(/^DISTANCE is not supported for \S+ field (\S+)/)?.[1];
  return distancePath ? { kind: 'distance-type', path: distancePath } : undefined;
}

/**
 * Read upstream's refusal of an enum value in an AREA[] expression, `Allowed
 * values for enum field \`<path>\` are \`V1\`, \`V2\`, …`, where the refusal
 * starts (refusalSentence): the field's metadata path, and the text listing its
 * values. Undefined for any other body.
 */
export function parseEnumRejection(text: string): { path: string; values: string } | undefined {
  const [, path, values] =
    refusalSentence(text).match(/^Allowed values for enum field\s+`([^`]+)`\s+are\s+(.+)/i) ?? [];
  return path !== undefined && values !== undefined ? { path, values } : undefined;
}

/**
 * Upstream's answer to a DISTANCE[] radius past its ceiling, each unit bounded
 * on its own: 500mi and 805km answer, 500.1mi and 805.1km draw this, in
 * advancedFilter and every query parameter probed (2026-11-27). geoFilter and
 * location.near carry no such ceiling.
 */
const RADIUS_CEILING_SENTENCE =
  'Radius must be set to less than or equal to 500 miles (805 kilometers)';

/**
 * Upstream's answers to a DISTANCE[] operand it cannot read, on LocationGeoPoint
 * outside `SEARCH[Location](…)` (probed 2026-11-21; the ceiling 2026-11-27): a
 * latitude or longitude that is not a number or out of range, a radius with no
 * unit, under 1 mile or kilometer, or past 500 miles or 805 kilometers, and no
 * radius at all, which reaches the caller as a Java exception.
 */
const DISTANCE_OPERAND_SENTENCES = [
  'Latitude must be a number',
  'Latitude must be between -90 and 90',
  'Longitude must be a number',
  'Longitude must be between -180 and 180',
  'Invalid radius in DISTANCE operator',
  'Radius must be set to at least 1 mile or 1 kilometer',
  RADIUS_CEILING_SENTENCE,
  'Cannot read field "exception" because "radius" is null',
];

/**
 * Whether a 400 body refuses a DISTANCE[] operand: its refusal (refusalSentence)
 * opens with one of DISTANCE_OPERAND_SENTENCES.
 */
export function isDistanceOperandRejection(text: string): boolean {
  const refusal = refusalSentence(text);
  return DISTANCE_OPERAND_SENTENCES.some((sentence) => refusal.startsWith(sentence));
}

const AGE_UNIT_REJECTION =
  /^No enum constant gov\.nih\.nlm\.ncbi\.ctg\.esplugin\.essie\.TimeParts\.Unit\.(\S*)/;

/**
 * Read upstream's refusal of a unitless or unrecognized age unit,
 * `No enum constant gov.nih.nlm.ncbi.ctg.esplugin.essie.TimeParts.Unit.<X>`,
 * where the refusal starts (refusalSentence): `''` when the unit was omitted
 * (`RANGE[0, 18]`, `RANGE[0, 6 years]`, `AREA[MinimumAge]18`), the rejected
 * unit token otherwise (`18 yrs` → `'YR'`), or `undefined` for any other body
 * (#261).
 */
export function parseAgeUnitRejection(text: string): string | undefined {
  return AGE_UNIT_REJECTION.exec(refusalSentence(text))?.[1];
}

const UNKNOWN_DATE_FORMAT_REJECTION = /^Unknown date format for field `([^`]+)`/;

/**
 * Read upstream's refusal of an unreadable date value,
 * `Unknown date format for field \`<path>\``, where the refusal starts
 * (refusalSentence): the field's metadata path, or `undefined` for any other
 * body (#261).
 */
export function parseUnknownDateFormat(text: string): string | undefined {
  return UNKNOWN_DATE_FORMAT_REJECTION.exec(refusalSentence(text))?.[1];
}

/**
 * Read the metadata type out of `/stats/field/values`' refusal to count a field,
 * `Unsupported field type: <T>` (`Mesh` for ConditionMesh, `GeoPoint` for
 * LocationGeoPoint), which names the type and never the field. Undefined for
 * any other body.
 */
export function parseUnsupportedFieldType(text: string): string | undefined {
  return text.match(/Unsupported field type:\s*(\w+)/)?.[1];
}

/** `text` closed with a full stop, so a sentence can follow it. */
function closed(text: string): string {
  return text.endsWith('.') ? text : `${text}.`;
}

/** Names single-quoted and comma-joined, as every field-name message lists them. */
function quoted(names: readonly string[]): string {
  return names.map((n) => `'${n}'`).join(', ');
}

/** The `'X' — did you mean …?` clause a rejected name carries beside its nearest pieces. */
function didYouMean(name: string, near: readonly string[]): string {
  return `'${name}' — did you mean ${quoted(near)}?`;
}

/**
 * The message for an AREA[] name upstream does not know or refuses, carrying
 * the nearest searchable pieces in the same `'X' — did you mean …?` form an
 * invalid `fields` entry gets. It sets no hint: the `field_invalid` hint each
 * tool declares, to look the name up, fits this kind alone.
 */
function describeAreaRejection(
  { kind, name }: Extract<AreaRejection, { kind: 'unknown' | 'unsearchable' }>,
  upstream: string,
  near: string[],
): string {
  const lead =
    kind === 'unknown'
      ? `${upstream} '${name}' is not a recognized AREA[]-compatible field.`
      : `${closed(upstream)} '${name}' cannot be searched by value with AREA[].`;
  const suggestion = near.length > 0 ? ` ${didYouMean(name, near)}` : '';
  return `${lead}${suggestion} Call clinicaltrials_get_field_definitions to look up valid PascalCase piece names.`;
}

/**
 * The fields `SEARCH[Location](…)` holds: those of one site, every piece under
 * the record's `Location[]` node. Upstream decides by that place in the record,
 * not by the name — NumLocations is refused, the index-only LocationCountryCode
 * accepted — so a refusal lists these rather than ranking a did-you-mean, which
 * would offer site fields for a study-level count whose name shares their token.
 */
const SITE_FIELDS =
  'LocationFacility, LocationCity, LocationState, LocationZip, LocationCountry, LocationStatus, and the LocationContact… fields';
const LOCATION_WRAPPER = 'SEARCH[Location](…)';
/** A study-level term joined beside the site wrapper, where it applies to the whole study. */
const BESIDE_LOCATION_WRAPPER =
  'AREA[OverallStatus]RECRUITING AND SEARCH[Location](AREA[LocationCity]Seattle)';

/**
 * A field named inside `SEARCH[Location](…)` that no site holds. The explicit
 * hint replaces the declared `field_invalid` one, which sends the caller to
 * look up a name it already has right.
 */
function outsideLocationScope(name: string, upstream: string): McpError {
  const area = `AREA[${name}]`;
  return validationError(
    `${closed(upstream)} ${LOCATION_WRAPPER} holds only the fields of one site — ${SITE_FIELDS} — so '${name}', a field of the study, goes beside it, joined with AND: ${BESIDE_LOCATION_WRAPPER}.`,
    {
      reason: 'field_invalid',
      invalid: [name],
      recovery: {
        hint: `Move ${area} out of ${LOCATION_WRAPPER} and join it beside the wrapper with AND, as in ${BESIDE_LOCATION_WRAPPER}. For one site's own recruiting status, use AREA[LocationStatus] inside the wrapper.`,
      },
    },
    { literals: [area, LOCATION_WRAPPER, BESIDE_LOCATION_WRAPPER, 'AREA[LocationStatus]'] },
  );
}

/**
 * A search area named inside `SEARCH[Location](…)`, which upstream answers
 * `Unknown area name` there though the name works outside the wrapper — so
 * no did-you-mean applies.
 */
function searchAreaInLocationScope(name: string, upstream: string): McpError {
  const area = `AREA[${name}]`;
  return validationError(
    `${closed(upstream)} '${name}' is a search area, and search areas go outside ${LOCATION_WRAPPER}, which holds only the fields of one site: ${SITE_FIELDS}.`,
    {
      reason: 'field_invalid',
      invalid: [name],
      recovery: {
        hint: `Move ${area} out of ${LOCATION_WRAPPER} and join it beside the wrapper with AND, or name a site field such as AREA[LocationCity] inside the wrapper.`,
      },
    },
    { literals: [area, LOCATION_WRAPPER, 'AREA[LocationCity]'] },
  );
}

/** A radius term on the one field DISTANCE[] takes, its operand's shape spelled out. */
const RADIUS_TERM = 'AREA[LocationGeoPoint]DISTANCE[lat,lon,radius]';
/**
 * A radius joined beside the site wrapper, where upstream evaluates it —
 * `geoFilter` matches the same studies (measured 2026-11-21).
 */
const RADIUS_BESIDE_WRAPPER = `${RADIUS_TERM} AND ${LOCATION_WRAPPER}`;
/**
 * The two inputs that take a radius as a point and a distance, each named with
 * the tools that take it, for a message and a hint to name alike.
 */
const RADIUS_INPUTS =
  'as geoFilter on clinicaltrials_search_studies or clinicaltrials_get_study_count, or as location.near on clinicaltrials_find_eligible';
/**
 * Where a radius goes, each lever named with the tools that have it, since a
 * hint reaches every tool and each takes a radius its own way:
 * clinicaltrials_search_studies and clinicaltrials_get_study_count take a
 * DISTANCE[] term in advancedFilter or a radius in geoFilter, while
 * clinicaltrials_find_eligible takes neither, only location.near.
 */
const RADIUS_LEVERS = `in the advancedFilter of clinicaltrials_search_studies or clinicaltrials_get_study_count, or ${RADIUS_INPUTS}`;

/** The site scope's keyword, which opens the wrapper before its `(` (whitespace between them allowed). */
const LOCATION_SCOPE = 'SEARCH[Location]';

/**
 * Whether an Essie expression holds a RANGE[] term inside `SEARCH[Location](…)`,
 * at any paren depth below the wrapper. Read only to word a refusal upstream
 * already made (operatorInLocationScope), never to refuse a request.
 *
 * One left-to-right pass, no backtracking, read as areaNames reads: outside a
 * double-quoted literal the uppercase LOCATION_SCOPE and a `(` after it open the
 * wrapper, the paren balancing that one closes it, and an uppercase `RANGE[`
 * inside counts. Inside a literal `\` escapes the next character and `"` closes
 * it, so literal text never counts, and an unclosed literal leaves the rest
 * unscanned. Upstream refuses a RANGE[] term after the keyword alike with or
 * without a paren between (probed 2026-11-27), but what the keyword alone
 * scopes is upstream's grammar, which this scan does not restate, so it opens
 * nothing and the refusal keeps the wording for a term the scan places nowhere.
 */
export function rangeInLocationScope(expression: string): boolean {
  let inLiteral = false;
  let depth = 0;
  /** The paren depth just inside the outermost open wrapper; undefined outside every wrapper. */
  let scope: number | undefined;
  for (let i = 0; i < expression.length; i++) {
    const c = expression[i];
    if (inLiteral) {
      if (c === '\\') i++;
      else if (c === '"') inLiteral = false;
    } else if (c === '"') {
      inLiteral = true;
    } else if (c === '(') {
      depth++;
    } else if (c === ')') {
      depth--;
      if (scope !== undefined && depth < scope) scope = undefined;
    } else if (scope !== undefined) {
      if (c === 'R' && expression.startsWith('RANGE[', i)) return true;
    } else if (c === 'S' && expression.startsWith(LOCATION_SCOPE, i)) {
      let next = i + LOCATION_SCOPE.length;
      while (/\s/.test(expression[next] ?? '')) next++;
      if (expression[next] === '(') {
        depth++;
        scope = depth;
        i = next;
      } else {
        i = next - 1;
      }
    }
  }
  return false;
}

/**
 * Several values of one site field OR-joined inside the wrapper, which a site
 * matches by any of them (answered with studies, 2026-11-27).
 */
const SITE_VALUES_OR = 'SEARCH[Location](AREA[LocationZip]98101 OR AREA[LocationZip]98102)';

/**
 * A DISTANCE[] or RANGE[] term inside `SEARCH[Location](…)`, which upstream
 * refuses naming no field — with a Java exception (LOCATION_OPERATOR_SENTENCE),
 * or for a RANGE[] term at times by only repeating the expression
 * (noCauseNamed) — so nothing is blamed. `lead` states what upstream said,
 * `range` whether the refused term is a RANGE[] one, and `repeated` holds the
 * caller expression upstream repeats, if any. The explicit hint replaces both
 * the declared `field_invalid` one, which sends the caller to look up a name,
 * and any reading of the refusal as syntax.
 *
 * A DISTANCE[] term goes beside the wrapper, where a radius works. A RANGE[]
 * term does not: beside the wrapper RANGE[] takes no site field but the
 * index-only count NumLocationContacts, every other one being text, GeoName,
 * RecruitmentStatus, ContactRole, keyword, or GeoPoint (probed 2026-11-27), so
 * that hint names the levers that work instead. Either hint warns that beside
 * the wrapper the radius and the wrapper's terms can match different sites of
 * one study.
 */
function operatorInLocationScope(
  lead: string,
  range: boolean,
  repeated: readonly string[] = [],
): McpError {
  const { tail, hint } = range
    ? {
        tail: `and beside the wrapper RANGE[] takes ${RANGE_FIELD_TYPES}, which no site field is but the count NumLocationContacts. Bound the place by a radius beside the wrapper, joined with AND, as ${RADIUS_BESIDE_WRAPPER}, or ${RADIUS_INPUTS}; or match the site field by value, OR-joined inside the wrapper, as in ${SITE_VALUES_OR}.`,
        hint: `Inside ${LOCATION_WRAPPER} RANGE[] takes no site field, and beside it none but the count NumLocationContacts: bound the place by a radius beside the wrapper, joined with AND, as ${RADIUS_BESIDE_WRAPPER} ${RADIUS_LEVERS}; or match the site field by value, OR-joining the values inside the wrapper, as in ${SITE_VALUES_OR}.`,
      }
    : {
        tail: `so the term goes beside the wrapper, joined with AND: a radius as ${RADIUS_BESIDE_WRAPPER}, or ${RADIUS_INPUTS}.`,
        hint: `Move the DISTANCE[] or RANGE[] term out of ${LOCATION_WRAPPER} and join it beside the wrapper with AND: a radius as ${RADIUS_BESIDE_WRAPPER} ${RADIUS_LEVERS}.`,
      };
  return validationError(
    `${lead} ${LOCATION_WRAPPER} evaluates no DISTANCE[] or RANGE[] term on any site field, ${tail}`,
    {
      reason: 'field_invalid',
      recovery: {
        hint: `${hint} Beside the wrapper the radius and the wrapper's terms can match different sites of one study, so check each in-range site's own status with clinicaltrials_get_study_record and nearLocation.`,
      },
    },
    {
      literals: [
        LOCATION_WRAPPER,
        'DISTANCE[]',
        'RANGE[]',
        RADIUS_BESIDE_WRAPPER,
        ...(range ? [SITE_VALUES_OR] : []),
        ...repeated,
      ],
    },
  );
}

/**
 * A 400 that names no cause and only repeats `expression`, a parameter's value
 * as sent (repeatedExpression). Upstream answers the same RANGE[] term inside
 * `SEARCH[Location](…)` this way on some requests and with
 * LOCATION_OPERATOR_SENTENCE on others, and a reason callers branch on must not
 * hang on which body it sends, so an expression holding the wrapper ends as
 * that sentence does. A DISTANCE[] term there draws the sentence, never this
 * body (probed 2026-11-27), so the refusal names the RANGE[] levers whatever
 * rangeInLocationScope places, a wrapper with no paren included, whose scope
 * that scan does not read. One holding no wrapper (never observed) stays a
 * `query_parse_error`, with a hint of its own in place of the declared one
 * about brackets and free text, which has nothing here to go on. The
 * expression is a literal either way: the text a caller edits and sends back.
 */
function noCauseNamed(text: string, expression: string): McpError {
  const lead = `${refusalPrefix(text)}ClinicalTrials.gov named no cause and only repeated the expression as sent: ${expression}.`;
  if (expression.includes(LOCATION_SCOPE)) {
    return operatorInLocationScope(lead, true, [expression]);
  }
  return validationError(
    lead,
    {
      reason: 'query_parse_error',
      recovery: {
        hint: 'Send the AREA[…], RANGE[…], and DISTANCE[…] terms of the expression one at a time to find the one ClinicalTrials.gov refuses, then look up the field it names with clinicaltrials_get_field_definitions.',
      },
    },
    { literals: [expression, 'AREA[…]', 'RANGE[…]', 'DISTANCE[…]'] },
  );
}

/**
 * The whole body of a 400 that names no cause, without the label every parse
 * error carries. Drawn, in every query parameter, by a date upstream cannot
 * read (a month past 12 or a day past 31 as the upper bound of a RANGE[], or as
 * a value on its own) and by a number past 2147483647; by a page token sent
 * under another sort (pageTokenUnusable); and by a filter.geo coordinate out of
 * range, which the tools refuse before any request (probed 2026-12-22).
 */
const SEARCH_ERROR = 'Search error';

/**
 * Whether a search carries query text a caller wrote: a `query.*` parameter, or
 * a `filter.advanced` holding more than the enrollment clause the service adds.
 */
function carriesQueryText(params: Readonly<Record<string, string>>): boolean {
  const advanced = params['filter.advanced'];
  return (
    (advanced !== undefined && advanced !== ENROLLMENT_SENTINEL_FILTER) ||
    Object.keys(params).some((name) => name.startsWith('query.'))
  );
}

/**
 * A query answered with SEARCH_ERROR alone. The hint names the two values known
 * to draw it in place of the declared one, which opens on brackets and quotes.
 */
function queryUnreadable(): McpError {
  return validationError(
    `ClinicalTrials.gov answered the query with only "${SEARCH_ERROR}" and named no cause. The usual one is a date it cannot read, such as one with a month past 12: write dates as yyyy-MM-dd, as in ${DATE_RANGE}. A number past 2147483647 fails the same way.`,
    {
      reason: 'query_parse_error',
      recovery: {
        hint: 'Write each date in the query as yyyy-MM-dd, with a month from 01 to 12 and a day that month has, and keep each number at or below 2147483647. If the query holds neither, send its terms one at a time to find the one ClinicalTrials.gov refuses.',
      },
    },
    { literals: [DATE_RANGE] },
  );
}

/**
 * Upstream's answer to a page token sent without the sort it was issued under,
 * when the search has neither a query nor a filter; one that has either draws
 * SEARCH_ERROR (probed 2026-12-22).
 */
const TOKEN_ERROR = 'Incorrect pageToken';

/**
 * A page token answered with SEARCH_ERROR or TOKEN_ERROR alone, as one is when
 * the sort it was issued under is dropped, a sort is added, or the number of
 * sort keys changes. The query and filters were answered on the page that
 * issued the token, so neither is blamed, though a query changed since can draw
 * SEARCH_ERROR too: the hint settles both.
 */
function pageTokenUnusable(body: string): McpError {
  return validationError(
    `ClinicalTrials.gov could not continue from this pageToken and answered only "${body}". The usual cause is a sort that differs from the one on the page that returned the token.`,
    {
      reason: 'page_token_invalid',
      recovery: {
        hint: 'Repeat the call with the query, filters, and sort of the page that returned this token, or drop pageToken to start again from the first page.',
      },
    },
  );
}

/**
 * DISTANCE[] on one field that is not a point. `entry` is the field the
 * upstream path names; without it the path stands in for the piece.
 */
function distanceTypeUnsupported(
  path: string,
  entry: FieldIndexEntry | undefined,
  upstream: string,
): McpError {
  const piece = entry?.piece ?? path;
  return validationError(
    `${closed(upstream)} '${piece}' takes no DISTANCE[]: DISTANCE[] takes LocationGeoPoint only, the point each site carries, as in ${RADIUS_TERM}.`,
    {
      reason: 'field_invalid',
      invalid: [piece],
      recovery: {
        hint: `Name LocationGeoPoint for a radius, as in ${RADIUS_TERM} ${RADIUS_LEVERS}; DISTANCE[] takes no other field.`,
      },
    },
    { literals: ['DISTANCE[]', RADIUS_TERM] },
  );
}

const RADIUS_EXAMPLE = 'AREA[LocationGeoPoint]DISTANCE[47.6062,-122.3321,25mi]';

/**
 * A DISTANCE[] operand upstream cannot read (isDistanceOperandRejection). Still
 * a `query_parse_error`, but the explicit hint restates the operand's shape in
 * place of the declared one about brackets and free text. A radius past the
 * ceiling (RADIUS_CEILING_SENTENCE) fits no DISTANCE[] term, so its hint also
 * names the two inputs that take a larger one.
 */
function distanceOperandUnreadable(upstream: string): McpError {
  const bounds =
    'a latitude from -90 to 90, a longitude from -180 to 180, and a radius of 1 to 500 mi or 1 to 805 km, written with its unit';
  const shape = `Write the radius term as ${RADIUS_TERM} with ${bounds}, such as 25mi or 40km.`;
  const hint = refusalSentence(upstream).startsWith(RADIUS_CEILING_SENTENCE)
    ? `${shape} Past 500 mi or 805 km, leave the DISTANCE[] term out and pass the radius ${RADIUS_INPUTS}, which take a larger one.`
    : shape;
  return validationError(
    `${closed(upstream)} DISTANCE[] reads three values, DISTANCE[lat,lon,radius]: ${bounds}, as in ${RADIUS_EXAMPLE}.`,
    { reason: 'query_parse_error', recovery: { hint } },
    { literals: ['DISTANCE[]', 'DISTANCE[lat,lon,radius]', RADIUS_TERM, RADIUS_EXAMPLE] },
  );
}

const AGE_UNITS_LIST = 'years, months, weeks, days, hours, or minutes';
const AGE_RANGE_EXAMPLE = 'RANGE[0 years, 18 years]';
const AGE_RANGE_MIN_EXAMPLE = 'RANGE[MIN, 18 years]';

/**
 * An age written without a unit or with an unrecognized unit
 * (`parseAgeUnitRejection`). Replaces upstream's Java `TimeParts.Unit` enum
 * exception with the unit rule, the six valid units, and an explicit hint in
 * place of the declared bracket/free-text hint (#261).
 */
function ageUnitUnreadable(text: string, unit: string): McpError {
  const lead = unit
    ? `Unrecognized age unit '${unit}': every age must use a full unit name`
    : 'Invalid age value: every age must include a unit';
  const hint = `Write every age with one of the valid units (${AGE_UNITS_LIST}), zero included, such as ${AGE_RANGE_EXAMPLE}, or use MIN for no lower limit (${AGE_RANGE_MIN_EXAMPLE}) and MAX for no upper limit.`;
  return validationError(
    `${refusalPrefix(text)}${lead}, zero included (for example, ${AGE_RANGE_EXAMPLE}, or MIN for no lower limit as in ${AGE_RANGE_MIN_EXAMPLE}). Valid age units: ${AGE_UNITS_LIST}.`,
    { reason: 'query_parse_error', recovery: { hint } },
    {
      literals: [
        AGE_RANGE_EXAMPLE,
        AGE_RANGE_MIN_EXAMPLE,
        'MIN',
        'MAX',
        'years',
        'months',
        'weeks',
        'days',
        'hours',
        'minutes',
        ...(unit ? [unit] : []),
      ],
    },
  );
}

const DATE_FORMAT_EXAMPLE = 'AREA[StartDate]RANGE[2015-01-01, MAX]';

/**
 * An unreadable date value upstream refused (`parseUnknownDateFormat`).
 * Resolves the metadata path to its piece name when the index is available,
 * falling back to the path otherwise, and directs the caller to `yyyy-MM-dd`
 * with an explicit hint in place of the declared bracket/free-text hint (#261).
 */
function unknownDateFormat(
  text: string,
  fieldPath: string,
  entry: FieldIndexEntry | undefined,
): McpError {
  const field = entry?.piece ?? fieldPath;
  const example = entry?.piece ? `AREA[${entry.piece}]RANGE[2015-01-01, MAX]` : DATE_FORMAT_EXAMPLE;
  return validationError(
    `${refusalPrefix(text)}Unreadable date for '${field}': write dates as yyyy-MM-dd, as in ${example} (or yyyy-MM for a month, yyyy for a year, and MIN or MAX for an open range bound).`,
    {
      reason: 'query_parse_error',
      recovery: {
        hint: `Write each date for '${field}' as yyyy-MM-dd, such as ${example}, using MIN or MAX for an open bound.`,
      },
    },
    { literals: [field, 'yyyy-MM-dd', 'yyyy-MM', 'yyyy', 'MIN', 'MAX', example] },
  );
}

/**
 * The field types RANGE[] takes, one field of each: every date, integer, and
 * age (`NormalizedTime`) type, whatever its `sourceType`; every other type is
 * refused with `RANGE is not supported for <type> field` (probed 2026-11-09).
 */
const RANGE_FIELD_TYPES = 'date, numeric, and age fields (StartDate, EnrollmentCount, MinimumAge)';
const ENUM_VALUES_OR = 'AREA[Phase]PHASE2 OR AREA[Phase]PHASE3';
const DATE_RANGE = 'AREA[StartDate]RANGE[2020-01-01, MAX]';
/**
 * NCT IDs are assigned in first-posting order, not first-submission order, so
 * a range of IDs stands for a StudyFirstPostDate window.
 */
const NCT_ID_PATH = 'protocolSection.identificationModule.nctId';
const FIRST_POSTED_RANGE = 'AREA[StudyFirstPostDate]RANGE[2017-01-01, 2018-12-31]';

/**
 * RANGE[] on one field whose type takes no range. `entry` is the field the
 * upstream path names, `STRUCT` groups included; without it the path stands in
 * for the piece. A group takes no value either, since AREA[] refuses it.
 */
function rangeTypeUnsupported(
  path: string,
  entry: FieldIndexEntry | undefined,
  upstream: string,
): McpError {
  const piece = entry?.piece ?? path;
  const valueRule = `Any other field takes a value, and an enum several values OR-joined: ${ENUM_VALUES_OR}.`;
  const { tail, hint } =
    path === NCT_ID_PATH
      ? {
          tail: `${valueRule} NCT IDs follow first-posting order, so bound StudyFirstPostDate instead: ${FIRST_POSTED_RANGE}.`,
          hint: `Bound the first posting date instead of the NCT ID, since NCT IDs are assigned in first-posting order: ${FIRST_POSTED_RANGE}.`,
        }
      : entry && isStruct(entry)
        ? {
            tail: `'${piece}' is a group of fields, which AREA[] refuses whatever follows it.`,
            hint: `Name one of the leaf pieces of '${piece}' instead; clinicaltrials_get_field_definitions with mode="drill" and path="${path}" lists them.`,
          }
        : {
            tail: valueRule,
            hint: `Match '${piece}' by value instead of by range, OR-joining several values of an enum as in ${ENUM_VALUES_OR}; keep RANGE[] for ${RANGE_FIELD_TYPES}.`,
          };
  return validationError(
    `${closed(upstream)} '${piece}' takes no RANGE[]: RANGE[] takes ${RANGE_FIELD_TYPES}. ${tail}`,
    { reason: 'field_invalid', invalid: [piece], recovery: { hint } },
    { literals: ['RANGE[]', 'AREA[]', ENUM_VALUES_OR, FIRST_POSTED_RANGE] },
  );
}

/**
 * A RANGE[] or DISTANCE[] spanning several fields, which names no one field to
 * blame. Upstream answers a DISTANCE[] with no field before it with the same
 * `RANGE is not supported for multiple (N) fields` a RANGE[] gets (probed
 * 2026-11-21), so the guidance covers both.
 */
function rangeOnSeveralFields(upstream: string): McpError {
  return validationError(
    `${closed(upstream)} A bare RANGE[] or DISTANCE[], or one after a search area, spans several fields; RANGE[] needs AREA[Field] naming one of the ${RANGE_FIELD_TYPES}, and DISTANCE[] needs AREA[LocationGeoPoint], as in ${RADIUS_TERM}.`,
    {
      reason: 'field_invalid',
      recovery: {
        hint: `Name one field before the range with AREA[Field], as in ${DATE_RANGE}; RANGE[] takes ${RANGE_FIELD_TYPES}. Name LocationGeoPoint for a radius, as in ${RADIUS_TERM} ${RADIUS_LEVERS}.`,
      },
    },
    {
      literals: [
        'RANGE[]',
        'AREA[Field]',
        DATE_RANGE,
        'DISTANCE[]',
        'AREA[LocationGeoPoint]',
        RADIUS_TERM,
      ],
    },
  );
}

/** The shape and cap ClinicalTrials.gov enforces on `sort`, stated once. */
const SORT_SHAPE =
  'Format must be FieldName:asc or FieldName:desc (e.g. "LastUpdatePostDate:desc", "EnrollmentCount:asc"). Max 2 fields comma-separated.';

/** What ClinicalTrials.gov sorts on (see isSortable), stated once for both rejections that name a field. */
const SORTABLE_GUIDANCE =
  'Sort on a date or numeric field (e.g. LastUpdatePostDate, EnrollmentCount), or use "@relevance".';

/** One sort item as the caller wrote it, and as it is sent. */
interface SortCorrection {
  from: string;
  to: string;
}

/**
 * Split one `sort` item into its field name and direction suffix (`:asc` /
 * `:desc`, empty when the caller gave none), surrounding whitespace trimmed.
 */
function parseSortItem(item: string): { name: string; suffix: string } {
  const trimmed = item.trim();
  const colon = trimmed.indexOf(':');
  return colon === -1
    ? { name: trimmed, suffix: '' }
    : { name: trimmed.slice(0, colon), suffix: trimmed.slice(colon) };
}

/**
 * Split a `sort` value into its comma-separated items (see parseSortItem).
 * `@relevance` names no field, so it lands in `name` and the field-name fold
 * leaves it alone — no lookup matches it.
 */
function parseSortItems(sort: string): Array<{ name: string; suffix: string }> {
  return sort.split(',').map(parseSortItem);
}

/** An `asc`/`desc` suffix lowercased, the only case upstream accepts; any other suffix as written. */
function sortDirection(suffix: string): string {
  const lowered = suffix.toLowerCase();
  return lowered === ':asc' || lowered === ':desc' ? lowered : suffix;
}

/**
 * Rewrite each sort item that names relevance in another spelling —
 * `relevance`, `Relevance:desc`, `@Relevance` — to `@relevance`, the only one
 * upstream accepts, with its direction lowercased. Upstream answers a bare
 * `relevance` with `Unknown sort field` and `@Relevance` with `incorrect
 * format`, and no record piece, index-only piece, or search area is named
 * relevance in any case, so the rewrite has one reading. It reads no metadata,
 * so it also runs with the field index unavailable or disabled, and it runs
 * ahead of the `filterIds` fit: `@` encodes as `%40`, so `relevance` grows from
 * 9 bytes to 12, and the fit must measure what goes out. Every other item is
 * left byte-identical.
 */
function rewriteRelevance(sort: string): { corrections: SortCorrection[]; sort: string } {
  const corrections: SortCorrection[] = [];
  const items = sort.split(',').map((raw) => {
    const { name, suffix } = parseSortItem(raw);
    if ((name.startsWith('@') ? name.slice(1) : name).toLowerCase() !== 'relevance') return raw;
    const item = `@relevance${sortDirection(suffix)}`;
    if (item !== `${name}${suffix}`) corrections.push({ from: `${name}${suffix}`, to: item });
    return item;
  });
  return { corrections, sort: items.join(',') };
}

/**
 * A request target's size as the upstream front end counts it. Every character
 * is ASCII once the URL is encoded, so its length is its byte count.
 */
function requestTargetBytes(url: URL): number {
  return url.pathname.length + url.search.length;
}

/** Whether `err` is the framework retry ladder's own deadline expiry. */
function isRetryDeadline(err: unknown): err is McpError {
  return (
    err instanceof McpError &&
    err.code === JsonRpcErrorCode.Timeout &&
    err.data?.reason === 'retry_deadline_exceeded'
  );
}

/** Whether `err` is the pacer refusing a request a slot: the request never ran. */
function isPacerShed(err: unknown): err is McpError {
  return err instanceof McpError && err.data?.reason === 'pacer_shed';
}

/**
 * Whether the pacer refused a request as it asked with no other waiting: the gap
 * behind the last start was then its only wait, and the call's spent budget what
 * kept it from being sent. A request refused later (`wait_elapsed`) had others
 * ahead when it asked, whatever is left of them.
 */
function nothingWaited(shed: McpError): boolean {
  return shed.data?.shedKind === 'wait_projected' && shed.data.queueDepth === 0;
}

/** A request in the queue: what it asks for, and the call whose budget bounds its wait. */
interface Place {
  call: Context;
  path: string;
}

/** The refusals of requests never sent (refusal), each with the call whose budget it was judged on. */
const refusedOn = new WeakMap<McpError, Context>();

/**
 * The error of a request none of whose attempts ran, so ClinicalTrials.gov never
 * saw it. `retryAfter` is the whole seconds until the queue as it stands has
 * drained, or undefined when nothing waited ahead of the request: only the
 * call's own spent budget then stood in the way, and the queue is not named.
 */
function refusal(
  { call, path }: Place,
  retryAfter: number | undefined,
  cause?: McpError,
): McpError {
  const options = cause && { cause };
  const err =
    retryAfter === undefined
      ? timeout(
          `This call's ${CALL_BUDGET_MS} ms time budget ran out before its next request could be sent.`,
          { path, reason: 'retry_deadline_exceeded', deadlineMs: CALL_BUDGET_MS },
          options,
        )
      : rateLimited(
          `This server's own request queue is full, and this request was not sent: no place in it opens in time for the call's ${CALL_BUDGET_MS} ms budget.`,
          { path, reason: 'request_queue_full', retryAfter },
          options,
        );
  refusedOn.set(err, call);
  return err;
}

/** Whether `err` is this server's refusal of a request it never sent (refusal), whichever reason it carries. */
function isRefusal(err: unknown): err is McpError {
  return err instanceof McpError && refusedOn.has(err);
}

/**
 * Whether a failed reference read ends the call waiting on it, where any other
 * failure leaves the call to go on without the read: its caller cancelled, or
 * the read was refused a place in the queue. ClinicalTrials.gov never saw a
 * refused read, so going on would send names unchecked because this server was
 * busy or the call's budget spent.
 */
function endsCall(err: unknown, ctx: Context): boolean {
  return ctx.signal.aborted || isRefusal(err);
}

/**
 * What a lookup on the error path finds, or undefined when it fails, its read
 * refused a place in the queue included: it only words a suggestion, so no
 * failure of its own replaces the ClinicalTrials.gov rejection being described.
 *
 * @throws the caller's cancellation.
 */
async function forSuggestion<T>(
  lookup: Promise<T | undefined>,
  ctx: Context,
): Promise<T | undefined> {
  try {
    return await lookup;
  } catch (err) {
    if (ctx.signal.aborted) throw err;
    ctx.log.warning('Suggestion lookup skipped — read failed', {
      error: err instanceof Error ? err.message : String(err),
    });
    return undefined;
  }
}

/**
 * The top level a route's 200 body must have before anything reads it — never
 * the records inside, since a schema per study, statistic, or field node would
 * refuse records the registry serves.
 *
 * | Envelope | Route | Body |
 * |:--|:--|:--|
 * | `search` | `/studies` | object whose `studies` is an array — a continuation page sent `countTotal=true` carries no `totalCount` |
 * | `count` | `/studies`, read by countStudies | the same, plus a nonnegative safe integer `totalCount` |
 * | `study` | `/studies/{nctId}` | object whose `protocolSection` is an object |
 * | `list` | `/studies/metadata` (either form), `/stats/field/values`, `/studies/search-areas` | non-empty array |
 *
 * A `list` route never answers an empty array when it works: the field tree
 * always has its sections, the registry its search areas, and the statistics
 * one entry per requested field — and an empty field tree, kept as the field
 * index, would refuse every field until the process restarts.
 */
type Envelope = 'count' | 'list' | 'search' | 'study';

/** Whether `body`'s top level is what `envelope` names. */
function envelopeHolds(envelope: Envelope, body: unknown): boolean {
  switch (envelope) {
    case 'search':
      return isRecord(body) && Array.isArray(body.studies);
    case 'count':
      return isRecord(body) && Array.isArray(body.studies) && isStudyCount(body.totalCount);
    case 'study':
      return isRecord(body) && isRecord(body.protocolSection);
    case 'list':
      return Array.isArray(body) && body.length > 0;
  }
}

/**
 * Why a 200 body was refused, as the error words it: markup (a front-end page,
 * whatever its content type says), text that does not parse as JSON (empty,
 * truncated, plain text), or JSON whose top level is not the route's envelope.
 * Never the body itself or the parser's message, which quotes it.
 */
const BODY_FAULTS = {
  html: 'HTML instead of JSON',
  notJson: 'a body that is not JSON',
  shape: 'JSON of an unexpected shape',
} as const;

/**
 * The error a request ends with when its next attempt is refused a place in the
 * queue: the code and data the last attempt earned (`spent`, from exhausted),
 * worded without the retries that were never sent, and naming what stood in the
 * way as refusal does.
 */
function retryUnqueued(path: string, { failure, spent }: FailedAttempt, shed: McpError): McpError {
  const unsent = nothingWaited(shed)
    ? `the call's ${CALL_BUDGET_MS} ms time budget ran out before another attempt could be sent`
    : `this server's own request queue has no place for another attempt in time for the call's ${CALL_BUDGET_MS} ms budget`;
  return new McpError(spent.code, `${attemptFailed(path, failure)}, and ${unsent}.`, spent.data, {
    cause: shed,
  });
}

/**
 * One attempt's outcome: the parsed body, or a failure a retry may clear.
 * Every other failure is thrown.
 */
type AttemptOutcome<T> = { ok: true; value: T } | ({ ok: false } & FailedAttempt);

/**
 * The field index built from a default `/studies/metadata` tree. A tree that
 * yields no field entries is a failed read, never an index: kept, it would
 * refuse every `fields` name as unknown until the process restarts.
 */
function fieldIndexFrom(tree: FieldNode[]): FieldIndex {
  const index = buildFieldIndex(tree);
  if (index.entries.length === 0) {
    throw serviceUnavailable('ClinicalTrials.gov answered /studies/metadata with no fields.', {
      path: '/studies/metadata',
      reason: 'upstream_unavailable',
    });
  }
  return index;
}

/**
 * The record piece a caller's field name means: the piece as written, or after
 * trimming its surrounding whitespace, folding its case, reading it as a metadata
 * path, or applying a legacy rename. Undefined when it means none. The names a
 * search sends and the ones its page cap is judged on both come from here.
 */
function recordPiece(name: string, { byPiece, caseFold, paths }: FieldIndex): string | undefined {
  const trimmed = name.trim();
  if (byPiece.has(trimmed)) return trimmed;
  const lowered = trimmed.toLowerCase();
  return (
    caseFold.get(lowered) ??
    paths.exact.get(trimmed) ??
    paths.fold.get(lowered) ??
    KNOWN_FIELD_RENAMES.get(lowered.replace(/[\s_]+/g, ''))
  );
}

/** How many repeated (`[]`) groups sit above a metadata path. */
function repeatedGroupsAbove(path: string, { byPiece, paths }: FieldIndex): number {
  const segments = path.split('.');
  let count = 0;
  for (let depth = 1; depth < segments.length; depth++) {
    const group = paths.exact.get(segments.slice(0, depth).join('.'));
    if (group !== undefined && isArrayType(byPiece.get(group)?.type)) count++;
  }
  return count;
}

/** The section of a study record that holds its posted results. */
const RESULTS_PATH = 'resultsSection';
/** The parts of the protocol a study files any number of: its sites, planned outcomes, and references. */
const UNBOUNDED_PATHS = [
  'protocolSection.contactsLocationsModule.locations',
  'protocolSection.outcomesModule',
  'protocolSection.referencesModule',
];

/** Whether a metadata path is `group` or sits under it. */
function isWithin(path: string, group: string): boolean {
  return path === group || path.startsWith(`${group}.`);
}

/** The module that holds a study's NCT ID and its previous ones. */
const ID_MODULE_PATH = 'protocolSection.identificationModule';
/** The two leaves that say which IDs a study answers to, by piece and record key. */
const ID_LEAVES = [
  { piece: 'NCTId', key: 'nctId' },
  { piece: 'NCTIdAlias', key: 'nctIdAliases' },
] as const;
type IdLeaf = (typeof ID_LEAVES)[number];

/**
 * The ID leaves a `fields` list does not already carry; none when it is absent,
 * which returns whole records. Judged on the names as given, by the fixed
 * spellings that reach the two (a piece or a path, in any case), so the answer is
 * the same on a page that could not read the field index.
 */
function missingIdLeaves(fields: readonly string[] | undefined): readonly IdLeaf[] {
  if (!fields?.length) return [];
  const named = new Set(fields.map((name) => name.trim().toLowerCase()));
  const carried = (...spellings: string[]) =>
    spellings.some((spelling) => named.has(spelling.toLowerCase()));
  if (carried('ProtocolSection', 'IdentificationModule', ID_MODULE_PATH)) return [];
  return ID_LEAVES.filter(({ piece, key }) => !carried(piece, `${ID_MODULE_PATH}.${key}`));
}

/** The study a record is, read from its ID leaves. */
function identityOf(study: Study): StudyIdentity {
  const ids = (study as RawStudyShape).protocolSection?.identificationModule;
  return {
    aliases: ids?.nctIdAliases ?? [],
    ...(ids?.nctId === undefined ? {} : { nctId: ids.nctId }),
  };
}

/**
 * A record without the ID leaves the service added to its `fields`. Upstream
 * keeps an empty module where a study lacks a requested field, so a module or
 * section the removal empties goes too, unless `reaches` says a name the caller
 * gave sits under it.
 */
function withoutIdLeaves(
  study: Study,
  added: readonly IdLeaf[],
  reaches: (path: string) => boolean,
): Study {
  const { protocolSection, ...rest } = study as RawStudyShape;
  if (!protocolSection) return study;
  const { identificationModule, ...modules } = protocolSection;
  const ids = { ...identificationModule };
  for (const { key } of added) delete ids[key];
  const keepsModule = Object.keys(ids).length > 0 || reaches(ID_MODULE_PATH);
  const section = { ...(keepsModule ? { identificationModule: ids } : {}), ...modules };
  return Object.keys(section).length > 0 || reaches('protocolSection')
    ? { protocolSection: section, ...rest }
    : rest;
}

/** The search without its `fields`, for whole records at no more than `cap` to a page. */
function forFullRecords(params: SearchStudiesParams, cap: number): SearchStudiesParams {
  return { ...params, fields: undefined, pageSize: Math.min(params.pageSize ?? cap, cap) };
}

/** The search with the ID leaves appended to its `fields`. */
function withIdLeaves(params: SearchStudiesParams, leaves: readonly IdLeaf[]): SearchStudiesParams {
  if (leaves.length === 0) return params;
  return { ...params, fields: [...(params.fields ?? []), ...leaves.map(({ piece }) => piece)] };
}

/**
 * What a value-statistics call's names were checked against: the field index,
 * and the index-only tier when a name missed the record pieces and the read
 * behind it succeeded.
 */
interface StatisticsModel {
  index: FieldIndex;
  indexOnly?: StatisticsIndex;
}

/**
 * Whether the piece upstream answered as `name` repeats, or undefined when
 * neither tier holds it. Upstream names the piece in each answer even for an
 * alt name it was sent (`COLLABORATOR` → CollaboratorName, `NUMBER-OF-COUNTRIES`
 * → NumUniqueLocationCountries, live 2026-11-13); an echoed record alt name
 * would resolve to its piece all the same.
 */
function repeats(name: string, { index, indexOnly }: StatisticsModel): boolean | undefined {
  const altOf = index.area.names.has(name) ? index.area.fold.get(name.toLowerCase()) : undefined;
  const entry =
    index.byPiece.get(name) ?? (altOf === undefined ? undefined : index.byPiece.get(altOf));
  if (entry) return isArrayType(entry.type) || entry.hasArrayAncestor === true;
  const extra = indexOnly?.extras.find((e) => e.names.includes(name));
  return extra && (isArrayType(extra.type) || extra.hasArrayAncestor === true);
}

/**
 * Mark each stat as multi-valued by checking the metadata tree for an array
 * marker (`[]`, e.g. `Phase[]`, `Location[]`) — the durable source of
 * cardinality. Two shapes qualify: the leaf's own node type is array-typed,
 * or an ancestor object on its path is (`LocationCountry` is scalar `text`,
 * but sits under `locations: Location[]`, so a study carries one per site;
 * the index-only `LocationCountryCode` beside it likewise). Note: the stat's
 * own `type` (`ENUM`/`STRING`) is the value domain, not the array marker, so
 * the metadata tree is the only signal.
 *
 * Returns the pieces it could not settle — every one when there is no index,
 * else those neither tier holds — whose flag stays absent.
 */
function annotateMultiValued(
  stats: FieldValueStats[],
  model: StatisticsModel | undefined,
): string[] {
  const undetermined: string[] = [];
  for (const stat of stats) {
    const repeated = model && repeats(stat.piece, model);
    if (repeated === undefined) undetermined.push(stat.piece);
    else if (repeated) stat.multiValued = true;
  }
  return undetermined;
}

/**
 * The `field_invalid` for `/stats/field/values`' `Unsupported field type: <T>`,
 * which names the type and never the field. The requested pieces whose
 * metadata `type`, `[]` stripped, is T are the ones named (`GeoPoint` →
 * LocationGeoPoint); without an index, a lone requested field is the one.
 */
function describeUnsupportedType(
  type: string,
  fields: string[],
  index: FieldIndex | undefined,
  cause: unknown,
): McpError {
  const typed = fields.filter((f) => valueType(index?.byPiece.get(f)?.type) === type);
  const invalid = typed.length > 0 ? typed : fields.length === 1 ? fields : [];
  const lead =
    invalid.length > 0
      ? `Invalid field for value statistics: ${quoted(invalid)} ${invalid.length === 1 ? 'has' : 'have'} type ${type}, which ClinicalTrials.gov does not count.`
      : `Invalid field for value statistics: ClinicalTrials.gov does not count fields of type ${type}, and does not say which of ${quoted(fields)} has it.`;
  return validationError(
    `${lead} It counts values in leaf pieces of other types: a group of fields such as LeadSponsor or ConditionMesh is refused the same way, and its leaf pieces (LeadSponsorName, ConditionMeshTerm) are counted.`,
    { reason: 'field_invalid', ...(invalid.length > 0 ? { invalid } : {}) },
    { cause },
  );
}

/** Why a groupBy name is refused, and the argument the message quotes for the caller to send instead. */
interface GroupByRefusal {
  argument?: string;
  message: string;
}

/** The refusal of a group that has no leaf of its own to offer in its place. */
function holdsOnlyGroups({ path, piece }: FieldIndexEntry): string {
  return `'${piece}' holds only groups of fields; call clinicaltrials_get_field_definitions with mode="drill" and path="${path}" to find its leaf pieces.`;
}

/** The last segment of a dotted name, or the name itself when it has none. */
function lastSegment(name: string): string {
  return name.split('.').filter(Boolean).pop() ?? name;
}

/**
 * Why a record field cannot be grouped by, or undefined when it can: a leaf by
 * its type (ungrouped), a group of fields always. Only leaves that can be grouped
 * by are offered in a group's place.
 */
function refusalToGroup(entry: FieldIndexEntry, index: FieldIndex): GroupByRefusal | undefined {
  const { piece } = entry;
  if (!isStruct(entry)) {
    const refused = ungrouped(entry);
    return (
      refused && { ...refused, message: `groupBy cannot use '${piece}': it ${refused.reason}.` }
    );
  }
  const leaves = leavesOf(entry, index);
  const usable = leaves.filter((leaf) => !ungrouped(leaf));
  if (usable.length > 0) {
    return {
      message: `'${piece}' is a group of fields; group by one of its leaf pieces: ${quoted(usable.map((leaf) => leaf.piece))}.`,
    };
  }
  return {
    message:
      leaves.length > 0
        ? `'${piece}' is a group of fields, and groupBy can use none of its leaf pieces: ${quoted(leaves.map((leaf) => leaf.piece))}.`
        : holdsOnlyGroups(entry),
  };
}

/** The refusal of a groupBy name no record field answers to. */
function unknownToGroup(name: string, { area }: FieldIndex): GroupByRefusal {
  const near = nearestPieces(
    lastSegment(name),
    area.entries.filter((leaf) => !ungrouped(leaf)),
  );
  const suggestion =
    near.length > 0
      ? `Did you mean ${quoted(near)}?`
      : 'Name one such as LeadSponsorName, LocationCountry, Phase, or StartDate, which groups by year.';
  return {
    message: `'${name}' is not a field of the study record, and groupBy takes no index-only piece such as NumLocations. ${suggestion}`,
  };
}

/** The studies read do not add up to the total the first page gave. */
function cohortChanged(totalCount: number, read: number, cause?: McpError): McpError {
  return serviceUnavailable(
    `ClinicalTrials.gov's data changed while its studies were being read: ${read} of ${totalCount} were read, so no groups are given.`,
    { reason: 'cohort_changed' },
    cause && { cause },
  );
}

/** The leaves directly under a group of fields. */
function leavesOf(group: FieldIndexEntry, index: FieldIndex): FieldIndexEntry[] {
  return index.entries.filter((e) => !isStruct(e) && e.path === `${group.path}.${e.name}`);
}

/** A search request: its parameters, and how the service treats its `fields`. */
export interface SearchStudiesParams extends SearchParams {
  /**
   * Add LocationGeoPoint to `fields` when they reach the study sites without
   * the sites' coordinates, which a sort by distance reads, and the request has
   * room for it (fitSiteGeoPoint). `siteGeoPoint` on the result says whether it
   * went.
   */
  addSiteGeoPoint?: boolean;
  /**
   * `fields` is a projection the server builds itself, whose names never
   * change: it goes out as written, without the local check against the field
   * index, so the call spends no `/studies/metadata` read on it.
   */
  fixedFields?: boolean;
  /**
   * `fields` only trims records the caller can also read whole: a request with
   * no room for the list goes out without it, asking for this many studies at
   * most. `fullRecords` on the result says so.
   */
  fullRecordPageSize?: number;
  /**
   * Beside `filterIds`, report which study each record is in `identities`: the
   * ID leaves join a `fields` list that lacks them, when at least one ID still
   * fits beside them, and what was added comes off the records again.
   */
  identifyStudies?: boolean;
}

/** Which study a record is: its own NCT ID, and the previous (alias) IDs that resolve to it. */
export interface StudyIdentity {
  aliases: string[];
  nctId?: string;
}

/** A search page, plus the `filterIds` its request had no room for. */
export interface SearchStudiesResult extends PagedStudiesResponse {
  /** Replaying the upstream cursor with these criteria would exceed the request limit. */
  continuationTooLong?: true;
  /** Trailing `filterIds` left out of the request, in order. Absent when every ID went out. */
  deferredIds?: string[];
  /** Under `fullRecordPageSize`: the request had no room for `fields`, so `studies` are whole records. */
  fullRecords?: true;
  /**
   * Under `identifyStudies`, each study's identity, in the order of `studies`;
   * `no_room` when not even one ID fitted beside the leaves that carry it, and the
   * request went out without them.
   */
  identities?: StudyIdentity[] | 'no_room';
  /**
   * Under `addSiteGeoPoint`, for `fields` that reach the sites without their
   * coordinates: `added` when LocationGeoPoint went out beside them, `no_room`
   * when the request had no room for it and went out without it. Absent when
   * nothing was asked, the list needs no coordinates, or the field index could
   * not tell.
   */
  siteGeoPoint?: 'added' | 'no_room';
}

/** A getFieldValues answer: the statistics, and the pieces whose repetition it could not settle. */
export interface FieldValuesAnswer {
  /**
   * The pieces the call could not settle `multiValued` for — the index was
   * unavailable or holds no entry for them — whose absent flag does not mean
   * single-valued. Absent when every piece was settled.
   */
  multiValuedUndetermined?: string[];
  /** Upstream's statistics, each flagged `multiValued` where its piece repeats (annotateMultiValued). */
  stats: FieldValueStats[];
}

/**
 * What a search's `fields` list projects, as far as its page size goes (see
 * classifyProjection): posted results or a leaf nested in them, the whole
 * protocol section, another group or a leaf a study can file any number of, none
 * of these, or a list the field index could not check.
 */
export type ProjectionClass = 'group' | 'other' | 'protocol' | 'results' | 'unclassifiable';

/** Constructor options for overriding retry/backoff/validation behavior (primarily for tests). */
export interface ClinicalTrialsServiceOptions {
  baseBackoffMs?: number;
  /**
   * Timeout for each reference read — the field index and the two behind the
   * second AREA[] and `sort` tier; defaults to EXTENDED_READ_TIMEOUT_MS.
   */
  extendedReadTimeoutMs?: number;
  maxBackoffMs?: number;
  maxRetries?: number;
  /**
   * Whether to validate `fields` against the cached metadata index before
   * making API calls, and to correct and suggest AREA[] field names from it.
   * Defaults to true; lazy-fetches /studies/metadata on first use, then caches
   * the index in-memory.
   */
  validateFieldsLocally?: boolean;
}

/** The reference reads every call shares (ClinicalTrialsService.shareRead), and what each comes to. */
interface SharedReads {
  fieldIndex: FieldIndex;
  indexOnly: ExtendedName[];
  searchAreas: ExtendedName[];
}

/** A shared read in flight, or its answer, kept. */
interface SharedRead<T> {
  answer: Promise<T>;
  /** Its request's place in the queue; absent on an index requireFieldIndex read itself. */
  place?: Place;
}

export class ClinicalTrialsService {
  /**
   * The per-call page cap (`CT_MAX_PAGE_SIZE`, 1–1000) for a caller's own page
   * request — `clinicaltrials_search_studies` serves at most this many studies
   * per page and discloses the cut. Every `searchStudies` call sends the
   * `pageSize` it is given unchanged, so internal fetches sized by their own
   * input (the results ID batch, the eligibility candidate fetch) never lose
   * studies to it.
   */
  readonly maxPageSize: number;
  private readonly baseUrl: string;
  private readonly timeoutMs: number;
  private readonly maxRetries: number;
  private readonly baseBackoffMs: number;
  private readonly maxBackoffMs: number;
  private readonly extendedReadTimeoutMs: number;
  private readonly validateFieldsLocally: boolean;
  /**
   * Every request's slot: starts at least MIN_INTERVAL_MS apart, in arrival
   * order, whichever call or retry they belong to. A request whose slot cannot
   * open in its call's time is refused when it asks (fetchJson), and one that
   * leaves the queue — refused, or its call cancelled — spends no gap.
   */
  private readonly pacer = createPacer({
    name: 'clinicaltrials.gov',
    minStartGapMs: MIN_INTERVAL_MS,
  });
  /**
   * The turn of every grouped count past its first page, one at a time in arrival
   * order: three that shared the request queue page by page would each still be
   * reading when their budgets ran out.
   */
  private readonly walks = createPacer({
    name: 'clinicaltrials.gov grouped counts',
    maxConcurrent: 1,
  });
  /** The pages the grouped counts holding or awaiting that turn have still to read. */
  private walkPages = 0;
  /**
   * The requests waiting in the pacer, in arrival order, and when the last one
   * started: what the pacer holds and does not show, kept so a call that joins a
   * queued read can be told when that read's slot opens (shareRead).
   */
  private readonly line = new Set<Place>();
  private lastStartAt = Number.NEGATIVE_INFINITY;
  /**
   * The reads every call shares (shareRead), each cleared when it fails, so a
   * source that is down costs only its own re-read: the field index, which
   * requireFieldIndex can also build after the shared one failed, and the two
   * reads behind the second tier.
   */
  private readonly shared: { [K in keyof SharedReads]?: SharedRead<SharedReads[K]> } = {};
  /** Each call's one wait on the field index, shared by every consumer in that call. */
  private readonly fieldIndexByCall = new WeakMap<Context, Promise<FieldIndex>>();
  /** Each call's one attempt at the second tier, shared by every consumer in that call. */
  private readonly extendedByCall = new WeakMap<Context, Promise<ExtendedIndex | undefined>>();
  /** Each value-statistics call's one attempt at its second tier, the index-only read alone. */
  private readonly statisticsByCall = new WeakMap<Context, Promise<StatisticsIndex | undefined>>();

  constructor(config: ServerConfig, options: ClinicalTrialsServiceOptions = {}) {
    this.baseUrl = config.apiBaseUrl;
    this.timeoutMs = config.requestTimeoutMs;
    this.maxPageSize = config.maxPageSize;
    this.maxRetries = options.maxRetries ?? DEFAULT_MAX_RETRIES;
    this.baseBackoffMs = options.baseBackoffMs ?? DEFAULT_BASE_BACKOFF_MS;
    this.maxBackoffMs = options.maxBackoffMs ?? DEFAULT_MAX_BACKOFF_MS;
    this.extendedReadTimeoutMs = options.extendedReadTimeoutMs ?? EXTENDED_READ_TIMEOUT_MS;
    this.validateFieldsLocally = options.validateFieldsLocally ?? true;
  }

  /**
   * Search studies with query, filters, pagination, and field selection. A
   * `filterIds` list is fitted to one request: the leading IDs that fit
   * beside every other parameter go out, and the rest come back unqueried in
   * `deferredIds` (see fitFilterIds). A relevance sort is spelled as upstream
   * accepts it before measuring the ID budget (rewriteRelevance). Only the
   * single-ID exception uses the normalized fields and sort. Under `addSiteGeoPoint`,
   * LocationGeoPoint joins a `fields` list that reaches the sites without it
   * after every correction, when the finished request has room for it
   * (fitSiteGeoPoint). `fixedFields` sends `fields` without the local check,
   * `fullRecordPageSize` lets a request that has no room for them go without
   * (fitPage), and `identifyStudies` says which study each record is.
   */
  async searchStudies(params: SearchStudiesParams, ctx: Context): Promise<SearchStudiesResult> {
    const sortCorrections: SortCorrection[] = [];
    if (params.sort) {
      const relevance = rewriteRelevance(params.sort);
      sortCorrections.push(...relevance.corrections);
      params = { ...params, sort: relevance.sort };
    }
    const beforeNormalization = params;
    let index: FieldIndex | undefined;
    if (this.validateFieldsLocally && !params.fixedFields && params.fields?.length) {
      const normalized = await this.normalizeFields(params.fields, ctx);
      index = (await this.validateFields(normalized, ctx, 'projection'))?.index;
      params = { ...params, fields: normalized };
    }
    if (this.validateFieldsLocally && params.sort) {
      const folded = await this.normalizeSort(params.sort, ctx);
      sortCorrections.push(...folded.corrections);
      params = { ...params, sort: folded.sort };
    }
    if (sortCorrections.length > 0) {
      ctx.log.notice('Sort field auto-corrected', { corrections: sortCorrections });
    }
    const named = params.fields;
    let deferredIds: string[] = [];
    let idLeaves: readonly IdLeaf[] | 'no_room' | undefined;
    if (params.filterIds?.length) {
      const fit = this.fitFilterIds(params.filterIds, beforeNormalization, params);
      params = fit.params;
      deferredIds = fit.deferred;
      idLeaves = fit.idLeaves;
    }
    const { params: sending, siteGeoPoint } = this.fitPage(params, index);
    const q = this.buildSearchQuery(sending);
    ctx.log.debug('searchStudies', { paramKeys: Object.keys(q), deferred: deferredIds.length });
    const page = await this.fetchJson<PagedStudiesResponse>('/studies', q, ctx);
    // The next page is measured as it would go out: what the server added to
    // this one can fall away there (#217, #252).
    const continuationTooLong =
      page.nextPageToken &&
      !this.searchFits(this.fitPage({ ...params, pageToken: page.nextPageToken }, index).params);
    const fullRecords = params.fullRecordPageSize !== undefined && !sending.fields;
    const identities = idLeaves === 'no_room' ? idLeaves : idLeaves && page.studies.map(identityOf);
    const added = fullRecords || idLeaves === 'no_room' ? [] : (idLeaves ?? []);
    const paths = (named ?? []).flatMap((name) => index?.byPiece.get(name)?.path ?? []);
    const reaches = (group: string) => paths.some((path) => isWithin(path, group));
    const studies =
      added.length > 0
        ? page.studies.map((study) => withoutIdLeaves(study, added, reaches))
        : page.studies;
    return {
      ...page,
      studies,
      ...(continuationTooLong ? { continuationTooLong: true } : {}),
      ...(deferredIds.length > 0 ? { deferredIds } : {}),
      ...(fullRecords ? { fullRecords: true } : {}),
      ...(identities ? { identities } : {}),
      ...(siteGeoPoint ? { siteGeoPoint } : {}),
    };
  }

  /**
   * Whether ClinicalTrials.gov accepts a search request as long as this one,
   * percent-encoded, with the parameters as given. Sends nothing.
   */
  searchFits(params: SearchParams): boolean {
    return this.searchTargetBytes(params) <= UPSTREAM_MAX_REQUEST_TARGET_BYTES;
  }

  /**
   * Count the studies matching a query and filters. Upstream answers
   * `pageSize=0` with its default page of ten full studies, so the count asks
   * for one study projected to `NCTId` — the total rides the same response.
   * The fixed projection skips local field validation, which would otherwise
   * fetch `/studies/metadata` on a fresh server's first count. A page without
   * a nonnegative safe integer total is retried as an outage, never read as zero.
   */
  async countStudies(params: CountParams, ctx: Context): Promise<number> {
    const q = this.buildSearchQuery({
      ...params,
      countTotal: true,
      pageSize: 1,
      fields: ['NCTId'],
    });
    ctx.log.debug('countStudies', { paramKeys: Object.keys(q) });
    const { totalCount } = await this.fetchJson<PagedStudiesResponse & { totalCount: number }>(
      '/studies',
      q,
      ctx,
      { envelope: 'count' },
    );
    return totalCount;
  }

  /**
   * The record fields `names` mean, for groupStudies, each once. A name resolves
   * as clinicaltrials_get_field_values resolves a record one (case, path, legacy
   * and alt names: `sponsor` → LeadSponsorName), and one ending in `Year` as the
   * date it is taken from (`StudyFirstPostYear` → StudyFirstPostDate).
   *
   * @throws field_invalid naming every name that is no record field, is a group
   * of fields, or has a type that is not grouped by (ungrouped).
   */
  async resolveGroupFields(names: string[], ctx: Context): Promise<GroupField[]> {
    const index = await this.requireFieldIndex(ctx);
    const { area, byPiece } = index;
    const resolve = (name: string): FieldIndexEntry | undefined => {
      const altPiece = area.fold.get(name.toLowerCase());
      // An alt name as written (`COLLABORATOR`) outranks the group whose piece
      // differs from it only by case (Collaborator).
      const piece = area.names.has(name) ? altPiece : (recordPiece(name, index) ?? altPiece);
      return piece === undefined ? undefined : byPiece.get(piece);
    };
    const fields = new Map<string, GroupField>();
    const refused: (GroupByRefusal & { name: string })[] = [];
    for (const name of names) {
      const isYear = name.toLowerCase().endsWith('year');
      const entry = resolve(name) ?? (isYear ? resolve(`${name.slice(0, -4)}Date`) : undefined);
      const why = entry ? refusalToGroup(entry, index) : unknownToGroup(name, index);
      if (why) refused.push({ ...why, name });
      else if (entry) fields.set(entry.piece, groupFieldOf(entry));
    }
    if (refused.length > 0) {
      throw validationError(
        refused.map(({ message }) => message).join(' '),
        {
          reason: 'field_invalid',
          invalid: refused.map(({ name }) => name),
          recovery: { hint: GROUP_BY_HINT },
        },
        { literals: refused.flatMap(({ argument }) => argument ?? []) },
      );
    }
    return [...fields.values()];
  }

  /**
   * Count the studies matching a query, and tally `fields` over all of them.
   * Upstream has no statistics for a query, so every matching study is read,
   * projected to those fields. The first page carries the total: a cohort of one
   * page costs what countStudies does, and one past GROUPING_MAX_STUDIES is
   * refused there. The rest is read in this process's one turn for it (inTurn),
   * up to the page that brings the values past GROUPING_MAX_VALUES.
   *
   * The answer covers every matching study or is an error: pages that do not add
   * up to the total, and a page token the registry stops accepting, mean its data
   * changed in between (`cohort_changed`).
   */
  async groupStudies(
    params: CountParams,
    fields: GroupField[],
    limit: number,
    ctx: Context,
  ): Promise<{ breakdowns: FieldBreakdown[]; totalCount: number }> {
    const pieces = fields.map(({ piece }) => piece);
    ctx.log.debug('groupStudies', { fields: pieces, limit });
    const page = (paging: Pick<SearchParams, 'countTotal' | 'pageToken'>) =>
      this.buildSearchQuery({
        ...params,
        fields: pieces,
        pageSize: UPSTREAM_MAX_PAGE_SIZE,
        ...paging,
      });
    const first = await this.fetchJson<PagedStudiesResponse & { totalCount: number }>(
      '/studies',
      page({ countTotal: true }),
      ctx,
      { envelope: 'count' },
    );
    const { totalCount } = first;
    if (totalCount > GROUPING_MAX_STUDIES) {
      throw validationError(
        `${totalCount} studies match, and groupBy reads at most ${GROUPING_MAX_STUDIES}.`,
        { reason: 'cohort_too_large', totalCount, maxStudies: GROUPING_MAX_STUDIES },
        { literals: NARROWING_LITERALS },
      );
    }
    const tallies = fields.map((field) => new FieldTally(field));
    let read = 0;
    const take = ({ studies }: PagedStudiesResponse) => {
      read += studies.length;
      for (const study of studies) for (const tally of tallies) tally.add(study);
      const distinctValues = tallies.reduce((sum, tally) => sum + tally.distinctValues, 0);
      if (distinctValues > GROUPING_MAX_VALUES) {
        const subject =
          pieces.length > 1
            ? `${pieces.slice(0, -1).join(', ')} and ${pieces.at(-1)} hold`
            : `${pieces[0]} holds`;
        throw validationError(
          `${subject} more than ${GROUPING_MAX_VALUES} distinct values among the ${totalCount} studies matching.`,
          {
            reason: 'cohort_too_large',
            totalCount,
            maxValues: GROUPING_MAX_VALUES,
            recovery: { hint: GROUPED_VALUES_HINT },
          },
        );
      }
    };
    take(first);
    // Counted from the total, never by the token alone: a last page that is full carries one too.
    const pagesAfterFirst = Math.ceil(totalCount / UPSTREAM_MAX_PAGE_SIZE) - 1;
    let token = first.nextPageToken;
    if (token && pagesAfterFirst > 0) {
      await this.inTurn(
        pagesAfterFirst,
        async (pageRead) => {
          for (let left = pagesAfterFirst; token && left > 0; left--) {
            const next = await this.fetchJson<PagedStudiesResponse>(
              '/studies',
              page({ pageToken: token }),
              ctx,
            );
            pageRead();
            take(next);
            token = next.nextPageToken;
          }
        },
        ctx,
      ).catch((err: unknown) => {
        if (err instanceof McpError && err.data?.reason === 'page_token_invalid') {
          throw cohortChanged(totalCount, read, err);
        }
        throw err;
      });
    }
    if (read !== totalCount) throw cohortChanged(totalCount, read);
    return { totalCount, breakdowns: tallies.map((tally) => tally.breakdown(limit)) };
  }

  /** Fetch a single study by NCT ID. */
  getStudy(nctId: string, ctx: Context): Promise<Study> {
    ctx.log.debug('getStudy', { nctId });
    return this.fetchJson<Study>(`/studies/${encodeURIComponent(nctId)}`, {}, ctx, {
      studyId: nctId,
    });
  }

  /**
   * The documents uploaded to a study, in record order, each with the URL its
   * file is served at. Reads the document list alone, a few hundred bytes of a
   * record that can run to megabytes; a previous (alias) ID is redirected to its
   * study's whole record. The files sit under the study's current ID.
   */
  async getStudyDocuments(nctId: string, ctx: Context): Promise<StudyDocuments> {
    ctx.log.debug('getStudyDocuments', { nctId });
    const study = await this.fetchJson<RawStudyShape>(
      `/studies/${encodeURIComponent(nctId)}`,
      { fields: 'NCTId,LargeDocumentModule' },
      ctx,
      { studyId: nctId },
    );
    const currentId = study.protocolSection?.identificationModule?.nctId ?? nctId;
    const listed = study.documentSection?.largeDocumentModule?.largeDocs ?? [];
    return {
      nctId: currentId,
      documents: listed.flatMap((doc) =>
        doc.filename
          ? [
              {
                ...doc,
                filename: doc.filename,
                downloadUrl: buildDocumentDownloadUrl(currentId, doc.filename),
              },
            ]
          : [],
      ),
    };
  }

  /**
   * Fetch multiple studies by NCT IDs in a single request. Returns
   * identification, results section, and reference data.
   *
   * `NCTIdAlias` is requested alongside `NCTId` because the endpoint resolves a
   * previous (alias) ID to its canonical record silently: the record comes back
   * under an ID the caller never asked for, and the alias list is the only thing
   * tying it to the ID they did ask for.
   *
   * The reference leaves — each reference's PMID, type, and citation, and its
   * retraction notices — serve studies without posted results, whose RESULT
   * references the results tool names in their place. They come back under
   * `protocolSection.referencesModule.references`, as the single-study record
   * carries them; the record's see-also links and IPD entries stay out.
   *
   * A batch of 20 IDs (the results tool's per-call cap) comes to about 485
   * bytes of the 8,177-byte request-target limit, so the ID fit in searchStudies
   * never defers one here. The projection is fixed, so it skips local field
   * validation, as countStudies does.
   */
  async getStudiesBatch(nctIds: string[], ctx: Context): Promise<Study[]> {
    ctx.log.debug('getStudiesBatch', { count: nctIds.length });
    const response = await this.searchStudies(
      {
        filterIds: nctIds,
        fields: [
          'NCTId',
          'NCTIdAlias',
          'BriefTitle',
          'HasResults',
          'ResultsSection',
          'ReferencePMID',
          'ReferenceType',
          'ReferenceCitation',
          'RetractionPMID',
          'RetractionSource',
        ],
        fixedFields: true,
        pageSize: nctIds.length,
        // ID-targeted lookups must never filter the caller's selection.
        includeUnknownEnrollment: true,
      },
      ctx,
    );
    return response.studies;
  }

  /** Get field definitions (metadata tree) from the data model, read as METADATA_PARAMS says. */
  async getMetadata(includeIndexedOnly: boolean, ctx: Context): Promise<FieldNode[]> {
    ctx.log.debug('getMetadata', { includeIndexedOnly });
    const params: Record<string, string> = { ...METADATA_PARAMS };
    if (includeIndexedOnly) params.includeIndexedOnly = 'true';
    return withoutHistoric(
      await this.fetchJson<FieldNode[]>('/studies/metadata', params, ctx, { jsonFormat: false }),
    );
  }

  /**
   * Get field value statistics for the specified fields. Upstream counts the
   * record leaf pieces, their alt names, and the index-only pieces
   * (`NumLocations`) with theirs, so a name the record pieces miss is looked up
   * among the index-only ones before it is refused (normalizeFields,
   * validateFields). It counts leaf pieces only, so validateFields refuses a
   * group of fields locally, naming its leaves. The 400 upstream answers any
   * other type it cannot count with — a leaf such as LocationGeoPoint, or a
   * group when no index checked the call — is translated to the same
   * `field_invalid` (describeUnsupportedType).
   */
  async getFieldValues(fields: string[], ctx: Context): Promise<FieldValuesAnswer> {
    ctx.log.debug('getFieldValues', { fields });
    let model: StatisticsModel | undefined;
    if (this.validateFieldsLocally) {
      fields = await this.normalizeFields(fields, ctx, 'statistics');
      model = await this.validateFields(fields, ctx, 'statistics');
    }
    try {
      const stats = await this.fetchJson<FieldValueStats[]>(
        '/stats/field/values',
        { fields: fields.join('|') },
        ctx,
        { jsonFormat: false },
      );
      /**
       * Flag multi-valued fields so callers can read the per-value counts
       * correctly — array-type fields (e.g. Phase, Condition) let one study
       * carry several values, so buckets sum above the study total. Reads what
       * validateFields checked the call against, so this adds no round-trip;
       * without an index (local validation disabled or metadata unavailable),
       * every piece is named undetermined instead, and without the index-only
       * tier, every piece the record tier does not hold.
       */
      const undetermined = annotateMultiValued(stats, model);
      return undetermined.length > 0 ? { stats, multiValuedUndetermined: undetermined } : { stats };
    } catch (err) {
      const unsupportedType =
        err instanceof McpError ? parseUnsupportedFieldType(err.message) : undefined;
      if (unsupportedType) {
        throw describeUnsupportedType(unsupportedType, fields, model?.index, err);
      }
      if (err instanceof McpError && err.code === JsonRpcErrorCode.NotFound) {
        // Upstream reports only the first bad name ("Unknown piece name of field
        // path: X"); extract X so we blame only that field. When multi-field
        // requests fail, other inputs may also be bad — upstream doesn't say,
        // so we note that in the error text.
        const match = err.message.match(/Unknown piece name of field path:\s*(\S+)/i);
        const badName = match?.[1];
        const message = badName
          ? fields.length > 1 && !fields.every((f) => f === badName)
            ? `Invalid field name: '${badName}'. Other submitted fields (${fields
                .filter((f) => f !== badName)
                .join(
                  ', ',
                )}) may also be invalid — upstream reports only the first offender. Re-run without '${badName}' to verify the rest.`
            : `Invalid field name: '${badName}'.`
          : `Invalid field name(s): ${fields.join(', ')}.`;
        throw validationError(
          `${message} Use PascalCase piece names like OverallStatus, Phase, StudyType, InterventionType, LeadSponsorClass, Sex, StdAge. Call clinicaltrials_get_field_definitions to browse the full field tree.`,
          { reason: 'field_invalid' },
        );
      }
      throw err;
    }
  }

  /**
   * Search the field model by keyword, returning ranked matches with paths and
   * types plus the pre-cap match total for accurate truncation disclosure.
   *
   * The answer is the field index, so it is read again when the shared read fails
   * (requireFieldIndex, whose throws are this method's).
   */
  async searchFieldDefinitions(
    query: string,
    limit: number,
    ctx: Context,
  ): Promise<{ entries: FieldIndexEntry[]; total: number }> {
    ctx.log.debug('searchFieldDefinitions', { query, limit });
    const index = await this.requireFieldIndex(ctx);
    return searchFields(query, index.entries, limit);
  }

  /**
   * The AREA[] name index (see buildAreaIndex), built with the cached field
   * index, and the loader for the second tier behind it — the index-only pieces
   * and search areas — scoped to this call. Undefined when local validation is
   * disabled or /studies/metadata cannot be fetched — AREA[] names then reach
   * upstream as written.
   *
   * @throws the caller's cancellation, or the queue's refusal of a read
   * (endsCall), neither of which passes for an unavailable index.
   */
  async getAreaIndex(ctx: Context): Promise<AreaLookup | undefined> {
    const index = await this.areaFieldIndex(ctx);
    return index && { ...index.area, extended: () => this.getExtendedIndex(index, ctx) };
  }

  /**
   * What a search's `fields` list projects, for the tool's per-page cap. The
   * list takes the class with the lowest cap any of its names earns, in this
   * order:
   *
   * - `results`: ResultsSection, a group under it, or a leaf under it with two
   *   or more repeated groups above it (OutcomeMeasurementValue), counted on the
   *   field metadata.
   * - `protocol`: the protocol section itself, the `STRUCT` at path
   *   `protocolSection`.
   * - `group`: any other group (EligibilityModule), a leaf of the study sites
   *   (LocationCity), planned outcomes (PrimaryOutcomeMeasure), or references
   *   (ReferencePMID), or any other leaf under results (OutcomeMeasureTitle).
   * - `other`: every other leaf, and a name the field index does not hold, which
   *   validation then refuses.
   *
   * Names are read as the search will send them (recordPiece). `unclassifiable`
   * when local validation is disabled or the field index cannot be read; the
   * read is the call's one attempt, which the search's own validation then shares.
   *
   * @throws the caller's cancellation, or the queue's refusal of the read
   * (endsCall), neither passed off as an unreadable index.
   */
  async classifyProjection(fields: string[], ctx: Context): Promise<ProjectionClass> {
    if (!this.validateFieldsLocally) return 'unclassifiable';
    let index: FieldIndex;
    try {
      index = await this.getFieldIndex(ctx);
    } catch (err) {
      if (endsCall(err, ctx)) throw err;
      return 'unclassifiable';
    }
    const classes = new Set(
      fields.map((name): ProjectionClass => {
        const piece = recordPiece(name, index);
        const entry = piece === undefined ? undefined : index.byPiece.get(piece);
        if (!entry) return 'other';
        const { path } = entry;
        const group = isStruct(entry);
        if (isWithin(path, RESULTS_PATH)) {
          return group || repeatedGroupsAbove(path, index) > 1 ? 'results' : 'group';
        }
        if (path === 'protocolSection') return 'protocol';
        return group || UNBOUNDED_PATHS.some((part) => isWithin(path, part)) ? 'group' : 'other';
      }),
    );
    return (['results', 'protocol', 'group'] as const).find((c) => classes.has(c)) ?? 'other';
  }

  /* ------------------------------------------------------------------ */
  /*  Internal                                                           */
  /* ------------------------------------------------------------------ */

  /**
   * `read` in the grouped counts' one turn, when the pages ahead of its own and
   * its own fit what is left of the call's budget at a page a second. One that
   * cannot is refused when it asks, as the request queue refuses, with
   * `retryAfter` the seconds until the pages ahead are read; so is one whose turn
   * has not come while its own pages still fit. `read` calls `pageRead` per page.
   */
  private async inTurn(
    pages: number,
    read: (pageRead: () => void) => Promise<void>,
    ctx: Context,
  ): Promise<void> {
    const maxWaitMs = this.maxWaitMs(ctx) - pages * MIN_INTERVAL_MS;
    const place = { call: ctx, path: '/studies' };
    const ahead = this.walkPages;
    if (ahead * MIN_INTERVAL_MS > maxWaitMs) throw refusal(place, ahead === 0 ? undefined : ahead);
    let left = pages;
    const pageRead = () => {
      left--;
      this.walkPages--;
    };
    this.walkPages += pages;
    try {
      await this.walks.run(() => read(pageRead), { signal: ctx.signal, maxWaitMs });
    } catch (err) {
      if (ctx.signal.aborted) {
        throw requestCancelled('Request cancelled by caller', { path: place.path }, { cause: err });
      }
      throw isPacerShed(err) ? refusal(place, Math.max(1, this.walkPages - left), err) : err;
    } finally {
      this.walkPages -= left;
    }
  }

  /**
   * The field index for a call that has no answer without it: when the shared read
   * fails — this call's own, or one it joined — it is read again on the full retry
   * ladder within this call's budget, and the index built is kept for every call.
   *
   * @throws the caller's cancellation, or the queue's refusal of the shared read
   * (endsCall), neither answered from the fallback read.
   */
  private async requireFieldIndex(ctx: Context): Promise<FieldIndex> {
    try {
      return await this.getFieldIndex(ctx);
    } catch (err) {
      if (endsCall(err, ctx)) throw err;
      ctx.log.debug('Field index read failed — reading it again with retries', {
        error: err instanceof Error ? err.message : String(err),
      });
      const index = fieldIndexFrom(await this.getMetadata(false, ctx));
      this.shared.fieldIndex = { answer: Promise.resolve(index) };
      return index;
    }
  }

  /**
   * The field index for the AREA[] lookups — the name rewrite, and the names
   * and suggestions on an upstream rejection — or undefined, with a warning,
   * when local validation is disabled or /studies/metadata cannot be fetched.
   *
   * @throws the caller's cancellation, or the queue's refusal of the read
   * (endsCall), neither of which passes for an unavailable index.
   */
  private async areaFieldIndex(ctx: Context): Promise<FieldIndex | undefined> {
    if (!this.validateFieldsLocally) return undefined;
    try {
      return await this.getFieldIndex(ctx);
    } catch (err) {
      if (endsCall(err, ctx)) throw err;
      ctx.log.warning('AREA[] field-name lookup skipped — metadata unavailable', {
        error: err instanceof Error ? err.message : String(err),
      });
      return undefined;
    }
  }

  /**
   * The record entry at a metadata path as upstream names it in a rejection
   * (`protocolSection.designModule.phases` → Phase, `hasResults` → HasResults),
   * `STRUCT` groups included (LeadSponsor). Undefined when the index is
   * unavailable or holds no such path, such as an index-only piece's. Runs on
   * the error path of a call whose AREA[] text already loaded the index, so it
   * normally costs no request, and it fails open (forSuggestion): a metadata
   * failure never replaces the rejection being described.
   *
   * @throws the caller's cancellation.
   */
  private async entryAtPath(path: string, ctx: Context): Promise<FieldIndexEntry | undefined> {
    const index = await forSuggestion(this.areaFieldIndex(ctx), ctx);
    const piece = index?.paths.exact.get(path);
    return piece === undefined ? undefined : index?.byPiece.get(piece);
  }

  /**
   * The second tier for this call, read when a name misses the record tier:
   * one attempt per call, shared by every consumer in it — the AREA[] rewrite,
   * the sort fold, the suggestions on an upstream rejection — so a read that
   * failed is not retried before the call ends, and the next call that needs it
   * reads it afresh. Undefined when either read fails, which leaves the call
   * exactly as it would be with the record tier alone.
   *
   * @throws the caller's cancellation, or the queue's refusal of either read
   * (endsCall), neither passed off as an unavailable tier.
   */
  private getExtendedIndex(index: FieldIndex, ctx: Context): Promise<ExtendedIndex | undefined> {
    let attempt = this.extendedByCall.get(ctx);
    if (!attempt) {
      attempt = this.loadExtendedIndex(index, ctx);
      this.extendedByCall.set(ctx, attempt);
    }
    return attempt;
  }

  /**
   * The reads run on their own signal and timeout (shareRead); this call's
   * wait on them ends with its cancellation or its budget, and a call with no
   * budget left starts neither. A budget that ends the wait degrades the call
   * like a failed read, and its next request reports the expiry.
   */
  private async loadExtendedIndex(
    index: FieldIndex,
    ctx: Context,
  ): Promise<ExtendedIndex | undefined> {
    try {
      const [indexOnly, areas] = await untilCallEnds(
        () =>
          Promise.all([
            this.awaitShared(() => this.readIndexOnly(ctx), ctx),
            this.awaitShared(() => this.readSearchAreas(ctx), ctx),
          ]),
        ctx,
      );
      return buildExtendedIndex(index.entries, [...indexOnly, ...areas]);
    } catch (err) {
      if (endsCall(err, ctx)) throw err;
      ctx.log.warning('Index-only piece and search-area lookup skipped — read failed', {
        error: err instanceof Error ? err.message : String(err),
      });
      return undefined;
    }
  }

  /**
   * The second tier of value statistics for this call, read when a name misses
   * the record tier: the index-only pieces alone, through the read the AREA[]
   * and `sort` tier shares — never the search areas, which `/stats/field/values`
   * refuses, so their outage never costs it. One attempt per call, shared by
   * normalizeFields and validateFields. Undefined when the read fails or the
   * call's budget ends the wait, which sends the names it would have checked
   * upstream as written; the next call that needs it reads it afresh.
   *
   * @throws the caller's cancellation, or the queue's refusal of the read
   * (endsCall), neither passed off as an unavailable tier.
   */
  private getStatisticsIndex(
    index: FieldIndex,
    ctx: Context,
  ): Promise<StatisticsIndex | undefined> {
    let attempt = this.statisticsByCall.get(ctx);
    if (!attempt) {
      attempt = this.loadStatisticsIndex(index, ctx);
      this.statisticsByCall.set(ctx, attempt);
    }
    return attempt;
  }

  private async loadStatisticsIndex(
    index: FieldIndex,
    ctx: Context,
  ): Promise<StatisticsIndex | undefined> {
    try {
      const indexOnly = await untilCallEnds(
        () => this.awaitShared(() => this.readIndexOnly(ctx), ctx),
        ctx,
      );
      return buildStatisticsIndex(index.entries, indexOnly);
    } catch (err) {
      if (endsCall(err, ctx)) throw err;
      ctx.log.warning('Index-only piece lookup skipped — read failed', {
        error: err instanceof Error ? err.message : String(err),
      });
      return undefined;
    }
  }

  private readIndexOnly(ctx: Context): Promise<ExtendedName[]> {
    return this.shareRead(
      'indexOnly',
      { call: ctx, path: '/studies/metadata' },
      { includeIndexedOnly: 'true' },
      (tree: FieldNode[]) => {
        const names = indexOnlyNames(tree);
        /**
         * A tree that flags no index-only piece (the default one, say) is a
         * failed read: kept, it would refuse every index-only name until restart.
         */
        if (names.length === 0) {
          throw serviceUnavailable(
            'ClinicalTrials.gov answered /studies/metadata?includeIndexedOnly=true with no index-only pieces.',
            { path: '/studies/metadata', reason: 'upstream_unavailable' },
          );
        }
        return names;
      },
    );
  }

  private readSearchAreas(ctx: Context): Promise<ExtendedName[]> {
    return this.shareRead(
      'searchAreas',
      { call: ctx, path: '/studies/search-areas' },
      {},
      (groups: SearchAreaGroup[]) => searchAreaNames(groups),
    );
  }

  /**
   * The reference read every call shares under `key`: the one in flight, its
   * answer once there is one, or a read sent now, built from its body by `build`
   * and dropped when it fails.
   *
   * It is one attempt under its own short timeout, on a context of its own —
   * its own signal and budget, never the caller's: one caller cancelling or
   * running out of time must not fail it for the rest. Each caller's wait ends
   * on its own instead (untilCallEnds).
   *
   * Its wait for a slot is the exception, bounded by the budget of a call. The
   * call that sends it is judged by the pacer, since a read that cannot go out
   * in that call's time would hold it for nothing. A call that joins one still
   * in the queue is judged here, once and on its own budget, by the same test:
   * refused, it leaves the read in its place for the others. A read already
   * sent refuses no one.
   *
   * @throws the refusal of a call joining a read it cannot wait for.
   */
  private shareRead<K extends keyof SharedReads, Body>(
    key: K,
    place: Place,
    params: Record<string, string>,
    build: (body: Body) => SharedReads[K],
  ): Promise<SharedReads[K]> {
    const shared: { [P in K]?: SharedRead<SharedReads[P]> } = this.shared;
    const joined = shared[key];
    if (joined) {
      this.admit(place.call, joined.place);
      return joined.answer;
    }
    const answer = this.fetchJson<Body>(
      place.path,
      params,
      { ...place.call, signal: new AbortController().signal },
      { jsonFormat: false, maxRetries: 0, place, timeoutMs: this.extendedReadTimeoutMs },
    )
      .then(build)
      .catch((err: unknown) => {
        // requireFieldIndex may have kept an index of its own in the meantime.
        if (shared[key]?.answer === answer) delete shared[key];
        throw err;
      });
    shared[key] = { answer, place };
    return answer;
  }

  /**
   * Refuse `call` the read at `place` when its slot opens later than the call can
   * wait: for its own spent budget when nothing waits ahead of the read, else for
   * the queue (refusal). One no longer in the queue has been sent, or refused
   * on the budget of the call that asked for it (awaitShared).
   */
  private admit(call: Context, place: Place | undefined): void {
    if (!place || !this.line.has(place)) return;
    const ahead = [...this.line].indexOf(place);
    if (this.opensInMs(ahead) <= this.maxWaitMs(call)) return;
    throw refusal(
      { call, path: place.path },
      ahead === 0 ? undefined : Math.ceil(this.opensInMs(this.line.size) / 1000),
    );
  }

  /** Milliseconds until the slot behind `ahead` waiting requests opens, by the pacer's one rule, its start gap. */
  private opensInMs(ahead: number): number {
    const gapMs = Math.max(0, this.lastStartAt + MIN_INTERVAL_MS - Date.now());
    return gapMs + ahead * MIN_INTERVAL_MS;
  }

  /** The longest a request of `call` may wait for its slot and leave ANSWER_RESERVE_MS for the answer. */
  private maxWaitMs(call: Context): number {
    return Math.max(0, remainingMs(call) - ANSWER_RESERVE_MS);
  }

  /**
   * A reference read several calls share, as this call waits on it. One refused
   * on another call's budget says nothing about this call's, so it is asked for
   * again; refused on this call's own, it ends the call (endsCall). Each round
   * ends some call's one refusal, so the rounds are bounded. A call already over
   * asks for nothing.
   */
  private async awaitShared<T>(read: () => Promise<T>, ctx: Context): Promise<T> {
    for (;;) {
      try {
        return await read();
      } catch (err) {
        const judgedOn = isRefusal(err) ? refusedOn.get(err) : undefined;
        const askAgain = judgedOn !== undefined && judgedOn !== ctx;
        if (!askAgain || ctx.signal.aborted || remainingMs(ctx) === 0) throw err;
      }
    }
  }

  /**
   * The field index for this call: one wait per call on the process-wide read,
   * shared by every consumer in it — field normalization and validation, the
   * sort fold, the AREA[] lookup, the multi-value flags — so a read that failed
   * is not retried before the call ends, and the next call reads afresh. The
   * wait ends with the call — its cancellation or its budget — and leaves the
   * read running for every other call awaiting it.
   */
  private getFieldIndex(ctx: Context): Promise<FieldIndex> {
    let attempt = this.fieldIndexByCall.get(ctx);
    if (!attempt) {
      attempt = untilCallEnds(() => this.awaitShared(() => this.loadFieldIndex(ctx), ctx), ctx);
      this.fieldIndexByCall.set(ctx, attempt);
    }
    return attempt;
  }

  /**
   * The process-wide field index (shareRead). A read that fails, or answers with
   * no fields (fieldIndexFrom), is dropped, and the next call reads afresh. A
   * consumer that has no answer without the index reads it again itself
   * (requireFieldIndex); every other goes on without one that was asked for and
   * failed. A refused read ends the call whose budget it was refused on
   * (awaitShared, endsCall).
   */
  private loadFieldIndex(ctx: Context): Promise<FieldIndex> {
    return this.shareRead(
      'fieldIndex',
      { call: ctx, path: '/studies/metadata' },
      METADATA_PARAMS,
      (tree: FieldNode[]) => {
        const index = fieldIndexFrom(withoutHistoric(tree));
        ctx.log.debug('Field index built', {
          entryCount: index.entries.length,
          caseFoldable: index.caseFold.size,
          areaNames: index.area.names.size,
        });
        return index;
      },
    );
  }

  /**
   * Apply unambiguous fixes to field names before validation: trim the
   * surrounding whitespace, fold a case-only miss to its piece, map a metadata
   * path — as clinicaltrials_get_field_definitions prints it, or in another
   * case — to its piece (`protocolSection.statusModule.overallStatus` →
   * `OverallStatus`), and apply the legacy renames.
   *
   * Value statistics (`use`) also take what upstream counts beyond the record
   * pieces. A record alt name goes out as written (`OVERALL-STATUS`,
   * `COLLABORATOR`), and one in another case folds to its piece after the piece
   * fold has had its turn (`overall-status` → `OverallStatus`), so a lowered
   * group name (`collaborator`) still names the group validateFields refuses. A
   * name the record tier leaves unresolved is looked up among the index-only
   * pieces the same way (`numlocations` → `NumLocations`, `NUMBER-OF-LOCATIONS`
   * as written; getStatisticsIndex). Never among the search areas, which
   * upstream refuses there.
   *
   * Each yields a name no longer than the one it replaces. Returns the
   * corrected list — anything still invalid falls through to validateFields and
   * surfaces the structured did-you-mean error. Logs corrections via
   * ctx.log.notice so operators can spot recurring LLM mistakes without forcing
   * a tool-call round-trip.
   *
   * @throws the caller's cancellation, or the queue's refusal of a read (endsCall).
   */
  private async normalizeFields(
    fields: string[],
    ctx: Context,
    use: 'projection' | 'statistics' = 'projection',
  ): Promise<string[]> {
    let index: FieldIndex;
    try {
      index = await this.getFieldIndex(ctx);
    } catch (err) {
      if (endsCall(err, ctx)) throw err;
      // Fall through silently — validateFields runs next and emits the
      // metadata-unavailable warning + fail-open behavior on the same failure.
      return fields;
    }
    const { area } = index;
    const statistics = use === 'statistics';
    /** The record tier's spelling of `f`, or undefined when it misses. */
    const record = (f: string): string | undefined => {
      const trimmed = f.trim();
      if (statistics && area.names.has(trimmed)) return trimmed;
      return (
        recordPiece(trimmed, index) ??
        (statistics ? area.fold.get(trimmed.toLowerCase()) : undefined)
      );
    };
    const resolved = fields.map(record);
    const indexOnly =
      statistics && resolved.includes(undefined)
        ? (await this.getStatisticsIndex(index, ctx))?.fold
        : undefined;
    const corrections: Array<{ from: string; to: string }> = [];
    const normalized = fields.map((f, i) => {
      const fixed = resolved[i] ?? (indexOnly && resolveName(f.trim(), indexOnly));
      if (fixed === undefined) return f;
      if (fixed !== f) corrections.push({ from: f, to: fixed });
      return fixed;
    });
    if (corrections.length > 0) {
      ctx.log.notice('Field names auto-corrected', { corrections });
    }
    return normalized;
  }

  /**
   * Apply the same unambiguous fixes normalizeFields makes for `fields` to the
   * field name inside `sort`, reusing the one case-fold index: trim the
   * surrounding whitespace, case-fold the name, lowercase an `asc`/`desc`
   * suffix. Each is a shape ClinicalTrials.gov rejects outright — a space after
   * a comma, `enrollmentCount:desc`, `EnrollmentCount:DESC` — so correcting
   * them here spends no round-trip on a pure casing or spacing mistake.
   *
   * A name the record pieces leave unresolved is looked up among the
   * index-only pieces and their alt names the same way (`numlocations:desc` →
   * `NumLocations:desc`); upstream sorts on those. Never among the search areas,
   * which it refuses to sort on.
   *
   * Normalization never rejects. The metadata index knows which pieces exist,
   * and isSortable which types upstream sorts on, but a type list drifts, so an
   * unsortable name (`BriefTitle`) is left for upstream to judge and its
   * rejection is translated in the 400 handler. `@relevance` matches no entry
   * and passes through untouched; rewriteRelevance has already spelled it.
   * Returns the corrections for searchStudies to log beside the relevance ones.
   *
   * @throws the caller's cancellation, or the queue's refusal of a read (endsCall).
   */
  private async normalizeSort(
    sort: string,
    ctx: Context,
  ): Promise<{ corrections: SortCorrection[]; sort: string }> {
    let index: FieldIndex;
    try {
      index = await this.getFieldIndex(ctx);
    } catch (err) {
      if (endsCall(err, ctx)) throw err;
      // Same fail-open as normalizeFields — the request still reaches upstream.
      return { corrections: [], sort };
    }
    /** The record tier: a piece as written, else the piece its case fold names. */
    const record = (name: string) =>
      index.byPiece.has(name) ? name : index.caseFold.get(name.toLowerCase());
    const items = parseSortItems(sort);
    const missed = items.some(({ name }) => name !== '' && !name.startsWith('@') && !record(name));
    const extended = missed ? (await this.getExtendedIndex(index, ctx))?.sort : undefined;
    const corrections: SortCorrection[] = [];
    const normalized = items
      .map(({ name, suffix }) => {
        const folded = record(name) ?? (extended && resolveName(name, extended)) ?? name;
        const original = `${name}${suffix}`;
        const item = `${folded}${sortDirection(suffix)}`;
        if (item !== original) corrections.push({ from: original, to: item });
        return item;
      })
      .join(',');
    return { corrections, sort: normalized };
  }

  /**
   * The sort items upstream refused, each with its nearest pieces that sort —
   * record pieces and index-only pieces alike filtered by isSortable, so
   * following a suggestion never draws `Unsupported sort field type` in turn,
   * led by any index-only piece the name is a near miss of. `unknown` blames
   * the items absent from the record pieces and the index-only names;
   * `unsortable` the items the index knows and marks unsortable
   * (`StartDateStruct`). The second tier is read only when an item misses the
   * record tier, and once per call, so it is already loaded by the sort fold.
   * Fails open to none: this runs on an error path where the index may be
   * unavailable or disabled, and no suggestion is better than a metadata fetch
   * that throws over the real error.
   *
   * @throws the caller's cancellation.
   */
  private async suggestSortFields(
    sort: string,
    rejected: 'unknown' | 'unsortable',
    ctx: Context,
  ): Promise<Array<{ name: string; near: string[] }>> {
    if (!this.validateFieldsLocally) return [];
    const index = await forSuggestion(this.getFieldIndex(ctx), ctx);
    if (!index) return [];
    const names = parseSortItems(sort)
      .map(({ name }) => name)
      .filter((name) => name.length > 0 && !name.startsWith('@'));
    const extended = names.some((name) => !index.byPiece.has(name))
      ? await forSuggestion(this.getExtendedIndex(index, ctx), ctx)
      : undefined;
    const indexOnly = extended?.extras.filter((e) => e.kind === 'index-only') ?? [];
    const blamed = names.filter((name) => {
      if (rejected === 'unknown') {
        return !index.byPiece.has(name) && !extended?.sort.names.has(name);
      }
      const type =
        index.byPiece.get(name)?.type ?? indexOnly.find((e) => e.names.includes(name))?.type;
      return type !== undefined && !isSortable(type);
    });
    if (blamed.length === 0) return [];
    const entries = index.entries.filter((e) => isSortable(e.type));
    const extras = indexOnly.filter((e) => isSortable(e.type));
    return blamed
      .map((name) => ({ name, near: nearestPieces(name, entries, 3, extras) }))
      .filter(({ near }) => near.length > 0);
  }

  /**
   * The `field_invalid` for an AREA[] or RANGE[] term upstream refused (see
   * parseAreaRejection).
   *
   * A name upstream does not know, or refuses as a group, keeps the declared
   * hint and gets up to three AREA[]-searchable pieces nearest it, led by any
   * index-only piece or search area it is a near miss of when the record tier
   * misses it — drawn from the AREA index, so no suggestion is a `STRUCT` piece
   * upstream would refuse in turn. A listed search area upstream does not know
   * was named inside `SEARCH[Location](…)`, the one place it is unknown, and is
   * told so with no did-you-mean. Every other kind is a valid field or term in
   * the wrong place, which the declared hint (look the name up) misdirects, so
   * each carries a hint of its own. The lookups read the index the caller's
   * AREA[] text already loaded and fail open: this runs on an error path, where
   * a metadata failure must not replace the real error. A misplaced operator's
   * refusal repeats no expression, so `params`, the request's, are what its
   * wording reads.
   *
   * @throws the caller's cancellation.
   */
  private async describeRejectedTerm(
    rejection: AreaRejection,
    text: string,
    params: Readonly<Record<string, string>>,
    ctx: Context,
  ): Promise<McpError> {
    const upstream = text.trim();
    switch (rejection.kind) {
      case 'location-scope':
        return outsideLocationScope(rejection.name, upstream);
      case 'location-operator':
        return operatorInLocationScope(
          closed(upstream),
          Object.values(params).some((value) => rangeInLocationScope(value)),
        );
      case 'range-type':
        return rangeTypeUnsupported(
          rejection.path,
          await this.entryAtPath(rejection.path, ctx),
          upstream,
        );
      case 'range-fields':
        return rangeOnSeveralFields(upstream);
      case 'distance-type':
        return distanceTypeUnsupported(
          rejection.path,
          await this.entryAtPath(rejection.path, ctx),
          upstream,
        );
      case 'unknown':
      case 'unsearchable': {
        const { name } = rejection;
        const area = await forSuggestion(this.getAreaIndex(ctx), ctx);
        const extended =
          area?.extended && missesRecordTier(name, area)
            ? await forSuggestion(area.extended(), ctx)
            : undefined;
        const searchArea = extended?.extras.some(
          (e) => e.kind === 'search-area' && e.names.includes(name),
        );
        if (rejection.kind === 'unknown' && searchArea) {
          return searchAreaInLocationScope(name, upstream);
        }
        const near = area ? nearestPieces(name, area.entries, 3, extended?.extras) : [];
        return validationError(describeAreaRejection(rejection, upstream, near), {
          reason: 'field_invalid',
          invalid: [name],
          ...(near.length > 0 ? { suggestions: Object.fromEntries([[name, near]]) } : {}),
        });
      }
    }
  }

  /**
   * Reduce an upstream `sort` rejection to one actionable sentence. The 2-item
   * cap, an unsortable field type, and an unrecognized field name are three
   * different things for a caller to fix, so each is told apart by its own
   * upstream phrase rather than collapsed into one message.
   */
  private async describeSortRejection(sort: string, text: string, ctx: Context): Promise<string> {
    const lead = `Invalid value for \`sort\`: '${sort}'.`;

    const cap = text.match(/must contain no more than (\d+) items/i)?.[1];
    if (cap) {
      return `${lead} It names ${sort.split(',').length} fields; ClinicalTrials.gov accepts at most ${cap}. ${SORT_SHAPE}`;
    }

    const blame = async (rejected: 'unknown' | 'unsortable') =>
      (await this.suggestSortFields(sort, rejected, ctx))
        .map(({ name, near }) => ` ${didYouMean(name, near)}`)
        .join('');

    // The field exists but its data type is not sortable — say what to sort on
    // instead, and which sortable pieces sit nearest the one sent.
    const unsortableType = text.match(/Unsupported sort field type:\s*(\S+)/i)?.[1];
    if (unsortableType) {
      return `${lead} ClinicalTrials.gov does not sort on ${unsortableType} fields.${await blame('unsortable')} ${SORTABLE_GUIDANCE} ${SORT_SHAPE}`;
    }

    return `${lead} ClinicalTrials.gov does not recognize the sort field name.${await blame('unknown')} ${SORTABLE_GUIDANCE} ${SORT_SHAPE} Call clinicaltrials_get_field_definitions to look up sortable PascalCase field names.`;
  }

  /**
   * Reject invalid field names locally with did-you-mean suggestions, and
   * return what the call was checked against — undefined when the index cannot
   * be loaded, which lets the request through unchecked. A dotted name no
   * metadata path matches is ranked on its last segment
   * (`protocolSection.designModule.phase` → `Phase`): ranked whole, its
   * enclosing module and section outrank the leaf.
   *
   * `projection` is a search's `fields`, which takes every record piece, groups
   * included, and no index-only piece (upstream answers one with an empty
   * module). `statistics` is clinicaltrials_get_field_values, which upstream
   * answers for leaf pieces only (`Unsupported field type`): a requested group
   * is refused with its direct leaf pieces as its suggestions — or, when it
   * holds only groups, with its clinicaltrials_get_field_definitions drill
   * path — and no did-you-mean there names a group. It also counts record alt
   * names and the index-only pieces, so a name the record tier misses is
   * refused only once the index-only tier misses it too, and its suggestions
   * lead with any index-only piece it is a near miss of (`NumLocation` →
   * `NumLocations`). When that tier cannot be read, the names it would have
   * checked go upstream unchecked, whose 404 for an unknown one is translated
   * in getFieldValues.
   *
   * @throws the caller's cancellation, or the queue's refusal of a read
   * (endsCall), neither logged as unavailable metadata.
   */
  private async validateFields(
    fields: string[],
    ctx: Context,
    use: 'projection' | 'statistics',
  ): Promise<StatisticsModel | undefined> {
    let index: FieldIndex;
    try {
      index = await this.getFieldIndex(ctx);
    } catch (err) {
      if (endsCall(err, ctx)) throw err;
      // Fail open — if the metadata index can't be built, fall through to the
      // upstream API and let its error handling surface any problem. Worst case,
      // the agent gets the same error it would have without pre-validation.
      ctx.log.warning('Field validation skipped — metadata unavailable', {
        error: err instanceof Error ? err.message : String(err),
      });
      return undefined;
    }
    const statistics = use === 'statistics';
    const missed = fields.filter(
      (f) => !index.byPiece.has(f) && !(statistics && index.area.names.has(f)),
    );
    const indexOnly =
      statistics && missed.length > 0 ? await this.getStatisticsIndex(index, ctx) : undefined;
    const unknown = statistics
      ? indexOnly
        ? missed.filter((f) => !indexOnly.fold.names.has(f))
        : []
      : missed;
    const groups = statistics
      ? fields.flatMap((f) => {
          const entry = index.byPiece.get(f);
          return entry && isStruct(entry) ? [entry] : [];
        })
      : [];
    if (unknown.length === 0 && groups.length === 0) {
      return indexOnly ? { index, indexOnly } : { index };
    }

    const pool = statistics ? index.area.entries : index.entries;
    const near = unknown.map(
      (f) => [f, nearestPieces(lastSegment(f), pool, 3, indexOnly?.extras)] as const,
    );
    const leaves = groups.map(
      (group) => [group, leavesOf(group, index).map((leaf) => leaf.piece)] as const,
    );

    const parts: string[] = [];
    if (unknown.length > 0) {
      parts.push(
        unknown.length === 1
          ? `Invalid field name: '${unknown[0]}'.`
          : `Invalid field names: ${quoted(unknown)}.`,
      );
      for (const [f, pieces] of near) {
        if (pieces.length > 0) parts.push(didYouMean(f, pieces));
      }
    }
    for (const [group, pieces] of leaves) {
      parts.push(
        pieces.length > 0
          ? `'${group.piece}' is a group of fields; ClinicalTrials.gov counts values in its leaf pieces only: ${quoted(pieces)}.`
          : holdsOnlyGroups(group),
      );
    }
    const refused = new Set([...unknown, ...groups.map((g) => g.piece)]);
    const suggestions = Object.fromEntries(
      [...near, ...leaves.map(([group, pieces]) => [group.piece, pieces] as const)].filter(
        ([, pieces]) => pieces.length > 0,
      ),
    );

    throw validationError(parts.join(' '), {
      reason: 'field_invalid',
      invalid: fields.filter((f) => refused.has(f)),
      ...(Object.keys(suggestions).length > 0 ? { suggestions } : {}),
    });
  }

  private buildSearchQuery(params: SearchParams): Record<string, string> {
    const q: Record<string, string> = {};
    if (params.queryTerm) q['query.term'] = params.queryTerm;
    if (params.queryCond) q['query.cond'] = params.queryCond;
    if (params.queryIntr) q['query.intr'] = params.queryIntr;
    if (params.queryLocn) q['query.locn'] = params.queryLocn;
    if (params.querySpons) q['query.spons'] = params.querySpons;
    if (params.queryTitles) q['query.titles'] = params.queryTitles;
    if (params.queryOutc) q['query.outc'] = params.queryOutc;
    if (params.filterOverallStatus?.length)
      q['filter.overallStatus'] = params.filterOverallStatus.join('|');
    if (params.filterGeo) q['filter.geo'] = params.filterGeo;
    if (params.filterIds?.length) q['filter.ids'] = params.filterIds.join('|');
    const advancedParts: string[] = [];
    if (params.filterAdvanced) advancedParts.push(params.filterAdvanced);
    if (!params.includeUnknownEnrollment) advancedParts.push(ENROLLMENT_SENTINEL_FILTER);
    if (advancedParts.length > 0) {
      q['filter.advanced'] =
        advancedParts.length === 1
          ? advancedParts.join('')
          : advancedParts.map((p) => `(${p})`).join(' AND ');
    }
    if (params.fields?.length) q.fields = params.fields.join('|');
    if (params.sort) q.sort = params.sort;
    if (params.countTotal !== undefined) q.countTotal = String(params.countTotal);
    if (params.pageSize !== undefined) q.pageSize = String(params.pageSize);
    if (params.pageToken) q.pageToken = params.pageToken;
    return q;
  }

  /** Measure the encoded search request, including the API base path and format. */
  private searchTargetBytes(params: SearchParams): number {
    return requestTargetBytes(this.buildUrl('/studies', this.buildSearchQuery(params)));
  }

  /**
   * How many leading IDs one request carries beside the other parameters, with
   * PAGING_RESERVE_BYTES kept free; 0 when not even the first does. The paging
   * parameters stay out of the measurement, because upstream accepts a pageToken
   * replayed against a different ID set without complaint: a fit that moved with
   * the token would skip or repeat studies silently.
   */
  private idsWithRoom(ids: string[], params: SearchParams): number {
    const budget = UPSTREAM_MAX_REQUEST_TARGET_BYTES - PAGING_RESERVE_BYTES;
    let bytes = this.searchTargetBytes({
      ...params,
      countTotal: undefined,
      filterIds: ids.slice(0, 1),
      pageSize: undefined,
      pageToken: undefined,
    });
    let count = 0;
    for (const id of ids) {
      if (count > 0) bytes += queryEncodedBytes(`|${id}`);
      if (bytes > budget) break;
      count++;
    }
    return count;
  }

  /**
   * Split an ID list into the leading run one request carries and the rest, and
   * settle, for every page of the walk alike, what the server adds to `fields`
   * beside it.
   *
   * Use the original names after the relevance rewrite (`relevance` → `@relevance`,
   * the only correction that lengthens a request). Normalizing fields and sort
   * can shorten names, so fitting on those would change the ID slice if the
   * metadata index were unavailable on the next page. The ID leaves
   * `identifyStudies` adds are counted, and so is a `fields` list the request can
   * go without; fitSiteGeoPoint adds coordinates only if they fit after
   * normalization. The list never leaves the request empty — that would widen an
   * ID lookup to the whole registry.
   *
   * When not even one ID fits beside those, they are what goes: the whole
   * `fields` list under `fullRecordPageSize`, else the ID leaves (`no_room`). When
   * the caller's own parameters leave no room for one ID beside the reserve, the
   * first ID still goes out alone as long as this page's normalized request fits:
   * a dotted path can shrink enough to enable replay (#221). The fit is then one
   * ID on every page, and a page whose token runs it past the limit fails.
   *
   * @throws request_too_long when the request carrying only the first ID is
   * still past the limit.
   */
  private fitFilterIds(
    ids: string[],
    asGiven: SearchStudiesParams,
    normalized: SearchStudiesParams,
  ): {
    deferred: string[];
    idLeaves?: readonly IdLeaf[] | 'no_room';
    params: SearchStudiesParams;
  } {
    const identify = asGiven.identifyStudies === true;
    const leaves = identify ? missingIdLeaves(asGiven.fields) : [];
    const fullCap = asGiven.fields && asGiven.fullRecordPageSize;
    const split = (
      params: SearchStudiesParams,
      count: number,
      idLeaves: readonly IdLeaf[] | 'no_room',
    ) => ({
      params: { ...params, filterIds: ids.slice(0, count) },
      deferred: ids.slice(count),
      ...(identify ? { idLeaves } : {}),
    });

    const count = this.idsWithRoom(ids, withIdLeaves(asGiven, leaves));
    if (count > 0) return split(withIdLeaves(normalized, leaves), count, leaves);

    const without = (params: SearchStudiesParams) =>
      fullCap === undefined ? params : forFullRecords(params, fullCap);
    const bare = without(normalized);
    const idLeaves = leaves.length > 0 && fullCap === undefined ? 'no_room' : [];
    const bareCount = this.idsWithRoom(ids, without(asGiven));
    if (bareCount > 0) return split(bare, bareCount, idLeaves);

    const requestBytes = this.searchTargetBytes({ ...bare, filterIds: ids.slice(0, 1) });
    if (requestBytes <= UPSTREAM_MAX_REQUEST_TARGET_BYTES) return split(bare, 1, idLeaves);
    throw validationError(
      `${ids.length === 1 ? 'The NCT ID does not fit' : `None of the ${ids.length} NCT IDs fits`} in one ClinicalTrials.gov request beside the other search parameters: with a single ID the request needs ${requestBytes} bytes, and the registry accepts at most ${UPSTREAM_MAX_REQUEST_TARGET_BYTES}.`,
      {
        reason: 'request_too_long',
        requestBytes,
        maxRequestBytes: UPSTREAM_MAX_REQUEST_TARGET_BYTES,
        recovery: {
          hint: 'Shorten query, the other free-text queries, or advancedFilter, or request fewer fields — together they leave no room in the request for an NCT ID.',
        },
      },
    );
  }

  /**
   * The request one page sends for criteria already normalized and ID-fitted,
   * measured with its own paging parameters: without the `fields` list
   * `fullRecordPageSize` lets go when the request has no room for it, and with
   * the site coordinates fitSiteGeoPoint adds when it has. The IDs never move.
   */
  private fitPage(
    params: SearchStudiesParams,
    index: FieldIndex | undefined,
  ): Pick<SearchStudiesResult, 'siteGeoPoint'> & { params: SearchStudiesParams } {
    const { fields, fullRecordPageSize } = params;
    return fields && fullRecordPageSize !== undefined && !this.searchFits(params)
      ? { params: forFullRecords(params, fullRecordPageSize) }
      : this.fitSiteGeoPoint(params, index);
  }

  /**
   * Under `addSiteGeoPoint`, append LocationGeoPoint to a `fields` list that
   * reaches the study sites without their coordinates, when the request
   * carrying it fits.
   *
   * Judged on the names as normalized, by their paths in the field index: the
   * list reaches the sites when a name sits under the sites group (LocationCity,
   * or the LocationContact group and the leaves under it), and carries the
   * coordinates already when a name is LocationGeoPoint or a group above it
   * (Location, ContactsLocationsModule, ProtocolSection), which is left as it
   * is. Measured on the request as it will be sent, after the ID fit and every
   * correction, its paging parameters included: the IDs a walk defers never
   * move with the leaf, and a page whose token leaves no room goes out without
   * it. Without the index nothing can be judged, and nothing is added.
   */
  private fitSiteGeoPoint(
    params: SearchStudiesParams,
    index: FieldIndex | undefined,
  ): Pick<SearchStudiesResult, 'siteGeoPoint'> & { params: SearchStudiesParams } {
    if (!params.addSiteGeoPoint || !params.fields || !index) return { params };
    const geoPath = index.byPiece.get('LocationGeoPoint')?.path;
    if (geoPath === undefined) return { params };
    const sitesPath = geoPath.slice(0, geoPath.lastIndexOf('.'));
    const paths = params.fields.flatMap((name) => index.byPiece.get(name)?.path ?? []);
    const reachesSites = paths.some((path) => path.startsWith(`${sitesPath}.`));
    const carriesGeo = paths.some((path) => geoPath === path || geoPath.startsWith(`${path}.`));
    if (!reachesSites || carriesGeo) return { params };
    const withGeo = { ...params, fields: [...params.fields, 'LocationGeoPoint'] };
    return this.searchFits(withGeo)
      ? { params: withGeo, siteGeoPoint: 'added' }
      : { params, siteGeoPoint: 'no_room' };
  }

  /** The request URL for a path and its query params; a blank value is left out. */
  private buildUrl(path: string, params: Record<string, string>, jsonFormat = true): URL {
    const url = new URL(`${this.baseUrl}${path}`);
    if (jsonFormat) url.searchParams.set('format', 'json');
    for (const [k, v] of Object.entries(params)) {
      if (v) url.searchParams.set(k, v);
    }
    return url;
  }

  /**
   * GET `path` and parse its JSON, retrying transient failures and translating
   * upstream rejections into typed errors. `studyId` marks the single-study
   * route, the only one whose 404 means a study is missing; `envelope`
   * overrides the route's own (see Envelope); `maxRetries` and `timeoutMs`
   * override the service's own for a read that must stay short; `place` is given
   * by a read that runs on a context of its own (shareRead): the call whose
   * budget bounds its wait for a slot, and what other calls find it by.
   *
   * Each attempt waits its turn in the pacer and stops at `timeoutMs`; the
   * whole request — attempts, backoffs, and waits — stops when the call's
   * budget does, and a call with none left sends nothing. A 408, a 429, a 500,
   * 502, 503, or 504, a 200 body that does not parse or fails the route's
   * envelope, a dropped or timed-out connection, and an attempt's own timeout
   * are retried, and the last attempt that ran to an outcome decides the error
   * the request ends with (exhausted): a budget that runs out after a 429
   * reports the rate limit, any other expiry `retry_deadline_exceeded`. The
   * caller's cancellation outranks both. A status the ladder below does not
   * translate is sent once (untranslatedStatus).
   *
   * An attempt whose slot cannot open with ANSWER_RESERVE_MS of that budget
   * left is refused when it asks, and ends the request there: for the queue or
   * the call's spent budget when no attempt ran (refusal), otherwise for the
   * reason of the last one that did (retryUnqueued). An open slot is always taken.
   */
  private async fetchJson<T>(
    path: string,
    params: Record<string, string>,
    ctx: Context,
    {
      envelope,
      jsonFormat = true,
      maxRetries = this.maxRetries,
      place = { call: ctx, path },
      studyId,
      timeoutMs = this.timeoutMs,
    }: {
      envelope?: Envelope;
      jsonFormat?: boolean;
      maxRetries?: number;
      place?: Place;
      studyId?: string;
      timeoutMs?: number;
    } = {},
  ): Promise<T> {
    const expected: Envelope =
      envelope ?? (studyId !== undefined ? 'study' : path === '/studies' ? 'search' : 'list');
    const url = this.buildUrl(path, params, jsonFormat);
    if (ctx.signal.aborted) throw requestCancelled('Request cancelled by caller', { path });
    const deadlineMs = remainingMs(ctx);
    if (deadlineMs === 0) throw deadlineExceeded(path);

    /** The last attempt that ran to an outcome; one the deadline cut off, or the queue refused, leaves it. */
    let last: FailedAttempt | undefined;

    /**
     * One request, already holding its pacer slot. `signal` aborts for the
     * caller or the call's budget, which the retry ladder tells apart; the
     * attempt's own timeout is the only abort it reports as its outcome.
     */
    const attempt = async (signal: AbortSignal): Promise<AttemptOutcome<T>> => {
      const attemptTimeout = new AbortController();
      const timer = setTimeout(
        () => attemptTimeout.abort(new DOMException('The operation timed out.', 'TimeoutError')),
        timeoutMs,
      );
      const retry = (failure: RetryableFailure): AttemptOutcome<T> => ({
        ok: false,
        failure,
        spent: exhausted(path, failure, maxRetries),
      });
      try {
        const res = await fetch(url, {
          signal: AbortSignal.any([signal, attemptTimeout.signal]),
          headers: { Accept: 'application/json' },
        });

        if (res.ok) {
          // Parsed whatever the content type says, and checked before any
          // consumer reads it: the parser's own error quotes the body.
          const text = await res.text();
          let body: unknown;
          try {
            body = JSON.parse(text);
          } catch {
            return retry({
              kind: 'body',
              what: isMarkup(text) ? BODY_FAULTS.html : BODY_FAULTS.notJson,
            });
          }
          return envelopeHolds(expected, body)
            ? { ok: true, value: body as T }
            : retry({ kind: 'body', what: BODY_FAULTS.shape });
        }

        if (res.status === 404) {
          const text = (await res.text()).trim();
          // A front-end page, not the API's plain-text 404: the route was
          // refused, not the study or field the caller named.
          if (isMarkup(text)) throw await untranslatedStatus(res, path);
          if (studyId !== undefined) {
            throw notFound(`Study ${studyId} not found`, { reason: 'study_not_found' });
          }
          // Every other endpoint (/stats/field/values, /studies/metadata,
          // /studies/search-areas) — surface the upstream body so callers can
          // extract specific offenders instead of getting a generic "not found"
          // that loses which input was bad, or blames a study no one named.
          throw notFound(text || `Not found: ${path}`);
        }
        if (res.status === 400) {
          const text = await res.text();
          // Upstream enum errors reference internal API param names (e.g. `overallStatus`)
          // rather than the tool's input param names (e.g. `statusFilter`). Translate so
          // error messages name the param the caller actually used.
          if (text.includes('Invalid value in parameter')) {
            // Maps upstream filter.* param name → { toolParam, pieceName for clinicaltrials_get_field_values }
            // Note: `phase` is intentionally absent — phaseFilter routes through filter.advanced
            // (AREA[Phase]value) so the API never emits "Invalid value in parameter `phase`".
            // A Map, since the name comes from the body and `constructor` would
            // otherwise read an object literal's prototype.
            const upstreamParamInfo = new Map([
              ['overallStatus', { toolParam: 'statusFilter', pieceName: 'OverallStatus' }],
            ]);
            const match = text.match(/Invalid value in parameter\s+`([^`]+)`:\s*`([^`]+)`/i);
            const upstreamParam = match?.[1];
            const badValue = match?.[2];
            const info = upstreamParam ? upstreamParamInfo.get(upstreamParam) : undefined;
            const paramRef = info ? `\`${info.toolParam}\`` : 'the filter parameter';
            const pieceName = info?.pieceName ?? 'OverallStatus';
            const valueRef = badValue ? ` '${badValue}' is not a valid value.` : '';
            // The argument the caller sends next, a code span in content[] rather than `fields=\["…"\]`.
            const valuesCall = `fields=["${pieceName}"]`;
            throw validationError(
              `Invalid value for ${paramRef}.${valueRef} Call clinicaltrials_get_field_values with ${valuesCall} to discover valid enum values.`,
              {
                reason: 'enum_invalid',
                recovery: {
                  hint: `Call clinicaltrials_get_field_values with ${valuesCall} to see valid values.`,
                },
                ...(info ? { param: info.toolParam } : {}),
                ...(badValue ? { value: badValue } : {}),
              },
              { literals: [valuesCall] },
            );
          }
          if (text.includes('contains invalid field name')) {
            const match = text.match(/invalid field name: ['"]([^'"]+)['"]/);
            const offender = match
              ? ` '${match[1]}' is likely a module name — use one of its piece names instead (e.g., DesignPrimaryPurpose, DesignInterventionModel, LeadSponsorName).`
              : ' Use PascalCase piece names (e.g., DesignPrimaryPurpose, DesignInterventionModel, LeadSponsorName), not module names.';
            throw validationError(
              `${text.trim()}${offender} Call clinicaltrials_get_field_definitions to browse valid piece names.`,
              { reason: 'field_invalid' },
            );
          }
          // A rejected cursor arrives as `Incorrect pageToken format` for a token
          // the registry never issued (invented, truncated, edited), as `The data
          // have probably changed while you were paginating…` for one issued
          // before a data refresh — and for a fresh token with a character
          // altered, so that message names both causes — or as two words alone
          // for one sent under another sort (pageTokenUnusable). Gated on a sent
          // token so the reason never attaches to a request that had none.
          if (params.pageToken) {
            if (/incorrect pageToken format/i.test(text)) {
              throw validationError(
                'ClinicalTrials.gov rejected pageToken as malformed: it is not a token the registry issued (an invented, truncated, or edited value fails this way).',
                { reason: 'page_token_invalid' },
              );
            }
            if (text.includes('changed while you were paginating')) {
              throw validationError(
                'ClinicalTrials.gov cannot resume pagination from this pageToken: it was issued before a data refresh, or it was altered after it was issued.',
                { reason: 'page_token_invalid' },
              );
            }
            const body = text.trim();
            if (body === SEARCH_ERROR || body === TOKEN_ERROR) throw pageTokenUnusable(body);
          }
          if (text.includes('incorrect format')) {
            if (studyId !== undefined) {
              throw notFound(
                `Study ${studyId} not found. Verify the NCT ID exists on ClinicalTrials.gov.`,
                { reason: 'study_not_found' },
              );
            }
            // Upstream names the offending parameter in backticks — `Parameter
            // \`filter.geo\` has incorrect format`, `Item 1 in parameter \`sort\`
            // has incorrect format`. Read the name from the body instead of
            // inferring it from which params were sent: a request carrying both a
            // sort and a geoFilter is answered naming only the malformed one, so
            // presence alone blames whichever check runs first. Falls back to
            // presence when the body names nothing.
            const namedParam = text.match(/parameter\s+`([^`]+)`/i)?.[1];
            const blamed = (param: 'filter.geo' | 'sort' | 'filter.ids') =>
              namedParam === undefined ? params[param] !== undefined : namedParam === param;

            // geoFilter is a hand-built string with a non-obvious shape, so it is
            // the parameter a model most often gets wrong — name the shape rather
            // than echoing the upstream body.
            const geo = params['filter.geo'];
            if (geo && blamed('filter.geo')) {
              throw validationError(geoFilterShapeMessage(geo), { reason: 'geo_invalid' });
            }
            if (params.sort && blamed('sort')) {
              throw validationError(`Invalid value for \`sort\`: '${params.sort}'. ${SORT_SHAPE}`, {
                reason: 'sort_invalid',
                value: params.sort,
              });
            }
            // filter.ids rejection — the API refuses an ID that matches the
            // NCT pattern as malformed (NCT00000000), while a well-formed ID
            // with no study is answered 200 with the record absent. The body
            // numbers the list from 1 by position as sent, repeats counted,
            // and names only the first refused item, so that ID alone is
            // named, in `invalid`, in the words the single-study route gives
            // the same ID: the results tool records it as that ID's fetch
            // error and re-sends the rest. A body that names no item, or one
            // past the end of the list, names every ID sent.
            const ids = params['filter.ids'];
            if (ids && blamed('filter.ids')) {
              const sent = ids.split('|');
              const item = text.match(/^\s*Item (\d+) in parameter `filter\.ids`/i)?.[1];
              const refused = item === undefined ? undefined : sent[Number(item) - 1];
              if (refused !== undefined) {
                throw notFound(
                  `Study ${refused} not found. Verify the NCT ID exists on ClinicalTrials.gov.`,
                  { reason: 'ids_not_found', invalid: [refused] },
                );
              }
              throw notFound(
                `Study ID(s) not found or rejected by API: ${sent.join(', ')}. Verify the NCT IDs exist on ClinicalTrials.gov.`,
                { reason: 'ids_not_found' },
              );
            }
            throw validationError(`Invalid request format. API response: ${text}`);
          }
          // The other three sort rejections. The backtick extraction above runs
          // only inside the `incorrect format` branch, so a body that never
          // reaches it is recognized by its own phrase instead — including the
          // 2-item cap, which does name `sort` in backticks but through a phrase
          // that branch never sees. Gated on a sort having been sent:
          // ClinicalTrials.gov emits these strings for no other parameter.
          if (
            params.sort &&
            (text.includes('Unknown sort field') ||
              text.includes('Unsupported sort field type') ||
              /parameter\s+`sort`\s+must contain no more than/i.test(text))
          ) {
            throw validationError(await this.describeSortRejection(params.sort, text, ctx), {
              reason: 'sort_invalid',
              value: params.sort,
            });
          }
          // Essie parser errors share the `Error parsing query in <where>: …` prefix,
          // where <where> names the parameter (`advanced filter`, `Conditions or
          // disease`, `Other terms`) and is the only part that varies with it.
          // Every refusal starts right after that label (refusalSentence), and
          // each reading below counts only there: two bodies carry caller text
          // further on. Several shapes show up:
          //   0. A body naming no cause that only repeats a parameter's value as
          //      sent, `Error parsing query: <expression>` (repeatedExpression),
          //      read first and against `params`: a RANGE[] term inside
          //      SEARCH[Location](…) at times, ending as the Java sentence in 1
          //      does (noCauseNamed).
          //   1. A refusal of the field an AREA[] or RANGE[] term names, or of the
          //      term where it stands, read by parseAreaRejection: `Unknown area
          //      name: \`X\``; `This type of query is not allowed for X` (a STRUCT
          //      piece); `\`X\` is outside Location scope` (a study-level field
          //      inside SEARCH[Location](…)); the Java exception `Cannot invoke
          //      "…Piece.getDataType()" …` (a DISTANCE[] or RANGE[] term inside
          //      that wrapper); `RANGE is not supported for <type> field <path>`
          //      and `… for multiple (N) fields`; `DISTANCE is not supported for
          //      <type> field <path>`. Each is a field mistake, not a syntax error.
          //   2. `Allowed values for enum field \`<path>\` are \`V1\`, \`V2\`, …` — invalid enum
          //      value in a caller's AREA[] expression (advancedFilter or a query parameter;
          //      phaseFilter entries are validated in the tool handlers before any request)
          //   3. A DISTANCE[] operand upstream cannot read (`Latitude must be a
          //      number`, `Invalid radius in DISTANCE operator`, and the rest of
          //      isDistanceOperandRejection's sentences), restated as its shape.
          //   4. An age written without a unit or with an unrecognized unit
          //      (`No enum constant …TimeParts.Unit.<X>`, parseAgeUnitRejection),
          //      and an unreadable date value (`Unknown date format for field
          //      \`<path>\``, parseUnknownDateFormat), each translated with its
          //      own hint and literals.
          //   5. ANTLR syntax errors from a stray bracket, unbalanced parens, or an
          //      unterminated quote in a free-text field — several distinct shapes,
          //      each read by describeQueryParseError (the catch-all below), which
          //      keeps any other upstream sentence (`Search scope must be …`).
          // Only the search route parses a query. Read elsewhere, the shape would
          // send a second-tier read's own failure back into the suggestion path
          // that awaits it.
          if (path === '/studies' && text.startsWith('Error parsing query in')) {
            const repeated = repeatedExpression(text, params);
            if (repeated !== undefined) throw noCauseNamed(text, repeated);
            const rejected = parseAreaRejection(text);
            if (rejected) throw await this.describeRejectedTerm(rejected, text, params, ctx);
            const enumRejection = parseEnumRejection(text);
            if (enumRejection) {
              const { path: fieldPath, values: rawValues } = enumRejection;
              // Extract backtick-quoted values: `NA`, `EARLY_PHASE1`, …
              const validValues = [...rawValues.matchAll(/`([^`]+)`/g)].flatMap((m) => m[1] ?? []);
              const piece = (await this.entryAtPath(fieldPath, ctx))?.piece;
              const area = piece && `AREA[${piece}]`;
              const valuesStr = validValues.length > 0 ? validValues.join(', ') : rawValues.trim();
              throw validationError(
                area
                  ? `Invalid value in an ${area} expression. Valid values: ${valuesStr}.`
                  : `Invalid value in an AREA[] expression for enum field \`${fieldPath}\`. Valid values: ${valuesStr}.`,
                {
                  reason: 'enum_invalid',
                  recovery: {
                    hint: area
                      ? `Use one of the valid values inside ${area}: ${valuesStr}.`
                      : `Use one of the valid values: ${valuesStr}.`,
                  },
                  validValues,
                },
                // The values to send back, and the expression they go in.
                { literals: area ? [area, ...validValues] : validValues },
              );
            }
            if (isDistanceOperandRejection(text)) throw distanceOperandUnreadable(text.trim());
            const ageUnit = parseAgeUnitRejection(text);
            if (ageUnit !== undefined) throw ageUnitUnreadable(text, ageUnit);
            const dateFieldPath = parseUnknownDateFormat(text);
            if (dateFieldPath !== undefined) {
              throw unknownDateFormat(
                text,
                dateFieldPath,
                await this.entryAtPath(dateFieldPath, ctx),
              );
            }
            // ANTLR catch-all — see describeQueryParseError for why each shape
            // needs its own reading of the quoted token.
            throw validationError(
              describeQueryParseError(text),
              { reason: 'query_parse_error' },
              { literals: PARSE_ERROR_LITERALS },
            );
          }
          if (path === '/studies' && text.trim() === SEARCH_ERROR && carriesQueryText(params)) {
            throw queryUnreadable();
          }
          throw validationError(text || `Bad request: ${path}`);
        }

        // A request target past the upstream limit. Final, not retried — the
        // same URL fails the same way — and the nginx error page that comes
        // with it says nothing a caller can act on, so only the sizes go back.
        if (res.status === 414) {
          const requestBytes = requestTargetBytes(url);
          throw validationError(
            `ClinicalTrials.gov rejected the request as too long (HTTP 414): its URL path and query string come to ${requestBytes} bytes, and the registry accepts at most ${UPSTREAM_MAX_REQUEST_TARGET_BYTES}.`,
            {
              reason: 'request_too_long',
              requestBytes,
              maxRequestBytes: UPSTREAM_MAX_REQUEST_TARGET_BYTES,
            },
          );
        }

        if (RETRYABLE_STATUS.has(res.status)) return retry({ kind: 'status', status: res.status });

        throw await untranslatedStatus(res, path);
      } catch (err) {
        // An abort on `signal` is the caller's or the budget's, for the ladder
        // to classify; any other failure a retry cannot clear is final.
        if (err instanceof McpError || signal.aborted) throw err;
        if (attemptTimeout.signal.aborted) return retry({ kind: 'timeout', timeoutMs });
        return retry(connectionFailure(err, path, 'API'));
      } finally {
        clearTimeout(timer);
      }
    };

    try {
      return await withRetry(
        async ({ signal }) => {
          const maxWaitMs = this.maxWaitMs(place.call);
          // One the pacer is about to refuse never stands in line: its refusal
          // is read a turn later, and a call joining a read before then would
          // count it.
          if (this.opensInMs(this.line.size) <= maxWaitMs) this.line.add(place);
          const start = (slot: AbortSignal) => {
            this.line.delete(place);
            this.lastStartAt = Date.now();
            return attempt(slot);
          };
          // Reworded here, inside the ladder: past it, the budget's own expiry
          // can have replaced the refusal.
          const outcome = await this.pacer
            .run(start, { signal, maxWaitMs })
            .catch((err: unknown) => {
              this.line.delete(place);
              if (!isPacerShed(err)) throw err;
              if (last) throw retryUnqueued(path, last, err);
              const retryAfter = nothingWaited(err) ? undefined : Number(err.data?.retryAfter);
              throw refusal(place, retryAfter, err);
            });
          if (outcome.ok) return outcome.value;
          last = outcome;
          throw outcome.spent;
        },
        {
          maxRetries,
          baseDelayMs: this.baseBackoffMs,
          maxDelayMs: this.maxBackoffMs,
          deadlineMs,
          signal: ctx.signal,
          context: ctx,
          operation: `ClinicalTrials.gov ${path}`,
          isTransient: (err) => err === last?.spent,
        },
      );
    } catch (err) {
      if (ctx.signal.aborted) {
        throw requestCancelled('Request cancelled by caller', { path }, { cause: err });
      }
      // A refusal can share the reason of the ladder's own expiry, never its cause.
      if (isRefusal(err)) throw err;
      if (isRetryDeadline(err)) {
        // An answer, or a refused place, that arrived as the budget ran out still stands.
        if (err.cause instanceof McpError && err.cause !== last?.spent) throw err.cause;
        if (last?.spent.data?.reason === 'rate_limited') {
          throw rateLimited(
            `Rate limited by ClinicalTrials.gov until this call's ${CALL_BUDGET_MS} ms time budget ran out`,
            last.spent.data,
            { cause: err },
          );
        }
        throw deadlineExceeded(path, err);
      }
      // Retries spent: the last failure as this server words it, not the retry
      // helper's rewrap of it with an attempt count.
      if (last !== undefined && err instanceof Error && err.cause === last.spent) {
        throw last.spent;
      }
      throw err;
    }
  }
}

/* ------------------------------------------------------------------ */
/*  Init / Accessor                                                    */
/* ------------------------------------------------------------------ */

let _service: ClinicalTrialsService | undefined;

/** Initialize the ClinicalTrials service. Call from createApp setup(). */
export function initClinicalTrialsService(): void {
  _service = new ClinicalTrialsService(getServerConfig());
}

/** Get the initialized ClinicalTrials service instance. */
export function getClinicalTrialsService(): ClinicalTrialsService {
  if (!_service)
    throw internalError(
      'ClinicalTrialsService not initialized — call initClinicalTrialsService() in setup()',
    );
  return _service;
}
