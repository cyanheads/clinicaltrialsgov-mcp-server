/**
 * @fileoverview The search a plain `locationQuery` is sent as, so that a country is
 * found by any name ClinicalTrials.gov resolves and a comma-separated list of
 * places by a site that matches all of it.
 * @module mcp-server/tools/utils/location-query
 */

import { queryEncodedBytes } from '@/services/clinical-trials/query-bytes.js';
import { resolveAnds } from './location-and.js';
import { readEntries } from './location-entries.js';
import { type ListContext, searchList } from './location-list.js';
import { resolveOrs } from './location-or.js';
import { readRegion } from './location-region.js';
import { resolveSpaces } from './location-spaces.js';
import {
  isInList,
  type Joint,
  type LocationToken,
  type Place,
  placeOf,
  placesOf,
  readTokens,
} from './location-tokens.js';
import type { QueryTexts } from './query-text.js';

/** Longer text could outgrow the request once each of its countries is searched for as well. */
const MAX_TEXT_CHARS = 1000;

/** The readings after which every location tried gives itself back. */
const MAX_PASSES = 3;

/**
 * The encoded bytes the query texts and a caller's `fields` may fill together. The
 * registry answers a request line of 8,177 bytes, and what else a search can carry
 * (the index's own fields, the status, phase, and distance filters, paging) needs
 * the rest.
 */
const MAX_QUERY_BYTES = 6600;

/**
 * The encoded bytes a location's shorter form may fill however much the others take:
 * room for a full list of places. Sent as written instead, `USA` finds under 1% of the
 * country's studies, and upstream refuses a list of 17 places as too complicated.
 */
const MIN_LOCATION_BYTES = 1000;

/** What a location is searched with. */
type Form = Pick<ListContext, 'hasDistricts' | 'isCompact'>;

/** The forms a location is tried in until one fits, the fullest first. */
const FORMS: readonly Form[] = [
  { hasDistricts: true, isCompact: false },
  { hasDistricts: false, isCompact: false },
  { hasDistricts: false, isCompact: true },
];

/** A comma-separated list of places. */
interface PlaceList {
  endsInComma: boolean;
  /** Whether an `and`, or an address with no comma in it, says that it is no series. */
  isWhole: boolean;
  kind: 'list';
  places: Place[];
  text: string;
}

type Part = Joint | PlaceList;

/**
 * A comma beside a parenthesis joins what is on its sides, as upstream reads it:
 * `(Boston OR Chicago), USA`.
 */
const COMMA_JOINT: Joint = { kind: 'AND', isImplied: true };

/**
 * A location's lists with what joins and groups them, or `undefined` where the
 * operators and parentheses do not fit together (`OR Boston`, `Boston (USA)`),
 * which is upstream's to refuse.
 */
function readParts(text: string, tokens: LocationToken[]): Part[] | undefined {
  const parts: Part[] = [];
  let needsOperand = true;
  let depth = 0;
  for (let i = 0; i < tokens.length; i++) {
    const token = tokens[i];
    if (!token) break;
    if (token.kind !== 'term' && token.kind !== ',') {
      const fits = token.kind === '(' || token.kind === 'NOT' ? needsOperand : !needsOperand;
      if (!fits && token.kind !== 'NOT') return;
      if (token.kind === '(') depth++;
      if (token.kind === ')' && --depth < 0) return;
      needsOperand = token.kind !== ')';
      parts.push(token);
      continue;
    }

    const start = i;
    while (isInList(tokens[i + 1])) i++;
    const list = tokens.slice(start, i + 1);
    const terms = list.flatMap((part) => (part.kind === 'term' ? part.term : []));
    const places = placesOf(text, list);
    const endsInComma = list.at(-1)?.kind === ',';
    const joinsBefore = token.kind === ',' && tokens[start - 1]?.kind === ')';
    const joinsAfter = endsInComma && tokens[i + 1]?.kind === '(';
    if (places.length === 0) {
      // Words of symbols alone are no place, and a comma beside an operator separates nothing.
      if (terms.length > 0) return;
      if (!joinsBefore || !joinsAfter) continue;
      parts.push(COMMA_JOINT);
      needsOperand = true;
      continue;
    }
    if (joinsBefore) parts.push(COMMA_JOINT);
    else if (!needsOperand) return;
    const isWhole = list.some((part) => part.kind === ',' && (part.isAnd || part.isInAddress));
    parts.push({ kind: 'list', places, text: placeOf(text, terms).text, endsInComma, isWhole });
    if (joinsAfter) parts.push(COMMA_JOINT);
    needsOperand = joinsAfter;
  }
  return needsOperand || depth !== 0 ? undefined : parts;
}

/**
 * Whether the list before a joint is the start of a series that a lowercase `or`
 * ends: `Boston, Chicago or Seattle`. One before another list that ends in no
 * region is a list too: `Mayo Clinic, Rochester or Cleveland Clinic, Cleveland`.
 */
