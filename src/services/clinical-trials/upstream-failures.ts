/**
 * @fileoverview How a failed request to ClinicalTrials.gov is classed: what a
 * retry may clear, and the typed error each failure ends in.
 * @module services/clinical-trials/upstream-failures
 */
import {
  JsonRpcErrorCode,
  type McpError,
  rateLimited,
  serviceUnavailable,
  timeout,
} from '@cyanheads/mcp-ts-core/errors';
import { httpErrorFromResponse } from '@cyanheads/mcp-ts-core/utils';

export const RETRYABLE_STATUS = new Set([408, 429, 500, 502, 503, 504]);

/** Which ClinicalTrials.gov route an error names. */
type Source = 'API' | 'file server';

/**
 * Transport codes of a connection that dropped or timed out mid-request,
 * retried like a 5xx. Bun's fetch carries the code on the rejection itself and
 * reports every dropped connection as `ECONNRESET`; Node's carries it only on
 * its `cause`, as `ECONNRESET` for a reset, `UND_ERR_SOCKET` for a socket the
 * other side closed before or during the response, and
 * `UND_ERR_CONNECT_TIMEOUT` for undici's 10 s connect timeout (measured on
 * Node 26). A refused connection or an unresolved host name is not among them
 * (UNREACHABLE_NETWORK_CODES).
 */
const TRANSIENT_NETWORK_CODES = new Set([
  'ECONNRESET',
  'ETIMEDOUT',
  'UND_ERR_SOCKET',
  'UND_ERR_CONNECT_TIMEOUT',
]);
/**
 * Transport codes of a refused connection or an unresolved host name — the
 * same on Bun's rejection and on Node's `cause` (measured on Bun 1.4 and
 * Node 26). The same request meets the same failure, so it is sent once, and
 * ends as an outage.
 */
const UNREACHABLE_NETWORK_CODES = new Set(['ECONNREFUSED', 'ENOTFOUND']);

export function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

/** Whether an upstream body is a markup page (an HTML error page, an XML fault) rather than the API's own text. */
export function isMarkup(text: string): boolean {
  return text.trimStart().startsWith('<');
}

/**
 * An attempt's failure that a retry may clear: a status in RETRYABLE_STATUS, a
 * 200 body no consumer can read, a dropped or timed-out connection (by its
 * transport code), or the attempt running out its own timeout.
 */
export type RetryableFailure =
  | { kind: 'body'; what: string }
  | { kind: 'connection'; code: string }
  | { kind: 'status'; status: number }
  | { kind: 'timeout'; timeoutMs: number };

/**
 * The error a request ends with once every attempt failed in a way a retry may
 * clear, built from the last of them: a 429 is a rate limit; a 408, a 504, or
 * an attempt that ran out its own timeout an upstream timeout; anything else —
 * a 500, 502, or 503, a 200 body no consumer can read, a dropped or timed-out
 * connection — an outage of `source`, named for its route. `data.lastError` is
 * fixed text or a transport code, never text from upstream or a runtime.
 */
export function exhausted(
  path: string,
  failure: RetryableFailure,
  retries: number,
  source: Source = 'API',
): McpError {
  const outage = (what: string, data: Record<string, unknown>) =>
    serviceUnavailable(`ClinicalTrials.gov ${source} unavailable after retries: ${what}.`, {
      path,
      ...data,
      reason: 'upstream_unavailable',
    });
  switch (failure.kind) {
    case 'status': {
      const { status } = failure;
      const lastError = `Error: HTTP ${status}`;
      if (status === 429) {
        return rateLimited(`Rate limited by ClinicalTrials.gov after ${retries} retries`, {
          path,
          lastError,
          reason: 'rate_limited',
        });
      }
      if (status === 408 || status === 504) {
        return timeout(`ClinicalTrials.gov timed out (HTTP ${status}) on the last attempt`, {
          path,
          lastError,
          lastStatus: status,
          reason: 'upstream_timeout',
        });
      }
      return outage(`${path} returned HTTP ${status}`, { lastError, lastStatus: status });
    }
    case 'timeout':
      return timeout(
        `ClinicalTrials.gov sent no complete answer to ${path} within ${failure.timeoutMs} ms on the last attempt`,
        {
          path,
          lastError: 'TimeoutError',
          timeoutMs: failure.timeoutMs,
          reason: 'upstream_timeout',
        },
      );
    case 'body': {
      const { what } = failure;
      return outage(`${path} returned ${what}`, { lastError: `Error: ${source} returned ${what}` });
    }
    case 'connection':
      return outage(`the connection for ${path} failed (${failure.code})`, {
        lastError: failure.code,
      });
  }
}

