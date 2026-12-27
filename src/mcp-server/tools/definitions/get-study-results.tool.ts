/**
 * @fileoverview Extract outcomes, adverse events, participant flow, baseline, and results metadata from completed studies.
 * @module mcp-server/tools/definitions/get-study-results.tool
 */

import { tool, z } from '@cyanheads/mcp-ts-core';
import { JsonRpcErrorCode, McpError } from '@cyanheads/mcp-ts-core/errors';
import { getClinicalTrialsService } from '@/services/clinical-trials/clinical-trials-service.js';
import type { RawStudyShape, StudyContact } from '@/services/clinical-trials/types.js';
import { nctIdSchema } from '../utils/_schemas.js';
import { eventTermMatcher, hasMatchableText } from '../utils/adverse-event-terms.js';
import {
  contactPhone,
  countLabel,
  formatEchoValue,
  formatReferenceLines,
  formatRemainingStudyFields,
  inlineText,
  oneLine,
  UNCAPPED_FIELDS,
} from '../utils/format-helpers.js';
import { blankValueMessage, firstBlankListParam, toArray } from '../utils/query-helpers.js';
import { RECOVERY_HINTS } from '../utils/recovery-hints.js';

const VALID_SECTIONS = [
  'outcomes',
  'adverseEvents',
  'participantFlow',
  'baseline',
  'moreInfo',
] as const;
type Section = (typeof VALID_SECTIONS)[number];

/**
 * Distinct NCT IDs one call fetches. A full-mode results record can exceed
 * 500KB, so the batch is the workload; IDs past it are served back unfetched
 * in `deferredNctIds` rather than rejected.
 */
const NCT_IDS_PER_CALL = 20;

/**
 * Hard ceiling on `nctIds` entries, repeats included — counted on what the
 * caller sent, so the schema advertises it and rejects absurd input before
 * any deduplication runs.
 *
 * Enforced by a root-level check rather than `.max()` on the array arm, which
 * carries it only as advertised `maxItems`. The framework undoes a stringified
 * list only when the repaired call validates, and an issue at `nctIds` refuses
 * that repair, so the caller would be told about the call as sent — a string
 * failing the single-ID format. Raised at the root, the issue leaves the
 * repair standing and every input shape reports the same ceiling rejection.
 */
const NCT_ID_ENTRY_CEILING = 500;

/**
 * Hard ceiling on `adverseEventTerm` entries. Checked at the root on the list
 * `toArray` reads, so a JSON-stringified list meets it too.
 */
const EVENT_TERM_ENTRY_CEILING = 500;

/**
 * Which section each offset bounds. An offset is only meaningful when the call
 * returns that section's list as a window — outcomes in either mode, the
 * adverse-event lists in full mode only — so this is also the table the handler
 * validates against before fetching anything.
 */
const OFFSET_SECTIONS = [
  ['outcomeOffset', 'outcomes'],
  ['seriousEventOffset', 'adverseEvents'],
  ['otherEventOffset', 'adverseEvents'],
] as const satisfies ReadonlyArray<readonly [string, Section]>;

/** Map section names to resultsSection module keys. */
const SECTION_MAP: Record<Section, string> = {
  outcomes: 'outcomeMeasuresModule',
  adverseEvents: 'adverseEventsModule',
  participantFlow: 'participantFlowModule',
  baseline: 'baselineCharacteristicsModule',
  moreInfo: 'moreInfoModule',
};

/** Coerce a raw value to a trimmed display string, or undefined when absent/blank. */
function text(value: unknown): string | undefined {
  if (value == null) return;
  const s = String(value).trim();
  return s.length > 0 ? s : undefined;
}

/** The measurement fields both channels render, common to the raw and condensed shapes. */
interface MeasurementFields {
  comment?: unknown;
  lowerLimit?: unknown;
  spread?: unknown;
  upperLimit?: unknown;
  value?: unknown;
}

/** One per-group cell of the summary projection, carried verbatim from upstream. */
interface TopStat extends MeasurementFields {
  comment?: string;
  group: string;
  lowerLimit?: string;
  spread?: string;
  upperLimit?: string;
  value: string;
}

/** Denominator rows condensed for summary mode — counts keyed by group title. */
type CondensedDenoms = Array<{ counts: Array<{ group: string; value: string }>; units?: string }>;

/** Which cell of the classes tree the summary kept, and what it stands in for. */
interface TopStatsProvenance {
  categoryTitle?: string;
  /** The shown class's own denominators — a subgroup's n, not the measure's. */
  classDenoms?: CondensedDenoms;
  classTitle?: string;
  note?: string;
  omittedCategories?: number;
  omittedClasses?: number;
}

/**
 * A measure's group titles by id, each untitled group standing in as its own id.
 * Summary mode publishes no roster, so every group reference it carries is
 * resolved through this map instead.
 */
function groupTitles(groups: Array<Record<string, unknown>> | undefined): Map<string, string> {
  return new Map((groups ?? []).map((g) => [g.id as string, (g.title ?? g.id) as string]));
}

/**
 * Label the projected cell and disclose the siblings it displaced. Upstream
 * titles a class or category exactly when more than one exists, so the title
 * that disambiguates a retained value is the one the projection would otherwise
 * discard. The class's own denominators travel with its title: a subgroup's
 * values are counted out of them, not out of the measure totals. Returns
 * undefined when the measure holds a single untitled cell with no class
 * denominators — nothing to name and nothing omitted.
 */
function topStatsProvenance(
  firstClass: Record<string, unknown>,
  categories: Array<Record<string, unknown>>,
  classCount: number,
  titles: Map<string, string>,
): TopStatsProvenance | undefined {
  const omittedClasses = classCount - 1;
  const omittedCategories = categories.length - 1;
  const classTitle = text(firstClass.title);
  const categoryTitle = text(categories[0]?.title);
  const classDenoms = condenseDenoms(firstClass.denoms, titles);
  const dropped = [
    omittedClasses > 0 ? `${omittedClasses} of ${classCount} classes` : '',
    omittedCategories > 0
      ? `${omittedCategories} of ${categories.length} categories in the shown class`
      : '',
  ].filter(Boolean);
  const from: TopStatsProvenance = {
    ...(classTitle ? { classTitle } : {}),
    ...(classDenoms ? { classDenoms } : {}),
    ...(categoryTitle ? { categoryTitle } : {}),
    ...(omittedClasses > 0 ? { omittedClasses } : {}),
    ...(omittedCategories > 0 ? { omittedCategories } : {}),
    ...(dropped.length
      ? {
          note: `Summary projects one cell: ${dropped.join(' and ')} omitted. Re-run with summary: false for the complete measurement tree.`,
        }
      : {}),
  };
  return Object.keys(from).length > 0 ? from : undefined;
}

/**
 * Project one cell of a measure's classes tree into summary mode's `topStats`.
 * Reads only `classes[0].categories[0]` — deliberate condensation (#63), and the
 * reason full mode walks the whole tree in format() instead of calling this. The
 * cell travels with the titles that say what it measures and a count of the
 * siblings it displaced, so a retained value is never read as the whole measure.
 *
 * Values are carried verbatim. The caller's `!= null` guard drops genuinely-empty
 * cells; the `NA`/`NR` sentinels stay, as does the record's own `comment` — the
 * only place ClinicalTrials.gov says why a value is missing. Nothing is inferred
 * from `paramType`: an `NA` median is "not reached" only when the comment says so.
 */
function extractTopStats(
  o: Record<string, unknown>,
  titles: Map<string, string>,
): { from?: TopStatsProvenance; stats: TopStat[] } | undefined {
  const classes = o.classes as Array<Record<string, unknown>> | undefined;
  if (!titles.size || !classes?.length) return;
  const firstClass = classes[0] as Record<string, unknown>;
  const categories = firstClass.categories as Array<Record<string, unknown>> | undefined;
  if (!categories?.length) return;
  const measurements = categories[0]?.measurements as Array<Record<string, unknown>> | undefined;
  if (!measurements?.length) return;
  const stats: TopStat[] = measurements
    .filter((m) => m.value != null)
    .map((m) => {
      const comment = text(m.comment);
      return {
        group: titles.get(m.groupId as string) ?? (m.groupId as string),
        value: String(m.value),
        ...(m.spread != null ? { spread: String(m.spread) } : {}),
        ...(m.lowerLimit != null ? { lowerLimit: String(m.lowerLimit) } : {}),
        ...(m.upperLimit != null ? { upperLimit: String(m.upperLimit) } : {}),
        ...(comment ? { comment } : {}),
      };
    });
  if (!stats.length) return;
  const from = topStatsProvenance(firstClass, categories, classes.length, titles);
  return { stats, ...(from ? { from } : {}) };
}

/**
 * Condense denominator rows — a measure's or one class's — to what each
 * retained value is counted out of. Keyed by group title rather than group id:
 * summary mode carries no group roster, so an id would reach the caller with
 * nothing to resolve it against.
 */
function condenseDenoms(denoms: unknown, titles: Map<string, string>): CondensedDenoms | undefined {
  const rows = denoms as Array<Record<string, unknown>> | undefined;
  if (!rows?.length) return;
  const condensed = rows
    .map((d) => {
      const units = text(d.units);
      return {
        ...(units ? { units } : {}),
        counts: ((d.counts as Array<Record<string, unknown>> | undefined) ?? [])
          .filter((c) => c.value != null)
          .map((c) => ({
            group: titles.get(c.groupId as string) ?? (c.groupId as string),
            value: String(c.value),
          })),
      };
    })
    .filter((d) => d.counts.length > 0);
  return condensed.length ? condensed : undefined;
}

/**
 * Extract topline statistical analysis from a raw outcome object. Returns the
 * first analysis (typically the primary one), keeping only present fields so
 * the summary stays compact. `groupDescription` is the analysis's only identity
 * — upstream publishes no structured link from an analysis to a class — and
 * `groups` names the compared arms by title in `groupIds` order, since summary
 * mode carries no roster to resolve the ids against. `groupIds` stays as the
 * join key into full mode.
 */
function extractTopAnalysis(
  o: Record<string, unknown>,
  titles: Map<string, string>,
): Record<string, unknown> | undefined {
  const analyses = o.analyses as Array<Record<string, unknown>> | undefined;
  const a = analyses?.[0];
  if (!a) return;
  const keys = [
    'statisticalMethod',
    'pValue',
    'pValueComment',
    'paramType',
    'paramValue',
    'ciPctValue',
    'ciNumSides',
    'ciLowerLimit',
    'ciUpperLimit',
    'nonInferiorityType',
    'estimateComment',
    'groupDescription',
    'groupIds',
  ] as const;
  const out: Record<string, unknown> = presentFields(a, keys);
  if (Array.isArray(a.groupIds)) {
    out.groups = (a.groupIds as string[]).map((id) => titles.get(id) ?? id);
  }
  return Object.keys(out).length > 0 ? out : undefined;
}

/**
 * Condense a full outcome measure to its essential metadata plus top-line
 * per-group stats. Every field is resolved per measure — no per-study roster —
 * so a windowed page of summaries (#149) carries each one whole.
 */
function summarizeOutcome(o: Record<string, unknown>) {
  const groups = o.groups as Array<Record<string, unknown>> | undefined;
  const classes = o.classes as Array<Record<string, unknown>> | undefined;
  const analyses = o.analyses as unknown[] | undefined;
  const titles = groupTitles(groups);
  const projection = extractTopStats(o, titles);
  const topAnalysis = extractTopAnalysis(o, titles);
  const denoms = condenseDenoms(o.denoms, titles);
  const dispersionType = text(o.dispersionType);
  return {
    type: o.type,
    title: o.title,
    timeFrame: o.timeFrame,
    paramType: o.paramType,
    // Measure-level qualifier: without it a retained `spread` renders as a bare
    // `±` value with nothing saying whether it is an SD, an SE, or a CI half-width.
    ...(dispersionType ? { dispersionType } : {}),
    unitOfMeasure: o.unitOfMeasure,
    reportingStatus: o.reportingStatus,
    groupCount: groups?.length,
    classCount: classes?.length,
    // Says how many analyses topAnalysis stands in for — it is only analyses[0].
    ...(analyses?.length ? { analysisCount: analyses.length } : {}),
    ...(denoms ? { denoms } : {}),
    ...(projection ? { topStats: projection.stats } : {}),
    ...(projection?.from ? { topStatsFrom: projection.from } : {}),
    ...(topAnalysis ? { topAnalysis } : {}),
  };
}

const TOP_EVENTS_LIMIT = 20;

