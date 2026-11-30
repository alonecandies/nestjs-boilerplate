import { readdirSync, readFileSync } from 'node:fs';
import { join, relative } from 'node:path';
import { describe, expect, it } from 'vitest';

/**
 * TEST-1 guard: the specs the audit inventoried must not depend on the wall clock. A spec that
 * compares elapsed time to an upper bound fails from load alone; a fixed sleep before an absence
 * check passes vacuously when the machine is slow; a helper that closes its port-0 listener
 * before returning the number leaves a window in which a parallel fork takes the port.
 */
const root = join(import.meta.dirname, '..');
const read = (file: string): string => readFileSync(join(root, file), 'utf8');

/** Every file under apps/, domains/ and libs/ (not node_modules or build output) that matches. */
function filesMatching(accept: (path: string) => boolean): string[] {
  const found: string[] = [];
  const walk = (dir: string): void => {
    for (const entry of readdirSync(dir, { withFileTypes: true })) {
      if (entry.name === 'node_modules' || entry.name === 'dist' || entry.name.startsWith('.')) {
        continue;
      }
      const path = join(dir, entry.name);
      if (entry.isDirectory()) walk(path);
      else if (accept(entry.name)) found.push(relative(root, path));
    }
  };
  for (const top of ['apps', 'domains', 'libs']) walk(join(root, top));
  return found.sort();
}

/** The realtime e2e files: revocation is awaited as an event, a push that must not come is fenced. */
const REALTIME_E2E = [
  'apps/monolith/test/realtime-socket.e2e-spec.ts',
  'apps/gateway/test/realtime-socket.e2e-spec.ts',
  'apps/monolith/test/realtime-graphql.e2e-spec.ts',
  'apps/gateway/test/realtime-graphql.e2e-spec.ts',
];

/** The specs that bounded elapsed wall-clock time. */
const ELAPSED_BOUND_SPECS = [
  ...REALTIME_E2E,
  'libs/transport/src/kafka/kafka.health.spec.ts',
  'libs/redis/src/cache/redis-store.util.spec.ts',
  'libs/redis/src/throttler/redis-throttler.storage.spec.ts',
  'libs/observability/src/shutdown/telemetry-flush.service.spec.ts',
  'apps/gateway/test/app.e2e-spec.ts',
];

/** The specs that slept a fixed time before asserting an absence (or an ordering). */
const SLEEP_SPECS = [
  'apps/monolith/test/outbox.e2e-spec.ts',
  'apps/monolith/test/tenancy-events.e2e-spec.ts',
  'libs/outbox/src/outbox.module.spec.ts',
  'domains/ai/src/application/commands/stream-message/stream-message.handler.spec.ts',
  'domains/ai/src/application/commands/send-message/send-message.handler.spec.ts',
  'libs/outbox/test/outbox-kafka-delivery.int-spec.ts',
  'apps/monolith/test/ai-stream.e2e-spec.ts',
];

/**
 * Sections of specs that keep a sleep elsewhere, where real time must pass (a key's TTL, a lock's
 * auto-extension): from the `describe(` that opens the section to the next top-level `describe(`,
 * the section waits for a signal and has no `sleep(`.
 */
const SLEEP_FREE_SECTIONS = [
  { file: 'libs/redis/src/redis.int-spec.ts', opens: "describe('two-tier cache" },
];

/** The text of the top-level `describe(` block that starts with `opens`. */
function section(file: string, opens: string): string {
  const text = read(file);
  const start = text.indexOf(opens);
  if (start === -1) throw new Error(`${file}: no section ${opens}`);
  const end = text.indexOf('\ndescribe(', start + opens.length);
  return text.slice(start, end === -1 ? undefined : end);
}

