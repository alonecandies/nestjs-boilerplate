import { createHash } from 'node:crypto';
import { mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { immudbConfig } from '@platform/config';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { ImmudbSession } from '../client/immudb-session.js';
import { ImmudbError } from '../errors/immudb.error.js';
import { type ImmuServiceClient, TxMode } from '../generated/immudb/schema/schema.pb.js';
import type { ImmudbRow } from '../immudb.types.js';
import { loadImmudbMigrations, runImmudbMigrations, splitImmudbSql } from './immudb-migrations.js';
import { IMMUDB_RECORD_ATTEMPTS } from './record-retry.js';

function dirWith(files: Record<string, string>): string {
  const dir = mkdtempSync(join(tmpdir(), 'immudb-mig-'));
  for (const [name, sql] of Object.entries(files)) writeFileSync(join(dir, name), sql);
  return dir;
}

describe('immudb migrations', () => {
  it('splits statements and drops comments', () => {
    expect(
      splitImmudbSql(
        '-- header\nCREATE TABLE IF NOT EXISTS a (id VARCHAR[8], PRIMARY KEY id);\n\n' +
          'CREATE INDEX IF NOT EXISTS ON a(id); -- trailing\n',
      ),
    ).toEqual([
      'CREATE TABLE IF NOT EXISTS a (id VARCHAR[8], PRIMARY KEY id)',
      'CREATE INDEX IF NOT EXISTS ON a(id)',
    ]);
  });

  it('loads files in version order with ids and checksums', async () => {
    const dir = dirWith({
      '002_b.sql': 'CREATE INDEX IF NOT EXISTS ON a(id);',
      '001_a.sql': 'CREATE TABLE IF NOT EXISTS a (id VARCHAR[8], PRIMARY KEY id);',
    });
    const files = await loadImmudbMigrations([{ name: 'src', dir }]);
    expect(files.map((f) => f.id)).toEqual(['src/001_a.sql', 'src/002_b.sql']);
    expect(files[0]?.checksum).toMatch(/^[0-9a-f]{64}$/);
  });

  it.each([
    [
      { 'one.sql': 'CREATE TABLE IF NOT EXISTS a (id VARCHAR[8], PRIMARY KEY id);' },
      /NNN_name\.sql/,
    ],
    [
      {
        '001_a.sql': 'CREATE TABLE IF NOT EXISTS a (id VARCHAR[8], PRIMARY KEY id);',
        '001_b.sql': '',
      },
      /version 001 is used twice/,
    ],
    [{ '001_a.sql': 'CREATE TABLE a (id VARCHAR[8], PRIMARY KEY id);' }, /IF NOT EXISTS/],
    [{ '001_a.sql': "INSERT INTO a (id) VALUES ('x');" }, /IF NOT EXISTS/],
  ])('rejects %o', async (files, message) => {
    await expect(loadImmudbMigrations([{ name: 'src', dir: dirWith(files) }])).rejects.toThrow(
      message,
    );
  });

  it('rejects a source listed twice', async () => {
    const dir = dirWith({});
    await expect(
      loadImmudbMigrations([
        { name: 'src', dir },
        { name: 'src', dir },
      ]),
    ).rejects.toThrow(/listed twice/);
  });

  it('needs the admin password before touching the server', async () => {
    await expect(runImmudbMigrations(immudbConfig.parse({}), [])).rejects.toThrow(
      /IMMUDB_ADMIN_PASSWORD/,
    );
  });
});

/**
 * A session whose journal reads and commits follow a script: `journal[i]` is what the i-th
 * `SELECT ... WHERE id = @id` sees (the last entry repeats), `commits[i]` is the i-th commit's
 * error (`undefined` commits).
 */
function scriptedSession(script: { journal: ImmudbRow[][]; commits: (Error | undefined)[] }) {
  let reads = 0;
  let commits = 0;
  let txs = 0;
  const session = {
    createDatabase: vi.fn(async () => undefined),
    createUser: vi.fn(async () => undefined),
    grantReadWrite: vi.fn(async () => undefined),
    revokeSqlPrivileges: vi.fn(async () => undefined),
    close: vi.fn(async () => undefined),
    exec: vi.fn(async () => undefined),
    // A distinct id per transaction, so a rollback names the transaction it closes.
    newTx: vi.fn(async (mode: TxMode) => `tx-${mode}-${++txs}`),
    rollback: vi.fn(async (_tx: string) => undefined),
    txQuery: vi.fn(async (_tx: string, sql: string) => {
      if (!sql.includes('WHERE id = @id')) return [];
      const rows = script.journal[Math.min(reads, script.journal.length - 1)] ?? [];
      reads++;
      return rows;
    }),
    txExec: vi.fn(async () => undefined),
    commit: vi.fn(async () => {
      const error = script.commits[commits];
      commits++;
      if (error !== undefined) throw error;
      return {};
    }),
  };
  vi.spyOn(ImmudbSession, 'open').mockResolvedValue(session as unknown as ImmudbSession);
  return session;
}

describe('recording a migration while other runners record it too', () => {
  const cfg = immudbConfig.parse({ IMMUDB_ADMIN_PASSWORD: 'immudb' });
  const sql = 'CREATE TABLE IF NOT EXISTS kv (id VARCHAR[8], PRIMARY KEY id);\n';
  const sources = [{ name: 'src', dir: dirWith({ '001_kv.sql': sql }) }];
  const id = 'src/001_kv.sql';
  const checksum = createHash('sha256').update(sql).digest('hex');
  const conflict = () => new ImmudbError('read-conflict', 'tx read conflict');
  const options = { grpc: {} as ImmuServiceClient, logger: { log: () => undefined } };

  beforeEach(() => {
    vi.useFakeTimers();
  });

  afterEach(() => {
    vi.useRealTimers();
    vi.restoreAllMocks();
  });

  /** Runs to the end, firing each backoff timer as soon as it is set; the run's result or error. */
  async function run(): Promise<PromiseSettledResult<unknown>> {
    let done = false;
    const running = runImmudbMigrations(cfg, sources, options);
    const settled = Promise.allSettled([running]).finally(() => {
      done = true;
    });
    // Each step yields to the event loop (the migration files are read from disk first).
    while (!done) await vi.advanceTimersToNextTimerAsync();
    const [result] = await settled;
    if (result === undefined) throw new Error('no result');
    return result;
  }

  it('skips once the winner row shows up after a read-conflict, even if the first re-read misses it', async () => {
    const session = scriptedSession({
      journal: [[], [], [{ id, checksum }]],
      commits: [conflict(), conflict()],
    });
    await expect(run()).resolves.toEqual({
      status: 'fulfilled',
      value: { applied: [], skipped: [id] },
    });
    expect(session.commit).toHaveBeenCalledTimes(2);
  });

  it('applies when a retried insert lands (the conflict came from another write)', async () => {
    const session = scriptedSession({ journal: [[]], commits: [conflict(), undefined] });
    await expect(run()).resolves.toEqual({
      status: 'fulfilled',
      value: { applied: [id], skipped: [] },
    });
    expect(session.commit).toHaveBeenCalledTimes(2);
  });

  it('goes back to the visible row after a duplicate-key', async () => {
    const session = scriptedSession({ journal: [[], [{ id, checksum }]], commits: [] });
    session.txExec.mockRejectedValueOnce(new ImmudbError('duplicate-key', 'key already exists'));
    await expect(run()).resolves.toEqual({
      status: 'fulfilled',
      value: { applied: [], skipped: [id] },
    });
    // The failed transaction is closed before the next one opens on the same session.
    const opened = session.newTx.mock.calls.flatMap(([mode], i) =>
      mode === TxMode.ReadWrite ? [i] : [],
    );
    expect(opened).toHaveLength(2);
    const [failed, retry] = opened.map((i) => ({
      tx: `tx-${TxMode.ReadWrite}-${i + 1}`,
      at: session.newTx.mock.invocationCallOrder[i] ?? 0,
    }));
    const closed = session.rollback.mock.calls.findIndex(([tx]) => tx === failed?.tx);
    expect(closed).toBeGreaterThanOrEqual(0);
    expect(session.rollback.mock.invocationCallOrder[closed]).toBeLessThan(retry?.at ?? 0);
  });

  it('rethrows the first error once the retry budget is spent', async () => {
    const first = conflict();
    const session = scriptedSession({
      journal: [[]],
      commits: [first, ...Array.from({ length: 20 }, conflict)],
    });
    const result = await run();
    expect(result.status).toBe('rejected');
    // The same object, not an equal one: every scripted conflict compares equal with toEqual.
    expect((result as PromiseRejectedResult).reason).toBe(first);
    expect(session.commit).toHaveBeenCalledTimes(IMMUDB_RECORD_ATTEMPTS);
  });

  it('never retries a changed file', async () => {
    const session = scriptedSession({
      journal: [[], [{ id, checksum: 'f'.repeat(64) }]],
      commits: [conflict()],
    });
    const result = await run();
    expect(result).toMatchObject({
      status: 'rejected',
      reason: { message: expect.stringMatching(/changed after it was applied/) },
    });
    expect(session.commit).toHaveBeenCalledTimes(1);
  });

  it('does not retry an error other than a conflict', async () => {
    const denied = new ImmudbError('access-denied', 'access denied');
    const session = scriptedSession({ journal: [[]], commits: [denied] });
    await expect(run()).resolves.toEqual({ status: 'rejected', reason: denied });
    expect(session.commit).toHaveBeenCalledTimes(1);
  });
});
