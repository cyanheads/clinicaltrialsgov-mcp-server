/**
 * @fileoverview Discover valid field names from the ClinicalTrials.gov data model.
 * Supports keyword search, path-based drill-down, and top-level overview via an explicit mode field.
 * @module mcp-server/tools/definitions/get-field-definitions.tool
 */

import { tool, z } from '@cyanheads/mcp-ts-core';
import { JsonRpcErrorCode } from '@cyanheads/mcp-ts-core/errors';
import {
  countLabel,
  formatRemainingStudyFields,
  inlineText,
  proseText,
  UNCAPPED_FIELDS,
} from '@/mcp-server/tools/utils/format-helpers.js';
import {
  blankValueMessage,
  firstBlankParam,
  omitEmptyStrings,
} from '@/mcp-server/tools/utils/query-helpers.js';
import { RECOVERY_HINTS } from '@/mcp-server/tools/utils/recovery-hints.js';
import { getClinicalTrialsService } from '@/services/clinical-trials/clinical-trials-service.js';
import type { FieldNode } from '@/services/clinical-trials/types.js';

/** The parts of a field that name it, as formatName prints them. */
interface FieldName {
  name: string;
  piece?: string | undefined;
  title?: string | undefined;
}

/** Flattened field result returned by the tool. */
interface FieldDefResult {
  children?: Array<Record<string, unknown>>;
  description?: string;
  indexedOnly?: true;
  isEnum?: boolean;
  name: string;
  path?: string;
  piece?: string;
  sourceType?: string;
  title?: string;
  type?: string;
}

/** Build a result object from a tree node or a search-index entry, omitting undefined optional fields (exactOptionalPropertyTypes). */
function toFieldResult(node: FieldNode, path: string): FieldDefResult {
  const r: FieldDefResult = { name: node.name, path };
  if (node.piece != null) r.piece = node.piece;
  if (node.title != null) r.title = node.title;
  if (node.sourceType != null) r.sourceType = node.sourceType;
  if (node.type != null) r.type = node.type;
  if (node.indexedOnly === true) r.indexedOnly = true;
  if (node.isEnum != null) r.isEnum = node.isEnum;
  if (node.description != null) r.description = node.description;
  return r;
}

/**
 * The overview child keys format() reads. Any other key a child carries renders
 * beneath it, so content[] keeps every key structuredContent does.
 */
const CHILD_KEYS_RENDERED = new Set(['name', 'piece', 'title', 'type', 'isEnum', 'hasChildren']);

/** A field's name, piece, and title on one line: `count [EnrollmentCount] "Enrollment"`. */
function formatName({ name, piece, title }: FieldName): string {
  return `${name}${piece ? ` [${piece}]` : ''}${title ? ` "${inlineText(title)}"` : ''}`;
}

/**
 * A description beneath its field: every line indented, so none reads as the
 * next field, and escaped, since the fields of one answer share a paragraph and
 * a `*` in one description would pair with a `*` in another.
 */
function formatDescription(description: string): string {
  return `  ${proseText(description).replace(/\r\n?|\n/g, '$&  ')}`;
}

/**
 * The three arguments that belong to exactly one mode, paired with the mode that
 * reads each. A mode rejects every entry here it does not own, checked in this
 * order, so a call carrying several is named deterministically.
 *
 * `limit` is absent. It carries a schema default, so Zod resolves it before the
 * handler runs and an explicit `limit: 20` is indistinguishable from an omitted
 * one; gating on it would reject every default call. `overview` and `drill` go
 * on ignoring it silently. `includeIndexedOnly: false` is its documented
 * default, so it is not gated either; a form sends it for an unticked box.
 */
const GATED_ARGS = [
  ['query', 'search'],
  ['path', 'drill'],
  ['includeIndexedOnly', 'drill'],
] as const;

