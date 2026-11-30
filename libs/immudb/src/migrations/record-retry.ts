/**
 * Retry budget of `record()` in `immudb-migrations.ts`. Internal: `src/index.ts` does not re-export
 * this module, so the numbers are not part of the package's API.
 */

/** Transactions `record()` opens for one file before it rethrows the first conflict. */
export const IMMUDB_RECORD_ATTEMPTS = 6;
/** Wait before the n-th retry: 20 ms, doubling, capped at 320 ms (620 ms over five waits). */
export const recordBackoffMs = (retry: number): number => Math.min(20 * 2 ** (retry - 1), 320);
