/**
 * @fileoverview Builds small PDFs in code, so a test can set exactly what a page
 * holds and how its font names its letters. The one real file the tests read,
 * `tests/fixtures/NCT02032680_Prot_SAP_000.pdf`, is a US Department of Veterans
 * Affairs protocol; a sponsor's own file may carry a copyright.
 * @module tests/helpers/pdf
 */

/**
 * How a page's font says which letter each character code is.
 *
 * - `mapped`: a ToUnicode table gives every character as written, private-use and
 *   control characters included.
 * - `unnamed`: a font subset with no such table. Codes are Arial's glyph numbers,
 *   29 below ASCII, so a reader gets `1RURYLUXV` for `Norovirus`.
 * - `UniGB-UCS2-H`: a predefined Chinese encoding whose character map a reader has
 *   to bring itself.
 */
export type PdfFont = 'mapped' | 'unnamed' | 'UniGB-UCS2-H';

export interface PdfPageSpec {
  font?: PdfFont;
  /**
   * Printed lines, top to bottom, each as it is drawn from left to right: a line of
   * Hebrew starts with its last letter. None makes a page with no text, as a scan is.
   */
  lines: readonly string[];
}

export interface PdfBookmark {
  children?: readonly PdfBookmark[];
  /** The page it opens, from 1. Without one the bookmark leads nowhere. */
  page?: number;
  title: string;
}

export interface PdfSpec {
  /** Pages, from 1, whose place in the file its index gets wrong. A reader finds them by searching the file. */
  misplacedPages?: readonly number[];
  outline?: readonly PdfBookmark[];
  pages: readonly PdfPageSpec[];
  /** Require a password the reader does not have. */
  passwordProtected?: boolean;
  /** Pages, from 1, whose own object is destroyed. No reader can open them. */
  ruinedPages?: readonly number[];
}

const hex = (value: number, digits: number) => value.toString(16).padStart(digits, '0');
const utf16 = (text: string) =>
  Array.from({ length: text.length }, (_, i) => hex(text.charCodeAt(i), 4)).join('');
const stream = (body: string) => `<< /Length ${body.length} >>\nstream\n${body}\nendstream`;
const references = (ids: readonly number[]) => ids.map((id) => `${id} 0 R`).join(' ');

/** A page of nothing but its printed lines. */
export const page = (...lines: string[]): PdfPageSpec => ({ lines });