export const getFieldDefinitions = tool('clinicaltrials_get_field_definitions', {
  description:
    'Resolve valid field names from the ClinicalTrials.gov data model — the canonical PascalCase identifiers (OverallStatus, EnrollmentCount, LeadSponsorName) the other tools take. Every record piece works in clinicaltrials_search_studies `fields`; a leaf piece (sourceType other than STRUCT) also works in `AREA[…]` expressions in `advancedFilter` and the query parameters, and as input to clinicaltrials_get_field_values (LocationGeoPoint aside); a leaf of a date or integer type (NormalizedDate, PartialDate, DateTimeMinutes, integer, long, short) also works in `sort`. An index-only piece (drill with includeIndexedOnly, e.g. NumLocations) works wherever a leaf does except `fields`. Select a mode: `"search"` — keyword search over field names, titles, and descriptions, returning ranked matches (pass `query`, e.g. "enrollment", "number of participants", "adverse events"); `"drill"` — drill into a specific section by dot-notation path (pass `path`, e.g. "protocolSection.designModule"); `"overview"` — top-level summary of all sections (no additional args).',
  annotations: {
    readOnlyHint: true,
    idempotentHint: true,
    openWorldHint: true,
  },

  errors: [
    {
      reason: 'blank_value',
      code: JsonRpcErrorCode.ValidationError,
      when: "The selected mode's required argument was supplied with a whitespace-only value. An empty string is read as that argument omitted.",
      recovery: RECOVERY_HINTS.blank_value,
    },
    {
      reason: 'mode_mismatch',
      code: JsonRpcErrorCode.ValidationError,
      when: 'An argument belonging to a different mode was supplied alongside the selected mode.',
      recovery: RECOVERY_HINTS.mode_mismatch,
    },
    {
      reason: 'mode_requires',
      code: JsonRpcErrorCode.ValidationError,
      when: "The selected mode's required argument was omitted or sent as an empty string.",
      recovery: RECOVERY_HINTS.mode_requires,
    },
    {
      reason: 'path_not_found',
      code: JsonRpcErrorCode.NotFound,
      when: 'The path matches no node in the field tree, read as a dot-notation path from a top-level section or, when it is a single name, as a piece name. An index-only piece matches only with includeIndexedOnly.',
      recovery: RECOVERY_HINTS.path_not_found,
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
      when: 'This server’s own request queue had no place within the call’s time budget for the field-metadata read, so it was not sent.',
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
      when: 'The last attempt failed on ClinicalTrials.gov’s side — HTTP 500, 502, or 503, a dropped connection or one the network gave up opening, or a 200 body that is not the JSON the route serves (an HTML page, unparseable text, the wrong shape, or, in search mode, a field tree that holds no fields) — and no other could follow: the retries were spent, or this server’s own request queue had no place for another within the call’s time budget. Also when ClinicalTrials.gov answered with another 5xx, such as 505, or the connection was refused or its host name did not resolve, none of which is retried.',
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
    mode: z
      .enum(['search', 'drill', 'overview'])
      .describe(
        'Operation mode. "search" — keyword search (requires `query`); "drill" — drill into a section by path (requires `path`); "overview" — list all top-level sections (no other args needed).',
      ),
    query: z
      .string()
      .optional()
      .describe(
        'search mode only. What the field holds, in one or more words — e.g., "enrollment", "number of participants", "adverse events" — matched against field names, titles, and descriptions. Returns the matching fields ranked by relevance, with their full paths and data types.',
      ),
    path: z
      .string()
      .optional()
      .describe(
        'drill mode only. Dot-notation path to drill into — e.g., "protocolSection.designModule", "protocolSection.eligibilityModule", "resultsSection" — or one piece name, such as "DesignModule". Case and surrounding whitespace are ignored. Returns the section\'s individual fields; a leaf (e.g., "protocolSection.statusModule.overallStatus" or "OverallStatus") returns that field\'s own definition.',
      ),
    limit: z
      .number()
      .int()
      .min(1)
      .default(20)
      .describe(
        'search mode only. Maximum results to return. Default: 20. A value at or past the match count returns every match.',
      ),
    includeIndexedOnly: z
      .boolean()
      .optional()
      .describe(
        'Drill mode only. Include search-index pieces such as StudyFirstPostYear and NumLocations, marked `indexedOnly: true`. Use them in `AREA[…]` and clinicaltrials_get_field_values, or in `sort` for integer counts. Omit them from clinicaltrials_search_studies `fields`. Search mode never lists them. Defaults to false.',
      ),
  }),

  output: z.object({
    fields: z
      .array(
        z
          .object({
            name: z.string().describe('Field name (camelCase).'),
            piece: z
              .string()
              .optional()
              .describe(
                'PascalCase identifier. Any record piece goes to search `fields`, an index-only piece never; a leaf (sourceType other than STRUCT) also to `AREA[]` and clinicaltrials_get_field_values; a date or integer leaf also to `sort`.',
              ),
            title: z
              .string()
              .optional()
              .describe(
                'The label ClinicalTrials.gov gives the field, such as "Enrollment" for EnrollmentCount. Absent when it gives none.',
              ),
            sourceType: z.string().optional().describe('Data type in the model.'),
            type: z.string().optional().describe('Semantic type.'),
            indexedOnly: z
              .literal(true)
              .optional()
              .describe(
                'Present on index-only pieces in drill mode. These have no record value to retrieve with `fields`.',
              ),
            isEnum: z.boolean().optional().describe('Whether the field is an enum type.'),
            description: z
              .string()
              .optional()
              .describe(
                'What the field holds, as ClinicalTrials.gov describes it. Absent when it gives no description.',
              ),
            path: z.string().optional().describe('Full dot-notation path.'),
            children: z
              .array(z.record(z.string(), z.unknown()))
              .optional()
              .describe(
                'Child fields, each with its title but not its description (overview mode only).',
              ),
          })
          .describe('A single field definition node.'),
      )
      .describe('Field definitions, ordered by relevance when mode is "search".'),
    totalFields: z.number().describe('Total fields returned.'),
    resolvedPath: z
      .string()
      .optional()
      .describe(
        'Full dot-notation path of the node drilled into, in the data model\'s own spelling, when mode is "drill".',
      ),
  }),

  // Agent-facing context — query echo, truncation disclosure, and no-match guidance for search mode.
  enrichment: {
    searchQuery: z
      .string()
      .optional()
      .describe('Echo of the keyword used in search mode. Absent for drill and overview.'),
    totalMatches: z
      .number()
      .optional()
      .describe(
        'Total fields matching the query before the limit cap was applied (search mode only). Compare against `shown` to size a follow-up limit, or to see that a capped result set is barely over the cap rather than hundreds deep.',
      ),
    truncated: z
      .boolean()
      .optional()
      .describe('True when the field list was capped by the limit parameter (search mode only).'),
    shown: z.number().optional().describe('Number of fields returned (search mode only).'),
    cap: z.number().optional().describe('The limit cap applied to this search (search mode only).'),
    notice: z
      .string()
      .optional()
      .describe(
        'Recovery guidance when search mode returns no matches, or a truncation note when results are capped.',
      ),
  },

  async handler(rawInput, ctx) {
    const service = getClinicalTrialsService();
    // An exact '' is a form field left empty, read as omitted by every line below.
    const input = omitEmptyStrings(rawInput);

    // Reject a cross-mode argument instead of dropping it silently. A caller who
    // passed `query` under mode="overview" asked to narrow the result; answering
    // with the full overview reads as if that narrowing had been applied. Only an
    // explicitly supplied value is judged — omission, and the default `false`,
    // keep their meaning.
    for (const [arg, owner] of GATED_ARGS) {
      if (owner === input.mode || !input[arg]) continue;
      throw ctx.fail(
        'mode_mismatch',
        `Parameter '${arg}' does not apply to mode="${input.mode}" and would be ignored.`,
        {
          param: arg,
          mode: input.mode,
          recovery: {
            hint: `mode="${input.mode}" does not read '${arg}'. Remove '${arg}', or re-issue the call with mode="${owner}", which does read it.`,
          },
        },
      );
    }

    // A whitespace-only required value clears the truthy checks below and reaches
    // the field tree as an unmatchable query or path: search answers zero matches
    // with a broaden-your-keyword notice, drill answers `path_not_found`, and both
    // describe the tree rather than naming the malformed input. An omitted value
    // still falls through to that mode's `mode_requires` error.
    const blankParam = firstBlankParam(
      input.mode === 'search'
        ? { query: input.query }
        : input.mode === 'drill'
          ? { path: input.path }
          : {},
    );
    if (blankParam) {
      throw ctx.fail('blank_value', blankValueMessage(blankParam), { param: blankParam });
    }

    switch (input.mode) {
      case 'search': {
        if (!input.query) {
          throw ctx.fail(
            'mode_requires',
            'mode="search" requires `query`. Pass a keyword to search by.',
            { param: 'query', mode: 'search' },
          );
        }
        const { entries: matches, total } = await service.searchFieldDefinitions(
          input.query,
          input.limit,
          ctx,
        );
        const fields = matches.map((entry) => toFieldResult(entry, entry.path));
        ctx.log.info('Field search completed', {
          query: input.query,
          matchCount: fields.length,
          total,
        });
        // Surface the pre-cap match total on every search, capped or not: `totalFields`
        // is the returned count, so without this a limit=3 search matching 4 fields and
        // one matching 400 are indistinguishable and a follow-up limit is a blind guess (#95).
        ctx.enrich({ searchQuery: input.query, totalMatches: total });
        // Disclose truncation only when the match set actually exceeded the cap —
        // otherwise the "raise the cap" notice misleads when shown < cap.
        if (total > input.limit) {
          ctx.enrich.truncated({ shown: fields.length, cap: input.limit });
        }
        if (fields.length === 0) {
          ctx.enrich.notice(
            `No fields matched "${input.query}". Try a broader keyword (e.g. "enrollment", "sponsor", "eligibility") or use mode="overview" to see all top-level sections.`,
          );
        }
        return { fields, totalFields: fields.length };
      }

      case 'drill': {
        if (!input.path) {
          throw ctx.fail(
            'mode_requires',
            'mode="drill" requires `path`. Pass a dot-notation path such as "protocolSection.designModule".',
            { param: 'path', mode: 'drill' },
          );
        }
        const tree = await service.getMetadata(input.includeIndexedOnly ?? false, ctx);
        const located = resolvePath(tree, input.path);
        if (!located) {
          throw ctx.fail(
            'path_not_found',
            `Path '${input.path}' not found. Top-level sections: ${tree.map((n) => n.name).join(', ')}.`,
          );
        }
        // Every path below is the tree's own spelling, never the caller's: upstream
        // and a replayed drill both take it as printed. A leaf has nothing to
        // flatten, so drilling to one answers with its own definition, the same
        // entry a group drill lists for it.
        const { node, path } = located;
        const listed = node.children?.length ? locateAll(node.children, path) : [located];
        const fields = listed.map((entry) => toFieldResult(entry.node, entry.path));
        ctx.log.info('Field path resolved', { path, fieldCount: fields.length });
        return { fields, totalFields: fields.length, resolvedPath: path };
      }

      case 'overview': {
        const tree = await service.getMetadata(false, ctx);
        const overview: FieldDefResult[] = tree.map((section) => {
          const r = toFieldResult(section, section.name);
          if (section.children) {
            r.children = section.children.map((child) => ({
              name: child.name,
              ...(child.piece != null && { piece: child.piece }),
              ...(child.title != null && { title: child.title }),
              ...(child.type != null && { type: child.type }),
              ...(child.isEnum != null && { isEnum: child.isEnum }),
              hasChildren: (child.children?.length ?? 0) > 0,
            }));
          }
          return r;
        });
        const total = overview.reduce(
          (n, s) => n + 1 + (Array.isArray(s.children) ? s.children.length : 0),
          0,
        );
        ctx.log.info('Field overview returned', { sections: overview.length, totalFields: total });
        return { fields: overview, totalFields: total };
      }
    }
  },

  format: (result) => {
    const lines: string[] = [];

    if (result.resolvedPath) {
      lines.push(`**${result.resolvedPath}** (${countLabel(result.totalFields, 'field')}):\n`);
    } else if (result.fields.length > 0) {
      lines.push(`${countLabel(result.totalFields, 'field')}:\n`);
    }

    for (const field of result.fields) {
      const typeParts = [field.sourceType, field.type].filter(Boolean);
      if (field.isEnum) typeParts.push('ENUM');
      if (field.indexedOnly) typeParts.push('index-only');
      const typeStr = typeParts.length ? ` (${typeParts.join(', ')})` : '';
      const path = field.path ? ` — ${field.path}` : '';

      lines.push(`${formatName(field)}${typeStr}${path}`);
      if (field.description) lines.push(formatDescription(field.description));
      if (field.children && Array.isArray(field.children)) {
        lines.push(`  children (${field.children.length}):`);
        for (const child of field.children) {
          const ct = (child.type as string) ?? '';
          const ce = child.isEnum ? ', ENUM' : '';
          const cts = ct || ce ? ` (${ct}${ce})` : '';
          const arrow = child.hasChildren ? ' →' : '';
          lines.push(`    ${formatName(child as unknown as FieldName)}${cts}${arrow}`);
          for (const line of formatRemainingStudyFields(
            child,
            CHILD_KEYS_RENDERED,
            UNCAPPED_FIELDS,
          ))
            lines.push(`    ${line}`);
        }
      }
    }

    if (lines.length === 0) lines.push('No fields found.');
    return [{ type: 'text', text: lines.join('\n') }];
  },
});