/** One event group's affected/at-risk count for a single adverse event. */
interface EventGroupStat {
  groupId: string;
  numAffected?: number;
  numAtRisk?: number;
}

interface TopAdverseEvent {
  byGroup: EventGroupStat[];
  kind: 'serious' | 'other';
  organSystem: string;
  term: string;
}

/**
 * An adverse event's per-group stats, one row per event group, keyed by group
 * id against the `eventGroups` roster the summary carries — the full-mode
 * convention (#128). Twenty events each repeating every group's title cost more
 * than the counts they label, and two titles can differ only in a trailing
 * "(Second Course)". Never summed: event groups can overlap (a crossover or
 * second-course group re-counts participants of its parent arm), so a
 * cross-group total is not a participant count and its ratio is not an incidence.
 */
function eventStatsByGroup(ev: Record<string, unknown>): EventGroupStat[] {
  const stats = (ev.stats as Array<Record<string, unknown>> | undefined) ?? [];
  return stats.map((s) => ({
    groupId: s.groupId as string,
    ...(typeof s.numAffected === 'number' ? { numAffected: s.numAffected } : {}),
    ...(typeof s.numAtRisk === 'number' ? { numAtRisk: s.numAtRisk } : {}),
  }));
}

/** The most participants one event group reports for an event — its ranking key. */
function peakAffected(ev: TopAdverseEvent): number {
  return Math.max(0, ...ev.byGroup.map((s) => s.numAffected ?? 0));
}

/**
 * Rank the most frequent adverse events across serious and other events for
 * summary mode — "which AEs and how common, per arm" in a few KB rather than the
 * full ~450KB nested structure. Ranked by the largest single group's count, a
 * figure upstream actually reports, so which events make the cut never depends
 * on a sum that can double-count. The sort is stable: ties keep serious events
 * first, then upstream order.
 */
function topAdverseEvents(ae: Record<string, unknown>): TopAdverseEvent[] {
  const collect = (events: unknown, kind: 'serious' | 'other'): TopAdverseEvent[] =>
    Array.isArray(events)
      ? (events as Array<Record<string, unknown>>).map((ev) => ({
          term: (ev.term as string) ?? 'Unspecified',
          organSystem: (ev.organSystem as string) ?? '',
          kind,
          byGroup: eventStatsByGroup(ev),
        }))
      : [];
  return [...collect(ae.seriousEvents, 'serious'), ...collect(ae.otherEvents, 'other')]
    .sort((a, b) => peakAffected(b) - peakAffected(a))
    .slice(0, TOP_EVENTS_LIMIT);
}

/**
 * The named fields an upstream record carries, verbatim and in the order named.
 * A field the record omits stays absent, never filled in as 0 or "".
 */
function presentFields(record: Record<string, unknown>, keys: readonly string[]) {
  return Object.fromEntries(keys.filter((k) => record[k] != null).map((k) => [k, record[k]]));
}

/** A summary roster entry: the group id every count joins on, and the group's title when it has one. */
function rosterEntry(group: Record<string, unknown>): { id: string; title?: string } {
  const title = text(group.title);
  return { id: group.id as string, ...(title ? { title } : {}) };
}

/** An event group's whole-study totals — participants affected out of those at risk, per kind. */
const EVENT_GROUP_TOTALS = [
  'deathsNumAffected',
  'deathsNumAtRisk',
  'seriousNumAffected',
  'seriousNumAtRisk',
  'otherNumAffected',
  'otherNumAtRisk',
] as const;

/**
 * Condense the adverse events module to counts, the event group roster the
 * top-events rows are keyed against, and a ranked top-events view. Each roster
 * entry keeps the group's id, title, and its death, serious, and other totals
 * as upstream sends them; a total the study does not publish stays absent. The
 * reporting threshold rides along verbatim: other events are listed only at or
 * above it, so it is what tells an unlisted event from one reported below it.
 * `ranked` is the module whose events topEvents ranks: `ae` itself, or its
 * matching events when the call filters them, while the counts stay the study's.
 */
function summarizeAdverseEvents(ae: Record<string, unknown>, ranked: Record<string, unknown>) {
  const groups = ae.eventGroups as Array<Record<string, unknown>> | undefined;
  const topEvents = topAdverseEvents(ranked);
  return {
    timeFrame: ae.timeFrame,
    // Gated as format() reads it, so the key and its line appear together.
    ...(text(ae.frequencyThreshold) ? { frequencyThreshold: ae.frequencyThreshold } : {}),
    groupCount: Array.isArray(groups) ? groups.length : undefined,
    seriousEventCount: Array.isArray(ae.seriousEvents) ? ae.seriousEvents.length : undefined,
    otherEventCount: Array.isArray(ae.otherEvents) ? ae.otherEvents.length : undefined,
    ...(groups?.length
      ? {
          eventGroups: groups.map((g) => ({
            ...rosterEntry(g),
            ...presentFields(g, EVENT_GROUP_TOTALS),
          })),
        }
      : {}),
    ...(topEvents.length > 0 ? { topEvents } : {}),
  };
}

/**
 * One flow period as summary mode carries it: a strict subset of the full-mode
 * period, in its keys and upstream order, with every milestone kept and each
 * group's numSubjects verbatim (a string upstream). Milestone and achievement
 * comments, numUnits, and dropWithdraws stay full-mode only.
 */
function summarizePeriod(period: Record<string, unknown>) {
  const milestones = period.milestones as Array<Record<string, unknown>> | undefined;
  return {
    ...presentFields(period, ['title']),
    ...(milestones
      ? {
          milestones: milestones.map((ms) => {
            const achievements = ms.achievements as Array<Record<string, unknown>> | undefined;
            return {
              ...presentFields(ms, ['type']),
              ...(achievements
                ? {
                    achievements: achievements.map((a) =>
                      presentFields(a, ['groupId', 'numSubjects']),
                    ),
                  }
                : {}),
            };
          }),
        }
      : {}),
  };
}

/**
 * Condense participant flow to its counts, the group roster the milestone
 * counts are keyed against, and every period's milestones — how many started,
 * completed, and did not complete, per group. Every milestone is kept, not only
 * those three: the rest are free-text types that cost little, and dropping one
 * would leave a count the caller cannot account for. Not capped: the flow grows
 * with groups × periods, as the `summary` input description says.
 */
function summarizeParticipantFlow(pf: Record<string, unknown>) {
  const groups = pf.groups as Array<Record<string, unknown>> | undefined;
  const periods = pf.periods as Array<Record<string, unknown>> | undefined;
  return {
    groupCount: Array.isArray(groups) ? groups.length : undefined,
    periodCount: Array.isArray(periods) ? periods.length : undefined,
    ...(groups?.length ? { groups: groups.map(rosterEntry) } : {}),
    ...(periods?.length ? { periods: periods.map(summarizePeriod) } : {}),
  };
}

/** Condense baseline characteristics to measure count. */
function summarizeBaseline(bl: Record<string, unknown>) {
  const groups = bl.groups as Array<Record<string, unknown>> | undefined;
  const measures = bl.measures as Array<Record<string, unknown>> | undefined;
  return {
    groupCount: Array.isArray(groups) ? groups.length : undefined,
    measureCount: Array.isArray(measures) ? measures.length : undefined,
    measures: Array.isArray(measures)
      ? measures.map((m) => ({
          title: m.title,
          paramType: m.paramType,
          unitOfMeasure: m.unitOfMeasure,
        }))
      : undefined,
  };
}

/**
 * Condense the more-info module — keep the small metadata (limitations, contact,
 * agreement flags) and drop only the verbose `certainAgreement.otherDetails` prose.
 */
function summarizeMoreInfo(mi: Record<string, unknown>) {
  const agreement = mi.certainAgreement as Record<string, unknown> | undefined;
  return {
    ...(mi.limitationsAndCaveats ? { limitationsAndCaveats: mi.limitationsAndCaveats } : {}),
    ...(agreement
      ? {
          certainAgreement: {
            piSponsorEmployee: agreement.piSponsorEmployee,
            restrictiveAgreement: agreement.restrictiveAgreement,
            restrictionType: agreement.restrictionType,
          },
        }
      : {}),
    ...(mi.pointOfContact ? { pointOfContact: mi.pointOfContact } : {}),
  };
}

/**
 * What the caller-requested bounds actually trimmed on one study's results, and
 * what `adverseEventTerm` matched in it.
 */
interface ResultsFilterMeta {
  adverseEventLimit?: number | undefined;
  /** The entries applied. The matched and unmatched keys are set only beside it. */
  adverseEventTerm?: string[] | undefined;
  matchedOtherEvents?: number | undefined;
  matchedSeriousEvents?: number | undefined;
  nextOtherEventOffset?: number | undefined;
  nextOutcomeOffset?: number | undefined;
  nextSeriousEventOffset?: number | undefined;
  otherEventOffset?: number | undefined;
  outcomeLimit?: number | undefined;
  outcomeOffset?: number | undefined;
  seriousEventOffset?: number | undefined;
  totalOtherEvents?: number | undefined;
  totalOutcomes?: number | undefined;
  totalSeriousEvents?: number | undefined;
  unmatchedAdverseEventTerms?: string[] | undefined;
}

/** One list's caller-supplied bounds — where to start, and how many to take. */
interface ListBound {
  limit?: number | undefined;
  offset?: number | undefined;
}

/** A windowed list plus what the window left out, or `items` alone when it left out nothing. */
interface ListWindow<T> {
  items: T[];
  /** Echo of the applied limit — set only when the limit is what cut the tail. */
  limit?: number;
  /** Where the next page starts — set only when items remain past the window. */
  next?: number;
  /** Echo of the applied offset — set only when it skipped a prefix. */
  offset?: number;
  /** Upstream length — set whenever the window trimmed either end. */
  total?: number;
}

/**
 * Slice one upstream list to the caller's offset/limit window and report what
 * the window left out.
 *
 * A window that starts at zero and reaches the end trimmed nothing, so it
 * returns the list alone and the caller discloses no filter — echoing a bound
 * that removed nothing reports a filter that was never applied (#80). An offset
 * past the end is not an error: the window is empty and `total` says why.
 *
 * `next` is the resume point and exists only when the limit cut the tail, which
 * is the only way items can remain past the window.
 */
function windowList<T>(items: T[], { offset, limit }: ListBound): ListWindow<T> {
  const applied = offset ?? 0;
  const start = Math.min(applied, items.length);
  const end = limit == null ? items.length : Math.min(start + limit, items.length);
  if (start === 0 && end === items.length) return { items };
  const cutTail = limit != null && end < items.length;
  return {
    items: items.slice(start, end),
    total: items.length,
    ...(applied > 0 ? { offset: applied } : {}),
    ...(cutTail ? { limit, next: end } : {}),
  };
}

/**
 * Window a study's outcome measure list, in either mode. The bound drops whole
 * measures — every surviving one keeps its complete groups/classes/measurements/
 * analyses tree, or in summary mode its whole per-measure projection.
 */
function capOutcomes(
  measures: Record<string, unknown>[],
  bound: ListBound,
  meta: ResultsFilterMeta,
): Record<string, unknown>[] {
  const w = windowList(measures, bound);
  if (w.total != null) {
    meta.totalOutcomes = w.total;
    if (w.limit != null) meta.outcomeLimit = w.limit;
    if (w.offset != null) meta.outcomeOffset = w.offset;
    if (w.next != null) meta.nextOutcomeOffset = w.next;
  }
  return w.items;
}

/** The `adverseEventTerm` entries of a call, with the matcher its studies share. */
interface EventTermFilter {
  entries: string[];
  matchedBy: ReturnType<typeof eventTermMatcher>;
}

/**
 * Cut the serious and other event lists to the events whose term or organ system
 * an `adverseEventTerm` entry matches, in upstream order. Everything else in the
 * module comes back as published, the event group totals included, so `meta`
 * takes how many events matched out of how many the study lists. A list the
 * study does not publish stays absent from both.
 */
