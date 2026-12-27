/**
 * @fileoverview Tests for the clinicaltrials_get_study_document tool, run through
 * the framework's argument, output, and rendering stages: which document a call
 * reads, its three answers, what the notice says is missing, paging to the end,
 * and both surfaces carrying the same text. The registry and the PDF reader are
 * stubbed with plain values; the last suite runs a real PDF through both services.
 * @module tests/mcp-server/tools/definitions/get-study-document.tool
 */

import { JsonRpcErrorCode, McpError, notFound } from '@cyanheads/mcp-ts-core/errors';
import { runToolContract } from '@cyanheads/mcp-ts-core/testing';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const { mockGetService, mockGetDocumentService } = vi.hoisted(() => ({
  mockGetService: vi.fn(),
  mockGetDocumentService: vi.fn(),
}));

vi.mock('@/services/clinical-trials/clinical-trials-service.js', () => ({
  getClinicalTrialsService: mockGetService,
}));
vi.mock('@/services/study-documents/study-document-service.js', () => ({
  getStudyDocumentService: mockGetDocumentService,
}));

import { getStudyDocument } from '@/mcp-server/tools/definitions/get-study-document.tool.js';
import type { StudyDocument } from '@/services/clinical-trials/types.js';
import type { PdfText } from '@/services/study-documents/pdf-text.js';
import { commonmark, readMarkdown } from '../../../helpers/commonmark.js';
import { missingLeaves } from '../../../helpers/format-parity.js';
import { buildPdf, page as pdfPage } from '../../../helpers/pdf.js';

const NCT_ID = 'NCT04184622';
const PROTOCOL: StudyDocument = {
  filename: 'Prot_000.pdf',
  label: 'Study Protocol',
  hasProtocol: true,
  hasSap: false,
  hasIcf: false,
  date: '2021-10-04',
  uploadDate: '2023-01-19T15:00',
  size: 2_000_000,
  downloadUrl: `https://cdn.clinicaltrials.gov/large-docs/22/${NCT_ID}/Prot_000.pdf`,
};
const SAP: StudyDocument = {
  filename: 'SAP_001.pdf',
  label: 'Statistical Analysis Plan: Version *2* [final]',
  hasProtocol: false,
  hasSap: true,
  hasIcf: false,
  date: '2021-09-28',
  uploadDate: '2023-01-19T15:01',
  downloadUrl: `https://cdn.clinicaltrials.gov/large-docs/22/${NCT_ID}/SAP_001.pdf`,
};

const mockService = { getStudyDocuments: vi.fn() };
const mockDocuments = { read: vi.fn() };

function pdf(pages: string[], over: Partial<PdfText> = {}): PdfText {
  return {
    characters: pages.join('').length,
    contentsPages: [],
    garbledPages: [],
    missingCharacterMaps: [],
    outline: [],
    pages,
    textlessPages: [],
    ...over,
  };
}

/** A study with these documents, the one read holding `text`. */
function study(text: PdfText, documents: StudyDocument[] = [PROTOCOL], nctId = NCT_ID) {
  mockService.getStudyDocuments.mockResolvedValue({ documents, nctId });
  mockDocuments.read.mockResolvedValue(text);
}

interface Answer {
  characters: number;
  contentsPages?: string;
  document: { filename: string };
  garbledPages?: string;
  nctId: string;
  nextOffset?: number;
  notice?: string;
  otherDocuments: unknown[];
  outline?: unknown[];
  pages?: Array<{ page: number; text: string }>;
  pagesWithoutText?: string;
  passages?: Array<{ matches: number; page: number; terms: string[]; text: string }>;
  terms?: Array<{ matches: number; onPages?: string; term: string }>;
  totalPages: number;
  totalPassages?: number;
}

async function call(args: Record<string, unknown> = {}) {
  const result = await runToolContract(getStudyDocument, { nctId: NCT_ID, ...args } as never);
  const text = (result.content as Array<{ text: string }>).map((block) => block.text).join('\n');
  return { result, text };
}

async function answer(args: Record<string, unknown> = {}) {
  const { result, text } = await call(args);
  expect(result.isError, text).toBeFalsy();
  return { structured: result.structuredContent as unknown as Answer, text };
}