/** A field-tree node beside its dot-notation path, spelled with the tree's own names. */
interface LocatedNode {
  node: FieldNode;
  path: string;
}

/** Every node under `nodes`, depth-first, with paths continuing `parentPath`. */
function locateAll(nodes: FieldNode[], parentPath?: string): LocatedNode[] {
  return nodes.flatMap((node) => {
    const path = parentPath ? `${parentPath}.${node.name}` : node.name;
    return [{ node, path }, ...locateAll(node.children ?? [], path)];
  });
}

/**
 * The one entry `name` names: an exact match, else a match with case ignored.
 * Undefined when nothing matches, and when several entries do — choosing one
 * would answer for a field the caller may not have meant.
 */
function matchOne<T>(
  entries: T[],
  nameOf: (entry: T) => string | undefined,
  name: string,
): T | undefined {
  const folded = name.toLowerCase();
  const exact = entries.filter((entry) => nameOf(entry) === name);
  const matches = exact.length
    ? exact
    : entries.filter((entry) => nameOf(entry)?.toLowerCase() === folded);
  return matches.length === 1 ? matches[0] : undefined;
}

/**
 * Resolve a drill path, surrounding whitespace and case ignored. A path of one
 * segment that names no top-level section is read as a piece name, the
 * identifier every other tool takes; a longer path must name every level.
 */
function resolvePath(tree: FieldNode[], rawPath: string): LocatedNode | undefined {
  const path = rawPath.trim();
  const folded = path.toLowerCase();
  if (!path.includes('.') && !tree.some((section) => section.name.toLowerCase() === folded)) {
    return matchOne(locateAll(tree), ({ node }) => node.piece, path);
  }

  let located: LocatedNode | undefined;
  let level = tree;
  for (const segment of path.split('.')) {
    const node = matchOne(level, ({ name }) => name, segment);
    if (!node) return;
    located = { node, path: located ? `${located.path}.${node.name}` : node.name };
    level = node.children ?? [];
  }
  return located;
}
