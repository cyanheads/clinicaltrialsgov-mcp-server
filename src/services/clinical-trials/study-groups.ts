/**
 * @fileoverview Which study fields a matching set of studies can be grouped by,
 * and the tally of one such field over the studies read.
 * @module services/clinical-trials/study-groups
 */

import { type FieldIndexEntry, isArrayType, valueType } from './field-search.js';
import type { Study } from './types.js';
import { isRecord } from './upstream-failures.js';

/**
 * Most matching studies one grouped count reads: 20 pages at the registry's 1,000
 * a page. At a page a second, two of them fit one call's 50 s budget back to back.
 */
export const GROUPING_MAX_STUDIES = 20_000;

/**
 * Most distinct values one grouped count tallies, all its fields together: each
 * is held until the last page is read. The most seen in one field is 204,000,
 * the facilities of 11,589 phase 3 studies (2026-12-27).
 */
export const GROUPING_MAX_VALUES = 300_000;

/** Most fields one grouped count tallies; the largest results and site fields come to megabytes a page each. */
export const GROUPING_MAX_FIELDS = 5;

/** A field to group by, as the metadata describes it. */
export interface GroupField {
  /** Set when the field is a date, whose values group by calendar year. */
  interval?: 'year';
  /** Set when one study can carry several values. */
  multiValued?: true;
  /** Full dot-notation path in the study record. */
  path: string;
  piece: string;
}

/** One value (or year) and the studies carrying it. */
export interface StudyGroup {
  count: number;
  value: string;
}

/** The studies of a cohort by one field's values. */
export interface FieldBreakdown {
  distinctValues: number;
  field: string;
  groups: StudyGroup[];
  interval?: 'year';
  missingCount: number;
  multiValued?: true;
  otherCount: number;
}

const DATE_TYPES = new Set(['NormalizedDate', 'PartialDate', 'DateTimeMinutes']);

/** The recovery hint of every refused groupBy name. */
export const GROUP_BY_HINT =
  'Give groupBy leaf pieces of the study record that hold names, categories, ages, yes/no values, or dates, such as LeadSponsorName, LocationCountry, Phase, or StartDate. Call clinicaltrials_get_field_definitions to find others.';

/** The recovery hint of a grouped count past GROUPING_MAX_VALUES. */
export const GROUPED_VALUES_HINT =
  'Name fewer fields a call, or narrow the query, for example with statusFilter, phaseFilter, or advancedFilter. A field that nearly every study fills differently, such as a citation or an outcome title, has no top values worth ranking.';

/**
 * The expressions the declared `cohort_too_large` hint quotes, passed as that
 * throw's `literals`, so content[] renders each as a code span a caller copies
 * without Markdown escapes.
 */
export const NARROWING_LITERALS = [
  'AREA[StudyFirstPostDate]RANGE[2020-01-01, MAX]',
  'AREA[Phase]PHASE3',
];

/** Why a leaf is not grouped by. */
export interface Ungrouped {
  /** The argument `reason` offers in its place, for the caller to send as written. */
  argument?: string;
  /** The refusal's words after the field's name. */
  reason: string;
}

/**
 * Why a leaf cannot be grouped by and what answers instead, or undefined when it
 * can. Judged on its metadata type alone. Upstream takes the filter offered on
 * every leaf of that type (the 50 `markup` and 16 numeric ones, 2026-12-27).
 */
export function ungrouped({ piece, type }: FieldIndexEntry): Ungrouped | undefined {
  switch (valueType(type)) {
    case 'markup': {
      const argument = `AREA[${piece}]funding`;
      return {
        argument,
        reason: `is free text, which rarely repeats between studies; count the studies with a word in it instead, one call each, as advancedFilter ${argument} does`,
      };
    }
    case 'integer':
    case 'long': {
      const argument = `AREA[${piece}]RANGE[100, 499]`;
      return {
        argument,
        reason: `is a number; count ranges of it instead, one call each, as advancedFilter ${argument} does`,
      };
    }
    case 'nct': {
      const argument = `fields=["${piece}"]`;
      return {
        argument,
        reason: `holds NCT IDs, which identify single studies; list them instead, as clinicaltrials_search_studies with ${argument} does`,
      };
    }
    case 'GeoPoint':
      return {
        reason:
          'holds coordinates; group by LocationCity, LocationState, or LocationCountry instead',
      };
    default:
      return undefined;
  }
}

