/**
 * @fileoverview Tests for reading a PDF's text, outline, and unreadable pages on a
 * worker thread, and for every way that thread can end.
 * @module tests/services/study-documents/pdf-text
 */
import { readFileSync } from 'node:fs';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { readPdf, UnreadablePdfError } from '@/services/study-documents/pdf-text.js';
import { buildPdf, page } from '../../helpers/pdf.js';
import { threads } from '../../helpers/threads.js';

vi.mock('node:worker_threads', async (importOriginal) =>
  (await import('../../helpers/threads.js')).recordThreads(await importOriginal()),
);

const read = (data: Uint8Array<ArrayBuffer>, signal = new AbortController().signal) =>
  readPdf(data, signal);

/** Over fifty characters, so a page holding them counts as holding text. */
const SENTENCE = 'The primary endpoint is overall survival, measured from randomization.';

beforeEach(() => threads.reset());

describe('readPdf', () => {
  it('returns each page’s text in order, one line per printed line', async () => {
    const pdf = await read(
      buildPdf({ pages: [page('First page', 'second line'), page(), page('Third page')] }),
    );
    expect(pdf.pages).toEqual(['First page\nsecond line', '', 'Third page']);
    expect(pdf.characters).toBe(32);
  });

  it('reads a file a word processor wrote, with its bookmarks', async () => {
    const file = new URL('../../fixtures/NCT02032680_Prot_SAP_000.pdf', import.meta.url);
    const pdf = await read(new Uint8Array(readFileSync(file)));
    expect(pdf.pages).toHaveLength(10);
    expect(pdf.pages[0]).toMatch(
      /^Title: Comparison of E-Health vs\. In-Person Delivered Family Psychoeducation Treatment\nNCT ID: NCT02032680\n/,
    );
    expect(pdf.outline).toHaveLength(14);
    expect(pdf.outline[0]).toEqual({ level: 1, page: 4, title: 'Measure' });
    expect(pdf.outline[9]).toEqual({ level: 2, page: 9, title: '1.7.1. Specific Aim 1' });
    expect(pdf).toMatchObject({
      contentsPages: [],
      garbledPages: [],
      missingCharacterMaps: [],
      textlessPages: [],
    });
  });

  it('flattens nested bookmarks, and leaves out the page of one that leads nowhere', async () => {
    const pdf = await read(
      buildPdf({
        pages: [page('a'), page('b')],
        outline: [
          {
            title: '1 Synopsis',
            page: 1,
            children: [
              {
                title: '1.1 Schedule\r\n of  visits',
                page: 2,
                children: [{ title: 'Unlinked' }],
              },
            ],
          },
          { title: '2 Endpoints \uf0b3 1', page: 2 },
        ],
      }),
    );
    expect(pdf.outline).toEqual([
      { level: 1, page: 1, title: '1 Synopsis' },
      { level: 2, page: 2, title: '1.1 Schedule of visits' },
      { level: 3, title: 'Unlinked' },
      { level: 1, page: 2, title: '2 Endpoints ≥ 1' },
    ]);
  });

  it('decodes Symbol-font characters and marks the ones no letter was found for', async () => {
    const pdf = await read(
      buildPdf({ pages: [page('BMI \uf0b3 30 kg/m2', '\uf0a7 or \uf0b3 27', 'a\u0003b')] }),
    );
    expect(pdf.pages).toEqual(['BMI ≥ 30 kg/m2\n• or ≥ 27\na\ufffdb']);
  });

  it('reads Chinese, and Hebrew from right to left', async () => {
    const hebrew = 'טופס הסכמה';
    const pdf = await read(
      buildPdf({ pages: [page('安全性评价', [...hebrew].reverse().join(''))] }),
    );
    expect(pdf.pages).toEqual([`安全性评价\n${hebrew}`]);
  });

  it('lists the pages of a font with no letter names, whose text comes out as other letters', async () => {
    const pdf = await read(
      buildPdf({
        pages: [page(SENTENCE), { font: 'unnamed', lines: ['Norovirus vaccine, dose 1 of 2'] }],
      }),
    );
    expect(pdf.pages[1]).toMatch(/^1RURYLUXV\ufffdYDFFLQH/);
    expect(pdf.garbledPages).toEqual([2]);
  });

  it('names a character map it does not carry, whose text is missing', async () => {
    const pdf = await read(
      buildPdf({ pages: [page(SENTENCE), { font: 'UniGB-UCS2-H', lines: ['安全性'] }] }),
    );
    expect(pdf.missingCharacterMaps).toEqual(['UniGB-UCS2-H']);
    expect(pdf.pages[1]).toBe('');
    expect(pdf.textlessPages).toEqual([2]);
  });

  it('lists scans, and pages with nothing but their running header, as textless', async () => {
    const header = 'Acme Pharmaceuticals, Inc. Protocol ACM-1234 Amendment 6 Confidential';
    const pdf = await read(
      buildPdf({
        pages: [
          page(header, SENTENCE),
          page(header, 'Eligible participants are adults with a confirmed diagnosis of disease.'),
          page(header),
          page(header, 'Doses are assigned in a 2:1 ratio by an interactive response system.'),
          page(),
        ],
      }),
    );
    expect(pdf.textlessPages).toEqual([3, 5]);
  });

  it('lists a printed table of contents', async () => {
    const entry = (section: number) => `${section} Section${'.'.repeat(40)}${section * 10}`;
    const pdf = await read(
      buildPdf({ pages: [page(SENTENCE), page(...[1, 2, 3, 4, 5].map(entry))] }),
    );
    expect(pdf.contentsPages).toEqual([2]);
  });

  it('holds up no other work while it reads', async () => {
    let turns = 0;
    const count = () => {
      turns++;
      next = setImmediate(count);
    };
    let next = setImmediate(count);
    const full = page(...Array.from({ length: 40 }, () => SENTENCE));
    const pdf = await read(buildPdf({ pages: Array.from({ length: 60 }, () => full) }));
    clearImmediate(next);
    expect(pdf.pages).toHaveLength(60);
    expect(turns).toBeGreaterThan(60);
  });

  it('moves the file to the thread, keeping none of its bytes here', async () => {
    const data = buildPdf({ pages: [page('a')] });
    await read(data);
    expect(data.buffer.detached).toBe(true);
    expect(threads.running()).toBe(0);
  });
});

