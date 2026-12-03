/**
 * @fileoverview Boot test for `CT_UNIT_AGE_BOUNDS` (#213). The variable shapes
 * `clinicaltrials_find_eligible`'s input schema, which is built when the
 * definition loads — before `createApp()` runs — so a value set only in a
 * `.env` in the server's working directory has to be loaded by then. Bun loads
 * `.env` itself before any code runs; under Node the read at import loads it,
 * so this spawns the server under both and reads `tools/list` from fresh
 * processes, one per switch state.
 * @module tests/config/unit-age-bounds.boot
 */

import { type ChildProcess, spawn } from 'node:child_process';
import { existsSync, realpathSync } from 'node:fs';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { basename, delimiter, join } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';

/**
 * The working tree's entry, run from source on both runtimes so the test never
 * reads a stale `dist/`. Node strips the types itself; the resolve hook below
 * supplies what tsc-alias and the `.js` → `.ts` mapping do for a build.
 */
const ENTRY = fileURLToPath(new URL('../../src/index.ts', import.meta.url));
const SRC_DIR = fileURLToPath(new URL('../../src/', import.meta.url));
const BOOT_TIMEOUT_MS = 20_000;

/** Maps `@/…` to `src/…` and a `.js` import with no file behind it to its `.ts` source. */
const NODE_RESOLVE_HOOK = `
import { existsSync } from 'node:fs';
import { registerHooks } from 'node:module';
import { fileURLToPath, pathToFileURL } from 'node:url';
const SRC_DIR = ${JSON.stringify(SRC_DIR)};
registerHooks({
  resolve(specifier, context, nextResolve) {
    const target = specifier.startsWith('@/') ? pathToFileURL(SRC_DIR + specifier.slice(2)).href : specifier;
    if (target.endsWith('.js') && (target.startsWith('.') || target.startsWith('file:'))) {
      const url = new URL(target, context.parentURL);
      const source = url.href.replace(/\\.js$/, '.ts');
      if (!existsSync(fileURLToPath(url)) && existsSync(fileURLToPath(source))) {
        return nextResolve(source, context);
      }
    }
    return nextResolve(target, context);
  },
});
`;

/**
 * Node itself: the first `node` on PATH that is not Bun. `bun --bun run` puts
 * a directory linking `node` to Bun ahead of the real one.
 */
function nodeBinary(): string {
  for (const dir of (process.env.PATH ?? '').split(delimiter)) {
    const candidate = join(dir, 'node');
    if (existsSync(candidate) && basename(realpathSync(candidate)) !== 'bun') return candidate;
  }
  throw new Error('No Node.js on PATH: the Node boot cases need one.');
}

/** The age property 2.11.5 advertises, byte for byte. */
const AGE_SCHEMA_2_11_5 =
  '{"type":"integer","minimum":0,"maximum":120,"description":"Patient age as a whole number in ageUnit (years unless ageUnit says otherwise)."}';

const PATIENT = { sex: 'ALL', conditions: ['leukemia'], location: { country: 'United States' } };

interface JsonRpcResponse {
  error?: unknown;
  id: number;
  result?: Record<string, unknown>;
}

interface ToolsListResult {
  tools: { inputSchema: { properties: Record<string, unknown> }; name: string }[];
}

interface CallResult {
  content: { text: string }[];
  isError?: boolean;
}

/**
 * A stdio MCP session with the server spawned in `cwd`. Sends `initialize`,
 * then each request in turn, and resolves with their responses.
 */
