/**
 * @fileoverview The one time budget of a tool call or resource read, shared by
 * every service the call reaches.
 * @module services/clinical-trials/call-budget
 */
import type { Context } from '@cyanheads/mcp-ts-core';
import { type McpError, requestCancelled, timeout } from '@cyanheads/mcp-ts-core/errors';

/**
 * Most time one tool call or resource read spends on ClinicalTrials.gov: every
 * request it chains, each attempt, backoff, and wait for a request slot. Under
 * the MCP SDK clients' 60 s default request timeout, so a hung upstream ends
 * the call with this server's own `retry_deadline_exceeded` rather than the
 * client's untyped timeout. Measured from the call's first reach into the
 * service; each attempt also stops at `CT_REQUEST_TIMEOUT_MS`. A request whose
 * slot cannot open with ANSWER_RESERVE_MS of it left is refused when it asks,
 * and so is a call that joins another call's queued read (shareRead).
 */
export const CALL_BUDGET_MS = 50_000;

/** When each call's budget runs out, set the first time the call reaches a service. */
const deadlineByCall = new WeakMap<Context, number>();

/** Milliseconds left of `ctx`'s budget, starting it on the call's first reach into a service. */
export function remainingMs(ctx: Context): number {
  let deadlineAt = deadlineByCall.get(ctx);
  if (deadlineAt === undefined) {
    deadlineAt = Date.now() + CALL_BUDGET_MS;
    deadlineByCall.set(ctx, deadlineAt);
  }
  return Math.max(0, deadlineAt - Date.now());
}

/**
 * The call's budget ran out. `data.deadlineMs` is the whole call's budget,
 * never the share one request had left; `path` names the request it cut off.
 */
export function deadlineExceeded(path?: string, cause?: unknown): McpError {
  return timeout(
    `ClinicalTrials.gov did not answer within this call's ${CALL_BUDGET_MS} ms time budget, which covers every request, retry, and wait the call makes.`,
    { reason: 'retry_deadline_exceeded', deadlineMs: CALL_BUDGET_MS, ...(path ? { path } : {}) },
    cause === undefined ? undefined : { cause },
  );
}

/**
 * `start()`'s outcome, or the end of the call waiting on it — its caller
 * cancelling, or its budget running out — whichever comes first. Only the
 * wait ends: the work runs on, since other calls may be awaiting it. A call
 * already over never calls `start`, so nothing is sent on its behalf.
 */
export function untilCallEnds<T>(start: () => Promise<T>, ctx: Context): Promise<T> {
  const { signal } = ctx;
  if (signal.aborted) return Promise.reject(requestCancelled('Request cancelled by caller'));
  const leftMs = remainingMs(ctx);
  if (leftMs === 0) return Promise.reject(deadlineExceeded());
  const work = start();
  return new Promise<T>((resolve, reject) => {
    const done = () => {
      clearTimeout(timer);
      signal.removeEventListener('abort', onAbort);
    };
    const onAbort = () => {
      done();
      reject(requestCancelled('Request cancelled by caller'));
    };
    const timer = setTimeout(() => {
      done();
      reject(deadlineExceeded());
    }, leftMs);
    signal.addEventListener('abort', onAbort, { once: true });
    work.then(
      (value) => {
        done();
        resolve(value);
      },
      (err: unknown) => {
        done();
        reject(err);
      },
    );
    // A cancellation while start() ran fired before the listener existed.
    if (signal.aborted) onAbort();
  });
}
