/**
 * @fileoverview How much room a value takes in a request to ClinicalTrials.gov,
 * whose length it limits. Kept in its own module so tests that mock the service
 * module still reach it.
 * @module services/clinical-trials/query-bytes
 */

/** Bytes `value` occupies in a query string, encoded as `URLSearchParams` encodes it (`|` → `%7C`). */
export function queryEncodedBytes(value: string): number {
  return new URLSearchParams({ v: value }).toString().length - 'v='.length;
}
