/**
 * @fileoverview Channel-parity helpers. `content[]` (markdown) and
 * `structuredContent` (JSON) must carry the same data, so these walk a tool's
 * structured payload for primitive leaves and report the ones the rendered text
 * never mentions, or, for a boolean, never depends on. Any limiting is a
 * handler decision applied to both channels —
 * a leaf reachable in one channel and not the other is the defect.
 * @module tests/helpers/format-parity
 */

import { readFileSync } from 'node:fs';
import { readMarkdown } from './commonmark.js';

/** One primitive value in a structured payload, with the path that reached it. */
export interface StructuredLeaf {
  path: string;
  value: string;
}

/** Collect every primitive leaf of a structured payload, with its dotted path. */
export function collectLeaves(
  node: unknown,
  path = '',
  out: StructuredLeaf[] = [],
): StructuredLeaf[] {
  if (node == null) return out;
  if (Array.isArray(node)) {
    for (const [i, item] of node.entries()) collectLeaves(item, `${path}[${i}]`, out);
    return out;
  }
  if (typeof node === 'object') {
    for (const [key, value] of Object.entries(node as Record<string, unknown>))
      collectLeaves(value, path ? `${path}.${key}` : key, out);
    return out;
  }
  out.push({ path, value: String(node) });
  return out;
}

/**
 * Structured leaves whose literal value is in neither the rendered text nor the
 * text a CommonMark reader sees in it. A plain-text value is escaped where it
 * renders (`CYP2C19\*2`), and a `markup` value arrives escaped, so each is found
 * in one of the two. This says a value is there, not that it reads back
 * unchanged: `misreadLines` (`tests/helpers/plain-text`) checks that.
 *
 * Booleans are excluded: they render as a word (`Yes`/`No`, `yes`/`no`) or as
 * the presence of a token rather than the literal `true`/`false`, so
 * `missingBooleanLeaves` checks them instead. Empty strings carry no data to
 * render.
 */
export function missingLeaves(structured: unknown, renderedText: string): StructuredLeaf[] {
  const absent = collectLeaves(structured).filter(({ value }) => {
    if (value.length === 0) return false;
    if (value === 'true' || value === 'false') return false;
    return !renderedText.includes(value);
  });
  if (absent.length === 0) return absent;
  const read = readMarkdown(renderedText);
  return absent.filter(({ value }) => !read.includes(value));
}

/** A boolean leaf of a structured payload: its keys from the root, and its dotted path. */
interface BooleanLeaf {
  keys: Array<number | string>;
  path: string;
  value: boolean;
}

function collectBooleanLeaves(
  node: unknown,
  keys: Array<number | string> = [],
  path = '',
  out: BooleanLeaf[] = [],
): BooleanLeaf[] {
  if (typeof node === 'boolean') {
    out.push({ keys, path, value: node });
    return out;
  }
  if (Array.isArray(node)) {
    for (const [i, item] of node.entries())
      collectBooleanLeaves(item, [...keys, i], `${path}[${i}]`, out);
    return out;
  }
  if (node != null && typeof node === 'object') {
    for (const [key, value] of Object.entries(node as Record<string, unknown>))
      collectBooleanLeaves(value, [...keys, key], path ? `${path}.${key}` : key, out);
  }
  return out;
}

/**
 * Boolean leaves `render` never reads: flipping one leaves the rendered text
 * unchanged. A formatter shows a boolean as a word or as a token's presence, so
 * the flip catches an ignored leaf whichever encoding the formatter would use.
 * `render` returns the whole `content[]` text a client sees, so a tool's
 * enrichment trailer belongs in it beside `format()`. Each flip renders a fresh
 * clone of `structured`; the input is not modified.
 */
export function missingBooleanLeaves<T>(
  structured: T,
  render: (value: T) => string,
): StructuredLeaf[] {
  const baseline = render(structured);
  return collectBooleanLeaves(structured)
    .filter(({ keys, value }) => {
      const flipped = structuredClone(structured);
      const parent = keys
        .slice(0, -1)
        .reduce<unknown>((node, key) => (node as Record<number | string, unknown>)[key], flipped);
      (parent as Record<number | string, unknown>)[keys.at(-1)!] = !value;
      return render(flipped) === baseline;
    })
    .map(({ path, value }) => ({ path, value: String(value) }));
}

/** Load a verbatim ClinicalTrials.gov study record from `tests/fixtures`. */
export function loadStudyFixture(name: string): Record<string, unknown> {
  const url = new URL(`../fixtures/${name}.json`, import.meta.url);
  return JSON.parse(readFileSync(url, 'utf8')) as Record<string, unknown>;
}