describe('a file that cannot be read', () => {
  const pages = [page('Confidential text')];
  const damaged = 'is damaged or is not a PDF';

  it.each([
    ['of no bytes', () => new Uint8Array(0), 'is empty (0 bytes)'],
    ['that is a web page', () => new TextEncoder().encode('<p>Confidential</p>'), damaged],
    ['cut short', () => buildPdf({ pages }).slice(0, 300), damaged],
    ['of other bytes', () => new Uint8Array(5000).map((_, i) => (i * 7919) % 251), damaged],
    ['with its only page ruined', () => buildPdf({ pages, ruinedPages: [1] }), damaged],
    [
      'behind a password',
      () => buildPdf({ pages, passwordProtected: true }),
      'is password-protected',
    ],
  ])('rejects one %s, in words that quote none of it', async (_, build, message) => {
    const err = await read(build()).then(
      () => undefined,
      (reason: unknown) => reason,
    );
    expect(err).toBeInstanceOf(UnreadablePdfError);
    expect((err as Error).message).toBe(message);
    expect((err as Error).cause ?? '').not.toContain('Confidential');
    expect(threads.running()).toBe(0);
  });

  it('starts no thread for a file of no bytes', async () => {
    await expect(read(new Uint8Array(0))).rejects.toThrow('is empty (0 bytes)');
    expect(threads.started).toEqual([]);
  });

  it('leaves a ruined page empty and reads the ones around it', async () => {
    const pdf = await read(
      buildPdf({ pages: [page(SENTENCE), page('lost'), page(SENTENCE)], ruinedPages: [2] }),
    );
    expect(pdf.pages).toEqual([SENTENCE, '', SENTENCE]);
    expect(pdf.textlessPages).toEqual([2]);
  });

  it('rejects one whose page list breaks off, since the pages after are not known', async () => {
    const file = buildPdf({ pages: [page(SENTENCE), page('lost')], ruinedPages: [2] });
    await expect(read(file)).rejects.toThrow('is damaged or is not a PDF');
  });
});