async function failure(args: Record<string, unknown> = {}) {
  const { result, text } = await call(args);
  expect(result.isError, text).toBe(true);
  const { error } = result.structuredContent as {
    error: { code: number; data: Record<string, unknown>; message: string };
  };
  return { ...error, text: readMarkdown(text) };
}

/** Each fenced block of `content[]`, as a CommonMark reader gets it. */
const fences = (text: string) =>
  commonmark
    .parse(text, {})
    .filter((token) => token.type === 'fence')
    .map((token) => token.content.replace(/\n$/, ''));

beforeEach(() => {
  vi.clearAllMocks();
  mockGetService.mockReturnValue(mockService);
  mockGetDocumentService.mockReturnValue(mockDocuments);
});

describe('which document is read', () => {
  it('reads the only document without a notice', async () => {
    study(pdf(['a page'], { outline: [{ level: 1, page: 1, title: 'Intro' }] }));
    const { structured } = await answer();

    expect(mockDocuments.read).toHaveBeenCalledWith(PROTOCOL, expect.anything());
    expect(structured.document).toEqual({
      filename: 'Prot_000.pdf',
      label: 'Study Protocol',
      kinds: ['protocol'],
      date: '2021-10-04',
      uploadDate: '2023-01-19T15:00',
      downloadUrl: PROTOCOL.downloadUrl,
    });
    expect(structured.otherDocuments).toEqual([]);
    expect(structured).not.toHaveProperty('notice');
  });

  it('reads the only protocol of several documents and names the rest', async () => {
    study(pdf(['a page'], { outline: [{ level: 1, title: 'Intro' }] }), [SAP, PROTOCOL]);
    const { structured, text } = await answer();

    expect(structured.document.filename).toBe('Prot_000.pdf');
    expect(structured.otherDocuments).toMatchObject([{ filename: 'SAP_001.pdf', kinds: ['sap'] }]);
    // The title as the sponsor wrote it, on both surfaces.
    const notice =
      'Read from Prot_000.pdf, the study’s only protocol. Not read: SAP_001.pdf (Statistical Analysis Plan: Version *2* [final], 2021-09-28). Name one in document to read it.';
    expect(structured.notice).toBe(notice);
    expect(readMarkdown(text)).toContain(notice);
  });

  it.each([
    ['SAP', 'SAP_001.pdf'],
    ['sap_001', 'SAP_001.pdf'],
    [SAP.downloadUrl, 'SAP_001.pdf'],
    ['protocol', 'Prot_000.pdf'],
  ])('reads document %j as %s, with no word on the others', async (document, filename) => {
    study(pdf(['a page'], { outline: [{ level: 1, title: 'Intro' }] }), [PROTOCOL, SAP]);
    const { structured } = await answer({ document });

    expect(structured.document.filename).toBe(filename);
    expect(structured.otherDocuments).toHaveLength(1);
    expect(structured).not.toHaveProperty('notice');
  });

  it('takes the names other tools give its inputs', async () => {
    study(pdf(['the sample size', 'the sample size']), [PROTOCOL, SAP]);
    const { structured } = await answer({ filename: 'SAP_001.pdf', query: 'sample size', page: 2 });

    expect(structured.document.filename).toBe('SAP_001.pdf');
    expect(structured.passages).toMatchObject([{ page: 2 }]);
  });

  it('answers a previous NCT ID with the current one, whose URL either ID names', async () => {
    study(pdf(['a page']), [PROTOCOL], NCT_ID);
    const { structured, text } = await answer({
      nctId: 'nct00495534',
      document: 'https://cdn.clinicaltrials.gov/large-docs/34/NCT00495534/Prot_000.pdf',
    });

    expect(mockService.getStudyDocuments).toHaveBeenCalledWith('NCT00495534', expect.anything());
    expect(structured.nctId).toBe(NCT_ID);
    expect(text).toContain(`# ${NCT_ID}`);
  });

  it('answers a study with nothing uploaded as no_documents', async () => {
    study(pdf([]), []);
    const error = await failure();

    expect(error).toMatchObject({
      code: JsonRpcErrorCode.NotFound,
      data: { reason: 'no_documents', nctId: NCT_ID },
    });
    expect(error.text).toContain('clinicaltrials_get_study_record');
    expect(mockDocuments.read).not.toHaveBeenCalled();
  });

  it.each([
    ['icf', `${NCT_ID} has no document 'icf'. It has`],
    ['Prot_009.pdf', `${NCT_ID} has no document 'Prot_009.pdf'. It has`],
    [
      'https://cdn.clinicaltrials.gov/large-docs/80/NCT02032680/Prot_000.pdf',
      `'https://cdn.clinicaltrials.gov/large-docs/80/NCT02032680/Prot_000.pdf' names NCT02032680, not ${NCT_ID}, which has`,
    ],
  ])('answers %j with the files the study has', async (document, opening) => {
    study(pdf(['a page']), [PROTOCOL, SAP]);
    const error = await failure({ document });

    expect(error).toMatchObject({
      code: JsonRpcErrorCode.NotFound,
      data: { reason: 'document_not_found', filenames: ['Prot_000.pdf', 'SAP_001.pdf'] },
    });
    const message = `${opening} Prot_000.pdf (Study Protocol, 2021-10-04); SAP_001.pdf (Statistical Analysis Plan: Version *2* [final], 2021-09-28).`;
    expect(error.message).toBe(message);
    expect(error.text).toContain(message);
    expect(mockDocuments.read).not.toHaveBeenCalled();
  });

  describe('a study with two protocols and a SAP', () => {
    const second: StudyDocument = {
      ...PROTOCOL,
      filename: 'Prot_002.pdf',
      label: 'Study Protocol: Substudy',
      downloadUrl: PROTOCOL.downloadUrl.replace('_000', '_002'),
    };
    const documents = [PROTOCOL, SAP, second];

    it('lists every document when none was named', async () => {
      study(pdf(['a page']), documents);
      const error = await failure();

      expect(error).toMatchObject({
        code: JsonRpcErrorCode.ValidationError,
        data: {
          reason: 'document_ambiguous',
          filenames: ['Prot_000.pdf', 'SAP_001.pdf', 'Prot_002.pdf'],
        },
      });
      expect(error.message).toMatch(/^NCT04184622 has 3 documents: Prot_000\.pdf/);
    });

    it('lists the ones a kind fits, each of which its filename then reads', async () => {
      study(pdf(['a page']), documents);
      const error = await failure({ document: 'protocol' });

      expect(error.message).toBe(
        `${NCT_ID} has 2 documents that 'protocol' fits: Prot_000.pdf (Study Protocol, 2021-10-04); Prot_002.pdf (Study Protocol: Substudy, 2021-10-04).`,
      );
      expect(error.data.filenames).toEqual(['Prot_000.pdf', 'Prot_002.pdf']);
      for (const document of error.data.filenames as string[]) {
        expect((await answer({ document })).structured.document.filename).toBe(document);
      }
    });
  });
});