async function session(
  command: string,
  args: string[],
  cwd: string,
  requests: { method: string; params: Record<string, unknown> }[],
): Promise<JsonRpcResponse[]> {
  const env: Record<string, string> = {};
  for (const [key, value] of Object.entries(process.env)) {
    if (value !== undefined && !key.startsWith('CT_') && key !== 'DEBUG') env[key] = value;
  }
  env.MCP_TRANSPORT_TYPE = 'stdio';

  const child: ChildProcess = spawn(command, args, {
    cwd,
    env,
    stdio: ['pipe', 'pipe', 'pipe'],
    timeout: BOOT_TIMEOUT_MS,
  });
  const closed = new Promise<void>((resolve) => child.once('close', () => resolve()));
  let stderr = '';
  child.stderr?.on('data', (chunk) => {
    stderr += String(chunk);
  });

  const waiting = new Map<number, (response: JsonRpcResponse) => void>();
  let buffered = '';
  child.stdout?.on('data', (chunk) => {
    buffered += String(chunk);
    for (let end = buffered.indexOf('\n'); end !== -1; end = buffered.indexOf('\n')) {
      const line = buffered.slice(0, end).trim();
      buffered = buffered.slice(end + 1);
      if (!line) continue;
      const message = JSON.parse(line) as Partial<JsonRpcResponse>;
      if (typeof message.id === 'number') waiting.get(message.id)?.(message as JsonRpcResponse);
    }
  });

  let nextId = 0;
  const send = (method: string, params: Record<string, unknown>) =>
    Promise.race([
      new Promise<JsonRpcResponse>((resolve) => {
        const id = ++nextId;
        waiting.set(id, resolve);
        child.stdin?.write(`${JSON.stringify({ jsonrpc: '2.0', id, method, params })}\n`);
      }),
      closed.then(() => {
        throw new Error(`The server exited before answering ${method}.\n${stderr}`);
      }),
    ]);

  try {
    await send('initialize', {
      protocolVersion: '2025-06-18',
      capabilities: {},
      clientInfo: { name: 'unit-age-bounds-boot', version: '0.0.0' },
    });
    child.stdin?.write(
      `${JSON.stringify({ jsonrpc: '2.0', method: 'notifications/initialized' })}\n`,
    );
    const responses: JsonRpcResponse[] = [];
    for (const { method, params } of requests) responses.push(await send(method, params));
    return responses;
  } finally {
    child.kill();
    await closed;
  }
}

describe('CT_UNIT_AGE_BOUNDS set only in a .env in the working directory (#213)', () => {
  let root: string;
  let offDir: string;
  let onDir: string;
  let hookUrl: string;

  beforeAll(async () => {
    root = await mkdtemp(join(tmpdir(), 'ct-unit-age-bounds-'));
    offDir = join(root, 'off');
    onDir = join(root, 'on');
    await mkdir(offDir);
    await mkdir(onDir);
    await writeFile(join(offDir, '.env'), 'CT_UNIT_AGE_BOUNDS=false\n');
    const hookPath = join(root, 'resolve-hook.mjs');
    await writeFile(hookPath, NODE_RESOLVE_HOOK);
    hookUrl = pathToFileURL(hookPath).href;
  });

  afterAll(async () => {
    await rm(root, { recursive: true, force: true });
  });

  const runtimes = [
    ['node', () => [nodeBinary(), ['--import', hookUrl, ENTRY]] as const],
    ['bun', () => ['bun', [ENTRY]] as const],
  ] as const;

  /** `tools/list`'s age property, then one call with the given arguments. */
  async function ageSchemaAndCall(runtime: (typeof runtimes)[number][1], cwd: string, age: number) {
    const [command, args] = runtime();
    const [list, call] = await session(command, [...args], cwd, [
      { method: 'tools/list', params: {} },
      {
        method: 'tools/call',
        params: {
          name: 'clinicaltrials_find_eligible',
          arguments: { ...PATIENT, age, ageUnit: 'days' },
        },
      },
    ]);
    const tool = (list?.result as ToolsListResult | undefined)?.tools.find(
      ({ name }) => name === 'clinicaltrials_find_eligible',
    );
    return {
      age: JSON.stringify(tool?.inputSchema.properties.age),
      call: call?.result as unknown as CallResult,
    };
  }

  for (const [name, runtime] of runtimes) {
    it(
      `false in .env advertises and enforces 2.11.5's age under ${name}`,
      async () => {
        const { age, call } = await ageSchemaAndCall(runtime, offDir, 121);

        expect(age).toBe(AGE_SCHEMA_2_11_5);
        expect(call.isError).toBe(true);
        expect(call.content[0]?.text).toMatch(
          /^Error: Input validation error: Invalid arguments for tool clinicaltrials_find_eligible: age: Too big: expected number to be <=120\n\n\(reason invalid_arguments · request \S+\)$/,
        );
      },
      BOOT_TIMEOUT_MS + 5_000,
    );

    it(
      `no .env advertises and enforces per-unit bounds under ${name}`,
      async () => {
        const { age, call } = await ageSchemaAndCall(runtime, onDir, 43_201);

        expect(age).toBe(
          '{"type":"integer","minimum":0,"maximum":9007199254740991,"description":"Patient age as a whole number in ageUnit (years unless ageUnit says otherwise), at most 120 years: 120 years, 1440 months, 6171 weeks, or 43200 days."}',
        );
        expect(call.isError).toBe(true);
        expect(call.content[0]?.text).toMatch(
          /^Error: Input validation error: Invalid arguments for tool clinicaltrials_find_eligible: age: Too big: expected number to be <=43200\n\n\(reason invalid_arguments · request \S+\)$/,
        );
      },
      BOOT_TIMEOUT_MS + 5_000,
    );
  }
});