function filterAdverseEvents(
  ae: Record<string, unknown>,
  { entries, matchedBy }: EventTermFilter,
  meta: ResultsFilterMeta,
): Record<string, unknown> {
  const unmatched = new Set(entries);
  const keep = (events: Array<Record<string, unknown>>) =>
    events.filter((ev) => {
      const hits = [...matchedBy(text(ev.term)), ...matchedBy(text(ev.organSystem))];
      for (const entry of hits) unmatched.delete(entry);
      return hits.length > 0;
    });

  const kept = { ...ae };
  meta.adverseEventTerm = entries;
  const seriousEvents = ae.seriousEvents as Array<Record<string, unknown>> | undefined;
  if (seriousEvents) {
    const matching = keep(seriousEvents);
    kept.seriousEvents = matching;
    meta.matchedSeriousEvents = matching.length;
    meta.totalSeriousEvents = seriousEvents.length;
  }
  const otherEvents = ae.otherEvents as Array<Record<string, unknown>> | undefined;
  if (otherEvents) {
    const matching = keep(otherEvents);
    kept.otherEvents = matching;
    meta.matchedOtherEvents = matching.length;
    meta.totalOtherEvents = otherEvents.length;
  }
  if (unmatched.size > 0) meta.unmatchedAdverseEventTerms = [...unmatched];
  return kept;
}

/**
 * Window the serious and other event lists of a full-mode adverse-events
 * module. The two walk on their own axes — their lengths are uncorrelated, so
 * one position across both would overrun the shorter list and under-serve the
 * longer — while the event group roster is never bounded, since every per-event
 * stat joins back to it by id and a page without its roster carries unjoinable
 * numbers.
 */
function capAdverseEvents(
  ae: Record<string, unknown>,
  serious: ListBound,
  other: ListBound,
  meta: ResultsFilterMeta,
): Record<string, unknown> {
  const next = { ...ae };
  let trimmed = false;

  const seriousEvents = ae.seriousEvents as unknown[] | undefined;
  if (seriousEvents) {
    const w = windowList(seriousEvents, serious);
    if (w.total != null) {
      next.seriousEvents = w.items;
      meta.totalSeriousEvents = w.total;
      if (w.limit != null) meta.adverseEventLimit = w.limit;
      if (w.offset != null) meta.seriousEventOffset = w.offset;
      if (w.next != null) meta.nextSeriousEventOffset = w.next;
      trimmed = true;
    }
  }

  const otherEvents = ae.otherEvents as unknown[] | undefined;
  if (otherEvents) {
    const w = windowList(otherEvents, other);
    if (w.total != null) {
      next.otherEvents = w.items;
      meta.totalOtherEvents = w.total;
      if (w.limit != null) meta.adverseEventLimit = w.limit;
      if (w.offset != null) meta.otherEventOffset = w.offset;
      if (w.next != null) meta.nextOtherEventOffset = w.next;
      trimmed = true;
    }
  }

  return trimmed ? next : ae;
}

/* ------------------------------------------------------------------ */
/*  Format helpers                                                     */
/* ------------------------------------------------------------------ */

type RO = Record<string, unknown>;

/**
 * `text` for a value the registry types as plain text, as `inlineText` writes
 * it. A comment, description, population, details, or notes field is one of
 * `MARKUP_FIELDS` instead: it arrives escaped and is read with `text`.
 */
function plainText(value: unknown): string | undefined {
  return inlineText(text(value));
}

/**
 * Key a rendered cell by the group id it belongs to. The id is the join key
 * upstream publishes and `renderGroupRoster` prints untruncated once per
 * section; a shortened title is not a substitute, since two arms can differ
 * only past the truncation point and then render the same label (#128).
 */
function cellGroup(groupId: unknown): string {
  return plainText(groupId) ?? 'Group';
}

/**
 * Render one cell's value, spread, limit range, and comment — '' when it carries
 * none of them. Shared by the full-mode tree walk and the summary projection so
 * both channels present the same cell the same way by construction.
 */
function cellValue(m: MeasurementFields): string {
  const comment = text(m.comment);
  return [
    plainText(m.value),
    m.spread != null ? inlineText(`±${m.spread}`) : '',
    m.lowerLimit != null || m.upperLimit != null
      ? `[${plainText(m.lowerLimit) ?? ''} to ${plainText(m.upperLimit) ?? ''}]`
      : '',
    comment ? `(${comment})` : '',
  ]
    .filter(Boolean)
    .join(' ');
}

/** Either side of an adverse-event count can be missing, including when the other is zero. */
function eventCounts(affected: unknown, atRisk: unknown): string {
  return `${affected ?? '?'}/${atRisk ?? '?'}`;
}

function eventTotal(label: string, affected: unknown, atRisk: unknown): string {
  return affected == null && atRisk == null ? '' : `${label} ${eventCounts(affected, atRisk)}`;
}

/**
 * Render the arm roster for a results section. `id` is the join key every
 * measurement, count, and stat references, and `description` is the arm's
 * definition — both belong on the text channel alongside the title.
 */
function renderGroupRoster(obj: RO, indent: string, lines: string[], label = 'Groups'): void {
  const groups = (obj.groups ?? obj.eventGroups) as Array<RO> | undefined;
  if (!groups?.length) return;
  lines.push(`${indent}${label}:`);
  for (const g of groups) {
    const head = [text(g.id), text(g.title)].filter(Boolean).join(': ');
    lines.push(`${indent}- ${inlineText(head || 'Group')}`);
    const desc = text(g.description);
    if (desc) lines.push(`${indent}  ${desc}`);
    const rollup = [
      eventTotal('deaths', g.deathsNumAffected, g.deathsNumAtRisk),
      eventTotal('serious', g.seriousNumAffected, g.seriousNumAtRisk),
      eventTotal('other', g.otherNumAffected, g.otherNumAtRisk),
    ].filter(Boolean);
    if (rollup.length) lines.push(oneLine(`${indent}  ${rollup.join(' | ')}`));
  }
}

/**
 * Render denominator rows — the units and the per-group counts they apply to.
 * Full-mode rows key on the upstream `groupId`; summary-mode rows arrive from
 * `condenseDenoms` already resolved to a `group` title, since that channel
 * publishes no roster to resolve an id against. `noun` sets a row apart from
 * the measure-level `Denominator` line — a summary's shown class names itself,
 * escaped by the caller.
 */
function renderDenoms(
  denoms: unknown,
  indent: string,
  lines: string[],
  noun = 'Denominator',
): void {
  for (const d of (denoms as Array<RO> | undefined) ?? []) {
    const counts = ((d.counts as Array<RO> | undefined) ?? [])
      .map((c) => {
        const g = plainText(c.group) ?? cellGroup(c.groupId);
        return c.value != null ? `${g}: ${plainText(c.value) ?? ''}` : g;
      })
      .join(', ');
    const units = plainText(d.units);
    const label = units ? `${noun} (${units})` : noun;
    lines.push(`${indent}${[label, counts].filter(Boolean).join(': ')}`);
  }
}

/**
 * Render per-group participant counts as `GroupId: subjects / units (comment)`
 * segments — the shape both participant-flow milestone achievements and
 * drop/withdraw reasons publish.
 */
function countsByGroup(rows: unknown): string {
  return ((rows as Array<RO> | undefined) ?? [])
    .map((r) => {
      const comment = text(r.comment);
      const count = [r.numSubjects, r.numUnits].filter((v) => v != null).join(' / ') || '?';
      return `${cellGroup(r.groupId)}: ${inlineText(count)}${comment ? ` (${comment})` : ''}`;
    })
    .join(', ');
}

/** Render one measurement cell, keyed by its group id — undefined when empty. */
function measurementCell(m: RO): string | undefined {
  const value = cellValue(m);
  return value ? `${cellGroup(m.groupId)}: ${value}` : undefined;
}

/**
 * Walk a measure's complete classes → categories → measurements tree. Every
 * level carries data — class and category titles, per-class denominators, and
 * the per-group cells — so reading only the first entry drops the rest of the
 * measure from the text channel.
 */
function renderClasses(classes: unknown, indent: string, lines: string[]): void {
  for (const cls of (classes as Array<RO> | undefined) ?? []) {
    const clsTitle = plainText(cls.title);
    if (clsTitle) lines.push(`${indent}_${clsTitle}_`);
    renderDenoms(cls.denoms, `${indent}  `, lines);
    for (const cat of (cls.categories as Array<RO> | undefined) ?? []) {
      const catTitle = plainText(cat.title);
      const cells = ((cat.measurements as Array<RO> | undefined) ?? [])
        .map(measurementCell)
        .filter((v): v is string => Boolean(v));
      // Label the row even when upstream titles neither the class nor the
      // category, so a measurement row is never mistaken for a denominator row.
      const prefix = catTitle ?? clsTitle ?? 'Values';
      if (cells.length > 0) lines.push(oneLine(`${indent}  ${prefix}: ${cells.join(', ')}`));
      else if (catTitle) lines.push(`${indent}  ${catTitle}`);
    }
  }
}

/**
 * Render an analysis's compared groups — each id paired with the title a
 * summary resolved for it, in `groupIds` order. Full-mode analyses carry no
 * titles; their ids resolve against the measure's roster.
 */
function analysisGroups(a: RO): string {
  if (!Array.isArray(a.groupIds)) return '';
  const titles = (Array.isArray(a.groups) ? a.groups : []) as unknown[];
  const cells = (a.groupIds as string[]).map((id, i) => {
    const title = text(titles[i]);
    return title && title !== id ? `${id} (${title})` : id;
  });
  return inlineText(`groups: ${cells.join(', ')}`);
}

/**
 * Render one analysis (summary or full) as a single-line bullet. A label that
 * belongs to a value is escaped with it, which leaves `p=>0.05` as it reads:
 * only at the start of the text would the `>` need a backslash.
 */
function formatAnalysisLine(a: RO): string {
  const ci = [
    a.ciPctValue != null ? inlineText(`${a.ciPctValue}%`) : '',
    text(a.ciNumSides),
    a.ciLowerLimit != null || a.ciUpperLimit != null
      ? `CI [${plainText(a.ciLowerLimit) ?? ''}, ${plainText(a.ciUpperLimit) ?? ''}]`
      : '',
    text(a.ciLowerLimitComment),
    text(a.ciUpperLimitComment),
  ]
    .filter(Boolean)
    .join(' ');
  const parts = [
    a.statisticalMethod ? inlineText(`Method: ${a.statisticalMethod}`) : '',
    text(a.statisticalComment),
    a.pValue ? inlineText(`p=${a.pValue}`) : '',
    text(a.pValueComment),
    a.testedNonInferiority != null
      ? `non-inferiority tested: ${a.testedNonInferiority ? 'yes' : 'no'}`
      : '',
    a.nonInferiorityType ? `(${a.nonInferiorityType})` : '',
    text(a.nonInferiorityComment),
    a.paramValue ? inlineText(`${a.paramType ?? 'estimate'}=${a.paramValue}`) : '',
    a.dispersionType ? `dispersion: ${a.dispersionType}` : '',
    a.dispersionValue != null ? inlineText(`±${a.dispersionValue}`) : '',
    ci,
    text(a.estimateComment),
    text(a.otherAnalysisDescription),
    analysisGroups(a),
    text(a.groupDescription),
  ].filter(Boolean);
  return parts.length ? oneLine(`  Analysis: ${parts.join(', ')}`) : '';
}

/** One list's trim as `filtersApplied` records it, plus the params that page it. */
interface BoundedList {
  limit?: number | undefined;
  limitParam: string;
  next?: number | undefined;
  noun: string;
  offset?: number | undefined;
  offsetParam: string;
  /** Length of the list the window was cut from: upstream's, or the matching events'. */
  total?: number | undefined;
}

/**
 * Render one trimmed list's disclosure: how many items came back out of the
 * list's total, where the window started, and where the next one starts.
 * Every number `filtersApplied` carries is named here — a continuation value the
 * text channel never prints is reachable in one channel and not the other,
 * which is the parity defect the bounds exist inside of, not beside.
 *
 * The returned count follows from `windowList`: a limit is echoed only when it
 * cut the tail, so the window held exactly `limit` items; otherwise the window
 * ran to the end and held what the offset left, none when it sat at or past it.
 */
function formatBound({ noun, offsetParam, total, limit, offset, next }: BoundedList): string {
  const returned = limit ?? Math.max(0, (total ?? 0) - (offset ?? 0));
  const tail = [
    offset != null ? `from ${offsetParam} ${offset}` : '',
    next != null ? `next ${offsetParam} ${next}` : '',
  ].filter(Boolean);
  const head = `${returned} of ${total} ${noun}`;
  return tail.length ? `${head} (${tail.join('; ')})` : head;
}

/** Join the distinct param names of some lists, in list order. */
function paramNames(lists: BoundedList[], key: 'limitParam' | 'offsetParam'): string {
  return [...new Set(lists.map((l) => l[key]))].join(' / ');
}