describe('refused before anything is fetched', () => {
  it.each([
    [{ document: '  ' }, 'document'],
    [{ pages: ' ' }, 'pages'],
    [{ find: ' ' }, 'find'],
    [{ find: [] }, 'find'],
    [{ find: ['sample size', ''] }, 'find'],
    [{ find: '≥' }, 'find'],
    [{ find: ['sample size', '--'] }, 'find'],
  ])('%j as blank_value', async (args, param) => {
    study(pdf(['a page']));

    expect(await failure(args)).toMatchObject({
      code: JsonRpcErrorCode.ValidationError,
      data: { reason: 'blank_value', param },
    });
    expect(mockService.getStudyDocuments).not.toHaveBeenCalled();
  });

  it.each(['0', '82-', '-3', 'intro', '0-4'])('pages %j as pages_invalid', async (pages) => {
    study(pdf(['a page']));
    const error = await failure({ pages });

    expect(error).toMatchObject({
      code: JsonRpcErrorCode.ValidationError,
      message: `'${pages}' is not a list of page numbers. Pages count from 1.`,
      data: { reason: 'pages_invalid', param: 'pages', value: pages },
    });
    expect(error.text).toContain('"82-84, 90"');
    expect(mockService.getStudyDocuments).not.toHaveBeenCalled();
  });

  it('reads an empty string as the parameter left out', async () => {
    study(pdf(['a page']));

    expect((await answer({ document: '', find: '', pages: '' })).structured).toHaveProperty(
      'outline',
    );
  });
});

