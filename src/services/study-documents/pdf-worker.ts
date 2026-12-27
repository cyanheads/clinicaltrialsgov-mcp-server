/**
 * @fileoverview The thread readPdf starts for one PDF: says it has started, reads
 * the bytes it was started with, posts one PdfReading, and is done. A thread loads
 * this file as it is, from `src/` and from `dist/` alike, so it imports packages
 * only.
 * @module services/study-documents/pdf-worker
 */
import { parentPort, workerData } from 'node:worker_threads';
import { extractOutline, extractText, getDocumentProxy, type OutlineItem } from 'unpdf';

/** What a PDF held, as pdf.js gives it, or the name of the error that kept it from being read. */
export type PdfReading =
  | { failure: string }
  | {
      missingCharacterMaps: string[];
      outline: OutlineItem[];
      /** Each page's text, in PDF order; undefined for a page pdf.js cannot open in a file it can. */
      pages: (string | undefined)[];
    };

/** What the thread posts: `started` once its imports are loaded, so that a later end is the file's doing, then the reading. */
export type PdfWorkerMessage = 'started' | PdfReading;

type PdfDocument = Awaited<ReturnType<typeof getDocumentProxy>>;

/** What pdf.js rethrows an error met in a page's own objects as. */
const PAGE_FAULT = 'UnknownErrorException';

async function readPage(pdf: PdfDocument, number: number): Promise<string | undefined> {
  try {
    const { text } = await extractText(pdf, { pages: [number] });
    (await pdf.getPage(number)).cleanup();
    return text[0];
  } catch (err) {
    if (err instanceof Error && err.name === PAGE_FAULT) return;
    throw err;
  }
}

/** pdf.js gets the bytes alone: the factory, the one way it asks for another file, answers nothing. */
async function read(data: Uint8Array): Promise<PdfReading> {
  const missingCharacterMaps = new Set<string>();
  class NoFiles {
    fetch({ filename, kind }: { filename: string; kind: string }): Promise<never> {
      if (kind === 'cMapUrl') missingCharacterMaps.add(filename.replace(/\.bcmap$/, ''));
      return Promise.reject(new Error('No other file is read.'));
    }
  }
  const pdf = await getDocumentProxy(data, { BinaryDataFactory: NoFiles, verbosity: 0 });
  const pages: (string | undefined)[] = [];
  for (let number = 1; number <= pdf.numPages; number++) pages.push(await readPage(pdf, number));
  return {
    missingCharacterMaps: [...missingCharacterMaps],
    outline: await extractOutline(pdf),
    pages,
  };
}

parentPort?.postMessage('started' satisfies PdfWorkerMessage);

// pdf.js looks ahead at every page of a damaged file and drops the failures it does not
// come to, then reads the file another way. What the reading needs, `read` awaits.
process.on('unhandledRejection', () => {});

parentPort?.postMessage(
  await read(workerData).catch(
    (err: unknown): PdfReading => ({ failure: err instanceof Error ? err.name : typeof err }),
  ),
);
