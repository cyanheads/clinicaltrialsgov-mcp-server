/**
 * @fileoverview Tests for fetching a study's PDF and keeping its text: every answer
 * the file server can give, the call's time budget, cancellation, and the reads
 * calls share. `fetch` is stubbed, or real against a loopback server; the PDF is
 * read for real.
 * @module tests/services/study-documents/study-document-service
 */
import { createServer, type RequestListener, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { JsonRpcErrorCode, McpError } from '@cyanheads/mcp-ts-core/errors';
import { createMockContext } from '@cyanheads/mcp-ts-core/testing';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { ServerConfig } from '@/config/server-config.js';
import { remainingMs } from '@/services/clinical-trials/call-budget.js';
import type { StudyDocument } from '@/services/clinical-trials/types.js';
import {
  getStudyDocumentService,
  initStudyDocumentService,
  StudyDocumentService,
} from '@/services/study-documents/study-document-service.js';
import { buildPdf, page } from '../../helpers/pdf.js';
import { threads } from '../../helpers/threads.js';

vi.mock('node:worker_threads', async (importOriginal) =>
  (await import('../../helpers/threads.js')).recordThreads(await importOriginal()),
);

const HOST = 'https://cdn.clinicaltrials.gov';
const PATH = '/large-docs/22/NCT04184622/Prot_000.pdf';
const URL_ = `${HOST}${PATH}`;
const MIB = 1024 * 1024;
const BUDGET_MS = 50_000;

const config: ServerConfig = {
  apiBaseUrl: 'https://test.api/v2',
  requestTimeoutMs: 5000,
  maxPageSize: 100,
};

const listed = (overrides: Partial<StudyDocument> = {}): StudyDocument => ({
  downloadUrl: URL_,
  filename: 'Prot_000.pdf',
  size: 2048,
  uploadDate: '2023-01-19T15:00',
  ...overrides,
});

const pdfOf = (...lines: string[]) => buildPdf({ pages: [page(...lines)] });
/** An answer to a request, built afresh each time, since a body is read once. */
function serve(...response: ConstructorParameters<typeof Response>): () => Response {
  return () => new Response(...response);
}
const servePdf = (...lines: string[]) => serve(pdfOf(...lines));

const mockFetch = vi.fn<typeof fetch>();
const realFetch = globalThis.fetch;

/** Answer the requests in turn, the last answer repeating: an Error rejects, a function builds a response. */
function answer(...answers: (Error | (() => Response))[]) {
  mockFetch.mockImplementation(async () => {
    const next = answers[Math.min(mockFetch.mock.calls.length, answers.length) - 1];
    if (next instanceof Error || next === undefined) throw next;
    return next();
  });
}

/** A request that is answered only by its own signal's abort. */
const hang: typeof fetch = (_url, init) =>
  new Promise((_resolve, reject) => {
    init?.signal?.addEventListener('abort', () => reject(init.signal?.reason), { once: true });
  });

const signalOf = (call: number) => mockFetch.mock.calls[call]?.[1]?.signal;

/** What `pending` rejects with. */
async function failure(pending: Promise<unknown>): Promise<McpError> {
  const err = await pending.then(
    () => undefined,
    (reason: unknown) => reason,
  );
  expect(err).toBeInstanceOf(McpError);
  return err as McpError;
}

/** An error with all it carries, its causes included, as a log would write it. */
function everythingIn(err: unknown): string {
  if (!(err instanceof Error)) return String(err);
  const data = err instanceof McpError ? JSON.stringify(err.data) : '';
  return `${err.name} ${err.message} ${data} ${everythingIn(err.cause)}`;
}

let service: StudyDocumentService;

beforeEach(() => {
  threads.reset();
  mockFetch.mockReset();
  vi.stubGlobal('fetch', mockFetch);
  // No wait between attempts: the ladder's delays are the framework's to test.
  service = new StudyDocumentService(config, { baseBackoffMs: 0 });
});

afterEach(async () => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
  // No test may leave a thread: one that lives on fails here, on the hook's timeout.
  await threads.allEnded();
});

