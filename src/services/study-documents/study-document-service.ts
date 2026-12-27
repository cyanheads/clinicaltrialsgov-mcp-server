/**
 * @fileoverview Fetches a study's uploaded PDF from the ClinicalTrials.gov file
 * server and keeps its text for the calls that follow.
 * @module services/study-documents/study-document-service
 */
import type { Context } from '@cyanheads/mcp-ts-core';
import {
  internalError,
  McpError,
  notFound,
  rateLimited,
  requestCancelled,
  serializationError,
  timeout,
  validationError,
} from '@cyanheads/mcp-ts-core/errors';
import { BoundedCache, createPacer, withRetry } from '@cyanheads/mcp-ts-core/utils';
import { getServerConfig, type ServerConfig } from '@/config/server-config.js';
import { CALL_BUDGET_MS, remainingMs } from '../clinical-trials/call-budget.js';
import type { StudyDocument } from '../clinical-trials/types.js';
import {
  connectionFailure,
  exhausted,
  type FailedAttempt,
  isMarkup,
  RETRYABLE_STATUS,
  type RetryableFailure,
  untranslatedStatus,
} from '../clinical-trials/upstream-failures.js';
import { PdfReaderDownError, type PdfText, readPdf, UnreadablePdfError } from './pdf-text.js';

/**
 * Most a file may have, in MiB: twice the largest the registry lists (33,548,883
 * bytes, December 2026), so only a body that is not one of its documents meets it.
 */
const MAX_DOCUMENT_MIB = 64;
const MAX_DOCUMENT_BYTES = MAX_DOCUMENT_MIB * 1024 * 1024;
/** Files fetched and read at once, whoever asked: each holds its bytes and a thread until it is read. */
const MAX_CONCURRENT_READS = 2;
/**
 * Text kept between calls. The longest document measured is 0.7 M characters, 1.4 MB
 * at most, so this holds twenty such documents, or several hundred of the usual length.
 */
const CACHE_BYTES = 32 * 1024 * 1024;
/** How long text is kept: the file server's own `max-age`. */
const CACHE_TTL_MS = 60 * 60 * 1000;
const MAX_RETRIES = 2;
const BASE_BACKOFF_MS = 1000;
const MAX_BACKOFF_MS = 10_000;
/** Bytes at the start of a file that show whether it is a web page, blank lines before the first tag included. */
const OPENING_BYTES = 1024;

/** One request's outcome: the file, or a failure a retry may clear. Every other failure is thrown. */
type Attempt = { bytes: Uint8Array<ArrayBuffer>; ok: true } | ({ ok: false } & FailedAttempt);

/** Overrides for tests. */
export interface StudyDocumentServiceOptions {
  baseBackoffMs?: number;
}

export class StudyDocumentService {
  private readonly timeoutMs: number;
  private readonly baseBackoffMs: number;
  private readonly texts = new BoundedCache<PdfText>({
    name: 'study-documents',
    maxBytes: CACHE_BYTES,
    ttlMs: CACHE_TTL_MS,
  });
  /** The rate limit each read under way last met, by its key in `texts`, until an attempt fails otherwise. */
  private readonly rateLimits = new Map<string, McpError>();
  private readonly pacer = createPacer({
    name: 'cdn.clinicaltrials.gov',
    maxConcurrent: MAX_CONCURRENT_READS,
  });

  constructor(config: ServerConfig, options: StudyDocumentServiceOptions = {}) {
    this.timeoutMs = config.requestTimeoutMs;
    this.baseBackoffMs = options.baseBackoffMs ?? BASE_BACKOFF_MS;
  }

  /**
   * The text of `document`, read once for every call that asks within the hour.
   * Calls that ask while it is being read wait on that one read, each on its own
   * cancellation and time budget; the last to leave stops it. The key carries the
   * upload date and size, so a replaced file is read afresh. A budget that runs out
   * after a 429 ends as `rate_limited`, as a record request does.
   */
  async read(document: StudyDocument, ctx: Context): Promise<PdfText> {
    const path = new URL(document.downloadUrl).pathname;
    ctx.log.debug('readStudyDocument', { path });
    const outOfTime = (cause?: unknown) =>
      timeout(
        `This call's ${CALL_BUDGET_MS} ms time budget ran out before the text of ${document.filename} was read.`,
        { path, reason: 'retry_deadline_exceeded', deadlineMs: CALL_BUDGET_MS },
        { cause },
      );
    if (ctx.signal.aborted) throw requestCancelled('Request cancelled by caller', { path });
    const leftMs = remainingMs(ctx);
    if (leftMs === 0) throw outOfTime();
    const key = [path, document.uploadDate, document.size].join('|');
    const budget = new AbortController();
    let limited: McpError | undefined;
    const timer = setTimeout(() => {
      // Read first: the abort can end the read, which clears it.
      limited = this.rateLimits.get(key);
      budget.abort();
    }, leftMs);
    try {
      return await this.texts.getOrLoad(
        key,
        (signal) => this.pacer.run((slot) => this.load(document, path, key, slot, ctx), { signal }),
        { signal: AbortSignal.any([ctx.signal, budget.signal]) },
      );
    } catch (err) {
      if (ctx.signal.aborted) {
        throw requestCancelled('Request cancelled by caller', { path }, { cause: err });
      }
      if (budget.signal.aborted) {
        if (!limited) throw outOfTime(err);
        throw rateLimited(
          `Rate limited by ClinicalTrials.gov until this call's ${CALL_BUDGET_MS} ms time budget ran out`,
          limited.data,
          { cause: err },
        );
      }
      throw err;
    } finally {
      clearTimeout(timer);
    }
  }