/** The grouping of a leaf `ungrouped` has nothing against. */
export function groupFieldOf({ hasArrayAncestor, path, piece, type }: FieldIndexEntry): GroupField {
  return {
    piece,
    path,
    ...(DATE_TYPES.has(valueType(type)) ? { interval: 'year' as const } : {}),
    ...(isArrayType(type) || hasArrayAncestor ? { multiValued: true as const } : {}),
  };
}

/** Every scalar at `keys` under `node`, through any arrays on the way. */
function* leafValues(node: unknown, keys: readonly string[], depth = 0): Generator<string> {
  if (Array.isArray(node)) {
    for (const item of node) yield* leafValues(item, keys, depth);
  } else if (depth === keys.length) {
    if (node !== undefined && node !== null) yield String(node);
  } else if (isRecord(node)) {
    yield* leafValues(node[keys[depth] as string], keys, depth + 1);
  }
}

const byValue = (a: StudyGroup, b: StudyGroup) => (a.value < b.value ? -1 : 1);

/**
 * The tally of one field. A study counts once for each distinct value it
 * carries. Values that differ only in letter case are one value, shown in the
 * spelling registered most often.
 */
export class FieldTally {
  private readonly keys: readonly string[];
  /** Case-folded value → its index in `counts`. */
  private readonly ids = new Map<string, number>();
  private readonly counts: number[] = [];
  /** Times each registered spelling occurs. */
  private readonly spellings = new Map<string, number>();
  /** The value indexes of each study that has the field. */
  private readonly studies: number[][] = [];
  private missing = 0;
  private readonly field: GroupField;

  constructor(field: GroupField) {
    this.field = field;
    this.keys = field.path.split('.');
  }

  /** How many distinct values the studies added so far hold. */
  get distinctValues(): number {
    return this.ids.size;
  }

  add(study: Study): void {
    const held = new Set<number>();
    for (const raw of leafValues(study, this.keys)) {
      const value = this.field.interval ? raw.slice(0, 4) : raw;
      const key = value.toLowerCase();
      let id = this.ids.get(key);
      if (id === undefined) {
        id = this.ids.size;
        this.ids.set(key, id);
        this.counts.push(0);
      }
      this.spellings.set(value, (this.spellings.get(value) ?? 0) + 1);
      held.add(id);
    }
    if (held.size === 0) this.missing++;
    else this.studies.push([...held]);
    for (const id of held) this.counts[id] = (this.counts[id] ?? 0) + 1;
  }

  /** The `limit` values held by the most studies, ties in value order; years are then listed in date order. */
  breakdown(limit: number): FieldBreakdown {
    const shown = new Map<number, [value: string, times: number]>();
    for (const [value, times] of this.spellings) {
      const id = this.ids.get(value.toLowerCase()) as number;
      const best = shown.get(id);
      if (!best || times > best[1] || (times === best[1] && value < best[0]))
        shown.set(id, [value, times]);
    }
    const ranked = [...shown]
      .map(([id, [value]]) => ({ id, value, count: this.counts[id] as number }))
      .sort((a, b) => b.count - a.count || byValue(a, b))
      .slice(0, limit);
    const listed = new Set(ranked.map(({ id }) => id));
    const groups = ranked.map(({ value, count }) => ({ value, count }));
    const { piece, interval, multiValued } = this.field;
    return {
      field: piece,
      ...(interval ? { interval } : {}),
      ...(multiValued ? { multiValued } : {}),
      distinctValues: this.distinctValues,
      missingCount: this.missing,
      otherCount: this.studies.filter((held) => !held.some((id) => listed.has(id))).length,
      groups: interval ? groups.sort(byValue) : groups,
    };
  }
}
