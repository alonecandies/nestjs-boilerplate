// Prints the container images the integration (`*.int-spec.ts`) specs start, one per line, read from
// the image constants next to the code that starts them (no build needed):
//   node scripts/int-images.mjs [--root <dir>] [--names]
// The CI `integration` job pre-pulls this list (`... | xargs -P 4 -n 1 docker pull`), so no spec
// spends its hook timeout on a download. --names prints `CONSTANT=image` instead (the spec
// scripts/int-images.spec.ts checks every container a spec or helper starts is named here).
// --root reads another tree (fixtures). Exits 1 when a constant cannot be found.
// The list also holds RYUK_IMAGE, the reaper testcontainers starts first in every fork: the value
// of RYUK_CONTAINER_IMAGE when it is set and non-empty (as testcontainers reads it), else the default
// read from the installed testcontainers, so the integration job runs this after `bun install`.
// When TESTCONTAINERS_HUB_IMAGE_NAME_PREFIX is set and non-empty, every image that names no registry
// is printed as testcontainers pulls it (the prefix applied as its ImageName does, Ryuk included),
// so the pre-pull fetches what the specs will ask for; with it unset the images print as written.
import { readFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { dirname, join } from 'node:path';
import { parseArgs } from 'node:util';

const { values: args } = parseArgs({
  options: { root: { type: 'string' }, names: { type: 'boolean', default: false } },
});
const root = args.root ?? join(import.meta.dirname, '..');

/** The file that declares each image constant, and the constants (in file order). */
const SOURCES = [
  ['libs/testing/src/postgres/start-test-postgres.ts', ['TEST_POSTGRES_IMAGE']],
  ['libs/testing/src/cassandra/start-test-cassandra.ts', ['TEST_CASSANDRA_IMAGE']],
  ['libs/outbox/test/outbox-kafka-delivery.int-spec.ts', ['KAFKA_IMAGE']],
  ['libs/transport/test/support/kafka-container.ts', ['TRANSPORT_KAFKA_IMAGE']],
  ['libs/outbox/test/outbox-relay.int-spec.ts', ['REDIS_IMAGE']],
  ['libs/immudb/src/index.ts', ['IMMUDB_TEST_IMAGE']],
  ['libs/storage/test/emulators.ts', ['RUSTFS_IMAGE', 'FAKE_GCS_IMAGE']],
];

/** The registry of an image reference: its first path segment, when that looks like a host. */
function registryOf(reference) {
  const parts = reference.split('/');
  const [first = ''] = parts;
  return parts.length > 1 && (first.includes('.') || first.includes(':') || first === 'localhost')
    ? first
    : undefined;
}

/**
 * The image testcontainers pulls for `reference`. When TESTCONTAINERS_HUB_IMAGE_NAME_PREFIX is set
 * and non-empty and the reference names no registry, this is
 * `ImageName.fromString(reference).string`: the prefix's registry (the whole prefix when it has
 * none) and its path are put in front, and a reference with neither tag nor digest gets
 * `:latest`. Otherwise the reference is returned as written: the same string as `.string`, except
 * for a reference with neither tag nor digest, which stays as written where `.string` adds
 * `:latest` (docker pulls `:latest` for it, so the pre-pull fetches the same image).
 */
function pulledAs(reference) {
  const prefix = process.env.TESTCONTAINERS_HUB_IMAGE_NAME_PREFIX;
  if (!prefix || registryOf(reference) !== undefined) return reference;
  const [imageAndTag = '', refDigest] = reference.split('@');
  let image = imageAndTag;
  let tag = 'latest';
  if (imageAndTag.includes(':')) [image = '', tag = ''] = imageAndTag.split(':');
  else if (refDigest) tag = refDigest;
  const digest = !imageAndTag.includes(':') && refDigest ? undefined : refDigest;
  const parsed = registryOf(prefix);
  const registry = parsed ?? prefix;
  let imagePrefix = parsed ? prefix.substring(prefix.indexOf('/') + 1) : '';
  if (imagePrefix) imagePrefix = imagePrefix.replace(/\/?$/, '/');
  const prefixed = `${imagePrefix}${image}`;
  if (tag.startsWith('sha256:')) return `${registry}/${prefixed}@${tag}`;
  return `${registry}/${prefixed}:${digest ? `${tag}@${digest}` : tag}`;
}

/** `const NAME = 'text'` or a template literal, with `${OTHER}` of the same file substituted. */
function constants(text) {
  const found = new Map();
  for (const match of text.matchAll(/^(?:export )?const (\w+) = (['`])(.*?)\2;$/gm)) {
    const value = match[3].replace(/\$\{(\w+)\}/g, (whole, name) => found.get(name) ?? whole);
    found.set(match[1], value);
  }
  return found;
}

const rows = [];
const problems = [];
for (const [file, names] of SOURCES) {
  let found;
  try {
    found = constants(readFileSync(join(root, file), 'utf8'));
  } catch {
    problems.push(`${file}: cannot be read (${names.join(', ')})`);
    continue;
  }
  for (const name of names) {
    const image = found.get(name);
    if (image === undefined || image.includes('${')) {
      problems.push(`${file}: no plain string constant ${name}`);
    } else {
      rows.push([name, pulledAs(image)]);
    }
  }
}

// testcontainers resolved as libs/testing (which starts the containers) resolves it.
const ryukOverride = process.env.RYUK_CONTAINER_IMAGE;
if (ryukOverride) {
  rows.unshift(['RYUK_IMAGE', pulledAs(ryukOverride)]);
} else {
  try {
    const require = createRequire(join(root, 'libs', 'testing', 'package.json'));
    const reaper = join(
      dirname(require.resolve('testcontainers/package.json')),
      'build',
      'reaper',
      'reaper.js',
    );
    const ryuk = /ImageName\.fromString\("([^"]+)"\)/.exec(readFileSync(reaper, 'utf8'))?.[1];
    if (ryuk === undefined) problems.push(`${reaper}: no default Ryuk image (RYUK_IMAGE)`);
    else rows.unshift(['RYUK_IMAGE', pulledAs(ryuk)]);
  } catch (error) {
    problems.push(
      `testcontainers: cannot read its Ryuk image (RYUK_IMAGE): ${error instanceof Error ? error.message : error}`,
    );
  }
}

if (problems.length > 0) {
  console.error(`int-images: ${problems.join('\n')}`);
  process.exit(1);
}
const seen = new Set();
for (const [name, image] of rows) {
  if (args.names) console.log(`${name}=${image}`);
  else if (!seen.has(image)) console.log(image);
  seen.add(image);
}
