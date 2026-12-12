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
  UNCAPPED_FIELDS,
} from '@/mcp-server/tools/utils/format-helpers.js';
import { blankValueMessage, firstBlankParam } from '@/mcp-server/tools/utils/query-helpers.js';
import { RECOVERY_HINTS } from '@/mcp-server/tools/utils/recovery-hints.js';
import { getClinicalTrialsService } from '@/services/clinical-trials/clinical-trials-service.js';
import type { FieldIndexEntry } from '@/services/clinical-trials/field-search.js';
import type { FieldNode } from '@/services/clinical-trials/types.js';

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
  type?: string;
}

/** Build a result object, omitting undefined optional fields (exactOptionalPropertyTypes). */
function toFieldResult(node: FieldNode, path: string): FieldDefResult {
  const r: FieldDefResult = { name: node.name, path };
  if (node.piece != null) r.piece = node.piece;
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
const CHILD_KEYS_RENDERED = new Set(['name', 'piece', 'type', 'isEnum', 'hasChildren']);

/** Convert a flat search-index entry into the tool's output shape. */
function indexEntryToResult(entry: FieldIndexEntry): FieldDefResult {
  const r: FieldDefResult = { name: entry.name, path: entry.path, piece: entry.piece };
  if (entry.sourceType != null) r.sourceType = entry.sourceType;
  if (entry.type != null) r.type = entry.type;
  if (entry.isEnum != null) r.isEnum = entry.isEnum;
  if (entry.description != null) r.description = entry.description;
  return r;
}

/**
 * The three arguments that belong to exactly one mode, paired with the mode that
 * reads each. A mode rejects every entry here it does not own, checked in this
 * order, so a call carrying several is named deterministically.
 *
 * `limit` is absent. It carries a schema default, so Zod resolves it before the
 * handler runs and an explicit `limit: 20` is indistinguishable from an omitted
 * one; gating on it would reject every default call. `overview` and `drill` go
 * on ignoring it silently.
 */
const GATED_ARGS = [
  ['query', 'search'],
  ['path', 'drill'],
  ['includeIndexedOnly', 'drill'],
] as const;

export const getFieldDefinitions = tool('clinicaltrials_get_field_definitions', {
  description:
    'Resolve valid field names from the ClinicalTrials.gov data model — the canonical PascalCase identifiers (OverallStatus, EnrollmentCount, LeadSponsorName) the other tools take. Every record piece works in clinicaltrials_search_studies `fields`; a leaf piece (sourceType other than STRUCT) also works in `AREA[…]` expressions in `advancedFilter` and the query parameters, and as input to clinicaltrials_get_field_values (LocationGeoPoint aside); a leaf of a date or integer type (NormalizedDate, PartialDate, DateTimeMinutes, integer, long, short) also works in `sort`. An index-only piece (drill with includeIndexedOnly, e.g. NumLocations) works wherever a leaf does except `fields`. Select a mode: `"search"` — keyword search returning ranked matches (pass `query`, e.g. "enrollment", "sponsor", "adverse events"); `"drill"` — drill into a specific section by dot-notation path (pass `path`, e.g. "protocolSection.designModule"); `"overview"` — top-level summary of all sections (no additional args).',
  annotations: {
    readOnlyHint: true,
    idempotentHint: true,
    openWorldHint: true,
  },

  errors: [
    {
      reason: 'blank_value',
      code: JsonRpcErrorCode.ValidationError,
      when: "The selected mode's required argument was supplied with a whitespace-only value.",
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
      when: "The selected mode's required argument was omitted.",
      recovery: RECOVERY_HINTS.mode_requires,
    },
    {
      reason: 'path_not_found',
      code: JsonRpcErrorCode.NotFound,
      when: 'The dot-notation path does not match any node in the field tree.',
      recovery: RECOVERY_HINTS.path_not_found,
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
      when: 'Every attempt failed on ClinicalTrials.gov’s side — HTTP 500, 502, or 503, a dropped connection or one the network gave up opening, or a 200 body that is not the JSON the route serves (an HTML page, unparseable text, the wrong shape, or, in search mode, a field tree that holds no fields) — or it answered with another 5xx, such as 505, or the connection was refused or its host name did not resolve, none of which is retried.',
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
        'search mode only. Keyword to search field names by — e.g., "enrollment", "sponsor", "adverse events". Returns matching field names ranked by relevance with their full paths and data types.',
      ),
    path: z
      .string()
      .optional()
      .describe(
        'drill mode only. Dot-notation path to drill into — e.g., "protocolSection.designModule", "protocolSection.eligibilityModule", "resultsSection". Returns the section\'s individual fields; a leaf path (e.g., "protocolSection.statusModule.overallStatus") returns that field\'s own definition.',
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
              .describe('Human-readable description from the upstream data model. Often absent.'),
            path: z.string().optional().describe('Full dot-notation path.'),
            children: z
              .array(z.record(z.string(), z.unknown()))
              .optional()
              .describe('Child fields (overview mode only).'),
          })
          .describe('A single field definition node.'),
      )
      .describe('Field definitions, ordered by relevance when mode is "search".'),
    totalFields: z.number().describe('Total fields returned.'),
    resolvedPath: z.string().optional().describe('Resolved path when mode is "drill".'),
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

  async handler(input, ctx) {
    const service = getClinicalTrialsService();

    // Reject a cross-mode argument instead of dropping it silently. A caller who
    // passed `query` under mode="overview" asked to narrow the result; answering
    // with the full overview reads as if that narrowing had been applied. Only an
    // explicitly supplied value is judged — omission keeps its meaning.
    for (const [arg, owner] of GATED_ARGS) {
      if (owner === input.mode || input[arg] === undefined) continue;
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
        const fields = matches.map(indexEntryToResult);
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
        const node = navigateToPath(tree, input.path);
        if (!node) {
          throw ctx.fail(
            'path_not_found',
            `Path '${input.path}' not found. Top-level sections: ${tree.map((n) => n.name).join(', ')}.`,
          );
        }
        // A leaf has nothing to flatten, so drilling to one answers with its own
        // definition, the same entry a group drill lists for it.
        const fields = node.children?.length
          ? flattenChildren(node, input.path)
          : [toFieldResult(node, input.path)];
        ctx.log.info('Field path resolved', { path: input.path, fieldCount: fields.length });
        return { fields, totalFields: fields.length, resolvedPath: input.path };
      }

      case 'overview': {
        const tree = await service.getMetadata(false, ctx);
        const overview: FieldDefResult[] = tree.map((section) => {
          const r = toFieldResult(section, section.name);
          if (section.children) {
            r.children = section.children.map((child) => ({
              name: child.name,
              ...(child.piece != null && { piece: child.piece }),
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
      const piece = field.piece ? ` [${field.piece}]` : '';
      const typeParts = [field.sourceType, field.type].filter(Boolean);
      if (field.isEnum) typeParts.push('ENUM');
      if (field.indexedOnly) typeParts.push('index-only');
      const typeStr = typeParts.length ? ` (${typeParts.join(', ')})` : '';
      const path = field.path ? ` — ${field.path}` : '';

      if (field.children && Array.isArray(field.children)) {
        lines.push(`${field.name}${piece}${typeStr}${path}`);
        if (field.description) lines.push(`  ${field.description}`);
        lines.push(`  children (${field.children.length}):`);
        for (const child of field.children) {
          const cp = child.piece ? ` [${child.piece as string}]` : '';
          const ct = (child.type as string) ?? '';
          const ce = child.isEnum ? ', ENUM' : '';
          const cts = ct || ce ? ` (${ct}${ce})` : '';
          const arrow = child.hasChildren ? ' →' : '';
          lines.push(`    ${child.name as string}${cp}${cts}${arrow}`);
          for (const line of formatRemainingStudyFields(
            child,
            CHILD_KEYS_RENDERED,
            UNCAPPED_FIELDS,
          ))
            lines.push(`    ${line}`);
        }
      } else {
        lines.push(`${field.name}${piece}${typeStr}${path}`);
        if (field.description) lines.push(`  ${field.description}`);
      }
    }

    if (lines.length === 0) lines.push('No fields found.');
    return [{ type: 'text', text: lines.join('\n') }];
  },
});

/** Navigate the field tree to a dot-notation path. */
function navigateToPath(nodes: FieldNode[], path: string): FieldNode | null {
  const segments = path.split('.');
  let current: FieldNode[] = nodes;

  for (let i = 0; i < segments.length; i++) {
    const match = current.find((n) => n.name === segments[i]);
    if (!match) return null;
    if (i === segments.length - 1) return match;
    if (!match.children) return null;
    current = match.children;
  }

  return null;
}

/** Flatten a node's children into a field list. */
function flattenChildren(node: FieldNode, basePath: string): FieldDefResult[] {
  const results: FieldDefResult[] = [];

  if (node.children) {
    for (const child of node.children) {
      const childPath = `${basePath}.${child.name}`;
      results.push(toFieldResult(child, childPath));
      if (child.children) {
        results.push(...flattenChildren(child, childPath));
      }
    }
  }

  return results;
}