describe('one read', () => {
  it('fetches the listed file, following no redirect, and returns its text', async () => {
    answer(servePdf('9.2. Sample Size Determination'));
    const pdf = await service.read(listed(), createMockContext());
    expect(pdf.pages).toEqual(['9.2. Sample Size Determination']);
    expect(mockFetch).toHaveBeenCalledExactlyOnceWith(
      URL_,
      expect.objectContaining({ headers: { Accept: 'application/pdf' }, redirect: 'manual' }),
    );
  });

  it.each([408, 429, 500, 502, 503, 504])('outlasts an HTTP %i that clears', async (status) => {
    answer(serve('busy', { status }), servePdf('text'));
    expect((await service.read(listed(), createMockContext())).pages).toEqual(['text']);
    expect(mockFetch).toHaveBeenCalledTimes(2);
  });
});

describe('an answer that is not the file', () => {
  it.each([
    [429, 'rate_limited', JsonRpcErrorCode.RateLimited],
    [500, 'upstream_unavailable', JsonRpcErrorCode.ServiceUnavailable],
    [502, 'upstream_unavailable', JsonRpcErrorCode.ServiceUnavailable],
    [503, 'upstream_unavailable', JsonRpcErrorCode.ServiceUnavailable],
    [504, 'upstream_timeout', JsonRpcErrorCode.Timeout],
    [408, 'upstream_timeout', JsonRpcErrorCode.Timeout],
  ])('reports HTTP %i as %s after three requests', async (status, reason, code) => {
    answer(serve('Confidential text', { status }));
    const err = await failure(service.read(listed(), createMockContext()));
    expect(err).toMatchObject({ code, data: { path: PATH, reason } });
    expect(everythingIn(err)).not.toContain('Confidential');
    expect(mockFetch).toHaveBeenCalledTimes(3);
  });

  it.each([
    [301, 'upstream_rejected'],
    [302, 'upstream_rejected'],
    [307, 'upstream_rejected'],
    [401, 'upstream_rejected'],
    [403, 'upstream_rejected'],
    [410, 'upstream_rejected'],
    [501, 'upstream_rejected'],
    [505, 'upstream_unavailable'],
  ])('reports HTTP %i as %s after one request', async (status, reason) => {
    answer(serve('<p>Moved</p>', { status, headers: { location: 'https://other.example/x.pdf' } }));
    const err = await failure(service.read(listed(), createMockContext()));
    expect(err).toMatchObject({
      code: JsonRpcErrorCode.ServiceUnavailable,
      data: { path: PATH, reason },
    });
    expect(err.message).toContain(String(status));
    expect(mockFetch).toHaveBeenCalledTimes(1);
  });

  it('reports a listed file the server does not have as document_unavailable, asked for once', async () => {
    answer(serve('<html>Not found</html>', { status: 404 }));
    expect(await failure(service.read(listed(), createMockContext()))).toMatchObject({
      code: JsonRpcErrorCode.NotFound,
      message: `The study’s record lists this document, but ClinicalTrials.gov serves no file for it: ${URL_} answered HTTP 404.`,
      data: { downloadUrl: URL_, reason: 'document_unavailable' },
    });
    expect(mockFetch).toHaveBeenCalledTimes(1);
  });

  it.each([
    ['a web page', '<!DOCTYPE html><p>Confidential text</p>'],
    ['one behind a byte order mark', '\ufeff<html>Confidential text</html>'],
    ['one behind blank lines', `${'\r\n'.repeat(200)}<html>Confidential text</html>`],
  ])('takes %s sent with HTTP 200 for an outage, not a damaged file', async (_, body) => {
    answer(serve(body));
    const err = await failure(service.read(listed(), createMockContext()));
    expect(err).toMatchObject({
      code: JsonRpcErrorCode.ServiceUnavailable,
      message: `ClinicalTrials.gov file server unavailable after retries: ${PATH} returned HTML instead of a PDF.`,
      data: {
        lastError: 'Error: file server returned HTML instead of a PDF',
        path: PATH,
        reason: 'upstream_unavailable',
      },
    });
    expect(everythingIn(err)).not.toContain('Confidential');
    expect(mockFetch).toHaveBeenCalledTimes(3);
  });

  const pages = [page('Confidential text')];
  it.each([
    ['an empty body', () => new Uint8Array(0), 'is empty (0 bytes)'],
    ['a damaged file', () => buildPdf({ pages }).slice(0, 300), 'is damaged or is not a PDF'],
    [
      'a file behind a password',
      () => buildPdf({ pages, passwordProtected: true }),
      'is password-protected',
    ],
  ])('reports %s as document_unreadable, fetched once', async (_, build, why) => {
    answer(() => new Response(build()));
    const ctx = createMockContext();
    const err = await failure(service.read(listed(), ctx));
    expect(err).toMatchObject({
      code: JsonRpcErrorCode.SerializationError,
      message: `The file of Prot_000.pdf ${why}, so its text cannot be read here. It is at ${URL_}`,
      data: { downloadUrl: URL_, reason: 'document_unreadable' },
    });
    expect(everythingIn(err)).not.toContain('Confidential');
    expect(mockFetch).toHaveBeenCalledTimes(1);
  });

  it('keeps nothing from a failed read, and gives back its place', async () => {
    answer(serve(null, { status: 403 }), serve(null, { status: 404 }), serve(''), servePdf('text'));
    for (const reason of ['upstream_rejected', 'document_unavailable', 'document_unreadable']) {
      const err = await failure(service.read(listed(), createMockContext()));
      expect(err.data?.reason).toBe(reason);
    }
    expect((await service.read(listed(), createMockContext())).pages).toEqual(['text']);
  });
});