describe('the reader’s thread', () => {
  it('reads a file whose pages are all misplaced, with nothing left unhandled here', async () => {
    const unhandled = vi.fn();
    process.on('unhandledRejection', unhandled);
    try {
      const pdf = await read(
        buildPdf({
          pages: [page('one'), page('two'), page('three'), page('four')],
          misplacedPages: [1, 2, 3, 4],
        }),
      );
      expect(pdf.pages).toEqual(['one', 'two', 'three', 'four']);
      await new Promise((resolve) => setImmediate(resolve));
      expect(unhandled).not.toHaveBeenCalled();
    } finally {
      process.off('unhandledRejection', unhandled);
    }
  });

  it.each([
    ['ends without an answer', 'process.exit(0)', 'exit code 0'],
    ['ends with an exit code', 'process.exit(3)', 'exit code 3'],
    ['throws', 'throw new TypeError("Confidential text")', 'TypeError'],
    [
      'throws an error with a code',
      'throw Object.assign(new Error("Confidential text"), { code: "ERR_WORKER_OUT_OF_MEMORY" })',
      'ERR_WORKER_OUT_OF_MEMORY',
    ],
  ])('counts as an unreadable file when it %s', async (_, code, cause) => {
    threads.code = code;
    await expect(read(buildPdf({ pages: [page('a')] }))).rejects.toMatchObject({
      name: 'UnreadablePdfError',
      message: 'stopped the PDF reader',
      cause,
    });
    expect(threads.running()).toBe(0);
  });

  it('counts as an unreadable file when its error comes before its word that it started', async () => {
    threads.code = 'throw new TypeError("Confidential text")';
    threads.onStart = (worker) => {
      const emit = worker.emit.bind(worker);
      let held: unknown;
      worker.emit = (event: string, value?: unknown) => {
        if (event === 'message') {
          held = value;
          return true;
        }
        const heard = emit(event, value);
        if (event === 'error') emit('message', held ?? 'started');
        return heard;
      };
    };
    await expect(read(buildPdf({ pages: [page('a')] }))).rejects.toMatchObject({
      name: 'UnreadablePdfError',
      cause: 'TypeError',
    });
  });

  it('is no fault of the file when the thread never started', async () => {
    threads.broken = true;
    await expect(read(buildPdf({ pages: [page('a')] }))).rejects.toMatchObject({
      name: 'PdfReaderDownError',
    });
    expect(threads.running()).toBe(0);
  });

  it('is given a heap limit, and neither of this process’s output streams', async () => {
    await read(buildPdf({ pages: [page('a')] }));
    expect(threads.started.map(({ options }) => options)).toEqual([
      expect.objectContaining({
        resourceLimits: { maxOldGenerationSizeMb: 512 },
        stderr: true,
        stdout: true,
      }),
    ]);
  });

  it('is not started for a call already cancelled', async () => {
    const reason = new Error('cancelled');
    const file = buildPdf({ pages: [page('a')] });
    await expect(read(file, AbortSignal.abort(reason))).rejects.toBe(reason);
    expect(threads.started).toEqual([]);
  });

  it.each([
    ['as it starts', undefined],
    ['while it is busy', 'for (;;) {}'],
  ])('is stopped by a cancellation %s', async (_, code) => {
    threads.code = code;
    const controller = new AbortController();
    const reason = new Error('cancelled');
    threads.onStart = (worker) => worker.once('online', () => controller.abort(reason));
    await expect(read(buildPdf({ pages: [page('a')] }), controller.signal)).rejects.toBe(reason);
    expect(threads.started).toHaveLength(1);
    expect(threads.running()).toBe(0);
  });
});