/** `expect(performance.now() - t)` or `expect(Date.now() - t)` followed by an upper-bound matcher. */
const ELAPSED_UPPER_BOUND =
  /(?:performance\.now\(\)|Date\.now\(\))\s*-\s*[\w.]+\s*\)\s*\.(?:toBeLessThan|toBeLessThanOrEqual)\(/;

/**
 * `await new Promise((resolve) => setTimeout(resolve, 20))` and the like: a fixed sleep, with any
 * name for the resolver, more or typed parameters (`(resolve, reject)`, `(resolve: () => void)`),
 * with or without braces around the body, and with the resolver passed or called with no value
 * (`setTimeout(() => resolve(), 20)`). A timer that settles with a value (`resolve('hung')`) is a
 * deadline raced against a signal, not a sleep.
 */
const FIXED_SLEEP =
  /new Promise(?:<[^>]*>)?\(\s*\(?\s*(\w+)\b[^;{}]*?=>\s*\{?\s*setTimeout\(\s*(?:\1|\(\)\s*=>\s*\{?\s*\1\(\s*\)\s*;?\s*\}?)\s*,/;

/**
 * `setTimeout` imported from `node:timers/promises` (named or through a namespace, with or without a
 * default import before it): a sleep.
 */
const TIMERS_PROMISES_SLEEP =
  /\bimport\s*(?:\w+\s*,\s*)?(?:\{[^}]*\bsetTimeout\b[^}]*\}|\*\s*as\s+\w+)\s*from\s*['"](?:node:)?timers\/promises['"]/;

/** A default import of `node:timers/promises` whose `setTimeout` is then called: a sleep. */
const TIMERS_PROMISES_DEFAULT_SLEEP =
  /\bimport\s+(\w+)\s*(?:,\s*\{[^}]*\}\s*)?from\s*['"](?:node:)?timers\/promises['"][\s\S]*?\b\1\.setTimeout\(/;

/**
 * `scheduler.wait` from `node:timers/promises`: a named import of `scheduler` (renamed or not, with
 * or without a default import before it, like the `setTimeout` rule above), or a default import whose
 * `scheduler.wait` is then called. A namespace import is already caught by TIMERS_PROMISES_SLEEP.
 */
const TIMERS_PROMISES_SCHEDULER_WAIT =
  /\bimport\s*(?:\w+\s*,\s*)?\{[^}]*\bscheduler\b[^}]*\}\s*from\s*['"](?:node:)?timers\/promises['"]|\bimport\s+(\w+)\s*(?:,\s*\{[^}]*\}\s*)?from\s*['"](?:node:)?timers\/promises['"][\s\S]*?\b\1\.scheduler\.wait\(/;

/**
 * The repository's own helper, `sleep` from `@platform/common` (also renamed on import), or any
 * `sleep(` call: the same test as the sleep-free sections below.
 */
const SLEEP_HELPER =
  /\bimport\s*\{[^}]*\bsleep\b[^}]*\}\s*from\s*['"]@platform\/common(?:\/[^'"]*)?['"]|\bsleep\(/;

/**
 * `listen(0, ...)` or `listen({ port: 0, ... })`, then `address()`, then `close(`: the port is read
 * from a listener that is then released, so a parallel fork can take it before the caller binds it.
 */
const CLOSE_THEN_REBIND =
  /\.listen\(\s*(?:0\b|\{[^}]*\bport:\s*0\b)[\s\S]*?\.address\(\)[\s\S]*?\.close\(/;

/**
 * The two Kafka container bootstraps: a container's advertised listener must name the host port
 * before the container starts, so the port has to be chosen first (an inherent window).
 */
const FREE_PORT_ALLOWED = [
  'libs/outbox/test/outbox-kafka-delivery.int-spec.ts',
  'libs/transport/test/support/kafka-container.ts',
];

/** Whether `text` sleeps a fixed time. */
const sleepsFixed = (text: string): boolean =>
  FIXED_SLEEP.test(text) ||
  TIMERS_PROMISES_SLEEP.test(text) ||
  TIMERS_PROMISES_DEFAULT_SLEEP.test(text) ||
  TIMERS_PROMISES_SCHEDULER_WAIT.test(text) ||
  SLEEP_HELPER.test(text);

/**
 * The files the close-then-rebind check reads: specs, anything under a test/ folder, and the
 * shipped testing helpers (a package's `src/testing/` and `@platform/testing`).
 */
const scannedForPortReuse = (file: string): boolean =>
  /\.(?:e2e-|int-)?spec\.ts$/.test(file) ||
  /(?:^|\/)test\//.test(file) ||
  /^(?:libs|domains)\/[^/]+\/src\/testing\//.test(file) ||
  file.startsWith('libs/testing/src/');

describe('spec hygiene (TEST-1)', () => {
  it('the fixed-sleep rule catches every sleep form it names (planted)', () => {
    const planted = {
      arrowSleep: 'await new Promise((resolve) => setTimeout(resolve, 300));',
      typedArrowSleep: 'await new Promise<void>((resolve) => setTimeout(resolve, 300));',
      shortNameSleep: 'await new Promise((r) => setTimeout(r, 300));',
      bracedSleep: 'await new Promise<void>((resolve) => {\n  setTimeout(resolve, 300);\n});',
      bracedShortNameSleep: 'await new Promise((r) => { setTimeout(r, 300) });',
      timersPromisesSleep:
        "import { setTimeout as sleep } from 'node:timers/promises';\nawait sleep(300);",
      timersPromisesBare: "import { setTimeout } from 'timers/promises';\nawait setTimeout(300);",
      timersPromisesNamespace:
        "import * as timers from 'node:timers/promises';\nawait timers.setTimeout(300);",
      timersPromisesDefault:
        "import timers from 'node:timers/promises';\nawait timers.setTimeout(300);",
      platformSleep: "import { sleep } from '@platform/common';\nawait sleep(300);",
      platformSleepAliased: "import { sleep as pause } from '@platform/common';\nawait pause(300);",
      resolverWithReject: 'await new Promise((resolve, reject) => setTimeout(resolve, 300));',
      typedResolver: 'await new Promise((resolve: () => void) => setTimeout(resolve, 300));',
      wrappedResolve: 'await new Promise((resolve) => setTimeout(() => resolve(), 300));',
      wrappedResolveBraced:
        'await new Promise<void>((resolve) => {\n  setTimeout(() => {\n    resolve();\n  }, 300);\n});',
      schedulerWait:
        "import { scheduler } from 'node:timers/promises';\nawait scheduler.wait(300);",
      schedulerWaitAliased:
        "import { scheduler as s } from 'node:timers/promises';\nawait s.wait(300);",
      schedulerWaitDefault:
        "import timers from 'node:timers/promises';\nawait timers.scheduler.wait(300);",
      setTimeoutDefaultAndNamed:
        "import timers, { setTimeout as delay } from 'node:timers/promises';\nawait delay(300);",
      setTimeoutViaDefaultWithNamed:
        "import timers, { setImmediate } from 'node:timers/promises';\nawait timers.setTimeout(300);",
      defaultAndNamespace:
        "import timers, * as ns from 'node:timers/promises';\nawait ns.setTimeout(300);",
      schedulerDefaultAndNamed:
        "import timers, { scheduler } from 'node:timers/promises';\nawait scheduler.wait(300);",
      schedulerDefaultAndNamedAliased:
        "import timers, { scheduler as s } from 'node:timers/promises';\nawait s.wait(300);",
      schedulerViaDefaultWithNamed:
        "import timers, { setImmediate } from 'node:timers/promises';\nawait timers.scheduler.wait(300);",
    };
    const missed = Object.entries(planted).filter(([, text]) => !sleepsFixed(text));
    expect(missed.map(([form]) => form)).toEqual([]);
    expect(sleepsFixed('await waitUntil(() => seen.length > 0);')).toBe(false);
    expect(sleepsFixed("import { setImmediate } from 'node:timers/promises';")).toBe(false);
    expect(
      sleepsFixed(
        "import timers, { setImmediate } from 'node:timers/promises';\nawait setImmediate();",
      ),
    ).toBe(false);
    expect(
      sleepsFixed("import timers from 'node:timers/promises';\nawait timers.scheduler.yield();"),
    ).toBe(false);
    expect(
      sleepsFixed("import timers from 'node:timers/promises';\nawait timers.setImmediate();"),
    ).toBe(false);
    expect(sleepsFixed("import { retry } from '@platform/common';\nawait retry(run);")).toBe(false);
    // A deadline raced against the awaited signal (stream-message.handler.spec.ts): the timer only
    // turns a hang into a failure, it does not let an absence check pass. It settles with a value.
    expect(
      sleepsFixed(
        "Promise.race([drain(events), new Promise<'hung'>((resolve) => setTimeout(() => resolve('hung'), 1_000))]);",
      ),
    ).toBe(false);
  });

  it('the close-then-rebind rule catches a numeric and an object-form port 0 (planted)', () => {
    const numericListen = [
      'server.listen(0, () => {',
      '  const { port } = server.address() as AddressInfo;',
      '  server.close(() => resolve(port));',
      '});',
    ].join('\n');
    const objectListen = [
      "server.listen({ port: 0, host: '127.0.0.1' }, () => {",
      '  const { port } = server.address() as AddressInfo;',
      '  server.close(() => resolve(port));',
      '});',
    ].join('\n');
    expect(CLOSE_THEN_REBIND.test(numericListen)).toBe(true);
    expect(CLOSE_THEN_REBIND.test(objectListen)).toBe(true);
    expect(CLOSE_THEN_REBIND.test(objectListen.replace('port: 0', 'port: 8080'))).toBe(false);
  });

  it('the close-then-rebind check also reads the shipped testing helpers', () => {
    expect(scannedForPortReuse('libs/transport/src/testing/free-port.ts')).toBe(true);
    expect(scannedForPortReuse('libs/testing/src/realtime/free-port.ts')).toBe(true);
    expect(scannedForPortReuse('libs/transport/src/kafka/kafka.module.ts')).toBe(false);
  });

  it('the ai-stream e2e is on the fixed-sleep list', () => {
    expect(SLEEP_SPECS).toContain('apps/monolith/test/ai-stream.e2e-spec.ts');
  });

  it('finds the inventoried specs (the paths below are not stale)', () => {
    for (const file of [...ELAPSED_BOUND_SPECS, ...SLEEP_SPECS]) {
      expect(() => read(file), file).not.toThrow();
    }
  });

  it('no spec compares elapsed wall-clock time to an upper bound', () => {
    const offenders = ELAPSED_BOUND_SPECS.filter((file) => ELAPSED_UPPER_BOUND.test(read(file)));
    expect(offenders).toEqual([]);
  });

  it('no spec defines WITHIN_TWO_SWEEPS_MS, and no e2e spec has a QUIET_MS wait', () => {
    const specs = filesMatching((name) => /\.(?:e2e-)?spec\.ts$/.test(name));
    expect(specs.filter((file) => read(file).includes('WITHIN_TWO_SWEEPS_MS'))).toEqual([]);
    const e2e = filesMatching((name) => name.endsWith('.e2e-spec.ts'));
    expect(e2e).toEqual(expect.arrayContaining(REALTIME_E2E));
    expect(e2e.filter((file) => /\bQUIET_MS\b/.test(read(file)))).toEqual([]);
  });

  it('@platform/testing exports no `wait`: an absence is fenced by a later event, not a pause', () => {
    const helpers = filesMatching(
      (name) => name.endsWith('.ts') && !name.includes('.spec.'),
    ).filter((file) => file.startsWith('libs/testing/src/'));
    expect(helpers).toContain('libs/testing/src/realtime/socket-client.ts');
    const exportsWait =
      /export\s+(?:const|let|function|async\s+function)\s+wait\b|export\s*\{[^}]*\bwait\b/;
    expect(helpers.filter((file) => exportsWait.test(read(file)))).toEqual([]);
  });

  it('the absence and ordering checks of the inventoried specs wait for a signal, not a sleep', () => {
    expect(SLEEP_SPECS.filter((file) => sleepsFixed(read(file)))).toEqual([]);
  });

  it('the sections that order events next to inherent sleeps wait for a signal, not a sleep', () => {
    const sleepy = SLEEP_FREE_SECTIONS.filter(({ file, opens }) =>
      /\bsleep\(/.test(section(file, opens)),
    );
    expect(sleepy).toEqual([]);
  });

  it('there is exactly one definition of withBoundGrpcPort, in @platform/transport/testing', () => {
    const definitions = filesMatching((name) => name.endsWith('.ts')).filter((file) =>
      /\bfunction\s+withBoundGrpcPort\b/.test(read(file)),
    );
    expect(definitions).toEqual(['libs/transport/src/testing/bound-grpc-port.ts']);
  });

  it('no spec or test helper closes a port-0 listener to return its number', () => {
    const offenders = filesMatching((name) => name.endsWith('.ts')).filter(
      (file) =>
        scannedForPortReuse(file) &&
        !FREE_PORT_ALLOWED.includes(file) &&
        CLOSE_THEN_REBIND.test(read(file)),
    );
    expect(offenders).toEqual([]);
  });
});