/**
 * Disclose a trim on the text channel. Both channels carry the same bounded
 * data, so the counts and the route back to the omitted rows have to reach the
 * caller who only reads `content[]`.
 *
 * `adverseEventLimit` covers both event lists, so which list it actually cut is
 * read off that list's own `next` offset — items remain past a window only when
 * a limit cut the tail.
 *
 * The route names only the bounds that trimmed a list on this study, so a
 * summary page — where the adverse-event bounds never apply — is pointed at the
 * outcome bounds alone. A trimmed list with no next offset ran to its end, which
 * leaves only the rows before its offset to reach.
 *
 * Under `adverseEventTerm` an event offset counts the matching events, so those
 * lists are measured against the matched count and the route keeps the filter.
 * The filter sets the event totals on its own, so a trim is read off the offsets:
 * `windowList` echoes one or names the next for every window that cut anything.
 */
function formatCaps(meta: ResultsFilterMeta, lines: string[]) {
  const aeLimit = meta.adverseEventLimit;
  const matching = meta.adverseEventTerm ? 'matching ' : '';
  const lists: BoundedList[] = [
    {
      noun: 'outcome measures',
      limitParam: 'outcomeLimit',
      offsetParam: 'outcomeOffset',
      total: meta.totalOutcomes,
      limit: meta.outcomeLimit,
      offset: meta.outcomeOffset,
      next: meta.nextOutcomeOffset,
    },
    {
      noun: `${matching}serious adverse events`,
      limitParam: 'adverseEventLimit',
      offsetParam: 'seriousEventOffset',
      total: meta.matchedSeriousEvents ?? meta.totalSeriousEvents,
      limit: meta.nextSeriousEventOffset != null ? aeLimit : undefined,
      offset: meta.seriousEventOffset,
      next: meta.nextSeriousEventOffset,
    },
    {
      noun: `${matching}other adverse events`,
      limitParam: 'adverseEventLimit',
      offsetParam: 'otherEventOffset',
      total: meta.matchedOtherEvents ?? meta.totalOtherEvents,
      limit: meta.nextOtherEventOffset != null ? aeLimit : undefined,
      offset: meta.otherEventOffset,
      next: meta.nextOtherEventOffset,
    },
  ];
  const trimmed = lists.filter((l) => l.offset != null || l.next != null);
  if (!trimmed.length) return;
  const continuing = trimmed.filter((l) => l.next != null);
  const routed = continuing.length ? continuing : trimmed;
  const sameTerm =
    matching && routed.some((l) => l.limitParam === 'adverseEventLimit')
      ? ' and the same adverseEventTerm'
      : '';
  const route = continuing.length
    ? `Re-run clinicaltrials_get_study_results with the named next offset${sameTerm} to continue, or raise ${paramNames(continuing, 'limitParam')} for a larger page.`
    : `Nothing remains past this window; re-run clinicaltrials_get_study_results with a lower ${paramNames(trimmed, 'offsetParam')}${sameTerm} to reach the rows before it.`;
  lines.push(`_Bounded: returning ${trimmed.map(formatBound).join('; ')}. ${route}_`);
}

/**
 * Render the keys of a full-mode results module, or of one outcome measure,
 * its formatter does not read, so a key ClinicalTrials.gov adds reaches
 * content[] as it reaches structuredContent. A summary projection holds only
 * keys its formatter reads.
 */
function renderUnreadKeys(module: RO, read: ReadonlySet<string>, lines: string[]): void {
  lines.push(...formatRemainingStudyFields(module, read, UNCAPPED_FIELDS));
}

/** The outcome-measure keys formatOutcomes reads, from the full and summary shapes alike. */
const OUTCOME_READ = new Set([
  'type',
  'title',
  'description',
  'populationDescription',
  'reportingStatus',
  'anticipatedPostingDate',
  'paramType',
  'dispersionType',
  'unitOfMeasure',
  'calculatePct',
  'timeFrame',
  'typeUnitsAnalyzed',
  'denomUnitsSelected',
  'groups',
  'denoms',
  'classes',
  'analyses',
  'groupCount',
  'classCount',
  'analysisCount',
  'topStats',
  'topStatsFrom',
  'topAnalysis',
]);

function formatOutcomes(outcomes: RO[], lines: string[]) {
  lines.push(`\n### Outcomes (${countLabel(outcomes.length, 'measure')})`);
  for (const o of outcomes) {
    const title = plainText(o.title) ?? 'Untitled';
    const timeFrame = plainText(o.timeFrame);
    const groupCount =
      (o.groupCount as number | undefined) ??
      (Array.isArray(o.groups) ? (o.groups as unknown[]).length : undefined);
    const classCount =
      (o.classCount as number | undefined) ??
      (Array.isArray(o.classes) ? (o.classes as unknown[]).length : undefined);
    // Summary mode only: full mode renders every analysis below instead.
    const analysisCount = o.analysisCount as number | undefined;
    const meta = [
      text(o.type),
      text(o.paramType),
      text(o.dispersionType),
      text(o.unitOfMeasure),
      groupCount != null ? countLabel(groupCount, 'group') : '',
      classCount != null ? countLabel(classCount, 'class', 'classes') : '',
      analysisCount != null ? countLabel(analysisCount, 'analysis', 'analyses') : '',
      o.reportingStatus ? `reporting: ${o.reportingStatus as string}` : '',
    ]
      .filter(Boolean)
      .join(', ');
    lines.push(
      `- **${title}**${meta ? ` (${inlineText(meta)})` : ''}${timeFrame ? ` [${timeFrame}]` : ''}`,
    );

    // Long-form prose keeps its own line and its paragraph breaks.
    const description = text(o.description);
    if (description) lines.push(`  ${description}`);
    const population = text(o.populationDescription);
    if (population) lines.push(`  Population: ${population}`);
    if (o.calculatePct != null) lines.push(`  Percentages: ${o.calculatePct ? 'yes' : 'no'}`);
    const unitsAnalyzed = plainText(o.typeUnitsAnalyzed);
    const denomUnits = plainText(o.denomUnitsSelected);
    const anticipatedPosting = text(o.anticipatedPostingDate);
    const outcomeUnits = [
      unitsAnalyzed ? `Units analyzed: ${unitsAnalyzed}` : '',
      denomUnits ? `Denominator units: ${denomUnits}` : '',
      anticipatedPosting ? `Anticipated posting: ${anticipatedPosting}` : '',
    ].filter(Boolean);
    if (outcomeUnits.length) lines.push(oneLine(`  ${outcomeUnits.join(' | ')}`));

    // The arm roster and measure-level denominators. Summary mode publishes no
    // roster, so the first call is a full-mode no-op there; denominators reach
    // both modes and `renderDenoms` reads whichever group key each shape carries.
    renderGroupRoster(o, '  ', lines);
    renderDenoms(o.denoms, '  ', lines);

    // Summary mode: the one class/category cell the handler projected, labelled
    // with the titles it came from, the shown class's own denominators, and
    // what it stands in for.
    const topStats = o.topStats as TopStat[] | undefined;
    if (topStats?.length) {
      const from = o.topStatsFrom as TopStatsProvenance | undefined;
      renderDenoms(
        from?.classDenoms,
        '  ',
        lines,
        `${inlineText(from?.classTitle) ?? 'Shown class'} denominator`,
      );
      const label = [from?.classTitle, from?.categoryTitle].filter(Boolean).join(' — ');
      const cells = topStats.map((s) => `${inlineText(s.group)}: ${cellValue(s)}`);
      lines.push(oneLine(`  ${label ? `${inlineText(label)}: ` : ''}${cells.join(' | ')}`));
      if (from?.note) lines.push(`  _${from.note}_`);
    }

    // Full mode: the complete classes → categories → measurements tree.
    renderClasses(o.classes, '  ', lines);

    // Summary mode: single condensed analysis lifted from analyses[0].
    const topAnalysis = o.topAnalysis as RO | undefined;
    if (topAnalysis) {
      const line = formatAnalysisLine(topAnalysis);
      if (line) lines.push(line);
    }

    // Full mode: render every analysis on the measure.
    for (const a of (o.analyses as Array<RO> | undefined) ?? []) {
      const line = formatAnalysisLine(a);
      if (line) lines.push(line);
    }
    renderUnreadKeys(o, OUTCOME_READ, lines);
  }
}

/**
 * A frequency threshold spelled as a number: digits with at most one `.` or `,`
 * decimal separator (`5`, `5.00`, `.5`, `0,001`), the shape of every value
 * upstream publishes but `any`. Only these read as a percentage; anything else
 * renders as written. No two quantifiers can claim the same digit, so a long
 * value that misses is rejected in one pass.
 */
const NUMERIC_THRESHOLD = /^(?:\d+(?:[.,]\d*)?|[.,]\d+)$/;

/** The adverse-events module keys formatAdverseEvents reads. */
const ADVERSE_EVENTS_READ = new Set([
  'timeFrame',
  'description',
  'frequencyThreshold',
  'allCauseMortalityComment',
  'groupCount',
  'seriousEventCount',
  'otherEventCount',
  'eventGroups',
  'topEvents',
  'seriousEvents',
  'otherEvents',
]);

/** The caller's entries as they are sent back, joined the way the filter reads them. */
function echoEntries(entries: string[]): string {
  return entries.map(formatEchoValue).join(' or ');
}

/**
 * Say what `adverseEventTerm` matched in the study, above the event groups whose
 * totals it does not touch. An empty list here is easily read as "did not
 * occur", so the line also names what the list leaves out: other events below a
 * reporting threshold, when it is a percentage above 0, and events the study
 * filed under another name than an unmatched entry.
 */
function formatEventFilter(
  { adverseEventTerm, unmatchedAdverseEventTerms, ...meta }: ResultsFilterMeta,
  threshold: string | undefined,
  lines: string[],
): void {
  if (!adverseEventTerm) return;
  const counts = [
    meta.matchedSeriousEvents != null
      ? `${meta.matchedSeriousEvents} of ${meta.totalSeriousEvents} serious`
      : '',
    meta.matchedOtherEvents != null
      ? `${meta.matchedOtherEvents} of ${meta.totalOtherEvents} other`
      : '',
  ].filter(Boolean);
  const sentences = [
    `Filtered by adverseEventTerm ${echoEntries(adverseEventTerm)}: ${counts.length ? `${counts.join(' and ')} events match` : 'the study lists no serious or other events'}.`,
    'Group totals count every event, not only the matching ones.',
    threshold && NUMERIC_THRESHOLD.test(threshold) && /[1-9]/.test(threshold)
      ? `Other events below the study’s ${threshold}% threshold are not listed.`
      : '',
  ];
  lines.push(sentences.filter(Boolean).join(' '));
  if (unmatchedAdverseEventTerms) {
    lines.push(
      `No event matched ${echoEntries(unmatchedAdverseEventTerms)}: terms are matched as the study reported them, with no synonym lookup.`,
    );
  }
}