describe('a file over the size limit', () => {
  /** A body that counts the 1 MiB pieces taken from it, and whether it was given up. */
  function countedBody(pieces: number) {
    const seen = { cancelled: false, pulled: 0 };
    const piece = new Uint8Array(MIB);
    const body = new ReadableStream<Uint8Array>(
      {
        pull(controller) {
          if (seen.pulled === pieces) return controller.close();
          seen.pulled++;
          controller.enqueue(piece);
        },
        cancel() {
          seen.cancelled = true;
        },
      },
      { highWaterMark: 0 },
    );
    return { body, seen };
  }

  it('is refused by its declared length, with none of it read', async () => {
    const { body, seen } = countedBody(65);
    answer(serve(body, { headers: { 'content-length': String(64 * MIB + 1) } }));
    expect(await failure(service.read(listed(), createMockContext()))).toMatchObject({
      code: JsonRpcErrorCode.ValidationError,
      message: `The document’s file is over the 64 MiB this server reads. It is at ${URL_}`,
      data: {
        bytes: 64 * MIB + 1,
        downloadUrl: URL_,
        maxBytes: 64 * MIB,
        reason: 'document_too_large',
      },
    });
    expect(seen).toEqual({ cancelled: true, pulled: 0 });
    expect(mockFetch).toHaveBeenCalledTimes(1);
  });

  it('is given up as soon as it passes the limit, when it declares no length', async () => {
    const { body, seen } = countedBody(500);
    answer(serve(body));
    const err = await failure(service.read(listed(), createMockContext()));
    expect(err.data).toMatchObject({ bytes: 65 * MIB, reason: 'document_too_large' });
    expect(seen).toEqual({ cancelled: true, pulled: 65 });
  });

  it('is not one of exactly 64 MiB', async () => {
    threads.code = 'process.exit(0)';
    const { body, seen } = countedBody(64);
    answer(serve(body, { headers: { 'content-length': String(64 * MIB) } }));
    const err = await failure(service.read(listed(), createMockContext()));
    expect(err.data?.reason).toBe('document_unreadable');
    expect(seen.pulled).toBe(64);
  });
});

describe('a reader that does not start', () => {
  it('blames this server, not the file, and is tried afresh by the next call', async () => {
    threads.broken = true;
    answer(servePdf('text'));
    const err = await failure(service.read(listed(), createMockContext()));
    expect(err).toMatchObject({
      code: JsonRpcErrorCode.InternalError,
      message: `This server could not start its PDF reader, so it cannot read any document. The file is not at fault; it is at ${URL_}`,
    });
    expect(err.data).toEqual({ downloadUrl: URL_ });
    threads.broken = false;
    expect((await service.read(listed(), createMockContext())).pages).toEqual(['text']);
  });
});