/** The PDF `spec` describes. A fresh array on each call, since a reader takes ownership of it. */
export function buildPdf({
  misplacedPages = [],
  outline = [],
  pages,
  passwordProtected = false,
  ruinedPages = [],
}: PdfSpec): Uint8Array<ArrayBuffer> {
  const objects: string[] = [];
  /** Takes an object number, so objects can name each other in either order. */
  const reserve = () => objects.push('null');
  const set = (id: number, body: string) => {
    objects[id - 1] = body;
  };
  const add = (body: string) => objects.push(body);

  const catalog = reserve();
  const tree = reserve();

  // One code per distinct character of the mapped pages, so any of them can be written.
  const mapped = pages.filter(({ font = 'mapped' }) => font === 'mapped');
  const characters = [...new Set(mapped.flatMap(({ lines }) => [...lines.join('')]))];
  if (characters.length > 255) throw new Error('A test PDF holds at most 255 distinct characters.');
  const codes = new Map(
    characters.map((character, index) => [character, hex(index + 1, 2)] as const),
  );
  const letters = [...codes].map(([character, code]) => `<${code}> <${utf16(character)}>`);
  const toUnicode = add(
    stream(
      [
        '/CIDInit /ProcSet findresource begin 12 dict begin begincmap',
        '/CMapName /Test def /CMapType 2 def',
        '1 begincodespacerange <00> <FF> endcodespacerange',
        ...letters.map((letter) => `1 beginbfchar ${letter} endbfchar`),
        'endcmap end end',
      ].join('\n'),
    ),
  );
  const descriptor = add(
    '<< /Type /FontDescriptor /FontName /TestSans /Flags 4 /FontBBox [0 -200 1000 900] /ItalicAngle 0 /Ascent 900 /Descent -200 /CapHeight 700 /StemV 80 >>',
  );
  const compositeFont = (name: string, encoding: string, subtype: string, ordering: string) => {
    const descendant = add(
      `<< /Type /Font /Subtype /${subtype} /BaseFont /${name} /CIDSystemInfo << /Registry (Adobe) /Ordering (${ordering}) /Supplement 0 >> /FontDescriptor ${descriptor} 0 R /DW 600 >>`,
    );
    return add(
      `<< /Type /Font /Subtype /Type0 /BaseFont /${name} /Encoding /${encoding} /DescendantFonts [${descendant} 0 R] >>`,
    );
  };
  const fonts: Record<PdfFont, { encode: (line: string) => string; id: number }> = {
    mapped: {
      id: add(
        `<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica /FirstChar 0 /LastChar 255 /Widths [${'600 '.repeat(256)}] /FontDescriptor ${descriptor} 0 R /ToUnicode ${toUnicode} 0 R >>`,
      ),
      encode: (line) => [...line].map((character) => codes.get(character)).join(''),
    },
    unnamed: {
      id: compositeFont('TestSans', 'Identity-H', 'CIDFontType2', 'Identity'),
      encode: (line) => [...line].map((character) => hex(character.charCodeAt(0) - 29, 4)).join(''),
    },
    'UniGB-UCS2-H': {
      id: compositeFont('STSong-Light', 'UniGB-UCS2-H', 'CIDFontType0', 'GB1'),
      encode: utf16,
    },
  };

  const pageIds = pages.map(({ font = 'mapped', lines }) => {
    const { encode, id } = fonts[font];
    const drawn = lines.map((line) => `<${encode(line)}> Tj T*`).join(' ');
    const content = add(stream(`BT /F1 10 Tf 12 TL 50 800 Td ${drawn} ET`));
    return add(
      `<< /Type /Page /Parent ${tree} 0 R /MediaBox [0 0 600 850] /Resources << /Font << /F1 ${id} 0 R >> >> /Contents ${content} 0 R >>`,
    );
  });
  const objectsOf = (numbers: readonly number[]) =>
    pageIds.filter((_, index) => numbers.includes(index + 1));
  const ruined = objectsOf(ruinedPages);
  for (const id of ruined) set(id, '42');
  // A ruined page hangs from a branch of its own, so a reader can step over it to the next.
  const kids = pageIds.map((id) =>
    ruined.includes(id)
      ? add(`<< /Type /Pages /Parent ${tree} 0 R /Kids [${id} 0 R] /Count 1 >>`)
      : id,
  );
  set(tree, `<< /Type /Pages /Kids [${references(kids)}] /Count ${kids.length} >>`);

  /** Writes one level of bookmarks under `parent`, and returns the entries of `parent` that lead to it. */
  const writeLevel = (bookmarks: readonly PdfBookmark[], parent: number): string => {
    if (bookmarks.length === 0) return '';
    const ids = bookmarks.map(reserve);
    for (const [index, { children = [], page: target, title }] of bookmarks.entries()) {
      const id = Number(ids[index]);
      const entries = [`/Title <feff${utf16(title)}>`, `/Parent ${parent} 0 R`];
      if (target !== undefined) entries.push(`/Dest [${pageIds[target - 1]} 0 R /Fit]`);
      if (index > 0) entries.push(`/Prev ${ids[index - 1]} 0 R`);
      if (index < ids.length - 1) entries.push(`/Next ${ids[index + 1]} 0 R`);
      entries.push(writeLevel(children, id));
      set(id, `<< ${entries.join(' ')} >>`);
    }
    return `/First ${ids[0]} 0 R /Last ${ids.at(-1)} 0 R /Count ${ids.length}`;
  };
  const outlines = reserve();
  set(outlines, `<< /Type /Outlines ${writeLevel(outline, outlines)} >>`);
  set(catalog, `<< /Type /Catalog /Pages ${tree} 0 R /Outlines ${outlines} 0 R >>`);

  // Owner and user keys that fit no password a reader tries on its own.
  const encryption = passwordProtected
    ? ` /Encrypt ${add(`<< /Filter /Standard /V 1 /R 2 /P -4 /O <${'5a'.repeat(32)}> /U <${'a5'.repeat(32)}> >>`)} 0 R`
    : '';

  const misplaced = objectsOf(misplacedPages);
  let file = '%PDF-1.7\n';
  const index = objects.map((body, at) => {
    const offset = misplaced.includes(at + 1) ? 3 : file.length;
    file += `${at + 1} 0 obj\n${body}\nendobj\n`;
    return `${String(offset).padStart(10, '0')} 00000 n \n`;
  });
  const size = objects.length + 1;
  const indexAt = file.length;
  file += `xref\n0 ${size}\n0000000000 65535 f \n${index.join('')}`;
  file += `trailer\n<< /Size ${size} /Root ${catalog} 0 R /ID [<00> <00>]${encryption} >>\n`;
  file += `startxref\n${indexAt}\n%%EOF\n`;
  return new TextEncoder().encode(file);
}