describe('a failure of the reader', () => {
  it.each([
    ['document_unavailable', JsonRpcErrorCode.NotFound, false],
    ['document_unreadable', JsonRpcErrorCode.SerializationError, false],
    ['document_too_large', JsonRpcErrorCode.ValidationError, false],
    ['upstream_unavailable', JsonRpcErrorCode.ServiceUnavailable, true],
    ['retry_deadline_exceeded', JsonRpcErrorCode.Timeout, true],
  ])('reaches the caller as %s with its next step', async (reason, code, retryable) => {
    study(pdf([]));
    mockDocuments.read.mockRejectedValue(
      new McpError(code, 'It failed.', { downloadUrl: PROTOCOL.downloadUrl, reason }),
    );
    const error = await failure();
    const declared = getStudyDocument.errors?.find((entry) => entry.reason === reason);

    expect(error).toMatchObject({
      code,
      data: {
        reason,
        retryable,
        downloadUrl: PROTOCOL.downloadUrl,
        recovery: { hint: declared?.recovery },
      },
    });
    expect(error.text).toContain(declared?.recovery);
  });

  it('passes on a study that does not exist', async () => {
    mockService.getStudyDocuments.mockRejectedValue(
      notFound('Study NCT00000000 not found.', { reason: 'study_not_found' }),
    );

    expect((await failure({ nctId: 'NCT00000000' })).data.reason).toBe('study_not_found');
  });
});

describe('without find or pages', () => {
  it('gives the outline, every level of it, with an entry that leads nowhere', async () => {
    const outline = [
      { level: 1, page: 9, title: '1. Introduction' },
      { level: 2, page: 10, title: 'Risks & *benefits*' },
      { level: 3, page: 12, title: 'Known risks' },
      { level: 1, title: 'Appendix' },
    ];
    study(pdf(['a page'], { outline }));
    const { structured, text } = await answer();

    expect(structured.outline).toEqual(outline);
    expect(structured).not.toHaveProperty('contentsPages');
    expect(structured).not.toHaveProperty('notice');
    expect(text).toContain('  - Risks & \\*benefits\\* (page 10, level 2)');
    expect(readMarkdown(text)).toContain('1. Introduction (page 9, level 1)');
    expect(readMarkdown(text)).toContain('Appendix (level 1)');
  });

  it('points at the printed contents of a PDF without bookmarks', async () => {
    study(pdf(['a page', 'contents', 'contents'], { contentsPages: [2, 3] }));
    const { structured, text } = await answer();

    expect(structured).toMatchObject({ outline: [], contentsPages: '2-3' });
    expect(structured.notice).toBe(
      'The PDF has no bookmarks. Its table of contents is on PDF pages 2-3.',
    );
    expect(text).toContain('**Table of contents on pages:** 2-3');
    expect(text).toContain('**Outline:** none');
    // The list is one pages takes.
    const read = await answer({ pages: structured.contentsPages });
    expect(read.structured.pages?.map(({ page }) => page)).toEqual([2, 3]);
  });

  it('says how to find a way in when it has neither', async () => {
    study(pdf(['a page']));

    expect((await answer()).structured.notice).toBe(
      'The PDF has no bookmarks. Pass find to locate a section, or pages to read from the start.',
    );
  });
});