describe('a connection that fails', () => {
  const withCode = (code: string) => Object.assign(new Error('fetch failed'), { code });

  it.each([
    ['as Bun reports it', withCode('ECONNRESET'), 'ECONNRESET'],
    [
      'as Node reports it',
      new TypeError('fetch failed', { cause: withCode('UND_ERR_SOCKET') }),
      'UND_ERR_SOCKET',
    ],
  ])('is retried when it dropped, %s', async (_, error, code) => {
    answer(error);
    expect(await failure(service.read(listed(), createMockContext()))).toMatchObject({
      message: `ClinicalTrials.gov file server unavailable after retries: the connection for ${PATH} failed (${code}).`,
      data: { lastError: code, path: PATH, reason: 'upstream_unavailable' },
    });
    expect(mockFetch).toHaveBeenCalledTimes(3);
  });

  it('is not retried when it was refused', async () => {
    answer(withCode('ECONNREFUSED'));
    expect(await failure(service.read(listed(), createMockContext()))).toMatchObject({
      message: `ClinicalTrials.gov file server unavailable: the connection for ${PATH} failed (ECONNREFUSED).`,
      data: { lastError: 'ECONNREFUSED', path: PATH, reason: 'upstream_unavailable' },
    });
    expect(mockFetch).toHaveBeenCalledTimes(1);
  });

  describe('over a real socket', () => {
    let server: Server;
    let requests: number;

    const listen = async (listener: RequestListener) => {
      requests = 0;
      server = createServer((req, res) => {
        requests++;
        listener(req, res);
      });
      await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
      vi.stubGlobal('fetch', realFetch);
      return listed({
        downloadUrl: `http://127.0.0.1:${(server.address() as AddressInfo).port}${PATH}`,
      });
    };

    afterEach(async () => {
      server.closeAllConnections();
      await new Promise((resolve) => server.close(resolve));
    });

    it('reads a file sent whole', async () => {
      const file = await listen((_req, res) => res.end(pdfOf('over the wire')));
      expect((await service.read(file, createMockContext())).pages).toEqual(['over the wire']);
      expect(requests).toBe(1);
    });

    it('retries a body cut short of its declared length', async () => {
      const file = await listen((_req, res) => {
        const pdf = pdfOf('over the wire');
        res.writeHead(200, { 'content-length': pdf.byteLength });
        res.write(pdf.slice(0, 200), () => res.destroy());
      });
      const err = await failure(service.read(file, createMockContext()));
      expect(err.data).toMatchObject({ path: PATH, reason: 'upstream_unavailable' });
      expect(requests).toBe(3);
    });

    it('does not follow a redirect', async () => {
      const file = await listen((req, res) => {
        if (req.url !== PATH) return res.end(pdfOf('elsewhere'));
        return res.writeHead(302, { location: '/elsewhere.pdf' }).end();
      });
      const err = await failure(service.read(file, createMockContext()));
      expect(err.data?.reason).toBe('upstream_rejected');
      expect(requests).toBe(1);
    });

    it('closes the connection of a body it does not read', async () => {
      let closed: Promise<unknown> = Promise.resolve();
      const file = await listen((_req, res) => {
        closed = new Promise((resolve) => res.once('close', () => resolve(undefined)));
        res.writeHead(404, { 'content-type': 'text/html' });
        res.write('<html>');
      });
      const err = await failure(service.read(file, createMockContext()));
      expect(err.data?.reason).toBe('document_unavailable');
      await closed;
    });
  });
});

