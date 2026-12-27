/**
 * @fileoverview Cleans the text a PDF reader gives for each page, and picks out
 * the pages a caller has to know about: those that hold little text, those whose
 * letters cannot be read, and those that list the document's sections.
 * @module services/study-documents/page-text
 */
import { decodeSymbolFont } from './symbol-font.js';

/** Characters of its own a page needs, whitespace aside, to count as holding text. */
const MIN_PAGE_CHARS = 50;
/** Pages a line must repeat on, its digits aside, to count as a running header or footer. */
const RUNNING_LINE_PAGES = 3;
/** How near one of those pages must be: two, since left and right pages can differ. */
const RUNNING_LINE_REACH = 2;
/**
 * Most characters, whitespace aside, a page can have and hold nothing but its running
 * lines. The longest header and footer measured, on a consent form of the US Department
 * of Veterans Affairs, come to 494. A longer page whose every line repeats nearby is a
 * visit schedule or a form, printed again.
 */
const MAX_RUNNING_CHARS = 600;
/** Share of a page's characters that name no letter past which the page is garbled, wherever they stand. */
const GARBLED_SHARE = 0.1;
/**
 * Characters in a row that name no letter: a number or a sign in a line whose font
 * names none, where the letters come out as other letters (`SRZHU` for `power`). One
 * such line can be the power statement. One such character alone is a list bullet.
 */
const UNMAPPED_RUN = /\ufffd{2}/;
/** Characters at the end of a line that hold a dotted run and a page number, if it has them. */
const CONTENTS_TAIL = 40;
/** Lines ending in a dotted run and a page number that make a page a table of contents. */
const MIN_CONTENTS_LINES = 5;

/** What pdf.js writes for a character code its font maps to no letter: a C0 or C1 control. */
// biome-ignore lint/suspicious/noControlCharactersInRegex: the controls are what is being replaced.
const UNMAPPED = /[\u0000-\u0008\u000b-\u001f\u007f-\u009f]/g;
const CONTENTS_LINE = /(?:\.\s?){4,}\s*(?:\d\s?){1,4}$/;

/**
 * A page's text as both output channels can carry it: line breaks as `\n`,
 * picture-font characters decoded, and U+FFFD for a character no letter was found
 * for, which JSON and Markdown would each write their own way. Blank lines before
 * the text and all space after it are dropped; the first line keeps its indent.
 */
export function cleanText(raw: string): string {
  return decodeSymbolFont(raw.replace(/\r\n?/g, '\n'))
    .replace(UNMAPPED, '\ufffd')
    .toWellFormed()
    .replace(/^\s*\n/, '')
    .trimEnd();
}

const withoutSpace = (text: string) => text.replace(/\s+/g, '');

/** A line as it repeats from page to page: spaces dropped, each number read alike. */
const runningKey = (line: string) => withoutSpace(line).replace(/\d+/g, '#');

/** The numbers, from 1, of the pages `holds` is true of. */
function pagesWhere(
  pages: readonly string[],
  holds: (text: string, index: number) => boolean,
): number[] {
  return pages.flatMap((text, index) => (holds(text, index) ? [index + 1] : []));
}

/** Pages that list the document's sections, by their dotted lines to a page number. */
export function findContentsPages(pages: readonly string[]): number[] {
  return pagesWhere(pages, (text) => {
    const entries = text
      .split('\n')
      .filter((line) => CONTENTS_LINE.test(line.trimEnd().slice(-CONTENTS_TAIL)));
    return entries.length >= MIN_CONTENTS_LINES;
  });
}

/** Pages set, in whole or on some lines, in a font that does not say which letter each of its characters is. */
export function findGarbledPages(pages: readonly string[]): number[] {
  return pagesWhere(
    pages,
    (text) =>
      UNMAPPED_RUN.test(text) ||
      text.split('\ufffd').length - 1 > withoutSpace(text).length * GARBLED_SHARE,
  );
}

/**
 * Pages left with under MIN_PAGE_CHARS characters once running headers and footers
 * are set aside: lines on RUNNING_LINE_PAGES pages or more, one of them within
 * RUNNING_LINE_REACH of this page. A cover repeated through a file of several
 * consent forms is no running line.
 */
export function findTextlessPages(pages: readonly string[]): number[] {
  const keysByPage = pages.map((text) => text.split('\n').map(runningKey));
  const pagesByKey = new Map<string, Set<number>>();
  for (const [index, keys] of keysByPage.entries()) {
    for (const key of keys) {
      const on = pagesByKey.get(key);
      if (on) on.add(index);
      else pagesByKey.set(key, new Set([index]));
    }
  }
  const runs = (key: string, index: number) => {
    const on = pagesByKey.get(key);
    if (on === undefined || on.size < RUNNING_LINE_PAGES) return false;
    for (let away = 1; away <= RUNNING_LINE_REACH; away++) {
      if (on.has(index - away) || on.has(index + away)) return true;
    }
    return false;
  };
  return pagesWhere(pages, (text, index) => {
    if (withoutSpace(text).length > MAX_RUNNING_CHARS) return false;
    const own = keysByPage[index]?.filter((key) => !runs(key, index)).join('') ?? '';
    return own.length < MIN_PAGE_CHARS;
  });
}
