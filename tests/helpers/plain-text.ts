/**
 * @fileoverview Round-trip check for the plain-text values of a study record.
 * `missingLeaves` accepts a value found in the raw or the parsed `content[]`
 * text, so it cannot tell that a reader sees `CYP2C19*2` as `CYP2C192`; these
 * helpers do, over a real record or over one that fills every registry field.
 * @module tests/helpers/plain-text
 */

import { readFileSync } from 'node:fs';
import { readMarkdown } from './commonmark.js';

/**
 * The type ClinicalTrials.gov gives every field of a current study record, by
 * dotted path: `GET /studies/metadata` on 2026-12-22, structs included and
 * `historicOnly` fields left out. A type ending in `[]` holds an array.
 */
export const STUDY_FIELD_TYPES: ReadonlyMap<string, string> = new Map(
  Object.entries(
    JSON.parse(
      readFileSync(new URL('../fixtures/study-field-types.json', import.meta.url), 'utf8'),
    ) as Record<string, string>,
  ),
);

/** Types holding text as typed by the submitter or the registry, with no Markdown escapes of its own. */
const PLAIN_TYPES = new Set(['text', 'text[]', 'GeoName']);

/** The plain-text fields a formatter renders over several lines; every other one folds onto one. */
const KEEPS_BREAKS = new Set([
  'annotationSection.annotationModule.violationAnnotation.violationEvents.description',
]);

/**
 * Plain-text fields a tool computes from — a `%` after a numeric threshold, a
 * download URL from a file name — so a placeholder would change more than the
 * value. Each stays as it is, and a complete record gives it the value here.
 */
const COMPUTED_FROM: ReadonlyMap<string, string> = new Map([
  ['resultsSection.adverseEventsModule.frequencyThreshold', '5'],
  ['documentSection.largeDocumentModule.largeDocs.filename', 'Prot_SAP_000.pdf'],
]);

/** Copy a study record with `change` applied to each plain-text value. */
function mapPlainText<T>(record: T, change: (value: string, path: string) => string): T {
  const walk = (node: unknown, path: string): unknown => {
    if (typeof node === 'string')
      return PLAIN_TYPES.has(STUDY_FIELD_TYPES.get(path) ?? '') && !COMPUTED_FROM.has(path)
        ? change(node, path)
        : node;
    if (Array.isArray(node)) return node.map((item) => walk(item, path));
    if (node != null && typeof node === 'object')
      return Object.fromEntries(
        Object.entries(node).map(([key, value]) => [
          key,
          walk(value, path ? `${path}.${key}` : key),
        ]),
      );
    return node;
  };
  return walk(record, '') as T;
}

/** A line of `content[]` whose parsed text is not what its values say it should be. */
export interface MisreadLine {
  expected: string | undefined;
  read: string | undefined;
}

/**
 * The lines of `render(record)` a CommonMark reader sees otherwise than the
 * record's plain-text values put them. The expected text comes from rendering
 * the record with each value swapped for a placeholder word, parsing that, and
 * putting the values back, folded onto one line as the formatters fold them.
 */
export async function misreadLines<T>(
  record: T,
  render: (record: T) => Promise<string> | string,
): Promise<MisreadLine[]> {
  const shown: string[] = [];
  const placeholders = new Map<string, string>();
  const swapped = mapPlainText(record, (value, path) => {
    // Kept breaks: a blank line parts two paragraphs, which read as two lines.
    const text = KEEPS_BREAKS.has(path)
      ? value.replace(/[\r\n]+/g, '\n')
      : value.replace(/\s*[\r\n]\s*/g, ' ');
    let placeholder = placeholders.get(text);
    if (placeholder === undefined) {
      placeholder = `Zq${shown.length}qZ`;
      placeholders.set(text, placeholder);
      shown.push(text);
    }
    return placeholder;
  });
  const expected = readMarkdown(await render(swapped))
    .replace(/Zq(\d+)qZ/g, (_placeholder, index) => shown[Number(index)]!)
    .split('\n');
  const read = readMarkdown(await render(record)).split('\n');
  return Array.from({ length: Math.max(expected.length, read.length) }, (_, i) => ({
    expected: expected[i],
    read: read[i],
  })).filter((line) => line.expected !== line.read);
}