function isInSeries(text: string, joint: Part | undefined, next: Part | undefined): boolean {
  if (joint?.kind !== 'OR' || !joint.isImplied) return false;
  return (
    next?.kind !== 'list' ||
    next.places.length === 1 ||
    readRegion(readEntries(text, next.places)) !== undefined
  );
}

/** The location its parts are sent as, or `undefined` where all of it goes as written. */
function searchParts(text: string, parts: Part[], form: Form): string | undefined {
  const isJoined = parts.some(({ kind }) => kind === 'AND' || kind === 'OR' || kind === 'NOT');
  const hasQuotes = text.includes('"');
  let isRewritten = false;
  let sent = '';
  for (const [i, part] of parts.entries()) {
    const before = parts[i - 1]?.kind;
    const after = parts[i + 1]?.kind;
    if (sent !== '' && before !== '(' && part.kind !== ')') sent += ' ';
    if (part.kind !== 'list') {
      isRewritten ||= part.isImplied;
      sent += part.kind;
      continue;
    }
    const search = searchList(text, part.text, part.places, {
      ...form,
      endsBeforeOr: part.endsInComma && after === 'OR',
      hasQuotes,
      isJoined,
      isSeries: !part.isWhole && isInSeries(text, parts[i + 1], parts[i + 2]),
    });
    if (!search) {
      sent += part.text;
      continue;
    }
    isRewritten = true;
    // Upstream binds NOT first, then AND, then OR.
    const isMixed = [before, after].some(
      (kind) => kind === 'NOT' || kind === (search.joinedBy === 'OR' ? 'AND' : 'OR'),
    );
    sent += search.joinedBy && isMixed ? `(${search.text})` : search.text;
  }
  return isRewritten ? sent : undefined;
}

/**
 * A plain location as it is searched for: comma-separated lists of places, joined
 * and grouped by `AND`, `OR`, `NOT`, and parentheses.
 *
 * - ClinicalTrials.gov resolves a country's other names (`USA`, `Czech Republic`,
 *   `FR`) only in `AREA[LocationCountry]`, so as text they match just the studies
 *   that write them (#264). The country field is searched beside the text, which
 *   stays, so none of its studies is lost.
 * - The parts of a list, as text, can each match at another site: `Paris, United
 *   States` finds every study with a site in Paris, France, and one in the United
 *   States. So a list that ends in a country or a state asks for each other place
 *   at a site there (#267), and `AND` for a site in each place.
 * - Each list between operators is sent as it would be alone (#270).
 *
 * Text that holds field syntax or whose operators do not fit together is returned
 * as written, and so is this function's own answer. A rewrite of more than
 * `maxBytes` once encoded gives way to a shorter one, and the shortest, past `maxBytes`
 * and MIN_LOCATION_BYTES both, to the text as written.
 */
export function withCountryField(text: string, maxBytes = MAX_QUERY_BYTES): string {
  let sent = text;
  // An answer with no field in it is read again when it comes back, so it is read until it settles.
  for (let pass = 0; pass < MAX_PASSES; pass++) {
    const read = readLocation(sent, maxBytes);
    if (read === sent || read.includes('[')) return read;
    sent = read;
  }
  return sent;
}

/**
 * One reading of a location. Addresses with no comma that do not fit even in the shortest
 * form are read as text, which is shorter: as written, upstream can refuse a lowercase
 * `or` or a list of commas between them as too complicated.
 */
function readLocation(text: string, maxBytes: number): string {
  if (text.length > MAX_TEXT_CHARS) return text;
  const tokens = readTokens(text);
  if (!tokens) return text;
  const joined = resolveOrs(text, resolveAnds(text, tokens));
  for (const reading of [resolveSpaces(text, joined), joined]) {
    const parts = readParts(text, reading);
    if (!parts) return text;
    for (const form of FORMS) {
      const sent = searchParts(text, parts, form);
      if (sent === undefined) return text;
      const room = form.isCompact ? Math.max(maxBytes, MIN_LOCATION_BYTES) : maxBytes;
      if (queryEncodedBytes(sent) <= room) return sent;
    }
  }
  return text;
}

/**
 * A tool's query texts with `withCountryField` applied to the location, in the room
 * the others and the caller's `fields` leave. Run it after `normalizeAreaNames`,
 * which would fetch the field index to check the `AREA[]` names this adds.
 */
export function searchCountryField(texts: QueryTexts, fields: readonly string[] = []): QueryTexts {
  const { locationQuery, ...others } = texts;
  if (locationQuery === undefined) return texts;
  const taken = [...Object.values(others), fields.join('|')].reduce(
    (sum, text) => sum + queryEncodedBytes(text ?? ''),
    0,
  );
  return { ...texts, locationQuery: withCountryField(locationQuery, MAX_QUERY_BYTES - taken) };
}