function formatAdverseEvents(ae: RO, meta: ResultsFilterMeta, lines: string[]) {
  lines.push('\n### Adverse Events');
  const timeFrame = plainText(ae.timeFrame);
  if (timeFrame) lines.push(`Assessment period: ${timeFrame}`);
  const description = text(ae.description);
  if (description) lines.push(description);
  const threshold = oneLine(text(ae.frequencyThreshold));
  if (threshold) {
    const percent = NUMERIC_THRESHOLD.test(threshold) ? '%' : '';
    lines.push(`Frequency threshold: ${inlineText(threshold)}${percent}`);
  }
  const mortality = oneLine(text(ae.allCauseMortalityComment));
  if (mortality) lines.push(`All-cause mortality: ${mortality}`);
  formatEventFilter(meta, threshold, lines);

  // Summary shape — counts, the roster with each group's totals, and the ranked
  // top-events view keyed against it; no raw event arrays. Detected on the
  // summarizer's own keys, so a full module that happens to publish no events
  // still takes the full path and renders its event groups.
  if ('groupCount' in ae || 'seriousEventCount' in ae || 'otherEventCount' in ae) {
    const parts = [
      ae.groupCount != null ? countLabel(ae.groupCount, 'group') : '',
      ae.seriousEventCount != null ? countLabel(ae.seriousEventCount, 'serious event') : '',
      ae.otherEventCount != null ? countLabel(ae.otherEventCount, 'other event') : '',
    ].filter(Boolean);
    if (parts.length) lines.push(parts.join(' | '));
    renderGroupRoster(ae, '', lines, 'Event Groups');
    const topEvents = ae.topEvents as Array<RO> | undefined;
    if (topEvents?.length) {
      lines.push(
        `\n**Most frequent ${meta.adverseEventTerm ? 'matching events' : 'events'}** (top ${topEvents.length} by participants affected in any one event group; affected/at risk per group)`,
      );
      for (const ev of topEvents) {
        const organSystem = plainText(ev.organSystem);
        const sys = organSystem ? ` _(${organSystem})_` : '';
        const cells = ((ev.byGroup as Array<RO> | undefined) ?? [])
          .map((s) => `${cellGroup(s.groupId)}: ${eventCounts(s.numAffected, s.numAtRisk)}`)
          .join(' | ');
        const term = plainText(ev.term) ?? 'Unspecified';
        lines.push(`- ${term}${sys} [${ev.kind}]${cells ? ` — ${cells}` : ''}`);
      }
    }
    return;
  }

  // Full shape — every event group, event, and per-group stat the handler
  // returned. Payload control is summary mode (which condenses per item), never
  // a format()-side cap or a per-event field subset (channel parity).
  renderGroupRoster(ae, '', lines, 'Event Groups');

  const renderEvents = (label: string, events: RO[]) => {
    lines.push(`\n**${label}** (${events.length})`);
    for (const ev of events) {
      const meta = [
        plainText(ev.organSystem),
        plainText(ev.sourceVocabulary),
        text(ev.assessmentType),
      ].filter(Boolean);
      const statStr = ((ev.stats as Array<RO> | undefined) ?? [])
        .map((s) => {
          const events_ = s.numEvents != null ? ` (${s.numEvents} events)` : '';
          return `${cellGroup(s.groupId)}: ${eventCounts(s.numAffected, s.numAtRisk)}${events_}`;
        })
        .join(', ');
      lines.push(
        oneLine(
          `- ${plainText(ev.term) ?? 'Unspecified'}${meta.length ? ` _(${meta.join(' | ')})_` : ''}${statStr ? ` — ${statStr}` : ''}`,
        ),
      );
      const notes = text(ev.notes);
      if (notes) lines.push(`  ${notes}`);
    }
  };

  const serious = ae.seriousEvents as Array<RO> | undefined;
  const other = ae.otherEvents as Array<RO> | undefined;
  if (serious?.length) renderEvents('Serious Events', serious);
  if (other?.length) renderEvents('Other Events', other);
  renderUnreadKeys(ae, ADVERSE_EVENTS_READ, lines);
}

/** The participant-flow module keys formatParticipantFlow reads. */
const PARTICIPANT_FLOW_READ = new Set([
  'groupCount',
  'periodCount',
  'recruitmentDetails',
  'preAssignmentDetails',
  'typeUnitsAnalyzed',
  'groups',
  'periods',
]);

function formatParticipantFlow(pf: RO, lines: string[]) {
  lines.push('\n### Participant Flow');

  // Summary shape — its counts lead, then its roster and milestones take the
  // full-mode path below, which renders them as it renders a full module's. The
  // summary carries none of the prose, comments, units, or drop/withdraw rows,
  // so those lines are absent rather than branched around.
  if ('groupCount' in pf || 'periodCount' in pf) {
    const parts = [
      pf.groupCount != null ? countLabel(pf.groupCount, 'group') : '',
      pf.periodCount != null ? countLabel(pf.periodCount, 'period') : '',
    ].filter(Boolean);
    if (parts.length) lines.push(parts.join(' | '));
  }

  // Recruitment context, the arm roster, then per-period milestones.
  const recruitment = text(pf.recruitmentDetails);
  if (recruitment) lines.push(`Recruitment: ${recruitment}`);
  const preAssignment = text(pf.preAssignmentDetails);
  if (preAssignment) lines.push(`Pre-assignment: ${preAssignment}`);
  const unitsAnalyzed = plainText(pf.typeUnitsAnalyzed);
  if (unitsAnalyzed) lines.push(`Units analyzed: ${unitsAnalyzed}`);
  renderGroupRoster(pf, '', lines);

  for (const period of (pf.periods as Array<RO> | undefined) ?? []) {
    const periodTitle = plainText(period.title);
    if (periodTitle) lines.push(`\n**${periodTitle}**`);
    for (const ms of (period.milestones as Array<RO> | undefined) ?? []) {
      const achStr = countsByGroup(ms.achievements);
      const msComment = text(ms.comment);
      lines.push(
        oneLine(
          `- **${plainText(ms.type) ?? 'Milestone'}**: ${achStr}${msComment ? ` — ${msComment}` : ''}`,
        ),
      );
    }

    for (const d of (period.dropWithdraws as Array<RO> | undefined) ?? []) {
      const rStr = countsByGroup(d.reasons);
      const dComment = text(d.comment);
      lines.push(
        oneLine(
          `- Drop/Withdraw — ${plainText(d.type) ?? 'reason'}: ${rStr}${dComment ? ` — ${dComment}` : ''}`,
        ),
      );
    }
  }
  renderUnreadKeys(pf, PARTICIPANT_FLOW_READ, lines);
}

/** The baseline-characteristics module keys formatBaseline reads. */
const BASELINE_READ = new Set([
  'groupCount',
  'measureCount',
  'measures',
  'populationDescription',
  'typeUnitsAnalyzed',
  'groups',
  'denoms',
]);

function formatBaseline(bl: RO, lines: string[]) {
  lines.push('\n### Baseline Characteristics');
  const measures = bl.measures as Array<RO> | undefined;

  // Summary shape — counts plus each measure's identifying metadata.
  if ('groupCount' in bl || 'measureCount' in bl) {
    const parts = [
      bl.groupCount != null ? countLabel(bl.groupCount, 'group') : '',
      bl.measureCount != null ? countLabel(bl.measureCount, 'measure') : '',
    ].filter(Boolean);
    if (parts.length) lines.push(parts.join(' | '));
    for (const m of measures ?? []) {
      const meta = [text(m.paramType), text(m.unitOfMeasure)].filter(Boolean).join(', ');
      lines.push(`- ${plainText(m.title) ?? 'Measure'}${meta ? ` (${inlineText(meta)})` : ''}`);
    }
    return;
  }

  // Full shape — population context, the arm roster, then every measure's tree.
  const population = text(bl.populationDescription);
  if (population) lines.push(`Population: ${population}`);
  const unitsAnalyzed = plainText(bl.typeUnitsAnalyzed);
  if (unitsAnalyzed) lines.push(`Units analyzed: ${unitsAnalyzed}`);
  renderGroupRoster(bl, '', lines);
  renderDenoms(bl.denoms, '', lines);

  for (const m of measures ?? []) {
    const title = plainText(m.title) ?? 'Measure';
    const unit = plainText(m.unitOfMeasure);
    const desc = [text(m.paramType), text(m.dispersionType)].filter(Boolean).join(', ');
    lines.push(oneLine(`- **${title}**${unit ? ` (${unit})` : ''}${desc ? ` [${desc}]` : ''}`));
    const mDescription = text(m.description);
    if (mDescription) lines.push(`  ${mDescription}`);
    const mPopulation = text(m.populationDescription);
    if (mPopulation) lines.push(`  Population: ${mPopulation}`);
    if (m.calculatePct != null) lines.push(`  Percentages: ${m.calculatePct ? 'yes' : 'no'}`);
    const denomUnits = plainText(m.denomUnitsSelected);
    if (denomUnits) lines.push(`  Denominator units: ${denomUnits}`);
    renderDenoms(m.denoms, '  ', lines);
    renderClasses(m.classes, '  ', lines);
  }
  renderUnreadKeys(bl, BASELINE_READ, lines);
}

/** The more-info module keys formatMoreInfo reads. */
const MORE_INFO_READ = new Set(['limitationsAndCaveats', 'certainAgreement', 'pointOfContact']);

function formatMoreInfo(mi: RO, lines: string[]) {
  // Header is unconditional, matching the sibling section renderers, so a module
  // holding only keys renderUnreadKeys dumps still renders under its heading.
  lines.push('\n### More Info');
  const lim = mi.limitationsAndCaveats as { description?: string } | undefined;
  const agr = mi.certainAgreement as RO | undefined;
  const poc = mi.pointOfContact as RO | undefined;
  if (lim?.description) lines.push(`**Limitations & Caveats:** ${lim.description}`);
  if (agr) {
    const parts = [
      agr.restrictiveAgreement != null
        ? `Restrictive agreement: ${agr.restrictiveAgreement ? 'yes' : 'no'}`
        : '',
      agr.restrictionType ? `Type: ${agr.restrictionType as string}` : '',
      agr.piSponsorEmployee != null
        ? `PI is sponsor employee: ${agr.piSponsorEmployee ? 'yes' : 'no'}`
        : '',
    ].filter(Boolean);
    if (parts.length) lines.push(oneLine(`**Certain Agreement:** ${parts.join(' | ')}`));
    if (agr.otherDetails) lines.push(`  ${agr.otherDetails as string}`);
  }
  if (poc) {
    const phone = contactPhone(poc as StudyContact);
    const parts = [
      plainText(poc.title),
      plainText(poc.organization),
      plainText(poc.email),
      phone,
    ].filter(Boolean);
    if (parts.length) lines.push(`**Point of Contact:** ${parts.join(' | ')}`);
  }
  renderUnreadKeys(mi, MORE_INFO_READ, lines);
}

/** One journal article a study's record lists as reporting its results. */
interface ResultPublication {
  citation?: string;
  pmid?: string;
  retractions?: Array<{ pmid?: string; source?: string }>;
}

/**
 * A study's RESULT references, in upstream order, each with whichever of its
 * PMID, citation, and retraction notices the record holds — a reference with
 * no PMID keeps its citation alone. BACKGROUND references are left out, and so
 * are DERIVED ones, which the registry indexes by NCT number on its own rather
 * than the study labelling them results. Read from
 * `protocolSection.referencesModule`, which the batch projection and the whole
 * single-study record both carry.
 */
function resultPublicationsOf(study: RawStudyShape): ResultPublication[] {
  return (study.protocolSection?.referencesModule?.references ?? [])
    .filter((ref) => ref.type === 'RESULT')
    .map(({ citation, pmid, retractions }) => ({
      ...(pmid ? { pmid } : {}),
      ...(citation ? { citation } : {}),
      ...(retractions?.length
        ? {
            retractions: retractions.map((r) => ({
              ...(r.pmid ? { pmid: r.pmid } : {}),
              ...(r.source ? { source: r.source } : {}),
            })),
          }
        : {}),
    }));
}