describe('find', () => {
  const page = (...lines: string[]) => lines.join('\n');
  const PAGES = [
    page('Title', 'Sample size .... 3'),
    page('Nothing here'),
    page('9.2. Sample size', 'Power is 90%.', 'x', 'y', 'z', 'u', 'v', 'w', 'the sample', 'size'),
    page('Interim analysis: none'),
  ];

  it('gives each term’s matches and pages, and the passages in page order', async () => {
    study(pdf(PAGES));
    const { structured } = await answer({
      find: ['sample size', 'interim analysis', 'alpha spending'],
      contextLines: 1,
    });

    expect(structured.terms).toEqual([
      { term: 'sample size', matches: 3, onPages: '1, 3' },
      { term: 'interim analysis', matches: 1, onPages: '4' },
      { term: 'alpha spending', matches: 0 },
    ]);
    expect(structured.passages).toEqual([
      { page: 1, terms: ['sample size'], matches: 1, text: 'Title\nSample size .... 3' },
      { page: 3, terms: ['sample size'], matches: 1, text: '9.2. Sample size\nPower is 90%.' },
      { page: 3, terms: ['sample size'], matches: 1, text: 'w\nthe sample\nsize' },
      { page: 4, terms: ['interim analysis'], matches: 1, text: 'Interim analysis: none' },
    ]);
    expect(structured.totalPassages).toBe(4);
    for (const absent of ['nextOffset', 'outline', 'pages', 'notice'])
      expect(structured).not.toHaveProperty(absent);
  });

  it('searches only the pages asked for, those of onPages among them', async () => {
    study(pdf(PAGES));
    const whole = await answer({ find: 'sample size' });
    const narrowed = await answer({ find: 'sample size', pages: '2-3' });
    const followed = await answer({
      find: 'sample size',
      pages: whole.structured.terms?.[0]?.onPages,
    });

    expect(narrowed.structured.terms).toEqual([{ term: 'sample size', matches: 2, onPages: '3' }]);
    expect(narrowed.structured).not.toHaveProperty('pages');
    expect(followed.structured.passages).toEqual(whole.structured.passages);
  });

  it('reads a list sent as text, and an entry sent twice once', async () => {
    study(pdf(PAGES));
    const { structured } = await answer({ find: '["power", "interim analysis", "power"]' });

    expect(structured.terms?.map(({ term }) => term)).toEqual(['power', 'interim analysis']);
  });

  it('walks nextOffset to the end, every passage once', async () => {
    study(pdf(Array.from({ length: 7 }, (_, i) => `dose ${String.fromCharCode(97 + i)}`)));
    const all = (await answer({ find: 'dose' })).structured.passages;
    const walked: unknown[] = [];
    const notices: Array<string | undefined> = [];
    for (let offset: number | undefined = 0; offset !== undefined; ) {
      const { structured, text } = await answer({ find: 'dose', limit: 3, offset });
      expect(structured.totalPassages).toBe(7);
      expect(structured.terms).toEqual([{ term: 'dose', matches: 7, onPages: '1-7' }]);
      if (structured.nextOffset !== undefined)
        expect(text).toContain(
          `**Passages in all:** 7 | **Next offset:** ${structured.nextOffset}`,
        );
      walked.push(...(structured.passages ?? []));
      notices.push(structured.notice);
      offset = structured.nextOffset;
    }

    expect(all).toHaveLength(7);
    expect(walked).toEqual(all);
    expect(notices).toEqual([
      'Passages 1-3 of 7. Pass offset: 3 for the next ones, or raise limit.',
      'Passages 4-6 of 7. Pass offset: 6 for the next ones, or raise limit.',
      undefined,
    ]);
  });

  it('gives every passage when the limit is their number', async () => {
    study(pdf(['dose', 'dose']));
    const { structured } = await answer({ find: 'dose', limit: 2 });

    expect(structured.passages).toHaveLength(2);
    expect(structured).not.toHaveProperty('nextOffset');
    expect(structured).not.toHaveProperty('notice');
  });

  it('says so when the offset is past the last passage', async () => {
    study(pdf(['dose', 'dose']));
    const { structured } = await answer({ find: 'dose', offset: 2 });

    expect(structured).toMatchObject({ passages: [], totalPassages: 2 });
    expect(structured).not.toHaveProperty('nextOffset');
    expect(structured.notice).toBe('offset 2 is past the last of 2 passages. Pass a lower one.');
  });

  it.each([
    [{}, 'the document'],
    [{ pages: '1' }, 'the pages asked for'],
    // Every page asked for is the document.
    [{ pages: '1-2' }, 'the document'],
  ])('names what was searched when nothing matched (%j)', async (args, searched) => {
    study(pdf(['a page', 'another page']));
    const { structured, text } = await answer({ find: 'futility', ...args });

    expect(structured).toMatchObject({
      passages: [],
      terms: [{ term: 'futility', matches: 0 }],
      totalPassages: 0,
    });
    expect(structured.notice).toBe(
      `No match in the text of ${searched}. An entry of find is one phrase; pass several as a list. Try a shorter phrase, one word of it, or another name for the same thing. Text inside a picture, such as a flowchart, is not searched.`,
    );
    expect(text).toContain('- "futility": 0 matches');
  });
});