describe('time', () => {
  beforeEach(() => vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'Date'] }));

  it.each([
    ['no answer', hang],
    [
      'a body that stalls',
      (async (_url, init) => {
        const body = new ReadableStream({
          start(controller) {
            controller.enqueue(new TextEncoder().encode('%PDF-1.7\n'));
            init?.signal?.addEventListener('abort', () => controller.error(init.signal?.reason));
          },
        });
        return new Response(body);
      }) as typeof fetch,
    ],
  ])('is up for an attempt with %s at the timeout, three times over', async (_, stall) => {
    mockFetch.mockImplementation(stall);
    const pending = failure(service.read(listed(), createMockContext()));
    // Three attempts of 5 s, and a millisecond before each retry.
    await vi.advanceTimersByTimeAsync(15_002);
    expect(await pending).toMatchObject({
      code: JsonRpcErrorCode.Timeout,
      data: { path: PATH, reason: 'upstream_timeout', timeoutMs: 5000 },
    });
    expect(mockFetch).toHaveBeenCalledTimes(3);
  });

  const outOfTime = {
    code: JsonRpcErrorCode.Timeout,
    message: `This call's 50000 ms time budget ran out before the text of Prot_000.pdf was read.`,
    data: { deadlineMs: BUDGET_MS, path: PATH, reason: 'retry_deadline_exceeded' },
  };

  /** A service whose attempts outlast the budget. */
  const patient = () => new StudyDocumentService({ ...config, requestTimeoutMs: 120_000 });

  it('sends nothing for a call whose budget is spent', async () => {
    const ctx = createMockContext();
    remainingMs(ctx);
    await vi.advanceTimersByTimeAsync(BUDGET_MS);
    expect(await failure(service.read(listed(), ctx))).toMatchObject(outOfTime);
    expect(mockFetch).not.toHaveBeenCalled();
  });

  it('counts the time the call spent before it came here', async () => {
    mockFetch.mockImplementation(hang);
    const ctx = createMockContext();
    remainingMs(ctx);
    await vi.advanceTimersByTimeAsync(BUDGET_MS - 1000);
    const settled = vi.fn();
    const pending = failure(patient().read(listed(), ctx)).finally(settled);
    await vi.advanceTimersByTimeAsync(999);
    expect(settled).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(1);
    expect(await pending).toMatchObject(outOfTime);
    expect(signalOf(0)?.aborted).toBe(true);
  });

  it('ends a call still waiting for a place, whose file is never asked for', async () => {
    service = patient();
    mockFetch.mockImplementation(hang);
    const ctx = createMockContext();
    remainingMs(ctx);
    await vi.advanceTimersByTimeAsync(1000);
    const ahead = ['a', 'b'].map((name) =>
      failure(service.read(listed({ downloadUrl: `${HOST}/${name}.pdf` }), createMockContext())),
    );
    const waiting = failure(service.read(listed(), ctx));
    await vi.advanceTimersByTimeAsync(BUDGET_MS - 1000);
    expect(await waiting).toMatchObject(outOfTime);
    expect(mockFetch.mock.calls.map(([url]) => url)).toEqual([`${HOST}/a.pdf`, `${HOST}/b.pdf`]);

    // The two ahead of it end in turn, and their places are free again.
    await vi.advanceTimersByTimeAsync(1000);
    for (const err of await Promise.all(ahead)) {
      expect(err.data?.reason).toBe('retry_deadline_exceeded');
    }
    vi.useRealTimers();
    answer(servePdf('text'));
    expect((await service.read(listed(), createMockContext())).pages).toEqual(['text']);
  });

  it('reports a rate limit when the budget runs out after one', async () => {
    // The first attempt runs out its 45 s, the second is refused, and the third hangs.
    mockFetch.mockImplementation((url, init) =>
      mockFetch.mock.calls.length === 2
        ? Promise.resolve(new Response('', { status: 429 }))
        : hang(url, init),
    );
    const slow = new StudyDocumentService({ ...config, requestTimeoutMs: 45_000 });
    const pending = failure(slow.read(listed(), createMockContext()));
    const other = failure(slow.read(listed(), createMockContext()));
    await vi.advanceTimersByTimeAsync(BUDGET_MS);
    const limited = {
      code: JsonRpcErrorCode.RateLimited,
      message: `Rate limited by ClinicalTrials.gov until this call's 50000 ms time budget ran out`,
      data: { path: PATH, reason: 'rate_limited' },
    };
    expect(await pending).toMatchObject(limited);
    expect(await other).toMatchObject(limited);
  });

  it('does not report a rate limit a later attempt got past', async () => {
    mockFetch.mockImplementation((url, init) =>
      mockFetch.mock.calls.length === 1
        ? Promise.resolve(new Response('', { status: 429 }))
        : mockFetch.mock.calls.length === 2
          ? Promise.resolve(new Response('', { status: 503 }))
          : hang(url, init),
    );
    const pending = failure(patient().read(listed(), createMockContext()));
    await vi.advanceTimersByTimeAsync(BUDGET_MS);
    expect(await pending).toMatchObject(outOfTime);
  });

  it('does not report the rate limit that ended an earlier read', async () => {
    service = patient();
    answer(serve('', { status: 429 }));
    const earlier = failure(service.read(listed(), createMockContext()));
    await vi.advanceTimersByTimeAsync(BUDGET_MS);
    expect((await earlier).message).toBe('Rate limited by ClinicalTrials.gov after 2 retries');
    mockFetch.mockImplementation(hang);
    const pending = failure(service.read(listed(), createMockContext()));
    await vi.advanceTimersByTimeAsync(BUDGET_MS);
    expect(await pending).toMatchObject(outOfTime);
  });

  it('ends a call while the file is being read, and the thread with it', async () => {
    answer(servePdf('text'));
    threads.code = 'for (;;) {}';
    const started = new Promise<void>((resolve) => {
      threads.onStart = (worker) => worker.once('online', () => resolve());
    });
    const pending = failure(service.read(listed(), createMockContext()));
    await started;
    await vi.advanceTimersByTimeAsync(BUDGET_MS);
    expect(await pending).toMatchObject(outOfTime);
    await threads.allEnded();
  });

  it('keeps a text for an hour', async () => {
    vi.useRealTimers();
    vi.useFakeTimers({ toFake: ['Date'] });
    answer(servePdf('first'), servePdf('second'));
    const pages = async () => (await service.read(listed(), createMockContext())).pages;
    expect(await pages()).toEqual(['first']);
    vi.setSystemTime(Date.now() + 60 * 60 * 1000 - 1);
    expect(await pages()).toEqual(['first']);
    vi.setSystemTime(Date.now() + 1);
    expect(await pages()).toEqual(['second']);
  });
});

