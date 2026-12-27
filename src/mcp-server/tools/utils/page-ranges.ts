/**
 * @fileoverview Page numbers of a PDF as a caller writes them (`82-84, 90`) and
 * as an answer lists them.
 * @module mcp-server/tools/utils/page-ranges
 */

/** A run of pages, both ends included, `from` never past `to`. */
export interface PageRange {
  from: number;
  to: number;
}

const PAGE_WORD = /\b(?:pages?|pp?)(?=\b|\d)\.?/gi;
const SEPARATOR = /[,;&]|\band\b/i;
const RANGE = /^(\d+)(?:\s*(?:[-\u2010-\u2015\u2212]|to|through)\s*(\d+))?$/i;

/**
 * The runs a caller's page list names: numbers and ranges joined by commas,
 * semicolons, `&`, or `and`, with or without `p.` or `pages`, or the text of a
 * JSON list. A range written high to low is read low to high.
 *
 * @returns undefined when a part is no page number or range, or is page 0.
 */
export function parsePageRanges(list: string): PageRange[] | undefined {
  const parts = list
    .replace(PAGE_WORD, ' ')
    .replace(/[[\]"]/g, ' ')
    .split(SEPARATOR)
    .map((part) => part.trim())
    .filter(Boolean);
  const ranges: PageRange[] = [];
  for (const part of parts) {
    const match = RANGE.exec(part);
    if (!match) return undefined;
    const ends = [Number(match[1]), Number(match[2] ?? match[1])];
    const from = Math.min(...ends);
    if (from < 1) return undefined;
    ranges.push({ from, to: Math.max(...ends) });
  }
  return ranges.length > 0 ? ranges : undefined;
}

/** The pages of a document of `totalPages` that `ranges` cover, ascending, and whether any run passes its end. */
export function pagesWithin(
  ranges: readonly PageRange[],
  totalPages: number,
): { pages: number[]; pastEnd: boolean } {
  const pages: number[] = [];
  let next = 1;
  for (const { from, to } of ranges.toSorted((a, b) => a.from - b.from)) {
    // From the first page no earlier run reached, so overlapping runs cost no more than one.
    for (next = Math.max(next, from); next <= Math.min(to, totalPages); next++) pages.push(next);
  }
  return { pages, pastEnd: ranges.some(({ to }) => to > totalPages) };
}

/** Ascending page numbers as a list a caller can pass back: `1-5, 9`. */
export function formatPageList(pages: readonly number[]): string {
  const runs: string[] = [];
  for (let start = 0; start < pages.length; ) {
    let end = start;
    while (pages[end + 1] === (pages[end] ?? 0) + 1) end++;
    runs.push(start === end ? `${pages[start]}` : `${pages[start]}-${pages[end]}`);
    start = end + 1;
  }
  return runs.join(', ');
}
