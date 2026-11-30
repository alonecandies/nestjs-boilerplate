import { spawnSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';

/**
 * CI-2 (audit 2026-11-23): the integration job pre-pulls the images its specs start, from the
 * image constants of the testing packages, so a new int image cannot be missed by the job.
 */
const ROOT = join(import.meta.dirname, '..');
const SCRIPT = join(import.meta.dirname, 'int-images.mjs');
const CI = readFileSync(join(ROOT, '.github', 'workflows', 'ci.yml'), 'utf8');

/**
 * Runs the script with `RYUK_CONTAINER_IMAGE` unset, or set to `ryukEnv` when that is given, and
 * with `TESTCONTAINERS_HUB_IMAGE_NAME_PREFIX` unset, or set to `prefix` when that is given.
 */
function runWithEnv(
  ryukEnv: string | undefined,
  prefix: string | undefined,
  ...args: string[]
): { status: number | null; stdout: string; output: string } {
  const {
    RYUK_CONTAINER_IMAGE: _ryuk,
    TESTCONTAINERS_HUB_IMAGE_NAME_PREFIX: _prefix,
    ...env
  } = process.env;
  if (ryukEnv !== undefined) env.RYUK_CONTAINER_IMAGE = ryukEnv;
  if (prefix !== undefined) env.TESTCONTAINERS_HUB_IMAGE_NAME_PREFIX = prefix;
  const result = spawnSync(process.execPath, [SCRIPT, ...args], { encoding: 'utf8', env });
  return {
    status: result.status,
    stdout: result.stdout,
    output: `${result.stdout}${result.stderr}`,
  };
}

function run(...args: string[]): { status: number | null; stdout: string; output: string } {
  return runWithEnv(undefined, undefined, ...args);
}

const images = (): string[] => run().stdout.split('\n').filter(Boolean);
const named = (): Map<string, string> =>
  new Map(
    run('--names')
      .stdout.split('\n')
      .filter(Boolean)
      .map((line) => {
        const [name = '', image = ''] = line.split('=');
        return [name, image];
      }),
  );

const roots: string[] = [];
afterEach(() => {
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
});

/** Every non-test source of the repo that starts a container: `new XContainer(<arg>`. */
function containerStarts(): { file: string; arg: string }[] {
  const found: { file: string; arg: string }[] = [];
  const walk = (dir: string): void => {
    for (const entry of readdirSync(dir, { withFileTypes: true })) {
      if (['node_modules', 'dist', 'coverage', 'generated'].includes(entry.name)) continue;
      const path = join(dir, entry.name);
      if (entry.isDirectory()) walk(path);
      else if (entry.name.endsWith('.ts') && !entry.name.endsWith('.spec.ts')) {
        const text = readFileSync(path, 'utf8');
        for (const match of text.matchAll(/new \w*Container\(\s*([\w'`:./${}-]+)/g)) {
          found.push({ file: path.slice(ROOT.length + 1), arg: match[1] ?? '' });
        }
      }
    }
  };
  for (const dir of ['apps', 'domains', 'libs']) walk(join(ROOT, dir));
  return found;
}

describe('scripts/int-images.mjs', () => {
  it('prints the image of every kind of container the int specs start', () => {
    const list = images();
    expect(list).toEqual(
      expect.arrayContaining([
        expect.stringMatching(/^citusdata\/citus:\d/),
        expect.stringMatching(/^cassandra:\d/),
        expect.stringMatching(/^apache\/kafka:\d/),
        expect.stringMatching(/^codenotary\/immudb:\d/),
        expect.stringMatching(/^rustfs\/rustfs:\d/),
        expect.stringMatching(/^fsouza\/fake-gcs-server:\d/),
      ]),
    );
    expect(new Set(list).size).toBe(list.length);
    for (const image of list) expect(image).toMatch(/^[\w./-]+:[\w.-]+$/);
  });

  it('prints the Ryuk reaper image the installed testcontainers starts first in every fork', () => {
    // Read here independently of the script: the default of testcontainers' reaper.
    const reaper = readFileSync(
      join(ROOT, 'node_modules', 'testcontainers', 'build', 'reaper', 'reaper.js'),
      'utf8',
    );
    const ryuk = /ImageName\.fromString\("(testcontainers\/ryuk:[\w.-]+)"\)/.exec(reaper)?.[1];
    expect(ryuk).toMatch(/^testcontainers\/ryuk:\d/);
    expect(images()).toContain(ryuk);
    expect(named().get('RYUK_IMAGE')).toBe(ryuk);
  });

  it('prints RYUK_CONTAINER_IMAGE instead of the default when it is set', () => {
    const custom = 'registry.example.test/mirror/ryuk:9.9.9';
    const list = runWithEnv(custom, undefined).stdout.split('\n').filter(Boolean);
    expect(list).toContain(custom);
    expect(list).not.toContain(images()[0]);
    expect(runWithEnv(custom, undefined, '--names').stdout).toContain(`RYUK_IMAGE=${custom}\n`);
  });

  it('falls back to the default Ryuk image when RYUK_CONTAINER_IMAGE is empty', () => {
    expect(runWithEnv('', undefined).stdout).toBe(run().stdout);
    expect(runWithEnv('', undefined, '--names').stdout).toBe(run('--names').stdout);
  });

  describe('TESTCONTAINERS_HUB_IMAGE_NAME_PREFIX', () => {
    /** Every row of `--names`, as `[name, image]`, in the order the script prints them. */
    const rows = (stdout: string): [string, string][] =>
      stdout
        .split('\n')
        .filter(Boolean)
        .map((line) => {
          const [name = '', image = ''] = line.split('=');
          return [name, image];
        });

    it('prints every image under a registry-only prefix, Ryuk included', () => {
      const plain = rows(run('--names').stdout);
      const prefixed = rows(runWithEnv(undefined, 'registry.example.test', '--names').stdout);
      expect(plain.map(([name]) => name)).toContain('RYUK_IMAGE');
      expect(prefixed).toEqual(
        plain.map(([name, image]) => [name, `registry.example.test/${image}`]),
      );
      expect(
        runWithEnv(undefined, 'registry.example.test').stdout.split('\n').filter(Boolean),
      ).toEqual([...new Set(plain.map(([, image]) => `registry.example.test/${image}`))]);
    });

    it('puts the path of a registry-and-path prefix before the image name', () => {
      const plain = rows(run('--names').stdout);
      for (const prefix of [
        'registry.example.test:5000/mirror',
        'registry.example.test:5000/mirror/',
      ]) {
        const prefixed = rows(runWithEnv(undefined, prefix, '--names').stdout);
        expect(prefixed).toEqual(
          plain.map(([name, image]) => [name, `registry.example.test:5000/mirror/${image}`]),
        );
      }
    });

    it('takes a prefix with no registry part whole as the registry, as testcontainers does', () => {
      const plain = rows(run('--names').stdout);
      const prefixed = rows(runWithEnv(undefined, 'hub-mirror', '--names').stdout);
      expect(prefixed).toEqual(plain.map(([name, image]) => [name, `hub-mirror/${image}`]));
    });

    it('applies the prefix to a RYUK_CONTAINER_IMAGE that names no registry', () => {
      const prefixed = rows(
        runWithEnv('mirror/ryuk:9.9.9', 'registry.example.test', '--names').stdout,
      );
      expect(prefixed[0]).toEqual(['RYUK_IMAGE', 'registry.example.test/mirror/ryuk:9.9.9']);
      expect(rows(run('--names').stdout).length).toBe(prefixed.length);
    });

    it('leaves a RYUK_CONTAINER_IMAGE that names its own registry as it is', () => {
      const own = 'registry.other.test/mirror/ryuk:9.9.9';
      const prefixed = rows(runWithEnv(own, 'registry.example.test', '--names').stdout);
      expect(prefixed[0]).toEqual(['RYUK_IMAGE', own]);
      expect(prefixed[1]).toEqual([
        'TEST_POSTGRES_IMAGE',
        `registry.example.test/${named().get('TEST_POSTGRES_IMAGE') ?? ''}`,
      ]);
    });

    it('prints the images as it does today when the prefix is empty', () => {
      expect(runWithEnv(undefined, '').stdout).toBe(run().stdout);
      expect(runWithEnv(undefined, '', '--names').stdout).toBe(run('--names').stdout);
    });
  });

  it('names every container image a spec or helper starts, so a new one cannot be missed', () => {
    const list = images();
    const names = named();
    const starts = containerStarts();
    expect(starts.length).toBeGreaterThan(5);
    for (const { file, arg } of starts) {
      if (/^['`]/.test(arg)) {
        expect(list, `${file} starts ${arg}`).toContain(arg.slice(1, -1));
      } else {
        expect([...names.keys()], `${file} starts a container from ${arg}`).toContain(arg);
      }
    }
  });

  it('starts one Kafka image in every int spec: the one of the compose kafka service', () => {
    const names = named();
    const compose = readFileSync(join(ROOT, 'docker-compose.yml'), 'utf8');
    const service = /^ {2}kafka:\n(?: {4}.*\n)*? {4}image: (\S+)/m.exec(compose)?.[1];
    expect(service).toMatch(/^apache\/kafka:\d/);
    expect(names.get('KAFKA_IMAGE')).toBe(service);
    expect(names.get('TRANSPORT_KAFKA_IMAGE')).toBe(service);
  });

  it('is what the integration job pre-pulls, not a single hard-coded image', () => {
    expect(CI).toContain('node scripts/int-images.mjs');
    expect(CI).not.toContain('docker pull citusdata/citus');
  });

  it('fails, naming the constant, when an image constant is gone', () => {
    const root = mkdtempSync(join(tmpdir(), 'int-images-'));
    roots.push(root);
    const file = 'libs/testing/src/postgres/start-test-postgres.ts';
    mkdirSync(dirname(join(root, file)), { recursive: true });
    writeFileSync(join(root, file), '// the constant moved\n');
    const result = run('--root', root);
    expect(result.status).toBe(1);
    expect(result.output).toContain('TEST_POSTGRES_IMAGE');
  });
});
