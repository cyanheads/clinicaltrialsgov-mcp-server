/**
 * @fileoverview Records the worker threads the code under test starts, and can
 * run other code in them. A test file turns it on by replacing
 * `node:worker_threads` with `recordThreads(actual)` in a `vi.mock` factory.
 * @module tests/helpers/threads
 */
import type { Worker, WorkerOptions } from 'node:worker_threads';

interface StartedThread {
  /** Resolves when the thread has ended. */
  ended: Promise<unknown>;
  options: WorkerOptions;
  worker: Worker;
}

/** The threads started since the last reset, and what the next ones do. */
export const threads = {
  /** Code the next threads run in place of their file, once they have said they started. */
  code: undefined as string | undefined,
  /** The next threads end before they say so, as with a file missing from the installation. */
  broken: false,
  /** Called with each thread as it is created. */
  onStart: undefined as ((worker: Worker) => void) | undefined,
  started: [] as StartedThread[],
  reset() {
    this.code = undefined;
    this.broken = false;
    this.onStart = undefined;
    this.started = [];
  },
  /** How many of them are still there: a thread that has ended keeps no id. */
  running() {
    return this.started.filter(({ worker }) => worker.threadId !== -1).length;
  },
  /** Resolves once every one of them has ended. */
  allEnded() {
    return Promise.all(this.started.map(({ ended }) => ended));
  },
};

/** `node:worker_threads` with a Worker that is recorded in `threads`. */
export function recordThreads(actual: typeof import('node:worker_threads')) {
  class RecordedWorker extends actual.Worker {
    constructor(file: string | URL, options: WorkerOptions = {}) {
      const said = `require('node:worker_threads').parentPort.postMessage('started');`;
      super(
        threads.broken
          ? new URL('./no-such-worker.js', import.meta.url)
          : threads.code
            ? `${said}${threads.code}`
            : file,
        !threads.broken && threads.code ? { ...options, eval: true } : options,
      );
      const ended = new Promise((resolve) => this.once('exit', resolve));
      threads.started.push({ ended, options, worker: this });
      threads.onStart?.(this);
    }
  }
  return { ...actual, Worker: RecordedWorker };
}