describe('the text kept between calls', () => {
  it('answers a second call for the document without a request', async () => {
    answer(servePdf('text'));
    const first = await service.read(listed(), createMockContext());
    expect(await service.read(listed(), createMockContext())).toBe(first);
    expect(mockFetch).toHaveBeenCalledTimes(1);
  });

  it.each([
    [
      'the same filename under another study',
      { downloadUrl: `${HOST}/large-docs/23/NCT04184623/Prot_000.pdf` },
    ],
    [
      'another document of the study',
      {
        downloadUrl: `${HOST}/large-docs/22/NCT04184622/SAP_001.pdf`,
        filename: 'SAP_001.pdf',
      },
    ],
    ['a replacement uploaded later', { uploadDate: '2024-02-01T09:00' }],
    ['a replacement of another size', { size: 4096 }],
  ])('is not given for %s', async (_, other) => {
    answer(servePdf('first'), servePdf('second'));
    expect((await service.read(listed(), createMockContext())).pages).toEqual(['first']);
    expect((await service.read(listed(other), createMockContext())).pages).toEqual(['second']);
    expect((await service.read(listed(), createMockContext())).pages).toEqual(['first']);
    expect(mockFetch).toHaveBeenCalledTimes(2);
  });

  it('makes room for a new one by dropping the one longest unused', async () => {
    // Two texts of this length fit in the 32 MiB kept, and three do not.
    threads.code = `require('node:worker_threads').parentPort.postMessage({
      missingCharacterMaps: [], outline: [], pages: ['x'.repeat(6_000_000)],
    });`;
    answer(servePdf('text'));
    const urlOf = (name: string) => `${HOST}/${name}.pdf`;
    for (const name of ['a', 'b', 'a', 'c', 'a', 'b'])
      await service.read(listed({ downloadUrl: urlOf(name) }), createMockContext());
    expect(mockFetch.mock.calls.map(([url]) => url)).toEqual(['a', 'b', 'c', 'b'].map(urlOf));
  });
});