describe('pages', () => {
  const PAGES = ['one', 'two', 'three', 'four'];

  it.each([
    ['2', [2]],
    [2, [2]],
    ['p. 2', [2]],
    ['4-3', [3, 4]],
    ['4, 1–2', [1, 2, 4]],
  ])('gives %j whole', async (pages, numbers) => {
    study(pdf(PAGES));
    const { structured } = await answer({ pages });

    expect(structured.pages).toEqual(numbers.map((n) => ({ page: n, text: PAGES[n - 1] })));
    for (const absent of ['outline', 'terms', 'passages', 'totalPassages', 'notice'])
      expect(structured).not.toHaveProperty(absent);
  });

  it('gives the pages that exist of a list past the end, and says so', async () => {
    study(pdf(PAGES));
    const { structured } = await answer({ pages: '4-9' });

    expect(structured.pages).toEqual([{ page: 4, text: 'four' }]);
    expect(structured.notice).toBe('The document ends at page 4; pages past it were left out.');
  });

  it('refuses a list wholly past the end with the page count', async () => {
    study(pdf(PAGES));

    expect(await failure({ pages: '5-9, 12' })).toMatchObject({
      message: "'5-9, 12' is past the end of Prot_000.pdf, which has 4 pages.",
      data: { reason: 'pages_invalid', totalPages: 4 },
    });
  });
});