/** What an attempt came to, as a clause that counts no other attempt. */
export function attemptFailed(path: string, failure: RetryableFailure): string {
  switch (failure.kind) {
    case 'status':
      return `ClinicalTrials.gov answered ${path} with HTTP ${failure.status}`;
    case 'timeout':
      return `ClinicalTrials.gov sent no complete answer to ${path} within ${failure.timeoutMs} ms`;
    case 'body':
      return `ClinicalTrials.gov answered ${path} with ${failure.what}`;
    case 'connection':
      return `The connection to ClinicalTrials.gov for ${path} failed (${failure.code})`;
  }
}

/**
 * The transport code a fetch rejection carries: on the rejection itself (Bun)
 * or its cause (Node). Only the code is kept: Bun's rejection message names the
 * request URL and adds a developer hint.
 */
function transportCode(err: unknown): string | undefined {
  if (!isRecord(err)) return undefined;
  const code = err.code ?? (isRecord(err.cause) ? err.cause.code : undefined);
  return typeof code === 'string' ? code : undefined;
}

/**
 * The transport code of a fetch rejection a retry may clear — a connection
 * that dropped or timed out, or an abort neither the caller nor the call's
 * budget raised, by its name — or undefined for anything else a fetch throws
 * (an invalid URL, a refused connection, an unresolved host name), which fails
 * the same way on every attempt.
 */
function transientTransport(err: unknown): string | undefined {
  const code = transportCode(err);
  if (code !== undefined && TRANSIENT_NETWORK_CODES.has(code)) return code;
  const name = isRecord(err) ? err.name : undefined;
  return name === 'AbortError' || name === 'TimeoutError' ? name : undefined;
}

/**
 * What a rejected request comes to when neither the caller, the call's budget,
 * nor the attempt's own timeout ended it: a connection failure a retry may clear.
 *
 * @throws `upstream_unavailable` for a refused connection or an unresolved host
 * name; `err` itself for anything else.
 */
export function connectionFailure(err: unknown, path: string, source: Source): RetryableFailure {
  const code = transientTransport(err);
  if (code !== undefined) return { kind: 'connection', code };
  const unreachable = transportCode(err);
  if (unreachable !== undefined && UNREACHABLE_NETWORK_CODES.has(unreachable)) {
    throw serviceUnavailable(
      `ClinicalTrials.gov ${source} unavailable: the connection for ${path} failed (${unreachable}).`,
      { path, lastError: unreachable, reason: 'upstream_unavailable' },
    );
  }
  throw err;
}

/**
 * A status the caller does not translate itself, or a 404 that is a front-end
 * page rather than the API's own plain-text answer — sent once, since the same
 * request meets the same answer. ServiceUnavailable either way: the API is
 * public and keyless, so Unauthorized, Forbidden, Conflict, or InvalidRequest
 * would put the fault on credentials or on a request the caller cannot change.
 * A 5xx other than 501 is an outage (`upstream_unavailable`); 501, a 3xx, or a
 * 4xx is a refusal (`upstream_rejected`). The message names the status, and
 * the body stays on the server.
 */
export function untranslatedStatus(res: Response, path: string): Promise<McpError> {
  const outage = res.status >= 500 && res.status !== 501;
  return httpErrorFromResponse(res, {
    service: 'ClinicalTrials.gov',
    codeOverride: () => JsonRpcErrorCode.ServiceUnavailable,
    data: outage
      ? { path, reason: 'upstream_unavailable' }
      : { path, reason: 'upstream_rejected', retryable: false },
  });
}

/**
 * An attempt that ran to a failure a retry may clear, and `spent`, the error
 * the request ends with should no retry be left after it (exhausted).
 */
export interface FailedAttempt {
  failure: RetryableFailure;
  spent: McpError;
}