/**
 * Plain text that is Markdown syntax if written raw: emphasis, links, code,
 * HTML, entities, block markers, rules, setext underlines, and a line break
 * ahead of one. None has edge whitespace, which no registry value does.
 */
export const MARKDOWN_LOOKALIKES = [
  'HLA-A*24 or A*02-positive',
  '>=65 years',
  '> 200 patients',
  'CYP2C19*2, CYP2C19*17',
  'ng*h/mL',
  '1. To assess tolerability',
  '12) weeks',
  '# x',
  'grade 3 #',
  '- x',
  '+ 1 862 778 8300',
  '---',
  '===',
  '_x_ and __y__',
  '[seoul](x)',
  '[1]: x',
  '`x`',
  '~~x~~',
  '<b>x</b>',
  '<a@b.co>',
  'x &amp; y',
  'x &amp',
  '| a | b |',
  'C:\\*x\\',
  'Arm A\r\n# x',
  'Arm B\n\n> y',
] as const;

/** A value of a field that holds no free text, in the shape its type gives it. */
function typedValue(type: string): unknown {
  if (type.endsWith('[]')) return [typedValue(type.slice(0, -2))];
  switch (type) {
    case 'boolean':
      return true;
    case 'integer':
    case 'long':
      return 3;
    case 'GeoPoint':
      return { lat: 47.6, lon: -122.3 };
    case 'nct':
      return 'NCT01949688';
    case 'NormalizedTime':
      return '18 Years';
    case 'NormalizedDate':
    case 'PartialDate':
    case 'DateTimeMinutes':
      return '2026-12-22';
    default:
      return 'ENUM_VALUE';
  }
}

/**
 * A study record holding every field of the registry's data model, each array
 * of structs with one entry. Plain-text fields take `MARKDOWN_LOOKALIKES` in
 * turn from `offset`, so one record per offset puts every value in every field.
 * A `markup` field takes text carrying the escapes the registry writes itself,
 * numbered so each is found on its own; `markup` holds them by dotted path.
 */
export function completeRecord(offset: number): {
  markup: ReadonlyMap<string, string>;
  record: Record<string, unknown>;
} {
  const markup = new Map<string, string>();
  const record: Record<string, unknown> = {};
  let plain = offset;
  const paths = [...STUDY_FIELD_TYPES.keys()];
  const structs = new Set(paths.map((path) => path.slice(0, Math.max(0, path.lastIndexOf('.')))));
  const holders = new Map<string, Record<string, unknown>>([['', record]]);
  for (const [path, type] of STUDY_FIELD_TYPES) {
    const cut = path.lastIndexOf('.');
    const holder = holders.get(path.slice(0, Math.max(0, cut)))!;
    const key = path.slice(cut + 1);
    if (structs.has(path)) {
      const struct: Record<string, unknown> = {};
      holders.set(path, struct);
      holder[key] = type.endsWith('[]') ? [struct] : struct;
    } else if (COMPUTED_FROM.has(path)) {
      holder[key] = COMPUTED_FROM.get(path);
    } else if (PLAIN_TYPES.has(type)) {
      const next = () => MARKDOWN_LOOKALIKES[plain++ % MARKDOWN_LOOKALIKES.length]!;
      holder[key] = type.endsWith('[]') ? [next(), next()] : next();
    } else if (type === 'markup') {
      const value = `Note ${markup.size}: 5 \\* 2 \\> 3 \\[n\\] &lt; 9`;
      markup.set(path, value);
      holder[key] = value;
    } else {
      holder[key] = typedValue(type);
    }
  }
  return { markup, record };
}