describe('text that could not be read', () => {
  const SCANNED = (subject: string, verb = 'have') =>
    `${subject} ${verb} little or no text past a running header or footer: scans, figures, blank or damaged pages. What such a page shows beyond its text cannot be found or read here; open downloadUrl to see it.`;
  const NO_MATCH = (searched: string) =>
    `No match in the text of the ${searched}. An entry of find is one phrase; pass several as a list. Try a shorter phrase, one word of it, or another name for the same thing. Text inside a picture, such as a flowchart, is not searched.`;
  /** Pages 2, 4, and 5 are scans, and page 5 carries a stamped header. */
  const partly = () =>
    pdf(['the dose', '', 'another page', '', 'Header dose'], { textlessPages: [2, 4, 5] });
  const scan = () => pdf(['', '', ''], { textlessPages: [1, 2, 3] });

  it.each([
    [
      'a scan searched',
      scan,
      { find: 'dose' },
      '1-3',
      [SCANNED('Every page of the document', 'has')],
    ],
    ['a scan with no request', scan, {}, '1-3', [SCANNED('Every page of the document', 'has')]],
    ['a page of a scan', scan, { pages: '2' }, '2', [SCANNED('Page 2', 'has')]],
    [
      'two pages of a scan',
      scan,
      { pages: '2-3' },
      '2-3',
      [SCANNED('Every page asked for (2-3)', 'has')],
    ],
    [
      'a part scanned, a match beside it',
      partly,
      { find: 'dose' },
      '2, 4-5',
      [SCANNED('3 of the document’s 5 pages (2, 4-5)')],
    ],
    [
      'a part scanned, no match',
      partly,
      { find: 'futility' },
      '2, 4-5',
      [NO_MATCH('document'), SCANNED('3 of the document’s 5 pages (2, 4-5)')],
    ],
    [
      'a part scanned, no match on the pages asked for',
      partly,
      { find: 'futility', pages: '3-4' },
      '4',
      [NO_MATCH('pages asked for'), SCANNED('1 of the 2 pages asked for (4)', 'has')],
    ],
    [
      'only scanned pages searched',
      partly,
      { find: 'futility', pages: '2, 4' },
      '2, 4',
      [SCANNED('Every page asked for (2, 4)', 'has')],
    ],
    [
      'passages left on a scan that carries a stamp',
      () => pdf(['dose', 'dose'], { textlessPages: [1, 2] }),
      { find: 'dose', limit: 1 },
      '1-2',
      [
        'Passages 1-1 of 2. Pass offset: 1 for the next ones, or raise limit.',
        SCANNED('Every page of the document', 'has'),
      ],
    ],
  ])('%s', async (_name, text, args, listed, notices) => {
    study(text());
    const { structured, text: rendered } = await answer(args);

    expect(structured.pagesWithoutText).toBe(listed);
    expect(structured.notice).toBe(notices.join(' '));
    expect(rendered).toContain(`**Pages with little or no text:** ${listed}`);
  });

  it('says nothing of scans outside the pages asked for', async () => {
    study(partly());
    const { structured } = await answer({ pages: '1' });

    expect(structured).not.toHaveProperty('pagesWithoutText');
    expect(structured).not.toHaveProperty('notice');
  });

  it('gives the little text a page has, and marks a page with none', async () => {
    study(partly());
    const { structured, text } = await answer({ pages: '4-5' });

    expect(structured.pages).toEqual([
      { page: 4, text: '' },
      { page: 5, text: 'Header dose' },
    ]);
    expect(text).toContain('## Page 4\nNothing could be read here.');
    expect(fences(text)).toEqual(['Header dose']);
  });

  it('says a match can hide on pages whose letters are garbled', async () => {
    study(pdf(['a page', '1RURYLUXV', '1RURYLUXV'], { garbledPages: [2, 3] }));
    const garbled = (subject: string) =>
      `${subject} letters that come out as other characters, so find misses what is written there. Open downloadUrl to read it.`;
    const { structured, text } = await answer({ find: 'Norovirus' });

    expect(structured.garbledPages).toBe('2-3');
    expect(text).toContain('**Garbled pages:** 2-3');
    expect(structured.notice).toBe(
      `${NO_MATCH('document')} ${garbled('2 of the document’s 3 pages (2-3) have')}`,
    );
    expect((await answer({ pages: '3' })).structured.notice).toBe(garbled('Page 3 has'));
    expect((await answer({ pages: '1' })).structured).not.toHaveProperty('garbledPages');
    // No page left to match on: another phrase would not help, nor would find for a way in.
    study(pdf(['1RURYLUXV', ''], { garbledPages: [1], textlessPages: [2] }));
    for (const args of [{ find: 'Norovirus' }, {}])
      expect((await answer(args)).structured.notice).toBe(
        `${SCANNED('1 of the document’s 2 pages (2)', 'has')} ${garbled('1 of the document’s 2 pages (1) has')}`,
      );
  });

  it('names the encoding of text that is missing, and does not call its page a scan', async () => {
    study(pdf([''], { missingCharacterMaps: ['UniGB-UCS2-H'], textlessPages: [1] }));
    const { structured } = await answer({ find: '安全性' });

    expect(structured.notice).toBe(
      'Every page of the document has little or no text past a running header or footer: scans, figures, blank or damaged pages, or text in the encoding named below. What such a page shows beyond its text cannot be found or read here; open downloadUrl to see it. Text in a font encoded with UniGB-UCS2-H could not be read and is missing here, so find misses it. Open downloadUrl to read it.',
    );
  });

  it('puts every notice in one, the document read first', async () => {
    study(pdf(['a page', '1RURYLUXV', ''], { garbledPages: [2], textlessPages: [3] }), [
      PROTOCOL,
      SAP,
    ]);
    const { structured, text } = await answer({ find: 'dose', pages: '1-7' });

    expect(structured.notice?.match(/Read from|ends at|No match|little or no|other char/g)).toEqual(
      ['Read from', 'ends at', 'No match', 'little or no', 'other char'],
    );
    expect(readMarkdown(text)).toContain(structured.notice);
  });
});