export const getStudyResults = tool('clinicaltrials_get_study_results', {
  description: `Fetch clinical trial results data from ClinicalTrials.gov for completed studies — outcome measures with statistics, adverse events, participant flow, baseline characteristics, and results metadata (limitations & caveats, certain-agreement disclosure restrictions, results point of contact). Posted results exist only for studies where hasResults is true; the entry for a study without them names, in resultPublications, the journal articles its record lists as reporting its results (RESULT references, with PMID and citation), when it lists any. Use clinicaltrials_search_studies first to find studies with results. For one event across studies, adverseEventTerm keeps only the adverse events naming it, such as "pancreatitis". Each call fetches up to ${NCT_IDS_PER_CALL} distinct NCT IDs and returns any further IDs in deferredNctIds for a follow-up call. A results-rich record can exceed 500KB per study in full mode — bound it with summary=true, narrower sections, or the outcomeLimit / adverseEventLimit caps; outcomeLimit / outcomeOffset also page summarized outcomes. A bounded list is resumable: outcomeOffset / seriousEventOffset / otherEventOffset start the next window, and each study's filtersApplied reports what was trimmed and the next offset for every list left short. A previous (alias) NCT ID resolves to its canonical study, named in canonicalNctId.`,
  annotations: {
    readOnlyHint: true,
    idempotentHint: true,
    openWorldHint: true,
  },

  errors: [
    {
      reason: 'blank_value',
      code: JsonRpcErrorCode.ValidationError,
      when: 'A parameter was supplied with a blank, whitespace-only, or empty-list value, or adverseEventTerm with an entry holding no letter or digit. An exact empty string for adverseEventTerm or sections is not blank: it reads as omitted.',
      recovery: RECOVERY_HINTS.blank_value,
    },
    {
      reason: 'filter_not_applicable',
      code: JsonRpcErrorCode.ValidationError,
      when: 'adverseEventTerm was supplied with a sections filter that excludes adverseEvents, the one section it filters.',
      recovery:
        'Add adverseEvents to sections, or send it alone to get only the matching events; to keep the sections as they are, drop adverseEventTerm.',
    },
    {
      reason: 'offset_not_applicable',
      code: JsonRpcErrorCode.ValidationError,
      when: 'An offset was supplied for a list this call does not return as a window — an adverse-event offset in summary mode, which ranks the whole event list into topEvents, or any offset whose own section the sections filter excludes.',
      recovery:
        'Drop the offset, or re-run with the offset’s own section named in sections — outcomes for outcomeOffset, adverseEvents for seriousEventOffset and otherEventOffset — and, for an event offset, summary: false.',
    },
    {
      reason: 'rate_limited',
      code: JsonRpcErrorCode.RateLimited,
      when: 'ClinicalTrials.gov answered the last attempt with HTTP 429, and no other could follow: the retries were spent, the call’s time budget ran out, or this server’s own request queue had no place in time.',
      recovery: RECOVERY_HINTS.rate_limited,
      retryable: true,
    },
    {
      reason: 'request_queue_full',
      code: JsonRpcErrorCode.RateLimited,
      when: 'This server’s own request queue had no place within the call’s time budget for a batch request (the first, or one re-sent without a refused ID) or a per-ID fetch, so that request was not sent.',
      recovery: RECOVERY_HINTS.request_queue_full,
      retryable: true,
      thrownBy: 'service',
    },
    {
      reason: 'retry_deadline_exceeded',
      code: JsonRpcErrorCode.Timeout,
      when: 'ClinicalTrials.gov did not answer within the call’s time budget, which covers every request, retry, and wait the call makes — the batch, any batch re-sent without a refused ID, and any per-ID fetches share it — or too little of that budget was left to send the next request.',
      recovery: RECOVERY_HINTS.retry_deadline_exceeded,
      retryable: true,
      thrownBy: 'service',
    },
    {
      reason: 'upstream_timeout',
      code: JsonRpcErrorCode.Timeout,
      when: 'ClinicalTrials.gov answered the last attempt of a batch request (the first, or one re-sent without a refused ID) or of a per-ID fetch with HTTP 504 (gateway timeout) or 408 (request timeout), or sent no answer to it within the per-attempt timeout, and no other could follow: the retries were spent, or this server’s own request queue had no place for another within the call’s time budget.',
      recovery: RECOVERY_HINTS.upstream_timeout,
      retryable: true,
      thrownBy: 'service',
    },
    {
      reason: 'upstream_unavailable',
      code: JsonRpcErrorCode.ServiceUnavailable,
      when: 'The last attempt of a batch request (the first, or one re-sent without a refused ID) or of a per-ID fetch failed on ClinicalTrials.gov’s side — HTTP 500, 502, or 503, a dropped connection or one the network gave up opening, or a 200 body that is not the JSON the route serves (an HTML page, unparseable text, the wrong shape) — and no other could follow: the retries were spent, or this server’s own request queue had no place for another within the call’s time budget. Also when ClinicalTrials.gov answered that request with another 5xx, such as 505, or the connection was refused or its host name did not resolve, none of which is retried.',
      recovery: RECOVERY_HINTS.upstream_unavailable,
      retryable: true,
      thrownBy: 'service',
    },
    {
      reason: 'upstream_rejected',
      code: JsonRpcErrorCode.ServiceUnavailable,
      when: 'ClinicalTrials.gov refused a batch request (the first, or one re-sent without a refused ID) or a per-ID fetch with a status its API does not use for a bad query — HTTP 501, a 3xx, or a 4xx such as 401, 403, or 410 — or answered it with an HTML error page in place of its own 404.',
      recovery: RECOVERY_HINTS.upstream_rejected,
      retryable: false,
      thrownBy: 'service',
    },
  ],

  // clinicaltrials_get_study_record's spelling of the same key.
  inputAliases: { nctId: 'nctIds' },

  input: z
    .object({
      nctIds: z
        .union([
          nctIdSchema.describe('A single NCT ID.'),
          z
            .array(nctIdSchema)
            .meta({ maxItems: NCT_ID_ENTRY_CEILING })
            .describe(
              `Multiple NCT IDs, at most ${NCT_ID_ENTRY_CEILING} entries counting repeats.`,
            ),
        ])
        .describe(
          `One or more NCT IDs — an empty list is rejected, and a repeated ID collapses to one results entry in first-occurrence order. A call fetches the first ${NCT_IDS_PER_CALL} distinct IDs; any further distinct IDs come back unfetched in deferredNctIds, in first-occurrence order, for a follow-up call. A list over ${NCT_ID_ENTRY_CEILING} entries, repeats included, is rejected. E.g., "NCT12345678" or ["NCT12345678", "NCT87654321"]. Use summary=true for large batches to avoid large payloads.`,
        ),
      sections: z
        .union([
          z.enum(VALID_SECTIONS).describe('A single section name.'),
          z.array(z.enum(VALID_SECTIONS)).describe('Multiple section names.'),
        ])
        .optional()
        .describe(
          `Filter which sections to return. Values: outcomes, adverseEvents, participantFlow, baseline, moreInfo. Omit for all sections — an empty list is rejected, not treated as omission.`,
        ),
      summary: z
        .boolean()
        .default(false)
        .describe(
          'Return condensed summaries instead of full data. Full mode renders every row and field on both output channels, so a large results set can exceed 500KB per study; summary mode typically cuts that to a few KB, scaling with the measure count and the participant flow’s groups × periods rather than to a fixed ceiling. An outcome summary keeps the title, type, timeframe, paramType, dispersionType, unit, group/class/analysis counts, per-group denominators, a top-line projection of a single class/category cell — labelled with the class and category titles it came from, that class’s own denominators, and a count of the siblings it omits — and the first statistical analysis with its group description and compared groups named by title. The measurements outside that cell and the remaining analyses are dropped; re-run with summary=false to reach them. An adverse-event summary keeps each event group’s death, serious, and other totals beside the ranked topEvents; a participant-flow summary keeps the group roster and every period’s milestones with per-group counts, leaving milestone comments and drop/withdraw reasons to full mode. outcomeLimit / outcomeOffset page the summarized outcome list as they page full mode; the adverse-event bounds do not apply here, since topEvents ranks the whole event list, or every event adverseEventTerm keeps. For a middle ground, keep full mode and cap the two lists that carry the bulk with outcomeLimit / adverseEventLimit.',
        ),
      adverseEventTerm: z
        .union([
          z.string().describe('A single term.'),
          z
            .array(z.string())
            .meta({ maxItems: EVENT_TERM_ENTRY_CEILING })
            .describe(`Several terms joined with OR, at most ${EVENT_TERM_ENTRY_CEILING} entries.`),
        ])
        .optional()
        .describe(
          'Keep only the serious and other adverse events whose term or organ system contains this text, or any entry of a list, e.g. "pancreatitis" or ["pancreatitis", "cholelithiasis"]. Case and accents are ignored, punctuation reads as a space, British and American spellings find each other (diarrhea finds Diarrhoea), and the singular and plural of a word match each other when the plural is regular or of a word in -sis (seizures finds Seizure, metastasis finds Metastases to bone). A plural entry finds the singular only at the end of a word, so cysts finds Ovarian cyst but not Cystitis; cyst finds both. An entry of three characters or fewer matches whole words only, so MI does not match Anaemia, and so does a first or last word of one or two, so "hepatitis A" does not match Hepatitis acute. Terms are matched as the study reported them, with no synonym lookup: "heart attack" does not find Myocardial infarction, so list the names an event may go by. A comma does not split an entry. Applied to every study before adverseEventLimit and the event offsets, which then page the matching events, and before the topEvents ranking in summary mode. The event groups with their totals, timeFrame, and frequencyThreshold come back unfiltered, as does every other section, so pair it with sections: ["adverseEvents"]. filtersApplied reports how many events matched and which entries matched none. Omit for every event. Rejected when sections excludes adverseEvents.',
        ),
      outcomeLimit: z
        .number()
        .int()
        .min(1)
        .optional()
        .describe(
          'Optional cap on the number of outcome measures returned per study, taken in the order ClinicalTrials.gov publishes them. Omit for no cap (every measure); a limit at or past the list length returns the whole list. Applies in both modes: each surviving measure keeps its complete groups/classes/measurements/analyses tree in full mode, or its whole summary projection with summary: true. Upstream total preserved in filtersApplied.totalOutcomes only when the cap trims the list.',
        ),
      adverseEventLimit: z
        .number()
        .int()
        .min(1)
        .optional()
        .describe(
          'Optional cap on the number of serious and other adverse events returned per study, applied to each list separately in upstream order — to its matching events when adverseEventTerm is given. Omit for no cap (every event); a limit at or past a list’s length returns that whole list. Applies to full mode only — summary mode already ranks the top 20 by the most participants affected in any one event group. Event groups are never capped. Upstream totals are in filtersApplied.totalSeriousEvents / totalOtherEvents when the cap trims a list or adverseEventTerm is given.',
        ),
      outcomeOffset: z
        .number()
        .int()
        .min(0)
        .optional()
        .describe(
          'Optional index of the first outcome measure to return, in the order ClinicalTrials.gov publishes them. Omit or 0 to start at the first. Pair with outcomeLimit to page a long list: each response reports filtersApplied.nextOutcomeOffset for the study, and the list is exhausted when that field is absent. Applied to every study in the call. An offset at or past the end returns an empty list with filtersApplied.totalOutcomes stating the upstream length, not an error. Works in summary mode too, paging the summarized measures. Rejected when sections excludes outcomes.',
        ),
      seriousEventOffset: z
        .number()
        .int()
        .min(0)
        .optional()
        .describe(
          'Optional index of the first serious adverse event to return, in upstream order; with adverseEventTerm, an index into the matching events, so keep the same filter while paging. Omit or 0 to start at the first. Pages independently of otherEventOffset — the two lists have uncorrelated lengths — and pairs with adverseEventLimit, which bounds each list separately. Continue from filtersApplied.nextSeriousEventOffset until that field is absent. Applied to every study in the call. Rejected with summary: true or when sections excludes adverseEvents.',
        ),
      otherEventOffset: z
        .number()
        .int()
        .min(0)
        .optional()
        .describe(
          'Optional index of the first other (non-serious) adverse event to return, in upstream order; with adverseEventTerm, an index into the matching events, so keep the same filter while paging. Omit or 0 to start at the first. Pages independently of seriousEventOffset and pairs with adverseEventLimit. Continue from filtersApplied.nextOtherEventOffset until that field is absent. Applied to every study in the call. Rejected with summary: true or when sections excludes adverseEvents.',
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
        message: `nctIds: Too big: expected at most ${NCT_ID_ENTRY_CEILING} entries, repeats included (received ${nctIds.length}). Each call fetches the first ${NCT_IDS_PER_CALL} distinct IDs; send a longer list across several calls.`,
      });
    })
    .check((ctx) => {
      const entries = toArray(ctx.value.adverseEventTerm);
      if (!entries || entries.length <= EVENT_TERM_ENTRY_CEILING) return;
      ctx.issues.push({
        code: 'too_big',
        origin: 'array',
        maximum: EVENT_TERM_ENTRY_CEILING,
        inclusive: true,
        input: entries,
        path: [],
        message: `adverseEventTerm: Too big: expected at most ${EVENT_TERM_ENTRY_CEILING} entries (received ${entries.length}). Send a longer list across several calls.`,
      });
    }),

  output: z.object({
    results: z
      .array(
        z
          .object({
            nctId: z
              .string()
              .describe(
                'The NCT identifier as requested, trimmed and uppercased. When it is a previous (alias) ID, ClinicalTrials.gov answers with the canonical record and canonicalNctId names it.',
              ),
            canonicalNctId: z
              .string()
              .optional()
              .describe(
                'The canonical NCT identifier of the study that answered — present only when the requested nctId is a previous (alias) ID pointing at a different record. Absent means nctId is already canonical. Requesting an alias and its own canonical ID together returns one entry per requested ID, both carrying the same study.',
              ),
            title: z.string().describe('Study title.'),
            hasResults: z.boolean().describe('Whether study has posted results.'),
            resultPublications: z
              .array(
                z
                  .object({
                    pmid: z
                      .string()
                      .optional()
                      .describe('PubMed ID of the article — absent when the record lists none.'),
                    citation: z
                      .string()
                      .optional()
                      .describe('The citation as the record gives it.'),
                    retractions: z
                      .array(
                        z
                          .object({
                            pmid: z
                              .string()
                              .optional()
                              .describe('PubMed ID of the retraction notice.'),
                            source: z
                              .string()
                              .optional()
                              .describe('Where the retraction notice was published.'),
                          })
                          .describe('One retraction notice for the article.'),
                      )
                      .optional()
                      .describe(
                        'Retraction notices the record links to the article — absent when it has none.',
                      ),
                  })
                  .describe('One RESULT reference of the study record.'),
              )
              .optional()
              .describe(
                'Journal articles the study record lists as reporting its results (its references of type RESULT), in registry order and uncapped — present only when hasResults is false and the record lists at least one. BACKGROUND and DERIVED references are not included; clinicaltrials_get_study_record lists every reference.',
              ),
            outcomes: z
              .array(z.record(z.string(), z.unknown()))
              .optional()
              .describe(
                'Outcome measures with per-group statistics. Summary mode (compact): type, title, timeFrame, paramType, dispersionType, unitOfMeasure, groupCount / classCount, analysisCount (how many analyses the measure carries, when it has any), denoms (the whole measure’s per-group denominators keyed by group title), topStats (the per-group cells of one class/category — each carrying the upstream value verbatim, including an NA/NR sentinel, plus spread, lowerLimit/upperLimit, and the record’s own comment when present), topStatsFrom (classTitle / categoryTitle naming where that cell came from, classDenoms — that class’s own denominators, shaped like denoms, when upstream publishes them — omittedClasses / omittedCategories counts, and a note pointing at summary=false when siblings were dropped), and topAnalysis (statisticalMethod, pValue, paramType/Value, ciPctValue/Lower/Upper, nonInferiorityType, groupDescription naming the subgroup or comparison, groupIds, and groups — the compared groups’ titles in groupIds order — lifted from analyses[0]) when present. Every summary field is resolved per measure. Full mode (default): adds raw groups, classes, categories, measurements, and analyses arrays.',
              ),
            adverseEvents: z
              .record(z.string(), z.unknown())
              .optional()
              .describe(
                'Adverse events. Summary mode: timeFrame, frequencyThreshold, groupCount, seriousEventCount, otherEventCount, eventGroups (each event group’s id, title, and whole-study totals — deathsNumAffected / deathsNumAtRisk, seriousNumAffected / seriousNumAtRisk, otherNumAffected / otherNumAtRisk — as upstream sends them; a total the study does not publish is absent, not 0), plus topEvents — up to 20 events ranked by the most participants affected in any one event group, each with term, organSystem, kind, and byGroup (one row per reported group stat, with groupId referencing eventGroups and numAffected and numAtRisk each present only when reported. A ? in either position means the count is unavailable). Counts are never pooled across groups: groups can overlap (a crossover or second-course group re-counts participants of its parent arm), so compare arms row by row. Full mode: frequencyThreshold, eventGroups with descriptions and per-group totals, plus seriousEvents and otherEvents with per-event term and per-group affected/at-risk stats. With adverseEventTerm, seriousEvents, otherEvents, and topEvents hold the matching events only; the event counts and every group total still count all of the study’s events. frequencyThreshold, in either mode, is the reporting threshold as upstream sends it: other (non-serious) events are listed only when their frequency reaches it, so an other event the study does not list may still have occurred below it. "0" lists every event. Usually a percentage ("5", "0"), occasionally text ("any"); absent when the study publishes none.',
              ),
            participantFlow: z
              .record(z.string(), z.unknown())
              .optional()
              .describe(
                'Participant flow milestones and drop-outs. Summary mode: groupCount, periodCount, groups (id and title of each flow group), and periods — each with its title and every milestone in upstream order as { type, achievements: [{ groupId, numSubjects }] }, numSubjects verbatim as upstream sends it (a string); resolve groupId against groups. Full mode: the whole module — adds recruitment and pre-assignment details, group descriptions, milestone and achievement comments, numUnits, and each period’s dropWithdraws.',
              ),
            baseline: z
              .record(z.string(), z.unknown())
              .optional()
              .describe(
                'Baseline characteristics. Summary mode: groupCount, measureCount, and measures (title, paramType, unitOfMeasure). Full mode: adds groups and measures with per-group classes/categories/measurements.',
              ),
            moreInfo: z
              .record(z.string(), z.unknown())
              .optional()
              .describe(
                'Results metadata from moreInfoModule. Summary mode: limitationsAndCaveats, certainAgreement flags (piSponsorEmployee, restrictiveAgreement, restrictionType), and pointOfContact. Full mode: adds certainAgreement.otherDetails.',
              ),
            filtersApplied: z
              .object({
                adverseEventTerm: z
                  .array(z.string())
                  .optional()
                  .describe(
                    'The adverseEventTerm entries applied, repeats dropped — present on each study with an adverse-events module when the input was given, whether or not anything matched.',
                  ),
                matchedSeriousEvents: z
                  .number()
                  .int()
                  .optional()
                  .describe(
                    'Serious adverse events that match adverseEventTerm, before any limit or offset. Present with adverseEventTerm when the study publishes a serious event list.',
                  ),
                matchedOtherEvents: z
                  .number()
                  .int()
                  .optional()
                  .describe(
                    'Other adverse events that match adverseEventTerm, before any limit or offset. Present with adverseEventTerm when the study publishes an other event list.',
                  ),
                unmatchedAdverseEventTerms: z
                  .array(z.string())
                  .optional()
                  .describe(
                    'The adverseEventTerm entries that matched no listed event of this study. The event may be reported under another name, or, for an other event, left out below frequencyThreshold. Absent when every entry matched.',
                  ),
                totalOutcomes: z
                  .number()
                  .int()
                  .optional()
                  .describe('Upstream outcome measure count, before the bounds trimmed the list.'),
                outcomeLimit: z
                  .number()
                  .int()
                  .optional()
                  .describe(
                    'Echo of the outcomeLimit input — present only when the cap cut measures off the end of the window.',
                  ),
                outcomeOffset: z
                  .number()
                  .int()
                  .optional()
                  .describe(
                    'Echo of the outcomeOffset input — present only when it skipped measures before the window.',
                  ),
                nextOutcomeOffset: z
                  .number()
                  .int()
                  .optional()
                  .describe(
                    'The outcomeOffset to request next for this study — present only when measures remain past the window. Absent means this study’s outcome list is exhausted.',
                  ),
                totalSeriousEvents: z
                  .number()
                  .int()
                  .optional()
                  .describe(
                    'Upstream serious adverse event count, before adverseEventTerm or the bounds trimmed the list.',
                  ),
                totalOtherEvents: z
                  .number()
                  .int()
                  .optional()
                  .describe(
                    'Upstream other adverse event count, before adverseEventTerm or the bounds trimmed the list.',
                  ),
                adverseEventLimit: z
                  .number()
                  .int()
                  .optional()
                  .describe(
                    'Echo of the adverseEventLimit input — present only when the cap cut events off the end of a window. Which list it cut is named by that list’s own next offset.',
                  ),
                seriousEventOffset: z
                  .number()
                  .int()
                  .optional()
                  .describe(
                    'Echo of the seriousEventOffset input — present only when it skipped events before the window.',
                  ),
                nextSeriousEventOffset: z
                  .number()
                  .int()
                  .optional()
                  .describe(
                    'The seriousEventOffset to request next for this study — present only when serious events remain past the window. Absent means this study’s serious event list is exhausted.',
                  ),
                otherEventOffset: z
                  .number()
                  .int()
                  .optional()
                  .describe(
                    'Echo of the otherEventOffset input — present only when it skipped events before the window.',
                  ),
                nextOtherEventOffset: z
                  .number()
                  .int()
                  .optional()
                  .describe(
                    'The otherEventOffset to request next for this study — present only when other events remain past the window. Absent means this study’s other event list is exhausted.',
                  ),
              })
              .optional()
              .describe(
                'What adverseEventTerm matched on this study, and what the outcomeLimit / adverseEventLimit caps and the outcomeOffset / seriousEventOffset / otherEventOffset offsets trimmed, plus the next offset for each list left short. In summary mode only adverseEventTerm and the outcome bounds apply. Present when adverseEventTerm was applied or a bound actually reduced a list — a window that started at zero and reached the end trimmed nothing. Absent means the payload is the complete upstream set for the requested sections. Offsets apply uniformly to every study in the call, so continuation is reported per study: each exhausts its lists at a different index.',
              ),
          })
          .describe('Extracted results for one study.'),
      )
      .describe('Results per study.'),
    studiesWithoutResults: z
      .array(z.string())
      .optional()
      .describe(
        'NCT IDs of the studies with no results posted to ClinicalTrials.gov. Each still has its entry in results, carrying resultPublications when its record lists any.',
      ),
    fetchErrors: z
      .array(
        z
          .object({
            nctId: z.string().describe('NCT ID.'),
            error: z.string().describe('Error message.'),
          })
          .describe('A single fetch error.'),
      )
      .optional()
      .describe(
        'Requested NCT IDs with no study on ClinicalTrials.gov, in requested order: absent from the batch answer, refused by the batch as malformed (the batch is then re-sent without them), or refused as not found when fetched one by one. Any other failure ends the call with its own error and never lands here.',
      ),
    deferredNctIds: z
      .array(z.string())
      .optional()
      .describe(
        `Requested NCT IDs past the per-call cap of ${NCT_IDS_PER_CALL} distinct IDs, normalized and deduplicated, in first-occurrence order. Not fetched — pass them as nctIds in a follow-up call. Absent when every requested ID was processed.`,
      ),
    truncated: z
      .boolean()
      .optional()
      .describe(
        'True when a bound — a cap or an offset — trimmed a list on at least one study; absent when none did. Events adverseEventTerm leaves out do not count as trimmed. Which study, which list, and where to resume is named in that study’s filtersApplied.',
      ),
  }),

  async handler(input, ctx) {
    // Deduplicated on the requested ID, first occurrence winning: the same ID
    // twice named one study once, and answering it with two byte-identical
    // entries spent the caller's payload on a copy. An alias and its own
    // canonical ID stay distinct here — they are different requested IDs, and
    // each gets its own entry even though upstream returns one record.
    const distinctIds = [...new Set(toArray(input.nctIds))];
    // The per-call cap counts distinct IDs, so it applies after the dedupe; the
    // rest are named back, unfetched, rather than rejected.
    const nctIds = distinctIds.slice(0, NCT_IDS_PER_CALL);
    const deferredNctIds = distinctIds.slice(NCT_IDS_PER_CALL);
    const requestedSections = input.sections
      ? Array.isArray(input.sections)
        ? input.sections
        : [input.sections]
      : undefined;
    // `||`: a form-driven client sends '' for a field left empty, so it reads as omitted (#233).
    const requestedTerms = toArray(input.adverseEventTerm || undefined);
    // An empty list is a supplied blank, not omission, and each arm answers it
    // with a different silent wrong answer: an empty `nctIds` runs the per-ID
    // loop zero times and reports `{ results: [] }` as a success, while `[]` is
    // truthy so a length-blind sections ternary takes the explicit-sections
    // branch with nothing in it and returns a study stripped of every results
    // module. Judged here rather than at the schema — a schema-only rejection
    // runs before the handler and surfaces as a bare -32602 with no reason and
    // no recovery hint.
    const blankParam = firstBlankListParam({
      nctIds,
      sections: requestedSections,
      adverseEventTerm: requestedTerms,
    });
    if (blankParam) {
      throw ctx.fail('blank_value', blankValueMessage(blankParam), { param: blankParam });
    }
    // Contained in every event text once folded, so it would keep them all.
    const unmatchable = requestedTerms?.find((entry) => !hasMatchableText(entry));
    if (unmatchable !== undefined) {
      throw ctx.fail(
        'blank_value',
        `Parameter 'adverseEventTerm' was supplied with the entry '${unmatchable}', which holds no letter or digit to match an event on.`,
        {
          param: 'adverseEventTerm',
          value: unmatchable,
          recovery: {
            hint: 'Give every adverseEventTerm entry at least one letter or digit, such as "pancreatitis", or omit the parameter to get every event.',
          },
        },
      );
    }
    const adverseEventTerm = requestedTerms && [...new Set(requestedTerms)];
    const sections: Section[] = requestedSections ?? [...VALID_SECTIONS];

    // Answered rather than ignored: a response with no word on the filter would
    // leave the caller thinking no event matched.
    if (adverseEventTerm && !sections.includes('adverseEvents')) {
      throw ctx.fail(
        'filter_not_applicable',
        `Parameter 'adverseEventTerm' filters the 'adverseEvents' section, which this call's sections filter excludes.`,
        { param: 'adverseEventTerm', section: 'adverseEvents' },
      );
    }

    // An offset the call cannot honor is answered, not swallowed. Summary mode
    // ranks the whole adverse-event list into topEvents rather than returning
    // a window of it (outcome summaries are per measure, so they window like
    // full mode), and a section the caller filtered out has no list to start
    // from — either way the caller asked to resume a list this call never
    // bounds, and a silently ignored offset returns page one again while the
    // caller believes they advanced.
    for (const [param, section] of OFFSET_SECTIONS) {
      if (input[param] == null) continue;
      if (input.summary && section === 'adverseEvents') {
        throw ctx.fail(
          'offset_not_applicable',
          `Parameter '${param}' has no effect in summary mode, which ranks the whole '${section}' event list into topEvents rather than returning a bounded window of it.`,
          { param },
        );
      }
      if (!sections.includes(section)) {
        throw ctx.fail(
          'offset_not_applicable',
          `Parameter '${param}' bounds the '${section}' section, which this call's sections filter excludes.`,
          { param, section },
        );
      }
    }

    interface StudyResult {
      adverseEvents?: Record<string, unknown>;
      baseline?: Record<string, unknown>;
      canonicalNctId?: string;
      filtersApplied?: ResultsFilterMeta;
      hasResults: boolean;
      moreInfo?: Record<string, unknown>;
      nctId: string;
      outcomes?: Record<string, unknown>[];
      participantFlow?: Record<string, unknown>;
      resultPublications?: ResultPublication[];
      title: string;
    }

    const service = getClinicalTrialsService();
    const termFilter: EventTermFilter | undefined = adverseEventTerm && {
      entries: adverseEventTerm,
      matchedBy: eventTermMatcher(adverseEventTerm),
    };
    let truncated = false;
    const results: StudyResult[] = [];
    const studiesWithoutResults: string[] = [];
    const fetchErrors: Array<{ nctId: string; error: string }> = [];
    /** The fetch error of each ID refused on its own, listed in requested order below. */
    const ownErrors = new Map<string, string>();

    /**
     * The error a failed fetch ends the whole call with — every failure except
     * the one each catch below keeps as an ID's own. A rate limit leaves as
     * this tool's declared retryable contract, keyed on the service's typed
     * `data.reason` — the tag it sets once its retries are spent against a
     * 429 — never on upstream message text; anything else keeps its own code
     * and reason.
     */
    const callEnding = (err: unknown): unknown =>
      err instanceof McpError && err.data?.reason === 'rate_limited'
        ? ctx.fail('rate_limited', err.message, undefined, { cause: err })
        : err;

    /**
     * One request per ID, in order — sequential to honor the service's rate
     * limit (~1 req/sec). Only a study that does not exist is an ID's own
     * failure — a 404, or the 400 the single-study route answers NCT00000000
     * with. Any other failure ends the call as it would on the batch: an
     * outage, a rate limit, or the spent budget meets every remaining ID the
     * same way, and a 5xx confined to one record already fails any batch that
     * carries it (#201).
     */
    const fetchEach = async (ids: string[]): Promise<RawStudyShape[]> => {
      const studies: RawStudyShape[] = [];
      for (const nctId of ids) {
        try {
          studies.push((await service.getStudy(nctId, ctx)) as RawStudyShape);
        } catch (perIdErr) {
          if (!(perIdErr instanceof McpError && perIdErr.data?.reason === 'study_not_found')) {
            throw callEnding(perIdErr);
          }
          ownErrors.set(nctId, perIdErr.message);
        }
      }
      return studies;
    };

    // The batch endpoint refuses the whole request over one malformed ID — an
    // ordinary nonexistent-but-well-formed ID is answered 200 with the record
    // simply absent. A refusal naming the ID (`invalid`) records it as that
    // ID's fetch error and re-sends the rest, so a refused ID costs one
    // request, not one per requested ID. Each re-send drops one ID, so a call
    // sends at most one batch per requested ID and none once every ID is
    // refused: an empty filter.ids would widen the lookup to the whole
    // registry. A refusal naming no ID falls back to one request per ID still
    // unanswered. Anything else — an outage, the call's spent budget, a rate
    // limit, a cancellation — would fail the next request the same way, so it
    // ends the call, on the first batch or a re-sent one.
    let batch = nctIds;
    let fetched: RawStudyShape[] = [];
    while (batch.length > 0) {
      try {
        fetched = (await service.getStudiesBatch(batch, ctx)) as RawStudyShape[];
        break;
      } catch (err) {
        if (!(err instanceof McpError && err.data?.reason === 'ids_not_found')) {
          throw callEnding(err);
        }
        const invalid = err.data?.invalid;
        const refused = Array.isArray(invalid)
          ? batch.find((id) => invalid.includes(id))
          : undefined;
        if (refused === undefined) {
          ctx.log.warning('Batch fetch rejected; falling back to per-ID fetches', {
            count: batch.length,
            error: err.message,
          });
          fetched = await fetchEach(batch);
          break;
        }
        ctx.log.warning('Batch refused an NCT ID; re-sending the batch without it', {
          nctId: refused,
          error: err.message,
        });
        ownErrors.set(refused, err.message);
        batch = batch.filter((id) => id !== refused);
      }
    }

    // Keyed by every ID a study answers to, not just its canonical one. A
    // previous (alias) NCT ID resolves upstream to the canonical record on both
    // fetch paths — the batch endpoint rewrites it silently, the single-study
    // endpoint 301-redirects — so a canonical-only map misses every requested
    // alias and reports an existing study as not found (#127).
    const studyMap = new Map<string, RawStudyShape>();
    for (const study of fetched) {
      const ids = study.protocolSection?.identificationModule;
      for (const id of [ids?.nctId, ...(ids?.nctIdAliases ?? [])]) {
        if (id != null) studyMap.set(id, study);
      }
    }

    for (const nctId of nctIds) {
      const ownError = ownErrors.get(nctId);
      if (ownError !== undefined) {
        fetchErrors.push({ nctId, error: ownError });
        continue;
      }
      const study = studyMap.get(nctId);
      if (!study) {
        fetchErrors.push({ nctId, error: 'Study not found' });
        continue;
      }

      const title = study.protocolSection?.identificationModule?.briefTitle ?? 'Unknown';
      const hasResults = study.hasResults === true;
      // Disclosed only when the two differ — the caller followed an older
      // citation and needs to know which study actually answered.
      const canonical = study.protocolSection?.identificationModule?.nctId;
      const canonicalNctId = canonical != null && canonical !== nctId ? canonical : undefined;
      const identity = { nctId, ...(canonicalNctId ? { canonicalNctId } : {}), title };

      if (!hasResults) {
        studiesWithoutResults.push(nctId);
        // The same in either mode, and only here: posted results are the whole
        // answer for a study that has them.
        const resultPublications = resultPublicationsOf(study);
        results.push({
          ...identity,
          hasResults: false,
          ...(resultPublications.length > 0 ? { resultPublications } : {}),
        });
        continue;
      }

      const rs = study.resultsSection ?? {};
      const entry: StudyResult = { ...identity, hasResults: true };
      // Bounds are applied here, once, ahead of both the returned value and
      // format() — a format()-side bound would leave structuredContent carrying
      // rows the text channel never shows (#46). The same offsets apply to every
      // study in the call; each study's own continuation lives in its
      // filtersApplied, since each exhausts its lists at a different index.
      const bounds: ResultsFilterMeta = {};
      // The adverseEventTerm filter runs ahead of the bounds, which then page the
      // matching events. Kept apart from them, since it trims without truncating.
      const filter: ResultsFilterMeta = {};
      for (const section of sections) {
        const moduleKey = SECTION_MAP[section];
        const data = rs[moduleKey];
        if (data) {
          if (section === 'outcomes') {
            // Windowed in both modes: summarizeOutcome is strictly per measure,
            // so a window of summaries equals the summaries of the window.
            const measures = capOutcomes(
              (data.outcomeMeasures as Record<string, unknown>[] | undefined) ?? [],
              { limit: input.outcomeLimit, offset: input.outcomeOffset },
              bounds,
            );
            entry.outcomes = input.summary ? measures.map(summarizeOutcome) : measures;
          } else if (section === 'adverseEvents') {
            const kept = termFilter ? filterAdverseEvents(data, termFilter, filter) : data;
            entry.adverseEvents = input.summary
              ? summarizeAdverseEvents(data, kept)
              : capAdverseEvents(
                  kept,
                  { limit: input.adverseEventLimit, offset: input.seriousEventOffset },
                  { limit: input.adverseEventLimit, offset: input.otherEventOffset },
                  bounds,
                );
          } else if (input.summary) {
            if (section === 'participantFlow')
              entry.participantFlow = summarizeParticipantFlow(data);
            else if (section === 'baseline') entry.baseline = summarizeBaseline(data);
            else if (section === 'moreInfo') entry.moreInfo = summarizeMoreInfo(data);
          } else {
            entry[section] = data;
          }
        }
      }
      // Batch-level roll-up of what the bounds cut, which they record only when
      // they cut something. A caller reading one boolean learns whether any list
      // is short before walking every study to find out.
      if (Object.keys(bounds).length > 0) truncated = true;
      // The filter last: a bound that cut an event list recorded the matching
      // events as its total, and the study's own count is the one to report.
      const applied: ResultsFilterMeta = { ...bounds, ...filter };
      if (Object.keys(applied).length > 0) entry.filtersApplied = applied;
      results.push(entry);
    }

    ctx.log.info('Results extracted', {
      resultCount: results.length,
      withoutResults: studiesWithoutResults.length,
      errors: fetchErrors.length,
      deferred: deferredNctIds.length,
      truncated,
    });

    return {
      results,
      ...(studiesWithoutResults.length > 0 ? { studiesWithoutResults } : {}),
      ...(fetchErrors.length > 0 ? { fetchErrors } : {}),
      ...(deferredNctIds.length > 0 ? { deferredNctIds } : {}),
      ...(truncated ? { truncated } : {}),
    };
  },

  format: (result) => {
    const lines: string[] = [];

    // Leads the output: a reader of a long batch learns up front that part of
    // the request was not processed, before any study renders. A deferral
    // means the cap was filled, so the distinct total is cap + deferred.
    if (result.deferredNctIds?.length) {
      const deferred = result.deferredNctIds;
      const one = deferred.length === 1;
      lines.push(
        `Deferred: ${deferred.length} of ${NCT_IDS_PER_CALL + deferred.length} distinct NCT IDs ${one ? 'is' : 'are'} past the per-call cap of ${NCT_IDS_PER_CALL} and ${one ? 'was' : 'were'} not fetched. Pass ${one ? 'it' : 'them'} in a follow-up call: ${deferred.join(', ')}\n`,
      );
    }

    for (const r of result.results) {
      // The requested ID leads — it is what the caller asked for — with the
      // canonical ID named beside it when following an alias landed elsewhere.
      const id = r.canonicalNctId ? `${r.nctId} (canonical ${r.canonicalNctId})` : r.nctId;
      lines.push(`## ${inlineText(`${id}: ${r.title}`)}`);
      // Keyed on presence, not on hasResults: the handler sets it only beside
      // hasResults false.
      const publications = r.resultPublications ?? [];
      if (publications.length > 0) {
        lines.push(
          `No results posted to ClinicalTrials.gov. Result publications (${publications.length}):`,
        );
        for (const publication of publications) lines.push(...formatReferenceLines(publication));
      }
      if (!r.hasResults) {
        lines.push(publications.length > 0 ? '' : 'No results available.\n');
        continue;
      }

      if (r.filtersApplied) formatCaps(r.filtersApplied, lines);
      if (r.outcomes?.length) formatOutcomes(r.outcomes, lines);
      if (r.adverseEvents) formatAdverseEvents(r.adverseEvents, r.filtersApplied ?? {}, lines);
      if (r.participantFlow) formatParticipantFlow(r.participantFlow, lines);
      if (r.baseline) formatBaseline(r.baseline, lines);
      if (r.moreInfo) formatMoreInfo(r.moreInfo, lines);
      lines.push('');
    }

    if (result.studiesWithoutResults?.length)
      lines.push(`Without results: ${result.studiesWithoutResults.join(', ')}`);
    if (result.fetchErrors?.length)
      lines.push(
        `Fetch errors: ${result.fetchErrors.map((e) => `${e.nctId}: ${e.error}`).join(', ')}`,
      );
    // The per-study bound lines above say which list was trimmed; this says a
    // trim happened at all, so a reader who skimmed the studies still sees it.
    if (result.truncated)
      lines.push('Truncated: a bound trimmed at least one list. See filtersApplied per study.');
    return [{ type: 'text', text: lines.join('\n') }];
  },
});