describe('calls at the same time', () => {
  /** `count` calls, each with its own way to cancel. */
  const callers = (count: number) =>
    Array.from({ length: count }, () => {
      const call = new AbortController();
      return { cancel: () => call.abort(), ctx: createMockContext({ signal: call.signal }) };
    });

  /** Holds the file back until `release`, or fails with the request's own abort. */
  function heldFile(...lines: string[]) {
    const held = Promise.withResolvers<void>();
    mockFetch.mockImplementation((url, init) =>
      Promise.race([held.promise.then(servePdf(...lines)), hang(url, init)]),
    );
    return held.resolve;
  }

  const cancelled = {
    code: JsonRpcErrorCode.RequestCancelled,
    message: 'Request cancelled by caller',
    data: { path: PATH },
  };

  it('share one fetch and one text', async () => {
    const release = heldFile('text');
    const reads = callers(3).map(({ ctx }) => service.read(listed(), ctx));
    release();
    const [first, ...rest] = await Promise.all(reads);
    expect(first?.pages).toEqual(['text']);
    for (const other of rest) expect(other).toBe(first);
    expect(mockFetch).toHaveBeenCalledTimes(1);
  });

  it.each([
    ['first', 0],
    ['second', 1],
  ])('go on when the %s of two is cancelled', async (_, leaving) => {
    const release = heldFile('text');
    const pair = callers(2);
    const reads = pair.map(({ ctx }) => service.read(listed(), ctx));
    const left = failure(reads[leaving] as Promise<unknown>);
    pair[leaving]?.cancel();
    expect(await left).toMatchObject(cancelled);
    expect(signalOf(0)?.aborted).toBe(false);
    release();
    expect((await reads[1 - leaving])?.pages).toEqual(['text']);
    expect(mockFetch).toHaveBeenCalledTimes(1);
  });

  it('stop the fetch when both are cancelled, and leave nothing behind', async () => {
    heldFile('never');
    const pair = callers(2);
    const reads = pair.map(({ ctx }) => failure(service.read(listed(), ctx)));
    for (const { cancel } of pair) cancel();
    for (const err of await Promise.all(reads)) expect(err).toMatchObject(cancelled);
    expect(signalOf(0)?.aborted).toBe(true);

    answer(servePdf('text'));
    expect((await service.read(listed(), createMockContext())).pages).toEqual(['text']);
    expect(mockFetch).toHaveBeenCalledTimes(2);
  });

  it('stop the reading thread when the last is cancelled', async () => {
    answer(servePdf('text'));
    threads.code = 'for (;;) {}';
    const [caller] = callers(1);
    threads.onStart = (worker) => worker.once('online', () => caller?.cancel());
    expect(await failure(service.read(listed(), caller?.ctx ?? createMockContext()))).toMatchObject(
      cancelled,
    );
    // The place is given back once the thread is gone, so two more reads both run.
    threads.reset();
    const others = ['a', 'b'].map((name) => listed({ downloadUrl: `${HOST}/${name}.pdf` }));
    const texts = await Promise.all(others.map((file) => service.read(file, createMockContext())));
    expect(texts.map(({ pages }) => pages)).toEqual([['text'], ['text']]);
  });

  it('send nothing for a call already cancelled', async () => {
    const [caller] = callers(1);
    caller?.cancel();
    const err = await failure(service.read(listed(), caller?.ctx ?? createMockContext()));
    expect(err).toMatchObject(cancelled);
    expect(mockFetch).not.toHaveBeenCalled();
  });

  it('read two files at once, and the rest in the order they were asked for', async () => {
    const waiting = new Map<string, () => void>();
    mockFetch.mockImplementation(async (url) => {
      await new Promise<void>((resolve) => waiting.set(String(url), resolve));
      return servePdf('text')();
    });
    const urls = ['a', 'b', 'c', 'd'].map((name) => `${HOST}/${name}.pdf`);
    const reads = urls.map((downloadUrl) =>
      service.read(listed({ downloadUrl }), createMockContext()),
    );
    await vi.waitFor(() => expect([...waiting.keys()]).toEqual(urls.slice(0, 2)));
    waiting.get(urls[1] ?? '')?.();
    await reads[1];
    expect([...waiting.keys()]).toEqual(urls.slice(0, 3));
    waiting.get(urls[0] ?? '')?.();
    waiting.get(urls[2] ?? '')?.();
    await vi.waitFor(() => expect([...waiting.keys()]).toEqual(urls));
    waiting.get(urls[3] ?? '')?.();
    expect(await Promise.all(reads)).toHaveLength(4);
  });
});

describe('log records', () => {
  it('carry the path and no text of the file', async () => {
    answer(serve('Confidential text', { status: 503 }), servePdf('Confidential text'));
    const ctx = createMockContext();
    await service.read(listed(), ctx);
    const { calls } = ctx.log as unknown as { calls: unknown[] };
    expect(calls).toEqual([{ level: 'debug', msg: 'readStudyDocument', data: { path: PATH } }]);
  });
});

describe('getStudyDocumentService', () => {
  it('returns the one service initStudyDocumentService made', () => {
    initStudyDocumentService();
    expect(getStudyDocumentService()).toBeInstanceOf(StudyDocumentService);
    expect(getStudyDocumentService()).toBe(getStudyDocumentService());
  });
});
