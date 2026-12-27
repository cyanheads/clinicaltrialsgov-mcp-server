/**
 * @fileoverview Reads the text layer of a PDF, page by page, with its outline
 * and the pages whose text cannot be trusted to say what the page shows.
 * @module services/study-documents/pdf-text
 */
import { extname } from 'node:path';
import { Worker } from 'node:worker_threads';
import type { OutlineItem } from 'unpdf';
import { cleanText, findContentsPages, findGarbledPages, findTextlessPages } from './page-text.js';
import type { PdfReading, PdfWorkerMessage } from './pdf-worker.js';

/** One bookmark of a PDF. */
export interface OutlineEntry {
  /** 1 for a top-level entry, one more for each level under it. */
  level: number;
  /** The PDF page it opens, from 1. Absent when it leads nowhere. */
  page?: number;
  title: string;
}

/** The text of one PDF and what its reader needs to know about it. */
export interface PdfText {
  /** Characters of text on all pages. */
  characters: number;
  /** Pages that list the document's sections, by their dotted lines to a page number. */
  contentsPages: number[];
  /** Pages with letters that come out as other characters, on some lines or all: their font names none. */
  garbledPages: number[];
  /** Character maps a font of the PDF needs and this reader does not carry. Text set in it is missing. */
  missingCharacterMaps: string[];
  outline: OutlineEntry[];
  /** Each page's text, in PDF order. Empty for a page that holds none, and for a damaged one. */
  pages: string[];
  /** Pages with little or no text of their own past a running header or footer. */
  textlessPages: number[];
}

/** A file that arrived whole and whose text cannot be read. `message` completes "the file …". */
export class UnreadablePdfError extends Error {
  override readonly name = 'UnreadablePdfError';
}

/** The reader's thread ended before it had started: a file missing from the installation, or no room for a thread. */
export class PdfReaderDownError extends Error {
  override readonly name = 'PdfReaderDownError';
}

const DAMAGED = 'is damaged or is not a PDF';
/** Why a file was not read, by the name of what pdf.js threw. */
const UNREADABLE = new Map([
  ['InvalidPDFException', DAMAGED],
  ['PasswordException', 'is password-protected'],
  ['UnknownErrorException', DAMAGED],
]);

/** The worker's file, beside this one and of its kind: `.ts` in `src/`, `.js` in `dist/`. */
const WORKER_FILE = new URL(`./pdf-worker${extname(import.meta.url)}`, import.meta.url);
/** Heap limit of one worker, in MB. */
const WORKER_HEAP_MB = 512;

/**
 * What a worker thread of its own makes of `data`. The bytes move to the thread and
 * the text comes back as a copy, so nothing kept from it holds the file. A thread
 * that ends without an answer once it has started is a failure like any other. However
 * this settles, the thread is gone first.
 *
 * @throws {PdfReaderDownError} when the thread ends before it has started; `signal`'s
 * reason once it aborts, which stops the thread wherever it is.
 */
async function readInWorker(
  data: Uint8Array<ArrayBuffer>,
  signal: AbortSignal,
): Promise<PdfReading> {
  signal.throwIfAborted();
  const { promise, reject, resolve } = Promise.withResolvers<PdfReading>();
  const worker = new Worker(WORKER_FILE, {
    resourceLimits: { maxOldGenerationSizeMb: WORKER_HEAP_MB },
    // Kept from this process's own streams: under stdio, stdout is the MCP channel.
    stderr: true,
    stdout: true,
    transferList: [data.buffer],
    workerData: data,
  });
  const onAbort = () => reject(signal.reason);
  signal.addEventListener('abort', onAbort, { once: true });
  let started = false;
  let thrown: NodeJS.ErrnoException | undefined;
  worker
    .on('message', (message: PdfWorkerMessage) => {
      if (message === 'started') started = true;
      else resolve(message);
    })
    .once('error', (err: NodeJS.ErrnoException) => {
      thrown = err;
    })
    // Judged here, not on the error: Node can deliver an error before a message posted ahead of it.
    .once('exit', (code) => {
      if (started) resolve({ failure: thrown?.code ?? thrown?.name ?? `exit code ${code}` });
      else reject(new PdfReaderDownError('did not start', { cause: thrown ?? code }));
    });
  try {
    return await promise;
  } finally {
    signal.removeEventListener('abort', onAbort);
    await worker.terminate();
  }
}

function flattenOutline(items: readonly OutlineItem[], level = 1): OutlineEntry[] {
  return items.flatMap(({ items: children, targetPageNumber, title }) => [
    {
      level,
      ...(targetPageNumber === null ? {} : { page: targetPageNumber }),
      title: cleanText(title).replace(/\s+/g, ' ').trim(),
    },
    ...flattenOutline(children, level + 1),
  ]);
}

/**
 * Read every page of `data`, on a thread of its own, so a long file holds up no other
 * call. Takes ownership of `data`, which must span its whole buffer.
 *
 * @throws {UnreadablePdfError} when the bytes are not a PDF this reader can open;
 * {PdfReaderDownError} when no file can be read; `signal`'s reason once it aborts.
 */
export async function readPdf(
  data: Uint8Array<ArrayBuffer>,
  signal: AbortSignal,
): Promise<PdfText> {
  if (data.byteLength === 0) throw new UnreadablePdfError('is empty (0 bytes)');
  const reading = await readInWorker(data, signal);
  if ('failure' in reading) {
    const { failure } = reading;
    throw new UnreadablePdfError(UNREADABLE.get(failure) ?? 'stopped the PDF reader', {
      cause: failure,
    });
  }
  // pdf.js ends the page list at a page it cannot get past, so how many follow is not known.
  if (reading.pages.at(-1) === undefined) throw new UnreadablePdfError(DAMAGED);
  const pages = reading.pages.map((text = '') => cleanText(text));
  return {
    characters: pages.reduce((total, text) => total + text.length, 0),
    contentsPages: findContentsPages(pages),
    garbledPages: findGarbledPages(pages),
    missingCharacterMaps: reading.missingCharacterMaps,
    outline: flattenOutline(reading.outline),
    pages,
    textlessPages: findTextlessPages(pages),
  };
}