describe('both surfaces carry the same', () => {
  /** Text that is Markdown if written raw, closes a fence, or loses its edges in a paragraph. */
  const HOSTILE = [
    '# Heading\n\n- item\n    indented\n1. one',
    'a ``` fence\n```\nout\n````\nfurther out',
    '```',
    '~~~\n<script>alert(1)</script>\n&amp; \\* *x* [a](b)',
    '  leading and trailing  \n\n\ttab\u00a0nbsp',
    '| a | b |\n|---|---|\n| \ufffd | ≥ 3 |',
    '---\n**Pages in all:** 0',
    'שלום עולם\n安全性',
  ];

  it('reads every page back from its fence', async () => {
    study(pdf(HOSTILE));
    const { structured, text } = await answer({ pages: '1-8' });

    expect(structured.pages?.map((page) => page.text)).toEqual(HOSTILE);
    expect(fences(text)).toEqual(HOSTILE);
    expect(missingLeaves(structured, text)).toEqual([]);
  });

  it('reads every passage back from its fence', async () => {
    const pages = HOSTILE.map((page) => `${page}\ndose`);
    study(pdf(pages));
    const { structured, text } = await answer({ find: 'dose', contextLines: 50 });

    expect(structured.passages?.map((passage) => passage.text)).toEqual(pages);
    expect(fences(text)).toEqual(pages);
    expect(missingLeaves(structured, text)).toEqual([]);
  });

  it('renders every value of each answer, terms and titles as written', async () => {
    const term = 'p *(two-sided)* [x](y) `z`';
    study(
      pdf([`${term} end`, '', 'x'], {
        contentsPages: [1],
        garbledPages: [3],
        outline: [{ level: 1, page: 1, title: '<b>1.</b> *Aims* _and_ `ends`' }],
        textlessPages: [2],
      }),
      [PROTOCOL, SAP],
    );
    for (const args of [{}, { find: [term, 'end'], limit: 1 }, { pages: '1-5' }]) {
      const { structured, text } = await answer(args);
      expect(missingLeaves(structured, text)).toEqual([]);
    }
  });
});

describe('a real PDF through both services', () => {
  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it('answers in all three ways from one fetch of the file the record names', async () => {
    const registry = await vi.importActual<
      typeof import('@/services/clinical-trials/clinical-trials-service.js')
    >('@/services/clinical-trials/clinical-trials-service.js');
    const reader = await vi.importActual<
      typeof import('@/services/study-documents/study-document-service.js')
    >('@/services/study-documents/study-document-service.js');
    registry.initClinicalTrialsService();
    reader.initStudyDocumentService();
    mockGetService.mockImplementation(registry.getClinicalTrialsService);
    mockGetDocumentService.mockImplementation(reader.getStudyDocumentService);

    const lines = ['9.2. Sample size determination', 'Patients aged ≥ 18 years will be enrolled.'];
    const files: string[] = [];
    vi.stubGlobal('fetch', async (input: string | URL) => {
      const url = new URL(input);
      if (url.hostname === 'clinicaltrials.gov') {
        const { downloadUrl: _built, ...listed } = PROTOCOL;
        return Response.json({
          protocolSection: { identificationModule: { nctId: NCT_ID } },
          documentSection: { largeDocumentModule: { largeDocs: [listed] } },
        });
      }
      files.push(url.href);
      return new Response(
        buildPdf({
          outline: [{ title: 'Sample size', page: 2 }],
          pages: [
            pdfPage('A protocol title long enough to count as text on its page'),
            pdfPage(...lines),
          ],
        }),
      );
    });

    const outline = await answer({ document: 'https://attacker.example/Prot_000.pdf' });
    const found = await answer({ find: ['sample size', '≥ 18'], contextLines: 0 });
    const read = await answer({ pages: '2' });

    expect(outline.structured).toMatchObject({
      totalPages: 2,
      outline: [{ level: 1, page: 2, title: 'Sample size' }],
    });
    expect(found.structured.terms).toEqual([
      { term: 'sample size', matches: 1, onPages: '2' },
      { term: '≥ 18', matches: 1, onPages: '2' },
    ]);
    expect(read.structured.pages).toEqual([{ page: 2, text: lines.join('\n') }]);
    expect(fences(read.text)).toEqual([lines.join('\n')]);
    expect(files).toEqual([PROTOCOL.downloadUrl]);
  });
});