  private async load(
    { downloadUrl, filename }: StudyDocument,
    path: string,
    key: string,
    signal: AbortSignal,
    ctx: Context,
  ): Promise<PdfText> {
    const bytes = await this.fetchFile(downloadUrl, path, key, signal, ctx);
    try {
      return await readPdf(bytes, signal);
    } catch (err) {
      if (err instanceof PdfReaderDownError) {
        throw internalError(
          `This server could not start its PDF reader, so it cannot read any document. The file is not at fault; it is at ${downloadUrl}`,
          { downloadUrl },
          { cause: err },
        );
      }
      if (!(err instanceof UnreadablePdfError)) throw err;
      throw serializationError(
        `The file of ${filename} ${err.message}, so its text cannot be read here. It is at ${downloadUrl}`,
        { downloadUrl, reason: 'document_unreadable' },
        { cause: err },
      );
    }
  }

  /** GET one file, retrying what a retry may clear. `ctx` is for its log records alone: the read can outlive the call. */
  private async fetchFile(
    url: string,
    path: string,
    key: string,
    signal: AbortSignal,
    ctx: Context,
  ): Promise<Uint8Array<ArrayBuffer>> {
    let last: FailedAttempt | undefined;
    try {
      return await withRetry(
        async ({ signal: attemptSignal }) => {
          const outcome = await this.attempt(url, path, attemptSignal);
          if (outcome.ok) return outcome.bytes;
          last = outcome;
          if (last.spent.data?.reason === 'rate_limited') this.rateLimits.set(key, last.spent);
          else this.rateLimits.delete(key);
          throw outcome.spent;
        },
        {
          maxRetries: MAX_RETRIES,
          baseDelayMs: this.baseBackoffMs,
          maxDelayMs: MAX_BACKOFF_MS,
          signal,
          context: ctx,
          operation: `ClinicalTrials.gov ${path}`,
          isTransient: (err) => err === last?.spent,
        },
      );
    } catch (err) {
      // Retries spent: the last failure as this server words it, not the retry helper's rewrap.
      if (last !== undefined && err instanceof Error && err.cause === last.spent) throw last.spent;
      throw err;
    } finally {
      this.rateLimits.delete(key);
    }
  }

  /**
   * One request. A redirect is refused rather than followed, so a file only ever
   * comes from the host the URL was built with.
   */
  private async attempt(url: string, path: string, signal: AbortSignal): Promise<Attempt> {
    const attemptTimeout = new AbortController();
    const timer = setTimeout(
      () => attemptTimeout.abort(new DOMException('The operation timed out.', 'TimeoutError')),
      this.timeoutMs,
    );
    const retry = (failure: RetryableFailure): Attempt => ({
      ok: false,
      failure,
      spent: exhausted(path, failure, MAX_RETRIES, 'file server'),
    });
    try {
      const res = await fetch(url, {
        headers: { Accept: 'application/pdf' },
        redirect: 'manual',
        signal: AbortSignal.any([signal, attemptTimeout.signal]),
      });
      if (res.status === 200) {
        const bytes = await readBody(res, url);
        return isMarkup(new TextDecoder().decode(bytes.subarray(0, OPENING_BYTES)))
          ? retry({ kind: 'body', what: 'HTML instead of a PDF' })
          : { ok: true, bytes };
      }
      if (res.status === 404) {
        await res.body?.cancel();
        throw notFound(
          `The study’s record lists this document, but ClinicalTrials.gov serves no file for it: ${url} answered HTTP 404.`,
          { downloadUrl: url, reason: 'document_unavailable' },
        );
      }
      if (RETRYABLE_STATUS.has(res.status)) {
        await res.body?.cancel();
        return retry({ kind: 'status', status: res.status });
      }
      throw await untranslatedStatus(res, path);
    } catch (err) {
      if (err instanceof McpError || signal.aborted) throw err;
      if (attemptTimeout.signal.aborted)
        return retry({ kind: 'timeout', timeoutMs: this.timeoutMs });
      return retry(connectionFailure(err, path, 'file server'));
    } finally {
      clearTimeout(timer);
    }
  }
}

/** A response's body, given up as soon as it is past MAX_DOCUMENT_BYTES, by its declared length or its own. */
async function readBody(res: Response, url: string): Promise<Uint8Array<ArrayBuffer>> {
  const tooLarge = (bytes: number) =>
    validationError(
      `The document’s file is over the ${MAX_DOCUMENT_MIB} MiB this server reads. It is at ${url}`,
      { bytes, downloadUrl: url, maxBytes: MAX_DOCUMENT_BYTES, reason: 'document_too_large' },
    );
  const declared = Number(res.headers.get('content-length'));
  if (declared > MAX_DOCUMENT_BYTES) {
    await res.body?.cancel();
    throw tooLarge(declared);
  }
  const chunks: Uint8Array[] = [];
  let size = 0;
  for await (const chunk of res.body ?? []) {
    size += chunk.byteLength;
    if (size > MAX_DOCUMENT_BYTES) throw tooLarge(size);
    chunks.push(chunk);
  }
  const bytes = new Uint8Array(size);
  let offset = 0;
  for (const chunk of chunks) {
    bytes.set(chunk, offset);
    offset += chunk.byteLength;
  }
  return bytes;
}

let _service: StudyDocumentService | undefined;

/** Initialize the study document service. Call from createApp setup(). */
export function initStudyDocumentService(): void {
  _service = new StudyDocumentService(getServerConfig());
}

/** Get the initialized study document service. */
export function getStudyDocumentService(): StudyDocumentService {
  if (!_service)
    throw internalError(
      'StudyDocumentService not initialized — call initStudyDocumentService() in setup()',
    );
  return _service;
}
