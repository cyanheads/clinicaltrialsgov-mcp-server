/**
 * @fileoverview Server-specific configuration for the ClinicalTrials.gov MCP server.
 * @module config/server-config
 */

import { z } from '@cyanheads/mcp-ts-core';
import { parseEnvConfig } from '@cyanheads/mcp-ts-core/config';

/**
 * The most studies ClinicalTrials.gov returns on one page. It answers a larger
 * `pageSize` with a 200 carrying 1,000 studies, so a value past it has no
 * effect upstream.
 */
export const UPSTREAM_MAX_PAGE_SIZE = 1000;

const ServerConfigSchema = z.object({
  apiBaseUrl: z
    .string()
    .default('https://clinicaltrials.gov/api/v2')
    .describe('ClinicalTrials.gov API base URL'),
  requestTimeoutMs: z.coerce
    .number()
    .int()
    .positive()
    .default(30_000)
    .describe(
      'Timeout per ClinicalTrials.gov request attempt in ms; an attempt ends sooner when its call’s 50 s budget runs out',
    ),
  maxPageSize: z.coerce
    .number()
    .int()
    .min(1)
    .transform((n) => Math.min(n, UPSTREAM_MAX_PAGE_SIZE))
    .default(UPSTREAM_MAX_PAGE_SIZE)
    .describe(
      `Most studies one clinicaltrials_search_studies page returns; values above ${UPSTREAM_MAX_PAGE_SIZE} clamp to it, and some fields lists take a fixed lower cap`,
    ),
});

/** The settings `ClinicalTrialsService` reads at request time. */
export type ServerConfig = z.infer<typeof ServerConfigSchema>;

/**
 * `CT_UNIT_AGE_BOUNDS`, kept out of {@link ServerConfig}: it shapes
 * `clinicaltrials_find_eligible`'s input schema, which is built at import, so
 * it is read once there through {@link unitAgeBoundsEnabled} and never at
 * request time. {@link getServerConfig} still validates it.
 */
const unitAgeBounds = z
  .stringbool()
  .default(true)
  .describe(
    'Whether clinicaltrials_find_eligible bounds age per unit (120 years, 1440 months, 6171 weeks, or 43200 days); false bounds it at 120 in every unit',
  );

let _config: ServerConfig | undefined;

/**
 * Get server configuration, parsed from env vars on first call and cached.
 * First called from `setup()` (via `initClinicalTrialsService()`), never at
 * module import, so an invalid `CT_*` value — `CT_UNIT_AGE_BOUNDS` included —
 * reaches the framework's startup configuration banner. Throws a
 * ConfigurationError naming the variable.
 */
export function getServerConfig(): ServerConfig {
  _config ??= parseEnvConfig(ServerConfigSchema.extend({ unitAgeBounds }), {
    apiBaseUrl: 'CT_API_BASE_URL',
    requestTimeoutMs: 'CT_REQUEST_TIMEOUT_MS',
    maxPageSize: 'CT_MAX_PAGE_SIZE',
    unitAgeBounds: 'CT_UNIT_AGE_BOUNDS',
  });
  return _config;
}

const UnitAgeBoundsSchema = z.object({ unitAgeBounds: unitAgeBounds.catch(true) });

/**
 * `CT_UNIT_AGE_BOUNDS` alone, for the one read that has to happen at import:
 * `clinicaltrials_find_eligible` builds its `age` schema when its definition
 * loads, before `setup()`. Reads only this variable, so a bad value in another
 * `CT_*` variable cannot fail the import; a bad value here reads as on, and the
 * full parse in `setup()` fails startup on it with the configuration banner.
 * `parseEnvConfig` loads `./.env` before reading, so a value set only there
 * applies under Node as under Bun.
 */
export function unitAgeBoundsEnabled(): boolean {
  return parseEnvConfig(UnitAgeBoundsSchema, { unitAgeBounds: 'CT_UNIT_AGE_BOUNDS' }).unitAgeBounds;
}
